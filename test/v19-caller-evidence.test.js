const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { presentCallable, findCallersOfCallable } = require("../media/presentation");

const ROOT = path.resolve(__dirname, "..");
const PY_SCRIPT = path.join(ROOT, "analyzer", "analyze_python.py");
const SAMPLE_DIR = path.join(ROOT, "sample-project");

function runPy(targetDir, mode = "full") {
  const out = execFileSync("python", ["-I", PY_SCRIPT, targetDir, "--mode", mode], {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse(out);
}

test("v1.9 sample-project resolves load_readings -> parse_raw_record and filter_valid_readings -> SensorReading.is_within_bounds consistently across map, hierarchy, and inspector", () => {
  for (const mode of ["full", "scalable"]) {
    const g = runPy(SAMPLE_DIR, mode);

    const transformFile = g.files.find((f) => f.id === "pipeline/transform.py");
    assert.ok(transformFile);
    assert.equal(
      (transformFile.unknownCalls || []).some((u) => String(u.expression || "").includes("is_within_bounds")),
      false,
      `${mode}: r.is_within_bounds() must not remain unknown`
    );

    const callEdge = (g.workspaceEdges || []).find(
      (e) => e.source === "pipeline/transform.py" && e.target === "models.py" && e.kind === "call"
    );
    assert.ok(callEdge, `${mode}: missing transform.py -> models.py call edge`);
    assert.ok((callEdge.symbols || []).includes("SensorReading.is_within_bounds"));
    assert.ok((callEdge.lines || []).includes(23));

    const hLoad = g.hierarchy.definitions.find((d) => d.id === "fn:pipeline/ingest.py:load_readings");
    const hFilter = g.hierarchy.definitions.find((d) => d.id === "fn:pipeline/transform.py:filter_valid_readings");
    assert.ok(hLoad && hFilter);
    const loadStepsJson = JSON.stringify(hLoad.steps);
    const filterStepsJson = JSON.stringify(hFilter.steps);
    assert.ok(loadStepsJson.includes("fn:pipeline/ingest.py:parse_raw_record"), `${mode}: hierarchy load_readings -> parse_raw_record`);
    assert.ok(filterStepsJson.includes("method:models.py:SensorReading.is_within_bounds"), `${mode}: hierarchy filter_valid_readings -> SensorReading.is_within_bounds`);

    if (mode === "full") {
      const ingestFile = g.files.find((f) => f.id === "pipeline/ingest.py");
      const modelsFile = g.files.find((f) => f.id === "models.py");
      const parseFn = ingestFile.callables.find((c) => c.id === "fn:pipeline/ingest.py:parse_raw_record");
      const boundsMethod = modelsFile.callables.find((c) => c.id === "method:models.py:SensorReading.is_within_bounds");
      const loadFn = ingestFile.callables.find((c) => c.id === "fn:pipeline/ingest.py:load_readings");
      const filterFn = transformFile.callables.find((c) => c.id === "fn:pipeline/transform.py:filter_valid_readings");

      for (const lvl of ["beginner", "developer", "expert"]) {
        const parsePres = presentCallable(parseFn, ingestFile, g, { level: lvl });
        assert.ok(
          parsePres.callers.some((c) => c.callerId === "fn:pipeline/ingest.py:load_readings" && c.line === 23),
          `${lvl}: parse_raw_record should list load_readings@23`
        );
        const boundsPres = presentCallable(boundsMethod, modelsFile, g, { level: lvl });
        assert.ok(
          boundsPres.callers.some((c) => c.callerId === "fn:pipeline/transform.py:filter_valid_readings" && c.line === 23),
          `${lvl}: SensorReading.is_within_bounds should list filter_valid_readings@23`
        );
      }

      const loadDev = presentCallable(loadFn, ingestFile, g, { level: "developer" });
      assert.ok(loadDev.callSites.some((s) => s.targetCallableId === "fn:pipeline/ingest.py:parse_raw_record"));
      const filterDev = presentCallable(filterFn, transformFile, g, { level: "developer" });
      assert.ok(filterDev.callSites.some((s) => s.targetCallableId === "method:models.py:SensorReading.is_within_bounds"));
    }
  }
});

test("v1.9 Python typed container loop resolves homogeneous types and refuses unions/untyped containers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v19-container-"));
  try {
    fs.writeFileSync(
      path.join(dir, "items.py"),
      [
        "from typing import Sequence",
        "class Item:",
        "    def check(self) -> bool:",
        "        return True",
        "class Other:",
        "    def check(self) -> bool:",
        "        return False",
        "def scan_seq(items: Sequence[Item]):",
        "    for it in items:",
        "        it.check()",
        "def scan_union(items: list[Item | Other]):",
        "    return [it for it in items if it.check()]",
        "def scan_untyped(items):",
        "    return [it for it in items if it.check()]",
      ].join("\n")
    );
    const g = runPy(dir, "full");
    const f = g.files.find((x) => x.id === "items.py");
    const hSeq = g.hierarchy.definitions.find((d) => d.name === "scan_seq");
    const hUnion = g.hierarchy.definitions.find((d) => d.name === "scan_union");
    const hUntyped = g.hierarchy.definitions.find((d) => d.name === "scan_untyped");
    assert.equal(hSeq.steps[0].status, "resolved");
    assert.equal(hSeq.steps[0].targetDefId, "method:items.py:Item.check");
    assert.equal(hUnion.steps[0].status, "unresolved");
    assert.equal(hUntyped.steps[0].status, "unresolved");
    const callers = findCallersOfCallable(g, "method:items.py:Item.check", "items.py", "Item.check");
    assert.equal(callers.length, 1);
    assert.equal(callers[0].callerName, "scan_seq");
    assert.ok(f.unknownCalls.length >= 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.9 Python refuses reassigned, shadowed, walrus, and branch-ambiguous loop receivers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v19-loop-guard-"));
  try {
    fs.writeFileSync(
      path.join(dir, "guards.py"),
      [
        "class Item:",
        "    def check(self) -> bool:",
        "        return True",
        "def branch_reassigned(items: list[Item], flag: bool, other):",
        "    if flag:",
        "        items = other",
        "    return [it for it in items if it.check()]",
        "def aug_reassigned(items: list[Item], extra):",
        "    items += extra",
        "    for it in items:",
        "        it.check()",
        "def body_reassigned(items: list[Item], fallback):",
        "    for it in items:",
        "        it = fallback",
        "        it.check()",
        "def walrus_shadowed(items: list[Item], fallback):",
        "    return [it := fallback for it in items if it.check()]",
      ].join("\n")
    );
    const g = runPy(dir, "full");
    for (const fnName of ["branch_reassigned", "aug_reassigned", "body_reassigned", "walrus_shadowed"]) {
      const def = g.hierarchy.definitions.find((d) => d.name === fnName);
      assert.ok(def && def.steps.length > 0, fnName);
      const calls = JSON.stringify(def.steps);
      assert.equal(calls.includes("method:guards.py:Item.check"), false, `${fnName} must not falsely resolve Item.check`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.9 caller index removes 20 cap, preserves repeated sites & distinct callers, separates same-name symbols, and excludes alternatives/data/refs", () => {
  const target = {
    id: "fn:lib.ts:target",
    kind: "function",
    name: "target",
    qualname: "target",
    line: 1,
    endLine: 3,
    params: [],
    steps: [],
  };
  const sibA = { id: "m:lib.ts:A.send", kind: "method", name: "send", qualname: "A.send", line: 5, endLine: 7, ownerClass: "A", params: [], steps: [] };
  const sibB = { id: "m:lib.ts:B.send", kind: "method", name: "send", qualname: "B.send", line: 9, endLine: 11, ownerClass: "B", params: [], steps: [] };
  const callables = [target, sibA, sibB];
  const defs = [
    { id: target.id, file: "lib.ts", kind: "function", name: "target", qualname: "target", line: 1, steps: [] },
    { id: sibA.id, file: "lib.ts", kind: "method", name: "send", qualname: "A.send", line: 5, steps: [] },
    { id: sibB.id, file: "lib.ts", kind: "method", name: "send", qualname: "B.send", line: 9, steps: [] },
  ];

  // 25 distinct callers + repeated sites at same line with different columns + dynamic/data/same-name entries
  for (let i = 1; i <= 25; i += 1) {
    const cid = `fn:callers.ts:caller${i}`;
    callables.push({
      id: cid,
      kind: "function",
      name: `caller${i}`,
      qualname: `caller${i}`,
      line: i * 4,
      endLine: i * 4 + 2,
      params: [],
      steps: [
        { kind: "call", line: i * 4 + 1, call: { line: i * 4 + 1, target: "target", status: "resolved", targetFile: "lib.ts", targetCallableId: target.id } },
      ],
    });
    defs.push({
      id: cid,
      file: "callers.ts",
      kind: "function",
      name: `caller${i}`,
      qualname: `caller${i}`,
      line: i * 4,
      steps: [
        { kind: "call", line: i * 4 + 1, column: 5, status: "resolved", targetDefId: target.id, targetFile: "lib.ts", targetName: "target" },
      ],
    });
  }

  defs.push({
    id: "fn:callers.ts:twice",
    file: "callers.ts",
    kind: "function",
    name: "twice",
    qualname: "twice",
    line: 200,
    steps: [
      { kind: "call", line: 201, column: 5, status: "resolved", targetDefId: target.id, targetFile: "lib.ts", targetName: "target" },
      { kind: "call", line: 201, column: 20, status: "resolved", targetDefId: target.id, targetFile: "lib.ts", targetName: "target" },
      { kind: "call", line: 202, column: 5, status: "resolved", targetDefId: sibA.id, targetFile: "lib.ts", targetName: "A.send" },
      { kind: "call", line: 203, column: 5, status: "dynamic", candidateDefIds: [sibB.id], label: "dynamic" },
      { kind: "data", line: 204, column: 5, status: "resolved", targetDefId: sibB.id, label: "data" },
    ],
  });

  const libFile = { id: "lib.ts", path: "lib.ts", language: "typescript", callables: [target, sibA, sibB], metrics: {} };
  const callersFile = { id: "callers.ts", path: "callers.ts", language: "typescript", callables: callables.slice(3), metrics: {} };
  const graph = {
    files: [libFile, callersFile],
    workspaceEdges: [{ source: "callers.ts", target: "lib.ts", kind: "data", symbols: ["B"] }],
    hierarchy: { definitions: defs },
    summary: {},
  };

  const presTarget = presentCallable(target, libFile, graph, { level: "developer" });
  assert.equal(presTarget.callers.length, 27, "25 distinct callers + 2 repeated sites at twice@201:5 and twice@201:20");
  assert.ok(presTarget.callers.some((c) => c.callerName === "twice" && c.line === 201 && c.column === 5));
  assert.ok(presTarget.callers.some((c) => c.callerName === "twice" && c.line === 201 && c.column === 20));

  const presA = presentCallable(sibA, libFile, graph, { level: "developer" });
  const presB = presentCallable(sibB, libFile, graph, { level: "developer" });
  assert.equal(presA.callers.length, 1);
  assert.equal(presB.callers.length, 0, "Dynamic candidates, data edges, and A.send must not count as direct callers of B.send");
});

test("v1.9 never asserts absence of callers on incomplete or partial scans", () => {
  const fn = { id: "fn:a.py:lonely", kind: "function", name: "lonely", qualname: "lonely", line: 1, endLine: 2, params: [], steps: [] };
  const file = { id: "a.py", path: "a.py", language: "python", callables: [fn], metrics: { unresolvedRefs: 0, dynamicRefs: 0 } };

  for (const patch of [
    {},
    { truncated: true },
    { caps: { defsTruncated: true } },
    { analysisProfile: "scalable-summary" },
    { disabledLanguages: [{ language: "cpp" }] },
    { pyStatus: { state: "partial" } },
    { summary: { unresolvedRefCount: 1 } },
  ]) {
    const graph = { files: [file], workspaceEdges: [], hierarchy: { definitions: [] }, ...patch };
    for (const level of ["beginner", "developer", "expert"]) {
      const p = presentCallable(fn, file, graph, { level });
      const text = `${p.nextSummary} ${(p.collaboratorsSummary || []).join(" ")}`;
      assert.equal(/No other part of this scanned project|none in scanned workspace/i.test(text), false);
      assert.ok(/observed/i.test(text), `${level}: expected observed wording`);
      if (Object.keys(patch).length > 0) {
        assert.ok(/partial/i.test(text), `${level}: expected partial notice for ${JSON.stringify(patch)}`);
      }
    }
  }
});

test("v1.9 pythonProviderEnricher bounds DocumentSymbol queries to files needing enrichment and reconciles nestedCalls", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v19-py-enrich-"));
  try {
    fs.writeFileSync(path.join(dir, "clean1.py"), "def c1():\n    return 1\n");
    fs.writeFileSync(path.join(dir, "clean2.py"), "def c2():\n    return 2\n");
    fs.writeFileSync(path.join(dir, "target.py"), "class Worker:\n    def run(self):\n        return 42\n");
    fs.writeFileSync(path.join(dir, "caller.py"), "def entry(w):\n    return [w.run()]\n");

    const symQueried = [];
    const mkUri = (rel) => ({ scheme: "file", fsPath: path.join(dir, rel) });
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const fakeVscode = {
      workspace: { workspaceFolders: [{ uri: { scheme: "file", fsPath: dir }, name: "ws", index: 0 }], isTrusted: true },
      extensions: { all: [{ id: "ms-python.vscode-pylance", isActive: true, packageJSON: { main: "x", contributes: { languages: [{ id: "python" }] } } }], getExtension: (id) => (id === "ms-python.vscode-pylance" ? { id, isActive: true, packageJSON: { main: "x", contributes: { languages: [{ id: "python" }] } } } : null) },
      commands: {
        async executeCommand(cmd, uri, pos) {
          const rel = path.relative(dir, uri?.fsPath || "").replace(/\\/g, "/");
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            symQueried.push(rel);
            return [{ name: "sym", kind: 11, range: mkRange(0, 0, 1, 10), selectionRange: mkRange(0, 4, 0, 7), children: [] }];
          }
          if (cmd === "vscode.executeDefinitionProvider" && rel === "caller.py" && pos.line === 1) {
            return [{ targetUri: mkUri("target.py"), targetRange: mkRange(1, 4, 2, 17), targetSelectionRange: mkRange(1, 8, 1, 11) }];
          }
          return [];
        },
      },
    };

    const g = await analyzeWorkspace(dir, {
      extensionRoot: ROOT,
      vscode: fakeVscode,
      enforceProviderReadiness: false,
      providerWaitMs: 0,
    });
    assert.ok(symQueried.includes("caller.py"));
    assert.equal(symQueried.includes("clean1.py"), false, "Should not query DocumentSymbol on clean python files");
    assert.equal(symQueried.includes("clean2.py"), false, "Should not query DocumentSymbol on clean python files");

    const callerFile = g.files.find((f) => f.id === "caller.py");
    const entryFn = callerFile.callables.find((c) => c.name === "entry");
    const entryPres = presentCallable(entryFn, callerFile, g, { level: "developer" });
    assert.ok(entryPres.callSites.some((s) => s.status === "resolved" && s.targetCallableId === "method:target.py:Worker.run"));
    const targetFile = g.files.find((f) => f.id === "target.py");
    const runMethod = targetFile.callables.find((c) => c.qualname === "Worker.run");
    const callers = findCallersOfCallable(g, runMethod.id, "target.py", "Worker.run");
    assert.equal(callers.length, 1);
    assert.equal(callers[0].callerName, "entry");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.9 TS/JS provider facts override disagreeing locally-resolved targets and preserve source fallback on empty", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v19-ts-conflict-"));
  try {
    fs.writeFileSync(path.join(dir, "local.ts"), "export function compute(x: number) { return x + 1; }\n");
    fs.writeFileSync(path.join(dir, "real.ts"), "export function actualCompute(x: number) { return x * 2; }\n");
    fs.writeFileSync(
      path.join(dir, "app.ts"),
      [
        'import { compute } from "./local";',
        "export function run(v: number) {",
        "  const a = compute(v);",
        "  const b = compute(v + 1);",
        "  return a + b;",
        "}",
      ].join("\n")
    );

    const mkUri = (rel) => ({ scheme: "file", fsPath: path.join(dir, rel) });
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const fakeVscode = {
      workspace: { workspaceFolders: [{ uri: mkUri(""), name: "ws", index: 0 }], isTrusted: true },
      extensions: {
        all: [{ id: "vscode.typescript-language-features", isActive: true, packageJSON: { main: "x", contributes: { languages: [{ id: "typescript" }] } } }],
        getExtension: (id) => (id === "vscode.typescript-language-features" ? { id, isActive: true, packageJSON: { main: "x", contributes: { languages: [{ id: "typescript" }] } } } : null),
      },
      commands: {
        async executeCommand(cmd, uri, pos) {
          const rel = path.relative(dir, uri?.fsPath || "").replace(/\\/g, "/");
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            if (rel === "local.ts") return [{ name: "compute", kind: 11, range: mkRange(0, 0, 0, 48), selectionRange: mkRange(0, 16, 0, 23), children: [] }];
            if (rel === "real.ts") return [{ name: "actualCompute", kind: 11, range: mkRange(0, 0, 0, 54), selectionRange: mkRange(0, 16, 0, 29), children: [] }];
            if (rel === "app.ts") return [{ name: "run", kind: 11, range: mkRange(1, 0, 5, 1), selectionRange: mkRange(1, 16, 1, 19), children: [] }];
          }
          if (cmd === "vscode.executeDefinitionProvider" && rel === "app.ts") {
            // Line 3 (pos.line === 2): provider disagrees with local import and resolves to real.ts:actualCompute
            if (pos.line === 2) {
              return [{ targetUri: mkUri("real.ts"), targetRange: mkRange(0, 0, 0, 54), targetSelectionRange: mkRange(0, 16, 0, 29) }];
            }
            // Line 4 (pos.line === 3): provider returns empty -> preserve static fallback to local.ts:compute
            if (pos.line === 3) return [];
          }
          return [];
        },
      },
    };

    const g = await analyzeWorkspace(dir, {
      extensionRoot: ROOT,
      vscode: fakeVscode,
      enforceProviderReadiness: true,
      providerWaitMs: 0,
    });

    const hRun = g.hierarchy.definitions.find((d) => d.file === "app.ts" && d.name === "run");
    const stepL3 = hRun.steps.find((s) => s.line === 3);
    const stepL4 = hRun.steps.find((s) => s.line === 4);
    assert.equal(stepL3.targetFile, "real.ts");
    assert.equal(stepL3.targetName, "actualCompute");
    assert.equal(stepL4.targetFile, "local.ts");
    assert.equal(stepL4.targetName, "compute");

    assert.ok(g.workspaceEdges.some((e) => e.source === "app.ts" && e.target === "real.ts" && e.kind === "call"));
    const realFile = g.files.find((f) => f.id === "real.ts");
    const actualFn = realFile.callables.find((c) => c.name === "actualCompute");
    const callers = findCallersOfCallable(g, actualFn.id, "real.ts", "actualCompute");
    assert.equal(callers.length, 1);
    assert.equal(callers[0].callerName, "run");
    assert.equal(callers[0].line, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.9 Java CallHierarchy overrides disagreeing locally-resolved target without duplicating call step", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v19-java-conflict-"));
  try {
    fs.writeFileSync(
      path.join(dir, "A.java"),
      "package p;\npublic class A {\n  public void work() {}\n}\n"
    );
    fs.writeFileSync(
      path.join(dir, "B.java"),
      "package p;\npublic class B {\n  public void work() {}\n}\n"
    );
    fs.writeFileSync(
      path.join(dir, "Main.java"),
      [
        "package p;",
        "public class Main {",
        "  public void run(A target) {",
        "    target.work();",
        "  }",
        "}",
      ].join("\n")
    );

    const mkUri = (rel) => ({ scheme: "file", fsPath: path.join(dir, rel) });
    const mkRange = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } });
    const mainItem = { name: "run(A)", kind: 5, uri: mkUri("Main.java"), range: mkRange(2, 2, 4, 3), selectionRange: mkRange(2, 14, 2, 17) };
    const bWorkItem = { name: "work()", kind: 5, uri: mkUri("B.java"), range: mkRange(2, 2, 2, 23), selectionRange: mkRange(2, 14, 2, 18) };

    const fakeVscode = {
      workspace: { workspaceFolders: [{ uri: mkUri(""), name: "ws", index: 0 }], isTrusted: true },
      extensions: {
        all: [{ id: "oracle.oracle-java", isActive: true, packageJSON: { main: "x", contributes: { languages: [{ id: "java" }] } } }],
        getExtension: (id) => (id === "oracle.oracle-java" ? { id, isActive: true, packageJSON: { main: "x", contributes: { languages: [{ id: "java" }] } } } : null),
      },
      commands: {
        async executeCommand(cmd, uriOrItem, pos) {
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            const rel = path.relative(dir, uriOrItem?.fsPath || "").replace(/\\/g, "/");
            if (rel === "A.java") return [{ name: "A", kind: 4, range: mkRange(1, 0, 3, 1), selectionRange: mkRange(1, 13, 1, 14), children: [{ name: "work()", kind: 5, range: mkRange(2, 2, 2, 23), selectionRange: mkRange(2, 14, 2, 18), children: [] }] }];
            if (rel === "B.java") return [{ name: "B", kind: 4, range: mkRange(1, 0, 3, 1), selectionRange: mkRange(1, 13, 1, 14), children: [{ name: "work()", kind: 5, range: mkRange(2, 2, 2, 23), selectionRange: mkRange(2, 14, 2, 18), children: [] }] }];
            if (rel === "Main.java") return [{ name: "Main", kind: 4, range: mkRange(1, 0, 5, 1), selectionRange: mkRange(1, 13, 1, 17), children: [{ name: "run(A)", kind: 5, range: mkRange(2, 2, 4, 3), selectionRange: mkRange(2, 14, 2, 17), children: [] }] }];
          }
          if (cmd === "vscode.prepareCallHierarchy") {
            const rel = path.relative(dir, uriOrItem?.fsPath || "").replace(/\\/g, "/");
            if (rel === "Main.java" && pos.line === 2) return [mainItem];
          }
          if (cmd === "vscode.provideOutgoingCalls" && uriOrItem === mainItem) {
            return [{ to: bWorkItem, fromRanges: [mkRange(3, 11, 3, 15)] }];
          }
          return [];
        },
      },
    };

    const g = await analyzeWorkspace(dir, {
      extensionRoot: ROOT,
      vscode: fakeVscode,
      enforceProviderReadiness: true,
      providerWaitMs: 0,
    });

    const hRun = g.hierarchy.definitions.find((d) => d.file === "Main.java" && d.name === "run");
    const line4Steps = hRun.steps.filter((s) => s.line === 4);
    assert.equal(line4Steps.length, 1, "Provider override must update in place without duplicating step");
    assert.equal(line4Steps[0].targetFile, "B.java");
    assert.equal(line4Steps[0].targetName, "B.work");

    const aFile = g.files.find((f) => f.id === "A.java");
    const aWork = aFile.callables.find((c) => c.qualname === "A.work");
    assert.equal(findCallersOfCallable(g, aWork.id, "A.java", "A.work").length, 0);

    const bFile = g.files.find((f) => f.id === "B.java");
    const bWork = bFile.callables.find((c) => c.qualname === "B.work");
    const callers = findCallersOfCallable(g, bWork.id, "B.java", "B.work");
    assert.equal(callers.length, 1);
    assert.equal(callers[0].callerName, "Main.run");
    assert.equal(g.workspaceEdges.some((e) => e.source === "Main.java" && e.target === "A.java" && e.kind === "call"), false);
    assert.equal(g.workspaceEdges.some((e) => e.source === "Main.java" && e.target === "B.java" && e.kind === "call"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("README links directly to the current release package", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const tag = `v${pkg.version}${pkg.preview ? "-beta.1" : ""}`;
  const repo = pkg.repository.url.replace(/\.git$/, "");
  assert.ok(readme.startsWith("# CircuitLens"));
  assert.ok(readme.includes(`${repo}/releases/download/${tag}/${pkg.name}-${pkg.version}.vsix`));
});
