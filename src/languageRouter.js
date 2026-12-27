const fs = require("fs");
const path = require("path");

const CPP_EXPLICIT_EXTS = new Set([".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"]);
const JS_EXTS = new Set([".js", ".mjs", ".cjs", ".jsx"]);
const TS_EXTS = new Set([".ts", ".mts", ".cts", ".tsx"]);
const JAVA_EXTS = new Set([".java"]);
const HTML_EXTS = new Set([".htm", ".html"]);
const CSS_EXTS = new Set([".css"]);
const CANONICAL_LANGUAGES = ["python", "cpp", "javascript", "typescript", "java", "html", "css"];
const TYPE_DECL_RE = /\.d\.(?:ts|mts|cts)$/i;

function isTypeDeclarationFile(filePath) {
  return TYPE_DECL_RE.test(String(filePath || ""));
}
const IGNORED_DIRS = new Set([
  ".git", ".hg", ".svn", ".venv", "venv", "env", ".env", "__pycache__", "node_modules",
  ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox", "dist", "build", "out",
  "target", "bin", "obj", "vendor", "third_party", "external", "_deps", "cmakefiles",
  ".vs", ".vscode", ".idea", ".cache",
]);
const CPP_HEADER_RE = /\b(?:namespace\s+[A-Za-z_]|class\s+[A-Za-z_]|template\s*<|typename|constexpr|nullptr|public\s*:|private\s*:|protected\s*:)|std::/;

function isIgnoredDirName(name) {
  if (!name || name.startsWith(".")) return true;
  const lower = name.toLowerCase();
  return IGNORED_DIRS.has(lower) || lower.startsWith("cmake-build-");
}

function uriToFsPath(uri) {
  if (!uri) return "";
  if (typeof uri === "string") return uri;
  if (uri.scheme && uri.scheme !== "file") return "";
  if (typeof uri.fsPath === "string" && uri.fsPath) return uri.fsPath;
  if (typeof uri.path === "string" && uri.path) {
    return /^\/[a-zA-Z]:\//.test(uri.path) ? uri.path.slice(1) : uri.path;
  }
  return "";
}

function toPosixRel(root, fsPath) {
  if (!fsPath) return null;
  const normRoot = path.resolve(root);
  const normTarget = path.resolve(fsPath);
  if (process.platform === "win32" || /^[a-zA-Z]:[\\/]/.test(normRoot)) {
    const rLow = normRoot.toLowerCase();
    const tLow = normTarget.toLowerCase();
    const sep = rLow.endsWith("\\") ? "" : "\\";
    if (tLow !== rLow && !tLow.startsWith(rLow + sep)) return null;
    const rel = normTarget.slice(normRoot.length).replace(/^[\\/]+/, "");
    return rel ? rel.split(/[\\/]+/).join("/") : null;
  }
  const rel = path.relative(normRoot, normTarget);
  return !rel || rel.startsWith("..") || path.isAbsolute(rel) ? null : rel.split(/[\\/]+/).join("/");
}

function readSampleSync(filePath, maxBytes = 2048) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytes).toString("utf8");
  } catch (_) {
    return "";
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch (_) {}
  }
}

/**
 * Route a single file to "python", "cpp", "javascript", "html", "css", or "unsupported" using VS Code languageId + extension.
 * `.h` files route to "cpp" only when C++ context is present.
 */
function detectFileLanguage(filePath, options = {}) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const langId = options.languageId || "";
  if (ext === ".py" || langId === "python") return "python";
  if (JAVA_EXTS.has(ext) || langId === "java") return "java";
  if (TS_EXTS.has(ext) || langId === "typescript" || langId === "typescriptreact") return "typescript";
  if (JS_EXTS.has(ext) || langId === "javascript" || langId === "javascriptreact") return "javascript";
  if (HTML_EXTS.has(ext) || langId === "html") return "html";
  if (CSS_EXTS.has(ext) || langId === "css") return "css";
  if (CPP_EXPLICIT_EXTS.has(ext)) return "cpp";
  if (ext === ".h") {
    if (langId === "cpp") return "cpp";
    if (langId === "c") return "unsupported";
    if (options.hasCppContext) return "cpp";
    if (options.contentSample && CPP_HEADER_RE.test(options.contentSample)) return "cpp";
    return "unsupported";
  }
  return langId === "cpp" ? "cpp" : "unsupported";
}

function hasIgnoredSegment(relPosix) {
  return String(relPosix || "").split("/").slice(0, -1).some(isIgnoredDirName);
}

function isSafeWorkspaceRegularFile(root, relPosix) {
  if (!relPosix || hasIgnoredSegment(relPosix)) return false;
  const parts = String(relPosix).split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === "..")) return false;
  let cur = path.resolve(root);
  try {
    for (let i = 0; i < parts.length; i += 1) {
      cur = path.join(cur, parts[i]);
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      if (i < parts.length - 1 && !st.isDirectory()) return false;
      if (i === parts.length - 1 && !st.isFile()) return false;
    }
    return toPosixRel(root, cur) === parts.join("/");
  } catch (_) {
    return false;
  }
}

function allocateLanguageBudgets(totalsByLang, activeLangs, maxFiles, activeLang) {
  const budgets = { python: 0, cpp: 0, javascript: 0, typescript: 0, java: 0, html: 0, css: 0 };
  if (activeLangs.length === 0) return budgets;
  const totalAll = activeLangs.reduce((sum, l) => sum + (totalsByLang[l] || 0), 0);
  if (totalAll <= maxFiles) {
    for (const l of activeLangs) budgets[l] = maxFiles;
    return budgets;
  }
  if (activeLangs.length === 1) {
    budgets[activeLangs[0]] = maxFiles;
    return budgets;
  }

  // Water-filling allocation: small languages keep their exact count; remaining budget splits evenly
  // with remainder priority going to the active editor language.
  let remaining = maxFiles;
  const unresolved = activeLangs.slice();
  // First reserve at least 1 slot per active language when possible
  for (const l of unresolved) {
    if (remaining > 0) {
      budgets[l] = 1;
      remaining -= 1;
    }
  }
  let changed = true;
  while (changed && remaining > 0) {
    changed = false;
    const needing = unresolved.filter((l) => budgets[l] < (totalsByLang[l] || 0));
    if (needing.length === 0) break;
    const share = Math.floor(remaining / needing.length);
    if (share <= 0) break;
    for (const l of needing) {
      const need = (totalsByLang[l] || 0) - budgets[l];
      const add = Math.min(need, share);
      if (add > 0) {
        budgets[l] += add;
        remaining -= add;
        changed = true;
      }
    }
  }
  if (remaining > 0) {
    const priorityOrder = activeLang && activeLangs.includes(activeLang)
      ? [activeLang, ...activeLangs.filter((l) => l !== activeLang)]
      : activeLangs;
    for (const l of priorityOrder) {
      if (remaining <= 0) break;
      const need = Math.max(0, (totalsByLang[l] || 0) - budgets[l]);
      if (need > 0) {
        const add = Math.min(need, remaining);
        budgets[l] += add;
        remaining -= add;
      }
    }
  }
  return budgets;
}

/**
 * Discover workspace languages and bounded file selections without early-breaking before later languages.
 * Discovers Python, C++, HTML, and CSS files together unless `preferredLanguage` explicitly overrides.
 */
function discoverWorkspaceFiles(workspaceRoot, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 250;
  const sampleCap = Number.isInteger(options.sampleCap) && options.sampleCap > 0 ? options.sampleCap : Math.max(maxFiles * 4, 2000);
  const root = path.resolve(workspaceRoot);
  const pySample = [];
  const explicitCppSample = [];
  const dotHSample = [];
  const jsSample = [];
  const tsSample = [];
  const javaSample = [];
  const htmlSample = [];
  const cssSample = [];
  let totalPython = 0;
  let totalExplicitCpp = 0;
  let totalDotH = 0;
  let totalJavascript = 0;
  let totalTypescript = 0;
  let totalJava = 0;
  let totalHtml = 0;
  let totalCss = 0;
  let unsupportedCount = 0;
  let cSourceCount = 0;

  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return {
      mode: "unsupported",
      selectedLanguage: null,
      languages: [],
      bothLanguagesPresent: false,
      pythonFiles: [],
      cppFiles: [],
      javascriptFiles: [],
      typescriptFiles: [],
      javaFiles: [],
      htmlFiles: [],
      cssFiles: [],
      pyMaxFiles: 0,
      cppMaxFiles: 0,
      jsMaxFiles: 0,
      tsMaxFiles: 0,
      javaMaxFiles: 0,
      htmlMaxFiles: 0,
      cssMaxFiles: 0,
      totalPython: 0,
      totalCpp: 0,
      totalJavascript: 0,
      totalTypescript: 0,
      totalJava: 0,
      totalHtml: 0,
      totalCss: 0,
      hasCppContext: false,
      truncated: false,
      totalDiscoveredFiles: 0,
      unsupportedCount: 0,
    };
  }

  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs = [];
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!isIgnoredDirName(ent.name)) subdirs.push(path.join(dir, ent.name));
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      const rel = path.relative(root, path.join(dir, ent.name)).split(path.sep).join("/");
      if (ext === ".py") {
        totalPython += 1;
        if (pySample.length < sampleCap) pySample.push(rel);
      } else if (CPP_EXPLICIT_EXTS.has(ext)) {
        totalExplicitCpp += 1;
        if (explicitCppSample.length < sampleCap) explicitCppSample.push(rel);
      } else if (ext === ".h") {
        totalDotH += 1;
        if (dotHSample.length < sampleCap) dotHSample.push(rel);
      } else if (TS_EXTS.has(ext)) {
        totalTypescript += 1;
        if (tsSample.length < sampleCap) tsSample.push(rel);
      } else if (JS_EXTS.has(ext)) {
        totalJavascript += 1;
        if (jsSample.length < sampleCap) jsSample.push(rel);
      } else if (JAVA_EXTS.has(ext)) {
        totalJava += 1;
        if (javaSample.length < sampleCap) javaSample.push(rel);
      } else if (HTML_EXTS.has(ext)) {
        totalHtml += 1;
        if (htmlSample.length < sampleCap) htmlSample.push(rel);
      } else if (CSS_EXTS.has(ext)) {
        totalCss += 1;
        if (cssSample.length < sampleCap) cssSample.push(rel);
      } else {
        if (ext === ".c") cSourceCount += 1;
        unsupportedCount += 1;
      }
    }
    for (let i = subdirs.length - 1; i >= 0; i -= 1) stack.push(subdirs[i]);
  }

  let hasCppContext = totalExplicitCpp > 0;
  if (!hasCppContext && options.vscode?.workspace?.textDocuments) {
    const rootLower = root.toLowerCase();
    hasCppContext = options.vscode.workspace.textDocuments.some(
      (doc) => doc?.uri?.scheme === "file" && doc.languageId === "cpp" && path.resolve(doc.uri.fsPath).toLowerCase().startsWith(rootLower)
    );
  }
  if (!hasCppContext && dotHSample.length > 0 && cSourceCount === 0) {
    hasCppContext = dotHSample.slice(0, 16).some((rel) => CPP_HEADER_RE.test(readSampleSync(path.join(root, rel))));
  }

  const totalCpp = hasCppContext ? totalExplicitCpp + totalDotH : 0;
  if (!hasCppContext) unsupportedCount += totalDotH;

  let cppAll = hasCppContext && dotHSample.length > 0
    ? explicitCppSample.concat(dotHSample).sort()
    : explicitCppSample.slice().sort();
  let jsAll = jsSample.slice().sort();
  let tsAll = tsSample.slice().sort();
  let javaAll = javaSample.slice().sort();
  let htmlAll = htmlSample.slice().sort();
  let cssAll = cssSample.slice().sort();

  const activeRel = typeof options.activeFileRel === "string" ? options.activeFileRel.replace(/\\/g, "/") : null;
  let activeLang = options.activeLanguage || null;
  if (!activeLang && activeRel) {
    const detected = detectFileLanguage(activeRel, { hasCppContext });
    if (CANONICAL_LANGUAGES.includes(detected)) activeLang = detected;
  }

  const presentMap = {
    python: totalPython > 0,
    cpp: totalCpp > 0 || activeLang === "cpp",
    javascript: totalJavascript > 0 || activeLang === "javascript",
    typescript: totalTypescript > 0 || activeLang === "typescript",
    java: totalJava > 0 || activeLang === "java",
    html: totalHtml > 0 || activeLang === "html",
    css: totalCss > 0 || activeLang === "css",
  };
  const presentLanguages = CANONICAL_LANGUAGES.filter((l) => presentMap[l]);
  const bothLanguagesPresent = presentLanguages.length > 1;
  const pref = options.preferredLanguage;

  let mode = "unsupported";
  let selectedLanguage = null;
  let languages = [];
  if (pref && presentMap[pref]) {
    mode = pref;
    selectedLanguage = pref;
    languages = [pref];
  } else if (presentLanguages.length > 1) {
    mode = "mixed";
    selectedLanguage = "mixed";
    languages = presentLanguages;
  } else if (presentLanguages.length === 1) {
    mode = presentLanguages[0];
    selectedLanguage = presentLanguages[0];
    languages = presentLanguages;
  }

  // Ensure eligible active file inside workspace (outside ignored/symlink dirs) is prioritized even above cap
  if (activeRel && isSafeWorkspaceRegularFile(root, activeRel)) {
    const activeDetected = detectFileLanguage(activeRel, {
      languageId: activeLang === "cpp" ? "cpp" : activeLang || "",
      hasCppContext: hasCppContext || activeLang === "cpp",
    });
    if (activeDetected === "cpp" && languages.includes("cpp")) {
      cppAll = [activeRel, ...cppAll.filter((f) => f !== activeRel)];
    } else if (activeDetected === "javascript" && languages.includes("javascript")) {
      jsAll = [activeRel, ...jsAll.filter((f) => f !== activeRel)];
    } else if (activeDetected === "typescript" && languages.includes("typescript")) {
      tsAll = [activeRel, ...tsAll.filter((f) => f !== activeRel)];
    } else if (activeDetected === "java" && languages.includes("java")) {
      javaAll = [activeRel, ...javaAll.filter((f) => f !== activeRel)];
    } else if (activeDetected === "html" && languages.includes("html")) {
      htmlAll = [activeRel, ...htmlAll.filter((f) => f !== activeRel)];
    } else if (activeDetected === "css" && languages.includes("css")) {
      cssAll = [activeRel, ...cssAll.filter((f) => f !== activeRel)];
    }
  }

  const totalsByLang = {
    python: totalPython,
    cpp: Math.max(totalCpp, cppAll.length),
    javascript: Math.max(totalJavascript, jsAll.length),
    typescript: Math.max(totalTypescript, tsAll.length),
    java: Math.max(totalJava, javaAll.length),
    html: Math.max(totalHtml, htmlAll.length),
    css: Math.max(totalCss, cssAll.length),
  };
  const budgets = allocateLanguageBudgets(totalsByLang, languages, maxFiles, activeLang);

  const pySelected = languages.includes("python") ? pySample.slice(0, budgets.python) : [];
  const cppSelected = languages.includes("cpp") ? cppAll.slice(0, budgets.cpp) : [];
  const jsSelected = languages.includes("javascript") ? jsAll.slice(0, budgets.javascript) : [];
  const tsSelected = languages.includes("typescript") ? tsAll.slice(0, budgets.typescript) : [];
  const javaSelected = languages.includes("java") ? javaAll.slice(0, budgets.java) : [];
  const htmlSelected = languages.includes("html") ? htmlAll.slice(0, budgets.html) : [];
  const cssSelected = languages.includes("css") ? cssAll.slice(0, budgets.css) : [];

  const effTotals = {
    python: totalPython,
    cpp: Math.max(totalCpp, cppSelected.length),
    javascript: Math.max(totalJavascript, jsSelected.length),
    typescript: Math.max(totalTypescript, tsSelected.length),
    java: Math.max(totalJava, javaSelected.length),
    html: Math.max(totalHtml, htmlSelected.length),
    css: Math.max(totalCss, cssSelected.length),
  };
  const totalDiscoveredFiles = languages.reduce((sum, l) => sum + (effTotals[l] || 0), 0);
  const truncated = languages.some((l) => (effTotals[l] || 0) > (budgets[l] || 0));

  let omittedFiles = [];
  let omittedByLanguage = null;
  if (truncated) {
    const MAX_OMITTED_SAMPLE = 50;
    const candidates = [];
    if (languages.includes("python") && pySample.length > pySelected.length) {
      for (const p of pySample.slice(pySelected.length)) candidates.push({ path: p, language: "python" });
    }
    if (languages.includes("cpp") && cppAll.length > cppSelected.length) {
      for (const p of cppAll.slice(cppSelected.length)) candidates.push({ path: p, language: "cpp" });
    }
    if (languages.includes("javascript") && jsAll.length > jsSelected.length) {
      for (const p of jsAll.slice(jsSelected.length)) candidates.push({ path: p, language: "javascript" });
    }
    if (languages.includes("typescript") && tsAll.length > tsSelected.length) {
      for (const p of tsAll.slice(tsSelected.length)) candidates.push({ path: p, language: "typescript" });
    }
    if (languages.includes("java") && javaAll.length > javaSelected.length) {
      for (const p of javaAll.slice(javaSelected.length)) candidates.push({ path: p, language: "java" });
    }
    if (languages.includes("html") && htmlAll.length > htmlSelected.length) {
      for (const p of htmlAll.slice(htmlSelected.length)) candidates.push({ path: p, language: "html" });
    }
    if (languages.includes("css") && cssAll.length > cssSelected.length) {
      for (const p of cssAll.slice(cssSelected.length)) candidates.push({ path: p, language: "css" });
    }
    candidates.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    omittedFiles = candidates.slice(0, MAX_OMITTED_SAMPLE);
    omittedByLanguage = {};
    const selectedMap = {
      python: pySelected.length,
      cpp: cppSelected.length,
      javascript: jsSelected.length,
      typescript: tsSelected.length,
      java: javaSelected.length,
      html: htmlSelected.length,
      css: cssSelected.length,
    };
    for (const lang of languages) {
      if ((effTotals[lang] || 0) > (selectedMap[lang] || 0)) {
        omittedByLanguage[lang] = { scanned: selectedMap[lang] || 0, total: effTotals[lang] || 0 };
      }
    }
  }

  return {
    mode,
    selectedLanguage,
    languages,
    presentLanguages,
    bothLanguagesPresent,
    pythonFiles: pySelected,
    cppFiles: cppSelected,
    javascriptFiles: jsSelected,
    typescriptFiles: tsSelected,
    javaFiles: javaSelected,
    htmlFiles: htmlSelected,
    cssFiles: cssSelected,
    pyMaxFiles: budgets.python,
    cppMaxFiles: budgets.cpp,
    jsMaxFiles: budgets.javascript,
    tsMaxFiles: budgets.typescript,
    javaMaxFiles: budgets.java,
    htmlMaxFiles: budgets.html,
    cssMaxFiles: budgets.css,
    totalPython,
    totalCpp: effTotals.cpp,
    totalJavascript: effTotals.javascript,
    totalTypescript: effTotals.typescript,
    totalJava: effTotals.java,
    totalHtml: effTotals.html,
    totalCss: effTotals.css,
    hasCppContext,
    truncated,
    totalDiscoveredFiles,
    omittedFiles,
    omittedByLanguage,
    unsupportedCount,
  };
}

module.exports = {
  CPP_EXPLICIT_EXTS,
  JS_EXTS,
  TS_EXTS,
  JAVA_EXTS,
  HTML_EXTS,
  CSS_EXTS,
  CANONICAL_LANGUAGES,
  IGNORED_DIRS,
  isIgnoredDirName,
  detectFileLanguage,
  discoverWorkspaceFiles,
  isSafeWorkspaceRegularFile,
  isTypeDeclarationFile,
  toPosixRel,
  uriToFsPath,
};
