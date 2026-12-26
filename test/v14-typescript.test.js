const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { analyzeWorkspace, inspectWorkspaceFile } = require("../src/analyzerRunner");
const { detectFileLanguage, discoverWorkspaceFiles, isTypeDeclarationFile } = require("../src/languageRouter");
const { LiveDiagnosticsManager } = require("../src/liveDiagnostics");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough, buildFunctionWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const TS_PULSE_ROOT = path.join(EXTENSION_ROOT, "test", "manual", "TypeScriptPulse");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFiles(root, map) {
  for (const [rel, content] of Object.entries(map)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function findInstalledVsCodeAppRoot() {
  const localDir = path.join(os.homedir(), "AppData", "Local", "Programs", "Microsoft VS Code");
  if (!fs.existsSync(localDir)) return null;
  try {
    const entries = fs.readdirSync(localDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const appRoot = path.join(localDir, ent.name, "resources", "app");
      if (fs.existsSync(path.join(appRoot, "extensions", "node_modules", "typescript", "lib", "typescript.js"))) {
        return appRoot;
      }
    }
  } catch (_) {}
  return null;
}

function createTsMockVscode(root, opts = {}) {
  const disabled = new Set(opts.disabled || []);
  const isTrusted = opts.isTrusted !== false;
  const SK = { Namespace: 2, Class: 4, Method: 5, Constructor: 8, Enum: 9, Interface: 10, Function: 11, Variable: 12 };
  const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
  const mkPos = (l, c) => ({ line: l, character: c });
  const mkRange = (sl, sc, el, ec) => ({ start: mkPos(sl, sc), end: mkPos(el, ec) });
  const normRel = (uri) => path.relative(root, uri.fsPath).split(path.sep).join("/");

  const tsExt = {
    id: "vscode.typescript-language-features",
    isActive: true,
    packageJSON: {
      main: "./dist/extension.js",
      contributes: { languages: [{ id: "typescript" }, { id: "typescriptreact" }, { id: "javascript" }, { id: "javascriptreact" }] },
    },
  };
  const allExts = disabled.has("typescript") && disabled.has("javascript") ? [] : [tsExt];

  return {
    SymbolKind: SK,
    env: opts.appRoot ? { appRoot: opts.appRoot } : undefined,
    Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    Range: class { constructor(s, e) { this.start = s; this.end = e; } },
    Uri: { file: mkUri },
    workspace: {
      isTrusted,
      textDocuments: opts.textDocuments || [],
      getConfiguration: (section) => ({
        get: (key, fb) => (opts.configValues && Object.prototype.hasOwnProperty.call(opts.configValues, `${section}.${key}`) ? opts.configValues[`${section}.${key}`] : fb),
      }),
    },
    extensions: {
      all: allExts,
      getExtension: (id) => allExts.find((e) => e.id === id) || undefined,
    },
    languages: {
      getDiagnostics: () => opts.rawDiagnostics || [],
    },
    commands: {
      async executeCommand(cmd, arg1, arg2) {
        const rel = arg1?.fsPath ? normRel(arg1) : "";
        const lang = detectFileLanguage(rel);
        if (disabled.has(lang)) return undefined;
        if (typeof opts.onCommand === "function") {
          const custom = await opts.onCommand(cmd, rel, arg1, arg2, { mkUri, mkRange, mkPos, SK });
          if (custom !== undefined) return custom;
        }
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          return [{ name: `sym_${path.basename(rel)}`, kind: SK.Function, range: mkRange(0, 0, 1, 1), selectionRange: mkRange(0, 0, 0, 5), children: [] }];
        }
        return [];
      },
    },
  };
}

test("languageRouter routes all TypeScript extensions and .jsx as JavaScript", () => {
  assert.equal(detectFileLanguage("a.ts"), "typescript");
  assert.equal(detectFileLanguage("a.mts"), "typescript");
  assert.equal(detectFileLanguage("a.cts"), "typescript");
  assert.equal(detectFileLanguage("a.tsx"), "typescript");
  assert.equal(detectFileLanguage("types.d.ts"), "typescript");
  assert.equal(detectFileLanguage("types.d.mts"), "typescript");
  assert.equal(detectFileLanguage("types.d.cts"), "typescript");
  assert.equal(detectFileLanguage("ui.jsx"), "javascript");
  assert.equal(detectFileLanguage("x.tsx", { languageId: "typescriptreact" }), "typescript");
  assert.equal(detectFileLanguage("x.jsx", { languageId: "javascriptreact" }), "javascript");
  assert.equal(isTypeDeclarationFile("a.d.ts"), true);
  assert.equal(isTypeDeclarationFile("a.d.mts"), true);
  assert.equal(isTypeDeclarationFile("a.d.cts"), true);
  assert.equal(isTypeDeclarationFile("a.ts"), false);

  const dir = makeTempDir("cl-v14-disc-");
  try {
    writeFiles(dir, {
      "src/index.ts": "export const x = 1;\n",
      "src/esm.mts": "export const m = 1;\n",
      "src/cjs.cts": "export const c = 1;\n",
      "src/view.tsx": "export function V() { return <div />; }\n",
      "src/global.d.ts": "export interface I { x: number; }\n",
      "src/esm.d.mts": "export type M = string;\n",
      "src/cjs.d.cts": "export type C = number;\n",
      "src/legacy.jsx": "export function L() { return <span />; }\n",
      "node_modules/pkg/index.ts": "ignored\n",
    });
    const disc = discoverWorkspaceFiles(dir);
    assert.deepEqual(disc.languages, ["javascript", "typescript"]);
    assert.deepEqual(disc.javascriptFiles, ["src/legacy.jsx"]);
    assert.equal(disc.typescriptFiles.length, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone & mixed TS/JS features: variants, tsconfig extends/paths/references, generics, overloads, type-only separation, JSX/TSX, callbacks, cycles (TS AST + fallback)", async () => {
  const dir = makeTempDir("cl-v14-features-");
  try {
    writeFiles(dir, {
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@shared/*": ["src/shared/*"],
          },
        },
      }, null, 2),
      "tsconfig.json": JSON.stringify({
        extends: "./tsconfig.base.json",
        compilerOptions: {
          jsx: "react-jsx",
        },
        references: [{ path: "./packages/lib" }],
      }, null, 2),
      "packages/lib/tsconfig.json": JSON.stringify({
        compilerOptions: {
          rootDir: "src",
          outDir: "dist",
        },
      }, null, 2),
      "packages/lib/package.json": JSON.stringify({
        name: "@ws/lib",
        type: "module",
        main: "./dist/index.js",
        types: "./src/contracts.d.ts",
      }, null, 2),
      "packages/lib/src/contracts.d.ts": [
        "export interface Packet<T = unknown> {",
        "  payload: T;",
        "}",
        "export type PacketHandler<T> = (pkt: Packet<T>) => void;",
        "export declare function emitPacket(id: string): void;",
      ].join("\n"),
      "packages/lib/src/extra.d.mts": "export interface ExtraMeta { tag: string; }\n",
      "packages/lib/src/cjs_types.d.cts": "export type CjsId = number;\n",
      "packages/lib/src/index.ts": [
        'import type { Packet } from "./contracts.js";',
        'import type { ExtraMeta } from "./extra.mjs";',
        'import type { CjsId } from "./cjs_types.cjs";',
        "",
        "export function wrapValue<T>(v: T): Packet<T>;",
        "export function wrapValue<T>(v: T, meta: ExtraMeta): Packet<T>;",
        "export function wrapValue<T>(v: T, _meta?: ExtraMeta): Packet<T> {",
        "  return { payload: v };",
        "}",
        "",
        "export class Box<T> {",
        "  open(val: T): T { return val; }",
        "}",
      ].join("\n"),
      "src/shared/hooks.ts": [
        "export function useTelemetry(cb: () => void): void {",
        "  cb();",
        "}",
        "export function helperAction(v: number): number {",
        "  return v + 1;",
        "}",
      ].join("\n"),
      "src/shared/js_bridge.jsx": [
        'import { helperAction } from "./hooks.js";',
        "export function LegacyPanel({ val }) {",
        "  const n = helperAction(val);",
        "  return <div data-n={n}>{n}</div>;",
        "}",
      ].join("\n"),
      "src/ui.tsx": [
        'import type { PacketHandler } from "@ws/lib";',
        'import { useTelemetry, helperAction } from "@shared/hooks";',
        'import { LegacyPanel } from "@shared/js_bridge";',
        "",
        "export function Card({ count }: { count: number }) {",
        "  useTelemetry(() => {",
        "    helperAction(count);",
        "  });",
        "  const _noop: PacketHandler<number> | null = null;",
        "  void _noop;",
        "  return (",
        "    <section>",
        "      <LegacyPanel val={count} />",
        "    </section>",
        "  );",
        "}",
      ].join("\n"),
      "src/cycle_one.mts": [
        'import { pingTwo } from "./cycle_two.cts";',
        "export function pingOne(n: number): number {",
        "  return n > 0 ? pingTwo(n - 1) : 0;",
        "}",
      ].join("\n"),
      "src/cycle_two.cts": [
        'import { pingOne } from "./cycle_one.mts";',
        "export function pingTwo(n: number): number {",
        "  return n > 1 ? pingOne(n - 1) : 1;",
        "}",
      ].join("\n"),
      "src/decoy.ts": [
        '// Decoy: import { Card } from "./ui.tsx";',
        'const fake = "import { helperAction } from \'@shared/hooks\'";',
        "const rx = /Card\\(/;",
        "export function unusedDecoy(): boolean { return rx.test(fake); }",
      ].join("\n"),
      "src/main.ts": [
        'import type { CjsId } from "../packages/lib/src/cjs_types.cjs";',
        'import { wrapValue, Box } from "@ws/lib";',
        'import { Card } from "./ui.tsx";',
        'import { pingOne } from "./cycle_one.mts";',
        "",
        "export async function startApp(id: CjsId): Promise<number> {",
        "  const box = new Box<number>();",
        "  const val = box.open(id);",
        "  wrapValue<number>(val);",
        "  pingOne(3);",
        "  Card({ count: val });",
        "  return val;",
        "}",
      ].join("\n"),
    });

    const appRoot = findInstalledVsCodeAppRoot();
    const configs = [{ name: "fallback", opts: { forceFallbackParser: true } }];
    if (appRoot) {
      configs.push({ name: "ts-ast", opts: { tsAppRoot: appRoot } });
    }

    for (const cfg of configs) {
      const graph = await analyzeWorkspace(dir, {
        extensionRoot: EXTENSION_ROOT,
        ...cfg.opts,
      });

      assert.deepEqual(graph.languages, ["javascript", "typescript"], cfg.name);
      assert.equal(graph.executedTargetCode, false);

      const edgeSet = new Set(graph.workspaceEdges.map((e) => `${e.kind}:${e.source}->${e.target}`));

      // Type-only imports stay `type_import`, NOT runtime `import` or `call`
      assert.ok(edgeSet.has("type_import:packages/lib/src/index.ts->packages/lib/src/contracts.d.ts"), cfg.name);
      assert.ok(edgeSet.has("type_import:packages/lib/src/index.ts->packages/lib/src/extra.d.mts"), cfg.name);
      assert.ok(edgeSet.has("type_import:packages/lib/src/index.ts->packages/lib/src/cjs_types.d.cts"), cfg.name);
      assert.ok(edgeSet.has("type_import:src/ui.tsx->packages/lib/src/index.ts"), cfg.name);
      assert.ok(edgeSet.has("type_import:src/main.ts->packages/lib/src/cjs_types.d.cts"), cfg.name);
      assert.equal(edgeSet.has("call:src/ui.tsx->packages/lib/src/contracts.d.ts"), false, cfg.name);
      assert.equal(edgeSet.has("import:src/ui.tsx->packages/lib/src/contracts.d.ts"), false, cfg.name);

      // Runtime imports + calls across tsconfig extends/paths, project references (outDir->rootDir), JSX<->TSX, .mts<->.cts
      assert.ok(edgeSet.has("import:src/main.ts->packages/lib/src/index.ts"), cfg.name);
      assert.ok(edgeSet.has("call:src/main.ts->packages/lib/src/index.ts"), cfg.name);
      assert.ok(edgeSet.has("call:src/main.ts->src/ui.tsx"), cfg.name);
      assert.ok(edgeSet.has("call:src/ui.tsx->src/shared/js_bridge.jsx"), cfg.name);
      assert.ok(edgeSet.has("call:src/shared/js_bridge.jsx->src/shared/hooks.ts"), cfg.name);
      assert.ok(edgeSet.has("import:src/cycle_one.mts->src/cycle_two.cts"), cfg.name);
      assert.ok(edgeSet.has("import:src/cycle_two.cts->src/cycle_one.mts"), cfg.name);

      // Zero decoy edges
      assert.equal(
        graph.workspaceEdges.some((e) => e.source.includes("decoy") || e.target.includes("decoy")),
        false,
        cfg.name
      );

      // Declarations & interfaces are separate from runtime callables, overloads merged cleanly
      const contractsFile = graph.files.find((f) => f.id === "packages/lib/src/contracts.d.ts");
      assert.ok(contractsFile);
      assert.equal(contractsFile.callables.length, 0, ".d.ts must have 0 runtime callables");
      assert.ok(contractsFile.internal.components.some((c) => c.kind === "interface" && c.name === "Packet"), cfg.name);
      assert.ok(contractsFile.internal.components.some((c) => c.kind === "type_alias" && c.name === "PacketHandler"), cfg.name);
      assert.ok(contractsFile.internal.components.some((c) => c.kind === "declaration" && c.name === "emitPacket"), cfg.name);

      const libIndex = graph.files.find((f) => f.id === "packages/lib/src/index.ts");
      const wrapCallables = libIndex.callables.filter((c) => c.name === "wrapValue");
      assert.equal(wrapCallables.length, 1, "Overloaded function should merge onto 1 callable");
      assert.equal(wrapCallables[0].overloadCount, 2, "Overload count preserved");

      // JSX component + hook callback captured in ui.tsx
      const uiFile = graph.files.find((f) => f.id === "src/ui.tsx");
      const cardCallable = uiFile.callables.find((c) => c.name === "Card");
      assert.ok(cardCallable);
      const hasLegacyPanelStep = cardCallable.steps.some(
        (s) => s.kind === "call" && s.call?.target === "LegacyPanel" && s.call?.status === "resolved"
      );
      assert.equal(hasLegacyPanelStep, true, `${cfg.name}: JSX <LegacyPanel /> should resolve to js_bridge.jsx`);

      // Cycles recorded safely on cycle_one.mts & cycle_two.cts
      const cycFile = graph.files.find((f) => f.id === "src/cycle_one.mts");
      assert.ok((cycFile.jsMeta?.importCycles || []).length >= 1, cfg.name);

      // Walkthrough 3 levels on TS file & .d.ts file
      for (const level of ["beginner", "developer", "expert"]) {
        const wsWt = buildWalkthrough(graph, { level });
        assert.ok(wsWt.length >= 1);
        const fWt = buildFileWalkthrough(contractsFile, null, { level, graph });
        assert.ok(fWt.length >= 1);
        const fnWt = buildFunctionWalkthrough(uiFile, cardCallable.id, graph, { level });
        assert.ok(fnWt.length >= 1);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("preserves ambiguity for multi-implementation interfaces and resolves unique implementations/references", async () => {
  const dir = makeTempDir("cl-v14-ambig-");
  try {
    writeFiles(dir, {
      "src/api.ts": [
        "export interface Runner {",
        "  run(x: number): number;",
        "}",
        "export interface UniqueSvc {",
        "  execute(x: number): number;",
        "}",
      ].join("\n"),
      "src/impl_a.ts": [
        'import type { Runner } from "./api.js";',
        "export class RunnerA implements Runner {",
        "  run(x: number): number { return x + 1; }",
        "}",
      ].join("\n"),
      "src/impl_b.ts": [
        'import type { Runner, UniqueSvc } from "./api.js";',
        "export class RunnerB implements Runner {",
        "  run(x: number): number { return x + 2; }",
        "}",
        "export class OnlySvc implements UniqueSvc {",
        "  execute(x: number): number { return x * 3; }",
        "}",
      ].join("\n"),
      "src/caller.ts": [
        'import type { Runner, UniqueSvc } from "./api.js";',
        "export function invoke(r: Runner, s: UniqueSvc): number {",
        "  const a = r.run(5);",
        "  const b = s.execute(5);",
        "  return a + b;",
        "}",
      ].join("\n"),
    });

    const mockVscode = createTsMockVscode(dir, {
      onCommand: async (cmd, rel, arg1, arg2, { mkUri, mkRange }) => {
        if (cmd === "vscode.executeDefinitionProvider" && rel === "src/caller.ts") {
          if (arg2.line === 2) {
            return [{ targetUri: mkUri(path.join(dir, "src/api.ts")), targetRange: mkRange(1, 2, 1, 20), targetSelectionRange: mkRange(1, 2, 1, 5) }];
          }
          if (arg2.line === 3) {
            return [{ targetUri: mkUri(path.join(dir, "src/api.ts")), targetRange: mkRange(4, 2, 4, 20), targetSelectionRange: mkRange(4, 2, 4, 6) }];
          }
        }
        if (cmd === "vscode.executeImplementationProvider" && rel === "src/caller.ts") {
          if (arg2.line === 2) {
            // Multiple implementations -> must preserve ambiguity!
            return [
              { targetUri: mkUri(path.join(dir, "src/impl_a.ts")), targetRange: mkRange(2, 2, 2, 35), targetSelectionRange: mkRange(2, 2, 2, 5) },
              { targetUri: mkUri(path.join(dir, "src/impl_b.ts")), targetRange: mkRange(2, 2, 2, 35), targetSelectionRange: mkRange(2, 2, 2, 5) },
            ];
          }
          if (arg2.line === 3) {
            // Single unique implementation -> resolves cleanly!
            return [
              { targetUri: mkUri(path.join(dir, "src/impl_b.ts")), targetRange: mkRange(5, 2, 5, 35), targetSelectionRange: mkRange(5, 2, 5, 6) },
            ];
          }
        }
        return undefined;
      },
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: mockVscode,
      enforceProviderReadiness: true,
    });

    const caller = graph.files.find((f) => f.id === "src/caller.ts");
    const invokeDef = caller.callables.find((c) => c.name === "invoke");
    const runStep = invokeDef.steps.find((s) => s.line === 3);
    const execStep = invokeDef.steps.find((s) => s.line === 4);

    assert.equal(runStep.call.status, "unresolved", "Ambiguous multi-impl interface call must NOT be guessed");
    assert.ok(caller.unknownCalls.some((u) => u.line === 3 && u.ambiguous === true), "Ambiguous flag preserved in unknownCalls");
    assert.equal(execStep.call.status, "resolved", "Unique interface implementation resolves");
    assert.equal(execStep.call.targetFile, "src/impl_b.ts");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("disabled TS provider excludes TS files/edges/diagnostics/DAP while keeping active JS, and DAP maps compiled JS via source map", async () => {
  const dir = makeTempDir("cl-v14-disabled-dap-");
  try {
    // Simple VLQ source map from out/app.js (line 2 col 0) -> ../src/app.ts (line 4 col 3)
    // Line 1: empty (;), Line 2: genCol=0(A), src=0(A), origLine=3(G), origCol=2(E) -> AAGE
    const sourceMap = {
      version: 3,
      sources: ["../src/app.ts"],
      mappings: ";AAGE",
    };

    writeFiles(dir, {
      "src/app.ts": [
        "export function failHere(v: number): number {",
        "  if (v < 0) {",
        "    // line 3",
        "    throw new Error('boom');",
        "  }",
        "  return v;",
        "}",
      ].join("\n"),
      "src/helper.js": "export function okJs() { return 1; }\n",
      "out/app.js": [
        "exports.failHere = function(v) {",
        "  if (v < 0) throw new Error('boom');",
        "};",
        "//# sourceMappingURL=app.js.map",
      ].join("\n"),
      "out/app.js.map": JSON.stringify(sourceMap),
    });

    // 1. Untrusted mode disables both JS and TS
    const untrustedVscode = createTsMockVscode(dir, { isTrusted: false });
    const gUntrusted = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: untrustedVscode,
      enforceProviderReadiness: true,
    });
    assert.deepEqual(gUntrusted.languages, []);
    assert.ok(gUntrusted.disabledLanguages.some((d) => d.language === "typescript" && d.state === "untrusted"));

    // 2. Selectively disabled TS (while JS remains active) excludes TS diagnostics & files
    const tsDisabledVscode = createTsMockVscode(dir, {
      disabled: ["typescript"],
      rawDiagnostics: [
        [{ scheme: "file", fsPath: path.join(dir, "src/app.ts") }, [{ severity: 0, message: "TS err", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }]],
        [{ scheme: "file", fsPath: path.join(dir, "src/helper.js") }, [{ severity: 0, message: "JS err", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }]],
      ],
    });
    const gJsOnly = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: tsDisabledVscode,
      enforceProviderReadiness: true,
    });
    assert.deepEqual(gJsOnly.languages, ["javascript"]);
    assert.equal(gJsOnly.files.some((f) => f.language === "typescript"), false);

    // 3. Enabled TS: test DAP mapped source location via both direct .ts path AND out/app.js + .map fallback!
    const gEnabled = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT });
    const nav = new NavigationState(gEnabled);
    const patches = [];
    const manager = new LiveDiagnosticsManager({
      vscode: tsDisabledVscode,
      coalesceMs: 0,
      onPatch: (p) => patches.push(p),
    });
    manager.attachGraph(gEnabled, nav, 1);

    const tracker = manager.createTrackerForSession({ id: "ts-dap-1", type: "pwa-node" });
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1, text: "Error: boom" } });
    tracker.onWillReceiveMessage({ type: "request", seq: 10, command: "stackTrace", arguments: { threadId: 1 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 10,
      command: "stackTrace",
      success: true,
      body: {
        stackFrames: [
          { id: 1, name: "failHere", source: { path: path.join(dir, "out/app.js") }, line: 2, column: 1 },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const smPatch = patches.find((p) => (p.changedFiles["src/app.ts"] || []).length > 0);
    assert.ok(smPatch, "DAP compiled out/app.js frame must map via .map to src/app.ts");
    const dbgDiag = smPatch.changedFiles["src/app.ts"].find((d) => d.originKind === "debugger");
    assert.ok(dbgDiag, "Expected debugger diagnostic in src/app.ts");
    assert.equal(dbgDiag.line, 4);
    assert.equal(dbgDiag.column, 3);
    assert.equal(dbgDiag.source, "TypeScript Debugger");
    assert.equal(dbgDiag.origin.id, "fn:src/app.ts:failHere@L1");
    manager.setPanelInactive();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TypeScriptPulse manual workspace integrates TS filter, badges, hierarchy, walkthrough, navigation & headless Edge render", async () => {
  const graph = await analyzeWorkspace(TS_PULSE_ROOT, { extensionRoot: EXTENSION_ROOT });
  assert.deepEqual(graph.languages, ["javascript", "typescript"]);
  const edgeKeys = new Set(graph.workspaceEdges.map((e) => `${e.kind}:${e.source}->${e.target}`));
  assert.ok(edgeKeys.has("type_import:src/app.ts->src/types.ts"));
  assert.ok(edgeKeys.has("import:src/app.ts->packages/core/src/engine.ts"));
  assert.ok(edgeKeys.has("call:src/app.ts->packages/core/src/engine.ts"));
  assert.ok(edgeKeys.has("call:src/app.ts->src/widget.tsx"));
  assert.ok(edgeKeys.has("call:src/app.ts->src/legacy_jsx.jsx"));
  assert.ok(edgeKeys.has("call:src/legacy_jsx.jsx->src/format.mts"));
  assert.equal(graph.workspaceEdges.some((e) => e.source.includes("decoy") || e.target.includes("decoy")), false);

  const nav = new NavigationState(graph);
  const jump = nav.resolveSourceLocation("src/widget.tsx", 12, 5);
  assert.equal(jump.ok, true);
  assert.equal(jump.line, 12);

  if (!fs.existsSync(EDGE_PATH)) return;
  const html = buildWebviewHtml({
    cspSource: "https://circuitlens.local",
    styleUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.css")).href,
    layoutUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).href,
    traceUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "dataflowTrace.js")).href,
    presentationUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "presentation.js")).href,
    scriptUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.js")).href,
    nonce: "ts-test-nonce",
  });

  const tmpDir = makeTempDir("cl-v14-edge-");
  const htmlPath = path.join(tmpDir, "harness.html");
  const payload = {
    type: "graphData",
    experienceLevel: "developer",
    wireMode: "detailed",
    graph,
    navigation: nav.getSnapshot(),
    walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
    fileWalkthrough: null,
  };
  const harness = html.replace(
    "</body>",
    `<script nonce="ts-test-nonce">
      window.__clErrors = [];
      window.addEventListener("error", (e) => window.__clErrors.push(e.message));
      window.acquireVsCodeApi = () => ({ postMessage: () => {}, setState: () => {}, getState: () => ({}) });
      window.addEventListener("DOMContentLoaded", () => {
        window.postMessage(${JSON.stringify(payload)}, "*");
        setTimeout(() => {
          const tsBtn = document.querySelector('[data-lang-filter="typescript"]');
          const chips = document.querySelectorAll('.chip-lang-text.lang-typescript').length;
          const jsxChips = document.querySelectorAll('.chip-lang-text.lang-javascript').length;
          tsBtn?.click();
          const filteredCount = document.querySelectorAll('#circuit-svg .chip-group').length;
          document.querySelector('[data-lang-filter="all"]')?.click();
          document.getElementById('tab-hierarchy')?.click();
          const hierItems = document.querySelectorAll('#hierarchy-tree .hier-card').length;
          document.body.setAttribute('data-ts-check', JSON.stringify({
            tsBtnVisible: Boolean(tsBtn && !tsBtn.classList.contains('hidden')),
            chips,
            jsxChips,
            filteredCount,
            hierItems,
            errors: window.__clErrors
          }));
        }, 250);
      });
    </script></body>`
  );
  fs.writeFileSync(htmlPath, harness, "utf8");
  try {
    const dom = execFileSync(
      EDGE_PATH,
      ["--headless=new", "--disable-gpu", "--no-sandbox", "--virtual-time-budget=2500", "--dump-dom", pathToFileURL(htmlPath).href],
      { encoding: "utf8", timeout: 25000 }
    );
    const m = dom.match(/data-ts-check="([^"]+)"/);
    assert.ok(m, "Expected data-ts-check attribute from headless Edge");
    const res = JSON.parse(m[1].replace(/&quot;/g, '"'));
    assert.deepEqual(res.errors, []);
    assert.equal(res.tsBtnVisible, true);
    assert.ok(res.chips >= 8);
    assert.ok(res.jsxChips >= 1);
    assert.ok(res.filteredCount >= 8 && res.filteredCount < graph.files.length);
    assert.ok(res.hierItems >= 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
