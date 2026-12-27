"use strict";

function uriKey(uri) {
  if (!uri) return "";
  return typeof uri.toString === "function" && uri.toString !== Object.prototype.toString
    ? uri.toString() : JSON.stringify(uri);
}
function rangeKey(range) {
  const a = range?.start, b = range?.end;
  return a && b && [a.line, a.character, b.line, b.character].every(Number.isInteger)
    ? [a.line, a.character, b.line, b.character].join(":") : "";
}
function samePosition(a, b) {
  return !!a && !!b && a.line === b.line && a.character === b.character;
}
function normalizeLocation(loc) {
  const uri = loc?.targetUri || loc?.uri;
  const range = loc?.targetRange || loc?.range;
  const selectionRange = loc?.targetSelectionRange || range;
  return uri && rangeKey(range) && rangeKey(selectionRange)
    ? { uri, range, selectionRange, originSelectionRange: loc.originSelectionRange || null } : null;
}
function normalizeItem(item) {
  return item?.uri && rangeKey(item.range) && rangeKey(item.selectionRange)
    ? { name: item.name, detail: item.detail, kind: item.kind, uri: item.uri,
        range: item.range, selectionRange: item.selectionRange } : null;
}
// fromRanges always belong to the caller document, including incoming edges.
function normalizeCalls(calls, direction, owner) {
  const groups = new Map();
  for (const call of calls || []) {
    const item = direction === "incoming" ? call?.from : call?.to;
    const symbol = normalizeItem(item);
    if (!symbol) continue;
    const callerUri = direction === "incoming" ? symbol.uri : owner.uri;
    const id = JSON.stringify([uriKey(symbol.uri), rangeKey(symbol.selectionRange), symbol.name]);
    if (!groups.has(id)) groups.set(id, { item: symbol, sites: [], seen: new Set() });
    const group = groups.get(id);
    for (const range of call.fromRanges || []) {
      const key = JSON.stringify([uriKey(callerUri), rangeKey(range)]);
      if (!rangeKey(range) || group.seen.has(key)) continue;
      group.seen.add(key);
      group.sites.push({ uri: callerUri, range });
    }
  }
  return [...groups.values()].map(({ item, sites }) => ({ item, sites }));
}
function selectHierarchyItem(items, uri, position) {
  const matches = (items || []).filter(item => normalizeItem(item) &&
    uriKey(item.uri) === uriKey(uri) && samePosition(item.selectionRange.start, position));
  return matches.length === 1 ? matches[0] : null;
}
async function queryRelationship(execute, command, args, timeoutMs = 4000) {
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({ state: "timeout", items: [] }), timeoutMs); });
    const request = Promise.resolve().then(() => execute(command, ...args)).then(result => {
      if (result === undefined || result === null) return { state: "unregistered", items: [] };
      const items = Array.isArray(result) ? result : [result];
      return { state: items.length ? "positive" : "empty", items };
    }, error => ({ state: "error", items: [], message: String(error?.message || error) }));
    return await Promise.race([request, timeout]);
  } finally { clearTimeout(timer); }
}
module.exports = { uriKey, rangeKey, normalizeLocation, normalizeItem, normalizeCalls,
  selectHierarchyItem, queryRelationship };
