const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { NavigationState } = require("../src/navigationState");
const { createScanProgress, trackFileQueue } = require("../src/scanProgress");
const { buildWebviewHtml } = require("../src/webviewHtml");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const SAMPLE_PROJECT = path.join(EXTENSION_ROOT, "sample-project");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

test("progress counts each eligible file once, stays monotonic and limits updates", () => {
  const updates = [];
  const progress = createScanProgress((u) => updates.push(u));
  const files = Array.from({ length: 1000 }, (_, i) => `f${i}.py`);
  progress.startFiles(files);
  for (const file of files) {
    progress.filesDone([file, "not-eligible.py"]);
    progress.filesDone([file]);
  }
  assert.deepEqual(updates[0], { phase: "analyzing" }, "activity, not 0%, before the first file finishes");
  assert.equal(updates.length, 101, "one update per whole percent");
  assert.equal(updates[1].completed, 10, "the first percentage shown is 1%");
  assert.ok(updates.slice(2).every((u, i) => u.completed > updates[i + 1].completed));
  assert.deepEqual(updates.at(-1), { phase: "analyzing", completed: 1000, total: 1000, unit: "files" });

  const unknown = [];
  const unmeasured = createScanProgress((u) => unknown.push(u));
  unmeasured.startFiles(null);
  unmeasured.filesDone(["a.py"]);
  assert.deepEqual(unknown, [{ phase: "analyzing" }], "an unknown total never shows a count");
});

test("a file finishes only after its last queued lookup", () => {
  const done = [];
  const queue = ["b", "a", "b"];
  const tracker = trackFileQueue((files) => done.push(...files), ["a", "b", "empty"], queue);
  assert.deepEqual(done, ["empty"]);
  tracker.start("b");
  tracker.start("a");
  assert.deepEqual(done, ["empty"]);
  tracker.start("b");
  assert.deepEqual(done, ["empty", "a"]);
  tracker.finish();
  assert.deepEqual(done, ["empty", "a", "b"]);
});

test("a real mixed scan reports honest phases and the callback does not change results", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-progress-"));
  try {
    fs.writeFileSync(path.join(dir, "a.py"), "def alpha():\n    return 1\n");
    fs.writeFileSync(path.join(dir, "b.js"), "export function beta() { return 2; }\n");
    fs.writeFileSync(path.join(dir, "c.html"), "<html><body><p>hi</p></body></html>\n");
    const updates = [];
    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, onProgress: (u) => updates.push(u) });
    const plain = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    assert.deepEqual(graph, plain);
    assert.equal(updates[0].phase, "discovering");
    const counted = updates.filter((u) => u.unit === "files");
    assert.ok(counted.every((u, i) => u.total === 3 && (i === 0 || u.completed > counted[i - 1].completed)));
    assert.ok(counted[0].completed > 0, "never shows 0%");
    assert.equal(counted.at(-1).completed, 3);
    assert.equal(updates.at(-1).phase, "building");
    assert.equal(updates.at(-1).total, undefined, "building the map never claims a percentage");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Answers every provider call on a later tick. Only C++ needs provider symbols.
function createProviders(root, log) {
  const at = (line, character) => ({ line, character });
  return {
    SymbolKind: { Function: 11 },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Uri: { file: (fsPath) => ({ scheme: "file", fsPath, path: fsPath }) },
    workspace: { isTrusted: true, textDocuments: [] },
    commands: {
      async executeCommand(command, uri) {
        await new Promise((resolve) => setImmediate(resolve));
        log.push({ lookup: command });
        if (command !== "vscode.executeDocumentSymbolProvider" || !uri.fsPath.endsWith(".cpp")) return [];
        return fs.readFileSync(uri.fsPath, "utf8").split("\n").flatMap((text, line) => {
          const name = /^int (\w+)\(/.exec(text)?.[1];
          if (!name) return [];
          return [{
            name, detail: "()", kind: 11, children: [],
            range: { start: at(line, 0), end: at(line, text.length) },
            selectionRange: { start: at(line, 4), end: at(line, 4 + name.length) },
          }];
        });
      },
    },
  };
}

// The middle C++, JS, TS and Java file has a call that no static pass can resolve. The last
// file has none, so only its own final lookup can count it.
const SINGLE_LANGUAGE = {
  python: {
    "a.py": "import missing_a\ndef a():\n    return missing_a.go()\n",
    "b.py": "import missing_b\ndef b():\n    return missing_b.go()\n",
    "c.py": "import missing_c\ndef c():\n    return missing_c.go()\n",
  },
  cpp: {
    "a.cpp": "int a() { return 1; }\nint a2() { return 1; }\n",
    "b.cpp": "int b() { return mystery(2); }\n",
    "c.cpp": "int c() { return 3; }\n",
  },
  javascript: {
    "a.js": "export function a() { return 1; }\nexport function a2() { return 1; }\n",
    "b.js": "export function b() { return mystery(2); }\n",
    "c.js": "export function c() { return 3; }\n",
  },
  typescript: {
    "a.ts": "export function a(): number { return 1; }\n",
    "b.ts": "export function b(): number { return mystery(2); }\n",
    "c.ts": "export function c(): number { return 3; }\n",
  },
  java: {
    "A.java": "class A { int a() { return 1; } int a2() { return 1; } }\n",
    "B.java": "class B { int b() { return mystery(2); } }\n",
    "C.java": "class C { int c() { return 3; } }\n",
  },
  html: {
    "a.html": "<html><body><p>a</p></body></html>\n",
    "b.html": "<html><head><style>p { color: blue; }</style></head><body><p>b</p></body></html>\n",
    "c.html": "<html><head><style>p { color: red; }</style></head><body><p>c</p></body></html>\n",
  },
  css: {
    "a.css": "p { color: red; }\n",
    "b.css": "p { color: blue; }\n",
    "c.css": "p { color: green; }\n",
  },
};

for (const [language, sources] of Object.entries(SINGLE_LANGUAGE)) {
  test(`a ${language}-only scan counts files as they finish, never shows 0% and reaches its total`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cl-progress-${language}-`));
    try {
      for (const [name, text] of Object.entries(sources)) fs.writeFileSync(path.join(dir, name), text);
      const log = [];
      const options = { extensionRoot: EXTENSION_ROOT, providerWaitMs: 0 };
      const graph = await analyzeWorkspace(dir, {
        ...options, vscode: createProviders(dir, log), onProgress: (u) => log.push(u),
      });
      const plain = await analyzeWorkspace(dir, { ...options, vscode: createProviders(dir, []) });
      assert.deepEqual(graph, plain, "progress does not change the analysis");
      assert.deepEqual(graph.languages, [language]);

      const updates = log.filter((entry) => entry.phase);
      assert.deepEqual(updates.map((u) => u.phase).filter((p, i, all) => p !== all[i - 1]), ["discovering", "analyzing", "building"]);
      const counted = updates.filter((u) => u.unit === "files");
      assert.deepEqual(updates.find((u) => u.phase === "analyzing"), { phase: "analyzing" });
      assert.deepEqual(counted.map((u) => u.completed), [1, 2, 3]);
      assert.ok(counted.every((u) => u.total === 3));
      if (language !== "html") {
        const lookupsAfterFirst = log.slice(log.indexOf(counted[0])).filter((entry) => entry.lookup);
        assert.ok(lookupsAfterFirst.length > 0, "counting starts while lookups are still running");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("analyzers report their own last file, and hold back files a later pass can change", async () => {
  const analyzers = {
    cpp: (dir, files, options) => require("../src/cppAnalyzer").analyzeCppWorkspace(dir, files, options),
    javascript: (dir, files, options) => require("../src/jsAnalyzer").analyzeJsWorkspace(dir, files, options),
    java: (dir, files, options) => require("../src/javaAnalyzer").analyzeJavaWorkspace(dir, files, options),
    python: async (dir, files, options) => {
      const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
      const providerRuntime = new (require("../src/providerRuntime").ProviderRuntime)({ vscode: options.vscode });
      return require("../src/pythonProviderEnricher").enrichPythonGraphWithProvider(graph, dir, { ...options, providerRuntime });
    },
  };
  // The JS and Java reference pass may still resolve the open call in the middle file.
  const expected = {
    python: ["a.py", "b.py", "c.py"], cpp: ["a.cpp", "b.cpp", "c.cpp"],
    javascript: ["a.js", "c.js"], java: ["A.java", "C.java"],
  };
  for (const [language, analyze] of Object.entries(analyzers)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-last-file-"));
    try {
      const sources = SINGLE_LANGUAGE[language];
      for (const [name, text] of Object.entries(sources)) fs.writeFileSync(path.join(dir, name), text);
      const done = [];
      await analyze(dir, Object.keys(sources), {
        vscode: createProviders(dir, []), providerWaitMs: 0, onFilesDone: (files) => done.push(...files),
      });
      assert.deepEqual(done.sort(), expected[language], language);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createHost() {
  const entry = require.resolve("../extension");
  const load = createRequire(entry);
  const root = SAMPLE_PROJECT;
  const commands = {};
  const messages = [];
  const scans = [];
  const uri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath });
  const disposable = { dispose() {} };
  const panel = {
    webview: {
      asWebviewUri: (u) => u,
      cspSource: "test",
      postMessage: (m) => messages.push(m),
      onDidReceiveMessage: (fn) => { panel.receive = fn; return disposable; },
    },
    reveal() {},
    onDidDispose: (fn) => { panel.dispose = fn; return disposable; },
  };
  const vscode = {
    commands: { registerCommand: (id, fn) => { commands[id] = fn; return disposable; } },
    workspace: {
      getConfiguration: () => ({ get: (_, fallback) => fallback }),
      workspaceFolders: [{ name: "sample", uri: uri(root) }],
    },
    Uri: { file: uri },
    ViewColumn: { One: 1, Beside: 2 },
    StatusBarAlignment: { Right: 2 },
    window: {
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      createWebviewPanel: () => panel,
    },
  };
  const analyzer = {
    analyzeWorkspace: (_, options) => new Promise((resolve, reject) => {
      scans.push({
        options,
        reject,
        resolve: () => resolve({
          workspaceRoot: root,
          files: [{ id: "main.py", path: "main.py", name: "main.py", language: "python", internal: { components: [] } }],
          workspaceEdges: [],
        }),
      });
    }),
  };
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(entry, "utf8"), {
    module: mod, setTimeout, clearTimeout, process,
    require: (id) => (id === "vscode" ? vscode : id === "./src/analyzerRunner" ? analyzer : load(id)),
  });
  mod.exports.activate({ extensionPath: EXTENSION_ROOT, subscriptions: [] });
  return { commands, messages, scans, panel, deactivate: mod.exports.deactivate };
}

test("host ignores duplicate rescans and late progress, and recovers after a failed scan", async () => {
  const host = createHost();
  const types = () => host.messages.map((m) => m.type);
  host.commands["circuitlens.openWorkspaceMap"]();
  const first = host.panel.receive({ type: "ready" });
  const scanId = host.messages.at(-1).scanId;

  host.scans[0].options.onProgress({ phase: "analyzing", completed: 1, total: 2, unit: "files" });
  assert.deepEqual(
    { ...host.messages.at(-1) },
    { phase: "analyzing", completed: 1, total: 2, unit: "files", type: "scanProgress", scanId }
  );

  await host.panel.receive({ type: "refresh" });
  host.commands["circuitlens.openWorkspaceMap"]();
  assert.equal(host.scans.length, 1, "a running scan is reused");

  host.scans[0].reject(new Error("analyzer stopped"));
  await first;
  assert.equal(host.messages.at(-1).type, "error");
  assert.equal(host.messages.at(-1).scanId, scanId);

  const retry = host.panel.receive({ type: "refresh" });
  assert.equal(host.scans.length, 2, "retry works after a failure");
  const before = host.messages.length;
  host.scans[0].options.onProgress({ phase: "building" });
  assert.equal(host.messages.length, before, "an obsolete scan cannot report progress");
  host.scans[1].resolve();
  await retry;
  assert.equal(host.messages.at(-1).type, "graphData");
  assert.equal(host.messages.at(-1).scanId, scanId + 1);

  const last = host.panel.receive({ type: "refresh" });
  host.panel.dispose();
  const closed = host.messages.length;
  host.scans[2].options.onProgress({ phase: "building" });
  host.scans[2].resolve();
  await last;
  assert.equal(host.messages.length, closed, "a closed panel receives nothing");
  assert.equal(types().filter((t) => t === "loading").length, 3);
  host.deactivate();
});

test(
  "real Edge locks CircuitLens from first paint, shows progress, and unlocks only for the active scan",
  { skip: !fs.existsSync(EDGE_PATH) ? "Microsoft Edge not installed" : false },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-scan-ui-"));
    try {
      const graph = await analyzeWorkspace(SAMPLE_PROJECT, { extensionRoot: EXTENSION_ROOT, mode: "full" });
      const navigation = new NavigationState(graph).getSnapshot();
      const nonce = "scantest";
      const media = (name) => pathToFileURL(path.join(EXTENSION_ROOT, "media", name)).href;
      const html = buildWebviewHtml({
        cspSource: "file:", nonce,
        styleUri: media("circuit.css"), layoutUri: media("layout.js"), traceUri: media("dataflowTrace.js"),
        presentationUri: media("presentation.js"), scriptUri: media("circuit.js"),
      });
      const setup = `<script nonce="${nonce}">
        window.posted = []; window.failures = [];
        window.addEventListener("error", (e) => failures.push(e.message));
        window.acquireVsCodeApi = () => ({ postMessage: (m) => posted.push(m), getState: () => null, setState() {} });
      </script>`;
      const data = JSON.stringify({ graph, navigation }).replace(/</g, "\\u003c");
      const driver = `<script nonce="${nonce}">(() => {
        const $ = (id) => document.getElementById(id);
        const out = {};
        const send = (m) => window.dispatchEvent(new MessageEvent("message", { data: m }));
        const key = (k) => {
          const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
          (document.activeElement || document.body).dispatchEvent(e);
          return e.defaultPrevented;
        };
        const ui = () => ({
          locked: $("app").inert, busy: $("app").getAttribute("aria-busy"), overlay: !$("scan-status").classList.contains("hidden"),
          phase: $("scan-phase").textContent, count: $("scan-count").textContent, percent: $("scan-percent").textContent,
          now: $("scan-bar").getAttribute("aria-valuenow"), indeterminate: $("scan-bar").classList.contains("indeterminate"),
        });
        const payload = ${data};
        const map = (scanId) => send({ type: "graphData", scanId, ...structuredClone(payload) });
        try {
          out.firstPaint = ui();
          out.motion = getComputedStyle(document.querySelector(".scan-highlight")).animationName;
          send({ type: "loading", scanId: 1 });
          send({ type: "scanProgress", scanId: 1, phase: "checking", completed: 2, total: 7, unit: "languages" });
          out.checking = ui();
          send({ type: "scanProgress", scanId: 1, phase: "analyzing" });
          out.unmeasured = ui();
          send({ type: "scanProgress", scanId: 1, phase: "analyzing", completed: 85, total: 137, unit: "files" });
          out.analyzing = ui();
          send({ type: "scanProgress", scanId: 0, phase: "analyzing", completed: 1, total: 137, unit: "files" });
          map(0);
          send({ type: "error", scanId: 0, message: "old" });
          out.afterObsolete = ui();

          posted.length = 0;
          const zoom = $("zoom-readout").textContent;
          out.slashPrevented = key("/");
          $("search-input").focus();
          out.searchFocused = document.activeElement === $("search-input");
          $("btn-refresh").click();
          $("board-viewport").dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true }));
          out.lockedPosts = posted.length;
          out.zoomUnchanged = $("zoom-readout").textContent === zoom;
          const hit = document.elementFromPoint(innerWidth / 2, 12);
          out.hitInsideApp = $("app").contains(hit);

          map(1);
          out.ready = ui();
          out.chips = document.querySelectorAll("#circuit-svg .chip-group").length;
          out.slashWorks = key("/") && document.activeElement === $("search-input");

          const search = $("search-input");
          search.value = "main";
          search.dispatchEvent(new Event("input", { bubbles: true }));
          out.resultsBefore = document.querySelectorAll("#search-results button").length;
          $("btn-view").click();
          $("btn-refresh").click();
          $("btn-refresh").click();
          out.refreshPosts = posted.filter((m) => m.type === "refresh").length;
          out.rescan = ui();
          out.searchCleared = search.value === "" && $("search-results").classList.contains("hidden") && !$("search-results").innerHTML;
          out.menuClosed = $("view-popover").classList.contains("hidden");
          out.focusReleased = document.activeElement === document.body;

          send({ type: "loading", scanId: 2 });
          send({ type: "error", scanId: 2, message: "analyzer stopped" });
          out.failed = ui();
          out.failureText = $("empty-state").textContent;
          out.staleChips = document.querySelectorAll("#circuit-svg .chip-group").length;
          // Every control must stay safe to use without a map.
          for (const id of ["tab-hierarchy", "tab-circuit-map", "btn-zoom-in", "btn-fit", "btn-hier-fit", "btn-minimap", "btn-issues-list"]) $(id).click();
          document.querySelectorAll(".level-btn, [data-filter]").forEach((el) => el.click());
          search.value = "main";
          search.dispatchEvent(new Event("input", { bubbles: true }));
          out.staleResults = document.querySelectorAll("#search-results button").length;
          key("Escape");

          $("btn-refresh").click();
          out.retryPosts = posted.filter((m) => m.type === "refresh").length;
          send({ type: "loading", scanId: 3 });
          map(3);
          out.recovered = ui();
          out.recoveredChips = document.querySelectorAll("#circuit-svg .chip-group").length;

          send({ type: "sourceInvalidated" });
          out.invalidated = ui();
        } catch (e) { out.crash = String(e.stack || e); }
        out.failures = failures;
        document.body.innerHTML = "";
        const pre = document.createElement("pre");
        pre.id = "report"; pre.textContent = btoa(unescape(encodeURIComponent(JSON.stringify(out))));
        document.body.append(pre);
      })();</script>`;
      const page = path.join(dir, "page.html");
      fs.writeFileSync(page, html.replace("</head>", `${setup}</head>`).replace("</body>", `${driver}</body>`));
      const dom = execFileSync(EDGE_PATH, [
        "--headless=new", "--disable-gpu", "--no-first-run", "--allow-file-access-from-files", "--window-size=1200,800",
        `--user-data-dir=${path.join(dir, "profile")}`, "--dump-dom", pathToFileURL(page).href,
      ], { encoding: "utf8", timeout: 45000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
      const out = JSON.parse(Buffer.from(dom.match(/id="report">([^<]+)</)[1], "base64").toString("utf8"));

      assert.equal(out.crash, undefined);
      assert.deepEqual(out.failures, []);
      const locked = { locked: true, busy: "true", overlay: true };
      const open = { locked: false, busy: "false", overlay: false };
      const pick = ({ locked, busy, overlay }) => ({ locked, busy, overlay });
      assert.deepEqual(pick(out.firstPaint), locked);
      assert.equal(out.motion, "scan-travel");
      assert.deepEqual(out.checking, {
        ...locked, phase: "Checking language tools", count: "2 of 7 languages", percent: "", now: null, indeterminate: true,
      });
      assert.deepEqual(out.unmeasured, { ...locked, phase: "Analyzing files", count: "", percent: "", now: null, indeterminate: true });
      const analyzing = { ...locked, phase: "Analyzing files", count: "85 of 137 files", percent: "62%", now: "62", indeterminate: false };
      assert.deepEqual(out.analyzing, analyzing);
      assert.deepEqual(out.afterObsolete, analyzing, "obsolete scans cannot change progress or unlock");
      assert.equal(out.slashPrevented, false, "keys pass through to VS Code");
      assert.equal(out.searchFocused, false);
      assert.equal(out.lockedPosts, 0);
      assert.equal(out.zoomUnchanged, true);
      assert.equal(out.hitInsideApp, false);
      assert.deepEqual(pick(out.ready), open);
      assert.ok(out.chips > 0);
      assert.equal(out.slashWorks, true);
      assert.ok(out.resultsBefore > 0);
      assert.equal(out.refreshPosts, 1, "a double click starts one scan");
      assert.deepEqual(pick(out.rescan), locked);
      assert.deepEqual([out.searchCleared, out.menuClosed, out.focusReleased], [true, true, true]);
      assert.deepEqual(pick(out.failed), open);
      assert.equal(out.failureText, "analyzer stopped");
      assert.deepEqual([out.staleChips, out.staleResults], [0, 0]);
      assert.equal(out.retryPosts, 2);
      assert.deepEqual(pick(out.recovered), open);
      assert.equal(out.recoveredChips, out.chips);
      assert.deepEqual(pick(out.invalidated), locked);
      assert.equal(out.invalidated.phase, "Source changed. Updating map");
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (_) {}
    }
  }
);
