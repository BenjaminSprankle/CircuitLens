const { pythonNamedBindingAt, matchPythonCallable } = require("./pythonProviderIdentity");
const fs = require("fs");
const path = require("path");
const { toPosixRel } = require("./languageRouter");
const { uriToFsPath } = require("./providerRuntime");
const { trackFileQueue } = require("./scanProgress");

const DEFAULT_PY_SYMBOL_FILE_BUDGET = Number.POSITIVE_INFINITY;
const DEFAULT_PY_IMPORT_DEF_BUDGET = Number.POSITIVE_INFINITY;
const DEFAULT_PY_CALL_DEF_BUDGET = Number.POSITIVE_INFINITY;

function readLinesCached(absPath, cache, vscode) {
  if (cache.has(absPath)) return cache.get(absPath);
  let text = "";
  try {
    const docs = vscode?.workspace?.textDocuments;
    if (Array.isArray(docs)) {
      const target = path.resolve(absPath).toLowerCase();
      const openDoc = docs.find((d) => d?.uri?.scheme === "file" && path.resolve(uriToFsPath(d.uri)).toLowerCase() === target);
      if (openDoc && typeof openDoc.getText === "function") {
        text = openDoc.getText();
      }
    }
  } catch (_) {}
  if (!text) {
    try {
      const st = fs.statSync(absPath);
      if (st.size <= 2 * 1024 * 1024) {
        text = fs.readFileSync(absPath, "utf8");
      }
    } catch (_) {}
  }
  const lines = text ? text.split(/\r?\n/) : [];
  cache.set(absPath, lines);
  return lines;
}

function findImportProbeColumn0(lineText, imp) {
  if (!lineText) return 0;
  const sym = imp.symbol || (imp.module ? imp.module.split(".").pop() : "");
  if (sym) {
    const escaped = sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`\\b${escaped}\\b`).exec(lineText);
    if (m) return m.index;
  }
  const mod = imp.module ? imp.module.split(".")[0] : "";
  if (mod) {
    const escaped = mod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`\\b${escaped}\\b`).exec(lineText);
    if (m) return m.index;
  }
  return Math.max(0, lineText.search(/\S/));
}

function findMethodOrCalleeColumn0(lineText, uk) {
  if (!lineText) return Math.max(0, (uk.column || 1) - 1);
  const start0 = Math.max(0, Math.min(lineText.length - 1, (uk.column || 1) - 1));
  const rawTarget = String(uk.target || uk.expression || "");
  const cleanTarget = rawTarget.replace(/\(.*$/, "").trim();
  const lastSegment = cleanTarget.split(".").pop() || "";

  if (lastSegment && /^[A-Za-z_][A-Za-z0-9_]*$/.test(lastSegment)) {
    const escaped = lastSegment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b(?=\\s*\\()`, "g");
    let bestIdx = -1;
    let bestDist = Infinity;
    let m;
    while ((m = re.exec(lineText)) !== null) {
      const dist = Math.abs(m.index - start0);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = m.index;
      }
    }
    if (bestIdx !== -1 && bestDist <= 64) {
      return bestIdx;
    }
  }
  return start0;
}

function findTightestPyCallableAtLine(fileObj, line1) {
  const list = (fileObj?.callables || []).filter((c) => c.kind !== "entrypoint" && c.kind !== "class");
  const enclosing = list.filter(
    (c) => Number.isInteger(c.line) && Number.isInteger(c.endLine) && c.line <= line1 && line1 <= c.endLine
  );
  if (enclosing.length === 1) return enclosing[0];
  if (enclosing.length > 1) {
    enclosing.sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line) || b.line - a.line);
    return enclosing[0];
  }
  const near = list.filter((c) => Math.abs((c.line || 0) - line1) <= 1);
  return near.length === 1 ? near[0] : null;
}

function findLineMatchedSteps(stepList, line1, targetHint, visitor) {
  for (const st of stepList || []) {
    if (!st) continue;
    if (st.kind === "branch") {
      findLineMatchedSteps(st.thenSteps, line1, targetHint, visitor);
      findLineMatchedSteps(st.elseSteps, line1, targetHint, visitor);
      for (const arm of st.branches || []) {
        findLineMatchedSteps(arm.steps, line1, targetHint, visitor);
      }
      continue;
    }
    if (st.kind === "callback") {
      findLineMatchedSteps(st.steps, line1, targetHint, visitor);
      continue;
    }
    if (st.line === line1) {
      visitor(st);
    }
  }
}

const _wsEdgeIndexByGraph = new WeakMap();

function addOrUpdateWsEdge(graph, source, target, kind, symbol, line, detail) {
  if (!source || !target || source === target) return;
  graph.workspaceEdges = Array.isArray(graph.workspaceEdges) ? graph.workspaceEdges : [];
  let edgeMap = _wsEdgeIndexByGraph.get(graph);
  if (!edgeMap) {
    edgeMap = new Map();
    for (const existing of graph.workspaceEdges) {
      if (existing) edgeMap.set(`${existing.source}->${existing.target}:${existing.kind}`, existing);
    }
    _wsEdgeIndexByGraph.set(graph, edgeMap);
  }
  const mapKey = `${source}->${target}:${kind}`;
  let edge = edgeMap.get(mapKey);
  if (!edge) {
    edge = {
      id: `ws:${source}->${target}:${kind}`,
      source,
      target,
      kind,
      status: "resolved",
      label: symbol ? `${kind}: ${symbol}` : kind,
      symbols: [],
      lines: [],
      detail: detail || `${kind} relationship from ${source} to ${target}`,
    };
    graph.workspaceEdges.push(edge);
    edgeMap.set(mapKey, edge);
  }
  if (symbol && !edge.symbols.includes(symbol)) edge.symbols.push(symbol);
  if (Number.isInteger(line) && !edge.lines.includes(line)) {
    edge.lines.push(line);
    edge.lines.sort((a, b) => a - b);
  }
  const preview = edge.symbols.slice(0, 3).join(", ") + (edge.symbols.length > 3 ? ` +${edge.symbols.length - 3}` : "");
  if (preview) edge.label = `${kind}: ${preview}`;
}

function countUnresolvedSteps(stepList) {
  let count = 0;
  for (const st of stepList || []) {
    if (!st) continue;
    if (st.kind === "branch") {
      count += countUnresolvedSteps(st.thenSteps);
      count += countUnresolvedSteps(st.elseSteps);
      for (const arm of st.branches || []) count += countUnresolvedSteps(arm.steps);
    } else if (st.kind === "callback") {
      count += countUnresolvedSteps(st.steps);
    } else if (st.call && st.call.status === "unresolved") {
      count += 1;
    }
  }
  return count;
}

/**
 * Enrich a Python static-AST graph with bounded Pylance / VS Code Python language provider queries
 * for unresolved imports, method/attribute calls, and .pyi type stub declarations.
 * Never executes target code and never invents unverified links.
 */
async function enrichPythonGraphWithProvider(pyGraph, workspaceRoot, options = {}) {
  const runtime = options.providerRuntime;
  const vscode = options.vscode || runtime?.vscode || null;
  if (!pyGraph || !runtime || !vscode?.commands?.executeCommand) {
    return pyGraph;
  }

  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const root = path.resolve(workspaceRoot);
  const symbolFileBudget = Number.isInteger(options.pySymbolFileBudget)
    ? options.pySymbolFileBudget
    : DEFAULT_PY_SYMBOL_FILE_BUDGET;
  const importBudget = Number.isInteger(options.pyImportDefBudget)
    ? options.pyImportDefBudget
    : DEFAULT_PY_IMPORT_DEF_BUDGET;
  const callBudget = Number.isInteger(options.pyCallDefBudget)
    ? options.pyCallDefBudget
    : DEFAULT_PY_CALL_DEF_BUDGET;

  const filesById = new Map((pyGraph.files || []).map((f) => [f.id, f]));
  const orderedIds = runtime.orderFilesByActive(
    (pyGraph.files || []).map((f) => f.id),
    options.activeFileRel
  );

  // Prioritize files that actually have unresolved imports or unknownCalls
  const prioritizedIds = orderedIds.slice().sort((a, b) => {
    const fa = filesById.get(a);
    const fb = filesById.get(b);
    const isActA = options.activeFileRel && a === options.activeFileRel ? 1 : 0;
    const isActB = options.activeFileRel && b === options.activeFileRel ? 1 : 0;
    if (isActA !== isActB) return isActB - isActA;
    const unresA = (fa?.metrics?.unresolvedImports || 0) + (fa?.unknownCalls?.length || 0);
    const unresB = (fb?.metrics?.unresolvedImports || 0) + (fb?.unknownCalls?.length || 0);
    return (unresB > 0 ? 1 : 0) - (unresA > 0 ? 1 : 0);
  });

  const lineCache = new Map();
  let providerSymbolsFiles = 0;
  let importUpgrades = 0;
  let methodUpgrades = 0;
  let pyiStubDeclarations = 0;
  let importBudgetHit = false;
  let callBudgetHit = false;

  // 1. Bounded DocumentSymbol verification only for files needing enrichment or active file
  const symTargets = prioritizedIds.filter((rel) => {
    if (options.activeFileRel && rel === options.activeFileRel) return true;
    const f = filesById.get(rel);
    return (f?.metrics?.unresolvedImports || 0) > 0 || (f?.unknownCalls?.length || 0) > 0;
  });
  for (const rel of (symTargets.length > 0 ? symTargets : prioritizedIds.slice(0, 1)).slice(0, symbolFileBudget)) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    const abs = path.join(root, rel);
    const symRes = await runtime.getDocumentSymbols(abs);
    if (symRes.ok && Array.isArray(symRes.result) && symRes.result.length > 0) {
      providerSymbolsFiles += 1;
    }
  }

  // Helper to resolve location list into either workspace .py target or .pyi stub declaration
  const classifyProviderTarget = async (locs, probeAbs, probeLine0, probeCol0) => {
    let pyTarget = null;
    let pyiTarget = null;
    let externalPyTarget = null;
    let ambiguousPy = false;

    for (const loc of locs || []) {
      const fsPath = uriToFsPath(loc?.targetUri || loc?.uri);
      const range = loc?.targetSelectionRange || loc?.targetRange || loc?.range;
      if (!fsPath) continue;
      const tLine = range?.start ? range.start.line + 1 : 1;
      const tCol = range?.start ? range.start.character + 1 : 1;
      const wsRel = toPosixRel(root, fsPath);
      const ext = path.extname(fsPath).toLowerCase();

      if (ext === ".pyi") {
        if (!pyiTarget) {
          pyiTarget = {
            file: wsRel || path.basename(fsPath),
            fullPath: fsPath,
            line: tLine,
            column: tCol,
            isStub: true,
            isWorkspaceStub: Boolean(wsRel),
          };
        }
        continue;
      }

      if (wsRel && filesById.has(wsRel)) {
        const candidate = { file: wsRel, line: tLine, column: tCol };
        if (pyTarget && (pyTarget.file !== candidate.file || pyTarget.line !== candidate.line || pyTarget.column !== candidate.column)) {
          ambiguousPy = true;
        } else {
          pyTarget = candidate;
        }
      } else if (!wsRel) {
        externalPyTarget = { file: path.basename(fsPath), line: tLine };
      }
    }

    // If Pylance DefinitionProvider landed on a .pyi stub, check ImplementationProvider for concrete .py body
    if (!pyTarget && pyiTarget && typeof runtime.getImplementationLocations === "function") {
      const implRes = await runtime.getImplementationLocations(probeAbs, probeLine0, probeCol0);
      if (implRes.ok && implRes.result) {
        const implLocs = Array.isArray(implRes.result) ? implRes.result : [implRes.result];
        for (const il of implLocs) {
          const fsPath = uriToFsPath(il?.targetUri || il?.uri);
          const range = il?.targetSelectionRange || il?.targetRange || il?.range;
          if (!fsPath || path.extname(fsPath).toLowerCase() === ".pyi") continue;
          const wsRel = toPosixRel(root, fsPath);
          if (wsRel && filesById.has(wsRel)) {
            pyTarget = {
              file: wsRel,
              line: range?.start ? range.start.line + 1 : 1,
              column: range?.start ? range.start.character + 1 : 1,
            };
            break;
          }
        }
      }
    }

    // Also check if a workspace .pyi stub has a sibling .py file in the scanned workspace
    if (!pyTarget && pyiTarget && pyiTarget.isWorkspaceStub) {
      const siblingPy = pyiTarget.file.replace(/\.pyi$/i, ".py");
      if (filesById.has(siblingPy)) {
        const targetFileObj = filesById.get(siblingPy);
        const stubLines = readLinesCached(pyiTarget.fullPath, lineCache, vscode);
        const stubLineText = stubLines[pyiTarget.line - 1] || "";
        const defMatch = stubLineText.match(/\b(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\b|\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
        const symName = defMatch ? (defMatch[1] || defMatch[2]) : null;
        if (symName) {
          const matchingCallables = (targetFileObj.callables || []).filter((c) => c.name === symName);
          if (matchingCallables.length === 1) {
            pyTarget = {
              file: siblingPy,
              line: matchingCallables[0].line,
              column: matchingCallables[0].selectionColumn || 1,
            };
          }
        }
      }
    }

    if (ambiguousPy) return { kind: "ambiguous", pyiTarget };
    if (pyTarget) return { kind: "py", pyTarget, pyiTarget };
    if (pyiTarget) return { kind: "pyi", pyiTarget };
    if (externalPyTarget) return { kind: "external", externalPyTarget };
    return { kind: "none" };
  };

  // 2. Enrich unresolved Python imports via Pylance DefinitionProvider
  let importQueries = 0;
  for (const rel of prioritizedIds) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    const fileObj = filesById.get(rel);
    const inputs = fileObj?.internal?.inputs || [];
    const abs = path.join(root, rel);
    const lines = readLinesCached(abs, lineCache, vscode);

    for (const inp of inputs) {
      if (inp.status !== "unresolved") continue;
      if (importQueries >= importBudget) {
        importBudgetHit = true;
        break;
      }
      importQueries += 1;
      const line0 = Math.max(0, (inp.line || 1) - 1);
      const col0 = findImportProbeColumn0(lines[line0] || "", inp);
      const defRes = await runtime.getDefinitionLocations(abs, line0, col0);
      if (!defRes.ok || !defRes.result) continue;
      const locs = Array.isArray(defRes.result) ? defRes.result : [defRes.result];
      const classified = await classifyProviderTarget(locs, abs, line0, col0);

      if (classified.kind === "py" && classified.pyTarget.file !== rel) {
        const target = classified.pyTarget;
        // A module location cannot establish a named import. Require a real
        // declaration for named imports before upgrading the file-level wire.
        if (inp.symbol && !pythonNamedBindingAt(readLinesCached(path.join(root, target.file), lineCache, vscode), target.line, target.column)) continue;
        const tgt = classified.pyTarget;
        inp.status = "resolved";
        inp.broken = false;
        inp.targetFile = tgt.file;
        inp.providerVerified = true;
        if (classified.pyiTarget) {
          inp.stubDeclaration = classified.pyiTarget;
          pyiStubDeclarations += 1;
        }
        inp.detail = classified.pyiTarget
          ? `Resolved to ${tgt.file} via Python provider (stub declaration: ${classified.pyiTarget.file}:L${classified.pyiTarget.line})`
          : `Resolved to ${tgt.file} via Python provider`;
        addOrUpdateWsEdge(pyGraph, rel, tgt.file, "import", inp.symbol || inp.name, inp.line);
        const tgtFileObj = filesById.get(tgt.file);
        if (tgtFileObj && Array.isArray(tgtFileObj.incomingFiles) && !tgtFileObj.incomingFiles.includes(rel)) {
          tgtFileObj.incomingFiles.push(rel);
          tgtFileObj.incomingFiles.sort();
        }
        importUpgrades += 1;
      } else if (classified.kind === "pyi") {
        const stub = classified.pyiTarget;
        inp.status = "external";
        inp.broken = false;
        inp.stubDeclaration = stub;
        inp.providerVerified = true;
        inp.detail = `Type stub declaration (.pyi): ${stub.file}:L${stub.line} (no runtime .py body traced)`;
        pyiStubDeclarations += 1;
        importUpgrades += 1;
      } else if (classified.kind === "external") {
        inp.status = "external";
        inp.broken = false;
        inp.providerVerified = true;
        inp.detail = `External Python module (${classified.externalPyTarget.file}) via provider`;
        importUpgrades += 1;
      }
    }
    if (fileObj?.metrics) {
      fileObj.metrics.unresolvedImports = inputs.filter((i) => i.status === "unresolved").length;
      fileObj.metrics.externalImports = inputs.filter((i) => i.status === "external").length;
    }
    if (importBudgetHit) break;
  }

  // 3. Enrich unresolved method/attribute/import calls via Pylance DefinitionProvider
  let callQueries = 0;
  const defsByFile = new Map();
  for (const def of pyGraph.hierarchy?.definitions || []) {
    if (!defsByFile.has(def.file)) defsByFile.set(def.file, []);
    defsByFile.get(def.file).push(def);
  }

  const fileQueue = trackFileQueue(options.onFilesDone, prioritizedIds, prioritizedIds);
  for (const rel of prioritizedIds) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    fileQueue.start(rel);
    const fileObj = filesById.get(rel);
    const unknowns = Array.isArray(fileObj?.unknownCalls) ? fileObj.unknownCalls : [];
    if (unknowns.length === 0) continue;

    const abs = path.join(root, rel);
    const lines = readLinesCached(abs, lineCache, vscode);
    const keptUnknowns = [];
    const upgradedMap = new Map();

    for (const uk of unknowns) {
      if (uk.category !== "unresolved") {
        keptUnknowns.push(uk);
        continue;
      }
      if (callQueries >= callBudget) {
        callBudgetHit = true;
        keptUnknowns.push(uk);
        continue;
      }
      callQueries += 1;
      const line0 = Math.max(0, (uk.line || 1) - 1);
      const col0 = findMethodOrCalleeColumn0(lines[line0] || "", uk);
      const defRes = await runtime.getDefinitionLocations(abs, line0, col0);
      if (!defRes.ok || !defRes.result) {
        keptUnknowns.push(uk);
        continue;
      }
      const locs = Array.isArray(defRes.result) ? defRes.result : [defRes.result];
      const classified = await classifyProviderTarget(locs, abs, line0, col0);

      if (classified.kind === "py") {
        const tgt = classified.pyTarget;
        const tgtFileObj = filesById.get(tgt.file);
        const targetLines = readLinesCached(path.join(root, tgt.file), lineCache, vscode);
        const tgtCallable = matchPythonCallable(tgtFileObj, targetLines, tgt.line, tgt.column);
        const invokedName = String(uk.target || uk.expression || "").replace(/\(.*$/, "").trim().split(".").pop();
        const memberCall = /\./.test(String(uk.target || uk.expression || ""));
        if (!tgtCallable || (memberCall && tgtCallable.name !== invokedName)) {
          keptUnknowns.push(uk);
          continue;
        }
        if (classified.pyiTarget) pyiStubDeclarations += 1;
        upgradedMap.set(uk, {
          status: "resolved",
          targetFile: tgt.file,
          targetDefId: tgtCallable.id,
          targetLine: tgtCallable.line,
          targetColumn: tgtCallable.selectionColumn || tgt.column || 1,
          targetName: tgtCallable.qualname || tgtCallable.name,
          stubDeclaration: classified.pyiTarget || null,
          uk,
        });
        methodUpgrades += 1;
      } else if (classified.kind === "pyi") {
        pyiStubDeclarations += 1;
        upgradedMap.set(uk, {
          status: "external",
          targetFile: null,
          targetDefId: null,
          targetLine: classified.pyiTarget.line,
          targetColumn: classified.pyiTarget.column,
          targetName: uk.target || uk.expression,
          stubDeclaration: classified.pyiTarget,
          uk,
        });
        methodUpgrades += 1;
      } else {
        keptUnknowns.push(uk);
      }
    }

    if (upgradedMap.size > 0) {
      fileObj.unknownCalls = keptUnknowns;
      fileObj.metrics.unresolvedRefs = keptUnknowns.filter((u) => u.category === "unresolved").length;

      for (const up of upgradedMap.values()) {
        const uk = up.uk;
        const stubNote = up.stubDeclaration
          ? ` (stub: ${up.stubDeclaration.file}:L${up.stubDeclaration.line})`
          : "";

        if (up.status === "resolved" && up.targetFile && up.targetDefId) {
          if (up.targetFile !== rel) {
            addOrUpdateWsEdge(
              pyGraph,
              rel,
              up.targetFile,
              "call",
              up.targetName,
              uk.line,
              `Provider-resolved call to ${up.targetName}${stubNote}`
            );
            const tgtFileObj = filesById.get(up.targetFile);
            if (tgtFileObj && Array.isArray(tgtFileObj.incomingFiles) && !tgtFileObj.incomingFiles.includes(rel)) {
              tgtFileObj.incomingFiles.push(rel);
              tgtFileObj.incomingFiles.sort();
            }
          } else {
            fileObj.internal = fileObj.internal || { inputs: [], components: [], outputs: [], edges: [] };
            fileObj.internal.edges = fileObj.internal.edges || [];
            if (uk.ownerId && uk.ownerId !== up.targetDefId) {
              fileObj.internal.edges.push({
                source: uk.ownerId,
                target: up.targetDefId,
                kind: "call",
                label: up.targetName,
                status: "resolved",
                line: uk.line,
                detail: `Python provider resolved call to ${up.targetName}${stubNote}`,
              });
            }
          }
        }

        // Reconcile matching callable steps (including return/assign/nestedCalls)
        const reconcileCallObj = (cobj) => {
          if (!cobj || cobj.status !== "unresolved") return;
          cobj.status = up.status;
          if (up.status === "resolved") {
            cobj.target = up.targetName;
            cobj.targetCallableId = up.targetDefId;
            cobj.targetFile = up.targetFile;
            cobj.targetLine = up.targetLine;
            cobj.targetColumn = up.targetColumn;
          }
          if (up.stubDeclaration) cobj.stubDeclaration = up.stubDeclaration;
          cobj.providerVerified = true;
        };
        for (const c of fileObj.callables || []) {
          findLineMatchedSteps(c.steps, uk.line, uk.target, (st) => {
            reconcileCallObj(st.call);
          });
          if (c.limits) {
            c.limits.unresolvedCount = countUnresolvedSteps(c.steps);
          }
        }

        // Reconcile hierarchy definition steps
        for (const def of defsByFile.get(rel) || []) {
          findLineMatchedSteps(def.steps, uk.line, uk.target, (st) => {
            if (st.kind === "call" && st.status === "unresolved") {
              st.status = up.status;
              if (up.status === "resolved") {
                st.targetDefId = up.targetDefId;
                st.targetFile = up.targetFile;
                st.targetLine = up.targetLine;
                st.targetColumn = up.targetColumn;
                st.targetName = up.targetName;
                st.label = up.targetName;
                st.detail = `Python provider definition -> ${up.targetFile}:L${up.targetLine}${stubNote}`;
              } else {
                st.detail = `Type stub declaration (.pyi): ${up.stubDeclaration.file}:L${up.stubDeclaration.line} (no runtime .py body traced)`;
              }
              if (up.stubDeclaration) st.stubDeclaration = up.stubDeclaration;
              st.providerVerified = true;
            }
          });
        }

        // Reconcile dataFlow unknown_boundary nodes at this exact line if resolved
        for (const dn of pyGraph.dataFlow?.nodes || []) {
          if (dn.file === rel && dn.line === uk.line && dn.kind === "unknown_boundary" && dn.boundaryKind === "unresolved") {
            if (up.status === "resolved") {
              dn.kind = "call_result";
              dn.certainty = "inferred";
              delete dn.boundaryKind;
              dn.evidence = `Python provider definition -> ${up.targetFile}:L${up.targetLine}${stubNote}`;
            } else if (up.stubDeclaration) {
              dn.boundaryKind = "external";
              dn.evidence = `Type stub declaration (.pyi): ${up.stubDeclaration.file}:L${up.stubDeclaration.line}`;
            }
          }
        }
      }

      // Clean up unresolved_sink if no unresolved refs remain in this file
      if (fileObj.metrics.unresolvedRefs === 0 && fileObj.internal) {
        const unresSinkId = `unres:${rel}`;
        fileObj.internal.components = (fileObj.internal.components || []).filter((c) => c.id !== unresSinkId);
        fileObj.internal.edges = (fileObj.internal.edges || []).filter((e) => e.target !== unresSinkId);
      }
    }
    if (callBudgetHit) break;
  }
  fileQueue.finish();

  // Reconcile graph summary counts
  if (pyGraph.summary) {
    pyGraph.summary.workspaceEdgeCount = (pyGraph.workspaceEdges || []).length;
    pyGraph.summary.unresolvedRefCount = (pyGraph.files || []).reduce(
      (sum, f) => sum + (f.metrics?.unresolvedRefs || 0) + (f.metrics?.unresolvedImports || 0),
      0
    );
  }

  pyGraph.pyStatus = {
    state: importBudgetHit || callBudgetHit ? "partial" : "ready",
    message:
      importBudgetHit || callBudgetHit
        ? `Python AST + provider active (lookup budget reached: imports ${importQueries}/${importBudget}, calls ${callQueries}/${callBudget}).`
        : "Python AST + VS Code Python provider active.",
    canRetry: false,
    providerSymbolsFiles,
    providerImportUpgrades: importUpgrades,
    providerMethodUpgrades: methodUpgrades,
    pyiStubDeclarations,
  };

  if (importBudgetHit || callBudgetHit) {
    pyGraph.providerNotices = Array.isArray(pyGraph.providerNotices) ? pyGraph.providerNotices : [];
    pyGraph.providerNotices.push({
      level: "info",
      language: "python",
      state: "partial",
      message: `Partial Python provider enrichment: bounded Pylance lookup budget reached (imports ${importQueries}/${importBudget}, calls ${callQueries}/${callBudget}).`,
      canRetry: false,
    });
  }

  return pyGraph;
}

module.exports = {
  DEFAULT_PY_CALL_DEF_BUDGET,
  DEFAULT_PY_IMPORT_DEF_BUDGET,
  DEFAULT_PY_SYMBOL_FILE_BUDGET,
  enrichPythonGraphWithProvider,
  findMethodOrCalleeColumn0,
};
