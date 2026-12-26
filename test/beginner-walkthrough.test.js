const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { analyzeWorkspace } = require("../src/analyzerRunner");
const { buildWalkthrough, buildFileWalkthrough, buildFunctionWalkthrough } = require("../src/walkthrough");
const { buildDataFlowIndex } = require("../media/dataflowTrace");

const EXTENSION_ROOT = path.resolve(__dirname, "..");
const SAMPLE_PROJECT = path.join(EXTENSION_ROOT, "sample-project");

function collectBeginnerProse(steps) {
  const texts = [];
  for (const s of steps || []) {
    if (s.summary) texts.push(s.summary);
    for (const d of s.details || []) {
      if (d.text) texts.push(d.text);
    }
  }
  return texts.join("\n");
}

function assertCleanBeginnerProse(steps, label) {
  const prose = collectBeginnerProse(steps);
  assert.equal(/\w+\([^)]*\)/.test(prose), false, `${label}: must not contain raw function-call syntax:\n${prose}`);
  assert.equal(/\b[a-zA-Z0-9_]+\/[a-zA-Z0-9_./-]+\.py\b/.test(prose), false, `${label}: must not contain raw slash file paths:\n${prose}`);
  assert.equal(/\b[a-zA-Z0-9_.-]+\.py:\d+\b/.test(prose), false, `${label}: must not contain raw file:line references:\n${prose}`);
  assert.equal(/\((?:s)\)/.test(prose), false, `${label}: must not contain '(s)' placeholders:\n${prose}`);
  assert.equal(/\b0\s+(?:files?|parse-error|inputs?|references?)\b/i.test(prose), false, `${label}: must not report empty '0 ...' stats:\n${prose}`);
  assert.equal(/\bif true\b/i.test(prose), false, `${label}: must not use 'if true':\n${prose}`);
  assert.equal(/\bchoosing between branches\b/i.test(prose), false, `${label}: must not use 'choosing between branches':\n${prose}`);
  assert.equal(/→/.test(prose), false, `${label}: must not use raw arrow chains:\n${prose}`);
  assert.equal(/\b(?:AST|BinOp|DataFlowGraph|arg_pass|branch_merge|scopeId)\b/.test(prose), false, `${label}: must not leak technical jargon:\n${prose}`);
  for (const s of steps || []) {
    for (const d of s.details || []) {
      if (d.label === "What Could Not Be Followed" && d.text) {
        assert.equal(
          /\b(?:static|statically|references?|module|runtime)\b/i.test(d.text),
          false,
          `${label}: beginner warning must avoid static/references/module/runtime:\n${d.text}`
        );
      }
    }
  }
  return prose;
}

test("sample-project Beginner workspace, file, and run_pipeline tours tell a clear anchored story", async () => {
  const graph = await analyzeWorkspace(SAMPLE_PROJECT, { extensionRoot: EXTENSION_ROOT });
  const dfIndex = buildDataFlowIndex(graph.dataFlow);

  // 1. Workspace Beginner tour
  const wsBeg = buildWalkthrough(graph, { mode: "quick", level: "beginner", dfIndex });
  assert.ok(wsBeg.length >= 4);
  const wsProse = assertCleanBeginnerProse(wsBeg, "sample-project workspace Beginner");

  const overview = wsBeg[0];
  const mainFlowDetail = overview.details.find((d) => d.label === "Main Value Flow");
  assert.ok(mainFlowDetail, "Overview should include Main Value Flow");
  assert.equal(mainFlowDetail.filePath, "main.py", "Main Value Flow should anchor at main.py, not models.py");
  assert.ok(mainFlowDetail.traceNodeId, "Main Value Flow should keep interactive traceNodeId");
  assert.ok(!mainFlowDetail.text.includes("sensor id"), "Must not anchor on models.py sensor_id chain");

  const sharedDetail = overview.details.find((d) => d.label === "Shared Foundation");
  assert.ok(sharedDetail && sharedDetail.text.includes("holds shared"), "Shared Foundation should use singular 'holds'");

  const warnDetail = overview.details.find((d) => d.label === "What Could Not Be Followed");
  assert.ok(warnDetail, "Overview should include novice warning for unfollowed connections");
  assert.ok(warnDetail.text.includes("when the program runs"), "Warning should explain dynamic steps plainly");
  assert.ok(warnDetail.text.includes("5 connections"), "Warning should report 5 unfollowed connections");

  const valueFlowStep = wsBeg.find((s) => s.mode === "value_flow");
  assert.ok(valueFlowStep);
  assert.equal(valueFlowStep.filePath, "main.py");
  const journey1 = valueFlowStep.details[0];
  assert.ok(journey1.text.includes("1.") && journey1.text.includes("2.") && journey1.text.includes("3."));
  assert.ok(journey1.text.includes("raw lines") && journey1.text.includes("threshold"));
  assert.ok(journey1.text.includes("Loads readings from raw lines"));
  assert.ok(journey1.text.includes("Checks readings against the threshold to produce alerts"));
  assert.ok(journey1.text.includes("Turns alerts into a report"));
  assert.equal((journey1.text.match(/\bappears\b/gi) || []).length, 1, "Uncertainty should be expressed once per journey");
  assert.ok(!/Passes .* to load readings|gets back readings/.test(journey1.text), "Must not stack raw call name and output");
  assert.ok(!/\bresult\b.*\bresult\b/i.test(wsProse), "Must not repeat 'result' across steps");

  // 2. Targeted run_pipeline Beginner tour
  const mainFile = graph.files.find((f) => f.id === "main.py");
  const runPipeline = mainFile.callables.find((c) => c.name === "run_pipeline");
  const fnBeg = buildFunctionWalkthrough(mainFile, runPipeline.id, graph, { level: "beginner", dfIndex });
  assert.equal(fnBeg.length, 3);
  assertCleanBeginnerProse(fnBeg, "run_pipeline Beginner");

  const [purposeStep, stepsStep, outputStep] = fnBeg;
  assert.ok(!/\b1\./.test(purposeStep.summary), "Step 1 purpose summary must not repeat Step 2 numbered steps");
  assert.ok(purposeStep.summary.includes("appears to turn raw lines into a report"), `Step 1 should summarize start-to-result: ${purposeStep.summary}`);
  assert.ok(purposeStep.summary.includes("threshold"), `Step 1 should mention threshold: ${purposeStep.summary}`);

  assert.equal(stepsStep.details.length, 3);
  assert.equal(stepsStep.details[0].text, "It appears to load readings from raw lines.");
  assert.equal(stepsStep.details[1].text, "It appears to check readings against the threshold to produce alerts.");
  assert.equal(stepsStep.details[2].text, "It appears to turn alerts into a report.");
  assert.ok(stepsStep.details[0].evidence.includes("load_readings(raw_lines)"));
  assert.ok(stepsStep.details[1].evidence.includes("detect_anomalies(readings, threshold=threshold)"));
  assert.ok(stepsStep.details[2].evidence.includes("format_report(alerts)"));

  assert.notEqual(
    outputStep.summary,
    outputStep.details[0].text,
    "Output step summary and What Comes Out detail must not duplicate the same sentence"
  );
  assert.ok(outputStep.details[0].text.includes("alerts") && outputStep.details[0].text.includes("report"));

  // 3. Unresolved / dynamic call honesty in run_optional_plugin
  const ingestFile = graph.files.find((f) => f.id === "pipeline/ingest.py");
  const pluginFn = ingestFile.callables.find((c) => c.name === "run_optional_plugin");
  const pluginBeg = buildFunctionWalkthrough(ingestFile, pluginFn.id, graph, { level: "beginner", dfIndex });
  assertCleanBeginnerProse(pluginBeg, "run_optional_plugin Beginner");
  const pluginOutText = pluginBeg[2].details[0].text;
  assert.ok(
    pluginOutText.includes("cannot be known ahead of time") || pluginOutText.includes("unknown"),
    `Unresolved/dynamic return should not be hallucinated: ${pluginOutText}`
  );
  assert.equal(/\b(?:static|statically|runtime)\b/i.test(pluginBeg[0].summary), false, "Beginner plugin summary must avoid static/runtime");

  // 4. File walkthroughs across sample-project remain clean in Beginner
  for (const f of graph.files) {
    const fileBeg = buildFileWalkthrough(f, dfIndex, { level: "beginner", graph });
    assertCleanBeginnerProse(fileBeg, `file ${f.id} Beginner`);
  }

  // 5. Developer & Expert remain intact
  const fnDev = buildFunctionWalkthrough(mainFile, runPipeline.id, graph, { level: "developer", dfIndex });
  const fnExp = buildFunctionWalkthrough(mainFile, runPipeline.id, graph, { level: "expert", dfIndex });
  assert.ok(fnDev[0].summary.includes("def run_pipeline("));
  assert.ok(fnExp[0].summary.includes("id=fn:main.py:run_pipeline"));
});

test("independent renamed workspace Beginner tours work generally without domain hardcoding", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-beg-indep-"));
  try {
    const files = {
      "shared/__init__.py": "from .schemas import AuditRecord, DEFAULT_CUTOFF\n",
      "shared/schemas.py": [
        "from dataclasses import dataclass",
        "",
        "DEFAULT_CUTOFF = 10.0",
        "",
        "@dataclass",
        "class AuditRecord:",
        "    record_id: str",
        "    amount: float",
      ].join("\n"),
      "stages/reader.py": [
        "from shared.schemas import AuditRecord",
        "",
        "def decode_events(raw_batch):",
        "    events = [AuditRecord(record_id=item, amount=1.0) for item in raw_batch]",
        "    return events",
      ].join("\n"),
      "stages/checker.py": [
        "from shared.schemas import DEFAULT_CUTOFF",
        "",
        "def flag_risky(events, cutoff=DEFAULT_CUTOFF):",
        "    flagged = [ev for ev in events if ev.amount > cutoff]",
        "    return flagged",
        "",
        "def score_band(amount, cutoff):",
        "    if cutoff > 0:",
        "        scaled = amount * cutoff",
        "        adjusted = scaled - cutoff",
        "    else:",
        "        adjusted = amount",
        "    return adjusted",
      ].join("\n"),
      "output/writer.py": [
        "def build_digest(flagged):",
        "    if not flagged:",
        "        return 'none'",
        "    return ','.join(str(x) for x in flagged)",
      ].join("\n"),
      "runner.py": [
        "from shared.schemas import DEFAULT_CUTOFF",
        "from stages.reader import decode_events",
        "from stages.checker import flag_risky",
        "from output.writer import build_digest",
        "",
        "BATCH_SEED = ['a1', 'b2']",
        "",
        "def run_audit(raw_batch, cutoff=DEFAULT_CUTOFF):",
        "    events = decode_events(raw_batch)",
        "    flagged = flag_risky(events, cutoff=cutoff)",
        "    return build_digest(flagged)",
        "",
        "def boot():",
        "    return run_audit(BATCH_SEED)",
        "",
        "if __name__ == '__main__':",
        "    print(boot())",
      ].join("\n"),
      "opaque.py": [
        "def f(a, b, svc):",
        "    t = g(a)",
        "    u = svc.push(t, b)",
        "    return u",
      ].join("\n"),
    };

    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(tmpDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }

    const graph = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
    const dfIndex = buildDataFlowIndex(graph.dataFlow);

    // 1. Workspace Beginner tour anchors at runner.py / run_audit, NOT record_id in shared/schemas.py
    const wsBeg = buildWalkthrough(graph, { mode: "quick", level: "beginner", dfIndex });
    assertCleanBeginnerProse(wsBeg, "independent workspace Beginner");

    const mainFlow = wsBeg[0].details.find((d) => d.label === "Main Value Flow");
    assert.equal(mainFlow.filePath, "runner.py");
    assert.ok(!mainFlow.text.includes("record id"), "Must not start at shared schema field");

    const vfStep = wsBeg.find((s) => s.mode === "value_flow");
    assert.ok(vfStep);
    const j1 = vfStep.details[0].text;
    assert.ok(j1.includes("raw batch") && j1.includes("cutoff"));
    assert.ok(j1.includes("Decodes events from raw batch"));
    assert.ok(j1.includes("Checks events against the cutoff to produce flagged"));
    assert.ok(j1.includes("Turns flagged into a digest"));
    assert.equal((j1.match(/\bappears\b/gi) || []).length, 1);

    // 2. Targeted run_audit Beginner tour
    const runnerFile = graph.files.find((f) => f.id === "runner.py");
    const runAudit = runnerFile.callables.find((c) => c.name === "run_audit");
    const auditBeg = buildFunctionWalkthrough(runnerFile, runAudit.id, graph, { level: "beginner", dfIndex });
    assertCleanBeginnerProse(auditBeg, "run_audit Beginner");
    assert.ok(!/\b1\./.test(auditBeg[0].summary), "Step 1 must not repeat numbered steps");
    assert.ok(auditBeg[0].summary.includes("raw batch") && auditBeg[0].summary.includes("digest") && auditBeg[0].summary.includes("cutoff"));
    assert.equal(auditBeg[1].details[0].text, "It appears to decode events from raw batch.");
    assert.equal(auditBeg[1].details[1].text, "It appears to check events against the cutoff to produce flagged.");
    assert.equal(auditBeg[1].details[2].text, "It appears to turn flagged into a digest.");
    assert.notEqual(auditBeg[2].summary, auditBeg[2].details[0].text);

    // 3. Branching score_band uses concise If / Otherwise without jargon
    const checkerFile = graph.files.find((f) => f.id === "stages/checker.py");
    const scoreBand = checkerFile.callables.find((c) => c.name === "score_band");
    const bandBeg = buildFunctionWalkthrough(checkerFile, scoreBand.id, graph, { level: "beginner", dfIndex });
    assertCleanBeginnerProse(bandBeg, "score_band Beginner");
    const branchStep = bandBeg[1].details.find((d) => d.text.includes("If cutoff is above 0"));
    assert.ok(branchStep && branchStep.text.includes("Otherwise,"), "Condition must use short If / Otherwise phrasing");

    // 4. Opaque & unresolved calls handled honestly without hallucination
    const opaqueFile = graph.files.find((f) => f.id === "opaque.py");
    const fnF = opaqueFile.callables.find((c) => c.name === "f");
    const opaqueBeg = buildFunctionWalkthrough(opaqueFile, fnF.id, graph, { level: "beginner", dfIndex });
    const opaqueProse = assertCleanBeginnerProse(opaqueBeg, "opaque f Beginner");
    assert.ok(opaqueProse.includes("outside the files CircuitLens can see"), "Unresolved calls must say they are outside visible files");
    assert.ok(opaqueProse.includes("unknown"), "Unresolved calls must say returned value is unknown");
    assert.ok(!/\b1\./.test(opaqueBeg[0].summary), "Opaque Step 1 must not repeat numbered steps");
    assert.ok(!/sensor|reading|alert|report|telemetry/i.test(opaqueProse), "Must not leak sample-project words");

    // 5. Beginner opening warning does not conflate syntax errors with unfollowed connections
    const brokenPath = path.join(tmpDir, "broken.py");
    fs.writeFileSync(brokenPath, "def broken(:\n    pass\n", "utf8");
    const graphWithErr = await analyzeWorkspace(tmpDir, { extensionRoot: EXTENSION_ROOT });
    const dfErr = buildDataFlowIndex(graphWithErr.dataFlow);
    const wsErr = buildWalkthrough(graphWithErr, { mode: "quick", level: "beginner", dfIndex: dfErr });
    assertCleanBeginnerProse(wsErr, "workspace with syntax error Beginner");
    const warnErr = wsErr[0].details.find((d) => d.label === "What Could Not Be Followed");
    assert.ok(warnErr);
    assert.ok(warnErr.text.includes("1 file had a syntax issue"), `Syntax error should be stated distinctly: ${warnErr.text}`);
    assert.ok(warnErr.text.includes("We could not follow 2 connections"), `Unfollowed count must not include syntax errors: ${warnErr.text}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
