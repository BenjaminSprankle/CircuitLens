const fs = require("fs");
const path = require("path");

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
      for (const key of ["import", "module", "node", "require", "default"]) {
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

/**
 * Build a workspace-bounded JS/MJS/CJS module resolver supporting:
 * - Relative paths, extensionless JS/MJS/CJS, directory index files, and directory package.json
 * - package.json `#imports` subpath aliases and scoped package `"name"`/`"exports"` inside workspaceRoot
 * - jsconfig.json / tsconfig.json `compilerOptions.baseUrl` and `compilerOptions.paths`
 * - Honest external classification for Node builtins & unconfigured third-party packages
 */
function buildJsModuleResolver(workspaceRoot, jsFiles) {
  const root = path.resolve(workspaceRoot);
  const fileSet = new Set(jsFiles);
  const lowerMap = new Map();
  for (const rel of jsFiles) lowerMap.set(rel.toLowerCase(), rel);

  const pkgByDir = new Map();
  const namedPkgs = [];
  const jsConfigsByDir = new Map();

  // Discover package.json / jsconfig.json / tsconfig.json only in dirs relevant to scanned JS files + ancestors up to root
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

  for (const relDir of dirSet) {
    const absDir = relDir ? path.join(root, relDir) : root;
    const pkg = safeReadJson(path.join(absDir, "package.json"));
    if (pkg && typeof pkg === "object") {
      pkgByDir.set(relDir, pkg);
      if (typeof pkg.name === "string" && pkg.name.trim()) {
        namedPkgs.push({ dir: relDir, name: pkg.name.trim(), pkg });
      }
    }
    const jsCfg = safeReadJson(path.join(absDir, "jsconfig.json")) || safeReadJson(path.join(absDir, "tsconfig.json"));
    if (jsCfg && typeof jsCfg === "object" && jsCfg.compilerOptions) {
      jsConfigsByDir.set(relDir, jsCfg.compilerOptions);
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

  const matchScannedFile = (relCandidate) => {
    const clean = path.posix.normalize(String(relCandidate || "").replace(/\\/g, "/")).replace(/^\.\//, "");
    if (!clean || clean === "." || clean === ".." || clean.startsWith("../") || path.posix.isAbsolute(clean)) {
      return { escaped: clean === ".." || clean.startsWith("../"), hit: null };
    }
    const variants = [
      clean,
      `${clean}.js`,
      `${clean}.mjs`,
      `${clean}.cjs`,
      `${clean}/index.js`,
      `${clean}/index.mjs`,
      `${clean}/index.cjs`,
    ];
    for (const v of variants) {
      if (fileSet.has(v)) return { escaped: false, hit: v };
      const low = lowerMap.get(v.toLowerCase());
      if (low) return { escaped: false, hit: low };
    }
    // Check dir/package.json main/exports inside workspace
    if (pkgByDir.has(clean)) {
      const subPkg = pkgByDir.get(clean);
      const entry = resolvePackageExportsTarget(subPkg.exports, ".") || subPkg.module || subPkg.main;
      if (typeof entry === "string" && entry.trim()) {
        const joined = path.posix.normalize(path.posix.join(clean, entry.trim().replace(/^\.\//, "")));
        if (fileSet.has(joined)) return { escaped: false, hit: joined };
        const low = lowerMap.get(joined.toLowerCase());
        if (low) return { escaped: false, hit: low };
      }
    }
    return { escaped: false, hit: null };
  };

  const resolveFromBaseDir = (baseDir, relSpec) => {
    const cleanSpec = String(relSpec || "").replace(/\\/g, "/");
    if (cleanSpec.startsWith("/")) {
      return matchScannedFile(cleanSpec.replace(/^\/+/, ""));
    }
    const joined = baseDir ? path.posix.join(baseDir, cleanSpec) : cleanSpec;
    return matchScannedFile(joined);
  };

  return {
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
      if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === ".." || spec.startsWith("/")) {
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
          const candidateRel = expTarget || (sub === "." ? (wp.pkg.module || wp.pkg.main || "index.js") : sub.slice(2));
          const res = resolveFromBaseDir(wp.dir, candidateRel);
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
 * Parse a single JS/MJS/CJS file statically using bounded token scanning.
 * Extracts imports (ESM + CJS + dynamic), exports (ESM + CJS), classes, methods,
 * functions, arrow functions, nested functions, call sites, branches, and entry evidence.
 */
function parseJsFile(fileRel, text, options = {}) {
  const maxTokens = Number.isInteger(options.maxTokens) ? options.maxTokens : MAX_JS_TOKENS;
  const maxDefs = Number.isInteger(options.maxDefs) ? options.maxDefs : MAX_JS_DEFS;
  const { tokens, lineCount, tokensCapped, parseError } = tokenizeJs(text, maxTokens);

  const imports = [];
  const exportsList = [];
  const defs = [];
  const defsById = new Map();
  const topLevelCalls = [];
  const topLevelVars = new Map(); // name -> { kind, ... }
  let defsTruncated = false;
  let hasTopLevelEffects = false;
  let hasRequireMainGuard = false;
  let mainGuardLine = 1;
  let hasDynamicExports = false;

  const n = tokens.length;
  const tokAt = (idx) => (idx >= 0 && idx < n ? tokens[idx] : null);

  function findMatchingClose(openIdx, openChar, closeChar) {
    let depth = 0;
    for (let k = openIdx; k < n; k += 1) {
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
      if (t.type === "ident") {
        if (depth === 0 && !curName) {
          curName = t.value;
          params.push({ name: t.value });
          boundNames.add(t.value);
        } else if (depth > 0 && tokAt(k + 1)?.value !== ":") {
          // Inside destructuring: skip property keys (`key: local`) and default values after `=`
          boundNames.add(t.value);
        }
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
      const arrow = tokAt(closeP + 1);
      if (arrow && arrow.value === "=>") {
        const { params, boundNames } = parseParamNames(k, closeP);
        return {
          isAsync,
          params,
          boundNames,
          arrowIdx: closeP + 1,
          bodyStartIdx: closeP + 2,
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
      const v = tokens[k].value;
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
          const pv = prev.value;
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

  function parseImportBindingsFromSpec(specStart, specEnd) {
    // Handles:
    // import def from "x"
    // import * as ns from "x"
    // import { a, b as c } from "x"
    // import def, { a as b } from "x"
    // import def, * as ns from "x"
    const bindings = [];
    let k = specStart;
    if (k <= specEnd && tokens[k].type === "ident" && tokens[k].value !== "from") {
      bindings.push({ local: tokens[k].value, imported: "default", kind: "default", line: tokens[k].line });
      k += 1;
      if (k <= specEnd && tokens[k].value === ",") k += 1;
    }
    if (k <= specEnd && tokens[k].value === "*") {
      if (tokAt(k + 1)?.value === "as" && tokAt(k + 2)?.type === "ident") {
        bindings.push({ local: tokens[k + 2].value, imported: "*", kind: "namespace", line: tokens[k + 2].line });
      }
      return bindings;
    }
    if (k <= specEnd && tokens[k].value === "{") {
      const closeB = findMatchingClose(k, "{", "}");
      let j = k + 1;
      while (j < closeB && j <= specEnd) {
        if (tokens[j].type === "ident" || tokens[j].type === "string") {
          const orig = tokens[j].value;
          if (tokAt(j + 1)?.value === "as" && tokAt(j + 2)?.type === "ident") {
            bindings.push({ local: tokens[j + 2].value, imported: orig, kind: "named", line: tokens[j + 2].line });
            j += 3;
          } else {
            bindings.push({ local: orig, imported: orig, kind: "named", line: tokens[j].line });
            j += 1;
          }
        } else {
          j += 1;
        }
      }
    }
    return bindings;
  }

  function recordImportStatement(rawSpec, specToken, kind, bindings, line, col) {
    const id = `imp:${fileRel}:${imports.length}:${line}`;
    imports.push({
      id,
      rawSpec,
      kind, // "esm" | "cjs" | "dynamic" | "reexport"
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

      // `new ClassName(...)` or `new ns.ClassName(...)`
      if (t.type === "ident" && t.value === "new" && tokAt(k + 1)?.type === "ident") {
        let ck = k + 1;
        const parts = [tokens[ck].value];
        let targetTok = tokens[ck];
        while ((tokAt(ck + 1)?.value === "." || tokAt(ck + 1)?.value === "?.") && tokAt(ck + 2)?.type === "ident") {
          parts.push(tokens[ck + 2].value);
          targetTok = tokens[ck + 2];
          ck += 2;
        }
        const openP = tokAt(ck + 1)?.value === "(" ? ck + 1 : -1;
        const closeP = openP !== -1 ? findMatchingClose(openP, "(", ")") : ck;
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

      // Call expression `callee(...)`
      if (t.type === "ident" && tokAt(k + 1)?.value === "(") {
        const prev = tokAt(k - 1);
        const isAfterDot = prev && (prev.value === "." || prev.value === "?.");
        // Ignore control-flow keywords like `if (...)`, `for (...)`, `while (...)`, `switch (...)`, `catch (...)`
        const isControlKeyword = !isAfterDot && (
          t.value === "if" || t.value === "for" || t.value === "while" ||
          t.value === "switch" || t.value === "catch" || t.value === "with" ||
          t.value === "super"
        );
        const closeP = findMatchingClose(k + 1, "(", ")");
        if (!isControlKeyword) {
          // Walk backwards to capture receiver chain `a.b.c`
          const parts = [t.value];
          let bk = k - 1;
          while (bk >= startIdx + 1 && (tokens[bk].value === "." || tokens[bk].value === "?.") && tokens[bk - 1].type === "ident") {
            parts.unshift(tokens[bk - 1].value);
            bk -= 2;
          }
          const chainedFromCall = bk >= startIdx && tokens[bk]?.value === ")";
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
        if (k + 2 <= closeP - 1) {
          scanCallAndExprTokens(k + 2, closeP - 1, scope, stepSink, nestedDepth);
        }
        k = closeP + 1;
        continue;
      }

      k += 1;
    }
  }

  function parseClassDeclaration(startIdx, isExported, scope, stepSink, nestedDepth) {
    let k = startIdx + 1; // after 'class'
    let clsName = "<default>";
    let clsCol = tokens[startIdx].column;
    if (tokAt(k)?.type === "ident" && tokAt(k).value !== "extends") {
      clsName = tokens[k].value;
      clsCol = tokens[k].column;
      k += 1;
    }
    let superName = null;
    if (tokAt(k)?.value === "extends") {
      k += 1;
      const superParts = [];
      while (k < n && tokens[k].value !== "{") {
        if (tokens[k].type === "ident") superParts.push(tokens[k].value);
        k += 1;
      }
      if (superParts.length > 0) superName = superParts.join(".");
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
      signature: `class ${clsName}${superName ? ` extends ${superName}` : ""}`,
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

      // Skip modifiers: static, async, get, set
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

      // Method: `name(...) { ... }`
      if ((nameTok.type === "ident" || nameTok.type === "string") && tokAt(mk + 1)?.value === "(") {
        const closeP = findMatchingClose(mk + 1, "(", ")");
        if (tokAt(closeP + 1)?.value === "{") {
          const closeB = findMatchingClose(closeP + 1, "{", "}");
          const mName = nameTok.value;
          const qual = `${clsName}.${mName}`;
          const { params, boundNames } = parseParamNames(mk + 1, closeP);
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
            scanBlockStatements(closeP + 2, closeB - 1, mScope, mDef.steps, nestedDepth + 1);
          }
          mIdx = closeB + 1;
          continue;
        }
      }

      // Class field arrow/function: `handler = (x) => { ... }`
      if (nameTok.type === "ident" && tokAt(mk + 1)?.value === "=") {
        const fEnd = findStatementEnd(mk + 2, closeBrace - 1);
        const arr = isArrowAt(mk + 2);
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
        scanCallAndExprTokens(mk + 2, fEnd, scope, stepSink, nestedDepth);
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

      // ESM `import ...` (excluding dynamic `import(...)` and `import.meta`)
      if (isTopLevel && t.type === "ident" && t.value === "import" && tokAt(k + 1)?.value !== "(" && tokAt(k + 1)?.value !== ".") {
        const stmtEnd = findStatementEnd(k, endIdx);
        let fromIdx = -1;
        for (let j = k + 1; j <= stmtEnd; j += 1) {
          if (tokens[j].type === "ident" && tokens[j].value === "from" && tokAt(j + 1)?.type === "string") {
            fromIdx = j;
            break;
          }
        }
        if (fromIdx !== -1) {
          const specTok = tokens[fromIdx + 1];
          const bindings = parseImportBindingsFromSpec(k + 1, fromIdx - 1);
          const impId = recordImportStatement(specTok.value, specTok, "esm", bindings, t.line, t.column);
          for (const b of bindings) {
            scope.bindings.set(b.local, {
              kind: b.kind === "namespace" ? "ns_import" : "import",
              importId: impId,
              rawSpec: specTok.value,
              importedName: b.imported,
              line: b.line,
            });
          }
        } else if (tokAt(k + 1)?.type === "string") {
          const specTok = tokens[k + 1];
          recordImportStatement(specTok.value, specTok, "esm", [], t.line, t.column);
        }
        k = stmtEnd + 1;
        continue;
      }

      // ESM `export ...`
      if (isTopLevel && t.type === "ident" && t.value === "export") {
        const nxt = tokAt(k + 1);
        if (!nxt) break;

        // `export default ...`
        if (nxt.type === "ident" && nxt.value === "default") {
          const afterDef = tokAt(k + 2);
          if (afterDef && (afterDef.value === "function" || (afterDef.value === "async" && tokAt(k + 3)?.value === "function"))) {
            const isAsync = afterDef.value === "async";
            let fk = isAsync ? k + 3 : k + 2;
            if (tokAt(fk + 1)?.value === "*") fk += 1;
            const hasName = tokAt(fk + 1)?.type === "ident";
            const fnName = hasName ? tokens[fk + 1].value : "default";
            const pIdx = hasName ? fk + 2 : fk + 1;
            if (tokAt(pIdx)?.value === "(") {
              const closeP = findMatchingClose(pIdx, "(", ")");
              if (tokAt(closeP + 1)?.value === "{") {
                const closeB = findMatchingClose(closeP + 1, "{", "}");
                const { params, boundNames } = parseParamNames(pIdx, closeP);
                const defId = `fn:${fileRel}:${fnName}@L${t.line}`;
                const fnDef = addDef({
                  id: defId,
                  file: fileRel,
                  kind: "function",
                  name: fnName,
                  qualname: fnName,
                  line: t.line,
                  endLine: tokens[closeB].line,
                  selectionColumn: hasName ? tokens[fk + 1].column : afterDef.column,
                  isAsync,
                  params,
                  signature: `${isAsync ? "async " : ""}${fnName}(${params.map((p) => p.name).join(", ")})`,
                  steps: [],
                  returns: [],
                });
                if (fnDef) {
                  if (hasName) scope.bindings.set(fnName, { kind: "local_def", defId: fnDef.id, line: fnDef.line });
                  exportsList.push({ exported: "default", local: fnName, defId: fnDef.id, kind: "function", line: t.line });
                  const fnScope = makeScope(scope, fnDef, null);
                  for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
                  scanBlockStatements(closeP + 2, closeB - 1, fnScope, fnDef.steps, nestedDepth + 1);
                }
                k = closeB + 1;
                continue;
              }
            }
          }
          if (afterDef && afterDef.value === "class") {
            const { nextIdx, clsDef } = parseClassDeclaration(k + 2, false, scope, stepSink, nestedDepth);
            if (clsDef) {
              exportsList.push({ exported: "default", local: clsDef.name, defId: clsDef.id, kind: "class", line: t.line });
            }
            k = nextIdx;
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

        // `export * [as ns] from "spec"` or `export { a, b as c } [from "spec"]`
        if (nxt.value === "*" || nxt.value === "{") {
          const stmtEnd = findStatementEnd(k + 1, endIdx);
          let fromIdx = -1;
          for (let j = k + 1; j <= stmtEnd; j += 1) {
            if (tokens[j].type === "ident" && tokens[j].value === "from" && tokAt(j + 1)?.type === "string") {
              fromIdx = j;
              break;
            }
          }
          const sourceSpec = fromIdx !== -1 ? tokens[fromIdx + 1].value : null;
          let impId = null;
          if (sourceSpec) {
            impId = recordImportStatement(sourceSpec, tokens[fromIdx + 1], "reexport", [], t.line, t.column);
          }
          if (nxt.value === "*") {
            const nsAlias = tokAt(k + 2)?.value === "as" && tokAt(k + 3)?.type === "ident" ? tokens[k + 3].value : "*";
            exportsList.push({
              exported: nsAlias,
              local: "*",
              fromSpec: sourceSpec,
              importId: impId,
              kind: "reexport",
              line: t.line,
            });
          } else {
            const closeB = findMatchingClose(k + 1, "{", "}");
            let j = k + 2;
            while (j < closeB) {
              if (tokens[j].type === "ident" || tokens[j].type === "string") {
                const locName = tokens[j].value;
                if (tokAt(j + 1)?.value === "as" && (tokAt(j + 2)?.type === "ident" || tokAt(j + 2)?.type === "string")) {
                  exportsList.push({
                    exported: tokens[j + 2].value,
                    local: locName,
                    fromSpec: sourceSpec,
                    importId: impId,
                    kind: sourceSpec ? "reexport" : "ref",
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

        // `export function / async function / class / const / let / var` -> parse declaration as exported!
        k = k + 1;
        // Mark next declaration as exported via flag passed below
        const nextTok = tokAt(k);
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

  function parseFunctionDecl(startIdx, isExported, scope, stepSink, nestedDepth) {
    let fk = startIdx;
    let isAsync = false;
    if (tokens[fk].value === "async") {
      isAsync = true;
      fk += 1;
    }
    fk += 1; // skip 'function'
    if (tokAt(fk)?.value === "*") fk += 1;
    const nameTok = tokAt(fk);
    if (!nameTok || nameTok.type !== "ident" || tokAt(fk + 1)?.value !== "(") {
      return startIdx + 1;
    }
    const fnName = nameTok.value;
    const closeP = findMatchingClose(fk + 1, "(", ")");
    if (tokAt(closeP + 1)?.value !== "{") return closeP + 1;
    const closeB = findMatchingClose(closeP + 1, "{", "}");
    const { params, boundNames } = parseParamNames(fk + 1, closeP);
    const qual = scope.ownerDef ? `${scope.ownerDef.qualname}.${fnName}` : fnName;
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
      selectionColumn: nameTok.column,
      isAsync,
      params,
      parentId: scope.ownerDef ? scope.ownerDef.id : null,
      signature: `${isAsync ? "async " : ""}${qual}(${params.map((p) => p.name).join(", ")})`,
      steps: [],
      returns: [],
    }) : null;

    if (fnDef) {
      scope.bindings.set(fnName, { kind: "local_def", defId: fnDef.id, line: fnDef.line });
      if (isExported && !scope.ownerDef) {
        exportsList.push({ exported: fnName, local: fnName, defId: fnDef.id, kind: "function", line: fnDef.line });
      }
      const fnScope = makeScope(scope, fnDef, scope.classDef);
      for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
      scanBlockStatements(closeP + 2, closeB - 1, fnScope, fnDef.steps, nestedDepth + 1);
    } else {
      scanBlockStatements(closeP + 2, closeB - 1, makeScope(scope, scope.ownerDef, scope.classDef), stepSink, nestedDepth + 1);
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
        if (tokAt(k + 1)?.value === "=") {
          const rhsStart = k + 2;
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
      }
    }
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
  parseJsFile,
};
