# CircuitLens · 2.0 Beta

**Explore an unfamiliar codebase in VS Code.** See which files depend on each other, follow a function through its calls, and jump straight to the source.

**[Download CircuitLens for VS Code (.vsix)](https://github.com/BenjaminSprankle/CircuitLens/releases/download/v2.0.0-beta.1/circuitlens-2.0.0.vsix)** &nbsp; · &nbsp; [Install](#install) &nbsp; · &nbsp; [Release notes](https://github.com/BenjaminSprankle/CircuitLens/releases/tag/v2.0.0-beta.1) &nbsp; · &nbsp; [Report a bug](https://github.com/BenjaminSprankle/CircuitLens/issues/new?template=bug_report.yml)

![Circuit Map of the sample project showing how main.py connects to ingestion, transformation, reporting and shared models](docs/map-simple-preview.png)

CircuitLens supports **Python, C++, JavaScript, TypeScript, Java, HTML and CSS** in the same folder. Analysis runs locally. CircuitLens doesn't run your project or send your source to an AI service.

## Install

1. [Download the VSIX](https://github.com/BenjaminSprankle/CircuitLens/releases/download/v2.0.0-beta.1/circuitlens-2.0.0.vsix). Keep the file as downloaded. No clone, build or extraction needed.
2. In desktop VS Code 1.85 or newer, open **Extensions**. Select **… → Install from VSIX…** and choose `circuitlens-2.0.0.vsix`. Reload if prompted.
3. Open a project folder. Click **CircuitLens** in the status bar or run **CircuitLens: Open Workspace Circuit Map** from the Command Palette.

Already have CircuitLens? Install the new VSIX the same way. The beta appears as **CircuitLens (Beta)**, version **2.0.0**.

<details>
<summary>Language setup and troubleshooting</summary>

CircuitLens uses the language tools installed in VS Code. Check that the relevant provider is ready before scanning.

| Language | Setup |
| --- | --- |
| JavaScript / TypeScript | Enable the built-in TypeScript and JavaScript language features. JSX and TSX files are included. |
| HTML / CSS | Enable the built-in HTML and CSS language features. |
| Python | Use a local Python 3 interpreter and the Python language tools. Set `circuitlens.pythonPath` if detection fails. |
| C++ | Configure a C++ provider for your project so it can find includes and definitions. |
| Java | Enable Java language support and let it finish loading the project. Its required JDK may differ from your project's target. |

If a language is unavailable, open one of its files, wait for VS Code to finish indexing, then choose **Rescan**. For projects with multiple web roots, set `circuitlens.webRoots` to workspace-relative folders or mappings such as `[{"path":"apps/admin/public","urlPrefix":"/admin"}]`.

</details>

## Follow a change through a project

| When you want to… | Start here |
| --- | --- |
| Find what depends on a file | Select its card in **Circuit Map**. Follow the highlighted wires and inspect incoming and outgoing links. Click empty space to clear the selection. |
| Understand a function | Press `/` to search by name, or place the cursor in your editor and use **Inspect Cursor** in **Hierarchy**. Expand a branch and choose **Open Code**. |
| Follow a request across languages | Select a wire to see the matching source locations and why a connection is marked as possible. |
| Investigate a Python value | Search for a value and inspect its sources and consumers. Tracing covers supported assignments and can be incomplete. |
| Locate an error | Select a reported issue to open the location supplied by VS Code. |

**Try the sample.** Open the [sample project](https://github.com/BenjaminSprankle/CircuitLens/tree/main/sample-project) from a local copy of the repo. Why does a reading of 130 trigger a critical alert while 88 only triggers a warning? Search for `run_pipeline`, follow `detect_anomalies` and inspect `AnomalyDetector.evaluate` to find the comparison.

<details>
<summary>See the sample in Hierarchy</summary>

![Hierarchy with the Python entry point expanded to main and the source location in Path Details](docs/hierarchy-diagram-preview.png)

</details>

## How to read the map

**Detailed** colors wires by relationship. **Simple** colors them by source. Flow shows direction. A wire can group several calls between two files.

- **Pink dotted wires** show possible targets. For example, an HTTP method and path can match a handler even when the server address is determined at runtime.
- **A question mark** means a target is unresolved or the visible list is incomplete. An empty caller list does not prove code is unused.
- **Red and amber markers** show problems reported by VS Code. Counts can change as language providers finish analyzing files.

CircuitLens looks for evidence across language boundaries, including HTTP and event streams, Python bindings to C++, scripts and stylesheets. A path shows what could happen. Runtime dispatch, build output and deployment settings can change what actually runs.

## Beta limits and feedback

The default scan limit is **250 files** (`circuitlens.maxFiles`). Provider lookups are also limited, so even smaller projects can produce a partial map. Check the scan notices and **Inspect Limits**. Filters and zoom affect how many wires are drawn.

Known rough edges include crowded labels on large maps, broad Python value traces and web resources that can appear unresolved alongside a possible match.

**[Report a missing or incorrect connection](https://github.com/BenjaminSprankle/CircuitLens/issues/new?template=bug_report.yml)** with the smallest example you can share. Please remove private code, credentials and personal paths.

## Development

With Node.js 22 and Python 3.10+ on your path, run the tests and build a local VSIX from the repo root.

```sh
npm test
python -I scripts/pack_vsix.py
```

To debug the extension, open the repo in VS Code, select **Run CircuitLens Extension (Sample Project)** and press **F5**.

[MIT license](https://github.com/BenjaminSprankle/CircuitLens/blob/main/LICENSE)
