"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ProviderRuntime } = require("../src/providerRuntime");
const { enrichPythonGraphWithProvider } = require("../src/pythonProviderEnricher");
const { analyzeJsTsWorkspace } = require("../src/jsAnalyzer");
const { analyzeJavaWorkspace } = require("../src/javaAnalyzer");
const { analyzeCppWorkspace } = require("../src/cppAnalyzer");
const { analyzeWebWorkspace } = require("../src/webAnalyzer");

async function withTempWorkspace(prefix, filesMap, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    for (const [rel, content] of Object.entries(filesMap)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createCountingVscode(root, handlers = {}) {
  const counts = {
    documentSymbol: 0,
    documentLink: 0,
    definition: 0,
    prepareCallHierarchy: 0,
    outgoingCalls: 0,
    reference: 0,
  };
  const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
  const normRel = (uri) => (uri?.fsPath ? path.relative(root, uri.fsPath).split(path.sep).join("/") : "");
  const vscode = {
    SymbolKind: { Namespace: 2, Class: 4, Method: 5, Constructor: 8, Enum: 9, Interface: 10, Function: 11 },
    Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    Range: class { constructor(s, e) { this.start = s; this.end = e; } },
    Uri: { file: mkUri },
    workspace: { isTrusted: true, textDocuments: [] },
    extensions: { all: [], getExtension: () => null },
    commands: {
      async executeCommand(cmd, arg1, arg2) {
        if (cmd === "vscode.executeDocumentSymbolProvider") counts.documentSymbol += 1;
        else if (cmd === "vscode.executeLinkProvider") counts.documentLink += 1;
        else if (cmd === "vscode.executeDefinitionProvider") counts.definition += 1;
        else if (cmd === "vscode.prepareCallHierarchy") counts.prepareCallHierarchy += 1;
        else if (cmd === "vscode.provideOutgoingCalls") counts.outgoingCalls += 1;
        else if (cmd === "vscode.executeReferenceProvider") counts.reference += 1;
        if (typeof handlers[cmd] === "function") {
          return handlers[cmd](arg1, arg2, { normRel, mkUri });
        }
        return [];
      },
    },
  };
  return { vscode, counts };
}

test("provider lookup limits: Python enricher defaults exceed old caps and retain explicit caps including zero", async () => {
  const count = 105; // > old defaults (100 symbols, 60 imports, 80 calls)
  const files = {};
  const makeGraph = () => {
    const graphFiles = [];
    for (let i = 0; i < count; i += 1) {
      const rel = `pkg/m_${i}.py`;
      files[rel] = `import missing_${i}\ndef fn_${i}():\n    return obj.call_${i}()\n`;
      graphFiles.push({
        id: rel,
        path: rel,
        metrics: { unresolvedImports: 1, externalImports: 0, unresolvedRefs: 1 },
        incomingFiles: [],
        callables: [{ id: `fn:${rel}:fn_${i}`, name: `fn_${i}`, qualname: `fn_${i}`, line: 2, endLine: 3, selectionColumn: 5, steps: [] }],
        unknownCalls: [{ id: `uk:${i}`, line: 3, column: 12, target: `obj.call_${i}`, expression: `obj.call_${i}()`, category: "unresolved", ownerId: `fn:${rel}:fn_${i}` }],
        internal: {
          inputs: [{ id: `imp:${i}`, kind: "input_import", module: `missing_${i}`, symbol: null, line: 1, status: "unresolved", broken: true }],
          components: [],
          outputs: [],
          edges: [],
        },
      });
    }
    return {
      files: graphFiles,
      workspaceEdges: [],
      hierarchy: { definitions: [] },
      summary: { workspaceEdgeCount: 0, unresolvedRefCount: count * 2 },
    };
  };

  const initialGraph = makeGraph();
  await withTempWorkspace("cl-lim-py-", files, async (dir) => {
    const { vscode, counts } = createCountingVscode(dir);
    const runtime = new ProviderRuntime({ vscode });
    await enrichPythonGraphWithProvider(initialGraph, dir, { vscode, providerRuntime: runtime });
    assert.equal(counts.documentSymbol, count);
    assert.equal(counts.definition, count * 2);
    assert.equal(initialGraph.pyStatus.state, "ready");
    assert.equal(Boolean(initialGraph.providerNotices?.length), false);

    const capped = createCountingVscode(dir);
    const cappedGraph = makeGraph();
    await enrichPythonGraphWithProvider(cappedGraph, dir, {
      vscode: capped.vscode,
      providerRuntime: new ProviderRuntime({ vscode: capped.vscode }),
      pySymbolFileBudget: 2,
      pyImportDefBudget: 1,
      pyCallDefBudget: 0,
    });
    assert.equal(capped.counts.documentSymbol, 2);
    assert.equal(capped.counts.definition, 1);
    assert.equal(cappedGraph.pyStatus.state, "partial");

    const zeroed = createCountingVscode(dir);
    await enrichPythonGraphWithProvider(makeGraph(), dir, {
      vscode: zeroed.vscode,
      providerRuntime: new ProviderRuntime({ vscode: zeroed.vscode }),
      pySymbolFileBudget: 0,
      pyImportDefBudget: 0,
      pyCallDefBudget: 0,
    });
    assert.equal(zeroed.counts.documentSymbol, 0);
    assert.equal(zeroed.counts.definition, 0);
  });
});

test("provider lookup limits: JS+TS analyzer defaults exceed old caps and retain explicit caps including zero", async () => {
  const jsFiles = [];
  const tsFiles = [];
  const files = {};
  for (let i = 0; i < 80; i += 1) {
    const rel = `src/js_${i}.js`;
    jsFiles.push(rel);
    files[rel] = `export function jsFn_${i}() {\n  return unknownJs_${i}();\n}\n`;
  }
  for (let i = 0; i < 75; i += 1) {
    const rel = `src/ts_${i}.ts`;
    tsFiles.push(rel);
    files[rel] = `export function tsFn_${i}() {\n  return unknownTs_${i}();\n}\n`;
  }
  const totalFiles = jsFiles.length + tsFiles.length; // 155 > old 150/100/80/40

  await withTempWorkspace("cl-lim-jsts-", files, async (dir) => {
    const { vscode, counts } = createCountingVscode(dir, {
      "vscode.executeDocumentSymbolProvider": () => [
        { name: "ready", kind: 11, range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } }, selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 22 } }, children: [] },
      ],
    });
    const g = await analyzeJsTsWorkspace(dir, { jsFiles, tsFiles }, {
      vscode,
      providerRuntime: new ProviderRuntime({ vscode }),
      providerWaitMs: 0,
      forceFallbackParser: true,
    });
    assert.equal(counts.documentSymbol, totalFiles);
    assert.equal(counts.definition, totalFiles);
    assert.equal(counts.prepareCallHierarchy, totalFiles);
    assert.equal(counts.reference, totalFiles);
    assert.equal(g.providerNotices.some((n) => /budget/i.test(n.message)), false);

    const capped = createCountingVscode(dir);
    await analyzeJsTsWorkspace(dir, { jsFiles, tsFiles }, {
      vscode: capped.vscode,
      providerRuntime: new ProviderRuntime({ vscode: capped.vscode }),
      providerWaitMs: 0,
      forceFallbackParser: true,
      providerFileBudget: 2,
      definitionBudget: 1,
      callHierarchyBudget: 1,
      referenceBudget: 0,
    });
    assert.equal(capped.counts.documentSymbol, 2);
    assert.equal(capped.counts.definition, 1);
    assert.equal(capped.counts.prepareCallHierarchy, 1);
    assert.equal(capped.counts.reference, 0);

    const zeroed = createCountingVscode(dir);
    await analyzeJsTsWorkspace(dir, { jsFiles, tsFiles }, {
      vscode: zeroed.vscode,
      providerRuntime: new ProviderRuntime({ vscode: zeroed.vscode }),
      providerWaitMs: 0,
      forceFallbackParser: true,
      providerFileBudget: 0,
      definitionBudget: 0,
      callHierarchyBudget: 0,
      referenceBudget: 1,
    });
    assert.equal(zeroed.counts.documentSymbol, 0);
    assert.equal(zeroed.counts.definition, 0);
    assert.equal(zeroed.counts.prepareCallHierarchy, 0);
    assert.equal(zeroed.counts.reference, 1);
  });
});

test("provider lookup limits: Java analyzer defaults exceed old caps and retain explicit caps including zero", async () => {
  const javaFiles = [];
  const files = {};
  const totalFiles = 155; // > old 150/120/80/40
  for (let i = 0; i < totalFiles; i += 1) {
    const rel = `src/C_${i}.java`;
    javaFiles.push(rel);
    files[rel] = `public class C_${i} {\n  public void m_${i}() {\n    missing_${i}();\n  }\n}\n`;
  }

  await withTempWorkspace("cl-lim-java-", files, async (dir) => {
    const { vscode, counts } = createCountingVscode(dir, {
      "vscode.executeDocumentSymbolProvider": () => [
        { name: "ready", kind: 4, range: { start: { line: 0, character: 0 }, end: { line: 4, character: 1 } }, selectionRange: { start: { line: 0, character: 13 }, end: { line: 0, character: 16 } }, children: [] },
      ],
    });
    const g = await analyzeJavaWorkspace(dir, javaFiles, {
      vscode,
      providerRuntime: new ProviderRuntime({ vscode }),
      providerWaitMs: 0,
    });
    assert.equal(counts.documentSymbol, totalFiles);
    assert.equal(counts.definition, totalFiles);
    assert.equal(counts.prepareCallHierarchy, totalFiles);
    assert.equal(counts.reference, totalFiles);
    assert.equal(g.providerNotices.some((n) => /budget/i.test(n.message)), false);

    const capped = createCountingVscode(dir);
    await analyzeJavaWorkspace(dir, javaFiles, {
      vscode: capped.vscode,
      providerRuntime: new ProviderRuntime({ vscode: capped.vscode }),
      providerWaitMs: 0,
      javaProviderFileBudget: 2,
      javaDefBudget: 1,
      javaChBudget: 1,
      javaRefBudget: 0,
    });
    assert.equal(capped.counts.documentSymbol, 2);
    assert.equal(capped.counts.definition, 1);
    assert.equal(capped.counts.prepareCallHierarchy, 1);
    assert.equal(capped.counts.reference, 0);

    const zeroed = createCountingVscode(dir);
    await analyzeJavaWorkspace(dir, javaFiles, {
      vscode: zeroed.vscode,
      providerRuntime: new ProviderRuntime({ vscode: zeroed.vscode }),
      providerWaitMs: 0,
      javaProviderFileBudget: 0,
      javaDefBudget: 0,
      javaChBudget: 0,
      javaRefBudget: 1,
    });
    assert.equal(zeroed.counts.documentSymbol, 0);
    assert.equal(zeroed.counts.definition, 0);
    assert.equal(zeroed.counts.prepareCallHierarchy, 0);
    assert.equal(zeroed.counts.reference, 1);
  });
});

test("provider lookup limits: C++ defaults exceed old caps (decl, call hierarchy, virtual, fallback) and retain explicit caps including zero", async () => {
  // Part A: >150 header declarations, >120 call hierarchy defs, >32 pure virtual dispatch queries
  const hppLines = ["struct Base {", "  virtual void act() = 0;", "};"];
  const cppLines = ["struct Impl : Base {", "  void act() override {}", "};"];
  const hppSyms = [{
    name: "Base",
    kind: 4,
    range: { start: { line: 0, character: 0 }, end: { line: 2, character: 2 } },
    selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 11 } },
    children: [{
      name: "act",
      detail: "()",
      kind: 5,
      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 25 } },
      selectionRange: { start: { line: 1, character: 15 }, end: { line: 1, character: 18 } },
      children: [],
    }],
  }];
  const cppSyms = [{
    name: "Impl",
    kind: 4,
    range: { start: { line: 0, character: 0 }, end: { line: 2, character: 2 } },
    selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 11 } },
    children: [{
      name: "act",
      detail: "()",
      kind: 5,
      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 24 } },
      selectionRange: { start: { line: 1, character: 7 }, end: { line: 1, character: 10 } },
      children: [],
    }],
  }];

  const declCount = 155; // > old 150 definitionBudget and > old 120 callHierarchyBudget
  for (let i = 0; i < declCount; i += 1) {
    const hLine = hppLines.length;
    hppLines.push(`void f_${i}();`);
    hppSyms.push({
      name: `f_${i}`,
      detail: "()",
      kind: 11,
      range: { start: { line: hLine, character: 0 }, end: { line: hLine, character: 12 } },
      selectionRange: { start: { line: hLine, character: 5 }, end: { line: hLine, character: 8 + String(i).length } },
      children: [],
    });

    const cLine = cppLines.length;
    cppLines.push(`void f_${i}() {}`);
    cppSyms.push({
      name: `f_${i}`,
      detail: "()",
      kind: 11,
      range: { start: { line: cLine, character: 0 }, end: { line: cLine, character: 14 } },
      selectionRange: { start: { line: cLine, character: 5 }, end: { line: cLine, character: 8 + String(i).length } },
      children: [],
    });
  }

  const callerStart = cppLines.length;
  cppLines.push("int run_virtual(Base* b) {");
  const virtualCalls = 36; // > old 32 virtualQueries hard stop
  const virtualRanges = [];
  for (let i = 0; i < virtualCalls; i += 1) {
    const ln = cppLines.length;
    cppLines.push("  b->act();");
    virtualRanges.push({ start: { line: ln, character: 5 }, end: { line: ln, character: 8 } });
  }
  cppLines.push("  return 0;", "}");
  cppSyms.push({
    name: "run_virtual",
    detail: "(Base* b)",
    kind: 11,
    range: { start: { line: callerStart, character: 0 }, end: { line: cppLines.length - 1, character: 1 } },
    selectionRange: { start: { line: callerStart, character: 4 }, end: { line: callerStart, character: 15 } },
    children: [],
  });

  await withTempWorkspace("cl-lim-cpp-a-", { "api.hpp": hppLines.join("\n"), "api.cpp": cppLines.join("\n") }, async (dir) => {
    const runnerItem = {
      name: "run_virtual",
      kind: 11,
      uri: { scheme: "file", fsPath: path.join(dir, "api.cpp") },
      range: cppSyms[cppSyms.length - 1].range,
      selectionRange: cppSyms[cppSyms.length - 1].selectionRange,
    };
    const actImplItem = {
      name: "Impl::act",
      kind: 5,
      uri: { scheme: "file", fsPath: path.join(dir, "api.cpp") },
      range: cppSyms[0].children[0].range,
      selectionRange: cppSyms[0].children[0].selectionRange,
    };
    const { vscode, counts } = createCountingVscode(dir, {
      "vscode.executeDocumentSymbolProvider": (uri, _a2, { normRel }) => (normRel(uri) === "api.hpp" ? hppSyms : cppSyms),
      "vscode.prepareCallHierarchy": (uri, pos, { normRel }) => {
        if (normRel(uri) === "api.cpp" && pos.line === callerStart) return [runnerItem];
        return [{ name: "leaf", kind: 11, uri, range: { start: pos, end: pos }, selectionRange: { start: pos, end: pos } }];
      },
      "vscode.provideOutgoingCalls": (item) => (item === runnerItem ? [{ to: actImplItem, fromRanges: virtualRanges }] : []),
    });
    const g = await analyzeCppWorkspace(dir, ["api.hpp", "api.cpp"], {
      vscode,
      providerRuntime: new ProviderRuntime({ vscode }),
      providerWaitMs: 0,
    });
    assert.equal(counts.prepareCallHierarchy, declCount + 2); // Impl::act + 155 f_i + run_virtual
    // 156 header declarations (act + 155 f_i) + 36 pure-virtual dispatch lookups (> 32)
    assert.equal(counts.definition, declCount + 1 + virtualCalls);
    assert.equal(g.providerNotices.some((n) => /budget/i.test(n.message)), false);

    const capped = createCountingVscode(dir, {
      "vscode.executeDocumentSymbolProvider": (uri, _a2, { normRel }) => (normRel(uri) === "api.hpp" ? hppSyms : cppSyms),
    });
    await analyzeCppWorkspace(dir, ["api.hpp", "api.cpp"], {
      vscode: capped.vscode,
      providerRuntime: new ProviderRuntime({ vscode: capped.vscode }),
      providerWaitMs: 0,
      definitionBudget: 2,
      callHierarchyBudget: 1,
    });
    assert.equal(capped.counts.definition, 2);
    assert.equal(capped.counts.prepareCallHierarchy, 1);

    const zeroed = createCountingVscode(dir, {
      "vscode.executeDocumentSymbolProvider": (uri, _a2, { normRel }) => (normRel(uri) === "api.hpp" ? hppSyms : cppSyms),
    });
    await analyzeCppWorkspace(dir, ["api.hpp", "api.cpp"], {
      vscode: zeroed.vscode,
      providerRuntime: new ProviderRuntime({ vscode: zeroed.vscode }),
      providerWaitMs: 0,
      definitionBudget: 0,
      callHierarchyBudget: 0,
    });
    assert.equal(zeroed.counts.definition, 0);
    assert.equal(zeroed.counts.prepareCallHierarchy, 0);
  });

  // Part B: Fallback global (>32) and per-file (>12) lookup counts
  const makeFallbackFile = (tag, nCalls) => {
    const lines = [`void ${tag}_entry() {`];
    for (let i = 0; i < nCalls; i += 1) lines.push(`  fb_${tag}_${i}();`);
    lines.push("}");
    return lines.join("\n");
  };
  await withTempWorkspace("cl-lim-cpp-fb-", { "a.cpp": makeFallbackFile("a", 20), "b.cpp": makeFallbackFile("b", 20) }, async (dir) => {
    const symFor = (rel) => [{
      name: rel.startsWith("a") ? "a_entry" : "b_entry",
      detail: "()",
      kind: 11,
      range: { start: { line: 0, character: 0 }, end: { line: 21, character: 1 } },
      selectionRange: { start: { line: 0, character: 5 }, end: { line: 0, character: 12 } },
      children: [],
    }];
    const { vscode, counts } = createCountingVscode(dir, {
      "vscode.executeDocumentSymbolProvider": (uri, _a2, { normRel }) => symFor(normRel(uri)),
    });
    const g = await analyzeCppWorkspace(dir, ["a.cpp", "b.cpp"], {
      vscode,
      providerRuntime: new ProviderRuntime({ vscode }),
      providerWaitMs: 0,
    });
    assert.equal(counts.definition, 40); // 20 per file (>12) and 40 total (>32)
    assert.equal(g.providerNotices.some((n) => /fallback budget|fallback cap/i.test(n.message)), false);

    const capped = createCountingVscode(dir, {
      "vscode.executeDocumentSymbolProvider": (uri, _a2, { normRel }) => symFor(normRel(uri)),
    });
    const gCap = await analyzeCppWorkspace(dir, ["a.cpp", "b.cpp"], {
      vscode: capped.vscode,
      providerRuntime: new ProviderRuntime({ vscode: capped.vscode }),
      providerWaitMs: 0,
      fallbackDefBudget: 10,
      fallbackPerFileCap: 2,
    });
    assert.equal(capped.counts.definition, 4);
    assert.ok(gCap.providerNotices.some((n) => n.message.includes("per-file definition fallback cap (2/file")));

    const zeroed = createCountingVscode(dir, {
      "vscode.executeDocumentSymbolProvider": (uri, _a2, { normRel }) => symFor(normRel(uri)),
    });
    await analyzeCppWorkspace(dir, ["a.cpp", "b.cpp"], {
      vscode: zeroed.vscode,
      providerRuntime: new ProviderRuntime({ vscode: zeroed.vscode }),
      providerWaitMs: 0,
      fallbackDefBudget: 0,
      fallbackPerFileCap: 0,
    });
    assert.equal(zeroed.counts.definition, 0);
  });
});

test("provider lookup limits: Web analyzer default webProviderFileBudget exceeds old 120 cap across HTML+CSS and retains explicit caps including zero", async () => {
  const htmlFiles = [];
  const cssFiles = [];
  const files = {};
  for (let i = 0; i < 65; i += 1) {
    const h = `pages/p_${i}.html`;
    const c = `styles/s_${i}.css`;
    htmlFiles.push(h);
    cssFiles.push(c);
    files[h] = `<html><body><div class="c_${i}">hi</div></body></html>\n`;
    files[c] = `.c_${i} { color: red; }\n`;
  }

  await withTempWorkspace("cl-lim-web-", files, async (dir) => {
    const sym = [{ name: "root", kind: 4, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, children: [] }];
    const { vscode, counts } = createCountingVscode(dir, {
      "vscode.executeDocumentSymbolProvider": () => sym,
      "vscode.executeLinkProvider": () => [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, target: null }],
    });
    const g = await analyzeWebWorkspace(dir, htmlFiles, cssFiles, {
      vscode,
      providerRuntime: new ProviderRuntime({ vscode }),
    });
    assert.equal(counts.documentSymbol, 130);
    assert.equal(counts.documentLink, 130);
    assert.equal(g.webStatus.htmlProviderSymbolsFiles, 65);
    assert.equal(g.webStatus.cssProviderSymbolsFiles, 65);

    const capped = createCountingVscode(dir, { "vscode.executeDocumentSymbolProvider": () => sym });
    await analyzeWebWorkspace(dir, htmlFiles, cssFiles, {
      vscode: capped.vscode,
      providerRuntime: new ProviderRuntime({ vscode: capped.vscode }),
      webProviderFileBudget: 5,
    });
    assert.equal(capped.counts.documentSymbol, 5);
    assert.equal(capped.counts.documentLink, 5);

    const zeroed = createCountingVscode(dir, { "vscode.executeDocumentSymbolProvider": () => sym });
    await analyzeWebWorkspace(dir, htmlFiles, cssFiles, {
      vscode: zeroed.vscode,
      providerRuntime: new ProviderRuntime({ vscode: zeroed.vscode }),
      webProviderFileBudget: 0,
    });
    assert.equal(zeroed.counts.documentSymbol, 0);
    assert.equal(zeroed.counts.documentLink, 0);
  });
});
