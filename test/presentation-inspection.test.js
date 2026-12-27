const test=require("node:test"), assert=require("node:assert/strict");
const p=require("../media/presentation");
test("inspection labels and callable descriptions respect experience levels",()=>{
  assert.equal(p.formatReadableName("loadUserRecords"),"load User Records");
  const file={id:"worker.py",path:"worker.py",callables:[]};
  const fn={id:"fn:worker.py:run",name:"run",qualname:"run",line:1,steps:[],params:[]};
  file.callables=[fn];
  for(const level of ["beginner","developer","expert"]) {
    const result=p.presentCallable(fn,file,{files:[file],workspaceEdges:[]},{level});
    assert.ok(result);
  }
});
