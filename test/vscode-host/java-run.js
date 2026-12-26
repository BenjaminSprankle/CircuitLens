const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_ROOT = path.resolve(__dirname, "..", "..");
const TEST_RUNNER = path.join(__dirname, "java-index.js");

function checkJdkCapability(jdkHome) {
  const { execFileSync } = require("node:child_process");
  if (!jdkHome) return { ok: false, reason: "missing" };
  const javaExe = path.join(jdkHome, "bin", "java.exe");
  const javacExe = path.join(jdkHome, "bin", "javac.exe");
  if (!fs.existsSync(javaExe) || !fs.existsSync(javacExe)) {
    return { ok: false, reason: "missing java/javac" };
  }
  try {
    const mods = execFileSync(javaExe, ["--list-modules"], { encoding: "utf8", timeout: 5000 });
    const hasJshell = /\bjdk\.jshell@/i.test(mods);
    const verOut = execFileSync(javaExe, ["-version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
    return { ok: hasJshell, hasJshell, jdkHome };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

function resolveIsolatedTestJdkHome() {
  const candidates = [
    process.env.JDK_HOME,
    process.env.JAVA_HOME,
    "C:\\Program Files\\Android\\Android Studio\\jbr",
  ].filter(Boolean);
  for (const c of candidates) {
    const cap = checkJdkCapability(c);
    if (cap.ok) {
      // Also check major version >= 21 for oracle.oracle-java 27.x
      try {
        const { execFileSync } = require("node:child_process");
        const out = execFileSync(path.join(c, "bin", "javac.exe"), ["-version"], { encoding: "utf8", timeout: 5000 });
        const m = out.match(/javac\s+(\d+)/);
        if (m && Number(m[1]) >= 21) return { jdkHome: c, readyForOracleJava: true, reason: out.trim() };
      } catch (_) {}
    }
  }
  const androidJbr = "C:\\Program Files\\Android\\Android Studio\\jbr";
  if (fs.existsSync(path.join(androidJbr, "bin", "javac.exe"))) {
    return {
      jdkHome: androidJbr,
      readyForOracleJava: false,
      reason: "Android Studio JBR 21 lacks jdk.jshell module required by oracle.oracle-java 27.0.1; system JAVA_HOME is JDK 17 (< 21).",
    };
  }
  return { jdkHome: null, readyForOracleJava: false, reason: "No JDK 21+ found" };
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function runCodeHost(workspaceDir, userDataDir, reportPath, scenario, trustDisabled = true, jdkHome = null) {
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
    const childEnv = {
      ...process.env,
      CIRCUITLENS_V15_SCENARIO: scenario,
      CIRCUITLENS_V15_REPORT_PATH: reportPath,
    };
    if (jdkHome) {
      childEnv.JDK_HOME = jdkHome;
      childEnv.JAVA_HOME = jdkHome;
      childEnv.PATH = `${path.join(jdkHome, "bin")}${path.delimiter}${process.env.PATH || ""}`;
    }
    const child = spawn("code", args, {
      cwd: EXTENSION_ROOT,
      shell: true,
      windowsHide: false,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      const repExists = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, "utf8") : "NO_REPORT";
      reject(new Error(`Timed out (${scenario})\nREPORT=${repExists}\nSTDOUT=${stdout}\nSTDERR=${stderr}`));
    }, 95000);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function createJavaFixture(dir, withWeb = false) {
  const files = {
    "src/main/java/com/javapulse/core/Poly.java": [
      "package com.javapulse.core;",
      "public interface Poly {",
      "    int exec(int x);",
      "}",
    ].join("\n"),
    "src/main/java/com/javapulse/core/PolyA.java": [
      "package com.javapulse.core;",
      "public class PolyA implements Poly { public int exec(int x) { return x + 1; } }",
    ].join("\n"),
    "src/main/java/com/javapulse/core/PolyB.java": [
      "package com.javapulse.core;",
      "public class PolyB implements Poly { public int exec(int x) { return x + 2; } }",
    ].join("\n"),
    "src/main/java/com/javapulse/core/Processor.java": [
      "package com.javapulse.core;",
      "public interface Processor<T> { T process(T input); }",
    ].join("\n"),
    "src/main/java/com/javapulse/core/SoloPort.java": [
      "package com.javapulse.core;",
      "public interface SoloPort { int ping(int v); }",
    ].join("\n"),
    "src/main/java/com/javapulse/core/SoloImpl.java": [
      "package com.javapulse.core;",
      "public class SoloImpl implements SoloPort { public int ping(int v) { return v + 10; } }",
    ].join("\n"),
    "src/main/java/com/javapulse/core/ThresholdProcessor.java": [
      "package com.javapulse.core;",
      "public class ThresholdProcessor implements Processor<Integer> {",
      "    private final int scale;",
      "    public ThresholdProcessor(int scale) { this.scale = scale; }",
      "    @Override",
      "    public Integer process(Integer input) { return compute(input); }",
      "    public int compute(int v) { return v * scale; }",
      "    public int compute(int v, int off) { return v * scale + off; }",
      "}",
    ].join("\n"),
    "src/main/java/com/javapulse/App.java": [
      "package com.javapulse;",
      "import com.javapulse.core.*;",
      "public class App {",
      "    public static void main(String[] args) {",
      "        ThresholdProcessor tp = new ThresholdProcessor(2);",
      "        int a = tp.compute(5);",
      "        int b = tp.compute(5, 3);",
      "        Poly p = new PolyA();",
      "        int c = p.exec(a);",
      "        SoloPort s = new SoloImpl();",
      "        int d = s.ping(b);",
      "        System.out.println(c + d);",
      "    }",
      "}",
    ].join("\n"),
  };
  if (withWeb) {
    files["web/app.css"] = ".box { color: orange; }\n";
    files["web/index.html"] = '<!DOCTYPE html><html><head><link rel="stylesheet" href="app.css"></head><body><div class="box">JavaPulse</div></body></html>\n';
  }
  writeFiles(dir, files);
}

async function main() {
  const jdkProbe = resolveIsolatedTestJdkHome();
  const jdkHome = jdkProbe.jdkHome;
  assert.ok(jdkHome, "Expected JDK path for isolated Java host test");

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v15-host-"));
  const wsStandalone = path.join(tempRoot, "ws-standalone");
  const wsMixed = path.join(tempRoot, "ws-mixed");
  const wsDisabled = path.join(tempRoot, "ws-disabled");
  const reportStandalone = path.join(tempRoot, "report-standalone.json");
  const reportMixed = path.join(tempRoot, "report-mixed.json");
  const reportUntrusted = path.join(tempRoot, "report-untrusted.json");
  const reportDisabled = path.join(tempRoot, "report-disabled.json");

  const makeIsolatedProfile = (name, extraSettings = {}) => {
    const pDir = path.join(tempRoot, name);
    writeFiles(pDir, {
      "User/settings.json": JSON.stringify({
        "jdk.jdkhome": jdkHome,
        "security.workspace.trust.enabled": true,
        "security.workspace.trust.startupPrompt": "never",
        ...extraSettings,
      }, null, 2),
    });
    return pDir;
  };

  try {
    createJavaFixture(wsStandalone, false);
    createJavaFixture(wsMixed, true);
    createJavaFixture(wsDisabled, true);

    // 1. Config-disabled Java retains HTML + CSS in real VS Code host (setting in isolated profile only)
    const r3 = await runCodeHost(wsDisabled, makeIsolatedProfile("prof-disabled", { "jdk.enabled": false }), reportDisabled, "config-disabled", true, jdkHome);
    assert.equal(r3.code, 0, `Disabled Java host failed:\n${r3.stdout}\n${r3.stderr}`);
    const j3 = JSON.parse(fs.readFileSync(reportDisabled, "utf8"));
    console.log("DISABLED JAVA REPORT:", JSON.stringify(j3, null, 2));
    assert.deepEqual(j3.errors, []);

    // 2. Untrusted workspace disables Java cleanly in real VS Code host
    const r4 = await runCodeHost(wsStandalone, makeIsolatedProfile("prof-untrusted"), reportUntrusted, "untrusted", false, jdkHome);
    assert.equal(r4.code, 0, `Untrusted Java host failed:\n${r4.stdout}\n${r4.stderr}`);
    const j4 = JSON.parse(fs.readFileSync(reportUntrusted, "utf8"));
    console.log("UNTRUSTED JAVA REPORT:", JSON.stringify(j4, null, 2));
    assert.deepEqual(j4.errors, []);

    if (!jdkProbe.readyForOracleJava) {
      console.log("ORACLE JAVA HOST LIVE LSP SKIPPED (ENVIRONMENT BLOCKER):", jdkProbe.reason);
      return;
    }

    // 3. Standalone Java with Oracle Java provider (trusted, requires full JDK 21+ with jdk.jshell)
    const r1 = await runCodeHost(wsStandalone, makeIsolatedProfile("prof-standalone"), reportStandalone, "all-enabled", true, jdkHome);
    assert.equal(r1.code, 0, `Standalone Java host failed:\n${r1.stdout}\n${r1.stderr}`);
    const j1 = JSON.parse(fs.readFileSync(reportStandalone, "utf8"));
    console.log("STANDALONE JAVA REPORT:", JSON.stringify(j1, null, 2));
    assert.deepEqual(j1.errors, []);

    // 4. Mixed Java + HTML + CSS (trusted, requires full JDK 21+ with jdk.jshell)
    const r2 = await runCodeHost(wsMixed, makeIsolatedProfile("prof-mixed"), reportMixed, "mixed", true, jdkHome);
    assert.equal(r2.code, 0, `Mixed Java host failed:\n${r2.stdout}\n${r2.stderr}`);
    const j2 = JSON.parse(fs.readFileSync(reportMixed, "utf8"));
    console.log("MIXED JAVA REPORT:", JSON.stringify(j2, null, 2));
    assert.deepEqual(j2.errors, []);

    // 5. Real Oracle jdk F5 uncaught exception breakpoint on JavaPulse (cleaned up after)
    const javaPulseDir = path.join(EXTENSION_ROOT, "test", "manual", "JavaPulse");
    const reportF5 = path.join(tempRoot, "report-f5.json");
    try {
      const r5 = await runCodeHost(javaPulseDir, makeIsolatedProfile("prof-f5"), reportF5, "f5-exception", true, jdkHome);
      assert.equal(r5.code, 0, `F5 Java host failed:\n${r5.stdout}\n${r5.stderr}`);
      const j5 = JSON.parse(fs.readFileSync(reportF5, "utf8"));
      console.log("F5 EXCEPTION JAVA REPORT:", JSON.stringify(j5, null, 2));
      assert.deepEqual(j5.errors, []);
      assert.equal(j5.dapMapped, true);
      assert.equal(j5.f5ClearedAfterResume, true);
    } finally {
      try {
        fs.rmSync(path.join(javaPulseDir, "target"), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (_) {}
    }
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (_) {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
