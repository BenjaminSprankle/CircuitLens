const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { detectFileLanguage, discoverWorkspaceFiles } = require("../src/languageRouter");
const { analyzeWorkspace } = require("../src/analyzerRunner");
const { LiveDiagnosticsManager } = require("../src/liveDiagnostics");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough, buildFunctionWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFiles(root, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function createFakeCppVscode(root, mode = "full") {
  const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
  const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const TOKEN = Symbol("CallHierarchyItem");
  class FakeCallItem {
    constructor(name, kind, uri, range, selectionRange) {
      this[TOKEN] = true;
      this.name = name;
      this.detail = "";
      this.kind = kind;
      this.uri = uri;
      this.range = range;
      this.selectionRange = selectionRange;
    }
  }
  const SK = { Namespace: 2, Class: 4, Method: 5, Function: 11 };
  const byRel = (rel) => mkUri(path.join(root, rel));
  const normRel = (uri) => path.relative(root, uri.fsPath).split(path.sep).join("/");

  const symbolsByRel = {
    "math_ops.hpp": [{
      name: "demo", kind: SK.Namespace, range: mkRange(1, 0, 8, 1), selectionRange: mkRange(1, 10, 1, 14),
      children: [
        {
          name: "Calculator", kind: SK.Class, range: mkRange(2, 0, 6, 2), selectionRange: mkRange(2, 6, 2, 16),
          children: [
            { name: "compute", detail: "(int x)", kind: SK.Method, range: mkRange(4, 4, 4, 24), selectionRange: mkRange(4, 8, 4, 15), children: [] },
            { name: "compute", detail: "(double x)", kind: SK.Method, range: mkRange(5, 4, 5, 30), selectionRange: mkRange(5, 11, 5, 18), children: [] },
          ],
        },
        { name: "helper_fn", detail: "(int v)", kind: SK.Function, range: mkRange(7, 0, 7, 19), selectionRange: mkRange(7, 4, 7, 13), children: [] },
      ],
    }],
    "math_ops.cpp": [{
      name: "demo", kind: SK.Namespace, range: mkRange(1, 0, 14, 1), selectionRange: mkRange(1, 10, 1, 14),
      children: [
        { name: "helper_fn", detail: "(int v)", kind: SK.Function, range: mkRange(2, 0, 4, 1), selectionRange: mkRange(2, 4, 2, 13), children: [] },
        { name: "Calculator::compute", detail: "(int x)", kind: SK.Method, range: mkRange(5, 0, 7, 1), selectionRange: mkRange(5, 16, 5, 23), children: [] },
        { name: "Calculator::compute", detail: "(double x)", kind: SK.Method, range: mkRange(8, 0, 10, 1), selectionRange: mkRange(8, 19, 8, 26), children: [] },
        { name: "ping_a", detail: "(int n)", kind: SK.Function, range: mkRange(11, 0, 12, 1), selectionRange: mkRange(11, 4, 11, 10), children: [] },
        { name: "ping_b", detail: "(int n)", kind: SK.Function, range: mkRange(13, 0, 14, 1), selectionRange: mkRange(13, 4, 13, 10), children: [] },
      ],
    }],
    "main.cpp": [{ name: "main", detail: "()", kind: SK.Function, range: mkRange(2, 0, 7, 1), selectionRange: mkRange(2, 4, 2, 8), children: [] }],
  };

  const mainItem = new FakeCallItem("main()", SK.Function, byRel("main.cpp"), mkRange(2, 0, 7, 1), mkRange(2, 4, 2, 8));
  const computeIntDecl = new FakeCallItem("demo::Calculator::compute(int)", SK.Method, byRel("math_ops.hpp"), mkRange(4, 4, 4, 24), mkRange(4, 8, 4, 15));
  const computeIntDef = new FakeCallItem("demo::Calculator::compute(int)", SK.Method, byRel("math_ops.cpp"), mkRange(5, 0, 7, 1), mkRange(5, 16, 5, 23));
  const computeDblDef = new FakeCallItem("demo::Calculator::compute(double)", SK.Method, byRel("math_ops.cpp"), mkRange(8, 0, 10, 1), mkRange(8, 19, 8, 26));
  const helperItem = new FakeCallItem("demo::helper_fn(int)", SK.Function, byRel("math_ops.cpp"), mkRange(2, 0, 4, 1), mkRange(2, 4, 2, 13));
  const pingAItem = new FakeCallItem("demo::ping_a(int)", SK.Function, byRel("math_ops.cpp"), mkRange(11, 0, 12, 1), mkRange(11, 4, 11, 10));
  const pingBItem = new FakeCallItem("demo::ping_b(int)", SK.Function, byRel("math_ops.cpp"), mkRange(13, 0, 14, 1), mkRange(13, 4, 13, 10));
  const externalCout = new FakeCallItem("std::operator<<", SK.Function, mkUri("C:\\Program Files\\MSVC\\include\\ostream"), mkRange(10, 0, 10, 15), mkRange(10, 0, 10, 15));
  const ambiguousItem = new FakeCallItem("ambiguous_dispatch", SK.Function, byRel("math_ops.cpp"), mkRange(0, 0, 0, 1), mkRange(0, 0, 0, 1));

  return {
    SymbolKind: SK,
    Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    Uri: { file: mkUri },
    extensions: { getExtension: (id) => (mode === "unavailable" || mode === "untrusted" ? undefined : id === "ms-vscode.cpptools" ? { isActive: true } : undefined) },
    workspace: { isTrusted: mode !== "untrusted", textDocuments: [] },
    commands: {
      executeCommand: async (cmd, arg1, arg2) => {
        if (mode === "unavailable" || mode === "untrusted") return [];
        if (cmd === "vscode.executeDocumentSymbolProvider") return symbolsByRel[normRel(arg1)] || [];
        if (cmd === "vscode.executeDefinitionProvider" && normRel(arg1) === "math_ops.hpp") {
          if (arg2.line === 4) return [{ targetUri: byRel("math_ops.cpp"), targetRange: mkRange(5, 0, 7, 1), targetSelectionRange: mkRange(5, 16, 5, 23) }];
          if (arg2.line === 5) return [{ targetUri: byRel("math_ops.cpp"), targetRange: mkRange(8, 0, 10, 1), targetSelectionRange: mkRange(8, 19, 8, 26) }];
          if (arg2.line === 7) return [{ targetUri: byRel("math_ops.cpp"), targetRange: mkRange(2, 0, 4, 1), targetSelectionRange: mkRange(2, 4, 2, 13) }];
        }
        if (cmd === "vscode.prepareCallHierarchy") {
          const rel = normRel(arg1);
          if (rel === "main.cpp" && arg2.line === 2) return [mainItem];
          if (rel === "math_ops.cpp" && arg2.line === 5) return [computeIntDef];
          if (rel === "math_ops.cpp" && arg2.line === 8) return [computeDblDef];
          if (rel === "math_ops.cpp" && arg2.line === 2) return [helperItem];
          if (rel === "math_ops.cpp" && arg2.line === 11) return [pingAItem];
          if (rel === "math_ops.cpp" && arg2.line === 13) return [pingBItem];
        }
        if (cmd === "vscode.provideOutgoingCalls") {
          if (mode === "multi" && arg1 === mainItem) return [
            { to: pingAItem, fromRanges: [mkRange(4, 17, 4, 24)] },
            { to: pingBItem, fromRanges: [mkRange(4, 17, 4, 24)] },
          ];
          if (!arg1 || !arg1[TOKEN]) throw new Error("CallHierarchyItem lost round-trip provider identity");
          if (arg1 === mainItem) return [{ to: computeIntDecl, fromRanges: [mkRange(4, 17, 4, 24)] }, { to: computeDblDef, fromRanges: [mkRange(5, 20, 5, 27)] }, { to: externalCout, fromRanges: [mkRange(6, 4, 6, 13)] }];
          if (arg1 === computeIntDef) return [{ to: helperItem, fromRanges: [mkRange(6, 11, 6, 20)] }];
          if (arg1 === computeDblDef) return [{ to: ambiguousItem, fromRanges: [mkRange(9, 4, 9, 12)] }];
          if (arg1 === pingAItem) return [{ to: pingBItem, fromRanges: [mkRange(11, 20, 11, 26)] }];
          if (arg1 === pingBItem) return [{ to: pingAItem, fromRanges: [mkRange(13, 20, 13, 26)] }];
        }
        return [];
      },
    },
  };
}

function createSampleCppFiles() {
  return {
    "math_ops.hpp": "#pragma once\nnamespace demo {\nclass Calculator {\npublic:\n    int compute(int x);\n    double compute(double x);\n};\nint helper_fn(int v);\n}\n",
    "math_ops.cpp": '#include "math_ops.hpp"\nnamespace demo {\nint helper_fn(int v) {\n    return v * 2;\n}\nint Calculator::compute(int x) {\n    return helper_fn(x);\n}\ndouble Calculator::compute(double x) {\n    return x + 0.5;\n}\nint ping_a(int n) { return ping_b(n); }\nint ping_b(int n) { return n <= 0 ? 0 : ping_a(n - 1); }\n}\n',
    "main.cpp": '#include "math_ops.hpp"\n#include <iostream>\nint main() {\n    demo::Calculator calc;\n    int a = calc.compute(3);\n    double b = calc.compute(2.5);\n    std::cout << a << b;\n    return 0;\n}\n',
    "build/generated.cpp": "int ignored_build() { return 1; }\n",
    "vendor/third_party.hpp": "struct IgnoredVendor {};\n",
  };
}

test("language router handles supported extensions, .h C++ context vs C, ignored dirs, and unsupported workspaces", () => {
  assert.equal(detectFileLanguage("src/app.py"), "python");
  assert.equal(detectFileLanguage("src/core.cpp"), "cpp");
  assert.equal(detectFileLanguage("src/core.cc"), "cpp");
  assert.equal(detectFileLanguage("src/core.cxx"), "cpp");
  assert.equal(detectFileLanguage("inc/core.hpp"), "cpp");
  assert.equal(detectFileLanguage("inc/core.hh"), "cpp");
  assert.equal(detectFileLanguage("inc/core.hxx"), "cpp");
  assert.equal(detectFileLanguage("inc/api.h", { hasCppContext: false }), "unsupported");
  assert.equal(detectFileLanguage("inc/api.h", { hasCppContext: true }), "cpp");
  assert.equal(detectFileLanguage("inc/api.h", { languageId: "cpp" }), "cpp");
  assert.equal(detectFileLanguage("inc/api.h", { languageId: "c", hasCppContext: true }), "unsupported");
  assert.equal(detectFileLanguage("notes.md"), "unsupported");

  const tmpC = makeTempDir("cl-c-only-");
  const tmpUnsup = makeTempDir("cl-unsup-");
  try {
    writeFiles(tmpC, { "legacy.c": "int f(void) { return 0; }\n", "legacy.h": "int f(void);\n" });
    writeFiles(tmpUnsup, { "README.txt": "hello\n", "notes.md": "# notes\n" });
    assert.equal(discoverWorkspaceFiles(tmpC).mode, "unsupported");
    const dU = discoverWorkspaceFiles(tmpUnsup);
    assert.equal(dU.mode, "unsupported");
    assert.equal(dU.unsupportedCount, 2);
  } finally {
    fs.rmSync(tmpC, { recursive: true, force: true });
    fs.rmSync(tmpUnsup, { recursive: true, force: true });
  }
});

test("C++ provider alternatives at one exact call range remain dynamic candidates", async t => {
  const dir = makeTempDir("cl-cpp-multi-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, createSampleCppFiles());
  const graph = await analyzeWorkspace(dir, { vscode: createFakeCppVscode(dir, "multi") });
  const wires = graph.workspaceEdges.filter(e => e.source === "main.cpp" && e.kind === "dynamic_call");
  assert.equal(wires.length, 2);
  assert.ok(wires.every(e => e.status === "dynamic" && e.targetFile === "math_ops.cpp"));
  assert.ok(wires.some(e => e.label.includes("ping_a")));
  assert.ok(wires.some(e => e.label.includes("ping_b")));
  assert.ok(!graph.workspaceEdges.some(e => e.source === "main.cpp" && e.kind === "call" && e.symbols.some(s => s.includes("ping_"))));
});

test("C++-only workspace runs without Python interpreter, preserves overloads/namespaces/header-defs, round-trips CallHierarchy, and keeps UNKNOWN stops", async () => {
  const dir = makeTempDir("cl-cpp-full-");
  try {
    writeFiles(dir, createSampleCppFiles());
    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: createFakeCppVscode(dir, "full"),
      pythonPath: "nonexistent-python-executable-should-not-run",
    });

    assert.deepEqual(graph.languages, ["cpp"]);
    assert.equal(graph.executedTargetCode, false);
    assert.equal(graph.cppStatus.state, "ready");
    assert.deepEqual(graph.files.map((f) => f.id).sort(), ["main.cpp", "math_ops.cpp", "math_ops.hpp"]);
    assert.ok(graph.workspaceEdges.some((e) => e.kind === "import" && e.source === "main.cpp" && e.target === "math_ops.hpp"));
    assert.ok(graph.workspaceEdges.some((e) => e.kind === "call" && e.source === "main.cpp" && e.target === "math_ops.cpp"));

    const defs = graph.hierarchy.definitions;
    const compInt = defs.find((d) => d.file === "math_ops.cpp" && d.qualname === "demo::Calculator::compute(int x)");
    const compDbl = defs.find((d) => d.file === "math_ops.cpp" && d.qualname === "demo::Calculator::compute(double x)");
    assert.ok(compInt && compDbl && compInt.id !== compDbl.id);
    assert.equal(compInt.ownerClass, "demo::Calculator");
    assert.equal(compInt.declarationTarget.file, "math_ops.hpp");
    assert.equal(compInt.declarationTarget.line, 5);

    const hdrDecl = defs.find((d) => d.file === "math_ops.hpp" && d.qualname === "demo::Calculator::compute(int x)");
    assert.equal(hdrDecl.isDeclaration, true);
    assert.equal(hdrDecl.definitionTarget.file, "math_ops.cpp");
    assert.equal(hdrDecl.definitionTarget.line, 6);

    assert.equal(graph.hierarchy.entrySeeds.length, 1);
    const mainDef = defs.find((d) => d.id === graph.hierarchy.entrySeeds[0].defId);
    assert.ok(mainDef.steps.some((s) => s.status === "resolved" && s.targetDefId === compInt.id));
    assert.ok(mainDef.steps.some((s) => s.status === "resolved" && s.targetDefId === compDbl.id));
    assert.ok(mainDef.steps.some((s) => s.status === "external" && s.label.includes("operator<<")));
    assert.ok(compDbl.steps.some((s) => s.status === "unresolved" && s.label === "ambiguous_dispatch"));

    const wt = buildWalkthrough(graph, { mode: "quick", level: "developer" });
    assert.ok(wt.length >= 2 && wt[0].summary.includes("C++ file") && !wt[0].summary.includes("Python"));
    const mainFile = graph.files.find((f) => f.id === "main.cpp");
    assert.ok(buildFileWalkthrough(mainFile, null, { level: "developer", graph }).some((s) => s.details.some((d) => d.label === "System / External Headers")));
    assert.ok(buildFunctionWalkthrough(mainFile, mainDef.id, graph, { level: "developer" }).some((s) => s.badge === "PROVIDER CALLS"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unavailable provider shows honest file-level #include view, Retry notice, and zero guessed calls", async () => {
  const dir = makeTempDir("cl-cpp-unavail-");
  try {
    writeFiles(dir, createSampleCppFiles());
    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: createFakeCppVscode(dir, "untrusted") });
    assert.equal(graph.cppStatus.state, "unavailable");
    assert.equal(graph.cppStatus.canRetry, true);
    assert.match(graph.providerNotices[0].message, /Restricted Mode|untrusted/i);
    assert.equal(graph.files.length, 3);
    assert.equal(graph.workspaceEdges.filter((e) => e.kind === "call").length, 0);
    assert.ok(graph.workspaceEdges.some((e) => e.kind === "import" && e.source === "main.cpp" && e.target === "math_ops.hpp"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mixed folder discovers and unifies Python + C++ together regardless of active file (no invented links)", async () => {
  const dir = makeTempDir("cl-mixed-unified-");
  try {
    writeFiles(dir, {
      ...createSampleCppFiles(),
      "app.py": "from helpers import greet\ndef run():\n    return greet()\n",
      "helpers.py": "def greet():\n    return 'hi'\n",
    });
    const unifiedDefault = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: createFakeCppVscode(dir, "full") });
    assert.deepEqual(unifiedDefault.languages, ["python", "cpp"]);
    assert.equal(unifiedDefault.analysisMode, "mixed");
    assert.ok(unifiedDefault.files.some((f) => f.language === "python" && f.id === "app.py"));
    assert.ok(unifiedDefault.files.some((f) => f.language === "cpp" && f.id === "main.cpp"));

    // Active C++ file still produces the unified Python + C++ graph
    const unifiedActiveCpp = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: createFakeCppVscode(dir, "full"),
      activeFileRel: "main.cpp",
    });
    assert.deepEqual(unifiedActiveCpp.languages, ["python", "cpp"]);
    assert.equal(unifiedActiveCpp.files.length, unifiedDefault.files.length);

    // Explicit preferredLanguage still supports single-language isolation if requested
    const explicitCpp = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: createFakeCppVscode(dir, "full"),
      preferredLanguage: "cpp",
      pythonPath: "nonexistent-python-should-not-run",
    });
    assert.deepEqual(explicitCpp.languages, ["cpp"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("discovery finds late C++ past py sampleCap, prioritizes active C++ file above maxFiles, and reports mixed/C++ caps honestly", async () => {
  const dir = makeTempDir("cl-cpp-caps-");
  try {
    const files = {
      "a_first.cpp": '#include "b_second.hpp"\nint first_fn() { return 1; }\n',
      "b_second.hpp": "#pragma once\nint dec1(int x);\nint dec2(int x);\n",
      "z_active.cpp": '#include "b_second.hpp"\nint big_or_active() { return 2; }\n',
    };
    for (let i = 0; i < 8; i += 1) files[`py_${i}.py`] = "x = 1\n";
    writeFiles(dir, files);

    const disc = discoverWorkspaceFiles(dir, { maxFiles: 2, sampleCap: 3, activeFileRel: "z_active.cpp" });
    assert.equal(disc.mode, "mixed");
    assert.equal(disc.bothLanguagesPresent, true);
    assert.equal(disc.truncated, true);
    assert.equal(disc.cppFiles[0], "z_active.cpp");
    assert.equal(disc.cppFiles.length, 1);
    assert.equal(disc.pythonFiles.length, 1);

    const discCppOnly = discoverWorkspaceFiles(dir, { maxFiles: 2, sampleCap: 3, activeFileRel: "z_active.cpp", preferredLanguage: "cpp" });
    assert.equal(discCppOnly.mode, "cpp");
    assert.equal(discCppOnly.cppFiles[0], "z_active.cpp");
    assert.equal(discCppOnly.cppFiles.length, 2);

    const late = discoverWorkspaceFiles(dir, { maxFiles: 2, sampleCap: 3, activeFileRel: "py_0.py" });
    assert.equal(late.bothLanguagesPresent, true);
    assert.equal(late.mode, "mixed");

    const fake = createFakeCppVscode(dir, "full");
    const capGraph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: fake,
      maxFiles: 4,
      maxReadBytes: 40,
      definitionBudget: 1,
      callHierarchyBudget: 1,
      activeFileRel: "z_active.cpp",
    });
    assert.deepEqual(capGraph.languages, ["python", "cpp"]);
    assert.equal(capGraph.cppStatus.state, "partial");
    assert.ok(capGraph.files.some((f) => f.id === "z_active.cpp"));
    assert.ok(capGraph.providerNotices.some((n) => n.message.includes("file cap") && n.message.includes("oversized")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("live C++ diagnostics, passive cppdbg/cppvsdbg exceptions, and line/column jumps work cleanly", async () => {
  const dir = makeTempDir("cl-cpp-diag-");
  try {
    writeFiles(dir, createSampleCppFiles());
    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: createFakeCppVscode(dir, "full") });
    const nav = new NavigationState(graph);
    const patches = [];
    const mgr = new LiveDiagnosticsManager({ vscode: { languages: { getDiagnostics: () => [] }, workspace: { textDocuments: [] } }, coalesceMs: 0, onPatch: (p) => patches.push(p) });
    mgr.attachGraph(graph, nav, 1);

    const tracker = mgr.createTrackerForSession({ id: "cpp-1", type: "cppdbg" });
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 2, command: "exceptionInfo", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response", request_seq: 1, command: "stackTrace", success: true,
      body: { stackFrames: [{ name: "std::terminate", line: 40, column: 1, source: { path: "C:\\MSVC\\include\\exception" } }, { name: "demo::Calculator::compute", line: 7, column: 5, source: { path: path.join(dir, "math_ops.cpp") } }] },
    });
    tracker.onDidSendMessage({ type: "response", request_seq: 2, command: "exceptionInfo", success: true, body: { exceptionId: "SIGSEGV", description: "Segmentation fault" } });

    await new Promise((r) => setTimeout(r, 30));
    const d = patches.at(-1).changedFiles["math_ops.cpp"][0];
    assert.equal(d.source, "C++ Debugger");
    assert.equal(d.line, 7);
    assert.equal(d.origin.name, "demo::Calculator::compute(int x)");

    const loc = nav.resolveSourceLocation("math_ops.cpp", d.line, d.column);
    assert.equal(loc.ok, true);
    assert.equal(loc.line, 7);
    assert.equal(loc.column, 5);

    tracker.onDidSendMessage({ type: "event", event: "continued", body: { threadId: 1, allThreadsContinued: true } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(patches.at(-1).changedFiles["math_ops.cpp"], []);
    mgr.setPanelInactive();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "real headless Edge renders C++ Hierarchy overloads, cycle stop, UNKNOWN stop, and provider notice",
  { skip: !fs.existsSync(EDGE_PATH) ? "Microsoft Edge not installed" : false },
  async () => {
    const dir = makeTempDir("cl-cpp-edge-");
    const edgeDir = makeTempDir("cl-cpp-edge-prof-");
    try {
      writeFiles(dir, createSampleCppFiles());
      const graphFull = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: createFakeCppVscode(dir, "full") });
      const graphUnavail = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: createFakeCppVscode(dir, "untrusted") });
      const nonce = "cpp090edge";
      const mediaUri = (name) => pathToFileURL(path.join(EXTENSION_ROOT, "media", name)).href;
      let html = buildWebviewHtml({ cspSource: "file:", styleUri: mediaUri("circuit.css"), layoutUri: mediaUri("layout.js"), traceUri: mediaUri("dataflowTrace.js"), presentationUri: mediaUri("presentation.js"), scriptUri: mediaUri("circuit.js"), nonce });
      const payloadFull = { type: "graphData", experienceLevel: "developer", wireMode: "simple", graph: graphFull, navigation: new NavigationState(graphFull).getSnapshot(), walkthrough: buildWalkthrough(graphFull, { mode: "quick", level: "developer" }) };
      const payloadUnavail = { type: "graphData", experienceLevel: "developer", wireMode: "simple", graph: graphUnavail, navigation: new NavigationState(graphUnavail).getSnapshot(), walkthrough: buildWalkthrough(graphUnavail, { mode: "quick", level: "developer" }) };

      html = html.replace("</body>", `<script nonce="${nonce}">
window.addEventListener("load", () => setTimeout(() => {
  const out = {};
  window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(payloadUnavail)} }));
  out.unavailNotice = document.getElementById("provider-notice")?.textContent || "";
  out.unavailRetry = Boolean(document.getElementById("btn-provider-retry"));
  window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(payloadFull)} }));
  out.fullNoticeHidden = document.getElementById("provider-notice")?.classList.contains("hidden");
  out.fullHeading = document.getElementById("location-heading")?.textContent || "";
  out.mapChips = document.querySelectorAll("#circuit-svg .chip-group").length;
  document.getElementById("tab-hierarchy").click();
  document.getElementById("btn-hier-collapse-all").click();
  out.hierText = document.getElementById("hierarchy-tree")?.textContent || "";
  const el = document.createElement("pre");
  el.id = "edge-cpp-out";
  el.textContent = JSON.stringify(out);
  document.body.appendChild(el);
}, 80));
</script></body>`);
      const htmlPath = path.join(edgeDir, "test.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      const dom = execFileSync(EDGE_PATH, ["--headless", "--disable-gpu", `--user-data-dir=${path.join(edgeDir, "prof")}`, "--virtual-time-budget=2500", "--dump-dom", pathToFileURL(htmlPath).href], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      const res = JSON.parse(dom.match(/<pre id="edge-cpp-out">([\s\S]*?)<\/pre>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
      assert.match(res.unavailNotice, /Restricted Mode/i);
      assert.equal(res.unavailRetry, true);
      assert.equal(res.fullNoticeHidden, true);
      assert.equal(res.fullHeading, "C++ · Provider & Include Analysis");
      assert.equal(res.mapChips, 3);
      assert.ok(res.hierText.includes("main()") && res.hierText.includes("UNKNOWN"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(edgeDir, { recursive: true, force: true });
    }
  }
);

test("warm C++ provider resolves CallHierarchy header declaration via unique signature fallback without extra .cpp->.hpp call edge", async () => {
  const dir = makeTempDir("cl-cpp-warm-decl-");
  try {
    writeFiles(dir, {
      "widget.hpp": [
        "#pragma once",
        "class Widget {",
        "public:",
        "    void render(int px);",
        "};",
      ].join("\n"),
      "widget.cpp": [
        '#include "widget.hpp"',
        "// implementation below",
        "void Widget::render(int px) {",
        "    (void)px;",
        "}",
        "void draw_scene() {",
        "    Widget w;",
        "    w.render(16);",
        "}",
      ].join("\n"),
    });

    const mkUri = (fsPath) => ({ scheme: "file", fsPath, toString: () => `file:///${fsPath.replace(/\\/g, "/")}` });
    const byRel = (rel) => mkUri(path.join(dir, rel));
    const normRel = (u) => path.relative(dir, u.fsPath).replace(/\\/g, "/");
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const SK = { Function: 11, Method: 5, Class: 4, Namespace: 2 };
    const drawItem = {
      name: "draw_scene()", kind: SK.Function, uri: byRel("widget.cpp"),
      range: mkRange(5, 0, 8, 1), selectionRange: mkRange(5, 5, 5, 15),
    };
    const renderDeclItem = {
      name: "Widget::render(int)", kind: SK.Method, uri: byRel("widget.hpp"),
      range: mkRange(3, 4, 3, 25), selectionRange: mkRange(3, 9, 3, 15),
    };

    const warmVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: (id) => (id === "ms-vscode.cpptools" ? { isActive: true } : undefined) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1, arg2) => {
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            const rel = normRel(arg1);
            if (rel === "widget.hpp") {
              return [{
                name: "Widget", kind: SK.Class, range: mkRange(1, 0, 4, 1), selectionRange: mkRange(1, 6, 1, 12),
                children: [{ name: "render", detail: "(int px)", kind: SK.Method, range: mkRange(3, 4, 3, 25), selectionRange: mkRange(3, 9, 3, 15), children: [] }],
              }];
            }
            if (rel === "widget.cpp") {
              return [
                { name: "Widget::render", detail: "(int px)", kind: SK.Method, range: mkRange(2, 0, 4, 1), selectionRange: mkRange(2, 13, 2, 19), children: [] },
                { name: "draw_scene", detail: "()", kind: SK.Function, range: mkRange(5, 0, 8, 1), selectionRange: mkRange(5, 5, 5, 15), children: [] },
              ];
            }
          }
          // Simulate DefinitionProvider returning empty on header declaration line while CallHierarchy points to header declaration
          if (cmd === "vscode.executeDefinitionProvider") return [];
          if (cmd === "vscode.prepareCallHierarchy" && normRel(arg1) === "widget.cpp" && arg2.line === 5) return [drawItem];
          if (cmd === "vscode.provideOutgoingCalls" && arg1 === drawItem) {
            return [{ to: renderDeclItem, fromRanges: [mkRange(7, 6, 7, 12)] }];
          }
          return [];
        },
      },
    };

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: warmVscode });
    const drawDef = graph.hierarchy.definitions.find((d) => d.file === "widget.cpp" && (d.name === "draw_scene" || d.name === "draw_scene()"));
    assert.ok(drawDef);
    assert.equal(drawDef.steps.length, 1);
    assert.equal(drawDef.steps[0].status, "resolved");
    assert.equal(drawDef.steps[0].targetFile, "widget.cpp", "Should remap header declaration to unique .cpp definition");
    assert.equal(drawDef.steps[0].targetLine, 3);

    const spuriousCppToHppCall = (graph.workspaceEdges || []).find(
      (e) => e.source === "widget.cpp" && e.target === "widget.hpp" && e.kind === "call"
    );
    assert.equal(spuriousCppToHppCall, undefined, "Must not emit spurious .cpp -> .hpp call edge");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
