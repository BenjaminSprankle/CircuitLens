import { stepB } from "./cycle_b.js";

export function stepA(n: number): number {
  return n > 0 ? stepB(n - 1) : 0;
}
