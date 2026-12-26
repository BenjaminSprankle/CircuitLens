const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const { analyzeWebWorkspace } = require("../src/webAnalyzer");
const { analyzeWorkspace, inspectWorkspaceFile } = require("../src/analyzerRunner");
const { discoverWorkspaceFiles } = require("../src/languageRouter");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough } = require("../src/walkthrough");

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

function verifyRealCycle(cycle, edgeSet) {
  assert.ok(cycle && Array.isArray(cycle.chain) && cycle.chain.length >= 2, "Cycle must have non-empty closed chain");
  assert.equal(cycle.chain[0], cycle.chain[cycle.chain.length - 1], "Cycle chain must start and end at same node");
  for (let i = 0; i < cycle.chain.length - 1; i += 1) {
    assert.ok(edgeSet.has(`${cycle.chain[i]}->${cycle.chain[i + 1]}`), `Missing real import edge ${cycle.chain[i]} -> ${cycle.chain[i + 1]}`);
  }
}

test("Objective 1: CSS iterative SCC handles 50-sheet i+1/i+2 ring, 20-sheet branching ring, shared diamonds, self-loop, disconnected DAG, and 300-sheet chain without stack blowup", async () => {
  // 1. 50 stylesheets: i imports (i+1)%50 and (i+2)%50 (previously 210s timeout)
  const dir50 = makeTempDir("cl-v110-css50-");
  try {
    const files50 = {};
    const cssNames = [];
    const expectedEdges = new Set();
    for (let i = 0; i < 50; i += 1) {
      const f = `s${String(i).padStart(2, "0")}.css`;
      const n1 = `s${String((i + 1) % 50).padStart(2, "0")}.css`;
      const n2 = `s${String((i + 2) % 50).padStart(2, "0")}.css`;
      cssNames.push(f);
      expectedEdges.add(`${f}->${n1}`);
      expectedEdges.add(`${f}->${n2}`);
      files50[f] = `@import "${n1}";\n@import "${n2}";\n.c${i} { color: #38bdf8; }\n`;
    }
    writeFiles(dir50, files50);

    const t0 = performance.now();
    const g50 = await analyzeWebWorkspace(dir50, [], cssNames);
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 3000, `50-sheet dense cycle graph took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(g50.workspaceEdges.filter((e) => e.kind === "css_import").length, 100);
    for (const f of g50.files) {
      assert.ok(f.webMeta.importCycles.length >= 1, `Expected real cycle evidence on ${f.id}`);
      for (const cyc of f.webMeta.importCycles) {
        verifyRealCycle(cyc, expectedEdges);
        assert.ok(Number.isInteger(cyc.line) && cyc.line >= 1);
      }
    }
  } finally {
    fs.rmSync(dir50, { recursive: true, force: true });
  }

  // 2. 20-sheet branching ring linked by HTML + cascade order
  const dir20 = makeTempDir("cl-v110-css20-");
  try {
    const files20 = { "index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="r00.css"></head><body><div class="hit">Hi</div></body></html>' };
    const cssNames = [];
    const expectedEdges = new Set();
    for (let i = 0; i < 20; i += 1) {
      const f = `r${String(i).padStart(2, "0")}.css`;
      const n1 = `r${String((i + 1) % 20).padStart(2, "0")}.css`;
      const n2 = `r${String((i + 3) % 20).padStart(2, "0")}.css`;
      cssNames.push(f);
      expectedEdges.add(`${f}->${n1}`);
      expectedEdges.add(`${f}->${n2}`);
      files20[f] = `@import "${n1}";\n@import "${n2}";\n.hit { padding: ${i}px; }\n`;
    }
    writeFiles(dir20, files20);
    const t0 = performance.now();
    const g20 = await analyzeWebWorkspace(dir20, ["index.html"], cssNames);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 2000, `20-sheet branching ring took ${elapsedMs.toFixed(1)}ms`);
    const htmlF = g20.files.find((f) => f.id === "index.html");
    assert.equal(htmlF.webMeta.reachableCss.length, 20);
    for (const cssF of g20.files.filter((f) => f.language === "css")) {
      assert.ok(cssF.webMeta.importCycles.length >= 1);
      verifyRealCycle(cssF.webMeta.importCycles[0], expectedEdges);
    }
  } finally {
    fs.rmSync(dir20, { recursive: true, force: true });
  }

  // 3. Shared diamond + self-loop + disconnected DAG
  const dirCases = makeTempDir("cl-v110-csscases-");
  try {
    writeFiles(dirCases, {
      "diamond.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="a.css"></head><body><div class="x">X</div></body></html>',
      "a.css": '@import "b.css";\n@import "c.css";\n.x { color: red; }\n',
      "b.css": '@import "d.css";\n.x { color: green; }\n',
      "c.css": '@import "d.css";\n.x { color: blue; }\n',
      "d.css": ".x { color: black; }\n",
      "self.css": '@import "self.css";\n.s { margin: 1px; }\n',
      "dag1.css": '@import "dag2.css";\n.d { padding: 1px; }\n',
      "dag2.css": '@import "dag3.css";\n.d { padding: 2px; }\n',
      "dag3.css": ".d { padding: 3px; }\n",
    });

    const gDiamond = await analyzeWebWorkspace(dirCases, ["diamond.html"], ["a.css", "b.css", "c.css", "d.css", "self.css", "dag1.css", "dag2.css", "dag3.css"]);
    const htmlDiamond = gDiamond.files.find((f) => f.id === "diamond.html");
    assert.deepEqual(htmlDiamond.webMeta.reachableCss, ["d.css", "b.css", "c.css", "a.css"]);
    assert.equal(htmlDiamond.webMeta.importCycles.length, 0);
    for (const id of ["a.css", "b.css", "c.css", "d.css", "dag1.css", "dag2.css", "dag3.css"]) {
      assert.equal(gDiamond.files.find((f) => f.id === id).webMeta.importCycles.length, 0, `${id} must have 0 cycles`);
    }
    const selfFile = gDiamond.files.find((f) => f.id === "self.css");
    assert.equal(selfFile.webMeta.importCycles.length, 1);
    assert.deepEqual(selfFile.webMeta.importCycles[0].chain, ["self.css", "self.css"]);
    assert.equal(selfFile.webMeta.importCycles[0].line, 1);
  } finally {
    fs.rmSync(dirCases, { recursive: true, force: true });
  }

  // 4. Long 300-sheet chain: iterative DFS avoids stack blowup & bounds per-page propagation
  const dirLong = makeTempDir("cl-v110-csslong-");
  try {
    const filesLong = { "page.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="c000.css"></head><body><p class="p">Hi</p></body></html>' };
    const cssNames = [];
    for (let i = 0; i < 300; i += 1) {
      const f = `c${String(i).padStart(3, "0")}.css`;
      cssNames.push(f);
      filesLong[f] = i < 299 ? `@import "c${String(i + 1).padStart(3, "0")}.css";\n.p { margin: 1px; }\n` : ".p { color: teal; }\n";
    }
    writeFiles(dirLong, filesLong);
    const gLong = await analyzeWebWorkspace(dirLong, ["page.html"], cssNames);
    const pageF = gLong.files.find((f) => f.id === "page.html");
    assert.equal(pageF.webMeta.propagationCapped, true, "300-depth chain must hit bounded propagation cap without stack overflow");
    assert.ok(pageF.webMeta.reachableCss.length <= 256);
    assert.ok(gLong.providerNotices.some((n) => n.message.includes("propagation limit") && n.message.includes("page.html")));
  } finally {
    fs.rmSync(dirLong, { recursive: true, force: true });
  }
});

test("Objective 2: 100 mixed repeat scans (20-sheet CSS branching ring + Python + C++) stay low-RAM with stable edges, and extension panel reopen disposes listeners", async () => {
  const dir = makeTempDir("cl-v110-repeat100-");
  try {
    const files = {
      "py/app.py": "from py.helper import step\ndef run():\n    return step(1)\n",
      "py/helper.py": "def step(x):\n    return x + 1\n",
      "native/mod.hpp": "#pragma once\nint calc(int x);\n",
      "native/mod.cpp": '#include "mod.hpp"\nint calc(int x) { return x * 2; }\n',
      "web/index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="styles/r00.css"></head><body><div class="box">Ok</div></body></html>',
    };
    for (let i = 0; i < 20; i += 1) {
      const f = `web/styles/r${String(i).padStart(2, "0")}.css`;
      const n1 = `r${String((i + 1) % 20).padStart(2, "0")}.css`;
      const n2 = `r${String((i + 3) % 20).padStart(2, "0")}.css`;
      files[f] = `@import "${n1}";\n@import "${n2}";\n.box { padding: ${i}px; }\n`;
    }
    writeFiles(dir, files);

    // Run 100 repeated mixed scans in an isolated Node process to get clean peak RSS and heap checkpoints
    const runnerScript = `
      const { performance } = require("node:perf_hooks");
      const { analyzeWorkspace } = require(${JSON.stringify(path.join(EXTENSION_ROOT, "src", "analyzerRunner.js"))});
      (async () => {
        const checkpoints = [];
        const edgeCounts = new Set();
        const t0 = performance.now();
        for (let i = 1; i <= 100; i += 1) {
          const g = await analyzeWorkspace(${JSON.stringify(dir)}, { extensionRoot: ${JSON.stringify(EXTENSION_ROOT)} });
          edgeCounts.add(g.workspaceEdges.length);
          if (i === 1 || i === 25 || i === 50 || i === 75 || i === 100) {
            const mem = process.memoryUsage();
            const ru = process.resourceUsage();
            checkpoints.push({
              scan: i,
              heapUsedMiB: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
              rssMiB: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
              peakRssMiB: Math.round((ru.maxRSS / 1024) * 100) / 100,
            });
          }
        }
        const totalMs = Math.round(performance.now() - t0);
        process.stdout.write(JSON.stringify({ totalMs, edgeCounts: Array.from(edgeCounts), checkpoints }));
      })();
    `;
    const res = spawnSync(process.execPath, ["-e", runnerScript], {
      encoding: "utf8",
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(res.status, 0, `100-scan subprocess failed: ${res.stderr}`);
    const metrics = JSON.parse(res.stdout.trim());
    assert.equal(metrics.edgeCounts.length, 1, `Workspace edge count must stay stable across 100 scans, got ${JSON.stringify(metrics.edgeCounts)}`);
    const lastCp = metrics.checkpoints[metrics.checkpoints.length - 1];
    assert.ok(lastCp.peakRssMiB < 350, `Expected peak RSS << 1516 MiB, got ${lastCp.peakRssMiB} MiB`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Verify extension.js panel open/dispose 10x does not grow context.subscriptions
  const extDir = makeTempDir("cl-v110-ext-dispose-");
  try {
    writeFiles(extDir, { "index.html": "<!DOCTYPE html><html><body><p>Hi</p></body></html>" });
    const entry = require.resolve("../extension");
    const load = createRequire(entry);
    const commands = {};
    const makeUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
    const subscriptions = [];
    let activePanel = null;
    const fakeVscode = {
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Range: class { constructor(s, e) { this.start = s; this.end = e; } },
      Selection: class { constructor(a, b) { this.anchor = a; this.active = b; } },
      TextEditorRevealType: { InCenter: 2 },
      ViewColumn: { One: 1, Beside: 2 },
      StatusBarAlignment: { Right: 2 },
      commands: { registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; } },
      workspace: {
        workspaceFolders: [{ uri: makeUri(extDir), name: "ext-dispose" }],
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
        createWebviewPanel: () => {
          const p = {
            disposedMsgListener: false,
            disposedDisposeListener: false,
            webview: {
              asWebviewUri: (u) => u,
              cspSource: "vscode-webview://test",
              postMessage: () => {},
              onDidReceiveMessage: (fn) => { p.receive = fn; return { dispose() { p.disposedMsgListener = true; } }; },
            },
            reveal() {},
            onDidDispose: (fn) => { p.onDisposeFn = fn; return { dispose() { p.disposedDisposeListener = true; } }; },
          };
          activePanel = p;
          return p;
        },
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
    const ctx = { extensionPath: path.dirname(entry), subscriptions };
    mod.exports.activate(ctx);
    const baselineSubs = subscriptions.length;

    const openedPanels = [];
    for (let k = 0; k < 10; k += 1) {
      commands["circuitlens.openWorkspaceMap"]();
      const p = activePanel;
      openedPanels.push(p);
      await p.receive({ type: "ready" });
      p.onDisposeFn();
    }
    assert.equal(subscriptions.length, baselineSubs, "Reopening panels must not leak listeners into context.subscriptions");
    assert.ok(openedPanels.every((p) => p.disposedMsgListener && p.disposedDisposeListener));
    mod.exports.deactivate();
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test("Objective 3: Honest completeness for file cap (default 250 + custom), HTML/CSS parse caps, hierarchy truncation, and bounded user-initiated inspection", async () => {
  // 1. Default 250 cap on 260-file workspace + omitted file inspection + normal uncapped check
  const dir260 = makeTempDir("cl-v110-cap260-");
  try {
    const files = {};
    for (let i = 0; i < 260; i += 1) {
      files[`web/p${String(i).padStart(3, "0")}.html`] = `<!DOCTYPE html><html><body><p>Page ${i}</p></body></html>`;
    }
    writeFiles(dir260, files);

    const discDefault = discoverWorkspaceFiles(dir260);
    assert.equal(discDefault.truncated, true);
    assert.equal(discDefault.htmlFiles.length, 250);
    assert.equal(discDefault.totalDiscoveredFiles, 260);
    assert.equal(discDefault.omittedFiles.length, 10);
    assert.equal(discDefault.omittedFiles[0].path, "web/p250.html");

    const g250 = await analyzeWorkspace(dir260, { extensionRoot: EXTENSION_ROOT });
    assert.equal(g250.truncated, true);
    assert.equal(g250.caps.omittedFileCount, 10);
    assert.equal(g250.caps.omittedFilesSample[0].path, "web/p250.html");

    // Inspect an omitted file on demand cleanly
    const omittedDetail = await inspectWorkspaceFile(dir260, "web/p255.html", { forOmitted: true });
    assert.equal(omittedDetail.detailLoaded, true);
    assert.equal(omittedDetail.file.id, "web/p255.html");
    assert.ok(omittedDetail.file.callables.length >= 1);
  } finally {
    fs.rmSync(dir260, { recursive: true, force: true });
  }

  // 2. Mixed caps: HTML element cap (4050) + CSS rule cap (3050) + file cap + bounded expansion + normal state
  const dirCaps = makeTempDir("cl-v110-mixedcaps-");
  const dirNormal = makeTempDir("cl-v110-normal-");
  try {
    const manySpans = Array.from({ length: 4050 }, (_, i) => `<span id="s${i}">${i}</span>`).join("\n");
    const manyRules = Array.from({ length: 3050 }, (_, i) => `.r${i} { color: red; }`).join("\n");
    writeFiles(dirCaps, {
      "big.html": `<!DOCTYPE html><html><body>\n${manySpans}\n</body></html>`,
      "big.css": manyRules,
      "py/m1.py": "def a():\n    return 1\n",
      "py/m2.py": "def b():\n    return 2\n",
      "py/m3.py": "def c():\n    return 3\n",
    });
    writeFiles(dirNormal, {
      "index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="app.css"></head><body><h1 class="t">Hi</h1></body></html>',
      "app.css": ".t { color: teal; }\n",
    });

    const gCap = await analyzeWorkspace(dirCaps, { extensionRoot: EXTENSION_ROOT, maxFiles: 4 });
    assert.equal(gCap.truncated, true);
    assert.equal(gCap.caps.filesTruncated, true);
    assert.equal(gCap.caps.defsTruncated, true);
    assert.ok(gCap.caps.defsTruncatedFiles.includes("big.html") && gCap.caps.defsTruncatedFiles.includes("big.css"));
    assert.equal(gCap.caps.htmlElementsCappedFiles[0].file, "big.html");
    assert.equal(gCap.caps.htmlElementsCappedFiles[0].parsed, 4000);
    assert.ok(gCap.caps.htmlElementsCappedFiles[0].seen >= 4050);
    assert.ok(gCap.caps.htmlElementsCappedFiles[0].truncatedAtLine >= 4000);
    assert.equal(gCap.caps.cssRulesCappedFiles[0].file, "big.css");
    assert.equal(gCap.caps.cssRulesCappedFiles[0].parsed, 3000);
    assert.equal(gCap.caps.cssRulesCappedFiles[0].seen, 3050);
    assert.equal(gCap.caps.cssRulesCappedFiles[0].truncatedAtLine, 3001);
    assert.ok(gCap.providerNotices.some((n) => n.message.includes("big.html") && n.message.includes("big.css")));

    // Bounded on-demand expansion for big.html reveals all 4050+ elements up to 12000
    const expanded = await inspectWorkspaceFile(dirCaps, "big.html", { expanded: true, maxHtmlElements: 12000 });
    assert.equal(expanded.file.webMeta.elementsCapped, false);
    assert.ok(expanded.file.metrics.elements >= 4050);

    // Normal workspace has zero active caps
    const gNorm = await analyzeWorkspace(dirNormal, { extensionRoot: EXTENSION_ROOT });
    assert.equal(gNorm.truncated, false);
    assert.equal(gNorm.caps.filesTruncated, false);
    assert.equal(gNorm.caps.defsTruncated, false);
    assert.equal(gNorm.caps.htmlElementsCappedFiles.length, 0);
    assert.equal(gNorm.caps.cssRulesCappedFiles.length, 0);
    assert.equal(gNorm.providerNotices.length, 0);

    // Real headless Edge verifies caps UI + interactive buttons vs normal hidden banners
    if (fs.existsSync(EDGE_PATH)) {
      const edgeDir = makeTempDir("cl-v110-caps-edge-");
      try {
        const navCap = new NavigationState(gCap);
        const navNorm = new NavigationState(gNorm);
        let html = buildWebviewHtml({
          cspSource: "'self'",
          styleUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.css")).href,
          layoutUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href,
          traceUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "dataflowTrace.js")).href,
          presentationUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "presentation.js")).href,
          scriptUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.js")).href,
          nonce: "v110caps",
        });
        html = html.replace(
          `<script nonce="v110caps" src="${pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href}"></script>`,
          `<script nonce="v110caps">window.__posted=[]; window.acquireVsCodeApi=()=>({postMessage:m=>window.__posted.push(m),getState:()=>null,setState:()=>{}});</script>
           <script nonce="v110caps" src="${pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href}"></script>`
        );
        const normPayload = { type: "graphData", experienceLevel: "developer", wireMode: "simple", graph: gNorm, navigation: navNorm.getSnapshot(), walkthrough: buildWalkthrough(gNorm, { mode: "quick", level: "developer" }) };
        const capPayload = { type: "graphData", experienceLevel: "developer", wireMode: "simple", graph: gCap, navigation: navCap.getSnapshot(), walkthrough: buildWalkthrough(gCap, { mode: "quick", level: "developer" }) };
        html = html.replace("</body>", `<script nonce="v110caps">
setTimeout(() => {
  const out = {};
  const clickEl = (el) => el && el.dispatchEvent(new MouseEvent("click", { bubbles: true }));

  // Normal uncapped state -> banners hidden
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(normPayload)} }));
  out.normNoticeHidden = document.getElementById("provider-notice").classList.contains("hidden");
  clickEl(document.getElementById("tab-hierarchy"));
  out.normHierCapsHidden = document.getElementById("hierarchy-caps-banner").classList.contains("hidden");
  clickEl(document.getElementById("tab-circuit-map"));

  // Capped state -> notice + Inspect Limits + Hierarchy banner + Details/Omitted
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(capPayload)} }));
  out.capNoticeHidden = document.getElementById("provider-notice").classList.contains("hidden");
  clickEl(document.getElementById("btn-inspect-limits"));
  out.covInspectorText = document.getElementById("inspector-body").textContent;
  clickEl(document.querySelector("[data-inspect-omitted]"));
  clickEl(document.querySelector("[data-open-omitted]"));
  clickEl(document.querySelector("[data-expand-web-file='big.html']"));
  clickEl(document.getElementById("tab-hierarchy"));
  out.hierCapsText = document.getElementById("hierarchy-caps-banner").textContent;
  clickEl(document.getElementById("btn-hier-limits-detail"));
  out.hierDetailText = document.getElementById("hierarchy-detail-body").textContent;
  out.posted = window.__posted;

  const pre = document.createElement("pre");
  pre.id = "v110-caps-out";
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
}, 90);
</script></body>`);
        const hp = path.join(edgeDir, "test.html");
        fs.writeFileSync(hp, html, "utf8");
        const dom = execFileSync(EDGE_PATH, ["--headless", "--disable-gpu", `--user-data-dir=${path.join(edgeDir, "prof")}`, "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(hp).href], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
        const r = JSON.parse(dom.match(/<pre id="v110-caps-out">([\s\S]*?)<\/pre>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));

        assert.equal(r.normNoticeHidden, true);
        assert.equal(r.normHierCapsHidden, true);
        assert.equal(r.capNoticeHidden, false);
        assert.ok(r.covInspectorText.includes("big.html") && r.covInspectorText.includes("big.css"));
        assert.ok(r.hierCapsText.includes("big.html") && r.hierCapsText.includes("big.css"));
        assert.ok(r.hierDetailText.includes("big.html"));
        assert.ok(r.posted.some((m) => m.type === "inspectOmittedFile"));
        assert.ok(r.posted.some((m) => m.type === "openSource"));
        assert.ok(r.posted.some((m) => m.type === "requestExpandedFileDetail" && m.fileId === "big.html"));
      } finally {
        fs.rmSync(edgeDir, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(dirCaps, { recursive: true, force: true });
    fs.rmSync(dirNormal, { recursive: true, force: true });
  }
});

test("Objective 4: Python->C++ native binding covers provider & fallback, direct/aliased, multiline/chained, TU-private static, overloaded/ambiguous, shadowed, no-provider, and unresolved registration", async () => {
  const dir = makeTempDir("cl-v110-pybind-");
  try {
    writeFiles(dir, {
      "native/ext.cpp": [
        "static int work(int x) { return x + 10; }",
        "int helper_fn(int x) { return x * 2; }",
        "int ov_fn(int x) { return x; }",
        "double ov_fn(double x) { return x; }",
        "int bad_call(int x) { return x; }",
        "",
        "PYBIND11_MODULE(",
        "    native_ext,",
        "    m",
        ") {",
        "    m.def(",
        '        "compute",',
        "        &work,",
        '        "Compute value"',
        "    )",
        '    .def("helper", &helper_fn);',
        '    m.def("ov", &ov_fn);',
        '    m.def("missing_reg", &does_not_exist);',
        '    m.def("lam_reg", [](int x) { return bad_call(x); });',
        "}",
      ].join("\n"),
      "native/other.cpp": [
        "static int work(int x) { return x * 99; }",
        "static int other_private(int x) { return x; }",
      ].join("\n"),
      "py/consumer.py": [
        "import native_ext",
        "import native_ext as n",
        "from native_ext import compute as c",
        "",
        "def run_all(x):",
        "    a = native_ext.compute(x)",
        "    b = n.compute(a)",
        "    d = c(b)",
        "    e = n.helper(d)",
        "    f = n.ov(e)",
        "    g = n.missing_reg(f)",
        "    h = n.lam_reg(g)",
        "    return h",
        "",
        "def run_shadow_param(n):",
        "    return n.compute(1)",
        "",
        "def run_shadow_local():",
        "    import native_ext as n",
        "    n = object()",
        "    return n.compute(1)",
      ].join("\n"),
    });

    const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const normRel = (uri) => path.relative(dir, uri.fsPath).split(path.sep).join("/");
    const SK = { Function: 11 };

    // Case A: Provider with DefinitionProvider fallback (Call Hierarchy empty on helper_fn, work present)
    const fallbackVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: () => ({ isActive: true }) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1) => {
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            const rel = normRel(arg1);
            if (rel === "native/ext.cpp") {
              return [
                { name: "work", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 41), selectionRange: mkRange(0, 11, 0, 15), children: [] },
                { name: "helper_fn", detail: "(int x)", kind: SK.Function, range: mkRange(1, 0, 1, 38), selectionRange: mkRange(1, 4, 1, 13), children: [] },
                { name: "ov_fn", detail: "(int x)", kind: SK.Function, range: mkRange(2, 0, 2, 30), selectionRange: mkRange(2, 4, 2, 9), children: [] },
                { name: "ov_fn", detail: "(double x)", kind: SK.Function, range: mkRange(3, 0, 3, 36), selectionRange: mkRange(3, 7, 3, 12), children: [] },
                { name: "bad_call", detail: "(int x)", kind: SK.Function, range: mkRange(4, 0, 4, 33), selectionRange: mkRange(4, 4, 4, 12), children: [] },
              ];
            }
            if (rel === "native/other.cpp") {
              return [
                { name: "work", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 41), selectionRange: mkRange(0, 11, 0, 15), children: [] },
                { name: "other_private", detail: "(int x)", kind: SK.Function, range: mkRange(1, 0, 1, 46), selectionRange: mkRange(1, 11, 1, 24), children: [] },
              ];
            }
          }
          return [];
        },
      },
    };

    const gProv = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: fallbackVscode });
    const pyProv = gProv.files.find((f) => f.id === "py/consumer.py");

    // Direct, aliased, from-import, and chained .def() all resolve to native/ext.cpp (never other.cpp!)
    const callEdge = gProv.workspaceEdges.find((e) => e.source === "py/consumer.py" && e.target === "native/ext.cpp" && e.kind === "call");
    assert.ok(callEdge);
    assert.ok(callEdge.symbols.some((s) => s.startsWith("compute -> work")));
    assert.ok(callEdge.symbols.some((s) => s.startsWith("helper -> helper_fn")));
    assert.equal(gProv.workspaceEdges.some((e) => e.target === "native/other.cpp"), false);

    // Overloaded, missing_reg, lambda (must not falsely capture bad_call!), and both shadowed cases stay unknown
    const ukList = pyProv.unknownCalls;
    assert.equal(ukList.some((u) => u.ownerName === "run_all" && (u.target === "native_ext.compute" || u.target === "n.compute" || u.target === "c" || u.target === "n.helper")), false);
    assert.ok(ukList.some((u) => u.target.includes("n.ov")));
    assert.ok(ukList.some((u) => u.target.includes("n.missing_reg")));
    assert.ok(ukList.some((u) => u.target.includes("n.lam_reg")));
    assert.ok(ukList.some((u) => u.ownerName === "run_shadow_param" && u.expression.includes("n.compute")));
    assert.ok(ukList.some((u) => u.ownerName === "run_shadow_local" && u.expression.includes("n.compute")));

    // Case B: No VS Code C++ provider -> ALL native calls absent (stay honest unknown, import preserved, zero invented defs)
    const gNoProv = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: null });
    assert.equal(gNoProv.workspaceEdges.some((e) => e.source === "py/consumer.py" && e.kind === "call"), false, "Must have zero native call edges without VS Code provider");
    assert.ok(gNoProv.workspaceEdges.some((e) => e.source === "py/consumer.py" && e.target === "native/ext.cpp" && e.kind === "import"), "Must preserve import edge");
    assert.equal(gNoProv.hierarchy.definitions.filter((d) => d.file === "native/ext.cpp").length, 0, "Must never invent C++ definitions without provider");
    const pyNoProv = gNoProv.files.find((f) => f.id === "py/consumer.py");
    assert.ok(pyNoProv.unknownCalls.some((u) => u.ownerName === "run_all" && u.expression.includes("n.compute")));
    assert.ok(pyNoProv.unknownCalls.some((u) => u.ownerName === "run_all" && u.expression.includes("native_ext.compute")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v11-live four-language smoke fixture verifies cross-file calls, pybind11, CSS ring, HTML link, and isolated F5 demo", async () => {
  const fixtureDir = path.join(EXTENSION_ROOT, "test", "fixtures", "v11-live");
  assert.ok(fs.existsSync(fixtureDir), "test/fixtures/v11-live must exist");

  // 1. Without C++ provider: all 4 languages discovered, py->py, py->html resource, html<->html, 3-sheet CSS ring, py->bindings.cpp import, ZERO native call edges
  const gNoProv = await analyzeWorkspace(fixtureDir, { extensionRoot: EXTENSION_ROOT, vscode: null });
  assert.deepEqual(gNoProv.languages, ["python", "cpp", "html", "css"]);
  assert.ok(gNoProv.workspaceEdges.some((e) => e.source === "py/app.py" && e.target === "py/helpers.py"));
  assert.ok(gNoProv.workspaceEdges.some((e) => e.source === "py/app.py" && e.target === "web/index.html" && e.kind === "resource"));
  assert.ok(gNoProv.workspaceEdges.some((e) => e.source === "web/index.html" && e.target === "web/styles/ring_a.css" && e.kind === "stylesheet"));
  assert.ok(gNoProv.workspaceEdges.some((e) => e.source === "web/index.html" && e.target === "web/about.html" && e.kind === "navigation"));
  assert.ok(gNoProv.workspaceEdges.some((e) => e.source === "web/styles/ring_c.css" && e.target === "web/styles/ring_a.css" && e.kind === "css_import"));
  assert.ok(gNoProv.workspaceEdges.some((e) => e.source === "py/app.py" && e.target === "native/bindings.cpp" && e.kind === "import"));
  assert.equal(gNoProv.workspaceEdges.some((e) => e.source === "py/app.py" && e.target === "native/math_core.cpp" && e.kind === "call"), false);
  const f5File = gNoProv.files.find((f) => f.id === "py/f5_exception_demo.py");
  assert.ok(f5File && f5File.parseError === null);

  // 2. With C++ provider: py/app.py n.compute(value) resolves to native/math_core.cpp::work
  const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
  const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const normRel = (uri) => path.relative(fixtureDir, uri.fsPath).split(path.sep).join("/");
  const SK = { Function: 11 };
  const fakeVscode = {
    SymbolKind: SK,
    Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    Uri: { file: mkUri },
    extensions: { getExtension: () => ({ isActive: true }) },
    workspace: { isTrusted: true, textDocuments: [] },
    commands: {
      executeCommand: async (cmd, arg1) => {
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          const rel = normRel(arg1);
          if (rel === "native/math_core.cpp") {
            return [
              { name: "helper_scale", detail: "(int x)", kind: SK.Function, range: mkRange(2, 0, 4, 1), selectionRange: mkRange(2, 4, 2, 16), children: [] },
              { name: "work", detail: "(int x)", kind: SK.Function, range: mkRange(6, 0, 8, 1), selectionRange: mkRange(6, 4, 6, 8), children: [] },
            ];
          }
          if (rel === "native/math_core.hpp") {
            return [
              { name: "helper_scale", detail: "(int x)", kind: SK.Function, range: mkRange(2, 0, 2, 23), selectionRange: mkRange(2, 4, 2, 16), children: [] },
              { name: "work", detail: "(int x)", kind: SK.Function, range: mkRange(3, 0, 3, 15), selectionRange: mkRange(3, 4, 3, 8), children: [] },
            ];
          }
        }
        return [];
      },
    },
  };
  const gProv = await analyzeWorkspace(fixtureDir, { extensionRoot: EXTENSION_ROOT, vscode: fakeVscode });
  assert.ok(
    gProv.workspaceEdges.some((e) => e.source === "py/app.py" && e.target === "native/math_core.cpp" && e.kind === "call" && e.symbols.some((s) => s.startsWith("compute -> work")))
  );
  const pyAppNoProv = gNoProv.files.find((f) => f.id === "py/app.py");
  assert.ok(pyAppNoProv.unknownCalls.some((u) => /n\.compute/.test(u.target || u.expression || "")));
  const pyApp = gProv.files.find((f) => f.id === "py/app.py");
  assert.equal(pyApp.unknownCalls.some((u) => /n\.compute/.test(u.target || u.expression || "")), false);
});
