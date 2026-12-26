"""Runtime dispatcher participating in a safe deferred import cycle with recovery."""

from __future__ import annotations

from typing import Any


def dispatch_frame_event(channel_id: int, residual: float, limit: float) -> dict[str, Any]:
    if residual > limit * 1.5:
        from sf_app.engine.recovery import escalate_fault

        return escalate_fault(channel_id, residual)
    return {"channel_id": channel_id, "status": "nominal", "residual": residual}


def reset_state() -> str:
    return "dispatcher-cleared"
