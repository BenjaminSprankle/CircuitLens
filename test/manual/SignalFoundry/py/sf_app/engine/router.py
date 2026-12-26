"""Route planner using conditional typing imports and dispatcher delegation."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sf_app.engine.dispatcher import dispatch_frame_event

if TYPE_CHECKING:
    from sf_app.core.config import RoutePolicy


class RoutePlanner:
    def __init__(self, policy: RoutePolicy | None = None) -> None:
        self.policy = policy
        self._active_paths: dict[str, tuple[int, int]] = {}

    def register_path(self, label: str, src: int, dst: int) -> None:
        self._active_paths[label] = (src, dst)

    def evaluate_event(self, channel_id: int, residual: float, limit: float) -> dict:
        return dispatch_frame_event(channel_id, residual, limit)


def reset_state() -> None:
    """Module-level reset helper (duplicate identifier)."""
    return None
