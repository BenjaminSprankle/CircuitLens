const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function run() {
  const vscode = require("vscode");
  const extensionRoot = path.resolve(__dirname, "..", "..");
  const { analyzeWorkspace } = require(path.join(extensionRoot, "src", "analyzerRunner"));
  const { NavigationState } = require(path.join(extensionRoot, "src", "navigationState"));
  const { LiveDiagnosticsManager } = require(path.join(extensionRoot, "src", "liveDiagnostics"));

  const folders = vscode.workspace.workspaceFolders;
  assert.ok(folders && folders.length > 0, "Expected Java fixture workspace folder");
  const workspaceRoot = folders[0].uri.fsPath;
  const scenario = process.env.CIRCUITLENS_V15_SCENARIO || "all-enabled";
  const reportPath = process.env.CIRCUITLENS_V15_REPORT_PATH;
  assert.ok(reportPath, "Expected CIRCUITLENS_V15_REPORT_PATH");

  const report = {
    scenario,
    vscodeVersion: vscode.version,
    isTrusted: vscode.workspace.isTrusted,
    oracleJavaExtPresent: Boolean(vscode.extensions.getExtension("oracle.oracle-java")),
    oracleJavaExtActive: false,
    languages: [],
    disabledLanguages: [],
    javaStatus: null,
    fileCount: 0,
    inheritsEdges: 0,
    callEdges: 0,
    ambiguousPreserved: false,
    uniqueImplResolved: false,
    editorDiagMapped: false,
    dapMapped: false,
    jumpObserved: null,
    errors: [],
  };

  const disposables = [];
  let manager = null;
  try {
    const openCandidates = scenario === "mixed" || scenario === "config-disabled"
      ? ["src/main/java/com/javapulse/App.java", "src/main/java/com/javapulse/core/ThresholdProcessor.java", "web/index.html", "web/app.css"]
      : scenario === "f5-exception"
      ? ["src/main/java/com/javapulse/ExceptionDemo.java", "src/main/java/com/javapulse/App.java"]
      : ["src/main/java/com/javapulse/App.java", "src/main/java/com/javapulse/core/ThresholdProcessor.java", "src/main/java/com/javapulse/core/Processor.java"];

    for (const rel of openCandidates) {
      const abs = path.join(workspaceRoot, rel);
      if (fs.existsSync(abs)) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
        await vscode.window.showTextDocument(doc, { preview: false });
      }
    }

    const oracleExt = vscode.extensions.getExtension("oracle.oracle-java");
    if (oracleExt && vscode.workspace.isTrusted && scenario !== "config-disabled" && !oracleExt.isActive) {
      try { await oracleExt.activate(); } catch (_) {}
    }
    report.oracleJavaExtActive = Boolean(oracleExt && oracleExt.isActive);
    report.jdkHomeSetting = vscode.workspace.getConfiguration("jdk").get("jdkhome");

    const t0 = Date.now();
    const graph = await analyzeWorkspace(workspaceRoot, {
      extensionRoot,
      vscode,
      enforceProviderReadiness: true,
      activeFileRel: scenario === "f5-exception" ? "src/main/java/com/javapulse/ExceptionDemo.java" : "src/main/java/com/javapulse/App.java",
      providerWaitMs: scenario === "untrusted" ? 0 : scenario === "config-disabled" ? 6500 : 45000,
      callTimeoutMs: 5000,
    });
    report.analyzeElapsedMs = Date.now() - t0;

    report.languages = graph.languages || [];
    report.disabledLanguages = (graph.disabledLanguages || []).map((d) => ({ language: d.language, state: d.state }));
    report.javaStatus = graph.javaStatus || null;
    report.fileCount = (graph.files || []).length;
    report.inheritsEdges = (graph.workspaceEdges || []).filter((e) => e.kind === "inherits").length;
    report.callEdges = (graph.workspaceEdges || []).filter((e) => e.kind === "call").length;

    if (scenario === "f5-exception") {
      assert.ok(report.languages.includes("java"), "Expected java in active languages for F5 demo");
      const nav = new NavigationState(graph);
      const patches = [];
      manager = new LiveDiagnosticsManager({ vscode, coalesceMs: 20, onPatch: (p) => patches.push(p) });
      manager.attachGraph(graph, nav, 1);

      let sentUncaughtFilter = false;
      let stoppedThread = null;
      let terminated = false;
      let activeSessionRef = null;
      const trackerFactory = {
        createDebugAdapterTracker(session) {
          activeSessionRef = session;
          const base = manager.createTrackerForSession(session);
          return {
            onWillReceiveMessage(m) {
              if (base.onWillReceiveMessage) base.onWillReceiveMessage(m);
              if (m && m.type === "request" && m.command === "configurationDone" && !sentUncaughtFilter) {
                sentUncaughtFilter = true;
                session.customRequest("setExceptionBreakpoints", { filters: ["uncaught"] }).catch(() => {});
              }
            },
            onDidSendMessage(m) {
              if (base.onDidSendMessage) base.onDidSendMessage(m);
              if (m && m.type === "event" && m.event === "stopped") {
                stoppedThread = m.body?.threadId ?? null;
              }
              if (m && m.type === "event" && m.event === "terminated") {
                terminated = true;
              }
            },
            onWillStopSession() { if (base.onWillStopSession) base.onWillStopSession(); },
            onError(e) { if (base.onError) base.onError(e); },
            onExit(c, s) { if (base.onExit) base.onExit(c, s); },
          };
        },
      };
      disposables.push(vscode.debug.registerDebugAdapterTrackerFactory("jdk", trackerFactory));
      disposables.push(vscode.debug.onDidTerminateDebugSession((s) => {
        terminated = true;
        if (s && s.id) manager.clearDebugSession(s.id);
      }));

      await new Promise((r) => setTimeout(r, 2500));
      const folder = folders[0];
      const started = await vscode.debug.startDebugging(folder, "Run JavaPulse Exception Demo (F5)");
      assert.equal(started, true, "Expected F5 debug session to start");

      const targetFile = "src/main/java/com/javapulse/ExceptionDemo.java";
      let capturedDiag = null;
      let hitPatchIndex = -1;
      for (let i = 0; i < 40; i += 1) {
        const idx = patches.findIndex((p) => (p.changedFiles[targetFile] || []).some((d) => d.originKind === "debugger"));
        if (idx !== -1) {
          hitPatchIndex = idx;
          capturedDiag = (patches[idx].changedFiles[targetFile] || []).find((d) => d.originKind === "debugger");
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      assert.ok(capturedDiag, "Expected real Oracle jdk uncaught exception stop to surface in LiveDiagnosticsManager");
      assert.equal(capturedDiag.source, "Java Debugger");
      assert.equal(capturedDiag.code, "PulseException");
      assert.equal(capturedDiag.line, 8);
      assert.match(capturedDiag.message, /Negative sensor reading: -5/);
      report.dapMapped = true;
      report.f5ExceptionDiag = {
        file: capturedDiag.file,
        line: capturedDiag.line,
        code: capturedDiag.code,
        source: capturedDiag.source,
        message: capturedDiag.message,
        originName: capturedDiag.origin?.name || "",
      };

      const sess = vscode.debug.activeDebugSession || activeSessionRef;
      if (sess && stoppedThread != null) {
        await sess.customRequest("continue", { threadId: stoppedThread }).catch(() => {});
      }
      let clearedAfterResume = false;
      for (let i = 0; i < 40; i += 1) {
        const laterPatches = patches.slice(hitPatchIndex + 1);
        if (laterPatches.some((p) => Array.isArray(p.changedFiles[targetFile]) && p.changedFiles[targetFile].length === 0)) {
          clearedAfterResume = true;
          break;
        }
        if (terminated && manager.debugSessions.size === 0) {
          manager.flushPending(1);
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      report.f5ClearedAfterResume = clearedAfterResume;
      report.f5Terminated = terminated;
      assert.equal(report.f5ClearedAfterResume, true, "Expected debugger exception to clear after resume/terminate");

      const target = nav.resolveSourceLocation(targetFile, capturedDiag.line, capturedDiag.column || 1);
      assert.equal(target.ok, true);
      const excDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.absolutePath));
      const ed = await vscode.window.showTextDocument(excDoc, { preview: false });
      const pos = new vscode.Position(target.line - 1, target.column - 1);
      ed.selection = new vscode.Selection(pos, pos);
      report.jumpObserved = { file: path.basename(ed.document.uri.fsPath), line: ed.selection.active.line + 1, column: ed.selection.active.character + 1 };
      return;
    }

    if (scenario === "untrusted") {
      assert.equal(vscode.workspace.isTrusted, false);
      assert.equal(report.languages.includes("java"), false);
      assert.ok(report.disabledLanguages.some((d) => d.language === "java" && d.state === "untrusted"));
      assert.equal(graph.files.some((f) => f.language === "java"), false);
      return;
    }

    if (scenario === "config-disabled") {
      assert.equal(report.languages.includes("java"), false);
      assert.ok(report.disabledLanguages.some((d) => d.language === "java" && d.state === "config-disabled"));
      assert.ok(report.languages.includes("html"));
      assert.ok(report.languages.includes("css"));
      return;
    }

    assert.ok(report.languages.includes("java"), "Expected java in active languages");
    if (scenario === "mixed") {
      assert.ok(report.languages.includes("html"));
      assert.ok(report.languages.includes("css"));
    }
    assert.ok((report.javaStatus?.providerSymbolsFiles || 0) >= 1, "Expected real Oracle Java DocumentSymbolProvider results");
    assert.ok(report.inheritsEdges >= 1, "Expected inheritance/implements edges");
    assert.ok(report.callEdges >= 1, "Expected cross-file Java call edges");

    const appFile = graph.files.find((f) => f.id === "src/main/java/com/javapulse/App.java");
    const mainCallable = appFile?.callables?.find((c) => c.name === "main");
    const appCalls = (mainCallable?.steps || []).filter((s) => s.kind === "call").map((s) => s.call);
    const polyStep = appCalls.find((c) => c.target.includes("Poly.exec"));
    report.ambiguousPreserved = Boolean(polyStep && polyStep.status === "unresolved");
    assert.equal(report.ambiguousPreserved, true, "Ambiguous multi-impl interface call must stay unresolved");
    const soloStep = appCalls.find((c) => c.target.includes("SoloImpl") || c.target.includes("SoloPort"));
    report.uniqueImplResolved = Boolean(soloStep && soloStep.status === "resolved");

    const nav = new NavigationState(graph);
    const patches = [];
    manager = new LiveDiagnosticsManager({ vscode, coalesceMs: 20, onPatch: (p) => patches.push(p) });
    disposables.push(vscode.languages.onDidChangeDiagnostics((ev) => manager.handleDiagnosticsChange(ev)));
    manager.attachGraph(graph, nav, 1);

    const diagCol = vscode.languages.createDiagnosticCollection("circuitlens-java-host");
    disposables.push(diagCol);
    diagCol.set(vscode.Uri.file(path.join(workspaceRoot, "src/main/java/com/javapulse/App.java")), [
      new vscode.Diagnostic(new vscode.Range(new vscode.Position(5, 8), new vscode.Position(5, 20)), "Synthetic Java host diagnostic", vscode.DiagnosticSeverity.Error),
    ]);
    for (let i = 0; i < 80 && !patches.some((p) => (p.changedFiles["src/main/java/com/javapulse/App.java"] || []).length >= 1); i += 1) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(patches.some((p) => (p.changedFiles["src/main/java/com/javapulse/App.java"] || []).some((d) => d.message.includes("Synthetic Java host diagnostic"))));
    report.editorDiagMapped = true;

    const tracker = manager.createTrackerForSession({ id: "java-host-dap", type: "jdk" });
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1, text: "PulseException: test" } });
    tracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 1,
      command: "stackTrace",
      success: true,
      body: {
        stackFrames: [
          { id: 1, name: "App.main", source: { path: path.join(workspaceRoot, "src/main/java/com/javapulse/App.java") }, line: 8, column: 9 },
        ],
      },
    });
    for (let i = 0; i < 60 && !patches.some((p) => (p.changedFiles["src/main/java/com/javapulse/App.java"] || []).some((d) => d.originKind === "debugger")); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    report.dapMapped = patches.some((p) => (p.changedFiles["src/main/java/com/javapulse/App.java"] || []).some((d) => d.originKind === "debugger" && d.source === "Java Debugger"));
    assert.equal(report.dapMapped, true);

    const target = nav.resolveSourceLocation("src/main/java/com/javapulse/core/ThresholdProcessor.java", 10, 12);
    assert.equal(target.ok, true);
    const mDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.absolutePath));
    const ed = await vscode.window.showTextDocument(mDoc, { preview: false });
    const pos = new vscode.Position(target.line - 1, target.column - 1);
    ed.selection = new vscode.Selection(pos, pos);
    report.jumpObserved = { file: path.basename(ed.document.uri.fsPath), line: ed.selection.active.line + 1, column: ed.selection.active.character + 1 };
    assert.equal(report.jumpObserved.line, 10);
    assert.equal(report.jumpObserved.column, 12);
  } catch (err) {
    report.errors.push(err instanceof Error ? err.stack || err.message : String(err));
    throw err;
  } finally {
    if (manager) manager.setPanelInactive();
    for (const d of disposables) try { d.dispose(); } catch (_) {}
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
  }
}

module.exports = { run };
