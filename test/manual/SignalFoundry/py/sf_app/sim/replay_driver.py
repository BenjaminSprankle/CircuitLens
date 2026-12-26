"""Entry path #3: offline replay driver using compatibility package aliases."""

from __future__ import annotations

import os
import sys
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from sf_app.compat import metrics_alias, orchestrator_alias


def run_replay() -> dict[str, object]:
    os.environ.setdefault("SF_MODE", "replay")
    collector = metrics_alias.MetricsCollector()
    local_score = collector.compute_score(11, [3.0, 6.0, 9.0])
    orch = orchestrator_alias.Orchestrator()
    native_out = orch.run_batch(channel_id=11, amplitudes=[3.0, 6.0, 29.5, 4.0])
    return {"local_score": local_score, "native_out": native_out}


def main() -> int:
    summary = run_replay()
    print(f"replay_ok score={summary['local_score']} anomalies={summary['native_out']['anomaly_count']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
