const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { buildWalkthrough } = require("../src/walkthrough");

function makeTempDir(prefix = "cl-v16-p5-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

test("Phase 5: blocks relative served-root escape and sibling package-local cross-mounts while preserving global mounts and JS/TS imports", async (t) => {
  const root = makeTempDir("cl-v16-p5-web-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    ".circuitlens.json": JSON.stringify({
      webRoots: [{ path: "global_assets", urlPrefix: "/global" }],
    }),
    "global_assets/base.css": "body { margin: 0; }\n",
    "apps/portal/vite.config.ts": `
      export default {
        root: "client",
        base: "/portal",
        publicDir: "assets",
      };
    `,
    "apps/portal/client/index.html": [
      "<!doctype html><html><head>",
      '<link rel="stylesheet" href="/portal/styles/portal.css">',
      '<link rel="stylesheet" href="/global/base.css">',
      '<link rel="stylesheet" href="/admin/styles/admin.css">',
      '</head><body><script type="module" src="./src/main.ts"></script></body></html>',
    ].join("\n"),
    "apps/portal/client/assets/styles/portal.css": ".p { color: green; }\n",
    "apps/portal/client/src/main.ts": [
      'import { sharedHelper } from "../../../../shared/util";',
      "export function boot() { return sharedHelper(); }",
    ].join("\n"),
    "shared/util.ts": "export function sharedHelper() { return 1; }\n",
    "apps/admin/package.json": JSON.stringify({
      name: "admin-pkg",
      circuitlens: { webRoots: [{ path: "public", urlPrefix: "/admin" }] },
    }),
    "apps/admin/public/panel.html": [
      "<!doctype html><html><head>",
      '<link rel="stylesheet" href="/admin/styles/admin.css">',
      '</head><body><script src="../escaped.js"></script></body></html>',
    ].join("\n"),
    "apps/admin/public/styles/admin.css": ".a { color: red; }\n",
    "apps/admin/escaped.js": "export const leaked = true;\n",
  });

  const graph = await analyzeWorkspace(root, { strictProviders: false });
  const ws = graph.workspaceEdges || [];
  const hasEdge = (src, tgt, kind) =>
    ws.some((e) => e.source === src && e.target === tgt && e.kind === kind);

  // Positive: own package-local mount, workspace-global mapping, and cross-directory JS/TS source import
  assert.ok(hasEdge("apps/portal/client/index.html", "apps/portal/client/assets/styles/portal.css", "stylesheet"));
  assert.ok(hasEdge("apps/portal/client/index.html", "global_assets/base.css", "stylesheet"));
  assert.ok(hasEdge("apps/admin/public/panel.html", "apps/admin/public/styles/admin.css", "stylesheet"));
  assert.ok(hasEdge("apps/portal/client/src/main.ts", "shared/util.ts", "import"));

  // Negative: relative ../ escape out of served root & sibling package-local prefixed mount cross
  assert.ok(!ws.some((e) => e.source === "apps/admin/public/panel.html" && e.target === "apps/admin/escaped.js"));
  assert.ok(!ws.some((e) => e.source === "apps/portal/client/index.html" && e.target === "apps/admin/public/styles/admin.css"));

  const panelFile = graph.files.find((f) => f.id === "apps/admin/public/panel.html");
  const escapedInput = (panelFile.internal?.inputs || []).find((i) => i.module === "../escaped.js");
  assert.ok(escapedInput && escapedInput.escapedServedRoot === true);
});

test("Phase 5: resolves unique sibling conventional Java resources port without build files and rejects conflicts/siblings", async (t) => {
  const root = makeTempDir("cl-v16-p5-java-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    "client.js": [
      'fetch("http://127.0.0.1:8091/svc-a");',
      'fetch("http://127.0.0.1:8091/svc-b-no-cfg");',
      'fetch("http://127.0.0.1:8092/svc-c");',
      'fetch("http://127.0.0.1:8093/conflict");',
      'fetch("http://127.0.0.1:8095/sibling-res");',
    ].join("\n"),
    // svc_a: unique conventional src/main/resources port 8091; src/test/resources must not conflict with main
    "svc_a/src/main/resources/application.properties": "server.port=8091\n",
    "svc_a/src/test/resources/application.properties": "server.port=9999\n",
    "svc_a/src/main/java/com/a/ServerA.java": [
      "package com.a;",
      "import org.springframework.web.bind.annotation.*;",
      "@RestController public class ServerA {",
      '  @GetMapping("/svc-a") public String ok() { return "a"; }',
      "}",
    ].join("\n"),
    // svc_b: no config of its own -> must NOT borrow svc_a's 8091
    "svc_b/src/main/java/com/b/ServerB.java": [
      "package com.b;",
      "import org.springframework.web.bind.annotation.*;",
      "@RestController public class ServerB {",
      '  @GetMapping("/svc-b-no-cfg") public String no() { return "b"; }',
      "}",
    ].join("\n"),
    // svc_c: separate sibling with its own port 8092
    "svc_c/src/main/resources/application.yml": "server:\n  port: 8092\n",
    "svc_c/src/main/java/com/c/ServerC.java": [
      "package com.c;",
      "import org.springframework.web.bind.annotation.*;",
      "@RestController public class ServerC {",
      '  @GetMapping("/svc-c") public String ok() { return "c"; }',
      "}",
    ].join("\n"),
    // svc_conflict: conflicting .properties (8093) vs .yml (8094) -> must reject
    "svc_conflict/src/main/resources/application.properties": "server.port=8093\n",
    "svc_conflict/src/main/resources/application.yml": "server:\n  port: 8094\n",
    "svc_conflict/src/main/java/com/bad/ConflictServer.java": [
      "package com.bad;",
      "import org.springframework.web.bind.annotation.*;",
      "@RestController public class ConflictServer {",
      '  @GetMapping("/conflict") public String bad() { return "x"; }',
      "}",
    ].join("\n"),
    // svc_sib_res: extra unattributed sibling resource dir inside service -> must reject
    "svc_sib_res/src/main/resources/application.properties": "server.port=8095\n",
    "svc_sib_res/alt/application.properties": "server.port=8095\n",
    "svc_sib_res/src/main/java/com/sib/SibServer.java": [
      "package com.sib;",
      "import org.springframework.web.bind.annotation.*;",
      "@RestController public class SibServer {",
      '  @GetMapping("/sibling-res") public String sib() { return "s"; }',
      "}",
    ].join("\n"),
  });

  const graph = await analyzeWorkspace(root, { strictProviders: false });
  const httpTargets = (graph.workspaceEdges || [])
    .filter((e) => e.source === "client.js" && e.kind === "http_endpoint")
    .map((e) => e.target)
    .sort();

  assert.deepEqual(httpTargets, [
    "svc_a/src/main/java/com/a/ServerA.java",
    "svc_c/src/main/java/com/c/ServerC.java",
  ]);
});

test("Phase 5: distinguishes unstarted Java ProcessBuilder configuration from executed start()", async (t) => {
  const root = makeTempDir("cl-v16-p5-pb-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    "java/CfgOnly.java": [
      "public class CfgOnly {",
      "  public ProcessBuilder prepare() {",
      '    ProcessBuilder pb = new ProcessBuilder("python3", "jobs/task.py");',
      "    return pb;",
      "  }",
      "}",
    ].join("\n"),
    "java/ChainedStart.java": [
      "public class ChainedStart {",
      "  public void run() throws Exception {",
      '    new ProcessBuilder("python3", "jobs/task.py").inheritIO().start();',
      "  }",
      "}",
    ].join("\n"),
    "java/VarStart.java": [
      "public class VarStart {",
      "  public void run() throws Exception {",
      '    ProcessBuilder pb = new ProcessBuilder("python3", "jobs/task.py");',
      "    pb.start();",
      "  }",
      "}",
    ].join("\n"),
    "jobs/task.py": "def run():\n    return 1\n",
  });

  const graph = await analyzeWorkspace(root, { strictProviders: false });
  const ws = graph.workspaceEdges || [];
  const cfgEdge = ws.find((e) => e.source === "java/CfgOnly.java" && e.target === "jobs/task.py" && e.kind === "subprocess");
  const chainEdge = ws.find((e) => e.source === "java/ChainedStart.java" && e.target === "jobs/task.py" && e.kind === "subprocess");
  const varEdge = ws.find((e) => e.source === "java/VarStart.java" && e.target === "jobs/task.py" && e.kind === "subprocess");

  assert.ok(cfgEdge && cfgEdge.launchState === "configured");
  assert.ok(cfgEdge.detail.includes("configured subprocess") && cfgEdge.detail.includes("start() not observed"));
  assert.ok(!cfgEdge.detail.includes("Spawns"));

  assert.ok(chainEdge && chainEdge.launchState === "executed");
  assert.ok(varEdge && varEdge.launchState === "executed");

  const cfgFile = graph.files.find((f) => f.id === "java/CfgOnly.java");
  const cfgOut = (cfgFile.internal?.outputs || []).find((o) => o.kind === "output_subprocess");
  assert.ok(cfgOut && cfgOut.launchState === "configured");
  assert.ok(cfgOut.detail.startsWith("Configures ") && !cfgOut.detail.startsWith("Spawns "));

  const walk = buildWalkthrough(graph, { mode: "quick", level: "developer" });
  const cfgWalk = walk.find((s) => s.fileId === "java/CfgOnly.java");
  assert.ok(cfgWalk && cfgWalk.details.some((d) => String(d.text).includes("configured subprocess target")));
});
