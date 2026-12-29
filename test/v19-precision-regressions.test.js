const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { analyzeWorkspace } = require("../src/analyzerRunner");
const { loadTypeScriptCompiler } = require("../src/tsAstHelper");

const ROOT = path.resolve(__dirname, "..");
const PY_SCRIPT = path.join(ROOT, "analyzer", "analyze_python.py");

function compiler() {
  const installed = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code");
  const appRoots = [process.env.CL_TOUCHUP_TS_APP];
  if (installed && fs.existsSync(installed)) {
    appRoots.push(path.join(installed, "resources", "app"));
    for (const entry of fs.readdirSync(installed)) appRoots.push(path.join(installed, entry, "resources", "app"));
  }
  return loadTypeScriptCompiler() || appRoots.filter(Boolean).map((tsAppRoot) => loadTypeScriptCompiler({ tsAppRoot })).find(Boolean);
}

async function scan(files, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v19-prec-"));
  try {
    for (const [rel, data] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, "utf8");
    }
    return await analyzeWorkspace(dir, options);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runPy(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v19-py-prec-"));
  try {
    for (const [rel, data] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, "utf8");
    }
    const out = execFileSync("python", ["-I", PY_SCRIPT, dir, "--mode", "full"], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
    return JSON.parse(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const tsModule = compiler();

test("Defect 1 (Java createContext): ignores non-request equals literals, follows bounded depth-2 exchange/method helpers, never fabricates GET, preserves SSE and unrestricted handlers", async () => {
  const javaServer = [
    "import com.sun.net.httpserver.HttpExchange;",
    "import com.sun.net.httpserver.HttpServer;",
    "import java.net.InetSocketAddress;",
    "public class ServiceApp {",
    "  public void start() throws Exception {",
    '    HttpServer srv = HttpServer.create(new InetSocketAddress("127.0.0.1", 9401), 0);',
    '    srv.createContext("/hdr", this::handleHeaderCheck);',
    '    srv.createContext("/hook", this::handleHook);',
    '    srv.createContext("/verb", this::handleVerbPass);',
    '    srv.createContext("/health", this::handleHealth);',
    '    srv.createContext("/stream", this::handleStream);',
    '    srv.createContext("/reject-del", this::handleRejectDelete);',
    '    srv.createContext("/other-recv", this::handleOtherReceiver);',
    '    srv.createContext("/overload-hlp", this::handleOverloadedHelper);',
    '    srv.createContext("/reassigned", this::handleReassigned);',
    '    srv.createContext("/cycle", this::handleCycle);',
    '    srv.createContext("/mixed", this::handleMixedGuard);',
    '    srv.createContext("/cond-guard", this::handleConditionalGuard);',
    '    srv.createContext("/alias-put", this::handleAliasPut);',
    '    srv.createContext("/dup-handler", this::dupHandler);',
    "    srv.start();",
    "  }",
    "  private void handleHeaderCheck(HttpExchange ex) {",
    '    String header = ex.getRequestHeaders().getFirst("X-Action");',
    '    if ("DELETE".equalsIgnoreCase(header)) { sendJson(ex, 200); return; }',
    "    sendJson(ex, 200);",
    "  }",
    "  private void handleHook(HttpExchange ex) {",
    "    dispatchHook(ex);",
    "  }",
    "  private void dispatchHook(HttpExchange exchange) {",
    "    ensurePost(exchange);",
    "    sendJson(exchange, 200);",
    "  }",
    "  private void ensurePost(HttpExchange req) {",
    '    if (!"POST".equalsIgnoreCase(req.getRequestMethod())) {',
    "      sendJson(req, 405);",
    "      return;",
    "    }",
    "  }",
    "  private void handleVerbPass(HttpExchange ex) {",
    "    String m = ex.getRequestMethod();",
    "    routeByVerb(m);",
    "    sendJson(ex, 200);",
    "  }",
    "  private void routeByVerb(String verb) {",
    "    requirePostVerb(verb);",
    "  }",
    "  private void requirePostVerb(String action) {",
    '    if (!"POST".equalsIgnoreCase(action)) throw new IllegalArgumentException("nope");',
    "  }",
    "  private void handleHealth(HttpExchange ex) {",
    "    sendJson(ex, 200);",
    "  }",
    "  private void handleStream(HttpExchange ex) {",
    '    ex.getResponseHeaders().set("Content-Type", "text/event-stream");',
    "    sendJson(ex, 200);",
    "  }",
    "  private void handleRejectDelete(HttpExchange ex) {",
    '    if ("DELETE".equalsIgnoreCase(ex.getRequestMethod())) { sendJson(ex, 405); return; }',
    "    sendJson(ex, 200);",
    "  }",
    "  private void handleOtherReceiver(HttpExchange ex) {",
    '    OtherThing other = new OtherThing();',
    '    if (!"DELETE".equalsIgnoreCase(other.getRequestMethod())) { sendJson(ex, 405); return; }',
    "    sendJson(ex, 200);",
    "  }",
    "  private void handleOverloadedHelper(HttpExchange ex) {",
    "    checkOverload(ex);",
    "    sendJson(ex, 200);",
    "  }",
    "  private void checkOverload(HttpExchange ex) {",
    '    if (!"POST".equalsIgnoreCase(ex.getRequestMethod())) return;',
    "  }",
    "  private void checkOverload(String tag) {",
    '    if (!"DELETE".equalsIgnoreCase(tag)) return;',
    "  }",
    "  private void handleReassigned(HttpExchange ex) {",
    "    String method = ex.getRequestMethod();",
    '    method = "GET";',
    '    if (!"POST".equalsIgnoreCase(method)) return;',
    "    sendJson(ex, 200);",
    "  }",
    "  private void handleCycle(HttpExchange ex) {",
    "    cycA(ex);",
    "  }",
    "  private void cycA(HttpExchange ex) { cycB(ex); }",
    "  private void cycB(HttpExchange ex) { cycA(ex); }",
    "  private void handleMixedGuard(HttpExchange ex) {",
    '    String p = ex.getRequestURI().getPath();',
    '    if ("POST".equalsIgnoreCase(ex.getRequestMethod()) && p.endsWith("/ack")) { sendJson(ex, 200); return; }',
    "    sendJson(ex, 200);",
    "  }",
    "  private void handleConditionalGuard(HttpExchange ex) {",
    "    boolean flag = ex.getRequestHeaders().getFirst(\"X-Check\") != null;",
    "    if (flag) { ensurePost(ex); }",
    "    sendJson(ex, 200);",
    "  }",
    "  private void handleAliasPut(HttpExchange msg) {",
    "    String verb = msg.getRequestMethod();",
    '    if (!"PUT".equalsIgnoreCase(verb)) { sendJson(msg, 405); return; }',
    "    sendJson(msg, 200);",
    "  }",
    "  private void dupHandler(HttpExchange ex) { sendJson(ex, 200); }",
    "  private void dupHandler(String s) {}",
    "  private void sendJson(HttpExchange ex, int status) {}",
    "  static class OtherThing { String getRequestMethod() { return \"DELETE\"; } }",
    "}",
  ].join("\n");

  const pyClient = [
    "import urllib.request",
    "def probe():",
    '    urllib.request.Request("http://127.0.0.1:9401/hdr", method="DELETE")',
    '    urllib.request.Request("http://127.0.0.1:9401/hook", method="POST")',
    '    urllib.request.Request("http://127.0.0.1:9401/hook", method="GET")',
    '    urllib.request.Request("http://127.0.0.1:9401/verb", method="POST")',
    '    urllib.request.Request("http://127.0.0.1:9401/health", method="GET")',
    '    urllib.request.Request("http://127.0.0.1:9401/health", method="POST")',
    '    urllib.request.Request("http://127.0.0.1:9401/reject-del", method="DELETE")',
    '    urllib.request.Request("http://127.0.0.1:9401/alias-put", method="PUT")',
    '    urllib.request.Request("http://127.0.0.1:9401/alias-put", method="GET")',
  ].join("\n");

  const g = await scan({
    "ServiceApp.java": javaServer,
    "client.py": pyClient,
  });

  const javaFile = g.files.find((f) => f.id === "ServiceApp.java");
  const routes = javaFile.integrationRefs?.routes || [];
  const methodsFor = (p) => routes.filter((r) => r.path === p).map((r) => r.method);

  // Header literal check MUST NOT establish DELETE or manufacture GET (handler is unrestricted -> ANY)
  assert.deepEqual(methodsFor("/hdr"), ["ANY"], "/hdr checking header literal must never establish DELETE or fabricate GET");
  // Depth-2 helper carrying exchange MUST preserve POST and never manufacture GET
  assert.deepEqual(methodsFor("/hook"), ["POST"], "/hook depth-2 helper must preserve POST");
  // Depth-2 helper carrying getRequestMethod() String MUST preserve POST
  assert.deepEqual(methodsFor("/verb"), ["POST"], "/verb depth-2 method-string helper must preserve POST");
  // Provably method-unrestricted handler is marked ANY, not fabricated GET-only
  assert.deepEqual(methodsFor("/health"), ["ANY"], "/health must be marked ANY, not fabricated GET-only");
  // SSE preserved
  const sseRoute = routes.find((r) => r.path === "/stream");
  assert.ok(sseRoute && sseRoute.sse === true, "/stream must preserve SSE flag");
  // Negatives fail closed (other-recv never inspects ex.getRequestMethod(), so it is ANY, never DELETE)
  assert.deepEqual(methodsFor("/reject-del"), [], "negated rejection must not establish DELETE or fabricate GET");
  assert.deepEqual(methodsFor("/other-recv"), ["ANY"], "unrelated receiver must not establish DELETE or fabricate GET");
  assert.deepEqual(methodsFor("/overload-hlp"), [], "overloaded helper must fail closed");
  assert.deepEqual(methodsFor("/reassigned"), [], "reassigned method alias must fail closed");
  assert.deepEqual(methodsFor("/cycle"), [], "cyclic helper must fail closed");
  assert.deepEqual(methodsFor("/mixed"), [], "mixed/incomplete guard must fail closed");
  assert.deepEqual(methodsFor("/cond-guard"), [], "conditional guard must fail closed");
  assert.deepEqual(methodsFor("/dup-handler"), [], "overloaded handler must fail closed");
  // Renamed alias PUT
  assert.deepEqual(methodsFor("/alias-put"), ["PUT"], "renamed exchange/method alias must preserve PUT");

  // End-to-end client linkage checks
  const httpEdge = g.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.source === "client.py" && e.target === "ServiceApp.java");
  assert.ok(httpEdge, "expected client.py -> ServiceApp.java http_endpoint edge");
  assert.ok(httpEdge.symbols.includes("POST /hook"), "POST /hook must link");
  assert.ok(!httpEdge.symbols.includes("GET /hook"), "GET /hook must never link");
  assert.ok(httpEdge.symbols.includes("POST /verb"), "POST /verb must link");
  assert.ok(httpEdge.symbols.includes("GET /health"), "GET /health must link via unrestricted handler");
  assert.ok(httpEdge.symbols.includes("POST /health"), "POST /health must link via unrestricted handler");
  assert.ok(httpEdge.symbols.includes("PUT /alias-put"), "PUT /alias-put must link");
  assert.ok(!httpEdge.symbols.includes("GET /alias-put"), "GET /alias-put must not link");
  assert.equal(routes.find((r) => r.path === "/hdr")?.methodUnrestricted, true, "/hdr must be marked unrestricted, never DELETE-only");
  assert.ok(!httpEdge.symbols.includes("DELETE /reject-del"), "DELETE /reject-del must never link");
});

test("Defect 2 (Python stdlib HTTPServer wiring): follows handler arg provenance only; excludes banner, HTTPServer import, unused router, reassigned/conditional/shadowed decoys", async () => {
  const files = {
    "pkg/__init__.py": "",
    "pkg/banner.py": "def log_banner():\n    return 'ready'\n",
    "pkg/unrelated.py": [
      "class GhostRouter:",
      "    def add(self, m, p, fn): pass",
      "def build_unused_router():",
      "    r = GhostRouter()",
      '    r.add("POST", "/ghost", lambda: None)',
      "    return r",
    ].join("\n"),
    "pkg/real_routes.py": [
      "class LiveRouter:",
      "    def add(self, m, p, fn): pass",
      "def register_live_routes(dep):",
      "    r = LiveRouter()",
      '    r.add("POST", "/real", lambda: None)',
      "    return r",
    ].join("\n"),
    "pkg/handler_mod.py": [
      "from pathlib import Path",
      "from http.server import BaseHTTPRequestHandler",
      "WEB = Path(__file__).resolve().parents[1] / 'web'",
      "def make_live_handler(dep, router):",
      "    class H(BaseHTTPRequestHandler):",
      "        def serve(self):",
      "            return (WEB / 'index.html').read_bytes()",
      "    return H",
    ].join("\n"),
    "pkg/boot.py": [
      "from http.server import ThreadingHTTPServer as Srv",
      "from pkg.banner import log_banner",
      "from pkg.unrelated import build_unused_router",
      "from pkg.real_routes import register_live_routes as build_routes",
      "from pkg.handler_mod import make_live_handler as build_handler",
      "def start():",
      "    log_banner()",
      "    decoy = build_unused_router()",
      "    dep = object()",
      "    router = build_routes(dep)",
      "    handler_cls = build_handler(dep, router)",
      '    return Srv(("127.0.0.1", 9511), handler_cls)',
      "def reassigned_handler(dep):",
      "    router = build_routes(dep)",
      "    decoy = build_unused_router()",
      "    h = build_handler(dep, router)",
      "    h = build_handler(dep, decoy)",
      '    return Srv(("127.0.0.1", 9512), h)',
      "def conditional_handler(dep, flag):",
      "    router = build_routes(dep)",
      "    if flag:",
      "        h = build_handler(dep, router)",
      '    return Srv(("127.0.0.1", 9513), h)',
    ].join("\n"),
    "pkg/nested_routes.py": [
      "class NestedRouter:",
      "    def add(self, m, p, fn): pass",
      "def register_nested_routes(dep):",
      "    r = NestedRouter()",
      '    r.add("POST", "/nested", lambda: None)',
      "    return r",
    ].join("\n"),
    "pkg/nested_boot.py": [
      "from http.server import ThreadingHTTPServer as Srv",
      "from pkg.unrelated import build_unused_router",
      "from pkg.nested_routes import register_nested_routes as build_routes",
      "from pkg.handler_mod import make_live_handler as build_handler",
      "def nested_decoy(dep):",
      "    def inner():",
      "        return build_unused_router()",
      "    router = build_routes(dep)",
      "    h = build_handler(dep, router)",
      '    return Srv(("127.0.0.1", 9514), h)',
    ].join("\n"),
    "pkg/shadow_boot.py": [
      "from http.server import HTTPServer",
      "from pkg.unrelated import build_unused_router",
      "def start(build_unused_router):",
      "    h = build_unused_router()",
      '    return HTTPServer(("127.0.0.1", 9515), h)',
    ].join("\n"),
    "client.py": [
      "import urllib.request",
      "def go():",
      '    urllib.request.Request("http://127.0.0.1:9511/ghost", method="POST")',
      '    urllib.request.Request("http://127.0.0.1:9511/real", method="POST")',
    ].join("\n"),
  };

  const g = await scan(files);
  const bootFile = g.files.find((f) => f.id === "pkg/boot.py");
  const mountsAt = (appVar) => (bootFile.integrationRefs?.routerMounts || []).filter((rm) => rm.appVar === appVar).map((rm) => rm.importSymbol);

  assert.deepEqual(mountsAt("start").sort(), ["make_live_handler", "register_live_routes"]);
  assert.deepEqual(mountsAt("reassigned_handler"), [], "reassigned handler must fail closed");
  assert.deepEqual(mountsAt("conditional_handler"), [], "conditional handler assignment must fail closed");

  const nestedFile = g.files.find((f) => f.id === "pkg/nested_boot.py");
  assert.deepEqual(
    (nestedFile.integrationRefs?.routerMounts || []).map((rm) => rm.importSymbol).sort(),
    ["make_live_handler", "register_nested_routes"],
    "nested decoy must not pollute outer mount"
  );

  const shadowFile = g.files.find((f) => f.id === "pkg/shadow_boot.py");
  assert.deepEqual(shadowFile.integrationRefs?.routerMounts || [], [], "shadowed parameter must not mount imported factory");

  // End-to-end: ZERO false POST /ghost edge to unrelated.py, real POST /real works!
  assert.equal(
    g.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.target === "pkg/unrelated.py"),
    undefined,
    "must have zero false POST /ghost edges to pkg/unrelated.py"
  );
  const realEdge = g.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.source === "client.py" && e.target === "pkg/real_routes.py");
  assert.ok(realEdge, "real mounted sibling POST /real must still link");
  assert.ok(realEdge.symbols.includes("POST /real"));

  // Direct unit check on Python AST extractor for HTTPServer import itself & post-use assignment
  const pyG = runPy({
    "srv.py": [
      "from http.server import HTTPServer as RawSrv",
      "from unrelated import build_unused_router",
      "def late():",
      '    s = RawSrv(("127.0.0.1", 9516), h)',
      "    h = build_unused_router()",
      "    return s",
    ].join("\n"),
    "unrelated.py": "def build_unused_router(): pass\n",
  });
  assert.deepEqual(pyG.files.find((f) => f.id === "srv.py").integrationRefs.routerMounts, []);
});

test("Defect 2b (Python factory ownership): non-router dependency cannot hijack sibling POST /ghost; shared local var across factories cannot leak routes", async () => {
  // Scenario A: build_container() passed as dependency alongside unused POST /ghost factory in same module
  const gA = await scan({
    "pkg/__init__.py": "",
    "pkg/deps.py": [
      "class Container: pass",
      "class GhostRouter:",
      "    def add(self, m, p, fn): pass",
      "def build_container(cfg):",
      "    return Container()",
      "def build_unused_router():",
      "    r = GhostRouter()",
      '    r.add("POST", "/ghost", lambda: None)',
      "    return r",
    ].join("\n"),
    "pkg/live.py": [
      "class LiveRouter:",
      "    def add(self, m, p, fn): pass",
      "def register_live(c):",
      "    r = LiveRouter()",
      '    r.add("POST", "/real", lambda: None)',
      "    decoy = GhostRouter()",
      '    decoy.add("POST", "/unreturned", lambda: None)',
      "    return r",
    ].join("\n"),
    "pkg/h.py": [
      "from pathlib import Path",
      "from http.server import BaseHTTPRequestHandler",
      'WEB = Path(__file__).resolve().parents[1] / "web"',
      "def make_handler(c, r):",
      "    class H(BaseHTTPRequestHandler):",
      '        def f(self): return (WEB / "index.html").read_bytes()',
      "    return H",
    ].join("\n"),
    "pkg/boot.py": [
      "from http.server import ThreadingHTTPServer",
      "from pkg.deps import build_container",
      "from pkg.live import register_live",
      "from pkg.h import make_handler",
      "def start():",
      "    c = build_container(None)",
      "    r = register_live(c)",
      "    h = make_handler(c, r)",
      '    return ThreadingHTTPServer(("127.0.0.1", 9601), h)',
    ].join("\n"),
    "client.py": [
      "import urllib.request",
      "def go():",
      '    urllib.request.Request("http://127.0.0.1:9601/ghost", method="POST")',
      '    urllib.request.Request("http://127.0.0.1:9601/unreturned", method="POST")',
      '    urllib.request.Request("http://127.0.0.1:9601/real", method="POST")',
    ].join("\n"),
  });
  assert.equal(
    gA.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.target === "pkg/deps.py"),
    undefined,
    "build_container() dependency must never hijack unused build_unused_router() POST /ghost in same module"
  );
  const liveEdgeA = gA.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.source === "client.py" && e.target === "pkg/live.py");
  assert.ok(liveEdgeA, "real mounted sibling POST /real must still link");
  assert.deepEqual(liveEdgeA.symbols, ["POST /real"], "unreturned decoy router inside same factory must not link");

  // Scenario B: two distinct factories in ONE module sharing local var name `r` (decorator routes)
  const gB = await scan({
    "pkg/__init__.py": "",
    "pkg/pair.py": [
      "from fastapi import APIRouter",
      "def register_live(c):",
      "    r = APIRouter()",
      '    @r.post("/real")',
      "    def live_ep(): return 1",
      "    return r",
      "def build_unused():",
      "    r = APIRouter()",
      '    @r.post("/ghost")',
      "    def ghost_ep(): return 2",
      "    return r",
    ].join("\n"),
    "pkg/h.py": [
      "from pathlib import Path",
      "from http.server import BaseHTTPRequestHandler",
      'WEB = Path(__file__).resolve().parents[1] / "web"',
      "def make_handler(c, r):",
      "    class H(BaseHTTPRequestHandler):",
      '        def f(self): return (WEB / "index.html").read_bytes()',
      "    return H",
    ].join("\n"),
    "pkg/boot.py": [
      "from http.server import ThreadingHTTPServer",
      "from pkg.pair import register_live",
      "from pkg.h import make_handler",
      "def start():",
      "    r = register_live(None)",
      "    h = make_handler(None, r)",
      '    return ThreadingHTTPServer(("127.0.0.1", 9602), h)',
    ].join("\n"),
    "client.py": [
      "import urllib.request",
      "def go():",
      '    urllib.request.Request("http://127.0.0.1:9602/ghost", method="POST")',
      '    urllib.request.Request("http://127.0.0.1:9602/real", method="POST")',
    ].join("\n"),
  });
  const pairEdge = gB.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.source === "client.py" && e.target === "pkg/pair.py");
  assert.ok(pairEdge, "real factory POST /real must still link");
  assert.deepEqual(pairEdge.symbols, ["POST /real"], "shared local var `r` across distinct factories must not leak POST /ghost");

  // Scenario C: non-router dependency module also holds an unrelated handler serving decoy_web/;
  // only the actual HTTPServer handler factory may share unscoped static mounts.
  const gC = await scan({
    "pkg/__init__.py": "",
    "pkg/deps.py": [
      "from pathlib import Path",
      "from http.server import BaseHTTPRequestHandler",
      'DECOY_WEB = Path(__file__).resolve().parents[1] / "decoy_web"',
      "class Container: pass",
      "def build_container():",
      "    return Container()",
      "def unused_handler():",
      "    class DecoyH(BaseHTTPRequestHandler):",
      "        def serve(self, path: str):",
      '            rel = path.lstrip("/")',
      '            target = DECOY_WEB / "index.html" if not rel else DECOY_WEB / rel',
      "            if target.is_file(): target.read_bytes()",
      "    return DecoyH",
    ].join("\n"),
    "pkg/live.py": [
      "class LiveRouter:",
      "    def add(self, m, p, fn): pass",
      "def register_live(c):",
      "    r = LiveRouter()",
      '    r.add("POST", "/real", lambda: None)',
      "    return r",
    ].join("\n"),
    "pkg/h.py": [
      "from pathlib import Path",
      "from http.server import BaseHTTPRequestHandler",
      'WEB = Path(__file__).resolve().parents[1] / "web"',
      "def make_handler(c, r):",
      "    class H(BaseHTTPRequestHandler):",
      "        def serve(self, path: str):",
      '            rel = path.lstrip("/")',
      '            target = WEB / "index.html" if not rel else WEB / rel',
      "            if target.is_file(): target.read_bytes()",
      "    return H",
    ].join("\n"),
    "pkg/boot.py": [
      "from http.server import ThreadingHTTPServer",
      "from pkg.deps import build_container",
      "from pkg.live import register_live",
      "from pkg.h import make_handler",
      "def start():",
      "    c = build_container()",
      "    r = register_live(c)",
      "    h = make_handler(c, r)",
      '    return ThreadingHTTPServer(("127.0.0.1", 9701), h)',
    ].join("\n"),
    "web/index.html": '<script src="/app.js"></script>',
    "web/app.js": 'fetch("/real", { method: "POST" });',
    "decoy_web/index.html": '<script src="/app.js"></script>',
    "decoy_web/app.js": 'fetch("/real", { method: "POST" });',
  });
  const bootMountsC = gC.files.find((f) => f.id === "pkg/boot.py").integrationRefs.routerMounts;
  assert.equal(bootMountsC.find((m) => m.importSymbol === "make_handler")?.shareMounts, true);
  assert.equal(bootMountsC.find((m) => m.importSymbol === "build_container")?.shareMounts, false);
  assert.equal(bootMountsC.find((m) => m.importSymbol === "register_live")?.shareMounts, false);
  assert.equal(
    gC.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.source === "decoy_web/app.js"),
    undefined,
    "unrelated unscoped static root in dependency module must not create false same-origin link"
  );
  const realSameOrigin = gC.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.source === "web/app.js" && e.target === "pkg/live.py");
  assert.ok(realSameOrigin, "actual handler-file served root must still enable same-origin POST /real link");
  assert.deepEqual(realSameOrigin.symbols, ["POST /real"]);
});

test("Defect 3 (Node static serving): supports equivalent safe slash strip, reversed index branch, aliases, proven ServerResponse; rejects unsafe regex, ambiguous branches, unrelated .end(data), mutated contexts and duplicate roots", { skip: !tsModule }, async () => {
  const baseFiles = (presenterCode, bootstrapExtra = "") => ({
    "server/bootstrap.ts": [
      "import diskPath from 'node:path';",
      "import { fileURLToPath as unpack } from 'node:url';",
      "import { Handler } from './handler.ts';",
      "const marker = unpack(import.meta.url);",
      "const root = diskPath.resolve(diskPath.dirname(marker), '..');",
      "const webDir = diskPath.join(root, 'site');",
      "const spareDir = diskPath.join(root, 'spare');",
      "const ctx = { web: webDir };",
      "const alias = ctx;",
      bootstrapExtra,
      "new Handler(alias);",
    ].join("\n"),
    "server/handler.ts": presenterCode,
    "site/index.html": '<link rel="stylesheet" href="/css/a.css"><script src="/js/b.js"></script><p class="k">ok</p>',
    "site/css/a.css": ".k { color: green; }",
    "site/js/b.js": "void 0;",
    "spare/other/a.css": ".k { color: red; }",
    "spare/other/b.js": "void 0;",
  });

  const cssTarget = (g) => g.workspaceEdges.find((e) => e.kind === "stylesheet" && e.source === "site/index.html")?.target;
  const opts = { tsModule };

  // Positive 1: /g flag + reversed index branch + ServerResponse type alias + const reply alias
  const pos1 = [
    "import path from 'node:path';",
    "import fs from 'node:fs';",
    "import type { ServerResponse as Reply } from 'node:http';",
    "export class Handler {",
    "  private readonly c: any;",
    "  constructor(c: any) { this.c = c; }",
    "  serve(urlPath: string, out: Reply) {",
    '    const cleaned = urlPath.replace(/^\\/+/g, "");',
    '    const rel = urlPath !== "/" ? cleaned : "index.html";',
    "    const file = path.resolve(this.c.web, rel);",
    "    const buf = fs.readFileSync(file);",
    "    const reply = out;",
    "    reply.end(buf);",
    "  }",
    "}",
  ].join("\n");
  assert.equal(cssTarget(await scan(baseFiles(pos1), opts)), "site/css/a.css");

  // Positive 2: char-class regex alias + empty string alias + isRoot alias + reversed equality + namespace type
  const pos2 = [
    "import path from 'node:path';",
    "import fs from 'node:fs';",
    "import type * as http from 'node:http';",
    "export class Handler {",
    "  private readonly c: any;",
    "  constructor(c: any) { this.c = c; }",
    "  serve(p: string, r: http.ServerResponse) {",
    "    const leading = /^[/]+/;",
    '    const blank = "";',
    '    const def = "index.html";',
    '    const isRoot = "/" === p;',
    "    const rel = isRoot ? def : p.replace(leading, blank);",
    "    const file = path.resolve(this.c.web, rel);",
    "    const buf = fs.readFileSync(file);",
    "    r.end(buf);",
    "  }",
    "}",
  ].join("\n");
  assert.equal(cssTarget(await scan(baseFiles(pos2), opts)), "site/css/a.css");

  // Positive 3: new RegExp("^/+", "g") + negated equality alias
  const pos3 = [
    "import path from 'node:path';",
    "import fs from 'node:fs';",
    "export class Handler {",
    "  private readonly c: any;",
    "  constructor(c: any) { this.c = c; }",
    "  serve(p: string, sink: any) {",
    '    const re = new RegExp("^/+", "g");',
    '    const notRoot = !(p === "/");',
    '    const rel = notRoot ? p.replace(re, "") : "index.html";',
    "    const buf = fs.readFileSync(path.resolve(this.c.web, rel));",
    "    sink.end(buf);",
    "  }",
    "}",
  ].join("\n");
  assert.equal(cssTarget(await scan(baseFiles(pos3), opts)), "site/css/a.css");

  // Negative cases: MUST all return undefined
  const wrap = (body, imports = "", sig = "serve(p: string, res: any)") => [
    "import path from 'node:path';",
    "import fs from 'node:fs';",
    imports,
    "export class Handler {",
    "  private readonly c: any;",
    "  constructor(c: any) { this.c = c; }",
    `  ${sig} {`,
    body,
    "  }",
    "}",
  ].join("\n");

  const negatives = [
    // Unsafe regexes
    [baseFiles(wrap('const rel = p.replace(/\\//g, ""); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    [baseFiles(wrap('const rel = p.replace(/^\\/+/m, ""); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    [baseFiles(wrap('const rel = p.replace(/^\\/+/y, ""); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    [baseFiles(wrap('const rel = p.replace(/\\/+/g, ""); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    [baseFiles(wrap('const rel = p.replace(/^\\/+/, "/"); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    // Ambiguous / bad ternary branches
    [baseFiles(wrap('const flag = true; const rel = flag ? "index.html" : p.replace(/^\\/+/, ""); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    [baseFiles(wrap('const rel = p === "/other" ? "index.html" : p.replace(/^\\/+/, ""); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    [baseFiles(wrap('const rel = p === "/" ? p.replace(/^\\/+/, "") : "index.html"; const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    [baseFiles(wrap('const rel = p === "/" ? "../index.html" : p.replace(/^\\/+/, ""); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    [baseFiles(wrap('const rel = p === "/" ? "index.html" : other.replace(/^\\/+/, ""); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);', "", "serve(p: string, other: string, res: any)"))],
    [baseFiles(wrap('let rel = p === "/" ? "index.html" : p.replace(/^\\/+/, ""); const buf = fs.readFileSync(path.resolve(this.c.web, rel)); res.end(buf);'))],
    // Unrelated .end(data) sinks
    [baseFiles(wrap('const local = { end(_b: any) {} }; const buf = fs.readFileSync(path.resolve(this.c.web, p)); local.end(buf);'))],
    [baseFiles(wrap('const buf = fs.readFileSync(path.resolve(this.c.web, p)); (this.c as any).end(buf);'))],
    [baseFiles(wrap('const buf = fs.readFileSync(path.resolve(this.c.web, p)); res.end(buf);', "", "serve(p: string, res: { end(b: Buffer): void })"))],
    [baseFiles(wrap('const buf = fs.readFileSync(path.resolve(this.c.web, p)); other.end(buf);', "import type { ServerResponse } from 'node:http';", "serve(p: string, res: ServerResponse, other: any)"))],
    [baseFiles(wrap('const buf = fs.readFileSync(path.resolve(this.c.web, p)); res = {} as any; res.end(buf);'))],
    [baseFiles(wrap('const buf = fs.readFileSync(path.resolve(this.c.web, p)); p.end(buf);', "", "serve(p: any, res: any)"))],
    // Mutated context (delete) & duplicate roots
    [baseFiles(pos1, "delete (alias as any).web;")],
    [baseFiles(pos1, "new Handler({ web: spareDir });")],
  ];

  for (let i = 0; i < negatives.length; i += 1) {
    assert.equal(cssTarget(await scan(negatives[i][0], opts)), undefined, `negative case #${i} must be rejected`);
  }
});
