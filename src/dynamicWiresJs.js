const fs = require("fs");
const path = require("path");
const { tokenizeJs } = require("./jsParser");
const { isSafeWorkspaceRegularFile } = require("./languageRouter");
const { loadTypeScriptCompiler, dynamicSourceEvidence } = require("./tsAstHelper");
const tokenCaches = new WeakMap();

// Restrict evidence to explicit module-level literal tables and callable alternatives.
// Tokenization never evaluates the source or resolves packages from the workspace.
function collectJsWires(root, files, definitions, options = {}) {
  const byFile = new Map(files.filter(f => /^(javascript|typescript)$/.test(f.language)).map(f => [f.id, f]));
  const defs = new Map();
  const defsByFile = new Map();
  for (const d of definitions) {
    if (!defsByFile.has(d.file)) defsByFile.set(d.file, []);
    defsByFile.get(d.file).push(d);
    if (d.kind !== "function" || !byFile.has(d.file) || d.parentId || d.ownerClass || d.isDeclaration) continue;
    const key = d.file + "\0" + d.name;
    if (!defs.has(key)) defs.set(key, []);
    defs.get(key).push(d);
  }
  const parsed = new Map();
  const dirty = new Map((options.vscode?.workspace?.textDocuments || [])
    .filter(d => d?.isDirty && d.uri?.fsPath && typeof d.getText === "function")
    .map(d => [path.resolve(d.uri.fsPath).toLowerCase(), d]));
  for (const [rel] of byFile) {
    if (!isSafeWorkspaceRegularFile(root, rel)) continue;
    const full = path.join(root, rel);
    try {
      let tokenized, text;
      if (options.incrementalCache) {
        const cache = options.incrementalCache;
        if (!tokenCaches.has(cache)) tokenCaches.set(cache, new Map());
        const entries = tokenCaches.get(cache);
        const version = cache.getFileVersion(full, options.vscode);
        if (!version) continue;
        const cached = entries.get(full);
        if (cached?.version === version.versionKey) { tokenized = cached.tokens; text = cached.text; }
        else {
          text = version.dirtyText ?? (version.stat.size <= 2 * 1024 * 1024 ? fs.readFileSync(full, "utf8") : null);
          if (text === null || Buffer.byteLength(text, "utf8") > 2 * 1024 * 1024) continue;
          tokenized = tokenizeJs(text);
          entries.delete(full);
          if (entries.size >= (cache.maxFileEntries || 1200)) entries.delete(entries.keys().next().value);
          entries.set(full, { version: version.versionKey, tokens: tokenized, text });
        }
      } else {
        const doc = dirty.get(path.resolve(full).toLowerCase());
        text = doc ? doc.getText() : fs.statSync(full).size > 2 * 1024 * 1024 ? null : fs.readFileSync(full, "utf8");
        if (text === null || Buffer.byteLength(text, "utf8") > 2 * 1024 * 1024) continue;
        tokenized = tokenizeJs(text);
      }
      if (!tokenized) continue;
      const { tokens: t, tokensCapped, parseError } = tokenized;
      if (tokensCapped || parseError) continue;
      const depth = [], pairs = new Map(), stack = [];
      const closes = { ")": "(", "]": "[", "}": "{" };
      let valid = true;
      for (let i = 0; i < t.length; i++) {
        depth[i] = stack.length;
        const v = t[i].value;
        if (t[i].type !== "punct") continue;
        if (["(", "[", "{"].includes(v)) stack.push(i);
        else if (closes[v]) {
          const j = stack.pop();
          if (j === undefined || t[j].value !== closes[v]) { valid = false; break; }
          pairs.set(j, i); pairs.set(i, j);
        }
      }
      if (!valid || stack.length) continue;
      parsed.set(rel, { t, depth, pairs, text, tables: new Map(), imports: new Map(), invalid: new Set(), exported: new Set() });
    } catch (_) {}
  }
  function moduleFile(rel, spec) {
    if (!spec.startsWith(".")) return null;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
    const candidates = [base, ...[".js", ".ts", ".mjs", ".mts", ".cjs", ".cts", ".jsx", ".tsx"].map(e => base + e),
      ...[".js", ".ts", ".mjs", ".mts"].map(e => base.replace(/\.(js|mjs|cjs)$/, "") + e),
      ...["index.js", "index.ts"].map(e => base + "/" + e)];
    const found = [...new Set(candidates.filter(p => parsed.has(p)))];
    return found.length === 1 ? found[0] : null;
  }
  function literal(tok) {
    if (!tok) return null;
    if (tok.type === "ident") return tok.value;
    if (tok.type === "string") return tok.value;
    if (tok.type === "number") return tok.value;
    return null;
  }
  function tableAt(t, pairs, start) {
    const end = pairs.get(start);
    if (!["{", "["].includes(t[start]?.value) || end === undefined) return null;
    const entries = new Map(); let k = start + 1, index = 0;
    while (k < end) {
      let key = String(index++);
      if (t[start].value === "{") {
        key = literal(t[k++]);
        if (key === null) return null;
        if (t[k]?.value === ":") k++;
        else if (t[k]?.value === "," || k === end) k--;
        else return null;
      }
      if (entries.has(key) || t[k]?.value === "." || t[k]?.value === "...") return null;
      const valueStart = k;
      while (k < end && t[k]?.value !== ",") {
        const close = pairs.get(k);
        k = close !== undefined && close > k ? close + 1 : k + 1;
      }
      if (k === valueStart) return null;
      entries.set(key, k === valueStart + 1 && t[valueStart].type === "ident" ? t[valueStart].value : null);
      if (t[k]?.value === ",") k++;
    }
    return entries.size ? { entries, end } : null;
  }
  function initializer(t, depth, i) {
    if (!["const","let","var"].includes(t[i]?.value) || t[i+1]?.type !== "ident") return -1;
    if (t[i+2]?.value === "=") return i+3;
    if (t[i+2]?.value !== ":") return -1;
    for (let k=i+3; k<Math.min(t.length,i+60); k++) {
      if (depth[k] < depth[i] || [";","}"].includes(t[k].value)) break;
      if (depth[k] === depth[i] && t[k].value === "=") return k+1;
    }
    return -1;
  }
  function hasIndexedCall(p) {
    return p.t.some((token, i) => token.type === "ident" && p.t[i + 1]?.value === "[" &&
      p.t[(p.pairs.get(i + 1) ?? -2) + 1]?.value === "(");
  }
  const ts = loadTypeScriptCompiler({...options, workspaceRoot:root});
  for (const [rel, p] of parsed) {
    const { t, depth, pairs, tables, imports, invalid, exported } = p;
    const indexed = hasIndexedCall(p);
    if (indexed || t.some(x => x.value === "?"))
      p.evidence = dynamicSourceEvidence(ts, rel, p.text, indexed);
    const aliasReads = p.evidence?.aliases || new Set();
    for (let i = 0; i < t.length; i++) {
      const v = t[i].value;
      if (depth[i] === 0 && v === "export" && ["function","const","let","var"].includes(t[i+1]?.value))
        exported.add(t[i+2]?.value);
      if (depth[i] === 0 && v === "import") {
        let j = i + 1;
        while (j < t.length && j < i + 100 && t[j].value !== "from" && t[j].value !== ";") j++;
        if (t[j]?.value !== "from") continue;
        const dest = moduleFile(rel, t[j + 1]?.value || "");
        if (!dest) continue;
        if (t[i + 1]?.value === "*" && t[i + 2]?.value === "as") imports.set(t[i + 3]?.value, { dest, namespace: true });
        if (t[i + 1]?.value === "{") {
          let k = i + 2;
          while (k < j && t[k].value !== "}") {
            const name = t[k++].value;
            let local = name;
            if (t[k]?.value === "as") { local = t[k + 1]?.value; k += 2; }
            imports.set(local, { dest, name });
            if (t[k]?.value === ",") k++; else break;
          }
        }
      }
      if (depth[i] === 0) {
        const start = initializer(t, depth, i);
        const table = start >= 0 ? tableAt(t, pairs, start) : null;
        if (table) tables.set(t[i+1].value, { ...table, start: i+1 });
      }
    }
    // Reassignment makes a named function unsuitable as a fixed table entry.
    for (let i = 0; i < t.length; i++) {
      if (t[i].type === "ident" && t[i+1]?.value === "=" && t[i-1]?.value !== "." &&
          !["const","let","var"].includes(t[i-1]?.value)) invalid.add(t[i].value);
    }
    // Any use other than a direct indexed call or its declaration may mutate/escape it.
    for (let i = 0; i < t.length; i++) {
        if (t[i].type !== "ident") continue;
        const name = t[i].value, table = tables.get(name);
        if (!table || i === table.start) continue;
        if (aliasReads.has(t[i].line + ":" + t[i].column)) continue;
        if (i > table.start && i <= table.end) continue;
        const close = t[i + 1]?.value === "[" ? pairs.get(i + 1) : null;
        if (close !== null && close !== undefined && t[close + 1]?.value === "(") continue;
        if (t[i + 1]?.value === "." && t[i + 2]?.type === "ident" &&
            table.entries.has(t[i + 2].value) && t[i + 3]?.value === "(") continue;
        if (t[i - 1]?.value === "export" || (t[i - 1]?.value === "const" && i === table.start)) continue;
        invalid.add(name);
    }
  }
  for (const [rel, p] of parsed) {
    for (const [local, imp] of p.imports) {
      if (imp.namespace) continue;
      const dest = parsed.get(imp.dest);
      if (!dest?.tables.has(imp.name)) continue;
      for (let i = 0; i < p.t.length; i++) {
        if (p.t[i].value !== local || p.t[i].type !== "ident") continue;
        // Import clause itself is not a use.
        let j = i;
        while (j >= 0 && i-j < 100 && p.t[j].value !== "import" && p.t[j].value !== ";") j--;
        if (j >= 0 && p.t[j].value === "import" && !p.t.slice(j,i).some(x => x.type === "string")) continue;
        const close = p.t[i+1]?.value === "[" ? p.pairs.get(i+1) : null;
        if (close !== null && close !== undefined && p.t[close+1]?.value === "(") continue;
        dest.invalid.add(imp.name);
      }
    }
  }
  for (const [rel, p] of parsed) {
    if (!hasIndexedCall(p) && !p.t.some(x => x.value === "?")) continue;
    p.bindings = p.evidence?.bindings;
    for (const name of p.bindings?.rootWrites || []) p.invalid.add(name);
  }
  function resolve(rel, name) {
    const p = parsed.get(rel);
    const imp = p?.imports.get(name);
    if (p?.invalid.has(name) || (imp && !parsed.get(imp.dest)?.exported.has(imp.name))) return null;
    const arr = defs.get((imp?.dest || rel) + "\0" + (imp?.name || name));
    return arr?.length === 1 ? arr[0] : null;
  }
  const out = [];
  for (const [rel, p] of parsed) {
    const { t, pairs, tables, imports, invalid } = p;
    const bindings = p.bindings;
    const declaredKeys = p.evidence?.keys || new Map();
    const owners = (defsByFile.get(rel) || []).filter(d => ["function", "method", "nested_function"].includes(d.kind));
    const ownerCache = new Map();
    function owner(line) {
      if (!ownerCache.has(line)) ownerCache.set(line, owners.filter(d => d.line <= line && (d.endLine || d.line) >= line)
        .sort((a,b) => ((a.endLine || a.line)-a.line)-((b.endLine || b.line)-b.line))[0]);
      return ownerCache.get(line);
    }
    function shadowed(name, line, column) {
      // Unknown sites cannot establish an unshadowed binding.
      if (bindings) return bindings.local(name, line, column) !== false;
      // Token-only fallback when the compiler is unavailable. Shorthand
      // object properties are reads, never declarations.
      const own = owner(line);
      if (!own) return false;
      const start = t.findIndex(x => x.line >= own.line);
      const finish = t.findIndex(x => x.line > (own.endLine || own.line));
      for (let j = Math.max(0, start); j < (finish < 0 ? t.length : finish); j++) {
        if (t[j].value !== name || t[j].type !== "ident") continue;
        if (["const","let","var","function"].includes(t[j-1]?.value)) return true;
        // Only identifiers within the function parameter list bind names.
        const open = t.findIndex((x,k) => k >= start && x.value === "(");
        if (open >= 0 && j > open && j < (pairs.get(open) || open) &&
            ["(",",","..."].includes(t[j-1]?.value)) return true;
      }
      return false;
    }
    function emit(names, own, line, column, expression) {
      let partial = false;
      const targets = [];
      for (const n of names) {
        const d = shadowed(n, line, column) ? null : resolve(rel, n);
        if (d) targets.push(d); else partial = true;
      }
      for (const d of new Map(targets.map(d => [d.id, d])).values())
        out.push({ sourceFile: rel, ownerLine: own?.line || 0, sourceId: own?.id, line, column,
          targetFile: d.file, targetLine: d.line, targetId: d.id, partial, expression });
    }
    const localTables = new Map();
    for (let i=0; i<t.length; i++) {
      const start = initializer(t, p.depth, i);
      if (start < 0 || p.depth[i] === 0) continue;
      const table = tableAt(t, pairs, start), own = owner(t[i].line);
      if (!table || !own) continue;
      const fnStart = t.findIndex(x => x.line === own.line && x.value === "function");
      const body = fnStart >= 0 ? t.findIndex((x,j) => j > fnStart && x.value === "{") : -1;
      if (body < 0 || p.depth[i] !== p.depth[body] + 1) continue;
      const name = t[i+1].value;
      let valid = true;
      for (let j=body+1; j<(pairs.get(body) || body); j++) {
        if (t[j].type !== "ident" || t[j].value !== name || j === i+1 || (j >= start && j <= table.end)) continue;
        const close = t[j+1]?.value === "[" ? pairs.get(j+1) : null;
        if (close === null || close === undefined || t[close+1]?.value !== "(") { valid = false; break; }
      }
      if (valid) localTables.set(own.id + "\0" + name, { ...table, declaration: i + 1, endDeclaration: table.end });
    }
    for (let i = 0; i < t.length; i++) {
      // Explicit conditional callable expression, optionally assigned once before invocation.
      if (t[i]?.value === "(" && t[i+2]?.value === "?" && t[i+3]?.type === "ident" &&
          t[i+4]?.value === ":" && t[i+5]?.type === "ident" &&
          t[i+6]?.value === ")" && t[i+7]?.value === "(") {
        emit([t[i+3].value, t[i+5].value], owner(t[i].line), t[i].line, t[i].column,
          p.text.slice(t[i].start, t[i+6].end));
      }
      if (["const","let","var"].includes(t[i]?.value) && t[i+1]?.type === "ident" &&
          t[i+2]?.value === "=" && t[i+4]?.value === "?" && t[i+5]?.type === "ident" &&
          t[i+6]?.value === ":" && t[i+7]?.type === "ident" &&
          [";", "}"].includes(t[i+8]?.value)) {
        const own = owner(t[i].line), alias = t[i+1].value;
        if (own) {
          const end = t.findIndex(x => x.line > (own.endLine || own.line));
          let writes = 0;
          const calls = [];
          for (let j = i + 8; j < (end < 0 ? t.length : end); j++) {
            if (t[j].value !== alias) continue;
            if (t[j+1]?.value === "=" || ["const","let","var"].includes(t[j-1]?.value)) writes++;
            if (t[j+1]?.value === "(" && t[j-1]?.value !== ".") calls.push([t[j].line, t[j].column, t[j].value]);
          }
          if (!writes) for (const [line, column, expression] of calls) emit([t[i+5].value, t[i+7].value], own, line, column, expression);
        }
      }
      if (t[i].type !== "ident" || t[i + 1]?.value !== "[") continue;
      if (["undefined", "NaN", "Infinity"].includes(t[i+2]?.value) && t[i+3]?.value === "]") continue;
      const close = pairs.get(i + 1);
      if (close === undefined || t[close + 1]?.value !== "(") continue;
      const name = t[i].value;
      const own = owner(t[i].line);
      let callStart = i;
      let dest = rel, tableName = name;
      const imp = imports.get(name);
      if (imp && !imp.namespace) { dest = imp.dest; tableName = imp.name; }
      else if (t[i-1]?.value === ".") {
        const ns = imports.get(t[i-2]?.value);
        if (!ns?.namespace) continue;
        dest = ns.dest;
        callStart = i - 2;
      }
      const targetP = parsed.get(dest);
      const local = own && dest === rel ? localTables.get(own.id + "\0" + name) : null;
      if (local && i <= local.endDeclaration) continue;
      const table = local || targetP?.tables.get(tableName);
      if (!table || (!local && targetP.invalid.has(tableName)) || (dest !== rel && !targetP.exported.has(tableName))) continue;
      if (!local && shadowed(name, t[i].line, t[i].column)) continue;
      let key = close === i + 3 && ["string", "number"].includes(t[i+2]?.type) ? literal(t[i+2]) : null;
      const primitive = tok => tok?.type === "ident" && ["null","true","false"].includes(tok.value);
      if (close === i + 3 && primitive(t[i+2])) key = t[i+2].value;
      if (close !== i + 3 || (key === null && t[i+2]?.type !== "ident")) continue;
      const declared = declaredKeys.get(t[i].line + ":" + t[i].column);
      let keys = key !== null ? new Set([key]) : declared ? new Set(declared) : null;
      if (!keys && own && t[i+2]?.type === "ident") {
        const name = t[i+2].value;
        const start = t.findIndex(x => x.line >= own.line);
        const paren = t.findIndex((x,j) => j >= start && x.value === "(");
        const closeParen = pairs.get(paren);
        const body = closeParen === undefined ? -1 : t.findIndex((x,j) => j > closeParen && x.value === "{");
        const endBody = pairs.get(body);
        let values = null, validKeys = body >= 0 && endBody > i;
        for (let j = body + 1; validKeys && j < i; j++) {
          if (t[j].value !== name) continue;
          const prev = t[j-1]?.value, next = t[j+1]?.value;
          if (["let","const","var"].includes(prev) || next === "=") {
            if (next !== "=" || !["string","number"].includes(t[j+2]?.type) ||
                ![";","}"].includes(t[j+3]?.value)) { validKeys = false; break; }
            const value = literal(t[j+2]);
            if (p.depth[j] === p.depth[body] + 1) values = new Set([value]);
            else if (p.depth[j] === p.depth[body] + 2) {
              let block = j - 1;
              while (block > body && !(t[block].value === "{" && pairs.get(block) >= j)) block--;
              const closeCondition = block - 1, openCondition = pairs.get(closeCondition);
              if (t[closeCondition]?.value !== ")" || t[openCondition - 1]?.value !== "if" ||
                  t[(pairs.get(block) || 0) + 1]?.value === "else" || !values) { validKeys = false; break; }
              values.add(value);
            } else { validKeys = false; break; }
          } else if (["++","--","+=","-="].includes(next) || ["++","--"].includes(prev)) {
            validKeys = false;
          }
        }
        if (validKeys) keys = values;
      }
      // An open key has no supported destination. Table membership alone
      // does not establish a call to any member.
      const names = keys ? [...keys].filter(k => table.entries.has(k)).map(k => table.entries.get(k)) : [];
      let partial = !!keys && [...keys].some(k => !table.entries.has(k));
      const targets = [];
      // Table entries bind where the table is declared, not where it is called.
      const declaration = local ? t[local.declaration] : targetP?.t[table.start];
      for (const n of names) {
        const d = !n || (local && (!declaration || shadowed(n, declaration.line, declaration.column))) ? null : resolve(dest, n);
        if (d) targets.push(d); else partial = true;
      }
      for (const d of new Map(targets.map(d => [d.id, d])).values()) {
        out.push({ sourceFile: rel, ownerLine: own?.line || 0, sourceId: own?.id, line: t[i].line,
          column: t[callStart].column, expression: p.text.slice(t[callStart].start, t[close].end),
          evidence: keys ? (declared ? "Declared key types: " : "Source keys: ") + [...keys].map(String).join(", ") : "",
          targetFile: d.file, targetLine: d.line, targetId: d.id, partial, direct: !!keys && keys.size === 1 && !partial });
      }
    }
  }
  return out;
}
module.exports = { collectJsWires };
