const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough } = require("../src/walkthrough");
const { NavigationState } = require("../src/navigationState");
const {
  LiveDiagnosticsManager,
  normalizeVsCodeDiagnostics,
  resolveEnclosingOrigin,
  resolveMappedFileId,
} = require("../src/liveDiagnostics");
const { layoutWorkspace, routeDanglingWires } = require("../media/layout");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const SAMPLE_PROJECT = path.join(EXTENSION_ROOT, "sample-project");
const DEMO_SCRIPT = path.join(EXTENSION_ROOT, "scripts", "make_error_demo.py");

function runDemoGenerator(count, mode = "mixed") {
  const stdout = execFileSync(
    "python",
    ["-I", DEMO_SCRIPT, "--count", String(count), "--mode", mode, "--json"],
    { cwd: EXTENSION_ROOT, encoding: "utf8" }
  );
  return JSON.parse(stdout);
}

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

function bootWebviewHarness() {
  const html = buildWebviewHtml({
    cspSource: "vscode-webview://test",
    styleUri: "vscode-webview://test/circuit.css",
    layoutUri: "vscode-webview://test/layout.js",
    traceUri: "vscode-webview://test/dataflowTrace.js",
    presentationUri: "vscode-webview://test/presentation.js",
    scriptUri: "vscode-webview://test/circuit.js",
    nonce: "diagnonce",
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
  return harness;
}

test("no v0.5 phantom red wires: static scan leaves diagnostics empty while preserving parseError and uncertainty", async () => {
  const manifest = runDemoGenerator(10, "mixed");
  try {
    const graph = await analyzeWorkspace(manifest.root, { extensionRoot: EXTENSION_ROOT });
    assert.equal(graph.executedTargetCode, false);
    assert.equal(graph.summary.diagnosticCount, 0, "Static analyzer must emit 0 synthetic diagnostics by default");
    assert.equal(graph.diagnostics.length, 0);
    for (const f of graph.files) {
      assert.equal(f.diagnostics.length, 0);
    }
    assert.ok(graph.summary.parseErrors >= 1, "Static parseError metadata must remain intact");

    const harness = bootWebviewHarness();
    harness.window.dispatchMessage({
      type: "graphData",
      graph,
      diagnosticsMeta: { totalCount: 0, errorCount: 0, warningCount: 0, editorCount: 0, debuggerCount: 0, editorSources: [] },
      navigation: new NavigationState(graph).getSnapshot(),
      walkthrough: buildWalkthrough(graph, { mode: "quick", level: "beginner" }),
      fileWalkthrough: null,
    });

    assert.equal(harness.document.querySelectorAll(".dangling-wire-group").length, 0, "No phantom red wires");
    assert.equal(harness.document.getElementById("issues-nav").classList.contains("hidden"), true);
    const statusText = harness.document.getElementById("status-summary").textContent;
    assert.ok(!/0\s*bugs/i.test(statusText), "Status must never claim zero bugs");
  } finally {
    fs.rmSync(manifest.root, { recursive: true, force: true });
  }
});

test("URI normalization, tightest enclosing definition, hint/info skip, same-line preservation, and duplicate dedup", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-norm-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "nested.py"),
      [
        "import json",
        "",
        "class Worker:",
        "    def run(self, x):",
        "        def inner(v):",
        "            return bad_a(v) + bad_b(v)",
        "        return inner(x)",
        "",
        "def top_fn():",
        "    return 1",
      ].join("\n"),
      "utf8"
    );

    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
    const nav = new NavigationState(graph);
    const file = nav.fileIndex.get("nested.py");
    assert.ok(file);

    const lowerIdx = new Map([["nested.py", "nested.py"]]);
    const winRoot = "C:\\Work\\MyProj";
    const winIdx = new Map([["pkg/nested.py", {}]]);
    const winLower = new Map([["pkg/nested.py", "pkg/nested.py"]]);
    assert.equal(
      resolveMappedFileId(winRoot, winIdx, winLower, { scheme: "file", fsPath: "c:\\work\\myproj\\pkg\\nested.py" }),
      "pkg/nested.py"
    );
    assert.equal(
      resolveMappedFileId(winRoot, winIdx, winLower, { scheme: "file", path: "/c:/Work/MyProj/pkg/nested.py" }),
      "pkg/nested.py"
    );
    assert.equal(
      resolveMappedFileId(winRoot, winIdx, winLower, { scheme: "file", fsPath: "C:\\Other\\pkg\\nested.py" }),
      null
    );
    assert.equal(
      resolveMappedFileId(winRoot, winIdx, winLower, { scheme: "file", fsPath: "C:\\Work\\MyProj\\pkg\\notes.txt" }),
      null
    );
    assert.equal(
      resolveMappedFileId(winRoot, winIdx, winLower, { scheme: "untitled", fsPath: "C:\\Work\\MyProj\\pkg\\nested.py" }),
      null
    );
    assert.equal(
      resolveMappedFileId(tmpDir, nav.fileIndex, lowerIdx, path.join(tmpDir, "nested.py")),
      "nested.py"
    );

    // Tightest enclosing origins
    const oImport = resolveEnclosingOrigin(file, 1);
    assert.equal(oImport.type, "import");
    const oMethod = resolveEnclosingOrigin(file, 4);
    assert.equal(oMethod.type, "method");
    assert.equal(oMethod.chipId, "cls:nested.py:Worker");
    const oNested = resolveEnclosingOrigin(file, 6);
    assert.equal(oNested.type, "nested_function");
    assert.equal(oNested.chipId, "cls:nested.py:Worker");
    const oTopFn = resolveEnclosingOrigin(file, 10);
    assert.equal(oTopFn.type, "function");
    assert.equal(oTopFn.chipId, "fn:nested.py:top_fn");
    const oUnmatched = resolveEnclosingOrigin(file, 999);
    assert.equal(oUnmatched.type, "file");
    assert.equal(oUnmatched.chipId, null);

    // Normalize diagnostics: skips Hint/Info, keeps same-line errors, deduplicates exact duplicates
    const raw = [
      {
        severity: 0,
        source: "Pylance",
        code: { value: "reportUndefinedVariable" },
        message: '"bad_a" is not defined',
        range: { start: { line: 5, character: 19 }, end: { line: 5, character: 24 } },
      },
      {
        severity: 0,
        source: "Pylance",
        code: { value: "reportUndefinedVariable" },
        message: '"bad_a" is not defined',
        range: { start: { line: 5, character: 19 }, end: { line: 5, character: 24 } },
      },
      {
        severity: 0,
        source: "Pylance",
        code: "reportUndefinedVariable",
        message: '"bad_b" is not defined',
        range: { start: { line: 5, character: 30 }, end: { line: 5, character: 35 } },
      },
      {
        severity: 1,
        source: "Ruff",
        code: "F841",
        message: "Local variable `unused` is assigned to but never used",
        range: { start: { line: 9, character: 4 }, end: { line: 9, character: 10 } },
      },
      {
        severity: 2,
        source: "Pylance",
        message: "Info diagnostic should be skipped",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
      },
      {
        severity: 3,
        source: "Pylance",
        message: "Hint diagnostic should be skipped",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
      },
    ];

    const normalized = normalizeVsCodeDiagnostics(file, raw);
    assert.equal(normalized.length, 3, "Must keep 2 distinct same-line errors + 1 warning, skip info/hint, dedup exact duplicate");
    assert.equal(normalized[0].line, 6);
    assert.equal(normalized[0].column, 20);
    assert.equal(normalized[0].severity, "error");
    assert.equal(normalized[1].line, 6);
    assert.equal(normalized[1].column, 31);
    assert.notEqual(normalized[0].id, normalized[1].id);
    assert.equal(normalized[2].severity, "warning");
    assert.equal(normalized[2].source, "Ruff");
    assert.equal(normalized[2].line, 10);
    assert.equal(normalized[2].column, 5);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("webview renders Error red vs Warning amber wires, mixed groups, DAP DBG wires, live patches without losing zoom, and column Open Code", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-webview-v06-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "bad_syntax.py"), "def broken(:\n    pass\n", "utf8");
    fs.writeFileSync(
      path.join(tmpDir, "worker.py"),
      [
        "def run_job(items):",
        "    a = first_typo(items) + second_typo(items)",
        "    b = unused_warn(a)",
        "    c = another_err(b)",
        "    d = fourth_err(c)",
        "    return d",
        "",
        "def warn_only():",
        "    unused = 42",
        "    return 1",
      ].join("\n"),
      "utf8"
    );

    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
    const nav = new NavigationState(graph);
    const diagStore = new Map();
    const makeUri = (rel) => ({ scheme: "file", fsPath: path.join(tmpDir, rel) });

    diagStore.set(path.join(tmpDir, "bad_syntax.py"), [
      {
        severity: 0,
        source: "Pylance",
        code: "reportGeneralTypeIssues",
        message: "Expected expression",
        range: { start: { line: 0, character: 11 }, end: { line: 0, character: 12 } },
      },
    ]);
    diagStore.set(path.join(tmpDir, "worker.py"), [
      {
        severity: 0,
        source: "Pylance",
        code: "reportUndefinedVariable",
        message: '"first_typo" is not defined',
        range: { start: { line: 1, character: 8 }, end: { line: 1, character: 18 } },
      },
      {
        severity: 0,
        source: "Pylance",
        code: "reportUndefinedVariable",
        message: '"second_typo" is not defined',
        range: { start: { line: 1, character: 28 }, end: { line: 1, character: 39 } },
      },
      {
        severity: 1,
        source: "Ruff",
        code: "F841",
        message: "Local variable `b` is assigned to but never used",
        range: { start: { line: 2, character: 4 }, end: { line: 2, character: 5 } },
      },
      {
        severity: 0,
        source: "Pylance",
        code: "reportUndefinedVariable",
        message: '"fourth_err" is not defined',
        range: { start: { line: 4, character: 8 }, end: { line: 4, character: 18 } },
      },
      {
        severity: 1,
        source: "Pylance",
        code: "reportUnusedVariable",
        message: '"unused" is not accessed',
        range: { start: { line: 8, character: 4 }, end: { line: 8, character: 10 } },
      },
    ]);

    const patches = [];
    const manager = new LiveDiagnosticsManager({
      coalesceMs: 0,
      vscode: {
        languages: {
          getDiagnostics: (uri) => {
            if (uri) return diagStore.get(uri.fsPath) || [];
            return Array.from(diagStore.entries()).map(([p, list]) => [{ scheme: "file", fsPath: p }, list]);
          },
        },
      },
      onPatch: (p) => patches.push(p),
    });

    const initial = manager.attachGraph(graph, nav, 1);
    graph.diagnostics = initial.diagnostics;
    graph.diagnosticsMeta = initial.diagnosticsMeta;
    for (const f of graph.files) {
      f.diagnostics = initial.byFile.get(f.id) || [];
      f.metrics.diagnosticCount = f.diagnostics.length;
    }

    const harness = bootWebviewHarness();
    harness.window.dispatchMessage({
      type: "graphData",
      experienceLevel: "beginner",
      graph,
      diagnosticsMeta: initial.diagnosticsMeta,
      navigation: nav.getSnapshot(),
      walkthrough: buildWalkthrough(graph, { mode: "quick", level: "beginner" }),
      fileWalkthrough: null,
    });

    // Workspace view: 2 files with issues -> bad_syntax.py (1 error) + worker.py (consolidated 3E 2W)
    const wsWires = harness.document.querySelectorAll(".dangling-wire-group");
    assert.equal(wsWires.length, 2);
    for (const w of wsWires) {
      assert.equal(w.querySelector(".dangling-wire-path").getAttribute("marker-end"), "none");
      assert.ok(w.querySelector(".dangling-wire-tip-break"));
      assert.equal(w.getAttribute("data-severity"), "error");
    }
    const workerWsWire = wsWires.find((w) => w.getAttribute("data-anchor-id") === "worker.py");
    assert.ok(workerWsWire.textContent.includes("3E 2W"), `Mixed badge should show 3E 2W: ${workerWsWire.textContent}`);
    assert.equal(harness.document.getElementById("issues-count").textContent, "6 issues (4E 2W)");

    // Zoom into worker.py: run_job has consolidated mixed wire (3E 1W), warn_only has amber warning wire!
    nav.openFile("worker.py");
    harness.window.dispatchMessage({
      type: "navigationUpdate",
      navigation: nav.getSnapshot(),
      fileWalkthrough: null,
    });

    const workerWires = harness.document.querySelectorAll(".dangling-wire-group");
    assert.equal(workerWires.length, 2);
    const warnWire = workerWires.find((w) => w.getAttribute("data-anchor-id") === "fn:worker.py:warn_only");
    assert.ok(warnWire, "warn_only must have its own amber warning wire");
    assert.equal(warnWire.getAttribute("data-severity"), "warning");
    assert.ok(warnWire.classList.contains("severity-warning"));

    // Click warn_only wire -> inspect Beginner/Developer/Expert wording with actual publisher text, single Open Code button with line+col
    warnWire.click();
    const inspector = harness.document.getElementById("inspector");
    const openBtn = harness.document.getElementById("btn-open-source");
    assert.equal(inspector.classList.contains("closed"), false);
    assert.ok(inspector.textContent.includes('"unused" is not accessed'));
    assert.ok(inspector.textContent.includes("Pylance"));
    assert.ok(!/What to check next/i.test(inspector.textContent), "Must not show invented nextCheck fixes");
    assert.equal(openBtn.textContent, "Open Code (L9:5)");
    openBtn.click();
    assert.deepEqual(JSON.parse(JSON.stringify(harness.postedMessages.at(-1))), {
      type: "openSource",
      filePath: "worker.py",
      line: 9,
      column: 5,
    });

    // Keyboard [ / ] stepping across issues and All Issues inspector list
    harness.window.dispatchKeydown("]");
    assert.ok(harness.document.getElementById("issues-cursor").textContent.endsWith("/6"));
    harness.document.getElementById("btn-issues-list").click();
    const allRows = inspector.querySelectorAll("[data-jump-diag-idx]");
    assert.equal(allRows.length, 6);
    const secondRowOpen = allRows[2].querySelector("[data-diag-open-file]");
    assert.ok(secondRowOpen);
    secondRowOpen.click();
    assert.equal(harness.postedMessages.at(-1).type, "openSource");
    assert.ok(harness.postedMessages.at(-1).column >= 1);

    // Consolidated mixed wire (>3 issues on run_job) lists all 4 issues & opens exact line/col
    const mixedWire = harness.document
      .querySelectorAll(".dangling-wire-group")
      .find((w) => w.getAttribute("data-anchor-id") === "fn:worker.py:run_job");
    assert.ok(mixedWire);
    mixedWire.click();
    const wireRows = inspector.querySelectorAll("[data-select-diag]");
    assert.equal(wireRows.length, 4);
    wireRows[1].click();
    openBtn.click();
    assert.deepEqual(JSON.parse(JSON.stringify(harness.postedMessages.at(-1))), {
      type: "openSource",
      filePath: "worker.py",
      line: 2,
      column: 29,
    });
    warnWire.click();

    // Switch levels in place on the diagnostic
    harness.document.querySelector('[data-level="developer"]').click();
    assert.ok(inspector.textContent.includes("worker.py:9:5"));
    assert.ok(inspector.textContent.includes("reportUnusedVariable"));
    harness.document.querySelector('[data-level="expert"]').click();
    assert.ok(inspector.textContent.includes("Expert Diagnostics"));
    harness.document.querySelector('[data-level="beginner"]').click();

    // Custom pan/zoom before live patch -> verify live diagnosticsPatch preserves zoom/transform!
    harness.document.getElementById("btn-zoom-in").click();
    const transformBefore = harness.document.getElementById("circuit-world").getAttribute("transform");

    // Live patch adds a DAP debugger exception on warn_only AND keeps warn_only warning
    const tracker = manager.createTrackerForSession({ id: "dbg-1", type: "debugpy" });
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 2, command: "exceptionInfo", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 1,
      command: "stackTrace",
      success: true,
      body: { stackFrames: [{ name: "warn_only", line: 10, column: 5, source: { path: path.join(tmpDir, "worker.py") } }] },
    });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 2,
      command: "exceptionInfo",
      success: true,
      body: { exceptionId: "ValueError", description: "CircuitLens smoke" },
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(patches.length, 1);
    harness.window.dispatchMessage(patches[0]);

    assert.equal(
      harness.document.getElementById("circuit-world").getAttribute("transform"),
      transformBefore,
      "Live diagnosticsPatch must preserve user zoom and pan"
    );
    assert.equal(harness.document.getElementById("issues-count").textContent, "7 issues (5E 2W)");
    const dbgWire = harness.document
      .querySelectorAll(".dangling-wire-group")
      .find((w) => w.classList.contains("origin-debugger"));
    assert.ok(dbgWire, "Debugger exception must render distinct DBG red dangling wire");
    assert.ok(dbgWire.textContent.includes("DBG"));
    dbgWire.click();
    assert.ok(inspector.textContent.includes("Python Debugger"));
    assert.ok(inspector.textContent.includes("ValueError: CircuitLens smoke"));

    // Clear debugger exception via continued event -> clears inspected stale debugger diagnostic & closes inspector!
    tracker.onDidSendMessage({ type: "event", event: "continued", body: { threadId: 1, allThreadsContinued: true } });
    await new Promise((r) => setTimeout(r, 20));
    harness.window.dispatchMessage(patches.at(-1));
    assert.equal(inspector.classList.contains("closed"), true, "Fixing/clearing active diagnostic must close stale inspector");
    assert.equal(harness.document.querySelectorAll(".selected").length, 0);

    // Clear bad_syntax.py so only worker.py's unmatched warning remains workspace-wide
    diagStore.set(path.join(tmpDir, "bad_syntax.py"), []);
    diagStore.set(path.join(tmpDir, "worker.py"), [
      {
        severity: 1,
        source: "Pylance",
        code: "reportUnboundVariable",
        message: "In-progress edit past EOF",
        range: { start: { line: 99, character: 2 }, end: { line: 99, character: 6 } },
      },
    ]);
    manager.handleDiagnosticsChange({ uris: [makeUri("bad_syntax.py"), makeUri("worker.py")] });
    await new Promise((r) => setTimeout(r, 20));
    harness.window.dispatchMessage(patches.at(-1));

    const anchorChip = harness.document.querySelector('[data-node-id="erranchor:worker.py"]');
    assert.ok(anchorChip, "Unmatched/in-progress edit line must create file_diag_anchor chip");
    assert.ok(anchorChip.textContent.includes("FILE WARN"));
    const warnOnlyWires = harness.document.querySelectorAll(".dangling-wire-group");
    assert.equal(warnOnlyWires.length, 1);
    assert.equal(warnOnlyWires[0].getAttribute("data-severity"), "warning");
    assert.equal(harness.document.getElementById("issues-nav").classList.contains("warnings-only"), true);
    assert.equal(harness.document.getElementById("issues-count").textContent, "1 warning");

    // Clear all remaining problems -> issues-nav hidden, 0 wires
    diagStore.set(path.join(tmpDir, "worker.py"), []);
    manager.handleDiagnosticsChange({ uris: [makeUri("worker.py")] });
    await new Promise((r) => setTimeout(r, 20));
    harness.window.dispatchMessage(patches.at(-1));
    assert.equal(harness.document.querySelectorAll(".dangling-wire-group").length, 0);
    assert.equal(harness.document.getElementById("issues-nav").classList.contains("hidden"), true);

    // Path traversal & column security check
    const goodLoc = nav.resolveSourceLocation("worker.py", 9, 5);
    assert.equal(goodLoc.ok, true);
    assert.equal(goodLoc.line, 9);
    assert.equal(goodLoc.column, 5);
    const badLoc = nav.resolveSourceLocation("../outside.py", 1, 1);
    assert.equal(badLoc.ok, false);

    // Layout check for dangling wires with mixed severities
    const layout = layoutWorkspace(graph.files, graph.workspaceEdges);
    const routed = routeDanglingWires(
      [{ id: "w1", anchorId: "worker.py", diagnostics: [{ id: "d1" }], label: "unused" }],
      layout.positions,
      { minX: 0, minY: 0, width: layout.width, height: layout.height }
    );
    assert.equal(routed.wires.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Python analyzer respects shadowed imports in functions and after module-level reassignment without inventing L1", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-py-shadow-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "billing.py"),
      [
        "# billing module",
        "def compute_fee(amount):",
        "    return amount * 0.1",
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "tax_calc.py"),
      [
        "# tax helper",
        "def apply(v):",
        "    return v",
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "tasks.py"),
      [
        "from billing import compute_fee",
        "import tax_calc",
        "",
        "def process_order(compute_fee, tax_calc):",
        "    a = compute_fee(10)",
        "    b = tax_calc.apply(a)",
        "    return b",
        "",
        "def fake_tax():",
        "    return None",
        "",
        "tax_calc = fake_tax()",
        "tax_calc.apply(99)",
        "compute_fee = fake_tax",
        "compute_fee()",
      ].join("\n"),
      "utf8"
    );

    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
    const tasksFile = graph.files.find((f) => f.path === "tasks.py");
    assert.ok(tasksFile);

    const procFn = tasksFile.callables.find((c) => c.name === "process_order");
    assert.ok(procFn);
    const feeCall = procFn.steps[0]?.call;
    const taxCall = procFn.steps[1]?.call;
    assert.notEqual(feeCall?.status, "resolved", "Parameter shadowing imported function must not resolve to billing.py");
    assert.equal(feeCall?.targetFile, undefined);
    assert.notEqual(taxCall?.status, "resolved", "Parameter shadowing imported module must not resolve to tax_calc.py");
    assert.equal(taxCall?.targetFile, undefined);

    const procHier = graph.hierarchy.definitions.find((d) => d.id === procFn.id);
    assert.equal(procHier.steps[0].status, "dynamic");
    assert.equal(procHier.steps[0].targetFile, undefined);
    assert.equal(procHier.steps[1].status, "unresolved");
    assert.equal(procHier.steps[1].targetFile, undefined);

    // Module-level calls after reassignment must NOT emit false resolved cross-file call edges
    const resolvedCallEdges = (graph.workspaceEdges || []).filter(
      (e) => e.source === "tasks.py" && (e.kind === "call" || (e.calls || []).length > 0)
    );
    assert.equal(resolvedCallEdges.length, 0, "Shadowed/reassigned module-level imports must not create cross-file call edges");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
