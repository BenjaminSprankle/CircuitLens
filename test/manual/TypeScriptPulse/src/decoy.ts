// Decoy comment: import { missing } from "./cycle_a.js";
const decoyPattern = /import\s+x\s+from\s+"\.\/app"/;
const decoyText = `import("./app.js")`;

export function untouchedDecoy(x: number): number {
  return x + Number(decoyPattern.test(decoyText));
}
