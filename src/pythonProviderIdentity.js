"use strict";
const PY_IDENT_SRC = "[\\p{L}\\p{Nl}_][\\p{L}\\p{Nl}\\p{Mn}\\p{Mc}\\p{Nd}\\p{Pc}]*";
const PY_DECL_RE = new RegExp(`^(\\s*(?:async\\s+)?(?:def|class)\\s+)(${PY_IDENT_SRC})`, "u");
const PY_BIND_RE = new RegExp(`^(\\s*)(${PY_IDENT_SRC})\\s*(?::[^=]+)?=(?!=)`, "u");

// Validate the declaration token itself, never the function enclosing it.
function pythonDeclarationAt(lines, line, column) {
  const text = lines?.[line - 1];
  if (typeof text !== "string" || !Number.isInteger(column) || column < 1) return null;
  const match = PY_DECL_RE.exec(text);
  if (match && match[1].length === column - 1) return match[2];
  const prefix = text.slice(0, column - 1);
  if (/(?:^|\s)(?:async\s+)?(?:def|class)\s+$/.test(prefix)) {
    const tail = new RegExp(`^(${PY_IDENT_SRC})`, "u").exec(text.slice(column - 1));
    if (tail) return tail[1];
  }
  return null;
}
function matchPythonCallable(file, lines, line, column) {
  const name = pythonDeclarationAt(lines, line, column);
  if (!name) return null;
  const normName = name.normalize("NFKC");
  const matches = (file?.callables || []).filter(c =>
    (c.selectionLine || c.line) === line &&
    (c.name === name || c.name === normName) &&
    (c.selectionColumn == null || c.selectionColumn === column) &&
    c.kind !== "class" && c.kind !== "entrypoint");
  return matches.length === 1 ? matches[0] : null;
}
function pythonNamedBindingAt(lines, line, column) {
  if (pythonDeclarationAt(lines, line, column)) return true;
  const text = lines?.[line - 1] || "";
  const match = PY_BIND_RE.exec(text);
  return !!match && match[1].length === column - 1;
}
module.exports = { pythonDeclarationAt, pythonNamedBindingAt, matchPythonCallable };
