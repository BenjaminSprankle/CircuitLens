"""Core data models and thresholds shared across the telemetry pipeline."""

from dataclasses import dataclass

DEFAULT_THRESHOLD = 75.0
MAX_SENSOR_VALUE = 500.0

__all__ = [
    "DEFAULT_THRESHOLD",
    "MAX_SENSOR_VALUE",
    "SensorReading",
    "Alert",
    "CriticalAlert",
]


@dataclass
class SensorReading:
    """Represents a single normalized telemetry measurement."""

    sensor_id: str
    value: float
    unit: str = "C"

    def is_within_bounds(self) -> bool:
        return 0.0 <= self.value <= MAX_SENSOR_VALUE


@dataclass
class Alert:
    """Standard threshold violation alert."""

    sensor_id: str
    value: float
    threshold: float
    severity: str = "warning"

    def summary(self) -> str:
        return f"[{self.severity.upper()}] {self.sensor_id}: {self.value} > {self.threshold}"


class CriticalAlert(Alert):
    """High-severity alert for extreme telemetry spikes."""

    def __init__(self, sensor_id: str, value: float, threshold: float) -> None:
        super().__init__(sensor_id=sensor_id, value=value, threshold=threshold, severity="critical")
