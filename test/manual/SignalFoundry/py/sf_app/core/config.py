"""Configuration and runtime policy (diamond dependency root)."""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass


@dataclass(frozen=True)
class RoutePolicy:
    max_hops: int
    congestion_weight: float
    strict_bounds: bool


@dataclass(frozen=True)
class TelemetryConfig:
    anomaly_threshold: float
    window_size: int
    mode: str
    platform_tag: str


def load_policy() -> TelemetryConfig:
    """Build runtime TelemetryConfig using conditional environment rules."""
    mode = os.environ.get("SF_MODE", "batch")
    if mode == "replay":
        threshold = 9.5
        window = 16
    else:
        threshold = 15.0
        window = 32

    if sys.platform == "win32":
        platform_tag = "win-x64"
    else:
        platform_tag = "posix-generic"

    return TelemetryConfig(
        anomaly_threshold=threshold,
        window_size=window,
        mode=mode,
        platform_tag=platform_tag,
    )
