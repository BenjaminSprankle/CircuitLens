const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_ROOT = path.resolve(__dirname, "..", "..");
const TEST_RUNNER = path.join(__dirname, "ts-index.js");

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function runCodeHost(workspaceDir, userDataDir, reportPath, scenario, trustDisabled = true) {
  return new Promise((resolve, reject) => {
    const extDir = path.join(os.homedir(), ".vscode", "extensions");
    const args = ["--new-window", "--wait"];
    if (trustDisabled) args.push("--disable-workspace-trust");
    args.push(
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extDir}`,
      `--extensionDevelopmentPath=${EXTENSION_ROOT}`,
      `--extensionTestsPath=${TEST_RUNNER}`,
      workspaceDir
    );
    const child = spawn("code", args, {
      cwd: EXTENSION_ROOT,
      shell: true,
      windowsHide: false,
      env: {
        ...process.env,
        CIRCUITLENS_V14_SCENARIO: scenario,
        CIRCUITLENS_V14_REPORT_PATH: reportPath,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      reject(new Error(`Timed out (${scenario})\n${stdout}\n${stderr}`));
    }, 55000);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function createTsFixture(dir) {
  writeFiles(dir, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        jsx: "react-jsx",
        allowJs: true,
        baseUrl: ".",
        paths: { "@app/*": ["src/*"] },
      },
      references: [{ path: "./packages/core" }],
    }, null, 2),
    "packages/core/tsconfig.json": JSON.stringify({
      compilerOptions: { composite: true, rootDir: "src", outDir: "dist", module: "NodeNext", moduleResolution: "NodeNext" },
    }, null, 2),
    "packages/core/package.json": JSON.stringify({
      name: "@tsprobe/core",
      type: "module",
      main: "./dist/engine.js",
      types: "./src/contracts.d.ts",
    }, null, 2),
    "packages/core/src/contracts.d.ts": [
      "export interface Packet { value: number; }",
      "export interface MultiRunner { runAmbiguous(x: number): number; }",
      "export interface UniqueWorker { work(x: number): number; }",
    ].join("\n"),
    "packages/core/src/engine.ts": [
      'import type { Packet, MultiRunner, UniqueWorker } from "./contracts.js";',
      "export class RunnerOne implements MultiRunner { runAmbiguous(x: number) { return x + 1; } }",
      "export class RunnerTwo implements MultiRunner { runAmbiguous(x: number) { return x + 2; } }",
      "export class SoloWorker implements UniqueWorker { work(x: number) { return x + 7; } }",
      "export function compute(p: Packet): number;",
      "export function compute(p: number): number;",
      "export function compute(p: Packet | number): number { return typeof p === 'number' ? p * 2 : p.value * 2; }",
    ].join("\n"),
    "src/types.ts": "export interface PanelState { label: string; count: number; }\n",
    "src/format.mts": "export function formatTag(s: string, n: number) { return `${s}:${n}`; }\n",
    "src/legacy.cts": "export function cjsBump(n: number) { return n + 10; }\n",
    "src/legacy_jsx.jsx": [
      'import { formatTag } from "./format.mts";',
      "export function LegacyTag({ n }) { return formatTag('jsx', n); }",
    ].join("\n"),
    "src/widget.tsx": [
      'import type { PanelState } from "./types.js";',
      'import { LegacyTag } from "./legacy_jsx.jsx";',
      "export function Panel({ state }: { state: PanelState }) {",
      "  return <LegacyTag n={state.count} />;",
      "}",
    ].join("\n"),
    "src/decoy.ts": "// import { compute } from '@tsprobe/core';\nexport const decoyVal = 1;\n",
    "src/app.ts": [
      'import type { PanelState } from "@app/types";',
      'import type { MultiRunner, UniqueWorker } from "../packages/core/src/contracts.js";',
      'import { compute } from "@tsprobe/core";',
      'import { cjsBump } from "./legacy.cts";',
      'import { Panel } from "./widget.tsx";',
      "export function bootDashboard(n: number, worker: UniqueWorker, runner?: MultiRunner) {",
      "  const bumped = cjsBump(n);",
      "  const out = compute(bumped);",
      "  const worked = worker.work(out);",
      "  const st: PanelState = { label: 'ok', count: worked };",
      "  Panel({ state: st });",
      "  if (runner) return runner.runAmbiguous(worked);",
      "  return worked;",
      "}",
    ].join("\n"),
  });
}

async function main() {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v14-ws-"));
  const udA = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v14-uda-"));
  const udB = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v14-udb-"));
  try {
    createTsFixture(wsDir);

    const repAPath = path.join(udA, "rep-a.json");
    const resA = await runCodeHost(wsDir, udA, repAPath, "all-enabled", true);
    const repA = JSON.parse(fs.readFileSync(repAPath, "utf8"));
    console.log("V14_TS_HOST_ENABLED:", JSON.stringify(repA, null, 2));
    assert.equal(repA.errors.length, 0);
    assert.equal(resA.code, 0);

    const repBPath = path.join(udB, "rep-b.json");
    const resB = await runCodeHost(wsDir, udB, repBPath, "untrusted", false);
    const repB = JSON.parse(fs.readFileSync(repBPath, "utf8"));
    console.log("V14_TS_HOST_UNTRUSTED:", JSON.stringify(repB, null, 2));
    assert.equal(repB.errors.length, 0);
    assert.equal(resB.code, 0);
  } finally {
    for (const d of [wsDir, udA, udB]) {
      try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch (_) {}
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
