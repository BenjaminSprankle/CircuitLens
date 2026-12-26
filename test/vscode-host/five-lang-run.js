const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_ROOT = path.resolve(__dirname, "..", "..");
const PULSE_ROOT = path.join(EXTENSION_ROOT, "test", "manual", "TelemetryPulse");
const TEST_RUNNER = path.join(__dirname, "five-lang-index.js");

function runCodeHost(workspaceDir, userDataDir, reportPath) {
  return new Promise((resolve, reject) => {
    const extDir = path.join(os.homedir(), ".vscode", "extensions");
    const args = ["--new-window", "--wait", "--disable-workspace-trust", `--user-data-dir=${userDataDir}`, `--extensions-dir=${extDir}`, `--extensionDevelopmentPath=${EXTENSION_ROOT}`, `--extensionTestsPath=${TEST_RUNNER}`, workspaceDir];
    const child = spawn("code", args, {
      cwd: EXTENSION_ROOT,
      shell: true,
      windowsHide: false,
      env: { ...process.env, CIRCUITLENS_HOST_REPORT_PATH: reportPath },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} reject(new Error(`Timed out\n${stdout}\n${stderr}`)); }, 45000);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function main() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-5lang-ud-"));
  const reportPath = path.join(userDataDir, "five-lang-host-result.json");
  try {
    const res = await runCodeHost(PULSE_ROOT, userDataDir, reportPath);
    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    console.log("FIVE_LANG_HOST_REPORT:", JSON.stringify(report, null, 2));
    assert.equal(report.errors.length, 0);
    assert.equal(report.navOk, true);
    assert.equal(res.code, 0);
  } finally {
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch (_) {}
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
