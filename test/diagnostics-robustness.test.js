const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const vm = require("node:vm");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { NavigationState } = require("../src/navigationState");
const { LiveDiagnosticsManager, normalizeVsCodeDiagnostics, resolveEnclosingOrigin, resolveMappedFileId } = require("../src/liveDiagnostics");

const EXTENSION_ROOT = path.resolve(__dirname, "..");

function createExtensionHostHarness(options = {}) {
  const entry = require.resolve("../extension");
  const load = createRequire(entry);
  const commands = {};
  const scans = [];
  const messages = [];
  const openDocCalls = [];
  const showDocCalls = [];
  const diagListeners = [];
  const deleteListeners = [];
  const terminateDebugListeners = [];
  const trackerFactories = {};
  const diagEntries = new Map();
  const root = options.root;

  const panel = {
    visible: true,
    viewColumn: 2,
    webview: {
      asWebviewUri: (file) => file,
      cspSource: "vscode-webview://test",
      postMessage: (message) => messages.push(message),
      onDidReceiveMessage: (handler) => { panel.receive = handler; },
    },
    reveal() {},
    onDidDispose: (handler) => { panel.dispose = handler; },
  };

  function makeUri(fsPath, scheme = "file") {
    return { scheme, fsPath, path: fsPath.replace(/\\/g, "/") };
  }

  class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  }
  class Range {
    constructor(start, end) {
      this.start = start;
      this.end = end;
    }
  }
  class Selection {
    constructor(anchor, active) {
      this.anchor = anchor;
      this.active = active;
    }
  }

  const docLinesByPath = options.docLinesByPath || new Map();

  const vscode = {
    Position,
    Range,
    Selection,
    TextEditorRevealType: { InCenter: 2 },
    commands: { registerCommand: (id, handler) => { commands[id] = handler; return { dispose() {} }; } },
    workspace: {
      workspaceFolders: [{ uri: makeUri(root) }],
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
      onDidDeleteFiles: (fn) => { deleteListeners.push(fn); return { dispose() {} }; },
      openTextDocument: async (uri) => {
        openDocCalls.push(uri);
        const lines = docLinesByPath.get(uri.fsPath) || options.docLines || ["line 1"];
        return {
          uri,
          lineCount: lines.length,
          lineAt: (idx) => ({ text: lines[idx] || "" }),
        };
      },
    },
    languages: {
      getDiagnostics: (uri) => {
        if (uri !== undefined) {
          const key = uri.fsPath || uri.path || String(uri);
          for (const [storedUri, list] of diagEntries.entries()) {
            const sk = storedUri.fsPath || storedUri.path || String(storedUri);
            if (sk.toLowerCase() === key.toLowerCase()) return list;
          }
          return [];
        }
        return Array.from(diagEntries.entries());
      },
      onDidChangeDiagnostics: (fn) => { diagListeners.push(fn); return { dispose() {} }; },
    },
    debug: {
      registerDebugAdapterTrackerFactory: (type, factory) => {
        trackerFactories[type] = factory;
        return { dispose() {} };
      },
      onDidTerminateDebugSession: (fn) => { terminateDebugListeners.push(fn); return { dispose() {} }; },
    },
    Uri: { file: (file) => makeUri(file) },
    ViewColumn: { One: 1, Beside: 2 },
    StatusBarAlignment: { Right: 2 },
    window: {
      activeTextEditor: undefined,
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      createWebviewPanel: () => panel,
      showTextDocument: async (doc) => {
        const editor = {
          document: doc,
          selection: null,
          revealedRange: null,
          revealRange(range) { this.revealedRange = range; },
        };
        showDocCalls.push(editor);
        return editor;
      },
      showWarningMessage() {},
      showErrorMessage() {},
    },
  };

  const analyzer = {
    analyzeWorkspace: (workspaceRoot) => new Promise((resolve) => {
      scans.push(() => resolve({
        workspaceRoot,
        files: JSON.parse(JSON.stringify(options.files || [])),
        workspaceEdges: [],
        summary: { fileCount: (options.files || []).length, workspaceEdgeCount: 0, parseErrors: 0 },
      }));
    }),
  };

  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(entry, "utf8"), {
    module: mod,
    setTimeout,
    clearTimeout,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Promise,
    Error,
    require: (id) => (id === "vscode" ? vscode : id === "./src/analyzerRunner" ? analyzer : load(id)),
  });
  mod.exports.activate({ extensionPath: path.dirname(entry), subscriptions: [] });

  return {
    commands,
    scans,
    panel,
    messages,
    diagEntries,
    showDocCalls,
    trackerFactories,
    makeUri,
    emitDiagChange: (uris) => diagListeners.forEach((fn) => fn({ uris })),
    emitFilesDeleted: (files) => deleteListeners.forEach((fn) => fn({ files })),
    emitTerminateDebugSession: (session) => terminateDebugListeners.forEach((fn) => fn(session)),
    deactivate: mod.exports.deactivate,
  };
}

test("robustness: live add/update/clear, same-line distinct vs exact duplicate, mixed severity, and sibling prefix out-of-tree rejection", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-rob-1-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "app.py"),
      [
        "def process(val):",
        "    out = unknown_a(val) + unknown_b(val)",
        "    return out",
      ].join("\n"),
      "utf8"
    );

    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
    const nav = new NavigationState(graph);
    const appFile = nav.fileIndex.get("app.py");
    assert.ok(appFile);

    // Sibling prefix path trap: tmpDir + "-sibling" must NOT match tmpDir
    const siblingPath = `${tmpDir}-sibling${path.sep}app.py`;
    assert.equal(resolveMappedFileId(tmpDir, nav.fileIndex, new Map([["app.py", "app.py"]]), siblingPath), null);

    // Same line AND same column from two different sources/severities -> BOTH preserved
    // Exact duplicate from same source/code/message/line/col -> deduplicated
    const sameLineColMixed = normalizeVsCodeDiagnostics(appFile, [
      {
        severity: 0,
        source: "Pylance",
        code: "reportUndefinedVariable",
        message: '"unknown_a" is not defined',
        range: { start: { line: 1, character: 10 }, end: { line: 1, character: 19 } },
      },
      {
        severity: 1,
        source: "Ruff",
        code: "F821",
        message: "Undefined name `unknown_a`",
        range: { start: { line: 1, character: 10 }, end: { line: 1, character: 19 } },
      },
      {
        severity: 0,
        source: "Pylance",
        code: "reportUndefinedVariable",
        message: '"unknown_a" is not defined',
        range: { start: { line: 1, character: 10 }, end: { line: 1, character: 19 } },
      },
    ]);
    assert.equal(sameLineColMixed.length, 2);
    assert.equal(sameLineColMixed[0].severity, "error");
    assert.equal(sameLineColMixed[1].severity, "warning");

    const diagStore = new Map();
    const patches = [];
    const appUri = { scheme: "file", fsPath: path.join(tmpDir, "app.py") };
    const manager = new LiveDiagnosticsManager({
      coalesceMs: 10,
      vscode: {
        languages: {
          getDiagnostics: (uri) => (uri ? diagStore.get(uri.fsPath) || [] : Array.from(diagStore.entries()).map(([p, list]) => [{ scheme: "file", fsPath: p }, list])),
        },
      },
      onPatch: (p) => patches.push(p),
    });

    const snap = manager.attachGraph(graph, nav, 1);
    assert.equal(snap.diagnostics.length, 0);

    // Add error + warning
    diagStore.set(appUri.fsPath, [
      { severity: 0, source: "Pylance", code: "E1", message: "err 1", range: { start: { line: 1, character: 4 }, end: { line: 1, character: 7 } } },
      { severity: 1, source: "Ruff", code: "W1", message: "warn 1", range: { start: { line: 2, character: 4 }, end: { line: 2, character: 10 } } },
    ]);
    manager.handleDiagnosticsChange({ uris: [appUri] });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(patches.at(-1).diagnosticsMeta.errorCount, 1);
    assert.equal(patches.at(-1).diagnosticsMeta.warningCount, 1);
    assert.deepEqual(patches.at(-1).diagnosticsMeta.editorSources, ["Pylance", "Ruff"]);

    // Update error to warning and change column
    diagStore.set(appUri.fsPath, [
      { severity: 1, source: "Pylance", code: "W2", message: "updated warn", range: { start: { line: 1, character: 10 }, end: { line: 1, character: 19 } } },
    ]);
    manager.handleDiagnosticsChange({ uris: [appUri] });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(patches.at(-1).diagnosticsMeta.errorCount, 0);
    assert.equal(patches.at(-1).diagnosticsMeta.warningCount, 1);
    assert.equal(patches.at(-1).changedFiles["app.py"][0].column, 11);

    // Stale scanId flush returns null and emits nothing
    const patchCountBeforeStale = patches.length;
    assert.equal(manager.flushPending(999), null);
    assert.equal(patches.length, patchCountBeforeStale);

    // Clear all
    diagStore.set(appUri.fsPath, []);
    manager.handleDiagnosticsChange({ uris: [appUri] });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(patches.at(-1).changedFiles["app.py"], []);
    assert.equal(patches.at(-1).diagnosticsMeta.totalCount, 0);

    manager.setPanelInactive();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("robustness: unsaved range drift past static lineCount and outside scanned callable bounds", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cl-diagnostic-drift-"));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const mainPath = path.join(root, "main.py");
  fs.writeFileSync(mainPath, "pass\n");
  // Unsaved buffer has 40 lines while static AST scan only saw 10 lines
  const unsavedLines = Array.from({ length: 40 }, (_, i) => (i === 34 ? "    bad_call(123)" : `line_${i + 1} = ${i}`));

  const host = createExtensionHostHarness({
    root,
    docLinesByPath: new Map([[mainPath, unsavedLines]]),
    files: [
      {
        id: "main.py",
        path: "main.py",
        name: "main.py",
        lineCount: 10,
        callables: [
          { id: "fn:main.py:alpha", kind: "function", name: "alpha", qualname: "alpha", line: 1, endLine: 6 },
        ],
        internal: {
          inputs: [],
          components: [
            { id: "fn:main.py:alpha", kind: "function", name: "alpha", line: 1, endLine: 6 },
          ],
          outputs: [],
          edges: [],
        },
      },
    ],
  });

  const mainUri = host.makeUri(mainPath);
  host.commands["circuitlens.openWorkspaceMap"]();
  const ready = host.panel.receive({ type: "ready" });
  host.scans.shift()();
  await ready;

  // Diagnostic arrives at unsaved line 35, column 5 (far beyond static lineCount=10)
  host.diagEntries.set(mainUri, [
    {
      severity: 0,
      source: "Pylance",
      code: "reportUndefinedVariable",
      message: '"bad_call" is not defined',
      range: { start: { line: 34, character: 4 }, end: { line: 34, character: 12 } },
    },
  ]);
  host.emitDiagChange([mainUri]);
  await new Promise((r) => setTimeout(r, 70));

  const patch = host.messages.at(-1);
  assert.equal(patch.type, "diagnosticsPatch");
  const diag = patch.changedFiles["main.py"][0];
  assert.equal(diag.line, 35);
  assert.equal(diag.column, 5);
  assert.equal(diag.origin.type, "file");
  assert.equal(diag.origin.chipId, null);

  // Open Code uses live document lineCount (40), NOT stale static lineCount (10)
  await host.panel.receive({ type: "openSource", filePath: "main.py", line: diag.line, column: diag.column });
  assert.equal(host.showDocCalls.length, 1);
  assert.equal(host.showDocCalls[0].selection.active.line, 34);
  assert.equal(host.showDocCalls[0].selection.active.character, 4);

  host.deactivate();
});

test("robustness: panel hidden still patches, debug exception while panel inactive/rescanning remaps on attach, and stale DAP epoch ignored", async () => {
  const root = "C:\\SyntheticDebugProj";
  const workerPath = path.join(root, "worker.py");
  const host = createExtensionHostHarness({
    root,
    files: [
      {
        id: "worker.py",
        path: "worker.py",
        name: "worker.py",
        lineCount: 20,
        callables: [
          { id: "fn:worker.py:run", kind: "function", name: "run", qualname: "run", line: 1, endLine: 15 },
        ],
        internal: {
          inputs: [],
          components: [
            { id: "fn:worker.py:run", kind: "function", name: "run", line: 1, endLine: 15 },
          ],
          outputs: [],
          edges: [],
        },
      },
    ],
  });

  // 1. Exception occurs BEFORE panel opens (panelInactive)
  const sess = { id: "dbg-preopen", type: "debugpy" };
  const tracker = host.trackerFactories.debugpy.createDebugAdapterTracker(sess);
  tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } });
  tracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
  tracker.onWillReceiveMessage({ type: "request", seq: 2, command: "exceptionInfo", arguments: { threadId: 1 } });
  tracker.onDidSendMessage({
    type: "response",
    request_seq: 1,
    command: "stackTrace",
    success: true,
    body: { stackFrames: [{ name: "run", line: 8, column: 5, source: { path: workerPath } }] },
  });
  tracker.onDidSendMessage({
    type: "response",
    request_seq: 2,
    command: "exceptionInfo",
    success: true,
    body: { exceptionId: "ZeroDivisionError", description: "division by zero" },
  });

  // Open panel -> attachGraph remaps pre-existing debug exception!
  host.commands["circuitlens.openWorkspaceMap"]();
  const ready = host.panel.receive({ type: "ready" });
  host.scans.shift()();
  await ready;

  const initialGraphMsg = host.messages.at(-1);
  assert.equal(initialGraphMsg.type, "graphData");
  assert.equal(initialGraphMsg.graph.diagnostics.length, 1);
  assert.equal(initialGraphMsg.graph.diagnostics[0].originKind, "debugger");
  assert.equal(initialGraphMsg.graph.diagnostics[0].message, "ZeroDivisionError: division by zero");

  // 2. Panel hidden (retainContextWhenHidden) -> live editor warning still posts diagnosticsPatch
  host.panel.visible = false;
  const workerUri = host.makeUri(workerPath);
  host.diagEntries.set(workerUri, [
    {
      severity: 1,
      source: "Pylance",
      code: "reportUnusedVariable",
      message: '"tmp" is not accessed',
      range: { start: { line: 4, character: 4 }, end: { line: 4, character: 7 } },
    },
  ]);
  host.emitDiagChange([workerUri]);
  await new Promise((r) => setTimeout(r, 70));
  const hiddenPatch = host.messages.at(-1);
  assert.equal(hiddenPatch.type, "diagnosticsPatch");
  assert.equal(hiddenPatch.diagnosticsMeta.debuggerCount, 1);
  assert.equal(hiddenPatch.diagnosticsMeta.warningCount, 1);

  // 3. Stale DAP response from older epoch after continue must NOT resurrect exception
  tracker.onWillReceiveMessage({ type: "request", seq: 3, command: "stackTrace", arguments: { threadId: 1 } });
  tracker.onDidSendMessage({ type: "event", event: "continued", body: { threadId: 1, allThreadsContinued: true } });
  tracker.onDidSendMessage({
    type: "response",
    request_seq: 3,
    command: "stackTrace",
    success: true,
    body: { stackFrames: [{ name: "run", line: 8, column: 5, source: { path: workerPath } }] },
  });
  await new Promise((r) => setTimeout(r, 70));
  const afterResume = host.messages.at(-1);
  assert.equal(afterResume.type, "diagnosticsPatch");
  assert.equal(afterResume.diagnosticsMeta.debuggerCount, 0);
  assert.equal(afterResume.diagnosticsMeta.warningCount, 1);

  // 4. Rescanning preserves active editor diagnostics and clears pre-rescan debug state if terminated mid-scan
  const refresh = host.panel.receive({ type: "refresh" });
  host.emitTerminateDebugSession(sess);
  host.scans.shift()();
  await refresh;
  const rescanned = host.messages.at(-1);
  assert.equal(rescanned.type, "graphData");
  assert.equal(rescanned.graph.diagnosticsMeta.debuggerCount, 0);
  assert.equal(rescanned.graph.diagnosticsMeta.warningCount, 1);

  host.deactivate();
});
