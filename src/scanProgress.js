/**
 * Scan progress for the CircuitLens panel. Counts only work that has finished.
 *
 * Phases without a known total report no counts, so the panel shows an
 * indeterminate bar. The "analyzing" phase counts eligible files, each once.
 * @param {(update: object) => void} [onProgress]
 */
function createScanProgress(onProgress) {
  const enabled = typeof onProgress === "function";
  let eligible = null;
  let lastPercent = 0;
  const finished = new Set();

  const reportFiles = () => {
    const percent = Math.floor((finished.size / eligible.size) * 100);
    // At most one update per whole percent, however large the workspace is.
    // Below 1% the panel keeps showing activity instead of a misleading 0%.
    if (percent === lastPercent) return;
    lastPercent = percent;
    onProgress({ phase: "analyzing", completed: finished.size, total: eligible.size, unit: "files" });
  };

  return {
    /** Enter a phase, optionally with a labeled count such as "2 of 7 languages". */
    phase(phase, counts = {}) {
      if (enabled) onProgress({ phase, ...counts });
    },
    /** Start counting files. Pass null when the eligible total is not known. */
    startFiles(files) {
      if (!enabled) return;
      eligible = files && files.length > 0 ? new Set(files) : null;
      onProgress({ phase: "analyzing" });
    },
    filesDone(files) {
      if (!enabled || !eligible) return;
      for (const file of files) if (eligible.has(file)) finished.add(file);
      reportFiles();
    },
    /** Let queued updates reach the panel before a long synchronous step. */
    async flush() {
      if (enabled) await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

/**
 * Report each file once its last queued item has finished. Files with nothing
 * queued are already finished.
 * @param {(files: string[]) => void} [onFilesDone]
 */
function trackFileQueue(onFilesDone, files, queuedFiles) {
  if (typeof onFilesDone !== "function") return { start() {}, finish() {} };
  const remaining = new Map(Array.from(files, (file) => [file, 0]));
  for (const file of queuedFiles) remaining.set(file, (remaining.get(file) || 0) + 1);
  onFilesDone(Array.from(remaining.keys()).filter((file) => remaining.get(file) === 0));
  let current = null;
  const finish = () => {
    if (current === null) return;
    const left = remaining.get(current) - 1;
    remaining.set(current, left);
    if (left === 0) onFilesDone([current]);
    current = null;
  };
  return {
    start(file) {
      finish();
      current = file;
    },
    finish,
  };
}

module.exports = { createScanProgress, trackFileQueue };
