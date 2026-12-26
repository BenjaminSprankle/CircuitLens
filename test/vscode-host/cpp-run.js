const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_ROOT = path.resolve(__dirname, "..", "..");
const TEST_RUNNER = path.join(__dirname, "cpp-index.js");

function runCodeHost(workspaceDir, userDataDir) {
  return new Promise((resolve, reject) => {
    const extDir = path.join(os.homedir(), ".vscode", "extensions");
    const args = ["--new-window", "--wait", "--disable-workspace-trust", `--user-data-dir=${userDataDir}`, `--extensions-dir=${extDir}`, `--extensionDevelopmentPath=${EXTENSION_ROOT}`, `--extensionTestsPath=${TEST_RUNNER}`, workspaceDir];
    const child = spawn("code", args, { cwd: EXTENSION_ROOT, shell: true, windowsHide: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} reject(new Error(`Timed out\n${stdout}\n${stderr}`)); }, 45000);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function main() {
  const scratchDir = fs.mkdtempSync(path.join(EXTENSION_ROOT, ".test-cpp-smoke-"));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-cpp-ud-"));
  try {
    fs.writeFileSync(path.join(scratchDir, "math_ops.hpp"), "#pragma once\nnamespace demo {\nclass Calculator {\npublic:\n    int compute(int x);\n};\n}\n", "utf8");
    fs.writeFileSync(path.join(scratchDir, "math_ops.cpp"), '#include "math_ops.hpp"\nnamespace demo {\nint Calculator::compute(int x) {\n    return x * 2;\n}\n}\n', "utf8");
    fs.writeFileSync(path.join(scratchDir, "main.cpp"), '#include "math_ops.hpp"\nint main() {\n    demo::Calculator calc;\n    return calc.compute(3);\n}\n', "utf8");

    const res = await runCodeHost(scratchDir, userDataDir);
    const report = JSON.parse(fs.readFileSync(path.join(scratchDir, "cpp-host-result.json"), "utf8"));
    console.log("CPP_HOST_REPORT:", JSON.stringify(report, null, 2));
    assert.equal(report.errors.length, 0);
    assert.equal(report.editorDiagMapped, true);
    assert.equal(res.code, 0);
  } finally {
    try { fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch (_) {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch (_) {}
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
