const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");
const { isTypeDeclarationFile } = require("./languageRouter");
const { nodeStaticValues } = require("./nodeStaticEvidence");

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
  const webNavRefs = [];
  const domEvents = [];
  const domSelectorHelpers = new Map();
  const httpWrapperClasses = new Map();
  const wrapperHttpCalls = [];
  const servedMounts = [];
  let valueEvidence = null;
  const getValueEvidence = () => {
    if (parseError || astNodesCapped) return null;
    if (!valueEvidence) {
      const bindings = lexicalBindings(ts, fileRel, text, sf, true);
      valueEvidence = {
        ...nodeStaticValues(ts, sf, bindings),
        isUnbound: (identifier) => bindings.declaration(identifier, false) === undefined,
      };
    }
    return valueEvidence;
  };
  let joinsRuntimePath = false;
  let readsFiles = false;
  const handledStaticMountExprs = new WeakSet();
  const integrationRefs = {
    routes: [],
    routerMounts: [],
    serverListens: [],
    httpRequests: [],
    subprocesses: [],
    nativeLoads: [],
  };
  const routerMountPrefixes = new Map();
  const ambiguousRouterMountVars = new Set();
  const createServerTargets = new Map();
  const fileDirPosix = path.posix.dirname(String(fileRel || "").replace(/\\/g, "/")) === "."
    ? ""
    : path.posix.dirname(String(fileRel || "").replace(/\\/g, "/"));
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

  function extractStaticString(node) {
    const u = unwrapExpr(node);
    if (!u) return null;
    if (ts.isStringLiteralLike(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
      return u.text;
    }
    return null;
  }

  function provenString(node) {
    const lit = extractStaticString(node);
    if (lit !== null) return lit;
    const value = getValueEvidence()?.valueOf(node);
    return typeof value === "string" ? value : null;
  }

  function extractUrlPattern(node) {
    const lit = extractStaticString(node);
    if (lit !== null) return lit;
    const u = unwrapExpr(node);
    if (!u || !ts.isTemplateExpression(u)) return null;
    const head = String(u.head?.text || "");
    if (!head.startsWith("/") && !/^https?:\/\/[^/\s]+/i.test(head)) return null;
    let out = head;
    for (const sp of u.templateSpans || []) {
      // Query values never change the route.
      if (out.includes("?")) return out.split("?", 1)[0];
      const spLit = String(sp.literal?.text || "");
      const prevSlash = out.endsWith("/");
      const nextSlashOrEnd = spLit === "" || spLit.startsWith("/") || spLit.startsWith("?");
      if (!prevSlash || !nextSlashOrEnd) return null;
      out += `{param}${spLit}`;
    }
    return out;
  }

  // Literal constructor arguments by position. null marks a runtime value.
  function literalArgs(newExpr) {
    const args = newExpr.arguments || [];
    return args.some((a) => ts.isSpreadElement(a)) ? null : args.slice(0, 8).map((a) => extractStaticString(a));
  }

  // The HTTP method set by a fetch init argument. A missing init means GET.
  function initMethodOf(node, params) {
    if (!node) return { fixedMethod: "GET" };
    const init = unwrapExpr(node);
    if (init && ts.isIdentifier(init)) {
      const idx = params.indexOf(init.text);
      return idx === -1 ? null : { initParamIdx: idx };
    }
    if (!init || !ts.isObjectLiteralExpression(init)) return null;
    let out = { fixedMethod: "GET" };
    for (const prop of init.properties || []) {
      if (ts.isSpreadAssignment(prop)) {
        const from = unwrapExpr(prop.expression);
        const idx = from && ts.isIdentifier(from) ? params.indexOf(from.text) : -1;
        out = idx === -1 ? null : { initParamIdx: idx };
      } else if (!prop.name || ts.isComputedPropertyName(prop.name)) {
        out = null;
      } else if (prop.name.text === "method") {
        const value = ts.isShorthandPropertyAssignment(prop) ? prop.name : ts.isPropertyAssignment(prop) ? unwrapExpr(prop.initializer) : null;
        const lit = value ? extractStaticString(value) : null;
        const idx = value && ts.isIdentifier(value) ? params.indexOf(value.text) : -1;
        out = lit && /^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/i.test(lit)
          ? { fixedMethod: lit.toUpperCase() }
          : idx !== -1 ? { methodParamIdx: idx } : null;
      }
    }
    return out;
  }

  // Where a wrapper's base-URL field comes from: one constructor parameter, one literal, or unknown.
  function wrapperBaseField(clsNode, fieldName) {
    const unknown = { paramIdx: -1, value: null };
    const ctor = (clsNode.members || []).find((m) => ts.isConstructorDeclaration(m) && m.body);
    const paramSource = (name) => {
      const idx = (ctor?.parameters || []).findIndex((p) => ts.isIdentifier(p.name) && p.name.text === name);
      const def = idx === -1 ? null : ctor.parameters[idx].initializer;
      return idx === -1 ? null : { paramIdx: idx, value: def ? extractStaticString(def) : null };
    };
    const sources = [];
    for (const m of clsNode.members || []) {
      if (ts.isPropertyDeclaration(m) && m.name?.text === fieldName && m.initializer) {
        sources.push({ paramIdx: -1, value: extractStaticString(m.initializer) });
      }
    }
    if ((ctor?.parameters || []).some((p) => p.modifiers?.length && ts.isIdentifier(p.name) && p.name.text === fieldName)) {
      sources.push(paramSource(fieldName));
    }
    const visit = (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const lhs = unwrapExpr(n.left);
        if (lhs && ts.isPropertyAccessExpression(lhs) && lhs.expression.kind === ts.SyntaxKind.ThisKeyword && lhs.name.text === fieldName) {
          const rhs = unwrapExpr(n.right);
          const plain = n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.parent?.parent?.parent === ctor;
          sources.push(!plain ? unknown : rhs && ts.isIdentifier(rhs)
            ? paramSource(rhs.text) || unknown
            : { paramIdx: -1, value: extractStaticString(rhs) });
        }
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(clsNode, visit);
    return sources.length === 1 ? sources[0] : unknown;
  }

  function analyzeClassHttpWrappers(clsNode, clsScope) {
    const fieldInstances = new Map();
    const fieldBaseDefaults = new Map();
    const methodBodies = new Map();
    const ctorParamDefaults = new Map();

    // Find constructor defaults and `this.<field> = new Cls(args)` assignments
    for (const member of clsNode.members || []) {
      if (ts.isPropertyDeclaration(member) && member.name && ts.isIdentifier(member.name) && member.initializer) {
        const initU = unwrapExpr(member.initializer);
        const fLit = extractStaticString(initU);
        if (fLit !== null) fieldBaseDefaults.set(member.name.text, fLit);
        if (initU && ts.isNewExpression(initU)) {
          const ch = extractMemberChain(initU.expression);
          if (ch.parts.length === 1) {
            const rb = resolveInScope(clsScope, ch.parts[0]);
            const a0 = (initU.arguments || [])[0];
            const bUrl = a0 ? extractStaticString(a0) : "";
            fieldInstances.set(member.name.text, {
              className: ch.parts[0],
              importId: rb?.kind === "import" ? rb.importId : null,
              importedName: rb?.kind === "import" ? rb.importedName : null,
              baseUrl: bUrl,
              ctorArgs: literalArgs(initU),
            });
          }
        }
      } else if (ts.isConstructorDeclaration(member) && member.body) {
        for (const prm of member.parameters || []) {
          if (ts.isIdentifier(prm.name)) {
            const dVal = prm.initializer ? extractStaticString(prm.initializer) : null;
            if (dVal !== null) ctorParamDefaults.set(prm.name.text, dVal);
            else ctorParamDefaults.set(prm.name.text, null);
          }
        }
        const scanCtor = (st) => {
          if (!st) return;
          if (
            ts.isExpressionStatement(st) &&
            ts.isBinaryExpression(st.expression) &&
            st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
          ) {
            const lhs = unwrapExpr(st.expression.left);
            const rhs = unwrapExpr(st.expression.right);
            if (
              lhs &&
              ts.isPropertyAccessExpression(lhs) &&
              lhs.expression.kind === ts.SyntaxKind.ThisKeyword
            ) {
              const fName = lhs.name.text;
              if (rhs && ts.isIdentifier(rhs) && ctorParamDefaults.has(rhs.text)) {
                const dv = ctorParamDefaults.get(rhs.text);
                if (dv !== null) fieldBaseDefaults.set(fName, dv);
              } else if (rhs && ts.isNewExpression(rhs)) {
                const ch = extractMemberChain(rhs.expression);
                if (ch.parts.length === 1) {
                  const rb = resolveInScope(clsScope, ch.parts[0]);
                  let bUrl = null;
                  const args = rhs.arguments || [];
                  if (args.length === 0) {
                    bUrl = "";
                  } else {
                    const a0 = unwrapExpr(args[0]);
                    const sLit = extractStaticString(a0);
                    if (sLit !== null) bUrl = sLit;
                    else if (a0 && ts.isIdentifier(a0) && ctorParamDefaults.has(a0.text)) {
                      bUrl = ctorParamDefaults.get(a0.text);
                    }
                  }
                  const ctorArgs = literalArgs(rhs);
                  if (ctorArgs?.length && ctorArgs[0] === null) ctorArgs[0] = bUrl;
                  fieldInstances.set(fName, {
                    className: ch.parts[0],
                    importId: rb?.kind === "import" ? rb.importId : null,
                    importedName: rb?.kind === "import" ? rb.importedName : null,
                    baseUrl: bUrl,
                    ctorArgs,
                  });
                }
              }
            }
          }
        };
        for (const st of member.body.statements || []) scanCtor(st);
      } else if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name) && member.body) {
        methodBodies.set(member.name.text, member);
      }
    }

    const validMethods = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);
    const wrappers = new Map();

    // Helper: check if helper method returns template starting with `this.<field>` and containing param0
    const isUrlBuilderMethod = (mName, pParamName) => {
      const mNode = methodBodies.get(mName);
      if (!mNode || !mNode.body || !mNode.parameters?.length) return false;
      const mp0 = ts.isIdentifier(mNode.parameters[0].name) ? mNode.parameters[0].name.text : null;
      if (!mp0) return false;
      const txt = mNode.body.getText(sf);
      return txt.includes(`this.`) && txt.includes(mp0);
    };

    // Pass 1: find direct fetch(...) wrappers in class methods
    for (const [mName, mNode] of methodBodies.entries()) {
      const params = (mNode.parameters || []).map((pm) => (ts.isIdentifier(pm.name) ? pm.name.text : null));
      let detected = null;
      const walk = (n) => {
        if (!n || detected) return;
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "fetch" && (n.arguments || []).length >= 1 &&
            getValueEvidence()?.isUnbound(n.expression) !== false) {
          const urlArg = unwrapExpr(n.arguments[0]);
          const initArg = n.arguments.length >= 2 ? unwrapExpr(n.arguments[1]) : null;
          // Inline template: exactly one `this` field followed by one path parameter.
          const spans = urlArg && ts.isTemplateExpression(urlArg) && urlArg.head.text === "" ? urlArg.templateSpans : [];
          if (spans.length === 2 && spans.every((s) => s.literal.text === "")) {
            const baseExpr = unwrapExpr(spans[0].expression);
            const pathExpr = unwrapExpr(spans[1].expression);
            const idx = pathExpr && ts.isIdentifier(pathExpr) ? params.indexOf(pathExpr.text) : -1;
            const verb = initMethodOf(n.arguments[1], params);
            if (idx !== -1 && verb && baseExpr && ts.isPropertyAccessExpression(baseExpr) &&
                baseExpr.expression.kind === ts.SyntaxKind.ThisKeyword) {
              detected = {
                pathParamIdx: idx, methodParamIdx: -1, fixedMethod: null, ...verb,
                base: wrapperBaseField(clsNode, baseExpr.name.text),
              };
              return;
            }
          }
          let pathParamIdx = -1;
          if (urlArg && ts.isIdentifier(urlArg)) {
            pathParamIdx = params.indexOf(urlArg.text);
          } else if (
            urlArg &&
            ts.isCallExpression(urlArg) &&
            ts.isPropertyAccessExpression(urlArg.expression) &&
            urlArg.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
            (urlArg.arguments || []).length >= 1
          ) {
            const p0 = unwrapExpr(urlArg.arguments[0]);
            if (p0 && ts.isIdentifier(p0) && isUrlBuilderMethod(urlArg.expression.name.text, p0.text)) {
              pathParamIdx = params.indexOf(p0.text);
            }
          }
          if (pathParamIdx !== -1 && initArg && ts.isObjectLiteralExpression(initArg)) {
            let fixedMethod = null;
            let methodParamIdx = -1;
            for (const prop of initArg.properties || []) {
              if (ts.isShorthandPropertyAssignment(prop) && prop.name?.text === "method") {
                methodParamIdx = params.indexOf("method");
              } else if (ts.isPropertyAssignment(prop) && prop.name && (prop.name.text || prop.name.value) === "method") {
                const ml = extractStaticString(prop.initializer);
                if (ml && validMethods.has(ml.toUpperCase())) fixedMethod = ml.toUpperCase();
                else if (ts.isIdentifier(unwrapExpr(prop.initializer))) {
                  methodParamIdx = params.indexOf(unwrapExpr(prop.initializer).text);
                }
              }
            }
            if (fixedMethod || methodParamIdx !== -1) {
              detected = { pathParamIdx, methodParamIdx, fixedMethod };
            }
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(mNode.body);
      if (detected) wrappers.set(mName, detected);
    }

    // Pass 2: 1-hop forwarding e.g. get(path) -> this.request("GET", path, ...)
    for (const [mName, mNode] of methodBodies.entries()) {
      if (wrappers.has(mName)) continue;
      const params = (mNode.parameters || []).map((pm) => (ts.isIdentifier(pm.name) ? pm.name.text : null));
      let forwarded = null;
      const walk = (n) => {
        if (!n || forwarded) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.expression.kind === ts.SyntaxKind.ThisKeyword
        ) {
          const targetWrap = wrappers.get(n.expression.name.text);
          if (targetWrap) {
            const cArgs = n.arguments || [];
            const pArg = cArgs[targetWrap.pathParamIdx] ? unwrapExpr(cArgs[targetWrap.pathParamIdx]) : null;
            const localPathIdx = pArg && ts.isIdentifier(pArg) ? params.indexOf(pArg.text) : -1;
            let fixedM = targetWrap.fixedMethod;
            if (!fixedM && targetWrap.methodParamIdx >= 0 && cArgs[targetWrap.methodParamIdx]) {
              const ml = extractStaticString(cArgs[targetWrap.methodParamIdx]);
              if (ml && validMethods.has(ml.toUpperCase())) fixedM = ml.toUpperCase();
            }
            const viaInit = targetWrap.initParamIdx >= 0 ? initMethodOf(cArgs[targetWrap.initParamIdx], params) : null;
            if (localPathIdx !== -1 && (fixedM || viaInit)) {
              forwarded = {
                pathParamIdx: localPathIdx, methodParamIdx: -1, fixedMethod: fixedM || null, ...viaInit,
                ...(targetWrap.base ? { base: targetWrap.base } : {}),
              };
            }
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(mNode.body);
      if (forwarded) wrappers.set(mName, forwarded);
    }

    return { fieldInstances, fieldBaseDefaults, wrappers };
  }

  function isDocumentExpr(node, scope) {
    const u = unwrapExpr(node);
    if (!u) return false;
    if (ts.isIdentifier(u) && u.text === "document" && !resolveInScope(scope, "document")) return true;
    if (
      ts.isPropertyAccessExpression(u) &&
      u.name.text === "document" &&
      ts.isIdentifier(u.expression) &&
      (u.expression.text === "window" || u.expression.text === "globalThis") &&
      !resolveInScope(scope, u.expression.text)
    ) {
      return true;
    }
    return false;
  }

  function detectDomSelectorHelperFn(paramsNodeList, bodyNode) {
    if (!bodyNode || !Array.isArray(paramsNodeList) || paramsNodeList.length < 1 || paramsNodeList.length > 2) return null;
    const p0 = paramsNodeList[0];
    if (!p0 || p0.dotDotDotToken || !ts.isIdentifier(p0.name)) return null;
    const selParam = p0.name.text;
    let parentParam = null;
    if (paramsNodeList.length === 2) {
      const p1 = paramsNodeList[1];
      if (!p1 || !ts.isIdentifier(p1.name)) return null;
      if (p1.initializer) {
        const uInit = unwrapExpr(p1.initializer);
        const isDoc =
          uInit &&
          ((ts.isIdentifier(uInit) && uInit.text === "document") ||
            (ts.isPropertyAccessExpression(uInit) &&
              uInit.name.text === "document" &&
              ts.isIdentifier(uInit.expression) &&
              (uInit.expression.text === "window" || uInit.expression.text === "globalThis")));
        if (!isDoc) return null;
      }
      parentParam = p1.name.text;
    }

    let retExpr = null;
    if (ts.isBlock(bodyNode)) {
      const stmts = (bodyNode.statements || []).filter((s) => !ts.isEmptyStatement(s));
      if (stmts.length !== 1 || !ts.isReturnStatement(stmts[0]) || !stmts[0].expression) return null;
      retExpr = unwrapExpr(stmts[0].expression);
    } else {
      retExpr = unwrapExpr(bodyNode);
    }
    if (!retExpr) return null;

    if (
      ts.isCallExpression(retExpr) &&
      ts.isPropertyAccessExpression(retExpr.expression) &&
      ts.isIdentifier(retExpr.expression.expression) &&
      retExpr.expression.expression.text === "Array" &&
      retExpr.expression.name.text === "from" &&
      (retExpr.arguments || []).length === 1
    ) {
      retExpr = unwrapExpr(retExpr.arguments[0]);
    }
    if (!retExpr || !ts.isCallExpression(retExpr) || !ts.isPropertyAccessExpression(retExpr.expression)) return null;
    const mName = retExpr.expression.name.text;
    if ((retExpr.arguments || []).length !== 1) return null;
    const arg0 = unwrapExpr(retExpr.arguments[0]);
    if (!arg0 || !ts.isIdentifier(arg0) || arg0.text !== selParam) return null;

    const recv = unwrapExpr(retExpr.expression.expression);
    const okRecv =
      recv &&
      ((ts.isIdentifier(recv) && (recv.text === "document" || (parentParam && recv.text === parentParam))) ||
        (ts.isPropertyAccessExpression(recv) &&
          recv.name.text === "document" &&
          ts.isIdentifier(recv.expression) &&
          (recv.expression.text === "window" || recv.expression.text === "globalThis")));
    if (!okRecv) return null;

    if (mName === "querySelector" || mName === "querySelectorAll") return { kind: "css_selector" };
    if (mName === "getElementById") return { kind: "id_lookup" };
    return null;
  }

  function extractDomQueryFromExpr(expr, scope) {
    const u = unwrapExpr(expr);
    if (!u || !ts.isCallExpression(u)) return null;
    const args = u.arguments || [];
    if (args.length < 1 || args.length > 2) return null;
    const rawLit = extractStaticString(args[0]);
    if (!rawLit || !rawLit.trim()) return null;
    const lit = rawLit.trim();
    const callee = unwrapExpr(u.expression);
    if (!callee) return null;

    if (ts.isPropertyAccessExpression(callee)) {
      const meth = callee.name.text;
      if ((meth === "querySelector" || meth === "querySelectorAll" || meth === "getElementById") && isDocumentExpr(callee.expression, scope)) {
        if (args.length !== 1) return null;
        if (meth === "getElementById") {
          if (!/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(lit)) return null;
          return { verifiedDirect: true, kind: "id_lookup", rawSelector: lit, selector: `#${lit}` };
        }
        return { verifiedDirect: true, kind: "css_selector", rawSelector: lit, selector: lit };
      }
      return null;
    }

    if (ts.isIdentifier(callee)) {
      if (args.length === 2 && !isDocumentExpr(args[1], scope)) return null;
      const b = resolveInScope(scope, callee.text);
      if (b && b.kind === "import" && b.importId) {
        return {
          verifiedDirect: false,
          importId: b.importId,
          importedName: b.importedName || "*",
          rawSelector: lit,
        };
      }
      if (domSelectorHelpers.has(callee.text) && (!b || b.kind === "local_def")) {
        const h = domSelectorHelpers.get(callee.text);
        const sel = h.kind === "id_lookup" ? (/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(lit) ? `#${lit}` : null) : lit;
        if (!sel) return null;
        return { verifiedDirect: true, kind: h.kind, rawSelector: lit, selector: sel, localHelper: callee.text };
      }
    }
    return null;
  }

  function addWebNavRef(kind, rawTarget, line, column, ownerDef, exprText) {
    if (webNavRefs.length >= 200) return;
    if (typeof rawTarget !== "string") return;
    const trimmed = rawTarget.trim();
    if (!trimmed) return;
    webNavRefs.push({
      kind,
      rawTarget: trimmed,
      line,
      column: column || 1,
      ownerDefId: ownerDef ? ownerDef.id : null,
      ownerQualname: ownerDef ? ownerDef.qualname : "__module__",
      expr: clipText(exprText || trimmed, 80),
    });
  }

  function addServedMount(fsDir, urlPrefix, line, column, source, appVar = null) {
    if (servedMounts.length >= 64) return;
    if (fsDir === null || fsDir === undefined) return;
    const cleanPrefix = typeof urlPrefix === "string" && urlPrefix.trim() ? urlPrefix.trim() : "/";
    servedMounts.push({ fsDir, urlPrefix: cleanPrefix, line, column: column || 1, source, ...(appVar ? { appVar } : {}) });
  }

  function extractStaticInt(node) {
    const u = unwrapExpr(node);
    if (u && ts.isNumericLiteral(u)) {
      const n = Number(u.text);
      return Number.isInteger(n) ? n : null;
    }
    return null;
  }

  function joinRoutePrefix(prefix, subRoute) {
    const p = String(prefix || "").trim().replace(/\/+$/, "");
    let r = String(subRoute || "").trim();
    if (!r.startsWith("/")) r = `/${r}`;
    if (!p || p === "/") return r;
    return r === "/" ? p : `${p}${r}`;
  }

  function hasHandlerSseEvidence(fnNode) {
    if (!fnNode) return false;
    let found = false;
    const visit = (n) => {
      if (found || !n) return;
      if (ts.isStringLiteralLike(n) && n.text.toLowerCase().includes("text/event-stream")) {
        found = true;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(fnNode);
    return found;
  }

  function isFromModuleBinding(binding, modNames) {
    if (!binding || !["import", "ns_import"].includes(binding.kind) || binding.isTypeOnly) return false;
    return modNames.includes(String(binding.rawSpec || ""));
  }

  function extractStaticDirMountArg(expr, scope) {
    const u = unwrapExpr(expr);
    if (!u) return null;
    const lit = extractStaticString(u);
    if (lit !== null) {
      const clean = lit.replace(/\\/g, "/").trim();
      if (!clean || clean.startsWith("/") || /^[a-zA-Z]:/.test(clean) || clean.includes("\0")) return null;
      const joined = fileDirPosix ? path.posix.normalize(path.posix.join(fileDirPosix, clean)) : path.posix.normalize(clean);
      if (joined === ".." || joined.startsWith("../")) return null;
      return joined === "." ? "" : joined.replace(/\/+$/, "");
    }
    if (ts.isCallExpression(u)) {
      const chain = extractMemberChain(u.expression);
      const last = chain.parts[chain.parts.length - 1];
      if (!chain.chainedFromCall && (last === "join" || last === "resolve") && (u.arguments || []).length >= 1) {
        if (chain.parts.length === 2) {
          const b = resolveInScope(scope, chain.parts[0]);
          if (b && b.kind === "import" && b.rawSpec !== "path" && b.rawSpec !== "node:path") return null;
        }
        const arg0 = unwrapExpr(u.arguments[0]);
        const isDirname = ts.isIdentifier(arg0) && arg0.text === "__dirname" && !resolveInScope(scope, "__dirname");
        let baseSub = null;
        let startIdx = 1;
        if (isDirname) {
          baseSub = fileDirPosix;
        } else if (
          ts.isCallExpression(arg0) &&
          extractMemberChain(arg0.expression).parts.slice(-1)[0] === "dirname" &&
          arg0.arguments?.length === 1
        ) {
          const innerStr = extractStaticDirMountArg(arg0.arguments[0], scope);
          if (innerStr !== null) baseSub = innerStr;
        }
        if (baseSub !== null) {
          const parts = baseSub ? [baseSub] : [];
          for (let i = startIdx; i < u.arguments.length; i += 1) {
            const s = extractStaticString(u.arguments[i]);
            if (s === null || s.includes("\0") || /^[a-zA-Z]:/.test(s)) return null;
            const cleanSeg = s.replace(/\\/g, "/");
            if (cleanSeg.startsWith("/")) return null;
            parts.push(cleanSeg);
          }
          const joined = path.posix.normalize(parts.join("/") || ".");
          if (joined === ".." || joined.startsWith("../")) return null;
          return joined === "." ? "" : joined.replace(/\/+$/, "");
        }
      }
      if (!chain.chainedFromCall && chain.parts.length === 1 && chain.parts[0] === "fileURLToPath" && u.arguments?.length === 1) {
        return extractStaticDirMountArg(u.arguments[0], scope);
      }
    }
    if (ts.isNewExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "URL" && (u.arguments || []).length === 2) {
      const relArg = extractStaticString(u.arguments[0]);
      const baseArg = unwrapExpr(u.arguments[1]);
      const baseChain = extractMemberChain(baseArg);
      const isImportMetaUrl =
        ts.isPropertyAccessExpression(baseArg) &&
        baseArg.name.text === "url" &&
        ts.isMetaProperty(baseArg.expression);
      if (relArg !== null && (isImportMetaUrl || baseChain.parts.join(".") === "import.meta.url")) {
        const clean = relArg.replace(/\\/g, "/").trim();
        if (!clean || clean.startsWith("/") || /^[a-zA-Z]:/.test(clean) || clean.includes("\0")) return null;
        const joined = fileDirPosix ? path.posix.normalize(path.posix.join(fileDirPosix, clean)) : path.posix.normalize(clean);
        if (joined === ".." || joined.startsWith("../")) return null;
        return joined === "." ? "" : joined.replace(/\/+$/, "");
      }
    }
    return null;
  }

  function extractExpressStaticCall(expr, scope) {
    const u = unwrapExpr(expr);
    if (!u || !ts.isCallExpression(u) || (u.arguments || []).length === 0) return null;
    const ch = extractMemberChain(u.expression);
    if (ch.chainedFromCall || ch.parts.length === 0) return null;
    const full = ch.parts.join(".");
    const b0 = resolveInScope(scope, ch.parts[0]);
    const isExpressStatic =
      full === "express.static" ||
      (b0 && b0.kind === "import" && (b0.rawSpec === "express" || b0.rawSpec === "serve-static") &&
        (ch.parts.length === 1 || ch.parts[ch.parts.length - 1] === "static"));
    if (!isExpressStatic) return null;
    const fsDir = extractStaticDirMountArg(u.arguments[0], scope);
    if (fsDir === null) return null;
    return { callNode: u, fsDir };
  }

  function tryRecordNavAssignment(binExpr, scope) {
    if (!binExpr || !ts.isBinaryExpression(binExpr) || binExpr.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
    const lhsChain = extractMemberChain(binExpr.left);
    if (lhsChain.chainedFromCall || lhsChain.parts.length === 0) return false;
    const full = lhsChain.parts.join(".");
    const rootName = lhsChain.parts[0];
    if (resolveInScope(scope, rootName)) return false;
    if (
      full === "location" ||
      full === "location.href" ||
      full === "window.location" ||
      full === "window.location.href" ||
      full === "document.location" ||
      full === "document.location.href"
    ) {
      const target = extractStaticString(binExpr.right);
      if (target !== null) {
        const p = posOf(binExpr);
        addWebNavRef("location_assign", target, p.line, p.column, scope.ownerDef, nodeText(binExpr));
      }
      return true;
    }
    return false;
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
        if (/^\.{1,2}\//.test(arg0.text) && arg0.text.endsWith(".node") && integrationRefs.nativeLoads.length < 64) {
          const clean = arg0.text.replace(/\\/g, "/");
          const joined = clean.startsWith("./") || clean.startsWith("../")
            ? path.posix.normalize(fileDirPosix ? path.posix.join(fileDirPosix, clean) : clean)
            : clean;
          if (!joined.startsWith("..")) {
            integrationRefs.nativeLoads.push({
              kind: "napi",
              rawTarget: joined,
              libName: path.posix.basename(joined),
              symbols: [],
              line: p.line,
              col: p.column,
              ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
              ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
            });
          }
        }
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
        // Phase 3: new EventSource(url)
        if (
          parts.length === 1 &&
          parts[0] === "EventSource" &&
          !resolveInScope(scope, "EventSource") &&
          (expr.arguments || []).length >= 1 &&
          integrationRefs.httpRequests.length < 128
        ) {
          const urlStr = extractStaticString(expr.arguments[0]);
          if (urlStr && urlStr.trim()) {
            integrationRefs.httpRequests.push({
              kind: "sse",
              method: "GET",
              rawUrl: urlStr.trim(),
              line: p.line,
              col: p.column,
              ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
              ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
              sse: true,
              framework: "EventSource",
            });
          }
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
        if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "addEventListener" &&
          (expr.arguments || []).length >= 2 &&
          domEvents.length < 128
        ) {
          const evtName = extractStaticString(expr.arguments[0]);
          if (evtName && /^[A-Za-z][A-Za-z0-9:._-]*$/.test(evtName.trim())) {
            const recv = unwrapExpr(callee.expression);
            let domQ = extractDomQueryFromExpr(recv, scope);
            if (!domQ && recv && ts.isIdentifier(recv)) {
              const rb = resolveInScope(scope, recv.text);
              if (rb && rb.kind === "dom_query" && rb.domQuery) domQ = rb.domQuery;
            }
            if (domQ) {
              domEvents.push({
                ...domQ,
                eventName: evtName.trim(),
                line: p.line,
                column: p.column,
                ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
                ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
                queryText: nodeText(recv, 64),
              });
            }
          }
        }
        const rootBinding = chain.chainedFromCall ? null : resolveInScope(scope, rootName);

        // Scan inner receiver if chained call (e.g. `getService().run()`)
        if (chain.chainedFromCall) {
          let inner = callee;
          while (inner && ts.isPropertyAccessExpression(inner)) inner = unwrapExpr(inner.expression);
          if (inner) scanExpression(inner, scope, stepSink, nestedDepth);
          // Handle chained http.createServer(app).listen(port)
          if (parts.length === 1 && lastName === "listen" && inner && ts.isCallExpression(inner) && (expr.arguments || []).length >= 1 && integrationRefs.serverListens.length < 16) {
            const innerCh = extractMemberChain(inner.expression).parts;
            if ((innerCh.join(".") === "http.createServer" || innerCh.join(".") === "https.createServer" || innerCh.join(".") === "createServer") && (inner.arguments || []).length >= 1) {
              const appArg = unwrapExpr(inner.arguments[0]);
              if (appArg && ts.isIdentifier(appArg)) {
                let portNum = extractStaticInt(expr.arguments[0]);
                if (portNum === null && ts.isObjectLiteralExpression(unwrapExpr(expr.arguments[0]))) {
                  for (const prop of unwrapExpr(expr.arguments[0]).properties || []) {
                    if (ts.isPropertyAssignment(prop) && prop.name?.text === "port") portNum = extractStaticInt(prop.initializer);
                  }
                }
                if (portNum && portNum >= 1 && portNum <= 65535) {
                  integrationRefs.serverListens.push({ port: portNum, host: "localhost", line: p.line, appVar: appArg.text, framework: "node.listen" });
                }
              }
            }
          }
        }

        // Static navigation & served mount extraction (Phase 2)
        if (!chain.chainedFromCall && parts.length > 0) {
          const rootBindingForNav = resolveInScope(scope, rootName);
          if (!rootBindingForNav) {
            if (
              (fullTarget === "location.assign" ||
                fullTarget === "location.replace" ||
                fullTarget === "window.location.assign" ||
                fullTarget === "window.location.replace" ||
                fullTarget === "document.location.assign" ||
                fullTarget === "document.location.replace" ||
                fullTarget === "window.open" ||
                fullTarget === "globalThis.open") &&
              (expr.arguments || []).length >= 1
            ) {
              const targetStr = extractStaticString(expr.arguments[0]);
              if (targetStr !== null) {
                addWebNavRef(
                  lastName === "open" ? "window_open" : "location_assign",
                  targetStr,
                  p.line,
                  p.column,
                  scope.ownerDef,
                  nodeText(expr)
                );
              }
            } else if (
              (fullTarget === "history.pushState" ||
                fullTarget === "history.replaceState" ||
                fullTarget === "window.history.pushState" ||
                fullTarget === "window.history.replaceState") &&
              (expr.arguments || []).length >= 3
            ) {
              const targetStr = extractStaticString(expr.arguments[2]);
              if (targetStr !== null) {
                addWebNavRef("history_state", targetStr, p.line, p.column, scope.ownerDef, nodeText(expr));
              }
            }
          }

          if (
            (fullTarget === "http.createServer" || fullTarget === "https.createServer" || fullTarget === "createServer") &&
            (expr.arguments || []).length >= 1 &&
            expr.parent &&
            ts.isVariableDeclaration(expr.parent) &&
            ts.isIdentifier(expr.parent.name)
          ) {
            const appArg = unwrapExpr(expr.arguments[0]);
            if (appArg && ts.isIdentifier(appArg)) {
              createServerTargets.set(expr.parent.name.text, appArg.text);
            }
          }

          if (lastName === "use" && (expr.arguments || []).length >= 1) {
            const firstArg = expr.arguments[0];
            const prefixStr = extractStaticString(firstArg);
            const mountPrefix = prefixStr !== null && prefixStr.startsWith("/") ? prefixStr : "";
            const argStart = prefixStr !== null && prefixStr.startsWith("/") ? 1 : 0;
            for (let ai = argStart; ai < (expr.arguments || []).length; ai += 1) {
              const argN = unwrapExpr(expr.arguments[ai]);
              if (argN && ts.isIdentifier(argN)) {
                const rb = resolveInScope(scope, argN.text);
                if (integrationRefs.routerMounts.length < 64) {
                  integrationRefs.routerMounts.push({
                    appVar: rootName,
                    routerVar: argN.text,
                    prefix: mountPrefix,
                    line: p.line,
                    ...(rb && rb.kind === "import" ? { rawSpec: rb.rawSpec, importSymbol: rb.importedName || "default", importLine: rb.line } : {}),
                  });
                }
                if (routerMountPrefixes.has(argN.text) && routerMountPrefixes.get(argN.text) !== mountPrefix) {
                  ambiguousRouterMountVars.add(argN.text);
                } else if (!ambiguousRouterMountVars.has(argN.text)) {
                  routerMountPrefixes.set(argN.text, mountPrefix);
                }
              }
              const stCall = extractExpressStaticCall(expr.arguments[ai], scope);
              if (stCall) {
                handledStaticMountExprs.add(stCall.callNode);
                addServedMount(stCall.fsDir, mountPrefix || "/", p.line, p.column, "express.static", rootName);
              }
            }
          } else if (lastName === "register" && (expr.arguments || []).length >= 2) {
            const optObj = unwrapExpr(expr.arguments[1]);
            if (optObj && ts.isObjectLiteralExpression(optObj)) {
              let fsDir = null;
              let urlPrefix = "/";
              for (const prop of optObj.properties || []) {
                if (ts.isPropertyAssignment(prop) && prop.name) {
                  const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : "";
                  if (key === "root") fsDir = extractStaticDirMountArg(prop.initializer, scope);
                  else if (key === "prefix") {
                    const pfx = extractStaticString(prop.initializer);
                    if (pfx !== null) urlPrefix = pfx;
                  }
                }
              }
              if (fsDir !== null) {
                addServedMount(fsDir, urlPrefix, p.line, p.column, "fastify.static");
              }
            }
          } else if (!handledStaticMountExprs.has(expr)) {
            const stCall = extractExpressStaticCall(expr, scope);
            if (stCall) {
              addServedMount(stCall.fsDir, "/", p.line, p.column, "express.static");
            }
          }

          // Phase 3: Express/Fastify routes, listen(), fetch/axios HTTP, child_process subprocess, native addon/FFI
          const args = expr.arguments || [];
          const httpMethodsSet = new Set(["get", "post", "put", "delete", "patch", "head", "options"]);
          if (parts.length === 2 && httpMethodsSet.has(lastName.toLowerCase()) && args.length >= 2) {
            const b0 = resolveInScope(scope, rootName);
            const lastArg = unwrapExpr(args[args.length - 1]);
            const looksLikeHandler = lastArg && (ts.isArrowFunction(lastArg) || ts.isFunctionExpression(lastArg) || ts.isIdentifier(lastArg));
            const looksLikeAxios = isFromModuleBinding(b0, ["axios"]);
            let routeStr = extractStaticString(args[0]);
            if (routeStr === null && looksLikeHandler && ts.isPropertyAccessExpression(callee) &&
                getValueEvidence()?.valueOf(callee.expression)?.kind === "http-app") routeStr = provenString(args[0]);
            if (routeStr && routeStr.startsWith("/") && looksLikeHandler && !looksLikeAxios && integrationRefs.routes.length < 128) {
              const mountedPfx = ambiguousRouterMountVars.has(rootName) ? "" : routerMountPrefixes.get(rootName) || "";
              const fullRoute = joinRoutePrefix(mountedPfx, routeStr);
              integrationRefs.routes.push({
                method: lastName.toUpperCase(),
                path: fullRoute,
                line: p.line,
                col: p.column,
                ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
                ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
                sse: hasHandlerSseEvidence(lastArg),
                appVar: rootName,
                framework: "express/fastify",
              });
            }
          }
          if (parts.length === 2 && lastName === "listen" && args.length >= 1 && integrationRefs.serverListens.length < 16) {
            let portNum = extractStaticInt(args[0]);
            if (portNum === null) {
              const objArg = unwrapExpr(args[0]);
              if (objArg && ts.isObjectLiteralExpression(objArg)) {
                for (const prop of objArg.properties || []) {
                  if (ts.isPropertyAssignment(prop) && prop.name && (prop.name.text === "port")) {
                    portNum = extractStaticInt(prop.initializer);
                  }
                }
              }
            }
            if (portNum && portNum >= 1 && portNum <= 65535) {
              const resolvedAppVar = createServerTargets.get(rootName) || rootName;
              integrationRefs.serverListens.push({
                port: portNum,
                host: "localhost",
                line: p.line,
                appVar: resolvedAppVar,
                framework: "node.listen",
              });
            }
          }
          if (fullTarget === "fetch" && !resolveInScope(scope, "fetch") && args.length >= 1 && integrationRefs.httpRequests.length < 128) {
            const urlStr = provenString(args[0]);
            if (urlStr && urlStr.trim()) {
              let method = "GET";
              let methodValid = true;
              let isSse = false;
              const initArg = args.length >= 2 ? unwrapExpr(args[1]) : null;
              if (initArg && !ts.isObjectLiteralExpression(initArg)) methodValid = false;
              if (initArg && ts.isObjectLiteralExpression(initArg)) {
                for (const prop of initArg.properties || []) {
                  if ((!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) ||
                      !prop.name || ts.isComputedPropertyName(prop.name)) {
                    methodValid = false;
                    continue;
                  }
                  const k = prop.name.text || prop.name.value;
                  if (k === "method") {
                    const m = provenString(ts.isShorthandPropertyAssignment(prop) ? prop.name : prop.initializer);
                    if (m && httpMethodsSet.has(m.toLowerCase())) method = m.toUpperCase();
                    else methodValid = false;
                  } else if (k === "headers" && ts.isObjectLiteralExpression(unwrapExpr(prop.initializer))) {
                    for (const hp of unwrapExpr(prop.initializer).properties || []) {
                      if (ts.isPropertyAssignment(hp) && (hp.name?.text || hp.name?.value || "").toLowerCase() === "accept") {
                        if (extractStaticString(hp.initializer) === "text/event-stream") isSse = true;
                      }
                    }
                  }
                }
              }
              if (methodValid) {
                integrationRefs.httpRequests.push({
                  kind: isSse ? "sse" : "http",
                  method,
                  rawUrl: urlStr.trim(),
                  line: p.line,
                  col: p.column,
                  ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
                  ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
                  sse: isSse,
                  framework: "fetch",
                });
              }
            }
          } else if (parts.length === 2 && httpMethodsSet.has(lastName.toLowerCase()) && args.length >= 1 && integrationRefs.httpRequests.length < 128) {
            const b0 = resolveInScope(scope, rootName);
            if (isFromModuleBinding(b0, ["axios"])) {
              const urlStr = extractStaticString(args[0]);
              if (urlStr && urlStr.trim()) {
                integrationRefs.httpRequests.push({
                  kind: "http",
                  method: lastName.toUpperCase(),
                  rawUrl: urlStr.trim(),
                  line: p.line,
                  col: p.column,
                  ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
                  ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
                  sse: false,
                  framework: "axios",
                });
              }
            }
          }
          // Subprocess: child_process fork/spawn/execFile
          // Track HTTP wrapper calls: this.<field>.<method>(...) or <instanceVar>.<method>(...)
          if (
            wrapperHttpCalls.length < 256 &&
            ts.isPropertyAccessExpression(callee) &&
            (expr.arguments || []).length >= 1
          ) {
            const mName = callee.name.text;
            const recv = unwrapExpr(callee.expression);
            let recvInfo = null;
            if (
              recv &&
              ts.isPropertyAccessExpression(recv) &&
              recv.expression.kind === ts.SyntaxKind.ThisKeyword &&
              scope.classDef?._fieldInstances?.has(recv.name.text)
            ) {
              recvInfo = scope.classDef._fieldInstances.get(recv.name.text);
            } else if (recv && ts.isIdentifier(recv)) {
              const rb = resolveInScope(scope, recv.text);
              if (rb?.kind === "class_instance" && Array.isArray(rb.classParts) && rb.classParts.length === 1) {
                recvInfo = {
                  className: rb.classParts[0],
                  importId: rb.rootBinding?.kind === "import" ? rb.rootBinding.importId : null,
                  importedName: rb.rootBinding?.kind === "import" ? rb.rootBinding.importedName : null,
                  baseUrl: rb.baseUrl !== undefined ? rb.baseUrl : null,
                  ctorArgs: rb.ctorArgs || null,
                };
              }
            }
            if (recvInfo) {
              const argPatterns = (expr.arguments || []).slice(0, 3).map((a) => extractUrlPattern(a));
              if (argPatterns.some((pat) => pat !== null)) {
                wrapperHttpCalls.push({
                  ...recvInfo,
                  methodName: mName,
                  argPatterns,
                  argMethods: [0, 1, 2, 3].map((i) => initMethodOf((expr.arguments || [])[i], [])?.fixedMethod || null),
                  line: p.line,
                  col: p.column,
                  ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
                  ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
                });
              }
            }
          }
          // A handler that joins a runtime path onto its own root field is a static server.
          // The root resolver proves that root elsewhere. Until then it is a competing root.
          const moduleFn = parts.length === 1 && rootBinding?.kind === "import" ? rootBinding.importedName : lastName;
          if (args.length >= 2 && (moduleFn === "resolve" || moduleFn === "join") &&
              isFromModuleBinding(rootBinding, ["path", "node:path"]) && extractMemberChain(args[0]).parts[0] === "this" &&
              args.slice(1).some((a) => extractStaticString(a) === null)) joinsRuntimePath = true;
          if (["readFile", "readFileSync", "createReadStream"].includes(moduleFn) &&
              isFromModuleBinding(rootBinding, ["fs", "node:fs", "fs/promises", "node:fs/promises"])) readsFiles = true;
          if (args.length >= 1 && integrationRefs.subprocesses.length < 64) {
            const b0 = resolveInScope(scope, rootName);
            const isCpMod = isFromModuleBinding(b0, ["child_process", "node:child_process"]);
            if (isCpMod && (lastName === "spawn" || lastName === "execFile")) {
              const cmd = unwrapExpr(args[0]);
              if (cmd && ts.isCallExpression(cmd) && ts.isPropertyAccessExpression(cmd.expression) &&
                  ["join", "resolve"].includes(cmd.expression.name.text) &&
                  ts.isIdentifier(cmd.expression.expression) &&
                  isFromModuleBinding(resolveInScope(scope, cmd.expression.expression.text), ["path", "node:path"]) &&
                  cmd.arguments.length >= 2 && ts.isIdentifier(cmd.arguments[0]) &&
                  cmd.arguments[0].text === "__dirname" && !resolveInScope(scope, "__dirname")) {
                const opts = args.length > 1 && ts.isArrayLiteralExpression(unwrapExpr(args[1])) ? args[2] : args[1];
                const opt = opts && unwrapExpr(opts);
                const safe = !opt || (ts.isObjectLiteralExpression(opt) && opt.properties.every(prop =>
                  ts.isPropertyAssignment(prop) && !ts.isComputedPropertyName(prop.name) &&
                  (prop.name.text !== "shell" || prop.initializer.kind === ts.SyntaxKind.FalseKeyword)));
                const targetPath = safe ? extractStaticDirMountArg(cmd, scope) : null;
                if (targetPath) integrationRefs.subprocesses.push({
                  runtime: "local_executable", relTarget: targetPath, pathMode: "file_rel",
                  line: p.line, col: p.column,
                  ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
                  ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__"
                });
              }
            }
            if (isCpMod && (lastName === "fork" || lastName === "spawn" || lastName === "execFile")) {
              if (lastName === "fork") {
                const targetPath = extractStaticString(args[0]) !== null ? null : extractStaticDirMountArg(args[0], scope);
                if (targetPath) {
                  integrationRefs.subprocesses.push({
                    runtime: "node",
                    relTarget: targetPath,
                    pathMode: "file_rel",
                    line: p.line,
                    col: p.column,
                    ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
                    ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
                  });
                }
              } else if (args.length >= 2 && ts.isArrayLiteralExpression(unwrapExpr(args[1]))) {
                // Verify no shell: true
                let shellTrue = false;
                if (args.length >= 3 && ts.isObjectLiteralExpression(unwrapExpr(args[2]))) {
                  for (const prop of unwrapExpr(args[2]).properties || []) {
                    if (ts.isPropertyAssignment(prop) && prop.name?.text === "shell" && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
                      shellTrue = true;
                    }
                  }
                }
                const cmdCh = extractMemberChain(args[0]).parts.join(".");
                const cmdLit = extractStaticString(args[0]);
                const arrElts = unwrapExpr(args[1]).elements || [];
                if (!shellTrue && arrElts.length >= 1) {
                  let rt = null;
                  if (cmdCh === "process.execPath" || cmdLit === "node" || cmdLit === "nodejs") rt = "node";
                  else if (cmdLit === "python" || cmdLit === "python3" || cmdLit === "py") rt = "python";
                  if (rt) {
                    const targetPath = extractStaticString(arrElts[0]) !== null ? null : extractStaticDirMountArg(arrElts[0], scope);
                    if (targetPath) {
                      integrationRefs.subprocesses.push({
                        runtime: rt,
                        relTarget: targetPath,
                        pathMode: "file_rel",
                        line: p.line,
                        col: p.column,
                        ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
                        ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
                      });
                    }
                  }
                }
              }
            }
          }
          // Native lib: ffi.Library(...) / koffi.load(...) / bindings("addon")
          if (args.length >= 1 && integrationRefs.nativeLoads.length < 64) {
            const b0 = resolveInScope(scope, rootName);
            const isFfiLib =
              fullTarget === "ffi.Library" ||
              (isFromModuleBinding(b0, ["ffi-napi", "ffi"]) && (parts.length === 1 || lastName === "Library")) ||
              (isFromModuleBinding(b0, ["koffi"]) && lastName === "load");
            const isBindingsCall = (isFromModuleBinding(b0, ["bindings"]) || fullTarget === "bindings") && parts.length === 1;
            if (isFfiLib || isBindingsCall) {
              const rawT = extractStaticString(args[0]);
              if (rawT && rawT.trim()) {
                const syms = [];
                if (isFfiLib && args.length >= 2 && ts.isObjectLiteralExpression(unwrapExpr(args[1]))) {
                  for (const prop of unwrapExpr(args[1]).properties || []) {
                    if (ts.isPropertyAssignment(prop) && prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) {
                      syms.push(prop.name.text);
                    }
                  }
                }
                integrationRefs.nativeLoads.push({
                  kind: isBindingsCall ? "napi" : "ffi",
                  rawTarget: rawT.trim(),
                  libName: path.posix.basename(rawT.trim().replace(/\\/g, "/")),
                  symbols: syms,
                  line: p.line,
                  col: p.column,
                  ownerId: scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
                  ownerName: scope.ownerDef ? scope.ownerDef.qualname : "__module__",
                });
              }
            }
          }
        }

        // Provider lookups must land on the final member name, not the first call in the chain.
        const calleeName = ts.isPropertyAccessExpression(callee) ? posOf(callee.name) : null;
        const calleeSite = calleeName ? { calleeLine: calleeName.line, calleeColumn: calleeName.column } : {};
        if (isDynGlobal || isDynReflect || isDynMethod || chain.chainedFromCall) {
          const made = chain.chainedFromCall && parts.length === 1 ? unwrapExpr(callee.expression) : null;
          const madeClass = made && ts.isNewExpression(made) && ts.isIdentifier(made.expression) ? made.expression.text : null;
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
            ...calleeSite,
            memberToken: chain.chainedFromCall && Boolean(calleeName) && lastName !== "call" && lastName !== "apply",
            ...(madeClass ? {
              newInstance: { kind: "class_instance", classParts: [madeClass], rootBinding: resolveInScope(scope, madeClass) },
            } : {}),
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
            ...calleeSite,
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
        if (
          parts.length === 1 &&
          (parts[0] === "a" || parts[0] === "area") &&
          ts.isJsxAttribute(attr) &&
          attr.name?.text === "href" &&
          attr.initializer
        ) {
          let hrefVal = null;
          if (ts.isStringLiteralLike(attr.initializer)) {
            hrefVal = attr.initializer.text;
          } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            hrefVal = extractStaticString(attr.initializer.expression);
          }
          if (hrefVal !== null) {
            const ap = posOf(attr);
            addWebNavRef("jsx_href", hrefVal, ap.line, ap.column, scope.ownerDef, `<${parts[0]} href="${hrefVal}">`);
          }
        }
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

    // Navigation assignment expression (`window.location.href = "/app.html"`, `location = "./next.html"`)
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      tryRecordNavAssignment(expr, scope);
      const lhsU = unwrapExpr(expr.left);
      if (lhsU && ts.isIdentifier(lhsU)) {
        const existingB = resolveInScope(scope, lhsU.text);
        if (existingB && existingB.kind === "dom_query") {
          existingB.kind = "local_var";
          delete existingB.domQuery;
        }
      }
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
    if (!scope.ownerDef && fnName !== "default" && fnName !== "<anonymous>") {
      const domHelper = detectDomSelectorHelperFn(node.parameters, node.body);
      if (domHelper) domSelectorHelpers.set(fnName, { ...domHelper, exported: Boolean(isExported), line: p.line });
    }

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
    {
      const clsHttp = analyzeClassHttpWrappers(node, scope);
      if (clsDef) clsDef._fieldInstances = clsHttp.fieldInstances;
      if (clsHttp.wrappers.size > 0 && clsName !== "<default>") {
        httpWrapperClasses.set(clsName, {
          name: clsName,
          exported: Boolean(isExported || isDefaultExport),
          methods: Object.fromEntries(clsHttp.wrappers.entries()),
        });
      }
    }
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
        } else if (clsDef && !hasModifier(ts, member, ts.SyntaxKind.StaticKeyword)) {
          // Instance fields run on construction, never when the module loads.
          scanExpression(member.initializer, makeScope(scope, clsDef, clsDef), clsDef.steps, nestedDepth + 1);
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

      // Initializers take the import fast path below, so record explicit
      // relative native addon loads before that path returns.
      const nativeReq = init ? matchStaticRequireExpr(init) : null;
      if (nativeReq && /^\.{1,2}\//.test(nativeReq.spec) && nativeReq.spec.endsWith(".node") &&
          integrationRefs.nativeLoads.length < 64) {
        const joined = path.posix.normalize(path.posix.join(fileDirPosix || ".", nativeReq.spec));
        if (!joined.startsWith("../")) integrationRefs.nativeLoads.push({
          kind:"napi", rawTarget:joined, libName:path.posix.basename(joined), symbols:[],
          line:nativeReq.line, col:nativeReq.col,
          ownerId:scope.ownerDef ? scope.ownerDef.id : `entry:${fileRel}:__module__`,
          ownerName:scope.ownerDef ? scope.ownerDef.qualname : "__module__"
        });
      }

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
              baseUrl: (init.arguments || []).length === 0 ? "" : extractStaticString(init.arguments[0]),
              ctorArgs: literalArgs(init),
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
        {
          const dq = extractDomQueryFromExpr(init, scope);
          if (dq) scope.bindings.set(varName, { kind: "dom_query", domQuery: dq, line: np.line });
        }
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
        if (tryRecordNavAssignment(stmt.expression, scope)) {
          const beforeCalls = stepSink.length;
          scanExpression(stmt.expression.right, scope, stepSink, nestedDepth);
          if (isTopLevel && stepSink.length > beforeCalls) hasTopLevelEffects = true;
          return;
        }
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
    webNavRefs,
    domEvents,
    domSelectorHelpers: Array.from(domSelectorHelpers.entries()).map(([name, info]) => ({ name, ...info })),
    httpWrapperClasses: Array.from(httpWrapperClasses.values()),
    wrapperHttpCalls,
    servedMounts,
    servesFilesFromField: joinsRuntimePath && readsFiles,
    nodeStaticEvidence: /\bnew\b|\bend\s*\(/.test(srcText)
      ? getValueEvidence()?.collect()
      : null,
    integrationRefs,
  };
}

// Extract only explicitly declared string-literal parameter unions used as
// computed call keys. Reject any other use of the parameter in the body so
// writes, escapes and shadowing cannot turn a type annotation into a target.
function declaredCallKeys(ts, file, text, sourceFile) {
  const found = new Map();
  if (!ts || !/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(file)) return found;
  const sf = sourceFile || ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, getScriptKind(ts, file));
  if (sf.parseDiagnostics?.length) return found;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.body && node.name) {
      for (const param of node.parameters) {
        const type = param.type || (ts.getJSDocType && ts.getJSDocType(param));
        if (!ts.isIdentifier(param.name) || !type || !ts.isUnionTypeNode(type)) continue;
        const keys = type.types.map(t => ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) ? t.literal.text : null);
        if (keys.length < 2 || keys.some(k => k === null) || new Set(keys).size !== keys.length) continue;
        const calls = [];
        let valid = true;
        function inspect(n) {
          if (ts.isIdentifier(n) && n.text === param.name.text) {
            const parent = n.parent;
            if (!ts.isElementAccessExpression(parent) || parent.argumentExpression !== n) { valid = false; return; }
            if (ts.isCallExpression(parent.parent) && parent.parent.expression === parent && ts.isIdentifier(parent.expression))
              calls.push(parent.expression.getStart(sf));
          }
          ts.forEachChild(n, inspect);
        }
        inspect(node.body);
        if (valid) for (const offset of calls) {
          const p = sf.getLineAndCharacterOfPosition(offset);
          found.set((p.line + 1) + ":" + (p.character + 1), keys);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

// A local const alias used exclusively as the receiver of indexed calls does
// not expose the table. Any other use (including writes) keeps it escaped.
function readOnlyTableAliases(ts, file, text, sourceFile) {
  const reads = new Set();
  if (!ts || !/\.(?:ts|tsx|mts|cts)$/i.test(file)) return reads;
  const sf = sourceFile || ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, getScriptKind(ts, file));
  if (sf.parseDiagnostics?.length) return reads;
  const identifiers = new Map();
  function index(n) {
    if (ts.isTypeQueryNode(n) && ts.isIdentifier(n.exprName)) {
      const p = sf.getLineAndCharacterOfPosition(n.exprName.getStart(sf));
      reads.add((p.line + 1) + ":" + (p.character + 1));
    }
    if (ts.isIdentifier(n)) {
      if (!identifiers.has(n.text)) identifiers.set(n.text, []);
      identifiers.get(n.text).push(n);
    }
    ts.forEachChild(n, index);
  }
  index(sf);
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const) ||
        hasModifier(ts, stmt, ts.SyntaxKind.ExportKeyword)) continue;
    for (const d of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer || !ts.isIdentifier(d.initializer)) continue;
      const uses = identifiers.get(d.name.text) || [];
      if (uses.length < 2 || uses.some(n => n !== d.name && !(ts.isElementAccessExpression(n.parent) &&
          n.parent.expression === n && ts.isCallExpression(n.parent.parent) && n.parent.parent.expression === n.parent))) continue;
      const p = sf.getLineAndCharacterOfPosition(d.initializer.getStart(sf));
      reads.add((p.line + 1) + ":" + (p.character + 1));
    }
  }
  return reads;
}

// Lexical bindings at identifier sites. Property names and shorthand reads
// never introduce bindings. Keep this independent of type-checker resolution.
function lexicalBindings(ts, file, text, sourceFile, collectValues = false) {
  if (!ts) return null;
  const sf = sourceFile || ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, getScriptKind(ts, file));
  if (sf.parseDiagnostics?.length) return null;
  const makeScope = (parent) => ({ parent, names: new Set(), ...(collectValues ? { declarations: new Map() } : {}) });
  const root = makeScope(null);
  const sites = new Map(), writes = [];
  const nodeScopes = collectValues ? new WeakMap() : null;
  const propertyWrites = collectValues ? [] : null;
  function bind(name, scope) {
    if (!name) return;
    if (ts.isIdentifier(name)) {
      scope.names.add(name.text);
      if (collectValues) scope.declarations.set(name.text, scope.declarations.has(name.text) ? null : name.parent);
    }
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name))
      for (const e of name.elements) if (ts.isBindingElement(e)) bind(e.name, scope);
  }
  function walk(n, scope) {
    if (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) bind(n.name, scope);
    if (ts.isFunctionLike(n)) {
      scope = makeScope(scope);
      if (ts.isFunctionExpression(n)) bind(n.name, scope);
      for (const p of n.parameters) bind(p.name, scope);
    } else if (ts.isBlock(n) || ts.isCatchClause(n)) {
      scope = makeScope(scope);
      if (ts.isCatchClause(n)) bind(n.variableDeclaration?.name, scope);
    }
    if (ts.isVariableDeclaration(n) && !ts.isCatchClause(n.parent)) {
      let dest = scope;
      if (ts.isVariableDeclarationList(n.parent) && !(n.parent.flags & ts.NodeFlags.BlockScoped))
        while (dest.parent && !dest.functionScope) dest = dest.parent;
      bind(n.name, dest);
    }
    if (ts.isFunctionLike(n)) scope.functionScope = true;
    if (collectValues) nodeScopes.set(n, scope);
    if (ts.isImportClause(n)) bind(n.name, scope);
    if (ts.isImportSpecifier(n) || ts.isNamespaceImport(n)) bind(n.name, scope);
    if (ts.isIdentifier(n) || ts.isParenthesizedExpression(n)) {
      const p = sf.getLineAndCharacterOfPosition(n.getStart(sf));
      sites.set((p.line + 1) + ":" + (p.character + 1), scope);
    }
    if (ts.isIdentifier(n)) {
      const parent = n.parent;
      if ((ts.isBinaryExpression(parent) && parent.left === n &&
          parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
          ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator))) writes.push([n.text, scope]);
    }
    if (collectValues) {
      let mutTarget = null;
      if (ts.isBinaryExpression(n) &&
          n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        mutTarget = n.left;
      } else if (ts.isDeleteExpression(n)) {
        mutTarget = n.expression;
      } else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator)) {
        mutTarget = n.operand;
      }
      if (mutTarget) {
        let target = mutTarget;
        while (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target) ||
               ts.isParenthesizedExpression(target) || ts.isAsExpression(target) || ts.isNonNullExpression(target)) {
          target = target.expression;
        }
        if (target !== mutTarget && ts.isIdentifier(target)) propertyWrites.push(target);
      }
    }
    ts.forEachChild(n, child => walk(child, scope));
  }
  walk(sf, root);
  function binding(name, scope) {
    while (scope && !scope.names.has(name)) scope = scope.parent;
    return scope;
  }
  const rootWrites = new Set(writes.filter(([name, scope]) => {
    const b = binding(name, scope);
    return !b || b === root;
  }).map(([name]) => name));
  const changed = new Set();
  if (collectValues) {
    for (const [name, scope] of writes) changed.add(binding(name, scope)?.declarations.get(name));
    for (let target of propertyWrites) {
      for (let hops = 0; hops < 6 && ts.isIdentifier(target); hops += 1) {
        const decl = binding(target.text, nodeScopes.get(target))?.declarations.get(target.text);
        if (!decl || changed.has(decl)) break;
        changed.add(decl);
        if (!ts.isVariableDeclaration(decl) || !decl.initializer) break;
        target = decl.initializer;
        while (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) target = target.expression;
      }
    }
  }
  return {
    local(name, line, column) {
      const scope = sites.get(line + ":" + column);
      if (!scope) return null;
      const b = binding(name, scope);
      return Boolean(b && b !== root);
    },
    rootWrites,
    ...(collectValues ? {
      declaration(node, checkWrites = true) {
        const scope = binding(node.text, nodeScopes.get(node));
        if (!scope) return undefined;
        const decl = scope.declarations.get(node.text);
        return checkWrites && changed.has(decl) ? null : decl;
      },
    } : {}),
  };
}

function dynamicSourceEvidence(ts, file, text, indexed) {
  if (!ts) return {};
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, getScriptKind(ts, file));
  if (sf.parseDiagnostics?.length) return {};
  return {
    bindings: lexicalBindings(ts, file, text, sf),
    aliases: indexed ? readOnlyTableAliases(ts, file, text, sf) : new Set(),
    keys: indexed ? declaredCallKeys(ts, file, text, sf) : new Map()
  };
}

module.exports = {
  loadTypeScriptCompiler,
  parseWithTypeScriptAst,
  declaredCallKeys,
  readOnlyTableAliases,
  lexicalBindings,
  dynamicSourceEvidence,
};
