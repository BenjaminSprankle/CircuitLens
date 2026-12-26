import type { ViewState } from "@app/types";
import { runPacket } from "@pulse/core";
import { legacyScale } from "./legacy.cts";
import { DashboardPanel } from "./widget.tsx";
import { LegacyBadge } from "./legacy_jsx.jsx";
import { stepA } from "./cycle_a.js";

export async function bootDashboard(score: number): Promise<string> {
  const scaled = legacyScale(score);
  const state: ViewState = { title: "pulse", score: scaled };
  const packetOut = runPacket({ id: "p1", value: scaled }, (res) => {
    void res;
  });
  stepA(2);
  DashboardPanel({ state, onSelect: (_msg) => {} });
  LegacyBadge({ count: scaled });
  return packetOut;
}

if (typeof require !== "undefined" && require.main === module) {
  void bootDashboard(5);
}
