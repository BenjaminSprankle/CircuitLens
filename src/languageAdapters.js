const path = require("path");

const CANONICAL_LANGUAGES = ["python", "cpp", "javascript", "typescript", "java", "html", "css"];

function stripCommentsAndBlankLines(text, kind) {
  const s = String(text || "").slice(0, 16384);
  if (kind === "python") {
    return s
      .split(/\r?\n/)
      .map((l) => l.replace(/#.*$/, "").trim())
      .filter(Boolean)
      .join("\n");
  }
  if (kind === "html") {
    return s.replace(/<!--[\s\S]*?-->/g, "").trim();
  }
  // C-like / JS / CSS comments
  return s
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(kind === "css" ? /(?!)/ : /\/\/.*$/gm, "")
    .trim();
}

function getPackageJson(ext) {
  return (ext && ext.packageJSON && typeof ext.packageJSON === "object") ? ext.packageJSON : {};
}

function isSyntaxOnlyExtension(ext) {
  if (!ext) return false;
  const pkg = getPackageJson(ext);
  const hasRuntimeEntry = Boolean(pkg.main || pkg.browser);
  const contributes = pkg.contributes && typeof pkg.contributes === "object" ? pkg.contributes : {};
  const hasGrammarsOrLangs = Boolean(
    (Array.isArray(contributes.grammars) && contributes.grammars.length > 0) ||
      (Array.isArray(contributes.languages) && contributes.languages.length > 0)
  );
  if (!hasRuntimeEntry && hasGrammarsOrLangs) {
    return true;
  }
  return false;
}

const LANGUAGE_ADAPTERS = Object.freeze({
  python: {
    id: "python",
    label: "Python",
    shortLabel: "PY",
    extensions: [".py"],
    stubExtensions: [".pyi"],
    vscodeLanguageIds: ["python"],
    debugAdapterFamilies: ["python"],
    supportsWorkspaceTrustRestricted: false,
    semanticExtensionIds: [
      "ms-python.vscode-pylance",
      "detachhead.basedpyright",
      "astral-sh.ty",
      "ms-python.python",
    ],
    activationExtensionIds: ["ms-python.python", "ms-python.vscode-pylance"],
    configPrefixes: ["python.", "circuitlens."],
    installHint: "Install/enable Pylance (ms-python.vscode-pylance) or a Python language server.",
    hasStructuralContent(text) {
      const clean = stripCommentsAndBlankLines(text, "python");
      if (!clean) return false;
      return (
        /(?:^|\n)\s*(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(clean) ||
        /(?:^|\n)\s*class\s+[A-Za-z_][A-Za-z0-9_]*/.test(clean) ||
        /(?:^|\n)\s*[A-Za-z_][A-Za-z0-9_]*\s*(?::[^=\n]+)?=\s*\S+/.test(clean)
      );
    },
    inspectConfigIssue(vscode, isTrusted) {
      if (!isTrusted) {
        return {
          code: "untrusted",
          message: "Python language provider is disabled in Restricted Mode (untrusted workspace).",
        };
      }
      try {
        const pyCfg = vscode?.workspace?.getConfiguration?.("python");
        const ls = pyCfg?.get?.("languageServer");
        if (typeof ls === "string" && ls.trim().toLowerCase() === "none") {
          return {
            code: "config-disabled",
            message: 'Python language server is disabled ("python.languageServer": "None").',
          };
        }
      } catch (_) {}
      return null;
    },
  },

  cpp: {
    id: "cpp",
    label: "C++",
    shortLabel: "C++",
    extensions: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".h"],
    vscodeLanguageIds: ["cpp"],
    debugAdapterFamilies: ["cpp"],
    supportsWorkspaceTrustRestricted: false,
    semanticExtensionIds: [
      "ms-vscode.cpptools",
      "llvm-vs-code-extensions.vscode-clangd",
    ],
    activationExtensionIds: ["ms-vscode.cpptools", "llvm-vs-code-extensions.vscode-clangd"],
    configPrefixes: ["C_Cpp.", "clangd.", "circuitlens."],
    installHint: "Install/enable C/C++ (ms-vscode.cpptools) or clangd.",
    hasStructuralContent(text) {
      const clean = stripCommentsAndBlankLines(text, "cpp");
      if (!clean) return false;
      const withoutPreproc = clean
        .split(/\r?\n/)
        .filter((l) => !/^\s*#/.test(l))
        .join("\n")
        .trim();
      if (!withoutPreproc) return false;
      return (
        /[{}]/.test(withoutPreproc) ||
        /\b(?:class|struct|enum|namespace|union)\s+[A-Za-z_][A-Za-z0-9_]*/.test(withoutPreproc) ||
        /[A-Za-z_~][A-Za-z0-9_:<>]*\s*\([^)]*\)\s*(?:const|volatile|noexcept|override|final|->[^;{]+)*\s*[;{]/.test(withoutPreproc)
      );
    },
    inspectConfigIssue(vscode, isTrusted) {
      if (!isTrusted) {
        return {
          code: "untrusted",
          message: "C++ language provider is disabled in Restricted Mode (untrusted workspace).",
        };
      }
      try {
        const cppCfg = vscode?.workspace?.getConfiguration?.("C_Cpp");
        const engine = cppCfg?.get?.("intelliSenseEngine");
        if (typeof engine === "string" && engine.trim().toLowerCase() === "disabled") {
          return {
            code: "config-disabled",
            message: 'C++ IntelliSense engine is disabled ("C_Cpp.intelliSenseEngine": "Disabled").',
          };
        }
      } catch (_) {}
      return null;
    },
  },

  javascript: {
    id: "javascript",
    label: "JavaScript",
    shortLabel: "JS",
    extensions: [".js", ".mjs", ".cjs", ".jsx"],
    vscodeLanguageIds: ["javascript", "javascriptreact"],
    debugAdapterFamilies: ["javascript"],
    supportsWorkspaceTrustRestricted: false,
    semanticExtensionIds: ["vscode.typescript-language-features"],
    activationExtensionIds: ["vscode.typescript-language-features"],
    configPrefixes: ["javascript.", "typescript.", "circuitlens."],
    installHint: "Enable VS Code's built-in TypeScript and JavaScript Language Features.",
    hasStructuralContent(text) {
      const clean = stripCommentsAndBlankLines(text, "javascript");
      if (!clean) return false;
      return (
        /\b(?:function|class|export)\b/.test(clean) ||
        /\b(?:const|let|var)\s+[A-Za-z_${[][A-Za-z0-9_$]*/.test(clean) ||
        /=>/.test(clean) ||
        /\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(clean)
      );
    },
    inspectConfigIssue(vscode, isTrusted) {
      if (!isTrusted) {
        return {
          code: "untrusted",
          message: "JavaScript language provider is disabled in Restricted Mode (untrusted workspace).",
        };
      }
      return null;
    },
  },

  typescript: {
    id: "typescript",
    label: "TypeScript",
    shortLabel: "TS",
    extensions: [".ts", ".mts", ".cts", ".tsx", ".d.ts", ".d.mts", ".d.cts"],
    stubExtensions: [".d.ts", ".d.mts", ".d.cts"],
    vscodeLanguageIds: ["typescript", "typescriptreact"],
    debugAdapterFamilies: ["javascript", "typescript"],
    supportsWorkspaceTrustRestricted: false,
    semanticExtensionIds: ["vscode.typescript-language-features"],
    activationExtensionIds: ["vscode.typescript-language-features"],
    configPrefixes: ["typescript.", "javascript.", "circuitlens."],
    installHint: "Enable VS Code's built-in TypeScript and JavaScript Language Features.",
    hasStructuralContent(text) {
      const clean = stripCommentsAndBlankLines(text, "javascript");
      if (!clean) return false;
      return (
        /\b(?:function|class|interface|type|enum|namespace|declare|abstract|export|import)\b/.test(clean) ||
        /\b(?:const|let|var)\s+[A-Za-z_${[][A-Za-z0-9_$]*/.test(clean) ||
        /=>/.test(clean) ||
        /\bmodule\.exports\b|\bexports\.[A-Za-z_$]/.test(clean)
      );
    },
    inspectConfigIssue(vscode, isTrusted) {
      if (!isTrusted) {
        return {
          code: "untrusted",
          message: "TypeScript language provider is disabled in Restricted Mode (untrusted workspace).",
        };
      }
      return null;
    },
  },

  java: {
    id: "java",
    label: "Java",
    shortLabel: "JAVA",
    extensions: [".java"],
    vscodeLanguageIds: ["java"],
    debugAdapterFamilies: ["java"],
    supportsWorkspaceTrustRestricted: false,
    semanticExtensionIds: [
      "oracle.oracle-java",
      "redhat.java",
    ],
    activationExtensionIds: [
      "oracle.oracle-java",
      "redhat.java",
    ],
    configPrefixes: ["jdk.", "java.", "circuitlens."],
    installHint: "Install/enable Oracle Java (oracle.oracle-java) or Language Support for Java (redhat.java) with a JDK configured.",
    hasStructuralContent(text) {
      const clean = stripCommentsAndBlankLines(text, "cpp");
      if (!clean) return false;
      return (
        /\b(?:class|interface|enum|record)\s+[A-Za-z_$][A-Za-z0-9_$]*/.test(clean) ||
        /@\s*interface\s+[A-Za-z_$][A-Za-z0-9_$]*/.test(clean) ||
        /[{}]/.test(clean)
      );
    },
    inspectConfigIssue(vscode, isTrusted) {
      if (!isTrusted) {
        return {
          code: "untrusted",
          message: "Java language provider is disabled in Restricted Mode (untrusted workspace).",
        };
      }
      try {
        const jdkCfg = vscode?.workspace?.getConfiguration?.("jdk");
        const javaCfg = vscode?.workspace?.getConfiguration?.("java");
        const clCfg = vscode?.workspace?.getConfiguration?.("circuitlens");
        if (
          jdkCfg?.get?.("enabled") === false ||
          javaCfg?.get?.("enabled") === false ||
          clCfg?.get?.("javaEnabled") === false
        ) {
          return {
            code: "config-disabled",
            message: "Java language provider is disabled in workspace settings.",
          };
        }
      } catch (_) {}
      return null;
    },
  },

  html: {
    id: "html",
    label: "HTML",
    shortLabel: "HTML",
    extensions: [".html", ".htm"],
    vscodeLanguageIds: ["html"],
    debugAdapterFamilies: [],
    supportsWorkspaceTrustRestricted: true,
    semanticExtensionIds: ["vscode.html-language-features"],
    activationExtensionIds: ["vscode.html-language-features"],
    configPrefixes: ["html.", "circuitlens."],
    installHint: "Enable VS Code's built-in HTML Language Features.",
    hasStructuralContent(text) {
      const clean = stripCommentsAndBlankLines(text, "html");
      if (!clean) return false;
      return /<[A-Za-z][A-Za-z0-9:._-]*(?:\s|>|\/)/.test(clean);
    },
    inspectConfigIssue() {
      return null;
    },
  },

  css: {
    id: "css",
    label: "CSS",
    shortLabel: "CSS",
    extensions: [".css"],
    vscodeLanguageIds: ["css"],
    debugAdapterFamilies: [],
    supportsWorkspaceTrustRestricted: true,
    semanticExtensionIds: ["vscode.css-language-features"],
    activationExtensionIds: ["vscode.css-language-features"],
    configPrefixes: ["css.", "circuitlens."],
    installHint: "Enable VS Code's built-in CSS Language Features.",
    hasStructuralContent(text) {
      const clean = stripCommentsAndBlankLines(text, "css");
      if (!clean) return false;
      return /\{[\s\S]*\}/.test(clean);
    },
    inspectConfigIssue() {
      return null;
    },
  },
});

function getLanguageAdapter(lang) {
  return Object.prototype.hasOwnProperty.call(LANGUAGE_ADAPTERS, lang)
    ? LANGUAGE_ADAPTERS[lang]
    : null;
}

function listLanguageAdapters() {
  return CANONICAL_LANGUAGES.map((id) => LANGUAGE_ADAPTERS[id]);
}

function isRelevantConfigChange(ev) {
  if (!ev || typeof ev.affectsConfiguration !== "function") return true;
  if (ev.affectsConfiguration("circuitlens")) return true;
  for (const adapter of listLanguageAdapters()) {
    for (const prefix of adapter.configPrefixes || []) {
      const section = prefix.replace(/\.$/, "");
      if (ev.affectsConfiguration(section)) return true;
    }
  }
  return false;
}

function detectMatchingExtensions(vscode, adapter) {
  const allExts = Array.isArray(vscode?.extensions?.all) ? vscode.extensions.all : [];
  const getExt = typeof vscode?.extensions?.getExtension === "function"
    ? (id) => vscode.extensions.getExtension(id)
    : () => null;

  const semantic = [];
  const syntaxOnly = [];
  const seenIds = new Set();

  for (const id of adapter.semanticExtensionIds || []) {
    const ext = getExt(id);
    if (ext) {
      seenIds.add(id);
      if (isSyntaxOnlyExtension(ext)) syntaxOnly.push(ext);
      else semantic.push(ext);
    }
  }

  for (const ext of allExts) {
    if (!ext || !ext.id || seenIds.has(ext.id)) continue;
    const pkg = getPackageJson(ext);
    const langs = pkg?.contributes?.languages;
    if (!Array.isArray(langs)) continue;
    const matchesLang = langs.some((l) => adapter.vscodeLanguageIds.includes(l?.id));
    if (!matchesLang) continue;
    seenIds.add(ext.id);
    if (isSyntaxOnlyExtension(ext)) syntaxOnly.push(ext);
  }

  return { semantic, syntaxOnly };
}

function formatLanguageLabel(lang) {
  const adapter = getLanguageAdapter(lang);
  return adapter ? adapter.label : String(lang || "").toUpperCase();
}

module.exports = {
  CANONICAL_LANGUAGES,
  LANGUAGE_ADAPTERS,
  detectMatchingExtensions,
  formatLanguageLabel,
  getLanguageAdapter,
  isRelevantConfigChange,
  isSyntaxOnlyExtension,
  listLanguageAdapters,
};
