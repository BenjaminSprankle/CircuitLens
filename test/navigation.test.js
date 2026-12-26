const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough, buildAllFileWalkthroughs } = require("../src/walkthrough");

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
  assert.ok(html.includes('id="btn-wt-return"'));
  assert.ok(html.includes('id="btn-back"'));
  assert.ok(html.includes('id="btn-open-source"'));
  assert.ok(html.includes('id="circuit-svg"'));
  assert.ok(html.includes('id="location-banner"'));
  assert.ok(html.includes('id="btn-wire-mode"'));
  assert.ok(html.includes('id="btn-walkthrough"'));
  assert.ok(html.includes('id="btn-wt-mode"'));
  assert.ok(html.includes('id="btn-flow"'));
  assert.ok(html.includes('id="search-input"'));
  assert.ok(html.includes('id="minimap-svg"'));
  assert.ok(html.includes('id="walkthrough-card"'));
  assert.ok(html.includes("Static Analysis Notice"));
});

test("generates a generic walkthrough for any arbitrary Python codebase graph with honest entry evidence", () => {
  const arbitraryGraph = {
    workspaceRoot: "/any/repo",
    files: [
      {
        id: "server.py",
        path: "server.py",
        name: "server.py",
        docstring: "HTTP API entry point.",
        lineCount: 40,
        incomingFiles: [],
        entryInfo: { kind: "main_guard", mainGuardLine: 35, mainGuardCalls: ["serve"], entryLine: 35 },
        metrics: { classes: 0, functions: 2, dynamicRefs: 0, unresolvedRefs: 0, unresolvedImports: 0 },
        internal: { components: [{ kind: "entrypoint" }] },
      },
      {
        id: "auth.py",
        path: "auth.py",
        name: "auth.py",
        docstring: "",
        lineCount: 65,
        incomingFiles: ["server.py"],
        entryInfo: { kind: "library", entryLine: 1 },
        metrics: { classes: 1, functions: 3, dynamicRefs: 1, unresolvedRefs: 0, unresolvedImports: 0 },
        internal: { components: [] },
      },
      {
        id: "db.py",
        path: "db.py",
        name: "db.py",
        docstring: "Database session helpers.",
        lineCount: 80,
        incomingFiles: ["server.py", "auth.py"],
        entryInfo: { kind: "library", entryLine: 1 },
        metrics: { classes: 1, functions: 2, dynamicRefs: 0, unresolvedRefs: 0, unresolvedImports: 0 },
        internal: { components: [] },
      },
    ],
    workspaceEdges: [
      { id: "e1", source: "server.py", target: "auth.py", kind: "call", label: "call: verify_token" },
      { id: "e2", source: "server.py", target: "db.py", kind: "call", label: "call: get_session" },
      { id: "e3", source: "auth.py", target: "db.py", kind: "call", label: "call: load_user" },
    ],
  };

  const steps = buildWalkthrough(arbitraryGraph);
  // Path Overview + 3 key files + Full Picture recap = 5 steps
  assert.equal(steps.length, 5);
  assert.equal(steps[0].badge, "PATH OVERVIEW");
  assert.equal(steps[0].mode, "overview");
  assert.ok(steps[0].details.some((d) => d.label === "Possible Start" && d.filePath === "server.py" && d.line === 35));
  assert.equal(steps[1].badge, "POSSIBLE START");
  assert.equal(steps[1].fileId, "server.py");
  assert.equal(steps[2].fileId, "auth.py");
  assert.ok(steps[2].details.some((d) => d.label === "Static Boundary"));
  assert.equal(steps[3].badge, "SHARED CORE");
  assert.equal(steps[3].fileId, "db.py");
  assert.equal(steps[4].badge, "FULL PICTURE");
  assert.equal(steps[4].mode, "recap");

  const fullSteps = buildWalkthrough(arbitraryGraph, { mode: "full" });
  assert.equal(fullSteps.length, 5);
  assert.equal(fullSteps[0].tourMode, "full");
});

test("generates a file-layer walkthrough for any individual file (inputs, components, outputs, recap)", () => {
  const sampleFile = {
    id: "worker.py",
    path: "worker.py",
    name: "worker.py",
    docstring: "Processes incoming jobs.",
    lineCount: 50,
    internal: {
      inputs: [
        { id: "imp:1", name: "Queue", module: "queue", status: "external", line: 1 },
        { id: "imp:2", name: "Job", module: "models", targetFile: "models.py", status: "resolved", line: 2 },
      ],
      components: [
        { id: "cls:1", kind: "class", name: "Worker", bases: [], methods: [{ name: "run", args: ["self"], line: 10 }], line: 8, docstring: "Executes jobs." },
        { id: "fn:1", kind: "function", name: "start_worker", args: ["cfg"], returns: "None", line: 25, docstring: "Starts worker loop." },
      ],
      outputs: [
        { id: "out:1", name: "start_worker", symbolKind: "function", consumers: ["main.py"], line: 25 },
      ],
      edges: [
        { source: "imp:2", target: "cls:1", kind: "data", label: "data Job", status: "resolved", line: 10 },
        { source: "fn:1", target: "cls:1", kind: "call", label: "instantiates Worker()", status: "resolved", line: 27 },
        { source: "fn:1", target: "out:1", kind: "export", label: "exports start_worker", status: "resolved", line: 25 },
      ],
    },
  };

  const fileSteps = buildFileWalkthrough(sampleFile);
  // Overview + Inputs + Worker + start_worker + Outputs + Recap = 6 steps
  assert.equal(fileSteps.length, 6);
  assert.equal(fileSteps[0].badge, "FILE OVERVIEW");
  assert.equal(fileSteps[0].layer, "file");
  assert.equal(fileSteps[1].badge, "1. INPUTS");
  assert.deepEqual(fileSteps[1].focusIds, ["imp:1", "imp:2"]);
  assert.equal(fileSteps[2].badge, "CLASS");
  assert.equal(fileSteps[3].badge, "FUNCTION");
  assert.equal(fileSteps[4].badge, "3. OUTPUTS");
  assert.equal(fileSteps[5].badge, "FILE RECAP");

  const all = buildAllFileWalkthroughs({ files: [sampleFile] });
  assert.equal(all["worker.py"].length, 6);
});
