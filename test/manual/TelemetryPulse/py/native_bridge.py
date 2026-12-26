import pulse_native


def run_native_sum(samples):
    return pulse_native.accumulate_samples(samples)


def run_native_rms(samples):
    return pulse_native.compute_rms(samples)
