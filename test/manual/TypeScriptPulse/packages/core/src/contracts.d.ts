export interface SignalPacket {
  id: string;
  value: number;
}

export declare function normalizeReading(raw: number): number;
