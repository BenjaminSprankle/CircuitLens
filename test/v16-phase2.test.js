const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { discoverServedRoots, resolveWebPathWithRoots } = require("../src/webRootResolver");
const { analyzeWorkspace } = require("../src/analyzerRunner");
const { parseWithTypeScriptAst, loadTypeScriptCompiler } = require("../src/tsAstHelper");
const { parseJsFile } = require("../src/jsParser");

function makeTempDir(prefix = "cl-v16-p2-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

test("Phase 2: nested served roots resolve root-relative, relative, Vite config, JS/TS module & nav links", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    "apps/web/vite.config.ts": `
      import { defineConfig } from "vite";
      export default defineConfig({
        base: "/web/",
        root: "src",
        publicDir: "../public",
      });
    `,
    "apps/web/src/index.html": [
      "<!doctype html><html><head>",
      '<link rel="stylesheet" href="/web/styles/main.css">',
      '<script type="module" src="/web/app/boot.ts"></script>',
      "</head><body>",
      '<a href="/web/about.html">About</a>',
      '<a href="/web/docs">Docs</a>',
      '<a href="./local/sub.html">Local</a>',
      '<a href="https://example.com/ext.html">Remote</a>',
      '<a href="//cdn.example.com/proto.css">ProtoRel</a>',
      "</body></html>",
    ].join("\n"),
    "apps/web/src/local/sub.html": "<html><body>Sub</body></html>\n",
    "apps/web/public/about.html": "<html><body>About</body></html>\n",
    "apps/web/public/docs/index.html": "<html><body>Docs Index</body></html>\n",
    "apps/web/public/popup.html": "<html><body>Popup</body></html>\n",
    "apps/web/src/styles/main.css": '@import "/web/styles/tokens.css";\nbody { color: #111; }\n',
    "apps/web/src/styles/tokens.css": ":root { --bg: #fff; }\n",
    "apps/web/src/app/boot.ts": [
      'import { helper } from "/web/app/helper";',
      "export function go(): void {",
      "  helper();",
      '  window.location = "/web/about.html";',
      '  location.assign("/web/docs");',
      '  window.open("/web/popup.html");',
      '  history.pushState({}, "", "./local/sub.html");',
      '  const location = { href: "/web/should-not-link.html" };',
      '  location.href = "/web/about.html";',
      "  const dyn = '/web/about';",
      "  window.location.href = `${dyn}.html`;",
      "}",
    ].join("\n"),
    "apps/web/src/app/helper.ts": "export function helper(): number { return 1; }\n",
    "apps/web/src/app/NavCard.tsx": [
      "export function NavCard() {",
      '  return <a href="/web/about.html">Card</a>;',
      "}",
    ].join("\n"),
    // Unrelated nested file to ensure zero basename guessing
    "other/zone/only_nested.js": "export const x = 1;\n",
    "other/secret.html": "<html><body>Secret</body></html>\n",
  });

  const graph = await analyzeWorkspace(root, { strictProviders: false });

  // Vite config produced root & publicDir under /web
  const served = graph.webStatus?.servedRoots || [];
  assert.ok(served.some((r) => r.fsRoot === "apps/web/src" && r.urlPrefix === "/web"));
  assert.ok(served.some((r) => r.fsRoot === "apps/web/public" && r.urlPrefix === "/web"));

  const wsEdges = graph.workspaceEdges || [];
  const hasEdge = (src, tgt, kind) =>
    wsEdges.some((e) => e.source === src && e.target === tgt && e.kind === kind);

  // HTML -> CSS, Script, Nav
  assert.ok(hasEdge("apps/web/src/index.html", "apps/web/src/styles/main.css", "stylesheet"));
  assert.ok(hasEdge("apps/web/src/index.html", "apps/web/src/app/boot.ts", "script_ref"));
  assert.ok(hasEdge("apps/web/src/index.html", "apps/web/public/about.html", "navigation"));
  assert.ok(hasEdge("apps/web/src/index.html", "apps/web/public/docs/index.html", "navigation"));
  assert.ok(hasEdge("apps/web/src/index.html", "apps/web/src/local/sub.html", "navigation"));

  // CSS @import root-relative
  assert.ok(hasEdge("apps/web/src/styles/main.css", "apps/web/src/styles/tokens.css", "css_import"));

  // TS root-relative import
  assert.ok(hasEdge("apps/web/src/app/boot.ts", "apps/web/src/app/helper.ts", "import"));

  // TS/TSX navigation -> HTML
  assert.ok(hasEdge("apps/web/src/app/boot.ts", "apps/web/public/about.html", "navigation"));
  assert.ok(hasEdge("apps/web/src/app/boot.ts", "apps/web/public/docs/index.html", "navigation"));
  assert.ok(hasEdge("apps/web/src/app/boot.ts", "apps/web/public/popup.html", "navigation"));
  assert.ok(hasEdge("apps/web/src/app/NavCard.tsx", "apps/web/public/about.html", "navigation"));

  // Verify shadowed `const location` and template `${dyn}.html` were NOT extracted in boot.ts
  const bootFile = graph.files.find((f) => f.id === "apps/web/src/app/boot.ts");
  assert.ok(bootFile);
  assert.ok(!bootFile.webNavRefs.some((r) => r.rawTarget.includes("should-not-link")));
  assert.ok(!bootFile.webNavRefs.some((r) => r.rawTarget.includes("${dyn}")));
  assert.equal(
    bootFile.webNavRefs.filter((r) => r.rawTarget === "/web/about.html").length,
    1,
    "Shadowed location.href inside go() must not emit a duplicate nav ref"
  );

  // Check remote & missing URLs do not create bogus workspace edges
  assert.ok(!wsEdges.some((e) => e.target === "other/secret.html" || e.target === "other/zone/only_nested.js"));
});

test("Phase 2: multi-root monorepo resolves unambiguous owning root and rejects ambiguous/traversal/escaped roots", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    ".circuitlens.json": JSON.stringify({
      webRoots: [
        { path: "apps/portal/public", urlPrefix: "/" },
        { path: "apps/admin/public", urlPrefix: "/" },
        "../outside-escape",
        "/abs/not-allowed",
      ],
    }),
    "apps/portal/public/index.html": '<link rel="stylesheet" href="/css/theme.css"><a href="../secret.html">Esc</a>\n',
    "apps/portal/public/css/theme.css": "body { color: blue; }\n",
    "apps/portal/secret.html": "<html><body>Outside served root</body></html>\n",
    "apps/admin/public/index.html": '<link rel="stylesheet" href="/css/theme.css"><a href="/../../etc/passwd">Up</a>\n',
    "apps/admin/public/css/theme.css": "body { color: red; }\n",
    // File outside both served roots linking ambiguous /css/theme.css
    "shared/preview.html": '<link rel="stylesheet" href="/css/theme.css">\n',
  });

  const ctx = discoverServedRoots(root);
  assert.equal(ctx.roots.length, 2);
  assert.equal(ctx.rejectedRoots.length, 2);

  const graph = await analyzeWorkspace(root, { strictProviders: false });
  const wsEdges = graph.workspaceEdges || [];

  // Unambiguous within owning root
  assert.ok(wsEdges.some((e) => e.source === "apps/portal/public/index.html" && e.target === "apps/portal/public/css/theme.css"));
  assert.ok(wsEdges.some((e) => e.source === "apps/admin/public/index.html" && e.target === "apps/admin/public/css/theme.css"));

  // Served-root containment: ../secret.html from apps/portal/public/index.html blocked!
  assert.ok(!wsEdges.some((e) => e.target === "apps/portal/secret.html"));
  const portalFile = graph.files.find((f) => f.id === "apps/portal/public/index.html");
  const escLink = (portalFile.webMeta?.resourceCoverage?.items || []).find((l) => l.rawTarget === "../secret.html");
  assert.ok(escLink && escLink.status === "unresolved");

  // Traversal /../../etc/passwd blocked!
  const adminFile = graph.files.find((f) => f.id === "apps/admin/public/index.html");
  const upLink = (adminFile.webMeta?.resourceCoverage?.items || []).find((l) => l.rawTarget.includes("etc/passwd"));
  assert.ok(upLink && upLink.status === "unresolved");

  // Ambiguous /css/theme.css from shared/preview.html must NOT pick a candidate at random
  assert.ok(!wsEdges.some((e) => e.source === "shared/preview.html"));
  const previewTargets = new Set(["apps/portal/public/css/theme.css", "apps/admin/public/css/theme.css"]);
  const ambigRes = resolveWebPathWithRoots(
    "shared/preview.html",
    "/css/theme.css",
    previewTargets,
    new Map(Array.from(previewTargets).map((x) => [x.toLowerCase(), x])),
    ctx
  );
  assert.equal(ambigRes.status, "unresolved");
  assert.equal(ambigRes.ambiguous, true);
  assert.deepEqual(ambigRes.candidates, ["apps/admin/public/css/theme.css", "apps/portal/public/css/theme.css"]);
});

test("Phase 2: Python StaticFiles and Express express.static mounts enrich web resolution and honor disabled providers", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    "backend/server.py": [
      "from pathlib import Path",
      "from fastapi import FastAPI",
      "from fastapi.staticfiles import StaticFiles",
      "app = FastAPI()",
      'DIST_DIR = Path(__file__).resolve().parent / "webdist"',
      'app.mount("/portal", StaticFiles(directory=DIST_DIR), name="portal")',
    ].join("\n"),
    "backend/webdist/index.html": '<link rel="stylesheet" href="/portal/site.css"><script src="/admin/widget.js"></script>\n',
    "backend/webdist/site.css": "body { margin: 0; }\n",
    "node_srv/app.js": [
      'const path = require("path");',
      'const express = require("express");',
      "const app = express();",
      'app.use("/admin", express.static(path.join(__dirname, "public")));',
    ].join("\n"),
    "node_srv/public/widget.js": [
      "export function initWidget() {",
      '  window.location = "/portal/index.html";',
      "}",
    ].join("\n"),
  });

  const graph = await analyzeWorkspace(root, { strictProviders: false });
  assert.ok(
    graph.workspaceEdges.some(
      (e) => e.source === "backend/webdist/index.html" && e.target === "backend/webdist/site.css" && e.kind === "stylesheet"
    )
  );
  assert.ok(
    graph.workspaceEdges.some(
      (e) => e.source === "backend/webdist/index.html" && e.target === "node_srv/public/widget.js" && e.kind === "script_ref"
    )
  );
  assert.ok(
    graph.workspaceEdges.some(
      (e) => e.source === "node_srv/public/widget.js" && e.target === "backend/webdist/index.html" && e.kind === "navigation"
    )
  );

  // Also test fallback parser when TypeScript parser is disabled
  const parsedFallback = parseJsFile("node_srv/public/widget.js", fs.readFileSync(path.join(root, "node_srv/public/widget.js"), "utf8"), {
    forceFallbackParser: true,
  });
  assert.equal(parsedFallback.webNavRefs.length, 1);
  assert.equal(parsedFallback.webNavRefs[0].rawTarget, "/portal/index.html");

  const ts = loadTypeScriptCompiler({});
  if (ts) {
    const parsedTs = parseWithTypeScriptAst(ts, "node_srv/app.js", fs.readFileSync(path.join(root, "node_srv/app.js"), "utf8"));
    assert.equal(parsedTs.servedMounts.length, 1);
    assert.equal(parsedTs.servedMounts[0].fsDir, "node_srv/public");
    assert.equal(parsedTs.servedMounts[0].urlPrefix, "/admin");
  }

  // Disabled Python + JavaScript providers must NOT leak their StaticFiles/express.static mounts into web resolution
  const gatedVscode = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }],
      getConfiguration: (section) => ({
        get: (key, defVal) => {
          if (section === "python" && key === "languageServer") return "None";
          return defVal;
        },
      }),
    },
    extensions: {
      all: [
        { id: "vscode.html-language-features", isActive: true },
        { id: "vscode.css-language-features", isActive: true },
      ],
      getExtension: (id) =>
        id === "vscode.html-language-features" || id === "vscode.css-language-features"
          ? { id, isActive: true }
          : undefined,
    },
    SymbolKind: { Function: 11, Class: 4, File: 0 },
    commands: {
      executeCommand: async (cmd, uri) => {
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          const fp = String(uri?.fsPath || uri || "").toLowerCase();
          if (fp.endsWith(".html") || fp.endsWith(".css")) {
            return [{ name: "root", kind: 0, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, children: [] }];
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
  assert.deepEqual(gatedGraph.languages, ["html", "css"]);
  assert.equal((gatedGraph.workspaceEdges || []).length, 0);
  assert.equal((gatedGraph.webStatus?.servedRoots || []).length, 0);
});
