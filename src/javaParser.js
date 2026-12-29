const fs = require("fs");
const path = require("path");

const MAX_JAVA_READ_BYTES = 2 * 1024 * 1024;
const MAX_BUILD_FILE_BYTES = 512 * 1024;
const MAX_JAVA_TOKENS = 40000;
const MAX_JAVA_DEFS = 200;
const MAX_JAVA_STEPS_PER_DEF = 64;
const MAX_JAVA_UNKNOWN_CALLS = 100;

const JAVA_KEYWORDS = new Set([
  "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
  "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally", "float",
  "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long", "native",
  "new", "package", "private", "protected", "public", "return", "short", "static", "strictfp",
  "super", "switch", "synchronized", "this", "throw", "throws", "transient", "try", "void",
  "volatile", "while", "record", "sealed", "non-sealed", "permits", "yield", "var", "true", "false", "null",
]);

const JAVA_PRIMITIVE_TYPES = new Set([
  "boolean", "byte", "short", "int", "long", "float", "double", "char", "void",
]);

const JAVA_STDLIB_PREFIXES = [
  "java.", "javax.", "jdk.", "sun.", "com.sun.", "org.w3c.", "org.xml.", "org.ietf.",
];

const JAVA_STDLIB_CLASSES = new Set([
  "System", "Math", "StrictMath", "String", "StringBuilder", "StringBuffer", "CharSequence",
  "Object", "Class", "ClassLoader", "Thread", "Runnable", "Throwable", "Exception",
  "RuntimeException", "Error", "IllegalArgumentException", "IllegalStateException",
  "NullPointerException", "IndexOutOfBoundsException", "UnsupportedOperationException",
  "ArithmeticException", "NumberFormatException", "IOException", "UncheckedIOException",
  "Integer", "Long", "Double", "Float", "Boolean", "Character", "Byte", "Short", "Number",
  "Objects", "Optional", "OptionalInt", "OptionalLong", "OptionalDouble",
  "Arrays", "Collections", "List", "ArrayList", "LinkedList", "Set", "HashSet", "TreeSet",
  "LinkedHashSet", "Map", "HashMap", "TreeMap", "LinkedHashMap", "ConcurrentHashMap",
  "Queue", "Deque", "ArrayDeque", "Stream", "IntStream", "LongStream", "DoubleStream",
  "Collectors", "Comparator", "Function", "Predicate", "Consumer", "Supplier", "BiFunction",
  "BiConsumer", "BiPredicate", "UnaryOperator", "BinaryOperator", "CompletableFuture",
  "Future", "ExecutorService", "Executors", "Duration", "Instant", "LocalDate",
  "LocalDateTime", "ZonedDateTime", "Pattern", "Matcher", "Path", "Paths", "Files",
  "UUID", "Random", "SplittableRandom", "BigInteger", "BigDecimal", "Enum", "Record",
]);

const JAVA_STDLIB_METHODS = new Set([
  "equals", "hashCode", "toString", "getClass", "notify", "notifyAll", "wait", "clone",
  "println", "print", "printf", "format", "valueOf", "parseInt", "parseLong", "parseDouble",
  "stream", "parallelStream", "filter", "map", "flatMap", "mapToInt", "mapToLong", "mapToDouble",
  "forEach", "forEachOrdered", "collect", "toList", "toSet", "toArray", "reduce", "count",
  "findFirst", "findAny", "anyMatch", "allMatch", "noneMatch", "sorted", "distinct", "limit",
  "skip", "peek", "orElse", "orElseGet", "orElseThrow", "ifPresent", "isPresent", "isEmpty",
  "size", "length", "get", "set", "add", "addAll", "remove", "contains", "containsKey",
  "put", "putIfAbsent", "getOrDefault", "entrySet", "keySet", "values", "of", "copyOf",
  "requireNonNull", "comparing", "joining", "groupingBy", "summingInt", "averagingDouble",
  "getMessage", "getCause", "printStackTrace", "currentTimeMillis", "nanoTime",
]);

const CONTROL_CALL_BLACKLIST = new Set([
  "if", "for", "while", "switch", "catch", "synchronized", "return", "throw", "assert", "super", "this",
]);

function readTextBounded(absPath, maxBytes) {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    return fs.readFileSync(absPath, "utf8");
  } catch (_) {
    return null;
  }
}

function stripXmlComments(xml) {
  return String(xml || "").replace(/<!--[\s\S]*?-->/g, " ");
}

function stripGradleComments(text) {
  return String(text || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, "");
}

function extractPomMetadata(xmlText) {
  const clean = stripXmlComments(xmlText);
  const artifactMatch = clean.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/);
  const modules = [];
  for (const m of clean.matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)) {
    const mod = m[1].trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (mod) modules.push(mod);
  }
  const depArtifacts = [];
  for (const m of clean.matchAll(/<dependency>[\s\S]*?<artifactId>\s*([^<\s]+)\s*<\/artifactId>[\s\S]*?<\/dependency>/g)) {
    const a = m[1].trim();
    if (a) depArtifacts.push(a);
  }
  return {
    artifactId: artifactMatch ? artifactMatch[1].trim() : null,
    modules,
    depArtifacts,
  };
}

function extractGradleMetadata(gradleText) {
  const clean = stripGradleComments(gradleText);
  const includes = [];
  for (const m of clean.matchAll(/\binclude\s*\(?\s*([^)\n;]+)/g)) {
    for (const q of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
      const seg = q[1].trim().replace(/^:/, "").replace(/:/g, "/");
      if (seg) includes.push(seg);
    }
  }
  const projectDeps = [];
  for (const m of clean.matchAll(/\bproject\s*\(\s*['"]:?([^'"]+)['"]\s*\)/g)) {
    const dep = m[1].trim().replace(/^:/, "").replace(/:/g, "/");
    if (dep) projectDeps.push(dep);
  }
  return { includes, projectDeps };
}

/**
 * Discover Maven / Gradle project boundaries without ever executing Maven/Gradle builds.
 */
function discoverJavaProjects(workspaceRoot, javaFiles) {
  const root = path.resolve(workspaceRoot);
  const projectMap = new Map(); // relDir ("" for root) -> project meta

  const ensureProject = (relDir) => {
    const key = relDir === "." ? "" : relDir;
    if (!projectMap.has(key)) {
      projectMap.set(key, {
        rootRel: key,
        kind: "plain",
        artifactId: key ? path.posix.basename(key) : path.posix.basename(root.replace(/\\/g, "/")),
        modules: new Set(),
        depRefs: new Set(),
      });
    }
    return projectMap.get(key);
  };

  // Inspect candidate directories from javaFiles + root
  const dirsToCheck = new Set([""]);
  for (const rel of javaFiles || []) {
    const parts = String(rel).split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      dirsToCheck.add(cur);
    }
  }

  for (const relDir of dirsToCheck) {
    const absDir = relDir ? path.join(root, relDir) : root;
    const pomText = readTextBounded(path.join(absDir, "pom.xml"), MAX_BUILD_FILE_BYTES);
    if (pomText !== null) {
      const proj = ensureProject(relDir);
      proj.kind = "maven";
      const meta = extractPomMetadata(pomText);
      if (meta.artifactId) proj.artifactId = meta.artifactId;
      for (const m of meta.modules) {
        const subRel = relDir ? path.posix.normalize(`${relDir}/${m}`) : path.posix.normalize(m);
        proj.modules.add(subRel);
      }
      for (const d of meta.depArtifacts) proj.depRefs.add(d);
    }
    for (const gFile of ["build.gradle", "build.gradle.kts"]) {
      const gText = readTextBounded(path.join(absDir, gFile), MAX_BUILD_FILE_BYTES);
      if (gText !== null) {
        const proj = ensureProject(relDir);
        proj.kind = "gradle";
        const meta = extractGradleMetadata(gText);
        for (const d of meta.projectDeps) proj.depRefs.add(d);
      }
    }
    for (const sFile of ["settings.gradle", "settings.gradle.kts"]) {
      const sText = readTextBounded(path.join(absDir, sFile), MAX_BUILD_FILE_BYTES);
      if (sText !== null) {
        const proj = ensureProject(relDir);
        if (proj.kind === "plain") proj.kind = "gradle";
        const meta = extractGradleMetadata(sText);
        for (const inc of meta.includes) {
          const subRel = relDir ? path.posix.normalize(`${relDir}/${inc}`) : path.posix.normalize(inc);
          proj.modules.add(subRel);
        }
      }
    }
  }

  const projectRoots = Array.from(projectMap.keys()).sort((a, b) => b.length - a.length);
  const byArtifact = new Map();
  for (const [key, proj] of projectMap.entries()) {
    if (proj.artifactId && !byArtifact.has(proj.artifactId)) {
      byArtifact.set(proj.artifactId, key);
    }
  }

  const fileBoundaries = new Map();
  for (const rel of javaFiles || []) {
    const cleanRel = String(rel).replace(/\\/g, "/");
    let ownerRoot = "";
    let matchedExplicit = false;
    for (const pr of projectRoots) {
      if (!pr || cleanRel.startsWith(`${pr}/`)) {
        ownerRoot = pr;
        matchedExplicit = true;
        break;
      }
    }
    if (!matchedExplicit && projectMap.size === 0) {
      ownerRoot = "";
    }

    const insideProjectRel = ownerRoot ? cleanRel.slice(ownerRoot.length + 1) : cleanRel;
    let sourceScope = "main";
    let sourceRoot = ownerRoot;
    const stdMatch = insideProjectRel.match(/^(src\/(main|test|[a-zA-Z0-9_-]+)\/java)\//);
    if (stdMatch) {
      sourceRoot = ownerRoot ? `${ownerRoot}/${stdMatch[1]}` : stdMatch[1];
      sourceScope = stdMatch[2] === "test" ? "test" : "main";
    } else if (/^src\//.test(insideProjectRel)) {
      sourceRoot = ownerRoot ? `${ownerRoot}/src` : "src";
      sourceScope = /^test\//i.test(insideProjectRel) ? "test" : "main";
    } else if (/^test\//.test(insideProjectRel)) {
      sourceScope = "test";
      sourceRoot = ownerRoot ? `${ownerRoot}/test` : "test";
    }

    const ownerProj = projectMap.get(ownerRoot) || null;
    const allowedDeps = new Set([ownerRoot]);
    if (ownerProj) {
      for (const dep of ownerProj.depRefs) {
        if (projectMap.has(dep)) allowedDeps.add(dep);
        else if (byArtifact.has(dep)) allowedDeps.add(byArtifact.get(dep));
        else {
          const candidate = ownerRoot ? path.posix.normalize(`${ownerRoot}/${dep}`) : dep;
          if (projectMap.has(candidate)) allowedDeps.add(candidate);
        }
      }
    }

    fileBoundaries.set(cleanRel, {
      projectRoot: ownerRoot,
      projectKind: ownerProj ? ownerProj.kind : "plain",
      sourceRoot,
      sourceScope,
      allowedProjectRoots: allowedDeps,
    });
  }

  return { projects: projectMap, fileBoundaries };
}

function canResolveAcrossJavaBoundary(fromBoundary, toBoundary) {
  if (!fromBoundary || !toBoundary) return true;
  if (fromBoundary.projectRoot === toBoundary.projectRoot) {
    if (toBoundary.sourceScope === "test" && fromBoundary.sourceScope !== "test") return false;
    return true;
  }
  if (!fromBoundary.allowedProjectRoots.has(toBoundary.projectRoot)) return false;
  if (toBoundary.sourceScope === "test") return false;
  return true;
}

/**
 * Bounded Java tokenizer preserving 1-based line & column numbers and handling
 * Java 15+ text blocks, comments, strings, char literals, annotations, and operators.
 */
function tokenizeJava(source, maxTokens = MAX_JAVA_TOKENS) {
  const s = String(source || "");
  const n = s.length;
  const tokens = [];
  let line = 1;
  let col = 1;
  let i = 0;
  let tokensCapped = false;

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < n; k += 1) {
      if (s[i] === "\n") {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
      i += 1;
    }
  };

  const pushTok = (type, value, startLine, startCol, endLine, endCol) => {
    if (tokens.length >= maxTokens) {
      tokensCapped = true;
      return false;
    }
    tokens.push({ type, value, line: startLine, column: startCol, endLine, endColumn: endCol });
    return true;
  };

  while (i < n) {
    if (tokens.length >= maxTokens) {
      tokensCapped = true;
      break;
    }
    const ch = s[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      advance(1);
      continue;
    }

    const nxt = i + 1 < n ? s[i + 1] : "";
    if (ch === "/" && nxt === "/") {
      while (i < n && s[i] !== "\n") advance(1);
      continue;
    }
    if (ch === "/" && nxt === "*") {
      advance(2);
      while (i < n && !(s[i] === "*" && s[i + 1] === "/")) advance(1);
      if (i < n) advance(2);
      continue;
    }

    const startLine = line;
    const startCol = col;

    // Text block """..."""
    if (ch === '"' && nxt === '"' && s[i + 2] === '"') {
      advance(3);
      const startIdx = i;
      while (i < n) {
        if (s[i] === "\\") {
          advance(2);
          continue;
        }
        if (s[i] === '"' && s[i + 1] === '"' && s[i + 2] === '"') {
          const val = s.slice(startIdx, i);
          advance(3);
          pushTok("STRING", val, startLine, startCol, line, col);
          break;
        }
        advance(1);
      }
      if (i >= n && s.slice(-3) !== '"""') {
        pushTok("STRING", s.slice(startIdx), startLine, startCol, line, col);
      }
      continue;
    }

    // String or char literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      advance(1);
      const startIdx = i;
      while (i < n) {
        if (s[i] === "\\") {
          advance(2);
          continue;
        }
        if (s[i] === quote || s[i] === "\n") {
          const val = s.slice(startIdx, i);
          if (s[i] === quote) advance(1);
          pushTok(quote === '"' ? "STRING" : "CHAR", val, startLine, startCol, line, col);
          break;
        }
        advance(1);
      }
      continue;
    }

    // Numbers
    if ((ch >= "0" && ch <= "9") || (ch === "." && nxt >= "0" && nxt <= "9")) {
      const startIdx = i;
      while (i < n && /[0-9a-fA-FxXbBpPeE_.lLfFdD]/.test(s[i])) {
        if ((s[i] === "e" || s[i] === "E" || s[i] === "p" || s[i] === "P") && (s[i + 1] === "+" || s[i + 1] === "-")) {
          advance(2);
          continue;
        }
        advance(1);
      }
      pushTok("NUMBER", s.slice(startIdx, i), startLine, startCol, line, col);
      continue;
    }

    // Identifiers & keywords (including non-sealed)
    if (/[A-Za-z_$]/.test(ch)) {
      const startIdx = i;
      while (i < n && /[A-Za-z0-9_$]/.test(s[i])) advance(1);
      let word = s.slice(startIdx, i);
      if (word === "non" && s[i] === "-" && s.slice(i + 1, i + 7) === "sealed" && !/[A-Za-z0-9_$]/.test(s[i + 7] || "")) {
        advance(7);
        word = "non-sealed";
      }
      pushTok(JAVA_KEYWORDS.has(word) ? "KW" : "IDENT", word, startLine, startCol, line, col);
      continue;
    }

    // Multi-char operators
    const three = s.slice(i, i + 3);
    if (three === "..." || three === ">>=" || three === "<<=" || three === ">>>") {
      advance(3);
      pushTok("OP", three, startLine, startCol, line, col);
      continue;
    }
    const two = s.slice(i, i + 2);
    if (
      two === "->" || two === "::" || two === "==" || two === "!=" || two === "<=" || two === ">=" ||
      two === "&&" || two === "||" || two === "++" || two === "--" || two === "+=" || two === "-=" ||
      two === "*=" || two === "/=" || two === "%=" || two === "&=" || two === "|=" || two === "^=" ||
      two === "<<" || two === ">>"
    ) {
      advance(2);
      pushTok("OP", two, startLine, startCol, line, col);
      continue;
    }

    // Single-char punctuation / op
    advance(1);
    pushTok("PUNCT", ch, startLine, startCol, line, col);
  }

  return { tokens, lineCount: line, tokensCapped };
}

function isJavaStdlibType(typeName) {
  const clean = String(typeName || "").replace(/<.*>$/, "").replace(/\[\]$/, "").trim();
  if (!clean) return false;
  if (JAVA_PRIMITIVE_TYPES.has(clean)) return true;
  if (JAVA_STDLIB_PREFIXES.some((p) => clean.startsWith(p))) return true;
  return JAVA_STDLIB_CLASSES.has(clean);
}

function stripGenericsFromType(text) {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "<") depth += 1;
    else if (c === ">" && depth > 0) depth -= 1;
    else if (depth === 0) out += c;
  }
  return out.replace(/\[\]/g, "").trim();
}

function baseTypeName(typeStr) {
  const stripped = stripGenericsFromType(String(typeStr || ""));
  const noVarargs = stripped.replace(/\.\.\.$/, "").trim();
  const parts = noVarargs.split(".").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : noVarargs;
}

function skipBalancedParens(tokens, idx) {
  if (idx >= tokens.length || tokens[idx].value !== "(") return idx;
  let depth = 0;
  let i = idx;
  while (i < tokens.length) {
    if (tokens[i].value === "(") depth += 1;
    else if (tokens[i].value === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return tokens.length;
}

function skipBalancedBraces(tokens, idx) {
  if (idx >= tokens.length || tokens[idx].value !== "{") return idx;
  let depth = 0;
  let i = idx;
  while (i < tokens.length) {
    if (tokens[i].value === "{") depth += 1;
    else if (tokens[i].value === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return tokens.length;
}

function skipBalancedAngles(tokens, idx) {
  if (idx >= tokens.length || tokens[idx].value !== "<") return idx;
  let depth = 0;
  let i = idx;
  while (i < tokens.length && i < idx + 200) {
    const v = tokens[i].value;
    if (v === "<") depth += 1;
    else if (v === ">") {
      depth -= 1;
      if (depth === 0) return i + 1;
    } else if (v === ">>") {
      depth -= 2;
      if (depth <= 0) return i + 1;
    } else if (v === ">>>") {
      depth -= 3;
      if (depth <= 0) return i + 1;
    } else if (v === ";" || v === "{" || v === "}") {
      return idx; // Not a generic type list
    }
    i += 1;
  }
  return idx;
}

function readAnnotationsAndModifiers(tokens, startIdx) {
  const annotations = [];
  const annotationDetails = [];
  const modifiers = [];
  let i = startIdx;
  const modSet = new Set([
    "public", "protected", "private", "abstract", "static", "final",
    "synchronized", "native", "strictfp", "transient", "volatile",
    "default", "sealed", "non-sealed",
  ]);

  while (i < tokens.length) {
    const t = tokens[i];
    if (t.value === "@") {
      // Check for @interface annotation type declaration!
      if (tokens[i + 1]?.value === "interface") break;
      let j = i + 1;
      const parts = [];
      while (j < tokens.length && (tokens[j].type === "IDENT" || tokens[j].value === ".")) {
        if (tokens[j].type === "IDENT") parts.push(tokens[j].value);
        j += 1;
      }
      let argTokens = [];
      if (tokens[j]?.value === "(") {
        const afterP = skipBalancedParens(tokens, j);
        argTokens = tokens.slice(j + 1, afterP - 1);
        j = afterP;
      }
      if (parts.length > 0) {
        const fullAnno = parts.join(".");
        annotations.push(fullAnno);
        annotationDetails.push({ name: fullAnno, shortName: parts[parts.length - 1], argTokens });
      }
      i = j;
      continue;
    }
    if (t.type === "KW" && modSet.has(t.value)) {
      modifiers.push(t.value);
      i += 1;
      continue;
    }
    break;
  }
  return { annotations, annotationDetails, modifiers, nextIdx: i };
}

function readQualifiedIdent(tokens, idx) {
  const parts = [];
  let i = idx;
  while (i < tokens.length && (tokens[i].type === "IDENT" || tokens[i].type === "KW")) {
    parts.push(tokens[i].value);
    i += 1;
    if (tokens[i]?.value === ".") i += 1;
    else break;
  }
  return { text: parts.join("."), nextIdx: i };
}

function readTypeRef(tokens, idx) {
  // Skip inline type annotations like @NotNull List<String>
  let i = idx;
  while (i < tokens.length && tokens[i].value === "@") {
    i += 1;
    while (i < tokens.length && (tokens[i].type === "IDENT" || tokens[i].value === ".")) i += 1;
    if (tokens[i]?.value === "(") i = skipBalancedParens(tokens, i);
  }
  const { text, nextIdx } = readQualifiedIdent(tokens, i);
  if (!text) return { typeStr: "", baseName: "", nextIdx: idx };
  let j = nextIdx;
  if (tokens[j]?.value === "<") {
    const afterAngles = skipBalancedAngles(tokens, j);
    if (afterAngles > j) j = afterAngles;
  }
  let arrSuffix = "";
  while (tokens[j]?.value === "[" && tokens[j + 1]?.value === "]") {
    arrSuffix += "[]";
    j += 2;
  }
  if (tokens[j]?.value === "...") {
    arrSuffix += "...";
    j += 1;
  }
  const full = tokens.slice(i, j).map((t) => t.value).join("").trim() || `${text}${arrSuffix}`;
  return { typeStr: full, baseName: baseTypeName(text), nextIdx: j };
}

function parseParamList(tokens, openParenIdx) {
  const closeIdx = skipBalancedParens(tokens, openParenIdx) - 1;
  const params = [];
  if (closeIdx <= openParenIdx) return { params, nextIdx: openParenIdx + 1 };

  let i = openParenIdx + 1;
  while (i < closeIdx) {
    // Skip annotations & final
    while (i < closeIdx && (tokens[i].value === "@" || tokens[i].value === "final")) {
      if (tokens[i].value === "@") {
        i += 1;
        while (i < closeIdx && (tokens[i].type === "IDENT" || tokens[i].value === ".")) i += 1;
        if (tokens[i]?.value === "(") i = skipBalancedParens(tokens, i);
      } else {
        i += 1;
      }
    }
    const { typeStr, baseName, nextIdx } = readTypeRef(tokens, i);
    if (!typeStr) {
      while (i < closeIdx && tokens[i].value !== ",") i += 1;
      if (tokens[i]?.value === ",") i += 1;
      continue;
    }
    i = nextIdx;
    // Handle `this` receiver parameter in Java 8+
    const nameTok = tokens[i];
    let paramName = "";
    if (nameTok && (nameTok.type === "IDENT" || nameTok.value === "this") && i < closeIdx) {
      paramName = nameTok.value;
      i += 1;
      while (tokens[i]?.value === "[" && tokens[i + 1]?.value === "]") i += 2;
    }
    if (paramName && paramName !== "this") {
      params.push({ name: paramName, annotation: typeStr, baseType: baseName });
    }
    while (i < closeIdx && tokens[i].value !== ",") i += 1;
    if (tokens[i]?.value === ",") i += 1;
  }
  return { params, nextIdx: closeIdx + 1 };
}

function splitTopLevelTypeList(tokens, startIdx, stopSet) {
  const types = [];
  let i = startIdx;
  let angleDepth = 0;
  let start = i;
  while (i < tokens.length) {
    const v = tokens[i].value;
    if (angleDepth === 0 && stopSet.has(v)) break;
    if (v === "<") angleDepth += 1;
    else if (v === ">" && angleDepth > 0) angleDepth -= 1;
    else if (v === ">>" && angleDepth > 0) angleDepth = Math.max(0, angleDepth - 2);
    else if (v === "," && angleDepth === 0) {
      const ref = readTypeRef(tokens, start);
      if (ref.baseName) types.push(ref.baseName);
      start = i + 1;
    }
    i += 1;
  }
  if (start < i) {
    const ref = readTypeRef(tokens, start);
    if (ref.baseName) types.push(ref.baseName);
  }
  return { types, nextIdx: i };
}

function countCallArgs(tokens, openParenIdx, resolveVarType = null) {
  const closeIdx = skipBalancedParens(tokens, openParenIdx) - 1;
  if (closeIdx <= openParenIdx + 1) return { arity: 0, argTypes: [], endIdx: closeIdx + 1 };
  const argSpans = [];
  let argStart = openParenIdx + 1;
  let p = 0;
  let b = 0;
  let c = 0;
  let a = 0;
  for (let i = openParenIdx + 1; i < closeIdx; i += 1) {
    const v = tokens[i].value;
    if (v === "(") p += 1;
    else if (v === ")" && p > 0) p -= 1;
    else if (v === "[") b += 1;
    else if (v === "]" && b > 0) b -= 1;
    else if (v === "{") c += 1;
    else if (v === "}" && c > 0) c -= 1;
    else if (v === "<" && p === 0 && b === 0 && c === 0) a += 1;
    else if (v === ">" && a > 0 && p === 0 && b === 0 && c === 0) a -= 1;
    else if (v === "," && p === 0 && b === 0 && c === 0 && a === 0) {
      argSpans.push([argStart, i]);
      argStart = i + 1;
    }
  }
  argSpans.push([argStart, closeIdx]);

  const argTypes = argSpans.map(([s, e]) => {
    if (e <= s) return null;
    if (e === s + 1) {
      const t = tokens[s];
      if (t.type === "STRING") return "String";
      if (t.type === "CHAR") return "char";
      if (t.type === "NUMBER") {
        if (/[lL]$/.test(t.value)) return "long";
        if (/[fF]$/.test(t.value)) return "float";
        if (/[.dDeE]/.test(t.value)) return "double";
        return "int";
      }
      if (t.value === "true" || t.value === "false") return "boolean";
      if (t.type === "IDENT" && resolveVarType) return resolveVarType(t.value);
    }
    if (tokens[s]?.value === "new") {
      const tr = readTypeRef(tokens, s + 1);
      if (tr.baseName) return tr.baseName;
    }
    return null;
  });

  return { arity: argSpans.length, argTypes, endIdx: closeIdx + 1 };
}

/**
 * Extract calls, method references, lambdas, local types, field reads/writes, returns, and control flow
 * from a method/constructor/initializer token slice.
 */
function analyzeJavaBody(tokens, bodyStartIdx, bodyEndIdx, ctx) {
  const steps = [];
  const rawCalls = [];
  const returnsList = [];
  const readsFields = new Set();
  const writesFields = new Set();
  const throwsFound = new Set();
  const localVarTypes = new Map(ctx.initialLocalTypes || []);
  let hasLoops = false;
  let stepsTruncated = false;

  const pushStep = (targetList, step) => {
    if (targetList.length >= MAX_JAVA_STEPS_PER_DEF) {
      stepsTruncated = true;
      return;
    }
    targetList.push(step);
  };

  const resolveVarType = (ident) => {
    if (!ident) return null;
    if (ident === "this") return ctx.ownerClass || null;
    if (ident === "super") return ctx.superClass || null;
    if (localVarTypes.has(ident)) return localVarTypes.get(ident);
    if (ctx.fieldTypes && ctx.fieldTypes.has(ident)) return ctx.fieldTypes.get(ident);
    if (/^[A-Z][A-Za-z0-9_$]*$/.test(ident)) return ident; // Static class receiver heuristic ONLY for uppercase type names present in scope/stdlib
    return null;
  };

  const scanExpressionCalls = (start, end, targetSteps, inBranch, inLambda) => {
    let i = start;
    while (i < end) {
      const tok = tokens[i];
      if (!tok) break;

      // Nested lambda: (a, b) -> { ... } or x -> expr
      if (tok.value === "->") {
        let bodyStart = i + 1;
        if (tokens[bodyStart]?.value === "{") {
          const afterBrace = skipBalancedBraces(tokens, bodyStart);
          const cbSteps = [];
          scanBlock(bodyStart + 1, Math.min(end, afterBrace - 1), cbSteps, true, true);
          if (cbSteps.length > 0) {
            pushStep(targetSteps, {
              kind: "callback",
              line: tok.line,
              endLine: tokens[Math.min(end - 1, afterBrace - 1)]?.line || tok.line,
              label: "lambda",
              isDeferred: true,
              steps: cbSteps,
            });
          }
          i = afterBrace;
          continue;
        }
        // Expression lambda: scan until top-level `,` or `)` or `;`
        let p = 0;
        let b = 0;
        let c = 0;
        let j = bodyStart;
        while (j < end) {
          const v = tokens[j].value;
          if (v === "(") p += 1;
          else if (v === ")") {
            if (p === 0) break;
            p -= 1;
          } else if (v === "[") b += 1;
          else if (v === "]" && b > 0) b -= 1;
          else if (v === "{") c += 1;
          else if (v === "}" && c > 0) c -= 1;
          else if ((v === "," || v === ";") && p === 0 && b === 0 && c === 0) break;
          j += 1;
        }
        const cbSteps = [];
        scanExpressionCalls(bodyStart, j, cbSteps, true, true);
        if (cbSteps.length > 0) {
          pushStep(targetSteps, {
            kind: "callback",
            line: tok.line,
            endLine: tokens[Math.max(bodyStart, j - 1)]?.line || tok.line,
            label: "lambda",
            isDeferred: true,
            steps: cbSteps,
          });
        }
        i = j;
        continue;
      }

      // Method reference: Type::method, this::method, var::method, Type::new
      if (tok.value === "::" && i > start && i + 1 < end) {
        const leftTok = tokens[i - 1];
        const rightTok = tokens[i + 1];
        if (leftTok && rightTok && (rightTok.type === "IDENT" || rightTok.value === "new")) {
          const receiver = leftTok.value;
          const methodName = rightTok.value === "new" ? "<init>" : rightTok.value;
          const receiverType = resolveVarType(receiver);
          const rec = {
            kind: "method_ref",
            line: rightTok.line,
            column: rightTok.column,
            receiver,
            receiverType,
            methodName,
            arity: null,
            isConstructor: rightTok.value === "new",
            isMethodRef: true,
            isDeferred: true,
            inBranch,
            inLambda,
            expression: `${receiver}::${rightTok.value}`,
          };
          rawCalls.push(rec);
          pushStep(targetSteps, {
            kind: "call",
            line: rec.line,
            column: rec.column,
            expr: rec.expression,
            call: rec,
          });
          i += 2;
          continue;
        }
      }

      // `new ClassName<...>(args)`
      if (tok.value === "new" && i + 1 < end) {
        const typeRef = readTypeRef(tokens, i + 1);
        let j = typeRef.nextIdx;
        if (typeRef.baseName && tokens[j]?.value === "(") {
          const { arity, argTypes, endIdx } = countCallArgs(tokens, j, resolveVarType);
          const rec = {
            kind: "new",
            line: tok.line,
            column: tokens[i + 1].column,
            receiver: null,
            receiverType: typeRef.baseName,
            methodName: typeRef.baseName,
            arity,
            argTypes,
            isConstructor: true,
            isDeferred: inLambda,
            inBranch,
            inLambda,
            expression: `new ${typeRef.baseName}(...)`,
          };
          rawCalls.push(rec);
          pushStep(targetSteps, {
            kind: "call",
            line: rec.line,
            column: rec.column,
            expr: rec.expression,
            call: rec,
          });
          // Also scan constructor arguments for nested calls/lambdas
          scanExpressionCalls(j + 1, endIdx - 1, targetSteps, inBranch, inLambda);
          // Skip anonymous class body if present, scanning its methods' calls boundedly
          if (tokens[endIdx]?.value === "{") {
            const afterAnon = skipBalancedBraces(tokens, endIdx);
            scanBlock(endIdx + 1, Math.min(end, afterAnon - 1), targetSteps, true, true);
            i = afterAnon;
          } else {
            i = endIdx;
          }
          continue;
        }
      }

      // Explicit constructor chaining `this(...)` or `super(...)`
      if ((tok.value === "this" || tok.value === "super") && tokens[i + 1]?.value === "(") {
        const { arity, argTypes, endIdx } = countCallArgs(tokens, i + 1, resolveVarType);
        const targetClass = tok.value === "this" ? ctx.ownerClass : ctx.superClass;
        const rec = {
          kind: tok.value === "this" ? "this_ctor" : "super_ctor",
          line: tok.line,
          column: tok.column,
          receiver: tok.value,
          receiverType: targetClass || null,
          methodName: targetClass || tok.value,
          arity,
          argTypes,
          isConstructor: true,
          isThis: tok.value === "this",
          isSuper: tok.value === "super",
          isDeferred: inLambda,
          inBranch,
          inLambda,
          expression: `${tok.value}(...)`,
        };
        rawCalls.push(rec);
        pushStep(targetSteps, { kind: "call", line: rec.line, column: rec.column, expr: rec.expression, call: rec });
        scanExpressionCalls(i + 2, endIdx - 1, targetSteps, inBranch, inLambda);
        i = endIdx;
        continue;
      }

      // Method / function call: ident(...) or receiver.ident(...)
      if (tok.type === "IDENT" && !CONTROL_CALL_BLACKLIST.has(tok.value) && tokens[i + 1]?.value === "(") {
        let receiver = null;
        let receiverType = null;
        let exprPrefix = "";
        if (i >= start + 2 && tokens[i - 1]?.value === ".") {
          const prev = tokens[i - 2];
          if (prev && (prev.type === "IDENT" || prev.value === "this" || prev.value === "super")) {
            // Check multi-segment like System.out.println or pkg.Class.call
            if (i >= start + 4 && tokens[i - 3]?.value === "." && tokens[i - 4]?.type === "IDENT") {
              receiver = `${tokens[i - 4].value}.${prev.value}`;
              receiverType = prev.value === "out" && tokens[i - 4].value === "System" ? "PrintStream" : null;
            } else {
              receiver = prev.value;
              receiverType = resolveVarType(prev.value);
            }
            exprPrefix = `${receiver}.`;
          } else if (prev?.value === ")") {
            receiver = "<chain>";
            exprPrefix = "<chain>.";
          }
        }
        const { arity, argTypes, endIdx } = countCallArgs(tokens, i + 1, resolveVarType);
        const rec = {
          kind: "call",
          line: tok.line,
          column: tok.column,
          receiver,
          receiverType,
          methodName: tok.value,
          arity,
          argTypes,
          isConstructor: false,
          isSuper: receiver === "super",
          isThis: receiver === "this" || receiver === null,
          isDeferred: inLambda,
          inBranch,
          inLambda,
          expression: `${exprPrefix}${tok.value}(...)`,
        };
        rawCalls.push(rec);
        pushStep(targetSteps, { kind: "call", line: rec.line, column: rec.column, expr: rec.expression, call: rec });
        scanExpressionCalls(i + 2, endIdx - 1, targetSteps, inBranch, inLambda);
        i = endIdx;
        continue;
      }

      // Field reads/writes tracking (`this.field` or known class field)
      if (tok.value === "this" && tokens[i + 1]?.value === "." && tokens[i + 2]?.type === "IDENT" && tokens[i + 3]?.value !== "(") {
        const fName = tokens[i + 2].value;
        if (ctx.fieldTypes?.has(fName)) {
          if (tokens[i + 3]?.value === "=" || tokens[i + 3]?.value === "+=" || tokens[i + 3]?.value === "-=") {
            writesFields.add(fName);
          } else {
            readsFields.add(fName);
          }
        }
      }

      i += 1;
    }
  };

  const scanStatement = (stmtStart, stmtEnd, targetSteps, inBranch, inLambda) => {
    if (stmtStart >= stmtEnd) return;
    const first = tokens[stmtStart];
    if (!first) return;

    // return expr;
    if (first.value === "return") {
      const exprSlice = tokens.slice(stmtStart + 1, stmtEnd).map((t) => t.value).join(" ").trim();
      returnsList.push({ line: first.line, expr: exprSlice || "void", inBranch });
      scanExpressionCalls(stmtStart + 1, stmtEnd, targetSteps, inBranch, inLambda);
      pushStep(targetSteps, { kind: "return", line: first.line, expr: exprSlice || "void" });
      return;
    }

    // throw expr;
    if (first.value === "throw") {
      if (tokens[stmtStart + 1]?.value === "new") {
        const ref = readTypeRef(tokens, stmtStart + 2);
        if (ref.baseName) throwsFound.add(ref.baseName);
      }
      scanExpressionCalls(stmtStart + 1, stmtEnd, targetSteps, inBranch, inLambda);
      return;
    }

    // Local variable declaration: `Type name = expr;` or `var name = new Type(...);`
    let declIdx = stmtStart;
    if (tokens[declIdx]?.value === "final") declIdx += 1;
    if (tokens[declIdx]?.value === "var" && tokens[declIdx + 1]?.type === "IDENT" && tokens[declIdx + 2]?.value === "=") {
      const varName = tokens[declIdx + 1].value;
      if (tokens[declIdx + 3]?.value === "new") {
        const tr = readTypeRef(tokens, declIdx + 4);
        if (tr.baseName) localVarTypes.set(varName, tr.baseName);
      }
    } else if (tokens[declIdx]?.type === "IDENT" || (tokens[declIdx]?.type === "KW" && JAVA_PRIMITIVE_TYPES.has(tokens[declIdx].value))) {
      const tr = readTypeRef(tokens, declIdx);
      if (tr.baseName && tokens[tr.nextIdx]?.type === "IDENT") {
        const afterIdent = tokens[tr.nextIdx + 1]?.value;
        if (afterIdent === "=" || afterIdent === ";" || afterIdent === ":") {
          localVarTypes.set(tokens[tr.nextIdx].value, tr.baseName);
        }
      }
    }

    scanExpressionCalls(stmtStart, stmtEnd, targetSteps, inBranch, inLambda);
  };

  const scanBlock = (start, end, targetSteps, inBranch, inLambda) => {
    let i = start;
    while (i < end) {
      const tok = tokens[i];
      if (!tok) break;
      if (tok.value === ";" || tok.value === "}") {
        i += 1;
        continue;
      }

      // Nested block `{ ... }`
      if (tok.value === "{") {
        const after = skipBalancedBraces(tokens, i);
        scanBlock(i + 1, Math.min(end, after - 1), targetSteps, inBranch, inLambda);
        i = after;
        continue;
      }

      // if (...) { ... } else ...
      if (tok.value === "if" && tokens[i + 1]?.value === "(") {
        const afterCond = skipBalancedParens(tokens, i + 1);
        const condText = tokens.slice(i + 2, afterCond - 1).map((t) => t.value).join(" ");
        scanExpressionCalls(i + 2, afterCond - 1, targetSteps, inBranch, inLambda);
        const branches = [];
        const thenSteps = [];
        let j = afterCond;
        if (tokens[j]?.value === "{") {
          const afterThen = skipBalancedBraces(tokens, j);
          scanBlock(j + 1, Math.min(end, afterThen - 1), thenSteps, true, inLambda);
          j = afterThen;
        } else {
          let sEnd = j;
          while (sEnd < end && tokens[sEnd].value !== ";") sEnd += 1;
          scanStatement(j, sEnd, thenSteps, true, inLambda);
          j = Math.min(end, sEnd + 1);
        }
        branches.push({ label: "then", steps: thenSteps });
        let hasElse = false;
        if (tokens[j]?.value === "else") {
          hasElse = true;
          const elseSteps = [];
          j += 1;
          if (tokens[j]?.value === "{") {
            const afterElse = skipBalancedBraces(tokens, j);
            scanBlock(j + 1, Math.min(end, afterElse - 1), elseSteps, true, inLambda);
            j = afterElse;
          } else {
            let sEnd = j;
            let p = 0;
            let b = 0;
            while (sEnd < end) {
              if (tokens[sEnd].value === "(") p += 1;
              else if (tokens[sEnd].value === ")" && p > 0) p -= 1;
              else if (tokens[sEnd].value === "{") b += 1;
              else if (tokens[sEnd].value === "}" && b > 0) {
                b -= 1;
                if (b === 0) { sEnd += 1; break; }
              } else if (tokens[sEnd].value === ";" && p === 0 && b === 0) {
                sEnd += 1;
                break;
              }
              sEnd += 1;
            }
            scanBlock(j, Math.min(end, sEnd), elseSteps, true, inLambda);
            j = sEnd;
          }
          branches.push({ label: "else", steps: elseSteps });
        }
        pushStep(targetSteps, {
          kind: "branch",
          branchKind: "if",
          line: tok.line,
          condition: condText,
          hasElse,
          label: `if (${condText})`,
          branches,
        });
        i = j;
        continue;
      }

      // try { ... } catch (...) { ... } finally { ... }
      if (tok.value === "try") {
        let j = i + 1;
        if (tokens[j]?.value === "(") {
          const afterRes = skipBalancedParens(tokens, j);
          scanExpressionCalls(j + 1, afterRes - 1, targetSteps, true, inLambda);
          j = afterRes;
        }
        const branches = [];
        const trySteps = [];
        if (tokens[j]?.value === "{") {
          const afterTry = skipBalancedBraces(tokens, j);
          scanBlock(j + 1, Math.min(end, afterTry - 1), trySteps, true, inLambda);
          j = afterTry;
        }
        branches.push({ label: "try", steps: trySteps });
        while (j < end && tokens[j]?.value === "catch" && tokens[j + 1]?.value === "(") {
          const afterCatchParen = skipBalancedParens(tokens, j + 1);
          const catchLabel = tokens.slice(j + 2, afterCatchParen - 1).map((t) => t.value).join(" ");
          const cRef = readTypeRef(tokens, j + 2);
          if (cRef.baseName && tokens[cRef.nextIdx]?.type === "IDENT") {
            localVarTypes.set(tokens[cRef.nextIdx].value, cRef.baseName);
          }
          const catchSteps = [];
          j = afterCatchParen;
          if (tokens[j]?.value === "{") {
            const afterCatch = skipBalancedBraces(tokens, j);
            scanBlock(j + 1, Math.min(end, afterCatch - 1), catchSteps, true, inLambda);
            j = afterCatch;
          }
          branches.push({ label: `catch (${catchLabel})`, steps: catchSteps });
        }
        if (j < end && tokens[j]?.value === "finally" && tokens[j + 1]?.value === "{") {
          const afterFin = skipBalancedBraces(tokens, j + 1);
          const finSteps = [];
          scanBlock(j + 2, Math.min(end, afterFin - 1), finSteps, true, inLambda);
          branches.push({ label: "finally", steps: finSteps });
          j = afterFin;
        }
        pushStep(targetSteps, {
          kind: "branch",
          branchKind: "try",
          line: tok.line,
          condition: "try/catch",
          hasElse: branches.length > 1,
          label: "try / catch",
          branches,
        });
        i = j;
        continue;
      }

      // switch (...) { ... }
      if (tok.value === "switch" && tokens[i + 1]?.value === "(") {
        const afterCond = skipBalancedParens(tokens, i + 1);
        const condText = tokens.slice(i + 2, afterCond - 1).map((t) => t.value).join(" ");
        scanExpressionCalls(i + 2, afterCond - 1, targetSteps, inBranch, inLambda);
        let j = afterCond;
        const swSteps = [];
        if (tokens[j]?.value === "{") {
          const afterSw = skipBalancedBraces(tokens, j);
          scanBlock(j + 1, Math.min(end, afterSw - 1), swSteps, true, inLambda);
          j = afterSw;
        }
        pushStep(targetSteps, {
          kind: "branch",
          branchKind: "switch",
          line: tok.line,
          condition: condText,
          hasElse: true,
          label: `switch (${condText})`,
          branches: [{ label: "cases", steps: swSteps }],
        });
        i = j;
        continue;
      }

      // for / while / do loops
      if ((tok.value === "for" || tok.value === "while") && tokens[i + 1]?.value === "(") {
        hasLoops = true;
        const afterHdr = skipBalancedParens(tokens, i + 1);
        const hdrText = tokens.slice(i + 2, afterHdr - 1).map((t) => t.value).join(" ");
        // Enhanced for loop variable type
        const tr = readTypeRef(tokens, i + 2);
        if (tr.baseName && tokens[tr.nextIdx]?.type === "IDENT" && tokens[tr.nextIdx + 1]?.value === ":") {
          localVarTypes.set(tokens[tr.nextIdx].value, tr.baseName);
        }
        scanExpressionCalls(i + 2, afterHdr - 1, targetSteps, true, inLambda);
        const loopSteps = [];
        let j = afterHdr;
        if (tokens[j]?.value === "{") {
          const afterLoop = skipBalancedBraces(tokens, j);
          scanBlock(j + 1, Math.min(end, afterLoop - 1), loopSteps, true, inLambda);
          j = afterLoop;
        } else {
          let sEnd = j;
          while (sEnd < end && tokens[sEnd].value !== ";") sEnd += 1;
          scanStatement(j, sEnd, loopSteps, true, inLambda);
          j = Math.min(end, sEnd + 1);
        }
        pushStep(targetSteps, {
          kind: "loop",
          line: tok.line,
          iterExpr: hdrText,
          steps: loopSteps,
        });
        i = j;
        continue;
      }
      if (tok.value === "do" && tokens[i + 1]?.value === "{") {
        hasLoops = true;
        const afterDo = skipBalancedBraces(tokens, i + 1);
        const loopSteps = [];
        scanBlock(i + 2, Math.min(end, afterDo - 1), loopSteps, true, inLambda);
        let j = afterDo;
        if (tokens[j]?.value === "while" && tokens[j + 1]?.value === "(") {
          j = skipBalancedParens(tokens, j + 1);
          if (tokens[j]?.value === ";") j += 1;
        }
        pushStep(targetSteps, { kind: "loop", line: tok.line, iterExpr: "do-while", steps: loopSteps });
        i = j;
        continue;
      }

      // Generic statement terminated by `;` (skipping balanced parens/braces)
      let stmtEnd = i;
      let p = 0;
      let b = 0;
      while (stmtEnd < end) {
        const v = tokens[stmtEnd].value;
        if (v === "(") p += 1;
        else if (v === ")" && p > 0) p -= 1;
        else if (v === "{") b += 1;
        else if (v === "}") {
          if (b > 0) b -= 1;
          else break;
        } else if (v === ";" && p === 0 && b === 0) {
          break;
        }
        stmtEnd += 1;
      }
      scanStatement(i, stmtEnd, targetSteps, inBranch, inLambda);
      i = stmtEnd < end && tokens[stmtEnd].value === ";" ? stmtEnd + 1 : stmtEnd;
    }
  };

  scanBlock(bodyStartIdx, bodyEndIdx, steps, false, false);

  return {
    steps,
    rawCalls,
    returnsList,
    readsFields: Array.from(readsFields),
    writesFields: Array.from(writesFields),
    throwsFound: Array.from(throwsFound),
    limits: {
      hasLoops,
      stepsTruncated,
      totalTopOps: steps.length,
    },
  };
}

/**
 * Parse a single `.java` file boundedly into packages, imports, types (class/interface/enum/record/@interface),
 * inheritance, constructors, overloaded methods, generics, annotations, lambdas, streams, exceptions, and main().
 */
function parseJavaFile(relPath, source, options = {}) {
  const maxTokens = Number.isInteger(options.maxTokens) ? options.maxTokens : MAX_JAVA_TOKENS;
  const maxDefs = Number.isInteger(options.maxDefs) ? options.maxDefs : MAX_JAVA_DEFS;
  const { tokens, lineCount, tokensCapped } = tokenizeJava(source, maxTokens);

  let packageName = "";
  let packageLine = null;
  const imports = [];
  const defs = [];
  const defsById = new Map();
  let defsTruncated = false;

  const pushDef = (def) => {
    if (defs.length >= maxDefs) {
      defsTruncated = true;
      return false;
    }
    defs.push(def);
    defsById.set(def.id, def);
    return true;
  };

  let i = 0;
  // Parse top-level package & imports
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.value === "package") {
      const { text, nextIdx } = readQualifiedIdent(tokens, i + 1);
      if (text) {
        packageName = text;
        packageLine = tok.line;
      }
      while (i < tokens.length && tokens[i].value !== ";") i += 1;
      i += 1;
      continue;
    }
    if (tok.value === "import") {
      let j = i + 1;
      const isStatic = tokens[j]?.value === "static";
      if (isStatic) j += 1;
      const parts = [];
      let isWildcard = false;
      while (j < tokens.length && tokens[j].value !== ";") {
        if (tokens[j].value === "*") {
          isWildcard = true;
        } else if (tokens[j].type === "IDENT" || tokens[j].type === "KW") {
          parts.push(tokens[j].value);
        }
        j += 1;
      }
      if (parts.length > 0) {
        const rawPath = isWildcard ? `${parts.join(".")}.*` : parts.join(".");
        const isExternalStd = JAVA_STDLIB_PREFIXES.some((p) => rawPath.startsWith(p));
        imports.push({
          line: tok.line,
          column: tok.column,
          isStatic,
          isWildcard,
          rawPath,
          parts,
          isExternalStd,
        });
      }
      i = j + 1;
      continue;
    }
    if (tok.value === ";") {
      i += 1;
      continue;
    }
    break;
  }

  const parseTypeMembers = (bodyStart, bodyEnd, ownerDef, outerClassChain) => {
    const fieldTypes = ownerDef.fieldTypes;
    const methodNameCounts = new Map();
    const rawMembers = [];
    let k = bodyStart;

    while (k < bodyEnd) {
      const tok = tokens[k];
      if (!tok || tok.value === ";" || tok.value === "}") {
        k += 1;
        continue;
      }

      // Static or instance initializer block `{ ... }` or `static { ... }`
      if (tok.value === "{" || (tok.value === "static" && tokens[k + 1]?.value === "{")) {
        const braceIdx = tok.value === "{" ? k : k + 1;
        k = skipBalancedBraces(tokens, braceIdx);
        continue;
      }

      const { annotations, annotationDetails, modifiers, nextIdx } = readAnnotationsAndModifiers(tokens, k);
      k = nextIdx;
      if (k >= bodyEnd) break;

      // Enum constants section at start of enum body (before `;` or member declarations)
      if (ownerDef.kind === "enum" && tokens[k].type === "IDENT" && (tokens[k + 1]?.value === "," || tokens[k + 1]?.value === ";" || (tokens[k + 1]?.value === "(" && tokens[skipBalancedParens(tokens, k + 1)]?.value !== "{"))) {
        while (k < bodyEnd && tokens[k].value !== ";" && tokens[k].value !== "}") {
          if (tokens[k].value === "(") k = skipBalancedParens(tokens, k);
          else if (tokens[k].value === "{") k = skipBalancedBraces(tokens, k);
          else k += 1;
        }
        if (tokens[k]?.value === ";") k += 1;
        continue;
      }

      // Nested type declaration (`class`, `interface`, `enum`, `record`, `@interface`)
      const isAnnoType = tokens[k]?.value === "@" && tokens[k + 1]?.value === "interface";
      const curVal = tokens[k]?.value;
      if (isAnnoType || curVal === "class" || curVal === "interface" || curVal === "enum" || curVal === "record") {
        k = parseTypeDeclaration(k, bodyEnd, annotations, modifiers, outerClassChain, ownerDef.id, annotationDetails);
        continue;
      }

      // Optional method generic type params `<T extends ...>`
      let methodTypeParams = "";
      if (tokens[k]?.value === "<") {
        const afterTp = skipBalancedAngles(tokens, k);
        if (afterTp > k) {
          methodTypeParams = tokens.slice(k, afterTp).map((t) => t.value).join("");
          k = afterTp;
        }
      }

      // Check constructor: `ClassName(params)`
      const isConstructor =
        tokens[k]?.type === "IDENT" &&
        tokens[k].value === ownerDef.name &&
        tokens[k + 1]?.value === "(";

      if (isConstructor) {
        const ctorTok = tokens[k];
        const { params, nextIdx: afterParams } = parseParamList(tokens, k + 1);
        let j = afterParams;
        const throwsTypes = [];
        if (tokens[j]?.value === "throws") {
          const thr = splitTopLevelTypeList(tokens, j + 1, new Set(["{", ";"]));
          throwsTypes.push(...thr.types);
          j = thr.nextIdx;
        }
        let endLine = ctorTok.line;
        let bodyData = { steps: [], rawCalls: [], returnsList: [], readsFields: [], writesFields: [], throwsFound: [], limits: { hasLoops: false, stepsTruncated: false, totalTopOps: 0 } };
        if (tokens[j]?.value === "{") {
          const afterBrace = skipBalancedBraces(tokens, j);
          endLine = tokens[Math.min(bodyEnd - 1, afterBrace - 1)]?.line || ctorTok.line;
          const initLocals = new Map();
          for (const p of params) initLocals.set(p.name, p.baseType);
          bodyData = analyzeJavaBody(tokens, j + 1, Math.min(bodyEnd, afterBrace - 1), {
            ownerClass: ownerDef.name,
            superClass: ownerDef.extendsTypes?.[0] || null,
            fieldTypes,
            initialLocalTypes: initLocals,
          });
          j = afterBrace;
        } else if (tokens[j]?.value === ";") {
          j += 1;
        }

        const paramTypes = params.map((p) => p.baseType || "Object");
        methodNameCounts.set(ownerDef.name, (methodNameCounts.get(ownerDef.name) || 0) + 1);
        rawMembers.push({
          kind: "method",
          isConstructor: true,
          name: ownerDef.name,
          line: ctorTok.line,
          endLine,
          selectionColumn: ctorTok.column,
          modifiers,
          annotations,
          annotationDetails,
          typeParams: methodTypeParams,
          params,
          paramTypes,
          arity: params.length,
          returnType: ownerDef.name,
          throwsTypes: Array.from(new Set([...throwsTypes, ...bodyData.throwsFound])),
          ...bodyData,
        });
        k = j;
        continue;
      }

      // Return type / field type
      const retRef = readTypeRef(tokens, k);
      if (!retRef.typeStr) {
        k += 1;
        continue;
      }
      k = retRef.nextIdx;
      const memberTok = tokens[k];
      if (!memberTok || memberTok.type !== "IDENT") {
        while (k < bodyEnd && tokens[k].value !== ";" && tokens[k].value !== "}") k += 1;
        if (tokens[k]?.value === ";") k += 1;
        continue;
      }

      // Method declaration: `ReturnType methodName(params) [throws ...] { ... } | ;`
      if (tokens[k + 1]?.value === "(") {
        const { params, nextIdx: afterParams } = parseParamList(tokens, k + 1);
        let j = afterParams;
        while (tokens[j]?.value === "[" && tokens[j + 1]?.value === "]") j += 2;
        const throwsTypes = [];
        if (tokens[j]?.value === "throws") {
          const thr = splitTopLevelTypeList(tokens, j + 1, new Set(["{", ";", "default"]));
          throwsTypes.push(...thr.types);
          j = thr.nextIdx;
        }
        // Annotation default value `default ...;`
        if (tokens[j]?.value === "default") {
          while (j < bodyEnd && tokens[j].value !== ";") j += 1;
        }

        let endLine = memberTok.line;
        let isDeclaration = false;
        let bodyData = { steps: [], rawCalls: [], returnsList: [], readsFields: [], writesFields: [], throwsFound: [], limits: { hasLoops: false, stepsTruncated: false, totalTopOps: 0 } };
        if (tokens[j]?.value === "{") {
          const afterBrace = skipBalancedBraces(tokens, j);
          endLine = tokens[Math.min(bodyEnd - 1, afterBrace - 1)]?.line || memberTok.line;
          const initLocals = new Map();
          for (const p of params) initLocals.set(p.name, p.baseType);
          bodyData = analyzeJavaBody(tokens, j + 1, Math.min(bodyEnd, afterBrace - 1), {
            ownerClass: ownerDef.name,
            superClass: ownerDef.extendsTypes?.[0] || null,
            fieldTypes,
            initialLocalTypes: initLocals,
          });
          j = afterBrace;
        } else {
          isDeclaration = true;
          while (j < bodyEnd && tokens[j].value !== ";") j += 1;
          if (tokens[j]?.value === ";") j += 1;
        }

        const isMain =
          memberTok.value === "main" &&
          retRef.baseName === "void" &&
          (params.length === 0 || (params.length === 1 && /String(?:\[\]|\.\.\.)/.test(params[0].annotation)));
        const paramTypes = params.map((p) => p.baseType || "Object");
        methodNameCounts.set(memberTok.value, (methodNameCounts.get(memberTok.value) || 0) + 1);
        rawMembers.push({
          kind: isMain ? "entrypoint" : "method",
          isConstructor: false,
          isMain,
          isDeclaration,
          isStatic: modifiers.includes("static"),
          isAbstract: modifiers.includes("abstract") || ownerDef.kind === "interface",
          name: memberTok.value,
          line: memberTok.line,
          endLine,
          selectionColumn: memberTok.column,
          modifiers,
          annotations,
          annotationDetails,
          typeParams: methodTypeParams,
          params,
          paramTypes,
          arity: params.length,
          returnType: retRef.typeStr,
          throwsTypes: Array.from(new Set([...throwsTypes, ...bodyData.throwsFound])),
          ...bodyData,
        });
        k = j;
        continue;
      }

      // Field declaration(s): `private final Repo repo, backup;`
      let fk = k;
      while (fk < bodyEnd) {
        if (tokens[fk]?.type === "IDENT") {
          fieldTypes.set(tokens[fk].value, retRef.baseName);
          fk += 1;
          while (tokens[fk]?.value === "[" && tokens[fk + 1]?.value === "]") fk += 2;
        }
        if (tokens[fk]?.value === "=") {
          fk += 1;
          let p = 0;
          let b = 0;
          while (fk < bodyEnd) {
            const v = tokens[fk].value;
            if (v === "(") p += 1;
            else if (v === ")" && p > 0) p -= 1;
            else if (v === "{") b += 1;
            else if (v === "}" && b > 0) b -= 1;
            else if ((v === "," || v === ";") && p === 0 && b === 0) break;
            fk += 1;
          }
        }
        if (tokens[fk]?.value === ",") {
          fk += 1;
          continue;
        }
        if (tokens[fk]?.value === ";") {
          fk += 1;
          break;
        }
        fk += 1;
      }
      k = fk;
    }

    // Record Phase 3 Java routes (Spring/JAX-RS), native methods, and class metadata
    const extractAnnoPath = (argToks) => {
      if (!Array.isArray(argToks) || argToks.length === 0) return null;
      if (argToks[0]?.type === "STRING" && (argToks.length === 1 || argToks[1]?.value === ",")) {
        return argToks[0].value;
      }
      for (let ai = 0; ai < argToks.length - 2; ai += 1) {
        if ((argToks[ai].value === "value" || argToks[ai].value === "path") && argToks[ai + 1].value === "=" && argToks[ai + 2]?.type === "STRING") {
          return argToks[ai + 2].value;
        }
      }
      return null;
    };
    const joinJavaRoute = (pfx, sub) => {
      const p = String(pfx || "").trim().replace(/\/+$/, "");
      let s = String(sub || "").trim();
      if (!s) return p || "/";
      if (!s.startsWith("/")) s = `/${s}`;
      return !p || p === "/" ? s : s === "/" ? p : `${p}${s}`;
    };
    let classRoutePrefix = "";
    for (const ad of ownerDef.annotationDetails || []) {
      if (ad.shortName === "RequestMapping" || ad.shortName === "Path") {
        const pStr = extractAnnoPath(ad.argTokens);
        if (pStr) classRoutePrefix = pStr;
      }
    }
    for (const m of rawMembers) {
      const qualBase = `${outerClassChain.join(".")}.${m.name}`;
      const defId = `java:${relPath}:${qualBase}(${m.paramTypes.join(",")})@L${m.line}`;

      if (m.modifiers.includes("native")) {
        javaIntegrationRefs.nativeMethods.push({
          className: outerClassChain.join("."),
          fullClass: packageName ? `${packageName}.${outerClassChain.join(".")}` : outerClassChain.join("."),
          methodName: m.name,
          line: m.line,
          col: m.selectionColumn || 1,
          ownerId: defId,
        });
      }

      const mAnnos = m.annotationDetails || [];
      let subPath = null;
      const mHttpMethods = [];
      let producesSse = /SseEmitter|ServerSentEvent/.test(String(m.returnType || ""));
      for (const ad of mAnnos) {
        if (ad.shortName === "GetMapping" || ad.shortName === "GET") {
          mHttpMethods.push("GET");
          subPath = extractAnnoPath(ad.argTokens) || subPath || "";
        } else if (ad.shortName === "PostMapping" || ad.shortName === "POST") {
          mHttpMethods.push("POST");
          subPath = extractAnnoPath(ad.argTokens) || subPath || "";
        } else if (ad.shortName === "PutMapping" || ad.shortName === "PUT") {
          mHttpMethods.push("PUT");
          subPath = extractAnnoPath(ad.argTokens) || subPath || "";
        } else if (ad.shortName === "DeleteMapping" || ad.shortName === "DELETE") {
          mHttpMethods.push("DELETE");
          subPath = extractAnnoPath(ad.argTokens) || subPath || "";
        } else if (ad.shortName === "PatchMapping" || ad.shortName === "PATCH") {
          mHttpMethods.push("PATCH");
          subPath = extractAnnoPath(ad.argTokens) || subPath || "";
        } else if (ad.shortName === "Path") {
          subPath = extractAnnoPath(ad.argTokens) || subPath || "";
        } else if (ad.shortName === "RequestMapping") {
          subPath = extractAnnoPath(ad.argTokens) || subPath || "";
          const joinedArgs = ad.argTokens.map((x) => x.value).join(" ");
          for (const hm of ["GET", "POST", "PUT", "DELETE", "PATCH"]) {
            if (joinedArgs.includes(`RequestMethod.${hm}`)) mHttpMethods.push(hm);
          }
          if (joinedArgs.includes("text/event-stream") || joinedArgs.includes("TEXT_EVENT_STREAM")) producesSse = true;
        } else if (ad.shortName === "Produces") {
          const joinedArgs = ad.argTokens.map((x) => x.value).join(" ");
          if (joinedArgs.includes("text/event-stream") || joinedArgs.includes("TEXT_EVENT_STREAM")) producesSse = true;
        }
        const joinedArgsAll = ad.argTokens.map((x) => x.value).join(" ");
        if (joinedArgsAll.includes("text/event-stream") || joinedArgsAll.includes("TEXT_EVENT_STREAM")) producesSse = true;
      }
      if (mHttpMethods.length > 0 && (subPath !== null || classRoutePrefix)) {
        const fullRoute = joinJavaRoute(classRoutePrefix, subPath || "");
        for (const hm of mHttpMethods) {
          javaIntegrationRefs.routes.push({
            method: hm,
            path: fullRoute,
            line: m.line,
            col: m.selectionColumn || 1,
            ownerId: defId,
            ownerName: qualBase,
            sse: producesSse,
            framework: "spring/jaxrs",
          });
        }
      }
    }

    // Materialize method/constructor definitions with overload-safe IDs
    for (const m of rawMembers) {
      const isOverloaded = (methodNameCounts.get(m.name) || 0) > 1;
      const sigParams = m.paramTypes.join(", ");
      const qualBase = `${outerClassChain.join(".")}.${m.name}`;
      const displayQual = isOverloaded || m.isConstructor ? `${qualBase}(${sigParams})` : qualBase;
      const defId = `java:${relPath}:${qualBase}(${m.paramTypes.join(",")})@L${m.line}`;
      const paramSig = m.params.map((p) => `${p.annotation} ${p.name}`).join(", ");
      const signature = m.isConstructor
        ? `${m.name}(${paramSig})${m.throwsTypes.length ? ` throws ${m.throwsTypes.join(", ")}` : ""}`
        : `${m.returnType} ${m.name}(${paramSig})${m.throwsTypes.length ? ` throws ${m.throwsTypes.join(", ")}` : ""}`;

      pushDef({
        id: defId,
        file: relPath,
        kind: m.kind,
        isConstructor: m.isConstructor,
        isMain: Boolean(m.isMain),
        isDeclaration: Boolean(m.isDeclaration),
        isStatic: Boolean(m.isStatic),
        isAbstract: Boolean(m.isAbstract),
        entryKind: m.isMain ? "java_main" : undefined,
        name: m.name,
        qualname: displayQual,
        qualBase,
        line: m.line,
        endLine: m.endLine,
        selectionColumn: m.selectionColumn,
        ownerClass: outerClassChain.join("."),
        parentId: ownerDef.id,
        signature,
        modifiers: m.modifiers,
        annotations: m.annotations,
        typeParams: m.typeParams,
        params: m.params,
        paramTypes: m.paramTypes,
        arity: m.arity,
        overloadCount: methodNameCounts.get(m.name) || 1,
        returns: m.returnType,
        throwsTypes: m.throwsTypes,
        steps: m.steps,
        rawCalls: m.rawCalls,
        returnsList: m.returnsList,
        readsFields: m.readsFields,
        writesFields: m.writesFields,
        limits: m.limits,
      });
    }
  };

  const parseTypeDeclaration = (kwIdx, limitIdx, annotations, modifiers, outerClassChain, parentId, annotationDetails = []) => {
    let k = kwIdx;
    let typeKind = "class";
    if (tokens[k]?.value === "@" && tokens[k + 1]?.value === "interface") {
      typeKind = "interface";
      k += 2;
    } else {
      const kw = tokens[k]?.value;
      if (kw === "interface") typeKind = "interface";
      else if (kw === "enum") typeKind = "enum";
      else if (kw === "record") typeKind = "class";
      k += 1;
    }
    const isRecord = tokens[kwIdx]?.value === "record";
    const isAnnotationType = tokens[kwIdx]?.value === "@";

    const nameTok = tokens[k];
    if (!nameTok || nameTok.type !== "IDENT") return k + 1;
    const typeName = nameTok.value;
    k += 1;

    let typeParams = "";
    if (tokens[k]?.value === "<") {
      const afterTp = skipBalancedAngles(tokens, k);
      if (afterTp > k) {
        typeParams = tokens.slice(k, afterTp).map((t) => t.value).join("");
        k = afterTp;
      }
    }

    const fieldTypes = new Map();
    let recordParams = [];
    if (isRecord && tokens[k]?.value === "(") {
      const parsedRec = parseParamList(tokens, k);
      recordParams = parsedRec.params;
      for (const rp of recordParams) fieldTypes.set(rp.name, rp.baseType);
      k = parsedRec.nextIdx;
    }

    const extendsTypes = [];
    const implementsTypes = [];
    const permitsTypes = [];
    while (k < limitIdx && tokens[k]?.value !== "{") {
      if (tokens[k].value === "extends") {
        const res = splitTopLevelTypeList(tokens, k + 1, new Set(["implements", "permits", "{"]));
        extendsTypes.push(...res.types);
        k = res.nextIdx;
      } else if (tokens[k].value === "implements") {
        const res = splitTopLevelTypeList(tokens, k + 1, new Set(["extends", "permits", "{"]));
        implementsTypes.push(...res.types);
        k = res.nextIdx;
      } else if (tokens[k].value === "permits") {
        const res = splitTopLevelTypeList(tokens, k + 1, new Set(["extends", "implements", "{"]));
        permitsTypes.push(...res.types);
        k = res.nextIdx;
      } else {
        k += 1;
      }
    }

    let endLine = nameTok.line;
    let bodyStart = k;
    let bodyEnd = k;
    if (tokens[k]?.value === "{") {
      const afterBrace = skipBalancedBraces(tokens, k);
      bodyStart = k + 1;
      bodyEnd = Math.min(limitIdx, afterBrace - 1);
      endLine = tokens[bodyEnd]?.line || nameTok.line;
      k = afterBrace;
    }

    const classChain = [...outerClassChain, typeName];
    const qualname = classChain.join(".");
    const fullQual = packageName ? `${packageName}.${qualname}` : qualname;
    const defId = `java:${relPath}:${qualname}@L${nameTok.line}`;
    const bases = [...extendsTypes, ...implementsTypes];

    const typeDef = {
      id: defId,
      file: relPath,
      kind: typeKind,
      isRecord,
      isAnnotationType,
      isAbstract: modifiers.includes("abstract") || typeKind === "interface",
      name: typeName,
      qualname,
      qualBase: qualname,
      fullQual,
      packageName,
      line: nameTok.line,
      endLine,
      selectionColumn: nameTok.column,
      parentId: parentId || null,
      modifiers,
      annotations,
      annotationDetails,
      typeParams,
      bases,
      extendsTypes,
      implementsTypes,
      permitsTypes,
      fieldTypes,
      recordParams,
      signature: `${isAnnotationType ? "@interface" : isRecord ? "record" : typeKind} ${typeName}${typeParams}${bases.length ? ` : ${bases.join(", ")}` : ""}`,
      steps: [],
    };
    pushDef(typeDef);

    // Emit canonical constructor record for Java `record` if no explicit compact/canonical constructor parsed
    if (bodyEnd > bodyStart) {
      parseTypeMembers(bodyStart, bodyEnd, typeDef, classChain);
    }
    return k;
  };

  const javaIntegrationRefs = {
    routes: [],
    serverListens: [],
    httpRequests: [],
    subprocesses: [],
    nativeLoads: [],
    nativeMethods: [],
    routerMounts: [],
    configBindings: [],
  };

  // Parse top-level type declarations
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.value === ";") {
      i += 1;
      continue;
    }
    const { annotations, annotationDetails, modifiers, nextIdx } = readAnnotationsAndModifiers(tokens, i);
    i = nextIdx;
    if (i >= tokens.length) break;

    const isAnnoType = tokens[i]?.value === "@" && tokens[i + 1]?.value === "interface";
    const curVal = tokens[i]?.value;
    if (isAnnoType || curVal === "class" || curVal === "interface" || curVal === "enum" || curVal === "record") {
      i = parseTypeDeclaration(i, tokens.length, annotations, modifiers, [], null, annotationDetails);
    } else {
      i += 1;
    }
  }

  // Pre-index token bounds per line for O(method_lines) scoped lookups (zero full-file rescans per token)
  const lineFirstTok = new Map();
  const lineLastTok = new Map();
  for (let k = 0; k < tokens.length; k += 1) {
    const ln = tokens[k].line;
    if (!lineFirstTok.has(ln)) lineFirstTok.set(ln, k);
    lineLastTok.set(ln, k);
  }
  const getDefTokRange = (d) => {
    if (!d) return [0, 0];
    const sLn = d.line || 1;
    const eLn = d.endLine || sLn;
    let startIdx = -1;
    let endIdx = -1;
    for (let ln = sLn; ln <= eLn; ln += 1) {
      if (lineFirstTok.has(ln)) {
        if (startIdx === -1) startIdx = lineFirstTok.get(ln);
        endIdx = lineLastTok.get(ln) + 1;
      }
    }
    return startIdx !== -1 ? [startIdx, endIdx] : [0, 0];
  };
  const splitTopLevelArgs = (openParenIdx, closeAfterIdx) => {
    const args = [];
    if (openParenIdx < 0 || closeAfterIdx <= openParenIdx + 1) return args;
    const limit = tokens[closeAfterIdx - 1]?.value === ")" ? closeAfterIdx - 1 : closeAfterIdx;
    let argStart = openParenIdx + 1;
    let depth = 0;
    for (let k = openParenIdx + 1; k < limit; k += 1) {
      const v = tokens[k].value;
      if (v === "(" || v === "[" || v === "{") depth += 1;
      else if ((v === ")" || v === "]" || v === "}") && depth > 0) depth -= 1;
      else if (v === "," && depth === 0) {
        if (k > argStart) args.push([argStart, k]);
        argStart = k + 1;
      }
    }
    if (limit > argStart) args.push([argStart, limit]);
    return args;
  };
  const collectPathVarLiterals = (startIdx, endIdx) => {
    const out = new Set();
    let sawCall = false;
    for (let k = startIdx; k < endIdx; k += 1) {
      const matchPathOf = tokens[k].value === "Path" && tokens[k + 1]?.value === "." && tokens[k + 2]?.value === "of" && tokens[k + 3]?.value === "(";
      const matchPathsGet = tokens[k].value === "Paths" && tokens[k + 1]?.value === "." && tokens[k + 2]?.value === "get" && tokens[k + 3]?.value === "(";
      const matchNewFile = tokens[k].value === "new" && tokens[k + 1]?.value === "File" && tokens[k + 2]?.value === "(";
      if (!matchPathOf && !matchPathsGet && !matchNewFile) continue;
      sawCall = true;
      const callOpen = matchNewFile ? k + 2 : k + 3;
      const callAfter = skipBalancedParens(tokens, callOpen);
      const callArgs = splitTopLevelArgs(callOpen, callAfter);
      if (callArgs.length >= 1 && callArgs[0][1] - callArgs[0][0] === 1 && tokens[callArgs[0][0]].type === "STRING") {
        const segs = [];
        let allStr = true;
        for (const [as, ae] of callArgs) {
          if (ae - as === 1 && tokens[as].type === "STRING") segs.push(tokens[as].value);
          else { allStr = false; break; }
        }
        if (allStr && segs.length > 0) out.add(segs.join("/").replace(/\\/g, "/"));
      }
    }
    return { sawCall, paths: out };
  };

  // Bounded linear scan of parsed Java tokens (comments already stripped) for System.loadLibrary, ProcessBuilder, HttpServer, HttpRequest
  const javaMethodsByLine = defs
    .filter((d) => d.kind === "method" || d.kind === "entrypoint" || d.kind === "constructor")
    .sort((a, b) => (a.line || 0) - (b.line || 0));
  const findOwnerAtLine = (line) => {
    for (let mi = javaMethodsByLine.length - 1; mi >= 0; mi -= 1) {
      const d = javaMethodsByLine[mi];
      if ((d.line || 0) <= line && (d.endLine || d.line || 0) >= line) return d;
    }
    return null;
  };
  const methodBodies = new Map();
  const methodBody = (def) => {
    if (!methodBodies.has(def.id)) {
      const [lo, hi] = getDefTokRange(def);
      let idx = lo;
      while (idx < hi && !(tokens[idx].line === def.line && tokens[idx].column === def.selectionColumn &&
             tokens[idx].value === def.name && tokens[idx + 1]?.value === "(")) idx += 1;
      if (idx < hi) idx = skipBalancedParens(tokens, idx + 1);
      while (idx < hi && !["{", ";"].includes(tokens[idx].value)) idx += 1;
      methodBodies.set(def.id, tokens[idx]?.value === "{" ? [idx + 1, skipBalancedBraces(tokens, idx) - 1] : [0, 0]);
    }
    return methodBodies.get(def.id);
  };
  const isWrite = (k) => /^(?:=|[+*/%&|^<>-]+=|\+\+|--)$/.test(tokens[k]?.value || "");
  const scalarTypes = new Set(["int", "long", "byte", "short", "char", "Integer", "String", "var"]);
  const literalAt = (k) => tokens[k]?.type === "STRING" ? tokens[k].value :
    tokens[k]?.type === "NUMBER" && /^\d+$/.test(tokens[k].value) ? Number(tokens[k].value) : null;
  const methodsFor = (owner, name) => javaMethodsByLine.filter((d) => d.ownerClass === owner && (!name || d.name === name));

  // Follow a unique straight-line initializer, parameter, or single-return helper.
  // An argv reassignment can establish a launch default, never an active port.
  const scalar = (lo, hi, def, bindings = new Map(), depth = 0) => {
    if (depth > 6 || hi <= lo) return null;
    const lit = hi - lo === 1 ? literalAt(lo) : null;
    if (lit !== null) return { value: lit };
    if (!def) return null;
    const [start, end] = methodBody(def);
    if (hi - lo === 1) {
      const name = tokens[lo].value;
      if (tokens[lo].type !== "IDENT") return null;
      let initial = null;
      let conditional = false;
      let braces = 0;
      let parens = 0;
      for (let k = start; k < lo && k < end; k += 1) {
        const tok = tokens[k].value;
        if (tok === "{") braces += 1;
        if (tok === "}") braces -= 1;
        if (tok === "(") parens += 1;
        if (tok === ")") parens -= 1;
        if (tok !== name || tokens[k - 1]?.value === ".") continue;
        if (["++", "--"].includes(tokens[k - 1]?.value)) return null;
        if (!isWrite(k + 1)) continue;
        let stop = k + 2;
        while (stop < lo && tokens[stop].value !== ";") stop += 1;
        if (stop >= lo || tokens[k + 1].value !== "=") return null;
        const isLocalDecl = scalarTypes.has(tokens[k - 1]?.value);
        if (!initial && isLocalDecl && braces === 0 && parens === 0 &&
            [";", "{", "}"].includes(tokens[k - (tokens[k - 2]?.value === "final" ? 3 : 2)]?.value)) {
          initial = scalar(k + 2, stop, def, bindings, depth + 1);
          if (!initial) return null;
        } else if (initial && !isLocalDecl && braces > 0 && def.kind === "entrypoint" && def.params?.length === 1 &&
            tokens[k + 2].value === "Integer" && tokens[k + 3]?.value === "." && tokens[k + 4]?.value === "parseInt" &&
            tokens[k + 5]?.value === "(" && tokens[k + 6]?.value === def.params[0].name && tokens[k + 7]?.value === "[" &&
            tokens[stop - 2]?.value === "]" && tokens[stop - 1]?.value === ")") {
          conditional = true;
        } else return null;
      }
      return initial ? { ...initial, conditional: Boolean(initial.conditional || conditional) } : bindings.get(name) || null;
    }
    if (tokens[lo]?.type === "IDENT" && tokens[lo + 1]?.value === "(" && skipBalancedParens(tokens, lo + 1) === hi) {
      const helpers = methodsFor(def.ownerClass, tokens[lo].value);
      if (helpers.length !== 1) return null;
      const [helper] = helpers;
      const args = splitTopLevelArgs(lo + 1, hi);
      const [bodyStart, bodyEnd] = methodBody(helper);
      if (args.length !== helper.params?.length || tokens[bodyStart]?.value !== "return" ||
          tokens[bodyEnd - 1]?.value !== ";") return null;
      const values = new Map(helper.params.map((p, i) => [p.name, scalar(...args[i], def, bindings, depth + 1)]));
      return scalar(bodyStart + 1, bodyEnd - 1, helper, values, depth + 1);
    }
    return null;
  };

  const constructorScalar = (lo, hi, listener, serverVar) => {
    const explicit = tokens[lo]?.value === "this" && tokens[lo + 1]?.value === ".";
    const field = tokens[lo + (explicit ? 2 : 0)];
    if (!listener || hi - lo !== (explicit ? 3 : 1) || field?.type !== "IDENT" || !serverVar) return null;
    const own = methodsFor(listener.ownerClass);
    const constructors = own.filter((d) => d.isConstructor);
    if (constructors.length !== 1 || (!explicit && listener.params?.some((p) => p.name === field.value))) return null;
    const [ctor] = constructors;
    let assignment = null;
    let started = false;
    for (const d of own) {
      const [s, e] = methodBody(d);
      let local = d.params?.some((p) => p.name === field.value);
      let depth = 0;
      for (let k = s; k < e; k += 1) {
        if (tokens[k].value === "{") depth += 1;
        if (tokens[k].value === "}") depth -= 1;
        if (d === listener && tokens[k].value === serverVar && tokens[k + 1]?.value === "." &&
            tokens[k + 2]?.value === "start" && tokens[k + 3]?.value === "(" && tokens[k + 4]?.value === ")") started = true;
        if (tokens[k].value !== field.value) continue;
        const onThis = tokens[k - 2]?.value === "this" && tokens[k - 1]?.value === ".";
        if (scalarTypes.has(tokens[k - 1]?.value)) local = true;
        if (!explicit && d === listener && k === lo && local) return null;
        if (!isWrite(k + 1) && !["++", "--"].includes(tokens[k - 1]?.value)) continue;
        if (!onThis && local) continue;
        if (d !== ctor || assignment || depth !== 0 || !onThis ||
            tokens[k + 1]?.value !== "=") return null;
        let stop = k + 2;
        while (stop < e && tokens[stop].value !== ";") stop += 1;
        assignment = [k + 2, stop];
      }
    }
    if (!started || !assignment) return null;
    const mains = own.filter((d) => d.kind === "entrypoint" && d.isStatic);
    if (mains.length !== 1) return null;
    const [main] = mains;
    const [start, end] = methodBody(main);
    let result = null;
    for (let i = start; i < end; i += 1) {
      if (tokens[i].value !== "new" || tokens[i + 1]?.value !== listener.ownerClass || tokens[i + 2]?.value !== "(") continue;
      if (result || tokens[i - 1]?.value !== "=" || tokens[i - 2]?.type !== "IDENT") return null;
      const after = skipBalancedParens(tokens, i + 2);
      const args = splitTopLevelArgs(i + 2, after);
      if (args.length !== ctor.params?.length) return null;
      const instance = tokens[i - 2].value;
      let callsListener = false;
      for (let k = after; k < end; k += 1) {
        if (tokens[k].value !== instance) continue;
        if (isWrite(k + 1)) return null;
        if (tokens[k + 1]?.value === "." && tokens[k + 2]?.value === listener.name &&
            tokens[k + 3]?.value === "(" && tokens[k + 4]?.value === ")") callsListener = true;
      }
      if (!callsListener) return null;
      const values = new Map(ctor.params.map((p, a) => [p.name, scalar(...args[a], main)]));
      result = scalar(...assignment, ctor, values);
      if (!result) return null;
    }
    return result ? { ...result, javaMainDefault: true } : null;
  };
  // The one initializer of a local or field, with the token range its uses may occupy.
  const singleInit = (name, owner) => {
    const [bs, be] = methodBody(owner);
    const cls = defs.find((d) => d.kind === "class" && d.name === owner.ownerClass);
    const writesIn = (lo, hi) => {
      const out = [];
      for (let k = lo; k < hi; k += 1) {
        if (tokens[k].value !== name || tokens[k].type !== "IDENT") continue;
        if (tokens[k - 1]?.value === "." && tokens[k - 2]?.value !== "this") continue;
        if (isWrite(k + 1) || ["++", "--"].includes(tokens[k - 1]?.value)) out.push(k);
      }
      return out;
    };
    if (owner.params?.some((p) => p.name === name)) return null;
    let range = [bs, be];
    let writes = writesIn(bs, be);
    const isLocal = writes.some((k) => tokens[k - 1]?.type === "IDENT" || tokens[k - 1]?.value === ">");
    if (!isLocal) {
      if (!cls || methodsFor(owner.ownerClass).some((m) => m.params?.some((p) => p.name === name))) return null;
      range = getDefTokRange(cls);
      writes = writesIn(...range);
    }
    return writes.length === 1 && tokens[writes[0] + 1].value === "=" ? { start: writes[0] + 2, range } : null;
  };

  // Integer.parseInt(System.getProperty("k", "8080")) or Integer.getInteger("k", 8080).
  // The launch command can override it, so the value is never a proven port.
  const propertyDefault = (lo, hi, owner) => {
    let a = lo;
    if (owner && hi - lo === 1 && tokens[lo].type === "IDENT") {
      const init = singleInit(tokens[lo].value, owner);
      if (!init) return null;
      a = init.start;
    }
    const at = (offset) => tokens[a + offset]?.value;
    if (at(0) === "Integer" && at(1) === "." && at(2) === "parseInt" && at(3) === "(") a += 4;
    const getter = at(0) === "System" ? "getProperty" : at(0) === "Integer" ? "getInteger" : null;
    if (!getter || at(1) !== "." || at(2) !== getter || at(3) !== "(") return null;
    const args = splitTopLevelArgs(a + 3, skipBalancedParens(tokens, a + 3));
    if (args.length !== 2 || args[1][1] - args[1][0] !== 1) return null;
    const port = Number(tokens[args[1][0]].value);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  };

  // Literal VERB + path registrations on the one router object mounted at "/" of a real HttpServer.
  const mountedRouterRoutes = (ti, owner, handlerArg) => {
    const serverVar = tokens[ti - 1]?.value === "." && tokens[ti - 2]?.type === "IDENT" ? tokens[ti - 2].value : null;
    const [h0, h1] = handlerArg;
    const viaThis = h1 - h0 === 3 && tokens[h0].value === "this" && tokens[h0 + 1].value === ".";
    if (!serverVar || !owner || (h1 - h0 !== 1 && !viaThis) || tokens[h1 - 1].type !== "IDENT") return [];
    const routerVar = tokens[h1 - 1].value;
    const server = singleInit(serverVar, owner);
    const router = singleInit(routerVar, owner);
    if (!server || !router || tokens[router.start]?.value !== "new") return [];
    if (["HttpServer", ".", "create", "("].some((v, i) => tokens[server.start + i]?.value !== v)) return [];
    const [lo, hi] = router.range;
    const found = [];
    let mounts = 0;
    for (let k = lo; k < hi; k += 1) {
      if (tokens[k].value === "createContext" && tokens[k + 1]?.value === "(") {
        const args = splitTopLevelArgs(k + 1, skipBalancedParens(tokens, k + 1));
        const usesRouter = args[1] && tokens[args[1][1] - 1]?.value === routerVar;
        const sameRoot = tokens[k - 2]?.value === serverVar && tokens[args[0]?.[0]]?.value === "/";
        if (usesRouter || sameRoot) mounts += 1;
      }
      if (tokens[k].value !== routerVar || (tokens[k - 1]?.value === "." && tokens[k - 2]?.value !== "this")) continue;
      if (tokens[k + 1]?.value !== "." || tokens[k + 2]?.type !== "IDENT" || tokens[k + 3]?.value !== "(") continue;
      if (/^(?:remove|delete|unregister|has|is|find|match)/i.test(tokens[k + 2].value)) continue;
      const args = splitTopLevelArgs(k + 3, skipBalancedParens(tokens, k + 3));
      const lit = (i) => args[i] && args[i][1] - args[i][0] === 1 && tokens[args[i][0]].type === "STRING" ? tokens[args[i][0]].value.trim() : "";
      const joined = args.length === 2 ? lit(0) : args.length === 3 ? `${lit(0)} ${lit(1)}` : "";
      const m = joined.match(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(\/\S*)$/);
      if (m) found.push({ method: m[1], path: m[2], line: tokens[k].line, col: tokens[k].column, handler: args[args.length - 1] });
    }
    return mounts === 1 ? found.map((r) => ({ ...r, serverVar })) : [];
  };

  for (let ti = 0; ti < tokens.length; ti += 1) {
    const tk = tokens[ti];
    if (
      tk.value === "System" &&
      tokens[ti + 1]?.value === "." &&
      (tokens[ti + 2]?.value === "loadLibrary" || tokens[ti + 2]?.value === "load") &&
      tokens[ti + 3]?.value === "(" &&
      tokens[ti + 4]?.type === "STRING" &&
      tokens[ti + 5]?.value === ")"
    ) {
      const rawT = tokens[ti + 4].value.trim();
      if (rawT && javaIntegrationRefs.nativeLoads.length < 64) {
        const ow = findOwnerAtLine(tk.line);
        javaIntegrationRefs.nativeLoads.push({
          kind: "jni",
          rawTarget: rawT,
          libName: tokens[ti + 2].value === "loadLibrary" ? rawT : path.posix.basename(rawT.replace(/\\/g, "/")),
          symbols: [],
          line: tk.line,
          col: tk.column,
          ownerId: ow ? ow.id : `java:${relPath}`,
          ownerName: ow ? ow.qualname : relPath,
        });
      }
    } else if (
      tk.value === "HttpServer" &&
      tokens[ti + 1]?.value === "." &&
      tokens[ti + 2]?.value === "create" &&
      tokens[ti + 3]?.value === "("
    ) {
      const pClose = skipBalancedParens(tokens, ti + 3);
      const ow = findOwnerAtLine(tk.line);
      let srvVar = null;
      if (tokens[ti - 1]?.value === "=" && tokens[ti - 2]?.type === "IDENT") srvVar = tokens[ti - 2].value;

      let literalPort = null;
      let literalHost = null;
      let usesConfig = false;
      let javaMainDefault = false;
      let configVarName = null;
      let hostGetter = null;
      let portGetter = null;
      let overridablePort = null;
      for (let pk = ti + 4; pk < pClose; pk += 1) {
        if (tokens[pk].value === "InetSocketAddress" && tokens[pk + 1]?.value === "(") {
          const isaClose = skipBalancedParens(tokens, pk + 1);
          const isaArgs = splitTopLevelArgs(pk + 1, isaClose);
          if (isaArgs.length > 0) overridablePort = propertyDefault(...isaArgs[isaArgs.length - 1], ow);
          if (isaArgs.length === 1) {
            const [a0, a1] = isaArgs[0];
            if (a1 - a0 === 1 && tokens[a0].type === "NUMBER") {
              const pn = Number(tokens[a0].value);
              if (Number.isInteger(pn) && pn >= 1 && pn <= 65535) {
                literalPort = pn;
                literalHost = "localhost";
              }
            }
          } else if (isaArgs.length === 2) {
            const [h0, h1] = isaArgs[0];
            const [p0, p1] = isaArgs[1];
            const hostValue = scalar(h0, h1, ow) || constructorScalar(h0, h1, ow, srvVar);
            const portValue = scalar(p0, p1, ow) || constructorScalar(p0, p1, ow, srvVar);
            if (typeof hostValue?.value === "string" && Number.isInteger(portValue?.value) &&
                portValue.value >= 1 && portValue.value <= 65535) {
              literalHost = hostValue.value;
              literalPort = portValue.value;
              javaMainDefault = Boolean(hostValue.javaMainDefault || portValue.javaMainDefault);
            } else if (
              h1 - h0 === 5 &&
              tokens[h0].type === "IDENT" &&
              tokens[h0 + 1]?.value === "." &&
              tokens[h0 + 2]?.type === "IDENT" &&
              tokens[h0 + 3]?.value === "(" &&
              tokens[h0 + 4]?.value === ")" &&
              p1 - p0 === 5 &&
              tokens[p0].type === "IDENT" &&
              tokens[p0 + 1]?.value === "." &&
              tokens[p0 + 2]?.type === "IDENT" &&
              tokens[p0 + 3]?.value === "(" &&
              tokens[p0 + 4]?.value === ")" &&
              tokens[h0].value === tokens[p0].value
            ) {
              usesConfig = true;
              configVarName = tokens[h0].value;
              hostGetter = tokens[h0 + 2].value;
              portGetter = tokens[p0 + 2].value;
            }
          }
          break;
        }
      }
      if (literalPort && literalHost) {
        javaIntegrationRefs.serverListens.push({
          scheme: "http",
          port: literalPort,
          host: literalHost,
          line: tk.line,
          appVar: ow?.ownerClass || "HttpServer",
          framework: "com.sun.net.httpserver",
          ...(javaMainDefault ? { javaMainDefault, serverVar: srvVar } : {}),
        });
      } else if (overridablePort) {
        javaIntegrationRefs.serverListens.push({
          scheme: "http",
          port: null,
          host: null,
          overridablePort,
          line: tk.line,
          appVar: ow?.ownerClass || "HttpServer",
          framework: "com.sun.net.httpserver",
        });
      } else if (usesConfig && ow) {
        const [owStart, owEnd] = getDefTokRange(ow);
        // Trace configVarName declaration/factory call before HttpServer.create in owning method only
        let cfgAssignCount = 0;
        let cfgInitStmtStart = -1;
        let cfgInitIdx = -1;
        let cfgClass = null;
        let loaderMethod = null;
        let loaderArgs = [];
        for (let lk = owStart; lk < ti; lk += 1) {
          if (tokens[lk].value === configVarName && tokens[lk + 1]?.value === "=") {
            const isDeclOrReassign =
              lk === owStart ||
              tokens[lk - 1]?.type === "IDENT" ||
              tokens[lk - 1]?.value === ";" ||
              tokens[lk - 1]?.value === "{" ||
              tokens[lk - 1]?.value === ">";
            if (!isDeclOrReassign) continue;
            cfgAssignCount += 1;
            if (cfgAssignCount > 1) {
              cfgClass = null;
              loaderMethod = null;
              loaderArgs = [];
              break;
            }
            cfgInitStmtStart = lk;
            cfgInitIdx = lk + 2;
            if (
              tokens[cfgInitIdx]?.type === "IDENT" &&
              tokens[cfgInitIdx + 1]?.value === "." &&
              tokens[cfgInitIdx + 2]?.type === "IDENT" &&
              tokens[cfgInitIdx + 3]?.value === "("
            ) {
              cfgClass = tokens[cfgInitIdx].value;
              loaderMethod = tokens[cfgInitIdx + 2].value;
              const lAfter = skipBalancedParens(tokens, cfgInitIdx + 3);
              loaderArgs = splitTopLevelArgs(cfgInitIdx + 3, lAfter);
            }
          }
        }

        let cfgPath = null;
        let hasPathArg = false;
        if (cfgClass && loaderArgs.length >= 1) {
          const [pa0, pa1] = loaderArgs[0];
          hasPathArg = true;
          if (pa1 - pa0 === 1 && tokens[pa0].type === "STRING") {
            cfgPath = tokens[pa0].value;
          } else if (pa1 - pa0 === 1 && tokens[pa0].type === "IDENT") {
            const pathVar = tokens[pa0].value;
            let pAssigns = 0;
            let pExprStart = -1;
            let pExprEnd = -1;
            for (let pk = owStart; pk < cfgInitStmtStart; pk += 1) {
              if (tokens[pk].value === pathVar && tokens[pk + 1]?.value === "=") {
                const okPrev =
                  pk === owStart ||
                  tokens[pk - 1]?.type === "IDENT" ||
                  tokens[pk - 1]?.value === ";" ||
                  tokens[pk - 1]?.value === "{";
                if (!okPrev) continue;
                pAssigns += 1;
                if (pAssigns > 1) { pExprStart = -1; break; }
                pExprStart = pk + 2;
                let sk = pExprStart;
                let sDepth = 0;
                while (sk < cfgInitStmtStart) {
                  if (tokens[sk].value === "(") sDepth += 1;
                  else if (tokens[sk].value === ")" && sDepth > 0) sDepth -= 1;
                  else if (tokens[sk].value === ";" && sDepth === 0) break;
                  sk += 1;
                }
                pExprEnd = sk;
              }
            }
            if (pAssigns === 1 && pExprStart !== -1 && pExprEnd > pExprStart) {
              const collected = collectPathVarLiterals(pExprStart, pExprEnd);
              if (collected.paths.size === 1) cfgPath = Array.from(collected.paths)[0];
            }
          } else {
            const collected = collectPathVarLiterals(pa0, pa1);
            if (collected.paths.size === 1) cfgPath = Array.from(collected.paths)[0];
          }
        }

        // Detect `<routerVar>.<anyMethod>(..., srvVar, ...)` inside enclosing method without hardcoding method name
        if (srvVar) {
          const localVarTypes = new Map();
          for (let dk = owStart; dk < owEnd; dk += 1) {
            if (
              tokens[dk].type === "IDENT" &&
              tokens[dk + 1]?.type === "IDENT" &&
              (tokens[dk + 2]?.value === "=" || tokens[dk + 2]?.value === ";") &&
              !["return", "new", "throw", "if", "else", "for", "while", "var"].includes(tokens[dk].value)
            ) {
              localVarTypes.set(tokens[dk + 1].value, tokens[dk].value);
            }
            if (
              dk >= pClose &&
              tokens[dk].type === "IDENT" &&
              tokens[dk + 1]?.value === "." &&
              tokens[dk + 2]?.type === "IDENT" &&
              tokens[dk + 3]?.value === "("
            ) {
              const rVar = tokens[dk].value;
              const rType = localVarTypes.get(rVar);
              const mAfter = skipBalancedParens(tokens, dk + 3);
              const mArgs = splitTopLevelArgs(dk + 3, mAfter);
              const passesSrv = mArgs.some(([as, ae]) => ae - as === 1 && tokens[as].value === srvVar);
              if (rType && passesSrv) {
                javaIntegrationRefs.routerMounts.push({
                  appVar: ow.ownerClass || "HttpServer",
                  routerVar: rType,
                  routerClass: rType,
                  prefix: "",
                  line: tokens[dk].line,
                });
              }
            }
          }
        }

        if (cfgClass) {
          javaIntegrationRefs.serverListens.push({
            scheme: "http",
            port: null,
            host: null,
            configClass: cfgClass,
            loaderMethod,
            hostGetter,
            portGetter,
            configPathLiteral: cfgPath,
            hasPathArg,
            line: tk.line,
            appVar: ow.ownerClass || "HttpServer",
            framework: "com.sun.net.httpserver",
          });
        }
      }
      continue;
    } else if (
      tk.value === "createContext" &&
      tokens[ti + 1]?.value === "(" &&
      tokens[ti + 2]?.type === "STRING"
    ) {
      const routePath = tokens[ti + 2].value.trim();
      if (routePath.startsWith("/") && javaIntegrationRefs.routes.length < 128) {
        const pClose = skipBalancedParens(tokens, ti + 1);
        const ow = findOwnerAtLine(tk.line);
        const ctxArgs = splitTopLevelArgs(ti + 1, pClose);
        if (routePath === "/" && ctxArgs.length === 2) {
          for (const r of mountedRouterRoutes(ti, ow, ctxArgs[1])) {
            if (javaIntegrationRefs.routes.length >= 128) break;
            const [a, b] = r.handler;
            const own = b - a === 3 && tokens[a].value === "this" && tokens[a + 1].value === "::" ? methodsFor(ow.ownerClass, tokens[b - 1].value) : [];
            const target = own.length === 1 ? own[0] : ow;
            const [s, e] = own.length === 1 ? methodBody(own[0]) : [a, b];
            javaIntegrationRefs.routes.push({
              method: r.method,
              path: r.path,
              line: r.line,
              col: r.col,
              ownerId: target.id,
              ownerName: target.qualname,
              sse: tokens.slice(s, e).some((t) => t.type === "STRING" && t.value === "text/event-stream"),
              appVar: ow.ownerClass,
              framework: "com.sun.net.httpserver",
              serverVar: r.serverVar,
            });
          }
        }
        let handlerMethodName = null;
        if (ctxArgs.length === 2) {
          const [ha0, ha1] = ctxArgs[1];
          if (
            ha1 - ha0 === 3 &&
            tokens[ha0]?.value === "this" &&
            tokens[ha0 + 1]?.value === "::" &&
            tokens[ha0 + 2]?.type === "IDENT"
          ) {
            handlerMethodName = tokens[ha0 + 2].value;
          }
        }
        const HTTP_VERBS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);
        const unwrapParenRange = (lo, hi) => {
          let a = lo;
          let b = hi;
          while (b - a >= 2 && tokens[a]?.value === "(" && skipBalancedParens(tokens, a) === b) {
            a += 1;
            b -= 1;
          }
          return [a, b];
        };
        const isLocalHelperCall = (idx) => {
          const prev = tokens[idx - 1]?.value;
          if (prev !== ".") return true;
          return tokens[idx - 2]?.value === "this" && tokens[idx - 3]?.value !== ".";
        };
        const blockAlwaysExits = (lo, hi) => {
          if (hi <= lo) return false;
          let cur = lo;
          let lastStmtStart = -1;
          let pD = 0;
          let bD = 0;
          let kD = 0;
          while (cur < hi) {
            const v = tokens[cur].value;
            if (pD === 0 && bD === 0 && kD === 0 && lastStmtStart === -1) lastStmtStart = cur;
            if (v === "(") pD += 1;
            else if (v === ")" && pD > 0) pD -= 1;
            else if (v === "{") bD += 1;
            else if (v === "}" && bD > 0) bD -= 1;
            else if (v === "[") kD += 1;
            else if (v === "]" && kD > 0) kD -= 1;
            else if (pD === 0 && bD === 0 && kD === 0 && v === ";") {
              if (lastStmtStart !== -1 && (tokens[lastStmtStart].value === "return" || tokens[lastStmtStart].value === "throw")) {
                return true;
              }
              lastStmtStart = -1;
            }
            cur += 1;
          }
          return lastStmtStart !== -1 && (tokens[lastStmtStart].value === "return" || tokens[lastStmtStart].value === "throw");
        };
        const findStmtOrBlockEnd = (startIdx, limit) => {
          if (startIdx >= limit) return [startIdx, startIdx, startIdx];
          if (tokens[startIdx].value === "{") {
            const after = skipBalancedBraces(tokens, startIdx);
            return [startIdx + 1, Math.min(after - 1, limit), Math.min(after, limit)];
          }
          let cur = startIdx;
          let pD = 0;
          let bD = 0;
          let kD = 0;
          while (cur < limit) {
            const v = tokens[cur].value;
            if (v === "(") pD += 1;
            else if (v === ")" && pD > 0) pD -= 1;
            else if (v === "{") bD += 1;
            else if (v === "}" && bD > 0) bD -= 1;
            else if (v === "[") kD += 1;
            else if (v === "]" && kD > 0) kD -= 1;
            else if (v === ";" && pD === 0 && bD === 0 && kD === 0) return [startIdx, cur + 1, cur + 1];
            cur += 1;
          }
          return [startIdx, limit, limit];
        };

        const analyzeHttpHandler = (mDef, exParams, methodParams, depth = 0, stack = new Set()) => {
          if (!mDef || depth > 3 || stack.has(mDef.id)) return { state: "unknown", hasSse: false };
          const [mStart, mEnd] = methodBody(mDef);
          if (mEnd < mStart) return { state: "unknown", hasSse: false };
          if (mEnd === mStart) {
            if (mStart > 0 && tokens[mStart - 1]?.value === "{" && tokens[mEnd]?.value === "}") {
              return { state: "unrestricted", hasSse: false };
            }
            return { state: "unknown", hasSse: false };
          }
          const nextStack = new Set(stack);
          nextStack.add(mDef.id);

          let hasSse = false;
          const writeCount = new Map();
          const bumpWrite = (name) => writeCount.set(name, (writeCount.get(name) || 0) + 1);
          const declTypes = new Map();
          const localDecls = [];
          const trackedParamSet = new Set([...exParams, ...methodParams]);
          const nonTypeKeywords = new Set(["return", "throw", "if", "else", "for", "while", "switch", "case", "new", "try", "catch", "finally", "do", "break", "continue", "instanceof"]);

          for (let mk = mStart; mk < mEnd; mk += 1) {
            const t = tokens[mk];
            if (t.type === "STRING" && t.value === "text/event-stream") hasSse = true;
            if (t.type !== "IDENT" || tokens[mk - 1]?.value === ".") continue;
            if (["++", "--"].includes(tokens[mk - 1]?.value) || isWrite(mk + 1)) {
              bumpWrite(t.value);
            }
            if (
              tokens[mk + 1]?.value === "=" &&
              mk > mStart &&
              tokens[mk - 1]?.type === "IDENT" &&
              !nonTypeKeywords.has(tokens[mk - 1].value) &&
              (mk - 1 === mStart || [";", "{", "}", "final", ")"].includes(tokens[mk - 2]?.value) || tokens[mk - 2]?.value === ">")
            ) {
              const typeName = tokens[mk - 1].value;
              let rhsEnd = mk + 2;
              let pD = 0;
              let bD = 0;
              let kD = 0;
              while (rhsEnd < mEnd) {
                const v = tokens[rhsEnd].value;
                if (v === "(") pD += 1;
                else if (v === ")" && pD > 0) pD -= 1;
                else if (v === "{") bD += 1;
                else if (v === "}" && bD > 0) bD -= 1;
                else if (v === "[") kD += 1;
                else if (v === "]" && kD > 0) kD -= 1;
                else if (v === ";" && pD === 0 && bD === 0 && kD === 0) break;
                rhsEnd += 1;
              }
              declTypes.set(t.value, typeName);
              localDecls.push({ name: t.value, typeName, rhsStart: mk + 2, rhsEnd });
              if (trackedParamSet.has(t.value)) bumpWrite(t.value);
            }
          }

          let sawUnknown = false;
          for (const p of trackedParamSet) {
            if ((writeCount.get(p) || 0) > 0) sawUnknown = true;
          }
          const exAliases = new Set(exParams.filter((p) => !(writeCount.get(p) || 0)));
          const methAliases = new Set(methodParams.filter((p) => !(writeCount.get(p) || 0)));
          const handledIdx = new Set();
          const markHandled = (lo, hi) => {
            for (let z = lo; z < hi; z += 1) handledIdx.add(z);
          };

          const isGetReqMethodCall = (lo, hi) => {
            const [a, b] = unwrapParenRange(lo, hi);
            const len = b - a;
            if (tokens[a - 1]?.value === ".") return false;
            if (len === 5) {
              return exAliases.has(tokens[a]?.value) &&
                tokens[a + 1]?.value === "." &&
                tokens[a + 2]?.value === "getRequestMethod" &&
                tokens[a + 3]?.value === "(" &&
                tokens[a + 4]?.value === ")";
            }
            if (len === 9) {
              return exAliases.has(tokens[a]?.value) &&
                tokens[a + 1]?.value === "." &&
                tokens[a + 2]?.value === "getRequestMethod" &&
                tokens[a + 3]?.value === "(" &&
                tokens[a + 4]?.value === ")" &&
                tokens[a + 5]?.value === "." &&
                ["toUpperCase", "toLowerCase"].includes(tokens[a + 6]?.value) &&
                tokens[a + 7]?.value === "(" &&
                tokens[a + 8]?.value === ")";
            }
            return false;
          };
          const isReqMethodExpr = (lo, hi) => {
            const [a, b] = unwrapParenRange(lo, hi);
            if (b - a === 1 && tokens[a]?.type === "IDENT" && tokens[a - 1]?.value !== "." && methAliases.has(tokens[a].value)) {
              return true;
            }
            if (
              b - a === 5 &&
              tokens[a]?.type === "IDENT" &&
              tokens[a - 1]?.value !== "." &&
              methAliases.has(tokens[a].value) &&
              tokens[a + 1]?.value === "." &&
              ["toUpperCase", "toLowerCase"].includes(tokens[a + 2]?.value) &&
              tokens[a + 3]?.value === "(" &&
              tokens[a + 4]?.value === ")"
            ) {
              return true;
            }
            return isGetReqMethodCall(a, b);
          };

          const exTypeOk = (t) => t === "HttpExchange" || t === "Object" || t === "var";
          const methTypeOk = (t) => t === "String" || t === "CharSequence" || t === "Object" || t === "var";
          for (let pass = 0; pass < 4; pass += 1) {
            let changed = false;
            for (const ld of localDecls) {
              if ((writeCount.get(ld.name) || 0) !== 1) continue;
              const [ra, rb] = unwrapParenRange(ld.rhsStart, ld.rhsEnd);
              if (!exAliases.has(ld.name) && exTypeOk(ld.typeName) && rb - ra === 1 && exAliases.has(tokens[ra]?.value) && tokens[ra - 1]?.value !== ".") {
                exAliases.add(ld.name);
                markHandled(ld.rhsStart, ld.rhsEnd);
                changed = true;
              } else if (!methAliases.has(ld.name) && methTypeOk(ld.typeName) && isReqMethodExpr(ra, rb)) {
                methAliases.add(ld.name);
                markHandled(ld.rhsStart, ld.rhsEnd);
                changed = true;
              }
            }
            if (!changed) break;
          }

          const parseMethodCompare = (lo, hi) => {
            const [a, b] = unwrapParenRange(lo, hi);
            if (b - a < 5) return null;
            if (
              tokens[a]?.type === "STRING" &&
              HTTP_VERBS.has(tokens[a].value.toUpperCase()) &&
              tokens[a + 1]?.value === "." &&
              ["equals", "equalsIgnoreCase"].includes(tokens[a + 2]?.value) &&
              tokens[a + 3]?.value === "(" &&
              skipBalancedParens(tokens, a + 3) === b &&
              isReqMethodExpr(a + 4, b - 1)
            ) {
              return tokens[a].value.toUpperCase();
            }
            let pD = 0;
            for (let z = a; z < b - 4; z += 1) {
              if (tokens[z].value === "(") pD += 1;
              else if (tokens[z].value === ")" && pD > 0) pD -= 1;
              else if (
                pD === 0 &&
                tokens[z].value === "." &&
                ["equals", "equalsIgnoreCase"].includes(tokens[z + 1]?.value) &&
                tokens[z + 2]?.value === "(" &&
                skipBalancedParens(tokens, z + 2) === b &&
                b - 1 - (z + 3) === 1 &&
                tokens[z + 3]?.type === "STRING" &&
                HTTP_VERBS.has(tokens[z + 3].value.toUpperCase()) &&
                isReqMethodExpr(a, z)
              ) {
                return tokens[z + 3].value.toUpperCase();
              }
            }
            return null;
          };

          const parseNegatedAllowGuard = (lo, hi) => {
            const [a, b] = unwrapParenRange(lo, hi);
            const parts = [];
            let pStart = a;
            let pD = 0;
            for (let z = a; z < b; z += 1) {
              if (tokens[z].value === "(") pD += 1;
              else if (tokens[z].value === ")" && pD > 0) pD -= 1;
              else if (tokens[z].value === "&&" && pD === 0) {
                parts.push([pStart, z]);
                pStart = z + 1;
              }
            }
            parts.push([pStart, b]);
            const methods = [];
            for (const [ps, pe] of parts) {
              const [ca, cb] = unwrapParenRange(ps, pe);
              if (tokens[ca]?.value !== "!") return null;
              const mv = parseMethodCompare(ca + 1, cb);
              if (!mv) return null;
              if (!methods.includes(mv)) methods.push(mv);
            }
            return methods.length > 0 ? methods : null;
          };

          const rangeMentionsMethod = (lo, hi) => {
            for (let z = lo; z < hi; z += 1) {
              if (tokens[z].value === "getRequestMethod" && tokens[z - 1]?.value === "." && tokens[z + 1]?.value === "(") {
                if (exAliases.has(tokens[z - 2]?.value) || exParams.includes(tokens[z - 2]?.value)) return true;
              }
              if (tokens[z].type === "IDENT" && tokens[z - 1]?.value !== "." && methAliases.has(tokens[z].value)) return true;
            }
            return false;
          };

          let allowedMethods = null;
          const mergeAllowed = (list) => {
            if (!list || list.length === 0) return;
            if (allowedMethods === null) {
              allowedMethods = [...list];
            } else {
              allowedMethods = allowedMethods.filter((m) => list.includes(m));
              if (allowedMethods.length === 0) sawUnknown = true;
            }
          };

          const braceStack = [];
          let pendingCond = false;
          let condDepth = 0;

          for (let mk = mStart; mk < mEnd; mk += 1) {
            const t = tokens[mk];
            if (t.value === "{") {
              braceStack.push(pendingCond);
              if (pendingCond) condDepth += 1;
              pendingCond = false;
              continue;
            }
            if (t.value === "}") {
              if (braceStack.length > 0) {
                const wasCond = braceStack.pop();
                if (wasCond) condDepth -= 1;
              }
              pendingCond = false;
              continue;
            }
            if (["try", "finally"].includes(t.value)) {
              pendingCond = false;
              continue;
            }
            if (["else", "switch", "for", "while", "do", "catch"].includes(t.value)) {
              pendingCond = true;
              continue;
            }
            if (t.value === "if" && tokens[mk + 1]?.value === "(") {
              const condAfter = skipBalancedParens(tokens, mk + 1);
              const condStart = mk + 2;
              const condEnd = condAfter - 1;
              const negated = parseNegatedAllowGuard(condStart, condEnd);
              if (negated) {
                const [thenLo, thenHi] = findStmtOrBlockEnd(condAfter, mEnd);
                if (condDepth === 0 && blockAlwaysExits(thenLo, thenHi)) {
                  mergeAllowed(negated);
                  markHandled(condStart, condEnd);
                } else {
                  sawUnknown = true;
                }
              } else if (rangeMentionsMethod(condStart, condEnd)) {
                sawUnknown = true;
              }
              pendingCond = true;
              mk = condAfter - 1;
              continue;
            }

            if (
              !handledIdx.has(mk) &&
              t.value === "getRequestMethod" &&
              tokens[mk - 1]?.value === "." &&
              tokens[mk + 1]?.value === "(" &&
              (exAliases.has(tokens[mk - 2]?.value) || exParams.includes(tokens[mk - 2]?.value))
            ) {
              sawUnknown = true;
              continue;
            }
            if (
              !handledIdx.has(mk) &&
              t.type === "IDENT" &&
              tokens[mk + 1]?.value === "(" &&
              !nonTypeKeywords.has(t.value) &&
              tokens[mk - 1]?.value !== "new"
            ) {
              const callOpen = mk + 1;
              const callAfter = skipBalancedParens(tokens, callOpen);
              const args = splitTopLevelArgs(callOpen, callAfter);
              const childExParams = [];
              const childMethodParams = [];
              let carriesTracked = false;
              const argPairs = [];
              for (let ai = 0; ai < args.length; ai += 1) {
                const [as, ae] = unwrapParenRange(args[ai][0], args[ai][1]);
                if (ae - as === 1 && tokens[as]?.type === "IDENT" && tokens[as - 1]?.value !== "." && exAliases.has(tokens[as].value)) {
                  argPairs.push({ idx: ai, kind: "ex", as, ae });
                  carriesTracked = true;
                } else if (isReqMethodExpr(as, ae)) {
                  argPairs.push({ idx: ai, kind: "method", as, ae });
                  carriesTracked = true;
                }
              }
              if (carriesTracked) {
                if (!isLocalHelperCall(mk)) {
                  sawUnknown = true;
                } else {
                  const calleeCands = methodsFor(mDef.ownerClass, t.value);
                  if (calleeCands.length !== 1 || (calleeCands[0].params || []).length !== args.length) {
                    sawUnknown = true;
                  } else {
                    const calleeDef = calleeCands[0];
                    for (const ap of argPairs) {
                      const paramName = calleeDef.params[ap.idx]?.name;
                      if (!paramName) { sawUnknown = true; continue; }
                      if (ap.kind === "ex") childExParams.push(paramName);
                      else childMethodParams.push(paramName);
                      markHandled(ap.as, ap.ae);
                    }
                    const childRes = analyzeHttpHandler(calleeDef, childExParams, childMethodParams, depth + 1, nextStack);
                    if (childRes.hasSse) hasSse = true;
                    if (childRes.state === "unknown") {
                      sawUnknown = true;
                    } else if (childRes.state === "restricted") {
                      if (condDepth === 0) mergeAllowed(childRes.methods);
                      else sawUnknown = true;
                    }
                  }
                }
              }
              continue;
            }

            if (
              !handledIdx.has(mk) &&
              t.type === "IDENT" &&
              tokens[mk - 1]?.value !== "." &&
              methAliases.has(t.value) &&
              !localDecls.some((ld) => ld.name === t.value && tokens[mk + 1]?.value === "=")
            ) {
              // Ignore the single declaration token itself (`String m = ...;`)
              const isDeclToken = mk > mStart && tokens[mk - 1]?.type === "IDENT" && tokens[mk + 1]?.value === "=";
              if (!isDeclToken) sawUnknown = true;
            }
          }

          if (sawUnknown) return { state: "unknown", hasSse };
          if (allowedMethods && allowedMethods.length > 0) return { state: "restricted", methods: allowedMethods, hasSse };
          return { state: "unrestricted", hasSse };
        };

        const handlerCands = handlerMethodName && ow ? methodsFor(ow.ownerClass, handlerMethodName) : [];
        const targetHandler = handlerCands.length === 1 && (handlerCands[0].params || []).length === 1 ? handlerCands[0] : null;
        const analysis = targetHandler
          ? analyzeHttpHandler(targetHandler, [targetHandler.params[0].name], [], 0, new Set())
          : { state: "unknown", hasSse: false };
        const hasSse = Boolean(analysis.hasSse);
        const effMethods =
          analysis.state === "restricted"
            ? analysis.methods
            : analysis.state === "unrestricted"
              ? ["ANY"]
              : [];
        for (const hm of effMethods) {
          javaIntegrationRefs.routes.push({
            method: hm,
            path: routePath,
            line: tk.line,
            col: tk.column,
            ownerId: targetHandler ? targetHandler.id : ow ? ow.id : `java:${relPath}`,
            ownerName: targetHandler ? targetHandler.qualname : ow ? ow.qualname : relPath,
            sse: hasSse,
            appVar: ow ? ow.ownerClass : "",
            framework: "com.sun.net.httpserver",
            serverVar: tokens[ti - 1]?.value === "." ? tokens[ti - 2]?.value : null,
            ...(hm === "ANY" ? { methodUnrestricted: true } : {}),
          });
        }
      }

    } else if (tk.value === "new" && tokens[ti + 1]?.value === "ProcessBuilder" && tokens[ti + 2]?.value === "(") {
      const pClose = skipBalancedParens(tokens, ti + 2);
      const strArgs = [];
      for (let pk = ti + 3; pk < pClose; pk += 1) {
        if (tokens[pk].type === "STRING") strArgs.push(tokens[pk].value);
      }
      if (strArgs.length >= 2) {
        const exe = path.posix.basename(strArgs[0].replace(/\\/g, "/")).toLowerCase();
        const rt = exe === "python" || exe === "python3" || exe === "py" ? "python" : exe === "node" || exe === "nodejs" ? "node" : null;
        const scriptArg = strArgs[1].replace(/\\/g, "/").trim();
        if (rt && scriptArg && !scriptArg.startsWith("/") && !/^[a-zA-Z]:/.test(scriptArg) && !scriptArg.includes("..")) {
          const ow = findOwnerAtLine(tk.line);
          // Distinguish configured launch target from execution: require chained .start() or var.start() in owning scope
          let isStarted = false;
          let chainIdx = pClose;
          while (
            chainIdx < tokens.length &&
            tokens[chainIdx]?.value === "." &&
            tokens[chainIdx + 1]?.type === "IDENT" &&
            tokens[chainIdx + 2]?.value === "("
          ) {
            if (tokens[chainIdx + 1].value === "start") {
              isStarted = true;
              break;
            }
            chainIdx = skipBalancedParens(tokens, chainIdx + 2);
          }
          if (!isStarted && tokens[ti - 1]?.value === "=" && tokens[ti - 2]?.type === "IDENT") {
            const pbVar = tokens[ti - 2].value;
            const endLimit = ow ? (ow.endLine || ow.line || tk.line) : tk.line + 60;
            for (let k = pClose; k < tokens.length && tokens[k].line <= endLimit; k += 1) {
              if (tokens[k].value === pbVar && tokens[k + 1]?.value === "=") break;
              if (
                tokens[k].value === pbVar &&
                tokens[k + 1]?.value === "." &&
                tokens[k + 2]?.value === "start" &&
                tokens[k + 3]?.value === "("
              ) {
                isStarted = true;
                break;
              }
            }
          }
          javaIntegrationRefs.subprocesses.push({
            runtime: rt,
            relTarget: scriptArg,
            pathMode: "ws_rel",
            configuredOnly: !isStarted,
            launchState: isStarted ? "executed" : "configured",
            line: tk.line,
            col: tk.column,
            ownerId: ow ? ow.id : `java:${relPath}`,
            ownerName: ow ? ow.qualname : relPath,
          });
        }
      }
    } else if (
      tk.value === "HttpRequest" &&
      tokens[ti + 1]?.value === "." &&
      tokens[ti + 2]?.value === "newBuilder" &&
      tokens[ti + 3]?.value === "("
    ) {
      let urlVal = null;
      let methodVal = "GET";
      let scanEnd = ti + 3;
      let depth = 0;
      while (scanEnd < tokens.length && scanEnd < ti + 60) {
        const v = tokens[scanEnd].value;
        if (v === "(") depth += 1;
        else if (v === ")" && depth > 0) depth -= 1;
        else if (v === ";" && depth === 0) break;
        if (tokens[scanEnd].value === "URI" && tokens[scanEnd + 1]?.value === "." && tokens[scanEnd + 2]?.value === "create" && tokens[scanEnd + 3]?.value === "(" && tokens[scanEnd + 4]?.type === "STRING") {
          urlVal = tokens[scanEnd + 4].value;
        } else if (tokens[scanEnd].value === "." && ["GET", "POST", "PUT", "DELETE"].includes(tokens[scanEnd + 1]?.value) && tokens[scanEnd + 2]?.value === "(") {
          methodVal = tokens[scanEnd + 1].value;
        }
        scanEnd += 1;
      }
      if (urlVal && javaIntegrationRefs.httpRequests.length < 128) {
        const ow = findOwnerAtLine(tk.line);
        javaIntegrationRefs.httpRequests.push({
          kind: "http",
          method: methodVal,
          rawUrl: urlVal,
          line: tk.line,
          col: tk.column,
          ownerId: ow ? ow.id : `java:${relPath}`,
          ownerName: ow ? ow.qualname : relPath,
          sse: false,
          framework: "java.net.http",
        });
      }
    }
  }

  // Single bounded pass per class to extract structural Java config bindings (no hardcoded helper/var names)
  const methodsByClass = new Map();
  for (const m of javaMethodsByLine) {
    if (!m.ownerClass) continue;
    if (!methodsByClass.has(m.ownerClass)) methodsByClass.set(m.ownerClass, []);
    methodsByClass.get(m.ownerClass).push(m);
  }
  for (const [ownerClass, members] of methodsByClass.entries()) {
    if (javaIntegrationRefs.configBindings.length >= 16) break;
    const clsShort = ownerClass.split(".").pop();
    const ctors = members.filter((m) => m.isConstructor && Array.isArray(m.params) && m.params.length >= 2);
    if (ctors.length !== 1) continue;
    const ctor = ctors[0];
    const ctorArity = ctor.params.length;
    const paramSlotByName = new Map(ctor.params.map((p, idx) => [p.name, idx]));
    const fieldSlot = new Map();
    const [ctorS, ctorE] = getDefTokRange(ctor);
    for (let k = ctorS; k < ctorE; k += 1) {
      if (
        tokens[k].value === "this" &&
        tokens[k + 1]?.value === "." &&
        tokens[k + 2]?.type === "IDENT" &&
        tokens[k + 3]?.value === "=" &&
        tokens[k + 4]?.type === "IDENT" &&
        (tokens[k + 5]?.value === ";" || !tokens[k + 5])
      ) {
        const slot = paramSlotByName.get(tokens[k + 4].value);
        if (Number.isInteger(slot)) fieldSlot.set(tokens[k + 2].value, slot);
      } else if (
        tokens[k].type === "IDENT" &&
        tokens[k + 1]?.value === "=" &&
        tokens[k + 2]?.type === "IDENT" &&
        tokens[k + 3]?.value === ";"
      ) {
        const slot = paramSlotByName.get(tokens[k + 2].value);
        if (Number.isInteger(slot)) fieldSlot.set(tokens[k].value, slot);
      }
    }
    const getters = {};
    for (const m of members) {
      if (m.isConstructor || m.isStatic || (m.params || []).length !== 0) continue;
      const [mS, mE] = getDefTokRange(m);
      const bOpen = tokens.slice(mS, mE).findIndex((x) => x.value === "{");
      if (bOpen === -1) continue;
      const bi = mS + bOpen + 1;
      if (tokens[bi]?.value === "return") {
        let fName = null;
        if (tokens[bi + 1]?.value === "this" && tokens[bi + 2]?.value === "." && tokens[bi + 3]?.type === "IDENT" && tokens[bi + 4]?.value === ";" && tokens[bi + 5]?.value === "}") {
          fName = tokens[bi + 3].value;
        } else if (tokens[bi + 1]?.type === "IDENT" && tokens[bi + 2]?.value === ";" && tokens[bi + 3]?.value === "}") {
          fName = tokens[bi + 1].value;
        }
        if (fName && fieldSlot.has(fName)) getters[m.name] = fieldSlot.get(fName);
      }
    }
    if (Object.keys(getters).length < 2) continue;

    // Collect static zero-arg helper factories returning literal `new C(...)`
    const zeroArgDefaults = new Map();
    for (const m of members) {
      if (m.isConstructor || !m.isStatic || (m.params || []).length !== 0) continue;
      const [mS, mE] = getDefTokRange(m);
      const retArgsList = [];
      for (let k = mS; k < mE; k += 1) {
        if (tokens[k].value === "return" && tokens[k + 1]?.value === "new" && tokens[k + 2]?.value === clsShort && tokens[k + 3]?.value === "(") {
          const cAfter = skipBalancedParens(tokens, k + 3);
          const args = splitTopLevelArgs(k + 3, cAfter);
          if (args.length === ctorArity) retArgsList.push(args);
        }
      }
      if (retArgsList.length === 1) {
        const lits = {};
        retArgsList[0].forEach(([a0, a1], idx) => {
          if (a1 - a0 === 1 && tokens[a0].type === "STRING") lits[idx] = tokens[a0].value;
          else if (a1 - a0 === 1 && tokens[a0].type === "NUMBER") {
            const nv = Number(tokens[a0].value);
            if (Number.isFinite(nv)) lits[idx] = nv;
          }
        });
        zeroArgDefaults.set(m.name, lits);
      }
    }

    // Collect static loader methods returning `new C(...)` fed by map `.get(...)` section lookup
    for (const m of members) {
      if (m.isConstructor || !m.isStatic || (m.params || []).length === 0) continue;
      const [mS, mE] = getDefTokRange(m);
      const sectionByVar = new Map();
      let defaultHelperUsed = null;
      let defaultHelperAmbiguous = false;
      const mapCtorCalls = [];

      for (let k = mS; k < mE; k += 1) {
        // Track zero-arg default factory calls inside loader
        if (
          tokens[k].type === "IDENT" &&
          tokens[k + 1]?.value === "(" &&
          tokens[k + 2]?.value === ")" &&
          zeroArgDefaults.has(tokens[k].value)
        ) {
          if (!defaultHelperUsed) defaultHelperUsed = tokens[k].value;
          else if (defaultHelperUsed !== tokens[k].value) defaultHelperAmbiguous = true;
        }
        // Track `varName = (<optional cast>) srcMap.get("key")`
        if (
          tokens[k].type === "IDENT" &&
          tokens[k + 1]?.value === "="
        ) {
          const lhs = tokens[k].value;
          let gIdx = k + 2;
          if (tokens[gIdx]?.value === "(") gIdx = skipBalancedParens(tokens, gIdx);
          if (
            tokens[gIdx]?.type === "IDENT" &&
            tokens[gIdx + 1]?.value === "." &&
            tokens[gIdx + 2]?.value === "get" &&
            tokens[gIdx + 3]?.value === "(" &&
            tokens[gIdx + 4]?.type === "STRING" &&
            tokens[gIdx + 5]?.value === ")"
          ) {
            const srcMap = tokens[gIdx].value;
            const keyStr = tokens[gIdx + 4].value;
            if (!sectionByVar.has(srcMap)) {
              const prev = sectionByVar.get(lhs);
              if (!prev) sectionByVar.set(lhs, { rootVar: srcMap, key: keyStr });
              else if (prev !== "ambiguous" && (prev.rootVar !== srcMap || prev.key !== keyStr)) sectionByVar.set(lhs, "ambiguous");
            }
          } else if (tokens[gIdx]?.type === "IDENT" && (tokens[gIdx + 1]?.value === ";" || tokens[gIdx + 1]?.value === ")")) {
            const aliased = sectionByVar.get(tokens[gIdx].value);
            if (aliased) sectionByVar.set(lhs, aliased);
          }
        }
        // Java pattern-matching `srcVar instanceof Map<?, ?> aliasVar`
        if (tokens[k].value === "instanceof" && tokens[k - 1]?.type === "IDENT") {
          const srcName = tokens[k - 1].value;
          const srcSec = sectionByVar.get(srcName);
          if (srcSec) {
            let jk = k + 1;
            while (jk < mE && tokens[jk].value !== ")" && tokens[jk].value !== ";" && tokens[jk].value !== "{") jk += 1;
            if (tokens[jk - 1]?.type === "IDENT") sectionByVar.set(tokens[jk - 1].value, srcSec);
          }
        }
        // Collect `return new C(...)`
        if (tokens[k].value === "new" && tokens[k + 1]?.value === clsShort && tokens[k + 2]?.value === "(") {
          const cAfter = skipBalancedParens(tokens, k + 2);
          const args = splitTopLevelArgs(k + 2, cAfter);
          if (args.length === ctorArity) {
            let usesMapGet = false;
            for (let ak = k + 3; ak < cAfter; ak += 1) {
              if (tokens[ak].value === "." && tokens[ak + 1]?.value === "get" && tokens[ak + 2]?.value === "(" && tokens[ak + 3]?.type === "STRING") {
                usesMapGet = true;
                break;
              }
            }
            if (usesMapGet) mapCtorCalls.push(args);
          }
        }
      }
      if (mapCtorCalls.length !== 1) continue;

      const ctorArgs = mapCtorCalls[0];
      const slots = {};
      const sectionsUsed = new Set();
      let sectionLookupAmbiguous = false;
      const fallbackLits = !defaultHelperAmbiguous && defaultHelperUsed ? zeroArgDefaults.get(defaultHelperUsed) : null;

      ctorArgs.forEach(([a0, a1], idx) => {
        let jsonKey = null;
        let fallback = fallbackLits && fallbackLits[idx] !== undefined ? fallbackLits[idx] : null;
        for (let ak = a0; ak < a1; ak += 1) {
          if (
            tokens[ak].type === "IDENT" &&
            tokens[ak + 1]?.value === "." &&
            tokens[ak + 2]?.value === "get" &&
            tokens[ak + 3]?.value === "(" &&
            tokens[ak + 4]?.type === "STRING"
          ) {
            const mapVar = tokens[ak].value;
            const secInfo = sectionByVar.get(mapVar);
            if (!secInfo || secInfo === "ambiguous") {
              sectionLookupAmbiguous = true;
            } else {
              sectionsUsed.add(secInfo.key);
              jsonKey = tokens[ak + 4].value;
              const gAfter = skipBalancedParens(tokens, ak + 3);
              for (let fk = gAfter; fk < a1; fk += 1) {
                if (tokens[fk].type === "STRING") { fallback = tokens[fk].value; break; }
                if (tokens[fk].type === "NUMBER") {
                  const nv = Number(tokens[fk].value);
                  if (Number.isInteger(nv)) { fallback = nv; break; }
                }
              }
            }
            break;
          }
        }
        if (jsonKey || fallback !== null) {
          slots[idx] = { key: jsonKey || null, fallback };
        }
      });

      if (!sectionLookupAmbiguous && sectionsUsed.size === 1) {
        javaIntegrationRefs.configBindings.push({
          configClass: clsShort,
          loaderMethod: m.name,
          section: Array.from(sectionsUsed)[0],
          getters,
          slots,
          line: m.line,
        });
      }
    }
  }

  return {
    relPath,
    lineCount,
    packageName,
    packageLine,
    imports,
    defs,
    defsById,
    tokensCapped,
    defsTruncated,
    integrationRefs: javaIntegrationRefs,
  };
}

module.exports = {
  MAX_JAVA_READ_BYTES,
  MAX_JAVA_TOKENS,
  MAX_JAVA_DEFS,
  MAX_JAVA_STEPS_PER_DEF,
  MAX_JAVA_UNKNOWN_CALLS,
  JAVA_STDLIB_PREFIXES,
  JAVA_STDLIB_CLASSES,
  JAVA_STDLIB_METHODS,
  discoverJavaProjects,
  canResolveAcrossJavaBoundary,
  tokenizeJava,
  parseJavaFile,
  isJavaStdlibType,
  baseTypeName,
};
