const { getNativeContext, createNativePresenter } = require("./src/nativeContext");
const { buildNativeReconcileOps } = require("./src/nativeReconcile");
const { applyNativeReconcileOps } = require("./media/circuitRelations");
const { callProbePosition, normalizeCursorPosition } = require("./src/providerSymbolIdentity");
const vscode = require("vscode");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { analyzeWorkspace, inspectWorkspaceFile } = require("./src/analyzerRunner");
const { applyPythonFileResourceOutputs } = require("./src/crossLangBindings");
const { detectFileLanguage, isSafeWorkspaceRegularFile } = require("./src/languageRouter");
const { LiveDiagnosticsManager } = require("./src/liveDiagnostics");
const { NavigationState } = require("./src/navigationState");
const {isWithinRoot, mappedSourcePath} = require("./src/workspaceScope");
const { buildWebviewHtml } = require("./src/webviewHtml");
const { normalizeLevel } = require("./media/dataflowTrace");
const { ProviderRuntime } = require("./src/providerRuntime");
const { WorkspaceIncrementalCache } = require("./src/incrementalCache");
const { isRelevantConfigChange, formatLanguageLabel } = require("./src/languageAdapters");

const nativePresenter = createNativePresenter(vscode);
let nativeCursorAnchor = null;
let lastSourceCursor = null;

const LEVEL_STATE_KEY = "circuitlens.experienceLevel";
const WIRE_MODE_STATE_KEY = "circuitlens.wireMode";
const MAX_DETAIL_CACHE_FILES = 12;
const MAX_INDEXING_AUTO_RETRIES = 3;

let currentPanel = null;
let currentNav = null;
let currentGraph = null;
let scanSequence = 0;
let panelRoot = null;
let liveDiagManager = null;
let providerRuntime = null;
let incrementalCache = null;
let currentDisabledLanguages = new Set();
let autoRetryTimer = null;
let autoRetryCount = 0;
let recoveryDebounceTimer = null;
let isScanningNow = false;
let scanTargetOverride;
let currentCacheFile = null;
let cacheSeq = 0;
let pendingActiveTarget = null;
let panelDisposables = [];
const fileDetailCache = new Map();

function clearRecoveryTimers() {
  if (autoRetryTimer) {
    clearTimeout(autoRetryTimer);
    autoRetryTimer = null;
  }
  if (recoveryDebounceTimer) {
    clearTimeout(recoveryDebounceTimer);
    recoveryDebounceTimer = null;
  }
}

function scheduleRecoveryScan(context, delayMs = 450) {
  if (!currentPanel || !panelRoot) return;
  if (recoveryDebounceTimer) clearTimeout(recoveryDebounceTimer);
  recoveryDebounceTimer = setTimeout(() => {
    recoveryDebounceTimer = null;
    if (!currentPanel || !panelRoot || isScanningNow) return;
    scanAndRender(context);
  }, delayMs);
}

let pendingRefreshFile = null;
let sourceRefreshTimer = null;

function sourceChanged(context, uri) {
  if (!panelRoot || !currentPanel || uri?.scheme !== "file") return;
  if (!isWithinRoot(panelRoot, uri.fsPath)) return;
  if (lastSourceCursor?.uri.toString() === uri.toString())
    lastSourceCursor = sourceCursor(vscode.window.activeTextEditor, panelRoot);
  // Re-exports and provider results can change far from the edited document.
  incrementalCache?.invalidateUri(uri);
  // A typing burst invalidates the graph once. Each edit still invalidates
  // its document cache and extends the debounce window.
  if (!sourceRefreshTimer) {
    providerRuntime?.invalidateWorkspace(panelRoot);
    pendingRefreshFile = currentNav?.activeFileId || pendingRefreshFile;
    scanSequence += 1;
    isScanningNow = false;
    currentNav = null;
    currentGraph = null;
    nativeCursorAnchor = null;
    nativePresenter.clear();
    fileDetailCache.clear();
    liveDiagManager?.setPanelInactive();
    currentPanel.webview.postMessage({type:"sourceInvalidated"});
  }
  if (sourceRefreshTimer) clearTimeout(sourceRefreshTimer);
  const panel = currentPanel;
  const root = panelRoot;
  sourceRefreshTimer = setTimeout(() => {
    sourceRefreshTimer = null;
    if (currentPanel !== panel || panelRoot !== root) return;
    const target = pendingRefreshFile;
    pendingRefreshFile = null;
    scanAndRender(context, target || null);
  }, 900);
}


function disposePanelListeners() {
  while (panelDisposables.length > 0) {
    const d = panelDisposables.pop();
    try {
      if (d && typeof d.dispose === "function") d.dispose();
    } catch (_) {}
  }
}

const SUPPORTED_LANGUAGES = new Set(["python", "cpp", "javascript", "typescript", "java", "html", "css"]);

function getActiveEditorTarget(root) {
  const ed = vscode.window.activeTextEditor;
  const doc = ed && ed.document;
  if (!root || !doc || !doc.uri || doc.uri.scheme !== "file") return null;
  const lang = detectFileLanguage(doc.uri.fsPath, {
    languageId: doc.languageId,
    hasCppContext: doc.languageId === "cpp",
  });
  if (!SUPPORTED_LANGUAGES.has(lang) || currentDisabledLanguages.has(lang)) return null;
  const rel = path.relative(root, doc.uri.fsPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return { relPath: rel.split(path.sep).join("/"), language: lang };
}

function sourceCursor(editor, root) {
  const doc = editor?.document;
  if (!root || doc?.uri?.scheme !== "file" || !editor.selection?.active ||
      !isWithinRoot(root, doc.uri.fsPath)) return null;
  return {uri:doc.uri, pos:normalizeCursorPosition(doc, editor.selection.active)};
}

function clearPass1CacheFile() {
  if (currentCacheFile) {
    try {
      fs.rmSync(currentCacheFile, { force: true });
    } catch (_) {}
    currentCacheFile = null;
  }
}

function ensurePass1CacheFile() {
  if (!currentCacheFile) {
    cacheSeq += 1;
    const pid = typeof process !== "undefined" && process.pid ? process.pid : 0;
    currentCacheFile = path.join(os.tmpdir(), `circuitlens-pass1-${pid}-${cacheSeq}.json.gz`);
  }
  return currentCacheFile;
}

function normalizeWireMode(raw) {
  return raw === "simple" ? "simple" : "detailed";
}

function readSavedWireMode(context) {
  try {
    const raw = context?.globalState?.get ? context.globalState.get(WIRE_MODE_STATE_KEY) : null;
    return normalizeWireMode(raw);
  } catch (_) {
    return "detailed";
  }
}

async function saveWireMode(context, wireMode) {
  const clean = normalizeWireMode(wireMode);
  try {
    if (context?.globalState?.update) {
      await context.globalState.update(WIRE_MODE_STATE_KEY, clean);
    }
  } catch (_) {}
  return clean;
}

function cacheFileDetail(fileId, detail) {
  if (!fileId || !detail) return;
  if (fileDetailCache.has(fileId)) {
    fileDetailCache.delete(fileId);
  } else if (fileDetailCache.size >= MAX_DETAIL_CACHE_FILES) {
    const oldestKey = fileDetailCache.keys().next().value;
    if (oldestKey !== undefined) fileDetailCache.delete(oldestKey);
  }
  fileDetailCache.set(fileId, detail);
}

async function ensureFileDetail(context, fileId, expectedScanId) {
  if (!currentGraph || !currentNav || !panelRoot) return null;
  const file = currentNav.fileIndex.get(fileId);
  if (!file) return null;
  if (file.internal && Array.isArray(file.internal.components)) {
    return file;
  }
  let detail = fileDetailCache.get(fileId);
  if (!detail && typeof inspectWorkspaceFile === "function") {
    const config = vscode.workspace.getConfiguration("circuitlens", vscode.Uri.file(panelRoot));
    const pythonPath = config.get("pythonPath", "");
    detail = await inspectWorkspaceFile(panelRoot, fileId, {
      extensionRoot: context.extensionPath,
      pythonPath,
      providerRuntime,
      incrementalCache,
      webRoots: config.get("webRoots", []),
      disabledLanguages: currentDisabledLanguages,
    });
    if (expectedScanId !== scanSequence || !currentGraph) return null;
    if (detail && !detail.error) {
      cacheFileDetail(fileId, detail);
    }
  }
  if (detail && !detail.error) {
    file.internal = detail.internal;
    file.callables = detail.callables;
    file.detailLoaded = true;
    if (Array.isArray(detail.resourceRefs)) {
      file.resourceRefs = detail.resourceRefs;
    }
    if (file.language === "python" && Array.isArray(file.resourceRefs) && file.resourceRefs.length > 0 && currentNav?.fileIndex) {
      const webMap = new Map();
      for (const [fid, fObj] of currentNav.fileIndex.entries()) {
        if (fObj && (fObj.language === "html" || fObj.language === "css")) webMap.set(fid, fObj);
      }
      if (webMap.size > 0) applyPythonFileResourceOutputs(file, webMap);
    }
    if (detail.metrics) {
      file.metrics = { ...(file.metrics || {}), ...detail.metrics };
    }
    if (detail.dataFlow && Array.isArray(detail.dataFlow.nodes) && detail.dataFlow.nodes.length > 0) {
      file.localDataFlow = detail.dataFlow;
    }
  }
  return file;
}

function readSavedLevel(context) {
  try {
    const raw = context?.globalState?.get ? context.globalState.get(LEVEL_STATE_KEY) : null;
    return normalizeLevel(raw || "beginner");
  } catch (_) {
    return "beginner";
  }
}

async function saveLevel(context, level) {
  const clean = normalizeLevel(level);
  try {
    if (context?.globalState?.update) {
      await context.globalState.update(LEVEL_STATE_KEY, clean);
    }
  } catch (_) {}
  return clean;
}

/**
 * Determine which workspace root directory to scan.
 * @returns {string|null}
 */
async function ensureActiveFileContext(context, fileId, scanIdAtAction) {
  if (currentGraph && currentGraph.analysisProfile === "scalable-summary" && fileId) {
    try {
      await ensureFileDetail(context, fileId, scanIdAtAction);
    } catch (_) {}
  }
}


function updateCapsAfterWebExpand(graph, fileId, updatedFile) {
  if (!graph) return;
  const caps = graph.caps || (graph.caps = {});
  const wm = updatedFile?.webMeta || {};

  if (Array.isArray(caps.htmlElementsCappedFiles)) {
    caps.htmlElementsCappedFiles = caps.htmlElementsCappedFiles.filter((e) => e.file !== fileId);
    if (wm.elementsCapped) {
      caps.htmlElementsCappedFiles.push({
        file: fileId,
        parsed: wm.totalParsed,
        seen: wm.totalSeen,
        limit: wm.parseCapLimit,
        truncatedAtLine: wm.truncatedAtLine,
      });
    }
  }
  if (Array.isArray(caps.cssRulesCappedFiles)) {
    caps.cssRulesCappedFiles = caps.cssRulesCappedFiles.filter((e) => e.file !== fileId);
    if (wm.rulesCapped) {
      caps.cssRulesCappedFiles.push({
        file: fileId,
        parsed: wm.totalParsed,
        seen: wm.totalSeen,
        limit: wm.parseCapLimit,
        truncatedAtLine: wm.truncatedAtLine,
      });
    }
  }
  if (Array.isArray(caps.webEdgesCappedFiles)) {
    caps.webEdgesCappedFiles = caps.webEdgesCappedFiles.filter((e) => e.file !== fileId);
    if (wm.edgesCapped) {
      caps.webEdgesCappedFiles.push({ file: fileId, limit: 1500 });
    }
  }
  const stillWebCapped = Boolean(wm.elementsCapped || wm.rulesCapped);
  if (Array.isArray(caps.defsTruncatedFiles)) {
    const hadItems = caps.defsTruncatedFiles.length > 0;
    if (!stillWebCapped) {
      caps.defsTruncatedFiles = caps.defsTruncatedFiles.filter((f) => f !== fileId);
    }
    if (hadItems && caps.defsTruncatedFiles.length === 0) {
      caps.defsTruncated = false;
      if (graph.hierarchy) graph.hierarchy.defsTruncated = false;
    }
  }

  if (Array.isArray(graph.providerNotices)) {
    const htmlCapCount = Array.isArray(caps.htmlElementsCappedFiles) ? caps.htmlElementsCappedFiles.length : 0;
    const cssCapCount = Array.isArray(caps.cssRulesCappedFiles) ? caps.cssRulesCappedFiles.length : 0;
    const fmtPreview = (arr) => {
      const names = arr.slice(0, 3).map((x) => x.file);
      return arr.length > 3 ? `${names.join(", ")} (+${arr.length - 3} more)` : names.join(", ");
    };
    graph.providerNotices = graph.providerNotices
      .map((n) => {
        if (!n || typeof n.message !== "string" || !n.message.startsWith("Web static analysis notice:")) return n;
        const body = n.message.replace(/^Web static analysis notice:\s*/, "").replace(/\.$/, "");
        const parts = body
          .split(/;\s*(?=(?:file cap|oversized|HTML element parse cap|CSS rule parse cap|internal style wire cap|CSS propagation limit|CSS @import cycle))/)
          .filter(Boolean)
          .map((part) => {
            if (part.startsWith("HTML element parse cap")) {
              return htmlCapCount > 0 ? `HTML element parse cap reached on ${htmlCapCount} file(s) (${fmtPreview(caps.htmlElementsCappedFiles)})` : "";
            }
            if (part.startsWith("CSS rule parse cap")) {
              return cssCapCount > 0 ? `CSS rule parse cap reached on ${cssCapCount} file(s) (${fmtPreview(caps.cssRulesCappedFiles)})` : "";
            }
            return part;
          })
          .filter(Boolean);
        if (parts.length === 0) return null;
        return { ...n, message: `Web static analysis notice: ${parts.join("; ")}.` };
      })
      .filter(Boolean);
  }
}

function serializeFileDetail(file) {
  if (!file || !file.detailLoaded) return null;
  return {
    fileId: file.id,
    internal: file.internal,
    callables: file.callables,
    metrics: file.metrics,
    dataFlow: file.localDataFlow || null,
  };
}

function resolveWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  const activeEditor = vscode.window.activeTextEditor;
  const activeFolder = activeEditor && vscode.workspace.getWorkspaceFolder?.(activeEditor.document.uri);
  if (activeFolder?.uri?.scheme === "file") return activeFolder.uri.fsPath;
  if (folders && folders.length > 0) {
    const current = folders.find(f => f.uri.scheme === "file" && f.uri.fsPath === panelRoot);
    return current?.uri.fsPath || folders.find(f => f.uri.scheme === "file")?.uri.fsPath || null;
  }
  if (activeEditor && activeEditor.document && activeEditor.document.uri.scheme === "file") {
    return path.dirname(activeEditor.document.uri.fsPath);
  }
  return null;
}

/**
 * Run static analysis and push data into the webview.
 * Releases previous graph and index before storing the fresh scan.
 * @param {vscode.ExtensionContext} context
 * @param {string|null} [initialFileRel]
 */
async function scanAndRender(context, initialFileRel) {
  if (!currentPanel) {
    return;
  }

  const panel = currentPanel;
  if (sourceRefreshTimer) { clearTimeout(sourceRefreshTimer); sourceRefreshTimer = null; }
  pendingRefreshFile = null;
  const scanId = ++scanSequence;
  scanTargetOverride = undefined;
  const workspaceRoot = panelRoot;
  if (!workspaceRoot) {
    isScanningNow = false;
    currentPanel.webview.postMessage({
      type: "error",
      scanId,
      message: "Open a folder or Python/C++/JS/TS/Java/HTML/CSS file in VS Code first so CircuitLens has a workspace to scan.",
    });
    return;
  }

  currentPanel.webview.postMessage({
    type: "loading",
    scanId,
    message: `Scanning workspace ${path.basename(workspaceRoot)}...`,
  });

  const config = vscode.workspace.getConfiguration("circuitlens", vscode.Uri.file(workspaceRoot));
  const pythonPath = config.get("pythonPath", "");
  const maxFiles = config.get("maxFiles", 250);
  const webRoots = config.get("webRoots", []);
  const previousFileId = currentNav?.activeFileId;
  const isRescan = initialFileRel === undefined;
  const previousLang = isRescan && previousFileId && currentNav?.fileIndex?.get(previousFileId)?.language
    ? currentNav.fileIndex.get(previousFileId).language
    : currentGraph?.languages?.[0] || null;
  const activeTarget = initialFileRel
    ? { relPath: initialFileRel, language: detectFileLanguage(initialFileRel, { hasCppContext: pendingActiveTarget?.language === "cpp" || true }) }
    : pendingActiveTarget || getActiveEditorTarget(workspaceRoot);
  pendingActiveTarget = null;

  // Release stale graph references early so GC can reclaim previous scan during Python execution.
  clearRecoveryTimers();
  isScanningNow = true;
  if (liveDiagManager) {
    liveDiagManager.setPanelInactive();
  }
  fileDetailCache.clear();
  nativePresenter.clear();
  nativeCursorAnchor = null;
  currentGraph = null;
  currentNav = null;

  try {
    const cacheFile = ensurePass1CacheFile();
    const graph = await analyzeWorkspace(workspaceRoot, {
      extensionRoot: context.extensionPath,
      vscode,
      providerRuntime,
      incrementalCache,
      pythonPath,
      maxFiles,
      webRoots,
      mode: "auto",
      scalableThresholdFiles: maxFiles,
      summaryMaxFiles: 100000,
      cacheFile,
      activeFileRel: isRescan ? previousFileId || activeTarget?.relPath || null : activeTarget?.relPath || null,
      activeLanguage: isRescan ? previousLang : activeTarget?.language || null,
      shouldCancel: () => panel !== currentPanel || scanId !== scanSequence,
      onProgress: (update) => {
        if (panel !== currentPanel || scanId !== scanSequence) return;
        panel.webview.postMessage({ ...update, type: "scanProgress", scanId });
      },
    });

    if (panel !== currentPanel || scanId !== scanSequence) return;
    const level = readSavedLevel(context);
    const wireMode = readSavedWireMode(context);
    currentGraph = graph;
    currentDisabledLanguages = new Set(
      Array.isArray(graph?.disabledLanguages) ? graph.disabledLanguages.map((d) => d.language).filter(Boolean) : []
    );
    currentNav = new NavigationState(graph);

    if (liveDiagManager) {
      const diagState = liveDiagManager.attachGraph(currentGraph, currentNav, scanId);
      currentGraph.diagnostics = diagState.diagnostics;
      currentGraph.diagnosticsMeta = diagState.diagnosticsMeta;
      currentGraph.summary = currentGraph.summary || {};
      currentGraph.summary.diagnosticCount = diagState.diagnostics.length;
      currentGraph.summary.errorCount = diagState.diagnosticsMeta.errorCount;
      currentGraph.summary.warningCount = diagState.diagnosticsMeta.warningCount;
      currentGraph.summary.debuggerCount = diagState.diagnosticsMeta.debuggerCount;
      for (const file of currentGraph.files || []) {
        const fDiags = diagState.byFile.get(file.id) || [];
        file.diagnostics = fDiags;
        file.metrics = file.metrics || {};
        file.metrics.diagnosticCount = fDiags.length;
      }
    }

    // Rescan preserves the current view (unless that language was disabled). An explicit null requests the whole map.
    let targetFile = initialFileRel === undefined ? previousFileId : initialFileRel;
    if (scanTargetOverride !== undefined) targetFile = scanTargetOverride;
    if (targetFile) {
      const targetLang = detectFileLanguage(targetFile, { hasCppContext: true });
      if (currentDisabledLanguages.has(targetLang)) {
        targetFile = null;
      }
    }
    if (targetFile) {
      currentNav.openFile(targetFile);
      if (currentGraph.analysisProfile === "scalable-summary") {
        await ensureFileDetail(context, targetFile, scanId);
      }
    }

    const activeFile = currentNav.getActiveFile();
    currentPanel.webview.postMessage({
      type: "graphData",
      scanId,
      experienceLevel: level,
      wireMode,
      graph: currentGraph,
      workspaceFolderCount: (vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === "file").length,
      diagnosticsMeta: currentGraph.diagnosticsMeta || null,
      navigation: currentNav.getSnapshot(),
    });

    // Bounded automatic retry ONLY when a provider is actively indexing (never loop indefinitely)
    const indexingLangs = (currentGraph.disabledLanguages || []).filter((d) => d.shouldAutoRetry);
    if (indexingLangs.length > 0 && autoRetryCount < MAX_INDEXING_AUTO_RETRIES) {
      const delayMs = 2000 * (2 ** autoRetryCount);
      autoRetryCount += 1;
      autoRetryTimer = setTimeout(() => {
        autoRetryTimer = null;
        if (panel !== currentPanel || scanId !== scanSequence || isScanningNow) return;
        if (providerRuntime) {
          for (const d of indexingLangs) providerRuntime.invalidateReadiness(d.language);
        }
        scanAndRender(context);
      }, delayMs);
    } else if (indexingLangs.length === 0) {
      autoRetryCount = 0;
    }
  } catch (err) {
    if (panel !== currentPanel || scanId !== scanSequence) return;
    liveDiagManager?.setPanelInactive();
    currentGraph = null;
    currentNav = null;
    currentPanel.webview.postMessage({
      type: "error",
      scanId,
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (scanId === scanSequence) {
      isScanningNow = false;
    }
  }
}

/**
 * Open a source file inside VS Code and jump to the requested 1-based line and column.
 * @param {string} relPath
 * @param {number} line
 * @param {number} [column=1]
 */
async function openSourceInEditor(relPath, line, column = 1) {
  if (!currentNav || !mappedSourcePath(currentNav, panelRoot, relPath)) {
    return;
  }
  const resolved = currentNav.resolveSourceLocation(relPath, line, column);
  if (!resolved.ok) {
    vscode.window.showWarningMessage(`CircuitLens: ${resolved.error}`);
    return;
  }

  try {
    const uri = vscode.Uri.file(resolved.absolutePath);
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.One,
      preserveFocus: false,
    });
    const zeroLine = Math.max(0, Math.min(resolved.line - 1, Math.max(0, (doc.lineCount || 1) - 1)));
    const lineLen =
      doc && typeof doc.lineAt === "function" && (doc.lineCount || 0) > zeroLine
        ? doc.lineAt(zeroLine).text.length
        : Number.MAX_SAFE_INTEGER;
    const zeroCol = Math.max(0, Math.min((resolved.column || 1) - 1, lineLen));
    const pos = new vscode.Position(zeroLine, zeroCol);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  } catch (err) {
    vscode.window.showErrorMessage(
      `CircuitLens could not open ${relPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Create or reveal the CircuitLens webview panel.
 * @param {vscode.ExtensionContext} context
 * @param {string|null} [initialFileRel]
 */
function openPanel(context, initialFileRel = null, rootOverride = null) {
  // Capture the folder and active source file before the webview takes focus.
  const root = rootOverride || resolveWorkspaceRoot() || panelRoot;
  const cursor = sourceCursor(vscode.window.activeTextEditor, root);
  lastSourceCursor = cursor || (root === panelRoot ? lastSourceCursor : null);
  pendingActiveTarget = getActiveEditorTarget(root);
  if (currentPanel) {
    currentPanel.reveal(currentPanel.viewColumn);
    if (panelRoot !== root) {
      if (sourceRefreshTimer) { clearTimeout(sourceRefreshTimer); sourceRefreshTimer = null; }
      pendingRefreshFile = null;
      if (liveDiagManager) {
        liveDiagManager.setPanelInactive();
      }
      panelRoot = root;
      nativePresenter.clear();
      nativeCursorAnchor = null;
      providerRuntime?.invalidateAll();
      currentDisabledLanguages = new Set();
      clearPass1CacheFile();
      fileDetailCache.clear();
      currentNav = null;
      currentGraph = null;
    }
    // Reuse the scan already running for this folder. It opens the latest requested view.
    if (isScanningNow && !currentNav && panelRoot === root) {
      scanTargetOverride = initialFileRel;
      pendingActiveTarget = null;
      return;
    }
    if (initialFileRel && currentNav) {
      const res = currentNav.openFile(initialFileRel);
      if (res.ok) {
        const scanIdAtOpen = scanSequence;
        Promise.resolve(ensureActiveFileContext(context, initialFileRel, scanIdAtOpen)).then(() => {
          if (!currentPanel || panelRoot !== root || scanIdAtOpen !== scanSequence || !currentNav) return;
          const level = readSavedLevel(context);
          const activeFile = currentNav.getActiveFile();
          currentPanel.webview.postMessage({
            type: "navigationUpdate",
            navigation: currentNav.getSnapshot(),
            fileDetail: serializeFileDetail(activeFile),
          });
        });
        return;
      }
    }
    scanAndRender(context, initialFileRel);
    return;
  }

  const mediaRoot = vscode.Uri.file(path.join(context.extensionPath, "media"));
  const panel = vscode.window.createWebviewPanel(
    "circuitlens.board",
    "CircuitLens",
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [mediaRoot],
    }
  );

  currentPanel = panel;
  panelRoot = root;

  const styleUri = panel.webview.asWebviewUri(
    vscode.Uri.file(path.join(context.extensionPath, "media", "circuit.css"))
  );
  const scriptUri = panel.webview.asWebviewUri(
    vscode.Uri.file(path.join(context.extensionPath, "media", "circuit.js"))
  );
  const layoutUri = panel.webview.asWebviewUri(
    vscode.Uri.file(path.join(context.extensionPath, "media", "layout.js"))
  );
  const traceUri = panel.webview.asWebviewUri(
    vscode.Uri.file(path.join(context.extensionPath, "media", "dataflowTrace.js"))
  );
  const presentationUri = panel.webview.asWebviewUri(
    vscode.Uri.file(path.join(context.extensionPath, "media", "presentation.js"))
  );
  const relationsUri = panel.webview.asWebviewUri(
    vscode.Uri.file(path.join(context.extensionPath, "media", "circuitRelations.js"))
  );

  panel.webview.html = buildWebviewHtml({
    cspSource: panel.webview.cspSource,
    styleUri: styleUri.toString(),
    layoutUri: layoutUri.toString(),
    traceUri: traceUri.toString(),
    presentationUri: presentationUri.toString(),
    relationsUri: relationsUri.toString(),
    scriptUri: scriptUri.toString(),
  });

  disposePanelListeners();

  panelDisposables.push(
    panel.onDidDispose(() => {
      clearRecoveryTimers();
      isScanningNow = false;
      autoRetryCount = 0;
      if (liveDiagManager) {
        liveDiagManager.setPanelInactive();
      }
      disposePanelListeners();
      currentPanel = null;
      scanSequence += 1;
      if (panelRoot) providerRuntime?.invalidateWorkspace(panelRoot);
      nativePresenter.clear();
      nativeCursorAnchor = null;
      lastSourceCursor = null;
      if (sourceRefreshTimer) { clearTimeout(sourceRefreshTimer); sourceRefreshTimer = null; }
      pendingRefreshFile = null;
      panelRoot = null;
      pendingActiveTarget = null;
      clearPass1CacheFile();
      fileDetailCache.clear();
      currentNav = null;
      currentGraph = null;
    })
  );

  panelDisposables.push(
    panel.webview.onDidReceiveMessage(
      async (msg) => {
      if (!msg || typeof msg.type !== "string") {
        return;
      }

      switch (msg.type) {
        case "ready":
          await scanAndRender(context, initialFileRel);
          break;
        case "selectWorkspaceFolder": {
          const folders = (vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === "file");
          if (!folders.length) break;
          const choice = await vscode.window.showQuickPick(folders.map(f => ({
            label: f.name, description: f.uri.fsPath, root: f.uri.fsPath
          })), {placeHolder:"Select the workspace folder to map"});
          if (choice && panel === currentPanel && folders.some(f => f.uri.fsPath === choice.root)) {
            openPanel(context, null, choice.root);
          }
          break;
        }
        case "refresh":
          if (isScanningNow) break;
          autoRetryCount = 0;
          if (providerRuntime && panelRoot) providerRuntime.invalidateWorkspace(panelRoot);
          await scanAndRender(context);
          break;
        case "setWireMode":
          await saveWireMode(context, msg.wireMode);
          break;
        case "requestFileDetail":
          if (currentNav && typeof msg.fileId === "string") {
            const scanIdAtReq = scanSequence;
            try {
              const detailedFile = await ensureFileDetail(context, msg.fileId, scanIdAtReq);
              if (detailedFile && panel === currentPanel && scanIdAtReq === scanSequence) {
                panel.webview.postMessage({
                  type: "fileDetailData",
                  fileId: msg.fileId,
                  internal: detailedFile.internal || null,
                  callables: detailedFile.callables || [],
                  metrics: detailedFile.metrics || null,
                  dataFlow: detailedFile.localDataFlow || null,
                });
              }
            } catch (_) {}
          }
          break;
        case "openFile":
          if (currentNav && typeof msg.fileId === "string") {
            if (currentNav.fileIndex.get(msg.fileId)?.opaqueResource) break;
            const res = currentNav.openFile(msg.fileId);
            if (res.ok) {
              const scanIdAtOpen = scanSequence;
              await ensureActiveFileContext(context, msg.fileId, scanIdAtOpen);
              if (panel !== currentPanel || scanIdAtOpen !== scanSequence) break;
              const level = readSavedLevel(context);
              const activeFile = currentNav.getActiveFile();
                  panel.webview.postMessage({
                type: "navigationUpdate",
                navigation: currentNav.getSnapshot(),
                fileDetail: serializeFileDetail(activeFile),
              });
            }
          }
          break;
        case "goToWorkspace":
          if (currentNav) {
            currentNav.goToWorkspace();
            panel.webview.postMessage({
              type: "navigationUpdate",
              navigation: currentNav.getSnapshot(),
            });
          }
          break;
        case "goBack":
          if (currentNav) {
            currentNav.goBack();
            const scanIdAtBack = scanSequence;
            const prevTargetId = currentNav.activeFileId;
            await ensureActiveFileContext(context, prevTargetId, scanIdAtBack);
            if (panel !== currentPanel || scanIdAtBack !== scanSequence) break;
            const level = readSavedLevel(context);
            const activeFile = currentNav.getActiveFile();
              panel.webview.postMessage({
              type: "navigationUpdate",
              navigation: currentNav.getSnapshot(),
              fileDetail: serializeFileDetail(activeFile),
            });
          }
          break;
        case "setExperienceLevel": {
          const level = await saveLevel(context, msg.level);
          panel.webview.postMessage({ type: "levelData", level });
          break;
        }
        case "requestExpandedFileDetail":
          if (currentNav && currentGraph && panelRoot && typeof msg.fileId === "string") {
            const scanIdAtReq = scanSequence;
            const normId = msg.fileId.replace(/\\/g, "/").replace(/^\.\//, "");
            const locCheck = currentNav.resolveSourceLocation(normId, 1, 1);
            const targetFile = currentNav.fileIndex.get(msg.fileId) || currentNav.fileIndex.get(normId);
            if (!locCheck.ok || !isSafeWorkspaceRegularFile(panelRoot, normId) || !targetFile || targetFile.opaqueResource) {
              panel.webview.postMessage({
                type: "expandedFileDetailData",
                fileId: msg.fileId,
                requestId: msg.requestId,
                error: locCheck.ok ? `Refused or missing file: ${msg.fileId}` : locCheck.error,
              });
              break;
            }
            try {
              const linkedCssFiles = Array.isArray(targetFile.webMeta?.reachableCss)
                ? targetFile.webMeta.reachableCss
                : [];
              const expanded = await inspectWorkspaceFile(panelRoot, normId, {
                extensionRoot: context.extensionPath,
                expanded: true,
                maxHtmlElements: 12000,
                maxCssRules: 12000,
                linkedCssFiles,
                providerRuntime,
                incrementalCache,
                disabledLanguages: currentDisabledLanguages,
                shouldCancel: () => panel !== currentPanel || scanIdAtReq !== scanSequence,
              });
              if (panel !== currentPanel || scanIdAtReq !== scanSequence || !currentGraph) break;
              if (expanded && !expanded.error && expanded.file) {
                const updated = expanded.file;
                targetFile.internal = updated.internal;
                targetFile.callables = updated.callables;
                targetFile.metrics = { ...(targetFile.metrics || {}), ...(updated.metrics || {}) };
                targetFile.webMeta = { ...(targetFile.webMeta || {}), ...(updated.webMeta || {}), expandedOnDemand: true };
                if (Array.isArray(expanded.definitions) && currentGraph.hierarchy && Array.isArray(currentGraph.hierarchy.definitions)) {
                  const kept = currentGraph.hierarchy.definitions.filter((d) => d.file !== targetFile.id);
                  currentGraph.hierarchy.definitions = kept.concat(expanded.definitions);
                }
                updateCapsAfterWebExpand(currentGraph, targetFile.id, targetFile);
                panel.webview.postMessage({
                  type: "expandedFileDetailData",
                  fileId: targetFile.id,
                  requestId: msg.requestId,
                  file: targetFile,
                  definitions: expanded.definitions || [],
                  caps: currentGraph.caps,
                  providerNotices: currentGraph.providerNotices,
                });
              } else {
                panel.webview.postMessage({
                  type: "expandedFileDetailData",
                  fileId: msg.fileId,
                  requestId: msg.requestId,
                  error: expanded?.error || `Could not load expanded detail for ${msg.fileId}.`,
                });
              }
            } catch (err) {
              if (panel === currentPanel && scanIdAtReq === scanSequence && err?.message !== "Scan cancelled") {
                panel.webview.postMessage({
                  type: "expandedFileDetailData",
                  fileId: msg.fileId,
                  requestId: msg.requestId,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
          break;
        case "inspectOmittedFile":
          if (currentNav && panelRoot && typeof msg.filePath === "string") {
            const scanIdAtReq = scanSequence;
            const normPath = msg.filePath.replace(/\\/g, "/").replace(/^\.\//, "");
            const locCheck = currentNav.resolveSourceLocation(normPath, 1, 1);
            if (!locCheck.ok || !isSafeWorkspaceRegularFile(panelRoot, normPath)) {
              panel.webview.postMessage({
                type: "omittedFileDetailData",
                filePath: msg.filePath,
                requestId: msg.requestId,
                error: locCheck.ok ? `Refused to inspect unsafe or missing file: ${msg.filePath}` : locCheck.error,
              });
              break;
            }
            try {
              const config = vscode.workspace.getConfiguration("circuitlens");
              const pythonPath = config.get("pythonPath", "");
              const detail = await inspectWorkspaceFile(panelRoot, normPath, {
                extensionRoot: context.extensionPath,
                pythonPath,
                forOmitted: true,
                maxHtmlElements: 4000,
                maxCssRules: 3000,
                providerRuntime,
                incrementalCache,
                disabledLanguages: currentDisabledLanguages,
                shouldCancel: () => panel !== currentPanel || scanIdAtReq !== scanSequence,
              });
              if (panel !== currentPanel || scanIdAtReq !== scanSequence) break;
              if (detail && !detail.error) {
                panel.webview.postMessage({
                  type: "omittedFileDetailData",
                  filePath: msg.filePath,
                  requestId: msg.requestId,
                  detail,
                });
              } else {
                panel.webview.postMessage({
                  type: "omittedFileDetailData",
                  filePath: msg.filePath,
                  requestId: msg.requestId,
                  error: detail?.error || `Could not inspect ${msg.filePath}.`,
                });
              }
            } catch (err) {
              if (panel === currentPanel && scanIdAtReq === scanSequence && err?.message !== "Scan cancelled") {
                panel.webview.postMessage({
                  type: "omittedFileDetailData",
                  filePath: msg.filePath,
                  requestId: msg.requestId,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
          break;
        case "nativeOpen":
          if (typeof msg.id === "string") await nativePresenter.open(msg.id);
          break;
        case "nativeInspect": {
          const generation = scanSequence;
          let uri, pos;
          if (msg.cursor) {
            const editor = vscode.window.activeTextEditor;
            const cursor = sourceCursor(editor, panelRoot) || (!editor ? lastSourceCursor : null);
            if (msg.mode !== "relationships" && nativeCursorAnchor) {
              uri = nativeCursorAnchor.uri; pos = nativeCursorAnchor.pos;
            } else if (!cursor || !vscode.workspace.getWorkspaceFolder(cursor.uri) ||
                       !isWithinRoot(panelRoot, cursor.uri.fsPath)) {
              panel.webview.postMessage({type:"nativeContextData", key:msg.key, requestId:msg.requestId,
                error:"Open a document in the mapped workspace folder first."});
              break;
            }
            else {
              ({uri, pos} = cursor);
              nativeCursorAnchor = {uri, pos};
            }
          } else {
            const file = currentNav?.fileIndex.get(msg.fileId);
            const def = (currentGraph?.hierarchy?.definitions || []).find(d =>
              d.id === msg.defId && d.file === msg.fileId);
            if (!file) break;
            const line = msg.line || def?.selectionLine || def?.line || 1;
            const col = msg.column || def?.selectionColumn || 1;
            if (!Number.isInteger(line) || !Number.isInteger(col) || line < 1 || col < 1) break;
            const resolved = currentNav.resolveSourceLocation(file.path, line, col);
            if (!resolved.ok) break;
            uri = vscode.Uri.file(resolved.absolutePath);
            const doc = await vscode.workspace.openTextDocument(uri);
            pos = new vscode.Position(line - 1, col - 1);
            if (!doc.validatePosition(pos).isEqual(pos)) {
              panel.webview.postMessage({type:"nativeContextData", key:msg.key, requestId:msg.requestId,
                error:"Source location changed. Refresh the map."});
              break;
            }
            if (msg.site) {
              const probe = callProbePosition(doc.getText().split(/\r?\n/), line, col);
              if (!probe) {
                panel.webview.postMessage({type:"nativeContextData", key:msg.key, requestId:msg.requestId,
                  error:"Call location changed or cannot be identified. Refresh the map."});
                break;
              }
              pos = new vscode.Position(probe.line, probe.character);
            }
          }
          try {
            const mode = ["outline", "workspace", "links"].includes(msg.mode) ? msg.mode : "relationships";
            let search = "";
            if (mode === "workspace") {
              search = await vscode.window.showInputBox({prompt:"Search workspace symbols"});
              if (search === undefined) {
                panel.webview.postMessage({type:"nativeContextData", key:msg.key, requestId:msg.requestId,
                  error:"Workspace search canceled."});
                break;
              }
            }
            const data = await getNativeContext(vscode, uri, pos, mode, search);
            if (panel === currentPanel && generation === scanSequence) {
              const readWsLines = (relPath) => {
                if (!panelRoot || !relPath) return null;
                const loc = currentNav?.resolveSourceLocation(relPath, 1, 1);
                if (!loc?.ok) return null;
                const openDoc = (vscode.workspace.textDocuments || []).find(
                  (d) => d?.uri?.scheme === "file" && d.uri.fsPath && path.resolve(d.uri.fsPath).toLowerCase() === path.resolve(loc.absolutePath).toLowerCase()
                );
                if (openDoc && typeof openDoc.getText === "function") return openDoc.getText().split(/\r?\n/);
                if (!isSafeWorkspaceRegularFile(panelRoot, relPath)) return null;
                try { return fs.readFileSync(loc.absolutePath, "utf8").split(/\r?\n/); } catch (_) { return null; }
              };
              const reconciled = mode === "relationships" && currentGraph
                ? buildNativeReconcileOps({
                    graph: currentGraph,
                    contextData: data,
                    request: { ...msg, mode },
                    workspaceRoot: panelRoot,
                    readFileLines: readWsLines,
                    scanGeneration: generation,
                  })
                : { ops: [] };
              if (reconciled.ops.length > 0 && currentGraph) {
                applyNativeReconcileOps(currentGraph, reconciled.ops);
              }
              panel.webview.postMessage({
                type: "nativeContextData",
                key: msg.key,
                requestId: msg.requestId,
                scanGeneration: msg.scanGeneration,
                sections: nativePresenter.present(data, uri),
                reconcileOps: reconciled.ops,
              });
            }
          } catch (error) {
            if (panel === currentPanel && generation === scanSequence)
              panel.webview.postMessage({type:"nativeContextData", key:msg.key, requestId:msg.requestId,
                error:String(error.message || error)});
          }
          break;
        }
        case "openSource":
          await openSourceInEditor(msg.filePath, msg.line || 1, msg.column || 1);
          break;
        default:
          break;
      }
    })
  );
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  providerRuntime = new ProviderRuntime({ vscode });
  incrementalCache = new WorkspaceIncrementalCache();
  currentDisabledLanguages = new Set();
  autoRetryCount = 0;
  isScanningNow = false;

  // A webview can take focus, leaving activeTextEditor undefined. Retain the
  // most recent source selection for the mapped root while the panel is open.
  const rememberCursor = editor => {
    if (!currentPanel || !editor) return;
    lastSourceCursor = sourceCursor(editor, panelRoot);
    nativeCursorAnchor = null;
  };
  if (typeof vscode.window.onDidChangeActiveTextEditor === "function")
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(rememberCursor));
  if (typeof vscode.window.onDidChangeTextEditorSelection === "function")
    context.subscriptions.push(vscode.window.onDidChangeTextEditorSelection(e => rememberCursor(e.textEditor)));

  liveDiagManager = new LiveDiagnosticsManager({
    vscode,
    onPatch: (patch) => {
      if (!currentPanel || !currentGraph || !patch) return;
      const changed = patch.changedFiles || {};
      for (const [fileId, items] of Object.entries(changed)) {
        const file = currentNav && currentNav.fileIndex ? currentNav.fileIndex.get(fileId) : (currentGraph.files || []).find((f) => f.id === fileId);
        if (file) {
          file.diagnostics = items;
          file.metrics = file.metrics || {};
          file.metrics.diagnosticCount = items.length;
        }
      }
      const allDiags = [];
      for (const f of currentGraph.files || []) {
        if (Array.isArray(f.diagnostics)) {
          for (const d of f.diagnostics) allDiags.push(d);
        }
      }
      currentGraph.diagnostics = allDiags;
      currentGraph.summary = currentGraph.summary || {};
      currentGraph.summary.diagnosticCount = allDiags.length;
      if (patch.diagnosticsMeta) {
        currentGraph.summary.errorCount = patch.diagnosticsMeta.errorCount;
        currentGraph.summary.warningCount = patch.diagnosticsMeta.warningCount;
        currentGraph.summary.debuggerCount = patch.diagnosticsMeta.debuggerCount;
      }
      currentGraph.diagnosticsMeta = patch.diagnosticsMeta || currentGraph.diagnosticsMeta;
      currentPanel.webview.postMessage(patch);
    },
  });

  if (vscode.languages && typeof vscode.languages.onDidChangeDiagnostics === "function") {
    context.subscriptions.push(
      vscode.languages.onDidChangeDiagnostics((ev) => {
        liveDiagManager.handleDiagnosticsChange(ev);
      })
    );
  }

  if (vscode.workspace && typeof vscode.workspace.onDidChangeWorkspaceFolders === "function") {
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (!currentPanel) return;
      const folders = (vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === "file");
      if (folders.some(f => f.uri.fsPath === panelRoot)) return;
      if (folders.length) openPanel(context, null, folders[0].uri.fsPath);
      else currentPanel.dispose();
    }));
  }

  if (vscode.workspace && typeof vscode.workspace.onDidChangeTextDocument === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((ev) => {
        if (ev && ev.document && ev.document.uri && Array.isArray(ev.contentChanges) && ev.contentChanges.length > 0) {
          if (providerRuntime) providerRuntime.invalidateUri(ev.document.uri);
          if (incrementalCache) incrementalCache.invalidateUri(ev.document.uri);
          liveDiagManager.markFileScopeStale(ev.document.uri);
          sourceChanged(context, ev.document.uri);
        }
      })
    );
  }

  if (vscode.workspace && typeof vscode.workspace.onDidSaveTextDocument === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc && doc.uri) {
          if (providerRuntime) providerRuntime.invalidateUri(doc.uri);
          if (incrementalCache) incrementalCache.invalidateUri(doc.uri);
          sourceChanged(context, doc.uri);
        }
      })
    );
  }

  if (vscode.workspace && typeof vscode.workspace.onDidDeleteFiles === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidDeleteFiles((ev) => {
        if (Array.isArray(ev?.files)) {
          for (const uri of ev.files) {
            if (providerRuntime) providerRuntime.invalidateUri(uri);
            if (incrementalCache) incrementalCache.invalidateUri(uri);
            sourceChanged(context, uri);
          }
        }
        if (incrementalCache) incrementalCache.invalidateConfig();
        liveDiagManager.handleFilesDeleted(ev);
      })
    );
  }

  if (vscode.workspace && typeof vscode.workspace.onDidCreateFiles === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidCreateFiles((ev) => {
        if (Array.isArray(ev?.files)) {
          for (const uri of ev.files) {
            if (providerRuntime) providerRuntime.invalidateUri(uri);
            if (incrementalCache) incrementalCache.invalidateUri(uri);
            sourceChanged(context, uri);
          }
        }
      })
    );
  }

  if (vscode.workspace && typeof vscode.workspace.onDidRenameFiles === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidRenameFiles((ev) => {
        if (Array.isArray(ev?.files)) {
          for (const item of ev.files) {
            if (item?.oldUri) {
              if (providerRuntime) providerRuntime.invalidateUri(item.oldUri);
              if (incrementalCache) incrementalCache.invalidateUri(item.oldUri);
              sourceChanged(context, item.oldUri);
            }
            if (item?.newUri) {
              if (providerRuntime) providerRuntime.invalidateUri(item.newUri);
              if (incrementalCache) incrementalCache.invalidateUri(item.newUri);
              sourceChanged(context, item.newUri);
            }
          }
        }
      })
    );
  }

  if (vscode.extensions && typeof vscode.extensions.onDidChange === "function") {
    context.subscriptions.push(
      vscode.extensions.onDidChange(() => {
        if (providerRuntime) providerRuntime.invalidateReadiness();
        if (incrementalCache) incrementalCache.invalidateConfig();
        autoRetryCount = 0;
        if (currentPanel && (currentDisabledLanguages.size > 0 || !currentGraph)) {
          scheduleRecoveryScan(context, 600);
        }
      })
    );
  }

  if (vscode.workspace && typeof vscode.workspace.onDidChangeConfiguration === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((ev) => {
        if (!isRelevantConfigChange(ev)) return;
        if (providerRuntime) providerRuntime.invalidateReadiness();
        if (incrementalCache) incrementalCache.invalidateAll();
        autoRetryCount = 0;
        if (currentPanel) {
          scheduleRecoveryScan(context, 450);
        }
      })
    );
  }

  if (vscode.workspace && typeof vscode.workspace.onDidGrantWorkspaceTrust === "function") {
    context.subscriptions.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        if (providerRuntime) providerRuntime.invalidateAll();
        if (incrementalCache) incrementalCache.invalidateAll();
        autoRetryCount = 0;
        if (currentPanel) {
          scheduleRecoveryScan(context, 300);
        }
      })
    );
  }

  if (vscode.debug && typeof vscode.debug.registerDebugAdapterTrackerFactory === "function") {
    const trackerFactory = {
      createDebugAdapterTracker(session) {
        return liveDiagManager.createTrackerForSession(session);
      },
    };
    context.subscriptions.push(
      vscode.debug.registerDebugAdapterTrackerFactory("debugpy", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("python", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("cppdbg", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("cppvsdbg", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("node", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("pwa-node", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("pwa-chrome", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("pwa-msedge", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("node-terminal", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("jdk", trackerFactory),
      vscode.debug.registerDebugAdapterTrackerFactory("java", trackerFactory)
    );
  }

  if (vscode.debug && typeof vscode.debug.onDidTerminateDebugSession === "function") {
    context.subscriptions.push(
      vscode.debug.onDidTerminateDebugSession((session) => {
        if (session && session.id) {
          liveDiagManager.clearDebugSession(session.id);
        }
      })
    );
  }

  const openMapCmd = vscode.commands.registerCommand("circuitlens.openWorkspaceMap", () => {
    openPanel(context, null);
  });

  const openActiveFileCmd = vscode.commands.registerCommand("circuitlens.openActiveFileCircuit", () => {
    const workspaceRoot = resolveWorkspaceRoot();
    const activeEditor = vscode.window.activeTextEditor;
    let relPath = null;
    if (
      workspaceRoot &&
      activeEditor &&
      activeEditor.document &&
      activeEditor.document.uri.scheme === "file"
    ) {
      const lang = detectFileLanguage(activeEditor.document.uri.fsPath, {
        languageId: activeEditor.document.languageId,
        hasCppContext:
          activeEditor.document.languageId === "cpp" ||
          Boolean(currentGraph?.languages?.includes("cpp")),
      });
      if (SUPPORTED_LANGUAGES.has(lang)) {
        if (workspaceRoot === panelRoot && currentDisabledLanguages.has(lang)) {
          if (typeof vscode.window.showInformationMessage === "function") {
            vscode.window.showInformationMessage(
              `CircuitLens: ${formatLanguageLabel(lang)} is disabled because no working language provider is active.`
            );
          }
        } else {
          const rel = path.relative(workspaceRoot, activeEditor.document.uri.fsPath);
          if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
            relPath = rel.split(path.sep).join("/");
          }
        }
      }
    }
    openPanel(context, relPath, workspaceRoot);
  });

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.text = "$(circuit-board) CircuitLens";
  statusBarItem.tooltip = "Open CircuitLens Workspace Circuit Map";
  statusBarItem.command = "circuitlens.openWorkspaceMap";
  statusBarItem.show();

  context.subscriptions.push(openMapCmd, openActiveFileCmd, statusBarItem);
}

function deactivate() {
  if (sourceRefreshTimer) clearTimeout(sourceRefreshTimer);
  sourceRefreshTimer = null;
  clearRecoveryTimers();
  isScanningNow = false;
  autoRetryCount = 0;
  disposePanelListeners();
  pendingActiveTarget = null;
  clearPass1CacheFile();
  currentDisabledLanguages.clear();
  if (providerRuntime) {
    providerRuntime.invalidateAll();
    providerRuntime = null;
  }
  if (incrementalCache) {
    incrementalCache.invalidateAll();
    incrementalCache = null;
  }
  if (liveDiagManager) {
    liveDiagManager.setPanelInactive();
    liveDiagManager.debugSessions.clear();
    liveDiagManager = null;
  }
}

module.exports = {
  activate,
  deactivate,
};
