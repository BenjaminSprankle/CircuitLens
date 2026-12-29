const fs = require("fs");
const path = require("path");
const {
  CANONICAL_LANGUAGES,
  detectMatchingExtensions,
  getLanguageAdapter,
} = require("./languageAdapters");

const DEFAULT_MAX_CACHE_ENTRIES = 1200;
const DEFAULT_CALL_TIMEOUT_MS = 2500;
const DEFAULT_PROBE_WAIT_MS = 4500;
const DEFAULT_SAMPLE_READ_BYTES = 16384;

function normalizeFsKey(fsPath) {
  if (!fsPath) return "";
  const resolved = path.resolve(String(fsPath));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function uriToFsPath(uri) {
  if (!uri) return "";
  if (typeof uri === "string") return uri;
  if (uri.scheme && uri.scheme !== "file") return "";
  if (typeof uri.fsPath === "string" && uri.fsPath) return uri.fsPath;
  if (typeof uri.path === "string" && uri.path) {
    return /^\/[a-zA-Z]:\//.test(uri.path) ? uri.path.slice(1) : uri.path;
  }
  return "";
}

function isFullVsCodeHost(vscode) {
  return Boolean(
    vscode &&
      vscode.languages &&
      vscode.extensions &&
      vscode.commands &&
      typeof vscode.commands.executeCommand === "function"
  );
}

function readSampleHead(vscode, absPath, maxBytes = DEFAULT_SAMPLE_READ_BYTES) {
  try {
    const docs = vscode?.workspace?.textDocuments;
    if (Array.isArray(docs)) {
      const targetKey = normalizeFsKey(absPath);
      const openDoc = docs.find(
        (d) => d?.uri?.scheme === "file" && normalizeFsKey(uriToFsPath(d.uri)) === targetKey
      );
      if (openDoc && typeof openDoc.getText === "function") {
        return openDoc.getText().slice(0, maxBytes);
      }
    }
  } catch (_) {}
  let fd = null;
  try {
    fd = fs.openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytes).toString("utf8");
  } catch (_) {
    return "";
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch (_) {}
  }
}

class ProviderRuntime {
  constructor(options = {}) {
    this.vscode = options.vscode || null;
    this.maxCacheEntries =
      Number.isInteger(options.maxCacheEntries) && options.maxCacheEntries > 0
        ? options.maxCacheEntries
        : DEFAULT_MAX_CACHE_ENTRIES;
    this.defaultCallTimeoutMs =
      Number.isInteger(options.callTimeoutMs) && options.callTimeoutMs > 0
        ? options.callTimeoutMs
        : DEFAULT_CALL_TIMEOUT_MS;
    this.cache = new Map();
    this.cacheKeysByUri = new Map();
    this.cacheDepsByUri = new Map();
    this.inFlight = new Map();
    this.generation = 0;
    this.readinessCache = new Map();
    this.stats = {
      calls: 0,
      cacheHits: 0,
      readinessHits: 0,
      dedupHits: 0,
      timeouts: 0,
      errors: 0,
      invalidations: 0,
    };
  }

  setVsCode(vscode) {
    if (this.vscode !== vscode) {
      this.vscode = vscode || null;
      this.invalidateAll();
    }
  }

  isStrictReadinessEnabled(options = {}) {
    if (options.enforceProviderReadiness === false) return false;
    if (options.enforceProviderReadiness === true) return Boolean(this.vscode);
    return isFullVsCodeHost(this.vscode);
  }

  getDocVersionKey(fsPath) {
    const targetKey = normalizeFsKey(fsPath);
    if (!targetKey) return "none";
    try {
      const docs = this.vscode?.workspace?.textDocuments;
      if (Array.isArray(docs)) {
        const openDoc = docs.find(
          (d) => d?.uri?.scheme === "file" && normalizeFsKey(uriToFsPath(d.uri)) === targetKey
        );
        if (openDoc && Number.isInteger(openDoc.version)) {
          return `doc:${openDoc.version}${openDoc.isDirty ? ":dirty" : ""}`;
        }
      }
    } catch (_) {}
    try {
      const st = fs.statSync(fsPath);
      return `fs:${Math.trunc(st.mtimeMs)}:${st.size}`;
    } catch (_) {
      return "missing";
    }
  }

  makeUri(fsPath) {
    return this.vscode?.Uri?.file
      ? this.vscode.Uri.file(fsPath)
      : { scheme: "file", fsPath, path: String(fsPath).replace(/\\/g, "/") };
  }

  makePosition(line0, char0) {
    return this.vscode?.Position
      ? new this.vscode.Position(line0, char0)
      : { line: line0, character: char0 };
  }

  _extractDepUris(value, sourceUriKey) {
    const deps = new Set();
    if (!Array.isArray(value)) return deps;
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const candUris = [item.uri, item.targetUri, item.to?.uri, item.from?.uri];
      for (const u of candUris) {
        const fsPath = uriToFsPath(u);
        if (!fsPath) continue;
        const k = normalizeFsKey(fsPath);
        if (k && k !== sourceUriKey) deps.add(k);
      }
    }
    return deps;
  }

  _deleteCacheKey(cacheKey) {
    const entry = this.cache.get(cacheKey);
    if (!entry) return;
    this.cache.delete(cacheKey);
    if (entry.uriKey && this.cacheKeysByUri.has(entry.uriKey)) {
      const s = this.cacheKeysByUri.get(entry.uriKey);
      s.delete(cacheKey);
      if (s.size === 0) this.cacheKeysByUri.delete(entry.uriKey);
    }
    if (entry.depUris) {
      for (const depKey of entry.depUris) {
        const ds = this.cacheDepsByUri.get(depKey);
        if (ds) {
          ds.delete(cacheKey);
          if (ds.size === 0) this.cacheDepsByUri.delete(depKey);
        }
      }
    }
  }

  _setCacheEntry(cacheKey, uriKey, value) {
    if (this.cache.has(cacheKey)) {
      this._deleteCacheKey(cacheKey);
    } else if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this._deleteCacheKey(oldest);
      }
    }
    const depUris = this._extractDepUris(value, uriKey);
    this.cache.set(cacheKey, { value, uriKey, depUris });
    if (uriKey) {
      if (!this.cacheKeysByUri.has(uriKey)) this.cacheKeysByUri.set(uriKey, new Set());
      this.cacheKeysByUri.get(uriKey).add(cacheKey);
    }
    for (const depKey of depUris) {
      if (!this.cacheDepsByUri.has(depKey)) this.cacheDepsByUri.set(depKey, new Set());
      this.cacheDepsByUri.get(depKey).add(cacheKey);
    }
  }

  invalidateWorkspace(root) {
    const base = normalizeFsKey(root);
    if (!base) return;
    this.generation += 1;
    this.inFlight.clear();
    for (const [uriKey, keys] of Array.from(this.cacheKeysByUri.entries())) {
      const rel = path.relative(base, uriKey);
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
        for (const key of Array.from(keys)) this._deleteCacheKey(key);
      }
    }
    this.readinessCache.clear();
  }

  invalidateUri(uriOrPath) {
    const fsPath = typeof uriOrPath === "string" ? uriOrPath : uriToFsPath(uriOrPath);
    const uriKey = normalizeFsKey(fsPath);
    if (!uriKey) return;
    this.stats.invalidations += 1;
    this.generation += 1;
    this.inFlight.clear();
    const keys = this.cacheKeysByUri.get(uriKey);
    if (keys) {
      for (const k of Array.from(keys)) this._deleteCacheKey(k);
    }
    const revKeys = this.cacheDepsByUri.get(uriKey);
    if (revKeys) {
      for (const k of Array.from(revKeys)) this._deleteCacheKey(k);
    }
    this.readinessCache.clear();
  }

  invalidateReadiness(lang = null) {
    this.stats.invalidations += 1;
    if (lang) {
      for (const k of Array.from(this.readinessCache.keys())) {
        if (k === lang || k.startsWith(`${lang}:`)) this.readinessCache.delete(k);
      }
    } else {
      this.readinessCache.clear();
    }
  }

  invalidateAll() {
    this.generation += 1;
    this.inFlight.clear();
    this.stats.invalidations += 1;
    this.cache.clear();
    this.cacheKeysByUri.clear();
    this.cacheDepsByUri.clear();
    this.readinessCache.clear();
  }

  orderFilesByActive(relFiles, activeFileRel = null) {
    const list = Array.isArray(relFiles) ? relFiles.slice() : [];
    if (list.length <= 1) return list;
    const openSet = new Set();
    const visibleSet = new Set();
    try {
      for (const ed of this.vscode?.window?.visibleTextEditors || []) {
        const p = normalizeFsKey(uriToFsPath(ed?.document?.uri));
        if (p) visibleSet.add(p);
      }
      for (const doc of this.vscode?.workspace?.textDocuments || []) {
        const p = normalizeFsKey(uriToFsPath(doc?.uri));
        if (p) openSet.add(p);
      }
    } catch (_) {}

    const normActive = typeof activeFileRel === "string" ? activeFileRel.replace(/\\/g, "/") : null;
    const rank = (rel) => {
      if (normActive && rel === normActive) return 0;
      const suffix = "/" + rel.toLowerCase();
      for (const vp of visibleSet) {
        if (vp.endsWith(suffix) || vp === rel.toLowerCase()) return 1;
      }
      for (const op of openSet) {
        if (op.endsWith(suffix) || op === rel.toLowerCase()) return 2;
      }
      return 3;
    };

    return list.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
  }

  async execCommand(command, args = [], options = {}) {
    if (!this.vscode?.commands?.executeCommand) {
      return { ok: false, unavailable: true, result: null, error: "VS Code commands unavailable" };
    }
    const timeoutMs =
      Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : this.defaultCallTimeoutMs;
    const cacheable = options.cacheable !== false;
    const fsPath = options.fsPath || uriToFsPath(args[0]);
    const uriKey = normalizeFsKey(fsPath);
    const cacheKey = cacheable && options.cacheKey ? String(options.cacheKey) : null;

    if (cacheKey && this.cache.has(cacheKey)) {
      const hit = this.cache.get(cacheKey);
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, hit);
      this.stats.cacheHits += 1;
      return { ok: true, fromCache: true, result: hit.value };
    }

    if (cacheKey && this.inFlight.has(cacheKey)) {
      this.stats.dedupHits += 1;
      return this.inFlight.get(cacheKey);
    }

    const generation = this.generation;
    const run = (async () => {
      this.stats.calls += 1;
      let timer = null;
      try {
        const execPromise = Promise.resolve(this.vscode.commands.executeCommand(command, ...args));
        const res = await (timeoutMs > 0
          ? Promise.race([
              execPromise,
              new Promise((_, reject) => {
                timer = setTimeout(() => {
                  const err = new Error(`Provider call ${command} timed out after ${timeoutMs}ms`);
                  err.isTimeout = true;
                  reject(err);
                }, timeoutMs);
              }),
            ])
          : execPromise);
        if (timer) clearTimeout(timer);
        if (generation !== this.generation) return {ok:false, stale:true, result:null, error:"Source changed during provider request"};

        if (cacheKey && res !== undefined && (!Array.isArray(res) || res.length > 0 || options.cacheEmpty !== false)) {
          // Cache defined non-empty results (and empty arrays only when cacheEmpty !== false)
          this._setCacheEntry(cacheKey, uriKey, res);
        }
        return { ok: true, fromCache: false, result: res };
      } catch (err) {
        if (timer) clearTimeout(timer);
        if (err && err.isTimeout) this.stats.timeouts += 1;
        else this.stats.errors += 1;
        return {
          ok: false,
          timedOut: Boolean(err && err.isTimeout),
          result: null,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (cacheKey && generation === this.generation) this.inFlight.delete(cacheKey);
      }
    })();

    if (cacheKey) this.inFlight.set(cacheKey, run);
    return run;
  }

  async getDocumentSymbols(absPath, options = {}) {
    const uri = options.uri || this.makeUri(absPath);
    const ver = this.getDocVersionKey(absPath);
    const cacheKey = options.skipCache ? null : `sym:${normalizeFsKey(absPath)}:${ver}`;
    return this.execCommand("vscode.executeDocumentSymbolProvider", [uri], {
      ...options,
      fsPath: absPath,
      cacheKey,
      cacheEmpty: options.cacheEmpty ?? false,
      cacheable: !options.skipCache,
    });
  }

  async getDocumentLinks(absPath, options = {}) {
    const uri = options.uri || this.makeUri(absPath);
    const ver = this.getDocVersionKey(absPath);
    const resolveCount = Number.isInteger(options.linkResolveCount) ? options.linkResolveCount : 100;
    const cacheKey = options.skipCache ? null : `links:${normalizeFsKey(absPath)}:${ver}:${resolveCount}`;
    return this.execCommand("vscode.executeLinkProvider", [uri, resolveCount], {
      ...options,
      fsPath: absPath,
      cacheKey,
      cacheable: !options.skipCache,
    });
  }

  async getDefinitionLocations(absPath, line0, char0, options = {}) {
    const uri = options.uri || this.makeUri(absPath);
    const pos = this.makePosition(line0, char0);
    const ver = this.getDocVersionKey(absPath);
    const cacheKey = options.skipCache ? null : `def:${normalizeFsKey(absPath)}:${ver}:${line0}:${char0}`;
    return this.execCommand("vscode.executeDefinitionProvider", [uri, pos], {
      ...options,
      fsPath: absPath,
      cacheKey,
      cacheEmpty: options.cacheEmpty ?? false,
      cacheable: !options.skipCache,
    });
  }

  async getTypeDefinitionLocations(absPath, line0, char0, options = {}) {
    const uri = options.uri || this.makeUri(absPath);
    const pos = this.makePosition(line0, char0);
    const ver = this.getDocVersionKey(absPath);
    const cacheKey = options.skipCache ? null : `tdef:${normalizeFsKey(absPath)}:${ver}:${line0}:${char0}`;
    return this.execCommand("vscode.executeTypeDefinitionProvider", [uri, pos], {
      ...options,
      fsPath: absPath,
      cacheKey,
      cacheEmpty: options.cacheEmpty ?? false,
      cacheable: !options.skipCache,
    });
  }

  async getImplementationLocations(absPath, line0, char0, options = {}) {
    const uri = options.uri || this.makeUri(absPath);
    const pos = this.makePosition(line0, char0);
    const ver = this.getDocVersionKey(absPath);
    const cacheKey = options.skipCache ? null : `impl:${normalizeFsKey(absPath)}:${ver}:${line0}:${char0}`;
    return this.execCommand("vscode.executeImplementationProvider", [uri, pos], {
      ...options,
      fsPath: absPath,
      cacheKey,
      cacheEmpty: options.cacheEmpty ?? false,
      cacheable: !options.skipCache,
    });
  }

  async getReferenceLocations(absPath, line0, char0, options = {}) {
    const uri = options.uri || this.makeUri(absPath);
    const pos = this.makePosition(line0, char0);
    const ver = this.getDocVersionKey(absPath);
    const cacheKey = options.skipCache ? null : `refs:${normalizeFsKey(absPath)}:${ver}:${line0}:${char0}`;
    return this.execCommand("vscode.executeReferenceProvider", [uri, pos], {
      ...options,
      fsPath: absPath,
      cacheKey,
      cacheEmpty: options.cacheEmpty ?? false,
      cacheable: !options.skipCache,
    });
  }

  async prepareCallHierarchy(absPath, line0, char0, options = {}) {
    const uri = options.uri || this.makeUri(absPath);
    const pos = this.makePosition(line0, char0);
    const ver = this.getDocVersionKey(absPath);
    const cacheKey = options.skipCache ? null : `ch_prep:${normalizeFsKey(absPath)}:${ver}:${line0}:${char0}`;
    return this.execCommand("vscode.prepareCallHierarchy", [uri, pos], {
      ...options,
      fsPath: absPath,
      cacheKey,
      cacheEmpty: options.cacheEmpty ?? false,
      cacheable: !options.skipCache,
    });
  }

  async provideOutgoingCalls(item, options = {}) {
    const itemPath = uriToFsPath(item?.uri);
    const sLine = item?.selectionRange?.start?.line ?? item?.range?.start?.line ?? 0;
    const sChar = item?.selectionRange?.start?.character ?? item?.range?.start?.character ?? 0;
    const ver = itemPath ? this.getDocVersionKey(itemPath) : null;
    const cacheKey =
      !options.skipCache && itemPath && ver
        ? `ch_out:${normalizeFsKey(itemPath)}:${ver}:${String(item?.name || "")}:${sLine}:${sChar}`
        : null;
    return this.execCommand("vscode.provideOutgoingCalls", [item], {
      ...options,
      fsPath: itemPath || undefined,
      cacheKey,
      cacheEmpty: options.cacheEmpty ?? false,
      cacheable: Boolean(cacheKey),
    });
  }

  async _tryActivateExtensions(extensions, timeoutMs, shouldCancel) {
    let activatedAny = false;
    for (const ext of extensions) {
      if (shouldCancel()) throw new Error("Scan cancelled");
      if (!ext || ext.isActive || typeof ext.activate !== "function") continue;
      let timer = null;
      try {
        await Promise.race([
          Promise.resolve(ext.activate()),
          new Promise((resolve) => {
            timer = setTimeout(resolve, Math.min(timeoutMs, 4000));
          }),
        ]);
        activatedAny = true;
      } catch (_) {
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return activatedAny;
  }

  async evaluateLanguageReadiness(lang, relFiles, workspaceRoot, options = {}) {
    const adapter = getLanguageAdapter(lang);
    if (!adapter) {
      return {
        language: lang,
        label: String(lang),
        ready: false,
        state: "missing",
        message: `No language adapter registered for ${lang}.`,
        canRetry: false,
        shouldAutoRetry: false,
      };
    }

    const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
    if (shouldCancel()) throw new Error("Scan cancelled");

    const isTrusted =
      this.vscode?.workspace && typeof this.vscode.workspace.isTrusted === "boolean"
        ? this.vscode.workspace.isTrusted
        : true;

    const configIssue = adapter.inspectConfigIssue(this.vscode, isTrusted);
    if (configIssue) {
      return {
        language: lang,
        label: adapter.label,
        ready: false,
        state: configIssue.code,
        message: `${configIssue.message} ${adapter.label} analysis, links, diagnostics, and debugging are disabled.`,
        canRetry: true,
        shouldAutoRetry: false,
        isTrusted,
        fileCount: relFiles.length,
        capabilities: { symbols: false, definitions: false, links: false, callHierarchy: false },
      };
    }

    const { semantic, syntaxOnly } = detectMatchingExtensions(this.vscode, adapter);
    const hasExtensionRegistry = Boolean(this.vscode?.extensions && (typeof this.vscode.extensions.getExtension === "function" || Array.isArray(this.vscode.extensions.all)));

    const probeWaitMs = Number.isInteger(options.providerWaitMs)
      ? options.providerWaitMs
      : DEFAULT_PROBE_WAIT_MS;

    if (isTrusted && semantic.length > 0 && probeWaitMs > 0) {
      await this._tryActivateExtensions(semantic, probeWaitMs, shouldCancel);
    }

    const ordered = this.orderFilesByActive(relFiles, options.activeFileRel);
    const sampleCandidates = [];
    for (const rel of ordered) {
      if (sampleCandidates.length >= 12) break;
      const abs = path.join(workspaceRoot, rel);
      const head = readSampleHead(this.vscode, abs);
      const structural = adapter.hasStructuralContent(head);
      const nonEmpty = head.trim().length > 0;
      sampleCandidates.push({ rel, abs, structural, nonEmpty });
    }
    sampleCandidates.sort((a, b) => (a.structural === b.structural ? (a.nonEmpty === b.nonEmpty ? 0 : a.nonEmpty ? -1 : 1) : a.structural ? -1 : 1));
    const probeTargets = sampleCandidates.slice(0, 3);

    const extSig = semantic.map((e) => `${e?.id || ""}:${Boolean(e?.isActive)}`).join(",");
    const probeSig = probeTargets.map((t) => `${t.rel}=${this.getDocVersionKey(t.abs)}`).join("|");
    const readinessKey = `${lang}:${normalizeFsKey(workspaceRoot)}:${isTrusted}:${extSig}:${probeSig}`;
    if (!options.skipReadinessCache && !options.skipCache && this.readinessCache.has(readinessKey)) {
      const cachedReady = this.readinessCache.get(readinessKey);
      if (cachedReady && cachedReady.ready) {
        this.stats.readinessHits += 1;
        return { ...cachedReady, fileCount: relFiles.length, fromCache: true };
      }
    }

    if (probeTargets.length === 0) {
      return {
        language: lang,
        label: adapter.label,
        ready: true,
        state: "ready",
        emptyValid: true,
        message: `${adapter.label} provider ready (no files to probe).`,
        canRetry: false,
        shouldAutoRetry: false,
        capabilities: { symbols: true },
      };
    }

    let sawArray = false;
    let sawUndefined = false;
    let sawError = null;
    let sawTimeout = false;
    let anySymbols = false;
    let anyLinks = false;
    const anyStructuralTarget = probeTargets.some((t) => t.structural);

    const runSingleProbePass = async (skipCache) => {
      sawArray = false;
      sawUndefined = false;
      sawError = null;
      sawTimeout = false;
      anySymbols = false;
      anyLinks = false;

      for (const tgt of probeTargets) {
        if (shouldCancel()) throw new Error("Scan cancelled");
        const symRes = await this.getDocumentSymbols(tgt.abs, {
          skipCache,
          timeoutMs: options.callTimeoutMs || this.defaultCallTimeoutMs,
        });
        if (!symRes.ok) {
          if (symRes.timedOut) sawTimeout = true;
          else sawError = symRes.error || "Provider query failed";
          continue;
        }
        if (symRes.result === undefined || symRes.result === null) {
          sawUndefined = true;
        } else if (Array.isArray(symRes.result)) {
          sawArray = true;
          if (symRes.result.length > 0) {
            anySymbols = true;
            break;
          }
        }

        if ((lang === "html" || lang === "css") && !anySymbols) {
          const linkRes = await this.getDocumentLinks(tgt.abs, {
            skipCache,
            timeoutMs: options.callTimeoutMs || this.defaultCallTimeoutMs,
          });
          if (linkRes.ok && Array.isArray(linkRes.result)) {
            sawArray = true;
            if (linkRes.result.length > 0) {
              anyLinks = true;
              break;
            }
          }
        }
      }
    };

    await runSingleProbePass(false);

    // If provider returned []/undefined on structural code and semantic extension is present, wait boundedly for indexing
    const canWaitForIndexing =
      !anySymbols &&
      !anyLinks &&
      probeWaitMs > 0 &&
      (semantic.length > 0 || sawArray) &&
      (anyStructuralTarget || (sawUndefined && semantic.length > 0));

    if (canWaitForIndexing) {
      const deadline = Date.now() + probeWaitMs;
      while (Date.now() < deadline && !shouldCancel()) {
        await new Promise((r) => setTimeout(r, Math.min(250, Math.max(50, deadline - Date.now()))));
        await runSingleProbePass(true);
        if (anySymbols || anyLinks) break;
        if (sawArray && !anyStructuralTarget) break;
      }
    }

    if (anySymbols || anyLinks) {
      const readyStatus = {
        language: lang,
        label: adapter.label,
        ready: true,
        state: "ready",
        emptyValid: false,
        message: `${adapter.label} language provider active.`,
        canRetry: false,
        shouldAutoRetry: false,
        isTrusted,
        fileCount: relFiles.length,
        capabilities: { symbols: anySymbols, links: anyLinks },
      };
      this.readinessCache.set(readinessKey, readyStatus);
      return readyStatus;
    }

    // Empty valid result: no structural declarations/rules/tags in workspace files, AND a real provider is active
    const onlySyntaxPresent = hasExtensionRegistry && semantic.length === 0 && syntaxOnly.length > 0;
    const hasActiveSemanticExt = semantic.some((e) => Boolean(e && e.isActive));
    if (
      !anyStructuralTarget &&
      !onlySyntaxPresent &&
      !sawError &&
      !sawTimeout &&
      ((sawArray && (!hasExtensionRegistry || hasActiveSemanticExt)) || (sawUndefined && hasActiveSemanticExt))
    ) {
      const emptyStatus = {
        language: lang,
        label: adapter.label,
        ready: true,
        state: "ready",
        emptyValid: true,
        message: `${adapter.label} language provider active (valid empty symbol result on declaration-free files).`,
        canRetry: false,
        shouldAutoRetry: false,
        isTrusted,
        fileCount: relFiles.length,
        capabilities: { symbols: true, links: lang === "html" || lang === "css" },
      };
      this.readinessCache.set(readinessKey, emptyStatus);
      return emptyStatus;
    }

    if (sawTimeout || (anyStructuralTarget && !onlySyntaxPresent && ((sawArray && semantic.length > 0) || (sawUndefined && !sawArray && !sawError && (hasActiveSemanticExt || (semantic.length > 0 && isTrusted)))))) {
      return {
        language: lang,
        label: adapter.label,
        ready: false,
        state: "indexing",
        message: `${adapter.label} language provider is still indexing or timed out (${relFiles.length} file(s) excluded until ready). Click Retry / Rescan or wait for indexing to finish.`,
        canRetry: true,
        shouldAutoRetry: true,
        isTrusted,
        fileCount: relFiles.length,
        capabilities: { symbols: false, definitions: false, links: false },
      };
    }

    if (sawError && !sawUndefined && !sawArray) {
      return {
        language: lang,
        label: adapter.label,
        ready: false,
        state: "error",
        message: `${adapter.label} language provider error (${sawError}). ${adapter.label} disabled until resolved.`,
        canRetry: true,
        shouldAutoRetry: false,
        isTrusted,
        fileCount: relFiles.length,
        capabilities: { symbols: false },
      };
    }

    const syntaxNote = onlySyntaxPresent
      ? `Only syntax-highlighting extension(s) detected (${syntaxOnly.map((e) => e.id).join(", ")}), which do not provide semantic symbols/definitions.`
      : "";
    return {
      language: lang,
      label: adapter.label,
      ready: false,
      state: "missing",
      message: `${adapter.label} language provider is missing or inactive (${relFiles.length} ${adapter.label} file(s) disabled). ${syntaxNote || adapter.installHint}`,
      canRetry: true,
      shouldAutoRetry: false,
      isTrusted,
      syntaxOnlyDetected: onlySyntaxPresent,
      fileCount: relFiles.length,
      capabilities: { symbols: false, definitions: false, links: false },
    };
  }

  async evaluateAllDiscoveredLanguages(discovery, workspaceRoot, options = {}) {
    const filesByLang = {
      python: discovery.pythonFiles || [],
      cpp: discovery.cppFiles || [],
      javascript: discovery.javascriptFiles || [],
      typescript: discovery.typescriptFiles || [],
      java: discovery.javaFiles || [],
      html: discovery.htmlFiles || [],
      css: discovery.cssFiles || [],
    };
    const results = {};
    const disabledLanguages = [];
    const activeLanguages = [];

    for (const lang of discovery.languages || CANONICAL_LANGUAGES) {
      const files = filesByLang[lang] || [];
      if (files.length === 0) continue;
      const status = await this.evaluateLanguageReadiness(lang, files, workspaceRoot, options);
      results[lang] = status;
      options.onLanguageChecked?.();
      if (status.ready) {
        activeLanguages.push(lang);
      } else {
        disabledLanguages.push(status);
      }
    }

    return { results, activeLanguages, disabledLanguages };
  }
}

const makePos = (vscode, l, c) => (vscode?.Position ? new vscode.Position(l, c) : { line: l, character: c });
const makeUri = (vscode, fsPath) =>
  vscode?.Uri?.file ? vscode.Uri.file(fsPath) : { scheme: "file", fsPath, path: String(fsPath).replace(/\\/g, "/") };

const RUNTIME_METHOD_BY_CMD = {
  "vscode.executeDocumentSymbolProvider": (rt, a, o) => rt.getDocumentSymbols(uriToFsPath(a[0]), { uri: a[0], skipCache: o.skipCache }),
  "vscode.executeDefinitionProvider": (rt, a, o) => a[1] && rt.getDefinitionLocations(uriToFsPath(a[0]), a[1].line, a[1].character, { uri: a[0], skipCache: o.skipCache }),
  "vscode.executeTypeDefinitionProvider": (rt, a, o) => a[1] && rt.getTypeDefinitionLocations(uriToFsPath(a[0]), a[1].line, a[1].character, { uri: a[0], skipCache: o.skipCache }),
  "vscode.executeImplementationProvider": (rt, a, o) => a[1] && rt.getImplementationLocations(uriToFsPath(a[0]), a[1].line, a[1].character, { uri: a[0], skipCache: o.skipCache }),
  "vscode.executeReferenceProvider": (rt, a, o) => a[1] && rt.getReferenceLocations(uriToFsPath(a[0]), a[1].line, a[1].character, { uri: a[0], skipCache: o.skipCache }),
  "vscode.prepareCallHierarchy": (rt, a) => a[1] && rt.prepareCallHierarchy(uriToFsPath(a[0]), a[1].line, a[1].character, { uri: a[0] }),
  "vscode.provideOutgoingCalls": (rt, a) => rt.provideOutgoingCalls(a[0]),
};

async function safeExec(vscode, command, ...args) {
  const optArg = args.length > 0 && args[args.length - 1] && args[args.length - 1].__providerRuntime
    ? args.pop()
    : null;
  const runtime = optArg ? optArg.__providerRuntime : null;
  const skipCache = Boolean(optArg && optArg.skipCache);
  const handler = runtime && args[0] ? RUNTIME_METHOD_BY_CMD[command] : null;
  if (handler) {
    const res = handler(runtime, args, { skipCache });
    if (res) return res;
  }
  if (!vscode?.commands?.executeCommand) return { ok: false, result: null };
  try {
    return { ok: true, result: await vscode.commands.executeCommand(command, ...args) };
  } catch (err) {
    return { ok: false, result: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function flattenProviderSymbols(rawSyms, vscode, options = {}) {
  const sk = (vscode && vscode.SymbolKind) || {};
  const fnKinds = new Set([sk.Function ?? 11, sk.Method ?? 5, sk.Constructor ?? 8]);
  const clsKinds = new Set([sk.Class ?? 4, sk.Struct ?? 22, sk.Interface ?? 10, sk.Enum ?? 9]);
  const typeKinds = options.includeTypes ? new Set([sk.Interface ?? 10, sk.Enum ?? 9, sk.TypeParameter ?? 25]) : null;
  const out = [];

  function walk(list, parentName = null) {
    if (!Array.isArray(list)) return;
    for (const sym of list) {
      if (!sym) continue;
      const range = sym.range || sym.location?.range;
      const sel = sym.selectionRange || range;
      if (range?.start) {
        const line = range.start.line + 1;
        const endLine = range.end ? Math.max(line, range.end.line + 1) : line;
        const selLine = sel?.start ? sel.start.line + 1 : line;
        const selCol = sel?.start ? sel.start.character + 1 : 1;
        const rawName = String(sym.name || "").trim();
        let name = rawName;
        if (options.stripSignature) {
          const parenIdx = rawName.indexOf("(");
          name = (parenIdx !== -1 ? rawName.slice(0, parenIdx) : rawName).trim();
        } else {
          name = rawName.replace(/\(\)$/, "").trim();
        }
        if (name && (fnKinds.has(sym.kind) || clsKinds.has(sym.kind) || (typeKinds && typeKinds.has(sym.kind)))) {
          out.push({
            rawName,
            name,
            kind: !options.includeTypes
              ? (clsKinds.has(sym.kind) ? "type" : "callable")
              : sym.kind === (sk.Interface ?? 10)
              ? "interface"
              : sym.kind === (sk.Enum ?? 9)
              ? "enum"
              : clsKinds.has(sym.kind)
              ? "class"
              : sym.kind === (sk.Method ?? 5) || sym.kind === (sk.Constructor ?? 8)
              ? "method"
              : "function",
            line,
            endLine,
            selectionLine: selLine,
            selectionColumn: selCol,
            containerName: parentName || sym.containerName || null,
          });
        }
        if (Array.isArray(sym.children) && sym.children.length > 0) {
          walk(sym.children, clsKinds.has(sym.kind) ? name : parentName);
        }
      }
    }
  }
  walk(rawSyms, null);
  return out;
}

function syncCallableCalls(conv) {
  if (!conv) return;
  const walkSync = (list) => {
    for (const cs of list || []) {
      if (cs.kind === "branch") {
        for (const arm of cs.branches || []) walkSync(arm.steps);
      } else if (cs.kind === "callback") {
        walkSync(cs.steps);
      } else if (cs._hStepRef && cs.call) {
        cs.call.status = cs._hStepRef.status;
        cs.call.target = cs._hStepRef.targetName || cs._hStepRef.label || cs.call.target;
        cs.call.targetCallableId = cs._hStepRef.targetDefId || null;
        cs.call.targetFile = cs._hStepRef.targetFile || null;
        cs.call.targetLine = cs._hStepRef.targetLine || null;
        cs.call.targetColumn = cs._hStepRef.targetColumn || null;
        if (Number.isInteger(cs._hStepRef.column)) cs.call.column = cs._hStepRef.column;
      }
    }
  };
  walkSync(conv.callableSteps);
}

async function execWithWait(waitMs, shouldCancel, runFn, isReadyFn) {
  let res = await runFn(false);
  if (waitMs > 0 && res.ok && !isReadyFn(res)) {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && !shouldCancel()) {
      await new Promise((r) => setTimeout(r, 250));
      res = await runFn(true);
      if (isReadyFn(res)) break;
    }
  }
  return res;
}

function stripInternalStepRefs(list) {
  return (list || []).map((s) => {
    if (s.kind === "branch") {
      return { ...s, branches: (s.branches || []).map((a) => ({ ...a, steps: stripInternalStepRefs(a.steps) })) };
    }
    if (s.kind === "callback") {
      return { ...s, steps: stripInternalStepRefs(s.steps) };
    }
    const { _rawCall, _hStepRef, ...clean } = s;
    return clean;
  });
}

module.exports = {
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_MAX_CACHE_ENTRIES,
  DEFAULT_PROBE_WAIT_MS,
  ProviderRuntime,
  execWithWait,
  flattenProviderSymbols,
  isFullVsCodeHost,
  makePos,
  makeUri,
  normalizeFsKey,
  readSampleHead,
  safeExec,
  stripInternalStepRefs,
  syncCallableCalls,
  uriToFsPath,
};
