const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { layoutWorkspace, layoutHierarchyTree, buildCircuitPath, routeEdges } = require("../media/layout.js");

test("fan-out and fan-in wires get distinct attachment points on both ends", () => {
  const files = ["start", "a", "b", "c", "sink"].map(id => ({ id }));
  const edges = ["a", "b", "c"].flatMap(id => [
    { source: "start", target: id }, { source: id, target: "sink" },
  ]);
  const { positions } = layoutWorkspace(files, edges);
  const ports = new Set();
  for (const [edge, path] of routeEdges(edges, positions)) {
    const points = parsePathPoints(path.d);
    ports.add(JSON.stringify(edge.source === "start" ? points[0] : points.at(-1)));
  }
  assert.equal(ports.size, 6);
});

function parsePathPoints(d) {
  const tokens = d.match(/[MLQ]|-?\d+(?:\.\d+)?/g) || [];
  const points = [];
  let i = 0;
  let curr = { x: 0, y: 0 };

  while (i < tokens.length) {
    const cmd = tokens[i++];
    if (cmd === "M" || cmd === "L") {
      const x = Number(tokens[i++]);
      const y = Number(tokens[i++]);
      assert.ok(Number.isFinite(x) && Number.isFinite(y), `Expected finite coords in path: ${d}`);
      if (cmd === "L") {
        // Sample along line segment
        for (let t = 0.1; t <= 0.9; t += 0.1) {
          points.push({
            x: curr.x + (x - curr.x) * t,
            y: curr.y + (y - curr.y) * t,
          });
        }
      }
      curr = { x, y };
      points.push(curr);
    } else if (cmd === "Q") {
      const cx = Number(tokens[i++]);
      const cy = Number(tokens[i++]);
      const x = Number(tokens[i++]);
      const y = Number(tokens[i++]);
      assert.ok(
        Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(x) && Number.isFinite(y),
        `Expected finite Q coords in path: ${d}`
      );
      for (let t = 0.2; t <= 0.8; t += 0.2) {
        const mt = 1 - t;
        points.push({
          x: mt * mt * curr.x + 2 * mt * t * cx + t * t * x,
          y: mt * mt * curr.y + 2 * mt * t * cy + t * t * y,
        });
      }
      curr = { x, y };
      points.push(curr);
    }
  }
  return points;
}

function pointInsideRectInterior(pt, rect, inset = 1) {
  return (
    pt.x > rect.x + inset &&
    pt.x < rect.x + rect.w - inset &&
    pt.y > rect.y + inset &&
    pt.y < rect.y + rect.h - inset
  );
}

function assertNoChipsOverlap(positions) {
  const rects = Array.from(positions.entries());
  for (let i = 0; i < rects.length; i += 1) {
    const [idA, a] = rects[i];
    for (let j = i + 1; j < rects.length; j += 1) {
      const [idB, b] = rects[j];
      const overlapX = a.x < b.x + b.w && a.x + a.w > b.x;
      const overlapY = a.y < b.y + b.h && a.y + a.h > b.y;
      assert.ok(!(overlapX && overlapY), `Chips ${idA} and ${idB} should not overlap`);
    }
  }
}

test("exports via CommonJS and attaches window.CircuitLayout in browser context", () => {
  assert.equal(typeof layoutWorkspace, "function");
  assert.equal(typeof buildCircuitPath, "function");

  const code = fs.readFileSync(path.resolve(__dirname, "..", "media", "layout.js"), "utf8");
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  assert.equal(typeof sandbox.window.CircuitLayout, "object");
  assert.equal(typeof sandbox.window.CircuitLayout.layoutWorkspace, "function");
  assert.equal(typeof sandbox.window.CircuitLayout.buildCircuitPath, "function");
});

test("handles empty workspace and enforces 244x94 chip geometry", () => {
  const empty = layoutWorkspace([], []);
  assert.equal(empty.positions.size, 0);
  assert.ok(empty.width > 0 && Number.isFinite(empty.width));
  assert.ok(empty.height > 0 && Number.isFinite(empty.height));

  const files = [{ id: "a.py" }, { id: "b.py" }];
  const edges = [{ source: "a.py", target: "b.py" }];
  const res = layoutWorkspace(files, edges);
  assert.equal(res.positions.size, 2);
  for (const pos of res.positions.values()) {
    assert.equal(pos.w, 244);
    assert.equal(pos.h, 94);
    assert.ok(pos.x >= 0 && pos.x + pos.w <= res.width);
    assert.ok(pos.y >= 0 && pos.y + pos.h <= res.height);
  }
});

test("lays out dependency columns deterministically left-to-right regardless of input order", () => {
  const files = [
    { id: "main.py" },
    { id: "ingest.py" },
    { id: "transform.py" },
    { id: "models.py" },
  ];
  const edges = [
    { source: "main.py", target: "ingest.py" },
    { source: "main.py", target: "transform.py" },
    { source: "ingest.py", target: "models.py" },
    { source: "transform.py", target: "models.py" },
  ];

  const layoutA = layoutWorkspace(files, edges);
  const layoutB = layoutWorkspace(files.slice().reverse(), edges.slice().reverse());

  assert.equal(layoutA.width, layoutB.width);
  assert.equal(layoutA.height, layoutB.height);
  for (const f of files) {
    assert.deepEqual(layoutA.positions.get(f.id), layoutB.positions.get(f.id));
  }

  assertNoChipsOverlap(layoutA.positions);
  const pMain = layoutA.positions.get("main.py");
  const pIngest = layoutA.positions.get("ingest.py");
  const pTransform = layoutA.positions.get("transform.py");
  const pModels = layoutA.positions.get("models.py");

  assert.ok(pMain.x + pMain.w < pIngest.x);
  assert.equal(pIngest.x, pTransform.x);
  assert.ok(pIngest.x + pIngest.w < pModels.x);
});

test("puts disconnected files in a compact grid below connected files", () => {
  const isolatesOnly = Array.from({ length: 12 }, (_, i) => ({ id: `script_${i}.py` }));
  const gridOnly = layoutWorkspace(isolatesOnly, []);
  assertNoChipsOverlap(gridOnly.positions);

  const uniqueXs = new Set(Array.from(gridOnly.positions.values()).map((p) => p.x));
  const uniqueYs = new Set(Array.from(gridOnly.positions.values()).map((p) => p.y));
  assert.ok(uniqueXs.size >= 3, "12 isolates should use multiple columns, not a single tall column");
  assert.ok(uniqueYs.size <= 4, "12 isolates should fit in at most 4 rows");

  const mixedFiles = [
    { id: "main.py" },
    { id: "worker.py" },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `util_${i}.py` })),
  ];
  const mixedEdges = [{ source: "main.py", target: "worker.py" }];
  const mixed = layoutWorkspace(mixedFiles, mixedEdges);
  assertNoChipsOverlap(mixed.positions);

  const connectedBottom = Math.max(
    mixed.positions.get("main.py").y + 94,
    mixed.positions.get("worker.py").y + 94
  );
  for (let i = 0; i < 6; i += 1) {
    const iso = mixed.positions.get(`util_${i}.py`);
    assert.ok(iso.y > connectedBottom, `Isolate util_${i}.py should be strictly below connected files`);
  }
});

test("handles cycles, self-loops, and unknown endpoints safely without column blowup", () => {
  const files = [
    { id: "entry.py" },
    { id: "a.py" },
    { id: "b.py" },
    { id: "c.py" },
    { id: "sink.py" },
    { id: "solo.py" },
  ];
  const edges = [
    { source: "entry.py", target: "a.py" },
    { source: "a.py", target: "b.py" },
    { source: "b.py", target: "c.py" },
    { source: "c.py", target: "a.py" },
    { source: "c.py", target: "sink.py" },
    { source: "solo.py", target: "solo.py" },
    { source: "missing.py", target: "a.py" },
  ];

  const res = layoutWorkspace(files, edges);
  assert.equal(res.positions.size, files.length);
  assertNoChipsOverlap(res.positions);

  // Entry should be leftmost, and cycle nodes should not explode past file count
  const uniqueCols = new Set(
    ["entry.py", "a.py", "b.py", "c.py", "sink.py"].map((id) => res.positions.get(id).x)
  );
  assert.ok(uniqueCols.size <= 5);
  assert.ok(res.positions.get("entry.py").x < res.positions.get("a.py").x);
  assert.ok(res.positions.get("solo.py").y > res.positions.get("sink.py").y);
});

test("builds clean rounded orthogonal paths with bounded parallel endpoints", () => {
  const src = { x: 48, y: 44, w: 244, h: 94 };
  const dst = { x: 428, y: 182, w: 244, h: 94 };

  const geom = buildCircuitPath(src, dst, "horizontal", 0, 1);
  assert.ok(geom.d.startsWith("M "));
  assert.ok(geom.d.includes(" Q "), "Orthogonal corners should be rounded with Q");
  assert.ok(Number.isFinite(geom.labelX) && Number.isFinite(geom.labelY));

  const total = 10;
  const startYs = [];
  const endYs = [];
  for (let i = 0; i < total; i += 1) {
    const p = buildCircuitPath(src, dst, "horizontal", i, total);
    const pts = parsePathPoints(p.d);
    const first = pts[0];
    const last = pts[pts.length - 1];
    assert.ok(first.y >= src.y + 8 && first.y <= src.y + src.h - 8, "Parallel start Y must stay bounded");
    assert.ok(last.y >= dst.y + 8 && last.y <= dst.y + dst.h - 8, "Parallel end Y must stay bounded");
    startYs.push(first.y);
    endYs.push(last.y);
  }
  assert.ok(new Set(startYs).size === total, "Parallel wires should have distinct start ports");
  assert.ok(new Set(endYs).size === total, "Parallel wires should have distinct end ports");

  // Vertical parallel endpoints bounded along width
  const vSrc = { x: 100, y: 50, w: 228, h: 74 };
  const vDst = { x: 360, y: 260, w: 264, h: 110 };
  for (let i = 0; i < 8; i += 1) {
    const vp = buildCircuitPath(vSrc, vDst, "vertical", i, 8);
    const pts = parsePathPoints(vp.d);
    const first = pts[0];
    const last = pts[pts.length - 1];
    assert.ok(first.x >= vSrc.x + 10 && first.x <= vSrc.x + vSrc.w - 10);
    assert.ok(last.x >= vDst.x + 10 && last.x <= vDst.x + vDst.w - 10);
  }
});

test("avoids intervening chips on long edges, same-column edges, and backward edges", () => {
  // Long edge col 0 -> col 2 with intervening chip in col 1
  const positions = new Map([
    ["c0", { x: 48, y: 44, w: 244, h: 94 }],
    ["c1_mid", { x: 428, y: 44, w: 244, h: 94 }],
    ["c2", { x: 808, y: 44, w: 244, h: 94 }],
    ["c0_row1", { x: 48, y: 182, w: 244, h: 94 }],
    ["c0_row2", { x: 48, y: 320, w: 244, h: 94 }],
  ]);

  const longGeom = buildCircuitPath(
    positions.get("c0"),
    positions.get("c2"),
    "horizontal",
    0,
    1,
    positions
  );
  const longPts = parsePathPoints(longGeom.d);
  for (const pt of longPts) {
    assert.ok(
      !pointInsideRectInterior(pt, positions.get("c1_mid")),
      `Long edge point (${pt.x}, ${pt.y}) should avoid intervening chip c1_mid`
    );
  }

  // Same-column edge c0 -> c0_row2 avoiding intervening c0_row1
  const sameColGeom = buildCircuitPath(
    positions.get("c0"),
    positions.get("c0_row2"),
    "horizontal",
    0,
    1,
    positions
  );
  const sameColPts = parsePathPoints(sameColGeom.d);
  for (const pt of sameColPts) {
    assert.ok(
      !pointInsideRectInterior(pt, positions.get("c0_row1")),
      `Same-column edge point (${pt.x}, ${pt.y}) should avoid c0_row1`
    );
  }

  // Backward edge c2 -> c0 avoiding intervening c1_mid and not overlapping straight forward line
  const backGeom = buildCircuitPath(
    positions.get("c2"),
    positions.get("c0"),
    "horizontal",
    0,
    1,
    positions
  );
  const backPts = parsePathPoints(backGeom.d);
  for (const pt of backPts) {
    assert.ok(
      !pointInsideRectInterior(pt, positions.get("c1_mid")),
      `Backward edge point (${pt.x}, ${pt.y}) should avoid c1_mid`
    );
  }
});

test("supports vertical internal view routing around middle-rail chips", () => {
  const internalPositions = new Map([
    ["in_0", { x: 200, y: 86, w: 228, h: 74 }],
    ["comp_0", { x: 64, y: 305, w: 264, h: 110 }],
    ["comp_1", { x: 384, y: 305, w: 264, h: 110 }],
    ["out_0", { x: 200, y: 520, w: 228, h: 72 }],
  ]);

  // Input -> Output skipping middle core components
  const skipGeom = buildCircuitPath(
    internalPositions.get("in_0"),
    internalPositions.get("out_0"),
    "vertical",
    0,
    1,
    internalPositions
  );
  assert.ok(skipGeom.d.includes(" Q "));
  const pts = parsePathPoints(skipGeom.d);
  for (const pt of pts) {
    assert.ok(
      !pointInsideRectInterior(pt, internalPositions.get("comp_0")),
      `Vertical path point (${pt.x}, ${pt.y}) should avoid comp_0`
    );
    assert.ok(
      !pointInsideRectInterior(pt, internalPositions.get("comp_1")),
      `Vertical path point (${pt.x}, ${pt.y}) should avoid comp_1`
    );
  }

  // Input -> Middle component direct vertical hop
  const directV = buildCircuitPath(
    internalPositions.get("in_0"),
    internalPositions.get("comp_1"),
    "vertical",
    0,
    1,
    internalPositions
  );
  const directPts = parsePathPoints(directV.d);
  assert.equal(directPts[0].y, 86 + 74);
  assert.equal(directPts[directPts.length - 1].y, 305);

  // Same-row horizontal internal view skipping middle chip
  const rowPositions = new Map([
    ["r0", { x: 64, y: 305, w: 264, h: 110 }],
    ["r1", { x: 384, y: 305, w: 264, h: 110 }],
    ["r2", { x: 704, y: 305, w: 264, h: 110 }],
  ]);
  const skipRow = buildCircuitPath(
    rowPositions.get("r0"),
    rowPositions.get("r2"),
    "horizontal",
    0,
    1,
    rowPositions
  );
  for (const pt of parsePathPoints(skipRow.d)) {
    assert.ok(!pointInsideRectInterior(pt, rowPositions.get("r1")));
  }
});

test("routes all edges cleanly around chips on a wrapped, cyclic workspace layout", () => {
  const files = [
    { id: "main.py" },
    ...Array.from({ length: 8 }, (_, i) => ({ id: `mod_${i}.py` })),
    { id: "core.py" },
    { id: "iso_a.py" },
    { id: "iso_b.py" },
  ];
  const edges = [
    ...Array.from({ length: 8 }, (_, i) => ({ source: "main.py", target: `mod_${i}.py` })),
    { source: "mod_0.py", target: "core.py" },
    { source: "mod_7.py", target: "core.py" },
    { source: "main.py", target: "core.py" },
    { source: "core.py", target: "main.py" },
  ];

  const { positions } = layoutWorkspace(files, edges);
  assertNoChipsOverlap(positions);

  for (const edge of edges) {
    const src = positions.get(edge.source);
    const dst = positions.get(edge.target);
    const geom = buildCircuitPath(src, dst, "horizontal", 0, 1, positions);
    const pts = parsePathPoints(geom.d);
    for (const [id, rect] of positions.entries()) {
      if (id === edge.source || id === edge.target) continue;
      for (const pt of pts) {
        assert.ok(
          !pointInsideRectInterior(pt, rect),
          `Edge ${edge.source}->${edge.target} hit chip ${id} at (${pt.x}, ${pt.y})`
        );
      }
    }
  }
});

test("layoutHierarchyTree places substantial top-down cards with zero overlaps and clean gutter arrows", () => {
  const sections = [
    {
      id: "entries",
      title: "Entry Paths (1)",
      roots: [
        {
          id: "entry:main",
          w: 228,
          h: 92,
          children: [
            {
              id: "fn:dispatch",
              w: 228,
              h: 92,
              children: [
                { id: "alt:a", w: 228, h: 92, children: [{ id: "leaf:1", w: 228, h: 92, children: [] }] },
                { id: "alt:b", w: 228, h: 92, children: [{ id: "leaf:2", w: 228, h: 92, children: [] }] },
              ],
            },
          ],
        },
      ],
    },
  ];

  const layout = layoutHierarchyTree(sections);
  assert.equal(layout.positions.size, 6);
  assert.equal(layout.edges.length, 5, "Exactly one arrow per direct parent->child");
  assertNoChipsOverlap(layout.positions);

  for (const edge of layout.edges) {
    const src = layout.positions.get(edge.sourceId);
    const dst = layout.positions.get(edge.targetId);
    assert.ok(dst.y > src.y + src.h, "Child row must be strictly below parent");
    const pts = parsePathPoints(edge.d);
    assert.deepEqual(pts[0], { x: src.x + src.w / 2, y: src.y + src.h }, "Arrow leaves the parent's bottom port");
    assert.deepEqual(pts.at(-1), { x: dst.x + dst.w / 2, y: dst.y }, "Arrow ends at the child's top port");
    for (let i = 1; i < pts.length; i += 1) assert.ok(pts[i].y >= pts[i - 1].y, "Arrow never turns upward");
    for (const [id, rect] of layout.positions.entries()) {
      if (id === edge.sourceId || id === edge.targetId) continue;
      for (const pt of parsePathPoints(edge.d)) {
        assert.ok(!pointInsideRectInterior(pt, rect), `Arrow ${edge.id} crossed unrelated card ${id}`);
      }
    }
  }
});

test("layoutHierarchyTree wraps many uneven roots without overlaps and keeps siblings on one row", () => {
  const node = (id, children = [], h = 92) => ({ id, w: 228, h, children });
  const roots = Array.from({ length: 14 }, (_, i) =>
    node(`r${i}`, Array.from({ length: i % 4 }, (_, j) => node(`r${i}.${j}`, j === 1 ? [node(`r${i}.${j}.x`)] : [], j ? 92 : 120))));
  const { positions, edges, sectionHeaders, bounds } = layoutHierarchyTree([
    { id: "a", title: "Entry Paths", roots },
    { id: "b", title: "Library", roots: [node("lib")] },
  ]);
  assertNoChipsOverlap(positions);
  assert.equal(edges.length, positions.size - 15);
  assert.ok(new Set(roots.map(r => positions.get(r.id).y)).size > 1, "Roots wrap onto more than one row");
  assert.ok(Math.max(...roots.map(r => positions.get(r.id).x)) < 3000, "The map does not grow into one endless row");
  for (const root of roots) {
    assert.ok(new Set(root.children.map(c => positions.get(c.id).y)).size <= 1);
  }
  const lib = positions.get("lib");
  for (const [id, r] of positions) {
    assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= bounds.width && r.y + r.h <= bounds.height, `${id} is inside the bounds`);
    if (id !== "lib") assert.ok(r.y + r.h < sectionHeaders[1].y && sectionHeaders[1].y < lib.y);
  }
});

const treeCard = (id, children = [], h = 92) => ({ id, w: 228, h, children });

function assertCleanTree({ positions, edges, bounds }) {
  assertNoChipsOverlap(positions);
  for (const [id, r] of positions) {
    assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= bounds.width && r.y + r.h <= bounds.height, `${id} is inside the bounds`);
  }
  for (const edge of edges) {
    const src = positions.get(edge.sourceId);
    const dst = positions.get(edge.targetId);
    const pts = parsePathPoints(edge.d);
    assert.deepEqual(pts[0], { x: src.x + src.w / 2, y: src.y + src.h }, "Arrow leaves the parent's bottom port");
    assert.deepEqual(pts.at(-1), { x: dst.x + dst.w / 2, y: dst.y }, "Arrow ends at the child's top port");
    for (let i = 1; i < pts.length; i += 1) assert.ok(pts[i].y >= pts[i - 1].y, `Arrow ${edge.id} never turns upward`);
    for (const [id, rect] of positions) {
      for (const pt of pts) assert.ok(!pointInsideRectInterior(pt, rect), `Arrow ${edge.id} crossed card ${id}`);
    }
  }
}

test("layoutHierarchyTree wraps a wide child group in source order beside a common rail", () => {
  const kids = Array.from({ length: 47 }, (_, i) => treeCard(`k${i}`));
  const maxRowW = 1216;
  const layout = layoutHierarchyTree([{ id: "a", roots: [treeCard("root", kids)] }], { maxRowW });
  assert.equal(layout.wrapped, true);
  assert.equal(layout.edges.length, kids.length, "Every child keeps its own arrow");
  assertCleanTree(layout);
  assert.ok(layout.bounds.width <= maxRowW + 72, "The tree stays inside the canvas width");

  const spots = kids.map((k) => layout.positions.get(k.id));
  for (let i = 1; i < spots.length; i += 1) {
    assert.ok(spots[i].y > spots[i - 1].y || (spots[i].y === spots[i - 1].y && spots[i].x > spots[i - 1].x), "Reading order is source order");
  }
  const rows = new Set(spots.map((p) => p.y)).size;
  assert.ok(rows > 1 && rows < kids.length / 2, "Rows use the available columns");
  const firstRowLeft = Math.min(...spots.map((p) => p.x));
  const railX = layout.edges.slice(-3).map((e) => Math.min(...parsePathPoints(e.d).map((p) => p.x)));
  assert.equal(new Set(railX).size, 1, "Later rows share one rail");
  assert.ok(railX[0] < firstRowLeft, "The rail runs left of the cards");
});

test("layoutHierarchyTree opens nested branches below their row and pushes later rows down", () => {
  for (const maxRowW of [228, 520, 760, 1216]) {
    const grand = (id, n) => Array.from({ length: n }, (_, i) => treeCard(`${id}.${i}`, i === 1 ? [treeCard(`${id}.${i}.x`), treeCard(`${id}.${i}.y`)] : [], i % 3 ? 92 : 48));
    const kids = Array.from({ length: 14 }, (_, i) => treeCard(`k${i}`, i === 1 ? grand("k1", 9) : i === 2 ? grand("k2", 5) : i === 6 ? grand("k6", 3) : []));
    const layout = layoutHierarchyTree([{ id: "a", title: "Entry", roots: [treeCard("root", kids), treeCard("next", [treeCard("n0")])] }], { maxRowW });
    assertCleanTree(layout);

    const below = (id) => Math.max(...[...layout.positions].filter(([key]) => key.startsWith(`${id}.`)).map(([, r]) => r.y + r.h));
    const spot = (i) => layout.positions.get(`k${i}`);
    const laterRow = kids.map((_, i) => spot(i)).filter((r) => r.y > spot(1).y);
    for (const r of laterRow) assert.ok(r.y >= below("k1"), `Rows after the open branch start below it at ${maxRowW}`);
  }
});

test("layoutHierarchyTree keeps a small tree compact on one row", () => {
  const roots = [treeCard("root", [treeCard("a"), treeCard("b"), treeCard("c")])];
  const plain = layoutHierarchyTree([{ id: "s", roots }]);
  const bounded = layoutHierarchyTree([{ id: "s", roots }], { maxRowW: 1216 });
  assert.equal(bounded.wrapped, false);
  assert.deepEqual([...bounded.positions], [...plain.positions]);
});

test("a grouped unknown label stays off resolved wires and shrinks to its count when crowded", () => {
  const { routeDanglingWires } = require("../media/layout");
  const positions = new Map([["a", { x: 400, y: 400, w: 244, h: 94 }]]);
  for (const x of [20, 400, 780]) for (const y of [262, 400, 538]) if (x !== 400 || y !== 400) positions.set(`n${x}-${y}`, { x, y, w: 244, h: 94 });
  const edges = [...positions.keys()].filter((id) => id !== "a" && !id.startsWith("n400")).flatMap((id) =>
    id.startsWith("n20") ? [{ source: id, target: "a" }] : [{ source: "a", target: id }]);
  const wirePaths = [...routeEdges(edges, positions).values()].map((g) => g.d);
  const spec = { id: "u", anchorId: "a", wireKind: "unknown_call", label: "16 unknown", count: 16 };
  const wireHits = ({ badgeBox: b }) => wirePaths.flatMap(parsePathPoints)
    .filter((p) => p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h).length;

  const [crowded] = routeDanglingWires([spec], positions, null, false, wirePaths).wires;
  assert.equal(wireHits(crowded), 0, "The label covers no wire or arrowhead");
  for (const r of positions.values()) {
    const b = crowded.badgeBox;
    assert.ok(b.x >= r.x + r.w || b.x + b.w <= r.x || b.y >= r.y + r.h || b.y + b.h <= r.y, "The label covers no card");
  }
  const [open] = routeDanglingWires([spec], new Map([["a", positions.get("a")]]), null, false, []).wires;
  assert.equal(open.compact, false, "A label with room keeps its words");
  assert.ok(crowded.badgeW <= open.badgeW);
});

test("unknown badges avoid adjacent cards in a crowded file view", () => {
  const { routeDanglingWires } = require("../media/layout");
  const positions = new Map([
    ["a", { x: 300, y: 300, w: 244, h: 84 }],
    ...[[30, 190], [300, 190], [570, 190], [30, 300], [570, 300], [30, 410], [300, 410]]
      .map(([x, y], i) => ["b" + i, { x, y, w: 244, h: 84 }]),
  ]);
  const specs = ["longUnknownCall", "otherCall"].map(label => ({ anchorId: "a", wireKind: "unknown_call", label }));
  const { wires } = routeDanglingWires(specs, positions, null, true);
  assert.equal(wires.length, specs.length);
  for (const { badgeBox: a } of wires) for (const b of positions.values()) {
    assert.ok(a.x >= b.x + b.w || a.x + a.w <= b.x || a.y >= b.y + b.h || a.y + a.h <= b.y,
      "Unknown badge must not cover a card");
  }
});

const callMarker = (anchorId, count, n = 0) => ({
  id: `${anchorId}?${n}`, anchorId, count, wireKind: "unknown_call",
  labels: count > 1 ? [`${count} unknown calls`, `${count} calls`, String(count)] : ["buildSeriesF…", "buildS…", ""],
});
const problemMarker = (anchorId, n = 0) => ({ id: `${anchorId}!${n}`, anchorId, count: 1, labels: ["! undefinedNam…", "! undefi…"] });

const boxesOverlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/** Every marker is drawn. None covers a card or another marker, and no line runs through another marker or label. */
function assertMarkersApart({ wires, bounds }, specs, positions) {
  assert.deepEqual(wires.map((w) => w.spec.id).sort(), specs.map((s) => s.id).sort(), "No marker is lost");
  for (const m of wires) {
    const boxes = [m.tipBox, m.badgeBox];
    for (const [id, card] of positions) {
      assert.ok(!boxes.some((box) => boxesOverlap(box, card)), `${m.spec.id} covers card ${id}`);
      assert.ok(id === m.spec.anchorId || !m.stub.some((line) => boxesOverlap(line, card)), `The line of ${m.spec.id} crosses card ${id}`);
    }
    for (const other of wires) {
      const taken = other === m ? [] : [other.tipBox, other.badgeBox, ...other.stub];
      assert.ok(!boxes.some((box) => taken.some((b) => boxesOverlap(box, b))), `${m.spec.id} collides with ${other.spec.id}`);
    }
    for (const box of boxes) {
      assert.ok(box.x >= bounds.minX && box.y >= bounds.minY && box.x + box.w <= bounds.minX + bounds.width && box.y + box.h <= bounds.minY + bounds.height, `${m.spec.id} is inside the bounds`);
    }
    assert.ok(m.spec.labels.includes(m.label) && m.compact === (m.label !== m.spec.labels[0]));
    if (m.spec.count > 1) assert.match(m.label, new RegExp(`^${m.spec.count}\\b`), "A short label still counts every call");
  }
}

test("markers on linked files in one column keep clear of cards, wires and each other", () => {
  const { routeDanglingWires } = require("../media/layout");
  const column = ["f0", "f1", "f2", "f3", "f4"];
  const edges = column.flatMap((id) => [{ source: "start", target: id }, { source: id, target: "end" }]);
  const { positions } = layoutWorkspace(["start", ...column, "end"].map((id) => ({ id })), edges);
  assert.equal(new Set(column.map((id) => positions.get(id).x)).size, 1, "The files share a column");
  const wirePaths = [...routeEdges(edges, positions).values()].map((g) => g.d);
  const groups = [callMarker("f0", 17), callMarker("f1", 5), callMarker("f3", 8), callMarker("f4", 12)];
  const specs = [...groups, ...[0, 1, 2].map((n) => callMarker("f2", 1, n))];

  const result = routeDanglingWires(specs, positions, null, false, wirePaths);
  assertMarkersApart(result, specs, positions);
  for (const m of result.wires.filter((w) => groups.includes(w.spec))) {
    assert.equal(m.label, m.spec.labels[0], "A label with room keeps its words");
    const crossed = wirePaths.flatMap(parsePathPoints).filter((p) => pointInsideRectInterior(p, m.badgeBox, 0));
    assert.deepEqual(crossed, [], `No wire runs through "${m.label}"`);
  }

  // The drawing order does not move a marker, so selecting a card cannot either.
  const look = ({ wires }) => wires.map(({ spec, label, d }) => `${spec.id} ${label} ${d}`);
  const reordered = [...specs.slice(4), ...groups.slice().reverse()];
  assert.deepEqual(look(routeDanglingWires(reordered, positions, null, false, wirePaths)), look(result));
});

test("crowded cards shorten their labels before two markers touch", () => {
  const { routeDanglingWires } = require("../media/layout");
  const ids = Array.from({ length: 25 }, (_, i) => `n${String(i).padStart(2, "0")}`);
  const singles = (id) => [0, 1, 2].map((n) => callMarker(id, 1, n));

  // Files without links sit closest together. Up to three calls get a marker each, more share one.
  const { positions } = layoutWorkspace(ids.map((id) => ({ id })), []);
  for (const every of [1, 2, 3]) {
    const specs = ids.flatMap((id, i) => (i % every === 0 ? singles(id) : [callMarker(id, 4 + i)]));
    const result = routeDanglingWires(specs, positions);
    assertMarkersApart(result, specs, positions);
    if (every === 1) assert.ok(result.wires.some((w) => w.compact) && result.wires.some((w) => !w.compact));
  }

  // Files with problems get more space, and carry both kinds of markers.
  const wide = layoutWorkspace(ids.map((id) => ({ id })), [], { diagnosticIds: new Set(ids) }).positions;
  const both = ids.flatMap((id, i) => [...singles(id), ...Array.from({ length: 1 + (i % 3) }, (_, n) => problemMarker(id, n))]);
  assertMarkersApart(routeDanglingWires(both, wide), both, wide);

  // Blocks inside a file: three in a row, 44 apart and 64 below each other.
  const blocks = new Map(ids.slice(0, 12).map((id, i) => [id, { x: 56 + (i % 3) * 288, y: 260 + Math.floor(i / 3) * 148, w: 244, h: 84 }]));
  const inside = [...blocks.keys()].flatMap((id, i) => [...(i % 2 ? [callMarker(id, 17)] : singles(id)), problemMarker(id)]);
  assertMarkersApart(routeDanglingWires(inside, blocks, null, true), inside, blocks);
});

test("routing hundreds of markers stays quick", () => {
  const { routeDanglingWires } = require("../media/layout");
  const ids = Array.from({ length: 240 }, (_, i) => `m${i}`);
  const edges = ids.slice(1).flatMap((id, i) => [{ source: ids[i >> 1], target: id }, { source: ids[i >> 2], target: id }]);
  const { positions } = layoutWorkspace(ids.map((id) => ({ id })), edges);
  const wirePaths = [...routeEdges(edges, positions).values()].map((g) => g.d);
  const specs = ids.flatMap((id, i) => (i % 3 ? [callMarker(id, 4 + i)] : [0, 1, 2].map((n) => callMarker(id, 1, n))));
  const start = performance.now();
  const { wires } = routeDanglingWires(specs, positions, null, false, wirePaths);
  const ms = performance.now() - start;
  assert.equal(wires.length, specs.length);
  assert.ok(ms < 1000, `Took ${Math.round(ms)} ms`);
});
