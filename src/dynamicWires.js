const { collectJsWires } = require("./dynamicWiresJs");

// Project evidence only after provider gating and linking. Site columns keep
// separate calls on the same source line independent.
function addDynamicWires(graph, root, options = {}) {
  if (!graph || !Array.isArray(graph.files)) return graph;
  const defs = graph.hierarchy?.definitions || [];
  const files = new Map(graph.files.map(f => [f.id, f]));
  const byId = new Map(defs.map(d => [d.id, d]));
  const byLocation = new Map();
  for (const d of defs) {
    if (!["function", "method", "nested_function", "constructor"].includes(d.kind)) continue;
    const key = d.file + "\0" + d.line;
    if (!byLocation.has(key)) byLocation.set(key, []);
    byLocation.get(key).push(d);
  }
  const at = (file, line) => {
    const list = byLocation.get(file + "\0" + line);
    return list?.length === 1 ? list[0] : null;
  };
  function chip(file, def) {
    const comps = files.get(file)?.internal?.components || [];
    if (!def) return comps.find(c => c.kind === "entrypoint")?.id || null;
    const ids = new Set(comps.map(c => c.id));
    return [def.id, def.parentId, def.ownerClass].find(id => ids.has(id)) || null;
  }
  const evidence = [...(graph.dynamicWireEvidence || []), ...collectJsWires(root, graph.files, defs, options)];
  function providerSteps(owner, steps) {
    for (const step of steps || []) {
      for (const id of step.candidateDefIds || []) {
        const d = byId.get(id);
        if (d) evidence.push({ sourceFile: owner.file, sourceId: owner.id, ownerLine: owner.line,
          line: step.line, column: step.column, targetFile: d.file, targetLine: d.line,
          targetId: id, partial: step.candidatePartial });
      }
      for (const branch of step.branches || []) providerSteps(owner, branch.steps);
      if (step.steps) providerSteps(owner, step.steps);
    }
  }
  for (const d of defs) providerSteps(d, d.steps);

  const changed = new Map(), ws = [...(graph.workspaceEdges || [])], sites = new Map();
  const lineKey = (file, source, line) => JSON.stringify([file, source, line]);
  for (const e of evidence) {
    const src = e.sourceId ? byId.get(e.sourceId) : e.ownerLine ? at(e.sourceFile, e.ownerLine) : null;
    const dst = e.targetId ? byId.get(e.targetId) : at(e.targetFile, e.targetLine);
    if ((e.ownerLine && !src) || !dst || !files.has(e.sourceFile) || !files.has(e.targetFile)) continue;
    const source = chip(e.sourceFile, src), target = chip(e.targetFile, dst);
    if (!source || !target) continue;
    const column = e.column || 0;
    const siteId = JSON.stringify([e.sourceFile, source, e.line, column]);
    if (!sites.has(siteId)) sites.set(siteId, { file: e.sourceFile, source, owner: src?.id, line: e.line,
      column, ids: new Set(), expressions: new Set(), evidence: new Set(), partial: false, direct: false });
    const site = sites.get(siteId);
    site.ids.add(dst.id);
    if (e.expression) site.expressions.add(e.expression);
    if (e.evidence) site.evidence.add(e.evidence);
    site.partial ||= Boolean(e.partial);
    site.direct ||= Boolean(e.direct);
  }
  if (!sites.size) return graph;

  const sitesByLine = new Map();
  for (const s of sites.values()) {
    // Multiple targets at a site cannot establish a direct call.
    s.direct = s.direct && s.ids.size === 1 && !s.partial;
    for (const id of s.ids) {
      const dst = byId.get(id), target = chip(dst.file, dst), label = dst.qualname || dst.name;
      const detail = s.direct ? `Calls ${label} (${dst.file}:${dst.line}).` :
        `Dynamic call may target ${label} (${dst.file}:${dst.line}). Runtime selection is unknown.`;
      const provenance = [...s.evidence].join("; ") || [...s.expressions].join(", ");
      const common = { id: `site:${s.file}:${s.line}:${s.column}:${id}`,
        kind: s.direct ? "call" : "dynamic_call", status: s.direct ? "resolved" : "dynamic",
        label, line: s.line, column: s.column, sourceDefId: s.owner, targetFile: dst.file,
        targetLine: dst.line, targetDefId: id, detail: detail + (provenance ? " " + provenance : ""), partial: s.partial };
      if (!changed.has(s.file)) changed.set(s.file, [...(files.get(s.file).internal?.edges || [])]);
      if (s.file === dst.file) changed.get(s.file).push({ ...common, source: s.source, target });
      else ws.push({ ...common, source: s.file, target: dst.file, symbols: [label], lines: [s.line] });
    }
    const key = lineKey(s.file, s.source, s.line);
    if (!sitesByLine.has(key)) sitesByLine.set(key, []);
    sitesByLine.get(key).push(s);
  }
  function matchingSite(file, owner, line, column, expression) {
    const list = sitesByLine.get(lineKey(file, owner, line)) || [];
    if (expression) {
      const matches = list.filter(s => [...s.expressions].some(x =>
        normalize(expression) === normalize(x) || normalize(expression).startsWith(normalize(x) + "(")));
      if (matches.length === 1) return matches[0];
    }
    return list.find(s => column && s.column === column) ||
      (list.length === 1 && (!column || !list[0].column) ? list[0] : null);
  }
  const normalize = value => String(value || "").replace(/^(dynamic call|unresolved call):\s*/i, "")
    .replace(/\(\)$/, "").replace(/\s+/g, "").replace(/'/g, '"');
  function annotateCallable(owner, steps) {
    const d = byId.get(owner);
    if (!d) return steps;
    return (steps || []).map(s => {
      const copy = { ...s };
      if (s.branches) copy.branches = s.branches.map(b => ({ ...b, steps: annotateCallable(owner, b.steps) }));
      if (s.steps) copy.steps = annotateCallable(owner, s.steps);
      if (s.kind !== "call") return copy;
      const source = chip(d.file, d);
      const list = sitesByLine.get(lineKey(d.file, source, s.line)) || [];
      const expr = normalize(s.expr);
      const exact = list.filter(site => [...site.expressions].some(x =>
        expr === normalize(x) || expr.startsWith(normalize(x) + "(")));
      const site = exact.length === 1 ? exact[0] : !s.expr ? matchingSite(d.file, source, s.line, s.column) : null;
      if (!site) return copy;
      const target = site.direct ? byId.get([...site.ids][0]) : null;
      copy.op = site.direct ? "call" : "dynamic_call";
      copy.call = { ...s.call, status: site.direct ? "resolved" : "dynamic",
        target: target ? target.qualname || target.name : s.call?.target || s.expr,
        targetCallableId: target?.id || null, targetFile: target?.file || null,
        targetLine: target?.line || null, targetColumn: target?.selectionColumn || null };
        if (!site.direct) {
          copy.call.candidateDefIds = [...site.ids];
          copy.call.detail = [...site.evidence].join("; ") || "Source-backed callable candidates. Runtime selection is unknown.";
        }
      return copy;
    });
  }
  const removedUnknowns = new Map(), removedCounts = new Map(), dynamicDeltas = new Map();
  let removedUnresolved = 0, dynamicDelta = 0;
  for (const [file, edges] of changed) {
    const unknowns = files.get(file).unknownCalls || [];
    const removed = new Set();
    let converted = 0;
    for (const u of unknowns) {
      const site = matchingSite(file, u.ownerId || u.ownerCallableId, u.line, u.column, u.expression);
      if (site && !site.partial) {
        removed.add(u.id);
        if (u.category === "unresolved") {
          removedUnresolved++;
          if (!site.direct) converted++;
        }
      }
    }
    removedUnknowns.set(file, removed);
    removedCounts.set(file, unknowns.filter(u => removed.has(u.id) && u.category === "unresolved").length);
    const directDynamic = [...sites.values()].filter(s => s.file === file && s.direct &&
      edges.some(e => e.kind === "dynamic" && e.source === s.source && e.line === s.line &&
        ([...s.expressions].some(x => normalize(x) === normalize(e.label)) ||
         unknowns.some(u => removed.has(u.id) && u.category === "dynamic" &&
           matchingSite(file, u.ownerId || u.ownerCallableId, u.line, u.column, u.expression) === s)))).length;
    const delta = Math.max(-(files.get(file).metrics?.dynamicRefs || 0), converted - directDynamic);
    dynamicDeltas.set(file, delta);
    dynamicDelta += delta;
    changed.set(file, edges.filter(e => {
      if (!["dynamic", "unresolved"].includes(e.kind)) return true;
      const list = sitesByLine.get(lineKey(file, e.source, e.line)) || [];
      const exact = list.filter(s => [...s.expressions].some(x => normalize(x) === normalize(e.label)));
      if (exact.length === 1) return exact[0].partial;
      if (!list.length || list.some(s => s.partial)) return true;
      const uk = unknowns.filter(u => (u.ownerId || u.ownerCallableId) === e.source && u.line === e.line);
      // Without a column on legacy edges, remove only if all corresponding
      // unknown records were accounted for.
      return uk.length ? !uk.every(u => removed.has(u.id)) : list.length !== 1;
    }));
  }
  function annotate(owner, steps) {
    return (steps || []).map(s => {
      const copy = { ...s };
      if (s.branches) copy.branches = s.branches.map(b => ({ ...b, steps: annotate(owner, b.steps) }));
      if (s.steps) copy.steps = annotate(owner, s.steps);
      if (s.kind !== "call" || !["dynamic", "unresolved", "resolved"].includes(s.status)) return copy;
      const d = byId.get(owner);
      const source = d && chip(d.file, d);
      const site = d && matchingSite(d.file, source, s.line, s.column, s.expression || s.label);
      if (!site) return copy;
      if (site.direct) {
        const target = byId.get([...site.ids][0]);
        Object.assign(copy, { status: "resolved", targetDefId: target.id, targetFile: target.file,
          targetLine: target.line, targetName: target.qualname || target.name, detail: "Source-backed literal lookup." });
        delete copy.candidateDefIds;
      } else {
        Object.assign(copy, { status: "dynamic", targetDefId: null, targetFile: null, targetLine: null,
          candidateDefIds: [...site.ids], detail: "Source-backed callable candidates. Runtime selection is unknown." +
            (site.evidence.size ? " " + [...site.evidence].join("; ") : "") });
      }
      return copy;
    });
  }
  return { ...graph, hierarchy: graph.hierarchy ? { ...graph.hierarchy,
    definitions: defs.map(d => ({ ...d, steps: annotate(d.id, d.steps) })) } : graph.hierarchy,
    files: graph.files.map(f => changed.has(f.id) ? { ...f,
      callables: (f.callables || []).map(c => ({ ...c, steps: annotateCallable(c.id, c.steps) })),
      unknownCalls: (f.unknownCalls || []).filter(u => !removedUnknowns.get(f.id).has(u.id)),
      metrics: { ...f.metrics, unresolvedRefs: Math.max(0, (f.metrics?.unresolvedRefs || 0) - removedCounts.get(f.id)),
        dynamicRefs: (f.metrics?.dynamicRefs || 0) + dynamicDeltas.get(f.id) },
      internal: { ...f.internal, edges: changed.get(f.id),
        components: (f.internal.components || []).filter(c => !["dynamic_sink", "unresolved_sink"].includes(c.kind) ||
          changed.get(f.id).some(e => e.target === c.id)).map(c => {
            if (c.kind !== "dynamic_sink") return c;
            const remaining = changed.get(f.id).filter(e => e.target === c.id && e.kind === "dynamic");
            if (!remaining.length) return c;
            const line = Math.min(...remaining.map(e => e.line || 1));
            const count = new Set(remaining.map(e => JSON.stringify([e.source, e.line, e.label]))).size;
            const unit = /expression/i.test(c.signature || "") ? "dynamic expression(s)" : "dynamic call(s)";
            return { ...c, line, endLine: line, signature: `${count} ${unit}` };
          }) } } : f),
    workspaceEdges: ws, summary: { ...graph.summary, workspaceEdgeCount: ws.length,
      dynamicRefCount: Math.max(0, (graph.summary?.dynamicRefCount || 0) + dynamicDelta),
      unresolvedRefCount: Math.max(0, (graph.summary?.unresolvedRefCount || 0) - removedUnresolved),
      dynamicCandidateWireCount: [...sites.values()].filter(s => !s.direct).reduce((n,s) => n+s.ids.size, 0) } };
}
module.exports = { addDynamicWires };
