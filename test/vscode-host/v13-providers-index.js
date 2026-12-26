const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function run() {
  const vscode = require("vscode");
  const extensionRoot = path.resolve(__dirname, "..", "..");
  const { analyzeWorkspace } = require(path.join(extensionRoot, "src", "analyzerRunner"));
  const { LiveDiagnosticsManager } = require(path.join(extensionRoot, "src", "liveDiagnostics"));
  const { NavigationState } = require(path.join(extensionRoot, "src", "navigationState"));
  const { ProviderRuntime } = require(path.join(extensionRoot, "src", "providerRuntime"));

  const folders = vscode.workspace.workspaceFolders;
  assert.ok(folders && folders.length > 0, "Expected workspace folder");
  const workspaceRoot = folders[0].uri.fsPath;
  const scenario = process.env.CIRCUITLENS_V13_SCENARIO || "all-enabled";
  const reportPath = process.env.CIRCUITLENS_V13_REPORT_PATH;
  assert.ok(reportPath, "Expected CIRCUITLENS_V13_REPORT_PATH");

  const report = {
    scenario,
    vscodeVersion: vscode.version,
    isTrusted: vscode.workspace.isTrusted,
    languages: [],
    disabledLanguages: [],
    fileCount: 0,
    edgeCount: 0,
    pyStatus: null,
    cppStatus: null,
    jsStatus: null,
    webStatus: null,
    pyUnknowns: [],
    htmlResourceCoverage: null,
    cssSelectorCoverage: null,
    slowProbeState: null,
    diagExcludedDisabled: null,
    dapExcludedDisabled: null,
    errors: [],
  };

  let manager = null;
  try {
    // Open active files so language servers attach cleanly
    for (const rel of ["py/app.py", "web/app.js", "web/index.html", "web/style.css", "native/ops.cpp"]) {
      const abs = path.join(workspaceRoot, rel);
      if (fs.existsSync(abs)) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
        await vscode.window.showTextDocument(doc, { preview: false });
      }
    }

    const runtime = new ProviderRuntime({ vscode });
    const graph = await analyzeWorkspace(workspaceRoot, {
      extensionRoot,
      vscode,
      providerRuntime: runtime,
      enforceProviderReadiness: true,
      activeFileRel: "py/app.py",
      providerWaitMs: 6000,
    });

    report.languages = graph.languages || [];
    report.disabledLanguages = (graph.disabledLanguages || []).map((d) => ({
      language: d.language,
      state: d.state,
      message: d.message,
    }));
    report.fileCount = (graph.files || []).length;
    report.edgeCount = (graph.workspaceEdges || []).length;
    report.pyStatus = graph.pyStatus || null;
    report.cppStatus = graph.cppStatus || null;
    report.jsStatus = graph.jsStatus || null;
    report.webStatus = graph.webStatus || null;

    if (scenario === "all-enabled") {
      assert.deepEqual(report.languages, ["python", "cpp", "javascript", "html", "css"]);
      assert.equal(report.disabledLanguages.length, 0);

      const pyApp = graph.files.find((f) => f.id === "py/app.py");
      report.pyUnknowns = (pyApp?.unknownCalls || []).map((u) => u.expression);
      // Pylance resolves helper.run_step / svc.compute(x) and .pyi stub
      assert.ok(graph.workspaceEdges.some((e) => e.source === "py/app.py" && e.target === "py/helper.py"));

      const htmlFile = graph.files.find((f) => f.id === "web/index.html");
      const cssFile = graph.files.find((f) => f.id === "web/style.css");
      report.htmlResourceCoverage = htmlFile?.webMeta?.resourceCoverage || null;
      report.cssSelectorCoverage = cssFile?.webMeta?.selectorCoverage || null;
      report.cssResourceCoverage = cssFile?.webMeta?.resourceCoverage || null;
      assert.ok((htmlFile?.webMeta?.providerSymbolsCount || 0) >= 1, "Expected VS Code HTML DocumentSymbolProvider results");
      assert.ok((cssFile?.webMeta?.providerSymbolsCount || 0) >= 1, "Expected VS Code CSS DocumentSymbolProvider results");
      // DocumentLinkProvider may return 0 if HTML/CSS server link resolution is still settling on cold launch,
      // while static + safe workspace resource coverage always captures local assets cleanly.
      assert.ok((htmlFile?.webMeta?.resourceCoverage?.resolvedLocal || 0) >= 3);
      assert.ok((cssFile?.webMeta?.resourceCoverage?.resolvedLocal || 0) >= 1);
      assert.ok((cssFile?.webMeta?.selectorCoverage?.matchedRules || 0) >= 1);

      const emptyProbe = await runtime.evaluateLanguageReadiness("python", ["py/empty_only.py"], workspaceRoot, {
        providerWaitMs: 1000,
      });
      report.emptyProbe = emptyProbe;
      assert.equal(emptyProbe.ready, true);
      assert.equal(emptyProbe.emptyValid, true);

      // Verify slow/tight-timeout probe case handles timeout cleanly without throwing
      const tightRuntime = new ProviderRuntime({ vscode, callTimeoutMs: 1 });
      const slowRes = await tightRuntime.evaluateLanguageReadiness("python", ["py/app.py"], workspaceRoot, {
        providerWaitMs: 0,
        callTimeoutMs: 1,
      });
      report.slowProbeState = slowRes.state;
      assert.ok(["ready", "indexing"].includes(slowRes.state));
    } else if (scenario === "selective-disabled") {
      // Python ("python.languageServer": "None") & C++ ("C_Cpp.intelliSenseEngine": "Disabled") disabled; JS/HTML/CSS retained
      assert.equal(report.languages.includes("python"), false, "Python must be disabled");
      assert.equal(report.languages.includes("cpp"), false, "C++ must be disabled");
      assert.ok(report.languages.includes("javascript"));
      assert.ok(report.languages.includes("html"));
      assert.ok(report.languages.includes("css"));
      assert.equal(graph.files.some((f) => f.language === "python" || f.language === "cpp"), false);
      assert.equal(
        graph.workspaceEdges.some((e) => e.source.endsWith(".py") || e.target.endsWith(".py") || e.source.endsWith(".cpp") || e.target.endsWith(".cpp")),
        false,
        "Disabled languages must have zero links"
      );

      const nav = new NavigationState(graph);
      const patches = [];
      manager = new LiveDiagnosticsManager({
        vscode: {
          languages: {
            getDiagnostics: () => [
              [vscode.Uri.file(path.join(workspaceRoot, "py/app.py")), [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 3), "Py err", vscode.DiagnosticSeverity.Error)]],
              [vscode.Uri.file(path.join(workspaceRoot, "web/app.js")), [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 3), "JS err", vscode.DiagnosticSeverity.Error)]],
            ],
          },
        },
        coalesceMs: 0,
        onPatch: (p) => patches.push(p),
      });
      const initDiag = manager.attachGraph(graph, nav, 1);
      report.diagExcludedDisabled =
        !initDiag.diagnostics.some((d) => d.file === "py/app.py") &&
        initDiag.diagnostics.some((d) => d.file === "web/app.js");
      assert.equal(report.diagExcludedDisabled, true);

      const pyTracker = manager.createTrackerForSession({ id: "py-dbg", type: "debugpy" });
      const jsTracker = manager.createTrackerForSession({ id: "js-dbg", type: "pwa-node" });
      report.dapExcludedDisabled =
        typeof pyTracker.onDidSendMessage !== "function" &&
        typeof jsTracker.onDidSendMessage === "function";
      assert.equal(report.dapExcludedDisabled, true);
    } else if (scenario === "untrusted") {
      assert.equal(vscode.workspace.isTrusted, false);
      assert.equal(report.languages.includes("python"), false, "Python disabled in Restricted Mode");
      assert.equal(report.languages.includes("cpp"), false, "C++ disabled in Restricted Mode");
      assert.equal(report.languages.includes("javascript"), false, "JS disabled in Restricted Mode");
      assert.ok(report.disabledLanguages.some((d) => d.language === "python" && d.state === "untrusted"));
      assert.ok(report.disabledLanguages.some((d) => d.language === "cpp" && d.state === "untrusted"));
      assert.ok(report.disabledLanguages.some((d) => d.language === "javascript" && d.state === "untrusted"));
    }
  } catch (err) {
    report.errors.push(err instanceof Error ? err.stack || err.message : String(err));
    throw err;
  } finally {
    if (manager) manager.setPanelInactive();
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
  }
}

module.exports = { run };
