"use strict";

// Provider positions are zero-based. Parsed symbol selections are one-based.
// Never infer a callable from the body that happens to enclose a location.
function matchProviderSymbol(defs, range, item = null) {
  const p = range?.start;
  if (!p || !Number.isInteger(p.line) || !Number.isInteger(p.character) || p.line < 0 || p.character < 0)
    return { status: "none" };
  const hits = (defs || []).filter(d =>
    (d.selectionLine || d.line) === p.line + 1 &&
    (d.selectionColumn || 1) === p.character + 1);
  if (hits.length !== 1) return { status: hits.length ? "ambiguous" : "none" };
  const def = hits[0];
  if (item && typeof item.name === "string") {
    const name = item.name.replace(/\s*\(.*$/, "").trim().split(/::|\./).pop();
    const expected = def.shortName || def.name;
    if (name !== expected) return { status: "none" };
  }
  return { status: "unique", def };
}

function sameProviderSite(step, range, lines = null) {
  const p = range?.start;
  if (!p || step?.line !== p.line + 1) return false;
  if (step.column === p.character + 1) return true;
  const probe = lines && callProbePosition(lines, step.line, step.column);
  return !!probe && probe.line === p.line && probe.character === p.character;
}

// A prepared item must be the symbol requested, in its own document. Module
// and enclosing-class preparations must never be used as a function's owner.
function selectPreparedSymbol(items, def, uriToPath, expectedPath) {
  const matches = (items || []).filter(item =>
    uriToPath(item?.uri) === expectedPath &&
    matchProviderSymbol([def], item?.selectionRange, item).status === "unique");
  return matches.length === 1 ? matches[0] : null;
}
function providerSiteNamesSymbol(lines, range, def) {
  const a = range?.start, b = range?.end;
  if (!a || !b || a.line !== b.line || !lines?.[a.line]) return false;
  const raw = lines[a.line].slice(a.character, b.character).trim().replace(/\s*\(.*$/, "");
  const clean = /^operator\b/.test(raw) ? raw : raw.replace(/<[^<>]*>$/, "");
  const token = clean.trim().split(/::|\./).pop();
  const expected = def.shortName || def.name;
  return token === expected || token.normalize("NFKC") === expected;
}
function callProbePosition(lines, line, column) {
  const text = lines?.[line - 1];
  if (typeof text !== "string" || !Number.isInteger(column) || column < 1) return null;
  const tail = text.slice(column - 1);
  const match = /^(?:\s*)(?:new\s+)?(?:[\p{L}_$][\p{L}\p{N}_$]*\s*(?:\.|::)\s*)*([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/u.exec(tail);
  if (!match) return null;
  return { line: line - 1, character: column - 1 + match[0].lastIndexOf(match[1]) };
}
function normalizeCursorPosition(document, position) {
  const word = document?.getWordRangeAtPosition?.(position);
  return word?.start && word?.end && position.line === word.start.line &&
    position.character > word.start.character && position.character <= word.end.character
    ? word.start : position;
}
module.exports = { matchProviderSymbol, sameProviderSite, selectPreparedSymbol, providerSiteNamesSymbol, callProbePosition, normalizeCursorPosition };
