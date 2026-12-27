const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { ProviderRuntime } = require("../src/providerRuntime");
const { buildDataFlowIndex, traceValue } = require("../media/dataflowTrace");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFiles(root, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function flattenHierCalls(steps, out = []) {
  for (const s of steps || []) {
    if (!s) continue;
    if (s.kind === "branch") {
      for (const br of s.branches || []) flattenHierCalls(br.steps, out);
    } else if (s.kind === "callback") {
      flattenHierCalls(s.steps, out);
    } else if (s.kind === "call") {
      out.push(s);
    }
  }
  return out;
}

function flattenCallableCalls(steps, out = []) {
  for (const s of steps || []) {
    if (!s) continue;
    if (s.kind === "branch") {
      flattenCallableCalls(s.thenSteps, out);
      flattenCallableCalls(s.elseSteps, out);
      for (const br of s.branches || []) flattenCallableCalls(br.steps, out);
    } else if (s.kind === "loop" || s.kind === "with" || s.kind === "try") {
      flattenCallableCalls(s.bodySteps || s.steps, out);
    } else if (s.kind === "callback") {
      flattenCallableCalls(s.steps, out);
    } else if (s.call) {
      out.push(s);
    }
  }
  return out;
}

test("v1.6 phase 1: Python non-callable Path/@property fields are not wired as calls; nested constructor/annotated/awaited methods recover cleanly", async () => {
  const dir = makeTempDir("cl-v16-p1-py-");
  try {
    writeFiles(dir, {
      "workers.py": [
        "from pathlib import Path",
        "",
        "class Helper:",
        "    def transform(self, text: str) -> str:",
        "        return text.strip().upper()",
        "",
        "class AsyncWorker:",
        "    async def run_job(self, payload: str) -> str:",
        "        return payload + '!'",
        "",
        "async def make_worker() -> AsyncWorker:",
        "    return AsyncWorker()",
      ].join("\n"),
      "pipeline.py": [
        "from pathlib import Path",
        "from workers import Helper, AsyncWorker, make_worker",
        "",
        "def parse_payload(raw: str) -> str:",
        "    return raw.strip()",
        "",
        "class Config:",
        "    def __init__(self, root_dir: Path):",
        "        self.root_dir = root_dir",
        "        self.helper = Helper()",
        "",
        "    @property",
        "    def cache_file(self) -> Path:",
        "        return self.root_dir / 'cache.txt'",
        "",
        "class Coordinator:",
        "    worker: AsyncWorker",
        "",
        "    def __init__(self, cfg: Config, worker: AsyncWorker):",
        "        self.cfg = cfg",
        "        self.worker = worker",
        "        self.items = []",
        "",
        "    async def execute(self, direct_worker: AsyncWorker, untyped_factory) -> str:",
        "        a = parse_payload(self.cfg.root_dir.read_text())",
        "        b = parse_payload(self.cfg.cache_file.read_text())",
        "        self.items.append(a)",
        "        c = self.cfg.helper.transform(b)",
        "        d = await self.worker.run_job(c)",
        "        e = await direct_worker.run_job(d)",
        "        local_w: AsyncWorker = await untyped_factory()",
        "        f = await local_w.run_job(e)",
        "        ret_w = await make_worker()",
        "        g = await ret_w.run_job(f)",
        "        return g",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      enforceProviderReadiness: false,
    });

    const pipeFile = graph.files.find((f) => f.id === "pipeline.py");
    assert.ok(pipeFile);

    // 1. Non-callable Path / @property / list fields must NOT become unknownCalls or false call edges
    const badUnknown = pipeFile.unknownCalls.filter((u) =>
      /root_dir|cache_file|items/.test(`${u.target} ${u.reason}`)
    );
    assert.deepEqual(badUnknown, [], "Path/@property/list fields must not emit false unresolved method errors");

    const cfgRootCall = pipeFile.internal.edges.find((e) => /Config\.root_dir|Config\.cache_file/.test(e.label || ""));
    assert.equal(cfgRootCall, undefined, "Non-callable Path/@property fields must not be wired as class method calls");

    // 2. Provable nested/constructor/annotated/awaited methods resolve cleanly
    const wsCallEdge = graph.workspaceEdges.find(
      (e) => e.source === "pipeline.py" && e.target === "workers.py" && e.kind === "call"
    );
    assert.ok(wsCallEdge, "Expected cross-file call edge pipeline.py -> workers.py");
    assert.ok(wsCallEdge.symbols.includes("Helper.transform"), `Missing Helper.transform in ${wsCallEdge.symbols}`);
    assert.ok(wsCallEdge.symbols.includes("AsyncWorker.run_job"), `Missing AsyncWorker.run_job in ${wsCallEdge.symbols}`);

    const execDef = graph.hierarchy.definitions.find((d) => d.file === "pipeline.py" && d.name === "execute");
    assert.ok(execDef);
    const hCalls = flattenHierCalls(execDef.steps);
    const readTextCalls = hCalls.filter((c) => c.label.includes("read_text"));
    assert.ok(readTextCalls.length >= 2);
    for (const rc of readTextCalls) {
      assert.equal(rc.status, "external", `Path.read_text() should be external, got ${rc.status}: ${rc.detail}`);
    }
    assert.ok(hCalls.some((c) => c.status === "resolved" && c.targetName === "Helper.transform"));
    const runJobHierCalls = hCalls.filter((c) => c.status === "resolved" && c.targetName === "AsyncWorker.run_job");
    assert.equal(runJobHierCalls.length, 4, "Expected all 4 provable AsyncWorker.run_job calls (field, param, annotated await, return-annotated await) to resolve");

    const execCallable = pipeFile.callables.find((c) => c.name === "execute");
    assert.ok(execCallable);
    const cCalls = flattenCallableCalls(execCallable.steps);
    const runJobFactCalls = cCalls.filter((s) => s.call.status === "resolved" && s.call.target === "AsyncWorker.run_job");
    assert.equal(runJobFactCalls.length, 4);
    assert.ok(cCalls.some((s) => s.call.status === "resolved" && s.call.target === "Helper.transform"));
    assert.ok(!cCalls.some((s) => s.call.target === "Config.root_dir" || s.call.target === "Config.cache_file"));

    // 3. DataFlow also connects self.cfg.helper.transform / ret_w.run_job without false unresolved nodes for Path.read_text
    const dfIdx = buildDataFlowIndex(graph.dataFlow);
    assert.ok(dfIdx);
    const pipeNodes = graph.dataFlow.nodes.filter((n) => n.file === "pipeline.py");
    assert.equal(
      pipeNodes.some((n) => n.boundaryKind === "unresolved" && n.symbol.includes("read_text")),
      false,
      "Path field read_text() must be external, not unresolved in DataFlow"
    );
    assert.ok(
      graph.dataFlow.edges.some((e) => e.relation === "arg_pass" && e.evidence.includes("AsyncWorker.run_job")),
      "DataFlow should trace into AsyncWorker.run_job"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.6 phase 1: Python refuses collisions, shadowing, ambiguous branches, union/generic subscripts, and dynamic receivers", async () => {
  const dir = makeTempDir("cl-v16-p1-py-neg-");
  try {
    writeFiles(dir, {
      "defs.py": [
        "class Alpha:",
        "    def run(self):",
        "        return 1",
        "class Beta:",
        "    def run(self):",
        "        return 2",
      ].join("\n"),
      "main.py": [
        "from defs import Alpha, Beta",
        "",
        "class Colliding:",
        "    def __init__(self):",
        "        self.item = Alpha()",
        "    def item(self):",
        "        return 0",
        "    def bad(self):",
        "        return self.item.run()",
        "",
        "def branch_ambig(flag: bool):",
        "    if flag:",
        "        obj = Alpha()",
        "    else:",
        "        obj = Beta()",
        "    return obj.run()",
        "",
        "def shadow_param(Alpha):",
        "    a = Alpha()",
        "    return a.run()",
        "",
        "def bad_annotations(u: Alpha | Beta, items: list[Alpha], dyn):",
        "    u.run()",
        "    items.run()",
        "    x = getattr(dyn, 'item')",
        "    x.run()",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      enforceProviderReadiness: false,
    });

    // No guessed cross-file call edges to defs.py!
    const guessedCallEdge = graph.workspaceEdges.find(
      (e) => e.source === "main.py" && e.target === "defs.py" && e.kind === "call"
    );
    assert.ok(!guessedCallEdge || guessedCallEdge.lines.every(line => [5,13,15].includes(line)),
      "Only the explicit Alpha and Beta constructors may link to defs.py");

    const mainDefs = graph.hierarchy.definitions.filter((d) => d.file === "main.py");
    for (const fnName of ["bad", "branch_ambig", "shadow_param", "bad_annotations"]) {
      const def = mainDefs.find((d) => d.name === fnName);
      assert.ok(def, `Missing def ${fnName}`);
      const calls = flattenHierCalls(def.steps).filter((c) => c.label.includes("run"));
      assert.equal(
        calls.some((c) => c.status === "resolved"),
        false,
        `${fnName} must not speculatively resolve .run(): ${JSON.stringify(calls)}`
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.6 phase 1: Java indexing readiness, override preservation, and repeat-scan stability across 7 languages", async () => {
  const dir = makeTempDir("cl-v16-p1-java-");
  try {
    writeFiles(dir, {
      "src/BaseWorker.java": [
        "package demo;",
        "public class BaseWorker {",
        "    public int process(int x) { return x + 1; }",
        "}",
      ].join("\n"),
      "src/SubWorker.java": [
        "package demo;",
        "public class SubWorker extends BaseWorker {",
        "    @Override",
        "    public int process(int x) { return x * 10; }",
        "}",
      ].join("\n"),
      "src/Port.java": [
        "package demo;",
        "public interface Port {",
        "    int send(int v);",
        "}",
      ].join("\n"),
      "src/PortImpl.java": [
        "package demo;",
        "public class PortImpl implements Port {",
        "    @Override",
        "    public int send(int v) { return v + 5; }",
        "}",
      ].join("\n"),
      "src/Runner.java": [
        "package demo;",
        "public class Runner {",
        "    public static int run(BaseWorker bw, Port p) {",
        "        int a = bw.process(2);",
        "        int b = p.send(a);",
        "        return b;",
        "    }",
        "}",
      ].join("\n"),
      "src/EmptyComment.java": "// declaration-free file\n",
      "web/Widget.ts": [
        "export class Widget {",
        "  get label(): string { return 'ok'; }",
        "  render(): string { return this.label.trim(); }",
        "}",
      ].join("\n"),
    });

    // 1. Indexing readiness: cold Oracle/RedHat Java extension returning undefined before activation finishes
    let phase = "indexing";
    const javaExt = {
      id: "oracle.oracle-java",
      isActive: false,
      packageJSON: { main: "./out/ext.js", contributes: { languages: [{ id: "java" }] } },
      async activate() {
        // Still booting during first check
      },
    };
    const tsExt = {
      id: "vscode.typescript-language-features",
      isActive: true,
      packageJSON: { main: "./dist/ext.js" },
    };

    const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
    const mkPos = (l, c) => ({ line: l, character: c });
    const mkRange = (sl, sc, el, ec) => ({ start: mkPos(sl, sc), end: mkPos(el, ec) });
    const normRel = (uri) => path.relative(dir, uri.fsPath).split(path.sep).join("/");

    let chCalls = 0;
    const mockVscode = {
      SymbolKind: { Class: 4, Method: 5, Interface: 10, Function: 11 },
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Range: class { constructor(s, e) { this.start = s; this.end = e; } },
      Uri: { file: mkUri },
      workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({ get: (_, fb) => fb }) },
      extensions: {
        all: [javaExt, tsExt],
        getExtension: (id) => [javaExt, tsExt].find((e) => e.id === id),
      },
      languages: { getDiagnostics: () => [] },
      commands: {
        async executeCommand(cmd, arg1, arg2) {
          const rel = arg1?.fsPath ? normRel(arg1) : "";
          if (rel.endsWith(".java")) {
            if (phase === "indexing") return undefined;
            if (cmd === "vscode.executeDocumentSymbolProvider") {
              if (rel === "src/EmptyComment.java") return [];
              return [{ name: path.basename(rel, ".java"), kind: 4, range: mkRange(1, 0, 4, 1), selectionRange: mkRange(1, 13, 1, 20), children: [] }];
            }
            if (cmd === "vscode.executeDefinitionProvider" && rel === "src/Runner.java") {
              const l1 = arg2.line + 1;
              if (l1 === 5) {
                return [{ targetUri: mkUri(path.join(dir, "src/Port.java")), targetRange: mkRange(2, 4, 2, 16), targetSelectionRange: mkRange(2, 8, 2, 12) }];
              }
            }
            if (cmd === "vscode.executeImplementationProvider" && rel === "src/Runner.java") {
              const l1 = arg2.line + 1;
              if (l1 === 4) {
                // Provider proves single concrete override SubWorker.process for this call site
                return [{ targetUri: mkUri(path.join(dir, "src/SubWorker.java")), targetRange: mkRange(3, 4, 3, 45), targetSelectionRange: mkRange(3, 15, 3, 22) }];
              }
              if (l1 === 5) {
                // Provider returns BOTH Port.send (interface) and PortImpl.send (single concrete impl)
                return [
                  { targetUri: mkUri(path.join(dir, "src/Port.java")), targetRange: mkRange(2, 4, 2, 16), targetSelectionRange: mkRange(2, 8, 2, 12) },
                  { targetUri: mkUri(path.join(dir, "src/PortImpl.java")), targetRange: mkRange(3, 4, 3, 40), targetSelectionRange: mkRange(3, 15, 3, 20) },
                ];
              }
            }
            if (cmd === "vscode.prepareCallHierarchy" && rel === "src/Runner.java" && arg2.line + 1 === 3) {
              chCalls += 1;
              return [{ name: "run", uri: mkUri(path.join(dir, "src/Runner.java")), selectionRange: mkRange(2, 22, 2, 25) }];
            }
            if (cmd === "vscode.provideOutgoingCalls" && arg1?.name === "run") {
              return [
                {
                  to: { name: "process", uri: mkUri(path.join(dir, "src/SubWorker.java")), selectionRange: mkRange(3, 15, 3, 22) },
                  fromRanges: [mkRange(3, 19, 3, 26)],
                },
              ];
            }
            return [];
          }
          if (rel.endsWith(".ts")) {
            if (cmd === "vscode.executeDocumentSymbolProvider") {
              return [{ name: "Widget", kind: 4, range: mkRange(0, 0, 3, 1), selectionRange: mkRange(0, 13, 0, 19), children: [] }];
            }
            return [];
          }
          return undefined;
        },
      },
    };

    const rt = new ProviderRuntime({ vscode: mockVscode });
    const gatedGraph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: mockVscode,
      providerRuntime: rt,
      enforceProviderReadiness: true,
      providerWaitMs: 0,
    });
    const javaDisabled = gatedGraph.disabledLanguages.find((d) => d.language === "java");
    assert.ok(javaDisabled, "Indexing Java must be gated while provider is booting");
    assert.equal(javaDisabled.state, "indexing");
    assert.equal(javaDisabled.shouldAutoRetry, true);
    assert.deepEqual(gatedGraph.languages, ["typescript"]);

    // Transition to ready and verify symbol cache wasn't poisoned by indexing phase
    phase = "ready";
    javaExt.isActive = true;
    rt.invalidateReadiness("java");

    const scan1 = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: mockVscode,
      providerRuntime: rt,
      enforceProviderReadiness: true,
      providerWaitMs: 0,
    });
    const scan2 = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: mockVscode,
      providerRuntime: rt,
      enforceProviderReadiness: true,
      providerWaitMs: 0,
    });

    assert.deepEqual(scan1.languages, ["typescript", "java"]);
    assert.equal(scan1.disabledLanguages.length, 0);

    // Override target SubWorker.process AND single concrete impl PortImpl.send must NOT be hidden!
    const runDef = scan1.hierarchy.definitions.find((d) => d.file === "src/Runner.java" && d.name === "run");
    assert.ok(runDef);
    const runCalls = flattenHierCalls(runDef.steps);
    assert.ok(
      runCalls.some((c) => c.status === "resolved" && c.targetName === "SubWorker.process"),
      `Expected SubWorker.process override target, got: ${JSON.stringify(runCalls)}`
    );
    assert.ok(
      runCalls.some((c) => c.status === "resolved" && c.targetName === "PortImpl.send"),
      `Expected PortImpl.send concrete impl (not hidden by Port.send), got: ${JSON.stringify(runCalls)}`
    );

    // Repeat scan stability: workspaceEdges, definitions, and unknownCalls are identical across repeat scans
    assert.deepEqual(scan2.workspaceEdges, scan1.workspaceEdges);
    assert.deepEqual(scan2.hierarchy.definitions, scan1.hierarchy.definitions);
    assert.deepEqual(
      scan2.files.map((f) => ({ id: f.id, unknownCalls: f.unknownCalls, metrics: f.metrics })),
      scan1.files.map((f) => ({ id: f.id, unknownCalls: f.unknownCalls, metrics: f.metrics }))
    );

    // TS getter `get label()` is not falsely wired as a callable method on `this.label.trim()`
    const tsFile = scan1.files.find((f) => f.id === "web/Widget.ts");
    assert.ok(tsFile);
    assert.equal(
      tsFile.internal.edges.some((e) => e.label === "Widget.label" && e.kind === "call"),
      false,
      "TS getter must not be wired as a method call"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
