const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

test("fallback parser treats literal delimiters as values inside blocks", () => {
  // Isolate the parser so a failure to advance cannot hang the test runner.
  const parser = path.resolve(__dirname, "../src/jsParser.js");
  const source = [
    'function run(items) {',
    '  while (items.length) {',
    '    const close = "}";',
    '    const open = "{";',
    '    const paren = ")";',
    '    consume(close, open, paren);',
    '  }',
    '  after();',
    '}',
  ].join("\n");
  const code = `const p = require(process.argv[1]).parseJsFile;
    const r = p("fixture.js", process.argv[2], { forceFallbackParser: true });
    console.log(JSON.stringify(r.defs));`;
  const result = spawnSync(process.execPath, ["-e", code, parser, source], {
    encoding: "utf8", timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const defs = JSON.parse(result.stdout);
  const run = defs.find((def) => def.name === "run");
  assert.ok(run);
  assert.deepEqual(run.steps.filter((step) => step.kind === "call").map((step) => step.target),
    ["consume", "after"]);
});
