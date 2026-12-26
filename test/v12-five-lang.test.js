const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { LiveDiagnosticsManager } = require("../src/liveDiagnostics");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough, buildFunctionWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const PULSE_ROOT = path.join(EXTENSION_ROOT, "test", "manual", "TelemetryPulse");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function createFakeCppProvider(rootDir) {
  const makePos = (line, character) => ({ line, character });
  const makeUri = (rel) => ({ scheme: "file", fsPath: path.join(rootDir, rel) });
  return {
    SymbolKind: { Namespace: 2, Class: 4, Method: 5, Constructor: 8, Function: 11 },
    workspace: { isTrusted: true },
    extensions: { getExtension: () => null },
    commands: {
      async executeCommand(cmd, uriOrItem) {
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          const rel = path.relative(rootDir, uriOrItem.fsPath).replace(/\\/g, "/");
          if (rel === "native/include/pulse/dsp.hpp") {
            return [{
              name: "pulse::dsp", kind: 2,
              range: { start: makePos(3, 0), end: makePos(10, 1) },
              selectionRange: { start: makePos(3, 10), end: makePos(3, 20) },
              children: [
                { name: "accumulate_samples(const std::vector<double> &)", kind: 11, range: { start: makePos(5, 0), end: makePos(5, 58) }, selectionRange: { start: makePos(5, 7), end: makePos(5, 25) } },
                { name: "compute_rms(const std::vector<double> &)", kind: 11, range: { start: makePos(6, 0), end: makePos(6, 51) }, selectionRange: { start: makePos(6, 7), end: makePos(6, 18) } },
              ],
            }];
          }
          if (rel === "native/src/dsp.cpp") {
            return [{
              name: "pulse::dsp", kind: 2,
              range: { start: makePos(5, 0), end: makePos(31, 1) },
              selectionRange: { start: makePos(5, 10), end: makePos(5, 20) },
              children: [
                { name: "scale_bias(double, int)", kind: 11, range: { start: makePos(7, 0), end: makePos(9, 1) }, selectionRange: { start: makePos(7, 7), end: makePos(7, 17) } },
                { name: "scale_bias(double, double)", kind: 11, range: { start: makePos(11, 0), end: makePos(13, 1) }, selectionRange: { start: makePos(11, 7), end: makePos(11, 17) } },
                { name: "accumulate_samples(const std::vector<double> &)", kind: 11, range: { start: makePos(15, 0), end: makePos(21, 1) }, selectionRange: { start: makePos(15, 7), end: makePos(15, 25) } },
                { name: "compute_rms(const std::vector<double> &)", kind: 11, range: { start: makePos(23, 0), end: makePos(30, 1) }, selectionRange: { start: makePos(23, 7), end: makePos(23, 18) } },
              ],
            }];
          }
          return [];
        }
        if (cmd === "vscode.executeDefinitionProvider") {
          const rel = path.relative(rootDir, uriOrItem.fsPath).replace(/\\/g, "/");
          if (rel === "native/include/pulse/dsp.hpp") {
            return [{
              targetUri: makeUri("native/src/dsp.cpp"),
              targetRange: { start: makePos(15, 0), end: makePos(21, 1) },
              targetSelectionRange: { start: makePos(15, 7), end: makePos(15, 25) },
            }];
          }
          return [];
        }
        return [];
      },
    },
  };
}

test("TelemetryPulse 5-language workspace: unified Python + C++ + JS/MJS/CJS + HTML + CSS, real links, zero decoys/name-guesses, diagnostics, F5 & nav", async () => {
  const graph = await analyzeWorkspace(PULSE_ROOT, {
    extensionRoot: EXTENSION_ROOT,
    vscode: createFakeCppProvider(PULSE_ROOT),
  });

  assert.deepEqual(graph.languages, ["python", "cpp", "javascript", "html", "css"]);
  assert.equal(graph.executedTargetCode, false);

  const edgeKeys = new Set(graph.workspaceEdges.map((e) => `${e.kind}:${e.source}->${e.target}`));

  // 1. Python links + Python->C++ pybind11 + Python->HTML resource link
  assert.ok(edgeKeys.has("import:py/pulse_cli.py->py/pipeline.py"));
  assert.ok(edgeKeys.has("call:py/pulse_cli.py->py/pipeline.py"));
  assert.ok(edgeKeys.has("import:py/pipeline.py->py/native_bridge.py"));
  assert.ok(edgeKeys.has("call:py/native_bridge.py->native/src/dsp.cpp"), "pybind11 call to pulse::dsp");
  assert.ok(edgeKeys.has("resource:py/pulse_cli.py->web/dashboard.html"), "Path(__file__) resource link");

  // 2. C++ #include links
  assert.ok(edgeKeys.has("import:native/src/dsp.cpp->native/include/pulse/dsp.hpp"));
  assert.ok(edgeKeys.has("import:native/src/bindings.cpp->native/include/pulse/dsp.hpp"));

  // 3. HTML <-> CSS + HTML <-> HTML nav + HTML <script> <-> JS/CJS/MJS
  assert.ok(edgeKeys.has("stylesheet:web/dashboard.html->web/styles/theme.css"));
  assert.ok(edgeKeys.has("navigation:web/dashboard.html->web/reports.html"));
  assert.ok(edgeKeys.has("navigation:web/reports.html->web/dashboard.html"));
  assert.ok(edgeKeys.has("css_import:web/styles/theme.css->web/styles/tokens.css"));
  assert.ok(edgeKeys.has("css_import:web/styles/tokens.css->web/styles/cycle_b.css"));
  assert.ok(edgeKeys.has("css_import:web/styles/cycle_b.css->web/styles/tokens.css"));
  assert.ok(edgeKeys.has("script_ref:web/dashboard.html->web/js/dashboard_app.js"));
  assert.ok(edgeKeys.has("script_ref:web/dashboard.html->web/js/legacy_bridge.cjs"));
  assert.ok(edgeKeys.has("script_ref:web/reports.html->web/js/reports_view.mjs"));

  // 4. JS/MJS/CJS imports, aliases (#pulse-shared/*, @metrics/*), CJS interop, re-exports, calls, cycles
  assert.ok(edgeKeys.has("import:web/js/dashboard_app.js->web/js/shared/bus.mjs"));
  assert.ok(edgeKeys.has("import:web/js/dashboard_app.js->web/js/metrics/calculator.mjs"));
  assert.ok(edgeKeys.has("import:web/js/dashboard_app.js->web/js/legacy_bridge.cjs"));
  assert.ok(edgeKeys.has("call:web/js/dashboard_app.js->web/js/shared/bus.mjs"));
  assert.ok(edgeKeys.has("call:web/js/dashboard_app.js->web/js/metrics/calculator.mjs"));
  assert.ok(edgeKeys.has("call:web/js/dashboard_app.js->web/js/legacy_bridge.cjs"));
  assert.ok(edgeKeys.has("import:web/js/reports_view.mjs->web/js/cycle_a.mjs"));
  assert.ok(edgeKeys.has("import:web/js/cycle_a.mjs->web/js/cycle_b.mjs"));
  assert.ok(edgeKeys.has("import:web/js/cycle_b.mjs->web/js/cycle_a.mjs"));

  // 5. Decoys & NO name-based cross-language guessing!
  assert.equal(graph.workspaceEdges.some((e) => e.target.includes("decoy") || e.source.includes("decoy")), false, "Zero decoy edges");
  assert.equal(graph.workspaceEdges.some((e) => e.target === "web/unused_page.html"), false, "Unlinked HTML decoy untouched");
  assert.equal(graph.workspaceEdges.some((e) => e.source === "py/f5_exception_demo.py" || e.target === "py/f5_exception_demo.py"), false, "F5 Python demo isolated");
  assert.equal(graph.workspaceEdges.some((e) => e.source === "web/js/f5_js_exception_demo.js" || e.target === "web/js/f5_js_exception_demo.js"), false, "F5 JS demo isolated");

  const decoyCss = graph.files.find((f) => f.id === "web/styles/decoy.css");
  assert.equal(decoyCss.metrics.linkedByHtml, 0);
  assert.equal(decoyCss.metrics.matchedElements, 0);

  // Unknown/dynamic calls present in JS, Python, and C++
  const dashJs = graph.files.find((f) => f.id === "web/js/dashboard_app.js");
  assert.ok(dashJs.unknownCalls.some((u) => u.category === "dynamic" && /handlers/.test(u.expression)));
  assert.ok(dashJs.unknownCalls.some((u) => u.category === "unresolved" && /probeHardwareBus/.test(u.expression)));
  const pyPipe = graph.files.find((f) => f.id === "py/pipeline.py");
  assert.ok(pyPipe.unknownCalls.some((u) => u.category === "dynamic" && /dynamic_hook/.test(u.expression)));

  // 6. 3-level walkthroughs on 5-language workspace
  for (const lvl of ["beginner", "developer", "expert"]) {
    const wsTour = buildWalkthrough(graph, { mode: "quick", level: lvl });
    assert.ok(wsTour.length >= 4);
    const fTour = buildFileWalkthrough(dashJs, null, { level: lvl, graph });
    assert.ok(fTour.length >= 3);
    const startDashFn = dashJs.callables.find((c) => c.name === "startDashboard");
    const cTour = buildFunctionWalkthrough(dashJs, startDashFn.id, graph, { level: lvl });
    assert.ok(cTour.length >= 2);
  }

  // 7. Diagnostics, Python debugpy F5 exception, JS pwa-node F5 exception, and navigation
  const nav = new NavigationState(graph);
  const patches = [];
  const mgr = new LiveDiagnosticsManager({ vscode: { languages: { getDiagnostics: () => [] } }, coalesceMs: 0, onPatch: (p) => patches.push(p) });
  mgr.attachGraph(graph, nav, 1);

  const pyDbg = mgr.createTrackerForSession({ id: "py-f5", type: "debugpy" });
  pyDbg.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } });
  pyDbg.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
  pyDbg.onDidSendMessage({
    type: "response", request_seq: 1, command: "stackTrace", success: true,
    body: { stackFrames: [{ name: "divide_telemetry", source: { path: path.join(PULSE_ROOT, "py/f5_exception_demo.py") }, line: 6, column: 9 }] },
  });
  await new Promise((r) => setTimeout(r, 25));
  const pyExc = patches.at(-1)?.changedFiles?.["py/f5_exception_demo.py"] || [];
  assert.equal(pyExc.length, 1);
  assert.equal(pyExc[0].originKind, "debugger");

  const jsDbg = mgr.createTrackerForSession({ id: "js-f5", type: "pwa-node" });
  jsDbg.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } });
  jsDbg.onWillReceiveMessage({ type: "request", seq: 2, command: "stackTrace", arguments: { threadId: 1 } });
  jsDbg.onDidSendMessage({
    type: "response", request_seq: 2, command: "stackTrace", success: true,
    body: { stackFrames: [{ name: "divideSignal", source: { path: path.join(PULSE_ROOT, "web/js/f5_js_exception_demo.js") }, line: 4, column: 5 }] },
  });
  await new Promise((r) => setTimeout(r, 25));
  const jsExc = patches.at(-1)?.changedFiles?.["web/js/f5_js_exception_demo.js"] || [];
  assert.equal(jsExc.length, 1);
  assert.equal(jsExc[0].originKind, "debugger");
  assert.equal(jsExc[0].adapterType, "pwa-node");

  mgr.setPanelInactive();
  assert.equal(nav.openFile("web/js/dashboard_app.js").ok, true);
  assert.equal(nav.resolveSourceLocation("web/js/dashboard_app.js", 16, 5).ok, true);
});

test(
  "real headless Edge renders TelemetryPulse 5-language map, filters, badges, Simple/Detailed unknown wires, Hierarchy, and timing/memory",
  { skip: !fs.existsSync(EDGE_PATH) ? "Microsoft Edge not installed" : false },
  async () => {
    const edgeDir = makeTempDir("cl-pulse-edge-");
    try {
      const mem0 = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      const graph = await analyzeWorkspace(PULSE_ROOT, {
        extensionRoot: EXTENSION_ROOT,
        vscode: createFakeCppProvider(PULSE_ROOT),
      });
      const scanMs = performance.now() - t0;
      const memMb = (process.memoryUsage().heapUsed - mem0) / (1024 * 1024);
      assert.ok(scanMs < 5000, `5-language scan took too long: ${scanMs.toFixed(1)}ms`);
      assert.ok(memMb < 80, `5-language scan heap delta too large: ${memMb.toFixed(1)}MB`);

      const nonce = "pulse5lang";
      const mediaUri = (name) => pathToFileURL(path.join(EXTENSION_ROOT, "media", name)).href;
      let html = buildWebviewHtml({
        cspSource: "'self'",
        styleUri: mediaUri("circuit.css"),
        layoutUri: mediaUri("layout.js"),
        traceUri: mediaUri("dataflowTrace.js"),
        presentationUri: mediaUri("presentation.js"),
        scriptUri: mediaUri("circuit.js"),
        nonce,
      });
      html = html.replace(
        `<script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`,
        `<script nonce="${nonce}">window.__posted=[]; window.acquireVsCodeApi=()=>({postMessage:m=>window.__posted.push(m),getState:()=>null,setState:()=>{}});</script>
         <script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`
      );
      const payload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph,
        navigation: new NavigationState(graph).getSnapshot(),
        walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
      };
      html = html.replace("</body>", `<script nonce="${nonce}">
window.addEventListener("load", () => setTimeout(() => {
  const out = {};
  window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(payload).replace(/</g, "\\u003c")} }));
  out.visibleLangBtns = Array.from(document.querySelectorAll("#lang-filter-bar [data-lang-filter]:not(.hidden)")).map((b) => b.dataset.langFilter);
  out.allChips = document.querySelectorAll("#circuit-svg .chip-group").length;
  out.badges = Array.from(new Set(Array.from(document.querySelectorAll("#circuit-svg .chip-lang-text")).map((t) => t.textContent)));
  out.simpleUnknownHidden = Array.from(document.querySelectorAll("#circuit-svg .unknown-wire-group")).every((el) => getComputedStyle(el).display === "none");

  document.querySelector('#lang-filter-bar [data-lang-filter="javascript"]').click();
  out.jsFilteredChips = document.querySelectorAll("#circuit-svg .chip-group").length;
  document.querySelector('#lang-filter-bar [data-lang-filter="all"]').click();

  document.getElementById("btn-view").click();
  document.getElementById("btn-wire-mode").click();
  out.detailedUnknownVisible = Array.from(document.querySelectorAll("#circuit-svg .unknown-wire-group")).some((el) => getComputedStyle(el).display !== "none");

  document.getElementById("tab-hierarchy").click();
  document.getElementById("btn-hier-collapse-all").click();
  out.hierText = document.getElementById("hierarchy-tree")?.textContent || "";

  const el = document.createElement("pre");
  el.id = "edge-pulse-out";
  el.textContent = JSON.stringify(out);
  document.body.appendChild(el);
}, 120));
</script></body>`);
      const htmlPath = path.join(edgeDir, "test.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      const dom = execFileSync(
        EDGE_PATH,
        ["--headless", "--disable-gpu", `--user-data-dir=${path.join(edgeDir, "prof")}`, "--virtual-time-budget=3500", "--dump-dom", pathToFileURL(htmlPath).href],
        { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
      );
      const res = JSON.parse(dom.match(/<pre id="edge-pulse-out">([\s\S]*?)<\/pre>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
      assert.deepEqual(res.visibleLangBtns, ["all", "python", "cpp", "javascript", "html", "css"]);
      assert.ok(res.allChips >= 20);
      assert.ok(res.badges.includes("PY") && res.badges.includes("C++") && res.badges.includes("JS") && res.badges.includes("MJS") && res.badges.includes("CJS") && res.badges.includes("HTML") && res.badges.includes("CSS"));
      assert.equal(res.simpleUnknownHidden, true);
      assert.equal(res.detailedUnknownVisible, true);
      assert.ok(res.jsFilteredChips >= 7 && res.jsFilteredChips < res.allChips);
      assert.ok(res.hierText.includes("CYCLE") && res.hierText.includes("UNKNOWN"));
    } finally {
      fs.rmSync(edgeDir, { recursive: true, force: true });
    }
  }
);
