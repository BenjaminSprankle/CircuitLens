#!/usr/bin/env node
/**
 * Reproducible memory & latency benchmark for CircuitLens VSIX vs workspace build.
 * Measures Windows process Peak Working Set (MiB), Node JS heap (MiB),
 * serialized JSON payload size (MiB), scan time, tour/trace times, and repeated switching/rescanning.
 *
 * Usage:
 *   node scripts/benchmark.js [vsix-or-dir ...]
 * Default compares circuitlens-0.3.0.vsix (extracted to an isolated temp dir) against current workspace.
 */

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const v8 = require("node:v8");

const ROOT = path.resolve(__dirname, "..");

function createConnectedWorkload(dir, fileCount = 220) {
  fs.mkdirSync(dir, { recursive: true });
  const pkgCount = 8;
  const pkgs = Array.from({ length: pkgCount }, (_, i) => `pkg_${i}`);

  // Shared core models & utilities
  fs.writeFileSync(
    path.join(dir, "core_models.py"),
    [
      '"""Core shared data structures."""',
      "from dataclasses import dataclass",
      "",
      "DEFAULT_TAX_RATE = 0.08",
      "DEFAULT_DISCOUNT = 0.10",
      "",
      "@dataclass",
      "class LineItem:",
      "    sku: str",
      "    price: float",
      "    qty: int = 1",
      "",
      "    def subtotal(self) -> float:",
      "        return self.price * self.qty",
      "",
      "class Ledger:",
      "    def __init__(self, owner: str):",
      "        self.owner = owner",
      "        self.entries = []",
      "",
      "    def record(self, amount: float) -> float:",
      "        self.entries.append(amount)",
      "        return sum(self.entries)",
    ].join("\n"),
    "utf8"
  );

  for (const pkg of pkgs) {
    const pdir = path.join(dir, pkg);
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, "__init__.py"), "", "utf8");
  }

  const remaining = fileCount - (1 + pkgCount + 1); // core_models + __init__.py + app_main
  for (let i = 0; i < remaining; i += 1) {
    const pkgIdx = i % pkgCount;
    const pkg = pkgs[pkgIdx];
    const modName = `worker_${i}`;
    const prevIdx = i > 0 ? i - 1 : null;
    const prevPkg = prevIdx !== null ? pkgs[prevIdx % pkgCount] : null;
    const prevImport =
      prevIdx !== null
        ? `from ${prevPkg}.worker_${prevIdx} import process_batch_${prevIdx}\n`
        : "";
    const prevCall =
      prevIdx !== null ? `carried = process_batch_${prevIdx}(items, factor)` : "carried = total";

    const lines = [
      `"""Module ${pkg}.${modName} handling batch stage ${i}."""`,
      "import json",
      "from core_models import DEFAULT_DISCOUNT, DEFAULT_TAX_RATE, Ledger, LineItem",
      prevImport,
      `class Processor_${i}:`,
      "    def __init__(self, rate: float = DEFAULT_TAX_RATE):",
      "        self.rate = rate",
      "        self.ledger = Ledger('batch')",
      "",
      "    def compute_fee(self, base: float, rush: bool = False) -> float:",
      "        fee = base * self.rate",
      "        if rush:",
      "            fee = fee * 1.5",
      "        return self.ledger.record(fee)",
      "",
      `def normalize_item_${i}(raw_price: float, qty: int) -> LineItem:`,
      `    return LineItem(sku="SKU-${i}", price=raw_price, qty=qty)`,
      "",
      `def process_batch_${i}(items: list, factor: float = 1.0) -> float:`,
      "    total = 0.0",
      "    for entry in items:",
      "        if isinstance(entry, dict):",
      "            val = entry.get('price', 0.0)",
      "            total += val * factor",
      "        else:",
      "            total += entry",
      `    ${prevCall}`,
      "    if carried > 100.0:",
      "        discount = carried * DEFAULT_DISCOUNT",
      "        adjusted = carried - discount",
      "    else:",
      "        adjusted = carried",
      `    proc = Processor_${i}()`,
      "    fee = proc.compute_fee(adjusted, rush=(factor > 1.2))",
      "    return adjusted + fee",
    ];
    if (i % 15 === 0) {
      lines.push(
        "",
        `def dynamic_hook_${i}(adapter, payload):`,
        "    hook = getattr(adapter, 'run', None)",
        "    if hook is not None:",
        "        return hook(payload)",
        "    return adapter.fallback(payload)"
      );
    }
    fs.writeFileSync(path.join(dir, pkg, `${modName}.py`), lines.join("\n"), "utf8");
  }

  const lastIdx = remaining - 1;
  const lastPkg = pkgs[lastIdx % pkgCount];
  fs.writeFileSync(
    path.join(dir, "app_main.py"),
    [
      '"""Application entry orchestrating connected pipeline."""',
      `from ${lastPkg}.worker_${lastIdx} import process_batch_${lastIdx}`,
      "from core_models import DEFAULT_TAX_RATE",
      "",
      "def run_pipeline(raw_items: list, scale: float = 1.0) -> str:",
      `    final_amount = process_batch_${lastIdx}(raw_items, factor=scale)`,
      "    tax = final_amount * DEFAULT_TAX_RATE",
      "    return f'{final_amount + tax:.2f}'",
      "",
      "if __name__ == '__main__':",
      "    print(run_pipeline([{'price': 55.0}, {'price': 70.0}], scale=1.25))",
    ].join("\n"),
    "utf8"
  );
}

function extractVsix(vsixPath, destDir) {
  const pyScript = `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    zf.extractall(sys.argv[2])
`;
  const res = spawnSync("python", ["-I", "-c", pyScript, vsixPath, destDir], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`Failed extracting ${vsixPath}: ${res.stderr}`);
  }
  return path.join(destDir, "extension");
}

function measurePythonAnalyzer(extensionRoot, workloadDir, maxFiles = 250) {
  const analyzerScript = path.join(extensionRoot, "analyzer", "analyze_python.py");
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
t0 = time.perf_counter()
proc = subprocess.Popen(
    [sys.executable, "-I", sys.argv[1], sys.argv[2], "--max-files", sys.argv[3]],
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
out, err = proc.communicate()
elapsed_ms = (time.perf_counter() - t0) * 1000.0
counters = PROCESS_MEMORY_COUNTERS()
counters.cb = ctypes.sizeof(counters)
ok = psapi.GetProcessMemoryInfo(int(proc._handle), ctypes.byref(counters), counters.cb)
peak_mib = counters.PeakWorkingSetSize / (1024 * 1024) if ok else 0.0
if proc.returncode != 0:
    sys.stderr.write(err.decode("utf-8", "replace"))
    sys.exit(proc.returncode)
print(json.dumps({
    "pythonElapsedMs": round(elapsed_ms, 1),
    "pythonPeakWorkingSetMiB": round(peak_mib, 2),
    "payloadBytes": len(out),
    "payloadMiB": round(len(out) / (1024 * 1024), 3),
}))
`;
  const res = spawnSync(
    "python",
    ["-I", "-c", pyWrapper, analyzerScript, workloadDir, String(maxFiles)],
    { encoding: "utf8" }
  );
  if (res.status !== 0) {
    throw new Error(`Python benchmark failed: ${res.stderr}`);
  }
  return JSON.parse(res.stdout.trim());
}

function measureNodeHost(extensionRoot, workloadDir, maxFiles = 250) {
  const hostRunner = `
const path = require("node:path");
const v8 = require("node:v8");
const { performance } = require("node:perf_hooks");

const extRoot = process.argv[1];
const workloadDir = process.argv[2];
const maxFiles = Number(process.argv[3]);

const { analyzeWorkspace } = require(path.join(extRoot, "src", "analyzerRunner"));
const { NavigationState } = require(path.join(extRoot, "src", "navigationState"));
const walkthroughMod = require(path.join(extRoot, "src", "walkthrough"));
const dfTrace = require(path.join(extRoot, "media", "dataflowTrace"));

(async () => {
  const tScan0 = performance.now();
  const graph = await analyzeWorkspace(workloadDir, { extensionRoot: extRoot, maxFiles });
  const scanMs = performance.now() - tScan0;

  const nav = new NavigationState(graph);
  const tTour0 = performance.now();
  const levels = walkthroughMod.EXPERIENCE_LEVELS || ["default"];
  let wt = walkthroughMod.buildWalkthrough(graph, { mode: "quick", level: "beginner" });
  let wtFull = walkthroughMod.buildWalkthrough(graph, { mode: "full", level: "beginner" });

  // Open 10 files & run traces + level/tour switches
  const sampleFiles = graph.files.slice(0, 10);
  for (const f of sampleFiles) {
    nav.openFile(f.id);
    walkthroughMod.buildFileWalkthrough(f, graph.dataFlow, { level: "beginner" });
  }
  if (walkthroughMod.buildFunctionWalkthrough) {
    const f0 = graph.files.find((f) => f.id === "app_main.py") || graph.files[0];
    for (const lvl of ["beginner", "developer", "expert"]) {
      walkthroughMod.buildFunctionWalkthrough(f0, "fn:app_main.py:run_pipeline", graph, { level: lvl });
    }
  }
  const dfIndex = dfTrace.buildDataFlowIndex(graph.dataFlow);
  const startNode = dfIndex.searchableValues[0];
  let traceCount = 0;
  if (startNode) {
    for (let i = 0; i < 12; i += 1) {
      const tr = dfTrace.traceValue(dfIndex, startNode.id, { direction: "both" });
      traceCount = tr.backward.length + tr.forward.length;
    }
  }
  // Simulate 15 repeated level/tour switches
  for (let r = 0; r < 15; r += 1) {
    const lvl = levels[r % levels.length];
    wt = walkthroughMod.buildWalkthrough(graph, { mode: "quick", level: lvl });
    wtFull = null;
  }
  const tourAndSwitchMs = performance.now() - tTour0;

  const mem = process.memoryUsage();
  const resUsage = process.resourceUsage();
  const heapStats = v8.getHeapStatistics();

  console.log(JSON.stringify({
    fileCount: graph.summary?.fileCount || graph.files.length,
    wsEdges: graph.workspaceEdges?.length || 0,
    dfNodes: graph.dataFlow?.stats?.nodeCount || 0,
    dfEdges: graph.dataFlow?.stats?.edgeCount || 0,
    hostScanMs: Math.round(scanMs),
    tourAndSwitchMs: Math.round(tourAndSwitchMs),
    nodePeakWorkingSetMiB: Math.round((resUsage.maxRSS / 1024) * 100) / 100,
    nodeRssMiB: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
    nodeHeapUsedMiB: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
    nodeHeapTotalMiB: Math.round((mem.heapTotal / (1024 * 1024)) * 100) / 100,
    nodeHeapLimitMiB: Math.round((heapStats.heap_size_limit / (1024 * 1024)) * 100) / 100,
    quickSteps: wt.length,
    traceHops: traceCount,
  }));
})();
`;
  const res = spawnSync(
    process.execPath,
    ["-e", hostRunner, extensionRoot, workloadDir, String(maxFiles)],
    { encoding: "utf8" }
  );
  if (res.status !== 0) {
    throw new Error(`Node benchmark failed: ${res.stderr}`);
  }
  return JSON.parse(res.stdout.trim());
}

function runTarget(label, targetPath, workloadDir, tmpBase) {
  let extRoot = targetPath;
  if (targetPath.endsWith(".vsix")) {
    const extractDir = path.join(tmpBase, `extract-${path.basename(targetPath, ".vsix")}`);
    extRoot = extractVsix(targetPath, extractDir);
  }
  const py = measurePythonAnalyzer(extRoot, workloadDir, 250);
  const node = measureNodeHost(extRoot, workloadDir, 250);
  return { label, ...py, ...node };
}

function main() {
  const args = process.argv.slice(2);
  const targets = args.length > 0
    ? args.map((a) => ({ label: path.basename(a), path: path.resolve(ROOT, a) }))
    : [
        { label: "v0.3.0 VSIX", path: path.join(ROOT, "circuitlens-0.3.0.vsix") },
        { label: "Current Workspace", path: ROOT },
      ];

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-bench-"));
  const workloadDir = path.join(tmpBase, "connected-workload");
  try {
    createConnectedWorkload(workloadDir, 220);
    const results = [];
    for (const t of targets) {
      if (!fs.existsSync(t.path)) {
        console.warn(`Skipping missing target: ${t.path}`);
        continue;
      }
      results.push(runTarget(t.label, t.path, workloadDir, tmpBase));
    }
    console.log(JSON.stringify(results, null, 2));
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

main();
