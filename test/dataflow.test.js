const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { buildDataFlowIndex, traceValue } = require("../media/dataflowTrace");
const { buildWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const SAMPLE_PROJECT = path.join(EXTENSION_ROOT, "sample-project");

async function withTempWorkspace(filesMap, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-df-test-"));
  try {
    for (const [rel, content] of Object.entries(filesMap)) {
      const full = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return await fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("traces sample-project cross-file data flow from raw_lines through readings, alerts, and format_report return", async () => {
  const graph = await analyzeWorkspace(SAMPLE_PROJECT, { extensionRoot: EXTENSION_ROOT });
  assert.ok(graph.dataFlow && Array.isArray(graph.dataFlow.nodes) && Array.isArray(graph.dataFlow.edges));

  // Verify language-neutral record fields
  for (const n of graph.dataFlow.nodes) {
    assert.ok(typeof n.file === "string" && typeof n.symbol === "string" && typeof n.line === "number");
    assert.ok(typeof n.kind === "string" && typeof n.certainty === "string" && typeof n.evidence === "string");
  }
  for (const e of graph.dataFlow.edges) {
    assert.ok(typeof e.file === "string" && typeof e.line === "number" && typeof e.relation === "string");
    assert.ok(typeof e.certainty === "string" && typeof e.evidence === "string");
  }

  const index = buildDataFlowIndex(graph.dataFlow);
  const rawLinesNode = graph.dataFlow.nodes.find(
    (n) => n.file === "main.py" && n.scope === "run_pipeline" && n.symbol === "raw_lines" && n.kind === "parameter"
  );
  assert.ok(rawLinesNode, "main.py run_pipeline(raw_lines) parameter node should exist");

  const fwd = traceValue(index, rawLinesNode.id, { direction: "forward" });
  const hit = (file, scope, symbol) =>
    fwd.forward.some((s) => s.node.file === file && s.node.scope === scope && s.node.symbol === symbol);

  assert.ok(hit("pipeline/ingest.py", "load_readings", "raw_lines"), "Should enter load_readings(raw_lines)");
  assert.ok(hit("main.py", "run_pipeline", "readings"), "Should return into main.py readings");
  assert.ok(hit("pipeline/transform.py", "detect_anomalies", "readings"), "Should pass readings into detect_anomalies");
  assert.ok(hit("main.py", "run_pipeline", "alerts"), "Should return into main.py alerts");
  assert.ok(hit("reporting/formatter.py", "format_report", "alerts"), "Should pass alerts into format_report");
  assert.ok(hit("main.py", "run_pipeline", "<return>"), "Should reach run_pipeline return");

  // Trace backward from main.py run_pipeline.<return>
  const runReturnNode = graph.dataFlow.nodes.find(
    (n) => n.file === "main.py" && n.scope === "run_pipeline" && n.symbol === "<return>"
  );
  assert.ok(runReturnNode);
  const back = traceValue(index, runReturnNode.id, { direction: "backward" });
  const backHit = (file, scope, symbol) =>
    back.backward.some((s) => s.node.file === file && s.node.scope === scope && s.node.symbol === symbol);

  assert.ok(backHit("reporting/formatter.py", "format_report", "alerts"));
  assert.ok(backHit("main.py", "run_pipeline", "alerts"));
  assert.ok(backHit("pipeline/transform.py", "detect_anomalies", "readings"));
  assert.ok(backHit("main.py", "run_pipeline", "readings"));
  assert.ok(backHit("pipeline/ingest.py", "load_readings", "raw_lines"));
  assert.ok(backHit("main.py", "run_pipeline", "raw_lines"));
});

test("tracks cross-file flows on independent synthetic renamed modules with aliases and re-exports", async () => {
  await withTempWorkspace(
    {
      "entry_alpha.py": [
        "from beta_pkg import normalize_items as norm",
        "import gamma_out as gout",
        "",
        "def orchestrate(seed_items):",
        "    cleaned = norm(seed_items)",
        "    summary = gout.render(cleaned)",
        "    return summary",
        "",
        "if __name__ == '__main__':",
        "    out = orchestrate(['a', 'b'])",
      ].join("\n"),
      "beta_pkg/__init__.py": "from .cleaner import normalize_items\n",
      "beta_pkg/cleaner.py": [
        "def normalize_items(raw_items):",
        "    output = [item.strip() for item in raw_items]",
        "    return output",
      ].join("\n"),
      "gamma_out.py": [
        "def render(records):",
        "    joined = ','.join(records)",
        "    return joined",
      ].join("\n"),
    },
    async (tmpDir) => {
      const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
      const index = buildDataFlowIndex(graph.dataFlow);
      const seedNode = graph.dataFlow.nodes.find(
        (n) => n.file === "entry_alpha.py" && n.scope === "orchestrate" && n.symbol === "seed_items"
      );
      assert.ok(seedNode);

      const tr = traceValue(index, seedNode.id, { direction: "forward" });
      assert.ok(tr.forward.some((s) => s.node.file === "beta_pkg/cleaner.py" && s.node.symbol === "output"));
      assert.ok(tr.forward.some((s) => s.node.file === "entry_alpha.py" && s.node.symbol === "cleaned"));
      assert.ok(tr.forward.some((s) => s.node.file === "gamma_out.py" && s.node.symbol === "joined"));
      assert.ok(tr.forward.some((s) => s.node.file === "entry_alpha.py" && s.node.symbol === "summary"));
    }
  );
});

test("handles reassignment, scope shadowing, and unrelated same-named variables cleanly", async () => {
  await withTempWorkspace(
    {
      "scopes.py": [
        "items = 'module_global'",
        "",
        "def src_a():",
        "    return 'A'",
        "",
        "def src_b():",
        "    return 'B'",
        "",
        "def reassign_test():",
        "    x = src_a()",
        "    first = x",
        "    x = src_b()",
        "    second = x",
        "    return first, second",
        "",
        "def shadowed_fn(items):",
        "    local_copy = [items for items in ['inner']]",
        "    return items",
        "",
        "def unrelated_fn():",
        "    items = 'unrelated'",
        "    return items",
      ].join("\n"),
    },
    async (tmpDir) => {
      const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
      const index = buildDataFlowIndex(graph.dataFlow);

      const firstNode = graph.dataFlow.nodes.find(
        (n) => n.scope === "reassign_test" && n.symbol === "first"
      );
      const secondNode = graph.dataFlow.nodes.find(
        (n) => n.scope === "reassign_test" && n.symbol === "second"
      );
      assert.ok(firstNode && secondNode);

      const backFirst = traceValue(index, firstNode.id, { direction: "backward" });
      assert.ok(backFirst.backward.some((s) => s.node.scope === "src_a"));
      assert.ok(!backFirst.backward.some((s) => s.node.scope === "src_b"), "first must not pull from later reassignment");

      const backSecond = traceValue(index, secondNode.id, { direction: "backward" });
      assert.ok(backSecond.backward.some((s) => s.node.scope === "src_b"));
      assert.ok(!backSecond.backward.some((s) => s.node.scope === "src_a"), "second must not pull from overwritten x");

      const shadowedReturn = graph.dataFlow.nodes.find(
        (n) => n.scope === "shadowed_fn" && n.symbol === "<return>"
      );
      const backShadow = traceValue(index, shadowedReturn.id, { direction: "backward" });
      assert.ok(!backShadow.backward.some((s) => s.node.scope === "<module>"), "parameter items must shadow module global");
      assert.ok(!backShadow.backward.some((s) => s.node.scope === "unrelated_fn"), "unrelated same-named variable must stay isolated");
    }
  );
});

test("matches keyword arguments to parameters and separates distinct call sites without cross-talk", async () => {
  await withTempWorkspace(
    {
      "calls.py": [
        "def combine(left, right):",
        "    return left",
        "",
        "def identity(val):",
        "    return val",
        "",
        "def caller(a_in, b_in):",
        "    a_out = identity(a_in)",
        "    b_out = identity(b_in)",
        "    kw_res = combine(right=b_in, left=a_in)",
        "    return a_out, b_out, kw_res",
      ].join("\n"),
    },
    async (tmpDir) => {
      const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
      const index = buildDataFlowIndex(graph.dataFlow);

      const aIn = graph.dataFlow.nodes.find((n) => n.scope === "caller" && n.symbol === "a_in");
      const bIn = graph.dataFlow.nodes.find((n) => n.scope === "caller" && n.symbol === "b_in");
      const aOut = graph.dataFlow.nodes.find((n) => n.scope === "caller" && n.symbol === "a_out");
      const bOut = graph.dataFlow.nodes.find((n) => n.scope === "caller" && n.symbol === "b_out");
      const kwRes = graph.dataFlow.nodes.find((n) => n.scope === "caller" && n.symbol === "kw_res");
      assert.ok(aIn && bIn && aOut && bOut && kwRes);

      const fwdA = traceValue(index, aIn.id, { direction: "forward" });
      assert.ok(fwdA.forward.some((s) => s.node.id === aOut.id), "a_in must reach a_out");
      assert.ok(!fwdA.forward.some((s) => s.node.id === bOut.id), "a_in must NOT leak into b_out via shared identity()");

      const backB = traceValue(index, bOut.id, { direction: "backward" });
      assert.ok(backB.backward.some((s) => s.node.id === bIn.id), "b_out must trace back to b_in");
      assert.ok(!backB.backward.some((s) => s.node.id === aIn.id), "b_out must NOT leak back to a_in");

      const backKw = traceValue(index, kwRes.id, { direction: "backward" });
      assert.ok(backKw.backward.some((s) => s.node.id === aIn.id), "keyword left=a_in must flow to combine return");
      assert.ok(!backKw.backward.some((s) => s.node.id === bIn.id), "keyword right=b_in must not match left param");
    }
  );
});

test("tracks direct instance methods and marks dynamic, unresolved, and branch uncertainty honestly", async () => {
  await withTempWorkspace(
    {
      "uncertainty.py": [
        "import importlib",
        "",
        "class Processor:",
        "    def __init__(self, scale):",
        "        self.scale = scale",
        "    def apply(self, item):",
        "        return item",
        "",
        "def run_cases(cond, seed_x, seed_y, factor, untyped_obj, cb):",
        "    proc = Processor(scale=factor)",
        "    processed = proc.apply(seed_x)",
        "    if cond:",
        "        chosen = seed_x",
        "    else:",
        "        chosen = seed_y",
        "    merged_use = chosen",
        "    dyn_mod = importlib.import_module('mod')",
        "    dyn_attr = getattr(dyn_mod, 'fn')(seed_x)",
        "    cb_res = cb(seed_x)",
        "    unres = untyped_obj.transform(seed_x)",
        "    return processed, merged_use, dyn_attr, cb_res, unres",
      ].join("\n"),
    },
    async (tmpDir) => {
      const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
      const index = buildDataFlowIndex(graph.dataFlow);

      const processed = graph.dataFlow.nodes.find((n) => n.symbol === "processed");
      const backProc = traceValue(index, processed.id, { direction: "backward" });
      assert.ok(backProc.backward.some((s) => s.node.symbol === "seed_x"));
      assert.ok(backProc.backward.some((s) => s.node.scope === "Processor.apply"));

      const mergedUse = graph.dataFlow.nodes.find((n) => n.symbol === "merged_use");
      const backBranch = traceValue(index, mergedUse.id, { direction: "backward" });
      assert.ok(backBranch.backward.some((s) => s.node.symbol === "seed_x"));
      assert.ok(backBranch.backward.some((s) => s.node.symbol === "seed_y"));
      assert.ok(backBranch.boundaries.some((b) => b.certainty === "possible"));

      const dynAttr = graph.dataFlow.nodes.find((n) => n.symbol === "dyn_attr");
      const backDyn = traceValue(index, dynAttr.id, { direction: "backward" });
      assert.ok(backDyn.boundaries.some((b) => b.certainty === "dynamic"));

      const cbRes = graph.dataFlow.nodes.find((n) => n.symbol === "cb_res");
      const backCb = traceValue(index, cbRes.id, { direction: "backward" });
      assert.ok(backCb.boundaries.some((b) => b.certainty === "dynamic"));

      const unres = graph.dataFlow.nodes.find((n) => n.symbol === "unres");
      const backUnres = traceValue(index, unres.id, { direction: "backward" });
      assert.ok(backUnres.boundaries.some((b) => b.certainty === "unknown"));
    }
  );
});

test("terminates cleanly on direct and mutual recursion without execution", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-rec-test-"));
  const sentinel = path.join(tmpDir, "SHOULD_NOT_EXIST.txt");
  try {
    fs.writeFileSync(
      path.join(tmpDir, "rec.py"),
      [
        `open(${JSON.stringify(sentinel)}, "w").write("boom")`,
        "def countdown(n):",
        "    if n <= 0:",
        "        return n",
        "    return countdown(n - 1)",
        "",
        "def ping(v):",
        "    return pong(v)",
        "",
        "def pong(v):",
        "    return ping(v)",
      ].join("\n"),
      "utf8"
    );

    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
    assert.equal(fs.existsSync(sentinel), false, "Code must never be executed");

    const index = buildDataFlowIndex(graph.dataFlow);
    const nParam = graph.dataFlow.nodes.find((n) => n.scope === "countdown" && n.symbol === "n");
    const trDirect = traceValue(index, nParam.id, { direction: "forward" });
    assert.equal(trDirect.recursionDetected, true);

    const pingParam = graph.dataFlow.nodes.find((n) => n.scope === "ping" && n.symbol === "v");
    const trMutual = traceValue(index, pingParam.id, { direction: "forward" });
    assert.equal(trMutual.recursionDetected, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("distinguishes pure library packages from true guarded __main__ or __main__.py entry points", async () => {
  // 1. Pure library even with a file named main.py (no __main__ guard)
  await withTempWorkspace(
    {
      "main.py": "from helpers import util\n\ndef api_fn(x):\n    return util(x)\n",
      "helpers.py": "def util(v):\n    return v\n",
    },
    async (libDir) => {
      const graph = await analyzeWorkspace(libDir, { extensionRoot: EXTENSION_ROOT });
      assert.ok(graph.files.every((f) => f.entryInfo.kind === "library"));
      const wt = buildWalkthrough(graph);
      assert.ok(wt[0].details.some((d) => d.label === "Library / Unknown Start"));
      assert.ok(!wt.some((s) => s.badge === "POSSIBLE START" || s.badge === "START HERE"));
    }
  );

  // 2. Package with __main__.py and guarded __main__
  await withTempWorkspace(
    {
      "pkg/__main__.py": "from .core import run\nrun()\n",
      "pkg/core.py": "def run():\n    return 1\n",
      "cli.py": "def main():\n    return 2\n\nif __name__ == '__main__':\n    main()\n",
    },
    async (entryDir) => {
      const graph = await analyzeWorkspace(entryDir, { extensionRoot: EXTENSION_ROOT });
      const pkgMain = graph.files.find((f) => f.id === "pkg/__main__.py");
      const cli = graph.files.find((f) => f.id === "cli.py");
      assert.equal(pkgMain.entryInfo.kind, "main_module");
      assert.equal(cli.entryInfo.kind, "main_guard");
      assert.equal(cli.entryInfo.mainGuardLine, 4);

      const wt = buildWalkthrough(graph);
      assert.ok(wt[0].details.some((d) => d.label === "Possible Start" && d.filePath === "cli.py" && d.line === 4));
      assert.ok(wt.some((s) => s.badge === "POSSIBLE START" && s.fileId === "cli.py"));
    }
  );
});
