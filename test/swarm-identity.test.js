const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { analyzeJsTsWorkspace } = require("../src/jsAnalyzer");

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cl-site-"));
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(root, name), source);
  const uri = name => ({ scheme: "file", fsPath: path.join(root, name) });
  const pos = (line, character) => ({ line, character });
  const range = (line, start, end) => ({ start: pos(line, start), end: pos(line, end) });
  return { root, uri, pos, range, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("a declaration provider target does not duplicate a statically resolved runtime call", async () => {
  const f = fixture({
    "panel.ts": 'import {show} from "./cart.js";\nexport class Panel {\n  render(values: number[]) {\n    return show(values);\n  }\n}',
    "cart.d.ts": "export function show(values: number[]): number;",
    "cart.js": "export function show(values) { return 1; }",
  });
  try {
    const owner = { name: "render", uri: f.uri("panel.ts"), selectionRange: f.range(2, 2, 8) };
    const target = { name: "show", uri: f.uri("cart.d.ts"), selectionRange: f.range(0, 16, 20) };
    const vscode = { commands: { async executeCommand(cmd, arg) {
      if (cmd === "vscode.prepareCallHierarchy" && arg.fsPath === f.uri("panel.ts").fsPath) return [owner];
      if (cmd === "vscode.provideOutgoingCalls" && arg === owner)
        return [{ to: target, fromRanges: [f.range(3, 11, 15)] }];
      return [];
    } } };
    const graph = await analyzeJsTsWorkspace(f.root, { jsFiles: ["cart.js"], tsFiles: ["panel.ts", "cart.d.ts"] }, { vscode });
    const render = graph.hierarchy.definitions.find(d => d.qualname === "Panel.render");
    assert.equal(render.steps.filter(s => s.kind === "call").length, 1);
    assert.equal(render.steps[0].targetFile, "cart.js");
  } finally { f.close(); }
});

test("repeated provider ranges corroborate distinct same-line calls and retain workspace sites", async () => {
  const source = 'import {work} from "./work.js";\nexport function run() { work(); work(); }';
  const f = fixture({ "main.ts": source, "work.js": "export function work() {}" });
  try {
    const owner = { name: "run", uri: f.uri("main.ts"), selectionRange: f.range(1, 16, 19) };
    const target = { name: "work", uri: f.uri("work.js"), selectionRange: f.range(0, 16, 20) };
    const line = source.split("\n")[1];
    const a = line.indexOf("work"), b = line.lastIndexOf("work");
    const vscode = { commands: { async executeCommand(cmd, arg) {
      if (cmd === "vscode.prepareCallHierarchy" && arg.fsPath === f.uri("main.ts").fsPath) return [owner];
      if (cmd === "vscode.provideOutgoingCalls" && arg === owner)
        return [{ to: target, fromRanges: [f.range(1, a, a + 4), f.range(1, b, b + 4)] },
          { to: target, fromRanges: [f.range(1, a, a + 4)] }];
      return [];
    } } };
    const graph = await analyzeJsTsWorkspace(f.root, { jsFiles: ["work.js"], tsFiles: ["main.ts"] }, { vscode });
    const run = graph.hierarchy.definitions.find(d => d.qualname === "run");
    assert.deepEqual(run.steps.filter(s => s.kind === "call").map(s => s.column), [a + 1, b + 1]);
    const edge = graph.workspaceEdges.find(e => e.kind === "call" && e.source === "main.ts" && e.target === "work.js");
    assert.deepEqual(edge.sites.map(s => s.column), [a + 1, b + 1]);
    assert.deepEqual(edge.lines, [2]);
  } finally { f.close(); }
});

test("different runtime provider destinations at one site remain dynamic", async () => {
  const f = fixture({
    "main.ts": "export function run() { dispatch(); }",
    "a.js": "export function alpha() {}",
    "b.js": "export function bravo() {}",
  });
  try {
    const owner = { name: "run", uri: f.uri("main.ts"), selectionRange: f.range(0, 16, 19) };
    const targets = [
      { name: "alpha", uri: f.uri("a.js"), selectionRange: f.range(0, 16, 21) },
      { name: "bravo", uri: f.uri("b.js"), selectionRange: f.range(0, 16, 21) },
    ];
    const vscode = { commands: { async executeCommand(cmd, arg) {
      if (cmd === "vscode.prepareCallHierarchy" && arg.fsPath === f.uri("main.ts").fsPath) return [owner];
      if (cmd === "vscode.provideOutgoingCalls" && arg === owner)
        return targets.map(to => ({ to, fromRanges: [f.range(0, 24, 32)] }));
      return [];
    } } };
    const graph = await analyzeJsTsWorkspace(f.root, { jsFiles: ["a.js", "b.js"], tsFiles: ["main.ts"] }, { vscode });
    const run = graph.hierarchy.definitions.find(d => d.qualname === "run");
    assert.equal(run.steps.length, 1);
    assert.equal(run.steps[0].status, "dynamic");
    assert.equal(run.steps[0].candidateDefIds.length, 2);
    assert.equal(graph.workspaceEdges.filter(e => e.kind === "call" && e.source === "main.ts").length, 0);
  } finally { f.close(); }
});

test("declarations alone and callback references never become runtime calls", async () => {
  const source = 'import {only} from "./types.js";\nexport function run(items) { only(); return items.map(() => missing()); }';
  const f = fixture({
    "main.ts": source,
    "types.d.ts": "export function only(): void;",
    "other.js": "export function other() {}",
  });
  try {
    const owner = { name: "run", uri: f.uri("main.ts"), selectionRange: f.range(1, 16, 19) };
    const target = { name: "other", uri: f.uri("other.js"), selectionRange: f.range(0, 16, 21) };
    const col = source.split("\n")[1].indexOf("map");
    const vscode = { commands: { async executeCommand(cmd, arg) {
      if (cmd === "vscode.prepareCallHierarchy" && arg.fsPath === f.uri("main.ts").fsPath) return [owner];
      if (cmd === "vscode.provideOutgoingCalls" && arg === owner)
        return [{ to: target, fromRanges: [f.range(1, col, col + 3)] }];
      return [];
    } } };
    const graph = await analyzeJsTsWorkspace(f.root, { jsFiles: ["other.js"], tsFiles: ["main.ts", "types.d.ts"] }, { vscode });
    const run = graph.hierarchy.definitions.find(d => d.qualname === "run");
    const flatten = steps => steps.flatMap(s => s.kind === "callback" ? flatten(s.steps) :
      s.kind === "branch" ? s.branches.flatMap(a => flatten(a.steps)) : [s]);
    const calls = flatten(run.steps).filter(s => s.kind === "call");
    assert.ok(calls.some(s => s.expression.includes("only") && s.status !== "resolved"));
    assert.ok(calls.some(s => s.expression.includes("missing") && s.status !== "resolved"));
    assert.ok(!calls.some(s => s.targetFile === "other.js"));
  } finally { f.close(); }
});

test("provider can establish valid call syntax missed by the source parser", async () => {
  const line = "export function run() { (work)(); work?.(); }";
  const f = fixture({ "main.ts": line, "work.js": "export function work() {}" });
  try {
    const owner = { name: "run", uri: f.uri("main.ts"), selectionRange: f.range(0, 16, 19) };
    const target = { name: "work", uri: f.uri("work.js"), selectionRange: f.range(0, 16, 20) };
    const a = line.indexOf("work"), b = line.lastIndexOf("work");
    const vscode = { commands: { async executeCommand(cmd, arg) {
      if (cmd === "vscode.prepareCallHierarchy" && arg.fsPath === f.uri("main.ts").fsPath) return [owner];
      if (cmd === "vscode.provideOutgoingCalls" && arg === owner)
        return [{ to: target, fromRanges: [f.range(0, a, a + 4), f.range(0, b, b + 4)] }];
      return [];
    } } };
    const graph = await analyzeJsTsWorkspace(f.root, { jsFiles: ["work.js"], tsFiles: ["main.ts"] }, { vscode });
    const run = graph.hierarchy.definitions.find(d => d.qualname === "run");
    assert.deepEqual(run.steps.filter(s => s.kind === "call").map(s => s.column), [a + 1, b + 1]);
  } finally { f.close(); }
});
