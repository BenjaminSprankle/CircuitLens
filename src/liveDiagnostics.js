const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { fileURLToPath } = require("url");

const MAX_DIAGNOSTICS_PER_FILE = 200;
const MAX_PENDING_REQUESTS_PER_SESSION = 200;
const DEFAULT_COALESCE_MS = 35;
const MAX_SOURCEMAP_JS_BYTES = 512 * 1024;
const MAX_SOURCEMAP_JSON_BYTES = 2 * 1024 * 1024;

const JS_DEBUG_ADAPTERS = new Set([
  "node",
  "pwa-node",
  "node-terminal",
  "pwa-chrome",
  "pwa-msedge",
  "chrome",
  "msedge",
  "node2",
  "legacy-node",
]);
const CPP_DEBUG_ADAPTERS = new Set(["cppdbg", "cppvsdbg"]);
const PY_DEBUG_ADAPTERS = new Set(["debugpy", "python"]);
const JAVA_DEBUG_ADAPTERS = new Set(["jdk", "java", "java+"]);

function classifyDebugAdapter(adapterType) {
  const norm = String(adapterType || "").trim().toLowerCase();
  if (CPP_DEBUG_ADAPTERS.has(norm)) {
    return { family: "cpp", source: "C++ Debugger", defaultMessage: "C++ exception" };
  }
  if (JAVA_DEBUG_ADAPTERS.has(norm)) {
    return { family: "java", source: "Java Debugger", defaultMessage: "Java exception" };
  }
  if (JS_DEBUG_ADAPTERS.has(norm)) {
    return { family: "javascript", source: "JavaScript Debugger", defaultMessage: "JavaScript exception" };
  }
  if (PY_DEBUG_ADAPTERS.has(norm)) {
    return { family: "python", source: "Python Debugger", defaultMessage: "Python exception" };
  }
  return { family: "unknown", source: "Debugger", defaultMessage: "Debugger exception" };
}

/**
 * Strip control characters and collapse whitespace, keeping a safe bounded string.
 * @param {unknown} value
 * @param {number} [limit=280]
 * @returns {string}
 */
function sanitizeBoundedText(value, limit = 280) {
  if (value === null || value === undefined) return "";
  const cleaned = String(value)
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, Math.max(1, limit - 3))}...`;
}

function isWindowsStylePath(p) {
  return process.platform === "win32" || /^[a-zA-Z]:[\\/]/.test(String(p || "")) || /^\\\\/.test(String(p || ""));
}

function extractRawPath(uriOrPath) {
  if (!uriOrPath) return "";
  if (typeof uriOrPath === "string") {
    if (/^file:\/\//i.test(uriOrPath)) {
      try {
        return fileURLToPath(uriOrPath);
      } catch (_) {
        return "";
      }
    }
    return uriOrPath;
  }
  if (typeof uriOrPath === "object") {
    if (uriOrPath.scheme && uriOrPath.scheme !== "file") {
      return "";
    }
    if (typeof uriOrPath.fsPath === "string" && uriOrPath.fsPath) {
      return uriOrPath.fsPath;
    }
    if (typeof uriOrPath.path === "string" && uriOrPath.path) {
      // Handle POSIX-style /C:/foo/bar.py from URI.path
      if (/^\/[a-zA-Z]:\//.test(uriOrPath.path)) {
        return uriOrPath.path.slice(1);
      }
      return uriOrPath.path;
    }
  }
  return "";
}

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VLQ_LOOKUP = (() => {
  const map = new Map();
  for (let i = 0; i < VLQ_CHARS.length; i += 1) map.set(VLQ_CHARS[i], i);
  return map;
})();

function decodeVlqMappingsForLine(mappingsStr, targetLine0, targetCol0) {
  if (typeof mappingsStr !== "string" || !mappingsStr) return null;
  const lines = mappingsStr.split(";");
  if (targetLine0 < 0 || targetLine0 >= lines.length) return null;

  let prevSource = 0;
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  let best = null;

  for (let l = 0; l <= targetLine0; l += 1) {
    const lineStr = lines[l];
    if (!lineStr) continue;
    let genCol = 0;
    let idx = 0;
    const len = lineStr.length;

    const readVlq = () => {
      let result = 0;
      let shift = 0;
      while (idx < len) {
        const digit = VLQ_LOOKUP.get(lineStr[idx++]);
        if (digit === undefined) return 0;
        const cont = (digit & 32) !== 0;
        result += (digit & 31) << shift;
        shift += 5;
        if (!cont) break;
      }
      const neg = (result & 1) === 1;
      const val = result >> 1;
      return neg ? -val : val;
    };

    while (idx < len) {
      if (lineStr[idx] === ",") {
        idx += 1;
        continue;
      }
      genCol += readVlq();
      let segSource = prevSource;
      let segOrigLine = prevOrigLine;
      let segOrigCol = prevOrigCol;
      let hasOrigin = false;
      if (idx < len && lineStr[idx] !== ",") {
        hasOrigin = true;
        segSource = prevSource + readVlq();
        prevSource = segSource;
        segOrigLine = prevOrigLine + readVlq();
        prevOrigLine = segOrigLine;
        segOrigCol = prevOrigCol + readVlq();
        prevOrigCol = segOrigCol;
        if (idx < len && lineStr[idx] !== ",") {
          readVlq(); // optional name index
        }
      }
      while (idx < len && lineStr[idx] !== ",") idx += 1;

      if (l === targetLine0 && hasOrigin) {
        if (genCol <= targetCol0 || !best) {
          best = { sourceIndex: segSource, origLine: segOrigLine + 1, origCol: segOrigCol + 1 };
        }
        if (genCol > targetCol0 && best) {
          break;
        }
      }
    }
  }
  return best;
}

function isSafeRegularPathInside(root, targetPath, maxBytes) {
  try {
    const useWin = isWindowsStylePath(root) || isWindowsStylePath(targetPath);
    const pathMod = useWin ? path.win32 : path;
    const normRoot = pathMod.resolve(root);
    const normTarget = pathMod.resolve(targetPath);
    const rel = pathMod.relative(normRoot, normTarget);
    if (!rel || rel.startsWith("..") || pathMod.isAbsolute(rel)) return false;
    const st = fs.lstatSync(normTarget);
    return !st.isSymbolicLink() && st.isFile() && st.size <= maxBytes;
  } catch (_) {
    return false;
  }
}

function resolveSourceMapLocation(workspaceRoot, fileIndex, fileLowerIndex, rawPath, line1, col1) {
  if (!workspaceRoot || !rawPath || !fileIndex || fileIndex.size === 0) return null;
  const cleanPath = extractRawPath(rawPath);
  if (!cleanPath || !/\.(?:js|mjs|cjs)$/i.test(cleanPath)) return null;
  if (!isSafeRegularPathInside(workspaceRoot, cleanPath, MAX_SOURCEMAP_JS_BYTES)) return null;

  let text = "";
  try {
    text = fs.readFileSync(cleanPath, "utf8");
  } catch (_) {
    return null;
  }

  const tail = text.slice(Math.max(0, text.length - 4096));
  const matches = [...tail.matchAll(/\/\/[#@]\s*sourceMappingURL=([^\s*]+)/g)];
  let mapRef = matches.length > 0 ? matches[matches.length - 1][1].trim() : "";
  let mapObj = null;
  let mapBaseDir = path.dirname(cleanPath);

  if (mapRef.startsWith("data:application/json") && mapRef.includes("base64,")) {
    try {
      const b64 = mapRef.slice(mapRef.indexOf("base64,") + 7);
      if (b64.length <= MAX_SOURCEMAP_JSON_BYTES * 1.4) {
        mapObj = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
      }
    } catch (_) {
      return null;
    }
  } else {
    const candidateMap = mapRef
      ? path.resolve(mapBaseDir, decodeURIComponent(mapRef))
      : `${cleanPath}.map`;
    if (!isSafeRegularPathInside(workspaceRoot, candidateMap, MAX_SOURCEMAP_JSON_BYTES)) {
      return null;
    }
    try {
      mapObj = JSON.parse(fs.readFileSync(candidateMap, "utf8"));
      mapBaseDir = path.dirname(candidateMap);
    } catch (_) {
      return null;
    }
  }

  if (!mapObj || !Array.isArray(mapObj.sources) || typeof mapObj.mappings !== "string") {
    return null;
  }

  const targetLine0 = Math.max(0, (Number.isInteger(line1) ? line1 : 1) - 1);
  const targetCol0 = Math.max(0, (Number.isInteger(col1) ? col1 : 1) - 1);
  const hit = decodeVlqMappingsForLine(mapObj.mappings, targetLine0, targetCol0);
  if (!hit || hit.sourceIndex < 0 || hit.sourceIndex >= mapObj.sources.length) {
    return null;
  }

  const srcEntry = mapObj.sources[hit.sourceIndex];
  if (!srcEntry || typeof srcEntry !== "string") return null;
  const sourceRoot = typeof mapObj.sourceRoot === "string" && mapObj.sourceRoot && !/^[a-z]+:\/\//i.test(mapObj.sourceRoot)
    ? mapObj.sourceRoot
    : "";
  const resolvedSource = path.resolve(mapBaseDir, sourceRoot, srcEntry);
  const mappedId = resolveMappedFileId(workspaceRoot, fileIndex, fileLowerIndex, resolvedSource);
  if (!mappedId) return null;

  return {
    fileId: mappedId,
    rawPath: resolvedSource,
    line: hit.origLine,
    column: hit.origCol,
  };
}

/**
 * Map a VS Code Uri or file path to a mapped workspace Python file ID.
 * Ignores non-file schemes, outside-workspace paths, and non-Python files.
 * Normalizes Windows drive casing and slashes.
 *
 * @param {string} workspaceRoot
 * @param {Map<string, object>} fileIndex
 * @param {Map<string, string>} fileLowerIndex
 * @param {unknown} uriOrPath
 * @returns {string|null}
 */
function resolveMappedFileId(workspaceRoot, fileIndex, fileLowerIndex, uriOrPath) {
  if (!workspaceRoot || !fileIndex || fileIndex.size === 0) return null;
  const raw = extractRawPath(uriOrPath);
  if (!raw) return null;

  const useWin = isWindowsStylePath(workspaceRoot) || isWindowsStylePath(raw);
  const pathMod = useWin ? path.win32 : path;
  const normRoot = pathMod.resolve(workspaceRoot);
  const normTarget = pathMod.resolve(raw);

  if (useWin) {
    const rootLower = normRoot.toLowerCase();
    const targetLower = normTarget.toLowerCase();
    const sep = rootLower.endsWith("\\") ? "" : "\\";
    if (targetLower !== rootLower && !targetLower.startsWith(rootLower + sep)) {
      return null;
    }
    const rel = normTarget.slice(normRoot.length).replace(/^[\\/]+/, "");
    if (!rel) return null;
    const relPosix = rel.split(/[\\/]+/).join("/");
    if (fileIndex.has(relPosix)) return relPosix;
    return (fileLowerIndex && fileLowerIndex.get(relPosix.toLowerCase())) || null;
  }

  const rel = pathMod.relative(normRoot, normTarget);
  if (!rel || rel.startsWith("..") || pathMod.isAbsolute(rel)) {
    return null;
  }
  const relPosix = rel.split(/[\\/]+/).join("/");
  if (fileIndex.has(relPosix)) return relPosix;
  return null;
}

/**
 * Find the tightest enclosing AST definition (callable, class, data, import, or file anchor)
 * for a 1-based line inside a mapped file.
 *
 * @param {object} file
 * @param {number} line
 * @param {object} [options]
 * @returns {{type: string, id: string, chipId: string|null, name: string, line: number}}
 */
function resolveEnclosingOrigin(file, line, options = {}) {
  const safeLine = Number.isInteger(line) && line >= 1 ? line : 1;
  if (!file) {
    return { type: "file", id: "", chipId: null, name: "", line: safeLine };
  }

  // Avoid stale scope claims when the buffer was edited or line exceeds scanned file bounds.
  if (
    options.staleScope ||
    file.parseError ||
    (Number.isInteger(file.lineCount) && file.lineCount > 0 && safeLine > file.lineCount)
  ) {
    return {
      type: "file",
      id: file.id,
      chipId: null,
      name: file.name || file.id,
      line: safeLine,
    };
  }

  const internal = file.internal || {};
  const components = Array.isArray(internal.components) ? internal.components : [];
  const inputs = Array.isArray(internal.inputs) ? internal.inputs : [];
  const callables = Array.isArray(file.callables) ? file.callables : [];
  const hierarchyDefs = Array.isArray(options.hierarchyDefs) ? options.hierarchyDefs : [];

  const componentIds = new Set(components.map((c) => c.id));
  const callableById = new Map(callables.map((c) => [c.id, c]));

  let bestCallable = null;
  let bestCallSpan = Infinity;
  const candidateDefs = callables.length > 0 ? callables : hierarchyDefs;
  for (const c of candidateDefs) {
    if (c.kind === "entrypoint" || c.kind === "class") continue;
    if (!Number.isInteger(c.line) || !Number.isInteger(c.endLine)) continue;
    if (c.line <= safeLine && safeLine <= c.endLine) {
      const span = c.endLine - c.line;
      if (span < bestCallSpan || (span === bestCallSpan && c.line > bestCallable.line)) {
        bestCallable = c;
        bestCallSpan = span;
      }
    }
  }

  if (bestCallable) {
    let chipId = componentIds.has(bestCallable.id) ? bestCallable.id : null;
    let cur = bestCallable;
    let guard = 0;
    while (!chipId && cur && cur.parentId && guard++ < 8) {
      if (componentIds.has(cur.parentId)) {
        chipId = cur.parentId;
        break;
      }
      cur = callableById.get(cur.parentId);
    }
    return {
      type: bestCallable.kind || "function",
      id: bestCallable.id,
      chipId: chipId || null,
      name: bestCallable.qualname || bestCallable.name,
      line: bestCallable.line,
    };
  }

  let bestComp = null;
  let bestCompSpan = Infinity;
  for (const comp of components) {
    if (comp.kind === "dynamic_sink" || comp.kind === "unresolved_sink" || comp.kind === "entrypoint") {
      continue;
    }
    const start = Number.isInteger(comp.line) ? comp.line : null;
    const end = Number.isInteger(comp.endLine) ? comp.endLine : start;
    if (start !== null && start <= safeLine && safeLine <= end) {
      const span = end - start;
      if (span < bestCompSpan || (span === bestCompSpan && start > bestComp.line)) {
        bestComp = comp;
        bestCompSpan = span;
      }
    }
  }
  if (bestComp) {
    return {
      type: bestComp.kind || "component",
      id: bestComp.id,
      chipId: bestComp.id,
      name: bestComp.name,
      line: bestComp.line,
    };
  }

  for (const inp of inputs) {
    if (inp.line === safeLine) {
      return {
        type: "import",
        id: inp.id,
        chipId: inp.id,
        name: inp.name || inp.module || "import",
        line: inp.line,
      };
    }
  }

  const entryComp = components.find((c) => c.kind === "entrypoint");
  if (entryComp) {
    const eStart = Number.isInteger(entryComp.line) ? entryComp.line : 1;
    const eEnd = Number.isInteger(entryComp.endLine) ? entryComp.endLine : eStart;
    if (eStart <= safeLine && safeLine <= eEnd) {
      return {
        type: "module",
        id: entryComp.id,
        chipId: entryComp.id,
        name: entryComp.name || "<module>",
        line: entryComp.line || safeLine,
      };
    }
  }

  for (const hd of hierarchyDefs) {
    if (hd.kind !== "entrypoint") continue;
    if (Number.isInteger(hd.line) && Number.isInteger(hd.endLine) && hd.line <= safeLine && safeLine <= hd.endLine) {
      return {
        type: "module",
        id: hd.id,
        chipId: null,
        name: hd.qualname || hd.name || "__main__",
        line: hd.line,
      };
    }
  }

  return {
    type: "file",
    id: file.id,
    chipId: null,
    name: file.name || file.id,
    line: safeLine,
  };
}

function normalizeSeverity(rawSeverity) {
  if (rawSeverity === 0 || rawSeverity === "error" || rawSeverity === "Error") {
    return "error";
  }
  if (rawSeverity === 1 || rawSeverity === "warning" || rawSeverity === "Warning") {
    return "warning";
  }
  return null;
}

function extractDiagnosticCode(rawCode) {
  if (rawCode === null || rawCode === undefined) return "";
  if (typeof rawCode === "object") {
    return rawCode.value !== null && rawCode.value !== undefined ? String(rawCode.value).trim() : "";
  }
  return String(rawCode).trim();
}

function extractShortWireLabel(message, code, line, column) {
  const quoted = String(message || "").match(/["'`]([A-Za-z_][A-Za-z0-9_.]*)["'`]/);
  if (quoted && quoted[1]) {
    return quoted[1];
  }
  if (code) {
    return code;
  }
  return column > 1 ? `L${line}:${column}` : `L${line}`;
}

function makeDiagHash(input) {
  return crypto.createHash("sha1").update(String(input)).digest("hex").slice(0, 10);
}

/**
 * Normalize VS Code Diagnostic entries for one mapped Python file.
 * Skips Hints and Information, preserves exact source/message/code/severity/1-based range,
 * retains distinct same-line errors, and deduplicates exact duplicates.
 *
 * @param {object} file
 * @param {Array<object>} rawDiags
 * @param {number} [maxPerFile=200]
 * @returns {Array<object>}
 */
function normalizeVsCodeDiagnostics(file, rawDiags, maxPerFile = MAX_DIAGNOSTICS_PER_FILE, originOptions = {}) {
  if (!file || !Array.isArray(rawDiags) || rawDiags.length === 0) {
    return [];
  }

  const seen = new Set();
  const normalized = [];

  for (const d of rawDiags) {
    if (!d) continue;
    const severity = normalizeSeverity(d.severity);
    if (!severity) continue; // Skip Hint / Information

    const rawMessage = typeof d.message === "string" ? d.message.trim() : String(d.message || "").trim();
    if (!rawMessage) continue;
    const message = rawMessage.length <= 1000 ? rawMessage : `${rawMessage.slice(0, 997)}...`;

    const start = d.range && d.range.start ? d.range.start : { line: 0, character: 0 };
    const end = d.range && d.range.end ? d.range.end : start;
    const line = Math.max(1, Number.isInteger(start.line) ? start.line + 1 : 1);
    const column = Math.max(1, Number.isInteger(start.character) ? start.character + 1 : 1);
    const endLine = Math.max(line, Number.isInteger(end.line) ? end.line + 1 : line);
    const endColumn = Math.max(1, Number.isInteger(end.character) ? end.character + 1 : column);

    const source = d.source !== null && d.source !== undefined && String(d.source).trim()
      ? String(d.source).trim()
      : "VS Code";
    const code = extractDiagnosticCode(d.code);

    const dedupKey = `${file.id}\0${line}\0${column}\0${severity}\0${source}\0${code}\0${message}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const hash = makeDiagHash(dedupKey);
    const origin = resolveEnclosingOrigin(file, line, originOptions);

    normalized.push({
      id: `diag:editor:${file.id}:${line}:${column}:${hash}`,
      file: file.id,
      line,
      column,
      endLine,
      endColumn,
      severity,
      originKind: "editor",
      source,
      code,
      symbol: extractShortWireLabel(message, code, line, column),
      message,
      origin,
    });
  }

  normalized.sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    if (a.severity !== b.severity) return a.severity === "error" ? -1 : 1;
    if (a.source !== b.source) return a.source.localeCompare(b.source);
    if (a.code !== b.code) return a.code.localeCompare(b.code);
    return a.id.localeCompare(b.id);
  });

  return normalized.length > maxPerFile ? normalized.slice(0, maxPerFile) : normalized;
}

function diagnosticListSignature(items) {
  if (!items || items.length === 0) return "";
  return items
    .map((d) => `${d.id}|${d.severity}|${d.originKind}|${d.source}|${d.code}|${d.line}|${d.column}|${d.message}|${d.origin?.chipId || ""}`)
    .join("\n");
}

function sortDiagnostics(items) {
  return items.slice().sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    if (a.originKind !== b.originKind) return a.originKind === "debugger" ? -1 : 1;
    if (a.severity !== b.severity) return a.severity === "error" ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Coordinates live VS Code Problems + passive Python DAP exception tracking
 * with coalesced per-file patches and scan-race protection.
 */
class LiveDiagnosticsManager {
  /**
   * @param {object} options
   * @param {object} options.vscode - VS Code API module (or test mock)
   * @param {(patch: object) => void} options.onPatch - Callback invoked when mapped diagnostics change
   * @param {number} [options.coalesceMs=35]
   */
  constructor(options) {
    this.vscode = options.vscode;
    this.onPatch = options.onPatch;
    this.coalesceMs = Number.isFinite(options.coalesceMs) ? Math.max(0, options.coalesceMs) : DEFAULT_COALESCE_MS;

    this.workspaceRoot = null;
    this.fileIndex = new Map();
    this.fileLowerIndex = new Map();
    this.activeScanId = 0;
    this.panelActive = false;

    this.editorByFile = new Map();
    this.defsByFile = new Map();
    this.staleScopeFiles = new Set();
    this.lastSentSigByFile = new Map();
    this.lastSentMetaSig = "";

    this.pendingChangedFiles = new Set();
    this.pendingUriByFile = new Map();
    this.pendingDebugRefresh = false;
    this.flushTimer = null;

    // Ephemeral in-memory DAP session state (never written to disk/storage/logs)
    this.debugSessions = new Map();
    this.disabledLanguages = new Set();
  }

  setDisabledLanguages(disabledList) {
    this.disabledLanguages = new Set(
      Array.isArray(disabledList)
        ? disabledList.map((d) => (typeof d === "string" ? d : d && d.language)).filter(Boolean)
        : []
    );
  }

  _isFileDisabled(file) {
    return Boolean(file && file.language && this.disabledLanguages.has(file.language));
  }

  _isDebugAdapterDisabled(adapterType) {
    const info = classifyDebugAdapter(adapterType);
    if (info.family === "unknown") return false;
    if (info.family === "javascript") {
      const jsDisabled = this.disabledLanguages.has("javascript");
      const tsDisabled = this.disabledLanguages.has("typescript");
      if (jsDisabled && tsDisabled) return true;
      if (!jsDisabled && !tsDisabled) return false;
      // Check which JS/TS languages actually have active files in the current graph
      let hasJs = false;
      let hasTs = false;
      for (const f of this.fileIndex.values()) {
        if (f && f.language === "javascript") hasJs = true;
        else if (f && f.language === "typescript") hasTs = true;
      }
      if (hasJs && !jsDisabled) return false;
      if (hasTs && !tsDisabled) return false;
      return (jsDisabled && !hasTs) || (tsDisabled && !hasJs);
    }
    return this.disabledLanguages.has(info.family);
  }

  setPanelInactive() {
    this.panelActive = false;
    this.workspaceRoot = null;
    this.fileIndex = new Map();
    this.fileLowerIndex = new Map();
    this.editorByFile.clear();
    this.defsByFile.clear();
    this.staleScopeFiles.clear();
    this.lastSentSigByFile.clear();
    this.lastSentMetaSig = "";
    this.pendingChangedFiles.clear();
    this.pendingUriByFile.clear();
    this.pendingDebugRefresh = false;
    this._clearFlushTimer();
  }

  markFileScopeStale(uriOrPath) {
    if (!this.panelActive || !this.workspaceRoot || !this.fileIndex) return;
    const fileId = resolveMappedFileId(this.workspaceRoot, this.fileIndex, this.fileLowerIndex, uriOrPath);
    if (fileId) {
      this.staleScopeFiles.add(fileId);
    }
  }

  _isFileScopeStale(fileId, file) {
    if (this.staleScopeFiles.has(fileId)) return true;
    const docs = this.vscode && this.vscode.workspace && this.vscode.workspace.textDocuments;
    if (!Array.isArray(docs) || docs.length === 0) return false;
    for (const doc of docs) {
      if (!doc || !doc.uri) continue;
      const mapped = resolveMappedFileId(this.workspaceRoot, this.fileIndex, this.fileLowerIndex, doc.uri);
      if (mapped !== fileId) continue;
      if (doc.isDirty) return true;
      if (Number.isInteger(file && file.lineCount) && file.lineCount > 0 && Number.isInteger(doc.lineCount) && doc.lineCount !== file.lineCount) {
        return true;
      }
    }
    return false;
  }

  _clearFlushTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  /**
   * Attach a newly scanned graph, capture an initial VS Code Problems snapshot
   * without opening any files, and merge active Python debugger exceptions.
   *
   * @param {object} graph
   * @param {object} nav
   * @param {number} scanId
   * @returns {{diagnostics: Array<object>, diagnosticsMeta: object, byFile: Map<string, Array<object>>}}
   */
  attachGraph(graph, nav, scanId) {
    this._clearFlushTimer();
    this.pendingChangedFiles.clear();
    this.pendingUriByFile.clear();
    this.pendingDebugRefresh = false;

    this.panelActive = true;
    this.activeScanId = scanId;
    this.setDisabledLanguages(graph && graph.disabledLanguages);
    this.workspaceRoot = graph && graph.workspaceRoot ? graph.workspaceRoot : null;
    this.fileIndex = nav && nav.fileIndex ? nav.fileIndex : new Map();
    this.fileLowerIndex = new Map();
    for (const fileId of this.fileIndex.keys()) {
      this.fileLowerIndex.set(fileId.toLowerCase(), fileId);
    }

    this.editorByFile.clear();
    this.defsByFile.clear();
    this.staleScopeFiles.clear();
    this.lastSentSigByFile.clear();

    const defs = graph && graph.hierarchy && Array.isArray(graph.hierarchy.definitions)
      ? graph.hierarchy.definitions
      : [];
    for (const d of defs) {
      if (!d || !d.file) continue;
      if (!this.defsByFile.has(d.file)) this.defsByFile.set(d.file, []);
      this.defsByFile.get(d.file).push(d);
    }

    const entries =
      this.vscode && this.vscode.languages && typeof this.vscode.languages.getDiagnostics === "function"
        ? this.vscode.languages.getDiagnostics()
        : [];

    if (Array.isArray(entries)) {
      const groupedRaw = new Map();
      for (const entry of entries) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const [uri, rawDiags] = entry;
        const fileId = resolveMappedFileId(this.workspaceRoot, this.fileIndex, this.fileLowerIndex, uri);
        if (!fileId || !Array.isArray(rawDiags) || rawDiags.length === 0) continue;
        if (!groupedRaw.has(fileId)) groupedRaw.set(fileId, []);
        for (const d of rawDiags) {
          groupedRaw.get(fileId).push(d);
        }
      }
      for (const [fileId, rawList] of groupedRaw.entries()) {
        const file = this.fileIndex.get(fileId);
        if (this._isFileDisabled(file)) continue;
        const norm = normalizeVsCodeDiagnostics(file, rawList, MAX_DIAGNOSTICS_PER_FILE, {
          staleScope: this._isFileScopeStale(fileId, file),
          hierarchyDefs: this.defsByFile.get(fileId),
        });
        if (norm.length > 0) {
          this.editorByFile.set(fileId, norm);
        }
      }
    }

    this._remapDebugExceptions();
    for (const sessionState of this.debugSessions.values()) {
      if (this._isDebugAdapterDisabled(sessionState.sessionType)) continue;
      if (classifyDebugAdapter(sessionState.sessionType).family !== "java") continue;
      for (const cand of sessionState.stopCandidatesByThread.values()) {
        if (cand.fileId && !cand.probedVars) {
          this._probeJavaStopException(sessionState, cand);
        }
      }
    }
    const merged = this._buildAllMergedDiagnostics();
    for (const fileId of this.fileIndex.keys()) {
      const list = merged.byFile.get(fileId) || [];
      this.lastSentSigByFile.set(fileId, diagnosticListSignature(list));
    }
    this.lastSentMetaSig = JSON.stringify(merged.diagnosticsMeta);
    return merged;
  }

  _remapDebugExceptions() {
    for (const sessionState of this.debugSessions.values()) {
      const targets = [
        ...sessionState.exceptionsByThread.values(),
        ...(sessionState.stopCandidatesByThread ? sessionState.stopCandidatesByThread.values() : []),
      ];
      for (const exc of targets) {
        if (Array.isArray(exc.candidateFrames) && exc.candidateFrames.length > 0) {
          exc.fileId = null;
          exc.rawPath = "";
          for (const frame of exc.candidateFrames) {
            const mapped = resolveMappedFileId(this.workspaceRoot, this.fileIndex, this.fileLowerIndex, frame.rawPath);
            if (mapped) {
              exc.rawPath = frame.rawPath;
              exc.fileId = mapped;
              exc.line = frame.line;
              exc.column = frame.column;
              exc.frameName = frame.frameName;
              break;
            }
            const sm = resolveSourceMapLocation(
              this.workspaceRoot,
              this.fileIndex,
              this.fileLowerIndex,
              frame.rawPath,
              frame.line,
              frame.column
            );
            if (sm) {
              exc.rawPath = sm.rawPath;
              exc.fileId = sm.fileId;
              exc.line = sm.line;
              exc.column = sm.column;
              exc.frameName = frame.frameName;
              break;
            }
          }
        } else if (exc.rawPath) {
          const direct = resolveMappedFileId(this.workspaceRoot, this.fileIndex, this.fileLowerIndex, exc.rawPath);
          if (direct) {
            exc.fileId = direct;
          } else {
            const sm = resolveSourceMapLocation(
              this.workspaceRoot,
              this.fileIndex,
              this.fileLowerIndex,
              exc.rawPath,
              exc.line,
              exc.column
            );
            if (sm) {
              exc.fileId = sm.fileId;
              exc.rawPath = sm.rawPath;
              exc.line = sm.line;
              exc.column = sm.column;
            } else {
              exc.fileId = null;
            }
          }
        } else if (exc.fileId && !this.fileIndex.has(exc.fileId)) {
          const lowerMatch = this.fileLowerIndex.get(exc.fileId.toLowerCase());
          exc.fileId = lowerMatch || null;
        }
      }
    }
  }

  _buildDebugDiagnosticsByFile() {
    const byFile = new Map();
    if (!this.panelActive || !this.fileIndex || this.fileIndex.size === 0) {
      return byFile;
    }

    for (const sessionState of this.debugSessions.values()) {
      if (this._isDebugAdapterDisabled(sessionState.sessionType)) continue;
      for (const exc of sessionState.exceptionsByThread.values()) {
        if (!exc.fileId) continue;
        const file = this.fileIndex.get(exc.fileId);
        if (!file || this._isFileDisabled(file)) continue;

        const adapterInfo = classifyDebugAdapter(sessionState.sessionType);
        const isTsFile = file.language === "typescript";
        const effectiveSource = isTsFile && adapterInfo.family === "javascript" ? "TypeScript Debugger" : adapterInfo.source;
        const defaultExcMsg = isTsFile && adapterInfo.family === "javascript" ? "TypeScript exception" : adapterInfo.defaultMessage;
        const excType = sanitizeBoundedText(exc.exceptionId, 80);
        const excDetail = sanitizeBoundedText(exc.excMessage || exc.text || exc.description, 240);
        const escType = excType ? excType.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
        const detailHasType = Boolean(
          excType &&
          excDetail &&
          (excDetail.startsWith(excType) || new RegExp(`(?:^|\\.)${escType}(?::|\\s|$)`).test(excDetail))
        );
        let message;
        if (excType && excDetail) {
          message = detailHasType ? excDetail : `${excType}: ${excDetail}`;
        } else {
          message = excDetail || excType || defaultExcMsg;
        }
        message = sanitizeBoundedText(message, 280);

        const line = Number.isInteger(exc.line) && exc.line >= 1 ? exc.line : 1;
        const column = Number.isInteger(exc.column) && exc.column >= 1 ? exc.column : 1;
        const origin = resolveEnclosingOrigin(file, line, {
          staleScope: this._isFileScopeStale(file.id, file),
          hierarchyDefs: this.defsByFile.get(file.id),
        });
        const hash = makeDiagHash(`${sessionState.sessionId}:${exc.threadId}:${line}:${column}:${message}`);

        const diag = {
          id: `diag:debugger:${file.id}:${line}:${column}:${hash}`,
          file: file.id,
          line,
          column,
          endLine: line,
          endColumn: column,
          severity: "error",
          originKind: "debugger",
          source: effectiveSource,
          adapterType: sessionState.sessionType,
          code: excType || "Exception",
          symbol: excType || "Exception",
          message,
          frameName: exc.frameName || "",
          origin,
        };

        if (!byFile.has(file.id)) byFile.set(file.id, []);
        byFile.get(file.id).push(diag);
      }
    }
    return byFile;
  }

  _buildMergedForFile(fileId, debugByFile) {
    const ed = this.editorByFile.get(fileId) || [];
    const dbg = (debugByFile && debugByFile.get(fileId)) || [];
    if (ed.length === 0 && dbg.length === 0) return [];
    if (dbg.length === 0) return ed;
    if (ed.length === 0) return sortDiagnostics(dbg);
    return sortDiagnostics([...ed, ...dbg]);
  }

  _computeMeta(allDiagnostics) {
    const editorSources = new Set();
    let errorCount = 0;
    let warningCount = 0;
    let debuggerCount = 0;
    let editorCount = 0;

    for (const d of allDiagnostics) {
      if (d.severity === "warning") warningCount += 1;
      else errorCount += 1;
      if (d.originKind === "debugger") {
        debuggerCount += 1;
      } else {
        editorCount += 1;
        if (d.source) editorSources.add(d.source);
      }
    }

    return {
      totalCount: allDiagnostics.length,
      errorCount,
      warningCount,
      editorCount,
      debuggerCount,
      editorSources: Array.from(editorSources).sort(),
      activeDebugSessions: this.debugSessions.size,
      authoritative: true,
    };
  }

  _buildAllMergedDiagnostics() {
    const debugByFile = this._buildDebugDiagnosticsByFile();
    const byFile = new Map();
    const allDiagnostics = [];

    for (const fileId of this.fileIndex.keys()) {
      const merged = this._buildMergedForFile(fileId, debugByFile);
      if (merged.length > 0) {
        byFile.set(fileId, merged);
        for (const d of merged) allDiagnostics.push(d);
      }
    }

    return {
      diagnostics: allDiagnostics,
      diagnosticsMeta: this._computeMeta(allDiagnostics),
      byFile,
    };
  }

  /**
   * Handle `vscode.languages.onDidChangeDiagnostics` event.
   * @param {{uris?: Array<unknown>}} event
   */
  handleDiagnosticsChange(event) {
    if (!this.panelActive || !this.workspaceRoot || !this.fileIndex || this.fileIndex.size === 0) {
      return;
    }
    const uris = event && Array.isArray(event.uris) ? event.uris : [];
    let matchedAny = false;
    for (const uri of uris) {
      const fileId = resolveMappedFileId(this.workspaceRoot, this.fileIndex, this.fileLowerIndex, uri);
      if (!fileId) continue;
      this.pendingChangedFiles.add(fileId);
      if (!this.pendingUriByFile.has(fileId)) {
        this.pendingUriByFile.set(fileId, []);
      }
      this.pendingUriByFile.get(fileId).push(uri);
      matchedAny = true;
    }
    if (matchedAny) {
      this._scheduleFlush();
    }
  }

  /**
   * Handle workspace file deletion so removed files clear stale diagnostics immediately.
   * @param {{files?: Array<unknown>}} event
   */
  handleFilesDeleted(event) {
    if (!this.panelActive || !this.workspaceRoot || !this.fileIndex) return;
    const files = event && Array.isArray(event.files) ? event.files : [];
    let matched = false;
    for (const uri of files) {
      const fileId = resolveMappedFileId(this.workspaceRoot, this.fileIndex, this.fileLowerIndex, uri);
      if (!fileId) continue;
      this.editorByFile.delete(fileId);
      this.pendingChangedFiles.add(fileId);
      this.pendingUriByFile.set(fileId, []);
      matched = true;
    }
    if (matched) {
      this._scheduleFlush();
    }
  }

  _scheduleFlush() {
    if (!this.panelActive) return;
    if (this.coalesceMs === 0) {
      if (!this.flushTimer) {
        const expectedScan = this.activeScanId;
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          this.flushPending(expectedScan);
        }, 0);
      }
      return;
    }
    if (this.flushTimer) return;
    const expectedScan = this.activeScanId;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushPending(expectedScan);
    }, this.coalesceMs);
  }

  _readRawDiagnosticsForFile(fileId, candidateUris) {
    const getDiags = this.vscode && this.vscode.languages && this.vscode.languages.getDiagnostics;
    if (typeof getDiags !== "function") return [];

    if (Array.isArray(candidateUris) && candidateUris.length === 0) {
      return [];
    }

    // Prefer targeted 1-arg getDiagnostics(uri) if available; fallback to 0-arg scan if needed.
    if (Array.isArray(candidateUris) && candidateUris.length > 0 && getDiags.length >= 1) {
      const mergedRaw = [];
      for (const uri of candidateUris) {
        const res = getDiags.call(this.vscode.languages, uri);
        if (Array.isArray(res)) {
          for (const d of res) mergedRaw.push(d);
        }
      }
      return mergedRaw;
    }

    const allEntries = getDiags.call(this.vscode.languages);
    if (!Array.isArray(allEntries)) return [];
    const collected = [];
    for (const entry of allEntries) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [uri, list] = entry;
      const mapped = resolveMappedFileId(this.workspaceRoot, this.fileIndex, this.fileLowerIndex, uri);
      if (mapped === fileId && Array.isArray(list)) {
        for (const d of list) collected.push(d);
      }
    }
    return collected;
  }

  /**
   * Flush coalesced editor and debugger diagnostic deltas if scanId still matches.
   * @param {number} [expectedScanId]
   */
  flushPending(expectedScanId = this.activeScanId) {
    if (!this.panelActive || expectedScanId !== this.activeScanId) {
      return null;
    }

    const changedFileIds = new Set(this.pendingChangedFiles);
    const urisSnapshot = new Map(this.pendingUriByFile);
    const debugDirty = this.pendingDebugRefresh;

    this.pendingChangedFiles.clear();
    this.pendingUriByFile.clear();
    this.pendingDebugRefresh = false;

    for (const fileId of changedFileIds) {
      const file = this.fileIndex.get(fileId);
      if (!file || this._isFileDisabled(file)) {
        this.editorByFile.delete(fileId);
        continue;
      }
      const raw = this._readRawDiagnosticsForFile(fileId, urisSnapshot.get(fileId));
      const norm = normalizeVsCodeDiagnostics(file, raw, MAX_DIAGNOSTICS_PER_FILE, {
        staleScope: this._isFileScopeStale(fileId, file),
        hierarchyDefs: this.defsByFile.get(fileId),
      });
      if (norm.length > 0) {
        this.editorByFile.set(fileId, norm);
      } else {
        this.editorByFile.delete(fileId);
      }
    }

    const debugByFile = this._buildDebugDiagnosticsByFile();
    const candidateFiles = new Set(changedFileIds);
    if (debugDirty) {
      for (const fileId of this.fileIndex.keys()) {
        candidateFiles.add(fileId);
      }
    }

    const changedFiles = {};
    let hasFileDiff = false;
    for (const fileId of candidateFiles) {
      if (!this.fileIndex.has(fileId)) continue;
      const merged = this._buildMergedForFile(fileId, debugByFile);
      const nextSig = diagnosticListSignature(merged);
      const prevSig = this.lastSentSigByFile.get(fileId) || "";
      if (nextSig !== prevSig) {
        this.lastSentSigByFile.set(fileId, nextSig);
        changedFiles[fileId] = merged;
        hasFileDiff = true;
      }
    }

    const fullMerged = this._buildAllMergedDiagnostics();
    const nextMetaSig = JSON.stringify(fullMerged.diagnosticsMeta);
    const metaChanged = nextMetaSig !== this.lastSentMetaSig;
    this.lastSentMetaSig = nextMetaSig;

    if (!hasFileDiff && !metaChanged) {
      return null;
    }

    const patch = {
      type: "diagnosticsPatch",
      changedFiles,
      diagnosticsMeta: fullMerged.diagnosticsMeta,
    };
    if (typeof this.onPatch === "function") {
      this.onPatch(patch);
    }
    return patch;
  }

  _getOrCreateSessionState(session) {
    const sessionId = session && session.id ? String(session.id) : "default";
    let st = this.debugSessions.get(sessionId);
    if (!st) {
      st = {
        sessionId,
        sessionType: session && session.type ? String(session.type) : "debugpy",
        session: session && typeof session.customRequest === "function" ? session : null,
        epoch: 0,
        pendingRequests: new Map(),
        exceptionsByThread: new Map(),
        stopCandidatesByThread: new Map(),
      };
      this.debugSessions.set(sessionId, st);
    } else if (session && typeof session.customRequest === "function" && !st.session) {
      st.session = session;
    }
    return st;
  }

  _extractLocalScopeRef(scopes) {
    if (!Array.isArray(scopes)) return null;
    const local = scopes.find(
      (s) => s && Number.isInteger(s.variablesReference) && s.variablesReference > 0 &&
        (s.presentationHint === "locals" || String(s.name || "").trim().toLowerCase() === "local" || String(s.name || "").trim().toLowerCase() === "locals")
    );
    return local ? local.variablesReference : null;
  }

  _extractThrownExceptionFromVariables(variables) {
    if (!Array.isArray(variables)) return null;
    for (const v of variables) {
      if (!v || typeof v.name !== "string") continue;
      const m = v.name.trim().match(/^Thrown exception(?:\s+([A-Za-z0-9_.$]+))?$/i);
      if (!m) continue;
      const fqn = m[1] ? m[1].trim() : "";
      const rawType = sanitizeBoundedText(v.type, 80);
      const shortFromFqn = fqn ? fqn.split(/[.$]/).filter(Boolean).pop() : "";
      const exceptionId = rawType || shortFromFqn || "Exception";
      const excMessage = sanitizeBoundedText(v.value, 240) || fqn || exceptionId;
      return { exceptionId, excMessage };
    }
    return null;
  }

  _promoteStopCandidate(st, targetState) {
    if (!st || !targetState) return;
    if (st.stopCandidatesByThread.get(targetState.threadId) === targetState) {
      st.stopCandidatesByThread.delete(targetState.threadId);
    }
    st.exceptionsByThread.set(targetState.threadId, targetState);
  }

  _applyVariablesExceptionEvidence(st, targetState, variables) {
    const thrown = this._extractThrownExceptionFromVariables(variables);
    if (!thrown) return false;
    const alreadyConfirmed = st.exceptionsByThread.get(targetState.threadId) === targetState &&
      Boolean(targetState.exceptionId) &&
      Boolean(targetState.excMessage);
    targetState.exceptionId = targetState.exceptionId || thrown.exceptionId;
    targetState.excMessage = targetState.excMessage || thrown.excMessage;
    this._promoteStopCandidate(st, targetState);
    if (!alreadyConfirmed && this.panelActive && targetState.fileId) {
      this._scheduleDebugRefresh();
    }
    return !alreadyConfirmed;
  }

  _probeJavaStopException(st, targetState) {
    if (!this.panelActive || !st || !targetState || targetState.probedVars) return;
    if (!st.session || typeof st.session.customRequest !== "function") return;
    if (!targetState.fileId || targetState.topFrameId == null) return;
    if (this._isDebugAdapterDisabled(st.sessionType)) return;

    targetState.probedVars = true;
    const expectedEpoch = targetState.epoch;
    const topFrameId = targetState.topFrameId;

    const isStale = () =>
      !this.panelActive ||
      this.debugSessions.get(st.sessionId) !== st ||
      st.epoch !== expectedEpoch ||
      targetState.epoch !== expectedEpoch;

    (async () => {
      try {
        let localRef = targetState.localScopeRefs && targetState.localScopeRefs.size > 0
          ? targetState.localScopeRefs.values().next().value
          : null;
        if (!localRef) {
          const scRes = await st.session.customRequest("scopes", { frameId: topFrameId });
          if (isStale()) return;
          localRef = this._extractLocalScopeRef(scRes && scRes.scopes);
          if (localRef) {
            targetState.localScopeRefs.add(localRef);
          }
        }
        if (!localRef || isStale()) return;
        const varRes = await st.session.customRequest("variables", { variablesReference: localRef });
        if (isStale()) return;
        this._applyVariablesExceptionEvidence(st, targetState, varRes && varRes.variables);
      } catch (_) {}
    })();
  }

  _scheduleDebugRefresh() {
    if (!this.panelActive) return;
    this.pendingDebugRefresh = true;
    this._scheduleFlush();
  }

  /**
   * Clear all tracked state for a terminated/stopped debug session.
   * @param {string} sessionId
   */
  clearDebugSession(sessionId) {
    const id = sessionId ? String(sessionId) : "";
    if (!id) return;
    const st = this.debugSessions.get(id);
    if (!st) return;
    const hadExceptions = st.exceptionsByThread.size > 0;
    st.session = null;
    st.stopCandidatesByThread.clear();
    this.debugSessions.delete(id);
    if (hadExceptions || this.panelActive) {
      this._scheduleDebugRefresh();
    }
  }

  /**
   * Create a passive DAP tracker for debugpy or legacy python debug sessions.
   * Never requests variables/scopes/output, never writes to storage/logs,
   * and never starts/controls execution.
   *
   * @param {object} session
   * @returns {object}
   */
  createTrackerForSession(session) {
    const self = this;
    const sessionId = session && session.id ? String(session.id) : "default";
    const sessionType = session && session.type ? String(session.type) : "debugpy";
    if (this._isDebugAdapterDisabled(sessionType)) {
      return {};
    }
    this._getOrCreateSessionState(session);

    return {
      onWillReceiveMessage(message) {
        if (!message || message.type !== "request" || message.seq == null) return;
        const cmd = message.command;
        if (
          cmd === "stackTrace" ||
          cmd === "exceptionInfo" ||
          cmd === "scopes" ||
          cmd === "variables" ||
          cmd === "continue" ||
          cmd === "next" ||
          cmd === "stepIn" ||
          cmd === "stepOut" ||
          cmd === "stepBack" ||
          cmd === "reverseContinue"
        ) {
          const st = self._getOrCreateSessionState(session);
          if (st.pendingRequests.size >= MAX_PENDING_REQUESTS_PER_SESSION) {
            const firstKey = st.pendingRequests.keys().next().value;
            if (firstKey !== undefined) st.pendingRequests.delete(firstKey);
          }
          const args = message.arguments || {};
          st.pendingRequests.set(message.seq, {
            command: cmd,
            threadId: args.threadId != null ? args.threadId : null,
            frameId: args.frameId != null ? args.frameId : null,
            variablesReference: args.variablesReference != null ? args.variablesReference : null,
            epoch: st.epoch,
          });
        }
      },

      onDidSendMessage(message) {
        if (!message || typeof message !== "object") return;
        const st = self._getOrCreateSessionState(session);

        if (message.type === "event") {
          const ev = message.event;
          const body = message.body || {};

          if (ev === "stopped") {
            st.epoch += 1;
            const reason = String(body.reason || "").toLowerCase();
            const threadKey = body.threadId != null ? body.threadId : "default";
            const isJavaAdapter = classifyDebugAdapter(st.sessionType).family === "java";

            const makeStopEntry = () => ({
              epoch: st.epoch,
              threadId: threadKey,
              description: sanitizeBoundedText(body.description, 200),
              text: sanitizeBoundedText(body.text, 240),
              exceptionId: "",
              excMessage: "",
              rawPath: "",
              fileId: null,
              line: 1,
              column: 1,
              frameName: "",
              candidateFrames: [],
              topFrameId: null,
              localScopeRefs: new Set(),
              probedVars: false,
            });

            if (reason === "exception") {
              st.stopCandidatesByThread.delete(threadKey);
              st.exceptionsByThread.set(threadKey, makeStopEntry());
            } else {
              const removed = body.allThreadsStopped
                ? st.exceptionsByThread.size > 0
                : st.exceptionsByThread.has(threadKey);
              if (body.allThreadsStopped) {
                st.exceptionsByThread.clear();
                st.stopCandidatesByThread.clear();
              } else {
                st.exceptionsByThread.delete(threadKey);
                st.stopCandidatesByThread.delete(threadKey);
              }
              if (reason === "breakpoint" && isJavaAdapter) {
                // Oracle jdk DAP reports uncaught/caught exceptions with reason="breakpoint";
                // hold as unconfirmed candidate until exceptionInfo or top-frame "Thrown exception ..." proves it.
                st.stopCandidatesByThread.set(threadKey, makeStopEntry());
              }
              if (removed) {
                self._scheduleDebugRefresh();
              }
            }
            return;
          }

          if (ev === "continued") {
            st.epoch += 1;
            const hadAny = st.exceptionsByThread.size > 0;
            if (body.allThreadsContinued !== false || body.threadId == null) {
              st.exceptionsByThread.clear();
              st.stopCandidatesByThread.clear();
            } else {
              st.exceptionsByThread.delete(body.threadId);
              st.stopCandidatesByThread.delete(body.threadId);
            }
            if (hadAny) {
              self._scheduleDebugRefresh();
            }
            return;
          }

          if (ev === "terminated" || ev === "exited") {
            st.epoch += 1;
            const hadAny = st.exceptionsByThread.size > 0;
            st.exceptionsByThread.clear();
            st.stopCandidatesByThread.clear();
            st.pendingRequests.clear();
            if (hadAny) {
              self._scheduleDebugRefresh();
            }
            return;
          }
          return;
        }

        if (message.type === "response") {
          const req = message.request_seq != null ? st.pendingRequests.get(message.request_seq) : null;
          if (message.request_seq != null) {
            st.pendingRequests.delete(message.request_seq);
          }

          const cmd = message.command;
          if (
            (cmd === "continue" ||
              cmd === "next" ||
              cmd === "stepIn" ||
              cmd === "stepOut" ||
              cmd === "stepBack" ||
              cmd === "reverseContinue" ||
              cmd === "restart" ||
              cmd === "terminate" ||
              cmd === "disconnect") &&
            message.success !== false
          ) {
            st.epoch += 1;
            const targetThread = req && req.threadId != null ? req.threadId : null;
            const allContinued =
              cmd === "restart" ||
              cmd === "terminate" ||
              cmd === "disconnect" ||
              (message.body && message.body.allThreadsContinued !== false && targetThread == null);
            if (allContinued || targetThread == null) {
              const hadAny = st.exceptionsByThread.size > 0;
              st.exceptionsByThread.clear();
              st.stopCandidatesByThread.clear();
              if (hadAny) {
                self._scheduleDebugRefresh();
              }
            } else {
              st.stopCandidatesByThread.delete(targetThread);
              if (st.exceptionsByThread.has(targetThread)) {
                st.exceptionsByThread.delete(targetThread);
                self._scheduleDebugRefresh();
              }
            }
            return;
          }

          if (!req || message.success === false || req.epoch !== st.epoch) {
            return;
          }

          const findStopEntry = () => {
            if (req.command === "scopes" && req.frameId != null) {
              for (const c of st.exceptionsByThread.values()) {
                if (c.epoch === req.epoch && c.topFrameId === req.frameId) return { entry: c, confirmed: true };
              }
              for (const c of st.stopCandidatesByThread.values()) {
                if (c.epoch === req.epoch && c.topFrameId === req.frameId) return { entry: c, confirmed: false };
              }
              return null;
            }
            if (req.command === "variables" && req.variablesReference != null) {
              for (const c of st.exceptionsByThread.values()) {
                if (c.epoch === req.epoch && c.localScopeRefs?.has(req.variablesReference)) return { entry: c, confirmed: true };
              }
              for (const c of st.stopCandidatesByThread.values()) {
                if (c.epoch === req.epoch && c.localScopeRefs?.has(req.variablesReference)) return { entry: c, confirmed: false };
              }
              return null;
            }
            if (req.threadId != null) {
              if (st.exceptionsByThread.has(req.threadId)) return { entry: st.exceptionsByThread.get(req.threadId), confirmed: true };
              if (st.stopCandidatesByThread.has(req.threadId)) return { entry: st.stopCandidatesByThread.get(req.threadId), confirmed: false };
              return null;
            }
            if (st.exceptionsByThread.size === 1 && st.stopCandidatesByThread.size === 0) {
              return { entry: st.exceptionsByThread.values().next().value, confirmed: true };
            }
            if (st.stopCandidatesByThread.size === 1 && st.exceptionsByThread.size === 0) {
              return { entry: st.stopCandidatesByThread.values().next().value, confirmed: false };
            }
            return null;
          };

          const found = findStopEntry();
          const exc = found ? found.entry : null;
          if (!exc || exc.epoch !== req.epoch) {
            return;
          }

          if (req.command === "stackTrace") {
            const frames = message.body && Array.isArray(message.body.stackFrames) ? message.body.stackFrames : [];
            if (frames.length > 0 && frames[0] && frames[0].id != null) {
              exc.topFrameId = frames[0].id;
            }
            const candidates = [];
            for (const frame of frames) {
              const rawPath = frame && frame.source && frame.source.path ? String(frame.source.path) : "";
              if (!rawPath) continue;
              const line = Number.isInteger(frame.line) && frame.line >= 1 ? frame.line : 1;
              const column = Number.isInteger(frame.column) && frame.column >= 1 ? frame.column : 1;
              const frameName = sanitizeBoundedText(frame.name, 80);
              if (candidates.length < 24) {
                candidates.push({ rawPath, line, column, frameName });
              }
              if (self.panelActive && !exc.fileId) {
                const mapped = resolveMappedFileId(self.workspaceRoot, self.fileIndex, self.fileLowerIndex, rawPath);
                if (mapped) {
                  exc.rawPath = rawPath;
                  exc.fileId = mapped;
                  exc.line = line;
                  exc.column = column;
                  exc.frameName = frameName;
                } else {
                  const sm = resolveSourceMapLocation(self.workspaceRoot, self.fileIndex, self.fileLowerIndex, rawPath, line, column);
                  if (sm) {
                    exc.rawPath = sm.rawPath;
                    exc.fileId = sm.fileId;
                    exc.line = sm.line;
                    exc.column = sm.column;
                    exc.frameName = frameName;
                  }
                }
              }
            }
            exc.candidateFrames = candidates;
            if (found.confirmed) {
              if (self.panelActive && exc.fileId) {
                self._scheduleDebugRefresh();
              }
            } else if (self.panelActive && exc.fileId && classifyDebugAdapter(st.sessionType).family === "java") {
              self._probeJavaStopException(st, exc);
            }
            return;
          }

          if (req.command === "exceptionInfo") {
            const body = message.body || {};
            const exceptionId = sanitizeBoundedText(body.exceptionId, 80);
            const typeName = sanitizeBoundedText(body.details && body.details.typeName, 80);
            const desc = sanitizeBoundedText(body.description || (body.details && body.details.message), 240);
            const resolvedId = exceptionId || typeName;
            if (!resolvedId && !desc) return;
            exc.exceptionId = resolvedId || exc.exceptionId;
            exc.excMessage = desc || exc.excMessage;
            if (!found.confirmed) {
              self._promoteStopCandidate(st, exc);
            }
            if (self.panelActive && exc.fileId) {
              self._scheduleDebugRefresh();
            }
            return;
          }

          if (req.command === "scopes") {
            const localRef = self._extractLocalScopeRef(message.body && message.body.scopes);
            if (localRef) {
              exc.localScopeRefs.add(localRef);
            }
            return;
          }

          if (req.command === "variables") {
            self._applyVariablesExceptionEvidence(st, exc, message.body && message.body.variables);
          }
        }
      },

      onWillStopSession() {
        self.clearDebugSession(sessionId);
      },

      onError() {
        self.clearDebugSession(sessionId);
      },

      onExit() {
        self.clearDebugSession(sessionId);
      },
    };
  }
}

module.exports = {
  LiveDiagnosticsManager,
  MAX_DIAGNOSTICS_PER_FILE,
  normalizeVsCodeDiagnostics,
  resolveEnclosingOrigin,
  resolveMappedFileId,
  sanitizeBoundedText,
};
