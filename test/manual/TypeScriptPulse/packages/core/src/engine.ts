import type { SignalPacket } from "./contracts.js";

export interface Processor {
  process(val: number): number;
}

export class ScaleProcessor implements Processor {
  process(val: number): number {
    return val * 2;
  }
}

export function formatValue(v: number): string;
export function formatValue(v: string): string;
export function formatValue(v: number | string): string {
  return `[${v}]`;
}

export function runPacket<T extends SignalPacket>(pkt: T, onDone: (out: string) => void): string {
  const proc = new ScaleProcessor();
  const scaled = proc.process(pkt.value);
  const formatted = formatValue(scaled);
  onDone(formatted);
  return formatted;
}
