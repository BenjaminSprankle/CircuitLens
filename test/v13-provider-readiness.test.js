const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const { analyzeWorkspace, inspectWorkspaceFile } = require("../src/analyzerRunner");
const { normalizeCppParamTypes } = require("../src/cppAnalyzer");
const { LiveDiagnosticsManager } = require("../src/liveDiagnostics");
const { NavigationState } = require("../src/navigationState");
const { ProviderRuntime } = require("../src/providerRuntime");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFiles(root, map) {
  for (const [rel, content] of Object.entries(map)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function createFiveLangMockVscode(root, opts = {}) {
  const disabled = new Set(opts.disabled || []);
  const indexing = new Set(opts.indexing || []);
  const syntaxOnly = new Set(opts.syntaxOnly || []);
  const slow = new Set(opts.slow || []);
  const configValues = opts.configValues || {};
  const isTrusted = opts.isTrusted !== false;
  const SK = { Namespace: 2, Class: 4, Method: 5, Constructor: 8, Enum: 9, Function: 11, Property: 6, Variable: 12 };
  const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
  const mkPos = (l, c) => ({ line: l, character: c });
  const mkRange = (sl, sc, el, ec) => ({ start: mkPos(sl, sc), end: mkPos(el, ec) });
  const normRel = (uri) => path.relative(root, uri.fsPath).split(path.sep).join("/");

  const extDefs = {
    "ms-python.vscode-pylance": { id: "ms-python.vscode-pylance", isActive: true, packageJSON: { main: "./dist/server.js" } },
    "ms-vscode.cpptools": { id: "ms-vscode.cpptools", isActive: true, packageJSON: { main: "./dist/main.js" } },
    "vscode.typescript-language-features": { id: "vscode.typescript-language-features", isActive: true, packageJSON: { main: "./dist/extension.js" } },
    "vscode.html-language-features": { id: "vscode.html-language-features", isActive: true, packageJSON: { main: "./dist/htmlMain.js" } },
    "vscode.css-language-features": { id: "vscode.css-language-features", isActive: true, packageJSON: { main: "./dist/cssMain.js" } },
  };
  const langToExtId = {
    python: "ms-python.vscode-pylance",
    cpp: "ms-vscode.cpptools",
    javascript: "vscode.typescript-language-features",
    html: "vscode.html-language-features",
    css: "vscode.css-language-features",
  };

  const allExts = [];
  for (const [lang, extId] of Object.entries(langToExtId)) {
    if (disabled.has(lang)) continue;
    if (syntaxOnly.has(lang)) {
      allExts.push({
        id: `syntax-only.${lang}`,
        isActive: true,
        packageJSON: { contributes: { languages: [{ id: lang }], grammars: [{ language: lang, path: "./x.tmLanguage" }] } },
      });
      continue;
    }
    allExts.push(extDefs[extId]);
  }

  const detectLangFromRel = (rel) => {
    if (rel.endsWith(".py") || rel.endsWith(".pyi")) return "python";
    if (/\.(?:cpp|cc|cxx|hpp|hh|hxx|h)$/i.test(rel)) return "cpp";
    if (/\.(?:js|mjs|cjs)$/i.test(rel)) return "javascript";
    if (/\.(?:html|htm)$/i.test(rel)) return "html";
    if (rel.endsWith(".css")) return "css";
    return "unknown";
  };

  return {
    SymbolKind: SK,
    Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    Range: class { constructor(s, e) { this.start = s; this.end = e; } },
    Uri: { file: mkUri },
    workspace: {
      isTrusted,
      textDocuments: opts.textDocuments || [],
      getConfiguration: (section) => ({
        get: (key, fb) => {
          const full = `${section}.${key}`;
          return Object.prototype.hasOwnProperty.call(configValues, full) ? configValues[full] : fb;
        },
      }),
    },
    extensions: {
      all: allExts,
      getExtension: (id) => allExts.find((e) => e.id === id) || undefined,
    },
    languages: {
      getDiagnostics: () => opts.rawDiagnostics || [],
    },
    commands: {
      async executeCommand(cmd, arg1, arg2) {
        const rel = arg1?.fsPath ? normRel(arg1) : "";
        const lang = detectLangFromRel(rel);
        if (slow.has(lang)) {
          await new Promise((r) => setTimeout(r, opts.slowDelayMs || 150));
        }
        if (disabled.has(lang) || syntaxOnly.has(lang)) return undefined;
        if (indexing.has(lang)) return [];
        if (typeof opts.onCommand === "function") {
          const custom = await opts.onCommand(cmd, rel, arg1, arg2, { mkUri, mkRange, SK });
          if (custom !== undefined) return custom;
        }
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          if (opts.emptyValid?.has(lang)) return [];
          return [{ name: `sym_${lang}`, kind: SK.Function, range: mkRange(0, 0, 1, 1), selectionRange: mkRange(0, 0, 0, 5), children: [] }];
        }
        return [];
      },
    },
  };
}

test("v1.3 shared provider readiness: disables missing/config-disabled/syntax-only languages across graph, links, diagnostics, debugging, and inspect", async () => {
  const dir = makeTempDir("cl-v13-gating-");
  try {
    writeFiles(dir, {
      "py/app.py": "from pathlib import Path\ndef run():\n    p = Path(__file__).parent.parent / 'web' / 'index.html'\n    return str(p)\n",
      "native/core.hpp": "#pragma once\nint calc(int x);\n",
      "native/core.cpp": '#include "core.hpp"\nint calc(int x) { return x + 1; }\n',
      "web/app.js": "export function boot() { return 42; }\nboot();\n",
      "web/index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="app.css"><script src="app.js"></script></head><body><div class="box">hi</div></body></html>\n',
      "web/app.css": ".box { color: teal; }\n",
    });

    // Disable python via config ("None") and cpp via missing provider; javascript via syntax-only extension!
    const fakeVscode = createFiveLangMockVscode(dir, {
      disabled: ["cpp"],
      syntaxOnly: ["javascript"],
      configValues: { "python.languageServer": "None" },
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: fakeVscode,
      enforceProviderReadiness: true,
      providerWaitMs: 0,
    });

    assert.deepEqual(graph.languages, ["html", "css"]);
    assert.deepEqual(graph.files.map((f) => f.id).sort(), ["web/app.css", "web/index.html"]);
    assert.equal(graph.disabledLanguages.length, 3);
    assert.equal(graph.disabledLanguages.find((d) => d.language === "python").state, "config-disabled");
    assert.equal(graph.disabledLanguages.find((d) => d.language === "cpp").state, "missing");
    assert.equal(graph.disabledLanguages.find((d) => d.language === "javascript").syntaxOnlyDetected, true);

    // No links to/from disabled languages (no py->html resource, no html->js script_ref, no cpp include)
    assert.equal(graph.workspaceEdges.some((e) => e.source.endsWith(".py") || e.target.endsWith(".js") || e.source.endsWith(".cpp")), false);
    assert.ok(graph.workspaceEdges.some((e) => e.kind === "stylesheet" && e.source === "web/index.html" && e.target === "web/app.css"));

    // inspectWorkspaceFile refuses disabled languages cleanly
    const refused = await inspectWorkspaceFile(dir, "py/app.py", {
      disabledLanguages: graph.disabledLanguages.map((d) => d.language),
    });
    assert.match(refused.error, /disabled/i);

    // LiveDiagnosticsManager excludes disabled languages from diagnostics & DAP debugging while retaining enabled languages
    const nav = new NavigationState(graph);
    const patches = [];
    const mgr = new LiveDiagnosticsManager({
      vscode: {
        languages: {
          getDiagnostics: () => [
            [{ scheme: "file", fsPath: path.join(dir, "py/app.py") }, [{ severity: 0, message: "py err", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } } }]],
            [{ scheme: "file", fsPath: path.join(dir, "web/app.css") }, [{ severity: 0, message: "css err", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } } }]],
          ],
        },
      },
      coalesceMs: 0,
      onPatch: (p) => patches.push(p),
    });
    const initDiag = mgr.attachGraph(graph, nav, 1);
    assert.deepEqual(initDiag.diagnostics.map((d) => d.file), ["web/app.css"]);

    // Disabled debugpy & cppdbg sessions produce empty/ignored tracker; JS also disabled
    const pyTracker = mgr.createTrackerForSession({ id: "dbg-py", type: "debugpy" });
    assert.equal(typeof pyTracker.onDidSendMessage, "undefined");
    const jsTracker = mgr.createTrackerForSession({ id: "dbg-js", type: "pwa-node" });
    assert.equal(typeof jsTracker.onDidSendMessage, "undefined");
    mgr.setPanelInactive();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.3 distinguishes empty valid results vs indexing vs timeout, and invalidates stale URI cache", async () => {
  const dir = makeTempDir("cl-v13-empty-cache-");
  try {
    writeFiles(dir, {
      "empty_valid.py": "# just a comment\n",
      "structural.cpp": "int run_task(int x) { return x; }\n",
      "slow.js": "export function slowFn() { return 1; }\n",
    });

    const vscodeEmptyValid = createFiveLangMockVscode(dir, {
      emptyValid: new Set(["python"]),
      indexing: new Set(["cpp"]),
      slow: new Set(["javascript"]),
      slowDelayMs: 120,
    });

    const runtime = new ProviderRuntime({ vscode: vscodeEmptyValid, callTimeoutMs: 40 });
    const pyReadiness = await runtime.evaluateLanguageReadiness("python", ["empty_valid.py"], dir, { providerWaitMs: 0 });
    assert.equal(pyReadiness.ready, true);
    assert.equal(pyReadiness.emptyValid, true);

    const cppReadiness = await runtime.evaluateLanguageReadiness("cpp", ["structural.cpp"], dir, { providerWaitMs: 0 });
    assert.equal(cppReadiness.ready, false);
    assert.equal(cppReadiness.state, "indexing");
    assert.equal(cppReadiness.shouldAutoRetry, true);

    const jsReadiness = await runtime.evaluateLanguageReadiness("javascript", ["slow.js"], dir, { providerWaitMs: 0, callTimeoutMs: 40 });
    assert.equal(jsReadiness.ready, false);
    assert.equal(jsReadiness.state, "indexing");
    assert.ok(runtime.stats.timeouts >= 1);

    // Bounded cache hit + invalidation on URI edit
    let calls = 0;
    const cacheVscode = createFiveLangMockVscode(dir, {
      onCommand: async (cmd, rel) => {
        if (cmd === "vscode.executeDocumentSymbolProvider" && rel === "empty_valid.py") {
          calls += 1;
          return [{ name: `fn_${calls}`, kind: 11, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }];
        }
        return undefined;
      },
    });
    const rt2 = new ProviderRuntime({ vscode: cacheVscode });
    const absPy = path.join(dir, "empty_valid.py");
    const r1 = await rt2.getDocumentSymbols(absPy);
    const r2 = await rt2.getDocumentSymbols(absPy);
    assert.equal(r1.fromCache, false);
    assert.equal(r2.fromCache, true);
    assert.equal(calls, 1);

    rt2.invalidateUri(absPy);
    const r3 = await rt2.getDocumentSymbols(absPy);
    assert.equal(r3.fromCache, false);
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.3 Python Pylance definitions for imports/methods + .pyi stub declarations", async () => {
  const dir = makeTempDir("cl-v13-py-pyi-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/service.py": [
        "class Engine:",
        "    def compute(self, n):",
        "        return n * 2",
        "def stubbed_impl(v):",
        "    return v + 10",
      ].join("\n"),
      "pkg/service.pyi": [
        "class Engine:",
        "    def compute(self, n: int) -> int: ...",
        "def stubbed_impl(v: int) -> int: ...",
        "def stub_only_api(x: int) -> int: ...",
      ].join("\n"),
      "app.py": [
        "from pkg import service",
        "def run(eng):",
        "    a = eng.compute(5)",
        "    b = service.stubbed_impl(a)",
        "    c = service.stub_only_api(b)",
        "    return c",
      ].join("\n"),
    });

    const mkUri = (rel) => ({ scheme: "file", fsPath: path.join(dir, rel) });
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const fakeVscode = createFiveLangMockVscode(dir, {
      onCommand: async (cmd, rel, _arg1, pos) => {
        if (cmd === "vscode.executeDefinitionProvider" && rel === "app.py") {
          const line1 = pos.line + 1;
          if (line1 === 3) {
            return [{ targetUri: mkUri("pkg/service.py"), targetRange: mkRange(1, 4, 2, 20), targetSelectionRange: mkRange(1, 8, 1, 15) }];
          }
          if (line1 === 5) {
            return [{ targetUri: mkUri("pkg/service.pyi"), targetRange: mkRange(3, 0, 3, 35), targetSelectionRange: mkRange(3, 4, 3, 17) }];
          }
        }
        return undefined;
      },
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: fakeVscode,
      enforceProviderReadiness: true,
      activeFileRel: "app.py",
      providerWaitMs: 0,
    });

    assert.deepEqual(graph.languages, ["python"]);
    const appFile = graph.files.find((f) => f.id === "app.py");
    assert.ok(appFile);
    // eng.compute(5) upgraded from unknown to resolved -> pkg/service.py::Engine.compute
    assert.equal(appFile.unknownCalls.some((u) => u.expression.includes("eng.compute")), false);
    // service.stub_only_api(b) classified honestly as external .pyi stub declaration (not unresolved, not fake .py body)
    assert.equal(appFile.unknownCalls.some((u) => u.expression.includes("stub_only_api")), false);
    assert.ok(graph.workspaceEdges.some((e) => e.kind === "call" && e.source === "app.py" && e.target === "pkg/service.py"));

    const runDef = graph.hierarchy.definitions.find((d) => d.file === "app.py" && d.name === "run");
    const computeStep = runDef.steps.find((s) => s.line === 3);
    assert.equal(computeStep.status, "resolved");
    assert.equal(computeStep.targetFile, "pkg/service.py");
    const stubStep = runDef.steps.find((s) => s.line === 5);
    assert.equal(stubStep.status, "external");
    assert.equal(stubStep.stubDeclaration.file, "pkg/service.pyi");
    assert.equal(stubStep.stubDeclaration.isStub, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.3 C++ overload type normalization matches param-named decls to type-only CallHierarchy items", () => {
  assert.equal(normalizeCppParamTypes("(int value)"), "(int)");
  assert.equal(normalizeCppParamTypes("(const std::vector<double> &items)"), "(const std::vector<double>&)");
  assert.equal(normalizeCppParamTypes("(double x, int count) const noexcept"), "(double,int) const noexcept");
  assert.notEqual(normalizeCppParamTypes("(int x)"), normalizeCppParamTypes("(double x)"));
});

test("v1.3 JS prioritized enrichment resolves active-file callbacks & 1-hop aliases within bounded budget", async () => {
  const dir = makeTempDir("cl-v13-js-prio-");
  try {
    writeFiles(dir, {
      "target.mjs": [
        "export function realWorker(x) {",
        "  return x + 1;",
        "}",
      ].join("\n"),
      "z_active.js": [
        'import * as tgt from "./target.mjs";',
        "const aliased = tgt.realWorker;",
        "export function run(cb) {",
        "  const a = aliased(10);",
        "  return cb(a);",
        "}",
      ].join("\n"),
    });

    const mkUri = (rel) => ({ scheme: "file", fsPath: path.join(dir, rel) });
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const fakeVscode = createFiveLangMockVscode(dir, {
      onCommand: async (cmd, rel, _arg1, pos) => {
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          if (rel === "target.mjs") return [{ name: "realWorker", kind: 11, range: mkRange(0, 0, 2, 1), selectionRange: mkRange(0, 16, 0, 26), children: [] }];
          if (rel === "z_active.js") return [{ name: "run", kind: 11, range: mkRange(2, 0, 5, 1), selectionRange: mkRange(2, 16, 2, 19), children: [] }];
        }
        if (cmd === "vscode.executeDefinitionProvider" && rel === "z_active.js") {
          if (pos.line === 3) {
            // Points to alias declaration line `const aliased = tgt.realWorker;` (line 2 -> line0 = 1)
            return [{ targetUri: mkUri("z_active.js"), targetRange: mkRange(1, 0, 1, 31), targetSelectionRange: mkRange(1, 6, 1, 13) }];
          }
          if (pos.line === 1) {
            // 1-hop RHS follow-up resolves `tgt.realWorker` -> target.mjs:L1
            return [{ targetUri: mkUri("target.mjs"), targetRange: mkRange(0, 0, 2, 1), targetSelectionRange: mkRange(0, 16, 0, 26) }];
          }
        }
        if (cmd === "vscode.executeTypeDefinitionProvider" && rel === "z_active.js" && pos.line === 4) {
          return [{ targetUri: mkUri("target.mjs"), targetRange: mkRange(0, 0, 2, 1), targetSelectionRange: mkRange(0, 16, 0, 26) }];
        }
        return [];
      },
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: fakeVscode,
      enforceProviderReadiness: true,
      activeFileRel: "z_active.js",
      definitionBudget: 4,
      providerWaitMs: 0,
    });

    assert.equal(graph.jsStatus.providerAliasUpgrades >= 1 || graph.jsStatus.providerDefUpgrades >= 2, true);
    assert.equal(graph.jsStatus.providerCallbackUpgrades >= 1, true);
    const activeJs = graph.files.find((f) => f.id === "z_active.js");
    assert.equal(activeJs.unknownCalls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.3 HTML/CSS use VS Code symbols/links and track local resource + selector coverage safely", async () => {
  const dir = makeTempDir("cl-v13-web-cov-");
  try {
    writeFiles(dir, {
      "assets/logo.png": "PNG",
      "assets/font.woff2": "WOFF2",
      "index.html": [
        "<!DOCTYPE html><html><head>",
        '<link rel="stylesheet" href="style.css">',
        '</head><body><img src="assets/logo.png"><img src="assets/missing.png"><div class="card"></div></body></html>',
      ].join("\n"),
      "style.css": [
        '.card { background-image: url("assets/font.woff2"); }',
        ".unused { color: red; }",
      ].join("\n"),
    });

    const mkUri = (rel) => ({ scheme: "file", fsPath: path.join(dir, rel) });
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const fakeVscode = createFiveLangMockVscode(dir, {
      onCommand: async (cmd, rel) => {
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          return [{ name: rel, kind: 11, range: mkRange(0, 0, 1, 1), selectionRange: mkRange(0, 0, 0, 1), children: [] }];
        }
        if (cmd === "vscode.executeLinkProvider" || cmd === "vscode.executeDocumentLinkProvider") {
          if (rel === "index.html") {
            return [
              { range: mkRange(1, 28, 1, 37), target: mkUri("style.css") },
              { range: mkRange(2, 23, 2, 38), target: mkUri("assets/logo.png") },
            ];
          }
          if (rel === "style.css") {
            return [{ range: mkRange(0, 31, 0, 47), target: mkUri("assets/font.woff2") }];
          }
        }
        return [];
      },
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: fakeVscode,
      enforceProviderReadiness: true,
      providerWaitMs: 0,
    });

    const htmlFile = graph.files.find((f) => f.id === "index.html");
    const cssFile = graph.files.find((f) => f.id === "style.css");
    assert.equal(htmlFile.webMeta.providerLinksCount, 2);
    assert.equal(htmlFile.webMeta.resourceCoverage.resolvedLocal, 2);
    assert.equal(htmlFile.webMeta.resourceCoverage.missingLocal, 1);
    assert.equal(cssFile.webMeta.providerLinksCount, 1);
    assert.equal(cssFile.webMeta.selectorCoverage.totalRules, 2);
    assert.equal(cssFile.webMeta.selectorCoverage.matchedRules, 1);
    assert.equal(cssFile.webMeta.selectorCoverage.unmatchedRules, 1);
    assert.equal(cssFile.webMeta.selectorCoverage.coverageRatio, 0.5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.3 extension.js host: active-file exclusion, auto-recovery on config/extension change, and bounded indexing retry (no loops)", async () => {
  const entry = require.resolve("../extension");
  const load = createRequire(entry);
  const commands = {};
  const extChangeListeners = [];
  const cfgChangeListeners = [];
  const trustListeners = [];
  const infoMsgs = [];
  const messages = [];
  let scanMode = "indexing";
  let scanCount = 0;

  const panel = {
    webview: {
      asWebviewUri: (u) => u,
      cspSource: "vscode-webview://test",
      postMessage: (m) => messages.push(m),
      onDidReceiveMessage: (fn) => { panel.receive = fn; },
    },
    reveal() {},
    onDidDispose: (fn) => { panel.dispose = fn; },
  };
  const root = makeTempDir("cl-v13-ext-");
  try {
    writeFiles(root, { "main.py": "def ok(): return 1\n", "app.js": "export function jsOk() { return 2; }\n" });
    const vscode = {
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Range: class { constructor(s, e) { this.start = s; this.end = e; } },
      Selection: class { constructor(a, b) { this.anchor = a; this.active = b; } },
      TextEditorRevealType: { InCenter: 2 },
      Uri: { file: (p) => ({ scheme: "file", fsPath: p, path: p.replace(/\\/g, "/") }) },
      ViewColumn: { One: 1, Beside: 2 },
      StatusBarAlignment: { Right: 2 },
      commands: { registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; } },
      extensions: {
        onDidChange: (fn) => { extChangeListeners.push(fn); return { dispose() {} }; },
      },
      workspace: {
        isTrusted: true,
        getConfiguration: () => ({ get: (_, fb) => fb }),
        onDidChangeConfiguration: (fn) => { cfgChangeListeners.push(fn); return { dispose() {} }; },
        onDidGrantWorkspaceTrust: (fn) => { trustListeners.push(fn); return { dispose() {} }; },
        onDidDeleteFiles: () => ({ dispose() {} }),
      },
      languages: {
        getDiagnostics: () => [],
        onDidChangeDiagnostics: () => ({ dispose() {} }),
      },
      debug: {
        registerDebugAdapterTrackerFactory: () => ({ dispose() {} }),
        onDidTerminateDebugSession: () => ({ dispose() {} }),
      },
      window: {
        activeTextEditor: { document: { languageId: "python", uri: { scheme: "file", fsPath: path.join(root, "main.py") } } },
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        createWebviewPanel: () => panel,
        showInformationMessage: (m) => infoMsgs.push(m),
        showWarningMessage() {},
        showErrorMessage() {},
      },
    };

    const analyzerMock = {
      analyzeWorkspace: async () => {
        scanCount += 1;
        if (scanMode === "indexing") {
          return {
            workspaceRoot: root,
            languages: ["javascript"],
            disabledLanguages: [{ language: "python", label: "Python", state: "indexing", shouldAutoRetry: true, canRetry: true, message: "Python indexing" }],
            providerNotices: [{ level: "warning", language: "python", state: "indexing", canRetry: true, message: "Python indexing" }],
            files: [{ id: "app.js", path: "app.js", name: "app.js", language: "javascript", lineCount: 1, callables: [], internal: { inputs: [], components: [], outputs: [], edges: [] } }],
            workspaceEdges: [],
            summary: { fileCount: 1, workspaceEdgeCount: 0, parseErrors: 0 },
          };
        }
        return {
          workspaceRoot: root,
          languages: ["python", "javascript"],
          disabledLanguages: [],
          providerNotices: [],
          files: [
            { id: "main.py", path: "main.py", name: "main.py", language: "python", lineCount: 1, callables: [], internal: { inputs: [], components: [], outputs: [], edges: [] } },
            { id: "app.js", path: "app.js", name: "app.js", language: "javascript", lineCount: 1, callables: [], internal: { inputs: [], components: [], outputs: [], edges: [] } },
          ],
          workspaceEdges: [],
          summary: { fileCount: 2, workspaceEdgeCount: 0, parseErrors: 0 },
        };
      },
      inspectWorkspaceFile: async () => ({}),
    };

    const mod = { exports: {} };
    vm.runInNewContext(fs.readFileSync(entry, "utf8"), {
      module: mod,
      setTimeout,
      clearTimeout,
      Set, Map, Array, Object, String, Number, Boolean, Math, JSON, Promise, Error,
      require: (id) => (id === "vscode" ? vscode : id === "./src/analyzerRunner" ? analyzerMock : load(id)),
    });
    mod.exports.activate({ extensionPath: path.dirname(entry), subscriptions: [] });

    commands["circuitlens.openActiveFileCircuit"]();
    await panel.receive({ type: "ready" });
    // Python was disabled, so active file main.py is excluded (stays on workspace map showing JS!)
    const g1 = messages.filter((m) => m.type === "graphData").at(-1);
    assert.deepEqual(g1.graph.languages, ["javascript"]);
    assert.equal(g1.navigation.view, "workspace");

    // Calling openActiveFileCircuit while Python is known disabled displays info message & excludes main.py
    commands["circuitlens.openActiveFileCircuit"]();
    assert.ok(infoMsgs.some((m) => /Python is disabled/i.test(m)));

    // Config change triggers automatic recovery
    scanMode = "ready";
    for (const fn of cfgChangeListeners) fn({ affectsConfiguration: (sec) => sec === "python" });
    await new Promise((r) => setTimeout(r, 600));
    const g2 = messages.filter((m) => m.type === "graphData").at(-1);
    assert.deepEqual(g2.graph.languages, ["python", "javascript"]);
    const countAfterRecover = scanCount;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(scanCount, countAfterRecover, "No rescan loop once recovered");

    // Walkthrough handles all-disabled graph cleanly
    const disabledWt = buildWalkthrough({
      files: [],
      workspaceEdges: [],
      disabledLanguages: [{ language: "python", label: "Python", message: "Missing Pylance" }],
    });
    assert.equal(disabledWt.length, 1);
    assert.equal(disabledWt[0].badge, "PROVIDERS UNAVAILABLE");

    panel.dispose();
    mod.exports.deactivate();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "v1.3 real headless Edge UI: all-disabled empty state, partial disabled notice + Retry, and HTML/CSS coverage inspector",
  { skip: !fs.existsSync(EDGE_PATH) ? "Microsoft Edge not installed" : false },
  async () => {
    const dir = makeTempDir("cl-v13-edge-");
    const edgeDir = makeTempDir("cl-v13-edge-prof-");
    try {
      writeFiles(dir, {
        "assets/logo.png": "PNG",
        "index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="app.css"></head><body><img src="assets/logo.png"><div class="card">Hi</div></body></html>\n',
        "app.css": ".card { color: teal; }\n.unused { color: red; }\n",
      });
      const graphAllDisabled = await analyzeWorkspace(dir, {
        extensionRoot: EXTENSION_ROOT,
        vscode: createFiveLangMockVscode(dir, { disabled: ["html", "css"] }),
        enforceProviderReadiness: true,
        providerWaitMs: 0,
      });
      const graphWebReady = await analyzeWorkspace(dir, {
        extensionRoot: EXTENSION_ROOT,
        vscode: createFiveLangMockVscode(dir),
        enforceProviderReadiness: true,
        providerWaitMs: 0,
      });

      const nonce = "v13edgenonce";
      const mediaUri = (name) => pathToFileURL(path.join(EXTENSION_ROOT, "media", name)).href;
      let html = buildWebviewHtml({
        cspSource: "file:",
        styleUri: mediaUri("circuit.css"),
        layoutUri: mediaUri("layout.js"),
        traceUri: mediaUri("dataflowTrace.js"),
        presentationUri: mediaUri("presentation.js"),
        scriptUri: mediaUri("circuit.js"),
        nonce,
      });
      html = html.replace(
        `<script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`,
        `<script nonce="${nonce}">window.__posted=[]; window.acquireVsCodeApi=()=>({postMessage:m=>window.__posted.push(m),getState:()=>null,setState:()=>{}});</script>
         <script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`
      );

      const pDisabled = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph: graphAllDisabled,
        navigation: new NavigationState(graphAllDisabled).getSnapshot(),
        walkthrough: buildWalkthrough(graphAllDisabled, { mode: "quick", level: "developer" }),
      };
      const pReady = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph: graphWebReady,
        navigation: new NavigationState(graphWebReady).getSnapshot(),
        walkthrough: buildWalkthrough(graphWebReady, { mode: "quick", level: "developer" }),
      };

      html = html.replace("</body>", `<script nonce="${nonce}">
window.addEventListener("load", () => setTimeout(() => {
  const out = {};
  window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(pDisabled)} }));
  out.emptyText = document.getElementById("empty-state")?.textContent || "";
  out.noticeWarn = document.getElementById("provider-notice")?.classList.contains("level-warning");
  out.hasRetry = Boolean(document.getElementById("btn-provider-retry"));
  document.getElementById("btn-provider-retry")?.click();
  out.retryPosted = window.__posted.some((m) => m.type === "refresh");

  window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(pReady)} }));
  const cssChip = Array.from(document.querySelectorAll("#circuit-svg .chip-group")).find((g) => g.textContent.includes("app.css"));
  cssChip?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  out.inspectorHtml = document.getElementById("inspector-body")?.textContent || "";

  const pre = document.createElement("pre");
  pre.id = "v13-edge-out";
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 100));
</script></body>`);

      const htmlPath = path.join(edgeDir, "test.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      const dom = execFileSync(
        EDGE_PATH,
        ["--headless", "--disable-gpu", `--user-data-dir=${path.join(edgeDir, "prof")}`, "--virtual-time-budget=2500", "--dump-dom", pathToFileURL(htmlPath).href],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      );
      const res = JSON.parse(dom.match(/<pre id="v13-edge-out">([\s\S]*?)<\/pre>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
      assert.match(res.emptyText, /Languages disabled/i);
      assert.equal(res.noticeWarn, true);
      assert.equal(res.hasRetry, true);
      assert.equal(res.retryPosted, true);
      assert.match(res.inspectorHtml, /Selector coverage: 1\/2 rules matched/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(edgeDir, { recursive: true, force: true });
    }
  }
);
