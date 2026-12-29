const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { loadTypeScriptCompiler } = require("../src/tsAstHelper");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { NavigationState } = require("../src/navigationState");
const vm = require("node:vm");
const relations = require("../media/circuitRelations");

function compiler() {
  const installed = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code");
  const appRoots = [process.env.CL_TOUCHUP_TS_APP];
  if (installed && fs.existsSync(installed)) {
    appRoots.push(path.join(installed, "resources", "app"));
    for (const entry of fs.readdirSync(installed)) appRoots.push(path.join(installed, entry, "resources", "app"));
  }
  return loadTypeScriptCompiler() || appRoots.filter(Boolean).map((tsAppRoot) => loadTypeScriptCompiler({ tsAppRoot })).find(Boolean);
}
const tsModule = compiler();
const needsTs = { skip: !tsModule };

async function scan(files, options = { tsModule }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v20-"));
  try {
    for (const [rel, data] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, "utf8");
    }
    return await analyzeWorkspace(dir, typeof options === "function" ? options(dir) : options);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const edgesOf = (g, kind) => (g.workspaceEdges || []).filter((e) => e.kind === kind);
const targets = (g, kind, source) => edgesOf(g, kind).filter((e) => e.source === source).map((e) => e.target).sort();
const allSteps = (steps, out = []) => {
  for (const s of steps || []) {
    out.push(s);
    allSteps(s.steps, out);
    for (const arm of s.branches || []) allSteps(arm.steps, out);
  }
  return out;
};

function assertCandidate(edge) {
  assert.ok(edge, "candidate edge exists");
  assert.equal(edge.status, "dynamic");
  assert.equal(edge.candidate, true);
  assert.ok(edge.candidateReason);
  assert.ok(edge.sites.length > 0 && edge.sites.every((s) => s.line >= 1 && s.column >= 1));
}

// A TypeScript provider that records each definition probe and answers from a table.
function mockProvider(dir, answer, probes) {
  const uri = (rel) => ({ scheme: "file", fsPath: path.join(dir, rel) });
  const ext = { id: "vscode.typescript-language-features", isActive: true, packageJSON: { main: "x", contributes: { languages: [{ id: "typescript" }] } } };
  return {
    workspace: { workspaceFolders: [{ uri: uri(""), name: "ws", index: 0 }], isTrusted: true },
    extensions: { all: [ext], getExtension: (id) => (id === ext.id ? ext : null) },
    commands: {
      async executeCommand(cmd, target, pos) {
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
          return [{ name: "ready", kind: 11, range, selectionRange: range, children: [] }];
        }
        if (cmd !== "vscode.executeDefinitionProvider") return [];
        const rel = path.relative(dir, target.fsPath).replace(/\\/g, "/");
        probes.push(`${rel}:${pos.line + 1}:${pos.character + 1}`);
        const hit = answer(rel, pos);
        if (!hit) return [];
        const range = { start: { line: hit.line - 1, character: hit.column - 1 }, end: { line: hit.line - 1, character: hit.column + 2 } };
        return [{ targetUri: uri(hit.file), targetRange: range, targetSelectionRange: range }];
      },
    },
  };
}

test("chained member calls are probed at the final method and keep the unknown fallback", needsTs, async () => {
  const caller = [
    'import { open } from "./maker";',
    "export function go() {",
    "  open().launch();",
    "  open().missing();",
    "}",
  ];
  const probes = [];
  const g = await scan({
    "maker.ts": "export function open(): any { return null; }\n",
    "engine.ts": "export class Engine {\n  launch() { return 1; }\n}\n",
    "caller.ts": caller.join("\n"),
  }, (dir) => ({
    tsModule,
    enforceProviderReadiness: true,
    providerWaitMs: 0,
    vscode: mockProvider(dir, (rel, pos) =>
      rel === "caller.ts" && pos.line === 2 && pos.character === caller[2].indexOf("launch")
        ? { file: "engine.ts", line: 2, column: 3 } : null, probes),
  }));
  assert.ok(probes.includes(`caller.ts:3:${caller[2].indexOf("launch") + 1}`), probes.join(" "));
  assert.ok(probes.includes(`caller.ts:4:${caller[3].indexOf("missing") + 1}`), probes.join(" "));
  assert.equal(new Set(probes).size, probes.length, "no position is probed twice");
  const steps = allSteps(g.hierarchy.definitions.find((d) => d.file === "caller.ts" && d.name === "go").steps);
  assert.ok(steps.some((s) => s.line === 3 && s.targetFile === "engine.ts" && s.targetName?.endsWith("launch")));
  assert.equal(steps.some((s) => s.line === 4 && /missing/.test(s.targetName || "") && s.targetFile), false);
  assert.ok(g.files.find((f) => f.id === "caller.ts").unknownCalls.some((u) => u.line === 4));
});

test("a small lookup budget reaches imported project methods before callback and DOM noise", needsTs, async () => {
  const caller = (method) => [
    'import { Relay } from "./relay";',
    "export class Desk {",
    "  constructor(private readonly link: Relay, private readonly pen: any) {}",
    "  draw(items: any[], done: any) {",
    "    items.forEach((it) => { this.pen.strokeBox(it); this.pen.shift(it); done(it); });",
    "    this.pen.strokeBox(1);",
    "    this.pen.jumpTo(2);",
    "    done(3);",
    "  }",
    "  submit(items: any[]) {",
    `    items.forEach((it) => { this.link.${method}(it); });`,
    "  }",
    "}",
  ].join("\n");
  const relay = "export class Relay {\n  fileNote(x: any) { return x; }\n  grantSlot(x: any) { return x; }\n}\n";
  const files = { "relay.ts": relay, "a.ts": caller("fileNote"), "b.ts": caller("grantSlot") };
  const probes = [];
  const g = await scan(files, (dir) => ({
    tsModule,
    enforceProviderReadiness: true,
    providerWaitMs: 0,
    definitionBudget: 2,
    vscode: mockProvider(dir, (rel, pos) => {
      const rest = (files[rel].split("\n")[pos.line] || "").slice(pos.character);
      return rest.startsWith("fileNote(") ? { file: "relay.ts", line: 2, column: 3 }
        : rest.startsWith("grantSlot(") ? { file: "relay.ts", line: 3, column: 3 } : null;
    }, probes),
  }));
  assert.equal(probes.length, 2, probes.join(" "));
  assert.deepEqual(probes.map((p) => p.split(":").slice(0, 2).join(":")).sort(), ["a.ts:11", "b.ts:11"]);
  const seen = JSON.stringify(g.hierarchy.definitions.filter((d) => d.file !== "relay.ts").map((d) => d.steps));
  assert.match(seen, /"targetName":"Relay\.fileNote"/);
  assert.match(seen, /"targetName":"Relay\.grantSlot"/);
});

test("the Python hierarchy defers lambda bodies but keeps defaults and invoked lambdas", async () => {
  const g = await scan({
    "routes.py": [
      "def register(fn): return fn",
      "def work(x): return x",
      "def direct(): return 1",
      "def fallback(): return 2",
      "def invoked(): return 3",
      "def setup():",
      "    register(lambda x: work(x))",
      "    direct()",
      "    register(lambda x=fallback(): x)",
      "    (lambda: invoked())()",
    ].join("\n"),
  }, {});
  const setup = g.hierarchy.definitions.find((d) => d.name === "setup");
  const called = allSteps(setup.steps).filter((s) => s.kind === "call" && s.targetName).map((s) => s.targetName);
  for (const name of ["register", "direct", "fallback", "invoked"]) assert.ok(called.includes(name), `${name} in ${called}`);
  assert.equal(called.includes("work"), false);
});

test("an unproven static server blocks web candidates only in its own package", needsTs, async () => {
  const app = (name) => ({
    [`${name}/package.json`]: `{"name":"${name}"}`,
    [`${name}/views/a.html`]: page('<link rel="stylesheet" href="/skin/a.css">'),
    [`${name}/skin/a.css`]: "p { margin: 0; }\n",
  });
  const g = await scan({
    ...app("east"),
    ...app("west"),
    "east/serve.ts": [
      'import { join as glue } from "node:path";',
      'import { readFileSync } from "node:fs";',
      "export class Files {",
      "  constructor(private readonly base: string) {}",
      "  show(name: string, res: any) { res.end(readFileSync(glue(this.base, name))); }",
      "}",
    ].join("\n"),
  });
  assert.deepEqual(targets(g, "stylesheet", "east/views/a.html"), []);
  assert.deepEqual(targets(g, "stylesheet", "west/views/a.html"), ["west/skin/a.css"]);
  edgesOf(g, "stylesheet").forEach(assertCandidate);
});

test("new C().run() resolves only for an unshadowed class with one own method", needsTs, async () => {
  const run = async (body) => {
    const g = await scan({
      "work.ts": "export class Job {\n  run() { return 1; }\n}\nexport class Other {\n  run() { return 2; }\n}\n",
      "use.ts": body,
    });
    const go = g.hierarchy.definitions.find((d) => d.file === "use.ts" && d.name === "go");
    return allSteps(go.steps).filter((s) => s.status === "resolved" && s.targetName?.includes(".")).map((s) => s.targetName);
  };
  assert.deepEqual(await run('import { Job } from "./work";\nexport function go() { return new Job().run(); }\n'), ["Job.run"]);
  assert.deepEqual(await run('import { Job } from "./work";\nexport function go() { return new Job().absent(); }\n'), []);
  assert.deepEqual(await run("export function go(Job: any) { return new Job().run(); }\n"), []);
});

test("instance field initializers are not module startup calls", needsTs, async () => {
  const g = await scan({
    "field.ts": "function prepare() { return 1; }\nfunction boot() { return 2; }\nexport class Holder {\n  value = prepare();\n}\nboot();\n",
  });
  const names = (d) => allSteps(d.steps).map((s) => s.targetName || s.label || "").join(" ");
  const defs = g.hierarchy.definitions.filter((d) => d.file === "field.ts");
  const startup = defs.filter((d) => /boot/.test(names(d)));
  assert.ok(startup.length > 0);
  assert.equal(startup.some((d) => /prepare/.test(names(d))), false);
});

test("a Python module that only registers lambdas has no top-level effects", async () => {
  const g = await scan({
    "hooks.py": "def later():\n    return 1\n\nHOOKS = [lambda: later()]\n",
    "eager.py": "def now():\n    return 2\n\nREADY = now()\n",
  }, {});
  const effects = (id) => g.files.find((f) => f.id === id).entryInfo;
  assert.equal(effects("hooks.py").hasTopLevelEffects, false);
  assert.equal(effects("eager.py").hasTopLevelEffects, true);
});

const wrapper = (extra = "") => [
  "export class Wire {",
  "  constructor(private readonly root: string) {}",
  "  get<T>(route: string): Promise<T> { return this.request<T>(route); }",
  '  post<T>(route: string): Promise<T> { return this.request<T>(route, { method: "POST" }); }',
  "  private async request<T>(route: string, init?: RequestInit): Promise<T> {",
  extra,
  "    const res = await fetch(`${this.root}${route}`, init);",
  "    return res.json();",
  "  }",
  "}",
].join("\n");
const screen = (root) => [
  'import { Wire } from "./wire";',
  "declare function pickRoot(): string;",
  "export class Panel {",
  "  private readonly wire: Wire;",
  `  constructor() { this.wire = new Wire(${root}); }`,
  "  load(id: string) { return this.wire.get<object>(`/jobs/${id}/state`); }",
  '  start() { return this.wire.post<object>("/jobs"); }',
  "}",
].join("\n");
const host = (routes, port = 9411) => [
  'import express from "express";',
  "const app = express();",
  ...routes.map(([verb, route]) => `app.${verb}("${route}", (_req, res) => res.end());`),
  `app.listen(${port});`,
].join("\n");
const jobRoutes = [["get", "/jobs/:id/state"], ["post", "/jobs"]];

test("typed fetch wrappers with an unknown base give HTTP candidates, known bases stay exact", needsTs, async () => {
  const files = (root, extra, routes = jobRoutes) => ({
    "web/wire.ts": wrapper(extra),
    "web/panel.ts": screen(root),
    "api/one.ts": host(routes),
    "api/two.ts": host(jobRoutes, 9412),
    "misc/page.html": "<!doctype html><p>x</p>",
  });
  const unknown = edgesOf(await scan(files("pickRoot()")), "http_endpoint").filter((e) => e.source === "web/panel.ts");
  assert.deepEqual(unknown.map((e) => e.target).sort(), ["api/one.ts", "api/two.ts"], "both compatible servers remain");
  unknown.forEach(assertCandidate);
  assert.ok(unknown[0].symbols.some((s) => s.startsWith("GET /jobs/")) && unknown[0].symbols.includes("POST /jobs"));

  const known = edgesOf(await scan(files('"http://127.0.0.1:9411"')), "http_endpoint").filter((e) => e.source === "web/panel.ts");
  assert.deepEqual(known.map((e) => [e.target, e.status, Boolean(e.candidate)]), [["api/one.ts", "resolved", false]]);

  for (const base of ['"http://127.0.0.1:9499"', '"https://jobs.example.test"', '"https://127.0.0.1:9411"']) {
    assert.deepEqual(targets(await scan(files(base)), "http_endpoint", "web/panel.ts"), [], base);
  }
  const shadowed = "    const fetch = (..._a: any[]): any => null;";
  assert.deepEqual(targets(await scan(files("pickRoot()", shadowed)), "http_endpoint", "web/panel.ts"), [], "shadowed fetch");

  // A wrong verb, a different literal segment and a longer path are contradictions.
  const wrong = [["put", "/jobs"], ["get", "/jobs/all/other"], ["get", "/jobs/:id/state/full"]];
  assert.deepEqual(targets(await scan(files("pickRoot()", "", wrong)), "http_endpoint", "web/panel.ts"), ["api/two.ts"]);
});

test("HTTP candidates never become confirmed consumers or resolved links", needsTs, async () => {
  const g = await scan({ "web/wire.ts": wrapper(), "web/panel.ts": screen("pickRoot()"), "api/one.ts": host(jobRoutes) });
  const [edge] = edgesOf(g, "http_endpoint");
  assertCandidate(edge);
  const server = g.files.find((f) => f.id === "api/one.ts");
  assert.equal((server.incomingFiles || []).includes("web/panel.ts"), false);
  assert.equal(JSON.stringify(server.internal?.outputs || []).includes("web/panel.ts"), false);
  assert.equal(edgesOf(g, "http_endpoint").some((e) => e.status === "resolved"), false);
});

const javaRouter = (over = {}) => [
  "import com.sun.net.httpserver.HttpServer;",
  "import java.net.InetSocketAddress;",
  "public class Depot {",
  '  private static final int PORT = Integer.parseInt(System.getProperty("depot.port", "9521"));',
  "  public static void main(String[] args) throws Exception {",
  "    Switchboard board = new Switchboard();",
  "    Ledger ledger = new Ledger();",
  '    board.add("GET", "/stock/check", ex -> {});',
  '    ledger.add("GET", "/ledger/only", ex -> {});',
  over.reassign || "",
  '    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", PORT), 0);',
  `    server.createContext("${over.mount || "/"}", board);`,
  over.context || "",
  "    server.start();",
  "  }",
  "}",
].join("\n");
const pyClient = (route = "/stock/check", verb = "GET") => ({
  "shop/__init__.py": "",
  "shop/conf.py": [
    "import os",
    "from dataclasses import dataclass",
    "@dataclass",
    "class DepotConf:",
    "    host: str",
    "    port: int",
    "    @property",
    "    def origin(self) -> str:",
    '        return f"http://{self.host}:{self.port}"',
  ].join("\n"),
  "shop/client.py": [
    "import urllib.request",
    "from shop.conf import DepotConf",
    "class DepotClient:",
    "    def __init__(self, conf: DepotConf): self.conf = conf",
    "    def _send(self, verb: str, route: str):",
    '        url = f"{self.conf.origin}{route}"',
    "        return urllib.request.urlopen(urllib.request.Request(url, method=verb))",
    `    def check(self): return self._send("${verb}", "${route}")`,
  ].join("\n"),
});

test("a property base URL reaches a mounted Java router as a candidate only", async () => {
  const http = async (py, java) => edgesOf(await scan({ ...py, "depot/Depot.java": java }, {}), "http_endpoint");
  const [edge, ...rest] = await http(pyClient(), javaRouter());
  assertCandidate(edge);
  assert.deepEqual([edge.source, edge.target, edge.symbols, rest.length], ["shop/client.py", "depot/Depot.java", ["GET /stock/check"], 0]);

  assert.deepEqual(await http(pyClient("/ledger/only"), javaRouter()), [], "unmounted object with add()");
  assert.deepEqual(await http(pyClient("/stock/check", "POST"), javaRouter()), [], "wrong method");
  assert.deepEqual(await http(pyClient(), javaRouter({ reassign: "    board = new Switchboard();" })), [], "reassigned router");
  assert.deepEqual(await http(pyClient(), javaRouter({ mount: "/v2" })), [], "other mount path");
  assert.deepEqual(await http(pyClient(), javaRouter({ context: '    server.createContext("/", ledger);' })), [], "conflicting context");
});

const page = (head, body = "") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

test("root-relative web paths without a web root give complete-suffix candidates", needsTs, async () => {
  const g = await scan({
    "site/views/start.html": page(
      '<link rel="stylesheet" href="/skin/base.css"><script src="/code/start.js"></script>',
      '<a href="/views/next.html">next</a>'),
    "site/views/next.html": page('<link rel="stylesheet" href="../skin/base.css">', '<p class="tone">x</p>'),
    "site/skin/base.css": '@import "/skin/parts/tone.css";\n.tone { color: red; }\n',
    "site/skin/parts/tone.css": ".tone { margin: 0; }\n",
    "site/code/start.js": "export const ready = 1;\n",
    "copy/skin/base.css": ".tone { color: blue; }\n",
    "site/other/base.css": ".tone { color: green; }\n",
    "copy/base.css": ".tone { color: black; }\n",
  });
  assert.deepEqual(targets(g, "stylesheet", "site/views/start.html"), ["copy/skin/base.css", "site/skin/base.css"]);
  assert.deepEqual(targets(g, "script_ref", "site/views/start.html"), ["site/code/start.js"]);
  assert.deepEqual(targets(g, "navigation", "site/views/start.html"), ["site/views/next.html"]);
  assert.deepEqual(targets(g, "css_import", "site/skin/base.css"), ["site/skin/parts/tone.css"]);
  for (const kind of ["stylesheet", "script_ref", "navigation"]) {
    edgesOf(g, kind).filter((e) => e.source === "site/views/start.html").forEach(assertCandidate);
  }
  edgesOf(g, "css_import").forEach(assertCandidate);

  // The proven relative link keeps its status. Candidates add no consumers or style reachability.
  const proven = edgesOf(g, "stylesheet").find((e) => e.source === "site/views/next.html");
  assert.deepEqual([proven.target, proven.status, Boolean(proven.candidate)], ["site/skin/base.css", "resolved", false]);
  assert.deepEqual(g.files.find((f) => f.id === "copy/skin/base.css").incomingFiles || [], []);
  assert.equal((g.files.find((f) => f.id === "site/code/start.js").incomingFiles || []).includes("site/views/start.html"), false);
  assert.equal(edgesOf(g, "style_match").some((e) => e.source === "copy/skin/base.css" || e.target === "copy/skin/base.css"), false);
});

test("HTML and CSS only workspaces get the same candidates", async () => {
  const g = await scan({
    "area/pages/a.html": page('<link rel="stylesheet" href="/look/a.css">'),
    "area/look/a.css": "p { margin: 0; }\n",
  }, {});
  assertCandidate(edgesOf(g, "stylesheet")[0]);
  assert.equal(g.summary.workspaceEdgeCount, g.workspaceEdges.length);
});

test("a missing built script points to its tsconfig source and keeps the missing output visible", needsTs, async () => {
  const files = {
    "ui/tsconfig.json": JSON.stringify({ compilerOptions: { rootDir: "src/ts", outDir: "dist/ts" } }),
    "ui/src/ts/boot.ts": "export const ready = 1;\n",
    "ui/pages/index.html": page('<script type="module" src="/dist/ts/boot.js"></script>'),
  };
  const [edge, ...rest] = edgesOf(await scan(files), "script_ref");
  assertCandidate(edge);
  assert.deepEqual([edge.target, edge.buildMissing, edge.builtTargetPath, rest.length], ["ui/src/ts/boot.ts", true, "ui/dist/ts/boot.js", 0]);
  const absent = { ...files, "ui/pages/index.html": page('<script src="/dist/ts/absent.js"></script>') };
  assert.deepEqual(edgesOf(await scan(absent), "script_ref"), []);
});

test("unsafe, remote, templated, basename-only and other-app web paths give no candidates", needsTs, async () => {
  const hrefs = [
    "/../skin/base.css", "/skin/../skin/base.css", "/skin/%2e%2e/base.css", "//cdn.test/skin/base.css",
    "https://cdn.test/skin/base.css", "/{{ theme }}/base.css", "/base.css", "/skin\\base.css", "/skin/absent.css",
  ];
  const g = await scan({
    "site/views/start.html": page(hrefs.map((h) => `<link rel="stylesheet" href="${h}">`).join("\n")),
    "site/skin/base.css": "p { margin: 0; }\n",
  });
  assert.deepEqual(edgesOf(g, "stylesheet"), []);

  const apps = await scan({
    "apps/red/package.json": '{"name":"red"}',
    "apps/red/views/start.html": page('<link rel="stylesheet" href="/skin/base.css">'),
    "apps/blue/package.json": '{"name":"blue"}',
    "apps/blue/skin/base.css": "p { margin: 0; }\n",
  });
  assert.deepEqual(edgesOf(apps, "stylesheet"), []);
});

// The DOM stand-in lives in the smoke test. Read only that function from it.
function openWebview(graph) {
  const smoke = fs.readFileSync(path.join(__dirname, "webview-smoke.test.js"), "utf8");
  const start = smoke.indexOf("function createDomHarness(html)");
  const source = smoke.slice(start, smoke.indexOf("\ntest(", start));
  const harness = vm.runInThisContext(`(${source})`)(buildWebviewHtml({
    cspSource: "x", styleUri: "x", layoutUri: "x", traceUri: "x", presentationUri: "x", scriptUri: "x", nonce: "x",
  }));
  const { window, document, acquireVsCodeApi } = harness;
  const sandbox = { window, document, acquireVsCodeApi, console, performance: window.performance };
  for (const name of ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"]) sandbox[name] = window[name];
  for (const file of ["layout", "dataflowTrace", "presentation", "circuitRelations", "circuit"]) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "media", `${file}.js`), "utf8"), sandbox, { filename: file });
  }
  window.dispatchMessage({ type: "graphData", graph, navigation: new NavigationState(graph).getSnapshot() });
  return harness;
}

test("webview keeps cursor results through a redraw, lists every notice and draws candidates without a pulse", async () => {
  const graph = await scan({
    "area/pages/a.html": page('<link rel="stylesheet" href="/look/a.css"><link rel="stylesheet" href="../look/b.css">'),
    "area/look/a.css": "p { margin: 0; }\n",
    "area/look/b.css": "p { padding: 0; }\n",
  }, {});
  graph.providerNotices = ["first note", "second note", "third note"].map((message) => ({ level: "info", message }));
  const { document, window, postedMessages } = openWebview(graph);
  const byId = (id) => document.getElementById(id);

  const more = byId("provider-notice").querySelector("details");
  assert.match(more.textContent, /\+2 more/);
  assert.match(more.textContent, /second note[\s\S]*third note/);

  const wires = document.querySelectorAll(".wire-group");
  const possible = wires.find((w) => w.getAttribute("data-target") === "area/look/a.css");
  const proven = wires.find((w) => w.getAttribute("data-target") === "area/look/b.css");
  assert.equal(possible.classList.contains("is-candidate"), true);
  assert.equal(possible.querySelector(".wire-pulse"), null);
  assert.ok(proven.querySelector(".wire-pulse"));
  assert.equal(proven.classList.contains("is-candidate"), false);

  byId("tab-hierarchy").click();
  byId("btn-native-cursor").click();
  const request = postedMessages.filter((m) => m.type === "nativeInspect").at(-1);
  const detail = byId("hierarchy-detail");
  const expandAll = byId("btn-hier-collapse-all");
  assert.equal(expandAll.getAttribute("aria-pressed"), "false", "the button expands, which redraws the tree");
  expandAll.click();
  assert.equal(detail.classList.contains("closed"), false);
  assert.match(detail.textContent, /Loading VS Code results/);
  const redraw = () => {
    byId("tab-circuit-map").click();
    byId("tab-hierarchy").click();
  };
  const reply = (extra) => window.dispatchMessage({ type: "nativeContextData", key: "cursor", requestId: request.requestId, ...extra });
  redraw();
  assert.equal(detail.classList.contains("closed"), false);
  assert.match(detail.textContent, /Loading VS Code results/);
  reply({ sections: [] });
  redraw();
  assert.match(detail.textContent, /returned no results/);
  reply({ error: "Open a document first." });
  redraw();
  assert.equal(detail.classList.contains("closed"), false);
  assert.match(detail.textContent, /Open a document first/);
  byId("btn-hier-detail-close").click();
  redraw();
  assert.equal(detail.classList.contains("closed"), true);
});

test("candidate wires use the dynamic marker in both modes and explain themselves", () => {
  const edge = {
    id: "c", source: "a.html", target: "b.css", kind: "stylesheet", status: "dynamic", candidate: true,
    label: "possible: /x/b.css", symbols: ["/x/b.css"], lines: [3], sites: [{ line: 3, column: 7 }],
    evidence: ["No scanned evidence sets the web root for this file."],
  };
  const element = (name, attrs) => ({ name, attrs, children: [], appendChild(c) { this.children.push(c); return c; } });
  for (const mode of ["simple", "detailed"]) {
    const markers = relations.createWireMarkers({ svgEl: element, getSourceColorSlot: () => 1, getSourceColor: () => "#fff", getMode: () => mode });
    markers.renderDefs();
    assert.equal(markers.markerForEdge(edge), "url(#arrow-dynamic)");
  }
  const { title, html } = relations.workspaceEdgeDetails(edge, { id: "a.html" }, null, (s) => String(s));
  assert.equal(title, "Possible stylesheet link");
  assert.match(html, /Why this is only possible[\s\S]*No scanned evidence sets the web root/);
  assert.doesNotMatch(html, /Verification Evidence/);
  assert.equal(relations.fileConnections([], [edge]).referencesOut, 1);
  assert.equal(relations.fileConnections([], [{ ...edge, kind: "http_endpoint" }]).requestsOut, 1);
  assert.match(relations.renderNativeResults({ sections: [], mode: "relationships" }, String), /returned no results/);
});
