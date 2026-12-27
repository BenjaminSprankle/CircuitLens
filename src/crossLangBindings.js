const fs = require("fs");
const path = require("path");
const { resolveWebReference } = require("./webAnalyzer");

const MAX_BINDING_READ_BYTES = 2 * 1024 * 1024;

/**
 * Lex C++ source into two equal-length buffers preserving line numbers:
 * - `code`: comments stripped to spaces, string/char/raw-string literals kept intact.
 * - `codeOnly`: comments AND string/char/raw-string literals stripped to spaces so regexes
 *   never match bindings inside strings.
 *
 * @param {string} src
 * @returns {{code: string, codeOnly: string}}
 */
function stripCppLex(src) {
  const s = String(src || "");
  const code = [];
  const codeOnly = [];
  let i = 0;
  const n = s.length;

  const pushMaskedLiteral = (slice) => {
    code.push(slice);
    for (let k = 0; k < slice.length; k += 1) {
      codeOnly.push(slice[k] === "\n" ? "\n" : " ");
    }
  };

  while (i < n) {
    const ch = s[i];
    const nxt = i + 1 < n ? s[i + 1] : "";

    // Raw string literal: R"delim(...)delim"
    if (ch === "R" && nxt === '"') {
      const openParen = s.indexOf("(", i + 2);
      if (openParen !== -1 && openParen - (i + 2) <= 16) {
        const delim = s.slice(i + 2, openParen);
        const endToken = `)${delim}"`;
        const closeIdx = s.indexOf(endToken, openParen + 1);
        if (closeIdx !== -1) {
          pushMaskedLiteral(s.slice(i, closeIdx + endToken.length));
          i = closeIdx + endToken.length;
          continue;
        }
      }
    }

    // Normal string or char literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (s[j] === "\\") {
          j += 2;
          continue;
        }
        if (s[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      pushMaskedLiteral(s.slice(i, j));
      i = j;
      continue;
    }

    // Line comment
    if (ch === "/" && nxt === "/") {
      let j = i + 2;
      while (j < n && s[j] !== "\n") j += 1;
      const blank = " ".repeat(j - i);
      code.push(blank);
      codeOnly.push(blank);
      i = j;
      continue;
    }

    // Block comment
    if (ch === "/" && nxt === "*") {
      let j = i + 2;
      while (j < n) {
        if (s[j] === "*" && s[j + 1] === "/") {
          j += 2;
          break;
        }
        j += 1;
      }
      const slice = s.slice(i, j);
      let blank = "";
      for (let k = 0; k < slice.length; k += 1) blank += slice[k] === "\n" ? "\n" : " ";
      code.push(blank);
      codeOnly.push(blank);
      i = j;
      continue;
    }

    code.push(ch);
    codeOnly.push(ch);
    i += 1;
  }
  return { code: code.join(""), codeOnly: codeOnly.join("") };
}

function stripCppComments(src) {
  return stripCppLex(src).code;
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function extractBraceSpan(codeOnly, openBraceIdx) {
  let depth = 0;
  for (let i = openBraceIdx; i < codeOnly.length; i += 1) {
    const c = codeOnly[i];
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return { start: openBraceIdx + 1, end: i };
    }
  }
  return null;
}

const ANON_NS_SEGMENT_RE = /^(?:[`'"(<{](?:anonymous|unnamed)(?:[\s_-]+namespace)?['")>}]|(?:anonymous|unnamed)[\s_-]+namespace)$/i;

function isAnonymousNsSegment(seg) {
  const s = String(seg || "").trim();
  return Boolean(s) && ANON_NS_SEGMENT_RE.test(s);
}

function stripAnonNsSegments(expr) {
  const clean = String(expr || "").replace(/^\s*::/, "").trim();
  if (!clean) return { clean: "", hasAnonymous: false };
  const parts = clean.split("::").map((s) => s.trim()).filter(Boolean);
  let hasAnonymous = false;
  const kept = [];
  for (const seg of parts) {
    if (isAnonymousNsSegment(seg)) {
      hasAnonymous = true;
      continue;
    }
    kept.push(seg);
  }
  return { clean: kept.join("::"), hasAnonymous };
}

/**
 * Compute enclosing named C++ namespaces at `targetOffset` inside `codeOnly`.
 * Anonymous namespaces (`namespace {`) are noted without adding a name segment so
 * translation-unit scope stays accurate.
 */
function getEnclosingNamespacesAtOffset(codeOnly, targetOffset) {
  const s = String(codeOnly || "");
  const limit = Math.max(0, Math.min(s.length, targetOffset | 0));
  const stack = [];
  let i = 0;
  while (i < limit) {
    const ch = s[i];
    if (ch === "{") {
      // Inspect preceding tokens for `namespace [name]` (ignoring `namespace {` anonymous)
      const lookback = s.slice(Math.max(0, i - 96), i);
      const nsMatch = lookback.match(/(?:^|[;{}])\s*namespace(?:\s+([A-Za-z_][A-Za-z0-9_:]*))?\s*$/);
      if (nsMatch) {
        const nsName = nsMatch[1] ? nsMatch[1].trim() : null;
        stack.push({ isNs: true, nsName });
      } else {
        stack.push({ isNs: false, nsName: null });
      }
    } else if (ch === "}") {
      if (stack.length > 0) stack.pop();
    }
    i += 1;
  }
  const names = [];
  for (const item of stack) {
    if (item.isNs && item.nsName) {
      for (const seg of item.nsName.split("::").filter(Boolean)) {
        names.push(seg);
      }
    }
  }
  return names;
}

/**
 * Resolve an explicit C++ binding target expression strictly against non-declaration callable definitions.
 * Supports anonymous/unnamed namespace definitions inside the same translation unit (`bindingFile`),
 * respects enclosing namespaces at the registration site, refuses ambiguous overloaded/duplicate targets
 * (no same-file tie-break), and refuses short-name fallbacks onto unrelated named namespaces.
 */
function resolveUniqueCppTargetDef(targetExpr, bindingFile, enclosingNs, defsByQualBase, defsByFile) {
  const raw = String(targetExpr || "").trim();
  const explicitGlobal = /^\s*::/.test(raw);
  const { clean } = stripAnonNsSegments(raw);
  if (!clean) return null;

  const sameTuDefs = (defsByFile && bindingFile ? defsByFile.get(bindingFile) : null) || [];

  const lookupInSameTu = (qual) =>
    sameTuDefs.filter((d) => !d.isDeclaration && d.kind !== "class" && d.qualBase === qual);

  const lookupGlobalNonAnon = (qual) =>
    (defsByQualBase.get(qual) || []).filter(
      (d) => !d.isDeclaration && d.kind !== "class" && !d.inAnonymousNamespace && !d.isTuPrivate
    );

  // 1. If registration is inside named namespace(s) and expression is relative without ::,
  // check innermost-outward enclosing namespace qualification first (exact C++ lookup order).
  if (!explicitGlobal && Array.isArray(enclosingNs) && enclosingNs.length > 0 && !clean.includes("::")) {
    for (let k = enclosingNs.length; k >= 1; k -= 1) {
      const scopedQual = `${enclosingNs.slice(0, k).join("::")}::${clean}`;
      const tuMatches = lookupInSameTu(scopedQual);
      if (tuMatches.length === 1) return tuMatches[0];
      if (tuMatches.length > 1) return null;
      const globMatches = lookupGlobalNonAnon(scopedQual);
      if (globMatches.length === 1) return globMatches[0];
      if (globMatches.length > 1) return null;
    }
  }

  // 2. Narrow same-TU lookup (includes anonymous/unnamed namespace & static TU-private definitions in `bindingFile` ONLY)
  const tuMatches = lookupInSameTu(clean);
  if (tuMatches.length === 1) {
    const candidate = tuMatches[0];
    if (candidate.inAnonymousNamespace || candidate.isTuPrivate) {
      return candidate;
    }
    // Non-anonymous def in same TU: still verify no duplicate global non-anon definitions across other TUs
    const allNonAnon = lookupGlobalNonAnon(clean);
    return allNonAnon.length === 1 ? allNonAnon[0] : null;
  }
  if (tuMatches.length > 1) {
    return null;
  }

  // 3. Cross-TU lookup strictly excludes anonymous/unnamed namespace defs from other translation units
  const globalMatches = lookupGlobalNonAnon(clean);
  return globalMatches.length === 1 ? globalMatches[0] : null;
}

function recordSymbolTarget(symbolTargets, pySym, targetDef) {
  if (symbolTargets.has(pySym)) {
    const prev = symbolTargets.get(pySym);
    if (!prev || !targetDef || prev.id !== targetDef.id) {
      symbolTargets.set(pySym, null);
    }
  } else {
    symbolTargets.set(pySym, targetDef || null);
  }
}

const NON_TARGET_IDENTIFIERS = new Set(["nullptr", "NULL", "true", "false"]);

function extractBalancedCallSpan(codeOnly, openParenIdx) {
  let depth = 0;
  for (let i = openParenIdx; i < codeOnly.length; i += 1) {
    const ch = codeOnly[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { start: openParenIdx + 1, end: i };
    }
  }
  return null;
}

function splitTopLevelCallArgs(code, codeOnly, startIdx, endIdx) {
  const args = [];
  let argStart = startIdx;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  for (let i = startIdx; i < endIdx; i += 1) {
    const ch = codeOnly[i];
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;
    else if (ch === "<" && paren === 0 && bracket === 0 && brace === 0) {
      if (codeOnly[i + 1] !== "<") angle += 1;
      else i += 1;
    } else if (ch === ">" && angle > 0 && paren === 0 && bracket === 0 && brace === 0) {
      if (codeOnly[i - 1] !== "-") angle -= 1;
    } else if (ch === "," && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      args.push({ raw: code.slice(argStart, i), codeOnly: codeOnly.slice(argStart, i) });
      argStart = i + 1;
    }
  }
  if (argStart < endIdx) {
    args.push({ raw: code.slice(argStart, endIdx), codeOnly: codeOnly.slice(argStart, endIdx) });
  }
  return args;
}

function parseExplicitCppFnPtrArg(argCodeOnly) {
  const trimmed = String(argCodeOnly || "").trim();
  if (!trimmed) return null;
  let m = trimmed.match(/^(?:\(\s*)?&\s*([A-Za-z_][A-Za-z0-9_:]*(?:\s*::\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*\)?$/);
  if (m) return m[1].replace(/\s+/g, "");
  m = trimmed.match(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*::)?overload_cast|static_cast|reinterpret_cast)\s*<[\s\S]+>\s*\(\s*&?\s*([A-Za-z_][A-Za-z0-9_:]*(?:\s*::\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*\)$/);
  if (m) return m[1].replace(/\s+/g, "");
  m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_:]*(?:\s*::\s*[A-Za-z_][A-Za-z0-9_]*)*)$/);
  if (m) {
    const clean = m[1].replace(/\s+/g, "");
    if (!NON_TARGET_IDENTIFIERS.has(clean)) return clean;
  }
  return null;
}

function extractPybindDefCalls(body, bodyCodeOnly, modVar) {
  const calls = [];
  const startRe = new RegExp(`\\b${modVar}\\s*\\.\\s*def\\s*\\(`, "g");
  const seenOpenParens = new Set();

  const parseDefAt = (openParenIdx) => {
    if (seenOpenParens.has(openParenIdx)) return -1;
    seenOpenParens.add(openParenIdx);
    const argSpan = extractBalancedCallSpan(bodyCodeOnly, openParenIdx);
    if (!argSpan) return -1;
    const args = splitTopLevelCallArgs(body, bodyCodeOnly, argSpan.start, argSpan.end);
    if (args.length >= 2) {
      const symMatch = args[0].raw.trim().match(/^"([A-Za-z_][A-Za-z0-9_]*)"$/);
      if (symMatch && !args[0].codeOnly.trim()) {
        const cppExpr = parseExplicitCppFnPtrArg(args[1].codeOnly);
        calls.push({ pySym: symMatch[1], cppExpr });
      }
    }
    return argSpan.end;
  };

  let m;
  while ((m = startRe.exec(bodyCodeOnly)) !== null) {
    let endParen = parseDefAt(m.index + m[0].length - 1);
    while (endParen !== -1) {
      const rest = bodyCodeOnly.slice(endParen + 1);
      const chainMatch = rest.match(/^\s*\.\s*def\s*\(/);
      if (!chainMatch) break;
      endParen = parseDefAt(endParen + 1 + chainMatch[0].length - 1);
    }
  }
  return calls;
}

/**
 * Extract explicit source-level Python <-> C++ bindings from scanned C++ files
 * (e.g. PYBIND11_MODULE + .def() or PyModuleDef + PyMethodDef).
 * Never links by artifact name (.dll/.so/.pyd/.exe), extern "C" declarations, non-call strings, or bare names.
 */
function extractCppPythonBindings(workspaceRoot, cppFiles, cppDefs) {
  const defsByQualBase = new Map();
  const defsByFile = new Map();
  for (const d of cppDefs || []) {
    if (!d || d.kind === "class") continue;
    const rawQb = d.qualBase || (d.qualname ? d.qualname.split("(")[0] : d.name);
    const { clean: qb, hasAnonymous } = stripAnonNsSegments(rawQb);
    const normDef = hasAnonymous && !d.inAnonymousNamespace
      ? { ...d, qualBase: qb, inAnonymousNamespace: true }
      : qb !== rawQb
      ? { ...d, qualBase: qb }
      : d;
    if (qb) {
      if (!defsByQualBase.has(qb)) defsByQualBase.set(qb, []);
      defsByQualBase.get(qb).push(normDef);
    }
    if (normDef.file) {
      if (!defsByFile.has(normDef.file)) defsByFile.set(normDef.file, []);
      defsByFile.get(normDef.file).push(normDef);
    }
  }

  const bindingsByModule = new Map();
  const ambiguousModules = new Set();

  for (const rel of cppFiles || []) {
    const abs = path.join(workspaceRoot, rel);
    let raw = "";
    try {
      const st = fs.statSync(abs);
      if (st.size > MAX_BINDING_READ_BYTES) continue;
      raw = fs.readFileSync(abs, "utf8");
    } catch (_) {
      continue;
    }

    const { code, codeOnly } = stripCppLex(raw);

    // 1. pybind11: PYBIND11_MODULE(mod_name, m) { m.def("py_name", &cpp_target); ... }
    const pybindRe = /\bPYBIND11_MODULE\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\{/g;
    let pm;
    while ((pm = pybindRe.exec(codeOnly)) !== null) {
      const modName = pm[1];
      const modVar = pm[2];
      const line = lineNumberAt(codeOnly, pm.index);
      const enclosingNs = getEnclosingNamespacesAtOffset(codeOnly, pm.index);
      const braceIdx = pm.index + pm[0].length - 1;
      const span = extractBraceSpan(codeOnly, braceIdx);
      const body = span ? code.slice(span.start, span.end) : "";
      const bodyCodeOnly = span ? codeOnly.slice(span.start, span.end) : "";

      if (bindingsByModule.has(modName)) {
        ambiguousModules.add(modName);
        bindingsByModule.delete(modName);
        continue;
      }
      if (ambiguousModules.has(modName)) continue;

      const symbolTargets = new Map();
      for (const { pySym, cppExpr } of extractPybindDefCalls(body, bodyCodeOnly, modVar)) {
        const targetDef = cppExpr
          ? resolveUniqueCppTargetDef(cppExpr, rel, enclosingNs, defsByQualBase, defsByFile)
          : null;
        recordSymbolTarget(symbolTargets, pySym, targetDef);
      }

      bindingsByModule.set(modName, {
        modName,
        file: rel,
        line,
        kind: "pybind11",
        symbols: symbolTargets,
      });
    }

    // 2. CPython C API: PyMethodDef methods[] = { {"py_sym", cpp_fn, ...} }; + PyModuleDef ... = { ..., "mod_name", ..., methods };
    const methodTables = new Map();
    const tableRe = /\bPyMethodDef\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*\]\s*=\s*\{/g;
    let tm;
    while ((tm = tableRe.exec(codeOnly)) !== null) {
      const tableName = tm[1];
      const enclosingNs = getEnclosingNamespacesAtOffset(codeOnly, tm.index);
      const braceIdx = tm.index + tm[0].length - 1;
      const span = extractBraceSpan(codeOnly, braceIdx);
      const body = span ? code.slice(span.start, span.end) : "";
      const bodyCodeOnly = span ? codeOnly.slice(span.start, span.end) : "";
      const entries = new Map();
      const entryRe = /\{\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*,\s*(?:(?:reinterpret_cast|static_cast)\s*<[^>]*>\s*\(\s*|\([^)]*\)\s*)?&?\s*([A-Za-z_][A-Za-z0-9_:]*)\s*\)?\s*,/g;
      let em;
      while ((em = entryRe.exec(body)) !== null) {
        const entryCodeOnly = bodyCodeOnly.slice(em.index, em.index + em[0].length);
        const escTarget = em[2].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (!new RegExp(`^\\{\\s+,\\s*(?:(?:reinterpret_cast|static_cast)\\s*<[^>]*>\\s*\\(\\s*|\\([^)]*\\)\\s*)?&?\\s*${escTarget}\\s*\\)?\\s*,$`).test(entryCodeOnly)) {
          continue;
        }
        const pySym = em[1];
        const cppExpr = em[2];
        const targetDef = resolveUniqueCppTargetDef(cppExpr, rel, enclosingNs, defsByQualBase, defsByFile);
        recordSymbolTarget(entries, pySym, targetDef);
      }
      methodTables.set(tableName, entries);
    }

    const modDefRe = /\bPyModuleDef\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*\{/g;
    let mm;
    while ((mm = modDefRe.exec(codeOnly)) !== null) {
      const braceIdx = mm.index + mm[0].length - 1;
      const span = extractBraceSpan(codeOnly, braceIdx);
      const body = span ? code.slice(span.start, span.end) : "";
      const bodyCodeOnly = span ? codeOnly.slice(span.start, span.end) : "";
      const designatedMatch = body.match(/\.m_name\s*=\s*"([A-Za-z_][A-Za-z0-9_]*)"/);
      const nameMatch = designatedMatch || body.match(/"([A-Za-z_][A-Za-z0-9_]*)"/);
      if (!nameMatch) continue;
      const modName = nameMatch[1];
      const line = lineNumberAt(codeOnly, mm.index);
      if (bindingsByModule.has(modName)) {
        ambiguousModules.add(modName);
        bindingsByModule.delete(modName);
        continue;
      }
      if (ambiguousModules.has(modName)) continue;

      const symbolTargets = new Map();
      for (const [tName, entries] of methodTables.entries()) {
        if (new RegExp(`\\b${tName}\\b`).test(bodyCodeOnly)) {
          for (const [k, v] of entries.entries()) {
            recordSymbolTarget(symbolTargets, k, v);
          }
        }
      }
      bindingsByModule.set(modName, {
        modName,
        file: rel,
        line,
        kind: "cpython_capi",
        symbols: symbolTargets,
      });
    }
  }

  return bindingsByModule;
}

function normalizeCallTarget(text) {
  return String(text || "").replace(/\(\s*\)$/, "").trim();
}

function reconcileCallableStepsAndLimits(pyFile, resolvedSites) {
  const callables = pyFile?.callables || [];
  if (callables.length === 0 || resolvedSites.length === 0) return;

  for (const callable of callables) {
    let reconciledCount = 0;

    const matchSiteForStep = (st) => {
      if (!st?.call || st.call.status !== "unresolved") return null;
      const stepLine = st.call.line || st.line;
      const stepTarget = normalizeCallTarget(st.call.target);
      if (!stepLine || !stepTarget) return null;
      for (const site of resolvedSites) {
        if (site.line !== stepLine) continue;
        if (normalizeCallTarget(site.target) !== stepTarget) continue;
        if (site.ownerCallableId && callable.id) {
          if (callable.id !== site.ownerCallableId) continue;
        } else if (callable.line && callable.endLine) {
          if (stepLine < callable.line || stepLine > callable.endLine) continue;
        }
        return site;
      }
      return null;
    };

    const walkSteps = (steps) => {
      for (const st of steps || []) {
        if (!st) continue;
        const matchedSite = matchSiteForStep(st);
        if (matchedSite) {
          const def = matchedSite.resolvedDef;
          st.call.status = "resolved";
          st.call.targetFile = def.file;
          st.call.targetCallableId = def.id;
          st.call.targetLine = def.line;
          st.call.targetName = def.qualname;
          st.call.isCrossLanguage = true;
          st.call.detail = `Explicit C++ binding to ${def.qualname} (${def.file}:L${def.line}; native body not traced)`;
          if (st.op === "unresolved_call") st.op = "call";
          reconciledCount += 1;
        }
        if (Array.isArray(st.thenSteps)) walkSteps(st.thenSteps);
        if (Array.isArray(st.elseSteps)) walkSteps(st.elseSteps);
        if (Array.isArray(st.bodySteps)) walkSteps(st.bodySteps);
        if (Array.isArray(st.branches)) {
          for (const br of st.branches) walkSteps(br.steps);
        }
      }
    };

    walkSteps(callable.steps);
    if (reconciledCount > 0 && callable.limits && typeof callable.limits.unresolvedCount === "number") {
      callable.limits.unresolvedCount = Math.max(0, callable.limits.unresolvedCount - reconciledCount);
    }
  }
}

function reconcileDataFlowSites(pyGraph, resolvedSitesByFile) {
  const df = pyGraph?.dataFlow;
  if (!df || !Array.isArray(df.nodes) || df.nodes.length === 0 || resolvedSitesByFile.size === 0) return;

  const upgradedNodes = new Map();
  for (const n of df.nodes) {
    if (!n || n.kind !== "unknown_boundary" || n.boundaryKind !== "unresolved") continue;
    const sites = resolvedSitesByFile.get(n.file);
    if (!sites || sites.length === 0) continue;
    const nodeTarget = normalizeCallTarget(n.symbol);
    const matched = sites.find((s) => {
      if (s.line !== n.line) return false;
      if (normalizeCallTarget(s.target) !== nodeTarget) return false;
      if (s.ownerCallableId && n.scopeId && s.ownerCallableId !== n.scopeId) return false;
      return true;
    });
    if (!matched) continue;

    const def = matched.resolvedDef;
    n.kind = "call_result";
    n.certainty = "inferred";
    delete n.boundaryKind;
    n.targetFile = def.file;
    n.targetCallableId = def.id;
    n.targetLine = def.line;
    n.isCrossLanguage = true;
    n.evidence = `explicit cross-language call to ${def.qualname} (${def.file}:L${def.line}; native body not traced)`;
    upgradedNodes.set(n.id, { node: n, site: matched });
  }

  if (upgradedNodes.size === 0 || !Array.isArray(df.edges)) return;
  for (const e of df.edges) {
    if (!e || e.relation !== "unresolved_call") continue;
    const info = upgradedNodes.get(e.target);
    if (!info || e.file !== info.node.file || e.line !== info.site.line) continue;
    const def = info.site.resolvedDef;
    e.relation = "cross_language_call";
    e.certainty = "inferred";
    e.evidence = `passed to explicit C++ binding ${def.qualname} (${def.file}:L${def.line}; native body not traced)`;
  }
}

function reconcileHierarchyDefinitions(pyGraph, resolvedSitesByFile) {
  const defs = pyGraph?.hierarchy?.definitions || [];
  if (defs.length === 0 || resolvedSitesByFile.size === 0) return;

  for (const pdef of defs) {
    if (!pdef || !pdef.file) continue;
    const sites = resolvedSitesByFile.get(pdef.file);
    if (!sites || sites.length === 0) continue;

    const resolveStepList = (steps) => {
      for (const st of steps || []) {
        if (!st) continue;
        if (st.kind === "branch") {
          for (const br of st.branches || []) resolveStepList(br.steps);
          continue;
        }
        if (st.kind !== "call" || st.status !== "unresolved") continue;
        const stepLabel = normalizeCallTarget(st.label);
        const matched = sites.find((site) => {
          if (site.line !== st.line) return false;
          if (site.column && st.column && site.column !== st.column) return false;
          if (stepLabel && normalizeCallTarget(site.target) !== stepLabel) return false;
          if (
            site.ownerCallableId &&
            pdef.id &&
            pdef.id !== site.ownerCallableId &&
            !site.ownerCallableId.startsWith("entry:")
          ) {
            return false;
          }
          return true;
        });
        if (!matched) continue;
        const def = matched.resolvedDef;
        st.status = "resolved";
        st.targetDefId = def.id;
        st.targetFile = def.file;
        st.targetLine = def.line;
        st.targetName = def.qualname;
        st.isCrossLanguage = true;
        st.detail = `Explicit C++ binding to ${def.qualname} (${def.file}:L${def.line}; native body not traced)`;
      }
    };

    resolveStepList(pdef.steps);
  }
}

/**
 * Apply verified, unambiguous source-level cross-language bindings onto a merged mixed graph.
 * Never invents links by bare name, proximity, artifact name, declaration, shadowed import, or non-call string.
 */
function linkExplicitCrossLanguageBindings(pyGraph, cppGraph, workspaceRoot) {
  const cppFiles = (cppGraph?.files || []).map((f) => f.id);
  const cppDefs = cppGraph?.hierarchy?.definitions || [];
  const bindingsByModule = extractCppPythonBindings(workspaceRoot, cppFiles, cppDefs);
  if (bindingsByModule.size === 0) {
    return { extraEdges: [], linkedImportCount: 0, linkedCallCount: 0 };
  }

  const pyFiles = pyGraph?.files || [];
  const cppFileMap = new Map((cppGraph?.files || []).map((f) => [f.id, f]));

  const wsBuckets = new Map();
  const resolvedSitesByFile = new Map();
  let linkedImportCount = 0;
  let linkedCallCount = 0;

  const recordEdge = (src, dst, kind, sym, line, detail) => {
    const key = `${src}->${dst}:${kind}`;
    if (!wsBuckets.has(key)) {
      wsBuckets.set(key, {
        id: `ws:xlink:${kind}:${src}->${dst}`,
        source: src,
        target: dst,
        kind,
        status: "resolved",
        symbols: [],
        lines: [],
        detail,
        isCrossLanguage: true,
      });
    }
    const b = wsBuckets.get(key);
    if (sym && !b.symbols.includes(sym)) b.symbols.push(sym);
    if (Number.isInteger(line) && !b.lines.includes(line)) b.lines.push(line);
  };

  for (const pyFile of pyFiles) {
    const inputs = pyFile.internal?.inputs || [];
    const inputNameCounts = new Map();
    for (const inp of inputs) {
      if (inp?.name) inputNameCounts.set(inp.name, (inputNameCounts.get(inp.name) || 0) + 1);
    }
    const matchedInputsByLocal = new Map();
    const matchedInputsById = new Map();

    for (const inp of inputs) {
      if (inp.status !== "unresolved" || inp.broken) continue;
      const rawMod = String(inp.module || "").replace(/^\.+/, "");
      const modRoot = rawMod.split(".")[0];
      const modBinding = bindingsByModule.get(rawMod) || bindingsByModule.get(modRoot);
      if (!modBinding) continue;

      const sym = inp.symbol || null;
      const symTarget = sym ? modBinding.symbols.get(sym) || null : null;
      const targetFile = symTarget ? symTarget.file : modBinding.file;

      inp.status = "resolved";
      inp.targetFile = targetFile;
      inp.detail = `Explicit ${modBinding.kind} binding '${modBinding.modName}' in ${modBinding.file}:L${modBinding.line}`;
      if (pyFile.metrics && pyFile.metrics.unresolvedImports > 0) {
        pyFile.metrics.unresolvedImports -= 1;
      }

      linkedImportCount += 1;
      recordEdge(
        pyFile.id,
        targetFile,
        "import",
        sym || modBinding.modName,
        inp.line,
        `Explicit C++ module binding (${modBinding.kind} ${modBinding.modName}) from ${pyFile.id} to ${targetFile}`
      );
      const cf = cppFileMap.get(targetFile);
      if (cf) {
        cf.incomingFiles = Array.from(new Set([...(cf.incomingFiles || []), pyFile.id])).sort();
      }
      if (inp.id) {
        matchedInputsById.set(inp.id, { inp, modBinding, sym });
      }
      if (inp.name) {
        // Refuse ambiguous local binding names when colliding imports reuse the same local identifier
        if ((inputNameCounts.get(inp.name) || 0) > 1) {
          matchedInputsByLocal.set(inp.name, null);
        } else {
          matchedInputsByLocal.set(inp.name, { inp, modBinding, sym });
        }
      }
    }

    if (matchedInputsByLocal.size === 0 && matchedInputsById.size === 0) continue;

    // Only upgrade actual unresolved Python call sites with matching active import binding identity
    const remainingUnknown = [];
    const resolvedSitesForFile = [];
    for (const uc of pyFile.unknownCalls || []) {
      const targetText = normalizeCallTarget(uc.target);
      const parts = targetText.split(".");
      const entry = uc.category === "unresolved"
        ? (uc.bindingId ? matchedInputsById.get(uc.bindingId) : matchedInputsByLocal.get(parts[0]))
        : null;
      let resolvedDef = null;
      let boundSymName = null;

      if (entry && entry.inp) {
        const hasVerifiedBindingId = uc.bindingId
          ? uc.bindingId === entry.inp.id
          : typeof uc.reason === "string" && /unresolved or foreign module/i.test(uc.reason);
        if (hasVerifiedBindingId) {
          if (parts.length === 1 && entry.sym) {
            resolvedDef = entry.modBinding.symbols.get(entry.sym) || null;
            boundSymName = entry.sym;
          } else if (
            !entry.sym &&
            (parts.length === 2 || (parts.length > 2 && parts.slice(0, -1).join(".") === entry.inp.module))
          ) {
            const symKey = parts[parts.length - 1];
            resolvedDef = entry.modBinding.symbols.get(symKey) || null;
            boundSymName = symKey;
          }
        }
      }

      if (resolvedDef) {
        linkedCallCount += 1;
        recordEdge(
          pyFile.id,
          resolvedDef.file,
          "call",
          `${boundSymName} -> ${resolvedDef.qualname}`,
          uc.line,
          `Explicit cross-language call (${pyFile.id}:L${uc.line} -> ${resolvedDef.file}:L${resolvedDef.line})`
        );
        const cf = cppFileMap.get(resolvedDef.file);
        if (cf) {
          cf.incomingFiles = Array.from(new Set([...(cf.incomingFiles || []), pyFile.id])).sort();
        }
        // Upgrade matching internal import->scope call wire if present
        for (const ie of pyFile.internal?.edges || []) {
          if (
            ie &&
            ie.source === entry.inp.id &&
            ie.line === uc.line &&
            ie.kind === "call" &&
            ie.status === "unresolved"
          ) {
            ie.status = "resolved";
            ie.detail = `Explicit C++ binding call to ${resolvedDef.qualname} (${resolvedDef.file}:L${resolvedDef.line})`;
          }
        }
        resolvedSitesForFile.push({
          line: uc.line,
          column: uc.column,
          ownerId: uc.ownerId || null,
          ownerCallableId: uc.ownerCallableId || null,
          target: targetText,
          boundSymName,
          resolvedDef,
          inputId: entry.inp.id,
        });
      } else {
        remainingUnknown.push(uc);
      }
    }
    pyFile.unknownCalls = remainingUnknown;
    if (resolvedSitesForFile.length > 0) {
      if (pyFile.metrics && typeof pyFile.metrics.unresolvedRefs === "number" && pyFile.metrics.unresolvedRefs > 0) {
        const hasUnresSinkEdge = (pyFile.internal?.edges || []).some(
          (ie) => ie && ie.target && String(ie.target).startsWith("unres:")
        );
        if (!hasUnresSinkEdge) {
          pyFile.metrics.unresolvedRefs = Math.max(0, pyFile.metrics.unresolvedRefs - resolvedSitesForFile.length);
        }
      }
      reconcileCallableStepsAndLimits(pyFile, resolvedSitesForFile);
      resolvedSitesByFile.set(pyFile.id, resolvedSitesForFile);
    }
  }

  reconcileHierarchyDefinitions(pyGraph, resolvedSitesByFile);
  reconcileDataFlowSites(pyGraph, resolvedSitesByFile);

  const extraEdges = Array.from(wsBuckets.values()).map((b) => {
    const preview = b.symbols.slice(0, 3).join(", ") + (b.symbols.length > 3 ? ` +${b.symbols.length - 3}` : "");
    return {
      ...b,
      label: preview ? `${b.kind === "import" ? "binding" : "call"}: ${preview}` : b.kind,
      lines: b.lines.sort((a, c) => a - c),
    };
  });

  return { extraEdges, linkedImportCount, linkedCallCount };
}

function applyPythonFileResourceOutputs(pyFile, webMapOrGraph) {
  const refs = Array.isArray(pyFile?.resourceRefs) ? pyFile.resourceRefs : [];
  if (refs.length === 0 || !pyFile.internal || !webMapOrGraph) return;
  let webFileMap;
  if (webMapOrGraph instanceof Map) {
    webFileMap = webMapOrGraph;
  } else {
    const fileList = Array.isArray(webMapOrGraph)
      ? webMapOrGraph
      : Array.isArray(webMapOrGraph.files)
      ? webMapOrGraph.files
      : [];
    webFileMap = new Map(
      fileList
        .filter((f) => f && (f.language === "html" || f.language === "css"))
        .map((f) => [f.id, f])
    );
  }
  if (webFileMap.size === 0) return;
  const outputs = pyFile.internal.outputs || (pyFile.internal.outputs = []);
  const edges = pyFile.internal.edges || (pyFile.internal.edges = []);
  const compIds = new Set((pyFile.internal.components || []).map((c) => c.id));
  const byTarget = new Map();

  for (const ref of refs) {
    const targetWeb = webFileMap.get(ref.targetPath);
    if (!targetWeb) continue;
    if (!byTarget.has(targetWeb.id)) {
      byTarget.set(targetWeb.id, { targetWeb, refs: [], hasDefault: false, hasNonDefault: false });
    }
    const g = byTarget.get(targetWeb.id);
    g.refs.push(ref);
    if (ref.isDefault) g.hasDefault = true;
    else g.hasNonDefault = true;
  }

  const seenOut = new Set(outputs.map((o) => o.id));
  const seenEdgeKeys = new Set(edges.map((e) => `${e.source}->${e.target}:L${e.line || 0}`));

  for (const g of byTarget.values()) {
    const { targetWeb } = g;
    const primaryRef = g.refs.find((r) => !r.isDefault) || g.refs[0];
    const isDef = g.hasDefault && !g.hasNonDefault;
    const outId = `out:res:${pyFile.id}->${targetWeb.id}`;
    const kindLabel = isDef ? "default resource" : "resource";
    const detail = isDef
      ? `Default static pathlib path (${primaryRef.expr}) -> ${targetWeb.id} (default only; callers may override at runtime)`
      : `Static __file__ pathlib path (${primaryRef.expr}) -> ${targetWeb.id} (source resource reference, not a guaranteed runtime read)`;

    if (!seenOut.has(outId)) {
      seenOut.add(outId);
      outputs.push({
        id: outId,
        kind: "output_resource",
        name: targetWeb.name,
        symbolKind: kindLabel,
        targetFile: targetWeb.id,
        isDefault: isDef,
        line: primaryRef.line,
        column: primaryRef.column || 1,
        consumers: [targetWeb.id],
        label: isDef ? `default -> ${targetWeb.id}` : `ref -> ${targetWeb.id}`,
        detail,
      });
    }

    for (const ref of g.refs) {
      let srcId = ref.ownerId && compIds.has(ref.ownerId) ? ref.ownerId : null;
      if (!srcId && ref.ownerId && ref.ownerId.startsWith("method:")) {
        const clsPart = ref.ownerId.split(":").slice(1, -1).join(":") + ":" + ref.ownerId.split(":").pop().split(".")[0];
        const clsId = `cls:${clsPart}`;
        if (compIds.has(clsId)) srcId = clsId;
      }
      if (!srcId) {
        const entryId = `entry:${pyFile.id}:__module__`;
        if (compIds.has(entryId)) srcId = entryId;
      }
      if (!srcId) continue;
      const edgeKey = `${srcId}->${outId}:L${ref.line || 0}`;
      if (seenEdgeKeys.has(edgeKey)) continue;
      seenEdgeKeys.add(edgeKey);
      edges.push({
        source: srcId,
        target: outId,
        kind: "resource",
        label: ref.isDefault ? `default: ${targetWeb.name}` : `resource: ${targetWeb.name}`,
        status: "resolved",
        line: ref.line,
        column: ref.column || 1,
        detail,
      });
    }
  }
  if (pyFile.metrics) {
    pyFile.metrics.outputs = outputs.length;
  }
}

/**
 * Link verified AST __file__-rooted pathlib resource references from Python files to actual scanned HTML/CSS files.
 * Never guesses by basename, cwd, outside-workspace paths, shadowing, or ambiguous branch variables.
 */
function linkPythonWebResourceRefs(pyGraph, webGraph) {
  const webFiles = webGraph?.files || [];
  if (webFiles.length === 0) return { extraEdges: [], linkedResourceCount: 0 };

  const webFileMap = new Map(webFiles.map((f) => [f.id, f]));
  const buckets = new Map();
  let linkedResourceCount = 0;

  for (const pyFile of pyGraph?.files || []) {
    const refs = Array.isArray(pyFile.resourceRefs) ? pyFile.resourceRefs : [];
    if (refs.length === 0) continue;

    applyPythonFileResourceOutputs(pyFile, webFileMap);

    for (const ref of refs) {
      const targetWeb = webFileMap.get(ref.targetPath);
      if (!targetWeb) continue;

      linkedResourceCount += 1;
      targetWeb.incomingFiles = Array.from(new Set([...(targetWeb.incomingFiles || []), pyFile.id])).sort();

      const key = `${pyFile.id}->${targetWeb.id}`;
      if (!buckets.has(key)) {
        buckets.set(key, {
          id: `ws:res:${key}`,
          source: pyFile.id,
          target: targetWeb.id,
          kind: "resource",
          status: "resolved",
          symbols: [],
          lines: [],
          hasDefault: false,
          hasNonDefault: false,
          isCrossLanguage: true,
        });
      }
      const b = buckets.get(key);
      if (ref.isDefault) b.hasDefault = true;
      else b.hasNonDefault = true;
      const symTag = ref.isDefault ? `${ref.expr} (default)` : ref.expr;
      if (symTag && !b.symbols.includes(symTag)) b.symbols.push(symTag);
      if (Number.isInteger(ref.line) && !b.lines.includes(ref.line)) b.lines.push(ref.line);
    }
  }

  const extraEdges = Array.from(buckets.values()).map((b) => {
    const onlyDefault = b.hasDefault && !b.hasNonDefault;
    const mixedDefault = b.hasDefault && b.hasNonDefault;
    const preview = path.posix.basename(b.target);
    const label = onlyDefault ? `default: ${preview}` : `resource: ${preview}`;
    const detail = onlyDefault
      ? `Default static pathlib resource reference from ${b.source} to ${b.target} (default argument only; callers may override at runtime)`
      : mixedDefault
      ? `Static pathlib resource references (including default argument) from ${b.source} to ${b.target} (source reference, not a guaranteed runtime read)`
      : `Static __file__-rooted pathlib resource reference from ${b.source} to ${b.target} (source reference, not a guaranteed runtime read)`;
    return {
      id: b.id,
      source: b.source,
      target: b.target,
      kind: "resource",
      status: "resolved",
      label,
      symbols: b.symbols,
      lines: b.lines.sort((a, c) => a - c),
      isDefault: onlyDefault,
      detail,
      isCrossLanguage: true,
    };
  });

  return { extraEdges, linkedResourceCount };
}

/**
 * Link explicit HTML <script src="..."> references to scanned local JS/JSX/MJS/CJS/TS/TSX/MTS/CTS files.
 * Uses safe relative path resolution (no basename guesses, no external URLs, no runtime execution).
 */
function linkHtmlScriptRefs(webGraph, jsGraph, servedRootContext = null) {
  const jsFiles = jsGraph?.files || [];
  if (jsFiles.length === 0) return { extraEdges: [], linkedScriptCount: 0 };

  const jsFileMap = new Map(jsFiles.map((f) => [f.id, f]));
  const jsFileSet = new Set(jsFiles.map((f) => f.id));
  const lowerJsMap = new Map(jsFiles.map((f) => [f.id.toLowerCase(), f.id]));
  const jsDefsByFile = new Map();
  for (const d of jsGraph?.hierarchy?.definitions || []) {
    if (!d || !d.file) continue;
    if (!jsDefsByFile.has(d.file)) jsDefsByFile.set(d.file, []);
    jsDefsByFile.get(d.file).push(d);
  }
  const htmlDocDefByFile = new Map(
    (webGraph?.hierarchy?.definitions || [])
      .filter((d) => d && d.kind === "html_document")
      .map((d) => [d.file, d])
  );

  const buckets = new Map();
  let linkedScriptCount = 0;

  for (const htmlFile of webGraph?.files || []) {
    if (!htmlFile || htmlFile.language !== "html") continue;
    const inputs = htmlFile.internal?.inputs || [];
    const docDef = htmlDocDefByFile.get(htmlFile.id) || null;

    for (const inp of inputs) {
      if (!inp || inp.webKind !== "script_ref") continue;
      const res = resolveWebReference(htmlFile.id, inp.module, jsFileSet, lowerJsMap, servedRootContext);
      if (res.status !== "resolved" || !res.targetFile) {
        if (res.ambiguous || res.escapedWorkspace || res.escapedServedRoot) {
          inp.ambiguous = Boolean(res.ambiguous);
          inp.candidates = res.candidates;
          inp.escapedWorkspace = Boolean(res.escapedWorkspace);
          inp.escapedServedRoot = Boolean(res.escapedServedRoot);
          if (res.detail) inp.detail = res.detail;
        }
        continue;
      }

      const targetJs = jsFileMap.get(res.targetFile);
      if (!targetJs) continue;

      linkedScriptCount += 1;
      inp.targetFile = targetJs.id;
      inp.status = "resolved";
      inp.detail = `HTML <script src="${inp.module}"> loads ${targetJs.id} (static reference, never executed)`;

      targetJs.incomingFiles = Array.from(new Set([...(targetJs.incomingFiles || []), htmlFile.id])).sort();
      targetJs.jsMeta = targetJs.jsMeta || {};
      targetJs.jsMeta.linkedByHtml = Array.from(new Set([...(targetJs.jsMeta.linkedByHtml || []), htmlFile.id])).sort();

      const jsDefs = jsDefsByFile.get(targetJs.id) || [];
      const targetDef =
        jsDefs.find((d) => d.kind === "entrypoint") ||
        jsDefs.find((d) => d.kind !== "class") ||
        jsDefs[0] ||
        null;

      if (docDef && Array.isArray(docDef.steps)) {
        docDef.steps.push({
          kind: "script_ref",
          status: "resolved",
          line: inp.line || 1,
          column: inp.column || 1,
          label: `script: ${targetJs.id}`,
          targetDefId: targetDef ? targetDef.id : null,
          targetFile: targetJs.id,
          targetLine: targetDef ? targetDef.line : null,
          targetColumn: targetDef ? targetDef.selectionColumn || 1 : null,
          targetName: targetJs.id,
          detail: inp.detail,
        });
      }

      const key = `${htmlFile.id}->${targetJs.id}`;
      if (!buckets.has(key)) {
        buckets.set(key, {
          id: `ws:web:script:${key}`,
          source: htmlFile.id,
          target: targetJs.id,
          kind: "script_ref",
          status: "resolved",
          symbols: [],
          lines: [],
          isCrossLanguage: true,
        });
      }
      const b = buckets.get(key);
      if (inp.module && !b.symbols.includes(inp.module)) b.symbols.push(inp.module);
      if (Number.isInteger(inp.line) && !b.lines.includes(inp.line)) b.lines.push(inp.line);
    }
  }

  const extraEdges = Array.from(buckets.values()).map((b) => {
    const preview = b.symbols.slice(0, 2).join(", ") + (b.symbols.length > 2 ? ` +${b.symbols.length - 2}` : "");
    return {
      ...b,
      label: preview ? `script: ${preview}` : "script",
      lines: b.lines.sort((a, c) => a - c),
      detail: `HTML <script src> link from ${b.source} to ${b.target}${preview ? ` (${preview})` : ""}`,
    };
  });

  return { extraEdges, linkedScriptCount };
}

/**
 * Link static JS/TS navigation references (`window.location`, `location.href`, `window.open`,
 * `history.pushState`, JSX `<a href>`) to local HTML documents using served roots and safe path rules.
 */
function linkJsWebNavRefs(jsGraph, webGraph, servedRootContext = null) {
  const htmlFiles = (webGraph?.files || []).filter((f) => f && f.language === "html");
  const allWebFiles = webGraph?.files || [];
  if (allWebFiles.length === 0 || !(jsGraph?.files || []).length) {
    return { extraEdges: [], linkedNavCount: 0 };
  }

  const webFileMap = new Map(allWebFiles.map((f) => [f.id, f]));
  const htmlSet = new Set(htmlFiles.map((f) => f.id));
  const htmlLower = new Map(htmlFiles.map((f) => [f.id.toLowerCase(), f.id]));
  const allWebSet = new Set(allWebFiles.map((f) => f.id));
  const allWebLower = new Map(allWebFiles.map((f) => [f.id.toLowerCase(), f.id]));

  const jsDefsById = new Map(
    (jsGraph?.hierarchy?.definitions || []).map((d) => [d.id, d])
  );
  const webDefsByFile = new Map();
  for (const d of webGraph?.hierarchy?.definitions || []) {
    if (!d || !d.file) continue;
    if (!webDefsByFile.has(d.file)) webDefsByFile.set(d.file, d);
  }

  const buckets = new Map();
  let linkedNavCount = 0;

  for (const jsFile of jsGraph.files || []) {
    const navRefs = Array.isArray(jsFile?.webNavRefs) ? jsFile.webNavRefs : [];
    if (navRefs.length === 0) continue;

    const resolvedDecisions = [];
    const outputs = jsFile.internal?.outputs || (jsFile.internal ? (jsFile.internal.outputs = []) : []);
    const internalEdges = jsFile.internal?.edges || (jsFile.internal ? (jsFile.internal.edges = []) : []);

    for (let idx = 0; idx < navRefs.length; idx += 1) {
      const nr = navRefs[idx];
      if (!nr || !nr.rawTarget) continue;

      let res = resolveWebReference(jsFile.id, nr.rawTarget, htmlSet, htmlLower, servedRootContext, {
        allowDirectoryIndex: true,
      });
      if (res.status === "unresolved" && !res.ambiguous && !res.escapedWorkspace && !res.escapedServedRoot) {
        res = resolveWebReference(jsFile.id, nr.rawTarget, allWebSet, allWebLower, servedRootContext, {
          allowDirectoryIndex: true,
        });
      }

      resolvedDecisions.push({
        ...nr,
        status: res.status,
        targetFile: res.targetFile || null,
        ambiguous: Boolean(res.ambiguous),
        candidates: res.candidates,
        escapedWorkspace: Boolean(res.escapedWorkspace),
        escapedServedRoot: Boolean(res.escapedServedRoot),
        servedRoot: res.servedRoot || null,
        urlPrefix: res.urlPrefix || null,
        detail: res.detail || null,
      });

      if (res.status !== "resolved" || !res.targetFile) continue;
      const targetWeb = webFileMap.get(res.targetFile);
      if (!targetWeb) continue;

      linkedNavCount += 1;
      const outId = `out:nav:${jsFile.id}:${idx}:${nr.line || 1}`;
      const ownerDef = nr.ownerDefId ? jsDefsById.get(nr.ownerDefId) : null;
      const ownerComponentId = ownerDef
        ? ownerDef.parentId || ownerDef.id
        : `entry:${jsFile.id}`;

      outputs.push({
        id: outId,
        kind: "output_nav",
        name: targetWeb.id,
        rawTarget: nr.rawTarget,
        targetFile: targetWeb.id,
        line: nr.line || 1,
        label: `nav: ${nr.rawTarget}`,
        detail: `JS/TS navigation (${nr.kind}) to ${targetWeb.id}${res.servedRoot ? ` via served root '${res.servedRoot}'` : ""}`,
      });

      if (jsFile.internal?.components?.some((c) => c.id === ownerComponentId)) {
        internalEdges.push({
          source: ownerComponentId,
          target: outId,
          kind: "navigation",
          label: `nav: ${targetWeb.name || targetWeb.id}`,
          status: "resolved",
          line: nr.line || 1,
          detail: `Navigates to ${targetWeb.id}`,
        });
      }

      const targetDocDef = webDefsByFile.get(targetWeb.id) || null;
      if (ownerDef && Array.isArray(ownerDef.steps)) {
        ownerDef.steps.push({
          kind: "nav_link",
          status: "resolved",
          line: nr.line || 1,
          column: nr.column || 1,
          label: `nav: ${nr.rawTarget} -> ${targetWeb.id}`,
          targetDefId: targetDocDef ? targetDocDef.id : null,
          targetFile: targetWeb.id,
          targetLine: targetDocDef ? targetDocDef.line : 1,
          targetColumn: 1,
          targetName: targetWeb.id,
          detail: `Navigates to ${targetWeb.id}`,
        });
      }

      targetWeb.incomingFiles = Array.from(new Set([...(targetWeb.incomingFiles || []), jsFile.id])).sort();
      targetWeb.webMeta = targetWeb.webMeta || {};
      targetWeb.webMeta.linkedByJs = Array.from(new Set([...(targetWeb.webMeta.linkedByJs || []), jsFile.id])).sort();

      const key = `${jsFile.id}->${targetWeb.id}`;
      if (!buckets.has(key)) {
        buckets.set(key, {
          id: `ws:js:nav:${key}`,
          source: jsFile.id,
          target: targetWeb.id,
          kind: "navigation",
          status: "resolved",
          symbols: [],
          lines: [],
          isCrossLanguage: true,
        });
      }
      const b = buckets.get(key);
      if (nr.rawTarget && !b.symbols.includes(nr.rawTarget)) b.symbols.push(nr.rawTarget);
      if (Number.isInteger(nr.line) && !b.lines.includes(nr.line)) b.lines.push(nr.line);
    }

    jsFile.resolvedWebNavRefs = resolvedDecisions;
  }

  const extraEdges = Array.from(buckets.values()).map((b) => {
    const preview = b.symbols.slice(0, 2).join(", ") + (b.symbols.length > 2 ? ` +${b.symbols.length - 2}` : "");
    return {
      ...b,
      label: preview ? `nav: ${preview}` : "navigation",
      lines: b.lines.sort((a, c) => a - c),
      detail: `JS/TS navigation link from ${b.source} to ${b.target}${preview ? ` (${preview})` : ""}`,
    };
  });

  return { extraEdges, linkedNavCount };
}

module.exports = {
  ANON_NS_SEGMENT_RE,
  isAnonymousNsSegment,
  stripAnonNsSegments,
  stripCppLex,
  stripCppComments,
  extractCppPythonBindings,
  linkExplicitCrossLanguageBindings,
  linkPythonWebResourceRefs,
  linkHtmlScriptRefs,
  linkJsWebNavRefs,
  applyPythonFileResourceOutputs,
};
