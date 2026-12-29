#!/usr/bin/env python3
"""
Shared conservative Python static type & field helpers for CircuitLens.

Extracts provable class field types, @property markers, return annotations,
and branch/shadowing-safe local receiver types without guessing on collisions,
shadowing, dynamic expressions, or ambiguous control-flow merges.
"""

from __future__ import annotations

import ast
import re
import tokenize
from collections import defaultdict
from typing import Any

AMBIGUOUS_TYPE = "__AMBIGUOUS__"
UNTYPED_FIELD = "__UNTYPED_FIELD__"

NON_CLASS_TYPE_NAMES = {
    "Any",
    "object",
    "Self",
    "Callable",
    "None",
    "Optional",
    "Union",
    "Literal",
    "TypeVar",
    "Protocol",
    "Final",
    "ClassVar",
    "Annotated",
    "list",
    "dict",
    "set",
    "tuple",
    "frozenset",
    "str",
    "int",
    "float",
    "bool",
    "bytes",
    "bytearray",
}


def clip_text(text: str | None, limit: int = 72) -> str:
    cleaned = " ".join((text or "").split())
    return cleaned if len(cleaned) <= limit else cleaned[: limit - 3] + "..."


def unparse_clip(node: ast.AST | None, limit: int = 72) -> str:
    if node is None:
        return ""
    try:
        return clip_text(ast.unparse(node), limit)
    except Exception:
        return ""


def attr_chain(node: ast.AST | None) -> tuple[str, ...] | None:
    parts: list[str] = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
        parts.reverse()
        return tuple(parts)
    return None


def is_property_method(fn_node: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    for dec in getattr(fn_node, "decorator_list", ()) or ():
        ch = attr_chain(dec)
        if ch and ch[-1] in ("property", "cached_property"):
            return True
    return False


HOMOGENEOUS_CONTAINER_NAMES = {
    "list", "List", "set", "Set", "frozenset", "FrozenSet",
    "Sequence", "MutableSequence", "Iterable", "Collection",
    "AbstractSet", "MutableSet", "deque",
}


def extract_type_chain(ann_node: ast.AST | None) -> tuple[str, ...] | None:
    """
    Extract an unambiguous Class or mod.Class annotation.
    Rejects unions (A | B, Union[...]), subscripts (list[T], Optional[T]), and generic Any/object.
    """
    if ann_node is None:
        return None
    if isinstance(ann_node, (ast.Subscript, ast.BinOp, ast.Constant)):
        return None
    ch = attr_chain(ann_node)
    if not ch:
        return None
    if ch[-1] in NON_CLASS_TYPE_NAMES or ch[0] in NON_CLASS_TYPE_NAMES:
        return None
    return ch


def extract_container_elem_chain(ann_node: ast.AST | None) -> tuple[str, ...] | None:
    """
    Extract an unambiguous element Class chain from homogeneous container annotations
    such as list[T], Sequence[T], Iterable[T], set[T], or tuple[T, ...].
    """
    if not isinstance(ann_node, ast.Subscript):
        return None
    ch = attr_chain(ann_node.value)
    if not ch:
        return None
    if len(ch) > 1 and ch[0] not in ("typing", "typing_extensions", "collections"):
        return None
    cname = ch[-1]
    if cname in HOMOGENEOUS_CONTAINER_NAMES:
        return extract_type_chain(ann_node.slice)
    if cname in ("tuple", "Tuple") and isinstance(ann_node.slice, ast.Tuple) and len(ann_node.slice.elts) == 2:
        elt0, elt1 = ann_node.slice.elts
        if isinstance(elt1, ast.Constant) and elt1.value is Ellipsis:
            return extract_type_chain(elt0)
    return None


def _is_foreign_loader(expr: ast.AST | None) -> bool:
    if not isinstance(expr, ast.Call):
        return False
    ch = attr_chain(expr.func)
    if ch and ch[0] == "ctypes" and len(ch) >= 2 and ch[1] in ("CDLL", "PyDLL", "OleDLL", "WinDLL", "cdll", "windll", "oledll"):
        return True
    if ch and ch[-1] == "dlopen":
        return True
    return False


def _collect_block_local_names(stmts: list[ast.stmt]) -> set[str]:
    names: set[str] = set()
    for st in stmts:
        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(st.name)
            continue
        for sub in ast.walk(st):
            if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and sub is not st:
                continue
            if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Store):
                names.add(sub.id)
            elif isinstance(sub, ast.ExceptHandler) and sub.name:
                names.add(sub.name)
    return names


def collect_class_field_info(
    cls_node: ast.ClassDef,
    fn_returns: dict[str, tuple[str, ...]] | None = None,
) -> dict[str, Any]:
    """
    Extract provable class/instance field types, @property names, and regular method names.
    Never guesses when a field is written inconsistently across branches or methods, or collides with a method.
    """
    fields: dict[str, tuple[str, ...] | str] = {}
    property_names: set[str] = set()
    method_names: set[str] = set()
    method_returns: dict[str, tuple[str, ...]] = {}
    init_fn: ast.FunctionDef | ast.AsyncFunctionDef | None = None

    def merge_field(attr: str, new_val: tuple[str, ...] | str) -> None:
        if attr not in fields:
            fields[attr] = new_val
            return
        prev = fields[attr]
        if prev == AMBIGUOUS_TYPE:
            return
        if new_val == AMBIGUOUS_TYPE:
            fields[attr] = AMBIGUOUS_TYPE
            return
        if prev == UNTYPED_FIELD:
            # Keep an explicit annotation if later assigned an untyped local/param without contradiction,
            # unless the caller explicitly flagged conflict.
            return
        if new_val == UNTYPED_FIELD:
            return
        if prev != new_val:
            fields[attr] = AMBIGUOUS_TYPE

    # 1. Class-level annotations, assignments, methods, and @property declarations
    for item in cls_node.body:
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if is_property_method(item):
                property_names.add(item.name)
                ret_chain = extract_type_chain(item.returns)
                merge_field(item.name, ret_chain if ret_chain else UNTYPED_FIELD)
            else:
                method_names.add(item.name)
                ret_chain = extract_type_chain(item.returns)
                if ret_chain:
                    method_returns[item.name] = ret_chain
                if item.name == "__init__":
                    init_fn = item
        elif isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
            tchain = extract_type_chain(item.annotation)
            merge_field(item.target.id, tchain if tchain else UNTYPED_FIELD)
        elif isinstance(item, ast.Assign):
            for tgt in item.targets:
                if isinstance(tgt, ast.Name):
                    if isinstance(item.value, ast.Call) and not _is_foreign_loader(item.value):
                        ch = attr_chain(item.value.func)
                        merge_field(tgt.id, ch if ch else UNTYPED_FIELD)
                    else:
                        merge_field(tgt.id, UNTYPED_FIELD)

    # 2. Track all self.<attr> writes across all methods for ambiguity / non-init mutations
    non_init_written: set[str] = set()
    cf_written_in_init: set[str] = set()
    init_write_counts: dict[str, int] = defaultdict(int)

    for item in cls_node.body:
        if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        is_init = item is init_fn
        if is_init:
            for st in item.body:
                if isinstance(st, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try)) or (
                    hasattr(ast, "Match") and isinstance(st, ast.Match)
                ):
                    for sub in ast.walk(st):
                        if isinstance(sub, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                            tgts = sub.targets if isinstance(sub, ast.Assign) else [sub.target]
                            for t in tgts:
                                if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                                    cf_written_in_init.add(t.attr)
                        elif isinstance(sub, ast.Delete):
                            for t in sub.targets:
                                if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                                    cf_written_in_init.add(t.attr)
                elif isinstance(st, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                    tgts = st.targets if isinstance(st, ast.Assign) else [st.target]
                    for t in tgts:
                        if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                            init_write_counts[t.attr] += 1
                            if isinstance(st, ast.AugAssign):
                                cf_written_in_init.add(t.attr)
        else:
            for sub in ast.walk(item):
                if isinstance(sub, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                    tgts = sub.targets if isinstance(sub, ast.Assign) else [sub.target]
                    for t in tgts:
                        if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                            non_init_written.add(t.attr)

    # 3. Straight-line __init__ self.<attr> resolution
    if init_fn is not None:
        init_locals = _collect_block_local_names(init_fn.body)
        reassigned_params: set[str] = set()
        param_names = {
            a.arg for a in (init_fn.args.posonlyargs + init_fn.args.args + init_fn.args.kwonlyargs)
        }
        for pname in param_names:
            if pname in init_locals:
                reassigned_params.add(pname)
        init_param_types: dict[str, tuple[str, ...]] = {}
        for a in init_fn.args.posonlyargs + init_fn.args.args + init_fn.args.kwonlyargs:
            if a.arg in ("self", "cls") or a.arg in reassigned_params:
                continue
            tc = extract_type_chain(a.annotation)
            if tc:
                init_param_types[a.arg] = tc

        for st in init_fn.body:
            if isinstance(st, ast.AnnAssign):
                tgt = st.target
                if isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name) and tgt.value.id == "self":
                    attr = tgt.attr
                    if attr in cf_written_in_init or attr in non_init_written or init_write_counts.get(attr, 0) > 1:
                        fields[attr] = AMBIGUOUS_TYPE if attr in cf_written_in_init or init_write_counts.get(attr, 0) > 1 else fields.get(attr, UNTYPED_FIELD)
                        if attr in non_init_written and attr not in fields:
                            fields[attr] = UNTYPED_FIELD
                        continue
                    tc = extract_type_chain(st.annotation)
                    merge_field(attr, tc if tc else UNTYPED_FIELD)
            elif isinstance(st, ast.Assign) and len(st.targets) == 1:
                tgt = st.targets[0]
                if isinstance(tgt, ast.Attribute) and isinstance(tgt.value, ast.Name) and tgt.value.id == "self":
                    attr = tgt.attr
                    if attr in cf_written_in_init or init_write_counts.get(attr, 0) > 1:
                        fields[attr] = AMBIGUOUS_TYPE
                        continue
                    if attr in non_init_written:
                        # Non-init method also assigns this field; keep explicit class annotation only if not reassigned differently
                        if attr not in fields:
                            fields[attr] = UNTYPED_FIELD
                        continue
                    rhs = st.value
                    if isinstance(rhs, ast.Name) and rhs.id in init_param_types:
                        merge_field(attr, init_param_types[rhs.id])
                    elif isinstance(rhs, ast.Call) and not _is_foreign_loader(rhs):
                        ch = attr_chain(rhs.func)
                        if ch and ch[0] in ("self", "cls") and len(ch) == 2 and ch[1] in method_returns:
                            merge_field(attr, method_returns[ch[1]])
                        elif ch and len(ch) == 1 and ch[0] not in init_locals and ch[0] not in param_names and fn_returns and ch[0] in fn_returns:
                            merge_field(attr, fn_returns[ch[0]])
                        elif ch and ch[0] not in ("self", "cls") and ch[0] not in init_locals and ch[0] not in param_names:
                            merge_field(attr, ch)
                        else:
                            merge_field(attr, UNTYPED_FIELD)
                    else:
                        merge_field(attr, UNTYPED_FIELD)

    for attr in non_init_written:
        if attr not in fields:
            fields[attr] = UNTYPED_FIELD

    for attr in cf_written_in_init:
        if attr not in fields:
            fields[attr] = UNTYPED_FIELD

    # Collisions: if a class defines both a regular method and an instance field with the same name
    for coll in set(method_names) & set(fields.keys()):
        fields[coll] = AMBIGUOUS_TYPE

    return {
        "fields": fields,
        "propertyNames": property_names,
        "methodNames": method_names,
    }


def _collect_fn_ann_chains(tree: ast.Module | None, extractor: Any) -> dict[str, tuple[str, ...]]:
    out: dict[str, tuple[str, ...]] = {}
    if tree is None:
        return out
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            tc = extractor(stmt.returns)
            if tc:
                out[stmt.name] = tc
        elif isinstance(stmt, ast.ClassDef):
            for item in stmt.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and not is_property_method(item):
                    tc = extractor(item.returns)
                    if tc:
                        out[f"{stmt.name}.{item.name}"] = tc
    return out


def collect_fn_return_chains(tree: ast.Module | None) -> dict[str, tuple[str, ...]]:
    """Collect explicit, unambiguous class return annotations for functions and methods in a module."""
    return _collect_fn_ann_chains(tree, extract_type_chain)


def collect_fn_container_elem_chains(tree: ast.Module | None) -> dict[str, tuple[str, ...]]:
    """Collect explicit homogeneous container element return annotations (e.g. -> list[T])."""
    return _collect_fn_ann_chains(tree, extract_container_elem_chain)


def _target_names(target: ast.AST) -> set[str]:
    names: set[str] = set()
    for sub in ast.walk(target):
        if isinstance(sub, ast.Name):
            names.add(sub.id)
    return names


def has_store_target(nodes: list[ast.stmt] | ast.AST, name: str) -> bool:
    """Return True if any non-nested statement/expr assigns, deletes, or binds `name`."""
    items = nodes if isinstance(nodes, list) else [nodes]
    for root in items:
        for sub in ast.walk(root):
            if sub is not root and isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            if isinstance(sub, ast.Name) and sub.id == name and isinstance(sub.ctx, (ast.Store, ast.Del)):
                return True
            if isinstance(sub, ast.ExceptHandler) and sub.name == name:
                return True
    return False


def walk_calls_with_var_types(
    node: ast.AST,
    var_types: dict[str, Any],
) -> list[tuple[ast.Call, dict[str, Any]]]:
    """Collect (ast.Call, scoped_var_types) in source order, binding safe homogeneous comprehension targets."""
    calls: list[tuple[ast.Call, dict[str, Any]]] = []

    def visit(n: ast.AST, vt: dict[str, Any]) -> None:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return
        if isinstance(n, ast.Lambda):
            # Defaults run now. The body runs only when the lambda is called.
            for default in (*n.args.defaults, *n.args.kw_defaults):
                if default is not None:
                    visit(default, vt)
            return
        if isinstance(n, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            comp_vt = dict(vt)
            walrus_names = {
                sub.target.id for sub in ast.walk(n)
                if isinstance(sub, ast.NamedExpr) and isinstance(sub.target, ast.Name)
            }
            for idx, gen in enumerate(n.generators):
                src_vt = vt if idx == 0 else comp_vt
                visit(gen.iter, src_vt)
                if isinstance(gen.target, ast.Name) and gen.target.id not in walrus_names:
                    iter_type = src_vt.get(gen.iter.id) if isinstance(gen.iter, ast.Name) else None
                    if isinstance(iter_type, tuple) and len(iter_type) == 2 and iter_type[0] == "elem":
                        comp_vt[gen.target.id] = iter_type[1]
                    else:
                        comp_vt.pop(gen.target.id, None)
                else:
                    for nm in _target_names(gen.target):
                        comp_vt.pop(nm, None)
                for cond in gen.ifs:
                    visit(cond, comp_vt)
            for nm in walrus_names:
                comp_vt.pop(nm, None)
            if isinstance(n, ast.DictComp):
                visit(n.key, comp_vt)
                visit(n.value, comp_vt)
            else:
                visit(n.elt, comp_vt)
            return
        if isinstance(n, ast.Call):
            for arg in n.args:
                visit(arg, vt)
            for kw in n.keywords:
                visit(kw.value, vt)
            if isinstance(n.func, ast.Lambda):
                visit(n.func, vt)
                a = n.func.args
                params = {p.arg for p in (*a.posonlyargs, *a.args, *a.kwonlyargs, a.vararg, a.kwarg) if p}
                visit(n.func.body, {k: v for k, v in vt.items() if k not in params})
            elif isinstance(n.func, ast.Call):
                visit(n.func, vt)
            elif isinstance(n.func, ast.Attribute):
                visit(n.func.value, vt)
            elif isinstance(n.func, ast.Subscript):
                visit(n.func.value, vt)
                visit(n.func.slice, vt)
            calls.append((n, vt))
            return
        for child in ast.iter_child_nodes(n):
            visit(child, vt)

    visit(node, var_types)
    calls.sort(key=lambda item: (getattr(item[0], "lineno", 1), getattr(item[0], "col_offset", 0)))
    return calls


def merge_var_type_maps(base: dict[str, tuple[str, ...] | str], branch_maps: list[dict[str, tuple[str, ...] | str]]) -> dict[str, tuple[str, ...] | str]:
    merged = dict(base)
    all_keys: set[str] = set()
    for bm in branch_maps:
        all_keys.update(bm.keys())
    for k in all_keys:
        vals = {bm[k] for bm in branch_maps if k in bm}
        if k in base:
            vals.add(base[k])
        if len(vals) == 1:
            merged[k] = next(iter(vals))
        elif len(vals) > 1:
            merged[k] = AMBIGUOUS_TYPE
    return merged


def utf8_offset_to_utf16_col1(line_text: str | None, utf8_col_offset: int) -> int:
    """Convert a 0-based UTF-8 byte offset on `line_text` into a 1-based UTF-16 column."""
    if not line_text or utf8_col_offset <= 0:
        return 1
    prefix = line_text.encode("utf-8")[:utf8_col_offset].decode("utf-8", errors="replace")
    return len(prefix.encode("utf-16-le")) // 2 + 1


def extract_def_selection(
    node: ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef,
    source_lines: list[str] | None,
) -> tuple[int, int]:
    """
    Return exact 1-based (selectionLine, selectionColumn) in UTF-16 code units
    for a Python def, async def, or class identifier token.
    """
    lineno = getattr(node, "lineno", 1) or 1
    col_offset = getattr(node, "col_offset", 0) or 0
    if isinstance(node, ast.AsyncFunctionDef):
        pattern = r"async\s+def\s+(\w+)"
        fallback_delta = 10
    elif isinstance(node, ast.FunctionDef):
        pattern = r"def\s+(\w+)"
        fallback_delta = 4
    else:
        pattern = r"class\s+(\w+)"
        fallback_delta = 6

    if source_lines and 1 <= lineno <= len(source_lines):
        line_str = source_lines[lineno - 1]
        prefix_str = line_str.encode("utf-8")[:col_offset].decode("utf-8", errors="replace")
        char_offset = len(prefix_str)
        tail = line_str[char_offset:]
        m = re.match(pattern, tail)
        if m:
            ident_char_idx = char_offset + m.start(1)
            sel_col = len(line_str[:ident_char_idx].encode("utf-16-le")) // 2 + 1
            return lineno, sel_col
        try:
            slice_lines = source_lines[lineno - 1 : min(len(source_lines), lineno + 6)]
            if slice_lines:
                first = slice_lines[0]
                slice_lines = [(" " * char_offset) + first[char_offset:]] + slice_lines[1:]
                idx = 0

                def _readline() -> str:
                    nonlocal idx
                    if idx < len(slice_lines):
                        s = slice_lines[idx] + "\n"
                        idx += 1
                        return s
                    return ""

                saw_kw = False
                for tok in tokenize.generate_tokens(_readline):
                    if tok.type in (tokenize.NL, tokenize.NEWLINE, tokenize.COMMENT, tokenize.INDENT, tokenize.DEDENT):
                        continue
                    if tok.type == tokenize.NAME and tok.string in ("def", "class"):
                        saw_kw = True
                        continue
                    if saw_kw and tok.type == tokenize.NAME:
                        t_line = lineno + tok.start[0] - 1
                        t_col_chars = tok.start[1]
                        t_line_str = source_lines[t_line - 1] if 1 <= t_line <= len(source_lines) else ""
                        sel_col = len(t_line_str[:t_col_chars].encode("utf-16-le")) // 2 + 1
                        return t_line, sel_col
                    if tok.type == tokenize.NAME and tok.string == "async":
                        continue
                    break
        except Exception:
            pass
        return lineno, len(prefix_str.encode("utf-16-le")) // 2 + 1 + fallback_delta

    return lineno, col_offset + 1 + fallback_delta


def _handler_catches_import_error(handler: ast.ExceptHandler) -> bool:
    """Return True if an ExceptHandler catches ImportError or ModuleNotFoundError."""
    if handler.type is None:
        return True
    targets: tuple[ast.expr, ...] = (
        tuple(handler.type.elts) if isinstance(handler.type, ast.Tuple) else (handler.type,)
    )
    for item in targets:
        ch = attr_chain(item)
        if ch and ch[-1] in ("ImportError", "ModuleNotFoundError"):
            return True
    return False


def _is_none_fallback_stmt(stmt: ast.stmt, imported_names: set[str]) -> bool:
    """Allow only harmless fallback statements (pass, raise, constant flags, `name = None`)."""
    if isinstance(stmt, (ast.Pass, ast.Raise)):
        return True
    if isinstance(stmt, ast.Assign):
        val = stmt.value
        for tgt in stmt.targets:
            if not isinstance(tgt, ast.Name):
                return False
            if tgt.id in imported_names:
                if not (isinstance(val, ast.Constant) and val.value is None):
                    return False
            else:
                if not isinstance(val, ast.Constant):
                    return False
        return True
    if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
        val = stmt.value
        if stmt.target.id in imported_names:
            return isinstance(val, ast.Constant) and val.value is None
        return val is None or isinstance(val, ast.Constant)
    return False


def extract_optional_import_try(stmt: ast.AST) -> tuple[list[ast.Import | ast.ImportFrom], set[str]]:
    """
    Recognize an unambiguous optional import guard:
        try: import mod ... except ImportError: mod = None
    Returns (import_stmts, fallback_none_names). Rejects guards that import an alternate module.
    """
    try_cls = tuple(c for c in (ast.Try, getattr(ast, "TryStar", None)) if isinstance(c, type))
    if not isinstance(stmt, try_cls):
        return [], set()
    if not stmt.handlers or not all(_handler_catches_import_error(h) for h in stmt.handlers):
        return [], set()
    imp_stmts: list[ast.Import | ast.ImportFrom] = []
    imported_names: set[str] = set()
    for b in stmt.body:
        if isinstance(b, ast.Import):
            imp_stmts.append(b)
            for al in b.names:
                imported_names.add(al.asname or al.name.split(".")[0])
        elif isinstance(b, ast.ImportFrom):
            imp_stmts.append(b)
            for al in b.names:
                if al.name != "*":
                    imported_names.add(al.asname or al.name)
        else:
            # Disallow complex control flow mixing imports with runtime assignments
            for sub in ast.walk(b):
                if isinstance(sub, (ast.Import, ast.ImportFrom)):
                    return [], set()
    if not imp_stmts or not imported_names:
        return [], set()
    for h in stmt.handlers:
        for hb in h.body:
            if not _is_none_fallback_stmt(hb, imported_names):
                return [], set()
    for ob in stmt.orelse:
        for sub in ast.walk(ob):
            if isinstance(sub, (ast.Import, ast.ImportFrom)):
                return [], set()
            if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Store) and sub.id in imported_names:
                return [], set()
    return imp_stmts, imported_names


def _collect_fn_returns_and_locals(
    fn_node: ast.FunctionDef | ast.AsyncFunctionDef,
    mod_bindings: dict[str, dict[str, Any]],
) -> tuple[dict[str, dict[str, Any]], list[tuple[str, ast.expr]], list[ast.expr], set[str]] | None:
    """Inspect a function/method body for unambiguous straight-line bindings/aliases and its Return nodes."""
    local_binds: dict[str, dict[str, Any]] = dict(mod_bindings)
    alias_assigns: list[tuple[str, ast.expr]] = []
    ambiguous: set[str] = set()
    write_counts: dict[str, int] = {}
    returns: list[ast.expr] = []

    def mark_writes(stmts: list[ast.stmt], in_cf: bool) -> None:
        for bstmt in stmts:
            if isinstance(bstmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                write_counts[bstmt.name] = write_counts.get(bstmt.name, 0) + 1
                ambiguous.add(bstmt.name)
                continue
            if isinstance(bstmt, (ast.Import, ast.ImportFrom)):
                for al in bstmt.names:
                    if al.name == "*":
                        continue
                    ln = al.asname or (al.name.split(".")[0] if isinstance(bstmt, ast.Import) else al.name)
                    write_counts[ln] = write_counts.get(ln, 0) + 1
                    if in_cf:
                        ambiguous.add(ln)
                continue
            if isinstance(bstmt, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try)) or (
                hasattr(ast, "TryStar") and isinstance(bstmt, ast.TryStar)
            ) or (hasattr(ast, "Match") and isinstance(bstmt, ast.Match)):
                for sub in ast.walk(bstmt):
                    if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                        continue
                    if isinstance(sub, ast.Return):
                        if sub.value is None:
                            returns.clear()
                            raise StopIteration()
                        returns.append(sub.value)
                    elif isinstance(sub, (ast.Import, ast.ImportFrom)):
                        for al in sub.names:
                            if al.name != "*":
                                ln = al.asname or (al.name.split(".")[0] if isinstance(sub, ast.Import) else al.name)
                                ambiguous.add(ln)
                    elif isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Store):
                        ambiguous.add(sub.id)
                continue
            if isinstance(bstmt, ast.Return):
                if bstmt.value is None:
                    returns.clear()
                    raise StopIteration()
                returns.append(bstmt.value)
                continue
            if isinstance(bstmt, ast.Assign) and len(bstmt.targets) == 1 and isinstance(bstmt.targets[0], ast.Name):
                tname = bstmt.targets[0].id
                write_counts[tname] = write_counts.get(tname, 0) + 1
                alias_assigns.append((tname, bstmt.value))
            elif isinstance(bstmt, ast.AnnAssign) and isinstance(bstmt.target, ast.Name) and bstmt.value is not None:
                tname = bstmt.target.id
                write_counts[tname] = write_counts.get(tname, 0) + 1
                alias_assigns.append((tname, bstmt.value))
            else:
                for sub in ast.walk(bstmt):
                    if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Store):
                        ambiguous.add(sub.id)

    try:
        mark_writes(fn_node.body, False)
    except StopIteration:
        return None
    if not returns:
        return None
    for nm, cnt in write_counts.items():
        if cnt > 1:
            ambiguous.add(nm)
    return local_binds, alias_assigns, returns, ambiguous


def collect_module_binding_returns(
    tree: ast.Module | None,
    mod_bindings: dict[str, dict[str, Any]],
    cls_self_bindings: dict[str, dict[str, dict[str, Any]]] | None = None,
) -> dict[str, dict[str, Any]]:
    """
    Propagate unambiguous module/symbol bindings returned by pure helper functions and methods
    (including optional-import guards, straight-line aliases, self.<attr>, and nested helper calls).
    Returns mapping of `"fn_name"` / `"ClsName.method_name"` -> binding dict. Cycles/ambiguity stay unresolved.
    """
    if tree is None or not mod_bindings:
        return {}
    cls_self_bindings = cls_self_bindings or {}
    candidates: list[tuple[str, str | None, ast.FunctionDef | ast.AsyncFunctionDef]] = []
    for st in tree.body:
        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
            candidates.append((st.name, None, st))
        elif isinstance(st, ast.ClassDef):
            for item in st.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    candidates.append((f"{st.name}.{item.name}", st.name, item))

    resolved_map: dict[str, dict[str, Any]] = {}

    def resolve_expr(
        expr: ast.AST | None,
        owner_cls: str | None,
        local_binds: dict[str, dict[str, Any]],
        ambiguous: set[str],
        self_key: str,
    ) -> dict[str, Any] | None:
        if isinstance(expr, ast.Name):
            if expr.id in ambiguous:
                return None
            return local_binds.get(expr.id)
        if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name) and expr.value.id == "self" and owner_cls:
            return cls_self_bindings.get(owner_cls, {}).get(expr.attr)
        if isinstance(expr, ast.Call):
            if isinstance(expr.func, ast.Name):
                cname = expr.func.id
                if cname != self_key and cname not in ambiguous and cname not in local_binds:
                    return resolved_map.get(cname)
            elif (
                isinstance(expr.func, ast.Attribute)
                and isinstance(expr.func.value, ast.Name)
                and expr.func.value.id in ("self", "cls")
                and owner_cls
            ):
                mkey = f"{owner_cls}.{expr.func.attr}"
                if mkey != self_key:
                    return resolved_map.get(mkey)
        return None

    # Bounded propagation (up to 4 hops for helper chains; naturally cycle-safe)
    parsed_fns: list[tuple[str, str | None, dict[str, dict[str, Any]], list[tuple[str, ast.expr]], list[ast.expr], set[str]]] = []
    for key, owner_cls, fn_node in candidates:
        info = _collect_fn_returns_and_locals(fn_node, mod_bindings)
        if info is not None:
            parsed_fns.append((key, owner_cls, *info))

    for _ in range(4):
        changed = False
        for key, owner_cls, base_binds, alias_assigns, returns, ambiguous in parsed_fns:
            if key in resolved_map:
                continue
            local_binds = dict(base_binds)
            for tname, rhs in alias_assigns:
                if tname in ambiguous:
                    local_binds.pop(tname, None)
                    continue
                b = resolve_expr(rhs, owner_cls, local_binds, ambiguous, key)
                if b is not None:
                    local_binds[tname] = b
                else:
                    ambiguous.add(tname)
                    local_binds.pop(tname, None)
            ret_recs: list[dict[str, Any]] = []
            ok = True
            for r in returns:
                rb = resolve_expr(r, owner_cls, local_binds, ambiguous, key)
                if rb is None:
                    ok = False
                    break
                ret_recs.append(rb)
            if ok and ret_recs and all(rec["id"] == ret_recs[0]["id"] for rec in ret_recs):
                resolved_map[key] = ret_recs[0]
                changed = True
        if not changed:
            break
    return resolved_map
