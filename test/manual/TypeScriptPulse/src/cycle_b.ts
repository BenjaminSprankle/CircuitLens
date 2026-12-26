import { stepA } from "./cycle_a.js";

export function stepB(n: number): number {
  return n > 1 ? stepA(n - 1) : 1;
}
