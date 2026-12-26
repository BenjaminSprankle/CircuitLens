const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function waitFor(predicate, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function run() {
  const vscode = require("vscode");
  const extensionRoot = path.resolve(__dirname, "..", "..");
  const { analyzeWorkspace } = require(path.join(extensionRoot, "src", "analyzerRunner"));
  const { NavigationState } = require(path.join(extensionRoot, "src", "navigationState"));
  const { LiveDiagnosticsManager } = require(path.join(extensionRoot, "src", "liveDiagnostics"));

  const folders = vscode.workspace.workspaceFolders;
  assert.ok(folders && folders.length > 0, "Expected scratch workspace folder to be open");
  const workspaceFolder = folders[0];
  const workspaceRoot = workspaceFolder.uri.fsPath;
  const resultFile = path.join(workspaceRoot, "qa-result.json");

  const report = {
    vscodeVersion: vscode.version,
    workspaceRoot,
    isTrusted: vscode.workspace.isTrusted,
    blockedByTrustForDebug: false,
    extensionPresent: false,
    extensionLoadedFromDevPath: false,
    extensionActive: false,
    editorDiagnostics: {
      addObserved: null,
      jumpObserved: null,
      updateObserved: null,
      clearObserved: false,
    },
    debuggerDiagnostics: {
      debugpyVersion: null,
      started: false,
      exceptionObserved: null,
      jumpVerified: null,
      clearedOnResumeOrStop: false,
      clearMethod: null,
    },
    errors: [],
  };

  const disposables = [];
  let diagCollection = null;
  let manager = null;

  try {
    const clExt = vscode.extensions.getExtension("circuitlens-local.circuitlens");
    report.extensionPresent = Boolean(clExt);
    if (clExt) {
      report.extensionLoadedFromDevPath =
        path.resolve(clExt.extensionPath).toLowerCase() === path.resolve(extensionRoot).toLowerCase();
      report.extensionActive = Boolean(clExt.isActive);
    }

    const graph = await analyzeWorkspace(workspaceRoot, { extensionRoot });
    const nav = new NavigationState(graph);
    const patches = [];

    manager = new LiveDiagnosticsManager({
      vscode,
      coalesceMs: 25,
      onPatch: (patch) => patches.push(patch),
    });

    disposables.push(
      vscode.languages.onDidChangeDiagnostics((ev) => manager.handleDiagnosticsChange(ev)),
      vscode.workspace.onDidDeleteFiles((ev) => manager.handleFilesDeleted(ev))
    );

    const initial = manager.attachGraph(graph, nav, 1);
    assert.equal(initial.diagnosticsMeta.authoritative, true);

    // 1. Real VS Code DiagnosticCollection add / update / clear
    diagCollection = vscode.languages.createDiagnosticCollection("circuitlens-qa-smoke");
    disposables.push(diagCollection);

    const editorFileUri = vscode.Uri.file(path.join(workspaceRoot, "editor_demo.py"));
    const patchCountBeforeAdd = patches.length;
    diagCollection.set(editorFileUri, [
      new vscode.Diagnostic(
        new vscode.Range(new vscode.Position(1, 11), new vscode.Position(1, 12)),
        "QA synthetic error on line 2 col 12",
        vscode.DiagnosticSeverity.Error
      ),
      new vscode.Diagnostic(
        new vscode.Range(new vscode.Position(1, 15), new vscode.Position(1, 16)),
        "QA synthetic warning on line 2 col 16",
        vscode.DiagnosticSeverity.Warning
      ),
    ]);

    const addPatch = await waitFor(
      () => patches.slice(patchCountBeforeAdd).find((p) => Array.isArray(p.changedFiles["editor_demo.py"]) && p.changedFiles["editor_demo.py"].length === 2),
      10000,
      "editor diagnostic add patch"
    );
    const added = addPatch.changedFiles["editor_demo.py"];
    report.editorDiagnostics.addObserved = added.map((d) => ({
      file: d.file,
      line: d.line,
      column: d.column,
      severity: d.severity,
      message: d.message,
      originId: d.origin && d.origin.id,
      originName: d.origin && d.origin.name,
    }));
    assert.equal(added[0].line, 2);
    assert.equal(added[0].column, 12);
    assert.equal(added[0].severity, "error");
    assert.equal(added[0].origin && added[0].origin.id, "fn:editor_demo.py:compute");
    assert.equal(added[1].line, 2);
    assert.equal(added[1].column, 16);
    assert.equal(added[1].severity, "warning");

    // Verify exact 1-based line/column jump in a real VS Code TextEditor
    const jumpTarget = nav.resolveSourceLocation(added[0].file, added[0].line, added[0].column);
    assert.equal(jumpTarget.ok, true);
    const jumpDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(jumpTarget.absolutePath));
    const jumpEditor = await vscode.window.showTextDocument(jumpDoc, { preview: false });
    const jumpPos = new vscode.Position(jumpTarget.line - 1, jumpTarget.column - 1);
    jumpEditor.selection = new vscode.Selection(jumpPos, jumpPos);
    jumpEditor.revealRange(new vscode.Range(jumpPos, jumpPos));
    assert.equal(path.basename(jumpEditor.document.uri.fsPath), "editor_demo.py");
    assert.equal(jumpEditor.selection.active.line + 1, 2);
    assert.equal(jumpEditor.selection.active.character + 1, 12);
    report.editorDiagnostics.jumpObserved = {
      file: path.basename(jumpEditor.document.uri.fsPath),
      line: jumpEditor.selection.active.line + 1,
      column: jumpEditor.selection.active.character + 1,
    };

    // Update diagnostic on same file
    const patchCountBeforeUpd = patches.length;
    diagCollection.set(editorFileUri, [
      new vscode.Diagnostic(
        new vscode.Range(new vscode.Position(0, 4), new vscode.Position(0, 11)),
        "QA updated warning on line 1 col 5",
        vscode.DiagnosticSeverity.Warning
      ),
    ]);
    const updPatch = await waitFor(
      () => patches.slice(patchCountBeforeUpd).find((p) => Array.isArray(p.changedFiles["editor_demo.py"]) && p.changedFiles["editor_demo.py"].length === 1),
      10000,
      "editor diagnostic update patch"
    );
    report.editorDiagnostics.updateObserved = updPatch.changedFiles["editor_demo.py"].map((d) => ({
      file: d.file,
      line: d.line,
      column: d.column,
      severity: d.severity,
      message: d.message,
    }));
    assert.equal(updPatch.changedFiles["editor_demo.py"][0].line, 1);
    assert.equal(updPatch.changedFiles["editor_demo.py"][0].column, 5);
    assert.equal(updPatch.changedFiles["editor_demo.py"][0].severity, "warning");

    // Clear diagnostic collection
    const patchCountBeforeClr = patches.length;
    diagCollection.clear();
    await waitFor(
      () => patches.slice(patchCountBeforeClr).find((p) => Array.isArray(p.changedFiles["editor_demo.py"]) && p.changedFiles["editor_demo.py"].length === 0),
      10000,
      "editor diagnostic clear patch"
    );
    report.editorDiagnostics.clearObserved = true;

    // Verify crash_demo.py owning function & exact jump target in real VS Code editor
    const crashTarget = nav.resolveSourceLocation("crash_demo.py", 2, 5);
    assert.equal(crashTarget.ok, true);
    const crashDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(crashTarget.absolutePath));
    const crashEditor = await vscode.window.showTextDocument(crashDoc, { preview: false });
    const crashPos = new vscode.Position(crashTarget.line - 1, crashTarget.column - 1);
    crashEditor.selection = new vscode.Selection(crashPos, crashPos);
    assert.equal(crashEditor.selection.active.line + 1, 2);
    assert.equal(crashEditor.selection.active.character + 1, 5);
    report.debuggerDiagnostics.jumpVerified = {
      file: path.basename(crashEditor.document.uri.fsPath),
      line: crashEditor.selection.active.line + 1,
      column: crashEditor.selection.active.character + 1,
    };

    // 2. Real ms-python.debugpy startDebugging ONLY if workspace is trusted (never bypass trust)
    if (vscode.workspace.isTrusted === false) {
      report.blockedByTrustForDebug = true;
      return;
    }

    disposables.push(
      vscode.debug.registerDebugAdapterTrackerFactory("debugpy", {
        createDebugAdapterTracker(session) {
          return manager.createTrackerForSession(session);
        },
      }),
      vscode.debug.onDidTerminateDebugSession((session) => {
        if (session && session.id) manager.clearDebugSession(session.id);
      })
    );

    if (clExt && !clExt.isActive) {
      await clExt.activate();
      report.extensionActive = Boolean(clExt.isActive);
    }

    const debugpyExt = vscode.extensions.getExtension("ms-python.debugpy");
    assert.ok(debugpyExt, "ms-python.debugpy extension must be installed");
    report.debuggerDiagnostics.debugpyVersion = debugpyExt.packageJSON && debugpyExt.packageJSON.version;
    if (!debugpyExt.isActive) {
      await debugpyExt.activate();
    }

    const crashDemoPath = path.join(workspaceRoot, "crash_demo.py");
    const patchCountBeforeDbg = patches.length;

    let activeSession = null;
    const startDisp = vscode.debug.onDidStartDebugSession((s) => {
      if (s && s.type === "debugpy") activeSession = s;
    });
    disposables.push(startDisp);

    const started = await vscode.debug.startDebugging(workspaceFolder, {
      name: "CircuitLens QA Debugpy Smoke",
      type: "debugpy",
      request: "launch",
      program: crashDemoPath,
      console: "internalConsole",
      justMyCode: true,
      stopOnEntry: false,
    });
    report.debuggerDiagnostics.started = Boolean(started);
    assert.equal(started, true, "vscode.debug.startDebugging must return true");

    const dbgPatch = await waitFor(
      () =>
        patches.slice(patchCountBeforeDbg).find((p) => {
          const items = p.changedFiles["crash_demo.py"];
          return Array.isArray(items) && items.some((d) => d.originKind === "debugger");
        }),
      20000,
      "real debugpy exception diagnosticsPatch"
    );

    const dbgDiag = dbgPatch.changedFiles["crash_demo.py"].find((d) => d.originKind === "debugger");
    report.debuggerDiagnostics.exceptionObserved = {
      file: dbgDiag.file,
      line: dbgDiag.line,
      column: dbgDiag.column,
      code: dbgDiag.code,
      source: dbgDiag.source,
      message: dbgDiag.message,
      originKind: dbgDiag.originKind,
      originId: dbgDiag.origin && dbgDiag.origin.id,
      originName: dbgDiag.origin && dbgDiag.origin.name,
      adapterType: dbgDiag.adapterType,
    };

    assert.equal(dbgDiag.file, "crash_demo.py");
    assert.equal(dbgDiag.line, 2);
    assert.equal(dbgDiag.origin && dbgDiag.origin.id, "fn:crash_demo.py:trigger_bug");
    assert.ok(dbgDiag.message.includes("ValueError") && dbgDiag.message.includes("CircuitLens QA"), `Unexpected debug msg: ${dbgDiag.message}`);

    const patchCountBeforeStop = patches.length;
    const sess = vscode.debug.activeDebugSession || activeSession;
    if (sess) {
      try {
        const threadsRes = await sess.customRequest("threads");
        const tid = threadsRes && Array.isArray(threadsRes.threads) && threadsRes.threads[0] ? threadsRes.threads[0].id : 1;
        await sess.customRequest("continue", { threadId: tid });
        report.debuggerDiagnostics.clearMethod = "continue";
      } catch (_) {
        await vscode.debug.stopDebugging(sess);
        report.debuggerDiagnostics.clearMethod = "stopDebugging";
      }
    }

    await waitFor(
      () =>
        patches.slice(patchCountBeforeStop).find((p) => {
          const items = p.changedFiles["crash_demo.py"];
          return Array.isArray(items) && items.length === 0 && p.diagnosticsMeta && p.diagnosticsMeta.debuggerCount === 0;
        }),
      15000,
      "debugger exception cleared on resume/stop"
    );
    report.debuggerDiagnostics.clearedOnResumeOrStop = true;
  } catch (err) {
    report.errors.push(err instanceof Error ? err.stack || err.message : String(err));
    throw err;
  } finally {
    if (manager) manager.setPanelInactive();
    for (const d of disposables) {
      try { d.dispose(); } catch (_) {}
    }
    try {
      if (vscode.debug.activeDebugSession) {
        await vscode.debug.stopDebugging(vscode.debug.activeDebugSession);
      }
    } catch (_) {}
    fs.writeFileSync(resultFile, JSON.stringify(report, null, 2), "utf8");
  }
}

module.exports = { run };
