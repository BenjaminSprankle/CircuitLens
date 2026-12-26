const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough } = require("../src/walkthrough");
const { NavigationState } = require("../src/navigationState");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const SAMPLE_PROJECT = path.join(EXTENSION_ROOT, "sample-project");

function createDomHarness(html) {
  const elementsById = new Map();

  class ClassList {
    constructor(el) {
      this.el = el;
    }
    _list() {
      const raw = this.el._attrs.get("class") || "";
      return raw.split(/\s+/).filter(Boolean);
    }
    _set(list) {
      this.el._attrs.set("class", Array.from(new Set(list)).join(" "));
    }
    add(...names) {
      const cur = this._list();
      for (const n of names) if (n) cur.push(n);
      this._set(cur);
    }
    remove(...names) {
      const drop = new Set(names);
      this._set(this._list().filter((c) => !drop.has(c)));
    }
    contains(name) {
      return this._list().includes(name);
    }
    toggle(name, force) {
      const has = this.contains(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next && !has) this.add(name);
      if (!next && has) this.remove(name);
      return next;
    }
  }

  function decodeEntities(s) {
    return String(s || "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&")
      .replace(/&rarr;/g, "→")
      .replace(/&larr;/g, "←")
      .replace(/&middot;/g, "·")
      .replace(/&times;/g, "×")
      .replace(/&minus;/g, "−");
  }

  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.children = [];
      this.parentNode = null;
      this._attrs = new Map();
      this._listeners = new Map();
      this._text = "";
      this._innerHTML = "";
      this.style = {};
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.classList = new ClassList(this);
      this.dataset = new Proxy(
        {},
        {
          get: (_, prop) => {
            const attrName = "data-" + String(prop).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
            return this._attrs.get(attrName);
          },
          set: (_, prop, val) => {
            const attrName = "data-" + String(prop).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
            this._attrs.set(attrName, String(val));
            return true;
          },
        }
      );
    }
    get id() {
      return this._attrs.get("id") || "";
    }
    set id(v) {
      this._attrs.set("id", String(v));
      elementsById.set(String(v), this);
    }
    get className() {
      return this._attrs.get("class") || "";
    }
    set className(v) {
      this._attrs.set("class", String(v));
    }
    get clientWidth() {
      return 1200;
    }
    get clientHeight() {
      return 800;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 };
    }
    setAttribute(k, v) {
      this._attrs.set(k, String(v));
      if (k === "id") elementsById.set(String(v), this);
      if (k === "checked") this.checked = true;
    }
    getAttribute(k) {
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this._attrs.has(k);
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v ?? "");
      this._innerHTML = this._text;
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(htmlStr) {
      this._innerHTML = String(htmlStr || "");
      this.children = [];
      this._text = "";
      parseHtmlFragment(this._innerHTML, this);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      ev.currentTarget = this;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => { ev._stopped = true; });
      const list = this._listeners.get(ev.type) || [];
      for (const fn of list) fn.call(this, ev);
      if (!ev._stopped && this.parentNode) {
        this.parentNode.dispatchEvent(ev);
      }
    }
    click() {
      this.dispatchEvent({ type: "click", button: 0 });
    }
    focus() {
      document.activeElement = this;
    }
    blur() {
      if (document.activeElement === this) document.activeElement = null;
    }
    matches(selector) {
      return selector.split(",").some((part) => matchSimpleSelector(this, part.trim()));
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
  }

  function matchSimpleSelector(el, sel) {
    if (!sel) return false;
    let rest = sel;
    const attrRegex = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
    let am;
    while ((am = attrRegex.exec(sel)) !== null) {
      const val = el.getAttribute(am[1]);
      if (val === null) return false;
      if (am[2] !== undefined && val !== am[2]) return false;
    }
    rest = rest.replace(attrRegex, "");
    const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[1].length);
    }
    const idMatches = rest.match(/#([a-zA-Z0-9_-]+)/g) || [];
    for (const im of idMatches) {
      if (el.id !== im.slice(1)) return false;
    }
    const clsMatches = rest.match(/\.([a-zA-Z0-9_-]+)/g) || [];
    for (const cm of clsMatches) {
      if (!el.classList.contains(cm.slice(1))) return false;
    }
    return true;
  }

  const VOID_TAGS = new Set(["meta", "link", "input", "br", "hr", "img"]);

  function parseHtmlFragment(fragment, rootEl) {
    const stack = [rootEl];
    const tokenRe = /<(\/?)([a-zA-Z0-9_-]+)([^>]*?)(\/?)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(fragment)) !== null) {
      if (m[5] !== undefined) {
        const text = decodeEntities(m[5]);
        if (text) stack[stack.length - 1]._text += text;
        continue;
      }
      const isClose = m[1] === "/";
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || "";
      const selfClose = m[4] === "/" || VOID_TAGS.has(tag);

      if (isClose) {
        if (stack.length > 1) stack.pop();
        continue;
      }

      const el = new MiniElement(tag);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const name = am[1];
        const val = am[2] !== undefined ? decodeEntities(am[2]) : "";
        el.setAttribute(name, val);
      }
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) {
        stack.push(el);
      }
    }
  }

  const rootDoc = new MiniElement("html");
  parseHtmlFragment(html, rootDoc);

  const docListeners = new Map();
  const winListeners = new Map();

  const document = {
    activeElement: null,
    createElement: (tag) => new MiniElement(tag),
    createElementNS: (_, tag) => new MiniElement(tag),
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: (sel) => rootDoc.querySelector(sel),
    querySelectorAll: (sel) => rootDoc.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent: (ev) => {
      for (const fn of docListeners.get(ev.type) || []) fn(ev);
    },
  };

  const postedMessages = [];
  let webviewState = null;
  const windowObj = {
    document,
    performance: { now: () => Date.now() },
    requestAnimationFrame: (fn) => { fn(Date.now()); return 1; },
    cancelAnimationFrame: () => {},
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchMessage: (data) => {
      for (const fn of winListeners.get("message") || []) {
        fn({ data });
      }
    },
    dispatchKeydown: (key) => {
      for (const fn of winListeners.get("keydown") || []) {
        fn({ key, preventDefault() {} });
      }
    },
  };
  windowObj.window = windowObj;

  return {
    document,
    window: windowObj,
    postedMessages,
    acquireVsCodeApi: () => ({
      postMessage: (msg) => postedMessages.push(msg),
      getState: () => webviewState,
      setState: (next) => { webviewState = next; },
    }),
  };
}

test("webview smoke harness exercises value tracing in both directions, source open, tours, search, and escaping", async () => {
  const graph = await analyzeWorkspace(SAMPLE_PROJECT, { extensionRoot: EXTENSION_ROOT });
  const nav = new NavigationState(graph);
  const html = buildWebviewHtml({
    cspSource: "vscode-webview://test",
    styleUri: "vscode-webview://test/circuit.css",
    layoutUri: "vscode-webview://test/layout.js",
    traceUri: "vscode-webview://test/dataflowTrace.js",
    presentationUri: "vscode-webview://test/presentation.js",
    scriptUri: "vscode-webview://test/circuit.js",
    nonce: "smokenonce",
  });

  const harness = createDomHarness(html);
  const sandbox = {
    window: harness.window,
    document: harness.document,
    acquireVsCodeApi: harness.acquireVsCodeApi,
    performance: harness.window.performance,
    requestAnimationFrame: harness.window.requestAnimationFrame,
    cancelAnimationFrame: harness.window.cancelAnimationFrame,
    setTimeout: harness.window.setTimeout,
    clearTimeout: harness.window.clearTimeout,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    console,
  };

  for (const file of ["media/layout.js", "media/dataflowTrace.js", "media/presentation.js", "media/circuit.js"]) {
    const code = fs.readFileSync(path.join(EXTENSION_ROOT, file), "utf8");
    vm.runInNewContext(code, sandbox, { filename: file });
  }

  // Initial ready handshake
  assert.equal(harness.postedMessages[0].type, "ready");

  // Deliver real sample-project graphData
  const wt = buildWalkthrough(graph, { mode: "quick" });
  harness.window.dispatchMessage({
    type: "graphData",
    graph,
    navigation: nav.getSnapshot(),
    walkthrough: wt,
    fileWalkthrough: null,
  });

  // 1. Verify chips rendered on SVG canvas and select main.py
  const chips = harness.document.querySelectorAll(".chip-group");
  assert.ok(chips.length >= 5, "Should render file chips on canvas");
  const mainChip = chips.find((c) => c.getAttribute("data-node-id") === "main.py");
  assert.ok(mainChip, "main.py chip should exist");
  mainChip.click();

  const inspector = harness.document.getElementById("inspector");
  assert.equal(inspector.classList.contains("closed"), false, "Inspector should open on chip click");

  // 2. Choose `readings` value inside main.py inspector to trace both directions
  const valueBtns = inspector.querySelectorAll("[data-trace-id]");
  const readingsBtn = valueBtns.find((b) => b.textContent.includes("readings"));
  assert.ok(readingsBtn, "main.py inspector should offer Trace button for readings");
  readingsBtn.click();

  assert.ok(harness.document.getElementById("inspector-title").textContent.includes("readings"));
  const backSteps = inspector.querySelectorAll(".trace-step-card");
  assert.ok(backSteps.length >= 4, "Should show backward and forward trace steps for readings");

  // Switch direction tabs (Source -> Consumers -> Both)
  const srcTab = inspector.querySelector('[data-trace-dir="backward"]');
  const fwdTab = inspector.querySelector('[data-trace-dir="forward"]');
  const bothTab = inspector.querySelector('[data-trace-dir="both"]');
  assert.ok(srcTab && fwdTab && bothTab);
  srcTab.click();
  assert.ok(inspector.querySelectorAll(".trace-step-card").length >= 1, "Backward source steps visible");
  fwdTab.click();
  assert.ok(inspector.querySelectorAll(".trace-step-card").length >= 1, "Forward consumer steps visible");
  bothTab.click();

  // Step Next / Prev and trigger Open Code from a trace step
  harness.document.getElementById("btn-trace-step-next").click();
  harness.document.getElementById("btn-trace-step-prev").click();

  const openBtns = inspector.querySelectorAll("[data-trace-open-file]");
  assert.ok(openBtns.length > 0, "Trace steps must have Open Code buttons");
  openBtns[0].click();
  const openMsg = harness.postedMessages.at(-1);
  assert.equal(openMsg.type, "openSource");
  assert.ok(typeof openMsg.filePath === "string" && openMsg.line >= 1);

  // Also test header Open Code button
  harness.document.getElementById("btn-open-source").click();
  assert.equal(harness.postedMessages.at(-1).type, "openSource");

  // Return back to file details via <- Back
  harness.document.getElementById("btn-trace-back").click();
  assert.equal(harness.document.getElementById("inspector-title").textContent, "main.py");

  // 3. Test Search (/) for value `alerts`
  const searchInput = harness.document.getElementById("search-input");
  searchInput.value = "alerts";
  searchInput.dispatchEvent({ type: "input" });
  const searchItems = harness.document.getElementById("search-results").querySelectorAll(".search-item");
  assert.ok(searchItems.some((item) => item.textContent.includes("alerts")), "Search should surface VALUE results");
  const alertValItem = searchItems.find((item) => item.textContent.includes("VALUE") && item.textContent.includes("alerts"));
  assert.ok(alertValItem, "Search should find alerts VALUE");
  alertValItem.click();
  assert.ok(harness.document.getElementById("inspector-title").textContent.includes("alerts"));

  // 4. Test Walkthrough (Overview, Value Flow, Full Tour toggle, and File Tour on zoom)
  harness.document.getElementById("btn-walkthrough").click();
  const wtCard = harness.document.getElementById("walkthrough-card");
  assert.equal(wtCard.classList.contains("hidden"), false);
  harness.document.getElementById("btn-wt-next").click();
  harness.document.getElementById("btn-wt-prev").click();

  // Toggle Full Tour -> verify requestFullWalkthrough emitted & handled
  harness.document.getElementById("btn-wt-mode").click();
  assert.equal(harness.postedMessages.at(-1).type, "requestFullWalkthrough");
  harness.window.dispatchMessage({
    type: "fullWalkthroughData",
    steps: buildWalkthrough(graph, { mode: "full" }),
  });
  assert.equal(harness.document.getElementById("btn-wt-mode").textContent, "Quick Path");

  // Zoom into pipeline/ingest.py and deliver lazy fileWalkthrough
  nav.openFile("pipeline/ingest.py");
  const ingestFile = graph.files.find((f) => f.id === "pipeline/ingest.py");
  harness.window.dispatchMessage({
    type: "navigationUpdate",
    navigation: nav.getSnapshot(),
    fileWalkthrough: buildFileWalkthrough(ingestFile, graph.dataFlow),
  });
  assert.ok(harness.document.getElementById("wt-badge").textContent === "FILE OVERVIEW");
  harness.document.getElementById("btn-wt-close").click();

  // 5. Verify project text HTML escaping (no raw injected HTML elements)
  const xssGraph = {
    workspaceRoot: "/tmp/<img src=x onerror=alert(1)>",
    files: [
      {
        id: "evil.py",
        path: "evil.py",
        name: "evil.py",
        docstring: '<script>alert("xss")</script><img src=x onerror=alert(1)>',
        lineCount: 5,
        incomingFiles: [],
        entryInfo: { kind: "library", entryLine: 1 },
        metrics: { classes: 0, functions: 1, imports: 0, externalImports: 0, unresolvedImports: 0, dynamicRefs: 0, unresolvedRefs: 0, outputs: 0 },
        internal: { inputs: [], components: [], outputs: [], edges: [] },
      },
    ],
    workspaceEdges: [],
    dataFlow: { nodes: [], edges: [] },
    summary: { fileCount: 1, workspaceEdgeCount: 0, parseErrors: 0, dynamicRefCount: 0, unresolvedRefCount: 0 },
  };
  harness.window.dispatchMessage({
    type: "graphData",
    graph: xssGraph,
    navigation: new NavigationState(xssGraph).getSnapshot(),
    walkthrough: buildWalkthrough(xssGraph),
  });
  const evilChip = harness.document.querySelector('[data-node-id="evil.py"]');
  evilChip.click();
  assert.equal(inspector.querySelectorAll("img").length, 0, "Untrusted docstring must be escaped, never parsed as <img>");
  assert.equal(inspector.querySelectorAll("script").length, 0, "Untrusted docstring must never inject <script>");
});

test("integrated host + webview tests level selector, persistence, targeted file/function/method tours, search, trace, and rescan", async () => {
  const { createRequire } = require("node:module");
  const entry = require.resolve("../extension");
  const load = createRequire(entry);
  const globalStore = new Map();
  let scanCount = 0;

  function bootHostWithWebview() {
    const commands = {};
    const openedSources = [];
    const panel = {
      webview: {
        html: "",
        cspSource: "vscode-webview://test",
        asWebviewUri: (f) => String(f),
        postMessage: (msg) => {
          // Deliver host message asynchronously/synchronously into webview DOM
          harness.window.dispatchMessage(msg);
        },
        onDidReceiveMessage: (handler) => {
          panel._receive = handler;
        },
      },
      reveal() {},
      onDidDispose: (handler) => {
        panel._dispose = handler;
      },
    };

    const vscode = {
      commands: { registerCommand: (id, h) => { commands[id] = h; } },
      workspace: {
        workspaceFolders: [{ uri: { fsPath: SAMPLE_PROJECT } }],
        getConfiguration: () => ({ get: (_, fallback) => fallback }),
        openTextDocument: async (uri) => ({ uri, lineCount: 200 }),
      },
      Uri: { file: (f) => f },
      ViewColumn: { Beside: 2, One: 1 },
      StatusBarAlignment: { Right: 2 },
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Selection: class { constructor(a, b) { this.anchor = a; this.active = b; } },
      Range: class { constructor(a, b) { this.start = a; this.end = b; } },
      TextEditorRevealType: { InCenter: 2 },
      window: {
        activeTextEditor: undefined,
        createStatusBarItem: () => ({ show() {} }),
        createWebviewPanel: () => panel,
        showTextDocument: async (doc) => {
          const ed = { selection: null, revealRange(r) { openedSources.push({ path: doc.uri, line: r.start.line + 1 }); } };
          return ed;
        },
        showWarningMessage() {},
        showErrorMessage() {},
      },
    };

    const mod = { exports: {} };
    vm.runInNewContext(fs.readFileSync(entry, "utf8"), {
      module: mod,
      require: (id) => {
        if (id === "vscode") return vscode;
        if (id === "./src/analyzerRunner") {
          const realRunner = load("./src/analyzerRunner");
          return {
            ...realRunner,
            analyzeWorkspace: async (root, opts) => {
              scanCount += 1;
              return realRunner.analyzeWorkspace(root, opts);
            },
          };
        }
        return load(id);
      },
    });

    const context = {
      extensionPath: EXTENSION_ROOT,
      subscriptions: [],
      globalState: {
        get: (k) => globalStore.get(k),
        update: async (k, v) => { globalStore.set(k, v); },
      },
    };

    mod.exports.activate(context);
    commands["circuitlens.openWorkspaceMap"]();

    // Wait for HTML shell to exist, then mount headless DOM wired directly to panel._receive
    const harness = createDomHarness(panel.webview.html);
    const pendingHostPromises = [];
    const bridgedApi = () => ({
      postMessage: (msg) => {
        harness.postedMessages.push(msg);
        if (panel._receive) {
          pendingHostPromises.push(Promise.resolve(panel._receive(msg)));
        }
      },
      getState: () => null,
      setState: () => {},
    });

    const sandbox = {
      window: harness.window,
      document: harness.document,
      acquireVsCodeApi: bridgedApi,
      performance: harness.window.performance,
      requestAnimationFrame: harness.window.requestAnimationFrame,
      cancelAnimationFrame: harness.window.cancelAnimationFrame,
      setTimeout: harness.window.setTimeout,
      clearTimeout: harness.window.clearTimeout,
      Map,
      Set,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Math,
      JSON,
      console,
    };

    for (const file of ["media/layout.js", "media/dataflowTrace.js", "media/presentation.js", "media/circuit.js"]) {
      vm.runInNewContext(fs.readFileSync(path.join(EXTENSION_ROOT, file), "utf8"), sandbox, { filename: file });
    }

    async function flushHost() {
      while (pendingHostPromises.length > 0) {
        const batch = pendingHostPromises.splice(0, pendingHostPromises.length);
        await Promise.all(batch);
      }
    }

    return { harness, panel, flushHost, openedSources };
  }

  // Session 1: New user defaults to Beginner
  const s1 = bootHostWithWebview();
  await s1.flushHost();
  assert.equal(scanCount, 1);

  const levelSwitch = s1.harness.document.getElementById("level-switch");
  const begBtn = levelSwitch.querySelector('[data-level="beginner"]');
  const devBtn = levelSwitch.querySelector('[data-level="developer"]');
  const expBtn = levelSwitch.querySelector('[data-level="expert"]');
  assert.equal(begBtn.getAttribute("aria-checked"), "true", "Default level for new user must be Beginner");

  // Start trace on `readings` in main.py, then switch levels via keyboard + click without rescanning
  s1.harness.document.querySelector('[data-node-id="main.py"]').click();
  const readingsBtn = s1.harness.document
    .getElementById("inspector")
    .querySelectorAll("[data-trace-id]")
    .find((b) => b.textContent.includes("readings"));
  assert.ok(readingsBtn);
  readingsBtn.click();
  const begTraceText = s1.harness.document.getElementById("inspector-body").textContent;
  assert.ok(begTraceText.includes("Where This Comes From"));

  // ArrowRight on level-switch moves Beginner -> Developer without rescanning
  levelSwitch.dispatchEvent({ type: "keydown", key: "ArrowRight" });
  await s1.flushHost();
  assert.equal(scanCount, 1, "Switching level must NOT rescan workspace");
  assert.equal(devBtn.getAttribute("aria-checked"), "true");
  assert.ok(s1.harness.document.getElementById("inspector-title").textContent.includes("readings"));
  assert.ok(s1.harness.document.getElementById("inspector-body").textContent.includes("Where It Comes From"));

  // Targeted file tour from File Inspector
  s1.harness.document.getElementById("btn-trace-back").click();
  s1.harness.document.getElementById("btn-tour-file").click();
  await s1.flushHost();
  assert.equal(s1.harness.document.getElementById("wt-badge").textContent, "FILE OVERVIEW");

  // Search for a class method (`AnomalyDetector.evaluate` or `SensorReading`) and launch Tour
  const searchInput = s1.harness.document.getElementById("search-input");
  searchInput.value = "AnomalyDetector";
  searchInput.dispatchEvent({ type: "input" });
  const tourBtns = s1.harness.document.getElementById("search-results").querySelectorAll(".search-tour-btn");
  assert.ok(tourBtns.length >= 1, "Method search result should have a Tour button");
  tourBtns[0].click();
  await s1.flushHost();
  assert.ok(
    s1.harness.document.getElementById("wt-badge").textContent.includes("METHOD"),
    "Touring a class method from search should open a METHOD tour"
  );

  // Switch level to Expert while inside the targeted method tour (keeps same callable & advances steps cleanly)
  expBtn.click();
  await s1.flushHost();
  assert.equal(scanCount, 1, "Switching to Expert during method tour must NOT rescan");
  assert.equal(expBtn.getAttribute("aria-checked"), "true");
  s1.harness.document.getElementById("btn-wt-next").click();
  assert.equal(s1.harness.document.getElementById("wt-progress").textContent, "Step 2 of 3");
  assert.ok(s1.harness.document.getElementById("wt-details").textContent.includes("L"));

  // Source jump from walkthrough card
  const openCodeBtn = s1.harness.document.getElementById("wt-details").querySelector("[data-wt-open]");
  assert.ok(openCodeBtn);
  openCodeBtn.click();
  await s1.flushHost();
  assert.ok(s1.openedSources.length >= 1);

  // Return from method tour to file tour, then back to project
  s1.harness.document.getElementById("btn-wt-return").click();
  assert.equal(s1.harness.document.getElementById("wt-badge").textContent, "FILE OVERVIEW");
  s1.harness.document.getElementById("btn-back").click();
  await s1.flushHost();

  // Rescan keeps Expert preference
  s1.harness.document.getElementById("btn-refresh").click();
  await s1.flushHost();
  assert.equal(scanCount, 2);
  assert.equal(expBtn.getAttribute("aria-checked"), "true");

  // Verify ONLY preference is persisted in globalState
  assert.deepEqual(Array.from(globalStore.keys()), ["circuitlens.experienceLevel"]);
  assert.equal(globalStore.get("circuitlens.experienceLevel"), "expert");

  // Session 2: Dispose panel and reopen -> restores Expert preference
  s1.panel._dispose();
  const s2 = bootHostWithWebview();
  await s2.flushHost();
  assert.equal(
    s2.harness.document.getElementById("level-switch").querySelector('[data-level="expert"]').getAttribute("aria-checked"),
    "true",
    "Reopening panel must restore persisted experienceLevel from VS Code globalState"
  );
});
