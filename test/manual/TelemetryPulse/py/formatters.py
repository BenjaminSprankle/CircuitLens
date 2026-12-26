def format_pulse_metric(kind, value):
    return f"{kind.upper()}: {value:.3f}"


def render_cli_summary(report, template_path=""):
    return f"[{report['label']}] total={report['total']:.2f} template={template_path}"
