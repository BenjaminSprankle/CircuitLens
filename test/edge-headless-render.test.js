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


const EXTENSION_ROOT = path.resolve(__dirname, "..");
const SAMPLE_PROJECT = path.join(EXTENSION_ROOT, "sample-project");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

test(
  "real Edge headless browser renders Circuit Map, Simple/Detailed wires, Hierarchy tree, and preserves zoom/selection on tab switch",
  { skip: !fs.existsSync(EDGE_PATH) ? "Microsoft Edge not installed" : false },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-edge-headless-"));
    const userDataDir = path.join(tmpDir, "profile");
    fs.mkdirSync(userDataDir, { recursive: true });

    try {
      const graph = await analyzeWorkspace(SAMPLE_PROJECT, { extensionRoot: EXTENSION_ROOT, mode: "full" });
      const nav = new NavigationState(graph);
      const fileNav = new NavigationState(graph);
      fileNav.openFile(graph.files[0].id);
      const longNameGraph = structuredClone(graph);
      longNameGraph.files[0].name = "nativeRelationshipView.js";
      longNameGraph.files[0].path = "nativeRelationshipView.js";
      const nonce = "edgetestnonce070";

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

      const payloadJson = JSON.stringify({
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph,
        navigation: nav.getSnapshot(),
      }).replace(/</g, "\\u003c");

      // Inject local acquireVsCodeApi stub BEFORE media scripts and a verification driver AFTER
      const preScript = `<script nonce="${nonce}">
        window.__edgePosted = [];
        window.acquireVsCodeApi = function() {
          var st = null;
          return {
            postMessage: function(m) { window.__edgePosted.push(m); },
            getState: function() { return st; },
            setState: function(n) { st = n; }
          };
        };
      </script>`;

      const postScript = `<script nonce="${nonce}">
        (function() {
          function clickEl(el) {
            if (!el) return;
            if (typeof el.click === "function") el.click();
            else el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          }
          var report = { ok: false, errors: [] };
          try {
            window.dispatchEvent(new MessageEvent("message", { data: ${payloadJson} }));
            var svg = document.getElementById("circuit-svg");
            var chips = svg.querySelectorAll(".chip-group");
            var wires = svg.querySelectorAll(".wire-group");
            var firstChipRect = chips[0] ? chips[0].getBoundingClientRect() : null;
            report.mapChipCount = chips.length;
            report.mapWireCount = wires.length;
            report.firstChipWidth = firstChipRect ? Math.round(firstChipRect.width) : 0;
            report.simpleSourceColors = Array.from(wires).filter(function(w) {
              return !!w.getAttribute("data-source-color") || ["call","data","dynamic_call"].includes(w.getAttribute("data-wire-kind"));
            }).length;

            // Enable Flow motion and verify computed colors of wire-path, wire-pulse, marker, and hidden legend in Simple
            clickEl(document.getElementById("btn-flow"));
            var legendSimpleDisplay = getComputedStyle(document.querySelector(".legend")).display;
            var firstWire = wires[0];
            var firstWirePath = firstWire.querySelector(".wire-path");
            var firstWirePulse = firstWire.querySelector(".wire-pulse");
            var srcChip = Array.from(chips).find(function(c) { return c.getAttribute("data-node-id") === firstWire.getAttribute("data-source"); });
            var srcBarColor = srcChip ? getComputedStyle(srcChip.querySelector(".chip-accent-bar")).fill : "";
            var kind = firstWire.getAttribute("data-wire-kind");
            var markerId = (firstWirePath.getAttribute("marker-end") || "").replace(/^url\\(#|\\)$/g, "");
            var markerPath = markerId ? svg.querySelector("#" + markerId + " path") : null;
            report.simpleComputed = {
              legendHidden: legendSimpleDisplay === "none",
              wireMatchesSrc: getComputedStyle(firstWirePath).stroke === srcBarColor,
              pulseMatchesSrc: firstWirePulse ? getComputedStyle(firstWirePulse).stroke === srcBarColor : false,
              pulseMoving: firstWirePulse ? getComputedStyle(firstWirePulse).animationName !== "none" : false,
              markerMatchesSrc: markerPath ? getComputedStyle(markerPath).fill === srcBarColor : false
            };

            // Select & zoom
            if (chips[0]) clickEl(chips[0]);
            clickEl(document.getElementById("btn-zoom-in"));
            report.zoomBefore = document.getElementById("zoom-readout").textContent;

            // Switch to Hierarchy & expand entry root
            clickEl(document.getElementById("tab-hierarchy"));
            var hierDetailHiddenInitially = document.getElementById("hierarchy-detail").classList.contains("closed");
            var hRowsInitial = document.querySelectorAll("#hierarchy-tree [role='treeitem']").length;
            var entryToggle = document.querySelector("#hierarchy-tree [data-def-id='entry:main.py:__main__'] .hier-toggle");
            clickEl(entryToggle);
            var hRowsExpanded = document.querySelectorAll("#hierarchy-tree [role='treeitem']").length;
            var hierEdges = document.querySelectorAll("#hierarchy-tree .hier-edge-group").length;
            var firstHierCard = document.querySelector("#hierarchy-tree .hier-card .chip-body");
            report.hierRowsInitial = hRowsInitial;
            report.hierRowsExpanded = hRowsExpanded;
            report.hierEdges = hierEdges;
            report.hierCardW = firstHierCard ? Number(firstHierCard.getAttribute("width")) : 0;
            report.hierCardH = firstHierCard ? Number(firstHierCard.getAttribute("height")) : 0;
            report.hierDetailHiddenInitially = hierDetailHiddenInitially;
            report.hierDetailOpenAfterClick = !document.getElementById("hierarchy-detail").classList.contains("closed");
            report.hierVisible = !document.getElementById("panel-hierarchy").classList.contains("hidden");
            clickEl(document.getElementById("btn-hier-fit"));
            var hierWorld = document.getElementById("hierarchy-world").getBoundingClientRect();
            var hierViewport = document.getElementById("hierarchy-tree-scroll").getBoundingClientRect();
            report.hierFits = hierWorld.left >= hierViewport.left - 2 && hierWorld.right <= hierViewport.right + 2 &&
              hierWorld.top >= hierViewport.top - 2 && hierWorld.bottom <= hierViewport.bottom + 2;

            // Switch back to Circuit Map and verify zoom/selection preserved
            clickEl(document.getElementById("tab-circuit-map"));
            report.zoomAfter = document.getElementById("zoom-readout").textContent;
            report.selectedAfter = svg.querySelectorAll(".chip-group.selected").length;

            // Toggle to Detailed wires and verify legend restored
            clickEl(document.getElementById("btn-wire-mode"));
            report.detailedWireSourceAttrs = Array.from(svg.querySelectorAll(".wire-group")).filter(function(w) { return !!w.getAttribute("data-source-color"); }).length;
            report.detailedLegendVisible = getComputedStyle(document.querySelector(".legend")).display !== "none";
            window.dispatchEvent(new MessageEvent("message", { data: {
              type: "graphData", graph: ${JSON.stringify(graph).replace(/</g, "\\u003c")},
              navigation: ${JSON.stringify(fileNav.getSnapshot()).replace(/</g, "\\u003c")},
              experienceLevel: "developer", wireMode: "simple"
            } }));
            report.railGaps = Array.from(document.querySelectorAll(".rail-label")).map(function(title) {
              var sub = title.nextElementSibling;
              return sub ? sub.getBoundingClientRect().left - title.getBoundingClientRect().right : -1;
            });
            window.dispatchEvent(new MessageEvent("message", { data: {
              type: "graphData", graph: ${JSON.stringify(longNameGraph).replace(/</g, "\\u003c")},
              navigation: ${JSON.stringify(nav.getSnapshot()).replace(/</g, "\\u003c")},
              experienceLevel: "developer", wireMode: "simple"
            } }));
            var longChip = Array.from(document.querySelectorAll(".chip-group[data-node-id]")).find(function(chip) {
              return chip.getAttribute("data-node-id") === ${JSON.stringify(graph.files[0].id)};
            });
            report.longName = longChip && longChip.querySelector(".chip-title").textContent;
            report.fullName = longChip && longChip.querySelector("title").textContent;
            report.ok = true;
          } catch (e) {
            report.errors.push(String(e && e.stack || e));
          }
          var out = document.createElement("pre");
          out.id = "edge-headless-report";
          out.textContent = JSON.stringify(report);
          document.body.appendChild(out);
        })();
      </script>`;

      html = html.replace(
        `<script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`,
        `${preScript}\n  <script nonce="${nonce}" src="${mediaUri("layout.js")}"></script>`
      );
      html = html.replace("</body>", `${postScript}\n</body>`);

      const htmlPath = path.join(tmpDir, "index.html");
      fs.writeFileSync(htmlPath, html, "utf8");

      const dom = execFileSync(
        EDGE_PATH,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-first-run",
          "--no-default-browser-check",
          `--user-data-dir=${userDataDir}`,
          "--virtual-time-budget=2000",
          "--dump-dom",
          pathToFileURL(htmlPath).href,
        ],
        { encoding: "utf8", timeout: 20000, maxBuffer: 8 * 1024 * 1024 }
      );

      const m = dom.match(/<pre id="edge-headless-report">([\s\S]*?)<\/pre>/);
      assert.ok(m, "Headless Edge must execute webview scripts and emit report");
      const report = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
      assert.equal(report.ok, true, `Edge render errors: ${JSON.stringify(report.errors)}`);
      assert.equal(report.mapChipCount, 7);
      assert.ok(report.mapWireCount >= 6);
      assert.ok(report.firstChipWidth > 50, `Expected real rendered SVG chip width > 50, got ${report.firstChipWidth}`);
      assert.equal(report.simpleSourceColors, report.mapWireCount);
      assert.equal(report.simpleComputed.legendHidden, true);
      assert.equal(report.simpleComputed.wireMatchesSrc, true);
      assert.equal(report.simpleComputed.pulseMatchesSrc, true);
      assert.equal(report.simpleComputed.pulseMoving, true);
      assert.equal(report.simpleComputed.markerMatchesSrc, true);
      assert.equal(report.hierVisible, true);
      assert.equal(report.hierDetailHiddenInitially, true);
      assert.equal(report.hierDetailOpenAfterClick, true);
      assert.equal(report.hierFits, true, "Hierarchy Fit must fit the complete expanded diagram");
      assert.ok(report.hierCardW >= 210 && report.hierCardW <= 240);
      assert.ok(report.hierCardH >= 85 && report.hierCardH <= 105);
      assert.ok(report.hierEdges >= 1);
      assert.ok(report.hierRowsExpanded > report.hierRowsInitial);
      assert.equal(report.zoomAfter, report.zoomBefore);
      assert.equal(report.selectedAfter, 1);
      assert.equal(report.detailedWireSourceAttrs, 0);
      assert.equal(report.detailedLegendVisible, true);
      assert.ok(report.railGaps.length >= 3 && report.railGaps.every(gap => gap > 0), "Rail headings must leave room for subtitles");
      assert.match(report.longName, /^native.*….*\.js$/);
      assert.match(report.fullName, /nativeRelationshipView\.js/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);
