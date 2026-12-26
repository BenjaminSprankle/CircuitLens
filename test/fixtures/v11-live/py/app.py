from pathlib import Path
import native_ext as n
from py.helpers import format_metric

INDEX_HTML = Path(__file__).resolve().parent.parent / "web" / "index.html"


def run_pipeline(value):
    scaled = n.compute(value)
    return format_metric(scaled)


def load_landing_html():
    return INDEX_HTML.name


if __name__ == "__main__":
    run_pipeline(7)
