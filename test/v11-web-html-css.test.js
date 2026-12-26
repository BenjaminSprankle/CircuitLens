const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const { detectFileLanguage, discoverWorkspaceFiles } = require("../src/languageRouter");
const { analyzeWorkspace, inspectWorkspaceFile } = require("../src/analyzerRunner");
const { LiveDiagnosticsManager } = require("../src/liveDiagnostics");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough, buildFunctionWalkthrough } = require("../src/walkthrough");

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

test("web language routing, standalone HTML/CSS offline analysis, budgets, and cancellation", async () => {
  assert.equal(detectFileLanguage("pages/home.html"), "html");
  assert.equal(detectFileLanguage("pages/legacy.htm"), "html");
  assert.equal(detectFileLanguage("styles/theme.css"), "css");
  assert.equal(detectFileLanguage("unknown.txt", { languageId: "html" }), "html");
  assert.equal(detectFileLanguage("unknown.txt", { languageId: "css" }), "css");

  // 1. HTML-only workspace works without Python or C++ provider
  const htmlOnlyDir = makeTempDir("cl-v11-html-only-");
  try {
    writeFiles(htmlOnlyDir, {
      "index.html": [
        "<!DOCTYPE html>",
        "<html>",
        "<head>",
        "  <style>",
        "    .hero > h1.title { color: teal; }",
        "  </style>",
        "</head>",
        "<body>",
        '  <section class="hero">',
        '    <h1 class="title" style="margin-top: 8px">Welcome</h1>',
        "  </section>",
        "</body>",
        "</html>",
      ].join("\n"),
    });

    const disc = discoverWorkspaceFiles(htmlOnlyDir);
    assert.equal(disc.mode, "html");
    assert.deepEqual(disc.languages, ["html"]);

    const graph = await analyzeWorkspace(htmlOnlyDir, {
      extensionRoot: EXTENSION_ROOT,
      pythonPath: "nonexistent-python-binary-xyz",
    });
    assert.deepEqual(graph.languages, ["html"]);
    assert.equal(graph.executedTargetCode, false);
    assert.equal(graph.files.length, 1);
    const f = graph.files[0];
    assert.equal(f.language, "html");
    assert.equal(f.unknownCalls.length, 0);
    assert.ok(f.metrics.elements >= 6);
    assert.equal(f.metrics.styleBlocks, 1);
    assert.equal(f.metrics.inlineStyles, 1);
    assert.ok(f.metrics.matchedSelectors >= 1);

    const h1 = f.callables.find((c) => c.kind === "html_element" && c.name.includes("h1.title"));
    assert.ok(h1);
    assert.equal(h1.line, 10);
    assert.equal(h1.selectionColumn, 5);
    assert.equal(h1.webDetails.matchedRules.length, 1);
    assert.equal(h1.webDetails.matchedRules[0].selector, ".hero > h1.title");
    assert.equal(h1.webDetails.matchedRules[0].line, 5);
    assert.equal(h1.webDetails.matchedRules[0].certainty, "direct");
    assert.ok(h1.webDetails.inlineStyle);
    assert.equal(h1.webDetails.inlineStyle.line, 10);

    const detail = await inspectWorkspaceFile(htmlOnlyDir, "index.html");
    assert.equal(detail.detailLoaded, true);
  } finally {
    fs.rmSync(htmlOnlyDir, { recursive: true, force: true });
  }

  // 2. CSS-only workspace works offline and never guesses global HTML matches
  const cssOnlyDir = makeTempDir("cl-v11-css-only-");
  try {
    writeFiles(cssOnlyDir, {
      "base.css": ".panel { padding: 12px; }\n",
      "theme.css": [
        '@import url("base.css?v=1");',
        '@import "missing_tokens.css";',
        ".card { color: #333; }",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(cssOnlyDir, {
      extensionRoot: EXTENSION_ROOT,
      pythonPath: "nonexistent-python-binary-xyz",
    });
    assert.deepEqual(graph.languages, ["css"]);
    assert.equal(graph.executedTargetCode, false);
    assert.equal(graph.files.length, 2);
    assert.ok(graph.workspaceEdges.some((e) => e.source === "theme.css" && e.target === "base.css" && e.kind === "css_import"));
    const theme = graph.files.find((f) => f.id === "theme.css");
    assert.equal(theme.unknownCalls.length, 0, "Missing @import must not become white '?' unknownCall");
    assert.equal(theme.metrics.unresolvedImports, 1);
    const cardRule = theme.callables.find((c) => c.kind === "css_rule" && c.name === ".card");
    assert.ok(cardRule);
    assert.equal(cardRule.webDetails.matchedElements.length, 0);
    assert.equal(cardRule.webDetails.linkedHtmlCount, 0);
  } finally {
    fs.rmSync(cssOnlyDir, { recursive: true, force: true });
  }

  // 3. Per-language budgets & active file prioritization & cancellation
  const capDir = makeTempDir("cl-v11-web-cap-");
  try {
    const files = {};
    for (let i = 1; i <= 6; i += 1) {
      files[`pages/p${i}.html`] = `<html><body><div class="box">P${i}</div></body></html>\n`;
      files[`styles/s${i}.css`] = `.box { color: red; }\n`;
    }
    writeFiles(capDir, files);

    const disc = discoverWorkspaceFiles(capDir, {
      maxFiles: 4,
      activeFileRel: "styles/s6.css",
      activeLanguage: "css",
    });
    assert.equal(disc.mode, "mixed");
    assert.deepEqual(disc.languages, ["html", "css"]);
    assert.equal(disc.htmlFiles.length, 2);
    assert.equal(disc.cssFiles.length, 2);
    assert.equal(disc.cssFiles[0], "styles/s6.css");
    assert.equal(disc.truncated, true);

    await assert.rejects(
      () => analyzeWorkspace(capDir, { extensionRoot: EXTENSION_ROOT, shouldCancel: () => true }),
      /Scan cancelled/
    );
  } finally {
    fs.rmSync(capDir, { recursive: true, force: true });
  }
});

test("linked HTML+CSS handles comments, void tags, script/style boundaries, @import, nav, cycles, security, and honest selector proof", async () => {
  const dir = makeTempDir("cl-v11-web-linked-");
  const outsideDir = makeTempDir("cl-v11-outside-");
  try {
    writeFiles(outsideDir, {
      "secret.css": ".leak { color: red; }\n",
    });
    writeFiles(dir, {
      "pages/index.html": [
        "<!DOCTYPE html>",
        "<html>",
        "<head>",
        '  <!-- <link rel="stylesheet" href="../styles/decoy_comment.css"> <a href="decoy.htm">decoy</a> -->',
        '  <link rel="stylesheet" href="../styles/app.css?cache=42#top">',
        '  <link rel="stylesheet" href="https://cdn.example.invalid/ext.css">',
        '  <link rel="stylesheet" href="../../outside.css">',
        '  <link rel="stylesheet" href="{{ dynamic_css }}">',
        '  <script>',
        '    const fakeHtml = \'<link rel="stylesheet" href="../styles/decoy_script.css"><div class="card"></div>\';',
        '  </script>',
        '  <script src="client.js"></script>',
        "</head>",
        "<body>",
        '  <meta charset="utf-8">',
        '  <img src="pic.png" alt="ignored-void">',
        '  <header id="top" class="site-header">',
        '    <nav><a href="about.htm#bio">About</a><a href="#top">Back to top</a></nav>',
        "  </header>",
        '  <main class="container">',
        '    <article class="card featured">',
        '      <h2 class="title">Hello</h2>',
        "    </article>",
        '    <div class="btn {{ state_cls }}">Save</div>',
        "  </main>",
        "</body>",
        "</html>",
      ].join("\n"),
      "pages/about.htm": [
        "<!DOCTYPE html>",
        '<html><body><a href="index.html">Home</a><div class="unlinked-decoy"></div></body></html>',
      ].join("\n"),
      "styles/base.css": [
        '@import "cycle_a.css";',
        ".site-header { padding: 16px; }",
        ".card .title:hover { text-decoration: underline; }",
      ].join("\n"),
      "styles/cycle_a.css": [
        '@import url("base.css");',
        "/* .commented_selector { color: red; } */",
        "@media (min-width: 768px) {",
        "  .container > .card {",
        "    display: grid;",
        "  }",
        "}",
      ].join("\n"),
      "styles/app.css": [
        '@import url("base.css?v=9");',
        ".card {",
        "  border: 1px solid #444;",
        "  &.featured {",
        "    border-color: teal;",
        "  }",
        "}",
        ".btn { font-weight: bold; }",
        ".never-used { color: pink; }",
      ].join("\n"),
      "styles/unlinked.css": [
        ".site-header { background: black; }",
        ".card { margin: 99px; }",
      ].join("\n"),
      "styles/decoy_comment.css": ".site-header { color: red; }\n",
      "styles/decoy_script.css": ".card { color: red; }\n",
    });

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    assert.deepEqual(graph.languages, ["html", "css"]);
    assert.equal(graph.executedTargetCode, false);

    // Zero white '?' unknown calls for missing/external/dynamic web refs or selectors
    for (const f of graph.files) {
      assert.equal(f.unknownCalls.length, 0, `File ${f.id} must have zero unknownCalls`);
    }

    // Verified workspace edges: stylesheet, navigation, css_import (never 'call', never comment/script decoys)
    const edgeKeys = new Set(graph.workspaceEdges.map((e) => `${e.kind}:${e.source}->${e.target}`));
    assert.ok(edgeKeys.has("stylesheet:pages/index.html->styles/app.css"));
    assert.ok(edgeKeys.has("navigation:pages/index.html->pages/about.htm"));
    assert.ok(edgeKeys.has("navigation:pages/about.htm->pages/index.html"));
    assert.ok(edgeKeys.has("css_import:styles/app.css->styles/base.css"));
    assert.ok(edgeKeys.has("css_import:styles/base.css->styles/cycle_a.css"));
    assert.ok(edgeKeys.has("css_import:styles/cycle_a.css->styles/base.css"));
    assert.equal(graph.workspaceEdges.some((e) => e.kind === "call"), false);
    assert.equal(graph.workspaceEdges.some((e) => e.target.includes("decoy")), false);
    assert.equal(graph.workspaceEdges.some((e) => e.target.includes("unlinked")), false);
    assert.equal(graph.workspaceEdges.some((e) => e.target.includes("secret")), false);

    // Cycle detection notice emitted without crashing
    assert.ok(graph.providerNotices.some((n) => n.message.includes("cycle")));

    const indexFile = graph.files.find((f) => f.id === "pages/index.html");
    // Same-page #top anchor is not counted as missing/unresolved nav; external + traversal + dynamic counted cleanly
    assert.equal(indexFile.metrics.externalImports, 1);
    assert.equal(indexFile.metrics.unresolvedImports, 1, "Only ../../outside.css is unresolved");
    assert.equal(indexFile.metrics.dynamicRefs, 1, "Only {{ dynamic_css }} is dynamic");
    assert.equal(indexFile.metrics.templateElements, 2, "<link href={{...}}> and <div class={{...}}> use template attrs");

    // Void elements (<meta>, <img>) didn't break nesting: <main> is NOT nested inside <header>
    const headerEl = indexFile.callables.find((c) => c.kind === "html_element" && c.name.includes("header#top"));
    const mainEl = indexFile.callables.find((c) => c.kind === "html_element" && c.name.includes("main.container"));
    const cardEl = indexFile.callables.find((c) => c.kind === "html_element" && c.name.includes("article.card"));
    const h2El = indexFile.callables.find((c) => c.kind === "html_element" && c.name.includes("h2.title"));
    const btnEl = indexFile.callables.find((c) => c.kind === "html_element" && c.name.includes("div.btn"));
    assert.ok(headerEl && mainEl && cardEl && h2El && btnEl);

    // No global guesses from styles/unlinked.css!
    assert.equal(headerEl.webDetails.matchedRules.some((r) => r.sourceFile === "styles/unlinked.css"), false);
    // Reachable matches from styles/base.css, styles/cycle_a.css, styles/app.css proven with locations & caveats:
    assert.ok(headerEl.webDetails.matchedRules.some((r) => r.sourceFile === "styles/base.css" && r.selector === ".site-header" && r.certainty === "direct"));
    assert.ok(cardEl.webDetails.matchedRules.some((r) => r.sourceFile === "styles/app.css" && r.selector === ".card" && r.certainty === "direct"));
    assert.ok(cardEl.webDetails.matchedRules.some((r) => r.sourceFile === "styles/app.css" && r.selector === ".card.featured" && r.certainty === "direct"));
    assert.ok(cardEl.webDetails.matchedRules.some((r) => r.sourceFile === "styles/cycle_a.css" && r.selector === ".container > .card" && r.certainty === "conditional"));
    assert.ok(h2El.webDetails.matchedRules.some((r) => r.sourceFile === "styles/base.css" && r.selector === ".card .title:hover" && r.certainty === "conditional"));
    assert.ok(btnEl.webDetails.matchedRules.some((r) => r.sourceFile === "styles/app.css" && r.selector === ".btn" && r.certainty === "conditional"));

    // Unlinked CSS reports 0 matched elements honestly
    const unlinkedCss = graph.files.find((f) => f.id === "styles/unlinked.css");
    assert.equal(unlinkedCss.metrics.linkedByHtml, 0);
    assert.equal(unlinkedCss.metrics.matchedElements, 0);

    // Walkthrough 3 levels across Beginner/Developer/Expert use web terms cleanly
    for (const lvl of ["beginner", "developer", "expert"]) {
      const wsTour = buildWalkthrough(graph, { mode: "quick", level: lvl });
      assert.ok(wsTour.length >= 3);
      assert.equal(JSON.stringify(wsTour).includes("if __name__"), false);
      const htmlTour = buildFileWalkthrough(indexFile, null, { level: lvl, graph });
      assert.ok(htmlTour.some((s) => s.badge === "PAGE OVERVIEW"));
      const cssTour = buildFileWalkthrough(unlinkedCss, null, { level: lvl, graph });
      assert.ok(cssTour.some((s) => s.badge === "STYLESHEET OVERVIEW"));
      const blockTour = buildFunctionWalkthrough(indexFile, cardEl.id, graph, { level: lvl });
      assert.equal(blockTour.length, 2);
      assert.equal(blockTour[0].badge, "HTML ELEMENT");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("live VS Code diagnostics and exact line/column Open Code jumps work for HTML and CSS", async () => {
  const dir = makeTempDir("cl-v11-web-diags-");
  try {
    writeFiles(dir, {
      "index.html": [
        "<!DOCTYPE html>",
        "<html>",
        "<body>",
        '  <link rel="stylesheet" href="app.css">',
        '  <div class="box">',
        "    <span class=\"bad\">Oops</span>",
        "  </div>",
        "</body>",
        "</html>",
      ].join("\n"),
      "app.css": [
        ".box {",
        "  unknown-prop: 10px;",
        "}",
      ].join("\n"),
    });

    const entry = require.resolve("../extension");
    const load = createRequire(entry);
    const commands = {};
    const messages = [];
    const openedDocs = [];
    const shownSelections = [];
    const diagListeners = [];
    const diagMap = new Map();
    const makeUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });

    const htmlUri = makeUri(path.join(dir, "index.html"));
    const cssUri = makeUri(path.join(dir, "app.css"));
    diagMap.set(htmlUri, [
      { severity: 1, range: { start: { line: 5, character: 17 }, end: { line: 5, character: 22 } }, source: "vscode-html", message: "Warning on span" },
    ]);
    diagMap.set(cssUri, [
      { severity: 0, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 14 } }, source: "vscode-css", code: "unknownProperties", message: "Unknown property: 'unknown-prop'" },
    ]);

    const panel = {
      webview: {
        asWebviewUri: (file) => file,
        cspSource: "vscode-webview://test",
        postMessage: (msg) => messages.push(msg),
        onDidReceiveMessage: (fn) => { panel.receive = fn; },
      },
      reveal() {},
      onDidDispose: (fn) => { panel.dispose = fn; },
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
        workspaceFolders: [{ uri: makeUri(dir), name: "web-host" }],
        getConfiguration: () => ({ get: (_, fallback) => fallback }),
        onDidChangeTextDocument: () => ({ dispose() {} }),
        onDidDeleteFiles: () => ({ dispose() {} }),
        openTextDocument: async (uri) => {
          openedDocs.push(uri.fsPath || uri.path);
          return { uri, lineCount: 20, lineAt: () => ({ text: " ".repeat(80) }) };
        },
      },
      languages: {
        getDiagnostics: (uri) => (uri ? diagMap.get(uri) || [] : Array.from(diagMap.entries())),
        onDidChangeDiagnostics: (fn) => { diagListeners.push(fn); return { dispose() {} }; },
      },
      debug: {
        registerDebugAdapterTrackerFactory: () => ({ dispose() {} }),
        onDidTerminateDebugSession: () => ({ dispose() {} }),
      },
      Uri: { file: makeUri },
      window: {
        activeTextEditor: { document: { uri: htmlUri, languageId: "html" } },
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        createWebviewPanel: () => panel,
        showTextDocument: async (doc) => {
          const ed = { document: doc, selection: null, revealRange() {} };
          shownSelections.push(ed);
          return ed;
        },
        showWarningMessage() {},
        showErrorMessage() {},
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

    commands["circuitlens.openActiveFileCircuit"]();
    await panel.receive({ type: "ready" });
    const graphMsg = messages.find((m) => m.type === "graphData");
    assert.ok(graphMsg);
    assert.deepEqual(graphMsg.graph.languages, ["html", "css"]);
    assert.equal(graphMsg.navigation.view, "file");
    assert.equal(graphMsg.navigation.activeFileId, "index.html");

    const htmlFile = graphMsg.graph.files.find((f) => f.id === "index.html");
    const cssFile = graphMsg.graph.files.find((f) => f.id === "app.css");
    assert.equal(htmlFile.diagnostics.length, 1);
    assert.equal(htmlFile.diagnostics[0].line, 6);
    assert.equal(htmlFile.diagnostics[0].column, 18);
    assert.ok(htmlFile.diagnostics[0].origin.chipId);

    assert.equal(cssFile.diagnostics.length, 1);
    assert.equal(cssFile.diagnostics[0].line, 2);
    assert.equal(cssFile.diagnostics[0].column, 3);
    assert.ok(cssFile.diagnostics[0].origin.id.includes("css:rule:app.css"));

    // Exact line & column Open Code jump
    await panel.receive({ type: "openSource", filePath: "app.css", line: 2, column: 3 });
    assert.equal(shownSelections[0].selection.active.line, 1);
    assert.equal(shownSelections[0].selection.active.character, 2);

    // Live diagnostic clear patches cleanly
    diagMap.set(cssUri, []);
    diagListeners[0]({ uris: [cssUri] });
    await new Promise((r) => setTimeout(r, 80));
    const patch = messages.find((m) => m.type === "diagnosticsPatch");
    assert.ok(patch);
    assert.deepEqual(patch.changedFiles["app.css"], []);

    mod.exports.deactivate();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "real headless Edge renders HTML + CSS in same visualization (Simple/Detailed, filters, badges, drilldown, Hierarchy, escaping)",
  { skip: !fs.existsSync(EDGE_PATH) },
  async () => {
    const dir = makeTempDir("cl-v11-edge-src-");
    const edgeDir = makeTempDir("cl-v11-edge-run-");
    try {
      writeFiles(dir, {
        "index.html": [
          "<!DOCTYPE html>",
          "<html>",
          "<head>",
          '  <link rel="stylesheet" href="styles/main.css">',
          '  <link rel="stylesheet" href="styles/missing.css">',
          "</head>",
          "<body>",
          '  <section class="hero" title="<script>alert(1)</script>">',
          '    <h1 class="headline">Title</h1>',
          '    <a href="sub.htm">Next</a>',
          "  </section>",
          "</body>",
          "</html>",
        ].join("\n"),
        "sub.htm": '<!DOCTYPE html><html><body><a href="index.html">Back</a></body></html>\n',
        "styles/main.css": [
          '@import "tokens.css";',
          ".hero > .headline {",
          "  color: teal;",
          "}",
        ].join("\n"),
        "styles/tokens.css": [
          '@import "main.css";',
          ".hero { padding: 20px; }",
        ].join("\n"),
      });

      const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
      const nav = new NavigationState(graph);
      const htmlFile = graph.files.find((f) => f.id === "index.html");
      const cssFile = graph.files.find((f) => f.id === "styles/main.css");

      const htmlPayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph,
        navigation: nav.getSnapshot(),
        walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
      };

      nav.openFile("index.html");
      const drillHtmlPayload = {
        type: "navigationUpdate",
        navigation: nav.getSnapshot(),
        fileWalkthrough: buildFileWalkthrough(htmlFile, null, { level: "developer", graph }),
      };

      nav.goToWorkspace();
      const wsBackPayload = {
        type: "navigationUpdate",
        navigation: nav.getSnapshot(),
      };

      let html = buildWebviewHtml({
        cspSource: "'self'",
        styleUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.css")).href,
        layoutUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href,
        traceUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "dataflowTrace.js")).href,
        presentationUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "presentation.js")).href,
        scriptUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.js")).href,
        nonce: "v11edge",
      });

      const escJson = (obj) => JSON.stringify(obj).replace(/<\//g, "<\\/");
      html = html.replace(
        `<script nonce="v11edge" src="${pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href}"></script>`,
        `<script nonce="v11edge">window.__posted=[]; window.acquireVsCodeApi=()=>({postMessage:m=>window.__posted.push(m),getState:()=>null,setState:()=>{}});</script>
         <script nonce="v11edge" src="${pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href}"></script>`
      );
      html = html.replace("</body>", `<script nonce="v11edge">
setTimeout(() => {
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(htmlPayload)} }));
  const svg = document.getElementById("circuit-svg");
  const out = {};
  const clickEl = (el) => el && el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

  // 1. Workspace view in Simple mode
  out.chipCount = svg.querySelectorAll(".chip-group").length;
  out.wireCount = svg.querySelectorAll(".wire-group").length;
  out.simpleUnknownWires = svg.querySelectorAll(".unknown-wire-group").length;
  out.langFilterBtnsVisible = Array.from(document.querySelectorAll("[data-lang-filter]"))
    .filter((b) => !b.classList.contains("hidden"))
    .map((b) => b.dataset.langFilter);
  out.langBadges = Array.from(svg.querySelectorAll(".chip-lang-text")).map((t) => t.textContent);
  const firstWire = svg.querySelector(".wire-path");
  out.simpleWireStroke = firstWire ? getComputedStyle(firstWire).stroke : "";

  // 2. Switch to Detailed mode -> semantic web wire classes, zero unknown '?' wires!
  clickEl(document.getElementById("btn-wire-mode"));
  out.detailedUnknownWires = svg.querySelectorAll(".unknown-wire-group").length;
  out.hasStylesheetWire = Boolean(svg.querySelector(".wire-path.kind-stylesheet"));
  out.hasNavWire = Boolean(svg.querySelector(".wire-path.kind-navigation"));
  out.hasCssImportWire = Boolean(svg.querySelector(".wire-path.kind-css_import"));

  // 3. Language filter: CSS only -> 2 chips, All -> 4 chips
  clickEl(document.querySelector("[data-lang-filter='css']"));
  out.cssOnlyChips = svg.querySelectorAll(".chip-group").length;
  clickEl(document.querySelector("[data-lang-filter='all']"));
  out.allRestoredChips = svg.querySelectorAll(".chip-group").length;

  // 4. Drill into index.html and inspect headline element -> clickable CSS match jump + XSS escaping
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(drillHtmlPayload)} }));
  out.internalHtmlChips = svg.querySelectorAll(".chip-group").length;
  const h1Chip = Array.from(svg.querySelectorAll(".chip-group")).find((g) => g.textContent.includes("headline"));
  clickEl(h1Chip);
  out.inspectorOpen = !document.getElementById("inspector").classList.contains("closed");
  out.inspectorText = document.getElementById("inspector-body").textContent;
  out.scriptTagsInInspector = document.querySelectorAll("#inspector-body script").length;
  const matchJumpBtn = document.querySelector("[data-open-target-file='styles/main.css']");
  out.hasCssMatchJump = Boolean(matchJumpBtn);
  clickEl(matchJumpBtn);
  out.openSourceMsg = window.__posted.find((m) => m.type === "openSource") || null;

  // 5. Return to workspace & inspect Hierarchy (PAGE entry + proper HTML/HTM/CSS badges, zero PY + CYCLE stop + Explode/Collapse)
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(wsBackPayload)} }));
  clickEl(document.getElementById("tab-hierarchy"));
  out.hierBadgesBeforeExplode = Array.from(document.querySelectorAll("#hierarchy-tree .chip-lang-text")).map((t) => t.textContent);
  clickEl(document.getElementById("btn-hier-collapse-all"));
  out.hierText = document.getElementById("hierarchy-tree")?.textContent || "";
  out.hierBadgesAfterExplode = Array.from(document.querySelectorAll("#hierarchy-tree .chip-lang-text")).map((t) => t.textContent);
  clickEl(document.getElementById("btn-hier-collapse-all"));
  out.hierCollapsedBtn = document.getElementById("btn-hier-collapse-all")?.textContent || "";

  const pre = document.createElement("pre");
  pre.id = "v11-edge-out";
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 90);
</script></body>`);

      const htmlPath = path.join(edgeDir, "test.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      const dom = execFileSync(
        EDGE_PATH,
        ["--headless", "--disable-gpu", `--user-data-dir=${path.join(edgeDir, "prof")}`, "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(htmlPath).href],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      );
      const res = JSON.parse(
        dom.match(/<pre id="v11-edge-out">([\s\S]*?)<\/pre>/)[1]
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
      );

      assert.equal(res.chipCount, 4);
      assert.ok(res.wireCount >= 5);
      assert.equal(res.simpleUnknownWires, 0);
      assert.deepEqual(res.langFilterBtnsVisible, ["all", "html", "css"]);
      assert.equal(res.langBadges.filter((b) => b === "HTML").length, 1);
      assert.equal(res.langBadges.filter((b) => b === "HTM").length, 1);
      assert.equal(res.langBadges.filter((b) => b === "CSS").length, 2);
      assert.equal(res.langBadges.includes("PY"), false);
      assert.ok(res.simpleWireStroke.startsWith("rgb("));

      assert.equal(res.detailedUnknownWires, 0, "Missing stylesheet & @import must never draw white '?'");
      assert.equal(res.hasStylesheetWire, true);
      assert.equal(res.hasNavWire, true);
      assert.equal(res.hasCssImportWire, true);

      assert.equal(res.cssOnlyChips, 2);
      assert.equal(res.allRestoredChips, 4);

      assert.ok(res.internalHtmlChips >= 4);
      assert.equal(res.inspectorOpen, true);
      assert.ok(res.inspectorText.includes(".hero > .headline"));
      assert.equal(res.scriptTagsInInspector, 0);
      assert.equal(res.hasCssMatchJump, true);
      assert.deepEqual(res.openSourceMsg, { type: "openSource", filePath: "styles/main.css", line: 2, column: 1 });

      assert.ok(res.hierText.includes("index.html"));
      assert.ok(res.hierText.includes("CYCLE"));
      assert.ok(res.hierBadgesBeforeExplode.includes("HTML"));
      assert.ok(res.hierBadgesBeforeExplode.includes("HTM"));
      assert.equal(res.hierBadgesBeforeExplode.includes("PY"), false, "Hierarchy entry roots must never show PY on HTML/HTM");
      assert.ok(res.hierBadgesAfterExplode.includes("CSS"));
      assert.equal(res.hierBadgesAfterExplode.includes("PY"), false);
      assert.equal(res.hierCollapsedBtn, "Explode All");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(edgeDir, { recursive: true, force: true });
    }
  }
);

test(
  "real headless Edge web drilldown paging beyond HTML(36) and CSS(48) caps, search jump, Open Code, file/rescan reset, and hard parse cap notices",
  { skip: !fs.existsSync(EDGE_PATH) },
  async () => {
    const dir = makeTempDir("cl-v11-paging-src-");
    const edgeDir = makeTempDir("cl-v11-paging-run-");
    try {
      const htmlItems = [];
      for (let i = 1; i <= 52; i += 1) {
        htmlItems.push(`    <div id="row-${i}" class="cell-${i}">Row ${i}</div>`);
      }
      const cssRules = [];
      for (let i = 1; i <= 64; i += 1) {
        cssRules.push(`.cell-${i} {\n  padding: ${i}px;\n}`);
      }

      // Also include an oversized-element HTML file (> 4000 elements) in a second check to verify hard parse cap notice
      const capDir = makeTempDir("cl-v11-hardcap-");
      try {
        const manySpans = Array.from({ length: 4050 }, (_, k) => `<span>${k}</span>`).join("");
        const manyRules = Array.from({ length: 3050 }, (_, k) => `.r${k}{color:red;}`).join("\n");
        writeFiles(capDir, {
          "big.html": `<!DOCTYPE html><html><body>${manySpans}</body></html>`,
          "big.css": manyRules,
        });
        const capGraph = await analyzeWorkspace(capDir, { extensionRoot: EXTENSION_ROOT });
        const bigHtml = capGraph.files.find((f) => f.id === "big.html");
        const bigCss = capGraph.files.find((f) => f.id === "big.css");
        assert.equal(bigHtml.webMeta.elementsCapped, true);
        assert.equal(bigCss.webMeta.rulesCapped, true);
        assert.equal(capGraph.hierarchy.defsTruncated, true);
        assert.ok(capGraph.providerNotices.some((n) => n.message.includes("HTML element parse cap") && n.message.includes("CSS rule parse cap")));
      } finally {
        fs.rmSync(capDir, { recursive: true, force: true });
      }

      writeFiles(dir, {
        "large.html": [
          "<!DOCTYPE html>",
          "<html>",
          "<head>",
          '  <link rel="stylesheet" href="large.css">',
          "</head>",
          "<body>",
          ...htmlItems,
          "</body>",
          "</html>",
        ].join("\n"),
        "large.css": cssRules.join("\n"),
      });

      const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
      const htmlFile = graph.files.find((f) => f.id === "large.html");
      const cssFile = graph.files.find((f) => f.id === "large.css");
      assert.ok(htmlFile.internal.components.length >= 55);
      assert.equal(cssFile.internal.components.length, 64);

      const nav = new NavigationState(graph);
      const initPayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "detailed",
        graph,
        navigation: nav.getSnapshot(),
        walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
      };

      nav.openFile("large.html");
      const openHtmlPayload = {
        type: "navigationUpdate",
        navigation: nav.getSnapshot(),
        fileWalkthrough: buildFileWalkthrough(htmlFile, null, { level: "developer", graph }),
      };

      nav.openFile("large.css");
      const openCssPayload = {
        type: "navigationUpdate",
        navigation: nav.getSnapshot(),
        fileWalkthrough: buildFileWalkthrough(cssFile, null, { level: "developer", graph }),
      };

      nav.goBack();
      const backToHtmlPayload = {
        type: "navigationUpdate",
        navigation: nav.getSnapshot(),
        fileWalkthrough: buildFileWalkthrough(htmlFile, null, { level: "developer", graph }),
      };

      nav.goToWorkspace();
      const rescanPayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "detailed",
        graph,
        navigation: nav.getSnapshot(),
        walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
      };

      let html = buildWebviewHtml({
        cspSource: "'self'",
        styleUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.css")).href,
        layoutUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href,
        traceUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "dataflowTrace.js")).href,
        presentationUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "presentation.js")).href,
        scriptUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.js")).href,
        nonce: "v11paging",
      });

      const escJson = (obj) => JSON.stringify(obj).replace(/<\//g, "<\\/");
      html = html.replace(
        `<script nonce="v11paging" src="${pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href}"></script>`,
        `<script nonce="v11paging">window.__posted=[]; window.acquireVsCodeApi=()=>({postMessage:m=>window.__posted.push(m),getState:()=>null,setState:()=>{}});</script>
         <script nonce="v11paging" src="${pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href}"></script>`
      );
      html = html.replace("</body>", `<script nonce="v11paging">
setTimeout(() => {
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(initPayload)} }));
  const svg = document.getElementById("circuit-svg");
  const out = {};
  const clickEl = (el) => el && el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

  // 1. Open large.html -> Page 1 bounded (36 middle components + 1 input = 37 chips), paging bar visible
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(openHtmlPayload)} }));
  const pageBar = document.getElementById("web-page-controls");
  out.htmlPagingVisible = !pageBar.classList.contains("hidden");
  out.htmlPage1Readout = document.getElementById("web-page-readout").textContent;
  out.htmlPage1MiddleChips = svg.querySelectorAll(".chip-body.kind-html_element").length;

  // Click Next -> Page 2 reaches #row-50 and allows exact Open Code jump
  clickEl(document.getElementById("btn-web-next-page"));
  out.htmlPage2Readout = document.getElementById("web-page-readout").textContent;
  const row50Chip = Array.from(svg.querySelectorAll(".chip-group")).find((g) => g.textContent.includes("row-50"));
  out.hasRow50OnPage2 = Boolean(row50Chip);
  clickEl(row50Chip);
  out.row50InspectorOpen = !document.getElementById("inspector").classList.contains("closed");
  clickEl(document.getElementById("btn-open-source"));
  out.row50Jump = window.__posted[window.__posted.length - 1];

  // Click Prev -> clears stale selection and returns to Page 1
  clickEl(document.getElementById("btn-web-prev-page"));
  out.htmlBackToPage1Readout = document.getElementById("web-page-readout").textContent;
  out.inspectorClosedOnPageTurn = document.getElementById("inspector").classList.contains("closed");

  // 2. Switch to large.css -> resets to Page 1 (48 rule chips), no stale selection
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(openCssPayload)} }));
  out.cssPage1Readout = document.getElementById("web-page-readout").textContent;
  out.cssPage1RuleChips = svg.querySelectorAll(".chip-body.kind-css_rule").length;
  out.cssInitialInspectorClosed = document.getElementById("inspector").classList.contains("closed");

  // Search for .cell-62 (beyond 48!) -> auto-pages to Page 2, opens inspector, jumps to exact line/column
  const searchInp = document.getElementById("search-input");
  searchInp.value = ".cell-62";
  searchInp.dispatchEvent(new Event("input", { bubbles: true }));
  const firstResult = document.querySelector("#search-results .search-item");
  clickEl(firstResult);
  out.cssSearchPage2Readout = document.getElementById("web-page-readout").textContent;
  out.cssSearchInspectorTitle = document.getElementById("inspector-title").textContent;
  clickEl(document.getElementById("btn-open-source"));
  out.rule62Jump = window.__posted[window.__posted.length - 1];

  // 3. Back navigation to large.html resets paging to Page 1 and clears stale selection
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(backToHtmlPayload)} }));
  out.afterBackReadout = document.getElementById("web-page-readout").textContent;
  out.afterBackInspectorClosed = document.getElementById("inspector").classList.contains("closed");

  // 4. Rescan resets paging controls (hidden on workspace) and clears stale selection
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(rescanPayload)} }));
  out.afterRescanPagingHidden = pageBar.classList.contains("hidden");
  out.afterRescanInspectorClosed = document.getElementById("inspector").classList.contains("closed");

  const pre = document.createElement("pre");
  pre.id = "v11-paging-out";
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 90);
</script></body>`);

      const htmlPath = path.join(edgeDir, "test.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      const dom = execFileSync(
        EDGE_PATH,
        ["--headless", "--disable-gpu", `--user-data-dir=${path.join(edgeDir, "prof")}`, "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(htmlPath).href],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      );
      const res = JSON.parse(
        dom.match(/<pre id="v11-paging-out">([\s\S]*?)<\/pre>/)[1]
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
      );

      assert.equal(res.htmlPagingVisible, true);
      assert.ok(res.htmlPage1Readout.includes("1–36 of 55") && res.htmlPage1Readout.includes("Page 1/2"));
      assert.equal(res.htmlPage1MiddleChips, 36);

      assert.ok(res.htmlPage2Readout.includes("37–55 of 55") && res.htmlPage2Readout.includes("Page 2/2"));
      assert.equal(res.hasRow50OnPage2, true);
      assert.equal(res.row50InspectorOpen, true);
      assert.deepEqual(res.row50Jump, { type: "openSource", filePath: "large.html", line: 56, column: 5 });

      assert.ok(res.htmlBackToPage1Readout.includes("Page 1/2"));
      assert.equal(res.inspectorClosedOnPageTurn, true);

      assert.ok(res.cssPage1Readout.includes("1–48 of 64") && res.cssPage1Readout.includes("Page 1/2"));
      assert.equal(res.cssPage1RuleChips, 48);
      assert.equal(res.cssInitialInspectorClosed, true);

      assert.ok(res.cssSearchPage2Readout.includes("49–64 of 64") && res.cssSearchPage2Readout.includes("Page 2/2"));
      assert.equal(res.cssSearchInspectorTitle, ".cell-62");
      assert.deepEqual(res.rule62Jump, { type: "openSource", filePath: "large.css", line: 184, column: 1 });

      assert.ok(res.afterBackReadout.includes("Page 1/2"));
      assert.equal(res.afterBackInspectorClosed, true);

      assert.equal(res.afterRescanPagingHidden, true);
      assert.equal(res.afterRescanInspectorClosed, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(edgeDir, { recursive: true, force: true });
    }
  }
);
