const { matchProviderSymbol, selectPreparedSymbol, sameProviderSite, providerSiteNamesSymbol } = require("./providerSymbolIdentity");
const fs = require("fs");
const path = require("path");
const { toPosixRel, uriToFsPath } = require("./languageRouter");
const { stripCppLex, isAnonymousNsSegment, stripAnonNsSegments } = require("./crossLangBindings");

const HEADER_EXTS = new Set([".hpp", ".hh", ".hxx", ".h"]);
const MAX_READ_BYTES = 2 * 1024 * 1024;
const DEFAULT_CALL_HIERARCHY_BUDGET = 120;
const DEFAULT_DEFINITION_BUDGET = 150;
const DEFAULT_FALLBACK_DEF_BUDGET = 32;
const DEFAULT_FALLBACK_PER_FILE_CAP = 12;

function isHeaderFile(relPath) {
  return HEADER_EXTS.has(path.extname(relPath || "").toLowerCase());
}

function extractCppIncludes(text) {
  const lines = String(text || "").split(/\r?\n/);
  const includes = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    const bStart = line.indexOf("/*");
    if (bStart !== -1) {
      const bEnd = line.indexOf("*/", bStart + 2);
      if (bEnd === -1) {
        line = line.slice(0, bStart);
        inBlock = true;
      } else {
        line = line.slice(0, bStart) + " " + line.slice(bEnd + 2);
      }
    }
    const sl = line.indexOf("//");
    if (sl !== -1) line = line.slice(0, sl);
    const m = line.match(/^\s*#\s*include\s*([<"])([^>"]+)[>"]/);
    if (m) includes.push({ line: i + 1, isSystem: m[1] === "<", rawTarget: m[2].trim() });
  }
  return { lines, includes };
}

function buildIncludeResolver(cppFiles) {
  const fileSet = new Set(cppFiles);
  const lowerMap = new Map();
  const byBase = new Map();
  for (const rel of cppFiles) {
    lowerMap.set(rel.toLowerCase(), rel);
    const base = path.posix.basename(rel).toLowerCase();
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base).push(rel);
  }
  return (fromFile, inc) => {
    if (inc.isSystem) return { status: "external", targetFile: null };
    const raw = inc.rawTarget.replace(/\\/g, "/");
    const dir = path.posix.dirname(fromFile);
    for (const c of [dir === "." ? raw : path.posix.normalize(path.posix.join(dir, raw)), path.posix.normalize(raw)]) {
      if (fileSet.has(c)) return { status: "resolved", targetFile: c };
      if (lowerMap.has(c.toLowerCase())) return { status: "resolved", targetFile: lowerMap.get(c.toLowerCase()) };
    }
    const suffix = cppFiles.filter((f) => f === raw || f.endsWith("/" + raw));
    if (suffix.length === 1) return { status: "resolved", targetFile: suffix[0] };
    const baseMatches = byBase.get(path.posix.basename(raw).toLowerCase()) || [];
    if (!raw.includes("/") && baseMatches.length === 1) return { status: "resolved", targetFile: baseMatches[0] };
    return { status: "unresolved", targetFile: null };
  };
}

function symbolKindMap(vscode) {
  const sk = (vscode && vscode.SymbolKind) || {};
  return {
    Namespace: sk.Namespace ?? 2, Class: sk.Class ?? 4, Method: sk.Method ?? 5,
    Constructor: sk.Constructor ?? 8, Enum: sk.Enum ?? 9, Interface: sk.Interface ?? 10,
    Function: sk.Function ?? 11, Struct: sk.Struct ?? 22,
  };
}

function splitSymbolNameAndParams(name) {
  const s = String(name || "").trim();
  if (!s) return { base: "", params: "" };
  const qualMatch = s.match(/(\s*(?:const|volatile|noexcept(?:\([^)]*\))?|override|final|&&?|->\s*[^()]+)*)\s*$/);
  const tailIdx = qualMatch ? qualMatch.index : s.length;
  const qualifiers = qualMatch && qualMatch[1] ? qualMatch[1].replace(/\s+/g, " ").trim() : "";
  if (tailIdx > 0 && s[tailIdx - 1] === ")") {
    let depth = 0;
    let openIdx = -1;
    for (let i = tailIdx - 1; i >= 0; i -= 1) {
      if (s[i] === ")") depth += 1;
      else if (s[i] === "(") {
        depth -= 1;
        if (depth === 0) {
          openIdx = i;
          break;
        }
      }
    }
    if (openIdx > 0) {
      const before = s.slice(0, openIdx).trimEnd();
      const parenSlice = s.slice(openIdx, tailIdx);
      if (before && !before.endsWith("operator") && !isAnonymousNsSegment(parenSlice.trim())) {
        const cleanParen = parenSlice.replace(/\s+/g, " ").trim();
        return { base: before.trim(), params: qualifiers ? `${cleanParen} ${qualifiers}` : cleanParen };
      }
    }
  }
  return { base: s, params: "" };
}

function extractParenParams(text) {
  const s = String(text || "").trim();
  if (!s) return "";
  if (s.startsWith("(")) {
    const closeIdx = s.indexOf(")");
    const head = closeIdx !== -1 ? s.slice(0, closeIdx + 1).trim() : "";
    if (head && isAnonymousNsSegment(head)) {
      return splitSymbolNameAndParams(s).params;
    }
  } else {
    return splitSymbolNameAndParams(s).params;
  }
  const start = s.indexOf("(");
  if (start === -1) return "";
  let depth = 0;
  for (let i = start; i < s.length; i += 1) {
    if (s[i] === "(") depth += 1;
    else if (s[i] === ")" && --depth === 0) {
      const inner = s.slice(start, i + 1).replace(/\s+/g, " ").trim();
      const tail = s.slice(i + 1).match(/^\s*(const\b(?:\s*noexcept)?|noexcept\b)?/);
      return tail && tail[1] ? `${inner} ${tail[1].replace(/\s+/g, " ")}` : inner;
    }
  }
  return "";
}

function stripParams(name) {
  return splitSymbolNameAndParams(name).base;
}

function isDeclarationInSource(fileId, range, lines) {
  if (!range || !Array.isArray(lines)) return false;
  const startL = Math.max(0, range.start ? range.start.line : 0);
  const endL = Math.min(lines.length - 1, range.end ? range.end.line : startL);
  const maxCheckEnd = isHeaderFile(fileId) ? Math.min(lines.length - 1, Math.max(endL, startL + 12)) : endL;
  const rawSnippet = lines.slice(startL, maxCheckEnd + 1).join("\n");
  const { codeOnly } = stripCppLex(rawSnippet);
  const semi = codeOnly.indexOf(";");
  const brace = codeOnly.indexOf("{");
  if (!isHeaderFile(fileId)) {
    // In implementation files, treat as declaration only if a 1-line prototype ends with ';' before any '{'
    return startL === endL && semi !== -1 && (brace === -1 || semi < brace);
  }
  return semi !== -1 && (brace === -1 || semi < brace);
}

function makeUniqueQualname(nsChain, classChain, rawBaseName) {
  const parts = [];
  let hasAnonymous = false;
  for (const n of nsChain) {
    const stripped = stripAnonNsSegments(n);
    if (stripped.hasAnonymous) hasAnonymous = true;
    for (const seg of stripped.clean.split("::").filter(Boolean)) {
      if (!parts.includes(seg)) parts.push(seg);
    }
  }
  const cleanBase = rawBaseName.replace(/^\s*::/, "");
  if (cleanBase.includes("::")) {
    const stripped = stripAnonNsSegments(cleanBase);
    if (stripped.hasAnonymous) hasAnonymous = true;
    for (const seg of stripped.clean.split("::").filter(Boolean)) {
      if (parts[parts.length - 1] !== seg) parts.push(seg);
    }
  } else {
    for (const c of classChain) {
      const stripped = stripAnonNsSegments(c);
      if (stripped.hasAnonymous) hasAnonymous = true;
      for (const seg of stripped.clean.split("::").filter(Boolean)) {
        if (parts[parts.length - 1] !== seg) parts.push(seg);
      }
    }
    if (cleanBase) {
      const stripped = stripAnonNsSegments(cleanBase);
      if (stripped.hasAnonymous) hasAnonymous = true;
      if (stripped.clean) parts.push(stripped.clean);
    }
  }
  return { qualBase: parts.join("::"), hasAnonymous };
}

function convertFlatSymbols(flatSyms, SK) {
  const byContainer = new Map();
  const roots = [];
  for (const s of flatSyms) {
    const range = s.location?.range || s.range;
    if (!range) continue;
    const node = { name: s.name, detail: s.detail || "", kind: s.kind, range, selectionRange: s.selectionRange || range, children: [] };
    if (!s.containerName) roots.push(node);
    else {
      if (!byContainer.has(s.containerName)) byContainer.set(s.containerName, []);
      byContainer.get(s.containerName).push(node);
    }
  }
  for (const r of roots) {
    if (byContainer.has(r.name)) r.children.push(...byContainer.get(r.name));
  }
  for (const [cname, list] of byContainer.entries()) {
    if (!roots.some((r) => r.name === cname)) {
      roots.push({ name: cname, detail: "", kind: SK.Namespace, range: list[0].range, selectionRange: list[0].selectionRange, children: list });
    }
  }
  return roots;
}

function isStaticTuPrivateFunction(lines, startLine, selLine, fileId, ownerClass) {
  if (ownerClass || isHeaderFile(fileId) || !Array.isArray(lines)) return false;
  const fromIdx = Math.max(0, (startLine || 1) - 3);
  const toIdx = Math.min(lines.length, Math.max(startLine || 1, selLine || startLine || 1));
  const snippet = lines.slice(fromIdx, toIdx).join("\n");
  const { codeOnly } = stripCppLex(snippet);
  // Keep only the declaration prefix after any earlier statement boundary (`;` or `}`) and before `(`
  const parenIdx = codeOnly.indexOf("(");
  let prefix = parenIdx !== -1 ? codeOnly.slice(0, parenIdx) : codeOnly;
  const lastSep = Math.max(prefix.lastIndexOf(";"), prefix.lastIndexOf("}"), prefix.lastIndexOf("{"));
  if (lastSep !== -1) prefix = prefix.slice(lastSep + 1);
  return /\bstatic\b/.test(prefix);
}

function extractSymbolsFromProvider(rawSyms, fileId, lines, vscode) {
  if (!Array.isArray(rawSyms) || rawSyms.length === 0) return [];
  const SK = symbolKindMap(vscode);
  const tree = rawSyms.some((s) => s && !s.range && s.location) ? convertFlatSymbols(rawSyms, SK) : rawSyms;
  const records = [];

  function walk(syms, nsChain, classChain, parentClassId, inAnonNs = false) {
    for (const sym of syms) {
      if (!sym || !sym.range) continue;
      const startLine = Math.max(1, sym.range.start.line + 1);
      const endLine = Math.max(startLine, sym.range.end ? sym.range.end.line + 1 : startLine);
      const sel = sym.selectionRange || sym.range;
      const selLine = Math.max(1, sel.start.line + 1);
      const selCol = Math.max(1, sel.start.character + 1);

      if (sym.kind === SK.Namespace) {
        const nsName = String(sym.name || "").trim();
        const strippedNs = stripAnonNsSegments(nsName);
        const nextNs = strippedNs.clean
          ? [...nsChain, ...strippedNs.clean.split("::").filter(Boolean)]
          : nsChain;
        if (Array.isArray(sym.children) && sym.children.length > 0) {
          walk(sym.children, nextNs, classChain, parentClassId, inAnonNs || strippedNs.hasAnonymous);
        }
        continue;
      }
      if (sym.kind === SK.Class || sym.kind === SK.Struct || sym.kind === SK.Interface || sym.kind === SK.Enum) {
        const clsName = stripParams(sym.name);
        if (!clsName) continue;
        const qualInfo = makeUniqueQualname(nsChain, classChain, clsName);
        const qual = qualInfo.qualBase;
        const clsAnon = Boolean(inAnonNs || qualInfo.hasAnonymous);
        const clsId = `cpp:cls:${fileId}:${qual}@L${startLine}`;
        records.push({
          id: clsId, file: fileId, kind: "class", name: clsName, qualname: qual,
          signature: `${sym.kind === SK.Struct ? "struct" : sym.kind === SK.Enum ? "enum" : "class"} ${qual}`,
          line: startLine, endLine, selectionLine: selLine, selectionColumn: selCol,
          isDeclaration: false, ownerClass: null, parentId: parentClassId || null, paramsKey: "",
          inAnonymousNamespace: clsAnon,
        });
        if (Array.isArray(sym.children) && sym.children.length > 0) {
          walk(sym.children, nsChain, [...classChain, clsName], clsId, clsAnon);
        }
        continue;
      }
      if (sym.kind === SK.Function || sym.kind === SK.Method || sym.kind === SK.Constructor) {
        const rawBase = stripParams(sym.name);
        if (!rawBase) continue;
        const rawDetail = String(sym.detail || "").trim();
        const detailStripped = rawDetail && !rawDetail.startsWith("(")
          ? stripAnonNsSegments(rawDetail)
          : { clean: "", hasAnonymous: rawDetail ? isAnonymousNsSegment(rawDetail) : false };
        const cleanDetail = detailStripped.clean;
        const detailClass =
          classChain.length === 0 &&
          !rawBase.includes("::") &&
          cleanDetail &&
          !/^(?:declaration|definition|prototype)$/i.test(cleanDetail) &&
          /^[A-Za-z_~][A-Za-z0-9_:<>]*$/.test(cleanDetail)
            ? cleanDetail.split("::").filter(Boolean)
            : [];
        const effClassChain = classChain.length > 0 ? classChain : detailClass;
        const params = extractParenParams(sym.name) || extractParenParams(sym.detail) || extractParenParams(lines[selLine - 1] || lines[startLine - 1] || "") || "()";
        const qualInfo = makeUniqueQualname(nsChain, effClassChain, rawBase);
        const qualBase = qualInfo.qualBase;
        const isAnon = Boolean(inAnonNs || qualInfo.hasAnonymous || detailStripped.hasAnonymous);
        const shortName = rawBase.includes("::") ? rawBase.split("::").pop() : rawBase;
        const qualWithSig = `${qualBase}${params}`;
        const segs = qualBase.split("::");
        const ownerClass = effClassChain.length > 0
          ? makeUniqueQualname(nsChain, effClassChain.slice(0, -1), effClassChain[effClassChain.length - 1]).qualBase
          : segs.length >= 2 && rawBase.includes("::") ? segs.slice(0, -1).join("::") : null;
        const isMain = !isAnon && qualBase === "main" && effClassChain.length === 0 && nsChain.length === 0;
        const kind = isMain ? "entrypoint" : ownerClass || sym.kind === SK.Method || sym.kind === SK.Constructor ? "method" : "function";
        const isTuPrivate = kind === "function" && isStaticTuPrivateFunction(lines, startLine, selLine, fileId, ownerClass);
        records.push({
          id: `${isMain ? "entry" : "fn"}:${fileId}:${qualWithSig}@L${startLine}`,
          file: fileId, kind, name: `${shortName}${params}`, shortName, qualname: qualWithSig,
          qualBase, paramsKey: params, signature: qualWithSig, line: startLine, endLine,
          selectionLine: selLine, selectionColumn: selCol, isDeclaration: isDeclarationInSource(fileId, sym.range, lines),
          ownerClass, parentId: parentClassId || null, entryKind: isMain ? "cpp_main" : undefined,
          inAnonymousNamespace: isAnon, isTuPrivate,
        });
      }
      if (Array.isArray(sym.children) && sym.children.length > 0) walk(sym.children, nsChain, classChain, parentClassId, inAnonNs);
    }
  }
  walk(tree, [], [], null, false);
  return records;
}

const makePos = (vscode, l, c) => (vscode?.Position ? new vscode.Position(l, c) : { line: l, character: c });
const makeUri = (vscode, fsPath) => (vscode?.Uri?.file ? vscode.Uri.file(fsPath) : { scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });

async function safeExec(vscode, command, ...args) {
  const optArg = args.length > 0 && args[args.length - 1] && args[args.length - 1].__providerRuntime
    ? args.pop()
    : null;
  const runtime = optArg ? optArg.__providerRuntime : null;
  const skipCache = Boolean(optArg && optArg.skipCache);
  if (runtime) {
    if (command === "vscode.executeDocumentSymbolProvider" && args[0]) {
      return runtime.getDocumentSymbols(uriToFsPath(args[0]), { uri: args[0], skipCache });
    }
    if (command === "vscode.executeDefinitionProvider" && args[0] && args[1]) {
      return runtime.getDefinitionLocations(uriToFsPath(args[0]), args[1].line, args[1].character, { uri: args[0], skipCache });
    }
    if (command === "vscode.prepareCallHierarchy" && args[0] && args[1]) {
      return runtime.prepareCallHierarchy(uriToFsPath(args[0]), args[1].line, args[1].character, { uri: args[0] });
    }
    if (command === "vscode.provideOutgoingCalls" && args[0]) {
      return runtime.provideOutgoingCalls(args[0]);
    }
  }
  if (!vscode?.commands?.executeCommand) return { ok: false, result: null };
  try {
    return { ok: true, result: await vscode.commands.executeCommand(command, ...args) };
  } catch (err) {
    return { ok: false, result: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function normalizeParamSig(sig) {
  return String(sig || "").replace(/\s+/g, " ").replace(/\s*([(),*&<>])\s*/g, "$1").trim();
}

const CPP_TYPE_KEYWORDS = new Set([
  "void", "bool", "char", "wchar_t", "char8_t", "char16_t", "char32_t",
  "short", "int", "long", "float", "double", "signed", "unsigned", "auto",
  "const", "volatile", "restrict", "struct", "class", "enum", "union", "typename",
  "size_t", "ssize_t", "ptrdiff_t", "intptr_t", "uintptr_t",
  "int8_t", "int16_t", "int32_t", "int64_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t",
]);

function stripSingleParamName(rawParam) {
  let p = String(rawParam || "").replace(/\s+/g, " ").trim();
  if (!p || p === "...") return p;
  // Remove top-level default value `= ...`
  let angle = 0;
  let paren = 0;
  for (let i = 0; i < p.length; i += 1) {
    const c = p[i];
    if (c === "<") angle += 1;
    else if (c === ">" && angle > 0) angle -= 1;
    else if (c === "(") paren += 1;
    else if (c === ")" && paren > 0) paren -= 1;
    else if (c === "=" && angle === 0 && paren === 0) {
      p = p.slice(0, i).trim();
      break;
    }
  }
  // Function pointer param like `int (*cb)(double)` -> strip inner identifier name `cb`
  if (/\(\s*\*\s*[A-Za-z_][A-Za-z0-9_]*\s*\)/.test(p)) {
    return p.replace(/\(\s*\*\s*[A-Za-z_][A-Za-z0-9_]*\s*\)/, "(*)").replace(/\s*([(),*&<>])\s*/g, "$1");
  }
  // Trailing array brackets `int arr[4]` -> `int[4]`
  const arrMatch = p.match(/^(.*?)(\s+[A-Za-z_][A-Za-z0-9_]*)(\s*\[[^\]]*\])$/);
  if (arrMatch) {
    const before = arrMatch[1].trim();
    const ident = arrMatch[2].trim();
    if (before && !CPP_TYPE_KEYWORDS.has(ident)) {
      return `${before}${arrMatch[3]}`.replace(/\s*([(),*&<>])\s*/g, "$1");
    }
  }
  // Trailing identifier after whitespace or */&/>
  const m = p.match(/^(.*?(?:\s|\*|&|>))\s*([A-Za-z_][A-Za-z0-9_]*)$/);
  if (m) {
    const head = m[1].trim();
    const tail = m[2].trim();
    if (head && !CPP_TYPE_KEYWORDS.has(tail) && !head.endsWith("::")) {
      return head.replace(/\s*([(),*&<>])\s*/g, "$1");
    }
  }
  return p.replace(/\s*([(),*&<>])\s*/g, "$1");
}

function normalizeCppParamTypes(sig) {
  const s = String(sig || "").trim();
  const openIdx = s.indexOf("(");
  if (openIdx === -1) return normalizeParamSig(s);
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < s.length; i += 1) {
    if (s[i] === "(") depth += 1;
    else if (s[i] === ")" && --depth === 0) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return normalizeParamSig(s);
  const inner = s.slice(openIdx + 1, closeIdx).trim();
  const qualTail = s.slice(closeIdx + 1).replace(/\s+/g, " ").trim();
  if (!inner || inner === "void") {
    return qualTail ? `() ${qualTail}` : "()";
  }
  const params = [];
  let start = 0;
  let pDepth = 0;
  let aDepth = 0;
  let bDepth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const c = inner[i];
    if (c === "(") pDepth += 1;
    else if (c === ")" && pDepth > 0) pDepth -= 1;
    else if (c === "<") aDepth += 1;
    else if (c === ">" && aDepth > 0 && inner[i - 1] !== "-") aDepth -= 1;
    else if (c === "[") bDepth += 1;
    else if (c === "]" && bDepth > 0) bDepth -= 1;
    else if (c === "," && pDepth === 0 && aDepth === 0 && bDepth === 0) {
      params.push(stripSingleParamName(inner.slice(start, i)));
      start = i + 1;
    }
  }
  params.push(stripSingleParamName(inner.slice(start)));
  const normInner = `(${params.join(",")})`;
  return qualTail ? `${normInner} ${qualTail}` : normInner;
}

function matchCallItemToDef(item, targetFile, defsByFile) {
  return matchProviderSymbol((defsByFile.get(targetFile) || []).filter(d => d.kind !== "class"),
    item?.selectionRange, item);
}

async function linkDeclarations(vscode, root, fileInfos, defsByFile, allDefsById, defBudget, shouldCancel, providerWaitMs = 0, runtime = null) {
  const declToDefId = new Map();
  let queries = 0;
  let checkedDeclWait = false;
  for (const def of allDefsById.values()) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    if (!def.isDeclaration || def.kind === "class") continue;
    if (queries++ >= defBudget) break;
    let res = await safeExec(vscode, "vscode.executeDefinitionProvider", fileInfos.get(def.file).uri, makePos(vscode, def.selectionLine - 1, def.selectionColumn - 1), { __providerRuntime: runtime });
    if (!checkedDeclWait && res.ok && (!res.result || (Array.isArray(res.result) && res.result.length === 0)) && providerWaitMs > 0) {
      const deadline = Date.now() + Math.min(providerWaitMs, 2000);
      while (Date.now() < deadline && !shouldCancel()) {
        await new Promise((r) => setTimeout(r, 250));
        res = await safeExec(vscode, "vscode.executeDefinitionProvider", fileInfos.get(def.file).uri, makePos(vscode, def.selectionLine - 1, def.selectionColumn - 1), { __providerRuntime: runtime, skipCache: true });
        if (res.ok && ((Array.isArray(res.result) && res.result.length > 0) || (!Array.isArray(res.result) && res.result))) break;
      }
    }
    checkedDeclWait = true;
    if (!res.ok || !res.result) continue;
    const locs = Array.isArray(res.result) ? res.result : [res.result];
    const matches = new Map();
    let uncertain = false;
    for (const loc of locs) {
      const fsPath = uriToFsPath(loc?.targetUri || loc?.uri);
      const range = loc?.targetSelectionRange || loc?.targetRange || loc?.range;
      const file = fsPath ? toPosixRel(root, fsPath) : null;
      if (!file || !range?.start) { uncertain = true; continue; }
      if (file === def.file && range.start.line + 1 === def.selectionLine &&
          range.start.character + 1 === def.selectionColumn) continue;
      const match = matchProviderSymbol((defsByFile.get(file) || []).filter(d => !d.isDeclaration && d.kind !== "class"), range);
      if (match.status === "unique" && match.def.shortName === def.shortName)
        matches.set(match.def.id, match.def);
      else uncertain = true;
    }
    if (!uncertain && matches.size === 1) {
      const exact = [...matches.values()][0];
      def.definitionTarget = { file: exact.file, line: exact.line, column: exact.selectionColumn, defId: exact.id };
      exact.declarationTarget = { file: def.file, line: def.line, column: def.selectionColumn, defId: def.id };
      declToDefId.set(def.id, exact.id);
    }
  }
  const totalDecls = Array.from(allDefsById.values()).filter((d) => d.isDeclaration && d.kind !== "class").length;
  return { declToDefId, defBudgetHit: totalDecls > defBudget };
}

const DYNAMIC_FOREIGN_CPP_APIS = new Set([
  "dlsym",
  "GetProcAddress",
  "PyObject_Call",
  "PyObject_CallObject",
  "PyObject_CallFunction",
  "PyObject_CallFunctionObjArgs",
  "PyObject_CallMethod",
  "PyObject_CallMethodObjArgs",
  "PyObject_Vectorcall",
  "PyObject_VectorcallMethod",
  "PyObject_CallNoArgs",
  "PyObject_CallOneArg",
]);

const CPP_NON_CALL_KEYWORDS = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "catch", "return",
  "sizeof", "alignof", "decltype", "typeid", "noexcept", "throw", "new", "delete",
  "static_cast", "dynamic_cast", "const_cast", "reinterpret_cast",
  "int", "long", "short", "char", "float", "double", "bool", "void",
  "unsigned", "signed", "size_t", "auto", "wchar_t", "char16_t", "char32_t",
  "defined", "typeof", "__typeof__", "PYBIND11_MODULE",
]);

/**
 * Scan the braced `{ ... }` body of a C++ function/method using pre-lexed `codeOnly` lines
 * (comments and string literals already blanked) to detect concrete call-site tokens without
 * mistaking true leaf functions or forward declarations for missing outgoing calls.
 */
function scanCppBodyCallCandidates(info, def) {
  if (!info || !info.rawText || !def || def.isDeclaration || def.kind === "class") {
    return { hasBody: false, candidates: [] };
  }
  if (!info._codeLines) {
    info._codeLines = stripCppLex(info.rawText).codeOnly.split(/\r?\n/);
  }
  const codeLines = info._codeLines;
  const maxOpenLine = Math.min(codeLines.length, Math.max(def.endLine || def.line, def.line + 8));

  let openLn = -1;
  let openCol = -1;
  let parenDepth = 0;
  for (let ln = def.line; ln <= maxOpenLine; ln += 1) {
    const lineText = codeLines[ln - 1] || "";
    if (/^\s*#/.test(lineText)) continue;
    for (let i = 0; i < lineText.length; i += 1) {
      const ch = lineText[i];
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === ";" && parenDepth === 0) {
        return { hasBody: false, candidates: [] };
      } else if (ch === "{") {
        openLn = ln;
        openCol = i + 1;
        break;
      }
    }
    if (openLn !== -1) break;
  }
  if (openLn === -1) return { hasBody: false, candidates: [] };

  // Determine exact closing brace line so trailing tokens outside this body are excluded
  const maxBodyLine = Math.min(codeLines.length, Math.max(def.endLine || openLn, openLn + 400));
  let braceDepth = 0;
  let closeLn = openLn;
  for (let ln = openLn; ln <= maxBodyLine; ln += 1) {
    const lineText = codeLines[ln - 1] || "";
    const startCol = ln === openLn ? openCol - 1 : 0;
    let done = false;
    for (let i = startCol; i < lineText.length; i += 1) {
      if (lineText[i] === "{") braceDepth += 1;
      else if (lineText[i] === "}") {
        braceDepth -= 1;
        if (braceDepth === 0) {
          closeLn = ln;
          done = true;
          break;
        }
      }
    }
    closeLn = ln;
    if (done) break;
  }

  const candidates = [];
  const seenCallPositions = new Set();
  const callRe = /(?:->|\.)?((?:[A-Za-z_][A-Za-z0-9_]*::)*[A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (let ln = openLn; ln <= closeLn; ln += 1) {
    const lineText = codeLines[ln - 1] || "";
    if (!lineText.trim() || /^\s*#/.test(lineText)) continue;
    const startOffset = ln === openLn ? openCol : 0;
    const slice = lineText.slice(startOffset);
    callRe.lastIndex = 0;
    let cm;
    while ((cm = callRe.exec(slice)) !== null) {
      const rawCallee = cm[1];
      const shortName = rawCallee.split("::").pop();
      if (CPP_NON_CALL_KEYWORDS.has(shortName)) continue;
      // Point strictly to the final identifier segment (never the namespace/class prefix)
      const col1 = startOffset + cm.index + cm[0].indexOf(rawCallee) + (rawCallee.length - shortName.length) + 1;
      const posKey = `${ln}:${col1}`;
      if (seenCallPositions.has(posKey)) continue;
      seenCallPositions.add(posKey);
      const expr = extractCppCallSnippet(info.lines, ln, col1, `${rawCallee}()`);
      candidates.push({ ln, col1, rawCallee, shortName, expr, isDynamic: isDynamicCppCallName(shortName) });
    }
  }
  return { hasBody: true, candidates };
}

function isDynamicCppCallName(baseName) {
  const clean = String(baseName || "").trim();
  if (!clean) return false;
  if (DYNAMIC_FOREIGN_CPP_APIS.has(clean)) return true;
  return /^PyObject_(?:Vector)?[Cc]all/.test(clean);
}

function extractCppCallSnippet(lines, line1, col1, fallbackName) {
  if (!Array.isArray(lines) || line1 < 1 || line1 > lines.length) return fallbackName;
  const rawLine = String(lines[line1 - 1] || "");
  if (!rawLine.trim()) return fallbackName;
  const startIdx = Math.max(0, Math.min(rawLine.length - 1, (col1 || 1) - 1));
  // Walk backward slightly if col points to member name after '.' or '->' or '::'
  let left = startIdx;
  while (left > 0 && /[A-Za-z0-9_:.\->]/.test(rawLine[left - 1])) {
    left -= 1;
  }
  const tail = rawLine.slice(left);
  const parenStart = tail.indexOf("(");
  if (parenStart !== -1 && parenStart <= 64) {
    let depth = 0;
    for (let i = parenStart; i < tail.length && i < 120; i += 1) {
      if (tail[i] === "(") depth += 1;
      else if (tail[i] === ")" && --depth === 0) {
        const snippet = tail.slice(0, i + 1).replace(/\s+/g, " ").trim();
        if (snippet) return snippet.length <= 96 ? snippet : `${snippet.slice(0, 93)}...`;
      }
    }
  }
  return fallbackName;
}

async function queryCallHierarchy(vscode, root, fileInfos, defsByFile, allDefsById, declToDefId, callHierarchyBudget, providerWaitMs, shouldCancel, options = {}) {
  const runtime = options.providerRuntime || null;
  const activeFileRel = typeof options.activeFileRel === "string" ? options.activeFileRel.replace(/\\/g, "/") : null;
  const queue = Array.from(allDefsById.values())
    .filter((d) => d.kind !== "class" && !d.isDeclaration)
    .sort((a, b) => {
      const aAct = activeFileRel && a.file === activeFileRel ? 0 : 1;
      const bAct = activeFileRel && b.file === activeFileRel ? 0 : 1;
      if (aAct !== bAct) return aAct - bAct;
      return (a.kind === "entrypoint" ? -1 : b.kind === "entrypoint" ? 1 : 0);
    });

  let attempted = 0;
  let succeeded = 0;
  const stepsByDefId = new Map();
  const crossBuckets = new Map();
  const internalEdgesByFile = new Map();
  const fileStats = new Map();
  const fallbackDefsByFile = new Map();
  for (const [rel, defs] of defsByFile.entries()) {
    const callableDefs = defs.filter((d) => d.kind !== "class" && !d.isDeclaration).length;
    fileStats.set(rel, {
      callableDefs, attempted: 0, succeeded: 0, prepFailed: 0, emptyWithCalls: 0, trueLeafCount: 0,
      fallbackResolved: 0, fallbackUnresolved: 0, usedFallback: false,
    });
  }

  const pureVirtualNames = new Set(Array.from(allDefsById.values()).filter(d => {
    const line = fileInfos.get(d.file)?.lines?.[(d.selectionLine || d.line) - 1] || "";
    return d.isDeclaration && /\bvirtual\b/.test(line) && /=\s*0\s*;/.test(line);
  }).map(d => d.shortName));
  let virtualQueries = 0;
  for (const def of queue.slice(0, callHierarchyBudget)) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    attempted += 1;
    const fStat = fileStats.get(def.file);
    if (fStat) fStat.attempted += 1;
    const info = fileInfos.get(def.file);
    const pos = makePos(vscode, def.selectionLine - 1, def.selectionColumn - 1);
    let prep = await safeExec(vscode, "vscode.prepareCallHierarchy", info.uri, pos, { __providerRuntime: runtime });
    if (attempted === 1 && (!prep.ok || !Array.isArray(prep.result) || prep.result.length === 0) && providerWaitMs > 0) {
      const deadline = Date.now() + Math.min(providerWaitMs, 2500);
      while (Date.now() < deadline && !shouldCancel()) {
        await new Promise((r) => setTimeout(r, 250));
        prep = await safeExec(vscode, "vscode.prepareCallHierarchy", info.uri, pos, { __providerRuntime: runtime });
        if (prep.ok && Array.isArray(prep.result) && prep.result.length > 0) break;
      }
    }
    if (!prep.ok || !Array.isArray(prep.result) || prep.result.length === 0) {
      if (fStat) fStat.prepFailed += 1;
      const bodyScan = scanCppBodyCallCandidates(info, def);
      if (bodyScan.hasBody && bodyScan.candidates.length > 0) {
        if (!fallbackDefsByFile.has(def.file)) fallbackDefsByFile.set(def.file, []);
        fallbackDefsByFile.get(def.file).push({ def, candidates: bodyScan.candidates });
      }
      continue;
    }

    // Keep exact CallHierarchyItem instance returned by provider for round-trip identity
    const chosen = selectPreparedSymbol(prep.result, def, uriToFsPath, uriToFsPath(info.uri));
    if (!chosen) { if (fStat) fStat.prepFailed += 1; continue; }

    const outRes = await safeExec(vscode, "vscode.provideOutgoingCalls", chosen, { __providerRuntime: runtime });
    if (!outRes.ok || !Array.isArray(outRes.result)) {
      if (fStat) fStat.prepFailed += 1;
      const bodyScan = scanCppBodyCallCandidates(info, def);
      if (bodyScan.hasBody && bodyScan.candidates.length > 0) {
        if (!fallbackDefsByFile.has(def.file)) fallbackDefsByFile.set(def.file, []);
        fallbackDefsByFile.get(def.file).push({ def, candidates: bodyScan.candidates });
      }
      continue;
    }

    if (outRes.result.length === 0) {
      const bodyScan = scanCppBodyCallCandidates(info, def);
      if (bodyScan.hasBody && bodyScan.candidates.length > 0) {
        // Provider returned empty outgoing calls despite visible call tokens inside the body
        if (fStat) fStat.emptyWithCalls += 1;
        if (!fallbackDefsByFile.has(def.file)) fallbackDefsByFile.set(def.file, []);
        fallbackDefsByFile.get(def.file).push({ def, candidates: bodyScan.candidates });
        continue;
      }
      // Genuine leaf body (or non-calling body): count cleanly without false warnings or fallback
      succeeded += 1;
      if (fStat) {
        fStat.succeeded += 1;
        fStat.trueLeafCount += 1;
      }
      continue;
    }

    succeeded += 1;
    if (fStat) fStat.succeeded += 1;

    const srcLines = fileInfos.get(def.file)?.lines || [];
    const steps = [];
    // Multiple provider targets for the exact same source range are alternatives.
    // Calls on the same line with different ranges remain separate calls.
    const rangeGroups = new Map();
    const rangeKey = r => r?.start && r?.end
      ? `${r.start.line}:${r.start.character}:${r.end.line}:${r.end.character}` : null;
    for (const oc of outRes.result) {
      if (!oc?.to) continue;
      for (const r of oc.fromRanges || []) {
        const key = rangeKey(r);
        if (!key) continue;
        if (!rangeGroups.has(key)) rangeGroups.set(key, new Map());
        const to = oc.to;
        rangeGroups.get(key).set(JSON.stringify([uriToFsPath(to.uri), to.selectionRange?.start, to.name]), to);
      }
    }
    const handledRanges = new Set();
    for (const oc of outRes.result) {
      if (!oc?.to) continue;
      const toItem = oc.to;
      const ranges = Array.isArray(oc.fromRanges) ? oc.fromRanges : [];
      const toFsPath = uriToFsPath(toItem.uri);
      const toRel = toFsPath ? toPosixRel(root, toFsPath) : null;
      const toBaseName = stripParams(toItem.name || "").split("::").pop();

      for (const fromRange of ranges) {
        const callLine = fromRange?.start ? fromRange.start.line + 1 : def.line;
        const callCol = fromRange?.start ? (fromRange.start.character || 0) + 1 : def.selectionColumn;
        const key = rangeKey(fromRange);
        const alternatives = key && rangeGroups.get(key);
        if (alternatives?.size > 1) {
          if (handledRanges.has(key)) continue;
          handledRanges.add(key);
          const ids = new Set();
          let partial = false;
          for (const item of alternatives.values()) {
            const fsPath = uriToFsPath(item.uri);
            const rel = fsPath ? toPosixRel(root, fsPath) : null;
            const m = rel ? matchCallItemToDef(item, rel, defsByFile) : null;
            if (m?.status === "unique" && !m.def.isDeclaration && m.def.kind !== "class") ids.add(m.def.id);
            else partial = true;
          }
          steps.push({ kind: "call", line: callLine, column: callCol, providerCallRange: fromRange, label: "Dynamic call",
            status: "dynamic", candidateDefIds: [...ids], candidatePartial: partial,
            detail: "Provider returned multiple targets for this call site. Runtime selection is unknown." });
          continue;
        }

        if (isDynamicCppCallName(toBaseName)) {
          const expr = extractCppCallSnippet(srcLines, callLine, callCol, toItem.name || `${toBaseName}()`);
          steps.push({ kind: "call", line: callLine, column: callCol, providerCallRange: fromRange, label: toItem.name || toBaseName, expression: expr, status: "dynamic", detail: `Dynamic callback / foreign symbol lookup (${toBaseName})` });
          continue;
        }
        if (toFsPath && !toRel) {
          steps.push({ kind: "call", line: callLine, column: callCol, providerCallRange: fromRange, label: toItem.name || "external", status: "external", detail: `External target (${path.basename(toFsPath)})` });
          continue;
        }
        if (!toRel) {
          const expr = extractCppCallSnippet(srcLines, callLine, callCol, toItem.name || "unknown call");
          steps.push({ kind: "call", line: callLine, column: callCol, providerCallRange: fromRange, label: toItem.name || "unknown call", expression: expr, status: "unresolved", detail: "Provider returned call without a workspace URI" });
          continue;
        }

        // A single hierarchy override does not prove the runtime receiver.
        if (pureVirtualNames.has(toBaseName)) {
          const targets = new Map();
          let uncertain = true;
          if (virtualQueries++ < 32) {
            const result = await safeExec(vscode, "vscode.executeDefinitionProvider", info.uri,
              makePos(vscode, callLine - 1, callCol - 1), { __providerRuntime: runtime });
            if (result.ok && result.result) {
              const locations = Array.isArray(result.result) ? result.result : [result.result];
              uncertain = locations.length === 0;
              for (const loc of locations) {
                const fsPath = uriToFsPath(loc?.targetUri || loc?.uri);
                const rel = fsPath ? toPosixRel(root, fsPath) : null;
                const range = loc?.targetSelectionRange || loc?.targetRange || loc?.range;
                const m = rel && matchProviderSymbol(defsByFile.get(rel), range);
                if (!m || m.status !== "unique" || m.def.isDeclaration) { uncertain = true; continue; }
                targets.set(m.def.id, m.def);
              }
            }
          }
          if (uncertain || targets.size !== 1 || !targets.has(
            matchCallItemToDef(toItem, toRel, defsByFile).def?.id)) {
            steps.push({ kind: "call", line: callLine, column: callCol, providerCallRange: fromRange,
              label: toItem.name, status: "dynamic", candidateDefIds: [...targets.keys()],
              candidatePartial: uncertain, detail: "Virtual dispatch; runtime receiver is unknown." });
            continue;
          }
        }

        const match = matchCallItemToDef(toItem, toRel, defsByFile);
        if (match.status === "unique") {
          let targetDef = match.def;
          if (targetDef.id === def.id && !providerSiteNamesSymbol(srcLines, fromRange, targetDef)) continue;
          if (targetDef.isDeclaration && declToDefId.has(targetDef.id)) {
            targetDef = allDefsById.get(declToDefId.get(targetDef.id)) || targetDef;
          } else if (targetDef.isDeclaration) {
            // If CallHierarchy returned a header declaration before DefinitionProvider linked it,
            // resolve ONLY if there is a unique non-declaration definition with the exact signature.
            const exactImpls = Array.from(allDefsById.values()).filter(
              (d) => !d.isDeclaration && d.kind !== "class" && !d.inAnonymousNamespace && !d.isTuPrivate &&
                (d.qualname === targetDef.qualname || (d.qualBase === targetDef.qualBase && normalizeCppParamTypes(d.paramsKey) === normalizeCppParamTypes(targetDef.paramsKey)))
            );
            if (exactImpls.length === 1) targetDef = exactImpls[0];
          }
          steps.push({ kind: "call", line: callLine, column: callCol, providerCallRange: fromRange, label: targetDef.qualname, status: "resolved", targetDefId: targetDef.id, targetFile: targetDef.file, targetLine: targetDef.line, targetName: targetDef.qualname });
          if (targetDef.file !== def.file) {
            const bKey = `${def.file}->${targetDef.file}`;
            if (!crossBuckets.has(bKey)) crossBuckets.set(bKey, { id: `ws:cpp:call:${bKey}`, source: def.file, target: targetDef.file, kind: "call", status: "resolved", symbols: [], lines: [] });
            const b = crossBuckets.get(bKey);
            if (!b.symbols.includes(targetDef.qualname)) b.symbols.push(targetDef.qualname);
            if (!b.lines.includes(callLine)) b.lines.push(callLine);
          } else {
            if (!internalEdgesByFile.has(def.file)) internalEdgesByFile.set(def.file, []);
            internalEdgesByFile.get(def.file).push({ source: def.id, target: targetDef.id, kind: "call", label: targetDef.name, status: "resolved", line: callLine, detail: `Provider call to ${targetDef.qualname}` });
          }
        } else {
          const expr = extractCppCallSnippet(srcLines, callLine, callCol, toItem.name || "unknown call");
          steps.push({ kind: "call", line: callLine, column: callCol, providerCallRange: fromRange, label: toItem.name || "unknown call", expression: expr, status: "unresolved", detail: match.status === "ambiguous" ? "Overload or target ambiguous in provider output — stopped" : `Target not matched in ${toRel} — stopped` });
        }
      }
    }
    stepsByDefId.set(def.id, steps);
  }

  // Bounded DefinitionProvider fallback ONLY for function bodies with visible calls whose Call Hierarchy was missing or empty.
  // Prioritize candidates whose shortName exists in workspace definitions (`O(V)` index lookup) so early external APIs never starve workspace targets.
  const fallbackBudget = Number.isInteger(options.fallbackDefBudget) ? options.fallbackDefBudget : DEFAULT_FALLBACK_DEF_BUDGET;
  const fallbackPerFileCap = Number.isInteger(options.fallbackPerFileCap) ? options.fallbackPerFileCap : DEFAULT_FALLBACK_PER_FILE_CAP;
  const workspaceShortNames = new Set();
  for (const d of allDefsById.values()) {
    if (d && d.kind !== "class" && d.shortName) workspaceShortNames.add(d.shortName);
  }

  let globalGranted = 0;
  const fileGranted = new Map();
  let fallbackGlobalCapped = false;
  const fallbackFileCapFiles = new Set();

  for (const priorityWorkspace of [true, false]) {
    for (const [rel, entries] of fallbackDefsByFile.entries()) {
      for (const { candidates } of entries) {
        for (const cand of candidates) {
          if (cand.isDynamic) continue;
          const isWsName = workspaceShortNames.has(cand.shortName);
          if (isWsName !== priorityWorkspace) continue;
          const fUsed = fileGranted.get(rel) || 0;
          if (globalGranted >= fallbackBudget) {
            fallbackGlobalCapped = true;
            cand._budgetReason = fUsed >= fallbackPerFileCap ? "file" : "global";
            if (fUsed >= fallbackPerFileCap) fallbackFileCapFiles.add(rel);
            continue;
          }
          if (fUsed >= fallbackPerFileCap) {
            fallbackFileCapFiles.add(rel);
            cand._budgetReason = "file";
            continue;
          }
          cand._queryGranted = true;
          globalGranted += 1;
          fileGranted.set(rel, fUsed + 1);
        }
      }
    }
  }

  for (const [rel, entries] of fallbackDefsByFile.entries()) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    const fStat = fileStats.get(rel);
    const info = fileInfos.get(rel);
    if (!fStat || !info || entries.length === 0) continue;

    fStat.usedFallback = true;

    for (const { def, candidates } of entries) {
      if (shouldCancel()) throw new Error("Scan cancelled");
      const steps = [];

      for (const cand of candidates) {
        const { ln, col1, rawCallee, shortName, expr, isDynamic } = cand;
        if (isDynamic) {
          steps.push({
            kind: "call", line: ln, column: col1, label: rawCallee, expression: expr,
            status: "dynamic", detail: `Dynamic CPython callback (${shortName}) — target not statically resolved`,
          });
          continue;
        }

        if (!cand._queryGranted) {
          fStat.fallbackUnresolved += 1;
          steps.push({
            kind: "call", line: ln, column: col1, label: rawCallee, expression: expr,
            status: "unresolved",
            detail: cand._budgetReason === "file"
              ? `Call Hierarchy unavailable/empty and per-file definition fallback cap (${fallbackPerFileCap}) reached`
              : `Call Hierarchy unavailable/empty and overall definition fallback budget (${fallbackBudget}) reached`,
          });
          continue;
        }

        const defRes = await safeExec(vscode, "vscode.executeDefinitionProvider", info.uri, makePos(vscode, ln - 1, col1 - 1), { __providerRuntime: runtime });
        const locs = defRes.ok && defRes.result ? (Array.isArray(defRes.result) ? defRes.result : [defRes.result]) : [];

        let matchedDef = null;
        let isExternal = false;
        let ambiguous = false;
        for (const loc of locs) {
          const fsPath = uriToFsPath(loc?.targetUri || loc?.uri);
          const range = loc?.targetSelectionRange || loc?.targetRange || loc?.range;
          const toRel = fsPath ? toPosixRel(root, fsPath) : null;
          if (fsPath && !toRel) {
            isExternal = true;
            continue;
          }
          if (!toRel || !range?.start) continue;
          const tLine = range.start.line + 1;
          const cands = (defsByFile.get(toRel) || []).filter(
            (d) => d.kind !== "class" && d.shortName === shortName &&
              (d.selectionLine === tLine || d.line === tLine || (d.line <= tLine && tLine <= d.endLine))
          );
          const resolvedCands = cands.map((d) =>
            d.isDeclaration && declToDefId.has(d.id) ? (allDefsById.get(declToDefId.get(d.id)) || d) : d
          ).filter((d) => !d.isDeclaration);
          if (resolvedCands.length === 1) {
            if (matchedDef && matchedDef.id !== resolvedCands[0].id) {
              ambiguous = true;
              matchedDef = null;
              break;
            }
            matchedDef = resolvedCands[0];
          } else if (resolvedCands.length > 1) {
            ambiguous = true;
            matchedDef = null;
            break;
          }
        }

        if (matchedDef && !ambiguous && matchedDef.id !== def.id) {
          fStat.fallbackResolved += 1;
          steps.push({
            kind: "call", line: ln, column: col1, label: matchedDef.qualname, status: "resolved",
            targetDefId: matchedDef.id, targetFile: matchedDef.file, targetLine: matchedDef.line,
            targetName: matchedDef.qualname, detail: `DefinitionProvider fallback (Call Hierarchy unavailable/empty on ${rel})`,
          });
          if (matchedDef.file !== def.file) {
            const bKey = `${def.file}->${matchedDef.file}`;
            if (!crossBuckets.has(bKey)) crossBuckets.set(bKey, { id: `ws:cpp:call:${bKey}`, source: def.file, target: matchedDef.file, kind: "call", status: "resolved", symbols: [], lines: [] });
            const b = crossBuckets.get(bKey);
            if (!b.symbols.includes(matchedDef.qualname)) b.symbols.push(matchedDef.qualname);
            if (!b.lines.includes(ln)) b.lines.push(ln);
          } else {
            if (!internalEdgesByFile.has(def.file)) internalEdgesByFile.set(def.file, []);
            internalEdgesByFile.get(def.file).push({ source: def.id, target: matchedDef.id, kind: "call", label: matchedDef.name, status: "resolved", line: ln, detail: `DefinitionProvider fallback to ${matchedDef.qualname}` });
          }
        } else if (isExternal && !matchedDef) {
          steps.push({
            kind: "call", line: ln, column: col1, label: rawCallee, expression: expr,
            status: "external", detail: "External header declaration (DefinitionProvider fallback)",
          });
        } else {
          fStat.fallbackUnresolved += 1;
          steps.push({
            kind: "call", line: ln, column: col1, label: rawCallee, expression: expr,
            status: "unresolved",
            detail: ambiguous
              ? "Ambiguous DefinitionProvider target (Call Hierarchy unavailable/empty) — stopped"
              : `Call Hierarchy unavailable/empty on ${rel}; DefinitionProvider found no unique workspace target`,
          });
        }
      }
      if (steps.length > 0) stepsByDefId.set(def.id, steps);
    }
  }

  return {
    attempted, succeeded, capped: queue.length > callHierarchyBudget, totalCallables: queue.length,
    stepsByDefId, crossBuckets, internalEdgesByFile, fileStats,
    fallbackGlobalCapped, fallbackBudget, fallbackFileCapFiles: Array.from(fallbackFileCapFiles), fallbackPerFileCap,
  };
}

/**
 * Analyze C++ workspace files using local #include parsing + installed VS Code language providers.
 * Never executes target code and never requires a Python interpreter.
 */
async function analyzeCppWorkspace(workspaceRoot, cppFiles, options = {}) {
  const root = path.resolve(workspaceRoot);
  const vscode = options.vscode || null;
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const callHierarchyBudget = Number.isInteger(options.callHierarchyBudget) ? options.callHierarchyBudget : DEFAULT_CALL_HIERARCHY_BUDGET;
  const defBudget = Number.isInteger(options.definitionBudget) ? options.definitionBudget : DEFAULT_DEFINITION_BUDGET;
  const cpptoolsExt = vscode?.extensions?.getExtension ? vscode.extensions.getExtension("ms-vscode.cpptools") : null;
  const isTrusted = vscode?.workspace && typeof vscode.workspace.isTrusted === "boolean" ? vscode.workspace.isTrusted : true;
  if (cpptoolsExt && isTrusted && !cpptoolsExt.isActive && typeof cpptoolsExt.activate === "function") {
    try { await cpptoolsExt.activate(); } catch (_) {}
  }
  const providerWaitMs = Number.isInteger(options.providerWaitMs) ? options.providerWaitMs : cpptoolsExt && isTrusted ? 3500 : 0;

  const maxReadBytes = Number.isInteger(options.maxReadBytes) && options.maxReadBytes > 0 ? options.maxReadBytes : MAX_READ_BYTES;
  const fileInfos = new Map();
  const oversizedFiles = [];
  const resolveInclude = buildIncludeResolver(cppFiles);
  for (const rel of cppFiles) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    const abs = path.join(root, rel);
    let text = "";
    let oversized = false;
    try {
      const st = fs.statSync(abs);
      if (st.size <= maxReadBytes) text = fs.readFileSync(abs, "utf8");
      else {
        oversized = true;
        oversizedFiles.push(rel);
      }
    } catch (_) {}
    const { lines, includes } = extractCppIncludes(text);
    fileInfos.set(rel, {
      id: rel, path: rel, name: path.posix.basename(rel), rawText: text, lines, lineCount: text ? lines.length : 0, oversized, uri: makeUri(vscode, abs),
      includes: includes.map((inc, idx) => ({ id: `inc:${rel}:${idx}:${inc.line}`, line: inc.line, isSystem: inc.isSystem, rawTarget: inc.rawTarget, ...resolveInclude(rel, inc) })),
    });
  }

  const runtime = options.providerRuntime || null;
  const orderedCppFiles = runtime ? runtime.orderFilesByActive(cppFiles, options.activeFileRel) : cppFiles;
  let providerChecked = false;
  let symbolsAvailableCount = 0;
  const defsByFile = new Map();
  const allDefsById = new Map();
  for (const rel of orderedCppFiles) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    const info = fileInfos.get(rel);
    let res = await safeExec(vscode, "vscode.executeDocumentSymbolProvider", info.uri, { __providerRuntime: runtime });
    if (!providerChecked && res.ok && (!Array.isArray(res.result) || res.result.length === 0) && providerWaitMs > 0 && info.lineCount > 0) {
      const deadline = Date.now() + providerWaitMs;
      while (Date.now() < deadline && !shouldCancel()) {
        await new Promise((r) => setTimeout(r, 250));
        res = await safeExec(vscode, "vscode.executeDocumentSymbolProvider", info.uri, { __providerRuntime: runtime, skipCache: true });
        if (res.ok && Array.isArray(res.result) && res.result.length > 0) break;
      }
    }
    providerChecked = true;
    const extracted = res.ok && Array.isArray(res.result) && res.result.length > 0
      ? extractSymbolsFromProvider(res.result, rel, info.lines, vscode)
      : [];
    if (extracted.length > 0) symbolsAvailableCount += 1;
    defsByFile.set(rel, extracted);
    for (const d of extracted) allDefsById.set(d.id, d);
  }

  const { declToDefId, defBudgetHit } = await linkDeclarations(vscode, root, fileInfos, defsByFile, allDefsById, defBudget, shouldCancel, providerWaitMs, runtime);
  const ch = await queryCallHierarchy(vscode, root, fileInfos, defsByFile, allDefsById, declToDefId, callHierarchyBudget, providerWaitMs, shouldCancel, options);

  const incomingByFile = new Map();
  const wsIncludeBuckets = new Map();
  for (const [rel, info] of fileInfos.entries()) {
    for (const inc of info.includes) {
      if (inc.status === "resolved" && inc.targetFile && inc.targetFile !== rel) {
        if (!incomingByFile.has(inc.targetFile)) incomingByFile.set(inc.targetFile, new Set());
        incomingByFile.get(inc.targetFile).add(rel);
        const key = `${rel}->${inc.targetFile}`;
        if (!wsIncludeBuckets.has(key)) wsIncludeBuckets.set(key, { id: `ws:cpp:inc:${key}`, source: rel, target: inc.targetFile, kind: "import", status: "resolved", symbols: [], lines: [] });
        const b = wsIncludeBuckets.get(key);
        if (!b.symbols.includes(inc.rawTarget)) b.symbols.push(inc.rawTarget);
        b.lines.push(inc.line);
      }
    }
  }
  for (const b of ch.crossBuckets.values()) {
    if (!incomingByFile.has(b.target)) incomingByFile.set(b.target, new Set());
    incomingByFile.get(b.target).add(b.source);
  }

  const filesOutput = [];
  const definitionsOut = [];
  const entrySeeds = [];
  for (const rel of cppFiles) {
    const info = fileInfos.get(rel);
    const defs = defsByFile.get(rel) || [];
    const inputs = info.includes.map((inc) => ({
      id: inc.id, kind: "input_import", name: inc.rawTarget, module: inc.rawTarget, symbol: null,
      label: inc.isSystem ? `#include <${inc.rawTarget}>` : `#include "${inc.rawTarget}"`,
      targetFile: inc.targetFile, status: inc.status, broken: false, line: inc.line,
      detail: inc.isSystem ? "System / external include" : inc.status === "resolved" ? `Includes ${inc.targetFile}` : "Include target not found in workspace",
    }));
    const components = [];
    const outputs = [];
    const internalEdges = [...(ch.internalEdgesByFile.get(rel) || [])];
    const callables = [];
    const mainDef = defs.find((d) => d.kind === "entrypoint");

    for (const d of defs) {
      const steps = ch.stepsByDefId.get(d.id) || [];
      if (d.kind === "class") {
        components.push({ id: d.id, kind: "class", name: d.qualname, line: d.line, endLine: d.endLine, signature: d.signature, docstring: "" });
      } else {
        components.push({
          id: d.id, kind: d.kind === "entrypoint" ? "entrypoint" : "function",
          name: d.ownerClass ? `${d.ownerClass.split("::").pop()}::${d.name}` : d.name,
          line: d.line, endLine: d.endLine, signature: d.signature, docstring: d.isDeclaration ? "Header declaration" : "",
        });
        callables.push({
          id: d.id, kind: d.kind, name: d.name, qualname: d.qualname, line: d.line, endLine: d.endLine,
          selectionColumn: d.selectionColumn, signature: d.signature, ownerClass: d.ownerClass, parentId: d.parentId,
          isDeclaration: d.isDeclaration, definitionTarget: d.definitionTarget || null, declarationTarget: d.declarationTarget || null,
        });
        if (d.isDeclaration || !d.ownerClass) {
          const outId = `out:${d.id}`;
          outputs.push({ id: outId, kind: "output_export", name: d.qualname, symbolKind: d.kind, line: d.line, consumers: [], label: d.isDeclaration ? `decl ${d.name}` : `def ${d.name}`, detail: d.definitionTarget ? `Defined in ${d.definitionTarget.file}:L${d.definitionTarget.line}` : d.signature });
          internalEdges.push({ source: d.id, target: outId, kind: "export", label: d.isDeclaration ? "declares" : "exposes", status: "resolved", line: d.line, detail: d.signature });
        }
      }
      definitionsOut.push({
        id: d.id, file: d.file, kind: d.kind, name: d.name, qualname: d.qualname, qualBase: d.qualBase, line: d.line, endLine: d.endLine,
        selectionColumn: d.selectionColumn, ownerClass: d.ownerClass || undefined, parentId: d.parentId || undefined,
        entryKind: d.entryKind, isDeclaration: d.isDeclaration || undefined, inAnonymousNamespace: d.inAnonymousNamespace || undefined,
        isTuPrivate: d.isTuPrivate || undefined,
        definitionTarget: d.definitionTarget || undefined,
        declarationTarget: d.declarationTarget || undefined, steps,
      });
      if (d.kind === "entrypoint") entrySeeds.push({ defId: d.id, file: d.file, line: d.line, entryKind: "cpp_main", label: `${d.file} :: ${d.qualname}` });
    }

    const unresolvedCalls = defs.flatMap((d) => (ch.stepsByDefId.get(d.id) || []).filter((s) => s.status === "unresolved").map((s) => ({ fromId: d.id, fromName: d.qualname, ...s })));
    const dynamicCalls = defs.flatMap((d) => (ch.stepsByDefId.get(d.id) || []).filter((s) => s.status === "dynamic").map((s) => ({ fromId: d.id, fromName: d.qualname, ...s })));
    if (dynamicCalls.length > 0) {
      const dynId = `dyn:${rel}`;
      components.push({ id: dynId, kind: "dynamic_sink", name: "Dynamic / Runtime Targets", line: dynamicCalls[0].line, endLine: dynamicCalls[0].line, signature: `${dynamicCalls.length} dynamic provider call(s)`, docstring: "Dynamic symbol lookups reported by C++ provider." });
      for (const dc of dynamicCalls) internalEdges.push({ source: dc.fromId, target: dynId, kind: "dynamic", label: dc.label, status: "dynamic", line: dc.line, detail: dc.detail || "Dynamic call" });
    }
    if (unresolvedCalls.length > 0) {
      const unresId = `unres:${rel}`;
      components.push({ id: unresId, kind: "unresolved_sink", name: "Unresolved Targets", line: unresolvedCalls[0].line, endLine: unresolvedCalls[0].line, signature: `${unresolvedCalls.length} unresolved provider call(s)`, docstring: "Calls whose target could not be safely resolved by the C++ provider." });
      for (const uc of unresolvedCalls) internalEdges.push({ source: uc.fromId, target: unresId, kind: "unresolved", label: uc.label, status: "unresolved", line: uc.line, detail: uc.detail || "Unresolved call" });
    }

    const seenUnknownKeys = new Set();
    const unknownCalls = [];
    for (const c of [...unresolvedCalls, ...dynamicCalls]) {
      const expr = c.expression || c.label || "unknown call";
      const k = `${c.line}:${c.column || 1}:${expr}`;
      if (seenUnknownKeys.has(k)) continue;
      seenUnknownKeys.add(k);
      unknownCalls.push({
        id: `uk:cpp:${rel}:${c.line}:${c.column || 1}:${unknownCalls.length + 1}`,
        file: rel,
        language: "cpp",
        line: c.line,
        column: c.column || 1,
        expression: expr,
        target: c.label || expr,
        category: c.status === "dynamic" ? "dynamic" : "unresolved",
        reason: c.detail || "Unresolved C++ provider call",
        ownerId: c.fromId,
        ownerCallableId: c.fromId,
        ownerName: c.fromName || c.fromId,
      });
    }

    filesOutput.push({
      id: rel, path: rel, name: info.name, language: "cpp", module: rel, lineCount: info.lineCount, docstring: "", parseError: null,
      metrics: {
        classes: defs.filter((d) => d.kind === "class").length, functions: defs.filter((d) => d.kind !== "class").length,
        imports: info.includes.length, externalImports: info.includes.filter((i) => i.status === "external").length,
        unresolvedImports: info.includes.filter((i) => i.status === "unresolved").length, dynamicRefs: dynamicCalls.length,
        unresolvedRefs: unresolvedCalls.length, diagnosticCount: 0, outputs: outputs.length,
      },
      diagnostics: [],
      unknownCalls,
      incomingFiles: Array.from(incomingByFile.get(rel) || []).sort(),
      entryInfo: mainDef ? { kind: "cpp_main", entryLine: mainDef.line, mainGuardLine: mainDef.line, mainGuardCalls: (ch.stepsByDefId.get(mainDef.id) || []).slice(0, 3).map((s) => s.label) } : { kind: "library", entryLine: 1 },
      callables,
      internal: { inputs, components, outputs, edges: internalEdges },
    });
  }

  const workspaceEdges = [...wsIncludeBuckets.values(), ...ch.crossBuckets.values()].map((b) => {
    const preview = b.symbols.slice(0, 3).join(", ") + (b.symbols.length > 3 ? ` +${b.symbols.length - 3}` : "");
    return {
      id: b.id, source: b.source, target: b.target, kind: b.kind, status: b.status,
      label: preview ? `${b.kind === "import" ? "include" : "call"}: ${preview}` : b.kind,
      symbols: b.symbols, lines: b.lines.sort((a, c) => a - c),
      detail: `${b.kind === "import" ? "#include" : "Provider call"} from ${b.source} to ${b.target}${preview ? ` (${preview})` : ""}`,
    };
  }).sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));
  entrySeeds.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.defId.localeCompare(b.defId));

  const nonEmptyCount = cppFiles.filter((f) => (fileInfos.get(f)?.lineCount || 0) > 0).length;
  const missingCallHierarchyFiles = [];
  let anyFallbackUsed = false;
  let anyFallbackResolved = 0;
  for (const [rel, st] of ch.fileStats.entries()) {
    const missingAllPrep = st.callableDefs > 0 && st.attempted > 0 && st.succeeded === 0;
    const hasEmptyNonLeaf = st.emptyWithCalls > 0;
    if (missingAllPrep || hasEmptyNonLeaf) {
      missingCallHierarchyFiles.push(rel);
      if (st.usedFallback) anyFallbackUsed = true;
      anyFallbackResolved += st.fallbackResolved || 0;
    }
  }
  let cppStatus = { state: "ready", message: "C++ language provider active.", canRetry: false, missingCallHierarchyFiles };
  const providerNotices = [];
  if (nonEmptyCount > 0 && symbolsAvailableCount === 0) {
    const state = !isTrusted && !cpptoolsExt ? "unavailable" : cpptoolsExt ? "not-ready" : "unavailable";
    const message = !isTrusted && !cpptoolsExt
      ? "C++ language provider (ms-vscode.cpptools) is disabled in Restricted Mode / untrusted workspace. Showing file-level #include structure only (no guessed calls)."
      : cpptoolsExt
      ? "C++ symbol provider returned no symbols yet (still indexing or not ready). Showing file-level #include structure — click Retry / Rescan once ready."
      : "No active C++ symbol provider found. Showing file-level #include structure only (no guessed calls).";
    cppStatus = { state, message, canRetry: true, isTrusted, cpptoolsPresent: Boolean(cpptoolsExt), missingCallHierarchyFiles };
    providerNotices.push({ level: "warning", language: "cpp", ...cppStatus });
  } else if (missingCallHierarchyFiles.length > 0) {
    const preview = missingCallHierarchyFiles.slice(0, 2).join(", ") + (missingCallHierarchyFiles.length > 2 ? ` (+${missingCallHierarchyFiles.length - 2} more)` : "");
    const fbNote = anyFallbackUsed
      ? anyFallbackResolved > 0
        ? `Used definition fallback (${anyFallbackResolved} resolved); remaining unverified calls stay unknown. `
        : "Definition fallback found no unique workspace targets; unverified calls stay unknown. "
      : "";
    const message = missingCallHierarchyFiles.length === cppFiles.filter((f) => (ch.fileStats.get(f)?.callableDefs || 0) > 0).length
      ? `C++ symbols loaded, but Call Hierarchy unavailable or empty (${preview}). ${fbNote}Check provider include config or click Retry / Rescan.`
      : `Partial C++ call coverage: Call Hierarchy unavailable or empty on ${preview} (provider config may lack headers). ${fbNote}Click Retry / Rescan if updated.`;
    cppStatus = { state: "partial", message, canRetry: true, missingCallHierarchyFiles };
    providerNotices.push({ level: "warning", language: "cpp", ...cppStatus });
  }
  const partialReasons = [];
  if (options.truncated) partialReasons.push(`file cap (${cppFiles.length}/${options.totalDiscoveredFiles || cppFiles.length})`);
  if (oversizedFiles.length > 0) partialReasons.push(`${oversizedFiles.length} oversized file(s) skipped (>${Math.round(maxReadBytes / 1024)} KiB)`);
  if (defBudgetHit) partialReasons.push(`header definition lookup budget (${defBudget})`);
  if (ch.capped) partialReasons.push(`Call Hierarchy budget (${callHierarchyBudget}/${ch.totalCallables})`);
  if (ch.fallbackGlobalCapped) partialReasons.push(`overall definition fallback budget (${ch.fallbackBudget})`);
  if (Array.isArray(ch.fallbackFileCapFiles) && ch.fallbackFileCapFiles.length > 0) {
    const fPreview = ch.fallbackFileCapFiles.slice(0, 2).join(", ") + (ch.fallbackFileCapFiles.length > 2 ? ` (+${ch.fallbackFileCapFiles.length - 2} more)` : "");
    partialReasons.push(`per-file definition fallback cap (${ch.fallbackPerFileCap}/file on ${fPreview})`);
  }
  if (nonEmptyCount > 0 && symbolsAvailableCount > 0 && symbolsAvailableCount < nonEmptyCount) {
    partialReasons.push(`symbols unavailable on ${nonEmptyCount - symbolsAvailableCount} file(s)`);
  }
  if (partialReasons.length > 0) {
    const msg = `Partial C++ analysis: ${partialReasons.join("; ")}.`;
    if (cppStatus.state === "ready") cppStatus = { state: "partial", message: msg, canRetry: false, missingCallHierarchyFiles };
    providerNotices.push({ level: "info", language: "cpp", state: "partial", message: msg, canRetry: false });
  }

  return {
    schemaVersion: "1.3.0", analysisMode: "vscode-cpp-provider", analysisProfile: "full", executedTargetCode: false,
    languages: ["cpp"], cppStatus, providerNotices, workspaceRoot: root,
    truncated: Boolean(options.truncated), maxFiles: options.maxFiles || cppFiles.length,
    totalDiscoveredFiles: options.totalDiscoveredFiles || cppFiles.length,
    summary: {
      fileCount: filesOutput.length, totalDiscoveredFiles: options.totalDiscoveredFiles || cppFiles.length,
      workspaceEdgeCount: workspaceEdges.length, parseErrors: 0,
      dynamicRefCount: filesOutput.reduce((s, f) => s + f.metrics.dynamicRefs, 0),
      unresolvedRefCount: filesOutput.reduce((s, f) => s + f.metrics.unresolvedRefs + f.metrics.unresolvedImports, 0),
      diagnosticCount: 0, dataFlowNodes: 0, dataFlowEdges: 0, definitionCount: definitionsOut.length, entrySeedCount: entrySeeds.length,
    },
    files: filesOutput, workspaceEdges,
    hierarchy: { definitions: definitionsOut, entrySeeds, defsTruncated: false },
    diagnostics: [], dataFlow: { nodes: [], edges: [], stats: { nodeCount: 0, edgeCount: 0 } },
  };
}

module.exports = { analyzeCppWorkspace, extractCppIncludes, extractSymbolsFromProvider, isHeaderFile, normalizeCppParamTypes };
