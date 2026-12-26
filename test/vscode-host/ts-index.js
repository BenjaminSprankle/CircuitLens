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
  assert.ok(folders && folders.length > 0, "Expected TS fixture workspace folder");
  const workspaceRoot = folders[0].uri.fsPath;
  const scenario = process.env.CIRCUITLENS_V14_SCENARIO || "all-enabled";
  const reportPath = process.env.CIRCUITLENS_V14_REPORT_PATH;
  assert.ok(reportPath, "Expected CIRCUITLENS_V14_REPORT_PATH");

  const report = {
    scenario,
    vscodeVersion: vscode.version,
    isTrusted: vscode.workspace.isTrusted,
    tsExtPresent: Boolean(vscode.extensions.getExtension("vscode.typescript-language-features")),
    languages: [],
    disabledLanguages: [],
    tsStatus: null,
    jsStatus: null,
    fileCount: 0,
    typeImportEdges: 0,
    runtimeCallEdges: 0,
    decoyEdges: 0,
    ambiguousPreserved: false,
    editorDiagMapped: false,
    dapMapped: false,
    jumpObserved: null,
    errors: [],
  };

  const disposables = [];
  let manager = null;
  try {
    for (const rel of ["src/app.ts", "src/widget.tsx", "src/legacy_jsx.jsx", "packages/core/src/engine.ts"]) {
      const abs = path.join(workspaceRoot, rel);
      if (fs.existsSync(abs)) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
        await vscode.window.showTextDocument(doc, { preview: false });
      }
    }

    const graph = await analyzeWorkspace(workspaceRoot, {
      extensionRoot,
      vscode,
      enforceProviderReadiness: true,
      activeFileRel: "src/app.ts",
      providerWaitMs: 6500,
    });

    report.languages = graph.languages || [];
    report.disabledLanguages = (graph.disabledLanguages || []).map((d) => ({ language: d.language, state: d.state }));
    report.tsStatus = graph.tsStatus || null;
    report.jsStatus = graph.jsStatus || null;
    report.fileCount = (graph.files || []).length;
    report.typeImportEdges = (graph.workspaceEdges || []).filter((e) => e.kind === "type_import").length;
    report.runtimeCallEdges = (graph.workspaceEdges || []).filter((e) => e.kind === "call").length;
    report.decoyEdges = (graph.workspaceEdges || []).filter((e) => e.source.includes("decoy") || e.target.includes("decoy")).length;

    if (scenario === "untrusted") {
      assert.equal(vscode.workspace.isTrusted, false);
      assert.equal(report.languages.includes("typescript"), false);
      assert.equal(report.languages.includes("javascript"), false);
      assert.ok(report.disabledLanguages.some((d) => d.language === "typescript" && d.state === "untrusted"));
      assert.equal(graph.files.some((f) => f.language === "typescript"), false);
      return;
    }

    assert.ok(report.languages.includes("typescript"));
    assert.ok(report.languages.includes("javascript"));
    assert.equal(report.decoyEdges, 0, "Zero decoy edges");
    assert.ok(report.typeImportEdges >= 1, "Expected type_import edge separated from runtime calls");
    assert.ok(report.runtimeCallEdges >= 3, "Expected runtime call edges across TS/JSX/MTS/CTS");
    assert.ok((report.tsStatus?.providerSymbolsFiles || 0) >= 1, "Expected real VS Code TS DocumentSymbolProvider results");

    const appFile = graph.files.find((f) => f.id === "src/app.ts");
    const bootCallable = appFile?.callables?.find((c) => c.name === "bootDashboard");
    const flattenSteps = (list, out = []) => {
      for (const s of list || []) {
        if (s.kind === "branch") {
          for (const b of s.branches || []) flattenSteps(b.steps, out);
        } else if (s.kind === "callback") {
          flattenSteps(s.steps, out);
        } else {
          out.push(s);
        }
      }
      return out;
    };
    const flatBootSteps = flattenSteps(bootCallable?.steps || []);
    report.bootSteps = flatBootSteps.map((s) => ({ kind: s.kind, line: s.line, call: s.call || null }));
    const ambigStep = flatBootSteps.find((s) => s.call?.target?.includes("runAmbiguous"));
    report.ambiguousPreserved = Boolean(ambigStep && ambigStep.call.status === "unresolved");
    assert.equal(report.ambiguousPreserved, true, "Ambiguous multi-impl interface call must stay unresolved");
    const uniqueImplStep = flatBootSteps.find((s) => s.call?.target?.includes("SoloWorker.work"));
    report.uniqueImplResolved = Boolean(uniqueImplStep && uniqueImplStep.call.status === "resolved");
    assert.equal(report.uniqueImplResolved, true, "Unique interface impl must resolve via real TS ImplementationProvider");
    assert.ok((report.tsStatus?.providerDefUpgrades || 0) >= 1, "Expected real TS providerDefUpgrades >= 1");

    const nav = new NavigationState(graph);
    const patches = [];
    manager = new LiveDiagnosticsManager({ vscode, coalesceMs: 20, onPatch: (p) => patches.push(p) });
    disposables.push(vscode.languages.onDidChangeDiagnostics((ev) => manager.handleDiagnosticsChange(ev)));
    manager.attachGraph(graph, nav, 1);

    const diagCol = vscode.languages.createDiagnosticCollection("circuitlens-ts-host");
    disposables.push(diagCol);
    diagCol.set(vscode.Uri.file(path.join(workspaceRoot, "src/format.mts")), [
      new vscode.Diagnostic(new vscode.Range(new vscode.Position(0, 16), new vscode.Position(0, 25)), "Synthetic TS host diagnostic", vscode.DiagnosticSeverity.Error),
    ]);
    for (let i = 0; i < 120 && !patches.some((p) => (p.changedFiles["src/format.mts"] || []).length === 1); i += 1) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(patches.some((p) => (p.changedFiles["src/format.mts"] || []).length === 1));
    report.editorDiagMapped = true;

    const tracker = manager.createTrackerForSession({ id: "ts-host-dap", type: "pwa-node" });
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1, text: "TypeError: test" } });
    tracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 1,
      command: "stackTrace",
      success: true,
      body: {
        stackFrames: [{ id: 1, name: "bootDashboard", source: { path: path.join(workspaceRoot, "src/app.ts") }, line: 8, column: 3 }],
      },
    });
    for (let i = 0; i < 60 && !patches.some((p) => (p.changedFiles["src/app.ts"] || []).some((d) => d.originKind === "debugger")); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    report.dapMapped = patches.some((p) => (p.changedFiles["src/app.ts"] || []).some((d) => d.originKind === "debugger" && d.source === "TypeScript Debugger"));
    assert.equal(report.dapMapped, true);

    const target = nav.resolveSourceLocation("src/format.mts", 1, 17);
    assert.equal(target.ok, true);
    const mDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.absolutePath));
    const ed = await vscode.window.showTextDocument(mDoc, { preview: false });
    const pos = new vscode.Position(target.line - 1, target.column - 1);
    ed.selection = new vscode.Selection(pos, pos);
    report.jumpObserved = { file: path.basename(ed.document.uri.fsPath), line: ed.selection.active.line + 1, column: ed.selection.active.character + 1 };
    assert.equal(report.jumpObserved.line, 1);
    assert.equal(report.jumpObserved.column, 17);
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
