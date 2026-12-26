"""Entry path #1: offline web template rendering and telemetry endpoint simulator."""

from __future__ import annotations

import json
import sys
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from sf_app.engine.orchestrator import Orchestrator
from sf_app.service.template_loader import TemplateLoader


def build_offline_response(amplitudes: list[float] | None = None) -> dict[str, object]:
    loader = TemplateLoader()
    orch = Orchestrator()
    result = orch.run_batch(channel_id=7, amplitudes=amplitudes or [12.0, 14.5, 42.0, 13.0])
    rendered_html = loader.render_dashboard(
        summary_text=f"Score={result['score']} Cost={result['native']['route_cost']:.2f}",
        row_text=f"ch=7 anomalies={result['anomaly_count']}",
    )
    page_sizes = loader.render_all_pages()
    return {
        "result": result,
        "dashboard_bytes": len(rendered_html),
        "pages_loaded": len(page_sizes),
    }


def main() -> int:
    payload = build_offline_response()
    print(json.dumps(payload, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
