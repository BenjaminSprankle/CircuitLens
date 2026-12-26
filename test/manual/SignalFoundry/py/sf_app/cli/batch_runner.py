"""Entry path #2: CLI batch simulation runner."""

from __future__ import annotations

import json
import sys
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from sf_app import TelemetryConfig, core_alias
from sf_app.engine.orchestrator import Orchestrator, ZoneLoad, aggregate_zone_loads
from sf_app.plugins.registry import PluginRegistry


def run_cli_batch() -> dict[str, object]:
    cfg: TelemetryConfig = core_alias.load_policy()
    plugins = PluginRegistry()
    plugins.register("tag_batch", lambda d: {**d, "tagged": True})

    seen_callbacks: list[tuple[int, float]] = []
    orch = Orchestrator(config=cfg, anomaly_hook=lambda ch, score: seen_callbacks.append((ch, score)))
    batch_out = orch.run_batch(channel_id=3, amplitudes=[8.0, 9.2, 55.0, 10.1])
    tagged = plugins.compute_score("tag_batch", batch_out)

    root_zone = ZoneLoad(
        zone_id="plant-north",
        load=12.5,
        subzones=[ZoneLoad("bay-1", 4.0, []), ZoneLoad("bay-2", 6.5, [])],
    )
    total_load = aggregate_zone_loads(root_zone)
    return {
        "mode": cfg.mode,
        "platform": cfg.platform_tag,
        "total_zone_load": total_load,
        "callbacks": seen_callbacks,
        "tagged": tagged,
    }


def main() -> int:
    print(json.dumps(run_cli_batch(), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
