"""Hard negative control: duplicate symbol names, never imported or executed."""

from __future__ import annotations


class ChannelRouter:
    """Decoy class sharing name with sf_app.core.registry.ChannelRouter."""

    def resolve(self, channel_id: int) -> tuple[int, int]:
        return (channel_id, channel_id)


def compute_frame_hash(channel_id: int, samples: list[float]) -> str:
    return f"decoy-{channel_id}-{len(samples)}"


def normalize_signal(values: list[float]) -> list[float]:
    return list(values)


def reset_state() -> str:
    return "decoy-never-called"
