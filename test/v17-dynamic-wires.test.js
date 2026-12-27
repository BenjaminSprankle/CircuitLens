const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { analyzeWorkspace } = require("../src/analyzerRunner");
const { addDynamicWires } = require("../src/dynamicWires");
const { loadTypeScriptCompiler, declaredCallKeys, readOnlyTableAliases } = require("../src/tsAstHelper");

test("TypeScript declared literal unions produce qualified candidates without open or modified keys", async t => {
  const code = [
    "export function up() {}", "export function down() {}", "export function reset() {}",
    "const table = { up, down, reset };",
    "type Table = typeof table;",
    "const alias: Table = table;",
    "function read(key: string) { return alias[key](); }",
    "export function limited(key: 'up' | 'down') { return table[key](); }",
    "export function open(key: string) { return table[key](); }",
    "export function changed(key: 'up' | 'down') { key = input(); return table[key](); }",
    "export function escaped(key: 'up' | 'down') { consume(key); return table[key](); }"
  ].join("\n");
  let appRoot;
  try {
    const cmd = require("node:child_process").execFileSync("where.exe", ["code"], {encoding:"utf8"}).trim().split(/\r?\n/)[0];
    const install = path.resolve(path.dirname(cmd), "..");
    appRoot = fs.readdirSync(install).map(n => path.join(install,n,"resources","app"))
      .find(p => fs.existsSync(path.join(p,"extensions","node_modules","typescript","lib","typescript.js")));
  } catch (_) {}
  const ts = loadTypeScriptCompiler({tsAppRoot:appRoot});
  if (!ts) return t.skip("VS Code TypeScript compiler unavailable");
  const keys = declaredCallKeys(ts, "sample.ts", code);
  assert.deepEqual([...keys.values()], [["up", "down"]]);
  assert.equal(readOnlyTableAliases(ts, "sample.ts", code).size, 2);
  assert.equal(readOnlyTableAliases(ts, "sample.ts", "const alias = table; alias['up'] = other;").size, 0);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-union-"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  fs.writeFileSync(path.join(root, "sample.ts"), code);
  const graph = await analyzeWorkspace(root, {tsModule:ts});
  const limited = graph.hierarchy.definitions.find(d => d.name === "limited").steps.find(s => s.kind === "call");
  const names = (limited.candidateDefIds || []).map(id => graph.hierarchy.definitions.find(d => d.id === id)?.name).sort();
  assert.deepEqual(names, ["down", "up"]);
  for (const name of ["open", "changed", "escaped"]) {
    const step = graph.hierarchy.definitions.find(d => d.name === name).steps.find(s => s.kind === "call" && s.expression?.includes("table"));
    assert.ok(!step?.candidateDefIds?.length, name);
  }
});

async function scan(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-v17-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  return analyzeWorkspace(root);
}
function wires(g) {
  return [...g.files.flatMap(f => f.internal?.edges || []), ...g.workspaceEdges].filter(e => e.kind === "dynamic_call");
}
function labels(g) { return wires(g).map(e => e.label).sort(); }

test("Python ordinary modules retain top-level calls and re-export identity without becoming entry seeds", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-module-"));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  fs.mkdirSync(path.join(root,"pkg"));
  const put = (name,text) => fs.writeFileSync(path.join(root,"pkg",name),text);
  put("__init__.py","from .api import format_value as pretty\n");
  put("api.py","def format_value(n): return n + 1\ndef apply(fn): return fn()\n");
  put("app.py","from . import pretty as alias\nfrom .api import apply\nresult = alias(1)\ncallback = apply(alias)\n");
  let g = await analyzeWorkspace(root);
  const module = g.hierarchy.definitions.find(d=>d.file==="pkg/app.py"&&d.name==="<module>");
  assert.ok(module);
  assert.ok(!g.hierarchy.entrySeeds.some(s=>s.defId===module.id));
  assert.ok(module.steps.some(s=>s.line===3&&s.targetFile==="pkg/api.py"&&s.targetName==="format_value"));
  assert.ok(g.workspaceEdges.some(e=>e.kind==="call"&&e.source==="pkg/app.py"&&e.target==="pkg/api.py"));
  assert.ok(!g.hierarchy.definitions.find(d=>d.file==="pkg/api.py"&&d.name==="apply").steps.some(s=>s.targetName==="format_value"));
  put("__init__.py","from .api import missing as pretty\n");
  g = await analyzeWorkspace(root);
  const broken = g.hierarchy.definitions.find(d=>d.file==="pkg/app.py"&&d.name==="<module>");
  assert.ok(!broken.steps.some(s=>s.line===3&&s.targetName==="format_value"));
});

test("Python Literal key annotations qualify named candidates without treating open or modified keys as calls", async t => {
  const g = await scan(t, {"sample.py": [
    "from typing import Literal",
    "def up(): pass", "def down(): pass", "def reset(): pass",
    "TABLE = {'up': up, 'down': down, 'reset': reset}",
    "def limited(key: Literal['up', 'down']): return TABLE[key]()",
    "def open_key(key: str): return TABLE[key]()",
    "def changed(key: Literal['up', 'down']):",
    "    key = unknown()",
    "    return TABLE[key]()"
  ].join("\n")});
  const defs = g.hierarchy.definitions;
  const call = name => defs.find(d=>d.name===name).steps.find(s=>s.kind==="call"&&s.label.includes("TABLE"));
  assert.deepEqual(call("limited").candidateDefIds.map(id=>defs.find(d=>d.id===id).name).sort(), ["down","up"]);
  assert.match(call("limited").detail,/Declared key types/);
  assert.ok(!call("open_key").candidateDefIds?.length);
  assert.ok(!call("changed").candidateDefIds?.length);
});

test("Python dict, sequence, explicit alternatives and known keys retain exact targets", async t => {
  const g = await scan(t, { "a.py": [
    "def alpha(): pass", "def beta(): pass", "TABLE = {'a': alpha, 'b': beta}",
    "SEQ = [alpha, beta]", "def dispatch(key, flag):",
    "    TABLE[key]()", "    TABLE['a']()", "    SEQ[key]()",
    "    chosen = alpha if flag else beta", "    chosen()"
  ].join("\n") });
  assert.deepEqual(labels(g), ["alpha", "beta"]);
  const direct = g.files[0].internal.edges.filter(e => e.id?.startsWith("site:") && e.kind === "call");
  assert.deepEqual(direct.map(e => [e.line, e.label]), [[7, "alpha"]]);
  assert.ok(!g.files[0].internal.edges.some(e => ["dynamic","unresolved","dynamic_call"].includes(e.kind) && e.line === 7));
  assert.equal(g.files[0].callables.find(c => c.name === "dispatch").steps.find(s => s.line === 7).call.status, "resolved");
  assert.ok(wires(g).every(e => e.status === "dynamic" && e.targetDefId && e.targetLine));
  assert.ok(g.files[0].internal.edges.some(e => e.kind === "dynamic" && e.line === 6));
  const run = g.hierarchy.definitions.find(d => d.name === "dispatch");
  const dynamic = run.steps.find(s => s.line === 6 && s.kind === "call");
  assert.equal(dynamic.status, "dynamic");
  assert.ok(!dynamic.candidateDefIds?.length);
  assert.equal(dynamic.targetDefId ?? null, null);
});

test("Python imported table navigates to actual definitions and partial values retain unknown", async t => {
  const g = await scan(t, {
    "lib.py": "def alpha(): pass\ndef beta(): pass\nTABLE = {'a': alpha, 'b': beta, 'other': 42}\n",
    "app.py": "from lib import TABLE\ndef dispatch(key):\n    return TABLE[key]()\n"
  });
  assert.deepEqual(labels(g), []);
  assert.ok(!wires(g).some(e => e.source === "app.py"));
  assert.ok(g.files.find(f => f.id === "app.py").internal.edges.some(e => e.kind === "dynamic"));
});

test("Python rejects table mutation, escape, shadowing and non-callable references", async t => {
  const g = await scan(t, { "a.py": [
    "def alpha(): pass", "def beta(): pass", "T = [alpha, beta]",
    "def mutate(): T[0] = beta", "def run(k): T[k]()",
    "U = [alpha, beta]", "alias = U", "def other(k): U[k]()",
    "V = [alpha, beta]", "def shadow(V, k): V[k]()",
    "W = [42, 'alpha']", "def nope(k): W[k]()",
    "def refs(): return [alpha, beta]"
  ].join("\n") });
  assert.deepEqual(labels(g), []);
});

for (const ext of ["js", "ts"]) {
  test(ext + " object and array dispatch, static keys, and explicit alternatives", async t => {
    const g = await scan(t, { ["a." + ext]: [
      "function alpha() {}", "function beta() {}", "const table = {a: alpha, b: beta};",
      "const seq = [alpha, beta];", "function run(key, flag) {",
      "  table[key]();", "  table['a']();", "  seq[key]();",
      "  const chosen = flag ? alpha : beta;", "  chosen();",
      "  (flag ? alpha : beta)();", "}"
    ].join("\n") });
    assert.equal(wires(g).filter(e => e.line === 6).length, 0);
    assert.equal(wires(g).filter(e => e.line === 7).length, 0);
    assert.ok(g.files[0].internal.edges.some(e => e.kind === "call" && e.line === 7 && e.label === "alpha"));
    assert.equal(wires(g).filter(e => e.line === 8).length, 0);
    assert.equal(wires(g).filter(e => e.line === 10).length, 2);
    assert.equal(wires(g).filter(e => e.line === 11).length, 2);
    assert.ok(wires(g).every(e => e.status === "dynamic"));
  });
}

test("JS cross-file imports link real functions; mutations and shadowing do not fan out", async t => {
  const g = await scan(t, {
    "lib.js": "export function alpha() {}\nexport function beta() {}\nexport const table = {a: alpha, b: beta};\n",
    "app.js": "import { table } from './lib.js';\nexport function run(key) { return table[key](); }\n"
  });
  assert.deepEqual(labels(g), []);
  const bad = await scan(t, { "bad.js": [
    "function alpha() {}", "function beta() {}", "const t = [alpha, beta];",
    "function mutate() { t[0] = beta; }", "function run(k) { return t[k](); }",
    "const u = [alpha, beta];", "const alias = u;", "function other(k) { return u[k](); }",
    "const v = [alpha, beta];", "function shadow(v, k) { return v[k](); }"
  ].join("\n") });
  assert.deepEqual(labels(bad), []);
});

test("projection preserves distinct direct, data and dynamic wires for the same pair", () => {
  const defs = [
    { id: "s", file: "a.py", kind: "function", line: 1, name: "src" },
    { id: "d", file: "a.py", kind: "function", line: 2, name: "dst" }
  ];
  const graph = { files: [{ id: "a.py", language: "python", internal: {
    components: defs, edges: [
      { source: "s", target: "d", kind: "call", status: "resolved" },
      { source: "s", target: "d", kind: "data", status: "resolved" }
    ] } }], hierarchy: { definitions: defs }, workspaceEdges: [],
    dynamicWireEvidence: [{ sourceFile: "a.py", ownerLine: 1, line: 5, targetFile: "a.py", targetLine: 2 }] };
  const result = addDynamicWires(graph, ".");
  assert.deepEqual(result.files[0].internal.edges.map(e => e.kind), ["call", "data", "dynamic_call"]);
  assert.equal(graph.files[0].internal.edges.length, 2, "cached graph remains unchanged");
});

test("wire modes preserve their palette and candidate navigation", () => {
  const js = fs.readFileSync(path.join(__dirname, "../media/circuit.js"), "utf8");
  const relations = require("../media/circuitRelations");
  const css = fs.readFileSync(path.join(__dirname, "../media/circuit.css"), "utf8");
  assert.match(js, /isSimple && relationType !== "error" \? getSourceColor\(edge.source\) : null/);
  assert.match(js, /edge\.kind === "dynamic_call" \? edge\.targetFile/);
  assert.match(js, /data-candidate-index/);
  assert.match(css, /wire-mode-detailed \.wire-path\.kind-call\.status-resolved/);
  assert.match(css, /wire-mode-detailed \.wire-path\.kind-data\.status-resolved/);
  assert.equal(relations.markerId({ kind: "dynamic_call", status: "dynamic" }), "arrow-dynamic");
  assert.match(css, /kind-dynamic_call \{ stroke: var\(--wire-dynamic\); stroke-dasharray: 2 4/);
});

test("v1.7 local tables, known keys, partial values and mutation boundaries", async t => {
  const g = await scan(t, {
    "a.py": [
      "def alpha(): pass", "def beta(): pass", "def run(k):",
      "    table = [alpha, beta]", "    key = 0", "    table[key]()",
      "    table[-1]()"
    ].join("\n"),
    "b.ts": [
      "function alpha() {}", "function beta() {}", "function run(k: string) {",
      "  const table: Record<string, unknown> = {a: alpha, b: beta, other: 42};",
      "  const key = 'a';", "  table[key]();", "  table[k]();", "}"
    ].join("\n")
  });
  const a = g.files.find(f => f.id === "a.py").internal.edges.filter(e => e.id?.startsWith("site:"));
  assert.deepEqual(a.map(e => [e.line, e.label]).sort(), [[6, "alpha"], [7, "beta"]]);
  const b = g.files.find(f => f.id === "b.ts").internal.edges.filter(e => e.id?.startsWith("site:"));
  assert.deepEqual(b.filter(e => e.line === 6).map(e => e.label), ["alpha"]);
  assert.deepEqual(b.filter(e => e.line === 7), []);
  assert.ok(g.files.find(f => f.id === "b.ts").internal.edges.some(e => e.kind === "dynamic" && e.line === 7));
});

test("provider candidates use concrete call-site IDs and never expand implementation lists", () => {
  const defs = [
    { id: "s", file: "A.java", kind: "method", line: 1, name: "src",
      steps: [{ kind: "call", line: 5, status: "dynamic", candidateDefIds: ["a", "b"] },
        { kind: "call", line: 6, status: "unresolved", implementationIds: ["a", "b"] }] },
    { id: "a", file: "A.java", kind: "method", line: 10, name: "alpha" },
    { id: "b", file: "A.java", kind: "method", line: 20, name: "beta" }
  ];
  const graph = { files: [{ id: "A.java", language: "java", internal: { components: defs, edges: [] } }],
    hierarchy: { definitions: defs }, workspaceEdges: [] };
  assert.deepEqual(labels(addDynamicWires(graph, ".")), ["alpha", "beta"]);
});

test("provider ranges distinguish separate calls on one line", () => {
  const { groupProviderCallRanges } = require("../src/providerCallRanges");
  const range = (a,b) => ({ start: { line: 4, character: a }, end: { line: 4, character: b } });
  const a = { uri: "a", name: "alpha" }, b = { uri: "b", name: "beta" };
  const { groups, keyFor } = groupProviderCallRanges([
    { to: a, fromRanges: [range(1, 4), range(9, 12)] },
    { to: b, fromRanges: [range(1, 4)] },
    { to: a, fromRanges: [range(1, 4)] },
  ], x => x);
  assert.equal(groups.get(keyFor(range(1, 4))).size, 2);
  assert.equal(groups.get(keyFor(range(9, 12))).size, 1);
});

test("literal keys resolve directly, invalid keys do not fan out, and same-line sites stay separate", async t => {
  const g = await scan(t, {
    "a.py": [
      "def alpha(): pass", "def beta(): pass", "D = {0: alpha, 1: beta}",
      "S = [alpha, beta]", "def run(k):",
      "    D[-1](); D[None](); D[3]()", "    S[-1](); D[k](); S[k]()"
    ].join("\n"),
    "b.ts": [
      "function alpha() {}", "function beta() {}", "const T = {a: alpha, b: beta};",
      "function run(k: string) {", "  T['a'](); T[null](); T['missing']();",
      "  T[k](); T[k]();", "}"
    ].join("\n")
  });
  const py = g.files.find(f => f.id === "a.py").internal.edges.filter(e => e.id?.startsWith("site:"));
  assert.deepEqual(py.filter(e => e.line === 6), []);
  assert.deepEqual(py.filter(e => e.line === 7 && e.kind === "call").map(e => e.label), ["beta"]);
  assert.equal(py.filter(e => e.line === 7 && e.kind === "dynamic_call").length, 0);
  assert.equal(new Set(py.filter(e => e.kind === "dynamic_call").map(e => e.column)).size, 0);
  const js = g.files.find(f => f.id === "b.ts").internal.edges.filter(e => e.id?.startsWith("site:"));
  assert.deepEqual(js.filter(e => e.line === 5).map(e => [e.kind, e.label]), [["call", "alpha"]]);
  assert.equal(js.filter(e => e.line === 6 && e.kind === "dynamic_call").length, 0);
  assert.equal(new Set(js.filter(e => e.line === 6).map(e => e.column)).size, 0);
  const tsFile = g.files.find(f => f.id === "b.ts");
  assert.ok(tsFile.unknownCalls.some(u => u.line === 5 && u.expression.includes("null")));
  assert.ok(!tsFile.unknownCalls.some(u => u.line === 5 && /['"]a['"]/.test(u.expression)));
  assert.equal(tsFile.callables.find(c => c.name === "run").steps.find(s => /['"]a['"]/.test(s.expr || ""))?.call?.status, "resolved");
});

test("remaining dynamic sink points to the surviving callback and keeps indexed selection truthful", async t => {
  const g = await scan(t, { "a.py": [
    "def alpha(text): return text", "def beta(text): return text",
    "STYLES = {'a': alpha, 'b': beta}", "CHANNELS = [alpha, beta]",
    "def first(style, text):", "    result = STYLES[style](text)", "    return result",
    "def second(channel, message):", "    return CHANNELS[channel](message)",
    "def literal():", "    STYLES['a']('hi')", "def callback(fn):", "    fn()"
  ].join("\n") });
  const file = g.files[0];
  const sinks = file.internal.components.filter(c => c.kind === "dynamic_sink");
  assert.equal(sinks.length, 1);
  assert.equal(sinks[0].line, 6);
  assert.match(sinks[0].signature, /^3 dynamic/);
  const edges = file.internal.edges.filter(e => e.target === sinks[0].id);
  assert.equal(edges.length, 3);
  assert.deepEqual(edges.map(e => e.line).sort((a,b) => a-b), [6, 9, 13]);
  const { describeOpBeginner } = require("../media/presentation");
  for (const [name, line, table, key] of [["first", 6, /styles/i, /style/i], ["second", 9, /channels/i, /channel/i]]) {
    const fn = file.callables.find(c => c.name === name);
    const step = fn.steps.find(s => s.line === line && s.call);
    assert.ok(step, name);
    const description = describeOpBeginner(step);
    assert.match(description, table);
    assert.match(description, key);
    assert.doesNotMatch(description, /passes/i);
    assert.ok(step.inputs.includes(name === "first" ? "text" : "message"));
  }
});

test("branch assignments support only reachable keys and open keys do not fan out", async t => {
  const g = await scan(t, {
    "routes.py": [
      "def email(): pass", "def sms(): pass", "def push(): pass",
      "TABLE = {'email': email, 'sms': sms, 'push': push}",
      "def send(urgent):", "    key = 'email'", "    if urgent:", "        key = 'sms'",
      "    TABLE[key]()", "def overwrite():", "    key = 'email'", "    key = 'sms'",
      "    TABLE[key]()", "def open_key(key):", "    TABLE[key]()"
    ].join("\n"),
    "routes.ts": [
      "function email() {}", "function sms() {}", "function push() {}",
      "const TABLE = {email, sms, push};", "function send(urgent) {",
      "  let key = 'email';", "  if (urgent) { key = 'sms'; }", "  TABLE[key]();", "}",
      "function overwrite() {", "  let key = 'email';", "  key = 'sms';", "  TABLE[key]();", "}",
      "function openKey(key) { TABLE[key](); }"
    ].join("\n")
  });
  for (const [file, branch, overwrite, open] of [["routes.py",9,13,15],["routes.ts",8,13,15]]) {
    const edges = g.files.find(f => f.id === file).internal.edges;
    const at = line => edges.filter(e => e.line === line && e.id?.startsWith("site:"));
    assert.deepEqual(at(branch).map(e => e.label).sort(),["email","sms"],file);
    assert.ok(at(branch).every(e => e.kind === "dynamic_call" && /Source/.test(e.detail)),file);
    assert.deepEqual(at(overwrite).map(e => [e.kind,e.label]),[["call","sms"]],file);
    assert.deepEqual(at(open),[],file);
  }
});
