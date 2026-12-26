import { pingCycleB } from "./cycle_b.mjs";

export function pingCycleA(depth) {
  if (depth <= 0) return 0;
  return pingCycleB(depth - 1);
}
