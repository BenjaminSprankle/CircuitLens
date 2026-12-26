"""Plugin registry (duplicate basename: plugins/registry.py)."""

from __future__ import annotations

from typing import Callable


class PluginRegistry:
    """Stores callable telemetry post-processors."""

    def __init__(self) -> None:
        self._plugins: dict[str, Callable[[dict], dict]] = {}

    def register(self, plugin_id: str, fn: Callable[[dict], dict]) -> None:
        self._plugins[plugin_id] = fn

    def compute_score(self, plugin_id: str, payload: dict) -> dict:
        fn = self._plugins.get(plugin_id)
        if fn is None:
            return payload
        return fn(payload)
