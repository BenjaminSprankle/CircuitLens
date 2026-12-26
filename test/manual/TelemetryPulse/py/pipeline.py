from py.native_bridge import run_native_rms, run_native_sum
from py.formatters import format_pulse_metric


def process_telemetry_batch(samples, mode="rms", dynamic_hook=None):
    total = run_native_sum(samples)
    rms = run_native_rms(samples)
    if dynamic_hook is not None:
        return dynamic_hook(total, rms)
    label = format_pulse_metric(mode, rms)
    return {"total": total, "rms": rms, "label": label}
