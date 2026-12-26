const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const { analyzeWorkspace, inspectWorkspaceFile } = require("../src/analyzerRunner");
const { analyzeWebWorkspace } = require("../src/webAnalyzer");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFiles(root, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function escJson(val) {
  return JSON.stringify(val)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

function buildTestWebviewHtml(nonce, extraHead = "", inlineScript = "") {
  let html = buildWebviewHtml({
    cspSource: "'self'",
    styleUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.css")).href,
    layoutUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href,
    traceUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "dataflowTrace.js")).href,
    presentationUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "presentation.js")).href,
    scriptUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.js")).href,
    nonce,
  });
  if (extraHead) {
    html = html.replace("</head>", `${extraHead}</head>`);
  }
  html = html.replace(
    `<script nonce="${nonce}" src="${pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href}"></script>`,
    `<script nonce="${nonce}">window.__posted=[]; window.acquireVsCodeApi=()=>({postMessage:m=>window.__posted.push(m),getState:()=>null,setState:()=>{}});</script>
     <script nonce="${nonce}" src="${pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href}"></script>`
  );
  if (inlineScript) {
    html = html.replace("</body>", `<script nonce="${nonce}">${inlineScript}</script></body>`);
  }
  return html;
}

function runEdgeScript(htmlContent, outPreId, windowSize = "1280,820") {
  const edgeDir = makeTempDir("cl-v110-livefix-edge-");
  try {
    const htmlPath = path.join(edgeDir, "test.html");
    fs.writeFileSync(htmlPath, htmlContent, "utf8");
    const dom = execFileSync(
      EDGE_PATH,
      [
        "--headless",
        "--disable-gpu",
        `--window-size=${windowSize}`,
        `--user-data-dir=${path.join(edgeDir, "prof")}`,
        "--virtual-time-budget=3500",
        "--dump-dom",
        pathToFileURL(htmlPath).href,
      ],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
    );
    const match = dom.match(new RegExp(`<pre id="${outPreId}">([\\s\\S]*?)<\\/pre>`));
    assert.ok(match, `Expected <pre id="${outPreId}"> in Edge DOM output`);
    return JSON.parse(
      match[1]
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
    );
  } finally {
    fs.rmSync(edgeDir, { recursive: true, force: true });
  }
}

test("1 HTML + 256 CSS mixed web graph preserves discovery metadata, omitted sample, and safe single-file inspection across languages", async () => {
  const dir = makeTempDir("cl-v110-web257-");
  const outsideDir = makeTempDir("cl-v110-outside-");
  try {
    const files = {
      "index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="styles/s000.css"></head><body><p class="p">Hi</p></body></html>',
      "py/helper.py": "def helper_fn():\n    return 42\n",
      "native/core.cpp": "int core_fn() { return 7; }\n",
    };
    writeFiles(outsideDir, { "secret.html": "<html><body>secret</body></html>" });

    // First verify web-only 1 HTML + 256 CSS workspace (shared web provider -> activeGraphs.length === 1)
    const webOnlyDir = makeTempDir("cl-v110-webonly257-");
    try {
      const webOnlyFiles = {
        "index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="styles/s000.css"></head><body><p class="p">Hi</p></body></html>',
      };
      for (let i = 0; i < 256; i += 1) {
        webOnlyFiles[`styles/s${String(i).padStart(3, "0")}.css`] = `.c${i} { color: red; }\n`;
      }
      writeFiles(webOnlyDir, webOnlyFiles);

      const graph = await analyzeWorkspace(webOnlyDir, { extensionRoot: EXTENSION_ROOT });
      assert.deepEqual(graph.languages, ["html", "css"]);
      assert.equal(graph.truncated, true);
      assert.equal(graph.files.length, 250);
      assert.equal(graph.totalDiscoveredFiles, 257);
      assert.equal(graph.caps.filesTruncated, true);
      assert.equal(graph.caps.omittedFileCount, 7);
      assert.equal(graph.caps.omittedFilesSample.length, 7);
      assert.equal(graph.omittedFiles.length, 7);
      assert.equal(graph.caps.omittedFilesSample[0].path, "styles/s249.css");
      assert.equal(graph.caps.omittedFilesSample[0].language, "css");
      assert.deepEqual(graph.caps.omittedByLanguage, { css: { scanned: 249, total: 256 } });

      // Inspect omitted CSS file + reject path traversal
      const omittedCss = await inspectWorkspaceFile(webOnlyDir, "styles/s255.css", { forOmitted: true });
      assert.equal(omittedCss.detailLoaded, true);
      assert.equal(omittedCss.file.id, "styles/s255.css");
      assert.equal(omittedCss.file.callables.length, 1);

      const traversalRes = await inspectWorkspaceFile(webOnlyDir, "../secret.html", { forOmitted: true });
      assert.ok(traversalRes.error && traversalRes.error.includes("Refused"));
    } finally {
      fs.rmSync(webOnlyDir, { recursive: true, force: true });
    }

    // Verify Python & C++ single-file inspection & traversal refusal
    writeFiles(dir, files);
    const pyDetail = await inspectWorkspaceFile(dir, "py/helper.py", { extensionRoot: EXTENSION_ROOT });
    assert.equal(pyDetail.detailLoaded, true);
    assert.ok(pyDetail.callables.some((c) => c.name === "helper_fn"));

    const cppDetail = await inspectWorkspaceFile(dir, "native/core.cpp", { forOmitted: true });
    assert.equal(cppDetail.detailLoaded, true);
    assert.equal(cppDetail.providerOnly, true);

    const badPy = await inspectWorkspaceFile(dir, "../outside.py", { extensionRoot: EXTENSION_ROOT });
    assert.ok(badPy.error && badPy.error.includes("Refused"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("extension host Limits Load More, Inspect omitted, path protections, and clear errors round-trip cleanly", async () => {
  const dir = makeTempDir("cl-v110-host-limits-");
  try {
    const manySpans = Array.from({ length: 4022 }, (_, i) => `<span id="el${i}">${i}</span>`).join("\n");
    const files = {
      "big.html": `<!DOCTYPE html><html><body>\n${manySpans}\n</body></html>`,
    };
    for (let i = 0; i < 6; i += 1) {
      files[`styles/s${i}.css`] = `.c${i} { color: teal; }\n`;
    }
    writeFiles(dir, files);

    const entry = require.resolve("../extension");
    const load = createRequire(entry);
    const commands = {};
    const messages = [];
    const makeUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });

    const panel = {
      webview: {
        asWebviewUri: (u) => u,
        cspSource: "vscode-webview://test",
        postMessage: (msg) => messages.push(msg),
        onDidReceiveMessage: (fn) => { panel.receive = fn; return { dispose() {} }; },
      },
      reveal() {},
      onDidDispose: (fn) => { panel.dispose = fn; return { dispose() {} }; },
    };

    const fakeVscode = {
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Range: class { constructor(s, e) { this.start = s; this.end = e; } },
      Selection: class { constructor(a, b) { this.anchor = a; this.active = b; } },
      TextEditorRevealType: { InCenter: 2 },
      ViewColumn: { One: 1, Beside: 2 },
      StatusBarAlignment: { Right: 2 },
      commands: { registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; } },
      workspace: {
        workspaceFolders: [{ uri: makeUri(dir), name: "limits-host" }],
        getConfiguration: () => ({ get: (_, fallback) => fallback }),
        onDidChangeTextDocument: () => ({ dispose() {} }),
        onDidDeleteFiles: () => ({ dispose() {} }),
      },
      languages: {
        getDiagnostics: () => [],
        onDidChangeDiagnostics: () => ({ dispose() {} }),
      },
      debug: {
        registerDebugAdapterTrackerFactory: () => ({ dispose() {} }),
        onDidTerminateDebugSession: () => ({ dispose() {} }),
      },
      Uri: { file: makeUri },
      window: {
        activeTextEditor: null,
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        createWebviewPanel: () => panel,
      },
    };

    const mod = { exports: {} };
    vm.runInNewContext(fs.readFileSync(entry, "utf8"), {
      module: mod,
      setTimeout,
      clearTimeout,
      Set,
      Map,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Math,
      JSON,
      Promise,
      Error,
      require: (id) => (id === "vscode" ? fakeVscode : load(id)),
    });
    mod.exports.activate({ extensionPath: path.dirname(entry), subscriptions: [] });

    commands["circuitlens.openWorkspaceMap"]();
    await panel.receive({ type: "ready" });
    const graphMsg = messages.find((m) => m.type === "graphData");
    assert.ok(graphMsg);
    assert.equal(graphMsg.graph.caps.htmlElementsCappedFiles[0].parsed, 4000);
    assert.equal(graphMsg.graph.caps.htmlElementsCappedFiles[0].seen, 4024);

    // 1. Expand big.html via requestExpandedFileDetail -> clears cap in returned caps & shows 4024 elements
    await panel.receive({ type: "requestExpandedFileDetail", fileId: "big.html", requestId: 77 });
    const expMsg = messages.find((m) => m.type === "expandedFileDetailData" && m.requestId === 77);
    assert.ok(expMsg);
    assert.equal(expMsg.error, undefined);
    assert.equal(expMsg.file.webMeta.elementsCapped, false);
    assert.ok(expMsg.file.metrics.elements >= 4024);
    assert.equal(expMsg.caps.htmlElementsCappedFiles.length, 0);
    assert.equal(expMsg.caps.defsTruncated, false);

    // 2. Bad paths / missing files return explicit error messages instead of silent failure
    await panel.receive({ type: "requestExpandedFileDetail", fileId: "../escape.html", requestId: 78 });
    const badExp = messages.find((m) => m.type === "expandedFileDetailData" && m.requestId === 78);
    assert.ok(badExp && badExp.error);

    await panel.receive({ type: "inspectOmittedFile", filePath: "../escape.css", requestId: 79 });
    const badOmitted = messages.find((m) => m.type === "omittedFileDetailData" && m.requestId === 79);
    assert.ok(badOmitted && badOmitted.error);

    mod.exports.deactivate();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("webAnalyzer separates CSS cycle members from affected HTML pages and avoids loop counts", async () => {
  // 3 stylesheets in cycle + 2 dependent HTML files (must NOT report 5 file(s))
  const dir3 = makeTempDir("cl-v110-cyc3-2-");
  try {
    writeFiles(dir3, {
      "p1.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="a.css"></head><body><p class="x">1</p></body></html>',
      "p2.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="b.css"></head><body><p class="x">2</p></body></html>',
      "a.css": '@import "b.css";\n.x { color: red; }\n',
      "b.css": '@import "c.css";\n.x { color: blue; }\n',
      "c.css": '@import "a.css";\n.x { color: green; }\n',
    });
    const g3 = await analyzeWebWorkspace(dir3, ["p1.html", "p2.html"], ["a.css", "b.css", "c.css"]);
    const cycNotice3 = g3.providerNotices.find((n) => n.message.includes("cycle"));
    assert.ok(cycNotice3);
    assert.ok(cycNotice3.message.includes("3 stylesheets in cycle"), cycNotice3.message);
    assert.ok(cycNotice3.message.includes("2 affected HTML pages"), cycNotice3.message);
    assert.equal(cycNotice3.message.includes("5 file"), false, cycNotice3.message);
  } finally {
    fs.rmSync(dir3, { recursive: true, force: true });
  }

  // 50 stylesheets in cycle + 1 dependent HTML page (must NOT report 51 file(s))
  const dir50 = makeTempDir("cl-v110-cyc50-1-");
  try {
    const files50 = {
      "index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="s00.css"></head><body><div class="c0">Hi</div></body></html>',
    };
    const cssList = [];
    for (let i = 0; i < 50; i += 1) {
      const f = `s${String(i).padStart(2, "0")}.css`;
      const nxt = `s${String((i + 1) % 50).padStart(2, "0")}.css`;
      cssList.push(f);
      files50[f] = `@import "${nxt}";\n.c${i} { color: teal; }\n`;
    }
    writeFiles(dir50, files50);
    const g50 = await analyzeWebWorkspace(dir50, ["index.html"], cssList);
    const cycNotice50 = g50.providerNotices.find((n) => n.message.includes("cycle"));
    assert.ok(cycNotice50);
    assert.ok(cycNotice50.message.includes("50 stylesheets in cycle"), cycNotice50.message);
    assert.ok(cycNotice50.message.includes("1 affected HTML page"), cycNotice50.message);
    assert.equal(cycNotice50.message.includes("51 file"), false, cycNotice50.message);
  } finally {
    fs.rmSync(dir50, { recursive: true, force: true });
  }
});

test(
  "real headless Edge verifies Limits (250/257 omitted list, first-click Load More 4024, stale ignore, errors, no invented hierarchy caps) and 840px Hierarchy Path Details & arrow visibility",
  { skip: !fs.existsSync(EDGE_PATH) },
  async () => {
    // Part A: 1 HTML + 256 CSS omitted list + big.html 4000->4024 first-click Load More + pending/error/stale + no Honest Completeness + no loop(s)
    const dirA = makeTempDir("cl-v110-edge-limits-");
    try {
      const filesA = {
        "index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="styles/s000.css"></head><body><p class="p">Hi</p></body></html>',
      };
      for (let i = 0; i < 256; i += 1) {
        filesA[`styles/s${String(i).padStart(3, "0")}.css`] = `@import "s${String((i + 1) % 3).padStart(3, "0")}.css";\n.c${i} { color: red; }\n`;
      }
      writeFiles(dirA, filesA);
      const g257 = await analyzeWorkspace(dirA, { extensionRoot: EXTENSION_ROOT });
      const nav257 = new NavigationState(g257);
      const payload257 = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph: g257,
        navigation: nav257.getSnapshot(),
        walkthrough: buildWalkthrough(g257, { mode: "quick", level: "developer" }),
      };

      // Also build a 4024-element big.html graph + expanded file result
      const dirBig = makeTempDir("cl-v110-edge-big-");
      let payloadBig;
      let expandedBig;
      try {
        const manySpans = Array.from({ length: 4022 }, (_, i) => `<span id="sp${i}">${i}</span>`).join("\n");
        writeFiles(dirBig, {
          "big.html": `<!DOCTYPE html><html><body>\n${manySpans}\n</body></html>`,
        });
        const gBig = await analyzeWorkspace(dirBig, { extensionRoot: EXTENSION_ROOT });
        const navBig = new NavigationState(gBig);
        payloadBig = {
          type: "graphData",
          experienceLevel: "developer",
          wireMode: "simple",
          graph: gBig,
          navigation: navBig.getSnapshot(),
          walkthrough: buildWalkthrough(gBig, { mode: "quick", level: "developer" }),
        };
        expandedBig = await inspectWorkspaceFile(dirBig, "big.html", { expanded: true, maxHtmlElements: 12000 });
      } finally {
        fs.rmSync(dirBig, { recursive: true, force: true });
      }

      const htmlA = buildTestWebviewHtml(
        "v110edgeA",
        "",
        `setTimeout(() => {
          const out = {};
          const clickEl = (el) => el && el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

          // 1. 1 HTML + 256 CSS -> Inspect Limits lists 7 omitted files, no "Honest Completeness", no "0 of 7"
          window.dispatchEvent(new MessageEvent("message", { data: ${escJson(payload257)} }));
          clickEl(document.getElementById("btn-inspect-limits"));
          const limitsText257 = document.getElementById("inspector-body").textContent;
          out.hasSevenOmitted = limitsText257.includes("styles/s249.css") && limitsText257.includes("styles/s255.css");
          out.noZeroOfSeven = !limitsText257.includes("0 of 7");
          out.noHonestJargon = !limitsText257.includes("Honest Completeness");
          out.noInventedHierCaps257 = !limitsText257.includes("Hierarchy & Detail Caps");

          // Inspect omitted -> pending state, then error handling, then success
          const inspectBtn = document.querySelector("[data-inspect-omitted='styles/s249.css']");
          const inspReqBefore = window.__posted.length;
          clickEl(inspectBtn);
          out.inspectBtnPending = inspectBtn.disabled && inspectBtn.textContent.includes("Loading");
          const inspReq = window.__posted.slice(inspReqBefore).find((m) => m.type === "inspectOmittedFile");
          out.inspectPendingSlot = document.getElementById("omitted-file-preview-slot").textContent;
          window.dispatchEvent(new MessageEvent("message", { data: { type: "omittedFileDetailData", filePath: "styles/s249.css", requestId: inspReq.requestId, error: "Sample read error" } }));
          out.inspectErrorText = document.getElementById("omitted-file-preview-slot").textContent;
          out.inspectBtnReenabled = !document.querySelector("[data-inspect-omitted='styles/s249.css']").disabled;

          // Check cycle file inspector wording avoids "loop(s)"
          clickEl(document.getElementById("btn-inspector-close"));
          const cssNode = Array.from(document.querySelectorAll("#circuit-svg .chip-group")).find((g) => g.dataset.nodeId === "styles/s000.css");
          clickEl(cssNode);
          out.cssInspectorNoLoops = !document.getElementById("inspector-body").textContent.includes("loop(s)");

          // 2. big.html (4000/4024) -> no invented Hierarchy cap in Limits or Hierarchy banner; first-click Load More renders 4024; stale requestId ignored
          window.dispatchEvent(new MessageEvent("message", { data: ${escJson(payloadBig)} }));
          clickEl(document.getElementById("btn-inspect-limits"));
          const bigLimitsBefore = document.getElementById("inspector-body").textContent;
          out.bigNoInventedHierInLimits = !bigLimitsBefore.includes("Hierarchy & Detail Caps") && !bigLimitsBefore.includes("Definitions index");

          const loadMoreBtn = document.querySelector("[data-expand-web-file='big.html']");
          const expBefore = window.__posted.length;
          clickEl(loadMoreBtn);
          out.loadMorePending = loadMoreBtn.disabled && loadMoreBtn.textContent.includes("Loading");
          const expReq = window.__posted.slice(expBefore).find((m) => m.type === "requestExpandedFileDetail");

          const __expandedBigFile = ${escJson(expandedBig.file)};
          const __expandedBigDefs = ${escJson(expandedBig.definitions)};

          // Send stale requestId (expReq.requestId - 1) -> must be ignored!
          const staleFile = JSON.parse(JSON.stringify(__expandedBigFile));
          staleFile.metrics.elements = 1111;
          window.dispatchEvent(new MessageEvent("message", { data: { type: "expandedFileDetailData", fileId: "big.html", requestId: expReq.requestId - 1, file: staleFile } }));
          out.staleIgnored = !document.getElementById("inspector-body").textContent.includes("1111");

          // Send real expandedFileDetailData -> first time renders 4024 preview and removes 4000/4024 cap!
          window.dispatchEvent(new MessageEvent("message", {
            data: {
              type: "expandedFileDetailData",
              fileId: "big.html",
              requestId: expReq.requestId,
              file: __expandedBigFile,
              definitions: __expandedBigDefs,
              caps: { filesTruncated: false, defsTruncated: false, defsTruncatedFiles: [], htmlElementsCappedFiles: [], cssRulesCappedFiles: [], webEdgesCappedFiles: [], webPropagationCappedFiles: [], oversizedFiles: [] },
              providerNotices: [],
            },
          }));
          const bigLimitsAfter = document.getElementById("inspector-body").textContent;
          out.firstClickShows4024 = bigLimitsAfter.includes("4024") && bigLimitsAfter.includes("Expanded Detail");
          out.old4000CapCleared = !bigLimitsAfter.includes("4000/4024");
          out.noticeHiddenAfterExpand = document.getElementById("provider-notice").classList.contains("hidden");

          // Click into File Inspector for big.html -> already shows 4024
          clickEl(document.getElementById("btn-expanded-inspect-file"));
          out.fileInspectorShows4024 = document.getElementById("inspector-body").textContent.includes("4024");

          // 3. Re-load capped big.html, open File Inspector directly -> Load More Detail pending -> error -> retry -> 4024
          window.dispatchEvent(new MessageEvent("message", { data: ${escJson(payloadBig)} }));
          const bigChip = Array.from(document.querySelectorAll("#circuit-svg .chip-group")).find((g) => g.dataset.nodeId === "big.html");
          clickEl(bigChip);
          const fiExpandBtn = document.getElementById("btn-web-expand-detail");
          const fiBefore = window.__posted.length;
          clickEl(fiExpandBtn);
          out.fiExpandPending = fiExpandBtn.disabled && fiExpandBtn.textContent.includes("Loading");
          const fiReq1 = window.__posted.slice(fiBefore).find((m) => m.type === "requestExpandedFileDetail");
          window.dispatchEvent(new MessageEvent("message", { data: { type: "expandedFileDetailData", fileId: "big.html", requestId: fiReq1.requestId, error: "Expand failed" } }));
          out.fiErrorShown = document.getElementById("web-expand-status").textContent.includes("Expand failed");
          out.fiBtnReenabled = !document.getElementById("btn-web-expand-detail").disabled;
          const fiBefore2 = window.__posted.length;
          clickEl(document.getElementById("btn-web-expand-detail"));
          const fiReq2 = window.__posted.slice(fiBefore2).find((m) => m.type === "requestExpandedFileDetail");
          window.dispatchEvent(new MessageEvent("message", {
            data: {
              type: "expandedFileDetailData",
              fileId: "big.html",
              requestId: fiReq2.requestId,
              file: __expandedBigFile,
              definitions: __expandedBigDefs,
              caps: { filesTruncated: false, defsTruncated: false, defsTruncatedFiles: [], htmlElementsCappedFiles: [], cssRulesCappedFiles: [], webEdgesCappedFiles: [], webPropagationCappedFiles: [], oversizedFiles: [] },
              providerNotices: [],
            },
          }));
          out.fiSecondTry4024 = document.getElementById("inspector-body").textContent.includes("4024");

          const pre = document.createElement("pre");
          pre.id = "v110-livefix-a";
          pre.textContent = JSON.stringify(out);
          document.body.appendChild(pre);
        }, 100);`
      );

      const resA = runEdgeScript(htmlA, "v110-livefix-a", "1280,820");
      assert.equal(resA.hasSevenOmitted, true);
      assert.equal(resA.noZeroOfSeven, true);
      assert.equal(resA.noHonestJargon, true);
      assert.equal(resA.noInventedHierCaps257, true);
      assert.equal(resA.inspectBtnPending, true);
      assert.ok(resA.inspectPendingSlot.includes("Inspecting"));
      assert.ok(resA.inspectErrorText.includes("Sample read error"));
      assert.equal(resA.inspectBtnReenabled, true);
      assert.equal(resA.cssInspectorNoLoops, true);
      assert.equal(resA.bigNoInventedHierInLimits, true);
      assert.equal(resA.loadMorePending, true);
      assert.equal(resA.staleIgnored, true);
      assert.equal(resA.firstClickShows4024, true);
      assert.equal(resA.old4000CapCleared, true);
      assert.equal(resA.noticeHiddenAfterExpand, true);
      assert.equal(resA.fileInspectorShows4024, true);
      assert.equal(resA.fiExpandPending, true);
      assert.equal(resA.fiErrorShown, true);
      assert.equal(resA.fiBtnReenabled, true);
      assert.equal(resA.fiSecondTry4024, true);
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
    }

    // Part B: 840px editor Hierarchy Path Details action wrapping + clicked card & child arrow visible + zoom/pan preserved
    const fixtureDir = path.join(EXTENSION_ROOT, "test", "fixtures", "v11-live");
    const gLive = await analyzeWorkspace(fixtureDir, { extensionRoot: EXTENSION_ROOT, vscode: null });
    const navLive = new NavigationState(gLive);
    const livePayload = {
      type: "graphData",
      experienceLevel: "developer",
      wireMode: "simple",
      graph: gLive,
      navigation: navLive.getSnapshot(),
      walkthrough: buildWalkthrough(gLive, { mode: "quick", level: "developer" }),
    };

    const htmlB = buildTestWebviewHtml(
      "v110edgeB",
      `<style nonce="v110edgeB">html, body, .app-shell { width: 840px !important; max-width: 840px !important; }</style>`,
      `setTimeout(() => {
        const out = {};
        const clickEl = (el) => el && el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

        window.dispatchEvent(new MessageEvent("message", { data: ${escJson(livePayload)} }));
        clickEl(document.getElementById("tab-hierarchy"));

        const appRoot = Array.from(document.querySelectorAll("#hierarchy-tree .hier-card")).find((c) => c.textContent.includes("app.py"));
        clickEl(appRoot);

        const detailEl = document.getElementById("hierarchy-detail");
        const detailRect = detailEl.getBoundingClientRect();
        const showMapBtn = document.getElementById("btn-hier-show-map");
        const showMapRect = showMapBtn.getBoundingClientRect();
        const actionBtns = Array.from(detailEl.querySelectorAll(".inspector-tour-row .btn"));
        out.detailOpen = getComputedStyle(detailEl).display !== "none";
        out.showMapVisible = Boolean(showMapBtn && showMapRect.width > 10 && showMapRect.right <= detailRect.right + 1 && showMapRect.left >= detailRect.left - 1);
        out.allBtnsInsideDrawer = actionBtns.every((b) => {
          const r = b.getBoundingClientRect();
          return r.right <= detailRect.right + 1 && r.left >= detailRect.left - 1;
        });

        // Clicked card + outgoing child arrow + child card start stay visible in scroll viewport without closing details or clicking Fit
        const scrollRect = document.getElementById("hierarchy-tree-scroll").getBoundingClientRect();
        const clickedCard = Array.from(document.querySelectorAll("#hierarchy-tree .hier-card")).find((c) => c.dataset.pathKey === appRoot.dataset.pathKey);
        const clickedRect = clickedCard.getBoundingClientRect();
        const childArrow = Array.from(document.querySelectorAll("#hierarchy-tree .hier-edge-group")).find((e) => e.dataset.source === appRoot.dataset.pathKey);
        const arrowRect = childArrow ? childArrow.getBoundingClientRect() : null;
        out.clickedCardVisible = clickedRect.left >= scrollRect.left - 1 && clickedRect.right <= scrollRect.right + 1;
        out.childArrowVisible = Boolean(arrowRect && arrowRect.left >= scrollRect.left - 1 && arrowRect.right <= scrollRect.right + 1);

        // Zoom in slightly, then click child step -> zoom scale must be preserved (no full refit on action!)
        clickEl(document.getElementById("btn-hier-zoom-in"));
        const zoomBeforeChild = document.getElementById("hier-zoom-readout").textContent;
        const childCard = childArrow
          ? Array.from(document.querySelectorAll("#hierarchy-tree .hier-card")).find((c) => c.dataset.pathKey === childArrow.dataset.target)
          : null;
        clickEl(childCard);
        const zoomAfterChild = document.getElementById("hier-zoom-readout").textContent;
        out.zoomPreservedOnAction = zoomBeforeChild === zoomAfterChild;
        const childRectAfter = childCard ? childCard.getBoundingClientRect() : null;
        out.childCardVisibleAfterClick = Boolean(childRectAfter && childRectAfter.left >= scrollRect.left - 1 && childRectAfter.right <= scrollRect.right + 1);

        const pre = document.createElement("pre");
        pre.id = "v110-livefix-b";
        pre.textContent = JSON.stringify(out);
        document.body.appendChild(pre);
      }, 100);`
    );

    const resB = runEdgeScript(htmlB, "v110-livefix-b", "860,760");
    assert.equal(resB.detailOpen, true);
    assert.equal(resB.showMapVisible, true, "Show in Circuit Map must not clip in 840px editor");
    assert.equal(resB.allBtnsInsideDrawer, true, "All Path Details buttons must wrap inside drawer bounds");
    assert.equal(resB.clickedCardVisible, true, "Clicked card must remain visible when Path Details opens");
    assert.equal(resB.childArrowVisible, true, "Child arrow must remain visible without manually closing Path Details or clicking Fit");
    assert.equal(resB.zoomPreservedOnAction, true, "Hierarchy zoom must be preserved on step click instead of refitting");
    assert.equal(resB.childCardVisibleAfterClick, true, "Next step card must remain visible when clicked");

    // Part C: Initial Circuit Map fit in narrow 520px panel keeps entry node visible & readable without wasted left gap
    const htmlC = buildTestWebviewHtml(
      "v110edgeC",
      `<style nonce="v110edgeC">html, body, .app-shell { width: 520px !important; max-width: 520px !important; }</style>`,
      `setTimeout(() => {
        const out = {};
        window.dispatchEvent(new MessageEvent("message", { data: ${escJson(livePayload)} }));
        const vpRect = document.getElementById("board-viewport").getBoundingClientRect();
        const appChip = Array.from(document.querySelectorAll("#circuit-svg .chip-group")).find((g) => g.dataset.nodeId === "py/app.py");
        const appRect = appChip ? appChip.getBoundingClientRect() : null;
        out.zoom = parseFloat((document.getElementById("zoom-readout")?.textContent || "0").replace("%", "")) / 100;
        out.appVisible = Boolean(appRect && appRect.left >= vpRect.left && appRect.right <= vpRect.right && appRect.top >= vpRect.top && appRect.bottom <= vpRect.bottom);
        const pre = document.createElement("pre");
        pre.id = "v110-livefix-c";
        pre.textContent = JSON.stringify(out);
        document.body.appendChild(pre);
      }, 100);`
    );
    const resC = runEdgeScript(htmlC, "v110-livefix-c", "540,720");
    assert.ok(resC.zoom >= 0.78, `Expected readable initial zoom >=0.78 in 520px panel, got ${resC.zoom}`);
    assert.equal(resC.appVisible, true, "Entry file must be fully visible in 520px initial Circuit Map fit");
  }
);

test("scripts/pack_vsix.py packages README preview PNGs and LICENSE while excluding sample-project and tests", () => {
  const res = spawnSync("python", ["-I", path.join(EXTENSION_ROOT, "scripts", "pack_vsix.py")], {
    cwd: EXTENSION_ROOT,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `pack_vsix.py failed: ${res.stderr}`);

  const inspectScript = `
import zipfile, json
with zipfile.ZipFile("circuitlens-1.1.0.vsix") as z:
    names = z.namelist()
    ct = z.read("[Content_Types].xml").decode("utf-8")
    mf = z.read("extension.vsixmanifest").decode("utf-8")
print(json.dumps({"names": names, "ct": ct, "mf": mf}))
`;
  const zRes = spawnSync("python", ["-I", "-c", inspectScript], {
    cwd: EXTENSION_ROOT,
    encoding: "utf8",
  });
  assert.equal(zRes.status, 0, zRes.stderr);
  const parsed = JSON.parse(zRes.stdout);
  const names = new Set(parsed.names);

  assert.ok(names.has("extension/README.md"));
  assert.ok(names.has("extension/LICENSE"));
  assert.ok(names.has("extension/docs/map-simple-preview.png"));
  assert.ok(names.has("extension/docs/hierarchy-diagram-preview.png"));
  assert.equal(parsed.names.some((n) => n.includes("sample-project")), false);
  assert.equal(parsed.names.some((n) => n.includes("/test/") || n.startsWith("extension/test")), false);
  assert.ok(parsed.ct.includes('Extension=".png" ContentType="image/png"'));
  assert.ok(parsed.mf.includes('Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE"'));
});
