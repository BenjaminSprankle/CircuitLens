const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_ROOT = path.resolve(__dirname, "..", "..");
const { analyzeWorkspace } = require(path.join(EXTENSION_ROOT, "src", "analyzerRunner"));
const { NavigationState } = require(path.join(EXTENSION_ROOT, "src", "navigationState"));
const { LiveDiagnosticsManager } = require(path.join(EXTENSION_ROOT, "src", "liveDiagnostics"));

function findInstalledDebugpyLibs() {
  const extBase = path.join(os.homedir(), ".vscode", "extensions");
  if (!fs.existsSync(extBase)) return null;
  const dirs = fs.readdirSync(extBase)
    .filter((n) => n.startsWith("ms-python.debugpy-"))
    .sort()
    .reverse();
  for (const d of dirs) {
    const libs = path.join(extBase, d, "bundled", "libs");
    if (fs.existsSync(path.join(libs, "debugpy", "adapter", "__main__.py"))) {
      return { libs, version: d.replace(/^ms-python\.debugpy-/, "") };
    }
  }
  return null;
}

class DapStdioClient {
  constructor(child, tracker) {
    this.child = child;
    this.tracker = tracker;
    this.seq = 1;
    this.buffer = Buffer.alloc(0);
    this.pending = new Map();
    this.eventWaiters = [];

    child.stdout.on("data", (chunk) => this._onData(chunk));
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerStr = this.buffer.slice(0, headerEnd).toString("ascii");
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        this.buffer = this.buffer.slice(headerEnd + 4);
        continue;
      }
      const len = Number(m[1]);
      const total = headerEnd + 4 + len;
      if (this.buffer.length < total) break;
      const jsonStr = this.buffer.slice(headerEnd + 4, total).toString("utf8");
      this.buffer = this.buffer.slice(total);

      const msg = JSON.parse(jsonStr);
      this.tracker.onDidSendMessage(msg);

      if (msg.type === "response" && msg.request_seq != null && this.pending.has(msg.request_seq)) {
        const { resolve, reject } = this.pending.get(msg.request_seq);
        this.pending.delete(msg.request_seq);
        if (msg.success === false) {
          reject(new Error(`DAP ${msg.command} failed: ${msg.message || JSON.stringify(msg)}`));
        } else {
          resolve(msg);
        }
      } else if (msg.type === "event") {
        const remaining = [];
        for (const w of this.eventWaiters) {
          if (w.predicate(msg)) {
            w.resolve(msg);
          } else {
            remaining.push(w);
          }
        }
        this.eventWaiters = remaining;
      }
    }
  }

  sendRequest(command, args = {}) {
    const req = {
      seq: this.seq++,
      type: "request",
      command,
      arguments: args,
    };
    this.tracker.onWillReceiveMessage(req);
    const payload = Buffer.from(JSON.stringify(req), "utf8");
    const frame = Buffer.concat([
      Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, "ascii"),
      payload,
    ]);
    return new Promise((resolve, reject) => {
      this.pending.set(req.seq, { resolve, reject });
      this.child.stdin.write(frame);
    });
  }

  waitForEvent(eventName, predicate = () => true, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for DAP event ${eventName}`));
      }, timeoutMs);
      this.eventWaiters.push({
        predicate: (msg) => msg.event === eventName && predicate(msg),
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
    });
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = predicate();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function runSingleSession(scratchDir, debugpyInfo, clearMode) {
  const graph = await analyzeWorkspace(scratchDir, { extensionRoot: EXTENSION_ROOT });
  const nav = new NavigationState(graph);
  const patches = [];

  const manager = new LiveDiagnosticsManager({
    vscode: { languages: { getDiagnostics: () => [] } },
    coalesceMs: 20,
    onPatch: (p) => patches.push(p),
  });
  manager.attachGraph(graph, nav, 1);

  const session = { id: `real-debugpy-${clearMode}`, type: "debugpy" };
  const tracker = manager.createTrackerForSession(session);

  const env = { ...process.env, PYTHONPATH: debugpyInfo.libs };
  const child = spawn("python", ["-m", "debugpy.adapter"], {
    cwd: scratchDir,
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const client = new DapStdioClient(child, tracker);
  let exceptionObserved = null;
  let jumpTarget = null;
  let cleared = false;

  try {
    await client.sendRequest("initialize", {
      clientID: "circuitlens-qa",
      adapterID: "debugpy",
      pathFormat: "path",
      linesStartAt1: true,
      columnsStartAt1: true,
    });

    const initializedPromise = client.waitForEvent("initialized");
    const launchPromise = client.sendRequest("launch", {
      name: `CircuitLens QA Stdio (${clearMode})`,
      type: "debugpy",
      request: "launch",
      program: path.join(scratchDir, "crash_demo.py"),
      console: "internalConsole",
      justMyCode: true,
      stopOnEntry: false,
    });
    await initializedPromise;

    await client.sendRequest("setExceptionBreakpoints", {
      filters: ["uncaught"],
    });
    const stoppedPromise = client.waitForEvent(
      "stopped",
      (m) => m.body && String(m.body.reason || "").toLowerCase() === "exception"
    );
    await client.sendRequest("configurationDone", {});
    await launchPromise;

    const stoppedEv = await stoppedPromise;
    const threadId = stoppedEv.body && stoppedEv.body.threadId != null ? stoppedEv.body.threadId : 1;

    await client.sendRequest("stackTrace", { threadId, startFrame: 0, levels: 20 });
    await client.sendRequest("exceptionInfo", { threadId });

    const dbgPatch = await waitFor(
      () => patches.find((p) => Array.isArray(p.changedFiles["crash_demo.py"]) && p.changedFiles["crash_demo.py"].some((d) => d.originKind === "debugger")),
      5000,
      "LiveDiagnosticsManager debugger patch"
    );
    const dbgDiag = dbgPatch.changedFiles["crash_demo.py"].find((d) => d.originKind === "debugger");
    exceptionObserved = {
      file: dbgDiag.file,
      line: dbgDiag.line,
      column: dbgDiag.column,
      code: dbgDiag.code,
      source: dbgDiag.source,
      message: dbgDiag.message,
      originType: dbgDiag.origin && dbgDiag.origin.type,
      originId: dbgDiag.origin && dbgDiag.origin.id,
      originName: dbgDiag.origin && dbgDiag.origin.name,
    };

    assert.equal(dbgDiag.file, "crash_demo.py");
    assert.equal(dbgDiag.line, 2);
    assert.equal(dbgDiag.origin && dbgDiag.origin.type, "function");
    assert.equal(dbgDiag.origin && dbgDiag.origin.id, "fn:crash_demo.py:trigger_bug");
    assert.equal(dbgDiag.origin && dbgDiag.origin.name, "trigger_bug");
    assert.ok(dbgDiag.message.includes("ValueError") && dbgDiag.message.includes("CircuitLens QA"));

    const resolvedJump = nav.resolveSourceLocation(dbgDiag.file, dbgDiag.line, dbgDiag.column);
    assert.equal(resolvedJump.ok, true);
    assert.equal(resolvedJump.line, 2);
    assert.equal(path.basename(resolvedJump.absolutePath), "crash_demo.py");
    jumpTarget = {
      ok: resolvedJump.ok,
      file: path.basename(resolvedJump.absolutePath),
      line: resolvedJump.line,
      column: resolvedJump.column,
    };

    const patchIdxBeforeClear = patches.length;
    if (clearMode === "continue") {
      await client.sendRequest("continue", { threadId });
    } else {
      await client.sendRequest("disconnect", { terminateDebuggee: true });
    }
    await waitFor(
      () => patches.slice(patchIdxBeforeClear).find((p) => Array.isArray(p.changedFiles["crash_demo.py"]) && p.changedFiles["crash_demo.py"].length === 0 && p.diagnosticsMeta.debuggerCount === 0),
      5000,
      `debugger exception cleared on ${clearMode}`
    );
    cleared = true;

    if (clearMode === "continue") {
      try {
        await client.sendRequest("disconnect", { terminateDebuggee: true });
      } catch (_) {}
    }
  } finally {
    manager.clearDebugSession(session.id);
    manager.setPanelInactive();
    if (child.exitCode === null && !child.killed) {
      try { child.kill(); } catch (_) {}
    }
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const t = setTimeout(resolve, 2000);
      child.once("close", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  return { exceptionObserved, jumpTarget, cleared };
}

async function runDebugpyStdioSmoke(scratchDir) {
  const debugpyInfo = findInstalledDebugpyLibs();
  assert.ok(debugpyInfo, "Installed ms-python.debugpy bundled libs not found");

  const resumeRun = await runSingleSession(scratchDir, debugpyInfo, "continue");
  const stopRun = await runSingleSession(scratchDir, debugpyInfo, "disconnect");

  return {
    debugpyVersion: debugpyInfo.version,
    exceptionObserved: resumeRun.exceptionObserved,
    jumpTarget: resumeRun.jumpTarget,
    clearedOnResume: resumeRun.cleared,
    clearedOnStop: stopRun.cleared,
  };
}

if (require.main === module) {
  const scratchDir = fs.mkdtempSync(path.join(EXTENSION_ROOT, ".test-smoke-dap-"));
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
  runDebugpyStdioSmoke(scratchDir)
    .then((r) => {
      console.log("REAL_DEBUGPY_STDIO_REPORT:", JSON.stringify(r, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => {
      try {
        fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
      } catch (_) {}
    });
}

module.exports = { runDebugpyStdioSmoke };
