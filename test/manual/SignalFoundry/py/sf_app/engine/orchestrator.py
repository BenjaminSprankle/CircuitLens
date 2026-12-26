"""Orchestrator (diamond join of metrics, scheduler, native_bridge, and router alias)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable

import sf_app.engine.router as rtr
from sf_app.core.config import TelemetryConfig, load_policy
from sf_app.core.metrics import MetricsCollector
from sf_app.core.scheduler import BatchScheduler
from sf_app.core.signal_math import SignalNode, fold_signal_tree
from sf_app.engine.native_bridge import NativeEngineBridge


@dataclass
class ZoneLoad:
    zone_id: str
    load: float
    subzones: list[ZoneLoad]


def aggregate_zone_loads(zone: ZoneLoad, depth: int = 0, max_depth: int = 8) -> float:
    """Recursive zone load aggregator with bounded depth termination."""
    if depth >= max_depth:
        return zone.load
    return zone.load + sum(aggregate_zone_loads(child, depth + 1, max_depth) for child in zone.subzones)


class Orchestrator:
    """Coordinates native signal pipeline, metrics, scheduling, and routing."""

    def __init__(self, config: TelemetryConfig | None = None, anomaly_hook: Callable[[int, float], None] | None = None) -> None:
        self.config = config or load_policy()
        self.metrics = MetricsCollector(self.config)
        self.scheduler = BatchScheduler(self.config)
        self.planner = rtr.RoutePlanner()
        self.bridge = NativeEngineBridge(threshold=self.config.anomaly_threshold, node_count=6)
        self.anomalies: list[tuple[int, float]] = []

        def _default_hook(channel_id: int, residual: float) -> None:
            self.anomalies.append((channel_id, residual))

        active_hook = anomaly_hook or _default_hook
        self.scheduler.register_anomaly_hook("primary", active_hook)
        self.bridge.set_anomaly_callback(active_hook)

        self.bridge.register_route(0, 1, 2.0, 120.0)
        self.bridge.register_route(1, 4, 3.5, 180.0)
        self.bridge.register_route(0, 2, 1.8, 90.0)
        self.bridge.register_route(2, 4, 2.4, 210.0)

    def run_batch(self, channel_id: int, amplitudes: list[float]) -> dict[str, Any]:
        score = self.metrics.compute_score(channel_id, amplitudes)
        samples = [
            (channel_id, 1000 + idx * 500, amp, 0.25, 0 if abs(amp) < 35.0 else 2)
            for idx, amp in enumerate(amplitudes)
        ]
        native_report = self.bridge.process_samples(samples, src_node=0, dst_node=4)
        event = self.planner.evaluate_event(channel_id, float(native_report["peak_amplitude"]), self.config.anomaly_threshold)
        tree = SignalNode(
            node_id=f"ch-{channel_id}",
            amplitude=score,
            children=[SignalNode(node_id="leaf-a", amplitude=amplitudes[0] if amplitudes else 0.0)],
        )
        folded = fold_signal_tree(tree)
        return {
            "channel_id": channel_id,
            "score": score,
            "folded_energy": round(folded, 3),
            "native": native_report,
            "event": event,
            "anomaly_count": len(self.anomalies),
        }
