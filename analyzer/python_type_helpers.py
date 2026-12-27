#!/usr/bin/env python3
"""
Shared conservative Python static type & field helpers for CircuitLens.

Extracts provable class field types, @property markers, return annotations,
and branch/shadowing-safe local receiver types without guessing on collisions,
shadowing, dynamic expressions, or ambiguous control-flow merges.
"""

from __future__ import annotations

import ast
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


def collect_fn_return_chains(tree: ast.Module | None) -> dict[str, tuple[str, ...]]:
    """Collect explicit, unambiguous class return annotations for functions and methods in a module."""
    out: dict[str, tuple[str, ...]] = {}
    if tree is None:
        return out
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            tc = extract_type_chain(stmt.returns)
            if tc:
                out[stmt.name] = tc
        elif isinstance(stmt, ast.ClassDef):
            for item in stmt.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and not is_property_method(item):
                    tc = extract_type_chain(item.returns)
                    if tc:
                        out[f"{stmt.name}.{item.name}"] = tc
    return out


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
