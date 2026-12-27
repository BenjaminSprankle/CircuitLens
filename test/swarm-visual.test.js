const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { NavigationState } = require("../src/navigationState");
const relations = require("../media/circuitRelations");

test("relationships preserve call sites, distinguish data and bundle references", () => {
  const edge = (kind, line) => ({ source: "a.py", target: "b.py", kind, status: "resolved", lines: [line] });
  const edges = [edge("call", 1), edge("call", 2), edge("data", 3), edge("import", 4), edge("import", 5)];
  const grouped = relations.bundleWorkspaceEdges(edges);
  assert.equal(grouped.length, 4);
  assert.equal(grouped[3].bundledEdges.length, 2);
  assert.deepEqual(relations.fileConnections([], grouped), {
    requestsIn: 0, requestsOut: 2, dataIn: 0, dataOut: 1, referencesIn: 0, referencesOut: 1
  });
  assert.equal(relations.markerId({ kind: "dynamic_call", status: "dynamic" }), "arrow-dynamic");
  assert.equal(relations.markerId({ kind: "call", status: "unresolved" }), "arrow-unknown");
  assert.equal(relations.markerId({ kind: "call", status: "broken" }), "arrow-error");
});

test("unknown sink projection preserves one unknown and verified named candidates", () => {
  const internal = {
    components: [{ id: "fn" }, { id: "sink", kind: "dynamic_sink" }, { id: "named", kind: "function" }],
    edges: [
      { source: "fn", target: "sink", kind: "dynamic", line: 12, label: "computed call" },
      { source: "fn", target: "named", kind: "dynamic_call", status: "dynamic", line: 15 }
    ]
  };
  const unknown = [{ id: "u", ownerId: "fn", line: 12, column: 22, category: "dynamic" }];
  const projected = relations.projectUnknownSinks(internal, unknown, "cart.js", true);
  assert.equal(projected.unknownCalls.length, 1);
  assert.deepEqual(projected.edges.map(e => e.target), ["named"]);
  assert.deepEqual(projected.components.map(c => c.id), ["fn", "named"]);
  assert.equal(relations.relationType(projected.edges[0]), "dynamic");
  const fallback = relations.projectUnknownSinks(internal, [], "cart.js", true);
  assert.equal(fallback.unknownCalls.length, 1);
  assert.equal(fallback.unknownCalls[0].ownerId, "fn");
  const simple = relations.projectUnknownSinks(internal, unknown, "cart.js", false);
  assert.equal(simple.edges.length, 2);
  assert.equal(internal.components[1].name, undefined, "projection does not mutate analyzer data");
});

const edge = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find(p => fs.existsSync(p));

test("rendered circuit controls work at normal and split widths", { skip: !edge }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-swarm-visual-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ["a.py", "b.py", "asset.bin"].map(id => ({
    id, path: id, name: id, language: "python", metrics: {}, callables: [],
    opaqueResource: id.endsWith(".bin"),
    internal: { inputs: [], outputs: [], components: [], edges: [] }
  }));
  const edges = ["call", "data", "dynamic_call", "resource"].map((kind, i) => ({
    id: "e" + i, source: "a.py", target: i === 3 ? "asset.bin" : "b.py", kind,
    status: i === 2 ? "dynamic" : "resolved", label: kind, lines: [i + 1],
    sites: [{ line: i + 1, column: 2 }], evidence: ["Source-backed " + kind]
  }));
  const graph = { workspaceRoot: "project", files, workspaceEdges: edges, languages: ["python"] };
  const nav = new NavigationState(graph);
  const workspace = nav.getSnapshot();
  nav.openFile("a.py");
  const fileNav = nav.getSnapshot();
  const media = n => pathToFileURL(path.resolve(__dirname, "../media", n)).href;
  let html = buildWebviewHtml({ cspSource: "file:", styleUri: media("circuit.css"),
    layoutUri: media("layout.js"), traceUri: media("dataflowTrace.js"),
    presentationUri: media("presentation.js"), relationsUri: media("circuitRelations.js"),
    scriptUri: media("circuit.js"), nonce: "probe" });
  html = html.replace(/<meta[\s\S]*?http-equiv="Content-Security-Policy"[\s\S]*?>/i, "");
  html = html.replace("</head>", `<script>window.sent=[];window.acquireVsCodeApi=()=>({
    postMessage:m=>sent.push(m),getState:()=>null,setState:()=>{}});</script></head>`);
  html = html.replace("</body>", `<script>
    const r = {};
    try {
      const send = navigation => dispatchEvent(new MessageEvent("message", {data:{
        type:"graphData", graph:${JSON.stringify(graph)}, navigation, wireMode:"detailed"}}));
      send(${JSON.stringify(workspace)});
      const wire = kind => document.querySelector('.wire-group[data-wire-kind="' + kind + '"]');
      const stroke = kind => getComputedStyle(wire(kind).querySelector(".wire-path")).stroke;
      r.colors = ["call","data","dynamic_call"].map(stroke);
      r.dots = getComputedStyle(wire("dynamic_call").querySelector(".wire-path")).strokeDasharray;
      document.querySelector('.wire-group[data-wire-kind="call"]').dispatchEvent(new MouseEvent("click",{bubbles:true}));
      document.querySelector("[data-site-index]").click();
      r.site = sent.filter(m=>m.type==="openSource").at(-1);
      document.querySelector("[data-related-file]").click();
      r.target = document.getElementById("inspector-title").textContent;
      document.querySelector('[data-native-mode="relationships"]').click();
      const request=sent.filter(m=>m.type==="nativeInspect").at(-1);
      dispatchEvent(new MessageEvent("message",{data:{type:"nativeContextData",key:request.key,
        requestId:request.requestId,sections:[{key:"incoming",rows:[{label:"total",note:"Call site",
          location:{id:"location-1",path:"a.py",line:5,column:10}}]}]}}));
      document.querySelector(".native-result-row span").click();
      r.native=sent.filter(m=>m.type==="nativeOpen").at(-1)?.id;
      document.querySelector('#circuit-svg [data-node-id="asset.bin"]').dispatchEvent(new MouseEvent("click",{bubbles:true}));
      r.opaque = document.getElementById("btn-open-source").classList.contains("hidden");
      document.getElementById("btn-wire-mode").click();
      r.simple = !!wire("call").getAttribute("data-source-color");
      send(${JSON.stringify(fileNav)});
      r.file = !!document.querySelector(".rail-band");
      document.getElementById("btn-zoom-in").click();
      r.zoom = document.getElementById("zoom-readout").textContent;
      document.getElementById("tab-hierarchy").click();
      r.hierarchy = !document.getElementById("panel-hierarchy").hidden;
      send(${JSON.stringify(fileNav)});
      document.getElementById("tab-circuit-map").click();
      r.restored=!!document.querySelector(".rail-band");
      send(${JSON.stringify(workspace)});
      document.querySelector('#circuit-svg [data-node-id="b.py"]').dispatchEvent(new MouseEvent("click",{bubbles:true}));
    } catch(e) { r.error = String(e.stack || e); }
    setTimeout(() => {
      const chip=document.querySelector('#circuit-svg [data-node-id="b.py"]')?.getBoundingClientRect();
      const drawer=document.getElementById("inspector").getBoundingClientRect();
      r.uncovered=!!chip && (chip.right <= drawer.left || chip.bottom <= drawer.top);
      r.rects=[chip?.toJSON(),drawer.toJSON()];
      r.width=innerWidth;
      document.querySelector('.wire-group[data-wire-kind="call"]').dispatchEvent(new MouseEvent("click",{bubbles:true}));
      setTimeout(() => {
        const drawer=document.getElementById("inspector").getBoundingClientRect();
        r.endpoints=["a.py","b.py"].every(id=>{
          const p=document.querySelector('#circuit-svg [data-node-id="'+id+'"]')?.getBoundingClientRect();
          return p && (p.right <= drawer.left || p.bottom <= drawer.top);
        });
        const out=document.createElement("pre");out.id="report";out.textContent=JSON.stringify(r);document.body.appendChild(out);
      }, 500);
    }, 800);
  </script></body>`);
  const htmlPath = path.join(dir, "index.html");
  fs.writeFileSync(htmlPath, html);
  for (const width of [1280, 680]) {
    const dom = execFileSync(edge, ["--headless=new", "--disable-gpu", "--no-first-run",
      "--no-default-browser-check", `--user-data-dir=${path.join(dir, "profile-" + width)}`,
      `--window-size=${width},800`, "--virtual-time-budget=5000", "--dump-dom",
      pathToFileURL(htmlPath).href], { encoding: "utf8", timeout: 25000, maxBuffer: 8 * 1024 * 1024 });
    const match = dom.match(/<pre id="report">([\s\S]*?)<\/pre>/);
    assert.ok(match, "Edge emitted a report");
    const r = JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.deepEqual(r.colors, ["rgb(74, 222, 128)", "rgb(245, 158, 11)", "rgb(255, 77, 240)"]);
    assert.notEqual(r.dots, "none");
    assert.equal(r.site.filePath, "a.py");
    assert.equal(r.site.column, 2);
    assert.equal(r.target, "b.py");
    assert.equal(r.native, "location-1");
    assert.ok(r.opaque && r.simple && r.file && r.zoom && r.hierarchy && r.uncovered && r.restored && r.endpoints, JSON.stringify(r));
  }
});
