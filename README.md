# CircuitLens 1.8

**Explore an unfamiliar codebase inside VS Code.** CircuitLens draws a map of the files in a project, shows the connections it can identify, and lets you follow a path back to the source.

It supports Python, C++, JavaScript (`.js`, `.mjs`, `.cjs`, `.jsx`), TypeScript (`.ts`, `.mts`, `.cts`, `.tsx`, `.d.ts`, `.d.mts`, `.d.cts`), Java (`.java`), HTML, and CSS in the same workspace. Analysis runs locally. CircuitLens builds the map without executing the project or sending its source to an AI service.

![Circuit Map showing a Python entry point, four services, and their shared dependencies](docs/map-simple-preview.png)

## What's new in 1.8

- Double-click a file to see its inputs, definitions and exports. Inspect relationships to jump to callers, definitions and references supplied by VS Code. The separate Walkthrough view has been removed.
- Follow dotted pink wires to supported dynamic call targets in Detailed mode. A white `?` marks an unresolved call. A TypeScript declaration and its JavaScript implementation no longer count as two calls at the same site.
- Use **Fit** to see an entire expanded hierarchy, then zoom in to read individual cards. Large diagrams also have improved label spacing and fewer overlaps.
- This release fixes a Python crash involving conditional imports and a JavaScript scan that could stall on braces inside strings.

## Try it on a small project

The [sample project](sample-project/main.py) reads sensor data and turns unusual values into alerts. Start with one question. **Why does a reading of 130 trigger a critical alert while 88 only triggers a warning?**

1. Open this repository in VS Code 1.85 or later. Have Python 3.10+ available for the sample.
2. In **Run and Debug**, select **Run CircuitLens Extension (Sample Project)** and press **F5**.
3. In the new window, open the Command Palette and run **CircuitLens: Open Workspace Circuit Map**.
4. Press `/` on the map and search for `run_pipeline`. Follow `detect_anomalies` into [pipeline/transform.py](sample-project/pipeline/transform.py), then inspect `AnomalyDetector.evaluate`.

The default threshold comes from [models.py](sample-project/models.py). The detector multiplies 75 by 1.5, so the critical threshold is 112.5. You can trace where the number came from and see exactly which comparison to change.

## Choose a view

| Question | Where to look |
| --- | --- |
| Which files depend on this one? | **Circuit Map** uses arrows between files. **Simple** colors connections by source. **Detailed** distinguishes connection types and shows the legend. |
| What can happen after this function runs? | **Hierarchy** expands one path at a time. Follow a branch or jump to its source line. |
| What does this code do? | Inspect a symbol in **Hierarchy** or use the file inspector. Beginner, Developer, and Expert change the level of detail. |
| Where did this value come from? | Select a value to trace supported assignments and consumers across Python files. |
| Which block contains a reported problem? | Select a problem marker to inspect the location reported by VS Code or a paused debug session. |

<details>
<summary>See a hierarchy with a branch and two unresolved calls</summary>

![A hierarchy follows the entry point through three calls, then shows a conditional branch and two paths whose destinations cannot be established](docs/hierarchy-diagram-preview.png)

</details>

## Install locally

Download `circuitlens-1.8.0.vsix` from the [GitHub release](https://github.com/BenjaminSprankle/CircuitLens/releases/tag/v1.8.0). In VS Code 1.85 or later, run **Extensions: Install from VSIX...**, select the file and reload the window. Open a folder and click **CircuitLens** in the status bar.

Each language needs a ready VS Code language provider. If a language is disabled, check its provider and project setup, then select **Rescan**. Python analysis also needs a local Python interpreter.

To build the same extension from source, run this command from the repository root with Python 3. The builder uses only the standard library.

```sh
python -I scripts/pack_vsix.py
```

Install the generated VSIX using the same steps. On Windows, `.\install-local.ps1` builds and installs it in one step if the `code` command is available.

## What the map can tell you

A wire represents evidence in the source or information supplied by a language provider. A path through the hierarchy is one possible route. The inputs, environment, and state of a running program determine which route it takes.

### Code wires

Simple mode colors wires and arrowheads by their source, with errors in red. Detailed mode uses green for direct calls, orange for data transfer, and bright pink dotted lines for dynamic call candidates. Inspect a function to see the candidates and call sites. The map does not determine which target runs. A white `?` can remain when no target is established or the visible list is incomplete.

Python supports literal dictionaries, lists and tuples, indexed calls, and conditional callable expressions. JavaScript and TypeScript support literal objects and arrays, indexed calls, and simple conditional callable expressions. Named imports can link these across scanned files. A known key selects only its entry and produces a green call when the target is established. Variable selection produces pink candidates. Mutation, escaping tables, shadowing, unsupported expressions, missing files, and scan limits can prevent links. Java and JavaScript/TypeScript providers can contribute multiple concrete definitions returned for the same call site. C++ can use multiple concrete Call Hierarchy targets for the same source range. Implementation and reference lists alone do not establish candidates. HTML and CSS retain their existing analysis boundaries.

| Language | Evidence used | Where coverage can stop |
| --- | --- | --- |
| Python | Python's standard-library syntax tree, imports, call sites, and assignments | Dynamic dispatch, generated code, and values with several possible sources |
| C++ | Include directives and symbols, definitions, and calls supplied by VS Code | Without a configured C++ provider, expect file-level includes and less symbol detail |
| JavaScript | Bounded static ESM/CJS/JSX/alias/class/call parsing plus VS Code JS provider symbols, definitions, and calls | Dynamic `import()`/`require()`, computed property dispatch, callback parameters, and unannotated factory types when no VS Code provider is active |
| TypeScript | TypeScript syntax AST (when VS Code's TS package is safely available) or bounded fallback parser, `tsconfig` `extends`/`paths`/`references`, `.d.ts`/`.d.mts`/`.d.cts`, generics, overloads, JSX/TSX, type-only imports separate from runtime calls, plus VS Code TS provider symbols, definitions, implementations, references, and calls | Dynamic dispatch, ambiguous multi-implementation interfaces (preserved rather than guessed), and unconfigured external packages |
| Java | Bounded static Java parsing (packages, imports, classes, interfaces, enums, records, annotations, generics, overloads, constructors, lambdas, streams, exceptions, `main()`, and Maven/Gradle project boundaries) plus VS Code Java provider symbols, definitions, implementations, references, and call hierarchy (no builds executed) | Dynamic/polymorphic interface dispatch with multiple implementations (preserved rather than guessed), reflection, and unindexed external dependencies |
| HTML | Local links, `<script src>` references, resources, stylesheet references, and document structure | Runtime-generated markup and remote resources |
| CSS | Local imports and supported selectors on reachable stylesheets | Browser state, unsupported selectors, and runtime style changes |

CircuitLens also looks for explicit Python-to-C++ registrations, HTML `<script src>` links to local JS modules, and local web resource references. A module import alone cannot establish which native function ran. An unknown destination stays unresolved. VS Code supplies live diagnostics and debugger stops. A clean map cannot establish that the program is error-free.

### Relationships and workspace folders

Use **Hierarchy** or the symbol inspector to load VS Code definitions, implementations, references, callers and callees on demand. Call sites and symbol locations can be opened in the editor. References and possible dynamic targets are not proof of a direct call. Results depend on installed, ready language providers and may be incomplete.

In a multi-root workspace, use **Folder** to select the folder to map. **CircuitLens: Inspect Active File** selects the active document's containing folder. Edits trigger a refresh after a short pause. Python editor buffers are included in the refresh. External URLs are displayed without opening them automatically.

### Configuration

- `circuitlens.pythonPath` selects the Python interpreter. Leave it empty for automatic discovery. Python is only needed to analyze Python source.
- `circuitlens.maxFiles` sets the workspace scan limit. The default is **250**. Select **Inspect Limits** to see which files or details were omitted. The list shows up to 50 omitted paths. You can inspect a file individually or open its source.

Initial web scans read up to 4,000 elements per HTML file and 3,000 rules per CSS file. **Load More Detail** raises the limit for an individual file to 12,000. JavaScript static scans read files up to 2 MiB and cap per-file tokenization at 200,000 tokens, definitions at 3,000, and VS Code JS provider lookups at bounded budgets (150 symbol files, 100 definition queries, 80 call-hierarchy items). The hierarchy and the number of links drawn can still be limited. A partial map can omit a real connection.

## Development

Run the regression suite with Node.js 22 and Python available on your path.

```sh
npm test
```

The [analyzers](src/) and [Python analysis modules](analyzer/) produce the graph. The [extension host](extension.js) connects it to VS Code, and the [webview](media/) handles layout, navigation, and presentation. The [tests](test/) include a [four-language workspace](test/manual/SignalFoundry/), a [five-language workspace](test/manual/TelemetryPulse/) (Python, C++, JavaScript/MJS/CJS, HTML, and CSS), a [TypeScript + JS/JSX workspace](test/manual/TypeScriptPulse/), and a [Java fixture](test/manual/JavaPulse/) for exploring cross-file behavior and F5 Java debugging.

### Check a mixed workspace

Open [the four-language fixture](test/fixtures/v11-live/) in an Extension Development Host. With the C++ provider ready, expand `app.py` → `run_pipeline` in **Hierarchy**. The two targets are `work(int)` in `native/math_core.cpp` and `format_metric` in `py/helpers.py`. The CSS imports deliberately form a cycle. The separate `f5_exception_demo.py` raises a `ValueError` on purpose if you run it under a Python debugger.

The Git history starts with the v1.0.0 source snapshot. Earlier prototypes were developed outside Git.

## License

[MIT](LICENSE)
