const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {analyzeWorkspace} = require("../src/analyzerRunner");
const {ProviderRuntime} = require("../src/providerRuntime");
const {mappedSourcePath, isWithinRoot} = require("../src/workspaceScope");
const {NavigationState} = require("../src/navigationState");
function root(t) {
  const p = fs.mkdtempSync(path.join(os.tmpdir(),"cl-lifecycle-"));
  t.after(()=>fs.rmSync(p,{recursive:true,force:true}));
  return p;
}
function write(p, f, text) {
  const a = path.join(p,f); fs.mkdirSync(path.dirname(a),{recursive:true}); fs.writeFileSync(a,text); return a;
}
test("same relative path in separate roots stays scoped and unmapped files cannot open", t=>{
  const base=root(t), a=path.join(base,"one"), b=path.join(base,"two");
  write(a,"src/main.py","a=1"); write(b,"src/main.py","b=2"); write(a,"secret.txt","secret");
  const nav = new NavigationState({workspaceRoot:a,files:[{id:"src/main.py"}]});
  assert.ok(isWithinRoot(a,path.join(a,"src/main.py")));
  assert.ok(!isWithinRoot(a,path.join(b,"src/main.py")));
  assert.ok(mappedSourcePath(nav,a,"src/main.py"));
  for (const p of ["../two/src/main.py","secret.txt",path.join(b,"src/main.py"),"src/../secret.txt"]) {
    assert.ok(!mappedSourcePath(nav,a,p),p);
  }
});
test("in-flight provider responses cannot repopulate invalidated semantic cache", async t=>{
  const r=root(t), file=write(r,"client.py","pass");
  let release;
  const vscode={commands:{executeCommand:()=>new Promise(resolve=>{release=resolve;})}};
  const runtime=new ProviderRuntime({vscode});
  const pending=runtime.execCommand("definition",[],{fsPath:file,cacheKey:"def:"+file});
  runtime.invalidateWorkspace(r);
  release(["old"]);
  const result=await pending;
  assert.equal(result.stale,true);
  assert.equal(runtime.cache.size,0);
});
test("unsaved re-export breaks and restores consumer links with shifted ranges", async t=>{
  const r=root(t);
  write(r,"pkg/__init__.py","from .engine import valid\n");
  write(r,"pkg/engine.py","def valid():\n    return 1\n");
  write(r,"client.py","from pkg import valid\ndef run():\n    valid()\n");
  const file=path.join(r,"pkg/__init__.py");
  const client=path.join(r,"client.py");
  const docs=[
    {uri:{scheme:"file",fsPath:file},isDirty:true,version:2,getText:()=> "from .engine import missing\n"},
    {uri:{scheme:"file",fsPath:client},isDirty:true,version:2,getText:()=> "\n\nfrom pkg import valid\ndef run():\n    valid()\n"}
  ];
  const scan=()=>analyzeWorkspace(r,{vscode:{workspace:{textDocuments:docs}},enforceProviderReadiness:false});
  const hasCall=(g,line)=>g.workspaceEdges.some(e=>e.kind==="call" && e.source==="client.py" && e.target==="pkg/engine.py" && e.lines.includes(line));
  const broken=await scan();
  assert.ok(!hasCall(broken,5));
  docs[0].version++; docs[0].getText=()=> "from .engine import valid\n";
  const restored=await scan();
  assert.ok(hasCall(restored,5));
  assert.ok(!hasCall(restored,3));
  docs.forEach(d=>d.isDirty=false);
  const saved=await scan();
  assert.ok(hasCall(saved,3));
  assert.ok(!hasCall(saved,5));
});

test("diagnostics preserve severity, source, code and exact ranges per root file", ()=>{
  const {normalizeVsCodeDiagnostics,resolveMappedFileId} = require("../src/liveDiagnostics");
  const a=path.resolve("root-one"), b=path.resolve("root-two");
  const index=new Map([["src/a.py",{id:"src/a.py"}]]);
  assert.equal(resolveMappedFileId(a,index,new Map(),{scheme:"file",fsPath:path.join(b,"src/a.py")}),null);
  assert.equal(resolveMappedFileId(a,index,new Map(),{scheme:"file",fsPath:path.join(a,"src/a.py")}),"src/a.py");
  const rows=normalizeVsCodeDiagnostics(index.get("src/a.py"),[
    {severity:0,source:"Pyright",code:{value:"reportMissingImports"},message:"Missing export",
     range:{start:{line:3,character:4},end:{line:3,character:9}}},
    {severity:1,source:"Pyright",code:"warningCode",message:"Warning",
     range:{start:{line:5,character:0},end:{line:6,character:2}}}
  ]);
  assert.deepEqual(rows.map(d=>[d.severity,d.source,d.code,d.line,d.column,d.endLine,d.endColumn]),[
    ["error","Pyright","reportMissingImports",4,5,4,10],["warning","Pyright","warningCode",6,1,7,3]
  ]);
});
