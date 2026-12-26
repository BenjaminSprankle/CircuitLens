const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { pathToFileURL } = require("url");

const { analyzeWorkspace, inspectWorkspaceFile } = require("../src/analyzerRunner");
const { analyzeCppWorkspace } = require("../src/cppAnalyzer");
const { applyPythonFileResourceOutputs } = require("../src/crossLangBindings");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");

const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function escJson(val) {
  return JSON.stringify(val)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

function createVscodeHelpers(dir) {
  const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
  const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const normRel = (uri) => path.relative(dir, uri.fsPath).split(path.sep).join("/");
  return { mkUri, mkRange, normRel };
}

test("v1 Task 1: C++ anonymous/unnamed namespace bindings resolve in TU scope, refuse ambiguity, and reconcile all graph facets", async () => {
  const dir = makeTempDir("cl-v1-anon-");
  try {
    writeFiles(dir, {
      "native/anon_mod.cpp": [
        "namespace {",
        "  int local_calc(int x) { return x * 3; }",
        "  int py_entry(int x) { return local_calc(x) + 1; }",
        "}",
        "int ov_fn(int x) { return x; }",
        "double ov_fn(double x) { return x; }",
        "static PyMethodDef AnonMethods[] = {",
        "  {\"fast_calc\", (PyCFunction)local_calc, 1, \"calc\"},",
        "  {nullptr, nullptr, 0, nullptr}",
        "};",
        "static struct PyModuleDef anon_mod_def = {",
        "  .m_name = \"anon_capi\",",
        "  .m_methods = AnonMethods",
        "};",
        "PYBIND11_MODULE(anon_pb, m) {",
        "  m.def(\"run_pb\", &py_entry);",
        "  m.def(\"ambig_ov\", &ov_fn);",
        "  m.def(\"trap\", &ns_trap);",
        "  m.def(\"bad_tu\", &other_tu_secret);",
        "}",
      ].join("\n"),
      "native/other_tu.cpp": [
        "namespace {",
        "  int local_calc(int x) { return x * 99; }",
        "  int other_tu_secret(int x) { return x; }",
        "}",
        "namespace other_ns {",
        "  int ns_trap(int x) { return x + 7; }",
        "}",
      ].join("\n"),
      "py/main.py": [
        "import anon_capi",
        "import anon_pb",
        "",
        "def run(val):",
        "    a = anon_capi.fast_calc(val)",
        "    b = anon_pb.run_pb(a)",
        "    c = anon_pb.ambig_ov(b)",
        "    d = anon_pb.trap(c)",
        "    e = anon_pb.bad_tu(d)",
        "    return e",
      ].join("\n"),
    });

    const { mkUri, mkRange, normRel } = createVscodeHelpers(dir);
    const SK = { Function: 11, Namespace: 2 };
    const fakeVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: () => ({ isActive: true }) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1) => {
          if (cmd !== "vscode.executeDocumentSymbolProvider") return [];
          const rel = normRel(arg1);
          if (rel === "native/anon_mod.cpp") {
            return [
              {
                name: "(anonymous namespace)",
                detail: "",
                kind: SK.Namespace,
                range: mkRange(0, 0, 3, 1),
                selectionRange: mkRange(0, 0, 0, 9),
                children: [
                  { name: "(anonymous namespace)::local_calc", detail: "(int x)", kind: SK.Function, range: mkRange(1, 2, 1, 41), selectionRange: mkRange(1, 6, 1, 16), children: [] },
                  { name: "py_entry", detail: "(int x)", kind: SK.Function, range: mkRange(2, 2, 2, 51), selectionRange: mkRange(2, 6, 2, 14), children: [] },
                ],
              },
              { name: "ov_fn", detail: "(int x)", kind: SK.Function, range: mkRange(4, 0, 4, 30), selectionRange: mkRange(4, 4, 4, 9), children: [] },
              { name: "ov_fn", detail: "(double x)", kind: SK.Function, range: mkRange(5, 0, 5, 36), selectionRange: mkRange(5, 7, 5, 12), children: [] },
            ];
          }
          if (rel === "native/other_tu.cpp") {
            return [
              {
                name: "(unnamed namespace)",
                detail: "",
                kind: SK.Namespace,
                range: mkRange(0, 0, 3, 1),
                selectionRange: mkRange(0, 0, 0, 9),
                children: [
                  { name: "<anonymous>::local_calc", detail: "(int x)", kind: SK.Function, range: mkRange(1, 2, 1, 42), selectionRange: mkRange(1, 6, 1, 16), children: [] },
                  { name: "other_tu_secret", detail: "(int x)", kind: SK.Function, range: mkRange(2, 2, 2, 42), selectionRange: mkRange(2, 6, 2, 21), children: [] },
                ],
              },
              {
                name: "other_ns",
                detail: "",
                kind: SK.Namespace,
                range: mkRange(4, 0, 6, 1),
                selectionRange: mkRange(4, 10, 4, 18),
                children: [
                  { name: "ns_trap", detail: "(int x)", kind: SK.Function, range: mkRange(5, 2, 5, 37), selectionRange: mkRange(5, 6, 5, 13), children: [] },
                ],
              },
            ];
          }
          return [];
        },
      },
    };

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: fakeVscode });
    const pyFile = graph.files.find((f) => f.id === "py/main.py");
    assert.ok(pyFile);

    // 1. Both modules link to native/anon_mod.cpp cleanly (never to native/other_tu.cpp!)
    assert.ok(graph.workspaceEdges.some((e) => e.source === "py/main.py" && e.target === "native/anon_mod.cpp" && e.kind === "import"));
    assert.equal(graph.workspaceEdges.some((e) => e.target === "native/other_tu.cpp"), false, "Must never link across TU anonymous boundaries");

    const callEdge = graph.workspaceEdges.find((e) => e.source === "py/main.py" && e.target === "native/anon_mod.cpp" && e.kind === "call");
    assert.ok(callEdge);
    assert.ok(callEdge.symbols.some((s) => s.startsWith("fast_calc -> local_calc")), `Expected fast_calc -> local_calc*, got ${JSON.stringify(callEdge.symbols)}`);
    assert.ok(callEdge.symbols.some((s) => s.startsWith("run_pb -> py_entry")), `Expected run_pb -> py_entry*, got ${JSON.stringify(callEdge.symbols)}`);
    assert.equal(callEdge.symbols.some((s) => s.includes("ambig_ov") || s.includes("trap") || s.includes("bad_tu")), false);

    // 2. Check all graph facets reconciled:
    // - unknownCalls keeps ONLY the 3 truly unresolved calls (ambig_ov, trap, bad_tu)
    const ukTargets = (pyFile.unknownCalls || []).map((u) => u.target);
    assert.equal(ukTargets.some((t) => t.includes("fast_calc") || t.includes("run_pb")), false);
    assert.ok(ukTargets.some((t) => t.includes("ambig_ov")));
    assert.ok(ukTargets.some((t) => t.includes("trap")));
    assert.ok(ukTargets.some((t) => t.includes("bad_tu")));
    assert.equal(pyFile.metrics.unresolvedImports, 0, "metrics.unresolvedImports must decrement when explicit C++ bindings resolve");
    assert.equal(ukTargets.length, 3, "Only unresolved calls (ambig_ov, trap, bad_tu) should remain in unknownCalls");

    // - callables steps & unresolvedCount reconciled
    const runCallable = pyFile.callables.find((c) => c.name === "run");
    const step1 = runCallable.steps.find((s) => s.line === 5);
    const step2 = runCallable.steps.find((s) => s.line === 6);
    assert.equal(step1.call.status, "resolved");
    assert.equal(step1.call.targetFile, "native/anon_mod.cpp");
    assert.equal(step2.call.status, "resolved");
    assert.equal(step2.call.targetFile, "native/anon_mod.cpp");
    assert.equal(runCallable.limits.unresolvedCount, 3);

    // - hierarchy definition steps reconciled
    const runHDef = graph.hierarchy.definitions.find((d) => d.file === "py/main.py" && d.name === "run");
    assert.ok(runHDef.steps.some((s) => s.line === 5 && s.status === "resolved" && s.targetFile === "native/anon_mod.cpp"));
    assert.ok(runHDef.steps.some((s) => s.line === 6 && s.status === "resolved" && s.targetFile === "native/anon_mod.cpp"));

    // - dataFlow nodes/edges reconciled
    assert.ok(graph.dataFlow.nodes.some((n) => n.file === "py/main.py" && n.line === 5 && n.kind === "call_result" && n.isCrossLanguage));
    assert.ok(graph.dataFlow.edges.some((e) => e.file === "py/main.py" && e.line === 5 && e.relation === "cross_language_call"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1 Task 2: C++ per-file partial Call Hierarchy notice, bounded DefinitionProvider fallback, and dynamic PyObject_Call* handling", async () => {
  const dir = makeTempDir("cl-v1-cpp-partial-");
  try {
    writeFiles(dir, {
      "cpp/healthy.cpp": [
        "int helper_target(int x) { return x + 1; }",
        "void invoke_py(void* cb, void* args) {",
        "  PyObject_CallObject(cb, args);",
        "  PyObject_Vectorcall(cb, nullptr, 0, nullptr);",
        "}",
      ].join("\n"),
      "cpp/missing_ch.cpp": [
        "// commented_fake_call(1);",
        "int orchestrate(int x) {",
        "  const char* s = \"string_fake_call(2)\";",
        "  int a = helper_target(x);",
        "  int b = ambig_sym(a);",
        "  return a + b;",
        "}",
      ].join("\n"),
      "cpp/target.cpp": [
        "int helper_target(int x);",
        "int ambig_sym(int x) { return x; }",
      ].join("\n"),
      "cpp/target2.cpp": [
        "int ambig_sym(int x) { return x + 2; }",
      ].join("\n"),
    });

    const { mkUri, mkRange, normRel } = createVscodeHelpers(dir);
    const SK = { Function: 11 };
    const TOKEN = Symbol("CallHierarchyItem");
    class FakeCallItem {
      constructor(name, uri, range, selectionRange) {
        this[TOKEN] = true;
        this.name = name;
        this.kind = SK.Function;
        this.uri = uri;
        this.range = range;
        this.selectionRange = selectionRange;
      }
    }
    const invokePyItem = new FakeCallItem("invoke_py", mkUri(path.join(dir, "cpp/healthy.cpp")), mkRange(1, 0, 4, 1), mkRange(1, 5, 1, 14));
    const pyCallObjItem = new FakeCallItem("PyObject_CallObject", mkUri("C:\\Python312\\include\\abstract.h"), mkRange(0, 0, 0, 10), mkRange(0, 0, 0, 10));

    const fakeVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: () => ({ isActive: true }) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1, arg2) => {
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            const rel = normRel(arg1);
            if (rel === "cpp/healthy.cpp") {
              return [
                { name: "helper_target", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 42), selectionRange: mkRange(0, 4, 0, 17), children: [] },
                { name: "invoke_py", detail: "(void*, void*)", kind: SK.Function, range: mkRange(1, 0, 4, 1), selectionRange: mkRange(1, 5, 1, 14), children: [] },
              ];
            }
            if (rel === "cpp/missing_ch.cpp") {
              return [
                { name: "orchestrate", detail: "(int x)", kind: SK.Function, range: mkRange(1, 0, 6, 1), selectionRange: mkRange(1, 4, 1, 15), children: [] },
              ];
            }
            if (rel === "cpp/target.cpp") {
              return [
                { name: "ambig_sym", detail: "(int x)", kind: SK.Function, range: mkRange(1, 0, 1, 34), selectionRange: mkRange(1, 4, 1, 13), children: [] },
              ];
            }
            if (rel === "cpp/target2.cpp") {
              return [
                { name: "ambig_sym", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 38), selectionRange: mkRange(0, 4, 0, 13), children: [] },
              ];
            }
          }
          if (cmd === "vscode.prepareCallHierarchy") {
            const rel = normRel(arg1);
            if (rel === "cpp/healthy.cpp" && arg2.line === 1) return [invokePyItem];
            // cpp/missing_ch.cpp simulates missing Call Hierarchy (e.g. missing header config)
            return [];
          }
          if (cmd === "vscode.provideOutgoingCalls") {
            if (arg1 === invokePyItem) {
              return [{ to: pyCallObjItem, fromRanges: [mkRange(2, 2, 2, 21)] }];
            }
          }
          if (cmd === "vscode.executeDefinitionProvider") {
            const rel = normRel(arg1);
            if (rel === "cpp/missing_ch.cpp") {
              if (arg2.line === 3) {
                return [{ targetUri: mkUri(path.join(dir, "cpp/healthy.cpp")), targetRange: mkRange(0, 0, 0, 42), targetSelectionRange: mkRange(0, 4, 0, 17) }];
              }
              if (arg2.line === 4) {
                // Ambiguous 2 definition locations -> fallback must refuse to guess
                return [
                  { targetUri: mkUri(path.join(dir, "cpp/target.cpp")), targetRange: mkRange(1, 0, 1, 34), targetSelectionRange: mkRange(1, 4, 1, 13) },
                  { targetUri: mkUri(path.join(dir, "cpp/target2.cpp")), targetRange: mkRange(0, 0, 0, 38), targetSelectionRange: mkRange(0, 4, 0, 13) },
                ];
              }
            }
          }
          return [];
        },
      },
    };

    const cppGraph = await analyzeCppWorkspace(dir, ["cpp/healthy.cpp", "cpp/missing_ch.cpp", "cpp/target.cpp", "cpp/target2.cpp"], { vscode: fakeVscode });

    // 1. Per-file partial status when another TU succeeded
    assert.equal(cppGraph.cppStatus.state, "partial");
    assert.equal(cppGraph.cppStatus.canRetry, true);
    assert.ok(cppGraph.cppStatus.missingCallHierarchyFiles.includes("cpp/missing_ch.cpp"));
    const warnNotice = cppGraph.providerNotices.find((n) => n.level === "warning");
    assert.ok(warnNotice, "Partial C++ Call Hierarchy should produce actionable warning notice");
    assert.ok(warnNotice.message.includes("cpp/missing_ch.cpp"));

    // 2. Definition fallback resolves helper_target(x), refuses ambiguous ambig_sym, skips comments/strings
    assert.ok(cppGraph.workspaceEdges.some((e) => e.source === "cpp/missing_ch.cpp" && e.target === "cpp/healthy.cpp" && e.kind === "call" && e.symbols.some((s) => s.startsWith("helper_target"))));
    assert.equal(cppGraph.workspaceEdges.some((e) => e.source === "cpp/missing_ch.cpp" && (e.target === "cpp/target.cpp" || e.target === "cpp/target2.cpp")), false);

    const orchDef = cppGraph.hierarchy.definitions.find((d) => d.file === "cpp/missing_ch.cpp" && d.qualname.startsWith("orchestrate"));
    assert.ok(orchDef, "Missing orchestrate definition in hierarchy");
    assert.ok(orchDef.steps.some((s) => String(s.label).startsWith("helper_target") && s.status === "resolved"));
    assert.ok(orchDef.steps.some((s) => s.label === "ambig_sym" && s.status === "unresolved"));
    assert.equal(orchDef.steps.some((s) => String(s.label).includes("commented_fake_call") || String(s.label).includes("string_fake_call")), false);

    // 3. PyObject_Call* / PyObject_Vectorcall stay strictly dynamic (never guessed)
    const invokeDef = cppGraph.hierarchy.definitions.find((d) => d.file === "cpp/healthy.cpp" && d.qualname.startsWith("invoke_py"));
    const dynStep = invokeDef.steps.find((s) => s.label === "PyObject_CallObject");
    assert.ok(dynStep);
    assert.equal(dynStep.status, "dynamic");
    const healthyFile = cppGraph.files.find((f) => f.id === "cpp/healthy.cpp");
    assert.ok(healthyFile.unknownCalls.some((u) => u.target === "PyObject_CallObject" && u.category === "dynamic"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1 Task 3: Python AST __file__-rooted pathlib resource links to HTML/CSS (full + scalable), default labeling, and strict negative guards", async () => {
  const dir = makeTempDir("cl-v1-pyweb-res-");
  try {
    writeFiles(dir, {
      "web/view.html": '<!DOCTYPE html><html><body><h1 class="card">Hi</h1></body></html>\n',
      "web/styles.css": ".card { color: #38bdf8; }\n.only_py_str { color: red; }\n",
      "web/unused.html": "<!DOCTYPE html><html><body>Unused</body></html>\n",
      "py/server.py": [
        "from pathlib import Path",
        "import os",
        "",
        "ROOT = Path(__file__).resolve().parent.parent",
        "PAGE = ROOT / 'web' / 'view.html'",
        "REL_CWD = Path('web/unused.html')",
        "ESCAPED = Path(__file__).resolve().parent.parent.parent / 'unused.html'",
        "",
        "def load_page(flag, __file_shadow__=None):",
        "    txt = PAGE.read_text()",
        "    if flag:",
        "        amb = ROOT / 'web' / 'view.html'",
        "    else:",
        "        amb = ROOT / 'web' / 'unused.html'",
        "    html_literal = '<div class=\"only_py_str\">fake</div>'",
        "    return txt + str(amb) + os.path.basename('unused.html') + html_literal",
        "",
        "def load_css(css_path=Path(__file__).resolve().parent.joinpath('..', 'web', 'styles.css')):",
        "    return open(css_path).read()",
        "",
        "def shadowed(__file__):",
        "    return Path(__file__).parent / 'unused.html'",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    assert.deepEqual(graph.languages, ["python", "html", "css"]);

    // Resource workspaceEdges emitted ONLY for view.html & styles.css
    const resEdges = graph.workspaceEdges.filter((e) => e.kind === "resource" && e.source === "py/server.py");
    assert.equal(resEdges.length, 2, `Expected 2 resource edges, got ${JSON.stringify(resEdges)}`);

    const viewEdge = resEdges.find((e) => e.target === "web/view.html");
    const cssEdge = resEdges.find((e) => e.target === "web/styles.css");
    assert.ok(viewEdge);
    assert.ok(cssEdge);
    assert.equal(Boolean(viewEdge.isDefault), false);
    assert.equal(cssEdge.isDefault, true);
    assert.ok(cssEdge.label.startsWith("default:"), "Default argument edge label must start with 'default:'");
    assert.ok(cssEdge.symbols.some((s) => s.includes("(default)")), "Default argument symbol must be tagged '(default)'");

    // Strict negative checks: cwd, outside root, basename, shadowed __file__, branch ambiguity must NOT emit edges
    assert.equal(graph.workspaceEdges.some((e) => e.target === "web/unused.html"), false, "Must refuse unused.html decoys");

    // Never fabricate CSS selector matches from Python string literals
    const cssFile = graph.files.find((f) => f.id === "web/styles.css");
    const fakeRule = cssFile.callables.find((c) => c.webDetails?.selectorText === ".only_py_str");
    assert.ok(fakeRule);
    assert.equal((fakeRule.webDetails.matchedElements || []).length, 0, "Must never guess CSS matches from Python HTML strings");

    // Internal output_resource nodes & walkthrough honesty
    const pyFile = graph.files.find((f) => f.id === "py/server.py");
    const resOutputs = (pyFile.internal?.outputs || []).filter((o) => o.kind === "output_resource");
    assert.equal(resOutputs.length, 2);
    assert.ok(resOutputs.some((o) => o.targetFile === "web/styles.css" && o.isDefault === true));

    const fileWt = buildFileWalkthrough(pyFile, null, { level: "developer", graph });
    const outStep = fileWt.find((s) => s.mode === "outputs");
    assert.ok(outStep);
    assert.ok(outStep.details.some((d) => d.text.includes("not a guaranteed runtime read")));

    // Scalable mode verification: workspace edges survive scalable summary, and inspectWorkspaceFile hydrates output_resource
    const scalableGraph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, mode: "scalable" });
    assert.equal(scalableGraph.analysisProfile, "scalable-summary");
    assert.ok(scalableGraph.workspaceEdges.some((e) => e.source === "py/server.py" && e.target === "web/styles.css" && e.kind === "resource"));

    const detail = await inspectWorkspaceFile(dir, "py/server.py", { extensionRoot: EXTENSION_ROOT });
    applyPythonFileResourceOutputs(detail, scalableGraph);
    assert.ok((detail.internal?.outputs || []).some((o) => o.kind === "output_resource" && o.targetFile === "web/view.html"));
    assert.ok((detail.internal?.outputs || []).some((o) => o.kind === "output_resource" && o.targetFile === "web/styles.css" && o.isDefault));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "v1 Task 4: real headless Edge verifies split-screen responsiveness (680px), calm warnings, provider notice severity, and resource UI",
  { skip: !fs.existsSync(EDGE_PATH) },
  async () => {
    const dir = makeTempDir("cl-v1-edge-ui-");
    const edgeDir = makeTempDir("cl-v1-edge-run-");
    try {
      const manyEls = [];
      for (let i = 0; i < 42; i += 1) manyEls.push(`  <div class="row-${i}">Row ${i}</div>`);
      writeFiles(dir, {
        "index.html": ["<!DOCTYPE html><html><body>", ...manyEls, "</body></html>"].join("\n"),
        "app.css": ".row-0 { color: #a3e635; }\n",
        "server.py": [
          "from pathlib import Path",
          "def get_css(css=Path(__file__).resolve().parent / 'app.css'):",
          "    return css.read_text()",
        ].join("\n"),
      });

      const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
      // Inject an info notice AND a clean file/status check (no errors -> status summary must NOT turn amber warning)
      graph.providerNotices = [
        { level: "info", language: "cpp", state: "partial", message: "Analysis budget info only.", canRetry: false },
      ];
      graph.caps = { ...(graph.caps || {}), unknownCallsTruncated: true };

      const nav = new NavigationState(graph);
      const wsPayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "detailed",
        graph,
        navigation: nav.getSnapshot(),
        walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
      };

      const warnNoticePayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "detailed",
        graph: {
          ...graph,
          providerNotices: [
            { level: "warning", language: "cpp", state: "partial", message: "Partial C++ call coverage on demo.cpp", canRetry: true },
          ],
        },
        navigation: nav.getSnapshot(),
        walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
      };

      const htmlFile = graph.files.find((f) => f.id === "index.html");
      nav.openFile("index.html");
      const drillHtmlPayload = {
        type: "navigationUpdate",
        navigation: nav.getSnapshot(),
        fileWalkthrough: buildFileWalkthrough(htmlFile, null, { level: "developer", graph }),
      };

      const pyFile = graph.files.find((f) => f.id === "server.py");
      nav.openFile("server.py");
      const drillPyPayload = {
        type: "navigationUpdate",
        navigation: nav.getSnapshot(),
        fileWalkthrough: buildFileWalkthrough(pyFile, null, { level: "developer", graph }),
      };

      let html = buildWebviewHtml({
        cspSource: "'self'",
        layoutUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href,
        dataflowUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "dataflowTrace.js")).href,
        presentationUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "presentation.js")).href,
        scriptUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.js")).href,
        styleUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.css")).href,
        nonce: "v1nonce",
      });
      html = html.replace("</head>", `<style nonce="v1narrow">html, body, .app-shell { max-width: 450px !important; width: 450px !important; overflow-x: hidden; }</style></head>`);
      html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/i, "");
      html = html.replace("</body>", `<script nonce="v1nonce">
window.__posted = [];
window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__posted.push(m), getState: () => ({}), setState: () => {} });
setTimeout(() => {
  const out = {};
  const svg = document.getElementById("circuit-svg");
  const clickEl = (el) => el && el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  const rectOf = (el) => el ? el.getBoundingClientRect() : null;
  const overlaps = (a, b) => a && b && a.width > 0 && b.width > 0 && !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

  // 1. Workspace Detailed view at split-screen width (680px)
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(wsPayload)} }));
  out.innerWidth = Math.round(document.getElementById("board-viewport").getBoundingClientRect().width);
  out.statusHasWarningClean = document.getElementById("status-summary")?.classList.contains("has-warning");
  out.infoNoticeIsWarning = document.getElementById("provider-notice")?.classList.contains("level-warning");
  out.hasResourceWire = Boolean(svg.querySelector(".wire-path.kind-resource"));
  out.topbarRight = rectOf(document.querySelector(".topbar"))?.right || 0;
  out.langFilterRight = rectOf(document.getElementById("lang-filter-bar"))?.right || 0;
  out.hudBottomRight = rectOf(document.querySelector(".board-hud-bottom"))?.right || 0;
  out.legendRight = rectOf(document.querySelector(".legend"))?.right || 0;

  // Click resource wire -> inspect Resource Reference
  const resWireGroup = svg.querySelector(".wire-group .wire-path.kind-resource")?.closest(".wire-group");
  clickEl(resWireGroup);
  out.resWireTitle = document.getElementById("inspector-title")?.textContent || "";
  out.resWireBody = document.getElementById("inspector-body")?.textContent || "";

  // 2. Warning provider notice receives .level-warning
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(warnNoticePayload)} }));
  out.warnNoticeHasClass = document.getElementById("provider-notice")?.classList.contains("level-warning");
  out.warnNoticeHasRetry = Boolean(document.getElementById("btn-provider-retry"));

  // 3. Open paged HTML + Walkthrough card concurrently -> no overlap between #web-page-controls and .walkthrough-card!
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(drillHtmlPayload)} }));
  clickEl(document.getElementById("btn-walkthrough"));
  const pageRect = rectOf(document.getElementById("web-page-controls"));
  const wtRect = rectOf(document.getElementById("walkthrough-card"));
  out.pagingActive = !document.getElementById("web-page-controls")?.classList.contains("hidden");
  out.pagingWalkthroughOverlap = overlaps(pageRect, wtRect);
  out.pageControlsRight = pageRect?.right || 0;

  // 4. Drill into server.py -> DEFAULT output_resource chip & Look Inside app.css button
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(drillPyPayload)} }));
  const resChip = Array.from(svg.querySelectorAll(".chip-group")).find((g) => g.textContent.includes("app.css"));
  out.hasPyResourceChip = Boolean(resChip);
  out.resChipText = resChip ? resChip.textContent : "";
  clickEl(resChip);
  out.resChipJumpText = document.getElementById("btn-jump-import")?.textContent || "";

  const pre = document.createElement("pre");
  pre.id = "v1-edge-out";
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 90);
</script></body>`);

      const htmlPath = path.join(edgeDir, "test.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      const dom = execFileSync(
        EDGE_PATH,
        [
          "--headless",
          "--disable-gpu",
          "--window-size=680,760",
          `--user-data-dir=${path.join(edgeDir, "prof")}`,
          "--virtual-time-budget=3000",
          "--dump-dom",
          pathToFileURL(htmlPath).href,
        ],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      );
      const res = JSON.parse(
        dom.match(/<pre id="v1-edge-out">([\s\S]*?)<\/pre>/)[1]
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
      );

      assert.ok(res.innerWidth >= 620 && res.innerWidth <= 680, `Expected split-screen viewport width, got ${res.innerWidth}`);
      assert.equal(res.statusHasWarningClean, false, "Clean truncated/unknown status bar must not falsely show warning amber");
      assert.equal(res.infoNoticeIsWarning, false, "Info provider notice must not use warning amber styling");
      assert.equal(res.warnNoticeHasClass, true, "Warning provider notice must use .level-warning styling");
      assert.equal(res.warnNoticeHasRetry, true);

      assert.ok(res.topbarRight <= res.innerWidth + 1, `Topbar clipped at ${res.topbarRight} > ${res.innerWidth}`);
      assert.ok(res.langFilterRight <= res.innerWidth + 1, `Lang filter clipped at ${res.langFilterRight} > ${res.innerWidth}`);
      assert.ok(res.hudBottomRight <= res.innerWidth + 1, `Bottom HUD clipped at ${res.hudBottomRight} > ${res.innerWidth}`);
      assert.ok(res.legendRight <= res.innerWidth + 1, `Legend clipped at ${res.legendRight} > ${res.innerWidth}`);

      assert.equal(res.hasResourceWire, true);
      assert.equal(res.resWireTitle, "Resource Reference");
      assert.match(res.resWireBody, /default resource/i);

      assert.equal(res.pagingActive, true);
      assert.equal(res.pagingWalkthroughOverlap, false, "Web page controls must not overlap walkthrough card");
      assert.ok(res.pageControlsRight <= res.innerWidth + 1);

      assert.equal(res.hasPyResourceChip, true);
      assert.match(res.resChipText, /DEFAULT/);
      assert.match(res.resChipJumpText, /Look Inside app\.css/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(edgeDir, { recursive: true, force: true });
    }
  }
);


test("v1 replay fix 1: cpptools `anonymous-namespace'::local_func (qualified, sym.detail, parent ns) resolves within TU only", async () => {
  const dir = makeTempDir("cl-v1-replay-bt-");
  try {
    writeFiles(dir, {
      "native/mod_bt.cpp": [
        "namespace {",
        "  int local_func(int x) { return x * 4; }",
        "  int detail_func(int x) { return x + 2; }",
        "  int parent_func(int x) { return x - 1; }",
        "}",
        "static PyMethodDef BtMethods[] = {",
        "  {\"do_local\", (PyCFunction)local_func, 1, \"\"},",
        "  {\"do_detail\", (PyCFunction)detail_func, 1, \"\"},",
        "  {nullptr, nullptr, 0, nullptr}",
        "};",
        "static struct PyModuleDef bt_mod = {",
        "  .m_name = \"bt_capi\",",
        "  .m_methods = BtMethods",
        "};",
        "PYBIND11_MODULE(bt_pb, m) {",
        "  m.def(\"go_parent\", &parent_func);",
        "  m.def(\"bad_other\", &other_secret);",
        "}",
      ].join("\n"),
      "native/other_bt.cpp": [
        "namespace {",
        "  int local_func(int x) { return x * 99; }",
        "  int other_secret(int x) { return x; }",
        "}",
      ].join("\n"),
      "py/consumer.py": [
        "import bt_capi",
        "import bt_pb",
        "",
        "def run(v):",
        "    return bt_capi.do_local(v) + bt_capi.do_detail(v) + bt_pb.go_parent(v) + bt_pb.bad_other(v)",
      ].join("\n"),
    });

    const { mkUri, mkRange, normRel } = createVscodeHelpers(dir);
    const SK = { Function: 11, Namespace: 2 };
    const fakeVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: () => ({ isActive: true }) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1) => {
          if (cmd !== "vscode.executeDocumentSymbolProvider") return [];
          const rel = normRel(arg1);
          if (rel === "native/mod_bt.cpp") {
            return [
              // Exact cpptools 1.35.6 qualified name with literal backtick, hyphen, apostrophe
              { name: "`anonymous-namespace'::local_func", detail: "(int x)", kind: SK.Function, range: mkRange(1, 2, 1, 41), selectionRange: mkRange(1, 6, 1, 16), children: [] },
              // Anonymous namespace passed via sym.detail
              { name: "detail_func", detail: "`anonymous-namespace'", kind: SK.Function, range: mkRange(2, 2, 2, 42), selectionRange: mkRange(2, 6, 2, 17), children: [] },
              // Parent Namespace node using backtick-apostrophe form
              {
                name: "`anonymous-namespace'",
                detail: "",
                kind: SK.Namespace,
                range: mkRange(0, 0, 4, 1),
                selectionRange: mkRange(0, 0, 0, 9),
                children: [
                  { name: "parent_func", detail: "(int x)", kind: SK.Function, range: mkRange(3, 2, 3, 42), selectionRange: mkRange(3, 6, 3, 17), children: [] },
                ],
              },
            ];
          }
          if (rel === "native/other_bt.cpp") {
            return [
              { name: "`unnamed-namespace'::local_func", detail: "(int x)", kind: SK.Function, range: mkRange(1, 2, 1, 42), selectionRange: mkRange(1, 6, 1, 16), children: [] },
              { name: "`anonymous-namespace'::other_secret", detail: "(int x)", kind: SK.Function, range: mkRange(2, 2, 2, 40), selectionRange: mkRange(2, 6, 2, 18), children: [] },
            ];
          }
          return [];
        },
      },
    };

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: fakeVscode });
    const callEdge = graph.workspaceEdges.find((e) => e.source === "py/consumer.py" && e.target === "native/mod_bt.cpp" && e.kind === "call");
    assert.ok(callEdge, "Expected verified call edge to native/mod_bt.cpp");
    assert.ok(callEdge.symbols.some((s) => s.startsWith("do_local -> local_func")), `Expected do_local -> local_func*, got ${JSON.stringify(callEdge.symbols)}`);
    assert.ok(callEdge.symbols.some((s) => s.startsWith("do_detail -> detail_func")), `Expected do_detail -> detail_func*, got ${JSON.stringify(callEdge.symbols)}`);
    assert.ok(callEdge.symbols.some((s) => s.startsWith("go_parent -> parent_func")), `Expected go_parent -> parent_func*, got ${JSON.stringify(callEdge.symbols)}`);
    assert.equal(callEdge.symbols.some((s) => s.includes("bad_other")), false, "Must refuse cross-TU anonymous symbol");
    assert.equal(graph.workspaceEdges.some((e) => e.target === "native/other_bt.cpp"), false, "Must never cross TU boundaries");

    const cppFile = graph.files.find((f) => f.id === "native/mod_bt.cpp");
    assert.equal(cppFile.components?.find?.(() => false) || true, true);
    const localCallable = cppFile.callables.find((c) => c.name.startsWith("local_func"));
    assert.ok(localCallable);
    assert.equal(localCallable.ownerClass, null, "`anonymous-namespace' must not be treated as a class owner");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1 replay fix 2: empty outgoing [] after prepareCallHierarchy triggers fallback & partial notice only for bodies with visible call tokens (no false leaf warning)", async () => {
  const dir = makeTempDir("cl-v1-replay-empty-ch-");
  try {
    writeFiles(dir, {
      "cpp/empty_out.cpp": [
        "// commented_out_call(1);",
        "int dispatch(void* cb, void* args, int x) {",
        "  const char* txt = \"literal_fake(2)\";",
        "  int r = real_worker(x);",
        "  PyObject_CallObject(cb, args);",
        "  int a = ambig_stub(x);",
        "  return r + a;",
        "}",
      ].join("\n"),
      "cpp/true_leaf.cpp": [
        "int leaf_math(int x) {",
        "  return int(x * 2);",
        "}",
      ].join("\n"),
      "cpp/healthy_tu.cpp": [
        "int real_worker(int x) { return x + 5; }",
        "int main_runner(int x) {",
        "  return real_worker(x);",
        "}",
      ].join("\n"),
      "cpp/ambig_a.cpp": "int ambig_stub(int x) { return x; }\n",
      "cpp/ambig_b.cpp": "int ambig_stub(int x) { return x + 1; }\n",
    });

    const { mkUri, mkRange, normRel } = createVscodeHelpers(dir);
    const SK = { Function: 11 };
    const TOKEN = Symbol("CH");
    class FakeItem {
      constructor(name, uri, range, selectionRange) {
        this[TOKEN] = true;
        this.name = name;
        this.kind = SK.Function;
        this.uri = uri;
        this.range = range;
        this.selectionRange = selectionRange;
      }
    }
    const dispatchItem = new FakeItem("dispatch", mkUri(path.join(dir, "cpp/empty_out.cpp")), mkRange(1, 0, 7, 1), mkRange(1, 4, 1, 12));
    const leafItem = new FakeItem("leaf_math", mkUri(path.join(dir, "cpp/true_leaf.cpp")), mkRange(0, 0, 2, 1), mkRange(0, 4, 0, 13));
    const workerItem = new FakeItem("real_worker", mkUri(path.join(dir, "cpp/healthy_tu.cpp")), mkRange(0, 0, 0, 41), mkRange(0, 4, 0, 15));
    const runnerItem = new FakeItem("main_runner", mkUri(path.join(dir, "cpp/healthy_tu.cpp")), mkRange(1, 0, 3, 1), mkRange(1, 4, 1, 15));

    const fakeVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: () => ({ isActive: true }) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1, arg2) => {
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            const rel = normRel(arg1);
            if (rel === "cpp/empty_out.cpp") return [{ name: "dispatch", detail: "(void*, void*, int)", kind: SK.Function, range: mkRange(1, 0, 7, 1), selectionRange: mkRange(1, 4, 1, 12), children: [] }];
            if (rel === "cpp/true_leaf.cpp") return [{ name: "leaf_math", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 2, 1), selectionRange: mkRange(0, 4, 0, 13), children: [] }];
            if (rel === "cpp/healthy_tu.cpp") {
              return [
                { name: "real_worker", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 41), selectionRange: mkRange(0, 4, 0, 15), children: [] },
                { name: "main_runner", detail: "(int x)", kind: SK.Function, range: mkRange(1, 0, 3, 1), selectionRange: mkRange(1, 4, 1, 15), children: [] },
              ];
            }
            if (rel === "cpp/ambig_a.cpp") return [{ name: "ambig_stub", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 35), selectionRange: mkRange(0, 4, 0, 14), children: [] }];
            if (rel === "cpp/ambig_b.cpp") return [{ name: "ambig_stub", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 39), selectionRange: mkRange(0, 4, 0, 14), children: [] }];
          }
          if (cmd === "vscode.prepareCallHierarchy") {
            const rel = normRel(arg1);
            if (rel === "cpp/empty_out.cpp") return [dispatchItem];
            if (rel === "cpp/true_leaf.cpp") return [leafItem];
            if (rel === "cpp/healthy_tu.cpp") return arg2.line === 0 ? [workerItem] : [runnerItem];
            return [];
          }
          if (cmd === "vscode.provideOutgoingCalls") {
            // Simulate cpptools returning [] even on dispatch() with visible calls!
            if (arg1 === dispatchItem) return [];
            if (arg1 === leafItem) return [];
            if (arg1 === workerItem) return [];
            if (arg1 === runnerItem) return [{ to: workerItem, fromRanges: [mkRange(2, 9, 2, 20)] }];
            return [];
          }
          if (cmd === "vscode.executeDefinitionProvider") {
            const rel = normRel(arg1);
            if (rel === "cpp/empty_out.cpp") {
              if (arg2.line === 3) {
                return [{ targetUri: mkUri(path.join(dir, "cpp/healthy_tu.cpp")), targetRange: mkRange(0, 0, 0, 41), targetSelectionRange: mkRange(0, 4, 0, 15) }];
              }
              if (arg2.line === 5) {
                return [
                  { targetUri: mkUri(path.join(dir, "cpp/ambig_a.cpp")), targetRange: mkRange(0, 0, 0, 35), targetSelectionRange: mkRange(0, 4, 0, 14) },
                  { targetUri: mkUri(path.join(dir, "cpp/ambig_b.cpp")), targetRange: mkRange(0, 0, 0, 39), targetSelectionRange: mkRange(0, 4, 0, 14) },
                ];
              }
            }
          }
          return [];
        },
      },
    };

    const gMixed = await analyzeCppWorkspace(
      dir,
      ["cpp/empty_out.cpp", "cpp/true_leaf.cpp", "cpp/healthy_tu.cpp", "cpp/ambig_a.cpp", "cpp/ambig_b.cpp"],
      { vscode: fakeVscode }
    );
    assert.equal(gMixed.cppStatus.state, "partial");
    assert.ok(gMixed.cppStatus.missingCallHierarchyFiles.includes("cpp/empty_out.cpp"));
    assert.equal(gMixed.cppStatus.missingCallHierarchyFiles.includes("cpp/true_leaf.cpp"), false, "True leaf body returning [] must NOT be flagged missing");
    assert.ok(gMixed.providerNotices.some((n) => n.level === "warning" && n.message.includes("cpp/empty_out.cpp")));

    // Fallback resolved real_worker(x), kept PyObject_CallObject as dynamic, refused ambiguous ambig_stub
    assert.ok(gMixed.workspaceEdges.some((e) => e.source === "cpp/empty_out.cpp" && e.target === "cpp/healthy_tu.cpp" && e.kind === "call" && e.symbols.some((s) => s.startsWith("real_worker"))));
    assert.equal(gMixed.workspaceEdges.some((e) => e.source === "cpp/empty_out.cpp" && (e.target === "cpp/ambig_a.cpp" || e.target === "cpp/ambig_b.cpp")), false);

    const dispatchDef = gMixed.hierarchy.definitions.find((d) => d.file === "cpp/empty_out.cpp" && d.qualname.startsWith("dispatch"));
    assert.ok(dispatchDef.steps.some((s) => String(s.label).startsWith("real_worker") && s.status === "resolved"));
    assert.ok(dispatchDef.steps.some((s) => s.label === "PyObject_CallObject" && s.status === "dynamic"));
    assert.ok(dispatchDef.steps.some((s) => s.label === "ambig_stub" && s.status === "unresolved"));
    assert.equal(dispatchDef.steps.some((s) => String(s.label).includes("commented_out_call") || String(s.label).includes("literal_fake")), false);

    const leafDef = gMixed.hierarchy.definitions.find((d) => d.file === "cpp/true_leaf.cpp" && d.qualname.startsWith("leaf_math"));
    assert.equal((leafDef.steps || []).length, 0, "True leaf cast int(x * 2) must not trigger false call steps");

    // Standalone true-leaf + healthy TU must report ready with ZERO warning notices
    const gHealthy = await analyzeCppWorkspace(dir, ["cpp/true_leaf.cpp", "cpp/healthy_tu.cpp"], { vscode: fakeVscode });
    assert.equal(gHealthy.cppStatus.state, "ready");
    assert.deepEqual(gHealthy.cppStatus.missingCallHierarchyFiles, []);
    assert.equal(gHealthy.providerNotices.some((n) => n.level === "warning"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("v1 fallback priority: workspace-indexed candidates beat early externals under budget=1, query identifier column (not ns prefix), keep source order, and distinguish per-file vs overall caps", async () => {
  const dir = makeTempDir("cl-v1-fb-prio-");
  try {
    writeFiles(dir, {
      "cpp/bridge.cpp": [
        "int entry(void* cb, void* args, int x) {",
        "  int a = ext_api_a(x);",
        "  int b = ext_api_b(a);",
        "  PyObject_CallObject(cb, args);",
        "  int c = pkg_ns::pkg(b);",
        "  return c;",
        "}",
      ].join("\n"),
      "cpp/helpers.cpp": [
        "namespace pkg_ns {",
        "  int pkg(int x) { return x + 7; }",
        "}",
        "int entry_ok(int x) {",
        "  return pkg_ns::pkg(x);",
        "}",
      ].join("\n"),
    });

    const { mkUri, mkRange, normRel } = createVscodeHelpers(dir);
    const SK = { Function: 11, Namespace: 2 };
    const TOKEN = Symbol("CH");
    class FakeItem {
      constructor(name, uri, range, selectionRange) {
        this[TOKEN] = true;
        this.name = name;
        this.kind = SK.Function;
        this.uri = uri;
        this.range = range;
        this.selectionRange = selectionRange;
      }
    }
    const pkgItem = new FakeItem("pkg_ns::pkg", mkUri(path.join(dir, "cpp/helpers.cpp")), mkRange(1, 2, 1, 34), mkRange(1, 6, 1, 9));
    const entryOkItem = new FakeItem("entry_ok", mkUri(path.join(dir, "cpp/helpers.cpp")), mkRange(3, 0, 5, 1), mkRange(3, 4, 3, 12));

    const defQueries = [];
    const fakeVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: () => ({ isActive: true }) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1, arg2) => {
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            const rel = normRel(arg1);
            if (rel === "cpp/bridge.cpp") {
              return [{ name: "entry", detail: "(void*, void*, int)", kind: SK.Function, range: mkRange(0, 0, 6, 1), selectionRange: mkRange(0, 4, 0, 9), children: [] }];
            }
            if (rel === "cpp/helpers.cpp") {
              return [
                {
                  name: "pkg_ns",
                  detail: "",
                  kind: SK.Namespace,
                  range: mkRange(0, 0, 2, 1),
                  selectionRange: mkRange(0, 10, 0, 16),
                  children: [{ name: "pkg", detail: "(int x)", kind: SK.Function, range: mkRange(1, 2, 1, 34), selectionRange: mkRange(1, 6, 1, 9), children: [] }],
                },
                { name: "entry_ok", detail: "(int x)", kind: SK.Function, range: mkRange(3, 0, 5, 1), selectionRange: mkRange(3, 4, 3, 12), children: [] },
              ];
            }
          }
          if (cmd === "vscode.prepareCallHierarchy") {
            const rel = normRel(arg1);
            if (rel === "cpp/helpers.cpp") return arg2.line === 1 ? [pkgItem] : [entryOkItem];
            return [];
          }
          if (cmd === "vscode.provideOutgoingCalls") {
            if (arg1 === entryOkItem) return [{ to: pkgItem, fromRanges: [mkRange(4, 17, 4, 20)] }];
            return [];
          }
          if (cmd === "vscode.executeDefinitionProvider") {
            const rel = normRel(arg1);
            defQueries.push({ rel, line: arg2.line, character: arg2.character });
            // "  int c = pkg_ns::pkg(b);" -> 'pkg_ns' starts at col 10, final identifier 'pkg' starts at col 18
            if (rel === "cpp/bridge.cpp" && arg2.line === 4 && arg2.character === 18) {
              return [{ targetUri: mkUri(path.join(dir, "cpp/helpers.cpp")), targetRange: mkRange(1, 2, 1, 34), targetSelectionRange: mkRange(1, 6, 1, 9) }];
            }
            return [];
          }
          return [];
        },
      },
    };

    const gOverall = await analyzeCppWorkspace(dir, ["cpp/bridge.cpp", "cpp/helpers.cpp"], {
      vscode: fakeVscode,
      fallbackDefBudget: 1,
      fallbackPerFileCap: 12,
    });

    assert.equal(defQueries.length, 1, "Budget=1 must perform exactly 1 provider definition query");
    assert.deepEqual(defQueries[0], { rel: "cpp/bridge.cpp", line: 4, character: 18 }, "Must prioritize late qualified workspace call and point at final identifier column (not pkg_ns prefix)");
    assert.equal(gOverall.cppStatus.state, "partial");
    assert.ok(gOverall.workspaceEdges.some((e) => e.source === "cpp/bridge.cpp" && e.target === "cpp/helpers.cpp" && e.kind === "call" && e.symbols.includes("pkg_ns::pkg(int x)")));
    assert.ok(gOverall.providerNotices.some((n) => n.level === "info" && n.message.includes("overall definition fallback budget (1)")));

    const entryDef = gOverall.hierarchy.definitions.find((d) => d.file === "cpp/bridge.cpp" && d.qualname.startsWith("entry("));
    assert.deepEqual(
      entryDef.steps.map((s) => `${s.label}:${s.status}`),
      [
        "ext_api_a:unresolved",
        "ext_api_b:unresolved",
        "PyObject_CallObject:dynamic",
        "pkg_ns::pkg(int x):resolved",
      ],
      "Output steps must preserve exact source order with dynamic skipped and early externals gated cleanly"
    );

    // Verify per-file cap notice fires accurately when per-file cap < overall budget
    defQueries.length = 0;
    const gPerFile = await analyzeCppWorkspace(dir, ["cpp/bridge.cpp", "cpp/helpers.cpp"], {
      vscode: fakeVscode,
      fallbackDefBudget: 10,
      fallbackPerFileCap: 1,
    });
    assert.equal(defQueries.length, 1);
    assert.ok(gPerFile.providerNotices.some((n) => n.level === "info" && n.message.includes("per-file definition fallback cap (1/file on cpp/bridge.cpp)")));
    assert.equal(gPerFile.providerNotices.some((n) => n.message.includes("overall definition fallback budget")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("v1 py fix 1: contiguous __init__.py package aliases resolve across full, scalable, and on-demand inspection while rejecting duplicates & non-packages", async () => {
  const dir = makeTempDir("cl-v1-pkg-ancestry-");
  try {
    writeFiles(dir, {
      "alpha_root/core_lib/__init__.py": "",
      "alpha_root/core_lib/sub/__init__.py": "",
      "alpha_root/core_lib/sub/ops.py": "def run_op(x):\n    return x + 1\n",
      "beta_root/loose_folder/naked.py": "def loose():\n    return 9\n",
      "dup_a/clash/__init__.py": "",
      "dup_a/clash/mod.py": "def f():\n    return 1\n",
      "dup_b/clash/__init__.py": "",
      "dup_b/clash/mod.py": "def f():\n    return 2\n",
      "runner.py": [
        "from core_lib.sub import ops",
        "import naked",
        "from clash import mod",
        "",
        "def go(v):",
        "    return ops.run_op(v) + naked.loose() + mod.f()",
      ].join("\n"),
    });

    const assertGraph = (g, label) => {
      assert.ok(
        g.workspaceEdges.some((e) => e.source === "runner.py" && e.target === "alpha_root/core_lib/sub/ops.py" && e.kind === "import"),
        `${label}: contiguous __init__.py package import must resolve`
      );
      assert.ok(
        g.workspaceEdges.some((e) => e.source === "runner.py" && e.target === "alpha_root/core_lib/sub/ops.py" && e.kind === "call"),
        `${label}: call through resolved contiguous package import must link`
      );
      assert.equal(
        g.workspaceEdges.some((e) => e.target === "beta_root/loose_folder/naked.py"),
        false,
        `${label}: non-package without __init__.py must NOT alias by basename`
      );
      assert.equal(
        g.workspaceEdges.some((e) => e.target === "dup_a/clash/mod.py" || e.target === "dup_b/clash/mod.py"),
        false,
        `${label}: duplicate sibling package root must stay conservatively unresolved`
      );
    };

    const gFull = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    assertGraph(gFull, "full");
    const runnerFull = gFull.files.find((f) => f.id === "runner.py");
    assert.equal(runnerFull.internal.inputs.find((i) => i.name === "ops").status, "resolved");
    assert.equal(runnerFull.internal.inputs.find((i) => i.name === "naked").status, "unresolved");
    assert.equal(runnerFull.internal.inputs.find((i) => i.name === "mod").status, "unresolved");

    const gScalable = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, mode: "scalable" });
    assertGraph(gScalable, "scalable");

    const detail = await inspectWorkspaceFile(dir, "runner.py", { extensionRoot: EXTENSION_ROOT });
    assert.equal(detail.internal.inputs.find((i) => i.name === "ops").status, "resolved");
    assert.equal(detail.internal.inputs.find((i) => i.name === "ops").targetFile, "alpha_root/core_lib/sub/ops.py");
    assert.equal(detail.internal.inputs.find((i) => i.name === "naked").status, "unresolved");
    assert.equal(detail.internal.inputs.find((i) => i.name === "mod").status, "unresolved");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1 py fix 2: function-local/deferred imports populate internal.inputs, deferred cycles, and helper-returned C++ bindings without scope leaks", async () => {
  const dir = makeTempDir("cl-v1-local-imp-");
  try {
    writeFiles(dir, {
      "cycle_a.py": [
        "def step_a(x):",
        "    from cycle_b import step_b",
        "    return step_b(x)",
      ].join("\n"),
      "cycle_b.py": [
        "from cycle_a import step_a",
        "",
        "def step_b(n):",
        "    return n + 1",
      ].join("\n"),
      "bridge.py": [
        "def _load_native():",
        "    import my_c_ext",
        "    return my_c_ext",
        "",
        "def invoke_via_helper(x):",
        "    mod = _load_native()",
        "    return mod.c_fn(x)",
        "",
        "def invoke_chained(x):",
        "    return _load_native().c_fn(x)",
        "",
        "def sibling_isolated():",
        "    return mod.c_fn(1)",
        "",
        "def dynamic_factory(cb):",
        "    mod2 = cb()",
        "    return mod2.c_fn(1)",
      ].join("\n"),
      "native/ext.cpp": [
        "int native_work(int x) { return x * 5; }",
        "PYBIND11_MODULE(my_c_ext, m) {",
        "  m.def(\"c_fn\", &native_work);",
        "}",
      ].join("\n"),
    });

    const { mkUri, mkRange, normRel } = createVscodeHelpers(dir);
    const SK = { Function: 11 };
    const fakeVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: () => ({ isActive: true }) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1) => {
          if (cmd === "vscode.executeDocumentSymbolProvider" && normRel(arg1) === "native/ext.cpp") {
            return [{ name: "native_work", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 39), selectionRange: mkRange(0, 4, 0, 15), children: [] }];
          }
          return [];
        },
      },
    };

    const g = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: fakeVscode });
    const cycleA = g.files.find((f) => f.id === "cycle_a.py");
    assert.ok(cycleA.internal.inputs.some((i) => i.name === "step_b" && i.targetFile === "cycle_b.py" && i.status === "resolved"), "Deferred import inside step_a must appear in internal.inputs");
    assert.ok(g.workspaceEdges.some((e) => e.source === "cycle_a.py" && e.target === "cycle_b.py"));
    assert.ok(g.workspaceEdges.some((e) => e.source === "cycle_b.py" && e.target === "cycle_a.py"));

    const bridge = g.files.find((f) => f.id === "bridge.py");
    const natInp = bridge.internal.inputs.find((i) => i.module === "my_c_ext");
    assert.ok(natInp && natInp.status === "resolved" && natInp.targetFile === "native/ext.cpp", "Local native import must resolve");

    const callEdge = g.workspaceEdges.find((e) => e.source === "bridge.py" && e.target === "native/ext.cpp" && e.kind === "call");
    assert.ok(callEdge && callEdge.symbols.some((s) => s.startsWith("c_fn -> native_work")));

    // Both helper variable and chained invoke resolve, while sibling_isolated and dynamic_factory do NOT
    const ukLines = (bridge.unknownCalls || []).map((u) => u.line);
    assert.equal(ukLines.includes(7), false, "invoke_via_helper call on line 7 should reconcile to C++");
    assert.equal(ukLines.includes(10), false, "invoke_chained call on line 10 should reconcile to C++");
    assert.equal(ukLines.includes(13), true, "sibling_isolated line 13 must not leak helper local variable");
    assert.equal(ukLines.includes(17), true, "dynamic_factory line 17 must stay unresolved/dynamic");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1 py fix 3: resource refs support parents[N], single-return helpers, constructor self.<attr> defaults vs verified calls, constant iterations, and negative rejections", async () => {
  const dir = makeTempDir("cl-v1-res-ext-");
  try {
    writeFiles(dir, {
      "web/layout.html": "<!DOCTYPE html><html><body>Layout</body></html>\n",
      "web/theme.css": "body { color: #a3e635; }\n",
      "web/opt.html": "<!DOCTYPE html><html><body>Opt</body></html>\n",
      "web/list_a.html": "<!DOCTYPE html><html><body>A</body></html>\n",
      "web/list_b.css": ".b { display: block; }\n",
      "web/decoy.html": "<!DOCTYPE html><html><body>Decoy</body></html>\n",
      "py/pkg/__init__.py": "",
      "py/pkg/app.py": [
        "from pathlib import Path",
        "",
        "def _web_dir():",
        "    return Path(__file__).resolve().parents[2] / 'web'",
        "",
        "class TemplateView:",
        "    def __init__(self, opt_path=None, bad_flag=False):",
        "        self.opt = Path(opt_path) if opt_path is not None else _web_dir() / 'opt.html'",
        "        if bad_flag:",
        "            self.ambig = _web_dir() / 'decoy.html'",
        "",
        "    def read_opt(self):",
        "        txt = self.opt.read_text()",
        "        return txt",
        "",
        "    def read_named(self, rel_name):",
        "        p = _web_dir() / rel_name",
        "        return p.read_text()",
        "",
        "def run_verified(dynamic_items):",
        "    view = TemplateView(_web_dir() / 'theme.css')",
        "    a = view.read_opt()",
        "    b = view.read_named('layout.html')",
        "    files = ('list_a.html', 'list_b.css')",
        "    loaded = []",
        "    for fname in files:",
        "        loaded.append((_web_dir() / fname).read_text())",
        "    # Negative decoys that must NEVER link:",
        "    escaped = Path(__file__).resolve().parents[3] / 'decoy.html'",
        "    dyn = [_web_dir() / x for x in dynamic_items]",
        "    return a + b + str(loaded) + str(escaped) + str(dyn)",
      ].join("\n"),
    });

    const g = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    const resEdges = g.workspaceEdges.filter((e) => e.source === "py/pkg/app.py" && e.kind === "resource");
    const targets = new Map(resEdges.map((e) => [e.target, e]));

    assert.equal(targets.has("web/layout.html"), true);
    assert.equal(targets.get("web/layout.html").isDefault, false);

    assert.equal(targets.has("web/theme.css"), true);
    assert.equal(targets.get("web/theme.css").isDefault, false);

    assert.equal(targets.has("web/list_a.html"), true);
    assert.equal(targets.get("web/list_a.html").isDefault, false);

    assert.equal(targets.has("web/list_b.css"), true);
    assert.equal(targets.get("web/list_b.css").isDefault, false);

    assert.equal(targets.has("web/opt.html"), true);
    assert.equal(targets.get("web/opt.html").isDefault, true, "Optional None fallback in __init__ must be labeled as default reference");
    assert.ok(targets.get("web/opt.html").label.startsWith("default:"));

    assert.equal(targets.has("web/decoy.html"), false, "Escaped parents[3] and conditional self.ambig must NEVER emit resource edges");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("v1 py fix 4: DictComp/SetComp/GeneratorExp constant-list resource refs + self.attr helper-returned bindings", async () => {
  const dir = makeTempDir("cl-v1-comp-selfattr-");
  try {
    writeFiles(dir, {
      "web/one.html": "<!DOCTYPE html><html><body>1</body></html>\n",
      "web/two.css": ".two { color: red; }\n",
      "web/three.html": "<!DOCTYPE html><html><body>3</body></html>\n",
      "web/decoy.html": "<!DOCTYPE html><html><body>Decoy</body></html>\n",
      "native/ext.cpp": [
        "int native_exec(int x) { return x * 2; }",
        "PYBIND11_MODULE(self_c_ext, m) { m.def(\"exec_fn\", &native_exec); }",
      ].join("\n"),
      "py/worker.py": [
        "from pathlib import Path",
        "",
        "def _web():",
        "    return Path(__file__).resolve().parents[1] / 'web'",
        "",
        "def _get_ext():",
        "    import self_c_ext",
        "    return self_c_ext",
        "",
        "class Service:",
        "    def __init__(self, flag=False):",
        "        self.ext = _get_ext()",
        "        if flag:",
        "            self.cond_ext = _get_ext()",
        "",
        "    def _read_tpl(self, name):",
        "        return (_web() / name).read_text()",
        "",
        "    def render_all(self, dyn):",
        "        items = ['one.html', 'two.css']",
        "        sizes = {x: len(self._read_tpl(x)) for x in items}",
        "        unique = {(_web() / k).read_text() for k in ('three.html',)}",
        "        gen_vals = list((_web() / k).read_text() for k in ('two.css',))",
        "        # Negative: dynamic or filtered comprehension must not guess:",
        "        skipped_dyn = {x: len(self._read_tpl(x)) for x in dyn}",
        "        skipped_if = {x: len(self._read_tpl(x)) for x in ('decoy.html',) if flag_unknown}",
        "        return sizes, unique, gen_vals, skipped_dyn, skipped_if, self.ext.exec_fn(5), self.cond_ext.exec_fn(6)",
      ].join("\n"),
    });

    const { mkUri, mkRange, normRel } = createVscodeHelpers(dir);
    const SK = { Function: 11 };
    const fakeVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: () => ({ isActive: true }) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1) => {
          if (cmd === "vscode.executeDocumentSymbolProvider" && normRel(arg1) === "native/ext.cpp") {
            return [{ name: "native_exec", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 40), selectionRange: mkRange(0, 4, 0, 15), children: [] }];
          }
          return [];
        },
      },
    };

    const g = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: fakeVscode });

    // 1. DictComp, SetComp, GeneratorExp resolve verified resource edges, rejecting decoy/dynamic/conditional
    const resEdges = g.workspaceEdges.filter((e) => e.source === "py/worker.py" && e.kind === "resource");
    const resTargets = new Set(resEdges.map((e) => e.target));
    assert.equal(resTargets.has("web/one.html"), true);
    assert.equal(resTargets.has("web/two.css"), true);
    assert.equal(resTargets.has("web/three.html"), true);
    assert.equal(resTargets.has("web/decoy.html"), false);

    // 2. self.ext = _get_ext() links self.ext.exec_fn(5) cleanly to native/ext.cpp, while conditional self.cond_ext does not
    const callEdge = g.workspaceEdges.find((e) => e.source === "py/worker.py" && e.target === "native/ext.cpp" && e.kind === "call");
    assert.ok(callEdge && callEdge.symbols.some((s) => s.startsWith("exec_fn -> native_exec")));
    const worker = g.files.find((f) => f.id === "py/worker.py");
    assert.equal((worker.unknownCalls || []).some((u) => String(u.expression).includes("self.ext.exec_fn")), false);
    assert.equal((worker.unknownCalls || []).some((u) => String(u.expression).includes("self.cond_ext.exec_fn")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test(
  "v1 UI usability (~450px narrow split): readable auto-fit >=0.78 on workspace/internal/web, explicit Fit zooms to full overview, and status-summary wraps without clipping",
  { skip: !fs.existsSync(EDGE_PATH) },
  async () => {
    const dir = makeTempDir("cl-v1-ui-narrow-");
    const edgeDir = makeTempDir("cl-v1-ui-narrow-run-");
    try {
      const files = {};
      for (let i = 0; i < 14; i += 1) {
        files[`mod_${i}.py`] = `def fn_${i}(x):\n    return x + ${i}\n`;
      }
      files["app.py"] = [
        "import mod_0, mod_1, mod_2",
        "def run():",
        "    return mod_0.fn_0(1) + mod_1.fn_1(2) + mod_2.fn_2(3)",
        "if __name__ == '__main__':",
        "    run()",
      ].join("\n");
      files["page.html"] = '<!DOCTYPE html><html><body><link rel="stylesheet" href="s.css"><div class="box">Hi</div></body></html>\n';
      files["s.css"] = ".box { color: #38bdf8; }\n";
      writeFiles(dir, files);

      const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
      const nav = new NavigationState(graph);
      const wsPayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "detailed",
        graph,
        navigation: nav.getSnapshot(),
        walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
      };

      const appFile = graph.files.find((f) => f.id === "app.py");
      nav.openFile("app.py");
      const drillAppPayload = {
        type: "navigationUpdate",
        navigation: nav.getSnapshot(),
        fileWalkthrough: buildFileWalkthrough(appFile, null, { level: "developer", graph }),
      };

      let html = buildWebviewHtml({
        cspSource: "'self'",
        layoutUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href,
        dataflowUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "dataflowTrace.js")).href,
        presentationUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "presentation.js")).href,
        scriptUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.js")).href,
        styleUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.css")).href,
        nonce: "v1narrow",
      });
      html = html.replace("</head>", `<style nonce="v1narrow">html, body, .app-shell { max-width: 450px !important; width: 450px !important; overflow-x: hidden; }</style></head>`);
      html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/i, "");
      html = html.replace("</body>", `<script nonce="v1narrow">
window.acquireVsCodeApi = () => ({ postMessage: () => {}, getState: () => ({}), setState: () => {} });
setTimeout(() => {
  const out = {};
  const parseZoom = () => parseFloat((document.getElementById("zoom-readout")?.textContent || "0").replace("%", "")) / 100;
  const clickEl = (el) => el && el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

  // 1. Mid-sized workspace auto-fit at ~450px width -> readable >= 0.78, NOT tiny 7-35%
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(wsPayload)} }));
  out.innerWidth = Math.round(document.getElementById("board-viewport").getBoundingClientRect().width);
  out.autoWsZoom = parseZoom();
  const entryChip = Array.from(document.querySelectorAll("#circuit-svg .chip-group")).find((g) => g.dataset.nodeId === "app.py");
  const vpRect = document.getElementById("board-viewport").getBoundingClientRect();
  const entryRect = entryChip ? entryChip.getBoundingClientRect() : null;
  out.entryInViewport = Boolean(entryRect && entryRect.right > vpRect.left && entryRect.left < vpRect.right && entryRect.bottom > vpRect.top && entryRect.top < vpRect.bottom);
  const stEl = document.getElementById("status-summary");
  const stRect = stEl.getBoundingClientRect();
  out.statusRightOk = stRect.right <= document.getElementById("board-viewport").getBoundingClientRect().right + 1;
  out.statusNotEllipsis = getComputedStyle(stEl).whiteSpace !== "nowrap" && stEl.scrollWidth <= stEl.clientWidth + 2;

  // 2. Explicit Fit zooms to overview (lower than readable floor for 17-file graph)
  clickEl(document.getElementById("btn-fit"));
  out.explicitFitZoom = parseZoom();

  // 3. Internal file drilldown auto-fit at ~450px -> readable >= 0.78
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(drillAppPayload)} }));
  out.autoFileZoom = parseZoom();

  const pre = document.createElement("pre");
  pre.id = "v1-narrow-out";
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 100);
</script></body>`);

      const htmlPath = path.join(edgeDir, "test.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      const dom = execFileSync(
        EDGE_PATH,
        [
          "--headless",
          "--disable-gpu",
          "--window-size=465,760",
          `--user-data-dir=${path.join(edgeDir, "prof")}`,
          "--virtual-time-budget=3000",
          "--dump-dom",
          pathToFileURL(htmlPath).href,
        ],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      );
      const res = JSON.parse(
        dom.match(/<pre id="v1-narrow-out">([\s\S]*?)<\/pre>/)[1]
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
      );

      assert.ok(res.innerWidth >= 420 && res.innerWidth <= 470, `Expected ~450px viewport, got ${res.innerWidth}`);
      assert.ok(res.autoWsZoom >= 0.78, `Workspace auto-fit zoom must stay readable (>=0.78), got ${res.autoWsZoom}`);
      assert.equal(res.entryInViewport, true, "Focused entry chip must be visible inside narrow viewport");
      assert.ok(res.explicitFitZoom < res.autoWsZoom, `Explicit Fit should show zoomed-out overview (${res.explicitFitZoom} < ${res.autoWsZoom})`);
      assert.ok(res.autoFileZoom >= 0.78, `File view auto-fit zoom must stay readable (>=0.78), got ${res.autoFileZoom}`);
      assert.equal(res.statusRightOk, true, "Status summary must not clip past right edge");
      assert.equal(res.statusNotEllipsis, true, "Status summary must wrap cleanly without ellipsis clipping");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(edgeDir, { recursive: true, force: true });
    }
  }
);
