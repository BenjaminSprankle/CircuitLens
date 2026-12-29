const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { analyzeWorkspace } = require("../src/analyzerRunner");
const { loadTypeScriptCompiler } = require("../src/tsAstHelper");

function compiler() {
  const installed = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code");
  const appRoots = [process.env.CL_TOUCHUP_TS_APP];
  if (installed && fs.existsSync(installed)) {
    appRoots.push(path.join(installed, "resources", "app"));
    for (const entry of fs.readdirSync(installed)) appRoots.push(path.join(installed, entry, "resources", "app"));
  }
  return loadTypeScriptCompiler() || appRoots.filter(Boolean).map((tsAppRoot) => loadTypeScriptCompiler({ tsAppRoot })).find(Boolean);
}

async function scan(files, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-v19-flow-"));
  try {
    for (const [rel, data] of Object.entries(files)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, "utf8");
    }
    return await analyzeWorkspace(dir, options);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const tsModule = compiler();
test("Corroborates an exact nested Node web root through aliases and a constructor", { skip: !tsModule }, async () => {
  const source = [
    "import diskPath from 'node:path';",
    "import { fileURLToPath as unpack } from 'node:url';",
    "import { Presenter as Handler } from './presenter.ts';",
    "const marker = unpack(import.meta.url);",
    "const repository = diskPath.resolve(diskPath.dirname(marker), '..');",
    "function directory(prefix: string, name: string) { const result = diskPath.join(prefix, name); return result; }",
    "const spare = diskPath.join(repository, 'spare');",
    "const chosen = directory(repository, 'projected');",
    "const context = { references: { prefix: chosen } };",
    "const alias = context;",
    "new Handler(alias);",
  ].join("\n");
  const presenter = [
    "import { resolve as locate } from 'node:path';",
    "import { readFileSync as read } from 'node:fs';",
    "export class Presenter {",
    "  private readonly origin: any;",
    "  constructor(picked: any) { const copy = picked; this.origin = copy; }",
    "  display(subject: string, response: any) {",
    "    const resolved = locate(this.origin.references.prefix, subject);",
    "    const data = read(resolved);",
    "    response.end(data);",
    "  }",
    "}",
  ].join("\n");
  const files = {
    "server/bootstrap.ts": source,
    "server/presenter.ts": presenter,
    "projected/index.html": '<link rel="stylesheet" href="/style/theme.css"><link rel="stylesheet" href="/theme.css"><script src="/scripts/init.js"></script><link rel="stylesheet" href="/scripts/../style/theme.css"><main class="x">hello</main>',
    "projected/style/theme.css": ".x { color: blue; }",
    "projected/scripts/init.js": "console.log('fixture');",
    "spare/other/theme.css": ".x { color: red; }",
  };
  const options = { tsModule };
  const projected = await scan(files, options);
  const page = projected.files.find((f) => f.id === "projected/index.html");
  assert.equal(page.metrics.matchedSelectors, 1);
  assert.deepEqual(page.webMeta.reachableCss, ["projected/style/theme.css"]);
  assert.ok(projected.workspaceEdges.some((e) => e.kind === "script_ref" && e.target === "projected/scripts/init.js"));
  assert.ok(page.webMeta.resourceCoverage.items.some((i) => i.rawTarget === "/theme.css" && i.status === "unresolved"));
  assert.ok(page.webMeta.resourceCoverage.items.some((i) => i.rawTarget.includes("/../") && i.status === "unresolved"));

  const cssTarget = (graph) => graph.workspaceEdges.find((e) => e.kind === "stylesheet" && e.source === "projected/index.html")?.target;
  const variants = [
    [{ ...files, "server/bootstrap.ts": source.replace("new Handler(alias);", "alias.references.prefix = spare;\nnew Handler(alias);") }, options],
    [{ ...files, "server/bootstrap.ts": source.replace("const chosen", "let chosen") }, options],
    [{ ...files, "server/presenter.ts": presenter.replace("response.end(data);", "this.origin = {};\n    response.end(data);") }, options],
    [{ ...files, "server/bootstrap.ts": source + "\nnew Handler({ references: { prefix: spare } });" }, options],
    [{ ...files, "spare/style/theme.css": ".x {}", "spare/scripts/init.js": "void 0;" }, options],
  ];
  for (const [variant, opts] of variants) assert.equal(cssTarget(await scan(variant, opts)), undefined);
  const configured = await scan({
    ...files,
    "spare/style/theme.css": ".x { color: red; }",
  }, { ...options, webRoots: [{ path: "spare" }] });
  assert.equal(cssTarget(configured), "spare/style/theme.css");
  const prefixed = await scan({
    ...files,
    "spare/theme.css": ".x { color: red; }",
  }, { ...options, webRoots: [{ path: "spare", urlPrefix: "/style" }] });
  assert.equal(cssTarget(prefixed), "spare/theme.css");
});

test("Associates a configured worker's explicit POST with a conditional Java main listener", async () => {
  const java = [
    "import com.sun.net.httpserver.HttpServer;",
    "import java.net.InetSocketAddress;",
    "public class Clockwork {",
    "  private final int ticket;",
    "  private HttpServer socket;",
    "  Clockwork(int supplied) {",
    "    int saved = carry(supplied);",
    "    this.ticket = saved;",
    "  }",
    "  static int carry(int number) { return number; }",
    "  void open() throws Exception {",
    '    socket = HttpServer.create(new InetSocketAddress("127.0.0.1", this.ticket), 0);',
    '    socket.createContext("/submit", this::accept);',
    "    socket.start();",
    "  }",
    "  void accept(com.sun.net.httpserver.HttpExchange msg) {",
    '    if (!"POST".equalsIgnoreCase(msg.getRequestMethod())) return;',
    "  }",
    "  public static void main(String[] argv) throws Exception {",
    "    int irrelevant = 9199;",
    "    int chosen = 9317;",
    "    for (int i = 0; i < argv.length - 1; i++) {",
    '      if ("--different".equals(argv[i])) { chosen = Integer.parseInt(argv[i + 1]); }',
    "    }",
    "    Clockwork app = new Clockwork(chosen);",
    "    app.open();",
    "  }",
    "}",
  ].join("\n");
  const settings = [
    "import json",
    "from dataclasses import dataclass",
    "from pathlib import Path",
    "_FILE = Path(__file__).resolve().parents[1] / 'data' / 'values.json'",
    "@dataclass",
    "class Destination:",
    "    number: int",
    "    machine: str",
    "    protocol: str",
    "    def assemble(self, tail):",
    '        return f"{self.protocol}://{self.machine}:{self.number}{tail}"',
    "@dataclass",
    "class Package:",
    "    web_connection: Destination",
    "def obtain():",
    "    raw = json.loads(_FILE.read_text())",
    "    group = raw['bundle']['dest']",
    "    number = int(group['channel'])",
    "    selected = Destination(number, group['where'], group['form'])",
    "    result = Package(web_connection=selected)",
    "    return result",
  ].join("\n");
  const client = [
    "from asyncio import to_thread as schedule",
    "from urllib.request import Request as BuildRequest, urlopen",
    "from app.settings import Destination as Target",
    "class Dispatcher:",
    "    def __init__(self, chosen: Target):",
    "        value = chosen",
    "        self.connection = value",
    "    def make(self, suffix):",
    "        endpoint = self.connection.assemble(suffix)",
    "        url = endpoint",
    '        verb = "POST"',
    "        return urlopen(BuildRequest(url, method=verb))",
    "    async def submit(self):",
    '        route = "/submit"',
    "        callback = self.make",
    "        return await schedule(callback, route)",
  ].join("\n");
  const wiring = [
    "from app.settings import obtain as read_settings",
    "from app.client import Dispatcher as Worker",
    "def boot():",
    "    config = read_settings()",
    "    chosen = config.web_connection",
    "    return Worker(chosen)",
  ].join("\n");
  const config = JSON.stringify({ bundle: { dest: { channel: 9317, where: "127.0.0.1", form: "http" } } });
  const files = {
    "app/__init__.py": "",
    "app/settings.py": settings,
    "app/client.py": client,
    "app/wiring.py": wiring,
    "data/values.json": config,
    "service/Clockwork.java": java,
  };
  const http = (graph) => graph.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.source === "app/client.py");
  const hit = http(await scan(files));
  assert.deepEqual(hit?.symbols, ["POST /submit"]);
  assert.match(hit.detail, /Java main default; conditional on launch arguments/);

  const negatives = [
    { "service/Clockwork.java": java.replace("Clockwork app = new Clockwork(chosen);", "chosen = irrelevant;\n    Clockwork app = new Clockwork(chosen);") },
    { "service/Clockwork.java": java.replace("new Clockwork(chosen)", "new Clockwork(irrelevant)") },
    { "service/Clockwork.java": java.replace('socket.createContext("/submit"', 'other.createContext("/submit"') },
    { "app/client.py": client.replace('verb = "POST"', 'verb = "POST"\n        verb = "GET"') },
    { "app/client.py": client.replace('callback = self.make', 'callback = self.make\n        callback = other') },
    { "app/client.py": client.replace('url = endpoint', 'url = endpoint\n        url = dynamic()') },
    { "app/wiring.py": wiring.replace("return Worker(chosen)", "Worker(dynamic())\n    return Worker(chosen)") },
    { "data/values.json": config.replace("9317", "9318") },
  ];
  for (const changed of negatives) assert.equal(http(await scan({ ...files, ...changed })), undefined);
});

test("Matches explicit fetch and Express route aliases through simple local helpers", { skip: !tsModule }, async () => {
  const files = {
    "entry/client.ts": [
      "function address(base: string, suffix: string) { return base + suffix; }",
      'const location = address("http://127.0.0.1:9317", "/submit");',
      'const method = "POST";',
      "fetch(location, { method });",
    ].join("\n"),
    "entry/host.ts": [
      'import express from "express";',
      "const app = express();",
      "function append(name: string) { return '/' + name; }",
      'const selected = append("submit");',
      "app.post(selected, (_req, res) => res.end());",
      "app.listen(9317);",
    ].join("\n"),
    // A single-language JS/TS graph keeps the same integration evidence.
    "misc/page.html": "<!doctype html><p>Fixture</p>",
  };
  const http = (g) => g.workspaceEdges.find((e) => e.kind === "http_endpoint" && e.source === "entry/client.ts");
  assert.deepEqual(http(await scan(files, { tsModule }))?.symbols, ["POST /submit"]);
  assert.equal(http(await scan({
    ...files,
    "entry/host.ts": files["entry/host.ts"].replace("const selected", "let selected"),
  }, { tsModule })), undefined);
});

test("Keeps ctypes load provenance through a Path helper and rejects a mutated alias", async () => {
  const source = [
    "from pathlib import Path",
    "from ctypes import CDLL as open_library",
    "def choose(prefix):",
    '    selected = prefix / "libexample.so"',
    "    return selected",
    "def prepare():",
    "    start = Path(__file__).resolve().parent",
    "    alias = choose(start)",
    "    return open_library(str(alias))",
  ].join("\n");
  const loads = async (code) => (await scan({ "engine/bridge.py": code })).files[0].integrationRefs.nativeLoads;
  assert.deepEqual((await loads(source)).map((l) => l.rawTarget), ["engine/libexample.so"]);
  assert.deepEqual(await loads(source.replace("    return open_library", "    if enabled:\n        alias = unknown\n    return open_library")), []);
});
