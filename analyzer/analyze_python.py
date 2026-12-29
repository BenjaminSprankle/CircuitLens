#!/usr/bin/env python3
"""
CircuitLens Static Python Analyzer.

Strictly static AST analysis using Python's built-in `ast` module.
NEVER imports, executes, or evaluates any code in the scanned workspace.
"""

from __future__ import annotations

import ast
import gzip
import json
import os
import sys
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

_ANALYZER_DIR = str(Path(__file__).resolve().parent)
if _ANALYZER_DIR not in sys.path:
    sys.path.insert(0, _ANALYZER_DIR)

from callable_facts import extract_all_file_callables  # noqa: E402
from diagnostics import (  # noqa: E402
    analyze_file_diagnostics_and_refs,
    build_workspace_package_meta,
    collect_module_capabilities,
    collect_package_module_index,
    make_syntax_diagnostic,
)
from hierarchy_index import (  # noqa: E402
    MAX_SCALABLE_DEFS,
    MAX_SCALABLE_WS_EDGES,
    extract_hierarchy_raw_for_file,
    link_hierarchy_definitions,
)
from python_dataflow import PythonDataFlowAnalyzer, _is_main_guard  # noqa: E402
from python_type_helpers import extract_def_selection, extract_optional_import_try  # noqa: E402
from resource_refs import (  # noqa: E402
    extract_module_path_consts,
    extract_python_resource_and_mounts,
    extract_python_resource_refs,
)
from integration_refs import extract_python_integration_refs  # noqa: E402
from dynamic_wires import collect_wires  # noqa: E402

IGNORED_DIRS = {
    ".git",
    ".hg",
    ".svn",
    ".venv",
    "venv",
    "env",
    ".env",
    "__pycache__",
    "node_modules",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    "dist",
    "build",
    ".eggs",
    ".idea",
    ".vscode",
}

DYNAMIC_CALL_NAMES = {"getattr", "setattr", "delattr", "__import__", "eval", "exec"}
DYNAMIC_MODULE_CALLS = {
    ("importlib", "import_module"),
    ("importlib", "reload"),
}

STDLIB_MODULES = set(getattr(sys, "stdlib_module_names", set()))


def to_posix_rel(path: Path, root: Path) -> str:
    try:
        return os.path.relpath(str(path), str(root)).replace("\\", "/")
    except ValueError:
        return path.relative_to(root).as_posix()


def module_name_from_rel(rel_posix: str) -> str:
    if rel_posix.endswith("/__init__.py"):
        return rel_posix[: -len("/__init__.py")].replace("/", ".")
    if rel_posix == "__init__.py":
        return "__init__"
    if rel_posix.endswith(".py"):
        return rel_posix[:-3].replace("/", ".")
    return rel_posix.replace("/", ".")


def package_parts_from_rel(rel_posix: str) -> list[str]:
    if rel_posix.endswith("/__init__.py"):
        base = rel_posix[: -len("/__init__.py")]
        return [p for p in base.split("/") if p]
    parts = [p for p in rel_posix.split("/") if p]
    return parts[:-1]


def safe_unparse(node: ast.AST | None) -> str:
    if node is None:
        return ""
    try:
        text = ast.unparse(node)
        return text if len(text) <= 80 else text[:77] + "..."
    except Exception:
        return ""


def get_attr_chain(node: ast.AST) -> list[str] | None:
    parts: list[str] = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
        parts.reverse()
        return parts
    return None


def first_doc_line(node: ast.AST) -> str:
    doc = ast.get_docstring(node) if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) else None
    if not doc:
        return ""
    for line in doc.splitlines():
        cleaned = line.strip()
        if cleaned:
            return cleaned[:120]
    return ""


def extract_all_exports(tree: ast.Module) -> list[str] | None:
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name) and target.id == "__all__":
                    if isinstance(stmt.value, (ast.List, ast.Tuple, ast.Set)):
                        names = []
                        for elt in stmt.value.elts:
                            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                                names.append(elt.value)
                        return names
    return None


def discover_python_files_with_omitted(
    root: Path,
    max_files: int,
    omitted_limit: int = 50,
) -> tuple[list[Path], bool, int, list[str]]:
    found: list[Path] = []
    omitted_sample: list[str] = []
    total_discovered = 0
    truncated = False
    count_cap = max(max_files + 5000, 10000)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in IGNORED_DIRS and not d.startswith("."))
        for fname in sorted(filenames):
            if fname.endswith(".py"):
                total_discovered += 1
                fp = Path(dirpath) / fname
                if len(found) < max_files:
                    found.append(fp)
                else:
                    truncated = True
                    if len(omitted_sample) < omitted_limit:
                        omitted_sample.append(to_posix_rel(fp, root))
                    if total_discovered >= count_cap:
                        return found, truncated, total_discovered, omitted_sample
    return found, truncated, total_discovered, omitted_sample


def discover_python_files(root: Path, max_files: int) -> tuple[list[Path], bool, int]:
    found, truncated, total_discovered, _ = discover_python_files_with_omitted(root, max_files, omitted_limit=0)
    return found, truncated, total_discovered


def detect_entry_info(rel: str, tree: ast.Module | None) -> dict[str, Any]:
    is_main_module = rel == "__main__.py" or rel.endswith("/__main__.py")
    has_main_guard = False
    main_guard_line: int | None = None
    main_guard_end_line: int | None = None
    main_guard_calls: list[str] = []
    entry_guards: list[dict[str, int]] = []
    has_top_level_effects = False
    top_effect_line: int | None = None

    if tree is not None:
        for idx, stmt in enumerate(tree.body):
            if isinstance(stmt, (ast.Import, ast.ImportFrom, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            if idx == 0 and isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str):
                continue
            if isinstance(stmt, ast.If) and _is_main_guard(stmt):
                has_main_guard = True
                stmt_end = getattr(stmt, "end_lineno", stmt.lineno) or stmt.lineno
                entry_guards.append({"line": stmt.lineno, "endLine": stmt_end})
                if main_guard_line is None:
                    main_guard_line = stmt.lineno
                    main_guard_end_line = stmt_end
                for sub in ast.walk(stmt):
                    if isinstance(sub, ast.Call):
                        name = safe_unparse(sub.func)
                        if name and name not in main_guard_calls:
                            main_guard_calls.append(name)
                continue
            has_call_or_cf = isinstance(stmt, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try, ast.Raise))
            if not has_call_or_cf:
                # A lambda body runs only when the lambda is called.
                deferred = {id(n) for lam in ast.walk(stmt) if isinstance(lam, ast.Lambda) for n in ast.walk(lam.body)}
                for sub in ast.walk(stmt):
                    if isinstance(sub, ast.Call) and id(sub) not in deferred:
                        has_call_or_cf = True
                        break
            if has_call_or_cf:
                has_top_level_effects = True
                if top_effect_line is None:
                    top_effect_line = stmt.lineno

    if has_main_guard:
        kind = "main_guard"
    elif is_main_module:
        kind = "main_module"
    elif has_top_level_effects:
        kind = "top_level_effects"
    else:
        kind = "library"

    return {
        "kind": kind,
        "hasMainGuard": has_main_guard,
        "mainGuardLine": main_guard_line,
        "mainGuardEndLine": main_guard_end_line,
        "entryGuards": entry_guards,
        "mainGuardCalls": main_guard_calls[:6],
        "isMainModule": is_main_module,
        "hasTopLevelEffects": has_top_level_effects,
        "entryLine": main_guard_line or top_effect_line or 1,
    }


def build_module_index(root: Path, files: list[Path]) -> dict[str, str]:
    rels = [to_posix_rel(fp, root) for fp in files]
    return collect_package_module_index(rels)["moduleIndex"]


def resolve_module_target(
    module_name: str,
    level: int,
    current_rel: str,
    module_index: dict[str, str],
) -> tuple[str, str | None, str]:
    """
    Returns (status, target_file_rel_or_None, resolved_module_name).
    status is one of: 'resolved', 'external', 'unresolved'.
    """
    if level > 0:
        pkg_parts = package_parts_from_rel(current_rel)
        up = level - 1
        if up > len(pkg_parts):
            return "unresolved", None, ("." * level) + (module_name or "")
        base_parts = pkg_parts[: len(pkg_parts) - up] if up > 0 else list(pkg_parts)
        if module_name:
            base_parts.extend(module_name.split("."))
        candidate = ".".join(p for p in base_parts if p)
        if candidate in module_index:
            return "resolved", module_index[candidate], candidate
        return "unresolved", None, candidate or ("." * level)

    if module_name in module_index:
        candidate = module_index[module_name]
        top = module_name.split(".")[0]
        # A nested reading fixture cannot shadow the installed standard
        # library through an inferred package-root alias.
        expected = module_name.replace(".", "/")
        if top in STDLIB_MODULES and candidate not in (expected + ".py", expected + "/__init__.py"):
            return "external", None, module_name
        return "resolved", candidate, module_name

    parts = module_name.split(".")
    top_pkg = parts[0] if parts else ""
    if top_pkg in STDLIB_MODULES:
        return "external", None, module_name

    return "unresolved", None, module_name


# In-memory editor buffers supplied by the extension for this process only.
EDITOR_BUFFERS: dict[str, str] = {}


def read_source(root: Path, file_path: Path) -> str:
    rel = to_posix_rel(file_path, root)
    if rel in EDITOR_BUFFERS:
        return EDITOR_BUFFERS[rel].lstrip("\ufeff")
    return file_path.read_text(encoding="utf-8-sig", errors="replace")


def parse_file_symbols(
    root: Path,
    file_path: Path,
    module_index: dict[str, str],
    include_static_hints: bool = False,
    collect_capabilities: bool = True,
) -> dict[str, Any]:
    rel = to_posix_rel(file_path, root)
    mod_name = module_name_from_rel(rel)
    try:
        # Use utf-8-sig so valid leading UTF-8 BOM (\xef\xbb\xbf) never causes false SyntaxError.
        source = read_source(root, file_path)
    except OSError as exc:
        return {
            "id": rel,
            "path": rel,
            "name": file_path.name,
            "module": mod_name,
            "lineCount": 0,
            "docstring": "",
            "parseError": {"message": f"Read error: {exc}", "line": 1},
            "tree": None,
            "classes": {},
            "functions": {},
            "constants": {},
            "imports": [],
            "bindings": {},
            "modulePrefixes": {},
            "explicitExports": None,
            "entryInfo": detect_entry_info(rel, None),
            "capabilities": {},
            "diagnostics": [],
        }

    line_count = source.count("\n") + (1 if source else 0)
    source_lines = source.splitlines()
    try:
        tree = ast.parse(source, filename=rel)
    except SyntaxError as exc:
        col = exc.offset if getattr(exc, "offset", None) and exc.offset > 0 else None
        return {
            "id": rel,
            "path": rel,
            "name": file_path.name,
            "module": mod_name,
            "lineCount": line_count,
            "docstring": "",
            "parseError": {
                "message": exc.msg or "SyntaxError",
                "line": exc.lineno or 1,
                "offset": exc.offset or 0,
                "column": col,
            },
            "tree": None,
            "classes": {},
            "functions": {},
            "constants": {},
            "imports": [],
            "bindings": {},
            "modulePrefixes": {},
            "explicitExports": None,
            "entryInfo": detect_entry_info(rel, None),
            "capabilities": {},
            "diagnostics": [make_syntax_diagnostic(rel, file_path.name, exc, source)] if include_static_hints else [],
        }

    classes: dict[str, dict[str, Any]] = {}
    functions: dict[str, dict[str, Any]] = {}
    constants: dict[str, dict[str, Any]] = {}
    imports: list[dict[str, Any]] = []
    # local_name -> binding metadata
    bindings: dict[str, dict[str, Any]] = {}
    module_prefixes: dict[str, str] = {}

    def _is_tc_test(test: ast.AST) -> bool:
        if isinstance(test, ast.Name) and test.id == "TYPE_CHECKING":
            return True
        if isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING":
            return True
        return False

    def _record_import_stmt(
        imp_stmt: ast.Import | ast.ImportFrom,
        *,
        is_local: bool = False,
        scope_id: str | None = None,
    ) -> list[tuple[str, dict[str, Any]]]:
        recorded: list[tuple[str, dict[str, Any]]] = []
        if isinstance(imp_stmt, ast.Import):
            for alias in imp_stmt.names:
                local_name = alias.asname or alias.name.split(".")[0]
                status, target_file, resolved_mod = resolve_module_target(alias.name, 0, rel, module_index)
                rec = {
                    "id": f"imp:{rel}:{imp_stmt.lineno}:{local_name}",
                    "kind": "import",
                    "module": alias.name,
                    "resolvedModule": resolved_mod,
                    "symbol": None,
                    "localName": local_name,
                    "line": imp_stmt.lineno,
                    "noAlias": alias.asname is None,
                    "status": status,
                    "targetFile": target_file,
                    "isLocal": is_local,
                    "scopeId": scope_id,
                    "detail": (
                        f"Resolved to workspace file {target_file}"
                        if status == "resolved"
                        else (
                            f"Python standard library module '{alias.name}'"
                            if status == "external"
                            else f"Module '{alias.name}' not found in workspace or stdlib (third-party or missing)"
                        )
                    ),
                }
                imports.append(rec)
                recorded.append((local_name, rec))
                if not is_local:
                    bindings[local_name] = rec
                    if status == "resolved" and target_file and alias.asname is None:
                        module_prefixes[alias.name] = target_file
        elif isinstance(imp_stmt, ast.ImportFrom):
            base_mod = imp_stmt.module or ""
            for alias in imp_stmt.names:
                sym = alias.name
                local_name = alias.asname or sym
                combined = f"{base_mod}.{sym}" if base_mod and sym != "*" else (sym if sym != "*" else base_mod)
                status, target_file, resolved_mod = resolve_module_target(combined, imp_stmt.level, rel, module_index)
                is_submodule_import = status == "resolved" and target_file is not None and (
                    base_mod == "" or resolved_mod.endswith(f".{sym}") or resolved_mod == sym
                )
                if not is_submodule_import:
                    status, target_file, resolved_mod = resolve_module_target(base_mod, imp_stmt.level, rel, module_index)

                display_mod = ("." * imp_stmt.level) + base_mod
                rec = {
                    "id": f"imp:{rel}:{imp_stmt.lineno}:{local_name}",
                    "kind": "import_from",
                    "module": display_mod or resolved_mod,
                    "baseModule": base_mod,
                    "rawSymbol": sym,
                    "level": imp_stmt.level,
                    "resolvedModule": resolved_mod,
                    "symbol": None if is_submodule_import else sym,
                    "localName": local_name,
                    "line": imp_stmt.lineno,
                    "status": status,
                    "targetFile": target_file,
                    "isStar": sym == "*",
                    "isLocal": is_local,
                    "scopeId": scope_id,
                    "detail": (
                        f"Resolved to workspace file {target_file}"
                        if status == "resolved"
                        else (
                            f"Python standard library module '{resolved_mod}'"
                            if status == "external"
                            else f"Import '{display_mod}.{sym}' not found in workspace or stdlib (third-party or missing)"
                        )
                    ),
                }
                imports.append(rec)
                if sym != "*":
                    recorded.append((local_name, rec))
                    if not is_local:
                        bindings[local_name] = rec
        return recorded

    def _collect_local_imports_in_stmts(stmts_list: list[ast.stmt], owner_scope_id: str) -> None:
        for bs in stmts_list:
            if isinstance(bs, (ast.Import, ast.ImportFrom)):
                _record_import_stmt(bs, is_local=True, scope_id=owner_scope_id)
            elif isinstance(bs, (ast.FunctionDef, ast.AsyncFunctionDef)):
                nested_scope = f"fn:{rel}:{bs.name}@L{bs.lineno}"
                _collect_local_imports_in_stmts(bs.body, owner_scope_id)
            elif isinstance(bs, ast.ClassDef):
                for item in bs.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        _collect_local_imports_in_stmts(item.body, owner_scope_id)
            elif isinstance(bs, ast.If):
                if _is_tc_test(bs.test):
                    continue
                _collect_local_imports_in_stmts(bs.body, owner_scope_id)
                _collect_local_imports_in_stmts(bs.orelse, owner_scope_id)
            elif isinstance(bs, (ast.Try, getattr(ast, "TryStar", ast.Try))):
                _collect_local_imports_in_stmts(bs.body, owner_scope_id)
                for h in bs.handlers:
                    _collect_local_imports_in_stmts(h.body, owner_scope_id)
                _collect_local_imports_in_stmts(bs.orelse, owner_scope_id)
                _collect_local_imports_in_stmts(bs.finalbody, owner_scope_id)
            elif isinstance(bs, (ast.For, ast.AsyncFor, ast.While)):
                _collect_local_imports_in_stmts(bs.body, owner_scope_id)
                _collect_local_imports_in_stmts(bs.orelse, owner_scope_id)
            elif isinstance(bs, (ast.With, ast.AsyncWith)):
                _collect_local_imports_in_stmts(bs.body, owner_scope_id)
            elif hasattr(ast, "Match") and isinstance(bs, ast.Match):
                for c in bs.cases:
                    _collect_local_imports_in_stmts(c.body, owner_scope_id)

    for stmt in tree.body:
        if isinstance(stmt, (ast.Import, ast.ImportFrom)):
            _record_import_stmt(stmt, is_local=False, scope_id=None)

        elif isinstance(stmt, (ast.Try, getattr(ast, "TryStar", ast.Try))):
            opt_imps, _ = extract_optional_import_try(stmt)
            for opt_imp in opt_imps:
                for _, rec in _record_import_stmt(opt_imp, is_local=False, scope_id=None):
                    rec["optionalImport"] = True

        elif isinstance(stmt, ast.ClassDef):
            methods = []
            used_mids: set[str] = set()
            for body_item in stmt.body:
                if isinstance(body_item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    args = [a.arg for a in body_item.args.args]
                    qual = f"{stmt.name}.{body_item.name}"
                    mid = f"method:{rel}:{qual}"
                    if mid in used_mids:
                        mid = f"{mid}@{body_item.lineno}"
                    used_mids.add(mid)
                    _collect_local_imports_in_stmts(body_item.body, mid)
                    decs = [safe_unparse(d) for d in body_item.decorator_list]
                    is_prop = any(
                        d == "property" or d.endswith(".property") or d == "cached_property" or d.endswith(".cached_property")
                        for d in decs
                    )
                    sel_line, sel_col = extract_def_selection(body_item, source_lines)
                    m_rec = {
                        "id": mid,
                        "qualname": qual,
                        "name": body_item.name,
                        "line": body_item.lineno,
                        "endLine": getattr(body_item, "end_lineno", body_item.lineno),
                        "selectionColumn": sel_col,
                        "args": args,
                        "returns": safe_unparse(body_item.returns),
                        "isAsync": isinstance(body_item, ast.AsyncFunctionDef),
                        "decorators": decs,
                        "isProperty": is_prop,
                    }
                    if sel_line != body_item.lineno:
                        m_rec["selectionLine"] = sel_line
                    methods.append(m_rec)
            cls_sel_line, cls_sel_col = extract_def_selection(stmt, source_lines)
            cls_rec = {
                "id": f"cls:{rel}:{stmt.name}",
                "kind": "class",
                "name": stmt.name,
                "line": stmt.lineno,
                "endLine": getattr(stmt, "end_lineno", stmt.lineno),
                "selectionColumn": cls_sel_col,
                "bases": [safe_unparse(b) for b in stmt.bases],
                "decorators": [safe_unparse(d) for d in stmt.decorator_list],
                "methods": methods,
                "docstring": first_doc_line(stmt),
                "node": stmt,
            }
            if cls_sel_line != stmt.lineno:
                cls_rec["selectionLine"] = cls_sel_line
            classes[stmt.name] = cls_rec

        elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            args = [a.arg for a in stmt.args.args]
            if stmt.args.vararg:
                args.append("*" + stmt.args.vararg.arg)
            if stmt.args.kwarg:
                args.append("**" + stmt.args.kwarg.arg)
            fn_id = f"fn:{rel}:{stmt.name}"
            _collect_local_imports_in_stmts(stmt.body, fn_id)
            sel_line, sel_col = extract_def_selection(stmt, source_lines)
            fn_rec = {
                "id": fn_id,
                "kind": "function",
                "name": stmt.name,
                "line": stmt.lineno,
                "endLine": getattr(stmt, "end_lineno", stmt.lineno),
                "selectionColumn": sel_col,
                "args": args,
                "returns": safe_unparse(stmt.returns),
                "isAsync": isinstance(stmt, ast.AsyncFunctionDef),
                "decorators": [safe_unparse(d) for d in stmt.decorator_list],
                "docstring": first_doc_line(stmt),
                "node": stmt,
            }
            if sel_line != stmt.lineno:
                fn_rec["selectionLine"] = sel_line
            functions[stmt.name] = fn_rec

        elif isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name) and target.id != "__all__":
                    constants[target.id] = {
                        "id": f"data:{rel}:{target.id}",
                        "kind": "data",
                        "name": target.id,
                        "line": stmt.lineno,
                        "endLine": getattr(stmt, "end_lineno", stmt.lineno),
                        "valuePreview": safe_unparse(stmt.value),
                    }

        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            constants[stmt.target.id] = {
                "id": f"data:{rel}:{stmt.target.id}",
                "kind": "data",
                "name": stmt.target.id,
                "line": stmt.lineno,
                "endLine": getattr(stmt, "end_lineno", stmt.lineno),
                "annotation": safe_unparse(stmt.annotation),
                "valuePreview": safe_unparse(stmt.value),
            }

    res_refs, served_mounts = extract_python_resource_and_mounts(rel, tree)
    return {
        "id": rel,
        "path": rel,
        "name": file_path.name,
        "module": mod_name,
        "lineCount": line_count,
        "docstring": first_doc_line(tree),
        "parseError": None,
        "tree": tree,
        "sourceLines": source_lines,
        "classes": classes,
        "functions": functions,
        "constants": constants,
        "imports": imports,
        "bindings": bindings,
        "modulePrefixes": module_prefixes,
        "explicitExports": extract_all_exports(tree),
        "entryInfo": detect_entry_info(rel, tree),
        "resourceRefs": res_refs,
        "servedMounts": served_mounts,
        "integrationRefs": extract_python_integration_refs(rel, tree),
        "capabilities": collect_module_capabilities(tree) if collect_capabilities else {},
        "diagnostics": [],
    }


def analyze_workspace(
    workspace_root: str,
    max_files: int = 250,
    include_static_hints: bool = False,
    _precomputed_scan: tuple[list[Path], bool, int] | None = None,
) -> dict[str, Any]:
    root = Path(workspace_root).resolve()
    if not root.exists() or not root.is_dir():
        return {
            "error": f"Workspace path does not exist or is not a directory: {workspace_root}",
            "workspaceRoot": str(root),
            "files": [],
            "workspaceEdges": [],
        }

    if _precomputed_scan is not None:
        if len(_precomputed_scan) == 4:
            py_files, truncated, total_discovered, omitted_py_sample = _precomputed_scan  # type: ignore[misc]
        else:
            py_files, truncated, total_discovered = _precomputed_scan  # type: ignore[misc]
            omitted_py_sample = []
    else:
        py_files, truncated, total_discovered, omitted_py_sample = discover_python_files_with_omitted(root, max_files)
    module_index = build_module_index(root, py_files)
    pkg_meta = build_workspace_package_meta(root, py_files)

    # Pass 1: Parse symbols & imports for every Python file
    parsed_files: dict[str, dict[str, Any]] = {}
    for file_path in py_files:
        info = parse_file_symbols(root, file_path, module_index, include_static_hints=include_static_hints)
        parsed_files[info["id"]] = info

    # Pass 1.5: Bounded propagation of exported __file__ PathRef constants across Python modules (up to 2 hops)
    path_consts_by_file: dict[str, dict[str, Any]] = {}
    for rel, info in parsed_files.items():
        path_consts_by_file[rel] = extract_module_path_consts(rel, info.get("tree"))
    for _ in range(2):
        changed_consts = False
        for rel, info in parsed_files.items():
            imp_consts: dict[str, Any] = {}
            for imp in info.get("imports", []):
                if imp.get("status") == "resolved" and imp.get("targetFile") and imp.get("symbol"):
                    target_val = path_consts_by_file.get(imp["targetFile"], {}).get(imp["symbol"])
                    if target_val is not None:
                        imp_consts[imp["localName"]] = target_val
            if imp_consts:
                updated_consts = extract_module_path_consts(rel, info.get("tree"), imported_consts=imp_consts)
                if len(updated_consts) > len(path_consts_by_file.get(rel, {})):
                    path_consts_by_file[rel] = updated_consts
                    changed_consts = True
                res_refs, served_mounts = extract_python_resource_and_mounts(
                    rel, info.get("tree"), imported_consts=imp_consts,
                )
                info["resourceRefs"] = res_refs
                info["servedMounts"] = served_mounts
                info["integrationRefs"] = extract_python_integration_refs(
                    rel, info.get("tree"), imported_consts=imp_consts,
                )
        if not changed_consts:
            break

    # Pass 3.5: Build shared compact Hierarchy definitions & entry seeds
    full_summaries: dict[str, dict[str, Any]] = {}
    for rel, info in parsed_files.items():
        raw_imps = []
        for imp in info["imports"]:
            raw_imps.append({
                "id": imp["id"],
                "kind": imp["kind"],
                "module": imp["module"],
                "baseModule": imp.get("baseModule", ""),
                "rawSymbol": imp.get("rawSymbol", imp.get("symbol") or ""),
                "level": imp.get("level", 0),
                "localName": imp["localName"],
                "line": imp["line"],
                "noAlias": imp.get("noAlias", False),
                "isLocal": bool(imp.get("isLocal", False)),
                "scopeId": imp.get("scopeId"),
            })
        full_summaries[rel] = {
            "rawImports": raw_imps,
            "exportNames": list(info["functions"]) + list(info["classes"]) + list(info["constants"]),
            "hierarchyRaw": extract_hierarchy_raw_for_file(info),
        }
    hierarchy_data = link_hierarchy_definitions(full_summaries, module_index, resolve_module_target)
    module_owners = {
        d["file"]: d for d in hierarchy_data.get("definitions", [])
        if d.get("entryKind") == "module"
    }
    full_summaries.clear()

    # Keep the displayed imports in sync with the linked export validation.
    raw_bindings = hierarchy_data.get("rawImportBindings", {})
    for rel, info in parsed_files.items():
        for imp in info["imports"]:
            binding = raw_bindings.get(rel, {}).get(imp["id"])
            if binding and imp["status"] == "resolved" and binding["status"] != "resolved":
                imp["status"] = "unresolved"
                imp["targetFile"] = None
                imp["detail"] = "Named export could not be resolved"

    # Track incoming cross-file consumers for each file & symbol
    incoming_by_file: dict[str, list[dict[str, Any]]] = defaultdict(list)
    consumed_symbols_by_file: dict[str, dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))

    # Aggregated workspace edges: (source_file, target_file, kind) -> details
    ws_edge_buckets: dict[tuple[str, str, str], dict[str, Any]] = {}

    def record_ws_edge(
        source_file: str,
        target_file: str,
        kind: str,
        symbol: str,
        line: int,
        status: str = "resolved",
    ) -> None:
        if source_file == target_file:
            return
        key = (source_file, target_file, kind)
        if key not in ws_edge_buckets:
            ws_edge_buckets[key] = {
                "id": f"ws:{source_file}->{target_file}:{kind}",
                "source": source_file,
                "target": target_file,
                "kind": kind,
                "status": status,
                "symbols": [],
                "lines": [],
            }
        bucket = ws_edge_buckets[key]
        if symbol and symbol not in bucket["symbols"]:
            bucket["symbols"].append(symbol)
        if line not in bucket["lines"]:
            bucket["lines"].append(line)

    # Pass 2: Analyze internal and cross-file references per file
    per_file_results: dict[str, dict[str, Any]] = {}

    for rel, info in parsed_files.items():
        res = analyze_file_diagnostics_and_refs(
            info,
            parsed_files,
            module_index,
            pkg_meta,
            resolve_module_target,
            package_parts_from_rel,
            truncated=truncated,
            emit_diagnostics=include_static_hints,
        )
        broken_import_ids = res["brokenImportIds"]

        # Record import edges at workspace level (skip imports that failed symbol/module check)
        for imp in info["imports"]:
            if imp["id"] in broken_import_ids:
                continue
            if imp["status"] == "resolved" and imp["targetFile"]:
                sym = imp["symbol"] or imp["resolvedModule"].split(".")[-1]
                record_ws_edge(rel, imp["targetFile"], "import", sym, imp["line"], "resolved")
                incoming_by_file[imp["targetFile"]].append({
                    "fromFile": rel,
                    "symbol": sym,
                    "line": imp["line"],
                })
                if imp["symbol"]:
                    consumed_symbols_by_file[imp["targetFile"]][imp["symbol"]].add(rel)

        for data_ref in res["crossFileData"]:
            record_ws_edge(rel, data_ref["targetFile"], "data", data_ref["symbol"], data_ref["line"])
            consumed_symbols_by_file[data_ref["targetFile"]][data_ref["symbol"].split(".")[0]].add(rel)

        per_file_results[rel] = {
            "internalEdges": res["internalEdges"],
            "dynamicRefs": res["dynamicRefs"],
            "unresolvedRefs": res["unresolvedRefs"],
            "unknownCalls": res.get("unknownCalls", []),
            "diagnostics": res["diagnostics"],
            "brokenImportIds": broken_import_ids,
            "hasModuleEntry": res["hasModuleEntry"],
            "moduleEntryLine": res["moduleEntryLine"],
        }

    for src, dst, sym, line in hierarchy_data["crossFileCalls"]:
        record_ws_edge(src, dst, "call", sym, line)
        consumed_symbols_by_file[dst][sym.split(".")[0]].add(src)

    # Extract grounded callable facts (functions, async functions, methods, nested functions)
    callables_by_file = extract_all_file_callables(parsed_files)

    # Pass 3: Assemble final JSON payload with Inputs (top), Components (middle), Outputs (bottom)
    files_output: list[dict[str, Any]] = []
    all_diagnostics: list[dict[str, Any]] = []

    for rel in sorted(parsed_files.keys()):
        info = parsed_files[rel]
        analysis = per_file_results[rel]
        file_diagnostics = list(info.get("diagnostics", [])) + list(analysis.get("diagnostics", []))
        file_diagnostics.sort(key=lambda d: (d["line"], d.get("column") or 0, d["id"]))
        all_diagnostics.extend(file_diagnostics)
        broken_imp_ids = analysis.get("brokenImportIds", set())

        # Build TOP RAIL: Inputs (imports + incoming workspace signals)
        inputs: list[dict[str, Any]] = []
        for imp in info["imports"]:
            label = (
                f"from {imp['module']} import {imp['symbol']}"
                if imp["symbol"]
                else f"import {imp['module']}"
            )
            if imp["localName"] != (imp["symbol"] or imp["module"].split(".")[0]):
                label += f" as {imp['localName']}"
            inputs.append({
                "id": imp["id"],
                "kind": "input_import",
                "name": imp["localName"],
                "label": label,
                "module": imp["module"],
                "symbol": imp["symbol"],
                "targetFile": imp["targetFile"],
                "status": "unresolved" if imp["id"] in broken_imp_ids else imp["status"],
                "broken": imp["id"] in broken_imp_ids,
                "line": imp["line"],
                "detail": imp["detail"],
            })

        # Build MIDDLE CORE: Classes, Functions, Referenced Constants, Optional Module Entry
        components: list[dict[str, Any]] = []
        referenced_data_ids = {e["source"] for e in analysis["internalEdges"] if e["source"].startswith("data:")}
        consumed_syms = consumed_symbols_by_file.get(rel, {})

        for cname, cdata in info["constants"].items():
            if cdata["id"] in referenced_data_ids or cname in consumed_syms or (info["explicitExports"] and cname in info["explicitExports"]):
                components.append({
                    "id": cdata["id"],
                    "kind": "data",
                    "name": cname,
                    "line": cdata["line"],
                    "endLine": cdata["endLine"],
                    "signature": f"{cname} = {cdata.get('valuePreview', '...')}",
                    "docstring": "",
                })

        for cls in info["classes"].values():
            base_str = f"({', '.join(cls['bases'])})" if cls["bases"] else ""
            c_comp = {
                "id": cls["id"],
                "kind": "class",
                "name": cls["name"],
                "line": cls["line"],
                "endLine": cls["endLine"],
                "selectionColumn": cls.get("selectionColumn", 1),
                "bases": cls["bases"],
                "methods": cls["methods"],
                "signature": f"class {cls['name']}{base_str}",
                "docstring": cls["docstring"],
            }
            if cls.get("selectionLine"):
                c_comp["selectionLine"] = cls["selectionLine"]
            components.append(c_comp)

        for fn in info["functions"].values():
            prefix = "async def " if fn["isAsync"] else "def "
            ret = f" -> {fn['returns']}" if fn["returns"] else ""
            f_comp = {
                "id": fn["id"],
                "kind": "function",
                "name": fn["name"],
                "line": fn["line"],
                "endLine": fn["endLine"],
                "selectionColumn": fn.get("selectionColumn", 1),
                "args": fn["args"],
                "returns": fn["returns"],
                "isAsync": fn["isAsync"],
                "signature": f"{prefix}{fn['name']}({', '.join(fn['args'])}){ret}",
                "docstring": fn["docstring"],
            }
            if fn.get("selectionLine"):
                f_comp["selectionLine"] = fn["selectionLine"]
            components.append(f_comp)

        needs_mod_diag_chip = any(
            d.get("origin", {}).get("chipId") == f"entry:{rel}:__module__"
            for d in file_diagnostics
        ) or any(
            uc.get("ownerId") == f"entry:{rel}:__module__"
            for uc in analysis.get("unknownCalls", [])
        )
        if (analysis["hasModuleEntry"] and info["entryInfo"]["kind"] != "library") or needs_mod_diag_chip or rel in module_owners:
            entry_info = info["entryInfo"]
            module_owner = module_owners.get(rel)
            if module_owner:
                sig = "module top-level statements"
                doc = "Top-level statements with calls or control flow."
            elif entry_info["kind"] == "main_guard":
                sig = f'if __name__ == "__main__" (L{entry_info["mainGuardLine"]})'
                doc = "Guarded CLI/script entry point (runs only when executed directly)."
            elif entry_info["kind"] == "main_module":
                sig = "__main__.py package entry"
                doc = "Package entry module executed via python -m."
            else:
                sig = "module top-level statements"
                doc = "Top-level statements with calls or control flow."
            entry_end = (
                entry_info.get("mainGuardEndLine") or entry_info["entryLine"]
                if entry_info["kind"] == "main_guard"
                else info["lineCount"]
            )
            components.append({
                "id": f"entry:{rel}:__module__",
                "kind": "entrypoint",
                "name": "__main__" if not module_owner and entry_info["kind"] == "main_guard" else "<module>",
                "line": module_owner["line"] if module_owner else entry_info["entryLine"],
                "endLine": module_owner["endLine"] if module_owner else entry_end,
                "signature": sig,
                "docstring": doc,
            })

        # Add dedicated dynamic/unresolved sink nodes if present so they are visually distinct
        internal_edges = list(analysis["internalEdges"])
        if analysis["dynamicRefs"]:
            dyn_node_id = f"dyn:{rel}"
            components.append({
                "id": dyn_node_id,
                "kind": "dynamic_sink",
                "name": "Dynamic / Runtime Targets",
                "line": analysis["dynamicRefs"][0]["line"],
                "endLine": analysis["dynamicRefs"][0]["line"],
                "signature": f"{len(analysis['dynamicRefs'])} dynamic expression(s)",
                "docstring": "Calls resolved at runtime (getattr, importlib, callbacks, subscript calls). Not executed by static analysis.",
            })
            seen_dyn = set()
            for dref in analysis["dynamicRefs"]:
                key = (dref["fromId"], dref["label"])
                if key in seen_dyn:
                    continue
                seen_dyn.add(key)
                internal_edges.append({
                    "source": dref["fromId"],
                    "target": dyn_node_id,
                    "kind": "dynamic",
                    "label": dref["label"],
                    "status": "dynamic",
                    "line": dref["line"],
                    "detail": dref["detail"],
                })

        if analysis["unresolvedRefs"]:
            unres_node_id = f"unres:{rel}"
            components.append({
                "id": unres_node_id,
                "kind": "unresolved_sink",
                "name": "Unresolved Targets",
                "line": analysis["unresolvedRefs"][0]["line"],
                "endLine": analysis["unresolvedRefs"][0]["line"],
                "signature": f"{len(analysis['unresolvedRefs'])} unresolved reference(s)",
                "docstring": "References whose target could not be statically determined (e.g. untyped receiver or missing symbol).",
            })
            seen_unres = set()
            for uref in analysis["unresolvedRefs"]:
                key = (uref["fromId"], uref["label"])
                if key in seen_unres:
                    continue
                seen_unres.add(key)
                internal_edges.append({
                    "source": uref["fromId"],
                    "target": unres_node_id,
                    "kind": "unresolved",
                    "label": uref["label"],
                    "status": "unresolved",
                    "line": uref["line"],
                    "detail": uref["detail"],
                })

        # Build BOTTOM RAIL: Outputs (exported symbols + consumers)
        outputs: list[dict[str, Any]] = []
        explicit_exports = info["explicitExports"]
        export_candidates: list[tuple[str, str, str, int]] = []  # (sym_name, comp_id, comp_kind, line)

        for cname, cdata in info["constants"].items():
            if (explicit_exports is not None and cname in explicit_exports) or cname in consumed_syms:
                export_candidates.append((cname, cdata["id"], "data", cdata["line"]))
        for cls in info["classes"].values():
            if explicit_exports is not None:
                if cls["name"] in explicit_exports:
                    export_candidates.append((cls["name"], cls["id"], "class", cls["line"]))
            elif not cls["name"].startswith("_") or cls["name"] in consumed_syms:
                export_candidates.append((cls["name"], cls["id"], "class", cls["line"]))
        for fn in info["functions"].values():
            if explicit_exports is not None:
                if fn["name"] in explicit_exports:
                    export_candidates.append((fn["name"], fn["id"], "function", fn["line"]))
            elif not fn["name"].startswith("_") or fn["name"] in consumed_syms:
                export_candidates.append((fn["name"], fn["id"], "function", fn["line"]))

        for sym_name, comp_id, comp_kind, line in export_candidates:
            consumers = sorted(consumed_syms.get(sym_name, set()))
            out_id = f"out:{rel}:{sym_name}"
            outputs.append({
                "id": out_id,
                "kind": "output_export",
                "name": sym_name,
                "symbolKind": comp_kind,
                "line": line,
                "consumers": consumers,
                "explicitExport": bool(explicit_exports and sym_name in explicit_exports),
                "label": f"export {sym_name}" + (f" -> {len(consumers)} file(s)" if consumers else ""),
                "detail": (
                    f"Consumed by: {', '.join(consumers)}"
                    if consumers
                    else ("Listed in __all__" if explicit_exports and sym_name in explicit_exports else "Public module symbol")
                ),
            })
            internal_edges.append({
                "source": comp_id,
                "target": out_id,
                "kind": "export",
                "label": f"exports {sym_name}",
                "status": "resolved",
                "line": line,
                "detail": f"Exposed as module output '{sym_name}'",
            })

        unresolved_import_count = sum(1 for imp in info["imports"] if imp["status"] == "unresolved")
        external_import_count = sum(1 for imp in info["imports"] if imp["status"] == "external")

        files_output.append({
            "id": rel,
            "path": rel,
            "name": info["name"],
            "module": info["module"],
            "lineCount": info["lineCount"],
            "docstring": info["docstring"],
            "parseError": info["parseError"],
            "metrics": {
                "classes": len(info["classes"]),
                "functions": len(info["functions"]),
                "imports": len(info["imports"]),
                "externalImports": external_import_count,
                "unresolvedImports": unresolved_import_count,
                "dynamicRefs": len(analysis["dynamicRefs"]),
                "unresolvedRefs": len(analysis["unresolvedRefs"]),
                "diagnosticCount": len(file_diagnostics),
                "outputs": len(outputs),
            },
            "diagnostics": file_diagnostics,
            "unknownCalls": analysis.get("unknownCalls", []),
            "resourceRefs": info.get("resourceRefs", []),
            "integrationRefs": info.get("integrationRefs", {}),
            "incomingFiles": sorted({inc["fromFile"] for inc in incoming_by_file.get(rel, [])}),
            "entryInfo": info["entryInfo"],
            "callables": callables_by_file.get(rel, []),
            "internal": {
                "inputs": inputs,
                "components": components,
                "outputs": outputs,
                "edges": internal_edges,
            },
        })

    # Format workspace edges with crisp labels
    workspace_edges: list[dict[str, Any]] = []
    for bucket in ws_edge_buckets.values():
        syms = bucket["symbols"]
        preview = ", ".join(syms[:3]) + (f" +{len(syms) - 3}" if len(syms) > 3 else "")
        prefix_map = {"import": "import", "call": "call", "data": "data"}
        prefix = prefix_map.get(bucket["kind"], bucket["kind"])
        workspace_edges.append({
            "id": bucket["id"],
            "source": bucket["source"],
            "target": bucket["target"],
            "kind": bucket["kind"],
            "status": bucket["status"],
            "label": f"{prefix}: {preview}" if preview else prefix,
            "symbols": syms,
            "lines": sorted(bucket["lines"]),
            "detail": f"{prefix.title()} relationship from {bucket['source']} to {bucket['target']} ({', '.join(syms)})",
        })

    workspace_edges.sort(key=lambda e: (e["source"], e["target"], e["kind"]))

    # Pass 4: Static AST Data Flow Extraction (language-neutral DataFlowGraph)
    dfg = PythonDataFlowAnalyzer(parsed_files).analyze()
    data_flow = dfg.to_dict()
    dynamic_wire_evidence = collect_wires(parsed_files)

    all_served_mounts: list[dict[str, Any]] = []
    for info in parsed_files.values():
        all_served_mounts.extend(info.get("servedMounts", []))

    # Release ASTs and intermediate indexes before serializing JSON
    del dfg
    for info in parsed_files.values():
        info.pop("sourceLines", None)
    parsed_files.clear()
    per_file_results.clear()
    callables_by_file.clear()
    ws_edge_buckets.clear()

    omitted_entries = [{"path": p, "language": "python"} for p in omitted_py_sample] if truncated else []
    provider_notices: list[dict[str, Any]] = []
    if truncated:
        preview = ", ".join(p for p in omitted_py_sample[:3])
        extra = f" (+{max(0, total_discovered - len(files_output) - len(omitted_py_sample[:3]))} more)" if total_discovered - len(files_output) > 3 else ""
        omitted_note = f" Omitted include: {preview}{extra}." if preview else ""
        provider_notices.append({
            "level": "info",
            "language": "python",
            "state": "partial",
            "message": f"Python file discovery cap: showing {len(files_output)} of {total_discovered} files (limit {max_files}).{omitted_note}",
            "canRetry": False,
        })

    return {
        "schemaVersion": "1.3.0",
        "analysisMode": "static-ast",
        "analysisProfile": "full",
        "executedTargetCode": False,
        "providerNotices": provider_notices,
        "workspaceRoot": str(root),
        "truncated": truncated,
        "maxFiles": max_files,
        "totalDiscoveredFiles": total_discovered,
        "omittedFiles": omitted_entries,
        "caps": {
            "filesTruncated": truncated,
            "maxFiles": max_files,
            "totalDiscoveredFiles": total_discovered,
            "omittedFileCount": max(0, total_discovered - len(files_output)),
            "omittedFilesSample": omitted_entries,
            "defsTruncated": hierarchy_data["defsTruncated"],
            "defsTruncatedFiles": hierarchy_data.get("defsTruncatedFiles", []),
        },
        "summary": {
            "fileCount": len(files_output),
            "totalDiscoveredFiles": total_discovered,
            "workspaceEdgeCount": len(workspace_edges),
            "parseErrors": sum(1 for f in files_output if f["parseError"] is not None),
            "dynamicRefCount": sum(f["metrics"]["dynamicRefs"] for f in files_output),
            "unresolvedRefCount": sum(
                f["metrics"]["unresolvedRefs"] + f["metrics"]["unresolvedImports"] for f in files_output
            ),
            "diagnosticCount": len(all_diagnostics),
            "confirmedErrorCount": sum(1 for d in all_diagnostics if d.get("confidence") == "confirmed"),
            "probableErrorCount": sum(1 for d in all_diagnostics if d.get("confidence") == "probable"),
            "dataFlowNodes": data_flow["stats"]["nodeCount"],
            "dataFlowEdges": data_flow["stats"]["edgeCount"],
            "definitionCount": len(hierarchy_data["definitions"]),
            "entrySeedCount": len(hierarchy_data["entrySeeds"]),
        },
        "files": files_output,
        "dynamicWireEvidence": dynamic_wire_evidence,
        "workspaceEdges": workspace_edges,
        "servedMounts": all_served_mounts,
        "hierarchy": {
            "definitions": hierarchy_data["definitions"],
            "entrySeeds": hierarchy_data["entrySeeds"],
            "defsTruncated": hierarchy_data["defsTruncated"],
        },
        "diagnostics": all_diagnostics,
        "dataFlow": data_flow,
    }


def _build_light_file_summary(
    root: Path,
    file_path: Path,
    module_index: dict[str, str],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """
    Stream-parse a single Python file, extract compact summary + hierarchy calls,
    and immediately release its AST tree so peak RAM stays O(1 AST).
    """
    rel = to_posix_rel(file_path, root)
    try:
        st = file_path.stat()
        mtime_ns = str(int(getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))))
        size = int(st.st_size)
    except OSError:
        mtime_ns = "0"
        size = 0

    info = parse_file_symbols(root, file_path, module_index, include_static_hints=False, collect_capabilities=False)
    hraw = extract_hierarchy_raw_for_file(info)
    tree = info.get("tree")
    if tree is not None:
        info["tree"] = None
        del tree
    info.pop("sourceLines", None)

    raw_imports = [
        {
            "id": imp["id"],
            "kind": imp["kind"],
            "module": imp["module"],
            "baseModule": imp.get("baseModule", ""),
            "rawSymbol": imp.get("rawSymbol", imp.get("symbol") or ""),
            "level": imp.get("level", 0),
            "localName": imp["localName"],
            "line": imp["line"],
            "noAlias": imp.get("noAlias", False),
            "isLocal": bool(imp.get("isLocal", False)),
            "scopeId": imp.get("scopeId"),
        }
        for imp in info["imports"]
    ]

    compact = {
        "id": rel,
        "path": rel,
        "name": info["name"],
        "module": info["module"],
        "lineCount": info["lineCount"],
        "docstring": info["docstring"],
        "parseError": info["parseError"],
        "classesCount": len(info["classes"]),
        "functionsCount": len(info["functions"]),
        "importsCount": len(info["imports"]),
        "entryInfo": info["entryInfo"],
        "resourceRefs": info.get("resourceRefs", []),
        "servedMounts": info.get("servedMounts", []),
        "integrationRefs": info.get("integrationRefs", {}),
        "rawImports": raw_imports,
        "exportNames": list(info["functions"]) + list(info["classes"]) + list(info["constants"]),
        "hierarchyRaw": hraw,
    }
    cache_meta = {
        "mtimeNs": mtime_ns,
        "size": size,
        "summary": compact,
    }
    return compact, cache_meta


def analyze_scalable_workspace(
    workspace_root: str,
    *,
    summary_max_files: int = 100000,
    detailed_limit: int = 250,
    cache_input: dict[str, Any] | None = None,
    emit_cache: bool = False,
    cache_file: str | None = None,
    scalable_reason: str = "threshold",
) -> dict[str, Any]:
    """
    Low-RAM streaming summary scan: parses at most a small bounded batch of ASTs at a time,
    immediately releases trees, reuses unchanged files from cache_input/cache_file, and links
    a single shared compact indexed graph for both Circuit Map and Hierarchy.
    """
    root = Path(workspace_root).resolve()
    if not root.exists() or not root.is_dir():
        return {
            "error": f"Workspace path does not exist or is not a directory: {workspace_root}",
            "workspaceRoot": str(root),
            "files": [],
            "workspaceEdges": [],
        }

    py_files, truncated, total_discovered, omitted_py_sample = discover_python_files_with_omitted(root, summary_max_files)
    module_index = build_module_index(root, py_files)

    if cache_input is None and cache_file and os.path.isfile(cache_file):
        try:
            with gzip.open(cache_file, "rt", encoding="utf-8") as gz_in:
                loaded = json.load(gz_in)
                if isinstance(loaded, dict):
                    cache_input = loaded
        except Exception:
            cache_input = None

    prev_files_cache = (cache_input or {}).get("files", {}) if isinstance(cache_input, dict) else {}
    next_files_cache: dict[str, dict[str, Any]] = {}
    summaries_by_file: dict[str, dict[str, Any]] = {}
    reused_count = 0
    reparsed_count = 0
    uncached_paths: list[tuple[str, Path]] = []

    for file_path in py_files:
        rel = to_posix_rel(file_path, root)
        try:
            st = file_path.stat()
            mtime_ns = str(int(getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))))
            size = int(st.st_size)
        except OSError:
            mtime_ns = "-1"
            size = -1

        cached = prev_files_cache.get(rel)
        if (
            rel not in EDITOR_BUFFERS
            and isinstance(cached, dict)
            and size >= 0
            and str(cached.get("mtimeNs", "")) == mtime_ns
            and cached.get("size") == size
            and isinstance(cached.get("summary"), dict)
            and "exportNames" in cached["summary"]
        ):
            compact = cached["summary"]
            summaries_by_file[rel] = compact
            next_files_cache[rel] = cached
            reused_count += 1
        else:
            uncached_paths.append((rel, file_path))

    if uncached_paths:
        if len(uncached_paths) > 16:
            workers = min(8, os.cpu_count() or 4)
            chunk_size = 64
            with ThreadPoolExecutor(max_workers=workers) as pool:
                for start in range(0, len(uncached_paths), chunk_size):
                    batch = uncached_paths[start : start + chunk_size]
                    futs = [(rel, pool.submit(_build_light_file_summary, root, fp, module_index)) for rel, fp in batch]
                    for rel, fut in futs:
                        compact, cache_entry = fut.result()
                        summaries_by_file[rel] = compact
                        next_files_cache[rel] = cache_entry
                        reparsed_count += 1
        else:
            for rel, file_path in uncached_paths:
                compact, cache_entry = _build_light_file_summary(root, file_path, module_index)
                summaries_by_file[rel] = compact
                next_files_cache[rel] = cache_entry
                reparsed_count += 1

    deleted_count = sum(1 for k in prev_files_cache.keys() if k not in summaries_by_file) if prev_files_cache else 0

    if cache_file:
        try:
            cache_dir = os.path.dirname(os.path.abspath(cache_file))
            if cache_dir:
                os.makedirs(cache_dir, exist_ok=True)
            with gzip.open(cache_file, "wt", encoding="utf-8", compresslevel=1) as gz_out:
                json.dump({"version": "0.7.0", "files": next_files_cache}, gz_out, separators=(",", ":"))
        except Exception:
            pass

    linked = link_hierarchy_definitions(
        summaries_by_file,
        module_index,
        resolve_module_target,
        max_defs=MAX_SCALABLE_DEFS,
    )
    bindings_by_file = linked["bindingsByFile"]

    # Build bounded workspace edges from resolved imports + resolved cross-file calls
    ws_edge_buckets: dict[tuple[str, str, str], dict[str, Any]] = {}
    incoming_by_file: dict[str, set[str]] = defaultdict(set)
    edges_truncated = False

    def add_ws_edge(src: str, dst: str, kind: str, sym: str, line: int) -> None:
        nonlocal edges_truncated
        if src == dst:
            return
        key = (src, dst, kind)
        if key not in ws_edge_buckets:
            if len(ws_edge_buckets) >= MAX_SCALABLE_WS_EDGES:
                edges_truncated = True
                return
            ws_edge_buckets[key] = {
                "id": f"ws:{src}->{dst}:{kind}",
                "source": src,
                "target": dst,
                "kind": kind,
                "status": "resolved",
                "symbols": [],
                "lines": [],
            }
        b = ws_edge_buckets[key]
        if sym and len(b["symbols"]) < 8 and sym not in b["symbols"]:
            b["symbols"].append(sym)
        if len(b["lines"]) < 12 and line not in b["lines"]:
            b["lines"].append(line)

    raw_import_bindings = linked.get("rawImportBindings", {})
    for rel, bindings in bindings_by_file.items():
        file_raw_map = raw_import_bindings.get(rel, {})
        for imp in summaries_by_file[rel].get("rawImports", []):
            b = file_raw_map.get(imp["id"]) or bindings.get(imp["localName"])
            if b and b["status"] == "resolved" and b.get("targetFile"):
                sym = b.get("symbol") or b["resolvedModule"].split(".")[-1]
                add_ws_edge(rel, b["targetFile"], "import", sym, imp["line"])
                incoming_by_file[b["targetFile"]].add(rel)

    for src, dst, sym, line in linked["crossFileCalls"]:
        add_ws_edge(src, dst, "call", sym, line)
        incoming_by_file[dst].add(src)

    unknown_calls_by_file: dict[str, list[dict[str, Any]]] = defaultdict(list)
    unknown_calls_truncated = False
    total_unknown_calls = 0
    max_scalable_unknown_calls = 5000

    def _collect_scalable_unknown(steps: list[dict[str, Any]], d_rec: dict[str, Any], owner_chip: str) -> None:
        nonlocal unknown_calls_truncated, total_unknown_calls
        f_rel = d_rec["file"]
        for st in steps:
            if st.get("kind") == "branch":
                for br in st.get("branches", []):
                    _collect_scalable_unknown(br.get("steps", []), d_rec, owner_chip)
                continue
            status = st.get("status")
            if status in ("unresolved", "dynamic"):
                if total_unknown_calls >= max_scalable_unknown_calls:
                    unknown_calls_truncated = True
                    return
                total_unknown_calls += 1
                line = st.get("line", d_rec.get("line", 1))
                col = st.get("column", 1)
                lbl = st.get("label", "unknown()")
                unknown_calls_by_file[f_rel].append({
                    "id": f"uk:py:{f_rel}:{line}:{col}:{len(unknown_calls_by_file[f_rel]) + 1}",
                    "file": f_rel,
                    "language": "python",
                    "line": line,
                    "column": col,
                    "expression": lbl,
                    "target": lbl.rstrip("()"),
                    "category": status,
                    "reason": st.get("detail") or f"Unresolved or dynamic call '{lbl}'.",
                    "ownerId": owner_chip,
                    "ownerCallableId": d_rec["id"],
                    "ownerName": d_rec.get("qualname") or d_rec.get("name", ""),
                })

    def_map_by_id = {d["id"]: d for d in linked["definitions"]}
    for d_rec in linked["definitions"]:
        if unknown_calls_truncated:
            break
        cur_d = d_rec
        guard = 0
        while cur_d.get("parentId") and cur_d["parentId"] in def_map_by_id and guard < 8:
            cur_d = def_map_by_id[cur_d["parentId"]]
            guard += 1
        owner_chip = cur_d["id"]
        if owner_chip.startswith(f"entry:{d_rec['file']}:__main__"):
            owner_chip = f"entry:{d_rec['file']}:__module__"
        _collect_scalable_unknown(d_rec.get("steps", []), d_rec, owner_chip)

    files_output: list[dict[str, Any]] = []
    for rel in sorted(summaries_by_file.keys()):
        fsum = summaries_by_file[rel]
        bindings = bindings_by_file.get(rel, {})
        file_raw_map = raw_import_bindings.get(rel, {})
        all_imp_recs = list(file_raw_map.values()) if file_raw_map else list(bindings.values())
        ext_count = sum(1 for b in all_imp_recs if b["status"] == "external")
        unres_imp_count = sum(1 for b in all_imp_recs if b["status"] == "unresolved")
        f_unknowns = unknown_calls_by_file.get(rel, [])
        f_dyn_count = sum(1 for u in f_unknowns if u["category"] == "dynamic")
        f_unres_call_count = sum(1 for u in f_unknowns if u["category"] == "unresolved")
        files_output.append({
            "id": rel,
            "path": rel,
            "name": fsum["name"],
            "module": fsum["module"],
            "lineCount": fsum["lineCount"],
            "docstring": fsum["docstring"],
            "parseError": fsum["parseError"],
            "detailLoaded": False,
            "metrics": {
                "classes": fsum["classesCount"],
                "functions": fsum["functionsCount"],
                "imports": fsum["importsCount"],
                "externalImports": ext_count,
                "unresolvedImports": unres_imp_count,
                "dynamicRefs": f_dyn_count,
                "unresolvedRefs": f_unres_call_count,
                "diagnosticCount": 0,
                "outputs": 0,
            },
            "diagnostics": [],
            "unknownCalls": f_unknowns,
            "resourceRefs": fsum.get("resourceRefs", []),
            "integrationRefs": fsum.get("integrationRefs", {}),
            "incomingFiles": sorted(incoming_by_file.get(rel, set())),
            "entryInfo": fsum["entryInfo"],
        })

    workspace_edges: list[dict[str, Any]] = []
    for bucket in ws_edge_buckets.values():
        syms = bucket["symbols"]
        preview = ", ".join(syms[:3]) + (f" +{len(syms) - 3}" if len(syms) > 3 else "")
        prefix = bucket["kind"]
        workspace_edges.append({
            "id": bucket["id"],
            "source": bucket["source"],
            "target": bucket["target"],
            "kind": bucket["kind"],
            "status": bucket["status"],
            "label": f"{prefix}: {preview}" if preview else prefix,
            "symbols": syms,
            "lines": sorted(bucket["lines"]),
            "detail": f"{prefix.title()} relationship from {bucket['source']} to {bucket['target']}",
        })
    workspace_edges.sort(key=lambda e: (e["source"], e["target"], e["kind"]))

    omitted_entries = [{"path": p, "language": "python"} for p in omitted_py_sample] if truncated else []
    result: dict[str, Any] = {
        "schemaVersion": "1.3.0",
        "analysisMode": "static-ast",
        "analysisProfile": "scalable-summary",
        "scalableReason": scalable_reason,
        "executedTargetCode": False,
        "workspaceRoot": str(root),
        "truncated": truncated,
        "maxFiles": summary_max_files,
        "detailedLimit": detailed_limit,
        "totalDiscoveredFiles": total_discovered,
        "omittedFiles": omitted_entries,
        "caps": {
            "filesTruncated": truncated,
            "summaryMaxFiles": summary_max_files,
            "omittedFileCount": max(0, total_discovered - len(files_output)),
            "omittedFilesSample": omitted_entries,
            "defsTruncated": linked["defsTruncated"],
            "defsTruncatedFiles": linked.get("defsTruncatedFiles", []),
            "maxDefs": MAX_SCALABLE_DEFS,
            "edgesTruncated": edges_truncated,
            "maxWsEdges": MAX_SCALABLE_WS_EDGES,
            "unknownCallsTruncated": unknown_calls_truncated,
            "maxUnknownCalls": max_scalable_unknown_calls,
            "dataFlowOmitted": True,
        },
        "scanStats": {
            "reusedFiles": reused_count,
            "reparsedFiles": reparsed_count,
            "deletedFiles": deleted_count,
            "totalFiles": len(files_output),
        },
        "summary": {
            "fileCount": len(files_output),
            "totalDiscoveredFiles": total_discovered,
            "workspaceEdgeCount": len(workspace_edges),
            "parseErrors": sum(1 for f in files_output if f["parseError"] is not None),
            "dynamicRefCount": sum(f["metrics"]["dynamicRefs"] for f in files_output),
            "unresolvedRefCount": sum(
                f["metrics"]["unresolvedRefs"] + f["metrics"]["unresolvedImports"] for f in files_output
            ),
            "diagnosticCount": 0,
            "confirmedErrorCount": 0,
            "probableErrorCount": 0,
            "dataFlowNodes": 0,
            "dataFlowEdges": 0,
            "definitionCount": len(linked["definitions"]),
            "entrySeedCount": len(linked["entrySeeds"]),
        },
        "files": files_output,
        "workspaceEdges": workspace_edges,
        "servedMounts": [m for fsum in summaries_by_file.values() for m in fsum.get("servedMounts", [])],
        "hierarchy": {
            "definitions": linked["definitions"],
            "entrySeeds": linked["entrySeeds"],
            "defsTruncated": linked["defsTruncated"],
        },
        "diagnostics": [],
        "dataFlow": {
            "schemaVersion": "1.0.0",
            "nodes": [],
            "edges": [],
            "truncated": True,
            "omittedInScalableMode": True,
            "truncationReason": "Whole-project data-flow omitted in scalable summary mode; open a file to inspect its local data flow on demand.",
            "stats": {"nodeCount": 0, "edgeCount": 0},
        },
    }
    if emit_cache:
        result["_pass1Cache"] = {"version": "0.7.0", "files": next_files_cache}
    return result


def _collect_contiguous_init_ancestors(target_file: Path, root: Path, seen_paths: list[Path]) -> list[Path]:
    """Walk upward from target_file's parent collecting contiguous __init__.py files and package roots."""
    roots: list[Path] = [root]
    cur = target_file.parent
    last_pkg_root = None
    while True:
        init_file = cur / "__init__.py"
        if init_file.is_file():
            seen_paths.append(init_file)
            last_pkg_root = cur.parent
        elif last_pkg_root is not None:
            if last_pkg_root not in roots:
                roots.append(last_pkg_root)
            last_pkg_root = None
        if cur == root or cur.parent == cur:
            break
        cur = cur.parent
    # Also allow immediate parent folders between root and target to act as candidate source roots if they host __init__.py pkgs
    cur = target_file.parent
    while cur != root and cur.parent != cur:
        if cur not in roots:
            roots.append(cur)
        cur = cur.parent
    return roots


def _probe_module_candidates(
    root: Path,
    mod_name: str,
    prefix_bases: list[Path],
    seen_paths: list[Path],
) -> None:
    """Resolve candidate workspace .py files and contiguous __init__.py ancestors in O(depth * roots)."""
    if not mod_name:
        return
    parts = [p for p in mod_name.split(".") if p and p not in (".", "..")]
    if not parts:
        return
    for prefix_base in prefix_bases:
        if not prefix_base.exists():
            continue
        # Only probe subpackage/module under prefix_base when package dirs actually have __init__.py (for sub-roots)
        is_root = prefix_base == root
        top_pkg_init = (prefix_base / parts[0] / "__init__.py").is_file()
        if not is_root and not top_pkg_init:
            continue
        for k in range(len(parts), 0, -1):
            sub = parts[:k]
            py_cand = prefix_base.joinpath(*sub[:-1], f"{sub[-1]}.py")
            if py_cand.is_file():
                seen_paths.append(py_cand)
            init_cand = prefix_base.joinpath(*sub, "__init__.py")
            if init_cand.is_file():
                seen_paths.append(init_cand)


def _discover_nested_package_roots(root: Path, wanted_top_pkgs: set[str], max_scan: int = 50000) -> list[Path]:
    """Bounded scan for directories containing `<top_pkg>/__init__.py` across nested source roots."""
    if not wanted_top_pkgs:
        return []
    found_roots: list[Path] = []
    seen_roots: set[str] = set()
    visited = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in IGNORED_DIRS and not d.startswith("."))
        visited += 1
        if visited > max_scan:
            break
        dp = Path(dirpath)
        base_name = dp.name
        if base_name in wanted_top_pkgs and "__init__.py" in filenames:
            parent = dp.parent
            sp = str(parent)
            if sp not in seen_roots:
                seen_roots.add(sp)
                found_roots.append(parent)
    return found_roots


def _collect_probe_files_for_target(root: Path, target_abs: Path, rel_norm: str) -> list[Path]:
    """Collect target file + direct candidate modules/packages without parsing unrelated files."""
    probed: list[Path] = [target_abs]
    try:
        src = read_source(root, target_abs)
        tree = ast.parse(src, filename=rel_norm)
    except (OSError, SyntaxError):
        return probed

    prefix_bases = _collect_contiguous_init_ancestors(target_abs, root, probed)
    pkg_parts = package_parts_from_rel(rel_norm)
    abs_mods: list[str] = []
    rel_mods: list[str] = []

    def walk_imports(stmts_list: list[ast.stmt]) -> None:
        for stmt in stmts_list:
            if isinstance(stmt, ast.Import):
                for alias in stmt.names:
                    abs_mods.append(alias.name)
            elif isinstance(stmt, ast.ImportFrom):
                mod = stmt.module or ""
                lvl = stmt.level or 0
                if lvl > 0:
                    up = lvl - 1
                    if up <= len(pkg_parts):
                        base = pkg_parts[: len(pkg_parts) - up] if up > 0 else list(pkg_parts)
                        if mod:
                            base.extend(mod.split("."))
                        rel_mods.append(".".join(base))
                        for alias in stmt.names:
                            if alias.name != "*":
                                rel_mods.append(".".join(base + [alias.name]))
                else:
                    if mod:
                        abs_mods.append(mod)
                    for alias in stmt.names:
                        if alias.name != "*":
                            comb = f"{mod}.{alias.name}" if mod else alias.name
                            abs_mods.append(comb)
            elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                walk_imports(stmt.body)
            elif isinstance(stmt, ast.ClassDef):
                for it in stmt.body:
                    if isinstance(it, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        walk_imports(it.body)
            elif isinstance(stmt, ast.If):
                if isinstance(stmt.test, ast.Name) and stmt.test.id == "TYPE_CHECKING":
                    continue
                if isinstance(stmt.test, ast.Attribute) and stmt.test.attr == "TYPE_CHECKING":
                    continue
                walk_imports(stmt.body)
                walk_imports(stmt.orelse)
            elif isinstance(stmt, (ast.Try, getattr(ast, "TryStar", ast.Try))):
                walk_imports(stmt.body)
                for h in stmt.handlers:
                    walk_imports(h.body)
                walk_imports(stmt.orelse)
                walk_imports(stmt.finalbody)
            elif isinstance(stmt, (ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith)):
                walk_imports(stmt.body)

    walk_imports(tree.body)

    wanted_top_pkgs = {
        m.split(".")[0] for m in abs_mods if m and m.split(".")[0] not in STDLIB_MODULES
    }
    if wanted_top_pkgs:
        for extra_root in _discover_nested_package_roots(root, wanted_top_pkgs):
            if extra_root not in prefix_bases:
                prefix_bases.append(extra_root)

    for rm in rel_mods:
        _probe_module_candidates(root, rm, [root], probed)
    for am in abs_mods:
        _probe_module_candidates(root, am, prefix_bases, probed)

    # Ensure every probed module also contributes its contiguous __init__.py ancestor chain (for build_module_index)
    expanded: list[Path] = list(probed)
    for p in probed:
        _collect_contiguous_init_ancestors(p, root, expanded)

    deduped: list[Path] = []
    seen_str: set[str] = set()
    for p in expanded:
        sp = str(p)
        if sp not in seen_str:
            seen_str.add(sp)
            deduped.append(p)
    return deduped


def inspect_single_file(workspace_root: str, rel_path: str, summary_max_files: int = 100000) -> dict[str, Any]:
    """
    On-demand single-file full detail builder for scalable mode.
    Parses only the target file and its direct 1-hop imported workspace files,
    then immediately releases ASTs without walking the entire workspace tree.
    """
    root = Path(workspace_root).resolve()
    if not root.exists() or not root.is_dir():
        return {"error": f"Workspace path does not exist: {workspace_root}"}

    target_abs = (root / rel_path).resolve()
    try:
        rel_norm = target_abs.relative_to(root).as_posix()
    except ValueError:
        return {"error": f"Refused to inspect file outside workspace: {rel_path}"}
    if not target_abs.exists() or not target_abs.is_file():
        return {"error": f"File not found: {rel_path}"}

    probe_files = _collect_probe_files_for_target(root, target_abs, rel_norm)
    module_index = build_module_index(root, probe_files)
    pkg_meta = build_workspace_package_meta(root, probe_files)

    target_info = parse_file_symbols(root, target_abs, module_index, include_static_hints=False)
    parsed_subset: dict[str, dict[str, Any]] = {rel_norm: target_info}

    for imp in target_info.get("imports", []):
        tf = imp.get("targetFile")
        if tf and tf not in parsed_subset:
            dep_abs = (root / tf).resolve()
            if dep_abs.exists() and dep_abs.is_file():
                parsed_subset[tf] = parse_file_symbols(root, dep_abs, module_index, include_static_hints=False)

    res = analyze_file_diagnostics_and_refs(
        target_info,
        parsed_subset,
        module_index,
        pkg_meta,
        resolve_module_target,
        package_parts_from_rel,
        truncated=False,
        emit_diagnostics=False,
    )
    callables = extract_all_file_callables({rel_norm: target_info}).get(rel_norm, [])

    inputs: list[dict[str, Any]] = []
    for imp in target_info["imports"]:
        label = f"from {imp['module']} import {imp['symbol']}" if imp["symbol"] else f"import {imp['module']}"
        if imp["localName"] != (imp["symbol"] or imp["module"].split(".")[0]):
            label += f" as {imp['localName']}"
        inputs.append({
            "id": imp["id"],
            "kind": "input_import",
            "name": imp["localName"],
            "label": label,
            "module": imp["module"],
            "symbol": imp["symbol"],
            "targetFile": imp["targetFile"],
            "status": imp["status"],
            "broken": False,
            "line": imp["line"],
            "detail": imp["detail"],
        })

    components: list[dict[str, Any]] = []
    referenced_data_ids = {e["source"] for e in res["internalEdges"] if e["source"].startswith("data:")}
    for cname, cdata in target_info["constants"].items():
        if cdata["id"] in referenced_data_ids or (target_info["explicitExports"] and cname in target_info["explicitExports"]):
            components.append({
                "id": cdata["id"],
                "kind": "data",
                "name": cname,
                "line": cdata["line"],
                "endLine": cdata["endLine"],
                "signature": f"{cname} = {cdata.get('valuePreview', '...')}",
                "docstring": "",
            })
    for cls in target_info["classes"].values():
        base_str = f"({', '.join(cls['bases'])})" if cls["bases"] else ""
        components.append({
            "id": cls["id"],
            "kind": "class",
            "name": cls["name"],
            "line": cls["line"],
            "endLine": cls["endLine"],
            "bases": cls["bases"],
            "methods": cls["methods"],
            "signature": f"class {cls['name']}{base_str}",
            "docstring": cls["docstring"],
        })
    for fn in target_info["functions"].values():
        prefix = "async def " if fn["isAsync"] else "def "
        ret = f" -> {fn['returns']}" if fn["returns"] else ""
        components.append({
            "id": fn["id"],
            "kind": "function",
            "name": fn["name"],
            "line": fn["line"],
            "endLine": fn["endLine"],
            "args": fn["args"],
            "returns": fn["returns"],
            "isAsync": fn["isAsync"],
            "signature": f"{prefix}{fn['name']}({', '.join(fn['args'])}){ret}",
            "docstring": fn["docstring"],
        })
    needs_mod_unknown = any(
        uc.get("ownerId") == f"entry:{rel_norm}:__module__"
        for uc in res.get("unknownCalls", [])
    )
    if (res["hasModuleEntry"] and target_info["entryInfo"]["kind"] != "library") or needs_mod_unknown:
        ei = target_info["entryInfo"]
        entry_end = ei.get("mainGuardEndLine") or ei["entryLine"] if ei["kind"] == "main_guard" else target_info["lineCount"]
        components.append({
            "id": f"entry:{rel_norm}:__module__",
            "kind": "entrypoint",
            "name": "__main__" if ei["kind"] == "main_guard" else "<module>",
            "line": ei["entryLine"],
            "endLine": entry_end,
            "signature": f'if __name__ == "__main__" (L{ei["mainGuardLine"]})' if ei["kind"] == "main_guard" else "module entry",
            "docstring": "Module entry block",
        })

    internal_edges = list(res["internalEdges"])
    if res["dynamicRefs"]:
        dyn_id = f"dyn:{rel_norm}"
        components.append({
            "id": dyn_id,
            "kind": "dynamic_sink",
            "name": "Dynamic / Runtime Targets",
            "line": res["dynamicRefs"][0]["line"],
            "endLine": res["dynamicRefs"][0]["line"],
            "signature": f"{len(res['dynamicRefs'])} dynamic expression(s)",
            "docstring": "Calls resolved at runtime. Not executed by static analysis.",
        })
        for dref in res["dynamicRefs"]:
            internal_edges.append({
                "source": dref["fromId"],
                "target": dyn_id,
                "kind": "dynamic",
                "label": dref["label"],
                "status": "dynamic",
                "line": dref["line"],
                "detail": dref["detail"],
            })

    if res["unresolvedRefs"]:
        unres_id = f"unres:{rel_norm}"
        components.append({
            "id": unres_id,
            "kind": "unresolved_sink",
            "name": "Unresolved Targets",
            "line": res["unresolvedRefs"][0]["line"],
            "endLine": res["unresolvedRefs"][0]["line"],
            "signature": f"{len(res['unresolvedRefs'])} unresolved reference(s)",
            "docstring": "References whose target could not be statically determined.",
        })
        for uref in res["unresolvedRefs"]:
            internal_edges.append({
                "source": uref["fromId"],
                "target": unres_id,
                "kind": "unresolved",
                "label": uref["label"],
                "status": "unresolved",
                "line": uref["line"],
                "detail": uref["detail"],
            })

    outputs: list[dict[str, Any]] = []
    explicit_exports = target_info["explicitExports"]
    for cls in target_info["classes"].values():
        if explicit_exports is None or cls["name"] in explicit_exports:
            out_id = f"out:{rel_norm}:{cls['name']}"
            outputs.append({
                "id": out_id,
                "kind": "output_export",
                "name": cls["name"],
                "symbolKind": "class",
                "line": cls["line"],
                "consumers": [],
                "label": f"export {cls['name']}",
                "detail": "Exported class",
            })
            internal_edges.append({
                "source": cls["id"],
                "target": out_id,
                "kind": "export",
                "label": f"exports {cls['name']}",
                "status": "resolved",
                "line": cls["line"],
                "detail": f"Exposed as '{cls['name']}'",
            })
    for fn in target_info["functions"].values():
        if (explicit_exports is None and not fn["name"].startswith("_")) or (explicit_exports and fn["name"] in explicit_exports):
            out_id = f"out:{rel_norm}:{fn['name']}"
            outputs.append({
                "id": out_id,
                "kind": "output_export",
                "name": fn["name"],
                "symbolKind": "function",
                "line": fn["line"],
                "consumers": [],
                "label": f"export {fn['name']}",
                "detail": "Exported function",
            })
            internal_edges.append({
                "source": fn["id"],
                "target": out_id,
                "kind": "export",
                "label": f"exports {fn['name']}",
                "status": "resolved",
                "line": fn["line"],
                "detail": f"Exposed as '{fn['name']}'",
            })

    dfg = PythonDataFlowAnalyzer(parsed_subset).analyze()
    data_flow = dfg.to_dict()
    del dfg
    parsed_subset.clear()

    return {
        "fileId": rel_norm,
        "path": rel_norm,
        "name": target_info["name"],
        "language": "python",
        "lineCount": target_info["lineCount"],
        "docstring": target_info["docstring"],
        "detailLoaded": True,
        "parseError": target_info["parseError"],
        "entryInfo": target_info["entryInfo"],
        "callables": callables,
        "unknownCalls": res.get("unknownCalls", []),
        "resourceRefs": target_info.get("resourceRefs", []),
        "integrationRefs": target_info.get("integrationRefs", {}),
        "internal": {
            "inputs": inputs,
            "components": components,
            "outputs": outputs,
            "edges": internal_edges,
        },
        "dataFlow": data_flow,
        "metrics": {
            "classes": len(target_info["classes"]),
            "functions": len(target_info["functions"]),
            "imports": len(target_info["imports"]),
            "externalImports": sum(1 for i in target_info["imports"] if i["status"] == "external"),
            "unresolvedImports": sum(1 for i in target_info["imports"] if i["status"] == "unresolved"),
            "dynamicRefs": len(res["dynamicRefs"]),
            "unresolvedRefs": len(res["unresolvedRefs"]),
            "outputs": len(outputs),
        },
    }


def _should_enter_scalable_mode(
    root: Path,
    threshold_files: int,
    threshold_lines: int,
    summary_max_files: int,
) -> tuple[bool, str, tuple[list[Path], bool, int]]:
    py_files, truncated, total_discovered = discover_python_files(root, min(threshold_files + 1, summary_max_files))
    if truncated or total_discovered > threshold_files:
        return True, f"file_count>{threshold_files}", (py_files, truncated, total_discovered)
    total_lines = 0
    for fp in py_files:
        try:
            with fp.open("rb") as fh:
                for chunk in iter(lambda: fh.read(65536), b""):
                    total_lines += chunk.count(b"\n")
            total_lines += 1
        except OSError:
            continue
        if total_lines > threshold_lines:
            return True, f"line_count>{threshold_lines}", (py_files, truncated, total_discovered)
    return False, "", (py_files, truncated, total_discovered)


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        sys.stderr.write("Usage: analyze_python.py <workspace_root> [--max-files N] [--mode full|auto|scalable]\n")
        return 2
    workspace_root = argv[1]
    if "--editor-buffers" in argv:
        try:
            payload = json.loads(sys.stdin.read())
            buffers = payload.get("buffers", {})
            if isinstance(buffers, dict):
                EDITOR_BUFFERS.update({k: v for k, v in buffers.items()
                                       if isinstance(k, str) and isinstance(v, str)})
        except (ValueError, TypeError):
            pass

    def get_int_arg(flag: str, default: int) -> int:
        if flag in argv:
            idx = argv.index(flag)
            if idx + 1 < len(argv):
                try:
                    return max(1, int(argv[idx + 1]))
                except ValueError:
                    pass
        return default

    def get_str_arg(flag: str, default: str = "") -> str:
        if flag in argv:
            idx = argv.index(flag)
            if idx + 1 < len(argv):
                return argv[idx + 1]
        return default

    if "--inspect-file" in argv:
        rel_path = get_str_arg("--inspect-file")
        summary_max = get_int_arg("--summary-max-files", 100000)
        detail = inspect_single_file(workspace_root, rel_path, summary_max_files=summary_max)
        json.dump(detail, sys.stdout, separators=(",", ":"))
        return 0

    max_files = get_int_arg("--max-files", 250)
    mode = get_str_arg("--mode", "full")
    threshold_files = get_int_arg("--scalable-threshold-files", max_files)
    threshold_lines = get_int_arg("--scalable-threshold-lines", 50000)
    summary_max_files = get_int_arg("--summary-max-files", 100000)
    include_static_hints = "--include-static-hints" in argv
    emit_cache = "--emit-cache" in argv
    cache_file = get_str_arg("--cache-file", "") if not EDITOR_BUFFERS else ""
    if EDITOR_BUFFERS:
        emit_cache = False

    cache_input = None
    if "--cache-stdin" in argv:
        try:
            raw_stdin = sys.stdin.read()
            if raw_stdin.strip():
                cache_input = json.loads(raw_stdin)
        except Exception:
            cache_input = None

    use_scalable = False
    reason = ""
    precomputed_scan = None
    if mode == "scalable":
        use_scalable = True
        reason = "forced"
    elif mode == "auto":
        root = Path(workspace_root).resolve()
        if root.exists() and root.is_dir():
            use_scalable, reason, scan_tuple = _should_enter_scalable_mode(
                root,
                threshold_files=threshold_files,
                threshold_lines=threshold_lines,
                summary_max_files=summary_max_files,
            )
            if not use_scalable and len(scan_tuple[0]) <= max_files:
                precomputed_scan = scan_tuple

    if use_scalable:
        result = analyze_scalable_workspace(
            workspace_root,
            summary_max_files=summary_max_files,
            detailed_limit=max_files,
            cache_input=cache_input,
            emit_cache=emit_cache,
            cache_file=cache_file or None,
            scalable_reason=reason,
        )
    else:
        result = analyze_workspace(
            workspace_root,
            max_files=max_files,
            include_static_hints=include_static_hints,
            _precomputed_scan=precomputed_scan,
        )

    json.dump(result, sys.stdout, separators=(",", ":"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
