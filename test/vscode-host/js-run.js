const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_ROOT = path.resolve(__dirname, "..", "..");
const TEST_RUNNER = path.join(__dirname, "js-index.js");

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
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-js-smoke-"));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-js-ud-"));
  try {
    fs.writeFileSync(path.join(scratchDir, "package.json"), JSON.stringify({ name: "js-host-smoke", type: "module" }), "utf8");
    fs.writeFileSync(path.join(scratchDir, "math.mjs"), "export function scaleValue(x) {\n  return x * 3;\n}\nexport function makeScaler() {\n  return { applyScale: scaleValue };\n}\n", "utf8");
    fs.writeFileSync(path.join(scratchDir, "legacy.cjs"), "function wrapResult(v) {\n  return `[${v}]`;\n}\nmodule.exports = { wrapResult };\n", "utf8");
    fs.writeFileSync(path.join(scratchDir, "app.js"), 'import { scaleValue, makeScaler } from "./math.mjs";\nimport legacy from "./legacy.cjs";\nexport function runApp(n) {\n  const scaler = makeScaler();\n  const viaProvider = scaler.applyScale(n);\n  return legacy.wrapResult(scaleValue(viaProvider));\n}\nrunApp(4);\n', "utf8");

    const res = await runCodeHost(scratchDir, userDataDir);
    const report = JSON.parse(fs.readFileSync(path.join(scratchDir, "js-host-result.json"), "utf8"));
    console.log("JS_HOST_REPORT:", JSON.stringify(report, null, 2));
    assert.equal(report.errors.length, 0);
    assert.equal(report.editorDiagMapped, true);
    assert.equal(res.code, 0);
  } finally {
    try { fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch (_) {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch (_) {}
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
