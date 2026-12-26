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
  assert.ok(folders && folders.length > 0, "Expected C++ fixture workspace folder");
  const workspaceRoot = folders[0].uri.fsPath;
  const cpptools = vscode.extensions.getExtension("ms-vscode.cpptools");
  const report = {
    vscodeVersion: vscode.version,
    isTrusted: vscode.workspace.isTrusted,
    cpptoolsPresent: Boolean(cpptools),
    cpptoolsActive: Boolean(cpptools && cpptools.isActive),
    blockedByTrustForCpptools: vscode.workspace.isTrusted === false && !cpptools,
    languages: [],
    cppStatus: null,
    fileCount: 0,
    includeEdges: 0,
    callEdges: 0,
    editorDiagMapped: false,
    jumpObserved: null,
    errors: [],
  };

  const disposables = [];
  let manager = null;
  try {
    const graph = await analyzeWorkspace(workspaceRoot, { extensionRoot, vscode, providerWaitMs: 6000 });
    report.languages = graph.languages || [];
    report.cppStatus = graph.cppStatus || null;
    report.fileCount = (graph.files || []).length;
    report.includeEdges = (graph.workspaceEdges || []).filter((e) => e.kind === "import").length;
    report.callEdges = (graph.workspaceEdges || []).filter((e) => e.kind === "call").length;
    if (report.blockedByTrustForCpptools) {
      assert.deepEqual(report.languages, []);
      assert.equal(report.fileCount, 0);
      assert.equal(report.callEdges, 0);
      assert.ok((graph.disabledLanguages || []).some((d) => d.language === "cpp"));
      return;
    }
    assert.deepEqual(report.languages, ["cpp"]);
    assert.equal(report.fileCount, 3);
    assert.ok(report.includeEdges >= 2);

    const nav = new NavigationState(graph);
    const patches = [];
    manager = new LiveDiagnosticsManager({ vscode, coalesceMs: 20, onPatch: (p) => patches.push(p) });
    disposables.push(vscode.languages.onDidChangeDiagnostics((ev) => manager.handleDiagnosticsChange(ev)));
    manager.attachGraph(graph, nav, 1);

    const diagCol = vscode.languages.createDiagnosticCollection("circuitlens-cpp-host");
    disposables.push(diagCol);
    diagCol.set(vscode.Uri.file(path.join(workspaceRoot, "math_ops.cpp")), [
      new vscode.Diagnostic(new vscode.Range(new vscode.Position(5, 4), new vscode.Position(5, 13)), "Synthetic C++ host diagnostic", vscode.DiagnosticSeverity.Error),
    ]);
    for (let i = 0; i < 120 && !patches.some((p) => (p.changedFiles["math_ops.cpp"] || []).length === 1); i += 1) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(patches.some((p) => (p.changedFiles["math_ops.cpp"] || []).length === 1));
    report.editorDiagMapped = true;

    const target = nav.resolveSourceLocation("math_ops.cpp", 6, 5);
    assert.equal(target.ok, true);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.absolutePath));
    const ed = await vscode.window.showTextDocument(doc, { preview: false });
    const pos = new vscode.Position(target.line - 1, target.column - 1);
    ed.selection = new vscode.Selection(pos, pos);
    report.jumpObserved = { file: path.basename(ed.document.uri.fsPath), line: ed.selection.active.line + 1, column: ed.selection.active.character + 1 };
    assert.equal(report.jumpObserved.line, 6);
    assert.equal(report.jumpObserved.column, 5);
  } catch (err) {
    report.errors.push(err instanceof Error ? err.stack || err.message : String(err));
    throw err;
  } finally {
    if (manager) manager.setPanelInactive();
    for (const d of disposables) try { d.dispose(); } catch (_) {}
    fs.writeFileSync(path.join(workspaceRoot, "cpp-host-result.json"), JSON.stringify(report, null, 2), "utf8");
  }
}

module.exports = { run };
