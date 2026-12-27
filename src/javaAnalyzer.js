const fs = require("fs");
const { groupProviderCallRanges } = require("./providerCallRanges");
const path = require("path");
const { toPosixRel, uriToFsPath, isSafeWorkspaceRegularFile } = require("./languageRouter");
const {
  MAX_JAVA_READ_BYTES,
  MAX_JAVA_TOKENS,
  MAX_JAVA_DEFS,
  MAX_JAVA_STEPS_PER_DEF,
  MAX_JAVA_UNKNOWN_CALLS,
  JAVA_STDLIB_METHODS,
  discoverJavaProjects,
  canResolveAcrossJavaBoundary,
  parseJavaFile,
  isJavaStdlibType,
} = require("./javaParser");

const DEFAULT_JAVA_PROVIDER_FILES_BUDGET = 150;
const DEFAULT_JAVA_DEF_BUDGET = 120;
const DEFAULT_JAVA_CH_BUDGET = 80;
const DEFAULT_JAVA_REF_BUDGET = 40;

const makePos = (vscode, l, c) => (vscode?.Position ? new vscode.Position(l, c) : { line: l, character: c });
const makeUri = (vscode, fsPath) =>
  vscode?.Uri?.file ? vscode.Uri.file(fsPath) : { scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") };

async function safeExec(vscode, command, ...args) {
  const optArg =
    args.length > 0 && args[args.length - 1] && args[args.length - 1].__providerRuntime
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

function flattenJavaProviderSymbols(rawSyms, vscode) {
  const sk = (vscode && vscode.SymbolKind) || {};
  const fnKinds = new Set([sk.Function ?? 11, sk.Method ?? 5, sk.Constructor ?? 8]);
  const clsKinds = new Set([sk.Class ?? 4, sk.Struct ?? 22, sk.Interface ?? 10, sk.Enum ?? 9]);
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
        const parenIdx = rawName.indexOf("(");
        const baseName = (parenIdx !== -1 ? rawName.slice(0, parenIdx) : rawName).trim();
        if (baseName && (fnKinds.has(sym.kind) || clsKinds.has(sym.kind))) {
          out.push({
            rawName,
            name: baseName,
            kind: clsKinds.has(sym.kind) ? "type" : "callable",
            line,
            endLine,
            selectionLine: selLine,
            selectionColumn: selCol,
            containerName: parentName || sym.containerName || null,
          });
        }
        if (Array.isArray(sym.children) && sym.children.length > 0) {
          walk(sym.children, clsKinds.has(sym.kind) ? baseName : parentName);
        }
      }
    }
  }
  walk(rawSyms, null);
  return out;
}

function collectCallsFromSteps(stepList, out = []) {
  for (const s of stepList || []) {
    if (!s) continue;
    if (s.kind === "branch") {
      for (const arm of s.branches || []) collectCallsFromSteps(arm.steps, out);
    } else if (s.kind === "loop" || s.kind === "callback") {
      collectCallsFromSteps(s.steps, out);
    } else if (s.kind === "call") {
      out.push(s);
    }
  }
  return out;
}

/**
 * Analyze Java workspace files using bounded structural analysis + real VS Code Java providers
 * (DocumentSymbol, Definition, Implementation, Reference, CallHierarchy) without ever
 * executing user code or running Maven/Gradle builds.
 */
async function analyzeJavaWorkspace(workspaceRoot, javaFiles, options = {}) {
  const root = path.resolve(workspaceRoot);
  const vscode = options.vscode || null;
  const shouldCancel = typeof options.shouldCancel === "function" ? options.shouldCancel : () => false;
  const runtime = options.providerRuntime || null;
  const maxReadBytes = Number.isInteger(options.maxReadBytes) && options.maxReadBytes > 0 ? options.maxReadBytes : MAX_JAVA_READ_BYTES;
  const maxTokens = Number.isInteger(options.maxTokens) && options.maxTokens > 0 ? options.maxTokens : MAX_JAVA_TOKENS;
  const maxDefs = Number.isInteger(options.maxDefs) && options.maxDefs > 0 ? options.maxDefs : MAX_JAVA_DEFS;
  const providerFileBudget = Number.isInteger(options.javaProviderFileBudget) ? options.javaProviderFileBudget : DEFAULT_JAVA_PROVIDER_FILES_BUDGET;
  const defBudget = Number.isInteger(options.javaDefBudget) ? options.javaDefBudget : DEFAULT_JAVA_DEF_BUDGET;
  const chBudget = Number.isInteger(options.javaChBudget) ? options.javaChBudget : DEFAULT_JAVA_CH_BUDGET;
  const refBudget = Number.isInteger(options.javaRefBudget) ? options.javaRefBudget : DEFAULT_JAVA_REF_BUDGET;

  const isTrusted = vscode?.workspace && typeof vscode.workspace.isTrusted === "boolean" ? vscode.workspace.isTrusted : true;
  const hasVscodeCommands = Boolean(vscode?.commands?.executeCommand);
  const oracleExt = vscode?.extensions?.getExtension ? vscode.extensions.getExtension("oracle.oracle-java") : null;
  const redhatExt = vscode?.extensions?.getExtension ? vscode.extensions.getExtension("redhat.java") : null;
  const javaExt = oracleExt || redhatExt;
  if (javaExt && isTrusted && !javaExt.isActive && typeof javaExt.activate === "function") {
    try { await javaExt.activate(); } catch (_) {}
  }
  const providerWaitMs = Number.isInteger(options.providerWaitMs)
    ? options.providerWaitMs
    : javaExt && isTrusted
    ? 4000
    : 0;

  const activeJavaFiles = (javaFiles || []).slice().sort();
  const { fileBoundaries } = discoverJavaProjects(root, activeJavaFiles);

  const fileInfos = new Map();
  const oversizedFiles = [];
  const tokensCappedFiles = [];
  const defsTruncatedFiles = [];
  const incCache = options.incrementalCache || null;
  const javaParseOptKey = `t=${maxTokens}:d=${maxDefs}`;

  for (const rel of activeJavaFiles) {
    if (shouldCancel()) throw new Error("Scan cancelled");
    if (!isSafeWorkspaceRegularFile(root, rel)) continue;
    const abs = path.join(root, rel);
    let parsed = null;
    let textLines = [];
    let oversized = false;

    if (incCache) {
      const entry = incCache.getParsedFile("java", abs, javaParseOptKey, {
        vscode,
        maxReadBytes,
        parseFn: (srcText) => parseJavaFile(rel, srcText, { maxTokens, maxDefs }),
      });
      if (!entry) continue;
      parsed = entry.parsed;
      textLines = entry.lines;
      oversized = entry.oversized;
      if (oversized) oversizedFiles.push(rel);
    } else {
      let rawText = "";
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.size <= maxReadBytes) {
          rawText = fs.readFileSync(abs, "utf8");
        } else {
          oversized = true;
          oversizedFiles.push(rel);
        }
      } catch (_) {
        continue;
      }
      parsed = parseJavaFile(rel, rawText, { maxTokens, maxDefs });
      textLines = rawText ? rawText.split(/\r?\n/) : [];
    }
    if (parsed.tokensCapped) tokensCappedFiles.push(rel);
    if (parsed.defsTruncated) defsTruncatedFiles.push(rel);

    const boundary = fileBoundaries.get(rel) || {
      projectRoot: "",
      projectKind: "plain",
      sourceRoot: "",
      sourceScope: "main",
      allowedProjectRoots: new Set([""]),
    };

    fileInfos.set(rel, {
      id: rel,
      path: rel,
      name: path.posix.basename(rel),
      uri: makeUri(vscode, abs),
      lines: textLines,
      oversized,
      boundary,
      parsed,
      resolvedImports: [],
    });
  }

  // Index types across workspace honoring package & project boundaries
  const typesByFullQual = new Map();
  const typesByPkgAndShort = new Map();
  const typesByShort = new Map();
  const typeDefsById = new Map();
  const membersByTypeId = new Map();
  const filesByPackage = new Map();

  for (const [rel, info] of fileInfos.entries()) {
    const pkg = info.parsed.packageName || "";
    if (!filesByPackage.has(pkg)) filesByPackage.set(pkg, []);
    filesByPackage.get(pkg).push(rel);

    for (const def of info.parsed.defs) {
      if (def.kind === "class" || def.kind === "interface" || def.kind === "enum") {
        typeDefsById.set(def.id, def);
        membersByTypeId.set(def.id, []);
        if (!typesByFullQual.has(def.fullQual)) typesByFullQual.set(def.fullQual, []);
        typesByFullQual.get(def.fullQual).push(def);

        const pkgKey = `${pkg}::${def.name}`;
        if (!typesByPkgAndShort.has(pkgKey)) typesByPkgAndShort.set(pkgKey, []);
        typesByPkgAndShort.get(pkgKey).push(def);

        if (!typesByShort.has(def.name)) typesByShort.set(def.name, []);
        typesByShort.get(def.name).push(def);
      } else if (def.parentId && membersByTypeId.has(def.parentId)) {
        membersByTypeId.get(def.parentId).push(def);
      }
    }
  }

  const filterAllowedTypes = (fromRel, candidates) => {
    const fromB = fileInfos.get(fromRel)?.boundary;
    return (candidates || []).filter((c) => {
      const toB = fileInfos.get(c.file)?.boundary;
      return canResolveAcrossJavaBoundary(fromB, toB);
    });
  };

  // Resolve imports per file
  for (const [rel, info] of fileInfos.entries()) {
    for (let idx = 0; idx < info.parsed.imports.length; idx += 1) {
      const imp = info.parsed.imports[idx];
      const impId = `inp:${rel}:${idx}:${imp.line}`;
      let status = "unresolved";
      let targetFile = null;
      let targetTypeDef = null;
      let targetMemberName = null;
      let detail = "";

      if (imp.isExternalStd) {
        status = "external";
        detail = `Java standard library import (${imp.rawPath})`;
      } else if (imp.isWildcard) {
        const pkg = imp.parts.join(".");
        if (imp.isStatic) {
          const cands = filterAllowedTypes(rel, typesByFullQual.get(pkg));
          if (cands.length === 1) {
            status = "resolved";
            targetFile = cands[0].file;
            targetTypeDef = cands[0];
            detail = `Static wildcard import from ${targetFile}`;
          }
        } else {
          const pkgFiles = (filesByPackage.get(pkg) || []).filter((f) =>
            canResolveAcrossJavaBoundary(info.boundary, fileInfos.get(f)?.boundary)
          );
          if (pkgFiles.length === 1) {
            status = "resolved";
            targetFile = pkgFiles[0];
            detail = `Package import ${pkg}.* -> ${targetFile}`;
          } else if (pkgFiles.length > 1) {
            status = "resolved";
            targetFile = null; // Package wildcard spans multiple files; resolved per symbol usage
            detail = `Package import ${pkg}.* (${pkgFiles.length} workspace files)`;
          }
        }
      } else if (imp.isStatic && imp.parts.length >= 2) {
        const clsQual = imp.parts.slice(0, -1).join(".");
        targetMemberName = imp.parts[imp.parts.length - 1];
        const cands = filterAllowedTypes(rel, typesByFullQual.get(clsQual));
        if (cands.length === 1) {
          status = "resolved";
          targetFile = cands[0].file;
          targetTypeDef = cands[0];
          detail = `Static import ${targetMemberName} from ${targetFile}`;
        }
      } else {
        const cands = filterAllowedTypes(rel, typesByFullQual.get(imp.rawPath));
        if (cands.length === 1) {
          status = "resolved";
          targetFile = cands[0].file;
          targetTypeDef = cands[0];
          detail = `Imports ${cands[0].qualname} from ${targetFile}`;
        } else if (cands.length > 1) {
          status = "unresolved";
          detail = `Ambiguous import ${imp.rawPath} (${cands.length} matches across modules)`;
        }
      }

      if (status === "unresolved" && !detail) {
        detail = `Unresolved or external dependency (${imp.rawPath})`;
      }

      info.resolvedImports.push({
        id: impId,
        kind: "input_import",
        name: imp.parts[imp.parts.length - 1] || imp.rawPath,
        module: imp.rawPath,
        symbol: imp.isWildcard ? "*" : imp.parts[imp.parts.length - 1] || null,
        label: imp.isStatic ? `import static ${imp.rawPath}` : `import ${imp.rawPath}`,
        isStatic: imp.isStatic,
        isWildcard: imp.isWildcard,
        targetFile,
        targetTypeDef,
        targetMemberName,
        status,
        broken: false,
        line: imp.line,
        detail,
      });
    }
  }

  // Resolve a type name within a file's scope + project boundary
  const resolveTypeInFile = (typeName, fromRel) => {
    const clean = String(typeName || "").replace(/<.*>$/, "").replace(/\[\]$/, "").trim();
    if (!clean) return null;
    if (isJavaStdlibType(clean)) return { external: true, typeDef: null };

    const info = fileInfos.get(fromRel);
    if (!info) return null;

    // 1. Qualified type reference (com.pkg.Type or Outer.Inner)
    if (clean.includes(".")) {
      const fullCands = filterAllowedTypes(fromRel, typesByFullQual.get(clean));
      if (fullCands.length === 1) return { external: false, typeDef: fullCands[0] };
      if (fullCands.length > 1) return { external: false, ambiguous: true, typeDef: null };
      const localNested = info.parsed.defs.filter(
        (d) => (d.kind === "class" || d.kind === "interface" || d.kind === "enum") && d.qualname === clean
      );
      if (localNested.length === 1) return { external: false, typeDef: localNested[0] };
      return null;
    }

    // 2. Same-file type
    const sameFile = info.parsed.defs.filter(
      (d) => (d.kind === "class" || d.kind === "interface" || d.kind === "enum") && d.name === clean
    );
    if (sameFile.length === 1) return { external: false, typeDef: sameFile[0] };

    // 3. Explicit single-type import in this file
    const explicitImp = info.resolvedImports.filter(
      (i) => !i.isWildcard && !i.isStatic && i.name === clean
    );
    if (explicitImp.length === 1) {
      if (explicitImp[0].status === "external") return { external: true, typeDef: null };
      if (explicitImp[0].targetTypeDef) return { external: false, typeDef: explicitImp[0].targetTypeDef };
    }

    // 4. Same-package type (implicit Java package visibility, bounded by project)
    const pkgKey = `${info.parsed.packageName || ""}::${clean}`;
    const samePkgCands = filterAllowedTypes(fromRel, typesByPkgAndShort.get(pkgKey));
    if (samePkgCands.length === 1) return { external: false, typeDef: samePkgCands[0] };
    if (samePkgCands.length > 1) return { external: false, ambiguous: true, typeDef: null };

    // 5. Wildcard imports in this file
    const wildcardCands = [];
    let wildcardExternal = false;
    for (const imp of info.resolvedImports) {
      if (!imp.isWildcard || imp.isStatic) continue;
      if (imp.status === "external") {
        wildcardExternal = true;
        continue;
      }
      const pkg = imp.module.replace(/\.\*$/, "");
      const hits = filterAllowedTypes(fromRel, typesByPkgAndShort.get(`${pkg}::${clean}`));
      wildcardCands.push(...hits);
    }
    if (wildcardCands.length === 1) return { external: false, typeDef: wildcardCands[0] };
    if (wildcardCands.length > 1) return { external: false, ambiguous: true, typeDef: null };
    if (wildcardExternal) return { external: true, typeDef: null };

    return null;
  };

  // Resolve extends / implements links on all types
  const superClassByTypeId = new Map();
  const inheritanceLinksByFile = new Map();
  for (const [rel, info] of fileInfos.entries()) {
    const links = [];
    for (const def of info.parsed.defs) {
      if (def.kind !== "class" && def.kind !== "interface" && def.kind !== "enum") continue;
      for (const baseName of def.bases || []) {
        const res = resolveTypeInFile(baseName, rel);
        if (res && res.typeDef) {
          if (def.extendsTypes.includes(baseName) && !superClassByTypeId.has(def.id)) {
            superClassByTypeId.set(def.id, res.typeDef);
          }
          links.push({
            subDef: def,
            baseDef: res.typeDef,
            relation: def.implementsTypes.includes(baseName) ? "implements" : "extends",
          });
        }
      }
    }
    inheritanceLinksByFile.set(rel, links);
  }

  // Strict member resolution inside a resolved workspace type (no speculative interface dispatch!)
  const resolveMemberOnType = (typeDef, methodName, arity, isConstructor, allowSuperWalk = true, argTypes = null) => {
    if (!typeDef) return { status: "unresolved" };
    // Never speculatively dispatch an interface or abstract method without concrete provider proof
    if (!isConstructor && typeDef.kind === "interface") {
      return { status: "interface_decl", typeDef };
    }

    const visited = new Set();
    let cur = typeDef;
    let depth = 0;
    while (cur && !visited.has(cur.id) && depth < 6) {
      visited.add(cur.id);
      depth += 1;
      const members = membersByTypeId.get(cur.id) || [];
      const matching = members.filter((m) =>
        isConstructor ? m.isConstructor : !m.isConstructor && m.name === methodName
      );
      if (matching.length === 1) {
        if (arity !== null && matching[0].arity !== arity) {
          // Arity mismatch on single candidate; keep conservative if super might match, else let provider verify
          return { status: "unresolved" };
        }
        if (matching[0].isAbstract) return { status: "interface_decl", typeDef: cur, member: matching[0] };
        return { status: "resolved", def: matching[0] };
      }
      if (matching.length > 1) {
        const byArity = arity !== null ? matching.filter((m) => m.arity === arity) : [];
        if (byArity.length === 1) {
          if (byArity[0].isAbstract) return { status: "interface_decl", typeDef: cur, member: byArity[0] };
          return { status: "resolved", def: byArity[0] };
        }
        if (byArity.length > 1 && Array.isArray(argTypes) && argTypes.length === arity && argTypes.every(Boolean)) {
          const exactTypes = byArity.filter((m) =>
            m.paramTypes.length === argTypes.length &&
            m.paramTypes.every((pt, idx) => pt === argTypes[idx])
          );
          if (exactTypes.length === 1) {
            if (exactTypes[0].isAbstract) return { status: "interface_decl", typeDef: cur, member: exactTypes[0] };
            return { status: "resolved", def: exactTypes[0] };
          }
        }
        return {
          status: "ambiguous",
          detail: `Overloaded method ${cur.name}.${methodName} (${matching.length} overloads) — awaiting provider disambiguation`,
        };
      }
      if (!allowSuperWalk || isConstructor) break;
      cur = superClassByTypeId.get(cur.id) || null;
    }

    // Default implicit zero-arg constructor (or canonical constructor for Java record)
    if (isConstructor) {
      const hasAnyExplicitCtor = (membersByTypeId.get(typeDef.id) || []).some((m) => m.isConstructor);
      if (!hasAnyExplicitCtor && typeDef.kind === "class") {
        if (typeDef.isRecord && Array.isArray(typeDef.recordParams)) {
          if (arity === null || arity === typeDef.recordParams.length) {
            return { status: "resolved_type_ctor", def: typeDef };
          }
        } else if (arity === 0 || arity === null) {
          return { status: "resolved_type_ctor", def: typeDef };
        }
      }
    }
    return { status: "unresolved" };
  };

  const resolveStaticCall = (rawCall, fromRel, ownerDef) => {
    const ownerType = ownerDef?.parentId ? typeDefsById.get(ownerDef.parentId) : null;

    // `new ClassName(...)`
    if (rawCall.kind === "new") {
      const tRes = resolveTypeInFile(rawCall.receiverType, fromRel);
      if (tRes?.external) {
        return { status: "external", target: `${rawCall.receiverType}()`, isClass: true, detail: `Java stdlib constructor ${rawCall.receiverType}` };
      }
      if (tRes?.ambiguous) {
        return { status: "unresolved", ambiguous: true, target: `${rawCall.receiverType}()`, isClass: true, detail: `Ambiguous constructor type ${rawCall.receiverType}` };
      }
      if (tRes?.typeDef) {
        const memRes = resolveMemberOnType(tRes.typeDef, tRes.typeDef.name, rawCall.arity, true, false, rawCall.argTypes);
        if (memRes.status === "resolved") {
          return {
            status: "resolved",
            targetDefId: memRes.def.id,
            targetFile: memRes.def.file,
            targetLine: memRes.def.line,
            targetColumn: memRes.def.selectionColumn || 1,
            targetName: memRes.def.qualname,
            isClass: true,
            detail: `Constructor ${memRes.def.qualname} (${memRes.def.file}:L${memRes.def.line})`,
          };
        }
        if (memRes.status === "resolved_type_ctor") {
          return {
            status: "resolved",
            targetDefId: memRes.def.id,
            targetFile: memRes.def.file,
            targetLine: memRes.def.line,
            targetColumn: memRes.def.selectionColumn || 1,
            targetName: memRes.def.qualname,
            isClass: true,
            detail: `Default constructor of ${memRes.def.qualname} (${memRes.def.file}:L${memRes.def.line})`,
          };
        }
        return { status: "unresolved", ambiguous: memRes.status === "ambiguous", target: `new ${rawCall.receiverType}()`, isClass: true, detail: memRes.detail || `Constructor ${rawCall.receiverType} not uniquely matched` };
      }
      return { status: "unresolved", target: `new ${rawCall.receiverType}()`, isClass: true, detail: `External or unresolved type ${rawCall.receiverType}` };
    }

    // `this(...)` or `super(...)`
    if (rawCall.isThis || rawCall.isSuper) {
      if (rawCall.kind === "this_ctor" && ownerType) {
        const memRes = resolveMemberOnType(ownerType, ownerType.name, rawCall.arity, true, false, rawCall.argTypes);
        if (memRes.status === "resolved") {
          return {
            status: "resolved",
            targetDefId: memRes.def.id,
            targetFile: memRes.def.file,
            targetLine: memRes.def.line,
            targetColumn: memRes.def.selectionColumn || 1,
            targetName: memRes.def.qualname,
            isClass: true,
            detail: `this() -> ${memRes.def.qualname}`,
          };
        }
      }
      if (rawCall.kind === "super_ctor" && ownerType) {
        const superType = superClassByTypeId.get(ownerType.id);
        if (superType) {
          const memRes = resolveMemberOnType(superType, superType.name, rawCall.arity, true, false, rawCall.argTypes);
          if (memRes.status === "resolved" || memRes.status === "resolved_type_ctor") {
            return {
              status: "resolved",
              targetDefId: memRes.def.id,
              targetFile: memRes.def.file,
              targetLine: memRes.def.line,
              targetColumn: memRes.def.selectionColumn || 1,
              targetName: memRes.def.qualname,
              isClass: true,
              detail: `super() -> ${memRes.def.qualname}`,
            };
          }
        }
      }
    }

    // Chained call e.g. `.stream().filter(...).map(...).toList()`
    if (rawCall.receiver === "<chain>") {
      if (JAVA_STDLIB_METHODS.has(rawCall.methodName)) {
        return { status: "external", target: rawCall.methodName, detail: `Java stream/collection chain method ${rawCall.methodName}()` };
      }
      return { status: "unresolved", target: rawCall.expression, detail: `Chained method call ${rawCall.methodName}() — awaiting provider verification` };
    }

    // Qualified receiver: `System.out.println(...)`, `repo.save(...)`, `Helper.run(...)`, `this.foo(...)`, `super.foo(...)`
    if (rawCall.receiver) {
      if (rawCall.receiver === "System.out" || rawCall.receiver === "System.err" || rawCall.receiverType === "PrintStream") {
        return { status: "external", target: `${rawCall.receiver}.${rawCall.methodName}`, detail: "Java standard I/O" };
      }
      let targetTypeDef = null;
      if (rawCall.receiver === "this") {
        targetTypeDef = ownerType;
      } else if (rawCall.receiver === "super" && ownerType) {
        targetTypeDef = superClassByTypeId.get(ownerType.id) || null;
      } else if (rawCall.receiverType) {
        const tRes = resolveTypeInFile(rawCall.receiverType, fromRel);
        if (tRes?.external) {
          return { status: "external", target: `${rawCall.receiverType}.${rawCall.methodName}`, detail: `Java stdlib method ${rawCall.receiverType}.${rawCall.methodName}` };
        }
        if (tRes?.ambiguous) {
          return { status: "unresolved", ambiguous: true, target: rawCall.expression, detail: `Ambiguous receiver type ${rawCall.receiverType}` };
        }
        targetTypeDef = tRes?.typeDef || null;
      }

      if (targetTypeDef) {
        const memRes = resolveMemberOnType(targetTypeDef, rawCall.methodName, rawCall.arity, rawCall.isConstructor, true, rawCall.argTypes);
        if (memRes.status === "resolved") {
          return {
            status: "resolved",
            targetDefId: memRes.def.id,
            targetFile: memRes.def.file,
            targetLine: memRes.def.line,
            targetColumn: memRes.def.selectionColumn || 1,
            targetName: memRes.def.qualname,
            isClass: Boolean(rawCall.isConstructor),
            detail: `Calls ${memRes.def.qualname} (${memRes.def.file}:L${memRes.def.line})`,
          };
        }
        if (memRes.status === "resolved_type_ctor") {
          return {
            status: "resolved",
            targetDefId: memRes.def.id,
            targetFile: memRes.def.file,
            targetLine: memRes.def.line,
            targetColumn: memRes.def.selectionColumn || 1,
            targetName: memRes.def.qualname,
            isClass: true,
            detail: `Method reference to default constructor ${memRes.def.qualname}`,
          };
        }
        if (memRes.status === "interface_decl") {
          return {
            status: "unresolved",
            isPolymorphic: true,
            target: `${targetTypeDef.name}.${rawCall.methodName}`,
            detail: `Interface/abstract dispatch on ${targetTypeDef.name}.${rawCall.methodName} (requires unique ImplementationProvider match)`,
          };
        }
        if (memRes.status === "ambiguous") {
          return { status: "unresolved", ambiguous: true, target: `${targetTypeDef.name}.${rawCall.methodName}`, detail: memRes.detail };
        }
      }

      if (JAVA_STDLIB_METHODS.has(rawCall.methodName) && !rawCall.receiverType) {
        return { status: "external", target: rawCall.expression, detail: `Java stdlib method ${rawCall.methodName}()` };
      }
      return { status: "unresolved", target: rawCall.expression, detail: `Receiver type unknown or external for ${rawCall.expression}` };
    }

    // Unqualified call: `helper(...)` inside same class, inherited class, or static import
    if (ownerType) {
      const memRes = resolveMemberOnType(ownerType, rawCall.methodName, rawCall.arity, false, true, rawCall.argTypes);
      if (memRes.status === "resolved") {
        return {
          status: "resolved",
          targetDefId: memRes.def.id,
          targetFile: memRes.def.file,
          targetLine: memRes.def.line,
          targetColumn: memRes.def.selectionColumn || 1,
          targetName: memRes.def.qualname,
          detail: `Calls ${memRes.def.qualname} (${memRes.def.file}:L${memRes.def.line})`,
        };
      }
      if (memRes.status === "ambiguous") {
        return { status: "unresolved", ambiguous: true, target: rawCall.methodName, detail: memRes.detail };
      }
    }

    const fromInfo = fileInfos.get(fromRel);
    if (fromInfo) {
      for (const imp of fromInfo.resolvedImports) {
        if (!imp.isStatic) continue;
        if (imp.status === "external" && (!imp.targetMemberName || imp.targetMemberName === rawCall.methodName)) {
          return { status: "external", target: rawCall.methodName, detail: `Static stdlib import ${imp.module}` };
        }
        if (imp.targetTypeDef && (!imp.targetMemberName || imp.targetMemberName === rawCall.methodName)) {
          const memRes = resolveMemberOnType(imp.targetTypeDef, rawCall.methodName, rawCall.arity, false, false, rawCall.argTypes);
          if (memRes.status === "resolved") {
            return {
              status: "resolved",
              targetDefId: memRes.def.id,
              targetFile: memRes.def.file,
              targetLine: memRes.def.line,
              targetColumn: memRes.def.selectionColumn || 1,
              targetName: memRes.def.qualname,
              detail: `Static import call -> ${memRes.def.qualname}`,
            };
          }
        }
      }
    }

    return { status: "unresolved", target: rawCall.methodName, detail: `Unresolved Java call ${rawCall.methodName}()` };
  };

  // Build initial hierSteps and callableSteps per method/constructor
  const resolvedStepsByDefId = new Map();
  for (const [rel, info] of fileInfos.entries()) {
    for (const def of info.parsed.defs) {
      if (def.kind === "class" || def.kind === "interface" || def.kind === "enum") continue;

      const convertTree = (srcSteps, hierOut, callableOut) => {
        for (const s of srcSteps || []) {
          if (s.kind === "branch") {
            const hBranches = [];
            const cBranches = [];
            for (const arm of s.branches || []) {
              const hb = [];
              const cb = [];
              convertTree(arm.steps, hb, cb);
              hBranches.push({ label: arm.label, steps: hb });
              cBranches.push({ label: arm.label, steps: cb });
            }
            hierOut.push({
              kind: "branch",
              branchKind: s.branchKind || "if",
              line: s.line,
              label: s.label,
              branches: hBranches,
            });
            callableOut.push({
              kind: "branch",
              branchKind: s.branchKind || "if",
              line: s.line,
              condition: s.condition || s.label,
              hasElse: Boolean(s.hasElse),
              branches: cBranches,
            });
          } else if (s.kind === "loop") {
            const hl = [];
            const cl = [];
            convertTree(s.steps, hl, cl);
            for (const hs of hl) hierOut.push(hs);
            callableOut.push({ kind: "loop", line: s.line, iterExpr: s.iterExpr || "loop", steps: cl });
          } else if (s.kind === "callback") {
            const hcb = [];
            const ccb = [];
            convertTree(s.steps, hcb, ccb);
            hierOut.push({ kind: "callback", line: s.line, endLine: s.endLine, label: s.label, isDeferred: true, steps: hcb });
            callableOut.push({ kind: "callback", line: s.line, endLine: s.endLine, label: s.label, isDeferred: true, steps: ccb });
          } else if (s.kind === "call" && s.call) {
            const resolved = resolveStaticCall(s.call, rel, def);
            const hStep = {
              kind: "call",
              line: s.line,
              column: s.column || 1,
              label: resolved.targetName || resolved.target || s.call.expression,
              expression: s.call.expression,
              status: resolved.status,
              ambiguous: Boolean(resolved.ambiguous),
              isPolymorphic: Boolean(resolved.isPolymorphic),
              isDeferred: Boolean(s.call.isDeferred),
              isClass: Boolean(resolved.isClass || s.call.isConstructor),
              targetDefId: resolved.targetDefId || null,
              targetFile: resolved.targetFile || null,
              targetLine: resolved.targetLine || null,
              targetColumn: resolved.targetColumn || null,
              targetName: resolved.targetName || null,
              detail: resolved.detail,
              _rawCall: s.call,
            };
            hierOut.push(hStep);
            callableOut.push({
              kind: "call",
              line: s.line,
              endLine: s.line,
              expr: s.call.expression,
              _hStepRef: hStep,
              call: {
                target: hStep.label,
                status: hStep.status,
                targetCallableId: hStep.targetDefId,
                targetFile: hStep.targetFile,
                targetLine: hStep.targetLine,
                targetColumn: hStep.targetColumn,
                isClass: hStep.isClass,
                isDeferred: hStep.isDeferred,
              },
            });
          } else if (s.kind === "return") {
            callableOut.push({ kind: "return", line: s.line, expr: s.expr });
          }
        }
      };

      const hierSteps = [];
      const callableSteps = [];
      convertTree(def.steps, hierSteps, callableSteps);
      resolvedStepsByDefId.set(def.id, { hierSteps, callableSteps });
    }
  }

  // Real VS Code Java Provider enrichment (DocumentSymbols, Definition, Implementation, CallHierarchy, Reference)
  const activeFileRel = typeof options.activeFileRel === "string" ? options.activeFileRel.replace(/\\/g, "/") : null;
  const orderedFiles = runtime
    ? runtime.orderFilesByActive(activeJavaFiles, activeFileRel)
    : activeFileRel && activeJavaFiles.includes(activeFileRel)
    ? [activeFileRel, ...activeJavaFiles.filter((f) => f !== activeFileRel)]
    : activeJavaFiles;

  let providerSymbolsFiles = 0;
  let providerDefUpgrades = 0;
  let providerImplUpgrades = 0;
  let providerChUpgrades = 0;
  let providerRefUpgrades = 0;
  let providerDefBudgetHit = false;
  let providerChBudgetHit = false;

  const findUniqueDefAtLocation = (tRel, tLine, allowTypeFallback = false) => {
    const tInfo = fileInfos.get(tRel);
    if (!tInfo) return { status: "none" };
    const exactCallable = tInfo.parsed.defs.filter(
      (d) => d.kind !== "class" && d.kind !== "interface" && d.kind !== "enum" && (d.line === tLine || d.selectionLine === tLine)
    );
    if (exactCallable.length === 1) return { status: "unique", def: exactCallable[0] };
    if (exactCallable.length > 1) return { status: "ambiguous" };

    const exactType = tInfo.parsed.defs.filter(
      (d) => (d.kind === "class" || d.kind === "interface" || d.kind === "enum") && (d.line === tLine || d.selectionLine === tLine)
    );
    if (exactType.length === 1 && allowTypeFallback) return { status: "unique", def: exactType[0] };

    const containingCallable = tInfo.parsed.defs
      .filter((d) => d.kind !== "class" && d.kind !== "interface" && d.kind !== "enum" && d.line <= tLine && tLine <= d.endLine)
      .sort((a, b) => (a.endLine - a.line) - (b.endLine - b.line));
    if (containingCallable.length >= 1) {
      const tightestSpan = containingCallable[0].endLine - containingCallable[0].line;
      const tied = containingCallable.filter((d) => d.endLine - d.line === tightestSpan);
      if (tied.length === 1) return { status: "unique", def: tied[0] };
      return { status: "ambiguous" };
    }
    if (allowTypeFallback && exactType.length === 1) return { status: "unique", def: exactType[0] };
    return { status: "none" };
  };

  // Build helper maps for subclass/override awareness across workspace types
  const memberById = new Map();
  for (const members of membersByTypeId.values()) {
    for (const m of members) memberById.set(m.id, m);
  }
  const isAncestorType = (ancestorTypeId, subTypeId) => {
    if (!ancestorTypeId || !subTypeId || ancestorTypeId === subTypeId) return false;
    let cur = superClassByTypeId.get(subTypeId) || null;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      if (cur.id === ancestorTypeId) return true;
      seen.add(cur.id);
      cur = superClassByTypeId.get(cur.id) || null;
    }
    return false;
  };
  const overriddenMethodIds = new Set();
  for (const [typeId, members] of membersByTypeId.entries()) {
    for (const m of members) {
      if (m.isConstructor || m.isStatic || m.modifiers?.includes("private")) continue;
      let curSuper = superClassByTypeId.get(typeId) || null;
      const seen = new Set();
      while (curSuper && !seen.has(curSuper.id)) {
        seen.add(curSuper.id);
        for (const sm of membersByTypeId.get(curSuper.id) || []) {
          if (
            !sm.isConstructor &&
            !sm.isStatic &&
            !sm.modifiers?.includes("private") &&
            !sm.modifiers?.includes("final") &&
            sm.name === m.name &&
            sm.arity === m.arity
          ) {
            overriddenMethodIds.add(sm.id);
          }
        }
        curSuper = superClassByTypeId.get(curSuper.id) || null;
      }
    }
  }

  if (hasVscodeCommands && isTrusted && activeJavaFiles.length > 0) {
    // 1. DocumentSymbolProvider
    let checkedWait = false;
    for (const rel of orderedFiles.slice(0, providerFileBudget)) {
      if (shouldCancel()) throw new Error("Scan cancelled");
      const info = fileInfos.get(rel);
      let symRes = await safeExec(vscode, "vscode.executeDocumentSymbolProvider", info.uri, { __providerRuntime: runtime });
      if (!checkedWait && symRes.ok && (!Array.isArray(symRes.result) || symRes.result.length === 0) && providerWaitMs > 0 && info.parsed.defs.length > 0) {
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
        const flat = flattenJavaProviderSymbols(symRes.result, vscode);
        for (const ps of flat) {
          const hit = info.parsed.defs.find(
            (d) => (d.name === ps.name || d.qualname.endsWith(`.${ps.name}`)) && Math.abs(d.line - ps.line) <= 1
          );
          if (hit) {
            hit.selectionColumn = ps.selectionColumn;
            hit.providerVerified = true;
          }
        }
      }
    }

    // 2. DefinitionProvider + ImplementationProvider for unresolved / polymorphic / overloaded / overridden calls
    const enrichCandidates = [];
    const collectEnrich = (list, ownerDef, rel) => {
      for (const s of list || []) {
        if (s.kind === "branch") {
          for (const arm of s.branches || []) collectEnrich(arm.steps, ownerDef, rel);
        } else if (s.kind === "callback") {
          collectEnrich(s.steps, ownerDef, rel);
        } else if (s.kind === "call" && s.status === "unresolved") {
          const pri = (activeFileRel && rel === activeFileRel ? 0 : 10) + (s.isPolymorphic ? 0 : s.ambiguous ? 1 : 2);
          enrichCandidates.push({ step: s, ownerDef, rel, pri, checkOverrideOnly: false });
        } else if (
          s.kind === "call" &&
          s.status === "resolved" &&
          s.targetDefId &&
          overriddenMethodIds.has(s.targetDefId) &&
          !s._rawCall?.isSuper
        ) {
          const pri = (activeFileRel && rel === activeFileRel ? 0 : 10) + 3;
          enrichCandidates.push({ step: s, ownerDef, rel, pri, checkOverrideOnly: true });
        }
      }
    };
    for (const rel of orderedFiles) {
      for (const def of fileInfos.get(rel).parsed.defs) {
        const conv = resolvedStepsByDefId.get(def.id);
        if (conv) collectEnrich(conv.hierSteps, def, rel);
      }
    }
    enrichCandidates.sort((a, b) => a.pri - b.pri);

    const resolveLocs = (locs) => {
      const concreteTargets = [];
      const exactTargets = [];
      const seenConcrete = new Set();
      let abstractTarget = null;
      let sawExternal = false;
      let sawInterfaceOrAbstract = false;
      let ambiguous = false;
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
        const found = findUniqueDefAtLocation(tRel, tLine, true);
        if (found.status === "ambiguous") {
          ambiguous = true;
          break;
        }
        if (found.status === "unique") {
          const d = found.def;
          if (tLine === d.line && !d.isAbstract && !d.isDeclaration &&
              ["function", "method", "constructor"].includes(d.kind)) exactTargets.push(d.id);
          const lbl = `${d.qualname} (${tRel}:L${d.line})`;
          if (!candidateNames.includes(lbl)) candidateNames.push(lbl);
          if (d.isAbstract || d.isDeclaration) {
            sawInterfaceOrAbstract = true;
            if (!abstractTarget) abstractTarget = d;
          } else if (!seenConcrete.has(d.id)) {
            seenConcrete.add(d.id);
            concreteTargets.push(d);
          }
        }
      }
      if (concreteTargets.length > 1) ambiguous = true;
      const target = ambiguous
        ? null
        : concreteTargets.length === 1
        ? concreteTargets[0]
        : abstractTarget;
      return { target, ambiguous, sawExternal, sawInterfaceOrAbstract, candidateNames,
        exactTargets: [...new Set(exactTargets)], concreteCount: concreteTargets.length };
    };

    const syncCallableCalls = (conv) => {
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
      walkSync(conv?.callableSteps);
    };

    let defQueries = 0;
    for (const cand of enrichCandidates) {
      if (shouldCancel()) throw new Error("Scan cancelled");
      if (defQueries >= defBudget) {
        providerDefBudgetHit = true;
        break;
      }
      const { step: st, rel, checkOverrideOnly } = cand;
      const info = fileInfos.get(rel);
      const posLine0 = Math.max(0, st.line - 1);
      const posCol0 = Math.max(0, (st.column || 1) - 1);

      if (checkOverrideOnly) {
        defQueries += 1;
        const implRes = await safeExec(vscode, "vscode.executeImplementationProvider", info.uri, makePos(vscode, posLine0, posCol0), { __providerRuntime: runtime });
        if (!implRes.ok || !implRes.result) continue;
        const implLocs = Array.isArray(implRes.result) ? implRes.result : [implRes.result];
        const implResolved = resolveLocs(implLocs);
        if (implResolved.ambiguous) {
          st.ambiguous = true;
          st.status = "unresolved";
          st.targetDefId = null;
          st.targetFile = null;
          st.targetLine = null;
          st.targetColumn = null;
          st.detail = `Polymorphic overridden target (${implResolved.candidateNames.slice(0, 3).join(", ")}) — preserved without guessing`;
        } else if (
          implResolved.target &&
          !implResolved.target.isAbstract &&
          !implResolved.target.isDeclaration &&
          implResolved.target.id !== st.targetDefId
        ) {
          st.status = "resolved";
          st.targetDefId = implResolved.target.id;
          st.targetFile = implResolved.target.file;
          st.targetLine = implResolved.target.line;
          st.targetColumn = implResolved.target.selectionColumn || 1;
          st.targetName = implResolved.target.qualname;
          st.label = implResolved.target.qualname;
          st.detail = `VS Code Java override target -> ${implResolved.target.file}:L${implResolved.target.line}`;
          providerImplUpgrades += 1;
        }
        continue;
      }

      defQueries += 1;
      const res = await safeExec(vscode, "vscode.executeDefinitionProvider", info.uri, makePos(vscode, posLine0, posCol0), { __providerRuntime: runtime });
      if (!res.ok || !res.result) continue;
      const locs = Array.isArray(res.result) ? res.result : [res.result];
      let resolved = resolveLocs(locs);
      const directDefinitionTargets = resolved.exactTargets;

      // If definition is an interface/abstract method or overridden base method, query ImplementationProvider once
      const shouldCheckImpl = !resolved.ambiguous && (
        resolved.sawInterfaceOrAbstract ||
        (resolved.target && overriddenMethodIds.has(resolved.target.id) && !st._rawCall?.isSuper)
      );
      if (shouldCheckImpl && defQueries < defBudget) {
        defQueries += 1;
        const implRes = await safeExec(vscode, "vscode.executeImplementationProvider", info.uri, makePos(vscode, posLine0, posCol0), { __providerRuntime: runtime });
        if (implRes.ok && implRes.result) {
          const implLocs = Array.isArray(implRes.result) ? implRes.result : [implRes.result];
          const implResolved = resolveLocs(implLocs);
          if (implResolved.ambiguous) {
            resolved = implResolved;
          } else if (implResolved.target && !implResolved.target.isAbstract && !implResolved.target.isDeclaration) {
            resolved = implResolved;
            providerImplUpgrades += 1;
          }
        }
      }

      if (resolved.ambiguous) {
        st.ambiguous = true;
        st.status = directDefinitionTargets.length > 1 ? "dynamic" : "unresolved";
        if (directDefinitionTargets.length > 1) {
          st.candidateDefIds = directDefinitionTargets;
          st.candidatePartial = resolved.sawExternal || resolved.sawInterfaceOrAbstract;
        }
        st.detail = `Ambiguous / polymorphic target (${resolved.candidateNames.slice(0, 3).join(", ")}) — preserved without guessing`;
      } else if (resolved.target && !resolved.target.isAbstract && !resolved.target.isDeclaration) {
        st.status = "resolved";
        st.targetDefId = resolved.target.id;
        st.targetFile = resolved.target.file;
        st.targetLine = resolved.target.line;
        st.targetColumn = resolved.target.selectionColumn || 1;
        st.targetName = resolved.target.qualname;
        st.label = resolved.target.qualname;
        st.detail = `VS Code Java provider definition -> ${resolved.target.file}:L${resolved.target.line}`;
        providerDefUpgrades += 1;
      } else if (resolved.sawExternal && !resolved.target) {
        st.status = "external";
        st.detail = "External JDK / Maven / Gradle dependency (VS Code Java provider)";
        providerDefUpgrades += 1;
      }
    }

    // 3. Call Hierarchy (active file first, bounded)
    const callDefs = orderedFiles.flatMap((rel) =>
      fileInfos.get(rel).parsed.defs.filter(
        (d) => d.kind !== "class" && d.kind !== "interface" && d.kind !== "enum" && !d.isDeclaration
      )
    );
    if (callDefs.length > chBudget) providerChBudgetHit = true;
    for (const def of callDefs.slice(0, chBudget)) {
      if (shouldCancel()) throw new Error("Scan cancelled");
      const info = fileInfos.get(def.file);
      const prep = await safeExec(vscode, "vscode.prepareCallHierarchy", info.uri, makePos(vscode, def.line - 1, (def.selectionColumn || 1) - 1), { __providerRuntime: runtime });
      if (!prep.ok || !Array.isArray(prep.result) || prep.result.length === 0) continue;
      const outRes = await safeExec(vscode, "vscode.provideOutgoingCalls", prep.result[0], { __providerRuntime: runtime });
      if (!outRes.ok || !Array.isArray(outRes.result) || outRes.result.length === 0) continue;
      const conv = resolvedStepsByDefId.get(def.id);
      if (!conv) continue;

      let chMutated = false;
      const { groups, keyFor } = groupProviderCallRanges(outRes.result, uriToFsPath);
      const handledRanges = new Set();
      for (const oc of outRes.result) {
        if (!oc?.to) continue;
        const toFs = uriToFsPath(oc.to.uri);
        const toRel = toFs ? toPosixRel(root, toFs) : null;
        if (!toRel || !fileInfos.has(toRel)) continue;
        const tLine = oc.to.selectionRange?.start ? oc.to.selectionRange.start.line + 1 : 1;
        const found = findUniqueDefAtLocation(toRel, tLine);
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
                ? findUniqueDefAtLocation(rel, (item.selectionRange?.start?.line ?? -1) + 1) : null;
              if (found?.status === "unique" && !found.def.isAbstract && !found.def.isDeclaration &&
                  ["function","method","constructor"].includes(found.def.kind)) ids.add(found.def.id);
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
              chMutated = true;
            }
            continue;
          }
          const hasAmbiguousAtLine = conv.hierSteps.some(
            (s) => s.kind === "call" && s.ambiguous && (s.line || 0) === callLine
          );
          if (hasAmbiguousAtLine) continue;
          const already = conv.hierSteps.some(
            (s) => s.kind === "call" && s.status === "resolved" && s.targetDefId === targetDef.id && (s.line || 0) === callLine
          );
          if (!already) {
            // Upgrade superclass target to concrete subclass override on same line if Call Hierarchy proves the override
            const baseStepMatch = conv.hierSteps.find((s) => {
              if (s.kind !== "call" || s.status !== "resolved" || (s.line || 0) !== callLine || !s.targetDefId) return false;
              const prevMember = memberById.get(s.targetDefId);
              return Boolean(
                prevMember &&
                targetDef.parentId &&
                prevMember.parentId &&
                prevMember.name === targetDef.name &&
                isAncestorType(prevMember.parentId, targetDef.parentId) &&
                !s._rawCall?.isSuper
              );
            });
            if (baseStepMatch) {
              baseStepMatch.targetDefId = targetDef.id;
              baseStepMatch.targetFile = targetDef.file;
              baseStepMatch.targetLine = targetDef.line;
              baseStepMatch.targetColumn = targetDef.selectionColumn || 1;
              baseStepMatch.targetName = targetDef.qualname;
              baseStepMatch.label = targetDef.qualname;
              baseStepMatch.detail = `VS Code Java Call Hierarchy override -> ${targetDef.file}:L${targetDef.line}`;
              providerChUpgrades += 1;
              chMutated = true;
              continue;
            }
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
              unresMatch.detail = `VS Code Java Call Hierarchy -> ${targetDef.file}:L${targetDef.line}`;
              providerChUpgrades += 1;
              chMutated = true;
            } else if (conv.hierSteps.length < MAX_JAVA_STEPS_PER_DEF) {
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
                detail: `VS Code Java Call Hierarchy -> ${targetDef.file}:L${targetDef.line}`,
              };
              conv.hierSteps.push(addedH);
              conv.callableSteps.push({
                kind: "call",
                line: callLine,
                endLine: callLine,
                expr: `${targetDef.name}()`,
                _hStepRef: addedH,
                call: {
                  target: targetDef.qualname,
                  status: "resolved",
                  targetCallableId: targetDef.id,
                  targetFile: targetDef.file,
                  targetLine: targetDef.line,
                  targetColumn: targetDef.selectionColumn || 1,
                  isClass: Boolean(targetDef.isConstructor),
                },
              });
              providerChUpgrades += 1;
              chMutated = true;
            }
          }
        }
      }
      if (chMutated) {
        conv.hierSteps.sort(
          (a, b) =>
            (a.line || 0) - (b.line || 0) ||
            (a.column || 0) - (b.column || 0) ||
            String(a.targetName || a.label || "").localeCompare(String(b.targetName || b.label || ""))
        );
      }
    }

    // 4. Bounded ReferenceProvider verification for remaining unresolved calls
    const hasRemainingUnresolved = Array.from(resolvedStepsByDefId.values()).some((conv) =>
      conv.hierSteps.some((s) => s.kind === "call" && s.status === "unresolved" && !s.ambiguous)
    );
    if (hasRemainingUnresolved && refBudget > 0) {
      let refQueries = 0;
      const publicCallables = orderedFiles.flatMap((rel) =>
        fileInfos.get(rel).parsed.defs.filter(
          (d) => d.kind !== "class" && d.kind !== "interface" && d.kind !== "enum" && !d.isDeclaration && !d.modifiers?.includes("private")
        )
      );
      for (const targetDef of publicCallables) {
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
          if (!range.end || range.end.line !== range.start.line) continue;
          const lineText = rInfo.lines?.[rLine - 1] || "";
          const refStart = range.start.character, refEnd = range.end.character;
          if (lineText.slice(refStart, refEnd) !== targetDef.name ||
              !/^\s*\(/.test(lineText.slice(refEnd))) continue;
          for (const d of rInfo.parsed.defs) {
            const conv = resolvedStepsByDefId.get(d.id);
            if (!conv) continue;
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
              matchCall.detail = `VS Code Java ReferenceProvider -> ${targetDef.file}:L${targetDef.line}`;
              providerRefUpgrades += 1;
            }
          }
        }
      }
    }

    for (const conv of resolvedStepsByDefId.values()) syncCallableCalls(conv);
  }

  // Build workspace edges, internal nodes/edges, unknownCalls, outputs, and hierarchy
  const incomingByFile = new Map();
  const wsEdgeBuckets = new Map();
  const addWsBucket = (source, target, kind, status, sym, line, detail) => {
    if (!source || !target || source === target) return;
    if (!incomingByFile.has(target)) incomingByFile.set(target, new Set());
    incomingByFile.get(target).add(source);
    const key = `${source}->${target}:${kind}`;
    if (!wsEdgeBuckets.has(key)) {
      wsEdgeBuckets.set(key, {
        id: `ws:java:${kind}:${source}->${target}`,
        source,
        target,
        kind,
        status: status || "resolved",
        symbols: [],
        lines: [],
        detail: detail || `${kind} from ${source} to ${target}`,
      });
    }
    const b = wsEdgeBuckets.get(key);
    if (sym && !b.symbols.includes(sym)) b.symbols.push(sym);
    if (Number.isInteger(line) && !b.lines.includes(line)) b.lines.push(line);
  };

  const filesOutput = [];
  const definitionsOut = [];
  const entrySeeds = [];

  for (const rel of activeJavaFiles) {
    const info = fileInfos.get(rel);
    if (!info) continue;
    const inputs = info.resolvedImports;
    const components = [];
    const outputs = [];
    const internalEdges = [];
    const callables = [];
    const seenIntEdge = new Set();

    const pushInternalEdge = (edge) => {
      const k = `${edge.source}|${edge.target}|${edge.kind}|${edge.line || 0}|${edge.label || ""}`;
      if (seenIntEdge.has(k)) return;
      seenIntEdge.add(k);
      internalEdges.push(edge);
    };

    for (const imp of inputs) {
      if (imp.status === "resolved" && imp.targetFile) {
        addWsBucket(rel, imp.targetFile, "import", "resolved", imp.symbol || imp.name, imp.line, imp.detail);
      }
    }

    const inhLinks = inheritanceLinksByFile.get(rel) || [];
    for (const link of inhLinks) {
      if (link.baseDef.file === rel) {
        pushInternalEdge({
          source: link.subDef.id,
          target: link.baseDef.id,
          kind: "inherits",
          label: link.relation,
          status: "resolved",
          line: link.subDef.line,
          detail: `${link.subDef.qualname} ${link.relation} ${link.baseDef.qualname}`,
        });
      } else {
        addWsBucket(rel, link.baseDef.file, "inherits", "resolved", link.baseDef.qualname, link.subDef.line, `${link.subDef.qualname} ${link.relation} ${link.baseDef.qualname}`);
        const matchImp = inputs.find((i) => i.targetFile === link.baseDef.file);
        if (matchImp) {
          pushInternalEdge({
            source: matchImp.id,
            target: link.subDef.id,
            kind: "inherits",
            label: `${link.relation} ${link.baseDef.name}`,
            status: "resolved",
            line: link.subDef.line,
            detail: `${link.subDef.qualname} ${link.relation} ${link.baseDef.qualname} (${link.baseDef.file})`,
          });
        }
      }
    }

    const stripRawCalls = (list) =>
      (list || []).map((s) => {
        if (s.kind === "branch") {
          return { ...s, branches: (s.branches || []).map((arm) => ({ label: arm.label, steps: stripRawCalls(arm.steps) })) };
        }
        if (s.kind === "callback") {
          return { ...s, steps: stripRawCalls(s.steps) };
        }
        const { _rawCall, _hStepRef, ...rest } = s;
        return rest;
      });

    for (const def of info.parsed.defs) {
      if (def.kind === "class" || def.kind === "interface" || def.kind === "enum") {
        const classMethods = (membersByTypeId.get(def.id) || []).map((m) => m.name);
        components.push({
          id: def.id,
          kind: def.kind,
          name: def.qualname,
          line: def.line,
          endLine: def.endLine,
          signature: def.signature,
          docstring: def.annotations?.length ? `@${def.annotations.join(" @")}` : "",
          bases: def.bases || [],
          methods: classMethods,
        });
        definitionsOut.push({
          id: def.id,
          file: rel,
          kind: def.kind,
          name: def.name,
          qualname: def.qualname,
          qualBase: def.qualBase,
          line: def.line,
          endLine: def.endLine,
          selectionColumn: def.selectionColumn || 1,
          parentId: def.parentId || undefined,
          steps: [],
        });

        // Public / package-private top-level types act as exports
        if (!def.parentId && !def.modifiers?.includes("private")) {
          const outId = `out:${def.id}`;
          outputs.push({
            id: outId,
            kind: "output_export",
            name: def.name,
            symbolKind: def.kind,
            line: def.line,
            consumers: [],
            label: `${def.isRecord ? "record" : def.kind} ${def.name}`,
            detail: def.signature,
          });
          pushInternalEdge({
            source: def.id,
            target: outId,
            kind: "export",
            label: "exposes",
            status: "resolved",
            line: def.line,
            detail: def.signature,
          });
        }
        continue;
      }

      const conv = resolvedStepsByDefId.get(def.id) || { hierSteps: [], callableSteps: [] };
      const cleanHier = stripRawCalls(conv.hierSteps);
      const cleanCallable = stripRawCalls(conv.callableSteps);
      const calls = collectCallsFromSteps(cleanHier);

      components.push({
        id: def.id,
        kind: def.kind === "entrypoint" ? "entrypoint" : "function",
        name: def.qualname,
        line: def.line,
        endLine: def.endLine,
        signature: def.signature,
        docstring: def.annotations?.length ? `@${def.annotations.join(" @")}` : "",
      });

      callables.push({
        id: def.id,
        kind: def.kind,
        isConstructor: Boolean(def.isConstructor),
        name: def.name,
        qualname: def.qualname,
        line: def.line,
        endLine: def.endLine,
        selectionColumn: def.selectionColumn || 1,
        signature: def.signature,
        ownerClass: def.ownerClass,
        parentId: def.parentId,
        params: def.params || [],
        returns: def.returns || "void",
        returnsList: def.returnsList || [],
        readsFields: def.readsFields || [],
        writesFields: def.writesFields || [],
        throwsTypes: def.throwsTypes || [],
        annotations: def.annotations || [],
        limits: {
          ...(def.limits || {}),
          unresolvedCount: calls.filter((c) => c.status === "unresolved").length,
          dynamicCount: calls.filter((c) => c.status === "dynamic").length,
        },
        steps: cleanCallable,
      });

      definitionsOut.push({
        id: def.id,
        file: rel,
        kind: def.kind,
        name: def.name,
        qualname: def.qualname,
        qualBase: def.qualBase,
        line: def.line,
        endLine: def.endLine,
        selectionColumn: def.selectionColumn || 1,
        ownerClass: def.ownerClass || undefined,
        parentId: def.parentId || undefined,
        entryKind: def.entryKind,
        overloadCount: def.overloadCount || 1,
        steps: cleanHier,
      });

      if (def.kind === "entrypoint") {
        entrySeeds.push({
          defId: def.id,
          file: rel,
          line: def.line,
          entryKind: "java_main",
          label: `${rel} :: ${def.qualname}`,
        });
      }

      for (const c of calls) {
        if (c.status === "resolved" && c.targetFile) {
          if (c.targetFile !== rel) {
            addWsBucket(rel, c.targetFile, "call", "resolved", c.targetName || c.label, c.line, `Calls ${c.targetName || c.label} in ${c.targetFile}`);
            const matchImp = inputs.find((i) => i.targetFile === c.targetFile);
            if (matchImp) {
              pushInternalEdge({
                source: matchImp.id,
                target: def.id,
                kind: "import",
                label: c.targetName || c.label,
                status: "resolved",
                line: c.line,
                detail: `Uses ${c.targetName || c.label} from ${c.targetFile}`,
              });
            }
          } else if (c.targetDefId && c.targetDefId !== def.id) {
            pushInternalEdge({
              source: def.id,
              target: c.targetDefId,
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

    // Unknown calls
    const unknownCalls = [];
    const seenUk = new Set();
    const unresCalls = [];
    for (const def of info.parsed.defs) {
      if (def.kind === "class" || def.kind === "interface" || def.kind === "enum") continue;
      const conv = resolvedStepsByDefId.get(def.id);
      if (!conv) continue;
      for (const c of collectCallsFromSteps(conv.hierSteps)) {
        if (c.status !== "unresolved" && c.status !== "dynamic") continue;
        const expr = c.expression || c.label || "unknown()";
        const k = `${c.line}:${c.column || 1}:${expr}`;
        if (!seenUk.has(k) && unknownCalls.length < MAX_JAVA_UNKNOWN_CALLS) {
          seenUk.add(k);
          unknownCalls.push({
            id: `uk:java:${rel}:${c.line}:${c.column || 1}:${unknownCalls.length + 1}`,
            file: rel,
            language: "java",
            line: c.line,
            column: c.column || 1,
            expression: expr,
            target: c.label || expr,
            category: c.status === "dynamic" ? "dynamic" : "unresolved",
            ambiguous: Boolean(c.ambiguous),
            reason: c.detail || "Unresolved Java call",
            ownerId: def.id,
            ownerCallableId: def.id,
            ownerName: def.qualname,
          });
          unresCalls.push({ ...c, fromId: def.id });
        }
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
        docstring: "Calls whose target could not be verified without speculative dispatch.",
      });
      for (const uc of unresCalls) {
        pushInternalEdge({
          source: uc.fromId,
          target: unresId,
          kind: "unresolved",
          label: uc.label,
          status: "unresolved",
          line: uc.line,
          detail: uc.detail || "Unresolved Java call",
        });
      }
    }

    const mainDef = info.parsed.defs.find((d) => d.kind === "entrypoint");
    const mainConv = mainDef ? resolvedStepsByDefId.get(mainDef.id) : null;
    const mainCalls = mainConv ? collectCallsFromSteps(mainConv.hierSteps).filter((c) => c.status === "resolved").slice(0, 3).map((c) => c.label) : [];
    const clsCount = info.parsed.defs.filter((d) => d.kind === "class" || d.kind === "interface" || d.kind === "enum").length;
    const fnCount = info.parsed.defs.filter((d) => d.kind !== "class" && d.kind !== "interface" && d.kind !== "enum").length;

    filesOutput.push({
      id: rel,
      path: rel,
      name: info.name,
      language: "java",
      module: info.parsed.packageName || rel,
      lineCount: info.parsed.lineCount,
      docstring: `${info.parsed.packageName ? `package ${info.parsed.packageName} · ` : ""}${clsCount} type(s) · ${fnCount} method(s) · ${inputs.length} import(s)`,
      parseError: null,
      metrics: {
        classes: clsCount,
        functions: fnCount,
        imports: inputs.length,
        externalImports: inputs.filter((i) => i.status === "external").length,
        unresolvedImports: inputs.filter((i) => i.status === "unresolved").length,
        dynamicRefs: 0,
        unresolvedRefs: unresCalls.length,
        diagnosticCount: 0,
        outputs: outputs.length,
      },
      diagnostics: [],
      unknownCalls,
      integrationRefs: info.parsed.integrationRefs || null,
      incomingFiles: Array.from(incomingByFile.get(rel) || []).sort(),
      entryInfo: mainDef
        ? { kind: "java_main", entryLine: mainDef.line, mainGuardLine: mainDef.line, mainGuardCalls: mainCalls }
        : { kind: "library", entryLine: 1 },
      callables,
      internal: { inputs, components, outputs, edges: internalEdges },
      javaMeta: {
        packageName: info.parsed.packageName || "",
        projectRoot: info.boundary.projectRoot,
        projectKind: info.boundary.projectKind,
        sourceScope: info.boundary.sourceScope,
        tokensCapped: info.parsed.tokensCapped,
        defsTruncated: info.parsed.defsTruncated,
      },
    });
  }

  // Populate export consumers across files
  const filesById = new Map(filesOutput.map((f) => [f.id, f]));
  for (const [rel, info] of fileInfos.entries()) {
    for (const imp of info.resolvedImports) {
      if (imp.status !== "resolved" || !imp.targetFile) continue;
      const targetFileObj = filesById.get(imp.targetFile);
      if (!targetFileObj) continue;
      for (const out of targetFileObj.internal.outputs || []) {
        if ((imp.isWildcard || imp.name === out.name) && !out.consumers.includes(rel)) {
          out.consumers.push(rel);
        }
      }
    }
  }

  const workspaceEdges = Array.from(wsEdgeBuckets.values())
    .map((b) => {
      const preview = b.symbols.slice(0, 3).join(", ") + (b.symbols.length > 3 ? ` +${b.symbols.length - 3}` : "");
      return {
        ...b,
        label: preview ? `${b.kind}: ${preview}` : b.kind,
        lines: b.lines.sort((a, c) => a - c),
      };
    })
    .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind));

  entrySeeds.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.defId.localeCompare(b.defId));

  const providerNotices = [];
  const structuralCount = activeJavaFiles.filter((rel) => (fileInfos.get(rel)?.parsed.defs?.length || 0) > 0).length;
  let javaStatus = {
    state: hasVscodeCommands ? "ready" : "static-only",
    message: hasVscodeCommands ? "Java static + VS Code provider analysis active." : "Local bounded static Java analysis active.",
    canRetry: false,
    providerSymbolsFiles,
    providerDefUpgrades,
    providerImplUpgrades,
    providerChUpgrades,
    providerRefUpgrades,
  };
  if (hasVscodeCommands && !isTrusted) {
    javaStatus = {
      state: "partial",
      message: "VS Code Java language provider is disabled in Restricted Mode / untrusted workspace. Showing bounded static Java analysis only.",
      canRetry: true,
      isTrusted: false,
    };
    providerNotices.push({ level: "info", language: "java", ...javaStatus });
  } else if (hasVscodeCommands && structuralCount > 0 && providerSymbolsFiles === 0) {
    javaStatus = {
      state: "partial",
      message: "VS Code Java provider returned no symbols yet (still indexing or unavailable). Showing bounded static Java analysis — click Retry / Rescan once ready.",
      canRetry: true,
      isTrusted: true,
    };
    providerNotices.push({ level: "info", language: "java", ...javaStatus });
  }

  const partialReasons = [];
  if (options.truncated) partialReasons.push(`file cap (${filesOutput.length}/${options.totalDiscoveredFiles || filesOutput.length})`);
  if (oversizedFiles.length > 0) partialReasons.push(`${oversizedFiles.length} oversized Java file(s) skipped`);
  if (tokensCappedFiles.length > 0) partialReasons.push(`Java token cap (${maxTokens}) reached on ${tokensCappedFiles.length} file(s)`);
  if (defsTruncatedFiles.length > 0) partialReasons.push(`Java definition cap (${maxDefs}) reached on ${defsTruncatedFiles.length} file(s)`);
  if (providerDefBudgetHit) partialReasons.push(`Java definition lookup budget (${defBudget})`);
  if (providerChBudgetHit) partialReasons.push(`Java Call Hierarchy budget (${chBudget})`);
  if (partialReasons.length > 0) {
    providerNotices.push({
      level: "info",
      language: "java",
      state: "partial",
      message: `Java static analysis notice: ${partialReasons.join("; ")}.`,
      canRetry: false,
    });
  }

  return {
    schemaVersion: "1.5.0",
    analysisMode: hasVscodeCommands && providerSymbolsFiles > 0 ? "java-static+provider" : "java-static",
    analysisProfile: "full",
    executedTargetCode: false,
    languages: ["java"],
    javaStatus,
    providerNotices,
    workspaceRoot: root,
    truncated: Boolean(options.truncated),
    maxFiles: options.maxFiles || filesOutput.length,
    totalDiscoveredFiles: options.totalDiscoveredFiles || filesOutput.length,
    caps: {
      filesTruncated: Boolean(options.truncated),
      defsTruncated: defsTruncatedFiles.length > 0,
      defsTruncatedFiles,
      javaTokensCappedFiles: tokensCappedFiles,
      oversizedFiles,
    },
    summary: {
      fileCount: filesOutput.length,
      totalDiscoveredFiles: options.totalDiscoveredFiles || filesOutput.length,
      workspaceEdgeCount: workspaceEdges.length,
      parseErrors: 0,
      dynamicRefCount: 0,
      unresolvedRefCount: filesOutput.reduce((s, f) => s + (f.metrics?.unresolvedRefs || 0) + (f.metrics?.unresolvedImports || 0), 0),
      diagnosticCount: 0,
      dataFlowNodes: 0,
      dataFlowEdges: 0,
      definitionCount: definitionsOut.length,
      entrySeedCount: entrySeeds.length,
    },
    files: filesOutput,
    workspaceEdges,
    hierarchy: {
      definitions: definitionsOut,
      entrySeeds,
      defsTruncated: defsTruncatedFiles.length > 0,
    },
    diagnostics: [],
    dataFlow: { nodes: [], edges: [], stats: { nodeCount: 0, edgeCount: 0 } },
  };
}

module.exports = {
  analyzeJavaWorkspace,
};
