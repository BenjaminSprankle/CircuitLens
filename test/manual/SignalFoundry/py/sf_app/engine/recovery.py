"""Fault recovery module forming a mutual import cycle with dispatcher."""

from __future__ import annotations

from typing import Any

import sf_app.engine.dispatcher as disp


def escalate_fault(channel_id: int, residual: float) -> dict[str, Any]:
    if residual > 50.0:
        state = disp.reset_state()
        return {"channel_id": channel_id, "status": "reset", "detail": state}
    return {"channel_id": channel_id, "status": "degraded", "residual": residual}
