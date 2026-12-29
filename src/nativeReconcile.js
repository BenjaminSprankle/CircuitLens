"use strict";

const path = require("path");
const { toPosixRel, uriToFsPath, isTypeDeclarationFile } = require("./languageRouter");
const { rangeKey } = require("./nativeRelationships");
const {
  matchProviderSymbol,
  sameProviderSite,
  providerSiteNamesSymbol,
  callProbePosition,
} = require("./providerSymbolIdentity");

function isCallInvocationInSource(lines, range) {
  const a = range?.start;
  const b = range?.end;
  if (!a || !b || a.line !== b.line) return false;
  const lineText = lines?.[a.line];
  if (typeof lineText !== "string") return false;
  const token = lineText.slice(a.character, b.character).trim();
  if (!token) return false;
  const tail = lineText.slice(b.character);
  if (/^\s*(?:\?\.\s*)?(?:<[^()\n]*>\s*)?\(/.test(tail)) return true;
  const prefix = lineText.slice(0, a.character);
  if (/\(\s*$/.test(prefix) && /^\s*\)\s*(?:\?\.\s*)?\(/.test(tail)) return true;
  // Support `new Foo(...)` where range covers `Foo` or `new Foo`
  if (/\bnew\s+$/.test(prefix) && /^\s*(?:<[^()\n]*>\s*)?\(/.test(tail)) return true;
  return false;
}

function siteNamesTarget(lines, range, targetDef) {
  if (!targetDef) return false;
  if (providerSiteNamesSymbol(lines, range, targetDef)) return true;
  const a = range?.start;
  const b = range?.end;
  if (!a || !b || a.line !== b.line || !lines?.[a.line]) return false;
  const rawSlice = lines[a.line].slice(a.character, b.character).trim();
  const cleanTok = rawSlice
    .replace(/\s*\(.*$/, "")
    .replace(/<[^<>]*>$/, "")
    .trim()
    .split(/::|\./)
    .pop();
  if (!cleanTok) return false;
  if (cleanTok === (targetDef.shortName || targetDef.name)) return true;
  if ((targetDef.name === "constructor" || targetDef.name === "__init__") && targetDef.ownerClass && cleanTok === targetDef.ownerClass) {
    return true;
  }
  return false;
}

function collectCallStepsWithLines(steps, out = []) {
  for (const s of steps || []) {
    if (!s) continue;
    if (s.kind === "call") out.push(s);
    if (Array.isArray(s.steps)) collectCallStepsWithLines(s.steps, out);
    if (Array.isArray(s.thenSteps)) collectCallStepsWithLines(s.thenSteps, out);
    if (Array.isArray(s.elseSteps)) collectCallStepsWithLines(s.elseSteps, out);
    if (Array.isArray(s.bodySteps)) collectCallStepsWithLines(s.bodySteps, out);
    if (Array.isArray(s.branches)) {
      for (const arm of s.branches) collectCallStepsWithLines(arm?.steps, out);
    }
  }
  return out;
}

function findMatchingSteps(ownerDef, range, lines) {
  const line1 = (range?.start?.line ?? -1) + 1;
  if (line1 < 1) return [];
  const allSteps = collectCallStepsWithLines(ownerDef?.steps);
  return allSteps.filter((s) => s.line === line1 && sameProviderSite(s, range, lines));
}

function findTightestEnclosingDef(defs, line1) {
  const candidates = (defs || []).filter(
    (d) =>
      d &&
      d.kind !== "class" &&
      !d.isDeclaration &&
      !d.isTypeDeclaration &&
      Number.isInteger(d.line) &&
      Number.isInteger(d.endLine) &&
      d.line <= line1 &&
      line1 <= d.endLine
  );
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    candidates.sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line) || b.line - a.line);
    const bestSpan = candidates[0].endLine - candidates[0].line;
    const tied = candidates.filter((c) => c.endLine - c.line === bestSpan);
    return tied.length === 1 ? tied[0] : null;
  }
  return null;
}

/**
 * Verify and build graph reconciliation operations from on-demand VS Code native
 * relationship evidence without making extra provider queries.
 */
function buildNativeReconcileOps({
  graph,
  contextData,
  request = {},
  workspaceRoot,
  readFileLines,
  scanGeneration = null,
}) {
  if (!graph || !contextData || !workspaceRoot) {
    return { scanGeneration, ownerDefId: null, ops: [] };
  }
  if (request.mode && request.mode !== "relationships") {
    return { scanGeneration, ownerDefId: null, ops: [] };
  }

  const root = path.resolve(workspaceRoot);
  const files = Array.isArray(graph.files) ? graph.files : [];
  const defs = Array.isArray(graph.hierarchy?.definitions) ? graph.hierarchy.definitions : [];
  const fileById = new Map(files.map((f) => [f.id, f]));
  const defsByFile = new Map();
  const defById = new Map();
  for (const d of defs) {
    if (!d || !d.id) continue;
    defById.set(d.id, d);
    if (!defsByFile.has(d.file)) defsByFile.set(d.file, []);
    defsByFile.get(d.file).push(d);
  }

  const lineCache = new Map();
  const getLines = (rel) => {
    if (!rel) return null;
    if (lineCache.has(rel)) return lineCache.get(rel);
    let lines = null;
    try {
      lines = typeof readFileLines === "function" ? readFileLines(rel) : null;
    } catch (_) {
      lines = null;
    }
    lineCache.set(rel, Array.isArray(lines) ? lines : null);
    return lineCache.get(rel);
  };

  const resolveWsRel = (uri) => {
    const fsPath = uriToFsPath(uri);
    if (!fsPath) return null;
    const rel = toPosixRel(root, fsPath);
    return rel && fileById.has(rel) ? rel : null;
  };

  const matchDefInFile = (rel, range, item) => {
    if (!rel || !fileById.has(rel)) return { status: "external" };
    if (isTypeDeclarationFile(rel)) return { status: "declaration" };
    const fileDefs = defsByFile.get(rel) || [];
    const runtimeDefs = fileDefs.filter(
      (d) => d.kind !== "class" && !d.isTypeDeclaration && !d.isDeclaration
    );
    const res = matchProviderSymbol(runtimeDefs, range, item);
    if (res.status === "unique") return res;
    if (res.status === "ambiguous") return res;
    const declDefs = fileDefs.filter((d) => d.isTypeDeclaration || d.isDeclaration);
    const declRes = matchProviderSymbol(declDefs, range, item);
    if (declRes.status !== "none") return { status: "declaration" };
    return { status: "none" };
  };

  const preparedItems = Array.isArray(contextData.prepared?.items) ? contextData.prepared.items : [];
  const preparedItem = preparedItems.length === 1 ? preparedItems[0] : null;
  const ops = [];
  const opKeys = new Set();

  const pushOp = (op) => {
    const k = `${op.callerFile}|${op.callerDefId}|${op.line}|${op.column || 1}|${op.status}|${op.targetDefId || ""}`;
    if (opKeys.has(k)) return;
    opKeys.add(k);
    ops.push(op);
  };

  // Case 1: Specific call site inspection (msg.site === true)
  if (request.site) {
    const callerDef = request.defId ? defById.get(request.defId) : null;
    if (callerDef && callerDef.file === request.fileId && Number.isInteger(request.line) && Number.isInteger(request.column)) {
      const callerLines = getLines(callerDef.file);
      const probe = callerLines ? callProbePosition(callerLines, request.line, request.column) : null;
      const siteRange = probe
        ? {
            start: { line: probe.line, character: probe.character },
            end: {
              line: probe.line,
              character: Math.min(
                (callerLines[probe.line] || "").length,
                probe.character + ((callerLines[probe.line] || "").slice(probe.character).match(/^[A-Za-z_$\p{L}][\w$\p{L}\p{N}]*/u)?.[0]?.length || 1)
              ),
            },
          }
        : {
            start: { line: request.line - 1, character: Math.max(0, request.column - 1) },
            end: { line: request.line - 1, character: Math.max(0, request.column) },
          };
      const matchingSteps = (collectCallStepsWithLines(callerDef.steps) || []).filter(
        (s) => s.line === request.line && (s.column === request.column || sameProviderSite(s, siteRange, callerLines))
      );
      if (matchingSteps.length === 1) {
        const existingStep = matchingSteps[0];
        const defItems = Array.isArray(contextData.definition?.items) ? contextData.definition.items : [];
        if (defItems.length === 1 && preparedItem && !existingStep.ambiguous) {
          const dLoc = defItems[0];
          const dRel = resolveWsRel(dLoc.uri);
          const pRel = resolveWsRel(preparedItem.uri);
          if (
            dRel &&
            dRel === pRel &&
            dLoc.selectionRange?.start?.line === preparedItem.selectionRange?.start?.line &&
            dLoc.selectionRange?.start?.character === preparedItem.selectionRange?.start?.character
          ) {
            const matched = matchDefInFile(dRel, preparedItem.selectionRange, preparedItem);
            if (matched.status === "unique" && siteNamesTarget(callerLines, siteRange, matched.def)) {
              pushOp({
                type: "call_site",
                callerFile: callerDef.file,
                callerDefId: callerDef.id,
                line: existingStep.line,
                column: existingStep.column || request.column,
                matchLine: existingStep.line,
                matchColumn: existingStep.column,
                isProviderOnly: false,
                status: "resolved",
                targetDefId: matched.def.id,
                targetFile: matched.def.file,
                targetLine: matched.def.line,
                targetColumn: matched.def.selectionColumn || 1,
                targetName: matched.def.qualname || matched.def.name,
                evidenceSource: "vscode-definition",
                detail: `VS Code definition -> ${matched.def.file}:L${matched.def.line}`,
              });
            }
          }
        } else if (defItems.length > 1) {
          const candidates = new Map();
          let partial = false;
          for (const loc of defItems) {
            const rel = resolveWsRel(loc.uri);
            if (!rel) {
              partial = true;
              continue;
            }
            const m = matchDefInFile(rel, loc.selectionRange, null);
            if (m.status === "unique" && siteNamesTarget(callerLines, siteRange, m.def)) {
              candidates.set(m.def.id, m.def);
            } else {
              partial = true;
            }
          }
          if (candidates.size > 1 || (candidates.size >= 1 && partial)) {
            pushOp({
              type: "call_site",
              callerFile: callerDef.file,
              callerDefId: callerDef.id,
              line: existingStep.line,
              column: existingStep.column || request.column,
              matchLine: existingStep.line,
              matchColumn: existingStep.column,
              isProviderOnly: false,
              status: "dynamic",
              candidateDefIds: [...candidates.keys()],
              candidatePartial: partial,
              evidenceSource: "vscode-definition",
              detail: "VS Code definition reported multiple candidates; runtime selection unknown.",
            });
          }
        }
      }
    }
    return { scanGeneration, ownerDefId: callerDef?.id || null, ops };
  }

  // Case 2: Symbol inspection — verify prepared item matches requested def (or cursor def)
  let ownerDef = null;
  if (preparedItem) {
    const prepRel = resolveWsRel(preparedItem.uri);
    if (request.defId && request.fileId) {
      const candidate = defById.get(request.defId);
      if (
        candidate &&
        candidate.file === request.fileId &&
        prepRel === candidate.file &&
        matchProviderSymbol([candidate], preparedItem.selectionRange, preparedItem).status === "unique"
      ) {
        ownerDef = candidate;
      }
    } else if (request.cursor && prepRel) {
      const matched = matchDefInFile(prepRel, preparedItem.selectionRange, preparedItem);
      if (matched.status === "unique") {
        ownerDef = matched.def;
      }
    }
  }

  if (!ownerDef) {
    return { scanGeneration, ownerDefId: null, ops: [] };
  }

  // 2A. Reconcile outgoing calls grouped strictly by exact caller site range
  const ownerLines = getLines(ownerDef.file);
  const outgoingByRange = new Map();
  for (const entry of contextData.outgoing?.items || []) {
    if (!entry?.item) continue;
    for (const site of entry.sites || []) {
      const siteRel = resolveWsRel(site?.uri);
      if (siteRel !== ownerDef.file) continue;
      const rk = rangeKey(site?.range);
      if (!rk) continue;
      const siteLine = site.range.start.line + 1;
      if (Number.isInteger(ownerDef.line) && siteLine < ownerDef.line) continue;
      if (Number.isInteger(ownerDef.endLine) && siteLine > ownerDef.endLine) continue;
      if (!outgoingByRange.has(rk)) {
        outgoingByRange.set(rk, { range: site.range, toItems: [] });
      }
      outgoingByRange.get(rk).toItems.push(entry.item);
    }
  }

  for (const { range, toItems } of outgoingByRange.values()) {
    const matchingSteps = findMatchingSteps(ownerDef, range, ownerLines);
    if (matchingSteps.length > 1) continue;
    const existingStep = matchingSteps[0] || null;
    if (!existingStep && !isCallInvocationInSource(ownerLines, range)) {
      continue;
    }

    const targets = new Map();
    let sawExternal = false;
    let sawDeclOnly = false;
    let partial = false;

    for (const toItem of toItems) {
      const toRel = resolveWsRel(toItem.uri);
      if (!toRel) {
        sawExternal = true;
        continue;
      }
      const matched = matchDefInFile(toRel, toItem.selectionRange, toItem);
      if (matched.status === "declaration") {
        sawDeclOnly = true;
        partial = true;
        continue;
      }
      if (matched.status === "ambiguous" || matched.status === "none") {
        partial = true;
        continue;
      }
      if (matched.status === "unique") {
        if (!siteNamesTarget(ownerLines, range, matched.def)) {
          partial = true;
          continue;
        }
        targets.set(matched.def.id, matched.def);
      }
    }

    const siteLine = range.start.line + 1;
    const siteCol = range.start.character + 1;
    if (existingStep?.ambiguous) continue;

    if (targets.size > 1 || (targets.size >= 1 && (partial || sawExternal))) {
      pushOp({
        type: "call_site",
        callerFile: ownerDef.file,
        callerDefId: ownerDef.id,
        line: existingStep ? existingStep.line : siteLine,
        column: existingStep ? (existingStep.column || siteCol) : siteCol,
        matchLine: existingStep ? existingStep.line : null,
        matchColumn: existingStep ? existingStep.column : null,
        isProviderOnly: !existingStep,
        expression: existingStep ? existingStep.expression : `${(ownerLines?.[range.start.line] || "").slice(range.start.character, range.end.character)}()`,
        status: "dynamic",
        candidateDefIds: [...targets.keys()],
        candidatePartial: Boolean(partial || sawExternal || sawDeclOnly),
        evidenceSource: "vscode-outgoing",
        detail: "VS Code outgoing calls reported multiple or incomplete candidates; runtime selection unknown.",
      });
    } else if (targets.size === 1 && !partial && !sawExternal) {
      const targetDef = targets.values().next().value;
      pushOp({
        type: "call_site",
        callerFile: ownerDef.file,
        callerDefId: ownerDef.id,
        line: existingStep ? existingStep.line : siteLine,
        column: existingStep ? (existingStep.column || siteCol) : siteCol,
        matchLine: existingStep ? existingStep.line : null,
        matchColumn: existingStep ? existingStep.column : null,
        isProviderOnly: !existingStep,
        expression: existingStep ? existingStep.expression : `${(ownerLines?.[range.start.line] || "").slice(range.start.character, range.end.character)}()`,
        status: "resolved",
        targetDefId: targetDef.id,
        targetFile: targetDef.file,
        targetLine: targetDef.line,
        targetColumn: targetDef.selectionColumn || 1,
        targetName: targetDef.qualname || targetDef.name,
        evidenceSource: "vscode-outgoing",
        detail: `VS Code outgoing call -> ${targetDef.file}:L${targetDef.line}`,
      });
    } else if (targets.size === 0 && sawExternal && !partial && !sawDeclOnly && existingStep && existingStep.status === "unresolved") {
      pushOp({
        type: "call_site",
        callerFile: ownerDef.file,
        callerDefId: ownerDef.id,
        line: existingStep.line,
        column: existingStep.column || siteCol,
        matchLine: existingStep.line,
        matchColumn: existingStep.column,
        isProviderOnly: false,
        status: "external",
        evidenceSource: "vscode-outgoing",
        detail: "External target (VS Code outgoing call)",
      });
    }
  }

  // 2B. Reconcile incoming calls grouped by (callerDefId, caller site range)
  const incomingGroups = new Map();
  for (const entry of contextData.incoming?.items || []) {
    const fromItem = entry?.item;
    if (!fromItem) continue;
    const fromRel = resolveWsRel(fromItem.uri);
    if (!fromRel) continue;
    const fromLines = getLines(fromRel);
    const matchedCaller = matchDefInFile(fromRel, fromItem.selectionRange, fromItem);
    let callerDef = matchedCaller.status === "unique" ? matchedCaller.def : null;
    let isLambdaOwner = false;
    if (!callerDef && /^(?:\(lambda\)|<lambda>|<anonymous>)$/i.test(String(fromItem.name || "").trim())) {
      const lambdaLine = (fromItem.selectionRange?.start?.line ?? -1) + 1;
      if (lambdaLine >= 1) {
        callerDef = findTightestEnclosingDef(defsByFile.get(fromRel), lambdaLine);
        isLambdaOwner = Boolean(callerDef);
      }
    }
    if (!callerDef) continue;

    for (const site of entry.sites || []) {
      const siteRel = resolveWsRel(site?.uri);
      if (siteRel !== callerDef.file) continue;
      const rk = rangeKey(site?.range);
      if (!rk) continue;
      const siteLine = site.range.start.line + 1;
      if (Number.isInteger(callerDef.line) && siteLine < callerDef.line) continue;
      if (Number.isInteger(callerDef.endLine) && siteLine > callerDef.endLine) continue;
      if (!siteNamesTarget(fromLines, site.range, ownerDef)) continue;
      const gk = `${callerDef.id}|${rk}`;
      if (!incomingGroups.has(gk)) {
        incomingGroups.set(gk, { callerDef, fromLines, range: site.range, isLambdaOwner, count: 0 });
      }
      incomingGroups.get(gk).count += 1;
    }
  }

  for (const { callerDef, fromLines, range, isLambdaOwner } of incomingGroups.values()) {
    const matchingSteps = findMatchingSteps(callerDef, range, fromLines);
    if (matchingSteps.length > 1) continue;
    const existingStep = matchingSteps[0] || null;
    if (!existingStep) {
      if (isLambdaOwner || !isCallInvocationInSource(fromLines, range)) continue;
    } else if (existingStep.ambiguous) {
      continue;
    } else if (isLambdaOwner && existingStep.status === "resolved" && existingStep.targetDefId && existingStep.targetDefId !== ownerDef.id) {
      continue;
    }
    const siteLine = range.start.line + 1;
    const siteCol = range.start.character + 1;
    pushOp({
      type: "call_site",
      callerFile: callerDef.file,
      callerDefId: callerDef.id,
      line: existingStep ? existingStep.line : siteLine,
      column: existingStep ? (existingStep.column || siteCol) : siteCol,
      matchLine: existingStep ? existingStep.line : null,
      matchColumn: existingStep ? existingStep.column : null,
      isProviderOnly: !existingStep,
      expression: existingStep ? existingStep.expression : `${(fromLines?.[range.start.line] || "").slice(range.start.character, range.end.character)}()`,
      status: "resolved",
      targetDefId: ownerDef.id,
      targetFile: ownerDef.file,
      targetLine: ownerDef.line,
      targetColumn: ownerDef.selectionColumn || 1,
      targetName: ownerDef.qualname || ownerDef.name,
      evidenceSource: "vscode-incoming",
      detail: `VS Code incoming call -> ${ownerDef.file}:L${ownerDef.line}`,
    });
  }

  return { scanGeneration, ownerDefId: ownerDef.id, ops };
}

module.exports = {
  buildNativeReconcileOps,
  isCallInvocationInSource,
  siteNamesTarget,
};
