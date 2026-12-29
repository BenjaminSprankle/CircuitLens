const crypto = require("crypto");

/**
 * Generate a random nonce for strict webview Content-Security-Policy.
 * @returns {string}
 */
function createNonce() {
  return crypto.randomBytes(16).toString("hex");
}

/**
 * Build the HTML shell for the CircuitLens VS Code webview.
 * @param {object} params
 * @param {string} params.cspSource - webview.cspSource
 * @param {string} params.styleUri - webview URI to media/circuit.css
 * @param {string} params.layoutUri - webview URI to media/layout.js
 * @param {string} [params.traceUri] - webview URI to media/dataflowTrace.js
 * @param {string} params.scriptUri - webview URI to media/circuit.js
 * @param {string} [params.nonce] - optional nonce override for deterministic tests
 * @returns {string}
 */
function buildWebviewHtml({ cspSource, styleUri, layoutUri, traceUri, presentationUri, relationsUri, scriptUri, nonce = createNonce() }) {
  relationsUri = relationsUri || (scriptUri && scriptUri.replace(/circuit\.js$/, "circuitRelations.js"));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';"
  />
  <title>CircuitLens</title>
  <link rel="stylesheet" href="${styleUri}" />
</head>
<body>
  <div id="scan-status" class="scan-status">
    <div class="scan-card">
      <div class="scan-title">Scanning workspace...</div>
      <div class="scan-bar-row">
        <div id="scan-bar" class="scan-bar indeterminate" role="progressbar" aria-labelledby="scan-phase" aria-valuemin="0" aria-valuemax="100">
          <div id="scan-fill" class="scan-fill"></div>
          <div class="scan-highlight"></div>
        </div>
        <span id="scan-percent" class="scan-percent" aria-hidden="true"></span>
      </div>
      <div class="scan-detail">
        <span id="scan-phase" role="status">Starting scan</span>
        <span id="scan-count"></span>
      </div>
    </div>
  </div>
  <div id="app" class="app-shell" inert aria-busy="true">
    <header class="topbar">
      <div class="topbar-left">
        <div class="brand">
          <svg class="brand-mark" width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
            <rect x="1.5" y="1.5" width="15" height="15" rx="4" stroke="currentColor" stroke-opacity="0.35" stroke-width="1.2"/>
            <path d="M5 6H9.5V12H13" stroke="#9fba72" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            <circle cx="5" cy="6" r="1.7" fill="#9fba72"/>
            <circle cx="13" cy="12" r="1.7" fill="#72a7bd"/>
          </svg>
          <span class="brand-name">CircuitLens</span>
        </div>
        <div id="view-tabs" class="view-tabs" role="tablist" aria-label="Workspace views">
          <button
            id="tab-circuit-map"
            type="button"
            class="view-tab active"
            role="tab"
            aria-selected="true"
            aria-controls="panel-circuit-map"
            data-tab="circuit"
            tabindex="0"
          >Circuit Map</button>
          <button
            id="tab-hierarchy"
            type="button"
            class="view-tab"
            role="tab"
            aria-selected="false"
            aria-controls="panel-hierarchy"
            data-tab="hierarchy"
            tabindex="-1"
          >Hierarchy</button>
        </div>
      </div>

      <div class="topbar-right">
        <div class="search-box">
          <input
            id="search-input"
            class="search-input"
            type="search"
            placeholder="Find file, symbol, or value… (/)"
            autocomplete="off"
            aria-label="Search files, symbols, and values"
          />
          <div id="search-results" class="search-results hidden" role="listbox"></div>
        </div>

        <div class="view-menu-wrap">
          <button id="btn-level" class="btn" type="button" aria-haspopup="true" aria-expanded="false" aria-controls="level-popover" title="Choose how much code detail explanations show">
            Detail: <span id="level-current">Beginner</span> <span aria-hidden="true">&#9662;</span>
          </button>
          <div id="level-popover" class="view-popover hidden" role="dialog" aria-label="Explanation detail">
            <div class="popover-heading">Explanation detail</div>
            <div id="level-switch" class="level-switch" role="radiogroup" aria-label="Experience level">
              <button type="button" class="level-btn active" role="radio" aria-checked="true" data-level="beginner" tabindex="0" title="Plain everyday language with hidden code details">Beginner</button>
              <button type="button" class="level-btn" role="radio" aria-checked="false" data-level="developer" tabindex="-1" title="Inputs, outputs, collaborators, and edit jumps">Developer</button>
              <button type="button" class="level-btn" role="radio" aria-checked="false" data-level="expert" tabindex="-1" title="Scoped IDs, bindings, certainty, and static limits">Expert</button>
            </div>
          </div>
        </div>

        <div class="view-menu-wrap">
          <button
            id="btn-view"
            class="btn"
            type="button"
            aria-haspopup="true"
            aria-expanded="false"
            aria-controls="view-popover"
            title="Choose which links the map shows"
          >
            Link filters <span aria-hidden="true">&#9662;</span>
          </button>
          <div id="view-popover" class="view-popover hidden" role="dialog" aria-label="Link filters">
            <div class="popover-section">
              <div class="popover-heading">Show links</div>
              <div class="filter-bar" role="group" aria-label="Link confidence filters">
                <label class="filter-chip resolved"><input type="checkbox" data-filter="resolved" checked /><span>Known</span></label>
                <label class="filter-chip external"><input type="checkbox" data-filter="external" checked /><span>Built-in</span></label>
                <label class="filter-chip unresolved"><input type="checkbox" data-filter="unresolved" checked /><span>Unresolved</span></label>
                <label class="filter-chip dynamic"><input type="checkbox" data-filter="dynamic" checked /><span>Dynamic</span></label>
                <label class="filter-chip unknown-call"><input type="checkbox" data-filter="unknownCall" checked /><span>Unknown (?)</span></label>
                <label class="filter-chip broken"><input type="checkbox" data-filter="broken" checked /><span>Problems</span></label>
              </div>
            </div>
          </div>
        </div>

        <div class="toggle-group" role="group" aria-label="Map display">
          <button id="btn-wire-mode" class="popover-toggle active" type="button" title="Switch between Detailed (relationship-colored) and Simple (source-colored) wires">
            <span>Wires</span>
            <span class="toggle-pill" data-role="value">Detailed</span>
          </button>
          <button id="btn-flow" class="popover-toggle active" type="button" aria-pressed="true" title="Toggle signal motion along resolved wires">
            <span>Flow</span>
            <span class="toggle-pill" data-role="value">On</span>
          </button>
          <button id="btn-minimap" class="popover-toggle" type="button" aria-pressed="false" title="Toggle corner minimap">
            <span>Minimap</span>
            <span class="toggle-pill" data-role="value">Off</span>
          </button>
        </div>

        <button id="btn-refresh" class="btn btn-primary" type="button" title="Re-scan workspace">
          Rescan
        </button>
      </div>
    </header>

    <div id="location-banner" class="location-banner" aria-live="polite">
      <div class="breadcrumb-left">
        <button id="btn-back" class="btn btn-back hidden" type="button" title="Return to Whole Project Map (Esc)">
          &larr; Project
        </button>
        <nav id="breadcrumbs" class="breadcrumbs" aria-label="Breadcrumb"></nav>
        <div id="lang-filter-bar" class="lang-filter-bar hidden" role="group" aria-label="Language filter">
          <button type="button" class="lang-filter-btn active" data-lang-filter="all" aria-pressed="true">All</button>
          <button type="button" class="lang-filter-btn" data-lang-filter="python" aria-pressed="false">Python</button>
          <button type="button" class="lang-filter-btn" data-lang-filter="cpp" aria-pressed="false">C++</button>
          <button type="button" class="lang-filter-btn" data-lang-filter="javascript" aria-pressed="false">JS</button>
          <button type="button" class="lang-filter-btn" data-lang-filter="typescript" aria-pressed="false">TS</button>
          <button type="button" class="lang-filter-btn" data-lang-filter="java" aria-pressed="false">Java</button>
          <button type="button" class="lang-filter-btn" data-lang-filter="html" aria-pressed="false">HTML</button>
          <button type="button" class="lang-filter-btn" data-lang-filter="css" aria-pressed="false">CSS</button>
        </div>
      </div>
      <div id="issues-nav" class="issues-nav hidden" role="group" aria-label="Reported problems and debugger exceptions">
        <button id="btn-issues-list" class="issues-pill" type="button" title="List all reported VS Code Problems and debugger exceptions">
          <span id="issues-icon" class="issues-icon" aria-hidden="true">&#10005;</span>
          <span id="issues-count">0 issues</span>
        </button>
        <button id="btn-issue-prev" class="issues-step-btn" type="button" title="Previous issue ([)">&larr;</button>
        <span id="issues-cursor" class="issues-cursor">0/0</span>
        <button id="btn-issue-next" class="issues-step-btn" type="button" title="Next issue (])">&rarr;</button>
      </div>
      <span id="location-heading" class="location-context">Scanning workspace...</span>
    </div>
    <div id="provider-notice" class="provider-notice hidden" role="status"></div>

    <main class="stage-layout">
      <div id="panel-circuit-map" class="tab-panel active" role="tabpanel" aria-labelledby="tab-circuit-map">
      <div class="map-column">
      <section class="board-viewport wire-mode-detailed" id="board-viewport" aria-label="Circuit canvas">
        <div id="zoom-layer" class="zoom-layer">
          <svg id="circuit-svg" class="circuit-svg" xmlns="http://www.w3.org/2000/svg"></svg>
        </div>

        <div id="empty-state" class="empty-state hidden"></div>

        <div id="zoom-controls" class="zoom-controls" aria-label="Zoom and fit controls">
          <button id="btn-zoom-out" class="zoom-btn" type="button" title="Zoom out">&minus;</button>
          <span id="zoom-readout" class="zoom-readout">100%</span>
          <span id="zoom-state" class="zoom-state hidden">Overview</span>
          <button id="btn-zoom-in" class="zoom-btn" type="button" title="Zoom in">+</button>
          <span class="zoom-divider" aria-hidden="true"></span>
          <button id="btn-fit" class="zoom-btn zoom-fit-btn" type="button" title="Center and fit diagram">Fit</button>
        </div>

        <div id="web-page-controls" class="web-page-controls hidden" role="group" aria-label="File component pages">
          <button id="btn-web-prev-page" class="zoom-btn web-page-btn" type="button" title="Previous page of parsed blocks">&larr; Prev</button>
          <span id="web-page-readout" class="web-page-readout">Page 1/1</span>
          <button id="btn-web-next-page" class="zoom-btn web-page-btn" type="button" title="Next page of parsed blocks">Next &rarr;</button>
        </div>

        <div id="minimap-container" class="minimap-container hidden" aria-label="Board minimap">
          <div class="minimap-header">MINIMAP</div>
          <svg id="minimap-svg" class="minimap-svg" xmlns="http://www.w3.org/2000/svg"></svg>
        </div>
      </section>

        <div class="board-hud-bottom">
          <div class="legend" aria-label="Wire legend">
            <span class="legend-item"><i class="wire-swatch call"></i>Direct call</span>
            <span class="legend-item"><i class="wire-swatch import"></i>Import</span>
            <span class="legend-item"><i class="wire-swatch type-import"></i>Type import</span>
            <span class="legend-item"><i class="wire-swatch export"></i>Export</span>
            <span class="legend-item"><i class="wire-swatch resource"></i>Resource</span>
            <span class="legend-item legend-web"><i class="wire-swatch script-ref"></i>Script</span>
            <span class="legend-item"><i class="wire-swatch data"></i>Data transfer</span>
            <span class="legend-item"><i class="wire-swatch inherits"></i>Inherits</span>
            <span class="legend-item legend-web"><i class="wire-swatch stylesheet"></i>Stylesheet</span>
            <span class="legend-item legend-web"><i class="wire-swatch css-import"></i>CSS import</span>
            <span class="legend-item legend-web"><i class="wire-swatch style-match"></i>Style Match</span>
            <span class="legend-item legend-web"><i class="wire-swatch navigation"></i>Nav</span>
            <span class="legend-item legend-integration"><i class="wire-swatch http-endpoint"></i>HTTP</span>
            <span class="legend-item legend-integration"><i class="wire-swatch sse-stream"></i>SSE</span>
            <span class="legend-item legend-integration"><i class="wire-swatch subprocess"></i>Subprocess</span>
            <span class="legend-item legend-integration"><i class="wire-swatch native-lib"></i>Native Lib</span>
            <span class="legend-item"><i class="wire-swatch external"></i>Built-in</span>
            <span class="legend-item"><i class="wire-swatch dynamic-candidate"></i>Possible call</span>
            <span class="legend-item"><i class="wire-swatch unresolved"></i>Unresolved</span>
            <span class="legend-item legend-unknown-call"><i class="wire-swatch unknown-call">?</i>Unknown Call</span>
            <span class="legend-item"><i class="wire-mark error" aria-hidden="true">&#10005;</i>Error</span>
            <span class="legend-item"><i class="wire-mark warning" aria-hidden="true">&#9650;</i>Warning</span>
          </div>
          <div id="status-summary" class="status-summary">Scanning workspace...</div>
        </div>
      </div>

        <aside class="inspector closed" id="inspector" aria-label="Node and wire details">
          <div class="inspector-header">
            <h2 id="inspector-title">Details</h2>
            <div class="inspector-actions">
              <button id="btn-open-source" class="btn btn-accent hidden" type="button">Open Code</button>
              <button id="btn-inspector-close" class="icon-close-btn" type="button" title="Dismiss details (Esc)" aria-label="Dismiss details">&times;</button>
            </div>
          </div>
          <div id="inspector-body" class="inspector-body">
            <p class="muted">Select any node or wire to inspect its static structure and connections.</p>
          </div>
          <footer class="inspector-footer">
            <strong>Static Analysis Notice:</strong> CircuitLens reads static syntax and installed VS Code language providers without running your code. Unknown or runtime-only links are labeled separately instead of guessed.
          </footer>
        </aside>
      </div>

      <section id="panel-hierarchy" class="tab-panel hierarchy-panel hidden" role="tabpanel" aria-labelledby="tab-hierarchy" aria-label="Choose Your Path Hierarchy" hidden>
        <div class="hierarchy-toolbar">
          <div class="hierarchy-toolbar-left">
            <button id="btn-hier-back" class="btn btn-back hidden" type="button" title="Back to previous hierarchy focus">&larr; Back</button>
            <span class="hierarchy-title">Choose Your Path</span>
            <span id="hierarchy-breadcrumbs" class="hierarchy-breadcrumbs"></span>
          </div>
          <div class="hierarchy-toolbar-right">
            <button id="btn-native-cursor" class="btn" type="button">Inspect Cursor</button>
            <button id="btn-hier-collapse-all" class="btn" type="button" aria-pressed="false" title="Recursively open all available paths from displayed roots">Explode All</button>
          </div>
        </div>
        <div id="hierarchy-caps-banner" class="hierarchy-caps-banner hidden" role="status"></div>
        <div class="hierarchy-split">
          <div id="hierarchy-tree-scroll" class="hierarchy-tree-scroll board-viewport">
            <div id="hierarchy-zoom-layer" class="zoom-layer">
              <svg id="hierarchy-tree" class="circuit-svg hierarchy-svg" xmlns="http://www.w3.org/2000/svg" role="tree" aria-label="Source path and call hierarchy"></svg>
            </div>
            <div id="hierarchy-zoom-controls" class="zoom-controls" aria-label="Hierarchy zoom and fit controls">
              <button id="btn-hier-zoom-out" class="zoom-btn" type="button" title="Zoom out">&minus;</button>
              <span id="hier-zoom-readout" class="zoom-readout">100%</span>
              <span id="hier-zoom-state" class="zoom-state hidden">Overview</span>
              <button id="btn-hier-zoom-in" class="zoom-btn" type="button" title="Zoom in">+</button>
              <span class="zoom-divider" aria-hidden="true"></span>
              <button id="btn-hier-fit" class="zoom-btn zoom-fit-btn" type="button" title="Center and fit hierarchy diagram">Fit</button>
            </div>
          </div>
          <aside id="hierarchy-detail" class="hierarchy-detail closed" aria-label="Selected hierarchy item details">
            <div class="inspector-header hierarchy-detail-header">
              <h2>Path Details</h2>
              <button id="btn-hier-detail-close" class="icon-close-btn" type="button" title="Dismiss details" aria-label="Dismiss details">&times;</button>
            </div>
            <div id="hierarchy-detail-body" class="hierarchy-detail-body"></div>
          </aside>
        </div>
      </section>
    </main>
  </div>

  <script nonce="${nonce}" src="${layoutUri}"></script>
  ${traceUri ? `<script nonce="${nonce}" src="${traceUri}"></script>` : ""}
  ${presentationUri ? `<script nonce="${nonce}" src="${presentationUri}"></script>` : ""}
  ${relationsUri ? `<script nonce="${nonce}" src="${relationsUri}"></script>` : ""}
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

module.exports = {
  buildWebviewHtml,
  createNonce,
};
