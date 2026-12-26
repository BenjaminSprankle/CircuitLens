(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (typeof window !== "undefined") {
    window.CircuitDataFlow = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  const DEFAULT_MAX_DEPTH = 64;
  const DEFAULT_MAX_NODES = 150;
  const dfIndexCache = typeof WeakMap === "function" ? new WeakMap() : null;

  function normalizeLevel(level) {
    if (level === "developer" || level === "expert") return level;
    return "beginner";
  }

  function humanizeName(name) {
    if (!name) return "value";
    if (name === "<return>") return "result";
    if (name === "<module>") return "the file's main level";
    if (name === "__main__") return "the startup section";
    const cleaned = String(name)
      .replace(/^self\./, "stored ")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/[_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return cleaned || String(name);
  }

  /**
   * Build fast adjacency and symbol lookup maps for a language-neutral dataFlow graph.
   */
  function buildDataFlowIndex(dataFlow) {
    if (dataFlow && dataFlow._isDataFlowIndex) {
      return dataFlow;
    }
    if (dfIndexCache && dataFlow && typeof dataFlow === "object" && dfIndexCache.has(dataFlow)) {
      return dfIndexCache.get(dataFlow);
    }
    const nodes = (dataFlow && Array.isArray(dataFlow.nodes) ? dataFlow.nodes : []) || [];
    const edges = (dataFlow && Array.isArray(dataFlow.edges) ? dataFlow.edges : []) || [];

    const nodeById = new Map();
    const outEdges = new Map();
    const inEdges = new Map();
    const valuesByFile = new Map();
    const valuesByScope = new Map();
    const valuesByQualScope = new Map();

    for (const node of nodes) {
      if (!node || !node.id) continue;
      nodeById.set(node.id, node);
      outEdges.set(node.id, []);
      inEdges.set(node.id, []);
    }

    for (const edge of edges) {
      if (!edge || !nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
      outEdges.get(edge.source).push(edge);
      inEdges.get(edge.target).push(edge);
    }

    const seenPerFileSymbol = new Map();
    const kindPriority = {
      parameter: 0,
      variable: 1,
      instance: 2,
      constant: 3,
      branch_merge: 4,
      return: 5,
      call_result: 6,
      unknown_boundary: 7,
    };

    const sortedNodes = nodes.slice().sort((a, b) => {
      const pa = kindPriority[a.kind] ?? 9;
      const pb = kindPriority[b.kind] ?? 9;
      if (pa !== pb) return pa - pb;
      if (a.file !== b.file) return a.file < b.file ? -1 : 1;
      return (a.line || 0) - (b.line || 0);
    });

    for (const node of sortedNodes) {
      if (node.kind === "call_result" || node.kind === "unknown_boundary") continue;
      if (node.symbol && node.symbol.startsWith("literal(")) continue;
      if (node.symbol === "self" || node.symbol === "cls") continue;
      if (node.kind === "return" && (inEdges.get(node.id) || []).length === 0) continue;

      const scopeKey = `${node.file}|${node.scope}|${node.symbol}`;
      if (!seenPerFileSymbol.has(scopeKey)) {
        seenPerFileSymbol.set(scopeKey, node);
        if (!valuesByFile.has(node.file)) valuesByFile.set(node.file, []);
        valuesByFile.get(node.file).push(node);
        if (node.scopeId) {
          if (!valuesByScope.has(node.scopeId)) valuesByScope.set(node.scopeId, []);
          valuesByScope.get(node.scopeId).push(node);
        }
        if (node.scope) {
          const qKey = `${node.file}|${node.scope}`;
          if (!valuesByQualScope.has(qKey)) valuesByQualScope.set(qKey, []);
          valuesByQualScope.get(qKey).push(node);
        }
      }
    }

    const sortByLine = (arr) =>
      arr.sort((a, b) => (a.line || 0) - (b.line || 0) || String(a.symbol).localeCompare(String(b.symbol)));
    for (const arr of valuesByFile.values()) sortByLine(arr);
    for (const arr of valuesByScope.values()) sortByLine(arr);
    for (const arr of valuesByQualScope.values()) sortByLine(arr);

    const result = {
      _isDataFlowIndex: true,
      nodes,
      edges,
      nodeById,
      outEdges,
      inEdges,
      valuesByFile,
      valuesByScope,
      valuesByQualScope,
      searchableValues: Array.from(seenPerFileSymbol.values()),
      _repFlows: null,
    };
    if (dfIndexCache && dataFlow && typeof dataFlow === "object") {
      dfIndexCache.set(dataFlow, result);
    }
    return result;
  }

  /**
   * Format a single trace step for the chosen experience level ("beginner" | "developer" | "expert").
   */
  function describeTraceStep(step, mode, level = "beginner") {
    const lvl = normalizeLevel(level);
    const node = step.node;
    const edge = step.edge;
    const rel = edge.relation;
    const loc = `${node.file}:${node.line}`;

    if (lvl === "expert") {
      const parts = [
        `[${rel} · ${edge.certainty || "direct"}]`,
        `${node.scope || "<module>"} :: ${node.symbol}`,
        `(${loc})`,
      ];
      if (edge.paramName) parts.push(`param=${edge.paramName}`);
      if (edge.callSiteId) parts.push(`callSite=${edge.callSiteId}`);
      if (edge.evidence) parts.push(`— ${edge.evidence}`);
      return parts.join(" ");
    }

    if (lvl === "beginner") {
      const symLabel = humanizeName(node.symbol);
      const scopeLabel = humanizeName(node.scope);

      if (node.kind === "unknown_boundary") {
        if (node.boundaryKind === "dynamic" || edge.certainty === "dynamic") {
          return "Reaches a call whose exact target is picked only while the program runs, so CircuitLens stops tracking it here.";
        }
        if (node.boundaryKind === "external") {
          return `Passed into Python's built-in ${humanizeName(node.symbol)} tool (details inside Python itself are not opened).`;
        }
        return `Reaches ${humanizeName(node.symbol)}, which could not be matched to a known file in this project, so CircuitLens stops tracking here instead of guessing.`;
      }

      if (rel === "arg_pass") {
        if (mode === "forward") {
          const asNote = edge.paramName ? ` as ${humanizeName(edge.paramName)}` : "";
          return `Passed into ${scopeLabel}${asNote}.`;
        }
        return `Passed in from ${symLabel} inside ${scopeLabel}.`;
      }
      if (rel === "return_to") {
        if (mode === "forward") {
          return `What comes back is saved as ${symLabel} inside ${scopeLabel}.`;
        }
        return `Came back from ${scopeLabel}.`;
      }
      if (rel === "return_value") {
        return mode === "forward"
          ? `Sent back out by ${scopeLabel}.`
          : `Calculated from ${symLabel} before being returned.`;
      }
      if (rel === "iteration") {
        return mode === "forward"
          ? `Each item is picked up one at a time as ${symLabel} inside ${scopeLabel}.`
          : `Comes from stepping through ${symLabel} one item at a time.`;
      }
      if (rel === "branch_merge") {
        return `Depending on a decision check, ${symLabel} can take more than one possible path here.`;
      }
      if (rel === "mutation") {
        return mode === "forward"
          ? `Added into ${symLabel}.`
          : `Includes items added into ${symLabel}.`;
      }
      if (rel === "field_write") {
        return `Saved onto ${symLabel} so other actions on the same item can use it later.`;
      }
      if (rel === "transformed") {
        return mode === "forward"
          ? `Combined or changed into ${symLabel}.`
          : `Built from ${symLabel}.`;
      }
      if (rel === "direct_assign") {
        return mode === "forward"
          ? `Copied or kept as ${symLabel}.`
          : `Copied from ${symLabel}.`;
      }
      return `Touches ${symLabel} in ${scopeLabel}.`;
    }

    // Developer level
    if (node.kind === "unknown_boundary") {
      if (node.boundaryKind === "dynamic" || edge.certainty === "dynamic") {
        return `Dynamic boundary at ${node.symbol} (${loc}) — runtime target cannot be resolved statically.`;
      }
      if (node.boundaryKind === "external") {
        return `Built-in / standard library call ${node.symbol} (${loc}).`;
      }
      return `Unresolved boundary at ${node.symbol} (${loc}) — receiver or module not resolved statically.`;
    }

    if (rel === "arg_pass") {
      if (mode === "forward") {
        const paramNote = edge.paramName ? ` as parameter '${edge.paramName}'` : "";
        return `Passed${paramNote} into ${node.scope}() (${loc}).`;
      }
      return `Passed from ${node.symbol} in ${node.scope} (${loc}).`;
    }
    if (rel === "return_to") {
      if (mode === "forward") {
        return `Returned into ${node.symbol} in ${node.scope} (${loc}).`;
      }
      return `Returned from ${node.scope}() (${loc}).`;
    }
    if (rel === "return_value") {
      return mode === "forward"
        ? `Returned by ${node.scope}() (${loc}).`
        : `Computed for return from ${node.symbol} (${loc}).`;
    }
    if (rel === "iteration") {
      return mode === "forward"
        ? `Iterated element '${node.symbol}' in ${node.scope} (${loc}).`
        : `Derived by iterating over '${node.symbol}' (${loc}).`;
    }
    if (rel === "branch_merge") {
      return `Possible conditional/loop path for '${node.symbol}' (${loc}).`;
    }
    if (rel === "mutation") {
      return mode === "forward"
        ? `Appended/mutated into '${node.symbol}' (${loc}).`
        : `Includes value added to '${node.symbol}' (${loc}).`;
    }
    if (rel === "field_write") {
      return `Stored on attribute ${node.symbol} (${loc}).`;
    }
    if (rel === "transformed") {
      return mode === "forward"
        ? `Transformed into '${node.symbol}' (${loc}).`
        : `Transformed from '${node.symbol}' (${loc}).`;
    }
    if (rel === "direct_assign") {
      return mode === "forward"
        ? `Assigned to '${node.symbol}' (${loc}).`
        : `Assigned from '${node.symbol}' (${loc}).`;
    }
    return `${node.symbol} in ${node.scope} (${loc}).`;
  }

  /**
   * Perform context-sensitive backward and/or forward trace from startNodeId.
   * Prevents mixing distinct call sites via callSiteId matching and bounds recursion/depth.
   */
  function traceValue(indexOrDataFlow, startNodeId, options = {}) {
    const index = buildDataFlowIndex(indexOrDataFlow);
    const direction = options.direction || "both";
    const level = normalizeLevel(options.level || "developer");
    const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth > 0 ? options.maxDepth : DEFAULT_MAX_DEPTH;
    const maxNodes = Number.isInteger(options.maxNodes) && options.maxNodes > 0 ? options.maxNodes : DEFAULT_MAX_NODES;

    const startNode = index.nodeById.get(startNodeId) || null;
    if (!startNode) {
      return {
        startNode: null,
        backward: [],
        forward: [],
        truncated: false,
        truncationReason: "",
        recursionDetected: false,
        boundaries: [],
        touchedFiles: [],
        touchedScopeIds: [],
        fileTransitions: [],
      };
    }

    function traverse(mode) {
      const steps = [];
      const visited = new Set();
      const queue = [{ nodeId: startNodeId, stack: [], depth: 0 }];
      visited.add(`${startNodeId}|`);
      let truncated = false;
      let truncationReason = "";
      let recursionDetected = false;

      while (queue.length > 0) {
        const curr = queue.shift();
        if (curr.depth >= maxDepth) {
          truncated = true;
          truncationReason = `Traversal depth limit (${maxDepth}) reached.`;
          continue;
        }

        const adj =
          mode === "forward"
            ? index.outEdges.get(curr.nodeId) || []
            : index.inEdges.get(curr.nodeId) || [];

        for (const edge of adj) {
          const nextId = mode === "forward" ? edge.target : edge.source;
          let nextStack = curr.stack;

          if (mode === "forward") {
            if (edge.relation === "arg_pass" && edge.callSiteId) {
              if (curr.stack.includes(edge.callSiteId)) {
                recursionDetected = true;
                continue;
              }
              nextStack = curr.stack.concat(edge.callSiteId);
            } else if (edge.relation === "return_to" && edge.callSiteId) {
              if (curr.stack.length > 0) {
                if (curr.stack[curr.stack.length - 1] !== edge.callSiteId) {
                  continue;
                }
                nextStack = curr.stack.slice(0, -1);
              }
            }
          } else {
            if (edge.relation === "return_to" && edge.callSiteId) {
              if (curr.stack.includes(edge.callSiteId)) {
                recursionDetected = true;
                continue;
              }
              nextStack = curr.stack.concat(edge.callSiteId);
            } else if (edge.relation === "arg_pass" && edge.callSiteId) {
              if (curr.stack.length > 0) {
                if (curr.stack[curr.stack.length - 1] !== edge.callSiteId) {
                  continue;
                }
                nextStack = curr.stack.slice(0, -1);
              }
            }
          }

          const stackKey = nextStack.slice(-4).join(",");
          const visitKey = `${nextId}|${stackKey}`;
          if (visited.has(visitKey)) {
            if ((edge.relation === "arg_pass" || edge.relation === "return_to") && nextStack.length > curr.stack.length) {
              recursionDetected = true;
            }
            continue;
          }

          if (steps.length >= maxNodes) {
            truncated = true;
            truncationReason = `Trace step limit (${maxNodes}) reached.`;
            break;
          }

          visited.add(visitKey);
          const nextNode = index.nodeById.get(nextId);
          if (!nextNode) continue;

          const stepObj = {
            node: nextNode,
            fromNodeId: curr.nodeId,
            edge,
            depth: curr.depth + 1,
          };
          stepObj.summary = describeTraceStep(stepObj, mode, level);
          steps.push(stepObj);
          queue.push({ nodeId: nextId, stack: nextStack, depth: curr.depth + 1 });
        }

        if (truncated && steps.length >= maxNodes) {
          break;
        }
      }

      return { steps, truncated, truncationReason, recursionDetected };
    }

    const back =
      direction === "backward" || direction === "both"
        ? traverse("backward")
        : { steps: [], truncated: false, truncationReason: "", recursionDetected: false };
    const fwd =
      direction === "forward" || direction === "both"
        ? traverse("forward")
        : { steps: [], truncated: false, truncationReason: "", recursionDetected: false };

    const boundaries = [];
    const seenBoundaries = new Set();
    const touchedFiles = new Set([startNode.file]);
    const touchedScopeIds = new Set();
    if (startNode.scopeId) touchedScopeIds.add(startNode.scopeId);
    const fileTransitions = [];
    const seenTrans = new Set();

    const collectMeta = (steps, mode) => {
      for (const s of steps) {
        touchedFiles.add(s.node.file);
        if (s.node.scopeId) touchedScopeIds.add(s.node.scopeId);
        const prevNode = index.nodeById.get(s.fromNodeId);
        if (prevNode && prevNode.file !== s.node.file) {
          const fromF = mode === "forward" ? prevNode.file : s.node.file;
          const toF = mode === "forward" ? s.node.file : prevNode.file;
          const tKey = `${fromF}->${toF}`;
          if (!seenTrans.has(tKey)) {
            seenTrans.add(tKey);
            fileTransitions.push({ source: fromF, target: toF });
          }
        }
        if (
          s.node.kind === "unknown_boundary" ||
          s.edge.certainty === "dynamic" ||
          s.edge.certainty === "unknown" ||
          s.edge.relation === "branch_merge"
        ) {
          const bKey = `${s.node.file}:${s.node.line}:${s.node.symbol}:${s.edge.certainty}`;
          if (!seenBoundaries.has(bKey)) {
            seenBoundaries.add(bKey);
            boundaries.push({
              file: s.node.file,
              line: s.node.line,
              symbol: s.node.symbol,
              certainty: s.edge.certainty,
              boundaryKind: s.node.boundaryKind || (s.edge.relation === "branch_merge" ? "branch" : "unknown"),
              evidence: s.node.evidence || s.edge.evidence,
            });
          }
        }
      }
    };

    collectMeta(back.steps, "backward");
    collectMeta(fwd.steps, "forward");

    return {
      startNode,
      backward: back.steps,
      forward: fwd.steps,
      truncated: Boolean(back.truncated || fwd.truncated),
      truncationReason: back.truncationReason || fwd.truncationReason,
      recursionDetected: Boolean(back.recursionDetected || fwd.recursionDetected),
      boundaries,
      touchedFiles: Array.from(touchedFiles),
      touchedScopeIds: Array.from(touchedScopeIds),
      fileTransitions,
    };
  }

  /**
   * Automatically find up to `maxFlows` representative cross-file value chains
   * for newcomer walkthrough summaries. Cached on the DataFlowIndex to avoid repeated work.
   */
  function findRepresentativeFlows(indexOrDataFlow, maxFlows = 3) {
    const index = buildDataFlowIndex(indexOrDataFlow);
    if (index._repFlows && index._repFlowsMax === maxFlows) {
      return index._repFlows;
    }
    if (index.nodes.length === 0 || index.edges.length === 0) {
      index._repFlows = [];
      index._repFlowsMax = maxFlows;
      return index._repFlows;
    }

    const candidates = index.searchableValues.filter((n) => {
      if (n.kind !== "parameter" && n.kind !== "constant" && n.kind !== "variable") return false;
      const out = index.outEdges.get(n.id) || [];
      return out.length > 0;
    });

    const sampled = candidates.slice(0, 60);
    const scored = [];

    for (const start of sampled) {
      const hasIncoming = (index.inEdges.get(start.id) || []).length > 0;
      const tr = traceValue(index, start.id, { direction: "forward", maxDepth: 28, maxNodes: 80, level: "developer" });
      if (tr.forward.length < 2) continue;

      const spine = [
        {
          nodeId: start.id,
          file: start.file,
          scope: start.scope,
          symbol: start.symbol,
          line: start.line,
          kind: start.kind,
        },
      ];
      const seenHopKeys = new Set([`${start.file}|${start.scope}|${start.symbol}`]);

      for (const step of tr.forward) {
        const n = step.node;
        if (n.kind === "call_result" || n.kind === "branch_merge") continue;
        if (n.symbol === "self" || n.symbol === "cls" || n.symbol.startsWith("self.")) continue;
        const hopKey = `${n.file}|${n.scope}|${n.symbol}`;
        if (seenHopKeys.has(hopKey)) continue;
        seenHopKeys.add(hopKey);
        spine.push({
          nodeId: n.id,
          file: n.file,
          scope: n.scope,
          symbol: n.symbol,
          line: n.line,
          kind: n.kind,
          certainty: step.edge.certainty,
        });
        if (spine.length >= 9) break;
      }

      const distinctFiles = new Set(spine.map((h) => h.file)).size;
      const originBonus = hasIncoming ? 0 : 4;
      const score = distinctFiles * 10 + spine.length + originBonus;
      if (distinctFiles >= 2 || spine.length >= 3) {
        scored.push({ start, spine, distinctFiles, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.start.file.localeCompare(b.start.file));

    const chosen = [];
    const usedFiles = new Set();
    for (const item of scored) {
      if (chosen.length >= maxFlows) break;
      const key = `${item.start.file}:${item.start.symbol}`;
      if (usedFiles.has(key)) continue;
      const scopeKey = `${item.start.file}:${item.start.scope}`;
      if (usedFiles.has(scopeKey) && chosen.length > 0) continue;
      usedFiles.add(key);
      usedFiles.add(scopeKey);
      chosen.push(item);
    }

    index._repFlows = chosen;
    index._repFlowsMax = maxFlows;
    return chosen;
  }

  return {
    DEFAULT_MAX_DEPTH,
    DEFAULT_MAX_NODES,
    normalizeLevel,
    humanizeName,
    buildDataFlowIndex,
    traceValue,
    describeTraceStep,
    findRepresentativeFlows,
  };
});
