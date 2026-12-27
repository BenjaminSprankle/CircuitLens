"use strict";
const { normalizeLocation, normalizeCalls, selectHierarchyItem, queryRelationship } = require("./nativeRelationships");

// Native provider objects are kept intact for the outgoing/incoming round trip.
async function getNativeRelationships(vscode, uri, position, timeoutMs = 4000) {
  const exec = (command, ...args) => vscode.commands.executeCommand(command, ...args);
  const query = (command, ...args) => queryRelationship(exec, command, args, timeoutMs);
  const [definition, implementation, references, prepared] = await Promise.all([
    query("vscode.executeDefinitionProvider", uri, position),
    query("vscode.executeImplementationProvider", uri, position),
    query("vscode.executeReferenceProvider", uri, position),
    query("vscode.prepareCallHierarchy", uri, position)
  ]);
  let item = selectHierarchyItem(prepared.items, uri, position);
  // At a call site, only accept a prepared target corroborated by the
  // definition provider. Never use an enclosing symbol as the call target.
  if (!item && definition.items.length === 1 && prepared.items.length) {
    const loc = normalizeLocation(definition.items[0]);
    if (loc) item = selectHierarchyItem(prepared.items, loc.uri, loc.selectionRange.start);
  }
  const skipped = { state: prepared.state === "positive" ? "identity mismatch" : prepared.state, items: [] };
  const [incoming, outgoing] = item ? await Promise.all([
    query("vscode.provideIncomingCalls", item),
    query("vscode.provideOutgoingCalls", item)
  ]) : [skipped, skipped];
  const locations = result => ({ ...result, items: result.items.map(normalizeLocation).filter(Boolean) });
  const calls = (result, direction) => ({ ...result, items: normalizeCalls(result.items, direction, item) });
  return { definition: locations(definition), implementation: locations(implementation),
    references: locations(references), prepared: { state: prepared.state, items: item ? [item] : [] },
    incoming: calls(incoming, "incoming"), outgoing: calls(outgoing, "outgoing") };
}

module.exports = { getNativeRelationships };
