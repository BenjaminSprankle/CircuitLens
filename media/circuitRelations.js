(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.CircuitRelations = api;
})(typeof window !== "undefined" ? window : null, function () {
  const colors = {
    call: "#9fba72", data: "#d0b352", dynamic: "#cf8eae", unknown: "#b0b0aa",
    error: "#ea7676", import: "#72a7bd", resource: "#8fa6cc", other: "#8a9196"
  };
  // One shade per relationship. The --wire-* values in circuit.css must match.
  const wireColors = {
    import: colors.import, "type-import": "#a3c3d0", export: "#5689a6", "script-ref": "#6f93c7",
    resource: colors.resource, call: colors.call, data: colors.data, inherits: "#a8914a",
    stylesheet: "#b08fc4", "css-import": "#8f7ab5", "style-match": "#cdb0d8", navigation: "#9a8fd0",
    http: "#4fa79b", sse: "#86cbbf", subprocess: "#3f8a86", native: "#6fb8c0",
    external: colors.other, dynamic: colors.dynamic, unknown: colors.unknown, error: colors.error
  };

  // Describe existing evidence without inferring transfers from calls.
  function relationType(edge) {
    if (edge.status === "broken" || edge.status === "error") return "error";
    if (edge.kind === "dynamic_call" || edge.status === "dynamic") return "dynamic";
    if (edge.status === "unresolved" || edge.kind === "unknown_call") return "unknown";
    if (edge.status === "external") return "other";
    if (edge.kind === "call") return "call";
    if (edge.kind === "data") return "data";
    if (edge.kind === "import" || edge.kind === "type_import") return "import";
    if (edge.kind === "resource") return "resource";
    return "other";
  }

  function bundleWorkspaceEdges(edges) {
    const groups = new Map();
    for (const edge of edges) {
      // Calls and candidate links retain their individual sites and routes.
      const type = relationType(edge);
      const key = type === "call" || type === "dynamic" || type === "data"
        ? Symbol() : JSON.stringify([edge.source, edge.target, edge.kind, edge.status]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(edge);
    }
    return Array.from(groups.values(), list => list.length === 1 ? list[0] : {
      ...list[0], bundledEdges: list, label: list[0].label + " ×" + list.length
    });
  }

  function fileConnections(incoming, outgoing) {
    const counts = { requestsIn: 0, requestsOut: 0, dataIn: 0, dataOut: 0, referencesIn: 0, referencesOut: 0 };
    function count(list, direction) {
      for (const edge of list || []) {
        const type = relationType(edge);
        const isRequest = !edge.candidate || edge.kind === "http_endpoint" || edge.kind === "sse_stream";
        if (type === "call" || (type === "dynamic" && isRequest)) counts["requests" + direction]++;
        else if (type === "data") counts["data" + direction]++;
        else counts["references" + direction]++;
      }
    }
    count(incoming, "In");
    count(outgoing, "Out");
    return counts;
  }

  function projectUnknownSinks(internal, unknownCalls, fileId, detailed) {
    const sinks = new Set((internal.components || [])
      .filter(c => c.kind === "dynamic_sink" || c.kind === "unresolved_sink").map(c => c.id));
    if (!sinks.size) return { components: internal.components || [], edges: internal.edges || [], unknownCalls };
    if (!detailed) return {
      components: (internal.components || []).map(c => sinks.has(c.id) ? { ...c, name: "? Unknown calls" } : c),
      edges: internal.edges || [], unknownCalls
    };
    const calls = [...unknownCalls];
    const edges = (internal.edges || []).filter(edge => {
      if (!sinks.has(edge.target) || !["dynamic", "unresolved", "unknown_call"].includes(edge.kind)) return true;
      const exists = calls.some(c => c.ownerId === edge.source && c.line === edge.line &&
        (!edge.column || !c.column || c.column === edge.column));
      if (!exists) calls.push({
        id: `legacy-unknown:${edge.source}:${edge.line || 1}:${edge.column || 1}`,
        file: fileId, line: edge.line || 1, column: edge.column || 1, ownerId: edge.source,
        expression: edge.label, target: edge.label, reason: edge.detail || "",
        category: edge.kind === "dynamic" ? "dynamic" : "unresolved"
      });
      return false;
    });
    const used = new Set(edges.flatMap(e => [e.source, e.target]));
    return { components: (internal.components || []).filter(c => !sinks.has(c.id) || used.has(c.id)), edges, unknownCalls: calls };
  }

  const candidateNames = { http_endpoint: "HTTP request", sse_stream: "event stream", stylesheet: "stylesheet link",
    css_import: "CSS import", script_ref: "script link", navigation: "navigation" };

  function relationLabel(edge) {
    if (edge.candidate) return "Possible " + (candidateNames[edge.kind] || "reference");
    return ({call:"Call request", data:"Data movement", dynamic:"Dynamic call candidate",
      unknown:"Unknown target", error:"Reported error", import:"Import reference",
      resource:"Resource reference", other:"Reference"})[relationType(edge)];
  }

  function markerId(edge) {
    const type = relationType(edge);
    if (edge.status === "external") return "arrow-external";
    if (type === "error" || type === "unknown") return "arrow-" + type;
    if (type === "dynamic" || type === "call" || type === "data") return "arrow-" + type;
    const kinds = { type_import:"type-import", inherits:"inherits", export:"export", stylesheet:"stylesheet", css_import:"css-import",
      navigation:"navigation", style_match:"style-match", dom_event:"style-match", script_ref:"script-ref",
      resource:"resource", http_endpoint:"http", sse_stream:"sse", subprocess:"subprocess", native_lib:"native" };
    return "arrow-" + (kinds[edge.kind] || "import");
  }

  function renderNativeResults(data, escapeHtml) {
    const titles = {definition:"Definitions", implementation:"Implementations", references:"References",
      incoming:"Incoming calls", outgoing:"Outgoing calls", highlights:"Document highlights",
      supertypes:"Supertypes", subtypes:"Subtypes", typeDefinitions:"Type definitions", links:"Document links", outline:"Document symbols", workspace:"Workspace symbols"};
    const actions = `<div class="inspector-action-row" style="flex-wrap:wrap">
      ${data?.mode !== "relationships" ? '<button class="btn-mini" data-native-mode="relationships">Inspect relationships</button>' : ""}
      <button class="btn-mini" data-native-mode="links">Document links</button>
      <button class="btn-mini" data-native-mode="outline">Outline</button>
      <button class="btn-mini" data-native-mode="workspace">Workspace symbols</button></div>`;
    if (!data) return actions + '<p class="muted">Map links use static analysis. Inspect VS Code results here.</p>';
    if (data.loading) return actions + '<p class="muted">Loading VS Code results…</p>';
    if (data.error) return actions + `<p class="muted">${escapeHtml(data.error)}</p>`;
    return actions + (data.mode === "relationships" ?
      '<p class="muted">Map links use static analysis. VS Code results depend on the current project and providers.</p>' : "") +
      (!data.sections?.length ? '<p class="muted">VS Code returned no results here.</p>' : "") +
      (data.sections || []).map(section => {
      const rows = (section.rows || []).map(row => {
        const l = row.location;
        return `<li><button type="button" class="native-result-row" data-native-open="${escapeHtml(l.id)}" title="${escapeHtml(l.title || l.path)}:${l.line}:${l.column}">
          <strong>${escapeHtml(row.label)}</strong><span>${escapeHtml(row.note || "")} · ${escapeHtml(l.path)}:${l.line}:${l.column}</span></button></li>`;
      }).join("");
      const stateText = {timeout:"VS Code timed out", error:"VS Code request failed",
        unregistered:"Provider unavailable", "identity mismatch":"Symbol identity unconfirmed",
        ambiguous:"Identity unconfirmed"}[section.state];
      const count = (section.rows || []).length;
      const status = stateText || (count ? `${count} location${count === 1 ? "" : "s"}` : "VS Code returned no locations");
      return `<details class="detail-section" ${["incoming","outgoing","definition","implementation"].includes(section.key) ? "open" : ""}>
        <summary>${escapeHtml(titles[section.key] || section.key)} · ${escapeHtml(status)}</summary>
        ${rows ? `<ul class="detail-list">${rows}</ul>` : ""}
        ${section.capped ? '<p class="muted">First 200 locations shown.</p>' : ""}</details>`;
    }).join("");
  }
  function workspaceEdgeDetails(edge, sourceFile, targetFile, escapeHtml) {
    const intTitleMap = {
      resource: "Resource Reference",
      http_endpoint: "HTTP Service Connection",
      sse_stream: "SSE Event Stream",
      subprocess: "Subprocess Entrypoint",
      native_lib: "Native Shared Library",
      dynamic_call: "Dynamic Call Candidate",
    };
    const title = edge.candidate ? relationLabel(edge) : intTitleMap[edge.kind] || "Connection";
    const sites = (edge.bundledEdges || [edge]).flatMap(e =>
      Array.isArray(e.sites) && e.sites.length ? e.sites :
        (e.lines || [1]).map(line => ({ line, column: 1 })));
    const syms = (edge.symbols || []).map((s) => `<li>${escapeHtml(s)}</li>`).join("");
    const evidence = [...new Set((edge.bundledEdges || [edge]).flatMap(e => e.evidence || []))];
    const evItems = evidence.length > 0
      ? `<div class="detail-section"><h3>${edge.candidate ? "Why this is only possible" : "Verification Evidence"}</h3><ul class="detail-list">${evidence.map((ev) => `<li>${escapeHtml(ev)}</li>`).join("")}</ul></div>`
      : "";
    const bundleHtml = sourceFile && !sourceFile.opaqueResource
      ? `<div class="detail-section"><h3>Source locations</h3><div class="site-list">${sites.map((site, i) =>
          `<button type="button" class="btn-mini" data-site-index="${i}">L${site.line || 1}:${site.column || 1}</button>`).join("")}</div></div>`
      : "";
    const detailNote = edge.detail && !edge.candidate ? `<div style="margin-top:4px;font-size:12px" class="muted">${escapeHtml(edge.detail)}</div>` : "";
    const kindLabelMap = {
      resource: edge.isDefault ? "default resource" : "static resource",
      http_endpoint: "integration (HTTP API)",
      sse_stream: "integration (SSE stream)",
      subprocess: "integration (subprocess)",
      native_lib: "integration (native shared library)",
    };
    const kindRow = edge.kind ? `<div class="detail-kv"><span>Kind</span><span>${escapeHtml(kindLabelMap[edge.kind] || edge.kind)}</span></div>` : "";

    const html = `
      <div class="plain-callout">
        <strong>${escapeHtml(edge.source)}</strong> &rarr; <strong>${escapeHtml(edge.target)}</strong><br/>
        <strong>${escapeHtml(relationLabel(edge))}</strong><br/>
        ${escapeHtml(edge.label)}
        ${detailNote}
      </div>
      <div class="detail-section">
        <h3>Trace</h3>
        <div class="detail-kv"><span>From</span><code>${escapeHtml(edge.source)}</code></div>
        <div class="detail-kv"><span>To</span><code>${escapeHtml(edge.target)}</code></div>
        ${kindRow}
        <div class="detail-kv"><span>Connection</span><span class="pill ${escapeHtml(edge.status)}">${escapeHtml(edge.candidate || edge.kind === "dynamic_call" ? "Dynamic candidate" : edge.status)}</span></div>
        <div class="detail-kv"><span>Lines</span><span>${(edge.lines || []).join(", ")}</span></div>
      </div>
      ${evItems}
      ${bundleHtml}
      ${targetFile ? `<div class="inspector-action-row"><button type="button" class="btn-mini" data-related-file="${escapeHtml(targetFile.id)}">Inspect target file</button></div>` : ""}
      <div class="detail-section">
        <h3>${edge.isIntegration ? "Endpoints / Targets" : "Symbols"}</h3>
        ${syms ? `<ul class="detail-list">${syms}</ul>` : `<p class="muted">Module-level link.</p>`}
      </div>
    `;
    return { title, html, sites };
  }

  function createWireMarkers({ svgEl, getSourceColorSlot, getSourceColor, getMode }) {
    let sourceDefs = null;
    const seen = new Set();
    function makeMarker(id, color) {
      const marker = svgEl("marker", { id, viewBox: "0 0 10 10", refX: 8, refY: 5,
        markerWidth: 6, markerHeight: 6, orient: "auto-start-reverse" });
      marker.appendChild(svgEl("path", { d: "M 0 1.5 L 9 5 L 0 8.5 z", fill: color }));
      return marker;
    }
    function resetSources() {
      if (sourceDefs) sourceDefs.innerHTML = "";
      seen.clear();
    }
    function renderDefs() {
      const defs = svgEl("defs");
      for (const [name, color] of Object.entries(wireColors)) {
        defs.appendChild(makeMarker("arrow-" + name, color));
      }
      sourceDefs = svgEl("defs", { id: "circuit-src-defs" });
      defs.appendChild(sourceDefs);
      seen.clear();
      return defs;
    }
    function markerForEdge(edge, sourceColor = null) {
      if (getMode() === "detailed" || edge.candidate || relationType(edge) === "error") return `url(#${markerId(edge)})`;
      const id = "arrow-src-" + getSourceColorSlot(edge.source);
      if (sourceDefs && !seen.has(id)) {
        seen.add(id);
        sourceDefs.appendChild(makeMarker(id, sourceColor || getSourceColor(edge.source)));
      }
      return `url(#${id})`;
    }
    return { renderDefs, resetSources, markerForEdge };
  }

  function applyNativeReconcileOps(graph, ops) {
    if (!graph || !Array.isArray(ops) || ops.length === 0) {
      return { changed: false, touchedFiles: new Set(), touchedDefs: new Set() };
    }
    const files = Array.isArray(graph.files) ? graph.files : [];
    const fileById = new Map(files.map((f) => [f.id, f]));
    const defs = Array.isArray(graph.hierarchy?.definitions) ? graph.hierarchy.definitions : [];
    const defById = new Map(defs.map((d) => [d.id, d]));

    const walkHierCalls = (steps, fn) => {
      for (const s of steps || []) {
        if (!s) continue;
        if (s.kind === "call") fn(s);
        if (Array.isArray(s.steps)) walkHierCalls(s.steps, fn);
        if (Array.isArray(s.branches)) {
          for (const arm of s.branches) walkHierCalls(arm?.steps, fn);
        }
      }
    };

    const walkCallableCalls = (steps, fn) => {
      for (const s of steps || []) {
        if (!s) continue;
        if (s.call) fn(s);
        if (Array.isArray(s.steps)) walkCallableCalls(s.steps, fn);
        if (Array.isArray(s.thenSteps)) walkCallableCalls(s.thenSteps, fn);
        if (Array.isArray(s.elseSteps)) walkCallableCalls(s.elseSteps, fn);
        if (Array.isArray(s.bodySteps)) walkCallableCalls(s.bodySteps, fn);
        if (Array.isArray(s.branches)) {
          for (const arm of s.branches) walkCallableCalls(arm?.steps, fn);
        }
      }
    };

    const countCallableStates = (steps) => {
      let unresolvedCount = 0;
      let dynamicCount = 0;
      walkCallableCalls(steps, (s) => {
        if (s.call.status === "unresolved") unresolvedCount += 1;
        else if (s.call.status === "dynamic") dynamicCount += 1;
      });
      return { unresolvedCount, dynamicCount };
    };

    let changed = false;
    const touchedFiles = new Set();
    const touchedDefs = new Set();
    const staleSourceTargets = [];

    for (const op of ops) {
      if (!op || op.type !== "call_site") continue;
      const callerDef = defById.get(op.callerDefId);
      const callerFile = fileById.get(op.callerFile);
      if (!callerDef || !callerFile || callerDef.file !== callerFile.id) continue;
      const callerCallable = (callerFile.callables || []).find((c) => c.id === op.callerDefId) || null;
      const targetFileObj = op.targetFile ? fileById.get(op.targetFile) : null;
      const targetCallable = targetFileObj && op.targetDefId
        ? (targetFileObj.callables || []).find((c) => c.id === op.targetDefId) || null
        : null;

      const matchLine = op.matchLine || op.line;
      const hasMatchCol = Number.isInteger(op.matchColumn);

      let matchedHier = false;
      walkHierCalls(callerDef.steps, (s) => {
        if (s.line !== matchLine) return;
        if (hasMatchCol && s.column != null && s.column !== op.matchColumn) return;
        matchedHier = true;
        if (s.status === "resolved" && s.targetFile && s.targetFile !== op.callerFile && s.targetFile !== op.targetFile) {
          staleSourceTargets.push([op.callerFile, s.targetFile]);
        }
        if (op.status === "resolved") {
          const same =
            s.status === "resolved" &&
            s.targetDefId === op.targetDefId &&
            s.targetFile === op.targetFile &&
            s.targetLine === op.targetLine &&
            s.evidenceSource === op.evidenceSource;
          if (!same) {
            s.status = "resolved";
            s.targetDefId = op.targetDefId;
            s.targetFile = op.targetFile;
            s.targetLine = op.targetLine;
            s.targetColumn = op.targetColumn || 1;
            s.targetName = op.targetName;
            s.label = op.targetName;
            s.providerVerified = true;
            s.evidenceSource = op.evidenceSource || "vscode-native";
            s.detail = op.detail || `VS Code native -> ${op.targetFile}:L${op.targetLine}`;
            delete s.candidateDefIds;
            delete s.candidatePartial;
            delete s.ambiguous;
            changed = true;
          }
        } else if (op.status === "dynamic") {
          s.status = "dynamic";
          s.candidateDefIds = Array.isArray(op.candidateDefIds) ? op.candidateDefIds.slice() : [];
          s.candidatePartial = Boolean(op.candidatePartial);
          s.targetDefId = null;
          s.targetFile = null;
          s.targetLine = null;
          s.targetColumn = null;
          s.targetName = null;
          s.providerVerified = true;
          s.evidenceSource = op.evidenceSource || "vscode-native";
          s.detail = op.detail || "VS Code reported multiple or incomplete candidates.";
          changed = true;
        } else if (op.status === "external") {
          if (s.status === "unresolved") {
            s.status = "external";
            s.targetDefId = null;
            s.targetFile = null;
            s.targetLine = null;
            s.targetColumn = null;
            s.targetName = null;
            s.providerVerified = true;
            s.evidenceSource = op.evidenceSource || "vscode-native";
            s.detail = op.detail || "External target (VS Code native)";
            changed = true;
          }
        }
      });

      if (!matchedHier && op.isProviderOnly && Array.isArray(callerDef.steps)) {
        const exists = callerDef.steps.some((s) => s.kind === "call" && s.line === op.line && s.column === op.column);
        if (!exists) {
          const newStep = {
            kind: "call",
            line: op.line,
            column: op.column || 1,
            label: op.status === "resolved" ? op.targetName : (op.expression || "Call"),
            expression: op.expression || op.targetName || "Call",
            status: op.status,
            targetDefId: op.status === "resolved" ? op.targetDefId : null,
            targetFile: op.status === "resolved" ? op.targetFile : null,
            targetLine: op.status === "resolved" ? op.targetLine : null,
            targetColumn: op.status === "resolved" ? (op.targetColumn || 1) : null,
            targetName: op.status === "resolved" ? op.targetName : null,
            ...(op.status === "dynamic" ? { candidateDefIds: op.candidateDefIds || [], candidatePartial: Boolean(op.candidatePartial) } : {}),
            providerVerified: true,
            evidenceSource: op.evidenceSource || "vscode-native",
            detail: op.detail || "",
          };
          callerDef.steps.push(newStep);
          changed = true;
          if (callerCallable && Array.isArray(callerCallable.steps)) {
            callerCallable.steps.push({
              kind: "call",
              line: op.line,
              endLine: op.line,
              expr: newStep.expression,
              call: {
                target: op.status === "resolved" ? op.targetName : newStep.expression,
                status: op.status,
                column: op.column || 1,
                targetCallableId: op.status === "resolved" ? op.targetDefId : null,
                targetFile: op.status === "resolved" ? op.targetFile : null,
                targetLine: op.status === "resolved" ? op.targetLine : null,
                targetColumn: op.status === "resolved" ? (op.targetColumn || 1) : null,
                providerVerified: true,
                evidenceSource: op.evidenceSource || "vscode-native",
              },
            });
          }
        }
      }

      if (callerCallable) {
        let matchedCallableStep = false;
        walkCallableCalls(callerCallable.steps, (s) => {
          const cLine = s.call.line || s.line;
          const cCol = Number.isInteger(s.call.column) ? s.call.column : (Number.isInteger(s.column) ? s.column : null);
          if (cLine !== matchLine) return;
          if (hasMatchCol && cCol != null && cCol !== op.matchColumn) return;
          matchedCallableStep = true;
          if (op.status === "resolved") {
            s.call.status = "resolved";
            s.call.target = op.targetName;
            s.call.targetCallableId = op.targetDefId;
            s.call.targetFile = op.targetFile;
            s.call.targetLine = op.targetLine;
            s.call.targetColumn = op.targetColumn || 1;
            s.call.providerVerified = true;
            s.call.evidenceSource = op.evidenceSource || "vscode-native";
            changed = true;
          } else if (op.status === "dynamic") {
            s.call.status = "dynamic";
            s.call.targetCallableId = null;
            s.call.targetFile = null;
            s.call.targetLine = null;
            s.call.targetColumn = null;
            s.call.providerVerified = true;
            s.call.evidenceSource = op.evidenceSource || "vscode-native";
            changed = true;
          } else if (op.status === "external" && s.call.status === "unresolved") {
            s.call.status = "external";
            s.call.targetCallableId = null;
            s.call.targetFile = null;
            s.call.targetLine = null;
            s.call.targetColumn = null;
            s.call.providerVerified = true;
            s.call.evidenceSource = op.evidenceSource || "vscode-native";
            changed = true;
          }
        });
        if (matchedCallableStep || op.isProviderOnly) {
          const counts = countCallableStates(callerCallable.steps);
          callerCallable.limits = callerCallable.limits || {};
          callerCallable.limits.unresolvedCount = counts.unresolvedCount;
          callerCallable.limits.dynamicCount = counts.dynamicCount;
        }
      }

      if (op.status === "resolved" || op.status === "external") {
        if (Array.isArray(callerFile.unknownCalls)) {
          const beforeLen = callerFile.unknownCalls.length;
          const allowedUnknownOwners = new Set([op.callerDefId, callerDef.parentId, callerCallable?.parentId].filter(Boolean));
          const callerShort = callerDef.qualname || callerDef.name;
          const tShort = op.targetName ? String(op.targetName).split(/::|\./).pop() : "";
          callerFile.unknownCalls = callerFile.unknownCalls.filter((u) => {
            if (!u || u.line !== matchLine) return true;
            if (u.ownerId && !allowedUnknownOwners.has(u.ownerId)) return true;
            if (u.ownerId && u.ownerId !== op.callerDefId && callerShort && u.ownerName && u.ownerName !== callerShort && u.ownerName !== callerDef.name) return true;
            if (hasMatchCol && Number.isInteger(u.column) && u.column !== op.matchColumn) return true;
            if (!hasMatchCol && tShort && u.target) {
              const uShort = String(u.target).split(/::|\./).pop();
              if (uShort && uShort !== tShort) return true;
            }
            return false;
          });
          if (callerFile.unknownCalls.length !== beforeLen && callerFile.metrics) {
            callerFile.metrics.unresolvedRefs = callerFile.unknownCalls.filter((u) => u.category === "unresolved").length;
            callerFile.metrics.dynamicRefs = callerFile.unknownCalls.filter((u) => u.category === "dynamic").length;
          }
        }
        if (callerFile.internal) {
          const unresId = `unres:${callerFile.id}`;
          const ownerIds = new Set([op.callerDefId, callerCallable?.parentId, callerDef.parentId].filter(Boolean));
          if (Array.isArray(callerFile.internal.edges)) {
            callerFile.internal.edges = callerFile.internal.edges.filter(
              (e) => !(e.target === unresId && e.line === matchLine && ownerIds.has(e.source))
            );
            if (op.status === "resolved" && op.targetFile === callerFile.id && op.targetDefId) {
              const srcChip = callerCallable?.parentId || callerDef.parentId || op.callerDefId;
              const tgtChip = targetCallable?.parentId || op.targetDefId;
              if (srcChip !== tgtChip) {
                const dup = callerFile.internal.edges.some(
                  (e) => e.source === srcChip && e.target === tgtChip && e.kind === "call" && e.line === op.line
                );
                if (!dup) {
                  callerFile.internal.edges.push({
                    source: srcChip,
                    target: tgtChip,
                    kind: "call",
                    label: op.targetName,
                    status: "resolved",
                    line: op.line,
                    column: op.column || 1,
                    detail: op.detail || `VS Code native -> ${op.targetName}`,
                  });
                }
              }
            }
          }
          const remainingUnres = (callerFile.internal.edges || []).some((e) => e.target === unresId);
          if (!remainingUnres && (callerFile.metrics?.unresolvedRefs || 0) === 0 && Array.isArray(callerFile.internal.components)) {
            callerFile.internal.components = callerFile.internal.components.filter((c) => c.id !== unresId);
          }
        }
      }

      if (op.status === "resolved" && op.targetFile && op.targetFile !== op.callerFile) {
        graph.workspaceEdges = Array.isArray(graph.workspaceEdges) ? graph.workspaceEdges : [];
        let edge = graph.workspaceEdges.find(
          (e) => e && e.source === op.callerFile && e.target === op.targetFile && e.kind === "call" && e.status === "resolved"
        );
        if (!edge) {
          edge = {
            id: `ws:${op.callerFile}->${op.targetFile}:call`,
            source: op.callerFile,
            target: op.targetFile,
            kind: "call",
            status: "resolved",
            label: `call: ${op.targetName}`,
            symbols: [],
            lines: [],
            sites: [],
            evidence: [],
            detail: op.detail || `Call relationship from ${op.callerFile} to ${op.targetFile}`,
          };
          graph.workspaceEdges.push(edge);
        }
        edge.symbols = Array.isArray(edge.symbols) ? edge.symbols : [];
        edge.lines = Array.isArray(edge.lines) ? edge.lines : [];
        if (op.targetName && !edge.symbols.includes(op.targetName)) edge.symbols.push(op.targetName);
        if (Number.isInteger(op.line) && !edge.lines.includes(op.line)) {
          edge.lines.push(op.line);
          edge.lines.sort((a, b) => a - b);
        }
        if (Array.isArray(edge.sites)) {
          const hasSite = edge.sites.some((st) => st.line === op.line && (st.column || 1) === (op.column || 1));
          if (!hasSite) edge.sites.push({ line: op.line, column: op.column || 1, ownerId: op.callerDefId });
        }
        if (op.evidenceSource) {
          edge.evidence = Array.isArray(edge.evidence) ? edge.evidence : [];
          if (!edge.evidence.includes(op.evidenceSource)) edge.evidence.push(op.evidenceSource);
        }
        const preview = edge.symbols.slice(0, 3).join(", ") + (edge.symbols.length > 3 ? ` +${edge.symbols.length - 3}` : "");
        if (preview) edge.label = `call: ${preview}`;
        if (targetFileObj && Array.isArray(targetFileObj.incomingFiles) && !targetFileObj.incomingFiles.includes(op.callerFile)) {
          targetFileObj.incomingFiles.push(op.callerFile);
          targetFileObj.incomingFiles.sort();
        }
      }

      touchedFiles.add(op.callerFile);
      if (op.targetFile) touchedFiles.add(op.targetFile);
      touchedDefs.add(op.callerDefId);
      if (op.targetDefId) touchedDefs.add(op.targetDefId);
    }

    if (staleSourceTargets.length > 0 && Array.isArray(graph.workspaceEdges)) {
      for (const [srcFile, oldTargetFile] of staleSourceTargets) {
        const srcDefs = defs.filter((d) => d && d.file === srcFile);
        let stillCalls = false;
        for (const d of srcDefs) {
          walkHierCalls(d.steps, (s) => {
            if (s.status === "resolved" && s.targetFile === oldTargetFile) stillCalls = true;
          });
          if (stillCalls) break;
        }
        if (!stillCalls) {
          graph.workspaceEdges = graph.workspaceEdges.filter(
            (e) => !(e.source === srcFile && e.target === oldTargetFile && e.kind === "call")
          );
        }
      }
    }

    if (changed && graph.summary) {
      graph.summary.workspaceEdgeCount = (graph.workspaceEdges || []).length;
      graph.summary.unresolvedRefCount = files.reduce(
        (sum, f) => sum + (f.metrics?.unresolvedRefs || 0) + (f.metrics?.unresolvedImports || 0),
        0
      );
      graph.summary.dynamicRefCount = files.reduce(
        (sum, f) => sum + (f.metrics?.dynamicRefs || 0),
        0
      );
    }

    return { changed, touchedFiles, touchedDefs };
  }

  return { colors, wireColors, relationType, bundleWorkspaceEdges, fileConnections, projectUnknownSinks, relationLabel, markerId, createWireMarkers, renderNativeResults, workspaceEdgeDetails, applyNativeReconcileOps };
});
