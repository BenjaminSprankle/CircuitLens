const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { analyzeWorkspace } = require("../src/analyzerRunner");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const SAMPLE_PROJECT = path.join(EXTENSION_ROOT, "sample-project");

test("synthetic Python bindings without resolution stay unresolved", () => {
  const script = [
    "import ast, sys",
    "sys.path.insert(0, 'analyzer')",
    "from callable_facts import _resolve_call_target",
    "info = {'id': 'app.py', 'bindings': {'obj': {'id': 'synthetic'}}}",
    "for expr in ('obj()', 'obj.method()'):",
    "    call = ast.parse(expr, mode='eval').body",
    "    result = _resolve_call_target(call, info, {}, set(), '', {}, {})",
    "    assert result['status'] == 'unresolved', result",
  ].join("\n");
  require("node:child_process").execFileSync("python", ["-c", script], {cwd:EXTENSION_ROOT});
});

test("analyzes sample-project workspace nodes and cross-file directional edges", async () => {
  const graph = await analyzeWorkspace(SAMPLE_PROJECT, { extensionRoot: EXTENSION_ROOT });

  assert.equal(graph.analysisMode, "static-ast");
  assert.equal(graph.executedTargetCode, false);
  assert.equal(graph.summary.parseErrors, 0);

  const fileIds = graph.files.map((f) => f.id);
  assert.ok(fileIds.includes("main.py"));
  assert.ok(fileIds.includes("models.py"));
  assert.ok(fileIds.includes("pipeline/ingest.py"));
  assert.ok(fileIds.includes("pipeline/transform.py"));
  assert.ok(fileIds.includes("reporting/formatter.py"));

  const hasEdge = (src, dst, kind) =>
    graph.workspaceEdges.some((e) => e.source === src && e.target === dst && e.kind === kind && e.status === "resolved");

  assert.ok(hasEdge("main.py", "pipeline/ingest.py", "import"), "main.py should import pipeline/ingest.py");
  assert.ok(hasEdge("main.py", "pipeline/ingest.py", "call"), "main.py should call pipeline/ingest.py");
  assert.ok(hasEdge("main.py", "pipeline/transform.py", "call"), "main.py should call pipeline/transform.py");
  assert.ok(hasEdge("main.py", "reporting/formatter.py", "call"), "main.py should call reporting/formatter.py");
  assert.ok(hasEdge("main.py", "models.py", "data"), "main.py should reference data from models.py");
  assert.ok(hasEdge("pipeline/transform.py", "models.py", "data"), "transform.py should reference models.py data/classes");
});

test("extracts internal inputs, components, connections, and outputs for a file", async () => {
  const graph = await analyzeWorkspace(SAMPLE_PROJECT, { extensionRoot: EXTENSION_ROOT });
  const transform = graph.files.find((f) => f.id === "pipeline/transform.py");
  assert.ok(transform, "pipeline/transform.py should exist");

  const { inputs, components, outputs, edges } = transform.internal;

  // Inputs (top rail)
  assert.ok(inputs.some((i) => i.name === "SensorReading" && i.status === "resolved"));
  assert.ok(inputs.some((i) => i.name === "DEFAULT_THRESHOLD" && i.status === "resolved"));

  // Components (middle core)
  assert.ok(components.some((c) => c.kind === "class" && c.name === "AnomalyDetector"));
  assert.ok(components.some((c) => c.kind === "function" && c.name === "filter_valid_readings"));
  assert.ok(components.some((c) => c.kind === "function" && c.name === "detect_anomalies"));

  // Internal call connections
  assert.ok(
    edges.some(
      (e) =>
        e.source === "fn:pipeline/transform.py:detect_anomalies" &&
        e.target === "fn:pipeline/transform.py:filter_valid_readings" &&
        e.kind === "call" &&
        e.status === "resolved"
    ),
    "detect_anomalies should connect to filter_valid_readings"
  );
  assert.ok(
    edges.some(
      (e) =>
        e.source === "fn:pipeline/transform.py:detect_anomalies" &&
        e.target === "cls:pipeline/transform.py:AnomalyDetector" &&
        e.kind === "call" &&
        e.status === "resolved"
    ),
    "detect_anomalies should connect to AnomalyDetector"
  );

  // Outputs (bottom rail)
  const detectOut = outputs.find((o) => o.name === "detect_anomalies");
  assert.ok(detectOut, "detect_anomalies should appear in outputs");
  assert.ok(detectOut.consumers.includes("main.py"), "main.py should be listed as a consumer");
});

test("distinguishes resolved, external stdlib, unresolved, and dynamic references", async () => {
  const graph = await analyzeWorkspace(SAMPLE_PROJECT, { extensionRoot: EXTENSION_ROOT });
  const ingest = graph.files.find((f) => f.id === "pipeline/ingest.py");
  assert.ok(ingest, "pipeline/ingest.py should exist");

  const { inputs, edges } = ingest.internal;

  assert.ok(inputs.some((i) => i.module === "models" && i.status === "resolved"));
  assert.ok(inputs.some((i) => i.module === "json" && i.status === "external"));
  assert.ok(inputs.some((i) => i.module === "importlib" && i.status === "external"));

  assert.ok(
    edges.some((e) => e.status === "dynamic" && e.label.includes("importlib.import_module")),
    "importlib.import_module should be flagged as dynamic"
  );
  assert.ok(
    edges.some((e) => e.status === "dynamic" && e.label.includes("getattr")),
    "getattr should be flagged as dynamic"
  );
  assert.ok(
    edges.some((e) => e.status === "unresolved" && e.label.includes("adapter.transform")),
    "untyped adapter.transform() should be flagged as unresolved"
  );
});

test("never executes scanned Python code and handles syntax errors gracefully", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-static-test-"));
  const sentinelPath = path.join(tmpDir, "EXECUTED_SENTINEL.txt");

  try {
    fs.writeFileSync(
      path.join(tmpDir, "side_effect.py"),
      [
        "import nonexistent_third_party_pkg",
        `open(${JSON.stringify(sentinelPath)}, "w").write("executed")`,
        "def safe_fn():",
        "    return 42",
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(tmpDir, "broken.py"),
      "def broken(:\n    pass\n",
      "utf8"
    );

    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });

    assert.equal(fs.existsSync(sentinelPath), false, "Static analyzer MUST NOT execute scanned Python files");
    assert.equal(graph.summary.fileCount, 2);
    assert.equal(graph.summary.parseErrors, 1);

    const broken = graph.files.find((f) => f.id === "broken.py");
    assert.ok(broken && broken.parseError, "broken.py should report a parseError without crashing");

    const sideEffect = graph.files.find((f) => f.id === "side_effect.py");
    assert.ok(
      sideEffect.internal.inputs.some(
        (i) => i.module === "nonexistent_third_party_pkg" && i.status === "unresolved"
      ),
      "Unknown non-stdlib import should be marked unresolved"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
