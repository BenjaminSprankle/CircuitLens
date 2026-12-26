const fs = require("fs");
const path = require("path");
const { parseCssText, matchParsedSelectorToHtml } = require("./cssAnalyzer");
const { parseHtmlText, hasTemplateSyntax } = require("./htmlAnalyzer");
const { isSafeWorkspaceRegularFile, toPosixRel } = require("./languageRouter");
const { ProviderRuntime, uriToFsPath } = require("./providerRuntime");

const DEFAULT_WEB_PROVIDER_BUDGET = 120;

const MAX_READ_BYTES = 2 * 1024 * 1024;
const HTML_PAGE_SIZE = 36;
const CSS_PAGE_SIZE = 48;
const MAX_INTERNAL_STYLE_EDGES = 1500;
const MAX_CYCLES_PER_CSS_FILE = 4;
const MAX_ROTATED_CHAIN_LEN = 32;
const MAX_SCC_BFS_STEPS = 50000;
const MAX_HTML_CYCLES_PER_PAGE = 16;
const MAX_REACHABLE_CSS_PER_PAGE = 500;
const MAX_CSS_IMPORT_DEPTH = 256;

const EXTERNAL_URL_RE = /^(?:https?:|mailto:|tel:|javascript:|data:|blob:|about:|\/\/)/i;

const LANDMARK_TAGS = new Set([
  "html", "head", "body", "header", "nav", "main", "section",
  "article", "aside", "footer", "form", "table", "dialog",
]);

function formatElementLabel(el) {
  if (!el) return "element";
  let label = el.tag || "el";
  if (el.id) label += `#${el.id}`;
  if (el.classes && el.classes.length > 0) {
    label += "." + el.classes.slice(0, 2).join(".");
    if (el.classes.length > 2) label += `+${el.classes.length - 2}`;
  }
  return label;
}

function formatSpecificity(spec) {
  if (!Array.isArray(spec) || spec.length < 3) return "(0,0,0)";
  return `(${spec[0]},${spec[1]},${spec[2]})`;
}

function compareSpecificity(a, b) {
  const sa = a || [0, 0, 0];
  const sb = b || [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    if ((sa[i] || 0) !== (sb[i] || 0)) return (sa[i] || 0) - (sb[i] || 0);
  }
  return 0;
}

/**
 * Safely resolve a relative web reference (HTML href/src or CSS @import) inside the scanned file set.
 * Strips ?query and #fragment for file resolution, rejects external schemes, template expressions,
 * and paths escaping workspaceRoot via `..`.
 */
function resolveWebReference(fromFileRel, rawTarget, targetFileSet, lowerTargetMap) {
  const raw = String(rawTarget || "").trim();
  if (!raw || raw.startsWith("#")) {
    return {
      status: "anchor",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment: raw.startsWith("#") ? raw : "",
      detail: raw ? `Same-document anchor (${raw})` : "Empty target",
    };
  }
  if (hasTemplateSyntax(raw)) {
    return {
      status: "dynamic",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment: "",
      detail: `Dynamic template reference (${raw}) — target depends on runtime rendering`,
    };
  }
  if (EXTERNAL_URL_RE.test(raw)) {
    return {
      status: "external",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment: "",
      detail: `External resource (${raw}) — not fetched or scanned`,
    };
  }

  const hashIdx = raw.indexOf("#");
  const qIdx = raw.indexOf("?");
  const cutIdx = hashIdx === -1 ? qIdx : qIdx === -1 ? hashIdx : Math.min(hashIdx, qIdx);
  const pathPart = (cutIdx === -1 ? raw : raw.slice(0, cutIdx)).replace(/\\/g, "/");
  const queryOrFragment = cutIdx === -1 ? "" : raw.slice(cutIdx);

  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch (_) {}

  if (!decoded) {
    return {
      status: "anchor",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment,
      detail: `Same-document query/fragment (${raw})`,
    };
  }

  let candidate;
  if (decoded.startsWith("/")) {
    candidate = path.posix.normalize(decoded.replace(/^\/+/, ""));
  } else {
    const dir = path.posix.dirname(fromFileRel);
    candidate = path.posix.normalize(dir === "." ? decoded : path.posix.join(dir, decoded));
  }

  if (!candidate || candidate === "." || candidate === ".." || candidate.startsWith("../") || path.posix.isAbsolute(candidate)) {
    return {
      status: "unresolved",
      targetFile: null,
      rawTarget: raw,
      queryOrFragment,
      escapedWorkspace: true,
      detail: `Path '${raw}' escapes workspace root — blocked`,
    };
  }

  if (targetFileSet.has(candidate)) {
    return {
      status: "resolved",
      targetFile: candidate,
      rawTarget: raw,
      queryOrFragment,
      detail: `Links to ${candidate}${queryOrFragment ? ` (${queryOrFragment})` : ""}`,
    };
  }

  const lowerHit = lowerTargetMap.get(candidate.toLowerCase());
  if (lowerHit) {
    return {
      status: "resolved",
      targetFile: lowerHit,
      rawTarget: raw,
      queryOrFragment,
      detail: `Links to ${lowerHit}${queryOrFragment ? ` (${queryOrFragment})` : ""}`,
    };
  }

  return {
    status: "unresolved",
    targetFile: null,
    rawTarget: raw,
    queryOrFragment,
    detail: `Local target '${candidate}' not found in scanned workspace files`,
  };
}

function readWorkspaceWebFiles(root, fileList, maxReadBytes, shouldCancel) {
  const map = new Map();
  const oversized = [];
  for (const rel of fileList) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    if (!isSafeWorkspaceRegularFile(root, rel)) continue;
    const abs = path.join(root, rel);
    let text = "";
    let isOversized = false;
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (st.size <= maxReadBytes) {
        text = fs.readFileSync(abs, "utf8");
      } else {
        isOversized = true;
        oversized.push(rel);
      }
    } catch (_) {
      continue;
    }
    map.set(rel, { rel, text, oversized: isOversized });
  }
  return { map, oversized };
}

function isConditionalMediaAttr(mediaText) {
  const m = String(mediaText || "").trim().toLowerCase();
  return Boolean(m && m !== "all" && m !== "screen");
}

/**
 * Detect actual CSS @import cycles across all CSS files in iterative O(V+E) using Tarjan's SCC,
 * attaching bounded actual-cycle evidence per cyclic stylesheet without enumerating paths or quadratic copying.
 */
function detectCssImportCycles(cssInfos) {
  const nodes = Array.from(cssInfos.keys());
  const resolvedAdj = new Map();
  for (const u of nodes) {
    const info = cssInfos.get(u);
    const edges = [];
    for (const imp of info?.imports || []) {
      if (imp.status === "resolved" && imp.targetFile && cssInfos.has(imp.targetFile)) {
        edges.push({ to: imp.targetFile, line: imp.line });
      }
    }
    resolvedAdj.set(u, edges);
  }

  // Iterative Tarjan's SCC (no recursion stack overflow on long chains)
  let nextIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const tarjanStack = [];
  const sccs = [];

  for (const root of nodes) {
    if (indices.has(root)) continue;
    const dfsStack = [{ node: root, edgeIdx: 0, edges: resolvedAdj.get(root) || [] }];
    indices.set(root, nextIndex);
    lowlink.set(root, nextIndex);
    nextIndex += 1;
    tarjanStack.push(root);
    onStack.add(root);

    while (dfsStack.length > 0) {
      const frame = dfsStack[dfsStack.length - 1];
      const u = frame.node;
      if (frame.edgeIdx < frame.edges.length) {
        const v = frame.edges[frame.edgeIdx].to;
        frame.edgeIdx += 1;
        if (!indices.has(v)) {
          indices.set(v, nextIndex);
          lowlink.set(v, nextIndex);
          nextIndex += 1;
          tarjanStack.push(v);
          onStack.add(v);
          dfsStack.push({ node: v, edgeIdx: 0, edges: resolvedAdj.get(v) || [] });
        } else if (onStack.has(v)) {
          const vIdx = indices.get(v);
          if (vIdx < lowlink.get(u)) lowlink.set(u, vIdx);
        }
      } else {
        dfsStack.pop();
        if (dfsStack.length > 0) {
          const parent = dfsStack[dfsStack.length - 1].node;
          if (lowlink.get(u) < lowlink.get(parent)) lowlink.set(parent, lowlink.get(u));
        }
        if (lowlink.get(u) === indices.get(u)) {
          const scc = [];
          while (tarjanStack.length > 0) {
            const w = tarjanStack.pop();
            onStack.delete(w);
            scc.push(w);
            if (w === u) break;
          }
          sccs.push(scc);
        }
      }
    }
  }

  const pushCycleRecord = (targetFile, rec) => {
    const info = cssInfos.get(targetFile);
    if (!info) return;
    if (info.importCycles.length >= MAX_CYCLES_PER_CSS_FILE) return;
    if (info.importCycles.some((c) => c.from === rec.from && c.to === rec.to && c.line === rec.line)) return;
    info.importCycles.push(rec);
  };

  for (const scc of sccs) {
    if (scc.length === 1) {
      const u = scc[0];
      for (const e of resolvedAdj.get(u) || []) {
        if (e.to === u) {
          pushCycleRecord(u, { from: u, to: u, line: e.line, chain: [u, u] });
        }
      }
      continue;
    }

    const sccSet = new Set(scc);
    // Record any direct self-loops first
    for (const u of scc) {
      for (const e of resolvedAdj.get(u) || []) {
        if (e.to === u) {
          pushCycleRecord(u, { from: u, to: u, line: e.line, chain: [u, u] });
        }
      }
    }

    // Cover nodes in this SCC using bounded BFS to extract real simple cycles (no fake paths, no O(V^2) copying)
    const uncovered = new Set(scc);
    let totalBfsSteps = 0;

    while (uncovered.size > 0 && totalBfsSteps < MAX_SCC_BFS_STEPS) {
      const start = uncovered.values().next().value;
      const parent = new Map(); // node -> { prev, line }
      const queue = [];
      let qHead = 0;
      let closingFrom = null;
      let closingLine = 1;

      for (const e of resolvedAdj.get(start) || []) {
        if (!sccSet.has(e.to) || e.to === start) continue;
        if (!parent.has(e.to)) {
          parent.set(e.to, { prev: start, line: e.line });
          queue.push(e.to);
        }
      }

      while (qHead < queue.length && totalBfsSteps < MAX_SCC_BFS_STEPS) {
        const cur = queue[qHead];
        qHead += 1;
        totalBfsSteps += 1;
        for (const e of resolvedAdj.get(cur) || []) {
          if (!sccSet.has(e.to)) continue;
          if (e.to === start) {
            closingFrom = cur;
            closingLine = e.line;
            break;
          }
          if (!parent.has(e.to)) {
            parent.set(e.to, { prev: cur, line: e.line });
            queue.push(e.to);
          }
        }
        if (closingFrom !== null) break;
      }

      if (closingFrom === null) {
        uncovered.delete(start);
        continue;
      }

      // Reconstruct actual simple cycle: cycleNodes[0..k-1], cycleLines[i] is line of edge cycleNodes[i] -> cycleNodes[(i+1)%k]
      const revNodes = [closingFrom];
      const revLines = [closingLine];
      let walk = closingFrom;
      let guard = 0;
      while (walk !== start && guard++ <= scc.length) {
        const p = parent.get(walk);
        if (!p) break;
        revNodes.push(p.prev);
        revLines.push(p.line);
        walk = p.prev;
      }
      const cycleNodes = revNodes.reverse();
      const cycleLines = revLines.reverse();
      const k = cycleNodes.length;
      const sharedClosed = k > MAX_ROTATED_CHAIN_LEN ? [...cycleNodes, cycleNodes[0]] : null;

      for (let j = 0; j < k; j += 1) {
        const node = cycleNodes[j];
        uncovered.delete(node);
        const prevIdx = (j - 1 + k) % k;
        const fromNode = cycleNodes[prevIdx];
        const edgeLine = cycleLines[prevIdx];
        const chain = sharedClosed
          ? sharedClosed
          : [...cycleNodes.slice(j), ...cycleNodes.slice(0, j), node];
        pushCycleRecord(node, { from: fromNode, to: node, line: edgeLine, chain });
      }
    }

    // If BFS budget exhausted on a massive dense SCC, attach bounded incoming edge provenance without fake chains
    if (uncovered.size > 0) {
      for (const fromNode of scc) {
        if (uncovered.size === 0) break;
        for (const e of resolvedAdj.get(fromNode) || []) {
          if (uncovered.has(e.to)) {
            uncovered.delete(e.to);
            pushCycleRecord(e.to, { from: fromNode, to: e.to, line: e.line, sccSize: scc.length });
          }
        }
      }
    }
  }
}

/**
 * Analyze HTML (.htm/.html) and CSS (.css) workspace files completely offline without Python or external providers.
 * Supports HTML-only, CSS-only, and HTML+CSS mixed workspaces with cycle-safe @import & navigation mapping,
 * indexed reachable selector matching, cascade/specificity metadata, and bounded memory/DOM output.
 */
function resolveLocalAssetFile(root, fromFileRel, rawTarget) {
  const raw = String(rawTarget || "").trim();
  if (!raw || raw.startsWith("#")) {
    return { status: "anchor", targetFile: null, rawTarget: raw, detail: raw ? `Same-document anchor (${raw})` : "Empty target" };
  }
  if (hasTemplateSyntax(raw)) {
    return { status: "dynamic", targetFile: null, rawTarget: raw, detail: `Dynamic template asset (${raw})` };
  }
  if (EXTERNAL_URL_RE.test(raw)) {
    return { status: "external", targetFile: null, rawTarget: raw, detail: `External resource (${raw})` };
  }
  const hashIdx = raw.indexOf("#");
  const qIdx = raw.indexOf("?");
  const cutIdx = hashIdx === -1 ? qIdx : qIdx === -1 ? hashIdx : Math.min(hashIdx, qIdx);
  const pathPart = (cutIdx === -1 ? raw : raw.slice(0, cutIdx)).replace(/\\/g, "/");
  let decoded = pathPart;
  try { decoded = decodeURIComponent(pathPart); } catch (_) {}
  if (!decoded) {
    return { status: "anchor", targetFile: null, rawTarget: raw, detail: `Same-document query/fragment (${raw})` };
  }
  let candidate;
  if (decoded.startsWith("/")) {
    candidate = path.posix.normalize(decoded.replace(/^\/+/, ""));
  } else {
    const dir = path.posix.dirname(fromFileRel);
    candidate = path.posix.normalize(dir === "." ? decoded : path.posix.join(dir, decoded));
  }
  if (!candidate || candidate === "." || candidate === ".." || candidate.startsWith("../") || path.posix.isAbsolute(candidate)) {
    return { status: "unresolved", targetFile: null, rawTarget: raw, escapedWorkspace: true, detail: `Path '${raw}' escapes workspace root — blocked` };
  }
  if (isSafeWorkspaceRegularFile(root, candidate)) {
    return { status: "resolved", targetFile: candidate, rawTarget: raw, detail: `Local workspace resource ${candidate}` };
  }
  return { status: "unresolved", targetFile: null, rawTarget: raw, detail: `Local resource '${candidate}' not found in workspace` };
}

function countProviderSymbols(rawSyms) {
  let total = 0;
  const walk = (list) => {
    for (const s of list || []) {
      if (!s) continue;
      total += 1;
      if (Array.isArray(s.children) && s.children.length > 0) walk(s.children);
    }
  };
  walk(rawSyms);
  return total;
}

function collectProviderSymbolRanges(rawSyms, out = []) {
  for (const s of rawSyms || []) {
    if (!s) continue;
    const range = s.range || s.location?.range;
    if (range?.start) {
      out.push({
        name: String(s.name || ""),
        line: range.start.line + 1,
        column: (s.selectionRange?.start?.character ?? range.start.character ?? 0) + 1,
      });
    }
    if (Array.isArray(s.children) && s.children.length > 0) {
      collectProviderSymbolRanges(s.children, out);
    }
  }
  return out;
}

async function analyzeWebWorkspace(workspaceRoot, htmlFiles = [], cssFiles = [], options = {}) {
  const root = path.resolve(workspaceRoot);
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const maxReadBytes = Number.isInteger(options.maxReadBytes) && options.maxReadBytes > 0 ? options.maxReadBytes : MAX_READ_BYTES;
  const maxHtmlElements = Number.isInteger(options.maxHtmlElements) && options.maxHtmlElements > 0 ? options.maxHtmlElements : undefined;
  const maxCssRules = Number.isInteger(options.maxCssRules) && options.maxCssRules > 0 ? options.maxCssRules : undefined;
  const maxReachableCssPerPage = Number.isInteger(options.maxReachableCssPerPage) && options.maxReachableCssPerPage > 0
    ? options.maxReachableCssPerPage
    : MAX_REACHABLE_CSS_PER_PAGE;
  const maxCssImportDepth = Number.isInteger(options.maxCssImportDepth) && options.maxCssImportDepth > 0
    ? options.maxCssImportDepth
    : MAX_CSS_IMPORT_DEPTH;

  const sortedHtml = Array.from(new Set(htmlFiles || [])).sort();
  const sortedCss = Array.from(new Set(cssFiles || [])).sort();

  const htmlRead = readWorkspaceWebFiles(root, sortedHtml, maxReadBytes, shouldCancel);
  const cssRead = readWorkspaceWebFiles(root, sortedCss, maxReadBytes, shouldCancel);
  const oversizedFiles = [...htmlRead.oversized, ...cssRead.oversized];

  const htmlSet = new Set(htmlRead.map.keys());
  const cssSet = new Set(cssRead.map.keys());
  const htmlLower = new Map(Array.from(htmlSet).map((f) => [f.toLowerCase(), f]));
  const cssLower = new Map(Array.from(cssSet).map((f) => [f.toLowerCase(), f]));
  const allWebSet = new Set([...htmlSet, ...cssSet]);
  const allWebLower = new Map([...htmlLower.entries(), ...cssLower.entries()]);

  // 1. Parse CSS files
  const cssInfos = new Map();
  for (const [rel, rawEntry] of cssRead.map.entries()) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    const parsed = parseCssText(rawEntry.text, maxCssRules ? { maxRules: maxCssRules } : {});
    const resolvedImports = parsed.imports.map((imp, idx) => ({
      ...imp,
      id: `imp:css:${rel}:${idx}:${imp.line}`,
      ...resolveWebReference(rel, imp.rawTarget, cssSet, cssLower),
    }));
    const rulesWithState = parsed.rules.map((r, idx) => ({
      ...r,
      id: `css:rule:${rel}:${r.line}:${r.column}:${idx}`,
      matchedElements: [],
    }));
    const resolvedAssetUrls = (parsed.assetUrls || []).map((a) => ({
      ...a,
      ...resolveLocalAssetFile(root, rel, a.rawTarget),
      providerVerified: false,
    }));
    cssInfos.set(rel, {
      id: rel,
      lineCount: rawEntry.text ? rawEntry.text.split(/\r?\n/).length : 0,
      oversized: rawEntry.oversized,
      imports: resolvedImports,
      assetUrls: resolvedAssetUrls,
      atRules: parsed.atRules,
      rules: rulesWithState,
      rulesCapped: parsed.rulesCapped,
      rulesCapLimit: parsed.rulesCapLimit,
      totalRulesSeen: parsed.totalRulesSeen,
      truncatedAtLine: parsed.truncatedAtLine,
      linkedByHtml: new Set(),
      importCycles: [],
      providerSymbolsCount: 0,
      providerLinksCount: 0,
      providerSymbolItems: [],
      providerDocLinks: [],
    });
  }
  cssRead.map.clear();

  // Detect @import cycles across all CSS files (even CSS-only workspaces) in iterative O(V+E)
  detectCssImportCycles(cssInfos);

  // 2. Parse HTML files
  const htmlInfos = new Map();
  for (const [rel, rawEntry] of htmlRead.map.entries()) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    const parsed = parseHtmlText(rawEntry.text, maxHtmlElements ? { maxElements: maxHtmlElements } : {});
    const resolvedStylesheets = parsed.stylesheetLinks.map((lnk, idx) => ({
      ...lnk,
      id: `lnk:css:${rel}:${idx}:${lnk.line}`,
      ...resolveWebReference(rel, lnk.rawTarget, cssSet, cssLower),
      providerVerified: false,
    }));
    const resolvedNavLinks = parsed.navLinks
      .map((nav, idx) => ({
        ...nav,
        id: `nav:html:${rel}:${idx}:${nav.line}`,
        ...resolveWebReference(rel, nav.rawTarget, allWebSet, allWebLower),
        providerVerified: false,
      }))
      .filter((nav) => nav.status !== "anchor");
    const resolvedScripts = parsed.scriptRefs.map((sc, idx) => ({
      ...sc,
      id: `scr:${rel}:${idx}:${sc.line}`,
      ...resolveLocalAssetFile(root, rel, sc.rawTarget),
      providerVerified: false,
    }));
    const resolvedResources = (parsed.resourceRefs || []).map((rr) => ({
      ...rr,
      ...resolveLocalAssetFile(root, rel, rr.rawTarget),
      providerVerified: false,
    }));

    const elementMatchedRules = parsed.elements.map(() => []);
    const styleBlockMatchedCounts = parsed.styleBlocks.map(() => 0);

    htmlInfos.set(rel, {
      id: rel,
      lineCount: rawEntry.text ? parsed.lineCount : 0,
      oversized: rawEntry.oversized,
      parsed,
      stylesheetLinks: resolvedStylesheets,
      navLinks: resolvedNavLinks,
      scriptRefs: resolvedScripts,
      resourceRefs: resolvedResources,
      elementMatchedRules,
      styleBlockMatchedCounts,
      reachableCssOrder: [],
      importCycles: [],
      propagationCapped: false,
      providerSymbolsCount: 0,
      providerLinksCount: 0,
      providerSymbolItems: [],
      providerDocLinks: [],
    });
  }
  htmlRead.map.clear();

  // 2b. Optional bounded VS Code HTML/CSS DocumentSymbol + DocumentLink enrichment
  const runtime =
    options.providerRuntime ||
    (options.vscode?.commands?.executeCommand ? new ProviderRuntime({ vscode: options.vscode }) : null);
  let htmlProviderSymbolsFiles = 0;
  let htmlProviderLinksFiles = 0;
  let cssProviderSymbolsFiles = 0;
  let cssProviderLinksFiles = 0;

  if (runtime && runtime.vscode?.commands?.executeCommand && !options.skipWebProvider) {
    const webBudget = Number.isInteger(options.webProviderFileBudget)
      ? options.webProviderFileBudget
      : DEFAULT_WEB_PROVIDER_BUDGET;
    const allWebOrder = runtime.orderFilesByActive(
      [...Array.from(htmlInfos.keys()), ...Array.from(cssInfos.keys())],
      options.activeFileRel
    );

    for (const rel of allWebOrder.slice(0, webBudget)) {
      if (shouldCancel()) throw new Error("Scan cancelled");
      const absPath = path.join(root, rel);
      const isHtml = htmlInfos.has(rel);
      const info = isHtml ? htmlInfos.get(rel) : cssInfos.get(rel);
      if (!info) continue;

      const symRes = await runtime.getDocumentSymbols(absPath);
      if (symRes.ok && Array.isArray(symRes.result) && symRes.result.length > 0) {
        info.providerSymbolsCount = countProviderSymbols(symRes.result);
        info.providerSymbolItems = collectProviderSymbolRanges(symRes.result);
        if (isHtml) htmlProviderSymbolsFiles += 1;
        else cssProviderSymbolsFiles += 1;
      }

      const linkRes = await runtime.getDocumentLinks(absPath);
      if (linkRes.ok && Array.isArray(linkRes.result) && linkRes.result.length > 0) {
        info.providerLinksCount = linkRes.result.length;
        if (isHtml) htmlProviderLinksFiles += 1;
        else cssProviderLinksFiles += 1;

        for (const dl of linkRes.result) {
          if (!dl) continue;
          const line1 = dl.range?.start ? dl.range.start.line + 1 : 1;
          const col1 = dl.range?.start ? dl.range.start.character + 1 : 1;
          const targetFs = uriToFsPath(dl.target);
          const targetRel = targetFs ? toPosixRel(root, targetFs) : null;
          if (!targetRel || !isSafeWorkspaceRegularFile(root, targetRel)) continue;

          if (isHtml) {
            const matched = [
              ...info.stylesheetLinks,
              ...info.navLinks,
              ...info.scriptRefs,
              ...info.resourceRefs,
            ].filter((x) => Math.abs((x.line || 0) - line1) <= 1 && (x.targetFile === targetRel || x.rawTarget?.includes(path.posix.basename(targetRel))));
            if (matched.length > 0) {
              for (const m of matched) {
                m.providerVerified = true;
                if (!m.targetFile) {
                  m.targetFile = targetRel;
                  m.status = "resolved";
                }
              }
            } else {
              info.providerDocLinks.push({
                kind: "provider_link",
                rawTarget: targetRel,
                targetFile: targetRel,
                status: "resolved",
                line: line1,
                column: col1,
                providerVerified: true,
              });
            }
          } else {
            const matched = [...info.imports, ...info.assetUrls].filter(
              (x) => Math.abs((x.line || 0) - line1) <= 1 && (x.targetFile === targetRel || x.rawTarget?.includes(path.posix.basename(targetRel)))
            );
            if (matched.length > 0) {
              for (const m of matched) {
                m.providerVerified = true;
                if (!m.targetFile) {
                  m.targetFile = targetRel;
                  m.status = "resolved";
                }
              }
            } else {
              info.providerDocLinks.push({
                kind: "provider_link",
                rawTarget: targetRel,
                targetFile: targetRel,
                status: "resolved",
                line: line1,
                column: col1,
                providerVerified: true,
              });
            }
          }
        }
      }
    }
  }

  // 3. Compute reachable stylesheets per HTML file using iterative post-order DFS
  //    (preserves @import cascade order + cycle guard + bounded propagation without stack blowup)
  //    and run indexed selector matching ONLY across reachable stylesheets & inline <style> blocks.
  for (const [htmlRel, hInfo] of htmlInfos.entries()) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    const visitedCss = new Set();
    const reachableList = [];
    const htmlCycles = [];
    const dfsStack = [];
    const activeSet = new Set();

    const tryPushCss = (cssRel, mediaConds, originKind, rootLinkId, rootLinkLine) => {
      if (activeSet.has(cssRel)) {
        if (htmlCycles.length < MAX_HTML_CYCLES_PER_PAGE) {
          const idx = dfsStack.findIndex((f) => f.cssRel === cssRel);
          const cycChain = idx >= 0 ? dfsStack.slice(idx).map((f) => f.cssRel) : [];
          cycChain.push(cssRel);
          htmlCycles.push({ cssFile: cssRel, chain: cycChain });
        }
        return;
      }
      if (visitedCss.has(cssRel)) return;
      if (visitedCss.size >= maxReachableCssPerPage || dfsStack.length >= maxCssImportDepth) {
        hInfo.propagationCapped = true;
        return;
      }
      const cInfo = cssInfos.get(cssRel);
      if (!cInfo) return;
      visitedCss.add(cssRel);
      activeSet.add(cssRel);
      cInfo.linkedByHtml.add(htmlRel);
      dfsStack.push({
        cssRel,
        cInfo,
        impIdx: 0,
        mediaConds,
        originKind,
        rootLinkId,
        rootLinkLine,
      });
    };

    for (const lnk of hInfo.stylesheetLinks) {
      if (lnk.status !== "resolved" || !lnk.targetFile) continue;
      const rootMedia = isConditionalMediaAttr(lnk.media) ? [`<link media="${lnk.media}">`] : [];
      tryPushCss(lnk.targetFile, rootMedia, "link", lnk.id, lnk.line);

      while (dfsStack.length > 0) {
        const frame = dfsStack[dfsStack.length - 1];
        const imports = frame.cInfo.imports;
        if (frame.impIdx < imports.length) {
          const imp = imports[frame.impIdx];
          frame.impIdx += 1;
          if (imp.status !== "resolved" || !imp.targetFile) continue;
          const nextMedia = imp.condition
            ? [...frame.mediaConds, `@import ${imp.condition}`]
            : frame.mediaConds;
          tryPushCss(imp.targetFile, nextMedia, "import", frame.rootLinkId, frame.rootLinkLine);
        } else {
          dfsStack.pop();
          activeSet.delete(frame.cssRel);
          // Imported stylesheets were pushed onto reachableList before this importing stylesheet
          reachableList.push({
            cssFile: frame.cssRel,
            cInfo: frame.cInfo,
            mediaConds: frame.mediaConds,
            originKind: frame.originKind,
            rootLinkId: frame.rootLinkId,
            rootLinkLine: frame.rootLinkLine,
          });
        }
      }
    }
    hInfo.reachableCssOrder = reachableList;
    hInfo.importCycles = htmlCycles;

    let cascadeSeq = 0;

    // 3a. Match rules from reachable external/imported CSS files
    for (const entry of reachableList) {
      const { cssFile, cInfo, mediaConds, originKind, rootLinkId } = entry;
      for (const rule of cInfo.rules) {
        cascadeSeq += 1;
        for (const parsedSel of rule.selectors) {
          const { matches } = matchParsedSelectorToHtml(parsedSel, rule, hInfo.parsed);
          for (const m of matches) {
            const extraMedia = mediaConds.map((mc) => `Conditional on ${mc}`);
            const allCaveats = Array.from(new Set([...extraMedia, ...m.caveats]));
            const certainty = allCaveats.length > 0 ? "conditional" : "direct";
            const el = m.element;
            const declPreview = rule.declarations
              .slice(0, 4)
              .map((d) => `${d.prop}: ${d.value}${d.important ? " !important" : ""}`)
              .join("; ");

            hInfo.elementMatchedRules[el.index].push({
              sourceFile: cssFile,
              isInlineStyleBlock: false,
              rootLinkId,
              originKind,
              ruleId: rule.id,
              selector: m.selector,
              line: rule.line,
              column: rule.column,
              endLine: rule.endLine,
              specificity: m.specificity,
              certainty,
              caveats: allCaveats,
              declPreview,
              cascadeIndex: cascadeSeq,
            });

            rule.matchedElements.push({
              htmlFile: htmlRel,
              elementId: `html:el:${htmlRel}:${el.line}:${el.column}:${el.index}`,
              elementLabel: formatElementLabel(el),
              line: el.line,
              column: el.column,
              endLine: el.endLine,
              selector: m.selector,
              specificity: m.specificity,
              certainty,
              caveats: allCaveats,
            });
          }
        }
      }
    }

    // 3b. Match rules from inline <style> blocks inside this HTML file
    hInfo.parsed.styleBlocks.forEach((sb, sbIdx) => {
      const sbId = `html:style:${htmlRel}:${sb.line}:${sb.column}:${sbIdx}`;
      const sbMedia = isConditionalMediaAttr(sb.media) ? [`<style media="${sb.media}">`] : [];
      sb.rulesWithState = sb.parsed.rules.map((r, rIdx) => {
        cascadeSeq += 1;
        const ruleId = `html:stylerule:${htmlRel}:${r.line}:${r.column}:${sbIdx}:${rIdx}`;
        const matchedEls = [];
        for (const parsedSel of r.selectors) {
          const { matches } = matchParsedSelectorToHtml(parsedSel, r, hInfo.parsed);
          for (const m of matches) {
            const extraMedia = sbMedia.map((mc) => `Conditional on ${mc}`);
            const allCaveats = Array.from(new Set([...extraMedia, ...m.caveats]));
            const certainty = allCaveats.length > 0 ? "conditional" : "direct";
            const el = m.element;
            const declPreview = r.declarations
              .slice(0, 4)
              .map((d) => `${d.prop}: ${d.value}${d.important ? " !important" : ""}`)
              .join("; ");

            hInfo.elementMatchedRules[el.index].push({
              sourceFile: htmlRel,
              isInlineStyleBlock: true,
              styleBlockId: sbId,
              ruleId,
              selector: m.selector,
              line: r.line,
              column: r.column,
              endLine: r.endLine,
              specificity: m.specificity,
              certainty,
              caveats: allCaveats,
              declPreview,
              cascadeIndex: cascadeSeq,
            });
            hInfo.styleBlockMatchedCounts[sbIdx] += 1;
            matchedEls.push({
              htmlFile: htmlRel,
              elementId: `html:el:${htmlRel}:${el.line}:${el.column}:${el.index}`,
              elementLabel: formatElementLabel(el),
              line: el.line,
              column: el.column,
              endLine: el.endLine,
              selector: m.selector,
              certainty,
              caveats: allCaveats,
            });
          }
        }
        return { ...r, id: ruleId, styleBlockId: sbId, matchedElements: matchedEls };
      });
    });

    // Sort each element's matched rules by cascade priority (highest specificity/later cascade first)
    for (const list of hInfo.elementMatchedRules) {
      list.sort((a, b) => compareSpecificity(b.specificity, a.specificity) || b.cascadeIndex - a.cascadeIndex);
    }
  }

  // 4. Build workspace edges & incoming files map
  const incomingByFile = new Map();
  const wsEdgeBuckets = new Map();

  function addWorkspaceEdge(source, target, kind, status, symbol, line, detail) {
    if (!source || !target || source === target) return;
    if (!incomingByFile.has(target)) incomingByFile.set(target, new Set());
    incomingByFile.get(target).add(source);

    const key = `${kind}:${source}->${target}`;
    if (!wsEdgeBuckets.has(key)) {
      wsEdgeBuckets.set(key, {
        id: `ws:web:${kind}:${source}->${target}`,
        source,
        target,
        kind,
        status,
        symbols: [],
        lines: [],
        detail,
      });
    }
    const b = wsEdgeBuckets.get(key);
    if (symbol && !b.symbols.includes(symbol)) b.symbols.push(symbol);
    if (Number.isInteger(line) && !b.lines.includes(line)) b.lines.push(line);
  }

  for (const [htmlRel, hInfo] of htmlInfos.entries()) {
    for (const lnk of hInfo.stylesheetLinks) {
      if (lnk.status === "resolved" && lnk.targetFile) {
        addWorkspaceEdge(
          htmlRel,
          lnk.targetFile,
          "stylesheet",
          "resolved",
          lnk.rawTarget,
          lnk.line,
          `Stylesheet <link> from ${htmlRel} to ${lnk.targetFile}`
        );
      }
    }
    for (const nav of hInfo.navLinks) {
      if (nav.status === "resolved" && nav.targetFile) {
        addWorkspaceEdge(
          htmlRel,
          nav.targetFile,
          "navigation",
          "resolved",
          nav.rawTarget,
          nav.line,
          `HTML navigation <${nav.tag} href> from ${htmlRel} to ${nav.targetFile}`
        );
      }
    }
  }

  for (const [cssRel, cInfo] of cssInfos.entries()) {
    for (const imp of cInfo.imports) {
      if (imp.status === "resolved" && imp.targetFile) {
        addWorkspaceEdge(
          cssRel,
          imp.targetFile,
          "css_import",
          "resolved",
          imp.rawTarget,
          imp.line,
          `CSS @import (${imp.form}) from ${cssRel} to ${imp.targetFile}`
        );
      }
    }
  }

  // 5. Build CircuitLens file objects, internal circuits, callables, and hierarchy definitions
  const filesOutput = [];
  const definitionsOut = [];
  const entrySeeds = [];

  for (const [htmlRel, hInfo] of htmlInfos.entries()) {
    const p = hInfo.parsed;
    const inputs = [];
    const seenInputTargets = new Set();
    for (const lnk of hInfo.stylesheetLinks) {
      inputs.push({
        id: lnk.id,
        kind: "input_import",
        webKind: "stylesheet",
        name: path.posix.basename(lnk.targetFile || lnk.rawTarget) || lnk.rawTarget,
        module: lnk.rawTarget,
        symbol: null,
        label: `<link rel="stylesheet" href="${lnk.rawTarget}">`,
        targetFile: lnk.targetFile,
        status: lnk.status,
        broken: false,
        line: lnk.line,
        column: lnk.column,
        detail: lnk.detail,
      });
      if (lnk.targetFile) seenInputTargets.add(lnk.targetFile);
    }

    // Also show external script references honestly in inputs without executing
    for (const sc of hInfo.scriptRefs) {
      inputs.push({
        id: sc.id,
        kind: "input_import",
        webKind: "script_ref",
        name: path.posix.basename(sc.rawTarget) || sc.rawTarget,
        module: sc.rawTarget,
        symbol: null,
        label: `<script src="${sc.rawTarget}">`,
        targetFile: null,
        status: sc.status === "resolved" ? "external" : sc.status,
        broken: false,
        line: sc.line,
        column: sc.column,
        detail: `Script reference (${sc.rawTarget}) — static boundary only, never executed`,
      });
    }

    // Keep all parsed structural elements in source order (up to MAX_HTML_ELEMENTS) for bounded UI paging
    const components = [];
    const callables = [];
    const internalEdges = [];
    let edgesCapped = false;
    const includedIdxSet = new Set();
    const elIdByIndex = new Map();
    for (let idx = 0; idx < p.elements.length; idx += 1) {
      const el = p.elements[idx];
      elIdByIndex.set(idx, `html:el:${htmlRel}:${el.line}:${el.column}:${idx}`);
      if (el.tag !== "style" && el.tag !== "link" && el.tag !== "meta") {
        includedIdxSet.add(idx);
      }
    }
    const visibleAncestorChipId = (elIdx) => {
      let cur = elIdx;
      let guard = 0;
      while (cur !== -1 && guard++ < 128) {
        if (includedIdxSet.has(cur)) return elIdByIndex.get(cur) || null;
        cur = p.elements[cur]?.parentIdx ?? -1;
      }
      return null;
    };

    const docDefId = `web:doc:${htmlRel}`;
    const docSteps = [];

    for (const lnk of hInfo.stylesheetLinks) {
      if (lnk.status === "resolved" && lnk.targetFile) {
        docSteps.push({
          kind: "stylesheet",
          status: "resolved",
          line: lnk.line,
          column: lnk.column,
          label: `stylesheet: ${lnk.targetFile}`,
          targetDefId: `web:css:${lnk.targetFile}`,
          targetFile: lnk.targetFile,
          targetLine: 1,
          targetColumn: 1,
          targetName: lnk.targetFile,
          detail: lnk.detail,
        });
      }
    }

    // Add <style> blocks to components & definitions
    p.styleBlocks.forEach((sb, sbIdx) => {
      const sbId = `html:style:${htmlRel}:${sb.line}:${sb.column}:${sbIdx}`;
      const rulesCount = (sb.rulesWithState || []).length;
      const matchCount = hInfo.styleBlockMatchedCounts[sbIdx] || 0;
      const sbComp = {
        id: sbId,
        kind: "style_block",
        name: `<style>${sb.media ? ` (${sb.media})` : ""}`,
        line: sb.line,
        column: sb.column,
        endLine: sb.endLine,
        signature: `<style> · ${rulesCount} rule(s)`,
        docstring: `${rulesCount} embedded CSS rule(s), ${matchCount} proven element match(es)`,
        rules: (sb.rulesWithState || []).map((r) => ({
          id: r.id,
          selectorText: r.selectorText,
          line: r.line,
          column: r.column,
          declarations: r.declarations,
          matchedElements: r.matchedElements,
          conditionalContexts: r.conditionalContexts,
        })),
      };
      components.push(sbComp);
      callables.push({
        id: sbId,
        kind: "style_block",
        name: sbComp.name,
        qualname: `${htmlRel} <style>@L${sb.line}`,
        line: sb.line,
        endLine: sb.endLine,
        selectionColumn: sb.column,
        signature: sbComp.signature,
        webDetails: sbComp,
      });
      const sbSteps = [];
      for (const r of sb.rulesWithState || []) {
        for (const me of r.matchedElements.slice(0, 8)) {
          sbSteps.push({
            kind: "style_match",
            status: "resolved",
            line: r.line,
            column: r.column,
            label: `${r.selectorText} -> <${me.elementLabel}>`,
            targetDefId: me.elementId,
            targetFile: htmlRel,
            targetLine: me.line,
            targetColumn: me.column,
            targetName: `<${me.elementLabel}>`,
            detail: me.caveats.length > 0 ? me.caveats.join("; ") : "Direct static match",
          });
        }
      }
      definitionsOut.push({
        id: sbId,
        file: htmlRel,
        language: "html",
        kind: "style_block",
        name: sbComp.name,
        qualname: `${htmlRel} <style>@L${sb.line}`,
        line: sb.line,
        endLine: sb.endLine,
        selectionColumn: sb.column,
        steps: sbSteps,
      });
      docSteps.push({
        kind: "style_block",
        status: "resolved",
        line: sb.line,
        column: sb.column,
        label: `<style> (${rulesCount} rule${rulesCount === 1 ? "" : "s"})`,
        targetDefId: sbId,
        targetFile: htmlRel,
        targetLine: sb.line,
        targetColumn: sb.column,
        targetName: sbComp.name,
      });
    });

    // Add all parsed HTML elements in source order to components, callables, and hierarchy definitions
    for (let idx = 0; idx < p.elements.length; idx += 1) {
      const el = p.elements[idx];
      if (!includedIdxSet.has(idx)) continue;
      const elId = elIdByIndex.get(idx);
      const elLabel = formatElementLabel(el);
      const matchedRules = hInfo.elementMatchedRules[idx];
      const parentVisibleId = el.parentIdx !== -1 ? visibleAncestorChipId(el.parentIdx) : null;
      const parentElId = el.parentIdx !== -1 ? elIdByIndex.get(el.parentIdx) : null;

      const webDetails = {
        tag: el.tag,
        idAttr: el.id,
        classes: el.classes,
        attrs: el.attrs,
        inlineStyle: el.inlineStyle,
        hasTemplateAttr: el.hasTemplateAttr,
        matchedRules,
        column: el.column,
        endColumn: el.endColumn,
      };

      const metaNotes = [];
      if (matchedRules.length > 0) metaNotes.push(`${matchedRules.length} CSS match${matchedRules.length === 1 ? "" : "es"}`);
      if (el.inlineStyle) metaNotes.push("inline style");
      if (el.hasTemplateAttr) metaNotes.push("template attrs");
      components.push({
        id: elId,
        kind: "html_element",
        name: `<${elLabel}>`,
        line: el.line,
        column: el.column,
        endLine: el.endLine,
        parentId: parentVisibleId,
        signature: `<${elLabel}>${el.classes.length ? ` (${el.classes.length} class${el.classes.length === 1 ? "" : "es"})` : ""}`,
        docstring: metaNotes.join(" · ") || `HTML <${el.tag}> element`,
        webDetails,
      });

      callables.push({
        id: elId,
        kind: "html_element",
        name: `<${elLabel}>`,
        qualname: `<${elLabel}>`,
        line: el.line,
        endLine: el.endLine,
        selectionColumn: el.column,
        parentId: parentVisibleId || parentElId || null,
        signature: `<${elLabel}>`,
        webDetails,
      });

      const elSteps = [];
      for (const mr of matchedRules.slice(0, 16)) {
        elSteps.push({
          kind: "style_match",
          status: "resolved",
          line: el.line,
          column: el.column,
          label: `${mr.selector} (${mr.certainty})`,
          targetDefId: mr.ruleId,
          targetFile: mr.sourceFile,
          targetLine: mr.line,
          targetColumn: mr.column,
          targetName: mr.selector,
          detail: [
            `Specificity ${formatSpecificity(mr.specificity)}`,
            mr.declPreview || "",
            ...mr.caveats,
          ]
            .filter(Boolean)
            .join(" · "),
        });
      }
      definitionsOut.push({
        id: elId,
        file: htmlRel,
        language: "html",
        kind: "html_element",
        name: `<${elLabel}>`,
        qualname: `<${elLabel}>`,
        line: el.line,
        endLine: el.endLine,
        selectionColumn: el.column,
        parentId: parentVisibleId || parentElId || null,
        steps: elSteps,
      });

      // Internal style edges from linked stylesheet input or <style> block to element chip
      const seenSrcTarget = new Set();
      for (const mr of matchedRules) {
        if (internalEdges.length >= MAX_INTERNAL_STYLE_EDGES) {
          edgesCapped = true;
          break;
        }
        const srcId = mr.isInlineStyleBlock ? mr.styleBlockId : mr.rootLinkId;
        if (!srcId) continue;
        const k = `${srcId}->${elId}:${mr.selector}`;
        if (seenSrcTarget.has(k)) continue;
        seenSrcTarget.add(k);
        internalEdges.push({
          source: srcId,
          target: elId,
          kind: "style_match",
          label: mr.selector,
          status: "resolved",
          line: mr.line,
          column: mr.column,
          detail: `${mr.sourceFile}:L${mr.line}:${mr.column} matches <${elLabel}> (${mr.certainty}${mr.caveats.length ? `: ${mr.caveats.join("; ")}` : ""})`,
        });
      }
    }

    // Add HTML navigation links to outputs + docSteps
    const outputs = [];
    const seenNavTargets = new Set();
    for (const nav of hInfo.navLinks) {
      if (nav.status === "resolved" && nav.targetFile) {
        docSteps.push({
          kind: "navigation",
          status: "resolved",
          line: nav.line,
          column: nav.column,
          label: `nav: ${nav.targetFile}`,
          targetDefId: nav.targetFile.endsWith(".css") ? `web:css:${nav.targetFile}` : `web:doc:${nav.targetFile}`,
          targetFile: nav.targetFile,
          targetLine: 1,
          targetColumn: 1,
          targetName: nav.targetFile,
          detail: nav.detail,
        });
        if (!seenNavTargets.has(nav.targetFile)) {
          seenNavTargets.add(nav.targetFile);
          const outId = `out:nav:${htmlRel}->${nav.targetFile}`;
          outputs.push({
            id: outId,
            kind: "output_nav",
            name: path.posix.basename(nav.targetFile),
            symbolKind: "navigation",
            targetFile: nav.targetFile,
            line: nav.line,
            column: nav.column,
            consumers: [nav.targetFile],
            label: `nav -> ${nav.targetFile}`,
            detail: nav.detail,
          });
        }
      } else if (nav.status === "unresolved" || nav.status === "dynamic") {
        // Keep unresolved/dynamic navigation in outputs/inputs with clear status (never white '?' unknown call!)
        outputs.push({
          id: `out:nav:${htmlRel}:L${nav.line}:${outputs.length}`,
          kind: "output_nav",
          name: nav.rawTarget,
          symbolKind: nav.status === "dynamic" ? "dynamic nav" : "missing target",
          status: nav.status,
          line: nav.line,
          column: nav.column,
          consumers: [],
          label: nav.rawTarget,
          detail: nav.detail,
        });
      }
    }

    // Add top-level structural elements to docSteps so HTML page expands cleanly in Hierarchy (paged by hierPageSize)
    for (const comp of components) {
      if (comp.kind === "html_element" && !comp.parentId) {
        docSteps.push({
          kind: "html_element",
          status: "resolved",
          line: comp.line,
          column: comp.column,
          label: comp.name,
          targetDefId: comp.id,
          targetFile: htmlRel,
          targetLine: comp.line,
          targetColumn: comp.column,
          targetName: comp.name,
        });
      }
    }

    definitionsOut.push({
      id: docDefId,
      file: htmlRel,
      language: "html",
      kind: "html_document",
      name: path.posix.basename(htmlRel),
      qualname: htmlRel,
      line: 1,
      endLine: hInfo.lineCount || 1,
      selectionColumn: 1,
      steps: docSteps,
    });

    if (p.hasDoctype || p.hasHtmlTag || p.hasBodyTag || hInfo.stylesheetLinks.length > 0 || hInfo.navLinks.length > 0) {
      entrySeeds.push({
        defId: docDefId,
        file: htmlRel,
        line: 1,
        entryKind: "html_document",
        label: `${htmlRel} (HTML Page)`,
      });
    }

    const totalMatchesInFile = hInfo.elementMatchedRules.reduce((sum, list) => sum + list.length, 0);
    const unavailableStylesheets = hInfo.stylesheetLinks.filter((l) => l.status === "unresolved" || l.status === "external" || l.status === "dynamic");
    const allHtmlResourceItems = [
      ...hInfo.stylesheetLinks.map((l) => ({ kind: "stylesheet", rawTarget: l.rawTarget, targetFile: l.targetFile, status: l.status, line: l.line, column: l.column, providerVerified: Boolean(l.providerVerified) })),
      ...hInfo.navLinks.map((n) => ({ kind: "navigation", rawTarget: n.rawTarget, targetFile: n.targetFile, status: n.status, line: n.line, column: n.column, providerVerified: Boolean(n.providerVerified) })),
      ...hInfo.scriptRefs.map((s) => ({ kind: "script", rawTarget: s.rawTarget, targetFile: s.targetFile, status: s.status, line: s.line, column: s.column, providerVerified: Boolean(s.providerVerified) })),
      ...(hInfo.resourceRefs || []).map((r) => ({ kind: r.kind, rawTarget: r.rawTarget, targetFile: r.targetFile, status: r.status, line: r.line, column: r.column, providerVerified: Boolean(r.providerVerified) })),
      ...(hInfo.providerDocLinks || []),
    ];
    const htmlResourceCoverage = {
      total: allHtmlResourceItems.length,
      resolvedLocal: allHtmlResourceItems.filter((i) => i.status === "resolved").length,
      missingLocal: allHtmlResourceItems.filter((i) => i.status === "unresolved").length,
      external: allHtmlResourceItems.filter((i) => i.status === "external").length,
      dynamic: allHtmlResourceItems.filter((i) => i.status === "dynamic").length,
      providerLinks: hInfo.providerLinksCount || 0,
      items: allHtmlResourceItems.slice(0, 64),
    };

    filesOutput.push({
      id: htmlRel,
      path: htmlRel,
      name: path.posix.basename(htmlRel),
      language: "html",
      module: htmlRel,
      lineCount: hInfo.lineCount,
      docstring: `${p.elements.length} element(s) · ${hInfo.stylesheetLinks.length} stylesheet link(s) · ${totalMatchesInFile} CSS match(es)`,
      parseError: null,
      metrics: {
        classes: p.styleBlocks.length,
        functions: components.length,
        imports: hInfo.stylesheetLinks.length,
        externalImports: hInfo.stylesheetLinks.filter((i) => i.status === "external").length + hInfo.scriptRefs.filter((s) => s.status === "external").length,
        unresolvedImports: hInfo.stylesheetLinks.filter((i) => i.status === "unresolved").length + hInfo.navLinks.filter((n) => n.status === "unresolved").length,
        dynamicRefs: hInfo.stylesheetLinks.filter((i) => i.status === "dynamic").length + hInfo.navLinks.filter((n) => n.status === "dynamic").length,
        unresolvedRefs: 0,
        diagnosticCount: 0,
        outputs: outputs.length,
        elements: p.elements.length,
        styleBlocks: p.styleBlocks.length,
        inlineStyles: p.inlineStyles.length,
        stylesheets: hInfo.stylesheetLinks.length,
        navLinks: hInfo.navLinks.length,
        matchedSelectors: totalMatchesInFile,
        templateElements: p.elements.filter((e) => e.hasTemplateAttr).length,
        localResourcesResolved: htmlResourceCoverage.resolvedLocal,
        localResourcesMissing: htmlResourceCoverage.missingLocal,
      },
      diagnostics: [],
      unknownCalls: [],
      incomingFiles: Array.from(incomingByFile.get(htmlRel) || []).sort(),
      entryInfo: {
        kind: p.hasDoctype || p.hasHtmlTag ? "html_document" : "html_fragment",
        entryLine: 1,
      },
      callables,
      internal: { inputs, components, outputs, edges: internalEdges },
      webMeta: {
        ext: path.posix.extname(htmlRel).toLowerCase(),
        pageSize: HTML_PAGE_SIZE,
        totalComponents: components.length,
        elementsCapped: p.elementsCapped,
        parseCapLimit: p.elementsCapLimit,
        totalParsed: p.elements.length,
        totalSeen: p.totalElementsSeen,
        truncatedAtLine: p.truncatedAtLine,
        edgesCapped,
        propagationCapped: hInfo.propagationCapped,
        importCycles: hInfo.importCycles,
        unavailableStylesheets: unavailableStylesheets.map((u) => ({ rawTarget: u.rawTarget, status: u.status, line: u.line, detail: u.detail })),
        reachableCss: hInfo.reachableCssOrder.map((r) => r.cssFile),
        providerSymbolsCount: hInfo.providerSymbolsCount || 0,
        providerLinksCount: hInfo.providerLinksCount || 0,
        resourceCoverage: htmlResourceCoverage,
      },
    });
  }

  for (const [cssRel, cInfo] of cssInfos.entries()) {
    const inputs = cInfo.imports.map((imp) => ({
      id: imp.id,
      kind: "input_import",
      webKind: "css_import",
      name: path.posix.basename(imp.targetFile || imp.rawTarget) || imp.rawTarget,
      module: imp.rawTarget,
      symbol: null,
      label: imp.form === "url" ? `@import url("${imp.rawTarget}")` : `@import "${imp.rawTarget}"`,
      targetFile: imp.targetFile,
      status: imp.status,
      broken: false,
      line: imp.line,
      column: imp.column,
      detail: `${imp.detail}${imp.condition ? ` (${imp.condition})` : ""}`,
    }));

    const components = [];
    const callables = [];
    const internalEdges = [];
    const cssDocDefId = `web:css:${cssRel}`;
    const cssDocSteps = [];

    for (const imp of cInfo.imports) {
      if (imp.status === "resolved" && imp.targetFile) {
        cssDocSteps.push({
          kind: "css_import",
          status: "resolved",
          line: imp.line,
          column: imp.column,
          label: `@import: ${imp.targetFile}`,
          targetDefId: `web:css:${imp.targetFile}`,
          targetFile: imp.targetFile,
          targetLine: 1,
          targetColumn: 1,
          targetName: imp.targetFile,
          detail: imp.detail,
        });
      }
    }

    const linkedHtmlList = Array.from(cInfo.linkedByHtml).sort();
    const outputs = linkedHtmlList.map((hRel) => {
      const matchCount = cInfo.rules.reduce(
        (sum, r) => sum + r.matchedElements.filter((m) => m.htmlFile === hRel).length,
        0
      );
      return {
        id: `out:styled:${cssRel}->${hRel}`,
        kind: "output_styled",
        name: path.posix.basename(hRel),
        symbolKind: "styled document",
        targetFile: hRel,
        line: 1,
        column: 1,
        consumers: [hRel],
        label: `styles ${hRel} (${matchCount})`,
        detail: `${matchCount} proven selector match(es) in ${hRel}`,
      };
    });

    const outIdByHtml = new Map(outputs.map((o) => [o.targetFile, o.id]));

    let cssEdgesCapped = false;
    for (let idx = 0; idx < cInfo.rules.length; idx += 1) {
      const rule = cInfo.rules[idx];
      const matchCount = rule.matchedElements.length;
      const condNote = rule.conditionalContexts.length > 0 ? rule.conditionalContexts.join(" · ") : "";
      const declSummary = rule.declarations.slice(0, 3).map((d) => `${d.prop}: ${d.value}`).join("; ");

      const webDetails = {
        selectorText: rule.selectorText,
        atRuleContext: rule.atRuleContext,
        conditionalContexts: rule.conditionalContexts,
        isNestedRule: rule.isNestedRule,
        specificity: rule.selectors[0]?.specificity || [0, 0, 0],
        declarations: rule.declarations,
        matchedElements: rule.matchedElements,
        linkedHtmlCount: linkedHtmlList.length,
        column: rule.column,
        endColumn: rule.endColumn,
      };

      const metaParts = [];
      if (condNote) metaParts.push(condNote);
      if (linkedHtmlList.length === 0) metaParts.push("not linked by scanned HTML");
      else metaParts.push(`${matchCount} matched el${matchCount === 1 ? "" : "s"}`);

      components.push({
        id: rule.id,
        kind: "css_rule",
        name: rule.selectorText,
        line: rule.line,
        column: rule.column,
        endLine: rule.endLine,
        signature: `${rule.selectorText} { ${declSummary || "..."} }`,
        docstring: metaParts.join(" · "),
        webDetails,
      });

      callables.push({
        id: rule.id,
        kind: "css_rule",
        name: rule.selectorText,
        qualname: rule.selectorText,
        line: rule.line,
        endLine: rule.endLine,
        selectionColumn: rule.column,
        signature: rule.selectorText,
        webDetails,
      });

      const ruleSteps = rule.matchedElements.slice(0, 16).map((me) => ({
        kind: "style_match",
        status: "resolved",
        line: rule.line,
        column: rule.column,
        label: `<${me.elementLabel}> (${me.certainty})`,
        targetDefId: me.elementId,
        targetFile: me.htmlFile,
        targetLine: me.line,
        targetColumn: me.column,
        targetName: `<${me.elementLabel}>`,
        detail: me.caveats.length > 0 ? me.caveats.join("; ") : "Direct static match",
      }));

      definitionsOut.push({
        id: rule.id,
        file: cssRel,
        language: "css",
        kind: "css_rule",
        name: rule.selectorText,
        qualname: rule.selectorText,
        line: rule.line,
        endLine: rule.endLine,
        selectionColumn: rule.column,
        steps: ruleSteps,
      });

      cssDocSteps.push({
        kind: "css_rule",
        status: "resolved",
        line: rule.line,
        column: rule.column,
        label: rule.selectorText,
        targetDefId: rule.id,
        targetFile: cssRel,
        targetLine: rule.line,
        targetColumn: rule.column,
        targetName: rule.selectorText,
      });

      const linkedHtmlForRule = new Set(rule.matchedElements.map((m) => m.htmlFile));
      for (const hRel of linkedHtmlForRule) {
        if (internalEdges.length >= MAX_INTERNAL_STYLE_EDGES) {
          cssEdgesCapped = true;
          break;
        }
        const outId = outIdByHtml.get(hRel);
        if (!outId) continue;
        internalEdges.push({
          source: rule.id,
          target: outId,
          kind: "style_match",
          label: `${rule.selectorText}`,
          status: "resolved",
          line: rule.line,
          column: rule.column,
          detail: `Styles element(s) in ${hRel}`,
        });
      }
    }

    // Add conditional at-rules
    for (let aIdx = 0; aIdx < cInfo.atRules.length; aIdx += 1) {
      const ar = cInfo.atRules[aIdx];
      if (!ar.isConditional) continue;
      const arId = `css:at:${cssRel}:${ar.line}:${ar.column}:${aIdx}`;
      components.push({
        id: arId,
        kind: "css_atrule",
        name: ar.fullHeader,
        line: ar.line,
        column: ar.column,
        endLine: ar.endLine,
        signature: ar.fullHeader,
        docstring: "Conditional CSS at-rule block",
        webDetails: { atRule: ar },
      });
    }

    definitionsOut.push({
      id: cssDocDefId,
      file: cssRel,
      language: "css",
      kind: "css_stylesheet",
      name: path.posix.basename(cssRel),
      qualname: cssRel,
      line: 1,
      endLine: cInfo.lineCount || 1,
      selectionColumn: 1,
      steps: cssDocSteps,
    });

    const totalRuleMatches = cInfo.rules.reduce((sum, r) => sum + r.matchedElements.length, 0);
    const matchedRulesCount = cInfo.rules.filter((r) => r.matchedElements.length > 0).length;
    const conditionalRulesCount = cInfo.rules.filter((r) => r.conditionalContexts.length > 0).length;
    const selectorCoverage = {
      totalRules: cInfo.rules.length,
      matchedRules: matchedRulesCount,
      unmatchedRules: Math.max(0, cInfo.rules.length - matchedRulesCount),
      conditionalRules: conditionalRulesCount,
      linkedHtmlCount: linkedHtmlList.length,
      coverageRatio: linkedHtmlList.length > 0 && cInfo.rules.length > 0
        ? Number((matchedRulesCount / cInfo.rules.length).toFixed(3))
        : null,
      providerSymbols: cInfo.providerSymbolsCount || 0,
      providerLinks: cInfo.providerLinksCount || 0,
    };
    const allCssResourceItems = [
      ...cInfo.imports.map((i) => ({ kind: "css_import", rawTarget: i.rawTarget, targetFile: i.targetFile, status: i.status, line: i.line, column: i.column, providerVerified: Boolean(i.providerVerified) })),
      ...(cInfo.assetUrls || []).map((a) => ({ kind: a.kind, rawTarget: a.rawTarget, targetFile: a.targetFile, status: a.status, line: a.line, column: a.column, providerVerified: Boolean(a.providerVerified) })),
      ...(cInfo.providerDocLinks || []),
    ];
    const cssResourceCoverage = {
      total: allCssResourceItems.length,
      resolvedLocal: allCssResourceItems.filter((i) => i.status === "resolved").length,
      missingLocal: allCssResourceItems.filter((i) => i.status === "unresolved").length,
      external: allCssResourceItems.filter((i) => i.status === "external").length,
      dynamic: allCssResourceItems.filter((i) => i.status === "dynamic").length,
      providerLinks: cInfo.providerLinksCount || 0,
      items: allCssResourceItems.slice(0, 64),
    };

    filesOutput.push({
      id: cssRel,
      path: cssRel,
      name: path.posix.basename(cssRel),
      language: "css",
      module: cssRel,
      lineCount: cInfo.lineCount,
      docstring: `${cInfo.rules.length} rule(s) · ${cInfo.imports.length} @import(s) · ${totalRuleMatches} proven element match(es)`,
      parseError: null,
      metrics: {
        classes: cInfo.atRules.length,
        functions: cInfo.rules.length,
        imports: cInfo.imports.length,
        externalImports: cInfo.imports.filter((i) => i.status === "external").length,
        unresolvedImports: cInfo.imports.filter((i) => i.status === "unresolved").length,
        dynamicRefs: cInfo.imports.filter((i) => i.status === "dynamic").length,
        unresolvedRefs: 0,
        diagnosticCount: 0,
        outputs: outputs.length,
        rules: cInfo.rules.length,
        atRules: cInfo.atRules.length,
        matchedElements: totalRuleMatches,
        linkedByHtml: linkedHtmlList.length,
        matchedRules: matchedRulesCount,
        localResourcesResolved: cssResourceCoverage.resolvedLocal,
        localResourcesMissing: cssResourceCoverage.missingLocal,
      },
      diagnostics: [],
      unknownCalls: [],
      incomingFiles: Array.from(incomingByFile.get(cssRel) || []).sort(),
      entryInfo: { kind: "css_stylesheet", entryLine: 1 },
      callables,
      internal: { inputs, components, outputs, edges: internalEdges },
      webMeta: {
        ext: path.posix.extname(cssRel).toLowerCase(),
        pageSize: CSS_PAGE_SIZE,
        totalComponents: components.length,
        rulesCapped: cInfo.rulesCapped,
        parseCapLimit: cInfo.rulesCapLimit,
        totalParsed: cInfo.rules.length,
        totalSeen: cInfo.totalRulesSeen,
        truncatedAtLine: cInfo.truncatedAtLine,
        edgesCapped: cssEdgesCapped,
        importCycles: cInfo.importCycles,
        linkedByHtml: linkedHtmlList,
        providerSymbolsCount: cInfo.providerSymbolsCount || 0,
        providerLinksCount: cInfo.providerLinksCount || 0,
        selectorCoverage,
        resourceCoverage: cssResourceCoverage,
      },
    });
  }

  filesOutput.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const workspaceEdges = Array.from(wsEdgeBuckets.values())
    .map((b) => {
      const preview = b.symbols.slice(0, 3).join(", ") + (b.symbols.length > 3 ? ` +${b.symbols.length - 3}` : "");
      const prefix = b.kind === "stylesheet" ? "style" : b.kind === "navigation" ? "nav" : "@import";
      return {
        ...b,
        label: preview ? `${prefix}: ${preview}` : prefix,
        lines: b.lines.sort((a, c) => a - c),
      };
    })
    .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));

  entrySeeds.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.defId.localeCompare(b.defId));

  const languages = [];
  if (htmlInfos.size > 0 || sortedHtml.length > 0) languages.push("html");
  if (cssInfos.size > 0 || sortedCss.length > 0) languages.push("css");

  const providerNotices = [];
  const partialReasons = [];
  if (options.truncated) partialReasons.push(`file cap (${filesOutput.length}/${options.totalDiscoveredFiles || filesOutput.length})`);
  if (oversizedFiles.length > 0) partialReasons.push(`${oversizedFiles.length} oversized web file(s) skipped (>${Math.round(maxReadBytes / 1024)} KiB)`);
  const htmlParseCappedFiles = filesOutput.filter((f) => f.language === "html" && f.webMeta?.elementsCapped);
  const cssParseCappedFiles = filesOutput.filter((f) => f.language === "css" && f.webMeta?.rulesCapped);
  const edgeCappedFiles = filesOutput.filter((f) => f.webMeta?.edgesCapped);
  const propagationCappedFiles = filesOutput.filter((f) => f.language === "html" && f.webMeta?.propagationCapped);
  const formatFilePreview = (arr) => {
    const names = arr.slice(0, 3).map((f) => f.id);
    return arr.length > 3 ? `${names.join(", ")} (+${arr.length - 3} more)` : names.join(", ");
  };
  if (htmlParseCappedFiles.length > 0) {
    partialReasons.push(`HTML element parse cap reached on ${htmlParseCappedFiles.length} file(s) (${formatFilePreview(htmlParseCappedFiles)})`);
  }
  if (cssParseCappedFiles.length > 0) {
    partialReasons.push(`CSS rule parse cap reached on ${cssParseCappedFiles.length} file(s) (${formatFilePreview(cssParseCappedFiles)})`);
  }
  if (edgeCappedFiles.length > 0) {
    partialReasons.push(`internal style wire cap (${MAX_INTERNAL_STYLE_EDGES}) reached on ${edgeCappedFiles.length} file(s) (${formatFilePreview(edgeCappedFiles)})`);
  }
  if (propagationCappedFiles.length > 0) {
    partialReasons.push(`CSS propagation limit (${maxReachableCssPerPage}) reached on ${propagationCappedFiles.length} page(s) (${formatFilePreview(propagationCappedFiles)})`);
  }
  const cssCycleFiles = [...cssInfos.values()].filter((x) => (x.importCycles || []).length > 0);
  const affectedHtmlPages = [...htmlInfos.values()].filter((x) => (x.importCycles || []).length > 0);
  if (cssCycleFiles.length > 0 || affectedHtmlPages.length > 0) {
    const cssPart = cssCycleFiles.length > 0
      ? `${cssCycleFiles.length} stylesheet${cssCycleFiles.length === 1 ? "" : "s"} in cycle`
      : "";
    const htmlPart = affectedHtmlPages.length > 0
      ? `${affectedHtmlPages.length} affected HTML page${affectedHtmlPages.length === 1 ? "" : "s"}`
      : "";
    const detailParts = [cssPart, htmlPart].filter(Boolean).join(", ");
    partialReasons.push(`CSS @import cycle detected (${detailParts}; cycle stopped safely)`);
  }
  if (partialReasons.length > 0) {
    providerNotices.push({
      level: "info",
      language: languages.length === 1 ? languages[0] : "web",
      state: "partial",
      message: `Web static analysis notice: ${partialReasons.join("; ")}.`,
      canRetry: false,
    });
  }

  // Release intermediate parse trees/maps before returning
  htmlInfos.clear();
  cssInfos.clear();

  const htmlElementsCappedEntries = htmlParseCappedFiles.map((f) => ({
    file: f.id,
    parsed: f.webMeta.totalParsed,
    seen: f.webMeta.totalSeen,
    limit: f.webMeta.parseCapLimit,
    truncatedAtLine: f.webMeta.truncatedAtLine,
  }));
  const cssRulesCappedEntries = cssParseCappedFiles.map((f) => ({
    file: f.id,
    parsed: f.webMeta.totalParsed,
    seen: f.webMeta.totalSeen,
    limit: f.webMeta.parseCapLimit,
    truncatedAtLine: f.webMeta.truncatedAtLine,
  }));
  const defsTruncatedFiles = Array.from(new Set([...htmlParseCappedFiles, ...cssParseCappedFiles].map((f) => f.id))).sort();

  return {
    schemaVersion: "1.4.0",
    analysisMode: languages.length === 2 ? "web-static" : languages[0] === "html" ? "html-static" : "css-static",
    analysisProfile: "full",
    executedTargetCode: false,
    languages,
    webStatus: {
      state: "ready",
      htmlProviderSymbolsFiles,
      htmlProviderLinksFiles,
      cssProviderSymbolsFiles,
      cssProviderLinksFiles,
      resolvedLocalResources: filesOutput.reduce((s, f) => s + (f.metrics?.localResourcesResolved || 0), 0),
      missingLocalResources: filesOutput.reduce((s, f) => s + (f.metrics?.localResourcesMissing || 0), 0),
    },
    providerNotices,
    workspaceRoot: root,
    truncated: Boolean(options.truncated),
    maxFiles: options.maxFiles || filesOutput.length,
    totalDiscoveredFiles: options.totalDiscoveredFiles || filesOutput.length,
    caps: {
      filesTruncated: Boolean(options.truncated),
      defsTruncated: defsTruncatedFiles.length > 0,
      defsTruncatedFiles,
      htmlElementsCappedFiles: htmlElementsCappedEntries,
      cssRulesCappedFiles: cssRulesCappedEntries,
      webEdgesCappedFiles: edgeCappedFiles.map((f) => ({ file: f.id, limit: MAX_INTERNAL_STYLE_EDGES })),
      webPropagationCappedFiles: propagationCappedFiles.map((f) => ({ file: f.id, limit: maxReachableCssPerPage })),
      oversizedFiles,
    },
    summary: {
      fileCount: filesOutput.length,
      totalDiscoveredFiles: options.totalDiscoveredFiles || filesOutput.length,
      workspaceEdgeCount: workspaceEdges.length,
      parseErrors: 0,
      dynamicRefCount: filesOutput.reduce((s, f) => s + (f.metrics?.dynamicRefs || 0), 0),
      unresolvedRefCount: filesOutput.reduce((s, f) => s + (f.metrics?.unresolvedImports || 0), 0),
      diagnosticCount: 0,
      dataFlowNodes: 0,
      dataFlowEdges: 0,
      definitionCount: definitionsOut.length,
      entrySeedCount: entrySeeds.length,
    },
    files: filesOutput,
    workspaceEdges,
    hierarchy: {
      definitions: definitionsOut,
      entrySeeds,
      defsTruncated: defsTruncatedFiles.length > 0,
    },
    diagnostics: [],
    dataFlow: { nodes: [], edges: [], stats: { nodeCount: 0, edgeCount: 0 } },
  };
}

/**
 * Bounded on-demand inspection for a single HTML or CSS file (e.g. omitted by file cap
 * or truncated by element/rule parse cap) without re-scanning the entire workspace.
 */
async function inspectSingleWebFile(workspaceRoot, relPath, options = {}) {
  const root = path.resolve(workspaceRoot);
  const normRel = String(relPath || "").replace(/\\/g, "/");
  if (!isSafeWorkspaceRegularFile(root, normRel)) {
    return { error: `Refused to inspect unsafe or missing file: ${relPath}` };
  }
  const ext = path.posix.extname(normRel).toLowerCase();
  const isHtml = ext === ".html" || ext === ".htm";
  const isCss = ext === ".css";
  if (!isHtml && !isCss) {
    return { error: `Not a supported web file: ${relPath}` };
  }
  const maxHtmlElements = Number.isInteger(options.maxHtmlElements) && options.maxHtmlElements > 0
    ? Math.min(options.maxHtmlElements, 16000)
    : 12000;
  const maxCssRules = Number.isInteger(options.maxCssRules) && options.maxCssRules > 0
    ? Math.min(options.maxCssRules, 16000)
    : 12000;
  const extraCssFiles = Array.isArray(options.linkedCssFiles) ? options.linkedCssFiles.slice(0, 32) : [];

  const graph = await analyzeWebWorkspace(
    root,
    isHtml ? [normRel] : [],
    isCss ? [normRel] : extraCssFiles,
    {
      maxHtmlElements,
      maxCssRules,
      maxReadBytes: options.maxReadBytes,
      shouldCancel: options.shouldCancel,
    }
  );
  const targetFile = (graph.files || []).find((f) => f.id === normRel) || null;
  if (!targetFile) {
    return { error: `Could not read ${normRel}` };
  }
  const definitions = (graph.hierarchy?.definitions || []).filter((d) => d.file === normRel);
  return {
    fileId: normRel,
    detailLoaded: true,
    file: targetFile,
    definitions,
    caps: graph.caps,
  };
}

module.exports = {
  analyzeWebWorkspace,
  inspectSingleWebFile,
  resolveWebReference,
  formatElementLabel,
};
