"""Isolated safe Python F5 exception demo for manual VS Code debugger testing."""


def compute_ratio(total, divisor):
    if divisor == 0:
        raise ValueError("Intentional CircuitLens F5 debug exception demo (divisor == 0)")
    return total / divisor


def main():
    return compute_ratio(42, 0)


if __name__ == "__main__":
    main()
