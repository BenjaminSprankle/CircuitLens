const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { buildWalkthrough } = require("../src/walkthrough");
const { buildDataFlowIndex, traceValue } = require("../media/dataflowTrace");

const EXTENSION_ROOT = path.resolve(__dirname, "..");

test("scans >250 generated Python files with truncation, parse error counts, and fast bounded tracing", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-stress-"));
  try {
    const totalPyCount = 280;
    // Generate 277 modular pipeline files + 1 entry file + 2 syntax-broken files = 280 .py files
    for (let i = 0; i < 277; i += 1) {
      const pkg = `pkg_${Math.floor(i / 40)}`;
      const dir = path.join(tmpDir, pkg);
      fs.mkdirSync(dir, { recursive: true });
      const prevImport =
        i > 0
          ? `from pkg_${Math.floor((i - 1) / 40)}.mod_${i - 1} import step_${i - 1}\n`
          : "";
      const callExpr = i > 0 ? `step_${i - 1}(payload)` : "payload";
      fs.writeFileSync(
        path.join(dir, `mod_${i}.py`),
        [
          prevImport,
          `def step_${i}(payload):`,
          `    result_${i} = ${callExpr}`,
          `    return result_${i}`,
        ].join("\n"),
        "utf8"
      );
    }

    fs.writeFileSync(
      path.join(tmpDir, "app_entry.py"),
      [
        "from pkg_6.mod_276 import step_276",
        "",
        "def run(seed):",
        "    out = step_276(seed)",
        "    return out",
        "",
        "if __name__ == '__main__':",
        "    run('init')",
      ].join("\n"),
      "utf8"
    );

    // Put broken files early alphabetically so default 250-cap also observes a parse error
    fs.writeFileSync(path.join(tmpDir, "aaa_broken_1.py"), "def broken_one(:\n    pass\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "zzz_broken_2.py"), "class BrokenTwo(:\n    pass\n", "utf8");

    // 1. Default maxFiles = 250 -> must truncate cleanly and report total discovered + parse errors
    const t0 = performance.now();
    const truncatedGraph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT, maxFiles: 250 });
    const ms250 = Math.round(performance.now() - t0);

    assert.equal(truncatedGraph.truncated, true);
    assert.equal(truncatedGraph.summary.fileCount, 250);
    assert.equal(truncatedGraph.totalDiscoveredFiles, totalPyCount);
    assert.ok(truncatedGraph.summary.parseErrors >= 1, "Should surface parse error within 250-file slice");

    const wtTrunc = buildWalkthrough(truncatedGraph, { mode: "quick" });
    assert.ok(wtTrunc[0].details.some((d) => d.label === "Scan Truncated"));

    // 2. Expanded maxFiles = 350 -> scans all 280 files
    const t1 = performance.now();
    const fullGraph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT, maxFiles: 350 });
    const ms280 = Math.round(performance.now() - t1);

    assert.equal(fullGraph.truncated, false);
    assert.equal(fullGraph.summary.fileCount, totalPyCount);
    assert.equal(fullGraph.totalDiscoveredFiles, totalPyCount);
    assert.equal(fullGraph.summary.parseErrors, 2);

    const tWt0 = performance.now();
    const wtQuick = buildWalkthrough(fullGraph, { mode: "quick" });
    const wtFull = buildWalkthrough(fullGraph, { mode: "full" });
    const dfIndex = buildDataFlowIndex(fullGraph.dataFlow);
    const seedNode = fullGraph.dataFlow.nodes.find((n) => n.file === "app_entry.py" && n.symbol === "seed");
    assert.ok(seedNode);
    const trace = traceValue(dfIndex, seedNode.id, { direction: "both" });
    const msPost = Math.round(performance.now() - tWt0);

    assert.ok(wtQuick.length <= 9, `Quick tour should stay concise even for 280 files (got ${wtQuick.length})`);
    assert.ok(wtFull.length <= 90, `Full tour should be capped cleanly on 280 files (got ${wtFull.length})`);
    assert.equal(trace.truncated, true, "Deep 277-hop chain should hit bounded depth/step cap safely");
    assert.ok(trace.backward.length + trace.forward.length > 0);

    // Repeated tour & level switching (Beginner / Developer / Expert) stays fast and bounded in heap
    const heapBefore = process.memoryUsage().heapUsed;
    const tSwitch0 = performance.now();
    for (let i = 0; i < 30; i += 1) {
      const lvl = i % 3 === 0 ? "beginner" : i % 3 === 1 ? "developer" : "expert";
      const tour = buildWalkthrough(fullGraph, { mode: i % 2 === 0 ? "quick" : "full", level: lvl, dfIndex });
      assert.ok(tour.length >= 3);
    }
    const switchMs = Math.round(performance.now() - tSwitch0);
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaMiB = Math.round(((heapAfter - heapBefore) / (1024 * 1024)) * 100) / 100;
    assert.ok(switchMs < 500, `30 repeated level/tour switches should stay fast (took ${switchMs}ms)`);

    t.diagnostic(
      `Stress: 250-cap scan=${ms250}ms (truncated=true, discovered=${truncatedGraph.totalDiscoveredFiles}); ` +
        `280-file full scan=${ms280}ms (nodes=${fullGraph.dataFlow.stats.nodeCount}, edges=${fullGraph.dataFlow.stats.edgeCount}); ` +
        `walkthrough+trace=${msPost}ms; 30 switches=${switchMs}ms (heapDelta=${heapDeltaMiB} MiB)`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
