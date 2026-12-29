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

  /** Rectangles in a coarse grid, so a lookup only checks what is close by. */
  function createRectGrid() {
    const CELL = 96;
    const cells = new Map();
    let query = 0;
    const cellOf = (value) => Math.floor(value / CELL);
    const keyOf = (cx, cy) => cx * 100003 + cy;
    return {
      add({ x, y, w, h }, owner = null) {
        const rect = { x, y, w, h, owner, query: 0 };
        for (let cx = cellOf(x); cx <= cellOf(x + w); cx += 1) {
          for (let cy = cellOf(y); cy <= cellOf(y + h); cy += 1) {
            const key = keyOf(cx, cy);
            if (!cells.has(key)) cells.set(key, []);
            cells.get(key).push(rect);
          }
        }
      },
      /** Count the rectangles closer to `box` than `pad`. Stops at `limit`. */
      near(box, pad, limit = 1, skipOwner = null) {
        query += 1;
        let found = 0;
        for (let cx = cellOf(box.x - pad); cx <= cellOf(box.x + box.w + pad); cx += 1) {
          for (let cy = cellOf(box.y - pad); cy <= cellOf(box.y + box.h + pad); cy += 1) {
            const cell = cells.get(keyOf(cx, cy));
            if (!cell) continue;
            for (const rect of cell) {
              if (rect.query === query || (skipOwner !== null && rect.owner === skipOwner)) continue;
              if (!rectsOverlap(box, rect, pad)) continue;
              rect.query = query;
              found += 1;
              if (found >= limit) return found;
            }
          }
        }
        return found;
      },
    };
  }

  const cardGrids = new WeakMap();

  /** A layout is reused between redraws, so its cards are indexed once. */
  function cardGridOf(positions) {
    const known = cardGrids.get(positions);
    if (known && known.size === positions.size) return known.grid;
    const grid = createRectGrid();
    // The extra width covers the pins on the sides of a card.
    for (const [id, { x, y, w, h }] of positions) grid.add({ x: x - 3, y, w: w + 6, h }, id);
    cardGrids.set(positions, { grid, size: positions.size });
    return grid;
  }

  function spanRect(a, b) {
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
  }

  /** Index the segments and arrowheads of drawn wire paths. */
  function wireGridOf(wirePaths) {
    const grid = createRectGrid();
    for (const d of Array.isArray(wirePaths) ? wirePaths : []) {
      const nums = (String(d).match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
      for (let i = 2; i + 1 < nums.length; i += 2) {
        grid.add(spanRect({ x: nums[i - 2], y: nums[i - 1] }, { x: nums[i], y: nums[i + 1] }));
      }
      if (nums.length >= 4) grid.add({ x: nums[nums.length - 2] - 7, y: nums[nums.length - 1] - 7, w: 14, h: 14 });
    }
    return grid;
  }

  /** Spots to try for a marker, cheapest first. `tip` is the distance from the card to the marker. */
  function listMarkerSpots(sides) {
    const spots = [];
    sides.forEach((side, sideRank) => {
      const beside = side === "right" || side === "left";
      [0, 1, -1, 2, -2].forEach((lane, laneRank) => {
        // 22 centers a marker between two rows of cards. 13 fits the smaller gap between unlinked files.
        for (const tip of beside ? [34, 58, 82, 130] : [22, 13, 46, 70, 118]) {
          for (const flip of beside ? [false] : [false, true]) {
            const detour = Math.abs(tip - (beside ? 34 : 22)) / 60;
            spots.push({ side, beside, lane, tip, flip, cost: sideRank * 0.05 + laneRank * 0.12 + detour + (flip ? 0.03 : 0) });
          }
        }
      });
    });
    return spots.sort((a, b) => a.cost - b.cost);
  }

  const WORKSPACE_MARKER_SPOTS = listMarkerSpots(["right", "bottom", "top", "left"]);
  const FILE_MARKER_SPOTS = listMarkerSpots(["right", "left", "bottom", "top"]);

  /** Label texts for a marker, longest first. An empty text means the marker stands alone. */
  function markerLabels(spec) {
    if (Array.isArray(spec.labels) && spec.labels.length > 0) return spec.labels;
    const full = String(spec.label || "error");
    if (spec.wireKind !== "unknown_call") return [full];
    return [full, spec.count > 1 ? String(spec.count) : ""];
  }

  /** The line, loose tip and label of marker `index` of `count` on a card, when it hangs at `spot`. */
  function markerGeometry(card, spot, index, count, labelW, labelGap) {
    const dir = spot.side === "right" || spot.side === "bottom" ? 1 : -1;
    let points;
    if (spot.beside) {
      const edgeX = dir > 0 ? card.x + card.w : card.x;
      const at = index - (count - 1) / 2 + spot.lane;
      const portY = clamp(card.y + card.h * 0.56 + at * 18, card.y + 16, card.y + card.h - 14);
      const tipY = portY + at * 24 + (count === 1 ? 12 : 4);
      const bendX = edgeX + dir * Math.min(30, 16 + index * 5);
      points = [
        { x: edgeX, y: portY },
        { x: bendX, y: portY },
        { x: bendX, y: tipY },
        { x: edgeX + dir * (spot.tip + (index % 2) * 6), y: tipY },
      ];
    } else {
      const x = card.x + card.w * (0.5 + spot.lane * 0.2);
      const edgeY = dir > 0 ? card.y + card.h : card.y;
      points = [{ x, y: edgeY }, { x, y: edgeY + dir * spot.tip }];
    }
    const tip = points[points.length - 1];
    const labelOnLeft = spot.beside ? dir < 0 : spot.flip;
    return {
      points,
      tip,
      tipBox: { x: tip.x - 9, y: tip.y - 9, w: 18, h: 18 },
      labelBox: labelW > 0
        ? { x: labelOnLeft ? tip.x - labelGap - labelW : tip.x + labelGap, y: tip.y - 9, w: labelW, h: 18 }
        : null,
      stub: points.slice(1).map((point, i) => spanRect(points[i], point)),
    };
  }

  /**
   * Hang problem and unknown-call markers from their cards: a short line, a loose tip and a label beside it.
   * A marker keeps clear of cards, of the drawn wires in `wirePaths` and of every marker, label and line
   * placed before it. `spec.labels` lists its texts from longest to shortest. A crowded spot takes a shorter
   * one and reports `compact`. Every marker gets a place, even when no spot is free.
   */
  function routeDanglingWires(specs, positions, baseBounds = null, insideFile = false, wirePaths = null) {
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

    const cards = cardGridOf(positions);
    const wires = wireGridOf(wirePaths);
    const createLayer = () => ({ marks: createRectGrid(), stubs: createRectGrid() });
    const addMarker = (layer, { tipBox, labelBox, stub }) => {
      layer.marks.add(tipBox);
      if (labelBox) layer.marks.add(labelBox);
      for (const line of stub) layer.stubs.add(line);
    };
    const placed = createLayer();
    const spots = insideFile ? FILE_MARKER_SPOTS : WORKSPACE_MARKER_SPOTS;
    const routed = [];

    // Covering a card or another marker costs more than any detour. Crossing drawn wires costs less, so
    // nothing moves onto a card to clear a wire. Stops counting once the spot costs `limit`.
    const collisionCost = ({ tipBox, labelBox, stub }, anchorId, own, limit) => {
      const taken = (kind, box, pad) => placed[kind].near(box, pad) + own[kind].near(box, pad);
      let cost = 0;
      for (const box of labelBox ? [labelBox, tipBox] : [tipBox]) {
        cost += 20 * (cards.near(box, 3.5) + taken("marks", box, 3) + taken("stubs", box, 2));
        if (cost >= limit) return cost;
      }
      for (const line of stub) {
        cost += 10 * (cards.near(line, 3, 1, anchorId) + taken("marks", line, 2)) + taken("stubs", line, 1);
        if (cost >= limit) return cost;
      }
      cost += 2 * wires.near(labelBox || tipBox, 3, 4);
      return labelBox ? cost + wires.near(tipBox, 2, 4) : cost;
    };

    // Place the markers of one card in turn. `shorten` skips that many of the longest texts.
    const placeGroup = ({ id, group, card }, shorten) => {
      const own = createLayer();
      const markers = group.map((spec, index) => {
        const labelGap = spec.wireKind === "unknown_call" ? 13 : 8;
        const labels = markerLabels(spec);
        let best = null;
        for (let tier = Math.min(shorten, labels.length - 1); tier < labels.length; tier += 1) {
          const label = labels[tier];
          // 11px text in the widest font of the monospace stack, plus padding.
          const labelW = label ? Math.max(24, label.length * 6.7 + 14) : 0;
          const labelCost = label ? tier * 0.8 : 3;
          for (const spot of spots) {
            const limit = best ? best.cost - labelCost - spot.cost : Infinity;
            if (limit <= 0) break;
            const geometry = markerGeometry(card, spot, index, group.length, labelW, labelGap);
            const cost = collisionCost(geometry, id, own, limit);
            if (cost < limit) best = { ...geometry, spec, label, compact: tier > 0, cost: cost + labelCost + spot.cost };
          }
        }
        addMarker(own, best);
        return best;
      });
      return { markers, cost: markers.reduce((sum, marker) => sum + marker.cost, 0) };
    };

    // Reading order, so the result does not depend on which card is selected or drawn first.
    const anchors = Array.from(byAnchor, ([id, group]) => ({ id, group, card: positions.get(id) }))
      .sort((a, b) => a.card.y - b.card.y || a.card.x - b.card.x);

    for (const anchor of anchors) {
      let result = placeGroup(anchor, 0);
      // A long label can take the last free spot of the next marker on its card. Shorter ones then make room.
      for (let shorten = 1; shorten < 3 && anchor.group.length > 1 && result.cost >= 10; shorten += 1) {
        const shorter = placeGroup(anchor, shorten);
        if (shorter.cost < result.cost) result = shorter;
      }

      for (const best of result.markers) {
        const badgeBox = best.labelBox || best.tipBox;
        addMarker(placed, best);
        for (const box of [best.tipBox, badgeBox, ...best.stub]) {
          minX = Math.min(minX, box.x - 16);
          minY = Math.min(minY, box.y - 16);
          maxX = Math.max(maxX, box.x + box.w + 16);
          maxY = Math.max(maxY, box.y + box.h + 16);
        }
        routed.push({
          spec: best.spec,
          label: best.label,
          compact: best.compact,
          d: buildRoundedOrthogonalPath(best.points, 7),
          tipX: roundCoord(best.tip.x),
          tipY: roundCoord(best.tip.y),
          badgeX: roundCoord(badgeBox.x),
          badgeY: roundCoord(badgeBox.y),
          badgeW: best.labelBox ? roundCoord(badgeBox.w) : 0,
          badgeH: badgeBox.h,
          tipBox: best.tipBox,
          badgeBox,
          stub: best.stub,
        });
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
   * Lay out hierarchy sections as top-down trees: every parent sits above its children.
   * Sibling subtrees own separate horizontal bands and connectors turn only in the empty
   * gutter between levels, so arrows never cross unrelated cards. Roots flow left to right
   * and wrap onto a new shelf when a row gets too wide.
   *
   * With `maxRowW`, children that do not fit wrap into rows in source order. A rail on the
   * left feeds the later rows. Descendants open below their own row and push later rows down.
   */
  function layoutHierarchyTree(sections, options = {}) {
    const cardW = options.cardW || 228;
    const cardH = options.cardH || 92;
    const levelGap = options.levelGap || 64;
    const siblingGap = options.siblingGap || 28;
    const rootGap = options.rootGap || 44;
    const sectionGap = options.sectionGap || 52;
    const padX = options.padX || 36;
    const padY = options.padY || 32;
    const maxRowW = options.maxRowW > 0 ? Math.max(cardW, options.maxRowW) : Infinity;
    const shelfW = options.shelfW || (maxRowW < Infinity ? maxRowW : 4 * cardW + 3 * rootGap);
    const RAIL_W = 24;
    const LANE = 10;
    let wrapped = false;

    const positions = new Map();
    const edges = [];
    const sectionHeaders = [];

    const childrenOf = (node) => (Array.isArray(node.children) ? node.children : []);

    const spanOf = (list, width) => list.reduce((sum, item) => sum + width(item), 0) + Math.max(0, list.length - 1) * siblingGap;
    const rowHeight = (node) => Math.max(cardH, node._h);

    // Width of the subtree when nothing wraps.
    function measureNatural(node) {
      node._w = node.w || cardW;
      node._h = node.h || cardH;
      const kids = childrenOf(node);
      kids.forEach(measureNatural);
      node._natural = Math.max(node._w, spanOf(kids, (k) => k._natural));
    }

    // Records the size of the whole subtree and how its children split into rows.
    function measureSubtree(node, avail) {
      const kids = childrenOf(node);
      node._reserve = 0;
      node._rows = [];
      if (kids.length > 0) {
        let columns = kids.length;
        let inner = avail;
        if (kids.length > 1 && spanOf(kids, (k) => k._natural) > avail) {
          wrapped = true;
          const widest = Math.max(...kids.map((k) => k._w));
          const columnsIn = (w) => Math.max(1, Math.floor((w + siblingGap) / (widest + siblingGap)));
          const stacked = Math.min(columnsIn(avail - RAIL_W), kids.filter((k) => childrenOf(k).length > 0).length);
          node._reserve = RAIL_W + (stacked > 1 ? stacked * LANE : 0);
          inner = Math.max(widest, avail - node._reserve);
          columns = columnsIn(inner);
        }
        for (const kid of kids) measureSubtree(kid, inner);
        for (let i = 0; i < kids.length; i += columns) {
          const row = { kids: kids.slice(i, i + columns), stacked: null };
          const open = row.kids.filter((k) => k._rows.length > 0);
          row.w = spanOf(row.kids, (k) => k._subW);
          row.h = Math.max(...row.kids.map((k) => k._subH));
          if (row.kids.length > 1 && open.length > 0 && row.w > inner) {
            // Keep the cards on their columns and stack each open branch below the row.
            row.stacked = open;
            row.w = Math.max(spanOf(row.kids, (k) => k._w), ...open.map((k) => k._kidsW));
            row.h = Math.max(...row.kids.map(rowHeight)) + (open.length - 1) * LANE +
              open.reduce((sum, k) => sum + k._kidsH, 0);
          }
          node._rows.push(row);
        }
      }
      node._kidsW = node._rows.length ? node._reserve + Math.max(...node._rows.map((r) => r.w)) : 0;
      node._kidsH = node._rows.reduce((sum, r) => sum + levelGap + r.h, 0);
      node._subW = Math.max(node._w, node._kidsW);
      node._subH = rowHeight(node) + node._kidsH;
    }

    let maxX = padX + cardW;
    let cursorY = padY;

    // Places one card and returns its bottom port.
    function placeCard(node, depth, left, top) {
      const x = roundCoord(left);
      const y = roundCoord(top);
      positions.set(node.id, { x, y, w: node._w, h: node._h, depth });
      return { x: roundCoord(x + node._w / 2), y: roundCoord(y + node._h) };
    }

    function placeNode(node, depth, left, top) {
      const port = placeCard(node, depth, left + (node._subW - node._w) / 2, top);
      placeKids(node, depth, left + (node._subW - node._kidsW) / 2, top + rowHeight(node), [port]);
    }

    // `trunk` is the route from the parent's port to the empty space above its first row.
    function placeKids(node, depth, left, rowBottom, trunk) {
      const railX = roundCoord(left + RAIL_W / 2);
      const contentLeft = left + node._reserve;
      const entryX = trunk[trunk.length - 1].x;
      const firstMidY = roundCoord(rowBottom + levelGap * 0.45);

      node._rows.forEach((row, rowIdx) => {
        const top = rowBottom + levelGap;
        const midY = roundCoord(rowBottom + levelGap * 0.45);
        const lead = rowIdx === 0 ? trunk : [...trunk, { x: entryX, y: firstMidY }, { x: railX, y: firstMidY }];
        const leadX = lead[lead.length - 1].x;
        const connect = (kid) => {
          const kr = positions.get(kid.id);
          const cx = roundCoord(kr.x + kr.w / 2);
          const rawPts =
            Math.abs(leadX - cx) < 1
              ? [...lead, { x: cx, y: kr.y }]
              : [...lead, { x: leadX, y: midY }, { x: cx, y: midY }, { x: cx, y: kr.y }];
          edges.push({
            id: `${node.id}=>${kid.id}`,
            sourceId: node.id,
            targetId: kid.id,
            d: buildRoundedOrthogonalPath(rawPts, 8),
          });
        };

        let kidLeft = contentLeft;
        if (!row.stacked) {
          for (const kid of row.kids) {
            placeNode(kid, depth + 1, kidLeft, top);
            connect(kid);
            kidLeft += kid._subW + siblingGap;
          }
        } else {
          const ports = new Map();
          for (const kid of row.kids) {
            ports.set(kid, placeCard(kid, depth + 1, kidLeft, top));
            connect(kid);
            kidLeft += kid._w + siblingGap;
          }
          const cardsBottom = top + Math.max(...row.kids.map(rowHeight));
          let blockBottom = cardsBottom + (row.stacked.length - 1) * LANE;
          row.stacked.forEach((kid, i) => {
            const port = ports.get(kid);
            const blockLeft = clamp(port.x - kid._kidsW / 2, contentLeft, contentLeft + row.w - kid._kidsW);
            // The first branch drops straight down. Later ones pass it in the left margin.
            const laneY = roundCoord(cardsBottom + 12 + (i - 1) * LANE);
            const laneX = roundCoord(left + RAIL_W + 4 + (i - 1) * LANE);
            const kidTrunk = i === 0 ? [port] : [port, { x: port.x, y: laneY }, { x: laneX, y: laneY }];
            placeKids(kid, depth + 1, blockLeft, blockBottom, kidTrunk);
            blockBottom += kid._kidsH;
          });
        }
        rowBottom = top + row.h;
      });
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
      let cursorX = padX;
      let shelfH = 0;
      for (const root of Array.isArray(sec.roots) ? sec.roots : []) {
        measureNatural(root);
        measureSubtree(root, maxRowW);
        const size = { w: root._subW, h: root._subH };
        if (cursorX > padX && cursorX + size.w > padX + shelfW) {
          wrapped = true;
          cursorX = padX;
          cursorY += shelfH + rootGap;
          shelfH = 0;
        }
        placeNode(root, 0, cursorX, cursorY);
        maxX = Math.max(maxX, cursorX + size.w);
        cursorX += size.w + rootGap;
        shelfH = Math.max(shelfH, size.h);
      }
      cursorY += shelfH;
    }

    return {
      positions,
      edges,
      sectionHeaders,
      wrapped,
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
