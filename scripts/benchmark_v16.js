#!/usr/bin/env node
"use strict";

/**
 * Reproducible benchmark comparing CircuitLens v1.6 (Phases 1-4) against v1.5 baseline (git archive HEAD)
 * across Cold, Repeat (unchanged), and Single-File-Edit scans on synthetic multi-language workspaces.
 *
 * Never checks out or mutates HEAD; extracts baseline into a temporary directory via `git archive HEAD`.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..");

function buildSyntheticCorpus(targetDir, scaleMultiplier = 1) {
  const write = (rel, content) => {
    const abs = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  };

  write(
    ".circuitlens.json",
    JSON.stringify({
      webRoots: [
        { path: "apps/portal/public", urlPrefix: "/" },
        { path: "apps/docs/public", urlPrefix: "/docs" },
      ],
    })
  );
  write(
    "apps/portal/vite.config.ts",
    `export default { root: "public", server: { proxy: { "/api": "http://localhost:8010" } } };\n`
  );

  // Generate synthetic Python, JS, TS, Java, HTML, CSS files
  const pyFiles = 12 * scaleMultiplier;
  for (let i = 0; i < pyFiles; i += 1) {
    const imp = i > 0 ? `from svc.mod_${i - 1} import step_${i - 1}\n` : "";
    write(
      `svc/mod_${i}.py`,
      `${imp}def step_${i}(x: int) -> int:\n    return ${i > 0 ? `step_${i - 1}(x) + ` : ""}${i + 1}\n`
    );
  }
  write(
    "svc/server.py",
    [
      "from fastapi import FastAPI",
      "import uvicorn",
      "from svc.mod_0 import step_0",
      "app = FastAPI()",
      '@app.get("/api/status")',
      "def get_status():",
      "    return {'val': step_0(1)}",
      'if __name__ == "__main__":',
      "    uvicorn.run(app, port=8010)",
    ].join("\n")
  );

  const jsFiles = 15 * scaleMultiplier;
  for (let i = 0; i < jsFiles; i += 1) {
    const imp = i > 0 ? `import { fn_${i - 1} } from "./mod_${i - 1}.js";\n` : "";
    write(
      `apps/portal/public/js/mod_${i}.js`,
      `${imp}export function fn_${i}(n) { return ${i > 0 ? `fn_${i - 1}(n) + ` : ""}${i}; }\n`
    );
  }
  write(
    "apps/portal/public/js/app.js",
    `import { fn_0 } from "./mod_0.js";\nexport function start() { fetch("/api/status"); return fn_0(5); }\nwindow.location = "/about.html";\nstart();\n`
  );

  const tsFiles = 12 * scaleMultiplier;
  for (let i = 0; i < tsFiles; i += 1) {
    const imp = i > 0 ? `import { tsFn_${i - 1} } from "./ts_${i - 1}";\n` : "";
    write(
      `apps/docs/src/ts_${i}.ts`,
      `${imp}export interface Item_${i} { id: number; }\nexport function tsFn_${i}(x: number): number { return ${i > 0 ? `tsFn_${i - 1}(x) + ` : ""}x + ${i}; }\n`
    );
  }

  const javaFiles = 10 * scaleMultiplier;
  for (let i = 0; i < javaFiles; i += 1) {
    const call = i > 0 ? `Helper_${i - 1}.calc(n)` : "n + 1";
    write(
      `java/src/demo/Helper_${i}.java`,
      `package demo;\npublic class Helper_${i} {\n  public static int calc(int n) { return ${call}; }\n}\n`
    );
  }
  write(
    "java/src/demo/MainApp.java",
    `package demo;\npublic class MainApp {\n  public static void main(String[] args) { Helper_0.calc(10); }\n}\n`
  );

  const webPairs = 12 * scaleMultiplier;
  write("apps/portal/public/about.html", "<!doctype html><html><body><h1>About</h1></body></html>\n");
  for (let i = 0; i < webPairs; i += 1) {
    write(
      `apps/portal/public/css/style_${i}.css`,
      `.card-${i} { color: #333; padding: ${i + 2}px; }\n.btn-${i}:hover { opacity: 0.9; }\n`
    );
    write(
      `apps/portal/public/page_${i}.html`,
      `<!doctype html><html><head><link rel="stylesheet" href="/css/style_${i}.css"><script src="/js/app.js"></script></head><body><div class="card-${i}"><button class="btn-${i}">Go</button></div><a href="/about.html">About</a></body></html>\n`
    );
  }
}

function runWorkerScript(codeRoot, corpusDir) {
  // Runs in an isolated Node subprocess with deterministic mocked VS Code provider commands
  const workerSrc = `
    const path = require("path");
    const fs = require("fs");
    const { analyzeWorkspace } = require(${JSON.stringify(path.join(codeRoot, "src", "analyzerRunner.js"))});
    const { ProviderRuntime } = require(${JSON.stringify(path.join(codeRoot, "src", "providerRuntime.js"))});
    let WorkspaceIncrementalCache = null;
    try {
      ({ WorkspaceIncrementalCache } = require(${JSON.stringify(path.join(codeRoot, "src", "incrementalCache.js"))}));
    } catch (_) {}

    const root = ${JSON.stringify(corpusDir)};
    let providerCalls = 0;
    const fakeVscode = {
      Uri: { file: (p) => ({ scheme: "file", fsPath: p, path: p.replace(/\\\\/g, "/") }) },
      Position: class { constructor(l, c) { this.line = l; this.character = c; } },
      SymbolKind: { Function: 11, Class: 4, File: 0, Method: 5 },
      extensions: {
        all: [
          { id: "ms-python.vscode-pylance", isActive: true },
          { id: "vscode.typescript-language-features", isActive: true },
          { id: "redhat.java", isActive: true },
          { id: "vscode.html-language-features", isActive: true },
          { id: "vscode.css-language-features", isActive: true },
        ],
        getExtension: (id) => ({ id, isActive: true }),
      },
      workspace: {
        isTrusted: true,
        textDocuments: [],
        getConfiguration: () => ({ get: (_k, d) => d }),
      },
      commands: {
        executeCommand: async (cmd, arg0) => {
          providerCalls += 1;
          if (cmd === "vscode.executeDocumentSymbolProvider") {
            const p = String(arg0?.fsPath || arg0 || "");
            return [{ name: path.basename(p), kind: 11, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 5 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, children: [] }];
          }
          if (cmd === "vscode.executeDefinitionProvider" || cmd === "vscode.executeImplementationProvider" || cmd === "vscode.executeReferenceProvider") {
            return [];
          }
          if (cmd === "vscode.prepareCallHierarchy") {
            const p = String(arg0?.fsPath || arg0 || "");
            return [{ name: path.basename(p), kind: 11, uri: arg0, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 5 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } }];
          }
          if (cmd === "vscode.provideOutgoingCalls") {
            return [{ to: { name: "callee", kind: 11, uri: arg0?.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } }, fromRanges: [] }];
          }
          return [];
        },
      },
    };

    const runtime = new ProviderRuntime({ vscode: fakeVscode });
    const incCache = WorkspaceIncrementalCache ? new WorkspaceIncrementalCache() : null;

    const measure = async (fn) => {
      const cpu0 = process.cpuUsage();
      const t0 = performance.now();
      const res = await fn();
      const elapsedMs = performance.now() - t0;
      const cpu = process.cpuUsage(cpu0);
      const mem = process.memoryUsage();
      return {
        elapsedMs,
        cpuUserMs: cpu.user / 1000,
        cpuSystemMs: cpu.system / 1000,
        cpuTotalMs: (cpu.user + cpu.system) / 1000,
        heapUsedMb: mem.heapUsed / (1024 * 1024),
        rssMb: mem.rss / (1024 * 1024),
        fileCount: res.files?.length || 0,
        edgeCount: res.workspaceEdges?.length || 0,
      };
    };

    (async () => {
      const opts = () => ({
        vscode: fakeVscode,
        providerRuntime: runtime,
        ...(incCache ? { incrementalCache: incCache } : {}),
        enforceProviderReadiness: true,
        providerWaitMs: 0,
      });

      const coldCalls0 = providerCalls;
      const cold = await measure(() => analyzeWorkspace(root, opts()));
      cold.providerCalls = providerCalls - coldCalls0;

      const repeats = [];
      for (let i = 0; i < 3; i += 1) {
        const rc0 = providerCalls;
        const r = await measure(() => analyzeWorkspace(root, opts()));
        r.providerCalls = providerCalls - rc0;
        repeats.push(r);
      }

      // Single-file JS edit + invalidation
      const editAbs = path.join(root, "apps/portal/public/js/mod_0.js");
      fs.writeFileSync(editAbs, "export function fn_0(n) { return n + 100; }\\nexport function fn_0b() { return 1; }\\n", "utf8");
      runtime.invalidateUri(editAbs);
      if (incCache) incCache.invalidateUri(editAbs);

      const ec0 = providerCalls;
      const afterEdit = await measure(() => analyzeWorkspace(root, opts()));
      afterEdit.providerCalls = providerCalls - ec0;

      const avg = (arr, k) => arr.reduce((s, x) => s + x[k], 0) / arr.length;
      const repeatMean = {
        elapsedMs: avg(repeats, "elapsedMs"),
        cpuTotalMs: avg(repeats, "cpuTotalMs"),
        heapUsedMb: Math.max(...repeats.map((x) => x.heapUsedMb)),
        rssMb: Math.max(...repeats.map((x) => x.rssMb)),
        providerCalls: avg(repeats, "providerCalls"),
        fileCount: repeats[0].fileCount,
        edgeCount: repeats[0].edgeCount,
      };

      console.log(JSON.stringify({
        cold,
        repeatMean,
        afterEdit,
        incStats: incCache ? incCache.stats : null,
        runtimeStats: runtime.stats,
      }));
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `;

  const res = execFileSync(process.execPath, ["-e", workerSrc], {
    cwd: codeRoot,
    encoding: "utf8",
    timeout: 60000,
  });
  return JSON.parse(res.trim());
}

function main() {
  const baselineDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v15-baseline-"));
  const corpusDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v16-bench-corpus-"));
  try {
    // Archive HEAD cleanly without touching working tree
    const tarBuf = execFileSync("git", ["archive", "--format=tar", "HEAD"], {
      cwd: REPO_ROOT,
      maxBuffer: 128 * 1024 * 1024,
    });
    const tarRes = spawnSync("tar", ["-xf", "-", "-C", baselineDir], {
      input: tarBuf,
      encoding: "utf8",
    });
    if (tarRes.status !== 0) {
      throw new Error(`tar extract failed: ${tarRes.stderr}`);
    }

    buildSyntheticCorpus(corpusDir, 2); // ~146 multi-language files across 6 languages

    // Run baseline v1.5 and v1.6 on separate copies OR reset modified file between runs
    const v15Stats = runWorkerScript(baselineDir, corpusDir);
    // Reset edited file back before v1.6 cold run so both see identical inputs
    fs.writeFileSync(
      path.join(corpusDir, "apps/portal/public/js/mod_0.js"),
      "export function fn_0(n) { return 0; }\n",
      "utf8"
    );
    const v16Stats = runWorkerScript(REPO_ROOT, corpusDir);

    const fmt = (n) => Number(n).toFixed(1);
    const summary = {
      corpusFiles: v16Stats.cold.fileCount,
      baselineCommit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim(),
      proxyNote: "Mocked synchronous/fast VS Code provider commands; Python AST work runs in external child process (Python CPU is in elapsedMs, Node CPU is process.cpuUsage).",
      v15: v15Stats,
      v16: v16Stats,
      comparison: {
        coldElapsedRatio: `${fmt(v16Stats.cold.elapsedMs)}ms vs ${fmt(v15Stats.cold.elapsedMs)}ms`,
        repeatElapsedSpeedup: `${fmt(v15Stats.repeatMean.elapsedMs / Math.max(0.1, v16Stats.repeatMean.elapsedMs))}x (${fmt(v16Stats.repeatMean.elapsedMs)}ms vs ${fmt(v15Stats.repeatMean.elapsedMs)}ms)`,
        repeatNodeCpuSpeedup: `${fmt(v15Stats.repeatMean.cpuTotalMs / Math.max(0.1, v16Stats.repeatMean.cpuTotalMs))}x (${fmt(v16Stats.repeatMean.cpuTotalMs)}ms vs ${fmt(v15Stats.repeatMean.cpuTotalMs)}ms)`,
        repeatProviderCalls: `${fmt(v16Stats.repeatMean.providerCalls)} vs ${fmt(v15Stats.repeatMean.providerCalls)}`,
        editElapsedSpeedup: `${fmt(v15Stats.afterEdit.elapsedMs / Math.max(0.1, v16Stats.afterEdit.elapsedMs))}x (${fmt(v16Stats.afterEdit.elapsedMs)}ms vs ${fmt(v15Stats.afterEdit.elapsedMs)}ms)`,
        editNodeCpuSpeedup: `${fmt(v15Stats.afterEdit.cpuTotalMs / Math.max(0.1, v16Stats.afterEdit.cpuTotalMs))}x (${fmt(v16Stats.afterEdit.cpuTotalMs)}ms vs ${fmt(v15Stats.afterEdit.cpuTotalMs)}ms)`,
        editProviderCalls: `${v16Stats.afterEdit.providerCalls} vs ${v15Stats.afterEdit.providerCalls}`,
      },
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    fs.rmSync(baselineDir, { recursive: true, force: true });
    fs.rmSync(corpusDir, { recursive: true, force: true });
  }
}

main();
