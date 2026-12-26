const path = require("path");

/**
 * Pure state machine for CircuitLens navigation (workspace map <-> file internal view),
 * breadcrumbs, filters, and source-file jump resolution.
 */
class NavigationState {
  /**
   * @param {object} graph - Output of analyzeWorkspace()
   */
  constructor(graph) {
    this.graph = graph || { workspaceRoot: "", files: [], workspaceEdges: [] };
    this.fileIndex = new Map();
    for (const file of this.graph.files || []) {
      this.fileIndex.set(file.id, file);
    }

    this.view = "workspace";
    this.activeFileId = null;
    this.history = [];
    this.selected = null;
    this.filters = {
      resolved: true,
      external: true,
      unresolved: true,
      dynamic: true,
      unknownCall: true,
      broken: true,
    };
  }

  /**
   * Zoom into a file's internal circuit view.
   * @param {string} fileId
   * @returns {{ok: boolean, view: string, activeFileId: string|null, error?: string}}
   */
  openFile(fileId) {
    if (!this.fileIndex.has(fileId)) {
      return {
        ok: false,
        view: this.view,
        activeFileId: this.activeFileId,
        error: `File not found in workspace graph: ${fileId}`,
      };
    }

    if (this.view === "file" && this.activeFileId && this.activeFileId !== fileId) {
      this.history.push(this.activeFileId);
    }
    this.view = "file";
    this.activeFileId = fileId;
    this.selected = {
      type: "file",
      id: fileId,
      filePath: fileId,
      line: 1,
    };
    return {
      ok: true,
      view: this.view,
      activeFileId: this.activeFileId,
    };
  }

  /**
   * Step back one level (previous file if navigated file-to-file, otherwise workspace map).
   */
  goBack() {
    if (this.history.length > 0) {
      const prev = this.history.pop();
      this.view = "file";
      this.activeFileId = prev;
      this.selected = {
        type: "file",
        id: prev,
        filePath: prev,
        line: 1,
      };
      return { view: this.view, activeFileId: this.activeFileId };
    }
    return this.goToWorkspace();
  }

  /**
   * Return directly to the top-level workspace circuit map.
   */
  goToWorkspace() {
    const previousFileId = this.activeFileId;
    this.view = "workspace";
    this.activeFileId = null;
    this.history = [];
    this.selected = previousFileId
      ? { type: "file", id: previousFileId, filePath: previousFileId, line: 1 }
      : null;
    return { view: this.view, activeFileId: null };
  }

  /**
   * Select a file, internal component, input, output, or edge for inspection.
   * @param {object|null} item
   */
  select(item) {
    this.selected = item || null;
    return this.selected;
  }

  /**
   * Toggle visibility filter for a link status category.
   * @param {"resolved"|"external"|"unresolved"|"dynamic"} key
   */
  toggleFilter(key) {
    if (Object.prototype.hasOwnProperty.call(this.filters, key)) {
      this.filters[key] = !this.filters[key];
    }
    return { ...this.filters };
  }

  /**
   * Return breadcrumbs for the top navigation bar.
   */
  getBreadcrumbs() {
    const crumbs = [{ label: "Workspace Map", view: "workspace", fileId: null }];
    if (this.view === "file" && this.activeFileId) {
      crumbs.push({
        label: this.activeFileId,
        view: "file",
        fileId: this.activeFileId,
      });
    }
    return crumbs;
  }

  /**
   * Resolve a source-open request to an absolute path and 1-based line/column inside workspaceRoot.
   * Prevents escaping the workspace root.
   * @param {string} relPath
   * @param {number} [line=1]
   * @param {number} [column=1]
   * @returns {{ok: boolean, absolutePath?: string, line?: number, column?: number, error?: string}}
   */
  resolveSourceLocation(relPath, line = 1, column = 1) {
    if (!relPath || typeof relPath !== "string") {
      return { ok: false, error: "Missing relative file path." };
    }
    const root = path.resolve(this.graph.workspaceRoot || ".");
    const target = path.resolve(root, relPath);
    const relativeCheck = path.relative(root, target);
    if (relativeCheck.startsWith("..") || path.isAbsolute(relativeCheck)) {
      return { ok: false, error: "Refused to open file outside the scanned workspace." };
    }
    const safeLine = Number.isInteger(line) && line >= 1 ? line : 1;
    const safeColumn = Number.isInteger(column) && column >= 1 ? column : 1;
    return {
      ok: true,
      absolutePath: target,
      line: safeLine,
      column: safeColumn,
    };
  }

  /**
   * Return the active file object when in file view.
   */
  getActiveFile() {
    if (this.view !== "file" || !this.activeFileId) {
      return null;
    }
    return this.fileIndex.get(this.activeFileId) || null;
  }

  /**
   * Serialize current UI navigation snapshot.
   */
  getSnapshot() {
    return {
      view: this.view,
      activeFileId: this.activeFileId,
      breadcrumbs: this.getBreadcrumbs(),
      selected: this.selected,
      filters: { ...this.filters },
    };
  }
}

module.exports = {
  NavigationState,
};
