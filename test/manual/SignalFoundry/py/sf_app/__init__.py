"""SignalFoundry offline telemetry and routing simulation package."""

from sf_app.core import ChannelRouter, TelemetryConfig, compute_frame_hash
import sf_app.core as core_alias

__all__ = ["ChannelRouter", "TelemetryConfig", "compute_frame_hash", "core_alias"]
__version__ = "1.0.0"
