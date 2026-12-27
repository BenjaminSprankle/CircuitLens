#!/usr/bin/env node
/**
 * Progressive large-scale benchmark for CircuitLens v0.7.0 (10k -> 1M actual Python LOC).
 *
 * Generates realistic, interconnected Python packages incrementally in private temp,
 * measures isolated Python and Node wall times and peak working set (MiB), separates
 * model work from webview rendering, verifies full coverage (no silent caps/truncation),
 * cross-file targets, shared paths, incremental cache reuse + invalidation, on-demand
 * file detail, and tail navigation in both Circuit Map and Hierarchy tabs.
 *
 * Usage:
 *   node scripts/benchmark_v7.js [--sizes 10k,20k,50k,100k,500k,1m] [--out <jsonPath>]
 */

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const ROOT = path.resolve(__dirname, "..");

const SIZE_TARGETS = {
  "10k": 10_000,
  "20k": 20_000,
  "50k": 50_000,
  "100k": 100_000,
  "500k": 500_000,
  "1m": 1_000_000,
};

function parseArgs(argv) {
  const opts = {
    sizes: ["10k", "20k", "50k", "100k", "500k", "1m"],
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--sizes" && argv[i + 1]) {
      opts.sizes = argv[i + 1]
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s) => SIZE_TARGETS[s]);
      i += 1;
    } else if (argv[i] === "--out" && argv[i + 1]) {
      opts.out = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return opts;
}

function pad(n, width = 4) {
  return String(n).padStart(width, "0");
}

function countLines(text) {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

/**
 * Incrementally extend an interconnected multi-package Python project up to targetLoc.
 * Every module imports shared core modules, neighbors, and periodic cross-package cycle links.
 */
class IncrementalPythonProject {
  constructor(dir) {
    this.dir = dir;
    this.files = new Map(); // relPath -> lineCount
    this.moduleCount = 0;
    this.pkgCount = 0;
    this.modulesPerPkg = 90;
    this.totalLoc = 0;
    this._initCore();
  }

  _writeFile(relPath, content) {
    const abs = path.join(this.dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    const prevLines = this.files.get(relPath) || 0;
    const nextLines = countLines(content);
    this.files.set(relPath, nextLines);
    this.totalLoc += nextLines - prevLines;
  }

  _initCore() {
    this._writeFile("core/__init__.py", '"""Core shared domain package."""\n');
    this._writeFile(
      "core/models.py",
      [
        '"""Shared immutable-style records and validation helpers."""',
        "from dataclasses import dataclass",
        "",
        "DEFAULT_RATE = 0.08",
        "MAX_RETRIES = 3",
        "",
        "@dataclass",
        "class WorkEnvelope:",
        "    source_id: str",
        "    stage: str",
        "    amount: float",
        "    flag: bool = False",
        "",
        "    def weighted(self, factor: float) -> float:",
        "        base = self.amount * factor",
        "        if self.flag:",
        "            return base * (1.0 + DEFAULT_RATE)",
        "        return base",
        "",
        "def normalize_amount(raw: float, floor: float = 0.0) -> float:",
        "    if raw < floor:",
        "        return floor",
        "    return raw",
        "",
      ].join("\n")
    );
    this._writeFile(
      "core/shared_leaf.py",
      [
        '"""Shared terminal sink reached across packages and branches."""',
        "from core.models import WorkEnvelope, normalize_amount",
        "",
        "def finalize_record(env: WorkEnvelope, factor: float) -> dict:",
        "    score = normalize_amount(env.weighted(factor), 0.5)",
        "    tier = 'high' if score > 50.0 else 'standard'",
        "    return {",
        "        'source': env.source_id,",
        "        'stage': env.stage,",
        "        'score': round(score, 4),",
        "        'tier': tier,",
        "    }",
        "",
        "def recover_record(source_id: str, reason: str) -> dict:",
        "    return {'source': source_id, 'stage': 'recovered', 'score': 0.0, 'reason': reason}",
        "",
      ].join("\n")
    );
    this._writeFile(
      "core/cycles.py",
      [
        '"""Explicit bounded mutual recursion cycle for cycle-guard verification."""',
        "from core.shared_leaf import recover_record",
        "",
        "def cycle_pong(depth: int, tag: str) -> dict:",
        "    if depth <= 0:",
        "        return recover_record(tag, 'cycle_complete')",
        "    return cycle_ping(depth - 1, tag)",
        "",
        "def cycle_ping(depth: int, tag: str) -> dict:",
        "    if depth <= 0:",
        "        return recover_record(tag, 'cycle_base')",
        "    return cycle_pong(depth - 1, tag)",
        "",
      ].join("\n")
    );
  }

  _pkgNameForMod(idx) {
    return `pkg_${pad(Math.floor(idx / this.modulesPerPkg), 3)}`;
  }

  _modRelPath(idx) {
    return `${this._pkgNameForMod(idx)}/mod_${pad(idx, 5)}.py`;
  }

  _buildModuleSource(idx) {
    const pkg = this._pkgNameForMod(idx);
    const hasPrev = idx > 0;
    const prevPkg = hasPrev ? this._pkgNameForMod(idx - 1) : "";
    const prevImp = hasPrev ? `from ${prevPkg}.mod_${pad(idx - 1, 5)} import run_stage_${pad(idx - 1, 5)}` : "";
    // Every 24th module links forward within its own package to create multi-file cycles.
    const cyclePartner = idx >= 2 && idx % 24 === 0 ? idx - 2 : null;
    const cycleImp =
      cyclePartner !== null
        ? `from ${this._pkgNameForMod(cyclePartner)}.mod_${pad(cyclePartner, 5)} import summarize_${pad(cyclePartner, 5)}`
        : "";
    const prevCall = hasPrev ? `carried = run_stage_${pad(idx - 1, 5)}(payload, mode='fast')` : "carried = {'score': 1.0}";
    const cycleCall =
      cyclePartner !== null
        ? `summary_val = summarize_${pad(cyclePartner, 5)}(carried.get('score', 0.0))`
        : "summary_val = carried.get('score', 0.0)";
    const isDynamic = idx % 25 === 0;

    const lines = [
      `"""Stage module ${pkg}.mod_${pad(idx, 5)} in interconnected pipeline."""`,
      "from core.models import DEFAULT_RATE, MAX_RETRIES, WorkEnvelope",
      "from core.shared_leaf import finalize_record, recover_record",
    ];
    if (prevImp) lines.push(prevImp);
    if (cycleImp) lines.push(cycleImp);
    lines.push(
      "",
      `class StageHandler_${pad(idx, 5)}:`,
      `    """Handles stage ${idx} transformations."""`,
      "",
      "    def __init__(self, scale: float = 1.0):",
      "        self.scale = scale",
      `        self.stage_name = 'stage_${idx}'`,
      "",
      "    def validate(self, amount: float) -> bool:",
      "        if amount < 0.0:",
      "            return False",
      "        return amount <= 100000.0",
      "",
      "    def build_envelope(self, raw_val: float, rush: bool = False) -> WorkEnvelope:",
      "        adjusted = raw_val * (self.scale + DEFAULT_RATE)",
      `        return WorkEnvelope(source_id='mod_${idx}', stage=self.stage_name, amount=adjusted, flag=rush)`,
      "",
      `def compute_metric_${pad(idx, 5)}(value: float, retries: int = MAX_RETRIES) -> float:`,
      "    def _inner_boost(v: float) -> float:",
      "        return v * 1.05 if v > 10.0 else v + 1.0",
      "",
      "    acc = value",
      "    for step in range(min(retries, 3)):",
      "        acc = _inner_boost(acc + step * 0.25)",
      "    return acc",
      "",
      `def summarize_${pad(idx, 5)}(score: float) -> float:`,
      "    if score > 25.0:",
      "        return score * 0.9",
      "    return score + 2.5",
      "",
      `def run_stage_${pad(idx, 5)}(payload: dict, mode: str = 'standard', adapter=None, handlers=None) -> dict:`,
      `    handler = StageHandler_${pad(idx, 5)}(scale=1.15)`,
      "    raw_num = float(payload.get('amount', 12.0)) if isinstance(payload, dict) else 12.0",
      "    if not handler.validate(raw_num):",
      `        return recover_record('mod_${idx}', 'invalid_amount')`,
      `    ${prevCall}`,
      `    ${cycleCall}`,
      "    metric = compute_metric_" + pad(idx, 5) + "(raw_num + summary_val)",
      "    if mode == 'fast':",
      "        env = handler.build_envelope(metric, rush=True)",
      "        out = finalize_record(env, 1.25)",
      "    elif mode == 'audit':",
      "        env = handler.build_envelope(metric, rush=False)",
      "        out = finalize_record(env, 0.95)",
      "    else:",
      "        try:",
      "            env = handler.build_envelope(metric, rush=False)",
      "            out = finalize_record(env, 1.0)",
      "        except ValueError:",
      `            out = recover_record('mod_${idx}', 'value_error')`,
      "    if adapter is not None and handlers is not None:"
    );
    if (isDynamic) {
      lines.push(
        "        hook = getattr(adapter, 'run', None)",
        "        if hook is not None:",
        "            return hook(out)",
        "        return handlers[mode](out)"
      );
    } else {
      lines.push(
        "        out['metric'] = summarize_" + pad(idx, 5) + "(out.get('score', 0.0))"
      );
    }
    lines.push("    return out", "");
    return lines.join("\n");
  }

  _writeRouter(pkgIdx, startMod, endMod) {
    const pkg = `pkg_${pad(pkgIdx, 3)}`;
    const first = startMod;
    const mid = startMod + Math.floor((endMod - startMod) / 2);
    const last = endMod;
    const targets = Array.from(new Set([first, mid, last]));
    const lines = [
      `"""Package router for ${pkg} connecting head, middle, and tail modules."""`,
    ];
    for (const m of targets) {
      lines.push(`from ${pkg}.mod_${pad(m, 5)} import run_stage_${pad(m, 5)}`);
    }
    lines.push(
      "from core.shared_leaf import finalize_record",
      "from core.models import WorkEnvelope",
      "",
      `def route_${pkg}(payload: dict, branch: str = 'last') -> dict:`,
      "    if branch == 'first':",
      `        res = run_stage_${pad(first, 5)}(payload, mode='fast')`,
      "    elif branch == 'mid':",
      `        res = run_stage_${pad(mid, 5)}(payload, mode='audit')`,
      "    else:",
      `        res = run_stage_${pad(last, 5)}(payload, mode='standard')`,
      `    env = WorkEnvelope(source_id='${pkg}_router', stage=branch, amount=float(res.get('score', 1.0)))`,
      "    return finalize_record(env, 1.05)",
      ""
    );
    this._writeFile(`${pkg}/router.py`, lines.join("\n"));
  }

  _writeEntry() {
    const lastPkg = Math.max(0, this.pkgCount - 1);
    const midPkg = Math.floor(lastPkg / 2);
    const picks = Array.from(new Set([0, midPkg, lastPkg]));
    const lines = [
      '"""Top-level application entry point exercising head, middle, tail, shared, and cycle paths."""',
      "from core.cycles import cycle_ping",
      "from core.models import WorkEnvelope",
      "from core.shared_leaf import finalize_record",
    ];
    for (const p of picks) {
      const pkg = `pkg_${pad(p, 3)}`;
      lines.push(`from ${pkg}.router import route_${pkg}`);
    }
    lines.push(
      "",
      "def main_dispatch(amount: float, target: str = 'tail') -> dict:",
      "    payload = {'amount': amount}",
      "    if target == 'head':",
      "        return route_pkg_000(payload, branch='first')",
      "    elif target == 'mid':",
      `        return route_pkg_${pad(midPkg, 3)}(payload, branch='mid')`,
      "    elif target == 'cycle':",
      "        return cycle_ping(3, 'entry_cycle')",
      "    else:",
      `        tail_res = route_pkg_${pad(lastPkg, 3)}(payload, branch='last')`,
      "        env = WorkEnvelope(source_id='app_entry', stage='final', amount=float(tail_res.get('score', 1.0)))",
      "        return finalize_record(env, 1.0)",
      "",
      "if __name__ == '__main__':",
      "    main_dispatch(25.0, target='tail')",
      ""
    );
    this._writeFile("app_entry.py", lines.join("\n"));
  }

  growToLoc(targetLoc) {
    const touchedPkgs = new Set();
    while (this.totalLoc < targetLoc) {
      const idx = this.moduleCount;
      const pkgIdx = Math.floor(idx / this.modulesPerPkg);
      const pkg = `pkg_${pad(pkgIdx, 3)}`;
      if (pkgIdx >= this.pkgCount) {
        this._writeFile(`${pkg}/__init__.py`, `"""Package ${pkg}."""\n`);
        this.pkgCount = pkgIdx + 1;
      }
      this._writeFile(this._modRelPath(idx), this._buildModuleSource(idx));
      touchedPkgs.add(pkgIdx);
      this.moduleCount += 1;
    }
    for (const p of touchedPkgs) {
      const startMod = p * this.modulesPerPkg;
      const endMod = Math.min(this.moduleCount - 1, startMod + this.modulesPerPkg - 1);
      this._writeRouter(p, startMod, endMod);
    }
    this._writeEntry();
  }

  getTailPaths() {
    const lastMod = this.moduleCount - 1;
    const lastPkgIdx = Math.floor(lastMod / this.modulesPerPkg);
    const lastPkg = `pkg_${pad(lastPkgIdx, 3)}`;
    return {
      tailModRel: this._modRelPath(lastMod),
      tailModFn: `run_stage_${pad(lastMod, 5)}`,
      tailModDefId: `fn:${this._modRelPath(lastMod)}:run_stage_${pad(lastMod, 5)}`,
      tailRouterRel: `${lastPkg}/router.py`,
      tailRouterDefId: `fn:${lastPkg}/router.py:route_${lastPkg}`,
      editTargetRel: this._modRelPath(Math.min(1, lastMod)),
      editCallerRel: this._modRelPath(Math.min(2, lastMod)),
      editCallerDefId: `fn:${this._modRelPath(Math.min(2, lastMod))}:run_stage_${pad(Math.min(2, lastMod), 5)}`,
    };
  }
}

function getSystemMemoryStats() {
  const freeMiB = Math.round(os.freemem() / (1024 * 1024));
  const totalMiB = Math.round(os.totalmem() / (1024 * 1024));
  return { freeMiB, totalMiB };
}

/**
 * Measure isolated Python analyzer execution using Windows psapi.GetProcessMemoryInfo.
 */
function measurePythonSubprocess(args, stdinJson = null, timeoutMs = 180_000) {
  const pyWrapper = `
import ctypes, ctypes.wintypes as w, json, subprocess, sys, time

class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", w.DWORD),
        ("PageFaultCount", w.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]

psapi = ctypes.WinDLL("psapi")
stdin_bytes = sys.stdin.buffer.read() if sys.argv[1] == "1" else None
cmd_args = json.loads(sys.argv[2])
timeout_s = float(sys.argv[3]) / 1000.0
t0 = time.perf_counter()
proc = subprocess.Popen(
    [sys.executable, "-I"] + cmd_args,
    stdin=subprocess.PIPE if stdin_bytes is not None else subprocess.DEVNULL,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
try:
    out, err = proc.communicate(input=stdin_bytes, timeout=timeout_s)
except subprocess.TimeoutExpired:
    proc.kill()
    proc.communicate()
    sys.stderr.write("Python subprocess timed out")
    sys.exit(124)
elapsed_ms = (time.perf_counter() - t0) * 1000.0
counters = PROCESS_MEMORY_COUNTERS()
counters.cb = ctypes.sizeof(counters)
ok = psapi.GetProcessMemoryInfo(int(proc._handle), ctypes.byref(counters), counters.cb)
peak_mib = counters.PeakWorkingSetSize / (1024 * 1024) if ok else 0.0
if proc.returncode != 0:
    sys.stderr.write(err.decode("utf-8", "replace"))
    sys.exit(proc.returncode)
print(json.dumps({
    "elapsedMs": round(elapsed_ms, 1),
    "peakWorkingSetMiB": round(peak_mib, 2),
    "payloadBytes": len(out),
    "payloadMiB": round(len(out) / (1024 * 1024), 3),
}))
`;
  const res = spawnSync(
    "python",
    ["-I", "-c", pyWrapper, stdinJson !== null ? "1" : "0", JSON.stringify(args), String(timeoutMs)],
    {
      input: stdinJson !== null ? stdinJson : undefined,
      encoding: "utf8",
      timeout: timeoutMs + 10_000,
      maxBuffer: 16 * 1024 * 1024,
    }
  );
  if (res.status !== 0) {
    throw new Error(`Python measurement failed (exit ${res.status}): ${res.stderr || res.error?.message}`);
  }
  return JSON.parse(res.stdout.trim());
}

/**
 * Run an isolated Node subprocess for clean process.resourceUsage().maxRSS measurement.
 */
function runIsolatedNodeStage(stageScript, payloadObj, timeoutMs = 240_000) {
  const tmpInput = path.join(os.tmpdir(), `cl-stage-in-${process.pid}-${Date.now()}.json`);
  const tmpOut = path.join(os.tmpdir(), `cl-stage-out-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(tmpInput, JSON.stringify(payloadObj), "utf8");
  try {
    const res = spawnSync(
      process.execPath,
      ["--max-old-space-size=4096", "-e", stageScript, ROOT, tmpInput, tmpOut],
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }
    );
    if (res.status !== 0) {
      throw new Error(`Node stage failed (exit ${res.status}): ${res.stderr || res.stdout || res.error?.message}`);
    }
    return JSON.parse(fs.readFileSync(tmpOut, "utf8"));
  } finally {
    fs.rmSync(tmpInput, { force: true });
    fs.rmSync(tmpOut, { force: true });
  }
}

const NODE_COLD_HOST_STAGE = `
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const ROOT = process.argv[1];
const inp = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const outPath = process.argv[3];

const { analyzeWorkspace } = require(path.join(ROOT, "src", "analyzerRunner"));
const { NavigationState } = require(path.join(ROOT, "src", "navigationState"));
const { layoutWorkspace } = require(path.join(ROOT, "media", "layout"));

(async () => {
  const tScan0 = performance.now();
  const graph = await analyzeWorkspace(inp.workspaceDir, {
    extensionRoot: ROOT,
    maxFiles: 250,
    mode: "auto",
    scalableThresholdFiles: 250,
    summaryMaxFiles: 100000,
    cacheFile: inp.cacheFilePath,
  });
  const hostScanMs = performance.now() - tScan0;

  const tInspect0 = performance.now();
  const hierarchyDefinitions = graph.hierarchy?.definitions?.length || 0;
  const inspectionMs = performance.now() - tInspect0;

  const tLay0 = performance.now();
  const layout = layoutWorkspace(graph.files || [], graph.workspaceEdges || []);
  const layoutMs = performance.now() - tLay0;

  const nav = new NavigationState(graph);

  // Verify coverage and cross-file targets near tail + shared leaf
  const coverage = {
    analysisProfile: graph.analysisProfile,
    fileCount: graph.files.length,
    totalDiscoveredFiles: graph.totalDiscoveredFiles,
    truncated: Boolean(graph.truncated),
    filesTruncated: Boolean(graph.caps && graph.caps.filesTruncated),
    defsTruncated: Boolean((graph.caps && graph.caps.defsTruncated) || (graph.hierarchy && graph.hierarchy.defsTruncated)),
    edgesTruncated: Boolean(graph.caps && graph.caps.edgesTruncated),
    parseErrors: graph.summary?.parseErrors || 0,
    wsEdges: graph.workspaceEdges?.length || 0,
    definitions: graph.hierarchy?.definitions?.length || 0,
    entrySeeds: graph.hierarchy?.entrySeeds?.length || 0,
    positionsCount: layout.positions.size,
  };

  // Verify cross-file chain from app_entry -> tail router -> tail module -> core/shared_leaf.py
  const defById = new Map((graph.hierarchy?.definitions || []).map((d) => [d.id, d]));
  const entryDef = defById.get("fn:app_entry.py:main_dispatch");
  const tailRouterDef = defById.get(inp.tail.tailRouterDefId);
  const tailModDef = defById.get(inp.tail.tailModDefId);
  const sharedLeafDef = defById.get("fn:core/shared_leaf.py:finalize_record");

  const entryTargetsTailRouter = Boolean(entryDef && entryDef.steps.some(
    (s) => s.kind === "branch" && s.branches.some((b) => b.steps.some((st) => st.targetDefId === inp.tail.tailRouterDefId))
  ));
  const routerTargetsTailMod = Boolean(tailRouterDef && tailRouterDef.steps.some(
    (s) => s.kind === "branch" && s.branches.some((b) => b.steps.some((st) => st.targetDefId === inp.tail.tailModDefId))
  ));
  const tailModTargetsSharedLeaf = Boolean(tailModDef && tailModDef.steps.some(
    (s) => s.kind === "branch" && s.branches.some((b) => b.steps.some((st) => st.targetDefId === "fn:core/shared_leaf.py:finalize_record"))
  ));
  const sharedFile = (graph.files || []).find((f) => f.id === "core/shared_leaf.py");
  const sharedIncomingCount = sharedFile ? (sharedFile.incomingFiles || []).length : 0;

  if (inp.graphOutPath) {
    fs.writeFileSync(inp.graphOutPath, JSON.stringify(graph), "utf8");
  }

  const mem = process.memoryUsage();
  const ru = process.resourceUsage();
  fs.writeFileSync(outPath, JSON.stringify({
    hostScanMs: Math.round(hostScanMs),
    inspectionMs: Math.round(inspectionMs),
    layoutMs: Math.round(layoutMs),
    hierarchyDefinitions,
    nodePeakWorkingSetMiB: Math.round((ru.maxRSS / 1024) * 100) / 100,
    nodeHeapUsedMiB: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
    coverage,
    crossFile: {
      hasEntryDef: Boolean(entryDef),
      hasTailRouterDef: Boolean(tailRouterDef),
      hasTailModDef: Boolean(tailModDef),
      hasSharedLeafDef: Boolean(sharedLeafDef),
      entryTargetsTailRouter,
      routerTargetsTailMod,
      tailModTargetsSharedLeaf,
      sharedIncomingCount,
      navTailOk: nav.openFile(inp.tail.tailModRel).ok,
    },
  }), "utf8");
})();
`;

const NODE_UPDATE_STAGE = `
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const ROOT = process.argv[1];
const inp = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const outPath = process.argv[3];
const { analyzeWorkspace } = require(path.join(ROOT, "src", "analyzerRunner"));

(async () => {
  const t0 = performance.now();
  const graph = await analyzeWorkspace(inp.workspaceDir, {
    extensionRoot: ROOT,
    maxFiles: 250,
    mode: "auto",
    scalableThresholdFiles: 250,
    summaryMaxFiles: 100000,
    cacheFile: inp.cacheFilePath,
  });
  const updateMs = performance.now() - t0;

  const callerDef = (graph.hierarchy?.definitions || []).find((d) => d.id === inp.tail.editCallerDefId);
  const callerInvalidated = Boolean(
    callerDef &&
    callerDef.steps.some((s) => s.status === "unresolved" && String(s.label || "").includes("run_stage_"))
  );

  const ru = process.resourceUsage();
  fs.writeFileSync(outPath, JSON.stringify({
    updateMs: Math.round(updateMs),
    nodeUpdatePeakMiB: Math.round((ru.maxRSS / 1024) * 100) / 100,
    scanStats: graph.scanStats || null,
    callerInvalidated,
  }), "utf8");
})();
`;

const NODE_INSPECT_STAGE = `
const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const ROOT = process.argv[1];
const inp = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const outPath = process.argv[3];
const { inspectWorkspaceFile } = require(path.join(ROOT, "src", "analyzerRunner"));

(async () => {
  const t0 = performance.now();
  const detail = await inspectWorkspaceFile(inp.workspaceDir, inp.tail.tailModRel, {
    extensionRoot: ROOT,
  });
  const inspectMs = performance.now() - t0;
  const ru = process.resourceUsage();
  fs.writeFileSync(outPath, JSON.stringify({
    inspectMs: Math.round(inspectMs),
    nodeInspectPeakMiB: Math.round((ru.maxRSS / 1024) * 100) / 100,
    detailLoaded: Boolean(detail && detail.detailLoaded),
    componentsCount: detail?.internal?.components?.length || 0,
    callablesCount: detail?.callables?.length || 0,
    localDfNodes: detail?.dataFlow?.nodes?.length || 0,
  }), "utf8");
})();
`;

const NODE_WEBVIEW_STAGE = `
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { performance } = require("node:perf_hooks");

const ROOT = process.argv[1];
const inp = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const outPath = process.argv[3];

const { NavigationState } = require(path.join(ROOT, "src", "navigationState"));
const { buildWebviewHtml } = require(path.join(ROOT, "src", "webviewHtml"));

// Reuse lightweight DOM harness pattern from test/v07-hierarchy-scalable.test.js
function createMiniDom(html) {
  const elementsById = new Map();
  class ClassList {
    constructor(el) { this.el = el; }
    _list() { return (this.el._attrs.get("class") || "").split(/\\s+/).filter(Boolean); }
    _set(list) { this.el._attrs.set("class", Array.from(new Set(list)).join(" ")); }
    add(...names) { const c = this._list(); for (const n of names) if (n) c.push(n); this._set(c); }
    remove(...names) { const d = new Set(names); this._set(this._list().filter((x) => !d.has(x))); }
    contains(name) { return this._list().includes(name); }
    toggle(name, force) {
      const has = this.contains(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next && !has) this.add(name);
      if (!next && has) this.remove(name);
      return next;
    }
  }
  class El {
    constructor(tag) {
      this.tagName = String(tag || "div").toUpperCase();
      this.children = [];
      this.parentNode = null;
      this._attrs = new Map();
      this._listeners = new Map();
      this._text = "";
      this._innerHTML = "";
      this.style = {};
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.scrollTop = 0;
      this.classList = new ClassList(this);
      this.dataset = new Proxy({}, {
        get: (_, p) => this._attrs.get("data-" + String(p).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())),
        set: (_, p, v) => { this._attrs.set("data-" + String(p).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase()), String(v)); return true; },
      });
    }
    get id() { return this._attrs.get("id") || ""; }
    set id(v) { this._attrs.set("id", String(v)); elementsById.set(String(v), this); }
    get className() { return this._attrs.get("class") || ""; }
    set className(v) { this._attrs.set("class", String(v)); }
    get clientWidth() { return 1200; }
    get clientHeight() { return 800; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 }; }
    setAttribute(k, v) {
      this._attrs.set(k, String(v));
      if (k === "id") elementsById.set(String(v), this);
      if (k === "checked") this.checked = true;
      if (k === "hidden") this.hidden = true;
    }
    getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
    hasAttribute(k) { return this._attrs.has(k); }
    removeAttribute(k) { this._attrs.delete(k); if (k === "hidden") this.hidden = false; }
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
    get textContent() { return this.children.length === 0 ? this._text : this._text + this.children.map((c) => c.textContent).join(""); }
    set textContent(v) { this.children = []; this._text = String(v ?? ""); this._innerHTML = this._text; }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(s) { this._innerHTML = String(s || ""); this.children = []; this._text = ""; parseFrag(this._innerHTML, this); }
    addEventListener(t, fn) { if (!this._listeners.has(t)) this._listeners.set(t, []); this._listeners.get(t).push(fn); }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      ev.currentTarget = this;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => { ev._stopped = true; });
      for (const fn of (this._listeners.get(ev.type) || [])) fn.call(this, ev);
      if (!ev._stopped && this.parentNode) this.parentNode.dispatchEvent(ev);
    }
    click() { this.dispatchEvent({ type: "click", button: 0 }); }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    matches(sel) { return sel.split(",").some((p) => matchSel(this, p.trim())); }
    closest(sel) { let cur = this; while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentNode; } return null; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => { for (const c of n.children) { if (c.matches(sel)) out.push(c); walk(c); } };
      walk(this);
      return out;
    }
  }
  function matchSel(el, sel) {
    if (!sel) return false;
    let rest = sel;
    const attrRegex = /\\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\\]/g;
    let am;
    while ((am = attrRegex.exec(sel)) !== null) {
      const val = el.getAttribute(am[1]);
      if (val === null) return false;
      if (am[2] !== undefined && val !== am[2]) return false;
    }
    rest = rest.replace(attrRegex, "");
    const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch) { if (el.tagName !== tagMatch[1].toUpperCase()) return false; rest = rest.slice(tagMatch[1].length); }
    for (const im of (rest.match(/#([a-zA-Z0-9_-]+)/g) || [])) if (el.id !== im.slice(1)) return false;
    for (const cm of (rest.match(/\\.([a-zA-Z0-9_-]+)/g) || [])) if (!el.classList.contains(cm.slice(1))) return false;
    return true;
  }
  const VOID = new Set(["meta", "link", "input", "br", "hr", "img"]);
  function parseFrag(frag, root) {
    const stack = [root];
    const re = /<(\\/?)([a-zA-Z0-9_-]+)([^>]*?)(\\/?)>|([^<]+)/g;
    let m;
    while ((m = re.exec(frag)) !== null) {
      if (m[5] !== undefined) { stack[stack.length - 1]._text += m[5]; continue; }
      const isClose = m[1] === "/";
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || "";
      const selfClose = m[4] === "/" || VOID.has(tag);
      if (isClose) { if (stack.length > 1) stack.pop(); continue; }
      const el = new El(tag);
      const ar = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let a;
      while ((a = ar.exec(attrStr)) !== null) el.setAttribute(a[1], a[2] !== undefined ? a[2] : "");
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
  }
  const doc = {
    body: new El("body"),
    activeElement: null,
    createElement: (t) => new El(t),
    createElementNS: (_ns, t) => new El(t),
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: (s) => doc.body.querySelector(s),
    querySelectorAll: (s) => doc.body.querySelectorAll(s),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const bodyMatch = html.match(/<body[^>]*>([\\s\\S]*)<\\/body>/i);
  parseFrag(bodyMatch ? bodyMatch[1] : html, doc.body);
  return doc;
}

const graph = JSON.parse(fs.readFileSync(inp.graphPath, "utf8"));
const detail = JSON.parse(fs.readFileSync(inp.detailPath, "utf8"));
const nav = new NavigationState(graph);

const html = buildWebviewHtml({
  cspSource: "vscode-webview://bench",
  styleUri: "circuit.css",
  layoutUri: "layout.js",
  traceUri: "dataflowTrace.js",
  presentationUri: "presentation.js",
  relationsUri: "circuitRelations.js",
  scriptUri: "circuit.js",
  nonce: "bench",
});
const doc = createMiniDom(html);
const listeners = new Map();
const posted = [];
const win = {
  document: doc,
  __CIRCUITLENS_TEST_OPTS__: {},
  acquireVsCodeApi: () => ({
    postMessage: (m) => posted.push(m),
    getState: () => null,
    setState: () => {},
  }),
  addEventListener: (t, fn) => { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
  dispatchMessage: (data) => { for (const fn of (listeners.get("message") || [])) fn({ data }); },
  requestAnimationFrame: (cb) => { cb(); return 1; },
  cancelAnimationFrame: () => {},
  setTimeout,
  clearTimeout,
};
win.window = win;
const ctx = vm.createContext({
  window: win,
  document: doc,
  console,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: win.requestAnimationFrame,
  cancelAnimationFrame: win.cancelAnimationFrame,
  Map, Set, Array, Object, String, Number, Math, JSON, RegExp, Date, Error,
});
for (const file of ["layout.js", "dataflowTrace.js", "presentation.js", "circuitRelations.js", "circuit.js"]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, "media", file), "utf8"), ctx, { filename: file });
}

const tInit0 = performance.now();
win.dispatchMessage({
  type: "graphData",
  experienceLevel: "developer",
  wireMode: "simple",
  graph,
  navigation: nav.getSnapshot(),
});
const webviewInitMs = performance.now() - tInit0;

const initialChips = doc.getElementById("circuit-svg").querySelectorAll(".chip-group").length;
const initialWires = doc.getElementById("circuit-svg").querySelectorAll(".wire-group").length;

// Navigation near tail in Circuit Map via Search -> chip centered in viewport -> openFile detail
const tMapNav0 = performance.now();
const searchInput = doc.getElementById("search-input");
searchInput.value = inp.tail.tailModRel;
searchInput.dispatchEvent({ type: "input" });
const mapSearchMatch = doc.getElementById("search-results").querySelector(".search-item");
const mapTailFoundInSearch = Boolean(mapSearchMatch);
if (mapSearchMatch) {
  mapSearchMatch.click();
}
const tailChipVisibleInMap = doc.getElementById("circuit-svg")
  .querySelectorAll(".chip-group")
  .some((c) => c.getAttribute("data-node-id") === inp.tail.tailModRel);
assert.ok(mapTailFoundInSearch, "Tail file missing from map search");
assert.ok(tailChipVisibleInMap, "Tail file not visible in the map");

// Open tail file on-demand detail inside Circuit Map
nav.openFile(inp.tail.tailModRel);
win.dispatchMessage({
  type: "navigationUpdate",
  navigation: nav.getSnapshot(),
  fileDetail: detail,
});
const tailDetailChips = doc.getElementById("circuit-svg").querySelectorAll(".chip-group").length;
// Return to workspace before switching tab
nav.goToWorkspace();
win.dispatchMessage({ type: "navigationUpdate", navigation: nav.getSnapshot() });
const navMapTailMs = performance.now() - tMapNav0;

// Navigation near tail in Hierarchy tab via Search -> tail function
const tHierNav0 = performance.now();
doc.getElementById("tab-hierarchy").click();
const hierDomRowsInitial = doc.getElementById("hierarchy-tree").querySelectorAll(".hier-card").length;
searchInput.value = inp.tail.tailModFn;
searchInput.dispatchEvent({ type: "input" });
const hierSearchMatch = doc.getElementById("search-results").querySelector(".search-item");
const hierTailFoundInSearch = Boolean(hierSearchMatch);
if (hierSearchMatch) {
  hierSearchMatch.click();
}
const hierTree = doc.getElementById("hierarchy-tree");
const hierRowsAfterTailSearch = hierTree.querySelectorAll(".hier-card");
const tailPathKey = "lib-def:" + inp.tail.tailModRel + ":" + inp.tail.tailModDefId;
const cardAtPath = (pathKey) => hierTree.querySelectorAll(".hier-card")
  .find((card) => card.getAttribute("data-path-key") === pathKey);
const tailCard = cardAtPath(tailPathKey);
const hierTailRowSelected = hierRowsAfterTailSearch.some(
  (r) => r.getAttribute("data-path-key") === tailPathKey &&
    r.getAttribute("data-def-id") === inp.tail.tailModDefId && r.classList.contains("selected")
);
assert.ok(hierTailFoundInSearch, "Tail function missing from hierarchy search");
assert.ok(hierTailRowSelected, "Hierarchy search did not select the tail function card");
const hierDetailText = doc.getElementById("hierarchy-detail").textContent || "";
const hierDetailHasTail = hierDetailText.includes(inp.tail.tailModRel);
assert.ok(hierDetailHasTail, "Hierarchy detail does not identify the tail file");
// Locate the exact branch and arm by their resolved target in the graph.
// SVG cards are rebuilt after each expansion, so resolve each path again.
const sharedDefId = "fn:core/shared_leaf.py:finalize_record";
const tailDef = graph.hierarchy.definitions.find((def) => def.id === inp.tail.tailModDefId);
assert.ok(tailDef, "Tail definition missing from graph");
let branchIndex = -1, armIndex = -1, callIndex = -1;
for (let i = 0; i < tailDef.steps.length && branchIndex < 0; i++) {
  const step = tailDef.steps[i];
  if (step.kind !== "branch") continue;
  for (let j = 0; j < (step.branches || []).length; j++) {
    const k = (step.branches[j].steps || []).findIndex((call) =>
      call.kind === "call" && call.targetDefId === sharedDefId);
    if (k >= 0) { branchIndex = i; armIndex = j; callIndex = k; break; }
  }
}
assert.ok(branchIndex >= 0, "Tail definition has no branch calling the shared target");
function expandCard(pathKey) {
  const card = cardAtPath(pathKey);
  assert.ok(card, "Missing hierarchy card at " + pathKey);
  assert.equal(card.getAttribute("aria-expanded"), "false", "Expected collapsed card at " + pathKey);
  const toggle = card.querySelector(".hier-toggle");
  assert.ok(toggle, "Missing expansion control at " + pathKey);
  toggle.click();
  assert.equal(cardAtPath(pathKey)?.getAttribute("aria-expanded"), "true", "Card did not expand at " + pathKey);
}
expandCard(tailPathKey);
const branchPath = tailPathKey + "/s" + branchIndex;
expandCard(branchPath);
const armPath = branchPath + "/b" + armIndex;
expandCard(armPath);
const sharedCard = cardAtPath(armPath + "/s" + callIndex);
const hierHasSharedBranchTarget = Boolean(sharedCard && sharedCard.getAttribute("data-def-id") === sharedDefId);
assert.ok(hierHasSharedBranchTarget, "Expanded hierarchy branch did not show the shared target");
doc.getElementById("btn-hier-back").click();
const hierBackOk = doc.getElementById("btn-hier-back").classList.contains("hidden");
assert.ok(hierBackOk, "Hierarchy back did not restore the initial history state");
const navHierTailMs = performance.now() - tHierNav0;

const ru = process.resourceUsage();
fs.writeFileSync(outPath, JSON.stringify({
  webviewInitMs: Math.round(webviewInitMs),
  navMapTailMs: Math.round(navMapTailMs),
  navHierTailMs: Math.round(navHierTailMs),
  nodeWebviewPeakMiB: Math.round((ru.maxRSS / 1024) * 100) / 100,
  initialChips,
  initialWires,
  mapTailFoundInSearch,
  tailChipVisibleInMap,
  tailDetailChips,
  hierDomRowsInitial,
  hierDomRowsAfterTailSearch: hierRowsAfterTailSearch.length,
  hierTailFoundInSearch,
  hierTailRowSelected,
  hierDetailHasTail,
  hierHasSharedBranchTarget,
  hierBackOk,
}), "utf8");
`;

async function runBenchmark() {
  const opts = parseArgs(process.argv.slice(2));
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v7-bench-"));
  const workspaceDir = path.join(tmpBase, "bench_repo");
  const cachePath = path.join(tmpBase, "pass1_cache.json.gz");
  const pyCachePath = path.join(tmpBase, "py_pass1_cache.json.gz");
  const graphPath = path.join(tmpBase, "graph.json");
  const detailPath = path.join(tmpBase, "detail.json");
  if (fs.existsSync(cachePath)) fs.rmSync(cachePath, { force: true });

  const results = {
    timestamp: new Date().toISOString(),
    environment: {
      os: `${os.type()} ${os.release()} ${os.arch()}`,
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model || "unknown",
      totalRamMiB: Math.round(os.totalmem() / (1024 * 1024)),
      nodeVersion: process.version,
    },
    tiers: [],
  };

  try {
    const gen = new IncrementalPythonProject(workspaceDir);

    for (const sizeKey of opts.sizes) {
      const targetLoc = SIZE_TARGETS[sizeKey];
      const memBefore = getSystemMemoryStats();
      if (memBefore.freeMiB < 1500) {
        results.tiers.push({
          sizeKey,
          targetLoc,
          skipped: true,
          reason: `Low free physical RAM (${memBefore.freeMiB} MiB < 1500 MiB safety floor)`,
        });
        break;
      }

      const tGen0 = performance.now();
      gen.growToLoc(targetLoc);
      const genMs = Math.round(performance.now() - tGen0);
      const tail = gen.getTailPaths();
      const actualFiles = gen.files.size;
      const actualLoc = gen.totalLoc;

      console.error(`\n[${sizeKey}] Generated ${actualLoc} LOC across ${actualFiles} files in ${genMs}ms (free RAM=${memBefore.freeMiB} MiB)`);

      const tierReport = {
        sizeKey,
        targetLoc,
        actualLoc,
        actualFiles,
        pkgCount: gen.pkgCount,
        generationExcludedMs: genMs,
        freeRamBeforeMiB: memBefore.freeMiB,
      };

      try {
        if (fs.existsSync(cachePath)) fs.rmSync(cachePath, { force: true });
        if (fs.existsSync(pyCachePath)) fs.rmSync(pyCachePath, { force: true });
        // 1. Isolated Python cold analyzer measurement (matching production default flags)
        const analyzerScript = path.join(ROOT, "analyzer", "analyze_python.py");
        const pyCold = measurePythonSubprocess(
          [
            analyzerScript,
            workspaceDir,
            "--max-files", "250",
            "--mode", "auto",
            "--scalable-threshold-files", "250",
            "--summary-max-files", "100000",
            "--cache-file", pyCachePath,
          ],
          null,
          240_000
        );
        tierReport.pythonCold = pyCold;
        console.error(`  Python cold: ${pyCold.elapsedMs}ms, peak=${pyCold.peakWorkingSetMiB} MiB, payload=${pyCold.payloadMiB} MiB`);

        // 2. Isolated Node cold host + model layout + inspection
        const hostCold = runIsolatedNodeStage(NODE_COLD_HOST_STAGE, {
          workspaceDir,
          tail,
          cacheFilePath: cachePath,
          graphOutPath: graphPath,
        }, 240_000);
        tierReport.nodeCold = hostCold;
        console.error(
          `  Node cold: scan=${hostCold.hostScanMs}ms, layout=${hostCold.layoutMs}ms, inspect=${hostCold.inspectionMs}ms, ` +
            `peak=${hostCold.nodePeakWorkingSetMiB} MiB, files=${hostCold.coverage.fileCount}/${actualFiles}, ` +
            `trunc=${hostCold.coverage.truncated || hostCold.coverage.filesTruncated || hostCold.coverage.defsTruncated || hostCold.coverage.edgesTruncated}`
        );

        // 3. Single-file edit + incremental rescan (isolated Python + Node)
        const editAbs = path.join(workspaceDir, tail.editTargetRel);
        const origEditSrc = fs.readFileSync(editAbs, "utf8");
        const modIdx = Number(tail.editTargetRel.match(/mod_(\d+)/)[1]);
        const editedSrc = origEditSrc.replace(
          new RegExp(`def run_stage_${pad(modIdx, 5)}`, "g"),
          `def renamed_stage_${pad(modIdx, 5)}`
        );
        fs.writeFileSync(editAbs, editedSrc, "utf8");
        const futureSec = Date.now() / 1000 + 3;
        fs.utimesSync(editAbs, futureSec, futureSec);

        const pyUpdateArgs = [
          analyzerScript,
          workspaceDir,
          "--max-files", "250",
          "--mode", "auto",
          "--scalable-threshold-files", "250",
          "--summary-max-files", "100000",
          "--cache-file", pyCachePath,
        ];
        const pyUpdate = measurePythonSubprocess(pyUpdateArgs, null, 240_000);
        const nodeUpdate = runIsolatedNodeStage(NODE_UPDATE_STAGE, {
          workspaceDir,
          cacheFilePath: cachePath,
          tail,
        }, 240_000);
        // Restore original file before next tier so cross-file links stay intact
        fs.writeFileSync(editAbs, origEditSrc, "utf8");
        fs.utimesSync(editAbs, futureSec + 1, futureSec + 1);

        tierReport.update = { pyUpdate, nodeUpdate };
        console.error(
          `  Update (1 edit): py=${pyUpdate.elapsedMs}ms (${pyUpdate.peakWorkingSetMiB} MiB), ` +
            `node=${nodeUpdate.updateMs}ms (${nodeUpdate.nodeUpdatePeakMiB} MiB), ` +
            `reused=${nodeUpdate.scanStats?.reusedFiles ?? "n/a"}/${actualFiles}, callerInvalidated=${nodeUpdate.callerInvalidated}`
        );

        // 4. On-demand single-file inspection near tail (isolated Python + Node)
        const pyInspect = measurePythonSubprocess(
          [analyzerScript, workspaceDir, "--inspect-file", tail.tailModRel, "--summary-max-files", "100000"],
          null,
          60_000
        );
        const nodeInspect = runIsolatedNodeStage(NODE_INSPECT_STAGE, {
          workspaceDir,
          tail,
        });
        // Also save detail JSON for webview stage
        const detailProc = spawnSync(
          "python",
          ["-I", analyzerScript, workspaceDir, "--inspect-file", tail.tailModRel, "--summary-max-files", "100000"],
          { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
        );
        fs.writeFileSync(detailPath, detailProc.stdout, "utf8");
        tierReport.inspectTail = { pyInspect, nodeInspect };
        console.error(
          `  Inspect tail: py=${pyInspect.elapsedMs}ms (${pyInspect.peakWorkingSetMiB} MiB), ` +
            `node=${nodeInspect.inspectMs}ms (${nodeInspect.nodeInspectPeakMiB} MiB)`
        );

        // 5. Real webview logic & DOM tail navigation in both tabs
        const webviewRes = runIsolatedNodeStage(NODE_WEBVIEW_STAGE, {
          graphPath,
          detailPath,
          tail,
        });
        tierReport.webview = webviewRes;
        console.error(
          `  Webview: init=${webviewRes.webviewInitMs}ms, mapTailNav=${webviewRes.navMapTailMs}ms (visible=${webviewRes.tailChipVisibleInMap}), ` +
            `hierTailNav=${webviewRes.navHierTailMs}ms (selected=${webviewRes.hierTailRowSelected}), peak=${webviewRes.nodeWebviewPeakMiB} MiB`
        );
      } catch (err) {
        tierReport.error = err instanceof Error ? err.message : String(err);
        console.error(`  [${sizeKey}] ERROR: ${tierReport.error}`);
      }

      results.tiers.push(tierReport);
      if (opts.out) {
        fs.mkdirSync(path.dirname(opts.out), { recursive: true });
        fs.writeFileSync(opts.out, JSON.stringify(results, null, 2), "utf8");
      }
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  console.log(JSON.stringify(results, null, 2));
  if (results.tiers.some((tier) => tier.error)) process.exitCode = 1;
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
