const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { analyzeWorkspace, inspectWorkspaceFile } = require("../src/analyzerRunner");
const { detectFileLanguage, discoverWorkspaceFiles } = require("../src/languageRouter");
const { getLanguageAdapter } = require("../src/languageAdapters");
const { LiveDiagnosticsManager } = require("../src/liveDiagnostics");
const { NavigationState } = require("../src/navigationState");
const { buildWebviewHtml } = require("../src/webviewHtml");
const { buildWalkthrough, buildFileWalkthrough, buildFunctionWalkthrough } = require("../src/walkthrough");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const EDGE_PATH = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function writeFiles(root, map) {
  for (const [rel, content] of Object.entries(map)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function createJavaMockVscode(root, opts = {}) {
  const disabled = new Set(opts.disabled || []);
  const isTrusted = opts.isTrusted !== false;
  const SK = { Namespace: 2, Class: 4, Method: 5, Constructor: 8, Enum: 9, Interface: 10, Function: 11 };
  const mkUri = (fsPath) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/") });
  const mkPos = (l, c) => ({ line: l, character: c });
  const mkRange = (sl, sc, el, ec) => ({ start: mkPos(sl, sc), end: mkPos(el, ec) });
  const normRel = (uri) => path.relative(root, uri.fsPath).split(path.sep).join("/");

  const javaExt = {
    id: "oracle.oracle-java",
    isActive: true,
    packageJSON: { main: "./out/extension.js", contributes: { languages: [{ id: "java" }] } },
  };
  const allExts = disabled.has("java") ? [] : [javaExt];

  return {
    SymbolKind: SK,
    Position: class { constructor(l, c) { this.line = l; this.character = c; } },
    Range: class { constructor(s, e) { this.start = s; this.end = e; } },
    Uri: { file: mkUri },
    workspace: {
      isTrusted,
      textDocuments: opts.textDocuments || [],
      getConfiguration: (section) => ({
        get: (key, fb) =>
          opts.configValues && Object.prototype.hasOwnProperty.call(opts.configValues, `${section}.${key}`)
            ? opts.configValues[`${section}.${key}`]
            : fb,
      }),
    },
    extensions: {
      all: allExts,
      getExtension: (id) => allExts.find((e) => e.id === id) || undefined,
    },
    languages: {
      getDiagnostics: () => opts.rawDiagnostics || [],
    },
    commands: {
      async executeCommand(cmd, arg1, arg2) {
        const rel = arg1?.fsPath ? normRel(arg1) : "";
        const lang = detectFileLanguage(rel);
        if (disabled.has(lang)) return undefined;
        if (typeof opts.onCommand === "function") {
          const custom = await opts.onCommand(cmd, rel, arg1, arg2, { mkUri, mkRange, mkPos, SK });
          if (custom !== undefined) return custom;
        }
        if (cmd === "vscode.executeDocumentSymbolProvider") {
          return [{ name: `sym_${path.basename(rel)}`, kind: SK.Class, range: mkRange(0, 0, 1, 1), selectionRange: mkRange(0, 0, 0, 5), children: [] }];
        }
        return [];
      },
    },
  };
}

test("languageRouter & languageAdapters register .java cleanly and respect empty-valid vs structural content", () => {
  assert.equal(detectFileLanguage("src/App.java"), "java");
  assert.equal(detectFileLanguage("UnknownFile", { languageId: "java" }), "java");
  const adapter = getLanguageAdapter("java");
  assert.ok(adapter);
  assert.equal(adapter.hasStructuralContent("// only comment\n/* block */\n"), false);
  assert.equal(adapter.hasStructuralContent("package demo;\npublic class App { }\n"), true);
  assert.equal(adapter.hasStructuralContent("public interface Runner { void run(); }\n"), true);
  assert.equal(adapter.hasStructuralContent("public record Pair(int a, int b) {}\n"), true);

  const dir = makeTempDir("cl-v15-disc-");
  try {
    writeFiles(dir, {
      "src/main/java/com/demo/App.java": "package com.demo;\npublic class App { public static void main(String[] args) {} }\n",
      "target/generated/Gen.java": "package gen;\nclass Gen {}\n",
      "build/classes/Ign.java": "class Ign {}\n",
    });
    const disc = discoverWorkspaceFiles(dir);
    assert.deepEqual(disc.languages, ["java"]);
    assert.deepEqual(disc.javaFiles, ["src/main/java/com/demo/App.java"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone Java features: packages, inheritance/interfaces, overloads, constructors, generics/annotations, lambdas/streams, exceptions, entry points, zero speculative dispatch", async () => {
  const dir = makeTempDir("cl-v15-java-");
  try {
    writeFiles(dir, {
      "src/main/java/com/acme/Audited.java": [
        "package com.acme;",
        "import java.lang.annotation.*;",
        "@Retention(RetentionPolicy.RUNTIME)",
        "public @interface Audited {",
        "    String value() default \"ok\";",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/Runner.java": [
        "package com.acme;",
        "public interface Runner<T> {",
        "    T run(T input);",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/ImplOne.java": [
        "package com.acme;",
        "public class ImplOne implements Runner<Integer> {",
        "    @Override",
        "    public Integer run(Integer input) { return input + 1; }",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/ImplTwo.java": [
        "package com.acme;",
        "public class ImplTwo implements Runner<Integer> {",
        "    @Override",
        "    public Integer run(Integer input) { return input + 2; }",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/UniquePort.java": [
        "package com.acme;",
        "public interface UniquePort {",
        "    int ping(int v);",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/UniqueAdapter.java": [
        "package com.acme;",
        "public class UniqueAdapter implements UniquePort {",
        "    @Override",
        "    public int ping(int v) { return v * 10; }",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/DomainError.java": [
        "package com.acme;",
        "public class DomainError extends RuntimeException {",
        "    public DomainError(String msg) { super(msg); }",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/BaseCalc.java": [
        "package com.acme;",
        "public class BaseCalc {",
        "    protected final int factor;",
        "    public BaseCalc(int factor) { this.factor = factor; }",
        "    public int scale(int x) { return x * factor; }",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/Service.java": [
        "package com.acme;",
        "import java.util.List;",
        "@Audited(\"svc\")",
        "public class Service extends BaseCalc {",
        "    public record Pair(int left, int right) {}",
        "    public Service() { super(2); }",
        "    public int compute(int v) { return scale(v); }",
        "    public int compute(int v, int offset) { return scale(v) + offset; }",
        "    public int compute(String v) { return Integer.parseInt(v); }",
        "    public int processAll(List<Integer> items) throws DomainError {",
        "        try {",
        "            return items.stream().filter(n -> n > 0).mapToInt(this::compute).sum();",
        "        } catch (RuntimeException ex) {",
        "            throw new DomainError(ex.getMessage());",
        "        }",
        "    }",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/Decoy.java": [
        "package com.acme;",
        "// import com.acme.Service;",
        "public class Decoy {",
        "    String textBlock = \"\"\"",
        "        new Service().compute(1);",
        "        \"\"\";",
        "}",
      ].join("\n"),
      "src/main/java/com/acme/Main.java": [
        "package com.acme;",
        "import java.util.List;",
        "public class Main {",
        "    public static void main(String[] args) {",
        "        Service svc = new Service();",
        "        int a = svc.compute(5);",
        "        int b = svc.compute(5, 3);",
        "        Runner<Integer> poly = new ImplOne();",
        "        int c = poly.run(a);",
        "        UniquePort port = new UniqueAdapter();",
        "        int d = port.ping(b);",
        "        System.out.println(a + b + c + d);",
        "    }",
        "}",
      ].join("\n"),
    });

    const mockVscode = createJavaMockVscode(dir, {
      onCommand: async (cmd, rel, arg1, arg2, { mkUri, mkRange, SK }) => {
        if (cmd === "vscode.executeDefinitionProvider" && rel === "src/main/java/com/acme/Main.java") {
          const line1 = arg2.line + 1;
          if (line1 === 9) {
            return [{ targetUri: mkUri(path.join(dir, "src/main/java/com/acme/Runner.java")), targetRange: mkRange(2, 6, 2, 16), targetSelectionRange: mkRange(2, 6, 2, 9) }];
          }
          if (line1 === 11) {
            return [{ targetUri: mkUri(path.join(dir, "src/main/java/com/acme/UniquePort.java")), targetRange: mkRange(2, 8, 2, 16), targetSelectionRange: mkRange(2, 8, 2, 12) }];
          }
        }
        if (cmd === "vscode.executeImplementationProvider" && rel === "src/main/java/com/acme/Main.java") {
          const line1 = arg2.line + 1;
          if (line1 === 9) {
            // Multiple implementations -> MUST preserve ambiguity!
            return [
              { targetUri: mkUri(path.join(dir, "src/main/java/com/acme/ImplOne.java")), targetRange: mkRange(3, 19, 3, 22), targetSelectionRange: mkRange(3, 19, 3, 22) },
              { targetUri: mkUri(path.join(dir, "src/main/java/com/acme/ImplTwo.java")), targetRange: mkRange(3, 19, 3, 22), targetSelectionRange: mkRange(3, 19, 3, 22) },
            ];
          }
          if (line1 === 11) {
            // Single unique implementation -> resolves!
            return [
              { targetUri: mkUri(path.join(dir, "src/main/java/com/acme/UniqueAdapter.java")), targetRange: mkRange(3, 15, 3, 19), targetSelectionRange: mkRange(3, 15, 3, 19) },
            ];
          }
        }
        return undefined;
      },
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: mockVscode,
      enforceProviderReadiness: true,
      providerWaitMs: 0,
    });

    assert.deepEqual(graph.languages, ["java"]);
    assert.equal(graph.executedTargetCode, false);
    assert.equal(graph.workspaceEdges.some((e) => e.source.includes("Decoy") || e.target.includes("Decoy")), false, "Text block & comments must not create decoy edges");

    // Inheritance edges present
    assert.ok(graph.workspaceEdges.some((e) => e.kind === "inherits" && e.source.endsWith("Service.java") && e.target.endsWith("BaseCalc.java")));
    assert.ok(graph.workspaceEdges.some((e) => e.kind === "inherits" && e.source.endsWith("ImplOne.java") && e.target.endsWith("Runner.java")));

    // Overloaded methods have distinct IDs
    const svcFile = graph.files.find((f) => f.id.endsWith("Service.java"));
    const computeDefs = svcFile.callables.filter((c) => c.name === "compute");
    assert.equal(computeDefs.length, 3);
    assert.equal(new Set(computeDefs.map((c) => c.id)).size, 3);

    // Try/catch and lambda/stream & throws parsed
    const processAll = svcFile.callables.find((c) => c.name === "processAll");
    assert.ok(processAll.throwsTypes.includes("DomainError"));
    const tryBranch = processAll.steps.find((s) => s.kind === "branch" && s.branchKind === "try");
    assert.ok(tryBranch);

    // Entry point Main.main resolved overloads by arity, preserved ambiguous Runner.run, resolved unique UniquePort.ping
    assert.ok(graph.hierarchy.entrySeeds.some((s) => s.file.endsWith("Main.java") && s.entryKind === "java_main"));
    const mainFile = graph.files.find((f) => f.id.endsWith("Main.java"));
    const mainCallable = mainFile.callables.find((c) => c.name === "main");
    const callSteps = mainCallable.steps.filter((s) => s.kind === "call").map((s) => s.call);
    assert.ok(callSteps.some((c) => c.status === "resolved" && c.target.includes("compute(int)")));
    assert.ok(callSteps.some((c) => c.status === "resolved" && c.target.includes("compute(int, int)")));
    assert.ok(callSteps.some((c) => c.status === "resolved" && c.target.includes("UniqueAdapter.ping")));
    const polyCall = callSteps.find((c) => c.target.includes("Runner.run"));
    assert.ok(polyCall && polyCall.status === "unresolved", "Ambiguous multi-impl Runner.run must stay unresolved");
    assert.ok(mainFile.unknownCalls.some((u) => u.ambiguous));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Maven and Gradle project boundaries are honored without running builds", async () => {
  const dir = makeTempDir("cl-v15-boundaries-");
  try {
    writeFiles(dir, {
      "settings.gradle": "include ':core', ':app', ':isolated'\n",
      "core/build.gradle": "plugins { id 'java' }\n",
      "core/src/main/java/com/shared/Util.java": [
        "package com.shared;",
        "public class Util { public static int twice(int x) { return x * 2; } }",
      ].join("\n"),
      "core/src/test/java/com/shared/UtilTestHelper.java": [
        "package com.shared;",
        "public class UtilTestHelper { public static int secretTest() { return 99; } }",
      ].join("\n"),
      "app/build.gradle": "dependencies { implementation project(':core') }\n",
      "app/src/main/java/com/app/App.java": [
        "package com.app;",
        "import com.shared.Util;",
        "import com.shared.UtilTestHelper;",
        "public class App {",
        "    public static void main(String[] args) {",
        "        Util.twice(3);",
        "        UtilTestHelper.secretTest();",
        "    }",
        "}",
      ].join("\n"),
      "isolated/pom.xml": "<project><artifactId>isolated</artifactId></project>\n",
      "isolated/src/main/java/com/iso/IsoMain.java": [
        "package com.iso;",
        "import com.shared.Util;",
        "public class IsoMain {",
        "    public static void main(String[] args) { Util.twice(4); }",
        "}",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      enforceProviderReadiness: false,
    });

    // app -> core main resolves; app -> core test is blocked; isolated -> core is blocked
    assert.ok(graph.workspaceEdges.some((e) => e.source.startsWith("app/") && e.target === "core/src/main/java/com/shared/Util.java"));
    assert.equal(graph.workspaceEdges.some((e) => e.target.includes("UtilTestHelper.java")), false, "main must not resolve test sources");
    assert.equal(graph.workspaceEdges.some((e) => e.source.startsWith("isolated/") && e.target.startsWith("core/")), false, "unrelated project without dependency must stay isolated");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mixed Java + Python + TS + HTML/CSS, disabled-provider gating, Oracle jdk DAP stop, walkthroughs, and headless Edge UI", async () => {
  const dir = makeTempDir("cl-v15-mixed-");
  try {
    writeFiles(dir, {
      "java/Main.java": [
        "package demo;",
        "public class Main {",
        "    public static int runCalc(int x) { return x + 1; }",
        "    public static void main(String[] args) { runCalc(4); }",
        "}",
      ].join("\n"),
      "py/helper.py": "def compute(v):\n    return v * 2\n",
      "web/index.html": '<!DOCTYPE html><html><head><link rel="stylesheet" href="app.css"></head><body><div class="card">Hi</div></body></html>\n',
      "web/app.css": ".card { color: orange; }\n",
    });

    // 1. Disabled Java provider scenario retains Python/HTML/CSS and excludes Java + jdk DAP
    const disabledJavaVscode = {
      SymbolKind: { Class: 4, Method: 5, Function: 11 },
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      Uri: { file: (p) => ({ scheme: "file", fsPath: p, path: p.replace(/\\/g, "/") }) },
      workspace: { isTrusted: true, textDocuments: [], getConfiguration: () => ({ get: (_, fb) => fb }) },
      extensions: {
        all: [
          { id: "ms-python.vscode-pylance", isActive: true, packageJSON: { main: "./s.js" } },
          { id: "vscode.html-language-features", isActive: true, packageJSON: { main: "./h.js" } },
          { id: "vscode.css-language-features", isActive: true, packageJSON: { main: "./c.js" } },
        ],
        getExtension: (id) => (id === "oracle.oracle-java" || id === "redhat.java" ? undefined : { id, isActive: true, packageJSON: { main: "./x.js" } }),
      },
      languages: { getDiagnostics: () => [] },
      commands: {
        async executeCommand(cmd, uri) {
          if (uri?.fsPath?.endsWith(".java")) return undefined;
          return [{ name: "sym", kind: 11, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, children: [] }];
        },
      },
    };

    const gatedGraph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      vscode: disabledJavaVscode,
      enforceProviderReadiness: true,
      providerWaitMs: 0,
    });
    assert.deepEqual(gatedGraph.languages, ["python", "html", "css"]);
    assert.ok(gatedGraph.disabledLanguages.some((d) => d.language === "java" && d.state === "missing"));
    assert.equal(gatedGraph.files.some((f) => f.language === "java"), false);

    const refusedInspect = await inspectWorkspaceFile(dir, "java/Main.java", {
      disabledLanguages: ["java"],
    });
    assert.match(refusedInspect.error, /disabled/i);

    const gatedNav = new NavigationState(gatedGraph);
    const gatedMgr = new LiveDiagnosticsManager({ vscode: { languages: { getDiagnostics: () => [] } }, coalesceMs: 0 });
    gatedMgr.attachGraph(gatedGraph, gatedNav, 1);
    const disabledJdkTracker = gatedMgr.createTrackerForSession({ id: "jdk-disabled", type: "jdk" });
    assert.equal(typeof disabledJdkTracker.onDidSendMessage, "undefined");
    gatedMgr.setPanelInactive();

    // 2. Enabled Java mixed graph + Oracle jdk DAP stop skipping JDK frame 0
    const enabledGraph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      enforceProviderReadiness: false,
    });
    assert.deepEqual(enabledGraph.languages, ["python", "java", "html", "css"]);

    const nav = new NavigationState(enabledGraph);
    const patches = [];
    const mgr = new LiveDiagnosticsManager({
      vscode: { languages: { getDiagnostics: () => [] } },
      coalesceMs: 0,
      onPatch: (p) => patches.push(p),
    });
    mgr.attachGraph(enabledGraph, nav, 1);
    const jdkTracker = mgr.createTrackerForSession({ id: "jdk-1", type: "jdk" });
    jdkTracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "exception", threadId: 1, text: "IllegalStateException" } });
    jdkTracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 1 } });
    jdkTracker.onDidSendMessage({
      type: "response",
      request_seq: 1,
      command: "stackTrace",
      success: true,
      body: {
        stackFrames: [
          { id: 1, name: "Objects.requireNonNull", source: { path: "C:\\jdk\\src\\java.base\\java\\util\\Objects.java" }, line: 208, column: 1 },
          { id: 2, name: "Main.runCalc", source: { path: path.join(dir, "java/Main.java") }, line: 3, column: 10 },
        ],
      },
    });
    const flushed = mgr.flushPending(1);
    assert.ok(flushed);
    const javaDiags = flushed.changedFiles["java/Main.java"] || [];
    assert.equal(javaDiags.length, 1);
    assert.equal(javaDiags[0].originKind, "debugger");
    assert.equal(javaDiags[0].source, "Java Debugger");
    assert.equal(javaDiags[0].line, 3);
    mgr.setPanelInactive();

    // 3. Walkthroughs work across levels
    const wsTour = buildWalkthrough(enabledGraph, { level: "beginner" });
    assert.ok(wsTour.length >= 2);
    const javaFile = enabledGraph.files.find((f) => f.id === "java/Main.java");
    const fileTour = buildFileWalkthrough(javaFile, null, { level: "developer", graph: enabledGraph });
    assert.ok(fileTour.length >= 2);
    const fnTour = buildFunctionWalkthrough(javaFile, javaFile.callables[0].id, enabledGraph, { level: "expert" });
    assert.ok(fnTour.length >= 1);

    // 4. Headless Edge UI verification (if Edge exists)
    if (fs.existsSync(EDGE_PATH)) {
      const html = buildWebviewHtml({
        cspSource: "https://test",
        styleUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.css")).toString(),
        layoutUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).toString(),
        traceUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "dataflowTrace.js")).toString(),
        presentationUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "presentation.js")).toString(),
        scriptUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.js")).toString(),
        nonce: "testnonce",
      });
      const probeHtml = html.replace(
        "</body>",
        `<script nonce="testnonce">
          window.acquireVsCodeApi = () => ({ postMessage() {} });
          window.addEventListener("DOMContentLoaded", () => {
            setTimeout(() => {
              window.postMessage({
                type: "graphData",
                experienceLevel: "developer",
                wireMode: "detailed",
                graph: ${JSON.stringify(enabledGraph)},
                navigation: ${JSON.stringify(nav.getSnapshot())},
                walkthrough: ${JSON.stringify(wsTour)}
              }, "*");
              setTimeout(() => {
                const javaBtn = document.querySelector('[data-lang-filter="java"]');
                const pills = Array.from(document.querySelectorAll('.chip-lang-text.lang-java')).map((el) => el.textContent);
                const danglingWire = document.querySelector('.dangling-wire-group.origin-debugger');
                const aria = danglingWire ? danglingWire.getAttribute('aria-label') : '';
                if (danglingWire) danglingWire.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                const inspText = document.getElementById('inspector-body')?.textContent || '';
                const out = document.createElement('pre');
                out.id = 'edge-probe-result';
                out.textContent = JSON.stringify({ hasJavaFilter: Boolean(javaBtn && !javaBtn.classList.contains('hidden')), pills, aria, inspText });
                document.body.appendChild(out);
              }, 120);
            }, 60);
          });
        </script></body>`
      );
      const htmlFile = path.join(dir, "probe.html");
      fs.writeFileSync(htmlFile, probeHtml, "utf8");
      const dump = execFileSync(EDGE_PATH, ["--headless", "--disable-gpu", "--virtual-time-budget=2500", "--dump-dom", pathToFileURL(htmlFile).toString()], {
        encoding: "utf8",
        timeout: 15000,
      });
      const match = dump.match(/<pre id="edge-probe-result">([\s\S]*?)<\/pre>/);
      assert.ok(match, "Expected headless Edge DOM probe output");
      const parsedProbe = JSON.parse(match[1]);
      assert.equal(parsedProbe.hasJavaFilter, true);
      assert.ok(parsedProbe.pills.includes("JAVA"));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Oracle jdk DAP: reason=breakpoint with Thrown exception local promotes cleanly, rejects ordinary breakpoints/steps/stale replies, clears on resume, and renders UI marker + label", async () => {
  const dir = makeTempDir("cl-v15-jdk-dap-");
  try {
    writeFiles(dir, {
      "src/main/java/com/javapulse/ExceptionDemo.java": [
        "package com.javapulse;",
        "public class ExceptionDemo {",
        "    public static int validateSignal(int reading) {",
        "        if (reading < 0) {",
        "            throw new RuntimeException(\"Negative sensor reading: \" + reading);",
        "        }",
        "        return reading * 2;",
        "    }",
        "    public static void main(String[] args) {",
        "        validateSignal(-5);",
        "    }",
        "}",
      ].join("\n"),
    });

    const graph = await analyzeWorkspace(dir, {
      extensionRoot: EXTENSION_ROOT,
      enforceProviderReadiness: false,
    });
    const nav = new NavigationState(graph);
    const patches = [];
    const mgr = new LiveDiagnosticsManager({
      vscode: { languages: { getDiagnostics: () => [] } },
      coalesceMs: 0,
      onPatch: (p) => patches.push(p),
    });
    mgr.attachGraph(graph, nav, 1);

    const customRequests = [];
    const mockSession = {
      id: "jdk-real-shape",
      type: "jdk",
      async customRequest(cmd, args) {
        customRequests.push({ cmd, args });
        if (cmd === "scopes") {
          const ref = args.frameId === 201 ? 40 : 30;
          return { scopes: [{ name: "Local", presentationHint: "locals", variablesReference: ref, expensive: false }] };
        }
        if (cmd === "variables" && args.variablesReference === 30) {
          return {
            variables: [
              { name: "Thrown exception com.javapulse.PulseException", value: "com.javapulse.PulseException: Negative sensor reading: -5", type: "PulseException", variablesReference: 31 },
              { name: "reading", value: "-5", type: "int", variablesReference: 0 },
            ],
          };
        }
        if (cmd === "variables" && args.variablesReference === 40) {
          // Ordinary breakpoint even with a local variable named `ex` of an exception type MUST NOT trigger!
          return {
            variables: [
              { name: "ex", value: "com.javapulse.PulseException: harmless local", type: "PulseException", variablesReference: 41 },
              { name: "reading", value: "12", type: "int", variablesReference: 0 },
            ],
          };
        }
        return {};
      },
    };

    const tracker = mgr.createTrackerForSession(mockSession);
    const excFileAbs = path.join(dir, "src/main/java/com/javapulse/ExceptionDemo.java");
    const fileId = "src/main/java/com/javapulse/ExceptionDemo.java";

    // 1. Ordinary breakpoint stop (reason="breakpoint", local var is NOT "Thrown exception ...")
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 5 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 1, command: "stackTrace", arguments: { threadId: 5 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 2, command: "scopes", arguments: { frameId: 201 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 3, command: "variables", arguments: { variablesReference: 40 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 1,
      command: "stackTrace",
      success: true,
      body: { stackFrames: [{ id: 201, name: "ExceptionDemo.validateSignal()", source: { path: excFileAbs }, line: 4, column: 0 }] },
    });
    tracker.onDidSendMessage({ type: "response", request_seq: 2, command: "scopes", success: true, body: { scopes: [{ name: "Local", presentationHint: "locals", variablesReference: 40 }] } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 3,
      command: "variables",
      success: true,
      body: { variables: [{ name: "ex", value: "com.javapulse.PulseException: harmless local", type: "PulseException", variablesReference: 41 }] },
    });
    await new Promise((r) => setTimeout(r, 30));
    mgr.flushPending(1);
    assert.equal(patches.some((p) => (p.changedFiles[fileId] || []).length > 0), false, "Ordinary breakpoint must never create a fault");

    // 2. Step stop must never become a fault
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "step", threadId: 5 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 4, command: "stackTrace", arguments: { threadId: 5 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 4,
      command: "stackTrace",
      success: true,
      body: { stackFrames: [{ id: 202, name: "ExceptionDemo.validateSignal()", source: { path: excFileAbs }, line: 5, column: 0 }] },
    });
    await new Promise((r) => setTimeout(r, 30));
    mgr.flushPending(1);
    assert.equal(patches.some((p) => (p.changedFiles[fileId] || []).length > 0), false, "Step stop must never create a fault");

    // 3. Stale reply from an earlier epoch after `continued` must be ignored!
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 5 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 5, command: "stackTrace", arguments: { threadId: 5 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 6, command: "scopes", arguments: { frameId: 203 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 7, command: "variables", arguments: { variablesReference: 30 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 5,
      command: "stackTrace",
      success: true,
      body: { stackFrames: [{ id: 203, name: "ExceptionDemo.validateSignal()", source: { path: excFileAbs }, line: 5, column: 0 }] },
    });
    tracker.onDidSendMessage({ type: "response", request_seq: 6, command: "scopes", success: true, body: { scopes: [{ name: "Local", presentationHint: "locals", variablesReference: 30 }] } });
    // Now resume happens BEFORE late variables reply (seq 7) arrives!
    tracker.onDidSendMessage({ type: "event", event: "continued", body: { threadId: 5, allThreadsContinued: false } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 7,
      command: "variables",
      success: true,
      body: { variables: [{ name: "Thrown exception com.javapulse.PulseException", value: "com.javapulse.PulseException: Negative sensor reading: -5", type: "PulseException" }] },
    });
    await new Promise((r) => setTimeout(r, 30));
    mgr.flushPending(1);
    assert.equal(patches.some((p) => (p.changedFiles[fileId] || []).length > 0), false, "Stale variables reply after resume must be ignored");

    // 4. Real Oracle uncaught exception shape: stopped reason="breakpoint" + customRequest scopes/variables (never evaluate!)
    customRequests.length = 0;
    tracker.onDidSendMessage({ type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 5 } });
    tracker.onWillReceiveMessage({ type: "request", seq: 8, command: "stackTrace", arguments: { threadId: 5 } });
    tracker.onDidSendMessage({
      type: "response",
      request_seq: 8,
      command: "stackTrace",
      success: true,
      body: {
        stackFrames: [
          { id: 1, name: "ExceptionDemo.validateSignal()", source: { path: excFileAbs }, line: 5, column: 0 },
          { id: 2, name: "ExceptionDemo.main()", source: { path: excFileAbs }, line: 10, column: 0 },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    mgr.flushPending(1);

    assert.equal(customRequests.some((r) => r.cmd === "evaluate"), false, "Must never evaluate target code");
    assert.deepEqual(customRequests.map((r) => r.cmd), ["scopes", "variables"]);
    const latestPatch = patches.at(-1);
    assert.ok(latestPatch);
    const diags = latestPatch.changedFiles[fileId] || [];
    assert.equal(diags.length, 1, "Must prevent duplicate exception entries");
    assert.equal(diags[0].originKind, "debugger");
    assert.equal(diags[0].source, "Java Debugger");
    assert.equal(diags[0].code, "PulseException");
    assert.equal(diags[0].line, 5);
    assert.equal(diags[0].message, "com.javapulse.PulseException: Negative sensor reading: -5");
    assert.equal(diags[0].origin.name, "ExceptionDemo.validateSignal");

    // 5. Headless Edge UI renders accessible marker, Java Beginner wording, and no Python hardcoding
    if (fs.existsSync(EDGE_PATH)) {
      graph.files[0].diagnostics = diags;
      graph.diagnostics = diags;
      const html = buildWebviewHtml({
        cspSource: "https://test",
        styleUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.css")).toString(),
        layoutUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "layout.js")).toString(),
        traceUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "dataflowTrace.js")).toString(),
        presentationUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "presentation.js")).toString(),
        scriptUri: pathToFileURL(path.join(EXTENSION_ROOT, "media", "circuit.js")).toString(),
        nonce: "jdkdapnonce",
      });
      const probeHtml = html.replace(
        "</body>",
        `<script nonce="jdkdapnonce">
          window.acquireVsCodeApi = () => ({ postMessage() {} });
          window.addEventListener("DOMContentLoaded", () => {
            setTimeout(() => {
              window.postMessage({
                type: "graphData",
                experienceLevel: "beginner",
                wireMode: "detailed",
                graph: ${JSON.stringify(graph)},
                navigation: ${JSON.stringify(nav.getSnapshot())},
                walkthrough: []
              }, "*");
              setTimeout(() => {
                const dw = document.querySelector('.dangling-wire-group.origin-debugger');
                const aria = dw ? dw.getAttribute('aria-label') : '';
                if (dw) dw.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                const inspText = document.getElementById('inspector-body')?.textContent || '';
                const openBtnDisabled = document.getElementById('btn-open-source')?.disabled;
                const out = document.createElement('pre');
                out.id = 'jdk-ui-probe';
                out.textContent = JSON.stringify({ aria, inspText, openBtnDisabled });
                document.body.appendChild(out);
              }, 140);
            }, 60);
          });
        </script></body>`
      );
      const htmlFile = path.join(dir, "probe-ui.html");
      fs.writeFileSync(htmlFile, probeHtml, "utf8");
      const dump = execFileSync(EDGE_PATH, ["--headless", "--disable-gpu", "--virtual-time-budget=2500", "--dump-dom", pathToFileURL(htmlFile).toString()], {
        encoding: "utf8",
        timeout: 15000,
      });
      const m = dump.match(/<pre id="jdk-ui-probe">([\s\S]*?)<\/pre>/);
      assert.ok(m);
      const uiRes = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
      assert.match(uiRes.aria, /Java stopped on an exception from Java Debugger/i);
      assert.match(uiRes.inspText, /Java paused here because an exception was raised/i);
      assert.equal(/Python paused/i.test(uiRes.inspText), false);
      assert.equal(uiRes.openBtnDisabled, false);
    }

    // 6. Clears cleanly on resume / continue
    tracker.onDidSendMessage({ type: "event", event: "continued", body: { threadId: 5, allThreadsContinued: false } });
    await new Promise((r) => setTimeout(r, 20));
    mgr.flushPending(1);
    const clearedPatch = patches.at(-1);
    assert.deepEqual(clearedPatch.changedFiles[fileId], []);
    mgr.setPanelInactive();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
