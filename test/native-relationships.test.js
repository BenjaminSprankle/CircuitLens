const test = require("node:test");
const assert = require("node:assert/strict");
const { matchProviderSymbol, selectPreparedSymbol, sameProviderSite, providerSiteNamesSymbol, callProbePosition } = require("../src/providerSymbolIdentity");
const { normalizeCalls, normalizeLocation, queryRelationship } = require("../src/nativeRelationships");
const { getNativeRelationships } = require("../src/nativeRelationshipView");
const { matchPythonCallable } = require("../src/pythonProviderIdentity");

const range = (line, col, length = 1) => ({start:{line, character:col}, end:{line, character:col+length}});
const uri = path => ({scheme:"file", fsPath:path, toString() { return "file://" + path; }});
const item = (name, path, line, col) => ({name, uri:uri(path), kind:11, range:range(line,0,80), selectionRange:range(line,col,name.length)});

test("cursor inside a provider word inspects its start without moving outside words", () => {
  const {normalizeCursorPosition}=require("../src/providerSymbolIdentity");
  const word=range(2,5,7),doc={getWordRangeAtPosition:()=>word};
  assert.deepEqual(normalizeCursorPosition(doc,{line:2,character:9}),word.start);
  const outside={line:2,character:15};
  assert.equal(normalizeCursorPosition(doc,outside),outside);
  assert.equal(normalizeCursorPosition({},outside),outside);
});

test("exact selections distinguish same-name owners, overloads and roots", () => {
  const a = {id:"a", name:"send", line:3, selectionColumn:5, endLine:20};
  const b = {id:"b", name:"send", line:3, selectionColumn:24, endLine:20};
  assert.equal(matchProviderSymbol([a,b], range(2,23,4), {name:"B.send"}).def.id, "b");
  assert.equal(matchProviderSymbol([a,b], range(5,1)).status, "none");
  assert.equal(matchProviderSymbol([a,b], range(2,23), {name:"constructor"}).status, "none");
  assert.equal(matchProviderSymbol([a,{...a,id:"overload"}],range(2,4)).status,"ambiguous");
  const correct = item("send","/Client/src/math.ts",2,4);
  assert.equal(selectPreparedSymbol([item("send","/Server/src/math.ts",2,4),correct],a,u=>u.fsPath,"/Client/src/math.ts"),correct);
  assert.equal(selectPreparedSymbol([item("send","/Server/src/math.ts",2,4)],a,u=>u.fsPath,"/Client/src/math.ts"),null);
});

test("direction, duplicate ranges, recursion and cycles keep caller-owned sites", () => {
  const a = item("A","/a.ts",0,9), b = item("B","/b.ts",1,9);
  const first = range(3,8,1), second = range(3,18,1);
  const out = normalizeCalls([{to:b,fromRanges:[first,second]}, {to:b,fromRanges:[first]}, {to:a,fromRanges:[range(4,2)]}],"outgoing",a);
  assert.equal(out.length,2);
  assert.equal(out[0].sites.length,2);
  assert.equal(out[0].sites[0].uri.fsPath,"/a.ts");
  assert.equal(out[1].item.name,"A");
  const incoming = normalizeCalls([{from:b,fromRanges:[first]}, {from:{...a,name:"module",selectionRange:range(0,0,0)},fromRanges:[second]}],"incoming",a);
  assert.equal(incoming[0].sites[0].uri.fsPath,"/b.ts");
  assert.equal(incoming[1].sites[0].uri.fsPath,"/a.ts");
});

test("definition links retain full and selection ranges and origin", () => {
  const link = {targetUri:uri("/a.ts"),targetRange:range(2,0,40),targetSelectionRange:range(2,8,4),originSelectionRange:range(6,4,4)};
  const loc = normalizeLocation(link);
  assert.equal(loc.uri,link.targetUri);
  assert.deepEqual(loc.range,link.targetRange);
  assert.deepEqual(loc.selectionRange,link.targetSelectionRange);
  assert.deepEqual(loc.originSelectionRange,link.originSelectionRange);
});

test("callback, constructor and enclosing method are not direct recursion", () => {
  const lines = ["handle() { handler(request); }","repeat() { repeat(); }","this.onDone()"];
  assert.equal(providerSiteNamesSymbol(lines,range(0,11,7),{name:"handle"}),false);
  assert.equal(providerSiteNamesSymbol(lines,range(1,11,6),{name:"repeat"}),true);
  assert.equal(providerSiteNamesSymbol(lines,range(2,0,11),{name:"constructor"}),false);
  assert.deepEqual(callProbePosition(lines,3,1),{line:2,character:5});
  assert.equal(sameProviderSite({line:2,column:12},range(1,11)),true);
  assert.equal(sameProviderSite({line:2,column:12},range(1,18)),false);
  const py = ["class Runner:","    def __init__(self, cb):","        self.callback = cb","    def run(self):","        self.callback()"];
  const file = {callables:[{name:"__init__",line:2,endLine:3},{name:"run",line:4,endLine:5}]};
  assert.equal(matchPythonCallable(file,py,3,14),null);
  assert.equal(matchPythonCallable(file,py,2,9).name,"__init__");
  assert.equal(matchPythonCallable(file,py,5,14),null);
});

test("native queries preserve prepared object identity and separate provider states", async () => {
  const a = item("A","/a.ts",0,9), b = item("B","/b.ts",1,9), calls = [];
  const vscode = {commands:{async executeCommand(command,...args) {
    calls.push([command,...args]);
    if (command === "vscode.prepareCallHierarchy") return [item("A","/wrong.ts",0,9),a];
    if (command === "vscode.executeDefinitionProvider") return [{uri:a.uri,range:a.selectionRange}];
    if (command === "vscode.executeImplementationProvider") return [{targetUri:b.uri,targetRange:b.range,targetSelectionRange:b.selectionRange}];
    if (command === "vscode.executeReferenceProvider") return [];
    assert.equal(args[0],a);
    if (command === "vscode.provideIncomingCalls") return [{from:b,fromRanges:[range(1,20)]}];
    if (command === "vscode.provideOutgoingCalls") return [{to:a,fromRanges:[range(0,30)]}];
  }}};
  const result = await getNativeRelationships(vscode,a.uri,{line:0,character:9},50);
  assert.equal(result.definition.items[0].uri,a.uri);
  assert.equal(result.implementation.items[0].uri,b.uri);
  assert.equal(result.references.state,"empty");
  assert.equal(result.incoming.items[0].sites[0].uri,b.uri);
  assert.equal(result.outgoing.items[0].item.name,"A");
  assert.equal(calls.length,6);
  const mismatch = await getNativeRelationships({commands:{async executeCommand(c) {
    return c === "vscode.prepareCallHierarchy" ? [b] : [];
  }}},a.uri,{line:0,character:9},50);
  assert.equal(mismatch.incoming.state,"identity mismatch");
  assert.equal((await queryRelationship(()=>Promise.reject(Error("offline")),"x",[],20)).state,"error");
  assert.equal((await queryRelationship(()=>undefined,"x",[],20)).state,"unregistered");
  assert.equal((await queryRelationship(()=>new Promise(()=>{}),"x",[],2)).state,"timeout");
});

test("Python missing exports never become resolved module calls, while re-exports survive", () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { execFileSync } = require("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-exports-"));
  try {
    fs.mkdirSync(path.join(root,"pkg"));
    fs.writeFileSync(path.join(root,"pkg","__init__.py"), "from .engine import valid\n");
    fs.writeFileSync(path.join(root,"pkg","engine.py"), "def valid():\n    return 1\n");
    fs.writeFileSync(path.join(root,"client.py"), "from pkg import valid, missing\ndef run():\n    valid()\n    missing()\n");
    const script = path.resolve(__dirname,"../analyzer/analyze_python.py");
    for (const mode of ["full","scalable"]) {
      const graph = JSON.parse(execFileSync("python",["-I",script,root,"--mode",mode],{encoding:"utf8",maxBuffer:20*1024*1024}));
      const edges = graph.workspaceEdges || [];
      assert.ok(edges.some(e => e.source === "client.py" && e.kind === "call" && e.target === "pkg/engine.py"), mode);
      assert.ok(!edges.some(e => e.source === "client.py" && (e.symbols || []).includes("missing")), mode);
    }
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test("native context separates highlights, type edges, outline and workspace symbols", async () => {
  const {getNativeContext, createNativePresenter} = require("../src/nativeContext");
  const a = item("Sink","/Client/model.ts",0,6), b = item("MailSink","/Server/model.ts",1,6);
  const seen = [];
  const vscode = { workspace:{asRelativePath:u=>u.fsPath}, commands:{async executeCommand(command,...args) {
    seen.push(command);
    if (command === "vscode.prepareTypeHierarchy") return [a];
    if (command === "vscode.provideSubtypes") { assert.equal(args[0],a); return [b]; }
    if (command === "vscode.provideSupertypes") return [];
    if (command === "vscode.executeDocumentHighlights") return [{range:range(0,6,4),kind:1},{range:range(1,2),kind:2}];
    if (command === "vscode.executeDocumentSymbolProvider") return [{name:"Sink",selectionRange:a.selectionRange,children:[
      {name:"send",selectionRange:range(2,4,4)}]}];
    if (command === "vscode.executeWorkspaceSymbolProvider") return [{name:"MailSink",location:{uri:b.uri,range:b.selectionRange}}];
    return [];
  }}};
  const result = await getNativeContext(vscode,a.uri,{line:0,character:6});
  const presenter = createNativePresenter(vscode);
  const sections = presenter.present(result,a.uri);
  assert.equal(sections.find(s=>s.key==="subtypes").rows[0].location.path,"/Server/model.ts");
  assert.deepEqual(sections.find(s=>s.key==="highlights").rows.map(r=>r.label),["Read","Write"]);
  const outline = presenter.present(await getNativeContext(vscode,a.uri,null,"outline"),a.uri);
  assert.deepEqual(outline[0].rows.map(r=>r.label),["Sink","  send"]);
  const workspace = presenter.present(await getNativeContext(vscode,a.uri,null,"workspace","Mail"),a.uri);
  assert.equal(workspace[0].rows[0].location.path,"/Server/model.ts");
  assert.ok(seen.includes("vscode.executeWorkspaceSymbolProvider"));
});

test("multiple native definitions retain navigable owner-qualified ambiguous locations", async () => {
  const {getNativeContext,createNativePresenter}=require("../src/nativeContext");
  const a=uri("/p/a.cpp"), b=uri("/p/b.cpp");
  const vscode={workspace:{asRelativePath:u=>u.fsPath},commands:{async executeCommand(command,...args){
    if(command==="vscode.executeDefinitionProvider")return [
      {uri:a,range:range(2,5,4)},{uri:b,range:range(4,5,4)}];
    if(command==="vscode.executeDocumentSymbolProvider")return args[0]===a
      ? [{name:"MailSink",range:range(2,0,30),children:[{name:"send",range:range(2,5,4)}]}]
      : [{name:"TextSink",range:range(4,0,30),children:[{name:"send",range:range(4,5,4)}]}];
    return [];
  }}};
  const data=await getNativeContext(vscode,a,{line:0,character:0});
  const section=createNativePresenter(vscode).present(data,a).find(s=>s.key==="definition");
  assert.equal(section.state,"ambiguous");
  assert.deepEqual(section.rows.map(r=>r.label),["MailSink.send","TextSink.send"]);
  assert.ok(section.rows.every(r=>r.note.includes("identity unverified")&&r.location.id));
});

test("native locations show distinct compact root labels and retain full navigation", async () => {
  const {createNativePresenter}=require("../src/nativeContext");
  const a=uri("/one/src/math.ts"), b=uri("/two/src/math.ts");
  const folders=[{name:"Project",index:0},{name:"Project",index:1}];
  const opened=[];
  const vscode={workspace:{workspaceFolders:folders,
    getWorkspaceFolder:u=>u===a?folders[0]:folders[1],asRelativePath:()=>"src/math.ts"},
    Range:class {constructor(...args){this.args=args;}},
    window:{showTextDocument:async (...args)=>opened.push(args)}};
  const p=createNativePresenter(vscode);
  const rows=p.present({definition:{state:"positive",items:[
    {uri:a,selectionRange:range(1,2,3)},{uri:b,selectionRange:range(1,2,3)}]}},a)[0].rows;
  assert.deepEqual(rows.map(r=>r.location.path),["Project [1]/src/math.ts","Project [2]/src/math.ts"]);
  assert.deepEqual(rows.map(r=>r.location.title),["/one/src/math.ts","/two/src/math.ts"]);
  await p.open(rows[1].location.id);
  assert.equal(opened[0][0],b);
  assert.deepEqual(opened[0][1].selection.args,[1,2,1,5]);
});
