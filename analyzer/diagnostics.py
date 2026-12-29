#!/usr/bin/env python3
"""
Static AST diagnostic & scope-aware reference extractor for CircuitLens.

Identifies strong broken-link evidence (syntax errors, missing local relative/package
modules, absent symbols on known local modules, and clearly unbound direct call typos)
without executing target code or blanket-flagging ordinary dynamic/third-party/untyped code.
"""

from __future__ import annotations

import ast
import builtins
import difflib
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

from python_type_helpers import (
    AMBIGUOUS_TYPE,
    UNTYPED_FIELD,
    attr_chain as _helper_attr_chain,
    clip_text,
    collect_class_field_info,
    collect_fn_container_elem_chains,
    collect_fn_return_chains,
    collect_module_binding_returns,
    extract_container_elem_chain,
    extract_optional_import_try,
    extract_type_chain,
    has_store_target,
    merge_var_type_maps,
    unparse_clip,
)

BUILTINS_SET = set(dir(builtins)) | {"super", "__build_class__", "__import__"}
STDLIB_MODULES = set(getattr(sys, "stdlib_module_names", set()))

DUNDER_MODULE_ATTRS = {
    "__name__",
    "__file__",
    "__doc__",
    "__package__",
    "__spec__",
    "__all__",
    "__path__",
    "__loader__",
    "__cached__",
    "__builtins__",
    "__annotations__",
    "__dict__",
}

DYNAMIC_CALL_NAMES = {"getattr", "setattr", "delattr", "__import__", "eval", "exec"}
DYNAMIC_MODULE_CALLS = {
    ("importlib", "import_module"),
    ("importlib", "reload"),
}

COMMON_BUILTIN_METHODS = {
    "append", "extend", "insert", "pop", "remove", "clear", "copy", "count", "index", "sort", "reverse",
    "get", "items", "keys", "values", "update", "setdefault",
    "strip", "lstrip", "rstrip", "split", "rsplit", "join", "replace", "lower", "upper", "startswith", "endswith", "format",
    "add", "discard", "union", "intersection", "read", "write", "close",
}

MAX_DIAGNOSTICS_PER_FILE = 200


def _clip(text: str | None, limit: int = 80) -> str:
    return clip_text(text, limit)


def _safe_unparse(node: ast.AST | None, limit: int = 80) -> str:
    return unparse_clip(node, limit)


def _get_attr_chain(node: ast.AST) -> list[str] | None:
    ch = _helper_attr_chain(node)
    return list(ch) if ch else None


def _humanize_name(name: str) -> str:
    return " ".join(part for part in str(name or "").replace("_", " ").split() if part) or str(name or "")


def collect_package_module_index(rels: list[str]) -> dict[str, Any]:
    """
    Build workspace module index + package metadata using contiguous __init__.py ancestry.
    Never uses hardcoded directory prefix lists or naked basename matching, and handles
    duplicate package aliases conservatively (refusing ambiguous collisions).
    """
    init_dirs: set[str] = set()
    for rel in rels:
        if rel == "__init__.py":
            init_dirs.add("")
        elif rel.endswith("/__init__.py"):
            init_dirs.add(rel[: -len("/__init__.py")])

    def module_from_parts(parts: list[str]) -> str:
        if parts[-1] == "__init__.py":
            return "__init__" if len(parts) == 1 else ".".join(parts[:-1])
        last = parts[-1][:-3] if parts[-1].endswith(".py") else parts[-1]
        return ".".join(parts[:-1] + [last])

    module_index: dict[str, str] = {}
    module_providers: dict[str, set[str]] = defaultdict(set)
    pkg_dir_owners: dict[str, set[str]] = defaultdict(set)
    alias_pairs: list[tuple[str, str, str, tuple[str, ...]]] = []

    for rel in rels:
        parts = [p for p in rel.split("/") if p]
        if not parts:
            continue
        mod = module_from_parts(parts)
        module_index[mod] = rel
        module_providers[mod].add(rel)

        pkg_dir_parts = parts[:-1]
        idx = len(pkg_dir_parts)
        while idx > 0 and "/".join(pkg_dir_parts[:idx]) in init_dirs:
            idx -= 1
        # Derive extra module aliases ONLY when contiguous __init__.py ancestry sits below a nested root dir (idx > 0)
        if 0 < idx < len(pkg_dir_parts):
            alias_parts = parts[idx:]
            alias_mod = module_from_parts(alias_parts)
            alias_mod_parts = tuple(alias_mod.split("."))
            module_providers[alias_mod].add(rel)
            # Track package directory owners (without mixing __init__.py file paths against dir paths)
            max_k = len(alias_mod_parts) + (1 if parts[-1] == "__init__.py" else 0)
            for k in range(1, max_k):
                pkg_prefix = ".".join(alias_mod_parts[:k])
                pkg_prefix_dir = "/".join(parts[: idx + k])
                pkg_dir_owners[pkg_prefix].add(pkg_prefix_dir)
            alias_pairs.append((rel, alias_mod, "/".join(alias_parts), alias_mod_parts))

    ambiguous_modules: set[str] = {
        m for m, provs in module_providers.items() if len(provs) > 1
    } | {
        p for p, dirs in pkg_dir_owners.items() if len(dirs) > 1
    }

    unambiguous_aliases_by_rel: dict[str, list[str]] = defaultdict(list)
    for rel, alias_mod, alias_variant, alias_mod_parts in alias_pairs:
        if any(".".join(alias_mod_parts[:k]) in ambiguous_modules for k in range(1, len(alias_mod_parts) + 1)):
            continue
        if alias_mod not in module_index:
            module_index[alias_mod] = rel
            unambiguous_aliases_by_rel[rel].append(alias_variant)

    package_dirs: set[str] = set()
    package_children: dict[str, set[str]] = defaultdict(set)
    top_packages: set[str] = set()

    for rel in rels:
        variants = [rel] + unambiguous_aliases_by_rel.get(rel, [])
        for variant in variants:
            parts = [p for p in variant.split("/") if p]
            if not parts:
                continue
            if len(parts) > 1:
                top_packages.add(parts[0])
            for i in range(1, len(parts)):
                pkg = ".".join(parts[:i])
                package_dirs.add(pkg)
                child_raw = parts[i]
                if i == len(parts) - 1 and child_raw.endswith(".py"):
                    child_name = child_raw[:-3]
                    if child_name not in ("__init__", "__main__"):
                        package_children[pkg].add(child_name)
                else:
                    package_children[pkg].add(child_raw)
            if len(parts) == 1 and parts[0].endswith(".py"):
                mod_stem = parts[0][:-3]
                if mod_stem not in ("__init__", "__main__"):
                    package_children[""].add(mod_stem)

    return {
        "moduleIndex": module_index,
        "ambiguousModules": ambiguous_modules,
        "packageDirs": package_dirs,
        "packageChildren": package_children,
        "topPackages": top_packages,
    }


def build_workspace_package_meta(root: Path, py_files: list[Path]) -> dict[str, Any]:
    """Build package directory and child-module lookups for all discovered Python files."""
    rels = [fp.relative_to(root).as_posix() for fp in py_files]
    meta = collect_package_module_index(rels)
    return {
        "packageDirs": meta["packageDirs"],
        "packageChildren": meta["packageChildren"],
        "topPackages": meta["topPackages"],
    }


def make_syntax_diagnostic(rel: str, file_name: str, exc: SyntaxError, source: str) -> dict[str, Any]:
    """Build a confirmed diagnostic for the first parser failure in an invalid file."""
    line = exc.lineno or 1
    col = exc.offset if getattr(exc, "offset", None) and exc.offset > 0 else None
    raw_text = (getattr(exc, "text", None) or "").strip()
    if not raw_text and source:
        lines = source.splitlines()
        if 1 <= line <= len(lines):
            raw_text = lines[line - 1].strip()
    expr = _clip(raw_text, 72) or f"{file_name}:{line}"
    msg = exc.msg or "invalid syntax"
    col_part = f", column {col}" if col else ""
    return {
        "id": f"diag:{rel}:{line}:{col or 0}:syntax_error",
        "file": rel,
        "line": line,
        "column": col,
        "origin": {
            "type": "file",
            "id": rel,
            "chipId": None,
            "name": file_name,
            "line": line,
        },
        "kind": "syntax_error",
        "symbol": file_name,
        "expression": expr,
        "targetModule": None,
        "confidence": "confirmed",
        "severity": "error",
        "cause": f"Python syntax error: {msg}.",
        "beginnerCause": f"Python could not read {file_name} because of a syntax mistake near line {line}.",
        "evidence": f"Parser stopped at line {line}{col_part}: {msg}.",
        "nextCheck": f"Open {rel} at line {line}{col_part} and fix the syntax error so CircuitLens can read the rest of this file.",
        "staticLimit": "Python's parser stops at the first syntax error in a file; later lines are not analyzed until fixed.",
    }


def _collect_target_names(target: ast.AST | None, out: set[str]) -> None:
    if target is None:
        return
    if isinstance(target, ast.Name):
        out.add(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            _collect_target_names(elt, out)
    elif isinstance(target, ast.Starred):
        _collect_target_names(target.value, out)


def _collect_pattern_names(pattern: ast.AST | None, out: set[str]) -> None:
    if pattern is None:
        return
    for node in ast.walk(pattern):
        if isinstance(node, ast.MatchAs) and node.name:
            out.add(node.name)
        elif isinstance(node, ast.MatchStar) and node.name:
            out.add(node.name)
        elif isinstance(node, ast.MatchMapping) and node.rest:
            out.add(node.rest)


def _is_type_checking_guard(test: ast.AST) -> bool:
    if isinstance(test, ast.Name) and test.id == "TYPE_CHECKING":
        return True
    if isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING":
        return True
    return False


def _handler_catches(handler: ast.ExceptHandler, names: set[str]) -> bool:
    if handler.type is None:
        return True
    if isinstance(handler.type, ast.Name):
        return handler.type.id in names or handler.type.id in ("Exception", "BaseException")
    if isinstance(handler.type, ast.Tuple):
        for elt in handler.type.elts:
            if isinstance(elt, ast.Name) and (elt.id in names or elt.id in ("Exception", "BaseException")):
                return True
    return False


def _collect_names_in_stmts(stmts: list[ast.AST], out: set[str], include_nested_globals: bool = False) -> None:
    """Collect names bound in a statement sequence without leaking nested function locals."""
    for stmt in stmts:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            out.add(stmt.name)
            if include_nested_globals:
                for sub in ast.walk(stmt):
                    if isinstance(sub, ast.Global):
                        out.update(sub.names)
        elif isinstance(stmt, ast.Import):
            for alias in stmt.names:
                out.add(alias.asname or alias.name.split(".")[0])
        elif isinstance(stmt, ast.ImportFrom):
            for alias in stmt.names:
                if alias.name != "*":
                    out.add(alias.asname or alias.name)
        elif isinstance(stmt, ast.Assign):
            for t in stmt.targets:
                _collect_target_names(t, out)
            _collect_walrus_in_expr(stmt.value, out)
        elif isinstance(stmt, ast.AnnAssign):
            _collect_target_names(stmt.target, out)
            _collect_walrus_in_expr(stmt.value, out)
        elif isinstance(stmt, ast.AugAssign):
            _collect_target_names(stmt.target, out)
            _collect_walrus_in_expr(stmt.value, out)
        elif hasattr(ast, "TypeAlias") and isinstance(stmt, ast.TypeAlias):
            if isinstance(stmt.name, ast.Name):
                out.add(stmt.name.id)
        elif isinstance(stmt, (ast.For, ast.AsyncFor)):
            _collect_target_names(stmt.target, out)
            _collect_names_in_stmts(stmt.body, out, include_nested_globals)
            _collect_names_in_stmts(stmt.orelse, out, include_nested_globals)
        elif isinstance(stmt, (ast.With, ast.AsyncWith)):
            for item in stmt.items:
                _collect_target_names(item.optional_vars, out)
            _collect_names_in_stmts(stmt.body, out, include_nested_globals)
        elif isinstance(stmt, ast.If):
            _collect_walrus_in_expr(stmt.test, out)
            _collect_names_in_stmts(stmt.body, out, include_nested_globals)
            _collect_names_in_stmts(stmt.orelse, out, include_nested_globals)
        elif isinstance(stmt, ast.While):
            _collect_walrus_in_expr(stmt.test, out)
            _collect_names_in_stmts(stmt.body, out, include_nested_globals)
            _collect_names_in_stmts(stmt.orelse, out, include_nested_globals)
        elif isinstance(stmt, (ast.Try, getattr(ast, "TryStar", ast.Try))):
            _collect_names_in_stmts(stmt.body, out, include_nested_globals)
            for h in stmt.handlers:
                if h.name:
                    out.add(h.name)
                _collect_names_in_stmts(h.body, out, include_nested_globals)
            _collect_names_in_stmts(stmt.orelse, out, include_nested_globals)
            _collect_names_in_stmts(stmt.finalbody, out, include_nested_globals)
        elif hasattr(ast, "Match") and isinstance(stmt, ast.Match):
            for case in stmt.cases:
                _collect_pattern_names(case.pattern, out)
                _collect_names_in_stmts(case.body, out, include_nested_globals)
        elif isinstance(stmt, ast.Expr):
            _collect_walrus_in_expr(stmt.value, out)


def _collect_walrus_in_expr(expr: ast.AST | None, out: set[str]) -> None:
    if expr is None:
        return
    if isinstance(expr, ast.NamedExpr) and isinstance(expr.target, ast.Name):
        out.add(expr.target.id)
    for child in ast.iter_child_nodes(expr):
        if isinstance(child, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            # Walrus targets in comprehensions bind into the enclosing scope in Python 3.8+
            if not isinstance(child, ast.Lambda):
                _collect_walrus_in_expr(child, out)
        else:
            _collect_walrus_in_expr(child, out)


def _collect_function_locals(fn_node: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    names: set[str] = set()
    for a in fn_node.args.posonlyargs + fn_node.args.args + fn_node.args.kwonlyargs:
        names.add(a.arg)
    if fn_node.args.vararg:
        names.add(fn_node.args.vararg.arg)
    if fn_node.args.kwarg:
        names.add(fn_node.args.kwarg.arg)
    _collect_names_in_stmts(fn_node.body, names, include_nested_globals=False)
    return names


def collect_module_capabilities(tree: ast.Module) -> dict[str, Any]:
    """Collect module-wide bound names and dynamic/wildcard export capabilities."""
    all_names: set[str] = set()
    _collect_names_in_stmts(tree.body, all_names, include_nested_globals=True)

    has_star_import = False
    has_getattr = "__getattr__" in all_names
    has_dynamic_exports = False
    has_future_annotations = False

    for stmt in tree.body:
        if isinstance(stmt, ast.ImportFrom) and stmt.module == "__future__":
            if any(a.name == "annotations" for a in stmt.names):
                has_future_annotations = True

    def scan_module_stmts(stmts: list[ast.AST], in_type_checking: bool = False) -> None:
        nonlocal has_star_import, has_getattr, has_dynamic_exports
        for stmt in stmts:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if stmt.name == "__getattr__":
                    has_getattr = True
                continue
            if isinstance(stmt, ast.ClassDef):
                continue
            if isinstance(stmt, ast.ImportFrom):
                if not in_type_checking and any(a.name == "*" for a in stmt.names):
                    has_star_import = True
            elif isinstance(stmt, ast.If):
                tc = in_type_checking or _is_type_checking_guard(stmt.test)
                scan_module_stmts(stmt.body, tc)
                scan_module_stmts(stmt.orelse, in_type_checking)
            elif isinstance(stmt, (ast.Try, getattr(ast, "TryStar", ast.Try))):
                scan_module_stmts(stmt.body, in_type_checking)
                for h in stmt.handlers:
                    scan_module_stmts(h.body, in_type_checking)
                scan_module_stmts(stmt.orelse, in_type_checking)
                scan_module_stmts(stmt.finalbody, in_type_checking)
            elif isinstance(stmt, (ast.With, ast.AsyncWith, ast.For, ast.AsyncFor, ast.While)):
                scan_module_stmts(stmt.body, in_type_checking)
            elif isinstance(stmt, ast.AugAssign) and isinstance(stmt.target, ast.Name) and stmt.target.id == "__all__":
                has_dynamic_exports = True

            for sub in ast.walk(stmt):
                if isinstance(sub, ast.Call):
                    if isinstance(sub.func, ast.Name) and sub.func.id in ("exec", "globals", "eval"):
                        has_dynamic_exports = True
                    elif isinstance(sub.func, ast.Attribute) and isinstance(sub.func.value, ast.Name):
                        if sub.func.value.id == "__all__" and sub.func.attr in ("append", "extend"):
                            has_dynamic_exports = True
                    elif isinstance(sub.func, ast.Name) and sub.func.id == "setattr":
                        has_dynamic_exports = True

    scan_module_stmts(tree.body)
    return {
        "allModuleNames": all_names,
        "hasStarImport": has_star_import,
        "hasGetattr": has_getattr,
        "hasDynamicExports": has_dynamic_exports,
        "hasFutureAnnotations": has_future_annotations,
    }


FOREIGN_LOADER_NAMES = {"CDLL", "WinDLL", "OleDLL", "PyDLL", "LoadLibrary", "dlopen", "FFI"}


def _is_foreign_loader_expr(expr: ast.AST | None) -> bool:
    if not isinstance(expr, ast.Call):
        return False
    ch = _get_attr_chain(expr.func)
    if ch and ch[-1] in FOREIGN_LOADER_NAMES:
        return True
    if isinstance(expr.func, ast.Attribute) and expr.func.attr in FOREIGN_LOADER_NAMES:
        return True
    return False


class _ScopeFrame:
    def __init__(
        self,
        kind: str,
        scope_id: str,
        chip_id: str | None,
        origin_type: str,
        origin_id: str,
        origin_name: str,
        origin_line: int,
        local_names: set[str] | None = None,
        bindings: dict[str, dict[str, Any]] | None = None,
        var_types: dict[str, Any] | None = None,
        foreign_handles: set[str] | None = None,
    ) -> None:
        self.kind = kind
        self.scope_id = scope_id
        self.chip_id = chip_id
        self.origin_type = origin_type
        self.origin_id = origin_id
        self.origin_name = origin_name
        self.origin_line = origin_line
        self.local_names: set[str] = set(local_names or ())
        self.bindings: dict[str, dict[str, Any]] = dict(bindings or {})
        self.var_types: dict[str, Any] = dict(var_types or {})
        self.foreign_handles: set[str] = set(foreign_handles or ())
        self.broken_names: set[str] = set()
        self.has_star_import = False
        self.has_dynamic_ns = False
        self.self_bindings: dict[str, dict[str, Any]] = {}


class _FileReferenceAnalyzer:
    def __init__(
        self,
        file_info: dict[str, Any],
        all_files: dict[str, dict[str, Any]],
        module_index: dict[str, str],
        pkg_meta: dict[str, Any],
        resolve_module_fn: Any,
        package_parts_fn: Any,
        truncated: bool = False,
        emit_diagnostics: bool = False,
    ) -> None:
        self.file_info = file_info
        self.rel = file_info["id"]
        self.all_files = all_files
        self.module_index = module_index
        self.pkg_meta = pkg_meta
        self.resolve_module_fn = resolve_module_fn
        self.package_parts_fn = package_parts_fn
        self.truncated = truncated
        self.emit_diagnostics = emit_diagnostics

        self.internal_edges: list[dict[str, Any]] = []
        self.cross_file_calls: list[dict[str, Any]] = []
        self.cross_file_data: list[dict[str, Any]] = []
        self.dynamic_refs: list[dict[str, Any]] = []
        self.unresolved_refs: list[dict[str, Any]] = []
        self.unknown_calls: list[dict[str, Any]] = []
        self.diagnostics: list[dict[str, Any]] = []
        self.broken_import_ids: set[str] = set()
        self.has_module_entry = False

        self._seen_edge_keys: set[tuple[str, str, str, str]] = set()
        self._seen_diag_keys: set[tuple[int, int, str, str]] = set()
        self._seen_unknown_keys: set[tuple[int, int, str]] = set()
        self._diag_seq: dict[str, int] = defaultdict(int)
        self._top_import_by_key: dict[tuple[int, str], dict[str, Any]] = {
            (imp["line"], imp["localName"]): imp for imp in file_info.get("imports", [])
        }
        self._binding_by_id: dict[str, dict[str, Any]] = {
            imp["id"]: imp for imp in file_info.get("imports", [])
        }
        self._handled_attr_nodes: set[int] = set()

        caps = file_info.get("capabilities") or {}
        mod_scope = _ScopeFrame(
            kind="module",
            scope_id=f"entry:{self.rel}:__module__",
            chip_id=f"entry:{self.rel}:__module__",
            origin_type="module",
            origin_id=f"entry:{self.rel}:__module__",
            origin_name=file_info.get("name", self.rel),
            origin_line=1,
            local_names=caps.get("allModuleNames", set()),
            bindings=file_info.get("bindings", {}),
        )
        mod_scope.has_star_import = bool(caps.get("hasStarImport"))
        mod_scope.has_dynamic_ns = bool(caps.get("hasDynamicExports"))
        self.scopes: list[_ScopeFrame] = [mod_scope]
        self.fn_return_bindings: dict[str, dict[str, Any]] = self._compute_fn_return_bindings(file_info.get("tree"))
        self.fn_return_chains: dict[str, tuple[str, ...]] = collect_fn_return_chains(file_info.get("tree"))

    def _compute_fn_return_bindings(self, tree: ast.Module | None) -> dict[str, dict[str, Any]]:
        """
        Identify pure helper functions and methods that import or return a single unambiguous
        module/symbol binding. Supports local aliases and bounded helper chains; rejects branches/cycles.
        """
        if tree is None:
            return {}
        mod_bindings = self.file_info.get("bindings", {})
        out = collect_module_binding_returns(tree, mod_bindings)
        # Support pure local imports inside direct non-control-flow function bodies
        for st in tree.body:
            if not isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)) or st.name in out:
                continue
            fn_local_binds: dict[str, dict[str, Any]] = {}
            for bstmt in st.body:
                if isinstance(bstmt, (ast.Import, ast.ImportFrom)):
                    for alias in bstmt.names:
                        if alias.name == "*":
                            continue
                        lname = alias.asname or (alias.name.split(".")[0] if isinstance(bstmt, ast.Import) else alias.name)
                        fn_local_binds[lname] = self._make_import_binding(bstmt, alias)
            if fn_local_binds:
                fn_mod = ast.Module(body=[st], type_ignores=[])
                sub = collect_module_binding_returns(fn_mod, {**mod_bindings, **fn_local_binds})
                if st.name in sub:
                    out[st.name] = sub[st.name]
        return out

    def _resolve_rhs_module_binding(self, rhs: ast.AST | None) -> dict[str, Any] | None:
        """Resolve straight-line RHS expressions that unambiguously evaluate to an imported module/symbol binding."""
        if rhs is None:
            return None
        if isinstance(rhs, ast.Name):
            lk, lv = self._lookup_name(rhs.id)
            if lk == "binding" and isinstance(lv, dict):
                return lv
            return None
        if isinstance(rhs, ast.Attribute) and isinstance(rhs.value, ast.Name) and rhs.value.id == "self":
            return self._lookup_self_binding(rhs.attr)
        if isinstance(rhs, ast.Call):
            if isinstance(rhs.func, ast.Name):
                callee_id = rhs.func.id
                lk, _ = self._lookup_name(callee_id)
                if lk == "local_fn" and callee_id in self.fn_return_bindings:
                    return self.fn_return_bindings[callee_id]
            elif isinstance(rhs.func, ast.Attribute) and isinstance(rhs.func.value, ast.Name):
                recv = rhs.func.value.id
                meth = rhs.func.attr
                if recv in ("self", "cls"):
                    owner_cls = self._find_enclosing_class_name()
                    if owner_cls and f"{owner_cls}.{meth}" in self.fn_return_bindings:
                        return self.fn_return_bindings[f"{owner_cls}.{meth}"]
                else:
                    lk, lv = self._lookup_name(recv)
                    if lk == "local_cls" and isinstance(lv, dict):
                        cls_key = f"{lv.get('name', recv)}.{meth}"
                        if cls_key in self.fn_return_bindings:
                            return self.fn_return_bindings[cls_key]
                    else:
                        vt = self._lookup_var_type(recv)
                        if vt and vt != AMBIGUOUS_TYPE:
                            tgt = self._resolve_type_token(vt)
                            if tgt and tgt[0] == "workspace_cls" and tgt[1] == self.rel:
                                cls_key = f"{tgt[2]}.{meth}"
                                if cls_key in self.fn_return_bindings:
                                    return self.fn_return_bindings[cls_key]
        return None

    def _lookup_self_binding(self, attr_name: str) -> dict[str, Any] | None:
        for sc in reversed(self.scopes):
            if sc.kind == "class":
                return sc.self_bindings.get(attr_name)
        return None

    def _compute_class_self_bindings(self, cls_node: ast.ClassDef) -> dict[str, dict[str, Any]]:
        """Resolve unambiguous straight-line `self.<attr> = helper_returning_import()` inside `__init__`."""
        init_fn: ast.FunctionDef | ast.AsyncFunctionDef | None = None
        for item in cls_node.body:
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == "__init__":
                init_fn = item
                break
        if init_fn is None:
            return {}

        attr_counts: dict[str, int] = defaultdict(int)
        ambig_attrs: set[str] = set()
        for item in cls_node.body:
            if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for sub in ast.walk(item):
                if isinstance(sub, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                    tgts = sub.targets if isinstance(sub, ast.Assign) else [sub.target]
                    for t in tgts:
                        if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                            attr_counts[t.attr] += 1
                            if item is not init_fn or isinstance(sub, ast.AugAssign):
                                ambig_attrs.add(t.attr)
        # Disallow control-flow self.<attr> assignments in __init__
        for st in init_fn.body:
            if isinstance(st, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try)):
                for sub in ast.walk(st):
                    if isinstance(sub, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                        tgts = sub.targets if isinstance(sub, ast.Assign) else [sub.target]
                        for t in tgts:
                            if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                                ambig_attrs.add(t.attr)

        init_shadows = _collect_function_locals(init_fn)
        mod_bindings = self.file_info.get("bindings", {})
        resolved: dict[str, dict[str, Any]] = {}
        for st in init_fn.body:
            if isinstance(st, ast.Assign) and len(st.targets) == 1:
                tgt, rhs = st.targets[0], st.value
            elif isinstance(st, ast.AnnAssign) and st.value is not None:
                tgt, rhs = st.target, st.value
            else:
                continue
            if not (isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name) and tgt.value.id == "self"):
                continue
            attr = tgt.attr
            if attr in ambig_attrs or attr_counts.get(attr, 0) != 1:
                continue
            if isinstance(rhs, ast.Call) and isinstance(rhs.func, ast.Name):
                hname = rhs.func.id
                if hname not in init_shadows and hname in self.fn_return_bindings:
                    resolved[attr] = self.fn_return_bindings[hname]
            elif isinstance(rhs, ast.Name) and rhs.id not in init_shadows and rhs.id in mod_bindings:
                resolved[attr] = mod_bindings[rhs.id]
        return resolved

    def _cur(self) -> _ScopeFrame:
        return self.scopes[-1]

    def _add_unknown_call(
        self,
        node: ast.Call,
        category: str,
        target: str,
        reason: str,
        binding_id: str | None = None,
    ) -> None:
        line = getattr(node, "lineno", 1)
        col = (getattr(node, "col_offset", 0) or 0) + 1
        expr = _safe_unparse(node, 96) or target
        key = (line, col, expr)
        if key in self._seen_unknown_keys:
            return
        self._seen_unknown_keys.add(key)
        cur = self._cur()
        if cur.kind == "module":
            self.has_module_entry = True
        owner_id = cur.chip_id or cur.scope_id
        entry: dict[str, Any] = {
            "id": f"uk:py:{self.rel}:{line}:{col}:{len(self.unknown_calls) + 1}",
            "file": self.rel,
            "language": "python",
            "line": line,
            "column": col,
            "expression": expr,
            "target": target,
            "category": category,
            "reason": reason,
            "ownerId": owner_id,
            "ownerCallableId": cur.origin_id,
            "ownerName": cur.origin_name,
        }
        if binding_id:
            entry["bindingId"] = binding_id
        self.unknown_calls.append(entry)

    def _is_foreign_handle(self, name: str) -> bool:
        for i in range(len(self.scopes) - 1, -1, -1):
            frame = self.scopes[i]
            if frame.kind == "class" and i < len(self.scopes) - 1:
                continue
            if name in frame.foreign_handles:
                return True
            if name in frame.local_names and i > 0:
                return False
        return False

    def _find_enclosing_class_name(self) -> str | None:
        for i in range(len(self.scopes) - 1, -1, -1):
            if self.scopes[i].kind == "class":
                return self.scopes[i].origin_name.split(".")[-1]
        return None

    def _class_has_method(self, cls_name: str, method_name: str, seen: set[str] | None = None) -> bool:
        if seen is None:
            seen = set()
        if cls_name in seen:
            return False
        seen.add(cls_name)
        cls_info = self.file_info.get("classes", {}).get(cls_name)
        if not cls_info:
            return False
        if any(m.get("name") == method_name and not m.get("isProperty") for m in cls_info.get("methods", [])):
            return True
        for base in cls_info.get("bases", []):
            base_short = base.split(".")[-1]
            if self._class_has_method(base_short, method_name, seen):
                return True
            rk, rv = self._lookup_name(base.split(".")[0])
            if rk == "binding" and isinstance(rv, dict) and rv.get("status") == "resolved" and rv.get("targetFile"):
                tinfo = self.all_files.get(rv["targetFile"])
                tcls = tinfo.get("classes", {}).get(base_short) if tinfo else None
                if tcls and any(m.get("name") == method_name and not m.get("isProperty") for m in tcls.get("methods", [])):
                    return True
        return False

    def _get_file_fn_return_chains(self, file_rel: str) -> dict[str, tuple[str, ...]]:
        finfo = self.all_files.get(file_rel)
        if not finfo:
            return {}
        cached = finfo.get("_fn_return_chains")
        if cached is None:
            cached = collect_fn_return_chains(finfo.get("tree"))
            finfo["_fn_return_chains"] = cached
        return cached

    def _get_class_field_info(self, file_rel: str, cls_name: str) -> dict[str, Any]:
        finfo = self.all_files.get(file_rel)
        if not finfo:
            return {"fields": {}, "propertyNames": set(), "methodNames": set()}
        cache = finfo.setdefault("_class_field_info", {})
        if cls_name in cache:
            return cache[cls_name]
        cls_meta = finfo.get("classes", {}).get(cls_name)
        cls_node = cls_meta.get("node") if cls_meta else None
        if isinstance(cls_node, ast.ClassDef):
            info = collect_class_field_info(cls_node, self._get_file_fn_return_chains(file_rel))
        else:
            info = {"fields": {}, "propertyNames": set(), "methodNames": set()}
        cache[cls_name] = info
        return info

    def _resolve_type_chain_target(
        self,
        from_file: str,
        type_chain: tuple[str, ...] | list[str] | str,
        *,
        allow_local_lookup: bool = False,
    ) -> tuple[str, Any, str] | None:
        """
        Resolve a type chain like ("Worker",) or ("pkg", "Worker") in `from_file`'s scope.
        Returns ("workspace_cls", file_rel, cls_name), ("external_type", binding, label),
        ("unresolved_binding", binding, label), or None if shadowed/unknown.
        """
        if not type_chain or type_chain in (AMBIGUOUS_TYPE, UNTYPED_FIELD):
            return None
        chain = (type_chain,) if isinstance(type_chain, str) else tuple(type_chain)
        root = chain[0]
        finfo = self.all_files.get(from_file)
        if not finfo:
            return None

        if len(chain) == 1:
            if allow_local_lookup and from_file == self.rel:
                lk, lv = self._lookup_name(root)
                if lk in ("local", "module_var", "local_fn", "broken_already", "uncertain_star", "unbound"):
                    return None
                if lk == "local_cls":
                    return ("workspace_cls", from_file, root)
                if lk == "binding" and isinstance(lv, dict):
                    b = lv
                else:
                    return None
            else:
                if root in finfo.get("classes", {}):
                    return ("workspace_cls", from_file, root)
                b = finfo.get("bindings", {}).get(root)
                if not isinstance(b, dict):
                    return None

            if b.get("status") == "external":
                return ("external_type", b, root)
            if b.get("status") == "unresolved":
                return ("unresolved_binding", b, root)
            if b.get("status") == "resolved" and b.get("targetFile"):
                cur_file = b["targetFile"]
                cur_sym = b.get("symbol") or root
                seen: set[tuple[str, str]] = set()
                for _ in range(6):
                    if (cur_file, cur_sym) in seen:
                        break
                    seen.add((cur_file, cur_sym))
                    tinfo = self.all_files.get(cur_file)
                    if not tinfo:
                        break
                    if cur_sym in tinfo.get("classes", {}):
                        return ("workspace_cls", cur_file, cur_sym)
                    tb = tinfo.get("bindings", {}).get(cur_sym)
                    if isinstance(tb, dict) and tb.get("status") == "resolved" and tb.get("targetFile"):
                        cur_file = tb["targetFile"]
                        cur_sym = tb.get("symbol") or cur_sym
                    elif isinstance(tb, dict) and tb.get("status") == "external":
                        return ("external_type", tb, cur_sym)
                    else:
                        break
            return None

        # Multi-segment type chain: mod.Class or pkg.mod.Class
        if allow_local_lookup and from_file == self.rel:
            lk, lv = self._lookup_name(root)
            if lk != "binding" or not isinstance(lv, dict):
                return None
            b = lv
        else:
            b = finfo.get("bindings", {}).get(root)
            if not isinstance(b, dict):
                return None

        if b.get("status") == "external":
            return ("external_type", b, ".".join(chain))
        if b.get("status") == "unresolved":
            return ("unresolved_binding", b, ".".join(chain))
        if b.get("status") == "resolved" and b.get("targetFile") and not b.get("symbol"):
            tf = b["targetFile"]
            sym = chain[1]
            mod_prefixes = finfo.get("modulePrefixes", {})
            for plen in range(len(chain) - 1, 0, -1):
                pfx = ".".join(chain[:plen])
                if pfx in mod_prefixes and plen < len(chain):
                    tf = mod_prefixes[pfx]
                    sym = chain[plen]
                    break
            tinfo = self.all_files.get(tf)
            if tinfo and sym in tinfo.get("classes", {}):
                return ("workspace_cls", tf, sym)
        return None

    def _find_class_field_entry(
        self,
        file_rel: str,
        cls_name: str,
        attr_name: str,
        seen: set[tuple[str, str]] | None = None,
    ) -> tuple[str, Any]:
        """Look up a field or method on `(file_rel, cls_name)` walking bases cleanly."""
        if seen is None:
            seen = set()
        if (file_rel, cls_name) in seen:
            return ("none", None)
        seen.add((file_rel, cls_name))

        cinfo = self._get_class_field_info(file_rel, cls_name)
        if attr_name in cinfo["fields"]:
            return ("field", (file_rel, cinfo["fields"][attr_name]))
        if attr_name in cinfo["methodNames"]:
            return ("method", (file_rel, cls_name))

        finfo = self.all_files.get(file_rel)
        cls_meta = finfo.get("classes", {}).get(cls_name) if finfo else None
        if cls_meta:
            for base in cls_meta.get("bases", []):
                base_parts = tuple(p for p in base.split(".") if p)
                if not base_parts:
                    continue
                bt = self._resolve_type_chain_target(file_rel, base_parts, allow_local_lookup=False)
                if bt and bt[0] == "workspace_cls":
                    res_kind, res_val = self._find_class_field_entry(bt[1], bt[2], attr_name, seen)
                    if res_kind != "none":
                        return (res_kind, res_val)
        return ("none", None)

    def _find_class_method_target(
        self,
        file_rel: str,
        cls_name: str,
        method_name: str,
        seen: set[tuple[str, str]] | None = None,
    ) -> tuple[str, str, dict[str, Any]] | None:
        if seen is None:
            seen = set()
        if (file_rel, cls_name) in seen:
            return None
        seen.add((file_rel, cls_name))
        finfo = self.all_files.get(file_rel)
        cls_meta = finfo.get("classes", {}).get(cls_name) if finfo else None
        if not cls_meta:
            return None
        for m in cls_meta.get("methods", []):
            if m.get("name") == method_name and not m.get("isProperty"):
                return (file_rel, cls_name, m)
        for base in cls_meta.get("bases", []):
            base_parts = tuple(p for p in base.split(".") if p)
            if not base_parts:
                continue
            bt = self._resolve_type_chain_target(file_rel, base_parts, allow_local_lookup=False)
            if bt and bt[0] == "workspace_cls":
                hit = self._find_class_method_target(bt[1], bt[2], method_name, seen)
                if hit:
                    return hit
        return None

    def _walk_receiver_fields(
        self,
        start_target: tuple[str, Any, str],
        field_segments: list[str],
    ) -> tuple[str, Any, str]:
        cur = start_target
        for seg in field_segments:
            if cur[0] == "external_type":
                return cur
            if cur[0] == "unresolved_binding":
                return cur
            if cur[0] != "workspace_cls":
                return ("untyped", None, seg)
            cur_file, cur_cls = cur[1], cur[2]
            fkind, fval = self._find_class_field_entry(cur_file, cur_cls, seg)
            if fkind == "method":
                return ("non_field_method", cur_file, f"{cur_cls}.{seg}")
            if fkind != "field":
                return ("unknown_attr", cur_file, f"{cur_cls}.{seg}")
            owner_file, ftype = fval
            if ftype == AMBIGUOUS_TYPE:
                return ("ambiguous_field", owner_file, f"{cur_cls}.{seg}")
            if ftype == UNTYPED_FIELD:
                return ("untyped", owner_file, f"{cur_cls}.{seg}")
            nxt = self._resolve_type_chain_target(owner_file, ftype, allow_local_lookup=False)
            if not nxt:
                return ("untyped", owner_file, f"{cur_cls}.{seg}")
            cur = nxt
        return cur

    def _emit_resolved_receiver_method_call(
        self,
        node: ast.Call,
        walked: tuple[str, Any, str],
        chain: list[str],
        scope_id: str,
        line: int,
    ) -> None:
        full_name = ".".join(chain)
        method_name = chain[-1]
        kind, payload, label_hint = walked

        if kind == "external_type":
            if isinstance(payload, dict) and payload.get("id") and payload.get("status"):
                if payload["id"] in self._binding_by_id:
                    self._add_internal(
                        payload["id"],
                        scope_id,
                        "call",
                        f"{label_hint}.{method_name}()",
                        payload["status"],
                        line,
                        f"Calls external/stdlib method '{method_name}()' on {label_hint}",
                    )
            return

        if kind == "unresolved_binding":
            b = payload
            self._add_unknown_call(
                node,
                "unresolved",
                f"{label_hint}.{method_name}",
                f"Method call on '{label_hint}' from unresolved module '{b.get('module', '')}'.",
                binding_id=b.get("id") if isinstance(b, dict) else None,
            )
            return

        if kind == "workspace_cls":
            t_file, t_cls = payload, label_hint
            t_info = self.all_files.get(t_file)
            cls_meta = t_info.get("classes", {}).get(t_cls) if t_info else None
            cinfo = self._get_class_field_info(t_file, t_cls)
            if method_name in cinfo["propertyNames"]:
                self._add_unknown_call(
                    node,
                    "unresolved",
                    f"{full_name}()",
                    f"'{method_name}' on '{t_cls}' is a @property, not a callable method.",
                )
                return
            mhit = self._find_class_method_target(t_file, t_cls, method_name)
            if mhit:
                m_file, m_cls, _ = mhit
                if m_file == self.rel:
                    m_cls_id = self.file_info.get("classes", {}).get(m_cls, {}).get("id")
                    if m_cls_id and m_cls_id != scope_id:
                        self._add_internal(
                            scope_id,
                            m_cls_id,
                            "call",
                            f"{m_cls}.{method_name}()",
                            "resolved",
                            line,
                            f"Method call '{full_name}()' resolved to {m_cls}.{method_name}()",
                        )
                    return
                root_b = None
                lk, lv = self._lookup_name(chain[0])
                if lk == "binding" and isinstance(lv, dict) and lv.get("targetFile") == m_file:
                    root_b = lv
                if root_b:
                    self._add_internal(
                        root_b["id"],
                        scope_id,
                        "call",
                        f"{m_cls}.{method_name}()",
                        root_b["status"],
                        line,
                        f"Method call '{full_name}()' resolved to {m_cls}.{method_name}()",
                    )
                self.cross_file_calls.append({
                    "targetFile": m_file,
                    "symbol": f"{m_cls}.{method_name}",
                    "kind": "call",
                    "label": f"calls {m_cls}.{method_name}()",
                    "line": line,
                })
                return
            # Method not found on resolved workspace class
            if method_name not in COMMON_BUILTIN_METHODS:
                detail = f"Method '{method_name}()' was not found on '{t_cls}'."
                self.unresolved_refs.append({
                    "fromId": scope_id,
                    "label": f"unresolved: {full_name}()",
                    "line": line,
                    "detail": detail,
                })
                self._add_unknown_call(node, "unresolved", f"{full_name}()", detail)
            return

        # untyped / ambiguous_field / unknown_attr / non_field_method
        if method_name in COMMON_BUILTIN_METHODS:
            return
        recv_label = ".".join(chain[:-1])
        if kind == "non_field_method":
            detail = f"'{label_hint}' is a method, not an object field; '.{method_name}()' is unresolved."
        elif kind == "ambiguous_field":
            detail = f"Field '{recv_label}' has ambiguous assignments across methods/branches; '.{method_name}()' not guessed."
        else:
            detail = f"Receiver '{recv_label}' has no statically resolved class type; target of '.{method_name}()' is unresolved."
        self.unresolved_refs.append({
            "fromId": scope_id,
            "label": f"unresolved: {full_name}()",
            "line": line,
            "detail": detail,
        })
        self._add_unknown_call(node, "unresolved", f"{full_name}()", detail)

    def _canonical_type_token(self, resolved: tuple[str, Any, str] | None) -> tuple[str, ...] | None:
        if not resolved:
            return None
        rkind, rpay, rlbl = resolved
        if rkind == "workspace_cls":
            return ("ws", str(rpay), str(rlbl))
        if rkind == "external_type" and isinstance(rpay, dict):
            bid = str(rpay.get("id") or "")
            if bid:
                self._binding_by_id[bid] = rpay
            return ("ext", bid, str(rlbl))
        if rkind == "unresolved_binding" and isinstance(rpay, dict):
            bid = str(rpay.get("id") or "")
            if bid:
                self._binding_by_id[bid] = rpay
            return ("unres", bid, str(rlbl))
        return None

    def _resolve_type_token(self, token: tuple[str, ...] | str | None) -> tuple[str, Any, str] | None:
        if not token or token in (AMBIGUOUS_TYPE, UNTYPED_FIELD):
            return None
        if isinstance(token, tuple) and len(token) == 2 and token[0] == "elem":
            return None
        if isinstance(token, tuple) and len(token) == 3 and token[0] in ("ws", "ext", "unres"):
            tag, a, b = token
            if tag == "ws":
                return ("workspace_cls", a, b)
            if tag == "ext":
                return ("external_type", self._binding_by_id.get(a, {"id": a, "status": "external"}), b)
            if tag == "unres":
                return ("unresolved_binding", self._binding_by_id.get(a, {"id": a, "status": "unresolved"}), b)
        return self._resolve_type_chain_target(self.rel, token, allow_local_lookup=True)

    def _infer_expr_type_token(self, expr: ast.AST | None) -> tuple[str, ...] | None:
        if expr is None or _is_foreign_loader_expr(expr):
            return None
        is_awaited = isinstance(expr, ast.Await)
        inner = expr.value if is_awaited else expr

        if isinstance(inner, ast.Call):
            ch = _helper_attr_chain(inner.func)
            if not ch:
                return None
            if len(ch) == 1:
                lk, lv = self._lookup_name(ch[0])
                if lk == "local_fn":
                    ret_ch = self.fn_return_chains.get(ch[0])
                    if ret_ch:
                        return self._canonical_type_token(
                            self._resolve_type_chain_target(self.rel, ret_ch, allow_local_lookup=True)
                        )
                    return None
                if lk == "local_cls" and not is_awaited:
                    return ("ws", self.rel, ch[0])
                if lk == "binding" and isinstance(lv, dict):
                    if lv.get("status") == "external" and not is_awaited:
                        return self._canonical_type_token(("external_type", lv, ch[0]))
                    if lv.get("status") == "resolved" and lv.get("targetFile"):
                        tf = lv["targetFile"]
                        sym = lv.get("symbol") or ch[0]
                        tinfo = self.all_files.get(tf)
                        if tinfo and sym in tinfo.get("classes", {}) and not is_awaited:
                            return ("ws", tf, sym)
                        ret_ch = self._get_file_fn_return_chains(tf).get(sym)
                        if ret_ch:
                            return self._canonical_type_token(
                                self._resolve_type_chain_target(tf, ret_ch, allow_local_lookup=False)
                            )
                return None

            # len(ch) >= 2
            if ch[0] in ("self", "cls"):
                owner_cls = self._find_enclosing_class_name()
                if not owner_cls:
                    return None
                walked = self._walk_receiver_fields(("workspace_cls", self.rel, owner_cls), list(ch[1:-1]))
                if walked[0] == "workspace_cls":
                    t_file, t_cls = walked[1], walked[2]
                    ret_ch = self._get_file_fn_return_chains(t_file).get(f"{t_cls}.{ch[-1]}")
                    if ret_ch:
                        return self._canonical_type_token(
                            self._resolve_type_chain_target(t_file, ret_ch, allow_local_lookup=False)
                        )
                return None

            lk, lv = self._lookup_name(ch[0])
            if lk == "binding" and isinstance(lv, dict) and lv.get("status") == "resolved" and lv.get("targetFile"):
                tf, attr_name, _ = self._resolve_module_attr_chain(list(ch))
                if tf and attr_name:
                    tinfo = self.all_files.get(tf)
                    if tinfo and attr_name in tinfo.get("classes", {}) and not is_awaited:
                        return ("ws", tf, attr_name)
                    ret_ch = self._get_file_fn_return_chains(tf).get(attr_name)
                    if ret_ch:
                        return self._canonical_type_token(
                            self._resolve_type_chain_target(tf, ret_ch, allow_local_lookup=False)
                        )
            elif lk == "binding" and isinstance(lv, dict) and lv.get("status") == "external" and not is_awaited:
                return self._canonical_type_token(("external_type", lv, ".".join(ch)))
            else:
                vt = self._lookup_var_type(ch[0])
                start_t = self._resolve_type_token(vt)
                if start_t:
                    walked = self._walk_receiver_fields(start_t, list(ch[1:-1]))
                    if walked[0] == "workspace_cls":
                        t_file, t_cls = walked[1], walked[2]
                        ret_ch = self._get_file_fn_return_chains(t_file).get(f"{t_cls}.{ch[-1]}")
                        if ret_ch:
                            return self._canonical_type_token(
                                self._resolve_type_chain_target(t_file, ret_ch, allow_local_lookup=False)
                            )
            return None

        if isinstance(inner, ast.Attribute) and not is_awaited:
            ch = _helper_attr_chain(inner)
            if not ch or len(ch) < 2:
                return None
            if ch[0] in ("self", "cls"):
                owner_cls = self._find_enclosing_class_name()
                if not owner_cls:
                    return None
                walked = self._walk_receiver_fields(("workspace_cls", self.rel, owner_cls), list(ch[1:]))
                return self._canonical_type_token(walked)
            vt = self._lookup_var_type(ch[0])
            start_t = self._resolve_type_token(vt)
            if start_t:
                walked = self._walk_receiver_fields(start_t, list(ch[1:]))
                return self._canonical_type_token(walked)
        return None

    def _add_internal(self, source: str, target: str, kind: str, label: str, status: str, line: int, detail: str) -> None:
        key = (source, target, kind, label)
        if key in self._seen_edge_keys:
            return
        self._seen_edge_keys.add(key)
        self.internal_edges.append({
            "source": source,
            "target": target,
            "kind": kind,
            "label": label,
            "status": status,
            "line": line,
            "detail": detail,
        })

    def _add_diagnostic(
        self,
        *,
        line: int,
        column: int | None,
        kind: str,
        symbol: str,
        expression: str,
        confidence: str,
        cause: str,
        beginner_cause: str,
        evidence: str,
        next_check: str,
        static_limit: str,
        target_module: str | None = None,
        origin_override: dict[str, Any] | None = None,
    ) -> None:
        if not self.emit_diagnostics:
            return
        if len(self.diagnostics) >= MAX_DIAGNOSTICS_PER_FILE:
            return
        col_val = column or 0
        dedupe_key = (line, col_val, kind, symbol)
        if dedupe_key in self._seen_diag_keys:
            return
        self._seen_diag_keys.add(dedupe_key)

        base_id = f"diag:{self.rel}:{line}:{col_val}:{kind}:{symbol}"
        self._diag_seq[base_id] += 1
        diag_id = base_id if self._diag_seq[base_id] == 1 else f"{base_id}#{self._diag_seq[base_id]}"

        cur = self._cur()
        origin = origin_override or {
            "type": cur.origin_type,
            "id": cur.origin_id,
            "chipId": cur.chip_id,
            "name": cur.origin_name,
            "line": cur.origin_line,
        }
        if cur.kind == "module" and origin_override is None:
            self.has_module_entry = True

        self.diagnostics.append({
            "id": diag_id,
            "file": self.rel,
            "line": line,
            "column": column,
            "origin": origin,
            "kind": kind,
            "symbol": symbol,
            "expression": expression,
            "targetModule": target_module,
            "confidence": confidence,
            "severity": "error",
            "cause": cause,
            "beginnerCause": beginner_cause,
            "evidence": evidence,
            "nextCheck": next_check,
            "staticLimit": static_limit,
        })

    def _lookup_name(self, name: str) -> tuple[str, Any]:
        # Walk from innermost to outermost function/comprehension/lambda scope.
        # Per Python LEGB, enclosing ClassDef scopes are skipped for inner defs/methods.
        for i in range(len(self.scopes) - 1, 0, -1):
            frame = self.scopes[i]
            if frame.kind == "class" and i < len(self.scopes) - 1:
                continue
            if name in frame.broken_names:
                return "broken_already", None
            if name in frame.bindings:
                return "binding", frame.bindings[name]
            if name in frame.local_names:
                return "local", frame

        mod = self.scopes[0]
        if name in mod.broken_names:
            return "broken_already", None
        if name in self.file_info["functions"]:
            return "local_fn", self.file_info["functions"][name]
        if name in self.file_info["classes"]:
            return "local_cls", self.file_info["classes"][name]
        if name in mod.bindings:
            return "binding", mod.bindings[name]
        if name in mod.local_names:
            return "module_var", mod
        if name in BUILTINS_SET:
            return "builtin", None

        for i in range(len(self.scopes) - 1, -1, -1):
            frame = self.scopes[i]
            if frame.kind == "class" and i < len(self.scopes) - 1:
                continue
            if frame.has_star_import or frame.has_dynamic_ns:
                return "uncertain_star", None

        return "unbound", None

    def _lookup_var_type(self, name: str) -> tuple[str, ...] | str | None:
        for i in range(len(self.scopes) - 1, -1, -1):
            frame = self.scopes[i]
            if frame.kind == "class" and i < len(self.scopes) - 1:
                continue
            if name in frame.var_types:
                return frame.var_types[name]
            if name in frame.local_names and i > 0:
                # Shadowed without type info
                return None
        return None

    def _candidate_pool(self) -> list[str]:
        pool: set[str] = set()
        for i in range(len(self.scopes) - 1, -1, -1):
            frame = self.scopes[i]
            if frame.kind == "class" and i < len(self.scopes) - 1:
                continue
            pool.update(frame.local_names)
            pool.update(frame.bindings.keys())
        pool.update(self.file_info["functions"].keys())
        pool.update(self.file_info["classes"].keys())
        pool.update(self.file_info["constants"].keys())
        return sorted(n for n in pool if not n.startswith("__"))

    def _target_module_has_symbol(self, target_file: str, sym: str, *, is_relative: bool = False) -> tuple[bool, str]:
        """Return (is_valid_or_uncertain, reason)."""
        if sym in DUNDER_MODULE_ATTRS:
            return True, "dunder"
        target_info = self.all_files.get(target_file)
        if not target_info:
            return True, "missing_target_info"
        if target_info.get("parseError") is not None:
            return True, "target_parse_error"
        if not is_relative and target_info.get("module") in STDLIB_MODULES:
            return True, "shadows_stdlib"
        caps = target_info.get("capabilities") or {}
        if caps.get("hasGetattr") or caps.get("hasStarImport") or caps.get("hasDynamicExports"):
            return True, "target_dynamic"
        if sym in caps.get("allModuleNames", set()):
            return True, "defined"
        explicit = target_info.get("explicitExports")
        if explicit is not None and sym in explicit:
            return True, "explicit_export"
        if sym in target_info.get("classes", {}) or sym in target_info.get("functions", {}) or sym in target_info.get("constants", {}) or sym in target_info.get("bindings", {}):
            return True, "defined"
        target_mod = target_info.get("module", "")
        if target_info.get("path", "").endswith("/__init__.py") or target_info.get("path") == "__init__.py":
            pkg_key = "" if target_info.get("path") == "__init__.py" else target_mod
            if sym in self.pkg_meta["packageChildren"].get(pkg_key, set()):
                return True, "package_child"
        return False, "absent"

    def _available_exports_preview(self, target_file: str) -> list[str]:
        target_info = self.all_files.get(target_file)
        if not target_info:
            return []
        names = (
            list(target_info.get("classes", {}).keys())
            + list(target_info.get("functions", {}).keys())
            + list(target_info.get("constants", {}).keys())
        )
        return sorted(set(names))[:12]

    def _make_import_binding(self, stmt: ast.Import | ast.ImportFrom, alias: ast.alias) -> dict[str, Any]:
        if isinstance(stmt, ast.Import):
            local_name = alias.asname or alias.name.split(".")[0]
            top_imp = self._top_import_by_key.get((stmt.lineno, local_name))
            if top_imp:
                return top_imp
            status, target_file, resolved_mod = self.resolve_module_fn(alias.name, 0, self.rel, self.module_index)
            return {
                "id": f"imp:{self.rel}:{stmt.lineno}:{local_name}",
                "kind": "import",
                "module": alias.name,
                "resolvedModule": resolved_mod,
                "symbol": None,
                "localName": local_name,
                "line": stmt.lineno,
                "status": status,
                "targetFile": target_file,
            }
        base_mod = stmt.module or ""
        sym = alias.name
        local_name = alias.asname or sym
        top_imp = self._top_import_by_key.get((stmt.lineno, local_name))
        if top_imp:
            return top_imp
        combined = f"{base_mod}.{sym}" if base_mod and sym != "*" else (sym if sym != "*" else base_mod)
        status, target_file, resolved_mod = self.resolve_module_fn(combined, stmt.level, self.rel, self.module_index)
        is_submod = status == "resolved" and target_file is not None and (
            base_mod == "" or resolved_mod.endswith(f".{sym}") or resolved_mod == sym
        )
        if not is_submod:
            status, target_file, resolved_mod = self.resolve_module_fn(base_mod, stmt.level, self.rel, self.module_index)
        display_mod = ("." * stmt.level) + base_mod
        return {
            "id": f"imp:{self.rel}:{stmt.lineno}:{local_name}",
            "kind": "import_from",
            "module": display_mod or resolved_mod,
            "resolvedModule": resolved_mod,
            "symbol": None if is_submod else sym,
            "localName": local_name,
            "line": stmt.lineno,
            "status": status,
            "targetFile": target_file,
            "isStar": sym == "*",
        }

    def _is_known_package_dir(self, mod_name: str, level: int) -> tuple[bool, str]:
        if level > 0:
            pkg_parts = self.package_parts_fn(self.rel)
            up = level - 1
            if up > len(pkg_parts):
                return False, ("." * level) + (mod_name or "")
            base_parts = pkg_parts[: len(pkg_parts) - up] if up > 0 else list(pkg_parts)
            if mod_name:
                base_parts.extend(mod_name.split("."))
            candidate = ".".join(p for p in base_parts if p)
            return candidate in self.pkg_meta["packageDirs"] or candidate in self.module_index, candidate
        return mod_name in self.pkg_meta["packageDirs"] or mod_name in self.module_index, mod_name

    def _check_import_stmt(
        self,
        stmt: ast.Import | ast.ImportFrom,
        in_optional_import: bool,
        in_type_checking: bool,
    ) -> None:
        cur = self._cur()
        is_module_top = cur.kind == "module"

        if isinstance(stmt, ast.Import):
            for alias in stmt.names:
                local_name = alias.asname or alias.name.split(".")[0]
                rec = self._make_import_binding(stmt, alias)
                if not is_module_top:
                    cur.bindings[local_name] = rec
                    cur.local_names.add(local_name)

                if in_optional_import or in_type_checking or self.truncated:
                    continue

                top_pkg = alias.name.split(".")[0]
                if rec["status"] == "unresolved" and top_pkg in self.pkg_meta["topPackages"]:
                    is_pkg_dir, _ = self._is_known_package_dir(alias.name, 0)
                    if not is_pkg_dir:
                        col = (getattr(stmt, "col_offset", 0) or 0) + 1
                        top_imp = self._top_import_by_key.get((stmt.lineno, local_name))
                        origin_ovr = (
                            {
                                "type": "import",
                                "id": top_imp["id"],
                                "chipId": top_imp["id"],
                                "name": local_name,
                                "line": stmt.lineno,
                            }
                            if is_module_top and top_imp
                            else None
                        )
                        if self.emit_diagnostics and top_imp:
                            self.broken_import_ids.add(top_imp["id"])
                        if self.emit_diagnostics:
                            cur.broken_names.add(local_name)
                        self._add_diagnostic(
                            line=stmt.lineno,
                            column=col,
                            kind="missing_local_module",
                            symbol=alias.name,
                            expression=f"import {alias.name}",
                            target_module=alias.name,
                            confidence="confirmed",
                            cause=f"Local package module '{alias.name}' was not found in this workspace.",
                            beginner_cause=f"This file tries to load local module '{alias.name}', which does not exist in the project.",
                            evidence=f"Top-level package '{top_pkg}' exists in the workspace, but '{alias.name}' has no matching .py file or package.",
                            next_check=f"Check the module path '{alias.name}' or create the missing file inside '{top_pkg}/'.",
                            static_limit="Static workspace scan checks .py files in the scanned root without running sys.path hooks.",
                            origin_override=origin_ovr,
                        )
            return

        # ast.ImportFrom
        base_mod = stmt.module or ""
        col = (getattr(stmt, "col_offset", 0) or 0) + 1
        top_pkg = base_mod.split(".")[0] if base_mod else ""
        is_local_pkg_abs = stmt.level == 0 and bool(top_pkg) and top_pkg in self.pkg_meta["topPackages"]

        # Register bindings in non-module scopes first
        alias_recs: list[tuple[ast.alias, dict[str, Any]]] = []
        for alias in stmt.names:
            rec = self._make_import_binding(stmt, alias)
            local_name = alias.asname or alias.name
            alias_recs.append((alias, rec))
            if not is_module_top:
                if alias.name == "*":
                    cur.has_star_import = True
                else:
                    cur.bindings[local_name] = rec
                    cur.local_names.add(local_name)

        if in_optional_import or in_type_checking or self.truncated:
            return

        # Check relative or known-local-package module existence
        if stmt.level > 0 or is_local_pkg_abs:
            # Handle `from . import a, b` (base_mod == "") vs `from .missing import a`
            if stmt.level > 0 and not base_mod:
                pkg_parts = self.package_parts_fn(self.rel)
                up = stmt.level - 1
                if up > len(pkg_parts):
                    for alias, rec in alias_recs:
                        local_name = alias.asname or alias.name
                        if self.emit_diagnostics:
                            cur.broken_names.add(local_name)
                        top_imp = self._top_import_by_key.get((stmt.lineno, local_name))
                        if self.emit_diagnostics and top_imp:
                            self.broken_import_ids.add(top_imp["id"])
                    first_alias, _ = alias_recs[0]
                    first_local = first_alias.asname or first_alias.name
                    top_imp = self._top_import_by_key.get((stmt.lineno, first_local))
                    self._add_diagnostic(
                        line=stmt.lineno,
                        column=col,
                        kind="missing_local_module",
                        symbol=("." * stmt.level) + first_alias.name,
                        expression=_safe_unparse(stmt) or f"from {'.' * stmt.level} import {first_alias.name}",
                        confidence="confirmed",
                        cause="Relative import goes above the top-level workspace package.",
                        beginner_cause="This relative import steps outside the top folder of the project.",
                        evidence=f"'{self.rel}' only has {len(pkg_parts)} parent package level(s), but import uses {stmt.level} leading dot(s).",
                        next_check=f"Reduce leading dots in '{self.rel}' line {stmt.lineno} or move the file inside a package.",
                        static_limit="Static resolution treats the scanned workspace root as the package root.",
                        origin_override=(
                            {"type": "import", "id": top_imp["id"], "chipId": top_imp["id"], "name": first_local, "line": stmt.lineno}
                            if is_module_top and top_imp
                            else None
                        ),
                    )
                    return

                pkg_candidate = ".".join(pkg_parts[: len(pkg_parts) - up])
                for alias, rec in alias_recs:
                    sym = alias.name
                    local_name = alias.asname or sym
                    if sym == "*":
                        continue
                    sub_mod = f"{pkg_candidate}.{sym}" if pkg_candidate else sym
                    is_sub_dir = sub_mod in self.pkg_meta["packageDirs"] or sub_mod in self.module_index
                    if is_sub_dir:
                        continue
                    init_file = self.module_index.get(pkg_candidate) or (
                        self.module_index.get("__init__") if pkg_candidate == "" else None
                    )
                    top_imp = self._top_import_by_key.get((stmt.lineno, local_name))
                    origin_ovr = (
                        {"type": "import", "id": top_imp["id"], "chipId": top_imp["id"], "name": local_name, "line": stmt.lineno}
                        if is_module_top and top_imp
                        else None
                    )
                    if init_file:
                        ok, _ = self._target_module_has_symbol(init_file, sym, is_relative=True)
                        if ok:
                            continue
                        if self.emit_diagnostics and top_imp:
                            self.broken_import_ids.add(top_imp["id"])
                        if self.emit_diagnostics:
                            cur.broken_names.add(local_name)
                        avail = self._available_exports_preview(init_file)
                        close = difflib.get_close_matches(sym, avail, n=2, cutoff=0.6)
                        hint = f" Did you mean '{close[0]}'?" if close else ""
                        self._add_diagnostic(
                            line=stmt.lineno,
                            column=col,
                            kind="missing_local_symbol",
                            symbol=sym,
                            expression=_safe_unparse(stmt),
                            target_module=init_file,
                            confidence="confirmed",
                            cause=f"Symbol '{sym}' is not defined or exported in '{init_file}' and no submodule '{sub_mod}' exists.",
                            beginner_cause=f"This file asks for '{_humanize_name(sym)}' from '{init_file}', but it is not there.",
                            evidence=f"'{init_file}' has no matching definition, re-export, __getattr__, or child module '{sym}'.{hint}",
                            next_check=f"Check '{init_file}' exports.{hint}" if hint else f"Check '{init_file}' or create '{sym}.py' in that package.",
                            static_limit="Assumes target module does not populate exports dynamically outside AST.",
                            origin_override=origin_ovr,
                        )
                    else:
                        if self.emit_diagnostics and top_imp:
                            self.broken_import_ids.add(top_imp["id"])
                        if self.emit_diagnostics:
                            cur.broken_names.add(local_name)
                        self._add_diagnostic(
                            line=stmt.lineno,
                            column=col,
                            kind="missing_local_module",
                            symbol=f"{'.' * stmt.level}{sym}",
                            expression=_safe_unparse(stmt),
                            target_module=sub_mod,
                            confidence="confirmed",
                            cause=f"Relative module '{'.' * stmt.level}{sym}' was not found in the workspace.",
                            beginner_cause=f"This file tries to load '{sym}' from the current folder, but no matching file exists.",
                            evidence=f"Neither '{sub_mod}' nor a package __init__.py providing '{sym}' exists.",
                            next_check=f"Verify the spelling of '{sym}' or add '{sym}.py' in the package.",
                            static_limit="Static workspace scan checks .py files in the scanned root.",
                            origin_override=origin_ovr,
                        )
                return

            # `from .missing import ...` or `from known_pkg.missing import ...`
            mod_status, mod_target_file, mod_resolved = self.resolve_module_fn(base_mod, stmt.level, self.rel, self.module_index)
            is_dir_pkg, pkg_name = self._is_known_package_dir(base_mod, stmt.level)
            if mod_status != "resolved" and not is_dir_pkg:
                first_alias, _ = alias_recs[0]
                first_local = first_alias.asname or first_alias.name
                top_imp = self._top_import_by_key.get((stmt.lineno, first_local))
                for alias, _ in alias_recs:
                    ln = alias.asname or alias.name
                    if self.emit_diagnostics:
                        cur.broken_names.add(ln)
                    ti = self._top_import_by_key.get((stmt.lineno, ln))
                    if self.emit_diagnostics and ti:
                        self.broken_import_ids.add(ti["id"])
                display_mod = ("." * stmt.level) + base_mod
                self._add_diagnostic(
                    line=stmt.lineno,
                    column=col,
                    kind="missing_local_module",
                    symbol=display_mod,
                    expression=_safe_unparse(stmt),
                    target_module=pkg_name,
                    confidence="confirmed",
                    cause=f"Local module '{display_mod}' does not exist in this workspace.",
                    beginner_cause=f"This file tries to import from '{display_mod}', which could not be found in the project.",
                    evidence=f"Resolved module path '{pkg_name}' has no matching .py file or package directory.",
                    next_check=f"Check the import path '{display_mod}' in {self.rel} line {stmt.lineno}.",
                    static_limit="Static workspace scan checks .py files in the scanned root without running sys.path hooks.",
                    origin_override=(
                        {"type": "import", "id": top_imp["id"], "chipId": top_imp["id"], "name": first_local, "line": stmt.lineno}
                        if is_module_top and top_imp
                        else None
                    ),
                )
                return

        # Check `from resolved_local_module import missing_symbol`
        for alias, rec in alias_recs:
            sym = alias.name
            local_name = alias.asname or sym
            if sym == "*" or not rec.get("symbol"):
                continue
            if rec.get("status") != "resolved" or not rec.get("targetFile"):
                continue
            target_file = rec["targetFile"]
            ok, _ = self._target_module_has_symbol(target_file, sym, is_relative=stmt.level > 0)
            if ok:
                continue

            top_imp = self._top_import_by_key.get((stmt.lineno, local_name))
            if self.emit_diagnostics and top_imp:
                self.broken_import_ids.add(top_imp["id"])
            if self.emit_diagnostics:
                cur.broken_names.add(local_name)

            avail = self._available_exports_preview(target_file)
            close = difflib.get_close_matches(sym, avail, n=2, cutoff=0.6)
            hint = f" Did you mean '{close[0]}'?" if close else ""
            self._add_diagnostic(
                line=stmt.lineno,
                column=col,
                kind="missing_local_symbol",
                symbol=sym,
                expression=_safe_unparse(stmt),
                target_module=target_file,
                confidence="confirmed",
                cause=f"Imported symbol '{sym}' was not found in '{target_file}'.",
                beginner_cause=f"This file tries to import '{_humanize_name(sym)}' from '{target_file}', but '{target_file}' does not define or export it.",
                evidence=f"'{target_file}' parsed cleanly with no '{sym}' definition, re-export, __getattr__, or star import.{hint}",
                next_check=f"Check '{target_file}' for the exact symbol name.{hint}",
                static_limit="Assumes target module does not inject exports dynamically at runtime.",
                origin_override=(
                    {"type": "import", "id": top_imp["id"], "chipId": top_imp["id"], "name": local_name, "line": stmt.lineno}
                    if is_module_top and top_imp
                    else None
                ),
            )

    def _resolve_module_attr_chain(self, chain: list[str]) -> tuple[str | None, str | None, dict[str, Any] | None]:
        """
        If chain[0] resolves to a local module binding, return (target_file, attr_name, binding_rec).
        """
        root_name = chain[0]
        kind, payload = self._lookup_name(root_name)
        if kind != "binding" or not isinstance(payload, dict):
            return None, None, None
        b = payload
        if b.get("status") != "resolved" or not b.get("targetFile") or b.get("symbol"):
            return None, None, b

        target_file = b["targetFile"]
        attr_name = chain[1]
        mod_prefixes = self.file_info.get("modulePrefixes", {})
        for plen in range(len(chain) - 1, 0, -1):
            pfx = ".".join(chain[:plen])
            if pfx in mod_prefixes and plen < len(chain):
                target_file = mod_prefixes[pfx]
                attr_name = chain[plen]
                break
        return target_file, attr_name, b

    def _handle_call(self, node: ast.Call, in_try_name_attr: bool, in_type_checking: bool) -> None:
        if in_type_checking:
            return
        line = getattr(node, "lineno", 1)
        col = (getattr(node, "col_offset", 0) or 0) + 1
        cur = self._cur()
        scope_id = cur.scope_id
        func = node.func

        if isinstance(func, ast.Subscript):
            expr = _safe_unparse(func)
            self.dynamic_refs.append({
                "fromId": scope_id,
                "label": f"dynamic call: {expr}()",
                "line": line,
                "detail": f"Dynamic dispatch through subscript expression '{expr}' cannot be resolved statically.",
            })
            self._add_unknown_call(node, "dynamic", f"{expr}()", f"Dynamic dispatch through subscript '{expr}'.")
            return

        if isinstance(func, ast.Call):
            expr = _safe_unparse(func)
            self.dynamic_refs.append({
                "fromId": scope_id,
                "label": f"dynamic call: {expr}()",
                "line": line,
                "detail": "Calling the return value of another call cannot be resolved statically.",
            })
            self._add_unknown_call(node, "dynamic", f"{expr}()", "Calling the return value of another call cannot be resolved statically.")
            return

        chain = _get_attr_chain(func)
        if not chain:
            if isinstance(func, ast.Attribute):
                if (
                    isinstance(func.value, ast.Call)
                    and isinstance(func.value.func, ast.Name)
                    and func.value.func.id == "super"
                ):
                    return
                if (
                    isinstance(func.value, ast.Call)
                    and isinstance(func.value.func, ast.Name)
                ):
                    helper_name = func.value.func.id
                    hk, _ = self._lookup_name(helper_name)
                    b = self.fn_return_bindings.get(helper_name) if hk == "local_fn" else None
                    if isinstance(b, dict):
                        self._handled_attr_nodes.add(id(func))
                        attr_name = func.attr
                        chained_name = f"{b['localName']}.{attr_name}"
                        self._add_internal(
                            b["id"], scope_id, "call", f"calls {attr_name}()", b["status"], line,
                            f"Calls attribute '{attr_name}()' on module returned by {helper_name}()",
                        )
                        if b["status"] == "resolved" and b.get("targetFile"):
                            tf = b["targetFile"]
                            target_info = self.all_files.get(tf)
                            is_class = bool(target_info and attr_name in target_info["classes"])
                            self.cross_file_calls.append({
                                "targetFile": tf,
                                "symbol": attr_name,
                                "kind": "data" if is_class else "call",
                                "label": f"instantiates {attr_name}" if is_class else f"calls {attr_name}()",
                                "line": line,
                            })
                        elif b["status"] == "unresolved":
                            self._add_unknown_call(
                                node,
                                "unresolved",
                                chained_name,
                                f"Call '{helper_name}().{attr_name}()' targets unresolved or foreign module '{b['module']}'.",
                                binding_id=b["id"],
                            )
                        return
                if (
                    isinstance(func.value, (ast.Constant, ast.JoinedStr, ast.List, ast.Tuple, ast.Set, ast.Dict, ast.ListComp, ast.SetComp, ast.DictComp))
                    and func.attr in COMMON_BUILTIN_METHODS
                ):
                    return
                expr = _safe_unparse(func) or "call"
                if _is_foreign_loader_expr(func.value) or func.attr not in COMMON_BUILTIN_METHODS:
                    self._add_unknown_call(node, "unresolved", f"{expr}()", f"Call target '{expr}()' cannot be resolved statically.")
                return
            expr = _safe_unparse(func) or "call"
            self.dynamic_refs.append({
                "fromId": scope_id,
                "label": f"dynamic call: {expr}()",
                "line": line,
                "detail": f"Dynamic call '{expr}()' cannot be resolved statically.",
            })
            self._add_unknown_call(node, "dynamic", f"{expr}()", f"Dynamic call '{expr}()' cannot be resolved statically.")
            return

        root_name = chain[0]
        full_name = ".".join(chain)

        if len(chain) == 1 and root_name in DYNAMIC_CALL_NAMES:
            self.dynamic_refs.append({
                "fromId": scope_id,
                "label": f"dynamic: {root_name}()",
                "line": line,
                "detail": f"Dynamic runtime lookup/execution via '{root_name}()' cannot be statically traced.",
            })
            self._add_unknown_call(node, "dynamic", f"{root_name}()", f"Dynamic runtime dispatch via '{root_name}()'.")
            return

        if len(chain) >= 2 and (root_name, chain[1]) in DYNAMIC_MODULE_CALLS:
            self.dynamic_refs.append({
                "fromId": scope_id,
                "label": f"dynamic: {full_name}()",
                "line": line,
                "detail": f"Dynamic module loading via '{full_name}()' cannot be statically resolved.",
            })
            self._add_unknown_call(node, "dynamic", f"{full_name}()", f"Dynamic module loading via '{full_name}()'.")
            return

        if len(chain) == 1:
            res_kind, payload = self._lookup_name(root_name)
            if res_kind == "local_fn":
                fn_info = payload
                if fn_info["id"] != scope_id:
                    self._add_internal(
                        scope_id, fn_info["id"], "call", f"calls {root_name}()", "resolved", line,
                        f"Direct call to local function {root_name}()",
                    )
            elif res_kind == "local_cls":
                cls_info = payload
                if cls_info["id"] != scope_id:
                    self._add_internal(
                        scope_id, cls_info["id"], "call", f"instantiates {root_name}()", "resolved", line,
                        f"Instantiates local class {root_name}",
                    )
            elif res_kind == "binding":
                b = payload
                mod_consts = self.file_info.get("constants", {})
                shadowed_after = (
                    self.scopes[0].bindings.get(root_name) is b
                    and root_name in mod_consts
                    and mod_consts[root_name].get("line", 0) > b.get("line", 0)
                )
                if shadowed_after:
                    self._add_unknown_call(
                        node,
                        "dynamic",
                        f"{root_name}()",
                        f"Module variable '{root_name}' shadows an earlier import.",
                    )
                else:
                    if b["id"] not in self.broken_import_ids:
                        self._add_internal(
                            b["id"], scope_id, "call", f"uses {root_name}()", b["status"], line,
                            f"Calls imported symbol {root_name}() from {b['module']}",
                        )
                    if b["status"] == "resolved" and b.get("targetFile") and b["id"] not in self.broken_import_ids:
                        target_info = self.all_files.get(b["targetFile"])
                        sym_name = b["symbol"] or root_name
                        is_class = bool(target_info and sym_name in target_info["classes"])
                        self.cross_file_calls.append({
                            "targetFile": b["targetFile"],
                            "symbol": sym_name,
                            "kind": "data" if is_class else "call",
                            "label": f"instantiates {sym_name}" if is_class else f"calls {sym_name}()",
                            "line": line,
                        })
                    elif b["status"] == "unresolved":
                        self._add_unknown_call(
                            node,
                            "unresolved",
                            root_name,
                            f"Call to '{root_name}()' from unresolved or foreign module '{b['module']}'.",
                            binding_id=b["id"],
                        )
            elif res_kind in ("builtin", "broken_already"):
                pass
            elif res_kind == "local":
                self.dynamic_refs.append({
                    "fromId": scope_id,
                    "label": f"callback: {root_name}()",
                    "line": line,
                    "detail": f"'{root_name}' is a local variable or parameter; target callable is determined at runtime.",
                })
                self._add_unknown_call(
                    node,
                    "dynamic",
                    f"{root_name}()",
                    f"'{root_name}' is a local variable or parameter resolved at runtime.",
                )
            elif res_kind in ("module_var", "uncertain_star"):
                if res_kind == "uncertain_star":
                    self.unresolved_refs.append({
                        "fromId": scope_id,
                        "label": f"unresolved: {root_name}()",
                        "line": line,
                        "detail": f"'{root_name}' may come from wildcard import in scope.",
                    })
                    self._add_unknown_call(
                        node,
                        "unresolved",
                        f"{root_name}()",
                        f"'{root_name}()' may originate from a wildcard import and cannot be resolved statically.",
                    )
                else:
                    self._add_unknown_call(
                        node,
                        "dynamic",
                        f"{root_name}()",
                        f"Module variable '{root_name}' may hold a runtime-assigned callable.",
                    )
            elif res_kind == "unbound":
                if in_try_name_attr:
                    return
                self._add_unknown_call(
                    node,
                    "unresolved",
                    f"{root_name}()",
                    f"Call target '{root_name}()' was not resolved in static AST scopes.",
                )
                if not self.emit_diagnostics:
                    self.unresolved_refs.append({
                        "fromId": scope_id,
                        "label": f"unresolved: {root_name}()",
                        "line": line,
                        "detail": f"Call target '{root_name}()' was not resolved in static AST scopes.",
                    })
                    return
                candidates = self._candidate_pool()
                close = difflib.get_close_matches(root_name, candidates, n=2, cutoff=0.6)
                hint = f" Did you mean '{close[0]}'?" if close else ""
                self._add_diagnostic(
                    line=line,
                    column=col,
                    kind="unbound_call",
                    symbol=root_name,
                    expression=_safe_unparse(node) or f"{root_name}()",
                    confidence="probable",
                    cause=f"Direct call to '{root_name}()' is not defined or imported in scope.",
                    beginner_cause=f"This code tries to run '{_humanize_name(root_name)}', which is not defined or imported in this file.",
                    evidence=f"'{root_name}' was not found in local, enclosing, module, or builtin scopes (and no wildcard import is present).{hint}",
                    next_check=(
                        f"Check the spelling of '{root_name}()'.{hint}"
                        if hint
                        else f"Check the spelling of '{root_name}()' or add the missing import or definition."
                    ),
                    static_limit="Static AST only: cannot detect names injected dynamically into globals or builtins at runtime.",
                )
            return

        # Attribute call: a.b()
        if isinstance(func, ast.Attribute):
            self._handled_attr_nodes.add(id(func))

        if root_name in ("self", "cls"):
            if root_name == "self" and len(chain) >= 3:
                attr_b = self._lookup_self_binding(chain[1])
                if isinstance(attr_b, dict):
                    attr_name = chain[2]
                    target_key = f"{attr_b['localName']}.{attr_name}"
                    self._add_internal(
                        attr_b["id"], scope_id, "call", f"calls {attr_name}()", attr_b["status"], line,
                        f"Calls attribute '{attr_name}()' on self.{chain[1]} bound via {attr_b['module']}",
                    )
                    if attr_b["status"] == "resolved" and attr_b.get("targetFile"):
                        tf = attr_b["targetFile"]
                        target_info = self.all_files.get(tf)
                        is_class = bool(target_info and attr_name in target_info["classes"])
                        self.cross_file_calls.append({
                            "targetFile": tf,
                            "symbol": attr_name,
                            "kind": "data" if is_class else "call",
                            "label": f"instantiates {attr_name}" if is_class else f"calls {attr_name}()",
                            "line": line,
                        })
                    elif attr_b["status"] == "unresolved":
                        self._add_unknown_call(
                            node,
                            "unresolved",
                            target_key,
                            f"Call 'self.{chain[1]}.{attr_name}()' targets unresolved or foreign module '{attr_b['module']}'.",
                            binding_id=attr_b["id"],
                        )
                    return

            owner_cls = self._find_enclosing_class_name()
            if len(chain) == 2:
                if owner_cls:
                    cinfo = self._get_class_field_info(self.rel, owner_cls)
                    if chain[1] in cinfo["propertyNames"]:
                        self._add_unknown_call(
                            node,
                            "unresolved",
                            f"{full_name}()",
                            f"'{chain[1]}' on '{owner_cls}' is a @property, not a callable method.",
                        )
                        return
                    if not self._class_has_method(owner_cls, chain[1]):
                        self._add_unknown_call(
                            node,
                            "unresolved",
                            f"{full_name}()",
                            f"Method '{chain[1]}()' on '{owner_cls}' was not found in static class definitions.",
                        )
                return

            # len(chain) >= 3: self.field.method() / self.a.b.method()
            if owner_cls:
                walked = self._walk_receiver_fields(
                    ("workspace_cls", self.rel, owner_cls),
                    chain[1:-1],
                )
                self._emit_resolved_receiver_method_call(node, walked, chain, scope_id, line)
                return
            return

        # Foreign handle (e.g. ctypes.CDLL / cffi.FFI().dlopen): calls on it are unresolved foreign calls
        if self._is_foreign_handle(root_name):
            self.unresolved_refs.append({
                "fromId": scope_id,
                "label": f"unresolved: {full_name}()",
                "line": line,
                "detail": f"Call '{full_name}()' targets a dynamically loaded native/foreign library handle.",
            })
            self._add_unknown_call(
                node,
                "unresolved",
                full_name,
                f"Call '{full_name}()' invokes an external/foreign library handle without static source binding.",
            )
            return

        # Check if chain[0] is shadowed locally (not a binding in active scope)
        lookup_kind, lookup_val = self._lookup_name(root_name)
        if lookup_kind == "binding" and isinstance(lookup_val, dict):
            b = lookup_val
            if b["module"] == "importlib" and chain[1] == "import_module":
                self.dynamic_refs.append({
                    "fromId": scope_id,
                    "label": f"dynamic: {full_name}()",
                    "line": line,
                    "detail": "Dynamic import via importlib.import_module().",
                })
                self._add_unknown_call(node, "dynamic", f"{full_name}()", "Dynamic import via importlib.import_module().")
                return

            mod_consts = self.file_info.get("constants", {})
            shadowed_after = (
                self.scopes[0].bindings.get(root_name) is b
                and root_name in mod_consts
                and mod_consts[root_name].get("line", 0) > b.get("line", 0)
            )
            if shadowed_after:
                self._add_unknown_call(
                    node,
                    "unresolved",
                    f"{full_name}()",
                    f"Receiver '{root_name}' was reassigned after import; target of '.{chain[1]}()' is unresolved.",
                )
                return

            # If `from mod import ClassName` and `len(chain) >= 3`, walk class fields (ClassName.field.method())
            if b.get("symbol") and b.get("status") == "resolved" and b.get("targetFile") and len(chain) >= 3:
                cls_t = self._resolve_type_chain_target(self.rel, (root_name,), allow_local_lookup=True)
                if cls_t and cls_t[0] == "workspace_cls":
                    walked = self._walk_receiver_fields(cls_t, chain[1:-1])
                    self._emit_resolved_receiver_method_call(node, walked, chain, scope_id, line)
                    return

            target_file, attr_name, _ = self._resolve_module_attr_chain(chain)
            if (
                target_file
                and attr_name
                and not in_try_name_attr
                and not self.truncated
            ):
                ok, _ = self._target_module_has_symbol(target_file, attr_name)
                if not ok:
                    self._add_unknown_call(
                        node,
                        "unresolved",
                        full_name,
                        f"Symbol '{attr_name}' was not found in '{target_file}'.",
                    )
                    avail = self._available_exports_preview(target_file)
                    close = difflib.get_close_matches(attr_name, avail, n=2, cutoff=0.6)
                    hint = f" Did you mean '{close[0]}'?" if close else ""
                    self._add_diagnostic(
                        line=line,
                        column=col,
                        kind="missing_local_symbol",
                        symbol=full_name,
                        expression=_safe_unparse(node) or f"{full_name}()",
                        target_module=target_file,
                        confidence="confirmed",
                        cause=f"Module '{target_file}' has no symbol named '{attr_name}'.",
                        beginner_cause=f"This code calls '{_humanize_name(attr_name)}' on '{target_file}', but that module does not define it.",
                        evidence=f"'{target_file}' parsed cleanly with no '{attr_name}' definition, re-export, __getattr__, or star import.{hint}",
                        next_check=f"Check '{target_file}' for '{attr_name}'.{hint}",
                        static_limit="Assumes target module does not attach attributes dynamically at runtime.",
                    )
                    return

            # Some synthetic bindings carry an identity without a resolution.
            # Preserve uncertainty instead of treating them as resolved imports.
            status = b.get("status", "unresolved")
            self._add_internal(
                b["id"], scope_id, "call", f"calls {full_name}()", status, line,
                f"Calls attribute '{full_name}()' on imported '{root_name}'",
            )
            if status == "resolved" and b.get("targetFile"):
                tf = target_file or b["targetFile"]
                sym_name = attr_name or chain[1]
                target_info = self.all_files.get(tf)
                is_class = bool(target_info and sym_name in target_info["classes"])
                self.cross_file_calls.append({
                    "targetFile": tf,
                    "symbol": sym_name,
                    "kind": "data" if is_class else "call",
                    "label": f"instantiates {sym_name}" if is_class else f"calls {sym_name}()",
                    "line": line,
                })
            elif status == "unresolved":
                self._add_unknown_call(
                    node,
                    "unresolved",
                    full_name,
                    f"Call '{full_name}()' targets unresolved or foreign module '{b.get('module', root_name)}'.",
                    binding_id=b["id"],
                )
        elif lookup_kind == "local_cls":
            cls_info = lookup_val
            if len(chain) >= 3:
                walked = self._walk_receiver_fields(
                    ("workspace_cls", self.rel, cls_info["name"]),
                    chain[1:-1],
                )
                self._emit_resolved_receiver_method_call(node, walked, chain, scope_id, line)
                return
            if cls_info["id"] != scope_id:
                self._add_internal(
                    scope_id, cls_info["id"], "call", f"calls {full_name}()", "resolved", line,
                    f"Calls class method/attribute {full_name}()",
                )
        else:
            inferred_type = self._lookup_var_type(root_name)
            if inferred_type and inferred_type != AMBIGUOUS_TYPE:
                start_tgt = self._resolve_type_token(inferred_type)
                if start_tgt:
                    walked = self._walk_receiver_fields(start_tgt, chain[1:-1])
                    self._emit_resolved_receiver_method_call(node, walked, chain, scope_id, line)
                    return

            # Ordinary untyped receiver call (e.g. adapter.transform()): keep as ordinary unresolved, NOT red diagnostic
            if chain[-1] not in COMMON_BUILTIN_METHODS and lookup_kind in ("local", "module_var", "unbound", "uncertain_star"):
                detail = (
                    f"Receiver '{root_name}' has no statically resolved class type; target of '.{chain[1]}()' is unresolved."
                    if lookup_kind == "local" and len(chain) == 2
                    else f"Receiver '{'.'.join(chain[:-1])}' has no statically resolved class type; target of '.{chain[-1]}()' is unresolved."
                    if lookup_kind == "local"
                    else f"Receiver '{'.'.join(chain[:-1])}' could not be resolved statically for call '.{chain[-1]}()'."
                )
                self.unresolved_refs.append({
                    "fromId": scope_id,
                    "label": f"unresolved: {full_name}()",
                    "line": line,
                    "detail": detail,
                })
                self._add_unknown_call(node, "unresolved", f"{full_name}()", detail)

    def _handle_expr(self, expr: ast.AST | None, in_try_name_attr: bool, in_type_checking: bool) -> None:
        if expr is None:
            return
        if isinstance(expr, ast.Call):
            self._handle_call(expr, in_try_name_attr, in_type_checking)
            for arg in expr.args:
                self._handle_expr(arg, in_try_name_attr, in_type_checking)
            for kw in expr.keywords:
                self._handle_expr(kw.value, in_try_name_attr, in_type_checking)
            if isinstance(expr.func, (ast.Subscript, ast.Call)):
                self._handle_expr(expr.func, in_try_name_attr, in_type_checking)
            elif isinstance(expr.func, ast.Attribute) and not _get_attr_chain(expr.func):
                self._handle_expr(expr.func.value, in_try_name_attr, in_type_checking)
            return

        if isinstance(expr, ast.Lambda):
            params: set[str] = set()
            for a in expr.args.posonlyargs + expr.args.args + expr.args.kwonlyargs:
                params.add(a.arg)
            if expr.args.vararg:
                params.add(expr.args.vararg.arg)
            if expr.args.kwarg:
                params.add(expr.args.kwarg.arg)
            for d in expr.args.defaults:
                self._handle_expr(d, in_try_name_attr, in_type_checking)
            for d in expr.args.kw_defaults:
                self._handle_expr(d, in_try_name_attr, in_type_checking)
            cur = self._cur()
            lam_scope = _ScopeFrame(
                kind="lambda",
                scope_id=cur.scope_id,
                chip_id=cur.chip_id,
                origin_type=cur.origin_type,
                origin_id=cur.origin_id,
                origin_name=cur.origin_name,
                origin_line=cur.origin_line,
                local_names=params,
            )
            self.scopes.append(lam_scope)
            try:
                self._handle_expr(expr.body, in_try_name_attr, in_type_checking)
            finally:
                self.scopes.pop()
            return

        if isinstance(expr, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            comp_locals: set[str] = set()
            comp_var_types: dict[str, Any] = {}
            walrus_names = {
                sub.target.id for sub in ast.walk(expr)
                if isinstance(sub, ast.NamedExpr) and isinstance(sub.target, ast.Name)
            }
            for idx, gen in enumerate(expr.generators):
                if idx == 0:
                    self._handle_expr(gen.iter, in_try_name_attr, in_type_checking)
                gen_names: set[str] = set()
                _collect_target_names(gen.target, gen_names)
                comp_locals.update(gen_names)
                if isinstance(gen.target, ast.Name) and gen.target.id not in walrus_names and isinstance(gen.iter, ast.Name):
                    raw_vt = comp_var_types.get(gen.iter.id) if idx > 0 and gen.iter.id in comp_locals else self._lookup_var_type(gen.iter.id)
                    if isinstance(raw_vt, tuple) and len(raw_vt) == 2 and raw_vt[0] == "elem":
                        comp_var_types[gen.target.id] = raw_vt[1]
                    else:
                        comp_var_types.pop(gen.target.id, None)
                else:
                    for nm in gen_names:
                        comp_var_types.pop(nm, None)
            for nm in walrus_names:
                comp_var_types.pop(nm, None)
            cur = self._cur()
            comp_scope = _ScopeFrame(
                kind="comprehension",
                scope_id=cur.scope_id,
                chip_id=cur.chip_id,
                origin_type=cur.origin_type,
                origin_id=cur.origin_id,
                origin_name=cur.origin_name,
                origin_line=cur.origin_line,
                local_names=comp_locals,
                var_types=comp_var_types,
            )
            self.scopes.append(comp_scope)
            try:
                for idx, gen in enumerate(expr.generators):
                    if idx > 0:
                        self._handle_expr(gen.iter, in_try_name_attr, in_type_checking)
                    for cond in gen.ifs:
                        self._handle_expr(cond, in_try_name_attr, in_type_checking)
                if isinstance(expr, ast.DictComp):
                    self._handle_expr(expr.key, in_try_name_attr, in_type_checking)
                    self._handle_expr(expr.value, in_try_name_attr, in_type_checking)
                else:
                    self._handle_expr(expr.elt, in_try_name_attr, in_type_checking)
            finally:
                self.scopes.pop()
            return

        if isinstance(expr, ast.Name) and isinstance(expr.ctx, ast.Load):
            line = getattr(expr, "lineno", 1)
            name = expr.id
            cur = self._cur()
            constants = self.file_info.get("constants", {})
            if name in constants and constants[name]["id"] != cur.scope_id:
                self._add_internal(
                    constants[name]["id"], cur.scope_id, "data", f"reads {name}", "resolved", line,
                    f"References module-level data/constant '{name}'",
                )
            else:
                rk, rv = self._lookup_name(name)
                if rk == "binding" and isinstance(rv, dict):
                    b = rv
                    if b.get("symbol") and b.get("status") == "resolved" and b.get("targetFile") and b["id"] not in self.broken_import_ids:
                        target_info = self.all_files.get(b["targetFile"])
                        sym_name = b["symbol"]
                        if target_info and (sym_name in target_info["constants"] or sym_name in target_info["classes"]):
                            self._add_internal(
                                b["id"], cur.scope_id, "data", f"data {sym_name}", "resolved", line,
                                f"Uses imported type/data '{sym_name}' from {b['targetFile']}",
                            )
                            self.cross_file_data.append({
                                "targetFile": b["targetFile"],
                                "symbol": sym_name,
                                "kind": "data",
                                "label": f"uses {sym_name}",
                                "line": line,
                            })
            return

        if isinstance(expr, ast.Attribute) and isinstance(expr.ctx, ast.Load):
            line = getattr(expr, "lineno", 1)
            col = (getattr(expr, "col_offset", 0) or 0) + 1
            chain = _get_attr_chain(expr)
            if chain and len(chain) >= 2:
                target_file, attr_name, b = self._resolve_module_attr_chain(chain)
                if target_file and attr_name and b is not None:
                    if (
                        id(expr) not in self._handled_attr_nodes
                        and not in_try_name_attr
                        and not in_type_checking
                        and not self.truncated
                    ):
                        ok, _ = self._target_module_has_symbol(target_file, attr_name)
                        if not ok:
                            avail = self._available_exports_preview(target_file)
                            close = difflib.get_close_matches(attr_name, avail, n=2, cutoff=0.6)
                            hint = f" Did you mean '{close[0]}'?" if close else ""
                            self._add_diagnostic(
                                line=line,
                                column=col,
                                kind="missing_local_symbol",
                                symbol=".".join(chain),
                                expression=".".join(chain),
                                target_module=target_file,
                                confidence="confirmed",
                                cause=f"Module '{target_file}' has no attribute '{attr_name}'.",
                                beginner_cause=f"This code reads '{_humanize_name(attr_name)}' from '{target_file}', which does not define it.",
                                evidence=f"'{target_file}' parsed cleanly with no '{attr_name}' definition, re-export, __getattr__, or star import.{hint}",
                                next_check=f"Check '{target_file}' for '{attr_name}'.{hint}",
                                static_limit="Assumes target module does not attach attributes dynamically at runtime.",
                            )
                            return

                    target_info = self.all_files.get(target_file)
                    if target_info and (attr_name in target_info["constants"] or attr_name in target_info["classes"]):
                        cur = self._cur()
                        self._add_internal(
                            b["id"], cur.scope_id, "data", f"data {chain[0]}.{attr_name}", "resolved", line,
                            f"References '{attr_name}' from {target_file}",
                        )
                        self.cross_file_data.append({
                            "targetFile": target_file,
                            "symbol": attr_name,
                            "kind": "data",
                            "label": f"uses {attr_name}",
                            "line": line,
                        })
                    return

        for child in ast.iter_child_nodes(expr):
            self._handle_expr(child, in_try_name_attr, in_type_checking)

    @staticmethod
    def _merge_branch_bindings(
        base_bindings: dict[str, dict[str, Any]],
        branch_bindings: list[dict[str, dict[str, Any]]],
    ) -> dict[str, dict[str, Any]]:
        if not branch_bindings:
            return base_bindings
        merged: dict[str, dict[str, Any]] = {}
        common_keys = set(branch_bindings[0].keys())
        for bm in branch_bindings[1:]:
            common_keys &= bm.keys()
        for k in common_keys:
            first = branch_bindings[0][k]
            if all(bm[k].get("id") == first.get("id") for bm in branch_bindings[1:]):
                merged[k] = first
        return merged

    def _visit_stmts(
        self,
        stmts: list[ast.AST],
        *,
        in_optional_import: bool = False,
        in_type_checking: bool = False,
        in_try_name_attr: bool = False,
        optional_fallback_names: set[str] | None = None,
    ) -> None:
        cur = self._cur()
        for stmt in stmts:
            if isinstance(stmt, (ast.Import, ast.ImportFrom)):
                self._check_import_stmt(stmt, in_optional_import, in_type_checking)
                continue

            if isinstance(stmt, ast.ClassDef):
                # Decorators, bases, keywords evaluated in enclosing scope
                for dec in stmt.decorator_list:
                    self._handle_expr(dec, in_try_name_attr, in_type_checking)
                for base in stmt.bases:
                    self._handle_expr(base, in_try_name_attr, in_type_checking)
                for kw in stmt.keywords:
                    self._handle_expr(kw.value, in_try_name_attr, in_type_checking)

                is_top_class = cur.kind == "module" and stmt.name in self.file_info["classes"]
                cls_id = self.file_info["classes"][stmt.name]["id"] if is_top_class else cur.scope_id
                chip_id = cls_id if is_top_class else cur.chip_id

                # Record inheritance edges for top-level classes
                if is_top_class:
                    classes = self.file_info["classes"]
                    for base in stmt.bases:
                        chain = _get_attr_chain(base)
                        if not chain:
                            continue
                        root_name = chain[0]
                        if root_name in classes and classes[root_name]["id"] != cls_id:
                            self._add_internal(
                                cls_id, classes[root_name]["id"], "inherits", f"inherits {root_name}", "resolved",
                                stmt.lineno, f"Class {stmt.name} inherits from local class {root_name}",
                            )
                        else:
                            rk, rv = self._lookup_name(root_name)
                            if rk == "binding" and isinstance(rv, dict):
                                b = rv
                                if b["id"] not in self.broken_import_ids:
                                    self._add_internal(
                                        b["id"], cls_id, "inherits", f"base {'.'.join(chain)}", b["status"],
                                        stmt.lineno, f"Inherits from imported symbol {'.'.join(chain)}",
                                    )
                                if b["status"] == "resolved" and b.get("targetFile") and b["id"] not in self.broken_import_ids:
                                    self.cross_file_data.append({
                                        "targetFile": b["targetFile"],
                                        "symbol": ".".join(chain),
                                        "kind": "data",
                                        "label": f"inherits {'.'.join(chain)}",
                                        "line": stmt.lineno,
                                    })

                cls_locals: set[str] = set()
                _collect_names_in_stmts(stmt.body, cls_locals)
                cls_frame = _ScopeFrame(
                    kind="class",
                    scope_id=cls_id,
                    chip_id=chip_id,
                    origin_type="class" if is_top_class else cur.origin_type,
                    origin_id=cls_id,
                    origin_name=stmt.name if is_top_class else f"{cur.origin_name}.{stmt.name}",
                    origin_line=stmt.lineno,
                    local_names=cls_locals,
                )
                cls_frame.self_bindings = self._compute_class_self_bindings(stmt)
                self.scopes.append(cls_frame)
                try:
                    self._visit_stmts(
                        stmt.body,
                        in_optional_import=in_optional_import,
                        in_type_checking=in_type_checking,
                        in_try_name_attr=in_try_name_attr,
                    )
                finally:
                    self.scopes.pop()
                continue

            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                # Decorators and default values evaluated in enclosing scope
                for dec in stmt.decorator_list:
                    self._handle_expr(dec, in_try_name_attr, in_type_checking)
                for d in stmt.args.defaults:
                    self._handle_expr(d, in_try_name_attr, in_type_checking)
                for d in stmt.args.kw_defaults:
                    self._handle_expr(d, in_try_name_attr, in_type_checking)

                is_top_fn = cur.kind == "module" and stmt.name in self.file_info["functions"]
                is_method = cur.kind == "class" and cur.origin_type == "class"
                if is_top_fn:
                    fn_id = self.file_info["functions"][stmt.name]["id"]
                    chip_id = fn_id
                    origin_type = "function"
                    origin_name = stmt.name
                    origin_id = fn_id
                elif is_method:
                    fn_id = cur.scope_id  # method edges anchor on parent class component
                    chip_id = cur.chip_id
                    origin_type = "method"
                    origin_name = f"{cur.origin_name}.{stmt.name}"
                    origin_id = f"method:{self.rel}:{origin_name}"
                else:
                    fn_id = cur.scope_id
                    chip_id = cur.chip_id
                    origin_type = "nested_function"
                    origin_name = f"{cur.origin_name}.{stmt.name}"
                    origin_id = f"nested:{self.rel}:{origin_name}@{stmt.lineno}"

                fn_locals = _collect_function_locals(stmt)
                var_types: dict[str, Any] = {}
                for arg in stmt.args.posonlyargs + stmt.args.args + stmt.args.kwonlyargs:
                    if arg.arg in ("self", "cls"):
                        continue
                    tc = extract_type_chain(arg.annotation)
                    if tc:
                        tok = self._canonical_type_token(
                            self._resolve_type_chain_target(self.rel, tc, allow_local_lookup=False)
                        )
                        if tok:
                            var_types[arg.arg] = tok
                    else:
                        ec = extract_container_elem_chain(arg.annotation)
                        if ec:
                            etok = self._canonical_type_token(
                                self._resolve_type_chain_target(self.rel, ec, allow_local_lookup=False)
                            )
                            if etok:
                                var_types[arg.arg] = ("elem", etok)

                fn_frame = _ScopeFrame(
                    kind="function",
                    scope_id=fn_id,
                    chip_id=chip_id,
                    origin_type=origin_type,
                    origin_id=origin_id,
                    origin_name=origin_name,
                    origin_line=stmt.lineno,
                    local_names=fn_locals,
                    var_types=var_types,
                )
                self.scopes.append(fn_frame)
                try:
                    self._visit_stmts(
                        stmt.body,
                        in_optional_import=in_optional_import,
                        in_type_checking=in_type_checking,
                        in_try_name_attr=in_try_name_attr,
                    )
                finally:
                    self.scopes.pop()
                continue

            if isinstance(stmt, ast.If):
                self._handle_expr(stmt.test, in_try_name_attr, in_type_checking)
                tc = in_type_checking or _is_type_checking_guard(stmt.test)
                base_vt = dict(cur.var_types)
                base_b = dict(cur.bindings)
                branch_vts: list[dict[str, tuple[str, ...] | str]] = []
                branch_bs: list[dict[str, dict[str, Any]]] = []
                cur.var_types = dict(base_vt)
                cur.bindings = dict(base_b)
                self._visit_stmts(stmt.body, in_optional_import=in_optional_import, in_type_checking=tc, in_try_name_attr=in_try_name_attr)
                branch_vts.append(dict(cur.var_types))
                branch_bs.append(dict(cur.bindings))
                if stmt.orelse:
                    cur.var_types = dict(base_vt)
                    cur.bindings = dict(base_b)
                    self._visit_stmts(stmt.orelse, in_optional_import=in_optional_import, in_type_checking=in_type_checking, in_try_name_attr=in_try_name_attr)
                    branch_vts.append(dict(cur.var_types))
                    branch_bs.append(dict(cur.bindings))
                else:
                    branch_bs.append(dict(base_b))
                cur.var_types = merge_var_type_maps(base_vt, branch_vts)
                cur.bindings = self._merge_branch_bindings(base_b, branch_bs)
                continue

            if isinstance(stmt, (ast.Try, getattr(ast, "TryStar", ast.Try))):
                catches_imp = any(_handler_catches(h, {"ImportError", "ModuleNotFoundError"}) for h in stmt.handlers)
                catches_name = any(_handler_catches(h, {"NameError", "AttributeError"}) for h in stmt.handlers)
                _, opt_fallbacks = extract_optional_import_try(stmt)
                base_vt = dict(cur.var_types)
                base_b = dict(cur.bindings)
                branch_vts = []
                branch_bs = []
                cur.var_types = dict(base_vt)
                cur.bindings = dict(base_b)
                self._visit_stmts(
                    stmt.body,
                    in_optional_import=in_optional_import or catches_imp,
                    in_type_checking=in_type_checking,
                    in_try_name_attr=in_try_name_attr or catches_name,
                )
                branch_vts.append(dict(cur.var_types))
                post_try_b = dict(cur.bindings)
                branch_bs.append(post_try_b)
                for h in stmt.handlers:
                    self._handle_expr(h.type, in_try_name_attr, in_type_checking)
                    cur.var_types = dict(base_vt)
                    cur.bindings = dict(base_b)
                    self._visit_stmts(
                        h.body,
                        in_optional_import=in_optional_import,
                        in_type_checking=in_type_checking,
                        in_try_name_attr=in_try_name_attr,
                        optional_fallback_names=opt_fallbacks or None,
                    )
                    branch_vts.append(dict(cur.var_types))
                    if not (opt_fallbacks and _handler_catches(h, {"ImportError", "ModuleNotFoundError"})):
                        branch_bs.append(dict(cur.bindings))
                if stmt.orelse:
                    cur.var_types = dict(base_vt)
                    cur.bindings = dict(post_try_b)
                    self._visit_stmts(stmt.orelse, in_optional_import=in_optional_import, in_type_checking=in_type_checking, in_try_name_attr=in_try_name_attr)
                    branch_vts.append(dict(cur.var_types))
                    branch_bs.append(dict(cur.bindings))
                cur.var_types = merge_var_type_maps(base_vt, branch_vts)
                cur.bindings = post_try_b if opt_fallbacks else self._merge_branch_bindings(base_b, branch_bs)
                if stmt.finalbody:
                    self._visit_stmts(stmt.finalbody, in_optional_import=in_optional_import, in_type_checking=in_type_checking, in_try_name_attr=in_try_name_attr)
                continue

            if isinstance(stmt, (ast.For, ast.AsyncFor)):
                self._handle_expr(stmt.iter, in_try_name_attr, in_type_checking)
                base_vt = dict(cur.var_types)
                branch_vts = []
                cur.var_types = dict(base_vt)
                if isinstance(stmt.target, ast.Name):
                    raw_vt = self._lookup_var_type(stmt.iter.id) if isinstance(stmt.iter, ast.Name) else None
                    cur.var_types[stmt.target.id] = (
                        raw_vt[1]
                        if isinstance(raw_vt, tuple) and len(raw_vt) == 2 and raw_vt[0] == "elem"
                        and not has_store_target(stmt.body, stmt.target.id)
                        else AMBIGUOUS_TYPE
                    )
                self._visit_stmts(stmt.body, in_optional_import=in_optional_import, in_type_checking=in_type_checking, in_try_name_attr=in_try_name_attr)
                branch_vts.append(dict(cur.var_types))
                if stmt.orelse:
                    cur.var_types = dict(base_vt)
                    self._visit_stmts(stmt.orelse, in_optional_import=in_optional_import, in_type_checking=in_type_checking, in_try_name_attr=in_try_name_attr)
                    branch_vts.append(dict(cur.var_types))
                cur.var_types = merge_var_type_maps(base_vt, branch_vts)
                if isinstance(stmt.target, ast.Name):
                    cur.var_types[stmt.target.id] = AMBIGUOUS_TYPE
                continue

            if isinstance(stmt, ast.While):
                self._handle_expr(stmt.test, in_try_name_attr, in_type_checking)
                base_vt = dict(cur.var_types)
                branch_vts = []
                cur.var_types = dict(base_vt)
                self._visit_stmts(stmt.body, in_optional_import=in_optional_import, in_type_checking=in_type_checking, in_try_name_attr=in_try_name_attr)
                branch_vts.append(dict(cur.var_types))
                if stmt.orelse:
                    cur.var_types = dict(base_vt)
                    self._visit_stmts(stmt.orelse, in_optional_import=in_optional_import, in_type_checking=in_type_checking, in_try_name_attr=in_try_name_attr)
                    branch_vts.append(dict(cur.var_types))
                cur.var_types = merge_var_type_maps(base_vt, branch_vts)
                continue

            if isinstance(stmt, (ast.With, ast.AsyncWith)):
                for item in stmt.items:
                    self._handle_expr(item.context_expr, in_try_name_attr, in_type_checking)
                self._visit_stmts(stmt.body, in_optional_import=in_optional_import, in_type_checking=in_type_checking, in_try_name_attr=in_try_name_attr)
                continue

            if hasattr(ast, "Match") and isinstance(stmt, ast.Match):
                self._handle_expr(stmt.subject, in_try_name_attr, in_type_checking)
                base_vt = dict(cur.var_types)
                branch_vts = []
                for case in stmt.cases:
                    self._handle_expr(case.guard, in_try_name_attr, in_type_checking)
                    cur.var_types = dict(base_vt)
                    self._visit_stmts(case.body, in_optional_import=in_optional_import, in_type_checking=in_type_checking, in_try_name_attr=in_try_name_attr)
                    branch_vts.append(dict(cur.var_types))
                cur.var_types = merge_var_type_maps(base_vt, branch_vts)
                continue

            if isinstance(stmt, ast.Assign):
                self._handle_expr(stmt.value, in_try_name_attr, in_type_checking)
                inferred_tok = self._infer_expr_type_token(stmt.value) if len(stmt.targets) == 1 else None
                bound_mod = self._resolve_rhs_module_binding(stmt.value) if len(stmt.targets) == 1 else None
                for t in stmt.targets:
                    if isinstance(t, ast.Name):
                        if (
                            optional_fallback_names
                            and t.id in optional_fallback_names
                            and isinstance(stmt.value, ast.Constant)
                            and stmt.value.value is None
                        ):
                            continue
                        if _is_foreign_loader_expr(stmt.value):
                            cur.foreign_handles.add(t.id)
                            cur.var_types[t.id] = AMBIGUOUS_TYPE
                            cur.bindings.pop(t.id, None)
                        elif bound_mod is not None:
                            cur.bindings[t.id] = bound_mod
                            cur.local_names.add(t.id)
                            cur.var_types[t.id] = AMBIGUOUS_TYPE
                        else:
                            cur.bindings.pop(t.id, None)
                            prev = cur.var_types.get(t.id)
                            if inferred_tok and (prev is None or prev == inferred_tok):
                                cur.var_types[t.id] = inferred_tok
                            else:
                                cur.var_types[t.id] = AMBIGUOUS_TYPE
                    else:
                        self._handle_expr(t, in_try_name_attr, in_type_checking)
                continue

            if isinstance(stmt, ast.AnnAssign):
                if stmt.value is not None:
                    self._handle_expr(stmt.value, in_try_name_attr, in_type_checking)
                if isinstance(stmt.target, ast.Name):
                    if (
                        optional_fallback_names
                        and stmt.target.id in optional_fallback_names
                        and isinstance(stmt.value, ast.Constant)
                        and stmt.value.value is None
                    ):
                        continue
                    bound_mod = self._resolve_rhs_module_binding(stmt.value)
                    if bound_mod is not None and not _is_foreign_loader_expr(stmt.value):
                        cur.bindings[stmt.target.id] = bound_mod
                        cur.local_names.add(stmt.target.id)
                        cur.var_types[stmt.target.id] = AMBIGUOUS_TYPE
                        continue
                    cur.bindings.pop(stmt.target.id, None)
                    if _is_foreign_loader_expr(stmt.value):
                        cur.foreign_handles.add(stmt.target.id)
                        cur.var_types[stmt.target.id] = AMBIGUOUS_TYPE
                    else:
                        tc = extract_type_chain(stmt.annotation)
                        ann_tok = (
                            self._canonical_type_token(
                                self._resolve_type_chain_target(self.rel, tc, allow_local_lookup=True)
                            )
                            if tc
                            else None
                        )
                        ec = extract_container_elem_chain(stmt.annotation)
                        etok = (
                            self._canonical_type_token(
                                self._resolve_type_chain_target(self.rel, ec, allow_local_lookup=True)
                            )
                            if ec
                            else None
                        )
                        cand_tok = ann_tok or (("elem", etok) if etok else None)
                        prev = cur.var_types.get(stmt.target.id)
                        if cand_tok and (prev is None or prev == cand_tok):
                            cur.var_types[stmt.target.id] = cand_tok
                        else:
                            cur.var_types[stmt.target.id] = AMBIGUOUS_TYPE
                continue

            if isinstance(stmt, ast.AugAssign):
                self._handle_expr(stmt.value, in_try_name_attr, in_type_checking)
                if isinstance(stmt.target, ast.Name):
                    cur.var_types[stmt.target.id] = AMBIGUOUS_TYPE
                else:
                    self._handle_expr(stmt.target, in_try_name_attr, in_type_checking)
                continue

            for child in ast.iter_child_nodes(stmt):
                self._handle_expr(child, in_try_name_attr, in_type_checking)

    def analyze(self) -> dict[str, Any]:
        tree = self.file_info.get("tree")
        if tree is not None:
            self._visit_stmts(tree.body)

        if not self.has_module_entry and tree is not None:
            for stmt in tree.body:
                if not isinstance(stmt, (ast.Import, ast.ImportFrom, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                    if self.internal_edges or self.cross_file_calls or self.dynamic_refs or self.unresolved_refs:
                        # Check if any came from module scope
                        mod_id = f"entry:{self.rel}:__module__"
                        if (
                            any(e["source"] == mod_id or e["target"] == mod_id for e in self.internal_edges)
                            or any(d["fromId"] == mod_id for d in self.dynamic_refs)
                            or any(u["fromId"] == mod_id for u in self.unresolved_refs)
                        ):
                            self.has_module_entry = True
                        break

        top_stmts = [
            s for s in (tree.body if tree is not None else [])
            if not isinstance(s, (ast.Import, ast.ImportFrom, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
        ]
        return {
            "internalEdges": self.internal_edges,
            "crossFileCalls": self.cross_file_calls,
            "crossFileData": self.cross_file_data,
            "dynamicRefs": self.dynamic_refs,
            "unresolvedRefs": self.unresolved_refs,
            "unknownCalls": self.unknown_calls,
            "diagnostics": self.diagnostics,
            "brokenImportIds": self.broken_import_ids,
            "hasModuleEntry": self.has_module_entry,
            "moduleEntryLine": top_stmts[0].lineno if top_stmts else 1,
        }


def analyze_file_diagnostics_and_refs(
    file_info: dict[str, Any],
    all_files: dict[str, dict[str, Any]],
    module_index: dict[str, str],
    pkg_meta: dict[str, Any],
    resolve_module_fn: Any,
    package_parts_fn: Any,
    truncated: bool = False,
    emit_diagnostics: bool = False,
) -> dict[str, Any]:
    return _FileReferenceAnalyzer(
        file_info=file_info,
        all_files=all_files,
        module_index=module_index,
        pkg_meta=pkg_meta,
        resolve_module_fn=resolve_module_fn,
        package_parts_fn=package_parts_fn,
        truncated=truncated,
        emit_diagnostics=emit_diagnostics,
    ).analyze()
