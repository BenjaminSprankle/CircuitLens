const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ProviderRuntime } = require("../src/providerRuntime");
const { WorkspaceIncrementalCache } = require("../src/incrementalCache");
const { isRelevantConfigChange } = require("../src/languageAdapters");
const { analyzeWorkspace } = require("../src/analyzerRunner");

function makeTempDir(prefix = "cl-v16-p4-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

test("Phase 4: ProviderRuntime caches CallHierarchy & readiness, deduplicates in-flight, tracks reverse-URI deps, and bounds LRU", async (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    "a.js": "import { bFn } from './b'; export function aFn() { return bFn(); }\n",
    "b.js": "export function bFn() { return 42; }\n",
    "c.js": "export function cFn() { return 7; }\n",
  });
  const absA = path.join(root, "a.js");
  const absB = path.join(root, "b.js");
  const absC = path.join(root, "c.js");

  let defCalls = 0;
  let chPrepCalls = 0;
  let chOutCalls = 0;
  let symCalls = 0;

  const mockVscode = {
    Uri: { file: (p) => ({ scheme: "file", fsPath: p, path: p.replace(/\\/g, "/") }) },
    Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    extensions: {
      all: [{ id: "vscode.typescript-language-features", isActive: true }],
      getExtension: (id) => (id === "vscode.typescript-language-features" ? { id, isActive: true } : undefined),
    },
    workspace: { isTrusted: true, textDocuments: [] },
    commands: {
      executeCommand: async (cmd, uriOrItem) => {
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          symCalls += 1;
          return [{ name: "fn", kind: 11, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }];
        }
        if (cmd === "vscode.executeDefinitionProvider") {
          defCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          const targetPath = String(uriOrItem.fsPath || "").endsWith("c.js") ? absC : absB;
          return [{ uri: { scheme: "file", fsPath: targetPath }, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }];
        }
        if (cmd === "vscode.prepareCallHierarchy") {
          chPrepCalls += 1;
          return [{ name: "aFn", kind: 11, uri: { scheme: "file", fsPath: absA }, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } }];
        }
        if (cmd === "vscode.provideOutgoingCalls") {
          chOutCalls += 1;
          return [{ to: { name: "bFn", kind: 11, uri: { scheme: "file", fsPath: absB }, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }, fromRanges: [] }];
        }
        return [];
      },
    },
  };

  const rt = new ProviderRuntime({ vscode: mockVscode, maxCacheEntries: 16 });

  // 1. In-flight deduplication on concurrent definition queries
  const [d1, d2] = await Promise.all([rt.getDefinitionLocations(absA, 0, 20), rt.getDefinitionLocations(absA, 0, 20)]);
  assert.equal(d1.ok, true);
  assert.equal(d2.ok, true);
  assert.equal(defCalls, 1);
  assert.ok(rt.stats.dedupHits >= 1);

  // Cache unrelated C definition
  await rt.getDefinitionLocations(absC, 0, 10);
  assert.equal(defCalls, 2);

  // 2. CallHierarchy prepare + outgoing caching
  const prep1 = await rt.prepareCallHierarchy(absA, 0, 20);
  const prep2 = await rt.prepareCallHierarchy(absA, 0, 20);
  assert.equal(prep1.fromCache, false);
  assert.equal(prep2.fromCache, true);
  assert.equal(chPrepCalls, 1);

  const item = prep1.result[0];
  const out1 = await rt.provideOutgoingCalls(item);
  const out2 = await rt.provideOutgoingCalls(item);
  assert.equal(out1.fromCache, false);
  assert.equal(out2.fromCache, true);
  assert.equal(chOutCalls, 1);

  // 3. Reverse target-URI dependency invalidation: editing B invalidates A's def & ch_out pointing into B, NOT C!
  rt.invalidateUri(absB);
  const dAfterB = await rt.getDefinitionLocations(absA, 0, 20);
  assert.equal(dAfterB.fromCache, false);
  assert.equal(defCalls, 3);
  const outAfterB = await rt.provideOutgoingCalls(item);
  assert.equal(outAfterB.fromCache, false);
  assert.equal(chOutCalls, 2);
  const cStillCached = await rt.getDefinitionLocations(absC, 0, 10);
  assert.equal(cStillCached.fromCache, true);
  assert.equal(defCalls, 3);

  // 4. Readiness caching for "ready", never caching "indexing"
  const rd1 = await rt.evaluateLanguageReadiness("javascript", ["a.js", "b.js"], root, { providerWaitMs: 0 });
  assert.equal(rd1.ready, true);
  const callsAfterRd1 = symCalls;
  const rd2 = await rt.evaluateLanguageReadiness("javascript", ["a.js", "b.js"], root, { providerWaitMs: 0 });
  assert.equal(rd2.ready, true);
  assert.equal(rd2.fromCache, true);
  assert.equal(symCalls, callsAfterRd1);
  assert.ok(rt.stats.readinessHits >= 1);

  // Bounded LRU capacity enforcement
  const tinyRt = new ProviderRuntime({ vscode: mockVscode, maxCacheEntries: 3 });
  for (let i = 0; i < 6; i += 1) {
    await tinyRt.getDefinitionLocations(absA, 0, i);
  }
  assert.equal(tinyRt.cache.size, 3);

  // circuitlens.* config changes trigger readiness/config invalidation
  assert.equal(isRelevantConfigChange({ affectsConfiguration: (s) => s === "circuitlens" }), true);
  assert.equal(isRelevantConfigChange({ affectsConfiguration: (s) => s === "editor" }), false);
});

test("Phase 4: WorkspaceIncrementalCache reuses unchanged files/Python subgraph, respects dirty edits, and invalidates on deletes/configs", async (t) => {
  const root = makeTempDir("cl-v16-p4-inc-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeFiles(root, {
    ".circuitlens.json": JSON.stringify({ webRoots: [{ path: "web", urlPrefix: "/" }] }),
    "web/index.html": '<!doctype html><html><head><link rel="stylesheet" href="/site.css"></head><body><div class="box">Hi</div></body></html>\n',
    "web/site.css": ".box { color: blue; }\n",
    "app/main.js": "export function runApp() { return 10; }\nrunApp();\n",
    "app/helper.ts": "export function helpTs(n: number): number { return n + 1; }\n",
    "java/App.java": "public class App { public static void main(String[] a) {} }\n",
    "py/svc.py": "def compute(x):\n    return x * 2\n",
  });

  const cache = new WorkspaceIncrementalCache({ maxFileEntries: 64, maxConfigEntries: 16, maxGraphEntries: 4 });

  // 1. Cold scan
  const g1 = await analyzeWorkspace(root, { strictProviders: false, incrementalCache: cache });
  assert.equal(g1.files.length, 6);
  assert.equal(cache.stats.fileHits, 0);
  assert.equal(cache.stats.pyGraphMisses, 1);

  // 2. Repeat scan: 100% cache hit on JS/TS/Java/HTML/CSS parses + Python graph + servedRoots config
  const hitsBeforeRepeat = cache.stats.fileHits;
  const g2 = await analyzeWorkspace(root, { strictProviders: false, incrementalCache: cache });
  assert.equal(g2.files.length, 6);
  assert.ok(cache.stats.fileHits - hitsBeforeRepeat >= 5);
  assert.equal(cache.stats.pyGraphHits, 1);
  assert.ok(cache.stats.configHits >= 1);

  // 3. Edit 1 JS file on disk -> Python graph & 4 non-JS files stay cached; only main.js reparses
  const jsAbs = path.join(root, "app/main.js");
  fs.writeFileSync(jsAbs, "export function runApp() { return 99; }\nexport function extraFn() { return 1; }\nrunApp();\n", "utf8");
  const missesBeforeEdit = cache.stats.fileMisses;
  const hitsBeforeEdit = cache.stats.fileHits;
  const g3 = await analyzeWorkspace(root, { strictProviders: false, incrementalCache: cache });
  assert.equal(cache.stats.pyGraphHits, 2, "Unchanged Python graph must be reused when only JS edited");
  assert.ok(cache.stats.fileHits - hitsBeforeEdit >= 4, "Unchanged TS/Java/HTML/CSS files must stay cached");
  assert.equal(cache.stats.fileMisses - missesBeforeEdit, 1, "Only edited JS file should reparse");
  const editedJs = g3.files.find((f) => f.id === "app/main.js");
  assert.ok(editedJs.callables.some((c) => c.name === "extraFn"));

  // 4. Dirty unsaved in-memory edit via vscode.workspace.textDocuments must bypass stale disk mtime
  const dirtyVscode = {
    workspace: {
      textDocuments: [
        {
          uri: { scheme: "file", fsPath: jsAbs },
          version: 7,
          isDirty: true,
          getText: () => "export function unsavedFn() { return 123; }\n",
        },
      ],
    },
  };
  cache.invalidateUri(jsAbs);
  const gDirty = await analyzeWorkspace(root, { strictProviders: false, incrementalCache: cache, vscode: dirtyVscode });
  const dirtyJs = gDirty.files.find((f) => f.id === "app/main.js");
  assert.ok(dirtyJs.callables.some((c) => c.name === "unsavedFn"));

  // 5. Delete a file + invalidateUri -> removed cleanly from graph
  const tsAbs = path.join(root, "app/helper.ts");
  fs.unlinkSync(tsAbs);
  cache.invalidateUri(tsAbs);
  const gAfterDel = await analyzeWorkspace(root, { strictProviders: false, incrementalCache: cache });
  assert.equal(gAfterDel.files.some((f) => f.id === "app/helper.ts"), false);

  // 6. Config file invalidation
  const cfgHitsBefore = cache.stats.configHits;
  cache.invalidateUri(path.join(root, ".circuitlens.json"));
  await analyzeWorkspace(root, { strictProviders: false, incrementalCache: cache });
  assert.equal(cache.stats.configHits, cfgHitsBefore, "Editing .circuitlens.json must invalidate configCache");

  // 7. Bounded LRU check on WorkspaceIncrementalCache
  const tinyCache = new WorkspaceIncrementalCache({ maxFileEntries: 3 });
  for (let i = 0; i < 6; i += 1) {
    const p = path.join(root, `extra_${i}.js`);
    fs.writeFileSync(p, `export const v${i} = ${i};\n`, "utf8");
    tinyCache.getParsedFile("js", p, "k", { parseFn: (txt) => ({ len: txt.length }) });
  }
  assert.equal(tinyCache.fileCache.size, 3);
  assert.ok(tinyCache.stats.fileEvictions >= 3);
});
