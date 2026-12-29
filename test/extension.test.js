const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const vm = require("node:vm");

// Exercise the real command handlers without starting a second VS Code process.
function createHost(options = {}) {
  const entry = require.resolve("../extension");
  const load = createRequire(entry);
  const commands = {};
  const scans = [];
  const messages = [];
  const openDocCalls = [];
  const showDocCalls = [];
  const subscriptions = [];
  const diagListeners = [];
  const deleteListeners = [];
  const changeListeners = [];
  const terminateDebugListeners = [];
  const trackerFactories = {};
  const diagEntries = new Map();
  const root = options.root || path.resolve(__dirname, "../sample-project");

  const panel = {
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

  const vscode = {
    Position,
    Range,
    Selection,
    TextEditorRevealType: { InCenter: 2 },
    commands: { registerCommand: (id, handler) => { commands[id] = handler; return { dispose() {} }; } },
    workspace: {
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
      onDidChangeTextDocument: fn => { changeListeners.push(fn); return {dispose(){}}; },
      onDidDeleteFiles: (fn) => {
        deleteListeners.push(fn);
        return { dispose() {} };
      },
      openTextDocument: async (uri) => {
        openDocCalls.push(uri);
        const lines = options.docLines || [
          "def alpha():",
          "    return missing_name + 1",
          "    # line 3",
        ];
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
      onDidChangeDiagnostics: (fn) => {
        diagListeners.push(fn);
        return { dispose() {} };
      },
    },
    debug: {
      registerDebugAdapterTrackerFactory: (type, factory) => {
        trackerFactories[type] = factory;
        return { dispose() {} };
      },
      onDidTerminateDebugSession: (fn) => {
        terminateDebugListeners.push(fn);
        return { dispose() {} };
      },
    },
    Uri: { file: (file) => makeUri(file) },
    ViewColumn: { One: 1, Beside: 2 },
    StatusBarAlignment: { Right: 2 },
    window: {
      activeTextEditor: { document: { uri: makeUri(path.join(root, "main.py")) } },
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      createWebviewPanel: () => {
        vscode.window.activeTextEditor = undefined;
        return panel;
      },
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

  const defaultFiles = options.files || [
    {
      id: "main.py",
      path: "main.py",
      name: "main.py",
      lineCount: 20,
      callables: [
        { id: "fn:main.py:alpha", kind: "function", name: "alpha", qualname: "alpha", line: 1, endLine: 10 },
      ],
      internal: {
        inputs: [],
        components: [
          { id: "fn:main.py:alpha", kind: "function", name: "alpha", line: 1, endLine: 10 },
        ],
        outputs: [],
        edges: [],
      },
    },
    {
      id: "pipeline/ingest.py",
      path: "pipeline/ingest.py",
      name: "ingest.py",
      lineCount: 20,
      callables: [
        { id: "fn:pipeline/ingest.py:load_data", kind: "function", name: "load_data", qualname: "load_data", line: 5, endLine: 16 },
      ],
      internal: {
        inputs: [],
        components: [
          { id: "fn:pipeline/ingest.py:load_data", kind: "function", name: "load_data", line: 5, endLine: 16 },
        ],
        outputs: [],
        edges: [],
      },
    },
  ];

  const analyzer = {
    analyzeWorkspace: (workspaceRoot) => new Promise((resolve) => {
      scans.push(() => resolve({
        workspaceRoot,
        files: JSON.parse(JSON.stringify(defaultFiles)),
        workspaceEdges: [],
        summary: { fileCount: defaultFiles.length, workspaceEdgeCount: 0, parseErrors: 0 },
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
  mod.exports.activate({ extensionPath: path.dirname(entry), subscriptions, globalState: options.globalState });

  return {
    commands,
    scans,
    panel,
    messages,
    root,
    subscriptions,
    openDocCalls,
    showDocCalls,
    diagEntries,
    trackerFactories,
    makeUri,
    emitDiagChange(uris) {
      for (const fn of diagListeners) fn({ uris });
    },
    emitFilesDeleted(files) {
      for (const fn of deleteListeners) fn({ files });
    },
    emitTextChange(uri) {
      for (const fn of changeListeners) fn({document:{uri},contentChanges:[{text:"x"}]});
    },
    emitTerminateDebugSession(session) {
      for (const fn of terminateDebugListeners) fn(session);
    },
    deactivate: mod.exports.deactivate,
  };
}

test("a loose Python file keeps its root on refresh and the map command exits file view", async () => {
  const { commands, scans, panel, messages, root } = createHost();
  commands["circuitlens.openActiveFileCircuit"]();
  for (const type of ["ready", "refresh"]) {
    const pending = panel.receive({ type });
    scans.shift()();
    await pending;
    assert.equal(messages.at(-1).graph.workspaceRoot, root);
    assert.equal(messages.at(-1).navigation.activeFileId, "main.py");
  }
  commands["circuitlens.openWorkspaceMap"]();
  scans.shift()();
  await new Promise(setImmediate);
  assert.equal(messages.at(-1).navigation.view, "workspace");
});

test("wires default to Detailed and an explicit saved choice is kept", async () => {
  const store = new Map();
  const globalState = { get: (key) => store.get(key), update: async (key, value) => { store.set(key, value); } };
  const open = async () => {
    const host = createHost({ globalState });
    host.commands["circuitlens.openWorkspaceMap"]();
    const ready = host.panel.receive({ type: "ready" });
    host.scans.shift()();
    await ready;
    return host;
  };
  const first = await open();
  assert.equal(first.messages.at(-1).wireMode, "detailed");
  await first.panel.receive({ type: "setWireMode", wireMode: "simple" });
  assert.equal((await open()).messages.at(-1).wireMode, "simple");
});

test("typing coalesces invalidation and closing cancels the pending rescan", async () => {
  const host=createHost();
  host.commands["circuitlens.openWorkspaceMap"]();
  const ready=host.panel.receive({type:"ready"});
  host.scans.shift()();await ready;
  const uri=host.makeUri(path.join(host.root,"main.py"));
  const before=host.messages.length;
  for(let i=0;i<5;i++)host.emitTextChange(uri);
  assert.deepEqual(host.messages.slice(before).map(m=>m.type),["sourceInvalidated"]);
  assert.equal(host.scans.length,0);
  await new Promise(r=>setTimeout(r,1000));
  assert.equal(host.scans.length,1);
  const scan=host.scans.shift();scan();await new Promise(setImmediate);
  host.emitTextChange(uri);
  host.panel.dispose();
  const count=host.messages.length;
  await new Promise(r=>setTimeout(r,1000));
  assert.equal(host.scans.length,0);
  assert.equal(host.messages.length,count);
  host.deactivate();
});

test("late scans cannot overwrite a newer result or post to a disposed panel", async () => {
  const { commands, scans, panel, messages, emitTextChange, makeUri, root } = createHost();
  commands["circuitlens.openWorkspaceMap"]();
  const first = panel.receive({ type: "ready" });
  // A source edit retires the running scan. A plain Rescan during a scan is ignored.
  emitTextChange(makeUri(path.join(root, "main.py")));
  const second = panel.receive({ type: "refresh" });
  scans[1]();
  await second;
  assert.equal(messages.at(-1).type, "graphData");
  const count = messages.length;
  scans[0]();
  await first;
  assert.equal(messages.length, count);
  const last = panel.receive({ type: "refresh" });
  panel.dispose();
  scans[2]();
  await last;
  assert.equal(messages.length, count + 1); // Only the loading message
});

test("file navigation does not generate or accept retired tour requests", async () => {
  const {commands, scans, panel, messages}=createHost();
  commands["circuitlens.openWorkspaceMap"]();
  const ready=panel.receive({type:"ready"}); scans.shift()(); await ready;
  assert.equal(messages.at(-1).type,"graphData");
  assert.equal(messages.at(-1).walkthrough,undefined);
  await panel.receive({type:"openFile",fileId:"main.py"});
  assert.equal(messages.at(-1).navigation.activeFileId,"main.py");
  assert.equal(messages.at(-1).fileWalkthrough,undefined);
  const count=messages.length;
  await panel.receive({type:"requestFullWalkthrough"});
  assert.equal(messages.length,count);
});

test("host handles VS Code diagnostics initial snapshot, live patches without rescan, column jumps, ignored paths, and scan race", async () => {
  const host = createHost();
  const mainUri = host.makeUri(path.join(host.root, "main.py"));
  const ingestLowerWinUri = host.makeUri(path.join(host.root, "pipeline", "ingest.py").replace(/^[A-Z]:/, (m) => m.toLowerCase()));
  const outsideUri = host.makeUri(path.join(path.dirname(host.root), "external_app", "other.py"));
  const nonPyUri = host.makeUri(path.join(host.root, "README.md"));
  const untitledUri = host.makeUri("/untitled-1", "untitled");

  host.diagEntries.set(mainUri, [
    {
      severity: 0,
      source: "Pylance",
      code: { value: "reportUndefinedVariable" },
      message: '"missing_name" is not defined',
      range: { start: { line: 1, character: 11 }, end: { line: 1, character: 23 } },
    },
    {
      severity: 3, // Hint -> skipped
      source: "Pylance",
      code: "reportUnusedVariable",
      message: '"unused" is not accessed',
      range: { start: { line: 2, character: 4 }, end: { line: 2, character: 10 } },
    },
  ]);
  host.diagEntries.set(outsideUri, [
    { severity: 0, source: "Pylance", message: "outside error", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } },
  ]);
  host.diagEntries.set(nonPyUri, [
    { severity: 0, source: "markdownlint", message: "MD001", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } } },
  ]);
  host.diagEntries.set(untitledUri, [
    { severity: 0, source: "Pylance", message: "untitled", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } } },
  ]);

  host.commands["circuitlens.openWorkspaceMap"]();
  const ready = host.panel.receive({ type: "ready" });
  host.scans.shift()();
  await ready;

  assert.equal(host.openDocCalls.length, 0, "Must never open files to force diagnostics");
  const initialMsg = host.messages.at(-1);
  assert.equal(initialMsg.type, "graphData");
  assert.equal(initialMsg.graph.diagnostics.length, 1);
  assert.equal(initialMsg.graph.diagnostics[0].line, 2);
  assert.equal(initialMsg.graph.diagnostics[0].column, 12);
  assert.equal(initialMsg.graph.diagnostics[0].source, "Pylance");
  assert.equal(initialMsg.graph.diagnostics[0].code, "reportUndefinedVariable");
  assert.equal(initialMsg.graph.diagnostics[0].origin.id, "fn:main.py:alpha");

  // Live edit adds warning on Windows drive-lowercase URI without triggering Python rescan
  const msgBeforePatch = host.messages.length;
  host.diagEntries.set(ingestLowerWinUri, [
    {
      severity: 1,
      source: "Ruff",
      code: "F841",
      message: "Local variable `x` is assigned to but never used",
      range: { start: { line: 8, character: 4 }, end: { line: 8, character: 5 } },
    },
  ]);
  host.emitDiagChange([ingestLowerWinUri, outsideUri, nonPyUri]);
  await new Promise((r) => setTimeout(r, 70));

  assert.equal(host.scans.length, 0, "Live diagnostic change must NOT trigger a Python rescan");
  assert.equal(host.messages.length, msgBeforePatch + 1);
  const patch1 = host.messages.at(-1);
  assert.equal(patch1.type, "diagnosticsPatch");
  assert.deepEqual(Object.keys(patch1.changedFiles), ["pipeline/ingest.py"]);
  assert.equal(patch1.changedFiles["pipeline/ingest.py"][0].severity, "warning");
  assert.equal(patch1.changedFiles["pipeline/ingest.py"][0].line, 9);
  assert.equal(patch1.changedFiles["pipeline/ingest.py"][0].column, 5);
  assert.equal(patch1.changedFiles["pipeline/ingest.py"][0].origin.id, "fn:pipeline/ingest.py:load_data");

  // Open Code jumps to exact 1-based line + column -> 0-based Position(1, 11)
  await host.panel.receive({ type: "openSource", filePath: "main.py", line: 2, column: 12 });
  assert.equal(host.openDocCalls.length, 1);
  assert.equal(host.showDocCalls.length, 1);
  assert.equal(host.showDocCalls[0].selection.active.line, 1);
  assert.equal(host.showDocCalls[0].selection.active.character, 11);

  // Deleting file clears its diagnostics immediately
  host.diagEntries.delete(ingestLowerWinUri);
  host.emitFilesDeleted([ingestLowerWinUri]);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(host.messages.at(-1).type, "sourceInvalidated");

  // Scan/reopen race & stale after rescan:
  // Emit a live diagnostic change right as refresh starts, clear diagStore before scan completes ->
  // stale pre-scan timer must not post or pollute the fresh scan snapshot!
  const refreshPromise = host.panel.receive({ type: "refresh" });
  host.emitDiagChange([mainUri]);
  host.diagEntries.clear();
  host.scans.shift()();
  await refreshPromise;
  await new Promise((r) => setTimeout(r, 70));
  const afterRescan = host.messages.at(-1);
  assert.equal(afterRescan.type, "graphData");
  assert.equal(afterRescan.graph.diagnostics.length, 0, "Stale pre-rescan diagnostics must be cleared after rescan");

  // Disposing panel prevents late coalesced patches from posting
  host.diagEntries.set(mainUri, [
    {
      severity: 0,
      source: "Pylance",
      message: "late error",
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
    },
  ]);
  host.emitDiagChange([mainUri]);
  const countBeforeDispose = host.messages.length;
  host.panel.dispose();
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(host.messages.length, countBeforeDispose);

  host.deactivate();
});

test("host DAP trackers handle debugpy and python multi-session exceptions, ignore breakpoints, and clear on resume/terminate", async () => {
  const host = createHost();
  assert.ok(host.trackerFactories.debugpy, "Must register debugpy tracker factory");
  assert.ok(host.trackerFactories.python, "Must register legacy python tracker factory");

  host.commands["circuitlens.openWorkspaceMap"]();
  const ready = host.panel.receive({ type: "ready" });
  host.scans.shift()();
  await ready;

  const s1 = { id: "sess-1", type: "debugpy" };
  const s2 = { id: "sess-2", type: "python" };
  const t1 = host.trackerFactories.debugpy.createDebugAdapterTracker(s1);
  const t2 = host.trackerFactories.python.createDebugAdapterTracker(s2);

  // Ordinary breakpoint must NOT become a fault
  t1.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 1 } });
  t1.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
  t1.onDidSendMessage({
    type: "response",
    request_seq: 1,
    command: "stackTrace",
    success: true,
    body: { stackFrames: [{ name: "alpha", line: 2, column: 1, source: { path: path.join(host.root, "main.py") } }] },
  });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(host.messages.at(-1).type, "graphData", "Breakpoint stop must not emit diagnosticsPatch");

  // Session 1 exception with out-of-order exceptionInfo before stackTrace and stdlib top frame
  t1.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } });
  t1.onWillReceiveMessage({ type: "request", seq: 2, command: "exceptionInfo", arguments: { threadId: 1 } });
  t1.onWillReceiveMessage({ type: "request", seq: 3, command: "stackTrace", arguments: { threadId: 1 } });
  t1.onDidSendMessage({
    type: "response",
    request_seq: 2,
    command: "exceptionInfo",
    success: true,
    body: { exceptionId: "ValueError", description: "CircuitLens smoke" },
  });
  t1.onDidSendMessage({
    type: "response",
    request_seq: 3,
    command: "stackTrace",
    success: true,
    body: {
      stackFrames: [
        { name: "loads", line: 346, column: 1, source: { path: "C:\\Python312\\Lib\\json\\__init__.py" } },
        { name: "load_data", line: 10, column: 5, source: { path: path.join(host.root, "pipeline", "ingest.py") } },
      ],
    },
  });
  await new Promise((r) => setTimeout(r, 70));
  const dbgPatch1 = host.messages.at(-1);
  assert.equal(dbgPatch1.type, "diagnosticsPatch");
  const ingestDiags = dbgPatch1.changedFiles["pipeline/ingest.py"];
  assert.equal(ingestDiags.length, 1);
  assert.equal(ingestDiags[0].originKind, "debugger");
  assert.equal(ingestDiags[0].source, "Python Debugger");
  assert.equal(ingestDiags[0].line, 10);
  assert.equal(ingestDiags[0].column, 5);
  assert.equal(ingestDiags[0].message, "ValueError: CircuitLens smoke");
  assert.equal(ingestDiags[0].origin.id, "fn:pipeline/ingest.py:load_data");

  // Session 2 (legacy python) simultaneously hits an exception in main.py
  t2.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 7 } });
  t2.onWillReceiveMessage({ type: "request", seq: 10, command: "stackTrace", arguments: { threadId: 7 } });
  t2.onWillReceiveMessage({ type: "request", seq: 11, command: "exceptionInfo", arguments: { threadId: 7 } });
  t2.onDidSendMessage({
    type: "response",
    request_seq: 10,
    command: "stackTrace",
    success: true,
    body: { stackFrames: [{ name: "alpha", line: 2, column: 5, source: { path: path.join(host.root, "main.py") } }] },
  });
  t2.onDidSendMessage({
    type: "response",
    request_seq: 11,
    command: "exceptionInfo",
    success: true,
    body: { exceptionId: "RuntimeError", description: "bad state" },
  });
  await new Promise((r) => setTimeout(r, 70));
  const dbgPatch2 = host.messages.at(-1);
  assert.equal(dbgPatch2.diagnosticsMeta.debuggerCount, 2);
  assert.equal(dbgPatch2.changedFiles["main.py"][0].message, "RuntimeError: bad state");

  // Session 1 resumes -> clears Session 1 while Session 2 remains active
  t1.onDidSendMessage({ type: "event", event: "continued", body: { threadId: 1, allThreadsContinued: true } });
  await new Promise((r) => setTimeout(r, 70));
  const resumePatch = host.messages.at(-1);
  assert.deepEqual(resumePatch.changedFiles["pipeline/ingest.py"], []);
  assert.equal(resumePatch.diagnosticsMeta.debuggerCount, 1);

  // Session 2 terminates -> clears remaining debugger exception
  host.emitTerminateDebugSession(s2);
  await new Promise((r) => setTimeout(r, 70));
  const termPatch = host.messages.at(-1);
  assert.deepEqual(termPatch.changedFiles["main.py"], []);
  assert.equal(termPatch.diagnosticsMeta.debuggerCount, 0);

  host.deactivate();
});
