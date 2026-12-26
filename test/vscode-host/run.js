const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { runDebugpyStdioSmoke } = require("./debugpy-dap-smoke");

const EXTENSION_ROOT = path.resolve(__dirname, "..", "..");
const TEST_RUNNER = path.join(__dirname, "index.js");
const TIMEOUT_MS = 45000;

function runCodeHost(workspaceDir, userDataDir) {
  return new Promise((resolve, reject) => {
    const extDir = path.join(os.homedir(), ".vscode", "extensions");
    const args = [
      "--new-window",
      "--wait",
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extDir}`,
      `--extensionDevelopmentPath=${EXTENSION_ROOT}`,
      `--extensionTestsPath=${TEST_RUNNER}`,
      workspaceDir,
    ];
    const child = spawn("code", args, {
      cwd: EXTENSION_ROOT,
      shell: true,
      windowsHide: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch (_) {}
      reject(new Error(`VS Code Extension Host timed out after ${TIMEOUT_MS}ms.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, TIMEOUT_MS);

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function main() {
  const scratchDir = fs.mkdtempSync(path.join(EXTENSION_ROOT, ".test-smoke-"));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-qa-userdata-"));
  const resultPath = path.join(scratchDir, "qa-result.json");
  try {
    fs.writeFileSync(
      path.join(scratchDir, "crash_demo.py"),
      [
        "def trigger_bug():",
        '    raise ValueError("CircuitLens QA")',
        "",
        "trigger_bug()",
        "",
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(scratchDir, "editor_demo.py"),
      "def compute(x):\n    return x + 1\n",
      "utf8"
    );

    const res = await runCodeHost(scratchDir, userDataDir);
    console.log("VS Code exit code:", res.code);
    if (res.stdout.trim()) console.log("STDOUT:", res.stdout.trim());
    if (res.stderr.trim()) console.log("STDERR:", res.stderr.trim());

    if (fs.existsSync(resultPath)) {
      const report = JSON.parse(fs.readFileSync(resultPath, "utf8"));
      console.log("QA_HOST_REPORT:", JSON.stringify(report, null, 2));
      assert.equal(report.errors.length, 0, `Errors in host test: ${report.errors.join("; ")}`);
      assert.equal(report.editorDiagnostics.clearObserved, true);
      if (report.blockedByTrustForDebug) {
        console.log("VS Code Extension Host debugpy blocked by Workspace Trust (isTrusted=false); running fallback real local debugpy DAP stdio smoke on same fixture...");
        const dapReport = await runDebugpyStdioSmoke(scratchDir);
        console.log("QA_DEBUGPY_STDIO_REPORT:", JSON.stringify(dapReport, null, 2));
        assert.equal(dapReport.exceptionObserved.file, "crash_demo.py");
        assert.equal(dapReport.exceptionObserved.line, 2);
        assert.equal(dapReport.exceptionObserved.originId, "fn:crash_demo.py:trigger_bug");
        assert.equal(dapReport.exceptionObserved.originName, "trigger_bug");
        assert.equal(dapReport.jumpTarget.ok, true);
        assert.equal(dapReport.jumpTarget.line, 2);
        assert.equal(dapReport.clearedOnResume, true);
        assert.equal(dapReport.clearedOnStop, true);
      } else {
        assert.equal(report.debuggerDiagnostics.clearedOnResumeOrStop, true);
      }
    } else {
      throw new Error(`No qa-result.json produced (exit code ${res.code})`);
    }
    if (res.code !== 0) {
      throw new Error(`VS Code host exited with non-zero code ${res.code}`);
    }
  } finally {
    try {
      fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
    } catch (_) {}
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
    } catch (_) {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
