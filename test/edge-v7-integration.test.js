const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");

const { buildWebviewHtml } = require("../src/webviewHtml");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

function createTinyInterconnectedProject(dir) {
  fs.mkdirSync(path.join(dir, "ops"), { recursive: true });
  fs.mkdirSync(path.join(dir, "shared"), { recursive: true });
  fs.mkdirSync(path.join(dir, "utils"), { recursive: true });

  fs.writeFileSync(path.join(dir, "ops", "__init__.py"), "", "utf8");
  fs.writeFileSync(path.join(dir, "shared", "__init__.py"), "", "utf8");
  fs.writeFileSync(path.join(dir, "utils", "__init__.py"), "", "utf8");

  fs.writeFileSync(
    path.join(dir, "shared", "leaf.py"),
    [
      "def finish(v):",
      "    return str(v)",
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "ops", "alpha.py"),
    [
      "from shared.leaf import finish",
      "",
      "def step_a(x):",
      "    return finish(x + 1)",
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "ops", "beta.py"),
    [
      "from shared.leaf import finish",
      "",
      "def step_b(x):",
      "    return finish(x * 2)",
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "utils", "extra.py"),
    [
      "def unused_fn(z):",
      "    return z",
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "main.py"),
    [
      "from ops.alpha import step_a",
      "from ops.beta import step_b",
      "",
      "def rec_b(n):",
      "    return 0 if n <= 0 else rec_a(n - 1)",
      "",
      "def rec_a(n):",
      "    return rec_b(n)",
      "",
      "def dispatch(mode, cb, handlers):",
      "    if mode == 'a':",
      "        val = step_a(1)",
      "    elif mode == 'b':",
      "        val = step_b(2)",
      "    else:",
      "        val = rec_a(1)",
      "    cb.missing()",
      "    handlers[mode](val)",
      "    return val",
      "",
      "if __name__ == '__main__':",
      "    dispatch('a', None, {})",
      "",
    ].join("\n"),
    "utf8"
  );
}

async function recordRealExtensionMessages(workspaceRoot) {
  const entry = require.resolve("../extension");
  const load = createRequire(entry);
  const Module = load("module");
  const origLoad = Module._load;

  const commands = {};
  const recorded = [];
  const diagListeners = [];
  const trackerFactories = {};
  const diagEntries = new Map();
  let maxFilesSetting = 250;
  let panelReceive = null;
  let panelDispose = null;

  const makeUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });

  const panel = {
    viewColumn: 2,
    webview: {
      asWebviewUri: (u) => u,
      cspSource: "vscode-webview://test",
      postMessage: (msg) => {
        recorded.push(JSON.parse(JSON.stringify(msg)));
      },
      onDidReceiveMessage: (fn) => { panelReceive = fn; },
    },
    reveal() {},
    onDidDispose: (fn) => { panelDispose = fn; },
  };

  const vscodeMock = {
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Range: class { constructor(start, end) { this.start = start; this.end = end; } },
    Selection: class { constructor(anchor, active) { this.anchor = anchor; this.active = active; } },
    TextEditorRevealType: { InCenter: 2 },
    commands: { registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; } },
    workspace: {
      workspaceFolders: [{ uri: makeUri(workspaceRoot), name: path.basename(workspaceRoot) }],
      textDocuments: [],
      getConfiguration: () => ({
        get: (key, fallback) => (key === "maxFiles" ? maxFilesSetting : fallback),
      }),
      onDidChangeTextDocument: () => ({ dispose() {} }),
      onDidDeleteFiles: () => ({ dispose() {} }),
      openTextDocument: async (uri) => ({ uri, lineCount: 50, lineAt: () => ({ text: "" }) }),
    },
    languages: {
      getDiagnostics: (uri) => {
        if (uri !== undefined) {
          const target = (uri.fsPath || "").toLowerCase();
          for (const [k, v] of diagEntries.entries()) {
            if ((k.fsPath || "").toLowerCase() === target) return v;
          }
          return [];
        }
        return Array.from(diagEntries.entries());
      },
      onDidChangeDiagnostics: (fn) => {
        diagListeners.push(fn);
        return { dispose() {} };
      },
    },
    debug: {
      registerDebugAdapterTrackerFactory: (type, f) => {
        trackerFactories[type] = f;
        return { dispose() {} };
      },
      onDidTerminateDebugSession: () => ({ dispose() {} }),
    },
    Uri: { file: (p) => makeUri(p) },
    ViewColumn: { One: 1, Beside: 2 },
    StatusBarAlignment: { Right: 2 },
    window: {
      activeTextEditor: undefined,
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      createWebviewPanel: () => panel,
      showTextDocument: async () => ({ selection: null, revealRange() {} }),
      showWarningMessage() {},
      showErrorMessage() {},
    },
  };

  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "vscode") return vscodeMock;
    return origLoad.apply(this, arguments);
  };

  let ext;
  try {
    delete require.cache[entry];
    ext = require("../extension");
  } finally {
    Module._load = origLoad;
  }

  let savedState = { "circuitlens.experienceLevel": "developer", "circuitlens.wireMode": "simple" };
  const context = {
    extensionPath: EXTENSION_ROOT,
    subscriptions: [],
    globalState: {
      get: (k) => savedState[k],
      update: async (k, v) => { savedState[k] = v; },
    },
  };

  const drainFrom = async (fn) => {
    const start = recorded.length;
    await fn();
    return recorded.slice(start);
  };

  const waitNewMessage = async (startIdx, pred, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < 10000) {
      const hit = recorded.slice(startIdx).find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for extension.js message: ${label}`);
  };

  try {
    ext.activate(context);
    commands["circuitlens.openWorkspaceMap"]();

    // 1. Full mode initial graphData
    await panelReceive({ type: "ready" });
    const fullGraphMsg = recorded.find((m) => m.type === "graphData");
    assert.ok(fullGraphMsg, "extension.js must emit full graphData");

    // 2. Recorded navigationUpdate messages for full mode
    const navMainMsgs = await drainFrom(() => panelReceive({ type: "openFile", fileId: "main.py" }));
    const navMainMsg = navMainMsgs.find((m) => m.type === "navigationUpdate");
    assert.ok(navMainMsg);

    const navWsMsgs = await drainFrom(() => panelReceive({ type: "goToWorkspace" }));
    const navWsMsg = navWsMsgs.find((m) => m.type === "navigationUpdate");
    assert.ok(navWsMsg);

    const navAlphaFullMsgs = await drainFrom(() => panelReceive({ type: "openFile", fileId: "ops/alpha.py" }));
    const navAlphaFullMsg = navAlphaFullMsgs.find((m) => m.type === "navigationUpdate");
    assert.ok(navAlphaFullMsg);

    await panelReceive({ type: "goToWorkspace" });

    // 3. Recorded levelData messages for all 3 experience levels
    const levelMsgs = {};
    for (const lvl of ["beginner", "developer", "expert"]) {
      const chunk = await drainFrom(() =>
        panelReceive({ type: "setExperienceLevel", level: lvl })
      );
      levelMsgs[lvl] = chunk.find((m) => m.type === "levelData");
      assert.ok(levelMsgs[lvl], `Must record levelData for ${lvl}`);
    }

    // Reset level back to developer before diagnostics
    await panelReceive({ type: "setExperienceLevel", level: "developer" });

    // 4. Recorded localized editor diagnostic (ops/alpha.py L4:C11 inside step_a) + debugpy exception (shared/leaf.py L2 inside finish)
    const alphaUri = makeUri(path.join(workspaceRoot, "ops", "alpha.py"));
    diagEntries.set(alphaUri, [
      {
        severity: 0,
        source: "Pylance",
        code: "reportUndefinedVariable",
        message: '"bad_alpha" is not defined',
        range: { start: { line: 3, character: 10 }, end: { line: 3, character: 19 } },
      },
    ]);
    const idxBeforeDiag = recorded.length;
    for (const fn of diagListeners) fn({ uris: [alphaUri] });

    const tracker = trackerFactories.debugpy.createDebugAdapterTracker({ id: "edge-dbg-1", type: "debugpy" });
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 1,
      success: true,
      body: {
        stackFrames: [
          { id: 1, name: "finish", line: 2, column: 5, source: { path: path.join(workspaceRoot, "shared", "leaf.py") } },
        ],
      },
    });
    tracker.onWillReceiveMessage({ type: "request", seq: 2, command: "exceptionInfo", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 2,
      success: true,
      body: { exceptionId: "ValueError", description: "bad leaf input" },
    });

    const diagAddPatch = await waitNewMessage(
      idxBeforeDiag,
      (m) =>
        m.type === "diagnosticsPatch" &&
        m.diagnosticsMeta &&
        m.diagnosticsMeta.errorCount >= 2 &&
        m.diagnosticsMeta.debuggerCount === 1,
      "localized diagnosticsPatch"
    );

    // 5. Clear diagnostics + debugger session
    diagEntries.clear();
    const idxBeforeClr = recorded.length;
    for (const fn of diagListeners) fn({ uris: [alphaUri] });
    tracker.onDidSendMessage({ type: "event", event: "continued", body: { threadId: 1 } });
    const diagClearPatch = await waitNewMessage(
      idxBeforeClr,
      (m) =>
        m.type === "diagnosticsPatch" &&
        m.diagnosticsMeta &&
        m.diagnosticsMeta.totalCount === 0,
      "cleared diagnosticsPatch"
    );

    // 6. Forced small threshold scalable-summary pass (maxFiles = 3 on 8-file fixture)
    if (panelDispose) panelDispose();
    maxFilesSetting = 3;
    const scalableStartIdx = recorded.length;
    commands["circuitlens.openWorkspaceMap"]();
    await panelReceive({ type: "ready" });
    const scalableGraphMsg = recorded.slice(scalableStartIdx).find((m) => m.type === "graphData");
    assert.ok(scalableGraphMsg);
    assert.equal(scalableGraphMsg.graph.analysisProfile, "scalable-summary");

    const scalableNavs = {};
    for (const fid of ["ops/alpha.py", "ops/beta.py", "shared/leaf.py"]) {
      const chunk = await drainFrom(() => panelReceive({ type: "openFile", fileId: fid }));
      scalableNavs[fid] = chunk.find((m) => m.type === "navigationUpdate");
      assert.ok(scalableNavs[fid] && scalableNavs[fid].fileDetail);
    }
    const scalableBackBeta = (await drainFrom(() => panelReceive({ type: "goBack" }))).find(
      (m) => m.type === "navigationUpdate"
    );
    assert.ok(scalableBackBeta && scalableBackBeta.navigation.activeFileId === "ops/beta.py");
    assert.ok(scalableBackBeta.fileDetail, "extension.js goBack must preserve fileDetail in scalable mode");

    const scalableWs = (await drainFrom(() => panelReceive({ type: "goToWorkspace" }))).find(
      (m) => m.type === "navigationUpdate"
    );
    const alphaDetailData = (await drainFrom(() => panelReceive({ type: "requestFileDetail", fileId: "ops/alpha.py" }))).find(
      (m) => m.type === "fileDetailData"
    );
    assert.ok(alphaDetailData && alphaDetailData.internal);

    return {
      fullGraphMsg,
      navMainMsg,
      navWsMsg,
      navAlphaFullMsg,
      levelMsgs,
      diagAddPatch,
      diagClearPatch,
      scalableGraphMsg,
      scalableNavs,
      scalableBackBeta,
      scalableWs,
      alphaDetailData,
    };
  } finally {
    if (panelDispose) panelDispose();
    ext.deactivate();
  }
}

test(
  "headless Edge end-to-end QA with production webview HTML/JS, fresh tiny fixture, and recorded VS Code messages",
  { skip: !fs.existsSync(EDGE_PATH) ? "Microsoft Edge not installed" : false },
  async () => {
    const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "cl-edge-v7-proj-"));
    const tmpEdgeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-edge-v7-dom-"));
    const userDataDir = path.join(tmpEdgeDir, "profile");
    fs.mkdirSync(userDataDir, { recursive: true });

    try {
      createTinyInterconnectedProject(tmpProject);
      const totalPyBytes = ["main.py", "ops/alpha.py", "ops/beta.py", "shared/leaf.py", "utils/extra.py"]
        .map((rel) => fs.statSync(path.join(tmpProject, rel)).size)
        .reduce((a, b) => a + b, 0);
      assert.ok(totalPyBytes < 2048, `Expected tiny Python fixture <2KB, got ${totalPyBytes}`);

      const rec = await recordRealExtensionMessages(tmpProject);
      const nonce = "edgev7nonce";
      const mediaUri = (name) => pathToFileURL(path.join(EXTENSION_ROOT, "media", name)).href;
      let html = buildWebviewHtml({
        cspSource: "file:",
        styleUri: mediaUri("circuit.css"),
        layoutUri: mediaUri("layout.js"),
        traceUri: mediaUri("dataflowTrace.js"),
        presentationUri: mediaUri("presentation.js"),
        scriptUri: mediaUri("circuit.js"),
        nonce,
      });

      const recordedJson = JSON.stringify(rec).replace(/</g, "\\u003c");
      const preScript = `<script nonce="${nonce}">
        window.__CIRCUITLENS_TEST_OPTS__ = {};
        window.__recorded = ${recordedJson};
        window.__edgePhase = "full";
        window.__evictTestMode = false;
        window.__posted = [];
        window.acquireVsCodeApi = function() {
          var st = null;
          return {
            postMessage: function(m) {
              window.__posted.push(m);
              var rec = window.__recorded;
              if (!m || !m.type) return;
              if (m.type === "openFile") {
                var navMsg = null;
                if (window.__edgePhase === "scalable") {
                  navMsg = JSON.parse(JSON.stringify(rec.scalableNavs[m.fileId] || null));
                  if (window.__evictTestMode && navMsg) {
                    navMsg.fileDetail = null;
                  }
                } else {
                  navMsg = m.fileId === "main.py" ? rec.navMainMsg : m.fileId === "ops/alpha.py" ? rec.navAlphaFullMsg : null;
                }
                if (navMsg) {
                  setTimeout(function() { window.dispatchEvent(new MessageEvent("message", { data: navMsg })); }, 15);
                }
              } else if (m.type === "goToWorkspace") {
                var wsMsg = window.__edgePhase === "scalable" ? rec.scalableWs : rec.navWsMsg;
                setTimeout(function() { window.dispatchEvent(new MessageEvent("message", { data: wsMsg })); }, 15);
              } else if (m.type === "goBack") {
                if (window.__edgePhase === "scalable") {
                  setTimeout(function() { window.dispatchEvent(new MessageEvent("message", { data: rec.scalableBackBeta })); }, 15);
                }
              } else if (m.type === "requestFileDetail") {
                if (m.fileId === "ops/alpha.py") {
                  setTimeout(function() { window.dispatchEvent(new MessageEvent("message", { data: rec.alphaDetailData })); }, 15);
                }
              } else if (m.type === "setExperienceLevel") {
                var lvlMsg = rec.levelMsgs[m.level];
                if (lvlMsg) {
                  setTimeout(function() { window.dispatchEvent(new MessageEvent("message", { data: lvlMsg })); }, 10);
                }
              }
            },
            getState: function() { return st; },
            setState: function(n) { st = n; }
          };
        };
      </script>`;

      const postScript = `<script nonce="${nonce}">
        (function() {
          function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }
          function clickEl(el) {
            if (!el) return;
            if (typeof el.click === "function") el.click();
            else el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          }
          function verifyComputedSimpleWires(svgEl) {
            var chips = Array.from(svgEl.querySelectorAll(".chip-group"));
            var chipColorById = new Map();
            for (var ci = 0; ci < chips.length; ci += 1) {
              var bar = chips[ci].querySelector(".chip-accent-bar");
              if (bar) chipColorById.set(chips[ci].getAttribute("data-node-id"), getComputedStyle(bar).fill);
            }
            var wires = Array.from(svgEl.querySelectorAll(".wire-group"));
            var mismatches = [];
            var pulseActiveCount = 0;
            for (var wi = 0; wi < wires.length; wi += 1) {
              var w = wires[wi];
              var srcId = w.getAttribute("data-source");
              var expectedFill = chipColorById.get(srcId);
              var path = w.querySelector(".wire-path");
              var kind = w.getAttribute("data-wire-kind");
              var pulse = w.querySelector(".wire-pulse");
              var mkId = (path.getAttribute("marker-end") || "").replace(/^url\\(#|\\)$/g, "");
              var mkPath = mkId ? svgEl.querySelector("#" + mkId + " path") : null;
              var pathStroke = getComputedStyle(path).stroke;
              var mkFill = mkPath ? getComputedStyle(mkPath).fill : "";
              if (!expectedFill || pathStroke !== expectedFill || mkFill !== expectedFill) {
                mismatches.push({ srcId: srcId, expectedFill: expectedFill, pathStroke: pathStroke, mkFill: mkFill });
              }
              if (pulse) {
                var pCS = getComputedStyle(pulse);
                if (pCS.display !== "none" && pCS.animationName !== "none") pulseActiveCount += 1;
                if (pCS.stroke !== expectedFill) {
                  mismatches.push({ srcId: srcId, pulseStroke: pCS.stroke, expectedFill: expectedFill });
                }
              }
            }
            return { total: wires.length, mismatches: mismatches, pulseActiveCount: pulseActiveCount };
          }
          async function waitUntil(pred, label) {
            for (var i = 0; i < 80; i += 1) {
              var v = pred();
              if (v) return v;
              await sleep(25);
            }
            throw new Error("Timed out waiting for: " + label);
          }

          async function runQA() {
            var report = { ok: false, errors: [] };
            try {
              var rec = window.__recorded;
              var svg = document.getElementById("circuit-svg");
              var tabMap = document.getElementById("tab-circuit-map");
              var tabHier = document.getElementById("tab-hierarchy");

              // 1. Initial full graphData
              window.dispatchEvent(new MessageEvent("message", { data: rec.fullGraphMsg }));
              var expectedFiles = rec.fullGraphMsg.graph.files.length;
              await waitUntil(function() { return svg.querySelectorAll(".chip-group").length === expectedFiles; }, "workspace file chips");

              // Flow is on by default. Inspect real animated pulses + computed wire/marker colors
              await sleep(20);
              var wsComputedSimple = verifyComputedSimpleWires(svg);
              var wsLegendHidden = getComputedStyle(document.querySelector(".legend")).display === "none";

              // Click + zoom check in Simple mode. The highlight stays until the inspector closes.
              var mainWsChip0 = Array.from(svg.querySelectorAll(".chip-group")).find(function(c) { return c.getAttribute("data-node-id") === "main.py"; });
              clickEl(mainWsChip0);
              clickEl(document.getElementById("btn-zoom-in"));
              var wsComputedClickZoom = verifyComputedSimpleWires(svg);
              wsComputedClickZoom.lit = svg.querySelectorAll(".wire-group.reachable-wire").length;
              clickEl(document.getElementById("btn-inspector-close"));
              wsComputedClickZoom.litAfterClose = svg.querySelectorAll(".reachable-wire, .reachable-node, .chip-group.dimmed").length;
              clickEl(document.getElementById("btn-fit"));

              var fileSimpleWireColors = Array.from(svg.querySelectorAll(".wire-group"))
                .filter(function(w) { return !!w.getAttribute("data-source-color") || ["call","data","dynamic_call"].includes(w.getAttribute("data-wire-kind")); }).length;
              var fileSimpleChipDots = svg.querySelectorAll(".chip-source-dot").length;
              report.fileScaleSimple = {
                chips: svg.querySelectorAll(".chip-group").length,
                wires: svg.querySelectorAll(".wire-group").length,
                coloredWires: fileSimpleWireColors,
                chipDots: fileSimpleChipDots,
                computed: wsComputedSimple,
                clickZoomComputed: wsComputedClickZoom,
                legendHidden: wsLegendHidden
              };

              // Toggle to Detailed at file scale
              clickEl(document.getElementById("btn-wire-mode"));
              var fileDetailedColoredWires = Array.from(svg.querySelectorAll(".wire-group"))
                .filter(function(w) { return !!w.getAttribute("data-source-color"); }).length;
              var fileDetailedChipDots = svg.querySelectorAll(".chip-source-dot").length;
              var fileDetailedMarkers = Array.from(svg.querySelectorAll(".wire-path"))
                .map(function(p) { return p.getAttribute("marker-end"); });
              var fileDetailedStrokes = new Set(Array.from(svg.querySelectorAll(".wire-path")).map(function(p) { return getComputedStyle(p).stroke; }));
              report.fileScaleDetailed = {
                coloredWires: fileDetailedColoredWires,
                chipDots: fileDetailedChipDots,
                markers: fileDetailedMarkers,
                legendVisible: getComputedStyle(document.querySelector(".legend")).display !== "none",
                distinctSemanticColors: fileDetailedStrokes.size >= 2
              };
              // Back to Simple
              clickEl(document.getElementById("btn-wire-mode"));

              // 2. Drill into main.py (block scale) and test Simple vs Detailed source colors + 3 levels
              var mainChip = Array.from(svg.querySelectorAll(".chip-group"))
                .find(function(c) { return c.getAttribute("data-node-id") === "main.py"; });
              mainChip.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
              await waitUntil(function() {
                return document.getElementById("btn-back") && !document.getElementById("btn-back").classList.contains("hidden")
                  && svg.querySelectorAll(".wire-group").length > 0;
              }, "main.py block-scale render");

              var blockSimpleWires = svg.querySelectorAll(".wire-group").length;
              var blockSimpleColoredWires = Array.from(svg.querySelectorAll(".wire-group"))
                .filter(function(w) { return !!w.getAttribute("data-source-color") || ["call","data","dynamic_call"].includes(w.getAttribute("data-wire-kind")); }).length;
              var blockSimpleColoredChips = Array.from(svg.querySelectorAll(".chip-group"))
                .filter(function(c) { return !!c.getAttribute("data-source-color"); }).length;
              var blockSimpleDots = svg.querySelectorAll(".chip-source-dot").length;
              var blockComputedSimple = verifyComputedSimpleWires(svg);
              report.blockScaleSimple = {
                wires: blockSimpleWires,
                coloredWires: blockSimpleColoredWires,
                coloredChips: blockSimpleColoredChips,
                chipDots: blockSimpleDots,
                computed: blockComputedSimple
              };

              // Toggle to Detailed at block scale
              clickEl(document.getElementById("btn-wire-mode"));
              report.blockScaleDetailed = {
                coloredWires: Array.from(svg.querySelectorAll(".wire-group")).filter(function(w) { return !!w.getAttribute("data-source-color"); }).length,
                coloredChips: Array.from(svg.querySelectorAll(".chip-group")).filter(function(c) { return !!c.getAttribute("data-source-color"); }).length,
                chipDots: svg.querySelectorAll(".chip-source-dot").length,
                markers: Array.from(svg.querySelectorAll(".wire-path")).map(function(p) { return p.getAttribute("marker-end"); })
              };
              // Back to Simple
              clickEl(document.getElementById("btn-wire-mode"));

              // Test 3 levels while inspecting dispatch() block inside main.py
              var dispatchChip = Array.from(svg.querySelectorAll(".chip-group"))
                .find(function(c) { return c.getAttribute("data-node-id") === "fn:main.py:dispatch"; });
              dispatchChip.dispatchEvent(new MouseEvent("click", { bubbles: true }));
              await sleep(20);
              var levelTexts = {};
              var levelChecked = {};
              var levelBtns = Array.from(document.querySelectorAll("#level-switch .level-btn"));
              for (var li = 0; li < levelBtns.length; li += 1) {
                var lb = levelBtns[li];
                lb.click();
                await sleep(30);
                levelChecked[lb.dataset.level] = lb.getAttribute("aria-checked");
                levelTexts[lb.dataset.level] = document.getElementById("inspector-body").textContent;
              }
              report.levels = {
                checked: levelChecked,
                beginnerHasPlain: levelTexts.beginner.indexOf("What Comes In") !== -1,
                developerHasInputs: levelTexts.developer.indexOf("Inputs") !== -1 && levelTexts.developer.indexOf("Collaborators") !== -1,
                expertHasLimits: levelTexts.expert.indexOf("AST Operations") !== -1 && levelTexts.expert.indexOf("Limits:") !== -1
              };

              // Return to Workspace Map via Back button
              document.getElementById("btn-back").click();
              await waitUntil(function() {
                return document.getElementById("btn-back").classList.contains("hidden")
                  && svg.querySelectorAll(".chip-group").length === expectedFiles;
              }, "back to workspace map");

              // Select main.py & zoom before tab switch to verify preservation
              var wsMainChip = Array.from(svg.querySelectorAll(".chip-group"))
                .find(function(c) { return c.getAttribute("data-node-id") === "main.py"; });
              wsMainChip.dispatchEvent(new MouseEvent("click", { bubbles: true }));
              document.getElementById("btn-zoom-in").click();
              var zoomBeforeTab = document.getElementById("zoom-readout").textContent;

              // 3. Click Hierarchy tab: branch paths from main, shared destination, uncertain calls, recursion stop
              clickEl(tabHier);
              await sleep(20);
              var hierTree = document.getElementById("hierarchy-tree");
              var hierDetailEl = document.getElementById("hierarchy-detail");
              var detailHiddenInitially = getComputedStyle(hierDetailEl).display === "none";
              var libRootCardInit = document.querySelector("#hierarchy-tree [data-path-key='__sec:library']");
              var libraryInitiallyCollapsed = !document.getElementById("btn-hier-library") && !document.getElementById("hierarchy-status") && !!libRootCardInit && libRootCardInit.getAttribute("aria-expanded") === "false";
              var hierViewportBg = getComputedStyle(document.getElementById("hierarchy-tree-scroll"), "::before").backgroundImage;

              function findHierRow(pred) {
                return Array.from(hierTree.querySelectorAll("[role='treeitem']")).find(pred);
              }

              clickEl(findHierRow(function(el) { return el.getAttribute("data-def-id") === "entry:main.py:__main__"; })
                .querySelector(".hier-toggle"));
              clickEl(findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:main.py:dispatch"; })
                .querySelector(".hier-toggle"));

              var branchRow = findHierRow(function(el) { return el.textContent.indexOf("IF/ELSE") !== -1; });
              clickEl(branchRow.querySelector(".hier-toggle"));

              // Branch 0: if mode == 'a' -> step_a -> finish
              clickEl(findHierRow(function(el) { return el.textContent.indexOf("ALT") !== -1 && el.textContent.indexOf("if mode == 'a'") !== -1; })
                .querySelector(".hier-toggle"));
              clickEl(findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:ops/alpha.py:step_a"; })
                .querySelector(".hier-toggle"));

              // Branch 1: elif mode == 'b' -> step_b -> shared finish
              clickEl(findHierRow(function(el) { return el.textContent.indexOf("ALT") !== -1 && el.textContent.indexOf("elif mode == 'b'") !== -1; })
                .querySelector(".hier-toggle"));
              clickEl(findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:ops/beta.py:step_b"; })
                .querySelector(".hier-toggle"));

              var sharedLeafRows = Array.from(hierTree.querySelectorAll("[role='treeitem']"))
                .filter(function(el) { return el.getAttribute("data-def-id") === "fn:shared/leaf.py:finish"; });

              // Branch 2: else -> rec_a -> rec_b -> CYCLE rec_a
              clickEl(findHierRow(function(el) { return el.textContent.indexOf("ALT") !== -1 && el.textContent.indexOf("else") !== -1; })
                .querySelector(".hier-toggle"));
              clickEl(findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:main.py:rec_a"; })
                .querySelector(".hier-toggle"));
              clickEl(findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:main.py:rec_b"; })
                .querySelector(".hier-toggle"));

              var cycleRow = findHierRow(function(el) {
                return el.textContent.indexOf("CYCLE") !== -1 && el.getAttribute("data-def-id") === "fn:main.py:rec_a";
              });
              var unknownRow = findHierRow(function(el) {
                return el.textContent.indexOf("UNKNOWN") !== -1 && el.textContent.indexOf("cb.missing") !== -1;
              });
              var dynamicRow = findHierRow(function(el) {
                return el.textContent.indexOf("DYNAMIC") !== -1 && el.textContent.indexOf("handlers[mode]") !== -1;
              });

              var hierCards = Array.from(hierTree.querySelectorAll(".hier-card"));
              var hierEdges = Array.from(hierTree.querySelectorAll(".hier-edge-group"));
              var hierOverlapCount = 0;
              var cardBoxes = hierCards.map(function(c) { return c.getBoundingClientRect(); });
              for (var a = 0; a < cardBoxes.length; a += 1) {
                for (var b = a + 1; b < cardBoxes.length; b += 1) {
                  var r1 = cardBoxes[a], r2 = cardBoxes[b];
                  if (r1.left < r2.right - 1 && r1.right > r2.left + 1 && r1.top < r2.bottom - 1 && r1.bottom > r2.top + 1) {
                    hierOverlapCount += 1;
                  }
                }
              }

              report.hierarchy = {
                hierVisible: !document.getElementById("panel-hierarchy").classList.contains("hidden"),
                detailHiddenInitially: detailHiddenInitially,
                libraryInitiallyCollapsed: libraryInitiallyCollapsed,
                dottedCanvasBg: hierViewportBg.indexOf("radial-gradient") !== -1,
                cardCount: hierCards.length,
                edgeCount: hierEdges.length,
                hierOverlapCount: hierOverlapCount,
                sharedDestCount: sharedLeafRows.length,
                cycleStopPresent: !!cycleRow && !cycleRow.hasAttribute("aria-expanded"),
                unknownPresent: !!unknownRow && !unknownRow.hasAttribute("aria-expanded"),
                dynamicPresent: !!dynamicRow && !dynamicRow.hasAttribute("aria-expanded")
              };

              // Open secondary Library & Files root card in diagram and expand PKG folders ops, shared, utils to prove folders stay non-red!
              clickEl(findHierRow(function(el) { return el.getAttribute("data-path-key") === "__sec:library"; })
                .querySelector(".hier-toggle"));
              clickEl(findHierRow(function(el) { return el.getAttribute("data-path-key") === "lib-dir:ops"; })
                .querySelector(".hier-toggle"));
              clickEl(findHierRow(function(el) { return el.getAttribute("data-path-key") === "lib-dir:shared"; })
                .querySelector(".hier-toggle"));
              clickEl(findHierRow(function(el) { return el.getAttribute("data-path-key") === "lib-dir:utils"; })
                .querySelector(".hier-toggle"));

              // 4. Dispatch recorded localized diagnostic patch + verify red isolation, name, line, exact jump, and clear
              window.dispatchEvent(new MessageEvent("message", { data: rec.diagAddPatch }));
              await sleep(20);

              var opsFolderRow = findHierRow(function(el) { return el.getAttribute("data-path-key") === "lib-dir:ops"; });
              var sharedFolderRow = findHierRow(function(el) { return el.getAttribute("data-path-key") === "lib-dir:shared"; });
              var utilsFolderRow = findHierRow(function(el) { return el.getAttribute("data-path-key") === "lib-dir:utils"; });
              var alphaFileRow = findHierRow(function(el) { return el.getAttribute("data-path-key") === "lib-file:ops/alpha.py"; });
              var dispatchHierRow = findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:main.py:dispatch"; });
              var stepAHierRow = findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:ops/alpha.py:step_a"; });
              var leafHierRow = findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:shared/leaf.py:finish"; });

              // Verify hierarchy card styles, borders, fill, narrow-pane readability, selected, keyboard focus & red error states
              clickEl(opsFolderRow);
              await sleep(20);
              var detailOpenAfterClick = getComputedStyle(hierDetailEl).display !== "none";
              var opsBody = opsFolderRow.querySelector(".chip-body");
              var opsCS = getComputedStyle(opsBody);
              var alphaBody = alphaFileRow.querySelector(".chip-body");
              var alphaFileCS = getComputedStyle(alphaBody);
              var stepABody = stepAHierRow.querySelector(".chip-body");
              var stepACS = getComputedStyle(stepABody);
              var cardW = Number(opsBody.getAttribute("width"));
              var cardH = Number(opsBody.getAttribute("height"));
              var cardRadius = opsCS.rx;
              var folderBorderWidth = opsCS.strokeWidth;
              var folderBg = opsCS.fill;
              var fileBg = alphaFileCS.fill;
              var errBorderColor = stepACS.stroke;
              var errBg = stepACS.fill;
              var errLabelColor = getComputedStyle(stepAHierRow.querySelector(".chip-title")).fill;

              opsFolderRow.focus();
              opsFolderRow.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
              await sleep(20);
              var focusedAfterArrow = document.activeElement && document.activeElement.getAttribute("data-path-key");

              // Close detail button hides detail again
              clickEl(document.getElementById("btn-hier-detail-close"));
              var detailHiddenAfterClose = getComputedStyle(hierDetailEl).display === "none";

              // Narrow-pane check: automatic fit on resize keeps >= 85% readable scale, while explicit Fit gives overview
              var treeScroll = document.getElementById("hierarchy-tree-scroll");
              var origMaxW = treeScroll.style.maxWidth;
              treeScroll.style.maxWidth = "320px";
              window.dispatchEvent(new Event("resize"));
              await sleep(20);
              var autoNarrowZoom = parseInt(document.getElementById("hier-zoom-readout").textContent, 10);
              var narrowLabelRect = alphaFileRow.querySelector(".chip-title").getBoundingClientRect();
              var narrowRowRect = alphaFileRow.getBoundingClientRect();
              clickEl(document.getElementById("btn-hier-fit"));
              var explicitFitZoom = parseInt(document.getElementById("hier-zoom-readout").textContent, 10);
              var fittedWorld = document.getElementById("hierarchy-world").getBoundingClientRect();
              var fittedViewport = treeScroll.getBoundingClientRect();
              var explicitFitContained = fittedWorld.left >= fittedViewport.left - 2 &&
                fittedWorld.right <= fittedViewport.right + 2 && fittedWorld.top >= fittedViewport.top - 2 &&
                fittedWorld.bottom <= fittedViewport.bottom + 2;
              treeScroll.style.maxWidth = origMaxW;
              window.dispatchEvent(new Event("resize"));

              report.hierarchyStyles = {
                cardW: cardW,
                cardH: cardH,
                cardRadius: cardRadius,
                folderBorderWidth: folderBorderWidth,
                folderBg: folderBg,
                detailOpenAfterClick: detailOpenAfterClick,
                detailHiddenAfterClose: detailHiddenAfterClose,
                focusedAfterArrow: focusedAfterArrow,
                fileBg: fileBg,
                errBorderColor: errBorderColor,
                errBg: errBg,
                errLabelColor: errLabelColor,
                autoNarrowZoom: autoNarrowZoom,
                explicitFitZoom: explicitFitZoom,
                explicitFitContained: explicitFitContained,
                narrowLabelWidth: Math.round(narrowLabelRect.width),
                narrowRowWidth: Math.round(narrowRowRect.width)
              };

              var stepAPillText = stepAHierRow.querySelector(".hier-diag-pill") ? stepAHierRow.querySelector(".hier-diag-pill").textContent : "";
              var leafPillText = leafHierRow.querySelector(".hier-diag-pill") ? leafHierRow.querySelector(".hier-diag-pill").textContent : "";

              // Click diagnostic pill on step_a and trigger exact jump Open Code
              clickEl(stepAHierRow.querySelector(".hier-diag-pill"));
              var postIdxBeforeJump1 = window.__posted.length;
              clickEl(document.querySelector("#hierarchy-detail [data-hier-open-file]"));
              var jump1 = window.__posted.slice(postIdxBeforeJump1).find(function(m) { return m.type === "openSource"; });

              // Click diagnostic pill on finish and trigger exact jump Open Code
              clickEl(leafHierRow.querySelector(".hier-diag-pill"));
              var postIdxBeforeJump2 = window.__posted.length;
              clickEl(document.querySelector("#hierarchy-detail [data-hier-open-file]"));
              var jump2 = window.__posted.slice(postIdxBeforeJump2).find(function(m) { return m.type === "openSource"; });

              // Switch to Circuit Map: verify zoom/selection preserved and red override on ops/alpha.py only
              tabMap.click();
              await sleep(20);
              var alphaChipDiag = Array.from(svg.querySelectorAll(".chip-group"))
                .find(function(c) { return c.getAttribute("data-node-id") === "ops/alpha.py"; });
              var utilsChipDiag = Array.from(svg.querySelectorAll(".chip-group"))
                .find(function(c) { return c.getAttribute("data-node-id") === "utils/extra.py"; });

              report.diagnosticsActive = {
                opsFolderRed: opsFolderRow.classList.contains("hier-has-error"),
                sharedFolderRed: sharedFolderRow.classList.contains("hier-has-error"),
                utilsFolderRed: utilsFolderRow.classList.contains("hier-has-error"),
                alphaFileRed: alphaFileRow.classList.contains("hier-has-error"),
                dispatchCallerRed: dispatchHierRow.classList.contains("hier-has-error"),
                stepARed: stepAHierRow.classList.contains("hier-has-error"),
                leafRed: leafHierRow.classList.contains("hier-has-error"),
                stepAPillText: stepAPillText,
                leafPillText: leafPillText,
                jump1: jump1,
                jump2: jump2,
                zoomPreserved: document.getElementById("zoom-readout").textContent === zoomBeforeTab,
                alphaChipColor: alphaChipDiag.getAttribute("data-source-color"),
                utilsChipColor: utilsChipDiag.getAttribute("data-source-color"),
                danglingCount: svg.querySelectorAll(".dangling-wire-group").length
              };

              // Clear diagnostics and verify cleared in both tabs
              window.dispatchEvent(new MessageEvent("message", { data: rec.diagClearPatch }));
              await sleep(20);
              var alphaChipCleared = Array.from(svg.querySelectorAll(".chip-group"))
                .find(function(c) { return c.getAttribute("data-node-id") === "ops/alpha.py"; });
              var danglingAfterClear = svg.querySelectorAll(".dangling-wire-group").length;
              var issuesHiddenAfterClear = document.getElementById("issues-nav").classList.contains("hidden");

              tabHier.click();
              await sleep(20);
              var stepACleared = !findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:ops/alpha.py:step_a"; })
                .classList.contains("hier-has-error");
              var leafCleared = !findHierRow(function(el) { return el.getAttribute("data-def-id") === "fn:shared/leaf.py:finish"; })
                .classList.contains("hier-has-error");
              report.diagnosticsCleared = {
                alphaChipRestored: alphaChipCleared.getAttribute("data-source-color") !== "#ea7676",
                danglingAfterClear: danglingAfterClear,
                issuesHiddenAfterClear: issuesHiddenAfterClear,
                stepACleared: stepACleared,
                leafCleared: leafCleared
              };

              // 5. Search & Back in Hierarchy, then Search & Back in Circuit Map
              var searchInput = document.getElementById("search-input");
              searchInput.value = "unused_fn";
              searchInput.dispatchEvent(new Event("input", { bubbles: true }));
              document.querySelector("#search-results .search-item").click();
              await sleep(20);
              var orphanSelected = !!findHierRow(function(el) {
                return el.getAttribute("data-def-id") === "fn:utils/extra.py:unused_fn" && el.classList.contains("selected");
              });
              var hierBackVisible = !document.getElementById("btn-hier-back").classList.contains("hidden");
              document.getElementById("btn-hier-back").click();
              await sleep(20);
              var hierBackHiddenAfter = document.getElementById("btn-hier-back").classList.contains("hidden");

              tabMap.click();
              await sleep(20);
              searchInput.value = "step_a";
              searchInput.dispatchEvent(new Event("input", { bubbles: true }));
              document.querySelector("#search-results .search-item").click();
              await waitUntil(function() {
                return !document.getElementById("btn-back").classList.contains("hidden")
                  && document.getElementById("location-banner").textContent.indexOf("alpha.py") !== -1;
              }, "search jump to ops/alpha.py");
              document.getElementById("btn-back").click();
              await waitUntil(function() {
                return document.getElementById("btn-back").classList.contains("hidden");
              }, "back after map search");
              report.searchAndBack = {
                orphanSelected: orphanSelected,
                hierBackVisible: hierBackVisible,
                hierBackHiddenAfter: hierBackHiddenAfter,
                mapSearchAndBackOk: true
              };

              // 6. On-demand navigation with forced small thresholds (scalable-summary)
              window.__CIRCUITLENS_TEST_OPTS__ = {
                virtualizeThreshold: 2,
                maxVisibleWires: 2,
                maxFileDetailCache: 2,
                hierPageSize: 2
              };
              window.__edgePhase = "scalable";
              window.dispatchEvent(new MessageEvent("message", { data: rec.scalableGraphMsg }));
              await waitUntil(function() {
                return document.getElementById("status-summary").textContent.indexOf("scalable summary") !== -1;
              }, "scalable-summary status");

              var scalableStatus = document.getElementById("status-summary").textContent;
              var scalableWireCount = svg.querySelectorAll(".wire-group").length;

              // Open 3 files sequentially -> LRU evicts ops/alpha.py when maxFileDetailCache=2
              var filesToOpen = ["ops/alpha.py", "ops/beta.py", "shared/leaf.py"];
              for (var fi = 0; fi < filesToOpen.length; fi += 1) {
                var fid = filesToOpen[fi];
                var chip = Array.from(svg.querySelectorAll(".chip-group")).find(function(c) {
                  return c.getAttribute("data-node-id") === fid;
                });
                if (chip) {
                  chip.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
                } else {
                  searchInput.value = fid;
                  searchInput.dispatchEvent(new Event("input", { bubbles: true }));
                  document.querySelector("#search-results .search-item").click();
                }
                await waitUntil(function() {
                  return svg.querySelectorAll(".chip-group").length >= 1 &&
                    !document.getElementById("btn-back").classList.contains("hidden");
                }, "scalable file open " + fid);
                // Return to workspace after 3rd open? Wait: test goBack on 3rd open!
                if (fi < 2) {
                  document.getElementById("btn-back").click();
                  await waitUntil(function() {
                    return document.getElementById("btn-back").classList.contains("hidden");
                  }, "back from " + fid);
                }
              }

              // Return to workspace, then open evicted ops/alpha.py with fileDetail:null to trigger requestFileDetail -> fileDetailData
              document.getElementById("btn-back").click();
              await waitUntil(function() {
                return document.getElementById("btn-back").classList.contains("hidden");
              }, "back before on-demand fileDetailData test");

              window.__evictTestMode = true;
              var postIdxBeforeReqDetail = window.__posted.length;
              var alphaChipScalable = Array.from(svg.querySelectorAll(".chip-group")).find(function(c) {
                return c.getAttribute("data-node-id") === "ops/alpha.py";
              });
              alphaChipScalable.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
              await waitUntil(function() {
                return window.__posted.slice(postIdxBeforeReqDetail).some(function(m) {
                  return m.type === "requestFileDetail" && m.fileId === "ops/alpha.py";
                }) && svg.querySelectorAll(".chip-group").length >= 2;
              }, "on-demand requestFileDetail -> fileDetailData render");

              var zoomAfterOnDemand = document.getElementById("zoom-readout").textContent;
              var onDemandChipRect = svg.querySelector(".chip-group").getBoundingClientRect();

              // Hierarchy pagination check with forced hierPageSize=2
              clickEl(tabHier);
              var libCardScalable = document.querySelector("#hierarchy-tree [data-path-key='__sec:library']");
              if (libCardScalable && libCardScalable.getAttribute("aria-expanded") === "false") {
                clickEl(libCardScalable.querySelector(".hier-toggle"));
              }
              await sleep(20);
              var moreBtnCountBefore = document.querySelectorAll(".hier-more-card").length;
              var firstMoreBtn = document.querySelector(".hier-more-card");
              if (firstMoreBtn) clickEl(firstMoreBtn);
              await sleep(20);
              var hierItemsAfterMore = document.querySelectorAll("#hierarchy-tree [role='treeitem']").length;

              report.scalableOnDemand = {
                status: scalableStatus,
                boundedWires: scalableWireCount,
                requestedFileDetail: window.__posted.slice(postIdxBeforeReqDetail).some(function(m) {
                  return m.type === "requestFileDetail" && m.fileId === "ops/alpha.py";
                }),
                onDemandChipWidth: Math.round(onDemandChipRect.width),
                zoomAfterOnDemand: zoomAfterOnDemand,
                moreBtnCountBefore: moreBtnCountBefore,
                hierItemsAfterMore: hierItemsAfterMore
              };

              report.ok = true;
            } catch (err) {
              report.errors.push(String((err && err.stack) || err));
              report.debug = {
                postedTypes: window.__posted.map(function(m) { return m.type; }),
                backHidden: document.getElementById("btn-back").classList.contains("hidden"),
                chips: document.getElementById("circuit-svg").querySelectorAll(".chip-group").length,
                status: document.getElementById("status-summary").textContent
              };
            }
            var out = document.createElement("pre");
            out.id = "edge-v7-report";
            out.textContent = JSON.stringify(report);
            document.body.appendChild(out);
            window.__edgeDone = true;
          }

          window.__edgeDone = false;
          runQA();
        })();
      </script>`;

      html = html.replace(
        `<script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`,
        `${preScript}\n  <script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`
      );
      html = html.replace("</body>", `${postScript}\n</body>`);

      const htmlPath = path.join(tmpEdgeDir, "index.html");
      fs.writeFileSync(htmlPath, html, "utf8");

      const dom = execFileSync(
        EDGE_PATH,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-first-run",
          "--no-default-browser-check",
          `--user-data-dir=${userDataDir}`,
          "--virtual-time-budget=6000",
          "--dump-dom",
          pathToFileURL(htmlPath).href,
        ],
        { encoding: "utf8", timeout: 30000, maxBuffer: 12 * 1024 * 1024 }
      );

      const m = dom.match(/<pre id="edge-v7-report">([\s\S]*?)<\/pre>/);
      assert.ok(m, "Headless Edge must emit edge-v7-report");
      const report = JSON.parse(
        m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      );
      assert.equal(report.ok, true, `Edge v0.7.0 integration errors: ${JSON.stringify(report.errors)} debug=${JSON.stringify(report.debug)}`);

      // File scale Simple vs Detailed (including computed SVG stroke, pulse, marker, legend)
      assert.equal(report.fileScaleSimple.chips, 8);
      assert.equal(report.fileScaleSimple.coloredWires, report.fileScaleSimple.wires);
      assert.equal(report.fileScaleSimple.chipDots, 8);
      assert.equal(report.fileScaleSimple.legendHidden, true);
      assert.deepEqual(report.fileScaleSimple.computed.mismatches, []);
      assert.ok(report.fileScaleSimple.computed.pulseActiveCount >= 1);
      assert.deepEqual(report.fileScaleSimple.clickZoomComputed.mismatches, []);
      assert.ok(report.fileScaleSimple.clickZoomComputed.lit >= 1, "A clicked block keeps its wires lit after a zoom");
      assert.equal(report.fileScaleSimple.clickZoomComputed.litAfterClose, 0);
      assert.equal(report.fileScaleDetailed.coloredWires, 0);
      assert.equal(report.fileScaleDetailed.chipDots, 0);
      assert.equal(report.fileScaleDetailed.legendVisible, true);
      assert.equal(report.fileScaleDetailed.distinctSemanticColors, true);
      assert.ok(report.fileScaleDetailed.markers.every((mk) => !String(mk).startsWith("url(#arrow-src-")));

      // Block scale Simple vs Detailed (including computed SVG stroke, pulse, marker)
      assert.ok(report.blockScaleSimple.wires >= 4);
      assert.equal(report.blockScaleSimple.coloredWires, report.blockScaleSimple.wires);
      assert.deepEqual(report.blockScaleSimple.computed.mismatches, []);
      assert.ok(report.blockScaleSimple.computed.pulseActiveCount >= 1);
      assert.ok(report.blockScaleSimple.coloredChips >= 4);
      assert.ok(report.blockScaleSimple.chipDots >= 4);
      assert.equal(report.blockScaleDetailed.coloredWires, 0);
      assert.equal(report.blockScaleDetailed.coloredChips, 0);
      assert.equal(report.blockScaleDetailed.chipDots, 0);
      assert.ok(report.blockScaleDetailed.markers.every((mk) => !String(mk).startsWith("url(#arrow-src-")));

      // 3 experience levels
      assert.deepEqual(report.levels.checked, { beginner: "true", developer: "true", expert: "true" });
      assert.equal(report.levels.beginnerHasPlain, true);
      assert.equal(report.levels.developerHasInputs, true);
      assert.equal(report.levels.expertHasLimits, true);

      // Hierarchy paths: card diagram, dotted canvas, hidden detail, secondary library, one arrow per parent->child
      assert.equal(report.hierarchy.hierVisible, true);
      assert.equal(report.hierarchy.detailHiddenInitially, true);
      assert.equal(report.hierarchy.libraryInitiallyCollapsed, true);
      assert.equal(report.hierarchy.dottedCanvasBg, true);
      assert.ok(report.hierarchy.cardCount >= 10);
      assert.ok(report.hierarchy.edgeCount >= 9);
      assert.equal(report.hierarchy.hierOverlapCount, 0, "Hierarchy cards must never overlap");
      assert.equal(report.hierarchy.sharedDestCount, 2);
      assert.equal(report.hierarchy.cycleStopPresent, true);
      assert.equal(report.hierarchy.unknownPresent, true);
      assert.equal(report.hierarchy.dynamicPresent, true);

      // Hierarchy card geometry, crisp borders, detail drawer open/close, keyboard nav, narrow-pane readability & red error contrast
      assert.ok(report.hierarchyStyles.cardW >= 210 && report.hierarchyStyles.cardW <= 240);
      assert.ok(report.hierarchyStyles.cardH >= 85 && report.hierarchyStyles.cardH <= 105);
      assert.equal(report.hierarchyStyles.detailOpenAfterClick, true);
      assert.equal(report.hierarchyStyles.detailHiddenAfterClose, true);
      assert.equal(report.hierarchyStyles.focusedAfterArrow, "lib-file:ops/__init__.py");
      assert.notEqual(report.hierarchyStyles.fileBg, "rgba(0, 0, 0, 0)");
      assert.equal(report.hierarchyStyles.errBorderColor, "rgb(234, 118, 118)");
      assert.notEqual(report.hierarchyStyles.errBg, report.hierarchyStyles.fileBg);
      assert.equal(report.hierarchyStyles.errLabelColor, "rgb(242, 176, 174)");
      assert.ok(report.hierarchyStyles.autoNarrowZoom >= 85, `Expected auto-fit >= 85%, got ${report.hierarchyStyles.autoNarrowZoom}`);
      assert.ok(report.hierarchyStyles.explicitFitZoom > 0 && report.hierarchyStyles.explicitFitZoom <= report.hierarchyStyles.autoNarrowZoom);
      assert.equal(report.hierarchyStyles.explicitFitContained, true, "Explicit Fit must contain the entire hierarchy");
      assert.ok(report.hierarchyStyles.narrowLabelWidth >= 30 && report.hierarchyStyles.narrowLabelWidth <= report.hierarchyStyles.narrowRowWidth, `Styles: ${JSON.stringify(report.hierarchyStyles)}`);

      // Red folder/node isolation + name, line, exact jump + clear
      assert.equal(report.diagnosticsActive.opsFolderRed, false);
      assert.equal(report.diagnosticsActive.sharedFolderRed, false);
      assert.equal(report.diagnosticsActive.utilsFolderRed, false);
      assert.equal(report.diagnosticsActive.alphaFileRed, false);
      assert.equal(report.diagnosticsActive.dispatchCallerRed, false);
      assert.equal(report.diagnosticsActive.stepARed, true);
      assert.equal(report.diagnosticsActive.leafRed, true);
      assert.ok(report.diagnosticsActive.stepAPillText.includes("bad_alpha") && report.diagnosticsActive.stepAPillText.includes("L4"));
      assert.ok(report.diagnosticsActive.leafPillText.includes("ValueError") && report.diagnosticsActive.leafPillText.includes("L2"));
      assert.deepEqual(report.diagnosticsActive.jump1, { type: "openSource", filePath: "ops/alpha.py", line: 4, column: 11 });
      assert.deepEqual(report.diagnosticsActive.jump2, { type: "openSource", filePath: "shared/leaf.py", line: 2, column: 5 });
      assert.equal(report.diagnosticsActive.zoomPreserved, true);
      assert.equal(report.diagnosticsActive.alphaChipColor, "#ea7676");
      assert.notEqual(report.diagnosticsActive.utilsChipColor, "#ea7676");
      assert.ok(report.diagnosticsActive.danglingCount >= 2);

      assert.equal(report.diagnosticsCleared.alphaChipRestored, true);
      assert.equal(report.diagnosticsCleared.danglingAfterClear, 0);
      assert.equal(report.diagnosticsCleared.issuesHiddenAfterClear, true);
      assert.equal(report.diagnosticsCleared.stepACleared, true);
      assert.equal(report.diagnosticsCleared.leafCleared, true);

      // Search & Back
      assert.equal(report.searchAndBack.orphanSelected, true);
      assert.equal(report.searchAndBack.hierBackVisible, true);
      assert.equal(report.searchAndBack.hierBackHiddenAfter, true);
      assert.equal(report.searchAndBack.mapSearchAndBackOk, true);

      // Scalable-summary + forced small thresholds + on-demand fileDetailData
      assert.ok(report.scalableOnDemand.status.includes("scalable summary"));
      assert.ok(report.scalableOnDemand.status.includes("viewport"));
      assert.ok(report.scalableOnDemand.boundedWires <= 2);
      assert.equal(report.scalableOnDemand.requestedFileDetail, true);
      assert.ok(report.scalableOnDemand.onDemandChipWidth > 50);
      assert.ok(report.scalableOnDemand.moreBtnCountBefore >= 1);
      assert.ok(report.scalableOnDemand.hierItemsAfterMore > 4);
    } finally {
      fs.rmSync(tmpProject, { recursive: true, force: true });
      fs.rmSync(tmpEdgeDir, { recursive: true, force: true });
    }
  }
);
