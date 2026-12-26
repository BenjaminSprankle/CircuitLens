const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");

const { analyzeWorkspace, inspectWorkspaceFile } = require("../src/analyzerRunner");
const { detectFileLanguage, discoverWorkspaceFiles } = require("../src/languageRouter");
const { LiveDiagnosticsManager } = require("../src/liveDiagnostics");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough, buildFunctionWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFiles(root, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function createDifficultJsFixture(trapFilePath) {
  const escTrap = trapFilePath.replace(/\\/g, "\\\\");
  return {
    "package.json": JSON.stringify({
      name: "difficult-js-fixture",
      type: "module",
      imports: {
        "#core/*": "./src/core/*.mjs",
      },
    }, null, 2),
    "jsconfig.json": JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: {
          "@svc/*": ["src/services/*"],
        },
      },
    }, null, 2),
    "packages/kit/package.json": JSON.stringify({
      name: "@pulse/kit",
      type: "module",
      exports: {
        ".": "./index.mjs",
        "./fmt": "./fmt.mjs",
      },
    }, null, 2),
    "packages/kit/index.mjs": [
      'import { formatPacket } from "./fmt.mjs";',
      "export function buildKitHeader(name) {",
      "  return formatPacket(name);",
      "}",
    ].join("\n"),
    "packages/kit/fmt.mjs": [
      "export function formatPacket(tag) {",
      '  return `[${String(tag).toUpperCase()}]`;',
      "}",
    ].join("\n"),
    "src/core/math.mjs": [
      "export class Accumulator {",
      "  constructor(seed) { this.seed = seed; }",
      "  addBias(v) { return this.#scale(v + this.seed); }",
      "  #scale(n) { return n * 2; }",
      "}",
      "export function computeScore(val) {",
      "  if (val > 10) {",
      "    return val * 3;",
      "  } else {",
      "    return val + 1;",
      "  }",
      "}",
    ].join("\n"),
    "src/core/utils.mjs": [
      "export function clampReading(x) { return Math.max(0, Math.min(100, x)); }",
      "export default function summarize(n) { return clampReading(n); }",
    ].join("\n"),
    "src/barrel.mjs": [
      'export { computeScore as scoreReading, Accumulator } from "#core/math";',
      'export * as utilsNs from "./core/utils.mjs";',
    ].join("\n"),
    "src/services/runner.js": [
      'import DefaultSummary from "../core/utils.mjs";',
      'import { scoreReading as aliasedScore, Accumulator, utilsNs } from "../barrel.mjs";',
      'import { formatPacket } from "@pulse/kit/fmt";',
      'import { debounce } from "@vendor/toolkit";',
      'import fs from "node:fs";',
      "// Decoy comment: import { fake } from '../decoy.js';",
      'const decoyRegex = /import\\s+x\\s+from\\s+"decoy"/g;',
      'const decoyTemplate = `not a real import("./decoy.js") ${formatPacket("ok")}`;',
      "",
      "export async function runService(input, callback, mode, handlers) {",
      "  const acc = new Accumulator(4);",
      "  const biased = acc.addBias(input);",
      "  const shadowed = (aliasedScore) => aliasedScore + 1;",
      "  try {",
      "    const s = aliasedScore(biased);",
      "    const clamped = DefaultSummary(utilsNs.clampReading(s));",
      "    const factoryObj = makeDynamicTarget();",
      "    const fromProvider = factoryObj.computeRemote(clamped);",
      "    if (mode === 'dynamic') {",
      "      handlers[mode](fromProvider);",
      '      await import("./missing_dynamic_target.js");',
      "      await import(mode);",
      "    }",
      "    callback(fromProvider);",
      "    mysteryUnresolved(clamped);",
      "    return shadowed(clamped);",
      "  } catch (err) {",
      "    console.error(err);",
      "    return 0;",
      "  }",
      "}",
      "function makeDynamicTarget() { return { computeRemote: (v) => v }; }",
    ].join("\n"),
    "src/legacy/parser.cjs": [
      'const path = require("node:path");',
      'const { computeScore: cjsScore } = require("#core/math");',
      "function parseLegacyLine(raw) {",
      "  return cjsScore(Number(raw || 0));",
      "}",
      "class LegacyFormatter {",
      "  render(v) { return String(v); }",
      "}",
      "module.exports = { parseLegacyLine, LegacyFormatter };",
    ].join("\n"),
    "src/legacy/direct_export.cjs": [
      "module.exports = function directCjsFn(x) { return x + 5; };",
    ].join("\n"),
    "src/app_entry.cjs": [
      `const trap = require("fs"); /* trap must never run: ${escTrap} */`,
      'const { parseLegacyLine: decodeLegacy, LegacyFormatter } = require("./legacy/parser.cjs");',
      'const directFn = require("./legacy/direct_export.cjs");',
      'const { runService } = require("@svc/runner");',
      'const missing = require("./nonexistent_local.cjs");',
      'const escaped = require("../../outside_secret.js");',
      "function boot(arg, dynMod) {",
      "  const fmt = new LegacyFormatter();",
      "  const val = directFn(decodeLegacy(arg));",
      "  const out = fmt.render(val);",
      "  require(dynMod);",
      '  eval("1 + 1");',
      "  return runService(out, () => {}, 'ok', {});",
      "}",
      "if (require.main === module) {",
      '  boot("42", "./x");',
      "}",
    ].join("\n"),
    "src/cycle_a.mjs": [
      'import { stepB } from "./cycle_b.mjs";',
      "export function stepA(n) { return n <= 0 ? 0 : stepB(n - 1); }",
    ].join("\n"),
    "src/cycle_b.mjs": [
      'import { stepA } from "./cycle_a.mjs";',
      "export function stepB(n) { return n <= 0 ? 1 : stepA(n - 1); }",
    ].join("\n"),
    "src/decoy.js": [
      "export function fake() { return -1; }",
    ].join("\n"),
  };
}

function createFakeJsVscode(rootDir, mode = "full") {
  const isTrusted = mode !== "untrusted";
  const makePos = (line, character) => ({ line, character });
  const makeUri = (rel) => ({ scheme: "file", fsPath: path.join(rootDir, rel) });

  return {
    SymbolKind: { Namespace: 2, Class: 4, Method: 5, Constructor: 8, Function: 11 },
    workspace: { isTrusted },
    extensions: {
      getExtension(id) {
        if (id === "vscode.typescript-language-features") {
          return { id, isActive: isTrusted, async activate() {} };
        }
        return null;
      },
    },
    commands: {
      async executeCommand(cmd, uriOrItem, pos) {
        if (!isTrusted) return [];
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          const rel = path.relative(rootDir, uriOrItem.fsPath).replace(/\\/g, "/");
          if (rel === "src/services/runner.js") {
            return [
              {
                name: "runService",
                kind: 11,
                range: { start: makePos(9, 0), end: makePos(29, 1) },
                selectionRange: { start: makePos(9, 22), end: makePos(9, 32) },
              },
            ];
          }
          return [];
        }
        if (cmd === "vscode.executeDefinitionProvider") {
          const rel = path.relative(rootDir, uriOrItem.fsPath).replace(/\\/g, "/");
          const line1 = pos.line + 1;
          if (rel === "src/services/runner.js") {
            const text = fs.readFileSync(uriOrItem.fsPath, "utf8").split(/\r?\n/)[pos.line] || "";
            if (text.includes("computeRemote")) {
              return [{
                targetUri: makeUri("src/core/math.mjs"),
                targetRange: { start: makePos(5, 0), end: makePos(11, 1) },
                targetSelectionRange: { start: makePos(5, 16), end: makePos(5, 28) },
              }];
            }
            if (text.includes("console.error")) {
              return [{
                targetUri: { scheme: "file", fsPath: path.join(os.tmpdir(), "lib.dom.d.ts") },
                targetRange: { start: makePos(1, 0), end: makePos(1, 10) },
              }];
            }
          }
          return [];
        }
        if (cmd === "vscode.prepareCallHierarchy") {
          const rel = path.relative(rootDir, uriOrItem.fsPath).replace(/\\/g, "/");
          if (rel === "src/app_entry.cjs") {
            return [{ name: "boot", uri: uriOrItem, range: { start: makePos(6, 0), end: makePos(13, 1) }, selectionRange: { start: makePos(6, 9), end: makePos(6, 13) } }];
          }
          return [];
        }
        if (cmd === "vscode.provideOutgoingCalls") {
          if (uriOrItem.name === "boot") {
            return [{
              to: {
                name: "buildKitHeader",
                uri: makeUri("packages/kit/index.mjs"),
                range: { start: makePos(1, 0), end: makePos(3, 1) },
                selectionRange: { start: makePos(1, 16), end: makePos(1, 30) },
              },
              fromRanges: [{ start: makePos(7, 2), end: makePos(7, 10) }],
            }];
          }
          return [];
        }
        return [];
      },
    },
  };
}

test("JS language router supports .js/.mjs/.cjs and prioritizes active JS file", () => {
  assert.equal(detectFileLanguage("a/b.js"), "javascript");
  assert.equal(detectFileLanguage("a/b.mjs"), "javascript");
  assert.equal(detectFileLanguage("a/b.cjs"), "javascript");
  assert.equal(detectFileLanguage("a/unknown.txt", { languageId: "javascript" }), "javascript");
});

test("difficult standalone JS/MJS/CJS fixture: aliases, scoped pkg, re-exports, CJS, cycles, dynamic/unknown, provider & untrusted fallback", async () => {
  const dir = makeTempDir("cl-js-difficult-");
  const outsideDir = makeTempDir("cl-js-outside-");
  const trapFile = path.join(dir, "TRAP_RAN.txt");
  try {
    writeFiles(outsideDir, { "outside_secret.js": "export function secret() {}\n" });
    writeFiles(dir, createDifficultJsFixture(trapFile));

    // 1. Offline static analysis (no VS Code provider)
    const graphOffline = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      pythonPath: "nonexistent-python-should-not-run",
    });
    assert.deepEqual(graphOffline.languages, ["javascript"]);
    assert.equal(graphOffline.executedTargetCode, false);
    assert.equal(fs.existsSync(trapFile), false, "Must never execute scanned JS code");

    const wsEdges = graphOffline.workspaceEdges;
    const hasEdge = (kind, src, tgt) => wsEdges.some((e) => e.kind === kind && e.source === src && e.target === tgt);

    // Scoped & aliased imports + re-exports + CJS
    assert.ok(hasEdge("import", "src/barrel.mjs", "src/core/math.mjs"), "#core/* subpath alias");
    assert.ok(hasEdge("import", "src/barrel.mjs", "src/core/utils.mjs"), "export * as ns");
    assert.ok(hasEdge("import", "src/services/runner.js", "src/barrel.mjs"));
    assert.ok(hasEdge("import", "src/services/runner.js", "packages/kit/fmt.mjs"), "@pulse/kit/fmt scoped pkg export");
    assert.ok(hasEdge("import", "src/app_entry.cjs", "src/legacy/parser.cjs"), "CJS destructured require");
    assert.ok(hasEdge("import", "src/app_entry.cjs", "src/legacy/direct_export.cjs"), "CJS default function require");
    assert.ok(hasEdge("import", "src/app_entry.cjs", "src/services/runner.js"), "@svc/runner jsconfig path alias");
    assert.ok(hasEdge("import", "src/legacy/parser.cjs", "src/core/math.mjs"), "CJS #core/* subpath alias");

    // Cross-file calls resolved through aliases, barrel re-exports, classes, namespaces, and CJS
    assert.ok(hasEdge("call", "src/services/runner.js", "src/core/math.mjs"), "aliasedScore + Accumulator.addBias via barrel");
    assert.ok(hasEdge("call", "src/services/runner.js", "src/core/utils.mjs"), "DefaultSummary + utilsNs.clampReading");
    assert.ok(hasEdge("call", "src/services/runner.js", "packages/kit/fmt.mjs"), "formatPacket via scoped pkg");
    assert.ok(hasEdge("call", "src/app_entry.cjs", "src/legacy/parser.cjs"), "decodeLegacy + LegacyFormatter.render");
    assert.ok(hasEdge("call", "src/app_entry.cjs", "src/legacy/direct_export.cjs"), "directFn()");
    assert.ok(hasEdge("call", "src/app_entry.cjs", "src/services/runner.js"), "runService() via @svc alias");
    assert.ok(hasEdge("call", "src/legacy/parser.cjs", "src/core/math.mjs"), "cjsScore()");

    // Decoys & escaping blocked
    assert.equal(wsEdges.some((e) => e.target === "src/decoy.js"), false, "Comment/regex/template decoys ignored");
    assert.equal(wsEdges.some((e) => e.target.includes("outside_secret")), false, "Escaping path blocked");

    // Import cycles detected safely without crash
    assert.ok(hasEdge("import", "src/cycle_a.mjs", "src/cycle_b.mjs"));
    assert.ok(hasEdge("import", "src/cycle_b.mjs", "src/cycle_a.mjs"));
    assert.ok(graphOffline.providerNotices.some((n) => /cycle/i.test(n.message)));

    // Runner checks: shadowing, external vs unresolved vs dynamic
    const runnerFile = graphOffline.files.find((f) => f.id === "src/services/runner.js");
    const runServiceDef = graphOffline.hierarchy.definitions.find((d) => d.file === "src/services/runner.js" && d.name === "runService");
    assert.ok(runServiceDef);
    // In offline mode, factoryObj.computeRemote() & mysteryUnresolved() are unresolved; callback(), handlers[mode](), import(...) are dynamic; shadowed(clamped) is local call (NOT external barrel!)
    assert.ok(runnerFile.unknownCalls.some((u) => u.target.includes("computeRemote") && u.category === "unresolved"));
    assert.ok(runnerFile.unknownCalls.some((u) => u.target.includes("mysteryUnresolved") && u.category === "unresolved"));
    assert.ok(runnerFile.unknownCalls.some((u) => u.target.includes("callback") && u.category === "dynamic"));
    assert.ok(runnerFile.unknownCalls.some((u) => u.category === "dynamic" && /computed|handlers/.test(u.expression)));
    assert.ok(runnerFile.unknownCalls.some((u) => u.category === "unresolved" && /missing_dynamic_target/.test(u.expression)));
    assert.ok(runnerFile.unknownCalls.some((u) => u.category === "dynamic" && /import\(mode\)/.test(u.expression)));

    // External scoped pkg (@vendor/toolkit) & node:fs are external, NOT unresolved
    const extInputs = runnerFile.internal.inputs.filter((i) => i.status === "external").map((i) => i.module);
    assert.ok(extInputs.includes("@vendor/toolkit") && extInputs.includes("node:fs"));

    // App entry missing & escaped imports are unresolved
    const entryFile = graphOffline.files.find((f) => f.id === "src/app_entry.cjs");
    assert.equal(entryFile.entryInfo.kind, "main_guard");
    assert.equal(entryFile.metrics.unresolvedImports, 2, "nonexistent_local.cjs + ../../outside_secret.js");
    assert.ok(entryFile.unknownCalls.some((u) => u.category === "dynamic" && /require\(/.test(u.expression)));
    assert.ok(entryFile.unknownCalls.some((u) => u.category === "dynamic" && /eval\(/.test(u.expression)));

    // 2. Adaptive VS Code JS provider enrichment resolves computeRemote + adds CallHierarchy call
    const graphProvider = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: createFakeJsVscode(dir, "full"),
    });
    assert.equal(graphProvider.jsStatus.state, "ready");
    assert.equal(graphProvider.analysisMode, "js-static+provider");
    const runnerProv = graphProvider.files.find((f) => f.id === "src/services/runner.js");
    assert.equal(runnerProv.unknownCalls.some((u) => u.target.includes("computeRemote")), false, "Provider upgraded computeRemote to resolved");
    assert.ok(graphProvider.workspaceEdges.some((e) => e.kind === "call" && e.source === "src/app_entry.cjs" && e.target === "packages/kit/index.mjs"), "CallHierarchy added buildKitHeader call");

    // 3. Untrusted / Restricted Mode fallback
    const graphUntrusted = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: createFakeJsVscode(dir, "untrusted"),
    });
    assert.equal(graphUntrusted.jsStatus.state, "partial");
    assert.ok(graphUntrusted.providerNotices.some((n) => /Restricted Mode/i.test(n.message)));
    assert.ok(graphUntrusted.workspaceEdges.length > 0, "Local static JS analysis still works in Restricted Mode");

    // 4. Three walkthrough levels (Beginner, Developer, Expert) at workspace, file, and callable layers
    const runCallable = runnerProv.callables.find((c) => c.name === "runService");
    assert.ok(runCallable);
    for (const lvl of ["beginner", "developer", "expert"]) {
      const wsTour = buildWalkthrough(graphProvider, { mode: "quick", level: lvl });
      assert.ok(wsTour.length >= 3);
      assert.ok(wsTour.some((s) => /JavaScript/i.test(JSON.stringify(s))));
      const fileTour = buildFileWalkthrough(runnerProv, null, { level: lvl, graph: graphProvider });
      assert.ok(fileTour.length >= 3);
      const fnTour = buildFunctionWalkthrough(runnerProv, runCallable.id, graphProvider, { level: lvl });
      assert.ok(fnTour.length >= 2);
      assert.equal(JSON.stringify(fnTour).includes("Python's built-in"), false, "Must not claim Python built-in for JS");
    }

    // 5. Live JS Diagnostics + pwa-node DAP exception + exact line/column jump
    const nav = new NavigationState(graphProvider);
    const patches = [];
    const mgr = new LiveDiagnosticsManager({ vscode: { languages: { getDiagnostics: () => [] } }, coalesceMs: 0, onPatch: (p) => patches.push(p) });
    mgr.attachGraph(graphProvider, nav, 1);

    const tracker = mgr.createTrackerForSession({ id: "js-dbg-1", type: "pwa-node" });
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1, description: "Paused on exception" } });
    tracker.onWillReceiveMessage({ type: "request", seq: 11, command: "stackTrace", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 11,
      command: "stackTrace",
      success: true,
      body: { stackFrames: [{ name: "runService", source: { path: path.join(dir, "src/services/runner.js") }, line: 24, column: 5 }] },
    });
    tracker.onWillReceiveMessage({ type: "request", seq: 12, command: "exceptionInfo", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 12,
      command: "exceptionInfo",
      success: true,
      body: { exceptionId: "TypeError", description: "Cannot invoke undefined" },
    });
    await new Promise((r) => setTimeout(r, 30));
    const dbgDiags = patches.at(-1)?.changedFiles?.["src/services/runner.js"] || [];
    assert.equal(dbgDiags.length, 1);
    assert.equal(dbgDiags[0].originKind, "debugger");
    assert.equal(dbgDiags[0].adapterType, "pwa-node");
    assert.equal(dbgDiags[0].origin.id, runCallable.id);

    tracker.onDidSendMessage({ type: "event", event: "continued", body: { threadId: 1, allThreadsContinued: true } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(patches.at(-1).changedFiles["src/services/runner.js"], []);
    mgr.setPanelInactive();

    const loc = nav.resolveSourceLocation("src/services/runner.js", 24, 5);
    assert.equal(loc.ok, true);
    assert.equal(loc.line, 24);
    assert.equal(loc.column, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("JS file cap, omitted inspection, token cap, and 50x repeat scan memory & timing bounds", async () => {
  const dir = makeTempDir("cl-js-scale-");
  try {
    const files = {};
    for (let i = 0; i < 12; i += 1) {
      const prev = i > 0 ? `import { fn${i - 1} } from "./m${String(i - 1).padStart(2, "0")}.mjs";\n` : "";
      const call = i > 0 ? `fn${i - 1}(x)` : "x + 1";
      files[`src/m${String(i).padStart(2, "0")}.mjs`] = `${prev}export function fn${i}(x) { return ${call}; }\n`;
    }
    writeFiles(dir, files);

    const cappedGraph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, maxFiles: 5 });
    assert.equal(cappedGraph.truncated, true);
    assert.equal(cappedGraph.files.length, 5);
    assert.equal(cappedGraph.totalDiscoveredFiles, 12);
    assert.equal(cappedGraph.omittedFiles.length, 7);

    const inspectedOmitted = await inspectWorkspaceFile(dir, "src/m11.mjs", { forOmitted: true });
    assert.equal(inspectedOmitted.fileId, "src/m11.mjs");
    assert.equal(inspectedOmitted.file.callables[0].name, "fn11");

    // Token cap test
    const bigTokensGraph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, maxJsTokens: 5 });
    assert.ok(bigTokensGraph.caps.jsTokensCappedFiles.length > 0);
    assert.ok(bigTokensGraph.providerNotices.some((n) => /token cap/i.test(n.message)));

    // 50x repeat scans: timing & heap growth bounded
    const mem0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    for (let r = 0; r < 50; r += 1) {
      const g = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
      assert.equal(g.files.length, 12);
    }
    const elapsedMs = performance.now() - t0;
    const memDeltaMb = (process.memoryUsage().heapUsed - mem0) / (1024 * 1024);
    assert.ok(elapsedMs < 15000, `50 JS scans took too long: ${elapsedMs.toFixed(1)}ms`);
    assert.ok(memDeltaMb < 80, `Heap grew too much across 50 JS scans: ${memDeltaMb.toFixed(1)}MB`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "real headless Edge renders JS Simple/Detailed modes, white '?' unknown wires Detailed only, Hierarchy cycle/UNKNOWN, and walkthrough",
  { skip: !fs.existsSync(EDGE_PATH) ? "Microsoft Edge not installed" : false },
  async () => {
    const dir = makeTempDir("cl-js-edge-");
    const edgeDir = makeTempDir("cl-js-edge-prof-");
    try {
      writeFiles(dir, createDifficultJsFixture(path.join(dir, "TRAP.txt")));
      const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
      const nonce = "jsedge12";
      const mediaUri = (name) => pathToFileURL(path.join(EXTENSION_ROOT, "media", name)).href;
      let html = buildWebviewHtml({
        cspSource: "'self'",
        styleUri: mediaUri("circuit.css"),
        layoutUri: mediaUri("layout.js"),
        traceUri: mediaUri("dataflowTrace.js"),
        presentationUri: mediaUri("presentation.js"),
        scriptUri: mediaUri("circuit.js"),
        nonce,
      });
      html = html.replace(
        `<script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`,
        `<script nonce="${nonce}">window.__posted=[]; window.acquireVsCodeApi=()=>({postMessage:m=>window.__posted.push(m),getState:()=>null,setState:()=>{}});</script>
         <script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`
      );
      const payload = {
        type: "graphData",
        experienceLevel: "beginner",
        wireMode: "simple",
        graph,
        navigation: new NavigationState(graph).getSnapshot(),
        walkthrough: buildWalkthrough(graph, { mode: "quick", level: "beginner" }),
      };
      html = html.replace("</body>", `<script nonce="${nonce}">
window.addEventListener("load", () => setTimeout(() => {
  const out = {};
  window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(payload).replace(/</g, "\\u003c")} }));
  const simpleUnknownNodes = Array.from(document.querySelectorAll("#circuit-svg .unknown-wire-group"));
  out.simpleUnknownDisplayNone = simpleUnknownNodes.every((el) => getComputedStyle(el).display === "none");
  out.heading = document.getElementById("location-heading")?.textContent || "";
  out.chips = document.querySelectorAll("#circuit-svg .chip-group").length;

  document.getElementById("btn-view").click();
  document.getElementById("btn-wire-mode").click();
  out.detailedUnknownVisible = Array.from(document.querySelectorAll("#circuit-svg .unknown-wire-group")).some((el) => getComputedStyle(el).display !== "none");

  const firstUnknown = document.querySelector("#circuit-svg .unknown-wire-group");
  if (firstUnknown) firstUnknown.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  out.unknownInspectorText = document.getElementById("inspector-body")?.textContent || "";

  document.getElementById("tab-hierarchy").click();
  document.getElementById("btn-hier-collapse-all").click();
  out.hierText = document.getElementById("hierarchy-tree")?.textContent || "";

  const el = document.createElement("pre");
  el.id = "edge-js-out";
  el.textContent = JSON.stringify(out);
  document.body.appendChild(el);
}, 100));
</script></body>`);
      const htmlPath = path.join(edgeDir, "test.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      const dom = execFileSync(
        EDGE_PATH,
        ["--headless", "--disable-gpu", `--user-data-dir=${path.join(edgeDir, "prof")}`, "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(htmlPath).href],
        { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
      );
      const res = JSON.parse(dom.match(/<pre id="edge-js-out">([\s\S]*?)<\/pre>/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
      assert.equal(res.heading, "JavaScript · Static & Provider Analysis");
      assert.ok(res.chips >= 10);
      assert.equal(res.simpleUnknownDisplayNone, true, "Simple mode hides white '?' unknown wires");
      assert.equal(res.detailedUnknownVisible, true, "Detailed mode reveals white '?' unknown wires");
      assert.ok(res.unknownInspectorText.includes("JavaScript"));
      assert.ok(res.hierText.includes("CYCLE") && res.hierText.includes("UNKNOWN"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(edgeDir, { recursive: true, force: true });
    }
  }
);

test("JS target locations preserve exact definition line in expert walkthrough and never invent L1", async () => {
  const dir = makeTempDir("cl-js-targetline-");
  try {
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "loc-check", type: "module" }),
      "lib/worker_pool.mjs": [
        "// Module header comment line 1",
        "// Module header comment line 2",
        "// Module header comment line 3",
        "// Module header comment line 4",
        "export const POOL_TAG = 'worker-v2';",
        "",
        "// worker factory starts below:",
        "export function buildWorker(seed) {",
        "  return { seed };",
        "}",
        "",
        "// channel factory starts below:",
        "export function createChannel(name) {",
        "  return { name };",
        "}",
      ].join("\n"),
      "pulse_engine.mjs": [
        'import { buildWorker, createChannel } from "./lib/worker_pool.mjs";',
        "",
        "export function bootEngine(id) {",
        "  const w = buildWorker(id);",
        "  const ch = createChannel(id);",
        "  return { w, ch };",
        "}",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    const engineFile = graph.files.find((f) => f.path === "pulse_engine.mjs");
    assert.ok(engineFile);
    const bootFn = engineFile.callables.find((c) => c.name === "bootEngine");
    assert.ok(bootFn);

    const buildCall = bootFn.steps.find((s) => s.call?.target === "buildWorker")?.call;
    const chanCall = bootFn.steps.find((s) => s.call?.target === "createChannel")?.call;
    assert.equal(buildCall?.targetFile, "lib/worker_pool.mjs");
    assert.equal(buildCall?.targetLine, 8, "Must record exact definition line 8, never L1");
    assert.equal(chanCall?.targetFile, "lib/worker_pool.mjs");
    assert.equal(chanCall?.targetLine, 13, "Must record exact definition line 13, never L1");

    const expertFnTour = buildFunctionWalkthrough(engineFile, bootFn.id, graph, { level: "expert" });
    const expertStepsText = expertFnTour.flatMap((s) => s.details.map((d) => d.text)).join("\n");
    assert.ok(expertStepsText.includes("lib/worker_pool.mjs:8"), "Expert walkthrough must show exact target line 8");
    assert.ok(expertStepsText.includes("lib/worker_pool.mjs:13"), "Expert walkthrough must show exact target line 13");
    assert.equal(/lib\/worker_pool\.mjs:1(?:\D|$)/.test(expertStepsText), false, "Must never invent :1 for non-L1 targets");

    // Verify presentation.js never falls back to :1 when targetLine is omitted
    const presApi = require("../media/presentation");
    const mockCallable = {
      id: "fn:mock:test",
      kind: "function",
      name: "test",
      qualname: "test",
      line: 4,
      endLine: 6,
      params: [],
      steps: [
        { kind: "call", line: 5, expr: "mystery()", call: { status: "resolved", target: "mystery", targetFile: "other.mjs" } },
      ],
      returnsList: [],
      limits: {},
    };
    const mockPres = presApi.presentCallable(
      mockCallable,
      { id: "a.mjs", path: "a.mjs", language: "javascript" },
      graph,
      { level: "expert" }
    );
    assert.equal(mockPres.numberedSteps[0].text.includes(":1"), false, "Missing targetLine must not invent :1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("JS beginner walkthrough avoids 'when opened' and keeps deferred anonymous callbacks out of direct module execution", async () => {
  const dir = makeTempDir("cl-js-deferred-");
  try {
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "deferred-check", type: "module" }),
      "metrics_core.mjs": [
        "// Metrics header",
        "// More comments",
        "// Config line",
        "// Spacer",
        "// Spacer 2",
        "// Ready",
        "",
        "export function initMetrics() {",
        "  return true;",
        "}",
        "",
        "export function flushQueue() {",
        "  return 0;",
        "}",
      ].join("\n"),
      "scheduler.mjs": [
        'import { initMetrics, flushQueue } from "./metrics_core.mjs";',
        "",
        "function localRefresh() {",
        "  return flushQueue();",
        "}",
        "",
        "export function wireEvents() {",
        '  window.addEventListener("load", () => initMetrics());',
        "}",
        "",
        'window.addEventListener("load", () => {',
        "  initMetrics();",
        "});",
        "",
        "setTimeout(() => localRefresh(), 250);",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    const schedFile = graph.files.find((f) => f.path === "scheduler.mjs");
    assert.ok(schedFile);

    // Beginner walkthrough must not claim opening a file runs it
    const begQuick = buildWalkthrough(graph, { mode: "quick", level: "beginner" });
    const begDetailed = buildWalkthrough(graph, { mode: "detailed", level: "beginner" });
    const allBegText = [...begQuick, ...begDetailed]
      .flatMap((s) => [s.summary || "", ...(s.details || []).map((d) => d.text || "")])
      .join("\n");
    assert.equal(/when opened/i.test(allBegText), false, "Beginner text must never claim opening the file runs it");
    assert.equal(/opened or imported/i.test(allBegText), false, "Beginner text must never claim opening the file runs it");

    // Deferred callbacks must not appear as immediate mainGuardCalls
    assert.equal((schedFile.entryInfo?.mainGuardCalls || []).includes("initMetrics"), false);
    assert.equal((schedFile.entryInfo?.mainGuardCalls || []).includes("localRefresh"), false);

    // Deferred callback internal edges must be labeled deferred
    const deferredEdges = (schedFile.internal?.edges || []).filter((e) => String(e.label || "").startsWith("deferred:"));
    assert.ok(deferredEdges.length >= 1, "Top-level deferred callbacks should mark internal edges as deferred");

    // Hierarchy preserves proven targets under a callback step rather than flat direct calls
    const topHierDef = graph.hierarchy.definitions.find((d) => d.file === "scheduler.mjs" && d.kind === "entrypoint");
    assert.ok(topHierDef);
    const cbHierSteps = (topHierDef.steps || []).filter((s) => s.kind === "callback");
    assert.equal(cbHierSteps.length, 2);
    assert.equal(cbHierSteps[0].isDeferred, true);
    assert.equal(cbHierSteps[0].steps[0].status, "resolved");
    assert.equal(cbHierSteps[0].steps[0].targetFile, "metrics_core.mjs");
    assert.equal(cbHierSteps[0].steps[0].targetLine, 8);
    assert.equal(cbHierSteps[1].steps[0].status, "resolved");
    assert.equal(cbHierSteps[1].steps[0].targetFile, "scheduler.mjs");
    assert.equal(cbHierSteps[1].steps[0].targetLine, 3);

    // Presentation describes deferred callbacks explicitly across levels
    const wireFn = schedFile.callables.find((c) => c.name === "wireEvents");
    assert.ok(wireFn);
    const expTour = buildFunctionWalkthrough(schedFile, wireFn.id, graph, { level: "expert" });
    const expText = expTour.flatMap((s) => s.details.map((d) => d.text)).join("\n");
    assert.ok(expText.includes("callback · deferred") && expText.includes("metrics_core.mjs:8"));
    const begTour = buildFunctionWalkthrough(schedFile, wireFn.id, graph, { level: "beginner" });
    const begText = begTour.flatMap((s) => s.details.map((d) => d.text)).join("\n");
    assert.ok(begText.includes("deferred callback") && begText.includes("when triggered"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("JS shadowed imports (for-of, destructured params, nested destructuring, block const, reassignment) are not resolved to external modules", async () => {
  const dir = makeTempDir("cl-js-shadow-");
  try {
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "shadow-check", type: "module" }),
      "router_util.mjs": [
        "// utility header",
        "export function dispatch(x) {",
        "  return x;",
        "}",
        "export function formatTag(t) {",
        "  return String(t);",
        "}",
      ].join("\n"),
      "consumer.mjs": [
        'import { dispatch, formatTag } from "./router_util.mjs";',
        "",
        "export function testLoopShadow(items) {",
        "  for (const dispatch of items) {",
        "    dispatch();",
        "  }",
        "  return dispatch(1);",
        "}",
        "",
        "export function testDestructureParam({ dispatch: localFn, formatTag: { nestedTag } }, payload) {",
        "  dispatch(payload);",
        "  localFn(payload);",
        "  formatTag(payload);",
        "  nestedTag();",
        "}",
        "",
        "export function testBlockAndReassign(flag, overrideFn) {",
        "  if (flag) {",
        "    const dispatch = overrideFn;",
        "    dispatch();",
        "  }",
        "  dispatch(2);",
        "  formatTag = overrideFn;",
        "  formatTag();",
        "}",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    const consFile = graph.files.find((f) => f.path === "consumer.mjs");
    assert.ok(consFile);

    const loopFn = consFile.callables.find((c) => c.name === "testLoopShadow");
    const loopHier = graph.hierarchy.definitions.find((d) => d.id === loopFn.id);
    // Inside for..of loop: dispatch() is shadowed by loop const -> NOT resolved to router_util.mjs
    assert.notEqual(loopHier.steps[0].status, "resolved");
    assert.equal(loopHier.steps[0].targetFile || null, null);
    // After loop: return dispatch(1) STILL resolves to router_util.mjs
    assert.equal(loopHier.steps[1].status, "resolved");
    assert.equal(loopHier.steps[1].targetFile, "router_util.mjs");

    const paramFn = consFile.callables.find((c) => c.name === "testDestructureParam");
    const paramHier = graph.hierarchy.definitions.find((d) => d.id === paramFn.id);
    // Property key `dispatch` in `{ dispatch: localFn }` does NOT bind `dispatch`, so `dispatch()` resolves, while `localFn()` is shadowed param
    assert.equal(paramHier.steps[0].status, "resolved");
    assert.equal(paramHier.steps[0].targetFile, "router_util.mjs");
    assert.equal(paramHier.steps[1].status, "dynamic");
    // `formatTag` in `{ formatTag: { nestedTag } }` does NOT bind `formatTag`, while `nestedTag` IS bound
    assert.equal(paramHier.steps[2].status, "resolved");
    assert.equal(paramHier.steps[3].status, "dynamic");

    const blockFn = consFile.callables.find((c) => c.name === "testBlockAndReassign");
    const blockHier = graph.hierarchy.definitions.find((d) => d.id === blockFn.id);
    const ifSteps = blockHier.steps[0].branches[0].steps;
    assert.notEqual(ifSteps[0].status, "resolved", "Block-scoped const dispatch inside if must shadow import");
    assert.equal(ifSteps[0].targetFile || null, null);
    assert.equal(blockHier.steps[1].status, "resolved", "Outer dispatch after if block remains resolved");
    assert.notEqual(blockHier.steps[2].status, "resolved", "formatTag reassigned before call must not resolve to import");
    assert.equal(blockHier.steps[2].targetFile || null, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LiveDiagnosticsManager classifies Node/JS, C++, Python, and unknown DAP adapters accurately", async () => {
  const dir = makeTempDir("cl-dap-family-");
  try {
    writeFiles(dir, {
      "app.mjs": [
        "function boom() {",
        "  const x = 1;",
        "  const y = 2;",
        "  throw new Error('node boom');",
        "}",
        "boom();",
      ].join("\n"),
    });
    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    const nav = new NavigationState(graph);

    for (const [adapterType, expectedSource] of [
      ["node", "JavaScript Debugger"],
      ["pwa-node", "JavaScript Debugger"],
      ["pwa-chrome", "JavaScript Debugger"],
      ["debugpy", "Python Debugger"],
      ["cppvsdbg", "C++ Debugger"],
      ["unknown-custom-adapter", "Debugger"],
    ]) {
      const patches = [];
      const mgr = new LiveDiagnosticsManager({
        vscode: { languages: { getDiagnostics: () => [] }, workspace: { textDocuments: [] } },
        coalesceMs: 0,
        onPatch: (p) => patches.push(p),
      });
      mgr.attachGraph(graph, nav, 1);
      const tracker = mgr.createTrackerForSession({ id: `s-${adapterType}`, type: adapterType });
      tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1 } });
      tracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
      tracker.onWillReceiveMessage({ type: "request", seq: 2, command: "exceptionInfo", arguments: { threadId: 1 } });
      tracker.onDidSendMessage({
        type: "response",
        request_seq: 1,
        command: "stackTrace",
        success: true,
        body: { stackFrames: [{ name: "boom", line: 4, column: 5, source: { path: path.join(dir, "app.mjs") } }] },
      });
      tracker.onDidSendMessage({
        type: "response",
        request_seq: 2,
        command: "exceptionInfo",
        success: true,
        body: { exceptionId: "Error", description: "node boom" },
      });
      await new Promise((r) => setTimeout(r, 25));
      const diag = patches.at(-1)?.changedFiles["app.mjs"]?.[0];
      assert.ok(diag, `Expected debugger diagnostic for adapter ${adapterType}`);
      assert.equal(diag.source, expectedSource);
      assert.equal(diag.line, 4);
      assert.equal(diag.column, 5);
      tracker.onDidSendMessage({ type: "event", event: "continued", body: { threadId: 1, allThreadsContinued: true } });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
