"""Batch scheduler (diamond right branch depending on config and registry)."""

from __future__ import annotations

from typing import Callable

from sf_app.core.config import TelemetryConfig, load_policy
from sf_app.core.registry import ChannelRouter, NodeRegistry


class BatchScheduler:
    """Schedules telemetry batches and invokes dynamic hook callbacks."""

    def __init__(self, config: TelemetryConfig | None = None) -> None:
        self.config = config or load_policy()
        self.router = ChannelRouter()
        self.registry = NodeRegistry()

    def register_anomaly_hook(self, name: str, fn: Callable[[int, float], None]) -> None:
        self.registry.register_callback(name, fn)

    def dispatch_with_hook(self, hook_name: str, channel_id: int, residual: float) -> bool:
        if residual >= self.config.anomaly_threshold:
            return self.registry.dispatch(hook_name, channel_id, residual)
        return False
