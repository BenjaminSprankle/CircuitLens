const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { normalizeFsKey, uriToFsPath } = require("./providerRuntime");

const DEFAULT_MAX_FILE_ENTRIES = 1200;
const DEFAULT_MAX_CONFIG_ENTRIES = 64;
const DEFAULT_MAX_GRAPH_ENTRIES = 8;

const CONFIG_BASENAMES = new Set([
  ".circuitlens.json",
  "circuitlens.config.json",
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "firebase.json",
  "netlify.toml",
  "cmakelists.txt",
  "setup.py",
  "pyproject.toml",
  "meson.build",
  "binding.gyp",
  "application.properties",
  "application.yml",
  "application.yaml",
]);

function isConfigFilePath(fsPath) {
  const base = path.basename(String(fsPath || "")).toLowerCase();
  return CONFIG_BASENAMES.has(base) || base.startsWith("vite.config.");
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, val, maxEntries, onEvict) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
      if (typeof onEvict === "function") onEvict(oldest);
    }
  }
  map.set(key, val);
}

/**
 * Bounded LRU cache for incremental file parses, workspace configs, and unmodified subgraphs.
 */
class WorkspaceIncrementalCache {
  constructor(options = {}) {
    this.maxFileEntries =
      Number.isInteger(options.maxFileEntries) && options.maxFileEntries > 0
        ? options.maxFileEntries
        : DEFAULT_MAX_FILE_ENTRIES;
    this.maxConfigEntries =
      Number.isInteger(options.maxConfigEntries) && options.maxConfigEntries > 0
        ? options.maxConfigEntries
        : DEFAULT_MAX_CONFIG_ENTRIES;
    this.maxGraphEntries =
      Number.isInteger(options.maxGraphEntries) && options.maxGraphEntries > 0
        ? options.maxGraphEntries
        : DEFAULT_MAX_GRAPH_ENTRIES;

    this.fileCache = new Map(); // `${kind}:${normPath}` -> { versionKey, optKey, parsed, lines, oversized }
    this.fileKeysByUri = new Map(); // normPath -> Set<cacheKey>
    this.configCache = new Map(); // `${kind}:${rootKey}:${optKey}` -> value
    this.pyGraphCache = new Map(); // fingerprint -> cloned baseline pyGraph

    this.stats = {
      fileHits: 0,
      fileMisses: 0,
      fileEvictions: 0,
      configHits: 0,
      configMisses: 0,
      pyGraphHits: 0,
      pyGraphMisses: 0,
      invalidations: 0,
    };
  }

  getOpenDocument(absPath, vscode) {
    try {
      const docs = vscode?.workspace?.textDocuments;
      if (!Array.isArray(docs) || docs.length === 0) return null;
      const targetKey = normalizeFsKey(absPath);
      return (
        docs.find((d) => d?.uri?.scheme === "file" && normalizeFsKey(uriToFsPath(d.uri)) === targetKey) ||
        null
      );
    } catch (_) {
      return null;
    }
  }

  getFileVersion(absPath, vscode = null, preStat = null) {
    const openDoc = this.getOpenDocument(absPath, vscode);
    if (openDoc && openDoc.isDirty && typeof openDoc.getText === "function") {
      const text = openDoc.getText();
      const sha = crypto.createHash("sha1").update(text).digest("hex").slice(0, 12);
      return { versionKey: `dirty:${openDoc.version ?? 0}:${sha}`, dirtyText: text };
    }
    try {
      const st = preStat || fs.lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      return { versionKey: `fs:${Math.trunc(st.mtimeMs)}:${st.size}`, dirtyText: null, stat: st };
    } catch (_) {
      return null;
    }
  }

  getParsedFile(kind, absPath, optKey, { vscode = null, maxReadBytes = 2 * 1024 * 1024, parseFn }) {
    const uriKey = normalizeFsKey(absPath);
    if (!uriKey || typeof parseFn !== "function") return null;

    let st;
    try {
      st = fs.lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
    } catch (_) {
      return null;
    }

    const verInfo = this.getFileVersion(absPath, vscode, st);
    if (!verInfo) return null;

    const oversized = verInfo.dirtyText !== null
      ? Buffer.byteLength(verInfo.dirtyText, "utf8") > maxReadBytes
      : st.size > maxReadBytes;

    const cacheKey = `${kind}:${uriKey}`;
    const cached = lruGet(this.fileCache, cacheKey);
    if (
      cached &&
      cached.versionKey === verInfo.versionKey &&
      cached.optKey === optKey &&
      cached.oversized === oversized
    ) {
      this.stats.fileHits += 1;
      return {
        parsed: cached.parsed,
        lines: cached.lines,
        oversized: cached.oversized,
        fromCache: true,
      };
    }

    this.stats.fileMisses += 1;
    let text = "";
    if (!oversized) {
      try {
        text = verInfo.dirtyText !== null ? verInfo.dirtyText : fs.readFileSync(absPath, "utf8");
      } catch (_) {
        return null;
      }
    }

    const parsed = parseFn(text, oversized);
    const lines = text ? text.split(/\r?\n/) : [];
    const entry = { versionKey: verInfo.versionKey, optKey, parsed, lines, oversized };

    lruSet(this.fileCache, cacheKey, entry, this.maxFileEntries, (evictedKey) => {
      this.stats.fileEvictions += 1;
      const sep = evictedKey.indexOf(":");
      const evUri = sep !== -1 ? evictedKey.slice(sep + 1) : "";
      if (evUri && this.fileKeysByUri.has(evUri)) {
        const s = this.fileKeysByUri.get(evUri);
        s.delete(evictedKey);
        if (s.size === 0) this.fileKeysByUri.delete(evUri);
      }
    });
    if (!this.fileKeysByUri.has(uriKey)) this.fileKeysByUri.set(uriKey, new Set());
    this.fileKeysByUri.get(uriKey).add(cacheKey);

    return { parsed, lines, oversized, fromCache: false };
  }

  getConfigCached(kind, workspaceRoot, optKey, computeFn) {
    const cacheKey = `${kind}:${normalizeFsKey(workspaceRoot)}:${optKey}`;
    const hit = lruGet(this.configCache, cacheKey);
    if (hit !== undefined) {
      this.stats.configHits += 1;
      return hit;
    }
    this.stats.configMisses += 1;
    const val = computeFn();
    lruSet(this.configCache, cacheKey, val, this.maxConfigEntries);
    return val;
  }

  buildPythonFingerprint(workspaceRoot, pyFiles, options = {}) {
    if (!Array.isArray(pyFiles) || pyFiles.length === 0) return null;
    const parts = [
      normalizeFsKey(workspaceRoot),
      String(options.pythonPath || ""),
      String(options.maxFiles || ""),
      String(Boolean(options.truncated)),
      String(options.totalDiscoveredFiles || pyFiles.length),
    ];
    for (const rel of pyFiles) {
      const abs = path.join(workspaceRoot, rel);
      const v = this.getFileVersion(abs, options.vscode || null);
      if (!v) return null;
      parts.push(`${rel}=${v.versionKey}`);
    }
    return crypto.createHash("sha1").update(parts.join("\n")).digest("hex");
  }

  getCachedPythonGraph(fingerprint) {
    if (!fingerprint) {
      this.stats.pyGraphMisses += 1;
      return null;
    }
    const cached = lruGet(this.pyGraphCache, fingerprint);
    if (!cached) {
      this.stats.pyGraphMisses += 1;
      return null;
    }
    this.stats.pyGraphHits += 1;
    return typeof structuredClone === "function" ? structuredClone(cached) : JSON.parse(JSON.stringify(cached));
  }

  setCachedPythonGraph(fingerprint, pyGraph) {
    if (!fingerprint || !pyGraph || pyGraph.error || pyGraph.partialFailure) return;
    // Only cache complete non-truncated clean full/summary baseline graphs before provider enrichment/cross-lang mutation
    const snapshot = typeof structuredClone === "function" ? structuredClone(pyGraph) : JSON.parse(JSON.stringify(pyGraph));
    lruSet(this.pyGraphCache, fingerprint, snapshot, this.maxGraphEntries);
  }

  invalidateUri(uriOrPath) {
    const fsPath = typeof uriOrPath === "string" ? uriOrPath : uriToFsPath(uriOrPath);
    const uriKey = normalizeFsKey(fsPath);
    if (!uriKey) return;
    this.stats.invalidations += 1;
    const keys = this.fileKeysByUri.get(uriKey);
    if (keys) {
      for (const k of keys) this.fileCache.delete(k);
      this.fileKeysByUri.delete(uriKey);
    }
    if (isConfigFilePath(fsPath)) {
      this.configCache.clear();
    }
    if (fsPath.toLowerCase().endsWith(".py")) {
      this.pyGraphCache.clear();
    }
  }

  invalidateConfig() {
    this.stats.invalidations += 1;
    this.configCache.clear();
  }

  invalidateAll() {
    this.stats.invalidations += 1;
    this.fileCache.clear();
    this.fileKeysByUri.clear();
    this.configCache.clear();
    this.pyGraphCache.clear();
  }
}

module.exports = {
  DEFAULT_MAX_FILE_ENTRIES,
  DEFAULT_MAX_CONFIG_ENTRIES,
  DEFAULT_MAX_GRAPH_ENTRIES,
  WorkspaceIncrementalCache,
  isConfigFilePath,
};
