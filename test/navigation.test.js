const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");


function makeSampleGraph() {
  return {
    workspaceRoot: path.resolve(__dirname, "..", "sample-project"),
    files: [
      { id: "main.py", path: "main.py", name: "main.py" },
      { id: "pipeline/transform.py", path: "pipeline/transform.py", name: "transform.py" },
      { id: "models.py", path: "models.py", name: "models.py" },
    ],
    workspaceEdges: [],
  };
}

test("navigates between workspace map and file internal view with breadcrumbs and history", () => {
  const nav = new NavigationState(makeSampleGraph());

  assert.equal(nav.view, "workspace");
  assert.equal(nav.activeFileId, null);
  assert.deepEqual(nav.getBreadcrumbs(), [
    { label: "Workspace Map", view: "workspace", fileId: null },
  ]);

  const r1 = nav.openFile("pipeline/transform.py");
  assert.equal(r1.ok, true);
  assert.equal(nav.view, "file");
  assert.equal(nav.activeFileId, "pipeline/transform.py");
  assert.equal(nav.getBreadcrumbs().length, 2);
  assert.equal(nav.getBreadcrumbs()[1].label, "pipeline/transform.py");

  const r2 = nav.openFile("models.py");
  assert.equal(r2.ok, true);
  assert.equal(nav.activeFileId, "models.py");

  nav.goBack();
  assert.equal(nav.view, "file");
  assert.equal(nav.activeFileId, "pipeline/transform.py");

  nav.goBack();
  assert.equal(nav.view, "workspace");
  assert.equal(nav.activeFileId, null);

  nav.openFile("main.py");
  nav.openFile("models.py");
  nav.goToWorkspace();
  assert.equal(nav.view, "workspace");
  assert.equal(nav.activeFileId, null);
});

test("rejects unknown file IDs without corrupting current navigation state", () => {
  const nav = new NavigationState(makeSampleGraph());
  const bad = nav.openFile("does_not_exist.py");
  assert.equal(bad.ok, false);
  assert.equal(nav.view, "workspace");
  assert.equal(nav.activeFileId, null);
});

test("resolves source locations safely inside workspace and blocks path traversal", () => {
  const graph = makeSampleGraph();
  const nav = new NavigationState(graph);

  const valid = nav.resolveSourceLocation("pipeline/transform.py", 14);
  assert.equal(valid.ok, true);
  assert.equal(valid.line, 14);
  assert.equal(valid.absolutePath, path.resolve(graph.workspaceRoot, "pipeline/transform.py"));

  const clamped = nav.resolveSourceLocation("main.py", -5);
  assert.equal(clamped.ok, true);
  assert.equal(clamped.line, 1);

  const traversal = nav.resolveSourceLocation("../package.json", 1);
  assert.equal(traversal.ok, false);
});

test("toggles link status filters and builds CSP-hardened webview HTML", () => {
  const nav = new NavigationState(makeSampleGraph());
  assert.equal(nav.filters.dynamic, true);
  nav.toggleFilter("dynamic");
  assert.equal(nav.filters.dynamic, false);

  const html = buildWebviewHtml({
    cspSource: "vscode-webview://test",
    styleUri: "vscode-webview://test/circuit.css",
    layoutUri: "vscode-webview://test/layout.js",
    traceUri: "vscode-webview://test/dataflowTrace.js",
    presentationUri: "vscode-webview://test/presentation.js",
    scriptUri: "vscode-webview://test/circuit.js",
    nonce: "testnonce123",
  });

  assert.ok(html.includes("nonce-testnonce123"));
  assert.match(html, /nonce="testnonce123" src="vscode-webview:\/\/test\/layout.js"[\s\S]*nonce="testnonce123" src="vscode-webview:\/\/test\/dataflowTrace.js"[\s\S]*nonce="testnonce123" src="vscode-webview:\/\/test\/presentation.js"[\s\S]*nonce="testnonce123" src="vscode-webview:\/\/test\/circuit.js"/);
  assert.ok(html.includes('id="level-switch"'));
  assert.ok(!html.includes('id="btn-wt-return"'));
  assert.ok(html.includes('id="btn-back"'));
  assert.ok(html.includes('id="btn-open-source"'));
  assert.ok(html.includes('id="circuit-svg"'));
  assert.ok(html.includes('id="location-banner"'));
  assert.ok(html.includes('id="btn-wire-mode"'));
  assert.ok(!html.includes('id="btn-walkthrough"'));
  assert.ok(!html.includes('id="btn-wt-mode"'));
  assert.ok(html.includes('id="btn-flow"'));
  assert.ok(html.includes('id="search-input"'));
  assert.ok(html.includes('id="minimap-svg"'));
  assert.ok(!html.includes('id="walkthrough-card"'));
  assert.ok(html.includes("Static Analysis Notice"));
});


test("retired tour controls are absent from the webview", () => {
  const html=buildWebviewHtml({cspSource:"test",nonce:"test"});
  for (const id of ["btn-walkthrough","walkthrough-card","btn-wt-mode","btn-wt-return"]) {
    assert.ok(!html.includes('id="'+id+'"'));
  }
});
