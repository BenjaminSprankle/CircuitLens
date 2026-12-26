const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { discoverWorkspaceFiles } = require("../src/languageRouter");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFiles(root, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function createFakeCppProvider(root, opts = {}) {
  const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
  const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
  const TOKEN = Symbol("CallHierarchyItem");
  class FakeCallItem {
    constructor(name, kind, uri, range, selectionRange) {
      this[TOKEN] = true;
      this.name = name;
      this.kind = kind;
      this.uri = uri;
      this.range = range;
      this.selectionRange = selectionRange;
    }
  }
  const SK = { Namespace: 2, Class: 4, Method: 5, Function: 11 };
  const byRel = (rel) => mkUri(path.join(root, rel));
  const normRel = (uri) => path.relative(root, uri.fsPath).split(path.sep).join("/");

  const engineItem = new FakeCallItem("engine_step(int)", SK.Function, byRel("cpp/engine.cpp"), mkRange(3, 0, 12, 1), mkRange(3, 4, 3, 15));
  const mainItem = new FakeCallItem("main()", SK.Function, byRel("cpp/main.cpp"), mkRange(3, 0, 10, 1), mkRange(3, 4, 3, 8));
  const stdCout = new FakeCallItem("std::operator<<", SK.Function, mkUri("C:\\MSVC\\include\\ostream"), mkRange(1, 0, 1, 10), mkRange(1, 0, 1, 10));
  const dlSymItem = new FakeCallItem("dlsym", SK.Function, mkUri("/usr/include/dlfcn.h"), mkRange(1, 0, 1, 10), mkRange(1, 0, 1, 10));
  const unresTarget = new FakeCallItem("dispatch_dynamic", SK.Function, byRel("cpp/engine.cpp"), mkRange(0, 0, 0, 1), mkRange(0, 0, 0, 1));

  const symbolsByRel = {
    "cpp/engine.hpp": [
      { name: "engine_step", detail: "(int x)", kind: SK.Function, range: mkRange(1, 0, 1, 20), selectionRange: mkRange(1, 4, 1, 15), children: [] },
    ],
    "cpp/engine.cpp": [
      { name: "engine_step", detail: "(int x)", kind: SK.Function, range: mkRange(3, 0, 12, 1), selectionRange: mkRange(3, 4, 3, 15), children: [] },
    ],
    "cpp/main.cpp": [
      { name: "main", detail: "()", kind: SK.Function, range: mkRange(3, 0, 10, 1), selectionRange: mkRange(3, 4, 3, 8), children: [] },
    ],
  };

  return {
    SymbolKind: SK,
    Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    Uri: { file: mkUri },
    extensions: { getExtension: (id) => (opts.unavailable ? undefined : id === "ms-vscode.cpptools" ? { isActive: true } : undefined) },
    workspace: { isTrusted: !opts.untrusted, textDocuments: [] },
    commands: {
      executeCommand: async (cmd, arg1, arg2) => {
        if (opts.throwError) throw new Error("Simulated C++ provider crash");
        if (opts.unavailable || opts.untrusted) return [];
        if (cmd === "vscode.executeDocumentSymbolProvider") return symbolsByRel[normRel(arg1)] || [];
        if (cmd === "vscode.executeDefinitionProvider" && normRel(arg1) === "cpp/engine.hpp") {
          return [{ targetUri: byRel("cpp/engine.cpp"), targetRange: mkRange(3, 0, 12, 1), targetSelectionRange: mkRange(3, 4, 3, 15) }];
        }
        if (cmd === "vscode.prepareCallHierarchy") {
          const rel = normRel(arg1);
          if (rel === "cpp/engine.cpp" && arg2.line === 3) return [engineItem];
          if (rel === "cpp/main.cpp" && arg2.line === 3) return [mainItem];
        }
        if (cmd === "vscode.provideOutgoingCalls") {
          if (!arg1 || !arg1[TOKEN]) throw new Error("Lost CallHierarchyItem identity");
          if (arg1 === mainItem) {
            return [
              { to: engineItem, fromRanges: [mkRange(5, 13, 5, 24)] },
              { to: stdCout, fromRanges: [mkRange(6, 4, 6, 13)] },
            ];
          }
          if (arg1 === engineItem) {
            return [
              { to: unresTarget, fromRanges: [mkRange(5, 8, 5, 24), mkRange(7, 8, 7, 24)] },
              { to: dlSymItem, fromRanges: [mkRange(9, 14, 9, 19)] },
            ];
          }
        }
        return [];
      },
    },
  };
}

test("mixed Python + C++ unifies regardless of active file, keeps distinct IDs, respects cancellation, and survives single-analyzer failure", async () => {
  const dir = makeTempDir("cl-v10-mixed-");
  try {
    writeFiles(dir, {
      "cpp/engine.hpp": "#pragma once\nint engine_step(int x);\n",
      "cpp/engine.cpp": [
        '#include "engine.hpp"',
        '#include "missing_local.hpp"',
        "// fake_comment_call(123);",
        "int engine_step(int x) {",
        "    if (x > 0) {",
        "        dispatch_dynamic(x);",
        "    } else {",
        "        dispatch_dynamic(-x);",
        "    }",
        "    void* p = dlsym(nullptr, \"sym\");",
        "    return x;",
        "}",
      ].join("\n"),
      "cpp/main.cpp": [
        '#include "engine.hpp"',
        "#include <iostream>",
        "",
        "int main() {",
        "    int v = engine_step(3);",
        "    std::cout << v;",
        "    return 0;",
        "}",
      ].join("\n"),
      "py/app.py": [
        "from py.helper import compute",
        "def run_app(cb):",
        "    a = compute(5)",
        "    return cb(a)",
        "if __name__ == '__main__':",
        "    run_app(compute)",
      ].join("\n"),
      "py/helper.py": [
        "def compute(n):",
        "    return n + 1",
      ].join("\n"),
    });

    // 1. Discover regardless of active file (no active, .py active, .cpp active, .h active)
    for (const activeRel of [null, "py/app.py", "cpp/main.cpp", "cpp/engine.hpp"]) {
      const disc = discoverWorkspaceFiles(dir, { activeFileRel: activeRel });
      assert.equal(disc.mode, "mixed");
      assert.deepEqual(disc.languages, ["python", "cpp"]);
    }

    // 2. Unified mixed graph
    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: createFakeCppProvider(dir),
      activeFileRel: "cpp/main.cpp",
    });
    assert.deepEqual(graph.languages, ["python", "cpp"]);
    assert.equal(graph.analysisMode, "mixed");
    assert.equal(graph.executedTargetCode, false);

    // Distinct stable IDs for all files & definitions
    const fileIds = graph.files.map((f) => f.id);
    assert.equal(new Set(fileIds).size, 5);
    const defIds = graph.hierarchy.definitions.map((d) => d.id);
    assert.equal(new Set(defIds).size, defIds.length);
    assert.ok(graph.hierarchy.entrySeeds.some((s) => s.file === "py/app.py"));
    assert.ok(graph.hierarchy.entrySeeds.some((s) => s.file === "cpp/main.cpp"));

    // No cross-language links invented between unrelated py/app.py and cpp/engine.cpp
    assert.equal(
      graph.workspaceEdges.some((e) => e.source.startsWith("py/") && e.target.startsWith("cpp/")),
      false
    );

    // C++ multi-range + dynamic dlsym unknownCalls extracted, excluding #include and std::cout
    const engineFile = graph.files.find((f) => f.id === "cpp/engine.cpp");
    assert.equal(engineFile.unknownCalls.length, 3, "2 branch calls to dispatch_dynamic + 1 dlsym");
    assert.deepEqual(engineFile.unknownCalls.map((u) => u.line).sort((a, b) => a - b), [6, 8, 10]);
    const cppMain = graph.files.find((f) => f.id === "cpp/main.cpp");
    assert.equal(cppMain.unknownCalls.length, 0, "std::cout and resolved engine_step must not be unknown");

    // 3. Partial failure: Python executable fails -> C++ still works with clear notice
    const cppSurvives = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: createFakeCppProvider(dir),
      pythonPath: process.execPath,
    });
    assert.deepEqual(cppSurvives.languages, ["cpp"]);
    assert.ok(cppSurvives.files.some((f) => f.id === "cpp/main.cpp"));
    assert.ok(cppSurvives.providerNotices.some((n) => n.language === "python" && n.state === "error"));

    // 4a. Graceful C++ provider command failure -> Python + C++ #include fallback still works with notice
    const cppCommandFallback = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: createFakeCppProvider(dir, { throwError: true }),
    });
    assert.deepEqual(cppCommandFallback.languages, ["python", "cpp"]);
    assert.ok(cppCommandFallback.files.some((f) => f.id === "py/app.py"));
    assert.ok(cppCommandFallback.files.some((f) => f.id === "cpp/main.cpp"));
    assert.ok(cppCommandFallback.providerNotices.some((n) => n.language === "cpp"));

    // 4b. Partial failure: C++ analyzer rejects fatally -> Python still works with clear notice
    const brokenCppVscode = {
      get extensions() {
        throw new Error("Simulated C++ host crash");
      },
    };
    const pySurvives = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: brokenCppVscode,
    });
    assert.deepEqual(pySurvives.languages, ["python"]);
    assert.ok(pySurvives.files.some((f) => f.id === "py/app.py"));
    assert.ok(pySurvives.providerNotices.some((n) => n.language === "cpp" && n.state === "error"));

    // 5. Cancellation respected
    await assert.rejects(
      () =>
        analyzeWorkspace(dir, {
          extensionRoot: EXTENSION_ROOT,
          vscode: createFakeCppProvider(dir),
          shouldCancel: () => true,
        }),
      /Scan cancelled/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evidence-only cross-language binding: refuses bare-name/artifact/declaration/comment/string/shadowed/ambiguous guesses and reconciles callable/dataFlow sites", async () => {
  const dir = makeTempDir("cl-v10-evidence-");
  try {
    writeFiles(dir, {
      "native/verified_ext.cpp": [
        "int cpp_impl(int x) { return x * 2; }",
        "int overload_fn(int x) { return x; }",
        "double overload_fn(double x) { return x; }",
        "namespace hidden_ns { int ns_only_fn(int x) { return x + 9; } }",
        "extern \"C\" int c_abi_decl(int x);",
        "// PYBIND11_MODULE(commented_mod, m) { m.def(\"run\", &cpp_impl); }",
        "const char* doc_str = \"PYBIND11_MODULE(str_mod, m) { m.def(\\\"run\\\", &cpp_impl); }\";",
        "PYBIND11_MODULE(verified_ext, m) {",
        "    const char* inner_s = \"m.def(\\\"fake_sym\\\", &cpp_impl);\";",
        "    m.def(\"step\", &cpp_impl);",
        "    m.def(\"ov\", &overload_fn);",
        "    m.def(\"ns_go\", &ns_only_fn);",
        "}",
      ].join("\n"),
      "native/dup_a.cpp": "int dup_fn() { return 1; }\nPYBIND11_MODULE(ambig_ext, m) { m.def(\"go\", &dup_fn); }\n",
      "native/dup_b.cpp": "int dup_fn2() { return 2; }\nPYBIND11_MODULE(ambig_ext, m) { m.def(\"go\", &dup_fn2); }\n",
      "py/import_only.py": "import verified_ext\n",
      "py/caller.py": [
        "import ctypes",
        "import verified_ext",
        "import ambig_ext",
        "import str_mod",
        "",
        "def cpp_impl(x):",
        "    return x",
        "",
        "def run_verified_only(x):",
        "    out = verified_ext.step(x)",
        "    if x > 0:",
        "        return verified_ext.step(out)",
        "    return out",
        "",
        "def run_shadowed(verified_ext, step):",
        "    a = verified_ext.step(1)",
        "    b = step(2)",
        "    return a + b",
        "",
        "def run_all(x):",
        "    lib = ctypes.CDLL(\"verified_ext.dll\")",
        "    a = lib.cpp_impl(x)",
        "    b = verified_ext.step(x)",
        "    c = verified_ext.not_bound(x)",
        "    d = ambig_ext.go(x)",
        "    e = verified_ext.ov(x)",
        "    f = verified_ext.ns_go(x)",
        "    g = verified_ext.fake_sym(x)",
        "    h = str_mod.run(x)",
        "    s = \"verified_ext.step(999)\"",
        "    local_val = cpp_impl(x)",
        "    return a + b + c + d + e + f + g + h + local_val",
      ].join("\n"),
    });

    const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const SK = { Function: 11, Namespace: 2 };
    const normRel = (uri) => path.relative(dir, uri.fsPath).split(path.sep).join("/");
    const fakeVscode = {
      SymbolKind: SK,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: mkUri },
      extensions: { getExtension: () => ({ isActive: true }) },
      workspace: { isTrusted: true, textDocuments: [] },
      commands: {
        executeCommand: async (cmd, arg1) => {
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            const rel = normRel(arg1);
            if (rel === "native/verified_ext.cpp") {
              return [
                { name: "cpp_impl", detail: "(int x)", kind: SK.Function, range: mkRange(0, 0, 0, 38), selectionRange: mkRange(0, 4, 0, 12), children: [] },
                { name: "overload_fn", detail: "(int x)", kind: SK.Function, range: mkRange(1, 0, 1, 40), selectionRange: mkRange(1, 4, 1, 15), children: [] },
                { name: "overload_fn", detail: "(double x)", kind: SK.Function, range: mkRange(2, 0, 2, 46), selectionRange: mkRange(2, 7, 2, 18), children: [] },
                {
                  name: "hidden_ns",
                  detail: "",
                  kind: SK.Namespace,
                  range: mkRange(3, 0, 3, 62),
                  selectionRange: mkRange(3, 10, 3, 19),
                  children: [
                    { name: "ns_only_fn", detail: "(int x)", kind: SK.Function, range: mkRange(3, 22, 3, 60), selectionRange: mkRange(3, 26, 3, 36), children: [] },
                  ],
                },
                { name: "c_abi_decl", detail: "(int x)", kind: SK.Function, range: mkRange(4, 0, 4, 35), selectionRange: mkRange(4, 15, 4, 25), children: [] },
              ];
            }
            if (rel === "native/dup_a.cpp") {
              return [{ name: "dup_fn", detail: "()", kind: SK.Function, range: mkRange(0, 0, 0, 27), selectionRange: mkRange(0, 4, 0, 10), children: [] }];
            }
            if (rel === "native/dup_b.cpp") {
              return [{ name: "dup_fn2", detail: "()", kind: SK.Function, range: mkRange(0, 0, 0, 28), selectionRange: mkRange(0, 4, 0, 11), children: [] }];
            }
          }
          return [];
        },
      },
    };

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: fakeVscode });

    // Import-only must show import/binding relationship, NEVER claim "call"
    assert.ok(graph.workspaceEdges.some((e) => e.source === "py/import_only.py" && e.target === "native/verified_ext.cpp" && e.kind === "import"));
    assert.equal(
      graph.workspaceEdges.some((e) => e.source === "py/import_only.py" && e.kind === "call"),
      false,
      "Import-only must not claim invocation"
    );

    // Caller gets verified call edge ONLY for verified_ext.step(x) -> native/verified_ext.cpp (cpp_impl)
    const callerCallEdge = graph.workspaceEdges.find(
      (e) => e.source === "py/caller.py" && e.target === "native/verified_ext.cpp" && e.kind === "call"
    );
    assert.ok(callerCallEdge);
    assert.ok(callerCallEdge.symbols.every((s) => s.startsWith("step -> cpp_impl")));

    // Non-call string PYBIND11_MODULE(str_mod, ...) must NEVER link
    assert.equal(
      graph.workspaceEdges.some((e) => (e.symbols || []).some((s) => s.includes("str_mod"))),
      false,
      "String literal PYBIND11_MODULE must not create a link"
    );

    // Ambiguous module must NEVER link
    assert.equal(
      graph.workspaceEdges.some((e) => e.target === "native/dup_a.cpp" || e.target === "native/dup_b.cpp"),
      false,
      "Ambiguous PYBIND11_MODULE must not link"
    );

    // ctypes.CDLL, unbound, ambig, overloaded same-file, unrelated namespaced short name, inner string def, and shadowed param stay unknown
    const callerFile = graph.files.find((f) => f.id === "py/caller.py");
    const ukExprs = callerFile.unknownCalls.map((u) => u.expression);
    assert.ok(ukExprs.some((s) => s.includes("lib.cpp_impl")), "ctypes CDLL call must stay unknown");
    assert.ok(ukExprs.some((s) => s.includes("verified_ext.not_bound")), "unbound symbol on pybind module must stay unknown");
    assert.ok(ukExprs.some((s) => s.includes("ambig_ext.go")), "ambiguous module call must stay unknown");
    assert.ok(ukExprs.some((s) => s.includes("verified_ext.ov")), "overloaded native target must not use same-file tie-break");
    assert.ok(ukExprs.some((s) => s.includes("verified_ext.ns_go")), "unrelated namespaced def must not match unqualified short name");
    assert.ok(ukExprs.some((s) => s.includes("verified_ext.fake_sym")), "inner string m.def must not link");
    assert.ok(ukExprs.some((s) => s.includes("str_mod.run")), "non-call string module must not link");
    assert.ok(callerFile.unknownCalls.some((u) => u.ownerName && u.ownerName.includes("run_shadowed") && u.expression.includes("verified_ext.step")), "shadowed parameter verified_ext must stay unknown");
    assert.ok(!callerFile.unknownCalls.some((u) => u.ownerName && !u.ownerName.includes("run_shadowed") && u.expression.includes("verified_ext.step")), "verified bound call must be resolved, not unknown");

    // Reconciled callable steps & limits.unresolvedCount (including nested branch steps) without affecting shadowed/other callables
    const fnVerifiedOnly = callerFile.callables.find((c) => c.name === "run_verified_only");
    assert.equal(fnVerifiedOnly.limits.unresolvedCount || 0, 0, "run_verified_only unresolvedCount must reconcile to 0");
    assert.equal(fnVerifiedOnly.steps[0].call.status, "resolved");
    assert.equal(fnVerifiedOnly.steps[0].call.targetFile, "native/verified_ext.cpp");
    assert.equal(fnVerifiedOnly.steps[0].call.isCrossLanguage, true);
    assert.equal(fnVerifiedOnly.steps[1].thenSteps[0].call.status, "resolved");

    const fnShadowed = callerFile.callables.find((c) => c.name === "run_shadowed");
    assert.ok(fnShadowed.steps[0].call.status !== "resolved", "shadowed verified_ext.step must remain unresolved");

    const fnRunAll = callerFile.callables.find((c) => c.name === "run_all");
    const stepCallInRunAll = fnRunAll.steps.find((s) => s.target === "b");
    assert.equal(stepCallInRunAll.call.status, "resolved");
    assert.equal(fnRunAll.limits.unresolvedCount, 7, "only genuinely unresolved calls (a, c, d, e, f, g, h) remain unresolved in run_all");

    // Reconciled dataFlow nodes & edges (no longer unknown_boundary/unresolved, yet never claiming to trace inside native body)
    const dfNodesInVerified = (graph.dataFlow?.nodes || []).filter((n) => n.file === "py/caller.py" && n.scope === "run_verified_only" && n.symbol === "verified_ext.step()");
    assert.equal(dfNodesInVerified.length, 2);
    for (const dn of dfNodesInVerified) {
      assert.equal(dn.kind, "call_result");
      assert.equal(dn.certainty, "inferred");
      assert.equal(dn.boundaryKind, undefined);
      assert.match(dn.evidence, /native body not traced/i);
    }
    const dfNodesShadowed = (graph.dataFlow?.nodes || []).filter((n) => n.file === "py/caller.py" && n.scope === "run_shadowed" && n.symbol === "verified_ext.step()");
    assert.equal(dfNodesShadowed.length, 1);
    assert.equal(dfNodesShadowed[0].kind, "unknown_boundary");
    assert.equal(dfNodesShadowed[0].boundaryKind, "unresolved");

    // Reconciled hierarchy.definitions[].steps (direct & nested branch steps resolved; shadowed & genuinely unknown remain unresolved)
    const hVerified = (graph.hierarchy?.definitions || []).find((d) => d.file === "py/caller.py" && d.name === "run_verified_only");
    assert.ok(hVerified);
    assert.equal(hVerified.steps[0].status, "resolved");
    assert.equal(hVerified.steps[0].targetFile, "native/verified_ext.cpp");
    assert.ok(hVerified.steps[0].targetDefId);
    assert.equal(hVerified.steps[0].targetLine, 1);
    assert.equal(hVerified.steps[0].isCrossLanguage, true);
    assert.equal(hVerified.steps[1].branches[0].steps[0].status, "resolved");
    assert.equal(hVerified.steps[1].branches[0].steps[0].targetDefId, hVerified.steps[0].targetDefId);

    const hRunAll = (graph.hierarchy?.definitions || []).find((d) => d.file === "py/caller.py" && d.name === "run_all");
    const hBoundStep = hRunAll.steps.find((s) => s.kind === "call" && s.label === "verified_ext.step");
    const hNotBound = hRunAll.steps.find((s) => s.kind === "call" && s.label === "verified_ext.not_bound");
    assert.equal(hBoundStep.status, "resolved");
    assert.equal(hNotBound.status, "unresolved");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Python unknownCalls extraction covers nested calls, branches, foreign handles, and excludes builtins/imports/comments/TYPE_CHECKING", async () => {
  const dir = makeTempDir("cl-v10-py-uk-");
  try {
    writeFiles(dir, {
      "pkg.py": [
        "from typing import TYPE_CHECKING",
        "import missing_third_party",
        "import json",
        "from ctypes import CDLL",
        "",
        "if TYPE_CHECKING:",
        "    type_only_call()",
        "",
        "# comment_fake_call()",
        "TEXT_SAMPLE = 'string_fake_call()'",
        "",
        "class Worker:",
        "    def known(self):",
        "        return len([1, 2])",
        "    def work(self, flag, cb, tbl):",
        "        self.known()",
        "        self.missing_method()",
        "        if flag:",
        "            val = missing_third_party.fetch(unknown_inner())",
        "        else:",
        "            val = cb(tbl['k'](1))",
        "        lib = CDLL('ext.dll')",
        "        out = lib.foreign_entry(val)",
        "        return '\\n'.join([str(out), json.dumps({})])",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, mode: "full" });
    const f = graph.files.find((x) => x.id === "pkg.py");
    const exprs = f.unknownCalls.map((u) => u.expression);

    assert.ok(exprs.some((e) => e.includes("self.missing_method")));
    assert.ok(exprs.some((e) => e.includes("missing_third_party.fetch")));
    assert.ok(exprs.some((e) => e.includes("unknown_inner")));
    assert.ok(exprs.some((e) => e.includes("cb(")));
    assert.ok(exprs.some((e) => e.includes("tbl['k']")));
    assert.ok(exprs.some((e) => e.includes("lib.foreign_entry")));

    // Negatives excluded
    assert.ok(!exprs.some((e) => e.includes("type_only_call")));
    assert.ok(!exprs.some((e) => e.includes("comment_fake_call")));
    assert.ok(!exprs.some((e) => e.includes("string_fake_call")));
    assert.ok(!exprs.some((e) => e.includes("self.known")));
    assert.ok(!exprs.some((e) => e.includes("len(")));
    assert.ok(!exprs.some((e) => e.includes("json.dumps")));
    assert.ok(!exprs.some((e) => e.includes("join(")));

    // Exact ownerId maps to Class chip at internal scale while ownerCallableId keeps Worker.work
    const missingMethodUk = f.unknownCalls.find((u) => u.expression.includes("self.missing_method"));
    assert.equal(missingMethodUk.ownerId, "cls:pkg.py:Worker");
    assert.equal(missingMethodUk.line, 17);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "real headless Edge: Detailed white '?' unknown wires (workspace + internal), Simple hiding + source colors, click->Open Code, overlap, filter, language badges/filters, and escaping",
  { skip: !fs.existsSync(EDGE_PATH) ? "Microsoft Edge not installed" : false },
  async () => {
    const dir = makeTempDir("cl-v10-edge-");
    const edgeDir = makeTempDir("cl-v10-edge-prof-");
    try {
      writeFiles(dir, {
        "cpp/main.cpp": [
          '#include "worker.hpp"',
          '#include <iostream>',
          "int main() {",
          "    std::cout << 1;",
          "    return run_job(5);",
          "}",
        ].join("\n"),
        "cpp/worker.hpp": "#pragma once\nint run_job(int x);\n",
        "cpp/worker.cpp": [
          '#include "worker.hpp"',
          "int run_job(int x) {",
          "    return unknown_cpp_target(x);",
          "}",
        ].join("\n"),
        "py/app.py": [
          "import foreign_pkg",
          "def alpha():",
          "    return foreign_pkg.invoke_x(1)",
          "def beta(cb):",
          "    return cb('<script>alert(1)</script>')",
          "if __name__ == '__main__':",
          "    alpha()",
        ].join("\n"),
      });

      const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
      const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
      const SK = { Function: 11 };
      const TOKEN = Symbol("CallHierarchyItem");
      class FakeCallItem {
        constructor(name, kind, uri, range, selectionRange) {
          this[TOKEN] = true;
          this.name = name;
          this.kind = kind;
          this.uri = uri;
          this.range = range;
          this.selectionRange = selectionRange;
        }
      }
      const normRel = (uri) => path.relative(dir, uri.fsPath).split(path.sep).join("/");
      const mainItem = new FakeCallItem("main()", SK.Function, mkUri(path.join(dir, "cpp/main.cpp")), mkRange(2, 0, 5, 1), mkRange(2, 4, 2, 8));
      const runJobItem = new FakeCallItem("run_job(int)", SK.Function, mkUri(path.join(dir, "cpp/worker.cpp")), mkRange(1, 0, 3, 1), mkRange(1, 4, 1, 11));
      const unresCppItem = new FakeCallItem("unknown_cpp_target", SK.Function, mkUri(path.join(dir, "cpp/worker.cpp")), mkRange(0, 0, 0, 1), mkRange(0, 0, 0, 1));
      const stdCout = new FakeCallItem("std::operator<<", SK.Function, mkUri("C:\\MSVC\\include\\ostream"), mkRange(1, 0, 1, 10), mkRange(1, 0, 1, 10));

      const fakeVscode = {
        SymbolKind: SK,
        Position: class { constructor(l, c) { this.line = l; this.character = c; } },
        Uri: { file: mkUri },
        extensions: { getExtension: () => ({ isActive: true }) },
        workspace: { isTrusted: true, textDocuments: [] },
        commands: {
          executeCommand: async (cmd, arg1) => {
            if (cmd === "vscode.executeDocumentSymbolProvider") {
              const rel = normRel(arg1);
              if (rel === "cpp/main.cpp") return [{ name: "main", detail: "()", kind: SK.Function, range: mkRange(2, 0, 5, 1), selectionRange: mkRange(2, 4, 2, 8), children: [] }];
              if (rel === "cpp/worker.hpp") return [{ name: "run_job", detail: "(int x)", kind: SK.Function, range: mkRange(1, 0, 1, 18), selectionRange: mkRange(1, 4, 1, 11), children: [] }];
              if (rel === "cpp/worker.cpp") return [{ name: "run_job", detail: "(int x)", kind: SK.Function, range: mkRange(1, 0, 3, 1), selectionRange: mkRange(1, 4, 1, 11), children: [] }];
            }
            if (cmd === "vscode.executeDefinitionProvider" && normRel(arg1) === "cpp/worker.hpp") {
              return [{ targetUri: mkUri(path.join(dir, "cpp/worker.cpp")), targetRange: mkRange(1, 0, 3, 1), targetSelectionRange: mkRange(1, 4, 1, 11) }];
            }
            if (cmd === "vscode.prepareCallHierarchy") {
              const rel = normRel(arg1);
              if (rel === "cpp/main.cpp") return [mainItem];
              if (rel === "cpp/worker.cpp") return [runJobItem];
            }
            if (cmd === "vscode.provideOutgoingCalls") {
              if (arg1 === mainItem) return [{ to: runJobItem, fromRanges: [mkRange(4, 11, 4, 18)] }, { to: stdCout, fromRanges: [mkRange(3, 4, 3, 13)] }];
              if (arg1 === runJobItem) return [{ to: unresCppItem, fromRanges: [mkRange(2, 11, 2, 29)] }];
            }
            return [];
          },
        },
      };

      const graph = await analyzeWorkspace(dir, { extensionRoot: EXTENSION_ROOT, vscode: fakeVscode });
      // Add a live VS Code Problem on py/app.py to verify red diagnostic wire + white unknown wire coexistence without overlap
      graph.diagnostics = [
        {
          id: "diag:editor:py/app.py:2:1:test",
          file: "py/app.py",
          line: 2,
          column: 1,
          severity: "error",
          originKind: "editor",
          source: "Pylance",
          code: "E999",
          symbol: "app_err",
          message: "Reported editor problem",
          origin: { type: "function", id: "fn:py/app.py:alpha", chipId: "fn:py/app.py:alpha", name: "alpha", line: 2 },
        },
      ];
      graph.files.find((f) => f.id === "py/app.py").diagnostics = graph.diagnostics;

      const navWs = new NavigationState(graph);
      const navPy = new NavigationState(graph);
      navPy.openFile("py/app.py");

      const nonce = "v10edgenonce";
      const mediaUri = (name) => pathToFileURL(path.join(EXTENSION_ROOT, "media", name)).href;
      let html = buildWebviewHtml({
        cspSource: "file:",
        styleUri: mediaUri("circuit.css"),
        layoutUri: mediaUri("layout.js"),
        traceUri: mediaUri("dataflowTrace.js"),
        presentationUri: mediaUri("presentation.js"),
        scriptUri: mediaUri("circuit.js"),
        nonce,
      });

      const escJson = (obj) => JSON.stringify(obj).replace(/</g, "\\u003c");
      const initPayload = {
        type: "graphData",
        experienceLevel: "developer",
        wireMode: "simple",
        graph,
        navigation: navWs.getSnapshot(),
        walkthrough: buildWalkthrough(graph, { mode: "quick", level: "developer" }),
      };
      const pyFilePayload = {
        type: "navigationUpdate",
        navigation: navPy.getSnapshot(),
        fileWalkthrough: buildFileWalkthrough(graph.files.find((f) => f.id === "py/app.py"), null, { level: "developer", graph }),
      };
      const wsNavPayload = {
        type: "navigationUpdate",
        navigation: navWs.getSnapshot(),
        walkthrough: initPayload.walkthrough,
      };

      html = html.replace(
        `<script nonce="${nonce}"`,
        `<script nonce="${nonce}">
window.__posted = [];
window.acquireVsCodeApi = function() {
  var st = null;
  return { postMessage: function(m) { window.__posted.push(m); }, getState: function() { return st; }, setState: function(n) { st = n; } };
};
</script>
<script nonce="${nonce}"`
      );
      html = html.replace("</body>", `<script nonce="${nonce}">
window.addEventListener("load", () => setTimeout(() => {
  const clickEl = (el) => { if (el) el.click ? el.click() : el.dispatchEvent(new MouseEvent("click", { bubbles: true })); };
  const svg = document.getElementById("circuit-svg");
  const out = {};

  // 1. Simple mode initial: no white unknown wires, legend hidden, language badges & filter bar visible
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(initPayload)} }));
  out.simpleUnknownWires = svg.querySelectorAll(".unknown-wire-group").length;
  out.simpleLegendDisplay = getComputedStyle(document.querySelector(".legend")).display;
  out.simpleDiagWires = svg.querySelectorAll(".dangling-wire-group").length;
  out.langBadgesOnChips = svg.querySelectorAll(".chip-lang-pill").length;
  out.langFilterVisible = !document.getElementById("lang-filter-bar").classList.contains("hidden");
  const simpleBar = svg.querySelector(".chip-group[data-node-id='cpp/main.cpp'] .chip-accent-bar");
  out.simpleCppColor = simpleBar ? getComputedStyle(simpleBar).fill : "";

  // 2. Switch to Detailed mode -> white '?' wires appear for py/app.py and cpp/worker.cpp (NOT cpp/main.cpp!)
  clickEl(document.getElementById("btn-wire-mode"));
  const ukWires = Array.from(svg.querySelectorAll(".unknown-wire-group"));
  out.detailedUnknownWires = ukWires.length;
  out.detailedLegendDisplay = getComputedStyle(document.querySelector(".legend")).display;
  out.detailedLegendHasUnknown = document.querySelector(".legend-unknown-call")?.textContent || "";
  out.detailedAnchors = ukWires.map((w) => w.getAttribute("data-anchor-id")).sort();
  out.whiteWireStyles = ukWires.map((w) => {
    const p = w.querySelector(".unknown-wire-path");
    const q = w.querySelector(".unknown-wire-q-text");
    return {
      stroke: getComputedStyle(p).stroke,
      markerEnd: p.getAttribute("marker-end"),
      qText: q ? q.textContent : "",
      qFill: q ? getComputedStyle(q).fill : "",
    };
  });

  // Check zero overlap between white '?' badges, red diag badges, and chips
  const boxes = [
    ...Array.from(svg.querySelectorAll(".chip-group")).map((c) => c.getBoundingClientRect()),
    ...Array.from(svg.querySelectorAll(".dangling-wire-badge-bg")).map((b) => b.getBoundingClientRect()),
    ...Array.from(svg.querySelectorAll(".unknown-wire-badge-bg")).map((b) => b.getBoundingClientRect()),
  ];
  let overlaps = 0;
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i], b = boxes[j];
      if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) overlaps += 1;
    }
  }
  out.wsOverlaps = overlaps;

  // Click '?' text directly -> opens Inspector with source call expression, file, 1-based line, Open Code jump
  const betaWire = ukWires.find((w) => (w.textContent || "").includes("cb") || (w.querySelector("title")?.textContent || "").includes("cb("));
  if (betaWire) {
    clickEl(betaWire.querySelector(".unknown-wire-q-text"));
  }
  out.inspectorOpen = !document.getElementById("inspector").classList.contains("closed");
  out.inspectorTitle = document.getElementById("inspector-title").textContent;
  out.inspectorBodyText = document.getElementById("inspector-body").textContent;
  out.scriptEscaped = document.querySelectorAll("#inspector-body script").length === 0;
  clickEl(document.getElementById("btn-open-source"));
  out.openSourceMsg = window.__posted.find((m) => m.type === "openSource") || null;

  // Toggle unknownCall filter off then back on
  const ukFilterCb = document.querySelector("[data-filter='unknownCall']");
  ukFilterCb.checked = false;
  ukFilterCb.dispatchEvent(new Event("change", { bubbles: true }));
  out.filteredOffCount = svg.querySelectorAll(".unknown-wire-group").length;
  ukFilterCb.checked = true;
  ukFilterCb.dispatchEvent(new Event("change", { bubbles: true }));
  out.filteredOnCount = svg.querySelectorAll(".unknown-wire-group").length;

  // 3. Internal scale inside py/app.py: white '?' wires attach to exact owning blocks (alpha -> foreign_pkg.invoke_x, beta -> cb)
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(pyFilePayload)} }));
  const internalUk = Array.from(svg.querySelectorAll(".unknown-wire-group"));
  out.internalUkCount = internalUk.length;
  out.internalUkAnchors = internalUk.map((w) => ({
    anchor: w.getAttribute("data-anchor-id"),
    title: w.querySelector("title")?.textContent || "",
  }));

  // 4. Toggle back to Simple -> zero stale white wires or '?' markers, Simple color preserved!
  clickEl(document.getElementById("btn-wire-mode"));
  out.backToSimpleUnknownWires = svg.querySelectorAll(".unknown-wire-group").length;
  out.backToSimpleQCount = svg.querySelectorAll(".unknown-wire-q-text").length;
  clickEl(document.getElementById("btn-back"));
  window.dispatchEvent(new MessageEvent("message", { data: ${escJson(wsNavPayload)} }));

  // 5. Language filter in mixed view + Hierarchy mixed entries
  clickEl(document.querySelector("[data-lang-filter='cpp']"));
  out.cppFilteredChips = svg.querySelectorAll(".chip-group").length;
  clickEl(document.querySelector("[data-lang-filter='all']"));
  out.allRestoredChips = svg.querySelectorAll(".chip-group").length;

  clickEl(document.getElementById("tab-hierarchy"));
  clickEl(document.getElementById("btn-hier-collapse-all"));
  out.hierText = document.getElementById("hierarchy-tree")?.textContent || "";

  const el = document.createElement("pre");
  el.id = "v10-edge-out";
  el.textContent = JSON.stringify(out);
  document.body.appendChild(el);
}, 90));
</script></body>`);

      const htmlPath = path.join(edgeDir, "test.html");
      fs.writeFileSync(htmlPath, html, "utf8");
      const dom = execFileSync(
        EDGE_PATH,
        ["--headless", "--disable-gpu", `--user-data-dir=${path.join(edgeDir, "prof")}`, "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(htmlPath).href],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      );
      const res = JSON.parse(
        dom.match(/<pre id="v10-edge-out">([\s\S]*?)<\/pre>/)[1]
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
      );

      assert.equal(res.simpleUnknownWires, 0, "Simple mode must hide all white unknown wires");
      assert.equal(res.simpleLegendDisplay, "none", "Simple mode must hide legend");
      assert.equal(res.simpleDiagWires, 1, "Red diagnostic wire stays separate and visible in Simple");
      assert.equal(res.langBadgesOnChips, 4, "All 4 file chips show language badges in mixed view");
      assert.equal(res.langFilterVisible, true);
      assert.ok(res.simpleCppColor && res.simpleCppColor.startsWith("rgb("));

      assert.equal(res.detailedUnknownWires, 3, "Detailed mode shows 2 py/app.py + 1 cpp/worker.cpp white wires (0 on cpp/main.cpp)");
      assert.notEqual(res.detailedLegendDisplay, "none");
      assert.ok(res.detailedLegendHasUnknown.includes("Unknown Call"));
      assert.deepEqual(res.detailedAnchors, ["cpp/worker.cpp", "py/app.py", "py/app.py"]);
      for (const st of res.whiteWireStyles) {
        assert.equal(st.stroke, "rgb(255, 255, 255)");
        assert.equal(st.markerEnd, "none");
        assert.equal(st.qText, "?");
        assert.equal(st.qFill, "rgb(255, 255, 255)");
      }
      assert.equal(res.wsOverlaps, 0, "White '?' badges, red diag badges, and chips must not overlap");

      assert.equal(res.inspectorOpen, true);
      assert.ok(res.inspectorBodyText.includes("py/app.py"));
      assert.ok(res.inspectorBodyText.includes("5"));
      assert.ok(res.inspectorBodyText.includes("cb('<script>alert(1)</script>')"));
      assert.equal(res.scriptEscaped, true);
      assert.deepEqual(res.openSourceMsg, { type: "openSource", filePath: "py/app.py", line: 5, column: 12 });

      assert.equal(res.filteredOffCount, 0);
      assert.equal(res.filteredOnCount, 3);

      assert.equal(res.internalUkCount, 2);
      assert.ok(res.internalUkAnchors.some((a) => a.anchor === "fn:py/app.py:alpha"));
      assert.ok(res.internalUkAnchors.some((a) => a.anchor === "fn:py/app.py:beta"));

      assert.equal(res.backToSimpleUnknownWires, 0);
      assert.equal(res.backToSimpleQCount, 0);

      assert.equal(res.cppFilteredChips, 3);
      assert.equal(res.allRestoredChips, 4);
      assert.ok(res.hierText.includes("main()") && res.hierText.includes("__main__") && res.hierText.includes("UNKNOWN"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(edgeDir, { recursive: true, force: true });
    }
  }
);

test("extension.js scans mixed Python + C++ regardless of active .cpp/.py tab and handles openSource + live diagnostics on both languages", async () => {
  const dir = makeTempDir("cl-v10-ext-host-");
  try {
    writeFiles(dir, {
      "py/app.py": "def run_step(x):\n    return dynamic_cb(x)\n",
      "cpp/engine.hpp": "#pragma once\nint step_native(int x);\n",
      "cpp/engine.cpp": '#include "engine.hpp"\nint step_native(int x) { return x + 1; }\n',
      "cpp/main.cpp": '#include "engine.hpp"\nint main() { return step_native(1); }\n',
    });

    const entry = require.resolve("../extension");
    const load = createRequire(entry);
    const fakeProvider = createFakeCppProvider(dir);
    const commands = {};
    const messages = [];
    const openedDocs = [];
    const shownDocs = [];
    const diagListeners = [];
    const diagMap = new Map();
    const subscriptions = [];

    const makeUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
    const pyUri = makeUri(path.join(dir, "py", "app.py"));
    const cppUri = makeUri(path.join(dir, "cpp", "main.cpp"));
    diagMap.set(pyUri, [{ severity: 0, range: { start: { line: 1, character: 11 } }, source: "Pylance", message: "Py problem" }]);
    diagMap.set(cppUri, [{ severity: 1, range: { start: { line: 1, character: 20 } }, source: "cpptools", message: "Cpp warning" }]);

    const panel = {
      webview: {
        asWebviewUri: (file) => file,
        cspSource: "vscode-webview://test",
        postMessage: (msg) => messages.push(msg),
        onDidReceiveMessage: (fn) => { panel.receive = fn; },
      },
      reveal() {},
      onDidDispose: (fn) => { panel.dispose = fn; },
    };

    const fakeVscode = {
      ...fakeProvider,
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Range: class { constructor(s, e) { this.start = s; this.end = e; } },
      Selection: class { constructor(a, b) { this.anchor = a; this.active = b; } },
      TextEditorRevealType: { InCenter: 2 },
      ViewColumn: { One: 1, Beside: 2 },
      StatusBarAlignment: { Right: 2 },
      DiagnosticSeverity: { Error: 0, Warning: 1 },
      extensions: {
        getExtension: (id) =>
          id === "ms-vscode.cpptools" || id === "ms-python.vscode-pylance"
            ? { id, isActive: true, packageJSON: { main: "./dist/index.js" } }
            : fakeProvider.extensions.getExtension(id),
      },
      commands: {
        ...fakeProvider.commands,
        executeCommand: async (cmd, arg1, arg2) => {
          if (cmd === "vscode.executeDocumentSymbolProvider" && arg1?.fsPath && arg1.fsPath.endsWith("app.py")) {
            return [
              {
                name: "run_step",
                kind: 11,
                range: { start: { line: 0, character: 0 }, end: { line: 1, character: 25 } },
                selectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 12 } },
                children: [],
              },
            ];
          }
          return fakeProvider.commands.executeCommand(cmd, arg1, arg2);
        },
        registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; },
      },
      workspace: {
        ...fakeProvider.workspace,
        workspaceFolders: [{ uri: makeUri(dir), name: "mixed-host" }],
        getConfiguration: () => ({ get: (_, fallback) => fallback }),
        onDidDeleteFiles: () => ({ dispose() {} }),
        openTextDocument: async (uri) => {
          openedDocs.push(uri.fsPath || uri.path);
          return { uri, lineCount: 10, lineAt: (i) => ({ text: "" }) };
        },
      },
      languages: {
        getDiagnostics: (uri) => (uri ? diagMap.get(uri) || [] : Array.from(diagMap.entries())),
        onDidChangeDiagnostics: (fn) => { diagListeners.push(fn); return { dispose() {} }; },
      },
      debug: {
        registerDebugAdapterTrackerFactory: () => ({ dispose() {} }),
        onDidTerminateDebugSession: () => ({ dispose() {} }),
      },
      window: {
        activeTextEditor: { document: { uri: cppUri } },
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        createWebviewPanel: () => panel,
        showTextDocument: async (doc) => {
          const ed = { document: doc, selection: null, revealRange() {} };
          shownDocs.push(ed);
          return ed;
        },
        showWarningMessage() {},
        showErrorMessage() {},
      },
    };

    const mod = { exports: {} };
    vm.runInNewContext(fs.readFileSync(entry, "utf8"), {
      module: mod,
      setTimeout,
      clearTimeout,
      Set,
      Map,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Math,
      JSON,
      Promise,
      Error,
      require: (id) => (id === "vscode" ? fakeVscode : load(id)),
    });
    mod.exports.activate({ extensionPath: path.dirname(entry), subscriptions });

    // Trigger Inspect Active File while C++ main.cpp is active -> still discovers unified Python + C++ graph and drills into cpp/main.cpp
    commands["circuitlens.openActiveFileCircuit"]();
    await panel.receive({ type: "ready" });
    const graphMsg = messages.find((m) => m.type === "graphData");
    assert.ok(graphMsg);
    assert.deepEqual(graphMsg.graph.languages, ["python", "cpp"]);
    assert.equal(graphMsg.graph.analysisMode, "mixed");
    assert.equal(graphMsg.navigation.view, "file");
    assert.equal(graphMsg.navigation.activeFileId, "cpp/main.cpp");

    // Live problems attached across both languages in the unified graph
    const diagPatch = messages.find((m) => m.type === "diagnosticsPatch");
    const allDiags = diagPatch ? diagPatch.changedFiles : graphMsg.graph.files.reduce((acc, f) => ({ ...acc, [f.id]: f.diagnostics || [] }), {});
    assert.equal(allDiags["py/app.py"]?.length || graphMsg.graph.files.find((f) => f.id === "py/app.py")?.diagnostics?.length, 1);
    assert.equal(allDiags["cpp/main.cpp"]?.length || graphMsg.graph.files.find((f) => f.id === "cpp/main.cpp")?.diagnostics?.length, 1);

    // Open Code jumps work for both Python and C++ relative IDs
    await panel.receive({ type: "openSource", filePath: "py/app.py", line: 2, column: 12 });
    await panel.receive({ type: "openSource", filePath: "cpp/engine.hpp", line: 2, column: 5 });
    assert.equal(shownDocs.length, 2);
    assert.ok(openedDocs[0].endsWith(path.join("py", "app.py")));
    assert.ok(openedDocs[1].endsWith(path.join("cpp", "engine.hpp")));

    mod.exports.deactivate();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
