"use strict";
const { getNativeRelationships } = require("./nativeRelationshipView");
const { queryRelationship, normalizeLocation, uriKey } = require("./nativeRelationships");

function symbolOwner(symbols, location) {
  const start = location.selectionRange.start;
  const contains = r => r?.start && r?.end &&
    (r.start.line < start.line || r.start.line === start.line && r.start.character <= start.character) &&
    (r.end.line > start.line || r.end.line === start.line && r.end.character >= start.character);
  function visit(items, parents = []) {
    for (const s of items || []) {
      const range = s.range || s.location?.range;
      if (!contains(range)) continue;
      const names = [...parents, s.name].filter(Boolean);
      const child = visit(s.children, names);
      return child || (s.containerName ? [s.containerName, s.name].join(".") : names.join("."));
    }
    return "";
  }
  return visit(symbols);
}

async function getNativeContext(vscode, uri, position, mode = "relationships", search = "") {
  const exec = (command, ...args) => vscode.commands.executeCommand(command, ...args);
  const query = (command, ...args) => queryRelationship(exec, command, args);
  if (mode === "links") return { links: await query("vscode.executeLinkProvider", uri, 100) };
  if (mode === "outline") return { outline: await query("vscode.executeDocumentSymbolProvider", uri) };
  if (mode === "workspace") return { workspace: await query("vscode.executeWorkspaceSymbolProvider", search) };
  const [relationships, highlights, prepared, typeDefinitions] = await Promise.all([
    getNativeRelationships(vscode, uri, position),
    query("vscode.executeDocumentHighlights", uri, position),
    query("vscode.prepareTypeHierarchy", uri, position),
    query("vscode.executeTypeDefinitionProvider", uri, position)
  ]);
  // Multiple definition locations are provider alternatives, not verified
  // runtime targets. Preserve the links and identify their owners when supplied.
  if (relationships.definition.items.length > 1) {
    const locations = relationships.definition.items;
    const uris = [...new Map(locations.map(l => [uriKey(l.uri), l.uri])).values()];
    const outlines = new Map();
    await Promise.all(uris.slice(0, 8).map(async u => {
      const result = await query("vscode.executeDocumentSymbolProvider", u);
      outlines.set(uriKey(u), result.items);
    }));
    relationships.definition = {state:"ambiguous", items:locations.map(l => ({
      ...l, ownerLabel:symbolOwner(outlines.get(uriKey(l.uri)), l)
    }))};
  }
  const matches = prepared.items.filter(i => i?.uri && uriKey(i.uri) === uriKey(uri) &&
    i.selectionRange?.start?.line === position.line && i.selectionRange.start.character === position.character);
  const typeLocations = typeDefinitions.items.map(normalizeLocation).filter(Boolean);
  const corroborated = prepared.items.filter(i => typeLocations.some(loc =>
    uriKey(i.uri) === uriKey(loc.uri) && i.selectionRange?.start?.line === loc.selectionRange.start.line &&
    i.selectionRange.start.character === loc.selectionRange.start.character));
  const candidates = matches.length ? matches : typeLocations.length === 1 ? corroborated : [];
  const item = candidates.length === 1 ? candidates[0] : null;
  const skipped = {state: prepared.state === "positive" ? "identity mismatch" : prepared.state, items: []};
  const [supertypes, subtypes] = item ? await Promise.all([
    query("vscode.provideSupertypes", item), query("vscode.provideSubtypes", item)
  ]) : [skipped, skipped];
  return {...relationships, highlights,
    typeDefinitions: {...typeDefinitions, items: typeLocations}, supertypes, subtypes};
}

// Keep provider URIs on the extension host. The webview only receives opaque
// navigation handles and display metadata.
function createNativePresenter(vscode) {
  const handles = new Map();
  let serial = 0;
  function location(uri, range) {
    if (!uri || !range?.start || !range?.end) return null;
    const id = String(++serial);
    handles.set(id, {uri, range});
    if (handles.size > 5000) handles.delete(handles.keys().next().value);
    const folders = vscode.workspace.workspaceFolders || [];
    const folder = vscode.workspace.getWorkspaceFolder?.(uri);
    const relative = vscode.workspace.asRelativePath(uri, false);
    const duplicateName = folder && folders.filter(f => f.name === folder.name).length > 1;
    const folderLabel = folder && (duplicateName ? `${folder.name} [${folder.index + 1}]` : folder.name);
    const display = folders.length > 1 && folderLabel ? `${folderLabel}/${relative}` : relative;
    return {id, path:display, title:uri.fsPath || String(uri),
      line: range.start.line + 1, column: range.start.character + 1,
      endLine: range.end.line + 1, endColumn: range.end.character + 1};
  }
  function present(data, uri) {
    const sections = [];
    for (const [key, result] of Object.entries(data)) {
      if (key === "prepared") continue;
      const rows = [];
      const add = (label, u, r, note = "") => {
        if (rows.length >= 200) return;
        const loc = location(u, r);
        if (loc) rows.push({label, note, location: loc});
      };
      const symbol = (s, depth = 0) => {
        if (!s || depth > 20) return;
        add("  ".repeat(depth) + (s.name || "Symbol"), s.location?.uri || s.uri || uri,
          s.selectionRange || s.location?.range || s.range);
        for (const child of s.children || []) symbol(child, depth + 1);
      };
      for (const x of result.items || []) {
        if (key === "incoming" || key === "outgoing") {
          add(x.item.name, x.item.uri, x.item.selectionRange, "Symbol");
          for (const site of x.sites) add(x.item.name, site.uri, site.range, "Call site");
        } else if (key === "definition" || key === "implementation" || key === "references" || key === "typeDefinitions") {
          add(x.ownerLabel || key, x.uri, x.selectionRange,
            key === "definition" && result.state === "ambiguous" ? "Provider location · identity unverified" : "");
        } else if (key === "links") {
          const target = x.target;
          add("Link source", uri, x.range, target ? String(target) : "Target unavailable");
          // Only workspace files can be opened here. URLs remain display text.
          if (target?.scheme === "file" && vscode.workspace.getWorkspaceFolder?.(target)) {
            const zero = {line:0, character:0};
            add("Linked file", target, {start:zero, end:zero}, String(target));
          }
        } else if (key === "highlights") {
          add(["Text", "Read", "Write"][x.kind] || "Highlight", uri, x.range);
        } else if (key === "supertypes" || key === "subtypes") {
          add(x.name || "Type", x.uri, x.selectionRange || x.range);
        } else if (key === "outline" || key === "workspace") symbol(x);
      }
      sections.push({key, state: result.state, rows, capped: rows.length >= 200});
    }
    return sections;
  }
  async function open(id) {
    const loc = handles.get(id);
    if (!loc) return;
    const r = loc.range;
    await vscode.window.showTextDocument(loc.uri, {selection: new vscode.Range(
      r.start.line, r.start.character, r.end.line, r.end.character)});
  }
  return {present, open, clear() { handles.clear(); }};
}
module.exports = {getNativeContext, createNativePresenter, symbolOwner};
