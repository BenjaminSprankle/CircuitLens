export function triggerDemoFault(value: number): number {
  if (value < 0) {
    throw new Error(`Demo TypeScript fault for value=${value}`);
  }
  return value * 3;
}

if (typeof require !== "undefined" && require.main === module) {
  triggerDemoFault(-1);
}
