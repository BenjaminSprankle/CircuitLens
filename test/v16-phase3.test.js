const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { buildWalkthrough, buildFileWalkthrough } = require("../src/walkthrough");
const { buildWebviewHtml } = require("../src/webviewHtml");

function makeTempDir(prefix = "cl-v16-p3-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function findEdgeBrowser() {
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

test("Phase 3: HTTP, SSE, Subprocess, and Native Library positive links + strict negative exclusions", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    "frontend/vite.config.ts": `
      export default {
        root: ".",
        server: {
          proxy: {
            "/api": "http://localhost:8000",
          },
        },
      };
    `,
    "frontend/client.js": [
      'import { spawn, fork } from "child_process";',
      'const bindings = require("bindings");',
      "const path = require('path');",
      "",
      "export function loadData() {",
      '  fetch("/api/items");',
      '  new EventSource("/api/events");',
      // Negative: route-only without proxy/origin/mount match
      '  fetch("/orphan/only");',
      // Negative: wrong method
      '  fetch("/api/items", { method: "DELETE" });',
      // Negative: non-SSE endpoint called via EventSource
      '  new EventSource("/api/items");',
      // Negative: dynamic URL
      "  const x = 'items'; fetch(`/api/${x}`);",
      // Negative: comment string
      '  // fetch("http://localhost:8000/api/items");',
      '  spawn("python", [path.join(__dirname, "../backend/py_task.py")]);',
      '  fork(path.join(__dirname, "node_worker.js"));',
      // Negative: arbitrary OS binary
      '  spawn("git", ["status"]);',
      "  const addon = bindings('fastaddon');",
      "  return addon;",
      "}",
    ].join("\n"),
    "frontend/node_worker.js": "export function runWorker() { return 1; }\nrunWorker();\n",
    "node_app/srv.js": [
      'const path = require("path");',
      'const express = require("express");',
      "const app = express();",
      'app.use("/", express.static(path.join(__dirname, "public")));',
      'app.get("/local/ping", (req, res) => { res.json({ ok: true }); });',
    ].join("\n"),
    "node_app/public/ui.js": 'export function ping() { return fetch("/local/ping"); }\n',
    "backend/api.py": [
      "import subprocess, sys, ctypes",
      "from pathlib import Path",
      "from fastapi import FastAPI",
      "from fastapi.responses import StreamingResponse",
      "import uvicorn",
      "app = FastAPI()",
      '@app.get("/api/items")',
      "def list_items():",
      "    return []",
      '@app.post("/api/items")',
      "def create_item():",
      "    return {}",
      '@app.get("/api/events")',
      "def stream_events():",
      '    return StreamingResponse(iter([]), media_type="text/event-stream")',
      '@app.get("/orphan/only")',
      "def orphan_only():",
      "    return {}",
      "def run_jobs():",
      '    subprocess.run([sys.executable, Path(__file__).resolve().parent / "py_task.py"])',
      '    subprocess.run("python bad.py", shell=True)',
      '    ctypes.CDLL("libmathcore.so")',
      '    ctypes.CDLL("libc.so.6")',
      'if __name__ == "__main__":',
      "    uvicorn.run(app, port=8000)",
    ].join("\n"),
    "backend/py_task.py": "def main():\n    return 'ok'\nif __name__ == '__main__':\n    main()\n",
    "java/src/demo/JniClient.java": [
      "package demo;",
      "import java.net.URI;",
      "import java.net.http.HttpRequest;",
      "public class JniClient {",
      "  static {",
      '    System.loadLibrary("jnibridge");',
      '    System.loadLibrary("unbacked_random");',
      "  }",
      "  public native int compute(int v);",
      "  public void trigger() throws Exception {",
      '    HttpRequest.newBuilder().uri(URI.create("http://localhost:8000/api/items")).POST(null).build();',
      '    new ProcessBuilder("python3", "backend/py_task.py");',
      '    new ProcessBuilder("/usr/bin/ls", ".");',
      "  }",
      "}",
    ].join("\n"),
    "CMakeLists.txt": [
      "cmake_minimum_required(VERSION 3.16)",
      "project(native_demo)",
      "add_library(mathcore SHARED native/mathcore.cpp)",
      "add_library(jnibridge SHARED native/bridge.cpp)",
    ].join("\n"),
    "binding.gyp": JSON.stringify({
      targets: [{ target_name: "fastaddon", sources: ["native/addon.cpp"] }],
    }),
    "native/mathcore.cpp": 'extern "C" int add_nums(int a, int b) { return a + b; }\n',
    "native/bridge.cpp": '#include <stdint.h>\n#define JNIEXPORT\n#define JNICALL\nJNIEXPORT int JNICALL Java_demo_JniClient_compute(void* env, void* obj, int v) { return v * 2; }\n',
    "native/addon.cpp": 'void Init() {}\nNODE_API_MODULE(fastaddon, Init)\n',
  });

  const graph = await analyzeWorkspace(root, { strictProviders: false });
  const ws = graph.workspaceEdges || [];
  const hasInt = (src, tgt, kind) =>
    ws.some((e) => e.source === src && e.target === tgt && e.kind === kind && e.isIntegration === true);

  // HTTP & SSE positive links
  assert.ok(hasInt("frontend/client.js", "backend/api.py", "http_endpoint"), "Vite proxy HTTP link missing");
  assert.ok(hasInt("frontend/client.js", "backend/api.py", "sse_stream"), "Vite proxy SSE link missing");
  assert.ok(hasInt("java/src/demo/JniClient.java", "backend/api.py", "http_endpoint"), "Java -> Python HTTP POST missing");
  assert.ok(hasInt("node_app/public/ui.js", "node_app/srv.js", "http_endpoint"), "Same-origin mounted HTTP link missing");

  // Subprocess positive links
  assert.ok(hasInt("frontend/client.js", "backend/py_task.py", "subprocess"), "Node -> Python subprocess missing");
  assert.ok(hasInt("frontend/client.js", "frontend/node_worker.js", "subprocess"), "Node fork subprocess missing");
  assert.ok(hasInt("backend/api.py", "backend/py_task.py", "subprocess"), "Python -> Python subprocess missing");
  assert.ok(hasInt("java/src/demo/JniClient.java", "backend/py_task.py", "subprocess"), "Java ProcessBuilder -> Python missing");

  // Native shared library positive links (build manifest + C++ export proof)
  assert.ok(hasInt("backend/api.py", "native/mathcore.cpp", "native_lib"), "Python ctypes -> C++ missing");
  assert.ok(hasInt("java/src/demo/JniClient.java", "native/bridge.cpp", "native_lib"), "Java JNI -> C++ missing");
  assert.ok(hasInt("frontend/client.js", "native/addon.cpp", "native_lib"), "Node N-API -> C++ missing");

  // Check evidence & negative assertions
  const httpEdge = ws.find((e) => e.source === "frontend/client.js" && e.target === "backend/api.py" && e.kind === "http_endpoint");
  assert.ok(httpEdge && !httpEdge.symbols.some((s) => s.includes("/orphan/only")));
  assert.ok(!httpEdge.symbols.some((s) => s.includes("DELETE")));
  assert.ok(Array.isArray(httpEdge.evidence) && httpEdge.evidence.length > 0);

  // Ambiguous two backends on same port defining same route MUST NOT link!
  const ambigRoot = makeTempDir("cl-v16-p3-ambig-");
  t.after(() => fs.rmSync(ambigRoot, { recursive: true, force: true }));
  writeFiles(ambigRoot, {
    "client.js": 'fetch("http://localhost:9000/dup");\n',
    "srv1.py": '@app.get("/dup")\ndef d1(): return 1\nuvicorn.run(app, port=9000)\n',
    "srv2.py": '@app.get("/dup")\ndef d2(): return 2\nuvicorn.run(app, port=9000)\n',
  });
  const ambigGraph = await analyzeWorkspace(ambigRoot, { strictProviders: false });
  assert.ok(!ambigGraph.workspaceEdges.some((e) => e.kind === "http_endpoint"));

  // Disabled languages (e.g. C++ and Python disabled) must NOT produce subprocess or native_lib links
  const gatedVscode = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }],
      getConfiguration: (sec) => ({
        get: (k, d) => (sec === "python" && k === "languageServer" ? "None" : d),
      }),
    },
    extensions: {
      all: [
        { id: "vscode.typescript-language-features", isActive: true },
      ],
      getExtension: (id) => (id === "vscode.typescript-language-features" ? { id, isActive: true } : undefined),
    },
    SymbolKind: { Function: 11, Class: 4, File: 0 },
    commands: {
      executeCommand: async (cmd, uri) => {
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          const fp = String(uri?.fsPath || uri || "").toLowerCase();
          if (fp.endsWith(".js") || fp.endsWith(".ts")) {
            return [{ name: "mod", kind: 0, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, children: [] }];
          }
          return undefined;
        }
        return [];
      },
    },
  };
  const gatedGraph = await analyzeWorkspace(root, {
    vscode: gatedVscode,
    enforceProviderReadiness: true,
    providerWaitMs: 0,
  });
  assert.ok(!gatedGraph.workspaceEdges.some((e) => e.target === "backend/api.py" || e.target === "backend/py_task.py" || e.target === "native/addon.cpp"));
  // JS -> JS fork subprocess still resolves cleanly because JS is active
  assert.ok(gatedGraph.workspaceEdges.some((e) => e.source === "frontend/client.js" && e.target === "frontend/node_worker.js" && e.kind === "subprocess"));
});

test("Phase 3: Integration links preserve walkthrough/hierarchy semantics and render distinct UI treatment in Edge DOM", async (t) => {
  const root = makeTempDir("cl-v16-p3-ui-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    "web/app.js": [
      'const { spawn } = require("child_process");',
      'const path = require("path");',
      "export function triggerAll() {",
      '  fetch("http://localhost:8050/api/ping");',
      '  new EventSource("http://localhost:8050/api/stream");',
      '  spawn("python", [path.join(__dirname, "../svc/job.py")]);',
      "}",
    ].join("\n"),
    "svc/server.py": [
      "from fastapi import FastAPI",
      "from fastapi.responses import StreamingResponse",
      "import uvicorn",
      "app = FastAPI()",
      '@app.get("/api/ping")',
      "def ping(): return {'ok': True}",
      '@app.get("/api/stream")',
      'def stream(): return StreamingResponse(iter([]), media_type="text/event-stream")',
      'if __name__ == "__main__":',
      "    uvicorn.run(app, port=8050)",
    ].join("\n"),
    "svc/job.py": "def run(): return 1\n",
  });

  const graph = await analyzeWorkspace(root, { strictProviders: false });
  const wsWalk = buildWalkthrough(graph, { mode: "quick", level: "developer" });
  assert.ok(wsWalk.length > 0);
  const appWsStep = wsWalk.find((s) => s.fileId === "web/app.js");
  assert.ok(appWsStep);
  const outDetail = (appWsStep.details || []).find((d) => d.label === "What It Connects To");
  assert.ok(outDetail && (outDetail.text.includes("HTTP endpoint") || outDetail.text.includes("SSE stream") || outDetail.text.includes("subprocess")));

  const appFile = graph.files.find((f) => f.id === "web/app.js");
  const fileWalk = buildFileWalkthrough(appFile, null, { level: "developer", graph });
  assert.ok(fileWalk.some((s) => s.mode === "outputs" && s.details.some((d) => String(d.text).includes("evidence:"))));

  // Hierarchy definitions on web/app.js retain truthful target integration steps
  const triggerDef = (graph.hierarchy?.definitions || []).find((d) => d.file === "web/app.js" && d.name === "triggerAll");
  assert.ok(triggerDef && triggerDef.steps.some((s) => s.kind === "http_endpoint" && s.targetFile === "svc/server.py"));
  assert.ok(triggerDef.steps.some((s) => s.kind === "sse_stream" && s.targetFile === "svc/server.py"));
  assert.ok(triggerDef.steps.some((s) => s.kind === "subprocess" && s.targetFile === "svc/job.py"));

  const edgeExe = findEdgeBrowser();
  if (!edgeExe) return;

  const mediaDir = path.resolve(__dirname, "..", "media");
  const html = buildWebviewHtml({
    cspSource: "https://example.invalid",
    styleUri: pathToFileURL(path.join(mediaDir, "circuit.css")).href,
    traceUri: pathToFileURL(path.join(mediaDir, "dataflowTrace.js")).href,
    presentationUri: pathToFileURL(path.join(mediaDir, "presentation.js")).href,
    layoutUri: pathToFileURL(path.join(mediaDir, "layout.js")).href,
    scriptUri: pathToFileURL(path.join(mediaDir, "circuit.js")).href,
    nonce: "p3test",
  });
  const htmlHarness = path.join(root, "harness.html");
  fs.writeFileSync(
    htmlHarness,
    html.replace(/<meta[\s\S]*?http-equiv="Content-Security-Policy"[\s\S]*?>/i, ""),
    "utf8"
  );

  const preScript = `<script nonce="p3test">
    window.acquireVsCodeApi = function() {
      var st = null;
      return { postMessage: function() {}, getState: function() { return st; }, setState: function(n) { st = n; } };
    };
  </script>`;
  const postScript = `<script nonce="p3test">
    (function() {
      try {
        window.dispatchEvent(new MessageEvent("message", {
          data: {
            type: "graphData",
            wireMode: "detailed",
            experienceLevel: "developer",
            graph: ${JSON.stringify(graph).replace(/</g, "\\u003c")},
            walkthrough: ${JSON.stringify(wsWalk).replace(/</g, "\\u003c")},
            navigation: { view: "workspace", activeFileId: null, breadcrumbs: [{ label: "Workspace Map", view: "workspace", fileId: null }] }
          }
        }));
        var intWires = document.querySelectorAll(".wire-group.is-integration");
        var httpWire = document.querySelector('.wire-group[data-integration-kind="http_endpoint"]');
        var subWire = document.querySelector('.wire-group[data-integration-kind="subprocess"]');
        if (httpWire) httpWire.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        var inspTitle = document.getElementById("inspector-title")?.textContent || "";
        var inspText = document.getElementById("inspector-body")?.textContent || "";
        var legendText = document.querySelector(".legend")?.textContent || "";
        document.body.setAttribute("data-probe", JSON.stringify({
          intCount: intWires.length,
          hasHttp: Boolean(httpWire),
          hasSub: Boolean(subWire),
          inspTitle: inspTitle,
          hasEvidenceHeading: inspText.includes("Verification Evidence"),
          hasLegendHttp: legendText.includes("HTTP") && legendText.includes("SSE") && legendText.includes("Subprocess") && legendText.includes("Native Lib")
        }));
      } catch (err) {
        document.body.setAttribute("data-probe", JSON.stringify({ error: String(err && err.stack || err) }));
      }
    })();
  </script>`;
  fs.writeFileSync(
    htmlHarness,
    fs.readFileSync(htmlHarness, "utf8").replace("</head>", `${preScript}</head>`).replace("</body>", `${postScript}</body>`),
    "utf8"
  );

  const userDataDir = makeTempDir("cl-v16-edge-profile-");
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const domOut = execFileSync(
    edgeExe,
    ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${userDataDir}`, "--virtual-time-budget=2500", "--dump-dom", pathToFileURL(htmlHarness).href],
    { encoding: "utf8", timeout: 15000 }
  );
  const probeMatch = domOut.match(/data-probe='([^']+)'|data-probe="([^"]+)"/);
  assert.ok(probeMatch, "Expected Edge DOM probe output");
  const rawProbe = (probeMatch[1] || probeMatch[2] || "").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const probe = JSON.parse(rawProbe);
  assert.ok(probe.intCount >= 2, `Expected >=2 integration wires, got ${probe.intCount}`);
  assert.equal(probe.hasHttp, true);
  assert.equal(probe.hasSub, true);
  assert.equal(probe.inspTitle, "HTTP Service Connection");
  assert.equal(probe.hasEvidenceHeading, true);
  assert.equal(probe.hasLegendHttp, true);
});

test("Phase 3 review guards: strict app/router ownership, order independence, overlapping/rewriting/conflicting proxies", async (t) => {
  // 1. Cross-file explicit wiring vs plain import/call, intra-file multi-app isolation, and order-independent ambiguity
  const root1 = makeTempDir("cl-v16-p3-own-");
  t.after(() => fs.rmSync(root1, { recursive: true, force: true }));

  writeFiles(root1, {
    // Plain import & helper call MUST NOT grant listener port to unmounted router module
    "py_plain/srv.py": [
      "from fastapi import FastAPI",
      "import uvicorn",
      "from py_plain.routes import touch",
      "app = FastAPI()",
      "touch()",
      "uvicorn.run(app, port=8011)",
    ].join("\n"),
    "py_plain/routes.py": [
      "from fastapi import APIRouter",
      "r = APIRouter()",
      "def touch(): return 1",
      '@r.get("/plain_only")',
      "def plain_ep(): return {'ok': True}",
    ].join("\n"),

    // Explicit include_router + prefix + explicit uvicorn appVar -> positive control
    "py_wired/main.py": [
      "from fastapi import FastAPI",
      "import uvicorn",
      "from py_wired.items import items_router",
      "main_app = FastAPI()",
      'main_app.include_router(items_router, prefix="/v1")',
      "uvicorn.run(main_app, port=8012)",
    ].join("\n"),
    "py_wired/items.py": [
      "from fastapi import APIRouter",
      "items_router = APIRouter()",
      '@items_router.get("/items")',
      "def list_items(): return []",
    ].join("\n"),

    // JS explicit app.use("/v1", router) + http.createServer(app).listen(8014) -> positive control
    "js_wired/server.js": [
      'const http = require("http");',
      'const express = require("express");',
      'const subRouter = require("./subRouter");',
      "const apiApp = express();",
      'apiApp.use("/jsv1", subRouter);',
      "const httpSrv = http.createServer(apiApp);",
      "httpSrv.listen(8014);",
    ].join("\n"),
    "js_wired/subRouter.js": [
      'const express = require("express");',
      "const router = express.Router();",
      'router.get("/ping", (req, res) => res.json({ ok: true }));',
      "module.exports = router;",
    ].join("\n"),

    // Intra-file multi-app isolation: app1 listens on 8013 & serves public/; app2 has NO listener or static mount
    "multi_app/server.py": [
      "from pathlib import Path",
      "from fastapi import FastAPI",
      "from fastapi.staticfiles import StaticFiles",
      "import uvicorn",
      "app1 = FastAPI()",
      "app2 = FastAPI()",
      'app1.mount("/", StaticFiles(directory=Path(__file__).resolve().parent / "pub"))',
      '@app1.get("/app1_ok")',
      "def a1(): return 1",
      '@app2.get("/app2_isolated")',
      "def a2(): return 2",
      "uvicorn.run(app1, port=8013)",
    ].join("\n"),
    "multi_app/pub/page.js": [
      "export function testCalls() {",
      '  fetch("/app1_ok");',
      '  fetch("/app2_isolated");',
      "}",
    ].join("\n"),

    // Ambiguous cross-file router mounted by two servers (ports 8021 and 8022)
    "ambig_router/shared.py": [
      "from fastapi import APIRouter",
      "shared_r = APIRouter()",
      '@shared_r.get("/shared")',
      "def shared_ep(): return 1",
    ].join("\n"),
    "ambig_router/a_srv.py": [
      "from fastapi import FastAPI",
      "import uvicorn",
      "from ambig_router.shared import shared_r",
      "a_app = FastAPI()",
      'a_app.include_router(shared_r, prefix="/a")',
      "uvicorn.run(a_app, port=8021)",
    ].join("\n"),
    "ambig_router/z_srv.py": [
      "from fastapi import FastAPI",
      "import uvicorn",
      "from ambig_router.shared import shared_r",
      "z_app = FastAPI()",
      'z_app.include_router(shared_r, prefix="/z")',
      "uvicorn.run(z_app, port=8022)",
    ].join("\n"),

    // Client firing positive & negative absolute requests
    "tester/caller.js": [
      "export function run() {",
      '  fetch("http://localhost:8011/plain_only");',
      '  fetch("http://localhost:8012/v1/items");',
      '  fetch("http://localhost:8014/jsv1/ping");',
      '  fetch("http://localhost:8013/app2_isolated");',
      '  fetch("http://localhost:8021/a/shared");',
      '  fetch("http://localhost:8022/z/shared");',
      "}",
    ].join("\n"),
  });

  const g1 = await analyzeWorkspace(root1, { strictProviders: false });
  const hasHttp = (src, tgt, symSubstr = null) =>
    (g1.workspaceEdges || []).some(
      (e) =>
        e.kind === "http_endpoint" &&
        e.source === src &&
        e.target === tgt &&
        (!symSubstr || (e.symbols || []).some((s) => s.includes(symSubstr)))
    );

  // Positive controls
  assert.ok(hasHttp("tester/caller.js", "py_wired/items.py", "/v1/items"), "Explicit cross-file include_router + prefix + port");
  assert.ok(hasHttp("tester/caller.js", "js_wired/subRouter.js", "/jsv1/ping"), "Explicit cross-file Express router + createServer.listen");
  assert.ok(hasHttp("multi_app/pub/page.js", "multi_app/server.py", "/app1_ok"), "Same app1 static mount links app1 route");

  // Negative ownership exclusions
  assert.equal(hasHttp("tester/caller.js", "py_plain/routes.py"), false, "Plain import/call must NOT inherit port");
  assert.equal(hasHttp("multi_app/pub/page.js", "multi_app/server.py", "/app2_isolated"), false, "app1 mount must NOT authorize app2 route");
  assert.equal(hasHttp("tester/caller.js", "multi_app/server.py", "/app2_isolated"), false, "app1 listener must NOT pair with app2 route in same file");
  assert.equal(hasHttp("tester/caller.js", "ambig_router/shared.py"), false, "Ambiguous multi-server router registration must NOT inherit any port");

  // 2. Overlapping, rewriting, remote, redirecting, and conflicting proxies (NO wrong fallback, NO same-origin fallback)
  const root2 = makeTempDir("cl-v16-p3-proxy-");
  t.after(() => fs.rmSync(root2, { recursive: true, force: true }));

  writeFiles(root2, {
    "apps/web/vite.config.ts": `
      export default {
        root: "public",
        server: {
          proxy: {
            "/api": "http://localhost:8040",
            "/api/v2": "http://localhost:8041",
            "/rewritten": { target: "http://localhost:8040", rewrite: (p) => { return p.replace(/^\\/rewritten/, ""); } },
            "/remote": "https://api.example.com",
            "/redirect": { target: "http://localhost:8040", bypass: () => "/index.html" },
            "/conflict": "http://localhost:8042",
            "/conflict": "http://localhost:8043",
          },
        },
      };
    `,
    "apps/web/package.json": JSON.stringify({ proxy: "http://localhost:8040" }),
    "apps/web/public/client.js": [
      "export function callAll() {",
      '  fetch("/api/public");',      // positive: matches /api -> 8040
      '  fetch("/api/v2/secret");',   // negative: /api/v2 beats /api -> 8041 (has no /api/v2/secret, must NOT fall back to 8040!)
      '  fetch("/rewritten/ok");',    // negative: rewrite proxy -> must NOT match or fall back to same-origin
      '  fetch("/remote/ok");',       // negative: remote proxy -> must NOT fall back to same-origin
      '  fetch("/redirect/ok");',     // negative: bypass/redirect proxy -> must NOT fall back to same-origin
      '  fetch("/conflict/ok");',     // negative: conflicting proxies -> must NOT pick one or fall back to package.json "/"
      "}",
    ].join("\n"),
    "apps/web/sameorigin/client.js": [
      // App without vite proxy where Node same-origin mount serves both UI and /sameorigin/ok
      'fetch("/sameorigin/ok");',
    ].join("\n"),
    "srv_8040/app.py": [
      "from fastapi import FastAPI",
      "import uvicorn",
      "app = FastAPI()",
      '@app.get("/api/public")',
      "def pub(): return 1",
      // Trap route on 8040 — client hits /api/v2/secret which MUST go to 8041 proxy, not 8040!
      '@app.get("/api/v2/secret")',
      "def trap(): return 2",
      "uvicorn.run(app, port=8040)",
    ].join("\n"),
    "srv_8042/app.py": [
      "from fastapi import FastAPI",
      "import uvicorn",
      "app = FastAPI()",
      '@app.get("/conflict/ok")',
      "def c1(): return 1",
      "uvicorn.run(app, port=8042)",
    ].join("\n"),
    // Trap same-origin server mounting apps/web/public AND defining /rewritten/ok, /remote/ok, /redirect/ok
    "same_origin_trap/srv.js": [
      'const path = require("path");',
      'const express = require("express");',
      "const app = express();",
      'app.use("/", express.static(path.join(__dirname, "../apps/web/public")));',
      'app.use("/same", express.static(path.join(__dirname, "../apps/web/sameorigin")));',
      'app.get("/rewritten/ok", (req, res) => res.end());',
      'app.get("/remote/ok", (req, res) => res.end());',
      'app.get("/redirect/ok", (req, res) => res.end());',
      'app.get("/conflict/ok", (req, res) => res.end());',
      'app.get("/sameorigin/ok", (req, res) => res.end());',
    ].join("\n"),
  });

  // Note: apps/web/sameorigin has NO proxy except package.json in apps/web if present; test same-origin in isolated dir below
  const g2 = await analyzeWorkspace(root2, { strictProviders: false });
  const ws2 = g2.workspaceEdges || [];
  const hasEdge2 = (src, tgt, symSub) =>
    ws2.some((e) => e.kind === "http_endpoint" && e.source === src && e.target === tgt && (!symSub || (e.symbols || []).some((s) => s.includes(symSub))));

  // Positive control: /api/public via /api proxy -> 8040
  assert.ok(hasEdge2("apps/web/public/client.js", "srv_8040/app.py", "/api/public"), "Unambiguous /api proxy resolves /api/public");

  // Negative controls: NO fallback to wrong proxy port or same-origin trap!
  assert.equal(hasEdge2("apps/web/public/client.js", "srv_8040/app.py", "/api/v2/secret"), false, "Overlapping /api/v2 must NOT fall back to /api (8040)");
  assert.equal(hasEdge2("apps/web/public/client.js", "same_origin_trap/srv.js", "/rewritten/ok"), false, "Rewrite proxy must NOT fall back to same-origin");
  assert.equal(hasEdge2("apps/web/public/client.js", "same_origin_trap/srv.js", "/remote/ok"), false, "Remote proxy must NOT fall back to same-origin");
  assert.equal(hasEdge2("apps/web/public/client.js", "same_origin_trap/srv.js", "/redirect/ok"), false, "Redirect/bypass proxy must NOT fall back to same-origin");
  assert.equal(hasEdge2("apps/web/public/client.js", "srv_8042/app.py", "/conflict/ok"), false, "Conflicting proxies must NOT link");
  assert.equal(hasEdge2("apps/web/public/client.js", "same_origin_trap/srv.js", "/conflict/ok"), false, "Conflicting proxies must NOT fall back to same-origin or package.json");
});
