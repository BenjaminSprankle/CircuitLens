const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");
const { analyzeWorkspace } = require("../src/analyzerRunner");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const edge = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find(p => fs.existsSync(p));

test("rendered code wires have distinct routes, semantic colors, filters and target navigation", { skip: !edge }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v17-render-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "lib.py"), "def first(): pass\ndef second(): pass\nREMOTE = {'a': first, 'b': second}\n");
  fs.writeFileSync(path.join(project, "app.py"), [
    "from lib import REMOTE", "def alpha(): pass", "def beta(): pass", "LOCAL = {'a': alpha, 'b': beta}",
    "def run(flag):", "    k = 'a'", "    if flag:", "        k = 'b'", "    LOCAL[k]()", "    REMOTE[k]()", "    LOCAL['a']()"
  ].join("\n"));
  const graph = await analyzeWorkspace(project);
  const nav = new NavigationState(graph);
  const workspace = nav.getSnapshot();
  nav.openFile("app.py");
  const fileNav = nav.getSnapshot();
  const media = n => pathToFileURL(path.resolve(__dirname, "../media", n)).href;
  let html = buildWebviewHtml({ cspSource: "file:", styleUri: media("circuit.css"), layoutUri: media("layout.js"),
    traceUri: media("dataflowTrace.js"), presentationUri: media("presentation.js"), scriptUri: media("circuit.js"), nonce: "probe" });
  html = html.replace(/<meta[\s\S]*?http-equiv="Content-Security-Policy"[\s\S]*?>/i, "");
  html = html.replace("</head>", `<script>window.sent=[];window.acquireVsCodeApi=()=>({postMessage:m=>window.sent.push(m),getState:()=>null,setState:()=>{}});</script></head>`);
  const script = `<script>
  (function() {
    const r = {};
    try {
      const graph = ${JSON.stringify(graph).replace(/</g, "\\u003c")};
      const send = navigation => window.dispatchEvent(new MessageEvent("message", {data:{type:"graphData", graph, navigation, wireMode:"simple", experienceLevel:"developer"}}));
      const wires = kind => Array.from(document.querySelectorAll(".wire-group")).filter(w=>w.getAttribute("data-wire-kind")===kind);
      const paths = list => list.map(w=>w.querySelector(".wire-path").getAttribute("d"));
      const separation = list => {
        const pts = list.map(w => { const p=w.querySelector(".wire-path"); return p.getPointAtLength(p.getTotalLength()/2); });
        return pts.length === 2 ? Math.hypot(pts[0].x-pts[1].x,pts[0].y-pts[1].y) : 0;
      };
      const colors = list => list.map(w=>getComputedStyle(w.querySelector(".wire-path")).stroke);
      const sourceColors = list => list.map(w=>{
        const hex=w.getAttribute("data-source-color");
        return "rgb("+[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)).join(", ")+")";
      });
      const markers = list => list.map(w=> {
        const id=w.querySelector(".wire-path").getAttribute("marker-end").slice(5,-1);
        return getComputedStyle(document.querySelector("#"+id+" path")).fill;
      });
      send(${JSON.stringify(workspace)});
      let cross = wires("dynamic_call").filter(w=>w.getAttribute("data-source")==="app.py" && w.getAttribute("data-target")==="lib.py");
      r.crossCount=cross.length; r.crossRoutes=new Set(paths(cross)).size; r.crossSeparation=separation(cross); r.crossSimple=colors(cross);
      r.crossSources=sourceColors(cross); r.crossSimpleMarkers=markers(cross);
      cross[0].dispatchEvent(new MouseEvent("click",{bubbles:true}));
      document.getElementById("btn-open-source").click();
      r.crossOpen=window.sent.filter(x=>x.type==="openSource").at(-1);
      const filter=document.querySelector('input[data-filter="dynamic"]');
      filter.click(); r.filtered=wires("dynamic_call").length;
      filter.click();
      document.getElementById("btn-wire-mode").click();
      r.crossDetailed=colors(wires("dynamic_call"));
      r.crossDetailedMarkers=markers(wires("dynamic_call"));
      send(${JSON.stringify(fileNav)});
      let local=wires("dynamic_call");
      r.localCount=local.length; r.localRoutes=new Set(paths(local)).size; r.localSeparation=separation(local); r.localSimple=colors(local);
      r.localSources=sourceColors(local); r.localSimpleMarkers=markers(local);
      r.directSimple=colors(wires("call"));
      local[1].dispatchEvent(new MouseEvent("click",{bubbles:true}));
      document.getElementById("btn-open-source").click();
      r.localOpen=window.sent.filter(x=>x.type==="openSource").at(-1);
      document.getElementById("btn-wire-mode").click();
      r.localDetailed=colors(wires("dynamic_call")); r.directDetailed=colors(wires("call"));
      document.getElementById("tab-hierarchy").click();
      const expand=document.getElementById("btn-hier-collapse-all");
      if (expand.textContent.includes("Collapse")) expand.click();
      expand.click();
      const symbol=Array.from(document.querySelectorAll(".hier-card[data-def-id]"))
        .find(el=>el.getAttribute("data-def-id").includes(":run"));
      r.hierarchySymbol=Boolean(symbol);
      if (symbol) symbol.dispatchEvent(new MouseEvent("click",{bubbles:true}));
      const native=document.querySelector('[data-native-mode="relationships"]');
      r.hierarchyNative=Boolean(native);
      if (native) native.click();
      const nativeRequest=window.sent.filter(x=>x.type==="nativeInspect").at(-1);
      r.nativeRequest=nativeRequest?.mode;
      if(nativeRequest)window.dispatchEvent(new MessageEvent("message",{data:{type:"nativeContextData",
        key:nativeRequest.key,requestId:nativeRequest.requestId,sections:[
          {key:"incoming",state:"empty",rows:[]},
          {key:"outgoing",state:"positive",rows:[{label:"first",note:"Call site",
            location:{id:"1",path:"Client/lib.py",title:"C:/work/Client/lib.py",line:2,column:1}}]}
        ]}}));
      const panel=document.querySelector("[data-native-panel]");
      r.nativeLabels=panel?.textContent.includes("Incoming calls · VS Code returned no locations") &&
        panel?.textContent.includes("Outgoing calls · 1 location");
      r.nativeTitle=panel?.querySelector("[data-native-open]")?.title;
      r.noDuplicateRelationshipControl=!panel?.querySelector('[data-native-mode="relationships"]');
    } catch(e) {r.error=String(e.stack||e);}
    const out=document.createElement("pre");out.id="render-probe";out.textContent=JSON.stringify(r);document.body.appendChild(out);
  })();</script>`;
  html = html.replace("</body>", script + "</body>");
  const file = path.join(root, "index.html");
  fs.writeFileSync(file, html);
  const dom = execFileSync(edge, ["--headless=new","--disable-gpu","--no-first-run","--no-default-browser-check",
    `--user-data-dir=${path.join(root,"profile")}`,"--virtual-time-budget=2500","--dump-dom",pathToFileURL(file).href],
    { encoding:"utf8", timeout:30000, maxBuffer:12*1024*1024 });
  const match = dom.match(/<pre id="render-probe">([\s\S]*?)<\/pre>/);
  assert.ok(match, "browser rendered probe");
  const report = JSON.parse(match[1].replace(/&quot;/g,'"').replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">"));
  assert.equal(report.error, undefined);
  assert.equal(report.crossCount, 2); assert.equal(report.crossRoutes, 2);
  assert.ok(report.crossSeparation > 5, `cross-file routes overlap: ${report.crossSeparation}`);
  assert.deepEqual(report.crossSimple, report.crossSources);
  assert.deepEqual(report.crossSimpleMarkers, report.crossSources);
  assert.deepEqual(report.crossDetailed, Array(2).fill("rgb(207, 142, 174)"));
  assert.deepEqual(report.crossDetailedMarkers, report.crossDetailed);
  assert.equal(report.filtered, 0);
  assert.equal(report.crossOpen.filePath, "lib.py"); assert.ok([1,2].includes(report.crossOpen.line));
  assert.equal(report.localCount, 2); assert.equal(report.localRoutes, 2);
  assert.ok(report.localSeparation > 5, `local routes overlap: ${report.localSeparation}`);
  assert.deepEqual(report.localSimple, report.localSources);
  assert.deepEqual(report.localSimpleMarkers, report.localSources);
  assert.deepEqual(report.localDetailed, Array(2).fill("rgb(207, 142, 174)"));
  assert.ok(report.directSimple.length);
  assert.ok(report.directDetailed.includes("rgb(159, 186, 114)"));
  assert.equal(report.localOpen.filePath, "app.py"); assert.ok([2,3].includes(report.localOpen.line));
  assert.equal(report.hierarchySymbol,true);
  assert.equal(report.hierarchyNative,true);
  assert.equal(report.nativeRequest,"relationships");
  assert.equal(report.nativeLabels,true);
  assert.equal(report.nativeTitle,"C:/work/Client/lib.py:2:1");
  assert.equal(report.noDuplicateRelationshipControl,true);
});
