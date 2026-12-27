(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (typeof window !== "undefined") {
    window.CircuitLayout = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  const CHIP_W = 244;
  const CHIP_H = 94;
  const GAP_X = 136;
  const GAP_Y = 44;
  const SUBCOL_GAP_X = 96;
  const PAD_X = 48;
  const PAD_Y = 44;
  const MAX_ROWS_PER_COL = 6;
  const ISOLATE_GAP_X = 32;
  const ISOLATE_GAP_Y = 28;
  const SECTION_GAP_Y = 64;
  const CORNER_RADIUS = 10;

  function compareIds(a, b) {
    const sa = String(a);
    const sb = String(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  class BinaryHeap {
    constructor(cmp) {
      this.items = [];
      this.cmp = cmp;
    }
    get size() {
      return this.items.length;
    }
    push(val) {
      const a = this.items;
      const cmp = this.cmp;
      a.push(val);
      let i = a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (cmp(a[p], a[i]) <= 0) break;
        const tmp = a[p];
        a[p] = a[i];
        a[i] = tmp;
        i = p;
      }
    }
    pop() {
      const a = this.items;
      if (a.length === 0) return null;
      const cmp = this.cmp;
      const top = a[0];
      const last = a.pop();
      if (a.length > 0) {
        a[0] = last;
        let i = 0;
        const n = a.length;
        while (true) {
          let best = i;
          const l = 2 * i + 1;
          const r = 2 * i + 2;
          if (l < n && cmp(a[l], a[best]) < 0) best = l;
          if (r < n && cmp(a[r], a[best]) < 0) best = r;
          if (best === i) break;
          const tmp = a[i];
          a[i] = a[best];
          a[best] = tmp;
          i = best;
        }
      }
      return top;
    }
  }

  class MinIdHeap extends BinaryHeap {
    constructor() {
      super(compareIds);
    }
  }

  function clamp(value, min, max) {
    if (min > max) return (min + max) / 2;
    return Math.min(max, Math.max(min, value));
  }

  function roundCoord(value) {
    return Math.round(value * 10) / 10;
  }

  function rectsEqual(a, b) {
    return (
      Math.abs(a.x - b.x) < 0.5 &&
      Math.abs(a.y - b.y) < 0.5 &&
      Math.abs(a.w - b.w) < 0.5 &&
      Math.abs(a.h - b.h) < 0.5
    );
  }

  /**
   * Lay out workspace Python file nodes into compact, deterministic, cycle-safe
   * dependency columns with disconnected files arranged in a grid below.
   */
  function layoutWorkspace(files, edges, options = {}) {
    const fileList = Array.isArray(files)
      ? files.filter((f) => f && f.id !== undefined && f.id !== null)
      : [];
    const edgeList = Array.isArray(edges) ? edges : [];
    const diagSet = options && options.diagnosticIds
      ? (options.diagnosticIds instanceof Set ? options.diagnosticIds : new Set(options.diagnosticIds))
      : null;

    if (fileList.length === 0) {
      return {
        positions: new Map(),
        width: PAD_X * 2 + CHIP_W,
        height: PAD_Y * 2 + CHIP_H,
      };
    }

    const sortedFiles = fileList.slice().sort((a, b) => compareIds(a.id, b.id));
    const fileById = new Map();
    const outgoing = new Map();
    const incoming = new Map();

    for (const file of sortedFiles) {
      fileById.set(file.id, file);
      outgoing.set(file.id, new Set());
      incoming.set(file.id, new Set());
    }

    for (const edge of edgeList) {
      if (!edge || edge.source === edge.target) continue;
      if (!fileById.has(edge.source) || !fileById.has(edge.target)) continue;
      outgoing.get(edge.source).add(edge.target);
      incoming.get(edge.target).add(edge.source);
    }

    const connected = [];
    const isolates = [];
    for (const file of sortedFiles) {
      if (outgoing.get(file.id).size > 0 || incoming.get(file.id).size > 0) {
        connected.push(file);
      } else {
        isolates.push(file);
      }
    }

    const positions = new Map();
    let connectedRightX = PAD_X;
    let connectedBottomY = PAD_Y;

    if (connected.length > 0) {
      const remaining = new Set(connected.map((f) => f.id));
      const inDeg = new Map();
      const outDeg = new Map();
      const placedPredCount = new Map();

      const zeroHeap = new MinIdHeap();
      const cycleHeap = new BinaryHeap((a, b) => {
        if (a.entered !== b.entered) return b.entered - a.entered;
        if (a.score !== b.score) return b.score - a.score;
        return compareIds(a.id, b.id);
      });
      for (const id of remaining) {
        const ind = incoming.get(id).size;
        const outd = outgoing.get(id).size;
        inDeg.set(id, ind);
        outDeg.set(id, outd);
        placedPredCount.set(id, 0);
        if (ind === 0) {
          zeroHeap.push(id);
        }
        cycleHeap.push({ id, entered: 0, score: outd - ind });
      }

      const topoOrder = [];
      while (remaining.size > 0) {
        let pickedId = null;
        while (zeroHeap.size > 0) {
          const cand = zeroHeap.pop();
          if (remaining.has(cand)) {
            pickedId = cand;
            break;
          }
        }

        if (pickedId === null) {
          // O(log V) amortized deterministic cycle breaking via lazy priority heap.
          while (cycleHeap.size > 0) {
            const top = cycleHeap.pop();
            if (!remaining.has(top.id)) continue;
            const curEntered = placedPredCount.get(top.id) > 0 ? 1 : 0;
            const curScore = outDeg.get(top.id) - inDeg.get(top.id);
            if (top.entered === curEntered && top.score === curScore) {
              pickedId = top.id;
              break;
            }
          }
        }

        topoOrder.push(pickedId);
        remaining.delete(pickedId);

        for (const nxt of outgoing.get(pickedId)) {
          if (remaining.has(nxt)) {
            const nextDeg = Math.max(0, inDeg.get(nxt) - 1);
            const nextPred = placedPredCount.get(nxt) + 1;
            inDeg.set(nxt, nextDeg);
            placedPredCount.set(nxt, nextPred);
            if (nextDeg === 0) {
              zeroHeap.push(nxt);
            } else {
              cycleHeap.push({ id: nxt, entered: 1, score: outDeg.get(nxt) - nextDeg });
            }
          }
        }
        for (const prev of incoming.get(pickedId)) {
          if (remaining.has(prev)) {
            const nextOut = Math.max(0, outDeg.get(prev) - 1);
            outDeg.set(prev, nextOut);
            cycleHeap.push({
              id: prev,
              entered: placedPredCount.get(prev) > 0 ? 1 : 0,
              score: nextOut - inDeg.get(prev),
            });
          }
        }
      }

      const topoIndex = new Map();
      topoOrder.forEach((id, idx) => topoIndex.set(id, idx));

      const forwardOut = new Map();
      const forwardIn = new Map();
      for (const id of topoOrder) {
        forwardOut.set(id, []);
        forwardIn.set(id, []);
      }
      for (const u of topoOrder) {
        const uIdx = topoIndex.get(u);
        for (const v of outgoing.get(u)) {
          if (topoIndex.get(v) > uIdx) {
            forwardOut.get(u).push(v);
            forwardIn.get(v).push(u);
          }
        }
      }

      const depth = new Map();
      for (const id of topoOrder) depth.set(id, 0);
      for (const u of topoOrder) {
        const nextDepth = depth.get(u) + 1;
        for (const v of forwardOut.get(u)) {
          if (nextDepth > depth.get(v)) {
            depth.set(v, nextDepth);
          }
        }
      }

      // Pull root-only helpers closer to their earliest dependent to keep edges compact.
      for (let i = topoOrder.length - 1; i >= 0; i -= 1) {
        const u = topoOrder[i];
        const children = forwardOut.get(u);
        if (forwardIn.get(u).length === 0 && children.length > 0) {
          let minChildDepth = Infinity;
          for (const v of children) {
            minChildDepth = Math.min(minChildDepth, depth.get(v));
          }
          if (Number.isFinite(minChildDepth) && minChildDepth - 1 > depth.get(u)) {
            depth.set(u, minChildDepth - 1);
          }
        }
      }

      let minDepth = Infinity;
      for (const d of depth.values()) {
        if (d < minDepth) minDepth = d;
      }
      if (Number.isFinite(minDepth) && minDepth !== 0) {
        for (const [id, d] of depth.entries()) {
          depth.set(id, d - minDepth);
        }
      }

      const depthColumns = new Map();
      for (const file of connected) {
        const col = depth.get(file.id) || 0;
        if (!depthColumns.has(col)) depthColumns.set(col, []);
        depthColumns.get(col).push(file);
      }

      const sortedDepthKeys = Array.from(depthColumns.keys()).sort((a, b) => a - b);
      for (const key of sortedDepthKeys) {
        depthColumns.get(key).sort((a, b) => compareIds(a.id, b.id));
      }

      // Barycenter sweeps to reduce edge crossings deterministically.
      const rowRank = new Map();
      const refreshColumnRanks = (colKey) => {
        const items = depthColumns.get(colKey);
        if (!items) return;
        for (let idx = 0; idx < items.length; idx += 1) {
          rowRank.set(items[idx].id, idx);
        }
      };
      for (const key of sortedDepthKeys) {
        refreshColumnRanks(key);
      }

      const sortColumnByNeighbors = (colKey, useIncoming) => {
        const items = depthColumns.get(colKey);
        if (!items || items.length <= 1) return;
        const scores = new Map();
        items.forEach((file) => {
          const neighbors = useIncoming ? incoming.get(file.id) : outgoing.get(file.id);
          let sum = 0;
          let count = 0;
          for (const nb of neighbors) {
            const nbDepth = depth.get(nb);
            if (useIncoming ? nbDepth < colKey : nbDepth > colKey) {
              sum += rowRank.get(nb) || 0;
              count += 1;
            }
          }
          scores.set(file.id, count > 0 ? sum / count : rowRank.get(file.id) || 0);
        });
        items.sort((a, b) => {
          const diff = scores.get(a.id) - scores.get(b.id);
          if (Math.abs(diff) > 1e-6) return diff;
          return compareIds(a.id, b.id);
        });
      };

      for (let pass = 0; pass < 2; pass += 1) {
        for (let i = 1; i < sortedDepthKeys.length; i += 1) {
          sortColumnByNeighbors(sortedDepthKeys[i], true);
          refreshColumnRanks(sortedDepthKeys[i]);
        }
        for (let i = sortedDepthKeys.length - 2; i >= 0; i -= 1) {
          sortColumnByNeighbors(sortedDepthKeys[i], false);
          refreshColumnRanks(sortedDepthKeys[i]);
        }
      }

      // Split oversized dependency layers into bounded sub-columns while preserving depth order.
      const visualColumns = [];
      for (const colKey of sortedDepthKeys) {
        const items = depthColumns.get(colKey);
        for (let start = 0; start < items.length; start += MAX_ROWS_PER_COL) {
          visualColumns.push({
            depthKey: colKey,
            isSubCol: start > 0,
            items: items.slice(start, start + MAX_ROWS_PER_COL),
          });
        }
      }

      const hasConnDiags = Boolean(diagSet && connected.some((f) => diagSet.has(f.id)));
      const rowGapY = hasConnDiags ? Math.max(GAP_Y, 72) : GAP_Y;
      const colGapX = hasConnDiags ? Math.max(GAP_X, 196) : GAP_X;

      let maxColHeight = 0;
      for (const vc of visualColumns) {
        const colH = vc.items.length * CHIP_H + Math.max(0, vc.items.length - 1) * rowGapY;
        if (colH > maxColHeight) maxColHeight = colH;
      }

      let cursorX = PAD_X;
      visualColumns.forEach((vc, idx) => {
        if (idx > 0) {
          cursorX += CHIP_W + (vc.isSubCol ? Math.max(SUBCOL_GAP_X, hasConnDiags ? 176 : SUBCOL_GAP_X) : colGapX);
        }
        const colH = vc.items.length * CHIP_H + Math.max(0, vc.items.length - 1) * rowGapY;
        const startY = PAD_Y + (maxColHeight - colH) / 2;
        vc.items.forEach((file, rowIdx) => {
          positions.set(file.id, {
            x: cursorX,
            y: startY + rowIdx * (CHIP_H + rowGapY),
            w: CHIP_W,
            h: CHIP_H,
          });
        });
      });

      connectedRightX = cursorX + CHIP_W;
      connectedBottomY = PAD_Y + Math.max(CHIP_H, maxColHeight);
    }

    let isolatesRightX = PAD_X;
    let isolatesBottomY = PAD_Y;

    if (isolates.length > 0) {
      const hasIsoDiags = Boolean(diagSet && isolates.some((f) => diagSet.has(f.id)));
      const isoGapX = hasIsoDiags ? 156 : ISOLATE_GAP_X;
      const isoGapY = hasIsoDiags ? 76 : ISOLATE_GAP_Y;
      const isolatesStartY = connected.length > 0 ? connectedBottomY + SECTION_GAP_Y : PAD_Y;
      let gridCols;
      if (connected.length > 0) {
        const connectedInnerW = connectedRightX - PAD_X;
        const fitCols = Math.max(1, Math.floor((connectedInnerW + isoGapX) / (CHIP_W + isoGapX)));
        gridCols = Math.min(
          isolates.length,
          Math.min(6, Math.max(fitCols, Math.ceil(Math.sqrt(isolates.length))))
        );
      } else {
        gridCols = Math.min(
          isolates.length,
          Math.min(5, Math.max(2, Math.ceil(Math.sqrt(isolates.length))))
        );
      }

      const gridRows = Math.ceil(isolates.length / gridCols);
      isolates.forEach((file, idx) => {
        const col = idx % gridCols;
        const row = Math.floor(idx / gridCols);
        positions.set(file.id, {
          x: PAD_X + col * (CHIP_W + isoGapX),
          y: isolatesStartY + row * (CHIP_H + isoGapY),
          w: CHIP_W,
          h: CHIP_H,
        });
      });

      isolatesRightX = PAD_X + gridCols * CHIP_W + Math.max(0, gridCols - 1) * isoGapX;
      isolatesBottomY = isolatesStartY + gridRows * CHIP_H + Math.max(0, gridRows - 1) * isoGapY;
    }

    return {
      positions,
      width: Math.max(connectedRightX, isolatesRightX) + PAD_X,
      height: Math.max(connectedBottomY, isolatesBottomY) + PAD_Y,
    };
  }

  function collectObstacles(positions, srcPos, dstPos) {
    const list = [];
    if (!positions) return list;
    const iter =
      typeof positions.values === "function"
        ? positions.values()
        : Array.isArray(positions)
          ? positions
          : Object.values(positions);
    for (const rect of iter) {
      if (
        !rect ||
        typeof rect.x !== "number" ||
        typeof rect.y !== "number" ||
        typeof rect.w !== "number" ||
        typeof rect.h !== "number"
      ) {
        continue;
      }
      if (rect === srcPos || rect === dstPos) continue;
      if (rectsEqual(rect, srcPos) || rectsEqual(rect, dstPos)) continue;
      list.push(rect);
    }
    return list;
  }

  function toCanonicalRect(r, isVertical) {
    return isVertical
      ? { u: r.y, v: r.x, du: r.h, dv: r.w }
      : { u: r.x, v: r.y, du: r.w, dv: r.h };
  }

  function segmentIntersectsRect(p1, p2, r, margin) {
    const rMinU = r.u - margin;
    const rMaxU = r.u + r.du + margin;
    const rMinV = r.v - margin;
    const rMaxV = r.v + r.dv + margin;

    if (Math.abs(p1.v - p2.v) < 0.5) {
      const v = p1.v;
      const minU = Math.min(p1.u, p2.u);
      const maxU = Math.max(p1.u, p2.u);
      return v > rMinV && v < rMaxV && maxU > rMinU && minU < rMaxU;
    }
    if (Math.abs(p1.u - p2.u) < 0.5) {
      const u = p1.u;
      const minV = Math.min(p1.v, p2.v);
      const maxV = Math.max(p1.v, p2.v);
      return u > rMinU && u < rMaxU && maxV > rMinV && minV < rMaxV;
    }
    return false;
  }

  function pathIntersectsAny(points, obstacles, src, dst, margin = 10) {
    for (let i = 0; i < points.length - 1; i += 1) {
      const p1 = points[i];
      const p2 = points[i + 1];
      for (const obs of obstacles) {
        if (segmentIntersectsRect(p1, p2, obs, margin)) return true;
      }
      // Intermediate segments must not cut through src or dst chip interiors.
      if (i > 0 && segmentIntersectsRect(p1, p2, src, 6)) return true;
      if (i < points.length - 2 && segmentIntersectsRect(p1, p2, dst, 6)) return true;
    }
    return false;
  }

  function manhattanLength(points) {
    let total = 0;
    for (let i = 0; i < points.length - 1; i += 1) {
      total += Math.abs(points[i + 1].u - points[i].u) + Math.abs(points[i + 1].v - points[i].v);
    }
    return total;
  }

  function buildCorridorCandidatesV(blockingRects, allRects, preferredV, spreadShift, extraOffset) {
    const intervals = blockingRects
      .map((r) => ({ start: r.v - 14, end: r.v + r.dv + 14 }))
      .sort((a, b) => a.start - b.start);

    const merged = [];
    for (const iv of intervals) {
      if (merged.length === 0 || iv.start > merged[merged.length - 1].end) {
        merged.push({ start: iv.start, end: iv.end });
      } else {
        merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, iv.end);
      }
    }

    const candidates = [];
    for (let i = 0; i < merged.length - 1; i += 1) {
      const gapStart = merged[i].end;
      const gapEnd = merged[i + 1].start;
      if (gapEnd - gapStart >= 4) {
        const mid = (gapStart + gapEnd) / 2;
        candidates.push(clamp(mid + spreadShift * 0.5, gapStart, gapEnd));
      }
    }

    let minV = Infinity;
    let maxV = -Infinity;
    for (const r of allRects) {
      if (r.v < minV) minV = r.v;
      if (r.v + r.dv > maxV) maxV = r.v + r.dv;
    }

    candidates.push(minV - 26 - Math.abs(spreadShift) - extraOffset);
    candidates.push(maxV + 26 + Math.abs(spreadShift) + extraOffset);

    candidates.sort((a, b) => Math.abs(a - preferredV) - Math.abs(b - preferredV));
    return candidates;
  }

  function simplifyPoints(rawPoints) {
    const deduped = [];
    for (const pt of rawPoints) {
      const prev = deduped[deduped.length - 1];
      if (!prev || Math.abs(pt.x - prev.x) >= 0.5 || Math.abs(pt.y - prev.y) >= 0.5) {
        deduped.push({ x: roundCoord(pt.x), y: roundCoord(pt.y) });
      }
    }

    const clean = [];
    for (let i = 0; i < deduped.length; i += 1) {
      const curr = deduped[i];
      if (clean.length >= 2) {
        const prev = clean[clean.length - 1];
        const prev2 = clean[clean.length - 2];
        const sameX = Math.abs(prev2.x - prev.x) < 0.5 && Math.abs(prev.x - curr.x) < 0.5;
        const sameY = Math.abs(prev2.y - prev.y) < 0.5 && Math.abs(prev.y - curr.y) < 0.5;
        const monoX = (prev.x - prev2.x) * (curr.x - prev.x) >= 0;
        const monoY = (prev.y - prev2.y) * (curr.y - prev.y) >= 0;
        if ((sameX && monoY) || (sameY && monoX)) {
          clean[clean.length - 1] = curr;
          continue;
        }
      }
      clean.push(curr);
    }
    return clean;
  }

  function buildRoundedOrthogonalPath(rawPoints, radius = CORNER_RADIUS) {
    const pts = simplifyPoints(rawPoints);
    if (pts.length === 0) return "";
    if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
    if (pts.length === 2) {
      return `M ${pts[0].x} ${pts[0].y} L ${pts[1].x} ${pts[1].y}`;
    }

    const parts = [`M ${pts[0].x} ${pts[0].y}`];
    for (let i = 1; i < pts.length - 1; i += 1) {
      const pPrev = pts[i - 1];
      const pCurr = pts[i];
      const pNext = pts[i + 1];

      const dx1 = pCurr.x - pPrev.x;
      const dy1 = pCurr.y - pPrev.y;
      const dx2 = pNext.x - pCurr.x;
      const dy2 = pNext.y - pCurr.y;

      const len1 = Math.hypot(dx1, dy1);
      const len2 = Math.hypot(dx2, dy2);
      const cr = Math.min(radius, len1 / 2, len2 / 2);

      if (cr < 1) {
        parts.push(`L ${pCurr.x} ${pCurr.y}`);
        continue;
      }

      const bx = roundCoord(pCurr.x - (dx1 / len1) * cr);
      const by = roundCoord(pCurr.y - (dy1 / len1) * cr);
      const ax = roundCoord(pCurr.x + (dx2 / len2) * cr);
      const ay = roundCoord(pCurr.y + (dy2 / len2) * cr);

      parts.push(`L ${bx} ${by} Q ${pCurr.x} ${pCurr.y} ${ax} ${ay}`);
    }
    const last = pts[pts.length - 1];
    parts.push(`L ${last.x} ${last.y}`);
    return parts.join(" ");
  }

  /**
   * Build a clean rounded orthogonal SVG path `d` and label position `{ labelX, labelY }`,
   * keeping parallel endpoints bounded inside chip edges and avoiding intervening chips
   * when `positions` is provided.
   */
  function buildCircuitPath(
    srcPos,
    dstPos,
    orientation = "horizontal",
    offsetIndex = 0,
    totalParallel = 1,
    positions = null,
    ports = {}
  ) {
    const isVert = orientation === "vertical";
    const safeTotal = Math.max(1, Number.isFinite(totalParallel) ? Math.floor(totalParallel) : 1);
    const safeOffset = clamp(
      Number.isFinite(offsetIndex) ? Math.floor(offsetIndex) : 0,
      0,
      safeTotal - 1
    );
    const centeredIdx = safeTotal > 1 ? safeOffset - (safeTotal - 1) / 2 : 0;

    const src = toCanonicalRect(srcPos, isVert);
    const dst = toCanonicalRect(dstPos, isVert);
    const rawObstacles = Array.isArray(ports._obstacles)
      ? ports._obstacles.filter((r) => r !== srcPos && r !== dstPos && !rectsEqual(r, srcPos) && !rectsEqual(r, dstPos))
      : collectObstacles(positions, srcPos, dstPos);
    const obstacles = rawObstacles.map((r) => toCanonicalRect(r, isVert));

    // Bound parallel attachment ports strictly within both chips' edges.
    const srcPad = Math.min(16, src.dv * 0.22);
    const dstPad = Math.min(16, dst.dv * 0.22);
    const srcHalfSpan = Math.max(0, src.dv / 2 - srcPad);
    const dstHalfSpan = Math.max(0, dst.dv / 2 - dstPad);
    const sharedHalfSpan = Math.min(srcHalfSpan, dstHalfSpan);
    const portStep =
      safeTotal > 1 ? Math.min(16, (sharedHalfSpan * 2) / (safeTotal - 1)) : 0;
    const portOffset = centeredIdx * portStep;

    const v1 = clamp(src.v + src.dv / 2 + (ports.source ?? portOffset), src.v + srcPad, src.v + src.dv - srcPad);
    const v2 = clamp(dst.v + dst.dv / 2 + (ports.target ?? portOffset), dst.v + dstPad, dst.v + dst.dv - dstPad);
    const spreadShift =
      safeTotal > 1 ? centeredIdx * Math.min(18, 64 / (safeTotal - 1)) : 0;
    const extraOffset = safeOffset * 8;

    let canonPoints;
    let labelU;
    let labelV;

    const finalize = () => {
      const xyPoints = canonPoints.map((p) => (isVert ? { x: p.v, y: p.u } : { x: p.u, y: p.v }));
      const labelX = roundCoord(isVert ? labelV : labelU);
      const labelY = roundCoord(isVert ? labelU : labelV);
      return {
        d: buildRoundedOrthogonalPath(xyPoints, CORNER_RADIUS),
        labelX,
        labelY,
      };
    };

    // 1. Self-loop
    if (rectsEqual(srcPos, dstPos)) {
      const u1 = src.u + src.du;
      const uOut = u1 + 28 + extraOffset;
      const vLoop = src.v - 22 - extraOffset;
      const uMid = src.u + src.du / 2 + portOffset;
      canonPoints = [
        { u: u1, v: v1 },
        { u: uOut, v: v1 },
        { u: uOut, v: vLoop },
        { u: uMid, v: vLoop },
        { u: uMid, v: src.v },
      ];
      labelU = (uOut + uMid) / 2;
      labelV = vLoop;
      return finalize();
    }

    // 2. Same-column (overlapping main-axis projection) -> C-bracket outside chips
    const overlapU = Math.min(src.u + src.du, dst.u + dst.du) > Math.max(src.u, dst.u) - 8;
    if (overlapU) {
      const minVBand = Math.min(src.v, dst.v) - 10;
      const maxVBand = Math.max(src.v + src.dv, dst.v + dst.dv) + 10;
      const bandObs = obstacles.filter((o) => o.v + o.dv > minVBand && o.v < maxVBand);

      let rightEdge = Math.max(src.u + src.du, dst.u + dst.du);
      let leftEdge = Math.min(src.u, dst.u);
      for (const o of bandObs) {
        if (o.u < rightEdge + 12 && o.u + o.du > leftEdge - 12) {
          rightEdge = Math.max(rightEdge, o.u + o.du);
          leftEdge = Math.min(leftEdge, o.u);
        }
      }

      const rightU = rightEdge + 26 + Math.abs(spreadShift) + extraOffset;
      const leftU = leftEdge - 26 - Math.abs(spreadShift) - extraOffset;

      const rightPts = [
        { u: src.u + src.du, v: v1 },
        { u: rightU, v: v1 },
        { u: rightU, v: v2 },
        { u: dst.u + dst.du, v: v2 },
      ];
      const leftPts = [
        { u: src.u, v: v1 },
        { u: leftU, v: v1 },
        { u: leftU, v: v2 },
        { u: dst.u, v: v2 },
      ];

      const rightClear = !pathIntersectsAny(rightPts, obstacles, src, dst, 8);
      const leftClear = !pathIntersectsAny(leftPts, obstacles, src, dst, 8);

      if (rightClear || !leftClear) {
        canonPoints = rightPts;
        labelU = rightU;
      } else {
        canonPoints = leftPts;
        labelU = leftU;
      }
      labelV = (v1 + v2) / 2 + spreadShift;
      return finalize();
    }

    // 3. Separated along main axis (forward or backward)
    const forward = dst.u >= src.u + src.du - 8;
    const u1 = forward ? src.u + src.du : src.u;
    const u2 = forward ? dst.u : dst.u + dst.du;
    const spanMinU = Math.min(u1, u2);
    const spanMaxU = Math.max(u1, u2);
    const gap = spanMaxU - spanMinU;

    const midU = clamp((u1 + u2) / 2 + spreadShift + (ports.lane || 0), spanMinU + 14, spanMaxU - 14);
    const directPts =
      Math.abs(v1 - v2) < 0.5
        ? [
            { u: u1, v: v1 },
            { u: u2, v: v2 },
          ]
        : [
            { u: u1, v: v1 },
            { u: midU, v: v1 },
            { u: midU, v: v2 },
            { u: u2, v: v2 },
          ];

    // On backward edges on nearly the same row, avoid overlapping a straight forward wire.
    const sameRowBackward = !forward && Math.abs(v1 - v2) < 22;
    const directBlocked =
      sameRowBackward || pathIntersectsAny(directPts, obstacles, src, dst, 10);

    if (!directBlocked) {
      canonPoints = directPts;
      labelU = midU;
      if (Math.abs(v1 - v2) < 10) {
        labelV = isVert ? v1 : v1 - 12 + centeredIdx * 18;
      } else {
        labelV = (v1 + v2) / 2 + centeredIdx * 16;
      }
      return finalize();
    }

    // Route around intervening chips using a 5-segment orthogonal detour through a clear corridor.
    const dir = forward ? 1 : -1;
    const blocking = obstacles.filter(
      (o) => o.u + o.du > spanMinU - 4 && o.u < spanMaxU + 4
    );

    const exitOffset = Math.min(26 + Math.abs(centeredIdx) * 8, Math.max(4, gap * 0.35));
    const exitCandidates = [u1 + dir * exitOffset];
    const entryCandidates = [u2 - dir * exitOffset];

    // If an obstacle sits very close to src or dst, also test tighter exit/entry clearances.
    if (gap > 24) {
      exitCandidates.push(u1 + dir * Math.min(14, gap * 0.2));
      entryCandidates.push(u2 - dir * Math.min(14, gap * 0.2));
    }

    const allInSpan = [src, dst, ...blocking];
    const preferredV = sameRowBackward
      ? Math.max(src.v + src.dv, dst.v + dst.dv) + 26
      : (v1 + v2) / 2;
    const corridorVs = buildCorridorCandidatesV(
      blocking,
      allInSpan,
      preferredV,
      spreadShift,
      extraOffset
    );

    let bestPath = null;
    let bestScore = Infinity;
    let bestCorridorV = corridorVs[0];
    let bestExitU = exitCandidates[0];
    let bestEntryU = entryCandidates[0];

    for (const corridorV of corridorVs) {
      for (const exitU of exitCandidates) {
        for (const entryU of entryCandidates) {
          const pts = [
            { u: u1, v: v1 },
            { u: exitU, v: v1 },
            { u: exitU, v: corridorV },
            { u: entryU, v: corridorV },
            { u: entryU, v: v2 },
            { u: u2, v: v2 },
          ];
          if (!pathIntersectsAny(pts, obstacles, src, dst, 8)) {
            const len = manhattanLength(pts);
            if (len < bestScore) {
              bestScore = len;
              bestPath = pts;
              bestCorridorV = corridorV;
              bestExitU = exitU;
              bestEntryU = entryU;
            }
          }
        }
      }
      if (bestPath) break;
    }

    if (!bestPath) {
      const fallbackV = corridorVs[corridorVs.length - 1];
      bestExitU = exitCandidates[0];
      bestEntryU = entryCandidates[0];
      bestCorridorV = fallbackV;
      bestPath = [
        { u: u1, v: v1 },
        { u: bestExitU, v: v1 },
        { u: bestExitU, v: fallbackV },
        { u: bestEntryU, v: fallbackV },
        { u: bestEntryU, v: v2 },
        { u: u2, v: v2 },
      ];
    }

    canonPoints = bestPath;
    labelU = (bestExitU + bestEntryU) / 2;
    labelV = bestCorridorV;
    return finalize();
  }

  function queryLocalObstacles(sortedByX, maxChipW, a, b, pad = 64) {
    if (!sortedByX || sortedByX.length === 0) return [];
    const minX = Math.min(a.x, b.x) - pad;
    const maxX = Math.max(a.x + a.w, b.x + b.w) + pad;
    const minY = Math.min(a.y, b.y) - pad * 2;
    const maxY = Math.max(a.y + a.h, b.y + b.h) + pad * 2;
    const out = [];
    // Since sortedByX is sorted by r.x, start scanning from lowerBound(minX - maxChipW)
    let lo = 0;
    let hi = sortedByX.length;
    const scanStartX = minX - maxChipW;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sortedByX[mid].x < scanStartX) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < sortedByX.length; i += 1) {
      const r = sortedByX[i];
      if (r.x > maxX) break;
      if (r.x + r.w >= minX && r.y + r.h >= minY && r.y <= maxY) {
        out.push(r);
      }
    }
    return out;
  }

  // Assign ports across all connections on a chip side, not just parallel
  // wires between one pair. Each visible wire gets its own clickable end.
  function routeEdges(edges, positions, insideFile = false, precomputedSpatial = null) {
    const sides = new Map();
    const pairs = new Map();
    const routes = new Map();
    let allRects;
    let maxChipW = CHIP_W;
    if (precomputedSpatial && Array.isArray(precomputedSpatial.sortedByX)) {
      allRects = precomputedSpatial.sortedByX;
      maxChipW = precomputedSpatial.maxChipW || CHIP_W;
    } else {
      allRects = [];
      if (positions && typeof positions.values === "function") {
        for (const r of positions.values()) {
          if (r && typeof r.x === "number" && typeof r.y === "number" && typeof r.w === "number" && typeof r.h === "number") {
            allRects.push(r);
            if (r.w > maxChipW) maxChipW = r.w;
          }
        }
      }
      allRects.sort((r1, r2) => r1.x - r2.x || r1.y - r2.y);
    }

    function add(groups, key, value) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(value);
    }
    for (const edge of edges) {
      const a = positions.get(edge.source);
      const b = positions.get(edge.target);
      if (!a || !b) continue;
      const vertical = insideFile && Math.abs(a.y - b.y) >= 16;
      const src = toCanonicalRect(a, vertical);
      const dst = toCanonicalRect(b, vertical);
      const axis = vertical ? "vertical" : "horizontal";
      const ports = {};
      const start = src.u <= dst.u ? "+" : "-";
      const end = dst.u <= src.u ? "+" : "-";
      add(sides, JSON.stringify([edge.source, axis, start]), {
        ports, key: "source", order: dst.v + dst.dv / 2, span: src.dv,
      });
      add(sides, JSON.stringify([edge.target, axis, end]), {
        ports, key: "target", order: src.v + src.dv / 2, span: dst.dv,
      });
      add(pairs, JSON.stringify([edge.source, edge.target]), { edge, a, b, axis, ports });
    }
    for (const group of sides.values()) {
      group.sort((a, b) => a.order - b.order);
      const step = Math.min(19, (group[0].span - 32) / Math.max(1, group.length - 1));
      group.forEach(({ ports, key }, i) => {
        ports[key] = (i - (group.length - 1) / 2) * step;
      });
    }
    for (const group of pairs.values()) {
      group.forEach(({ edge, a, b, axis, ports }, i) => {
        ports.lane = clamp((ports.target - ports.source) * 0.65, -24, 24);
        const spanX = Math.abs(a.x - b.x);
        // For huge cross-board edges spanning thousands of pixels, route cleanly via outer corridor without scanning thousands of distant chips.
        if (allRects.length > 200 && spanX > 6000) {
          ports._obstacles = [a, b];
        } else {
          ports._obstacles = queryLocalObstacles(allRects, maxChipW, a, b, 90);
        }
        routes.set(edge, buildCircuitPath(a, b, axis, i, group.length, positions, ports));
      });
    }
    return routes;
  }

  function rectsOverlap(a, b, margin = 6) {
    return (
      a.x < b.x + b.w + margin &&
      a.x + a.w + margin > b.x &&
      a.y < b.y + b.h + margin &&
      a.y + a.h + margin > b.y
    );
  }

  /**
   * Route short dangling red broken-link wires starting at an anchor chip and stopping
   * visibly in empty space with a loose tip and non-overlapping label box.
   */
  function routeDanglingWires(specs, positions, baseBounds = null, insideFile = false) {
    const list = Array.isArray(specs) ? specs : [];
    let minX = baseBounds && Number.isFinite(baseBounds.minX) ? baseBounds.minX : 0;
    let minY = baseBounds && Number.isFinite(baseBounds.minY) ? baseBounds.minY : 0;
    let maxX = minX + (baseBounds && Number.isFinite(baseBounds.width) ? baseBounds.width : 800);
    let maxY = minY + (baseBounds && Number.isFinite(baseBounds.height) ? baseBounds.height : 600);

    if (list.length === 0 || !positions || positions.size === 0) {
      return {
        wires: [],
        bounds: { minX, minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) },
      };
    }

    const byAnchor = new Map();
    for (const spec of list) {
      if (!spec || !positions.has(spec.anchorId)) continue;
      if (!byAnchor.has(spec.anchorId)) byAnchor.set(spec.anchorId, []);
      byAnchor.get(spec.anchorId).push(spec);
    }

    const allChipRects = Array.from(positions.entries()).map(([id, r]) => ({ id, ...r }));
    allChipRects.sort((r1, r2) => r1.x - r2.x || r1.y - r2.y);
    let maxDanglingW = CHIP_W;
    for (const r of allChipRects) {
      if (r.w > maxDanglingW) maxDanglingW = r.w;
    }
    const occupiedBadges = [];
    const routed = [];

    const buildFanForSide = (anchorId, anchorRect, group, side, extension = 0) => {
      const k = group.length;
      const obstacles = queryLocalObstacles(allChipRects, maxDanglingW, anchorRect, anchorRect, 360).filter(
        (r) => r.id !== anchorId
      );
      const items = [];
      let hits = 0;

      for (let i = 0; i < k; i += 1) {
        const spec = group[i];
        const centered = k > 1 ? i - (k - 1) / 2 : 0;
        const labelStr = String(spec.label || "error");
        const badgeW = Math.min(112, Math.max(54, labelStr.length * 6.0 + 20));
        const badgeH = 18;
        let pts;
        let tipX;
        let tipY;
        let badgeX;
        let badgeY;
        let dirX = 1;
        let dirY = 0;

        const isUnknownCall = spec.wireKind === "unknown_call";
        const badgeSideGap = isUnknownCall ? 13 : 7;
        const badgeVertGap = isUnknownCall ? 11 : 6;

        if (side === "right") {
          dirX = 1;
          dirY = 0;
          const startY = clamp(anchorRect.y + anchorRect.h * 0.56 + centered * 18, anchorRect.y + 16, anchorRect.y + anchorRect.h - 14);
          const stubX = anchorRect.x + anchorRect.w;
          const bendX = stubX + 16 + i * 5;
          tipY = startY + (k === 1 ? 12 : centered * 24 + 4);
          tipX = stubX + 34 + (i % 2) * 6 + extension;
          pts = [
            { x: stubX, y: startY },
            { x: bendX, y: startY },
            { x: bendX, y: tipY },
            { x: tipX, y: tipY },
          ];
          badgeX = tipX + badgeSideGap;
          badgeY = tipY - badgeH / 2;
        } else if (side === "bottom") {
          dirX = 0;
          dirY = 1;
          const startX = clamp(anchorRect.x + anchorRect.w * 0.5 + centered * 26, anchorRect.x + 24, anchorRect.x + anchorRect.w - 24);
          const stubY = anchorRect.y + anchorRect.h;
          const bendY = stubY + 14 + i * 4;
          tipX = startX + (k === 1 ? 12 : centered * 22);
          tipY = stubY + 30 + i * 22 + extension;
          pts = [
            { x: startX, y: stubY },
            { x: startX, y: bendY },
            { x: tipX, y: bendY },
            { x: tipX, y: tipY },
          ];
          badgeX = tipX - badgeW / 2;
          badgeY = tipY + badgeVertGap;
        } else if (side === "left") {
          dirX = -1;
          dirY = 0;
          const startY = clamp(anchorRect.y + anchorRect.h * 0.56 + centered * 18, anchorRect.y + 16, anchorRect.y + anchorRect.h - 14);
          const stubX = anchorRect.x;
          const bendX = stubX - 16 - i * 5;
          tipY = startY + (k === 1 ? 12 : centered * 24 + 4);
          tipX = stubX - 34 - (i % 2) * 6 - extension;
          pts = [
            { x: stubX, y: startY },
            { x: bendX, y: startY },
            { x: bendX, y: tipY },
            { x: tipX, y: tipY },
          ];
          badgeX = tipX - badgeSideGap - badgeW;
          badgeY = tipY - badgeH / 2;
        } else {
          // top
          dirX = 0;
          dirY = -1;
          const startX = clamp(anchorRect.x + anchorRect.w * 0.5 + centered * 26, anchorRect.x + 24, anchorRect.x + anchorRect.w - 24);
          const stubY = anchorRect.y;
          const bendY = stubY - 14 - i * 4;
          tipX = startX + (k === 1 ? 12 : centered * 22);
          tipY = stubY - 30 - i * 22 - extension;
          pts = [
            { x: startX, y: stubY },
            { x: startX, y: bendY },
            { x: tipX, y: bendY },
            { x: tipX, y: tipY },
          ];
          badgeX = tipX - badgeW / 2;
          badgeY = tipY - badgeVertGap - badgeH;
        }

        const wireEnv = {
          x: Math.min(...pts.map((p) => p.x)) - 4,
          y: Math.min(...pts.map((p) => p.y)) - 4,
          w: Math.max(...pts.map((p) => p.x)) - Math.min(...pts.map((p) => p.x)) + 8,
          h: Math.max(...pts.map((p) => p.y)) - Math.min(...pts.map((p) => p.y)) + 8,
        };
        const badgeBox = { x: badgeX, y: badgeY, w: badgeW, h: badgeH };

        for (const obs of obstacles) {
          if (rectsOverlap(wireEnv, obs, 6)) hits += 1;
          // Keep labels clear of cards even when a wire must pass nearby.
          if (rectsOverlap(badgeBox, obs, 4)) hits += 10;
        }
        for (const prev of occupiedBadges) {
          if (rectsOverlap(badgeBox, prev, 3)) {
            hits += 10;
          }
        }
        for (const prev of items) {
          if (rectsOverlap(badgeBox, prev.badgeBox, 3)) hits += 10;
        }
        if (rectsOverlap(badgeBox, anchorRect, 2)) {
          hits += 10;
        }

        items.push({
          spec,
          d: buildRoundedOrthogonalPath(pts, 7),
          tipX: roundCoord(tipX),
          tipY: roundCoord(tipY),
          dirX,
          dirY,
          side,
          badgeX: roundCoord(badgeX),
          badgeY: roundCoord(badgeY),
          badgeW: roundCoord(badgeW),
          badgeH,
          wireEnv,
          badgeBox,
        });
      }

      return { items, hits };
    };

    const sideOrder = insideFile ? ["right", "left", "bottom", "top"] : ["right", "bottom", "top", "left"];

    for (const [anchorId, group] of byAnchor.entries()) {
      const anchorRect = positions.get(anchorId);
      let best = null;
      for (const extension of [0, 24, 48, 72, 96, 144]) {
        for (const side of sideOrder) {
          const candidate = buildFanForSide(anchorId, anchorRect, group, side, extension);
          if (!best || candidate.hits < best.hits) best = candidate;
          if (best.hits === 0) break;
        }
        if (best.hits === 0) break;
      }

      if (best) {
        for (const item of best.items) {
          occupiedBadges.push(item.badgeBox);
          minX = Math.min(minX, item.wireEnv.x - 16, item.badgeBox.x - 16);
          minY = Math.min(minY, item.wireEnv.y - 16, item.badgeBox.y - 16);
          maxX = Math.max(maxX, item.wireEnv.x + item.wireEnv.w + 16, item.badgeBox.x + item.badgeBox.w + 16);
          maxY = Math.max(maxY, item.wireEnv.y + item.wireEnv.h + 16, item.badgeBox.y + item.badgeBox.h + 16);
          routed.push(item);
        }
      }
    }

    return {
      wires: routed,
      bounds: {
        minX: roundCoord(minX),
        minY: roundCoord(minY),
        width: roundCoord(Math.max(1, maxX - minX)),
        height: roundCoord(Math.max(1, maxY - minY)),
      },
    };
  }

  /**
   * Lay out one or more hierarchy sections as a clean left-to-right orthogonal tree diagram.
   * Siblings occupy distinct non-overlapping vertical bands and connectors route purely inside
   * the empty column gutters so arrows never cross unrelated cards.
   */
  function layoutHierarchyTree(sections, options = {}) {
    const cardW = options.cardW || 228;
    const cardH = options.cardH || 92;
    const colGap = options.colGap || 78;
    const rowGap = options.rowGap || 22;
    const rootGap = options.rootGap || 34;
    const sectionGap = options.sectionGap || 44;
    const padX = options.padX || 36;
    const padY = options.padY || 32;

    const positions = new Map();
    const edges = [];
    const sectionHeaders = [];

    function measureSubtree(node) {
      const w = node.w || cardW;
      const h = node.h || cardH;
      const kids = Array.isArray(node.children) ? node.children : [];
      if (kids.length === 0) {
        node._w = w;
        node._h = h;
        node._subH = h;
        return h;
      }
      let total = 0;
      for (let i = 0; i < kids.length; i += 1) {
        if (i > 0) total += rowGap;
        total += measureSubtree(kids[i]);
      }
      node._w = w;
      node._h = h;
      node._subH = Math.max(h, total);
      return node._subH;
    }

    let maxX = padX + cardW;
    let cursorY = padY;

    function placeNode(node, depth, topY) {
      const x = roundCoord(padX + depth * (cardW + colGap));
      const y = roundCoord(topY + (node._subH - node._h) / 2);
      const rect = { x, y, w: node._w, h: node._h, depth };
      positions.set(node.id, rect);
      if (x + node._w > maxX) maxX = x + node._w;

      const kids = Array.isArray(node.children) ? node.children : [];
      if (kids.length === 0) return;

      let totalKidsH = 0;
      for (let i = 0; i < kids.length; i += 1) {
        if (i > 0) totalKidsH += rowGap;
        totalKidsH += kids[i]._subH;
      }
      let childTop = topY + Math.max(0, (node._subH - totalKidsH) / 2);
      const px = x + node._w;
      const py = roundCoord(y + node._h / 2);
      const midX = roundCoord(x + cardW + colGap * 0.45);

      for (let i = 0; i < kids.length; i += 1) {
        const kid = kids[i];
        placeNode(kid, depth + 1, childTop);
        const kr = positions.get(kid.id);
        const cx = kr.x;
        const cy = roundCoord(kr.y + kr.h / 2);
        const rawPts =
          Math.abs(py - cy) < 1
            ? [{ x: px, y: py }, { x: cx, y: cy }]
            : [{ x: px, y: py }, { x: midX, y: py }, { x: midX, y: cy }, { x: cx, y: cy }];
        edges.push({
          id: `${node.id}=>${kid.id}`,
          sourceId: node.id,
          targetId: kid.id,
          d: buildRoundedOrthogonalPath(rawPts, 8),
        });
        childTop += kid._subH + rowGap;
      }
    }

    const list = Array.isArray(sections) ? sections : [];
    for (let sIdx = 0; sIdx < list.length; sIdx += 1) {
      const sec = list[sIdx];
      if (!sec) continue;
      if (sIdx > 0) cursorY += sectionGap;
      if (sec.title) {
        sectionHeaders.push({
          id: sec.id || `sec-${sIdx}`,
          title: sec.title,
          x: padX,
          y: cursorY,
        });
        cursorY += 28;
      }
      const roots = Array.isArray(sec.roots) ? sec.roots : [];
      for (let rIdx = 0; rIdx < roots.length; rIdx += 1) {
        if (rIdx > 0) cursorY += rootGap;
        const root = roots[rIdx];
        const subH = measureSubtree(root);
        placeNode(root, 0, cursorY);
        cursorY += subH;
      }
    }

    return {
      positions,
      edges,
      sectionHeaders,
      bounds: {
        minX: 0,
        minY: 0,
        width: roundCoord(Math.max(cardW + padX * 2, maxX + padX)),
        height: roundCoord(Math.max(cardH + padY * 2, cursorY + padY)),
      },
    };
  }

  return {
    layoutWorkspace,
    layoutHierarchyTree,
    buildCircuitPath,
    routeEdges,
    routeDanglingWires,
  };
});
