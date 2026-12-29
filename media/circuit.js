(function () {
  const relations = window.CircuitRelations;
  const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
  const dfApi =
    (typeof window !== "undefined" && window.CircuitDataFlow) || {
      normalizeLevel: (l) => (l === "developer" || l === "expert" ? l : "beginner"),
      humanizeName: (n) => String(n || "value").replace(/[_]+/g, " ").trim(),
      describeTraceStep: (s) => (s && s.summary) || "",
      buildDataFlowIndex: () => ({
        nodeById: new Map(),
        valuesByFile: new Map(),
        valuesByScope: new Map(),
        valuesByQualScope: new Map(),
        searchableValues: [],
      }),
      traceValue: () => ({
        startNode: null,
        backward: [],
        forward: [],
        truncated: false,
        truncationReason: "",
        recursionDetected: false,
        boundaries: [],
        touchedFiles: [],
        touchedScopeIds: [],
        fileTransitions: [],
      }),
    };
  const presApi =
    (typeof window !== "undefined" && window.CircuitPresentation) || {
      EXPERIENCE_LEVELS: ["beginner", "developer", "expert"],
      formatReadableName: (n) => String(n || "value").replace(/[_]+/g, " ").trim(),
      presentCallable: () => null,
    };

  const savedWebviewState = vscode && typeof vscode.getState === "function" ? vscode.getState() : null;

  const state = {
    experienceLevel: dfApi.normalizeLevel(savedWebviewState && savedWebviewState.experienceLevel),
    // The page loads locked. Only the active scan's result unlocks it.
    busy: true,
    lockSeq: 0,
    activeScanId: 0,
    graph: null,
    dfIndex: null,
    searchIndex: null,
    navigation: {
      view: "workspace",
      activeFileId: null,
      breadcrumbs: [{ label: "Workspace Map", view: "workspace", fileId: null }],
    },
    filters: {
      resolved: true,
      external: true,
      unresolved: true,
      dynamic: true,
      unknownCall: true,
      broken: true,
    },
    langFilter: "all",
    activeTab: "circuit",
    circuitNeedsRender: false,
    circuitNeedsPreserveTransform: false,
    circuitViewportSize: null,
    wireMode: savedWebviewState && savedWebviewState.wireMode === "simple" ? "simple" : "detailed",
    flowEnabled: true,
    minimapEnabled: false,
    inspectorOpen: false,
    selectedId: null,
    lastSelectionContext: null,
    diagnostics: [],
    diagnosticsMeta: null,
    activeDiagId: null,
    activeWireGroupDiags: null,
    pendingFocusDiagId: null,
    activeUnknownCallId: null,
    activeUnknownGroupCalls: null,
    unknownRenderInfo: { total: 0, rendered: 0, capped: false },
    activeTrace: null,
    traceHistory: [],
    preserveTraceOnNav: false,
    pendingFocusFileId: null,
    pendingFocusNodeId: null,
    openSourceTarget: null,
    transform: { x: 0, y: 0, scale: 1 },
    userTransformed: false,
    contentBounds: { minX: 0, minY: 0, width: 1200, height: 800 },
    currentPositions: new Map(),
    currentVisibleEdges: [],
    currentDanglingWires: [],
    currentUnknownWires: [],
    isTransitioning: false,
    sharedIndex: null,
    workspaceColorTable: null,
    fileColorTables: new Map(),
    fileDetailLru: [],
    pendingFileDetailId: null,
    virtualMap: null,
    webFilePage: new Map(),
    webPagingContext: null,
    hierarchyExpanded: new Set(),
    hierarchyPageLimits: new Map(),
    hierarchySelectedPathKey: null,
    hierarchySelectedItem: null,
    hierarchyDetailMode: null,
    hierarchyFocusedRoot: null,
    hierarchyHistory: [],
    hierarchyNeedsRender: true,
    hierInitialFitDone: false,
    hierHasOpenBranch: false,
    hierTransform: { x: 0, y: 0, scale: 1 },
    hierBounds: { minX: 0, minY: 0, width: 800, height: 600 },
    hierPositions: new Map(),
    hierNodesByPathKey: new Map(),
    lastHierarchyModel: null,
    hierUserTransformed: false,
    hierRowW: 1000,
    hierColumns: 4,
    hierWrapped: false,
    // Set while Fit shows a whole map below readable size.
    circuitOverview: false,
    hierOverview: false,
    readableMin: 0.82,
    hierReadableMin: 0.9,
    cardLinks: new Map(),
    totalLinkCount: 0,
    inspectorItemKey: null,
    inspectorScrollReset: false,
    hierDetailItemKey: null,
    scanGeneration: 0,
    limitsReqSeq: 0,
    pendingInspectOmitted: null,
    pendingExpandFiles: new Map(),
  };

  const els = {
    app: document.getElementById("app"),
    scanStatus: document.getElementById("scan-status"),
    scanBar: document.getElementById("scan-bar"),
    scanFill: document.getElementById("scan-fill"),
    scanPercent: document.getElementById("scan-percent"),
    scanPhase: document.getElementById("scan-phase"),
    scanCount: document.getElementById("scan-count"),
    viewport: document.getElementById("board-viewport"),
    panelCircuitMap: document.getElementById("panel-circuit-map"),
    panelHierarchy: document.getElementById("panel-hierarchy"),
    tabCircuitMap: document.getElementById("tab-circuit-map"),
    tabHierarchy: document.getElementById("tab-hierarchy"),
    viewTabs: document.getElementById("view-tabs"),
    hierarchyTree: document.getElementById("hierarchy-tree"),
    hierarchyTreeScroll: document.getElementById("hierarchy-tree-scroll"),
    hierarchyZoomLayer: document.getElementById("hierarchy-zoom-layer"),
    hierarchyDetail: document.getElementById("hierarchy-detail"),
    hierarchyDetailBody: document.getElementById("hierarchy-detail-body"),
    hierarchyBreadcrumbs: document.getElementById("hierarchy-breadcrumbs"),
    hierarchyCapsBanner: document.getElementById("hierarchy-caps-banner"),
    btnHierBack: document.getElementById("btn-hier-back"),
    btnHierCollapseAll: document.getElementById("btn-hier-collapse-all"),
    btnHierDetailClose: document.getElementById("btn-hier-detail-close"),
    btnHierZoomIn: document.getElementById("btn-hier-zoom-in"),
    btnHierZoomOut: document.getElementById("btn-hier-zoom-out"),
    btnHierFit: document.getElementById("btn-hier-fit"),
    hierZoomReadout: document.getElementById("hier-zoom-readout"),
    legend: document.querySelector(".legend"),
    zoomLayer: document.getElementById("zoom-layer"),
    svg: document.getElementById("circuit-svg"),
    levelSwitch: document.getElementById("level-switch"),
    btnBack: document.getElementById("btn-back"),
    btnLevel: document.getElementById("btn-level"),
    levelPopover: document.getElementById("level-popover"),
    levelCurrent: document.getElementById("level-current"),
    btnView: document.getElementById("btn-view"),
    viewPopover: document.getElementById("view-popover"),
    btnWireMode: document.getElementById("btn-wire-mode"),
    btnFlow: document.getElementById("btn-flow"),
    btnMinimap: document.getElementById("btn-minimap"),
    btnFit: document.getElementById("btn-fit"),
    webPageControls: document.getElementById("web-page-controls"),
    btnWebPrevPage: document.getElementById("btn-web-prev-page"),
    webPageReadout: document.getElementById("web-page-readout"),
    btnWebNextPage: document.getElementById("btn-web-next-page"),
    btnRefresh: document.getElementById("btn-refresh"),
    btnOpenSource: document.getElementById("btn-open-source"),
    btnInspectorClose: document.getElementById("btn-inspector-close"),
    btnZoomIn: document.getElementById("btn-zoom-in"),
    btnZoomOut: document.getElementById("btn-zoom-out"),
    zoomReadout: document.getElementById("zoom-readout"),
    zoomState: document.getElementById("zoom-state"),
    hierZoomState: document.getElementById("hier-zoom-state"),
    searchInput: document.getElementById("search-input"),
    searchResults: document.getElementById("search-results"),
    minimapSvg: document.getElementById("minimap-svg"),
    minimapContainer: document.getElementById("minimap-container"),
    locationBanner: document.getElementById("location-banner"),
    locationHeading: document.getElementById("location-heading"),
    langFilterBar: document.getElementById("lang-filter-bar"),
    providerNotice: document.getElementById("provider-notice"),
    breadcrumbs: document.getElementById("breadcrumbs"),
    issuesNav: document.getElementById("issues-nav"),
    btnIssuesList: document.getElementById("btn-issues-list"),
    issuesIcon: document.getElementById("issues-icon"),
    issuesCount: document.getElementById("issues-count"),
    issuesCursor: document.getElementById("issues-cursor"),
    btnIssuePrev: document.getElementById("btn-issue-prev"),
    btnIssueNext: document.getElementById("btn-issue-next"),
    inspector: document.getElementById("inspector"),
    inspectorTitle: document.getElementById("inspector-title"),
    inspectorBody: document.getElementById("inspector-body"),
    statusSummary: document.getElementById("status-summary"),
    emptyState: document.getElementById("empty-state"),
  };

  let ensureVisibleTimer = null;
  let panAnimFrame = null;

  function post(message) {
    if (state.busy && message.type !== "ready") return;
    if (vscode) {
      vscode.postMessage(message);
    }
  }

  const SCAN_PHASES = {
    starting: "Starting scan",
    invalidated: "Source changed. Updating map",
    discovering: "Finding files",
    checking: "Checking language tools",
    analyzing: "Analyzing files",
    building: "Building map",
  };

  function showScanProgress({ phase, completed, total, unit }) {
    if (!els.scanBar) return;
    const label = SCAN_PHASES[phase] || SCAN_PHASES.starting;
    // The phase is a live region, so only write it when it changes.
    if (els.scanPhase.textContent !== label) els.scanPhase.textContent = label;
    els.scanCount.textContent = total > 0 ? `${completed} of ${total} ${unit}` : "";
    const measured = unit === "files" && total > 0;
    const percent = measured ? Math.floor((completed / total) * 100) : 0;
    els.scanBar.classList.toggle("indeterminate", !measured);
    els.scanPercent.textContent = measured ? `${percent}%` : "";
    els.scanFill.style.transform = `scaleX(${measured ? completed / total : 0})`;
    if (measured) els.scanBar.setAttribute("aria-valuenow", String(percent));
    else els.scanBar.removeAttribute("aria-valuenow");
  }

  /** Lock or unlock every CircuitLens interaction. VS Code itself is unaffected. */
  function setBusy(busy, phase = "starting") {
    if (busy) {
      showScanProgress({ phase });
      if (!state.busy) {
        state.lockSeq += 1;
        els.searchInput.value = "";
        renderSearchResults("");
        closeMenus();
        cancelEnsureNodeVisible();
        if (panAnimFrame) cancelAnimationFrame(panAnimFrame);
        panAnimFrame = null;
        document.activeElement?.blur?.();
      }
    }
    state.busy = busy;
    if (els.app) {
      els.app.inert = busy;
      els.app.setAttribute("aria-busy", String(busy));
    }
    els.scanStatus?.classList.toggle("hidden", !busy);
  }

  function requestRescan() {
    if (state.busy) return;
    post({ type: "refresh" });
    setBusy(true);
  }

  /** After a failed scan the previous map no longer matches the host. Remove it. */
  function clearStaleMap() {
    closeInspector();
    state.graph = null;
    state.sharedIndex = null;
    state.searchIndex = null;
    state.dfIndex = null;
    state.diagnostics = [];
    state.diagnosticsMeta = null;
    state.virtualMap = null;
    state.currentPositions = new Map();
    state.currentVisibleEdges = [];
    state.hierPositions = new Map();
    state.hierNodesByPathKey = new Map();
    state.lastHierarchyModel = null;
    state.hierarchySelectedPathKey = null;
    state.hierarchySelectedItem = null;
    state.hierarchyDetailMode = null;
    state.hierarchyNeedsRender = true;
    state.navigation = {
      view: "workspace",
      activeFileId: null,
      breadcrumbs: [{ label: "Workspace Map", view: "workspace", fileId: null }],
    };
    els.svg.innerHTML = "";
    els.minimapSvg.innerHTML = "";
    if (els.hierarchyTree) els.hierarchyTree.innerHTML = "";
    els.hierarchyDetail?.classList.add("closed");
    els.hierarchyCapsBanner?.classList.add("hidden");
    els.langFilterBar?.classList.add("hidden");
    els.providerNotice?.classList.add("hidden");
    els.breadcrumbs.innerHTML = "";
    els.btnBack.classList.add("hidden");
    syncWebPageControls({ active: false });
    updateIssuesNav();
  }

  function svgEl(tag, attrs = {}, text = null) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    if (text !== null) {
      el.textContent = text;
    }
    return el;
  }

  function truncate(str, max) {
    if (!str) return "";
    return str.length > max ? str.slice(0, max - 1) + "…" : str;
  }

  function truncateStart(str, max) {
    if (!str) return "";
    return str.length > max ? "…" + str.slice(-(max - 1)) : str;
  }

  function truncateMiddle(str, max) {
    if (!str || str.length <= max) return str || "";
    const tail = Math.floor((max - 1) / 2);
    return str.slice(0, max - 1 - tail) + "…" + str.slice(-tail);
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function edgeVisible(edge) {
    const status = edge.status || "resolved";
    return Boolean(state.filters[status]);
  }

  function plainKindName(kind) {
    const map = {
      class: "Class",
      function: "Function",
      interface: "Interface",
      type_alias: "Type Alias",
      enum: "Enum",
      declaration: "Declaration",
      data: "Module Data",
      entrypoint: "Entrypoint",
      input_import: "Import",
      input_type_import: "Type Import",
      output_export: "Export",
      output_nav: "Navigation Target",
      output_styled: "Styled Document",
      output_resource: "Resource Reference",
      output_http: "HTTP Service Call",
      output_sse: "SSE Event Stream",
      output_subprocess: "Subprocess Entrypoint",
      output_native: "Native Shared Library",
      html_element: "HTML Element",
      style_block: "Embedded <style>",
      css_rule: "CSS Rule",
      css_atrule: "CSS At-Rule",
      dynamic_sink: "Dynamic Ref",
      unresolved_sink: "Unresolved Ref",
      syntax_error_anchor: "Syntax Error",
      file_diag_anchor: "File Issues",
    };
    return map[kind] || kind;
  }

  function setTogglePill(btn, label, active) {
    if (!btn) return;
    const pill = btn.querySelector('[data-role="value"]');
    if (pill) pill.textContent = label;
    btn.classList.toggle("active", Boolean(active));
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }

  /** The inspector takes canvas width. Record the new size so it does not count as a window resize and refit the map. */
  function noteViewportSize() {
    const rect = els.viewport.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) state.circuitViewportSize = { width: rect.width, height: rect.height };
  }

  function openInspector() {
    const cls = els.inspector.classList;
    state.inspectorJustOpened = cls.contains("closed") || cls.contains("pending");
    state.inspectorOpen = true;
    cls.remove("closed");
    els.viewport.classList.add("inspector-open");
    noteViewportSize();
    flushInspectorScroll();
  }

  /** Name the item the inspector shows. A different item starts at the top. Updates to the same item keep the scroll. */
  function markInspectorItem(key) {
    if (state.inspectorItemKey === key) return;
    state.inspectorItemKey = key;
    state.inspectorScrollReset = true;
    flushInspectorScroll();
  }

  /** A hidden panel ignores scrollTop, so the reset waits until the panel shows. */
  function flushInspectorScroll() {
    const cls = els.inspector.classList;
    if (!state.inspectorScrollReset || cls.contains("closed") || cls.contains("pending")) return;
    state.inspectorScrollReset = false;
    els.inspectorBody.scrollTop = 0;
  }

  function closeInspector() {
    cancelEnsureNodeVisible();
    state.inspectorItemKey = null;
    state.inspectorOpen = false;
    state.selectedId = null;
    state.activeDiagId = null;
    state.activeWireGroupDiags = null;
    state.activeUnknownCallId = null;
    state.activeUnknownGroupCalls = null;
    state.activeTrace = null;
    state.traceHistory = [];
    state.lastSelectionContext = null;
    els.inspector.classList.add("closed");
    els.viewport.classList.remove("inspector-open");
    noteViewportSize();
    clearTraceHighlight();
    updateSelectionClasses();
    updateIssuesNav();
  }

  function cancelEnsureNodeVisible() {
    if (ensureVisibleTimer) {
      clearTimeout(ensureVisibleTimer);
      ensureVisibleTimer = null;
    }
    els.inspector.classList.remove("pending");
    flushInspectorScroll();
  }

  function scheduleEnsureNodeVisible(nodeId, targetId = null) {
    cancelEnsureNodeVisible();
    // Keep the canvas still until a possible second click. An open inspector already has its space.
    if (state.inspectorJustOpened) els.inspector.classList.add("pending");
    noteViewportSize();
    ensureVisibleTimer = setTimeout(() => {
      ensureVisibleTimer = null;
      els.inspector.classList.remove("pending");
      flushInspectorScroll();
      noteViewportSize();
      ensureNodeVisible(nodeId, targetId);
    }, 320);
  }

  /**
   * Compute the unobstructed canvas viewport bounds in client coordinates,
   * accounting for the bottom HUD and open inspector (desktop side drawer or narrow bottom sheet).
   */
  function getCanvasSafeRect(vpEl, sideDrawerEl, isDrawerOpen, bottomPad = 52) {
    const vp = vpEl ? vpEl.getBoundingClientRect() : { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 };
    const safe = {
      left: vp.left + 20,
      top: vp.top + 20,
      right: vp.right - 20,
      bottom: vp.bottom - bottomPad,
    };

    if (isDrawerOpen && sideDrawerEl && !sideDrawerEl.classList.contains("closed")) {
      const ins = sideDrawerEl.getBoundingClientRect();
      if (ins.width > 0 && ins.height > 0) {
        if (ins.height > vp.height * 0.5 && ins.left > vp.left + vp.width * 0.3) {
          safe.right = Math.min(safe.right, ins.left - 18);
        } else if (ins.top > vp.top + vp.height * 0.3 && ins.width > vp.width * 0.55) {
          safe.bottom = Math.min(safe.bottom, ins.top - 18);
        }
      }
    }

    return {
      vp,
      left: safe.left,
      top: safe.top,
      right: Math.max(safe.left + 120, safe.right),
      bottom: Math.max(safe.top + 100, safe.bottom),
    };
  }

  function getSafeViewportRect() {
    return getCanvasSafeRect(els.viewport, els.inspector, state.inspectorOpen, 20);
  }

  function computeVisiblePanDelta(pos, transform, safe) {
    const s = transform.scale;
    const nodeLeft = safe.vp.left + transform.x + pos.x * s;
    const nodeTop = safe.vp.top + transform.y + pos.y * s;
    const nodeRight = nodeLeft + pos.w * s;
    const nodeBottom = nodeTop + pos.h * s;

    let dx = 0;
    let dy = 0;
    const safeW = safe.right - safe.left;
    const safeH = safe.bottom - safe.top;

    if (nodeRight - nodeLeft > safeW) {
      dx = (safe.left + safe.right) / 2 - (nodeLeft + nodeRight) / 2;
    } else if (nodeRight > safe.right) {
      dx = safe.right - nodeRight;
    } else if (nodeLeft < safe.left) {
      dx = safe.left - nodeLeft;
    }

    if (nodeBottom - nodeTop > safeH) {
      dy = (safe.top + safe.bottom) / 2 - (nodeTop + nodeBottom) / 2;
    } else if (nodeBottom > safe.bottom) {
      dy = safe.bottom - nodeBottom;
    } else if (nodeTop < safe.top) {
      dy = safe.top - nodeTop;
    }

    return { dx, dy };
  }

  function animateTransformTo(targetX, targetY) {
    if (panAnimFrame) {
      cancelAnimationFrame(panAnimFrame);
      panAnimFrame = null;
    }
    const startX = state.transform.x;
    const startY = state.transform.y;
    const dx = targetX - startX;
    const dy = targetY - startY;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
      state.transform.x = targetX;
      state.transform.y = targetY;
      applyViewportTransform();
      return;
    }
    const startTime = performance.now();
    const duration = 180;

    function step(now) {
      const t = Math.min(1, (now - startTime) / duration);
      const ease = 1 - Math.pow(1 - t, 3);
      state.transform.x = startX + dx * ease;
      state.transform.y = startY + dy * ease;
      applyViewportTransform();
      if (t < 1) {
        panAnimFrame = requestAnimationFrame(step);
      } else {
        panAnimFrame = null;
      }
    }
    panAnimFrame = requestAnimationFrame(step);
  }

  /**
   * Ensure the selected node is never hidden behind the inspector or clipped off-screen.
   */
  function ensureNodeVisible(nodeId, targetId = null) {
    let pos = state.currentPositions.get(nodeId);
    if (!pos) return;
    const safe = getSafeViewportRect();
    const oldScale = state.transform.scale;
    const target = targetId && state.currentPositions.get(targetId);
    if (target) {
      const x = Math.min(pos.x, target.x), y = Math.min(pos.y, target.y);
      pos = { x, y, w: Math.max(pos.x + pos.w, target.x + target.w) - x,
        h: Math.max(pos.y + pos.h, target.y + target.h) - y };
      const scale = Math.max(0.05, Math.min(state.transform.scale,
        (safe.right - safe.left - 16) / pos.w, (safe.bottom - safe.top - 16) / pos.h));
      if (scale < state.transform.scale) {
        const ratio = scale / state.transform.scale;
        const cx = (safe.left + safe.right) / 2 - safe.vp.left;
        const cy = (safe.top + safe.bottom) / 2 - safe.vp.top;
        state.transform.x = cx - (cx - state.transform.x) * ratio;
        state.transform.y = cy - (cy - state.transform.y) * ratio;
        state.transform.scale = scale;
      }
    }
    const { dx, dy } = computeVisiblePanDelta(pos, state.transform, safe);
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1 || oldScale !== state.transform.scale) {
      if (panAnimFrame) {
        cancelAnimationFrame(panAnimFrame);
        panAnimFrame = null;
      }
      state.transform.x += dx;
      state.transform.y += dy;
      applyViewportTransform();
    }
  }

  let virtualSyncFrame = null;

  function scheduleVirtualSync() {
    if (!state.virtualMap || virtualSyncFrame !== null) return;
    virtualSyncFrame = requestAnimationFrame(() => {
      virtualSyncFrame = null;
      syncVirtualizedMapDom();
    });
  }

  function applyWorldTransform(svgElNode, worldSelector, transform, readoutEl) {
    const world = svgElNode && svgElNode.querySelector(worldSelector);
    if (!world) return;
    world.setAttribute(
      "transform",
      `translate(${transform.x.toFixed(1)}, ${transform.y.toFixed(1)}) scale(${transform.scale.toFixed(3)})`
    );
    if (readoutEl) {
      readoutEl.textContent = `${Math.round(transform.scale * 100)}%`;
    }
  }

  /** Grid dots show at readable sizes and strengthen when zoomed in. CSS fades them out in an overview. */
  function syncGridDots(vpEl, transform) {
    if (!vpEl) return;
    vpEl.classList.toggle("show-grid", transform.scale >= 0.8);
    vpEl.classList.toggle("grid-near", transform.scale >= 1.1);
  }

  /** An overview is a Fit result below readable size, or any zoom too small to read. */
  function isOverviewScale(flag, scale, readableMin) {
    return scale < readableMin - 0.01 && (flag || scale < readableMin / 2);
  }

  /** In an overview the Fit button offers the way back to readable size. */
  function syncFitControl(btn, stateEl, overview) {
    if (!btn) return;
    btn.textContent = overview ? "Readable" : "Fit";
    btn.title = overview
      ? "Return to a readable size and keep the selected item in view"
      : "Fit the whole map in view";
    btn.setAttribute("aria-label", btn.title);
    btn.classList.toggle("is-reset", overview);
    if (stateEl) stateEl.classList.toggle("hidden", !overview);
  }

  function syncCircuitOverview() {
    state.circuitOverview = isOverviewScale(state.circuitOverview, state.transform.scale, state.readableMin);
    syncFitControl(els.btnFit, els.zoomState, state.circuitOverview);
  }

  function syncHierOverview() {
    state.hierOverview = isOverviewScale(state.hierOverview, state.hierTransform.scale, state.hierReadableMin);
    syncFitControl(els.btnHierFit, els.hierZoomState, state.hierOverview);
  }

  function applyViewportTransform() {
    const rect = els.viewport.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) state.circuitViewportSize = { width: rect.width, height: rect.height };
    applyWorldTransform(els.svg, "#circuit-world", state.transform, els.zoomReadout);
    syncGridDots(els.viewport, state.transform);
    syncCircuitOverview();
    updateMinimapViewport();
    if (state.virtualMap) {
      scheduleVirtualSync();
    } else if (flowDensity() !== syncedFlowDensity) {
      syncFlowPulses();
    }
  }

  function zoomTransformAt(vpEl, transform, factor, cx = null, cy = null) {
    const rect = vpEl ? vpEl.getBoundingClientRect() : { width: 1200, height: 800 };
    const px = cx !== null ? cx : rect.width / 2;
    const py = cy !== null ? cy : rect.height / 2;
    const newScale = Math.min(2.4, Math.max(Math.min(0.05, transform.scale), transform.scale * factor));
    const ratio = newScale / transform.scale;
    transform.x = px - (px - transform.x) * ratio;
    transform.y = py - (py - transform.y) * ratio;
    transform.scale = newScale;
  }

  function zoomByFactor(factor) {
    state.userTransformed = true;
    zoomTransformAt(els.viewport, state.transform, factor);
    applyViewportTransform();
  }

  function centerOnNode(nodeId, minScale = 0.85, maxScale = 1.2) {
    const pos = state.currentPositions.get(nodeId);
    if (!pos) return;
    const safe = getSafeViewportRect();
    const targetScale = Math.max(state.transform.scale, minScale);
    state.transform.scale = Math.min(maxScale, targetScale);
    const cx = pos.x + pos.w / 2;
    const cy = pos.y + pos.h / 2;
    const targetCenterX = (safe.left + safe.right) / 2 - safe.vp.left;
    const targetCenterY = (safe.top + safe.bottom) / 2 - safe.vp.top;
    state.transform.x = targetCenterX - cx * state.transform.scale;
    state.transform.y = targetCenterY - cy * state.transform.scale;
    applyViewportTransform();
  }

  function edgeKey(edge) {
    return edge.id || `${edge.source}->${edge.target}:${edge.kind}:${edge.line || 1}:${edge.label}`;
  }

  function pickReadableAutoFocusNodeId() {
    const positions = state.currentPositions;
    if (!positions || positions.size === 0) return null;
    if (state.selectedId) {
      if (positions.has(state.selectedId)) return state.selectedId;
      // A selected wire or label is found through its card.
      const edge = (state.currentVisibleEdges || []).find((e) => edgeKey(e) === state.selectedId);
      if (edge && positions.has(edge.source)) return edge.source;
      const loose = [...(state.currentDanglingWires || []), ...(state.currentUnknownWires || [])]
        .find((w) => w.spec.id === state.selectedId);
      if (loose && positions.has(loose.spec.anchorId)) return loose.spec.anchorId;
    }

    if (state.navigation.view === "file") {
      const file = (state.graph?.files || []).find((f) => f.id === state.navigation.activeFileId);
      const comps = file?.internal?.components || [];
      const entryComp = comps.find((c) => c.kind === "entrypoint" && positions.has(c.id));
      if (entryComp) return entryComp.id;
      const firstComp = comps.find((c) => positions.has(c.id));
      if (firstComp) return firstComp.id;
      for (const edge of file?.internal?.edges || []) {
        if (edge?.source && positions.has(edge.source)) return edge.source;
        if (edge?.target && positions.has(edge.target)) return edge.target;
      }
      return positions.keys().next().value || null;
    }

    const visibleFiles = (state.graph?.files || []).filter(isFileVisibleByLanguage);
    const entryKinds = new Set(["main_guard", "main_module", "cpp_main", "html_document"]);
    const entryFile = visibleFiles.find((f) => entryKinds.has(f.entryInfo?.kind) && positions.has(f.id));
    if (entryFile) return entryFile.id;
    const connectedIds = new Set();
    for (const e of state.currentVisibleEdges || []) {
      connectedIds.add(e.source);
      connectedIds.add(e.target);
    }
    const connectedFile = visibleFiles.find((f) => connectedIds.has(f.id) && positions.has(f.id));
    if (connectedFile) return connectedFile.id;
    const firstFile = visibleFiles.find((f) => positions.has(f.id));
    return firstFile ? firstFile.id : positions.keys().next().value || null;
  }

  function fitBoundsToTransform(safe, bounds, transform, maxScale = 1.25, minScale = 0) {
    const availW = Math.max(1, safe.right - safe.left);
    const availH = Math.max(1, safe.bottom - safe.top);
    const minX = bounds.minX || 0;
    const minY = bounds.minY || 0;
    const boxW = Math.max(1, bounds.width);
    const boxH = Math.max(1, bounds.height);
    const rawScale = Math.min(maxScale, availW / boxW, availH / boxH);
    const scale = Math.max(minScale, rawScale);
    transform.scale = scale;
    const centerX = (safe.left + safe.right) / 2 - safe.vp.left;
    const centerY = (safe.top + safe.bottom) / 2 - safe.vp.top;
    transform.x =
      boxW * scale > availW
        ? Math.max(16, safe.left - safe.vp.left) - minX * scale
        : centerX - (minX + boxW / 2) * scale;
    transform.y = Math.max(16 - minY * scale, centerY - (minY + boxH / 2) * scale);
  }

  function fitToViewport(opts = {}) {
    const overview = Boolean(opts && opts.overview);
    const safe = getSafeViewportRect();
    const bounds = state.contentBounds || { minX: 0, minY: 0, width: 1200, height: 800 };
    const availW = Math.max(1, safe.right - safe.left);
    const availH = Math.max(1, safe.bottom - safe.top);
    const boxW = Math.max(1, bounds.width);
    const boxH = Math.max(1, bounds.height);
    const rawScale = Math.min(1.25, availW / boxW, availH / boxH);

    let refChipW = 220;
    const positions = state.currentPositions;
    if (positions && positions.size > 0) {
      const firstPos = positions.values().next().value;
      if (firstPos && firstPos.w > 0) refChipW = firstPos.w;
    }
    const readableMin = availW < refChipW * 0.9 ? Math.max(0.5, (availW - 8) / refChipW) : 0.82;
    state.readableMin = readableMin;
    state.circuitOverview = overview;

    if (overview || rawScale >= readableMin) {
      fitBoundsToTransform(safe, bounds, state.transform, 1.25, 0);
      applyViewportTransform();
      return;
    }

    const anchorId = pickReadableAutoFocusNodeId();
    if (anchorId && positions && positions.has(anchorId)) {
      const targetScale = Math.min(0.9, readableMin);
      state.transform.scale = targetScale;
      centerOnNode(anchorId, targetScale, 0.9);
      const anchorPos = positions.get(anchorId);
      const s = state.transform.scale;
      if (anchorPos) {
        // Fit each axis independently. A tall board can still fit horizontally.
        // For overflowing axes, show the beginning when the anchor stays visible.
        function alignAxis(min, size, anchor, anchorSize, start, end, current) {
          const startShift = start - min * s;
          const endShift = end - (min + size) * s;
          if (startShift <= endShift) return (startShift + endShift) / 2;
          if (startShift + (anchor + anchorSize) * s <= end) return startShift;
          return Math.min(startShift, Math.max(endShift, current));
        }
        state.transform.x = alignAxis(bounds.minX || 0, boxW, anchorPos.x, anchorPos.w,
          safe.left - safe.vp.left, safe.right - safe.vp.left, state.transform.x);
        state.transform.y = alignAxis(bounds.minY || 0, boxH, anchorPos.y, anchorPos.h,
          safe.top - safe.vp.top, safe.bottom - safe.vp.top, state.transform.y);
        applyViewportTransform();
      }
      return;
    }

    fitBoundsToTransform(safe, bounds, state.transform, 0.9, readableMin);
    applyViewportTransform();
  }

  function applyHierarchyTransform() {
    applyWorldTransform(els.hierarchyTree, "#hierarchy-world", state.hierTransform, els.hierZoomReadout);
    syncGridDots(els.hierarchyTreeScroll, state.hierTransform);
    syncHierOverview();
  }

  const HIER_CARD_W = 228;
  const HIER_CARD_GAP = 28;
  const HIER_PAD_X = 36;

  function hierReadableScale(availW) {
    return availW < HIER_CARD_W ? Math.max(0.55, (availW - 8) / HIER_CARD_W) : 0.9;
  }

  /** Row width, in diagram units, that fits the hierarchy canvas at readable size. The path inspector has its own space. */
  function measureHierRowWidth() {
    const rect = els.hierarchyTreeScroll?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return state.hierRowW;
    const availW = Math.max(1, rect.width - 40);
    return Math.max(HIER_CARD_W, Math.floor(availW / hierReadableScale(availW)) - HIER_PAD_X * 2);
  }

  const hierColumnsFor = (rowW) => Math.max(1, Math.floor((rowW + HIER_CARD_GAP) / (HIER_CARD_W + HIER_CARD_GAP)));

  function syncHierColumns() {
    state.hierRowW = measureHierRowWidth();
    state.hierColumns = hierColumnsFor(state.hierRowW);
  }

  let hierReflowTimer = null;

  /** Reflow after the canvas width settles. The delay keeps the cards in place for a double click. */
  function scheduleHierReflow() {
    clearTimeout(hierReflowTimer);
    hierReflowTimer = null;
    if (!state.graph || state.activeTab !== "hierarchy" || state.hierarchyNeedsRender) return;
    const rowW = measureHierRowWidth();
    if (hierColumnsFor(rowW) === state.hierColumns) return;
    // A small tree that still fits stays exactly where it is.
    if (!state.hierWrapped && state.hierBounds.width - HIER_PAD_X * 2 <= rowW) return;
    hierReflowTimer = setTimeout(() => {
      hierReflowTimer = null;
      if (state.busy || !state.graph || state.activeTab !== "hierarchy") return;
      if (hierColumnsFor(measureHierRowWidth()) === state.hierColumns) return;
      reflowHierarchy();
    }, 320);
  }

  function reflowHierarchy() {
    const key = state.hierarchySelectedPathKey;
    const before = key ? state.hierPositions.get(key) : null;
    const focusedKey = els.hierarchyTree.contains?.(document.activeElement) ? document.activeElement.dataset.pathKey : null;
    renderHierarchyView();
    const after = before ? state.hierPositions.get(key) : null;
    if (state.hierOverview || (!after && !state.hierUserTransformed)) {
      fitHierarchyViewport(state.hierOverview);
    } else {
      if (after) state.hierTransform.y += (before.y - after.y) * state.hierTransform.scale;
      centerHierarchyX();
      applyHierarchyTransform();
      if (after) ensureHierNodeVisible(key);
    }
    if (focusedKey) focusHierCard(focusedKey);
  }

  function focusHierCard(pathKey) {
    const el = Array.from(els.hierarchyTree.querySelectorAll('[role="treeitem"]')).find((item) => item.dataset.pathKey === pathKey);
    el?.focus?.({ preventScroll: true });
  }

  /** Center the tree when its full width fits the canvas. */
  function centerHierarchyX() {
    const safe = getCanvasSafeRect(els.hierarchyTreeScroll, els.hierarchyDetail, isHierarchyDrawerOpen(), 20);
    const width = state.hierBounds.width * state.hierTransform.scale;
    if (width > safe.right - safe.left + 1) return;
    state.hierTransform.x = (safe.left + safe.right) / 2 - safe.vp.left - width / 2;
  }

  function isHierarchyDrawerOpen() {
    return Boolean(
      state.hierarchySelectedItem ||
        state.hierarchyDetailMode ||
        (els.hierarchyDetail && !els.hierarchyDetail.classList.contains("closed"))
    );
  }

  function fitHierarchyViewport(overview = false) {
    const safe = getCanvasSafeRect(els.hierarchyTreeScroll, els.hierarchyDetail, isHierarchyDrawerOpen(), 20);
    const availW = Math.max(1, safe.right - safe.left);
    const availH = Math.max(1, safe.bottom - safe.top);
    state.hierReadableMin = hierReadableScale(availW);
    state.hierOverview = overview;
    fitBoundsToTransform(safe, state.hierBounds, state.hierTransform, 1.05, overview ? 0 : state.hierReadableMin);
    applyHierarchyTransform();
    // A readable fit starts at the top left. Bring the selected card, or the first root, into view.
    const { scale } = state.hierTransform;
    if (!overview && (state.hierBounds.width * scale > availW || (state.hierarchySelectedPathKey && state.hierBounds.height * scale > availH))) {
      ensureHierNodeVisible(state.hierarchySelectedPathKey || state.hierPositions.keys().next().value);
    }
  }

  function ensureHierNodeVisible(pathKey) {
    const pos = pathKey ? state.hierPositions.get(pathKey) : null;
    if (!pos || !els.hierarchyTreeScroll) return;
    const safe = getCanvasSafeRect(els.hierarchyTreeScroll, els.hierarchyDetail, isHierarchyDrawerOpen(), 20);
    let targetRect = pos;
    const node = state.hierNodesByPathKey ? state.hierNodesByPathKey.get(pathKey) : null;
    if (node && node.expanded && Array.isArray(node.children) && node.children.length > 0) {
      const kids = node.children.map((ch) => state.hierPositions.get(ch.id)).filter(Boolean);
      if (kids.length > 0) {
        const s = Math.max(0.1, state.hierTransform.scale || 1);
        const safeWorldW = Math.max(1, (safe.right - safe.left) / s);
        const safeWorldH = Math.max(1, (safe.bottom - safe.top) / s);
        const center = (r) => r.x + r.w / 2;
        const nearest = kids.reduce((best, k) =>
          Math.abs(center(k) - center(pos)) < Math.abs(center(best) - center(pos)) ? k : best);
        const spanTo = (list) => {
          const x = Math.min(pos.x, ...list.map((k) => k.x));
          const right = Math.max(pos.x + pos.w, ...list.map((k) => k.x + k.w));
          const bottom = Math.max(...list.map((k) => k.y + k.h));
          return { x, y: pos.y, w: right - x, h: bottom - pos.y };
        };
        // Prefer the whole row of children, then the first child, then the one closest below.
        // In a short panel keep the clicked card and the arrow into its child.
        targetRect =
          [kids, [kids[0]], [nearest]].map(spanTo).find((r) => r.w <= safeWorldW && r.h <= safeWorldH) ||
          { x: pos.x, y: pos.y, w: pos.w, h: Math.max(pos.h, Math.min(safeWorldH, nearest.y + 24 - pos.y)) };
      }
    }
    const { dx, dy } = computeVisiblePanDelta(targetRect, state.hierTransform, safe);
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
      state.hierTransform.x += dx;
      state.hierTransform.y += dy;
      applyHierarchyTransform();
    }
  }

  /**
   * Render optional corner minimap showing all chips on the current board + live viewport box.
   */
  function renderMinimap() {
    if (!els.minimapSvg) return;
    els.minimapSvg.innerHTML = "";
    const positions = state.currentPositions;
    if (!state.minimapEnabled || !positions || positions.size === 0) {
      els.minimapContainer.classList.add("hidden");
      return;
    }
    els.minimapContainer.classList.remove("hidden");

    const mapW = 180;
    const mapH = 104;
    const pad = 6;
    const minX = state.contentBounds.minX || 0;
    const minY = state.contentBounds.minY || 0;
    const boxW = Math.max(1, state.contentBounds.width);
    const boxH = Math.max(1, state.contentBounds.height);
    const scale = Math.min(
      (mapW - pad * 2) / boxW,
      (mapH - pad * 2) / boxH
    );
    const offsetX = (mapW - boxW * scale) / 2 - minX * scale;
    const offsetY = (mapH - boxH * scale) / 2 - minY * scale;

    els.minimapSvg.dataset.scale = String(scale);
    els.minimapSvg.dataset.offsetX = String(offsetX);
    els.minimapSvg.dataset.offsetY = String(offsetY);

    const entries = Array.from(positions.entries());
    const maxMiniNodes = 600;
    const step = entries.length > maxMiniNodes ? Math.ceil(entries.length / maxMiniNodes) : 1;
    const drawnMini = new Set();
    const appendMini = (id, pos) => {
      if (drawnMini.has(id)) return;
      drawnMini.add(id);
      els.minimapSvg.appendChild(
        svgEl("rect", {
          x: offsetX + pos.x * scale,
          y: offsetY + pos.y * scale,
          width: Math.max(4, pos.w * scale),
          height: Math.max(3, pos.h * scale),
          rx: 1.5,
          class: `minimap-node${id === state.selectedId ? " active" : ""}`,
          "data-mini-id": id,
        })
      );
    };
    if (state.selectedId && positions.has(state.selectedId)) {
      appendMini(state.selectedId, positions.get(state.selectedId));
    }
    for (let i = 0; i < entries.length; i += step) {
      appendMini(entries[i][0], entries[i][1]);
    }

    els.minimapSvg.appendChild(svgEl("rect", { id: "minimap-viewport-rect", class: "minimap-viewport", rx: 2 }));
    updateMinimapViewport();
  }

  function updateMinimapViewport() {
    if (!state.minimapEnabled) return;
    const vpRectEl = els.minimapSvg && els.minimapSvg.querySelector("#minimap-viewport-rect");
    if (!vpRectEl) return;
    const scale = parseFloat(els.minimapSvg.dataset.scale || "0.1");
    const offsetX = parseFloat(els.minimapSvg.dataset.offsetX || "0");
    const offsetY = parseFloat(els.minimapSvg.dataset.offsetY || "0");
    const rect = els.viewport.getBoundingClientRect();

    const worldLeft = -state.transform.x / state.transform.scale;
    const worldTop = -state.transform.y / state.transform.scale;
    const worldW = rect.width / state.transform.scale;
    const worldH = rect.height / state.transform.scale;

    vpRectEl.setAttribute("x", String(offsetX + worldLeft * scale));
    vpRectEl.setAttribute("y", String(offsetY + worldTop * scale));
    vpRectEl.setAttribute("width", String(Math.max(10, worldW * scale)));
    vpRectEl.setAttribute("height", String(Math.max(8, worldH * scale)));

    els.minimapSvg.querySelectorAll(".minimap-node").forEach((n) => {
      n.classList.toggle("active", n.dataset.miniId === state.selectedId);
    });
  }

  function panFromMinimapEvent(ev) {
    const mapRect = els.minimapSvg.getBoundingClientRect();
    const scale = parseFloat(els.minimapSvg.dataset.scale || "0.1");
    const offsetX = parseFloat(els.minimapSvg.dataset.offsetX || "0");
    const offsetY = parseFloat(els.minimapSvg.dataset.offsetY || "0");
    const worldX = (ev.clientX - mapRect.left - offsetX) / scale;
    const worldY = (ev.clientY - mapRect.top - offsetY) / scale;
    const vp = els.viewport.getBoundingClientRect();
    state.transform.x = vp.width / 2 - worldX * state.transform.scale;
    state.transform.y = vp.height / 2 - worldY * state.transform.scale;
    applyViewportTransform();
  }

  const PROBLEM_ERROR_COLOR = "#ea7676";
  const PROBLEM_WARNING_COLOR = "#e0ae52";
  const WIRE = relations.wireColors;

  function getRuntimeOpts() {
    const tOpts = (typeof window !== "undefined" && window.__CIRCUITLENS_TEST_OPTS__) || {};
    const g = state.graph || {};
    return {
      virtualizeThreshold: Number.isInteger(tOpts.virtualizeThreshold)
        ? tOpts.virtualizeThreshold
        : Number.isInteger(g.virtualizeThreshold)
        ? g.virtualizeThreshold
        : 60,
      maxVisibleWires: Number.isInteger(tOpts.maxVisibleWires)
        ? tOpts.maxVisibleWires
        : Number.isInteger(g.maxVisibleWires)
        ? g.maxVisibleWires
        : 400,
      maxVisibleChips: Number.isInteger(tOpts.maxVisibleChips)
        ? tOpts.maxVisibleChips
        : Number.isInteger(g.maxVisibleChips)
        ? g.maxVisibleChips
        : 240,
      hierPageSize: Number.isInteger(tOpts.hierPageSize) ? tOpts.hierPageSize : 50,
      hierDomCap: Number.isInteger(tOpts.hierDomCap) ? tOpts.hierDomCap : 300,
      hierMaxDepth: Number.isInteger(tOpts.hierMaxDepth) ? tOpts.hierMaxDepth : 24,
      maxFileDetailCache: Number.isInteger(tOpts.maxFileDetailCache) ? tOpts.maxFileDetailCache : 10,
    };
  }

  function hashStringFNV1a(str) {
    let h = 2166136261;
    const s = String(str || "");
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function buildColorTableForIds(sourceIds, edges) {
    if (presApi && typeof presApi.assignGraphSourceColors === "function") {
      return presApi.assignGraphSourceColors(sourceIds, edges);
    }
    const colorById = new Map();
    const slotById = new Map();
    const sorted = Array.from(new Set(sourceIds)).sort();
    sorted.forEach((id, idx) => {
      const h = (idx * 137.508) % 248 + 104;
      colorById.set(id, `hsl(${h.toFixed(1)}, 70%, 62%)`);
      slotById.set(id, idx);
    });
    return { colorById, slotById };
  }

  function getActiveSourceColorTable() {
    if (!state.graph) return null;
    if (state.navigation.view === "file" && state.navigation.activeFileId) {
      const fid = state.navigation.activeFileId;
      if (state.fileColorTables.has(fid)) {
        return state.fileColorTables.get(fid);
      }
      const file = state.sharedIndex
        ? state.sharedIndex.fileById.get(fid)
        : (state.graph.files || []).find((f) => f.id === fid);
      if (!file || !file.internal) return null;
      const internal = file.internal;
      const nodeIds = [];
      for (const inp of internal.inputs || []) nodeIds.push(inp.id);
      for (const comp of internal.components || []) nodeIds.push(comp.id);
      for (const out of internal.outputs || []) nodeIds.push(out.id);
      const table = buildColorTableForIds(nodeIds, internal.edges || []);
      state.fileColorTables.set(fid, table);
      return table;
    }
    if (!state.workspaceColorTable) {
      const fileIds = (state.graph.files || []).map((f) => f.id);
      state.workspaceColorTable = buildColorTableForIds(fileIds, state.graph.workspaceEdges || []);
    }
    return state.workspaceColorTable;
  }

  function getSourceColorSlot(sourceId) {
    const table = getActiveSourceColorTable();
    if (table && table.slotById && table.slotById.has(sourceId)) {
      return table.slotById.get(sourceId);
    }
    return hashStringFNV1a(sourceId);
  }

  function getSourceColor(sourceId) {
    const table = getActiveSourceColorTable();
    if (table && table.colorById && table.colorById.has(sourceId)) {
      return table.colorById.get(sourceId);
    }
    if (presApi && typeof presApi.candidateSourceColorAtSlot === "function") {
      return presApi.candidateSourceColorAtSlot(hashStringFNV1a(sourceId) % 256).hex;
    }
    return WIRE.import;
  }

  function isMixedWorkspace() {
    const langs = Array.isArray(state.graph?.languages) ? state.graph.languages : [];
    return langs.length > 1;
  }

  function isFileVisibleByLanguage(file) {
    if (!file || state.langFilter === "all" || !isMixedWorkspace()) return true;
    const lang = file.language || "python";
    return lang === state.langFilter;
  }

  function langShortLabel(lang, filePath = "") {
    if (lang === "cpp") return "C++";
    if (lang === "java") return "JAVA";
    if (lang === "typescript") {
      const p = String(filePath || "");
      if (/\.d\.mts$/i.test(p)) return "D.MTS";
      if (/\.d\.cts$/i.test(p)) return "D.CTS";
      if (/\.d\.ts$/i.test(p)) return "D.TS";
      if (/\.tsx$/i.test(p)) return "TSX";
      if (/\.mts$/i.test(p)) return "MTS";
      if (/\.cts$/i.test(p)) return "CTS";
      return "TS";
    }
    if (lang === "javascript") {
      if (/\.jsx$/i.test(String(filePath || ""))) return "JSX";
      if (/\.mjs$/i.test(String(filePath || ""))) return "MJS";
      if (/\.cjs$/i.test(String(filePath || ""))) return "CJS";
      return "JS";
    }
    if (lang === "html") return /\.htm$/i.test(String(filePath || "")) ? "HTM" : "HTML";
    if (lang === "css") return "CSS";
    return "PY";
  }

  /** Room for 11px bold text in the widest font of the monospace stack, plus padding. */
  function langBadgeWidth(text) {
    return Math.round(text.length * 7.1 + 10);
  }

  function fileLanguageBadgeInfo(file) {
    const lang = file && file.language ? file.language : "python";
    const filePath = (file && (file.path || file.id || file.name)) || "";
    const cleanLang = lang === "cpp" || lang === "javascript" || lang === "typescript" || lang === "java" || lang === "html" || lang === "css" ? lang : "python";
    const text = langShortLabel(cleanLang, filePath);
    const width = langBadgeWidth(text);
    const fullName = cleanLang === "cpp" ? "C++" : cleanLang === "java" ? "Java" : cleanLang === "typescript" ? "TypeScript" : cleanLang === "javascript" ? "JavaScript" : cleanLang === "python" ? "Python" : text;
    return { lang: cleanLang, text, width, fullName };
  }

  function renderLanguageFilterBar() {
    if (!els.langFilterBar) return;
    const langs = Array.isArray(state.graph?.languages) ? state.graph.languages : [];
    const mixed = langs.length > 1;
    els.langFilterBar.classList.toggle("hidden", !mixed);
    if (!mixed) return;
    els.langFilterBar.querySelectorAll("[data-lang-filter]").forEach((btn) => {
      const val = btn.dataset.langFilter;
      const visible = val === "all" || langs.includes(val);
      btn.classList.toggle("hidden", !visible);
      const active = state.langFilter === val;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function appendChipLanguageBadge(g, lang, x, y, customText = null, customWidth = null) {
    if (!isMixedWorkspace()) return;
    const cleanLang = lang === "cpp" || lang === "javascript" || lang === "typescript" || lang === "java" || lang === "html" || lang === "css" ? lang : "python";
    const text = customText || langShortLabel(cleanLang);
    const w = customWidth || langBadgeWidth(text);
    g.appendChild(
      svgEl("rect", {
        x,
        y,
        width: w,
        height: 17,
        class: `chip-lang-pill lang-${cleanLang}`,
      })
    );
    g.appendChild(
      svgEl(
        "text",
        {
          x: x + w / 2,
          y: y + 12.4,
          "text-anchor": "middle",
          class: `chip-lang-text lang-${cleanLang}`,
        },
        text
      )
    );
  }

  function syncWebPageControls(info) {
    if (!els.webPageControls) return;
    if (!info || !info.active) {
      state.webPagingContext = null;
      els.webPageControls.classList.add("hidden");
      if (els.viewport) {
        els.viewport.classList.remove("has-web-paging");
      }
      return;
    }
    state.webPagingContext = info;
    els.webPageControls.classList.remove("hidden");
    if (els.viewport) {
      els.viewport.classList.add("has-web-paging");
    }
    if (els.webPageReadout) {
      const capTag = info.parseCapped ? " (parse cap)" : "";
      els.webPageReadout.textContent = `${info.startNum}–${info.endNum} of ${info.total}${capTag} · Page ${info.pageIdx + 1}/${info.totalPages}`;
    }
    if (els.btnWebPrevPage) {
      els.btnWebPrevPage.disabled = info.pageIdx <= 0;
    }
    if (els.btnWebNextPage) {
      els.btnWebNextPage.disabled = info.pageIdx >= info.totalPages - 1;
    }
  }

  function syncWireModeUi() {
    const isSimple = state.wireMode !== "detailed";
    const langs = Array.isArray(state.graph?.languages) ? state.graph.languages : [];
    const hasWeb = langs.includes("html") || langs.includes("css");
    setTogglePill(els.btnWireMode, isSimple ? "Simple" : "Detailed", !isSimple);
    if (els.viewport) {
      els.viewport.classList.toggle("wire-mode-simple", isSimple);
      els.viewport.classList.toggle("wire-mode-detailed", !isSimple);
      els.viewport.classList.toggle("no-web-files", !hasWeb);
    }
    if (els.legend) {
      els.legend.setAttribute("aria-hidden", isSimple ? "true" : "false");
    }
    const ukChip = document.querySelector(".filter-chip.unknown-call");
    if (ukChip) {
      ukChip.classList.toggle("hidden", isSimple);
    }
  }

  function persistUiState() {
    if (vscode && typeof vscode.setState === "function") {
      vscode.setState({
        experienceLevel: state.experienceLevel,
        wireMode: state.wireMode,
      });
    }
  }

  function buildSharedIndex(graph) {
    const fileById = new Map();
    const defById = new Map();
    const defsByFile = new Map();
    const outEdgesByFile = new Map();
    const inEdgesByFile = new Map();
    const diagsByFile = new Map();
    const diagsByDef = new Map();
    const fileLevelDiagsByFile = new Map();
    const entrySeeds = [];

    if (!graph) {
      return {
        fileById,
        defById,
        defsByFile,
        outEdgesByFile,
        inEdgesByFile,
        diagsByFile,
        diagsByDef,
        fileLevelDiagsByFile,
        entrySeeds,
        folderRoot: { name: "", path: "", folders: new Map(), files: [] },
      };
    }

    for (const file of graph.files || []) {
      fileById.set(file.id, file);
      defsByFile.set(file.id, []);
      outEdgesByFile.set(file.id, []);
      inEdgesByFile.set(file.id, []);
    }

    for (const edge of relations.bundleWorkspaceEdges(graph.workspaceEdges || [])) {
      if (outEdgesByFile.has(edge.source)) {
        outEdgesByFile.get(edge.source).push(edge);
      }
      if (inEdgesByFile.has(edge.target)) {
        inEdgesByFile.get(edge.target).push(edge);
      }
    }

    const hDefs = graph.hierarchy && Array.isArray(graph.hierarchy.definitions) ? graph.hierarchy.definitions : null;
    if (hDefs) {
      for (const d of hDefs) {
        defById.set(d.id, d);
        if (!defsByFile.has(d.file)) defsByFile.set(d.file, []);
        defsByFile.get(d.file).push(d);
      }
      const seeds = graph.hierarchy && Array.isArray(graph.hierarchy.entrySeeds) ? graph.hierarchy.entrySeeds : [];
      for (const s of seeds) entrySeeds.push(s);
    } else {
      // Fallback synthesis for lightweight/mock test graphs without hierarchy payload
      for (const file of graph.files || []) {
        for (const c of file.callables || []) {
          const rec = {
            id: c.id,
            file: file.id,
            kind: c.kind || "function",
            name: c.name,
            qualname: c.qualname || c.name,
            line: c.line || 1,
            endLine: c.endLine || c.line || 1,
            parentId: c.parentId || "",
            ownerClass: c.ownerClass || "",
            steps: [],
          };
          defById.set(rec.id, rec);
          defsByFile.get(file.id).push(rec);
        }
        for (const comp of file.internal?.components || []) {
          if (defById.has(comp.id) || comp.kind === "dynamic_sink" || comp.kind === "unresolved_sink") continue;
          const rec = {
            id: comp.id,
            file: file.id,
            kind: comp.kind || "component",
            name: comp.name,
            qualname: comp.name,
            line: comp.line || 1,
            endLine: comp.endLine || comp.line || 1,
            steps: [],
          };
          defById.set(rec.id, rec);
          defsByFile.get(file.id).push(rec);
          if (comp.kind === "entrypoint" && (file.entryInfo?.kind === "main_guard" || file.entryInfo?.kind === "main_module")) {
            entrySeeds.push({
              defId: rec.id,
              file: file.id,
              entryKind: file.entryInfo.kind,
              label: `${file.id} :: ${rec.name}`,
              line: rec.line,
              endLine: rec.endLine,
            });
          }
        }
      }
    }

    // Build deterministic folder tree once in O(F * depth)
    const folderRoot = { name: "", path: "", folders: new Map(), files: [] };
    const sortedFiles = (graph.files || []).slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const file of sortedFiles) {
      const parts = String(file.path || file.id).split("/").filter(Boolean);
      let cur = folderRoot;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const seg = parts[i];
        const nextPath = cur.path ? `${cur.path}/${seg}` : seg;
        if (!cur.folders.has(seg)) {
          cur.folders.set(seg, { name: seg, path: nextPath, folders: new Map(), files: [] });
        }
        cur = cur.folders.get(seg);
      }
      cur.files.push(file);
    }

    const idx = {
      fileById,
      defById,
      defsByFile,
      outEdgesByFile,
      inEdgesByFile,
      diagsByFile,
      diagsByDef,
      fileLevelDiagsByFile,
      entrySeeds,
      folderRoot,
    };
    reindexSharedDiagnostics(idx, graph);
    return idx;
  }

  function reindexSharedDiagnostics(idx, graph) {
    if (!idx || !graph) return;
    idx.diagsByFile.clear();
    idx.diagsByDef.clear();
    idx.fileLevelDiagsByFile.clear();

    const all = Array.isArray(graph.diagnostics) ? graph.diagnostics : [];
    for (const d of all) {
      if (!d || !d.file) continue;
      if (!idx.diagsByFile.has(d.file)) idx.diagsByFile.set(d.file, []);
      idx.diagsByFile.get(d.file).push(d);

      const origin = d.origin;
      let ownerDefId = null;
      if (origin && origin.type !== "file" && !origin.staleScope) {
        if (origin.id && idx.defById.has(origin.id)) {
          ownerDefId = origin.id;
        } else if (origin.chipId && idx.defById.has(origin.chipId)) {
          ownerDefId = origin.chipId;
        } else if (origin.type === "module" && origin.id && origin.id.startsWith("entry:")) {
          const altMainId = origin.id.replace(":__module__", ":__main__");
          if (idx.defById.has(altMainId)) ownerDefId = altMainId;
        }
      }
      if (ownerDefId) {
        if (!idx.diagsByDef.has(ownerDefId)) idx.diagsByDef.set(ownerDefId, []);
        idx.diagsByDef.get(ownerDefId).push(d);
      } else {
        // Fallback to owning file when no reliable block owner exists
        if (!idx.fileLevelDiagsByFile.has(d.file)) idx.fileLevelDiagsByFile.set(d.file, []);
        idx.fileLevelDiagsByFile.get(d.file).push(d);
      }
    }
  }

  function recordFileDetailInLru(fileId) {
    if (!fileId || !state.sharedIndex) return;
    const { maxFileDetailCache } = getRuntimeOpts();
    state.fileDetailLru = state.fileDetailLru.filter((id) => id !== fileId);
    state.fileDetailLru.push(fileId);
    while (state.fileDetailLru.length > maxFileDetailCache) {
      const oldest = state.fileDetailLru.shift();
      if (!oldest || oldest === state.navigation.activeFileId) continue;
      const oldFile = state.sharedIndex.fileById.get(oldest);
      if (oldFile && state.graph && state.graph.analysisProfile === "scalable-summary") {
        oldFile.internal = null;
        oldFile.callables = null;
        oldFile.localDataFlow = null;
        oldFile.detailLoaded = false;
        state.fileColorTables.delete(oldest);
      }
    }
  }

  function applyFileDetailPayload(detail) {
    if (!detail || !detail.fileId || !state.sharedIndex) return;
    const file = state.sharedIndex.fileById.get(detail.fileId);
    if (!file) return;
    if (detail.internal) file.internal = detail.internal;
    if (Array.isArray(detail.callables)) file.callables = detail.callables;
    if (detail.metrics) file.metrics = { ...(file.metrics || {}), ...detail.metrics };
    if (detail.dataFlow) file.localDataFlow = detail.dataFlow;
    file.detailLoaded = true;
    state.fileColorTables.delete(file.id);
    recordFileDetailInLru(file.id);
    rebuildSearchIndex();
  }

  const wireMarkers = relations.createWireMarkers({
    svgEl, getSourceColorSlot, getSourceColor, getMode: () => state.wireMode
  });
  const { renderDefs, markerForEdge } = wireMarkers;

  const { layoutWorkspace, routeEdges, routeDanglingWires } = window.CircuitLayout;
  const routeDanglingSafe =
    typeof routeDanglingWires === "function"
      ? routeDanglingWires
      : (_specs, _pos, bounds) => ({ wires: [], bounds: bounds || { minX: 0, minY: 0, width: 1200, height: 800 } });

  function debuggerSourceFallback(diag) {
    const at = String(diag?.adapterType || "").toLowerCase();
    if (at === "cppdbg" || at === "cppvsdbg" || at === "lldb" || at === "codelldb") return "C++ Debugger";
    if (
      at === "node" ||
      at === "node2" ||
      at === "pwa-node" ||
      at === "pwa-chrome" ||
      at === "pwa-msedge" ||
      at === "node-terminal" ||
      at === "chrome" ||
      at === "msedge" ||
      at === "extensionhost"
    ) {
      return "JavaScript Debugger";
    }
    if (at === "python" || at === "debugpy") return "Python Debugger";
    if (at === "jdk" || at === "java" || at === "java+") return "Java Debugger";
    return "Debugger";
  }

  function diagnosticKindLabel(diagOrKind, level) {
    const lvl = level || state.experienceLevel;
    const isObj = diagOrKind && typeof diagOrKind === "object";
    const originKind = isObj ? diagOrKind.originKind : null;
    const severity = isObj ? diagOrKind.severity : null;
    if (originKind === "debugger") {
      const at = String(diagOrKind.adapterType || "").toLowerCase();
      const isCppDbg = at === "cppdbg" || at === "cppvsdbg" || at === "lldb" || at === "codelldb";
      const isJsDbg =
        at === "node" ||
        at === "node2" ||
        at === "pwa-node" ||
        at === "pwa-chrome" ||
        at === "pwa-msedge" ||
        at === "node-terminal" ||
        at === "chrome" ||
        at === "msedge" ||
        at === "extensionhost";
      const isPyDbg = at === "python" || at === "debugpy";
      const isJavaDbg = at === "jdk" || at === "java" || at === "java+";
      return lvl === "beginner"
        ? isCppDbg
          ? "C++ stopped on an exception"
          : isJavaDbg
          ? "Java stopped on an exception"
          : isJsDbg
          ? "JavaScript stopped on an error"
          : isPyDbg
          ? "Python stopped on an error"
          : "Stopped on an exception"
        : "Debugger Exception";
    }
    if (severity === "warning") {
      return lvl === "beginner" ? "Editor warning" : "Warning";
    }
    if (severity === "error" || originKind === "editor") {
      return lvl === "beginner" ? "Editor error" : "Error";
    }
    const kind = isObj ? diagOrKind.kind : diagOrKind;
    if (lvl === "beginner" && kind === "unbound_call") {
      return "Unknown function";
    }
    const map = {
      syntax_error: "Syntax Error",
      missing_local_module: "Missing Local Module",
      missing_local_symbol: "Missing Local Symbol",
      unbound_call: "Unbound Call",
    };
    return map[kind] || kind || "Problem";
  }

  function buildDanglingWireSpecs(diags, resolveAnchorFn, scopePrefix) {
    if (!state.filters.broken || !Array.isArray(diags) || diags.length === 0) {
      return [];
    }
    const grouped = new Map();
    for (const d of diags) {
      const anchorId = resolveAnchorFn(d);
      if (!anchorId) continue;
      if (!grouped.has(anchorId)) grouped.set(anchorId, []);
      grouped.get(anchorId).push(d);
    }

    const specs = [];
    for (const [anchorId, list] of grouped.entries()) {
      if (list.length <= 3) {
        for (const d of list) {
          const sev = d.severity === "warning" ? "warning" : "error";
          const originKind = d.originKind || "editor";
          const shortLbl =
            originKind === "debugger"
              ? d.code || d.symbol || "Exception"
              : d.symbol || d.code || `L${d.line}`;
          const mark = originKind === "debugger" ? "DBG" : sev === "warning" ? "▲" : "!";
          specs.push({
            id: `dangling:${scopePrefix}:${d.id}`,
            anchorId,
            diagnostics: [d],
            count: 1,
            errorCount: sev === "error" ? 1 : 0,
            warningCount: sev === "warning" ? 1 : 0,
            severity: sev,
            originKind,
            hasDebugger: originKind === "debugger",
            labels: [`${mark} ${truncate(shortLbl, 14)}`, `${mark} ${truncate(shortLbl, 7)}`],
            confidence: d.confidence || "confirmed",
          });
        }
      } else {
        const errorCount = list.filter((d) => d.severity !== "warning").length;
        const warningCount = list.length - errorCount;
        const sev = errorCount > 0 ? "error" : "warning";
        const hasDebugger = list.some((d) => d.originKind === "debugger");
        const groupLabel =
          errorCount > 0 && warningCount > 0
            ? `${errorCount}E ${warningCount}W`
            : errorCount > 0
            ? `${list.length} issues`
            : `${list.length} warns`;
        const mark = sev === "warning" ? "▲" : "✕";
        specs.push({
          id: `dangling-group:${scopePrefix}:${anchorId}`,
          anchorId,
          diagnostics: list,
          count: list.length,
          errorCount,
          warningCount,
          severity: sev,
          originKind: hasDebugger ? "debugger" : "editor",
          hasDebugger,
          labels: [`${mark} ${groupLabel}`, `${mark} ${list.length}`],
          confidence: list.some((d) => d.confidence !== "probable") ? "confirmed" : "probable",
        });
      }
    }
    return specs;
  }

  function buildUnknownCallWireSpecs(unknownCalls, resolveAnchorFn, scopePrefix) {
    if (state.wireMode !== "detailed" || state.filters.unknownCall === false || !Array.isArray(unknownCalls) || unknownCalls.length === 0) {
      return { specs: [], total: 0, capped: false };
    }
    const maxUnknownWires = getRuntimeOpts().maxUnknownWires || 200;
    const deduped = [];
    const seen = new Set();
    for (const uc of unknownCalls) {
      if (!uc) continue;
      const cat = uc.category === "dynamic" ? "dynamic" : "unresolved";
      if (!state.filters[cat]) continue;
      const anchorId = resolveAnchorFn(uc);
      if (!anchorId) continue;
      const key = `${anchorId}\0${uc.file}\0${uc.line}\0${uc.column || 1}\0${uc.expression || uc.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push({ uc, anchorId });
    }

    const grouped = new Map();
    for (const { uc, anchorId } of deduped) {
      if (!grouped.has(anchorId)) grouped.set(anchorId, []);
      grouped.get(anchorId).push(uc);
    }

    const specs = [];
    let capped = false;
    for (const [anchorId, list] of grouped.entries()) {
      if (specs.length >= maxUnknownWires) {
        capped = true;
        break;
      }
      if (list.length <= 3) {
        for (const uc of list) {
          if (specs.length >= maxUnknownWires) {
            capped = true;
            break;
          }
          const name = uc.target || uc.expression || "unknown()";
          specs.push({
            id: `unknown-wire:${scopePrefix}:${uc.id}`,
            wireKind: "unknown_call",
            anchorId,
            unknownCalls: [uc],
            count: 1,
            labels: [truncate(name, 13), truncate(name, 7), ""],
          });
        }
      } else {
        specs.push({
          id: `unknown-wire-group:${scopePrefix}:${anchorId}`,
          wireKind: "unknown_call",
          anchorId,
          unknownCalls: list,
          count: list.length,
          labels: [`${list.length} unknown calls`, `${list.length} calls`, String(list.length)],
        });
      }
    }
    return { specs, total: deduped.length, capped };
  }

  function appendUnknownWireElements(danglingLayer, routedWires) {
    state.currentUnknownWires = routedWires;
    if (state.wireMode !== "detailed") return;

    for (const item of routedWires) {
      const { spec, label, d, tipX, tipY, badgeX, badgeY, badgeW, badgeH, compact } = item;
      const calls = spec.unknownCalls || [];
      const first = calls[0];
      if (!first) continue;
      const callIds = calls.map((x) => x.id);
      const isSelected = isMarkerSelected(spec.id, callIds);
      const ariaLabel =
        spec.count > 1
          ? `${spec.count} unknown calls in ${first.file} (click to inspect)`
          : `Unknown call ${first.expression} at ${first.file}:${first.line}`;

      const g = svgEl("g", {
        class: `unknown-wire-group${isSelected ? " selected" : ""}`,
        tabindex: "0",
        role: "button",
        "aria-label": ariaLabel,
        "data-wire-id": spec.id,
        "data-anchor-id": spec.anchorId,
        "data-unknown-ids": callIds.join(","),
        "data-unknown-count": String(spec.count),
        ...(compact ? { "data-compact": "true" } : {}),
      });

      g.appendChild(
        svgEl(
          "title",
          {},
          spec.count > 1
            ? `${spec.count} unknown calls in ${first.file} — click to inspect`
            : `${first.expression} (${first.file}:${first.line}:${first.column || 1}) — ${first.reason}`
        )
      );

      g.appendChild(svgEl("path", { d, class: "unknown-wire-hit" }));
      g.appendChild(
        svgEl("path", {
          d,
          class: "unknown-wire-path",
          stroke: WIRE.unknown,
          "marker-end": "none",
        })
      );

      // '?' endpoint marker (clickable inside same group)
      g.appendChild(svgEl("circle", { cx: tipX, cy: tipY, r: 8.5, class: "unknown-wire-q-bg" }));
      g.appendChild(
        svgEl(
          "text",
          {
            x: tipX,
            y: tipY + 3.8,
            "text-anchor": "middle",
            class: "unknown-wire-q-text",
          },
          "?"
        )
      );

      // A crowded spot gets a shorter label or none. The title and accessible name keep the full text.
      if (badgeW > 0) {
        g.appendChild(
          svgEl("rect", { x: badgeX, y: badgeY, width: badgeW, height: badgeH, class: "unknown-wire-badge-bg" })
        );
        g.appendChild(
          svgEl(
            "text",
            { x: badgeX + badgeW / 2, y: badgeY + 12.9, "text-anchor": "middle", class: "unknown-wire-badge-text" },
            label
          )
        );
      }

      const activateUnknown = (ev) => {
        ev.stopPropagation();
        cancelEnsureNodeVisible();
        state.selectedId = spec.id;
        state.activeUnknownGroupCalls = calls;
        const focusId =
          state.activeUnknownCallId && calls.some((x) => x.id === state.activeUnknownCallId)
            ? state.activeUnknownCallId
            : first.id;
        state.activeUnknownCallId = focusId;
        inspectUnknownCalls(calls, focusId);
        openInspector();
        updateSelectionClasses();
      };

      bindItemSelect(g, activateUnknown);

      danglingLayer.appendChild(g);
    }
  }

  function renderCombinedDanglingWires(danglingLayer, diagSpecs, unknownInfo, positions, baseBounds, insideFile, wirePaths = []) {
    const combinedSpecs = [...diagSpecs, ...(unknownInfo?.specs || [])];
    const routed = routeDanglingSafe(combinedSpecs, positions, baseBounds, insideFile, wirePaths);
    const diagWires = [];
    const unknownWires = [];
    for (const w of routed.wires) {
      if (w.spec.wireKind === "unknown_call") unknownWires.push(w);
      else diagWires.push(w);
    }
    appendDanglingWireElements(danglingLayer, diagWires);
    appendUnknownWireElements(danglingLayer, unknownWires);
    state.unknownRenderInfo = {
      total: unknownInfo ? unknownInfo.total : 0,
      rendered: unknownInfo ? unknownInfo.specs.reduce((s, sp) => s + sp.count, 0) : 0,
      capped: Boolean(unknownInfo && unknownInfo.capped),
    };
    return routed.bounds;
  }

  function appendDanglingWireElements(danglingLayer, routedWires) {
    state.currentDanglingWires = routedWires;
    for (const item of routedWires) {
      const { spec, label, d, tipX, tipY, badgeX, badgeY, badgeW, badgeH } = item;
      const first = spec.diagnostics[0];
      const diagIds = spec.diagnostics.map((x) => x.id);
      const sevClass = `severity-${spec.severity || "error"}`;
      const dbgClass = spec.hasDebugger ? " origin-debugger" : "";
      const isSelected = isMarkerSelected(spec.id, diagIds);
      const ariaLabel =
        spec.count > 1
          ? `${spec.count} reported problems (${spec.errorCount} error, ${spec.warningCount} warning) on ${first.file}`
          : `${diagnosticKindLabel(first, state.experienceLevel)} from ${first.source || "VS Code"}: ${first.message} at ${first.file}:${first.line}`;

      const g = svgEl("g", {
        class: `dangling-wire-group ${sevClass}${dbgClass}${isSelected ? " selected" : ""}`,
        tabindex: "0",
        role: "button",
        "aria-label": ariaLabel,
        "data-wire-id": spec.id,
        "data-anchor-id": spec.anchorId,
        "data-diag-ids": diagIds.join(","),
        "data-diag-count": String(spec.count),
        "data-severity": spec.severity || "error",
      });

      g.appendChild(
        svgEl(
          "title",
          {},
          spec.count > 1
            ? `${spec.count} issues in ${first.file} (${spec.errorCount} error, ${spec.warningCount} warning — click to inspect)`
            : `${first.file}:${first.line}:${first.column || 1} [${first.source || "VS Code"}] — ${first.message}`
        )
      );

      g.appendChild(svgEl("path", { d, class: "dangling-wire-hit" }));
      g.appendChild(
        svgEl("path", {
          d,
          class: `dangling-wire-path ${sevClass}`,
          "marker-end": "none",
        })
      );

      // Clear loose tip / break in empty space (no arrow, no target node)
      g.appendChild(svgEl("circle", { cx: tipX, cy: tipY, r: 3.3, class: "dangling-wire-tip-ring" }));
      const bSz = 4.5;
      const tipPath =
        spec.severity === "warning"
          ? `M ${tipX.toFixed(1)} ${(tipY - bSz).toFixed(1)} L ${tipX.toFixed(1)} ${(tipY + 1.5).toFixed(1)} M ${tipX.toFixed(1)} ${(tipY + 3.8).toFixed(1)} L ${tipX.toFixed(1)} ${(tipY + 4.2).toFixed(1)}`
          : `M ${(tipX - bSz).toFixed(1)} ${(tipY - bSz).toFixed(1)} L ${(tipX + bSz).toFixed(1)} ${(tipY + bSz).toFixed(1)} M ${(tipX - bSz).toFixed(1)} ${(tipY + bSz).toFixed(1)} L ${(tipX + bSz).toFixed(1)} ${(tipY - bSz).toFixed(1)}`;
      g.appendChild(
        svgEl("path", {
          d: tipPath,
          class: "dangling-wire-tip-break",
        })
      );

      // Severity badge next to loose tip (never overlapping chip body)
      g.appendChild(
        svgEl("rect", {
          x: badgeX,
          y: badgeY,
          width: badgeW,
          height: badgeH,
          class: "dangling-wire-badge-bg",
        })
      );
      g.appendChild(
        svgEl(
          "text",
          {
            x: badgeX + badgeW / 2,
            y: badgeY + 12.9,
            "text-anchor": "middle",
            class: "dangling-wire-badge-text",
          },
          label
        )
      );

      const activateWire = (ev) => {
        ev.stopPropagation();
        cancelEnsureNodeVisible();
        state.selectedId = spec.id;
        state.activeWireGroupDiags = spec.diagnostics;
        const focusId =
          state.activeDiagId && spec.diagnostics.some((x) => x.id === state.activeDiagId)
            ? state.activeDiagId
            : first.id;
        state.activeDiagId = focusId;
        inspectDiagnostics(spec.diagnostics, focusId);
        openInspector();
        updateSelectionClasses();
        updateIssuesNav();
      };

      bindItemSelect(g, activateWire);

      danglingLayer.appendChild(g);
    }
  }

  /** A marker looks selected while the inspector shows one of its items. Picking a block or wire releases it. */
  function isMarkerSelected(wireId, itemIds) {
    if (state.selectedId === wireId) return true;
    const shown = state.inspectorItemKey || "";
    const activeId = shown.startsWith("unknown:")
      ? state.activeUnknownCallId
      : shown.startsWith("diagnostic:") || shown === "issues"
      ? state.activeDiagId
      : null;
    return Boolean(activeId) && itemIds.includes(activeId);
  }

  // More labels than this at once would cover the cards. Hovering a wire still shows its own.
  const MAX_LOCKED_LABELS = 12;
  let neighborhoodCache = null;

  /** The selected block, everything downstream of it and its direct callers. Null when no drawn block is selected. */
  function selectedNeighborhood() {
    const id = state.selectedId;
    const edges = state.currentVisibleEdges;
    if (!id || !state.currentPositions.has(id)) return null;
    if (neighborhoodCache?.id === id && neighborhoodCache.edges === edges) return neighborhoodCache;

    const outAdj = new Map();
    for (const e of edges) {
      if (!outAdj.has(e.source)) outAdj.set(e.source, []);
      outAdj.get(e.source).push(e);
    }
    const nodes = new Set([id]);
    const wires = new Set();
    // The loop also visits blocks added while it runs, so it walks each downstream block once.
    for (const cur of nodes) {
      for (const e of outAdj.get(cur) || []) {
        wires.add(edgeKey(e));
        nodes.add(e.target);
      }
    }
    for (const e of edges) {
      if (e.target !== id) continue;
      wires.add(edgeKey(e));
      nodes.add(e.source);
    }
    neighborhoodCache = { id, edges, nodes, wires };
    return neighborhoodCache;
  }

  /**
   * Highlight the selected block's neighborhood and dim the rest. This follows the selection, never the
   * pointer, and every redraw applies it again. A running trace does its own dimming.
   */
  function syncSelectionHighlight() {
    const near = state.activeTrace ? null : selectedNeighborhood();
    const showLabels = Boolean(near) && near.wires.size <= MAX_LOCKED_LABELS;
    els.svg.querySelectorAll(".chip-group").forEach((g) => {
      const hit = Boolean(near) && near.nodes.has(g.dataset.nodeId);
      g.classList.toggle("dimmed", Boolean(near) && !hit);
      g.classList.toggle("reachable-node", hit && g.dataset.nodeId !== near.id);
    });
    els.svg.querySelectorAll(".wire-group").forEach((g) => {
      const hit = Boolean(near) && near.wires.has(g.dataset.edgeId);
      g.classList.toggle("dimmed", Boolean(near) && !hit);
      g.classList.toggle("reachable-wire", hit);
      g.classList.toggle("show-label", hit && showLabels);
    });
    dimMarkers((anchorId) => Boolean(near) && !near.nodes.has(anchorId));
    // A trace syncs Flow itself once its wires are marked.
    if (!state.activeTrace) syncFlowPulses();
  }

  const FLOW_PERIOD_MS = 2200; // Matches the signalFlow duration in circuit.css.
  const FLOW_BUDGET = 60; // Pulses a map can animate at any zoom before it counts as busy.
  const FLOW_FADE = 0.25;
  let syncedFlowDensity = null;

  /** Share of pulses to animate. Busy maps thin out as they zoom out. Steps of 0.02 skip needless updates. */
  function flowDensity() {
    const count = Math.min(state.currentVisibleEdges.length, getRuntimeOpts().maxVisibleWires);
    const base = Math.min(1, Math.max(0.25, FLOW_BUDGET / Math.max(1, count)));
    const zoom = Math.min(1, Math.max(0, (state.transform.scale - 0.4) / 0.5));
    return Math.round((base + (1 - base) * zoom) * 50) / 50;
  }

  /**
   * Choose which pulses animate, and how strongly. Rank and phase come from the edge ID, and every phase counts
   * from the document clock, so a redrawn wire continues where it was.
   */
  function syncFlowPulses(restart = false) {
    const density = flowDensity();
    syncedFlowDensity = density;
    const now = Number(document.timeline?.currentTime) || 0;
    const groups = Array.from(els.svg.querySelectorAll(".wire-group"));
    const isHighlighted = (g) => g.classList.contains("reachable-wire") || g.classList.contains("trace-wire");
    // Highlighted wires all animate unless the highlight itself covers a busy map.
    const highlighted = groups.filter(isHighlighted).length;
    const highlightDensity = Math.max(density, Math.min(1, FLOW_BUDGET / Math.max(1, highlighted)));
    for (const g of groups) {
      const pulse = g.querySelector(".wire-pulse");
      if (!pulse) continue;
      // Mix the hash so that similar IDs still spread out.
      let h = hashStringFNV1a(g.dataset.edgeId);
      h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
      h = (h ^ (h >>> 16)) >>> 0;
      const phase = (h & 0xffff) / 0x10000;
      const rank = (h >>> 16) / 0x10000;
      const share = g.classList.contains("selected") ? 1 : isHighlighted(g) ? highlightDensity : density;
      // Pulses near the cutoff fade with zoom instead of popping in and out.
      const strength = Math.min(1, Math.max(0, (share * (1 + FLOW_FADE) - rank) / FLOW_FADE));
      const idle = strength === 0;
      if (!idle && (restart || pulse.classList.contains("flow-idle"))) {
        pulse.style.animationDelay = `${-Math.round((now + phase * FLOW_PERIOD_MS) % FLOW_PERIOD_MS)}ms`;
      }
      pulse.classList.toggle("flow-idle", idle);
      pulse.style.opacity = strength.toFixed(2);
    }
  }

  /** Unknown-call and problem markers dim together with the block they hang from. */
  function dimMarkers(isAnchorDimmed) {
    els.svg.querySelectorAll(".dangling-wire-group, .unknown-wire-group").forEach((g) => {
      g.classList.toggle("dimmed", isAnchorDimmed(g.dataset.anchorId));
    });
  }

  function clearTraceHighlight() {
    els.svg.querySelectorAll(".trace-focus").forEach((el) => el.classList.remove("trace-focus"));
    els.svg.querySelectorAll(".trace-wire").forEach((el) => el.classList.remove("trace-wire"));
    syncSelectionHighlight();
  }

  function applyTraceHighlight() {
    clearTraceHighlight();
    if (!state.activeTrace || !state.activeTrace.result || !state.activeTrace.result.startNode) {
      if (state.activeTrace) syncFlowPulses();
      return;
    }
    const res = state.activeTrace.result;
    const isFileView = state.navigation.view === "file";

    if (!isFileView) {
      const touched = new Set(res.touchedFiles || []);
      const transKeys = new Set((res.fileTransitions || []).map((t) => `${t.source}->${t.target}`));
      els.svg.querySelectorAll(".chip-group").forEach((g) => {
        const hit = touched.has(g.dataset.nodeId);
        g.classList.toggle("trace-focus", hit);
        g.classList.toggle("dimmed", !hit);
      });
      els.svg.querySelectorAll(".wire-group").forEach((g) => {
        const hit =
          transKeys.has(`${g.dataset.source}->${g.dataset.target}`) ||
          transKeys.has(`${g.dataset.target}->${g.dataset.source}`);
        g.classList.toggle("trace-wire", hit);
        g.classList.toggle("dimmed", !hit);
      });
      dimMarkers((anchorId) => !touched.has(anchorId));
    } else {
      const touchedScopes = new Set(res.touchedScopeIds || []);
      els.svg.querySelectorAll(".chip-group").forEach((g) => {
        const hit = touchedScopes.has(g.dataset.nodeId);
        g.classList.toggle("trace-focus", hit);
        g.classList.toggle("dimmed", touchedScopes.size > 0 && !hit);
      });
      dimMarkers((anchorId) => touchedScopes.size > 0 && !touchedScopes.has(anchorId));
    }
    syncFlowPulses();
  }

  function collectGraphCapSummary(graph, hierModel = null) {
    if (!graph) {
      return { hasAnyCap: false };
    }
    const caps = graph.caps || {};
    const files = Array.isArray(graph.files) ? graph.files : [];
    const totalDiscovered = graph.totalDiscoveredFiles || graph.summary?.totalDiscoveredFiles || files.length;
    const filesTruncated = Boolean(graph.truncated || caps.filesTruncated);
    const omittedSample = Array.isArray(caps.omittedFilesSample)
      ? caps.omittedFilesSample
      : Array.isArray(graph.omittedFiles)
      ? graph.omittedFiles
      : [];
    const omittedFileCount = Number.isInteger(caps.omittedFileCount)
      ? caps.omittedFileCount
      : Math.max(0, totalDiscovered - files.length);
    const defsTruncated = Boolean(caps.defsTruncated || graph.hierarchy?.defsTruncated);
    const defsTruncatedFiles = Array.isArray(caps.defsTruncatedFiles) ? caps.defsTruncatedFiles : [];
    const htmlElementsCappedFiles = Array.isArray(caps.htmlElementsCappedFiles) && caps.htmlElementsCappedFiles.length > 0
      ? caps.htmlElementsCappedFiles
      : files
          .filter((f) => f.language === "html" && f.webMeta?.elementsCapped)
          .map((f) => ({
            file: f.id,
            parsed: f.webMeta.totalParsed || f.metrics?.elements || 0,
            seen: f.webMeta.totalSeen || f.metrics?.elements || 0,
            limit: f.webMeta.parseCapLimit || 4000,
            truncatedAtLine: f.webMeta.truncatedAtLine || null,
          }));
    const cssRulesCappedFiles = Array.isArray(caps.cssRulesCappedFiles) && caps.cssRulesCappedFiles.length > 0
      ? caps.cssRulesCappedFiles
      : files
          .filter((f) => f.language === "css" && f.webMeta?.rulesCapped)
          .map((f) => ({
            file: f.id,
            parsed: f.webMeta.totalParsed || f.metrics?.rules || 0,
            seen: f.webMeta.totalSeen || f.metrics?.rules || 0,
            limit: f.webMeta.parseCapLimit || 3000,
            truncatedAtLine: f.webMeta.truncatedAtLine || null,
          }));
    const webEdgesCappedFiles = Array.isArray(caps.webEdgesCappedFiles) ? caps.webEdgesCappedFiles : [];
    const webPropagationCappedFiles = Array.isArray(caps.webPropagationCappedFiles) ? caps.webPropagationCappedFiles : [];
    const jsTokensCappedFiles = Array.isArray(caps.jsTokensCappedFiles) ? caps.jsTokensCappedFiles : [];
    const oversizedFiles = Array.isArray(caps.oversizedFiles) ? caps.oversizedFiles : [];
    const hierDomCapped = Boolean(hierModel && hierModel.domCapped);
    const hierDepthCapped = Boolean(hierModel && hierModel.depthCapped);
    const hierPageCapped = Boolean(hierModel && hierModel.pageCapped);

    const webParseCappedSet = new Set([
      ...htmlElementsCappedFiles.map((e) => e.file),
      ...cssRulesCappedFiles.map((e) => e.file),
    ]);
    const nonWebDefsTruncatedFiles = defsTruncatedFiles.filter((fid) => !webParseCappedSet.has(fid));
    const hasHierarchyDefsCap = Boolean(
      defsTruncated &&
        (nonWebDefsTruncatedFiles.length > 0 ||
          (defsTruncatedFiles.length === 0 && (graph.languages || []).includes("python")))
    );

    const hasAnyCap = Boolean(
      filesTruncated ||
      hasHierarchyDefsCap ||
      htmlElementsCappedFiles.length > 0 ||
      cssRulesCappedFiles.length > 0 ||
      webEdgesCappedFiles.length > 0 ||
      webPropagationCappedFiles.length > 0 ||
      jsTokensCappedFiles.length > 0 ||
      oversizedFiles.length > 0 ||
      hierDomCapped ||
      hierDepthCapped ||
      hierPageCapped ||
      graph.analysisProfile === "scalable-summary"
    );

    return {
      hasAnyCap,
      filesTruncated,
      scannedCount: files.length,
      totalDiscovered,
      maxFiles: graph.maxFiles || caps.maxFiles || files.length,
      omittedFileCount,
      omittedSample,
      omittedByLanguage: caps.omittedByLanguage || null,
      defsTruncated: hasHierarchyDefsCap,
      defsTruncatedFiles: nonWebDefsTruncatedFiles,
      htmlElementsCappedFiles,
      cssRulesCappedFiles,
      webEdgesCappedFiles,
      webPropagationCappedFiles,
      jsTokensCappedFiles,
      oversizedFiles,
      hierDomCapped,
      hierDepthCapped,
      hierPageCapped,
      hierModel,
    };
  }

  function buildCoverageLimitsHtml(capInfo) {
    const sections = [];
    if (capInfo.filesTruncated) {
      const langRows = capInfo.omittedByLanguage
        ? Object.entries(capInfo.omittedByLanguage)
            .map(([lang, st]) => `${lang}: ${st.scanned}/${st.total}`)
            .join(" · ")
        : "";
      const omittedListHtml = capInfo.omittedSample.length > 0
        ? `<ul class="detail-list" style="margin-top:6px">${capInfo.omittedSample
            .slice(0, 30)
            .map((o) => {
              const p = typeof o === "string" ? o : o.path;
              const l = typeof o === "object" && o.language ? o.language.toUpperCase() : "";
              const isInspectPending = state.pendingInspectOmitted && state.pendingInspectOmitted.filePath === p;
              return `<li class="method-row">
                <span class="method-row-label" title="${escapeHtml(p)}">${l ? `[${escapeHtml(l)}] ` : ""}${escapeHtml(p)}</span>
                <span class="method-row-actions">
                  <button type="button" class="btn-mini" data-inspect-omitted="${escapeHtml(p)}"${isInspectPending ? " disabled" : ""}>${isInspectPending ? "Loading…" : "Inspect"}</button>
                  <button type="button" class="btn-mini accent" data-open-omitted="${escapeHtml(p)}">Open</button>
                </span>
              </li>`;
            })
            .join("")}</ul>`
        : `<p class="muted">Individual omitted paths were not listed beyond scan cap.</p>`;
      const moreNote = capInfo.omittedFileCount > capInfo.omittedSample.length
        ? `<p class="muted" style="margin-top:4px">Showing first ${capInfo.omittedSample.length} of ${capInfo.omittedFileCount} omitted files. Raise <code>circuitlens.maxFiles</code> in Settings to scan more.</p>`
        : `<p class="muted" style="margin-top:4px">Raise <code>circuitlens.maxFiles</code> in Settings to scan more files automatically.</p>`;
      sections.push(`<div class="detail-section">
        <h3>File Discovery Cap (${capInfo.scannedCount}/${capInfo.totalDiscovered} scanned)</h3>
        ${langRows ? `<div class="plain-callout" style="margin-bottom:6px">${escapeHtml(langRows)}</div>` : ""}
        ${omittedListHtml}
        ${moreNote}
      </div>`);
    }

    const webCappedAll = [
      ...capInfo.htmlElementsCappedFiles.map((e) => ({ ...e, kind: "HTML elements" })),
      ...capInfo.cssRulesCappedFiles.map((e) => ({ ...e, kind: "CSS rules" })),
    ];
    if (webCappedAll.length > 0) {
      sections.push(`<div class="detail-section">
        <h3>HTML / CSS Parse Caps (${webCappedAll.length} file${webCappedAll.length === 1 ? "" : "s"})</h3>
        <ul class="detail-list">${webCappedAll
          .map((e) => {
            const isExpandPending = state.pendingExpandFiles.has(e.file);
            return `<li class="method-row">
            <span class="method-row-label" title="${escapeHtml(e.file)}">${escapeHtml(e.file)} · ${escapeHtml(e.kind)}: ${e.parsed}/${e.seen || e.parsed} (cap ${e.limit})</span>
            <span class="method-row-actions">
              <button type="button" class="btn-mini" data-expand-web-file="${escapeHtml(e.file)}"${isExpandPending ? " disabled" : ""}>${isExpandPending ? "Loading…" : "Load More"}</button>
              <button type="button" class="btn-mini accent" data-open-file-line="${escapeHtml(e.file)}" data-open-line="${e.truncatedAtLine || 1}">L${e.truncatedAtLine || 1}</button>
            </span>
          </li>`;
          })
          .join("")}</ul>
      </div>`);
    }

    if (capInfo.defsTruncated || capInfo.hierDomCapped || capInfo.hierDepthCapped || capInfo.hierPageCapped) {
      const hRows = [];
      if (capInfo.defsTruncated) hRows.push("Definitions index reached its safety cap.");
      if (capInfo.hierDomCapped && capInfo.hierModel) {
        hRows.push(`Hierarchy canvas capped at ${capInfo.hierModel.renderedCardCount}/${capInfo.hierModel.hierDomCap} cards.`);
      }
      if (capInfo.hierDepthCapped && capInfo.hierModel) {
        hRows.push(`Deep call chains stopped at depth ${capInfo.hierModel.hierMaxDepth}.`);
      }
      if (capInfo.hierPageCapped && capInfo.hierModel) {
        hRows.push("Long branches are paged. Show more reveals the rest.");
      }
      const affDefs = capInfo.defsTruncatedFiles.length > 0
        ? `<ul class="detail-list" style="margin-top:6px">${capInfo.defsTruncatedFiles
            .slice(0, 20)
            .map((fid) => `<li class="method-row">
              <span class="method-row-label">${escapeHtml(fid)}</span>
              <span class="method-row-actions">
                <button type="button" class="btn-mini" data-focus-affected-file="${escapeHtml(fid)}">Inspect</button>
                <button type="button" class="btn-mini accent" data-open-omitted="${escapeHtml(fid)}">Open</button>
              </span>
            </li>`)
            .join("")}</ul>`
        : "";
      sections.push(`<div class="detail-section">
        <h3>Hierarchy &amp; Detail Caps</h3>
        <ul class="detail-list">${hRows.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
        ${affDefs}
      </div>`);
    }

    if (capInfo.oversizedFiles.length > 0 || capInfo.webEdgesCappedFiles.length > 0 || capInfo.webPropagationCappedFiles.length > 0 || (capInfo.jsTokensCappedFiles && capInfo.jsTokensCappedFiles.length > 0)) {
      const extra = [
        ...capInfo.oversizedFiles.map((f) => `${f} skipped (file size limit)`),
        ...(capInfo.jsTokensCappedFiles || []).map((f) => `${f} JS token parse limit reached`),
        ...capInfo.webEdgesCappedFiles.map((e) => `${e.file} internal style wires capped at ${e.limit}`),
        ...capInfo.webPropagationCappedFiles.map((e) => `${e.file} CSS @import propagation capped at ${e.limit} sheets`),
      ];
      sections.push(`<div class="detail-section">
        <h3>Other Bounded Limits</h3>
        <ul class="detail-list">${extra.map((x) => `<li>${escapeHtml(x)}</li>`).join("")}</ul>
      </div>`);
    }

    return sections.length > 0
      ? sections.join("")
      : `<p class="muted">No discovery, hierarchy, or parse caps are active on this workspace.</p>`;
  }

  function getActiveLimitsPreviewSlot() {
    return state.activeTab === "hierarchy"
      ? document.getElementById("hier-omitted-preview-slot")
      : document.getElementById("omitted-file-preview-slot");
  }

  function renderLimitsStatusMessage(slot, kind, title, message) {
    if (!slot) return;
    const isErr = kind === "error";
    slot.innerHTML = `
      <div class="detail-section">
        <div class="${isErr ? "diag-callout severity-error" : "plain-callout"}">
          <strong>${escapeHtml(title)}</strong><br/>
          ${escapeHtml(message)}
        </div>
      </div>
    `;
  }

  function wireCoverageLimitsHandlers(container) {
    if (!container) return;
    container.querySelectorAll("[data-open-omitted]").forEach((btn) => {
      btn.addEventListener("click", () => {
        post({ type: "openSource", filePath: btn.dataset.openOmitted, line: 1, column: 1 });
      });
    });
    container.querySelectorAll("[data-inspect-omitted]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const filePath = btn.dataset.inspectOmitted;
        state.limitsReqSeq += 1;
        state.pendingInspectOmitted = { filePath, seq: state.limitsReqSeq, scanGen: state.scanGeneration };
        container.querySelectorAll("[data-inspect-omitted]").forEach((b) => {
          const match = b.dataset.inspectOmitted === filePath;
          b.disabled = match;
          b.textContent = match ? "Loading…" : "Inspect";
        });
        renderLimitsStatusMessage(
          getActiveLimitsPreviewSlot(),
          "pending",
          `Inspecting ${filePath}`,
          "Reading file summary and bounded symbol preview…"
        );
        post({ type: "inspectOmittedFile", filePath, requestId: state.limitsReqSeq });
      });
    });
    container.querySelectorAll("[data-expand-web-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const fileId = btn.dataset.expandWebFile;
        state.limitsReqSeq += 1;
        state.pendingExpandFiles.set(fileId, {
          seq: state.limitsReqSeq,
          scanGen: state.scanGeneration,
          source: state.activeTab === "hierarchy" ? "hierarchyLimits" : "limits",
        });
        btn.disabled = true;
        btn.textContent = "Loading…";
        renderLimitsStatusMessage(
          getActiveLimitsPreviewSlot(),
          "pending",
          `Loading ${fileId}`,
          "Expanding parse limit up to 12,000 items…"
        );
        post({ type: "requestExpandedFileDetail", fileId, requestId: state.limitsReqSeq });
      });
    });
    container.querySelectorAll("[data-open-file-line]").forEach((btn) => {
      btn.addEventListener("click", () => {
        post({
          type: "openSource",
          filePath: btn.dataset.openFileLine,
          line: Number(btn.dataset.openLine) || 1,
          column: 1,
        });
      });
    });
    container.querySelectorAll("[data-focus-affected-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const fid = btn.dataset.focusAffectedFile;
        const f = state.sharedIndex ? state.sharedIndex.fileById.get(fid) : null;
        if (f) {
          if (state.activeTab === "hierarchy") {
            state.hierarchyDetailMode = null;
            focusHierarchyRoot("file", f.id, f.id, `lib-file:${f.id}`);
          } else {
            state.selectedId = f.id;
            inspectFileNode(f, fileRoleInfo(f, state.graph?.workspaceEdges || []));
            openInspector();
            updateSelectionClasses();
          }
        } else {
          renderLimitsStatusMessage(
            getActiveLimitsPreviewSlot(),
            "error",
            "File Unavailable",
            `Could not find ${fid} in the current scan.`
          );
        }
      });
    });
  }

  function inspectCoverageAndLimits() {
    markInspectorItem("limits");
    if (!state.graph) return;
    state.activeTrace = null;
    clearTraceHighlight();
    state.lastSelectionContext = { type: "coverageLimits" };
    els.inspectorTitle.textContent = "Coverage & Limits";
    setOpenSourceButton(null, 1);
    const capInfo = collectGraphCapSummary(state.graph);
    els.inspectorBody.innerHTML = `
      <div class="plain-callout">
        <strong>Scan Limits</strong><br/>
        Some files or file details were omitted to keep scans fast. Inspect or open individual files below.
      </div>
      ${buildCoverageLimitsHtml(capInfo)}
      <div id="omitted-file-preview-slot"></div>
    `;
    wireCoverageLimitsHandlers(els.inspectorBody);
    openInspector();
  }

  function renderExpandedFilePreview(file, container) {
    if (!file || !container) return;
    const isHtml = file.language === "html";
    const m = file.metrics || {};
    const wm = file.webMeta || {};
    const countLabel = isHtml
      ? `${m.elements || 0}${wm.totalSeen ? ` / ${wm.totalSeen}` : ""} HTML element(s)`
      : `${m.rules || 0}${wm.totalSeen ? ` / ${wm.totalSeen}` : ""} CSS rule(s)`;
    const capNote = (wm.elementsCapped || wm.rulesCapped)
      ? ` (still capped at ${wm.parseCapLimit || 12000})`
      : " (expanded up to 12,000)";
    const callables = Array.isArray(file.callables) ? file.callables : [];
    const itemsHtml = callables.slice(0, 30).map((c) => `
      <li class="method-row">
        <span class="method-row-label" title="${escapeHtml(c.qualname || c.name)}">${escapeHtml(c.qualname || c.name)} · L${c.line || 1}</span>
        <span class="method-row-actions">
          <button type="button" class="btn-mini accent" data-open-expanded-line="${c.line || 1}" data-open-expanded-col="${c.selectionColumn || c.column || 1}">L${c.line || 1}</button>
        </span>
      </li>
    `).join("");
    const moreNote = callables.length > 30
      ? `<p class="muted" style="margin-top:4px">Previewing first 30 of ${callables.length} parsed items.</p>`
      : "";

    container.innerHTML = `
      <div class="detail-section">
        <h3>Expanded Detail: ${escapeHtml(file.path)}</h3>
        <div class="plain-callout">
          <strong>${escapeHtml(file.path)}</strong><br/>
          ${escapeHtml(countLabel)}${escapeHtml(capNote)}
        </div>
        <div class="inspector-action-row">
          <button id="btn-expanded-inspect-file" type="button" class="btn btn-mini">Open File Inspector</button>
          <button id="btn-expanded-open-top" type="button" class="btn btn-mini accent">Open in Editor</button>
        </div>
        ${itemsHtml ? `<ul class="detail-list">${itemsHtml}</ul>` : ""}
        ${moreNote}
      </div>
    `;
    document.getElementById("btn-expanded-inspect-file")?.addEventListener("click", () => {
      if (state.activeTab === "hierarchy") {
        state.hierarchyDetailMode = null;
        focusHierarchyRoot("file", file.id, file.id, `lib-file:${file.id}`);
      } else {
        state.selectedId = file.id;
        inspectFileNode(file, fileRoleInfo(file, state.graph?.workspaceEdges || []));
        openInspector();
        updateSelectionClasses();
      }
    });
    document.getElementById("btn-expanded-open-top")?.addEventListener("click", () => {
      post({ type: "openSource", filePath: file.path, line: 1, column: 1 });
    });
    container.querySelectorAll("[data-open-expanded-line]").forEach((btn) => {
      btn.addEventListener("click", () => {
        post({
          type: "openSource",
          filePath: file.path,
          line: Number(btn.dataset.openExpandedLine) || 1,
          column: Number(btn.dataset.openExpandedCol) || 1,
        });
      });
    });
  }

  function renderOmittedFileDetail(detail, container) {
    if (!detail || !container) return;
    const f = detail.file || detail;
    const fp = detail.filePath || f.fileId || f.path || "";
    const callables = Array.isArray(f.callables) ? f.callables : [];
    const inputs = Array.isArray(f.internal?.inputs) ? f.internal.inputs : [];
    const itemsHtml = callables.slice(0, 30).map((c) => `
      <li class="method-row">
        <span class="method-row-label" title="${escapeHtml(c.qualname || c.name)}">${escapeHtml(c.qualname || c.name)} · L${c.line || 1}</span>
        <span class="method-row-actions">
          <button type="button" class="btn-mini accent" data-open-omitted-line="${c.line || 1}" data-open-omitted-col="${c.selectionColumn || c.column || 1}">L${c.line || 1}</button>
        </span>
      </li>
    `).join("");
    const impHtml = inputs.slice(0, 12).map((inp) => `<li>${escapeHtml(inp.label || inp.name)} (L${inp.line || 1})</li>`).join("");
    const callablesNote = callables.length > 30
      ? `<p class="muted" style="margin-top:4px">Previewing first 30 of ${callables.length} symbols/blocks.</p>`
      : "";

    container.innerHTML = `
      <div class="detail-section">
        <h3>On-Demand Inspection: ${escapeHtml(fp)}</h3>
        <div class="plain-callout">
          <strong>${escapeHtml(fp)}</strong><br/>
          ${detail.providerOnly ? "C++ file omitted by file cap — open in editor to inspect with active C++ provider." : escapeHtml(f.docstring || `${f.lineCount || 0} lines · ${inputs.length} input(s) · ${callables.length} symbol(s)/block(s)`)}
        </div>
        <button id="btn-omitted-open-top" type="button" class="btn btn-accent btn-block" style="margin-bottom:8px">Open ${escapeHtml(fp)} in Editor</button>
        ${itemsHtml ? `<ul class="detail-list">${itemsHtml}</ul>${callablesNote}` : ""}
        ${impHtml ? `<h3 style="margin-top:10px">Imports / Links (${inputs.length})</h3><ul class="detail-list">${impHtml}</ul>` : ""}
      </div>
    `;
    document.getElementById("btn-omitted-open-top")?.addEventListener("click", () => {
      post({ type: "openSource", filePath: fp, line: 1, column: 1 });
    });
    container.querySelectorAll("[data-open-omitted-line]").forEach((btn) => {
      btn.addEventListener("click", () => {
        post({
          type: "openSource",
          filePath: fp,
          line: Number(btn.dataset.openOmittedLine) || 1,
          column: Number(btn.dataset.openOmittedCol) || 1,
        });
      });
    });
  }

  function renderProviderNotices() {
    if (!els.providerNotice) return;
    const notices = Array.isArray(state.graph?.providerNotices) ? state.graph.providerNotices : [];
    const capInfo = collectGraphCapSummary(state.graph);
    if (notices.length === 0 && !capInfo.hasAnyCap) {
      els.providerNotice.classList.add("hidden");
      els.providerNotice.classList.remove("level-warning");
      els.providerNotice.innerHTML = "";
      return;
    }
    const primary = notices.find((n) => n.level === "warning") || notices[0] || {
      level: "info",
      message: capInfo.filesTruncated
        ? `Partial workspace scan: showing ${capInfo.scannedCount} of ${capInfo.totalDiscovered} files (limit ${capInfo.maxFiles}).`
        : "Analysis caps active on this workspace.",
      canRetry: false,
    };
    const others = notices.filter((n) => n !== primary);
    const othersHtml = others.length > 0
      ? `<details class="provider-notice-more" title="${escapeHtml(others.map((n) => n.message).join("\n"))}"><summary>+${others.length} more</summary><ul>${others.map((n) => `<li>${escapeHtml(n.message)}</li>`).join("")}</ul></details>`
      : "";
    const retryBtn = primary.canRetry
      ? `<button id="btn-provider-retry" type="button" class="btn-mini accent">Retry / Rescan</button>`
      : "";
    const limitsBtn = capInfo.hasAnyCap
      ? `<button id="btn-inspect-limits" type="button" class="btn-mini">Inspect Limits…</button>`
      : "";
    els.providerNotice.innerHTML = `<span>${escapeHtml(primary.message)}</span>${othersHtml}<span class="provider-notice-actions">${limitsBtn}${retryBtn}</span>`;
    els.providerNotice.classList.toggle("level-warning", primary.level === "warning");
    els.providerNotice.classList.remove("hidden");
    document.getElementById("btn-provider-retry")?.addEventListener("click", requestRescan);
    document.getElementById("btn-inspect-limits")?.addEventListener("click", () => {
      inspectCoverageAndLimits();
    });
  }

  function updateLocationBanner(file = null) {
    if (file) {
      els.locationBanner.classList.add("in-file");
      els.locationHeading.textContent = file.docstring || formatFileMetrics(file);
    } else {
      els.locationBanner.classList.remove("in-file");
      const langs = Array.isArray(state.graph?.languages) ? state.graph.languages : [];
      const disabled = Array.isArray(state.graph?.disabledLanguages) ? state.graph.disabledLanguages : [];
      if (langs.length === 0 && disabled.length > 0) {
        els.locationHeading.textContent = "Language providers unavailable · Click Retry / Rescan";
      } else if (langs.length === 2 && langs.includes("python") && langs.includes("cpp")) {
        els.locationHeading.textContent = "Python + C++ · Static & Provider Analysis";
      } else if (langs.length === 2 && langs.includes("html") && langs.includes("css")) {
        els.locationHeading.textContent = "HTML + CSS · Static Web Analysis";
      } else if (langs.length > 1) {
        const names = langs.map((l) => (l === "python" ? "Python" : l === "cpp" ? "C++" : l === "javascript" ? "JavaScript" : l === "typescript" ? "TypeScript" : l === "java" ? "Java" : l.toUpperCase()));
        els.locationHeading.textContent = `${names.join(" + ")} · Unified Static & Provider Analysis`;
      } else if (langs.includes("cpp")) {
        els.locationHeading.textContent = "C++ · Provider & Include Analysis";
      } else if (langs.includes("java")) {
        els.locationHeading.textContent = "Java · Static & Provider Analysis";
      } else if (langs.includes("typescript")) {
        els.locationHeading.textContent = "TypeScript · Static & Provider Analysis";
      } else if (langs.includes("javascript")) {
        els.locationHeading.textContent = "JavaScript · Static & Provider Analysis";
      } else if (langs.includes("html")) {
        els.locationHeading.textContent = "HTML · Static Markup & Style Analysis";
      } else if (langs.includes("css")) {
        els.locationHeading.textContent = "CSS · Static Stylesheet & Selector Analysis";
      } else {
        els.locationHeading.textContent = "Python · Static analysis";
      }
    }
  }

  function fileRoleInfo(file, allEdges) {
    const incomingCount = (file.incomingFiles || []).length;
    const outgoingCount = state.sharedIndex
      ? (state.sharedIndex.outEdgesByFile.get(file.id) || []).length
      : allEdges.filter((e) => e.source === file.id).length;
    const entryKind = file.entryInfo && file.entryInfo.kind;
    if (file.language === "html") {
      const isDoc = entryKind === "html_document";
      return {
        tag: isDoc ? "PAGE" : "",
        css: isDoc ? "role-entry" : "",
        groupCss: isDoc ? "role-entry-group" : "",
        accent: isDoc ? "#9fba72" : null,
        pillBg: isDoc ? "rgba(159, 186, 114, 0.16)" : null,
        color: "#9fba72",
        desc: isDoc ? "HTML document in this workspace" : "HTML fragment in this workspace",
      };
    }
    if (file.language === "css") {
      if (incomingCount >= 2 && outgoingCount === 0) {
        return {
          tag: "SHARED",
          css: "role-core",
          groupCss: "role-core-group",
          accent: "#b08fc4",
          pillBg: "rgba(176, 143, 196, 0.16)",
          color: "#cdb0d8",
          desc: "Shared CSS stylesheet used across multiple pages",
        };
      }
      return {
        tag: "",
        css: "",
        groupCss: "",
        accent: null,
        pillBg: null,
        color: "#b8b8b2",
        desc: "CSS stylesheet in this workspace",
      };
    }
    if (
      entryKind === "main_guard" ||
      entryKind === "main_module" ||
      entryKind === "cpp_main" ||
      entryKind === "java_main" ||
      entryKind === "top_level_effects" ||
      (!entryKind && file.internal?.components?.some((node) => node.kind === "entrypoint"))
    ) {
      const desc =
        entryKind === "cpp_main"
          ? `Entry point: main() at L${file.entryInfo.mainGuardLine || 1}`
          : entryKind === "java_main"
          ? `Entry point: Java main() at L${file.entryInfo.mainGuardLine || 1}`
          : entryKind === "main_guard"
          ? `Possible start: if __name__ == "__main__" at L${file.entryInfo.mainGuardLine || 1}`
          : entryKind === "main_module"
          ? "Possible start: __main__.py package entry"
          : file.language === "typescript"
          ? "Contains top-level TypeScript statements"
          : file.language === "javascript"
          ? "Contains top-level JavaScript statements"
          : "Contains top-level Python statements";
      return {
        tag: entryKind === "main_guard" || entryKind === "main_module" || entryKind === "cpp_main" || entryKind === "java_main" ? "START?" : "ENTRY",
        css: "role-entry",
        groupCss: "role-entry-group",
        accent: "#9fba72",
        pillBg: "rgba(159, 186, 114, 0.16)",
        color: "#9fba72",
        desc,
      };
    }
    if (incomingCount >= 2 && outgoingCount === 0) {
      return {
        tag: "SHARED",
        css: "role-core",
        groupCss: "role-core-group",
        accent: "#b8b8b2",
        pillBg: "rgba(184, 184, 178, 0.14)",
        color: "#d0d0ca",
        desc: "Shared module used across multiple files",
      };
    }
    if (file.language === "typescript" && file.jsMeta?.isTypeDeclarationFile) {
      return {
        tag: "TYPES",
        css: "role-core",
        groupCss: "role-core-group",
        accent: "#a3c3d0",
        pillBg: "rgba(163, 195, 208, 0.14)",
        color: "#a3c3d0",
        desc: "TypeScript declaration (.d.ts) module",
      };
    }
    return {
      tag: "",
      css: "",
      groupCss: "",
      accent: null,
      pillBg: null,
      color: "#b8b8b2",
      desc: file.language === "cpp" ? "C++ source/header file in this workspace" : file.language === "java" ? "Java source file in this workspace" : file.language === "typescript" ? "TypeScript module in this workspace" : file.language === "javascript" ? "JavaScript module in this workspace" : "Library / Python module in this workspace",
    };
  }

  function formatDisambiguatedPath(file) {
    const p = file.path || file.name || "";
    const slashIdx = p.lastIndexOf("/");
    if (slashIdx === -1) {
      return "./";
    }
    return truncateStart(p.slice(0, slashIdx + 1), 27);
  }

  function formatFileMetrics(file) {
    const m = file.metrics || {};
    if (file.language === "html") {
      const parts = [`${m.elements || 0} el${(m.elements || 0) === 1 ? "" : "s"}`];
      if ((m.stylesheets || 0) > 0) parts.push(`${m.stylesheets} css`);
      if ((m.styleBlocks || 0) > 0) parts.push(`${m.styleBlocks} style`);
      parts.push(`${file.lineCount || 0} lines`);
      return parts.join(" · ");
    }
    if (file.language === "css") {
      const parts = [`${m.rules || 0} rule${(m.rules || 0) === 1 ? "" : "s"}`];
      if ((m.imports || 0) > 0) parts.push(`${m.imports} @import`);
      parts.push(`${file.lineCount || 0} lines`);
      return parts.join(" · ");
    }
    const parts = [];
    if ((m.classes || 0) > 0) parts.push(`${m.classes} class${m.classes === 1 ? "" : "es"}`);
    if ((m.functions || 0) > 0) parts.push(`${m.functions} function${m.functions === 1 ? "" : "s"}`);
    parts.push(`${file.lineCount || 0} lines`);
    return parts.join(" · ");
  }

  function appendTerminals(g, w, h, mode) {
    // Pins sit half under the card. The middle of each side stays free for wire ends and arrowheads.
    const spots = [0.18, 0.34, 0.66, 0.82];
    const pin = (x, y, width, height) =>
      g.appendChild(svgEl("rect", { x, y, width, height, rx: 1, class: "chip-pin" }));
    if (mode === "sides") {
      for (const s of spots) {
        pin(-6, h * s - 3, 12, 6);
        pin(w - 6, h * s - 3, 12, 6);
      }
    } else {
      for (const s of spots) {
        if (mode === "top" || mode === "both") pin(w * s - 4, -6, 8, 12);
        if (mode === "bottom" || mode === "both") pin(w * s - 4, h - 6, 8, 12);
      }
    }
  }

  function createCardBaseSvg({
    x,
    y,
    w,
    h,
    groupClass = "",
    groupAttrs = {},
    bodyClass = "",
    accent = null,
    pinMode = null,
    tooltip = "",
    sourceDotColor = null,
    title = "",
    titleX = null,
    titleY = 23,
    titleMax = 18,
    badge = null,
    subtitle = "",
    subtitleY = 42,
    subtitleMax = 25,
    meta = "",
    metaY = 63,
    metaMax = 27,
  }) {
    const g = svgEl("g", {
      class: `chip-group${groupClass ? " " + groupClass : ""}`,
      transform: `translate(${x}, ${y})`,
      ...groupAttrs,
    });
    if (tooltip) g.appendChild(svgEl("title", {}, tooltip));
    // Selection has its own outline so the error or warning border stays visible.
    g.appendChild(svgEl("rect", { x: -9, y: -9, width: w + 18, height: h + 18, rx: 9, class: "chip-select-ring" }));
    if (pinMode) appendTerminals(g, w, h, pinMode);

    g.appendChild(
      svgEl("rect", {
        x: 0,
        y: 0,
        width: w,
        height: h,
        class: `chip-body${bodyClass ? " " + bodyClass : ""}`,
      })
    );

    if (accent) {
      g.appendChild(
        svgEl("rect", {
          x: 1.5,
          y: 7,
          width: 3.5,
          height: h - 14,
          rx: 1.5,
          fill: accent,
          class: "chip-accent-bar",
        })
      );
    }

    if (sourceDotColor) {
      g.appendChild(
        svgEl("circle", {
          cx: 14,
          cy: titleY - 4.5,
          r: 3.8,
          fill: sourceDotColor,
          class: "chip-source-dot",
        })
      );
    }

    const tx = titleX !== null ? titleX : sourceDotColor ? 23 : 13;
    if (title) {
      g.appendChild(svgEl("text", { x: tx, y: titleY, class: "chip-title" }, truncate(title, titleMax)));
    }

    if (badge && badge.text) {
      const pillW = badge.pillW || badge.text.length * 6 + 12;
      const pillX = w - 10 - pillW;
      if (badge.pillBg) {
        g.appendChild(
          svgEl("rect", {
            x: pillX,
            y: titleY - 12,
            width: pillW,
            height: 16,
            fill: badge.pillBg,
            class: "chip-role-pill",
          })
        );
      }
      g.appendChild(
        svgEl(
          "text",
          {
            x: badge.pillBg ? pillX + pillW / 2 : w - 10,
            y: titleY - 1,
            "text-anchor": badge.pillBg ? "middle" : "end",
            fill: badge.color || accent || "#b8b8b2",
            class: "chip-role-badge",
          },
          badge.text
        )
      );
    }

    if (subtitle) {
      g.appendChild(svgEl("text", { x: 13, y: subtitleY, class: "chip-subtitle" }, truncate(subtitle, subtitleMax)));
    }
    if (meta) {
      g.appendChild(svgEl("text", { x: 13, y: metaY, class: "chip-meta" }, truncate(meta, metaMax)));
    }
    return g;
  }

  function appendWireElements(wiresLayer, edge, edgeId, geom, onClick) {
    const isSimple = state.wireMode !== "detailed" && !edge.candidate; // Candidates keep the dynamic color.
    const relationType = relations.relationType(edge);
    const sourceColor = isSimple && relationType !== "error" ? getSourceColor(edge.source) : null;
    const isIntegrationEdge = Boolean(
      edge.isIntegration ||
      edge.kind === "http_endpoint" ||
      edge.kind === "sse_stream" ||
      edge.kind === "subprocess" ||
      edge.kind === "native_lib"
    );
    const g = svgEl("g", {
      class: `wire-group${isIntegrationEdge ? " is-integration" : ""}${edge.candidate ? " is-candidate" : ""}${state.selectedId === edgeId ? " selected" : ""}`,
      tabindex: "0",
      role: "button",
      "aria-label": `${relations.relationLabel(edge)} from ${edge.source} to ${edge.target}. Inspect connection.`,
      "data-edge-id": edgeId,
      "data-source": edge.source,
      "data-target": edge.target,
      "data-wire-kind": edge.kind,
      ...(isIntegrationEdge ? { "data-integration-kind": edge.kind } : {}),
      ...(sourceColor ? { "data-source-color": sourceColor } : {}),
    });

    g.appendChild(svgEl("path", { d: geom.d, class: "wire-hit" }));
    g.appendChild(
      svgEl("path", {
        d: geom.d,
        class: `wire-path kind-${edge.kind} status-${edge.status} relation-${relationType}`,
        ...(sourceColor ? { stroke: sourceColor } : {}),
        "marker-end": markerForEdge(edge, sourceColor),
      })
    );

    if (edge.status === "resolved") {
      g.appendChild(
        svgEl("path", {
          d: geom.d,
          class: `wire-pulse kind-${edge.kind} flow-idle`, // syncFlowPulses starts it.
          ...(sourceColor ? { stroke: sourceColor } : {}),
        })
      );
    }

    const labelText = truncate(edge.label, 18);
    // 12px text in the widest font of the monospace stack, plus padding.
    const pillW = Math.max(58, labelText.length * 7.2 + 16);
    g.appendChild(
      svgEl("rect", {
        x: geom.labelX - pillW / 2,
        y: geom.labelY - 11,
        width: pillW,
        height: 22,
        class: "wire-label-bg",
      })
    );
    g.appendChild(
      svgEl(
        "text",
        {
          x: geom.labelX,
          y: geom.labelY + 4.2,
          "text-anchor": "middle",
          class: "wire-label-text",
        },
        labelText
      )
    );

    bindItemSelect(g, (ev) => {
      ev.stopPropagation();
      cancelEnsureNodeVisible();
      state.selectedId = edgeId;
      onClick();
      openInspector();
      updateSelectionClasses();
      scheduleEnsureNodeVisible(edge.source, edge.target);
    });

    wiresLayer.appendChild(g);
  }

  /** Click, Enter and Space select a block, wire or marker in the same way. */
  function bindItemSelect(g, select) {
    g.addEventListener("click", (ev) => {
      // Keyboard focus shows a ring. A mouse click drops it, so no ring stays behind once the selection clears.
      if (ev.detail > 0) g.blur();
      select(ev);
    });
    g.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      select(ev);
    });
  }

  const UNRESOLVED_NOTE =
    "Unresolved refs are names and imports with no target found. Unknown (?) counts call sites without a confirmed target, including dynamic calls, so the two numbers can differ.";

  function createWorkspaceChipElement(file, pos, allEdges) {
    const role = file.opaqueResource
      ? { tag: "RESOURCE", css: "", groupCss: "", color: WIRE.resource, accent: WIRE.resource }
      : fileRoleInfo(file, allEdges);
    const metrics = file.metrics || {};
    const fileDiags = Array.isArray(file.diagnostics) ? file.diagnostics : [];
    const errCount = fileDiags.filter((d) => d.severity !== "warning").length;
    const warnCount = fileDiags.length - errCount;
    const dbgCount = fileDiags.filter((d) => d.originKind === "debugger").length;
    const warnings = [];
    if (errCount > 0 && warnCount > 0) warnings.push(`${errCount} err · ${warnCount} warn`);
    else if (errCount > 0) warnings.push(`${errCount} ${dbgCount > 0 ? "debug " : ""}error${errCount === 1 ? "" : "s"}`);
    else if (warnCount > 0) warnings.push(`${warnCount} warning${warnCount === 1 ? "" : "s"}`);
    if (file.parseError) warnings.push("syntax err");
    if ((metrics.dynamicRefs || 0) > 0) warnings.push(`${metrics.dynamicRefs} dynamic`);
    const unresTotal = (metrics.unresolvedRefs || 0) + (metrics.unresolvedImports || 0);
    if (unresTotal > 0) warnings.push(`${unresTotal} unresolved refs`);
    const hasWarnings = warnings.length > 0;
    const diagBodyClass =
      errCount > 0 ? " has-diagnostic has-error-diag" : warnCount > 0 ? " has-diagnostic has-warning-diag" : "";

    const isSimple = state.wireMode !== "detailed";
    const sourceColor = getSourceColor(file.id);
    // Reserve red/amber for reported problems, overriding source colors!
    const problemOverrideColor = errCount > 0 ? PROBLEM_ERROR_COLOR : warnCount > 0 ? PROBLEM_WARNING_COLOR : null;
    const indicatorColor = problemOverrideColor || (isSimple ? sourceColor : role.accent);
    const row1Y = hasWarnings ? 23 : 26;
    const isMixed = isMixedWorkspace();
    const links = state.cardLinks.get(file.id) || { in: [], out: [], shownIn: [], shownOut: [] };
    const connections = relations.fileConnections(links.in, links.out);
    const totalIn = links.in.length;
    const totalOut = links.out.length;
    const shownIn = links.shownIn.length;
    const shownOut = links.shownOut.length;
    // When filters hide links, show visible/total so the numbers match the wires.
    const linksFiltered = shownIn !== totalIn || shownOut !== totalOut;
    const connectionSummary = !totalIn && !totalOut
      ? "No mapped connections"
      : linksFiltered
      ? `Shown ← ${shownIn}/${totalIn} in · → ${shownOut}/${totalOut} out`
      : `← ${totalIn} in  ·  → ${totalOut} out`;
    const connectionDetail = [
      connections.dataIn || connections.dataOut ? `Data ↓${connections.dataIn} ↑${connections.dataOut}` : "",
      connections.requestsIn || connections.requestsOut ? `Calls ←${connections.requestsIn} →${connections.requestsOut}` : "",
      connections.referencesIn || connections.referencesOut ? `Refs ←${connections.referencesIn} →${connections.referencesOut}` : "",
    ].filter(Boolean).join(" · ");
    const langInfo = file.opaqueResource ? null : fileLanguageBadgeInfo(file);

    const g = createCardBaseSvg({
      x: pos.x,
      y: pos.y,
      w: pos.w,
      h: pos.h,
      groupClass: `${role.groupCss ? role.groupCss + " " : ""}${state.selectedId === file.id ? "selected" : ""}`.trim(),
      groupAttrs: {
        tabindex: "0",
        role: "button",
        "aria-label": `${file.path}. ${totalIn} incoming and ${totalOut} outgoing links. ${warnings.length ? `${warnings.join(", ")}. ` : ""}Inspect block.`,
        "data-node-id": file.id,
        "data-language": file.language || "python",
        ...(isSimple ? { "data-source-color": problemOverrideColor || sourceColor } : {}),
      },
      bodyClass: `${role.css}${diagBodyClass}`,
      accent: indicatorColor,
      pinMode: "sides",
      tooltip: [
        `${file.path}${file.docstring ? " — " + file.docstring : ""}`, langInfo?.fullName,
        linksFiltered ? `Filters show ${shownIn} of ${totalIn} incoming and ${shownOut} of ${totalOut} outgoing links. All project links:` : "",
        connectionDetail, warnings.join(" · "),
        unresTotal > 0 || (metrics.dynamicRefs || 0) > 0 ? UNRESOLVED_NOTE : "",
      ].filter(Boolean).join("\n"),
      sourceDotColor: isSimple ? (problemOverrideColor || sourceColor) : null,
      title: truncateMiddle(file.name, role.tag ? 15 : 21),
      titleX: isSimple ? 24 : langInfo ? 27 : 14,
      titleY: row1Y,
      titleMax: role.tag ? 15 : 21,
      badge: role.tag ? { text: role.tag, pillBg: role.pillBg, color: role.color } : null,
      subtitle: formatDisambiguatedPath(file),
      subtitleY: hasWarnings ? 42 : 47,
      subtitleMax: isMixed ? 21 : 28,
      meta: connectionSummary,
      metaY: hasWarnings ? 61 : 69,
      metaMax: 42,
    });

    if (langInfo) {
      // Detailed puts the language dot beside the name. Simple needs that spot for the source color.
      const dot = svgEl("circle", {
        cx: isSimple ? pos.w - 15 : 17,
        cy: isSimple ? (hasWarnings ? 57 : 65) : row1Y - 5,
        r: isSimple ? 3.8 : 5,
        class: `chip-lang-dot lang-${langInfo.lang}`,
        role: "img",
        "aria-label": `Language: ${langInfo.fullName}`,
      });
      dot.appendChild(svgEl("title", {}, langInfo.fullName));
      g.appendChild(dot);
    }
    if (isMixed && langInfo) {
      const subY = hasWarnings ? 42 : 47;
      appendChipLanguageBadge(g, langInfo.lang, pos.w - 10 - langInfo.width, subY - 12, langInfo.text, langInfo.width);
    }

    if (hasWarnings) {
      const hasErr = Boolean(file.parseError || errCount > 0);
      const icon = hasErr ? "✕" : warnCount > 0 ? "▲" : "?";
      let warningText = warnings.join(" · ");
      // Shorten the words, never the counts.
      if (warningText.length > 30) warningText = warningText.replace(" dynamic", " dyn").replace(" unresolved refs", " unres");
      g.appendChild(
        svgEl(
          "text",
          {
            x: 14,
            y: 81,
            fill: hasErr ? PROBLEM_ERROR_COLOR : warnCount > 0 ? PROBLEM_WARNING_COLOR : metrics.dynamicRefs ? WIRE.dynamic : "#c8c8c2",
            class: "chip-warning",
          },
          `${icon} ${truncate(warningText, 33)}`
        )
      );
    }

    bindItemSelect(g, (ev) => {
      ev.stopPropagation();
      state.selectedId = file.id;
      inspectFileNode(file, role);
      openInspector();
      updateSelectionClasses();
      scheduleEnsureNodeVisible(file.id);
    });
    g.addEventListener("dblclick", (ev) => {
      ev.stopPropagation();
      cancelEnsureNodeVisible();
      if (file.opaqueResource) { inspectFileNode(file, role); openInspector(); return; }
      animatedZoomToFile(file.id);
    });

    return g;
  }

  function getWorldViewportRect(pad = 240) {
    const rect = els.viewport.getBoundingClientRect();
    const w = rect && rect.width > 0 ? rect.width : 1200;
    const h = rect && rect.height > 0 ? rect.height : 800;
    const s = Math.max(0.05, state.transform.scale || 1);
    return {
      minX: (-state.transform.x - pad) / s,
      minY: (-state.transform.y - pad) / s,
      maxX: (-state.transform.x + w + pad) / s,
      maxY: (-state.transform.y + h + pad) / s,
    };
  }

  function syncVirtualizedMapDom() {
    const vmData = state.virtualMap;
    if (!vmData || state.navigation.view !== "workspace") return;
    const { files, allEdges, positions, wiresLayer, nodesLayer, danglingLayer, allDiagnostics, maxVisibleWires, spatialIndex } = vmData;
    const { maxVisibleChips } = getRuntimeOpts();
    // The redraw replaces every element, so note which one has keyboard focus.
    const focused = els.svg.contains?.(document.activeElement) ? document.activeElement.dataset : null;

    const vrect = getWorldViewportRect(240);
    const visibleFileIds = new Set();
    const pinnedIds = new Set();
    if (state.selectedId) pinnedIds.add(state.selectedId);
    if (state.pendingFocusFileId) pinnedIds.add(state.pendingFocusFileId);
    for (const d of allDiagnostics) {
      if (d && d.file) pinnedIds.add(d.file);
    }

    const pinnedEntries = [];
    const intersectingEntries = [];
    for (const file of files) {
      const pos = positions.get(file.id);
      if (!pos) continue;
      const intersects =
        pos.x + pos.w >= vrect.minX &&
        pos.x <= vrect.maxX &&
        pos.y + pos.h >= vrect.minY &&
        pos.y <= vrect.maxY;
      if (pinnedIds.has(file.id)) {
        pinnedEntries.push({ file, pos });
      } else if (intersects) {
        intersectingEntries.push({ file, pos });
      }
    }

    nodesLayer.innerHTML = "";
    let renderedNodes = 0;
    for (const { file, pos } of pinnedEntries) {
      visibleFileIds.add(file.id);
      nodesLayer.appendChild(createWorkspaceChipElement(file, pos, allEdges));
      renderedNodes += 1;
    }

    const remainingBudget = Math.max(0, maxVisibleChips - renderedNodes);
    if (intersectingEntries.length <= remainingBudget) {
      for (const { file, pos } of intersectingEntries) {
        visibleFileIds.add(file.id);
        nodesLayer.appendChild(createWorkspaceChipElement(file, pos, allEdges));
        renderedNodes += 1;
      }
    } else if (remainingBudget > 0) {
      const stride = intersectingEntries.length / remainingBudget;
      for (let slot = 0; slot < remainingBudget; slot += 1) {
        const idx = Math.min(intersectingEntries.length - 1, Math.floor(slot * stride));
        const { file, pos } = intersectingEntries[idx];
        if (visibleFileIds.has(file.id)) continue;
        visibleFileIds.add(file.id);
        nodesLayer.appendChild(createWorkspaceChipElement(file, pos, allEdges));
        renderedNodes += 1;
      }
    }

    const totalIntersecting = pinnedEntries.length + intersectingEntries.length;
    const edgeSubset = [];
    let totalMatchingEdges = 0;
    // Draw from the same bundled, filtered links as the counts.
    const seenEdges = new Set();
    for (const fid of visibleFileIds) {
      const links = state.cardLinks.get(fid);
      for (const e of links ? [...links.shownOut, ...links.shownIn] : []) {
        if (seenEdges.has(e)) continue;
        seenEdges.add(e);
        totalMatchingEdges += 1;
        if (edgeSubset.length < maxVisibleWires) edgeSubset.push(e);
      }
    }

    wireMarkers.resetSources();
    wiresLayer.innerHTML = "";
    const wirePaths = [];
    for (const [edge, geom] of routeEdges(edgeSubset, positions, false, spatialIndex)) {
      wirePaths.push(geom.d);
      appendWireElements(wiresLayer, edge, edgeKey(edge), geom, () => inspectWorkspaceEdge(edge));
    }

    danglingLayer.innerHTML = "";
    const visibleDiags = allDiagnostics.filter((d) => visibleFileIds.has(d.file) && positions.has(d.file));
    const danglingSpecs = buildDanglingWireSpecs(
      visibleDiags,
      (d) => (positions.has(d.file) ? d.file : null),
      "ws"
    );
    const visibleUnknownCalls = [];
    for (const fid of visibleFileIds) {
      const fObj = state.sharedIndex ? state.sharedIndex.fileById.get(fid) : files.find((f) => f.id === fid);
      if (fObj && Array.isArray(fObj.unknownCalls)) {
        for (const uc of fObj.unknownCalls) visibleUnknownCalls.push(uc);
      }
    }
    const unknownInfo = buildUnknownCallWireSpecs(
      visibleUnknownCalls,
      (uc) => (positions.has(uc.file) ? uc.file : null),
      "ws"
    );
    renderCombinedDanglingWires(danglingLayer, danglingSpecs, unknownInfo, positions, state.contentBounds, false, wirePaths);
    applyTraceHighlight();
    if (focused) {
      Array.from(els.svg.querySelectorAll('[tabindex="0"]'))
        .find((el) => ["nodeId", "edgeId", "wireId"].every((key) => el.dataset[key] === focused[key]))
        ?.focus({ preventScroll: true });
    }

    vmData.renderedNodes = renderedNodes;
    vmData.renderedWires = edgeSubset.length;
    vmData.chipsCapped = totalIntersecting > renderedNodes;
    vmData.matchingWires = totalMatchingEdges;
    vmData.wiresCapped = totalMatchingEdges > edgeSubset.length;
    updateWorkspaceStatusSummary();
  }

  function updateWorkspaceStatusSummary() {
    const graph = state.graph;
    if (!graph) return;
    const allFiles = graph.files || [];
    const files = allFiles.filter(isFileVisibleByLanguage);
    const allDiagnostics = Array.isArray(graph.diagnostics) ? graph.diagnostics : [];
    const visibleEdges = state.currentVisibleEdges || [];
    const s = graph.summary || {};
    const totalDiscovered = graph.totalDiscoveredFiles || s.totalDiscoveredFiles || s.fileCount || allFiles.length;
    const isScalable = graph.analysisProfile === "scalable-summary";
    const langSuffix =
      isMixedWorkspace() && state.langFilter !== "all"
        ? ` (${state.langFilter === "cpp" ? "C++" : state.langFilter === "java" ? "Java" : state.langFilter === "javascript" ? "JavaScript" : state.langFilter === "typescript" ? "TypeScript" : state.langFilter === "html" ? "HTML" : state.langFilter === "css" ? "CSS" : "Python"} filter)`
        : "";
    const fileLabel = graph.truncated
      ? `${files.length}/${totalDiscovered} files${langSuffix} (limit ${graph.maxFiles || allFiles.length})`
      : state.langFilter !== "all" && isMixedWorkspace()
      ? `${files.length}/${allFiles.length} files${langSuffix}`
      : `${s.fileCount || allFiles.length} files`;
    const profileLabel = isScalable ? " · scalable summary" : "";
    const errLabel = (s.parseErrors || 0) > 0 ? ` · ${s.parseErrors} parse error${s.parseErrors === 1 ? "" : "s"}` : "";
    const totalErrCount = allDiagnostics.filter((d) => d.severity !== "warning").length;
    const totalWarnCount = allDiagnostics.length - totalErrCount;
    const totalDbgCount = allDiagnostics.filter((d) => d.originKind === "debugger").length;
    const diagParts = [];
    if (totalErrCount > 0) diagParts.push(`${totalErrCount} err`);
    if (totalWarnCount > 0) diagParts.push(`${totalWarnCount} warn`);
    if (totalDbgCount > 0) diagParts.push(`${totalDbgCount} debug`);
    const diagLabel = diagParts.length > 0 ? ` · ${diagParts.join(" · ")}` : " · no reported problems";
    const dfCapLabel = graph.dataFlow && graph.dataFlow.truncated ? (isScalable ? "" : " · trace capped") : "";
    const ukInfo = state.unknownRenderInfo || { total: 0, rendered: 0, capped: false };
    const ukCapped = ukInfo.capped || Boolean(graph.caps && graph.caps.unknownCallsTruncated);
    const vmData = state.virtualMap;
    const ukScope = vmData ? " on drawn cards" : "";
    const ukLabel =
      state.wireMode === "detailed" && ukInfo.total > 0
        ? ukCapped
          ? ` · ${ukInfo.rendered}/${ukInfo.total} unknown calls (?) capped${ukScope}`
          : ` · ${ukInfo.total} unknown call${ukInfo.total === 1 ? "" : "s"} (?)${ukScope}`
        : "";
    const filteredNote = visibleEdges.length < state.totalLinkCount ? ` (${state.totalLinkCount} before filters)` : "";
    const limitNote = vmData?.wiresCapped
      ? ` · drawing limit ${vmData.maxVisibleWires} reached, zoom in for ${vmData.matchingWires - vmData.renderedWires} more`
      : "";
    const wireSummary = vmData
      ? `${vmData.renderedNodes}/${files.length} chips · ${vmData.renderedWires}/${visibleEdges.length} wires drawn (viewport)${filteredNote}${limitNote}`
      : `${visibleEdges.length}/${state.totalLinkCount} wires`;
    els.statusSummary.title = [
      limitNote
        ? "The drawing limit keeps the map fast. The other links are still in the project data."
        : vmData
        ? "Only cards and wires near the viewport are drawn. Pan or zoom out for the rest."
        : "",
      ukLabel ? UNRESOLVED_NOTE : "",
    ].filter(Boolean).join("\n");
    const modeNote = state.wireMode === "detailed" ? "Detailed" : "Simple";
    els.statusSummary.textContent = `${fileLabel}${profileLabel}${errLabel}${diagLabel}${dfCapLabel}${ukLabel} · ${wireSummary} · ${modeNote}`;
    els.statusSummary.classList.toggle(
      "has-warning",
      Boolean((s.parseErrors || 0) > 0 || allDiagnostics.length > 0)
    );
  }

  /** Group the bundled links by card, as project totals and as shown under the active filters. */
  function indexCardLinks(allLinks, shownLinks) {
    state.totalLinkCount = allLinks.length;
    state.cardLinks = new Map();
    const linksOf = (id) => {
      if (!state.cardLinks.has(id)) state.cardLinks.set(id, { in: [], out: [], shownIn: [], shownOut: [] });
      return state.cardLinks.get(id);
    };
    for (const e of allLinks) {
      linksOf(e.source).out.push(e);
      linksOf(e.target).in.push(e);
    }
    for (const e of shownLinks) {
      linksOf(e.source).shownOut.push(e);
      linksOf(e.target).shownIn.push(e);
    }
  }

  function renderWorkspaceView(opts = {}) {
    const graph = state.graph;
    const allFiles = graph.files || [];
    const files = allFiles.filter(isFileVisibleByLanguage);
    const visibleFileSet = new Set(files.map((f) => f.id));
    const allLinks = relations.bundleWorkspaceEdges(graph.workspaceEdges || []);
    const visibleEdges = allLinks.filter(
      (e) => edgeVisible(e) && visibleFileSet.has(e.source) && visibleFileSet.has(e.target)
    );
    indexCardLinks(allLinks, visibleEdges);

    state.currentUnknownWires = [];
    state.unknownRenderInfo = { total: 0, rendered: 0, capped: false };
    syncWireModeUi();
    syncWebPageControls({ active: false });
    renderLanguageFilterBar();
    updateLocationBanner(null);
    els.svg.innerHTML = "";
    els.svg.appendChild(renderDefs());
    state.virtualMap = null;

    if (files.length === 0) {
      const langs = Array.isArray(graph.languages) ? graph.languages : [];
      const disabled = Array.isArray(graph.disabledLanguages) ? graph.disabledLanguages : [];
      const unsupportedNote = graph.unsupportedFilesCount > 0 ? ` (${graph.unsupportedFilesCount} unsupported file(s) ignored)` : "";
      const filterName = state.langFilter === "cpp" ? "C++" : state.langFilter === "java" ? "Java" : state.langFilter === "javascript" ? "JavaScript" : state.langFilter === "typescript" ? "TypeScript" : state.langFilter === "html" ? "HTML" : state.langFilter === "css" ? "CSS" : "Python";
      const disabledMsg = disabled.length > 0
        ? `Languages disabled (no working VS Code provider): ${disabled.map((d) => `${d.label || d.language} (${d.state})`).join(", ")}. ${disabled[0]?.message || ""}`
        : "";
      els.emptyState.textContent =
        allFiles.length > 0 && state.langFilter !== "all"
          ? `No ${filterName} files match the active language filter.`
          : disabledMsg
          ? disabledMsg
          : langs.includes("cpp") && !langs.includes("python") && !langs.includes("javascript") && !langs.includes("typescript") && !langs.includes("java") && !langs.includes("html") && !langs.includes("css")
          ? `No C++ source or header files were found in this workspace.${unsupportedNote}`
          : langs.includes("java") && langs.length === 1
          ? `No Java files were found in this workspace.${unsupportedNote}`
          : langs.includes("typescript") && langs.length === 1
          ? `No TypeScript files were found in this workspace.${unsupportedNote}`
          : langs.includes("javascript") && langs.length === 1
          ? `No JavaScript files were found in this workspace.${unsupportedNote}`
          : langs.includes("html") && langs.length === 1
          ? `No HTML files were found in this workspace.${unsupportedNote}`
          : langs.includes("css") && langs.length === 1
          ? `No CSS files were found in this workspace.${unsupportedNote}`
          : graph.analysisMode === "unsupported"
          ? `No supported Python, C++, JavaScript, TypeScript, Java, HTML, or CSS files were found in this workspace.${unsupportedNote}`
          : "No supported source files were found in this workspace.";
      els.emptyState.classList.remove("hidden");
      els.statusSummary.textContent = disabled.length > 0 ? `0 active files (${disabled.length} disabled)` : "0 supported files";
      state.currentPositions = new Map();
      renderMinimap();
      return;
    }
    els.emptyState.classList.add("hidden");

    const world = svgEl("g", { id: "circuit-world" });
    const wiresLayer = svgEl("g", { class: "wires-layer" });
    const danglingLayer = svgEl("g", { class: "dangling-wires-layer" });
    const nodesLayer = svgEl("g", { class: "nodes-layer" });
    world.appendChild(wiresLayer);
    world.appendChild(nodesLayer);
    world.appendChild(danglingLayer);
    els.svg.appendChild(world);

    const allDiagnostics = (Array.isArray(graph.diagnostics) ? graph.diagnostics : []).filter((d) =>
      visibleFileSet.has(d.file)
    );
    const diagFileIds = new Set(allDiagnostics.map((d) => d.file));
    const filterKey = `${state.langFilter}:${state.filters.resolved ? 1 : 0}${state.filters.external ? 1 : 0}${state.filters.unresolved ? 1 : 0}${state.filters.dynamic ? 1 : 0}${state.filters.broken ? 1 : 0}:${diagFileIds.size}:${allDiagnostics.length}`;
    let layoutRes =
      state.cachedWorkspaceLayout &&
      state.cachedWorkspaceLayout.graph === graph &&
      state.cachedWorkspaceLayout.filterKey === filterKey
        ? state.cachedWorkspaceLayout.result
        : null;
    if (!layoutRes) {
      layoutRes = layoutWorkspace(files, visibleEdges, { diagnosticIds: diagFileIds });
      const sortedByX = Array.from(layoutRes.positions.values()).sort((r1, r2) => r1.x - r2.x || r1.y - r2.y);
      let maxChipW = 244;
      for (const r of sortedByX) {
        if (r.w > maxChipW) maxChipW = r.w;
      }
      layoutRes.spatialIndex = { sortedByX, maxChipW };
      state.cachedWorkspaceLayout = { graph, filterKey, result: layoutRes };
    }
    const { positions, width, height, spatialIndex } = layoutRes;
    state.contentBounds = { minX: 0, minY: 0, width, height };
    state.currentPositions = positions;
    state.currentVisibleEdges = visibleEdges;

    const { virtualizeThreshold, maxVisibleWires } = getRuntimeOpts();
    const shouldVirtualize = files.length > virtualizeThreshold || visibleEdges.length > maxVisibleWires;

    if (shouldVirtualize) {
      state.virtualMap = {
        files,
        visibleEdges,
        allEdges: graph.workspaceEdges || [],
        positions,
        spatialIndex,
        wiresLayer,
        nodesLayer,
        danglingLayer,
        allDiagnostics,
        maxVisibleWires,
        renderedNodes: 0,
        renderedWires: 0,
        wiresCapped: false,
      };
      renderMinimap();
      if (opts.preserveTransform) {
        applyViewportTransform();
      } else {
        fitToViewport();
      }
      syncVirtualizedMapDom();
    } else {
      const wirePaths = [];
      for (const [edge, geom] of routeEdges(visibleEdges, positions)) {
        wirePaths.push(geom.d);
        appendWireElements(wiresLayer, edge, edgeKey(edge), geom, () => inspectWorkspaceEdge(edge));
      }

      for (const file of files) {
        const pos = positions.get(file.id);
        if (!pos) continue;
        nodesLayer.appendChild(createWorkspaceChipElement(file, pos, graph.workspaceEdges || []));
      }

      const danglingSpecs = buildDanglingWireSpecs(
        allDiagnostics,
        (d) => (positions.has(d.file) ? d.file : null),
        "ws"
      );
      const allUnknownCalls = [];
      for (const file of files) {
        if (Array.isArray(file.unknownCalls)) {
          for (const uc of file.unknownCalls) allUnknownCalls.push(uc);
        }
      }
      const unknownInfo = buildUnknownCallWireSpecs(
        allUnknownCalls,
        (uc) => (positions.has(uc.file) ? uc.file : null),
        "ws"
      );
      state.contentBounds = renderCombinedDanglingWires(
        danglingLayer,
        danglingSpecs,
        unknownInfo,
        positions,
        state.contentBounds,
        false,
        wirePaths
      );
      syncSelectionHighlight();

      renderMinimap();
      if (opts.preserveTransform) {
        applyViewportTransform();
      } else {
        fitToViewport();
      }
      updateWorkspaceStatusSummary();
    }

    if (state.pendingFocusFileId && positions.has(state.pendingFocusFileId)) {
      const targetFileId = state.pendingFocusFileId;
      state.pendingFocusFileId = null;
      const targetFile = files.find((f) => f.id === targetFileId);
      if (targetFile && !state.activeTrace) {
        state.selectedId = targetFileId;
        inspectFileNode(targetFile, fileRoleInfo(targetFile, graph.workspaceEdges || []));
        openInspector();
        updateSelectionClasses();
      }
      centerOnNode(targetFileId, 0.95);
      if (state.virtualMap) syncVirtualizedMapDom();
    }

    if (state.activeTrace) {
      applyTraceHighlight();
    }
  }

  function internalNodeTag(node) {
    if (node.kind === "class") return "CLASS";
    if (node.kind === "function") return node.isAsync ? "ASYNC" : "FN";
    if (node.kind === "data") return "DATA";
    if (node.kind === "entrypoint") return "ENTRY";
    if (node.kind === "html_element") return "EL";
    if (node.kind === "style_block") return "STYLE";
    if (node.kind === "css_rule") return "RULE";
    if (node.kind === "css_atrule") return "@RULE";
    if (node.kind === "dynamic_sink") return "DYNAMIC";
    if (node.kind === "unresolved_sink") return "UNRES";
    if (node.kind === "syntax_error_anchor") return "SYNTAX ERR";
    if (node.kind === "file_diag_anchor") return node.hasError ? "FILE ERR" : "FILE WARN";
    if (node.kind === "input_import" || node.kind === "input_type_import") {
      if (node.broken) return "BROKEN";
      if (node.status === "dynamic") return "DYNAMIC";
      if (node.status === "external") return node.webKind ? "EXT" : "STDLIB";
      if (node.status === "unresolved") return "UNRES";
      if (node.kind === "input_type_import" || node.isTypeOnly) return "TYPE IMP";
      if (node.webKind === "stylesheet") return "STYLE";
      if (node.webKind === "css_import") return "@IMP";
      if (node.webKind === "script_ref") return "SCRIPT";
      return "IMPORT";
    }
    if (node.kind === "interface") return "IFACE";
    if (node.kind === "type_alias") return "TYPE";
    if (node.kind === "enum") return "ENUM";
    if (node.kind === "declaration") return "DECL";
    if (node.kind === "output_nav") return "NAV";
    if (node.kind === "output_styled") return "STYLED";
    if (node.kind === "output_resource") return node.isDefault ? "DEFAULT" : "RES";
    if (node.kind === "output_http") return "HTTP";
    if (node.kind === "output_sse") return "SSE";
    if (node.kind === "output_subprocess") return "SUBPROC";
    if (node.kind === "output_native") return "NATIVE";
    if (node.kind === "output_export") return "EXPORT";
    return "";
  }

  function internalNodeAccent(node) {
    if (node.kind === "syntax_error_anchor" || node.broken) return PROBLEM_ERROR_COLOR;
    if (node.kind === "file_diag_anchor") return node.hasError ? PROBLEM_ERROR_COLOR : PROBLEM_WARNING_COLOR;
    if (node.kind === "entrypoint") return WIRE.call;
    if (node.kind === "output_export") return WIRE.export;
    if (node.kind === "html_element" || node.kind === "output_nav") return WIRE.navigation;
    if (node.kind === "style_block" || node.kind === "output_styled") return WIRE["style-match"];
    if (node.kind === "output_resource") return WIRE.resource;
    if (node.kind === "output_http") return WIRE.http;
    if (node.kind === "output_sse") return WIRE.sse;
    if (node.kind === "output_subprocess") return WIRE.subprocess;
    if (node.kind === "output_native") return WIRE.native;
    if (node.kind === "css_rule") return WIRE.stylesheet;
    if (node.kind === "css_atrule") return WIRE["css-import"];
    if (node.kind === "class" || node.kind === "interface" || node.kind === "type_alias" || node.kind === "enum" || node.kind === "declaration") return WIRE.inherits;
    if (node.kind === "input_type_import" && node.status === "resolved") return WIRE["type-import"];
    if (node.kind === "input_import" && node.status === "resolved") return node.webKind === "stylesheet" ? WIRE.stylesheet : WIRE.import;
    if (node.kind === "dynamic_sink" || node.status === "dynamic") return WIRE.dynamic;
    if (node.kind === "unresolved_sink" || node.status === "unresolved") return WIRE.unknown;
    return null;
  }

  function renderFileInternalView(file, opts = {}) {
    state.currentUnknownWires = [];
    state.unknownRenderInfo = { total: 0, rendered: 0, capped: false };
    syncWireModeUi();
    syncWebPageControls({ active: false });
    renderLanguageFilterBar();
    state.virtualMap = null;
    updateLocationBanner(file);
    els.svg.innerHTML = "";
    els.svg.appendChild(renderDefs());

    if (!file.internal) {
      els.emptyState.textContent = `Loading internal circuit for ${file.path}...`;
      els.emptyState.classList.remove("hidden");
      els.statusSummary.textContent = `${file.path} · loading details...`;
      if (state.pendingFileDetailId !== file.id) {
        state.pendingFileDetailId = file.id;
        post({ type: "requestFileDetail", fileId: file.id });
      }
      return;
    }
    recordFileDetailInLru(file.id);
    els.emptyState.classList.add("hidden");

    const world = svgEl("g", { id: "circuit-world" });
    const railsLayer = svgEl("g", { class: "rails-layer" });
    const wiresLayer = svgEl("g", { class: "wires-layer" });
    const danglingLayer = svgEl("g", { class: "dangling-wires-layer" });
    const nodesLayer = svgEl("g", { class: "nodes-layer" });
    world.appendChild(railsLayer);
    world.appendChild(wiresLayer);
    world.appendChild(nodesLayer);
    world.appendChild(danglingLayer);
    els.svg.appendChild(world);

    const fileDiags = Array.isArray(file.diagnostics) ? file.diagnostics : [];
    const internal = file.internal || { inputs: [], components: [], outputs: [], edges: [] };
    const projection = relations.projectUnknownSinks(internal, Array.isArray(file.unknownCalls) ? file.unknownCalls : [],
      file.id, state.wireMode === "detailed");
    const fileUnknownCalls = projection.unknownCalls;
    const inputs = (internal.inputs || []).filter((inp) => {
      if (inp.broken) return state.filters.broken;
      return state.filters[inp.status || "resolved"];
    });
    const allComponents = projection.components.filter((comp) => {
      if (comp.kind === "dynamic_sink") return state.filters.dynamic;
      if (comp.kind === "unresolved_sink") return state.filters.unresolved;
      return true;
    });
    const isHtml = file.language === "html";
    const isCss = file.language === "css";
    const isWeb = isHtml || isCss;
    const webPageSize = isWeb ? (file.webMeta?.pageSize || (isHtml ? 36 : 48)) : 0;
    const totalAllComponents = allComponents.length;
    const webParseCapped = Boolean(file.webMeta?.elementsCapped || file.webMeta?.rulesCapped);

    let components = allComponents;
    let pageIdx = 0;
    let totalPages = 1;
    let pageStart = 0;
    let pageEnd = totalAllComponents;

    if (isWeb && webPageSize > 0 && totalAllComponents > webPageSize) {
      totalPages = Math.ceil(totalAllComponents / webPageSize);

      // Auto-page to pending target from Search / Diagnostics
      let focusTargetId = null;
      if (state.pendingFocusCallable && state.pendingFocusCallable.fileId === file.id) {
        focusTargetId = state.pendingFocusCallable.callableId;
      } else if (state.pendingFocusNodeId) {
        focusTargetId = state.pendingFocusNodeId;
      } else if (state.pendingFocusDiagId) {
        const dObj = fileDiags.find((d) => d.id === state.pendingFocusDiagId);
        if (dObj && dObj.origin) focusTargetId = dObj.origin.chipId || dObj.origin.id || null;
      }
      if (focusTargetId) {
        let targetIdx = allComponents.findIndex((c) => c.id === focusTargetId);
        if (targetIdx === -1) {
          const cbObj = (file.callables || []).find((c) => c.id === focusTargetId);
          if (cbObj && cbObj.parentId) {
            targetIdx = allComponents.findIndex((c) => c.id === cbObj.parentId);
          }
        }
        if (targetIdx >= 0) {
          state.webFilePage.set(file.id, Math.floor(targetIdx / webPageSize));
        }
      }

      pageIdx = Math.max(0, Math.min(state.webFilePage.get(file.id) || 0, totalPages - 1));
      state.webFilePage.set(file.id, pageIdx);
      pageStart = pageIdx * webPageSize;
      pageEnd = Math.min(totalAllComponents, pageStart + webPageSize);
      components = allComponents.slice(pageStart, pageEnd);
      syncWebPageControls({
        active: true,
        fileId: file.id,
        pageIdx,
        totalPages,
        startNum: pageStart + 1,
        endNum: pageEnd,
        total: totalAllComponents,
        parseCapped: webParseCapped,
      });
    } else {
      syncWebPageControls({ active: false });
    }

    const compIdSet = new Set(components.map((c) => c.id));
    const errAnchorId = `erranchor:${file.id}`;
    const needsUnknownAnchor =
      state.wireMode === "detailed" &&
      state.filters.unknownCall !== false &&
      fileUnknownCalls.some((uc) => !uc.ownerId || !compIdSet.has(uc.ownerId));
    if (
      file.parseError ||
      (components.length === 0 && (fileDiags.length > 0 || needsUnknownAnchor)) ||
      fileDiags.some((d) => !d.origin || !d.origin.chipId || !compIdSet.has(d.origin.chipId)) ||
      needsUnknownAnchor
    ) {
      const hasFileErr = Boolean(file.parseError || fileDiags.some((d) => d.severity !== "warning"));
      components.push({
        id: errAnchorId,
        kind: file.parseError ? "syntax_error_anchor" : "file_diag_anchor",
        hasError: hasFileErr,
        name: file.name,
        line: file.parseError ? file.parseError.line : 1,
        endLine: file.parseError ? file.parseError.line : 1,
        signature: file.parseError ? `Syntax error at line ${file.parseError.line}` : `${fileDiags.length} file-level issue(s)`,
        docstring: file.parseError ? file.parseError.message : "Module-level or in-progress lines without a matched component chip",
      });
    }
    const outputs = internal.outputs || [];

    const padX = 56;
    const chipGapX = 44;
    const inputW = 224;
    const inputH = 68;
    const compW = 244;
    const compH = 84;
    const outputW = 224;
    const outputH = 64;

    const maxColsPerRow = 3;
    const ioCols = els.viewport.clientWidth < 950 ? 3 : 4;
    const rowWidth = (count, width) => {
      const cols = Math.max(1, Math.min(count, ioCols));
      return cols * width + (cols - 1) * chipGapX;
    };
    const inputRowW = rowWidth(inputs.length, inputW);
    const compCols = Math.min(maxColsPerRow, Math.max(1, components.length));
    const compRowW = compCols * compW + Math.max(0, compCols - 1) * chipGapX;
    const outputRowW = rowWidth(outputs.length, outputW);

    const boardW = Math.max(860, padX * 2 + Math.max(inputRowW, compRowW, outputRowW));
    const positions = new Map();

    // 1. TOP RAIL: Inputs
    const topRailY = 24;
    const ioGap = 52;
    const extraRows = (items, height) => Math.max(0, Math.ceil(items.length / ioCols) - 1) * (height + ioGap);
    function placeIO(items, width, height, y) {
      items.forEach((item, i) => {
        const row = Math.floor(i / ioCols);
        const rowW = rowWidth(items.length - row * ioCols, width);
        positions.set(item.id, {
          x: (boardW - rowW) / 2 + (i % ioCols) * (width + chipGapX),
          y: y + 38 + row * (height + ioGap), w: width, h: height,
        });
      });
    }
    function appendRailHeading(y, title, subtitle) {
      const heading = svgEl("text", { x: 36, y: y + 21 });
      heading.appendChild(svgEl("tspan", { class: "rail-label" }, title));
      heading.appendChild(svgEl("tspan", { dx: 14, class: "rail-sublabel" }, subtitle));
      railsLayer.appendChild(heading);
    }
    const topTitle = isHtml ? `1 · STYLESHEETS & REFS (${inputs.length})` : isCss ? `1 · @IMPORTS (${inputs.length})` : `1 · INPUTS (${inputs.length})`;
    const topSub = isHtml ? "Linked CSS stylesheets & external refs" : isCss ? "Imported CSS stylesheets" : "Imports from project files & libraries";
    const topEmpty = isHtml ? "No stylesheet or external refs matching filters." : isCss ? "No @import rules matching filters." : "No imports matching active filters.";

    const topRailH = 124 + extraRows(inputs, inputH);
    railsLayer.appendChild(svgEl("rect", { x: 20, y: topRailY, width: boardW - 40, height: topRailH, class: "rail-band" }));
    appendRailHeading(topRailY, topTitle, topSub);

    if (inputs.length === 0) {
      railsLayer.appendChild(svgEl("text", { x: 36, y: topRailY + 74, class: "chip-subtitle" }, topEmpty));
    } else {
      placeIO(inputs, inputW, inputH, topRailY);
    }

    // 2. MIDDLE CORE: Components
    const midRailY = topRailY + topRailH + 72;
    const compRows = Math.max(1, Math.ceil(components.length / maxColsPerRow));
    const compRowGapY = 64;
    const midRailH = 56 + compRows * compH + Math.max(0, compRows - 1) * compRowGapY;
    const midCountLabel =
      totalPages > 1
        ? `${pageStart + 1}–${pageEnd} of ${totalAllComponents}`
        : `${components.length}`;
    const midTitle = isHtml
      ? `2 · STRUCTURE & STYLES (${midCountLabel})`
      : isCss
      ? `2 · RULES & AT-RULES (${midCountLabel})`
      : `2 · DEFINITIONS (${components.length})`;
    const midSubBase = isHtml
      ? "HTML elements & embedded <style> blocks"
      : isCss
      ? "CSS selectors & conditional at-rules"
      : "Classes, functions, and module state";
    const midSub = webParseCapped ? `${midSubBase} (hard parse cap reached)` : midSubBase;
    railsLayer.appendChild(svgEl("rect", { x: 20, y: midRailY, width: boardW - 40, height: midRailH, class: "rail-band" }));
    appendRailHeading(midRailY, midTitle, midSub);

    if (components.length === 0) {
      railsLayer.appendChild(
        svgEl(
          "text",
          { x: 36, y: midRailY + 74, class: "chip-subtitle" },
          file.parseError
            ? `Syntax error at line ${file.parseError.line}: ${file.parseError.message}`
            : isHtml
            ? "No HTML elements parsed."
            : isCss
            ? "No CSS rules or conditional at-rules parsed."
            : "No classes or functions defined."
        )
      );
    } else {
      for (let r = 0; r < compRows; r++) {
        const rowItems = components.slice(r * maxColsPerRow, (r + 1) * maxColsPerRow);
        const totalRowW = rowItems.length * compW + (rowItems.length - 1) * chipGapX;
        const startX = (boardW - totalRowW) / 2;
        const rowY = midRailY + 38 + r * (compH + compRowGapY);
        rowItems.forEach((comp, idx) => {
          positions.set(comp.id, {
            x: startX + idx * (compW + chipGapX),
            y: rowY,
            w: compW,
            h: compH,
          });
        });
      }
    }

    // 3. BOTTOM RAIL: Outputs
    const botRailY = midRailY + midRailH + 72;
    const botRailH = 118 + extraRows(outputs, outputH);
    const botTitle = isHtml ? `3 · NAVIGATION (${outputs.length})` : isCss ? `3 · STYLED PAGES (${outputs.length})` : `3 · EXPORTS (${outputs.length})`;
    const botSub = isHtml ? "Local HTML navigation targets" : isCss ? "Linked HTML documents styled by this file" : "Public names defined in this module";
    const botEmpty = isHtml ? "No local HTML navigation targets detected." : isCss ? "Not linked by any scanned HTML document." : "No cross-file exports detected.";
    railsLayer.appendChild(svgEl("rect", { x: 20, y: botRailY, width: boardW - 40, height: botRailH, class: "rail-band" }));
    appendRailHeading(botRailY, botTitle, botSub);

    if (outputs.length === 0) {
      railsLayer.appendChild(svgEl("text", { x: 36, y: botRailY + 72, class: "chip-subtitle" }, botEmpty));
    } else {
      placeIO(outputs, outputW, outputH, botRailY);
    }

    const baseBounds = { minX: 0, minY: 0, width: boardW, height: botRailY + botRailH + 36 };
    state.contentBounds = baseBounds;
    state.currentPositions = positions;

    const visibleEdges = projection.edges.filter(
      (e) => edgeVisible(e) && positions.has(e.source) && positions.has(e.target)
    );
    state.currentVisibleEdges = visibleEdges;

    const wirePaths = [];
    for (const [edge, geom] of routeEdges(visibleEdges, positions, true)) {
      wirePaths.push(geom.d);
      appendWireElements(wiresLayer, edge, edgeKey(edge), geom, () => inspectInternalEdge(file, edge));
    }

    const diagAnchorSeverity = new Map();
    const resolveFileDiagAnchor = (d) => {
      const cid = d.origin && d.origin.chipId;
      if (cid && positions.has(cid)) return cid;
      if (positions.has(errAnchorId)) return errAnchorId;
      const fallbackEntry = `entry:${file.id}:__module__`;
      if (positions.has(fallbackEntry)) return fallbackEntry;
      return positions.keys().next().value || null;
    };
    for (const d of fileDiags) {
      const aid = resolveFileDiagAnchor(d);
      if (aid) {
        const prev = diagAnchorSeverity.get(aid);
        if (prev !== "error") {
          diagAnchorSeverity.set(aid, d.severity === "warning" ? "warning" : "error");
        }
      }
    }

    const nodeLookup = new Map();

    function drawInternalChip(node, subtitle, metaLine, pinMode) {
      const pos = positions.get(node.id);
      if (!pos) return;
      nodeLookup.set(node.id, node);
      const statusClass = node.status ? ` status-${node.status}` : "";
      const anchorSev = diagAnchorSeverity.get(node.id);
      const diagCls = anchorSev ? ` has-diagnostic has-${anchorSev}-diag` : "";
      const isSimple = state.wireMode !== "detailed";
      const srcColor = getSourceColor(node.id);
      const problemOverride =
        anchorSev === "error" ? PROBLEM_ERROR_COLOR : anchorSev === "warning" ? PROBLEM_WARNING_COLOR : null;
      const accent = problemOverride || (isSimple ? srcColor : internalNodeAccent(node));
      const tag = internalNodeTag(node);
      const lineBadge = node.line ? `L${node.line}` : "";
      const rightLabel = tag && lineBadge && pos.h >= 80 ? `${tag} · ${lineBadge}` : tag || lineBadge;
      const titleX = isSimple ? 21 : 13;
      const titleLimit = Math.floor((pos.w - (titleX + 17) - rightLabel.length * 6.5) / 9);

      const g = createCardBaseSvg({
        x: pos.x,
        y: pos.y,
        w: pos.w,
        h: pos.h,
        groupClass: state.selectedId === node.id ? "selected" : "",
        groupAttrs: {
          tabindex: "0",
          role: "button",
          "aria-label": `${plainKindName(node.kind)} ${node.name}${node.line ? `, line ${node.line}` : ""}. Inspect block.`,
          "data-node-id": node.id,
          ...(isSimple ? { "data-source-color": problemOverride || srcColor } : {}),
        },
        bodyClass: `kind-${node.kind}${statusClass}${diagCls}`,
        accent,
        pinMode,
        tooltip: `${node.name}${node.line ? ` (L${node.line})` : ""}${node.docstring ? " — " + node.docstring : ""}`,
        sourceDotColor: isSimple ? (problemOverride || srcColor) : null,
        title: node.name,
        titleX,
        titleY: 21,
        titleMax: Math.max(8, titleLimit),
        badge: rightLabel ? { text: rightLabel, color: accent || "#b8b8b2" } : null,
        subtitle,
        subtitleY: 40,
        subtitleMax: 25,
        meta: metaLine,
        metaY: pos.h >= 72 ? 62 : 54,
        metaMax: pos.h >= 72 ? 27 : 30,
      });

      bindItemSelect(g, (ev) => {
        ev.stopPropagation();
        state.selectedId = node.id;
        inspectInternalNode(file, node);
        openInspector();
        updateSelectionClasses();
        scheduleEnsureNodeVisible(node.id);
      });
      g.addEventListener("dblclick", (ev) => {
        ev.stopPropagation();
        cancelEnsureNodeVisible();
        if ((node.kind === "input_import" || node.kind === "input_type_import" || node.kind === "output_nav" || node.kind === "output_styled" || node.kind === "output_resource") && node.targetFile) {
          animatedZoomToFile(node.targetFile);
        } else {
          post({ type: "openSource", filePath: file.path, line: node.line || 1, column: node.column || 1 });
        }
      });

      nodesLayer.appendChild(g);
    }

    for (const inp of inputs) {
      const origin =
        inp.status === "resolved"
          ? inp.targetFile
          : inp.status === "external"
          ? `${inp.webKind ? "external" : "stdlib"}: ${inp.module}`
          : inp.status === "dynamic"
          ? `dynamic: ${inp.module}`
          : `unresolved: ${inp.module}`;
      drawInternalChip(inp, origin, `Line ${inp.line || 1}`, "bottom");
    }
    for (const comp of components) {
      let sub = plainKindName(comp.kind);
      let meta = comp.docstring || comp.signature || "";
      if (comp.kind === "class") {
        sub = comp.bases && comp.bases.length ? `inherits ${comp.bases.join(", ")}` : `${(comp.methods || []).length} methods`;
        meta = comp.docstring || (comp.methods || []).map((m) => `${m.name}()`).slice(0, 3).join(", ");
      } else if (comp.kind === "function") {
        sub = `(${(comp.args || []).join(", ")})`;
        meta = comp.docstring || (comp.returns ? `returns ${comp.returns}` : "");
      } else if (comp.kind === "html_element") {
        sub = comp.webDetails?.classes?.length ? `.${comp.webDetails.classes.slice(0, 3).join(".")}` : comp.webDetails?.idAttr ? `#${comp.webDetails.idAttr}` : `<${comp.webDetails?.tag || "el"}>`;
        meta = comp.docstring || "";
      } else if (comp.kind === "css_rule") {
        sub = comp.docstring || "CSS rule";
        meta = (comp.webDetails?.declarations || []).slice(0, 2).map((d) => `${d.prop}: ${d.value}`).join("; ") || comp.signature || "";
      }
      drawInternalChip(comp, sub, meta, "both");
    }
    for (const out of outputs) {
      const sub =
        out.kind === "output_styled"
          ? out.detail || out.targetFile || "styled"
          : out.kind === "output_nav"
          ? out.targetFile || out.label || "navigation"
          : out.kind === "output_resource"
          ? out.targetFile || out.label || "resource"
          : out.consumers && out.consumers.length
          ? `used by ${out.consumers.length} file${out.consumers.length === 1 ? "" : "s"}`
          : out.symbolKind || "export";
      const outMeta = out.kind === "output_resource" && out.isDefault ? `Default · L${out.line || 1}` : `Line ${out.line || 1}`;
      drawInternalChip(out, sub, outMeta, "top");
    }

    const fileDanglingSpecs = buildDanglingWireSpecs(fileDiags, resolveFileDiagAnchor, `file:${file.id}`);
    const resolveFileUnknownAnchor = (uc) => {
      if (uc.ownerId && positions.has(uc.ownerId)) return uc.ownerId;
      const fallbackEntry = `entry:${file.id}:__module__`;
      if (positions.has(fallbackEntry)) return fallbackEntry;
      if (positions.has(errAnchorId)) return errAnchorId;
      return positions.keys().next().value || null;
    };
    const fileUnknownInfo = buildUnknownCallWireSpecs(fileUnknownCalls, resolveFileUnknownAnchor, `file:${file.id}`);
    state.contentBounds = renderCombinedDanglingWires(
      danglingLayer,
      fileDanglingSpecs,
      fileUnknownInfo,
      positions,
      state.contentBounds,
      true,
      wirePaths
    );
    syncSelectionHighlight();

    renderMinimap();
    if (opts.preserveTransform) {
      applyViewportTransform();
    } else {
      fitToViewport();
    }
    const fErrCount = fileDiags.filter((d) => d.severity !== "warning").length;
    const fWarnCount = fileDiags.length - fErrCount;
    const fDiagParts = [];
    if (fErrCount > 0) fDiagParts.push(`${fErrCount} err`);
    if (fWarnCount > 0) fDiagParts.push(`${fWarnCount} warn`);
    const errNote = file.parseError
      ? ` · parse error L${file.parseError.line}`
      : fDiagParts.length > 0
      ? ` · ${fDiagParts.join(" · ")}`
      : "";
    const ukFileInfo = state.unknownRenderInfo || { total: 0, rendered: 0, capped: false };
    const ukFileNote =
      state.wireMode === "detailed" && ukFileInfo.total > 0
        ? ukFileInfo.capped
          ? ` · ${ukFileInfo.rendered}/${ukFileInfo.total} unknown calls (?) capped`
          : ` · ${ukFileInfo.total} unknown call${ukFileInfo.total === 1 ? "" : "s"} (?)`
        : "";
    els.statusSummary.title = ukFileNote ? UNRESOLVED_NOTE : "";
    const webPageNote = totalPages > 1 ? ` (showing ${pageStart + 1}–${pageEnd} of ${totalAllComponents})` : "";
    const webCapNote = webParseCapped ? " · parse cap" : "";
    els.statusSummary.textContent = `${file.path}${errNote}${ukFileNote}${webCapNote} · ${inputs.length} in · ${components.length} def${webPageNote} · ${outputs.length} out · ${visibleEdges.length} wires`;
    els.statusSummary.classList.toggle("has-warning", Boolean(file.parseError || fileDiags.length > 0));

    if (state.pendingFocusDiagId) {
      const focusDiagId = state.pendingFocusDiagId;
      state.pendingFocusDiagId = null;
      const targetWire = (state.currentDanglingWires || []).find((w) =>
        w.spec.diagnostics.some((d) => d.id === focusDiagId)
      );
      const targetDiag = fileDiags.find((d) => d.id === focusDiagId);
      if (targetWire && targetDiag) {
        state.selectedId = targetWire.spec.id;
        state.activeDiagId = targetDiag.id;
        state.activeWireGroupDiags = targetWire.spec.diagnostics;
        inspectDiagnostics(targetWire.spec.diagnostics, targetDiag.id);
        openInspector();
        updateSelectionClasses();
        updateIssuesNav();
        if (positions.has(targetWire.spec.anchorId)) {
          centerOnNode(targetWire.spec.anchorId, 0.95);
        }
      }
    } else if (state.pendingFocusCallable && state.pendingFocusCallable.fileId === file.id) {
      const targetMeta = state.pendingFocusCallable;
      state.pendingFocusCallable = null;
      state.pendingFocusNodeId = null;
      const callable = (file.callables || []).find((c) => c.id === targetMeta.callableId);
      if (callable) {
        const focusNodeId = nodeLookup.has(callable.id)
          ? callable.id
          : callable.parentId && nodeLookup.has(callable.parentId)
          ? callable.parentId
          : callable.id;
        state.selectedId = focusNodeId;
        inspectCallable(file, callable);
        openInspector();
        updateSelectionClasses();
        if (positions.has(focusNodeId)) {
          centerOnNode(focusNodeId, 0.95);
        }
      }
    } else if (state.pendingFocusNodeId && nodeLookup.has(state.pendingFocusNodeId)) {
      const targetId = state.pendingFocusNodeId;
      state.pendingFocusNodeId = null;
      if (!state.activeTrace) {
        state.selectedId = targetId;
        inspectInternalNode(file, nodeLookup.get(targetId));
        openInspector();
        updateSelectionClasses();
      }
      centerOnNode(targetId, 0.95);
    }

    if (state.activeTrace) {
      applyTraceHighlight();
    }
  }

  function syncLevelButtons(level) {
    if (!els.levelSwitch) return;
    const clean = dfApi.normalizeLevel(level);
    els.levelSwitch.querySelectorAll(".level-btn").forEach((btn) => {
      const active = btn.dataset.level === clean;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
      btn.setAttribute("tabindex", active ? "0" : "-1");
      if (active && els.levelCurrent) els.levelCurrent.textContent = btn.textContent;
    });
  }

  function refreshCurrentContextForLevel() {
    if (state.activeTrace && state.inspectorOpen) {
      renderValueTraceInspector();
      return;
    }
    if (!state.inspectorOpen || !state.lastSelectionContext || !state.graph) {
      return;
    }
    const ctx = state.lastSelectionContext;
    if (ctx.type === "unknownCall") {
      inspectUnknownCalls(ctx.calls || state.activeUnknownGroupCalls || [], state.activeUnknownCallId || ctx.callId);
      return;
    }
    if (ctx.type === "diagnostic") {
      if (ctx.mode === "all") {
        renderAllIssuesInspector();
      } else {
        inspectDiagnostics(ctx.diags || state.activeWireGroupDiags || [], state.activeDiagId || ctx.diagId);
      }
      return;
    }
    if (ctx.type === "file") {
      const file = (state.graph.files || []).find((f) => f.id === ctx.fileId);
      if (file) inspectFileNode(file, fileRoleInfo(file, state.graph.workspaceEdges || []));
    } else if (ctx.type === "node") {
      const file = (state.graph.files || []).find((f) => f.id === ctx.fileId);
      if (file) {
        const allNodes = [
          ...(file.internal?.inputs || []),
          ...(file.internal?.components || []),
          ...(file.internal?.outputs || []),
        ];
        const target = allNodes.find((n) => n.id === ctx.nodeId);
        if (target) inspectInternalNode(file, target);
      }
    } else if (ctx.type === "callable") {
      const file = (state.graph.files || []).find((f) => f.id === ctx.fileId);
      const callable = file && (file.callables || []).find((c) => c.id === ctx.callableId);
      if (file && callable) inspectCallable(file, callable);
    }
  }

  function setExperienceLevel(nextLevel, opts = {}) {
    const clean = dfApi.normalizeLevel(nextLevel);
    state.experienceLevel = clean;
    syncLevelButtons(clean);
    persistUiState();
    refreshCurrentContextForLevel();
    if (!opts.skipPost) post({ type: "setExperienceLevel", level: clean });
  }

  function callableKindTag(kind, isAsync) {
    if (kind === "method") return isAsync ? "ASYNC METHOD" : "METHOD";
    if (kind === "nested_function") return "NESTED";
    if (kind === "class") return "CLASS";
    if (kind === "html_document") return "PAGE";
    if (kind === "css_stylesheet") return "CSS";
    if (kind === "html_element") return "EL";
    if (kind === "style_block") return "STYLE";
    if (kind === "css_rule") return "RULE";
    if (kind === "css_atrule") return "@RULE";
    return isAsync ? "ASYNC" : "FUNCTION";
  }

  function rebuildSearchIndex() {
    const items = [];
    if (!state.graph) {
      state.searchIndex = items;
      return items;
    }
    for (const file of state.graph.files || []) {
      const lang = file.language || "python";
      items.push({
        kind: "FILE",
        language: lang,
        name: file.name,
        sub: file.path,
        searchLower: `${file.name} ${file.path}`.toLowerCase(),
        fileId: file.id,
        nodeId: file.id,
      });
      const indexedCallables = new Set();
      const pushDefSearchItem = (c, isDef) => {
        if (!c || indexedCallables.has(c.id) || (isDef && c.kind === "entrypoint")) return;
        indexedCallables.add(c.id);
        const name = c.qualname || c.name;
        const sub = `${file.path} · L${c.line}`;
        items.push({
          kind: callableKindTag(c.kind, c.isAsync),
          language: lang,
          name,
          sub,
          searchLower: `${name} ${c.name} ${sub}`.toLowerCase(),
          fileId: file.id,
          nodeId: c.parentId || c.id,
          callableId: c.kind === "class" ? null : c.id,
          defId: c.id,
          line: c.line,
        });
      };
      for (const c of file.callables || []) pushDefSearchItem(c, false);
      if (state.sharedIndex && state.sharedIndex.defsByFile.has(file.id)) {
        for (const d of state.sharedIndex.defsByFile.get(file.id)) pushDefSearchItem(d, true);
      }
      for (const comp of file.internal?.components || []) {
        if (comp.kind === "dynamic_sink" || comp.kind === "unresolved_sink" || comp.kind === "entrypoint") continue;
        if (indexedCallables.has(comp.id)) continue;
        const sub = `${file.path} · L${comp.line}`;
        items.push({
          kind: comp.kind.toUpperCase(),
          language: lang,
          name: comp.name,
          sub,
          searchLower: `${comp.name} ${sub}`.toLowerCase(),
          fileId: file.id,
          nodeId: comp.id,
          defId: comp.id,
          line: comp.line,
        });
      }
    }
    if (state.dfIndex && Array.isArray(state.dfIndex.searchableValues)) {
      for (const val of state.dfIndex.searchableValues) {
        if (val.kind === "return") continue;
        const sub = `${val.file} · ${val.scope} · L${val.line}`;
        items.push({
          kind: "VALUE",
          language: "python",
          name: val.symbol,
          sub,
          searchLower: `${val.symbol} ${sub}`.toLowerCase(),
          fileId: val.file,
          nodeId: val.scopeId || val.file,
          dfNodeId: val.id,
        });
      }
    }
    state.searchIndex = items;
    return items;
  }

  function selectSearchItem(item) {
    els.searchResults.classList.add("hidden");
    els.searchInput.value = "";
    if (state.activeTab === "hierarchy") {
      if (item.kind === "VALUE" && item.dfNodeId) {
        switchTab("circuit");
        startValueTrace(item.dfNodeId, { pushHistory: true, focusLocation: true });
        return;
      }
      navigateHierarchyToSearchItem(item);
      return;
    }
    if (item.kind === "VALUE" && item.dfNodeId) {
      startValueTrace(item.dfNodeId, { pushHistory: true, focusLocation: true });
      return;
    }
    if (item.kind === "FILE") {
      if (state.navigation.view !== "workspace") {
        state.pendingFocusFileId = item.fileId;
        animatedZoomOutToWorkspace();
      } else {
        state.selectedId = item.fileId;
        const file = state.sharedIndex ? state.sharedIndex.fileById.get(item.fileId) : (state.graph.files || []).find((f) => f.id === item.fileId);
        if (file) inspectFileNode(file);
        openInspector();
        updateSelectionClasses();
        centerOnNode(item.fileId, 0.95);
        if (state.virtualMap) syncVirtualizedMapDom();
      }
      return;
    }
    if (item.callableId) {
      state.pendingFocusCallable = { fileId: item.fileId, callableId: item.callableId };
    } else {
      state.pendingFocusNodeId = item.nodeId;
    }
    if (state.navigation.view === "file" && state.navigation.activeFileId === item.fileId) {
      renderCurrentView();
    } else {
      animatedZoomToFile(item.fileId);
    }
  }

  function renderSearchResults(query) {
    const q = (query || "").trim().toLowerCase();
    if (!q) {
      els.searchResults.classList.add("hidden");
      els.searchResults.innerHTML = "";
      return;
    }

    const mixed = isMixedWorkspace();
    const index = Array.isArray(state.searchIndex) ? state.searchIndex : rebuildSearchIndex();
    const matches = [];
    for (let i = 0; i < index.length; i += 1) {
      const item = index[i];
      if (mixed && state.langFilter !== "all" && item.language && item.language !== state.langFilter) {
        continue;
      }
      if (item.searchLower.includes(q)) {
        matches.push(item);
        if (matches.length >= 16) break;
      }
    }

    if (matches.length === 0) {
      els.searchResults.innerHTML = `<div class="search-item"><span class="muted">No matching files, symbols, or values.</span></div>`;
      els.searchResults.classList.remove("hidden");
      return;
    }

    els.searchResults.innerHTML = "";
    for (const m of matches) {
      const wrap = document.createElement("div");
      wrap.className = "search-row-wrap";

      const langBadge = mixed && m.language ? `<span class="search-kind-tag">${escapeHtml(langShortLabel(m.language, m.fileId))}</span>` : "";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-item";
      btn.innerHTML = `
        <span class="search-item-main">
          <span class="search-item-name">${escapeHtml(m.name)}</span>
          <span class="search-item-sub">${escapeHtml(m.sub)}</span>
        </span>
        <span style="display:inline-flex;gap:4px;align-items:center">${langBadge}<span class="search-kind-tag">${escapeHtml(m.kind)}</span></span>
      `;
      btn.addEventListener("click", () => selectSearchItem(m));
      wrap.appendChild(btn);


      els.searchResults.appendChild(wrap);
    }
    els.searchResults.classList.remove("hidden");
  }

  function updateSelectionClasses() {
    els.svg.querySelectorAll(".chip-group").forEach((g) => {
      g.classList.toggle("selected", g.dataset.nodeId === state.selectedId);
    });
    els.svg.querySelectorAll(".wire-group").forEach((g) => {
      g.classList.toggle("selected", g.dataset.edgeId === state.selectedId);
    });
    els.svg.querySelectorAll(".dangling-wire-group, .unknown-wire-group").forEach((g) => {
      const itemIds = (g.dataset.diagIds || g.dataset.unknownIds || "").split(",");
      g.classList.toggle("selected", isMarkerSelected(g.dataset.wireId, itemIds));
    });
    // Selecting a wire during a trace keeps the trace highlight.
    if (!state.activeTrace) syncSelectionHighlight();
    else syncFlowPulses();
    updateMinimapViewport();
  }

  function updateIssuesNav() {
    if (!els.issuesNav) return;
    const diags = state.diagnostics || [];
    if (diags.length === 0) {
      els.issuesNav.classList.add("hidden");
      els.issuesNav.classList.remove("warnings-only");
      if (els.issuesCount) els.issuesCount.textContent = "0 issues";
      if (els.issuesCursor) els.issuesCursor.textContent = "0/0";
      return;
    }
    const errCount = diags.filter((d) => d.severity !== "warning").length;
    const warnCount = diags.length - errCount;
    const warningsOnly = errCount === 0 && warnCount > 0;
    els.issuesNav.classList.remove("hidden");
    els.issuesNav.classList.toggle("warnings-only", warningsOnly);
    if (els.issuesIcon) {
      els.issuesIcon.textContent = warningsOnly ? "▲" : "✕";
    }
    if (els.issuesCount) {
      if (errCount > 0 && warnCount > 0) {
        els.issuesCount.textContent = `${diags.length} issues (${errCount}E ${warnCount}W)`;
      } else if (errCount > 0) {
        els.issuesCount.textContent = `${errCount} error${errCount === 1 ? "" : "s"}`;
      } else {
        els.issuesCount.textContent = `${warnCount} warning${warnCount === 1 ? "" : "s"}`;
      }
    }
    const activeIdx = state.activeDiagId
      ? diags.findIndex((d) => d.id === state.activeDiagId)
      : -1;
    if (els.issuesCursor) {
      els.issuesCursor.textContent = `${activeIdx >= 0 ? activeIdx + 1 : 0}/${diags.length}`;
    }
  }

  function findDanglingWireForDiag(diagId) {
    return (state.currentDanglingWires || []).find((w) =>
      w.spec.diagnostics.some((d) => d.id === diagId)
    );
  }

  function jumpToIssueIndex(targetIdx) {
    const diags = state.diagnostics || [];
    if (diags.length === 0) return;
    const len = diags.length;
    const idx = ((targetIdx % len) + len) % len;
    const diag = diags[idx];
    state.activeDiagId = diag.id;

    if (state.navigation.view === "file" && state.navigation.activeFileId !== diag.file) {
      state.pendingFocusDiagId = diag.id;
      updateIssuesNav();
      animatedZoomToFile(diag.file);
      return;
    }

    const wire = findDanglingWireForDiag(diag.id);
    const wireDiags = wire ? wire.spec.diagnostics : [diag];
    state.selectedId = wire ? wire.spec.id : null;
    state.activeWireGroupDiags = wireDiags;
    inspectDiagnostics(wireDiags, diag.id);
    openInspector();
    updateSelectionClasses();
    updateIssuesNav();

    const focusChipId = wire
      ? wire.spec.anchorId
      : state.navigation.view === "workspace"
      ? diag.file
      : diag.origin?.chipId || null;
    if (focusChipId && state.currentPositions.has(focusChipId)) {
      centerOnNode(focusChipId, 0.95);
    }
  }

  function renderDiagListItemHtml(d, { idx = null, isActive = false, rowAttr = "", openPrefix = "diag", fullMessage = false } = {}) {
    const sev = d.severity === "warning" ? "warning" : "error";
    const sevLbl = sev === "warning" ? "Warning" : "Error";
    const src = d.source || (d.originKind === "debugger" ? debuggerSourceFallback(d) : "VS Code");
    const col = d.column || 1;
    const title = idx !== null ? `#${idx + 1} ${d.symbol || src}` : d.symbol || d.code || sevLbl;
    const msgBlock = fullMessage
      ? `<div class="diag-message-quote">${escapeHtml(d.message || "")}</div>`
      : `<div class="muted" style="font-size:11px">${escapeHtml(truncate(d.message || "", 95))}</div>`;
    return `
      <li class="diag-list-item severity-${sev}${isActive ? " active" : ""}" ${rowAttr}>
        <div class="diag-list-top">
          <span class="diag-list-title">${escapeHtml(title)}</span>
          <span class="pill-group">
            <span class="pill source-${d.originKind === "debugger" ? "debugger" : "editor"}">${escapeHtml(src)}</span>
            <span class="pill ${sev}">${sevLbl}</span>
          </span>
        </div>
        ${msgBlock}
        <div class="diag-list-meta">
          <span>${escapeHtml(d.file)}:${d.line}:${col}</span>
          <button type="button" class="btn-mini accent" data-${openPrefix}-open-file="${escapeHtml(d.file)}" data-${openPrefix}-open-line="${d.line}" data-${openPrefix}-open-col="${col}">Open Code</button>
        </div>
      </li>
    `;
  }

  function bindDiagOpenButtons(container, openPrefix = "diag") {
    const fileAttr = `${openPrefix}OpenFile`;
    const lineAttr = `${openPrefix}OpenLine`;
    const colAttr = `${openPrefix}OpenCol`;
    container.querySelectorAll(`[data-${openPrefix}-open-file]`).forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        post({
          type: "openSource",
          filePath: btn.dataset[fileAttr],
          line: Number(btn.dataset[lineAttr]) || 1,
          column: Number(btn.dataset[colAttr]) || 1,
        });
      });
    });
  }

  function inspectUnknownCalls(calls, focusCallId = null) {
    const list = Array.isArray(calls) && calls.length > 0 ? calls : [];
    if (list.length === 0) {
      closeInspector();
      return;
    }
    state.activeTrace = null;
    clearTraceHighlight();
    const active = list.find((c) => c.id === focusCallId) || list[0];
    state.activeUnknownCallId = active.id;
    state.activeUnknownGroupCalls = list;
    state.activeDiagId = null;
    state.activeWireGroupDiags = null;
    state.lastSelectionContext = { type: "unknownCall", callId: active.id, calls: list };

    markInspectorItem(`unknown:${active.id}`);
    const lvl = state.experienceLevel;
    const colNum = active.column || 1;
    const locStr = `${active.file}:${active.line || 1}:${colNum}`;
    const activeIdx = list.findIndex((c) => c.id === active.id);
    els.inspectorTitle.textContent =
      list.length > 1
        ? `Unknown Call (${activeIdx + 1}/${list.length})`
        : `Unknown Call: ${active.target || active.expression}`;
    setOpenSourceButton(active.file, active.line || 1, colNum);

    const catLabel = active.category === "dynamic" ? "Dynamic / Runtime Call" : "Unresolved Call Target";
    const ownerLabel = active.ownerName ? `${active.ownerName}` : active.file;
    const zoomFileBtn =
      state.navigation.view === "workspace"
        ? `<button id="btn-unknown-zoom-file" type="button" class="btn btn-primary btn-block" style="margin-bottom:10px">Look Inside ${escapeHtml(active.file)} &rarr;</button>`
        : "";

    const introText =
      lvl === "beginner"
        ? "CircuitLens found a call here whose target cannot be verified statically from source files alone (not a reported editor error)."
        : active.reason || "Call target could not be resolved statically without guessing.";

    const listSection =
      list.length > 1
        ? `<div class="detail-section">
            <h3>Unknown Calls on this Block (${list.length})</h3>
            <ul class="diag-list">
              ${list
                .map(
                  (c, idx) => `
                  <li class="diag-list-item${c.id === active.id ? " active" : ""}" data-select-unknown="${escapeHtml(c.id)}" tabindex="0">
                    <div class="diag-list-top">
                      <span class="diag-list-title" style="color:var(--text-main)">#${idx + 1} ${escapeHtml(c.expression || c.target)}</span>
                      <span class="pill unknown-call">?</span>
                    </div>
                    <div class="diag-list-meta">
                      <span>${escapeHtml(c.file)}:${c.line || 1}:${c.column || 1}${c.ownerName ? ` · ${escapeHtml(c.ownerName)}` : ""}</span>
                      <button type="button" class="btn-mini accent" data-uk-open-file="${escapeHtml(c.file)}" data-uk-open-line="${c.line || 1}" data-uk-open-col="${c.column || 1}">Open Code</button>
                    </div>
                  </li>`
                )
                .join("")}
            </ul>
          </div>`
        : "";

    els.inspectorBody.innerHTML = `
      <div class="unknown-callout">
        <div class="callout-head">
          <span class="pill unknown-call">${escapeHtml(catLabel)}</span>
          <span class="muted" style="font-size:11px">${escapeHtml(active.language === "cpp" ? "C++" : active.language === "java" ? "Java" : active.language === "typescript" ? "TypeScript" : active.language === "javascript" ? "JavaScript" : "Python")}</span>
        </div>
        <div>${escapeHtml(introText)}</div>
        <div class="diag-message-quote">${escapeHtml(active.expression || active.target)}</div>
      </div>
      ${zoomFileBtn}
      <div class="detail-section">
        <h3>Call Site</h3>
        <div class="detail-kv"><span>File</span><code>${escapeHtml(active.file)}</code></div>
        <div class="detail-kv"><span>Line</span><span>${active.line || 1}${colNum > 1 ? ` (col ${colNum})` : ""}</span></div>
        <div class="detail-kv"><span>Owning Block</span><code>${escapeHtml(ownerLabel)}</code></div>
        <div class="detail-kv"><span>Location</span><code>${escapeHtml(locStr)}</code></div>
        ${lvl === "expert" ? `<div class="detail-kv"><span>Reason</span><span>${escapeHtml(active.reason || "")}</span></div>` : ""}
      </div>
      ${listSection}
    `;

    document.getElementById("btn-unknown-zoom-file")?.addEventListener("click", () => {
      animatedZoomToFile(active.file);
    });
    els.inspectorBody.querySelectorAll("[data-select-unknown]").forEach((row) => {
      const sel = (ev) => {
        if (ev.target && ev.target.closest("button")) return;
        inspectUnknownCalls(list, row.dataset.selectUnknown);
        updateSelectionClasses();
      };
      row.addEventListener("click", sel);
      row.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          sel(ev);
        }
      });
    });
    els.inspectorBody.querySelectorAll("[data-uk-open-file]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        post({
          type: "openSource",
          filePath: btn.dataset.ukOpenFile,
          line: Number(btn.dataset.ukOpenLine) || 1,
          column: Number(btn.dataset.ukOpenCol) || 1,
        });
      });
    });
  }

  function inspectDiagnostics(diags, focusDiagId = null) {
    const list = Array.isArray(diags) && diags.length > 0 ? diags : state.diagnostics || [];
    if (list.length === 0) {
      closeInspector();
      return;
    }
    state.activeTrace = null;
    clearTraceHighlight();
    const activeDiag = list.find((d) => d.id === focusDiagId) || list[0];
    state.activeDiagId = activeDiag.id;
    state.activeWireGroupDiags = list;
    state.lastSelectionContext = { type: "diagnostic", mode: "wire", diagId: activeDiag.id, diags: list };

    markInspectorItem(`diagnostic:${activeDiag.id}`);
    const lvl = state.experienceLevel;
    const sev = activeDiag.severity === "warning" ? "warning" : "error";
    const sevLabel = sev === "warning" ? "Warning" : "Error";
    const originKind = activeDiag.originKind === "debugger" ? "debugger" : "editor";
    const sourceLabel = activeDiag.source || (originKind === "debugger" ? debuggerSourceFallback(activeDiag) : "VS Code");
    const kindLabel = diagnosticKindLabel(activeDiag, lvl);
    const colNum = activeDiag.column || 1;
    const locStr = `${activeDiag.file}:${activeDiag.line || 1}:${colNum}`;
    const rawMsg = activeDiag.message || activeDiag.cause || "";

    els.inspectorTitle.textContent =
      list.length > 1
        ? `${activeDiag.symbol || sourceLabel} (${list.findIndex((d) => d.id === activeDiag.id) + 1}/${list.length})`
        : `${kindLabel}: ${activeDiag.symbol || sourceLabel}`;
    setOpenSourceButton(activeDiag.file, activeDiag.line || 1, colNum);

    const hasEnclosingChip = Boolean(activeDiag.origin && activeDiag.origin.chipId);
    const originText = activeDiag.origin
      ? hasEnclosingChip
        ? `${activeDiag.origin.type}: ${activeDiag.origin.name}${activeDiag.origin.line ? ` (L${activeDiag.origin.line})` : ""}`
        : `File anchor (${activeDiag.file}:${activeDiag.line || 1})`
      : activeDiag.file;

    const beginnerIntro =
      originKind === "debugger"
        ? `${sourceLabel.replace(/\s+Debugger$/i, "")} paused here because an exception was raised while debugging:`
        : sev === "warning"
        ? `${sourceLabel} flagged a warning at line ${activeDiag.line || 1}:`
        : `${sourceLabel} reported an error at line ${activeDiag.line || 1}:`;

    let bodyCalloutHtml = "";
    let extraHtml = "";
    if (lvl === "beginner") {
      bodyCalloutHtml = `
        <div class="diag-callout severity-${sev}">
          <div class="callout-head">
            <span class="pill-group">
              <span class="pill ${sev}">${sevLabel}</span>
              <span class="pill source-${originKind}">${escapeHtml(sourceLabel)}</span>
            </span>
            <span class="muted" style="font-size:11px">${escapeHtml(kindLabel)}</span>
          </div>
          <div>${escapeHtml(beginnerIntro)}</div>
          <div class="diag-message-quote">${escapeHtml(rawMsg)}</div>
          <div class="muted"><code>${escapeHtml(locStr)}${activeDiag.endLine ? `-L${activeDiag.endLine}:C${activeDiag.endColumn}` : ""}</code>
            ${activeDiag.code ? ` · Code: ${escapeHtml(activeDiag.code)}` : ""}</div>
        </div>
        <div class="diag-next-check">
          Use <strong>Open Code</strong> above to jump to line ${activeDiag.line || 1}, column ${colNum} in <code>${escapeHtml(activeDiag.file)}</code>.
        </div>
      `;
      extraHtml = `
        <details class="evidence-details">
          <summary>Code details</summary>
          <code>${escapeHtml(locStr)}${activeDiag.code ? ` &middot; code: ${escapeHtml(activeDiag.code)}` : ""}</code>
          <span class="evidence-details-text">Enclosing: ${escapeHtml(originText)}</span>
          ${activeDiag.frameName ? `<span class="evidence-details-text">Frame: ${escapeHtml(activeDiag.frameName)}</span>` : ""}
        </details>
      `;
    } else if (lvl === "developer") {
      bodyCalloutHtml = `
        <div class="diag-callout severity-${sev}">
          <div class="callout-head">
            <span class="pill-group">
              <span class="pill ${sev}">${sevLabel}</span>
              <span class="pill source-${originKind}">${escapeHtml(sourceLabel)}</span>
            </span>
            ${activeDiag.code ? `<code>${escapeHtml(activeDiag.code)}</code>` : `<span class="muted" style="font-size:11px">${escapeHtml(kindLabel)}</span>`}
          </div>
          <div class="diag-message-quote">${escapeHtml(rawMsg)}</div>
        </div>
      `;
      extraHtml = `
        <div class="detail-section">
          <h3>Location &amp; Context</h3>
          <div class="detail-kv"><span>Location</span><code>${escapeHtml(locStr)}${activeDiag.endLine ? `-L${activeDiag.endLine}:C${activeDiag.endColumn}` : ""}</code></div>
          <div class="detail-kv"><span>Source</span><code>${escapeHtml(sourceLabel)} (${originKind})</code></div>
          ${activeDiag.code ? `<div class="detail-kv"><span>Code</span><code>${escapeHtml(activeDiag.code)}</code></div>` : ""}
          <div class="detail-kv"><span>Enclosing</span><code>${escapeHtml(originText)}</code></div>
          ${activeDiag.frameName ? `<div class="detail-kv"><span>Stack Frame</span><code>${escapeHtml(activeDiag.frameName)}</code></div>` : ""}
        </div>
      `;
    } else {
      const rangeStr =
        activeDiag.endLine && (activeDiag.endLine !== activeDiag.line || activeDiag.endColumn !== colNum)
          ? `L${activeDiag.line}:C${colNum}-L${activeDiag.endLine}:C${activeDiag.endColumn}`
          : `L${activeDiag.line}:C${colNum}`;
      bodyCalloutHtml = `
        <div class="diag-callout severity-${sev}">
          <div class="callout-head">
            <span class="pill-group">
              <span class="pill ${sev}">${sevLabel}</span>
              <span class="pill source-${originKind}">${escapeHtml(sourceLabel)}</span>
            </span>
            ${activeDiag.code ? `<code>${escapeHtml(activeDiag.code)}</code>` : ""}
          </div>
          <div class="diag-message-quote">${escapeHtml(rawMsg)}</div>
        </div>
      `;
      extraHtml = `
        <div class="detail-section">
          <h3>Expert Diagnostics</h3>
          <div class="detail-kv"><span>ID</span><code>${escapeHtml(activeDiag.id)}</code></div>
          <div class="detail-kv"><span>Origin Kind</span><code>${escapeHtml(originKind)}${activeDiag.adapterType ? ` (${escapeHtml(activeDiag.adapterType)})` : ""}</code></div>
          <div class="detail-kv"><span>Source</span><code>${escapeHtml(sourceLabel)}</code></div>
          ${activeDiag.code ? `<div class="detail-kv"><span>Code</span><code>${escapeHtml(activeDiag.code)}</code></div>` : ""}
          <div class="detail-kv"><span>Severity</span><code>${escapeHtml(sev)}</code></div>
          <div class="detail-kv"><span>Range</span><code>${escapeHtml(activeDiag.file)} (${escapeHtml(rangeStr)})</code></div>
          <div class="detail-kv"><span>Enclosing Scope</span><code>${escapeHtml(activeDiag.origin?.id || activeDiag.file)} (${escapeHtml(originText)})</code></div>
          ${activeDiag.frameName ? `<div class="detail-kv"><span>Stack Frame</span><code>${escapeHtml(activeDiag.frameName)}</code></div>` : ""}
          <div class="detail-kv"><span>Authority</span><span>${originKind === "debugger" ? "Passive DAP stopped exception event; clears on resume/stop." : "Live VS Code Problems diagnostic publisher; CircuitLens does not run independent bug inference."}</span></div>
        </div>
      `;
    }

    const activeIdxInList = list.findIndex((d) => d.id === activeDiag.id);
    const listSection =
      list.length > 1
        ? `
          <div class="detail-section">
            <div class="trace-toolbar">
              <h3>Issues on this wire (${list.length})</h3>
              <span class="trace-step-btns">
                <button id="btn-wire-diag-prev" type="button" class="btn-mini">&larr; Prev</button>
                <button id="btn-wire-diag-next" type="button" class="btn-mini">Next &rarr;</button>
              </span>
            </div>
            <ul class="diag-list">
              ${list
                .map((d, idx) =>
                  renderDiagListItemHtml(d, {
                    idx,
                    isActive: d.id === activeDiag.id,
                    rowAttr: `data-select-diag="${escapeHtml(d.id)}" tabindex="0"`,
                  })
                )
                .join("")}
            </ul>
          </div>
        `
        : "";

    const zoomFileBtn =
      state.navigation.view === "workspace"
        ? `<button id="btn-diag-zoom-file" type="button" class="btn btn-primary btn-block" style="margin-bottom:10px">Look Inside ${escapeHtml(activeDiag.file)} &rarr;</button>`
        : "";

    els.inspectorBody.innerHTML = `
      <div class="trace-toolbar">
        <button id="btn-diag-all-issues" type="button" class="btn-mini">All Issues (${(state.diagnostics || []).length})</button>
      </div>
      ${bodyCalloutHtml}
      ${zoomFileBtn}
      ${extraHtml}
      ${listSection}
    `;

    document.getElementById("btn-diag-all-issues")?.addEventListener("click", () => renderAllIssuesInspector());
    document.getElementById("btn-diag-zoom-file")?.addEventListener("click", () => {
      state.pendingFocusDiagId = activeDiag.id;
      animatedZoomToFile(activeDiag.file);
    });
    document.getElementById("btn-wire-diag-prev")?.addEventListener("click", () => {
      const prevIdx = (activeIdxInList - 1 + list.length) % list.length;
      inspectDiagnostics(list, list[prevIdx].id);
      updateSelectionClasses();
      updateIssuesNav();
    });
    document.getElementById("btn-wire-diag-next")?.addEventListener("click", () => {
      const nextIdx = (activeIdxInList + 1) % list.length;
      inspectDiagnostics(list, list[nextIdx].id);
      updateSelectionClasses();
      updateIssuesNav();
    });
    els.inspectorBody.querySelectorAll("[data-select-diag]").forEach((row) => {
      const selectRow = (ev) => {
        if (ev.target && ev.target.closest("button")) return;
        inspectDiagnostics(list, row.dataset.selectDiag);
        updateSelectionClasses();
        updateIssuesNav();
      };
      row.addEventListener("click", selectRow);
      row.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          selectRow(ev);
        }
      });
    });
    bindDiagOpenButtons(els.inspectorBody, "diag");
    updateIssuesNav();
  }

  function renderAllIssuesInspector() {
    markInspectorItem("issues");
    const all = state.diagnostics || [];
    state.activeTrace = null;
    clearTraceHighlight();
    state.lastSelectionContext = { type: "diagnostic", mode: "all", diagId: state.activeDiagId };
    els.inspectorTitle.textContent = `Reported Issues (${all.length})`;
    if (all.length === 0) {
      setOpenSourceButton(null, 1, 1);
      els.inspectorBody.innerHTML = `<div class="plain-callout">No VS Code Problems or active debugger exceptions are currently reported for this workspace.<br/><br/><span class="muted">CircuitLens reflects diagnostics published by active VS Code extensions (such as Pylance or C/C++) and stopped debugger exceptions — zero reported issues does not guarantee bug-free code.</span></div>`;
      openInspector();
      return;
    }

    const active = all.find((d) => d.id === state.activeDiagId) || all[0];
    setOpenSourceButton(active.file, active.line || 1, active.column || 1);

    const errCount = all.filter((d) => d.severity !== "warning").length;
    const warnCount = all.length - errCount;
    const dbgCount = all.filter((d) => d.originKind === "debugger").length;
    const countParts = [];
    if (errCount > 0) countParts.push(`${errCount} error${errCount === 1 ? "" : "s"}`);
    if (warnCount > 0) countParts.push(`${warnCount} warning${warnCount === 1 ? "" : "s"}`);
    if (dbgCount > 0) countParts.push(`${dbgCount} from debugger`);

    els.inspectorBody.innerHTML = `
      <div class="plain-callout">
        <strong>${escapeHtml(countParts.join(" · "))}</strong> across mapped workspace files.<br/>
        Select any row to jump to its wire, or click Open Code for exact line and column.
      </div>
      <ul class="diag-list">
        ${all
          .map((d, idx) =>
            renderDiagListItemHtml(d, {
              idx,
              isActive: d.id === state.activeDiagId,
              rowAttr: `data-jump-diag-idx="${idx}" tabindex="0"`,
            })
          )
          .join("")}
      </ul>
    `;

    els.inspectorBody.querySelectorAll("[data-jump-diag-idx]").forEach((row) => {
      const go = (ev) => {
        if (ev.target && ev.target.closest("button")) return;
        jumpToIssueIndex(Number(row.dataset.jumpDiagIdx));
      };
      row.addEventListener("click", go);
      row.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          go(ev);
        }
      });
    });
    bindDiagOpenButtons(els.inspectorBody, "diag");
    openInspector();
  }

  function setOpenSourceButton(filePath, line, column = 1) {
    if (filePath) {
      const targetLine = line || 1;
      const targetCol = column || 1;
      state.openSourceTarget = { filePath, line: targetLine, column: targetCol };
      els.btnOpenSource.classList.remove("hidden");
      const locBadge = targetCol > 1 ? `L${targetLine}:${targetCol}` : `L${targetLine}`;
      els.btnOpenSource.textContent = `Open Code (${locBadge})`;
      els.btnOpenSource.setAttribute("aria-label", `Open Code at ${filePath} line ${targetLine} column ${targetCol}`);
      els.btnOpenSource.setAttribute("title", `Open ${filePath} at line ${targetLine}, column ${targetCol}`);
    } else {
      state.openSourceTarget = null;
      els.btnOpenSource.classList.add("hidden");
      if (typeof els.btnOpenSource.removeAttribute === "function") {
        els.btnOpenSource.removeAttribute("aria-label");
        els.btnOpenSource.removeAttribute("title");
      }
    }
  }

  function renderValuePickerSection(values, title = "Trace a Value") {
    if (!values || values.length === 0) return "";
    const topValues = values.slice(0, 12);
    const chips = topValues
      .map((v) => {
        const meta = v.scope && v.scope !== "<module>" ? `${v.scope} · L${v.line}` : `L${v.line}`;
        return `<button type="button" class="value-chip" data-trace-id="${escapeHtml(v.id)}" title="Trace ${escapeHtml(v.symbol)} (${escapeHtml(meta)})"><span>${escapeHtml(v.symbol)}</span><span class="value-chip-meta">${escapeHtml(meta)}</span></button>`;
      })
      .join("");
    const extraSelect =
      values.length > 12
        ? `<select class="value-picker-select" aria-label="More values to trace">
            <option value="">Choose from all ${values.length} values…</option>
            ${values
              .map(
                (v) =>
                  `<option value="${escapeHtml(v.id)}">${escapeHtml(v.symbol)} (${escapeHtml(v.scope || "module")} · L${v.line})</option>`
              )
              .join("")}
          </select>`
        : "";
    return `
      <div class="detail-section">
        <h3>${escapeHtml(title)} (${values.length})</h3>
        <div class="value-chip-grid">${chips}</div>
        ${extraSelect}
      </div>
    `;
  }

  function wireValuePickerHandlers(container) {
    if (!container) return;
    container.querySelectorAll("[data-trace-id]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        startValueTrace(btn.dataset.traceId, { pushHistory: true });
      });
    });
    const sel = container.querySelector(".value-picker-select");
    if (sel) {
      sel.addEventListener("change", (ev) => {
        if (ev.target.value) {
          startValueTrace(ev.target.value, { pushHistory: true });
        }
      });
    }
  }

  function startValueTrace(nodeId, opts = {}) {
    if (!state.dfIndex || !nodeId) return;
    const result = dfApi.traceValue(state.dfIndex, nodeId, { direction: "both" });
    if (!result || !result.startNode) return;

    if (opts.pushHistory) {
      if (state.activeTrace && state.activeTrace.nodeId !== nodeId) {
        state.traceHistory.push({
          type: "trace",
          nodeId: state.activeTrace.nodeId,
          direction: state.activeTrace.direction,
        });
      } else if (!state.activeTrace && state.lastSelectionContext) {
        state.traceHistory.push(state.lastSelectionContext);
      }
    }

    state.activeTrace = {
      nodeId,
      result,
      direction: opts.direction || "both",
      activeStepIndex: -1,
      showAllBack: false,
      showAllFwd: false,
    };

    openInspector();
    renderValueTraceInspector();
    applyTraceHighlight();

    if (opts.focusLocation) {
      focusTraceLocation(result.startNode, { jumpIntoFile: false });
    }
  }

  function focusTraceLocation(node, options = {}) {
    if (!node) return;
    if (state.navigation.view === "workspace") {
      if (options.jumpIntoFile) {
        state.preserveTraceOnNav = true;
        state.pendingFocusNodeId = node.scopeId || null;
        animatedZoomToFile(node.file);
        return;
      }
      if (state.currentPositions.has(node.file)) {
        centerOnNode(node.file, 0.9);
      }
    } else if (state.navigation.view === "file") {
      if (state.navigation.activeFileId === node.file) {
        if (node.scopeId && state.currentPositions.has(node.scopeId)) {
          centerOnNode(node.scopeId, 0.9);
        }
      } else if (options.jumpIntoFile) {
        state.preserveTraceOnNav = true;
        state.pendingFocusNodeId = node.scopeId || null;
        animatedZoomToFile(node.file);
      }
    }
  }

  function goBackFromTrace() {
    const prev = state.traceHistory.pop();
    if (!prev) {
      state.activeTrace = null;
      clearTraceHighlight();
      closeInspector();
      return;
    }
    if (prev.type === "trace") {
      startValueTrace(prev.nodeId, { direction: prev.direction, pushHistory: false });
      return;
    }
    state.activeTrace = null;
    clearTraceHighlight();
    if (prev.type === "file") {
      const file = (state.graph.files || []).find((f) => f.id === prev.fileId);
      if (file) {
        if (state.navigation.view !== "workspace") {
          state.pendingFocusFileId = file.id;
          animatedZoomOutToWorkspace();
        } else {
          state.selectedId = file.id;
          inspectFileNode(file, fileRoleInfo(file, state.graph.workspaceEdges || []));
          updateSelectionClasses();
        }
        return;
      }
    }
    if (prev.type === "node") {
      const file = (state.graph.files || []).find((f) => f.id === prev.fileId);
      if (file) {
        const allNodes = [
          ...(file.internal?.inputs || []),
          ...(file.internal?.components || []),
          ...(file.internal?.outputs || []),
        ];
        const targetNode = allNodes.find((n) => n.id === prev.nodeId);
        if (targetNode) {
          state.selectedId = targetNode.id;
          inspectInternalNode(file, targetNode);
          updateSelectionClasses();
          return;
        }
      }
    }
    closeInspector();
  }

  function buildOrderedTraceSteps(traceState) {
    const res = traceState.result;
    const back = res.backward.slice().reverse().map((s) => ({ dir: "backward", step: s, node: s.node }));
    const fwd = res.forward.map((s) => ({ dir: "forward", step: s, node: s.node }));
    if (traceState.direction === "backward") {
      return [...back, { dir: "origin", step: null, node: res.startNode }];
    }
    if (traceState.direction === "forward") {
      return [{ dir: "origin", step: null, node: res.startNode }, ...fwd];
    }
    return [...back, { dir: "origin", step: null, node: res.startNode }, ...fwd];
  }

  function renderValueTraceInspector() {
    const t = state.activeTrace;
    if (!t || !t.result || !t.result.startNode) return;
    const res = t.result;
    const start = res.startNode;
    const ordered = buildOrderedTraceSteps(t);
    const activeEntry =
      t.activeStepIndex >= 0 && t.activeStepIndex < ordered.length
        ? ordered[t.activeStepIndex]
        : { dir: "origin", step: null, node: start };
    const activeNode = activeEntry.node;

    const lvl = state.experienceLevel;
    markInspectorItem(`trace:${start.id}`);
    els.inspectorTitle.textContent = lvl === "beginner" ? `Following: ${presApi.formatReadableName(start.symbol)}` : `Trace: ${start.symbol}`;
    setOpenSourceButton(activeNode.file, activeNode.line);

    const warnings = [];
    if (res.recursionDetected) {
      warnings.push(
        lvl === "beginner"
          ? "This path loops back onto itself (recursion), so CircuitLens stopped following the loop once."
          : "Recursive call cycle detected; stopped revisiting active call site."
      );
    }
    if (res.truncated && res.truncationReason) {
      warnings.push(res.truncationReason);
    }
    if (res.boundaries && res.boundaries.length > 0) {
      const sampleB = res.boundaries
        .slice(0, 3)
        .map((b) => `${b.symbol} (${b.file}:${b.line}, ${b.certainty})`)
        .join("; ");
      warnings.push(
        lvl === "beginner"
          ? `Includes ${res.boundaries.length} step(s) that depend on runtime choices or conditional branches.`
          : `Partial / conditional boundaries (${res.boundaries.length}): ${sampleB}${res.boundaries.length > 3 ? "…" : ""}`
      );
    }

    const warningHtml =
      warnings.length > 0
        ? `<div class="trace-warning-box" role="status"><strong>${lvl === "beginner" ? "Heads up:" : "Static Analysis Boundary:"}</strong><br/>${warnings.map(escapeHtml).join("<br/>")}</div>`
        : "";

    const renderStepList = (items, mode, showAllFlag) => {
      if (items.length === 0) {
        return `<p class="muted">${
          mode === "backward"
            ? lvl === "beginner"
              ? "Starts right here — no earlier source found in the scanned files."
              : "No earlier static source found in scanned files (originates here)."
            : lvl === "beginner"
            ? "Nothing else in the scanned files uses this after here."
            : "No downstream static consumers found in scanned files."
        }</p>`;
      }
      const cap = 30;
      const visible = showAllFlag ? items : items.slice(0, cap);
      const cards = visible
        .map((s) => {
          const n = s.node;
          const cert = s.edge.certainty || "direct";
          const boundaryClass =
            cert === "dynamic" ? " boundary-dynamic" : cert === "unknown" || cert === "possible" ? " boundary-unknown" : "";
          const isActive = activeEntry.step === s;
          const orderedIdx = ordered.findIndex((o) => o.step === s);
          const certBadge =
            cert !== "direct" && lvl !== "beginner"
              ? `<span class="pill ${escapeHtml(cert)}">${escapeHtml(cert)}</span>`
              : cert !== "direct" && lvl === "beginner"
              ? `<span class="pill ${escapeHtml(cert)}">${escapeHtml(cert === "possible" ? "conditional" : cert)}</span>`
              : "";
          const inOtherFile = state.navigation.view !== "file" || state.navigation.activeFileId !== n.file;
          const stepDesc = dfApi.describeTraceStep ? dfApi.describeTraceStep(s, mode, lvl) : s.summary;
          const displaySymbol =
            lvl === "beginner"
              ? n.symbol === "<return>"
                ? `returned from ${presApi.formatReadableName(n.scope)}`
                : presApi.formatReadableName(n.symbol)
              : n.symbol;
          const evidenceMeta =
            lvl === "beginner"
              ? `<details class="evidence-details"><summary>Code &amp; line</summary><code>${escapeHtml(n.symbol)} in ${escapeHtml(n.file)}:${n.line}</code></details>`
              : "";
          return `
            <li class="trace-step-card${boundaryClass}${isActive ? " active" : ""}" data-ordered-idx="${orderedIdx}">
              <div class="trace-step-top">
                <span class="trace-step-symbol">${mode === "backward" ? "&larr;" : "&rarr;"} ${escapeHtml(displaySymbol)}</span>
                ${certBadge}
              </div>
              <div class="trace-step-desc">${escapeHtml(stepDesc)}${evidenceMeta}</div>
              <div class="trace-step-footer">
                <span class="trace-step-loc">${escapeHtml(n.file)}:${n.line}</span>
                <span class="trace-step-btns">
                  <button type="button" class="btn-mini accent" data-trace-open-file="${escapeHtml(n.file)}" data-trace-open-line="${n.line}">Open Code</button>
                  ${inOtherFile ? `<button type="button" class="btn-mini" data-trace-zoom-file="${escapeHtml(n.file)}" data-trace-scope-id="${escapeHtml(n.scopeId || "")}">Inspect</button>` : ""}
                </span>
              </div>
            </li>
          `;
        })
        .join("");

      const moreBtn =
        !showAllFlag && items.length > cap
          ? `<button type="button" class="btn btn-block" data-trace-show-all="${mode}">Show all ${items.length} steps</button>`
          : "";

      return `<ul class="trace-step-list">${cards}</ul>${moreBtn}`;
    };

    const showBack = t.direction === "both" || t.direction === "backward";
    const showFwd = t.direction === "both" || t.direction === "forward";
    const stepPos = t.activeStepIndex >= 0 ? t.activeStepIndex + 1 : ordered.findIndex((o) => o.dir === "origin") + 1;
    const backHeading = lvl === "beginner" ? "Where This Comes From" : lvl === "expert" ? "Backward Data-Flow Edges" : "Where It Comes From";
    const fwdHeading = lvl === "beginner" ? "Where This Goes Next" : lvl === "expert" ? "Forward Data-Flow Edges" : "Where It Goes";

    els.inspectorBody.innerHTML = `
      <div class="trace-toolbar">
        <button id="btn-trace-back" type="button" class="btn-mini">&larr; Back</button>
        <button id="btn-trace-clear" type="button" class="btn-mini">Clear Trace</button>
      </div>
      <div class="plain-callout">
        <strong>${escapeHtml(lvl === "beginner" ? presApi.formatReadableName(start.symbol) : start.symbol)}</strong>
        ${lvl !== "beginner" ? `<span class="pill ${escapeHtml(start.certainty || "direct")}">${escapeHtml(start.kind)}</span>` : ""}<br/>
        <code>${escapeHtml(start.file)}:${start.line}</code> &middot; ${escapeHtml(lvl === "beginner" ? presApi.formatReadableName(start.scope) : start.scope)}
      </div>
      ${warningHtml}
      <div class="trace-direction-tabs" role="tablist" aria-label="Trace direction">
        <button type="button" class="trace-tab${t.direction === "both" ? " active" : ""}" data-trace-dir="both">Both</button>
        <button type="button" class="trace-tab${t.direction === "backward" ? " active" : ""}" data-trace-dir="backward">&larr; Source (${res.backward.length})</button>
        <button type="button" class="trace-tab${t.direction === "forward" ? " active" : ""}" data-trace-dir="forward">Consumers (${res.forward.length}) &rarr;</button>
      </div>
      <div class="trace-step-controls">
        <button id="btn-trace-step-prev" type="button" class="btn-mini">&larr; Prev</button>
        <span class="trace-step-readout">Step ${stepPos} / ${ordered.length}</span>
        <button id="btn-trace-step-next" type="button" class="btn-mini">Next &rarr;</button>
      </div>
      ${showBack ? `<div class="detail-section"><h3>${backHeading} (${res.backward.length})</h3>${renderStepList(res.backward, "backward", t.showAllBack)}</div>` : ""}
      ${showFwd ? `<div class="detail-section"><h3>${fwdHeading} (${res.forward.length})</h3>${renderStepList(res.forward, "forward", t.showAllFwd)}</div>` : ""}
    `;

    document.getElementById("btn-trace-back")?.addEventListener("click", goBackFromTrace);
    document.getElementById("btn-trace-clear")?.addEventListener("click", () => {
      state.activeTrace = null;
      state.traceHistory = [];
      clearTraceHighlight();
      closeInspector();
    });

    els.inspectorBody.querySelectorAll("[data-trace-dir]").forEach((btn) => {
      btn.addEventListener("click", () => {
        t.direction = btn.dataset.traceDir;
        t.activeStepIndex = -1;
        renderValueTraceInspector();
      });
    });

    document.getElementById("btn-trace-step-prev")?.addEventListener("click", () => {
      const cur = t.activeStepIndex >= 0 ? t.activeStepIndex : ordered.findIndex((o) => o.dir === "origin");
      if (cur > 0) {
        t.activeStepIndex = cur - 1;
        focusTraceLocation(ordered[t.activeStepIndex].node, { jumpIntoFile: false });
        renderValueTraceInspector();
      }
    });

    document.getElementById("btn-trace-step-next")?.addEventListener("click", () => {
      const cur = t.activeStepIndex >= 0 ? t.activeStepIndex : ordered.findIndex((o) => o.dir === "origin");
      if (cur < ordered.length - 1) {
        t.activeStepIndex = cur + 1;
        focusTraceLocation(ordered[t.activeStepIndex].node, { jumpIntoFile: false });
        renderValueTraceInspector();
      }
    });

    els.inspectorBody.querySelectorAll("[data-ordered-idx]").forEach((card) => {
      card.addEventListener("click", (ev) => {
        if (ev.target.closest("button")) return;
        const idx = Number(card.dataset.orderedIdx);
        if (Number.isInteger(idx) && idx >= 0 && idx < ordered.length) {
          t.activeStepIndex = idx;
          focusTraceLocation(ordered[idx].node, { jumpIntoFile: false });
          renderValueTraceInspector();
        }
      });
    });

    els.inspectorBody.querySelectorAll("[data-trace-open-file]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        post({
          type: "openSource",
          filePath: btn.dataset.traceOpenFile,
          line: Number(btn.dataset.traceOpenLine) || 1,
        });
      });
    });

    els.inspectorBody.querySelectorAll("[data-trace-zoom-file]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const fileId = btn.dataset.traceZoomFile;
        const scopeId = btn.dataset.traceScopeId || null;
        focusTraceLocation({ file: fileId, scopeId }, { jumpIntoFile: true });
      });
    });

    els.inspectorBody.querySelectorAll("[data-trace-show-all]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.traceShowAll === "backward") t.showAllBack = true;
        else t.showAllFwd = true;
        renderValueTraceInspector();
      });
    });
  }

  function inspectFileNode(file, role = null) {
    state.activeTrace = null;
    clearTraceHighlight();
    state.lastSelectionContext = { type: "file", fileId: file.id };
    markInspectorItem(`file:${file.id}`);
    const lvl = state.experienceLevel;
    els.inspectorTitle.textContent = file.name;
    setOpenSourceButton(file.opaqueResource ? null : file.path, 1);
    if (file.opaqueResource) {
      const links = state.sharedIndex?.inEdgesByFile.get(file.id) || [];
      els.inspectorBody.innerHTML = `<div class="plain-callout"><strong>${escapeHtml(file.path)}</strong><br/>Workspace resource reference. This endpoint has no code view.</div>
        <div class="detail-section"><h3>References</h3><ul class="detail-list">${links.map((link, i) =>
          `<li><button type="button" class="btn-mini" data-resource-edge="${i}">${escapeHtml(link.source)}</button></li>`).join("")}</ul></div>`;
      els.inspectorBody.querySelectorAll("[data-resource-edge]").forEach(btn => {
        btn.addEventListener("click", () => inspectWorkspaceEdge(links[Number(btn.dataset.resourceEdge)]));
      });
      return;
    }
    const m = file.metrics || {};
    const incomingEdges = state.sharedIndex?.inEdgesByFile.get(file.id) || [];
    const outgoingEdges = state.sharedIndex?.outEdgesByFile.get(file.id) || [];
    function connectionList(edges, incomingDirection) {
      const rows = relations.bundleWorkspaceEdges(edges);
      return rows.length ? `<ul class="detail-list connection-list">${rows.map(edge => {
        const other = incomingDirection ? edge.source : edge.target;
        return `<li><button type="button" class="btn-mini" data-related-file="${escapeHtml(other)}">${escapeHtml(other)}</button>
          <span class="muted">${escapeHtml(relations.relationLabel(edge))}</span></li>`;
      }).join("")}</ul>` : '<p class="muted">No mapped connections.</p>';
    }
    const connectionsHtml = `<div class="detail-section"><h3>Incoming</h3>${connectionList(incomingEdges, true)}
      <h3>Outgoing</h3>${connectionList(outgoingEdges, false)}</div>`;
    const callables = file.callables || [];
    let plainDesc;
    if (lvl === "beginner") {
      if (file.parseError) {
        plainDesc = `Has a syntax error at line ${file.parseError.line}, so CircuitLens could not read inside it yet.`;
      } else if (file.language === "html") {
        plainDesc = `HTML page with ${m.elements || 0} element(s), ${m.stylesheets || 0} linked stylesheet(s), and ${m.matchedSelectors || 0} proven style match(es).`;
      } else if (file.language === "css") {
        plainDesc = `CSS stylesheet with ${m.rules || 0} rule(s)${(m.linkedByHtml || 0) > 0 ? ` styling ${m.linkedByHtml} linked HTML page(s)` : " (not linked by any scanned HTML page)"}.`;
      } else if ((file.lineCount || 0) === 0 || (m.classes === 0 && m.functions === 0 && m.imports === 0)) {
        plainDesc = "Empty or definitions-free file.";
      } else {
        const parts = [];
        const fnCount = m.functions || 0;
        const clsCount = m.classes || 0;
        const impCount = m.imports || 0;
        if (fnCount > 0) parts.push(`${fnCount} ${fnCount === 1 ? "helper" : "helpers"}`);
        if (clsCount > 0) parts.push(`${clsCount} ${clsCount === 1 ? "group" : "groups"}`);
        const defText = parts.length > 0 ? `Defines ${parts.join(" and ")}` : "Contains module code";
        const impText = impCount > 0 ? `, using ${impCount} outside ${impCount === 1 ? "import" : "imports"}` : "";
        plainDesc = `${defText}${impText}.`;
      }
    } else if (lvl === "expert") {
      plainDesc = file.language === "html"
        ? `html=${file.path} · els=${m.elements || 0}, styleBlocks=${m.styleBlocks || 0}, inlineStyles=${m.inlineStyles || 0}, stylesheets=${m.stylesheets || 0}, matches=${m.matchedSelectors || 0}, templateEls=${m.templateElements || 0}`
        : file.language === "css"
        ? `css=${file.path} · rules=${m.rules || 0}, atRules=${m.atRules || 0}, imports=${m.imports || 0}, linkedHtml=${m.linkedByHtml || 0}, matchedEls=${m.matchedElements || 0}`
        : `module=${file.module || file.name} · entry=${file.entryInfo?.kind || "library"} · classes=${m.classes || 0}, fns=${m.functions || 0}, imports=${m.imports || 0}, unres=${(m.unresolvedRefs || 0) + (m.unresolvedImports || 0)}, dyn=${m.dynamicRefs || 0}`;
    } else {
      plainDesc = file.docstring || (role ? role.desc : file.language === "cpp" ? "C++ file in this workspace." : file.language === "java" ? "Java source file in this workspace." : file.language === "typescript" ? "TypeScript module in this workspace." : file.language === "javascript" ? "JavaScript module in this workspace." : file.language === "html" ? "HTML file in this workspace." : file.language === "css" ? "CSS stylesheet in this workspace." : "Python module in this workspace.");
    }
    const fileValues = state.dfIndex ? (state.dfIndex.valuesByFile.get(file.id) || []) : [];
    const fileDiags = Array.isArray(file.diagnostics) ? file.diagnostics : [];
    const isWeb = file.language === "html" || file.language === "css";

    const callableRows = callables.slice(0, 14).map((c) => {
      const label = isWeb ? c.qualname : lvl === "beginner" ? presApi.formatReadableName(c.qualname) : `${c.qualname}()`;
      return `
        <li class="method-row">
          <span class="method-row-label" title="${escapeHtml(c.qualname)} · L${c.line}">${escapeHtml(label)} · L${c.line}</span>
          <span class="method-row-actions">
            <button type="button" class="btn-mini" data-inspect-callable="${escapeHtml(c.id)}">Inspect</button>
          </span>
        </li>
      `;
    }).join("");

    const diagSection =
      fileDiags.length > 0
        ? `<div class="detail-section">
            <h3>Errors &amp; Warnings (${fileDiags.length})</h3>
            <button id="btn-file-inspect-diags" type="button" class="btn btn-block" style="margin-bottom:6px;border-color:var(--wire-broken);color:var(--error-text)">Inspect ${fileDiags.length} Issue${fileDiags.length === 1 ? "" : "s"}</button>
          </div>`
        : "";

    const webMeta = file.webMeta || {};
    const webNoticeLines = [];
    if (file.language === "css" && (m.linkedByHtml || 0) === 0) {
      webNoticeLines.push("Not linked by any scanned HTML file — no global class/id matches guessed.");
    }
    if (Array.isArray(webMeta.importCycles) && webMeta.importCycles.length > 0) {
      webNoticeLines.push(
        file.language === "html"
          ? "CSS @import cycle detected from this page; cycle traversal stopped."
          : "CSS @import cycle involves this stylesheet; cycle traversal stopped."
      );
    }
    if (webMeta.expandedOnDemand && !webMeta.elementsCapped && !webMeta.rulesCapped) {
      webNoticeLines.push(
        file.language === "html"
          ? `Expanded detail loaded (${m.elements || 0} elements, limit 12,000).`
          : `Expanded detail loaded (${m.rules || 0} rules, limit 12,000).`
      );
    }
    if (Array.isArray(webMeta.unavailableStylesheets) && webMeta.unavailableStylesheets.length > 0) {
      webNoticeLines.push(`${webMeta.unavailableStylesheets.length} stylesheet ref(s) external/missing/dynamic (not statically resolved).`);
    }
    if (webMeta.elementsCapped) {
      const seenText = webMeta.totalSeen ? ` of ${webMeta.totalSeen}` : "";
      const lineText = webMeta.truncatedAtLine ? ` (stopped at L${webMeta.truncatedAtLine})` : "";
      webNoticeLines.push(`HTML element parse cap: ${webMeta.totalParsed || m.elements || 0}${seenText} elements parsed (limit ${webMeta.parseCapLimit || 4000})${lineText}.`);
    }
    if (webMeta.rulesCapped) {
      const seenText = webMeta.totalSeen ? ` of ${webMeta.totalSeen}` : "";
      const lineText = webMeta.truncatedAtLine ? ` (stopped at L${webMeta.truncatedAtLine})` : "";
      webNoticeLines.push(`CSS rule parse cap: ${webMeta.totalParsed || m.rules || 0}${seenText} rules parsed (limit ${webMeta.parseCapLimit || 3000})${lineText}.`);
    }
    if (webMeta.edgesCapped) {
      webNoticeLines.push("Internal style wire limit reached — remaining selector matches are visible in element/rule inspectors.");
    }
    if (webMeta.selectorCoverage && Number.isFinite(webMeta.selectorCoverage.totalRules) && webMeta.selectorCoverage.totalRules > 0) {
      const sc = webMeta.selectorCoverage;
      const pct = sc.coverageRatio !== null ? ` (${Math.round(sc.coverageRatio * 100)}%)` : "";
      webNoticeLines.push(`Selector coverage: ${sc.matchedRules}/${sc.totalRules} rules matched in linked HTML${pct}${sc.providerSymbols ? ` · ${sc.providerSymbols} VS Code symbols` : ""}.`);
    }
    if (webMeta.resourceCoverage && webMeta.resourceCoverage.total > 0) {
      const rc = webMeta.resourceCoverage;
      webNoticeLines.push(`Local resources: ${rc.resolvedLocal} verified, ${rc.missingLocal} missing, ${rc.external} external${rc.providerLinks ? ` (${rc.providerLinks} VS Code links)` : ""}.`);
    }
    const isExpandingFile = state.pendingExpandFiles.has(file.id);
    const webCapActionsHtml = (webMeta.elementsCapped || webMeta.rulesCapped)
      ? `<div class="inspector-action-row" style="margin-top:6px">
          <button id="btn-web-expand-detail" type="button" class="btn btn-mini accent"${isExpandingFile ? " disabled" : ""}>${isExpandingFile ? "Loading…" : "Load More Detail (up to 12k)"}</button>
          ${webMeta.truncatedAtLine ? `<button id="btn-web-open-cap-line" type="button" class="btn btn-mini">Open at L${webMeta.truncatedAtLine}</button>` : ""}
        </div>
        <div id="web-expand-status" class="muted" style="margin-top:4px;font-size:11px">${isExpandingFile ? "Loading expanded detail…" : ""}</div>`
      : "";
    const webNoticeHtml = webNoticeLines.length > 0
      ? `<div class="detail-section"><h3>Static Web Scope</h3><ul class="detail-list">${webNoticeLines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>${webCapActionsHtml}</div>`
      : "";

    const fileLangInfo = fileLanguageBadgeInfo(file);
    const listTitle = file.language === "html"
      ? `HTML Elements &amp; Styles (${callables.length})`
      : file.language === "css"
      ? `CSS Rules (${callables.length})`
      : `Functions &amp; Methods (${callables.length})`;
    const summaryRows = isWeb
      ? file.language === "html"
        ? `<div class="detail-kv"><span>Elements / &lt;style&gt;</span><span>${m.elements || 0} / ${m.styleBlocks || 0}</span></div>
           <div class="detail-kv"><span>Stylesheets / Nav</span><span>${m.stylesheets || 0} / ${m.navLinks || 0}</span></div>
           <div class="detail-kv"><span>Proven CSS Matches</span><span>${m.matchedSelectors || 0}</span></div>`
        : `<div class="detail-kv"><span>Rules / At-Rules</span><span>${m.rules || 0} / ${m.atRules || 0}</span></div>
           <div class="detail-kv"><span>@import / Linked HTML</span><span>${m.imports || 0} / ${m.linkedByHtml || 0}</span></div>
           <div class="detail-kv"><span>Proven Element Matches</span><span>${m.matchedElements || 0}</span></div>`
      : `<div class="detail-kv"><span>Classes / Functions</span><span>${m.classes || 0} / ${m.functions || 0}</span></div>`;
    // Web pages usually have none of these, so they list them only when there is something to explain.
    const hasUnconfirmed = m.unresolvedRefs || m.unresolvedImports || m.dynamicRefs || file.unknownCalls?.length;
    const unconfirmedRows = !isWeb || hasUnconfirmed
      ? `<div class="detail-kv"><span>Unresolved refs + imports</span><span>${m.unresolvedRefs || 0} + ${m.unresolvedImports || 0}</span></div>
         <div class="detail-kv"><span>Dynamic refs</span><span>${m.dynamicRefs || 0}</span></div>
         ${Array.isArray(file.unknownCalls) ? `<div class="detail-kv"><span>Unknown call sites (?)</span><span>${file.unknownCalls.length}</span></div>` : ""}
         <p class="muted detail-note">${UNRESOLVED_NOTE}</p>`
      : "";

    els.inspectorBody.innerHTML = `
      <div class="plain-callout">
        <strong>${escapeHtml(file.path)}</strong><br/>
        ${escapeHtml(plainDesc)}
      </div>
      <div class="inspector-action-row">
        <button id="btn-inspect-zoom" class="btn btn-primary" type="button">Look Inside &rarr;</button>
      </div>
      ${connectionsHtml}
      ${nativePanelHtml("file:" + file.id, {fileId:file.id})}
      ${diagSection}
      ${webNoticeHtml}
      ${callableRows ? `<div class="detail-section"><h3>${listTitle}</h3><ul class="detail-list">${callableRows}</ul></div>` : ""}
      ${renderValuePickerSection(fileValues, "Trace a Value")}
      <div class="detail-section">
        <h3>Summary</h3>
        <div class="detail-kv"><span>Language</span><span>${escapeHtml(fileLangInfo.fullName)}</span></div>
        <div class="detail-kv"><span>Path</span><code>${escapeHtml(file.path)}</code></div>
        <div class="detail-kv"><span>Lines</span><span>${file.lineCount || 0}</span></div>
        ${summaryRows}
        ${unconfirmedRows}
      </div>
      ${file.parseError ? `<div class="detail-section"><h3>Parse Error</h3><p class="text-danger">Line ${file.parseError.line}: ${escapeHtml(file.parseError.message)}</p></div>` : ""}
    `;
    document.getElementById("btn-file-inspect-diags")?.addEventListener("click", () => {
      inspectDiagnostics(fileDiags, fileDiags[0].id);
      updateSelectionClasses();
    });
    document.getElementById("btn-inspect-zoom")?.addEventListener("click", () => animatedZoomToFile(file.id));
    els.inspectorBody.querySelectorAll("[data-related-file]").forEach(btn => {
      btn.addEventListener("click", () => inspectRelatedFile(btn.dataset.relatedFile));
    });
    document.getElementById("btn-web-expand-detail")?.addEventListener("click", (ev) => {
      const btn = ev.currentTarget;
      state.limitsReqSeq += 1;
      state.pendingExpandFiles.set(file.id, {
        seq: state.limitsReqSeq,
        scanGen: state.scanGeneration,
        source: "inspector",
      });
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Loading…";
      }
      const statusEl = document.getElementById("web-expand-status");
      if (statusEl) {
        statusEl.className = "muted";
        statusEl.textContent = "Loading expanded detail (up to 12,000 items)…";
      }
      post({ type: "requestExpandedFileDetail", fileId: file.id, requestId: state.limitsReqSeq });
    });
    document.getElementById("btn-web-open-cap-line")?.addEventListener("click", () => {
      post({ type: "openSource", filePath: file.path, line: webMeta.truncatedAtLine || 1, column: 1 });
    });
    els.inspectorBody.querySelectorAll("[data-inspect-callable]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const c = (file.callables || []).find((x) => x.id === btn.dataset.inspectCallable);
        if (c) inspectCallable(file, c);
      });
    });
    wireValuePickerHandlers(els.inspectorBody);
  }

  function renderWebCallableInspectorContent(file, callable) {
    const wd = callable.webDetails || {};

    if (callable.kind === "html_element") {
      const matched = Array.isArray(wd.matchedRules) ? wd.matchedRules : [];
      const inlineSt = wd.inlineStyle;
      const classesText = Array.isArray(wd.classes) && wd.classes.length > 0 ? wd.classes.map((c) => `.${c}`).join(" ") : "none";
      const matchHtml = matched.length > 0
        ? `<ol class="callable-step-list">${matched
            .map((mr, idx) => {
              const spec = Array.isArray(mr.specificity) ? `(${mr.specificity.join(",")})` : "";
              const caveatsText = Array.isArray(mr.caveats) && mr.caveats.length > 0 ? mr.caveats.join("; ") : "";
              return `<li class="callable-step-item">
                <div class="callable-step-head">
                  <span class="callable-step-num">#${idx + 1} · ${escapeHtml(mr.certainty)} ${escapeHtml(spec)}</span>
                  <button type="button" class="btn-mini accent" data-open-target-file="${escapeHtml(mr.sourceFile)}" data-open-target-line="${mr.line || 1}" data-open-target-col="${mr.column || 1}">${escapeHtml(mr.sourceFile)}:L${mr.line || 1}:${mr.column || 1}</button>
                </div>
                <div><code>${escapeHtml(mr.selector)}</code></div>
                ${mr.declPreview ? `<div class="muted" style="font-size:11px;margin-top:2px">${escapeHtml(mr.declPreview)}</div>` : ""}
                ${caveatsText ? `<div class="muted" style="font-size:11px;margin-top:2px">Note: ${escapeHtml(caveatsText)}</div>` : ""}
              </li>`;
            })
            .join("")}</ol>`
        : `<p class="muted">No reachable CSS rules matched this element statically${(file.webMeta?.unavailableStylesheets || []).length > 0 ? " (external/missing stylesheet(s) not scanned)" : ""}.</p>`;

      const inlineHtml = inlineSt
        ? `<div class="detail-section">
            <h3>Inline Style</h3>
            <div class="detail-kv">
              <code>${escapeHtml(inlineSt.text)}</code>
              <button type="button" class="btn-mini accent" data-open-target-file="${escapeHtml(file.path)}" data-open-target-line="${inlineSt.line || callable.line}" data-open-target-col="${inlineSt.column || 1}">L${inlineSt.line || callable.line}:${inlineSt.column || 1}</button>
            </div>
            ${inlineSt.hasTemplate ? `<p class="muted">Contains dynamic template expression(s).</p>` : ""}
          </div>`
        : "";

      const templateNote = wd.hasTemplateAttr
        ? `<div class="detail-section"><p class="muted">Template attributes detected on this element — runtime classes or attributes may differ.</p></div>`
        : "";

      return `
        <div class="plain-callout">
          <strong>${escapeHtml(callable.name)}</strong><br/>
          Tag <code>&lt;${escapeHtml(wd.tag || "el")}&gt;</code> · id: <code>${escapeHtml(wd.idAttr || "none")}</code> · classes: <code>${escapeHtml(classesText)}</code>
        </div>
          ${templateNote}
        ${inlineHtml}
        <div class="detail-section">
          <h3>Matched Reachable CSS Selectors (${matched.length})</h3>
          ${matchHtml}
        </div>
      `;
    }

    if (callable.kind === "style_block") {
      const rules = Array.isArray(wd.rules) ? wd.rules : [];
      const rulesHtml = rules.length > 0
        ? `<ol class="callable-step-list">${rules
            .map((r) => `<li class="callable-step-item">
              <div class="callable-step-head">
                <span class="callable-step-num">${escapeHtml(r.selectorText)}</span>
                <button type="button" class="btn-mini accent" data-open-target-file="${escapeHtml(file.path)}" data-open-target-line="${r.line || callable.line}" data-open-target-col="${r.column || 1}">L${r.line || callable.line}:${r.column || 1}</button>
              </div>
              <div class="muted">${(r.matchedElements || []).length} matched element(s)</div>
            </li>`)
            .join("")}</ol>`
        : `<p class="muted">No CSS rules inside this &lt;style&gt; block.</p>`;
      return `
        <div class="plain-callout">
          <strong>${escapeHtml(callable.name)}</strong><br/>
          ${escapeHtml(callable.signature || "")}
        </div>
          <div class="detail-section">
          <h3>Embedded Rules (${rules.length})</h3>
          ${rulesHtml}
        </div>
      `;
    }

    // CSS rule
    const matchedEls = Array.isArray(wd.matchedElements) ? wd.matchedElements : [];
    const decls = Array.isArray(wd.declarations) ? wd.declarations : [];
    const atCtx = Array.isArray(wd.atRuleContext) && wd.atRuleContext.length > 0 ? wd.atRuleContext.join(" → ") : "";
    const specText = Array.isArray(wd.specificity) ? `(${wd.specificity.join(",")})` : "(0,0,0)";
    const declHtml = decls.length > 0
      ? `<ul class="detail-list">${decls.map((d) => `<li><code>${escapeHtml(d.prop)}: ${escapeHtml(d.value)}${d.important ? " !important" : ""}</code></li>`).join("")}</ul>`
      : `<p class="muted">No declarations parsed.</p>`;
    const matchedHtml = matchedEls.length > 0
      ? `<ol class="callable-step-list">${matchedEls
          .map((me, idx) => {
            const caveatsText = Array.isArray(me.caveats) && me.caveats.length > 0 ? me.caveats.join("; ") : "";
            return `<li class="callable-step-item">
              <div class="callable-step-head">
                <span class="callable-step-num">#${idx + 1} · ${escapeHtml(me.certainty)}</span>
                <button type="button" class="btn-mini accent" data-open-target-file="${escapeHtml(me.htmlFile)}" data-open-target-line="${me.line || 1}" data-open-target-col="${me.column || 1}">${escapeHtml(me.htmlFile)}:L${me.line || 1}:${me.column || 1}</button>
              </div>
              <div><code>&lt;${escapeHtml(me.elementLabel)}&gt;</code></div>
              ${caveatsText ? `<div class="muted" style="font-size:11px;margin-top:2px">Note: ${escapeHtml(caveatsText)}</div>` : ""}
            </li>`;
          })
          .join("")}</ol>`
      : `<p class="muted">${(wd.linkedHtmlCount || 0) === 0 ? "Not linked by any scanned HTML file — no global HTML class/name matches guessed." : "No matching elements found in linked HTML files."}</p>`;

    return `
      <div class="plain-callout">
        <strong>${escapeHtml(wd.selectorText || callable.name)}</strong><br/>
        Specificity ${escapeHtml(specText)}${atCtx ? ` · Inside ${escapeHtml(atCtx)}` : ""}
      </div>
      <div class="detail-section">
        <h3>Matched HTML Elements (${matchedEls.length})</h3>
        ${matchedHtml}
      </div>
      <div class="detail-section">
        <h3>Declarations (${decls.length})</h3>
        ${declHtml}
      </div>
    `;
  }

  const nativePanels = new Map();
  const nativeTargets = new Map();
  let nativeRequestId = 0;
  function rememberNativeTarget(key, target) {
    nativeTargets.set(key, target);
    if (nativeTargets.size > 100) {
      const oldest = nativeTargets.keys().next().value;
      nativeTargets.delete(oldest);
      nativePanels.delete(oldest);
    }
  }
  function requestNativePanel(key, target, mode = "relationships") {
    const requestId = ++nativeRequestId;
    rememberNativeTarget(key, target);
    nativePanels.set(key, {requestId, scanGen: state.scanGeneration, loading:true, mode});
    if (nativePanels.size > 50) {
      const oldest = nativePanels.keys().next().value;
      nativePanels.delete(oldest); nativeTargets.delete(oldest);
    }
    post({type:"nativeInspect", key, requestId, scanGeneration: state.scanGeneration, ...target, mode});
    refreshNativePanel(key);
  }
  function refreshNativePanel(key) {
    document.querySelectorAll("[data-native-panel]").forEach(el => {
      if (el.dataset.nativePanel === key) el.innerHTML = relations.renderNativeResults(nativePanels.get(key), escapeHtml);
    });
  }
  function nativePanelHtml(key, target) {
    if (target) rememberNativeTarget(key, target);
    return `<div class="detail-section"><h3>VS Code results</h3>
      <div data-native-panel="${escapeHtml(key)}">${relations.renderNativeResults(nativePanels.get(key), escapeHtml)}</div></div>`;
  }
  document.addEventListener("click", event => {
    const btn = event.target.closest?.("[data-native-open], [data-native-mode]");
    if (!btn) return;
    if (btn.dataset.nativeOpen) post({type:"nativeOpen", id:btn.dataset.nativeOpen});
    else {
      const key = btn.closest("[data-native-panel]")?.dataset.nativePanel;
      const target = nativeTargets.get(key);
      if (target) requestNativePanel(key, target, btn.dataset.nativeMode);
    }
  });

  function renderCallableInspectorContent(file, callable) {
    const lvl = state.experienceLevel;
    if (file.language === "html" || file.language === "css") {
      return renderWebCallableInspectorContent(file, callable);
    }
    if (file.language === "cpp") {
      const def = state.sharedIndex ? state.sharedIndex.defById.get(callable.id) : null;
      const stepsList = Array.isArray(def?.steps) ? def.steps : [];
      const callers = presApi.findCallersOfCallable(state.graph, callable.id, file.id, callable.qualname || callable.name);
      const cppPartial = Boolean(
        state.graph?.truncated ||
        state.graph?.cppStatus?.state !== "ready" ||
        state.graph?.cppStatus?.callHierarchyCapped
      );
      const callersHtml = callers.length
        ? `<ul class="detail-list">${callers.slice(0, 12).map((c) => `<li><code>${escapeHtml(c.callerName)}</code> <span class="muted">(${escapeHtml(c.file)}:${c.line}${c.column ? `:${c.column}` : ""})</span></li>`).join("")}${callers.length > 12 ? `<li class="muted">+${callers.length - 12} more call site(s)</li>` : ""}</ul>`
        : `<p class="muted">${cppPartial ? "No direct callers observed in traced calls (C++ scan or provider data is partial)." : "No direct callers observed in traced static/provider calls (runtime or dynamic callers are not ruled out)."}</p>`;
      const callsHtml = stepsList.length
        ? `<ol class="callable-step-list">${stepsList
            .map((s, idx) => {
              const targetNote =
                s.status === "resolved"
                  ? `${s.targetName || s.label}${s.targetFile ? ` (${s.targetFile}${s.targetLine ? `:L${s.targetLine}` : ""})` : ""}`
                  : `${s.label} (${s.status}${s.detail ? ` — ${s.detail}` : ""})`;
              return `<li class="callable-step-item"><div class="callable-step-head"><span class="callable-step-num">Call ${idx + 1}</span><button type="button" class="btn-mini accent" data-callable-line="${s.line || callable.line}">L${s.line || callable.line}</button></div><div>${escapeHtml(targetNote)}</div></li>`;
            })
            .join("")}</ol>`
        : `<p class="muted">${callable.isDeclaration ? "Header declaration — inspect definition for outgoing calls." : cppPartial ? "No outgoing calls recorded in this scan (C++ provider data is partial)." : "No outgoing calls recorded by C++ provider."}</p>`;
      return `
        <div class="plain-callout">
          <strong>${escapeHtml(callable.qualname)}</strong><br/>
          <code>${escapeHtml(callable.signature || callable.name)}</code>
        </div>
          <div class="detail-section">
                  <h3>Incoming Callers (${callers.length})</h3>
          ${callersHtml}
        </div>
        <div class="detail-section">
          <h3>Provider Outgoing Calls (${stepsList.length})</h3>
          ${callsHtml}
        </div>
      `;
    }
    const pres = presApi.presentCallable(callable, file, state.graph, { level: lvl });
    if (!pres) return "";

    const stepsHtml = (pres.numberedSteps || []).length
      ? `<ol class="callable-step-list">${pres.numberedSteps
          .map((s) => {
            const evHtml =
              lvl === "beginner" && s.evidence
                ? `<details class="evidence-details"><summary>Code &amp; line</summary><code>${escapeHtml(s.evidence)}</code></details>`
                : "";
            return `
              <li class="callable-step-item">
                <div class="callable-step-head">
                  <span class="callable-step-num">Step ${s.number}</span>
                  <button type="button" class="btn-mini accent" data-callable-line="${s.line}">L${s.line}</button>
                </div>
                <div>${escapeHtml(s.text)}</div>
                ${evHtml}
              </li>
            `;
          })
          .join("")}</ol>`
      : `<p class="muted">No body steps inside this definition.</p>`;

    const nestedChildren = (file.callables || []).filter((c) => c.parentId === callable.id);
    const nestedHtml = nestedChildren.length
      ? `<div class="detail-section"><h3>Nested Functions (${nestedChildren.length})</h3><ul class="detail-list">${nestedChildren
          .map(
            (nc) => `
            <li class="method-row">
              <span class="method-row-label">${escapeHtml(nc.name)}() · L${nc.line}</span>
              <span class="method-row-actions">
                <button type="button" class="btn-mini" data-inspect-callable="${escapeHtml(nc.id)}">Inspect</button>
              </span>
            </li>`
          )
          .join("")}</ul></div>`
      : "";

    let levelExtras = "";
    if (lvl === "developer" && pres.collaboratorsSummary && pres.collaboratorsSummary.length) {
      levelExtras = `<div class="detail-section"><h3>Collaborators</h3><ul class="detail-list">${pres.collaboratorsSummary
        .map((line) => `<li>${escapeHtml(line)}</li>`)
        .join("")}</ul></div>`;
    } else if (lvl === "expert") {
      const expertRows = [
        ...(pres.bindingsSummary || []),
        ...(pres.branchesSummary || []),
        pres.limitsSummary ? `Limits: ${pres.limitsSummary}` : "",
      ].filter(Boolean);
      if (expertRows.length) {
        levelExtras = `<div class="detail-section"><h3>Call Sites, Branches &amp; Limits</h3><ul class="detail-list">${expertRows
          .map((r) => `<li>${escapeHtml(r)}</li>`)
          .join("")}</ul></div>`;
      }
    }


    return `
      <div class="plain-callout">
        <strong>${escapeHtml(lvl === "beginner" ? presApi.formatReadableName(callable.qualname) : callable.qualname)}</strong><br/>
        ${escapeHtml(pres.purpose)}
      </div>
      <div class="detail-section">
        <h3>${lvl === "beginner" ? "What Comes In" : "Inputs"}</h3>
        <p class="muted">${escapeHtml(pres.inputsSummary)}</p>
      </div>
      <div class="detail-section">
        <h3>${lvl === "beginner" ? "Step by Step" : lvl === "developer" ? "Ordered Steps" : "AST Operations & Evidence"}</h3>
        ${stepsHtml}
      </div>
      <div class="detail-section">
        <h3>${lvl === "beginner" ? "What Comes Out" : "Outputs"}</h3>
        <p class="muted">${escapeHtml(pres.outputsSummary)}</p>
      </div>
      <div class="detail-section">
        <h3>${lvl === "beginner" ? "Where to Go Next" : lvl === "developer" ? "Where to Make a Change" : "Callers & Next"}</h3>
        <p class="muted">${escapeHtml(pres.nextSummary)}</p>
      </div>
      ${levelExtras}
      ${nestedHtml}
    `;
  }

  function inspectCallable(file, callable) {
    state.activeTrace = null;
    clearTraceHighlight();
    state.lastSelectionContext = { type: "callable", fileId: file.id, callableId: callable.id };
    markInspectorItem(`symbol:${callable.id}`);
    els.inspectorTitle.textContent = callable.qualname;
    setOpenSourceButton(file.path, callable.selectionLine || callable.line || 1, callable.selectionColumn || 1);

    const qualKey = `${file.id}|${callable.qualname}`;
    const scopeValues = state.dfIndex
      ? (state.dfIndex.valuesByQualScope?.get(qualKey) || []).filter((v) => v.kind !== "return")
      : [];

    const backBar = callable.parentId
      ? `<div class="trace-toolbar"><button id="btn-back-parent" type="button" class="btn-mini">&larr; Back to ${escapeHtml(callable.ownerClass || "Parent")}</button></div>`
      : "";

    const navPairTarget = callable.definitionTarget || callable.declarationTarget;
    const navPairLabel = callable.definitionTarget ? "Jump to Definition" : "Jump to Header Declaration";
    const navPairBtn = navPairTarget
      ? `<div class="inspector-action-row"><button id="btn-jump-pair" type="button" class="btn btn-mini accent">${navPairLabel} (${escapeHtml(navPairTarget.file)}:L${navPairTarget.line})</button></div>`
      : "";

    const symbolDef = state.sharedIndex?.defById.get(callable.id);
    const callSites = [];
    const collectSites = steps => {
      for (const step of steps || []) {
        if (step.kind === "call" && Number.isInteger(step.column)) callSites.push(step);
        if (step.kind === "callback") collectSites(step.steps);
        if (step.kind === "branch") {
          collectSites(step.thenSteps); collectSites(step.elseSteps);
          for (const arm of step.branches || []) collectSites(arm.steps);
        }
      }
    };
    collectSites(symbolDef?.steps);
    const sitesHtml = callSites.length ? `<div class="detail-section"><h3>Call site relationships</h3>
      <ul class="detail-list">${callSites.slice(0, 50).map((site, i) =>
        `<li><button class="btn-mini" type="button" data-native-site="${i}">L${site.line}:${site.column} · ${escapeHtml(site.label || site.expression || "Call")}</button></li>`).join("")}</ul></div>` : "";

    const candidateWires = [
      ...(file.internal?.edges || []),
      ...(state.graph?.workspaceEdges || []).filter(e => e.source === file.id),
    ].filter(e => e.kind === "dynamic_call" && e.sourceDefId === callable.id);
    const candidatesHtml = candidateWires.length
      ? `<div class="detail-section"><h3>Dynamic call candidates (${candidateWires.length} wires)</h3>
          <p class="muted">These targets appear in the source. Runtime selection is unknown.</p>
          <ul class="detail-list">${candidateWires.map((e, i) => `<li>
            <button type="button" class="btn-mini" data-candidate-index="${i}">${escapeHtml(e.label)} · ${escapeHtml(e.targetFile)}:L${e.targetLine}</button>
            <span class="muted">from L${e.line}</span></li>`).join("")}</ul></div>`
      : "";

    els.inspectorBody.innerHTML = `
      ${backBar}
      ${navPairBtn}
      ${nativePanelHtml("symbol:" + callable.id, {fileId:file.id, defId:callable.id,
        line:callable.selectionLine || callable.line, column:callable.selectionColumn || 1})}
      ${renderCallableInspectorContent(file, callable)}
      ${candidatesHtml}
      ${sitesHtml}
      ${renderValuePickerSection(scopeValues, `Trace a Value in ${callable.name}`)}
      <div class="detail-section">
        <h3>Location</h3>
        <div class="detail-kv"><span>File</span><code>${escapeHtml(file.path)}</code></div>
        <div class="detail-kv"><span>Lines</span><span>${callable.line}–${callable.endLine}</span></div>
      </div>
    `;
    els.inspectorBody.querySelectorAll("[data-native-site]").forEach(btn => {
      btn.addEventListener("click", () => {
        const site = callSites[Number(btn.dataset.nativeSite)];
        if (site) requestNativePanel("symbol:" + callable.id, {fileId:file.id, defId:callable.id,
          line:site.line, column:site.column, site:true});
      });
    });
    document.getElementById("btn-jump-pair")?.addEventListener("click", () => {
      post({ type: "openSource", filePath: navPairTarget.file, line: navPairTarget.line || 1, column: navPairTarget.column || 1 });
    });
    els.inspectorBody.querySelectorAll("[data-candidate-index]").forEach(btn => {
      btn.addEventListener("click", () => {
        const e = candidateWires[Number(btn.dataset.candidateIndex)];
        if (e) post({ type: "openSource", filePath: e.targetFile, line: e.targetLine });
      });
    });

    document.getElementById("btn-back-parent")?.addEventListener("click", () => {
      const allNodes = [
        ...(file.internal?.components || []),
      ];
      const parentNode = allNodes.find((n) => n.id === callable.parentId);
      if (parentNode) {
        inspectInternalNode(file, parentNode);
      } else {
        const parentCallable = (file.callables || []).find((c) => c.id === callable.parentId);
        if (parentCallable) inspectCallable(file, parentCallable);
      }
    });
    els.inspectorBody.querySelectorAll("[data-callable-line]").forEach((btn) => {
      btn.addEventListener("click", () => post({ type: "openSource", filePath: file.path, line: Number(btn.dataset.callableLine) || 1 }));
    });
    els.inspectorBody.querySelectorAll("[data-open-target-file]").forEach((btn) => {
      btn.addEventListener("click", () => post({
        type: "openSource",
        filePath: btn.dataset.openTargetFile,
        line: Number(btn.dataset.openTargetLine) || 1,
        column: Number(btn.dataset.openTargetCol) || 1,
      }));
    });
    els.inspectorBody.querySelectorAll("[data-inspect-callable]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const c = (file.callables || []).find((x) => x.id === btn.dataset.inspectCallable);
        if (c) inspectCallable(file, c);
      });
    });
    wireValuePickerHandlers(els.inspectorBody);
  }

  function inspectWorkspaceEdge(edge) {
    const sourceFile = state.sharedIndex?.fileById.get(edge.source);
    const targetFile = state.sharedIndex?.fileById.get(edge.target);
    const details = relations.workspaceEdgeDetails(edge, sourceFile, targetFile, escapeHtml);
    const { sites } = details;
    markInspectorItem(`edge:${edgeKey(edge)}`);
    els.inspectorTitle.textContent = details.title;
    if (edge.kind === "dynamic_call" && edge.targetFile && !state.sharedIndex?.fileById.get(edge.targetFile)?.opaqueResource) {
      setOpenSourceButton(edge.targetFile, edge.targetLine || 1, edge.targetColumn || 1);
    } else {
      setOpenSourceButton(sourceFile && !sourceFile.opaqueResource ? sourceFile.path : null,
        sites[0]?.line || 1, sites[0]?.column || 1);
    }
    els.inspectorBody.innerHTML = details.html;
    els.inspectorBody.querySelectorAll("[data-site-index]").forEach(btn => {
      btn.addEventListener("click", () => {
        const site = sites[Number(btn.dataset.siteIndex)];
        if (site && sourceFile) post({ type: "openSource", filePath: sourceFile.path,
          line: site.line || 1, column: site.column || 1 });
      });
    });
    els.inspectorBody.querySelectorAll("[data-related-file]").forEach(btn => {
      btn.addEventListener("click", () => inspectRelatedFile(btn.dataset.relatedFile));
    });
  }

  function inspectInternalNode(file, node) {
    state.activeTrace = null;
    clearTraceHighlight();
    const matchingCallable = (file.callables || []).find((c) => c.id === node.id);
    if (matchingCallable) {
      inspectCallable(file, matchingCallable);
      state.lastSelectionContext = { type: "node", fileId: file.id, nodeId: node.id };
      return;
    }

    state.lastSelectionContext = { type: "node", fileId: file.id, nodeId: node.id };
    markInspectorItem(`symbol:${node.id}`);
    els.inspectorTitle.textContent = node.name;
    setOpenSourceButton(file.path, node.selectionLine || node.line || 1, node.selectionColumn || node.column || 1);

    let extra = "";
    if (node.kind === "class" && node.methods && node.methods.length) {
      extra = `<div class="detail-section"><h3>Methods (${node.methods.length})</h3><ul class="detail-list">${node.methods
        .map((m) => {
          const mid = m.id || `method:${file.id}:${node.name}.${m.name}`;
          const label = `${m.name}(${(m.args || []).join(", ")}) · L${m.line}`;
          return `
            <li class="method-row">
              <span class="method-row-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
              <span class="method-row-actions">
                <button type="button" class="btn-mini" data-inspect-callable="${escapeHtml(mid)}">Inspect</button>
              </span>
            </li>`;
        })
        .join("")}</ul></div>`;
    } else if ((node.kind === "input_import" || node.kind === "input_type_import" || node.kind === "output_nav" || node.kind === "output_styled" || node.kind === "output_resource" || node.kind === "output_http" || node.kind === "output_sse" || node.kind === "output_subprocess" || node.kind === "output_native") && node.targetFile) {
      extra = `<div class="detail-section">${node.evidence ? `<p class="muted" style="margin-bottom:8px">Evidence: ${escapeHtml(node.evidence)}</p>` : ""}<button id="btn-jump-import" class="btn btn-primary btn-block" type="button">Look Inside ${escapeHtml(node.targetFile)} &rarr;</button></div>`;
    } else if (node.kind === "output_export" && node.consumers && node.consumers.length) {
      extra = `<div class="detail-section"><h3>Used By</h3><ul class="detail-list">${node.consumers
        .map((c) => `<li>${escapeHtml(c)}</li>`)
        .join("")}</ul></div>`;
    }

    let scopeValues = [];
    if (state.dfIndex) {
      if (node.kind === "data") {
        scopeValues = (state.dfIndex.valuesByFile.get(file.id) || []).filter((v) => v.symbol === node.name);
      } else {
        scopeValues = state.dfIndex.valuesByScope.get(node.id) || [];
      }
    }

    els.inspectorBody.innerHTML = `
      <div class="plain-callout">
        <strong>${escapeHtml(plainKindName(node.kind))}</strong><br/>
        ${escapeHtml(node.docstring || node.detail || "Defined inside " + file.path)}
      </div>
      ${renderValuePickerSection(scopeValues, `Values in ${node.name}`)}
      <div class="detail-section">
        <h3>Details</h3>
        <div class="detail-kv"><span>File</span><code>${escapeHtml(file.path)}</code></div>
        <div class="detail-kv"><span>Line</span><span>${node.line || 1}${node.endLine && node.endLine !== node.line ? `–${node.endLine}` : ""}</span></div>
        ${node.status ? `<div class="detail-kv"><span>Confidence</span><span class="pill ${escapeHtml(node.status)}">${escapeHtml(node.status)}</span></div>` : ""}
      </div>
      ${node.signature ? `<div class="detail-section"><h3>Signature</h3><ul class="detail-list"><li>${escapeHtml(node.signature)}</li></ul></div>` : ""}
      ${extra}
    `;

    const jumpBtn = document.getElementById("btn-jump-import");
    if (jumpBtn && node.targetFile) {
      jumpBtn.addEventListener("click", () => animatedZoomToFile(node.targetFile));
    }
    els.inspectorBody.querySelectorAll("[data-inspect-callable]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const c = (file.callables || []).find((x) => x.id === btn.dataset.inspectCallable);
        if (c) inspectCallable(file, c);
      });
    });
    wireValuePickerHandlers(els.inspectorBody);
  }

  function inspectInternalEdge(file, edge) {
    markInspectorItem(`edge:${edgeKey(edge)}`);
    els.inspectorTitle.textContent = edge.kind === "dynamic_call" ? "Dynamic Call Candidate" : "Internal Wire";
    setOpenSourceButton(edge.kind === "dynamic_call" ? edge.targetFile : file.path,
      edge.kind === "dynamic_call" ? edge.targetLine : edge.line || 1,
      edge.kind === "dynamic_call" ? edge.targetColumn || 1 : edge.column || 1);
    els.inspectorBody.innerHTML = `
      <div class="plain-callout">${escapeHtml(edge.detail || edge.label)}</div>
      <div class="detail-section">
        <h3>Details</h3>
        <div class="detail-kv"><span>Label</span><code>${escapeHtml(edge.label)}</code></div>
        <div class="detail-kv"><span>Connection</span><span class="pill ${escapeHtml(edge.status)}">${escapeHtml(edge.kind === "dynamic_call" ? "Dynamic candidate" : edge.status)}</span></div>
        ${edge.kind === "dynamic_call" ? `<div class="detail-kv"><span>Target</span><span>${escapeHtml(edge.targetFile)}:${edge.targetLine}</span></div>` : ""}
        ${edge.kind === "style_match" && edge.targetFile ? `<button id="btn-style-target" class="btn-mini" type="button">Open CSS rule</button>` : ""}
        <div class="detail-kv"><span>Line</span><span>${edge.line || 1}</span></div>
      </div>
    `;
    document.getElementById("btn-style-target")?.addEventListener("click", () => {
      post({type:"openSource", filePath:edge.targetFile, line:edge.targetLine || 1, column:edge.targetColumn || 1});
    });
  }

  // ===== Hierarchy ("CHOOSE YOUR PATH") Tree Engine & Tab Management =====

  function restoreCircuitViewport() {
    const rect = els.viewport.getBoundingClientRect();
    const previous = state.circuitViewportSize;
    if (!rect.width || !rect.height) {
      state.circuitNeedsRender = true;
    } else if (state.circuitNeedsRender) {
      renderCurrentView({ preserveTransform: state.circuitNeedsPreserveTransform });
    } else {
      const resized = !previous || Math.abs(previous.width - rect.width) > 2 || Math.abs(previous.height - rect.height) > 2;
      const safe = getSafeViewportRect();
      const t = state.transform;
      const visible = Number.isFinite(t.scale) && t.scale > 0 && Array.from(state.currentPositions.values()).some(p =>
        safe.vp.left + t.x + (p.x + p.w) * t.scale > safe.left &&
        safe.vp.left + t.x + p.x * t.scale < safe.right &&
        safe.vp.top + t.y + (p.y + p.h) * t.scale > safe.top &&
        safe.vp.top + t.y + p.y * t.scale < safe.bottom);
      if (resized || !visible) fitToViewport({ overview: state.circuitOverview });
      else applyViewportTransform();
      if (state.virtualMap) syncVirtualizedMapDom();
    }
  }

  function switchTab(nextTab) {
    const target = nextTab === "hierarchy" ? "hierarchy" : "circuit";
    if (state.activeTab === target) return;
    state.activeTab = target;

    const isHierarchy = target === "hierarchy";
    if (els.tabCircuitMap) {
      els.tabCircuitMap.classList.toggle("active", !isHierarchy);
      els.tabCircuitMap.setAttribute("aria-selected", !isHierarchy ? "true" : "false");
      els.tabCircuitMap.setAttribute("tabindex", !isHierarchy ? "0" : "-1");
    }
    if (els.tabHierarchy) {
      els.tabHierarchy.classList.toggle("active", isHierarchy);
      els.tabHierarchy.setAttribute("aria-selected", isHierarchy ? "true" : "false");
      els.tabHierarchy.setAttribute("tabindex", isHierarchy ? "0" : "-1");
    }
    if (els.panelCircuitMap) {
      els.panelCircuitMap.classList.toggle("hidden", isHierarchy);
      els.panelCircuitMap.hidden = isHierarchy;
    }
    if (els.panelHierarchy) {
      els.panelHierarchy.classList.toggle("hidden", !isHierarchy);
      els.panelHierarchy.hidden = !isHierarchy;
    }

    if (isHierarchy) {
        if (state.hierarchyNeedsRender) {
        renderHierarchyView({ fit: true });
      }
      if (state.hierarchyDetailMode === "coverageLimits") {
        renderHierarchyLimitsDetail();
      } else if (state.hierarchyDetailMode === "nativeCursor") {
        renderNativeCursorDetail();
      } else {
        renderHierarchyDetail(state.hierarchySelectedItem);
      }
      scheduleHierReflow();
    } else restoreCircuitViewport();
  }

  function pushHierarchyHistory() {
    state.hierarchyHistory.push({
      focusedRoot: state.hierarchyFocusedRoot ? { ...state.hierarchyFocusedRoot } : null,
      selectedPathKey: state.hierarchySelectedPathKey,
      selectedItem: state.hierarchySelectedItem,
      expanded: Array.from(state.hierarchyExpanded),
    });
    if (state.hierarchyHistory.length > 40) {
      state.hierarchyHistory.shift();
    }
  }

  function goBackInHierarchy() {
    const prev = state.hierarchyHistory.pop();
    if (!prev) return;
    const rootChanged =
      (prev.focusedRoot?.id || null) !== (state.hierarchyFocusedRoot?.id || null) ||
      (prev.focusedRoot?.kind || null) !== (state.hierarchyFocusedRoot?.kind || null);
    state.hierarchyDetailMode = null;
    state.hierarchyFocusedRoot = prev.focusedRoot;
    state.hierarchySelectedPathKey = prev.selectedPathKey;
    state.hierarchySelectedItem = prev.selectedItem;
    state.hierarchyExpanded = new Set(prev.expanded || []);
    renderHierarchyView({ focusPathKey: state.hierarchySelectedPathKey, fit: rootChanged });
    renderHierarchyDetail(state.hierarchySelectedItem || null);
  }

  function focusHierarchyRoot(kind, id, label, selectPathKey = null) {
    pushHierarchyHistory();
    state.hierarchyDetailMode = null;
    state.hierarchyFocusedRoot = { kind, id, label };
    const rootPathKey = `focus:${id}`;
    state.hierarchyExpanded.add(rootPathKey);
    state.hierarchySelectedPathKey = selectPathKey || rootPathKey;
    renderHierarchyView({ fit: true });
  }

  function expandFolderAncestorsForFile(fileId) {
    if (state.sharedIndex && state.sharedIndex.entrySeeds.length > 0) {
      state.hierarchyExpanded.add("__sec:library");
    }
    const parts = String(fileId || "").split("/").filter(Boolean);
    let cur = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      state.hierarchyExpanded.add(`lib-dir:${cur}`);
    }
    state.hierarchyExpanded.add(`lib-file:${fileId}`);
  }

  /** Cards shown before "Show more" is used. Child groups start at two rows. The top-level file list keeps the full page. */
  function hierStartLimit(pageKey) {
    const { hierPageSize } = getRuntimeOpts();
    const isRootList = pageKey === "__sec:library" && !(state.sharedIndex?.entrySeeds.length > 0);
    return isRootList ? hierPageSize : Math.min(hierPageSize, Math.max(4, state.hierColumns * 2));
  }

  /** How many of `total` items a group shows. The limit is remembered, so resizing never hides a shown card. */
  function hierGroupLimit(pageKey, total) {
    const known = state.hierarchyPageLimits.get(pageKey);
    if (known) return known;
    const start = hierStartLimit(pageKey);
    // The "Show more" card takes the last place of the second row.
    const limit = total > start && start < getRuntimeOpts().hierPageSize ? start - 1 : start;
    state.hierarchyPageLimits.set(pageKey, limit);
    return limit;
  }

  /** Raise a group's limit so the item at `position` is shown. */
  function revealHierPosition(pageKey, position) {
    const current = state.hierarchyPageLimits.get(pageKey) || hierStartLimit(pageKey) - 1;
    if (position + 1 > current) state.hierarchyPageLimits.set(pageKey, position + 10);
  }

  function ensureHierarchyPaginationForFile(fileId, targetDefId = null) {
    if (!state.sharedIndex || !fileId) return;
    const idx = state.sharedIndex;
    const parts = String(fileId).split("/").filter(Boolean);
    let curFolder = idx.folderRoot;
    let containerKey = "__sec:library";

    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      const dirNames = Array.from(curFolder.folders.keys()).sort();
      revealHierPosition(containerKey, dirNames.indexOf(seg));
      if (!curFolder.folders.has(seg)) break;
      curFolder = curFolder.folders.get(seg);
      containerKey = `lib-dir:${curFolder.path}`;
    }

    const files = curFolder.files || [];
    const filePos = files.findIndex((f) => f.id === fileId);
    if (filePos >= 0) revealHierPosition(containerKey, curFolder.folders.size + filePos);

    if (targetDefId) {
      const fKey = `lib-file:${fileId}`;
      const defs = (idx.defsByFile.get(fileId) || []).filter((d) => !d.parentId || d.kind === "class");
      const defObj = idx.defById.get(targetDefId);
      const topId = defObj && defObj.parentId ? defObj.parentId : targetDefId;
      revealHierPosition(fKey, defs.findIndex((d) => d.id === topId));
      if (defObj && defObj.parentId) {
        const methods = (idx.defsByFile.get(fileId) || []).filter((d) => d.parentId === defObj.parentId);
        revealHierPosition(`lib-def:${fileId}:${defObj.parentId}`, methods.findIndex((d) => d.id === targetDefId));
      }
    }
  }

  function navigateHierarchyToSearchItem(item) {
    pushHierarchyHistory();
    state.hierarchyFocusedRoot = null;
    if (item.kind === "FILE") {
      expandFolderAncestorsForFile(item.fileId);
      ensureHierarchyPaginationForFile(item.fileId);
      const targetKey = `lib-file:${item.fileId}`;
      state.hierarchySelectedPathKey = targetKey;
      renderHierarchyView({ focusPathKey: targetKey, fallbackFocusItem: item });
      return;
    }
    const targetDefId = item.defId || item.callableId || item.nodeId;
    if (targetDefId && state.sharedIndex && state.sharedIndex.defById.has(targetDefId)) {
      expandFolderAncestorsForFile(item.fileId);
      ensureHierarchyPaginationForFile(item.fileId, targetDefId);
      const defObj = state.sharedIndex.defById.get(targetDefId);
      if (defObj && defObj.parentId) {
        state.hierarchyExpanded.add(`lib-def:${item.fileId}:${defObj.parentId}`);
      }
      const targetKey = `lib-def:${item.fileId}:${targetDefId}`;
      state.hierarchySelectedPathKey = targetKey;
      renderHierarchyView({ focusPathKey: targetKey, fallbackFocusItem: item });
      return;
    }
    expandFolderAncestorsForFile(item.fileId);
    ensureHierarchyPaginationForFile(item.fileId);
    const fallbackKey = `lib-file:${item.fileId}`;
    state.hierarchySelectedPathKey = fallbackKey;
    renderHierarchyView({ focusPathKey: fallbackKey, fallbackFocusItem: item });
  }

  function summarizeDiagsBadge(diags) {
    if (!diags || diags.length === 0) return null;
    let errCount = 0;
    let warnCount = 0;
    for (const d of diags) {
      if (d.severity === "warning") warnCount += 1;
      else errCount += 1;
    }
    const severity = errCount > 0 ? "error" : "warning";
    const first = diags[0];
    let text;
    if (diags.length === 1) {
      const shortName = truncate(first.symbol || first.code || (severity === "warning" ? "Warning" : "Error"), 16);
      text = `${severity === "warning" ? "▲" : "✕"} ${shortName} L${first.line || 1}`;
    } else if (errCount > 0 && warnCount > 0) {
      text = `✕ ${errCount}E ${warnCount}W L${first.line || 1}`;
    } else {
      text = `${severity === "warning" ? "▲" : "✕"} ${diags.length} issues L${first.line || 1}`;
    }
    return { severity, text, diags };
  }

  function renderNativeCursorDetail() {
    els.hierarchyDetail?.classList.remove("closed");
    const body = els.hierarchyDetailBody || els.hierarchyDetail;
    if (body) body.innerHTML = nativePanelHtml("cursor");
  }

  function renderHierarchyDetail(item) {
    if (!els.hierarchyDetail) return;
    const bodyEl = els.hierarchyDetailBody || els.hierarchyDetail;
    if (!item) {
      state.hierarchyDetailMode = null;
      els.hierarchyDetail.classList.add("closed");
      bodyEl.innerHTML = "";
      state.hierDetailItemKey = null;
      return;
    }
    state.hierarchyDetailMode = null;
    els.hierarchyDetail.classList.remove("closed");

    const diags = Array.isArray(item.diags) ? item.diags : [];
    const file = item.filePath && state.sharedIndex ? state.sharedIndex.fileById.get(item.filePath) : null;
    const def = item.defId && state.sharedIndex ? state.sharedIndex.defById.get(item.defId) : null;

    const openBtnHtml = item.filePath
      ? `<button id="btn-hier-open-code" type="button" class="btn btn-accent">Open Code (L${item.line || 1}${item.column && item.column > 1 ? `:${item.column}` : ""})</button>`
      : "";
    const focusRootBtnHtml =
      def && (!state.hierarchyFocusedRoot || state.hierarchyFocusedRoot.id !== def.id)
        ? `<button id="btn-hier-focus-root" type="button" class="btn">Focus as Root</button>`
        : "";
    const showInMapBtnHtml = item.filePath
      ? `<button id="btn-hier-show-map" type="button" class="btn">Show in Circuit Map</button>`
      : "";
    const hierPairTarget = def && (def.definitionTarget || def.declarationTarget);
    const hierPairBtnHtml = hierPairTarget
      ? `<button id="btn-hier-jump-pair" type="button" class="btn">${def.definitionTarget ? "Open Definition" : "Open Header Decl"} (${escapeHtml(hierPairTarget.file)}:L${hierPairTarget.line})</button>`
      : "";

    const parseHtml =
      file && file.parseError
        ? `<div class="diag-callout severity-error" style="border-style:dashed">
            <div class="callout-head">
              <span class="pill error">Static Parse Failure</span>
              <code>${escapeHtml(file.path)}:${file.parseError.line}</code>
            </div>
            <div class="diag-message-quote">${escapeHtml(file.parseError.message)}</div>
          </div>`
        : "";

    const diagsHtml =
      diags.length > 0
        ? `<div class="detail-section">
            <h3>Reported Problems (${diags.length})</h3>
            <ul class="diag-list">
              ${diags.map((d) => renderDiagListItemHtml(d, { openPrefix: "hier", fullMessage: true })).join("")}
            </ul>
          </div>`
        : "";

    const pathTrail =
      Array.isArray(item.ancestryLabels) && item.ancestryLabels.length > 0
        ? `<div class="detail-section"><h3>Current Path</h3><div class="plain-callout" style="font-family:var(--font-mono);font-size:11px">${escapeHtml(item.ancestryLabels.join(" → "))}</div></div>`
        : "";

    bodyEl.innerHTML = `
      <div class="plain-callout">
        <strong>${escapeHtml(item.title || item.label || "Item")}</strong>
        ${item.kindBadge ? `<span class="pill resolved" style="margin-left:6px">${escapeHtml(item.kindBadge)}</span>` : ""}<br/>
        <span class="muted">${escapeHtml(item.subtitle || item.detail || "")}</span>
      </div>
      <div class="inspector-action-row" style="flex-wrap:wrap">
        ${openBtnHtml}
        ${hierPairBtnHtml}
        ${focusRootBtnHtml}
        ${showInMapBtnHtml}
      </div>
      ${file && !def ? nativePanelHtml("file:" + file.id, {fileId:file.id}) : ""}
      ${def ? nativePanelHtml("symbol:" + def.id, {fileId:def.file, defId:def.id}) : ""}
      ${pathTrail}
      ${parseHtml}
      ${diagsHtml}
      ${
        item.filePath
          ? `<div class="detail-section">
              <h3>Source Location</h3>
              ${file ? `<div class="detail-kv"><span>Language</span><span>${escapeHtml(fileLanguageBadgeInfo(file).fullName)}</span></div>` : ""}
              <div class="detail-kv"><span>File</span><code>${escapeHtml(item.filePath)}</code></div>
              <div class="detail-kv"><span>Line</span><span>${item.line || 1}${def && def.endLine && def.endLine !== def.line ? `–${def.endLine}` : ""}</span></div>
              ${def ? `<div class="detail-kv"><span>Shared ID</span><code>${escapeHtml(def.id)}</code></div>` : ""}
            </div>`
          : ""
      }
    `;

    // A different item starts at the top. Updates to the same item keep the scroll.
    const itemKey = item.pathKey || item.label;
    if (state.hierDetailItemKey !== itemKey) {
      state.hierDetailItemKey = itemKey;
      bodyEl.scrollTop = 0;
    }

    document.getElementById("btn-hier-open-code")?.addEventListener("click", () => {
      post({
        type: "openSource",
        filePath: item.filePath,
        line: item.line || 1,
        column: item.column || 1,
      });
    });
    document.getElementById("btn-hier-jump-pair")?.addEventListener("click", () => {
      post({
        type: "openSource",
        filePath: hierPairTarget.file,
        line: hierPairTarget.line || 1,
        column: hierPairTarget.column || 1,
      });
    });
    document.getElementById("btn-hier-focus-root")?.addEventListener("click", () => {
      if (def) focusHierarchyRoot("def", def.id, def.qualname || def.name, item.pathKey);
    });
    document.getElementById("btn-hier-show-map")?.addEventListener("click", () => {
      state.pendingFocusFileId = item.filePath;
      switchTab("circuit");
      if (state.navigation.view !== "workspace") {
        animatedZoomOutToWorkspace();
      } else {
        renderWorkspaceView({ preserveTransform: false });
      }
    });
    bindDiagOpenButtons(bodyEl, "hier");
  }

  function hierAccentForSpec(r) {
    if (r.diagSummary) return r.diagSummary.severity === "error" ? PROBLEM_ERROR_COLOR : PROBLEM_WARNING_COLOR;
    if (r.parseError) return PROBLEM_ERROR_COLOR;
    switch (r.badgeClass) {
      case "entry": return WIRE.call;
      case "branch": return WIRE.data;
      case "folder": return WIRE["type-import"];
      case "file": return "#b8b8b2";
      case "dynamic": return WIRE.dynamic;
      case "unknown": return WIRE.unknown;
      case "cycle": return WIRE.navigation;
      default: return r.kindBadge === "METHOD" || r.kindBadge === "LOCAL" ? WIRE.call : WIRE.import;
    }
  }

  function collapseHierPathKey(pathKey) {
    if (!pathKey) return;
    state.hierarchyExpanded.delete(pathKey);
    const prefix = `${pathKey}/`;
    for (const k of Array.from(state.hierarchyExpanded)) {
      if (k.startsWith(prefix)) {
        state.hierarchyExpanded.delete(k);
      } else if (
        pathKey === "__sec:library" &&
        (!state.hierarchyFocusedRoot || state.hierarchyFocusedRoot.kind !== "file") &&
        (k.startsWith("lib-dir:") || k.startsWith("lib-file:") || k.startsWith("lib-def:"))
      ) {
        state.hierarchyExpanded.delete(k);
      } else if (pathKey.startsWith("lib-dir:")) {
        const dirRel = pathKey.slice("lib-dir:".length);
        if (
          k.startsWith(`lib-dir:${dirRel}/`) ||
          k.startsWith(`lib-file:${dirRel}/`) ||
          k.startsWith(`lib-def:${dirRel}/`)
        ) {
          state.hierarchyExpanded.delete(k);
        }
      } else if (pathKey.startsWith("lib-file:")) {
        const fileRel = pathKey.slice("lib-file:".length);
        if (k.startsWith(`lib-def:${fileRel}:`)) {
          state.hierarchyExpanded.delete(k);
        }
      }
    }
  }

  function toggleHierPathKey(pathKey) {
    if (!pathKey) return;
    if (state.hierarchyExpanded.has(pathKey)) {
      collapseHierPathKey(pathKey);
    } else {
      state.hierarchyExpanded.add(pathKey);
    }
  }

  function syncHierToggleButton(openBranchCount) {
    const hasOpen = openBranchCount > 0;
    state.hierHasOpenBranch = hasOpen;
    if (!els.btnHierCollapseAll) return;
    const label = hasOpen ? "Collapse All" : "Explode All";
    els.btnHierCollapseAll.textContent = label;
    els.btnHierCollapseAll.setAttribute("aria-pressed", hasOpen ? "true" : "false");
    els.btnHierCollapseAll.title = hasOpen
      ? "Collapse all paths and reset selection and view"
      : "Recursively open all available paths from displayed roots";
  }

  function buildHierarchyModel() {
    const idx = state.sharedIndex;
    const { hierPageSize, hierDomCap, hierMaxDepth } = getRuntimeOpts();
    const files = (state.graph && state.graph.files) || [];
    const HIER_CARD_H = 92;
    const moreStep = Math.min(hierPageSize, state.hierColumns * 4);

    let domCapped = false;
    let depthCapped = false;
    let pageCapped = false;
    let totalEstimatedNodes = 0;
    let renderedCardCount = 0;
    let renderedOpenBranchCount = 0;
    let currentSectionId = "entries";
    const renderedExpandedKeys = new Set();
    const flatNodes = [];

    function registerNode(nodeSpec, parentChildren) {
      totalEstimatedNodes += 1;
      if (renderedCardCount >= hierDomCap) {
        domCapped = true;
        return null;
      }
      renderedCardCount += 1;
      nodeSpec.id = nodeSpec.pathKey || `hier-aux-${totalEstimatedNodes}`;
      nodeSpec.w = HIER_CARD_W;
      nodeSpec.h = nodeSpec.type === "node" ? HIER_CARD_H : 48;
      nodeSpec.sectionId = currentSectionId;
      nodeSpec.children = [];
      parentChildren.push(nodeSpec);
      if (nodeSpec.type === "node") {
        flatNodes.push(nodeSpec);
        if (nodeSpec.expandable && nodeSpec.expanded) {
          renderedOpenBranchCount += 1;
          renderedExpandedKeys.add(nodeSpec.pathKey);
        }
      }
      return nodeSpec;
    }

    function registerMore(pageKey, total, limit, depth, parentChildren) {
      if (total <= limit) return;
      // Short groups carry their own "Show more" card. The banner is for lists longer than a full page.
      if (total > hierPageSize) pageCapped = true;
      registerNode(
        {
          type: "more",
          pathKey: `${pageKey}/more`,
          depth,
          pageKey,
          nextLimit: limit + moreStep,
          step: Math.min(moreStep, total - limit),
          remaining: total - limit,
          revealIndex: parentChildren.length,
        },
        parentChildren
      );
    }

    function buildDefChildren(def, parentPathKey, ancestryIds, ancestryLabels, depth, parentChildren) {
      const steps = Array.isArray(def.steps) ? def.steps : [];
      if (steps.length === 0) {
        registerNode(
          {
            type: "notice",
            pathKey: `${parentPathKey}/empty`,
            depth: depth + 1,
            text: def.kind === "class" ? "Browse methods in Library & Files" : "No static calls inside block",
          },
          parentChildren
        );
        return;
      }
      const limit = hierGroupLimit(parentPathKey, steps.length);
      const slice = steps.slice(0, limit);
      for (let i = 0; i < slice.length; i += 1) {
        buildStepNode(slice[i], `${parentPathKey}/s${i}`, def.file, ancestryIds, ancestryLabels, depth + 1, parentChildren);
      }
      registerMore(parentPathKey, steps.length, limit, depth + 1, parentChildren);
    }

    function buildBranchChildren(branchStep, branchPathKey, srcFile, ancestryIds, ancestryLabels, depth, parentChildren) {
      const arms = Array.isArray(branchStep.branches) ? branchStep.branches : [];
      for (let i = 0; i < arms.length; i += 1) {
        const arm = arms[i];
        const armKey = `${branchPathKey}/b${i}`;
        const armSteps = Array.isArray(arm.steps) ? arm.steps : [];
        const hasChildren = armSteps.length > 0;
        const expanded = hasChildren && state.hierarchyExpanded.has(armKey);
        const armNode = registerNode(
          {
            type: "node",
            pathKey: armKey,
            parentPathKey: branchPathKey,
            depth: depth + 1,
            expandable: hasChildren,
            expanded,
            kindBadge: "ALT",
            badgeClass: "branch",
            label: arm.label,
            subtitle: `${srcFile}:L${arm.line || branchStep.line || 1}`,
            meta: hasChildren ? `${armSteps.length} step${armSteps.length === 1 ? "" : "s"} · source order` : "no static calls",
            filePath: srcFile,
            line: arm.line || branchStep.line || 1,
            ancestryLabels: [...ancestryLabels, arm.label],
            diags: [],
          },
          parentChildren
        );
        if (armNode && expanded) {
          const limit = hierGroupLimit(armKey, armSteps.length);
          for (let j = 0; j < Math.min(armSteps.length, limit); j += 1) {
            buildStepNode(armSteps[j], `${armKey}/s${j}`, srcFile, ancestryIds, [...ancestryLabels, arm.label], depth + 2, armNode.children);
          }
          registerMore(armKey, armSteps.length, limit, depth + 2, armNode.children);
        }
      }
    }

    function buildStepNode(step, stepPathKey, srcFile, ancestryIds, ancestryLabels, depth, parentChildren) {
      if (step.kind === "callback") {
        const cbSteps = Array.isArray(step.steps) ? step.steps : [];
        const expanded = cbSteps.length > 0 && state.hierarchyExpanded.has(stepPathKey);
        const cbNode = registerNode(
          {
            type: "node",
            pathKey: stepPathKey,
            depth,
            expandable: cbSteps.length > 0,
            expanded,
            kindBadge: "CALLBACK",
            badgeClass: "branch",
            label: step.label || "deferred callback",
            subtitle: `${srcFile}:L${step.line || 1}`,
            meta: `deferred · ${cbSteps.length} step${cbSteps.length === 1 ? "" : "s"} (runs when triggered)`,
            filePath: srcFile,
            line: step.line || 1,
            ancestryLabels: [...ancestryLabels, step.label || "callback"],
            diags: [],
          },
          parentChildren
        );
        if (cbNode && expanded) {
          const limit = hierGroupLimit(stepPathKey, cbSteps.length);
          for (let j = 0; j < Math.min(cbSteps.length, limit); j += 1) {
            buildStepNode(
              cbSteps[j],
              `${stepPathKey}/s${j}`,
              srcFile,
              ancestryIds,
              [...ancestryLabels, step.label || "callback"],
              depth + 1,
              cbNode.children
            );
          }
          registerMore(stepPathKey, cbSteps.length, limit, depth + 1, cbNode.children);
        }
        return;
      }

      if (step.kind === "branch") {
        const branchCount = (step.branches || []).length;
        const expanded = branchCount > 0 && state.hierarchyExpanded.has(stepPathKey);
        const bNode = registerNode(
          {
            type: "node",
            pathKey: stepPathKey,
            depth,
            expandable: branchCount > 0,
            expanded,
            kindBadge: step.branchKind === "try" ? "TRY/EXCEPT" : "IF/ELSE",
            badgeClass: "branch",
            label: step.label || "branch",
            subtitle: `${srcFile}:L${step.line || 1}`,
            meta: `${branchCount} path${branchCount === 1 ? "" : "s"} (source order)`,
            filePath: srcFile,
            line: step.line || 1,
            ancestryLabels: [...ancestryLabels, step.label || "branch"],
            diags: [],
          },
          parentChildren
        );
        if (bNode && expanded) {
          buildBranchChildren(step, stepPathKey, srcFile, ancestryIds, ancestryLabels, depth, bNode.children);
        }
        return;
      }

      const status = step.status || "unresolved";
      const targetDefId = step.targetDefId || null;
      const targetDef = targetDefId ? idx.defById.get(targetDefId) : null;

      if (status === "dynamic" && Array.isArray(step.candidateDefIds) && step.candidateDefIds.length) {
        const candidates = step.candidateDefIds.map(id => idx.defById.get(id)).filter(Boolean);
        const expanded = state.hierarchyExpanded.has(stepPathKey);
        const group = registerNode({
          type: "node", pathKey: stepPathKey, depth, expandable: candidates.length > 0, expanded,
          kindBadge: "DYNAMIC", badgeClass: "dynamic", label: step.label || "Dynamic call",
          relationKind: "dynamic",
          subtitle: `${srcFile}:L${step.line || 1}`,
          meta: `${candidates.length} callable candidate(s) · runtime selection unknown`,
          filePath: srcFile, line: step.line || 1, ancestryLabels, diags: [], detail: step.detail || "",
        }, parentChildren);
        if (group && expanded) for (const d of candidates) {
          registerNode({
            type: "node", pathKey: `${stepPathKey}/candidate:${d.id}`, depth: depth + 1,
            expandable: false, expanded: false, defId: d.id, kindBadge: "CANDIDATE", badgeClass: "dynamic",
            relationKind: "dynamic",
            label: d.qualname || d.name, subtitle: `${d.file}:L${d.line}`,
            meta: "Source-backed candidate", filePath: d.file, line: d.line,
            column: d.selectionColumn || 1, callLine: step.line, callFile: srcFile,
            ancestryLabels, diags: idx.diagsByDef.get(d.id) || [],
          }, group.children);
        }
        return;
      }

      if (status === "resolved" && targetDef) {
        const targetStepsCount = Array.isArray(targetDef.steps) ? targetDef.steps.length : 0;
        const isCycle = ancestryIds.includes(targetDef.id);
        const atDepthCap = depth >= hierMaxDepth;
        if (atDepthCap && !isCycle && targetStepsCount > 0) {
          depthCapped = true;
        }
        const canExpand = !isCycle && !atDepthCap && targetStepsCount > 0;
        const expanded = canExpand && state.hierarchyExpanded.has(stepPathKey);
        const ownDiags = idx.diagsByDef.get(targetDef.id) || [];
        const dispName = targetDef.qualname || targetDef.name;
        const nextLabels = [...ancestryLabels, `${dispName} @ L${step.line}`];

        const stepKindBadge =
          isCycle ? "CYCLE"
          : atDepthCap ? "CAP"
          : step.kind === "stylesheet" ? "STYLE"
          : step.kind === "css_import" ? "@IMP"
          : step.kind === "navigation" ? "NAV"
          : step.kind === "style_match" ? "MATCH"
          : step.kind === "script_ref" ? "SCRIPT"
          : step.kind === "http_endpoint" ? "HTTP"
          : step.kind === "sse_stream" ? "SSE"
          : step.kind === "subprocess" ? "SUBPROC"
          : step.kind === "native_lib" ? "NATIVE"
          : targetDef.kind === "nested_function" ? "LOCAL"
          : targetDef.kind === "method" ? "METHOD"
          : targetDef.kind === "html_element" ? "EL"
          : targetDef.kind === "style_block" ? "STYLE"
          : targetDef.kind === "css_rule" ? "RULE"
          : targetDef.kind === "html_document" ? "PAGE"
          : targetDef.kind === "css_stylesheet" ? "CSS"
          : "CALL";

        const cNode = registerNode(
          {
            type: "node",
            pathKey: stepPathKey,
            depth,
            expandable: canExpand,
            expanded,
            defId: targetDef.id,
            kindBadge: stepKindBadge,
            relationKind: relations.relationType({ kind: step.kind || "call", status }),
            badgeClass: isCycle ? "cycle" : atDepthCap ? "unknown" : targetDef.kind === "html_document" ? "entry" : "",
            label: isCycle ? `↺ ${dispName}` : dispName,
            subtitle: `${targetDef.file}:L${targetDef.line}`,
            meta: isCycle
              ? "Cycle stopped (no infinite loop)"
              : atDepthCap
              ? `Depth limit (${hierMaxDepth}) reached`
              : targetStepsCount === 0
              ? `leaf · from L${step.line}`
              : `${targetStepsCount} link${targetStepsCount === 1 ? "" : "s"} · from L${step.line}`,
            filePath: targetDef.file,
            line: targetDef.line,
            column: targetDef.selectionColumn || targetDef.column || 1,
            callLine: step.line,
            callFile: srcFile,
            diags: ownDiags,
            ancestryLabels: nextLabels,
            detail: step.detail || "",
          },
          parentChildren
        );
        if (cNode && expanded) {
          buildDefChildren(targetDef, stepPathKey, [...ancestryIds, targetDef.id], nextLabels, depth, cNode.children);
        }
        return;
      }

      const isDyn = status === "dynamic";
      const isExt = status === "external";
      registerNode(
        {
          type: "node",
          pathKey: stepPathKey,
          depth,
          expandable: false,
          expanded: false,
          kindBadge: isDyn ? "DYNAMIC" : isExt ? "STDLIB" : "UNKNOWN",
          relationKind: isDyn ? "dynamic" : isExt ? "other" : "unknown",
          badgeClass: isDyn ? "dynamic" : isExt ? "" : "unknown",
          label: isExt ? step.label || "external call" : `? ${step.label || "unknown call"}`,
          subtitle: `${srcFile}:L${step.line || 1}`,
          meta: isDyn ? "Dynamic dispatch — stopped" : isExt ? "Builtin / stdlib call" : "Target unknown — stopped",
          filePath: srcFile,
          line: step.line || 1,
          column: step.column || 1,
          diags: [],
          ancestryLabels: [...ancestryLabels, step.label || "unknown"],
          detail: step.detail || "",
        },
        parentChildren
      );
    }

    function buildDefNode(def, pathKey, depth, ancestryLabels, parentChildren) {
      const steps = Array.isArray(def.steps) ? def.steps : [];
      const hasSteps = steps.length > 0;
      const expanded = hasSteps && state.hierarchyExpanded.has(pathKey);
      const ownDiags = idx.diagsByDef.get(def.id) || [];
      const isStart = def.kind === "entrypoint" || def.kind === "html_document";
      const kindBadge = def.kind === "entrypoint"
        ? "START"
        : def.kind === "html_document"
        ? "PAGE"
        : def.kind === "css_stylesheet"
        ? "CSS"
        : def.kind === "html_element"
        ? "EL"
        : def.kind === "style_block"
        ? "STYLE"
        : def.kind === "css_rule"
        ? "RULE"
        : def.kind === "css_atrule"
        ? "@RULE"
        : def.kind === "class"
        ? "CLASS"
        : def.kind === "interface"
        ? "IFACE"
        : def.kind === "type_alias"
        ? "TYPE"
        : def.kind === "enum"
        ? "ENUM"
        : def.kind === "declaration"
        ? "DECL"
        : def.kind === "method"
        ? "METHOD"
        : def.kind === "nested_function"
        ? "LOCAL"
        : "FN";

      const dNode = registerNode(
        {
          type: "node",
          pathKey,
          depth,
          expandable: hasSteps,
          expanded,
          defId: def.id,
          isStart,
          kindBadge,
          badgeClass: isStart ? "entry" : "",
          label: def.qualname || def.name,
          subtitle: `${def.file}:L${def.line}`,
          meta: hasSteps ? `${steps.length} step${steps.length === 1 ? "" : "s"}` : "leaf definition",
          filePath: def.file,
          line: def.line,
          column: def.selectionColumn || def.column || 1,
          diags: ownDiags,
          ancestryLabels,
        },
        parentChildren
      );
      if (dNode && expanded) {
        buildDefChildren(def, pathKey, [def.id], ancestryLabels, depth, dNode.children);
      }
    }

    function buildFileNode(f, depth, parentChildren) {
      const fKey = `lib-file:${f.id}`;
      const defs = (idx.defsByFile.get(f.id) || []).filter((d) => !d.parentId || d.kind === "class");
      const allFileDefs = idx.defsByFile.get(f.id) || [];
      const hasDefs = allFileDefs.length > 0;
      const expanded = hasDefs && state.hierarchyExpanded.has(fKey);
      const fileOwnDiags = idx.fileLevelDiagsByFile.get(f.id) || [];

      const fNode = registerNode(
        {
          type: "node",
          pathKey: fKey,
          depth,
          expandable: hasDefs,
          expanded,
          kindBadge: "FILE",
          badgeClass: "file",
          label: f.name,
          subtitle: f.path,
          meta: `${allFileDefs.length} symbol${allFileDefs.length === 1 ? "" : "s"}`,
          filePath: f.id,
          line: 1,
          parseError: f.parseError || null,
          diags: fileOwnDiags,
          ancestryLabels: [f.path],
        },
        parentChildren
      );
      if (fNode && expanded) {
        const fLimit = hierGroupLimit(fKey, defs.length);
        const visibleDefs = defs.slice(0, fLimit);
        for (const d of visibleDefs) {
          if (d.kind === "class") {
            const methods = allFileDefs.filter((m) => m.parentId === d.id);
            const cKey = `lib-def:${f.id}:${d.id}`;
            const cExpanded = methods.length > 0 && state.hierarchyExpanded.has(cKey);
            const clsDiags = idx.diagsByDef.get(d.id) || [];
            const cNode = registerNode(
              {
                type: "node",
                pathKey: cKey,
                depth: depth + 1,
                expandable: methods.length > 0,
                expanded: cExpanded,
                defId: d.id,
                kindBadge: "CLASS",
                badgeClass: "",
                label: d.name,
                subtitle: `${f.path}:L${d.line}`,
                meta: `${methods.length} method${methods.length === 1 ? "" : "s"}`,
                filePath: f.id,
                line: d.line,
                diags: clsDiags,
                ancestryLabels: [f.path, d.name],
              },
              fNode.children
            );
            if (cNode && cExpanded) {
              const mLimit = hierGroupLimit(cKey, methods.length);
              for (const m of methods.slice(0, mLimit)) {
                buildDefNode(m, `lib-def:${f.id}:${m.id}`, depth + 2, [f.path, m.qualname], cNode.children);
              }
              registerMore(cKey, methods.length, mLimit, depth + 2, cNode.children);
            }
          } else {
            buildDefNode(d, `lib-def:${f.id}:${d.id}`, depth + 1, [f.path, d.qualname || d.name], fNode.children);
          }
        }
        registerMore(fKey, defs.length, fLimit, depth + 1, fNode.children);
      }
    }

    function folderHasVisibleFiles(folder) {
      if (!folder) return false;
      if ((folder.files || []).some(isFileVisibleByLanguage)) return true;
      for (const sub of folder.folders.values()) {
        if (folderHasVisibleFiles(sub)) return true;
      }
      return false;
    }

    function countVisibleFolderItems(folder) {
      let count = (folder.files || []).filter(isFileVisibleByLanguage).length;
      for (const sub of folder.folders.values()) {
        if (folderHasVisibleFiles(sub)) count += 1;
      }
      return count;
    }

    function buildFolderNode(folder, pathPrefix, depth, parentChildren) {
      const dirNames = Array.from(folder.folders.keys()).sort();
      const folderFiles = (folder.files || []).filter(isFileVisibleByLanguage);
      const combined = [
        ...dirNames
          .filter((dn) => folderHasVisibleFiles(folder.folders.get(dn)))
          .map((dn) => ({ kind: "dir", folder: folder.folders.get(dn) })),
        ...folderFiles.map((f) => ({ kind: "file", file: f })),
      ];
      const containerKey = pathPrefix || "__sec:library";
      const limit = hierGroupLimit(containerKey, combined.length);
      const slice = combined.slice(0, limit);

      for (const entry of slice) {
        if (entry.kind === "dir") {
          const dKey = `lib-dir:${entry.folder.path}`;
          const expanded = state.hierarchyExpanded.has(dKey);
          const count = countVisibleFolderItems(entry.folder);
          const dirNode = registerNode(
            {
              type: "node",
              pathKey: dKey,
              depth,
              expandable: count > 0,
              expanded: count > 0 && expanded,
              kindBadge: "PKG",
              badgeClass: "folder",
              label: entry.folder.name,
              subtitle: `${entry.folder.path}/`,
              meta: `${count} item${count === 1 ? "" : "s"}`,
              diags: [],
              ancestryLabels: [entry.folder.path],
            },
            parentChildren
          );
          if (dirNode && expanded) {
            buildFolderNode(entry.folder, dKey, depth + 1, dirNode.children);
          }
        } else {
          buildFileNode(entry.file, depth, parentChildren);
        }
      }

      registerMore(containerKey, combined.length, limit, depth, parentChildren);
    }

    const sections = [];

    if (state.hierarchyFocusedRoot && state.hierarchyFocusedRoot.kind === "def") {
      currentSectionId = "focus";
      const fdef = idx.defById.get(state.hierarchyFocusedRoot.id);
      if (fdef) {
        const roots = [];
        buildDefNode(fdef, `focus:${fdef.id}`, 0, [fdef.qualname || fdef.name], roots);
        sections.push({ id: "focus", title: "Focused Path", roots });
      }
    } else if (state.hierarchyFocusedRoot && state.hierarchyFocusedRoot.kind === "file") {
      currentSectionId = "focus";
      const fobj = idx.fileById.get(state.hierarchyFocusedRoot.id);
      if (fobj) {
        const roots = [];
        state.hierarchyExpanded.add(`lib-file:${fobj.id}`);
        buildFileNode(fobj, 0, roots);
        sections.push({ id: "focus", title: "Focused File", roots });
      }
    }

    currentSectionId = "entries";
    const entryRoots = [];
    for (const seed of idx.entrySeeds) {
      const def = idx.defById.get(seed.defId);
      const seedFile = def ? idx.fileById.get(def.file) : null;
      if (def && (!seedFile || isFileVisibleByLanguage(seedFile))) {
        buildDefNode(def, `entry:${seed.defId}`, 0, [seed.label || def.qualname], entryRoots);
      }
    }
    if (entryRoots.length > 0) {
      sections.push({ id: "entries", title: `Entry Paths (${entryRoots.length})`, roots: entryRoots });
    } else {
      const langs = Array.isArray(state.graph?.languages) ? state.graph.languages : [];
      const noEntryText =
        langs.includes("css") && langs.length === 1
          ? "No HTML entry pages — showing CSS stylesheets in Library & Files"
          : langs.includes("cpp") && !langs.includes("python") && !langs.includes("javascript") && !langs.includes("typescript") && !langs.includes("java") && !langs.includes("html")
          ? "No main() entry points — showing Library & Files"
          : langs.includes("java") && langs.length === 1
          ? "No main() entry points — showing Java Classes & Files"
          : langs.includes("typescript") && langs.length === 1
          ? "No top-level TypeScript entry points — showing Library & Files"
          : langs.includes("javascript") && langs.length === 1
          ? "No top-level script entry points — showing Library & Files"
          : isMixedWorkspace()
          ? "No entry paths — showing Library & Files"
          : "No __main__ entry points — showing Library & Files";
      const noticeRoots = [];
      registerNode(
        {
          type: "notice",
          pathKey: "__notice:no_entries",
          depth: 0,
          text: noEntryText,
        },
        noticeRoots
      );
      sections.push({ id: "entries", title: "Entry Paths (0)", roots: noticeRoots });
    }

    currentSectionId = "library";
    const visibleLibFiles = files.filter(isFileVisibleByLanguage);
    const libRoots = [];
    if (entryRoots.length > 0) {
      const libOpen = visibleLibFiles.length > 0 && state.hierarchyExpanded.has("__sec:library");
      const libRootNode = registerNode(
        {
          type: "node",
          pathKey: "__sec:library",
          depth: 0,
          expandable: visibleLibFiles.length > 0,
          expanded: libOpen,
          kindBadge: "LIB",
          badgeClass: "folder",
          label: "Library & Files",
          subtitle: `${visibleLibFiles.length} file${visibleLibFiles.length === 1 ? "" : "s"} · ${idx.defById.size} defs`,
          meta: libOpen ? "expanded — browse all files" : "collapsed — click to browse all files",
          diags: [],
          ancestryLabels: ["Library & Files"],
        },
        libRoots
      );
      if (libRootNode && libOpen) {
        buildFolderNode(idx.folderRoot, "__sec:library", 1, libRootNode.children);
      }
      sections.push({ id: "library", title: `Library & Files (${visibleLibFiles.length})`, roots: libRoots });
    } else if (visibleLibFiles.length > 0) {
      // No entry seeds: show top-level library folders/files directly at depth 0 (collapsed initially)
      buildFolderNode(idx.folderRoot, "__sec:library", 0, libRoots);
      sections.push({ id: "library", title: `Library & Files (${visibleLibFiles.length})`, roots: libRoots });
    }

    return {
      sections,
      flatNodes,
      domCapped,
      depthCapped,
      pageCapped,
      totalEstimatedNodes,
      renderedCardCount,
      renderedOpenBranchCount,
      renderedExpandedKeys,
      hierPageSize,
      hierDomCap,
      hierMaxDepth,
      cardW: HIER_CARD_W,
      cardH: HIER_CARD_H,
    };
  }

  function explodeAllHierarchy() {
    if (!state.graph || !state.sharedIndex) return;
    const { hierDomCap, hierMaxDepth } = getRuntimeOpts();
    const idx = state.sharedIndex;
    const hasEntries = idx.entrySeeds.length > 0;
    const phases = hasEntries ? ["primary", "library"] : ["all"];
    syncHierColumns();
    let lastModel = buildHierarchyModel();
    const maxIters = hierMaxDepth + 8;

    for (const phase of phases) {
      for (let iter = 0; iter < maxIters && !lastModel.domCapped; iter += 1) {
        const candidates = lastModel.flatNodes.filter((n) => {
          if (!n.expandable || n.expanded) return false;
          if (phase === "primary") return n.sectionId !== "library";
          if (phase === "library") return n.sectionId === "library";
          return true;
        });
        if (candidates.length === 0) break;
        const budgetLeft = Math.max(0, hierDomCap - lastModel.renderedCardCount);
        if (budgetLeft === 0) break;
        let addedAny = false;
        for (let i = 0; i < candidates.length && i < budgetLeft; i += 1) {
          state.hierarchyExpanded.add(candidates[i].pathKey);
          addedAny = true;
        }
        if (!addedAny) break;
        lastModel = buildHierarchyModel();
      }
    }

    state.hierarchyExpanded = new Set(lastModel.renderedExpandedKeys);
    state.hierUserTransformed = false;
    renderHierarchyView({ fit: true });
  }

  function collapseAllHierarchy() {
    state.hierarchyExpanded = new Set();
    state.hierarchyPageLimits.clear();
    state.hierarchyFocusedRoot = null;
    state.hierarchyHistory = [];
    state.hierarchySelectedPathKey = null;
    state.hierarchySelectedItem = null;
    state.hierarchyDetailMode = null;
    state.hierUserTransformed = false;
    renderHierarchyView({ fit: true });
  }

  function renderHierarchyLimitsDetail(model = state.lastHierarchyModel) {
    if (!els.hierarchyDetail || !state.graph) return;
    const bodyEl = els.hierarchyDetailBody || els.hierarchyDetail;
    state.hierarchySelectedPathKey = null;
    state.hierarchySelectedItem = null;
    state.hierarchyDetailMode = "coverageLimits";
    state.hierDetailItemKey = null;
    els.hierarchyTree?.querySelectorAll(".hier-card.selected").forEach((el) => el.classList.remove("selected"));
    els.hierarchyTree?.querySelectorAll(".hier-edge-group.active").forEach((eg) => eg.classList.remove("active"));
    els.hierarchyDetail.classList.remove("closed");
    const capInfo = collectGraphCapSummary(state.graph, model);
    bodyEl.innerHTML = `
      <div class="plain-callout">
        <strong>Scan Limits</strong><br/>
        Some files or file details were omitted to keep scans fast. Inspect or open individual files below.
      </div>
      ${buildCoverageLimitsHtml(capInfo)}
      <div id="hier-omitted-preview-slot"></div>
    `;
    wireCoverageLimitsHandlers(bodyEl);
  }

  function renderHierarchyView(opts = {}) {
    if (!els.hierarchyTree || !state.graph || !state.sharedIndex) return;
    state.hierarchyNeedsRender = false;

    const idx = state.sharedIndex;
    const files = state.graph.files || [];

    if (els.btnHierBack) {
      els.btnHierBack.classList.toggle("hidden", state.hierarchyHistory.length === 0 && !state.hierarchyFocusedRoot);
    }
    if (els.hierarchyBreadcrumbs) {
      const rootName = state.graph.workspaceRoot?.split(/[\\/]/).filter(Boolean).pop() || "Project";
      els.hierarchyBreadcrumbs.textContent = state.hierarchyFocusedRoot
        ? `${rootName} / ${state.hierarchyFocusedRoot.label}`
        : `${rootName} · ${idx.entrySeeds.length} entry seed(s)`;
    }

    // The path inspector takes canvas width, so settle it before choosing the columns.
    if (state.hierarchySelectedItem || state.hierarchyDetailMode || opts.focusPathKey) {
      els.hierarchyDetail?.classList.remove("closed");
    } else if (!state.hierarchySelectedPathKey) {
      els.hierarchyDetail?.classList.add("closed");
    }
    syncHierColumns();
    const model = buildHierarchyModel();
    state.lastHierarchyModel = model;
    const {
      sections,
      flatNodes,
      domCapped,
      depthCapped,
      pageCapped,
      renderedCardCount,
      renderedOpenBranchCount,
      hierDomCap,
      hierMaxDepth,
      cardH: HIER_CARD_H,
    } = model;

    syncHierToggleButton(renderedOpenBranchCount);

    // If search/navigation targeted a row past hierDomCap, promote its file to Focused File so it stays reachable & bounded.
    if (
      opts.focusPathKey &&
      opts.fallbackFocusItem &&
      opts.fallbackFocusItem.fileId &&
      !opts._focusedFallbackApplied &&
      !flatNodes.some((r) => r.pathKey === opts.focusPathKey)
    ) {
      state.hierarchyFocusedRoot = {
        kind: "file",
        id: opts.fallbackFocusItem.fileId,
        label: opts.fallbackFocusItem.fileId,
      };
      renderHierarchyView({ focusPathKey: opts.focusPathKey, _focusedFallbackApplied: true, fit: true });
      return;
    }

    if (els.hierarchyCapsBanner) {
      const capInfo = collectGraphCapSummary(state.graph, model);
      const caps = [];
      if (state.graph.analysisProfile === "scalable-summary") caps.push("Scalable summary mode active");
      if (capInfo.filesTruncated) caps.push(`Files capped at ${files.length}/${capInfo.totalDiscovered}`);
      if (capInfo.htmlElementsCappedFiles.length > 0) {
        const names = capInfo.htmlElementsCappedFiles.slice(0, 2).map((x) => x.file).join(", ");
        caps.push(`HTML element cap on ${names}${capInfo.htmlElementsCappedFiles.length > 2 ? ` (+${capInfo.htmlElementsCappedFiles.length - 2})` : ""}`);
      }
      if (capInfo.cssRulesCappedFiles.length > 0) {
        const names = capInfo.cssRulesCappedFiles.slice(0, 2).map((x) => x.file).join(", ");
        caps.push(`CSS rule cap on ${names}${capInfo.cssRulesCappedFiles.length > 2 ? ` (+${capInfo.cssRulesCappedFiles.length - 2})` : ""}`);
      }
      if (capInfo.defsTruncated) {
        const defNote = capInfo.defsTruncatedFiles.length > 0
          ? ` (${capInfo.defsTruncatedFiles.slice(0, 2).join(", ")}${capInfo.defsTruncatedFiles.length > 2 ? ` +${capInfo.defsTruncatedFiles.length - 2}` : ""})`
          : "";
        caps.push(`Definitions index capped for memory safety${defNote}`);
      }
      if (domCapped) caps.push(`Card limit reached (${renderedCardCount}/${hierDomCap} cards shown — collapse branches to narrow)`);
      if (depthCapped) caps.push(`Depth limit (${hierMaxDepth}) reached on deep branches`);
      if (pageCapped) caps.push("Long branches are paged. Use Show more to see the rest");

      if (caps.length === 0) {
        els.hierarchyCapsBanner.textContent = "";
        els.hierarchyCapsBanner.classList.add("hidden");
      } else {
        els.hierarchyCapsBanner.innerHTML = `<span>${escapeHtml(caps.join(" · "))}</span><button id="btn-hier-limits-detail" type="button" class="btn-mini">Details / Omitted…</button>`;
        els.hierarchyCapsBanner.classList.remove("hidden");
        document.getElementById("btn-hier-limits-detail")?.addEventListener("click", () => {
          renderHierarchyLimitsDetail(model);
        });
      }
    }

    const layoutTreeFn = window.CircuitLayout && typeof window.CircuitLayout.layoutHierarchyTree === "function"
      ? window.CircuitLayout.layoutHierarchyTree
      : null;
    const treeLayout = layoutTreeFn
      ? layoutTreeFn(sections, {
          cardW: HIER_CARD_W,
          cardH: HIER_CARD_H,
          siblingGap: HIER_CARD_GAP,
          padX: HIER_PAD_X,
          maxRowW: state.hierRowW,
        })
      : { positions: new Map(), edges: [], sectionHeaders: [], bounds: { minX: 0, minY: 0, width: 800, height: 600 } };

    state.hierBounds = treeLayout.bounds;
    state.hierPositions = treeLayout.positions;
    state.hierWrapped = Boolean(treeLayout.wrapped);

    // Render SVG card diagram
    els.hierarchyTree.innerHTML = "";
    const defsEl = svgEl("defs");
    for (const mk of [
      { id: "arrow-hier", color: "#858580" },
      { id: "arrow-hier-active", color: "#e4e4df" },
      ...Object.entries(relations.colors).map(([type, color]) => ({ id: "arrow-hier-" + type, color })),
    ]) {
      const marker = svgEl("marker", {
        id: mk.id,
        viewBox: "0 0 10 10",
        refX: 8,
        refY: 5,
        markerWidth: 6,
        markerHeight: 6,
        orient: "auto",
      });
      marker.appendChild(svgEl("path", { d: "M 0 1.5 L 9 5 L 0 8.5 z", fill: mk.color }));
      defsEl.appendChild(marker);
    }
    els.hierarchyTree.appendChild(defsEl);

    const world = svgEl("g", { id: "hierarchy-world" });
    const edgesLayer = svgEl("g", { class: "hier-edges-layer" });
    const nodesLayer = svgEl("g", { class: "hier-nodes-layer" });
    world.appendChild(edgesLayer);
    world.appendChild(nodesLayer);
    els.hierarchyTree.appendChild(world);

    for (const sh of treeLayout.sectionHeaders || []) {
      nodesLayer.appendChild(svgEl("text", { x: sh.x, y: sh.y + 14, class: "hier-section-label" }, sh.title));
    }

    // One clean directional arrow per direct parent -> child
    const hierarchyRelations = new Map(flatNodes.map(node => [node.id, node.relationKind]));
    const hierarchyNodes = new Map(flatNodes.map(node => [node.id, node]));
    const sourceMarkers = new Map();
    function hierarchySourceMarker(sourceId) {
      if (sourceMarkers.has(sourceId)) return sourceMarkers.get(sourceId);
      const node = hierarchyNodes.get(sourceId);
      const color = getSourceColor(node?.defId || node?.filePath || sourceId);
      const id = "arrow-hier-source-" + sourceMarkers.size;
      const marker = svgEl("marker", { id, viewBox: "0 0 10 10", refX: 8, refY: 5,
        markerWidth: 6, markerHeight: 6, orient: "auto" });
      marker.appendChild(svgEl("path", { d: "M 0 1.5 L 9 5 L 0 8.5 z", fill: color }));
      defsEl.appendChild(marker);
      const result = { color, marker: `url(#${id})` };
      sourceMarkers.set(sourceId, result);
      return result;
    }
    for (const edge of treeLayout.edges || []) {
      const isActiveEdge = state.hierarchySelectedPathKey === edge.targetId;
      const relation = hierarchyRelations.get(edge.targetId);
      const sourceStyle = relation && state.wireMode !== "detailed" && relation !== "error"
        ? hierarchySourceMarker(edge.sourceId) : null;
      const eg = svgEl("g", {
        class: `hier-edge-group${isActiveEdge ? " active" : ""}`,
        "data-source": edge.sourceId,
        "data-target": edge.targetId,
      });
      // A colored arrowhead always matches its line, selected or not.
      const ownMarker = sourceStyle?.marker || (relation ? `url(#arrow-hier-${relation})` : "");
      eg.appendChild(
        svgEl("path", {
          d: edge.d,
          class: `hier-edge-path${relation ? " relation-" + relation : " plain"}${sourceStyle ? " source-colored" : ""}`,
          stroke: sourceStyle?.color || (relation && relations.colors[relation]) || "#858580",
          "data-own-marker": ownMarker,
          "marker-end": ownMarker || (isActiveEdge ? "url(#arrow-hier-active)" : "url(#arrow-hier)"),
        })
      );
      edgesLayer.appendChild(eg);
    }

    let selectedRowObj = null;
    state.hierNodesByPathKey = new Map();

    function renderAuxCard(node) {
      const pos = treeLayout.positions.get(node.id);
      if (!pos) return;
      if (node.type === "notice") {
        const g = svgEl("g", { class: "hier-notice-card", transform: `translate(${pos.x}, ${pos.y})` });
        g.appendChild(svgEl("rect", { x: 0, y: 0, width: pos.w, height: pos.h, class: "hier-notice-box" }));
        g.appendChild(svgEl("text", { x: 12, y: 28, class: "chip-subtitle" }, truncate(node.text, 31)));
        nodesLayer.appendChild(g);
        return;
      }
      if (node.type === "more") {
        const label = `Show ${node.step} more (${node.remaining} left)`;
        const g = svgEl("g", {
          class: "hier-more-card",
          transform: `translate(${pos.x}, ${pos.y})`,
          role: "button",
          tabindex: "0",
          "aria-label": label,
          "data-page-key": node.pageKey,
        });
        g.appendChild(svgEl("rect", { x: 0, y: 0, width: pos.w, height: pos.h, class: "hier-notice-box" }));
        g.appendChild(
          svgEl(
            "text",
            { x: 12, y: 28, class: "chip-subtitle hier-more-text" },
            label
          )
        );
        const showMore = (ev) => {
          ev.stopPropagation();
          state.hierarchyPageLimits.set(node.pageKey, node.nextLimit);
          renderHierarchyView();
          // Continue from the first card that this step revealed.
          const siblings = state.hierNodesByPathKey.get(node.pageKey)?.children ||
            state.lastHierarchyModel.sections.find((sec) => sec.id === "library")?.roots || [];
          const revealed = siblings[node.revealIndex];
          if (revealed?.type !== "node") return;
          focusHierCard(revealed.pathKey);
          ensureHierNodeVisible(revealed.pathKey);
        };
        g.addEventListener("click", showMore);
        g.addEventListener("keydown", (ev) => {
          if (ev.key !== "Enter" && ev.key !== " ") return;
          ev.preventDefault();
          showMore(ev);
        });
        nodesLayer.appendChild(g);
      }
    }

    function renderTreeCards(list) {
      for (const r of list) {
        if (r.type !== "node") {
          renderAuxCard(r);
          renderTreeCards(r.children || []);
          continue;
        }
        const pos = treeLayout.positions.get(r.id);
        if (!pos) continue;
        if (r.pathKey) state.hierNodesByPathKey.set(r.pathKey, r);

        const isSelected = state.hierarchySelectedPathKey === r.pathKey;
        if (isSelected) selectedRowObj = r;
        r.diagSummary = summarizeDiagsBadge(r.diags);
        const accent = hierAccentForSpec(r);
        const sevClass = r.diagSummary
          ? r.diagSummary.severity === "error"
            ? " hier-has-error"
            : " hier-has-warning"
          : "";
        const parseClass = r.parseError ? " hier-parse-error" : "";
        const bodyDiagCls = r.diagSummary
          ? ` has-diagnostic has-${r.diagSummary.severity}-diag`
          : "";
        const bodyRoleCls = r.isStart ? " role-entry" : "";

        const g = createCardBaseSvg({
          x: pos.x,
          y: pos.y,
          w: pos.w,
          h: pos.h,
          groupClass: `hier-card${isSelected ? " selected" : ""}${sevClass}${parseClass}`,
          groupAttrs: {
            role: "treeitem",
            "aria-level": String((r.depth || 0) + 1),
            tabindex: isSelected ? "0" : "-1",
            "data-path-key": r.pathKey,
            ...(r.expandable ? { "aria-expanded": r.expanded ? "true" : "false" } : {}),
            ...(r.defId ? { "data-def-id": r.defId } : {}),
            ...(r.filePath ? { "data-file-path": r.filePath } : {}),
          },
          bodyClass: `${bodyRoleCls}${bodyDiagCls}`.trim(),
          accent,
          pinMode: "both",
          tooltip: `${r.label} — ${r.subtitle || ""}`,
          title: r.label,
          titleX: 13,
          titleY: 22,
          titleMax: r.kindBadge && r.kindBadge.length > 5 ? 16 : 20,
          badge: r.kindBadge
            ? {
                text: r.kindBadge,
                pillBg: r.isStart ? "rgba(159, 186, 114, 0.18)" : "rgba(160, 160, 154, 0.12)",
                color: r.isStart ? WIRE.call : accent,
              }
            : null,
          subtitle: r.subtitle || "",
          subtitleY: 42,
          subtitleMax: isMixedWorkspace() && r.filePath ? 21 : 28,
          meta: r.diagSummary ? "" : r.meta || "",
          metaY: 59,
          metaMax: 28,
        });

        if (isMixedWorkspace() && r.filePath && state.sharedIndex) {
          const hierFile = state.sharedIndex.fileById.get(r.filePath);
          if (hierFile) {
            const bInfo = fileLanguageBadgeInfo(hierFile);
            appendChipLanguageBadge(g, bInfo.lang, pos.w - 10 - bInfo.width, 31, bInfo.text, bInfo.width);
          }
        }

        let nextBottomX = 13;
        if (r.parseError) {
          const pw = 86;
          const pg = svgEl("g", { class: "hier-diag-pill", transform: `translate(${nextBottomX}, 65)` });
          pg.appendChild(svgEl("rect", { x: 0, y: 0, width: pw, height: 19, class: "hier-diag-bg" }));
          pg.appendChild(svgEl("text", { x: 6, y: 13, class: "hier-diag-txt" }, `Syntax L${r.parseError.line}`));
          g.appendChild(pg);
          nextBottomX += pw + 6;
        } else if (r.diagSummary) {
          const dw = Math.min(130, Math.max(64, r.diagSummary.text.length * 6.2 + 12));
          const dg = svgEl("g", {
            class: `hier-diag-pill${r.diagSummary.severity === "warning" ? " warning" : ""}`,
            transform: `translate(${nextBottomX}, 65)`,
          });
          dg.appendChild(svgEl("title", {}, r.diagSummary.diags[0].message || "Click for issue details"));
          dg.appendChild(svgEl("rect", { x: 0, y: 0, width: dw, height: 19, class: "hier-diag-bg" }));
          dg.appendChild(svgEl("text", { x: 6, y: 13, class: "hier-diag-txt" }, truncate(r.diagSummary.text, 18)));
          dg.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.hierarchySelectedPathKey = r.pathKey;
            state.hierarchySelectedItem = r;
            renderHierarchyDetail(r);
            ensureHierNodeVisible(r.pathKey);
          });
          g.appendChild(dg);
          nextBottomX += dw + 6;
        }

        if (r.filePath) {
          const lineTxt = `L${r.line || 1}`;
          const lw = Math.max(32, lineTxt.length * 6.4 + 12);
          const lg = svgEl("g", { class: "hier-line-btn", transform: `translate(${nextBottomX}, 65)` });
          lg.appendChild(svgEl("title", {}, `Open ${r.filePath}:${r.line || 1}`));
          lg.appendChild(svgEl("rect", { x: 0, y: 0, width: lw, height: 19, class: "hier-line-bg" }));
          lg.appendChild(svgEl("text", { x: lw / 2, y: 13, "text-anchor": "middle", class: "hier-line-txt" }, lineTxt));
          lg.addEventListener("click", (ev) => {
            ev.stopPropagation();
            post({
              type: "openSource",
              filePath: r.filePath,
              line: r.line || 1,
              column: r.column || 1,
            });
          });
          g.appendChild(lg);
        }

        if (r.expandable) {
          const tg = svgEl("g", {
            class: "hier-toggle",
            role: "button",
            "aria-label": r.expanded ? `Collapse ${r.label}` : `Expand ${r.label}`,
            transform: `translate(${pos.w - 31}, 64)`,
          });
          tg.appendChild(svgEl("rect", { x: 0, y: 0, width: 22, height: 20, class: "hier-toggle-bg" }));
          tg.appendChild(
            svgEl("text", { x: 11, y: 14, "text-anchor": "middle", class: "hier-toggle-txt" }, r.expanded ? "▾" : "▸")
          );
          tg.addEventListener("click", (ev) => {
            ev.stopPropagation();
            toggleHierPathKey(r.pathKey);
            state.hierarchySelectedPathKey = r.pathKey;
            state.hierarchySelectedItem = r;
            renderHierarchyView({ focusPathKey: r.pathKey });
          });
          g.appendChild(tg);
        }

        g.addEventListener("click", (ev) => {
          ev.stopPropagation();
          state.hierarchyDetailMode = null;
          state.hierarchySelectedPathKey = r.pathKey;
          state.hierarchySelectedItem = r;
          if (r.expandable && !state.hierarchyExpanded.has(r.pathKey)) {
            state.hierarchyExpanded.add(r.pathKey);
            renderHierarchyView({ focusPathKey: r.pathKey });
          } else {
            els.hierarchyTree.querySelectorAll(".hier-card").forEach((el) => {
              const act = el.dataset.pathKey === r.pathKey;
              el.classList.toggle("selected", act);
              el.setAttribute("tabindex", act ? "0" : "-1");
            });
            els.hierarchyTree.querySelectorAll(".hier-edge-group").forEach((eg) => {
              const act = eg.dataset.target === r.pathKey;
              eg.classList.toggle("active", act);
              const ep = eg.querySelector(".hier-edge-path");
              if (ep) {
                ep.setAttribute("marker-end", ep.getAttribute("data-own-marker") ||
                  (act ? "url(#arrow-hier-active)" : "url(#arrow-hier)"));
              }
            });
            renderHierarchyDetail(r);
            ensureHierNodeVisible(r.pathKey);
          }
        });

        g.addEventListener("dblclick", (ev) => {
          ev.stopPropagation();
          if (r.filePath) {
            post({
              type: "openSource",
              filePath: r.filePath,
              line: r.line || 1,
              column: r.column || 1,
            });
          }
        });

        nodesLayer.appendChild(g);
        renderTreeCards(r.children || []);
      }
    }

    for (const sec of sections) {
      renderTreeCards(sec.roots || []);
    }

    const allTreeItems = els.hierarchyTree.querySelectorAll('[role="treeitem"]');
    if (allTreeItems.length > 0 && !selectedRowObj) {
      allTreeItems[0].setAttribute("tabindex", "0");
    }
    if (selectedRowObj) {
      state.hierarchySelectedItem = selectedRowObj;
      renderHierarchyDetail(selectedRowObj);
    } else if (!state.hierarchySelectedPathKey) {
      state.hierarchySelectedItem = null;
      if (state.hierarchyDetailMode === "nativeCursor") {
        els.hierarchyDetail?.classList.remove("closed");
      } else if (state.hierarchyDetailMode !== "coverageLimits") {
        renderHierarchyDetail(null);
      }
    } else if (state.hierarchySelectedItem) {
      renderHierarchyDetail(state.hierarchySelectedItem);
    } else {
      els.hierarchyDetail?.classList.add("closed");
    }

    if (opts.fit || !state.hierInitialFitDone) {
      fitHierarchyViewport(Boolean(opts.overviewFit));
      state.hierInitialFitDone = true;
    } else {
      if (!state.hierUserTransformed) centerHierarchyX();
      applyHierarchyTransform();
    }

    const firstKey = allTreeItems.length > 0 ? allTreeItems[0].dataset.pathKey : null;
    const ensureKey = opts.focusPathKey || (selectedRowObj ? selectedRowObj.pathKey : firstKey);
    if (ensureKey && (opts.focusPathKey || selectedRowObj || opts.fit)) {
      ensureHierNodeVisible(ensureKey);
    }

    if (opts.focusPathKey) {
      const targetEl = Array.from(allTreeItems).find((el) => el.dataset.pathKey === opts.focusPathKey);
      if (targetEl && typeof targetEl.focus === "function") {
        targetEl.focus();
      }
    }
  }

  function renderBreadcrumbs() {
    const crumbs = state.navigation.breadcrumbs || [];
    els.breadcrumbs.innerHTML = "";
    const rootName = state.graph.workspaceRoot?.split(/[\\/]/).filter(Boolean).pop() || "Project";
    const inFile = state.navigation.view === "file";
    els.btnBack.classList.toggle("hidden", !inFile);
    const current = document.createElement("span");
    current.textContent = inFile ? crumbs.at(-1)?.label || state.navigation.activeFileId : rootName;
    current.title = current.textContent;
    els.breadcrumbs.appendChild(current);
  }

  function renderCurrentView(opts = {}) {
    if (!state.graph) return;
    renderBreadcrumbs();
    const rect = els.viewport.getBoundingClientRect();
    if (state.activeTab !== "circuit" || !rect.width || !rect.height) {
      state.circuitNeedsPreserveTransform = state.circuitNeedsRender
        ? state.circuitNeedsPreserveTransform && Boolean(opts.preserveTransform)
        : Boolean(opts.preserveTransform);
      state.circuitNeedsRender = true;
      return;
    }
    state.circuitNeedsRender = false;
    state.circuitNeedsPreserveTransform = false;

    if (state.navigation.view === "file" && state.navigation.activeFileId) {
      const file = (state.graph.files || []).find((f) => f.id === state.navigation.activeFileId);
      if (file) {
        renderFileInternalView(file, opts);
        if (state.inspectorOpen && state.selectedId === file.id) inspectFileNode(file);
        return;
      }
    }
    renderWorkspaceView(opts);
  }

  function animatedZoomToFile(fileId) {
    if (state.sharedIndex?.fileById.get(fileId)?.opaqueResource) {
      const file = state.sharedIndex.fileById.get(fileId);
      inspectFileNode(file);
      openInspector();
      return;
    }
    slideTo("entering-file", { type: "openFile", fileId });
  }

  /**
   * Slide the map out, request the next view, then slide back in on a fixed timer.
   * It never waits for file data, and plain re-renders do not animate.
   */
  function slideTo(className, message) {
    if (state.isTransitioning) return;
    if (!state.preserveTraceOnNav) {
      closeInspector();
    }
    const reduceMotion =
      typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) {
      post(message);
      return;
    }
    state.isTransitioning = true;
    els.zoomLayer.classList.add(className);
    const lockSeq = state.lockSeq;
    setTimeout(() => {
      if (lockSeq === state.lockSeq) post(message);
      state.isTransitioning = false;
      const slideIn = () => els.zoomLayer.classList.remove(className);
      const fallbackTimer = setTimeout(slideIn, 80);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          clearTimeout(fallbackTimer);
          slideIn();
        });
      });
    }, 120);
  }

  function inspectRelatedFile(fileId) {
    const file = state.sharedIndex?.fileById.get(fileId);
    if (!file) return;
    if (state.navigation.view !== "workspace" && !file.opaqueResource) {
      animatedZoomToFile(file.id);
      return;
    }
    state.selectedId = file.id;
    inspectFileNode(file, fileRoleInfo(file, state.graph.workspaceEdges || []));
    openInspector();
    updateSelectionClasses();
    if (state.navigation.view === "workspace") scheduleEnsureNodeVisible(file.id);
  }

  function animatedZoomOutToWorkspace() {
    slideTo("leaving-file", { type: "goToWorkspace" });
  }

  // Shared pan & zoom interaction for Circuit Map and Hierarchy
  function bindCanvasPanZoom(vpEl, getTransform, setUserTransformed, applyFn, ignoreSelector, itemSelector, onEmptyClick) {
    if (!vpEl) return;
    let dragging = false;
    let dragMoved = false;
    let pressedAt = { x: 0, y: 0 };
    let dragStart = { x: 0, y: 0 };
    const onItem = (ev) => Boolean(ev.target?.closest?.(itemSelector));

    vpEl.addEventListener("mousedown", (ev) => {
      dragMoved = false;
      if (state.busy || ev.button !== 0 || (ignoreSelector && ev.target.closest(ignoreSelector))) return;
      const t = getTransform();
      dragging = true;
      pressedAt = { x: ev.clientX, y: ev.clientY };
      dragStart = { x: ev.clientX - t.x, y: ev.clientY - t.y };
      vpEl.classList.add("dragging");
    });

    window.addEventListener("mousemove", (ev) => {
      if (state.busy) dragging = false;
      if (!dragging) return;
      if (!dragMoved) {
        // The map holds still for a shaky click. Redrawing it here could lose the click.
        if (Math.hypot(ev.clientX - pressedAt.x, ev.clientY - pressedAt.y) <= 4) return;
        dragMoved = true;
        setUserTransformed(true);
      }
      const t = getTransform();
      t.x = ev.clientX - dragStart.x;
      t.y = ev.clientY - dragStart.y;
      applyFn();
    });

    window.addEventListener("mouseup", (ev) => {
      if (!state.busy && dragging && !dragMoved && !onItem(ev)) onEmptyClick();
      dragging = false;
      vpEl.classList.remove("dragging");
    });

    // A drag that starts and ends on the same item also sends a click. It must not select the item.
    // A key press on a button inside a card sends a click with no count, which always goes through.
    vpEl.addEventListener(
      "click",
      (ev) => {
        if (dragMoved && ev.detail > 0 && onItem(ev)) ev.stopPropagation();
        dragMoved = false;
      },
      true
    );

    vpEl.addEventListener(
      "wheel",
      (ev) => {
        if (state.busy || (ignoreSelector && ev.target.closest(ignoreSelector))) return;
        ev.preventDefault();
        const rect = vpEl.getBoundingClientRect();
        const factor = ev.deltaY < 0 ? 1.12 : 0.89;
        setUserTransformed(true);
        zoomTransformAt(vpEl, getTransform(), factor, ev.clientX - rect.left, ev.clientY - rect.top);
        applyFn();
      },
      { passive: false }
    );
  }

  bindCanvasPanZoom(
    els.viewport,
    () => state.transform,
    (v) => { state.userTransformed = v; },
    applyViewportTransform,
    "#minimap-container, #zoom-controls, #web-page-controls, #inspector",
    ".chip-group, .wire-group, .dangling-wire-group, .unknown-wire-group",
    () => {
      if (state.inspectorOpen) closeInspector();
    }
  );

  bindCanvasPanZoom(
    els.hierarchyTreeScroll,
    () => state.hierTransform,
    (v) => { state.hierUserTransformed = v; },
    applyHierarchyTransform,
    "#hierarchy-zoom-controls, #hierarchy-detail",
    ".hier-card, .hier-more-card",
    () => {
      if (state.hierarchySelectedItem || state.hierarchyDetailMode) {
        state.hierarchySelectedPathKey = null;
        state.hierarchySelectedItem = null;
        state.hierarchyDetailMode = null;
        els.hierarchyTree?.querySelectorAll(".hier-card.selected").forEach((el) => el.classList.remove("selected"));
        els.hierarchyTree?.querySelectorAll(".hier-edge-group.active").forEach((eg) => eg.classList.remove("active"));
        renderHierarchyDetail(null);
      }
    }
  );

  // Minimap click & drag navigation
  let minimapDragging = false;
  els.minimapSvg.addEventListener("mousedown", (ev) => {
    ev.stopPropagation();
    minimapDragging = true;
    panFromMinimapEvent(ev);
  });
  window.addEventListener("mousemove", (ev) => {
    if (state.busy) minimapDragging = false;
    if (!minimapDragging) return;
    panFromMinimapEvent(ev);
  });
  window.addEventListener("mouseup", () => {
    minimapDragging = false;
  });

  // Tab & Hierarchy event bindings
  if (els.tabCircuitMap) {
    els.tabCircuitMap.addEventListener("click", () => switchTab("circuit"));
  }
  if (els.tabHierarchy) {
    els.tabHierarchy.addEventListener("click", () => switchTab("hierarchy"));
  }
  if (els.viewTabs) {
    els.viewTabs.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowRight" || ev.key === "ArrowLeft" || ev.key === "Home" || ev.key === "End") {
        ev.preventDefault();
        const next =
          ev.key === "Home"
            ? "circuit"
            : ev.key === "End"
            ? "hierarchy"
            : state.activeTab === "circuit"
            ? "hierarchy"
            : "circuit";
        switchTab(next);
        const btn = next === "hierarchy" ? els.tabHierarchy : els.tabCircuitMap;
        if (btn && typeof btn.focus === "function") btn.focus();
      }
    });
  }
  if (els.btnHierBack) {
    els.btnHierBack.addEventListener("click", goBackInHierarchy);
  }
  if (els.btnHierCollapseAll) {
    els.btnHierCollapseAll.addEventListener("click", () => {
      if (state.hierHasOpenBranch) {
        collapseAllHierarchy();
      } else {
        explodeAllHierarchy();
      }
    });
  }
  if (els.btnHierDetailClose) {
    els.btnHierDetailClose.addEventListener("click", () => {
      state.hierarchySelectedPathKey = null;
      state.hierarchySelectedItem = null;
      state.hierarchyDetailMode = null;
      els.hierarchyTree?.querySelectorAll(".hier-card.selected").forEach((el) => el.classList.remove("selected"));
      renderHierarchyDetail(null);
    });
  }
  if (els.btnHierZoomIn) {
    els.btnHierZoomIn.addEventListener("click", () => {
      state.hierUserTransformed = true;
      zoomTransformAt(els.hierarchyTreeScroll, state.hierTransform, 1.2);
      applyHierarchyTransform();
    });
  }
  if (els.btnHierZoomOut) {
    els.btnHierZoomOut.addEventListener("click", () => {
      state.hierUserTransformed = true;
      zoomTransformAt(els.hierarchyTreeScroll, state.hierTransform, 0.83);
      applyHierarchyTransform();
    });
  }
  if (els.btnHierFit) {
    els.btnHierFit.addEventListener("click", () => {
      state.hierUserTransformed = false;
      fitHierarchyViewport(!state.hierOverview);
    });
  }
  if (els.hierarchyTree) {
    const activateTreeEl = (el, doFocus = true) => {
      if (!el) return;
      if (doFocus && typeof el.focus === "function") el.focus();
      if (typeof el.click === "function") el.click();
      else if (typeof MouseEvent === "function") el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    };
    els.hierarchyTree.addEventListener("keydown", (ev) => {
      const items = Array.from(els.hierarchyTree.querySelectorAll('[role="treeitem"]'));
      if (items.length === 0) return;
      const activeEl = items.find((el) => el === document.activeElement) || items.find((el) => el.dataset.pathKey === state.hierarchySelectedPathKey) || items[0];
      const idx = items.indexOf(activeEl);
      const pathKey = activeEl ? activeEl.dataset.pathKey : null;

      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        activateTreeEl(items[Math.min(items.length - 1, idx + 1)]);
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        activateTreeEl(items[Math.max(0, idx - 1)]);
      } else if (ev.key === "Home") {
        ev.preventDefault();
        activateTreeEl(items[0]);
      } else if (ev.key === "End") {
        ev.preventDefault();
        activateTreeEl(items[items.length - 1]);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        if (!activeEl || !pathKey) return;
        const expanded = activeEl.getAttribute("aria-expanded");
        if (expanded === "false") {
          state.hierarchyExpanded.add(pathKey);
          state.hierarchySelectedPathKey = pathKey;
          renderHierarchyView({ focusPathKey: pathKey });
        } else if (expanded === "true" && idx + 1 < items.length) {
          const curLevel = Number(activeEl.getAttribute("aria-level") || "1");
          const nxtLevel = Number(items[idx + 1].getAttribute("aria-level") || "1");
          if (nxtLevel > curLevel) {
            activateTreeEl(items[idx + 1]);
          }
        }
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        if (!activeEl || !pathKey) return;
        const expanded = activeEl.getAttribute("aria-expanded");
        if (expanded === "true") {
          collapseHierPathKey(pathKey);
          state.hierarchySelectedPathKey = pathKey;
          renderHierarchyView({ focusPathKey: pathKey });
        } else {
          const curLevel = Number(activeEl.getAttribute("aria-level") || "1");
          for (let j = idx - 1; j >= 0; j -= 1) {
            const pLevel = Number(items[j].getAttribute("aria-level") || "1");
            if (pLevel < curLevel) {
              activateTreeEl(items[j]);
              break;
            }
          }
        }
      } else if (ev.key === " ") {
        ev.preventDefault();
        if (!activeEl || !pathKey) return;
        if (activeEl.hasAttribute("aria-expanded")) {
          toggleHierPathKey(pathKey);
          state.hierarchySelectedPathKey = pathKey;
          renderHierarchyView({ focusPathKey: pathKey });
        }
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        if (!activeEl) return;
        const lineBtn = activeEl.querySelector(".hier-line-btn");
        if (lineBtn) {
          activateTreeEl(lineBtn, false);
        } else if (activeEl.hasAttribute("aria-expanded") && pathKey) {
          toggleHierPathKey(pathKey);
          state.hierarchySelectedPathKey = pathKey;
          renderHierarchyView({ focusPathKey: pathKey });
        }
      }
    });
  }

  // Toolbar menus. Only one is open at a time.
  const menus = [
    { btn: els.btnLevel, popover: els.levelPopover },
    { btn: els.btnView, popover: els.viewPopover },
  ].filter((menu) => menu.btn && menu.popover);

  function closeMenus(except = null) {
    let closed = null;
    for (const menu of menus) {
      if (menu === except || menu.popover.classList.contains("hidden")) continue;
      menu.popover.classList.add("hidden");
      menu.btn.setAttribute("aria-expanded", "false");
      closed = menu;
    }
    return closed;
  }

  /** Hang a menu from its own button and keep it inside the panel, even when the toolbar wraps. */
  function placeMenu(menu) {
    const EDGE = 8;
    const panel = els.app.getBoundingClientRect();
    const btn = menu.btn.getBoundingClientRect();
    const width = Math.min(260, panel.width - EDGE * 2);
    const top = btn.bottom + 4;
    menu.popover.style.width = `${width}px`;
    menu.popover.style.left = `${Math.max(panel.left + EDGE, Math.min(btn.left, panel.right - EDGE - width))}px`;
    menu.popover.style.top = `${top}px`;
    menu.popover.style.maxHeight = `${Math.max(80, panel.bottom - top - EDGE)}px`;
  }

  function placeOpenMenus() {
    for (const menu of menus) if (!menu.popover.classList.contains("hidden")) placeMenu(menu);
  }

  for (const menu of menus) {
    menu.btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      els.searchResults.classList.add("hidden");
      closeMenus(menu);
      const open = menu.popover.classList.contains("hidden");
      menu.popover.classList.toggle("hidden", !open);
      menu.btn.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) placeMenu(menu);
    });
  }

  // Toolbar, inspector, and search bindings
  els.btnBack.addEventListener("click", animatedZoomOutToWorkspace);
  els.btnFit.addEventListener("click", () => {
    state.userTransformed = false;
    fitToViewport({ overview: !state.circuitOverview });
    if (state.virtualMap) syncVirtualizedMapDom();
  });
  els.btnRefresh.addEventListener("click", requestRescan);
  document.getElementById("btn-workspace-folder")?.addEventListener("click", () => post({type:"selectWorkspaceFolder"}));
  els.btnZoomIn.addEventListener("click", () => zoomByFactor(1.2));
  els.btnZoomOut.addEventListener("click", () => zoomByFactor(0.83));
  const changeWebPage = (delta) => {
    const ctx = state.webPagingContext;
    if (!ctx || !ctx.active || state.navigation.view !== "file") return;
    const nextIdx = Math.max(0, Math.min(ctx.totalPages - 1, ctx.pageIdx + delta));
    if (nextIdx === ctx.pageIdx) return;
    state.webFilePage.set(ctx.fileId, nextIdx);
    state.selectedId = null;
    state.lastSelectionContext = null;
    closeInspector();
    renderCurrentView({ preserveTransform: false });
  };
  els.btnWebPrevPage?.addEventListener("click", () => changeWebPage(-1));
  els.btnWebNextPage?.addEventListener("click", () => changeWebPage(1));
  els.btnInspectorClose.addEventListener("click", closeInspector);

  els.btnFlow.addEventListener("click", () => {
    state.flowEnabled = !state.flowEnabled;
    setTogglePill(els.btnFlow, state.flowEnabled ? "On" : "Off", state.flowEnabled);
    els.viewport.classList.toggle("flow-disabled", !state.flowEnabled);
    // Showing the pulses restarts their animations, so set their phases again.
    if (state.flowEnabled) syncFlowPulses(true);
  });

  els.btnWireMode.addEventListener("click", () => {
    state.wireMode = state.wireMode === "detailed" ? "simple" : "detailed";
    syncWireModeUi();
    persistUiState();
    post({ type: "setWireMode", wireMode: state.wireMode });
    renderCurrentView({ preserveTransform: true });
  });

  els.btnMinimap.addEventListener("click", () => {
    state.minimapEnabled = !state.minimapEnabled;
    setTogglePill(els.btnMinimap, state.minimapEnabled ? "On" : "Off", state.minimapEnabled);
    renderMinimap();
  });

  if (els.levelSwitch) {
    const levelBtns = Array.from(els.levelSwitch.querySelectorAll(".level-btn"));
    levelBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        setExperienceLevel(btn.dataset.level);
      });
    });
    els.levelSwitch.addEventListener("keydown", (ev) => {
      const levels = presApi.EXPERIENCE_LEVELS || ["beginner", "developer", "expert"];
      const idx = levels.indexOf(state.experienceLevel);
      let nextIdx = -1;
      if (ev.key === "ArrowRight" || ev.key === "ArrowDown") {
        nextIdx = (idx + 1) % levels.length;
      } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
        nextIdx = (idx - 1 + levels.length) % levels.length;
      } else if (ev.key === "Home") {
        nextIdx = 0;
      } else if (ev.key === "End") {
        nextIdx = levels.length - 1;
      } else if (ev.key === "Enter" || ev.key === " ") {
        const focused = levelBtns.find((b) => b === document.activeElement);
        if (focused) {
          ev.preventDefault();
          setExperienceLevel(focused.dataset.level);
        }
        return;
      }
      if (nextIdx >= 0) {
        ev.preventDefault();
        const nextLevel = levels[nextIdx];
        setExperienceLevel(nextLevel);
        const targetBtn = levelBtns.find((b) => b.dataset.level === nextLevel);
        if (targetBtn && typeof targetBtn.focus === "function") {
          targetBtn.focus();
        }
      }
    });
  }

  els.searchInput.addEventListener("input", (ev) => renderSearchResults(ev.target.value));
  els.searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      const firstBtn = els.searchResults.querySelector(".search-item");
      if (firstBtn && !els.searchResults.classList.contains("hidden")) {
        firstBtn.click();
      }
    }
  });

  document.addEventListener("click", (ev) => {
    if (!ev.target.closest(".search-box")) {
      els.searchResults.classList.add("hidden");
    }
    if (!ev.target.closest(".view-menu-wrap")) {
      closeMenus();
    }
  });

  els.btnOpenSource.addEventListener("click", () => {
    if (state.openSourceTarget) {
      post({
        type: "openSource",
        filePath: state.openSourceTarget.filePath,
        line: state.openSourceTarget.line,
        column: state.openSourceTarget.column || 1,
      });
    }
  });

  document.querySelectorAll("[data-filter]").forEach((cb) => {
    cb.addEventListener("change", (ev) => {
      const key = ev.target.dataset.filter;
      closeInspector();
      state.filters[key] = Boolean(ev.target.checked);
      renderCurrentView();
    });
  });

  if (els.langFilterBar) {
    els.langFilterBar.querySelectorAll("[data-lang-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextLang = btn.dataset.langFilter || "all";
        if (state.langFilter === nextLang) return;
        state.langFilter = nextLang;
        closeInspector();
        renderLanguageFilterBar();
        if (state.activeTab === "circuit" && state.navigation.view === "file") {
          post({ type: "goToWorkspace" });
        } else {
          renderCurrentView({ preserveTransform: false });
        }
        if (state.activeTab === "hierarchy") {
          renderHierarchyView({ fit: true });
        } else {
          state.hierarchyNeedsRender = true;
        }
      });
    });
  }

  els.btnIssuesList?.addEventListener("click", () => renderAllIssuesInspector());
  els.btnIssuePrev?.addEventListener("click", () => {
    const diags = state.diagnostics || [];
    if (diags.length === 0) return;
    const cur = state.activeDiagId ? diags.findIndex((d) => d.id === state.activeDiagId) : 0;
    jumpToIssueIndex(cur <= 0 ? diags.length - 1 : cur - 1);
  });
  els.btnIssueNext?.addEventListener("click", () => {
    const diags = state.diagnostics || [];
    if (diags.length === 0) return;
    const cur = state.activeDiagId ? diags.findIndex((d) => d.id === state.activeDiagId) : -1;
    jumpToIssueIndex(cur + 1);
  });

  window.addEventListener("keydown", (ev) => {
    // Ignore the key without stopping it, so VS Code shortcuts keep working.
    if (state.busy) return;
    if (ev.key === "/" && document.activeElement !== els.searchInput) {
      ev.preventDefault();
      els.searchInput.focus();
      return;
    }
    if ((ev.key === "]" || ev.key === "[") && document.activeElement !== els.searchInput && (state.diagnostics || []).length > 0) {
      ev.preventDefault();
      if (ev.key === "]") els.btnIssueNext?.click();
      else els.btnIssuePrev?.click();
      return;
    }
    if (ev.key === "Escape") {
      const closedMenu = closeMenus();
      if (closedMenu) {
        closedMenu.btn.focus();
      } else if (!els.searchResults.classList.contains("hidden") || document.activeElement === els.searchInput) {
        els.searchResults.classList.add("hidden");
        els.searchInput.blur();
      } else if (state.activeTab === "hierarchy") {
        if (state.hierarchySelectedItem || state.hierarchyDetailMode) {
          state.hierarchySelectedPathKey = null;
          state.hierarchySelectedItem = null;
          state.hierarchyDetailMode = null;
          els.hierarchyTree?.querySelectorAll(".hier-card.selected").forEach((el) => el.classList.remove("selected"));
          renderHierarchyDetail(null);
        }
      } else if (state.inspectorOpen) {
        closeInspector();
      } else if (state.navigation.view === "file") {
        animatedZoomOutToWorkspace();
      }
    }
  });

  window.addEventListener("resize", () => {
    placeOpenMenus();
    scheduleHierReflow();
    if (state.graph && state.activeTab === "circuit") {
      restoreCircuitViewport();
    } else if (state.graph && state.activeTab === "hierarchy" && !state.hierUserTransformed) {
      fitHierarchyViewport(state.hierOverview);
      if (state.hierarchySelectedPathKey) {
        ensureHierNodeVisible(state.hierarchySelectedPathKey);
      }
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (state.graph && state.activeTab === "circuit") restoreCircuitViewport();
    }).observe(els.viewport);
    // The path inspector opening or closing also changes the hierarchy width.
    if (els.hierarchyTreeScroll) new ResizeObserver(scheduleHierReflow).observe(els.hierarchyTreeScroll);
  }

  document.getElementById("btn-native-cursor")?.addEventListener("click", () => {
    state.hierarchyDetailMode = "nativeCursor";
    state.hierDetailItemKey = null;
    state.hierarchySelectedItem = null;
    state.hierarchySelectedPathKey = null;
    renderNativeCursorDetail();
    requestNativePanel("cursor", {cursor:true});
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    // An obsolete scan may not report progress, replace the map or unlock the panel.
    if (msg && msg.scanId < state.activeScanId) return;
    try {
      handleHostMessage(event);
    } finally {
      if (msg && (msg.type === "graphData" || msg.type === "error")) setBusy(false);
    }
  });

  function handleHostMessage(event) {
    const msg = event.data;
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "nativeContextData") {
      if (msg.scanGeneration != null && msg.scanGeneration !== state.scanGeneration) return;
      const pending = nativePanels.get(msg.key);
      if (!pending || pending.requestId !== msg.requestId || pending.scanGen !== state.scanGeneration) return;
      nativePanels.set(msg.key, {requestId:msg.requestId, scanGen:state.scanGeneration, mode:pending.mode, sections:msg.sections, error:msg.error});
      if (Array.isArray(msg.reconcileOps) && msg.reconcileOps.length > 0 && state.graph && typeof relations.applyNativeReconcileOps === "function") {
        const recRes = relations.applyNativeReconcileOps(state.graph, msg.reconcileOps);
        if (recRes.changed) {
          if (typeof presApi.invalidateCallerIndex === "function") presApi.invalidateCallerIndex(state.graph);
          state.sharedIndex = buildSharedIndex(state.graph);
          rebuildSearchIndex();
          if (state.activeTab === "circuit") {
            renderCurrentView({ preserveTransform: true });
          } else {
            state.circuitNeedsPreserveTransform = true;
            state.circuitNeedsRender = true;
          }
          if (state.activeTab === "hierarchy") {
            renderHierarchyView({ preserveTransform: true });
            if (state.hierarchySelectedPathKey && state.hierNodesByPathKey.has(state.hierarchySelectedPathKey)) {
              const updatedItem = state.hierNodesByPathKey.get(state.hierarchySelectedPathKey);
              state.hierarchySelectedItem = updatedItem;
              renderHierarchyDetail(updatedItem);
            }
          } else {
            state.hierarchyNeedsRender = true;
          }
          if (state.inspectorOpen && state.lastSelectionContext) {
            const ctx = state.lastSelectionContext;
            if (ctx.type === "callable" || ctx.type === "node") {
              const f = state.sharedIndex.fileById.get(ctx.fileId);
              const cid = ctx.callableId || ctx.nodeId;
              const c = f ? (f.callables || []).find((x) => x.id === cid) : null;
              if (f && c) {
                inspectCallable(f, c);
                if (ctx.type === "node") state.lastSelectionContext = { type: "node", fileId: f.id, nodeId: cid };
              }
            } else if (ctx.type === "file") {
              const f = state.sharedIndex.fileById.get(ctx.fileId);
              if (f) inspectFileNode(f);
            }
          }
        }
      }
      refreshNativePanel(msg.key);


    } else if (msg.type === "sourceInvalidated") {
      state.activeScanId += 1; // The host retires the current scan too.
      setBusy(true, "invalidated");
      els.statusSummary.textContent = "Source changed. Updating map...";
    } else if (msg.type === "loading") {
      state.activeScanId = msg.scanId ?? state.activeScanId;
      setBusy(true);
      els.statusSummary.textContent = msg.message || "Scanning...";
    } else if (msg.type === "scanProgress") {
      if (state.busy) showScanProgress(msg);
    } else if (msg.type === "error") {
      clearStaleMap();
      els.locationHeading.textContent = "Scan failed. Click Rescan to try again.";
      els.emptyState.textContent = msg.message || "An error occurred.";
      els.emptyState.classList.remove("hidden");
      els.statusSummary.textContent = "Scan failed";
    } else if (msg.type === "graphData") {
      document.getElementById("btn-workspace-folder")?.classList.toggle("hidden", !(msg.workspaceFolderCount > 1));
      const folderButton = document.getElementById("btn-workspace-folder");
      if (folderButton) folderButton.title = "Choose workspace folder - " + (msg.graph?.workspaceRoot || "");
      nativePanels.clear();
      nativeTargets.clear();
      state.scanGeneration += 1;
      state.pendingInspectOmitted = null;
      state.pendingExpandFiles.clear();
      state.hierarchyDetailMode = null;
      closeInspector();
      state.selectedId = null;
      state.lastSelectionContext = null;
      state.cachedWorkspaceLayout = null;
      state.virtualMap = null;
      state.currentDanglingWires = [];
      state.currentUnknownWires = [];
      state.currentVisibleEdges = [];
      state.currentPositions = new Map();
      state.hierPositions = new Map();
      state.hierNodesByPathKey = new Map();
      state.lastHierarchyModel = null;
      state.traceHistory = [];
      state.activeTrace = null;
      state.activeWireGroupDiags = null;
      state.activeUnknownGroupCalls = null;
      state.dfIndex = null;
      state.searchIndex = null;
      state.workspaceColorTable = null;
      state.fileColorTables.clear();
      state.webFilePage.clear();
      state.webPagingContext = null;
      syncWebPageControls({ active: false });
      state.pendingFocusDiagId = null;
      state.pendingFocusNodeId = null;
      state.pendingFocusCallable = null;
      state.pendingFocusFileId = null;
      state.pendingFileDetailId = null;
      state.fileDetailLru = [];
      state.userTransformed = false;
      state.hierUserTransformed = false;
      state.hierInitialFitDone = false;
      state.hierarchyFocusedRoot = null;
      state.hierarchyHistory = [];
      state.hierarchySelectedPathKey = null;
      state.hierarchySelectedItem = null;
      state.hierarchyExpanded = new Set();
      state.hierarchyPageLimits.clear();
      state.hierarchyNeedsRender = true;
      if (state.activeTab !== "hierarchy" && els.hierarchyTree) {
        els.hierarchyTree.innerHTML = "";
      }
      state.langFilter = "all";
      state.activeUnknownCallId = null;
      state.activeUnknownGroupCalls = null;
      if (msg.experienceLevel) {
        state.experienceLevel = dfApi.normalizeLevel(msg.experienceLevel);
      }
      if (msg.wireMode === "simple" || msg.wireMode === "detailed") {
        state.wireMode = msg.wireMode;
      }
      syncLevelButtons(state.experienceLevel);
      syncWireModeUi();
        persistUiState();
      state.graph = msg.graph;
      state.diagnosticsMeta = msg.diagnosticsMeta || (msg.graph && msg.graph.diagnosticsMeta) || null;
      state.diagnostics = Array.isArray(msg.graph && msg.graph.diagnostics) ? msg.graph.diagnostics : [];
      state.sharedIndex = buildSharedIndex(msg.graph);
      state.dfIndex = dfApi.buildDataFlowIndex(msg.graph && msg.graph.dataFlow);
      state.navigation = msg.navigation || state.navigation;
      renderProviderNotices();
      updateIssuesNav();
      renderCurrentView();
      if (state.activeTab === "hierarchy") {
        renderHierarchyView();
      }
    } else if (msg.type === "fileDetailData") {
      const wasWaitingInitial = state.pendingFileDetailId === msg.fileId;
      applyFileDetailPayload(msg);
      if (wasWaitingInitial) {
        state.pendingFileDetailId = null;
      }
      if (state.navigation.view === "file" && state.navigation.activeFileId === msg.fileId) {
        renderCurrentView({ preserveTransform: !wasWaitingInitial });
      }
    } else if (msg.type === "expandedFileDetailData") {
      if (!state.graph || !msg.fileId) return;
      const pending = state.pendingExpandFiles.get(msg.fileId);
      if (pending) {
        if (pending.scanGen !== state.scanGeneration) return;
        if (msg.requestId !== undefined && msg.requestId !== null && msg.requestId !== pending.seq) return;
        state.pendingExpandFiles.delete(msg.fileId);
      }

      if (msg.error || !msg.file) {
        const errText = msg.error || `Could not load expanded detail for ${msg.fileId}.`;
        if (state.inspectorOpen && state.lastSelectionContext?.type === "file" && state.lastSelectionContext.fileId === msg.fileId) {
          const btn = document.getElementById("btn-web-expand-detail");
          if (btn) {
            btn.disabled = false;
            btn.textContent = "Load More Detail (up to 12k)";
          }
          const st = document.getElementById("web-expand-status");
          if (st) {
            st.className = "text-danger";
            st.textContent = errText;
          }
        } else if (state.inspectorOpen && state.lastSelectionContext?.type === "coverageLimits") {
          inspectCoverageAndLimits();
          renderLimitsStatusMessage(document.getElementById("omitted-file-preview-slot"), "error", `Failed loading ${msg.fileId}`, errText);
        } else if (state.activeTab === "hierarchy" && state.hierarchyDetailMode === "coverageLimits") {
          renderHierarchyLimitsDetail();
          renderLimitsStatusMessage(document.getElementById("hier-omitted-preview-slot"), "error", `Failed loading ${msg.fileId}`, errText);
        }
        return;
      }

      const idx = (state.graph.files || []).findIndex((f) => f.id === msg.fileId);
      if (idx >= 0) {
        state.graph.files[idx] = msg.file;
      }
      if (msg.caps && typeof msg.caps === "object") {
        state.graph.caps = { ...(state.graph.caps || {}), ...msg.caps };
      } else if (state.graph.caps) {
        const wm = msg.file.webMeta || {};
        if (!wm.elementsCapped && Array.isArray(state.graph.caps.htmlElementsCappedFiles)) {
          state.graph.caps.htmlElementsCappedFiles = state.graph.caps.htmlElementsCappedFiles.filter((e) => e.file !== msg.fileId);
        }
        if (!wm.rulesCapped && Array.isArray(state.graph.caps.cssRulesCappedFiles)) {
          state.graph.caps.cssRulesCappedFiles = state.graph.caps.cssRulesCappedFiles.filter((e) => e.file !== msg.fileId);
        }
        if (!wm.elementsCapped && !wm.rulesCapped && Array.isArray(state.graph.caps.defsTruncatedFiles)) {
          const had = state.graph.caps.defsTruncatedFiles.length > 0;
          state.graph.caps.defsTruncatedFiles = state.graph.caps.defsTruncatedFiles.filter((f) => f !== msg.fileId);
          if (had && state.graph.caps.defsTruncatedFiles.length === 0) {
            state.graph.caps.defsTruncated = false;
            if (state.graph.hierarchy) state.graph.hierarchy.defsTruncated = false;
          }
        }
      }
      if (Array.isArray(msg.providerNotices)) {
        state.graph.providerNotices = msg.providerNotices;
      }
      if (Array.isArray(msg.definitions) && state.graph.hierarchy && Array.isArray(state.graph.hierarchy.definitions)) {
        state.graph.hierarchy.definitions = state.graph.hierarchy.definitions
          .filter((d) => d.file !== msg.fileId)
          .concat(msg.definitions);
      }
      state.sharedIndex = buildSharedIndex(state.graph);
      state.fileColorTables.delete(msg.fileId);
      rebuildSearchIndex();
      renderProviderNotices();
      if (state.navigation.view === "file" && state.navigation.activeFileId === msg.fileId) {
        renderCurrentView({ preserveTransform: true });
      }
      if (state.inspectorOpen && state.lastSelectionContext?.type === "file" && state.lastSelectionContext.fileId === msg.fileId) {
        inspectFileNode(msg.file, fileRoleInfo(msg.file, state.graph.workspaceEdges || []));
      } else if (state.inspectorOpen && state.lastSelectionContext?.type === "coverageLimits") {
        inspectCoverageAndLimits();
        renderExpandedFilePreview(msg.file, document.getElementById("omitted-file-preview-slot"));
      }
      if (state.activeTab === "hierarchy") {
        renderHierarchyView({ preserveTransform: true });
        if (state.hierarchyDetailMode === "coverageLimits") {
          renderHierarchyLimitsDetail();
          renderExpandedFilePreview(msg.file, document.getElementById("hier-omitted-preview-slot"));
        }
      } else {
        state.hierarchyNeedsRender = true;
      }
    } else if (msg.type === "omittedFileDetailData") {
      if (state.pendingInspectOmitted) {
        if (state.pendingInspectOmitted.scanGen !== state.scanGeneration) return;
        if (msg.requestId !== undefined && msg.requestId !== null && msg.requestId !== state.pendingInspectOmitted.seq) return;
        state.pendingInspectOmitted = null;
      }
      document.querySelectorAll("[data-inspect-omitted]").forEach((b) => {
        b.disabled = false;
        b.textContent = "Inspect";
      });
      const previewSlot =
        state.activeTab === "hierarchy"
          ? (state.hierarchyDetailMode === "coverageLimits" ? document.getElementById("hier-omitted-preview-slot") : null)
          : (state.inspectorOpen && state.lastSelectionContext?.type === "coverageLimits" ? document.getElementById("omitted-file-preview-slot") : null);

      if (msg.error || !msg.detail) {
        const errText = msg.error || `Could not inspect ${msg.filePath || "file"}.`;
        if (previewSlot) {
          renderLimitsStatusMessage(previewSlot, "error", `Failed inspecting ${msg.filePath || "file"}`, errText);
        } else if (state.activeTab === "circuit") {
          state.lastSelectionContext = { type: "omittedFileError", filePath: msg.filePath };
          els.inspectorTitle.textContent = msg.filePath || "Omitted File";
          setOpenSourceButton(msg.filePath || null, 1);
          els.inspectorBody.innerHTML = `<div id="omitted-file-preview-slot"></div>`;
          renderLimitsStatusMessage(document.getElementById("omitted-file-preview-slot"), "error", `Failed inspecting ${msg.filePath || "file"}`, errText);
          openInspector();
        }
        return;
      }

      if (previewSlot) {
        renderOmittedFileDetail(msg.detail, previewSlot);
      } else if (state.activeTab === "circuit" && !state.inspectorOpen) {
        els.inspectorTitle.textContent = msg.filePath || "Omitted File";
        setOpenSourceButton(msg.filePath, 1);
        els.inspectorBody.innerHTML = `<div id="omitted-file-preview-slot"></div>`;
        renderOmittedFileDetail(msg.detail, document.getElementById("omitted-file-preview-slot"));
        openInspector();
      }
    } else if (msg.type === "diagnosticsPatch") {
      if (!state.graph) return;
      if (msg.diagnosticsMeta) {
        state.diagnosticsMeta = msg.diagnosticsMeta;
        state.graph.diagnosticsMeta = msg.diagnosticsMeta;
      }
      const changed = msg.replaceAll ? msg.files || {} : msg.changedFiles || {};
      const nextAll = [];
      for (const file of state.graph.files || []) {
        if (msg.replaceAll || Object.prototype.hasOwnProperty.call(changed, file.id)) {
          const items = Array.isArray(changed[file.id]) ? changed[file.id] : [];
          file.diagnostics = items;
          file.metrics = file.metrics || {};
          file.metrics.diagnosticCount = items.length;
        }
        if (Array.isArray(file.diagnostics)) {
          for (const d of file.diagnostics) nextAll.push(d);
        }
      }
      state.diagnostics = nextAll;
      state.graph.diagnostics = nextAll;
      state.graph.summary = state.graph.summary || {};
      state.graph.summary.diagnosticCount = nextAll.length;
      if (state.sharedIndex) {
        reindexSharedDiagnostics(state.sharedIndex, state.graph);
      }

      const wasInspectingDiag =
        state.inspectorOpen && state.lastSelectionContext && state.lastSelectionContext.type === "diagnostic";
      const diagMode = wasInspectingDiag ? state.lastSelectionContext.mode : null;
      const prevActiveDiagId = state.activeDiagId;

      if (wasInspectingDiag && diagMode === "wire") {
        const stillExists = prevActiveDiagId && nextAll.some((d) => d.id === prevActiveDiagId);
        if (!stillExists) {
          closeInspector();
          updateIssuesNav();
          renderCurrentView({ preserveTransform: true });
          if (state.activeTab === "hierarchy") renderHierarchyView();
          else state.hierarchyNeedsRender = true;
          return;
        }
      } else if (wasInspectingDiag && diagMode === "all" && nextAll.length === 0) {
        closeInspector();
        updateIssuesNav();
        renderCurrentView({ preserveTransform: true });
        if (state.activeTab === "hierarchy") renderHierarchyView();
        else state.hierarchyNeedsRender = true;
        return;
      }

      updateIssuesNav();
      renderCurrentView({ preserveTransform: true });
      if (state.activeTab === "hierarchy") {
        renderHierarchyView();
      } else {
        state.hierarchyNeedsRender = true;
      }

      if (wasInspectingDiag && diagMode === "wire" && prevActiveDiagId) {
        const wire = findDanglingWireForDiag(prevActiveDiagId);
        if (wire) {
          state.selectedId = wire.spec.id;
          state.activeWireGroupDiags = wire.spec.diagnostics;
          inspectDiagnostics(wire.spec.diagnostics, prevActiveDiagId);
          updateSelectionClasses();
        } else {
          const diag = nextAll.find((d) => d.id === prevActiveDiagId);
          if (diag) {
            inspectDiagnostics([diag], diag.id);
          } else {
            closeInspector();
          }
        }
      } else if (wasInspectingDiag && diagMode === "all") {
        if (prevActiveDiagId && !nextAll.some((d) => d.id === prevActiveDiagId)) {
          state.activeDiagId = nextAll[0] ? nextAll[0].id : null;
        }
        renderAllIssuesInspector();
      } else if (state.inspectorOpen && state.lastSelectionContext && state.lastSelectionContext.type === "file") {
        const file = state.sharedIndex
          ? state.sharedIndex.fileById.get(state.lastSelectionContext.fileId)
          : (state.graph.files || []).find((f) => f.id === state.lastSelectionContext.fileId);
        if (file) {
          inspectFileNode(file, fileRoleInfo(file, state.graph.workspaceEdges || []));
        }
      }
    } else if (msg.type === "navigationUpdate") {
      const keepTrace = state.preserveTraceOnNav && state.activeTrace;
      const prevNavFileId = state.navigation.activeFileId;
      state.preserveTraceOnNav = false;
      if (!keepTrace) {
        state.selectedId = null;
        state.lastSelectionContext = null;
        closeInspector();
      }
      if (msg.fileDetail) {
        applyFileDetailPayload(msg.fileDetail);
      }
      state.navigation = msg.navigation || state.navigation;
      if (state.navigation.view !== "file" || state.navigation.activeFileId !== prevNavFileId) {
        state.webFilePage.clear();
      }
      renderCurrentView();
      if (keepTrace) {
        openInspector();
        renderValueTraceInspector();
        applyTraceHighlight();
      }
    } else if (msg.type === "levelData") {
      if (msg.level) {
        state.experienceLevel = dfApi.normalizeLevel(msg.level);
        syncLevelButtons(state.experienceLevel);
      }
      refreshCurrentContextForLevel();

    }
  }

  syncLevelButtons(state.experienceLevel);
  syncWireModeUi();
  post({ type: "ready" });
})();
