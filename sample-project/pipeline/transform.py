"""Transforms sensor readings into threshold alerts."""

from models import Alert, CriticalAlert, DEFAULT_THRESHOLD, SensorReading


class AnomalyDetector:
    """Evaluates normalized readings against warning and critical thresholds."""

    def __init__(self, threshold: float = DEFAULT_THRESHOLD) -> None:
        self.threshold = threshold
        self.critical_threshold = threshold * 1.5

    def evaluate(self, reading: SensorReading) -> Alert | None:
        if reading.value >= self.critical_threshold:
            return CriticalAlert(reading.sensor_id, reading.value, self.critical_threshold)
        if reading.value > self.threshold:
            return Alert(reading.sensor_id, reading.value, self.threshold)
        return None


def filter_valid_readings(readings: list[SensorReading]) -> list[SensorReading]:
    """Filter out out-of-bounds sensor readings."""
    return [r for r in readings if r.is_within_bounds()]


def detect_anomalies(readings: list[SensorReading], threshold: float = DEFAULT_THRESHOLD) -> list[Alert]:
    """Run validation and anomaly detection across a batch of readings."""
    valid = filter_valid_readings(readings)
    detector = AnomalyDetector(threshold=threshold)
    alerts: list[Alert] = []
    for reading in valid:
        alert = detector.evaluate(reading)
        if alert is not None:
            alerts.append(alert)
    return alerts
