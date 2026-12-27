/**
 * Generic, multi-layer, level-aware walkthrough generator built strictly from static AST & data-flow facts.
 * Generates:
 *   1. Workspace Layer: Quick Path overview or bounded Full Tour across Beginner / Developer / Expert.
 *   2. File Layer: Level-aware tour for any .py file (including empty, syntax-error, no-import, library files).
 *   3. Function / Method / Nested Function Layer: Targeted tour scoped by exact callableId across all 3 levels.
 */

const { buildDataFlowIndex, findRepresentativeFlows, traceValue, normalizeLevel } = require("../media/dataflowTrace");
const {
  pluralize,
  isVagueIdentifier,
  formatReadableName,
  formatTargetWords,
  joinNaturalList,
  buildBeginnerCallableSequence,
  presentCallable,
} = require("../media/presentation");

const MAX_QUICK_KEY_FILES = 5;
const MAX_FULL_TOUR_FILES = 80;
const MAX_FILE_COMPONENT_STEPS = 24;

function formatModuleLabel(filePath) {
  const raw = String(filePath || "").replace(/\\/g, "/").trim();
  if (!raw) return "module";
  const parts = raw.split("/").filter(Boolean);
  const fileName = parts[parts.length - 1] || raw;
  if (fileName === "__init__.py") {
    const pkg = parts.length >= 2 ? parts[parts.length - 2] : "root";
    return `the ${formatReadableName(pkg)} package`;
  }
  if (fileName === "__main__.py") {
    return "the package startup file";
  }
  const stem = fileName.replace(/\.(?:d\.(?:ts|mts|cts)|py|cpp|cc|cxx|hpp|hh|hxx|h|js|mjs|cjs|jsx|ts|mts|cts|tsx|java|html?|css)$/i, "");
  if (/\.html?$/i.test(fileName)) return `the ${formatReadableName(stem)} page`;
  if (/\.css$/i.test(fileName)) return `the ${formatReadableName(stem)} stylesheet`;
  return `the ${formatReadableName(stem)} module`;
}

function formatModuleShortName(filePath) {
  const raw = String(filePath || "").replace(/\\/g, "/").trim();
  if (!raw) return "module";
  const parts = raw.split("/").filter(Boolean);
  const fileName = parts[parts.length - 1] || raw;
  if (fileName === "__init__.py") {
    const pkg = parts.length >= 2 ? parts[parts.length - 2] : "root";
    return `${formatReadableName(pkg)} package`;
  }
  if (fileName === "__main__.py") {
    return "package startup";
  }
  return formatReadableName(fileName.replace(/\.(?:d\.(?:ts|mts|cts)|py|cpp|cc|cxx|hpp|hh|hxx|h|js|mjs|cjs|jsx|ts|mts|cts|tsx|java|html?|css)$/i, ""));
}

function formatBeginnerLimitsText(parseErrs, totalDyn, totalUnres) {
  const sentences = [];
  if (parseErrs > 0) {
    sentences.push(
      `${pluralize(parseErrs, "file")} had a syntax issue, so CircuitLens could not read inside ${parseErrs === 1 ? "it" : "them"}.`
    );
  }
  const totalUnknown = totalDyn + totalUnres;
  if (totalDyn > 0) {
    sentences.push(
      `Some steps depend on what happens when the program runs. We could not follow ${pluralize(totalUnknown, "connection")}.`
    );
  } else if (totalUnres > 0) {
    sentences.push(
      `We could not follow ${pluralize(totalUnres, "connection")} to outside or unknown code.`
    );
  }
  if (sentences.length === 0) return null;
  return sentences.join(" ");
}

function isInitBarrel(file) {
  return (
    file.name === "__init__.py" &&
    (file.metrics?.classes || 0) === 0 &&
    (file.metrics?.functions || 0) === 0
  );
}

/**
 * Determine honest static entry evidence for a file without guessing by filename.
 * @param {object} file
 * @returns {{kind: "main_guard"|"main_module"|"top_level_effects"|"library", line: number, calls: string[]}}
 */
function getEntryEvidence(file) {
  if (file.entryInfo && file.entryInfo.kind) {
    return {
      kind: file.entryInfo.kind,
      line: file.entryInfo.mainGuardLine || file.entryInfo.entryLine || 1,
      calls: Array.isArray(file.entryInfo.mainGuardCalls) ? file.entryInfo.mainGuardCalls : [],
    };
  }
  const hasEntryComp = (file.internal?.components || []).some((c) => c.kind === "entrypoint");
  if (file.name === "__main__.py") {
    return { kind: "main_module", line: 1, calls: [] };
  }
  if (hasEntryComp) {
    return { kind: "top_level_effects", line: 1, calls: [] };
  }
  return { kind: "library", line: 1, calls: [] };
}

function describeEntryPhrase(file, evidence, level) {
  const lvl = normalizeLevel(level);
  const isCpp = file && file.language === "cpp";
  const isJava = file && file.language === "java";
  const isJs = file && file.language === "javascript";
  const isTs = file && file.language === "typescript";
  const isJsLike = isJs || isTs;
  const isHtml = file && file.language === "html";
  const isCss = file && file.language === "css";
  if (isHtml) {
    if (lvl === "beginner") {
      return evidence.kind === "html_document"
        ? "An HTML page that structures content and connects stylesheets or links."
        : "An HTML markup fragment defining reusable page structure.";
    }
    if (lvl === "expert") {
      return `kind=${evidence.kind} at ${file.path}:${evidence.line}; elements=${file.metrics?.elements || 0}; stylesheets=${file.metrics?.stylesheets || 0}; matches=${file.metrics?.matchedSelectors || 0}`;
    }
    return evidence.kind === "html_document"
      ? `HTML document (${file.metrics?.elements || 0} elements, ${file.metrics?.stylesheets || 0} stylesheet link(s)).`
      : `HTML markup fragment (${file.metrics?.elements || 0} elements).`;
  }
  if (isCss) {
    if (lvl === "beginner") {
      return (file.metrics?.linkedByHtml || 0) > 0
        ? "A CSS stylesheet that controls the look of linked HTML pages."
        : "A CSS stylesheet with style rules (not currently linked by any scanned HTML page).";
    }
    if (lvl === "expert") {
      return `kind=css_stylesheet at ${file.path}:${evidence.line}; rules=${file.metrics?.rules || 0}; imports=${file.metrics?.imports || 0}; linkedHtml=${file.metrics?.linkedByHtml || 0}`;
    }
    return `CSS stylesheet (${file.metrics?.rules || 0} rules, ${file.metrics?.imports || 0} @import(s)).`;
  }
  if (lvl === "beginner") {
    if (evidence.kind === "cpp_main" || evidence.kind === "java_main") {
      const calls = evidence.calls.slice(0, 2).map(formatReadableName);
      const callPart = calls.length > 0 ? ` and starts by calling ${joinNaturalList(calls)}` : "";
      return `Defines main()${callPart}, which is the program's starting point.`;
    }
    if (evidence.kind === "main_guard") {
      const calls = evidence.calls.slice(0, 2).map(formatReadableName);
      const callPart = calls.length > 0 ? ` and starts by running ${joinNaturalList(calls)}` : "";
      return isJsLike
        ? `Has a direct-run check (require.main === module)${callPart}, so this script can run on its own.`
        : `Has a main startup block${callPart}, so this file can be run directly.`;
    }
    if (evidence.kind === "main_module") {
      return "Acts as the startup file when this folder is launched as a program.";
    }
    if (evidence.kind === "top_level_effects") {
      return "Runs its top-level statements from top to bottom when run or imported.";
    }
    return "Provides reusable building blocks for other files (no automatic startup block of its own).";
  }

  if (lvl === "expert") {
    if (evidence.kind === "cpp_main" || evidence.kind === "java_main") {
      return `entry=${evidence.kind} at ${file.path}:${evidence.line}; providerCalls=[${evidence.calls.join(", ")}]`;
    }
    if (evidence.kind === "main_guard") {
      return `entry=main_guard at ${file.path}:${evidence.line}; calls=[${evidence.calls.join(", ")}]`;
    }
    if (evidence.kind === "main_module") {
      return `entry=main_module (__main__.py) at ${file.path}:${evidence.line}`;
    }
    if (evidence.kind === "top_level_effects") {
      return `entry=top_level_effects at ${file.path}:${evidence.line} (executes on import or direct run)`;
    }
    return isCpp
      ? "entry=library (declarations/definitions only; no global main() found)"
      : isJava
      ? "entry=library (Java classes/interfaces only; no main() method found)"
      : isTs
      ? file.jsMeta?.isTypeDeclarationFile
        ? "entry=type_declarations (.d.ts type/ambient signatures only; erased at runtime)"
        : "entry=library (TypeScript exports/definitions only; no top-level execution or main guard found)"
      : isJs
      ? "entry=library (exports/definitions only; no top-level execution or main guard found)"
      : "entry=library (definitions only; no __main__ guard or top-level side effects)";
  }

  if (evidence.kind === "cpp_main" || evidence.kind === "java_main") {
    const callNote = evidence.calls.length > 0 ? ` calling ${evidence.calls.slice(0, 2).join(", ")}` : "";
    return `Entry point: main() at line ${evidence.line}${callNote}.`;
  }
  if (evidence.kind === "main_guard") {
    const callNote = evidence.calls.length > 0 ? ` calling ${evidence.calls.slice(0, 2).join(", ")}` : "";
    return isJsLike
      ? `Possible start: require.main === module guard at line ${evidence.line}${callNote}.`
      : `Possible start: guarded if __name__ == "__main__" block at line ${evidence.line}${callNote}.`;
  }
  if (evidence.kind === "main_module") {
    return `Possible start: __main__.py package entry module (line ${evidence.line}).`;
  }
  if (evidence.kind === "top_level_effects") {
    return `Contains top-level statements at line ${evidence.line} (runs if imported or executed directly).`;
  }
  return isCpp
    ? "Definitions/declarations only (no global main() in this file)."
    : isJava
    ? "Java types/methods only (no main() entry method in this file)."
    : isTs
    ? file.jsMeta?.isTypeDeclarationFile
      ? "TypeScript declaration file (.d.ts — type and ambient signatures only, erased at runtime)."
      : "Exports/definitions only (TypeScript module — no top-level execution found)."
    : isJs
    ? "Exports/definitions only (JavaScript module — no top-level execution found)."
    : "Definitions only (library module — no __main__ guard or top-level calls found).";
}

function describeInternals(file, level) {
  const lvl = normalizeLevel(level);
  const internal = file.internal || {};
  const components = internal.components || [];
  const edges = internal.edges || [];

  if (file.language === "html") {
    const m = file.metrics || {};
    if (lvl === "beginner") {
      return `Contains ${pluralize(m.elements || 0, "HTML element")}, ${pluralize(m.styleBlocks || 0, "embedded style block")}, and ${pluralize(m.matchedSelectors || 0, "matched style rule")}.`;
    }
    if (lvl === "expert") {
      return `elements=${m.elements || 0}; styleBlocks=${m.styleBlocks || 0}; inlineStyles=${m.inlineStyles || 0}; matchedSelectors=${m.matchedSelectors || 0}; templateElements=${m.templateElements || 0}`;
    }
    return `HTML structure: ${m.elements || 0} elements, ${m.styleBlocks || 0} <style> block(s), ${m.inlineStyles || 0} inline style(s), ${m.matchedSelectors || 0} proven CSS matches.`;
  }
  if (file.language === "css") {
    const m = file.metrics || {};
    if (lvl === "beginner") {
      return `Defines ${pluralize(m.rules || 0, "style rule")}${(m.atRules || 0) > 0 ? ` and ${pluralize(m.atRules, "conditional block")}` : ""}.`;
    }
    if (lvl === "expert") {
      return `rules=${m.rules || 0}; atRules=${m.atRules || 0}; imports=${m.imports || 0}; matchedElements=${m.matchedElements || 0}`;
    }
    return `CSS rules: ${m.rules || 0} selector rules, ${m.atRules || 0} at-rule(s), ${m.matchedElements || 0} proven HTML element matches.`;
  }

  const classes = components.filter((c) => c.kind === "class").map((c) => c.name);
  const functions = components.filter((c) => c.kind === "function").map((c) => c.name);
  const dataItems = components.filter((c) => c.kind === "data").map((c) => c.name);
  const compById = new Map(components.map((c) => [c.id, c]));

  if (lvl === "beginner") {
    const parts = [];
    if (classes.length > 0) {
      const clsNames = joinNaturalList(classes.slice(0, 3).map(formatReadableName));
      parts.push(`defines ${pluralize(classes.length, "reusable group")} (${clsNames}${classes.length > 3 ? ", and more" : ""})`);
    }
    if (functions.length > 0) {
      const fnNames = joinNaturalList(functions.slice(0, 3).map(formatReadableName));
      parts.push(`provides ${pluralize(functions.length, "helper")} (${fnNames}${functions.length > 3 ? ", and more" : ""})`);
    }
    if (dataItems.length > 0) {
      const dataNames = joinNaturalList(dataItems.slice(0, 3).map(formatReadableName));
      parts.push(`sets shared values (${dataNames}${dataItems.length > 3 ? ", and more" : ""})`);
    }
    if (parts.length === 0) {
      const exportsList = (internal.outputs || []).map((o) => o.name);
      if (exportsList.length > 0) {
        return `Passes along ${joinNaturalList(exportsList.slice(0, 4).map(formatReadableName))} from related files.`;
      }
      if (file.parseError) {
        return "Could not read inside this file because of a syntax issue.";
      }
      return (file.lineCount || 0) === 0
        ? "Currently empty."
        : `Has ${pluralize(file.lineCount || 0, "line")} with no separate named helpers or groups.`;
    }
    const text = joinNaturalList(parts);
    return text.charAt(0).toUpperCase() + text.slice(1) + ".";
  }

  const parts = [];
  if (classes.length > 0) {
    const preview = classes.slice(0, 4).join(", ") + (classes.length > 4 ? ` (+${classes.length - 4} more)` : "");
    parts.push(`Classes: ${preview}`);
  }
  if (functions.length > 0) {
    const preview =
      functions.slice(0, 4).join("(), ") + "()" + (functions.length > 4 ? ` (+${functions.length - 4} more)` : "");
    parts.push(`Functions: ${preview}`);
  }
  if (dataItems.length > 0) {
    const preview = dataItems.slice(0, 3).join(", ") + (dataItems.length > 3 ? ` (+${dataItems.length - 3} more)` : "");
    parts.push(`Module values: ${preview}`);
  }

  const internalLinks = [];
  for (const e of edges) {
    if (e.status !== "resolved") continue;
    const src = compById.get(e.source);
    const dst = compById.get(e.target);
    if (!src || !dst) continue;
    if (e.kind === "call") {
      internalLinks.push(`${src.name} -> ${dst.name}`);
    } else if (e.kind === "inherits") {
      internalLinks.push(`${src.name} inherits ${dst.name}`);
    }
    if (internalLinks.length >= 2) break;
  }

  if (internalLinks.length > 0) {
    parts.push(`Internal links: ${internalLinks.join("; ")}`);
  }

  if (parts.length === 0) {
    const exportsList = (internal.outputs || []).map((o) => o.name);
    if (exportsList.length > 0) {
      return `Re-exports or exposes: ${exportsList.slice(0, 5).join(", ")}.`;
    }
    return `Module with ${file.lineCount || 0} lines of code.`;
  }
  return parts.join(" · ");
}

function describeOutgoing(outEdges, level, fileLang = null) {
  const lvl = normalizeLevel(level);
  const isWeb = fileLang === "html" || fileLang === "css";
  if (!outEdges || outEdges.length === 0) {
    if (isWeb) {
      return lvl === "beginner"
        ? "Works on its own without linking to other files in this project."
        : "Does not link to or @import other scanned files.";
    }
    return lvl === "beginner"
      ? "Works on its own without calling other files in this project."
      : "Does not import or call other scanned project files.";
  }
  const byTarget = new Map();
  const integrationTags = new Map();
  for (const e of outEdges) {
    if (!byTarget.has(e.target)) {
      byTarget.set(e.target, new Set());
    }
    const syms = byTarget.get(e.target);
    for (const s of e.symbols || []) syms.add(s);
    if (e.kind === "http_endpoint") integrationTags.set(e.target, "HTTP endpoint");
    else if (e.kind === "sse_stream") integrationTags.set(e.target, "SSE stream");
    else if (e.kind === "subprocess") integrationTags.set(e.target, e.launchState === "configured" ? "configured subprocess target" : "subprocess");
    else if (e.kind === "native_lib") integrationTags.set(e.target, "native shared lib");
  }
  const pieces = [];
  for (const [target, syms] of byTarget.entries()) {
    const list = Array.from(syms).slice(0, 3);
    const iTag = integrationTags.get(target);
    if (lvl === "beginner") {
      const targetName = formatModuleShortName(target);
      const roleNote = iTag ? ` via ${iTag}` : list.length > 0 ? ` (for ${joinNaturalList(list.map(formatTargetWords))})` : "";
      pieces.push(`${targetName}${roleNote}`);
    } else {
      const tagStr = iTag ? `${iTag}: ` : "";
      pieces.push(list.length > 0 ? `${target} (${tagStr}${list.join(", ")})` : `${target}${iTag ? ` (${iTag})` : ""}`);
    }
    if (pieces.length >= 5) break;
  }
  const suffix = byTarget.size > 5 ? (lvl === "beginner" ? ", and more" : ` (+${byTarget.size - 5} more)`) : "";
  return lvl === "beginner"
    ? `Connects with ${joinNaturalList(pieces)}${suffix}.`
    : `Connects to: ${pieces.join("; ")}${suffix}.`;
}

function describeIncoming(inEdges, level, fileLang = null) {
  const lvl = normalizeLevel(level);
  const isWeb = fileLang === "html" || fileLang === "css";
  const callers = Array.from(new Set((inEdges || []).map((e) => e.source)));
  if (callers.length === 0) {
    if (isWeb) {
      return lvl === "beginner"
        ? "No other scanned file in this project links to this file yet."
        : "No other scanned files link to or @import this file.";
    }
    return lvl === "beginner"
      ? "No other scanned file in this project uses this file yet."
      : "No other scanned project files import this file.";
  }
  if (lvl === "beginner") {
    const labels = Array.from(new Set(callers.map(formatModuleShortName)));
    const preview = joinNaturalList(labels.slice(0, 4)) + (labels.length > 4 ? ", and more" : "");
    return `Used by ${pluralize(callers.length, isWeb ? "other file" : "other module")}: ${preview}.`;
  }
  const preview = callers.slice(0, 4).join(", ") + (callers.length > 4 ? ` (+${callers.length - 4} more)` : "");
  return `Used by ${callers.length} file${callers.length === 1 ? "" : "s"}: ${preview}.`;
}

function formatFlowChainText(flow, level) {
  const lvl = normalizeLevel(level);
  const hops = flow.spine || [];
  if (lvl === "beginner") {
    return hops
      .map((h, idx) => `${idx + 1}. "${formatReadableName(h.symbol)}" in ${h.file}`)
      .join(" → ");
  }
  if (lvl === "expert") {
    return hops
      .map((h) => `${h.file}:${h.line} [${h.scope}::${h.symbol}${h.certainty && h.certainty !== "direct" ? ` · ${h.certainty}` : ""}]`)
      .join(" → ");
  }
  return hops.map((h) => `${h.symbol} (${h.file}:${h.line})`).join(" → ");
}

function buildFileStep(file, viaEdge, inEdges, outEdges, roleHint, level) {
  const lvl = normalizeLevel(level);
  const evidence = getEntryEvidence(file);
  const dynCount = file.metrics?.dynamicRefs || 0;
  const unresCount = (file.metrics?.unresolvedRefs || 0) + (file.metrics?.unresolvedImports || 0);

  let badge = "MODULE";
  let rolePhrase = "Defines reusable module logic.";

  if (file.language === "html") {
    const isHtm = /\.htm$/i.test(file.path || file.name || "");
    badge = evidence.kind === "html_document" ? (isHtm ? "HTM PAGE" : "HTML PAGE") : isHtm ? "HTM FRAGMENT" : "HTML FRAGMENT";
    rolePhrase = describeEntryPhrase(file, evidence, lvl);
  } else if (file.language === "css") {
    badge = inEdges.length >= 2 && outEdges.length === 0 ? "SHARED CSS" : "STYLESHEET";
    rolePhrase = describeEntryPhrase(file, evidence, lvl);
  } else if (evidence.kind === "main_guard" || evidence.kind === "main_module" || evidence.kind === "cpp_main") {
    badge = evidence.kind === "cpp_main" ? "ENTRY POINT" : "POSSIBLE START";
    rolePhrase = describeEntryPhrase(file, evidence, lvl);
  } else if (roleHint === "top_effects") {
    badge = "TOP-LEVEL CODE";
    rolePhrase = describeEntryPhrase(file, evidence, lvl);
  } else if (isInitBarrel(file)) {
    badge = "PACKAGE BRIDGE";
    rolePhrase =
      lvl === "beginner"
        ? "A folder connector file that gathers pieces from nearby files so other parts can find them in one place."
        : "Package initializer that re-exports symbols for cleaner imports.";
  } else if (inEdges.length >= 2 && outEdges.length === 0) {
    badge = "SHARED CORE";
    rolePhrase =
      lvl === "beginner"
        ? "Shared building blocks used by several other files in the project."
        : "Shared definitions/models imported by multiple modules.";
  } else if (outEdges.length === 0 && inEdges.length > 0) {
    badge = "LEAF MODULE";
    rolePhrase =
      lvl === "beginner"
        ? "A finishing step called by earlier files; it does not call further project files."
        : "End-of-chain helper or formatter called by upstream modules.";
  } else if (viaEdge) {
    badge = "FLOW STEP";
    if (lvl === "beginner") {
      const syms = (viaEdge.symbols || []).slice(0, 2).map(formatTargetWords);
      rolePhrase = syms.length > 0
        ? `Called by ${formatModuleLabel(viaEdge.source)} for ${joinNaturalList(syms)}.`
        : `Used by ${formatModuleLabel(viaEdge.source)} during its work.`;
    } else {
      rolePhrase = `Referenced from ${viaEdge.source} (${viaEdge.label}).`;
    }
  } else if (evidence.kind === "library") {
    badge = "LIBRARY";
    rolePhrase = describeEntryPhrase(file, evidence, lvl);
  }

  let summary;
  if (lvl === "beginner") {
    if (file.parseError) {
      summary = "CircuitLens paused reading this file because of a syntax issue.";
    } else if (isInitBarrel(file)) {
      summary = rolePhrase;
    } else if (viaEdge) {
      summary = rolePhrase;
    } else {
      const fns = (file.callables || []).filter((c) => c.kind === "function");
      const firstAction = fns.length > 0 ? ` Key helpers include ${joinNaturalList(fns.slice(0, 2).map((f) => formatReadableName(f.name)))}.` : "";
      summary = `${rolePhrase}${firstAction}`;
    }
  } else {
    summary =
      file.docstring && file.docstring.trim()
        ? `${file.docstring.trim()} ${evidence.kind === "main_guard" ? `(Has __main__ guard at L${evidence.line}.)` : ""}`.trim()
        : rolePhrase;
  }

  const details = [
    {
      label: lvl === "beginner" ? "What It Does" : "Entry / Role",
      text: describeEntryPhrase(file, evidence, lvl),
      evidence: lvl === "beginner" ? `${file.path}:${evidence.line || 1}` : undefined,
      filePath: file.path,
      line: evidence.line || 1,
    },
    {
      label: "Inside This File",
      text: describeInternals(file, lvl),
      evidence: lvl === "beginner" ? `${file.path} (${file.lineCount || 0} lines)` : undefined,
      filePath: file.path,
      line: 1,
    },
    { label: "Who Uses It", text: describeIncoming(inEdges, lvl, file.language) },
    { label: "What It Connects To", text: describeOutgoing(outEdges, lvl, file.language) },
  ];

  if (lvl === "expert") {
    const metricsText = file.language === "html"
      ? `file=${file.path}, lang=${/\.htm$/i.test(file.path || "") ? "HTM" : "HTML"}, lines=${file.lineCount || 0}, elements=${file.metrics?.elements || 0}, styleBlocks=${file.metrics?.styleBlocks || 0}, stylesheets=${file.metrics?.stylesheets || 0}, matches=${file.metrics?.matchedSelectors || 0}, unresolved=${unresCount}, dynamic=${dynCount}`
      : file.language === "css"
      ? `file=${file.path}, lang=CSS, lines=${file.lineCount || 0}, rules=${file.metrics?.rules || 0}, atRules=${file.metrics?.atRules || 0}, imports=${file.metrics?.imports || 0}, matchedElements=${file.metrics?.matchedElements || 0}, unresolved=${unresCount}, dynamic=${dynCount}`
      : `module=${file.module || file.path}, lines=${file.lineCount || 0}, classes=${file.metrics?.classes || 0}, functions=${file.metrics?.functions || 0}, imports=${file.metrics?.imports || 0}, unresolved=${unresCount}, dynamic=${dynCount}`;
    details.push({
      label: "Metrics & Boundaries",
      text: metricsText,
      filePath: file.path,
      line: 1,
    });
  }

  if (file.parseError) {
    details.push({
      label: "Syntax Error",
      text: `Line ${file.parseError.line}: ${file.parseError.message}`,
      filePath: file.path,
      line: file.parseError.line || 1,
    });
  } else if (dynCount > 0 || unresCount > 0) {
    const begLimit = lvl === "beginner" ? formatBeginnerLimitsText(0, dynCount, unresCount) : null;
    details.push({
      label: lvl === "beginner" ? "What Could Not Be Followed" : "Static Boundary",
      text:
        lvl === "beginner"
          ? begLimit
          : `${dynCount} dynamic and ${unresCount} unresolved reference(s) depend on runtime state and are flagged separately.`,
    });
  }

  return {
    layer: "workspace",
    mode: "file",
    stepKey: `ws:file:${file.id}`,
    level: lvl,
    badge,
    fileId: file.id,
    filePath: file.path,
    line: evidence.line || 1,
    focusIds: [file.id],
    viaEdgeId: viaEdge ? viaEdge.id : null,
    viaSource: viaEdge ? viaEdge.source : null,
    title: file.path,
    summary,
    details,
  };
}

/**
 * Select meaningful Beginner sequences anchored at likely starting points and their called functions,
 * falling back to anchored, collapsed data-flow journeys when no multi-step anchor callable exists.
 */
function selectBeginnerWorkspaceFlows(graph, dfIndex, fileMap, ordered, possibleStarts, topEffectFiles, entryEvidenceMap) {
  const anchorFiles = [];
  const seenFiles = new Set();
  const addAnchorFile = (f) => {
    if (f && !seenFiles.has(f.id) && !isInitBarrel(f)) {
      seenFiles.add(f.id);
      anchorFiles.push(f);
    }
  };
  for (const f of possibleStarts.slice(0, 2)) addAnchorFile(f);
  for (const f of topEffectFiles.slice(0, 2)) addAnchorFile(f);
  for (const item of ordered.slice(0, 6)) addAnchorFile(fileMap.get(item.fileId));

  const callableLookup = new Map();
  for (const f of anchorFiles) {
    for (const c of f.callables || []) callableLookup.set(c.id, { file: f, callable: c });
  }
  const findCallableGlobally = (cid, tf) => {
    if (callableLookup.has(cid)) return callableLookup.get(cid);
    const f = tf ? fileMap.get(tf) : null;
    if (f) {
      for (const c of f.callables || []) {
        callableLookup.set(c.id, { file: f, callable: c });
      }
      if (callableLookup.has(cid)) return callableLookup.get(cid);
    }
    return null;
  };

  const candidates = [];
  const seenCid = new Set();
  const scoreCallableCandidate = (file, c, basePriority) => {
    if (!c || seenCid.has(c.id) || c.name === "__init__") return;
    const seq = buildBeginnerCallableSequence(c);
    if (!seq) return;
    seenCid.add(c.id);
    const callSites = [];
    for (const st of c.steps || []) {
      if (st.call) callSites.push(st.call);
    }
    const crossFiles = new Set(
      callSites.filter((cs) => cs.status === "resolved" && cs.targetFile && cs.targetFile !== file.id).map((cs) => cs.targetFile)
    );
    const resolvedCount = callSites.filter((cs) => cs.status === "resolved").length;
    const score = basePriority + crossFiles.size * 20 + resolvedCount * 6 + seq.stepCount * 4;
    candidates.push({ file, callable: c, seq, crossFiles, score });
  };

  for (let i = 0; i < anchorFiles.length; i += 1) {
    const f = anchorFiles[i];
    const ev = entryEvidenceMap.get(f.id);
    const isStart = ev && (ev.kind === "main_guard" || ev.kind === "main_module");
    const base = isStart ? 100 : ev && ev.kind === "top_level_effects" ? 75 : Math.max(20, 60 - i * 10);

    if (isStart && ev.calls.length > 0) {
      for (const fnName of ev.calls.slice(0, 3)) {
        const entryFn = (f.callables || []).find((c) => c.name === fnName);
        if (!entryFn) continue;
        scoreCallableCandidate(f, entryFn, base + 20);
        // Follow 1 hop from startup wrapper (e.g. main() -> run_pipeline())
        for (const st of entryFn.steps || []) {
          if (st.call && st.call.status === "resolved" && st.call.targetCallableId) {
            const target = findCallableGlobally(st.call.targetCallableId, st.call.targetFile);
            if (target) scoreCallableCandidate(target.file, target.callable, base + 15);
          }
        }
      }
    }

    for (const c of (f.callables || []).slice(0, 10)) {
      scoreCallableCandidate(f, c, base);
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path));

  const pickTraceAnchor = (file, callable) => {
    const qualKey = `${file.id}|${callable.qualname}`;
    const vals = dfIndex ? (dfIndex.valuesByQualScope.get(qualKey) || []).filter((v) => v.kind !== "return") : [];
    const preferred = vals.find((v) => v.kind === "parameter") || vals[0] || null;
    return preferred;
  };

  if (candidates.length > 0) {
    const primary = candidates[0];
    const traceAnchor = pickTraceAnchor(primary.file, primary.callable);
    const focusFiles = Array.from(new Set([primary.file.id, ...primary.crossFiles]));

    const paramNames = (primary.callable.params || [])
      .filter((p) => p.name !== "self" && p.name !== "cls")
      .map((p) => formatReadableName(p.name));
    const callNames = [];
    for (const st of primary.callable.steps || []) {
      if (st.call && !isVagueIdentifier(st.call.target)) {
        callNames.push(formatTargetWords(st.call.target));
      }
    }
    const uniqueCalls = Array.from(new Set(callNames)).slice(0, 3);
    const overviewStart = paramNames.length > 0
      ? `starts with ${joinNaturalList(paramNames.slice(0, 3))}`
      : `starts in ${formatReadableName(primary.callable.name)}`;
    const overviewMid = uniqueCalls.length > 0
      ? ` and moves through ${joinNaturalList(uniqueCalls)}`
      : "";
    const leadName = formatReadableName(primary.callable.name);
    const capLead = leadName.charAt(0).toUpperCase() + leadName.slice(1);
    const overviewText = `${capLead} ${overviewStart}${overviewMid}.`;

    const journeys = [
      {
        label: `Journey 1 (${formatReadableName(primary.callable.qualname)})`,
        overviewText,
        text: primary.seq.text,
        evidence: `${primary.callable.qualname} in ${primary.file.path}:${primary.callable.line}`,
        filePath: primary.file.path,
        line: primary.callable.line,
        traceNodeId: traceAnchor ? traceAnchor.id : undefined,
        traceLabel: traceAnchor ? traceAnchor.symbol : undefined,
        focusIds: focusFiles,
      },
    ];

    // Optional second journey from a distinct called helper or second entry point (never noisy __init__ chains)
    let secondary = candidates.find((c) => c.callable.id !== primary.callable.id && c.file.id !== primary.file.id);
    if (!secondary) {
      for (const st of primary.callable.steps || []) {
        if (st.call && st.call.status === "resolved" && st.call.targetCallableId) {
          const hit = findCallableGlobally(st.call.targetCallableId, st.call.targetFile);
          if (hit && hit.callable.id !== primary.callable.id && (hit.callable.steps || []).length >= 2) {
            const pres = presentCallable(hit.callable, hit.file, graph, { level: "beginner" });
            if (pres && pres.numberedSteps.length >= 2) {
              secondary = {
                file: hit.file,
                callable: hit.callable,
                seq: {
                  text: pres.numberedSteps.slice(0, 3).map((s) => `${s.number}. ${s.text}`).join(" "),
                },
                crossFiles: new Set(),
              };
              break;
            }
          }
        }
      }
    }
    if (secondary) {
      const secTrace = pickTraceAnchor(secondary.file, secondary.callable);
      journeys.push({
        label: `Journey 2 (${formatReadableName(secondary.callable.qualname)})`,
        overviewText: secondary.seq.text,
        text: secondary.seq.text,
        evidence: `${secondary.callable.qualname} in ${secondary.file.path}:${secondary.callable.line}`,
        filePath: secondary.file.path,
        line: secondary.callable.line,
        traceNodeId: secTrace ? secTrace.id : undefined,
        traceLabel: secTrace ? secTrace.symbol : undefined,
        focusIds: [secondary.file.id, ...secondary.crossFiles],
      });
    }

    return {
      overviewFlow: journeys[0],
      journeys,
      focusIds: Array.from(new Set(journeys.flatMap((j) => j.focusIds))),
    };
  }

  // Fallback 1: Anchored, collapsed data-flow journeys (prefer anchor files, skip <return>/"result" noise)
  if (dfIndex && dfIndex.nodes.length > 0 && dfIndex.edges.length > 0) {
    const anchorOrderMap = new Map(anchorFiles.map((f, idx) => [f.id, idx]));
    const startCandidates = dfIndex.searchableValues
      .filter((n) => {
        if (n.kind !== "parameter" && n.kind !== "constant" && n.kind !== "variable") return false;
        if (n.scope && n.scope.endsWith(".__init__")) return false;
        return (dfIndex.outEdges.get(n.id) || []).length > 0;
      })
      .sort((a, b) => {
        const ra = anchorOrderMap.has(a.file) ? anchorOrderMap.get(a.file) : 999;
        const rb = anchorOrderMap.has(b.file) ? anchorOrderMap.get(b.file) : 999;
        if (ra !== rb) return ra - rb;
        const ia = (dfIndex.inEdges.get(a.id) || []).length === 0 ? 0 : 1;
        const ib = (dfIndex.inEdges.get(b.id) || []).length === 0 ? 0 : 1;
        return ia - ib || (a.line || 0) - (b.line || 0);
      })
      .slice(0, 16);

    const journeys = [];
    const usedScopes = new Set();
    for (const start of startCandidates) {
      if (journeys.length >= 2) break;
      const sk = `${start.file}|${start.scope}`;
      if (usedScopes.has(sk)) continue;
      const tr = traceValue(dfIndex, start.id, { direction: "forward", maxDepth: 12, maxNodes: 30, level: "beginner" });
      if (tr.forward.length < 2) continue;

      const ops = [];
      const seenScopes = new Set([`${start.file}|${start.scope}`]);
      const startName = formatReadableName(start.symbol);
      const startPlace = start.scope && start.scope !== "<module>"
        ? formatReadableName(start.scope)
        : formatModuleShortName(start.file);
      ops.push(`Starts with ${startName} in ${startPlace}.`);

      const focusSet = new Set([start.file]);
      for (const step of tr.forward) {
        const n = step.node;
        if (n.kind === "return" || n.kind === "call_result" || n.kind === "branch_merge") continue;
        if (n.symbol === "self" || n.symbol === "cls" || n.symbol.startsWith("self.")) continue;
        focusSet.add(n.file);
        const hopScope = `${n.file}|${n.scope}`;
        if (seenScopes.has(hopScope)) continue;
        seenScopes.add(hopScope);
        const symName = formatReadableName(n.symbol);
        const scopeName = n.scope && n.scope !== "<module>" ? formatReadableName(n.scope) : formatModuleShortName(n.file);
        if (n.kind === "unknown_boundary") {
          ops.push(`Stops at ${symName} because what it calls is chosen when the program runs.`);
          break;
        }
        ops.push(`Passes ${symName} into ${scopeName}.`);
        if (ops.length >= 4) break;
      }

      if (ops.length >= 2) {
        usedScopes.add(sk);
        const numbered = ops.map((s, idx) => `${idx + 1}. ${s}`).join(" ");
        journeys.push({
          label: `Journey ${journeys.length + 1} (${startName})`,
          overviewText: ops.slice(0, 3).join(" "),
          text: numbered,
          evidence: `Starts at ${start.file}:${start.line} (${start.symbol})`,
          filePath: start.file,
          line: start.line,
          traceNodeId: start.id,
          traceLabel: start.symbol,
          focusIds: Array.from(focusSet),
        });
      }
    }

    if (journeys.length > 0) {
      return {
        overviewFlow: journeys[0],
        journeys,
        focusIds: Array.from(new Set(journeys.flatMap((j) => j.focusIds))),
      };
    }
  }

  return null;
}

/**
 * Build a Workspace-layer walkthrough.
 *
 * @param {object} graph
 * @param {object} [options]
 * @param {"quick"|"full"} [options.mode="quick"]
 * @param {"beginner"|"developer"|"expert"} [options.level="developer"]
 * @param {object} [options.dfIndex] - Optional prebuilt DataFlowIndex to avoid re-indexing
 * @returns {Array<object>}
 */
function buildWalkthrough(graph, options = {}) {
  const mode = options.mode === "full" ? "full" : "quick";
  const level = normalizeLevel(options.level || "developer");
  const files = (graph && graph.files) || [];
  const edges = (graph && graph.workspaceEdges) || [];
  if (files.length === 0) {
    const disabled = Array.isArray(graph?.disabledLanguages) ? graph.disabledLanguages : [];
    if (disabled.length > 0) {
      return [{
        layer: "workspace",
        mode: "overview",
        stepKey: "ws:disabled",
        tourMode: mode,
        level,
        badge: "PROVIDERS UNAVAILABLE",
        fileId: null,
        filePath: null,
        focusIds: [],
        title: "Language providers not ready",
        summary: `CircuitLens disabled ${disabled.length} language(s) because no working VS Code provider was active (${disabled.map((d) => d.label || d.language).join(", ")}).`,
        details: disabled.map((d) => ({
          label: d.label || d.language,
          text: d.message || "Language provider missing or indexing.",
        })),
      }];
    }
    return [];
  }

  const fileMap = new Map(files.map((f) => [f.id, f]));
  const inEdgesByFile = new Map(files.map((f) => [f.id, []]));
  const outEdgesByFile = new Map(files.map((f) => [f.id, []]));

  for (const e of edges) {
    if (!fileMap.has(e.source) || !fileMap.has(e.target)) continue;
    outEdgesByFile.get(e.source).push(e);
    inEdgesByFile.get(e.target).push(e);
  }

  const entryEvidenceMap = new Map(files.map((f) => [f.id, getEntryEvidence(f)]));
  const possibleStarts = files
    .filter((f) => {
      const k = entryEvidenceMap.get(f.id).kind;
      return k === "main_guard" || k === "main_module" || k === "cpp_main";
    })
    .sort((a, b) => {
      const ka = entryEvidenceMap.get(a.id).kind === "main_guard" || entryEvidenceMap.get(a.id).kind === "cpp_main" ? 0 : 1;
      const kb = entryEvidenceMap.get(b.id).kind === "main_guard" || entryEvidenceMap.get(b.id).kind === "cpp_main" ? 0 : 1;
      if (ka !== kb) return ka - kb;
      return (outEdgesByFile.get(b.id)?.length || 0) - (outEdgesByFile.get(a.id)?.length || 0);
    });

  const topEffectFiles = files.filter((f) => entryEvidenceMap.get(f.id).kind === "top_level_effects");

  const scoreForTraversal = (f) => {
    const ev = entryEvidenceMap.get(f.id);
    const outCount = (outEdgesByFile.get(f.id) || []).length;
    const inCount = (inEdgesByFile.get(f.id) || []).length;
    if (ev.kind === "main_guard" || ev.kind === "cpp_main") return 100 + outCount;
    if (ev.kind === "main_module") return 90 + outCount;
    if (ev.kind === "top_level_effects") return 40 + outCount;
    if (isInitBarrel(f)) return -20;
    return outCount - inCount;
  };

  let seeds =
    possibleStarts.length > 0
      ? possibleStarts
      : topEffectFiles.length > 0
      ? topEffectFiles
      : files
          .filter((f) => (inEdgesByFile.get(f.id) || []).length === 0 && (outEdgesByFile.get(f.id) || []).length > 0 && !isInitBarrel(f))
          .sort((a, b) => scoreForTraversal(b) - scoreForTraversal(a));

  if (seeds.length === 0) {
    seeds = [...files].sort((a, b) => scoreForTraversal(b) - scoreForTraversal(a)).slice(0, 1);
  }

  const kindRank = { call: 0, data: 1, import: 2, type_import: 3 };
  const visited = new Set();
  const ordered = [];
  const queue = [];

  for (const r of seeds) {
    if (!visited.has(r.id)) {
      visited.add(r.id);
      queue.push({ fileId: r.id, viaEdge: null });
    }
  }

  while (queue.length > 0) {
    const curr = queue.shift();
    ordered.push(curr);
    const outs = [...(outEdgesByFile.get(curr.fileId) || [])].sort(
      (a, b) => (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9)
    );
    for (const e of outs) {
      if (!visited.has(e.target)) {
        visited.add(e.target);
        queue.push({ fileId: e.target, viaEdge: e });
      }
    }
  }

  const remaining = files
    .filter((f) => !visited.has(f.id))
    .sort((a, b) => {
      if (isInitBarrel(a) !== isInitBarrel(b)) return isInitBarrel(a) ? 1 : -1;
      return a.path.localeCompare(b.path);
    });
  for (const f of remaining) {
    visited.add(f.id);
    ordered.push({ fileId: f.id, viaEdge: null });
  }

  const dfIndex = options.dfIndex || buildDataFlowIndex(graph.dataFlow);
  const repFlows = level === "beginner" ? [] : findRepresentativeFlows(dfIndex, 3);
  const begFlows = level === "beginner"
    ? selectBeginnerWorkspaceFlows(graph, dfIndex, fileMap, ordered, possibleStarts, topEffectFiles, entryEvidenceMap)
    : null;

  const folders = Array.from(
    new Set(files.map((f) => (f.path.includes("/") ? f.path.split("/")[0] : "(root)")))
  );
  const sharedCoreFiles = files.filter(
    (f) => (inEdgesByFile.get(f.id) || []).length >= 2 && (outEdgesByFile.get(f.id) || []).length === 0
  );

  const langs = Array.isArray(graph.languages) && graph.languages.length > 0 ? graph.languages : ["python"];
  const hasPy = langs.includes("python");
  const hasCpp = langs.includes("cpp");
  const hasJs = langs.includes("javascript");
  const hasTs = langs.includes("typescript");
  const hasJava = langs.includes("java");
  const hasHtml = langs.includes("html");
  const hasCss = langs.includes("css");
  const hasCode = hasPy || hasCpp || hasJs || hasTs || hasJava;
  const hasWeb = hasHtml || hasCss;
  const langNames = langs.map((l) => (l === "python" ? "Python" : l === "cpp" ? "C++" : l === "javascript" ? "JavaScript" : l === "typescript" ? "TypeScript" : l === "java" ? "Java" : l.toUpperCase()));
  const fileKindLabel = langNames.length > 1 ? `${langNames.join(" & ")} file` : `${langNames[0]} file`;
  const rootFolderName = (graph.workspaceRoot || "Workspace").split(/[\\/]/).filter(Boolean).pop() || "Workspace";
  const totalDiscovered = graph.totalDiscoveredFiles || graph.summary?.totalDiscoveredFiles || files.length;
  const parseErrs = graph.summary?.parseErrors || 0;
  const totalDyn = graph.summary?.dynamicRefCount || 0;
  const brokenCallCount = (graph.diagnostics || []).filter(
    (d) => d.kind === "unbound_call" || (d.kind === "missing_local_symbol" && d.origin && d.origin.type !== "import")
  ).length;
  const totalUnres = (graph.summary?.unresolvedRefCount || 0) + brokenCallCount;
  const dfTruncated = Boolean(graph.dataFlow && graph.dataFlow.truncated);

  const steps = [];

  // 1. Big Picture Overview
  const overviewDetails = [];
  if (possibleStarts.length > 0) {
    const primary = possibleStarts[0];
    const ev = entryEvidenceMap.get(primary.id);
    const begStartCalls = ev.calls.slice(0, 2).map(formatReadableName);
    const begCallHint = begStartCalls.length > 0 ? `, starting with ${joinNaturalList(begStartCalls)}` : "";
    overviewDetails.push({
      label: "Possible Start",
      text:
        level === "beginner"
          ? `${formatModuleLabel(primary.path).replace(/^t/, "T")} looks like where this project starts when run directly${begCallHint}.`
          : level === "expert"
          ? `${primary.path}:${ev.line || 1} (${ev.kind}; calls=[${ev.calls.join(", ")}]) — static/provider evidence only.`
          : `${primary.path} (${ev.kind === "main_guard" ? `if __name__ == "__main__" at L${ev.line}` : ev.kind === "cpp_main" || ev.kind === "java_main" ? `main() at L${ev.line}` : "__main__.py"}) — verified entry evidence.`,
      evidence: level === "beginner" ? `${primary.path}:${ev.line || 1}` : undefined,
      filePath: primary.path,
      line: ev.line || 1,
    });
  } else if (topEffectFiles.length > 0) {
    const primary = topEffectFiles[0];
    const ev = entryEvidenceMap.get(primary.id);
    overviewDetails.push({
      label: "Top-Level Statements",
      text:
        level === "beginner"
          ? `There is no single startup block, though ${formatModuleLabel(primary.path)} runs top-level steps when run or imported.`
          : `No entry guard found; ${primary.path} (L${ev.line}) runs top-level statements if invoked or imported.`,
      evidence: level === "beginner" ? `${primary.path}:${ev.line || 1}` : undefined,
      filePath: primary.path,
      line: ev.line || 1,
    });
  } else if (hasWeb && !hasCode) {
    const htmlPages = files.filter((f) => f.language === "html");
    const firstPage = htmlPages[0];
    overviewDetails.push({
      label: hasHtml ? "Document Structure" : "Stylesheet Structure",
      text:
        level === "beginner"
          ? hasHtml
            ? "HTML pages and CSS stylesheets describe page layout and styling rather than having a single program start function."
            : "CSS stylesheets define styling rules for HTML pages rather than running standalone."
          : hasHtml
          ? "Static HTML documents and CSS stylesheets (document/style links mapped without executing scripts)."
          : "Standalone CSS stylesheets (no HTML pages in workspace — no global HTML class matches guessed).",
      ...(firstPage ? { filePath: firstPage.path, line: 1 } : {}),
    });
  } else {
    overviewDetails.push({
      label: "Library / Unknown Start",
      text:
        level === "beginner"
          ? "These files look like a toolkit of building blocks rather than a single standalone program, so there is no single start file."
          : hasCpp && !hasPy && !hasJs && !hasTs && !hasJava
          ? "No global main() found in scanned C++ files. These look like library/header files."
          : hasJava && !hasPy && !hasCpp && !hasJs && !hasTs
          ? "No main() entry method found in scanned Java files. These look like library classes/interfaces."
          : hasTs && !hasPy && !hasCpp && !hasJs && !hasJava
          ? "No top-level execution block or require.main guard found in scanned TypeScript files. These look like library/declaration modules."
          : hasJs && !hasPy && !hasCpp && !hasTs
          ? "No top-level execution block or require.main guard found in scanned JavaScript files. These look like library modules."
          : "No __main__ entry point, top-level script block, or C++ main() found. Execution start is unknown from static analysis.",
    });
  }

  if (level === "beginner" && begFlows && begFlows.overviewFlow) {
    const bf = begFlows.overviewFlow;
    overviewDetails.push({
      label: "Main Value Flow",
      text: bf.overviewText,
      evidence: bf.evidence,
      filePath: bf.filePath,
      line: bf.line,
      traceNodeId: bf.traceNodeId,
      traceLabel: bf.traceLabel,
    });
  } else if (repFlows.length > 0) {
    const topFlow = repFlows[0];
    overviewDetails.push({
      label: "Main Value Flow",
      text: formatFlowChainText(topFlow, level),
      evidence: level === "beginner" ? `${topFlow.start.file}:${topFlow.start.line} (${topFlow.start.symbol})` : undefined,
      filePath: topFlow.start.file,
      line: topFlow.start.line,
      traceNodeId: topFlow.start.id,
      traceLabel: topFlow.start.symbol,
    });
  }

  if (sharedCoreFiles.length > 0) {
    const begSharedNames = joinNaturalList(sharedCoreFiles.slice(0, 3).map((f) => formatModuleLabel(f.path)));
    overviewDetails.push({
      label: "Shared Foundation",
      text:
        level === "beginner"
          ? `${begSharedNames.charAt(0).toUpperCase() + begSharedNames.slice(1)}${sharedCoreFiles.length > 3 ? ", and others" : ""} ${sharedCoreFiles.length === 1 ? "holds" : "hold"} shared rules and data structures used across the project.`
          : `${sharedCoreFiles.slice(0, 4).map((f) => f.path).join(", ")}${sharedCoreFiles.length > 4 ? ` (+${sharedCoreFiles.length - 4} more)` : ""} define shared models or helpers.`,
      filePath: sharedCoreFiles[0].path,
      line: 1,
    });
  }

  if (graph.truncated) {
    overviewDetails.push({
      label: "Scan Truncated",
      text: `Showing ${files.length} of ${totalDiscovered} ${fileKindLabel}s (limit: ${graph.maxFiles || files.length}). Adjust circuitlens.maxFiles in VS Code settings to scan more.`,
    });
  }
  for (const notice of graph.providerNotices || []) {
    if (notice && notice.message) {
      overviewDetails.push({
        label: notice.level === "warning" ? "Disabled / Provider Notice" : "Provider Status",
        text: notice.message,
      });
    }
  }

  if (dfTruncated) {
    overviewDetails.push({
      label: "Data-Flow Cap",
      text: graph.dataFlow.truncationReason || "Data-flow graph capped to keep memory bounded.",
    });
  }

  if (parseErrs > 0 || totalDyn > 0 || totalUnres > 0) {
    const begLimits = level === "beginner" ? formatBeginnerLimitsText(parseErrs, totalDyn, totalUnres) : null;
    overviewDetails.push({
      label: level === "beginner" ? "What Could Not Be Followed" : "Static Limits",
      text:
        level === "beginner"
          ? begLimits
          : `${parseErrs} parse error(s), ${totalDyn} dynamic ref(s), ${totalUnres} unresolved ref(s) — shown distinctly instead of guessed.`,
    });
  }

  const areaPreview = folders.slice(0, 5).join(", ") + (folders.length > 5 ? ` (+${folders.length - 5} more)` : "");
  let overviewSummary;
  if (level === "beginner") {
    const startHint =
      possibleStarts.length > 0
        ? `Work likely begins in ${formatModuleLabel(possibleStarts[0].path)} and flows across ${pluralize(edges.length, "connection")}.`
        : `These ${pluralize(files.length, "file")} act as connected building blocks with ${pluralize(edges.length, "link")} between them.`;
    overviewSummary = `${rootFolderName} contains ${pluralize(files.length, fileKindLabel)}${graph.truncated ? ` (out of ${totalDiscovered})` : ""}. ${startHint}`;
  } else if (level === "expert") {
    const dfStats = graph.dataFlow?.stats || {};
    overviewSummary = `${graph.analysisMode || "static-ast"} (executedTargetCode=false) · files=${files.length}/${totalDiscovered} · wsEdges=${edges.length} · dfNodes=${dfStats.nodeCount || 0} · dfEdges=${dfStats.edgeCount || 0} · areas=[${areaPreview}].`;
  } else {
    overviewSummary = `Scanned ${files.length}${graph.truncated ? ` of ${totalDiscovered}` : ""} ${fileKindLabel}${files.length === 1 ? "" : "s"} across ${folders.length} area${folders.length === 1 ? "" : "s"} (${areaPreview}) with ${edges.length} cross-file link${edges.length === 1 ? "" : "s"}.`;
  }

  steps.push({
    layer: "workspace",
    mode: "overview",
    stepKey: "ws:overview",
    tourMode: mode,
    level,
    badge: "PATH OVERVIEW",
    fileId: null,
    filePath: null,
    focusIds: possibleStarts.map((f) => f.id),
    title: level === "beginner" ? `How ${rootFolderName} works together` : `How ${rootFolderName} connects`,
    summary: overviewSummary,
    details: overviewDetails,
  });

  // 2. Value Flow Examples
  if (level === "beginner" && begFlows && begFlows.journeys.length > 0) {
    const flowDetails = begFlows.journeys.map((j) => ({
      label: j.label,
      text: j.text,
      evidence: j.evidence,
      filePath: j.filePath,
      line: j.line,
      traceNodeId: j.traceNodeId,
      traceLabel: j.traceLabel,
    }));
    flowDetails.push({
      label: "Interactive Trace",
      text: "Click any Trace button above (or pick any file or helper) to follow how a specific piece of information moves step by step.",
    });

    const firstJ = begFlows.journeys[0];
    steps.push({
      layer: "workspace",
      mode: "value_flow",
      stepKey: "ws:value_flow",
      tourMode: mode,
      level,
      badge: "HOW VALUES MOVE",
      fileId: firstJ.filePath,
      filePath: firstJ.filePath,
      line: firstJ.line,
      focusIds: begFlows.focusIds,
      traceNodeId: firstJ.traceNodeId,
      traceLabel: firstJ.traceLabel,
      title: "How information travels across files",
      summary: `Follows real data from a likely starting point across ${pluralize(begFlows.focusIds.length, "file")}.`,
      details: flowDetails,
    });
  } else if (repFlows.length > 0) {
    const flowFocusFiles = Array.from(new Set(repFlows.flatMap((fl) => fl.spine.map((h) => h.file))));
    const flowDetails = repFlows.map((fl, idx) => ({
      label: level === "beginner" ? `Journey ${idx + 1} (${formatReadableName(fl.start.symbol)})` : `Path ${idx + 1} (${fl.start.symbol})`,
      text: formatFlowChainText(fl, level),
      evidence: level === "beginner" ? `Starts at ${fl.start.file}:${fl.start.line} (${fl.start.symbol})` : undefined,
      filePath: fl.start.file,
      line: fl.start.line,
      traceNodeId: fl.start.id,
      traceLabel: fl.start.symbol,
    }));
    flowDetails.push({
      label: "Interactive Trace",
      text:
        level === "beginner"
          ? "Click any Trace button above (or pick any file or function) to follow how a specific piece of information moves step by step."
          : "Click any Trace button above (or select any file/function and choose a value) to step backward to its source and forward to consumers.",
    });

    steps.push({
      layer: "workspace",
      mode: "value_flow",
      stepKey: "ws:value_flow",
      tourMode: mode,
      level,
      badge: "HOW VALUES MOVE",
      fileId: repFlows[0].start.file,
      filePath: repFlows[0].start.file,
      line: repFlows[0].start.line,
      focusIds: flowFocusFiles,
      traceNodeId: repFlows[0].start.id,
      traceLabel: repFlows[0].start.symbol,
      title: level === "beginner" ? "How information travels across files" : "Where key values come from and go",
      summary:
        level === "beginner"
          ? `Follows real data from where it enters through each file that changes or uses it (across ${flowFocusFiles.length} file${flowFocusFiles.length === 1 ? "" : "s"}).`
          : `Derived directly from static AST data flow across ${flowFocusFiles.length} file${flowFocusFiles.length === 1 ? "" : "s"} (without executing code).`,
      details: flowDetails,
    });
  }

  // 3. Key files (quick) or bounded all files (full)
  let filesToInclude;
  let fullTourTruncated = false;

  if (mode === "quick") {
    const picked = [];
    const seenIds = new Set();
    const tryAdd = (file, viaEdge = null) => {
      if (!file || seenIds.has(file.id) || picked.length >= MAX_QUICK_KEY_FILES) return;
      seenIds.add(file.id);
      picked.push({ file, viaEdge });
    };

    for (const s of possibleStarts) tryAdd(s, null);
    for (const item of ordered) {
      if (picked.length >= MAX_QUICK_KEY_FILES) break;
      const f = fileMap.get(item.fileId);
      if (f && !isInitBarrel(f)) tryAdd(f, item.viaEdge);
    }
    for (const s of sharedCoreFiles) tryAdd(s, null);
    filesToInclude = picked;
  } else {
    const nonEmptyOrdered = ordered.slice(0, MAX_FULL_TOUR_FILES);
    fullTourTruncated = ordered.length > MAX_FULL_TOUR_FILES;
    filesToInclude = nonEmptyOrdered.map((item) => ({
      file: fileMap.get(item.fileId),
      viaEdge: item.viaEdge,
    }));
  }

  for (const { file, viaEdge } of filesToInclude) {
    if (!file) continue;
    const inEdges = inEdgesByFile.get(file.id) || [];
    const outEdges = outEdgesByFile.get(file.id) || [];
    const ev = entryEvidenceMap.get(file.id);
    const step = buildFileStep(file, viaEdge, inEdges, outEdges, ev.kind === "top_level_effects" ? "top_effects" : "", level);
    step.tourMode = mode;
    steps.push(step);
  }

  // 4. Recap / Next Steps
  const nonBarrelOrdered = ordered.filter((item) => !isInitBarrel(fileMap.get(item.fileId)));
  const chainPreview = nonBarrelOrdered
    .slice(0, 6)
    .map((item) => fileMap.get(item.fileId).name)
    .join(" → ");

  let begPathSummary = "";
  if (level === "beginner") {
    const begMods = nonBarrelOrdered.slice(0, 5).map((item) => formatModuleShortName(item.fileId));
    if (begMods.length === 1) {
      begPathSummary = `Main work lives in ${begMods[0]}.`;
    } else if (begMods.length > 1) {
      begPathSummary = `Flows from ${begMods[0]} through ${joinNaturalList(begMods.slice(1))}${nonBarrelOrdered.length > 5 ? ", and more" : ""}.`;
    }
  }

  const recapDetails = [
    {
      label: mode === "quick" ? "Key Path Summary" : "End-to-End Links",
      text:
        level === "beginner"
          ? begPathSummary
          : chainPreview + (ordered.length > 6 ? ` (+${ordered.length - 6} more files)` : ""),
    },
    {
      label: level === "beginner" ? "Where to Explore Next" : "Where to Edit / Inspect",
      text:
        !hasCode && hasWeb
          ? level === "beginner"
            ? "Click any page or stylesheet card to walk through it, or search (/) for any HTML element or CSS selector."
            : "Click any page or stylesheet chip to inspect links and selector matches, or double-click a file to view its internal blocks."
          : level === "beginner"
          ? "Click any file card to walk through that file, or search (/) for any helper name to get a plain-English step-by-step tour."
          : "Click any file chip to trace a value or start a targeted file/function tour, or double-click a file to inspect its internals.",
    },
  ];

  if (mode === "quick" && ordered.length > filesToInclude.length) {
    recapDetails.push({
      label: "More Detail Available",
      text: `Showing ${filesToInclude.length} key ${!hasCode && hasWeb ? "files" : "modules"} out of ${files.length}. Switch to Full Tour to walk through ${!hasCode && hasWeb ? "files" : "modules"} one by one.`,
    });
  } else if (fullTourTruncated) {
    recapDetails.push({
      label: "Tour Cap",
      text: `Full tour capped at ${MAX_FULL_TOUR_FILES} of ${files.length} files to keep navigation responsive. Use Search (/) to jump to any item directly.`,
    });
  }

  let recapSummary;
  if (level === "beginner") {
    const begLimits = formatBeginnerLimitsText(parseErrs, totalDyn, totalUnres);
    recapSummary = begLimits
      ? `Covers ${pluralize(files.length, `scanned ${fileKindLabel}`)}. ${begLimits}`
      : `Covers ${pluralize(files.length, `scanned ${fileKindLabel}`)} across ${pluralize(edges.length, "cross-file connection")}.`;
  } else {
    recapSummary =
      totalDyn > 0 || totalUnres > 0 || parseErrs > 0
        ? `Summary of ${files.length} scanned file(s). ${totalDyn} dynamic, ${totalUnres} unresolved, and ${parseErrs} parse-error item(s) remain separated from resolved links.`
        : `Summary of ${files.length} scanned file(s) across ${edges.length} cross-file wires.`;
  }

  steps.push({
    layer: "workspace",
    mode: "recap",
    stepKey: "ws:recap",
    tourMode: mode,
    level,
    badge: "FULL PICTURE",
    fileId: null,
    filePath: null,
    focusIds: [],
    title: level === "beginner" ? "Where to go next" : "Next steps & static scope",
    summary: recapSummary,
    details: recapDetails,
  });

  const totalSteps = steps.length;
  return steps.map((step, idx) => ({
    ...step,
    stepNumber: idx + 1,
    totalSteps,
  }));
}

/**
 * Build a File-layer walkthrough for ANY individual Python file (including empty, syntax-error, no-import, isolated library files).
 *
 * @param {object} file
 * @param {object} [dataFlowOrIndex]
 * @param {object} [options]
 * @param {"beginner"|"developer"|"expert"} [options.level="developer"]
 * @param {object} [options.graph]
 * @returns {Array<object>}
 */
function buildWebFileWalkthrough(file, level) {
  const internal = file.internal || { inputs: [], components: [], outputs: [], edges: [] };
  const inputs = internal.inputs || [];
  const components = internal.components || [];
  const outputs = internal.outputs || [];
  const edges = internal.edges || [];
  const evidence = getEntryEvidence(file);
  const isHtml = file.language === "html";
  const m = file.metrics || {};

  const steps = [];
  const overviewDetails = [
    {
      label: level === "beginner" ? "Role" : "Document Kind",
      text: describeEntryPhrase(file, evidence, level),
      filePath: file.path,
      line: 1,
    },
    {
      label: level === "beginner" ? "What It Connects In" : isHtml ? "1. Stylesheets & Refs" : "1. @import Rules",
      text: isHtml
        ? inputs.length === 0
          ? "No external stylesheet links or script refs."
          : `${pluralize(inputs.length, "stylesheet or resource reference")} at the top.`
        : inputs.length === 0
        ? "No @import stylesheets."
        : `${pluralize(inputs.length, "@import rule")} feeding into this stylesheet.`,
    },
    {
      label: level === "beginner" ? "What Is Inside" : isHtml ? "2. HTML Structure & Styles" : "2. CSS Rules & At-Rules",
      text: describeInternals(file, level),
    },
    {
      label: level === "beginner" ? "Where It Leads" : isHtml ? "3. Navigation Links" : "3. Styled HTML Pages",
      text: isHtml
        ? outputs.length === 0
          ? "No outgoing local page navigation links."
          : `${pluralize(outputs.length, "navigation target")}.`
        : outputs.length === 0
        ? "Not linked by any scanned HTML page — no global selector guesses made."
        : `Styles ${pluralize(outputs.length, "linked HTML page")}.`,
    },
  ];

  steps.push({
    layer: "file",
    mode: "overview",
    stepKey: `file:${file.id}:overview`,
    level,
    badge: isHtml ? "PAGE OVERVIEW" : "STYLESHEET OVERVIEW",
    fileId: file.id,
    filePath: file.path,
    nodeId: null,
    line: 1,
    focusIds: [],
    title: level === "beginner" ? `How ${file.name} is organized` : `Inside ${file.name}`,
    summary:
      level === "beginner"
        ? isHtml
          ? `${file.name} structures ${pluralize(m.elements || 0, "element")} and links ${pluralize(m.stylesheets || 0, "stylesheet")}.`
          : `${file.name} defines ${pluralize(m.rules || 0, "style rule")} across ${file.lineCount || 0} lines.`
        : level === "expert"
        ? `file=${file.path} · lang=${file.language} · in=${inputs.length}, blocks=${components.length}, out=${outputs.length}, edges=${edges.length}`
        : file.docstring || `${file.path} (${file.lineCount || 0} lines)`,
    details: overviewDetails,
  });

  if (inputs.length > 0) {
    steps.push({
      layer: "file",
      mode: "inputs",
      stepKey: `file:${file.id}:inputs`,
      level,
      badge: isHtml ? "1. STYLESHEETS" : "1. @IMPORTS",
      fileId: file.id,
      filePath: file.path,
      nodeId: inputs[0].id,
      line: inputs[0].line || 1,
      focusIds: inputs.map((i) => i.id),
      title: isHtml ? `Stylesheets & refs in ${file.name}` : `Imported stylesheets in ${file.name}`,
      summary: isHtml
        ? "External/local stylesheet links and static script boundaries."
        : "CSS @import rules (url() and quoted forms).",
      details: inputs.slice(0, 8).map((inp) => ({
        label: inp.webKind === "css_import" ? "@import" : inp.webKind === "script_ref" ? "Script Ref" : "Stylesheet",
        text: `${inp.label} (${inp.status}${inp.targetFile ? ` -> ${inp.targetFile}` : ""})`,
        filePath: file.path,
        line: inp.line || 1,
      })),
    });
  }

  for (const comp of components.slice(0, MAX_FILE_COMPONENT_STEPS)) {
    const wd = comp.webDetails || {};
    const details = [];
    if (comp.kind === "html_element") {
      const matched = wd.matchedRules || [];
      details.push({
        label: level === "beginner" ? "Style Matches" : "Reachable CSS Selectors",
        text: matched.length > 0
          ? matched.slice(0, 4).map((mr) => `${mr.selector} (${mr.sourceFile}:L${mr.line}, ${mr.certainty})`).join("; ")
          : "No reachable CSS selector matched statically.",
        filePath: file.path,
        line: comp.line || 1,
      });
      if (wd.inlineStyle) {
        details.push({
          label: "Inline Style",
          text: wd.inlineStyle.text,
          filePath: file.path,
          line: wd.inlineStyle.line || comp.line || 1,
        });
      }
      if (wd.hasTemplateAttr) {
        details.push({ label: "Template Note", text: "Contains template attributes — runtime classes may differ." });
      }
    } else if (comp.kind === "css_rule") {
      const matchedEls = wd.matchedElements || [];
      details.push({
        label: level === "beginner" ? "Applies To" : "Matched HTML Elements",
        text: matchedEls.length > 0
          ? matchedEls.slice(0, 4).map((me) => `<${me.elementLabel}> (${me.htmlFile}:L${me.line}, ${me.certainty})`).join("; ")
          : (wd.linkedHtmlCount || 0) === 0
          ? "Not linked by any scanned HTML file (no global class guesses)."
          : "No matching elements found in linked HTML files.",
        filePath: file.path,
        line: comp.line || 1,
      });
      if ((wd.conditionalContexts || []).length > 0) {
        details.push({ label: "Condition", text: wd.conditionalContexts.join(" · ") });
      }
    } else {
      details.push({ label: "Details", text: comp.docstring || comp.signature || "", filePath: file.path, line: comp.line || 1 });
    }

    steps.push({
      layer: "file",
      mode: "component",
      stepKey: `file:${file.id}:comp:${comp.id}`,
      level,
      badge: comp.kind === "html_element" ? "HTML ELEMENT" : comp.kind === "style_block" ? "STYLE BLOCK" : comp.kind === "css_atrule" ? "AT-RULE" : "CSS RULE",
      fileId: file.id,
      filePath: file.path,
      nodeId: comp.id,
      callableId: comp.kind === "css_atrule" ? null : comp.id,
      line: comp.line || 1,
      focusIds: [comp.id],
      title: comp.name,
      summary: comp.docstring || comp.signature || `${comp.name} at line ${comp.line || 1}`,
      details,
    });
  }

  if (outputs.length > 0) {
    steps.push({
      layer: "file",
      mode: "outputs",
      stepKey: `file:${file.id}:outputs`,
      level,
      badge: isHtml ? "3. NAVIGATION" : "3. STYLED PAGES",
      fileId: file.id,
      filePath: file.path,
      nodeId: outputs[0].id,
      line: outputs[0].line || 1,
      focusIds: outputs.map((o) => o.id),
      title: isHtml ? `Navigation links from ${file.name}` : `HTML pages styled by ${file.name}`,
      summary: isHtml
        ? `${outputs.length} outgoing HTML navigation link(s).`
        : `${outputs.length} linked HTML page(s) matched by rules in this stylesheet.`,
      details: outputs.slice(0, 6).map((o) => ({
        label: o.name,
        text: o.detail || o.label || o.targetFile || "",
        filePath: file.path,
        line: o.line || 1,
      })),
    });
  }

  const recapDetails = [
    {
      label: "Next Step",
      text: isHtml
        ? "Click any HTML element or <style> block to inspect exact matched CSS selectors and jump to their lines."
        : "Click any CSS rule to inspect proven HTML element matches, specificity, and cascade conditions.",
    },
  ];
  if (components.length > MAX_FILE_COMPONENT_STEPS) {
    recapDetails.push({
      label: "Display Cap",
      text: `Tour showed the first ${MAX_FILE_COMPONENT_STEPS} of ${components.length} blocks. Use page controls or Search (/) to jump to any element or rule.`,
    });
  }
  if (file.webMeta?.elementsCapped || file.webMeta?.rulesCapped) {
    recapDetails.push({
      label: "Parse Cap",
      text: isHtml
        ? "HTML element parse limit reached; later elements beyond the parser cap were not indexed."
        : "CSS rule parse limit reached; later rules beyond the parser cap were not indexed.",
    });
  }

  steps.push({
    layer: "file",
    mode: "recap",
    stepKey: `file:${file.id}:recap`,
    level,
    badge: "FILE RECAP",
    fileId: file.id,
    filePath: file.path,
    nodeId: null,
    line: 1,
    focusIds: [],
    title: `Summary of ${file.name}`,
    summary: isHtml
      ? `${inputs.length} stylesheet/resource ref(s) → ${components.length} structural block(s) → ${outputs.length} navigation link(s).`
      : `${inputs.length} @import(s) → ${components.length} CSS rule/at-rule block(s) → ${outputs.length} styled page(s).`,
    details: recapDetails,
  });

  return steps.map((s, idx) => ({ ...s, stepNumber: idx + 1, totalSteps: steps.length }));
}

function buildFileWalkthrough(file, dataFlowOrIndex = null, options = {}) {
  if (!file) return [];
  const level = normalizeLevel(options.level || "developer");
  if (file.language === "html" || file.language === "css") {
    return buildWebFileWalkthrough(file, level);
  }
  const graph = options.graph || null;
  const internal = file.internal || { inputs: [], components: [], outputs: [], edges: [] };
  const inputs = internal.inputs || [];
  const components = internal.components || [];
  const outputs = internal.outputs || [];
  const edges = internal.edges || [];
  const evidence = getEntryEvidence(file);

  const nodeNames = new Map();
  for (const i of inputs) nodeNames.set(i.id, i.name);
  for (const c of components) nodeNames.set(c.id, c.name);
  for (const o of outputs) nodeNames.set(o.id, o.name);

  const callableById = new Map((file.callables || []).map((c) => [c.id, c]));
  const dfIndex = dataFlowOrIndex ? buildDataFlowIndex(dataFlowOrIndex) : null;
  const fileValues = dfIndex ? dfIndex.valuesByFile.get(file.id) || [] : [];

  const steps = [];

  // Handle syntax-error file or empty file cleanly at the top
  if (file.parseError) {
    steps.push({
      layer: "file",
      mode: "overview",
      stepKey: `file:${file.id}:overview`,
      level,
      badge: "FILE OVERVIEW",
      fileId: file.id,
      filePath: file.path,
      nodeId: null,
      line: file.parseError.line || 1,
      focusIds: [],
      title: level === "beginner" ? `Syntax issue in ${file.name}` : `Inside ${file.name} (Syntax Error)`,
      summary:
        level === "beginner"
          ? `CircuitLens could not read inside ${file.name} because there is a syntax problem on line ${file.parseError.line}. Fixing that line and clicking Rescan will unlock its full tour.`
          : `SyntaxError at ${file.path}:${file.parseError.line}: ${file.parseError.message}`,
      details: [
        {
          label: "Syntax Error",
          text: `Line ${file.parseError.line}: ${file.parseError.message}`,
          filePath: file.path,
          line: file.parseError.line || 1,
        },
        {
          label: "Where to Go Next",
          text: "Open the code at that line to inspect or fix the syntax, then click Rescan.",
          filePath: file.path,
          line: file.parseError.line || 1,
        },
      ],
    });
    return steps.map((s, idx) => ({ ...s, stepNumber: idx + 1, totalSteps: steps.length }));
  }

  // 1. File Overview
  const overviewDetails = [
    {
      label: level === "beginner" ? "Role in Project" : "Entry / Role",
      text: describeEntryPhrase(file, evidence, level),
      evidence: level === "beginner" ? `${file.path}:${evidence.line || 1}` : undefined,
      filePath: file.path,
      line: evidence.line || 1,
    },
    {
      label: level === "beginner" ? "What Comes In" : "1. Top Rail (Inputs)",
      text:
        level === "beginner"
          ? inputs.length === 0
            ? "Brings in nothing from outside — everything in this file is self-contained."
            : `Brings in ${pluralize(inputs.length, "outside import")}.`
          : `${inputs.length} import${inputs.length === 1 ? "" : "s"} entering this file.`,
    },
    {
      label: level === "beginner" ? "What Happens Inside" : "2. Middle Core",
      text:
        level === "beginner"
          ? components.length === 0
            ? "Contains no named helpers or data groups yet."
            : describeInternals(file, "beginner")
          : `${components.length} building block${components.length === 1 ? "" : "s"} (classes, functions, module values).`,
    },
    {
      label: level === "beginner" ? "What Goes Out" : "3. Bottom Rail (Outputs)",
      text:
        level === "beginner"
          ? outputs.length === 0
            ? "Nothing from this file is shared out to other scanned files."
            : `Makes ${pluralize(outputs.length, "named piece")} available to other files.`
          : `${outputs.length} public/consumed symbol${outputs.length === 1 ? "" : "s"} shared out.`,
    },
  ];
  if (fileValues.length > 0) {
    const sampleVals = fileValues
      .slice(0, 4)
      .map((v) => (level === "beginner" ? formatReadableName(v.symbol) : `${v.symbol} (L${v.line})`))
      .join(", ");
    overviewDetails.push({
      label: "Traceable Values",
      text: `${sampleVals}${fileValues.length > 4 ? ` (+${fileValues.length - 4} more)` : ""}`,
      evidence: level === "beginner" ? `${fileValues[0].symbol} at ${file.path}:${fileValues[0].line || 1}` : undefined,
      filePath: file.path,
      line: fileValues[0].line || 1,
      traceNodeId: fileValues[0].id,
      traceLabel: fileValues[0].symbol,
    });
  }

  let fileOverviewSummary;
  if (level === "beginner") {
    if (inputs.length === 0 && components.length === 0 && outputs.length === 0) {
      fileOverviewSummary = `${formatModuleLabel(file.path).replace(/^t/, "T")} is currently empty or contains only comments, with no imports or helpers defined.`;
    } else {
      const sumParts = [];
      if (inputs.length > 0) sumParts.push(`brings in ${pluralize(inputs.length, "outside piece")}`);
      if (components.length > 0) sumParts.push(`defines ${pluralize(components.length, "building block")}`);
      sumParts.push(outputs.length > 0 ? `shares ${pluralize(outputs.length, "piece")} out` : "keeps its work local");
      fileOverviewSummary = `${formatModuleLabel(file.path).replace(/^t/, "T")} ${joinNaturalList(sumParts)}.`;
    }
  } else if (level === "expert") {
    fileOverviewSummary = `file=${file.path} · module=${file.module || file.name} · lines=${file.lineCount || 0} · entry=${evidence.kind}@L${evidence.line} · in=${inputs.length}, def=${components.length}, out=${outputs.length}, edges=${edges.length}.`;
  } else {
    fileOverviewSummary =
      file.docstring && file.docstring.trim()
        ? file.docstring.trim()
        : `Internal circuit of ${file.path} (${file.lineCount || 0} lines). Signals enter at the top, transform in the middle, and exit at the bottom.`;
  }

  steps.push({
    layer: "file",
    mode: "overview",
    stepKey: `file:${file.id}:overview`,
    level,
    badge: "FILE OVERVIEW",
    fileId: file.id,
    filePath: file.path,
    nodeId: null,
    line: 1,
    focusIds: [],
    title: level === "beginner" ? `What ${file.name} does` : `Inside ${file.name}`,
    summary: fileOverviewSummary,
    details: overviewDetails,
  });

  // 2. Top Rail: Inputs
  if (inputs.length > 0) {
    const projectInputs = inputs.filter((i) => i.status === "resolved");
    const stdlibInputs = inputs.filter((i) => i.status === "external");
    const unresolvedInputs = inputs.filter((i) => i.status === "unresolved");

    const details = [];
    if (projectInputs.length > 0) {
      details.push({
        label: "From This Project",
        text:
          level === "beginner"
            ? `${joinNaturalList(projectInputs.slice(0, 6).map((i) => formatReadableName(i.name)))}${projectInputs.length > 6 ? ", and more" : ""}.`
            : projectInputs.slice(0, 8).map((i) => `${i.name} (from ${i.targetFile})`).join(", "),
        evidence: level === "beginner" ? projectInputs.slice(0, 6).map((i) => `${i.name} from ${i.targetFile}:${i.line}`).join(", ") : undefined,
        filePath: file.path,
        line: projectInputs[0].line || 1,
      });
    }
    if (stdlibInputs.length > 0) {
      details.push({
        label: file.language === "cpp" ? "System / External Headers" : file.language === "java" ? "Java Standard Library" : file.language === "typescript" || file.language === "javascript" ? "Built-ins & External Packages" : "Python Built-ins",
        text: stdlibInputs.slice(0, 8).map((i) => i.module).join(", "),
        filePath: file.path,
        line: stdlibInputs[0].line || 1,
      });
    }
    if (unresolvedInputs.length > 0) {
      details.push({
        label: level === "beginner" ? "Outside Libraries" : "Unresolved Imports",
        text:
          level === "beginner"
            ? unresolvedInputs.slice(0, 8).map((i) => i.module).join(", ") + " (outside the files scanned here)."
            : unresolvedInputs.slice(0, 8).map((i) => i.module).join(", ") + " (third-party or missing locally).",
        filePath: file.path,
        line: unresolvedInputs[0].line || 1,
      });
    }

    steps.push({
      layer: "file",
      mode: "inputs",
      stepKey: `file:${file.id}:inputs`,
      level,
      badge: "1. INPUTS",
      fileId: file.id,
      filePath: file.path,
      nodeId: inputs[0].id,
      line: inputs[0].line || 1,
      focusIds: inputs.map((i) => i.id),
      title: level === "beginner" ? `What ${file.name} brings in (${inputs.length})` : `What ${file.name} imports (${inputs.length})`,
      summary:
        level === "beginner"
          ? `These are the outside helpers and tools that ${file.name} pulls in at the top.`
          : "Imports entering the top rail of this file.",
      details,
    });
  }

  // 3. Middle Core: Bounded component steps
  const boundedComponents = components.slice(0, MAX_FILE_COMPONENT_STEPS);
  for (const comp of boundedComponents) {
    const incoming = edges.filter((e) => e.target === comp.id);
    const outgoing = edges.filter((e) => e.source === comp.id);
    const callable = callableById.get(comp.id);

    const badgeMap = {
      class: "CLASS",
      interface: "INTERFACE",
      type_alias: "TYPE ALIAS",
      enum: "ENUM",
      declaration: "DECLARATION",
      function: "FUNCTION",
      data: "SHARED DATA",
      entrypoint: "POSSIBLE START",
      dynamic_sink: "DYNAMIC LINKS",
      unresolved_sink: "UNRESOLVED",
    };
    const badge = badgeMap[comp.kind] || "COMPONENT";

    let summary;
    const details = [];

    if (comp.kind === "function" && callable) {
      const pres = presentCallable(callable, file, graph, { level });
      summary = pres.purpose;
      details.push({ label: level === "beginner" ? "What Comes In" : "Inputs", text: pres.inputsSummary, filePath: file.path, line: comp.line || 1 });
      if (pres.numberedSteps.length > 0) {
        details.push({
          label: level === "beginner" ? "Step by Step" : "Steps",
          text: pres.numberedSteps.slice(0, 4).map((s) => `${s.number}. ${s.text}`).join(" "),
          evidence: level === "beginner" ? pres.numberedSteps.slice(0, 4).map((s) => s.evidence).join(" | ") : undefined,
          filePath: file.path,
          line: pres.numberedSteps[0].line || comp.line || 1,
        });
      }
      details.push({ label: level === "beginner" ? "What Comes Out" : "Outputs", text: pres.outputsSummary });
    } else if (comp.kind === "class") {
      const methodNames = (comp.methods || []).map((m) => `${m.name}()`).join(", ");
      if (level === "beginner") {
        summary = `Groups together ${(comp.methods || []).length} action${(comp.methods || []).length === 1 ? "" : "s"} for working with "${formatReadableName(comp.name)}".`;
        details.push({
          label: "Actions Inside",
          text: (comp.methods || []).length > 0 ? comp.methods.map((m) => formatReadableName(m.name)).join(", ") : "No actions defined inside yet.",
          evidence: methodNames ? `${comp.name}: ${methodNames}` : undefined,
          filePath: file.path,
          line: comp.line || 1,
        });
      } else {
        summary = comp.docstring && comp.docstring.trim() ? comp.docstring.trim() : comp.signature || `Defined at line ${comp.line || 1}.`;
        if (comp.bases && comp.bases.length > 0) {
          details.push({ label: "Inherits From", text: comp.bases.join(", ") });
        }
        details.push({ label: "Methods", text: methodNames || "No methods defined directly on this class." });
      }
    } else {
      summary =
        level === "beginner"
          ? comp.kind === "data"
            ? `Holds a shared value named "${formatReadableName(comp.name)}".`
            : comp.kind === "dynamic_sink"
            ? "Collects calls whose exact destination is only chosen while the code runs."
            : comp.kind === "unresolved_sink"
            ? "Collects calls that could not be matched to a known file in this project."
            : comp.docstring || comp.signature || `Defined at line ${comp.line || 1}.`
          : comp.docstring && comp.docstring.trim()
          ? comp.docstring.trim()
          : comp.signature || `Defined at line ${comp.line || 1}.`;

      if (comp.kind === "function") {
        details.push({
          label: "Signature",
          text: `Inputs: (${(comp.args || []).join(", ") || "none"})${comp.returns ? ` -> ${comp.returns}` : ""}`,
          filePath: file.path,
          line: comp.line || 1,
        });
      } else if (comp.kind === "data") {
        details.push({ label: "Definition", text: comp.signature || comp.name, filePath: file.path, line: comp.line || 1 });
      }
    }

    if (dfIndex) {
      const scopeVals = (dfIndex.valuesByScope.get(comp.id) || []).filter((v) => v.kind !== "return");
      if (scopeVals.length > 0) {
        details.push({
          label: "Values",
          text: scopeVals
            .slice(0, 5)
            .map((v) => (level === "beginner" ? formatReadableName(v.symbol) : `${v.symbol} (L${v.line})`))
            .join(", "),
          evidence: level === "beginner" ? scopeVals.slice(0, 5).map((v) => `${v.symbol} L${v.line}`).join(", ") : undefined,
          filePath: file.path,
          line: scopeVals[0].line || comp.line || 1,
          traceNodeId: scopeVals[0].id,
          traceLabel: scopeVals[0].symbol,
        });
      }
    }

    if (incoming.length > 0) {
      if (level === "beginner") {
        const fromNames = Array.from(new Set(incoming.map((e) => formatReadableName(nodeNames.get(e.source) || e.source))));
        details.push({ label: "Receives From", text: joinNaturalList(fromNames.slice(0, 4)) + (fromNames.length > 4 ? ", and more" : "") + "." });
      } else {
        const fromLabels = Array.from(new Set(incoming.map((e) => `${nodeNames.get(e.source) || e.source} (${e.label})`)));
        details.push({ label: "Receives From", text: fromLabels.slice(0, 4).join("; ") });
      }
    }
    if (outgoing.length > 0) {
      if (level === "beginner") {
        const toNames = Array.from(new Set(outgoing.map((e) => formatReadableName(nodeNames.get(e.target) || e.target))));
        details.push({ label: "Calls / Sends To", text: joinNaturalList(toNames.slice(0, 4)) + (toNames.length > 4 ? ", and more" : "") + "." });
      } else {
        const toLabels = Array.from(new Set(outgoing.map((e) => `${nodeNames.get(e.target) || e.target} (${e.label})`)));
        details.push({ label: "Calls / Sends To", text: toLabels.slice(0, 4).join("; ") });
      }
    }
    if (incoming.length === 0 && outgoing.length === 0) {
      details.push({
        label: "Connections",
        text:
          level === "beginner"
            ? "Works on its own inside this file without wiring into other local pieces."
            : "Self-contained inside this file (no static wires to other local components).",
      });
    }

    steps.push({
      layer: "file",
      mode: "component",
      stepKey: `file:${file.id}:comp:${comp.id}`,
      level,
      badge,
      fileId: file.id,
      filePath: file.path,
      nodeId: comp.id,
      callableId: callable ? callable.id : null,
      line: comp.line || 1,
      focusIds: [comp.id],
      title: level === "beginner" ? formatReadableName(comp.name) : `${comp.name} (Line ${comp.line || 1})`,
      summary,
      details,
    });
  }

  // 4. Bottom Rail: Outputs
  if (outputs.length > 0) {
    const consumed = outputs.filter((o) => (o.consumers || []).length > 0);
    const details = outputs.slice(0, 5).map((o) => ({
      label: level === "beginner" ? formatReadableName(o.name) : o.name,
      text:
        o.kind === "output_http" || o.kind === "output_sse" || o.kind === "output_subprocess" || o.kind === "output_native"
          ? `${o.detail || o.label || o.targetFile || ""}${o.evidence ? ` [evidence: ${o.evidence}]` : ""}`
          : o.kind === "output_resource"
          ? o.isDefault
            ? level === "beginner"
              ? `Uses ${o.targetFile || o.name} as a default local file path (may vary at runtime).`
              : `Default static local resource reference -> ${o.targetFile || o.name} (not a guaranteed runtime read).`
            : level === "beginner"
            ? `Points to local resource file ${o.targetFile || o.name} (static source path).`
            : `Static local resource reference -> ${o.targetFile || o.name} (not a guaranteed runtime read).`
          : o.consumers && o.consumers.length > 0
          ? level === "beginner"
            ? `Used by ${joinNaturalList(o.consumers.map(formatModuleShortName))}.`
            : `Used by ${o.consumers.join(", ")}.`
          : level === "beginner"
          ? "Available for other files to use (no callers found in scanned files)."
          : `Public ${o.symbolKind} (available to import; no callers found in scanned files).`,
      evidence: level === "beginner" ? `${o.name} at ${file.path}:${o.line || 1}` : undefined,
      filePath: file.path,
      line: o.line || 1,
    }));

    steps.push({
      layer: "file",
      mode: "outputs",
      stepKey: `file:${file.id}:outputs`,
      level,
      badge: "3. OUTPUTS",
      fileId: file.id,
      filePath: file.path,
      nodeId: outputs[0].id,
      line: outputs[0].line || 1,
      focusIds: outputs.map((o) => o.id),
      title: level === "beginner" ? `What ${formatModuleShortName(file.path)} shares out` : `What ${file.name} shares out (${outputs.length})`,
      summary:
        consumed.length > 0
          ? `${consumed.length} of ${pluralize(outputs.length, "shared item")} ${consumed.length === 1 ? "is" : "are"} used by other scanned files.`
          : `Makes ${pluralize(outputs.length, "item")} available for other files to use.`,
      details,
    });
  }

  // 5. File Recap
  const begFlowParts = [];
  if (inputs.length > 0) begFlowParts.push(`${pluralize(inputs.length, "input")} feed in`);
  if (components.length > 0) begFlowParts.push(`${pluralize(components.length, "building block")} do the work`);
  if (outputs.length > 0) begFlowParts.push(`${pluralize(outputs.length, "item")} ${outputs.length === 1 ? "is" : "are"} shared out`);
  const begFlowSentence = begFlowParts.length > 0
    ? begFlowParts.join(", ") + "."
    : "No inputs, definitions, or shared items were found in this file.";

  const recapDetails = [
    {
      label: "Flow",
      text:
        level === "beginner"
          ? begFlowSentence.charAt(0).toUpperCase() + begFlowSentence.slice(1)
          : `${inputs.length} input(s) → ${components.length} definition(s) → ${outputs.length} output(s) across ${edges.length} internal wire(s).`,
    },
    {
      label: "Next Step",
      text:
        level === "beginner"
          ? "Pick any helper to get a plain-English step-by-step tour of what happens inside it, or trace a value."
          : "Select any card to start a function tour, trace its values, or jump straight to that line of code.",
    },
  ];
  if (components.length > MAX_FILE_COMPONENT_STEPS) {
    recapDetails.push({
      label: "Display Cap",
      text: `Tour showed the first ${MAX_FILE_COMPONENT_STEPS} of ${components.length} definitions. Use Search (/) to jump to any symbol.`,
    });
  }

  steps.push({
    layer: "file",
    mode: "recap",
    stepKey: `file:${file.id}:recap`,
    level,
    badge: "FILE RECAP",
    fileId: file.id,
    filePath: file.path,
    nodeId: null,
    line: 1,
    focusIds: [],
    title: level === "beginner" ? `How ${formatModuleShortName(file.path)} ties together` : `How ${file.name} ties together`,
    summary:
      level === "beginner"
        ? `Wraps up the structure of ${formatModuleLabel(file.path)}.`
        : `Top-to-bottom summary of ${file.path}:`,
    details: recapDetails,
  });

  const totalSteps = steps.length;
  return steps.map((step, idx) => ({
    ...step,
    stepNumber: idx + 1,
    totalSteps,
  }));
}

/**
 * Build a targeted walkthrough for ANY specific Python function, async function, class method, or nested function.
 * Always stays scoped to the exact `callableId` (disambiguating duplicate names across files/classes).
 *
 * @param {object} file
 * @param {string} callableId
 * @param {object} graph
 * @param {object} [options]
 * @param {"beginner"|"developer"|"expert"} [options.level="beginner"]
 * @param {object} [options.dfIndex]
 * @returns {Array<object>}
 */
function buildCppFunctionWalkthrough(file, callable, graph, level) {
  const def = (graph?.hierarchy?.definitions || []).find((d) => d.id === callable.id);
  const stepsList = Array.isArray(def?.steps) ? def.steps : [];
  const focusNodeId = callable.parentId || callable.id;
  const overviewDetails = [
    { label: "Location", text: `${file.path}:${callable.line}`, filePath: file.path, line: callable.line },
  ];
  if (callable.definitionTarget) {
    overviewDetails.push({
      label: "Definition",
      text: `${callable.definitionTarget.file}:L${callable.definitionTarget.line}`,
      filePath: callable.definitionTarget.file,
      line: callable.definitionTarget.line,
    });
  }
  if (callable.declarationTarget) {
    overviewDetails.push({
      label: "Header Declaration",
      text: `${callable.declarationTarget.file}:L${callable.declarationTarget.line}`,
      filePath: callable.declarationTarget.file,
      line: callable.declarationTarget.line,
    });
  }
  const stepDetails =
    stepsList.length > 0
      ? stepsList.map((s, idx) => ({
          label: `Call ${idx + 1}`,
          text:
            s.status === "resolved"
              ? `Calls ${s.targetName || s.label}${s.targetFile ? ` (${s.targetFile}${s.targetLine ? `:L${s.targetLine}` : ""})` : ""}`
              : `${s.label} (${s.status}: ${s.detail || "stopped"})`,
          filePath: file.path,
          line: s.line || callable.line,
        }))
      : [
          {
            label: "Provider Calls",
            text: callable.isDeclaration
              ? "Header declaration — inspect its definition for outgoing calls."
              : "No outgoing calls reported by the C++ Call Hierarchy provider.",
            filePath: file.path,
            line: callable.line,
          },
        ];

  const out = [
    {
      layer: "function",
      mode: "purpose",
      stepKey: `fn:${callable.id}:purpose`,
      level,
      badge: callable.kind === "entrypoint" ? "MAIN ENTRY" : callable.kind === "method" ? "CLASS METHOD" : "FUNCTION",
      fileId: file.id,
      filePath: file.path,
      nodeId: focusNodeId,
      callableId: callable.id,
      line: callable.line,
      focusIds: [focusNodeId],
      title: `${callable.qualname} (${file.path}:${callable.line})`,
      summary: callable.isDeclaration
        ? `Header declaration ${callable.signature}.`
        : `C++ ${callable.kind === "method" ? "method" : "function"} ${callable.signature}.`,
      details: overviewDetails,
    },
    {
      layer: "function",
      mode: "steps",
      stepKey: `fn:${callable.id}:steps`,
      level,
      badge: "PROVIDER CALLS",
      fileId: file.id,
      filePath: file.path,
      nodeId: focusNodeId,
      callableId: callable.id,
      line: callable.line,
      focusIds: [focusNodeId],
      title: `Outgoing calls from ${callable.name}`,
      summary:
        stepsList.length > 0
          ? `${stepsList.length} provider-backed outgoing call(s).`
          : "No outgoing calls recorded for this symbol.",
      details: stepDetails,
    },
  ];
  return out.map((s, idx) => ({ ...s, stepNumber: idx + 1, totalSteps: out.length }));
}

function buildWebBlockWalkthrough(file, callable, _graph, level) {
  const wd = callable.webDetails || {};
  const focusNodeId = callable.parentId || callable.id;
  if (callable.kind === "html_element") {
    const matched = Array.isArray(wd.matchedRules) ? wd.matchedRules : [];
    const matchDetails = matched.length > 0
      ? matched.slice(0, 8).map((mr, idx) => ({
          label: `Rule ${idx + 1} (${mr.certainty})`,
          text: `${mr.selector} in ${mr.sourceFile}:L${mr.line}:${mr.column} — ${mr.declPreview || "no declarations"}${mr.caveats?.length ? ` [${mr.caveats.join("; ")}]` : ""}`,
          filePath: mr.sourceFile,
          line: mr.line || 1,
        }))
      : [{ label: "CSS Matches", text: "No reachable CSS rules matched this element statically.", filePath: file.path, line: callable.line || 1 }];

    const steps = [
      {
        layer: "function",
        mode: "purpose",
        stepKey: `fn:${callable.id}:purpose`,
        level,
        badge: "HTML ELEMENT",
        fileId: file.id,
        filePath: file.path,
        nodeId: focusNodeId,
        callableId: callable.id,
        line: callable.line || 1,
        focusIds: [focusNodeId],
        title: `${callable.name} (${file.path}:${callable.line || 1})`,
        summary: level === "beginner"
          ? `An HTML <${wd.tag || "element"}> block${wd.idAttr ? ` with id #${wd.idAttr}` : ""}${(wd.classes || []).length ? ` and classes ${wd.classes.join(", ")}` : ""}.`
          : `<${wd.tag || "el"}> at ${file.path}:L${callable.line}:${wd.column || 1}${wd.inlineStyle ? " (has inline style)" : ""}.`,
        details: [
          { label: "Location", text: `${file.path}:L${callable.line}:${wd.column || 1}`, filePath: file.path, line: callable.line || 1 },
          ...(wd.inlineStyle ? [{ label: "Inline Style", text: wd.inlineStyle.text, filePath: file.path, line: wd.inlineStyle.line || callable.line }] : []),
        ],
      },
      {
        layer: "function",
        mode: "steps",
        stepKey: `fn:${callable.id}:steps`,
        level,
        badge: "STYLE CASCADE",
        fileId: file.id,
        filePath: file.path,
        nodeId: focusNodeId,
        callableId: callable.id,
        line: callable.line || 1,
        focusIds: [focusNodeId],
        title: `Reachable CSS rules for ${callable.name}`,
        summary: matched.length > 0
          ? `${matched.length} reachable selector match(es) ordered by CSS cascade.`
          : "No static CSS matches from reachable stylesheets.",
        details: matchDetails,
      },
    ];
    return steps.map((s, idx) => ({ ...s, stepNumber: idx + 1, totalSteps: steps.length }));
  }

  if (callable.kind === "style_block") {
    const rules = Array.isArray(wd.rules) ? wd.rules : [];
    const steps = [
      {
        layer: "function",
        mode: "purpose",
        stepKey: `fn:${callable.id}:purpose`,
        level,
        badge: "STYLE BLOCK",
        fileId: file.id,
        filePath: file.path,
        nodeId: focusNodeId,
        callableId: callable.id,
        line: callable.line || 1,
        focusIds: [focusNodeId],
        title: `${callable.name} (${file.path}:${callable.line || 1})`,
        summary: `Embedded <style> block with ${rules.length} CSS rule(s).`,
        details: rules.slice(0, 8).map((r) => ({
          label: r.selectorText,
          text: `${(r.matchedElements || []).length} matched element(s)`,
          filePath: file.path,
          line: r.line || callable.line || 1,
        })),
      },
    ];
    return steps.map((s, idx) => ({ ...s, stepNumber: idx + 1, totalSteps: steps.length }));
  }

  const matchedEls = Array.isArray(wd.matchedElements) ? wd.matchedElements : [];
  const spec = Array.isArray(wd.specificity) ? `(${wd.specificity.join(",")})` : "(0,0,0)";
  const elDetails = matchedEls.length > 0
    ? matchedEls.slice(0, 8).map((me, idx) => ({
        label: `Match ${idx + 1} (${me.certainty})`,
        text: `<${me.elementLabel}> at ${me.htmlFile}:L${me.line}:${me.column}${me.caveats?.length ? ` [${me.caveats.join("; ")}]` : ""}`,
        filePath: me.htmlFile,
        line: me.line || 1,
      }))
    : [{
        label: "Matched Elements",
        text: (wd.linkedHtmlCount || 0) === 0
          ? "Not linked by any scanned HTML file — no global class/id guesses made."
          : "No matching elements found in linked HTML files.",
        filePath: file.path,
        line: callable.line || 1,
      }];

  const steps = [
    {
      layer: "function",
      mode: "purpose",
      stepKey: `fn:${callable.id}:purpose`,
      level,
      badge: "CSS RULE",
      fileId: file.id,
      filePath: file.path,
      nodeId: focusNodeId,
      callableId: callable.id,
      line: callable.line || 1,
      focusIds: [focusNodeId],
      title: `${callable.name} (${file.path}:${callable.line || 1})`,
      summary: level === "beginner"
        ? `Style rule "${callable.name}" sets ${(wd.declarations || []).length} visual property value(s).`
        : `Selector ${callable.name} · specificity ${spec}${(wd.atRuleContext || []).length ? ` · inside ${wd.atRuleContext.join(" → ")}` : ""}`,
      details: [
        { label: "Location", text: `${file.path}:L${callable.line}:${wd.column || 1}`, filePath: file.path, line: callable.line || 1 },
        { label: "Declarations", text: (wd.declarations || []).slice(0, 6).map((d) => `${d.prop}: ${d.value}`).join("; ") || "none" },
      ],
    },
    {
      layer: "function",
      mode: "steps",
      stepKey: `fn:${callable.id}:steps`,
      level,
      badge: "TARGET ELEMENTS",
      fileId: file.id,
      filePath: file.path,
      nodeId: focusNodeId,
      callableId: callable.id,
      line: callable.line || 1,
      focusIds: [focusNodeId],
      title: `HTML elements matched by ${callable.name}`,
      summary: matchedEls.length > 0
        ? `${matchedEls.length} proven element match(es) across linked HTML pages.`
        : "No proven element matches.",
      details: elDetails,
    },
  ];
  return steps.map((s, idx) => ({ ...s, stepNumber: idx + 1, totalSteps: steps.length }));
}

function buildFunctionWalkthrough(file, callableId, graph, options = {}) {
  if (!file || !callableId) return [];
  const level = normalizeLevel(options.level || "beginner");
  const callable = (file.callables || []).find((c) => c.id === callableId);
  if (!callable) return [];
  if (file.language === "cpp") {
    return buildCppFunctionWalkthrough(file, callable, graph, level);
  }
  if (file.language === "html" || file.language === "css") {
    return buildWebBlockWalkthrough(file, callable, graph, level);
  }

  const pres = presentCallable(callable, file, graph, { level });
  const dfIndex = options.dfIndex ? buildDataFlowIndex(options.dfIndex) : graph?.dataFlow ? buildDataFlowIndex(graph.dataFlow) : null;
  const qualKey = `${file.id}|${callable.qualname}`;
  const scopeVals = dfIndex ? (dfIndex.valuesByQualScope.get(qualKey) || []).filter((v) => v.kind !== "return") : [];

  const focusNodeId = callable.parentId || callable.id;
  const kindBadge =
    callable.kind === "method"
      ? callable.isAsync
        ? "ASYNC METHOD"
        : "CLASS METHOD"
      : callable.kind === "nested_function"
      ? "NESTED FUNCTION"
      : callable.isAsync
      ? "ASYNC FUNCTION"
      : "FUNCTION TOUR";

  const steps = [];

  // Step 1: Purpose & Inputs
  const overviewDetails = [
    {
      label: level === "beginner" ? "What Comes In" : "Inputs",
      text: pres.inputsSummary,
      evidence: level === "beginner" ? `${callable.qualname} at ${file.path}:${callable.line}` : undefined,
      filePath: file.path,
      line: callable.line,
    },
  ];
  if (scopeVals.length > 0) {
    overviewDetails.push({
      label: level === "beginner" ? "Follow a Value" : "Traceable Values",
      text: scopeVals
        .slice(0, 4)
        .map((v) => (level === "beginner" ? formatReadableName(v.symbol) : `${v.symbol} (L${v.line})`))
        .join(", "),
      evidence: level === "beginner" ? scopeVals.slice(0, 4).map((v) => `${v.symbol} L${v.line}`).join(", ") : undefined,
      filePath: file.path,
      line: scopeVals[0].line || callable.line,
      traceNodeId: scopeVals[0].id,
      traceLabel: scopeVals[0].symbol,
    });
  }
  if (level === "developer" && pres.collaboratorsSummary) {
    overviewDetails.push({
      label: "Collaborators",
      text: pres.collaboratorsSummary.join(" · "),
      filePath: file.path,
      line: callable.line,
    });
  }
  if (level === "expert") {
    overviewDetails.push({
      label: "Static Limits",
      text: pres.limitsSummary,
      filePath: file.path,
      line: callable.line,
    });
    if (pres.branchesSummary.length > 0) {
      overviewDetails.push({
        label: "Branches",
        text: pres.branchesSummary.join("; "),
        filePath: file.path,
        line: callable.line,
      });
    }
  }

  steps.push({
    layer: "function",
    mode: "purpose",
    stepKey: `fn:${callable.id}:purpose`,
    level,
    badge: kindBadge,
    fileId: file.id,
    filePath: file.path,
    nodeId: focusNodeId,
    callableId: callable.id,
    line: callable.line,
    focusIds: [focusNodeId],
    title: level === "beginner" ? formatTargetWords(callable.qualname) : `${callable.qualname} (${file.path}:${callable.line})`,
    summary: pres.purpose,
    details: overviewDetails,
  });

  // Step 2: Numbered Body Steps (grounded in actual AST statement order)
  const stepDetails =
    pres.numberedSteps.length > 0
      ? pres.numberedSteps.map((s) => ({
          label: `Step ${s.number}`,
          text: s.text,
          evidence: level === "beginner" ? s.evidence : undefined,
          filePath: s.filePath,
          line: s.line,
        }))
      : [
          {
            label: "Body",
            text:
              level === "beginner"
                ? "There are no action steps inside this function yet."
                : "Empty body / pass only.",
            filePath: file.path,
            line: callable.line,
          },
        ];

  if (callable.limits?.stepsTruncated) {
    stepDetails.push({
      label: "Step Cap",
      text: `Showing the first ${callable.steps.length} of ${callable.limits.totalTopOps} top-level statements to stay concise.`,
      filePath: file.path,
      line: callable.line,
    });
  }
  const candidateWires = [
    ...(file.internal?.edges || []),
    ...(graph?.workspaceEdges || []).filter(e => e.source === file.id),
  ].filter(e => e.kind === "dynamic_call" && e.sourceDefId === callable.id);
  for (const wire of candidateWires) {
    stepDetails.push({
      label: `Dynamic candidate from L${wire.line}`,
      text: `${wire.label} at ${wire.targetFile}:L${wire.targetLine}. Runtime selection is unknown.`,
      filePath: wire.targetFile,
      line: wire.targetLine,
    });
  }

  steps.push({
    layer: "function",
    mode: "steps",
    stepKey: `fn:${callable.id}:steps`,
    level,
    badge: level === "beginner" ? "STEP BY STEP" : "TRANSFORMATIONS",
    fileId: file.id,
    filePath: file.path,
    nodeId: focusNodeId,
    callableId: callable.id,
    line: pres.numberedSteps[0]?.line || callable.line,
    focusIds: [focusNodeId],
    title: level === "beginner" ? `What happens inside ${formatReadableName(callable.name)}` : `Execution order in ${callable.qualname}()`,
    summary:
      level === "beginner"
        ? `Walks through ${formatReadableName(callable.name)} in order from top to bottom.`
        : `Ordered static operations in ${callable.qualname} (${file.path}:L${callable.line}–L${callable.endLine}):`,
    details: stepDetails,
  });

  // Step 3: Output, Callers / Bindings, and Where to Go Next
  const outDetails = [
    {
      label: level === "beginner" ? "What Comes Out" : "Outputs",
      text: pres.outputsSummary,
      evidence:
        level === "beginner" && (callable.returnsList || []).length > 0
          ? callable.returnsList.map((r) => `return ${r.expr} (line ${r.line})`).join("; ")
          : undefined,
      filePath: file.path,
      line: callable.returnsList?.[0]?.line || callable.endLine || callable.line,
    },
    {
      label: level === "beginner" ? "Where to Go Next" : level === "developer" ? "Where to Edit" : "Callers & Bindings",
      text:
        level === "expert"
          ? [...(pres.bindingsSummary || []), ...(pres.callers || []).map((c) => `Caller: ${c.callerName} at ${c.file}:${c.line} (${c.bindings.join(", ")})`)].join(" | ") || pres.nextSummary
          : pres.nextSummary,
      filePath: file.path,
      line: level === "developer" && pres.editPoints?.[0] ? pres.editPoints[0].line : callable.line,
    },
  ];

  if (level === "developer" && pres.editPoints && pres.editPoints.length > 0) {
    for (const ep of pres.editPoints.slice(0, 3)) {
      outDetails.push({
        label: `Edit: ${ep.label}`,
        text: `Jump to line ${ep.line} in ${file.path}.`,
        filePath: file.path,
        line: ep.line,
      });
    }
  }

  let fnOutputSummary = pres.outputsSummary;
  if (level === "beginner") {
    const meaningfulRets = (callable.returnsList || []).filter((r) => r.expr && r.expr !== "None");
    if (meaningfulRets.length > 0) {
      if (pres.callers && pres.callers.length > 0) {
        const callerNames = Array.from(new Set(pres.callers.map((c) => formatTargetWords(c.callerName)))).slice(0, 2);
        fnOutputSummary = `Finishes ${formatReadableName(callable.name)} and sends its output back to ${joinNaturalList(callerNames)}.`;
      } else {
        fnOutputSummary = `Finishes ${formatReadableName(callable.name)} by returning a value to whoever calls it.`;
      }
    } else if ((callable.writesFields || []).length > 0) {
      fnOutputSummary = `Finishes ${formatReadableName(callable.name)} by updating the current item's stored data.`;
    } else {
      fnOutputSummary = `Completes ${formatReadableName(callable.name)} with no return value.`;
    }
  }

  steps.push({
    layer: "function",
    mode: "output",
    stepKey: `fn:${callable.id}:output`,
    level,
    badge: level === "beginner" ? "RESULT & NEXT" : "OUTPUT & NEXT",
    fileId: file.id,
    filePath: file.path,
    nodeId: focusNodeId,
    callableId: callable.id,
    line: callable.returnsList?.[0]?.line || callable.line,
    focusIds: [focusNodeId],
    title: level === "beginner" ? `What ${formatReadableName(callable.name)} produces` : `Outputs & next jumps for ${callable.qualname}()`,
    summary: fnOutputSummary,
    details: outDetails,
  });

  const totalSteps = steps.length;
  return steps.map((step, idx) => ({
    ...step,
    stepNumber: idx + 1,
    totalSteps,
  }));
}

/**
 * Build internal file walkthroughs for every file in the workspace (retained for compatibility).
 * @param {object} graph
 * @returns {Record<string, Array<object>>}
 */
function buildAllFileWalkthroughs(graph, options = {}) {
  const result = {};
  const dfIndex = graph && graph.dataFlow ? buildDataFlowIndex(graph.dataFlow) : null;
  for (const file of (graph && graph.files) || []) {
    result[file.id] = buildFileWalkthrough(file, dfIndex, { ...options, graph });
  }
  return result;
}

module.exports = {
  buildWalkthrough,
  buildFileWalkthrough,
  buildFunctionWalkthrough,
  buildAllFileWalkthroughs,
};
