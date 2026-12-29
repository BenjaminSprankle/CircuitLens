const path = require("path").posix;

// A small expression projection for Node static response evidence. Keep only
// workspace-relative path anchors and constructor argument/field provenance.
function nodeStaticValues(ts, sf, bindings) {
  const instances = [];
  const reads = [];
  const writesByClass = new Map();
  const responseCalls = [];
  const constructs = [];
  let remaining = 8000;
  const line = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const isConst = (d) => ts.isVariableDeclaration(d) && d.parent.flags & ts.NodeFlags.Const;
  const importInfo = (decl, allowTypeOnly = false) => {
    const clause = ts.isImportClause(decl) ? decl : ts.isNamespaceImport(decl) ? decl.parent : decl.parent.parent;
    const imp = clause?.parent;
    if (!imp || !ts.isImportDeclaration(imp) || !ts.isStringLiteral(imp.moduleSpecifier) ||
        (!allowTypeOnly && (clause.isTypeOnly || decl.isTypeOnly))) return null;
    return {
      module: imp.moduleSpecifier.text.replace(/^node:/, ""),
      name: ts.isImportSpecifier(decl) ? (decl.propertyName || decl.name).text : null,
      line: line(imp.moduleSpecifier),
    };
  };
  const isHttpServerResponseDecl = (idNode, expectNamespace = false) => {
    const decl = bindings.declaration(idNode, false);
    if (!decl || (!ts.isImportClause(decl) && !ts.isNamespaceImport(decl) && !ts.isImportSpecifier(decl))) return false;
    const info = importInfo(decl, true);
    if (!info || info.module !== "http") return false;
    return expectNamespace ? info.name === null : info.name === "ServerResponse";
  };
  const isServerResponseType = (typeNode) => {
    let cur = typeNode;
    while (cur && ts.isParenthesizedTypeNode(cur)) cur = cur.type;
    if (!cur || !ts.isTypeReferenceNode(cur)) return false;
    if (ts.isIdentifier(cur.typeName)) return isHttpServerResponseDecl(cur.typeName, false);
    if (ts.isQualifiedName(cur.typeName) && cur.typeName.right.text === "ServerResponse" && ts.isIdentifier(cur.typeName.left)) {
      return isHttpServerResponseDecl(cur.typeName.left, true);
    }
    return false;
  };
  const isExplicitNonResponseType = (typeNode) => {
    let cur = typeNode;
    while (cur && ts.isParenthesizedTypeNode(cur)) cur = cur.type;
    if (!cur) return false;
    if (cur.kind === ts.SyntaxKind.AnyKeyword || cur.kind === ts.SyntaxKind.UnknownKeyword) return false;
    return true;
  };
  const isLeadingSlashRegex = (val) =>
    val?.kind === "regex" &&
    !/[my]/.test(val.flags) &&
    /^\^(?:\\?\/|\[\\?\/\])(?:\+|\{1,\})$/.test(val.pattern);
  const enclosingMethodOf = (node) => {
    let cur = node?.parent;
    while (cur) {
      if (ts.isFunctionLike(cur)) return ts.isMethodDeclaration(cur) ? cur : null;
      cur = cur.parent;
    }
    return null;
  };

  const select = (value, key) => {
    if (value?.kind === "object") return value.fields.get(key);
    if (value?.kind === "this") return { kind: "this", keys: [...value.keys, key] };
    return null;
  };
  function writtenFields(node, depth = 0) {
    if (depth > 8 || !node) return null;
    if (node.kind === ts.SyntaxKind.ThisKeyword) return [];
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const keys = writtenFields(node.expression, depth + 1);
      const key = ts.isPropertyAccessExpression(node) ? node.name.text :
        ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : null;
      return keys && [...keys, key];
    }
    if (ts.isIdentifier(node)) {
      const decl = bindings.declaration(node, false);
      if (decl && isConst(decl)) return writtenFields(decl.initializer, depth + 1);
    }
    return null;
  }

  function valueOf(node, params = new Map(), depth = 0) {
    if (!node || depth > 18 || remaining-- <= 0) return null;
    const next = (child) => valueOf(child, params, depth + 1);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ||
        ts.isSatisfiesExpression?.(node)) return next(node.expression);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isRegularExpressionLiteral(node)) {
      const m = node.text.match(/^\/(.+)\/([a-z]*)$/);
      return m ? { kind: "regex", pattern: m[1], flags: m[2] } : null;
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const inner = next(node.operand);
      if (inner?.kind === "root-check") return { ...inner, negated: !inner.negated };
      return null;
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken) {
        const left = next(node.left);
        const right = next(node.right);
        if (typeof left === "string" && typeof right === "string") return left + right;
        return null;
      }
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        const left = next(node.left);
        const right = next(node.right);
        const param = right === "/" && left?.kind === "parameter" ? left
          : left === "/" && right?.kind === "parameter" ? right
            : null;
        if (param) return { kind: "root-check", declaration: param.declaration, negated: op === ts.SyntaxKind.ExclamationEqualsEqualsToken };
        return null;
      }
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "RegExp" &&
        bindings.declaration(node.expression) === undefined && node.arguments &&
        node.arguments.length >= 1 && node.arguments.length <= 2 && !node.arguments.some(ts.isSpreadElement)) {
      const pat = next(node.arguments[0]);
      const flg = node.arguments.length === 2 ? next(node.arguments[1]) : "";
      if (typeof pat === "string" && typeof flg === "string") return { kind: "regex", pattern: pat, flags: flg };
      return null;
    }
    if (node.kind === ts.SyntaxKind.ThisKeyword) return { kind: "this", keys: [] };
    if (ts.isIdentifier(node)) {
      const d = bindings.declaration(node);
      if (d === undefined && node.text === "__dirname") return { kind: "path", rel: path.dirname(sf.fileName) };
      if (!d || d.getStart(sf) > node.getStart(sf)) return null;
      if (ts.isParameter(d)) return params.has(d) ? params.get(d) : { kind: "parameter", declaration: d };
      if (isConst(d)) return next(d.initializer);
      if (ts.isFunctionDeclaration(d) && !d.asteriskToken && d.body) return { kind: "function", declaration: d };
      if (ts.isClassDeclaration(d)) return { kind: "class", name: d.name.text, line: line(d.name) };
      if (ts.isImportClause(d) || ts.isNamespaceImport(d) || ts.isImportSpecifier(d)) {
        const imported = importInfo(d);
        return imported ? { kind: "import", ...imported, local: node.text } : null;
      }
      return null;
    }
    if (ts.isObjectLiteralExpression(node)) {
      const fields = new Map();
      for (const p of node.properties) {
        if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) return null;
        if ((!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name)) || fields.has(p.name.text)) return null;
        fields.set(p.name.text, next(ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer));
      }
      return { kind: "object", fields };
    }
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
      const recv = next(node.expression);
      if (recv?.kind === "import" && !recv.name) return { ...recv, name: node.name.text };
      if (node.name.text === "url" && ts.isMetaProperty(node.expression) &&
          node.expression.keywordToken === ts.SyntaxKind.ImportKeyword) return { kind: "file-url" };
      return select(recv, node.name.text);
    }
    if (ts.isConditionalExpression(node)) {
      const check = next(node.condition);
      if (check?.kind !== "root-check") return null;
      const indexBranch = check.negated ? next(node.whenFalse) : next(node.whenTrue);
      const pathBranch = check.negated ? next(node.whenTrue) : next(node.whenFalse);
      if (typeof indexBranch === "string" && indexBranch.length > 0 &&
          !/[\\/:\0]/.test(indexBranch) && indexBranch !== "." && indexBranch !== ".." &&
          pathBranch?.kind === "parameter" && pathBranch.declaration === check.declaration) return pathBranch;
      return null;
    }
    if (!ts.isCallExpression(node) || node.questionDotToken || node.arguments.some(ts.isSpreadElement)) return null;
    const callee = next(node.expression);
    if (callee?.kind === "function") {
      const fn = callee.declaration;
      if (fn.parameters.length !== node.arguments.length || !fn.parameters.every((p) => ts.isIdentifier(p.name) && !p.dotDotDotToken)) return null;
      const body = fn.body.statements;
      const ret = body[body.length - 1];
      if (!ret || !ts.isReturnStatement(ret) ||
          !body.slice(0, -1).every((s) => ts.isVariableStatement(s) && s.declarationList.declarations.every(isConst))) return null;
      return valueOf(ret.expression, new Map([...params, ...fn.parameters.map((p, i) => [p, next(node.arguments[i])])]), depth + 1);
    }
    const args = node.arguments.map(next);
    const first = args[0];
    if (callee?.kind === "import") {
      const { module, name } = callee;
      if ((module === "express" && (name === null || name === "Router")) || (module === "fastify" && name === null)) {
        return { kind: "http-app" };
      }
      if (module === "url" && name === "fileURLToPath" && args.length === 1 && first?.kind === "file-url") {
        return { kind: "path", rel: sf.fileName };
      }
      if (module === "path" && name === "dirname" && args.length === 1 && first?.kind === "path") {
        return { kind: "path", rel: path.dirname(first.rel) };
      }
      if (module === "path" && (name === "join" || name === "resolve") && first?.kind === "path" &&
          args.slice(1).every((a) => typeof a === "string" && !/^[a-z]:|^[\\/]|[\0\\]/i.test(a))) {
        const rel = path.join(first.rel, ...args.slice(1));
        if (rel !== ".." && !rel.startsWith("../")) return { kind: "path", rel };
      }
      if (module === "path" && name === "resolve" && first?.kind === "this" && first.keys.length &&
          args.length === 2 && args[1]?.kind === "parameter") return { kind: "asset", keys: first.keys, pathParam: args[1].declaration };
      if (module === "fs" && name === "readFileSync" && first?.kind === "asset") return { kind: "read", keys: first.keys, pathParam: first.pathParam };
    }
    if (ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "replace" || node.expression.name.text === "replaceAll") &&
        node.arguments.length === 2 && isLeadingSlashRegex(args[0]) &&
        (node.expression.name.text !== "replaceAll" || args[0].flags.includes("g")) &&
        args[1] === "") {
      const receiver = next(node.expression.expression);
      if (receiver?.kind === "parameter") return receiver;
    }
    return null;
  }

  function walk(node, klass = null) {
    if (remaining-- <= 0 || ts.isTypeNode(node)) return;
    if (ts.isClassDeclaration(node)) klass = node;
    if (klass?.name) {
      let target = null;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) target = node.left;
      if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) target = node.operand;
      if (ts.isDeleteExpression(node)) target = node.expression;
      const keys = writtenFields(target);
      if (keys) {
        if (!writesByClass.has(klass)) writesByClass.set(klass, []);
        writesByClass.get(klass).push({ keys, node });
      }
    }
    if (klass?.name && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "end" && node.arguments.length === 1) responseCalls.push([klass, node]);
    if (ts.isNewExpression(node)) constructs.push(node);
    ts.forEachChild(node, (child) => walk(child, klass));
  }
  function collect() {
    walk(sf);
    for (const [klass, call] of responseCalls) {
      const read = valueOf(call.arguments[0]);
      if (read?.kind !== "read") continue;
      const method = enclosingMethodOf(call);
      if (!method) continue;
      const receiver = valueOf(call.expression.expression);
      if (receiver?.kind !== "parameter" || !method.parameters.includes(receiver.declaration) ||
          receiver.declaration === read.pathParam) continue;
      const recvType = receiver.declaration.type;
      if (!isServerResponseType(recvType)) {
        if (isExplicitNonResponseType(recvType)) continue;
        if (method.parameters.some((p) => p !== receiver.declaration && isServerResponseType(p.type))) continue;
      }
      const [field, ...keys] = read.keys;
      const assignments = (writesByClass.get(klass) || []).filter((m) => m.keys[0] === null || m.keys[0] === field);
      if (assignments.length !== 1 || assignments[0].keys.length !== 1) continue;
      const assignment = assignments[0].node;
      const ctor = assignment.parent.parent.parent;
      if (!ts.isExpressionStatement(assignment.parent) || !ts.isBlock(assignment.parent.parent) ||
          !ts.isConstructorDeclaration(ctor) || assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
          klass.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword)) continue;
      const from = valueOf(assignment.right);
      if (from?.kind !== "parameter") continue;
      const slot = ctor.parameters.indexOf(from.declaration);
      if (slot !== -1) reads.push({ className: klass.name.text, classLine: line(klass.name), slot, keys, line: line(call) });
    }
    // Serialize only the projections needed by a consumer in a different file.
    const project = (value, depth = 0) => {
      if (depth > 5 || !value) return null;
      if (value.kind === "path") return value.rel;
      if (value.kind !== "object") return null;
      return Object.fromEntries(Array.from(value.fields, ([key, field]) => [key, project(field, depth + 1)]));
    };
    for (const n of constructs) {
      const target = valueOf(n.expression);
      if (target?.kind !== "class" && target?.kind !== "import") continue;
      instances.push({ target, args: (n.arguments || []).map((a) => project(valueOf(a))), line: line(n) });
    }
    return remaining > 0 ? { reads, instances } : null;
  }
  return { collect, valueOf };
}

module.exports = { nodeStaticValues };
