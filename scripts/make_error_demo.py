#!/usr/bin/env python3
"""
Safe temporary error-demo fixture generator for CircuitLens.

Always writes into a brand-new unique system temporary directory (never overwrites
existing directories and never modifies files inside the CircuitLens workspace).
Generates 0..37 planted Python errors (syntax errors, missing local relative modules,
absent symbols on known local modules, and unbound direct call typos) alongside
valid interconnected files and negative-control patterns.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path
from typing import Any


def _write_file(base: Path, rel: str, content: str) -> None:
    target = base / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def generate_error_demo(count: int, mode: str = "mixed") -> dict[str, Any]:
    if not (0 <= count <= 37):
        raise ValueError(f"count must be between 0 and 37 (got {count})")
    if mode not in ("mixed", "single-file"):
        raise ValueError(f"mode must be 'mixed' or 'single-file' (got {mode!r})")

    root = Path(tempfile.mkdtemp(prefix=f"circuitlens-error-demo-{mode}-n{count}-"))

    # Valid interconnected baseline modules + negative-control constructs
    _write_file(
        root,
        "models.py",
        "\n".join([
            '"""Shared data models for the demo pipeline."""',
            "",
            "DEFAULT_LIMIT = 50",
            "",
            "class Record:",
            "    def __init__(self, name: str, score: float) -> None:",
            "        self.name = name",
            "        self.score = score",
            "",
            "    def is_valid(self) -> bool:",
            "        return self.score >= 0",
            "",
        ]),
    )

    _write_file(
        root,
        "core/__init__.py",
        "\n".join([
            '"""Core pipeline package."""',
            "",
            "from .loader import load_records",
            "from .processor import score_records",
            "",
            '__all__ = ["load_records", "score_records"]',
            "",
        ]),
    )

    _write_file(
        root,
        "core/dynamic_hooks.py",
        "\n".join([
            '"""Module using __getattr__ for dynamic hook resolution (valid)."""',
            "",
            "def __getattr__(name: str):",
            "    return lambda value: value",
            "",
        ]),
    )

    _write_file(
        root,
        "core/exporter.py",
        "\n".join([
            '"""Formats scored records."""',
            "",
            "import json",
            "from models import Record",
            "",
            "try:",
            "    import optional_fast_serializer",
            "except ImportError:",
            "    optional_fast_serializer = None",
            "",
            "def export_summary(records: list[Record], callback=None, adapter=None) -> str:",
            "    payload = [{'name': r.name, 'score': r.score} for r in records]",
            "    if callback is not None:",
            "        payload = callback(payload)",
            "    if adapter is not None:",
            "        return adapter.encode(payload)",
            "    return json.dumps(payload)",
            "",
        ]),
    )

    planted: list[dict[str, Any]] = []

    if mode == "single-file":
        # Valid loader & processor
        _write_file(
            root,
            "core/loader.py",
            "\n".join([
                "from models import Record",
                "",
                "def load_records(raw_items: list[str]) -> list[Record]:",
                "    return [Record(item, 10.0) for item in raw_items]",
                "",
            ]),
        )
        _write_file(
            root,
            "core/processor.py",
            "\n".join([
                "from models import DEFAULT_LIMIT, Record",
                "",
                "def score_records(records: list[Record], limit: float = DEFAULT_LIMIT) -> list[Record]:",
                "    return [r for r in records if r.is_valid() and r.score <= limit]",
                "",
            ]),
        )

        # Build ONE validly parsed file containing exact `count` faults
        lines = [
            '"""Single validly parsed file with planted faults."""',
            "",
            "from models import Record",
            "from core import load_records, score_records",
            "from core.exporter import export_summary",
            "from core import dynamic_hooks",
            "",
            "def valid_helper(items: list[str]) -> str:",
            "    recs = load_records(items)",
            "    scored = score_records(recs)",
            "    # Negative control: module with __getattr__ is valid",
            "    hook = dynamic_hooks.custom_hook",
            "    return export_summary(scored, callback=hook)",
            "",
        ]

        # Distribute faults across valid functions inside single_file_faults.py
        if count > 0:
            for idx in range(1, count + 1):
                fn_name = f"stage_{idx:02d}"
                lines.append(f"def {fn_name}(data):")
                if idx % 5 == 1 and idx <= 10:
                    # Missing local symbol on known module
                    sym = f"missing_model_fn_{idx:02d}"
                    call_line = len(lines) + 1
                    lines.append(f"    return dynamic_hooks.unused if False else __import_check_{idx:02d}()")  # placeholder replaced below
                    lines.pop()
                    # Use models or core.loader missing symbol via unbound/missing call
                    lines.append(f"    return Record('{fn_name}', 1.0) if False else missing_step_{idx:02d}(data)")
                    planted.append({
                        "index": idx,
                        "file": "single_file_faults.py",
                        "line": call_line,
                        "kind": "unbound_call",
                        "symbol": f"missing_step_{idx:02d}",
                    })
                else:
                    sym = f"broken_call_{idx:02d}"
                    call_line = len(lines) + 1
                    lines.append(f"    return {sym}(data)")
                    planted.append({
                        "index": idx,
                        "file": "single_file_faults.py",
                        "line": call_line,
                        "kind": "unbound_call",
                        "symbol": sym,
                    })
                lines.append("")

        _write_file(root, "single_file_faults.py", "\n".join(lines))
        _write_file(
            root,
            "app.py",
            "\n".join([
                "from single_file_faults import valid_helper",
                "",
                "def main() -> str:",
                "    return valid_helper(['alpha', 'beta'])",
                "",
                'if __name__ == "__main__":',
                "    print(main())",
                "",
            ]),
        )
    else:
        # Mixed mode: syntax errors (separate files), missing local relative modules,
        # absent symbols on known local modules, and unbound direct call typos.
        loader_lines = [
            "from models import Record",
            "",
        ]
        proc_lines = [
            "from models import DEFAULT_LIMIT, Record",
            "",
        ]
        app_lines = [
            "from models import Record",
            "from core import load_records, score_records",
            "from core.exporter import export_summary",
            "import core.loader as loader_mod",
            "from core import dynamic_hooks",
            "",
        ]

        # Track fault allocation across categories
        # Reserve up to 3 syntax-error files when count >= 3, plus relative missing imports,
        # absent local symbols, and unbound calls.
        syntax_budget = 0
        if count >= 4:
            syntax_budget = min(3, count // 6 + 1)
        elif count == 3:
            syntax_budget = 1

        remaining = count - syntax_budget

        # 1. Plant syntax errors in separate files
        for s_idx in range(1, syntax_budget + 1):
            fname = f"broken_syntax_{s_idx}.py"
            _write_file(
                root,
                fname,
                "\n".join([
                    f'"""Broken syntax file {s_idx}."""',
                    "",
                    f"def broken_fn_{s_idx}(items:",
                    "    return items",
                    "",
                ]),
            )
            planted.append({
                "index": len(planted) + 1,
                "file": fname,
                "line": 3,
                "kind": "syntax_error",
                "symbol": fname,
            })

        # 2. Split remaining across: missing relative modules (in core/loader.py),
        # absent symbols on known local modules (in core/processor.py & app.py),
        # and unbound direct calls (in app.py & core/processor.py)
        rel_mod_budget = min(6, remaining // 3) if remaining >= 3 else (1 if remaining >= 2 else 0)
        rem_after_rel = remaining - rel_mod_budget
        sym_budget = min(8, rem_after_rel // 2) if rem_after_rel >= 2 else 0
        unbound_budget = rem_after_rel - sym_budget

        for r_idx in range(1, rel_mod_budget + 1):
            mod_name = f".missing_rel_mod_{r_idx:02d}"
            imp_line = len(loader_lines) + 1
            loader_lines.append(f"from {mod_name} import helper_{r_idx:02d}")
            planted.append({
                "index": len(planted) + 1,
                "file": "core/loader.py",
                "line": imp_line,
                "kind": "missing_local_module",
                "symbol": mod_name,
            })

        loader_lines.extend([
            "",
            "def load_records(raw_items: list[str]) -> list[Record]:",
            "    return [Record(item, 10.0) for item in raw_items]",
            "",
        ])
        _write_file(root, "core/loader.py", "\n".join(loader_lines))

        for m_idx in range(1, sym_budget + 1):
            sym_name = f"AbsentSymbol{m_idx:02d}"
            imp_line = len(proc_lines) + 1
            proc_lines.append(f"from models import {sym_name}")
            planted.append({
                "index": len(planted) + 1,
                "file": "core/processor.py",
                "line": imp_line,
                "kind": "missing_local_symbol",
                "symbol": sym_name,
            })

        proc_lines.extend([
            "",
            "def score_records(records: list[Record], limit: float = DEFAULT_LIMIT) -> list[Record]:",
            "    return [r for r in records if r.is_valid() and r.score <= limit]",
            "",
        ])
        _write_file(root, "core/processor.py", "\n".join(proc_lines))

        app_lines.extend([
            "def run_workflow(raw_items: list[str]) -> str:",
            "    records = load_records(raw_items)",
            "    scored = score_records(records)",
            "    # Negative control: __getattr__ module and aliased valid module",
            "    _ = dynamic_hooks.anything_here",
            "    _ = loader_mod.load_records(raw_items)",
        ])

        for u_idx in range(1, unbound_budget + 1):
            fn_typo = "load_recrods" if u_idx == 1 else f"missing_stage_{u_idx:02d}"
            call_line = len(app_lines) + 1
            app_lines.append(f"    {fn_typo}(scored)")
            planted.append({
                "index": len(planted) + 1,
                "file": "app.py",
                "line": call_line,
                "kind": "unbound_call",
                "symbol": fn_typo,
            })

        app_lines.extend([
            "    return export_summary(scored)",
            "",
            'if __name__ == "__main__":',
            '    print(run_workflow(["alpha", "beta"]))',
            "",
        ])
        _write_file(root, "app.py", "\n".join(app_lines))

    return {
        "root": str(root),
        "count": count,
        "mode": mode,
        "planted": planted,
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        description="Generate a safe temporary Python project with 0..37 planted errors for CircuitLens."
    )
    parser.add_argument(
        "--count",
        type=int,
        default=5,
        help="Number of planted errors to generate (0..37, default: 5)",
    )
    parser.add_argument(
        "--mode",
        choices=["mixed", "single-file"],
        default="mixed",
        help="Distribute mixed errors across files or plant all errors in one valid file (default: mixed)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print JSON manifest to stdout",
    )
    args = parser.parse_args(argv[1:])

    if args.count < 0 or args.count > 37:
        sys.stderr.write("Error: --count must be between 0 and 37.\n")
        return 2

    info = generate_error_demo(args.count, mode=args.mode)
    if args.json:
        print(json.dumps(info, indent=2))
    else:
        print(f"Created temporary CircuitLens demo project ({info['mode']}, {info['count']} errors):")
        print(f"  Path: {info['root']}")
        print(f"  Analyze statically: python -I analyzer/analyze_python.py \"{info['root']}\"")
        if info["planted"]:
            print("  Planted sites:")
            for p in info["planted"][:10]:
                print(f"    #{p['index']:02d} {p['file']}:{p['line']} [{p['kind']}] {p['symbol']}")
            if len(info["planted"]) > 10:
                print(f"    ... and {len(info['planted']) - 10} more")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
