"""Core node and callback registry (duplicate basename: core/registry.py)."""

from __future__ import annotations

from typing import Callable


AnomalyHook = Callable[[int, float], None]


class ChannelRouter:
    """Maps logical telemetry channels to physical topology node IDs."""

    def __init__(self) -> None:
        self._routes: dict[int, tuple[int, int]] = {}

    def bind(self, channel_id: int, src_node: int, dst_node: int) -> None:
        self._routes[channel_id] = (src_node, dst_node)

    def resolve(self, channel_id: int) -> tuple[int, int]:
        return self._routes.get(channel_id, (0, 1))

    def reset_state(self) -> None:
        self._routes.clear()


class NodeRegistry:
    """Tracks dynamic unresolved anomaly hooks by name."""

    def __init__(self) -> None:
        self._hooks: dict[str, AnomalyHook] = {}

    def register_callback(self, name: str, hook: AnomalyHook) -> None:
        self._hooks[name] = hook

    def dispatch(self, name: str, channel_id: int, score: float) -> bool:
        callback = self._hooks.get(name)
        if callback is None:
            return False
        callback(channel_id, score)
        return True
