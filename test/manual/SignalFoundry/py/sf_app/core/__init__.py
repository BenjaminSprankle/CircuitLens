"""Core primitives re-exported for package-alias resolution."""

from sf_app.core.config import RoutePolicy, TelemetryConfig, load_policy
from sf_app.core.registry import ChannelRouter, NodeRegistry
from sf_app.core.signal_math import compute_frame_hash, fold_signal_tree, normalize_signal

__all__ = [
    "ChannelRouter",
    "NodeRegistry",
    "RoutePolicy",
    "TelemetryConfig",
    "compute_frame_hash",
    "fold_signal_tree",
    "load_policy",
    "normalize_signal",
]
