"""Isolated safe Python F5 exception demo for TelemetryPulse."""


def divide_telemetry(total, count):
    if count <= 0:
        raise RuntimeError("TelemetryPulse intentional Python F5 exception demo (count <= 0)")
    return total / count


def main():
    return divide_telemetry(120.0, 0)


if __name__ == "__main__":
    main()
