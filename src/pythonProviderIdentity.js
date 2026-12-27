"use strict";
// Validate the declaration token itself, never the function enclosing it.
function pythonDeclarationAt(lines, line, column) {
  const text = lines?.[line - 1];
  if (typeof text !== "string" || !Number.isInteger(column) || column < 1) return null;
  const match = /^(\s*(?:async\s+)?(?:def|class)\s+)([A-Za-z_]\w*)\b/.exec(text);
  return match && match[1].length === column - 1 ? match[2] : null;
}
function matchPythonCallable(file, lines, line, column) {
  const name = pythonDeclarationAt(lines, line, column);
  if (!name) return null;
  const matches = (file?.callables || []).filter(c => c.line === line && c.name === name &&
    c.kind !== "class" && c.kind !== "entrypoint");
  return matches.length === 1 ? matches[0] : null;
}
function pythonNamedBindingAt(lines, line, column) {
  if (pythonDeclarationAt(lines, line, column)) return true;
  const text = lines?.[line - 1] || "";
  const match = /^(\s*)([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/.exec(text);
  return !!match && match[1].length === column - 1;
}
module.exports = { pythonDeclarationAt, pythonNamedBindingAt, matchPythonCallable };
