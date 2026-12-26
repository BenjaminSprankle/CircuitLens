"""Reads and composes SignalFoundry HTML templates from web/templates."""

from __future__ import annotations

from pathlib import Path


def resolve_web_root() -> Path:
    return Path(__file__).resolve().parents[3] / "web"


class TemplateLoader:
    """Loads HTML templates and partial fragments offline."""

    def __init__(self, web_root: Path | None = None) -> None:
        self.web_root = web_root or resolve_web_root()
        self.templates_dir = self.web_root / "templates"

    def load_template(self, relative_path: str) -> str:
        target = self.templates_dir / relative_path
        if not target.exists():
            fallback = self.templates_dir / "errors" / "fallback.html"
            return fallback.read_text(encoding="utf-8")
        return target.read_text(encoding="utf-8")

    def render_dashboard(self, summary_text: str, row_text: str) -> str:
        header = self.load_template("partials/header.html")
        sidebar = self.load_template("partials/sidebar.html")
        summary = self.load_template("partials/summary.html")
        row = self.load_template("partials/telemetry_row.html")
        body = self.load_template("dashboard.html")
        return (
            body.replace("{{HEADER}}", header)
            .replace("{{SIDEBAR}}", sidebar)
            .replace("{{SUMMARY}}", summary.replace("{{SUMMARY_TEXT}}", summary_text))
            .replace("{{ROWS}}", row.replace("{{ROW_VALUE}}", row_text))
        )

    def render_all_pages(self) -> dict[str, int]:
        pages = [
            "dashboard.html",
            "control_room.html",
            "node_inspector.html",
            "reports/audit_view.html",
            "reports/fault_matrix.html",
            "reports/summary.html",
            "errors/fallback.html",
        ]
        return {name: len(self.load_template(name)) for name in pages}
