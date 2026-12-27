const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {analyzeWorkspace} = require("../src/analyzerRunner");
function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"cl-bridges-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for (const [rel,text] of Object.entries(files)) {
    const f = path.join(root,rel); fs.mkdirSync(path.dirname(f),{recursive:true}); fs.writeFileSync(f,text);
  }
  return root;
}
test("CSS matches keep HTML and CSS source coordinates separate", async t => {
  const root = fixture(t, {
    "index.html": '<link rel="stylesheet" href="./style.css">\n\n\n\n<div class="card">Hello</div>\n',
    "style.css": '\n\n\n\n\n.card { color: red; }\n'
  });
  const graph = await analyzeWorkspace(root);
  const edge = graph.files.find(f=>f.id==="index.html").internal.edges.find(e=>e.kind==="style_match");
  assert.ok(edge);
  assert.equal(edge.line,5);
  assert.equal(edge.targetFile,"style.css");
  assert.equal(edge.targetLine,6);
});
test("nested standard-library copies do not satisfy absolute imports", async t => {
  const root = fixture(t, {
    "stdlib_sample/html/__init__.py": "",
    "stdlib_sample/html/entities.py": "def escape(): return 1\n",
    "stdlib_sample/html/parser.py": "from html.entities import escape\nfrom .entities import escape as local\ndef run():\n    escape()\n    local()\n"
  });
  const graph = await analyzeWorkspace(root);
  const edges = graph.workspaceEdges.filter(e=>e.source==="stdlib_sample/html/parser.py");
  assert.ok(edges.some(e=>e.kind==="call" && e.target==="stdlib_sample/html/entities.py" && e.lines.includes(5)));
  assert.ok(!edges.some(e=>e.lines.includes(1) || e.lines.includes(4)));
});
test("relative subprocess paths do not inherit the source directory", async t => {
  const root = fixture(t, {
    "workers/launcher.js": 'import {spawn, fork} from "node:child_process";\nimport path from "node:path";\nspawn(process.execPath, ["job.js"], {cwd:path.join(__dirname,"../other")});\nfork("job.js");\nspawn(process.execPath,[path.join(__dirname,"real.js")]);\n',
    "workers/job.js": "export function wrong() {}",
    "other/job.js": "export function other() {}",
    "workers/real.js": "export function real() {}"
  });
  const graph = await analyzeWorkspace(root,{forceFallbackParser:true});
  const edges = graph.workspaceEdges.filter(e=>e.source==="workers/launcher.js" && e.kind==="subprocess");
  assert.deepEqual(edges.map(e=>e.target),["workers/real.js"]);
});
test("document links display URLs without granting external launch handles", async () => {
  const {getNativeContext,createNativePresenter} = require("../src/nativeContext");
  const source = {scheme:"file",fsPath:"/root/index.html"};
  const local = {scheme:"file",fsPath:"/root/style.css",toString(){return "file:///root/style.css";}};
  const remote = {scheme:"https",toString(){return "https://example.test/";}};
  const range = {start:{line:2,character:4},end:{line:2,character:10}};
  const vscode = {commands:{executeCommand:async()=>[{range,target:local},{range,target:remote}]},
    workspace:{asRelativePath:u=>u.fsPath,getWorkspaceFolder:u=>u===local ? {} : null}};
  const result = await getNativeContext(vscode,source,null,"links");
  const rows = createNativePresenter(vscode).present(result,source)[0].rows;
  assert.deepEqual(rows.map(r=>r.label),["Link source","Linked file","Link source"]);
  assert.equal(rows[2].note,"https://example.test/");
  assert.ok(rows.every(r=>r.location.path !== "https://example.test/"));
});

test("JS and TS module links retain source evidence without calling event handlers at registration", async t => {
  const root = fixture(t, {
    "util.ts": "export function format() { return 1; }\n",
    "widget.js": "export function render() { return 2; }\n",
    "ui.js": 'import {format} from "./util.js";\nfunction onClick() { format(); }\ndocument.addEventListener("click", onClick);\n',
    "page.ts": 'import {render} from "./widget.js";\nexport function show() { render(); }\n'
  });
  const graph = await analyzeWorkspace(root, {forceFallbackParser:true});
  const edges = graph.workspaceEdges;
  assert.ok(edges.some(e=>e.source==="ui.js" && e.target==="util.ts" && e.kind==="import" && e.lines.includes(1)));
  assert.ok(edges.some(e=>e.source==="ui.js" && e.target==="util.ts" && e.kind==="call" && e.lines.includes(2)));
  assert.ok(!edges.some(e=>e.source==="ui.js" && e.kind==="call" && e.lines.includes(3)));
  assert.ok(edges.some(e=>e.source==="page.ts" && e.target==="widget.js" && e.kind==="call" && e.lines.includes(2)));
});
