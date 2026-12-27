const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { analyzeWorkspace, inspectWorkspaceFile } = require("../src/analyzerRunner");
const { LiveDiagnosticsManager } = require("../src/liveDiagnostics");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");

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
      this.hidden = false;
      this.scrollTop = 0;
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
      if (k === "hidden") this.hidden = true;
    }
    getAttribute(k) {
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this._attrs.has(k);
    }
    removeAttribute(k) {
      this._attrs.delete(k);
      if (k === "hidden") this.hidden = false;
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

function bootWebviewHarness(testOpts = null) {
  const html = buildWebviewHtml({
    cspSource: "vscode-webview://test",
    styleUri: "vscode-webview://test/circuit.css",
    layoutUri: "vscode-webview://test/layout.js",
    traceUri: "vscode-webview://test/dataflowTrace.js",
    presentationUri: "vscode-webview://test/presentation.js",
    scriptUri: "vscode-webview://test/circuit.js",
    nonce: "v07nonce",
  });
  const harness = createDomHarness(html);
  if (testOpts) {
    harness.window.__CIRCUITLENS_TEST_OPTS__ = testOpts;
  }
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
    Infinity,
    NaN,
    parseFloat,
    isFinite,
  };
  vm.createContext(sandbox);
  for (const file of ["layout.js", "dataflowTrace.js", "presentation.js", "circuit.js"]) {
    const code = fs.readFileSync(path.join(EXTENSION_ROOT, "media", file), "utf8");
    vm.runInContext(code, sandbox, { filename: file });
  }
  return harness;
}

function createComplexSmallProject(dir) {
  fs.mkdirSync(path.join(dir, "pkg_alpha"), { recursive: true });
  fs.mkdirSync(path.join(dir, "pkg_beta"), { recursive: true });
  fs.mkdirSync(path.join(dir, "shared"), { recursive: true });
  fs.mkdirSync(path.join(dir, "cli_pkg"), { recursive: true });
  fs.mkdirSync(path.join(dir, "lib_unused"), { recursive: true });

  fs.writeFileSync(path.join(dir, "pkg_alpha", "__init__.py"), "", "utf8");
  fs.writeFileSync(path.join(dir, "pkg_beta", "__init__.py"), "", "utf8");
  fs.writeFileSync(path.join(dir, "shared", "__init__.py"), "", "utf8");
  fs.writeFileSync(path.join(dir, "cli_pkg", "__init__.py"), "", "utf8");
  fs.writeFileSync(path.join(dir, "lib_unused", "__init__.py"), "", "utf8");

  // Valid UTF-8 BOM file (must NOT produce false SyntaxError)
  const bomBytes = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(
      [
        "def bom_ready(x):",
        "    return x + 1",
      ].join("\n"),
      "utf8"
    ),
  ]);
  fs.writeFileSync(path.join(dir, "bom_mod.py"), bomBytes);

  // Genuine syntax failure (must stay static parseError, NOT publisher diagnostic)
  fs.writeFileSync(path.join(dir, "bad_syntax.py"), "def broken_fn(:\n    pass\n", "utf8");

  // Shared diamond leaf
  fs.writeFileSync(
    path.join(dir, "shared", "diamond_leaf.py"),
    [
      "def emit_leaf(item):",
      "    return str(item)",
    ].join("\n"),
    "utf8"
  );

  // Same-named compute() in pkg_alpha + re-export alias
  fs.writeFileSync(
    path.join(dir, "pkg_alpha", "ops.py"),
    [
      "from shared.diamond_leaf import emit_leaf",
      "",
      "class WorkerA:",
      "    def run(self, v):",
      "        return emit_leaf(v)",
      "",
      "def compute(val):",
      "    return emit_leaf(val)",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "pkg_alpha", "reexport.py"),
    "from .ops import compute as alpha_compute\n",
    "utf8"
  );

  // Same-named compute() in pkg_beta
  fs.writeFileSync(
    path.join(dir, "pkg_beta", "ops.py"),
    [
      "from shared.diamond_leaf import emit_leaf",
      "",
      "class WorkerB:",
      "    def run(self, v):",
      "        return emit_leaf(v)",
      "",
      "def compute(val):",
      "    return emit_leaf(val)",
    ].join("\n"),
    "utf8"
  );

  // Guarded __main__ root with diamond, if/elif/else, local nested fn, mutual recursion, dynamic, ambiguous
  fs.writeFileSync(
    path.join(dir, "app_a.py"),
    [
      "from pkg_alpha.reexport import alpha_compute",
      "from pkg_alpha.ops import WorkerA",
      "from pkg_beta.ops import WorkerB, compute as beta_compute",
      "from bom_mod import bom_ready",
      "",
      "def rec_b(n):",
      "    if n <= 0:",
      "        return 0",
      "    return rec_a(n - 1)",
      "",
      "def rec_a(n):",
      "    return rec_b(n)",
      "",
      "def orchestrate(mode, untyped_param, handlers):",
      "    def inner_local(v):",
      "        return bom_ready(v)",
      "",
      "    if mode == 'a':",
      "        res = alpha_compute(1)",
      "    elif mode == 'b':",
      "        res = beta_compute(2)",
      "    else:",
      "        res = inner_local(3)",
      "",
      "    if mode == 'a':",
      "        worker = WorkerA()",
      "    else:",
      "        worker = WorkerB()",
      "    worker.run(res)",
      "    untyped_param.missing()",
      "    getattr(worker, 'run')(res)",
      "    handlers[mode](res)",
      "    return rec_a(2)",
      "",
      "if __name__ == '__main__':",
      "    orchestrate('a', None, {})",
    ].join("\n"),
    "utf8"
  );

  // Second root via __main__.py package entry
  fs.writeFileSync(
    path.join(dir, "cli_pkg", "__main__.py"),
    [
      "from shared.diamond_leaf import emit_leaf",
      "",
      "def cli_start():",
      "    return emit_leaf('cli')",
      "",
      "cli_start()",
    ].join("\n"),
    "utf8"
  );

  // Disconnected / unreachable library
  fs.writeFileSync(
    path.join(dir, "lib_unused", "helpers.py"),
    [
      "def orphan_helper(x):",
      "    return x * 2",
    ].join("\n"),
    "utf8"
  );
}

test("analyzer resolves diamond, re-export aliases, local functions, same names, multiple guarded roots, recursion, BOM, and refuses uncertain guesses", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v07-complex-"));
  try {
    createComplexSmallProject(tmpDir);
    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT, mode: "full" });

    assert.equal(graph.executedTargetCode, false);
    assert.equal(graph.analysisProfile, "full");

    // 1. Valid UTF-8 BOM parses cleanly without false SyntaxError
    const bomFile = graph.files.find((f) => f.id === "bom_mod.py");
    assert.ok(bomFile);
    assert.equal(bomFile.parseError, null);
    assert.equal(bomFile.metrics.functions, 1);

    // 2. True static SyntaxError stays distinct from publisher diagnostics
    const badFile = graph.files.find((f) => f.id === "bad_syntax.py");
    assert.ok(badFile && badFile.parseError);
    assert.equal(badFile.parseError.line, 1);
    assert.equal(graph.diagnostics.length, 0);

    // 3. Multiple guarded roots seeded
    const h = graph.hierarchy;
    assert.ok(h && Array.isArray(h.definitions) && Array.isArray(h.entrySeeds));
    const seedIds = h.entrySeeds.map((s) => s.defId);
    assert.ok(seedIds.includes("entry:app_a.py:__main__"));
    assert.ok(seedIds.includes("entry:cli_pkg/__main__.py:__module__"));

    const defById = new Map(h.definitions.map((d) => [d.id, d]));

    // 4. Cross-file re-export alias + same-name disambiguation + local function + if/elif/else + unknown/dynamic stops
    const orch = defById.get("fn:app_a.py:orchestrate");
    assert.ok(orch);
    const branchStep = orch.steps.find((s) => s.kind === "branch");
    assert.ok(branchStep && branchStep.branches.length === 3);
    assert.ok(branchStep.branches[0].label.startsWith("if "));
    assert.ok(branchStep.branches[1].label.startsWith("elif "));
    assert.equal(branchStep.branches[2].label, "else");

    // Branch 0 -> re-export alias alpha_compute resolves to pkg_alpha/ops.py:compute
    assert.equal(branchStep.branches[0].steps[0].status, "resolved");
    assert.equal(branchStep.branches[0].steps[0].targetDefId, "fn:pkg_alpha/ops.py:compute");
    assert.equal(branchStep.branches[0].steps[0].targetLine, 7);

    // Branch 1 -> beta_compute resolves to pkg_beta/ops.py:compute (disambiguated!)
    assert.equal(branchStep.branches[1].steps[0].status, "resolved");
    assert.equal(branchStep.branches[1].steps[0].targetDefId, "fn:pkg_beta/ops.py:compute");
    assert.equal(branchStep.branches[1].steps[0].targetLine, 7);

    // Branch 2 -> local nested function inner_local -> bom_ready
    assert.equal(branchStep.branches[2].steps[0].status, "resolved");
    assert.equal(branchStep.branches[2].steps[0].targetDefId, "nested:app_a.py:orchestrate.inner_local");
    const innerDef = defById.get("nested:app_a.py:orchestrate.inner_local");
    assert.ok(innerDef);
    assert.equal(innerDef.steps[0].targetDefId, "fn:bom_mod.py:bom_ready");

    // Ambiguous conflicting branch worker type (WorkerA vs WorkerB) must NOT guess a target!
    const callStepsAfter = orch.steps.filter((s) => s.kind === "call");
    const workerCall = callStepsAfter.find((s) => s.label.includes("worker.run"));
    assert.ok(workerCall);
    assert.equal(workerCall.status, "unresolved");
    assert.equal(workerCall.targetDefId, undefined);

    // Untyped parameter call must stay unresolved without guessing
    const untypedCall = callStepsAfter.find((s) => s.label.includes("untyped_param.missing"));
    assert.ok(untypedCall);
    assert.equal(untypedCall.status, "unresolved");
    assert.equal(untypedCall.targetDefId, undefined);

    // Dynamic calls (getattr, subscript) marked dynamic without targetDefId
    const dynCalls = callStepsAfter.filter((s) => s.status === "dynamic");
    assert.ok(dynCalls.length >= 2);
    assert.ok(dynCalls.some((c) => c.label.includes("getattr")));
    assert.ok(dynCalls.some((c) => c.label.includes("handlers[mode]")));
    assert.ok(dynCalls.every((c) => !c.targetDefId));

    // Shared diamond child ID reachable from both pkg_alpha and pkg_beta and cli_pkg
    const alphaCompute = defById.get("fn:pkg_alpha/ops.py:compute");
    const betaCompute = defById.get("fn:pkg_beta/ops.py:compute");
    const cliStart = defById.get("fn:cli_pkg/__main__.py:cli_start");
    assert.equal(alphaCompute.steps[0].targetDefId, "fn:shared/diamond_leaf.py:emit_leaf");
    assert.equal(betaCompute.steps[0].targetDefId, "fn:shared/diamond_leaf.py:emit_leaf");
    assert.equal(cliStart.steps[0].targetDefId, "fn:shared/diamond_leaf.py:emit_leaf");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("webview exercises Simple vs Detailed source colors, problem override, tab zoom/selection preservation, lazy Hierarchy, cycle guard, keyboard, search, back nav, and isolated diagnostics", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v07-ui-"));
  try {
    createComplexSmallProject(tmpDir);
    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT, mode: "full" });
    const nav = new NavigationState(graph);
    const diagStore = new Map();
    const staleDocs = [];
    const manager = new LiveDiagnosticsManager({
      coalesceMs: 0,
      vscode: {
        workspace: { textDocuments: staleDocs },
        languages: {
          getDiagnostics: (uri) => {
            if (uri) return diagStore.get(uri.fsPath) || [];
            return Array.from(diagStore.entries()).map(([p, list]) => [{ scheme: "file", fsPath: p }, list]);
          },
        },
      },
      onPatch: (p) => harness.window.dispatchMessage(p),
    });

    const initial = manager.attachGraph(graph, nav, 1);
    graph.diagnostics = initial.diagnostics;
    graph.diagnosticsMeta = initial.diagnosticsMeta;

    const harness = bootWebviewHarness();
    harness.window.dispatchMessage({
      type: "graphData",
      experienceLevel: "developer",
      wireMode: "simple",
      graph,
      diagnosticsMeta: initial.diagnosticsMeta,
      navigation: nav.getSnapshot(),
      walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
      fileWalkthrough: null,
    });

    // 1. Default tab is Circuit Map; Simple mode keeps all wires unbundled & colored by source
    const tabMap = harness.document.getElementById("tab-circuit-map");
    const tabHier = harness.document.getElementById("tab-hierarchy");
    assert.equal(tabMap.getAttribute("aria-selected"), "true");
    assert.equal(tabHier.getAttribute("aria-selected"), "false");

    const wires = harness.document.querySelectorAll(".wire-group");
    assert.ok(wires.length > 0);
    assert.equal(wires.some((w) => (w.getAttribute("data-edge-id") || "").startsWith("ws-bundle:")), false, "Must NOT collapse relationships in Simple mode");

    const appOutWires = wires.filter((w) => w.getAttribute("data-source") === "app_a.py");
    assert.ok(appOutWires.length >= 2);
    const appSrcColor = harness.document.querySelectorAll(".chip-group")
      .find(c => c.getAttribute("data-node-id") === "app_a.py").getAttribute("data-source-color");
    assert.ok(appSrcColor && appSrcColor !== "#ef4444" && appSrcColor !== "#f59e0b");
    for (const w of appOutWires) {
      assert.equal(w.getAttribute("data-source-color"), appSrcColor);
      assert.ok((w.querySelector(".wire-path").getAttribute("marker-end") || "").startsWith("url(#arrow-src-"));
    }
    const appChip = harness.document.querySelectorAll(".chip-group").find((c) => c.getAttribute("data-node-id") === "app_a.py");
    assert.ok(appChip.querySelector(".chip-source-dot"));
    assert.equal(appChip.querySelector(".chip-source-dot").getAttribute("fill"), appSrcColor);

    // Hover highlights reachable neighbors cleanly
    appChip.dispatchEvent({ type: "mouseenter" });
    const leafChip = harness.document.querySelectorAll(".chip-group").find((c) => c.getAttribute("data-node-id") === "shared/diamond_leaf.py");
    const unusedChip = harness.document.querySelectorAll(".chip-group").find((c) => c.getAttribute("data-node-id") === "lib_unused/helpers.py");
    assert.equal(leafChip.classList.contains("reachable-node"), true);
    assert.equal(unusedChip.classList.contains("dimmed"), true);
    appChip.dispatchEvent({ type: "mouseleave" });

    // Select a chip & zoom before tab switch
    appChip.click();
    harness.document.getElementById("btn-zoom-in").click();
    const zoomBefore = harness.document.getElementById("zoom-readout").textContent;
    assert.ok(appChip.classList.contains("selected"));

    // Toggle Simple -> Detailed (persists without rescan!)
    const msgCountBeforeToggle = harness.postedMessages.length;
    harness.document.getElementById("btn-wire-mode").click();
    assert.equal(harness.postedMessages.at(-1).type, "setWireMode");
    assert.equal(harness.postedMessages.at(-1).wireMode, "detailed");
    assert.equal(harness.postedMessages.some((m, i) => i >= msgCountBeforeToggle && m.type === "refresh"), false);
    const detailedWire = harness.document.querySelectorAll(".wire-group")[0];
    assert.equal(detailedWire.getAttribute("data-source-color"), null);
    assert.ok(["url(#arrow-import)", "url(#arrow-call)", "url(#arrow-data)"].includes(detailedWire.querySelector(".wire-path").getAttribute("marker-end")));

    // Toggle back to Simple (keeps zoom/selection!)
    harness.document.getElementById("btn-wire-mode").click();
    assert.equal(harness.document.getElementById("zoom-readout").textContent, zoomBefore);

    // 2. Switch to Hierarchy tab via keyboard ArrowRight, then back -> zoom & selection preserved!
    harness.document.getElementById("view-tabs").dispatchEvent({ type: "keydown", key: "ArrowRight" });
    assert.equal(tabHier.getAttribute("aria-selected"), "true");
    assert.equal(harness.document.getElementById("panel-hierarchy").classList.contains("hidden"), false);

    tabMap.click();
    assert.equal(tabMap.getAttribute("aria-selected"), "true");
    assert.equal(harness.document.getElementById("zoom-readout").textContent, zoomBefore);
    const appChipAfter = harness.document.querySelectorAll(".chip-group").find((c) => c.getAttribute("data-node-id") === "app_a.py");
    assert.equal(appChipAfter.classList.contains("selected"), true);

    // Switch back to Hierarchy for deep tree assertions
    tabHier.click();
    const hierTree = harness.document.getElementById("hierarchy-tree");
    // Lazy check: initial tree must NOT have expanded emit_leaf yet
    assert.equal(
      hierTree.querySelectorAll('[role="treeitem"]').some((el) => el.getAttribute("data-def-id") === "fn:shared/diamond_leaf.py:emit_leaf"),
      false,
      "Tree must be lazily expanded, not eagerly materialized"
    );

    // Expand app_a.py (__main__) -> orchestrate -> branch -> if -> compute -> emit_leaf
    const findRow = (pred) => hierTree.querySelectorAll('[role="treeitem"]').find(pred);
    const mainRow = findRow((el) => el.getAttribute("data-def-id") === "entry:app_a.py:__main__");
    assert.ok(mainRow);
    mainRow.querySelector(".hier-toggle").click();
    const orchRow = findRow((el) => el.getAttribute("data-def-id") === "fn:app_a.py:orchestrate");
    assert.ok(orchRow);
    orchRow.querySelector(".hier-toggle").click();

    // Verify if/elif/else branch & dynamic/unknown stops exist
    const branchRow = findRow((el) => el.textContent.includes("IF/ELSE"));
    assert.ok(branchRow);
    branchRow.querySelector(".hier-toggle").click();
    const ifArm = findRow((el) => el.textContent.includes("ALT") && el.textContent.includes("if mode == 'a'"));
    assert.ok(ifArm);
    ifArm.querySelector(".hier-toggle").click();
    const alphaComputeRow = findRow((el) => el.getAttribute("data-def-id") === "fn:pkg_alpha/ops.py:compute");
    assert.ok(alphaComputeRow);
    alphaComputeRow.querySelector(".hier-toggle").click();
    const leafUnderA = findRow((el) => el.getAttribute("data-def-id") === "fn:shared/diamond_leaf.py:emit_leaf");
    assert.ok(leafUnderA);

    // Expand cli_pkg/__main__.py -> cli_start -> same shared emit_leaf defId!
    const cliRow = findRow((el) => el.getAttribute("data-def-id") === "entry:cli_pkg/__main__.py:__module__");
    assert.ok(cliRow);
    cliRow.querySelector(".hier-toggle").click();
    const cliStartRow = findRow((el) => el.getAttribute("data-def-id") === "fn:cli_pkg/__main__.py:cli_start");
    cliStartRow.querySelector(".hier-toggle").click();
    const allLeafOccurrences = hierTree.querySelectorAll('[role="treeitem"]').filter((el) => el.getAttribute("data-def-id") === "fn:shared/diamond_leaf.py:emit_leaf");
    assert.equal(allLeafOccurrences.length, 2, "Shared definition reachable under two unrelated paths");

    // Verify mutual recursion hits cycle guard stop!
    const recARow = findRow((el) => el.getAttribute("data-def-id") === "fn:app_a.py:rec_a");
    recARow.querySelector(".hier-toggle").click();
    const recBRow = findRow((el) => el.getAttribute("data-def-id") === "fn:app_a.py:rec_b");
    recBRow.querySelector(".hier-toggle").click();
    const cycleStop = findRow((el) => el.textContent.includes("CYCLE") && el.getAttribute("data-def-id") === "fn:app_a.py:rec_a");
    assert.ok(cycleStop);
    assert.equal(cycleStop.hasAttribute("aria-expanded"), false);

    // Keyboard navigation on tree (ArrowDown, Enter jumps to exact line)
    const recARowFresh = findRow((el) => el.getAttribute("data-def-id") === "fn:app_a.py:rec_a");
    recARowFresh.focus();
    hierTree.dispatchEvent({ type: "keydown", key: "Enter" });
    assert.equal(harness.postedMessages.at(-1).type, "openSource");
    assert.equal(harness.postedMessages.at(-1).filePath, "app_a.py");
    assert.equal(harness.postedMessages.at(-1).line, 11);

    // Search while on Hierarchy reaches disconnected lib_unused/helpers.py, and Back button returns cleanly
    const searchInput = harness.document.getElementById("search-input");
    searchInput.dispatchEvent({ type: "input", target: { value: "orphan_helper" } });
    const firstMatch = harness.document.getElementById("search-results").querySelector(".search-item");
    assert.ok(firstMatch);
    firstMatch.click();
    const orphanRow = findRow((el) => el.getAttribute("data-def-id") === "fn:lib_unused/helpers.py:orphan_helper");
    assert.ok(orphanRow);
    assert.equal(harness.document.getElementById("btn-hier-back").classList.contains("hidden"), false);
    harness.document.getElementById("btn-hier-back").click();
    assert.equal(harness.document.getElementById("btn-hier-back").classList.contains("hidden"), true);

    // 3. Isolated live diagnostics + DAP exception + fallback + same-line multiple + stale scope guard + clear!
    const alphaOpsPath = path.join(tmpDir, "pkg_alpha", "ops.py");
    const betaOpsPath = path.join(tmpDir, "pkg_beta", "ops.py");
    const appAPath = path.join(tmpDir, "app_a.py");
    diagStore.set(alphaOpsPath, [
      {
        severity: 0,
        source: "Pylance",
        code: "reportUndefinedVariable",
        message: '"missing_a" is not defined',
        range: { start: { line: 7, character: 10 }, end: { line: 7, character: 19 } },
      },
      {
        severity: 0,
        source: "Ruff",
        code: "F821",
        message: "Undefined name `second_same_line`",
        range: { start: { line: 7, character: 20 }, end: { line: 7, character: 36 } },
      },
    ]);
    diagStore.set(betaOpsPath, [
      {
        severity: 1,
        source: "Ruff",
        code: "W001",
        message: "Style warning in beta compute",
        range: { start: { line: 7, character: 4 }, end: { line: 7, character: 10 } },
      },
    ]);
    // Unsaved dirty buffer on app_a.py -> mark scope stale so diagnostic falls back to file!
    staleDocs.push({ uri: { scheme: "file", fsPath: appAPath }, isDirty: true, lineCount: 36 });
    diagStore.set(appAPath, [
      {
        severity: 0,
        source: "Pylance",
        code: "E999",
        message: "Edited buffer error",
        range: { start: { line: 15, character: 4 }, end: { line: 15, character: 10 } },
      },
    ]);

    manager.handleDiagnosticsChange({
      uris: [
        { scheme: "file", fsPath: alphaOpsPath },
        { scheme: "file", fsPath: betaOpsPath },
        { scheme: "file", fsPath: appAPath },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));

    // Expand collapsible Library & Files root card in diagram so library files & folders are visible for diagnostic isolation check
    assert.equal(harness.document.getElementById("btn-hier-library"), null);
    assert.equal(harness.document.getElementById("hierarchy-status"), null);
    findRow((el) => el.getAttribute("data-path-key") === "__sec:library").querySelector(".hier-toggle").click();

    // Only pkg_alpha/ops.py:compute turns red; parent orchestrate does NOT turn red from child!
    const alphaComputeDiagRow = findRow((el) => el.getAttribute("data-def-id") === "fn:pkg_alpha/ops.py:compute");
    const orchAfterDiag = findRow((el) => el.getAttribute("data-def-id") === "fn:app_a.py:orchestrate");
    const appFileRow = findRow((el) => el.getAttribute("data-path-key") === "lib-file:app_a.py");
    assert.equal(alphaComputeDiagRow.classList.contains("hier-has-error"), true);
    assert.equal(orchAfterDiag.classList.contains("hier-has-error"), false, "No speculative error propagation to caller!");
    assert.equal(appFileRow.classList.contains("hier-has-error"), true, "Stale dirty buffer falls back to owning file!");

    // Click issue pill on alphaComputeDiagRow -> shows both same-line issues with full publisher messages & sources
    alphaComputeDiagRow.querySelector(".hier-diag-pill").click();
    const hDetail = harness.document.getElementById("hierarchy-detail");
    assert.ok(hDetail.textContent.includes('"missing_a" is not defined'));
    assert.ok(hDetail.textContent.includes("Undefined name `second_same_line`"));
    assert.ok(hDetail.textContent.includes("Pylance"));
    assert.ok(hDetail.textContent.includes("Ruff"));

    // Verify in Circuit Map that red/amber problem overrides source color on app_a.py chip
    tabMap.click();
    const appChipProblem = harness.document.querySelectorAll(".chip-group").find((c) => c.getAttribute("data-node-id") === "app_a.py");
    assert.equal(appChipProblem.getAttribute("data-source-color"), "#ef4444");

    // DAP debugger exception on shared/diamond_leaf.py:emit_leaf
    const tracker = manager.createTrackerForSession({ id: "dbg-v07", type: "debugpy" });
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 1,
      success: true,
      body: {
        stackFrames: [{ id: 1, name: "emit_leaf", line: 2, column: 5, source: { path: path.join(tmpDir, "shared", "diamond_leaf.py") } }],
      },
    });
    tracker.onWillReceiveMessage({ type: "request", seq: 2, command: "exceptionInfo", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 2,
      success: true,
      body: { exceptionId: "ValueError", description: "bad leaf value" },
    });
    await new Promise((r) => setTimeout(r, 30));

    tabHier.click();
    const leafDiagRow = findRow((el) => el.getAttribute("data-def-id") === "fn:shared/diamond_leaf.py:emit_leaf");
    assert.equal(leafDiagRow.classList.contains("hier-has-error"), true);
    leafDiagRow.querySelector(".hier-diag-pill").click();
    assert.ok(hDetail.textContent.includes("ValueError: bad leaf value"));
    assert.ok(hDetail.textContent.includes("Python Debugger"));

    // Clear all diagnostics + terminate debugger -> clears in both tabs without rescan!
    diagStore.clear();
    staleDocs.length = 0;
    manager.clearDebugSession("dbg-v07");
    manager.handleDiagnosticsChange({
      uris: [
        { scheme: "file", fsPath: alphaOpsPath },
        { scheme: "file", fsPath: betaOpsPath },
        { scheme: "file", fsPath: appAPath },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(findRow((el) => el.getAttribute("data-def-id") === "fn:shared/diamond_leaf.py:emit_leaf").classList.contains("hier-has-error"), false);
    assert.equal(findRow((el) => el.getAttribute("data-def-id") === "fn:pkg_alpha/ops.py:compute").classList.contains("hier-has-error"), false);

    tabMap.click();
    assert.equal(harness.document.querySelectorAll(".dangling-wire-group").length, 0);
    const appChipRestored = harness.document.querySelectorAll(".chip-group").find((c) => c.getAttribute("data-node-id") === "app_a.py");
    assert.equal(appChipRestored.getAttribute("data-source-color"), appSrcColor);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scalable mode forced on small fixture: streaming summary, incremental reuse + invalidation, on-demand LRU detail, and viewport virtualization", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v07-scalable-"));
  try {
    for (let i = 0; i < 6; i += 1) {
      const imp = i > 0 ? `from mod_${i - 1} import step_${i - 1}\n` : "";
      const call = i > 0 ? `step_${i - 1}(x)` : "x";
      fs.writeFileSync(
        path.join(tmpDir, `mod_${i}.py`),
        [
          imp,
          `def step_${i}(x):`,
          `    return ${call}`,
        ].join("\n"),
        "utf8"
      );
    }

    // 1. Force scalable mode via small threshold (3 files) on 6-file fixture
    const g1 = await analyzeWorkspace(tmpDir, {
      extensionRoot: EXTENSION_ROOT,
      mode: "auto",
      scalableThresholdFiles: 3,
      maxFiles: 3,
      summaryMaxFiles: 100,
      emitCache: true,
    });
    assert.equal(g1.analysisProfile, "scalable-summary");
    assert.equal(g1.files.length, 6, "Scalable mode scans all 6 files independent of detailed 3 limit");
    assert.equal(g1.caps.dataFlowOmitted, true);
    assert.ok(g1.hierarchy.definitions.length >= 6);
    assert.equal(g1.scanStats.reparsedFiles, 6);
    assert.equal(g1.scanStats.reusedFiles, 0);
    assert.ok(g1._pass1Cache);

    // 2. Incremental rescan with no edits -> 100% reused!
    const g2 = await analyzeWorkspace(tmpDir, {
      extensionRoot: EXTENSION_ROOT,
      mode: "auto",
      scalableThresholdFiles: 3,
      maxFiles: 3,
      summaryMaxFiles: 100,
      emitCache: true,
      cacheInput: g1._pass1Cache,
    });
    assert.equal(g2.scanStats.reusedFiles, 6);
    assert.equal(g2.scanStats.reparsedFiles, 0);

    // 3. Edit mod_1.py + delete mod_5.py -> only mod_1 reparsed, mod_5 removed, mod_2 calls invalidated cleanly!
    const m1Path = path.join(tmpDir, "mod_1.py");
    fs.writeFileSync(
      m1Path,
      [
        "from mod_0 import step_0",
        "",
        "def renamed_step_1(x):",
        "    return step_0(x)",
      ].join("\n"),
      "utf8"
    );
    const futureMs = Date.now() + 3000;
    fs.utimesSync(m1Path, futureMs / 1000, futureMs / 1000);
    fs.rmSync(path.join(tmpDir, "mod_5.py"));

    const g3 = await analyzeWorkspace(tmpDir, {
      extensionRoot: EXTENSION_ROOT,
      mode: "auto",
      scalableThresholdFiles: 3,
      maxFiles: 3,
      summaryMaxFiles: 100,
      emitCache: true,
      cacheInput: g2._pass1Cache,
    });
    assert.equal(g3.files.length, 5);
    assert.equal(g3.scanStats.reusedFiles, 4);
    assert.equal(g3.scanStats.reparsedFiles, 1);
    assert.equal(g3.scanStats.deletedFiles, 1);
    const mod2Def = g3.hierarchy.definitions.find((d) => d.id === "fn:mod_2.py:step_2");
    assert.ok(mod2Def);
    assert.equal(mod2Def.steps[0].status, "unresolved", "Unchanged caller must invalidate broken reference after callee rename");

    // 4. On-demand single-file detail inspect
    const detail2 = await inspectWorkspaceFile(tmpDir, "mod_2.py", { extensionRoot: EXTENSION_ROOT });
    assert.equal(detail2.fileId, "mod_2.py");
    assert.equal(detail2.detailLoaded, true);
    assert.ok(detail2.internal.components.some((c) => c.id === "fn:mod_2.py:step_2"));
    assert.ok(detail2.dataFlow.nodes.length > 0);

    // 5. Webview virtualization + LRU file detail eviction forced on small fixture
    delete g3._pass1Cache;
    const harness = bootWebviewHarness({
      virtualizeThreshold: 2,
      maxVisibleWires: 2,
      maxFileDetailCache: 2,
      hierPageSize: 2,
    });
    const nav = new NavigationState(g3);
    harness.window.dispatchMessage({
      type: "graphData",
      experienceLevel: "developer",
      wireMode: "simple",
      graph: g3,
      navigation: nav.getSnapshot(),
      walkthrough: buildWalkthrough(g3, { mode: "quick", level: "developer" }),
      fileWalkthrough: null,
    });
    const statusText = harness.document.getElementById("status-summary").textContent;
    assert.ok(statusText.includes("scalable summary"), statusText);
    assert.ok(statusText.includes("viewport"), statusText);
    assert.ok(harness.document.querySelectorAll(".wire-group").length <= 2, "Wires bounded by maxVisibleWires");

    // Open 3 files sequentially in scalable mode -> oldest detail evicted by LRU!
    for (const fid of ["mod_0.py", "mod_2.py", "mod_3.py"]) {
      const det = await inspectWorkspaceFile(tmpDir, fid, { extensionRoot: EXTENSION_ROOT });
      nav.openFile(fid);
      harness.window.dispatchMessage({
        type: "navigationUpdate",
        navigation: nav.getSnapshot(),
        fileDetail: det,
        fileWalkthrough: null,
      });
    }
    assert.equal(g3.files.find((f) => f.id === "mod_0.py").detailLoaded, false, "Oldest detailed file must be evicted from bounded LRU");
    assert.equal(g3.files.find((f) => f.id === "mod_3.py").detailLoaded, true);

    // Hierarchy pagination works with small hierPageSize=2 (auto-opened for pure-library g3)
    harness.document.getElementById("tab-hierarchy").click();
    assert.ok(harness.document.querySelectorAll(".hier-more-card").length >= 1);

    // Tail search in Hierarchy reaches item past hierPageSize & hierDomCap and supports Back
    const harnessTail = bootWebviewHarness({
      virtualizeThreshold: 2,
      maxVisibleChips: 2,
      maxVisibleWires: 2,
      hierPageSize: 2,
      hierDomCap: 6,
    });
    harnessTail.window.dispatchMessage({
      type: "graphData",
      experienceLevel: "developer",
      wireMode: "simple",
      graph: g3,
      navigation: new NavigationState(g3).getSnapshot(),
      walkthrough: buildWalkthrough(g3, { mode: "quick", level: "developer" }),
      fileWalkthrough: null,
    });
    assert.ok(harnessTail.document.querySelectorAll(".chip-group").length <= 2, "Zoomed-out chips bounded by maxVisibleChips");
    harnessTail.document.getElementById("tab-hierarchy").click();
    const searchIn = harnessTail.document.getElementById("search-input");
    searchIn.value = "step_4";
    searchIn.dispatchEvent({ type: "input" });
    const tailMatch = harnessTail.document.getElementById("search-results").querySelector(".search-item");
    assert.ok(tailMatch, "Tail function step_4 must appear in search");
    tailMatch.click();
    const tailSelected = harnessTail.document.getElementById("hierarchy-tree").querySelectorAll(".hier-card").some(
      (r) => r.getAttribute("data-def-id") === "fn:mod_4.py:step_4" && r.classList.contains("selected")
    );
    assert.equal(tailSelected, true, "Tail function past hierPageSize/hierDomCap must render and select in Hierarchy");
    assert.equal(harnessTail.document.getElementById("btn-hier-back").classList.contains("hidden"), false);
    harnessTail.document.getElementById("btn-hier-back").click();
    assert.equal(harnessTail.document.getElementById("btn-hier-back").classList.contains("hidden"), true);

    // Compressed disk cacheFile (--cache-file) reuses unchanged files cleanly
    const gzCachePath = path.join(tmpDir, "pass1.json.gz");
    const c1 = await analyzeWorkspace(tmpDir, {
      extensionRoot: EXTENSION_ROOT,
      mode: "auto",
      scalableThresholdFiles: 3,
      maxFiles: 3,
      summaryMaxFiles: 100,
      cacheFile: gzCachePath,
    });
    assert.equal(c1.scanStats.reparsedFiles, 5);
    assert.equal(fs.existsSync(gzCachePath), true);
    const c2 = await analyzeWorkspace(tmpDir, {
      extensionRoot: EXTENSION_ROOT,
      mode: "auto",
      scalableThresholdFiles: 3,
      maxFiles: 3,
      summaryMaxFiles: 100,
      cacheFile: gzCachePath,
    });
    assert.equal(c2.scanStats.reusedFiles, 5);
    assert.equal(c2.scanStats.reparsedFiles, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v1.7 file and function views expose distinct candidate wires and target navigation", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v17-ui-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "a.py"), [
    "def alpha(): pass", "def beta(): pass", "TABLE = [alpha, beta]",
    "def run(key):", "    return TABLE[key]()"
  ].join("\n"));
  const graph = await analyzeWorkspace(dir);
  const nav = new NavigationState(graph);
  nav.openFile("a.py");
  const harness = bootWebviewHarness();
  harness.window.dispatchMessage({ type: "graphData", graph, navigation: nav.getSnapshot(),
    wireMode: "simple", experienceLevel: "developer", walkthrough: [] });
  const candidate = harness.document.querySelectorAll(".wire-group")
    .filter(w => w.getAttribute("data-wire-kind") === "dynamic_call");
  assert.equal(candidate.length, 2);
  assert.ok(candidate.every(w => w.querySelector(".wire-path").getAttribute("marker-end").startsWith("url(#arrow-src-")));
  candidate[0].click();
  assert.equal(harness.document.getElementById("inspector-title").textContent, "Dynamic Call Candidate");
  harness.document.getElementById("btn-open-source").click();
  assert.equal(harness.postedMessages.at(-1).filePath, "a.py");
  assert.ok([1, 2].includes(harness.postedMessages.at(-1).line));
  harness.document.getElementById("btn-wire-mode").click();
  assert.ok(harness.document.querySelectorAll(".wire-group").filter(w =>
    w.getAttribute("data-wire-kind") === "dynamic_call").every(w =>
    w.querySelector(".wire-path").getAttribute("marker-end") === "url(#arrow-dynamic)"));
  assert.equal(harness.document.querySelectorAll(".wire-group").filter(w =>
    w.getAttribute("data-wire-kind") === "dynamic_call").length, 2);
  const { buildFunctionWalkthrough } = require("../src/walkthrough");
  const file = graph.files[0], fn = file.callables.find(c => c.name === "run");
  const tour = buildFunctionWalkthrough(file, fn.id, graph, { level: "developer" });
  const details = tour.flatMap(s => s.details || []).filter(d => d.label.startsWith("Dynamic candidate"));
  assert.equal(details.length, 2);
  assert.deepEqual(details.map(d => d.line).sort(), [1, 2]);
});
