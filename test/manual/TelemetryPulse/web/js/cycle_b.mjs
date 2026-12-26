import { pingCycleA } from "./cycle_a.mjs";

export function pingCycleB(depth) {
  if (depth <= 0) return 1;
  return pingCycleA(depth - 1);
}
