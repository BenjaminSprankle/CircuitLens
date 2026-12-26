"""Entry point orchestrating ingestion, anomaly detection, and reporting."""

from models import DEFAULT_THRESHOLD
from pipeline.ingest import load_readings
from pipeline.transform import detect_anomalies
from reporting.formatter import format_report


SAMPLE_PAYLOAD = [
    '{"sensor_id": "core-1", "value": 62.5}',
    '{"sensor_id": "core-2", "value": 88.0}',
    '{"sensor_id": "core-3", "value": 130.0}',
]


def run_pipeline(raw_lines: list[str], threshold: float = DEFAULT_THRESHOLD) -> str:
    """Execute the full telemetry processing pipeline."""
    readings = load_readings(raw_lines)
    alerts = detect_anomalies(readings, threshold=threshold)
    return format_report(alerts)


def main() -> None:
    report = run_pipeline(SAMPLE_PAYLOAD)
    print(report)


if __name__ == "__main__":
    main()
