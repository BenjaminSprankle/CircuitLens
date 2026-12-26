import { publishEvent } from "#pulse-shared/bus";
import { pingCycleA } from "./cycle_a.mjs";

export function renderReportsView(limit) {
  publishEvent("reports", limit);
  return pingCycleA(limit);
}
