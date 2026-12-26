"""Ingests raw sensor records and normalizes them into SensorReading objects."""

import importlib
import json
from models import SensorReading


def parse_raw_record(raw_line: str) -> SensorReading:
    """Parse a JSON string into a SensorReading."""
    payload = json.loads(raw_line)
    return SensorReading(
        sensor_id=str(payload["sensor_id"]),
        value=float(payload["value"]),
        unit=str(payload.get("unit", "C")),
    )


def load_readings(raw_lines: list[str]) -> list[SensorReading]:
    """Convert raw lines into normalized SensorReading instances."""
    readings: list[SensorReading] = []
    for line in raw_lines:
        if line.strip():
            readings.append(parse_raw_record(line))
    return readings


def run_optional_plugin(plugin_module_name: str, hook_name: str, readings: list[SensorReading], adapter=None):
    """
    Demonstrates dynamic and unresolved calls that static analysis should flag
    rather than fabricate:
      - importlib.import_module() and getattr() are dynamic
      - adapter.transform() is unresolved because adapter has no static type
    """
    plugin = importlib.import_module(plugin_module_name)
    hook = getattr(plugin, hook_name)
    result = hook(readings)
    if adapter is not None:
        return adapter.transform(result)
    return result
