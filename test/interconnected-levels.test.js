const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { buildWalkthrough, buildFileWalkthrough, buildFunctionWalkthrough } = require("../src/walkthrough");
const { buildDataFlowIndex, traceValue } = require("../media/dataflowTrace");
const { presentCallable } = require("../media/presentation");

const EXTENSION_ROOT = path.resolve(__dirname, "..");

function writeFiles(root, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

function buildComplexInterconnectedFixture(root) {
  writeFiles(root, {
    "shared/__init__.py": "from .models import OrderLine, BASE_SHIPPING\n",
    "shared/models.py": [
      '"""Shared data structures."""',
      "from dataclasses import dataclass",
      "",
      "BASE_SHIPPING = 5.0",
      "",
      "@dataclass",
      "class OrderLine:",
      "    sku: str",
      "    price: float",
      "    qty: int = 1",
      "",
      "    def line_total(self) -> float:",
      "        return self.price * self.qty",
    ].join("\n"),
    "pricing/__init__.py": "from .discounts import apply_discount as calc_discount\n",
    "pricing/discounts.py": [
      "def compute_total(prices, discount_rate):",
      "    subtotal = sum(prices)",
      "    if discount_rate > 0:",
      "        discount = subtotal * discount_rate",
      "        total = subtotal - discount",
      "    else:",
      "        total = subtotal",
      "    return total",
      "",
      "def apply_discount(amount, rate):",
      "    if rate <= 0:",
      "        return amount",
      "    return amount - (amount * rate)",
    ].join("\n"),
    "pipeline/left_branch.py": [
      "from shared import BASE_SHIPPING",
      "from pricing import calc_discount",
      "",
      "def process(items, rate):",
      "    adjusted = [calc_discount(x, rate) for x in items]",
      "    return sum(adjusted) + BASE_SHIPPING",
    ].join("\n"),
    "pipeline/right_branch.py": [
      "from shared.models import OrderLine",
      "",
      "class TaxCalculator:",
      "    def __init__(self, tax_rate):",
      "        self.tax_rate = tax_rate",
      "",
      "    def process(self, subtotal):",
      "        tax = subtotal * self.tax_rate",
      "        return subtotal + tax",
      "",
      "def process(amount, tax_rate):",
      "    calc = TaxCalculator(tax_rate)",
      "    return calc.process(amount)",
    ].join("\n"),
    "pipeline/aggregator.py": [
      "from pipeline.left_branch import process as left_process",
      "import pipeline.right_branch as rb",
      "",
      "async def merge_branches(prices, discount_rate, tax_rate):",
      "    def clamp_positive(val):",
      "        if val < 0:",
      "            return 0",
      "        return val",
      "    discounted = left_process(prices, discount_rate)",
      "    taxed = rb.process(discounted, tax_rate)",
      "    return clamp_positive(taxed)",
    ].join("\n"),
    "cycles/recursive.py": [
      "def cycle_a(n):",
      "    if n <= 0:",
      "        return 0",
      "    return cycle_b(n - 1)",
      "",
      "def cycle_b(n):",
      "    return cycle_a(n)",
    ].join("\n"),
    "app_runner.py": [
      "import asyncio",
      "from pipeline.aggregator import merge_branches",
      "from pricing.discounts import compute_total",
      "",
      "def run_checkout(prices, discount_rate, tax_rate, hook=None):",
      "    base = compute_total(prices, discount_rate)",
      "    extra = hook(base) if hook else base",
      "    return extra",
      "",
      "async def async_entry(prices):",
      "    final_val = await merge_branches(prices, 0.1, 0.08)",
      "    return final_val",
      "",
      "if __name__ == '__main__':",
      "    print(run_checkout([20.0, 30.0], 0.1, 0.08))",
    ].join("\n"),
    "isolated_utils.py": [
      "def vague_op(a, b):",
      "    x = a + b",
      "    return x * 2",
      "",
      "def standalone_helper(items):",
      "    cleaned = []",
      "    for item in items:",
      "        cleaned.append(item)",
      "    return cleaned",
    ].join("\n"),
    "empty_module.py": "",
    "broken_syntax.py": "def bad_fn(:\n    return 1\n",
  });
}

test("complex multi-package fixture: every file and every callable works in Beginner, Developer, and Expert with grounded prose", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-complex-"));
  try {
    buildComplexInterconnectedFixture(tmpDir);
    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
    const dfIndex = buildDataFlowIndex(graph.dataFlow);

    assert.equal(graph.executedTargetCode, false);
    assert.equal(graph.summary.parseErrors, 1);
    assert.ok(graph.files.length >= 11);

    // Verify diamond & alias & re-export edges
    const hasWsEdge = (src, dst) => graph.workspaceEdges.some((e) => e.source === src && e.target === dst);
    assert.ok(hasWsEdge("pipeline/aggregator.py", "pipeline/left_branch.py"));
    assert.ok(hasWsEdge("pipeline/aggregator.py", "pipeline/right_branch.py"));
    assert.ok(hasWsEdge("pipeline/left_branch.py", "pricing/__init__.py"));
    assert.ok(hasWsEdge("pricing/__init__.py", "pricing/discounts.py"));
    assert.ok(hasWsEdge("pipeline/left_branch.py", "shared/__init__.py"));
    assert.ok(hasWsEdge("shared/__init__.py", "shared/models.py"));

    // Verify data-flow crosses re-export alias from left_branch.py -> pricing/discounts.py
    const leftItems = graph.dataFlow.nodes.find((n) => n.file === "pipeline/left_branch.py" && n.symbol === "items");
    assert.ok(leftItems);
    const leftTr = traceValue(dfIndex, leftItems.id, { direction: "forward", level: "beginner" });
    assert.ok(leftTr.forward.some((s) => s.node.file === "pricing/discounts.py" && s.node.scope === "apply_discount"));

    // Check EVERY file and EVERY callable across all 3 levels
    const bannedBeginnerJargon = /\b(AST|BinOp|DataFlowGraph|arg_pass|branch_merge|scopeId|module barrel)\b/;
    let totalCallablesTested = 0;

    for (const lvl of ["beginner", "developer", "expert"]) {
      const wsQuick = buildWalkthrough(graph, { mode: "quick", level: lvl, dfIndex });
      const wsFull = buildWalkthrough(graph, { mode: "full", level: lvl, dfIndex });
      assert.ok(wsQuick.length >= 3, `Workspace quick tour (${lvl}) should have steps`);
      assert.ok(wsFull.length >= wsQuick.length, `Workspace full tour (${lvl}) should cover files`);

      for (const file of graph.files) {
        const fTour = buildFileWalkthrough(file, dfIndex, { level: lvl, graph });
        assert.ok(fTour.length >= 1, `File ${file.id} tour (${lvl}) should produce steps`);

        for (const callable of file.callables || []) {
          totalCallablesTested += 1;
          const fnTour = buildFunctionWalkthrough(file, callable.id, graph, { level: lvl, dfIndex });
          assert.equal(fnTour.length, 3, `Callable ${callable.id} (${lvl}) should have 3 structured steps`);
          assert.equal(fnTour[0].callableId, callable.id);
          assert.equal(fnTour[0].fileId, file.id);

          // Verify clickable lines on steps
          for (const step of fnTour) {
            assert.ok(step.line >= 1, `Step line must be >= 1 for ${callable.id}`);
            for (const d of step.details) {
              if (d.filePath) {
                assert.equal(d.filePath, file.id);
                assert.ok(d.line >= 1);
              }
            }
          }

          if (lvl === "beginner") {
            const narrativeText = fnTour
              .map((s) => `${s.title} ${s.summary} ${(s.details || []).map((d) => `${d.label}: ${d.text}`).join(" ")}`)
              .join("\n");
            assert.equal(
              bannedBeginnerJargon.test(narrativeText),
              false,
              `Beginner narrative for ${callable.id} must not leak raw AST jargon: ${narrativeText}`
            );
          }
        }
      }
    }
    assert.ok(totalCallablesTested >= 30, `Should test >= 30 callable/level combinations (got ${totalCallablesTested})`);

    // Duplicate names stay strictly scoped: pipeline/left_branch.py:process vs pipeline/right_branch.py:process vs TaxCalculator.process
    const leftFile = graph.files.find((f) => f.id === "pipeline/left_branch.py");
    const rightFile = graph.files.find((f) => f.id === "pipeline/right_branch.py");
    const leftProc = leftFile.callables.find((c) => c.qualname === "process");
    const rightFnProc = rightFile.callables.find((c) => c.qualname === "process");
    const rightMethodProc = rightFile.callables.find((c) => c.qualname === "TaxCalculator.process");
    assert.ok(leftProc && rightFnProc && rightMethodProc);
    assert.notEqual(leftProc.id, rightFnProc.id);
    assert.notEqual(rightFnProc.id, rightMethodProc.id);

    const leftTour = buildFunctionWalkthrough(leftFile, leftProc.id, graph, { level: "developer", dfIndex });
    const rightMethodTour = buildFunctionWalkthrough(rightFile, rightMethodProc.id, graph, { level: "developer", dfIndex });
    assert.ok(leftTour[0].summary.includes("pipeline/left_branch.py"));
    assert.ok(!leftTour[0].summary.includes("TaxCalculator"));
    assert.ok(rightMethodTour[0].summary.includes("TaxCalculator.process"));
    assert.ok(!rightMethodTour[0].summary.includes("left_branch"));

    // Nested function clamp_positive inside async merge_branches
    const aggFile = graph.files.find((f) => f.id === "pipeline/aggregator.py");
    const mergeFn = aggFile.callables.find((c) => c.qualname === "merge_branches");
    const nestedClamp = aggFile.callables.find((c) => c.qualname === "merge_branches.clamp_positive");
    assert.ok(mergeFn && mergeFn.isAsync);
    assert.ok(nestedClamp && nestedClamp.kind === "nested_function" && nestedClamp.parentId === mergeFn.id);
    const nestedTourBeg = buildFunctionWalkthrough(aggFile, nestedClamp.id, graph, { level: "beginner", dfIndex });
    assert.equal(nestedTourBeg[0].badge, "NESTED FUNCTION");
    assert.ok(nestedTourBeg[1].details.some((d) => d.text.includes("If val is below 0")));

    // Grounded order-total function across all 3 levels (and emit sample for inspection)
    const discFile = graph.files.find((f) => f.id === "pricing/discounts.py");
    const computeTotal = discFile.callables.find((c) => c.name === "compute_total");
    const begPres = presentCallable(computeTotal, discFile, graph, { level: "beginner" });
    const devPres = presentCallable(computeTotal, discFile, graph, { level: "developer" });
    const expPres = presentCallable(computeTotal, discFile, graph, { level: "expert" });

    assert.ok(begPres.purpose.includes("prices") && begPres.purpose.includes("discount rate"));
    assert.ok(!begPres.purpose.includes("choosing between branches"));
    assert.ok(begPres.numberedSteps.some((s) => s.text.includes("Adds the values") && s.evidence.includes("subtotal = sum(prices)")));
    assert.ok(begPres.numberedSteps.some((s) => s.text.includes("If discount rate is above 0") && !s.text.includes("if true") && s.text.includes("multiplies") && s.text.includes("subtracts") && s.text.includes("Otherwise,")));
    assert.ok(devPres.purpose.includes("def compute_total(prices, discount_rate)"));
    assert.ok(devPres.editPoints.length >= 2);
    assert.ok(expPres.purpose.includes("id=fn:pricing/discounts.py:compute_total"));
    assert.ok(expPres.branchesSummary.length === 1);

    // Vague names must NOT invent domain meaning
    const isoFile = graph.files.find((f) => f.id === "isolated_utils.py");
    const vagueFn = isoFile.callables.find((c) => c.name === "vague_op");
    const vagueBeg = presentCallable(vagueFn, isoFile, graph, { level: "beginner" });
    assert.ok(vagueBeg.numberedSteps.some((s) => s.text.includes("Adds a and b together")));
    assert.ok(!/shopping|order|price|customer/i.test(vagueBeg.purpose + vagueBeg.numberedSteps.map((s) => s.text).join(" ")));

    // Dynamic callback uncertainty in run_checkout explained plainly in Beginner
    const appFile = graph.files.find((f) => f.id === "app_runner.py");
    const checkoutFn = appFile.callables.find((c) => c.name === "run_checkout");
    const checkoutBeg = presentCallable(checkoutFn, appFile, graph, { level: "beginner" });
    assert.ok(checkoutBeg.nextSummary.includes("when the program runs") || checkoutBeg.numberedSteps.some((s) => s.text.includes("when the program runs")));
    assert.equal(/\b(?:static|statically|runtime)\b/i.test(checkoutBeg.purpose + " " + checkoutBeg.nextSummary), false);

    // Empty & syntax-error file fallbacks
    const emptyFile = graph.files.find((f) => f.id === "empty_module.py");
    const brokenFile = graph.files.find((f) => f.id === "broken_syntax.py");
    const emptyTour = buildFileWalkthrough(emptyFile, dfIndex, { level: "beginner", graph });
    const brokenTour = buildFileWalkthrough(brokenFile, dfIndex, { level: "beginner", graph });
    assert.ok(emptyTour[0].summary.includes("empty"));
    assert.ok(brokenTour[0].summary.includes("syntax") && brokenTour[0].line === 1);

    // Recursive cycle trace terminates safely
    const cycParam = graph.dataFlow.nodes.find((n) => n.file === "cycles/recursive.py" && n.scope === "cycle_a" && n.symbol === "n");
    const cycTrace = traceValue(dfIndex, cycParam.id, { direction: "forward", level: "beginner" });
    assert.equal(cycTrace.recursionDetected, true);
    assert.ok(cycTrace.forward.every((s) => !bannedBeginnerJargon.test(s.summary)));

    t.diagnostic(`compute_total Beginner purpose: ${begPres.purpose}`);
    t.diagnostic(`compute_total Beginner steps: ${begPres.numberedSteps.map((s) => `${s.number}. ${s.text} [${s.evidence}]`).join(" | ")}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("analyzes installed Python stdlib asyncio package statically with targeted tours in all 3 levels", async (t) => {
  const asyncioDir = execFileSync(
    "python",
    ["-I", "-c", "import asyncio, os; print(os.path.dirname(asyncio.__file__))"],
    { encoding: "utf8" }
  ).trim();
  assert.ok(fs.existsSync(asyncioDir), `asyncio directory should exist at ${asyncioDir}`);

  const graph = await analyzeWorkspace(asyncioDir, { extensionRoot: EXTENSION_ROOT, maxFiles: 100 });
  assert.equal(graph.executedTargetCode, false);
  assert.equal(graph.summary.parseErrors, 0);
  assert.ok(graph.files.length >= 20, `asyncio should have >=20 .py files (got ${graph.files.length})`);
  assert.ok(graph.workspaceEdges.length >= 20, "asyncio should have internal cross-file wires");

  const dfIndex = buildDataFlowIndex(graph.dataFlow);
  for (const lvl of ["beginner", "developer", "expert"]) {
    const wt = buildWalkthrough(graph, { mode: "quick", level: lvl, dfIndex });
    assert.ok(wt.length >= 4);
  }

  // Pick a real async function or class method inside asyncio (e.g. tasks.py or runners.py)
  const targetFile = graph.files.find((f) => f.id === "runners.py") || graph.files.find((f) => (f.callables || []).length > 0);
  assert.ok(targetFile && targetFile.callables.length > 0);
  const sampleCallable = targetFile.callables[0];
  for (const lvl of ["beginner", "developer", "expert"]) {
    const tour = buildFunctionWalkthrough(targetFile, sampleCallable.id, graph, { level: lvl, dfIndex });
    assert.equal(tour.length, 3);
    assert.equal(tour[0].callableId, sampleCallable.id);
  }

  t.diagnostic(`asyncio scan: files=${graph.files.length}, wsEdges=${graph.workspaceEdges.length}, dfNodes=${graph.dataFlow.stats.nodeCount}, dfEdges=${graph.dataFlow.stats.edgeCount}`);
});
