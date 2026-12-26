"""Metrics collector (diamond left branch depending on config and signal_math)."""

from __future__ import annotations

from sf_app.core.config import TelemetryConfig, load_policy
from sf_app.core.signal_math import compute_frame_hash, normalize_signal


class MetricsCollector:
    """Computes channel quality scores against active TelemetryConfig."""

    def __init__(self, config: TelemetryConfig | None = None) -> None:
        self.config = config or load_policy()
        self.history: list[tuple[str, float]] = []

    def compute_score(self, channel_id: int, amplitudes: list[float]) -> float:
        norm = normalize_signal(amplitudes)
        digest = compute_frame_hash(channel_id, norm)
        energy = sum(x * x for x in norm) / max(len(norm), 1)
        score = round(energy * 100.0, 3)
        self.history.append((digest, score))
        return score

    def reset_state(self) -> None:
        self.history.clear()
