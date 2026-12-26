"""Signal math utilities and recursive tree aggregation."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field


@dataclass
class SignalNode:
    node_id: str
    amplitude: float
    children: list[SignalNode] = field(default_factory=list)


def normalize_signal(values: list[float], floor: float = 1e-6) -> list[float]:
    """Normalize amplitudes by peak magnitude."""
    if not values:
        return []
    peak = max(max(abs(v) for v in values), floor)
    return [v / peak for v in values]


def compute_frame_hash(channel_id: int, samples: list[float]) -> str:
    """Compute deterministic frame fingerprint."""
    payload = f"{channel_id}:" + ",".join(f"{s:.4f}" for s in samples)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def fold_signal_tree(node: SignalNode, depth: int = 0, max_depth: int = 12) -> float:
    """Recursively aggregate signal amplitudes with explicit depth termination."""
    if depth >= max_depth:
        return node.amplitude
    total = node.amplitude
    for child in node.children:
        total += 0.5 * fold_signal_tree(child, depth + 1, max_depth)
    return total
