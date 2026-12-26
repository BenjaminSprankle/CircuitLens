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
  assert.ok(folders && folders.length > 0, "Expected JS fixture workspace folder");
  const workspaceRoot = folders[0].uri.fsPath;
  const tsExt = vscode.extensions.getExtension("vscode.typescript-language-features");
  const report = {
    vscodeVersion: vscode.version,
    isTrusted: vscode.workspace.isTrusted,
    tsExtPresent: Boolean(tsExt),
    tsExtActive: Boolean(tsExt && tsExt.isActive),
    languages: [],
    analysisMode: null,
    jsStatus: null,
    fileCount: 0,
    importEdges: 0,
    callEdges: 0,
    providerSymbolsFiles: 0,
    editorDiagMapped: false,
    jumpObserved: null,
    errors: [],
  };

  const disposables = [];
  let manager = null;
  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(workspaceRoot, "app.js")));
    await vscode.window.showTextDocument(doc, { preview: false });

    const graph = await analyzeWorkspace(workspaceRoot, { extensionRoot, vscode, providerWaitMs: 6000 });
    report.languages = graph.languages || [];
    report.analysisMode = graph.analysisMode;
    report.jsStatus = graph.jsStatus || null;
    report.fileCount = (graph.files || []).length;
    report.importEdges = (graph.workspaceEdges || []).filter((e) => e.kind === "import").length;
    report.callEdges = (graph.workspaceEdges || []).filter((e) => e.kind === "call").length;
    report.providerSymbolsFiles = graph.jsStatus?.providerSymbolsFiles || 0;

    assert.deepEqual(report.languages, ["javascript"]);
    assert.ok(report.fileCount >= 3);
    assert.ok(report.importEdges >= 2);
    assert.ok(report.callEdges >= 2);
    if (vscode.workspace.isTrusted !== false && tsExt) {
      assert.ok(report.providerSymbolsFiles >= 1, "Expected real VS Code JS DocumentSymbolProvider results");
      assert.ok((graph.jsStatus?.providerDefUpgrades || 0) >= 1, "Expected real VS Code JS DefinitionProvider upgrade on factory return method");
      report.unresolvedAfter = (graph.files.find((f) => f.id === "app.js")?.unknownCalls || []).length;
      assert.equal(report.unresolvedAfter, 0, "Factory method call should be resolved by VS Code JS provider");
    }

    const nav = new NavigationState(graph);
    const patches = [];
    manager = new LiveDiagnosticsManager({ vscode, coalesceMs: 20, onPatch: (p) => patches.push(p) });
    disposables.push(vscode.languages.onDidChangeDiagnostics((ev) => manager.handleDiagnosticsChange(ev)));
    manager.attachGraph(graph, nav, 1);

    const diagCol = vscode.languages.createDiagnosticCollection("circuitlens-js-host");
    disposables.push(diagCol);
    diagCol.set(vscode.Uri.file(path.join(workspaceRoot, "math.mjs")), [
      new vscode.Diagnostic(new vscode.Range(new vscode.Position(1, 2), new vscode.Position(1, 10)), "Synthetic JS host diagnostic", vscode.DiagnosticSeverity.Error),
    ]);
    for (let i = 0; i < 120 && !patches.some((p) => (p.changedFiles["math.mjs"] || []).length === 1); i += 1) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(patches.some((p) => (p.changedFiles["math.mjs"] || []).length === 1));
    report.editorDiagMapped = true;

    const target = nav.resolveSourceLocation("math.mjs", 2, 3);
    assert.equal(target.ok, true);
    const mDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.absolutePath));
    const ed = await vscode.window.showTextDocument(mDoc, { preview: false });
    const pos = new vscode.Position(target.line - 1, target.column - 1);
    ed.selection = new vscode.Selection(pos, pos);
    report.jumpObserved = { file: path.basename(ed.document.uri.fsPath), line: ed.selection.active.line + 1, column: ed.selection.active.character + 1 };
    assert.equal(report.jumpObserved.line, 2);
    assert.equal(report.jumpObserved.column, 3);
  } catch (err) {
    report.errors.push(err instanceof Error ? err.stack || err.message : String(err));
    throw err;
  } finally {
    if (manager) manager.setPanelInactive();
    for (const d of disposables) try { d.dispose(); } catch (_) {}
    fs.writeFileSync(path.join(workspaceRoot, "js-host-result.json"), JSON.stringify(report, null, 2), "utf8");
  }
}

module.exports = { run };
