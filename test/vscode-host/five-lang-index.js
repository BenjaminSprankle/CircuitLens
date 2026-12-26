const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function run() {
  const vscode = require("vscode");
  const extensionRoot = path.resolve(__dirname, "..", "..");
  const { analyzeWorkspace } = require(path.join(extensionRoot, "src", "analyzerRunner"));
  const { NavigationState } = require(path.join(extensionRoot, "src", "navigationState"));

  const folders = vscode.workspace.workspaceFolders;
  assert.ok(folders && folders.length > 0, "Expected TelemetryPulse workspace folder");
  const workspaceRoot = folders[0].uri.fsPath;
  const outPath = process.env.CIRCUITLENS_HOST_REPORT_PATH;
  assert.ok(outPath, "Expected CIRCUITLENS_HOST_REPORT_PATH");

  const report = {
    vscodeVersion: vscode.version,
    isTrusted: vscode.workspace.isTrusted,
    languages: [],
    fileCount: 0,
    edgeCount: 0,
    jsStatus: null,
    cppStatus: null,
    jsProviderSymbolsFiles: 0,
    navOk: false,
    errors: [],
  };

  try {
    const jsDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(workspaceRoot, "web/js/dashboard_app.js")));
    await vscode.window.showTextDocument(jsDoc, { preview: false });

    const graph = await analyzeWorkspace(workspaceRoot, { extensionRoot, vscode, providerWaitMs: 6000 });
    report.languages = graph.languages || [];
    report.fileCount = (graph.files || []).length;
    report.edgeCount = (graph.workspaceEdges || []).length;
    report.jsStatus = graph.jsStatus || null;
    report.cppStatus = graph.cppStatus || null;
    report.jsProviderSymbolsFiles = graph.jsStatus?.providerSymbolsFiles || 0;

    assert.deepEqual(report.languages, ["python", "cpp", "javascript", "html", "css"]);
    assert.ok(report.fileCount >= 22);
    assert.ok(report.edgeCount >= 18);
    if (vscode.workspace.isTrusted !== false) {
      assert.ok(report.jsProviderSymbolsFiles >= 5, "Expected real VS Code JS DocumentSymbols across TelemetryPulse JS/MJS/CJS files");
    }

    const nav = new NavigationState(graph);
    const target = nav.resolveSourceLocation("web/js/dashboard_app.js", 16, 5);
    assert.equal(target.ok, true);
    const ed = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(target.absolutePath)), { preview: false });
    const pos = new vscode.Position(target.line - 1, target.column - 1);
    ed.selection = new vscode.Selection(pos, pos);
    report.navOk = ed.selection.active.line + 1 === 16 && ed.selection.active.character + 1 === 5;
    assert.equal(report.navOk, true);
  } catch (err) {
    report.errors.push(err instanceof Error ? err.stack || err.message : String(err));
    throw err;
  } finally {
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  }
}

module.exports = { run };
