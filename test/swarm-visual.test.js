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
      r.pulses = ["call","data"].map(kind => getComputedStyle(wire(kind).querySelector(".wire-pulse")).stroke);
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
      const controls=document.getElementById("zoom-controls").getBoundingClientRect();
      const strip=document.querySelector(".board-hud-bottom").getBoundingClientRect();
      const apart=b=>controls.right<=b.left||controls.left>=b.right||controls.bottom<=b.top||controls.top>=b.bottom;
      r.controlsClear=controls.width>0 && controls.right<=innerWidth && apart(drawer) && apart(strip);
      const ring=document.querySelector('#circuit-svg [data-node-id="b.py"] .chip-select-ring');
      r.ring=ring && getComputedStyle(ring).display;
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
    assert.deepEqual(r.colors, ["rgb(159, 186, 114)", "rgb(208, 179, 82)", "rgb(207, 142, 174)"]);
    assert.deepEqual(r.pulses, r.colors.slice(0, 2), "Pulses use their wire's color");
    assert.equal(r.controlsClear, true, "The inspector and legend must not cover the zoom controls");
    assert.equal(r.ring, "inline", "Selection shows its own ring");
    assert.notEqual(r.dots, "none");
    assert.equal(r.site.filePath, "a.py");
    assert.equal(r.site.column, 2);
    assert.equal(r.target, "b.py");
    assert.equal(r.native, "location-1");
    assert.ok(r.opaque && r.simple && r.file && r.zoom && r.hierarchy && r.uncovered && r.restored && r.endpoints, JSON.stringify(r));
  }
});

/** Runs in the page. It clicks, drags and measures the way a user of a narrow panel would. */
async function probePanel({ graph, navigation, ids }) {
  const r = {};
  try {
    const byId = (id) => document.getElementById(id);
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    const map = byId("circuit-svg"), inspector = byId("inspector"), viewport = byId("board-viewport");
    const block = (id) => map.querySelector(`.chip-group[data-node-id="${id}"]`);
    const box = (el) => el.getBoundingClientRect();
    const middle = (el) => [box(el).left + box(el).width / 2, box(el).top + box(el).height / 2];
    const send = (el, type, [clientX, clientY], Kind = MouseEvent, extra = {}) =>
      el.dispatchEvent(new Kind(type, { bubbles: true, cancelable: true, detail: 1, clientX, clientY, ...extra }));
    const fire = (type, at) => send(document.elementFromPoint(...at), type, at);
    const click = (at) => ["mousedown", "mouseup", "click"].forEach((type) => fire(type, at));
    const tap = (el) => ["mousedown", "mouseup", "click"].forEach((type) => send(el, type, middle(el)));
    const blockAt = (at) => document.elementFromPoint(...at)?.closest(".chip-group")?.dataset.nodeId;
    const emptySpot = () => {
      const area = box(viewport);
      for (let y = area.bottom - 30; y > area.top; y -= 15) for (let x = area.left + 20; x < area.right; x += 15) {
        if (document.elementFromPoint(x, y) === map) return [x, y];
      }
      throw new Error("The map has no empty spot");
    };
    const place = () => byId("circuit-world").getAttribute("transform");
    const rest = () => ({ closed: inspector.classList.contains("closed"), picked: map.querySelectorAll(".selected, .dimmed").length });

    const lines = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].filter((b) => b.width > 1).map((b) => Math.round(b.top))).size;
    };
    const measure = (panel) => {
      const title = panel.querySelector("h2"), open = panel.querySelector("#btn-open-source");
      const body = panel.querySelector(".inspector-body, .hierarchy-detail-body");
      const [labels, values] = [0, 1].map((i) => [...panel.querySelectorAll(".detail-kv")].map((row) => row.children[i]));
      const names = (els) => els.map((el) => el.textContent);
      return {
        width: Math.round(box(panel).width), title: title.textContent, titleLines: lines(title), titleShare: box(title).width / box(panel).width,
        openBelow: open && box(open).top >= box(title).bottom - 1, labels: names(labels),
        problems: {
          brokenLabels: names(labels.filter((el) => lines(el) !== 1)),
          // A value may wrap once it has the whole row to itself.
          squeezedValues: names(values.filter((el) => lines(el) > 1 && box(el).width < body.clientWidth * 0.7)),
          brokenButtons: names([...panel.querySelectorAll("button")].filter((el) => /^Open Code/.test(el.textContent) && box(el).width > 0 && lines(el) !== 1)),
          sideScroll: [panel, body].some((el) => el.scrollWidth > el.clientWidth + 1),
        },
      };
    };

    dispatchEvent(new MessageEvent("message", { data: { type: "graphData", graph, navigation, wireMode: "detailed", experienceLevel: "developer" } }));
    await sleep(100);
    byId("btn-fit").click();
    await sleep(100);

    // The first press opens the inspector. The second one must still find the same block under the pointer.
    const far = [...map.querySelectorAll(".chip-group")].sort((a, b) => box(b).right - box(a).right)[0].dataset.nodeId;
    const at = middle(block(far));
    click(at);
    const held = blockAt(at) === far && block(far).classList.contains("selected");
    click(at);
    fire("dblclick", at);
    await sleep(600);
    r.doubleClick = { held, opened: sent.filter((m) => m.type === "openFile").map((m) => m.fileId === far), ...rest() };

    // The map follows the pointer, so a drag ends on the block it started on and the browser sends a click there.
    const from = middle(block(ids.canvas)), to = [from[0] - 48, from[1] + 24], before = place();
    fire("mousedown", from);
    for (let i = 1; i <= 12; i += 1) fire("mousemove", [from[0] - i * 4, from[1] + i * 2]);
    await sleep(100);
    const sameBlock = blockAt(to) === ids.canvas;
    fire("mouseup", to);
    fire("click", to);
    r.drag = { moved: place() !== before, sameBlock, ...rest() };

    // Keyboard focus survives a redraw. A mouse click leaves no focus ring.
    const focused = block(ids.router);
    focused.focus();
    focused.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await sleep(600);
    r.router = measure(inspector);
    byId("btn-zoom-in").click();
    await sleep(100);
    r.redrawn = [block(ids.router) !== focused];
    r.focus = [document.activeElement === block(ids.router)];
    tap(block(ids.router));
    r.focus.push(map.contains(document.activeElement));

    // A large map draws every element again when it moves.
    const look = () => Object.fromEntries([...map.querySelectorAll(".chip-group, .wire-group, .unknown-wire-group, .dangling-wire-group")].map((g) => {
      const lit = ["selected", "reachable-node", "reachable-wire"].find((name) => g.classList.contains(name));
      return [g.dataset.nodeId || g.dataset.edgeId || g.dataset.wireId, lit || (Number(getComputedStyle(g).opacity) < 0.3 ? "dimmed" : "plain")];
    }));
    byId("btn-fit").click();
    await sleep(100);
    tap(block(ids.chart));
    await sleep(600);
    const drawn = block(ids.chart);
    r.lock = { clicked: look() };
    const start = emptySpot(), end = [start[0] + 30, start[1] - 20];
    fire("mousedown", start);
    fire("mousemove", end);
    await sleep(100);
    fire("mouseup", end);
    fire("click", end);
    r.lock.panned = look();
    r.redrawn.push(block(ids.chart) !== drawn);
    const panned = block(ids.chart);
    send(viewport, "wheel", middle(viewport), WheelEvent, { deltaY: -120 });
    await sleep(100);
    r.lock.zoomed = look();
    r.redrawn.push(block(ids.chart) !== panned);

    r.labels = [...map.querySelectorAll(".wire-label-text, .unknown-wire-badge-text, .dangling-wire-badge-text, .chip-lang-text")].map((text) => {
      const a = text.getBBox(), b = text.previousElementSibling.getBBox();
      return { kind: text.getAttribute("class").split(" ")[0], text: text.textContent, size: parseFloat(getComputedStyle(text).fontSize),
        fits: a.x >= b.x + 1 && a.x + a.width <= b.x + b.width - 1 && a.y >= b.y && a.y + a.height <= b.y + b.height };
    });

    click(emptySpot());
    r.emptyClick = rest();

    document.querySelector('.level-btn[data-level="beginner"]').click();
    tap(map.querySelector(".dangling-wire-group"));
    await sleep(100);
    r.warning = measure(inspector);

    byId("tab-hierarchy").click();
    await sleep(100);
    const card = () => document.querySelector(`.hier-card[data-def-id="${ids.owner}"]`);
    if (!card()) byId("btn-hier-collapse-all").click();
    await sleep(100);
    tap(card());
    await sleep(100);
    r.hierarchy = measure(byId("hierarchy-detail"));
  } catch (e) {
    r.error = String(e.stack || e);
  }
  const out = document.createElement("pre");
  out.id = "report";
  out.textContent = JSON.stringify(r);
  document.body.appendChild(out);
}

test("a narrow panel keeps inspector words whole, labels inside their pills and the lock through redraws", { skip: !edge }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-swarm-panel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [app, router, canvas, chart, helpers, loose] = ["web/app.js", "src/optimize/two_opt_router.cpp",
    "web/maps/warehouseMapCanvas.js", "web/charts/donutGaugeChart.js", "web/util/domHelpers.js", "web/legacy/importOrders.js"];
  const owner = `fn:${router}:improve_route_two_opt`;
  const unknown = { [router]: 8, [chart]: 17, [helpers]: 5, [loose]: 2 };
  const warning = { id: "w1", file: canvas, line: 41, column: 12, severity: "warning", originKind: "editor", source: "ts", code: "6133",
    symbol: "unusedLayerOffset", message: "'unusedLayerOffset' is declared but its value is never read." };
  const files = [app, router, canvas, chart, helpers, loose].map(id => ({
    id, path: id, name: id.split("/").pop(), language: id.endsWith(".cpp") ? "cpp" : "javascript", metrics: {}, callables: [],
    diagnostics: id === canvas ? [warning] : [],
    unknownCalls: Array.from({ length: unknown[id] || 0 }, (_, i) => ({ id: `${id}:${i}`, file: id, line: i + 1, column: 3,
      target: `renderRow${i}`, expression: `renderRow${i}(row)`, reason: "No target found", category: "unresolved" })),
    internal: { inputs: [], outputs: [], edges: [],
      components: id === router ? [{ id: owner, kind: "function", name: "improve_route_two_opt", line: 12, args: [] }] : [] }
  }));
  const graph = { workspaceRoot: "project", files, languages: ["cpp", "javascript"], diagnostics: [warning], virtualizeThreshold: 2,
    workspaceEdges: [[app, router], [app, canvas], [app, chart], [chart, helpers]].map(([source, target], i) => ({
      id: "e" + i, source, target, kind: "call", status: "resolved", label: "renderWarehouseRows", lines: [i + 1] })) };
  const input = { graph, navigation: new NavigationState(graph).getSnapshot(), ids: { router, canvas, chart, owner } };

  const media = n => pathToFileURL(path.resolve(__dirname, "../media", n)).href;
  const html = buildWebviewHtml({ cspSource: "file:", styleUri: media("circuit.css"), layoutUri: media("layout.js"),
    traceUri: media("dataflowTrace.js"), presentationUri: media("presentation.js"), relationsUri: media("circuitRelations.js"),
    scriptUri: media("circuit.js"), nonce: "probe" })
    .replace(/<meta[\s\S]*?http-equiv="Content-Security-Policy"[\s\S]*?>/i, "")
    // Virtual time does not wait for real frames, so skip transitions and run animation frames from timers.
    .replace("</head>", () => `<style>*{transition:none!important}</style><script>window.sent=[];
      window.requestAnimationFrame=f=>setTimeout(()=>f(performance.now()),16);window.cancelAnimationFrame=clearTimeout;
      window.acquireVsCodeApi=()=>({postMessage:m=>sent.push(m),getState:()=>null,setState:()=>{}});</script></head>`)
    .replace("</body>", () => `<script>(${probePanel})(${JSON.stringify(input).replace(/</g, "\\u003c")})</script></body>`);
  const htmlPath = path.join(dir, "index.html");
  fs.writeFileSync(htmlPath, html);

  // The first width puts the inspector beside the map, the second one below it.
  for (const width of [960, 700]) {
    const dom = execFileSync(edge, ["--headless=new", "--disable-gpu", "--no-first-run",
      "--no-default-browser-check", `--user-data-dir=${path.join(dir, "profile-" + width)}`,
      `--window-size=${width},800`, "--virtual-time-budget=8000", "--dump-dom",
      pathToFileURL(htmlPath).href], { encoding: "utf8", timeout: 25000, maxBuffer: 8 * 1024 * 1024 });
    const match = dom.match(/<pre id="report">([\s\S]*?)<\/pre>/);
    assert.ok(match, "The page emitted a report");
    const r = JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
    assert.equal(r.error, undefined, `${width}px: ${r.error}`);

    assert.deepEqual(r.doubleClick, { held: true, opened: [true], closed: true, picked: 0 }, "A double click opens the block it started on");
    assert.deepEqual(r.drag, { moved: true, sameBlock: true, closed: true, picked: 0 }, "Dragging a block moves the map and selects nothing");
    assert.deepEqual(r.focus, [true, false]);

    const lit = { [chart]: "selected", [app]: "reachable-node", [helpers]: "reachable-node", e2: "reachable-wire", e3: "reachable-wire",
      [`unknown-wire-group:ws:${chart}`]: "plain", [`unknown-wire-group:ws:${helpers}`]: "plain" };
    assert.ok(Object.keys(lit).every(id => id in r.lock.clicked) && Object.keys(r.lock.clicked).length > 12, JSON.stringify(r.lock.clicked));
    for (const [step, items] of Object.entries(r.lock)) {
      for (const [id, look] of Object.entries(items)) assert.equal(look, lit[id] || "dimmed", `${width}px, ${step}: ${id}`);
    }
    assert.deepEqual(r.redrawn, [true, true, true], "Every zoom and pan drew the map again");
    assert.deepEqual(r.emptyClick, { closed: true, picked: 0 });

    assert.equal(new Set(r.labels.map(l => l.kind)).size, 4, "Wire, unknown-call, problem and language labels are all drawn");
    assert.deepEqual(r.labels.filter(l => !l.fits), [], "Every label fits its pill");
    assert.ok(r.labels.every(l => l.size >= (l.kind === "wire-label-text" ? 12 : 11)));

    for (const panel of [r.router, r.warning, r.hierarchy]) {
      assert.deepEqual(panel.problems, { brokenLabels: [], squeezedValues: [], brokenButtons: [], sideScroll: false }, `${width}px: ${JSON.stringify(panel)}`);
    }
    assert.deepEqual([r.router.title, r.router.titleLines], ["two_opt_router.cpp", 1]);
    assert.ok(r.router.labels.includes("Path") && r.hierarchy.labels.includes("Shared ID"));
    if (width === 960) {
      assert.ok(r.router.width >= 280 && r.router.width <= 320, `The inspector is ${r.router.width}px wide`);
      assert.ok(r.router.openBelow && r.warning.openBelow, "Open Code sits below the title");
      assert.ok(r.warning.titleLines <= 2 && r.warning.titleShare > 0.7, JSON.stringify(r.warning));
    }
  }
});
