(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.CircuitRelations = api;
})(typeof window !== "undefined" ? window : null, function () {
  const colors = {
    call: "#4ade80", data: "#f59e0b", dynamic: "#ff4df0", unknown: "#ffffff",
    error: "#f87171", import: "#60a5fa", resource: "#a3e635", other: "#5eead4"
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
        if (type === "call" || type === "dynamic") counts["requests" + direction]++;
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

  function relationLabel(edge) {
    return ({call:"Call request", data:"Data movement", dynamic:"Dynamic call candidate",
      unknown:"Unknown target", error:"Reported error", import:"Import reference",
      resource:"Resource reference", other:"Reference"})[relationType(edge)];
  }

  function markerId(edge) {
    const type = relationType(edge);
    if (edge.status === "external") return "arrow-external";
    if (type === "error" || type === "unknown") return "arrow-" + type;
    if (type === "dynamic" || type === "call" || type === "data") return "arrow-" + type;
    const kinds = { export:"export", stylesheet:"stylesheet", css_import:"css-import",
      navigation:"navigation", style_match:"style-match", script_ref:"script-ref",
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
    const title = intTitleMap[edge.kind] || "Connection";
    const sites = (edge.bundledEdges || [edge]).flatMap(e =>
      Array.isArray(e.sites) && e.sites.length ? e.sites :
        (e.lines || [1]).map(line => ({ line, column: 1 })));
    const syms = (edge.symbols || []).map((s) => `<li>${escapeHtml(s)}</li>`).join("");
    const evidence = [...new Set((edge.bundledEdges || [edge]).flatMap(e => e.evidence || []))];
    const evItems = evidence.length > 0
      ? `<div class="detail-section"><h3>Verification Evidence</h3><ul class="detail-list">${evidence.map((ev) => `<li>${escapeHtml(ev)}</li>`).join("")}</ul></div>`
      : "";
    const bundleHtml = sourceFile && !sourceFile.opaqueResource
      ? `<div class="detail-section"><h3>Source locations</h3><div class="site-list">${sites.map((site, i) =>
          `<button type="button" class="btn-mini" data-site-index="${i}">L${site.line || 1}:${site.column || 1}</button>`).join("")}</div></div>`
      : "";
    const detailNote = edge.detail ? `<div style="margin-top:4px;font-size:12px" class="muted">${escapeHtml(edge.detail)}</div>` : "";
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
        <div class="detail-kv"><span>Connection</span><span class="pill ${escapeHtml(edge.status)}">${escapeHtml(edge.kind === "dynamic_call" ? "Dynamic candidate" : edge.status)}</span></div>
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
    const markerColors = {
      import: colors.import, call: colors.call, data: colors.data, export: "#5eead4",
      stylesheet: "#f472b6", "css-import": "#38bdf8", navigation: "#2dd4bf",
      "style-match": "#c084fc", "script-ref": "#facc15", resource: colors.resource,
      http: "#fb923c", sse: "#06b6d4", subprocess: "#a78bfa", native: "#e879f9",
      external: "#64748b", dynamic: colors.dynamic, unknown: colors.unknown, error: colors.error
    };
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
      for (const [name, color] of Object.entries(markerColors)) {
        defs.appendChild(makeMarker("arrow-" + name, color));
      }
      sourceDefs = svgEl("defs", { id: "circuit-src-defs" });
      defs.appendChild(sourceDefs);
      seen.clear();
      return defs;
    }
    function markerForEdge(edge, sourceColor = null) {
      if (getMode() === "detailed" || relationType(edge) === "error") return `url(#${markerId(edge)})`;
      const id = "arrow-src-" + getSourceColorSlot(edge.source);
      if (sourceDefs && !seen.has(id)) {
        seen.add(id);
        sourceDefs.appendChild(makeMarker(id, sourceColor || getSourceColor(edge.source)));
      }
      return `url(#${id})`;
    }
    return { renderDefs, resetSources, markerForEdge };
  }

  return { colors, relationType, bundleWorkspaceEdges, fileConnections, projectUnknownSinks, relationLabel, markerId, createWireMarkers, renderNativeResults, workspaceEdgeDetails };
});
