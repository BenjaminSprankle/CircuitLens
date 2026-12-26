const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_ROOT = path.resolve(__dirname, "..", "..");
const TEST_RUNNER = path.join(__dirname, "v13-providers-index.js");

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
        CIRCUITLENS_V13_SCENARIO: scenario,
        CIRCUITLENS_V13_REPORT_PATH: reportPath,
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

function createMixedFixture(dir) {
  writeFiles(dir, {
    "py/__init__.py": "",
    "py/empty_only.py": "# valid declaration-free file\n",
    "py/helper.py": [
      "class Service:",
      "    def compute(self, x: int) -> int:",
      "        return x * 2",
      "def build_service() -> Service:",
      "    return Service()",
    ].join("\n"),
    "py/stubs_mod.pyi": "def stub_transform(val: int) -> int: ...\n",
    "py/app.py": [
      "from pathlib import Path",
      "from py.helper import Service, build_service",
      "from py import stubs_mod",
      "def call_unannotated(item):",
      "    return item.compute(5)",
      "def run():",
      "    svc = build_service()",
      "    a = call_unannotated(svc)",
      "    b = stubs_mod.stub_transform(a)",
      "    html = Path(__file__).parent.parent / 'web' / 'index.html'",
      "    return b, str(html)",
    ].join("\n"),
    "native/ops.hpp": [
      "#pragma once",
      "namespace calc {",
      "int scale(int x);",
      "double scale(double x);",
      "}",
    ].join("\n"),
    "native/ops.cpp": [
      '#include "ops.hpp"',
      "namespace calc {",
      "int scale(int x) { return x * 2; }",
      "double scale(double x) { return x * 2.5; }",
      "}",
      "int main() {",
      "    return calc::scale(3) + static_cast<int>(calc::scale(1.5));",
      "}",
    ].join("\n"),
    "web/assets/logo.png": "PNG",
    "web/lib.mjs": "export function formatTag(v) { return `[${v}]`; }\n",
    "web/app.js": [
      'import * as lib from "./lib.mjs";',
      "const fmt = lib.formatTag;",
      "/** @param {(v: number) => string} cb */",
      "export function boot(cb) {",
      "  const a = fmt(7);",
      "  return cb ? cb(7) : a;",
      "}",
      "boot(fmt);",
    ].join("\n"),
    "web/style.css": '.hero { color: teal; background-image: url("assets/logo.png"); }\n.unused { color: gray; }\n',
    "web/index.html": [
      "<!DOCTYPE html><html><head>",
      '<link rel="stylesheet" href="style.css">',
      '<script type="module" src="app.js"></script>',
      '</head><body><img src="assets/logo.png"><div class="hero">Hi</div></body></html>',
    ].join("\n"),
  });
}

async function main() {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v13-ws-"));
  const udA = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v13-uda-"));
  const udB = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v13-udb-"));
  const udC = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v13-udc-"));
  try {
    createMixedFixture(wsDir);

    // Run A: All 5 real providers enabled
    const repAPath = path.join(udA, "rep-a.json");
    const resA = await runCodeHost(wsDir, udA, repAPath, "all-enabled", true);
    const repA = JSON.parse(fs.readFileSync(repAPath, "utf8"));
    console.log("V13_HOST_ALL_ENABLED:", JSON.stringify(repA, null, 2));
    assert.equal(repA.errors.length, 0);
    assert.equal(resA.code, 0);

    // Run B: Selectively disable Python & C++ via isolated workspace .vscode/settings.json
    writeFiles(wsDir, {
      ".vscode/settings.json": JSON.stringify({
        "python.languageServer": "None",
        "C_Cpp.intelliSenseEngine": "Disabled",
      }, null, 2),
    });
    const repBPath = path.join(udB, "rep-b.json");
    const resB = await runCodeHost(wsDir, udB, repBPath, "selective-disabled", true);
    const repB = JSON.parse(fs.readFileSync(repBPath, "utf8"));
    console.log("V13_HOST_SELECTIVE_DISABLED:", JSON.stringify(repB, null, 2));
    assert.equal(repB.errors.length, 0);
    assert.equal(resB.code, 0);

    // Run C: Untrusted Restricted Mode (without --disable-workspace-trust)
    fs.rmSync(path.join(wsDir, ".vscode"), { recursive: true, force: true });
    const repCPath = path.join(udC, "rep-c.json");
    const resC = await runCodeHost(wsDir, udC, repCPath, "untrusted", false);
    const repC = JSON.parse(fs.readFileSync(repCPath, "utf8"));
    console.log("V13_HOST_UNTRUSTED:", JSON.stringify(repC, null, 2));
    assert.equal(repC.errors.length, 0);
    assert.equal(resC.code, 0);
  } finally {
    for (const d of [wsDir, udA, udB, udC]) {
      try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch (_) {}
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
