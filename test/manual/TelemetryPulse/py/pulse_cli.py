from pathlib import Path
from py.pipeline import process_telemetry_batch
from py.formatters import render_cli_summary

DASHBOARD_TEMPLATE = Path(__file__).resolve().parent.parent / "web" / "dashboard.html"


def launch_pulse(samples, mode="rms"):
    # Decoy comment only: web/unused_page.html should never be linked
    report = process_telemetry_batch(samples, mode=mode)
    return render_cli_summary(report, template_path=str(DASHBOARD_TEMPLATE))


if __name__ == "__main__":
    print(launch_pulse([12.5, 18.0, 24.5]))
