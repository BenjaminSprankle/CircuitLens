const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { analyzeWorkspace } = require("../src/analyzerRunner");
const { loadTypeScriptCompiler } = require("../src/tsAstHelper");

function compiler() {
  const direct = loadTypeScriptCompiler();
  if (direct) return direct;
  try {
    const cmd = require("node:child_process").execFileSync("where.exe", ["code"], {encoding:"utf8"}).trim().split(/\r?\n/)[0];
    const install = path.resolve(path.dirname(cmd), "..");
    for (const entry of fs.readdirSync(install)) {
      const ts = loadTypeScriptCompiler({tsAppRoot:path.join(install,entry,"resources","app")});
      if (ts) return ts;
    }
  } catch (_) {}
  return null;
}
async function scan(t, files, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cl-evidence-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,text);
  }
  return analyzeWorkspace(root,options);
}
test("literal unions respect lexical bindings regardless of shorthand order", async t => {
  const ts = compiler();
  if (!ts) return t.skip("TypeScript compiler unavailable");
  const graph = await scan(t, {"checkout.ts":[
    "function cash(n: number) { return n; }",
    "function card(n: number) { return n * 2; }",
    'export function first(method: "cash" | "card", n: number) { const handlers = {cash, card}; return handlers[method](n); }',
    'export function reversed(method: "cash" | "card", n: number) { const handlers = {card, cash}; return handlers[method](n); }',
    'export function shadow(cash: unknown, method: "cash" | "card") { const handlers = {cash, card}; return handlers[method](); }',
    'export function changed(method: "cash" | "card") { const handlers = {cash, card}; method = input(); return handlers[method](); }',
    'export function open(method: string) { const handlers = {cash, card}; return handlers[method](); }'
  ].join("\n")}, {tsModule:ts});
  const defs = graph.hierarchy.definitions;
  function names(owner) {
    const d = defs.find(d=>d.name===owner);
    const call = d.steps.find(s=>s.kind==="call" && s.expression?.includes("handlers"));
    return (call?.candidateDefIds || []).map(id=>defs.find(x=>x.id===id)?.name).sort();
  }
  assert.deepEqual(names("first"),["card","cash"]);
  assert.deepEqual(names("reversed"),["card","cash"]);
  assert.deepEqual(names("shadow"),["card"]);
  assert.deepEqual(names("changed"),[]);
  assert.deepEqual(names("open"),[]);
});

test("explicit rooted executable paths become opaque workspace resources", async t => {
  const ts = compiler();
  const graph = await scan(t, {
    "tools/run.py": [
      "from pathlib import Path", "import subprocess",
      'subprocess.run([Path(__file__).parent / "worker.exe"])',
      'subprocess.run(["worker.exe"])',
      'subprocess.run([Path(__file__).parent / "missing.exe"])',
      'subprocess.run([Path(__file__).parent / "worker.exe"], shell=True)',
      'subprocess.run([Path(__file__).parent / "worker.exe"], executable="other")',
      'def fake(Path):',
      '    subprocess.run([Path(__file__).parent / "worker.exe"])'
    ].join("\n"),
    "tools/worker.exe": "opaque bytes are never read by analysis"
  });
  const edges = graph.workspaceEdges.filter(e=>e.kind==="subprocess");
  assert.deepEqual(edges.map(e=>e.target),["tools/worker.exe"]);
  const binary = graph.files.find(f=>f.id==="tools/worker.exe");
  assert.equal(binary?.opaqueResource,true);
  assert.equal(binary?.language,"resource");
});

test("HTTP links require the actual method and a known local origin", async t => {
  const ts = compiler();
  if (!ts) return t.skip("TypeScript compiler unavailable");
  const graph = await scan(t, {
    "server.py": [
      "from flask import Flask", "app = Flask(__name__)",
      '@app.get("/items")', "def items(): return 'ok'",
      'app.run(port=8765)'
    ].join("\n"),
    "client.ts": [
      'fetch("http://localhost:8765/items");',
      'fetch("http://localhost:8765/items", options);',
      'fetch("http://localhost:8765/items", {...options});',
      'fetch("http://localhost:8765/items", {method: "POST"});',
      'fetch("http://localhost:9999/items");',
      'fetch("https://example.org:8765/items");'
    ].join("\n")
  }, {tsModule:ts});
  const edges = graph.workspaceEdges.filter(e=>e.kind==="http_endpoint" && e.source==="client.ts");
  assert.deepEqual(edges.map(e=>[e.target,e.lines]),[["server.py",[1]]]);
});

test("Node executable references require imported path and child_process bindings", async t => {
  const ts = compiler();
  if (!ts) return t.skip("TypeScript compiler unavailable");
  const graph = await scan(t, {
    "run.ts": [
      'import * as path from "node:path";',
      'import {spawn} from "node:child_process";',
      'spawn(path.join(__dirname, "worker.exe"));',
      'spawn("worker.exe");',
      'spawn(path.join(__dirname, "worker.exe"), [], {shell: true});',
      'function fake(path: any) { spawn(path.join(__dirname, "worker.exe")); }'
    ].join("\n"),
    "worker.exe": "opaque bytes"
  }, {tsModule:ts});
  const edges = graph.workspaceEdges.filter(e=>e.kind==="subprocess");
  assert.deepEqual(edges.map(e=>[e.target,e.lines]),[["worker.exe",[3]]]);
  assert.equal(graph.files.find(f=>f.id==="worker.exe")?.opaqueResource,true);
});

test("JSDoc literal key unions retain source-backed candidates and reject changed keys", async t => {
  const ts = compiler();
  if (!ts) return t.skip("TypeScript compiler unavailable");
  const graph = await scan(t, {"dispatch.js":[
    "function cash(n) { return n; }",
    "function card(n) { return n * 2; }",
    "const handlers = {cash, card};",
    "/** @param {'cash'|'card'} method */",
    "export function charge(method, n) { return handlers[method](n); }",
    "/** @param {'cash'|'card'} method */",
    "export function changed(method, n) { method = input(); return handlers[method](n); }",
    "/** @param {string} method */",
    "export function open(method, n) { return handlers[method](n); }"
  ].join("\n")}, {tsModule:ts});
  const defs = graph.hierarchy.definitions;
  const names = owner => {
    const call = defs.find(d=>d.name===owner).steps.find(s=>s.kind==="call" && s.expression?.includes("handlers"));
    return (call?.candidateDefIds || []).map(id=>defs.find(d=>d.id===id)?.name).sort();
  };
  assert.deepEqual(names("charge"),["card","cash"]);
  assert.deepEqual(names("changed"),[]);
  assert.deepEqual(names("open"),[]);
});
