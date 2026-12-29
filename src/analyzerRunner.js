const { spawn } = require("child_process");
const path = require("path");
const { discoverWorkspaceFiles, detectFileLanguage, isSafeWorkspaceRegularFile, CANONICAL_LANGUAGES } = require("./languageRouter");
const { analyzeCppWorkspace } = require("./cppAnalyzer");
const { analyzeJsWorkspace, analyzeTsWorkspace, analyzeJsTsWorkspace } = require("./jsAnalyzer");
const { analyzeJavaWorkspace } = require("./javaAnalyzer");
const { analyzeWebWorkspace, inspectSingleWebFile } = require("./webAnalyzer");
const { discoverServedRoots, corroborateNodeServedRoots } = require("./webRootResolver");
const { linkExplicitCrossLanguageBindings, linkPythonWebResourceRefs, linkHtmlScriptRefs, linkJsWebNavRefs, linkWebCandidates, linkDomEventRefs } = require("./crossLangBindings");
const { linkIntegrationBindings } = require("./integrationBindings");
const { ProviderRuntime } = require("./providerRuntime");
const { enrichPythonGraphWithProvider } = require("./pythonProviderEnricher");
const { formatLanguageLabel } = require("./languageAdapters");
const { addDynamicWires } = require("./dynamicWires");
const { createScanProgress } = require("./scanProgress");

const MAX_ANALYZER_STREAM_BYTES = 512 * 1024 * 1024;
const ANALYZER_TIMEOUT_MS = 180000;

/**
 * Resolve candidate Python executables in preference order without installing anything.
 * @param {string} [configuredPath]
 * @returns {Array<{cmd: string, prefixArgs: string[]}>}
 */
function getPythonCandidates(configuredPath) {
  const candidates = [];
  if (configuredPath && configuredPath.trim()) {
    candidates.push({ cmd: configuredPath.trim(), prefixArgs: [] });
  }
  candidates.push({ cmd: "python", prefixArgs: [] });
  candidates.push({ cmd: "python3", prefixArgs: [] });
  if (process.platform === "win32") {
    candidates.push({ cmd: "py", prefixArgs: ["-3"] });
  }
  return candidates;
}

/**
 * Spawn the static analyzer and stream stdout chunks without hitting execFile's
 * 25 MiB maxBuffer failure or silently truncating JSON.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function runStreamingPython(cmd, args, stdinData = null, shouldCancel = null) {
  return new Promise((resolve, reject) => {
    if (typeof shouldCancel === "function" && shouldCancel()) {
      reject(new Error("Scan cancelled"));
      return;
    }

    const child = spawn(cmd, args, {
      windowsHide: true,
      stdio: [stdinData !== null ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cancelPoll) clearInterval(cancelPoll);
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
      reject(err);
    };

    const cancelPoll =
      typeof shouldCancel === "function"
        ? setInterval(() => {
            if (shouldCancel()) {
              try {
                child.kill();
              } catch (_) {}
              finishError(new Error("Scan cancelled"));
            }
          }, 150)
        : null;

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
      finishError(new Error(`Static analysis timed out after ${ANALYZER_TIMEOUT_MS / 1000}s.`));
    }, ANALYZER_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      if (typeof shouldCancel === "function" && shouldCancel()) {
        try {
          child.kill();
        } catch (_) {}
        finishError(new Error("Scan cancelled"));
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_ANALYZER_STREAM_BYTES) {
        try {
          child.kill();
        } catch (_) {}
        finishError(
          new Error(
            `Static analyzer output exceeded the ${Math.round(MAX_ANALYZER_STREAM_BYTES / (1024 * 1024))} MiB safety ceiling. Reduce "circuitlens.maxFiles" to scan a smaller subset.`
          )
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk) => {
      if (stderrChunks.length < 32) {
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (err) => {
      const wrapped = new Error(`Failed running ${cmd}: ${err.message}`);
      wrapped.code = err.code;
      finishError(wrapped);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cancelPoll) clearInterval(cancelPoll);
      const errOut = Buffer.concat(stderrChunks).toString("utf8").trim();
      stderrChunks.length = 0;
      if (code !== 0) {
        stdoutChunks.length = 0;
        const wrapped = new Error(`Failed running ${cmd}: ${errOut || `exit code ${code}`}`);
        wrapped.code = code;
        reject(wrapped);
        return;
      }
      const out = Buffer.concat(stdoutChunks).toString("utf8");
      stdoutChunks.length = 0;
      resolve(out);
    });

    if (stdinData !== null && child.stdin) {
      try {
        child.stdin.on("error", () => {});
        child.stdin.end(stdinData);
      } catch (_) {}
    }
  });
}

/**
 * Execute the bundled static AST analyzer against a workspace directory.
 * Uses Python isolated mode (-I) so the target workspace is never added to sys.path
 * and target code is never imported or executed.
 *
 * @param {string} workspaceRoot
 * @param {object} [options]
 * @param {string} [options.extensionRoot]
 * @param {string} [options.pythonPath]
 * @param {number} [options.maxFiles]
 * @returns {Promise<object>}
 */
function editorBuffers(root, vscode) {
  const buffers = {};
  for (const doc of vscode?.workspace?.textDocuments || []) {
    if (!doc?.isDirty || doc.uri?.scheme !== "file" || typeof doc.getText !== "function") continue;
    const rel = path.relative(root, doc.uri.fsPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !rel.toLowerCase().endsWith(".py")) continue;
    buffers[rel.split(path.sep).join("/")] = doc.getText();
  }
  return Object.keys(buffers).length ? JSON.stringify({ buffers }) : null;
}

async function runPythonWorkspaceAnalyzer(workspaceRoot, options = {}) {
  const extensionRoot = options.extensionRoot || path.resolve(__dirname, "..");
  const scriptPath = path.join(extensionRoot, "analyzer", "analyze_python.py");
  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 250;
  const candidates = getPythonCandidates(options.pythonPath);

  const extraArgs = [];
  if (options.mode) {
    extraArgs.push("--mode", String(options.mode));
  }
  if (Number.isInteger(options.scalableThresholdFiles) && options.scalableThresholdFiles > 0) {
    extraArgs.push("--scalable-threshold-files", String(options.scalableThresholdFiles));
  }
  if (Number.isInteger(options.scalableThresholdLines) && options.scalableThresholdLines > 0) {
    extraArgs.push("--scalable-threshold-lines", String(options.scalableThresholdLines));
  }
  if (Number.isInteger(options.summaryMaxFiles) && options.summaryMaxFiles > 0) {
    extraArgs.push("--summary-max-files", String(options.summaryMaxFiles));
  }
  if (options.emitCache) {
    extraArgs.push("--emit-cache");
  }
  if (typeof options.cacheFile === "string" && options.cacheFile) {
    extraArgs.push("--cache-file", options.cacheFile);
  }

  let stdinData = editorBuffers(workspaceRoot, options.vscode);
  if (stdinData) extraArgs.push("--editor-buffers");
  if (options.cacheInput && !stdinData && typeof options.cacheInput === "object") {
    extraArgs.push("--cache-stdin");
    stdinData = JSON.stringify(options.cacheInput);
  }

  let lastError = null;
  for (const candidate of candidates) {
    const args = [
      ...candidate.prefixArgs,
      "-I",
      scriptPath,
      workspaceRoot,
      "--max-files",
      String(maxFiles),
      ...extraArgs,
    ];

    try {
      const stdout = await runStreamingPython(candidate.cmd, args, stdinData, options.shouldCancel);
      const parsed = JSON.parse(stdout);
      if (parsed && parsed.error) {
        throw new Error(parsed.error);
      }
      return parsed;
    } catch (err) {
      lastError = err;
      if (err && err.message === "Scan cancelled") {
        throw err;
      }
      // Only fall through to next candidate if executable wasn't found
      if (err.code !== "ENOENT") {
        throw err;
      }
    }
  }

  throw new Error(
    `Could not locate a Python 3 executable to run CircuitLens static analysis. ` +
      `Configure "circuitlens.pythonPath" in VS Code settings. Last error: ${lastError ? lastError.message : "unknown"}`
  );
}

function tagGraphLanguage(graph, lang) {
  if (!graph) return graph;
  if (!Array.isArray(graph.languages) || graph.languages.length === 0) {
    graph.languages = [lang];
  }
  for (const f of graph.files || []) {
    if (!f.language) f.language = lang;
  }
  if (graph.hierarchy && Array.isArray(graph.hierarchy.definitions)) {
    for (const d of graph.hierarchy.definitions) {
      if (!d.language) d.language = lang;
    }
  }
  return graph;
}

function applySingleDiscoveryMetadata(graph, discovery, maxFiles, options = {}) {
  if (!graph || !discovery) return graph;
  const partialFailure = Boolean(options.partialFailure);
  const isScalableSingle = Boolean(graph.analysisProfile === "scalable-summary");
  const filesLen = (graph.files || []).length;
  graph.unsupportedFilesCount = discovery.unsupportedCount ?? graph.unsupportedFilesCount ?? 0;

  if (partialFailure) {
    const langSet = new Set(graph.languages || []);
    if (graph.truncated && (!Array.isArray(graph.omittedFiles) || graph.omittedFiles.length === 0) && Array.isArray(discovery.omittedFiles)) {
      graph.omittedFiles = discovery.omittedFiles.filter((o) => langSet.has(o.language));
    }
    return graph;
  }

  const totalDiscoveredFiles = isScalableSingle
    ? graph.totalDiscoveredFiles || graph.summary?.totalDiscoveredFiles || filesLen
    : discovery.totalDiscoveredFiles || graph.totalDiscoveredFiles || filesLen;
  const truncated = Boolean(graph.truncated || discovery.truncated);
  const omittedFilesSample = isScalableSingle
    ? Array.isArray(graph.omittedFiles)
      ? graph.omittedFiles
      : []
    : Array.isArray(discovery.omittedFiles) && discovery.omittedFiles.length > 0
    ? discovery.omittedFiles
    : Array.isArray(graph.omittedFiles)
    ? graph.omittedFiles
    : [];
  const omittedFileCount = Math.max(0, totalDiscoveredFiles - filesLen);
  const omittedByLanguage = isScalableSingle
    ? graph.caps?.omittedByLanguage || null
    : discovery.omittedByLanguage || graph.caps?.omittedByLanguage || null;

  graph.maxFiles = maxFiles;
  graph.truncated = truncated;
  graph.totalDiscoveredFiles = totalDiscoveredFiles;
  graph.omittedFiles = omittedFilesSample;
  if (graph.summary) {
    graph.summary.totalDiscoveredFiles = totalDiscoveredFiles;
  }
  graph.caps = {
    ...(graph.caps || {}),
    filesTruncated: truncated,
    maxFiles,
    totalDiscoveredFiles,
    omittedFileCount,
    omittedFilesSample,
    omittedByLanguage,
  };

  if (truncated) {
    graph.providerNotices = Array.isArray(graph.providerNotices) ? graph.providerNotices : [];
    if (!graph.providerNotices.some((n) => n && n.message && n.message.includes("file cap"))) {
      const langs = Array.isArray(graph.languages) ? graph.languages : [];
      const langLabels = langs.map(formatLanguageLabel).join(" + ");
      const preview = omittedFilesSample.slice(0, 3).map((o) => o.path).join(", ");
      const omittedHint = preview ? ` Omitted include: ${preview}${omittedFileCount > 3 ? ` (+${omittedFileCount - 3} more)` : ""}.` : "";
      graph.providerNotices.push({
        level: "info",
        language: langs.length === 1 ? langs[0] : "mixed",
        state: "partial",
        message: `Partial scan: showing ${filesLen} of ${totalDiscoveredFiles} ${langLabels} files (limit ${maxFiles}).${omittedHint}`,
        canRetry: false,
      });
    }
  }
  return graph;
}

function opaqueIntegrationFiles(linked, graphs) {
  const ids = new Set(graphs.flatMap(g => (g.files || []).map(f => f.id)));
  return (linked.opaqueFiles || []).filter(f => {
    if (!f?.opaqueResource || !f.id || ids.has(f.id)) return false;
    ids.add(f.id);
    return true;
  });
}

function attachOpaqueIntegrationFiles(graph, linked) {
  const opaque = opaqueIntegrationFiles(linked, [graph]);
  if (!opaque.length) return;
  graph.files = [...(graph.files || []), ...opaque];
  if (graph.summary) graph.summary.fileCount = graph.files.length;
}

function mergeMultiLanguageGraphs(graphsBySlot, workspaceRoot, discovery, maxFiles, options = {}) {
  const pyGraph = graphsBySlot.python ? tagGraphLanguage(graphsBySlot.python, "python") : null;
  const cppGraph = graphsBySlot.cpp ? tagGraphLanguage(graphsBySlot.cpp, "cpp") : null;
  const jsGraph = graphsBySlot.jsts || (graphsBySlot.javascript ? tagGraphLanguage(graphsBySlot.javascript, "javascript") : null);
  const javaGraph = graphsBySlot.java ? tagGraphLanguage(graphsBySlot.java, "java") : null;
  const webGraph = graphsBySlot.web || null;

  const servedRootContext = options.servedRootContext || discoverServedRoots(workspaceRoot, options);
  if (webGraph && webGraph.webStatus && Array.isArray(servedRootContext?.roots)) {
    webGraph.webStatus.servedRoots = servedRootContext.roots;
    webGraph.webStatus.rejectedServedRoots = servedRootContext.rejectedRoots || [];
  }

  const extraEdges = [];
  if (pyGraph && cppGraph) {
    const linked = linkExplicitCrossLanguageBindings(pyGraph, cppGraph, workspaceRoot);
    extraEdges.push(...(linked.extraEdges || []));
  }
  if (pyGraph && webGraph) {
    const resLinked = linkPythonWebResourceRefs(pyGraph, webGraph);
    extraEdges.push(...(resLinked.extraEdges || []));
  }
  if (webGraph && jsGraph) {
    const scriptLinked = linkHtmlScriptRefs(webGraph, jsGraph, servedRootContext, workspaceRoot);
    extraEdges.push(...(scriptLinked.extraEdges || []));
  }
  if (jsGraph && webGraph) {
    const navLinked = linkJsWebNavRefs(jsGraph, webGraph, servedRootContext);
    extraEdges.push(...(navLinked.extraEdges || []));
    const domLinked = linkDomEventRefs(webGraph, jsGraph);
    extraEdges.push(...(domLinked.extraEdges || []));
  }

  const activeGraphsPre = [pyGraph, cppGraph, jsGraph, javaGraph, webGraph].filter(Boolean);
  const activeLangsPre = new Set(activeGraphsPre.flatMap((g) => g.languages || []));
  const intLinked = linkIntegrationBindings(
    { pyGraph, cppGraph, jsGraph, javaGraph, webGraph },
    workspaceRoot,
    activeLangsPre
  );
  extraEdges.push(...(intLinked.extraEdges || []));
  extraEdges.push(...linkWebCandidates(webGraph, jsGraph, servedRootContext, workspaceRoot,
    [...(webGraph?.workspaceEdges || []), ...extraEdges]));

  const activeGraphs =[pyGraph, cppGraph, jsGraph, javaGraph, webGraph].filter(Boolean);
  if (activeGraphs.length === 1) {
    const single = activeGraphs[0];
    attachOpaqueIntegrationFiles(single, intLinked);
    if (extraEdges.length > 0) {
      single.workspaceEdges = [
        ...(single.workspaceEdges || []),
        ...extraEdges,
      ].sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));
      if (single.summary) single.summary.workspaceEdgeCount = single.workspaceEdges.length;
    }
    return applySingleDiscoveryMetadata(single, discovery, maxFiles, {
      partialFailure: Boolean(options.partialFailure),
    });
  }

  const mergedLangSet = new Set();
  for (const g of activeGraphs) {
    for (const l of g.languages || []) mergedLangSet.add(l);
  }
  const languages = CANONICAL_LANGUAGES.filter((l) => mergedLangSet.has(l));

  const files = activeGraphs
    .flatMap((g) => g.files || [])
    .concat(opaqueIntegrationFiles(intLinked, activeGraphs))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const workspaceEdges = [
    ...activeGraphs.flatMap((g) => g.workspaceEdges || []),
    ...extraEdges,
  ].sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));

  const definitions = activeGraphs
    .flatMap((g) => (g.hierarchy && g.hierarchy.definitions) || [])
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : (a.line || 0) - (b.line || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));

  const entrySeeds = activeGraphs
    .flatMap((g) => (g.hierarchy && g.hierarchy.entrySeeds) || [])
    .sort((a, b) => a.file.localeCompare(b.file) || (a.line || 0) - (b.line || 0) || a.defId.localeCompare(b.defId));

  const providerNotices = activeGraphs.flatMap((g) =>
    Array.isArray(g.providerNotices) ? g.providerNotices : []
  );

  const isScalable = Boolean(pyGraph && pyGraph.analysisProfile === "scalable-summary");
  const totalDiscoveredFiles = isScalable
    ? activeGraphs.reduce(
        (sum, g) => sum + (g.totalDiscoveredFiles || g.summary?.totalDiscoveredFiles || (g.files || []).length),
        0
      )
    : discovery.totalDiscoveredFiles ||
      activeGraphs.reduce((sum, g) => sum + (g.totalDiscoveredFiles || (g.files || []).length), 0);

  const truncated = activeGraphs.some((g) => Boolean(g.truncated)) || Boolean(discovery.truncated);
  const omittedFilesSample = Array.isArray(discovery.omittedFiles) && discovery.omittedFiles.length > 0
    ? discovery.omittedFiles
    : activeGraphs.flatMap((g) => (Array.isArray(g.omittedFiles) ? g.omittedFiles : [])).slice(0, 50);
  const omittedFileCount = Math.max(0, totalDiscoveredFiles - files.length);

  if (truncated && !providerNotices.some((n) => n && n.message && n.message.includes("file cap"))) {
    const langLabels = languages.map(formatLanguageLabel).join(" + ");
    const preview = omittedFilesSample.slice(0, 3).map((o) => o.path).join(", ");
    const omittedHint = preview ? ` Omitted include: ${preview}${omittedFileCount > 3 ? ` (+${omittedFileCount - 3} more)` : ""}.` : "";
    providerNotices.push({
      level: "info",
      language: "mixed",
      state: "partial",
      message: `Partial mixed scan: showing ${files.length} of ${totalDiscoveredFiles} ${langLabels} files (limit ${maxFiles}).${omittedHint}`,
      canRetry: false,
    });
  }

  const pyCaps = pyGraph?.caps || {};
  const jsCaps = jsGraph?.caps || {};
  const javaCaps = javaGraph?.caps || {};
  const webCaps = webGraph?.caps || {};
  const defsTruncated = activeGraphs.some((g) => Boolean(g.hierarchy && g.hierarchy.defsTruncated));
  const defsTruncatedFiles = Array.from(new Set([
    ...(Array.isArray(pyCaps.defsTruncatedFiles) ? pyCaps.defsTruncatedFiles : []),
    ...(Array.isArray(jsCaps.defsTruncatedFiles) ? jsCaps.defsTruncatedFiles : []),
    ...(Array.isArray(javaCaps.defsTruncatedFiles) ? javaCaps.defsTruncatedFiles : []),
    ...(Array.isArray(webCaps.defsTruncatedFiles) ? webCaps.defsTruncatedFiles : []),
  ])).sort();
  const mergedCaps = {
    ...(pyGraph?.caps || {}),
    filesTruncated: truncated,
    maxFiles,
    totalDiscoveredFiles,
    omittedFileCount,
    omittedFilesSample,
    omittedByLanguage: discovery.omittedByLanguage || null,
    defsTruncated,
    defsTruncatedFiles,
    jsTokensCappedFiles: jsCaps.jsTokensCappedFiles || [],
    javaTokensCappedFiles: javaCaps.javaTokensCappedFiles || [],
    htmlElementsCappedFiles: webCaps.htmlElementsCappedFiles || [],
    cssRulesCappedFiles: webCaps.cssRulesCappedFiles || [],
    webEdgesCappedFiles: webCaps.webEdgesCappedFiles || [],
    webPropagationCappedFiles: webCaps.webPropagationCappedFiles || [],
    oversizedFiles: [
      ...(Array.isArray(jsCaps.oversizedFiles) ? jsCaps.oversizedFiles : []),
      ...(Array.isArray(javaCaps.oversizedFiles) ? javaCaps.oversizedFiles : []),
      ...(Array.isArray(webCaps.oversizedFiles) ? webCaps.oversizedFiles : []),
    ],
  };

  const pySummary = pyGraph?.summary || {};
  return {
    schemaVersion: "1.5.0",
    analysisMode: "mixed",
    analysisProfile: isScalable ? "scalable-summary" : "full",
    scalableReason: pyGraph?.scalableReason,
    executedTargetCode: false,
    languages,
    pyStatus: pyGraph ? pyGraph.pyStatus || null : null,
    cppStatus: cppGraph ? cppGraph.cppStatus || null : null,
    jsStatus: jsGraph ? jsGraph.jsStatus || null : null,
    tsStatus: jsGraph ? jsGraph.tsStatus || null : null,
    javaStatus: javaGraph ? javaGraph.javaStatus || null : null,
    webStatus: webGraph ? webGraph.webStatus || null : null,
    providerNotices,
    workspaceRoot: path.resolve(workspaceRoot),
    truncated,
    maxFiles,
    detailedLimit: pyGraph?.detailedLimit,
    totalDiscoveredFiles,
    omittedFiles: omittedFilesSample,
    unsupportedFilesCount: discovery.unsupportedCount || 0,
    caps: mergedCaps,
    scanStats: pyGraph?.scanStats || null,
    summary: {
      fileCount: files.length,
      totalDiscoveredFiles,
      workspaceEdgeCount: workspaceEdges.length,
      parseErrors: activeGraphs.reduce((sum, g) => sum + (g.summary?.parseErrors || 0), 0),
      dynamicRefCount: activeGraphs.reduce((sum, g) => sum + (g.summary?.dynamicRefCount || 0), 0),
      unresolvedRefCount: files.reduce(
        (acc, f) => acc + (f.metrics?.unresolvedRefs || 0) + (f.metrics?.unresolvedImports || 0),
        0
      ),
      diagnosticCount: activeGraphs.reduce((sum, g) => sum + (g.summary?.diagnosticCount || 0), 0),
      confirmedErrorCount: pySummary.confirmedErrorCount || 0,
      probableErrorCount: pySummary.probableErrorCount || 0,
      dataFlowNodes: pySummary.dataFlowNodes || 0,
      dataFlowEdges: pySummary.dataFlowEdges || 0,
      definitionCount: definitions.length,
      entrySeedCount: entrySeeds.length,
    },
    files,
    workspaceEdges,
    dynamicWireEvidence: pyGraph?.dynamicWireEvidence || [],
    hierarchy: {
      definitions,
      entrySeeds,
      defsTruncated,
    },
    diagnostics: activeGraphs.flatMap((g) => g.diagnostics || []),
    dataFlow: pyGraph?.dataFlow || { nodes: [], edges: [], stats: { nodeCount: 0, edgeCount: 0 } },
  };
}

async function runPythonAnalyzedAndEnriched(workspaceRoot, pyOpts, runtime, pyFilesHint = null) {
  const incCache = pyOpts.incrementalCache || null;
  let pyGraph = null;
  let fp = null;
  if (incCache && Array.isArray(pyFilesHint) && pyFilesHint.length > 0 && !pyOpts.skipPythonCache) {
    fp = incCache.buildPythonFingerprint(workspaceRoot, pyFilesHint, pyOpts);
    pyGraph = incCache.getCachedPythonGraph(fp);
  }
  if (!pyGraph) {
    pyGraph = tagGraphLanguage(await runPythonWorkspaceAnalyzer(workspaceRoot, pyOpts), "python");
    if (incCache && fp && !pyGraph.truncated && !pyGraph.error) {
      incCache.setCachedPythonGraph(fp, pyGraph);
    }
  }
  if (runtime && pyOpts.vscode?.commands?.executeCommand && !pyOpts.skipPythonProviderEnrich) {
    await enrichPythonGraphWithProvider(pyGraph, workspaceRoot, { ...pyOpts, providerRuntime: runtime });
  }
  return pyGraph;
}

function applyProviderGatingMetadata(graph, gatingInfo) {
  if (!graph || !gatingInfo) return graph;
  graph.disabledLanguages = gatingInfo.disabledLanguages;
  graph.providerReadiness = gatingInfo.providerReadiness;
  if (gatingInfo.discoveredLanguages) {
    graph.discoveredLanguages = gatingInfo.discoveredLanguages;
  }
  if (gatingInfo.disabledNotices.length > 0) {
    const existing = Array.isArray(graph.providerNotices) ? graph.providerNotices : [];
    graph.providerNotices = [...gatingInfo.disabledNotices, ...existing];
  }
  return graph;
}

/**
 * Route workspace analysis to Python AST, VS Code C++ provider, offline HTML/CSS analyzers,
 * or any present combination unified into one shared graph.
 *
 * @param {string} workspaceRoot
 * @param {object} [options]
 * @returns {Promise<object>}
 */
async function analyzeWorkspace(workspaceRoot, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 250;
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const runtime =
    options.providerRuntime ||
    (options.vscode ? new ProviderRuntime({ vscode: options.vscode }) : null);
  const incCache = options.incrementalCache || null;
  const progress = createScanProgress(options.onProgress);
  progress.phase("discovering");
  await progress.flush();
  if (shouldCancel()) throw new Error("Scan cancelled");
  const baseServedRootContext = incCache
    ? incCache.getConfigCached(
        "servedRoots",
        workspaceRoot,
        JSON.stringify(options.webRoots || []),
        () => discoverServedRoots(workspaceRoot, options)
      )
    : discoverServedRoots(workspaceRoot, options);
  const analysisOpts = runtime
    ? { ...options, providerRuntime: runtime, servedRootContext: baseServedRootContext }
    : { ...options, servedRootContext: baseServedRootContext };
  if (options.onProgress) analysisOpts.onFilesDone = progress.filesDone;

  const discovery = discoverWorkspaceFiles(workspaceRoot, {
    maxFiles,
    vscode: options.vscode || null,
    preferredLanguage: options.preferredLanguage || null,
    activeFileRel: options.activeFileRel || null,
    activeLanguage: options.activeLanguage || null,
    sampleCap: options.sampleCap,
  });

  if (shouldCancel()) {
    throw new Error("Scan cancelled");
  }

  let gatingInfo = null;
  if (runtime && runtime.isStrictReadinessEnabled(analysisOpts) && discovery.languages.length > 0) {
    const originalDiscovered = discovery.languages.slice();
    let checkedLanguages = 0;
    const reportChecked = () => progress.phase("checking", {
      completed: checkedLanguages, total: originalDiscovered.length, unit: "languages",
    });
    reportChecked();
    const readiness = await runtime.evaluateAllDiscoveredLanguages(discovery, workspaceRoot, {
      ...analysisOpts,
      onLanguageChecked: () => { checkedLanguages += 1; reportChecked(); },
    });
    const activeSet = new Set(readiness.activeLanguages);
    const disabledSet = new Set(readiness.disabledLanguages.map((d) => d.language));

    if (!activeSet.has("python")) {
      discovery.pythonFiles = [];
      discovery.totalPython = 0;
    }
    if (!activeSet.has("cpp")) {
      discovery.cppFiles = [];
      discovery.totalCpp = 0;
    }
    if (!activeSet.has("javascript")) {
      discovery.javascriptFiles = [];
      discovery.totalJavascript = 0;
    }
    if (!activeSet.has("typescript")) {
      discovery.typescriptFiles = [];
      discovery.totalTypescript = 0;
    }
    if (!activeSet.has("java")) {
      discovery.javaFiles = [];
      discovery.totalJava = 0;
    }
    if (!activeSet.has("html")) {
      discovery.htmlFiles = [];
      discovery.totalHtml = 0;
    }
    if (!activeSet.has("css")) {
      discovery.cssFiles = [];
      discovery.totalCss = 0;
    }

    discovery.languages = readiness.activeLanguages.slice();
    discovery.bothLanguagesPresent = discovery.languages.length > 1;
    if (discovery.languages.length > 1) {
      discovery.mode = "mixed";
      discovery.selectedLanguage = "mixed";
    } else if (discovery.languages.length === 1) {
      discovery.mode = discovery.languages[0];
      discovery.selectedLanguage = discovery.languages[0];
    } else {
      discovery.mode = "providers-unavailable";
      discovery.selectedLanguage = null;
    }
    if (Array.isArray(discovery.omittedFiles)) {
      discovery.omittedFiles = discovery.omittedFiles.filter((o) => activeSet.has(o.language));
    }
    if (discovery.omittedByLanguage) {
      for (const dl of disabledSet) delete discovery.omittedByLanguage[dl];
    }
    discovery.totalDiscoveredFiles =
      (activeSet.has("python") ? discovery.totalPython : 0) +
      (activeSet.has("cpp") ? discovery.totalCpp : 0) +
      (activeSet.has("javascript") ? discovery.totalJavascript : 0) +
      (activeSet.has("typescript") ? discovery.totalTypescript : 0) +
      (activeSet.has("java") ? discovery.totalJava : 0) +
      (activeSet.has("html") ? discovery.totalHtml : 0) +
      (activeSet.has("css") ? discovery.totalCss : 0);
    discovery.truncated =
      (activeSet.has("python") && discovery.totalPython > discovery.pythonFiles.length) ||
      (activeSet.has("cpp") && discovery.totalCpp > discovery.cppFiles.length) ||
      (activeSet.has("javascript") && discovery.totalJavascript > discovery.javascriptFiles.length) ||
      (activeSet.has("typescript") && discovery.totalTypescript > discovery.typescriptFiles.length) ||
      (activeSet.has("java") && discovery.totalJava > discovery.javaFiles.length) ||
      (activeSet.has("html") && discovery.totalHtml > discovery.htmlFiles.length) ||
      (activeSet.has("css") && discovery.totalCss > discovery.cssFiles.length);

    const disabledNotices = readiness.disabledLanguages.map((d) => ({
      level: "warning",
      language: d.language,
      state: d.state,
      message: d.message,
      canRetry: Boolean(d.canRetry),
      shouldAutoRetry: Boolean(d.shouldAutoRetry),
    }));

    gatingInfo = {
      discoveredLanguages: originalDiscovered,
      disabledLanguages: readiness.disabledLanguages,
      providerReadiness: readiness.results,
      disabledNotices,
    };
  }

  // Python summary mode can analyze more files than discovery lists. Without an
  // exact total, the panel shows activity instead of a percentage.
  progress.startFiles(
    discovery.totalPython > discovery.pythonFiles.length
      ? null
      : [
          ...discovery.pythonFiles, ...discovery.cppFiles, ...discovery.javascriptFiles,
          ...discovery.typescriptFiles, ...discovery.javaFiles, ...discovery.htmlFiles, ...discovery.cssFiles,
        ]
  );

  if (discovery.mode === "mixed") {
    const tasks = [];
    const needPy = discovery.languages.includes("python");
    const needCpp = discovery.languages.includes("cpp");
    const needJs = discovery.languages.includes("javascript");
    const needTs = discovery.languages.includes("typescript");
    const needJava = discovery.languages.includes("java");
    const needWeb = discovery.languages.includes("html") || discovery.languages.includes("css");

    if (needPy) {
      const pyOpts = {
        ...analysisOpts,
        maxFiles: discovery.pyMaxFiles || maxFiles,
      };
      tasks.push({
        slot: "python",
        promise: runPythonAnalyzedAndEnriched(workspaceRoot, pyOpts, runtime, discovery.pythonFiles),
      });
    }
    if (needCpp) {
      const cppOpts = {
        ...analysisOpts,
        maxFiles: discovery.cppMaxFiles || maxFiles,
        truncated: discovery.totalCpp > (discovery.cppMaxFiles || maxFiles),
        totalDiscoveredFiles: discovery.totalCpp,
      };
      tasks.push({
        slot: "cpp",
        promise: analyzeCppWorkspace(workspaceRoot, discovery.cppFiles, cppOpts),
      });
    }
    if (needJs || needTs) {
      const jsBudget = needJs ? (discovery.jsMaxFiles || maxFiles) : 0;
      const tsBudget = needTs ? (discovery.tsMaxFiles || maxFiles) : 0;
      const totalJsTs = (needJs ? discovery.totalJavascript || discovery.javascriptFiles.length : 0) +
        (needTs ? discovery.totalTypescript || discovery.typescriptFiles.length : 0);
      const jsTsTruncated =
        (needJs && (discovery.totalJavascript || 0) > (discovery.jsMaxFiles || maxFiles)) ||
        (needTs && (discovery.totalTypescript || 0) > (discovery.tsMaxFiles || maxFiles));
      const jsTsOpts = {
        ...analysisOpts,
        maxFiles: jsBudget + tsBudget || maxFiles,
        truncated: jsTsTruncated,
        totalDiscoveredFiles: totalJsTs,
      };
      tasks.push({
        slot: "jsts",
        promise: analyzeJsTsWorkspace(
          workspaceRoot,
          {
            jsFiles: needJs ? discovery.javascriptFiles : [],
            tsFiles: needTs ? discovery.typescriptFiles : [],
          },
          jsTsOpts
        ),
      });
    }
    if (needJava) {
      const javaOpts = {
        ...analysisOpts,
        maxFiles: discovery.javaMaxFiles || maxFiles,
        truncated: discovery.totalJava > (discovery.javaMaxFiles || maxFiles),
        totalDiscoveredFiles: discovery.totalJava,
      };
      tasks.push({
        slot: "java",
        promise: analyzeJavaWorkspace(workspaceRoot, discovery.javaFiles, javaOpts),
      });
    }
    if (needWeb) {
      const webBudget = (discovery.htmlMaxFiles || 0) + (discovery.cssMaxFiles || 0) || maxFiles;
      const webTotal = (discovery.totalHtml || 0) + (discovery.totalCss || 0);
      const webTruncated =
        (discovery.totalHtml || 0) > (discovery.htmlMaxFiles || maxFiles) ||
        (discovery.totalCss || 0) > (discovery.cssMaxFiles || maxFiles);
      tasks.push({
        slot: "web",
        promise: analyzeWebWorkspace(workspaceRoot, discovery.htmlFiles, discovery.cssFiles, {
          ...analysisOpts,
          maxFiles: webBudget,
          truncated: webTruncated,
          totalDiscoveredFiles: webTotal,
        }),
      });
    }

    const filesBySlot = {
      python: discovery.pythonFiles,
      cpp: discovery.cppFiles,
      jsts: [...discovery.javascriptFiles, ...discovery.typescriptFiles],
      java: discovery.javaFiles,
      web: [...discovery.htmlFiles, ...discovery.cssFiles],
    };
    const settled = await Promise.allSettled(tasks.map((t) => t.promise.then((graph) => {
      progress.filesDone(filesBySlot[t.slot]);
      return graph;
    })));

    if (shouldCancel()) {
      throw new Error("Scan cancelled");
    }
    for (const r of settled) {
      if (r.status === "rejected" && r.reason?.message === "Scan cancelled") {
        throw new Error("Scan cancelled");
      }
    }

    const fulfilled = {};
    const failedNotices = [];
    let firstError = null;
    for (let i = 0; i < tasks.length; i += 1) {
      const slot = tasks[i].slot;
      const res = settled[i];
      if (res.status === "fulfilled") {
        fulfilled[slot] = res.value;
      } else {
        if (!firstError) firstError = res.reason;
        const reasonMsg = res.reason instanceof Error ? res.reason.message : String(res.reason);
        const langLabel = slot === "python" ? "Python" : slot === "cpp" ? "C++" : slot === "java" ? "Java" : slot === "jsts" || slot === "javascript" ? "JavaScript/TypeScript" : "Web (HTML/CSS)";
        const hint = slot === "python"
          ? `configure "circuitlens.pythonPath" or click Retry / Rescan.`
          : `click Retry / Rescan to try again.`;
        failedNotices.push({
          level: "warning",
          language: slot,
          state: "error",
          message: `${langLabel} analyzer failed (${reasonMsg}). Showing remaining files — ${hint}`,
          canRetry: true,
        });
      }
    }

    if (Object.keys(fulfilled).length === 0) {
      throw firstError || new Error("All workspace analyzers failed.");
    }

    progress.phase("building");
    await progress.flush();
    if (shouldCancel()) throw new Error("Scan cancelled");

    const dynamicMounts = [
      ...(Array.isArray(fulfilled.python?.servedMounts) ? fulfilled.python.servedMounts : []),
      ...(Array.isArray(fulfilled.jsts?.servedMounts) ? fulfilled.jsts.servedMounts : []),
      ...corroborateNodeServedRoots(workspaceRoot, fulfilled.web, fulfilled.jsts, baseServedRootContext.roots),
    ];
    let mergedServedContext = baseServedRootContext;
    if (dynamicMounts.length > 0) {
      mergedServedContext = discoverServedRoots(workspaceRoot, {
        ...options,
        extraServedRoots: dynamicMounts,
      });
      if (
        fulfilled.web &&
        (mergedServedContext.roots || []).length > (baseServedRootContext.roots || []).length
      ) {
        const webBudget = (discovery.htmlMaxFiles || 0) + (discovery.cssMaxFiles || 0) || maxFiles;
        const webTotal = (discovery.totalHtml || 0) + (discovery.totalCss || 0);
        const webTruncated =
          (discovery.totalHtml || 0) > (discovery.htmlMaxFiles || maxFiles) ||
          (discovery.totalCss || 0) > (discovery.cssMaxFiles || maxFiles);
        fulfilled.web = await analyzeWebWorkspace(workspaceRoot, discovery.htmlFiles, discovery.cssFiles, {
          ...analysisOpts,
          servedRootContext: mergedServedContext,
          maxFiles: webBudget,
          truncated: webTruncated,
          totalDiscoveredFiles: webTotal,
        });
      }
    }

    const merged = mergeMultiLanguageGraphs(fulfilled, workspaceRoot, discovery, maxFiles, {
      partialFailure: failedNotices.length > 0,
      servedRootContext: mergedServedContext,
      webRoots: options.webRoots,
      vscode: options.vscode,
    });
    if (failedNotices.length > 0) {
      merged.providerNotices = [...(merged.providerNotices || []), ...failedNotices];
    }
    return applyProviderGatingMetadata(merged, gatingInfo);
  }

  if (discovery.mode === "python") {
    const pyGraph = await runPythonAnalyzedAndEnriched(workspaceRoot, analysisOpts, runtime, discovery.pythonFiles);
    progress.filesDone(discovery.pythonFiles);
    const pyInt = linkIntegrationBindings({ pyGraph }, workspaceRoot, new Set(["python"]));
    attachOpaqueIntegrationFiles(pyGraph, pyInt);
    if (pyInt.extraEdges.length > 0) {
      pyGraph.workspaceEdges = [...(pyGraph.workspaceEdges || []), ...pyInt.extraEdges]
        .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));
      if (pyGraph.summary) pyGraph.summary.workspaceEdgeCount = pyGraph.workspaceEdges.length;
    }
    pyGraph.unsupportedFilesCount = discovery.unsupportedCount || 0;
    if (discovery.bothLanguagesPresent) {
      pyGraph.otherLanguageAvailable = "cpp";
      pyGraph.providerNotices = [
        ...(pyGraph.providerNotices || []),
        {
          level: "info",
          language: "python",
          state: "info",
          message: "Other supported files also exist here (showing Python map).",
          canRetry: false,
        },
      ];
    }
    return applyProviderGatingMetadata(pyGraph, gatingInfo);
  }

  if (discovery.mode === "cpp") {
    const cppGraph = tagGraphLanguage(
      await analyzeCppWorkspace(workspaceRoot, discovery.cppFiles, {
        ...analysisOpts,
        maxFiles,
        truncated: discovery.truncated,
        totalDiscoveredFiles: discovery.totalDiscoveredFiles,
      }),
      "cpp"
    );
    progress.filesDone(discovery.cppFiles);
    if (discovery.truncated) {
      cppGraph.omittedFiles = discovery.omittedFiles || [];
      cppGraph.caps = {
        filesTruncated: true,
        maxFiles,
        totalDiscoveredFiles: discovery.totalDiscoveredFiles,
        omittedFileCount: Math.max(0, (discovery.totalDiscoveredFiles || 0) - cppGraph.files.length),
        omittedFilesSample: discovery.omittedFiles || [],
        omittedByLanguage: discovery.omittedByLanguage || null,
      };
    }
    if (discovery.bothLanguagesPresent) {
      cppGraph.otherLanguageAvailable = "python";
      cppGraph.providerNotices.push({
        level: "info",
        language: "cpp",
        state: "info",
        message: "Other supported files also exist here (showing C++ map).",
        canRetry: false,
      });
    }
    return applyProviderGatingMetadata(cppGraph, gatingInfo);
  }

  if (discovery.mode === "javascript") {
    const jsGraph = tagGraphLanguage(
      await analyzeJsWorkspace(workspaceRoot, discovery.javascriptFiles, {
        ...analysisOpts,
        maxFiles,
        truncated: discovery.truncated,
        totalDiscoveredFiles: discovery.totalDiscoveredFiles,
      }),
      "javascript"
    );
    progress.filesDone(discovery.javascriptFiles);
    const jsInt = linkIntegrationBindings({ jsGraph }, workspaceRoot, new Set(["javascript"]));
    attachOpaqueIntegrationFiles(jsGraph, jsInt);
    if (jsInt.extraEdges.length > 0) {
      jsGraph.workspaceEdges = [...(jsGraph.workspaceEdges || []), ...jsInt.extraEdges]
        .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));
      if (jsGraph.summary) jsGraph.summary.workspaceEdgeCount = jsGraph.workspaceEdges.length;
    }
    applySingleDiscoveryMetadata(jsGraph, discovery, maxFiles);
    if (discovery.bothLanguagesPresent) {
      const other = (discovery.presentLanguages || []).find((l) => l !== "javascript");
      jsGraph.otherLanguageAvailable = other || null;
      jsGraph.providerNotices = [
        ...(jsGraph.providerNotices || []),
        {
          level: "info",
          language: "javascript",
          state: "info",
          message: "Other supported files also exist here (showing JavaScript map).",
          canRetry: false,
        },
      ];
    }
    return applyProviderGatingMetadata(jsGraph, gatingInfo);
  }

  if (discovery.mode === "typescript") {
    const tsGraph = tagGraphLanguage(
      await analyzeTsWorkspace(workspaceRoot, discovery.typescriptFiles, {
        ...analysisOpts,
        maxFiles,
        truncated: discovery.truncated,
        totalDiscoveredFiles: discovery.totalDiscoveredFiles,
      }),
      "typescript"
    );
    progress.filesDone(discovery.typescriptFiles);
    const tsInt = linkIntegrationBindings({ jsGraph: tsGraph }, workspaceRoot, new Set(["typescript"]));
    attachOpaqueIntegrationFiles(tsGraph, tsInt);
    if (tsInt.extraEdges.length > 0) {
      tsGraph.workspaceEdges = [...(tsGraph.workspaceEdges || []), ...tsInt.extraEdges]
        .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));
      if (tsGraph.summary) tsGraph.summary.workspaceEdgeCount = tsGraph.workspaceEdges.length;
    }
    applySingleDiscoveryMetadata(tsGraph, discovery, maxFiles);
    if (discovery.bothLanguagesPresent) {
      const other = (discovery.presentLanguages || []).find((l) => l !== "typescript");
      tsGraph.otherLanguageAvailable = other || null;
      tsGraph.providerNotices = [
        ...(tsGraph.providerNotices || []),
        {
          level: "info",
          language: "typescript",
          state: "info",
          message: "Other supported files also exist here (showing TypeScript map).",
          canRetry: false,
        },
      ];
    }
    return applyProviderGatingMetadata(tsGraph, gatingInfo);
  }

  if (discovery.mode === "java") {
    const javaGraph = tagGraphLanguage(
      await analyzeJavaWorkspace(workspaceRoot, discovery.javaFiles, {
        ...analysisOpts,
        maxFiles,
        truncated: discovery.truncated,
        totalDiscoveredFiles: discovery.totalDiscoveredFiles,
      }),
      "java"
    );
    progress.filesDone(discovery.javaFiles);
    const javaInt = linkIntegrationBindings({ javaGraph }, workspaceRoot, new Set(["java"]));
    attachOpaqueIntegrationFiles(javaGraph, javaInt);
    if (javaInt.extraEdges.length > 0) {
      javaGraph.workspaceEdges = [...(javaGraph.workspaceEdges || []), ...javaInt.extraEdges]
        .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));
      if (javaGraph.summary) javaGraph.summary.workspaceEdgeCount = javaGraph.workspaceEdges.length;
    }
    applySingleDiscoveryMetadata(javaGraph, discovery, maxFiles);
    if (discovery.bothLanguagesPresent) {
      const other = (discovery.presentLanguages || []).find((l) => l !== "java");
      javaGraph.otherLanguageAvailable = other || null;
      javaGraph.providerNotices = [
        ...(javaGraph.providerNotices || []),
        {
          level: "info",
          language: "java",
          state: "info",
          message: "Other supported files also exist here (showing Java map).",
          canRetry: false,
        },
      ];
    }
    return applyProviderGatingMetadata(javaGraph, gatingInfo);
  }

  if (discovery.mode === "html" || discovery.mode === "css") {
    const webGraph = await analyzeWebWorkspace(workspaceRoot, discovery.htmlFiles, discovery.cssFiles, {
      ...analysisOpts,
      maxFiles,
      truncated: discovery.truncated,
      totalDiscoveredFiles: discovery.totalDiscoveredFiles,
    });
    webGraph.workspaceEdges = [...webGraph.workspaceEdges,
      ...linkWebCandidates(webGraph, null, discoverServedRoots(workspaceRoot, options), workspaceRoot, webGraph.workspaceEdges)];
    if (webGraph.summary) webGraph.summary.workspaceEdgeCount = webGraph.workspaceEdges.length;
    progress.filesDone([...discovery.htmlFiles, ...discovery.cssFiles]);
    if (discovery.truncated) {
      webGraph.omittedFiles = discovery.omittedFiles || [];
      webGraph.caps = {
        ...(webGraph.caps || {}),
        filesTruncated: true,
        maxFiles,
        totalDiscoveredFiles: discovery.totalDiscoveredFiles,
        omittedFileCount: Math.max(0, (discovery.totalDiscoveredFiles || 0) - webGraph.files.length),
        omittedFilesSample: discovery.omittedFiles || [],
        omittedByLanguage: discovery.omittedByLanguage || null,
      };
    }
    return applyProviderGatingMetadata(webGraph, gatingInfo);
  }

  // Unsupported, empty, or all-providers-disabled workspace: return honest empty graph without fallback
  return applyProviderGatingMetadata({
    schemaVersion: "1.5.0",
    analysisMode: discovery.mode === "providers-unavailable" ? "providers-unavailable" : "unsupported",
    analysisProfile: "full",
    executedTargetCode: false,
    languages: [],
    providerNotices: [],
    workspaceRoot: path.resolve(workspaceRoot),
    truncated: false,
    maxFiles,
    totalDiscoveredFiles: 0,
    unsupportedFilesCount: discovery.unsupportedCount || 0,
    summary: {
      fileCount: 0,
      totalDiscoveredFiles: 0,
      workspaceEdgeCount: 0,
      parseErrors: 0,
      dynamicRefCount: 0,
      unresolvedRefCount: 0,
      diagnosticCount: 0,
      dataFlowNodes: 0,
      dataFlowEdges: 0,
      definitionCount: 0,
      entrySeedCount: 0,
    },
    files: [],
    workspaceEdges: [],
    hierarchy: { definitions: [], entrySeeds: [], defsTruncated: false },
    diagnostics: [],
    dataFlow: { nodes: [], edges: [], stats: { nodeCount: 0, edgeCount: 0 } },
  }, gatingInfo);
}

/**
 * Build on-demand full internal/callable/dataFlow details for a single file
 * in scalable summary mode without keeping ASTs in memory.
 *
 * @param {string} workspaceRoot
 * @param {string} relPath
 * @param {object} [options]
 * @returns {Promise<object>}
 */
async function inspectWorkspaceFile(workspaceRoot, relPath, options = {}) {
  const root = path.resolve(workspaceRoot);
  const normRel = String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!isSafeWorkspaceRegularFile(root, normRel)) {
    return { error: `Refused to inspect unsafe or missing file: ${relPath}` };
  }
  const lang = detectFileLanguage(normRel, { hasCppContext: true });
  if (options.disabledLanguages && (options.disabledLanguages instanceof Set ? options.disabledLanguages.has(lang) : Array.isArray(options.disabledLanguages) && options.disabledLanguages.includes(lang))) {
    return { error: `${formatLanguageLabel(lang)} is disabled because no working language provider is active.` };
  }
  if (lang === "html" || lang === "css") {
    if (options.expanded || options.forOmitted || options.maxHtmlElements || options.maxCssRules) {
      return inspectSingleWebFile(root, normRel, options);
    }
    return { fileId: normRel, detailLoaded: true };
  }
  if (lang === "javascript" || lang === "typescript") {
    if (options.forOmitted || options.expanded) {
      const jsGraph = lang === "typescript"
        ? await analyzeTsWorkspace(root, [normRel], options)
        : await analyzeJsWorkspace(root, [normRel], options);
      const targetFile = (jsGraph.files || []).find((f) => f.id === normRel) || null;
      if (!targetFile) return { error: `Could not read ${normRel}` };
      return {
        fileId: normRel,
        detailLoaded: true,
        file: targetFile,
        definitions: (jsGraph.hierarchy?.definitions || []).filter((d) => d.file === normRel),
        caps: jsGraph.caps,
      };
    }
    return { fileId: normRel, detailLoaded: true };
  }
  if (lang === "java") {
    if (options.forOmitted || options.expanded) {
      const javaGraph = await analyzeJavaWorkspace(root, [normRel], options);
      const targetFile = (javaGraph.files || []).find((f) => f.id === normRel) || null;
      if (!targetFile) return { error: `Could not read ${normRel}` };
      return {
        fileId: normRel,
        detailLoaded: true,
        file: targetFile,
        definitions: (javaGraph.hierarchy?.definitions || []).filter((d) => d.file === normRel),
        caps: javaGraph.caps,
      };
    }
    return { fileId: normRel, detailLoaded: true };
  }
  if (lang === "cpp") {
    if (options.forOmitted) {
      return {
        fileId: normRel,
        path: normRel,
        name: path.posix.basename(normRel),
        language: "cpp",
        detailLoaded: true,
        providerOnly: true,
      };
    }
    return { fileId: normRel, detailLoaded: true };
  }
  if (lang !== "python") {
    return { error: `Unsupported file type for inspection: ${relPath}` };
  }
  const extensionRoot = options.extensionRoot || path.resolve(__dirname, "..");
  const scriptPath = path.join(extensionRoot, "analyzer", "analyze_python.py");
  const candidates = getPythonCandidates(options.pythonPath);
  const summaryMaxFiles =
    Number.isInteger(options.summaryMaxFiles) && options.summaryMaxFiles > 0 ? options.summaryMaxFiles : 100000;

  let lastError = null;
  for (const candidate of candidates) {
    const args = [
      ...candidate.prefixArgs,
      "-I",
      scriptPath,
      workspaceRoot,
      "--inspect-file",
      String(relPath),
      "--summary-max-files",
      String(summaryMaxFiles),
    ];
    const buffers = editorBuffers(workspaceRoot, options.vscode);
    if (buffers) args.push("--editor-buffers");
    try {
      const stdout = await runStreamingPython(candidate.cmd, args, buffers);
      const parsed = JSON.parse(stdout);
      if (parsed && parsed.error) {
        throw new Error(parsed.error);
      }
      return parsed;
    } catch (err) {
      lastError = err;
      if (err.code !== "ENOENT") {
        throw err;
      }
    }
  }

  throw new Error(
    `Could not locate a Python 3 executable for single-file inspection. Last error: ${lastError ? lastError.message : "unknown"}`
  );
}

async function analyzeWorkspaceWithWires(workspaceRoot, options = {}) {
  const graph = await analyzeWorkspace(workspaceRoot, options);
  const progress = createScanProgress(options.onProgress);
  progress.phase("building");
  await progress.flush();
  if (typeof options.shouldCancel === "function" && options.shouldCancel()) throw new Error("Scan cancelled");
  return addDynamicWires(graph, workspaceRoot, options);
}

module.exports = {
  analyzeWorkspace: analyzeWorkspaceWithWires,
  inspectWorkspaceFile,
  getPythonCandidates,
  MAX_ANALYZER_STREAM_BYTES,
};
