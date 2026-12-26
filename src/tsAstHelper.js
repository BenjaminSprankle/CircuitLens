const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");
const { isTypeDeclarationFile } = require("./languageRouter");

const MAX_AST_NODES = 250000;
const MAX_TS_NESTED_DEPTH = 6;
const DYNAMIC_CALL_GLOBALS = new Set(["eval", "Function"]);

const loadedTsCache = new Map();

function isInsideDir(candidate, dir) {
  if (!candidate || !dir) return false;
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return Boolean(rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)));
}

/**
 * Safely locate the TypeScript compiler API from VS Code's appRoot or extension-local modules.
 * Never loads modules from the analyzed workspace directory.
 * @param {object} [options]
 * @returns {object|null}
 */
function loadTypeScriptCompiler(options = {}) {
  if (options.useTypeScriptParser === false || options.forceFallbackParser === true) {
    return null;
  }
  if (options.tsModule && typeof options.tsModule.createSourceFile === "function") {
    return options.tsModule;
  }

  const appRoot =
    (options.vscode && options.vscode.env && options.vscode.env.appRoot) ||
    options.tsAppRoot ||
    null;

  if (appRoot && typeof appRoot === "string") {
    const candidate = path.join(appRoot, "extensions", "node_modules", "typescript", "lib", "typescript.js");
    const normKey = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (loadedTsCache.has(normKey)) return loadedTsCache.get(normKey);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const ts = require(candidate);
        if (ts && typeof ts.createSourceFile === "function") {
          loadedTsCache.set(normKey, ts);
          return ts;
        }
      }
    } catch (_) {}
    loadedTsCache.set(normKey, null);
  }

  // Fallback: check extension-anchored resolution (never workspaceRoot)
  const extKey = "__ext_ts__";
  if (loadedTsCache.has(extKey)) return loadedTsCache.get(extKey);
  try {
    const localReq = createRequire(__filename);
    const resolved = localReq.resolve("typescript");
    if (options.workspaceRoot && isInsideDir(resolved, options.workspaceRoot)) {
      loadedTsCache.set(extKey, null);
      return null;
    }
    const ts = localReq(resolved);
    if (ts && typeof ts.createSourceFile === "function") {
      loadedTsCache.set(extKey, ts);
      return ts;
    }
  } catch (_) {}
  loadedTsCache.set(extKey, null);
  return null;
}

function getScriptKind(ts, fileRel) {
  const low = String(fileRel || "").toLowerCase();
  if (low.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (low.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (low.endsWith(".ts") || low.endsWith(".mts") || low.endsWith(".cts")) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function hasModifier(ts, node, kind) {
  const mods = ts.canHaveModifiers && ts.canHaveModifiers(node) ? ts.getModifiers(node) : node.modifiers;
  return Array.isArray(mods) && mods.some((m) => m.kind === kind);
}

function clipText(str, limit = 88) {
  const clean = String(str || "").replace(/\s+/g, " ").trim();
  return clean.length <= limit ? clean : `${clean.slice(0, Math.max(1, limit - 3))}...`;
}

/**
 * Parse JS/JSX/TS/TSX/MJS/CJS/MTS/CTS/D.TS file using TypeScript's pure syntax AST (`ts.createSourceFile`).
 * Never runs `createProgram`, never resolves or executes workspace code.
 */
function parseWithTypeScriptAst(ts, fileRel, text, options = {}) {
  const maxDefs = Number.isInteger(options.maxDefs) ? options.maxDefs : 3000;
  const maxAstNodes = Number.isInteger(options.maxAstNodes) ? options.maxAstNodes : MAX_AST_NODES;
  const srcText = String(text || "");
  const isDts = isTypeDeclarationFile(fileRel);
  const sf = ts.createSourceFile(fileRel, srcText, ts.ScriptTarget.Latest, true, getScriptKind(ts, fileRel));

  const lineStarts = sf.getLineStarts ? sf.getLineStarts() : [0];
  const lineCount = Math.max(1, lineStarts.length);

  let parseError = null;
  const rawParseDiags = Array.isArray(sf.parseDiagnostics) ? sf.parseDiagnostics : [];
  if (rawParseDiags.length > 0) {
    const first = rawParseDiags[0];
    const startPos = Number.isInteger(first.start) ? first.start : 0;
    const lc = sf.getLineAndCharacterOfPosition(startPos);
    const msg = typeof ts.flattenDiagnosticMessageText === "function"
      ? ts.flattenDiagnosticMessageText(first.messageText, " ")
      : String(first.messageText || "Syntax error");
    parseError = { line: lc.line + 1, column: lc.character + 1, message: clipText(msg, 160) };
  }

  const imports = [];
  const exportsList = [];
  const defs = [];
  const defsById = new Map();
  const topLevelCalls = [];
  const topLevelVars = new Map();
  const pendingOverloads = new Map();
  let defsTruncated = false;
  let astNodesCapped = false;
  let nodeVisits = 0;
  let hasTopLevelEffects = false;
  let hasRequireMainGuard = false;
  let mainGuardLine = 1;
  let hasDynamicExports = false;

  const posOf = (node, useStartToken = true) => {
    const start = useStartToken && typeof node.getStart === "function" ? node.getStart(sf) : node.pos;
    const lc = sf.getLineAndCharacterOfPosition(Math.max(0, start | 0));
    return { line: lc.line + 1, column: lc.character + 1 };
  };

  const endLineOf = (node) => {
    const lc = sf.getLineAndCharacterOfPosition(Math.max(0, (node.end | 0) > 0 ? node.end - 1 : 0));
    return lc.line + 1;
  };

  const nodeText = (node, limit = 88) => {
    if (!node) return "";
    try {
      return clipText(node.getText(sf), limit);
    } catch (_) {
      return clipText(srcText.slice(node.pos, node.end), limit);
    }
  };

  const tickVisit = () => {
    nodeVisits += 1;
    if (nodeVisits > maxAstNodes) {
      astNodesCapped = true;
      return false;
    }
    return true;
  };

  function addDef(rec) {
    if (defs.length >= maxDefs) {
      defsTruncated = true;
      return null;
    }
    defs.push(rec);
    defsById.set(rec.id, rec);
    return rec;
  }

  function makeScope(parentScope, ownerDef = null, classDef = null) {
    return {
      parent: parentScope || null,
      ownerDef,
      classDef,
      bindings: new Map(),
    };
  }

  function resolveInScope(scope, name) {
    let cur = scope;
    while (cur) {
      if (cur.bindings.has(name)) return cur.bindings.get(name);
      cur = cur.parent;
    }
    return null;
  }

  function recordImportStatement(rawSpec, kind, bindings, line, col, isTypeOnly = false) {
    const id = `imp:${fileRel}:${imports.length}:${line}`;
    imports.push({
      id,
      rawSpec,
      kind,
      isTypeOnly: Boolean(isTypeOnly),
      bindings,
      line,
      column: col,
    });
    return id;
  }

  function extractTypeParams(node) {
    if (!node || !Array.isArray(node.typeParameters) || node.typeParameters.length === 0) return [];
    return node.typeParameters.map((tp) => tp.name?.text || nodeText(tp, 24)).filter(Boolean);
  }

  function formatTypeParamsSuffix(typeParams) {
    return typeParams && typeParams.length > 0 ? `<${typeParams.join(", ")}>` : "";
  }

  function collectBindingPatternNames(pattern, out = []) {
    if (!pattern) return out;
    if (ts.isIdentifier(pattern)) {
      const p = posOf(pattern);
      out.push({ local: pattern.text, line: p.line });
      return out;
    }
    if (ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern)) {
      for (const el of pattern.elements || []) {
        if (ts.isOmittedExpression(el)) continue;
        if (el.name) collectBindingPatternNames(el.name, out);
      }
    }
    return out;
  }

  function parseParams(paramList) {
    const params = [];
    const boundNames = new Set();
    for (const p of paramList || []) {
      if (!p || !p.name) continue;
      if (p.name.text === "this") continue; // TS `this` parameter
      const pName = ts.isIdentifier(p.name) ? p.name.text : nodeText(p.name, 24);
      params.push({ name: pName });
      for (const bn of collectBindingPatternNames(p.name)) {
        boundNames.add(bn.local);
      }
    }
    return { params, boundNames };
  }

  function unwrapExpr(expr) {
    let cur = expr;
    let guard = 0;
    while (cur && guard++ < 16) {
      if (
        ts.isParenthesizedExpression(cur) ||
        ts.isAsExpression(cur) ||
        ts.isTypeAssertionExpression(cur) ||
        ts.isNonNullExpression(cur) ||
        (typeof ts.isSatisfiesExpression === "function" && ts.isSatisfiesExpression(cur))
      ) {
        cur = cur.expression;
      } else {
        break;
      }
    }
    return cur;
  }

  function extractMemberChain(expr) {
    const parts = [];
    let cur = unwrapExpr(expr);
    let guard = 0;
    while (cur && guard++ < 24) {
      if (ts.isPropertyAccessExpression(cur)) {
        parts.unshift(cur.name.text);
        cur = unwrapExpr(cur.expression);
      } else if (ts.isIdentifier(cur)) {
        parts.unshift(cur.text);
        return { parts, chainedFromCall: false };
      } else if (cur.kind === ts.SyntaxKind.ThisKeyword) {
        parts.unshift("this");
        return { parts, chainedFromCall: false };
      } else if (cur.kind === ts.SyntaxKind.SuperKeyword) {
        parts.unshift("super");
        return { parts, chainedFromCall: false };
      } else if (ts.isCallExpression(cur) || ts.isNewExpression(cur)) {
        return { parts, chainedFromCall: parts.length > 0 };
      } else {
        break;
      }
    }
    return { parts, chainedFromCall: false };
  }

  function matchStaticRequireExpr(expr) {
    const u = unwrapExpr(expr);
    if (!u) return null;
    if (
      ts.isCallExpression(u) &&
      ts.isIdentifier(u.expression) &&
      u.expression.text === "require" &&
      u.arguments.length === 1 &&
      ts.isStringLiteralLike(u.arguments[0])
    ) {
      const p = posOf(u);
      return { spec: u.arguments[0].text, prop: null, line: p.line, col: p.column };
    }
    if (
      ts.isPropertyAccessExpression(u) &&
      ts.isCallExpression(u.expression) &&
      ts.isIdentifier(u.expression.expression) &&
      u.expression.expression.text === "require" &&
      u.expression.arguments.length === 1 &&
      ts.isStringLiteralLike(u.expression.arguments[0])
    ) {
      const p = posOf(u.expression);
      return { spec: u.expression.arguments[0].text, prop: u.name.text, line: p.line, col: p.column };
    }
    return null;
  }

  function extractJsxTagChain(tagNameNode) {
    const parts = [];
    let cur = tagNameNode;
    let guard = 0;
    while (cur && guard++ < 16) {
      if (ts.isPropertyAccessExpression(cur)) {
        parts.unshift(cur.name.text);
        cur = cur.expression;
      } else if (ts.isIdentifier(cur)) {
        parts.unshift(cur.text);
        break;
      } else {
        break;
      }
    }
    return parts;
  }

  function isComponentTagName(parts) {
    if (!parts || parts.length === 0) return false;
    if (parts.length > 1) return true;
    const first = parts[0];
    return Boolean(first && /^[A-Z]/.test(first));
  }

  function scanExpression(expr, scope, stepSink, nestedDepth, viaCallLabel = null) {
    if (!expr || astNodesCapped || !tickVisit()) return;
    if (ts.isTypeNode && ts.isTypeNode(expr)) return;

    // Inline function / arrow expression -> deferred callback or IIFE
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
      const p = posOf(expr);
      const isAsync = hasModifier(ts, expr, ts.SyntaxKind.AsyncKeyword);
      const { params, boundNames } = parseParams(expr.parameters);
      const isNamedFnExpr = ts.isFunctionExpression(expr) && expr.name && ts.isIdentifier(expr.name);
      const parentIsCall =
        expr.parent &&
        ts.isParenthesizedExpression(expr.parent) &&
        expr.parent.parent &&
        ts.isCallExpression(expr.parent.parent) &&
        expr.parent.parent.expression === expr.parent;
      const isDirectIife = expr.parent && ts.isCallExpression(expr.parent) && expr.parent.expression === expr;
      const isIife = Boolean(parentIsCall || isDirectIife);

      if (isNamedFnExpr && !isIife && scope.ownerDef && nestedDepth < MAX_TS_NESTED_DEPTH) {
        const optName = expr.name.text;
        const nestId = `fn:${fileRel}:${scope.ownerDef.qualname}.${optName}@L${p.line}`;
        const nestDef = addDef({
          id: nestId,
          file: fileRel,
          kind: "nested_function",
          name: optName,
          qualname: `${scope.ownerDef.qualname}.${optName}`,
          line: p.line,
          endLine: endLineOf(expr),
          selectionColumn: posOf(expr.name).column,
          isAsync,
          params,
          signature: `${isAsync ? "async " : ""}${optName}(${params.map((pm) => pm.name).join(", ")})`,
          parentId: scope.ownerDef.id,
          steps: [],
          returns: [],
        });
        if (nestDef) {
          const fnScope = makeScope(scope, nestDef, scope.classDef);
          for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
          scanBlockOrExprBody(expr.body, fnScope, nestDef.steps, nestedDepth + 1);
        }
        return;
      }

      const fnScope = makeScope(scope, scope.ownerDef, scope.classDef);
      for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
      if (isIife) {
        scanBlockOrExprBody(expr.body, fnScope, stepSink, nestedDepth + 1);
      } else {
        const cbSteps = [];
        scanBlockOrExprBody(expr.body, fnScope, cbSteps, nestedDepth + 1);
        if (cbSteps.length > 0) {
          stepSink.push({
            kind: "callback",
            line: p.line,
            endLine: endLineOf(expr),
            isAsync,
            isDeferred: true,
            viaCall: viaCallLabel || null,
            label: isNamedFnExpr ? expr.name.text : viaCallLabel ? `callback in ${viaCallLabel}` : "callback",
            expr: nodeText(expr, 48),
            steps: cbSteps,
          });
        }
      }
      return;
    }

    // Type assertions / non-null / satisfies / parens -> unwrap and scan runtime inner expression only
    if (
      ts.isAsExpression(expr) ||
      ts.isTypeAssertionExpression(expr) ||
      ts.isNonNullExpression(expr) ||
      ts.isParenthesizedExpression(expr) ||
      (typeof ts.isSatisfiesExpression === "function" && ts.isSatisfiesExpression(expr))
    ) {
      scanExpression(expr.expression, scope, stepSink, nestedDepth, viaCallLabel);
      return;
    }

    // Dynamic `import(...)`
    if (ts.isCallExpression(expr) && expr.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const p = posOf(expr);
      const arg0 = expr.arguments[0];
      if (expr.arguments.length === 1 && arg0 && ts.isStringLiteralLike(arg0)) {
        const impId = recordImportStatement(arg0.text, "dynamic", [], p.line, p.column, false);
        stepSink.push({
          kind: "call",
          line: p.line,
          column: p.column,
          target: `import("${arg0.text}")`,
          expr: nodeText(expr),
          isDynamicImport: true,
          importSpec: arg0.text,
          importId: impId,
        });
      } else {
        const impId = recordImportStatement(arg0 ? nodeText(arg0, 48) : "<dynamic>", "dynamic_expr", [], p.line, p.column, false);
        stepSink.push({
          kind: "call",
          line: p.line,
          column: p.column,
          target: "import(...)",
          expr: nodeText(expr),
          forceDynamic: true,
          reason: "Dynamic import() target computed at runtime",
          importId: impId,
        });
      }
      for (const a of expr.arguments || []) scanExpression(a, scope, stepSink, nestedDepth);
      return;
    }

    // `require(...)`
    if (
      ts.isCallExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      expr.expression.text === "require"
    ) {
      const p = posOf(expr);
      const arg0 = expr.arguments[0];
      if (expr.arguments.length === 1 && arg0 && ts.isStringLiteralLike(arg0)) {
        recordImportStatement(arg0.text, "cjs", [], p.line, p.column, false);
      } else {
        const impId = recordImportStatement(arg0 ? nodeText(arg0, 48) : "<dynamic>", "dynamic_expr", [], p.line, p.column, false);
        stepSink.push({
          kind: "call",
          line: p.line,
          column: p.column,
          target: "require(...)",
          expr: nodeText(expr),
          forceDynamic: true,
          reason: "Dynamic CommonJS require() target computed at runtime",
          importId: impId,
        });
      }
      for (const a of expr.arguments || []) scanExpression(a, scope, stepSink, nestedDepth);
      return;
    }

    // `new Foo<T>(...)`
    if (ts.isNewExpression(expr)) {
      const p = posOf(expr);
      const chain = extractMemberChain(expr.expression);
      const parts = chain.parts;
      if (parts.length > 0) {
        const fullTarget = parts.join(".");
        const tPos = posOf(expr.expression);
        if (parts.length === 1 && parts[0] === "Function") {
          stepSink.push({
            kind: "call",
            line: p.line,
            column: tPos.column,
            target: "new Function",
            expr: nodeText(expr),
            forceDynamic: true,
            reason: "Dynamic code construction via new Function()",
          });
        } else {
          stepSink.push({
            kind: "call",
            line: p.line,
            column: tPos.column,
            target: fullTarget,
            parts,
            isNew: true,
            expr: nodeText(expr),
            resolvedBinding: resolveInScope(scope, parts[0]),
            classContext: scope.classDef ? scope.classDef.name : null,
          });
        }
      } else {
        scanExpression(expr.expression, scope, stepSink, nestedDepth);
      }
      for (const a of expr.arguments || []) scanExpression(a, scope, stepSink, nestedDepth, parts.join(".") || "new");
      return;
    }

    // Call expression `callee<T>(...)`
    if (ts.isCallExpression(expr)) {
      const p = posOf(expr);
      const callee = unwrapExpr(expr.expression);

      // Computed bracket call `obj[key](...)`
      if (ts.isElementAccessExpression(callee)) {
        stepSink.push({
          kind: "call",
          line: p.line,
          column: p.column,
          target: "computed[...]()",
          expr: nodeText(expr),
          forceDynamic: true,
          reason: "Computed property dispatch obj[key]() — target depends on runtime value",
        });
        scanExpression(callee.expression, scope, stepSink, nestedDepth);
        scanExpression(callee.argumentExpression, scope, stepSink, nestedDepth);
        for (const a of expr.arguments || []) scanExpression(a, scope, stepSink, nestedDepth);
        return;
      }

      if (callee && callee.kind === ts.SyntaxKind.SuperKeyword) {
        stepSink.push({
          kind: "call",
          line: p.line,
          column: p.column,
          target: "super",
          parts: ["super"],
          expr: nodeText(expr),
          classContext: scope.classDef ? scope.classDef.name : null,
        });
        for (const a of expr.arguments || []) scanExpression(a, scope, stepSink, nestedDepth, "super");
        return;
      }

      const chain = extractMemberChain(callee);
      const parts = chain.parts;
      if (parts.length > 0) {
        const fullTarget = parts.join(".");
        const rootName = parts[0];
        const lastName = parts[parts.length - 1];
        const isDynGlobal = parts.length === 1 && DYNAMIC_CALL_GLOBALS.has(rootName);
        const isDynReflect = fullTarget === "Reflect.apply" || fullTarget === "Reflect.construct";
        const isDynMethod = parts.length >= 2 && (lastName === "call" || lastName === "apply") && rootName !== "Promise";
        const rootBinding = chain.chainedFromCall ? null : resolveInScope(scope, rootName);

        // Scan inner receiver if chained call (e.g. `getService().run()`)
        if (chain.chainedFromCall) {
          let inner = callee;
          while (inner && ts.isPropertyAccessExpression(inner)) inner = unwrapExpr(inner.expression);
          if (inner) scanExpression(inner, scope, stepSink, nestedDepth);
        }

        if (isDynGlobal || isDynReflect || isDynMethod || chain.chainedFromCall) {
          stepSink.push({
            kind: "call",
            line: p.line,
            column: p.column,
            target: chain.chainedFromCall ? `(...).${fullTarget}` : fullTarget,
            parts,
            expr: nodeText(expr),
            forceDynamic: true,
            reason: chain.chainedFromCall
              ? `Chained call on dynamic return value (${fullTarget})`
              : `Dynamic invocation via ${fullTarget}()`,
          });
        } else {
          stepSink.push({
            kind: "call",
            line: p.line,
            column: p.column,
            target: fullTarget,
            parts,
            expr: nodeText(expr),
            resolvedBinding: rootBinding,
            classContext: scope.classDef ? scope.classDef.name : null,
          });
        }
        for (const a of expr.arguments || []) scanExpression(a, scope, stepSink, nestedDepth, fullTarget);
        return;
      }

      // Direct IIFE or complex callee expression
      scanExpression(callee, scope, stepSink, nestedDepth);
      for (const a of expr.arguments || []) scanExpression(a, scope, stepSink, nestedDepth);
      return;
    }

    // JSX / TSX elements: `<Component prop={...}>...</Component>` or `<div>{...}</div>`
    if (ts.isJsxElement(expr) || ts.isJsxSelfClosingElement(expr)) {
      const opening = ts.isJsxElement(expr) ? expr.openingElement : expr;
      const parts = extractJsxTagChain(opening.tagName);
      if (isComponentTagName(parts)) {
        const p = posOf(opening.tagName);
        const fullTarget = parts.join(".");
        stepSink.push({
          kind: "call",
          line: p.line,
          column: p.column,
          target: fullTarget,
          parts,
          isJsxComponent: true,
          expr: `<${fullTarget} />`,
          resolvedBinding: resolveInScope(scope, parts[0]),
          classContext: scope.classDef ? scope.classDef.name : null,
        });
      }
      const attrs = opening.attributes?.properties || [];
      for (const attr of attrs) {
        if (ts.isJsxAttribute(attr) && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          const propVia = parts.length > 0 ? `<${parts.join(".")}>.${attr.name?.text || "prop"}` : attr.name?.text || "prop";
          scanExpression(attr.initializer.expression, scope, stepSink, nestedDepth, propVia);
        } else if (ts.isJsxSpreadAttribute(attr) && attr.expression) {
          scanExpression(attr.expression, scope, stepSink, nestedDepth);
        }
      }
      if (ts.isJsxElement(expr)) {
        for (const ch of expr.children || []) {
          if (ts.isJsxExpression(ch) && ch.expression) {
            scanExpression(ch.expression, scope, stepSink, nestedDepth);
          } else if (ts.isJsxElement(ch) || ts.isJsxSelfClosingElement(ch) || ts.isJsxFragment(ch)) {
            scanExpression(ch, scope, stepSink, nestedDepth);
          }
        }
      }
      return;
    }

    if (ts.isJsxFragment(expr)) {
      for (const ch of expr.children || []) {
        if (ts.isJsxExpression(ch) && ch.expression) {
          scanExpression(ch.expression, scope, stepSink, nestedDepth);
        } else if (ts.isJsxElement(ch) || ts.isJsxSelfClosingElement(ch) || ts.isJsxFragment(ch)) {
          scanExpression(ch, scope, stepSink, nestedDepth);
        }
      }
      return;
    }

    // Class expression
    if (ts.isClassExpression(expr)) {
      handleClassDecl(expr, false, scope, stepSink, nestedDepth);
      return;
    }

    // Recurse into runtime child expressions (skipping type nodes)
    ts.forEachChild(expr, (child) => {
      if (astNodesCapped) return;
      if (ts.isTypeNode && ts.isTypeNode(child)) return;
      if (ts.isStatement(child)) {
        scanStatement(child, scope, stepSink, nestedDepth);
      } else {
        scanExpression(child, scope, stepSink, nestedDepth, viaCallLabel);
      }
    });
  }

  function scanBlockOrExprBody(body, scope, stepSink, nestedDepth) {
    if (!body || astNodesCapped) return;
    if (ts.isBlock(body)) {
      for (const stmt of body.statements || []) {
        scanStatement(stmt, scope, stepSink, nestedDepth);
      }
    } else {
      const p = posOf(body);
      if (scope.ownerDef && Array.isArray(scope.ownerDef.returns)) {
        scope.ownerDef.returns.push({ line: p.line, expr: nodeText(body, 64), inBranch: false });
      }
      scanExpression(body, scope, stepSink, nestedDepth);
    }
  }

  function handleFunctionDecl(node, isExported, isDefaultExport, scope, stepSink, nestedDepth, nsPrefix = "") {
    const p = posOf(node);
    const hasDeclare = hasModifier(ts, node, ts.SyntaxKind.DeclareKeyword);
    const isAsync = hasModifier(ts, node, ts.SyntaxKind.AsyncKeyword);
    const fnName = node.name ? node.name.text : isDefaultExport ? "default" : "<anonymous>";
    const qual = scope.ownerDef ? `${scope.ownerDef.qualname}.${fnName}` : nsPrefix ? `${nsPrefix}.${fnName}` : fnName;
    const typeParams = extractTypeParams(node);
    const { params, boundNames } = parseParams(node.parameters);
    const overloadKey = `${scope.ownerDef ? scope.ownerDef.id : nsPrefix || "root"}::${fnName}`;

    // Overload signature or ambient declaration (no body)
    if (!node.body) {
      const sig = `${hasDeclare ? "declare " : ""}${fnName}${formatTypeParamsSuffix(typeParams)}(${params.map((pm) => pm.name).join(", ")})`;
      if (!hasDeclare && !isDts) {
        // Store overload signature to merge with implementation body
        const list = pendingOverloads.get(overloadKey) || [];
        list.push({ line: p.line, signature: sig });
        pendingOverloads.set(overloadKey, list);
        return;
      }
      const declDef = nestedDepth < MAX_TS_NESTED_DEPTH ? addDef({
        id: `decl:${fileRel}:${qual}@L${p.line}`,
        file: fileRel,
        kind: "declaration",
        name: fnName,
        qualname: qual,
        line: p.line,
        endLine: endLineOf(node),
        selectionColumn: node.name ? posOf(node.name).column : p.column,
        isAsync,
        isDeclaration: true,
        typeParams,
        params,
        signature: sig,
        parentId: scope.ownerDef ? scope.ownerDef.id : null,
        steps: [],
        returns: [],
      }) : null;
      if (declDef && fnName !== "<anonymous>") {
        scope.bindings.set(fnName, { kind: "local_def", defId: declDef.id, line: declDef.line, isDeclaration: true });
        if (isExported && !scope.ownerDef) {
          exportsList.push({
            exported: isDefaultExport ? "default" : fnName,
            local: fnName,
            defId: declDef.id,
            kind: "declaration",
            line: declDef.line,
          });
        }
      }
      return;
    }

    const overloads = pendingOverloads.get(overloadKey) || [];
    if (overloads.length > 0) pendingOverloads.delete(overloadKey);

    const kind = scope.ownerDef ? "nested_function" : "function";
    const defId = `fn:${fileRel}:${qual}@L${p.line}`;
    const fnDef = nestedDepth < MAX_TS_NESTED_DEPTH ? addDef({
      id: defId,
      file: fileRel,
      kind,
      name: fnName,
      qualname: qual,
      line: p.line,
      endLine: endLineOf(node),
      selectionColumn: node.name ? posOf(node.name).column : p.column,
      isAsync,
      typeParams,
      params,
      overloads: overloads.length > 0 ? overloads : undefined,
      overloadCount: overloads.length,
      parentId: scope.ownerDef ? scope.ownerDef.id : null,
      signature: `${isAsync ? "async " : ""}${qual}${formatTypeParamsSuffix(typeParams)}(${params.map((pm) => pm.name).join(", ")})`,
      steps: [],
      returns: [],
    }) : null;

    if (fnDef) {
      if (fnName !== "default" && fnName !== "<anonymous>") {
        scope.bindings.set(fnName, { kind: "local_def", defId: fnDef.id, line: fnDef.line });
      }
      if ((isExported || isDefaultExport) && !scope.ownerDef) {
        exportsList.push({
          exported: isDefaultExport ? "default" : fnName,
          local: fnName,
          defId: fnDef.id,
          kind: "function",
          line: fnDef.line,
        });
      }
      const fnScope = makeScope(scope, fnDef, scope.classDef);
      for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
      scanBlockOrExprBody(node.body, fnScope, fnDef.steps, nestedDepth + 1);
    }
  }

  function handleClassDecl(node, isExported, scope, stepSink, nestedDepth, isDefaultExport = false, nsPrefix = "") {
    const p = posOf(node);
    const hasDeclare = hasModifier(ts, node, ts.SyntaxKind.DeclareKeyword);
    const clsName = node.name ? node.name.text : "<default>";
    const qual = nsPrefix ? `${nsPrefix}.${clsName}` : clsName;
    const typeParams = extractTypeParams(node);
    let superName = null;
    const implementsTypes = [];

    for (const h of node.heritageClauses || []) {
      const names = (h.types || []).map((t) => nodeText(t.expression, 40)).filter(Boolean);
      if (h.token === ts.SyntaxKind.ExtendsKeyword && names.length > 0) {
        superName = names[0];
      } else if (h.token === ts.SyntaxKind.ImplementsKeyword) {
        implementsTypes.push(...names);
      }
    }

    const clsId = `cls:${fileRel}:${qual}@L${p.line}`;
    const clsDef = addDef({
      id: clsId,
      file: fileRel,
      kind: "class",
      name: clsName,
      qualname: qual,
      line: p.line,
      endLine: endLineOf(node),
      selectionColumn: node.name ? posOf(node.name).column : p.column,
      superClass: superName,
      implementsTypes: implementsTypes.length > 0 ? implementsTypes : undefined,
      typeParams,
      isDeclaration: hasDeclare || isDts,
      signature: `${hasDeclare ? "declare " : ""}class ${qual}${formatTypeParamsSuffix(typeParams)}${superName ? ` extends ${superName}` : ""}${implementsTypes.length > 0 ? ` implements ${implementsTypes.join(", ")}` : ""}`,
      methods: [],
      steps: [],
    });

    if (clsDef && clsName !== "<default>") {
      scope.bindings.set(clsName, { kind: "local_def", defId: clsDef.id, line: clsDef.line });
      if (isExported || isDefaultExport) {
        exportsList.push({
          exported: isDefaultExport ? "default" : clsName,
          local: clsName,
          defId: clsDef.id,
          kind: "class",
          line: clsDef.line,
        });
      }
    }

    const methodOverloads = new Map();
    for (const member of node.members || []) {
      if (astNodesCapped) break;
      const mp = posOf(member);
      if (ts.isClassStaticBlockDeclaration && ts.isClassStaticBlockDeclaration(member)) {
        scanBlockOrExprBody(member.body, scope, stepSink, nestedDepth + 1);
        continue;
      }
      if (ts.isConstructorDeclaration(member) || ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
        const mName = ts.isConstructorDeclaration(member)
          ? "constructor"
          : member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) || ts.isPrivateIdentifier(member.name))
          ? member.name.text
          : nodeText(member.name, 32);
        const mQual = `${qual}.${mName}`;
        const mTypeParams = extractTypeParams(member);
        const { params, boundNames } = parseParams(member.parameters);
        const isStatic = hasModifier(ts, member, ts.SyntaxKind.StaticKeyword);
        const isAsync = hasModifier(ts, member, ts.SyntaxKind.AsyncKeyword);
        const prefixKind = ts.isGetAccessorDeclaration(member) ? "get" : ts.isSetAccessorDeclaration(member) ? "set" : "";

        if (!member.body) {
          const ovSig = `${isStatic ? "static " : ""}${mQual}${formatTypeParamsSuffix(mTypeParams)}(${params.map((pm) => pm.name).join(", ")})`;
          if (!hasDeclare && !isDts) {
            const list = methodOverloads.get(mName) || [];
            list.push({ line: mp.line, signature: ovSig });
            methodOverloads.set(mName, list);
          } else if (clsDef) {
            const mDef = addDef({
              id: `method:${fileRel}:${mQual}@L${mp.line}`,
              file: fileRel,
              kind: "method",
              name: mName,
              qualname: mQual,
              line: mp.line,
              endLine: endLineOf(member),
              selectionColumn: member.name ? posOf(member.name).column : mp.column,
              isAsync,
              isStatic,
              isDeclaration: true,
              prefixKind,
              typeParams: mTypeParams,
              params,
              ownerClass: clsName,
              parentId: clsDef.id,
              signature: ovSig,
              steps: [],
              returns: [],
            });
            if (mDef) clsDef.methods.push({ id: mDef.id, name: mName, line: mp.line });
          }
          continue;
        }

        const ovs = methodOverloads.get(mName) || [];
        if (ovs.length > 0) methodOverloads.delete(mName);

        const mDef = clsDef ? addDef({
          id: `method:${fileRel}:${mQual}@L${mp.line}`,
          file: fileRel,
          kind: "method",
          name: mName,
          qualname: mQual,
          line: mp.line,
          endLine: endLineOf(member),
          selectionColumn: member.name ? posOf(member.name).column : mp.column,
          isAsync,
          isStatic,
          prefixKind,
          typeParams: mTypeParams,
          params,
          overloads: ovs.length > 0 ? ovs : undefined,
          overloadCount: ovs.length,
          ownerClass: clsName,
          parentId: clsDef.id,
          signature: `${isStatic ? "static " : ""}${isAsync ? "async " : ""}${mQual}${formatTypeParamsSuffix(mTypeParams)}(${params.map((pm) => pm.name).join(", ")})`,
          steps: [],
          returns: [],
        }) : null;
        if (mDef && clsDef) {
          clsDef.methods.push({ id: mDef.id, name: mName, line: mp.line });
          const mScope = makeScope(scope, mDef, clsDef);
          for (const bn of boundNames) mScope.bindings.set(bn, { kind: "param" });
          scanBlockOrExprBody(member.body, mScope, mDef.steps, nestedDepth + 1);
        }
        continue;
      }

      if (ts.isPropertyDeclaration(member) && member.initializer) {
        const init = unwrapExpr(member.initializer);
        const mName = member.name && (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name))
          ? member.name.text
          : nodeText(member.name, 32);
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          const isStatic = hasModifier(ts, member, ts.SyntaxKind.StaticKeyword);
          const isAsync = hasModifier(ts, init, ts.SyntaxKind.AsyncKeyword);
          const { params, boundNames } = parseParams(init.parameters);
          const mQual = `${qual}.${mName}`;
          const mDef = clsDef ? addDef({
            id: `method:${fileRel}:${mQual}@L${mp.line}`,
            file: fileRel,
            kind: "method",
            name: mName,
            qualname: mQual,
            line: mp.line,
            endLine: endLineOf(member),
            selectionColumn: member.name ? posOf(member.name).column : mp.column,
            isAsync,
            isStatic,
            typeParams: extractTypeParams(init),
            params,
            ownerClass: clsName,
            parentId: clsDef.id,
            signature: `${isStatic ? "static " : ""}${isAsync ? "async " : ""}${mQual}(${params.map((pm) => pm.name).join(", ")})`,
            steps: [],
            returns: [],
          }) : null;
          if (mDef && clsDef) {
            clsDef.methods.push({ id: mDef.id, name: mName, line: mp.line });
            const mScope = makeScope(scope, mDef, clsDef);
            for (const bn of boundNames) mScope.bindings.set(bn, { kind: "param" });
            scanBlockOrExprBody(init.body, mScope, mDef.steps, nestedDepth + 1);
          }
        } else {
          scanExpression(member.initializer, scope, stepSink, nestedDepth);
        }
      }
    }
  }

  function handleVarDeclList(declList, isExported, isDeclare, scope, stepSink, nestedDepth) {
    const isTopLevel = nestedDepth === 0;
    const kw = (declList.flags & ts.NodeFlags.Const) ? "const" : (declList.flags & ts.NodeFlags.Let) ? "let" : "var";

    for (const decl of declList.declarations || []) {
      const dp = posOf(decl);
      const init = decl.initializer ? unwrapExpr(decl.initializer) : null;

      // Destructuring `const { a, b: c } = require("./x")`
      if (ts.isObjectBindingPattern(decl.name) || ts.isArrayBindingPattern(decl.name)) {
        const reqSpec = init ? matchStaticRequireExpr(init) : null;
        if (ts.isObjectBindingPattern(decl.name) && reqSpec) {
          const pairs = [];
          const otherLocals = [];
          for (const el of decl.name.elements || []) {
            if (!el.name) continue;
            if (ts.isIdentifier(el.name)) {
              const ep = posOf(el.name);
              const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
              pairs.push({ imported, local: el.name.text, line: ep.line });
            } else {
              otherLocals.push(...collectBindingPatternNames(el.name));
            }
          }
          const impId = recordImportStatement(reqSpec.spec, "cjs", pairs.map((pr) => ({ ...pr, kind: "named", isTypeOnly: false })), reqSpec.line, reqSpec.col, false);
          for (const loc of otherLocals) scope.bindings.set(loc.local, { kind: "local_var", line: loc.line });
          for (const pr of pairs) {
            scope.bindings.set(pr.local, {
              kind: "import",
              importId: impId,
              rawSpec: reqSpec.spec,
              importedName: pr.imported,
              line: pr.line,
              isTypeOnly: false,
            });
          }
        } else {
          for (const loc of collectBindingPatternNames(decl.name)) {
            scope.bindings.set(loc.local, { kind: "local_var", line: loc.line });
            if (isExported && isTopLevel) exportsList.push({ exported: loc.local, local: loc.local, kind: "data", line: loc.line });
          }
          if (decl.initializer) scanExpression(decl.initializer, scope, stepSink, nestedDepth);
        }
        continue;
      }

      if (!ts.isIdentifier(decl.name)) continue;
      const varName = decl.name.text;
      const np = posOf(decl.name);

      if (isDeclare || isDts) {
        scope.bindings.set(varName, { kind: "local_var", line: np.line, isDeclaration: true });
        if (isTopLevel) {
          addDef({
            id: `decl:${fileRel}:${varName}@L${np.line}`,
            file: fileRel,
            kind: "declaration",
            name: varName,
            qualname: varName,
            line: np.line,
            endLine: endLineOf(decl),
            selectionColumn: np.column,
            isDeclaration: true,
            signature: `declare ${kw} ${nodeText(decl, 64)}`,
            steps: [],
          });
          if (isExported) {
            exportsList.push({ exported: varName, local: varName, kind: "declaration", line: np.line });
          }
        }
        continue;
      }

      if (init) {
        const reqSpec = matchStaticRequireExpr(init);
        if (reqSpec) {
          const impId = recordImportStatement(
            reqSpec.spec,
            "cjs",
            [{ local: varName, imported: reqSpec.prop || "*", kind: reqSpec.prop ? "named" : "namespace", line: np.line, isTypeOnly: false }],
            reqSpec.line,
            reqSpec.col,
            false
          );
          scope.bindings.set(varName, {
            kind: reqSpec.prop ? "import" : "ns_import",
            importId: impId,
            rawSpec: reqSpec.spec,
            importedName: reqSpec.prop || "*",
            line: np.line,
            isTypeOnly: false,
          });
          continue;
        }

        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          const isAsync = hasModifier(ts, init, ts.SyntaxKind.AsyncKeyword);
          const { params, boundNames } = parseParams(init.parameters);
          const typeParams = extractTypeParams(init);
          const qual = scope.ownerDef ? `${scope.ownerDef.qualname}.${varName}` : varName;
          const kind = scope.ownerDef ? "nested_function" : "function";
          const fnDef = nestedDepth < MAX_TS_NESTED_DEPTH ? addDef({
            id: `fn:${fileRel}:${qual}@L${dp.line}`,
            file: fileRel,
            kind,
            name: varName,
            qualname: qual,
            line: dp.line,
            endLine: endLineOf(init),
            selectionColumn: np.column,
            isAsync,
            typeParams,
            params,
            parentId: scope.ownerDef ? scope.ownerDef.id : null,
            signature: `${isAsync ? "async " : ""}${qual}${formatTypeParamsSuffix(typeParams)}(${params.map((pm) => pm.name).join(", ")})`,
            steps: [],
            returns: [],
          }) : null;
          if (fnDef) {
            scope.bindings.set(varName, { kind: "local_def", defId: fnDef.id, line: fnDef.line });
            if (isExported && isTopLevel) {
              exportsList.push({ exported: varName, local: varName, defId: fnDef.id, kind: "function", line: fnDef.line });
            }
            const fnScope = makeScope(scope, fnDef, scope.classDef);
            for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
            scanBlockOrExprBody(init.body, fnScope, fnDef.steps, nestedDepth + 1);
          }
          continue;
        }

        if (ts.isNewExpression(init)) {
          const chain = extractMemberChain(init.expression);
          if (chain.parts.length > 0) {
            const rootB = resolveInScope(scope, chain.parts[0]);
            scope.bindings.set(varName, {
              kind: "class_instance",
              classParts: chain.parts,
              rootBinding: rootB,
              line: np.line,
            });
          } else {
            scope.bindings.set(varName, { kind: "local_var", line: np.line });
          }
          scanExpression(decl.initializer, scope, stepSink, nestedDepth);
          if (isExported && isTopLevel) {
            exportsList.push({ exported: varName, local: varName, kind: "data", line: np.line });
          }
          continue;
        }

        scope.bindings.set(varName, { kind: "local_var", line: np.line });
        const beforeCalls = stepSink.length;
        scanExpression(decl.initializer, scope, stepSink, nestedDepth);
        if (isTopLevel && stepSink.length > beforeCalls) hasTopLevelEffects = true;
        if (isTopLevel) {
          topLevelVars.set(varName, {
            id: `data:${fileRel}:${varName}@L${np.line}`,
            name: varName,
            line: np.line,
            endLine: endLineOf(decl),
            signature: `${kw} ${varName} = ${nodeText(decl.initializer, 48)}`,
          });
          if (isExported) {
            exportsList.push({ exported: varName, local: varName, kind: "data", line: np.line });
          }
        }
        continue;
      }

      scope.bindings.set(varName, { kind: "local_var", line: np.line });
    }
  }

  function tryHandleCjsExportExpr(expr, scope, stepSink, nestedDepth) {
    if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
    const lhs = expr.left;
    let exportName = null;
    if (ts.isPropertyAccessExpression(lhs)) {
      if (ts.isIdentifier(lhs.expression) && lhs.expression.text === "module" && lhs.name.text === "exports") {
        exportName = "default";
      } else if (ts.isIdentifier(lhs.expression) && lhs.expression.text === "exports") {
        exportName = lhs.name.text;
      } else if (
        ts.isPropertyAccessExpression(lhs.expression) &&
        ts.isIdentifier(lhs.expression.expression) &&
        lhs.expression.expression.text === "module" &&
        lhs.expression.name.text === "exports"
      ) {
        exportName = lhs.name.text;
      }
    } else if (
      ts.isElementAccessExpression(lhs) &&
      ((ts.isIdentifier(lhs.expression) && lhs.expression.text === "exports") ||
        (ts.isPropertyAccessExpression(lhs.expression) && lhs.expression.name.text === "exports"))
    ) {
      hasDynamicExports = true;
      return false;
    }

    if (!exportName) return false;
    const lp = posOf(lhs);
    const rhs = unwrapExpr(expr.right);

    if (exportName === "default" && rhs && ts.isObjectLiteralExpression(rhs)) {
      for (const prop of rhs.properties || []) {
        const pp = posOf(prop);
        const propName = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? prop.name.text : null;
        if (!propName) continue;
        if (ts.isMethodDeclaration(prop) && prop.body) {
          const { params, boundNames } = parseParams(prop.parameters);
          const isAsync = hasModifier(ts, prop, ts.SyntaxKind.AsyncKeyword);
          const fnDef = addDef({
            id: `fn:${fileRel}:${propName}@L${pp.line}`,
            file: fileRel,
            kind: "function",
            name: propName,
            qualname: propName,
            line: pp.line,
            endLine: endLineOf(prop),
            selectionColumn: pp.column,
            isAsync,
            params,
            signature: `${isAsync ? "async " : ""}${propName}(${params.map((pm) => pm.name).join(", ")})`,
            steps: [],
            returns: [],
          });
          if (fnDef) {
            exportsList.push({ exported: propName, local: propName, defId: fnDef.id, kind: "function", line: pp.line });
            const fnScope = makeScope(scope, fnDef, null);
            for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
            scanBlockOrExprBody(prop.body, fnScope, fnDef.steps, nestedDepth + 1);
          }
        } else if (ts.isPropertyAssignment(prop)) {
          const init = unwrapExpr(prop.initializer);
          if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
            const { params, boundNames } = parseParams(init.parameters);
            const isAsync = hasModifier(ts, init, ts.SyntaxKind.AsyncKeyword);
            const fnDef = addDef({
              id: `fn:${fileRel}:${propName}@L${pp.line}`,
              file: fileRel,
              kind: "function",
              name: propName,
              qualname: propName,
              line: pp.line,
              endLine: endLineOf(init),
              selectionColumn: pp.column,
              isAsync,
              params,
              signature: `${isAsync ? "async " : ""}${propName}(${params.map((pm) => pm.name).join(", ")})`,
              steps: [],
              returns: [],
            });
            if (fnDef) {
              exportsList.push({ exported: propName, local: propName, defId: fnDef.id, kind: "function", line: pp.line });
              const fnScope = makeScope(scope, fnDef, null);
              for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
              scanBlockOrExprBody(init.body, fnScope, fnDef.steps, nestedDepth + 1);
            }
          } else if (init && ts.isIdentifier(init)) {
            exportsList.push({ exported: propName, local: init.text, kind: "ref", line: pp.line });
          } else {
            exportsList.push({ exported: propName, local: propName, kind: "data", line: pp.line });
            scanExpression(prop.initializer, scope, stepSink, nestedDepth);
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          exportsList.push({ exported: propName, local: propName, kind: "ref", line: pp.line });
        }
      }
      return true;
    }

    if (rhs && (ts.isArrowFunction(rhs) || ts.isFunctionExpression(rhs))) {
      const { params, boundNames } = parseParams(rhs.parameters);
      const isAsync = hasModifier(ts, rhs, ts.SyntaxKind.AsyncKeyword);
      const fnDef = addDef({
        id: `fn:${fileRel}:${exportName}@L${lp.line}`,
        file: fileRel,
        kind: "function",
        name: exportName,
        qualname: exportName,
        line: lp.line,
        endLine: endLineOf(rhs),
        selectionColumn: lp.column,
        isAsync,
        params,
        signature: `${isAsync ? "async " : ""}${exportName}(${params.map((pm) => pm.name).join(", ")})`,
        steps: [],
        returns: [],
      });
      if (fnDef) {
        exportsList.push({ exported: exportName, local: exportName, defId: fnDef.id, kind: "function", line: lp.line });
        const fnScope = makeScope(scope, fnDef, null);
        for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
        scanBlockOrExprBody(rhs.body, fnScope, fnDef.steps, nestedDepth + 1);
      }
      return true;
    }

    if (rhs && ts.isIdentifier(rhs)) {
      exportsList.push({ exported: exportName, local: rhs.text, kind: "ref", line: lp.line });
    } else {
      exportsList.push({ exported: exportName, local: exportName, kind: "data", line: lp.line });
      scanExpression(expr.right, scope, stepSink, nestedDepth);
    }
    return true;
  }

  function scanStatement(stmt, scope, stepSink, nestedDepth = 0, nsPrefix = "") {
    if (!stmt || astNodesCapped || !tickVisit()) return;
    const isTopLevel = nestedDepth === 0;
    const p = posOf(stmt);
    const isExported = hasModifier(ts, stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(ts, stmt, ts.SyntaxKind.DefaultKeyword);
    const isDeclare = hasModifier(ts, stmt, ts.SyntaxKind.DeclareKeyword);

    // Block
    if (ts.isBlock(stmt)) {
      const innerScope = makeScope(scope, scope.ownerDef, scope.classDef);
      for (const s of stmt.statements || []) scanStatement(s, innerScope, stepSink, nestedDepth, nsPrefix);
      return;
    }

    // ImportDeclaration (handles `import type`, inline `type`, default, namespace, named)
    if (ts.isImportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      const clauseIsTypeOnly = Boolean(clause && (clause.isTypeOnly || (clause.phaseModifier === ts.SyntaxKind.TypeKeyword)));
      const bindings = [];
      if (clause) {
        if (clause.name) {
          const np = posOf(clause.name);
          bindings.push({ local: clause.name.text, imported: "default", kind: "default", isTypeOnly: clauseIsTypeOnly, line: np.line });
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            const np = posOf(clause.namedBindings.name);
            bindings.push({ local: clause.namedBindings.name.text, imported: "*", kind: "namespace", isTypeOnly: clauseIsTypeOnly, line: np.line });
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements || []) {
              const ep = posOf(el.name);
              const specTypeOnly = clauseIsTypeOnly || Boolean(el.isTypeOnly);
              const orig = el.propertyName ? el.propertyName.text : el.name.text;
              bindings.push({ local: el.name.text, imported: orig, kind: "named", isTypeOnly: specTypeOnly, line: ep.line });
            }
          }
        }
      }
      const allTypeOnly = bindings.length > 0 && bindings.every((b) => b.isTypeOnly);
      const impId = recordImportStatement(spec, "esm", bindings, p.line, p.column, allTypeOnly);
      for (const b of bindings) {
        scope.bindings.set(b.local, {
          kind: b.kind === "namespace" ? "ns_import" : "import",
          importId: impId,
          rawSpec: spec,
          importedName: b.imported,
          isTypeOnly: Boolean(b.isTypeOnly),
          line: b.line,
        });
      }
      return;
    }

    // TS `import x = require("./mod")`
    if (ts.isImportEqualsDeclaration(stmt)) {
      if (stmt.moduleReference && ts.isExternalModuleReference(stmt.moduleReference) && ts.isStringLiteralLike(stmt.moduleReference.expression)) {
        const spec = stmt.moduleReference.expression.text;
        const np = posOf(stmt.name);
        const isTypeOnly = Boolean(stmt.isTypeOnly);
        const impId = recordImportStatement(
          spec,
          "cjs",
          [{ local: stmt.name.text, imported: "*", kind: "namespace", isTypeOnly, line: np.line }],
          p.line,
          p.column,
          isTypeOnly
        );
        scope.bindings.set(stmt.name.text, {
          kind: "ns_import",
          importId: impId,
          rawSpec: spec,
          importedName: "*",
          isTypeOnly,
          line: np.line,
        });
      }
      return;
    }

    // ExportDeclaration (`export { ... } from "..."`, `export * from "..."`, `export type ...`)
    if (ts.isExportDeclaration(stmt)) {
      const sourceSpec = stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : null;
      const stmtTypeOnly = Boolean(stmt.isTypeOnly);
      let impId = null;
      if (sourceSpec) {
        impId = recordImportStatement(sourceSpec, "reexport", [], p.line, p.column, stmtTypeOnly);
      }
      if (!stmt.exportClause) {
        exportsList.push({
          exported: "*",
          local: "*",
          fromSpec: sourceSpec,
          importId: impId,
          kind: "reexport",
          isTypeOnly: stmtTypeOnly,
          line: p.line,
        });
      } else if (ts.isNamespaceExport(stmt.exportClause)) {
        exportsList.push({
          exported: stmt.exportClause.name.text,
          local: "*",
          fromSpec: sourceSpec,
          importId: impId,
          kind: "reexport",
          isTypeOnly: stmtTypeOnly,
          line: p.line,
        });
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements || []) {
          const ep = posOf(el);
          const orig = el.propertyName ? el.propertyName.text : el.name.text;
          const isTypeOnly = stmtTypeOnly || Boolean(el.isTypeOnly);
          exportsList.push({
            exported: el.name.text,
            local: orig,
            fromSpec: sourceSpec,
            importId: impId,
            kind: sourceSpec ? "reexport" : "ref",
            isTypeOnly,
            line: ep.line,
          });
        }
      }
      return;
    }

    // ExportAssignment (`export default ...` or `export = ...`)
    if (ts.isExportAssignment(stmt)) {
      const exportKey = stmt.isExportEquals ? "=" : "default";
      const rhs = unwrapExpr(stmt.expression);
      if (rhs && (ts.isArrowFunction(rhs) || ts.isFunctionExpression(rhs))) {
        const isAsync = hasModifier(ts, rhs, ts.SyntaxKind.AsyncKeyword);
        const { params, boundNames } = parseParams(rhs.parameters);
        const fnName = rhs.name ? rhs.name.text : exportKey === "=" ? "export_equals" : "default";
        const fnDef = addDef({
          id: `fn:${fileRel}:${fnName}@L${p.line}`,
          file: fileRel,
          kind: "function",
          name: fnName,
          qualname: fnName,
          line: p.line,
          endLine: endLineOf(rhs),
          selectionColumn: posOf(rhs).column,
          isAsync,
          params,
          signature: `${isAsync ? "async " : ""}${fnName}(${params.map((pm) => pm.name).join(", ")})`,
          steps: [],
          returns: [],
        });
        if (fnDef) {
          exportsList.push({ exported: exportKey === "=" ? "default" : "default", local: fnName, defId: fnDef.id, kind: "function", line: p.line });
          const fnScope = makeScope(scope, fnDef, null);
          for (const bn of boundNames) fnScope.bindings.set(bn, { kind: "param" });
          scanBlockOrExprBody(rhs.body, fnScope, fnDef.steps, nestedDepth + 1);
        }
      } else if (rhs && ts.isIdentifier(rhs)) {
        exportsList.push({ exported: "default", local: rhs.text, kind: "ref", line: p.line });
      } else {
        exportsList.push({ exported: "default", local: nodeText(stmt.expression, 32), kind: "value", line: p.line });
        scanExpression(stmt.expression, scope, stepSink, nestedDepth);
      }
      return;
    }

    // TypeScript Interface
    if (ts.isInterfaceDeclaration(stmt)) {
      const iName = stmt.name.text;
      const qual = nsPrefix ? `${nsPrefix}.${iName}` : iName;
      const typeParams = extractTypeParams(stmt);
      const extendsTypes = [];
      for (const h of stmt.heritageClauses || []) {
        for (const t of h.types || []) extendsTypes.push(nodeText(t.expression, 40));
      }
      const iDef = addDef({
        id: `iface:${fileRel}:${qual}@L${p.line}`,
        file: fileRel,
        kind: "interface",
        name: iName,
        qualname: qual,
        line: p.line,
        endLine: endLineOf(stmt),
        selectionColumn: posOf(stmt.name).column,
        isDeclaration: true,
        isTypeDeclaration: true,
        typeParams,
        extendsTypes: extendsTypes.length > 0 ? extendsTypes : undefined,
        signature: `interface ${qual}${formatTypeParamsSuffix(typeParams)}${extendsTypes.length > 0 ? ` extends ${extendsTypes.join(", ")}` : ""}`,
        steps: [],
      });
      if (iDef && isExported && isTopLevel) {
        exportsList.push({ exported: iName, local: iName, defId: iDef.id, kind: "interface", isTypeOnly: true, line: p.line });
      }
      return;
    }

    // TypeScript Type Alias
    if (ts.isTypeAliasDeclaration(stmt)) {
      const tName = stmt.name.text;
      const qual = nsPrefix ? `${nsPrefix}.${tName}` : tName;
      const typeParams = extractTypeParams(stmt);
      const tDef = addDef({
        id: `type:${fileRel}:${qual}@L${p.line}`,
        file: fileRel,
        kind: "type_alias",
        name: tName,
        qualname: qual,
        line: p.line,
        endLine: endLineOf(stmt),
        selectionColumn: posOf(stmt.name).column,
        isDeclaration: true,
        isTypeDeclaration: true,
        typeParams,
        signature: `type ${qual}${formatTypeParamsSuffix(typeParams)} = ${nodeText(stmt.type, 44)}`,
        steps: [],
      });
      if (tDef && isExported && isTopLevel) {
        exportsList.push({ exported: tName, local: tName, defId: tDef.id, kind: "type_alias", isTypeOnly: true, line: p.line });
      }
      return;
    }

    // TypeScript Enum
    if (ts.isEnumDeclaration(stmt)) {
      const eName = stmt.name.text;
      const qual = nsPrefix ? `${nsPrefix}.${eName}` : eName;
      const isConst = hasModifier(ts, stmt, ts.SyntaxKind.ConstKeyword);
      const ambient = isDeclare || isDts;
      const eDef = addDef({
        id: `enum:${fileRel}:${qual}@L${p.line}`,
        file: fileRel,
        kind: "enum",
        name: eName,
        qualname: qual,
        line: p.line,
        endLine: endLineOf(stmt),
        selectionColumn: posOf(stmt.name).column,
        isDeclaration: ambient,
        isTypeDeclaration: ambient,
        signature: `${ambient ? "declare " : ""}${isConst ? "const " : ""}enum ${qual}`,
        steps: [],
      });
      if (eDef) {
        scope.bindings.set(eName, { kind: "local_def", defId: eDef.id, line: eDef.line });
        if (isExported && isTopLevel) {
          exportsList.push({ exported: eName, local: eName, defId: eDef.id, kind: "enum", isTypeOnly: ambient, line: p.line });
        }
      }
      return;
    }

    // TypeScript Module / Namespace (`namespace Foo { ... }` / `declare module "..."`)
    if (ts.isModuleDeclaration(stmt)) {
      const mName = stmt.name ? (ts.isStringLiteralLike(stmt.name) ? stmt.name.text : stmt.name.text) : "module";
      const qual = nsPrefix ? `${nsPrefix}.${mName}` : mName;
      if (isDeclare || isDts) {
        addDef({
          id: `decl:${fileRel}:${qual}@L${p.line}`,
          file: fileRel,
          kind: "declaration",
          name: mName,
          qualname: qual,
          line: p.line,
          endLine: endLineOf(stmt),
          selectionColumn: stmt.name ? posOf(stmt.name).column : p.column,
          isDeclaration: true,
          signature: `declare namespace ${qual}`,
          steps: [],
        });
      }
      if (stmt.body && ts.isModuleBlock(stmt.body)) {
        const nsScope = makeScope(scope, scope.ownerDef, scope.classDef);
        for (const inner of stmt.body.statements || []) {
          scanStatement(inner, nsScope, stepSink, nestedDepth, qual);
        }
      } else if (stmt.body && ts.isModuleDeclaration(stmt.body)) {
        scanStatement(stmt.body, scope, stepSink, nestedDepth, qual);
      }
      return;
    }

    if (ts.isFunctionDeclaration(stmt)) {
      handleFunctionDecl(stmt, isExported, isDefault, scope, stepSink, nestedDepth, nsPrefix);
      return;
    }

    if (ts.isClassDeclaration(stmt)) {
      handleClassDecl(stmt, isExported, scope, stepSink, nestedDepth, isDefault, nsPrefix);
      return;
    }

    if (ts.isVariableStatement(stmt)) {
      handleVarDeclList(stmt.declarationList, isExported, isDeclare, scope, stepSink, nestedDepth);
      return;
    }

    if (ts.isIfStatement(stmt)) {
      const condText = nodeText(stmt.expression, 80);
      if (isTopLevel && (/require\s*\.\s*main\s*===?\s*module/.test(condText) || /import\s*\.\s*meta\s*\.\s*main/.test(condText))) {
        hasRequireMainGuard = true;
        mainGuardLine = p.line;
      }
      scanExpression(stmt.expression, scope, stepSink, nestedDepth);
      const arms = [];
      let curIf = stmt;
      let armLabel = `if (${condText})`;
      let armLine = p.line;
      let hasElse = false;
      while (curIf) {
        const armSteps = [];
        scanStatement(curIf.thenStatement, makeScope(scope, scope.ownerDef, scope.classDef), armSteps, nestedDepth);
        arms.push({ label: armLabel, line: armLine, steps: armSteps });
        if (!curIf.elseStatement) break;
        hasElse = true;
        const ep = posOf(curIf.elseStatement);
        if (ts.isIfStatement(curIf.elseStatement)) {
          const nextCond = nodeText(curIf.elseStatement.expression, 64);
          scanExpression(curIf.elseStatement.expression, scope, stepSink, nestedDepth);
          armLabel = `else if (${nextCond})`;
          armLine = ep.line;
          curIf = curIf.elseStatement;
        } else {
          const elseSteps = [];
          scanStatement(curIf.elseStatement, makeScope(scope, scope.ownerDef, scope.classDef), elseSteps, nestedDepth);
          arms.push({ label: "else", line: ep.line, steps: elseSteps });
          break;
        }
      }
      if (arms.some((a) => a.steps.length > 0)) {
        stepSink.push({
          kind: "branch",
          branchKind: "if",
          line: p.line,
          condition: condText,
          hasElse,
          branches: arms,
        });
      }
      return;
    }

    if (ts.isTryStatement(stmt)) {
      const arms = [];
      const trySteps = [];
      scanStatement(stmt.tryBlock, makeScope(scope, scope.ownerDef, scope.classDef), trySteps, nestedDepth);
      arms.push({ label: "try", line: p.line, steps: trySteps });
      if (stmt.catchClause) {
        const cp = posOf(stmt.catchClause);
        const catchScope = makeScope(scope, scope.ownerDef, scope.classDef);
        if (stmt.catchClause.variableDeclaration?.name) {
          for (const bn of collectBindingPatternNames(stmt.catchClause.variableDeclaration.name)) {
            catchScope.bindings.set(bn.local, { kind: "param" });
          }
        }
        const cSteps = [];
        scanStatement(stmt.catchClause.block, catchScope, cSteps, nestedDepth);
        arms.push({ label: "catch", line: cp.line, steps: cSteps });
      }
      if (stmt.finallyBlock) {
        const fp = posOf(stmt.finallyBlock);
        const fSteps = [];
        scanStatement(stmt.finallyBlock, makeScope(scope, scope.ownerDef, scope.classDef), fSteps, nestedDepth);
        arms.push({ label: "finally", line: fp.line, steps: fSteps });
      }
      if (arms.some((a) => a.steps.length > 0)) {
        stepSink.push({
          kind: "branch",
          branchKind: "try",
          line: p.line,
          condition: "try / catch",
          hasElse: arms.length > 1,
          branches: arms,
        });
      }
      return;
    }

    if (ts.isReturnStatement(stmt)) {
      const exprText = stmt.expression ? nodeText(stmt.expression, 64) : "";
      if (scope.ownerDef && Array.isArray(scope.ownerDef.returns)) {
        scope.ownerDef.returns.push({ line: p.line, expr: exprText || "undefined", inBranch: false });
      }
      if (stmt.expression) {
        scanExpression(stmt.expression, scope, stepSink, nestedDepth);
        stepSink.push({ kind: "return", line: p.line, endLine: endLineOf(stmt), expr: exprText });
      }
      return;
    }

    if (ts.isForStatement(stmt) || ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) {
      const loopScope = makeScope(scope, scope.ownerDef, scope.classDef);
      if (ts.isForStatement(stmt)) {
        if (stmt.initializer) {
          if (ts.isVariableDeclarationList(stmt.initializer)) {
            handleVarDeclList(stmt.initializer, false, false, loopScope, stepSink, nestedDepth + 1);
          } else {
            scanExpression(stmt.initializer, loopScope, stepSink, nestedDepth);
          }
        }
        if (stmt.condition) scanExpression(stmt.condition, loopScope, stepSink, nestedDepth);
        if (stmt.incrementor) scanExpression(stmt.incrementor, loopScope, stepSink, nestedDepth);
      } else {
        if (ts.isVariableDeclarationList(stmt.initializer)) {
          for (const d of stmt.initializer.declarations || []) {
            for (const bn of collectBindingPatternNames(d.name)) {
              loopScope.bindings.set(bn.local, { kind: "local_var", line: bn.line });
            }
          }
        }
        if (stmt.expression) scanExpression(stmt.expression, loopScope, stepSink, nestedDepth);
      }
      scanStatement(stmt.statement, loopScope, stepSink, nestedDepth);
      return;
    }

    if (ts.isWhileStatement(stmt) || ts.isDoStatement(stmt)) {
      scanExpression(stmt.expression, scope, stepSink, nestedDepth);
      scanStatement(stmt.statement, makeScope(scope, scope.ownerDef, scope.classDef), stepSink, nestedDepth);
      return;
    }

    if (ts.isSwitchStatement(stmt)) {
      scanExpression(stmt.expression, scope, stepSink, nestedDepth);
      for (const cl of stmt.caseBlock?.clauses || []) {
        if (cl.expression) scanExpression(cl.expression, scope, stepSink, nestedDepth);
        const cScope = makeScope(scope, scope.ownerDef, scope.classDef);
        for (const s of cl.statements || []) scanStatement(s, cScope, stepSink, nestedDepth);
      }
      return;
    }

    if (ts.isExpressionStatement(stmt)) {
      if (isTopLevel && tryHandleCjsExportExpr(stmt.expression, scope, stepSink, nestedDepth)) {
        return;
      }
      if (ts.isBinaryExpression(stmt.expression) && stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(stmt.expression.left)) {
        const beforeCalls = stepSink.length;
        scanExpression(stmt.expression.right, scope, stepSink, nestedDepth);
        scope.bindings.set(stmt.expression.left.text, { kind: "local_var", line: p.line });
        if (isTopLevel && stepSink.length > beforeCalls) hasTopLevelEffects = true;
        return;
      }
      const beforeCalls = stepSink.length;
      scanExpression(stmt.expression, scope, stepSink, nestedDepth);
      if (isTopLevel && stepSink.length > beforeCalls) hasTopLevelEffects = true;
      return;
    }

    // Other statements (throw, etc.)
    ts.forEachChild(stmt, (child) => {
      if (astNodesCapped || (ts.isTypeNode && ts.isTypeNode(child))) return;
      if (ts.isStatement(child)) scanStatement(child, scope, stepSink, nestedDepth);
      else scanExpression(child, scope, stepSink, nestedDepth);
    });
  }

  const rootScope = makeScope(null, null, null);
  for (const stmt of sf.statements || []) {
    if (astNodesCapped) break;
    scanStatement(stmt, rootScope, topLevelCalls, 0);
  }

  // Remaining bodyless overload signatures (e.g. without matched implementation) -> record as declaration
  for (const [ovKey, list] of pendingOverloads.entries()) {
    const fnName = ovKey.split("::").pop();
    const first = list[0];
    if (first && fnName) {
      addDef({
        id: `decl:${fileRel}:${fnName}@L${first.line}`,
        file: fileRel,
        kind: "declaration",
        name: fnName,
        qualname: fnName,
        line: first.line,
        endLine: first.line,
        selectionColumn: 1,
        isDeclaration: true,
        overloads: list,
        overloadCount: list.length,
        signature: first.signature,
        steps: [],
      });
    }
  }

  // Resolve local ref exports to actual defIds or re-exports
  for (const exp of exportsList) {
    if (!exp.defId && exp.local && rootScope.bindings.has(exp.local)) {
      const b = rootScope.bindings.get(exp.local);
      if (b.kind === "local_def" && b.defId) {
        exp.defId = b.defId;
      } else if ((b.kind === "import" || b.kind === "ns_import") && !exp.fromSpec) {
        exp.fromSpec = b.rawSpec;
        exp.importedName = b.importedName;
        exp.importId = b.importId;
        exp.kind = "reexport";
        if (b.isTypeOnly) exp.isTypeOnly = true;
      }
    }
  }

  return {
    file: fileRel,
    lineCount,
    tokensCapped: astNodesCapped,
    defsTruncated,
    parseError,
    imports,
    exports: exportsList,
    defs,
    defsById,
    topLevelCalls,
    topLevelVars: Array.from(topLevelVars.values()),
    topLevelBindings: rootScope.bindings,
    hasTopLevelEffects,
    hasRequireMainGuard,
    mainGuardLine,
    hasDynamicExports,
    usedTypeScriptAst: true,
  };
}

module.exports = {
  loadTypeScriptCompiler,
  parseWithTypeScriptAst,
};
