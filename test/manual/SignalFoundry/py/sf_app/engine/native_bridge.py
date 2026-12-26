"""Bridge to the compiled CPython C API extension `signalfoundry_native`."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Any, Callable


def _load_native_module() -> Any:
    native_dir = os.environ.get("SF_NATIVE_DIR")
    if native_dir:
        resolved = str(Path(native_dir).resolve())
        if resolved not in sys.path:
            sys.path.insert(0, resolved)
    import signalfoundry_native

    return signalfoundry_native


class NativeEngineBridge:
    """Wraps C++ SignalPipeline capsule and forwards Python callbacks."""

    def __init__(self, threshold: float = 15.0, node_count: int = 8) -> None:
        self._native = _load_native_module()
        self._capsule = self._native.create_pipeline(threshold=threshold, node_count=node_count)

    def register_route(self, from_node: int, to_node: int, latency_ms: float, capacity_mbps: float) -> None:
        self._native.register_route(self._capsule, from_node, to_node, latency_ms, capacity_mbps)

    def set_anomaly_callback(self, callback: Callable[[int, float], None] | None) -> None:
        self._native.set_anomaly_callback(self._capsule, callback)

    def process_samples(
        self,
        samples: list[tuple[int, int, float, float, int]],
        src_node: int,
        dst_node: int,
    ) -> dict[str, Any]:
        return self._native.process_samples(
            pipeline=self._capsule,
            samples=samples,
            src_node=src_node,
            dst_node=dst_node,
        )
