const fs = require("fs");
const path = require("path");
const { isTypeDeclarationFile } = require("./languageRouter");
const { loadTypeScriptCompiler, parseWithTypeScriptAst } = require("./tsAstHelper");
const { resolveWebPathWithRoots } = require("./webRootResolver");

const MAX_JS_READ_BYTES = 2 * 1024 * 1024;
const MAX_JS_TOKENS = 200000;
const MAX_JS_DEFS = 3000;
const MAX_JS_STEPS_PER_DEF = 150;
const MAX_JS_UNKNOWN_CALLS = 300;
const MAX_JS_NESTED_DEPTH = 6;
const MAX_CONFIG_READ_BYTES = 512 * 1024;

const NODE_BUILTINS = new Set([
  "assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster",
  "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "dns/promises",
  "domain", "events", "fs", "fs/promises", "http", "http2", "https", "inspector",
  "inspector/promises", "module", "net", "os", "path", "path/posix", "path/win32",
  "perf_hooks", "process", "punycode", "querystring", "readline", "readline/promises",
  "repl", "stream", "stream/consumers", "stream/promises", "stream/web", "string_decoder",
  "sys", "test", "timers", "timers/promises", "tls", "trace_events", "tty", "url",
  "util", "util/types", "v8", "vm", "wasi", "worker_threads", "zlib",
]);

const JS_BUILTIN_GLOBALS = new Set([
  "Array", "ArrayBuffer", "BigInt", "BigInt64Array", "BigUint64Array", "Boolean",
  "Buffer", "DataView", "Date", "Error", "EvalError", "FinalizationRegistry",
  "Float32Array", "Float64Array", "Function", "Int8Array", "Int16Array", "Int32Array",
  "Intl", "JSON", "Map", "Math", "Number", "Object", "Promise", "Proxy", "RangeError",
  "ReferenceError", "Reflect", "RegExp", "Set", "SharedArrayBuffer", "String", "Symbol",
  "SyntaxError", "TypeError", "URIError", "Uint8Array", "Uint8ClampedArray", "Uint16Array",
  "Uint32Array", "URL", "URLSearchParams", "WeakMap", "WeakRef", "WeakSet", "WebAssembly",
  "AbortController", "AbortSignal", "AggregateError", "Blob", "BroadcastChannel",
  "ByteLengthQueuingStrategy", "CompressionStream", "CountQueuingStrategy", "Crypto",
  "CustomEvent", "DecompressionStream", "DOMException", "Event", "EventTarget",
  "File", "FormData", "Headers", "MessageChannel", "MessageEvent", "MessagePort",
  "Navigator", "Performance", "ReadableStream", "Request", "Response", "Storage",
  "StructuredClone", "TextDecoder", "TextEncoder", "TransformStream", "WebSocket",
  "WritableStream", "atob", "btoa", "clearImmediate", "clearInterval", "clearTimeout",
  "console", "crypto", "decodeURI", "decodeURIComponent", "document", "encodeURI",
  "encodeURIComponent", "escape", "fetch", "global", "globalThis", "history",
  "isFinite", "isNaN", "localStorage", "location", "navigator", "parseFloat",
  "parseInt", "performance", "process", "queueMicrotask", "requestAnimationFrame",
  "cancelAnimationFrame", "self", "sessionStorage", "setImmediate", "setInterval",
  "setTimeout", "structuredClone", "unescape", "window", "alert", "confirm", "prompt",
  "XMLHttpRequest",
]);

const JS_BUILTIN_METHODS = new Set([
  "map", "filter", "reduce", "reduceRight", "forEach", "find", "findIndex", "findLast",
  "findLastIndex", "some", "every", "includes", "indexOf", "lastIndexOf", "flat",
  "flatMap", "slice", "splice", "concat", "join", "push", "pop", "shift", "unshift",
  "reverse", "sort", "toSorted", "toReversed", "toSpliced", "with", "fill", "copyWithin",
  "at", "entries", "keys", "values", "split", "trim", "trimStart", "trimEnd", "replace",
  "replaceAll", "match", "matchAll", "search", "startsWith", "endsWith", "padStart",
  "padEnd", "repeat", "substring", "substr", "charAt", "charCodeAt", "codePointAt",
  "toLowerCase", "toUpperCase", "toLocaleLowerCase", "toLocaleUpperCase", "normalize",
  "then", "catch", "finally", "toString", "valueOf", "toFixed", "toPrecision", "toJSON",
  "hasOwnProperty", "isPrototypeOf", "has", "get", "set", "delete", "add", "clear",
  "exec", "test", "addEventListener", "removeEventListener", "dispatchEvent",
  "querySelector", "querySelectorAll", "getElementById", "getElementsByClassName",
  "createElement", "appendChild", "removeChild", "setAttribute", "getAttribute",
  "preventDefault", "stopPropagation", "bind",
]);

const DYNAMIC_CALL_GLOBALS = new Set(["eval", "Function"]);

const REGEX_BEFORE_KEYWORDS = new Set([
  "return", "throw", "case", "default", "delete", "void", "typeof", "await", "yield",
  "new", "else", "do", "export", "in", "instanceof", "of",
]);

const REGEX_BEFORE_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "?", "=>", "...", "=", "+=", "-=", "*=", "/=", "%=", "**=",
  "&&=", "||=", "??=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "+", "-", "*", "**", "%",
  "<<", ">>", ">>>", "&", "|", "^", "&&", "||", "??", "!", "~", "<", ">", "<=", ">=",
  "==", "!=", "===", "!==",
]);

function isIdentStart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function isIdentPart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    isIdentStart(ch) ||
    (code >= 48 && code <= 57)
  );
}

function buildLineStarts(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i += 1) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  const pos = Math.max(0, offset | 0);
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= pos) lo = mid + 1;
    else hi = mid - 1;
  }
  const idx = Math.max(0, hi);
  return { line: idx + 1, column: pos - lineStarts[idx] + 1 };
}

/**
 * Tokenize JS/MJS/CJS text accurately without executing code.
 * Handles comments, strings, nested template literals `${...}`, and regex literals vs `/`.
 */
function tokenizeJs(src, maxTokens = MAX_JS_TOKENS) {
  const s = String(src || "");
  const n = s.length;
  const lineStarts = buildLineStarts(s);
  const tokens = [];
  let i = 0;
  let tokensCapped = false;
  let parseError = null;
  let regexAllowed = true;
  const templateBraceStack = [];

  if (s.charCodeAt(0) === 0xfeff) i = 1;
  if (i < n && s[i] === "#" && s[i + 1] === "!") {
    while (i < n && s[i] !== "\n") i += 1;
  }

  const pushTok = (type, value, start, end, extra = null) => {
    if (tokens.length >= maxTokens) {
      tokensCapped = true;
      return false;
    }
    const lc = offsetToLineCol(lineStarts, start);
    const tok = { type, value, start, end, line: lc.line, column: lc.column };
    if (extra) Object.assign(tok, extra);
    tokens.push(tok);
    if (type === "punct") {
      regexAllowed = REGEX_BEFORE_PUNCT.has(value);
    } else if (type === "ident") {
      regexAllowed = REGEX_BEFORE_KEYWORDS.has(value);
    } else if (type === "template_head" || type === "template_mid") {
      regexAllowed = true;
    } else {
      regexAllowed = false;
    }
    return true;
  };

  const scanTemplatePart = (startIdx, isHead) => {
    let j = startIdx;
    let raw = "";
    while (j < n) {
      const c = s[j];
      if (c === "\\") {
        if (j + 1 < n) {
          raw += s.slice(j, j + 2);
          j += 2;
        } else {
          j += 1;
        }
        continue;
      }
      if (c === "`") {
        const type = isHead ? "template_str" : "template_tail";
        pushTok(type, raw, startIdx - (isHead ? 1 : 1), j + 1);
        return j + 1;
      }
      if (c === "$" && s[j + 1] === "{") {
        const type = isHead ? "template_head" : "template_mid";
        pushTok(type, raw, startIdx - 1, j + 2);
        templateBraceStack.push(0);
        return j + 2;
      }
      raw += c;
      j += 1;
    }
    if (!parseError) {
      const lc = offsetToLineCol(lineStarts, startIdx);
      parseError = { line: lc.line, column: lc.column, message: "Unterminated template literal" };
    }
    pushTok(isHead ? "template_str" : "template_tail", raw, startIdx - 1, n);
    return n;
  };

  while (i < n) {
    if (tokens.length >= maxTokens) {
      tokensCapped = true;
      break;
    }
    const ch = s[i];

    // Whitespace
    if (ch <= " ") {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && s[i + 1] === "/") {
      i += 2;
      while (i < n && s[i] !== "\n") i += 1;
      continue;
    }

    // Block comment
    if (ch === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      if (end === -1) {
        if (!parseError) {
          const lc = offsetToLineCol(lineStarts, i);
          parseError = { line: lc.line, column: lc.column, message: "Unterminated block comment" };
        }
        break;
      }
      i = end + 2;
      continue;
    }

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let val = "";
      let closed = false;
      while (i < n) {
        const c = s[i];
        if (c === "\\") {
          if (i + 1 < n) {
            const esc = s[i + 1];
            if (esc === "n") val += "\n";
            else if (esc === "t") val += "\t";
            else if (esc === "r") val += "\r";
            else if (esc !== "\n" && esc !== "\r") val += esc;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        if (c === "\n") break;
        val += c;
        i += 1;
      }
      if (!closed && !parseError) {
        const lc = offsetToLineCol(lineStarts, start);
        parseError = { line: lc.line, column: lc.column, message: "Unterminated string literal" };
      }
      pushTok("string", val, start, i, { quote });
      continue;
    }

    // Template literal
    if (ch === "`") {
      i = scanTemplatePart(i + 1, true);
      continue;
    }

    // Regex literal vs '/' or '/='
    if (ch === "/" && regexAllowed) {
      const start = i;
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const c = s[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "[") {
          inClass = true;
          j += 1;
          continue;
        }
        if (c === "]" && inClass) {
          inClass = false;
          j += 1;
          continue;
        }
        if (c === "/" && !inClass) {
          j += 1;
          while (j < n && /[a-zA-Z]/.test(s[j])) j += 1;
          closed = true;
          break;
        }
        if (c === "\n") break;
        j += 1;
      }
      if (closed) {
        pushTok("regex", s.slice(start, j), start, j);
        i = j;
        continue;
      }
    }

    // Template brace balance for '}'
    if (ch === "}" && templateBraceStack.length > 0) {
      const topDepth = templateBraceStack[templateBraceStack.length - 1];
      if (topDepth === 0) {
        templateBraceStack.pop();
        i = scanTemplatePart(i + 1, false);
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] = topDepth - 1;
    } else if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
    }

    // Numbers
    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < n && s[i + 1] >= "0" && s[i + 1] <= "9")) {
      const start = i;
      if (ch === "0" && (s[i + 1] === "x" || s[i + 1] === "X" || s[i + 1] === "b" || s[i + 1] === "B" || s[i + 1] === "o" || s[i + 1] === "O")) {
        i += 2;
        while (i < n && /[0-9a-fA-F_]/.test(s[i])) i += 1;
      } else {
        while (i < n && /[0-9_]/.test(s[i])) i += 1;
        if (i < n && s[i] === ".") {
          i += 1;
          while (i < n && /[0-9_]/.test(s[i])) i += 1;
        }
        if (i < n && (s[i] === "e" || s[i] === "E")) {
          i += 1;
          if (i < n && (s[i] === "+" || s[i] === "-")) i += 1;
          while (i < n && /[0-9_]/.test(s[i])) i += 1;
        }
      }
      if (i < n && s[i] === "n") i += 1;
      pushTok("number", s.slice(start, i), start, i);
      continue;
    }

    // Private identifier (#name) or regular identifier
    if (ch === "#" && i + 1 < n && isIdentStart(s[i + 1])) {
      const start = i;
      i += 2;
      while (i < n && isIdentPart(s[i])) i += 1;
      pushTok("ident", s.slice(start, i), start, i, { isPrivate: true });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdentPart(s[i])) i += 1;
      pushTok("ident", s.slice(start, i), start, i);
      continue;
    }

    // Multi-char punctuators (longest first)
    const s4 = s.slice(i, i + 4);
    if (s4 === ">>>=") {
      pushTok("punct", s4, i, i + 4);
      i += 4;
      continue;
    }
    const s3 = s.slice(i, i + 3);
    if (
      s3 === "===" || s3 === "!==" || s3 === ">>>" || s3 === "<<=" || s3 === ">>=" ||
      s3 === "**=" || s3 === "&&=" || s3 === "||=" || s3 === "??=" || s3 === "..."
    ) {
      pushTok("punct", s3, i, i + 3);
      i += 3;
      continue;
    }
    const s2 = s.slice(i, i + 2);
    if (
      s2 === "=>" || s2 === "?." || s2 === "??" || s2 === "&&" || s2 === "||" ||
      s2 === "==" || s2 === "!=" || s2 === "<=" || s2 === ">=" || s2 === "<<" ||
      s2 === ">>" || s2 === "++" || s2 === "--" || s2 === "**" || s2 === "+=" ||
      s2 === "-=" || s2 === "*=" || s2 === "/=" || s2 === "%=" || s2 === "&=" ||
      s2 === "|=" || s2 === "^="
    ) {
      if (s2 === "?." && i + 2 < n && s[i + 2] >= "0" && s[i + 2] <= "9") {
        pushTok("punct", "?", i, i + 1);
        i += 1;
        continue;
      }
      pushTok("punct", s2, i, i + 2);
      i += 2;
      continue;
    }

    pushTok("punct", ch, i, i + 1);
    i += 1;
  }

  return { tokens, lineCount: lineStarts.length, tokensCapped, parseError };
}

function stripJsonComments(text) {
  const s = String(text || "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '"') {
      const start = i;
      i += 1;
      while (i < s.length) {
        if (s[i] === "\\") i += 2;
        else if (s[i] === '"') {
          i += 1;
          break;
        } else i += 1;
      }
      out += s.slice(start, i);
      continue;
    }
    if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      i = end === -1 ? s.length : end + 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function safeReadJson(absPath) {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_READ_BYTES) return null;
    const raw = fs.readFileSync(absPath, "utf8");
    return JSON.parse(stripJsonComments(raw));
  } catch (_) {
    return null;
  }
}

function resolvePackageExportsTarget(exportsField, subpathKey = ".") {
  if (!exportsField) return null;
  if (typeof exportsField === "string") {
    return subpathKey === "." ? exportsField : null;
  }
  if (typeof exportsField !== "object") return null;

  const pickCondition = (val) => {
    if (!val) return null;
    if (typeof val === "string") return val;
    if (Array.isArray(val)) {
      for (const item of val) {
        const hit = pickCondition(item);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof val === "object") {
      for (const key of ["import", "module", "node", "require", "default", "types"]) {
        if (Object.prototype.hasOwnProperty.call(val, key)) {
          const hit = pickCondition(val[key]);
          if (hit) return hit;
        }
      }
      for (const v of Object.values(val)) {
        const hit = pickCondition(v);
        if (hit) return hit;
      }
    }
    return null;
  };

  if (Object.prototype.hasOwnProperty.call(exportsField, subpathKey)) {
    return pickCondition(exportsField[subpathKey]);
  }
  // If exportsField is a condition map (keys don't start with '.') and subpathKey === '.'
  const keys = Object.keys(exportsField);
  if (subpathKey === "." && keys.length > 0 && !keys.some((k) => k.startsWith("."))) {
    return pickCondition(exportsField);
  }
  // Wildcard subpath exports like "./*": "./src/*.js" or imports like "#core/*": "./src/core/*.js"
  const subNorm = (subpathKey.startsWith("./") || subpathKey.startsWith("#") || subpathKey === ".")
    ? subpathKey
    : `./${subpathKey}`;
  for (const [pat, target] of Object.entries(exportsField)) {
    if (!pat.includes("*")) continue;
    const starIdx = pat.indexOf("*");
    const pre = pat.slice(0, starIdx);
    const suf = pat.slice(starIdx + 1);
    if (subNorm.startsWith(pre) && subNorm.endsWith(suf) && subNorm.length >= pre.length + suf.length) {
      const cap = subNorm.slice(pre.length, subNorm.length - suf.length);
      const rawTarget = pickCondition(target);
      if (rawTarget) return rawTarget.replace(/\*/g, cap);
    }
  }
  return null;
}

function isWithinWorkspaceRoot(absPath, root) {
  const rel = path.relative(path.resolve(root), path.resolve(absPath));
  return Boolean(rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)));
}

function readTsConfigMerged(absPath, root, visited = new Set(), depth = 0) {
  if (depth > 6) return null;
  const resolved = path.resolve(absPath);
  if (!isWithinWorkspaceRoot(resolved, root)) return null;
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  if (visited.has(key)) return null;
  visited.add(key);

  const raw = safeReadJson(resolved);
  if (!raw || typeof raw !== "object") return null;

  let mergedOpts = {};
  const extList = typeof raw.extends === "string"
    ? [raw.extends]
    : Array.isArray(raw.extends)
    ? raw.extends.filter((x) => typeof x === "string")
    : [];

  for (const extRef of extList) {
    const trimmed = extRef.trim();
    if (!trimmed || (!trimmed.startsWith(".") && !trimmed.startsWith("/"))) continue;
    const baseDir = path.dirname(resolved);
    const cand = trimmed.endsWith(".json") ? path.resolve(baseDir, trimmed) : path.resolve(baseDir, `${trimmed}.json`);
    const parent = readTsConfigMerged(cand, root, visited, depth + 1);
    if (parent && parent.compilerOptions) {
      mergedOpts = {
        ...mergedOpts,
        ...parent.compilerOptions,
        paths: {
          ...(parent.compilerOptions.paths || {}),
          ...(mergedOpts.paths || {}),
        },
      };
    }
  }

  const ownOpts = raw.compilerOptions && typeof raw.compilerOptions === "object" ? raw.compilerOptions : {};
  const finalOpts = {
    ...mergedOpts,
    ...ownOpts,
    paths: ownOpts.paths
      ? { ...(mergedOpts.paths || {}), ...ownOpts.paths }
      : mergedOpts.paths,
  };
  return {
    ...raw,
    compilerOptions: finalOpts,
  };
}

/**
 * Build a workspace-bounded JS/TS module resolver supporting:
 * - Relative paths, extensionless JS/TS/JSX/TSX/MJS/CJS/MTS/CTS/D.TS, directory index files, and TS ESM `.js`->`.ts` mapping
 * - package.json `#imports` subpath aliases and scoped package `"name"`/`"exports"`/`"types"` inside workspaceRoot
 * - jsconfig.json / tsconfig.json `extends`, `compilerOptions.baseUrl`, `compilerOptions.paths`, `references`, and `outDir`->`rootDir` mapping
 * - Honest external classification for Node builtins & unconfigured third-party packages
 */
function buildJsModuleResolver(workspaceRoot, jsFiles, options = {}) {
  const root = path.resolve(workspaceRoot);
  const servedRootContext = options.servedRootContext || null;
  const fileSet = new Set(jsFiles);
  const lowerMap = new Map();
  for (const rel of jsFiles) lowerMap.set(rel.toLowerCase(), rel);

  const pkgByDir = new Map();
  const namedPkgs = [];
  const jsConfigsByDir = new Map();

  // Discover package.json / jsconfig.json / tsconfig.json in dirs relevant to scanned JS/TS files + ancestors + tsconfig references
  const dirSet = new Set([""]);
  for (const rel of jsFiles) {
    let cur = path.posix.dirname(rel);
    while (cur && cur !== ".") {
      dirSet.add(cur);
      const next = path.posix.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  const scannedConfigDirs = new Set();
  const configQueue = Array.from(dirSet);
  while (configQueue.length > 0 && scannedConfigDirs.size < 256) {
    const relDir = configQueue.shift();
    if (scannedConfigDirs.has(relDir)) continue;
    scannedConfigDirs.add(relDir);

    const absDir = relDir ? path.join(root, relDir) : root;
    if (!isWithinWorkspaceRoot(absDir, root)) continue;

    const pkg = safeReadJson(path.join(absDir, "package.json"));
    if (pkg && typeof pkg === "object") {
      pkgByDir.set(relDir, pkg);
      if (typeof pkg.name === "string" && pkg.name.trim()) {
        namedPkgs.push({ dir: relDir, name: pkg.name.trim(), pkg });
      }
    }

    const tsCfgPath = path.join(absDir, "tsconfig.json");
    const jsCfgPath = path.join(absDir, "jsconfig.json");
    const tsCfg = fs.existsSync(tsCfgPath) ? readTsConfigMerged(tsCfgPath, root) : null;
    const jsCfg = tsCfg || (fs.existsSync(jsCfgPath) ? readTsConfigMerged(jsCfgPath, root) : null);
    if (jsCfg && typeof jsCfg === "object") {
      if (jsCfg.compilerOptions) {
        jsConfigsByDir.set(relDir, jsCfg.compilerOptions);
      }
      if (Array.isArray(jsCfg.references)) {
        for (const ref of jsCfg.references.slice(0, 32)) {
          if (!ref || typeof ref.path !== "string") continue;
          const refAbs = path.resolve(absDir, ref.path);
          if (!isWithinWorkspaceRoot(refAbs, root)) continue;
          const refDirAbs = refAbs.toLowerCase().endsWith(".json") ? path.dirname(refAbs) : refAbs;
          const refRelDir = path.relative(root, refDirAbs).split(path.sep).join("/");
          if (!scannedConfigDirs.has(refRelDir)) configQueue.push(refRelDir);
          if (refAbs.toLowerCase().endsWith(".json") && fs.existsSync(refAbs)) {
            const refCfg = readTsConfigMerged(refAbs, root);
            if (refCfg && refCfg.compilerOptions && !jsConfigsByDir.has(refRelDir)) {
              jsConfigsByDir.set(refRelDir, refCfg.compilerOptions);
            }
          }
        }
      }
    }
  }
  namedPkgs.sort((a, b) => b.name.length - a.name.length);

  const findNearestConfig = (fromFileRel, map) => {
    let cur = path.posix.dirname(fromFileRel);
    if (cur === ".") cur = "";
    while (true) {
      if (map.has(cur)) return { dir: cur, cfg: map.get(cur) };
      if (!cur) break;
      const next = path.posix.dirname(cur);
      cur = next === "." ? "" : next;
    }
    return null;
  };

  const tsExtRewriteCandidates = (clean) => {
    const out = [clean];
    if (/\.js$/i.test(clean)) {
      const stem = clean.slice(0, -3);
      out.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`);
    } else if (/\.jsx$/i.test(clean)) {
      const stem = clean.slice(0, -4);
      out.push(`${stem}.tsx`, `${stem}.d.ts`);
    } else if (/\.mjs$/i.test(clean)) {
      const stem = clean.slice(0, -4);
      out.push(`${stem}.mts`, `${stem}.d.mts`);
    } else if (/\.cjs$/i.test(clean)) {
      const stem = clean.slice(0, -4);
      out.push(`${stem}.cts`, `${stem}.d.cts`);
    }
    return out;
  };

  const tryOutDirToRootDir = (clean, cfgDir) => {
    const cfg = jsConfigsByDir.get(cfgDir);
    if (!cfg || !cfg.outDir) return null;
    const outDirRel = path.posix.normalize(
      path.posix.join(cfgDir || ".", String(cfg.outDir).replace(/\\/g, "/"))
    ).replace(/^\.\//, "");
    const rootDirRel = cfg.rootDir
      ? path.posix.normalize(path.posix.join(cfgDir || ".", String(cfg.rootDir).replace(/\\/g, "/"))).replace(/^\.\//, "")
      : cfgDir || "";
    const outPrefix = outDirRel && outDirRel !== "." ? `${outDirRel}/` : "";
    if (!outPrefix || !clean.startsWith(outPrefix)) return null;
    const sub = clean.slice(outPrefix.length);
    const remapped = rootDirRel && rootDirRel !== "." ? `${rootDirRel}/${sub}` : sub;
    for (const v of tsExtRewriteCandidates(remapped)) {
      if (fileSet.has(v)) return v;
      const low = lowerMap.get(v.toLowerCase());
      if (low) return low;
    }
    return null;
  };

  const matchScannedFile = (relCandidate, cfgDirHint = "") => {
    const clean = path.posix.normalize(String(relCandidate || "").replace(/\\/g, "/")).replace(/^\.\//, "");
    if (!clean || clean === "." || clean === ".." || clean.startsWith("../") || path.posix.isAbsolute(clean)) {
      return { escaped: clean === ".." || clean.startsWith("../"), hit: null };
    }
    const variants = [
      ...tsExtRewriteCandidates(clean),
      `${clean}.ts`,
      `${clean}.tsx`,
      `${clean}.mts`,
      `${clean}.cts`,
      `${clean}.js`,
      `${clean}.jsx`,
      `${clean}.mjs`,
      `${clean}.cjs`,
      `${clean}.d.ts`,
      `${clean}.d.mts`,
      `${clean}.d.cts`,
      `${clean}/index.ts`,
      `${clean}/index.tsx`,
      `${clean}/index.mts`,
      `${clean}/index.cts`,
      `${clean}/index.js`,
      `${clean}/index.jsx`,
      `${clean}/index.mjs`,
      `${clean}/index.cjs`,
      `${clean}/index.d.ts`,
    ];
    for (const v of variants) {
      if (fileSet.has(v)) return { escaped: false, hit: v };
      const low = lowerMap.get(v.toLowerCase());
      if (low) return { escaped: false, hit: low };
    }
    if (cfgDirHint !== undefined) {
      const remapped = tryOutDirToRootDir(clean, cfgDirHint);
      if (remapped) return { escaped: false, hit: remapped };
      if (jsConfigsByDir.size > 0) {
        const sortedDirs = Array.from(jsConfigsByDir.keys()).sort((a, b) => b.length - a.length);
        for (const cdir of sortedDirs) {
          if (cdir === cfgDirHint) continue;
          const r2 = tryOutDirToRootDir(clean, cdir);
          if (r2) return { escaped: false, hit: r2 };
        }
      }
    }
    // Check dir/package.json main/exports/types inside workspace
    if (pkgByDir.has(clean)) {
      const subPkg = pkgByDir.get(clean);
      const entry =
        resolvePackageExportsTarget(subPkg.exports, ".") ||
        subPkg.module ||
        subPkg.main ||
        subPkg.types ||
        subPkg.typings;
      if (typeof entry === "string" && entry.trim()) {
        const joined = path.posix.normalize(path.posix.join(clean, entry.trim().replace(/^\.\//, "")));
        for (const v of tsExtRewriteCandidates(joined)) {
          if (fileSet.has(v)) return { escaped: false, hit: v };
          const low = lowerMap.get(v.toLowerCase());
          if (low) return { escaped: false, hit: low };
        }
        const remapped = tryOutDirToRootDir(joined, clean);
        if (remapped) return { escaped: false, hit: remapped };
      }
    }
    return { escaped: false, hit: null };
  };

  const resolveFromBaseDir = (baseDir, relSpec, cfgDirHint = baseDir) => {
    const cleanSpec = String(relSpec || "").replace(/\\/g, "/");
    if (cleanSpec.startsWith("/")) {
      return matchScannedFile(cleanSpec.replace(/^\/+/, ""), cfgDirHint);
    }
    const joined = baseDir ? path.posix.join(baseDir, cleanSpec) : cleanSpec;
    return matchScannedFile(joined, cfgDirHint);
  };

  return {
    // Sources whose compiled output path would end with the complete URL path.
    compiledSources(urlPath) {
      const segs = String(urlPath || "").split("/");
      const found = new Map();
      for (const cfgDir of Array.from(jsConfigsByDir.keys()).sort()) {
        const outDir = jsConfigsByDir.get(cfgDir)?.outDir;
        if (!outDir) continue;
        const out = path.posix.normalize(path.posix.join(cfgDir || ".", String(outDir).replace(/\\/g, "/"))).replace(/\/+$/, "");
        if (out === "." || out === ".." || out.startsWith("../") || path.posix.isAbsolute(out)) continue;
        for (let k = 0; k < segs.length; k += 1) {
          const head = segs.slice(0, k).join("/");
          if (head && out !== head && !out.endsWith(`/${head}`)) continue;
          const builtPath = `${out}/${segs.slice(k).join("/")}`;
          const source = tryOutDirToRootDir(builtPath, cfgDir);
          if (source && !isTypeDeclarationFile(source)) found.set(`${source}|${builtPath}`, { source, builtPath });
        }
      }
      return Array.from(found.values());
    },

    getNearestModuleType(fileRel) {
      const found = findNearestConfig(fileRel, pkgByDir);
      return found?.cfg?.type === "module" ? "module" : "commonjs";
    },

    resolve(fromFileRel, rawSpec) {
      const spec = String(rawSpec || "").trim();
      if (!spec) {
        return { status: "unresolved", targetFile: null, reason: "Empty import specifier" };
      }
      if (/^(?:https?:|data:|blob:)/i.test(spec)) {
        return { status: "external", targetFile: null, reason: `Remote URL import (${spec})` };
      }
      if (spec.startsWith("node:") || NODE_BUILTINS.has(spec)) {
        return { status: "external", targetFile: null, reason: `Node.js built-in module (${spec})` };
      }

      const fromDir = path.posix.dirname(fromFileRel);
      const baseDir = fromDir === "." ? "" : fromDir;

      // 1. Relative or root-relative local specifier
      if (spec.startsWith("/")) {
        if (servedRootContext && Array.isArray(servedRootContext.roots) && servedRootContext.roots.length > 0) {
          const wr = resolveWebPathWithRoots(fromFileRel, spec, fileSet, lowerMap, servedRootContext, {
            customMatch: (cand) => matchScannedFile(cand, "").hit,
          });
          if (wr.status === "resolved" && wr.targetFile) {
            return {
              status: "resolved",
              targetFile: wr.targetFile,
              servedRoot: wr.servedRoot || null,
              urlPrefix: wr.urlPrefix || null,
              reason: wr.detail || `Resolved via served root to ${wr.targetFile}`,
            };
          }
          return {
            status: "unresolved",
            targetFile: null,
            ambiguous: Boolean(wr.ambiguous),
            candidates: wr.candidates || undefined,
            escapedWorkspace: Boolean(wr.escapedWorkspace),
            escapedServedRoot: Boolean(wr.escapedServedRoot),
            reason: wr.detail || `Root-relative module '${spec}' not found under served roots`,
          };
        }
        const res = resolveFromBaseDir(baseDir, spec);
        if (res.escaped) {
          return { status: "unresolved", targetFile: null, escapedWorkspace: true, reason: `Path '${spec}' escapes workspace root` };
        }
        if (res.hit) {
          return { status: "resolved", targetFile: res.hit, reason: `Resolved to ${res.hit}` };
        }
        return { status: "unresolved", targetFile: null, reason: `Local module '${spec}' not found in scanned workspace files` };
      }
      if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
        const res = resolveFromBaseDir(baseDir, spec);
        if (res.escaped) {
          return { status: "unresolved", targetFile: null, escapedWorkspace: true, reason: `Path '${spec}' escapes workspace root` };
        }
        if (res.hit) {
          return { status: "resolved", targetFile: res.hit, reason: `Resolved to ${res.hit}` };
        }
        return { status: "unresolved", targetFile: null, reason: `Local module '${spec}' not found in scanned workspace files` };
      }

      // 2. package.json #imports subpath alias
      if (spec.startsWith("#")) {
        const pkgHit = findNearestConfig(fromFileRel, pkgByDir);
        const importsMap = pkgHit?.cfg?.imports;
        if (importsMap && typeof importsMap === "object") {
          const mapped = resolvePackageExportsTarget(importsMap, spec);
          if (mapped) {
            if (!mapped.startsWith("./") && !mapped.startsWith("../")) {
              return { status: "external", targetFile: null, reason: `External #import target (${mapped})` };
            }
            const res = resolveFromBaseDir(pkgHit.dir, mapped);
            if (res.hit) {
              return { status: "resolved", targetFile: res.hit, reason: `Resolved subpath alias ${spec} -> ${res.hit}` };
            }
            return { status: "unresolved", targetFile: null, reason: `Subpath alias ${spec} target '${mapped}' not found in workspace` };
          }
        }
        return { status: "unresolved", targetFile: null, reason: `Unresolved package #import '${spec}'` };
      }

      // 3. jsconfig.json / tsconfig.json compilerOptions.paths & baseUrl
      const jsCfgHit = findNearestConfig(fromFileRel, jsConfigsByDir);
      if (jsCfgHit && jsCfgHit.cfg) {
        const cfgDir = jsCfgHit.dir;
        const baseRel = typeof jsCfgHit.cfg.baseUrl === "string" && jsCfgHit.cfg.baseUrl.trim()
          ? path.posix.normalize(path.posix.join(cfgDir, jsCfgHit.cfg.baseUrl.trim().replace(/\\/g, "/")))
          : cfgDir;
        const safeBase = baseRel === "." ? "" : baseRel.startsWith("..") ? "" : baseRel;
        const pathsMap = jsCfgHit.cfg.paths;
        if (pathsMap && typeof pathsMap === "object") {
          const patterns = Object.entries(pathsMap).sort((a, b) => {
            const pa = a[0].split("*")[0].length;
            const pb = b[0].split("*")[0].length;
            return pb - pa;
          });
          for (const [pat, targets] of patterns) {
            if (!Array.isArray(targets)) continue;
            const starIdx = pat.indexOf("*");
            let matched = false;
            let cap = "";
            if (starIdx === -1) {
              matched = spec === pat;
            } else {
              const pre = pat.slice(0, starIdx);
              const suf = pat.slice(starIdx + 1);
              if (spec.startsWith(pre) && spec.endsWith(suf) && spec.length >= pre.length + suf.length) {
                matched = true;
                cap = spec.slice(pre.length, spec.length - suf.length);
              }
            }
            if (!matched) continue;
            for (const tgt of targets) {
              if (typeof tgt !== "string") continue;
              const expanded = starIdx === -1 ? tgt : tgt.replace("*", cap);
              const res = resolveFromBaseDir(safeBase, expanded);
              if (res.hit) {
                return { status: "resolved", targetFile: res.hit, reason: `Resolved path alias ${spec} -> ${res.hit}` };
              }
            }
            return { status: "unresolved", targetFile: null, reason: `Configured path alias '${spec}' target not found in workspace` };
          }
        }
        if (typeof jsCfgHit.cfg.baseUrl === "string" && jsCfgHit.cfg.baseUrl.trim()) {
          const res = resolveFromBaseDir(safeBase, spec);
          if (res.hit) {
            return { status: "resolved", targetFile: res.hit, reason: `Resolved via baseUrl to ${res.hit}` };
          }
        }
      }

      // 4. Scoped / named workspace package in package.json
      for (const wp of namedPkgs) {
        if (spec === wp.name || spec.startsWith(wp.name + "/")) {
          const sub = spec === wp.name ? "." : `./${spec.slice(wp.name.length + 1)}`;
          const expTarget = resolvePackageExportsTarget(wp.pkg.exports, sub);
          const candidateRel = expTarget || (sub === "." ? (wp.pkg.module || wp.pkg.main || wp.pkg.types || wp.pkg.typings || "index") : sub.slice(2));
          const res = resolveFromBaseDir(wp.dir, candidateRel, wp.dir);
          if (res.hit) {
            return { status: "resolved", targetFile: res.hit, reason: `Resolved workspace package ${spec} -> ${res.hit}` };
          }
          return { status: "unresolved", targetFile: null, reason: `Workspace package '${spec}' target not found` };
        }
      }

      // 5. External third-party / bare / scoped package (e.g. lodash, @scope/pkg)
      return { status: "external", targetFile: null, reason: `External package (${spec})` };
    },
  };
}

/**
 * Parse a single JS/MJS/CJS/JSX/TS/TSX/MTS/CTS/D.TS file statically.
 * Uses the TypeScript compiler syntax API when safely available (without loading workspace code),
 * falling back to the bounded built-in token scanner.
 */
function parseJsFile(fileRel, text, options = {}) {
  const tsCompiler = loadTypeScriptCompiler(options);
  if (tsCompiler) {
    return parseWithTypeScriptAst(tsCompiler, fileRel, text, options);
  }
  const isDts = isTypeDeclarationFile(fileRel);
  const maxTokens = Number.isInteger(options.maxTokens) ? options.maxTokens : MAX_JS_TOKENS;
  const maxDefs = Number.isInteger(options.maxDefs) ? options.maxDefs : MAX_JS_DEFS;
  const { tokens, lineCount, tokensCapped, parseError } = tokenizeJs(text, maxTokens);

  const imports = [];
  const exportsList = [];
  const defs = [];
  const defsById = new Map();
  const topLevelCalls = [];
  const topLevelVars = new Map(); // name -> { kind, ... }
  const pendingOverloads = new Map();
  let defsTruncated = false;
  let hasTopLevelEffects = false;
  let hasRequireMainGuard = false;
  let mainGuardLine = 1;
  let hasDynamicExports = false;

  const n = tokens.length;
  const tokAt = (idx) => (idx >= 0 && idx < n ? tokens[idx] : null);

  function skipBalancedAngles(openIdx) {
    if (tokAt(openIdx)?.value !== "<") return openIdx;
    let depth = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    for (let k = openIdx; k < n && k < openIdx + 128; k += 1) {
      const v = tokens[k].value;
      if (v === "(") paren += 1;
      else if (v === ")" && paren > 0) paren -= 1;
      else if (v === "{") brace += 1;
      else if (v === "}" && brace > 0) brace -= 1;
      else if (v === "[") bracket += 1;
      else if (v === "]" && bracket > 0) bracket -= 1;
      else if (v === ";" && paren === 0 && brace === 0 && bracket === 0) return openIdx;
      else if (v === "<" && paren === 0 && brace === 0 && bracket === 0) depth += 1;
      else if (v === ">" && paren === 0 && brace === 0 && bracket === 0) {
        depth -= 1;
        if (depth === 0) return k + 1;
      } else if (v === ">>" && paren === 0 && brace === 0 && bracket === 0) {
        depth -= 2;
        if (depth <= 0) return k + 1;
      }
    }
    return openIdx;
  }

  function skipTypeAnnotationUntil(startIdx, stopValues) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let angle = 0;
    let k = startIdx;
    while (k < n) {
      const v = tokens[k].value;
      if (paren === 0 && bracket === 0 && brace === 0 && angle === 0 && stopValues.has(v)) {
        return k;
      }
      if (v === "(") paren += 1;
      else if (v === ")") {
        if (paren === 0 && stopValues.has(")")) return k;
        if (paren > 0) paren -= 1;
      } else if (v === "[") bracket += 1;
      else if (v === "]" && bracket > 0) bracket -= 1;
      else if (v === "{") brace += 1;
      else if (v === "}") {
        if (brace === 0 && stopValues.has("}")) return k;
        if (brace > 0) brace -= 1;
      } else if (v === "<") angle += 1;
      else if (v === ">" && angle > 0) angle -= 1;
      else if (v === "=>" && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
        // Function type `(a: A) => B` inside type annotation — keep consuming return type
      }
      k += 1;
    }
    return k;
  }

  function findMatchingClose(openIdx, openChar, closeChar) {
    let depth = 0;
    for (let k = openIdx; k < n; k += 1) {
      if (tokens[k].type !== "punct") continue;
      const v = tokens[k].value;
      if (v === openChar) depth += 1;
      else if (v === closeChar) {
        depth -= 1;
        if (depth === 0) return k;
      }
    }
    return n - 1;
  }

  function formatSliceText(startIdx, endIdx, limit = 88) {
    const parts = [];
    for (let k = startIdx; k <= endIdx && k < n; k += 1) {
      const t = tokens[k];
      if (t.type === "string") parts.push(`"${t.value}"`);
      else if (t.type === "template_str") parts.push("`...`");
      else parts.push(t.value);
    }
    const raw = parts
      .join(" ")
      .replace(/\s+([.,;)\]])/g, "$1")
      .replace(/([(\[.]|\?\.)\s+/g, "$1")
      .replace(/\s+(\?\.)/g, "$1")
      .replace(/([A-Za-z0-9_$\]])\s+\(/g, (m, p1) =>
        /^(?:if|for|while|switch|catch|return|throw|typeof|await|yield|new|case|in|of)$/.test(p1) ? m : `${p1}(`
      )
      .replace(/([A-Za-z0-9_$)\]])\s+\[/g, "$1[")
      .trim();
    return raw.length <= limit ? raw : `${raw.slice(0, limit - 3)}...`;
  }

  function parseParamNames(openParenIdx, closeParenIdx) {
    const params = [];
    const boundNames = new Set();
    let depth = 0;
    let curName = null;
    for (let k = openParenIdx + 1; k < closeParenIdx; k += 1) {
      const t = tokens[k];
      if (t.value === "(" || t.value === "[" || t.value === "{") {
        depth += 1;
        continue;
      }
      if (t.value === ")" || t.value === "]" || t.value === "}") {
        if (depth > 0) depth -= 1;
        continue;
      }
      if (depth === 0 && (t.value === "public" || t.value === "private" || t.value === "protected" || t.value === "readonly") && tokAt(k + 1)?.type === "ident") {
        continue;
      }
      if (t.type === "ident") {
        if (depth === 0 && !curName) {
          if (t.value !== "this") {
            curName = t.value;
            params.push({ name: t.value });
            boundNames.add(t.value);
          } else {
            curName = "this";
          }
          if (tokAt(k + 1)?.value === "?" && (tokAt(k + 2)?.value === ":" || tokAt(k + 2)?.value === "," || tokAt(k + 2)?.value === "=" || k + 2 === closeParenIdx)) {
            k += 1;
          }
          continue;
        } else if (depth > 0 && tokAt(k + 1)?.value !== ":") {
          // Inside destructuring: skip property keys (`key: local`) and default values after `=`
          boundNames.add(t.value);
        }
      }
      if (depth === 0 && t.value === ":") {
        // Skip TS parameter type annotation up to `=` or `,` or `)`
        const nextStop = skipTypeAnnotationUntil(k + 1, new Set(["=", ",", ")"]));
        k = nextStop - 1;
        continue;
      }
      if (t.value === "=") {
        // Skip default value expression at current brace/bracket/paren depth
        const targetDepth = depth;
        let d2 = depth;
        k += 1;
        while (k < closeParenIdx) {
          const tv = tokens[k].value;
          if (tv === "(" || tv === "[" || tv === "{") d2 += 1;
          else if (tv === ")" || tv === "]" || tv === "}") {
            if (d2 === targetDepth) {
              k -= 1; // let outer loop adjust depth
              break;
            }
            if (d2 > 0) d2 -= 1;
          } else if (tv === "," && d2 === targetDepth) break;
          k += 1;
        }
        if (targetDepth === 0) curName = null;
      } else if (depth === 0 && t.value === ",") {
        curName = null;
      }
    }
    return { params, boundNames };
  }

  function isArrowAt(idx) {
    const t = tokAt(idx);
    if (!t) return null;
    let k = idx;
    let isAsync = false;
    if (t.type === "ident" && t.value === "async") {
      isAsync = true;
      k += 1;
    }
    if (tokAt(k)?.value === "<") {
      const afterGen = skipBalancedAngles(k);
      if (afterGen === k) return null;
      k = afterGen;
    }
    const next = tokAt(k);
    if (!next) return null;
    if (next.type === "ident") {
      const arrow = tokAt(k + 1);
      if (arrow && arrow.value === "=>") {
        return {
          isAsync,
          params: [{ name: next.value }],
          boundNames: new Set([next.value]),
          arrowIdx: k + 1,
          bodyStartIdx: k + 2,
        };
      }
      return null;
    }
    if (next.value === "(") {
      const closeP = findMatchingClose(k, "(", ")");
      let afterP = closeP + 1;
      if (tokAt(afterP)?.value === ":") {
        afterP = skipTypeAnnotationUntil(afterP + 1, new Set(["=>", ";", "{", ",", ")", "}", "]"]));
      }
      const arrow = tokAt(afterP);
      if (arrow && arrow.value === "=>") {
        const { params, boundNames } = parseParamNames(k, closeP);
        return {
          isAsync,
          params,
          boundNames,
          arrowIdx: afterP,
          bodyStartIdx: afterP + 1,
        };
      }
    }
    return null;
  }

  function findStatementEnd(startIdx, maxLimit = n - 1) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let k = startIdx; k <= maxLimit && k < n; k += 1) {
      const v = tokens[k].type === "punct" ? tokens[k].value : null;
      if (v === "(") paren += 1;
      else if (v === ")" && paren > 0) paren -= 1;
      else if (v === "[") bracket += 1;
      else if (v === "]" && bracket > 0) bracket -= 1;
      else if (v === "{") brace += 1;
      else if (v === "}") {
        if (brace > 0) brace -= 1;
        else if (paren === 0 && bracket === 0) return k - 1;
      } else if (v === ";" && paren === 0 && bracket === 0 && brace === 0) {
        return k;
      } else if (k > startIdx && paren === 0 && bracket === 0 && brace === 0) {
        const prev = tokens[k - 1];
        if (prev && tokens[k].line > prev.line) {
          // ASI check: stop on newline unless line clearly continues an operator or member chain
          const pv = prev.type === "punct" ? prev.value : null;
          const cv = v;
          const prevContinues =
            pv === "," || pv === "=" || pv === "." || pv === "?." || pv === "+" || pv === "-" ||
            pv === "*" || pv === "/" || pv === "&&" || pv === "||" || pv === "??" || pv === ":" ||
            pv === "?" || pv === "=>";
          const curContinues =
            cv === "." || cv === "?." || cv === "&&" || cv === "||" || cv === "??" || cv === "?" || cv === ":";
          if (!prevContinues && !curContinues) {
            return k - 1;
          }
        }
      }
    }
    return Math.min(maxLimit, n - 1);
  }

  function addDef(rec) {
    if (defs.length >= maxDefs) {
      defsTruncated = true;
      return null;
    }
    defs.push(rec);
    defsById.set(rec.id, rec);
    return rec;
  }

  function makeScope(parentScope, ownerDef = null, classDef = null) {
    return {
      parent: parentScope || null,
      ownerDef,
      classDef,
      bindings: new Map(),
    };
  }

  function resolveInScope(scope, name) {
    let cur = scope;
    while (cur) {
      if (cur.bindings.has(name)) return cur.bindings.get(name);
      cur = cur.parent;
    }
    return null;
  }

  function parseImportBindingsFromSpec(specStart, specEnd, clauseTypeOnly = false) {
    // Handles ESM + TypeScript `import type` and inline `{ type Foo, bar }`
    const bindings = [];
    let k = specStart;
    if (k <= specEnd && tokens[k].type === "ident" && tokens[k].value === "type" && tokAt(k + 1)?.value !== "from") {
      clauseTypeOnly = true;
      k += 1;
    }
    if (k <= specEnd && tokens[k].type === "ident" && tokens[k].value !== "from") {
      bindings.push({ local: tokens[k].value, imported: "default", kind: "default", isTypeOnly: clauseTypeOnly, line: tokens[k].line });
      k += 1;
      if (k <= specEnd && tokens[k].value === ",") k += 1;
    }
    if (k <= specEnd && tokens[k].value === "*") {
      if (tokAt(k + 1)?.value === "as" && tokAt(k + 2)?.type === "ident") {
        bindings.push({ local: tokens[k + 2].value, imported: "*", kind: "namespace", isTypeOnly: clauseTypeOnly, line: tokens[k + 2].line });
      }
      return bindings;
    }
    if (k <= specEnd && tokens[k].value === "{") {
      const closeB = findMatchingClose(k, "{", "}");
      let j = k + 1;
      while (j < closeB && j <= specEnd) {
        let itemTypeOnly = clauseTypeOnly;
        if (tokens[j].type === "ident" && tokens[j].value === "type" && tokAt(j + 1)?.type === "ident" && tokAt(j + 1)?.value !== "as") {
          itemTypeOnly = true;
          j += 1;
        }
        if (tokens[j].type === "ident" || tokens[j].type === "string") {
          const orig = tokens[j].value;
          if (tokAt(j + 1)?.value === "as" && tokAt(j + 2)?.type === "ident") {
            bindings.push({ local: tokens[j + 2].value, imported: orig, kind: "named", isTypeOnly: itemTypeOnly, line: tokens[j + 2].line });
            j += 3;
          } else {
            bindings.push({ local: orig, imported: orig, kind: "named", isTypeOnly: itemTypeOnly, line: tokens[j].line });
            j += 1;
          }
        } else {
          j += 1;
        }
      }
    }
    return bindings;
  }

  function recordImportStatement(rawSpec, specToken, kind, bindings, line, col, isTypeOnly = false) {
    const id = `imp:${fileRel}:${imports.length}:${line}`;
    imports.push({
      id,
      rawSpec,
      kind, // "esm" | "cjs" | "dynamic" | "reexport"
      isTypeOnly: Boolean(isTypeOnly),
      bindings,
      line,
      column: col,
    });
    return id;
  }

  function parseObjectDestructureBindings(openBraceIdx, closeBraceIdx) {
    const pairs = [];
    let j = openBraceIdx + 1;
    let depth = 0;
    while (j < closeBraceIdx) {
      const t = tokens[j];
      if (t.value === "{" || t.value === "[" || t.value === "(") {
        depth += 1;
        j += 1;
        continue;
      }
      if (t.value === "}" || t.value === "]" || t.value === ")") {
        if (depth > 0) depth -= 1;
        j += 1;
        continue;
      }
      if (depth === 0 && t.type === "ident") {
        const key = t.value;
        if (tokAt(j + 1)?.value === ":" && tokAt(j + 2)?.type === "ident") {
          pairs.push({ imported: key, local: tokens[j + 2].value, line: tokens[j + 2].line });
          j += 3;
          continue;
        }
        pairs.push({ imported: key, local: key, line: t.line });
      }
      j += 1;
    }
    return pairs;
  }

  function parseArrayDestructureNames(openBracketIdx, closeBracketIdx) {
    const names = [];
    for (let j = openBracketIdx + 1; j < closeBracketIdx; j += 1) {
      if (tokens[j].type === "ident" && tokAt(j - 1)?.value !== ".") {
        names.push(tokens[j].value);
      }
    }
    return names;
  }

  function collectDestructureLocals(openIdx, closeIdx) {
    const locals = [];
    let j = openIdx + 1;
    let depth = 0;
    while (j < closeIdx) {
      const t = tokens[j];
      if (t.value === "{" || t.value === "[" || t.value === "(") {
        depth += 1;
        j += 1;
        continue;
      }
      if (t.value === "}" || t.value === "]" || t.value === ")") {
        if (depth > 0) depth -= 1;
        j += 1;
        continue;
      }
      if (t.value === "=") {
        const targetDepth = depth;
        let d2 = depth;
        j += 1;
        while (j < closeIdx) {
          const tv = tokens[j].value;
          if (tv === "(" || tv === "[" || tv === "{") d2 += 1;
          else if (tv === ")" || tv === "]" || tv === "}") {
            if (d2 === targetDepth) {
              j -= 1;
              break;
            }
            if (d2 > 0) d2 -= 1;
          } else if (tv === "," && d2 === targetDepth) break;
          j += 1;
        }
        j += 1;
        continue;
      }
      if (t.type === "ident" && tokAt(j - 1)?.value !== "." && tokAt(j + 1)?.value !== ":") {
        locals.push({ local: t.value, line: t.line });
      }
      j += 1;
    }
    return locals;
  }

  function scanCallAndExprTokens(startIdx, endIdx, scope, stepSink, nestedDepth = 0) {
    let k = startIdx;
    while (k <= endIdx && k < n) {
      const t = tokens[k];

      // Check inline arrow function `(x) => ...` or `async x => ...` inside expressions/args
      const arr = isArrowAt(k);
      if (arr && arr.bodyStartIdx <= endIdx) {
        const bodyEnd = tokens[arr.bodyStartIdx]?.value === "{"
          ? findMatchingClose(arr.bodyStartIdx, "{", "}")
          : findStatementEnd(arr.bodyStartIdx, endIdx);
        const fnScope = makeScope(scope, scope.ownerDef, scope.classDef);
        for (const bn of arr.boundNames) {
          fnScope.bindings.set(bn, { kind: "param" });
        }
        const isIife =
          tokAt(bodyEnd + 1)?.value === "(" ||
          (tokAt(k - 1)?.value === "(" && tokAt(bodyEnd + 1)?.value === ")" && tokAt(bodyEnd + 2)?.value === "(");
        const bodyInnerStart = tokens[arr.bodyStartIdx]?.value === "{" ? arr.bodyStartIdx + 1 : arr.bodyStartIdx;
        const bodyInnerEnd = tokens[arr.bodyStartIdx]?.value === "{" ? bodyEnd - 1 : bodyEnd;
        if (isIife) {
          if (bodyInnerStart <= bodyInnerEnd) {
            scanBlockStatements(bodyInnerStart, bodyInnerEnd, fnScope, stepSink, nestedDepth + 1);
          }
        } else if (bodyInnerStart <= bodyInnerEnd) {
          const cbSteps = [];
          scanBlockStatements(bodyInnerStart, bodyInnerEnd, fnScope, cbSteps, nestedDepth + 1);
          if (cbSteps.length > 0) {
            stepSink.push({
              kind: "callback",
              line: t.line,
              endLine: tokens[bodyEnd]?.line || t.line,
              isAsync: Boolean(arr.isAsync),
              isDeferred: true,
              label: "callback",
              expr: formatSliceText(k, Math.min(bodyEnd, k + 8), 48),
              steps: cbSteps,
            });
          }
        }
        k = bodyEnd + 1;
        continue;
      }

      // Inline `function [optName](...) { ... }` expression
      if (
        (t.type === "ident" && t.value === "function") ||
        (t.type === "ident" && t.value === "async" && tokAt(k + 1)?.value === "function")
      ) {
        const isAsync = t.value === "async";
        let fk = isAsync ? k + 2 : k + 1;
        if (tokAt(fk)?.value === "*") fk += 1;
        let optName = null;
        if (tokAt(fk)?.type === "ident") {
          optName = tokens[fk].value;
          fk += 1;
        }
        if (tokAt(fk)?.value === "(") {
          const closeP = findMatchingClose(fk, "(", ")");
          if (tokAt(closeP + 1)?.value === "{") {
            const closeB = findMatchingClose(closeP + 1, "{", "}");
            const { params, boundNames } = parseParamNames(fk, closeP);
            const isIife =
              tokAt(closeB + 1)?.value === "(" ||
              (tokAt(k - 1)?.value === "(" && tokAt(closeB + 1)?.value === ")" && tokAt(closeB + 2)?.value === "(");
            if (optName && scope.ownerDef && nestedDepth < MAX_JS_NESTED_DEPTH) {
              const nestId = `fn:${fileRel}:${scope.ownerDef.qualname}.${optName}@L${t.line}`;
              const nestDef = addDef({
                id: nestId,
                file: fileRel,
                kind: "nested_function",
                name: optName,
                qualname: `${scope.ownerDef.qualname}.${optName}`,
                line: t.line,
                endLine: tokens[closeB].line,
                selectionColumn: tokens[fk - 1]?.column || t.column,
                isAsync,
                params,
                signature: `${isAsync ? "async " : ""}${optName}(${params.map((p) => p.name).join(", ")})`,
                parentId: scope.ownerDef.id,
                steps: [],
                returns: [],
              });
              if (nestDef) {
                const fnScope = makeScope(scope, nestDef, scope.classDef);
                for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
                scanBlockStatements(closeP + 2, closeB - 1, fnScope, nestDef.steps, nestedDepth + 1);
              }
            } else {
              const fnScope = makeScope(scope, scope.ownerDef, scope.classDef);
              for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
              if (isIife) {
                scanBlockStatements(closeP + 2, closeB - 1, fnScope, stepSink, nestedDepth + 1);
              } else {
                const cbSteps = [];
                scanBlockStatements(closeP + 2, closeB - 1, fnScope, cbSteps, nestedDepth + 1);
                if (cbSteps.length > 0) {
                  stepSink.push({
                    kind: "callback",
                    line: t.line,
                    endLine: tokens[closeB]?.line || t.line,
                    isAsync,
                    isDeferred: true,
                    label: optName || "callback",
                    expr: formatSliceText(k, Math.min(closeB, fk + 2), 48),
                    steps: cbSteps,
                  });
                }
              }
            }
            k = closeB + 1;
            continue;
          }
        }
      }

      // Dynamic `import(arg)` call
      if (t.type === "ident" && t.value === "import" && tokAt(k + 1)?.value === "(") {
        const closeP = findMatchingClose(k + 1, "(", ")");
        const argCount = closeP - (k + 2);
        const argTok = tokAt(k + 2);
        if (argCount === 1 && argTok && (argTok.type === "string" || argTok.type === "template_str")) {
          const impId = recordImportStatement(argTok.value, argTok, "dynamic", [], t.line, t.column);
          stepSink.push({
            kind: "call",
            line: t.line,
            column: t.column,
            target: `import("${argTok.value}")`,
            expr: formatSliceText(k, closeP),
            isDynamicImport: true,
            importSpec: argTok.value,
            importId: impId,
          });
        } else {
          const impId = recordImportStatement(formatSliceText(k + 2, closeP - 1) || "<dynamic>", argTok, "dynamic_expr", [], t.line, t.column);
          stepSink.push({
            kind: "call",
            line: t.line,
            column: t.column,
            target: "import(...)",
            expr: formatSliceText(k, closeP),
            forceDynamic: true,
            reason: "Dynamic import() target computed at runtime",
            importId: impId,
          });
        }
        if (k + 2 <= closeP - 1) {
          scanCallAndExprTokens(k + 2, closeP - 1, scope, stepSink, nestedDepth);
        }
        k = closeP + 1;
        continue;
      }

      // `require(...)` call
      if (t.type === "ident" && t.value === "require" && tokAt(k + 1)?.value === "(" && tokAt(k - 1)?.value !== ".") {
        const closeP = findMatchingClose(k + 1, "(", ")");
        const argCount = closeP - (k + 2);
        const argTok = tokAt(k + 2);
        if (argCount === 1 && argTok && (argTok.type === "string" || argTok.type === "template_str")) {
          recordImportStatement(argTok.value, argTok, "cjs", [], t.line, t.column);
        } else {
          const impId = recordImportStatement(formatSliceText(k + 2, closeP - 1) || "<dynamic>", argTok, "dynamic_expr", [], t.line, t.column);
          stepSink.push({
            kind: "call",
            line: t.line,
            column: t.column,
            target: "require(...)",
            expr: formatSliceText(k, closeP),
            forceDynamic: true,
            reason: "Dynamic CommonJS require() target computed at runtime",
            importId: impId,
          });
        }
        if (k + 2 <= closeP - 1) {
          scanCallAndExprTokens(k + 2, closeP - 1, scope, stepSink, nestedDepth);
        }
        k = closeP + 1;
        continue;
      }

      // `new ClassName<T>(...)` or `new ns.ClassName(...)`
      if (t.type === "ident" && t.value === "new" && tokAt(k + 1)?.type === "ident") {
        let ck = k + 1;
        const parts = [tokens[ck].value];
        let targetTok = tokens[ck];
        while ((tokAt(ck + 1)?.value === "." || tokAt(ck + 1)?.value === "?.") && tokAt(ck + 2)?.type === "ident") {
          parts.push(tokens[ck + 2].value);
          targetTok = tokens[ck + 2];
          ck += 2;
        }
        let afterTypeArgs = ck + 1;
        if (tokAt(afterTypeArgs)?.value === "<") afterTypeArgs = skipBalancedAngles(afterTypeArgs);
        const openP = tokAt(afterTypeArgs)?.value === "(" ? afterTypeArgs : -1;
        const closeP = openP !== -1 ? findMatchingClose(openP, "(", ")") : afterTypeArgs - 1;
        const fullTarget = parts.join(".");
        if (parts.length === 1 && parts[0] === "Function") {
          stepSink.push({
            kind: "call",
            line: t.line,
            column: targetTok.column,
            target: "new Function",
            expr: formatSliceText(k, closeP),
            forceDynamic: true,
            reason: "Dynamic code construction via new Function()",
          });
        } else {
          stepSink.push({
            kind: "call",
            line: t.line,
            column: targetTok.column,
            target: fullTarget,
            parts,
            isNew: true,
            expr: formatSliceText(k, closeP),
            resolvedBinding: resolveInScope(scope, parts[0]),
            classContext: scope.classDef ? scope.classDef.name : null,
          });
        }
        if (openP !== -1 && openP + 1 <= closeP - 1) {
          scanCallAndExprTokens(openP + 1, closeP - 1, scope, stepSink, nestedDepth);
        }
        k = closeP + 1;
        continue;
      }

      // JSX / TSX element `<Tag prop={...}>...</Tag>` or `<Tag />` (skip when `<` is generic or comparison)
      if (
        t.value === "<" &&
        tokAt(k + 1)?.type === "ident" &&
        /\.(?:jsx|tsx)$/i.test(fileRel) &&
        (!tokAt(k - 1) ||
          tokAt(k - 1).type !== "ident" ||
          /^(?:return|yield|await|throw|else|case|default)$/.test(tokAt(k - 1).value))
      ) {
        let jk = k + 1;
        const tagParts = [tokens[jk].value];
        while (tokAt(jk + 1)?.value === "." && tokAt(jk + 2)?.type === "ident") {
          tagParts.push(tokens[jk + 2].value);
          jk += 2;
        }
        if (tokAt(jk + 1)?.value === "<") jk = skipBalancedAngles(jk + 1) - 1;
        let scanPtr = jk + 1;
        let selfClosed = false;
        let validTagEnd = false;
        while (scanPtr <= endIdx && scanPtr < n) {
          const jt = tokens[scanPtr];
          if (jt.value === "/" && tokAt(scanPtr + 1)?.value === ">") {
            selfClosed = true;
            validTagEnd = true;
            scanPtr += 2;
            break;
          }
          if (jt.value === ">") {
            validTagEnd = true;
            scanPtr += 1;
            break;
          }
          if (jt.value === "{") {
            const cb = findMatchingClose(scanPtr, "{", "}");
            if (scanPtr + 1 <= cb - 1) {
              scanCallAndExprTokens(scanPtr + 1, cb - 1, scope, stepSink, nestedDepth);
            }
            scanPtr = cb + 1;
            continue;
          }
          scanPtr += 1;
        }
        if (validTagEnd) {
          const isComp = tagParts.length > 1 || /^[A-Z]/.test(tagParts[0]);
          if (isComp) {
            const fullTag = tagParts.join(".");
            stepSink.push({
              kind: "call",
              line: t.line,
              column: tokens[k + 1].column,
              target: fullTag,
              parts: tagParts,
              isJsxComponent: true,
              expr: `<${fullTag} />`,
              resolvedBinding: resolveInScope(scope, tagParts[0]),
              classContext: scope.classDef ? scope.classDef.name : null,
            });
          }
          k = scanPtr;
          continue;
        }
      }

      // Computed bracket call `obj[expr](...)` -> dynamic call
      if (t.value === "]" && tokAt(k + 1)?.value === "(") {
        const closeP = findMatchingClose(k + 1, "(", ")");
        stepSink.push({
          kind: "call",
          line: t.line,
          column: t.column,
          target: "computed[...]()",
          expr: formatSliceText(Math.max(startIdx, k - 4), closeP),
          forceDynamic: true,
          reason: "Computed property dispatch obj[key]() — target depends on runtime value",
        });
        if (k + 2 <= closeP - 1) {
          scanCallAndExprTokens(k + 2, closeP - 1, scope, stepSink, nestedDepth);
        }
        k = closeP + 1;
        continue;
      }

      // Call expression `callee(...)` or generic `callee<T>(...)`
      const afterCalleeGen = t.type === "ident" && tokAt(k + 1)?.value === "<" ? skipBalancedAngles(k + 1) : k + 1;
      if (t.type === "ident" && tokAt(afterCalleeGen)?.value === "(") {
        const prev = tokAt(k - 1);
        const isAfterDot = prev && (prev.value === "." || prev.value === "?.");
        const isControlKeyword = !isAfterDot && (
          t.value === "if" || t.value === "for" || t.value === "while" ||
          t.value === "switch" || t.value === "catch" || t.value === "with" ||
          t.value === "super"
        );
        const closeP = findMatchingClose(afterCalleeGen, "(", ")");
        if (!isControlKeyword) {
          const parts = [t.value];
          let bk = k - 1;
          while (bk >= startIdx + 1 && (tokens[bk].value === "." || tokens[bk].value === "?.") && tokens[bk - 1].type === "ident") {
            parts.unshift(tokens[bk - 1].value);
            bk -= 2;
          }
          const chainedFromCall = bk > startIdx && (tokens[bk]?.value === "." || tokens[bk]?.value === "?.") && tokens[bk - 1]?.value === ")";
          // `new C(...).run()`: the receiver class is known only for a plain constructor name.
          let newInstance = null;
          if (chainedFromCall && parts.length === 1) {
            let open = bk - 1;
            for (let depth = 0; open >= startIdx; open -= 1) {
              if (tokens[open].value === ")") depth += 1;
              else if (tokens[open].value === "(" && (depth -= 1) === 0) break;
            }
            const cls = tokAt(open - 1);
            if (open - 2 >= startIdx && cls?.type === "ident" && tokAt(open - 2)?.value === "new") {
              newInstance = { kind: "class_instance", classParts: [cls.value], rootBinding: resolveInScope(scope, cls.value) };
            }
          }
          const fullTarget = parts.join(".");
          const rootName = parts[0];
          const isDynGlobal = parts.length === 1 && DYNAMIC_CALL_GLOBALS.has(rootName);
          const isDynReflect = fullTarget === "Reflect.apply" || fullTarget === "Reflect.construct";
          const isDynMethod = parts.length >= 2 && (t.value === "call" || t.value === "apply") && rootName !== "Promise";
          const rootBinding = chainedFromCall ? null : resolveInScope(scope, rootName);

          if (isDynGlobal || isDynReflect || isDynMethod || chainedFromCall) {
            stepSink.push({
              kind: "call",
              line: t.line,
              column: t.column,
              target: chainedFromCall ? `(...).${fullTarget}` : fullTarget,
              parts,
              expr: formatSliceText(Math.max(startIdx, bk + 1), closeP),
              forceDynamic: true,
              reason: chainedFromCall
                ? `Chained call on dynamic return value (${fullTarget})`
                : `Dynamic invocation via ${fullTarget}()`,
              calleeLine: t.line,
              calleeColumn: t.column,
              memberToken: chainedFromCall && t.value !== "call" && t.value !== "apply",
              ...(newInstance ? { newInstance } : {}),
            });
          } else {
            stepSink.push({
              kind: "call",
              line: t.line,
              column: t.column,
              target: fullTarget,
              parts,
              expr: formatSliceText(Math.max(startIdx, bk + 1), closeP),
              resolvedBinding: rootBinding,
              classContext: scope.classDef ? scope.classDef.name : null,
            });
          }
        } else if (t.value === "super") {
          stepSink.push({
            kind: "call",
            line: t.line,
            column: t.column,
            target: "super",
            parts: ["super"],
            expr: formatSliceText(k, closeP),
            classContext: scope.classDef ? scope.classDef.name : null,
          });
        }
        if (afterCalleeGen + 1 <= closeP - 1) {
          scanCallAndExprTokens(afterCalleeGen + 1, closeP - 1, scope, stepSink, nestedDepth);
        }
        k = closeP + 1;
        continue;
      }

      k += 1;
    }
  }

  function parseClassDeclaration(startIdx, isExported, scope, stepSink, nestedDepth, isDeclare = false) {
    let k = startIdx + 1; // after 'class'
    let clsName = "<default>";
    let clsCol = tokens[startIdx].column;
    if (tokAt(k)?.type === "ident" && tokAt(k).value !== "extends" && tokAt(k).value !== "implements") {
      clsName = tokens[k].value;
      clsCol = tokens[k].column;
      k += 1;
    }
    if (tokAt(k)?.value === "<") k = skipBalancedAngles(k);
    let superName = null;
    if (tokAt(k)?.value === "extends") {
      k += 1;
      const superParts = [];
      while (k < n && tokens[k].value !== "{" && tokens[k].value !== "implements") {
        if (tokens[k].value === "<") {
          k = skipBalancedAngles(k);
          continue;
        }
        if (tokens[k].type === "ident") superParts.push(tokens[k].value);
        k += 1;
      }
      if (superParts.length > 0) superName = superParts.join(".");
    }
    if (tokAt(k)?.value === "implements") {
      while (k < n && tokens[k].value !== "{") k += 1;
    }
    const openBrace = tokAt(k)?.value === "{" ? k : -1;
    if (openBrace === -1) return { nextIdx: k, clsDef: null };
    const closeBrace = findMatchingClose(openBrace, "{", "}");
    const clsId = `cls:${fileRel}:${clsName}@L${tokens[startIdx].line}`;
    const clsDef = addDef({
      id: clsId,
      file: fileRel,
      kind: "class",
      name: clsName,
      qualname: clsName,
      line: tokens[startIdx].line,
      endLine: tokens[closeBrace].line,
      selectionColumn: clsCol,
      superClass: superName,
      isDeclaration: Boolean(isDeclare || isDts),
      signature: `${isDeclare || isDts ? "declare " : ""}class ${clsName}${superName ? ` extends ${superName}` : ""}`,
      methods: [],
      steps: [],
    });

    if (clsName !== "<default>" && clsDef) {
      scope.bindings.set(clsName, { kind: "local_def", defId: clsDef.id, line: clsDef.line });
      if (isExported) {
        exportsList.push({ exported: clsName, local: clsName, defId: clsDef.id, kind: "class", line: clsDef.line });
      }
    }

    // Parse class body members
    let mIdx = openBrace + 1;
    const methodOverloads = new Map();
    while (mIdx < closeBrace) {
      const mt = tokens[mIdx];
      if (mt.value === ";") {
        mIdx += 1;
        continue;
      }
      // static { ... } block
      if (mt.type === "ident" && mt.value === "static" && tokAt(mIdx + 1)?.value === "{") {
        const sbClose = findMatchingClose(mIdx + 1, "{", "}");
        scanBlockStatements(mIdx + 2, sbClose - 1, scope, stepSink, nestedDepth + 1);
        mIdx = sbClose + 1;
        continue;
      }

      // Skip modifiers: static, async, get, set, public, private, protected, readonly, override, abstract
      let isStatic = false;
      let isAsync = false;
      let prefixKind = "";
      let mk = mIdx;
      while (mk < closeBrace && tokens[mk].type === "ident") {
        const v = tokens[mk].value;
        if (v === "static" && tokAt(mk + 1)?.value !== "(" && tokAt(mk + 1)?.value !== "=") {
          isStatic = true;
          mk += 1;
        } else if (v === "async" && tokAt(mk + 1)?.value !== "(" && tokAt(mk + 1)?.value !== "=") {
          isAsync = true;
          mk += 1;
        } else if ((v === "get" || v === "set") && tokAt(mk + 1)?.value !== "(" && tokAt(mk + 1)?.value !== "=") {
          prefixKind = v;
          mk += 1;
        } else if ((v === "public" || v === "private" || v === "protected" || v === "readonly" || v === "override" || v === "abstract") && tokAt(mk + 1)?.value !== "(" && tokAt(mk + 1)?.value !== "=") {
          mk += 1;
        } else {
          break;
        }
      }
      if (tokAt(mk)?.value === "*") mk += 1;
      const nameTok = tokAt(mk);
      if (!nameTok) {
        mIdx += 1;
        continue;
      }

      let mAfterName = mk + 1;
      if (tokAt(mAfterName)?.value === "<") mAfterName = skipBalancedAngles(mAfterName);

      // Method: `name<T>(...): Ret { ... }` or overload `name(...): Ret;`
      if ((nameTok.type === "ident" || nameTok.type === "string") && tokAt(mAfterName)?.value === "(") {
        const closeP = findMatchingClose(mAfterName, "(", ")");
        let afterP = closeP + 1;
        if (tokAt(afterP)?.value === ":") {
          afterP = skipTypeAnnotationUntil(afterP + 1, new Set(["{", ";", "}"]));
        }
        const mName = nameTok.value;
        const qual = `${clsName}.${mName}`;
        const { params, boundNames } = parseParamNames(mAfterName, closeP);
        if (tokAt(afterP)?.value === "{") {
          const closeB = findMatchingClose(afterP, "{", "}");
          const ovs = methodOverloads.get(mName) || [];
          if (ovs.length > 0) methodOverloads.delete(mName);
          const mId = `method:${fileRel}:${qual}@L${mt.line}`;
          const mDef = clsDef ? addDef({
            id: mId,
            file: fileRel,
            kind: "method",
            name: mName,
            qualname: qual,
            line: mt.line,
            endLine: tokens[closeB].line,
            selectionColumn: nameTok.column,
            isAsync,
            isStatic,
            prefixKind,
            params,
            overloads: ovs.length > 0 ? ovs : undefined,
            overloadCount: ovs.length,
            ownerClass: clsName,
            parentId: clsDef.id,
            signature: `${isStatic ? "static " : ""}${isAsync ? "async " : ""}${qual}(${params.map((p) => p.name).join(", ")})`,
            steps: [],
            returns: [],
          }) : null;
          if (mDef && clsDef) {
            clsDef.methods.push({ id: mDef.id, name: mName, line: mt.line });
            const mScope = makeScope(scope, mDef, clsDef);
            for (const bn of boundNames) mScope.bindings.set(bn, { kind: "param" });
            scanBlockStatements(afterP + 1, closeB - 1, mScope, mDef.steps, nestedDepth + 1);
          }
          mIdx = closeB + 1;
          continue;
        }
        // Method overload signature or .d.ts method signature
        const ovSig = `${isStatic ? "static " : ""}${qual}(${params.map((p) => p.name).join(", ")})`;
        if (isDeclare || isDts) {
          const mDef = clsDef ? addDef({
            id: `method:${fileRel}:${qual}@L${mt.line}`,
            file: fileRel,
            kind: "method",
            name: mName,
            qualname: qual,
            line: mt.line,
            endLine: tokens[Math.min(afterP, closeBrace - 1)].line,
            selectionColumn: nameTok.column,
            isDeclaration: true,
            isStatic,
            params,
            ownerClass: clsName,
            parentId: clsDef.id,
            signature: ovSig,
            steps: [],
            returns: [],
          }) : null;
          if (mDef && clsDef) clsDef.methods.push({ id: mDef.id, name: mName, line: mt.line });
        } else {
          const list = methodOverloads.get(mName) || [];
          list.push({ line: mt.line, signature: ovSig });
          methodOverloads.set(mName, list);
        }
        mIdx = tokAt(afterP)?.value === ";" ? afterP + 1 : afterP;
        continue;
      }

      // Class field with optional TS type annotation: `handler: Type = (x) => { ... }`
      let fieldAfterName = mk + 1;
      if (tokAt(fieldAfterName)?.value === "?" || tokAt(fieldAfterName)?.value === "!") fieldAfterName += 1;
      if (tokAt(fieldAfterName)?.value === ":") {
        fieldAfterName = skipTypeAnnotationUntil(fieldAfterName + 1, new Set(["=", ";", "}"]));
      }
      if (nameTok.type === "ident" && tokAt(fieldAfterName)?.value === "=") {
        const fEnd = findStatementEnd(fieldAfterName + 1, closeBrace - 1);
        const arr = isArrowAt(fieldAfterName + 1);
        if (arr && arr.bodyStartIdx <= fEnd) {
          const bodyEnd = tokens[arr.bodyStartIdx]?.value === "{"
            ? findMatchingClose(arr.bodyStartIdx, "{", "}")
            : fEnd;
          const mName = nameTok.value;
          const qual = `${clsName}.${mName}`;
          const mId = `method:${fileRel}:${qual}@L${mt.line}`;
          const mDef = clsDef ? addDef({
            id: mId,
            file: fileRel,
            kind: "method",
            name: mName,
            qualname: qual,
            line: mt.line,
            endLine: tokens[bodyEnd].line,
            selectionColumn: nameTok.column,
            isAsync: arr.isAsync,
            isStatic,
            params: arr.params,
            ownerClass: clsName,
            parentId: clsDef.id,
            signature: `${isStatic ? "static " : ""}${arr.isAsync ? "async " : ""}${qual}(${arr.params.map((p) => p.name).join(", ")})`,
            steps: [],
            returns: [],
          }) : null;
          if (mDef && clsDef) {
            clsDef.methods.push({ id: mDef.id, name: mName, line: mt.line });
            const mScope = makeScope(scope, mDef, clsDef);
            for (const bn of arr.boundNames) mScope.bindings.set(bn, { kind: "param" });
            const bStart = tokens[arr.bodyStartIdx]?.value === "{" ? arr.bodyStartIdx + 1 : arr.bodyStartIdx;
            const bEnd = tokens[arr.bodyStartIdx]?.value === "{" ? bodyEnd - 1 : bodyEnd;
            if (bStart <= bEnd) scanBlockStatements(bStart, bEnd, mScope, mDef.steps, nestedDepth + 1);
          }
          mIdx = bodyEnd + 1;
          continue;
        }
        // Instance fields run on construction, never when the module loads.
        if (clsDef && !isStatic) scanCallAndExprTokens(fieldAfterName + 1, fEnd, makeScope(scope, clsDef, clsDef), clsDef.steps, nestedDepth + 1);
        else scanCallAndExprTokens(fieldAfterName + 1, fEnd, scope, stepSink, nestedDepth);
        mIdx = fEnd + 1;
        continue;
      }

      mIdx += 1;
    }

    return { nextIdx: closeBrace + 1, clsDef };
  }

  function scanBlockStatements(startIdx, endIdx, scope, stepSink, nestedDepth = 0) {
    let k = startIdx;
    const isTopLevel = nestedDepth === 0;

    while (k <= endIdx && k < n) {
      const t = tokens[k];
      if (t.value === ";") {
        k += 1;
        continue;
      }

      // Skip nested block `{ ... }`
      if (t.value === "{") {
        const closeB = findMatchingClose(k, "{", "}");
        const innerScope = makeScope(scope, scope.ownerDef, scope.classDef);
        scanBlockStatements(k + 1, closeB - 1, innerScope, stepSink, nestedDepth);
        k = closeB + 1;
        continue;
      }

      // ESM / TS `import ...` (excluding dynamic `import(...)` and `import.meta`)
      if (isTopLevel && t.type === "ident" && t.value === "import" && tokAt(k + 1)?.value !== "(" && tokAt(k + 1)?.value !== ".") {
        const stmtEnd = findStatementEnd(k, endIdx);
        // TS `import x = require("./mod")`
        if (tokAt(k + 1)?.type === "ident" && tokAt(k + 2)?.value === "=") {
          const reqSpec = matchStaticRequire(k + 3, stmtEnd);
          if (reqSpec) {
            const impId = recordImportStatement(
              reqSpec.spec,
              reqSpec.specTok,
              "cjs",
              [{ local: tokens[k + 1].value, imported: "*", kind: "namespace", isTypeOnly: false, line: tokens[k + 1].line }],
              t.line,
              t.column,
              false
            );
            scope.bindings.set(tokens[k + 1].value, {
              kind: "ns_import",
              importId: impId,
              rawSpec: reqSpec.spec,
              importedName: "*",
              isTypeOnly: false,
              line: tokens[k + 1].line,
            });
          }
          k = stmtEnd + 1;
          continue;
        }
        let fromIdx = -1;
        for (let j = k + 1; j <= stmtEnd; j += 1) {
          if (tokens[j].type === "ident" && tokens[j].value === "from" && tokAt(j + 1)?.type === "string") {
            fromIdx = j;
            break;
          }
        }
        if (fromIdx !== -1) {
          const specTok = tokens[fromIdx + 1];
          const clauseTypeOnly = tokAt(k + 1)?.value === "type" && fromIdx > k + 2;
          const bindings = parseImportBindingsFromSpec(k + 1, fromIdx - 1, clauseTypeOnly);
          const allTypeOnly = bindings.length > 0 && bindings.every((b) => b.isTypeOnly);
          const impId = recordImportStatement(specTok.value, specTok, "esm", bindings, t.line, t.column, allTypeOnly);
          for (const b of bindings) {
            scope.bindings.set(b.local, {
              kind: b.kind === "namespace" ? "ns_import" : "import",
              importId: impId,
              rawSpec: specTok.value,
              importedName: b.imported,
              isTypeOnly: Boolean(b.isTypeOnly),
              line: b.line,
            });
          }
        } else if (tokAt(k + 1)?.type === "string") {
          const specTok = tokens[k + 1];
          recordImportStatement(specTok.value, specTok, "esm", [], t.line, t.column, false);
        }
        k = stmtEnd + 1;
        continue;
      }

      // TS Type declarations & ambient declarations (`interface`, `type`, `enum`, `declare`, `namespace`)
      if (t.type === "ident" && (t.value === "interface" || t.value === "type" || t.value === "enum" || t.value === "declare" || t.value === "namespace")) {
        const tsNext = parseTsDeclarationStmt(k, false, endIdx, scope, stepSink, nestedDepth);
        if (tsNext !== -1) {
          k = tsNext;
          continue;
        }
      }

      // ESM / TS `export ...`
      if (isTopLevel && t.type === "ident" && t.value === "export") {
        const nxt = tokAt(k + 1);
        if (!nxt) break;

        // `export = expr;`
        if (nxt.value === "=") {
          const stmtEnd = findStatementEnd(k + 2, endIdx);
          if (tokAt(k + 2)?.type === "ident" && k + 2 === stmtEnd) {
            exportsList.push({ exported: "default", local: tokAt(k + 2).value, kind: "ref", line: t.line });
          } else {
            exportsList.push({ exported: "default", local: formatSliceText(k + 2, stmtEnd, 32), kind: "value", line: t.line });
            scanCallAndExprTokens(k + 2, stmtEnd, scope, stepSink, nestedDepth);
          }
          k = stmtEnd + 1;
          continue;
        }

        // `export default ...`
        if (nxt.type === "ident" && nxt.value === "default") {
          const afterDef = tokAt(k + 2);
          if (afterDef && (afterDef.value === "function" || (afterDef.value === "async" && tokAt(k + 3)?.value === "function"))) {
            const nextIdx = parseFunctionDecl(k + 2, true, scope, stepSink, nestedDepth, false, true);
            k = nextIdx;
            continue;
          }
          if (afterDef && afterDef.value === "class") {
            const { nextIdx, clsDef } = parseClassDeclaration(k + 2, false, scope, stepSink, nestedDepth);
            if (clsDef) {
              exportsList.push({ exported: "default", local: clsDef.name, defId: clsDef.id, kind: "class", line: t.line });
            }
            k = nextIdx;
            continue;
          }
          if (afterDef && afterDef.value === "interface") {
            k = parseTsDeclarationStmt(k + 2, true, endIdx, scope, stepSink, nestedDepth);
            continue;
          }
          const stmtEnd = findStatementEnd(k + 2, endIdx);
          const arr = isArrowAt(k + 2);
          if (arr && arr.bodyStartIdx <= stmtEnd) {
            const bodyEnd = tokens[arr.bodyStartIdx]?.value === "{"
              ? findMatchingClose(arr.bodyStartIdx, "{", "}")
              : stmtEnd;
            const fnDef = addDef({
              id: `fn:${fileRel}:default@L${t.line}`,
              file: fileRel,
              kind: "function",
              name: "default",
              qualname: "default",
              line: t.line,
              endLine: tokens[bodyEnd].line,
              selectionColumn: afterDef?.column || t.column,
              isAsync: arr.isAsync,
              params: arr.params,
              signature: `${arr.isAsync ? "async " : ""}default(${arr.params.map((p) => p.name).join(", ")})`,
              steps: [],
              returns: [],
            });
            if (fnDef) {
              exportsList.push({ exported: "default", local: "default", defId: fnDef.id, kind: "function", line: t.line });
              const fnScope = makeScope(scope, fnDef, null);
              for (const bn of arr.boundNames) fnScope.bindings.set(bn, { kind: "param" });
              const bStart = tokens[arr.bodyStartIdx]?.value === "{" ? arr.bodyStartIdx + 1 : arr.bodyStartIdx;
              const bEnd = tokens[arr.bodyStartIdx]?.value === "{" ? bodyEnd - 1 : bodyEnd;
              if (bStart <= bEnd) scanBlockStatements(bStart, bEnd, fnScope, fnDef.steps, nestedDepth + 1);
            }
            k = bodyEnd + 1;
            continue;
          }
          if (afterDef?.type === "ident" && k + 2 === stmtEnd) {
            exportsList.push({ exported: "default", local: afterDef.value, kind: "ref", line: t.line });
          } else {
            exportsList.push({ exported: "default", local: formatSliceText(k + 2, stmtEnd, 32), kind: "value", line: t.line });
            scanCallAndExprTokens(k + 2, stmtEnd, scope, stepSink, nestedDepth);
          }
          k = stmtEnd + 1;
          continue;
        }

        // `export type { ... } [from "..."]`, `export type * from "..."`, `export type Foo = ...`
        const isExportTypePrefix = nxt.type === "ident" && nxt.value === "type";
        const checkIdx = isExportTypePrefix ? k + 2 : k + 1;
        const checkTok = tokAt(checkIdx);

        // `export [type] * [as ns] from "spec"` or `export [type] { a, b as c } [from "spec"]`
        if (checkTok && (checkTok.value === "*" || checkTok.value === "{")) {
          const stmtEnd = findStatementEnd(checkIdx, endIdx);
          let fromIdx = -1;
          for (let j = checkIdx; j <= stmtEnd; j += 1) {
            if (tokens[j].type === "ident" && tokens[j].value === "from" && tokAt(j + 1)?.type === "string") {
              fromIdx = j;
              break;
            }
          }
          const sourceSpec = fromIdx !== -1 ? tokens[fromIdx + 1].value : null;
          let impId = null;
          if (sourceSpec) {
            impId = recordImportStatement(sourceSpec, tokens[fromIdx + 1], "reexport", [], t.line, t.column, isExportTypePrefix);
          }
          if (checkTok.value === "*") {
            const nsAlias = tokAt(checkIdx + 1)?.value === "as" && tokAt(checkIdx + 2)?.type === "ident" ? tokens[checkIdx + 2].value : "*";
            exportsList.push({
              exported: nsAlias,
              local: "*",
              fromSpec: sourceSpec,
              importId: impId,
              kind: "reexport",
              isTypeOnly: isExportTypePrefix,
              line: t.line,
            });
          } else {
            const closeB = findMatchingClose(checkIdx, "{", "}");
            let j = checkIdx + 1;
            while (j < closeB) {
              let itemTypeOnly = isExportTypePrefix;
              if (tokens[j].type === "ident" && tokens[j].value === "type" && tokAt(j + 1)?.type === "ident" && tokAt(j + 1)?.value !== "as") {
                itemTypeOnly = true;
                j += 1;
              }
              if (tokens[j].type === "ident" || tokens[j].type === "string") {
                const locName = tokens[j].value;
                if (tokAt(j + 1)?.value === "as" && (tokAt(j + 2)?.type === "ident" || tokAt(j + 2)?.type === "string")) {
                  exportsList.push({
                    exported: tokens[j + 2].value,
                    local: locName,
                    fromSpec: sourceSpec,
                    importId: impId,
                    kind: sourceSpec ? "reexport" : "ref",
                    isTypeOnly: itemTypeOnly,
                    line: tokens[j].line,
                  });
                  j += 3;
                } else {
                  exportsList.push({
                    exported: locName,
                    local: locName,
                    fromSpec: sourceSpec,
                    importId: impId,
                    kind: sourceSpec ? "reexport" : "ref",
                    isTypeOnly: itemTypeOnly,
                    line: tokens[j].line,
                  });
                  j += 1;
                }
              } else {
                j += 1;
              }
            }
          }
          k = stmtEnd + 1;
          continue;
        }

        // `export [abstract] function / class / const / let / var / interface / type / enum / declare / namespace`
        k = k + 1;
        if (tokAt(k)?.value === "abstract") k += 1;
        const nextTok = tokAt(k);
        if (nextTok && (nextTok.value === "interface" || nextTok.value === "type" || nextTok.value === "enum" || nextTok.value === "declare" || nextTok.value === "namespace")) {
          const tsNext = parseTsDeclarationStmt(k, true, endIdx, scope, stepSink, nestedDepth);
          if (tsNext !== -1) {
            k = tsNext;
            continue;
          }
        }
        if (nextTok && (nextTok.value === "function" || (nextTok.value === "async" && tokAt(k + 1)?.value === "function"))) {
          k = parseFunctionDecl(k, true, scope, stepSink, nestedDepth);
          continue;
        }
        if (nextTok && nextTok.value === "class") {
          const { nextIdx } = parseClassDeclaration(k, true, scope, stepSink, nestedDepth);
          k = nextIdx;
          continue;
        }
        if (nextTok && (nextTok.value === "const" || nextTok.value === "let" || nextTok.value === "var")) {
          k = parseVarDecl(k, true, scope, stepSink, nestedDepth);
          continue;
        }
        continue;
      }

      if (t.type === "ident" && t.value === "abstract" && tokAt(k + 1)?.value === "class") {
        const { nextIdx } = parseClassDeclaration(k + 1, false, scope, stepSink, nestedDepth);
        k = nextIdx;
        continue;
      }

      // Function declaration: `[async] function [*] name(...) { ... }`
      if (t.type === "ident" && (t.value === "function" || (t.value === "async" && tokAt(k + 1)?.value === "function"))) {
        k = parseFunctionDecl(k, false, scope, stepSink, nestedDepth);
        continue;
      }

      // Class declaration: `class Name ... { ... }`
      if (t.type === "ident" && t.value === "class") {
        const { nextIdx } = parseClassDeclaration(k, false, scope, stepSink, nestedDepth);
        k = nextIdx;
        continue;
      }

      // Variable declaration: `const / let / var ...`
      if (t.type === "ident" && (t.value === "const" || t.value === "let" || t.value === "var")) {
        k = parseVarDecl(k, false, scope, stepSink, nestedDepth);
        continue;
      }

      // `if (cond) ... [else ...]`
      if (t.type === "ident" && t.value === "if" && tokAt(k + 1)?.value === "(") {
        const closeP = findMatchingClose(k + 1, "(", ")");
        // Check `if (require.main === module)` or `if (import.meta.main)`
        const condSlice = formatSliceText(k + 2, closeP - 1, 80);
        if (isTopLevel && (/require\s*\.\s*main\s*===?\s*module/.test(condSlice) || /import\s*\.\s*meta\s*\.\s*main/.test(condSlice))) {
          hasRequireMainGuard = true;
          mainGuardLine = t.line;
        }
        scanCallAndExprTokens(k + 2, closeP - 1, scope, stepSink, nestedDepth);

        const arms = [];
        const scanArmBody = (bodyStart, label, armLine) => {
          const armSteps = [];
          if (tokAt(bodyStart)?.value === "{") {
            const closeB = findMatchingClose(bodyStart, "{", "}");
            const innerScope = makeScope(scope, scope.ownerDef, scope.classDef);
            scanBlockStatements(bodyStart + 1, closeB - 1, innerScope, armSteps, nestedDepth);
            arms.push({ label, line: armLine, steps: armSteps });
            return closeB + 1;
          }
          const sEnd = findStatementEnd(bodyStart, endIdx);
          scanBlockStatements(bodyStart, sEnd, scope, armSteps, nestedDepth);
          arms.push({ label, line: armLine, steps: armSteps });
          return sEnd + 1;
        };

        let curAfter = scanArmBody(closeP + 1, `if (${condSlice})`, t.line);
        let hasElse = false;
        while (tokAt(curAfter)?.type === "ident" && tokAt(curAfter).value === "else") {
          hasElse = true;
          const elseTok = tokens[curAfter];
          if (tokAt(curAfter + 1)?.type === "ident" && tokAt(curAfter + 1).value === "if" && tokAt(curAfter + 2)?.value === "(") {
            const c2 = findMatchingClose(curAfter + 2, "(", ")");
            const cond2 = formatSliceText(curAfter + 3, c2 - 1, 64);
            scanCallAndExprTokens(curAfter + 3, c2 - 1, scope, stepSink, nestedDepth);
            curAfter = scanArmBody(c2 + 1, `else if (${cond2})`, elseTok.line);
          } else {
            curAfter = scanArmBody(curAfter + 1, "else", elseTok.line);
            break;
          }
        }
        if (arms.some((a) => a.steps.length > 0)) {
          stepSink.push({
            kind: "branch",
            branchKind: "if",
            line: t.line,
            condition: condSlice,
            hasElse,
            branches: arms,
          });
        }
        k = curAfter;
        continue;
      }

      // `try { ... } catch (...) { ... } [finally { ... }]`
      if (t.type === "ident" && t.value === "try" && tokAt(k + 1)?.value === "{") {
        const tryClose = findMatchingClose(k + 1, "{", "}");
        const arms = [];
        const trySteps = [];
        scanBlockStatements(k + 2, tryClose - 1, makeScope(scope, scope.ownerDef, scope.classDef), trySteps, nestedDepth);
        arms.push({ label: "try", line: t.line, steps: trySteps });

        let curAfter = tryClose + 1;
        if (tokAt(curAfter)?.type === "ident" && tokAt(curAfter).value === "catch") {
          const catchTok = tokens[curAfter];
          let bodyIdx = curAfter + 1;
          const catchScope = makeScope(scope, scope.ownerDef, scope.classDef);
          if (tokAt(bodyIdx)?.value === "(") {
            const cp = findMatchingClose(bodyIdx, "(", ")");
            const { boundNames } = parseParamNames(bodyIdx, cp);
            for (const bn of boundNames) catchScope.bindings.set(bn, { kind: "param" });
            bodyIdx = cp + 1;
          }
          if (tokAt(bodyIdx)?.value === "{") {
            const cb = findMatchingClose(bodyIdx, "{", "}");
            const cSteps = [];
            scanBlockStatements(bodyIdx + 1, cb - 1, catchScope, cSteps, nestedDepth);
            arms.push({ label: "catch", line: catchTok.line, steps: cSteps });
            curAfter = cb + 1;
          }
        }
        if (tokAt(curAfter)?.type === "ident" && tokAt(curAfter).value === "finally" && tokAt(curAfter + 1)?.value === "{") {
          const finTok = tokens[curAfter];
          const fb = findMatchingClose(curAfter + 1, "{", "}");
          const fSteps = [];
          scanBlockStatements(curAfter + 2, fb - 1, makeScope(scope, scope.ownerDef, scope.classDef), fSteps, nestedDepth);
          arms.push({ label: "finally", line: finTok.line, steps: fSteps });
          curAfter = fb + 1;
        }
        if (arms.some((a) => a.steps.length > 0)) {
          stepSink.push({
            kind: "branch",
            branchKind: "try",
            line: t.line,
            condition: "try / catch",
            hasElse: arms.length > 1,
            branches: arms,
          });
        }
        k = curAfter;
        continue;
      }

      // `return <expr>` inside callable
      if (t.type === "ident" && t.value === "return") {
        const stmtEnd = findStatementEnd(k + 1, endIdx);
        const exprText = k + 1 <= stmtEnd ? formatSliceText(k + 1, stmtEnd, 64) : "";
        if (scope.ownerDef && Array.isArray(scope.ownerDef.returns)) {
          scope.ownerDef.returns.push({ line: t.line, expr: exprText || "undefined", inBranch: false });
        }
        if (k + 1 <= stmtEnd) {
          scanCallAndExprTokens(k + 1, stmtEnd, scope, stepSink, nestedDepth);
          stepSink.push({ kind: "return", line: t.line, endLine: tokens[stmtEnd]?.line || t.line, expr: exprText });
        }
        k = stmtEnd + 1;
        continue;
      }

      // `for [await] (...) { ... }` with block-scoped loop variable bindings
      if (
        t.type === "ident" &&
        t.value === "for" &&
        (tokAt(k + 1)?.value === "(" || (tokAt(k + 1)?.value === "await" && tokAt(k + 2)?.value === "("))
      ) {
        const openP = tokAt(k + 1)?.value === "(" ? k + 1 : k + 2;
        const closeP = findMatchingClose(openP, "(", ")");
        const loopScope = makeScope(scope, scope.ownerDef, scope.classDef);
        let hk = openP + 1;
        if (hk < closeP && tokAt(hk)?.type === "ident" && (tokAt(hk).value === "const" || tokAt(hk).value === "let" || tokAt(hk).value === "var")) {
          hk += 1;
          while (hk < closeP) {
            const ht = tokens[hk];
            if (ht.value === "of" || ht.value === "in" || ht.value === ";") {
              scanCallAndExprTokens(hk + 1, closeP - 1, loopScope, stepSink, nestedDepth);
              break;
            }
            if (ht.value === "{") {
              const cObj = findMatchingClose(hk, "{", "}");
              for (const loc of collectDestructureLocals(hk, cObj)) {
                loopScope.bindings.set(loc.local, { kind: "local_var", line: loc.line });
              }
              hk = cObj + 1;
              continue;
            }
            if (ht.value === "[") {
              const cArr = findMatchingClose(hk, "[", "]");
              for (const loc of collectDestructureLocals(hk, cArr)) {
                loopScope.bindings.set(loc.local, { kind: "local_var", line: loc.line });
              }
              hk = cArr + 1;
              continue;
            }
            if (ht.value === "=") {
              const rhsEnd = findInitializerEnd(hk + 1, closeP - 1);
              scanCallAndExprTokens(hk + 1, rhsEnd, loopScope, stepSink, nestedDepth);
              hk = rhsEnd + 1;
              continue;
            }
            if (ht.type === "ident") {
              loopScope.bindings.set(ht.value, { kind: "local_var", line: ht.line });
            }
            hk += 1;
          }
        } else if (openP + 1 <= closeP - 1) {
          scanCallAndExprTokens(openP + 1, closeP - 1, loopScope, stepSink, nestedDepth);
        }
        const bodyStart = closeP + 1;
        if (tokAt(bodyStart)?.value === "{") {
          const closeB = findMatchingClose(bodyStart, "{", "}");
          scanBlockStatements(bodyStart + 1, closeB - 1, loopScope, stepSink, nestedDepth);
          k = closeB + 1;
        } else {
          const sEnd = findStatementEnd(bodyStart, endIdx);
          scanBlockStatements(bodyStart, sEnd, loopScope, stepSink, nestedDepth);
          k = sEnd + 1;
        }
        continue;
      }

      // `while (...) { ... }`
      if (t.type === "ident" && t.value === "while" && tokAt(k + 1)?.value === "(") {
        const closeP = findMatchingClose(k + 1, "(", ")");
        if (k + 2 <= closeP - 1) {
          scanCallAndExprTokens(k + 2, closeP - 1, scope, stepSink, nestedDepth);
        }
        const bodyStart = closeP + 1;
        if (tokAt(bodyStart)?.value === "{") {
          const closeB = findMatchingClose(bodyStart, "{", "}");
          scanBlockStatements(bodyStart + 1, closeB - 1, makeScope(scope, scope.ownerDef, scope.classDef), stepSink, nestedDepth);
          k = closeB + 1;
        } else {
          const sEnd = findStatementEnd(bodyStart, endIdx);
          scanBlockStatements(bodyStart, sEnd, scope, stepSink, nestedDepth);
          k = sEnd + 1;
        }
        continue;
      }

      // Bare block `{ ... }`
      if (t.value === "{") {
        const closeB = findMatchingClose(k, "{", "}");
        scanBlockStatements(k + 1, closeB - 1, makeScope(scope, scope.ownerDef, scope.classDef), stepSink, nestedDepth);
        k = closeB + 1;
        continue;
      }

      // CommonJS `module.exports = ...` or `(module.)exports.foo = ...`
      if (isTopLevel) {
        const cjsNext = tryParseCjsExportStmt(k, endIdx, scope, stepSink, nestedDepth);
        if (cjsNext !== -1) {
          k = cjsNext;
          continue;
        }
      }

      // Bare assignment `name = ...` (shadows an imported/outer binding from here onward)
      if (t.type === "ident" && tokAt(k + 1)?.value === "=") {
        const stmtEnd = findStatementEnd(k, endIdx);
        const beforeCalls = stepSink.length;
        if (k + 2 <= stmtEnd) {
          scanCallAndExprTokens(k + 2, stmtEnd, scope, stepSink, nestedDepth);
        }
        scope.bindings.set(t.value, { kind: "local_var", line: t.line });
        if (isTopLevel && stepSink.length > beforeCalls) {
          hasTopLevelEffects = true;
        }
        k = stmtEnd + 1;
        continue;
      }

      // General statement (expressions, top-level calls)
      const stmtEnd = findStatementEnd(k, endIdx);
      const beforeCalls = stepSink.length;
      scanCallAndExprTokens(k, stmtEnd, scope, stepSink, nestedDepth);
      if (isTopLevel && stepSink.length > beforeCalls) {
        hasTopLevelEffects = true;
      }
      k = stmtEnd + 1;
    }
  }

  function parseTsDeclarationStmt(startIdx, isExported, endIdx, scope, stepSink, nestedDepth) {
    const t0 = tokAt(startIdx);
    if (!t0) return -1;

    if (t0.value === "declare") {
      let dk = startIdx + 1;
      if (tokAt(dk)?.value === "global" && tokAt(dk + 1)?.value === "{") {
        const cb = findMatchingClose(dk + 1, "{", "}");
        return cb + 1;
      }
      if (tokAt(dk)?.value === "abstract") dk += 1;
      const dt = tokAt(dk);
      if (!dt) return startIdx + 1;
      if (dt.value === "function" || (dt.value === "async" && tokAt(dk + 1)?.value === "function")) {
        return parseFunctionDecl(dk, isExported, scope, stepSink, nestedDepth, true);
      }
      if (dt.value === "class") {
        const { nextIdx } = parseClassDeclaration(dk, isExported, scope, stepSink, nestedDepth, true);
        return nextIdx;
      }
      if (dt.value === "const" || dt.value === "let" || dt.value === "var") {
        const sEnd = findStatementEnd(dk, endIdx);
        const nameTok = tokAt(dk + 1);
        if (nameTok?.type === "ident") {
          scope.bindings.set(nameTok.value, { kind: "local_var", line: nameTok.line, isDeclaration: true });
          if (nestedDepth === 0) {
            addDef({
              id: `decl:${fileRel}:${nameTok.value}@L${t0.line}`,
              file: fileRel,
              kind: "declaration",
              name: nameTok.value,
              qualname: nameTok.value,
              line: t0.line,
              endLine: tokens[sEnd].line,
              selectionColumn: nameTok.column,
              isDeclaration: true,
              signature: `declare ${formatSliceText(dk, sEnd, 64)}`,
              steps: [],
            });
            if (isExported) {
              exportsList.push({ exported: nameTok.value, local: nameTok.value, kind: "declaration", line: t0.line });
            }
          }
        }
        return sEnd + 1;
      }
      if (dt.value === "interface" || dt.value === "type" || dt.value === "enum" || dt.value === "namespace" || dt.value === "module") {
        return parseTsDeclarationStmt(dk, isExported, endIdx, scope, stepSink, nestedDepth, true);
      }
      const sEnd = findStatementEnd(startIdx, endIdx);
      return sEnd + 1;
    }

    if (t0.value === "interface" && tokAt(startIdx + 1)?.type === "ident") {
      const nameTok = tokens[startIdx + 1];
      let k = startIdx + 2;
      if (tokAt(k)?.value === "<") k = skipBalancedAngles(k);
      while (k <= endIdx && tokens[k].value !== "{") k += 1;
      const closeB = tokAt(k)?.value === "{" ? findMatchingClose(k, "{", "}") : k;
      const iDef = addDef({
        id: `iface:${fileRel}:${nameTok.value}@L${t0.line}`,
        file: fileRel,
        kind: "interface",
        name: nameTok.value,
        qualname: nameTok.value,
        line: t0.line,
        endLine: tokens[Math.min(closeB, n - 1)].line,
        selectionColumn: nameTok.column,
        isDeclaration: true,
        isTypeDeclaration: true,
        signature: `interface ${nameTok.value}`,
        steps: [],
      });
      if (iDef && isExported && nestedDepth === 0) {
        exportsList.push({ exported: nameTok.value, local: nameTok.value, defId: iDef.id, kind: "interface", isTypeOnly: true, line: t0.line });
      }
      return Math.min(closeB + 1, endIdx + 1);
    }

    if (t0.value === "type" && tokAt(startIdx + 1)?.type === "ident") {
      const nameTok = tokens[startIdx + 1];
      let k = startIdx + 2;
      if (tokAt(k)?.value === "<") k = skipBalancedAngles(k);
      if (tokAt(k)?.value !== "=") return -1;
      const sEnd = findStatementEnd(k + 1, endIdx);
      const tDef = addDef({
        id: `type:${fileRel}:${nameTok.value}@L${t0.line}`,
        file: fileRel,
        kind: "type_alias",
        name: nameTok.value,
        qualname: nameTok.value,
        line: t0.line,
        endLine: tokens[sEnd].line,
        selectionColumn: nameTok.column,
        isDeclaration: true,
        isTypeDeclaration: true,
        signature: `type ${nameTok.value} = ${formatSliceText(k + 1, sEnd, 44)}`,
        steps: [],
      });
      if (tDef && isExported && nestedDepth === 0) {
        exportsList.push({ exported: nameTok.value, local: nameTok.value, defId: tDef.id, kind: "type_alias", isTypeOnly: true, line: t0.line });
      }
      return sEnd + 1;
    }

    if (t0.value === "enum" && tokAt(startIdx + 1)?.type === "ident") {
      const nameTok = tokens[startIdx + 1];
      let k = startIdx + 2;
      while (k <= endIdx && tokens[k].value !== "{") k += 1;
      const closeB = tokAt(k)?.value === "{" ? findMatchingClose(k, "{", "}") : k;
      const eDef = addDef({
        id: `enum:${fileRel}:${nameTok.value}@L${t0.line}`,
        file: fileRel,
        kind: "enum",
        name: nameTok.value,
        qualname: nameTok.value,
        line: t0.line,
        endLine: tokens[Math.min(closeB, n - 1)].line,
        selectionColumn: nameTok.column,
        isDeclaration: isDts,
        isTypeDeclaration: isDts,
        signature: `${isDts ? "declare " : ""}enum ${nameTok.value}`,
        steps: [],
      });
      if (eDef) {
        scope.bindings.set(nameTok.value, { kind: "local_def", defId: eDef.id, line: eDef.line });
        if (isExported && nestedDepth === 0) {
          exportsList.push({ exported: nameTok.value, local: nameTok.value, defId: eDef.id, kind: "enum", isTypeOnly: isDts, line: t0.line });
        }
      }
      return Math.min(closeB + 1, endIdx + 1);
    }

    if ((t0.value === "namespace" || t0.value === "module") && (tokAt(startIdx + 1)?.type === "ident" || tokAt(startIdx + 1)?.type === "string")) {
      const nameTok = tokens[startIdx + 1];
      let k = startIdx + 2;
      while (k <= endIdx && tokens[k].value !== "{" && tokens[k].value !== ";") k += 1;
      if (tokAt(k)?.value === "{") {
        const closeB = findMatchingClose(k, "{", "}");
        addDef({
          id: `decl:${fileRel}:${nameTok.value}@L${t0.line}`,
          file: fileRel,
          kind: "declaration",
          name: nameTok.value,
          qualname: nameTok.value,
          line: t0.line,
          endLine: tokens[closeB].line,
          selectionColumn: nameTok.column,
          isDeclaration: true,
          signature: `namespace ${nameTok.value}`,
          steps: [],
        });
        return closeB + 1;
      }
      return k + 1;
    }

    return -1;
  }

  function parseFunctionDecl(startIdx, isExported, scope, stepSink, nestedDepth, isDeclare = false, isDefaultExport = false) {
    let fk = startIdx;
    let isAsync = false;
    if (tokens[fk].value === "async") {
      isAsync = true;
      fk += 1;
    }
    fk += 1; // skip 'function'
    if (tokAt(fk)?.value === "*") fk += 1;
    let nameTok = tokAt(fk);
    let fnName = isDefaultExport ? "default" : "<anonymous>";
    let pIdx = fk;
    if (nameTok && nameTok.type === "ident") {
      fnName = nameTok.value;
      pIdx = fk + 1;
    }
    if (tokAt(pIdx)?.value === "<") {
      pIdx = skipBalancedAngles(pIdx);
    }
    if (tokAt(pIdx)?.value !== "(") {
      return startIdx + 1;
    }
    const closeP = findMatchingClose(pIdx, "(", ")");
    let afterP = closeP + 1;
    if (tokAt(afterP)?.value === ":") {
      afterP = skipTypeAnnotationUntil(afterP + 1, new Set(["{", ";", "}"]));
    }
    const { params, boundNames } = parseParamNames(pIdx, closeP);
    const qual = scope.ownerDef ? `${scope.ownerDef.qualname}.${fnName}` : fnName;
    const overloadKey = `${scope.ownerDef ? scope.ownerDef.id : "root"}::${fnName}`;

    if (tokAt(afterP)?.value !== "{") {
      const ovSig = `${isDeclare || isDts ? "declare " : ""}${fnName}(${params.map((p) => p.name).join(", ")})`;
      if (isDeclare || isDts) {
        const declDef = nestedDepth < MAX_JS_NESTED_DEPTH ? addDef({
          id: `decl:${fileRel}:${qual}@L${tokens[startIdx].line}`,
          file: fileRel,
          kind: "declaration",
          name: fnName,
          qualname: qual,
          line: tokens[startIdx].line,
          endLine: tokens[Math.min(afterP, n - 1)].line,
          selectionColumn: nameTok?.column || tokens[startIdx].column,
          isAsync,
          isDeclaration: true,
          params,
          parentId: scope.ownerDef ? scope.ownerDef.id : null,
          signature: ovSig,
          steps: [],
          returns: [],
        }) : null;
        if (declDef && fnName !== "<anonymous>") {
          scope.bindings.set(fnName, { kind: "local_def", defId: declDef.id, line: declDef.line, isDeclaration: true });
          if (isExported && !scope.ownerDef) {
            exportsList.push({ exported: isDefaultExport ? "default" : fnName, local: fnName, defId: declDef.id, kind: "declaration", line: declDef.line });
          }
        }
      } else {
        const list = pendingOverloads.get(overloadKey) || [];
        list.push({ line: tokens[startIdx].line, signature: ovSig });
        pendingOverloads.set(overloadKey, list);
      }
      return tokAt(afterP)?.value === ";" ? afterP + 1 : afterP;
    }

    const closeB = findMatchingClose(afterP, "{", "}");
    const overloads = pendingOverloads.get(overloadKey) || [];
    if (overloads.length > 0) pendingOverloads.delete(overloadKey);
    const kind = scope.ownerDef ? "nested_function" : "function";
    const defId = `fn:${fileRel}:${qual}@L${tokens[startIdx].line}`;
    const fnDef = nestedDepth < MAX_JS_NESTED_DEPTH ? addDef({
      id: defId,
      file: fileRel,
      kind,
      name: fnName,
      qualname: qual,
      line: tokens[startIdx].line,
      endLine: tokens[closeB].line,
      selectionColumn: nameTok?.column || tokens[startIdx].column,
      isAsync,
      params,
      overloads: overloads.length > 0 ? overloads : undefined,
      overloadCount: overloads.length,
      parentId: scope.ownerDef ? scope.ownerDef.id : null,
      signature: `${isAsync ? "async " : ""}${qual}(${params.map((p) => p.name).join(", ")})`,
      steps: [],
      returns: [],
    }) : null;

    if (fnDef) {
      if (fnName !== "default" && fnName !== "<anonymous>") {
        scope.bindings.set(fnName, { kind: "local_def", defId: fnDef.id, line: fnDef.line });
      }
      if ((isExported || isDefaultExport) && !scope.ownerDef) {
        exportsList.push({ exported: isDefaultExport ? "default" : fnName, local: fnName, defId: fnDef.id, kind: "function", line: fnDef.line });
      }
      const fnScope = makeScope(scope, fnDef, scope.classDef);
      for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
      scanBlockStatements(afterP + 1, closeB - 1, fnScope, fnDef.steps, nestedDepth + 1);
    } else {
      scanBlockStatements(afterP + 1, closeB - 1, makeScope(scope, scope.ownerDef, scope.classDef), stepSink, nestedDepth + 1);
    }
    return closeB + 1;
  }

  function parseVarDecl(startIdx, isExported, scope, stepSink, nestedDepth) {
    const stmtEnd = findStatementEnd(startIdx, n - 1);
    const isTopLevel = nestedDepth === 0;
    let k = startIdx + 1; // after const/let/var

    while (k <= stmtEnd) {
      const lhsTok = tokAt(k);
      if (!lhsTok) break;

      // Destructuring `const { a, b: c } = require(...)` or `const [x] = ...`
      if (lhsTok.value === "{" || lhsTok.value === "[") {
        const isObj = lhsTok.value === "{";
        const closeLhs = findMatchingClose(k, lhsTok.value, isObj ? "}" : "]");
        if (tokAt(closeLhs + 1)?.value === "=") {
          const rhsStart = closeLhs + 2;
          const rhsEnd = findInitializerEnd(rhsStart, stmtEnd);
          const reqSpec = matchStaticRequire(rhsStart, rhsEnd);
          if (isObj) {
            const pairs = parseObjectDestructureBindings(k, closeLhs);
            const allLocals = collectDestructureLocals(k, closeLhs);
            if (reqSpec) {
              const impId = recordImportStatement(reqSpec.spec, reqSpec.specTok, "cjs", pairs.map((p) => ({ ...p, kind: "named" })), reqSpec.line, reqSpec.col);
              const topLocalNames = new Set(pairs.map((p) => p.local));
              for (const loc of allLocals) {
                if (!topLocalNames.has(loc.local)) {
                  scope.bindings.set(loc.local, { kind: "local_var", line: loc.line });
                }
              }
              for (const p of pairs) {
                scope.bindings.set(p.local, {
                  kind: "import",
                  importId: impId,
                  rawSpec: reqSpec.spec,
                  importedName: p.imported,
                  line: p.line,
                });
              }
            } else {
              for (const loc of allLocals) {
                scope.bindings.set(loc.local, { kind: "local_var", line: loc.line });
                if (isExported && isTopLevel) exportsList.push({ exported: loc.local, local: loc.local, kind: "data", line: loc.line });
              }
              scanCallAndExprTokens(rhsStart, rhsEnd, scope, stepSink, nestedDepth);
            }
          } else {
            for (const nm of parseArrayDestructureNames(k, closeLhs)) {
              scope.bindings.set(nm, { kind: "local_var", line: lhsTok.line });
            }
            scanCallAndExprTokens(rhsStart, rhsEnd, scope, stepSink, nestedDepth);
          }
          k = rhsEnd + 1;
          if (tokAt(k)?.value === ",") k += 1;
          continue;
        }
        k = closeLhs + 1;
        continue;
      }

      if (lhsTok.type === "ident") {
        const varName = lhsTok.value;
        let eqIdx = k + 1;
        if (tokAt(eqIdx)?.value === ":") {
          eqIdx = skipTypeAnnotationUntil(eqIdx + 1, new Set(["=", ",", ";"]));
        }
        if (tokAt(eqIdx)?.value === "=") {
          const rhsStart = eqIdx + 1;
          const rhsEnd = findInitializerEnd(rhsStart, stmtEnd);

          // 1. `const mod = require("./x")`
          const reqSpec = matchStaticRequire(rhsStart, rhsEnd);
          if (reqSpec) {
            const impId = recordImportStatement(
              reqSpec.spec,
              reqSpec.specTok,
              "cjs",
              [{ local: varName, imported: reqSpec.prop || "*", kind: reqSpec.prop ? "named" : "namespace", line: lhsTok.line }],
              reqSpec.line,
              reqSpec.col
            );
            scope.bindings.set(varName, {
              kind: reqSpec.prop ? "import" : "ns_import",
              importId: impId,
              rawSpec: reqSpec.spec,
              importedName: reqSpec.prop || "*",
              line: lhsTok.line,
            });
            k = rhsEnd + 1;
            if (tokAt(k)?.value === ",") k += 1;
            continue;
          }

          // 2. `const fn = [async] (...) => ...`
          const arr = isArrowAt(rhsStart);
          if (arr && arr.bodyStartIdx <= rhsEnd) {
            const bodyEnd = tokens[arr.bodyStartIdx]?.value === "{"
              ? findMatchingClose(arr.bodyStartIdx, "{", "}")
              : rhsEnd;
            const qual = scope.ownerDef ? `${scope.ownerDef.qualname}.${varName}` : varName;
            const kind = scope.ownerDef ? "nested_function" : "function";
            const fnDef = nestedDepth < MAX_JS_NESTED_DEPTH ? addDef({
              id: `fn:${fileRel}:${qual}@L${lhsTok.line}`,
              file: fileRel,
              kind,
              name: varName,
              qualname: qual,
              line: lhsTok.line,
              endLine: tokens[bodyEnd].line,
              selectionColumn: lhsTok.column,
              isAsync: arr.isAsync,
              params: arr.params,
              parentId: scope.ownerDef ? scope.ownerDef.id : null,
              signature: `${arr.isAsync ? "async " : ""}${qual}(${arr.params.map((p) => p.name).join(", ")})`,
              steps: [],
              returns: [],
            }) : null;
            if (fnDef) {
              scope.bindings.set(varName, { kind: "local_def", defId: fnDef.id, line: fnDef.line });
              if (isExported && isTopLevel) {
                exportsList.push({ exported: varName, local: varName, defId: fnDef.id, kind: "function", line: fnDef.line });
              }
              const fnScope = makeScope(scope, fnDef, scope.classDef);
              for (const bn of arr.boundNames) fnScope.bindings.set(bn, { kind: "param" });
              const bStart = tokens[arr.bodyStartIdx]?.value === "{" ? arr.bodyStartIdx + 1 : arr.bodyStartIdx;
              const bEnd = tokens[arr.bodyStartIdx]?.value === "{" ? bodyEnd - 1 : bodyEnd;
              if (bStart <= bEnd) scanBlockStatements(bStart, bEnd, fnScope, fnDef.steps, nestedDepth + 1);
            }
            k = bodyEnd + 1;
            if (tokAt(k)?.value === ",") k += 1;
            continue;
          }

          // 3. `const fn = [async] function(...) { ... }`
          if (tokens[rhsStart]?.value === "function" || (tokens[rhsStart]?.value === "async" && tokAt(rhsStart + 1)?.value === "function")) {
            const isAsync = tokens[rhsStart].value === "async";
            let fk = isAsync ? rhsStart + 2 : rhsStart + 1;
            if (tokAt(fk)?.value === "*") fk += 1;
            if (tokAt(fk)?.type === "ident") fk += 1;
            if (tokAt(fk)?.value === "(") {
              const closeP = findMatchingClose(fk, "(", ")");
              if (tokAt(closeP + 1)?.value === "{") {
                const closeB = findMatchingClose(closeP + 1, "{", "}");
                const { params, boundNames } = parseParamNames(fk, closeP);
                const qual = scope.ownerDef ? `${scope.ownerDef.qualname}.${varName}` : varName;
                const kind = scope.ownerDef ? "nested_function" : "function";
                const fnDef = nestedDepth < MAX_JS_NESTED_DEPTH ? addDef({
                  id: `fn:${fileRel}:${qual}@L${lhsTok.line}`,
                  file: fileRel,
                  kind,
                  name: varName,
                  qualname: qual,
                  line: lhsTok.line,
                  endLine: tokens[closeB].line,
                  selectionColumn: lhsTok.column,
                  isAsync,
                  params,
                  parentId: scope.ownerDef ? scope.ownerDef.id : null,
                  signature: `${isAsync ? "async " : ""}${qual}(${params.map((p) => p.name).join(", ")})`,
                  steps: [],
                  returns: [],
                }) : null;
                if (fnDef) {
                  scope.bindings.set(varName, { kind: "local_def", defId: fnDef.id, line: fnDef.line });
                  if (isExported && isTopLevel) {
                    exportsList.push({ exported: varName, local: varName, defId: fnDef.id, kind: "function", line: fnDef.line });
                  }
                  const fnScope = makeScope(scope, fnDef, scope.classDef);
                  for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
                  scanBlockStatements(closeP + 2, closeB - 1, fnScope, fnDef.steps, nestedDepth + 1);
                }
                k = closeB + 1;
                if (tokAt(k)?.value === ",") k += 1;
                continue;
              }
            }
          }

          // 4. `const x = new ClassName(...)`
          if (tokens[rhsStart]?.value === "new" && tokAt(rhsStart + 1)?.type === "ident") {
            const cParts = [tokens[rhsStart + 1].value];
            let ck = rhsStart + 1;
            while (tokAt(ck + 1)?.value === "." && tokAt(ck + 2)?.type === "ident") {
              cParts.push(tokens[ck + 2].value);
              ck += 2;
            }
            const rootB = resolveInScope(scope, cParts[0]);
            scope.bindings.set(varName, {
              kind: "class_instance",
              classParts: cParts,
              rootBinding: rootB,
              line: lhsTok.line,
            });
            scanCallAndExprTokens(rhsStart, rhsEnd, scope, stepSink, nestedDepth);
            if (isExported && isTopLevel) {
              exportsList.push({ exported: varName, local: varName, kind: "data", line: lhsTok.line });
            }
            k = rhsEnd + 1;
            if (tokAt(k)?.value === ",") k += 1;
            continue;
          }

          // 5. General top-level data/value binding
          scope.bindings.set(varName, { kind: "local_var", line: lhsTok.line });
          const beforeCalls = stepSink.length;
          scanCallAndExprTokens(rhsStart, rhsEnd, scope, stepSink, nestedDepth);
          if (isTopLevel && stepSink.length > beforeCalls) {
            hasTopLevelEffects = true;
          }
          if (isTopLevel) {
            topLevelVars.set(varName, {
              id: `data:${fileRel}:${varName}@L${lhsTok.line}`,
              name: varName,
              line: lhsTok.line,
              endLine: tokens[rhsEnd]?.line || lhsTok.line,
              signature: `${tokens[startIdx].value} ${varName} = ${formatSliceText(rhsStart, rhsEnd, 48)}`,
            });
            if (isExported) {
              exportsList.push({ exported: varName, local: varName, kind: "data", line: lhsTok.line });
            }
          }
          k = rhsEnd + 1;
          if (tokAt(k)?.value === ",") k += 1;
          continue;
        }

        scope.bindings.set(varName, { kind: "local_var", line: lhsTok.line });
        if (tokAt(k + 1)?.value === ",") {
          k += 2;
          continue;
        }
      }
      k += 1;
    }
    return stmtEnd + 1;
  }

  function findInitializerEnd(startIdx, stmtEnd) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let k = startIdx; k <= stmtEnd && k < n; k += 1) {
      if (tokens[k].type !== "punct") continue;
      const v = tokens[k].value;
      if (v === "(") paren += 1;
      else if (v === ")" && paren > 0) paren -= 1;
      else if (v === "[") bracket += 1;
      else if (v === "]" && bracket > 0) bracket -= 1;
      else if (v === "{") brace += 1;
      else if (v === "}" && brace > 0) brace -= 1;
      else if ((v === "," || v === ";") && paren === 0 && bracket === 0 && brace === 0) return k - 1;
    }
    return tokens[stmtEnd]?.value === ";" ? stmtEnd - 1 : stmtEnd;
  }

  function matchStaticRequire(rhsStart, rhsEnd) {
    let effEnd = rhsEnd;
    while (effEnd >= rhsStart && tokens[effEnd]?.value === ";") effEnd -= 1;
    if (
      tokens[rhsStart]?.type === "ident" &&
      tokens[rhsStart].value === "require" &&
      tokAt(rhsStart + 1)?.value === "("
    ) {
      const closeP = findMatchingClose(rhsStart + 1, "(", ")");
      const argTok = tokAt(rhsStart + 2);
      if (closeP === rhsStart + 3 && argTok && (argTok.type === "string" || argTok.type === "template_str")) {
        if (closeP === effEnd) {
          return { spec: argTok.value, specTok: argTok, prop: null, line: tokens[rhsStart].line, col: tokens[rhsStart].column };
        }
        if (closeP + 2 === effEnd && tokens[closeP + 1]?.value === "." && tokens[closeP + 2]?.type === "ident") {
          return { spec: argTok.value, specTok: argTok, prop: tokens[closeP + 2].value, line: tokens[rhsStart].line, col: tokens[rhsStart].column };
        }
      }
    }
    return null;
  }

  function tryParseCjsExportStmt(startIdx, endIdx, scope, stepSink, nestedDepth) {
    const t0 = tokAt(startIdx);
    const t1 = tokAt(startIdx + 1);
    const t2 = tokAt(startIdx + 2);
    if (!t0) return -1;

    // `module.exports = ...` or `module.exports.foo = ...`
    let rhsStart = -1;
    let exportName = null;
    if (t0.value === "module" && t1?.value === "." && t2?.value === "exports") {
      if (tokAt(startIdx + 3)?.value === "=") {
        exportName = "default";
        rhsStart = startIdx + 4;
      } else if (tokAt(startIdx + 3)?.value === "." && tokAt(startIdx + 4)?.type === "ident" && tokAt(startIdx + 5)?.value === "=") {
        exportName = tokens[startIdx + 4].value;
        rhsStart = startIdx + 6;
      } else if (tokAt(startIdx + 3)?.value === "[") {
        hasDynamicExports = true;
        return -1;
      }
    } else if (t0.value === "exports" && t1?.value === "." && t2?.type === "ident" && tokAt(startIdx + 3)?.value === "=") {
      exportName = t2.value;
      rhsStart = startIdx + 4;
    } else if (t0.value === "exports" && t1?.value === "[") {
      hasDynamicExports = true;
      return -1;
    }

    if (rhsStart === -1) return -1;
    const stmtEnd = findStatementEnd(rhsStart, endIdx);

    // `module.exports = { a, b: fn, c() {} }`
    if (exportName === "default" && tokAt(rhsStart)?.value === "{") {
      const closeB = findMatchingClose(rhsStart, "{", "}");
      let j = rhsStart + 1;
      while (j < closeB) {
        const pt = tokens[j];
        if (pt.type === "ident" || pt.type === "string") {
          const propName = pt.value;
          // Method shorthand `foo(...) { ... }`
          if (tokAt(j + 1)?.value === "(") {
            const cp = findMatchingClose(j + 1, "(", ")");
            if (tokAt(cp + 1)?.value === "{") {
              const cb = findMatchingClose(cp + 1, "{", "}");
              const { params, boundNames } = parseParamNames(j + 1, cp);
              const fnDef = addDef({
                id: `fn:${fileRel}:${propName}@L${pt.line}`,
                file: fileRel,
                kind: "function",
                name: propName,
                qualname: propName,
                line: pt.line,
                endLine: tokens[cb].line,
                selectionColumn: pt.column,
                isAsync: false,
                params,
                signature: `${propName}(${params.map((p) => p.name).join(", ")})`,
                steps: [],
                returns: [],
              });
              if (fnDef) {
                exportsList.push({ exported: propName, local: propName, defId: fnDef.id, kind: "function", line: pt.line });
                const fnScope = makeScope(scope, fnDef, null);
                for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
                scanBlockStatements(cp + 2, cb - 1, fnScope, fnDef.steps, nestedDepth + 1);
              }
              j = cb + 1;
              continue;
            }
          }
          // `prop: value`
          if (tokAt(j + 1)?.value === ":") {
            const valStart = j + 2;
            const valEnd = findInitializerEnd(valStart, closeB - 1);
            const arr = isArrowAt(valStart);
            if (arr && arr.bodyStartIdx <= valEnd) {
              const bEnd = tokens[arr.bodyStartIdx]?.value === "{"
                ? findMatchingClose(arr.bodyStartIdx, "{", "}")
                : valEnd;
              const fnDef = addDef({
                id: `fn:${fileRel}:${propName}@L${pt.line}`,
                file: fileRel,
                kind: "function",
                name: propName,
                qualname: propName,
                line: pt.line,
                endLine: tokens[bEnd].line,
                selectionColumn: pt.column,
                isAsync: arr.isAsync,
                params: arr.params,
                signature: `${arr.isAsync ? "async " : ""}${propName}(${arr.params.map((p) => p.name).join(", ")})`,
                steps: [],
                returns: [],
              });
              if (fnDef) {
                exportsList.push({ exported: propName, local: propName, defId: fnDef.id, kind: "function", line: pt.line });
                const fnScope = makeScope(scope, fnDef, null);
                for (const bn of arr.boundNames) fnScope.bindings.set(bn, { kind: "param" });
                const bs = tokens[arr.bodyStartIdx]?.value === "{" ? arr.bodyStartIdx + 1 : arr.bodyStartIdx;
                const be = tokens[arr.bodyStartIdx]?.value === "{" ? bEnd - 1 : bEnd;
                if (bs <= be) scanBlockStatements(bs, be, fnScope, fnDef.steps, nestedDepth + 1);
              }
              j = bEnd + 1;
              continue;
            }
            if (valStart === valEnd && tokens[valStart]?.type === "ident") {
              exportsList.push({ exported: propName, local: tokens[valStart].value, kind: "ref", line: pt.line });
            } else {
              exportsList.push({ exported: propName, local: propName, kind: "data", line: pt.line });
              scanCallAndExprTokens(valStart, valEnd, scope, stepSink, nestedDepth);
            }
            j = valEnd + 1;
            continue;
          }
          // Shorthand `{ foo }`
          if (tokAt(j + 1)?.value === "," || j + 1 === closeB) {
            exportsList.push({ exported: propName, local: propName, kind: "ref", line: pt.line });
          }
        }
        j += 1;
      }
      return closeB + 1;
    }

    // `exports.foo = function(...) { ... }` or `exports.foo = (...) => ...`
    const arr = isArrowAt(rhsStart);
    if (arr && arr.bodyStartIdx <= stmtEnd) {
      const bEnd = tokens[arr.bodyStartIdx]?.value === "{"
        ? findMatchingClose(arr.bodyStartIdx, "{", "}")
        : stmtEnd;
      const fnDef = addDef({
        id: `fn:${fileRel}:${exportName}@L${t0.line}`,
        file: fileRel,
        kind: "function",
        name: exportName,
        qualname: exportName,
        line: t0.line,
        endLine: tokens[bEnd].line,
        selectionColumn: t0.column,
        isAsync: arr.isAsync,
        params: arr.params,
        signature: `${arr.isAsync ? "async " : ""}${exportName}(${arr.params.map((p) => p.name).join(", ")})`,
        steps: [],
        returns: [],
      });
      if (fnDef) {
        exportsList.push({ exported: exportName, local: exportName, defId: fnDef.id, kind: "function", line: t0.line });
        const fnScope = makeScope(scope, fnDef, null);
        for (const bn of arr.boundNames) fnScope.bindings.set(bn, { kind: "param" });
        const bs = tokens[arr.bodyStartIdx]?.value === "{" ? arr.bodyStartIdx + 1 : arr.bodyStartIdx;
        const be = tokens[arr.bodyStartIdx]?.value === "{" ? bEnd - 1 : bEnd;
        if (bs <= be) scanBlockStatements(bs, be, fnScope, fnDef.steps, nestedDepth + 1);
      }
      return bEnd + 1;
    }

    if (tokens[rhsStart]?.value === "function" || (tokens[rhsStart]?.value === "async" && tokAt(rhsStart + 1)?.value === "function")) {
      const isAsync = tokens[rhsStart].value === "async";
      let fk = isAsync ? rhsStart + 2 : rhsStart + 1;
      if (tokAt(fk)?.value === "*") fk += 1;
      if (tokAt(fk)?.type === "ident") fk += 1;
      if (tokAt(fk)?.value === "(") {
        const cp = findMatchingClose(fk, "(", ")");
        if (tokAt(cp + 1)?.value === "{") {
          const cb = findMatchingClose(cp + 1, "{", "}");
          const { params, boundNames } = parseParamNames(fk, cp);
          const fnDef = addDef({
            id: `fn:${fileRel}:${exportName}@L${t0.line}`,
            file: fileRel,
            kind: "function",
            name: exportName,
            qualname: exportName,
            line: t0.line,
            endLine: tokens[cb].line,
            selectionColumn: t0.column,
            isAsync,
            params,
            signature: `${isAsync ? "async " : ""}${exportName}(${params.map((p) => p.name).join(", ")})`,
            steps: [],
            returns: [],
          });
          if (fnDef) {
            exportsList.push({ exported: exportName, local: exportName, defId: fnDef.id, kind: "function", line: t0.line });
            const fnScope = makeScope(scope, fnDef, null);
            for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
            scanBlockStatements(cp + 2, cb - 1, fnScope, fnDef.steps, nestedDepth + 1);
          }
          return cb + 1;
        }
      }
    }

    if (rhsStart === stmtEnd && tokens[rhsStart]?.type === "ident") {
      exportsList.push({ exported: exportName, local: tokens[rhsStart].value, kind: "ref", line: t0.line });
    } else {
      exportsList.push({ exported: exportName, local: exportName, kind: "data", line: t0.line });
      scanCallAndExprTokens(rhsStart, stmtEnd, scope, stepSink, nestedDepth);
    }
    return stmtEnd + 1;
  }

  const rootScope = makeScope(null, null, null);
  scanBlockStatements(0, n - 1, rootScope, topLevelCalls, 0);

  for (const [ovKey, list] of pendingOverloads.entries()) {
    const fnName = ovKey.split("::").pop();
    const first = list[0];
    if (first && fnName) {
      addDef({
        id: `decl:${fileRel}:${fnName}@L${first.line}`,
        file: fileRel,
        kind: "declaration",
        name: fnName,
        qualname: fnName,
        line: first.line,
        endLine: first.line,
        selectionColumn: 1,
        isDeclaration: true,
        overloads: list,
        overloadCount: list.length,
        signature: first.signature,
        steps: [],
      });
    }
  }

  // Resolve local ref exports to actual defIds in this file
  for (const exp of exportsList) {
    if (!exp.defId && exp.local && rootScope.bindings.has(exp.local)) {
      const b = rootScope.bindings.get(exp.local);
      if (b.kind === "local_def" && b.defId) {
        exp.defId = b.defId;
      } else if ((b.kind === "import" || b.kind === "ns_import") && !exp.fromSpec) {
        // Re-export via local import: `import { x } from "./a"; export { x };`
        exp.fromSpec = b.rawSpec;
        exp.importedName = b.importedName;
        exp.importId = b.importId;
        exp.kind = "reexport";
        if (b.isTypeOnly) exp.isTypeOnly = true;
      }
    }
  }

  // Fallback extraction of static navigation assignments/calls/JSX href and express.static mounts
  const fallbackWebNavRefs = [];
  const fallbackServedMounts = [];
  const fileDirFallback = path.posix.dirname(String(fileRel || "").replace(/\\/g, "/")) === "."
    ? ""
    : path.posix.dirname(String(fileRel || "").replace(/\\/g, "/"));
  const fallbackIsJsx = /\.[jt]sx$/i.test(String(fileRel || ""));
  const scopeStack = [new Set()];
  const isShadowedFallback = (nm) => {
    for (let si = scopeStack.length - 1; si >= 0; si -= 1) {
      if (scopeStack[si].has(nm)) return true;
    }
    return false;
  };
  const extractFallbackStaticDir = (argStart, argEnd) => {
    if (argStart > argEnd) return null;
    if (argStart === argEnd && tokens[argStart]?.type === "string") {
      const dirLit = tokens[argStart].value.replace(/\\/g, "/").trim();
      if (!dirLit || dirLit.startsWith("/") || /^[a-zA-Z]:/.test(dirLit)) return null;
      const normDir = fileDirFallback ? path.posix.normalize(path.posix.join(fileDirFallback, dirLit)) : path.posix.normalize(dirLit);
      if (normDir === ".." || normDir.startsWith("../")) return null;
      return normDir === "." ? "" : normDir.replace(/\/+$/, "");
    }
    // path.join(__dirname, "seg1", ...) or path.resolve(__dirname, ...)
    const isJoinCall =
      tokAt(argStart)?.type === "ident" &&
      tokAt(argStart + 1)?.value === "." &&
      (tokAt(argStart + 2)?.value === "join" || tokAt(argStart + 2)?.value === "resolve") &&
      tokAt(argStart + 3)?.value === "(";
    const isBareJoin =
      (tokAt(argStart)?.value === "join" || tokAt(argStart)?.value === "resolve") &&
      tokAt(argStart + 1)?.value === "(";
    if (isJoinCall || isBareJoin) {
      const pOpen = isJoinCall ? argStart + 3 : argStart + 1;
      const pClose = findMatchingClose(pOpen, "(", ")");
      if (pClose === argEnd && tokAt(pOpen + 1)?.value === "__dirname" && !isShadowedFallback("__dirname")) {
        const segs = fileDirFallback ? [fileDirFallback] : [];
        let pk = pOpen + 2;
        let ok = true;
        while (pk < pClose) {
          if (tokens[pk].value === ",") {
            pk += 1;
            continue;
          }
          if (tokens[pk].type === "string") {
            const sv = tokens[pk].value.replace(/\\/g, "/");
            if (sv.startsWith("/") || /^[a-zA-Z]:/.test(sv) || sv.includes("\0")) {
              ok = false;
              break;
            }
            segs.push(sv);
            pk += 1;
          } else {
            ok = false;
            break;
          }
        }
        if (ok) {
          const normDir = path.posix.normalize(segs.join("/") || ".");
          if (normDir !== ".." && !normDir.startsWith("../")) {
            return normDir === "." ? "" : normDir.replace(/\/+$/, "");
          }
        }
      }
    }
    return null;
  };
  const fallbackHandledStaticIdx = new Set();
  for (let i = 0; i < n; i += 1) {
    const t = tokens[i];
    if (t.value === "{") {
      scopeStack.push(new Set());
      continue;
    }
    if (t.value === "}") {
      if (scopeStack.length > 1) scopeStack.pop();
      continue;
    }
    if (t.type !== "ident") continue;
    if ((t.value === "const" || t.value === "let" || t.value === "var") && tokAt(i + 1)?.type === "ident") {
      scopeStack[scopeStack.length - 1].add(tokAt(i + 1).value);
      continue;
    }
    // JSX <a href="..."> or <area href="...">
    if (fallbackIsJsx && (t.value === "a" || t.value === "area") && tokAt(i - 1)?.value === "<") {
      let jp = i + 1;
      while (jp < n && tokens[jp].value !== ">" && !(tokens[jp].value === "/" && tokAt(jp + 1)?.value === ">")) {
        if (tokens[jp].type === "ident" && tokens[jp].value === "href" && tokAt(jp + 1)?.value === "=") {
          let hrefStr = null;
          if (tokAt(jp + 2)?.type === "string") {
            hrefStr = tokAt(jp + 2).value;
          } else if (tokAt(jp + 2)?.value === "{" && tokAt(jp + 3)?.type === "string" && tokAt(jp + 4)?.value === "}") {
            hrefStr = tokAt(jp + 3).value;
          }
          if (hrefStr && hrefStr.trim() && fallbackWebNavRefs.length < 200) {
            fallbackWebNavRefs.push({
              kind: "jsx_href",
              rawTarget: hrefStr.trim(),
              line: tokens[jp].line,
              column: tokens[jp].column,
              ownerDefId: null,
              ownerQualname: "__module__",
              expr: `<${t.value} href="${hrefStr.trim()}">`,
            });
          }
        }
        jp += 1;
      }
      continue;
    }
    // navigation assignments / calls (skip chained property identifier like `window.location`)
    if (
      tokAt(i - 1)?.value !== "." &&
      (t.value === "window" || t.value === "document" || t.value === "location" || t.value === "history" || t.value === "globalThis") &&
      !isShadowedFallback(t.value)
    ) {
      let ptr = i + 1;
      const chain = [t.value];
      while (tokAt(ptr)?.value === "." && tokAt(ptr + 1)?.type === "ident") {
        chain.push(tokAt(ptr + 1).value);
        ptr += 2;
      }
      const joined = chain.join(".");
      if (
        (joined === "location" || joined === "location.href" || joined === "window.location" || joined === "window.location.href" || joined === "document.location" || joined === "document.location.href") &&
        tokAt(ptr)?.value === "=" &&
        tokAt(ptr + 1)?.type === "string" &&
        tokAt(ptr + 2)?.value !== "+" // ignore concatenation like x = "/a" + y
      ) {
        const val = tokAt(ptr + 1).value;
        if (val && val.trim() && fallbackWebNavRefs.length < 200) {
          fallbackWebNavRefs.push({ kind: "location_assign", rawTarget: val.trim(), line: t.line, column: t.column, ownerDefId: null, ownerQualname: "__module__", expr: `${joined} = "${val}"` });
        }
      } else if (tokAt(ptr)?.value === "(") {
        const pClose = findMatchingClose(ptr, "(", ")");
        if (
          joined === "location.assign" ||
          joined === "location.replace" ||
          joined === "window.location.assign" ||
          joined === "window.location.replace" ||
          joined === "document.location.assign" ||
          joined === "document.location.replace" ||
          joined === "window.open" ||
          joined === "globalThis.open"
        ) {
          if (tokAt(ptr + 1)?.type === "string" && (tokAt(ptr + 2)?.value === ")" || tokAt(ptr + 2)?.value === ",")) {
            const val = tokAt(ptr + 1).value;
            if (val && val.trim() && fallbackWebNavRefs.length < 200) {
              fallbackWebNavRefs.push({ kind: joined.endsWith("open") ? "window_open" : "location_assign", rawTarget: val.trim(), line: t.line, column: t.column, ownerDefId: null, ownerQualname: "__module__", expr: `${joined}("${val}")` });
            }
          }
        } else if (
          joined === "history.pushState" ||
          joined === "history.replaceState" ||
          joined === "window.history.pushState" ||
          joined === "window.history.replaceState"
        ) {
          // 3rd argument (2 top-level commas inside parens)
          let commaCount = 0;
          let depth = 0;
          for (let pk = ptr + 1; pk < pClose; pk += 1) {
            const pv = tokens[pk].value;
            if (pv === "(" || pv === "{" || pv === "[") depth += 1;
            else if (pv === ")" || pv === "}" || pv === "]") depth -= 1;
            else if (pv === "," && depth === 0) {
              commaCount += 1;
              if (commaCount === 2 && tokAt(pk + 1)?.type === "string" && tokAt(pk + 2)?.value === ")" && fallbackWebNavRefs.length < 200) {
                const val = tokAt(pk + 1).value;
                if (val && val.trim()) {
                  fallbackWebNavRefs.push({ kind: "history_state", rawTarget: val.trim(), line: t.line, column: t.column, ownerDefId: null, ownerQualname: "__module__", expr: `${joined}(..., "${val}")` });
                }
                break;
              }
            }
          }
        }
      }
      continue;
    }
    // app.use([prefix,] express.static(...))
    if (t.value === "use" && tokAt(i - 1)?.value === "." && tokAt(i + 1)?.value === "(") {
      const appObjName = tokAt(i - 2)?.type === "ident" ? tokens[i - 2].value : "";
      const hasPfx = tokAt(i + 2)?.type === "string" && tokAt(i + 3)?.value === ",";
      const pfx = hasPfx ? tokAt(i + 2).value : "/";
      const useClose = findMatchingClose(i + 1, "(", ")");
      if (pfx && pfx.startsWith("/")) {
        for (let sk = hasPfx ? i + 4 : i + 2; sk < useClose; sk += 1) {
          if (tokens[sk].value === "express" && tokAt(sk + 1)?.value === "." && tokAt(sk + 2)?.value === "static" && tokAt(sk + 3)?.value === "(") {
            const stClose = findMatchingClose(sk + 3, "(", ")");
            const fsDir = extractFallbackStaticDir(sk + 4, stClose - 1);
            if (fsDir !== null && fallbackServedMounts.length < 64) {
              fallbackHandledStaticIdx.add(sk);
              fallbackServedMounts.push({ fsDir, urlPrefix: pfx, line: t.line, column: t.column, source: "express.static", ...(appObjName ? { appVar: appObjName } : {}) });
            }
          }
        }
      }
      continue;
    }
    // standalone express.static(...)
    if (t.value === "express" && !fallbackHandledStaticIdx.has(i) && tokAt(i + 1)?.value === "." && tokAt(i + 2)?.value === "static" && tokAt(i + 3)?.value === "(") {
      const stClose = findMatchingClose(i + 3, "(", ")");
      const fsDir = extractFallbackStaticDir(i + 4, stClose - 1);
      if (fsDir !== null && fallbackServedMounts.length < 64) {
        fallbackServedMounts.push({ fsDir, urlPrefix: "/", line: t.line, column: t.column, source: "express.static" });
      }
    }
  }

  // Fallback Phase 3 integration refs extraction (routes, listens, HTTP/SSE clients, subprocesses, native addons/FFI)
  const fbInt = { routes: [], routerMounts: [], serverListens: [], httpRequests: [], subprocesses: [], nativeLoads: [] };
  const fbRouterPrefixes = new Map();
  const fbRouterAmbiguous = new Set();
  const fbCreateServerTargets = new Map();
  const fbHttpMethods = new Set(["get", "post", "put", "delete", "patch", "head", "options"]);
  const fbImportedMods = new Map();
  const fbImportedDetails = new Map();
  for (const imp of imports) {
    for (const b of imp.bindings || []) {
      fbImportedMods.set(b.local, imp.rawSpec);
      fbImportedDetails.set(b.local, { rawSpec: imp.rawSpec, importSymbol: b.imported || "default", importLine: b.line || imp.line });
    }
  }
  const fbScopeStack = [new Set()];
  const isFbShadowed = (nm) => {
    for (let si = fbScopeStack.length - 1; si >= 0; si -= 1) {
      if (fbScopeStack[si].has(nm)) return true;
    }
    return false;
  };
  const handleFbChildProcessCall = (mName, modSpec, line, col, pOpen, pClose) => {
    if ((modSpec !== "child_process" && modSpec !== "node:child_process") || fbInt.subprocesses.length >= 64) return;
    if (mName === "fork") {
      const targetPath = tokAt(pOpen + 1)?.type === "string" && pOpen + 2 === pClose
        ? null : extractFallbackStaticDir(pOpen + 1, pClose - 1);
      if (targetPath) {
        fbInt.subprocesses.push({ runtime: "node", relTarget: targetPath, pathMode: "file_rel", line, col, ownerId: `entry:${fileRel}:__module__`, ownerName: "__module__" });
      }
      return;
    }
    let cmdEnd = pOpen + 1;
    while (cmdEnd < pClose && tokens[cmdEnd].value !== ",") cmdEnd += 1;
    const cmdSlice = tokens.slice(pOpen + 1, cmdEnd).map((x) => x.value).join("");
    let rt = null;
    if (cmdSlice === "process.execPath" || cmdSlice === "node" || cmdSlice === "nodejs") rt = "node";
    else if (cmdSlice === "python" || cmdSlice === "python3" || cmdSlice === "py") rt = "python";
    if (rt && tokAt(cmdEnd)?.value === "," && tokAt(cmdEnd + 1)?.value === "[") {
      const arrClose = findMatchingClose(cmdEnd + 1, "[", "]");
      let elemEnd = cmdEnd + 2;
      let d = 0;
      while (elemEnd < arrClose) {
        if (tokens[elemEnd].value === "(") d += 1;
        else if (tokens[elemEnd].value === ")" && d > 0) d -= 1;
        else if (tokens[elemEnd].value === "," && d === 0) break;
        elemEnd += 1;
      }
      const targetPath = tokAt(cmdEnd + 2)?.type === "string" && cmdEnd + 3 === elemEnd
        ? null : extractFallbackStaticDir(cmdEnd + 2, elemEnd - 1);
      if (targetPath) {
        let shellTrue = false;
        for (let sk = arrClose + 1; sk < pClose; sk += 1) {
          if (tokens[sk].value === "shell" && tokAt(sk + 1)?.value === ":" && tokAt(sk + 2)?.value === "true") shellTrue = true;
        }
        if (!shellTrue) {
          fbInt.subprocesses.push({ runtime: rt, relTarget: targetPath, pathMode: "file_rel", line, col, ownerId: `entry:${fileRel}:__module__`, ownerName: "__module__" });
        }
      }
    }
  };

  for (let i = 0; i < n; i += 1) {
    const t = tokens[i];
    if (t.value === "{") {
      fbScopeStack.push(new Set());
      continue;
    }
    if (t.value === "}") {
      if (fbScopeStack.length > 1) fbScopeStack.pop();
      continue;
    }
    if (t.type !== "ident") continue;
      if ((t.value === "const" || t.value === "let" || t.value === "var") && tokAt(i + 1)?.type === "ident" && tokAt(i + 2)?.value === "=") {
      fbScopeStack[fbScopeStack.length - 1].add(tokAt(i + 1).value);
      // Track `const server = http.createServer(app)`
      let csIdx = i + 3;
      if (tokAt(csIdx)?.value === "createServer" && tokAt(csIdx + 1)?.value === "(" && tokAt(csIdx + 2)?.type === "ident") {
        fbCreateServerTargets.set(tokAt(i + 1).value, tokAt(csIdx + 2).value);
      } else if (tokAt(csIdx)?.type === "ident" && tokAt(csIdx + 1)?.value === "." && tokAt(csIdx + 2)?.value === "createServer" && tokAt(csIdx + 3)?.value === "(" && tokAt(csIdx + 4)?.type === "ident") {
        fbCreateServerTargets.set(tokAt(i + 1).value, tokAt(csIdx + 4).value);
      }
      continue;
    }
    // require(".../foo.node")
    if (t.value === "require" && tokAt(i + 1)?.value === "(" && tokAt(i + 2)?.type === "string" && tokAt(i + 3)?.value === ")") {
      const spec = tokAt(i + 2).value.replace(/\\/g, "/");
      if (/^\.{1,2}\//.test(spec) && spec.endsWith(".node") && fbInt.nativeLoads.length < 64) {
        const joined = spec.startsWith("./") || spec.startsWith("../")
          ? path.posix.normalize(fileDirFallback ? path.posix.join(fileDirFallback, spec) : spec)
          : spec;
        if (!joined.startsWith("..")) {
          fbInt.nativeLoads.push({ kind: "napi", rawTarget: joined, libName: path.posix.basename(joined), symbols: [], line: t.line, col: t.column, ownerId: `entry:${fileRel}:__module__`, ownerName: "__module__" });
        }
      }
      continue;
    }
    // bindings("addon")
    if (t.value === "bindings" && tokAt(i + 1)?.value === "(" && tokAt(i + 2)?.type === "string" && tokAt(i + 3)?.value === ")" && fbInt.nativeLoads.length < 64) {
      const nm = tokAt(i + 2).value.trim();
      if (nm) fbInt.nativeLoads.push({ kind: "napi", rawTarget: nm, libName: nm, symbols: [], line: t.line, col: t.column, ownerId: `entry:${fileRel}:__module__`, ownerName: "__module__" });
      continue;
    }
    // ffi.Library("lib", { sym: ... }) or koffi.load("lib")
    if (
      ((t.value === "ffi" && tokAt(i + 1)?.value === "." && tokAt(i + 2)?.value === "Library") ||
        (t.value === "koffi" && tokAt(i + 1)?.value === "." && tokAt(i + 2)?.value === "load")) &&
      tokAt(i + 3)?.value === "(" &&
      tokAt(i + 4)?.type === "string" &&
      fbInt.nativeLoads.length < 64
    ) {
      const rawT = tokAt(i + 4).value.trim();
      const syms = [];
      if (t.value === "ffi" && tokAt(i + 5)?.value === "," && tokAt(i + 6)?.value === "{") {
        const objClose = findMatchingClose(i + 6, "{", "}");
        for (let ok = i + 7; ok < objClose; ok += 1) {
          if (tokens[ok].type === "ident" && tokAt(ok + 1)?.value === ":") syms.push(tokens[ok].value);
        }
      }
      if (rawT) fbInt.nativeLoads.push({ kind: "ffi", rawTarget: rawT, libName: path.posix.basename(rawT.replace(/\\/g, "/")), symbols: syms, line: t.line, col: t.column, ownerId: `entry:${fileRel}:__module__`, ownerName: "__module__" });
      continue;
    }
    // new EventSource("url")
    if (t.value === "new" && tokAt(i + 1)?.value === "EventSource" && !isFbShadowed("EventSource") && tokAt(i + 2)?.value === "(" && tokAt(i + 3)?.type === "string" && fbInt.httpRequests.length < 128) {
      const urlVal = tokAt(i + 3).value.trim();
      if (urlVal && tokAt(i + 4)?.value === ")") {
        fbInt.httpRequests.push({ kind: "sse", method: "GET", rawUrl: urlVal, line: t.line, col: t.column, ownerId: `entry:${fileRel}:__module__`, ownerName: "__module__", sse: true, framework: "EventSource" });
      }
      continue;
    }
    // fetch("url", opts?)
    if (t.value === "fetch" && tokAt(i - 1)?.value !== "." && !isFbShadowed("fetch") && tokAt(i + 1)?.value === "(" && tokAt(i + 2)?.type === "string" && fbInt.httpRequests.length < 128) {
      const pClose = findMatchingClose(i + 1, "(", ")");
      const urlVal = tokAt(i + 2).value.trim();
      if (urlVal && (tokAt(i + 3)?.value === ")" || tokAt(i + 3)?.value === ",")) {
        let method = "GET";
        let methodValid = true;
        let isSse = false;
        for (let fk = i + 4; fk < pClose; fk += 1) {
          if (tokens[fk].type === "ident" && tokens[fk].value === "method" && tokAt(fk + 1)?.value === ":") {
            if (tokAt(fk + 2)?.type === "string" && fbHttpMethods.has(tokAt(fk + 2).value.toLowerCase())) {
              method = tokAt(fk + 2).value.toUpperCase();
            } else {
              methodValid = false;
            }
          } else if (tokens[fk].type === "string" && tokens[fk].value === "text/event-stream") {
            isSse = true;
          }
        }
        if (methodValid) {
          fbInt.httpRequests.push({ kind: isSse ? "sse" : "http", method, rawUrl: urlVal, line: t.line, col: t.column, ownerId: `entry:${fileRel}:__module__`, ownerName: "__module__", sse: isSse, framework: "fetch" });
        }
      }
      continue;
    }
    // Bare spawn/fork/execFile imported from child_process
    if ((t.value === "fork" || t.value === "spawn" || t.value === "execFile") && tokAt(i - 1)?.value !== "." && tokAt(i + 1)?.value === "(" && !isFbShadowed(t.value)) {
      const pOpen = i + 1;
      const pClose = findMatchingClose(pOpen, "(", ")");
      handleFbChildProcessCall(t.value, fbImportedMods.get(t.value), t.line, t.column, pOpen, pClose);
      continue;
    }
    // Member calls: app.use/get/post/listen, axios.get, fork/spawn/execFile
    if (tokAt(i + 1)?.value === "." && tokAt(i + 2)?.type === "ident" && tokAt(i + 3)?.value === "(") {
      const mName = tokAt(i + 2).value;
      const pOpen = i + 3;
      const pClose = findMatchingClose(pOpen, "(", ")");
      if (mName === "use") {
        const hasPfx = tokAt(pOpen + 1)?.type === "string" && tokAt(pOpen + 1).value.startsWith("/") && tokAt(pOpen + 2)?.value === ",";
        const pfxVal = hasPfx ? tokAt(pOpen + 1).value : "";
        const scanStart = hasPfx ? pOpen + 3 : pOpen + 1;
        for (let uk = scanStart; uk < pClose; uk += 1) {
          if (tokens[uk].type === "ident" && (tokens[uk + 1]?.value === "," || tokens[uk + 1]?.value === ")")) {
            const rv = tokens[uk].value;
            const det = fbImportedDetails.get(rv);
            if (fbInt.routerMounts.length < 64) {
              fbInt.routerMounts.push({
                appVar: t.value,
                routerVar: rv,
                prefix: pfxVal,
                line: t.line,
                ...(det ? det : {}),
              });
            }
            if (fbRouterPrefixes.has(rv) && fbRouterPrefixes.get(rv) !== pfxVal) fbRouterAmbiguous.add(rv);
            else if (!fbRouterAmbiguous.has(rv)) fbRouterPrefixes.set(rv, pfxVal);
          }
        }
      } else if (mName === "listen" && fbInt.serverListens.length < 16) {
        let portNum = null;
        if (tokAt(pOpen + 1)?.type === "number") portNum = Number(tokAt(pOpen + 1).value);
        else {
          for (let lk = pOpen + 1; lk < pClose; lk += 1) {
            if (tokens[lk].value === "port" && tokAt(lk + 1)?.value === ":" && tokAt(lk + 2)?.type === "number") {
              portNum = Number(tokAt(lk + 2).value);
              break;
            }
          }
        }
        if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
          let listenApp = fbCreateServerTargets.get(t.value) || t.value;
          // Direct chained `http.createServer(app).listen(port)`
          if (t.value === "createServer" && tokAt(i - 1)?.value === ")" && tokAt(i - 2)?.type === "ident" && tokAt(i - 3)?.value === "(") {
            listenApp = tokens[i - 2].value;
          }
          fbInt.serverListens.push({ port: portNum, host: "localhost", line: t.line, appVar: listenApp, framework: "node.listen" });
        }
      } else if (fbHttpMethods.has(mName.toLowerCase()) && tokAt(pOpen + 1)?.type === "string") {
        const arg0 = tokAt(pOpen + 1).value.trim();
        const isAxios = t.value === "axios" || fbImportedMods.get(t.value) === "axios";
        if (isAxios && (tokAt(pOpen + 2)?.value === ")" || tokAt(pOpen + 2)?.value === ",") && fbInt.httpRequests.length < 128) {
          fbInt.httpRequests.push({ kind: "http", method: mName.toUpperCase(), rawUrl: arg0, line: t.line, col: t.column, ownerId: `entry:${fileRel}:__module__`, ownerName: "__module__", sse: false, framework: "axios" });
        } else if (!isAxios && arg0.startsWith("/") && tokAt(pOpen + 2)?.value === "," && fbInt.routes.length < 128) {
          const pfx = fbRouterAmbiguous.has(t.value) ? "" : (fbRouterPrefixes.get(t.value) || "").replace(/\/+$/, "");
          const fullRoute = !pfx || pfx === "/" ? arg0 : arg0 === "/" ? pfx : `${pfx}${arg0}`;
          let isSse = false;
          for (let rk = pOpen + 3; rk < pClose; rk += 1) {
            if (tokens[rk].type === "string" && tokens[rk].value.toLowerCase().includes("text/event-stream")) {
              isSse = true;
              break;
            }
          }
          fbInt.routes.push({ method: mName.toUpperCase(), path: fullRoute, line: t.line, col: t.column, ownerId: `entry:${fileRel}:__module__`, ownerName: "__module__", sse: isSse, appVar: t.value, framework: "express/fastify" });
        }
      } else if ((mName === "fork" || mName === "spawn" || mName === "execFile") && fbInt.subprocesses.length < 64) {
        handleFbChildProcessCall(mName, fbImportedMods.get(t.value), t.line, t.column, pOpen, pClose);
      }
    }
  }

  // Fallback DOM selector helpers, DOM events, and HTTP wrapper classes/calls (parallel to tsAstHelper)
  const fbDomSelectorHelpers = new Map();
  const fbDomEvents = [];
  const fbHttpWrapperClasses = new Map();
  const fbWrapperHttpCalls = [];

  const skipTypeArgs = (idx) => {
    if (tokAt(idx)?.value !== "<") return idx;
    let d = 1;
    let k = idx + 1;
    while (k < n && d > 0 && k < idx + 48) {
      if (tokens[k].value === "<") d += 1;
      else if (tokens[k].value === ">") d -= 1;
      k += 1;
    }
    return d === 0 ? k : idx;
  };
  const extractFbUrlPat = (openParenIdx) => {
    const first = tokAt(openParenIdx + 1);
    if (!first) return null;
    if (first.type === "string" || first.type === "template_str") {
      if (tokAt(openParenIdx + 2)?.value === ")" || tokAt(openParenIdx + 2)?.value === ",") return first.value;
      return null;
    }
    if (first.type === "template_head") {
      let out = first.value;
      if (!out.startsWith("/") && !/^https?:\/\/[^/\s]+/i.test(out)) return null;
      let k = openParenIdx + 2;
      while (k < n) {
        const tk = tokens[k];
        if (tk.type === "template_mid" || tk.type === "template_tail") {
          const segLit = tk.value;
          const prevSlash = out.endsWith("/");
          const nextOk = segLit === "" || segLit.startsWith("/") || segLit.startsWith("?");
          if (!prevSlash || !nextOk) return null;
          out += `{param}${segLit}`;
          if (tk.type === "template_tail") {
            return tokAt(k + 1)?.value === ")" || tokAt(k + 1)?.value === "," ? out : null;
          }
          k += 1;
          continue;
        }
        if (tk.value === ";") return null;
        k += 1;
      }
    }
    return null;
  };

  // Detect exported DOM selector helpers & class HTTP wrappers from token stream
  for (let i = 0; i < n; i += 1) {
    const t = tokens[i];
    if (t.type !== "ident") continue;
    if (t.value === "function" && tokAt(i + 1)?.type === "ident" && tokAt(i + 2)?.value === "(") {
      const fnName = tokAt(i + 1).value;
      const isExported = tokAt(i - 1)?.value === "export" || (tokAt(i - 2)?.value === "export" && tokAt(i - 1)?.value === "default");
      const pClose = findMatchingClose(i + 2, "(", ")");
      const selParam = tokAt(i + 3)?.type === "ident" ? tokAt(i + 3).value : null;
      let ptr = pClose + 1;
      while (ptr < n && tokens[ptr].value !== "{") ptr += 1;
      if (selParam && tokAt(ptr)?.value === "{") {
        const bClose = findMatchingClose(ptr, "{", "}");
        if (tokAt(ptr + 1)?.value === "return") {
          const bodyToks = tokens.slice(ptr + 2, bClose).map((x) => x.value).filter((v) => v !== ";");
          const joined = bodyToks.join(" ");
          if (joined.includes(`. querySelector ( ${selParam} )`) || joined.includes(`. querySelectorAll ( ${selParam} )`)) {
            fbDomSelectorHelpers.set(fnName, { name: fnName, kind: "css_selector", exported: isExported, line: t.line });
          } else if (joined.includes(`. getElementById ( ${selParam} )`)) {
            fbDomSelectorHelpers.set(fnName, { name: fnName, kind: "id_lookup", exported: isExported, line: t.line });
          }
        }
      }
    } else if (t.value === "class" && tokAt(i + 1)?.type === "ident") {
      const clsName = tokAt(i + 1).value;
      const isExported = tokAt(i - 1)?.value === "export" || (tokAt(i - 2)?.value === "export" && tokAt(i - 1)?.value === "default");
      let cb = i + 2;
      while (cb < n && tokens[cb].value !== "{") cb += 1;
      if (tokAt(cb)?.value !== "{") continue;
      const cClose = findMatchingClose(cb, "{", "}");
      const fieldInstances = new Map();
      const wrappers = new Map();
      const ctorDefaults = new Map();
      const methodBodies = [];

      // Collect class methods & field instances inside class body
      let ci = cb + 1;
      while (ci < cClose) {
        const ct = tokens[ci];
        if (ct.value === "{") {
          ci = findMatchingClose(ci, "{", "}") + 1;
          continue;
        }
        if (ct.type === "ident" && (tokAt(ci + 1)?.value === "(" || tokAt(ci + 1)?.value === "<")) {
          const mName = ct.value;
          const pOpen = skipTypeArgs(ci + 1);
          if (tokAt(pOpen)?.value !== "(") {
            ci += 1;
            continue;
          }
          const pClose = findMatchingClose(pOpen, "(", ")");
          // Parse parameter names & string defaults
          const paramNames = [];
          let pk = pOpen + 1;
          let pDepth = 0;
          while (pk < pClose) {
            const ptok = tokens[pk];
            if (ptok.value === "(" || ptok.value === "<" || ptok.value === "{") pDepth += 1;
            else if ((ptok.value === ")" || ptok.value === ">" || ptok.value === "}") && pDepth > 0) pDepth -= 1;
            else if (pDepth === 0 && ptok.type === "ident" && (tokAt(pk - 1)?.value === "(" || tokAt(pk - 1)?.value === "," || ["public", "private", "protected", "readonly"].includes(tokAt(pk - 1)?.value))) {
              if (!["public", "private", "protected", "readonly"].includes(ptok.value)) {
                paramNames.push(ptok.value);
                if (mName === "constructor") {
                  let eqk = pk + 1;
                  while (eqk < pClose && tokens[eqk].value !== "," && tokens[eqk].value !== "=") eqk += 1;
                  if (tokens[eqk]?.value === "=" && tokAt(eqk + 1)?.type === "string") {
                    ctorDefaults.set(ptok.value, tokAt(eqk + 1).value);
                  }
                }
              }
            }
            pk += 1;
          }
          let mBodyOpen = pClose + 1;
          while (mBodyOpen < cClose && tokens[mBodyOpen].value !== "{") {
            if (tokens[mBodyOpen].value === "<") {
              const afterType = skipTypeArgs(mBodyOpen);
              mBodyOpen = afterType > mBodyOpen ? afterType : mBodyOpen + 1;
            } else {
              mBodyOpen += 1;
            }
          }
          if (tokAt(mBodyOpen)?.value === "{") {
            const mBodyClose = findMatchingClose(mBodyOpen, "{", "}");
            if (mName === "constructor") {
              for (let bk = mBodyOpen + 1; bk < mBodyClose; bk += 1) {
                if (
                  tokens[bk].value === "this" &&
                  tokAt(bk + 1)?.value === "." &&
                  tokAt(bk + 2)?.type === "ident" &&
                  tokAt(bk + 3)?.value === "=" &&
                  tokAt(bk + 4)?.value === "new" &&
                  tokAt(bk + 5)?.type === "ident" &&
                  tokAt(bk + 6)?.value === "("
                ) {
                  const fName = tokAt(bk + 2).value;
                  const targetCls = tokAt(bk + 5).value;
                  const aOpen = bk + 6;
                  const aClose = findMatchingClose(aOpen, "(", ")");
                  let bUrl = null;
                  if (aOpen + 1 === aClose) bUrl = "";
                  else if (tokAt(aOpen + 1)?.type === "string" && aOpen + 2 === aClose) bUrl = tokAt(aOpen + 1).value;
                  else if (tokAt(aOpen + 1)?.type === "ident" && aOpen + 2 === aClose && ctorDefaults.has(tokAt(aOpen + 1).value)) {
                    bUrl = ctorDefaults.get(tokAt(aOpen + 1).value);
                  }
                  if (bUrl !== null) {
                    const impDet = fbImportedDetails.get(targetCls);
                    fieldInstances.set(fName, {
                      className: targetCls,
                      importSpec: impDet?.rawSpec || null,
                      importedName: impDet?.importSymbol || null,
                      importLine: impDet?.importLine || null,
                      baseUrl: bUrl,
                    });
                  }
                }
              }
            } else {
              methodBodies.push({ mName, paramNames, bOpen: mBodyOpen, bClose: mBodyClose });
            }
            ci = mBodyClose + 1;
            continue;
          }
        }
        ci += 1;
      }

      // Pass 1: direct fetch(...) wrappers on methods
      for (const mb of methodBodies) {
        for (let bk = mb.bOpen + 1; bk < mb.bClose; bk += 1) {
          if (tokens[bk].value === "fetch" && tokAt(bk + 1)?.value === "(") {
            const fpClose = findMatchingClose(bk + 1, "(", ")");
            // Check pathParam inside fetch arg0 (either `path` or `this.<helper>(path, ...)`)
            let pathParamIdx = -1;
            if (tokAt(bk + 2)?.type === "ident" && tokAt(bk + 3)?.value === ",") {
              pathParamIdx = mb.paramNames.indexOf(tokAt(bk + 2).value);
            } else if (tokAt(bk + 2)?.value === "this" && tokAt(bk + 3)?.value === "." && tokAt(bk + 5)?.value === "(") {
              const hpOpen = bk + 5;
              if (tokAt(hpOpen + 1)?.type === "ident") pathParamIdx = mb.paramNames.indexOf(tokAt(hpOpen + 1).value);
            }
            if (pathParamIdx !== -1) {
              let fixedMethod = null;
              let methodParamIdx = -1;
              for (let mk = bk + 2; mk < fpClose; mk += 1) {
                if (tokens[mk].value === "method") {
                  if (tokAt(mk + 1)?.value === ":") {
                    if (tokAt(mk + 2)?.type === "string") fixedMethod = tokAt(mk + 2).value.toUpperCase();
                    else if (tokAt(mk + 2)?.type === "ident") methodParamIdx = mb.paramNames.indexOf(tokAt(mk + 2).value);
                  } else if (tokAt(mk - 1)?.value === "{" || tokAt(mk - 1)?.value === ",") {
                    methodParamIdx = mb.paramNames.indexOf("method");
                  }
                }
              }
              if (fixedMethod || methodParamIdx !== -1) {
                wrappers.set(mb.mName, { pathParamIdx, methodParamIdx, fixedMethod });
                break;
              }
            }
          }
        }
      }
      // Pass 2: 1-hop forwarding this.request("GET", path) -> wrappers
      for (const mb of methodBodies) {
        if (wrappers.has(mb.mName)) continue;
        for (let bk = mb.bOpen + 1; bk < mb.bClose; bk += 1) {
          if (tokens[bk].value === "this" && tokAt(bk + 1)?.value === "." && tokAt(bk + 2)?.type === "ident") {
            const tw = wrappers.get(tokAt(bk + 2).value);
            if (!tw) continue;
            const callOpen = skipTypeArgs(bk + 3);
            if (tokAt(callOpen)?.value !== "(") continue;
            const callClose = findMatchingClose(callOpen, "(", ")");
            // Collect top-level args inside this.<tw>(...)
            const argStarts = [callOpen + 1];
            let ad = 0;
            for (let ak = callOpen + 1; ak < callClose; ak += 1) {
              const av = tokens[ak].value;
              if (av === "(" || av === "{" || av === "[") ad += 1;
              else if ((av === ")" || av === "}" || av === "]") && ad > 0) ad -= 1;
              else if (av === "," && ad === 0) argStarts.push(ak + 1);
            }
            const pTok = tokAt(argStarts[tw.pathParamIdx]);
            const localPathIdx = pTok?.type === "ident" ? mb.paramNames.indexOf(pTok.value) : -1;
            let fixedMethod = tw.fixedMethod;
            if (!fixedMethod && tw.methodParamIdx >= 0) {
              const mTok = tokAt(argStarts[tw.methodParamIdx]);
              if (mTok?.type === "string" && fbHttpMethods.has(mTok.value.toLowerCase())) fixedMethod = mTok.value.toUpperCase();
            }
            if (localPathIdx !== -1 && fixedMethod) {
              wrappers.set(mb.mName, { pathParamIdx: localPathIdx, methodParamIdx: -1, fixedMethod });
              break;
            }
          }
        }
      }
      if (wrappers.size > 0) {
        fbHttpWrapperClasses.set(clsName, {
          name: clsName,
          exported: isExported,
          methods: Object.fromEntries(wrappers.entries()),
        });
      }
      // Pass 3: extract this.<field>.<method>(...) calls inside class methods using fieldInstances
      if (fieldInstances.size > 0) {
        for (const mb of methodBodies) {
          for (let bk = mb.bOpen + 1; bk < mb.bClose; bk += 1) {
            if (
              tokens[bk].value === "this" &&
              tokAt(bk + 1)?.value === "." &&
              tokAt(bk + 2)?.type === "ident" &&
              tokAt(bk + 3)?.value === "." &&
              tokAt(bk + 4)?.type === "ident"
            ) {
              const fi = fieldInstances.get(tokAt(bk + 2).value);
              const cmName = tokAt(bk + 4).value;
              const cmOpen = skipTypeArgs(bk + 5);
              if (fi && tokAt(cmOpen)?.value === "(" && fbWrapperHttpCalls.length < 256) {
                const pat0 = extractFbUrlPat(cmOpen);
                if (pat0 !== null) {
                  fbWrapperHttpCalls.push({
                    ...fi,
                    methodName: cmName,
                    argPatterns: [pat0],
                    line: tokens[bk].line,
                    col: tokens[bk].column,
                    ownerId: `entry:${fileRel}:__module__`,
                    ownerName: `${clsName}.${mb.mName}`,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  // Fallback literal DOM events: qs<T>("#sel")?.addEventListener("evt", ...) or const x = qs("#sel"); x?.addEventListener("evt", ...)
  const fbDomQueryVars = new Map();
  for (let i = 0; i < n; i += 1) {
    const t = tokens[i];
    if (t.type !== "ident") continue;
    // Detect `const v = qs<T>("#sel")` or `document.querySelector("#sel")` or `document.getElementById("id")`
    if ((t.value === "const" || t.value === "let" || t.value === "var") && tokAt(i + 1)?.type === "ident" && tokAt(i + 2)?.value === "=") {
      const vName = tokAt(i + 1).value;
      const rhsStart = i + 3;
      const cal = tokAt(rhsStart);
      if (cal?.type === "ident") {
        if (cal.value === "document" && tokAt(rhsStart + 1)?.value === "." && (tokAt(rhsStart + 2)?.value === "querySelector" || tokAt(rhsStart + 2)?.value === "getElementById") && tokAt(rhsStart + 3)?.value === "(" && tokAt(rhsStart + 4)?.type === "string" && tokAt(rhsStart + 5)?.value === ")") {
          const isId = tokAt(rhsStart + 2).value === "getElementById";
          const lit = tokAt(rhsStart + 4).value.trim();
          const sel = isId ? (/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(lit) ? `#${lit}` : null) : lit;
          if (sel) fbDomQueryVars.set(vName, { verifiedDirect: true, selector: sel });
        } else {
          const pOpen = skipTypeArgs(rhsStart + 1);
          if (tokAt(pOpen)?.value === "(" && tokAt(pOpen + 1)?.type === "string" && tokAt(pOpen + 2)?.value === ")") {
            const det = fbImportedDetails.get(cal.value);
            if (det) fbDomQueryVars.set(vName, { verifiedDirect: false, importSpec: det.rawSpec, importedName: det.importSymbol, importLine: det.importLine, rawSelector: tokAt(pOpen + 1).value.trim() });
            else if (fbDomSelectorHelpers.has(cal.value)) {
              const h = fbDomSelectorHelpers.get(cal.value);
              const lit = tokAt(pOpen + 1).value.trim();
              fbDomQueryVars.set(vName, { verifiedDirect: true, selector: h.kind === "id_lookup" ? `#${lit}` : lit });
            }
          }
        }
      }
      continue;
    }
    // Reassignment invalidates variable DOM query tracking
    if (tokAt(i + 1)?.value === "=" && fbDomQueryVars.has(t.value) && tokAt(i - 1)?.value !== ".") {
      fbDomQueryVars.delete(t.value);
      continue;
    }
    // `<callee>(lit)?.addEventListener("evt", ...)` or `<var>?.addEventListener("evt", ...)`
    if (t.value === "addEventListener" && (tokAt(i - 1)?.value === "." || tokAt(i - 1)?.value === "?.") && tokAt(i + 1)?.value === "(" && tokAt(i + 2)?.type === "string" && fbDomEvents.length < 128) {
      const evtName = tokAt(i + 2).value.trim();
      if (!evtName || !/^[A-Za-z][A-Za-z0-9:._-]*$/.test(evtName)) continue;
      let domQ = null;
      if (tokAt(i - 2)?.type === "ident") {
        domQ = fbDomQueryVars.get(tokAt(i - 2).value) || null;
      } else if (tokAt(i - 2)?.value === ")" && tokAt(i - 3)?.type === "string" && tokAt(i - 4)?.value === "(") {
        const rawSel = tokAt(i - 3).value.trim();
        let calIdx = i - 5;
        if (tokAt(calIdx)?.value === ">") {
          let gd = 1;
          calIdx -= 1;
          while (calIdx >= 0 && gd > 0) {
            if (tokens[calIdx].value === ">") gd += 1;
            else if (tokens[calIdx].value === "<") gd -= 1;
            calIdx -= 1;
          }
        }
        const calTok = tokAt(calIdx);
        if (calTok?.type === "ident") {
          if (tokAt(calIdx - 1)?.value === "." && tokAt(calIdx - 2)?.value === "document" && (calTok.value === "querySelector" || calTok.value === "getElementById")) {
            domQ = { verifiedDirect: true, selector: calTok.value === "getElementById" ? `#${rawSel}` : rawSel };
          } else {
            const det = fbImportedDetails.get(calTok.value);
            if (det) domQ = { verifiedDirect: false, importSpec: det.rawSpec, importedName: det.importSymbol, importLine: det.importLine, rawSelector: rawSel };
            else if (fbDomSelectorHelpers.has(calTok.value)) {
              const h = fbDomSelectorHelpers.get(calTok.value);
              domQ = { verifiedDirect: true, selector: h.kind === "id_lookup" ? `#${rawSel}` : rawSel };
            }
          }
        }
      }
      if (domQ) {
        fbDomEvents.push({
          ...domQ,
          eventName: evtName,
          line: t.line,
          col: t.column,
          ownerId: `entry:${fileRel}:__module__`,
          ownerName: "__module__",
        });
      }
    }
  }

  const callableDefsSorted = defs
    .filter((d) => (d.kind === "function" || d.kind === "method" || d.kind === "nested_function") && !d.isDeclaration)
    .sort((a, b) => (a.line || 0) - (b.line || 0));
  const assignFallbackOwner = (item) => {
    const ln = item.line || 1;
    let best = null;
    for (const d of callableDefsSorted) {
      if ((d.line || 0) <= ln && (d.endLine || d.line || 0) >= ln) {
        if (!best || ((d.endLine || d.line) - (d.line || 0)) <= ((best.endLine || best.line) - (best.line || 0))) {
          best = d;
        }
      }
    }
    if (best) {
      item.ownerId = best.id;
      item.ownerName = best.qualname;
    }
  };
  for (const list of [fbInt.routes, fbInt.httpRequests, fbInt.subprocesses, fbInt.nativeLoads, fbDomEvents, fbWrapperHttpCalls]) {
    for (const item of list) assignFallbackOwner(item);
  }

  return {
    file: fileRel,
    lineCount,
    tokensCapped,
    defsTruncated,
    parseError,
    imports,
    exports: exportsList,
    defs,
    defsById,
    topLevelCalls,
    topLevelVars: Array.from(topLevelVars.values()),
    topLevelBindings: rootScope.bindings,
    hasTopLevelEffects,
    hasRequireMainGuard,
    mainGuardLine,
    hasDynamicExports,
    webNavRefs: fallbackWebNavRefs,
    domEvents: fbDomEvents,
    domSelectorHelpers: Array.from(fbDomSelectorHelpers.values()),
    httpWrapperClasses: Array.from(fbHttpWrapperClasses.values()),
    wrapperHttpCalls: fbWrapperHttpCalls,
    servedMounts: fallbackServedMounts,
    integrationRefs: fbInt,
  };
}

module.exports = {
  MAX_JS_READ_BYTES,
  MAX_JS_TOKENS,
  MAX_JS_DEFS,
  MAX_JS_STEPS_PER_DEF,
  MAX_JS_UNKNOWN_CALLS,
  JS_BUILTIN_GLOBALS,
  JS_BUILTIN_METHODS,
  NODE_BUILTINS,
  tokenizeJs,
  buildJsModuleResolver,
  readTsConfigMerged,
  parseJsFile,
};
