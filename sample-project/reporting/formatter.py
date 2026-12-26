"""Formats detected alerts into a human-readable summary report."""

from models import Alert


def format_alert_line(alert: Alert) -> str:
    """Format a single Alert into a bullet line."""
    return f"- {alert.summary()}"


def format_report(alerts: list[Alert]) -> str:
    """Render a full text report from a list of alerts."""
    if not alerts:
        return "All sensors nominal."
    lines = [format_alert_line(a) for a in alerts]
    return "\n".join(lines)
