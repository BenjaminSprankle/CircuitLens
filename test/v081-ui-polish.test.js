const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough } = require("../src/walkthrough");
const pres = require("../media/presentation");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

function hexToOkLab(hex) {
  const r8 = parseInt(hex.slice(1, 3), 16);
  const g8 = parseInt(hex.slice(3, 5), 16);
  const b8 = parseInt(hex.slice(5, 7), 16);
  const dec = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const r = dec(r8);
  const g = dec(g8);
  const b = dec(b8);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}

function okLabDist(hex1, hex2) {
  const c1 = hexToOkLab(hex1);
  const c2 = hexToOkLab(hex2);
  return Math.hypot((c1.L - c2.L) * 1.4, c1.a - c2.a, c1.b - c2.b);
}

function createSynthetic24FileProject(dir) {
  const dirs = ["cli", "core", "services", "adapters", "utils"];
  for (const d of dirs) {
    fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, d, "__init__.py"), "", "utf8");
  }

  fs.writeFileSync(
    path.join(dir, "utils", "leaf.py"),
    [
      "def emit_value(x):",
      "    return str(x)",
      "",
    ].join("\n"),
    "utf8"
  );

  for (let i = 0; i < 6; i += 1) {
    fs.writeFileSync(
      path.join(dir, "utils", `helper_${i}.py`),
      [
        "from utils.leaf import emit_value",
        "",
        `def run_helper_${i}(v):`,
        "    return emit_value(v)",
        "",
      ].join("\n"),
      "utf8"
    );
  }

  for (let i = 0; i < 4; i += 1) {
    fs.writeFileSync(
      path.join(dir, "adapters", `adapter_${i}.py`),
      [
        `from utils.helper_${i} import run_helper_${i}`,
        `from utils.helper_${i + 1} import run_helper_${i + 1}`,
        "",
        `def adapt_${i}(v):`,
        `    a = run_helper_${i}(v)`,
        `    b = run_helper_${i + 1}(a)`,
        "    return b",
        "",
      ].join("\n"),
      "utf8"
    );
  }

  for (let i = 0; i < 4; i += 1) {
    fs.writeFileSync(
      path.join(dir, "services", `svc_${i}.py`),
      [
        `from adapters.adapter_${i} import adapt_${i}`,
        "",
        `def serve_${i}(item):`,
        `    return adapt_${i}(item)`,
        "",
      ].join("\n"),
      "utf8"
    );
  }

  fs.writeFileSync(
    path.join(dir, "core", "engine.py"),
    [
      "from services.svc_0 import serve_0",
      "from services.svc_1 import serve_1",
      "from services.svc_2 import serve_2",
      "from services.svc_3 import serve_3",
      "",
      "def ping_b(n):",
      "    return 0 if n <= 0 else ping_a(n - 1)",
      "",
      "def ping_a(n):",
      "    return ping_b(n)",
      "",
      "def route_job(kind, hook, table):",
      "    if kind == 'zero':",
      "        res = serve_0(1)",
      "    elif kind == 'one':",
      "        res = serve_1(2)",
      "    else:",
      "        res = ping_a(1)",
      "    hook.send(res)",
      "    table[kind](res)",
      "    return res",
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "core", "orphan.py"),
    [
      "def unused_worker(x):",
      "    return x + 1",
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "cli", "runner.py"),
    [
      "from core.engine import route_job",
      "",
      "def start_cli(kind):",
      "    return route_job(kind, None, {})",
      "",
    ].join("\n"),
    "utf8"
  );

  fs.writeFileSync(
    path.join(dir, "main.py"),
    [
      "from cli.runner import start_cli",
      "from services.svc_2 import serve_2",
      "",
      "def boot(mode):",
      "    out = start_cli(mode)",
      "    return serve_2(out)",
      "",
      "if __name__ == '__main__':",
      "    boot('zero')",
      "",
    ].join("\n"),
    "utf8"
  );
}

function createNoMainLibraryProject(dir) {
  fs.mkdirSync(path.join(dir, "alpha"), { recursive: true });
  fs.mkdirSync(path.join(dir, "beta"), { recursive: true });
  fs.writeFileSync(path.join(dir, "alpha", "mod_a.py"), "def fn_a(x):\n    return x\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "beta", "mod_b.py"),
    "from alpha.mod_a import fn_a\n\ndef fn_b(y):\n    return fn_a(y)\n",
    "utf8"
  );
}

function buildDiamondDagGraph(levels = 14) {
  const files = [];
  const definitions = [];
  for (let i = 0; i <= levels; i += 1) {
    const fid = `dag/layer_${String(i).padStart(2, "0")}.py`;
    const defId = `fn:${fid}:step_${i}`;
    files.push({
      id: fid,
      name: `layer_${String(i).padStart(2, "0")}.py`,
      path: fid,
      metrics: { lines: 10, callables: 1 },
      internal: { inputs: [], components: [], outputs: [], edges: [] },
      callables: [],
      diagnostics: [],
    });
    const nextDefId = i < levels ? `fn:dag/layer_${String(i + 1).padStart(2, "0")}.py:step_${i + 1}` : null;
    definitions.push({
      id: defId,
      file: fid,
      kind: i === 0 ? "entrypoint" : "function",
      name: `step_${i}`,
      qualname: `step_${i}`,
      line: 1,
      endLine: 5,
      steps: nextDefId
        ? [
            { kind: "call", status: "resolved", targetDefId: nextDefId, label: `step_${i + 1}`, line: 2 },
            { kind: "call", status: "resolved", targetDefId: nextDefId, label: `step_${i + 1}`, line: 3 },
          ]
        : [],
    });
  }
  return {
    workspaceRoot: "/tmp/diamond-dag",
    files,
    workspaceEdges: [],
    diagnostics: [],
    hierarchy: {
      definitions,
      entrySeeds: [{ defId: "fn:dag/layer_00.py:step_0", file: "dag/layer_00.py", entryKind: "main_guard", label: "dag/layer_00.py :: step_0", line: 1 }],
    },
    summary: { fileCount: files.length, workspaceEdgeCount: 0 },
  };
}

function hueAngularDiff(h1, h2) {
  const d = Math.abs(h1 - h2) % 360;
  return d > 180 ? 360 - d : d;
}

function rgbCssToHex(rgbStr) {
  const m = String(rgbStr || "").match(/rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/i);
  if (!m) return null;
  return "#" + [m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, "0")).join("");
}

test("v0.8.1 color engine: full 360 OKLCH bisection on actual assigned first 8, 20k in-memory uniqueness/timing, diagnostic distance, and reorder stability", () => {
  // Base-2 radical inverse sequence: 0, 180, 90, 270, 45, 225, 135, 315
  const degs = Array.from({ length: 8 }, (_, i) => pres.radicalInverse2(i) * 360);
  assert.deepEqual(degs, [0, 180, 90, 270, 45, 225, 135, 315]);

  // Verify actual FIRST 8 ASSIGNED colors on a graph follow exact 0, 180, 90, 270 then 45, 225, 135, 315 wheel offsets
  const ids8 = ["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"];
  const edges8 = [{ source: "n0", target: "n7" }, { source: "n1", target: "n2" }];
  const assigned8 = pres.assignGraphSourceColors(ids8, edges8);
  const hues8 = ids8.map((id) => pres.srgbHexToOklab(assigned8.colorById.get(id)).H);
  const startHue = hues8[0];
  const expectedOffsets = [0, 180, 90, 270, 45, 225, 135, 315];
  for (let i = 0; i < 8; i += 1) {
    const expectedH = (startHue + expectedOffsets[i]) % 360;
    assert.ok(
      hueAngularDiff(hues8[i], expectedH) < 2.0,
      `Assigned color ${i} hue=${hues8[i].toFixed(2)}° expected ~${expectedH.toFixed(2)}° (offset ${expectedOffsets[i]}°)`
    );
  }

  for (const n of [24, 260, 1000]) {
    const ids = Array.from({ length: n }, (_, i) => `pkg_${i % 12}/file_${String(i).padStart(4, "0")}.py`);
    const edges = Array.from({ length: n * 3 }, (_, i) => ({
      source: ids[i % n],
      target: ids[(i * 7 + 3) % n],
    }));

    const t0 = performance.now();
    const res = pres.assignGraphSourceColors(ids, edges);
    const dt = performance.now() - t0;
    assert.ok(dt < 100, `Expected near-linear assignment for N=${n} in <100ms, got ${dt.toFixed(2)}ms`);

    // Verify first 8 assigned in larger graph also preserve exact 0,180,90,270,45,225,135,315 order
    const sortedIds = ids.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const h0 = pres.srgbHexToOklab(res.colorById.get(sortedIds[0])).H;
    for (let i = 0; i < 8; i += 1) {
      const hi = pres.srgbHexToOklab(res.colorById.get(sortedIds[i])).H;
      const exp = (h0 + expectedOffsets[i]) % 360;
      assert.ok(hueAngularDiff(hi, exp) < 2.0, `Graph N=${n} slot ${i} hue ${hi.toFixed(2)}° != ${exp.toFixed(2)}°`);
    }

    const hexSet = new Set();
    for (const id of ids) {
      const hex = res.colorById.get(id);
      assert.match(hex, /^#[0-9a-f]{6}$/);
      assert.notEqual(hex, "#ef4444");
      assert.notEqual(hex, "#f59e0b");
      hexSet.add(hex);
      assert.ok(okLabDist(hex, "#ef4444") >= 0.20, `Color ${hex} too close to diagnostic red`);
      assert.ok(okLabDist(hex, "#f59e0b") >= 0.13, `Color ${hex} too close to diagnostic amber`);
    }
    assert.equal(hexSet.size, n, `Expected ${n}/${n} unique sRGB colors without collisions`);

    // Order-invariance under shuffled files and shuffled edges
    const reversedIds = ids.slice().reverse();
    const reversedEdges = edges.slice().reverse();
    const resReordered = pres.assignGraphSourceColors(reversedIds, reversedEdges);
    for (const id of ids) {
      assert.equal(resReordered.colorById.get(id), res.colorById.get(id), `Color for ${id} must be invariant to input reorder`);
    }
  }

  // 20,000 in-memory source IDs: unique sRGB colors, diagnostic distance, and fast near-linear timing
  const ids20k = Array.from({ length: 20000 }, (_, i) => `p_${i % 50}/m_${String(i).padStart(5, "0")}.py`);
  const edges20k = Array.from({ length: 40000 }, (_, i) => ({
    source: ids20k[i % 20000],
    target: ids20k[(i * 13 + 7) % 20000],
  }));
  const t20k = performance.now();
  const res20k = pres.assignGraphSourceColors(ids20k, edges20k);
  const dt20k = performance.now() - t20k;
  assert.ok(dt20k < 1000, `Expected 20k in-memory color assignment in <1000ms, got ${dt20k.toFixed(2)}ms`);

  const hex20k = new Set();
  for (const id of ids20k) {
    const hex = res20k.colorById.get(id);
    assert.match(hex, /^#[0-9a-f]{6}$/);
    hex20k.add(hex);
    assert.ok(okLabDist(hex, "#ef4444") >= 0.19, `20k color ${hex} too close to diagnostic red`);
    assert.ok(okLabDist(hex, "#f59e0b") >= 0.12, `20k color ${hex} too close to diagnostic amber`);
  }
  assert.equal(hex20k.size, 20000, "All 20,000 in-memory source IDs must receive unique sRGB colors");
});

test(
  "v0.8.1 real headless Edge: 24-file & 250-file Simple colors (line/pulse/arrow/dot/bar, hover/zoom, both scales, Detailed), Walkthrough tab hiding, and Hierarchy Explode/Collapse sequences",
  { skip: !fs.existsSync(EDGE_PATH) ? "Microsoft Edge not installed" : false },
  async () => {
    const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v081-proj-"));
    const tmpNoMain = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v081-nomain-"));
    const tmpEdgeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v081-edge-"));
    const userDataDir = path.join(tmpEdgeDir, "profile");
    fs.mkdirSync(userDataDir, { recursive: true });

    try {
      createSynthetic24FileProject(tmpProject);
      createNoMainLibraryProject(tmpNoMain);

      const graph24 = await analyzeWorkspace(tmpProject, { extensionRoot: EXTENSION_ROOT, mode: "full" });
      assert.ok(graph24.files.length >= 24, `Expected >=24 files, got ${graph24.files.length}`);

      const graphNoMain = await analyzeWorkspace(tmpNoMain, { extensionRoot: EXTENSION_ROOT, mode: "full" });

      // Shuffled copy of graph24 to test reorder invariance in live webview
      const graph24Shuffled = JSON.parse(JSON.stringify(graph24));
      graph24Shuffled.files.reverse();
      graph24Shuffled.workspaceEdges.reverse();

      // Synthetic 250-file graph to verify hundreds of unique colors & lazy marker DOM cap
      const files250 = [];
      const edges250 = [];
      for (let i = 0; i < 250; i += 1) {
        const fid = `pkg_${String(i % 10).padStart(2, "0")}/mod_${String(i).padStart(3, "0")}.py`;
        files250.push({
          id: fid,
          name: `mod_${String(i).padStart(3, "0")}.py`,
          path: fid,
          metrics: { lines: 12, callables: 1 },
          internal: { inputs: [], components: [], outputs: [], edges: [] },
          callables: [],
          diagnostics: [],
        });
      }
      for (let i = 0; i < 249; i += 1) {
        edges250.push({
          id: `e:${i}`,
          source: files250[i].id,
          target: files250[i + 1].id,
          kind: "call",
          status: "resolved",
          label: "step()",
        });
      }
      const graph250 = {
        workspaceRoot: "/tmp/synth-250",
        files: files250,
        workspaceEdges: edges250,
        diagnostics: [],
        hierarchy: { definitions: [], entrySeeds: [] },
        summary: { fileCount: 250, workspaceEdgeCount: 249 },
      };

      const dagGraph = buildDiamondDagGraph(14);

      const nonce = "v081edgenonce";
      const mediaUri = (name) => pathToFileURL(path.join(EXTENSION_ROOT, "media", name)).href;
      let html = buildWebviewHtml({
        cspSource: "file:",
        styleUri: mediaUri("circuit.css"),
        layoutUri: mediaUri("layout.js"),
        traceUri: mediaUri("dataflowTrace.js"),
        presentationUri: mediaUri("presentation.js"),
        scriptUri: mediaUri("circuit.js"),
        nonce,
      });

      const nav24 = new NavigationState(graph24);
      const nav24Main = new NavigationState(graph24);
      nav24Main.openFile("core/engine.py");

      const initPayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph: graph24,
        navigation: nav24.getSnapshot(),
        walkthrough: buildWalkthrough(graph24, { mode: "quick", level: "developer" }),
        fileWalkthrough: null,
      };
      const shuffledPayload = {
        ...initPayload,
        graph: graph24Shuffled,
      };
      const fileNavPayload = {
        type: "navigationUpdate",
        navigation: nav24Main.getSnapshot(),
        fileWalkthrough: null,
      };
      const wsNavPayload = {
        type: "navigationUpdate",
        navigation: nav24.getSnapshot(),
        fileWalkthrough: null,
      };
      const noMainPayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph: graphNoMain,
        navigation: new NavigationState(graphNoMain).getSnapshot(),
        walkthrough: buildWalkthrough(graphNoMain, { mode: "quick", level: "developer" }),
        fileWalkthrough: null,
      };
      const graph250Payload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph: graph250,
        navigation: new NavigationState(graph250).getSnapshot(),
        walkthrough: [],
        fileWalkthrough: null,
      };
      const dagPayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph: dagGraph,
        navigation: new NavigationState(dagGraph).getSnapshot(),
        walkthrough: [],
        fileWalkthrough: null,
      };

      const escJson = (obj) => JSON.stringify(obj).replace(/</g, "\\u003c");

      const preScript = `<script nonce="${nonce}">
        window.__posted = [];
        window.acquireVsCodeApi = function() {
          var st = null;
          return {
            postMessage: function(m) { window.__posted.push(m); },
            getState: function() { return st; },
            setState: function(n) { st = n; }
          };
        };
      </script>`;

      const postScript = `<script nonce="${nonce}">
        (function() {
          function clickEl(el) {
            if (!el) throw new Error("Missing element for click");
            if (typeof el.click === "function") el.click();
            else el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          }
          function verifyComputedSimple(svg) {
            var chips = Array.from(svg.querySelectorAll(".chip-group"));
            var chipMap = new Map();
            var chipColors = new Set();
            for (var i = 0; i < chips.length; i += 1) {
              var c = chips[i];
              var id = c.getAttribute("data-node-id");
              var bar = c.querySelector(".chip-accent-bar");
              var dot = c.querySelector(".chip-source-dot");
              var barFill = bar ? getComputedStyle(bar).fill : "";
              var dotFill = dot ? getComputedStyle(dot).fill : "";
              chipMap.set(id, { barFill: barFill, dotFill: dotFill, attr: c.getAttribute("data-source-color") });
              if (barFill) chipColors.add(barFill);
            }
            var wires = Array.from(svg.querySelectorAll(".wire-group"));
            var mismatches = [];
            var pulseCount = 0;
            var matchedChipCount = 0;
            for (var j = 0; j < wires.length; j += 1) {
              var w = wires[j];
              var src = w.getAttribute("data-source");
              var info = chipMap.get(src);
              var wp = w.querySelector(".wire-path");
              var pulse = w.querySelector(".wire-pulse");
              var mkId = (wp.getAttribute("marker-end") || "").replace(/^url\\(#|\\)$/g, "");
              var mkPath = mkId ? svg.querySelector("#" + mkId + " path") : null;
              var wpStroke = getComputedStyle(wp).stroke;
              var mkFill = mkPath ? getComputedStyle(mkPath).fill : "";
              var kind = w.getAttribute("data-wire-kind");
              var expected = info && info.barFill;
              if (mkFill !== wpStroke) {
                mismatches.push({ src: src, wpStroke: wpStroke, mkFill: mkFill });
              }
              if (info) {
                matchedChipCount += 1;
                if (wpStroke !== expected || wpStroke !== info.dotFill) {
                  mismatches.push({ src: src, wpStroke: wpStroke, info: info });
                }
              }
              if (pulse) {
                pulseCount += 1;
                var pStroke = getComputedStyle(pulse).stroke;
                if (pStroke !== wpStroke || (info && pStroke !== expected)) {
                  mismatches.push({ src: src, pulseMismatch: pStroke, wpStroke: wpStroke, bar: info && info.barFill });
                }
              }
            }
            return {
              chipCount: chips.length,
              uniqueChipColors: chipColors.size,
              wireCount: wires.length,
              pulseCount: pulseCount,
              matchedChipCount: matchedChipCount,
              mismatches: mismatches,
              chipMap: chipMap,
            };
          }

          var report = { ok: false, errors: [] };
          try {
            // 1. Load 24-file project, enable Flow motion, inspect all computed Simple SVG colors
            window.dispatchEvent(new MessageEvent("message", { data: ${escJson(initPayload)} }));
            clickEl(document.getElementById("btn-flow"));
            var svg = document.getElementById("circuit-svg");
            var wsRes = verifyComputedSimple(svg);

            // Hover & Zoom in Simple mode at file scale
            var firstChip = svg.querySelector(".chip-group[data-node-id='core/engine.py']");
            firstChip.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
            clickEl(document.getElementById("btn-zoom-in"));
            var wsHoverZoomRes = verifyComputedSimple(svg);
            firstChip.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));

            // Filter toggle preserves colors
            var filterCb = document.querySelector("[data-filter='external']");
            filterCb.checked = false;
            filterCb.dispatchEvent(new Event("change", { bubbles: true }));
            var wsFilteredRes = verifyComputedSimple(svg);
            filterCb.checked = true;
            filterCb.dispatchEvent(new Event("change", { bubbles: true }));

            // Reorder invariance: dispatch shuffled files & edges, verify every file keeps exact same RGB color
            window.dispatchEvent(new MessageEvent("message", { data: ${escJson(shuffledPayload)} }));
            var wsShuffledRes = verifyComputedSimple(svg);
            var reorderMatches = true;
            wsRes.chipMap.forEach(function(val, id) {
              var other = wsShuffledRes.chipMap.get(id);
              if (!other || other.barFill !== val.barFill) reorderMatches = false;
            });

            // Detailed mode preserves semantic legend & clears data-source-color
            clickEl(document.getElementById("btn-wire-mode"));
            var detailedLegendVisible = getComputedStyle(document.querySelector(".legend")).display !== "none";
            var detailedColoredWires = svg.querySelectorAll(".wire-group[data-source-color]").length;
            clickEl(document.getElementById("btn-wire-mode"));

            // Internal block scale Simple colors + hover + zoom
            window.dispatchEvent(new MessageEvent("message", { data: ${escJson(fileNavPayload)} }));
            var blkRes = verifyComputedSimple(svg);
            var dispatchChip = svg.querySelector(".chip-group[data-node-id='fn:core/engine.py:route_job']");
            if (dispatchChip) dispatchChip.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
            clickEl(document.getElementById("btn-zoom-in"));
            var blkHoverZoomRes = verifyComputedSimple(svg);
            if (dispatchChip) dispatchChip.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
            window.dispatchEvent(new MessageEvent("message", { data: ${escJson(wsNavPayload)} }));

            // 2. Walkthrough hiding while Hierarchy tab active, restored on Map + tab switch preserves Simple colors
            var btnWt = document.getElementById("btn-walkthrough");
            var wtCard = document.getElementById("walkthrough-card");
            var wtBtnVisibleOnMapBefore = getComputedStyle(btnWt).display !== "none";
            clickEl(btnWt);
            var wtCardVisibleOnMapBefore = getComputedStyle(wtCard).display !== "none";

            var tabHier = document.getElementById("tab-hierarchy");
            var tabMap = document.getElementById("tab-circuit-map");
            clickEl(tabHier);
            var wtBtnHiddenOnHier = getComputedStyle(btnWt).display === "none";
            var wtCardHiddenOnHier = getComputedStyle(wtCard).display === "none";

            clickEl(tabMap);
            var wtBtnRestoredOnMap = getComputedStyle(btnWt).display !== "none";
            var wtCardRestoredOnMap = getComputedStyle(wtCard).display !== "none";
            var wsAfterTabRes = verifyComputedSimple(svg);
            var tabSwitchColorsPreserved = true;
            wsRes.chipMap.forEach(function(val, id) {
              var other = wsAfterTabRes.chipMap.get(id);
              if (!other || other.barFill !== val.barFill) tabSwitchColorsPreserved = false;
            });
            clickEl(document.getElementById("btn-wt-close"));

            // 3. Hierarchy toolbar cleanup + Explode All / Collapse All state machine
            clickEl(tabHier);
            var noLibBtn = document.getElementById("btn-hier-library") === null;
            var noCounter = document.getElementById("hierarchy-status") === null;
            var toggleBtn = document.getElementById("btn-hier-collapse-all");
            var labelInitial = toggleBtn.textContent;
            var ariaInitial = toggleBtn.getAttribute("aria-pressed");

            // Manual open 1 -> Collapse All; close 1 -> Explode All
            var entryCard = document.querySelector("#hierarchy-tree [data-def-id='entry:main.py:__main__']");
            clickEl(entryCard.querySelector(".hier-toggle"));
            var labelAfterOpenOne = toggleBtn.textContent;
            var ariaAfterOpenOne = toggleBtn.getAttribute("aria-pressed");

            // Hidden descendant test: open boot child, then close entry parent -> must return to Explode All
            var bootCard = document.querySelector("#hierarchy-tree [data-def-id='fn:main.py:boot']");
            clickEl(bootCard.querySelector(".hier-toggle"));
            entryCard = document.querySelector("#hierarchy-tree [data-def-id='entry:main.py:__main__']");
            clickEl(entryCard.querySelector(".hier-toggle"));
            var labelAfterHiddenDescendantClose = toggleBtn.textContent;

            // Search & Back phantom state test
            var searchInput = document.getElementById("search-input");
            searchInput.value = "unused_worker";
            searchInput.dispatchEvent(new Event("input", { bubbles: true }));
            clickEl(document.querySelector("#search-results .search-item"));
            var labelAfterSearch = toggleBtn.textContent;
            clickEl(document.getElementById("btn-hier-back"));
            var labelAfterSearchBack = toggleBtn.textContent;

            // Explode All recursively opens branches, duplicates, stops cycles & unknowns
            clickEl(toggleBtn);
            var labelAfterExplode = toggleBtn.textContent;
            var explodedCards = Array.from(document.querySelectorAll("#hierarchy-tree .hier-card"));
            var explodedLeafDupes = explodedCards.filter(function(el) {
              return el.getAttribute("data-def-id") === "fn:utils/leaf.py:emit_value";
            }).length;
            var explodedCycle = explodedCards.some(function(el) {
              return el.textContent.indexOf("CYCLE") !== -1;
            });
            var explodedUnknown = explodedCards.some(function(el) {
              return el.textContent.indexOf("UNKNOWN") !== -1;
            });
            var explodedDynamic = explodedCards.some(function(el) {
              return el.textContent.indexOf("DYNAMIC") !== -1;
            });

            // Check overlap = 0 on exploded diagram
            var overlapCount = 0;
            var boxes = explodedCards.map(function(c) { return c.getBoundingClientRect(); });
            for (var a = 0; a < boxes.length; a += 1) {
              for (var b = a + 1; b < boxes.length; b += 1) {
                var r1 = boxes[a], r2 = boxes[b];
                if (r1.left < r2.right - 1 && r1.right > r2.left + 1 && r1.top < r2.bottom - 1 && r1.bottom > r2.top + 1) {
                  overlapCount += 1;
                }
              }
            }

            // Select a card & pan/zoom before Collapse All -> Collapse All must reset paths, selection/details, and viewport!
            var zoomInitialHier = document.getElementById("hier-zoom-readout").textContent;
            clickEl(explodedCards[0]);
            var detailOpenBeforeCollapse = getComputedStyle(document.getElementById("hierarchy-detail")).display !== "none";
            clickEl(document.getElementById("btn-hier-zoom-in"));
            clickEl(document.getElementById("btn-hier-zoom-in"));
            var zoomBeforeCollapse = document.getElementById("hier-zoom-readout").textContent;
            clickEl(toggleBtn);
            var labelAfterCollapse = toggleBtn.textContent;
            var detailClosedAfterCollapse = getComputedStyle(document.getElementById("hierarchy-detail")).display === "none";
            var selectedAfterCollapse = document.querySelectorAll("#hierarchy-tree .hier-card.selected").length;
            var zoomAfterCollapse = document.getElementById("hier-zoom-readout").textContent;
            var libRootCollapsedAfter = document.querySelector("#hierarchy-tree [data-path-key='__sec:library']").getAttribute("aria-expanded") === "false";

            // Rescan phantom state test: explode, then dispatch fresh graphData -> must reset to Explode All
            clickEl(toggleBtn);
            window.dispatchEvent(new MessageEvent("message", { data: ${escJson(initPayload)} }));
            var labelAfterRescan = toggleBtn.textContent;

            // 4. No-main pure library project: Explode All & Collapse All
            window.dispatchEvent(new MessageEvent("message", { data: ${escJson(noMainPayload)} }));
            var noMainInitialLabel = toggleBtn.textContent;
            var noMainRootCount = document.querySelectorAll("#hierarchy-tree .hier-card").length;
            clickEl(toggleBtn);
            var noMainExplodedLabel = toggleBtn.textContent;
            var noMainExplodedCount = document.querySelectorAll("#hierarchy-tree .hier-card").length;
            clickEl(toggleBtn);
            var noMainCollapsedLabel = toggleBtn.textContent;

            // 5. Diamond DAG with tight DOM/paging limits, then tight depth limit
            window.__CIRCUITLENS_TEST_OPTS__ = { hierMaxDepth: 4, hierDomCap: 12, hierPageSize: 2 };
            window.dispatchEvent(new MessageEvent("message", { data: ${escJson(dagPayload)} }));
            var tDag0 = performance.now();
            clickEl(toggleBtn);
            var dagMs = performance.now() - tDag0;
            var dagCardCount = document.querySelectorAll("#hierarchy-tree .hier-card, #hierarchy-tree .hier-more-card, #hierarchy-tree .hier-notice-card").length;
            var dagCapsText = document.getElementById("hierarchy-caps-banner").textContent;
            var dagCapsVisible = !document.getElementById("hierarchy-caps-banner").classList.contains("hidden");

            window.__CIRCUITLENS_TEST_OPTS__ = { hierMaxDepth: 2, hierDomCap: 100, hierPageSize: 50 };
            window.dispatchEvent(new MessageEvent("message", { data: ${escJson(dagPayload)} }));
            clickEl(toggleBtn);
            var depthCapsText = document.getElementById("hierarchy-caps-banner").textContent;
            var depthHasCapBadge = Array.from(document.querySelectorAll("#hierarchy-tree .hier-card")).some(function(c) {
              return c.textContent.indexOf("Depth limit (2) reached") !== -1;
            });

            // 6. 250-file graph in Circuit Map: lazy marker DOM bounded to visible wires, unique colors
            clickEl(tabMap);
            window.__CIRCUITLENS_TEST_OPTS__ = { virtualizeThreshold: 60, maxVisibleChips: 40, maxVisibleWires: 40 };
            window.dispatchEvent(new MessageEvent("message", { data: ${escJson(graph250Payload)} }));
            var map250Res = verifyComputedSimple(svg);
            var map250MarkersInDom = svg.querySelectorAll("#circuit-src-defs marker").length;

            var sortedWsIds = Array.from(wsRes.chipMap.keys()).sort(function(a, b) {
              return a < b ? -1 : a > b ? 1 : 0;
            });
            var first8ComputedRgb = sortedWsIds.slice(0, 8).map(function(id) {
              return wsRes.chipMap.get(id).barFill;
            });

            report.ws = {
              chipCount: wsRes.chipCount,
              uniqueChipColors: wsRes.uniqueChipColors,
              first8ComputedRgb: first8ComputedRgb,
              wireCount: wsRes.wireCount,
              pulseCount: wsRes.pulseCount,
              matchedChipCount: wsRes.matchedChipCount,
              mismatches: wsRes.mismatches,
              hoverZoomMismatches: wsHoverZoomRes.mismatches,
              filteredMismatches: wsFilteredRes.mismatches,
              reorderMatches: reorderMatches,
              tabSwitchColorsPreserved: tabSwitchColorsPreserved,
              detailedLegendVisible: detailedLegendVisible,
              detailedColoredWires: detailedColoredWires,
            };
            report.blk = {
              chipCount: blkRes.chipCount,
              uniqueChipColors: blkRes.uniqueChipColors,
              wireCount: blkRes.wireCount,
              pulseCount: blkRes.pulseCount,
              matchedChipCount: blkRes.matchedChipCount,
              mismatches: blkRes.mismatches,
              hoverZoomMismatches: blkHoverZoomRes.mismatches,
            };
            report.walkthroughVis = {
              wtBtnVisibleOnMapBefore: wtBtnVisibleOnMapBefore,
              wtCardVisibleOnMapBefore: wtCardVisibleOnMapBefore,
              wtBtnHiddenOnHier: wtBtnHiddenOnHier,
              wtCardHiddenOnHier: wtCardHiddenOnHier,
              wtBtnRestoredOnMap: wtBtnRestoredOnMap,
              wtCardRestoredOnMap: wtCardRestoredOnMap,
            };
            report.hier = {
              noLibBtn: noLibBtn,
              noCounter: noCounter,
              labelInitial: labelInitial,
              ariaInitial: ariaInitial,
              labelAfterOpenOne: labelAfterOpenOne,
              ariaAfterOpenOne: ariaAfterOpenOne,
              labelAfterHiddenDescendantClose: labelAfterHiddenDescendantClose,
              labelAfterSearch: labelAfterSearch,
              labelAfterSearchBack: labelAfterSearchBack,
              labelAfterExplode: labelAfterExplode,
              explodedCount: explodedCards.length,
              explodedLeafDupes: explodedLeafDupes,
              explodedCycle: explodedCycle,
              explodedUnknown: explodedUnknown,
              explodedDynamic: explodedDynamic,
              overlapCount: overlapCount,
              detailOpenBeforeCollapse: detailOpenBeforeCollapse,
              labelAfterCollapse: labelAfterCollapse,
              detailClosedAfterCollapse: detailClosedAfterCollapse,
              selectedAfterCollapse: selectedAfterCollapse,
              zoomResetOk: zoomAfterCollapse !== zoomBeforeCollapse && zoomAfterCollapse === zoomInitialHier,
              libRootCollapsedAfter: libRootCollapsedAfter,
              labelAfterRescan: labelAfterRescan,
              noMainInitialLabel: noMainInitialLabel,
              noMainRootCount: noMainRootCount,
              noMainExplodedLabel: noMainExplodedLabel,
              noMainExplodedCount: noMainExplodedCount,
              noMainCollapsedLabel: noMainCollapsedLabel,
              dagMs: dagMs,
              dagCardCount: dagCardCount,
              dagCapsVisible: dagCapsVisible,
              dagCapsText: dagCapsText,
              depthCapsText: depthCapsText,
              depthHasCapBadge: depthHasCapBadge,
            };
            report.map250 = {
              renderedChips: map250Res.chipCount,
              uniqueRenderedColors: map250Res.uniqueChipColors,
              renderedWires: map250Res.wireCount,
              matchedChipCount: map250Res.matchedChipCount,
              mismatches: map250Res.mismatches,
              markersInDom: map250MarkersInDom,
            };
            report.ok = true;
          } catch (e) {
            report.errors.push(String((e && e.stack) || e));
          }
          var out = document.createElement("pre");
          out.id = "v081-edge-report";
          out.textContent = JSON.stringify(report);
          document.body.appendChild(out);
        })();
      </script>`;

      html = html.replace(
        `<script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`,
        `${preScript}\n  <script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`
      );
      html = html.replace("</body>", `${postScript}\n</body>`);

      const htmlPath = path.join(tmpEdgeDir, "index.html");
      fs.writeFileSync(htmlPath, html, "utf8");

      const dom = execFileSync(
        EDGE_PATH,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-first-run",
          "--no-default-browser-check",
          `--user-data-dir=${userDataDir}`,
          "--virtual-time-budget=4000",
          "--dump-dom",
          pathToFileURL(htmlPath).href,
        ],
        { encoding: "utf8", timeout: 30000, maxBuffer: 12 * 1024 * 1024 }
      );

      const m = dom.match(/<pre id="v081-edge-report">([\s\S]*?)<\/pre>/);
      assert.ok(m, "Headless Edge must emit v081-edge-report");
      const report = JSON.parse(
        m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      );
      assert.equal(report.ok, true, `Edge v0.8.1 errors: ${JSON.stringify(report.errors)}`);

      // 1. Simple colors (workspace 24+ files & internal block scale, hover, zoom, filter, reorder, Detailed)
      assert.ok(report.ws.chipCount >= 24);
      assert.equal(report.ws.uniqueChipColors, report.ws.chipCount, "All 24+ workspace chips must compute unique RGB colors");
      assert.equal(report.ws.first8ComputedRgb.length, 8);
      const edgeFirst8Hues = report.ws.first8ComputedRgb.map((rgb) => {
        const hex = rgbCssToHex(rgb);
        assert.ok(hex, `Expected rgb() computed fill, got ${rgb}`);
        return pres.srgbHexToOklab(hex).H;
      });
      const expectedOffsetsEdge = [0, 180, 90, 270, 45, 225, 135, 315];
      for (let i = 0; i < 8; i += 1) {
        const expH = (edgeFirst8Hues[0] + expectedOffsetsEdge[i]) % 360;
        assert.ok(
          hueAngularDiff(edgeFirst8Hues[i], expH) < 2.0,
          `Edge rendered chip ${i} hue=${edgeFirst8Hues[i].toFixed(2)}° expected ~${expH.toFixed(2)}°`
        );
      }
      assert.ok(report.ws.wireCount >= 20);
      assert.ok(report.ws.pulseCount >= 20);
      assert.equal(report.ws.matchedChipCount, report.ws.wireCount);
      assert.deepEqual(report.ws.mismatches, []);
      assert.deepEqual(report.ws.hoverZoomMismatches, []);
      assert.deepEqual(report.ws.filteredMismatches, []);
      assert.equal(report.ws.reorderMatches, true);
      assert.equal(report.ws.tabSwitchColorsPreserved, true);
      assert.equal(report.ws.detailedLegendVisible, true);
      assert.equal(report.ws.detailedColoredWires, 0);

      assert.ok(report.blk.chipCount >= 6);
      assert.equal(report.blk.uniqueChipColors, report.blk.chipCount, "All internal blocks must compute unique RGB colors");
      assert.ok(report.blk.wireCount >= 4);
      assert.equal(report.blk.matchedChipCount, report.blk.wireCount);
      assert.deepEqual(report.blk.mismatches, []);
      assert.deepEqual(report.blk.hoverZoomMismatches, []);

      // 2. Walkthrough tab visibility
      assert.deepEqual(report.walkthroughVis, {
        wtBtnVisibleOnMapBefore: true,
        wtCardVisibleOnMapBefore: true,
        wtBtnHiddenOnHier: true,
        wtCardHiddenOnHier: true,
        wtBtnRestoredOnMap: true,
        wtCardRestoredOnMap: true,
      });

      // 3. Hierarchy toolbar + Explode/Collapse state machine + no-main + diamond limits
      assert.equal(report.hier.noLibBtn, true);
      assert.equal(report.hier.noCounter, true);
      assert.equal(report.hier.labelInitial, "Explode All");
      assert.equal(report.hier.ariaInitial, "false");
      assert.equal(report.hier.labelAfterOpenOne, "Collapse All");
      assert.equal(report.hier.ariaAfterOpenOne, "true");
      assert.equal(report.hier.labelAfterHiddenDescendantClose, "Explode All");
      assert.equal(report.hier.labelAfterSearch, "Collapse All");
      assert.equal(report.hier.labelAfterSearchBack, "Explode All");
      assert.equal(report.hier.labelAfterExplode, "Collapse All");
      assert.ok(report.hier.explodedLeafDupes >= 2, "Explode All must open branch paths & shared duplicates");
      assert.equal(report.hier.explodedCycle, true);
      assert.equal(report.hier.explodedUnknown, true);
      assert.equal(report.hier.explodedDynamic, true);
      assert.equal(report.hier.overlapCount, 0);
      assert.equal(report.hier.detailOpenBeforeCollapse, true);
      assert.equal(report.hier.labelAfterCollapse, "Explode All");
      assert.equal(report.hier.detailClosedAfterCollapse, true);
      assert.equal(report.hier.selectedAfterCollapse, 0);
      assert.equal(report.hier.zoomResetOk, true);
      assert.equal(report.hier.libRootCollapsedAfter, true);
      assert.equal(report.hier.labelAfterRescan, "Explode All");
      assert.equal(report.hier.noMainInitialLabel, "Explode All");
      assert.ok(report.hier.noMainRootCount >= 2);
      assert.equal(report.hier.noMainExplodedLabel, "Collapse All");
      assert.ok(report.hier.noMainExplodedCount > report.hier.noMainRootCount);
      assert.equal(report.hier.noMainCollapsedLabel, "Explode All");
      assert.ok(report.hier.dagMs < 100, `Expected non-exponential DAG explode in <100ms, got ${report.hier.dagMs}ms`);
      assert.ok(report.hier.dagCardCount <= 12, `Expected bounded DOM cards <= 12, got ${report.hier.dagCardCount}`);
      assert.equal(report.hier.dagCapsVisible, true);
      assert.ok(report.hier.dagCapsText.includes("Card limit reached"), report.hier.dagCapsText);
      assert.equal(report.hier.depthHasCapBadge, true);
      assert.ok(report.hier.depthCapsText.includes("Depth limit (2) reached"), report.hier.depthCapsText);

      // 4. 250-file graph lazy visible marker DOM
      assert.ok(report.map250.renderedChips <= 40);
      assert.equal(report.map250.uniqueRenderedColors, report.map250.renderedChips);
      assert.ok(report.map250.renderedWires <= 40);
      assert.ok(report.map250.matchedChipCount >= 1);
      assert.deepEqual(report.map250.mismatches, []);
      assert.ok(report.map250.markersInDom <= report.map250.renderedWires, `Expected lazy markers <= ${report.map250.renderedWires}, got ${report.map250.markersInDom}`);
    } finally {
      fs.rmSync(tmpProject, { recursive: true, force: true });
      fs.rmSync(tmpNoMain, { recursive: true, force: true });
      fs.rmSync(tmpEdgeDir, { recursive: true, force: true });
    }
  }
);
