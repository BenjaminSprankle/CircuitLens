import { EventBus, publishEvent as emitPulse, formatSummary } from "#pulse-shared/bus";
import { computeTrend as calcTrend } from "@metrics/calculator.mjs";
import legacyBridge from "./legacy_bridge.cjs";

export function startDashboard(samples, mode, handlers) {
  const bus = new EventBus("dashboard");
  try {
    const trend = calcTrend(samples);
    const badge = legacyBridge.formatBadge(trend);
    const summary = formatSummary(trend);
    bus.publish("trend", summary);
    emitPulse("ready", badge);
    if (mode === "custom") {
      handlers[mode](summary);
    }
    probeHardwareBus(mode);
    return summary;
  } catch (err) {
    console.error(err);
    return "";
  }
}

document.addEventListener("DOMContentLoaded", () => {
  startDashboard([10, 20, 30], "normal", {});
});
