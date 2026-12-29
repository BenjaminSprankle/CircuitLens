const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { buildNativeReconcileOps } = require("../src/nativeReconcile");
const { applyNativeReconcileOps } = require("../media/circuitRelations");
const { presentCallable, invalidateCallerIndex, findCallersOfCallable } = require("../media/presentation");
const { pythonDeclarationAt, matchPythonCallable } = require("../src/pythonProviderIdentity");
const { extractCppPythonBindings } = require("../src/crossLangBindings");

const ROOT = path.resolve(__dirname, "..");
const PY_SCRIPT = path.join(ROOT, "analyzer", "analyze_python.py");
const ATLAS_DIR = path.join(ROOT, ".codex-attachments", "atlas-v19", "workspace");
const ATLAS_STATUS = path.join(ROOT, ".codex-attachments", "atlas-v19", "status.json");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function runPy(targetDir, mode = "full") {
  const out = execFileSync("python", ["-I", PY_SCRIPT, targetDir, "--mode", mode], {
    encoding: "utf8",
    maxBuffer: 25 * 1024 * 1024,
  });
  return JSON.parse(out);
}

test("Blocker 1A: Python UTF-16 selectionColumn handles decorators, async, indent, multi-line params, Unicode/NFKC, and same-name methods", () => {
  const dir = makeTempDir("cl-v19-b1a-");
  try {
    writeFiles(dir, {
      "mods/sample.py": [
        "# 😃 emoji comment",
        "def dec(fn):",
        "    return fn",
        "",
        "class Box:",
        "    @dec",
        "    async def cafè_run(",
        "        self,",
        "        value: int,",
        "    ):",
        "        return value",
        "",
        "@dec",
        "def 𝔘𝔫𝔦(",
        "    x: int",
        "):",
        "    return x",
        "",
        "class First:",
        "    def dup(self): return 1",
        "",
        "class Second:",
        "    def dup(self): return 2",
      ].join("\n"),
    });

    const lines = fs.readFileSync(path.join(dir, "mods/sample.py"), "utf8").split("\n");
    const runLineIdx = lines.findIndex((l) => l.includes("async def"));
    assert.equal(pythonDeclarationAt(lines, runLineIdx + 1, 1), null, "invalid prefix column not matched");
    assert.equal(pythonDeclarationAt(lines, runLineIdx + 1, 15), "cafè_run", "UTF-16 column points cleanly at cafè_run after async def");

    const g = runPy(dir, "full");
    const f = g.files.find((x) => x.id === "mods/sample.py");
    assert.ok(f);

    const uniFn = f.callables.find((c) => c.name === "Uni" || c.name === "𝔘𝔫𝔦");
    assert.ok(uniFn, "NFKC Unicode def parsed");
    assert.equal(uniFn.line, 14, "selection line advances past decorator");
    assert.equal(uniFn.selectionLine || uniFn.line, 14);
    assert.equal(uniFn.selectionColumn, 5, "column points to 𝔘𝔫𝔦 identifier after 'def '");

    const firstDup = f.callables.find((c) => c.qualname === "First.dup");
    const secondDup = f.callables.find((c) => c.qualname === "Second.dup");
    assert.ok(firstDup && secondDup);
    assert.notEqual(firstDup.line, secondDup.line);

    const picked = matchPythonCallable(f, lines, secondDup.line, secondDup.selectionColumn);
    assert.equal(picked?.qualname, "Second.dup");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Blocker 1B: native outgoing/incoming reconciliation resolves post-budget sites, preserves duplicates cleanly, and guards stale/ambiguous/noncall", () => {
  const graph = {
    files: [
      {
        id: "frontend/src/ts/components/orderController.ts",
        language: "typescript",
        incomingFiles: [],
        metrics: { unresolvedRefs: 2 },
        unknownCalls: [
          {
            id: "uk:1",
            ownerId: "cls:OrderController",
            ownerCallableId: "cls:OrderController",
            ownerName: "OrderController.handleOrderSubmit",
            line: 170,
            column: 28,
            target: "this.api.createOrder",
            category: "unresolved",
          },
          {
            id: "uk:2",
            ownerId: "cls:OrderController",
            ownerCallableId: "cls:OrderController",
            ownerName: "OrderController.handleOrderSubmit",
            line: 162,
            column: 53,
            target: "this.store.getState",
            category: "unresolved",
          },
          {
            id: "uk:other",
            ownerId: "cls:OrderController",
            ownerCallableId: "cls:OrderController",
            ownerName: "OrderController.otherMethod",
            line: 170,
            column: 5,
            target: "this.otherHelper",
            category: "unresolved",
          },
        ],
        callables: [
          {
            id: "method:orderController.ts:OrderController.handleOrderSubmit@L158",
            parentId: "cls:OrderController",
            kind: "method",
            name: "handleOrderSubmit",
            qualname: "OrderController.handleOrderSubmit",
            line: 158,
            endLine: 185,
            selectionColumn: 17,
            limits: { unresolvedCount: 2 },
            steps: [
              { kind: "call", line: 162, call: { target: "this.store.getState", line: 162, column: 53, status: "unresolved" } },
              { kind: "call", line: 170, call: { target: "this.api.createOrder", line: 170, column: 28, status: "unresolved" } },
            ],
          },
        ],
        internal: {
          components: [{ id: "cls:OrderController", kind: "class", name: "OrderController", line: 10 }],
          edges: [
            { source: "cls:OrderController", target: "unres:frontend/src/ts/components/orderController.ts", kind: "unresolved", status: "unresolved", line: 170, label: "this.api.createOrder" },
            { source: "cls:OrderController", target: "unres:frontend/src/ts/components/orderController.ts", kind: "unresolved", status: "unresolved", line: 162, label: "this.store.getState" },
          ],
        },
      },
      {
        id: "frontend/src/ts/api/atlasApi.ts",
        language: "typescript",
        incomingFiles: [],
        metrics: {},
        callables: [
          {
            id: "method:atlasApi.ts:AtlasApiClient.createOrder@L104",
            kind: "method",
            name: "createOrder",
            qualname: "AtlasApiClient.createOrder",
            line: 104,
            endLine: 106,
            selectionColumn: 10,
            steps: [],
          },
        ],
        internal: { components: [], edges: [] },
      },
      {
        id: "frontend/src/ts/state/store.ts",
        language: "typescript",
        incomingFiles: [],
        metrics: {},
        callables: [
          {
            id: "method:store.ts:AtlasStore.getState@L78",
            kind: "method",
            name: "getState",
            qualname: "AtlasStore.getState",
            line: 78,
            endLine: 82,
            selectionColumn: 10,
            steps: [],
          },
        ],
        internal: { components: [], edges: [] },
      },
      {
        id: "backend/services/order_service.py",
        language: "python",
        incomingFiles: [],
        metrics: {},
        callables: [
          {
            id: "method:backend/services/order_service.py:OrderService.create_order",
            kind: "method",
            name: "create_order",
            qualname: "OrderService.create_order",
            line: 76,
            endLine: 110,
            selectionColumn: 9,
            steps: [],
          },
        ],
        internal: { components: [], edges: [] },
      },
      {
        id: "backend/api/routes.py",
        language: "python",
        incomingFiles: [],
        metrics: {},
        callables: [
          {
            id: "fn:backend/api/routes.py:register_all_routes",
            kind: "function",
            name: "register_all_routes",
            qualname: "register_all_routes",
            line: 17,
            endLine: 174,
            selectionColumn: 5,
            steps: [
              { kind: "call", line: 100, call: { target: "container.order_service.create_order", line: 100, column: 78, status: "unresolved" } },
            ],
          },
        ],
        internal: { components: [], edges: [] },
      },
      {
        id: "backend/simulation/sim_manager.py",
        language: "python",
        incomingFiles: [],
        metrics: {},
        callables: [
          {
            id: "method:backend/simulation/sim_manager.py:SimulationManager._simulate_incoming_order",
            kind: "method",
            name: "_simulate_incoming_order",
            qualname: "SimulationManager._simulate_incoming_order",
            line: 205,
            endLine: 225,
            selectionColumn: 9,
            steps: [
              { kind: "call", line: 217, call: { target: "self.order_service.create_order", line: 217, column: 28, status: "unresolved" } },
            ],
          },
        ],
        internal: { components: [], edges: [] },
      },
    ],
    workspaceEdges: [],
    hierarchy: {
      definitions: [
        {
          id: "method:orderController.ts:OrderController.handleOrderSubmit@L158",
          parentId: "cls:OrderController",
          file: "frontend/src/ts/components/orderController.ts",
          name: "handleOrderSubmit",
          qualname: "OrderController.handleOrderSubmit",
          line: 158,
          endLine: 185,
          selectionColumn: 17,
          steps: [
            { kind: "call", line: 162, column: 53, status: "unresolved", label: "this.store.getState", targetDefId: null },
            { kind: "call", line: 170, column: 28, status: "unresolved", label: "this.api.createOrder", targetDefId: null },
          ],
        },
        {
          id: "method:atlasApi.ts:AtlasApiClient.createOrder@L104",
          file: "frontend/src/ts/api/atlasApi.ts",
          name: "createOrder",
          qualname: "AtlasApiClient.createOrder",
          line: 104,
          endLine: 106,
          selectionColumn: 10,
          steps: [],
        },
        {
          id: "method:store.ts:AtlasStore.getState@L78",
          file: "frontend/src/ts/state/store.ts",
          name: "getState",
          qualname: "AtlasStore.getState",
          line: 78,
          endLine: 82,
          selectionColumn: 10,
          steps: [],
        },
        {
          id: "method:backend/services/order_service.py:OrderService.create_order",
          file: "backend/services/order_service.py",
          name: "create_order",
          qualname: "OrderService.create_order",
          line: 76,
          endLine: 110,
          selectionColumn: 9,
          steps: [],
        },
        {
          id: "fn:backend/api/routes.py:register_all_routes",
          file: "backend/api/routes.py",
          name: "register_all_routes",
          qualname: "register_all_routes",
          line: 17,
          endLine: 174,
          selectionColumn: 5,
          steps: [
            { kind: "call", line: 100, column: 78, status: "unresolved", label: "container.order_service.create_order", targetDefId: null },
          ],
        },
        {
          id: "method:backend/simulation/sim_manager.py:SimulationManager._simulate_incoming_order",
          file: "backend/simulation/sim_manager.py",
          name: "_simulate_incoming_order",
          qualname: "SimulationManager._simulate_incoming_order",
          line: 205,
          endLine: 225,
          selectionColumn: 9,
          steps: [
            { kind: "call", line: 217, column: 28, status: "unresolved", label: "self.order_service.create_order", targetDefId: null },
          ],
        },
      ],
    },
    summary: { workspaceEdgeCount: 0, unresolvedRefCount: 2 },
  };

    const { pathToFileURL } = require("node:url");
    const wsRoot = path.join(ROOT, ".tmp-mock-ws");
    const mkUri = (rel) => pathToFileURL(path.join(wsRoot, rel)).href;
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const fileLinesMap = {
      "frontend/src/ts/components/orderController.ts": Array.from({ length: 185 }, (_, idx) => {
        if (idx === 161) return `${" ".repeat(41)}this.store.getState();`;
        if (idx === 169) return `${" ".repeat(18)}this.api.createOrder(payload);`;
        return "";
      }),
      "frontend/src/ts/api/atlasApi.ts": Array.from({ length: 110 }, (_, idx) => idx === 103 ? "  public createOrder(payload: unknown) {" : ""),
      "frontend/src/ts/state/store.ts": Array.from({ length: 85 }, (_, idx) => idx === 77 ? "  public getState() {" : ""),
      "backend/services/order_service.py": Array.from({ length: 115 }, (_, idx) => idx === 75 ? "    def create_order(self, data):" : ""),
      "backend/api/routes.py": Array.from({ length: 110 }, (_, idx) => idx === 99 ? '    r.add("POST", "/api/orders", lambda p, qp, b:    container.order_service.create_order(b))' : ""),
      "backend/simulation/sim_manager.py": Array.from({ length: 225 }, (_, idx) => idx === 216 ? "        self.order_service.create_order(order)" : ""),
    };
    const readFileLines = (rel) => fileLinesMap[rel] || null;

    // Outgoing reconcile for handleOrderSubmit
    const outReq = {
      mode: "relationships",
      defId: "method:orderController.ts:OrderController.handleOrderSubmit@L158",
      fileId: "frontend/src/ts/components/orderController.ts",
      line: 158,
      column: 17,
    };
    const outRes = buildNativeReconcileOps({
      graph,
      request: outReq,
      contextData: {
        prepared: { items: [{ name: "handleOrderSubmit", uri: mkUri("frontend/src/ts/components/orderController.ts"), selectionRange: mkRange(157, 16, 157, 33) }] },
        outgoing: {
          items: [
            {
              item: { name: "createOrder", uri: mkUri("frontend/src/ts/api/atlasApi.ts"), selectionRange: mkRange(103, 9, 103, 20) },
              sites: [{ uri: mkUri("frontend/src/ts/components/orderController.ts"), range: mkRange(169, 27, 169, 38) }],
            },
            {
              item: { name: "getState", uri: mkUri("frontend/src/ts/state/store.ts"), selectionRange: mkRange(77, 9, 77, 17) },
              sites: [{ uri: mkUri("frontend/src/ts/components/orderController.ts"), range: mkRange(161, 52, 161, 60) }],
            },
          ],
        },
        incoming: { items: [] },
      },
      workspaceRoot: wsRoot,
      scanGeneration: 1,
      readFileLines,
    });
    assert.equal(outRes.ops.length, 2);
    applyNativeReconcileOps(graph, outRes.ops);
    invalidateCallerIndex(graph);

    const ocFile = graph.files[0];
    assert.deepEqual(
      ocFile.unknownCalls.map((u) => u.id),
      ["uk:other"],
      "handleOrderSubmit unknowns cleared cleanly even when ownerId is parent class, without touching sibling method"
    );
    assert.equal(ocFile.callables[0].limits.unresolvedCount, 0);

    const ocPres = presentCallable(ocFile.callables[0], ocFile, graph, { level: "developer" });
    assert.ok(ocPres.collaboratorsSummary.some((s) => /VS Code reconciled/.test(s)));
    assert.equal(ocPres.collaboratorsSummary.some((s) => /^Unresolved\/Dynamic:/.test(s)), false);
    assert.equal(ocPres.callSites.every((cs) => cs.status === "resolved"), true);
    const ocExpertPres = presentCallable(ocFile.callables[0], ocFile, graph, { level: "expert" });
    assert.match(ocExpertPres.limitsSummary, /^unresolved=0, dynamic=0/);

    const createOrderCallers = findCallersOfCallable(
      graph,
      graph.files[1].callables[0].id,
      graph.files[1].id,
      graph.files[1].callables[0].qualname
    );
    assert.equal(createOrderCallers.length, 1);
    assert.equal(createOrderCallers[0].line, 170);

    // Incoming reconcile for OrderService.create_order (with (lambda) at 100 and _simulate_incoming_order at 217 + repeated ranges)
    const inReq = {
      mode: "relationships",
      defId: "method:backend/services/order_service.py:OrderService.create_order",
      fileId: "backend/services/order_service.py",
      line: 76,
      column: 9,
    };
    const inRes = buildNativeReconcileOps({
      graph,
      request: inReq,
      contextData: {
        prepared: { items: [{ name: "create_order", uri: mkUri("backend/services/order_service.py"), selectionRange: mkRange(75, 8, 75, 20) }] },
        outgoing: { items: [] },
        incoming: {
          items: [
            {
              item: { name: "(lambda)", uri: mkUri("backend/api/routes.py"), selectionRange: mkRange(99, 34, 99, 40) },
              sites: [
                { uri: mkUri("backend/api/routes.py"), range: mkRange(99, 77, 99, 89) },
                { uri: mkUri("backend/api/routes.py"), range: mkRange(99, 77, 99, 89) },
              ],
            },
            {
              item: { name: "_simulate_incoming_order", uri: mkUri("backend/simulation/sim_manager.py"), selectionRange: mkRange(204, 8, 204, 32) },
              sites: [
                { uri: mkUri("backend/simulation/sim_manager.py"), range: mkRange(216, 27, 216, 39) },
                { uri: mkUri("backend/simulation/sim_manager.py"), range: mkRange(216, 27, 216, 39) },
              ],
            },
          ],
        },
      },
      workspaceRoot: wsRoot,
      scanGeneration: 2,
      readFileLines,
    });
    assert.equal(inRes.ops.length, 2, "dedups identical [100,100] and [217,217] ranges while keeping both callers");
    applyNativeReconcileOps(graph, inRes.ops);
    invalidateCallerIndex(graph);

    const osFile = graph.files.find((f) => f.id === "backend/services/order_service.py");
    const osCallers = findCallersOfCallable(graph, osFile.callables[0].id, osFile.id, osFile.callables[0].qualname);
    assert.equal(osCallers.length, 2);
    assert.deepEqual(
      osCallers.map((c) => c.line).sort((a, b) => a - b),
      [100, 217]
    );

    // Wrong prepared owner rejects reconciliation
    const wrongOwnerRes = buildNativeReconcileOps({
      graph,
      request: {
        mode: "relationships",
        defId: "method:atlasApi.ts:AtlasApiClient.createOrder@L104",
        fileId: "frontend/src/ts/api/atlasApi.ts",
        line: 104,
        column: 10,
      },
      contextData: {
        prepared: { items: [{ name: "unrelatedFn", uri: mkUri("other.ts"), selectionRange: mkRange(0, 0, 0, 5) }] },
        outgoing: {
          items: [{
            item: { name: "getState", uri: mkUri("frontend/src/ts/state/store.ts"), selectionRange: mkRange(77, 9, 77, 17) },
            sites: [{ uri: mkUri("frontend/src/ts/api/atlasApi.ts"), range: mkRange(104, 10, 104, 18) }],
          }],
        },
        incoming: { items: [] },
      },
      workspaceRoot: wsRoot,
      scanGeneration: 3,
      readFileLines,
    });
    assert.equal(wrongOwnerRes.ops.length, 0);

    // Ambiguous / external / non-call guards + scanGeneration provenance
    assert.equal(outRes.scanGeneration, 1);
    const externalAndAmbiguousRes = buildNativeReconcileOps({
      graph,
      request: {
        mode: "relationships",
        defId: "method:atlasApi.ts:AtlasApiClient.createOrder@L104",
        fileId: "frontend/src/ts/api/atlasApi.ts",
        line: 104,
        column: 10,
      },
      contextData: {
        prepared: { items: [{ name: "createOrder", uri: mkUri("frontend/src/ts/api/atlasApi.ts"), selectionRange: mkRange(103, 9, 103, 20) }] },
        outgoing: {
          items: [
            {
              // External file outside workspaceRoot
              item: { name: "fetch", uri: pathToFileURL(path.join(ROOT, "..", "external-lib", "dom.d.ts")).href, selectionRange: mkRange(1, 0, 1, 5) },
              sites: [{ uri: mkUri("frontend/src/ts/api/atlasApi.ts"), range: mkRange(104, 10, 104, 15) }],
            },
          ],
        },
        incoming: { items: [] },
      },
      workspaceRoot: wsRoot,
      scanGeneration: 4,
      readFileLines: (rel) =>
        rel === "frontend/src/ts/api/atlasApi.ts"
          ? Array.from({ length: 110 }, (_, idx) => (idx === 103 ? "  public createOrder(payload: unknown) {" : idx === 104 ? "    // non-call comment reference: getState" : ""))
          : readFileLines(rel),
    });
    assert.equal(externalAndAmbiguousRes.ops.length, 0, "external & non-call evidence produce zero workspace ops");
    assert.equal(externalAndAmbiguousRes.scanGeneration, 4);

    // Ambiguous candidate (two defs at identical selection or dynamic dispatch ambiguity flag) rejects cleanly
    const ambGraph = {
      files: [
        {
          id: "frontend/src/ts/state/store.ts",
          language: "typescript",
          callables: [{
            id: "method:store.ts:AtlasStore.getState@L78",
            kind: "method",
            name: "getState",
            line: 78,
            endLine: 82,
            selectionColumn: 10,
            steps: [{ kind: "call", line: 79, call: { target: "helper", line: 79, column: 5, status: "ambiguous", ambiguous: true } }],
          }],
        },
      ],
      hierarchy: {
        definitions: [{
          id: "method:store.ts:AtlasStore.getState@L78",
          file: "frontend/src/ts/state/store.ts",
          name: "getState",
          line: 78,
          endLine: 82,
          selectionColumn: 10,
          steps: [{ kind: "call", line: 79, column: 5, status: "ambiguous", ambiguous: true }],
        }],
      },
    };
    const ambRes = buildNativeReconcileOps({
      graph: ambGraph,
      request: {
        mode: "relationships",
        defId: "method:store.ts:AtlasStore.getState@L78",
        fileId: "frontend/src/ts/state/store.ts",
        line: 78,
        column: 10,
      },
      contextData: {
        prepared: { items: [{ name: "getState", uri: mkUri("frontend/src/ts/state/store.ts"), selectionRange: mkRange(77, 9, 77, 17) }] },
        outgoing: {
          items: [{
            item: { name: "createOrder", uri: mkUri("frontend/src/ts/api/atlasApi.ts"), selectionRange: mkRange(103, 9, 103, 20) },
            sites: [{ uri: mkUri("frontend/src/ts/state/store.ts"), range: mkRange(78, 4, 78, 10) }],
          }],
        },
        incoming: { items: [] },
      },
      workspaceRoot: wsRoot,
      scanGeneration: 5,
      readFileLines: (rel) => (rel === "frontend/src/ts/state/store.ts" ? Array.from({ length: 85 }, (_, i) => (i === 77 ? "  public getState() {" : i === 78 ? "    helper();" : "")) : readFileLines(rel)),
    });
    assert.equal(ambRes.ops.length, 0, "ambiguous/dynamic step must not be overwritten by native reconcile");
});

test("Mechanisms A-E: static mounts, tsconfig rootDir/outDir + missing build, literal DOM events, TS->Python & Python->Java HTTP with strict scheme/host/port/method and negatives", async () => {
  const dir = makeTempDir("cl-v19-links-ae-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          rootDir: "client/src",
          outDir: "client/dist",
        },
      }),
      "config/app.json": JSON.stringify({
        py_svc: { scheme: "http", host: "127.0.0.1", port: 9101 },
        java_svc: { listen_host: "127.0.0.1", listen_port: 9202 },
      }),
      "client/pages/app.html": [
        "<!doctype html><html><head>",
        '<link rel="stylesheet" href="/css/theme.css">',
        "</head><body>",
        '<button id="btn-submit" class="primary">Submit</button>',
        '<script type="module" src="/dist/appMain.js"></script>',
        "</body></html>",
      ].join("\n"),
      "client/pages/decoy.html": [
        "<!doctype html><html><body>",
        '<button id="btn-submit" class="primary">Decoy</button>',
        "</body></html>",
      ].join("\n"),
      "client/css/theme.css": ".primary { color: #22c55e; }\n",
      "client/dist/placeholder.js": "export const ok = true;\n",
      "client/src/domUtils.ts": "export function selectNode(sel: string, parent: Document = document) { return parent.querySelector(sel); }\n",
      "client/src/net/httpWrap.ts": [
        "export class NetClient {",
        '  constructor(private readonly baseUrl: string = "") {}',
        "  private build(path: string) { return `${this.baseUrl}${path}`; }",
        "  public async send<T>(method: string, path: string): Promise<T> {",
        "    const r = await fetch(this.build(path), { method });",
        "    return r.json();",
        "  }",
        "  public postJson<T>(path: string): Promise<T> { return this.send<T>('POST', path); }",
        "}",
      ].join("\n"),
      "client/src/appMain.ts": [
        'import { selectNode } from "./domUtils.js";',
        'import { NetClient } from "./net/httpWrap.js";',
        "const client = new NetClient();",
        'selectNode<HTMLButtonElement>("#btn-submit")?.addEventListener("click", () => {});',
        'const dynSel = "#row-" + Date.now();',
        'selectNode(dynSel)?.addEventListener("click", () => {});',
        'const api = new class Api {',
        "  private readonly net: NetClient;",
        "  constructor() { this.net = new NetClient(); }",
        '  submit(id: string) { return this.net.postJson(`/v1/items/${id}/run`); }',
        "}();",
        "class RenamedApi {",
        "  private readonly net: NetClient;",
        "  constructor() { this.net = new NetClient(); }",
        '  submitItem(id: string) { return this.net.postJson(`/v1/items/${id}/run`); }',
        "}",
        "void RenamedApi;",
        "void client;",
        "void api;",
      ].join("\n"),
      "server/paths.py": [
        "from pathlib import Path",
        "ROOT_DIR = Path(__file__).resolve().parents[1]",
        'APP_CFG = ROOT_DIR / "config" / "app.json"',
      ].join("\n"),
      "server/cfg.py": [
        "import json",
        "from dataclasses import dataclass",
        "from server.paths import APP_CFG",
        "@dataclass",
        "class PySrvCfg:",
        '    scheme: str = "http"',
        '    host: str = "127.0.0.1"',
        "    port: int = 8000",
        "@dataclass",
        "class JavaRulesCfg:",
        '    scheme: str = "http"',
        '    host: str = "127.0.0.1"',
        "    port: int = 8081",
        "    def url_base(self) -> str:",
        '        return f"{self.scheme}://{self.host}:{self.port}"',
        "@dataclass",
        "class WrongSchemeCfg:",
        '    scheme: str = "https"',
        '    host: str = "127.0.0.1"',
        "    port: int = 9202",
        "    def url_base(self) -> str:",
        '        return f"{self.scheme}://{self.host}:{self.port}"',
        "@dataclass",
        "class WrongHostCfg:",
        '    scheme: str = "http"',
        '    host: str = "decoy.local"',
        "    port: int = 9202",
        "    def url_base(self) -> str:",
        '        return f"{self.scheme}://{self.host}:{self.port}"',
        "@dataclass",
        "class WrongPortCfg:",
        '    scheme: str = "http"',
        '    host: str = "127.0.0.1"',
        "    port: int = 8081",
        "    def url_base(self) -> str:",
        '        return f"{self.scheme}://{self.host}:{self.port}"',
        "@dataclass",
        "class AllCfg:",
        "    py: PySrvCfg",
        "    java: JavaRulesCfg",
        "def load_all() -> AllCfg:",
        '    raw = json.loads(APP_CFG.read_text(encoding="utf-8")) if APP_CFG.exists() else {}',
        '    p = raw.get("py_svc", {})',
        '    j = raw.get("java_svc", {})',
        "    return AllCfg(",
        '        py=PySrvCfg(scheme=p.get("scheme", "http"), host=p.get("host", "127.0.0.1"), port=int(p.get("port", 8000))),',
        '        java=JavaRulesCfg(scheme=j.get("scheme", "http"), host=j.get("listen_host", "127.0.0.1"), port=int(j.get("listen_port", 8081))),',
        "    )",
      ].join("\n"),
      "server/http_srv.py": [
        "from http.server import BaseHTTPRequestHandler",
        "from server.paths import ROOT_DIR",
        "def make_handler(router):",
        '    client_root = ROOT_DIR / "client"',
        "    class H(BaseHTTPRequestHandler):",
        "        def serve(self, path: str):",
        '            rel = path.lstrip("/")',
        '            if not rel: target = client_root / "pages" / "app.html"',
        '            elif rel.endswith(".html") and (client_root / "pages" / rel).exists(): target = client_root / "pages" / rel',
        "            else: target = client_root / rel",
        "            if target.is_file(): target.read_bytes()",
      ].join("\n"),
      "server/routes.py": [
        "class CustomRouter:",
        "    def __init__(self): self.items = []",
        "    def add(self, m, p, fn): self.items.append((m, p, fn))",
        "def reg_routes():",
        "    r = CustomRouter()",
        '    r.add("POST", "/v1/items/{item_id}/run", lambda: None)',
        '    r.add("GET", "/rules/check", lambda: None)',
        "    return r",
      ].join("\n"),
      "server/main.py": [
        "from http.server import ThreadingHTTPServer",
        "from server.cfg import load_all",
        "from server.http_srv import make_handler",
        "from server.routes import reg_routes",
        "def boot():",
        "    c = load_all()",
        "    r = reg_routes()",
        "    h = make_handler(r)",
        "    ThreadingHTTPServer((c.py.host, c.py.port), h)",
      ].join("\n"),
      "server/jclient.py": [
        "import urllib.request",
        "from server.cfg import JavaRulesCfg, WrongSchemeCfg, WrongHostCfg, WrongPortCfg",
        "class JClient:",
        "    def __init__(self, s: JavaRulesCfg): self.s = s",
        "    def _call(self, m: str, p: str):",
        '        u = f"{self.s.url_base()}{p}"',
        "        urllib.request.Request(u, method=m)",
        '    def check(self): return self._call("GET", "/rules/check")',
        '    def wrong_method(self): return self._call("POST", "/rules/check")',
        "class WrongSchemeClient:",
        "    def __init__(self, s: WrongSchemeCfg): self.s = s",
        "    def _call(self, m: str, p: str):",
        '        u = f"{self.s.url_base()}{p}"',
        "        urllib.request.Request(u, method=m)",
        '    def bad(self): return self._call("GET", "/rules/check")',
        "class WrongHostClient:",
        "    def __init__(self, s: WrongHostCfg): self.s = s",
        "    def _call(self, m: str, p: str):",
        '        u = f"{self.s.url_base()}{p}"',
        "        urllib.request.Request(u, method=m)",
        '    def bad_host(self): return self._call("GET", "/rules/check")',
        "class WrongPortClient:",
        "    def __init__(self, s: WrongPortCfg): self.s = s",
        "    def _call(self, m: str, p: str):",
        '        u = f"{self.s.url_base()}{p}"',
        "        urllib.request.Request(u, method=m)",
        '    def bad_port(self): return self._call("GET", "/rules/check")',
      ].join("\n"),
      "java_rules/MainApp.java": [
        "import com.sun.net.httpserver.HttpServer;",
        "import java.net.InetSocketAddress;",
        "import java.nio.file.Path;",
        "public class MainApp {",
        "  public static void main(String[] args) throws Exception {",
        '    Path decoyPath = Path.of("config/decoy.json");',
        '    Path cfgPath = args.length > 0 ? Path.of(args[0]) : Path.of("config/app.json");',
        "    JConfig settings = JConfig.readFromDisk(cfgPath);",
        "    HttpServer srv = HttpServer.create(new InetSocketAddress(settings.bindAddr(), settings.listenPort()), 0);",
        "    JRouter api = new JRouter();",
        "    api.bindHandlers(srv);",
        "  }",
        "}",
      ].join("\n"),
      "java_rules/JConfig.java": [
        "import java.nio.file.Path;",
        "import java.util.Map;",
        "public class JConfig {",
        "  private final int portNum;",
        "  private final String addr;",
        "  private final String unusedTag;",
        "  public JConfig(int portNum, String addr, String unusedTag) {",
        "    this.portNum = portNum;",
        "    this.addr = addr;",
        "    this.unusedTag = unusedTag;",
        "  }",
        "  public static JConfig baseDefaults() { return new JConfig(8081, \"127.0.0.2\", \"v1\"); }",
        "  @SuppressWarnings(\"unchecked\")",
        "  public static JConfig readFromDisk(Path p) {",
        "    Map<String, Object> docTree = parseJson(p);",
        '    Object decoy = docTree.get("decoy_svc");',
        '    Object rawBlk = docTree.get("java_svc");',
        "    if (!(rawBlk instanceof Map<?, ?> sec)) return baseDefaults();",
        "    Map<String, Object> fields = (Map<String, Object>) sec;",
        "    return new JConfig(",
        '      asInt(fields.get("listen_port"), 8081),',
        '      asStr(fields.get("listen_host"), "127.0.0.2"),',
        '      "tag"',
        "    );",
        "  }",
        "  private static Map<String, Object> parseJson(Path p) { return Map.of(); }",
        "  private static int asInt(Object o, int d) { return d; }",
        "  private static String asStr(Object o, String d) { return d; }",
        "  public String bindAddr() { return this.addr; }",
        "  public int listenPort() { return this.portNum; }",
        "}",
      ].join("\n"),
      "java_rules/JRouter.java": [
        "import com.sun.net.httpserver.HttpExchange;",
        "import com.sun.net.httpserver.HttpServer;",
        "public class JRouter {",
        "  public void bindHandlers(HttpServer server) {",
        '    server.createContext("/rules/check", this::onCheck);',
        "  }",
        "  private void onCheck(HttpExchange ex) {",
        '    if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) return;',
        "    sendJson(ex, 200);",
        "  }",
        "  private void sendJson(HttpExchange ex, int s) {}",
        "}",
      ].join("\n"),
    });

    const g = await analyzeWorkspace(dir);
    const edge = (kind, src, dst) =>
      (g.workspaceEdges || []).find((e) => e.kind === kind && e.source === src && e.target === dst);

    // A: Python mount + resource + CSS stylesheet
    assert.ok(edge("resource", "server/http_srv.py", "client/pages/app.html"));
    assert.ok(edge("stylesheet", "client/pages/app.html", "client/css/theme.css"));

    // B: tsconfig rootDir/outDir script recovery with buildMissing: true
    const scriptEdge = edge("script_ref", "client/pages/app.html", "client/src/appMain.ts");
    assert.ok(scriptEdge, "tsconfig outDir -> rootDir links app.html to appMain.ts");
    assert.equal(scriptEdge.buildMissing, true);

    // Present build output in ignored dist dir flips buildMissing -> false; also verify raw executeLinkProvider guess does NOT overwrite served-mount stylesheet
    writeFiles(dir, { "client/dist/appMain.js": "export {};\n" });
    const appHtmlLine2 = '<link rel="stylesheet" href="/css/theme.css">';
    const cssColStart = appHtmlLine2.indexOf("/css/theme.css");
    const mockHtmlProviderVscode = {
      workspace: {
        workspaceFolders: [{ uri: { scheme: "file", fsPath: dir }, name: "ws", index: 0 }],
        isTrusted: true,
      },
      commands: {
        async executeCommand(cmd, uri) {
          const pStr = uri?.fsPath ? path.relative(dir, uri.fsPath).replace(/\\/g, "/") : "";
          if (cmd === "vscode.executeLinkProvider" && pStr === "client/pages/app.html") {
            return [{
              range: {
                start: { line: 1, character: cssColStart },
                end: { line: 1, character: cssColStart + "/css/theme.css".length },
              },
              target: { scheme: "file", fsPath: path.join(dir, "css/theme.css") },
            }];
          }
          return [];
        },
      },
    };
    const gBuilt = await analyzeWorkspace(dir, {
      vscode: mockHtmlProviderVscode,
      enforceProviderReadiness: false,
      providerWaitMs: 0,
    });
    const builtScriptEdge = (gBuilt.workspaceEdges || []).find(
      (e) => e.kind === "script_ref" && e.source === "client/pages/app.html" && e.target === "client/src/appMain.ts"
    );
    assert.ok(builtScriptEdge);
    assert.equal(builtScriptEdge.buildMissing, false, "buildMissing clears when compiled file exists on disk");
    assert.ok(
      (gBuilt.workspaceEdges || []).find(
        (e) => e.kind === "stylesheet" && e.source === "client/pages/app.html" && e.target === "client/css/theme.css"
      ),
      "raw workspace-root DocumentLink guess must not clobber served-mount stylesheet resolution"
    );

    // C: Literal DOM event via renamed selectNode helper, no fake call edge, no match on unreachable decoy.html
    const domEdge = edge("dom_event", "client/src/appMain.ts", "client/pages/app.html");
    assert.ok(domEdge, "dom_event links appMain.ts -> app.html");
    assert.deepEqual(domEdge.symbols, ["#btn-submit [click]"]);
    assert.equal(edge("dom_event", "client/src/appMain.ts", "client/pages/decoy.html"), undefined, "unreachable decoy.html rejected");
    assert.equal(edge("call", "client/src/appMain.ts", "client/pages/app.html"), undefined, "no fake call edge for addEventListener");

    // D: Parameterized TS wrapper -> Python custom router
    const tsPyHttp = edge("http_endpoint", "client/src/appMain.ts", "server/routes.py");
    assert.ok(tsPyHttp, "TS HTTP wrapper links to custom Python Router.add with parameterized segment");
    assert.ok(tsPyHttp.symbols.some((s) => s.includes("/v1/items/")));

    // E: Python config-composed HTTP -> Java createContext matching overridden port 9202 + scheme http + method GET (rejecting wrong method POST & wrong scheme https & python port 9101)
    const pyJavaHttp = edge("http_endpoint", "server/jclient.py", "java_rules/JRouter.java");
    assert.ok(pyJavaHttp, "Python config-composed client links to Java createContext on port 9202");
    assert.deepEqual(pyJavaHttp.symbols, ["GET /rules/check"]);
    assert.equal(edge("http_endpoint", "server/jclient.py", "server/routes.py"), undefined, "must NOT match Python /rules/check on port 9101 by path alone");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Mechanism F: Python optional import + nested helper alias chain + cycle guard -> pybind11 direct vs inline lambda uncertainty", () => {
  const dir = makeTempDir("cl-v19-pybind-");
  try {
    writeFiles(dir, {
      "py_mod.py": [
        "try:",
        "    import native_mod",
        "except ImportError:",
        "    native_mod = None",
        "",
        "def _get_inner():",
        "    return native_mod",
        "def _get_outer():",
        "    m = _get_inner()",
        "    return m",
        "",
        "def _cyc_a(): return _cyc_b()",
        "def _cyc_b(): return _cyc_a()",
        "",
        "def use_all(flag: bool):",
        "    mod = _get_outer()",
        "    alias = mod",
        "    alias.direct_fn(1)",
        "    alias.lambda_fn(2)",
        "    c = _cyc_a()",
        "    c.direct_fn(3)",
        "    if flag:",
        "        alias = object()",
        "    alias.direct_fn(4)",
      ].join("\n"),
      "bindings.cpp": [
        "#include <pybind11/pybind11.h>",
        "namespace py = pybind11;",
        "int compute_fast(int x) { return x + 1; }",
        "PYBIND11_MODULE(native_mod, m) {",
        '    m.def("direct_fn", &compute_fast);',
        '    m.def("lambda_fn", [](int y) { auto f = PolicyFactory::create(); return f->eval(y); });',
        "}",
      ].join("\n"),
    });

    const gPy = runPy(dir, "full");
    const cppDefs = [
      { id: "cpp:bindings.cpp:compute_fast@L3", file: "bindings.cpp", name: "compute_fast", qualname: "compute_fast", qualBase: "compute_fast", line: 3, isDeclaration: false, kind: "function" },
    ];
    const bindings = extractCppPythonBindings(dir, ["bindings.cpp"], cppDefs);
    const mod = bindings.get("native_mod");
    assert.ok(mod);
    assert.equal(mod.symbols.get("direct_fn")?.bindingKind, "direct_fn_ptr");
    assert.equal(mod.lambdas.get("lambda_fn")?.bindingKind, "pybind11_lambda");
    assert.equal(mod.lambdas.get("lambda_fn")?.hasRuntimeDispatch, true);

    const pyFile = gPy.files[0];
    const matchedDirect = pyFile.unknownCalls.find((u) => u.line === 18);
    const matchedLambda = pyFile.unknownCalls.find((u) => u.line === 19);
    const cycleCall = pyFile.unknownCalls.find((u) => u.line === 21);
    const branchReassignedCall = pyFile.unknownCalls.find((u) => u.line === 24);
    assert.ok(matchedDirect?.bindingId, "nested helper + local alias carries native_mod bindingId");
    assert.ok(matchedLambda?.bindingId);
    assert.equal(cycleCall?.bindingId, undefined, "mutual recursion cycle does not bind module");
    assert.equal(branchReassignedCall?.bindingId, undefined, "conditional reassignment invalidates binding alias");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Atlas workspace copy integration & blocker checks match recorded v1.9 source/probe facts", { skip: !fs.existsSync(ATLAS_DIR) }, async () => {
  const g = await analyzeWorkspace(ATLAS_DIR);
  assert.equal(g.summary.fileCount, 137);
  assert.equal(g.summary.parseErrors, 0);

  // Blocker 1A on OrderService.create_order (line 76, selectionColumn 9)
  const osFile = g.files.find((f) => f.id === "backend/services/order_service.py");
  const createOrder = osFile.callables.find((c) => c.qualname === "OrderService.create_order");
  assert.equal(createOrder.line, 76);
  assert.equal(createOrder.selectionColumn, 9);

  // Probe replay if recorded status.json is available
  if (fs.existsSync(ATLAS_STATUS)) {
    const status = JSON.parse(fs.readFileSync(ATLAS_STATUS, "utf8"));
    const orderProbe = status.probe.find((p) => p.f === "order_service.py" && p.l === 76);
    assert.equal(orderProbe.col + 1, createOrder.selectionColumn);
    assert.ok(orderProbe.incoming8.length >= 2);
  }

  // Mechanisms A-F on Atlas copy
  const edgeSet = new Set((g.workspaceEdges || []).map((e) => `${e.kind}:${e.source}->${e.target}`));
  assert.ok(edgeSet.has("resource:backend/api/router.py->frontend/pages/index.html"));
  assert.ok(edgeSet.has("stylesheet:frontend/pages/index.html->frontend/styles/main.css"));

  const scriptEdge = (g.workspaceEdges || []).find(
    (e) => e.kind === "script_ref" && e.source === "frontend/pages/index.html" && e.target === "frontend/src/ts/main.ts"
  );
  assert.ok(scriptEdge);
  assert.equal(scriptEdge.buildMissing, true);

  assert.ok(edgeSet.has("dom_event:frontend/src/ts/components/orderController.ts->frontend/pages/index.html"));
  assert.ok(edgeSet.has("http_endpoint:frontend/src/ts/api/atlasApi.ts->backend/api/routes.py"));
  assert.ok(edgeSet.has("sse_stream:frontend/src/ts/api/atlasApi.ts->backend/api/router.py"));
  assert.ok(
    edgeSet.has("http_endpoint:backend/integrations/java_client.py->java_service/src/main/java/com/atlas/rules/api/HttpRouter.java")
  );
  // Without C++ provider active: cpp_bridge.py carries bindingId (atlas_engine) via _require_engine + eng aliases and links import -> bindings.cpp
  assert.ok(edgeSet.has("import:backend/integrations/cpp_bridge.py->cpp_engine/src/bindings.cpp"));
  const cppBridgeFile = g.files.find((f) => f.id === "backend/integrations/cpp_bridge.py");
  assert.ok(
    (cppBridgeFile.unknownCalls || []).every((u) => u.bindingId && u.bindingId.includes("atlas_engine")),
    "all eng.<sym> calls in cpp_bridge.py retain provenance to atlas_engine binding via _require_engine"
  );
  // Distinguish inline lambda bindings from direct named C++ calls in bindings.cpp extractor
  const atlasBindings = extractCppPythonBindings(ATLAS_DIR, ["cpp_engine/src/bindings.cpp"], [
    { id: "cpp:distance.cpp:road_distance_km", file: "cpp_engine/src/distance.cpp", name: "road_distance_km", qualname: "atlas::DistanceCalculator::road_distance_km", qualBase: "atlas::DistanceCalculator::road_distance_km", line: 27, isDeclaration: false, kind: "method" },
  ]);
  const atlasMod = atlasBindings.get("atlas_engine");
  assert.ok(atlasMod);
  assert.equal(atlasMod.symbols.get("road_distance_km")?.bindingKind, "direct_fn_ptr");
  assert.equal(atlasMod.lambdas.get("optimize_route")?.bindingKind, "pybind11_lambda");
  assert.equal(atlasMod.lambdas.get("optimize_route")?.hasRuntimeDispatch, true);
  assert.equal(atlasMod.lambdas.get("pack_warehouse_bins")?.bindingKind, "pybind11_lambda");
  assert.equal(atlasMod.lambdas.get("pack_warehouse_bins")?.hasRuntimeDispatch, true);
});

test("Java config resolution fails closed on missing/invalid config, omitted host default, path decoy, and mismatched host", async () => {
  const buildScenario = async (cfgFiles, javaCfgCode, mainCode) => {
    const dir = makeTempDir("cl-v19-neg-");
    try {
      writeFiles(dir, {
        ...cfgFiles,
        "server/cfg.py": [
          "import json",
          "from dataclasses import dataclass",
          "from pathlib import Path",
          'CFG_FILE = Path(__file__).resolve().parents[1] / "config" / "app.json"',
          "@dataclass",
          "class SvcEndpoint:",
          '    scheme: str = "http"',
          '    host: str = "127.0.0.1"',
          "    port: int = 9202",
          '    def url_base(self) -> str: return f"{self.scheme}://{self.host}:{self.port}"',
          "@dataclass",
          "class Bundle:",
          "    ep: SvcEndpoint",
          "def load_bundle() -> Bundle:",
          "    raw = json.loads(CFG_FILE.read_text(encoding='utf-8')) if CFG_FILE.exists() else {}",
          "    sec = raw.get('java_svc', {})",
          "    return Bundle(ep=SvcEndpoint(host=sec.get('host', '127.0.0.1'), port=int(sec.get('port', 9202))))",
        ].join("\n"),
        "server/client.py": [
          "import urllib.request",
          "from server.cfg import SvcEndpoint",
          "class Client:",
          "    def __init__(self, s: SvcEndpoint): self.s = s",
          '    def check(self): urllib.request.Request(f"{self.s.url_base()}/rules/check", method="GET")',
        ].join("\n"),
        "java_svc/App.java": mainCode,
        "java_svc/Settings.java": javaCfgCode,
        "java_svc/Router.java": [
          "import com.sun.net.httpserver.HttpServer;",
          "public class Router {",
          "  public void wire(HttpServer s) { s.createContext(\"/rules/check\", this::onCheck); }",
          "  private void onCheck(Object ex) {}",
          "}",
        ].join("\n"),
      });
      const g = await analyzeWorkspace(dir);
      return (g.workspaceEdges || []).filter(
        (e) => e.kind === "http_endpoint" && e.source === "server/client.py" && e.target === "java_svc/Router.java"
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const baseApp = (pathExpr) => [
    "import com.sun.net.httpserver.HttpServer;",
    "import java.net.InetSocketAddress;",
    "import java.nio.file.Path;",
    "public class App {",
    "  public static void main(String[] args) throws Exception {",
    `    Path wrong = Path.of("config/app.json");`,
    `    Path chosen = ${pathExpr};`,
    "    Settings s = Settings.fromFile(chosen);",
    "    HttpServer srv = HttpServer.create(new InetSocketAddress(s.addr(), s.portVal()), 0);",
    "    Router r = new Router();",
    "    r.wire(srv);",
    "  }",
    "}",
  ].join("\n");

  const baseCfg = (hostDefaultArg) => [
    "import java.nio.file.Path;",
    "import java.util.Map;",
    "public class Settings {",
    "  private final String host; private final int port;",
    "  public Settings(String host, int port) { this.host = host; this.port = port; }",
    "  public static Settings fromFile(Path p) {",
    "    Map<String, Object> doc = readDoc(p);",
    '    Object blk = doc.get("java_svc");',
    "    Map<?, ?> m = (Map<?, ?>) blk;",
    `    return new Settings(asStr(m.get("host")${hostDefaultArg ? `, "${hostDefaultArg}"` : ""}), asInt(m.get("port"), 9202));`,
    "  }",
    "  private static Map<String, Object> readDoc(Path p) { return Map.of(); }",
    "  private static String asStr(Object... v) { return null; }",
    "  private static int asInt(Object o, int d) { return d; }",
    "  public String addr() { return this.host; }",
    "  public int portVal() { return this.port; }",
    "}",
  ].join("\n");

  // 1. Missing config referenced by chosen even though decoy `wrong` points to existing config/app.json
  const missingHits = await buildScenario(
    { "config/app.json": JSON.stringify({ java_svc: { host: "127.0.0.1", port: 9202 } }) },
    baseCfg("127.0.0.1"),
    baseApp('Path.of("config/missing.json")')
  );
  assert.equal(missingHits.length, 0, "missing config file on active Path var must not link via decoy wrong Path.of");

  // 2. Corrupt JSON config file must fail closed
  const invalidJsonHits = await buildScenario(
    { "config/app.json": "{ not valid json" },
    baseCfg("127.0.0.1"),
    baseApp('Path.of("config/app.json")')
  );
  assert.equal(invalidJsonHits.length, 0, "invalid JSON config must not link");

  // 3. Omitted host in JSON + no literal default host in Java must not fabricate 127.0.0.1
  const noHostHits = await buildScenario(
    { "config/app.json": JSON.stringify({ java_svc: { port: 9202 } }) },
    baseCfg(null),
    baseApp('Path.of("config/app.json")')
  );
  assert.equal(noHostHits.length, 0, "omitted host without explicit default must not fabricate 127.0.0.1");

  // 4. Mismatched Java host (10.0.0.50 vs Python 127.0.0.1 on same port 9202) must not link
  const mismatchHostHits = await buildScenario(
    {
      "config/app.json": JSON.stringify({ java_svc: { host: "127.0.0.1", port: 9202 } }),
      "config/java_only.json": JSON.stringify({ java_svc: { host: "10.0.0.50", port: 9202 } }),
    },
    baseCfg(null),
    baseApp('Path.of("config/java_only.json")')
  );
  assert.equal(mismatchHostHits.length, 0, "mismatched Java bind host must not link across 127.0.0.1 request");
});
