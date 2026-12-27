const fs = require("fs");
const { groupProviderCallRanges } = require("./providerCallRanges");
const path = require("path");
const { toPosixRel, uriToFsPath, isSafeWorkspaceRegularFile, detectFileLanguage, isTypeDeclarationFile } = require("./languageRouter");
const {
  MAX_JS_READ_BYTES,
  MAX_JS_TOKENS,
  MAX_JS_DEFS,
  MAX_JS_STEPS_PER_DEF,
  MAX_JS_UNKNOWN_CALLS,
  JS_BUILTIN_GLOBALS,
  JS_BUILTIN_METHODS,
  buildJsModuleResolver,
  parseJsFile,
} = require("./jsParser");

const DEFAULT_JS_PROVIDER_FILES_BUDGET = 150;
const DEFAULT_JS_DEF_BUDGET = 100;
const DEFAULT_JS_CH_BUDGET = 80;
const DEFAULT_JS_REF_BUDGET = 40;
const MAX_REEXPORT_DEPTH = 16;
const MAX_CYCLES_PER_JS_FILE = 4;
const MAX_SCC_BFS_STEPS = 50000;

const makePos = (vscode, l, c) => (vscode?.Position ? new vscode.Position(l, c) : { line: l, character: c });
const makeUri = (vscode, fsPath) =>
  vscode?.Uri?.file ? vscode.Uri.file(fsPath) : { scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") };

async function safeExec(vscode, command, ...args) {
  const optArg = args.length > 0 && args[args.length - 1] && args[args.length - 1].__providerRuntime
    ? args.pop()
    : null;
  const runtime = optArg ? optArg.__providerRuntime : null;
  const skipCache = Boolean(optArg && optArg.skipCache);
  if (runtime) {
    if (command === "vscode.executeDocumentSymbolProvider" && args[0]) {
      return runtime.getDocumentSymbols(uriToFsPath(args[0]), { uri: args[0], skipCache });
    }
    if (command === "vscode.executeDefinitionProvider" && args[0] && args[1]) {
      return runtime.getDefinitionLocations(uriToFsPath(args[0]), args[1].line, args[1].character, { uri: args[0], skipCache });
    }
    if (command === "vscode.executeTypeDefinitionProvider" && args[0] && args[1]) {
      return runtime.getTypeDefinitionLocations(uriToFsPath(args[0]), args[1].line, args[1].character, { uri: args[0], skipCache });
    }
    if (command === "vscode.executeImplementationProvider" && args[0] && args[1]) {
      return runtime.getImplementationLocations(uriToFsPath(args[0]), args[1].line, args[1].character, { uri: args[0], skipCache });
    }
    if (command === "vscode.executeReferenceProvider" && args[0] && args[1]) {
      return runtime.getReferenceLocations(uriToFsPath(args[0]), args[1].line, args[1].character, { uri: args[0], skipCache });
    }
    if (command === "vscode.prepareCallHierarchy" && args[0] && args[1]) {
      return runtime.prepareCallHierarchy(uriToFsPath(args[0]), args[1].line, args[1].character, { uri: args[0] });
    }
    if (command === "vscode.provideOutgoingCalls" && args[0]) {
      return runtime.provideOutgoingCalls(args[0]);
    }
  }
  if (!vscode?.commands?.executeCommand) return { ok: false, result: null };
  try {
    return { ok: true, result: await vscode.commands.executeCommand(command, ...args) };
  } catch (err) {
    return { ok: false, result: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Iterative Tarjan SCC to detect JS import/re-export cycles safely without recursion blowup.
 */
function detectJsImportCycles(jsFiles, resolvedAdj) {
  const cyclesByFile = new Map();
  for (const f of jsFiles) cyclesByFile.set(f, []);

  let nextIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const tarjanStack = [];
  const sccs = [];

  for (const root of jsFiles) {
    if (indices.has(root)) continue;
    const dfsStack = [{ node: root, edgeIdx: 0, edges: resolvedAdj.get(root) || [] }];
    indices.set(root, nextIndex);
    lowlink.set(root, nextIndex);
    nextIndex += 1;
    tarjanStack.push(root);
    onStack.add(root);

    while (dfsStack.length > 0) {
      const frame = dfsStack[dfsStack.length - 1];
      const u = frame.node;
      if (frame.edgeIdx < frame.edges.length) {
        const v = frame.edges[frame.edgeIdx].to;
        frame.edgeIdx += 1;
        if (!indices.has(v)) {
          indices.set(v, nextIndex);
          lowlink.set(v, nextIndex);
          nextIndex += 1;
          tarjanStack.push(v);
          onStack.add(v);
          dfsStack.push({ node: v, edgeIdx: 0, edges: resolvedAdj.get(v) || [] });
        } else if (onStack.has(v)) {
          const vIdx = indices.get(v);
          if (vIdx < lowlink.get(u)) lowlink.set(u, vIdx);
        }
      } else {
        dfsStack.pop();
        if (dfsStack.length > 0) {
          const parent = dfsStack[dfsStack.length - 1].node;
          if (lowlink.get(u) < lowlink.get(parent)) lowlink.set(parent, lowlink.get(u));
        }
        if (lowlink.get(u) === indices.get(u)) {
          const scc = [];
          while (tarjanStack.length > 0) {
            const w = tarjanStack.pop();
            onStack.delete(w);
            scc.push(w);
            if (w === u) break;
          }
          sccs.push(scc);
        }
      }
    }
  }

  const pushCycle = (targetFile, rec) => {
    const arr = cyclesByFile.get(targetFile);
    if (!arr || arr.length >= MAX_CYCLES_PER_JS_FILE) return;
    if (arr.some((c) => c.from === rec.from && c.to === rec.to && c.line === rec.line)) return;
    arr.push(rec);
  };

  for (const scc of sccs) {
    if (scc.length === 1) {
      const u = scc[0];
      for (const e of resolvedAdj.get(u) || []) {
        if (e.to === u) pushCycle(u, { from: u, to: u, line: e.line, chain: [u, u] });
      }
      continue;
    }

    const sccSet = new Set(scc);
    for (const u of scc) {
      for (const e of resolvedAdj.get(u) || []) {
        if (e.to === u) pushCycle(u, { from: u, to: u, line: e.line, chain: [u, u] });
      }
    }

    const uncovered = new Set(scc);
    let steps = 0;
    while (uncovered.size > 0 && steps < MAX_SCC_BFS_STEPS) {
      const start = uncovered.values().next().value;
      const parent = new Map();
      const queue = [];
      let qHead = 0;
      let closingFrom = null;
      let closingLine = 1;

      for (const e of resolvedAdj.get(start) || []) {
        if (!sccSet.has(e.to) || e.to === start) continue;
        if (!parent.has(e.to)) {
          parent.set(e.to, { prev: start, line: e.line });
          queue.push(e.to);
        }
      }
      while (qHead < queue.length && !closingFrom && steps < MAX_SCC_BFS_STEPS) {
        const cur = queue[qHead++];
        steps += 1;
        for (const e of resolvedAdj.get(cur) || []) {
          if (!sccSet.has(e.to)) continue;
          if (e.to === start) {
            closingFrom = cur;
            closingLine = e.line;
            break;
          }
          if (!parent.has(e.to)) {
            parent.set(e.to, { prev: cur, line: e.line });
            queue.push(e.to);
          }
        }
      }
      if (!closingFrom) {
        uncovered.delete(start);
        continue;
      }
      const chain = [start];
      const rev = [];
      let cur = closingFrom;
      let guard = 0;
      while (cur && cur !== start && guard++ < scc.length + 2) {
        rev.push(cur);
        cur = parent.get(cur)?.prev || null;
      }
      rev.reverse();
      chain.push(...rev, start);
      for (const member of chain) uncovered.delete(member);
      for (let i = 0; i < chain.length - 1; i += 1) {
        const u = chain[i];
        const v = chain[i + 1];
        const edgeObj = (resolvedAdj.get(u) || []).find((e) => e.to === v);
        pushCycle(u, { from: u, to: v, line: edgeObj ? edgeObj.line : closingLine, chain });
      }
    }
  }

  return cyclesByFile;
}

function flattenProviderSymbols(rawSyms, vscode) {
  const sk = (vscode && vscode.SymbolKind) || {};
  const fnKinds = new Set([sk.Function ?? 11, sk.Method ?? 5, sk.Constructor ?? 8]);
  const clsKinds = new Set([sk.Class ?? 4, sk.Struct ?? 22, sk.Interface ?? 10, sk.Enum ?? 9]);
  const typeKinds = new Set([sk.Interface ?? 10, sk.Enum ?? 9, sk.TypeParameter ?? 25]);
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
        const name = String(sym.name || "").replace(/\(\)$/, "").trim();
        if (name && (fnKinds.has(sym.kind) || clsKinds.has(sym.kind) || typeKinds.has(sym.kind))) {
          out.push({
            name,
            kind: sym.kind === (sk.Interface ?? 10)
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
  walk(rawSyms);
  return out;
}

/**
 * Analyze a JavaScript and/or TypeScript workspace using bounded local static analysis
 * (plus TypeScript pure syntax AST when safely available) and adaptive VS Code JS/TS provider
 * symbols, definitions, implementations, references, and calls.
 */
async function analyzeJsTsWorkspace(workspaceRoot, fileGroups = {}, options = {}) {
  const root = path.resolve(workspaceRoot);
  const vscode = options.vscode || null;
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const maxReadBytes = Number.isInteger(options.maxReadBytes) && options.maxReadBytes > 0 ? options.maxReadBytes : MAX_JS_READ_BYTES;
  const maxTokens = Number.isInteger(options.maxJsTokens) && options.maxJsTokens > 0 ? options.maxJsTokens : MAX_JS_TOKENS;
  const maxDefs = Number.isInteger(options.maxJsDefs) && options.maxJsDefs > 0 ? options.maxJsDefs : MAX_JS_DEFS;
  const providerFileBudget = Number.isInteger(options.providerFileBudget) ? options.providerFileBudget : DEFAULT_JS_PROVIDER_FILES_BUDGET;
  const defBudget = Number.isInteger(options.definitionBudget) ? options.definitionBudget : DEFAULT_JS_DEF_BUDGET;
  const chBudget = Number.isInteger(options.callHierarchyBudget) ? options.callHierarchyBudget : DEFAULT_JS_CH_BUDGET;
  const refBudget = Number.isInteger(options.referenceBudget) ? options.referenceBudget : DEFAULT_JS_REF_BUDGET;

  const jsInput = Array.isArray(fileGroups.jsFiles) ? fileGroups.jsFiles : [];
  const tsInput = Array.isArray(fileGroups.tsFiles) ? fileGroups.tsFiles : [];
  const fileLangMap = new Map();
  for (const rel of jsInput) fileLangMap.set(rel, "javascript");
  for (const rel of tsInput) fileLangMap.set(rel, "typescript");
  const sortedJs = Array.from(fileLangMap.keys()).sort();
  const resolver = buildJsModuleResolver(root, sortedJs, {
    servedRootContext: options.servedRootContext || null,
  });

  const parsedByFile = new Map();
  const fileInfos = new Map();
  const collectedServedMounts = [];
  const oversizedFiles = [];
  const tokensCappedFiles = [];
  const defsTruncatedFiles = [];

  const incCache = options.incrementalCache || null;
  const jsParseOptKey = `t=${maxTokens}:d=${maxDefs}:ts=${options.useTypeScriptParser !== false && !options.forceFallbackParser}`;

  for (const rel of sortedJs) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    if (!isSafeWorkspaceRegularFile(root, rel)) continue;
    const abs = path.join(root, rel);
    let textLines = [];
    let oversized = false;
    let parsed = null;

    if (incCache) {
      const entry = incCache.getParsedFile("js", abs, jsParseOptKey, {
        vscode,
        maxReadBytes,
        parseFn: (srcText) =>
          parseJsFile(rel, srcText, {
            maxTokens,
            maxDefs,
            vscode,
            workspaceRoot: root,
            tsAppRoot: options.tsAppRoot,
            tsModule: options.tsModule,
            useTypeScriptParser: options.useTypeScriptParser,
            forceFallbackParser: options.forceFallbackParser,
          }),
      });
      if (!entry) continue;
      parsed = entry.parsed;
      textLines = entry.lines;
      oversized = entry.oversized;
      if (oversized) oversizedFiles.push(rel);
    } else {
      let text = "";
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.size <= maxReadBytes) {
          text = fs.readFileSync(abs, "utf8");
        } else {
          oversized = true;
          oversizedFiles.push(rel);
        }
      } catch (_) {
        continue;
      }
      parsed = parseJsFile(rel, text, {
        maxTokens,
        maxDefs,
        vscode,
        workspaceRoot: root,
        tsAppRoot: options.tsAppRoot,
        tsModule: options.tsModule,
        useTypeScriptParser: options.useTypeScriptParser,
        forceFallbackParser: options.forceFallbackParser,
      });
      textLines = text ? text.split(/\r?\n/) : [];
    }
    if (parsed.tokensCapped) tokensCappedFiles.push(rel);
    if (parsed.defsTruncated) defsTruncatedFiles.push(rel);
    if (Array.isArray(parsed.servedMounts)) {
      for (const sm of parsed.servedMounts) {
        collectedServedMounts.push({
          path: sm.fsDir || ".",
          urlPrefix: sm.urlPrefix || "/",
          source: `${sm.source || "js"}:${rel}`,
          line: sm.line,
          file: rel,
          ...(sm.appVar ? { appVar: sm.appVar } : {}),
        });
      }
    }
    parsedByFile.set(rel, parsed);

    const resolvedImports = parsed.imports.map((imp) => {
      if (imp.kind === "dynamic_expr") {
        return {
          ...imp,
          status: "dynamic",
          targetFile: null,
          reason: `Dynamic specifier (${imp.rawSpec}) — resolved at runtime`,
        };
      }
      const r = resolver.resolve(rel, imp.rawSpec);
      return {
        ...imp,
        status: r.status,
        targetFile: r.targetFile,
        reason: r.reason,
        escapedWorkspace: Boolean(r.escapedWorkspace),
        escapedServedRoot: Boolean(r.escapedServedRoot),
        ambiguous: Boolean(r.ambiguous),
        candidates: r.candidates,
        servedRoot: r.servedRoot,
        urlPrefix: r.urlPrefix,
      };
    });

    const fileLang = fileLangMap.get(rel) || (detectFileLanguage(rel) === "typescript" ? "typescript" : "javascript");
    fileInfos.set(rel, {
      id: rel,
      path: rel,
      name: path.posix.basename(rel),
      language: fileLang,
      isDts: isTypeDeclarationFile(rel),
      absPath: abs,
      uri: makeUri(vscode, abs),
      lines: textLines,
      moduleType: resolver.getNearestModuleType(rel),
      oversized,
      parsed,
      resolvedImports,
      importById: new Map(resolvedImports.map((i) => [i.id, i])),
    });
  }

  const activeJsFiles = Array.from(fileInfos.keys()).sort();

  // Build export index per file (ESM + CJS + re-exports)
  const exportsByFile = new Map();
  for (const rel of activeJsFiles) {
    const info = fileInfos.get(rel);
    const expMap = new Map();
    const starReexports = [];
    for (const exp of info.parsed.exports) {
      if (exp.kind === "reexport") {
        const imp = exp.importId ? info.importById.get(exp.importId) : null;
        const fromFile = imp && imp.status === "resolved" ? imp.targetFile : null;
        if (exp.exported === "*" && exp.local === "*") {
          if (fromFile) starReexports.push(fromFile);
          continue;
        }
        expMap.set(exp.exported, {
          exported: exp.exported,
          kind: "reexport",
          fromFile,
          importedName: exp.local === "*" ? "*" : exp.importedName || exp.local,
          line: exp.line,
        });
      } else {
        expMap.set(exp.exported, {
          exported: exp.exported,
          kind: exp.kind || "ref",
          defId: exp.defId || null,
          local: exp.local,
          line: exp.line,
        });
      }
    }
    exportsByFile.set(rel, { map: expMap, starReexports });
  }

  function resolveExportedTarget(fileRel, exportName, visited = new Set()) {
    if (!fileRel || !exportsByFile.has(fileRel) || visited.size >= MAX_REEXPORT_DEPTH) return null;
    const visitKey = `${fileRel}::${exportName}`;
    if (visited.has(visitKey)) return null;
    visited.add(visitKey);

    const info = fileInfos.get(fileRel);
    const ex = exportsByFile.get(fileRel);
    if (!info || !ex) return null;

    if (exportName === "*") {
      // Namespace or whole-module export: if default exists, return its target
      if (ex.map.has("default")) {
        return resolveExportedTarget(fileRel, "default", visited);
      }
      return { kind: "namespace", file: fileRel };
    }

    const entry = ex.map.get(exportName);
    if (!entry && exportName === "default" && (fileRel.endsWith(".cjs") || info.moduleType === "commonjs") && ex.map.size > 0) {
      return { kind: "namespace", file: fileRel };
    }
    if (entry) {
      if (entry.kind === "reexport") {
        if (!entry.fromFile) return null;
        if (entry.importedName === "*") {
          return { kind: "namespace", file: entry.fromFile };
        }
        return resolveExportedTarget(entry.fromFile, entry.importedName, visited);
      }
      if (entry.defId) {
        const def = info.parsed.defsById.get(entry.defId);
        if (def) return { kind: "def", def, file: fileRel };
      }
      // Fallback: check top-level binding in target file
      const b = info.parsed.topLevelBindings.get(entry.local);
      if (b && b.kind === "local_def" && b.defId) {
        const def = info.parsed.defsById.get(b.defId);
        if (def) return { kind: "def", def, file: fileRel };
      }
      return { kind: "data", file: fileRel, name: entry.exported, line: entry.line };
    }

    for (const starFile of ex.starReexports) {
      const hit = resolveExportedTarget(starFile, exportName, visited);
      if (hit) return hit;
    }
    return null;
  }

  function resolveClassMethodDef(fileRel, className, methodName, visited = new Set()) {
    if (!fileRel || !className || !methodName || visited.has(`${fileRel}:${className}`)) return null;
    visited.add(`${fileRel}:${className}`);
    const info = fileInfos.get(fileRel);
    if (!info) return null;
    const cls = info.parsed.defs.find((d) => d.kind === "class" && d.name === className);
    if (!cls) return null;
    const methodDef = info.parsed.defs.find(
      (d) => d.parentId === cls.id && d.name === methodName && d.prefixKind !== "get" && d.prefixKind !== "set"
    );
    if (methodDef) return methodDef;
    if (cls.superClass) {
      const superBinding = info.parsed.topLevelBindings.get(cls.superClass.split(".")[0]);
      if (superBinding && superBinding.kind === "local_def") {
        return resolveClassMethodDef(fileRel, cls.superClass, methodName, visited);
      }
      if (superBinding && (superBinding.kind === "import" || superBinding.kind === "ns_import")) {
        const imp = info.importById.get(superBinding.importId);
        if (imp && imp.status === "resolved" && imp.targetFile) {
          const baseName = cls.superClass.includes(".") ? cls.superClass.split(".").pop() : superBinding.importedName;
          const target = resolveExportedTarget(imp.targetFile, baseName === "*" ? "default" : baseName);
          if (target?.def?.kind === "class") {
            return resolveClassMethodDef(target.file, target.def.name, methodName, visited);
          }
        }
      }
    }
    return null;
  }

  function resolveStaticCall(rawCall, fromFileRel, ownerDef) {
    const info = fileInfos.get(fromFileRel);
    if (!info) return { status: "unresolved", label: rawCall.target || "unknown" };

    if (rawCall.forceDynamic) {
      return {
        status: "dynamic",
        label: rawCall.target || "dynamic()",
        detail: rawCall.reason || "Dynamic runtime call target",
      };
    }

    if (rawCall.isDynamicImport) {
      const imp = info.importById.get(rawCall.importId);
      if (imp && imp.status === "resolved" && imp.targetFile) {
        const tInfo = fileInfos.get(imp.targetFile);
        const firstDef = tInfo?.parsed.defs.find((d) => d.kind !== "class");
        return {
          status: "resolved",
          label: `import("${rawCall.importSpec}")`,
          targetFile: imp.targetFile,
          targetDefId: firstDef ? firstDef.id : `js:mod:${imp.targetFile}`,
          targetLine: firstDef ? firstDef.line : null,
          targetColumn: firstDef ? firstDef.selectionColumn || 1 : null,
          targetName: imp.targetFile,
          isDynamicImport: true,
          detail: `Dynamic import() to ${imp.targetFile}`,
        };
      }
      return {
        status: imp?.status === "external" ? "external" : "unresolved",
        label: rawCall.target,
        detail: imp?.reason || "Dynamic import target not found in workspace",
      };
    }

    const parts = Array.isArray(rawCall.parts) && rawCall.parts.length > 0 ? rawCall.parts : [rawCall.target];
    const rootName = parts[0];
    const binding = rawCall.resolvedBinding;

    // `this.method(...)` inside class method
    if (rootName === "this" && parts.length === 2 && rawCall.classContext) {
      const mDef = resolveClassMethodDef(fromFileRel, rawCall.classContext, parts[1]);
      if (mDef) {
        return {
          status: "resolved",
          label: mDef.qualname,
          targetDefId: mDef.id,
          targetFile: fromFileRel,
          targetLine: mDef.line,
          targetName: mDef.qualname,
          detail: `Calls ${mDef.qualname}`,
        };
      }
    }

    // `super(...)` inside subclass
    if (rootName === "super" && rawCall.classContext) {
      const mDef = resolveClassMethodDef(fromFileRel, rawCall.classContext, "constructor");
      if (mDef && mDef.file !== fromFileRel) {
        return {
          status: "resolved",
          label: mDef.qualname,
          targetDefId: mDef.id,
          targetFile: mDef.file,
          targetLine: mDef.line,
          targetName: mDef.qualname,
        };
      }
    }

    // Scope-resolved binding
    if (binding) {
      if (binding.isTypeOnly) {
        return {
          status: "unresolved",
          label: rawCall.target,
          detail: `Type-only binding '${rootName}' cannot be called at runtime`,
        };
      }
      if (binding.kind === "param") {
        if (parts.length === 1) {
          return {
            status: "dynamic",
            label: `${rootName}()`,
            detail: `Callback parameter '${rootName}' invoked at runtime`,
          };
        }
        if (JS_BUILTIN_METHODS.has(parts[parts.length - 1])) {
          return { status: "external", label: rawCall.target, detail: `Built-in method .${parts[parts.length - 1]}()` };
        }
        return {
          status: "unresolved",
          label: rawCall.target,
          detail: `Method call on parameter '${rootName}' (receiver type not statically verified)`,
        };
      }

      if (binding.kind === "local_def" && binding.defId) {
        const localDef = info.parsed.defsById.get(binding.defId);
        if (localDef && !localDef.isTypeDeclaration) {
          if (parts.length === 1) {
            return {
              status: "resolved",
              label: localDef.qualname,
              targetDefId: localDef.id,
              targetFile: fromFileRel,
              targetLine: localDef.line,
              targetName: localDef.qualname,
              isClass: localDef.kind === "class",
              isDeclaration: Boolean(localDef.isDeclaration),
            };
          }
          if (parts.length === 2 && localDef.kind === "class") {
            const mDef = resolveClassMethodDef(fromFileRel, localDef.name, parts[1]);
            if (mDef) {
              return {
                status: "resolved",
                label: mDef.qualname,
                targetDefId: mDef.id,
                targetFile: mDef.file,
                targetLine: mDef.line,
                targetName: mDef.qualname,
              };
            }
          }
        }
      }

      if (binding.kind === "class_instance") {
        const cParts = binding.classParts || [];
        const rb = binding.rootBinding;
        let clsTarget = null;
        if (rb?.kind === "local_def" && rb.defId) {
          const d = info.parsed.defsById.get(rb.defId);
          if (d?.kind === "class") clsTarget = { file: fromFileRel, def: d };
        } else if (rb && (rb.kind === "import" || rb.kind === "ns_import")) {
          const imp = info.importById.get(rb.importId);
          if (imp?.status === "resolved" && imp.targetFile) {
            const symName = rb.kind === "ns_import" && cParts.length >= 2 ? cParts[1] : rb.importedName;
            const t = resolveExportedTarget(imp.targetFile, symName === "*" ? "default" : symName);
            if (t?.def?.kind === "class") clsTarget = { file: t.file, def: t.def };
          }
        }
        if (clsTarget && parts.length === 2) {
          const mDef = resolveClassMethodDef(clsTarget.file, clsTarget.def.name, parts[1]);
          if (mDef) {
            return {
              status: "resolved",
              label: mDef.qualname,
              targetDefId: mDef.id,
              targetFile: mDef.file,
              targetLine: mDef.line,
              targetName: mDef.qualname,
            };
          }
        }
      }

      if (binding.kind === "import" || binding.kind === "ns_import") {
        const imp = info.importById.get(binding.importId);
        if (!imp) {
          return { status: "unresolved", label: rawCall.target, detail: "Missing import record" };
        }
        if (imp.status === "external") {
          return { status: "external", label: rawCall.target, detail: imp.reason };
        }
        if (imp.status !== "resolved" || !imp.targetFile) {
          return { status: "unresolved", label: rawCall.target, detail: imp.reason };
        }

        const tFile = imp.targetFile;
        const targetExportName =
          binding.kind === "ns_import"
            ? parts.length === 1
              ? "default"
              : parts[1]
            : binding.importedName;
        const resolved = resolveExportedTarget(tFile, targetExportName);

        if (resolved?.kind === "namespace" && parts.length >= 2) {
          const propIdx = binding.kind === "import" && binding.importedName === "default" && parts.length === 2 ? 1 : parts.length >= 3 ? 2 : -1;
          if (propIdx !== -1) {
            const nested = resolveExportedTarget(resolved.file, parts[propIdx]);
            if (nested?.def) {
              return {
                status: "resolved",
                label: nested.def.qualname,
                targetDefId: nested.def.id,
                targetFile: nested.file,
                targetLine: nested.def.line,
                targetName: nested.def.qualname,
                isClass: nested.def.kind === "class",
              };
            }
          }
        }

        if (resolved?.def && !resolved.def.isTypeDeclaration) {
          if (
            (binding.kind === "import" && parts.length === 2 && resolved.def.kind === "class") ||
            (binding.kind === "ns_import" && parts.length === 3 && resolved.def.kind === "class")
          ) {
            const mName = parts[parts.length - 1];
            const mDef = resolveClassMethodDef(resolved.file, resolved.def.name, mName);
            if (mDef) {
              return {
                status: "resolved",
                label: mDef.qualname,
                targetDefId: mDef.id,
                targetFile: mDef.file,
                targetLine: mDef.line,
                targetName: mDef.qualname,
              };
            }
          }
          if (
            (binding.kind === "import" && parts.length === 1) ||
            (binding.kind === "ns_import" && parts.length <= 2)
          ) {
            return {
              status: "resolved",
              label: resolved.def.qualname,
              targetDefId: resolved.def.id,
              targetFile: resolved.file,
              targetLine: resolved.def.line,
              targetName: resolved.def.qualname,
              isClass: resolved.def.kind === "class",
              isDeclaration: Boolean(resolved.def.isDeclaration),
            };
          }
        }
        return {
          status: "unresolved",
          label: rawCall.target,
          detail: `Target '${rawCall.target}' not uniquely resolved in ${tFile}`,
        };
      }
    }

    // Known JS / Node / DOM built-ins
    if (JS_BUILTIN_GLOBALS.has(rootName)) {
      return { status: "external", label: rawCall.target, detail: `JavaScript built-in (${rawCall.target})` };
    }
    if (parts.length >= 2 && JS_BUILTIN_METHODS.has(parts[parts.length - 1])) {
      return { status: "external", label: rawCall.target, detail: `Standard JS method .${parts[parts.length - 1]}()` };
    }

    return {
      status: "unresolved",
      label: rawCall.target,
      detail: `Target '${rawCall.target}' could not be statically resolved in workspace`,
    };
  }

  // Resolve all steps inside each def & topLevelCalls
  const resolvedStepsByDefId = new Map();
  const topStepsByFile = new Map();

  function convertStepTree(rawSteps, fromFileRel, ownerDef) {
    const hierSteps = [];
    const callableSteps = [];
    for (const st of rawSteps || []) {
      if (hierSteps.length >= MAX_JS_STEPS_PER_DEF) break;
      if (st.kind === "branch") {
        const hierArms = [];
        const callableArms = [];
        for (const arm of st.branches || []) {
          const conv = convertStepTree(arm.steps, fromFileRel, ownerDef);
          hierArms.push({ label: arm.label, line: arm.line, steps: conv.hierSteps });
          callableArms.push({ label: arm.label, line: arm.line, steps: conv.callableSteps });
        }
        hierSteps.push({
          kind: "branch",
          branchKind: st.branchKind,
          line: st.line,
          label: st.condition || st.branchKind,
          condition: st.condition || st.branchKind,
          hasElse: st.hasElse,
          branches: hierArms,
        });
        callableSteps.push({
          kind: "branch",
          branchKind: st.branchKind,
          line: st.line,
          label: st.condition || st.branchKind,
          condition: st.condition || st.branchKind,
          hasElse: st.hasElse,
          branches: callableArms,
        });
        continue;
      }
      if (st.kind === "callback") {
        const conv = convertStepTree(st.steps, fromFileRel, ownerDef);
        const cbHier = {
          kind: "callback",
          branchKind: "callback",
          line: st.line,
          endLine: st.endLine || st.line,
          viaCall: st.viaCall || null,
          label: st.label || (st.viaCall ? `callback in ${st.viaCall}` : "anonymous callback"),
          isDeferred: true,
          steps: conv.hierSteps,
        };
        const cbCallable = {
          kind: "callback",
          line: st.line,
          endLine: st.endLine || st.line,
          viaCall: st.viaCall || null,
          label: cbHier.label,
          isDeferred: true,
          steps: conv.callableSteps,
        };
        hierSteps.push(cbHier);
        callableSteps.push(cbCallable);
        continue;
      }
      if (st.kind === "return") {
        callableSteps.push({
          kind: "return",
          line: st.line,
          endLine: st.endLine || st.line,
          expr: st.expr || "undefined",
        });
        continue;
      }
      if (st.kind === "call") {
        const res = resolveStaticCall(st, fromFileRel, ownerDef);
        const hStep = {
          kind: "call",
          line: st.line,
          column: st.column || 1,
          label: res.label || st.target,
          expression: st.expr || st.target,
          status: res.status,
          targetDefId: res.targetDefId || null,
          targetFile: res.targetFile || null,
          targetLine: res.targetLine || null,
          targetColumn: res.targetColumn || null,
          targetName: res.targetName || null,
          isClass: Boolean(res.isClass),
          detail: res.detail || "",
          _rawCall: st,
        };
        hierSteps.push(hStep);
        callableSteps.push({
          kind: "call",
          line: st.line,
          endLine: st.line,
          expr: st.expr || st.target,
          call: {
            target: res.targetName || res.label || st.target,
            status: res.status,
            targetCallableId: res.targetDefId || null,
            targetFile: res.targetFile || null,
            targetLine: res.targetLine || null,
            targetColumn: res.targetColumn || null,
            isClass: Boolean(res.isClass),
          },
          _hStepRef: hStep,
        });
      }
    }
    return { hierSteps, callableSteps };
  }

  for (const rel of activeJsFiles) {
    const info = fileInfos.get(rel);
    for (const def of info.parsed.defs) {
      if (def.kind === "class") continue;
      resolvedStepsByDefId.set(def.id, convertStepTree(def.steps, rel, def));
    }
    topStepsByFile.set(rel, convertStepTree(info.parsed.topLevelCalls, rel, null));
  }

  // Adaptive VS Code JS language provider enrichment (when running inside VS Code)
  const runtime = options.providerRuntime || null;
  const activeFileRel = typeof options.activeFileRel === "string" ? options.activeFileRel.replace(/\\/g, "/") : null;
  const tsExt = vscode?.extensions?.getExtension ? vscode.extensions.getExtension("vscode.typescript-language-features") : null;
  const isTrusted = vscode?.workspace && typeof vscode.workspace.isTrusted === "boolean" ? vscode.workspace.isTrusted : true;
  if (tsExt && isTrusted && !tsExt.isActive && typeof tsExt.activate === "function") {
    try { await tsExt.activate(); } catch (_) {}
  }
  const hasVscodeCommands = Boolean(vscode?.commands?.executeCommand);
  const providerWaitMs = Number.isInteger(options.providerWaitMs)
    ? options.providerWaitMs
    : hasVscodeCommands && tsExt && isTrusted
    ? 2500
    : 0;

  let providerSymbolsFiles = 0;
  let providerDefUpgrades = 0;
  let providerChUpgrades = 0;
  let providerCallbackUpgrades = 0;
  let providerAliasUpgrades = 0;
  let providerImplUpgrades = 0;
  let providerRefUpgrades = 0;
  let providerDefBudgetHit = false;
  let providerChBudgetHit = false;
  const providerStatsByLang = {
    javascript: { symbolsFiles: 0, defUpgrades: 0, chUpgrades: 0, callbackUpgrades: 0, aliasUpgrades: 0, implUpgrades: 0, refUpgrades: 0 },
    typescript: { symbolsFiles: 0, defUpgrades: 0, chUpgrades: 0, callbackUpgrades: 0, aliasUpgrades: 0, implUpgrades: 0, refUpgrades: 0 },
  };
  const defsByFileForMatch = new Map();
  for (const rel of activeJsFiles) {
    defsByFileForMatch.set(rel, fileInfos.get(rel).parsed.defs);
  }

  function findUniqueDefAtProviderLocation(targetRel, tLine, allowTypeDecl = false) {
    const list = (defsByFileForMatch.get(targetRel) || []).filter(
      (d) => d.kind !== "class" && (allowTypeDecl || !d.isTypeDeclaration)
    );
    const exact = list.filter((d) => d.line === tLine || (d.line <= tLine && tLine <= d.endLine));
    if (exact.length === 1) return { status: "unique", def: exact[0] };
    if (exact.length > 1) {
      // Pick tightest enclosing callable at tLine
      let best = exact[0];
      let bestSpan = best.endLine - best.line;
      for (const c of exact.slice(1)) {
        const sp = c.endLine - c.line;
        if (sp < bestSpan) {
          best = c;
          bestSpan = sp;
        }
      }
      return { status: "unique", def: best };
    }
    return { status: "none" };
  }

  const orderedBaseJs = runtime
    ? runtime.orderFilesByActive(activeJsFiles, activeFileRel)
    : activeFileRel && activeJsFiles.includes(activeFileRel)
    ? [activeFileRel, ...activeJsFiles.filter((f) => f !== activeFileRel)]
    : activeJsFiles;

  if (hasVscodeCommands && isTrusted && activeJsFiles.length > 0) {
    // 1. Query DocumentSymbolProvider (prioritizing active file, bounded)
    let checkedWait = false;
    for (const rel of orderedBaseJs.slice(0, providerFileBudget)) {
      if (shouldCancel()) throw new Error("Scan cancelled");
      const info = fileInfos.get(rel);
      let symRes = await safeExec(vscode, "vscode.executeDocumentSymbolProvider", info.uri, { __providerRuntime: runtime });
      if (!checkedWait && symRes.ok && (!Array.isArray(symRes.result) || symRes.result.length === 0) && providerWaitMs > 0 && info.parsed.lineCount > 0) {
        const deadline = Date.now() + providerWaitMs;
        while (Date.now() < deadline && !shouldCancel()) {
          await new Promise((r) => setTimeout(r, 250));
          symRes = await safeExec(vscode, "vscode.executeDocumentSymbolProvider", info.uri, { __providerRuntime: runtime, skipCache: true });
          if (symRes.ok && Array.isArray(symRes.result) && symRes.result.length > 0) break;
        }
      }
      checkedWait = true;
      if (symRes.ok && Array.isArray(symRes.result) && symRes.result.length > 0) {
        providerSymbolsFiles += 1;
        if (providerStatsByLang[info.language]) providerStatsByLang[info.language].symbolsFiles += 1;
        const flat = flattenProviderSymbols(symRes.result, vscode);
        for (const ps of flat) {
          const hit = (info.parsed.defs || []).find(
            (d) => (d.name === ps.name || d.qualname.endsWith(`.${ps.name}`)) && Math.abs(d.line - ps.line) <= 1
          );
          if (hit) {
            hit.selectionColumn = ps.selectionColumn;
            hit.providerVerified = true;
          }
        }
      }
    }

    // 2. Prioritized bounded enrichment of unresolved aliases/members, interface calls, JSX components, AND callback invocations
    const collectEnrichCandidates = (stepList, ownerDef, rel, out = [], inCallback = false) => {
      for (const s of stepList || []) {
        if (s.kind === "branch") {
          for (const arm of s.branches || []) collectEnrichCandidates(arm.steps, ownerDef, rel, out, inCallback);
        } else if (s.kind === "callback") {
          collectEnrichCandidates(s.steps, ownerDef, rel, out, true);
        } else if (s.kind === "call") {
          const isUnresolved = s.status === "unresolved";
          const isCallbackParam = s.status === "dynamic" && s._rawCall?.resolvedBinding?.kind === "param";
          if (isUnresolved || isCallbackParam) {
            const isActive = activeFileRel && rel === activeFileRel ? 0 : 1;
            const isAliasOrMember = isUnresolved && /\./.test(s.expression || s.label || "") ? 0 : 1;
            const priority = isActive * 10 + (inCallback ? 0 : isCallbackParam ? 1 : isAliasOrMember ? 2 : 3);
            out.push({ step: s, ownerDef, rel, isCallbackParam, inCallback, priority });
          }
        }
      }
      return out;
    };

    const allCandidates = [];
    for (const rel of orderedBaseJs) {
      const info = fileInfos.get(rel);
      for (const def of info.parsed.defs) {
        const conv = resolvedStepsByDefId.get(def.id);
        if (conv) collectEnrichCandidates(conv.hierSteps, def, rel, allCandidates, false);
      }
      const topConv = topStepsByFile.get(rel);
      if (topConv) collectEnrichCandidates(topConv.hierSteps, null, rel, allCandidates, false);
    }
    allCandidates.sort((a, b) => a.priority - b.priority);

    const resolveLocsToTarget = (locs, allowTypeDecl = false) => {
      let exactStartTarget = null;
      let enclosingTarget = null;
      let aliasTarget = null;
      let sawExternal = false;
      let sawTypeOrDeclOnly = false;
      let ambiguousExact = false;
      let ambiguousEnclosing = false;
      const exactTargets = new Map();
      const candidateNames = [];
      for (const loc of locs || []) {
        const fsPath = uriToFsPath(loc?.targetUri || loc?.uri);
        const range = loc?.targetSelectionRange || loc?.targetRange || loc?.range;
        if (!fsPath) continue;
        const tRel = toPosixRel(root, fsPath);
        if (!tRel || !fileInfos.has(tRel)) {
          sawExternal = true;
          continue;
        }
        if (!range?.start) continue;
        const tLine = range.start.line + 1;
        const tCol = (range.start.character || 0) + 1;
        const found = findUniqueDefAtProviderLocation(tRel, tLine, true);
        if (found.status === "unique") {
          if (!allowTypeDecl && (found.def.isTypeDeclaration || found.def.isDeclaration || isTypeDeclarationFile(tRel))) {
            sawTypeOrDeclOnly = true;
            if (!aliasTarget) aliasTarget = { file: tRel, line: tLine, col: tCol, isDeclaration: true };
            continue;
          }
          const candLabel = `${found.def.qualname} (${tRel}:L${found.def.line})`;
          if (!candidateNames.includes(candLabel)) candidateNames.push(candLabel);
          const isExactDefStart = found.def.line === tLine || found.def.selectionLine === tLine;
          if (isExactDefStart) {
            if (["function", "method", "nested_function"].includes(found.def.kind))
              exactTargets.set(found.def.id, found.def);
            if (exactStartTarget && exactStartTarget.id !== found.def.id) ambiguousExact = true;
            else exactStartTarget = found.def;
          } else {
            if (enclosingTarget && enclosingTarget.id !== found.def.id) ambiguousEnclosing = true;
            else enclosingTarget = found.def;
            if (!aliasTarget) aliasTarget = { file: tRel, line: tLine, col: tCol };
          }
        } else if (isTypeDeclarationFile(tRel)) {
          sawTypeOrDeclOnly = true;
          if (!aliasTarget) aliasTarget = { file: tRel, line: tLine, col: tCol, isDeclaration: true };
        } else if (!aliasTarget) {
          aliasTarget = { file: tRel, line: tLine, col: tCol };
        }
      }
      const matchedTarget = !ambiguousExact && exactStartTarget
        ? exactStartTarget
        : !exactStartTarget && !ambiguousEnclosing
        ? enclosingTarget
        : null;
      const ambiguous = ambiguousExact || (!exactStartTarget && ambiguousEnclosing);
      return {
        matchedTarget,
        ambiguous,
        candidateNames,
        exactTargets: [...exactTargets.values()],
        sawExternal,
        sawTypeOrDeclOnly,
        aliasTarget,
        hasExactStart: Boolean(exactStartTarget),
      };
    };

    const probeColForStep = (info, st) => {
      const line0 = Math.max(0, st.line - 1);
      const expr = String(st.expression || st.label || "");
      const m = expr.match(/([A-Za-z_$][A-Za-z0-9_$]*)(?:<[^>()]*>)?\s*\(/);
      if (m) {
        const lineText = (info.lines && info.lines[line0]) || "";
        const startOffset = Math.max(0, (st.column || 1) - 1);
        const escName = m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const callRe = new RegExp(`(?<![A-Za-z0-9_$])${escName}(?:<[^>()]*>)?\\s*\\(`, "g");
        callRe.lastIndex = startOffset;
        const hit = callRe.exec(lineText);
        if (hit && hit.index - startOffset <= 64) return hit.index;
      }
      return Math.max(0, (st.column || 1) - 1);
    };

    let defQueries = 0;
    let checkedDefWait = false;
    for (const cand of allCandidates) {
      if (shouldCancel()) throw new Error("Scan cancelled");
      if (defQueries >= defBudget) {
        providerDefBudgetHit = true;
        break;
      }
      const { step: st, ownerDef, rel, isCallbackParam, inCallback } = cand;
      const info = fileInfos.get(rel);
      defQueries += 1;
      const probeLine0 = st.line - 1;
      const probeCol0 = probeColForStep(info, st);
      let res = await safeExec(vscode, "vscode.executeDefinitionProvider", info.uri, makePos(vscode, probeLine0, probeCol0), { __providerRuntime: runtime });
      if (!checkedDefWait && res.ok && (!res.result || (Array.isArray(res.result) && res.result.length === 0)) && providerWaitMs > 0) {
        const deadline = Date.now() + Math.min(providerWaitMs, 2500);
        while (Date.now() < deadline && !shouldCancel()) {
          await new Promise((r) => setTimeout(r, 250));
          res = await safeExec(vscode, "vscode.executeDefinitionProvider", info.uri, makePos(vscode, probeLine0, probeCol0), { __providerRuntime: runtime, skipCache: true });
          if (res.ok && ((Array.isArray(res.result) && res.result.length > 0) || (!Array.isArray(res.result) && res.result))) break;
        }
      }
      checkedDefWait = true;
      if (!res.ok || !res.result) continue;
      const locs = Array.isArray(res.result) ? res.result : [res.result];
      let resolved = resolveLocsToTarget(locs);
      const directDefinitionTargets = resolved.exactTargets;

      // If DefinitionProvider landed on an interface/declaration (e.g. TS interface method or .d.ts),
      // try ImplementationProvider once within budget and preserve ambiguity if multiple implementations exist.
      if (!resolved.matchedTarget && !resolved.ambiguous && resolved.sawTypeOrDeclOnly && defQueries < defBudget) {
        defQueries += 1;
        const implRes = await safeExec(vscode, "vscode.executeImplementationProvider", info.uri, makePos(vscode, probeLine0, probeCol0), { __providerRuntime: runtime });
        if (implRes.ok && implRes.result) {
          const implLocs = Array.isArray(implRes.result) ? implRes.result : [implRes.result];
          const implResolved = resolveLocsToTarget(implLocs);
          if (implResolved.ambiguous) {
            resolved = implResolved;
          } else if (implResolved.matchedTarget) {
            resolved = implResolved;
            providerImplUpgrades += 1;
            if (providerStatsByLang[info.language]) providerStatsByLang[info.language].implUpgrades += 1;
          }
        }
      }

      // For callback parameters or local aliases where DefinitionProvider points to the param/alias site itself,
      // try bounded TypeDefinitionProvider or 1-hop alias RHS follow-up (still within defBudget).
      if (
        !resolved.ambiguous &&
        (!resolved.matchedTarget || (isCallbackParam && ownerDef && resolved.matchedTarget.id === ownerDef.id)) &&
        defQueries < defBudget
      ) {
        if (isCallbackParam) {
          defQueries += 1;
          const tRes = await safeExec(vscode, "vscode.executeTypeDefinitionProvider", info.uri, makePos(vscode, probeLine0, probeCol0), { __providerRuntime: runtime });
          if (tRes.ok && tRes.result) {
            const tLocs = Array.isArray(tRes.result) ? tRes.result : [tRes.result];
            const tResolved = resolveLocsToTarget(tLocs);
            if (tResolved.ambiguous) {
              resolved = tResolved;
            } else if (tResolved.matchedTarget && (!ownerDef || tResolved.matchedTarget.id !== ownerDef.id)) {
              resolved = tResolved;
            }
          }
        } else if (resolved.aliasTarget && !resolved.hasExactStart && !resolved.aliasTarget.isDeclaration) {
          const aliasInfo = fileInfos.get(resolved.aliasTarget.file);
          const aliasLineText = aliasInfo?.lines?.[resolved.aliasTarget.line - 1] || "";
          const eqIdx = aliasLineText.indexOf("=");
          if (aliasInfo && eqIdx !== -1) {
            const rhsMatch = aliasLineText.slice(eqIdx + 1).match(/([A-Za-z_$][A-Za-z0-9_$.]*)/);
            if (rhsMatch) {
              const segs = rhsMatch[1].split(".");
              const tail = segs[segs.length - 1];
              const rhsCol0 = aliasLineText.indexOf(tail, eqIdx + 1);
              if (rhsCol0 !== -1) {
                defQueries += 1;
                const hopRes = await safeExec(
                  vscode,
                  "vscode.executeDefinitionProvider",
                  aliasInfo.uri,
                  makePos(vscode, resolved.aliasTarget.line - 1, rhsCol0),
                  { __providerRuntime: runtime }
                );
                if (hopRes.ok && hopRes.result) {
                  const hopLocs = Array.isArray(hopRes.result) ? hopRes.result : [hopRes.result];
                  const hopResolved = resolveLocsToTarget(hopLocs);
                  if (hopResolved.ambiguous || hopResolved.matchedTarget) {
                    resolved = hopResolved;
                    if (hopResolved.matchedTarget && !hopResolved.ambiguous) {
                      providerAliasUpgrades += 1;
                      if (providerStatsByLang[info.language]) providerStatsByLang[info.language].aliasUpgrades += 1;
                    }
                  }
                }
              }
            }
          }
        }
      }

      if (resolved.ambiguous) {
        st.ambiguous = true;
        // Only direct definition results at concrete callable declarations
        // establish candidates. Implementation lists alone do not.
        if (directDefinitionTargets.length > 1) {
          st.status = "dynamic";
          st.candidateDefIds = directDefinitionTargets.map(d => d.id);
          st.candidatePartial = resolved.sawExternal || resolved.sawTypeOrDeclOnly;
        } else st.status = "unresolved";
        st.detail = `Ambiguous target (${resolved.candidateNames.slice(0, 3).join(", ")}) — preserved without guessing`;
        continue;
      }

      const langLabel = info.language === "typescript" ? "TS" : "JS";
      if (resolved.matchedTarget && !resolved.ambiguous) {
        // Never treat jumping back to the enclosing function's own parameter declaration as resolving a callback/member call
        if (ownerDef && resolved.matchedTarget.id === ownerDef.id && (isCallbackParam || (st._rawCall?.parts?.length || 0) >= 2)) {
          continue;
        }
        st.status = "resolved";
        st.targetDefId = resolved.matchedTarget.id;
        st.targetFile = resolved.matchedTarget.file;
        st.targetLine = resolved.matchedTarget.line;
        st.targetColumn = resolved.matchedTarget.selectionColumn || 1;
        st.targetName = resolved.matchedTarget.qualname;
        st.label = resolved.matchedTarget.qualname;
        st.detail = isCallbackParam
          ? `VS Code ${langLabel} provider callback target -> ${resolved.matchedTarget.file}:L${resolved.matchedTarget.line}`
          : `VS Code ${langLabel} provider definition -> ${resolved.matchedTarget.file}:L${resolved.matchedTarget.line}`;
        providerDefUpgrades += 1;
        if (providerStatsByLang[info.language]) providerStatsByLang[info.language].defUpgrades += 1;
        if (isCallbackParam || inCallback) {
          providerCallbackUpgrades += 1;
          if (providerStatsByLang[info.language]) providerStatsByLang[info.language].callbackUpgrades += 1;
        }
      } else if (!isCallbackParam && resolved.sawExternal && !resolved.matchedTarget && !resolved.ambiguous) {
        st.status = "external";
        st.detail = `External library / runtime type definition (VS Code ${langLabel} provider)`;
        providerDefUpgrades += 1;
        if (providerStatsByLang[info.language]) providerStatsByLang[info.language].defUpgrades += 1;
      }
    }

    // Re-sync callableSteps call metadata from upgraded hierSteps
    const syncCallableCalls = (conv) => {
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
          }
        }
      };
      walkSync(conv.callableSteps);
    };
    for (const conv of resolvedStepsByDefId.values()) syncCallableCalls(conv);
    for (const conv of topStepsByFile.values()) syncCallableCalls(conv);

    // 3. Prioritized Call Hierarchy on runtime defs (active file first, bounded)
    const allCallDefs = orderedBaseJs.flatMap((rel) =>
      fileInfos.get(rel).parsed.defs.filter((d) => d.kind !== "class" && !d.isTypeDeclaration && !d.isDeclaration)
    );
    if (allCallDefs.length > chBudget) providerChBudgetHit = true;
    for (const def of allCallDefs.slice(0, chBudget)) {
      if (shouldCancel()) throw new Error("Scan cancelled");
      const info = fileInfos.get(def.file);
      const prep = await safeExec(vscode, "vscode.prepareCallHierarchy", info.uri, makePos(vscode, def.line - 1, (def.selectionColumn || 1) - 1), { __providerRuntime: runtime });
      if (!prep.ok || !Array.isArray(prep.result) || prep.result.length === 0) continue;
      const chosen = prep.result[0];
      const outRes = await safeExec(vscode, "vscode.provideOutgoingCalls", chosen, { __providerRuntime: runtime });
      if (!outRes.ok || !Array.isArray(outRes.result) || outRes.result.length === 0) continue;
      const conv = resolvedStepsByDefId.get(def.id);
      if (!conv) continue;

      const { groups, keyFor } = groupProviderCallRanges(outRes.result, uriToFsPath);
      const handledRanges = new Set();
      for (const oc of outRes.result) {
        if (!oc?.to) continue;
        const toFs = uriToFsPath(oc.to.uri);
        const toRel = toFs ? toPosixRel(root, toFs) : null;
        if (!toRel || !fileInfos.has(toRel)) continue;
        const tLine = oc.to.selectionRange?.start ? oc.to.selectionRange.start.line + 1 : 1;
        const found = findUniqueDefAtProviderLocation(toRel, tLine);
        if (found.status !== "unique") continue;
        const targetDef = found.def;
        const ranges = Array.isArray(oc.fromRanges) && oc.fromRanges.length > 0 ? oc.fromRanges : [null];
        for (const r of ranges) {
          const callLine = r?.start ? r.start.line + 1 : def.line;
          const key = keyFor(r), group = groups.get(key);
          if (group?.size > 1) {
            if (handledRanges.has(key)) continue;
            handledRanges.add(key);
            const ids = new Set();
            let partial = false;
            for (const item of group.values()) {
              const fsPath = uriToFsPath(item.uri);
              const rel = fsPath ? toPosixRel(root, fsPath) : null;
              const found = rel && fileInfos.has(rel)
                ? findUniqueDefAtProviderLocation(rel, (item.selectionRange?.start?.line ?? -1) + 1, true) : null;
              if (found?.status === "unique" && !found.def.isDeclaration && !found.def.isTypeDeclaration &&
                  ["function","method","nested_function"].includes(found.def.kind)) ids.add(found.def.id);
              else partial = true;
            }
            const matches = conv.hierSteps.filter(s => s.kind === "call" && s.line === callLine &&
              s.column === r.start.character + 1);
            const step = matches.length === 1 ? matches[0] : matches.length === 0
              ? { kind: "call", line: callLine, column: r.start.character + 1, label: "Dynamic call" } : null;
            if (step) {
              if (!matches.length) conv.hierSteps.push(step);
              step.status = "dynamic"; step.targetDefId = null; step.targetFile = null;
              step.targetLine = null; step.candidateDefIds = [...ids]; step.candidatePartial = partial;
              step.detail = "Multiple provider targets at this call site. Runtime selection is unknown.";
              if (!matches.length) conv.callableSteps.push({ kind: "call", line: callLine, endLine: callLine,
                expr: "dynamic call", _hStepRef: step, call: { status: "dynamic", target: "Dynamic call" } });
            }
            continue;
          }
          const already = conv.hierSteps.some(
            (s) => s.kind === "call" && s.status === "resolved" && s.targetDefId === targetDef.id && (s.line || 0) === callLine
          );
          if (!already) {
            const unresMatch = conv.hierSteps.find(
              (s) => s.kind === "call" && s.status === "unresolved" && !s.ambiguous && (s.line || 0) === callLine
            );
            if (unresMatch) {
              unresMatch.status = "resolved";
              unresMatch.targetDefId = targetDef.id;
              unresMatch.targetFile = targetDef.file;
              unresMatch.targetLine = targetDef.line;
              unresMatch.targetColumn = targetDef.selectionColumn || 1;
              unresMatch.targetName = targetDef.qualname;
              unresMatch.label = targetDef.qualname;
              unresMatch.detail = `VS Code Call Hierarchy -> ${targetDef.file}:L${targetDef.line}`;
              syncCallableCalls(conv);
              providerChUpgrades += 1;
              if (providerStatsByLang[info.language]) providerStatsByLang[info.language].chUpgrades += 1;
            } else if (conv.hierSteps.length < MAX_JS_STEPS_PER_DEF) {
              const addedH = {
                kind: "call",
                line: callLine,
                column: r?.start ? r.start.character + 1 : 1,
                label: targetDef.qualname,
                expression: `${targetDef.name}()`,
                status: "resolved",
                targetDefId: targetDef.id,
                targetFile: targetDef.file,
                targetLine: targetDef.line,
                targetColumn: targetDef.selectionColumn || 1,
                targetName: targetDef.qualname,
                detail: `VS Code Call Hierarchy -> ${targetDef.file}:L${targetDef.line}`,
              };
              conv.hierSteps.push(addedH);
              conv.callableSteps.push({
                kind: "call",
                line: callLine,
                endLine: callLine,
                expr: `${targetDef.name}()`,
                call: {
                  target: targetDef.qualname,
                  status: "resolved",
                  targetCallableId: targetDef.id,
                  targetFile: targetDef.file,
                  targetLine: targetDef.line,
                  targetColumn: targetDef.selectionColumn || 1,
                  isClass: false,
                },
              });
              providerChUpgrades += 1;
              if (providerStatsByLang[info.language]) providerStatsByLang[info.language].chUpgrades += 1;
            }
          }
        }
      }
    }

    // 4. Bounded ReferenceProvider verification for exported runtime callables that have matching unresolved call sites
    const hasRemainingUnresolved = Array.from(resolvedStepsByDefId.values())
      .concat(Array.from(topStepsByFile.values()))
      .some((conv) => conv.hierSteps.some((s) => s.kind === "call" && s.status === "unresolved" && !s.ambiguous));
    if (hasRemainingUnresolved && refBudget > 0) {
      let refQueries = 0;
      const exportedRuntimeDefs = orderedBaseJs.flatMap((rel) => {
        const info = fileInfos.get(rel);
        const expDefIds = new Set(info.parsed.exports.map((e) => e.defId).filter(Boolean));
        return info.parsed.defs.filter((d) => expDefIds.has(d.id) && d.kind !== "class" && !d.isTypeDeclaration && !d.isDeclaration);
      });
      for (const targetDef of exportedRuntimeDefs) {
        if (shouldCancel()) throw new Error("Scan cancelled");
        if (refQueries >= refBudget) break;
        const tInfo = fileInfos.get(targetDef.file);
        refQueries += 1;
        const refRes = await safeExec(
          vscode,
          "vscode.executeReferenceProvider",
          tInfo.uri,
          makePos(vscode, targetDef.line - 1, (targetDef.selectionColumn || 1) - 1),
          { __providerRuntime: runtime }
        );
        if (!refRes.ok || !Array.isArray(refRes.result)) continue;
        for (const loc of refRes.result) {
          const fsPath = uriToFsPath(loc?.targetUri || loc?.uri);
          const range = loc?.targetSelectionRange || loc?.targetRange || loc?.range;
          if (!fsPath || !range?.start) continue;
          const rRel = toPosixRel(root, fsPath);
          if (!rRel || !fileInfos.has(rRel)) continue;
          const rLine = range.start.line + 1;
          const rInfo = fileInfos.get(rRel);
          // A reference is evidence only when its exact span is the callee
          // token of this call. Passing or storing a function is not a call.
          if (!range.end || range.end.line !== range.start.line) continue;
          const lineText = rInfo.lines?.[rLine - 1] || "";
          const refStart = range.start.character, refEnd = range.end.character;
          if (lineText.slice(refStart, refEnd) !== targetDef.name ||
              !/^\s*\(/.test(lineText.slice(refEnd))) continue;
          const candidatesToCheck = [
            topStepsByFile.get(rRel),
            ...rInfo.parsed.defs.map((d) => resolvedStepsByDefId.get(d.id)).filter(Boolean),
          ].filter(Boolean);
          for (const conv of candidatesToCheck) {
            const matchCall = conv.hierSteps.find(
              (s) =>
                s.kind === "call" &&
                s.status === "unresolved" &&
                !s.ambiguous &&
                s.line === rLine &&
                (s.column || 1) <= refStart + 1 &&
                (s.column || 1) + String(s.expression || s.label || "").length > refStart
            );
            if (matchCall) {
              matchCall.status = "resolved";
              matchCall.targetDefId = targetDef.id;
              matchCall.targetFile = targetDef.file;
              matchCall.targetLine = targetDef.line;
              matchCall.targetColumn = targetDef.selectionColumn || 1;
              matchCall.targetName = targetDef.qualname;
              matchCall.label = targetDef.qualname;
              matchCall.detail = `VS Code Reference provider -> ${targetDef.file}:L${targetDef.line}`;
              syncCallableCalls(conv);
              providerRefUpgrades += 1;
              if (providerStatsByLang[rInfo.language]) providerStatsByLang[rInfo.language].refUpgrades += 1;
            }
          }
        }
      }
    }
  }

  // Build workspace edges (imports + cross-file calls), incoming map, and cycle detection
  const incomingByFile = new Map();
  for (const rel of activeJsFiles) incomingByFile.set(rel, new Set());
  const wsEdgeBuckets = new Map();
  const resolvedImportAdj = new Map();
  for (const rel of activeJsFiles) resolvedImportAdj.set(rel, []);

  const addWsBucket = (source, target, kind, status, symbol, line, detail) => {
    if (!source || !target || source === target) return;
    incomingByFile.get(target)?.add(source);
    const key = `${kind}:${source}->${target}`;
    if (!wsEdgeBuckets.has(key)) {
      wsEdgeBuckets.set(key, {
        id: `ws:js:${kind}:${source}->${target}`,
        source,
        target,
        kind,
        status,
        symbols: [],
        lines: [],
        detail,
      });
    }
    const b = wsEdgeBuckets.get(key);
    if (symbol && !b.symbols.includes(symbol)) b.symbols.push(symbol);
    if (Number.isInteger(line) && !b.lines.includes(line)) b.lines.push(line);
  };

  for (const rel of activeJsFiles) {
    const info = fileInfos.get(rel);
    for (const imp of info.resolvedImports) {
      if (imp.status === "resolved" && imp.targetFile) {
        const syms = imp.bindings.length > 0 ? imp.bindings.map((b) => b.local).slice(0, 3).join(", ") : imp.rawSpec;
        if (imp.isTypeOnly) {
          addWsBucket(
            rel,
            imp.targetFile,
            "type_import",
            "resolved",
            syms,
            imp.line,
            `Type-only import from ${rel} to ${imp.targetFile} (erased at runtime)`
          );
        } else {
          resolvedImportAdj.get(rel).push({ to: imp.targetFile, line: imp.line });
          addWsBucket(
            rel,
            imp.targetFile,
            "import",
            "resolved",
            syms,
            imp.line,
            `${imp.kind === "cjs" ? "CommonJS require" : imp.kind === "reexport" ? "Re-export" : imp.kind === "dynamic" ? "Dynamic import()" : "ESM import"} from ${rel} to ${imp.targetFile}`
          );
        }
      }
    }
  }

  const cyclesByFile = detectJsImportCycles(activeJsFiles, resolvedImportAdj);

  const filesOutput = [];
  const definitionsOut = [];
  const entrySeeds = [];

  const stripInternalStepRefs = (list) =>
    (list || []).map((s) => {
      if (s.kind === "branch") {
        return { ...s, branches: (s.branches || []).map((a) => ({ ...a, steps: stripInternalStepRefs(a.steps) })) };
      }
      if (s.kind === "callback") {
        return { ...s, steps: stripInternalStepRefs(s.steps) };
      }
      const { _rawCall, _hStepRef, ...clean } = s;
      return clean;
    });

  const collectCallsFromSteps = (stepList, out = [], inDeferred = false) => {
    for (const s of stepList || []) {
      if (s.kind === "branch") {
        for (const a of s.branches || []) collectCallsFromSteps(a.steps, out, inDeferred);
      } else if (s.kind === "callback") {
        collectCallsFromSteps(s.steps, out, true);
      } else if (s.kind === "call") {
        out.push(inDeferred ? { ...s, isDeferred: true } : s);
      }
    }
    return out;
  };

  for (const rel of activeJsFiles) {
    const info = fileInfos.get(rel);
    const parsed = info.parsed;

    const inputs = info.resolvedImports.map((imp) => {
      const bindNames = imp.bindings.map((b) => (b.imported && b.imported !== b.local ? `${b.imported} as ${b.local}` : b.local));
      return {
        id: imp.id,
        kind: imp.isTypeOnly ? "input_type_import" : "input_import",
        isTypeOnly: Boolean(imp.isTypeOnly),
        name: imp.rawSpec,
        module: imp.rawSpec,
        symbol: bindNames.length > 0 ? bindNames.join(", ") : null,
        label: imp.isTypeOnly
          ? `import type "${imp.rawSpec}"`
          : imp.kind === "cjs"
          ? `require("${imp.rawSpec}")`
          : imp.kind === "reexport"
          ? `export ... from "${imp.rawSpec}"`
          : imp.kind === "dynamic" || imp.kind === "dynamic_expr"
          ? `import(${imp.rawSpec})`
          : `import "${imp.rawSpec}"`,
        targetFile: imp.targetFile,
        status: imp.status,
        broken: false,
        line: imp.line,
        column: imp.column,
        detail: imp.isTypeOnly ? `${imp.reason} (type-only, erased at runtime)` : imp.reason,
      };
    });

    const components = [];
    const callables = [];
    const outputs = [];
    const internalEdges = [];
    const seenEdgeKeys = new Set();
    const pushInternalEdge = (edge) => {
      const k = `${edge.source}->${edge.target}:${edge.kind}:${edge.line || 0}:${edge.label || ""}`;
      if (seenEdgeKeys.has(k)) return;
      seenEdgeKeys.add(k);
      internalEdges.push(edge);
    };

    const topConv = topStepsByFile.get(rel) || { hierSteps: [], callableSteps: [] };
    const topAllCalls = collectCallsFromSteps(topConv.hierSteps);
    const immediateTopCalls = topAllCalls.filter((c) => !c.isDeferred);
    const hasDeferredTopCallbacks = topAllCalls.some((c) => c.isDeferred) || topConv.hierSteps.some((s) => s.kind === "callback");
    const hasEntryEffects = !info.isDts && Boolean(parsed.hasRequireMainGuard || parsed.hasTopLevelEffects || topAllCalls.length > 0 || hasDeferredTopCallbacks);
    const entryKind = parsed.hasRequireMainGuard
      ? "main_guard"
      : hasEntryEffects
      ? "top_level_effects"
      : "library";
    const entryId = `entry:${rel}:__module__`;

    if (hasEntryEffects) {
      components.push({
        id: entryId,
        kind: "entrypoint",
        name: parsed.hasRequireMainGuard ? "require.main === module" : "Module Top-Level",
        line: parsed.mainGuardLine || 1,
        endLine: parsed.lineCount || 1,
        signature: parsed.hasRequireMainGuard ? "if (require.main === module)" : `${info.name} (top-level execution)`,
        docstring: `Top-level ${info.language === "typescript" ? "TypeScript" : "JavaScript"} execution steps`,
      });
      const cleanTopHier = stripInternalStepRefs(topConv.hierSteps);
      definitionsOut.push({
        id: entryId,
        file: rel,
        language: info.language,
        kind: "entrypoint",
        name: info.name,
        qualname: `${rel} (top-level)`,
        line: parsed.mainGuardLine || 1,
        endLine: parsed.lineCount || 1,
        selectionColumn: 1,
        entryKind,
        steps: cleanTopHier,
      });
      entrySeeds.push({
        defId: entryId,
        file: rel,
        line: parsed.mainGuardLine || 1,
        entryKind,
        label: `${rel} (${parsed.hasRequireMainGuard ? "main guard" : "top-level"})`,
      });
    }

    // Add top-level data bindings
    for (const tv of parsed.topLevelVars) {
      components.push({
        id: tv.id,
        kind: "data",
        name: tv.name,
        line: tv.line,
        endLine: tv.endLine,
        signature: tv.signature,
        docstring: "Module-scope variable",
      });
    }

    // Add classes, interfaces, type aliases, enums, declarations, functions, methods, nested functions
    for (const def of parsed.defs) {
      if (def.kind === "interface" || def.kind === "type_alias" || def.kind === "declaration" || (def.kind === "enum" && def.isTypeDeclaration)) {
        components.push({
          id: def.id,
          kind: def.kind,
          name: def.name,
          line: def.line,
          endLine: def.endLine,
          isDeclaration: true,
          isTypeDeclaration: Boolean(def.isTypeDeclaration),
          signature: def.signature,
          docstring: def.isTypeDeclaration ? "TypeScript type declaration (erased at runtime)" : "TypeScript ambient declaration",
        });
        definitionsOut.push({
          id: def.id,
          file: rel,
          language: info.language,
          kind: def.kind,
          name: def.name,
          qualname: def.qualname,
          line: def.line,
          endLine: def.endLine,
          selectionColumn: def.selectionColumn,
          isDeclaration: true,
          isTypeDeclaration: Boolean(def.isTypeDeclaration),
          steps: [],
        });
        continue;
      }

      if (def.kind === "enum") {
        components.push({
          id: def.id,
          kind: "enum",
          name: def.name,
          line: def.line,
          endLine: def.endLine,
          signature: def.signature,
          docstring: "TypeScript runtime enum",
        });
        definitionsOut.push({
          id: def.id,
          file: rel,
          language: info.language,
          kind: "enum",
          name: def.name,
          qualname: def.qualname,
          line: def.line,
          endLine: def.endLine,
          selectionColumn: def.selectionColumn,
          steps: [],
        });
        continue;
      }

      if (def.kind === "class") {
        const basesList = [
          ...(def.superClass ? [def.superClass] : []),
          ...(Array.isArray(def.implementsTypes) ? def.implementsTypes : []),
        ];
        components.push({
          id: def.id,
          kind: "class",
          name: def.name,
          line: def.line,
          endLine: def.endLine,
          bases: basesList.length > 0 ? basesList : undefined,
          isDeclaration: Boolean(def.isDeclaration),
          signature: def.signature,
          docstring: [
            def.superClass ? `Extends ${def.superClass}` : "",
            def.implementsTypes?.length ? `Implements ${def.implementsTypes.join(", ")}` : "",
          ].filter(Boolean).join(" · "),
          methods: def.methods || [],
        });
        definitionsOut.push({
          id: def.id,
          file: rel,
          language: info.language,
          kind: "class",
          name: def.name,
          qualname: def.qualname,
          line: def.line,
          endLine: def.endLine,
          selectionColumn: def.selectionColumn,
          isDeclaration: Boolean(def.isDeclaration),
          steps: [],
        });
        continue;
      }

      const conv = resolvedStepsByDefId.get(def.id) || { hierSteps: [], callableSteps: [] };
      const cleanHier = stripInternalStepRefs(conv.hierSteps);
      const cleanCallableSteps = stripInternalStepRefs(conv.callableSteps);

      if (def.kind === "function") {
        components.push({
          id: def.id,
          kind: "function",
          name: def.name,
          line: def.line,
          endLine: def.endLine,
          isAsync: def.isAsync,
          args: (def.params || []).map((p) => p.name),
          overloadCount: def.overloadCount || 0,
          signature: def.signature,
          docstring: def.overloadCount ? `${def.overloadCount} overload signature(s)` : "",
        });
      }

      callables.push({
        id: def.id,
        kind: def.kind,
        name: def.name,
        qualname: def.qualname,
        line: def.line,
        endLine: def.endLine,
        selectionColumn: def.selectionColumn,
        isAsync: def.isAsync,
        params: def.params || [],
        overloads: def.overloads,
        overloadCount: def.overloadCount || 0,
        parentId: def.parentId || null,
        ownerClass: def.ownerClass || null,
        signature: def.signature,
        steps: cleanCallableSteps,
        returnsList: def.returns || [],
        limits: {
          unresolvedCount: collectCallsFromSteps(cleanHier).filter((c) => c.status === "unresolved").length,
          dynamicCount: collectCallsFromSteps(cleanHier).filter((c) => c.status === "dynamic").length,
          totalTopOps: cleanCallableSteps.length,
          stepsTruncated: (def.steps || []).length > MAX_JS_STEPS_PER_DEF,
        },
      });

      definitionsOut.push({
        id: def.id,
        file: rel,
        language: info.language,
        kind: def.kind,
        name: def.name,
        qualname: def.qualname,
        line: def.line,
        endLine: def.endLine,
        selectionColumn: def.selectionColumn,
        parentId: def.parentId || undefined,
        ownerClass: def.ownerClass || undefined,
        overloadCount: def.overloadCount || 0,
        steps: cleanHier,
      });

      // Internal & workspace edges for resolved calls inside this def
      const calls = collectCallsFromSteps(cleanHier);
      for (const c of calls) {
        if (c.status === "resolved" && c.targetFile) {
          if (c.targetFile !== rel) {
            addWsBucket(rel, c.targetFile, "call", "resolved", c.targetName || c.label, c.line, `Calls ${c.targetName || c.label} in ${c.targetFile}`);
            // Connect to matching import input if available
            const matchImp = info.resolvedImports.find((i) => i.status === "resolved" && i.targetFile === c.targetFile);
            if (matchImp) {
              pushInternalEdge({
                source: matchImp.id,
                target: def.parentId || def.id,
                kind: "import",
                label: c.targetName || c.label,
                status: "resolved",
                line: c.line,
                detail: `Uses ${c.targetName || c.label} from ${c.targetFile}`,
              });
            }
          } else if (c.targetDefId) {
            const srcChip = def.parentId || def.id;
            const tgtDef = parsed.defsById.get(c.targetDefId);
            const tgtChip = tgtDef?.parentId || c.targetDefId;
            if (srcChip !== tgtChip) {
              pushInternalEdge({
                source: srcChip,
                target: tgtChip,
                kind: "call",
                label: c.targetName || c.label,
                status: "resolved",
                line: c.line,
                detail: `Calls ${c.targetName || c.label}`,
              });
            }
          }
        }
      }
    }

    // Top-level calls -> workspace & internal edges
    for (const c of topAllCalls) {
      if (c.status === "resolved" && c.targetFile) {
        if (c.targetFile !== rel) {
          addWsBucket(rel, c.targetFile, "call", "resolved", c.targetName || c.label, c.line, `Top-level call to ${c.targetName || c.label}`);
        } else if (c.targetDefId && hasEntryEffects) {
          const tgtDef = parsed.defsById.get(c.targetDefId);
          const tgtChip = tgtDef?.parentId || c.targetDefId;
          pushInternalEdge({
            source: entryId,
            target: tgtChip,
            kind: "call",
            label: c.isDeferred ? `deferred: ${c.targetName || c.label}` : c.targetName || c.label,
            status: "resolved",
            line: c.line,
            detail: c.isDeferred
              ? `Deferred callback call to ${c.targetName || c.label} (runs when triggered, not immediately)`
              : `Top-level call to ${c.targetName || c.label}`,
          });
        }
      }
    }

    // Exports -> outputs rail
    const seenOutNames = new Set();
    for (const exp of parsed.exports) {
      if (seenOutNames.has(exp.exported)) continue;
      seenOutNames.add(exp.exported);
      const outId = `out:${rel}:${exp.exported}@L${exp.line}`;
      outputs.push({
        id: outId,
        kind: "output_export",
        name: exp.exported,
        symbolKind: exp.kind || "export",
        line: exp.line,
        consumers: [],
        label: exp.exported === "default" ? "export default" : `export ${exp.exported}`,
        detail: exp.fromSpec ? `Re-exports ${exp.local} from ${exp.fromSpec}` : `Exports ${exp.exported}`,
      });
      if (exp.defId) {
        const compDef = parsed.defsById.get(exp.defId);
        const srcId = compDef?.parentId || exp.defId;
        pushInternalEdge({
          source: srcId,
          target: outId,
          kind: "export",
          label: "exports",
          status: "resolved",
          line: exp.line,
          detail: `Exports ${exp.exported}`,
        });
      }
    }

    // Collect unknownCalls (unresolved & dynamic ONLY)
    const unknownCalls = [];
    const seenUk = new Set();
    const dynCalls = [];
    const unresCalls = [];

    const harvestUnknownFromOwner = (stepsList, ownerId, ownerName) => {
      for (const c of collectCallsFromSteps(stepsList)) {
        if (c.status !== "unresolved" && c.status !== "dynamic") continue;
        const expr = c.expression || c.label || "unknown()";
        const k = `${c.line}:${c.column || 1}:${expr}`;
        if (!seenUk.has(k) && unknownCalls.length < MAX_JS_UNKNOWN_CALLS) {
          seenUk.add(k);
          const item = {
            id: `uk:${info.language === "typescript" ? "ts" : "js"}:${rel}:${c.line}:${c.column || 1}:${unknownCalls.length + 1}`,
            file: rel,
            language: info.language,
            line: c.line,
            column: c.column || 1,
            expression: expr,
            target: c.label || expr,
            category: c.status === "dynamic" ? "dynamic" : "unresolved",
            ambiguous: Boolean(c.ambiguous),
            reason: c.detail || `Unresolved ${info.language === "typescript" ? "TypeScript" : "JavaScript"} call`,
            ownerId,
            ownerCallableId: ownerId,
            ownerName,
          };
          unknownCalls.push(item);
          if (c.status === "dynamic") dynCalls.push({ ...c, fromId: ownerId });
          else unresCalls.push({ ...c, fromId: ownerId });
        }
      }
    };

    if (hasEntryEffects) {
      harvestUnknownFromOwner(topConv.hierSteps, entryId, info.name);
    }
    for (const def of parsed.defs) {
      if (def.kind === "class" || def.kind === "interface" || def.kind === "type_alias" || def.kind === "enum" || def.isTypeDeclaration || def.isDeclaration) continue;
      const conv = resolvedStepsByDefId.get(def.id);
      if (conv) {
        harvestUnknownFromOwner(conv.hierSteps, def.parentId || def.id, def.qualname);
      }
    }

    if (dynCalls.length > 0) {
      const dynId = `dyn:${rel}`;
      components.push({
        id: dynId,
        kind: "dynamic_sink",
        name: "Dynamic / Runtime Calls",
        line: dynCalls[0].line,
        endLine: dynCalls[0].line,
        signature: `${dynCalls.length} dynamic call(s)`,
        docstring: "Calls whose target depends on runtime values or dynamic dispatch.",
      });
      for (const dc of dynCalls) {
        pushInternalEdge({
          source: dc.fromId,
          target: dynId,
          kind: "dynamic",
          label: dc.label,
          status: "dynamic",
          line: dc.line,
          detail: dc.detail || "Dynamic call",
        });
      }
    }
    if (unresCalls.length > 0) {
      const unresId = `unres:${rel}`;
      components.push({
        id: unresId,
        kind: "unresolved_sink",
        name: "Unresolved Targets",
        line: unresCalls[0].line,
        endLine: unresCalls[0].line,
        signature: `${unresCalls.length} unresolved call(s)`,
        docstring: "Calls whose target could not be verified statically or by VS Code JS provider.",
      });
      for (const uc of unresCalls) {
        pushInternalEdge({
          source: uc.fromId,
          target: unresId,
          kind: "unresolved",
          label: uc.label,
          status: "unresolved",
          line: uc.line,
          detail: uc.detail || "Unresolved call",
        });
      }
    }

    const fnCount = parsed.defs.filter((d) => (d.kind === "function" || d.kind === "method" || d.kind === "nested_function") && !d.isDeclaration).length;
    const clsCount = parsed.defs.filter((d) => d.kind === "class").length;
    const typeDeclCount = parsed.defs.filter((d) => d.isTypeDeclaration || d.isDeclaration).length;
    const dynImportCount = info.resolvedImports.filter((i) => i.status === "dynamic").length;
    const unresImportCount = info.resolvedImports.filter((i) => i.status === "unresolved").length;
    const extImportCount = info.resolvedImports.filter((i) => i.status === "external").length;
    const cycList = cyclesByFile.get(rel) || [];

    filesOutput.push({
      id: rel,
      path: rel,
      name: info.name,
      language: info.language,
      module: rel,
      lineCount: parsed.lineCount,
      docstring: parsed.parseError
        ? `Syntax issue near line ${parsed.parseError.line}`
        : info.isDts
        ? `${typeDeclCount} type declaration(s) · ${outputs.length} export(s) · ${inputs.length} import(s)`
        : `${fnCount} function(s)${typeDeclCount > 0 ? ` · ${typeDeclCount} type(s)` : ""} · ${outputs.length} export(s) · ${inputs.length} import(s)`,
      parseError: parsed.parseError,
      metrics: {
        classes: clsCount,
        functions: fnCount,
        typeDeclarations: typeDeclCount,
        imports: inputs.length,
        externalImports: extImportCount,
        unresolvedImports: unresImportCount,
        dynamicRefs: dynCalls.length + dynImportCount,
        unresolvedRefs: unresCalls.length,
        diagnosticCount: 0,
        outputs: outputs.length,
      },
      diagnostics: [],
      unknownCalls,
      webNavRefs: parsed.webNavRefs || [],
      integrationRefs: parsed.integrationRefs || null,
      incomingFiles: Array.from(incomingByFile.get(rel) || []).sort(),
      entryInfo: {
        kind: entryKind,
        entryLine: parsed.mainGuardLine || 1,
        mainGuardLine: parsed.mainGuardLine || 1,
        mainGuardCalls: immediateTopCalls.slice(0, 3).map((c) => c.label),
        hasDeferredCallbacks: hasDeferredTopCallbacks && immediateTopCalls.filter((c) => c.status === "resolved").length === 0,
      },
      callables,
      internal: { inputs, components, outputs, edges: internalEdges },
      jsMeta: {
        ext: path.posix.extname(rel).toLowerCase(),
        isTypeDeclarationFile: info.isDts,
        usedTypeScriptAst: Boolean(parsed.usedTypeScriptAst),
        moduleType: info.moduleType,
        tokensCapped: parsed.tokensCapped,
        defsTruncated: parsed.defsTruncated,
        hasDynamicExports: parsed.hasDynamicExports,
        importCycles: cycList,
      },
    });
  }

  // Populate export consumers across files in O(outputs + imports)
  const filesById = new Map(filesOutput.map((f) => [f.id, f]));
  const consumerSets = new WeakMap();
  for (const rel of activeJsFiles) {
    const info = fileInfos.get(rel);
    for (const imp of info.resolvedImports) {
      if (imp.status !== "resolved" || !imp.targetFile) continue;
      const targetOutFile = filesById.get(imp.targetFile);
      if (!targetOutFile) continue;
      const impBindings = imp.bindings;
      for (const out of targetOutFile.internal.outputs || []) {
        const matched = impBindings.some((b) => b.imported === out.name || b.imported === "*");
        if (matched || impBindings.length === 0) {
          let set = consumerSets.get(out);
          if (!set) {
            set = new Set(out.consumers);
            consumerSets.set(out, set);
          }
          if (!set.has(rel)) {
            set.add(rel);
            out.consumers.push(rel);
          }
        }
      }
    }
  }

  const workspaceEdges = Array.from(wsEdgeBuckets.values())
    .map((b) => {
      const preview = b.symbols.slice(0, 3).join(", ") + (b.symbols.length > 3 ? ` +${b.symbols.length - 3}` : "");
      const prefix = b.kind === "type_import" ? "import type" : b.kind === "import" ? "import" : "call";
      return {
        ...b,
        label: preview ? `${prefix}: ${preview}` : b.kind,
        lines: b.lines.sort((a, c) => a - c),
      };
    })
    .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));

  entrySeeds.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.defId.localeCompare(b.defId));

  const hasJsFiles = activeJsFiles.some((rel) => fileInfos.get(rel)?.language === "javascript");
  const hasTsFiles = activeJsFiles.some((rel) => fileInfos.get(rel)?.language === "typescript");
  const presentLanguages = [];
  if (hasJsFiles) presentLanguages.push("javascript");
  if (hasTsFiles) presentLanguages.push("typescript");
  if (presentLanguages.length === 0) presentLanguages.push("javascript");

  const providerNotices = [];
  const buildLangStatus = (langId, label, shortLabel) => {
    const langFiles = activeJsFiles.filter((rel) => fileInfos.get(rel)?.language === langId);
    const nonEmptyCount = langFiles.filter((rel) => (fileInfos.get(rel)?.parsed.lineCount || 0) > 0).length;
    const stStats = providerStatsByLang[langId] || { symbolsFiles: 0, defUpgrades: 0, chUpgrades: 0, callbackUpgrades: 0, aliasUpgrades: 0, implUpgrades: 0, refUpgrades: 0 };
    let statusObj = {
      state: hasVscodeCommands ? "ready" : "static-only",
      message: hasVscodeCommands
        ? `${label} static + VS Code provider analysis active.`
        : `Local bounded static ${shortLabel} analysis active.`,
      canRetry: false,
      providerSymbolsFiles: stStats.symbolsFiles,
      providerDefUpgrades: stStats.defUpgrades,
      providerChUpgrades: stStats.chUpgrades,
      providerCallbackUpgrades: stStats.callbackUpgrades,
      providerAliasUpgrades: stStats.aliasUpgrades,
      providerImplUpgrades: stStats.implUpgrades,
      providerRefUpgrades: stStats.refUpgrades,
    };
    if (hasVscodeCommands && !isTrusted) {
      statusObj = {
        state: "partial",
        message: `VS Code ${shortLabel} language provider is disabled in Restricted Mode / untrusted workspace. Showing local bounded static ${shortLabel} analysis only (no guessed calls).`,
        canRetry: true,
        isTrusted: false,
      };
      providerNotices.push({ level: "info", language: langId, ...statusObj });
    } else if (hasVscodeCommands && nonEmptyCount > 0 && stStats.symbolsFiles === 0) {
      statusObj = {
        state: "partial",
        message: `VS Code ${shortLabel} language provider returned no symbols yet (still indexing or unavailable). Showing local bounded static ${shortLabel} analysis — click Retry / Rescan once ready.`,
        canRetry: true,
        isTrusted: true,
      };
      providerNotices.push({ level: "info", language: langId, ...statusObj });
    }
    return statusObj;
  };

  const jsStatus = hasJsFiles ? buildLangStatus("javascript", "JavaScript", "JS") : null;
  const tsStatus = hasTsFiles ? buildLangStatus("typescript", "TypeScript", "TS") : null;

  const partialReasons = [];
  const capTitle = hasJsFiles && hasTsFiles ? "JS/TS" : hasTsFiles ? "TypeScript" : "JavaScript";
  if (options.truncated) partialReasons.push(`file cap (${filesOutput.length}/${options.totalDiscoveredFiles || filesOutput.length})`);
  if (oversizedFiles.length > 0) partialReasons.push(`${oversizedFiles.length} oversized ${capTitle} file(s) skipped (>${Math.round(maxReadBytes / 1024)} KiB)`);
  if (tokensCappedFiles.length > 0) partialReasons.push(`${capTitle} token cap (${maxTokens}) reached on ${tokensCappedFiles.length} file(s)`);
  if (defsTruncatedFiles.length > 0) partialReasons.push(`${capTitle} definition cap (${maxDefs}) reached on ${defsTruncatedFiles.length} file(s)`);
  if (providerDefBudgetHit) partialReasons.push(`${capTitle} definition lookup budget (${defBudget})`);
  if (providerChBudgetHit) partialReasons.push(`${capTitle} Call Hierarchy budget (${chBudget})`);
  const cyclicFiles = activeJsFiles.filter((f) => (cyclesByFile.get(f) || []).length > 0);
  if (cyclicFiles.length > 0) {
    partialReasons.push(`${capTitle} import cycle detected (${cyclicFiles.length} file${cyclicFiles.length === 1 ? "" : "s"} in cycle; cycle stopped safely)`);
  }
  if (partialReasons.length > 0) {
    providerNotices.push({
      level: "info",
      language: hasTsFiles && !hasJsFiles ? "typescript" : "javascript",
      state: "partial",
      message: `${capTitle} static analysis notice: ${partialReasons.join("; ")}.`,
      canRetry: false,
    });
  }

  const analysisMode = hasJsFiles && hasTsFiles
    ? hasVscodeCommands && providerSymbolsFiles > 0 ? "jsts-static+provider" : "jsts-static"
    : hasTsFiles
    ? hasVscodeCommands && (tsStatus?.providerSymbolsFiles || 0) > 0 ? "ts-static+provider" : "ts-static"
    : hasVscodeCommands && (jsStatus?.providerSymbolsFiles || 0) > 0 ? "js-static+provider" : "js-static";

  return {
    schemaVersion: "1.4.0",
    analysisMode,
    analysisProfile: "full",
    executedTargetCode: false,
    languages: presentLanguages,
    jsStatus,
    tsStatus,
    providerNotices,
    workspaceRoot: root,
    truncated: Boolean(options.truncated),
    maxFiles: options.maxFiles || filesOutput.length,
    totalDiscoveredFiles: options.totalDiscoveredFiles || filesOutput.length,
    caps: {
      filesTruncated: Boolean(options.truncated),
      defsTruncated: defsTruncatedFiles.length > 0,
      defsTruncatedFiles,
      jsTokensCappedFiles: tokensCappedFiles,
      oversizedFiles,
    },
    summary: {
      fileCount: filesOutput.length,
      totalDiscoveredFiles: options.totalDiscoveredFiles || filesOutput.length,
      workspaceEdgeCount: workspaceEdges.length,
      parseErrors: filesOutput.filter((f) => Boolean(f.parseError)).length,
      dynamicRefCount: filesOutput.reduce((s, f) => s + (f.metrics?.dynamicRefs || 0), 0),
      unresolvedRefCount: filesOutput.reduce((s, f) => s + (f.metrics?.unresolvedRefs || 0) + (f.metrics?.unresolvedImports || 0), 0),
      diagnosticCount: 0,
      dataFlowNodes: 0,
      dataFlowEdges: 0,
      definitionCount: definitionsOut.length,
      entrySeedCount: entrySeeds.length,
    },
    files: filesOutput,
    workspaceEdges,
    servedMounts: collectedServedMounts,
    hierarchy: {
      definitions: definitionsOut,
      entrySeeds,
      defsTruncated: defsTruncatedFiles.length > 0,
    },
    diagnostics: [],
    dataFlow: { nodes: [], edges: [], stats: { nodeCount: 0, edgeCount: 0 } },
  };
}

async function analyzeJsWorkspace(workspaceRoot, jsFiles, options = {}) {
  return analyzeJsTsWorkspace(workspaceRoot, { jsFiles, tsFiles: options.tsFiles || [] }, options);
}

async function analyzeTsWorkspace(workspaceRoot, tsFiles, options = {}) {
  return analyzeJsTsWorkspace(workspaceRoot, { jsFiles: [], tsFiles }, options);
}

module.exports = {
  analyzeJsWorkspace,
  analyzeTsWorkspace,
  analyzeJsTsWorkspace,
  detectJsImportCycles,
};
