"""
Evidence-only static extractor for Python pathlib resource references rooted at __file__.
Supports:
- Path(__file__).resolve().parent / "literal" and .parents[integer] / "literal"
- Single-return pure local helpers (e.g. def _web_dir(): return Path(__file__).resolve().parents[1] / "web")
- Constructor self.<attr> attributes (including optional argument fallbacks labeled as isDefault=True)
- Methods reading self.<attr> or params when called with literal/static paths, plus safe local variables
- Safe constant lists/tuples and `for` / 1-generator list-comprehension iterations (<= 32 elements)
Refuses cwd guesses, bare basename matches, workspace-escaping paths, shadowing, and branch ambiguities.
"""

from __future__ import annotations

import ast
import re
from typing import Any

WEB_RESOURCE_EXTS = (".htm", ".html", ".css")
PATH_USAGE_METHODS = frozenset({
    "read_text",
    "read_bytes",
    "open",
    "write_text",
    "write_bytes",
    "exists",
    "is_file",
})
_AMBIGUOUS = object()
_MAX_SEQ_LEN = 32
_MAX_HELPER_DEPTH = 4
_MAX_METHOD_CALL_DEPTH = 3
_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_TEMPLATE_MARKER_RE = re.compile(r"\{\{|\{%|\$\{")


class PathRef:
    __slots__ = ("segments", "is_file_anchor")

    def __init__(self, segments: tuple[str, ...], is_file_anchor: bool = False) -> None:
        self.segments = segments
        self.is_file_anchor = is_file_anchor

    def rel_posix(self) -> str:
        return "/".join(self.segments)

    def ancestor(self, steps: int = 1) -> PathRef | None:
        if steps <= 0 or steps > len(self.segments):
            return None
        return PathRef(self.segments[:-steps], is_file_anchor=False)

    def parent(self) -> PathRef | None:
        return self.ancestor(1)

    def join_literal(self, raw_lit: str) -> PathRef | None:
        if self.is_file_anchor:
            return None
        if not isinstance(raw_lit, str) or not raw_lit or "\x00" in raw_lit:
            return None
        if raw_lit.startswith("/") or raw_lit.startswith("\\") or _DRIVE_RE.match(raw_lit):
            return None
        if _TEMPLATE_MARKER_RE.search(raw_lit):
            return None
        segs = list(self.segments)
        for part in raw_lit.replace("\\", "/").split("/"):
            if not part or part == ".":
                continue
            if part == "..":
                if not segs:
                    return None
                segs.pop()
            else:
                segs.append(part)
        return PathRef(tuple(segs), is_file_anchor=False)


class _ConstSeq:
    __slots__ = ("items",)

    def __init__(self, items: list[tuple[PathRef | str, bool]]) -> None:
        self.items = items


class _ClassInstance:
    __slots__ = ("class_name", "self_attrs")

    def __init__(self, class_name: str, self_attrs: dict[str, tuple[PathRef | str, bool] | object]) -> None:
        self.class_name = class_name
        self.self_attrs = self_attrs


def _collect_assigned_names(nodes: list[ast.stmt]) -> set[str]:
    assigned: set[str] = set()

    def add_target(t: ast.AST | None) -> None:
        if t is None:
            return
        if isinstance(t, ast.Name):
            assigned.add(t.id)
        elif isinstance(t, (ast.Tuple, ast.List)):
            for elt in t.elts:
                add_target(elt)

    def visit_block(stmts: list[ast.stmt]) -> None:
        for st in stmts:
            if isinstance(st, ast.Assign):
                for t in st.targets:
                    add_target(t)
            elif isinstance(st, ast.AnnAssign):
                add_target(st.target)
            elif isinstance(st, ast.AugAssign):
                add_target(st.target)
            elif isinstance(st, (ast.For, ast.AsyncFor)):
                add_target(st.target)
                visit_block(st.body)
                visit_block(st.orelse)
            elif isinstance(st, (ast.With, ast.AsyncWith)):
                for item in st.items:
                    add_target(item.optional_vars)
                visit_block(st.body)
            elif isinstance(st, ast.If):
                visit_block(st.body)
                visit_block(st.orelse)
            elif isinstance(st, ast.While):
                visit_block(st.body)
                visit_block(st.orelse)
            elif isinstance(st, ast.Try):
                visit_block(st.body)
                for h in st.handlers:
                    if h.name:
                        assigned.add(h.name)
                    visit_block(h.body)
                visit_block(st.orelse)
                visit_block(st.finalbody)
            elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                assigned.add(st.name)
            for sub in ast.walk(st):
                if isinstance(sub, ast.NamedExpr):
                    assigned.add(sub.target.id)

    visit_block(nodes)
    return assigned


def _collect_control_flow_assigned(stmts: list[ast.stmt]) -> set[str]:
    names: set[str] = set()
    for st in stmts:
        if isinstance(st, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try)):
            names.update(_collect_assigned_names([st]))
        elif isinstance(st, ast.Assign):
            for sub in ast.walk(st.value):
                if isinstance(sub, ast.NamedExpr):
                    names.add(sub.target.id)
    return names


def _collect_mutated_list_names(nodes: list[ast.AST]) -> set[str]:
    mutated: set[str] = set()
    for root_st in nodes:
        for sub in ast.walk(root_st):
            if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute) and isinstance(sub.func.value, ast.Name):
                if sub.func.attr in ("append", "extend", "insert", "pop", "remove", "clear", "sort", "reverse"):
                    mutated.add(sub.func.value.id)
            elif isinstance(sub, (ast.Assign, ast.AugAssign)) and isinstance(getattr(sub, "target", None) or (sub.targets[0] if hasattr(sub, "targets") and sub.targets else None), ast.Subscript):
                tgt = sub.targets[0] if hasattr(sub, "targets") else sub.target
                if isinstance(tgt.value, ast.Name):
                    mutated.add(tgt.value.id)
    return mutated


def _resolve_pathlib_bindings(tree: ast.Module) -> tuple[set[str], set[str]]:
    path_names: set[str] = set()
    pathlib_names: set[str] = set()
    for stmt in tree.body:
        if isinstance(stmt, ast.Import):
            for alias in stmt.names:
                if alias.name == "pathlib":
                    pathlib_names.add(alias.asname or "pathlib")
        elif isinstance(stmt, ast.ImportFrom) and stmt.level == 0 and stmt.module == "pathlib":
            for alias in stmt.names:
                if alias.name == "Path":
                    path_names.add(alias.asname or "Path")
    return path_names, pathlib_names


def _is_path_constructor(func: ast.AST, path_names: set[str], pathlib_names: set[str], shadowed: set[str]) -> bool:
    if isinstance(func, ast.Name):
        return func.id in path_names and func.id not in shadowed
    if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
        return func.attr == "Path" and func.value.id in pathlib_names and func.value.id not in shadowed
    return False


def _is_web_target(ref: PathRef | Any) -> bool:
    if not isinstance(ref, PathRef) or ref.is_file_anchor:
        return False
    return ref.rel_posix().lower().endswith(WEB_RESOURCE_EXTS)


def _index_single_return_helpers(
    tree: ast.Module,
    mod_shadowed: set[str],
    path_names: set[str],
    pathlib_names: set[str],
) -> dict[str, ast.FunctionDef | ast.AsyncFunctionDef]:
    """Index top-level pure straight-line single-return helpers safely."""
    helpers: dict[str, ast.FunctionDef | ast.AsyncFunctionDef] = {}
    for st in tree.body:
        if not isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if st.name in mod_shadowed:
            continue
        # Only simple straight-line bodies ending cleanly in Return (no loops/branches/nested defs)
        if any(
            isinstance(bst, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
            for bst in st.body
        ):
            continue
        rets = [bst for bst in st.body if isinstance(bst, ast.Return) and bst.value is not None]
        if len(rets) != 1 or st.body[-1] is not rets[0]:
            continue
        # Refuse if __file__ or Path/pathlib is shadowed inside helper params/locals
        fn_assigned = _collect_assigned_names(st.body)
        fn_params = {a.arg for a in list(st.args.posonlyargs) + list(st.args.args) + list(st.args.kwonlyargs)}
        if st.args.vararg:
            fn_params.add(st.args.vararg.arg)
        if st.args.kwarg:
            fn_params.add(st.args.kwarg.arg)
        if "__file__" in fn_assigned or "__file__" in fn_params:
            continue
        if any(p in path_names or p in pathlib_names for p in fn_assigned | fn_params):
            continue
        helpers[st.name] = st
    return helpers


def _is_none_const(node: ast.AST | None) -> bool:
    return isinstance(node, ast.Constant) and node.value is None


def _matches_none_guard(test: ast.AST, target_param: str) -> tuple[bool, bool]:
    """
    Returns (is_valid_none_check, param_is_none_when_true).
    Handles `p is None`, `p is not None`, `p == None`, `p != None`, or bare `p` / `not p`.
    """
    if isinstance(test, ast.Name) and test.id == target_param:
        return True, False
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not) and isinstance(test.operand, ast.Name) and test.operand.id == target_param:
        return True, True
    if isinstance(test, ast.Compare) and len(test.ops) == 1 and len(test.comparators) == 1:
        left, op, right = test.left, test.ops[0], test.comparators[0]
        is_param_left = isinstance(left, ast.Name) and left.id == target_param and _is_none_const(right)
        is_param_right = isinstance(right, ast.Name) and right.id == target_param and _is_none_const(left)
        if is_param_left or is_param_right:
            if isinstance(op, (ast.Is, ast.Eq)):
                return True, True
            if isinstance(op, (ast.IsNot, ast.NotEq)):
                return True, False
    return False, False


def _references_only_param_passthrough(expr: ast.AST, param: str, path_names: set[str], pathlib_names: set[str], shadowed: set[str]) -> bool:
    if isinstance(expr, ast.Name):
        return expr.id == param
    if isinstance(expr, ast.Call) and not expr.keywords and len(expr.args) == 1:
        if _is_path_constructor(expr.func, path_names, pathlib_names, shadowed) or (isinstance(expr.func, ast.Name) and expr.func.id == "str"):
            return _references_only_param_passthrough(expr.args[0], param, path_names, pathlib_names, shadowed)
    return False


class _Extractor:
    def __init__(self, rel_path: str, tree: ast.Module, imported_consts: dict[str, PathRef] | None = None) -> None:
        self.rel_path = rel_path
        self.tree = tree
        self.file_parts = tuple(p for p in rel_path.replace("\\", "/").split("/") if p)
        self.path_names, self.pathlib_names = _resolve_pathlib_bindings(tree)
        self.imported_consts: dict[str, PathRef] = {
            k: v for k, v in (imported_consts or {}).items() if isinstance(v, PathRef)
        }
        self.mod_shadowed: set[str] = set()
        self.helpers: dict[str, ast.FunctionDef | ast.AsyncFunctionDef] = {}
        self.classes: dict[str, ast.ClassDef] = {}
        self.module_env: dict[str, Any] = {}
        self.refs: list[dict[str, Any]] = []
        self.served_mounts: list[dict[str, Any]] = []
        self._mounted_static_call_ids: set[int] = set()
        self._assign_lhs_by_call_id: dict[int, str] = {}
        for _n in ast.walk(tree):
            if isinstance(_n, ast.Assign) and len(_n.targets) == 1 and isinstance(_n.targets[0], ast.Name) and isinstance(_n.value, ast.Call):
                self._assign_lhs_by_call_id[id(_n.value)] = _n.targets[0].id

    def add_ref(
        self,
        target_ref: PathRef,
        node: ast.AST,
        usage_kind: str,
        is_default: bool,
        owner_id: str,
        owner_name: str,
        expr_text: str,
    ) -> None:
        self.refs.append({
            "targetPath": target_ref.rel_posix(),
            "line": getattr(node, "lineno", 1) or 1,
            "column": (getattr(node, "col_offset", 0) or 0) + 1,
            "usageKind": usage_kind,
            "isDefault": bool(is_default),
            "ownerId": owner_id,
            "ownerName": owner_name,
            "expr": expr_text[:120],
        })

    def eval_value(
        self,
        node: ast.AST | None,
        env: dict[str, Any],
        shadowed: set[str],
        *,
        self_attrs: dict[str, Any] | None = None,
        optional_unset_params: set[str] | None = None,
        depth: int = 0,
        helper_depth: int = 0,
    ) -> tuple[Any, bool]:
        """
        Evaluate an AST expression into `(PathRef | str | _ConstSeq | None, is_default)`.
        Never turns standalone relative strings into PathRef (cwd guesses strictly rejected).
        """
        if node is None or depth > 16:
            return None, False

        if isinstance(node, ast.Constant):
            if isinstance(node.value, str) and node.value:
                return node.value, False
            return None, False

        if isinstance(node, ast.Name):
            if node.id in shadowed:
                return None, False
            val = env.get(node.id)
            if isinstance(val, tuple) and len(val) == 2 and (isinstance(val[0], (PathRef, str, _ConstSeq))):
                return val[0], bool(val[1])
            if isinstance(val, (PathRef, str, _ConstSeq)):
                return val, False
            return None, False

        if isinstance(node, (ast.List, ast.Tuple)):
            if len(node.elts) == 0 or len(node.elts) > _MAX_SEQ_LEN:
                return None, False
            items: list[tuple[PathRef | str, bool]] = []
            seq_def = False
            for elt in node.elts:
                if isinstance(elt, ast.Starred):
                    return None, False
                v, d = self.eval_value(elt, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                if not isinstance(v, (PathRef, str)):
                    return None, False
                items.append((v, d))
                seq_def = seq_def or d
            return _ConstSeq(items), seq_def

        if isinstance(node, ast.Attribute):
            if isinstance(node.value, ast.Name) and node.value.id == "self" and self_attrs is not None:
                entry = self_attrs.get(node.attr)
                if entry is _AMBIGUOUS:
                    return None, False
                if isinstance(entry, tuple) and len(entry) == 2 and isinstance(entry[0], (PathRef, str, _ConstSeq)):
                    return entry[0], bool(entry[1])
                return None, False
            base_val, is_def = self.eval_value(node.value, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
            if isinstance(base_val, PathRef) and node.attr == "parent":
                return base_val.parent(), is_def
            return None, False

        if isinstance(node, ast.Subscript):
            # Support base.parents[int_const]
            if isinstance(node.value, ast.Attribute) and node.value.attr == "parents":
                idx_node = node.slice
                if isinstance(idx_node, ast.Constant) and type(idx_node.value) is int and idx_node.value >= 0:
                    base_val, is_def = self.eval_value(node.value.value, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                    if isinstance(base_val, PathRef):
                        return base_val.ancestor(idx_node.value + 1), is_def
            return None, False

        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            left_val, left_def = self.eval_value(node.left, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
            right_val, right_def = self.eval_value(node.right, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
            if isinstance(left_val, PathRef) and isinstance(right_val, str):
                return left_val.join_literal(right_val), (left_def or right_def)
            return None, False

        # Safe optional fallback pattern: `arg or <fallback>`
        if isinstance(node, ast.BoolOp) and isinstance(node.op, ast.Or) and len(node.values) == 2:
            first, second = node.values
            if isinstance(first, ast.Name):
                if optional_unset_params and first.id in optional_unset_params and first.id not in env:
                    val, _ = self.eval_value(second, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                    if val is not None:
                        return val, True
                elif first.id in env and first.id not in shadowed:
                    val, is_def = self.eval_value(first, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                    if val is not None:
                        return val, is_def

        # Safe optional conditional fallback: `Path(arg) if arg is not None else <fallback>`
        if isinstance(node, ast.IfExp) and (optional_unset_params or env):
            cand_params = set(optional_unset_params or ()) | set(env.keys())
            for pname in cand_params:
                ok, true_when_none = _matches_none_guard(node.test, pname)
                if not ok:
                    continue
                non_none_branch = node.orelse if true_when_none else node.body
                none_branch = node.body if true_when_none else node.orelse
                if not _references_only_param_passthrough(non_none_branch, pname, self.path_names, self.pathlib_names, shadowed):
                    continue
                if pname in env and pname not in shadowed:
                    return self.eval_value(non_none_branch, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                if optional_unset_params and pname in optional_unset_params:
                    val, _ = self.eval_value(none_branch, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                    if val is not None:
                        return val, True

        if isinstance(node, ast.Call):
            # 1. Path(__file__) or Path(base_ref, "sub", ...)
            if not node.keywords and _is_path_constructor(node.func, self.path_names, self.pathlib_names, shadowed):
                if len(node.args) == 1 and isinstance(node.args[0], ast.Name) and node.args[0].id == "__file__":
                    if "__file__" in shadowed:
                        return None, False
                    return PathRef(self.file_parts, is_file_anchor=True), False
                if len(node.args) >= 2:
                    base_val, is_def = self.eval_value(node.args[0], env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                    if not isinstance(base_val, PathRef):
                        return None, False
                    cur = base_val
                    any_def = is_def
                    for arg in node.args[1:]:
                        seg_val, seg_def = self.eval_value(arg, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                        if not isinstance(seg_val, str):
                            return None, False
                        any_def = any_def or seg_def
                        cur = cur.join_literal(seg_val)
                        if cur is None:
                            return None, False
                    return cur, any_def
                # Single non-__file__ Path(path_ref) passthrough ONLY if inner already evaluated to PathRef
                if len(node.args) == 1:
                    inner_val, inner_def = self.eval_value(node.args[0], env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                    if isinstance(inner_val, PathRef):
                        return inner_val, inner_def
                return None, False

            # 2. str(path_ref)
            if not node.keywords and isinstance(node.func, ast.Name) and node.func.id == "str" and "str" not in shadowed and len(node.args) == 1:
                inner_val, inner_def = self.eval_value(node.args[0], env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                if isinstance(inner_val, PathRef):
                    return inner_val, inner_def
                return None, False

            # 3. .resolve() / .absolute() / .joinpath(...)
            if not node.keywords and isinstance(node.func, ast.Attribute):
                if node.func.attr in ("resolve", "absolute") and len(node.args) == 0:
                    return self.eval_value(node.func.value, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                if node.func.attr == "joinpath" and len(node.args) >= 1:
                    base_val, is_def = self.eval_value(node.func.value, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                    if not isinstance(base_val, PathRef):
                        return None, False
                    cur = base_val
                    any_def = is_def
                    for arg in node.args:
                        seg_val, seg_def = self.eval_value(arg, env, shadowed, self_attrs=self_attrs, optional_unset_params=optional_unset_params, depth=depth + 1, helper_depth=helper_depth)
                        if not isinstance(seg_val, str):
                            return None, False
                        any_def = any_def or seg_def
                        cur = cur.join_literal(seg_val)
                        if cur is None:
                            return None, False
                    return cur, any_def

            # 4. Single-return local helper function invocation
            if isinstance(node.func, ast.Name) and node.func.id in self.helpers and node.func.id not in shadowed and helper_depth < _MAX_HELPER_DEPTH:
                return self._eval_helper_call(self.helpers[node.func.id], node, env, shadowed, self_attrs, optional_unset_params, helper_depth + 1)

        return None, False

    def eval_path(
        self,
        node: ast.AST | None,
        env: dict[str, Any],
        shadowed: set[str],
        *,
        self_attrs: dict[str, Any] | None = None,
        optional_unset_params: set[str] | None = None,
        helper_depth: int = 0,
    ) -> tuple[PathRef | None, bool]:
        val, is_def = self.eval_value(
            node, env, shadowed,
            self_attrs=self_attrs,
            optional_unset_params=optional_unset_params,
            helper_depth=helper_depth,
        )
        if isinstance(val, PathRef):
            return val, is_def
        return None, False

    def _bind_call_args(
        self,
        fn: ast.FunctionDef | ast.AsyncFunctionDef,
        call_node: ast.Call | None,
        caller_env: dict[str, Any],
        caller_shadowed: set[str],
        *,
        skip_self: bool = False,
        self_attrs: dict[str, Any] | None = None,
        caller_unset_params: set[str] | None = None,
        helper_depth: int = 0,
    ) -> tuple[dict[str, tuple[Any, bool]], set[str]]:
        """
        Bind concrete call arguments (or default parameter values when call_node is None).
        Returns (bound_env, optional_unset_params).
        """
        params = list(fn.args.posonlyargs) + list(fn.args.args)
        if skip_self and params and params[0].arg == "self":
            params = params[1:]
        defaults = list(fn.args.defaults or [])
        def_offset = len(params) - len(defaults)
        if skip_self and len(defaults) > len(params):
            def_offset = len(params) - len(defaults)

        bound: dict[str, tuple[Any, bool]] = {}
        unset_params: set[str] = set()

        def apply_default(arg_node: ast.arg, def_expr: ast.expr | None) -> None:
            if def_expr is None:
                return
            if _is_none_const(def_expr):
                unset_params.add(arg_node.arg)
                return
            v, _ = self.eval_value(def_expr, self.module_env, self.mod_shadowed, helper_depth=helper_depth)
            if isinstance(v, (PathRef, str, _ConstSeq)):
                bound[arg_node.arg] = (v, True)

        if call_node is None:
            for idx, def_expr in enumerate(defaults):
                arg_idx = def_offset + idx
                if 0 <= arg_idx < len(params):
                    apply_default(params[arg_idx], def_expr)
            for kw_arg, kw_def in zip(fn.args.kwonlyargs, fn.args.kw_defaults):
                apply_default(kw_arg, kw_def)
            return bound, unset_params

        if any(isinstance(a, ast.Starred) for a in call_node.args) or any(kw.arg is None for kw in call_node.keywords):
            return {}, set()

        provided: set[str] = set()
        for idx, arg_expr in enumerate(call_node.args):
            if idx >= len(params):
                break
            pname = params[idx].arg
            provided.add(pname)
            if _is_none_const(arg_expr):
                unset_params.add(pname)
            else:
                v, d = self.eval_value(
                    arg_expr, caller_env, caller_shadowed,
                    self_attrs=self_attrs, optional_unset_params=caller_unset_params, helper_depth=helper_depth,
                )
                if isinstance(v, (PathRef, str, _ConstSeq)):
                    bound[pname] = (v, d)
        valid_kw = {p.arg for p in params} | {p.arg for p in fn.args.kwonlyargs}
        for kw in call_node.keywords:
            if kw.arg and kw.arg in valid_kw:
                provided.add(kw.arg)
                if _is_none_const(kw.value):
                    unset_params.add(kw.arg)
                else:
                    v, d = self.eval_value(
                        kw.value, caller_env, caller_shadowed,
                        self_attrs=self_attrs, optional_unset_params=caller_unset_params, helper_depth=helper_depth,
                    )
                    if isinstance(v, (PathRef, str, _ConstSeq)):
                        bound[kw.arg] = (v, d)

        for idx, def_expr in enumerate(defaults):
            arg_idx = def_offset + idx
            if 0 <= arg_idx < len(params) and params[arg_idx].arg not in provided:
                apply_default(params[arg_idx], def_expr)
        for kw_arg, kw_def in zip(fn.args.kwonlyargs, fn.args.kw_defaults):
            if kw_arg.arg not in provided:
                apply_default(kw_arg, kw_def)

        return bound, unset_params

    def _eval_helper_call(
        self,
        helper_fn: ast.FunctionDef | ast.AsyncFunctionDef,
        call_node: ast.Call,
        caller_env: dict[str, Any],
        caller_shadowed: set[str],
        caller_self_attrs: dict[str, Any] | None,
        caller_unset_params: set[str] | None,
        helper_depth: int,
    ) -> tuple[Any, bool]:
        bound, unset_params = self._bind_call_args(
            helper_fn, call_node, caller_env, caller_shadowed,
            skip_self=False, self_attrs=caller_self_attrs,
            caller_unset_params=caller_unset_params, helper_depth=helper_depth,
        )
        fn_assigned = _collect_assigned_names(helper_fn.body)
        fn_assign_counts: dict[str, int] = {}
        for st in helper_fn.body:
            if isinstance(st, ast.Assign):
                for t in st.targets:
                    if isinstance(t, ast.Name):
                        fn_assign_counts[t.id] = fn_assign_counts.get(t.id, 0) + 1
            elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
                fn_assign_counts[st.target.id] = fn_assign_counts.get(st.target.id, 0) + 1

        mutated = _collect_mutated_list_names(helper_fn.body)
        param_names = {p.arg for p in list(helper_fn.args.posonlyargs) + list(helper_fn.args.args) + list(helper_fn.args.kwonlyargs)}
        ambig = {k for k, c in fn_assign_counts.items() if c > 1} | mutated
        h_shadowed = set(self.mod_shadowed) | param_names | fn_assigned
        h_env: dict[str, Any] = {k: v for k, v in self.module_env.items() if k not in h_shadowed}
        for pname, pval in bound.items():
            if pname not in ambig and pname not in fn_assigned:
                h_shadowed.discard(pname)
                h_env[pname] = pval

        for st in helper_fn.body:
            if isinstance(st, ast.Return):
                return self.eval_value(st.value, h_env, h_shadowed, optional_unset_params=unset_params, helper_depth=helper_depth)
            if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
                tname = st.targets[0].id
                if tname not in ambig and tname not in param_names:
                    v, d = self.eval_value(st.value, h_env, h_shadowed, optional_unset_params=unset_params, helper_depth=helper_depth)
                    if v is not None:
                        h_shadowed.discard(tname)
                        h_env[tname] = (v, d)
            elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
                tname = st.target.id
                if tname not in ambig and tname not in param_names:
                    v, d = self.eval_value(st.value, h_env, h_shadowed, optional_unset_params=unset_params, helper_depth=helper_depth)
                    if v is not None:
                        h_shadowed.discard(tname)
                        h_env[tname] = (v, d)
        return None, False

    def _eval_init_self_attrs(
        self,
        cls_def: ast.ClassDef,
        call_node: ast.Call | None = None,
        caller_env: dict[str, Any] | None = None,
        caller_shadowed: set[str] | None = None,
        caller_unset_params: set[str] | None = None,
    ) -> dict[str, Any]:
        """Evaluate `__init__` self.<attr> assignments for default construction or a specific call site."""
        init_fn: ast.FunctionDef | ast.AsyncFunctionDef | None = None
        for item in cls_def.body:
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == "__init__":
                init_fn = item
                break
        if init_fn is None:
            return {}

        # Track any self.<attr> mutated conditionally inside __init__ or mutated in non-init methods -> ambiguous
        self_attr_cf: set[str] = set()
        self_attr_counts: dict[str, int] = {}

        def _scan_self_targets(stmts_list: list[ast.stmt], in_cf: bool) -> None:
            for st in stmts_list:
                if isinstance(st, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                    tgts = st.targets if isinstance(st, ast.Assign) else [st.target]
                    for tgt in tgts:
                        if isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name) and tgt.value.id == "self":
                            self_attr_counts[tgt.attr] = self_attr_counts.get(tgt.attr, 0) + 1
                            if in_cf or isinstance(st, ast.AugAssign):
                                self_attr_cf.add(tgt.attr)
                elif isinstance(st, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try)):
                    for sub in ast.iter_child_nodes(st):
                        if isinstance(sub, list):
                            pass
                    if isinstance(st, ast.If):
                        _scan_self_targets(st.body, True)
                        _scan_self_targets(st.orelse, True)
                    elif isinstance(st, ast.Try):
                        _scan_self_targets(st.body, True)
                        for h in st.handlers:
                            _scan_self_targets(h.body, True)
                        _scan_self_targets(st.orelse, True)
                        _scan_self_targets(st.finalbody, True)
                    else:
                        _scan_self_targets(getattr(st, "body", []), True)
                        _scan_self_targets(getattr(st, "orelse", []), True)

        _scan_self_targets(init_fn.body, False)
        for item in cls_def.body:
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name != "__init__":
                for sub in ast.walk(item):
                    if isinstance(sub, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                        tgts = sub.targets if isinstance(sub, ast.Assign) else [sub.target]
                        for tgt in tgts:
                            if isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name) and tgt.value.id == "self":
                                self_attr_cf.add(tgt.attr)

        bound, unset_params = self._bind_call_args(
            init_fn,
            call_node,
            caller_env if caller_env is not None else self.module_env,
            caller_shadowed if caller_shadowed is not None else self.mod_shadowed,
            skip_self=True,
            caller_unset_params=caller_unset_params,
        )
        fn_assigned = _collect_assigned_names(init_fn.body)
        fn_cf = _collect_control_flow_assigned(init_fn.body)
        param_names = {a.arg for a in list(init_fn.args.posonlyargs) + list(init_fn.args.args) + list(init_fn.args.kwonlyargs)}
        ambig_locals = fn_cf | _collect_mutated_list_names(init_fn.body)
        fn_shadowed = set(self.mod_shadowed) | param_names | fn_assigned
        local_env: dict[str, Any] = {k: v for k, v in self.module_env.items() if k not in fn_shadowed}
        for pname, pval in bound.items():
            if pname not in fn_assigned:
                fn_shadowed.discard(pname)
                local_env[pname] = pval

        self_attrs: dict[str, Any] = {}
        for attr in self_attr_cf | {k for k, cnt in self_attr_counts.items() if cnt > 1}:
            self_attrs[attr] = _AMBIGUOUS

        for st in init_fn.body:
            if isinstance(st, ast.Assign) and len(st.targets) == 1:
                tgt = st.targets[0]
                if isinstance(tgt, ast.Name) and tgt.id not in ambig_locals and tgt.id not in param_names:
                    v, d = self.eval_value(st.value, local_env, fn_shadowed, self_attrs=self_attrs, optional_unset_params=unset_params)
                    if v is not None:
                        fn_shadowed.discard(tgt.id)
                        local_env[tgt.id] = (v, d)
                elif isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name) and tgt.value.id == "self":
                    if self_attrs.get(tgt.attr) is not _AMBIGUOUS:
                        v, d = self.eval_value(st.value, local_env, fn_shadowed, self_attrs=self_attrs, optional_unset_params=unset_params)
                        if v is not None:
                            self_attrs[tgt.attr] = (v, d)
                            if call_node is None and isinstance(v, PathRef) and _is_web_target(v):
                                init_id = f"method:{self.rel_path}:{cls_def.name}.{init_fn.name}"
                                expr_txt = ast.unparse(st.value) if hasattr(ast, "unparse") else f"self.{tgt.attr}"
                                self.add_ref(v, st, "assign", d, init_id, f"{cls_def.name}.{init_fn.name}", expr_txt)
            elif isinstance(st, ast.AnnAssign) and st.value is not None:
                tgt = st.target
                if isinstance(tgt, ast.Name) and tgt.id not in ambig_locals and tgt.id not in param_names:
                    v, d = self.eval_value(st.value, local_env, fn_shadowed, self_attrs=self_attrs, optional_unset_params=unset_params)
                    if v is not None:
                        fn_shadowed.discard(tgt.id)
                        local_env[tgt.id] = (v, d)
                elif isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name) and tgt.value.id == "self":
                    if self_attrs.get(tgt.attr) is not _AMBIGUOUS:
                        v, d = self.eval_value(st.value, local_env, fn_shadowed, self_attrs=self_attrs, optional_unset_params=unset_params)
                        if v is not None:
                            self_attrs[tgt.attr] = (v, d)
                            if call_node is None and isinstance(v, PathRef) and _is_web_target(v):
                                init_id = f"method:{self.rel_path}:{cls_def.name}.{init_fn.name}"
                                expr_txt = ast.unparse(st.value) if hasattr(ast, "unparse") else f"self.{tgt.attr}"
                                self.add_ref(v, st, "assign", d, init_id, f"{cls_def.name}.{init_fn.name}", expr_txt)
        return self_attrs

    def _scan_call_usages_in_node(
        self,
        node: ast.AST,
        env: dict[str, Any],
        shadowed: set[str],
        owner_id: str,
        owner_name: str,
        *,
        self_attrs: dict[str, Any] | None = None,
        optional_unset_params: set[str] | None = None,
        cur_class: ast.ClassDef | None = None,
        cls_methods: dict[str, ast.FunctionDef | ast.AsyncFunctionDef] | None = None,
        instances: dict[str, tuple[str, dict[str, Any]]] | None = None,
        method_depth: int = 0,
    ) -> None:
        # Collect outermost constant-sequence comprehensions (ListComp, DictComp, SetComp, GeneratorExp)
        comps: list[ast.AST] = []

        def collect_comps(cur: ast.AST) -> None:
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                return
            if isinstance(cur, (ast.ListComp, ast.DictComp, ast.SetComp, ast.GeneratorExp)):
                comps.append(cur)
                return
            for child in ast.iter_child_nodes(cur):
                collect_comps(child)

        collect_comps(node)

        for sub in comps:
            gens = getattr(sub, "generators", None)
            if not gens or len(gens) != 1:
                continue
            gen = gens[0]
            if not gen.ifs and isinstance(gen.target, ast.Name):
                seq_val, seq_def = self.eval_value(
                    gen.iter, env, shadowed,
                    self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                )
                if isinstance(seq_val, _ConstSeq):
                    tvar = gen.target.id
                    if tvar not in ("__file__",) and tvar not in self.path_names and tvar not in self.pathlib_names:
                        comp_shadow = set(shadowed)
                        comp_shadow.discard(tvar)
                        body_exprs = [sub.key, sub.value] if isinstance(sub, ast.DictComp) else [sub.elt]
                        for iv, id_flag in seq_val.items:
                            comp_env = dict(env)
                            comp_env[tvar] = (iv, bool(seq_def or id_flag))
                            for bexpr in body_exprs:
                                self._scan_call_usages_in_node(
                                    bexpr, comp_env, comp_shadow, owner_id, owner_name,
                                    self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                                    cur_class=cur_class, cls_methods=cls_methods, instances=instances, method_depth=method_depth,
                                )

        self._scan_direct_calls(
            node, env, shadowed, owner_id, owner_name,
            self_attrs=self_attrs, optional_unset_params=optional_unset_params,
            cur_class=cur_class, cls_methods=cls_methods, instances=instances, method_depth=method_depth,
        )

    def _scan_direct_calls(
        self,
        node: ast.AST,
        env: dict[str, Any],
        shadowed: set[str],
        owner_id: str,
        owner_name: str,
        *,
        self_attrs: dict[str, Any] | None = None,
        optional_unset_params: set[str] | None = None,
        cur_class: ast.ClassDef | None = None,
        cls_methods: dict[str, ast.FunctionDef | ast.AsyncFunctionDef] | None = None,
        instances: dict[str, tuple[str, dict[str, Any]]] | None = None,
        method_depth: int = 0,
    ) -> None:
        # Walk ast.Call excluding nested comprehensions (handled by _scan_call_usages_in_node)
        calls: list[ast.Call] = []

        def collect_calls(cur: ast.AST) -> None:
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.ListComp, ast.DictComp, ast.SetComp, ast.GeneratorExp)):
                return
            if isinstance(cur, ast.Call):
                calls.append(cur)
            for child in ast.iter_child_nodes(cur):
                collect_calls(child)

        collect_calls(node)

        for sub in calls:
            # 1. open(path_expr, ...)
            if isinstance(sub.func, ast.Name) and sub.func.id == "open" and "open" not in shadowed and sub.args:
                ref, is_def = self.eval_path(
                    sub.args[0], env, shadowed,
                    self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                )
                if _is_web_target(ref):
                    assert ref is not None
                    self.add_ref(ref, sub, "open", is_def, owner_id, owner_name, ast.unparse(sub) if hasattr(ast, "unparse") else "open(...)")

            # 2. path_expr.read_text() / .open() / ...
            elif isinstance(sub.func, ast.Attribute) and sub.func.attr in PATH_USAGE_METHODS:
                ref, is_def = self.eval_path(
                    sub.func.value, env, shadowed,
                    self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                )
                if _is_web_target(ref):
                    assert ref is not None
                    self.add_ref(ref, sub, sub.func.attr, is_def, owner_id, owner_name, ast.unparse(sub) if hasattr(ast, "unparse") else f".{sub.func.attr}()")

            # 2b. FastAPI/Starlette StaticFiles & Flask static_folder served mounts
            elif (
                isinstance(sub.func, ast.Attribute)
                and sub.func.attr == "mount"
                and len(sub.args) >= 2
                and isinstance(sub.args[0], ast.Constant)
                and isinstance(sub.args[0].value, str)
                and sub.args[0].value.startswith("/")
                and isinstance(sub.args[1], ast.Call)
            ):
                sf_call = sub.args[1]
                sf_name = (
                    sf_call.func.id
                    if isinstance(sf_call.func, ast.Name)
                    else sf_call.func.attr
                    if isinstance(sf_call.func, ast.Attribute)
                    else ""
                )
                if sf_name == "StaticFiles" and sf_name not in shadowed:
                    dir_expr = None
                    for kw in sf_call.keywords:
                        if kw.arg == "directory":
                            dir_expr = kw.value
                            break
                    if dir_expr is None and sf_call.args:
                        dir_expr = sf_call.args[0]
                    if dir_expr is not None:
                        ref, _ = self.eval_path(
                            dir_expr, env, shadowed,
                            self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                        )
                        if isinstance(ref, PathRef) and not ref.is_file_anchor:
                            self._mounted_static_call_ids.add(id(sf_call))
                            app_var = sub.func.value.id if isinstance(sub.func.value, ast.Name) else ""
                            self.served_mounts.append({
                                "path": ref.rel_posix() or ".",
                                "urlPrefix": sub.args[0].value,
                                "line": getattr(sub, "lineno", 1) or 1,
                                "source": f"fastapi.StaticFiles:{self.rel_path}",
                                **({"appVar": app_var} if app_var else {}),
                            })

            elif (
                id(sub) not in self._mounted_static_call_ids
                and (
                    (isinstance(sub.func, ast.Name) and sub.func.id == "StaticFiles")
                    or (isinstance(sub.func, ast.Attribute) and sub.func.attr == "StaticFiles")
                )
            ):
                dir_expr = None
                for kw in sub.keywords:
                    if kw.arg == "directory":
                        dir_expr = kw.value
                        break
                if dir_expr is None and sub.args:
                    dir_expr = sub.args[0]
                if dir_expr is not None:
                    ref, _ = self.eval_path(
                        dir_expr, env, shadowed,
                        self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                    )
                    if isinstance(ref, PathRef) and not ref.is_file_anchor:
                        self.served_mounts.append({
                            "path": ref.rel_posix() or ".",
                            "urlPrefix": "/",
                            "line": getattr(sub, "lineno", 1) or 1,
                            "source": f"fastapi.StaticFiles:{self.rel_path}",
                        })

            elif (
                (isinstance(sub.func, ast.Name) and sub.func.id == "Flask")
                or (isinstance(sub.func, ast.Attribute) and sub.func.attr == "Flask")
            ):
                dir_expr = None
                url_pfx = "/static"
                for kw in sub.keywords:
                    if kw.arg == "static_folder":
                        dir_expr = kw.value
                    elif kw.arg == "static_url_path" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
                        url_pfx = kw.value.value
                if dir_expr is not None:
                    ref, _ = self.eval_path(
                        dir_expr, env, shadowed,
                        self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                    )
                    if isinstance(ref, PathRef) and not ref.is_file_anchor:
                        flask_app = self._assign_lhs_by_call_id.get(id(sub), "")
                        self.served_mounts.append({
                            "path": ref.rel_posix() or ".",
                            "urlPrefix": url_pfx or "/",
                            "line": getattr(sub, "lineno", 1) or 1,
                            "source": f"flask.static:{self.rel_path}",
                            **({"appVar": flask_app} if flask_app else {}),
                        })

            # 3. self.<method>(...) within class
            elif (
                cur_class is not None
                and cls_methods is not None
                and method_depth < _MAX_METHOD_CALL_DEPTH
                and isinstance(sub.func, ast.Attribute)
                and isinstance(sub.func.value, ast.Name)
                and sub.func.value.id == "self"
                and sub.func.attr in cls_methods
            ):
                target_m = cls_methods[sub.func.attr]
                m_id = f"method:{self.rel_path}:{cur_class.name}.{target_m.name}"
                self._process_method(
                    cur_class, target_m, m_id, f"{cur_class.name}.{target_m.name}",
                    cls_methods, self_attrs or {},
                    call_node=sub, caller_env=env, caller_shadowed=shadowed,
                    caller_unset_params=optional_unset_params, method_depth=method_depth + 1,
                )

            # 4. Inline Cls(...).method(...) or obj.method(...)
            elif method_depth < _MAX_METHOD_CALL_DEPTH and isinstance(sub.func, ast.Attribute):
                recv = sub.func.value
                mname = sub.func.attr
                if isinstance(recv, ast.Call) and isinstance(recv.func, ast.Name) and recv.func.id in self.classes and recv.func.id not in shadowed:
                    cls_def = self.classes[recv.func.id]
                    init_attrs = self._eval_init_self_attrs(cls_def, recv, env, shadowed, optional_unset_params)
                    m_map = {it.name: it for it in cls_def.body if isinstance(it, (ast.FunctionDef, ast.AsyncFunctionDef))}
                    if mname in m_map:
                        m_node = m_map[mname]
                        m_id = f"method:{self.rel_path}:{cls_def.name}.{mname}"
                        self._process_method(
                            cls_def, m_node, m_id, f"{cls_def.name}.{mname}",
                            m_map, init_attrs, call_node=sub, caller_env=env,
                            caller_shadowed=shadowed, caller_unset_params=optional_unset_params,
                            method_depth=method_depth + 1,
                        )
                elif instances and isinstance(recv, ast.Name) and recv.id in instances and recv.id not in shadowed:
                    inst_entry = instances[recv.id]
                    if isinstance(inst_entry, _ClassInstance) and inst_entry.class_name in self.classes:
                        cls_def = self.classes[inst_entry.class_name]
                        m_map = {it.name: it for it in cls_def.body if isinstance(it, (ast.FunctionDef, ast.AsyncFunctionDef))}
                        if mname in m_map:
                            m_node = m_map[mname]
                            m_id = f"method:{self.rel_path}:{cls_def.name}.{mname}"
                            self._process_method(
                                cls_def, m_node, m_id, f"{cls_def.name}.{mname}",
                                m_map, inst_entry.self_attrs, call_node=sub, caller_env=env,
                                caller_shadowed=shadowed, caller_unset_params=optional_unset_params,
                                method_depth=method_depth + 1,
                            )

    def _scan_http_static_serving(
        self,
        fn: ast.FunctionDef | ast.AsyncFunctionDef,
        env: dict[str, Any],
        shadowed: set[str],
        self_attrs: dict[str, Any] | None,
        optional_unset_params: set[str] | None,
        owner_id: str,
        owner_name: str,
    ) -> None:
        """
        Detect explicit HTTP static-file serving handlers joining a PathRef base dir
        with a request URL suffix (e.g. `clean = path.lstrip("/")`; `root / clean`)
        and guarded by filesystem checks/reads (`is_file`, `exists`, `read_bytes`, `open`, etc.).
        Also picks up literal web resource PathRefs joined in static-file handler branches.
        """
        has_file_op = False
        stripped_vars: set[str] = set()

        def walk_meta(stmts_list: list[ast.stmt]) -> None:
            nonlocal has_file_op
            for node in stmts_list:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    continue
                for sub in ast.walk(node):
                    if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and sub is not node:
                        continue
                    if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute):
                        if sub.func.attr in PATH_USAGE_METHODS or sub.func.attr in ("send_response", "guess_type"):
                            has_file_op = True
                if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                    rhs = node.value
                    if (
                        isinstance(rhs, ast.Call)
                        and isinstance(rhs.func, ast.Attribute)
                        and rhs.func.attr in ("lstrip", "strip")
                        and len(rhs.args) == 1
                        and isinstance(rhs.args[0], ast.Constant)
                        and rhs.args[0].value == "/"
                    ):
                        stripped_vars.add(node.targets[0].id)
                    elif isinstance(rhs, ast.Name) and rhs.id in stripped_vars:
                        stripped_vars.add(node.targets[0].id)
                elif isinstance(node, ast.If):
                    walk_meta(node.body)
                    walk_meta(node.orelse)

        walk_meta(fn.body)
        if not has_file_op or not stripped_vars:
            return

        candidate_mounts: list[tuple[str, int]] = []
        seen_cands: set[str] = set()

        def inspect_stmts_for_static(stmts_list: list[ast.stmt]) -> None:
            for node in stmts_list:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    continue
                # Check literal web targets inside branches of static file handlers
                for sub in ast.walk(node):
                    if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and sub is not node:
                        continue
                    if (
                        isinstance(sub, ast.BinOp)
                        and isinstance(sub.op, ast.Div)
                        and isinstance(sub.right, ast.Name)
                        and sub.right.id in stripped_vars
                    ):
                        base_ref, _ = self.eval_path(
                            sub.left, env, shadowed,
                            self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                        )
                        if isinstance(base_ref, PathRef) and not base_ref.is_file_anchor:
                            rel_dir = base_ref.rel_posix() or "."
                            if rel_dir not in seen_cands:
                                seen_cands.add(rel_dir)
                                candidate_mounts.append((rel_dir, getattr(sub, "lineno", 1) or 1))
                    elif (
                        isinstance(sub, ast.BinOp)
                        and isinstance(sub.op, ast.Div)
                        and isinstance(sub.right, ast.Constant)
                        and isinstance(sub.right.value, str)
                    ):
                        lit_ref, is_def = self.eval_path(
                            sub, env, shadowed,
                            self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                        )
                        if _is_web_target(lit_ref) and lit_ref is not None:
                            expr_txt = ast.unparse(sub) if hasattr(ast, "unparse") else lit_ref.rel_posix()
                            self.add_ref(lit_ref, sub, "http_static", is_def, owner_id, owner_name, expr_txt)

        inspect_stmts_for_static(fn.body)
        if not candidate_mounts:
            return

        non_dot = [p for p, _ in candidate_mounts if p != "."]
        common_scope: str | None = None
        if len(non_dot) == len(candidate_mounts) and non_dot:
            split_parts = [p.split("/") for p in non_dot]
            min_len = min(len(sp) for sp in split_parts)
            shared: list[str] = []
            for idx in range(min_len):
                seg = split_parts[0][idx]
                if all(sp[idx] == seg for sp in split_parts[1:]):
                    shared.append(seg)
                else:
                    break
            if shared:
                common_scope = "/".join(shared)

        for rel_dir, m_line in candidate_mounts:
            mount_rec: dict[str, Any] = {
                "path": rel_dir,
                "urlPrefix": "/",
                "line": m_line,
                "source": f"http.static:{self.rel_path}",
            }
            if common_scope:
                mount_rec["scopePrefix"] = common_scope
            self.served_mounts.append(mount_rec)

    def _scan_stmt_block(
        self,
        stmts: list[ast.stmt],
        env: dict[str, Any],
        shadowed: set[str],
        ambig_locals: set[str],
        param_names: set[str],
        owner_id: str,
        owner_name: str,
        *,
        self_attrs: dict[str, Any] | None = None,
        optional_unset_params: set[str] | None = None,
        cur_class: ast.ClassDef | None = None,
        cls_methods: dict[str, ast.FunctionDef | ast.AsyncFunctionDef] | None = None,
        instances: dict[str, Any] | None = None,
        method_depth: int = 0,
        loop_depth: int = 0,
        skip_default_recorded: set[str] | None = None,
    ) -> None:
        if instances is None:
            instances = {}

        for st in stmts:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if cur_class is None:
                    nested_id = f"fn:{self.rel_path}:{owner_name}.{st.name}@L{st.lineno}"
                    self._process_function(st, nested_id, f"{owner_name}.{st.name}", env, shadowed, optional_unset_params)
                continue
            if isinstance(st, ast.ClassDef):
                cls_methods = {it.name: it for it in st.body if isinstance(it, (ast.FunctionDef, ast.AsyncFunctionDef))}
                default_self_attrs = self._eval_init_self_attrs(
                    st, caller_env=env, caller_shadowed=shadowed,
                )
                for item in st.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        m_id = f"method:{self.rel_path}:{st.name}.{item.name}@L{st.lineno}"
                        self._process_method(
                            st, item, m_id, f"{owner_name}.{st.name}.{item.name}",
                            cls_methods, default_self_attrs,
                            caller_env=env, caller_shadowed=shadowed,
                        )
                continue

            # Bounded safe `for` over constant string/PathRef sequences
            if isinstance(st, ast.For) and loop_depth < 2 and isinstance(st.target, ast.Name):
                tvar = st.target.id
                if tvar not in ("__file__",) and tvar not in self.path_names and tvar not in self.pathlib_names and not st.orelse:
                    seq_val, seq_def = self.eval_value(
                        st.iter, env, shadowed,
                        self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                    )
                    if isinstance(seq_val, _ConstSeq):
                        loop_body_assigned = _collect_assigned_names(st.body)
                        loop_shadow = set(shadowed) | (loop_body_assigned - set())
                        loop_shadow.discard(tvar)
                        for iv, id_flag in seq_val.items:
                            loop_env = dict(env)
                            loop_env[tvar] = (iv, bool(seq_def or id_flag))
                            loop_ambig = set(ambig_locals) | _collect_control_flow_assigned(st.body)
                            self._scan_stmt_block(
                                st.body, loop_env, loop_shadow, loop_ambig, param_names | {tvar},
                                owner_id, owner_name,
                                self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                                cur_class=cur_class, cls_methods=cls_methods,
                                instances=dict(instances), method_depth=method_depth, loop_depth=loop_depth + 1,
                                skip_default_recorded=skip_default_recorded,
                            )
                continue

            self._scan_call_usages_in_node(
                st, env, shadowed, owner_id, owner_name,
                self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                cur_class=cur_class, cls_methods=cls_methods, instances=instances, method_depth=method_depth,
            )

            # Track unambiguous local assignments & Cls(...) instantiations
            target_name: str | None = None
            rhs: ast.AST | None = None
            if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
                target_name = st.targets[0].id
                rhs = st.value
            elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
                target_name = st.target.id
                rhs = st.value

            if target_name and rhs is not None and target_name not in ambig_locals and target_name not in param_names:
                if isinstance(rhs, ast.Call) and isinstance(rhs.func, ast.Name) and rhs.func.id in self.classes and rhs.func.id not in shadowed:
                    cls_def = self.classes[rhs.func.id]
                    inst_attrs = self._eval_init_self_attrs(cls_def, rhs, env, shadowed, optional_unset_params)
                    shadowed.discard(target_name)
                    instances[target_name] = _ClassInstance(cls_def.name, inst_attrs)
                    continue

                v, d = self.eval_value(
                    rhs, env, shadowed,
                    self_attrs=self_attrs, optional_unset_params=optional_unset_params,
                )
                if v is not None:
                    shadowed.discard(target_name)
                    env[target_name] = (v, d)
                    if isinstance(v, PathRef) and _is_web_target(v):
                        if not skip_default_recorded or not d or v.rel_posix() not in skip_default_recorded:
                            expr_txt = ast.unparse(rhs) if hasattr(ast, "unparse") else target_name
                            self.add_ref(v, st, "assign", d, owner_id, owner_name, expr_txt)

    def _process_function(
        self,
        fn: ast.FunctionDef | ast.AsyncFunctionDef,
        owner_id: str,
        owner_name: str,
        outer_env: dict[str, Any],
        outer_shadowed: set[str],
        outer_unset_params: set[str] | None = None,
    ) -> None:
        fn_all_assigned = _collect_assigned_names(fn.body)
        fn_cf_assigned = _collect_control_flow_assigned(fn.body)
        fn_assign_counts: dict[str, int] = {}
        for st in fn.body:
            if isinstance(st, ast.Assign):
                for t in st.targets:
                    if isinstance(t, ast.Name):
                        fn_assign_counts[t.id] = fn_assign_counts.get(t.id, 0) + 1
            elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
                fn_assign_counts[st.target.id] = fn_assign_counts.get(st.target.id, 0) + 1

        mutated = _collect_mutated_list_names(fn.body)
        param_names = {a.arg for a in list(fn.args.posonlyargs) + list(fn.args.args) + list(fn.args.kwonlyargs)}
        if fn.args.vararg:
            param_names.add(fn.args.vararg.arg)
        if fn.args.kwarg:
            param_names.add(fn.args.kwarg.arg)

        fn_shadowed = set(outer_shadowed) | param_names | fn_all_assigned
        local_env: dict[str, Any] = {k: v for k, v in outer_env.items() if k not in fn_shadowed}
        local_unshadowed = set(outer_shadowed) | param_names | fn_all_assigned
        unset_params: set[str] = set()

        pos_and_reg = list(fn.args.posonlyargs) + list(fn.args.args)
        defaults = list(fn.args.defaults or [])
        default_offset = len(pos_and_reg) - len(defaults)
        default_recorded: set[str] = set()

        def check_default(arg_node: ast.arg, def_expr: ast.expr | None) -> None:
            if def_expr is None:
                return
            if _is_none_const(def_expr):
                unset_params.add(arg_node.arg)
                return
            ref, _ = self.eval_path(def_expr, outer_env, outer_shadowed, optional_unset_params=outer_unset_params)
            if not _is_web_target(ref) or ref is None:
                # Also allow string defaults if pure default passed through? No standalone path unless PathRef!
                val, _ = self.eval_value(def_expr, outer_env, outer_shadowed, optional_unset_params=outer_unset_params)
                if isinstance(val, (str, _ConstSeq)) and arg_node.arg not in fn_all_assigned:
                    local_unshadowed.discard(arg_node.arg)
                    local_env[arg_node.arg] = (val, True)
                return
            if arg_node.arg not in fn_all_assigned:
                local_unshadowed.discard(arg_node.arg)
                local_env[arg_node.arg] = (ref, True)
            expr_txt = f"{arg_node.arg}={ast.unparse(def_expr)}" if hasattr(ast, "unparse") else arg_node.arg
            self.add_ref(ref, def_expr, "default_arg", True, owner_id, owner_name, expr_txt)
            default_recorded.add(ref.rel_posix())

        for idx, def_expr in enumerate(defaults):
            arg_idx = default_offset + idx
            if 0 <= arg_idx < len(pos_and_reg):
                check_default(pos_and_reg[arg_idx], def_expr)
        for kw_arg, kw_def in zip(fn.args.kwonlyargs, fn.args.kw_defaults):
            check_default(kw_arg, kw_def)

        ambig_locals = set(fn_cf_assigned) | {k for k, cnt in fn_assign_counts.items() if cnt > 1} | mutated

        self._scan_stmt_block(
            fn.body, local_env, local_unshadowed, ambig_locals, param_names,
            owner_id, owner_name,
            optional_unset_params=unset_params,
            skip_default_recorded=default_recorded,
        )
        self._scan_http_static_serving(
            fn, local_env, local_unshadowed, None, unset_params, owner_id, owner_name,
        )

    def _process_method(
        self,
        cls_def: ast.ClassDef,
        fn: ast.FunctionDef | ast.AsyncFunctionDef,
        owner_id: str,
        owner_name: str,
        cls_methods: dict[str, ast.FunctionDef | ast.AsyncFunctionDef],
        self_attrs: dict[str, Any],
        *,
        call_node: ast.Call | None = None,
        caller_env: dict[str, Any] | None = None,
        caller_shadowed: set[str] | None = None,
        caller_unset_params: set[str] | None = None,
        method_depth: int = 0,
    ) -> None:
        fn_all_assigned = _collect_assigned_names(fn.body)
        fn_cf_assigned = _collect_control_flow_assigned(fn.body)
        fn_assign_counts: dict[str, int] = {}
        for st in fn.body:
            if isinstance(st, ast.Assign):
                for t in st.targets:
                    if isinstance(t, ast.Name):
                        fn_assign_counts[t.id] = fn_assign_counts.get(t.id, 0) + 1
            elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
                fn_assign_counts[st.target.id] = fn_assign_counts.get(st.target.id, 0) + 1

        mutated = _collect_mutated_list_names(fn.body)
        param_names = {a.arg for a in list(fn.args.posonlyargs) + list(fn.args.args) + list(fn.args.kwonlyargs)}
        if fn.args.vararg:
            param_names.add(fn.args.vararg.arg)
        if fn.args.kwarg:
            param_names.add(fn.args.kwarg.arg)

        base_env = caller_env if caller_env is not None else self.module_env
        base_shadow = caller_shadowed if caller_shadowed is not None else self.mod_shadowed
        fn_shadowed = set(base_shadow) | param_names | fn_all_assigned
        local_env: dict[str, Any] = {k: v for k, v in base_env.items() if k not in fn_shadowed}
        local_unshadowed = set(base_shadow) | param_names | fn_all_assigned
        default_recorded: set[str] = set()

        bound, unset_params = self._bind_call_args(
            fn,
            call_node,
            base_env,
            base_shadow,
            skip_self=True,
            self_attrs=self_attrs,
            caller_unset_params=caller_unset_params,
        )
        for pname, (pval, pdef) in bound.items():
            if pname not in fn_all_assigned:
                local_unshadowed.discard(pname)
                local_env[pname] = (pval, pdef)

        # Record explicit method defaults when analyzing the method definition statically (call_node is None)
        if call_node is None:
            params = list(fn.args.posonlyargs) + list(fn.args.args)
            if params and params[0].arg == "self":
                params = params[1:]
            defaults = list(fn.args.defaults or [])
            def_offset = len(params) - len(defaults)
            for idx, def_expr in enumerate(defaults):
                arg_idx = def_offset + idx
                if 0 <= arg_idx < len(params):
                    pnode = params[arg_idx]
                    val_tuple = bound.get(pnode.arg)
                    if val_tuple and isinstance(val_tuple[0], PathRef) and _is_web_target(val_tuple[0]):
                        expr_txt = f"{pnode.arg}={ast.unparse(def_expr)}" if hasattr(ast, "unparse") else pnode.arg
                        self.add_ref(val_tuple[0], def_expr, "default_arg", True, owner_id, owner_name, expr_txt)
                        default_recorded.add(val_tuple[0].rel_posix())
            for kw_arg, kw_def in zip(fn.args.kwonlyargs, fn.args.kw_defaults):
                if kw_def is None:
                    continue
                val_tuple = bound.get(kw_arg.arg)
                if val_tuple and isinstance(val_tuple[0], PathRef) and _is_web_target(val_tuple[0]):
                    expr_txt = f"{kw_arg.arg}={ast.unparse(kw_def)}" if hasattr(ast, "unparse") else kw_arg.arg
                    self.add_ref(val_tuple[0], kw_def, "default_arg", True, owner_id, owner_name, expr_txt)
                    default_recorded.add(val_tuple[0].rel_posix())

            # Emit constructor self.<attr> default references only when read in this method?
            # Scanning method body below handles reads/usages on `self.<attr>` directly!

        ambig_locals = set(fn_cf_assigned) | {k for k, cnt in fn_assign_counts.items() if cnt > 1} | mutated
        self._scan_stmt_block(
            fn.body, local_env, local_unshadowed, ambig_locals, param_names,
            owner_id, owner_name,
            self_attrs=self_attrs,
            optional_unset_params=unset_params,
            cur_class=cls_def,
            cls_methods=cls_methods,
            method_depth=method_depth,
            skip_default_recorded=default_recorded,
        )
        if call_node is None and method_depth == 0:
            self._scan_http_static_serving(
                fn, local_env, local_unshadowed, self_attrs, unset_params, owner_id, owner_name,
            )

    def _populate_module_env(self) -> set[str]:
        mod_cf_assigned = _collect_control_flow_assigned(self.tree.body)
        mod_assigned_counts: dict[str, int] = {}
        for st in self.tree.body:
            if isinstance(st, ast.Assign):
                for t in st.targets:
                    if isinstance(t, ast.Name):
                        mod_assigned_counts[t.id] = mod_assigned_counts.get(t.id, 0) + 1
            elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.value is not None:
                mod_assigned_counts[st.target.id] = mod_assigned_counts.get(st.target.id, 0) + 1

        mutated = _collect_mutated_list_names(self.tree.body)
        mod_ambiguous = set(mod_cf_assigned) | {k for k, cnt in mod_assigned_counts.items() if cnt > 1} | mutated
        self.mod_shadowed = set(mod_ambiguous)
        for st in self.tree.body:
            if isinstance(st, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                for nm in _collect_assigned_names([st]):
                    if nm == "__file__" or nm in self.path_names or nm in self.pathlib_names:
                        self.mod_shadowed.add(nm)
        if "__file__" in self.mod_shadowed:
            return mod_ambiguous
        for k, v in self.imported_consts.items():
            if k not in self.mod_shadowed:
                self.module_env[k] = (v, False)
        self.helpers = _index_single_return_helpers(self.tree, self.mod_shadowed, self.path_names, self.pathlib_names)
        for st in self.tree.body:
            if isinstance(st, ast.ClassDef) and st.name not in self.mod_shadowed:
                self.classes[st.name] = st
        return mod_ambiguous

    def extract_top_consts(self) -> dict[str, PathRef]:
        if not self.file_parts or (not self.path_names and not self.pathlib_names and not self.imported_consts):
            return {}
        mod_ambiguous = self._populate_module_env()
        if "__file__" in self.mod_shadowed:
            return {}
        mod_entry_id = f"entry:{self.rel_path}:__module__"
        for st in self.tree.body:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            self._scan_stmt_block(
                [st], self.module_env, self.mod_shadowed, mod_ambiguous, set(),
                mod_entry_id, "__module__",
                instances={},
            )
        return {
            k: v
            for k, (v, is_def) in self.module_env.items()
            if isinstance(v, PathRef) and not is_def and k not in self.mod_shadowed
        }

    def extract(self) -> list[dict[str, Any]]:
        if not self.file_parts or (not self.path_names and not self.pathlib_names and not self.imported_consts):
            return []

        mod_ambiguous = self._populate_module_env()
        if "__file__" in self.mod_shadowed:
            return []

        mod_entry_id = f"entry:{self.rel_path}:__module__"
        mod_instances: dict[str, Any] = {}

        # Walk top-level statements: populate module_env sequentially so helpers called in classes/functions see prior module constants
        for st in self.tree.body:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                fn_id = f"fn:{self.rel_path}:{st.name}"
                self._process_function(st, fn_id, st.name, self.module_env, self.mod_shadowed)
                continue
            if isinstance(st, ast.ClassDef):
                cls_methods = {it.name: it for it in st.body if isinstance(it, (ast.FunctionDef, ast.AsyncFunctionDef))}
                default_self_attrs = self._eval_init_self_attrs(st)
                for item in st.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        m_id = f"method:{self.rel_path}:{st.name}.{item.name}"
                        self._process_method(st, item, m_id, f"{st.name}.{item.name}", cls_methods, default_self_attrs)
                continue

            if (
                isinstance(st, ast.If)
                and not st.orelse
                and isinstance(st.test, ast.Compare)
                and isinstance(st.test.left, ast.Name)
                and st.test.left.id == "__name__"
                and len(st.test.ops) == 1
                and isinstance(st.test.ops[0], ast.Eq)
                and len(st.test.comparators) == 1
                and isinstance(st.test.comparators[0], ast.Constant)
                and st.test.comparators[0].value == "__main__"
            ):
                main_cf = mod_ambiguous | _collect_control_flow_assigned(st.body)
                self._scan_stmt_block(
                    st.body, self.module_env, self.mod_shadowed, main_cf, set(),
                    mod_entry_id, "__module__",
                    instances=mod_instances,
                )
                continue

            self._scan_stmt_block(
                [st], self.module_env, self.mod_shadowed, mod_ambiguous, set(),
                mod_entry_id, "__module__",
                instances=mod_instances,
            )

        # Keep direct usages stronger than redundant bare assigns, while strictly separating isDefault=True from isDefault=False!
        strong_keys = {(r["targetPath"], r["ownerId"], r["isDefault"]) for r in self.refs if r["usageKind"] != "assign"}
        deduped: list[dict[str, Any]] = []
        seen: set[tuple[str, int, bool, str, str]] = set()
        for r in self.refs:
            if r["usageKind"] == "assign" and (r["targetPath"], r["ownerId"], r["isDefault"]) in strong_keys:
                continue
            k = (r["targetPath"], r["line"], r["isDefault"], r["usageKind"], r["ownerId"])
            if k in seen:
                continue
            seen.add(k)
            deduped.append(r)
        return deduped


def extract_module_path_consts(
    rel_path: str,
    tree: ast.Module | None,
    imported_consts: dict[str, PathRef] | None = None,
) -> dict[str, PathRef]:
    """Extract unambiguous top-level __file__-rooted PathRef constants exported by a Python module."""
    if tree is None or not rel_path:
        return {}
    return _Extractor(rel_path, tree, imported_consts=imported_consts).extract_top_consts()


def extract_python_resource_refs(
    rel_path: str,
    tree: ast.Module | None,
    imported_consts: dict[str, PathRef] | None = None,
) -> list[dict[str, Any]]:
    """
    Extract verified static __file__-rooted pathlib references to .htm/.html/.css files.
    """
    if tree is None or not rel_path:
        return []
    return _Extractor(rel_path, tree, imported_consts=imported_consts).extract()


def extract_python_resource_and_mounts(
    rel_path: str,
    tree: ast.Module | None,
    imported_consts: dict[str, PathRef] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """
    Extract verified static __file__-rooted resource references and static directory mounts
    (e.g. FastAPI StaticFiles, Flask static_folder, BaseHTTPRequestHandler static handlers).
    """
    if tree is None or not rel_path:
        return [], []
    ext = _Extractor(rel_path, tree, imported_consts=imported_consts)
    refs = ext.extract()
    seen_m: set[tuple[str, str, int]] = set()
    mounts: list[dict[str, Any]] = []
    for m in ext.served_mounts:
        k = (m["path"], m["urlPrefix"], m["line"])
        if k in seen_m:
            continue
        seen_m.add(k)
        mounts.append(m)
    return refs, mounts
