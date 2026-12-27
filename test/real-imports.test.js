const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { analyzeWorkspace } = require("../src/analyzerRunner");

test("conditional module imports do not replace resolved parser bindings", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "circuitlens-imports-"));
  try {
    fs.writeFileSync(path.join(root, "helper.py"), "def greet():\n    return 'hello'\n");
    fs.writeFileSync(path.join(root, "app.py"), [
      "from helper import greet",
      "if enabled:",
      "    from unavailable_platform import convert",
      "def run():",
      "    return greet(), convert('x')",
      "",
    ].join("\n"));
    const graph = await analyzeWorkspace(root, { extensionRoot: path.resolve(__dirname, ".."), mode: "full" });
    assert.equal(graph.files.length, 2);
    assert.ok(graph.workspaceEdges.some(e => e.source === "app.py" && e.target === "helper.py" && e.kind === "call"));
    assert.ok(!graph.workspaceEdges.some(e => e.target.includes("unavailable_platform")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
