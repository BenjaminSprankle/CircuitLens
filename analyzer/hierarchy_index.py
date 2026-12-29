#!/usr/bin/env python3
"""
Compact Call-Path & Hierarchy Indexer for CircuitLens.

Extracts lightweight, AST-free per-file symbol and call-site summaries in a single
pass so AST trees can be released immediately, then resolves cross-file aliases,
re-exports, local nested functions, class methods, and conditional call sites
without eager tree materialization.
"""

from __future__ import annotations

import ast
import builtins
from collections import defaultdict
from typing import Any

from python_type_helpers import (
    AMBIGUOUS_TYPE as _HELPER_AMBIGUOUS_TYPE,
    UNTYPED_FIELD,
    attr_chain as _attr_chain_tuple,
    clip_text as _clip,
    collect_class_field_info,
    collect_fn_container_elem_chains,
    collect_fn_return_chains,
    extract_container_elem_chain,
    extract_def_selection,
    extract_type_chain,
    has_store_target,
    is_property_method,
    unparse_clip as _unparse_clip,
    utf8_offset_to_utf16_col1,
    walk_calls_with_var_types,
)

BUILTINS_SET = set(dir(builtins)) | {"super"}
TRIVIAL_BUILTINS = {
    "abs", "all", "any", "ascii", "bin", "bool", "breakpoint", "bytearray", "bytes",
    "callable", "chr", "classmethod", "complex", "dict", "dir", "divmod", "enumerate",
    "filter", "float", "format", "frozenset", "globals", "hasattr", "hash", "hex",
    "id", "input", "int", "isinstance", "issubclass", "iter", "len", "list", "locals",
    "map", "max", "memoryview", "min", "next", "object", "oct", "open", "ord", "pow",
    "print", "property", "range", "repr", "reversed", "round", "set", "slice", "sorted",
    "staticmethod", "str", "sum", "super", "tuple", "type", "vars", "zip",
    "BaseException", "Exception", "ValueError", "TypeError", "KeyError", "IndexError",
    "AttributeError", "RuntimeError", "OSError", "FileNotFoundError", "StopIteration",
    "NotImplementedError", "AssertionError",
}
COMMON_VALUE_METHODS = {
    "append", "extend", "insert", "pop", "remove", "clear", "copy", "count", "index",
    "sort", "reverse", "get", "items", "keys", "values", "update", "setdefault",
    "strip", "lstrip", "rstrip", "split", "rsplit", "join", "replace", "lower",
    "upper", "title", "startswith", "endswith", "format", "encode", "decode",
    "add", "discard", "union", "intersection", "difference", "read", "write",
    "readline", "readlines", "close", "seek", "flush", "splitlines", "isdigit",
    "isalpha", "isalnum", "isspace",
}
DYNAMIC_CALL_NAMES = {"getattr", "setattr", "delattr", "__import__", "eval", "exec"}
DYNAMIC_MODULE_CALLS = {("importlib", "import_module"), ("importlib", "reload")}

AMBIGUOUS_TYPE = "__AMBIGUOUS__"

MAX_SCALABLE_DEFS = 500000
MAX_SCALABLE_WS_EDGES = 250000
MAX_STEPS_PER_DEF = 80
MAX_REEXPORT_HOPS = 8


def _unparse(node: ast.AST | None, limit: int = 64) -> str:
    return _unparse_clip(node, limit)


def _attr_chain(node: ast.AST | None) -> list[str] | None:
    ch = _attr_chain_tuple(node)
    return list(ch) if ch else None


def _is_main_guard(stmt: ast.If) -> bool:
    test = stmt.test
    if (
        isinstance(test, ast.Compare)
        and len(test.ops) == 1
        and isinstance(test.ops[0], ast.Eq)
        and len(test.comparators) == 1
    ):
        left, right = test.left, test.comparators[0]
        if isinstance(left, ast.Name) and left.id == "__name__" and isinstance(right, ast.Constant) and right.value == "__main__":
            return True
        if isinstance(right, ast.Name) and right.id == "__name__" and isinstance(left, ast.Constant) and left.value == "__main__":
            return True
    return False


def _is_type_checking_guard(stmt: ast.If) -> bool:
    test = stmt.test
    if isinstance(test, ast.Name) and test.id == "TYPE_CHECKING":
        return True
    if isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING":
        return True
    return False


def _first_doc(node: ast.AST) -> str:
    if not isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
        return ""
    doc = ast.get_docstring(node)
    if not doc:
        return ""
    for line in doc.splitlines():
        s = line.strip()
        if s:
            return _clip(s, 110)
    return ""


def _collect_local_vars(node: ast.AST) -> set[str]:
    names: set[str] = set()
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        for a in node.args.posonlyargs + node.args.args + node.args.kwonlyargs:
            names.add(a.arg)
        if node.args.vararg:
            names.add(node.args.vararg.arg)
        if node.args.kwarg:
            names.add(node.args.kwarg.arg)

    include_defs = not isinstance(node, ast.Module)

    def walk_non_nested(stmts: list[ast.stmt]) -> None:
        for st in stmts:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                if include_defs:
                    names.add(st.name)
                continue
            for sub in ast.walk(st):
                if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and sub is not st:
                    continue
                if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Store):
                    names.add(sub.id)
                elif isinstance(sub, ast.ExceptHandler) and sub.name:
                    names.add(sub.name)

    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Module)):
        walk_non_nested(node.body)
    elif isinstance(node, list):
        walk_non_nested(node)
    return names


def _merge_var_types(base: dict[str, str], branch_maps: list[dict[str, str]]) -> dict[str, str]:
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


def _build_raw_call_record(
    call: ast.Call,
    *,
    rel: str,
    owner_class: str,
    local_vars: set[str],
    nested_defs: dict[str, str],
    var_types: dict[str, Any],
    top_functions: dict[str, Any],
    top_classes: dict[str, Any],
    bindings: dict[str, Any],
    class_fields: dict[str, Any] | None = None,
    source_lines: list[str] | None = None,
) -> dict[str, Any] | None:
    line = getattr(call, "lineno", 1)
    raw_col = getattr(call, "col_offset", 0) or 0
    col = utf8_offset_to_utf16_col1(source_lines[line - 1], raw_col) if source_lines and 1 <= line <= len(source_lines) else raw_col + 1
    func = call.func

    if isinstance(func, (ast.Subscript, ast.Call, ast.Lambda)):
        expr = _unparse(func, 42) or "dynamic"
        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": f"{expr}()",
            "resolution": "dynamic",
            "detail": f"Dynamic runtime call '{expr}()'",
        }

    chain = _attr_chain(func)
    if not chain:
        if (
            isinstance(func, ast.Attribute)
            and isinstance(func.value, ast.Call)
            and isinstance(func.value.func, ast.Name)
            and func.value.func.id == "super"
            and owner_class
        ):
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": f"super().{func.attr}",
                "resolution": "super_call",
                "ownerClass": owner_class,
                "attr": func.attr,
            }
        expr = _unparse(func, 42) or "call"
        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": f"{expr}()",
            "resolution": "dynamic",
            "detail": f"Dynamic call '{expr}()'",
        }

    root = chain[0]
    full = ".".join(chain)

    if (len(chain) == 1 and root in DYNAMIC_CALL_NAMES) or (
        len(chain) >= 2 and (root, chain[1]) in DYNAMIC_MODULE_CALLS
    ):
        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": f"{full}()",
            "resolution": "dynamic",
            "detail": f"Dynamic runtime dispatch via {full}()",
        }

    if len(chain) == 1:
        if root in nested_defs:
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": f"{root}()",
                "resolution": "local_def",
                "targetDefId": nested_defs[root],
                "targetFile": rel,
            }
        if root in local_vars:
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": f"{root}()",
                "resolution": "dynamic",
                "detail": f"Callback/local callable '{root}' resolved at runtime",
            }
        if root in top_functions:
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": f"{root}()",
                "resolution": "local_def",
                "targetDefId": top_functions[root]["id"],
                "targetFile": rel,
            }
        if root in top_classes:
            cls = top_classes[root]
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": f"{root}()",
                "resolution": "local_class",
                "targetFile": rel,
                "className": root,
                "classDefId": cls["id"],
            }
        if root in bindings:
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": f"{root}()",
                "resolution": "binding_call",
                "bindingName": root,
                "bindingId": bindings[root].get("id"),
                "chain": [root],
            }
        if root in TRIVIAL_BUILTINS:
            return None
        if root in BUILTINS_SET:
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": f"{root}()",
                "resolution": "external",
                "detail": f"Python builtin {root}()",
            }
        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": f"{root}()",
            "resolution": "unresolved",
            "detail": f"Unresolved identifier '{root}'",
        }

    # Dotted attribute call: root.attr(...)
    if root in ("self", "cls") and owner_class:
        if len(chain) == 2:
            cinfo = (class_fields or {}).get(owner_class)
            if cinfo and chain[1] in cinfo.get("propertyNames", ()):
                return {
                    "kind": "call",
                    "line": line,
                    "column": col,
                    "label": f"{full}()",
                    "resolution": "unresolved",
                    "detail": f"'{chain[1]}' on '{owner_class}' is a @property, not a callable method",
                }
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": full,
                "resolution": "self_method",
                "ownerClass": owner_class,
                "methodName": chain[1],
                "chain": chain,
            }
        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": full,
            "resolution": "nested_field_call",
            "rootKind": "self",
            "ownerClass": owner_class,
            "chain": chain,
        }
    if root in var_types:
        vtype = var_types[root]
        if isinstance(vtype, tuple) and len(vtype) == 2 and vtype[0] == "elem":
            if chain[-1] in COMMON_VALUE_METHODS:
                return None
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": f"{full}()",
                "resolution": "unresolved",
                "detail": f"Instance/local method call '{full}()' cannot be safely typed statically",
            }
        if vtype == AMBIGUOUS_TYPE:
            if chain[-1] in COMMON_VALUE_METHODS:
                return None
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": f"{full}()",
                "resolution": "unresolved",
                "detail": f"Ambiguous receiver type for '{root}' across branches; target not guessed",
            }
        if len(chain) == 2:
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": full,
                "resolution": "typed_method",
                "typeExpr": vtype,
                "typeName": vtype[-1] if isinstance(vtype, (tuple, list)) and len(vtype) >= 1 else str(vtype),
                "methodName": chain[1],
                "chain": chain,
            }
        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": full,
            "resolution": "nested_field_call",
            "rootKind": "typed",
            "typeExpr": vtype,
            "chain": chain,
        }
    if root in local_vars:
        if chain[-1] in COMMON_VALUE_METHODS:
            return None
        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": f"{full}()",
            "resolution": "unresolved",
            "detail": f"Instance/local method call '{full}()' cannot be safely typed statically",
        }
    if root in top_classes:
        if len(chain) == 2:
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": full,
                "resolution": "class_method",
                "targetFile": rel,
                "className": root,
                "methodName": chain[1],
            }
        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": full,
            "resolution": "nested_field_call",
            "rootKind": "class",
            "typeExpr": ("type", root),
            "chain": chain,
        }
    if root in bindings:
        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": full,
            "resolution": "binding_attr_call",
            "bindingName": root,
            "bindingId": bindings[root].get("id"),
            "chain": chain,
        }
    return {
        "kind": "call",
        "line": line,
        "column": col,
        "label": f"{full}()",
        "resolution": "unresolved",
        "detail": f"Unresolved attribute call '{full}()'",
    }


def _extract_steps_from_stmts(
    stmts: list[ast.stmt],
    *,
    rel: str,
    owner_class: str,
    parent_qual: str,
    parent_def_id: str,
    local_vars: set[str],
    outer_nested: dict[str, str],
    initial_var_types: dict[str, Any],
    top_functions: dict[str, Any],
    top_classes: dict[str, Any],
    bindings: dict[str, Any],
    out_defs: list[dict[str, Any]],
    used_def_ids: set[str],
    class_fields: dict[str, Any] | None = None,
    fn_returns: dict[str, tuple[str, ...]] | None = None,
    fn_elem_returns: dict[str, tuple[str, ...]] | None = None,
    source_lines: list[str] | None = None,
    depth: int = 0,
) -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = []
    nested_defs = dict(outer_nested)
    var_types: dict[str, Any] = dict(initial_var_types)

    # Pre-register nested functions at this statement block level (preserving uniqueness)
    local_nested_nodes: dict[int, tuple[ast.FunctionDef | ast.AsyncFunctionDef, str]] = {}
    for st in stmts:
        if isinstance(st, (ast.Import, ast.ImportFrom)):
            if isinstance(st, ast.Import):
                for alias in st.names:
                    lname = alias.asname or alias.name.split(".")[0]
                    bindings[lname] = {
                        "id": f"imp:{rel}:{st.lineno}:{lname}",
                        "module": alias.name,
                        "localName": lname,
                        "line": st.lineno,
                    }
            else:
                base_m = st.module or ""
                for alias in st.names:
                    if alias.name == "*":
                        continue
                    lname = alias.asname or alias.name
                    bindings[lname] = {
                        "id": f"imp:{rel}:{st.lineno}:{lname}",
                        "module": ("." * st.level) + base_m,
                        "localName": lname,
                        "line": st.lineno,
                    }
            continue

        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
            qual = f"{parent_qual}.{st.name}" if parent_qual else st.name
            base_id = f"nested:{rel}:{qual}"
            nid = base_id if base_id not in used_def_ids else f"{base_id}@{st.lineno}"
            used_def_ids.add(nid)
            nested_defs[st.name] = nid
            local_nested_nodes[id(st)] = (st, nid)

    def add_calls_from_node(expr_or_stmt: ast.AST) -> None:
        for call, call_vt in walk_calls_with_var_types(expr_or_stmt, var_types):
            if len(steps) >= MAX_STEPS_PER_DEF:
                break
            rec = _build_raw_call_record(
                call,
                rel=rel,
                owner_class=owner_class,
                local_vars=local_vars,
                nested_defs=nested_defs,
                var_types=call_vt,
                top_functions=top_functions,
                top_classes=top_classes,
                bindings=bindings,
                class_fields=class_fields,
                source_lines=source_lines,
            )
            if rec is not None:
                steps.append(rec)

    def infer_rhs_type_expr(val: ast.AST | None) -> Any | None:
        if val is None:
            return None
        is_await = isinstance(val, ast.Await)
        inner = val.value if is_await else val
        if isinstance(inner, ast.Call):
            ch = _attr_chain(inner.func)
            if not ch:
                return None
            if ch[-1] in ("CDLL", "WinDLL", "OleDLL", "PyDLL", "LoadLibrary", "dlopen"):
                return None
            if len(ch) == 1:
                if ch[0] in local_vars or ch[0] in nested_defs:
                    return None
                if not is_await and ch[0] in top_classes:
                    return ("type", ch[0])
                if fn_returns and ch[0] in fn_returns:
                    return ("type",) + fn_returns[ch[0]]
                if ch[0] in bindings:
                    return ("ret_call" if is_await else "call_or_ctor", ch[0])
                return None
            if ch[0] in ("self", "cls") and owner_class:
                return ("ret_self", owner_class, *ch[1:])
            if ch[0] in var_types and var_types[ch[0]] != AMBIGUOUS_TYPE:
                return ("ret_var", var_types[ch[0]], *ch[1:])
            if ch[0] not in local_vars and ch[0] in bindings:
                return ("ret_bind" if is_await else "bind_call_or_ctor", *ch)
            return None
        if isinstance(inner, ast.Attribute) and not is_await:
            ch = _attr_chain(inner)
            if not ch or len(ch) < 2:
                return None
            if ch[0] in ("self", "cls") and owner_class:
                return ("field_self", owner_class, *ch[1:])
            if ch[0] in var_types and var_types[ch[0]] != AMBIGUOUS_TYPE:
                return ("field_var", var_types[ch[0]], *ch[1:])
        return None

    def assign_var_type(target_map: dict[str, Any], var_name: str, new_type: Any | None) -> None:
        if new_type is not None:
            prev = target_map.get(var_name)
            if prev is None:
                target_map[var_name] = new_type
            elif prev != new_type:
                target_map[var_name] = AMBIGUOUS_TYPE
        else:
            target_map[var_name] = AMBIGUOUS_TYPE

    def update_var_types_from_assign(stmt: ast.stmt) -> None:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            var_name = stmt.targets[0].id
            rhs_type = infer_rhs_type_expr(stmt.value)
            if (
                rhs_type is None
                and fn_elem_returns
                and isinstance(stmt.value, ast.Call)
                and isinstance(stmt.value.func, ast.Name)
                and stmt.value.func.id in fn_elem_returns
                and stmt.value.func.id not in local_vars
            ):
                rhs_type = ("elem", ("type",) + fn_elem_returns[stmt.value.func.id])
            assign_var_type(var_types, var_name, rhs_type)
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            var_name = stmt.target.id
            tc = extract_type_chain(stmt.annotation)
            ec = extract_container_elem_chain(stmt.annotation)
            if tc and tc[0] not in local_vars and (tc[0] in top_classes or tc[0] in bindings):
                assign_var_type(var_types, var_name, ("type",) + tc)
            elif ec and ec[0] not in local_vars and (ec[0] in top_classes or ec[0] in bindings):
                assign_var_type(var_types, var_name, ("elem", ("type",) + ec))
            else:
                var_types[var_name] = AMBIGUOUS_TYPE
        elif isinstance(stmt, ast.AugAssign) and isinstance(stmt.target, ast.Name):
            var_types[stmt.target.id] = AMBIGUOUS_TYPE

    for idx, st in enumerate(stmts):
        if (
            idx == 0
            and isinstance(st, ast.Expr)
            and isinstance(st.value, ast.Constant)
            and isinstance(st.value.value, str)
        ):
            continue

        if isinstance(st, (ast.Import, ast.ImportFrom)):
            if isinstance(st, ast.Import):
                for alias in st.names:
                    lname = alias.asname or alias.name.split(".")[0]
                    bindings[lname] = {
                        "id": f"imp:{rel}:{st.lineno}:{lname}",
                        "module": alias.name,
                        "localName": lname,
                        "line": st.lineno,
                    }
            else:
                base_m = st.module or ""
                for alias in st.names:
                    if alias.name == "*":
                        continue
                    lname = alias.asname or alias.name
                    bindings[lname] = {
                        "id": f"imp:{rel}:{st.lineno}:{lname}",
                        "module": ("." * st.level) + base_m,
                        "localName": lname,
                        "line": st.lineno,
                    }
            continue

        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if id(st) in local_nested_nodes and depth < 4:
                fn_node, nid = local_nested_nodes[id(st)]
                _extract_callable_def(
                    fn_node,
                    def_id=nid,
                    kind="nested_function",
                    qualname=f"{parent_qual}.{fn_node.name}" if parent_qual else fn_node.name,
                    owner_class=owner_class,
                    parent_id=parent_def_id,
                    rel=rel,
                    outer_nested=nested_defs,
                    outer_var_types=var_types,
                    top_functions=top_functions,
                    top_classes=top_classes,
                    bindings=bindings,
                    out_defs=out_defs,
                    used_def_ids=used_def_ids,
                    class_fields=class_fields,
                    fn_returns=fn_returns,
                    source_lines=source_lines,
                    depth=depth + 1,
                )
            continue

        if isinstance(st, ast.ClassDef):
            continue

        if isinstance(st, ast.If):
            if _is_type_checking_guard(st):
                continue
            # Unroll if / elif / else chain
            branches: list[dict[str, Any]] = []
            branch_vtypes: list[dict[str, Any]] = []
            cur_if: ast.If | None = st
            is_first = True
            while cur_if is not None:
                add_calls_from_node(cur_if.test)
                cond_txt = _unparse(cur_if.test, 46) or "condition"
                lbl = f"if {cond_txt}" if is_first else f"elif {cond_txt}"
                is_first = False
                b_steps = _extract_steps_from_stmts(
                    cur_if.body,
                    rel=rel,
                    owner_class=owner_class,
                    parent_qual=parent_qual,
                    parent_def_id=parent_def_id,
                    local_vars=local_vars,
                    outer_nested=nested_defs,
                    initial_var_types=var_types,
                    top_functions=top_functions,
                    top_classes=top_classes,
                    bindings=bindings,
                    out_defs=out_defs,
                    used_def_ids=used_def_ids,
                    class_fields=class_fields,
                    fn_returns=fn_returns,
                    fn_elem_returns=fn_elem_returns,
                    source_lines=source_lines,
                    depth=depth,
                )
                branches.append({
                    "label": lbl,
                    "line": cur_if.lineno,
                    "steps": b_steps,
                })
                # Track variable assignments inside branch for ambiguity detection
                bm = dict(var_types)
                for b_st in cur_if.body:
                    if isinstance(b_st, ast.Assign) and len(b_st.targets) == 1 and isinstance(b_st.targets[0], ast.Name):
                        assign_var_type(bm, b_st.targets[0].id, infer_rhs_type_expr(b_st.value))
                    elif isinstance(b_st, ast.AnnAssign) and isinstance(b_st.target, ast.Name):
                        tc = extract_type_chain(b_st.annotation)
                        assign_var_type(bm, b_st.target.id, ("type",) + tc if tc and tc[0] not in local_vars and (tc[0] in top_classes or tc[0] in bindings) else None)
                branch_vtypes.append(bm)

                if len(cur_if.orelse) == 1 and isinstance(cur_if.orelse[0], ast.If):
                    cur_if = cur_if.orelse[0]
                else:
                    if cur_if.orelse:
                        e_line = getattr(cur_if.orelse[0], "lineno", cur_if.lineno)
                        e_steps = _extract_steps_from_stmts(
                            cur_if.orelse,
                            rel=rel,
                            owner_class=owner_class,
                            parent_qual=parent_qual,
                            parent_def_id=parent_def_id,
                            local_vars=local_vars,
                            outer_nested=nested_defs,
                            initial_var_types=var_types,
                            top_functions=top_functions,
                            top_classes=top_classes,
                            bindings=bindings,
                            out_defs=out_defs,
                            used_def_ids=used_def_ids,
                            class_fields=class_fields,
                            fn_returns=fn_returns,
                            fn_elem_returns=fn_elem_returns,
                            source_lines=source_lines,
                            depth=depth,
                        )
                        branches.append({
                            "label": "else",
                            "line": e_line,
                            "steps": e_steps,
                        })
                        em = dict(var_types)
                        for b_st in cur_if.orelse:
                            if isinstance(b_st, ast.Assign) and len(b_st.targets) == 1 and isinstance(b_st.targets[0], ast.Name):
                                assign_var_type(em, b_st.targets[0].id, infer_rhs_type_expr(b_st.value))
                            elif isinstance(b_st, ast.AnnAssign) and isinstance(b_st.target, ast.Name):
                                tc = extract_type_chain(b_st.annotation)
                                assign_var_type(em, b_st.target.id, ("type",) + tc if tc and tc[0] not in local_vars and (tc[0] in top_classes or tc[0] in bindings) else None)
                        branch_vtypes.append(em)
                    cur_if = None

            if branch_vtypes:
                var_types = _merge_var_types(var_types, branch_vtypes)
            if any(b["steps"] for b in branches) and len(steps) < MAX_STEPS_PER_DEF:
                steps.append({
                    "kind": "branch",
                    "branchKind": "if",
                    "line": st.lineno,
                    "label": branches[0]["label"],
                    "branches": branches,
                })
            continue

        if isinstance(st, ast.Try) or (hasattr(ast, "TryStar") and isinstance(st, ast.TryStar)):
            t_branches: list[dict[str, Any]] = []
            branch_vts: list[dict[str, Any]] = []
            body_steps = _extract_steps_from_stmts(
                st.body,
                rel=rel,
                owner_class=owner_class,
                parent_qual=parent_qual,
                parent_def_id=parent_def_id,
                local_vars=local_vars,
                outer_nested=nested_defs,
                initial_var_types=var_types,
                top_functions=top_functions,
                top_classes=top_classes,
                bindings=bindings,
                out_defs=out_defs,
                used_def_ids=used_def_ids,
                class_fields=class_fields,
                fn_returns=fn_returns,
                fn_elem_returns=fn_elem_returns,
                source_lines=source_lines,
                depth=depth,
            )
            t_branches.append({"label": "try", "line": st.lineno, "steps": body_steps})
            for h in st.handlers:
                htype = _unparse(h.type, 36) if h.type else ""
                hlbl = f"except {htype}" if htype else "except"
                h_steps = _extract_steps_from_stmts(
                    h.body,
                    rel=rel,
                    owner_class=owner_class,
                    parent_qual=parent_qual,
                    parent_def_id=parent_def_id,
                    local_vars=local_vars,
                    outer_nested=nested_defs,
                    initial_var_types=var_types,
                    top_functions=top_functions,
                    top_classes=top_classes,
                    bindings=bindings,
                    out_defs=out_defs,
                    used_def_ids=used_def_ids,
                    class_fields=class_fields,
                    fn_returns=fn_returns,
                    fn_elem_returns=fn_elem_returns,
                    source_lines=source_lines,
                    depth=depth,
                )
                t_branches.append({"label": hlbl, "line": h.lineno, "steps": h_steps})
            if st.orelse:
                o_steps = _extract_steps_from_stmts(
                    st.orelse,
                    rel=rel,
                    owner_class=owner_class,
                    parent_qual=parent_qual,
                    parent_def_id=parent_def_id,
                    local_vars=local_vars,
                    outer_nested=nested_defs,
                    initial_var_types=var_types,
                    top_functions=top_functions,
                    top_classes=top_classes,
                    bindings=bindings,
                    out_defs=out_defs,
                    used_def_ids=used_def_ids,
                    class_fields=class_fields,
                    fn_returns=fn_returns,
                    fn_elem_returns=fn_elem_returns,
                    source_lines=source_lines,
                    depth=depth,
                )
                t_branches.append({"label": "else", "line": st.orelse[0].lineno, "steps": o_steps})
            if st.finalbody:
                f_steps = _extract_steps_from_stmts(
                    st.finalbody,
                    rel=rel,
                    owner_class=owner_class,
                    parent_qual=parent_qual,
                    parent_def_id=parent_def_id,
                    local_vars=local_vars,
                    outer_nested=nested_defs,
                    initial_var_types=var_types,
                    top_functions=top_functions,
                    top_classes=top_classes,
                    bindings=bindings,
                    out_defs=out_defs,
                    used_def_ids=used_def_ids,
                    class_fields=class_fields,
                    fn_returns=fn_returns,
                    fn_elem_returns=fn_elem_returns,
                    source_lines=source_lines,
                    depth=depth,
                )
                t_branches.append({"label": "finally", "line": st.finalbody[0].lineno, "steps": f_steps})
            # Mark any variables assigned inside try/except as ambiguous if reassigned across arms
            for sub in ast.walk(st):
                if isinstance(sub, ast.Assign):
                    for t in sub.targets:
                        if isinstance(t, ast.Name) and t.id in var_types:
                            var_types[t.id] = AMBIGUOUS_TYPE
            if any(b["steps"] for b in t_branches) and len(steps) < MAX_STEPS_PER_DEF:
                steps.append({
                    "kind": "branch",
                    "branchKind": "try",
                    "line": st.lineno,
                    "label": "try / except",
                    "branches": t_branches,
                })
            continue

        if hasattr(ast, "Match") and isinstance(st, ast.Match):
            add_calls_from_node(st.subject)
            m_branches: list[dict[str, Any]] = []
            for mc in st.cases:
                pat = _unparse(mc.pattern, 36) or "_"
                c_steps = _extract_steps_from_stmts(
                    mc.body,
                    rel=rel,
                    owner_class=owner_class,
                    parent_qual=parent_qual,
                    parent_def_id=parent_def_id,
                    local_vars=local_vars,
                    outer_nested=nested_defs,
                    initial_var_types=var_types,
                    top_functions=top_functions,
                    top_classes=top_classes,
                    bindings=bindings,
                    out_defs=out_defs,
                    used_def_ids=used_def_ids,
                    class_fields=class_fields,
                    fn_returns=fn_returns,
                    fn_elem_returns=fn_elem_returns,
                    source_lines=source_lines,
                    depth=depth,
                )
                c_line = mc.body[0].lineno if mc.body else st.lineno
                m_branches.append({"label": f"case {pat}", "line": c_line, "steps": c_steps})
            for sub in ast.walk(st):
                if isinstance(sub, ast.Assign):
                    for t in sub.targets:
                        if isinstance(t, ast.Name) and t.id in var_types:
                            var_types[t.id] = AMBIGUOUS_TYPE
            if any(b["steps"] for b in m_branches) and len(steps) < MAX_STEPS_PER_DEF:
                steps.append({
                    "kind": "branch",
                    "branchKind": "match",
                    "line": st.lineno,
                    "label": f"match {_unparse(st.subject, 36)}",
                    "branches": m_branches,
                })
            continue

        if isinstance(st, (ast.For, ast.AsyncFor)):
            add_calls_from_node(st.iter)
            loop_vt = dict(var_types)
            if isinstance(st.target, ast.Name):
                iter_t = var_types.get(st.iter.id) if isinstance(st.iter, ast.Name) else None
                if (
                    isinstance(iter_t, tuple)
                    and len(iter_t) == 2
                    and iter_t[0] == "elem"
                    and not has_store_target(st.body, st.target.id)
                ):
                    loop_vt[st.target.id] = iter_t[1]
                else:
                    loop_vt[st.target.id] = AMBIGUOUS_TYPE
            sub_steps = _extract_steps_from_stmts(
                st.body + st.orelse,
                rel=rel,
                owner_class=owner_class,
                parent_qual=parent_qual,
                parent_def_id=parent_def_id,
                local_vars=local_vars,
                outer_nested=nested_defs,
                initial_var_types=loop_vt,
                top_functions=top_functions,
                top_classes=top_classes,
                bindings=bindings,
                out_defs=out_defs,
                used_def_ids=used_def_ids,
                class_fields=class_fields,
                fn_returns=fn_returns,
                fn_elem_returns=fn_elem_returns,
                source_lines=source_lines,
                depth=depth,
            )
            if isinstance(st.target, ast.Name):
                var_types[st.target.id] = AMBIGUOUS_TYPE
            steps.extend(sub_steps[: max(0, MAX_STEPS_PER_DEF - len(steps))])
            continue

        if isinstance(st, ast.While):
            add_calls_from_node(st.test)
            sub_steps = _extract_steps_from_stmts(
                st.body + st.orelse,
                rel=rel,
                owner_class=owner_class,
                parent_qual=parent_qual,
                parent_def_id=parent_def_id,
                local_vars=local_vars,
                outer_nested=nested_defs,
                initial_var_types=var_types,
                top_functions=top_functions,
                top_classes=top_classes,
                bindings=bindings,
                out_defs=out_defs,
                used_def_ids=used_def_ids,
                class_fields=class_fields,
                fn_returns=fn_returns,
                fn_elem_returns=fn_elem_returns,
                source_lines=source_lines,
                depth=depth,
            )
            steps.extend(sub_steps[: max(0, MAX_STEPS_PER_DEF - len(steps))])
            continue

        if isinstance(st, (ast.With, ast.AsyncWith)):
            for item in st.items:
                add_calls_from_node(item.context_expr)
                if isinstance(item.optional_vars, ast.Name):
                    var_types[item.optional_vars.id] = AMBIGUOUS_TYPE
            sub_steps = _extract_steps_from_stmts(
                st.body,
                rel=rel,
                owner_class=owner_class,
                parent_qual=parent_qual,
                parent_def_id=parent_def_id,
                local_vars=local_vars,
                outer_nested=nested_defs,
                initial_var_types=var_types,
                top_functions=top_functions,
                top_classes=top_classes,
                bindings=bindings,
                out_defs=out_defs,
                used_def_ids=used_def_ids,
                class_fields=class_fields,
                fn_returns=fn_returns,
                fn_elem_returns=fn_elem_returns,
                source_lines=source_lines,
                depth=depth,
            )
            steps.extend(sub_steps[: max(0, MAX_STEPS_PER_DEF - len(steps))])
            continue

        add_calls_from_node(st)
        update_var_types_from_assign(st)

    return steps


def _extract_callable_def(
    fn_node: ast.FunctionDef | ast.AsyncFunctionDef,
    *,
    def_id: str,
    kind: str,
    qualname: str,
    owner_class: str,
    parent_id: str,
    rel: str,
    outer_nested: dict[str, str],
    outer_var_types: dict[str, Any],
    top_functions: dict[str, Any],
    top_classes: dict[str, Any],
    bindings: dict[str, Any],
    out_defs: list[dict[str, Any]],
    used_def_ids: set[str],
    class_fields: dict[str, Any] | None = None,
    fn_returns: dict[str, tuple[str, ...]] | None = None,
    fn_elem_returns: dict[str, tuple[str, ...]] | None = None,
    source_lines: list[str] | None = None,
    depth: int = 0,
) -> None:
    local_vars = _collect_local_vars(fn_node)
    var_types = dict(outer_var_types)
    for arg in fn_node.args.posonlyargs + fn_node.args.args + fn_node.args.kwonlyargs:
        if not arg.annotation:
            continue
        tc = extract_type_chain(arg.annotation)
        if tc and tc[0] not in local_vars and (tc[0] in top_classes or tc[0] in bindings):
            var_types[arg.arg] = ("type",) + tc
        else:
            ec = extract_container_elem_chain(arg.annotation)
            if ec and ec[0] not in local_vars and (ec[0] in top_classes or ec[0] in bindings):
                var_types[arg.arg] = ("elem", ("type",) + ec)

    steps = _extract_steps_from_stmts(
        fn_node.body,
        rel=rel,
        owner_class=owner_class,
        parent_qual=qualname,
        parent_def_id=def_id,
        local_vars=local_vars,
        outer_nested=outer_nested,
        initial_var_types=var_types,
        top_functions=top_functions,
        top_classes=top_classes,
        bindings=dict(bindings),
        out_defs=out_defs,
        used_def_ids=used_def_ids,
        class_fields=class_fields,
        fn_returns=fn_returns,
        fn_elem_returns=fn_elem_returns,
        source_lines=source_lines,
        depth=depth,
    )

    sel_line, sel_col = extract_def_selection(fn_node, source_lines)
    args = [a.arg for a in fn_node.args.args if a.arg not in ("self", "cls")] if owner_class else [a.arg for a in fn_node.args.args]
    rec: dict[str, Any] = {
        "id": def_id,
        "file": rel,
        "kind": kind,
        "name": fn_node.name,
        "qualname": qualname,
        "line": fn_node.lineno,
        "endLine": getattr(fn_node, "end_lineno", fn_node.lineno) or fn_node.lineno,
        "selectionColumn": sel_col,
        "args": args[:8],
        "steps": steps,
    }
    if sel_line != fn_node.lineno:
        rec["selectionLine"] = sel_line
    if isinstance(fn_node, ast.AsyncFunctionDef):
        rec["isAsync"] = True
    if owner_class:
        rec["ownerClass"] = owner_class
    if parent_id:
        rec["parentId"] = parent_id
    doc = _first_doc(fn_node)
    if doc:
        rec["docstring"] = doc
    out_defs.append(rec)


def extract_hierarchy_raw_for_file(file_info: dict[str, Any]) -> dict[str, Any]:
    """
    Extract compact AST-free call-path definitions & guarded entry blocks for one file.
    Safe to run immediately after ast.parse() before releasing the AST tree.
    """
    rel = file_info["id"]
    tree = file_info.get("tree")
    if tree is None:
        return {"definitions": [], "entrySeeds": [], "topLevelCallEdges": []}
    source_lines = file_info.get("sourceLines")

    top_functions = file_info.get("functions", {})
    top_classes = file_info.get("classes", {})
    # Extraction registers imports encountered in nested and conditional blocks.
    # Keep those temporary bindings separate from the parser's resolved imports.
    bindings = dict(file_info.get("bindings", {}))

    out_defs: list[dict[str, Any]] = []
    entry_seeds: list[dict[str, Any]] = []
    used_def_ids: set[str] = set()

    fn_returns = collect_fn_return_chains(tree)
    fn_elem_returns = collect_fn_container_elem_chains(tree)
    class_fields: dict[str, Any] = {}
    class_fields_json: dict[str, Any] = {}
    for stmt in tree.body:
        if isinstance(stmt, ast.ClassDef):
            cinfo = collect_class_field_info(stmt, fn_returns)
            class_fields[stmt.name] = cinfo
            class_fields_json[stmt.name] = {
                "fields": {
                    k: (list(v) if isinstance(v, tuple) else v)
                    for k, v in cinfo["fields"].items()
                },
                "propertyNames": sorted(cinfo["propertyNames"]),
                "methodNames": sorted(cinfo["methodNames"]),
            }

    # Track top-level module var types (for calls inside if __name__ == '__main__' or __main__.py)
    mod_var_types: dict[str, Any] = {}
    mod_locals = _collect_local_vars(tree)

    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            cid = f"fn:{rel}:{stmt.name}"
            if cid in used_def_ids:
                cid = f"{cid}@{stmt.lineno}"
            used_def_ids.add(cid)
            _extract_callable_def(
                stmt,
                def_id=cid,
                kind="function",
                qualname=stmt.name,
                owner_class="",
                parent_id="",
                rel=rel,
                outer_nested={},
                outer_var_types={},
                top_functions=top_functions,
                top_classes=top_classes,
                bindings=bindings,
                out_defs=out_defs,
                used_def_ids=used_def_ids,
                class_fields=class_fields,
                fn_returns=fn_returns,
                fn_elem_returns=fn_elem_returns,
                source_lines=source_lines,
            )
        elif isinstance(stmt, ast.ClassDef):
            cls_id = f"cls:{rel}:{stmt.name}"
            used_def_ids.add(cls_id)
            cls_info = top_classes.get(stmt.name, {})
            cls_sel_line, cls_sel_col = extract_def_selection(stmt, source_lines)
            bases_raw: list[str] = []
            for b in stmt.bases:
                ch = _attr_chain(b)
                if ch:
                    bases_raw.append(".".join(ch))
            cls_def_rec = {
                "id": cls_id,
                "file": rel,
                "kind": "class",
                "name": stmt.name,
                "qualname": stmt.name,
                "line": stmt.lineno,
                "endLine": getattr(stmt, "end_lineno", stmt.lineno) or stmt.lineno,
                "selectionColumn": cls_sel_col,
                "basesRaw": bases_raw,
                "steps": [],
            }
            if cls_sel_line != stmt.lineno:
                cls_def_rec["selectionLine"] = cls_sel_line
            out_defs.append(cls_def_rec)
            for item in stmt.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    qual = f"{stmt.name}.{item.name}"
                    mid = f"method:{rel}:{qual}"
                    if mid in used_def_ids:
                        mid = f"{mid}@{item.lineno}"
                    used_def_ids.add(mid)
                    _extract_callable_def(
                        item,
                        def_id=mid,
                        kind="method",
                        qualname=qual,
                        owner_class=stmt.name,
                        parent_id=cls_id,
                        rel=rel,
                        outer_nested={},
                        outer_var_types={},
                        top_functions=top_functions,
                        top_classes=top_classes,
                        bindings=bindings,
                        out_defs=out_defs,
                        used_def_ids=used_def_ids,
                        class_fields=class_fields,
                        fn_returns=fn_returns,
                        source_lines=source_lines,
                    )
                    if is_property_method(item):
                        out_defs[-1]["isProperty"] = True

    # Extract guarded __main__ blocks (multiple per file supported!)
    main_guard_idx = 0
    non_guard_stmts: list[ast.stmt] = []
    for stmt in tree.body:
        if isinstance(stmt, (ast.Import, ast.ImportFrom, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        if isinstance(stmt, ast.If) and _is_main_guard(stmt):
            main_guard_idx += 1
            entry_id = f"entry:{rel}:__main__" if main_guard_idx == 1 else f"entry:{rel}:__main__@{stmt.lineno}"
            used_def_ids.add(entry_id)
            end_line = getattr(stmt, "end_lineno", stmt.lineno) or stmt.lineno
            g_steps = _extract_steps_from_stmts(
                stmt.body,
                rel=rel,
                owner_class="",
                parent_qual="__main__",
                parent_def_id=entry_id,
                local_vars=mod_locals,
                outer_nested={},
                initial_var_types=mod_var_types,
                top_functions=top_functions,
                top_classes=top_classes,
                bindings=bindings,
                out_defs=out_defs,
                used_def_ids=used_def_ids,
                class_fields=class_fields,
                fn_returns=fn_returns,
                fn_elem_returns=fn_elem_returns,
                source_lines=source_lines,
            )
            entry_rec = {
                "id": entry_id,
                "file": rel,
                "kind": "entrypoint",
                "entryKind": "main_guard",
                "name": "__main__",
                "qualname": f"{file_info['name']} (__main__)",
                "line": stmt.lineno,
                "endLine": end_line,
                "steps": g_steps,
            }
            out_defs.append(entry_rec)
            entry_seeds.append({
                "defId": entry_id,
                "file": rel,
                "entryKind": "main_guard",
                "label": f"{rel} :: __main__",
                "line": stmt.lineno,
                "endLine": end_line,
            })
        else:
            non_guard_stmts.append(stmt)
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
                if isinstance(stmt.value, ast.Call):
                    ch = _attr_chain(stmt.value.func)
                    if ch and len(ch) == 1 and (ch[0] in top_classes or ch[0] in bindings):
                        mod_var_types[stmt.targets[0].id] = ("type", ch[0]) if ch[0] in top_classes else ("call_or_ctor", ch[0])
            elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                tc = extract_type_chain(stmt.annotation)
                if tc and (tc[0] in top_classes or tc[0] in bindings):
                    mod_var_types[stmt.target.id] = ("type",) + tc

    # Retain calls made by ordinary modules as well as package entry modules.
    # Ordinary modules are navigable owners, without becoming entry seeds.
    is_main_module = rel == "__main__.py" or rel.endswith("/__main__.py")
    if non_guard_stmts:
        m_steps = _extract_steps_from_stmts(
            non_guard_stmts,
            rel=rel,
            owner_class="",
            parent_qual="__main__" if is_main_module else "<module>",
            parent_def_id=f"entry:{rel}:__module__",
            local_vars=mod_locals,
            outer_nested={},
            initial_var_types=mod_var_types,
            top_functions=top_functions,
            top_classes=top_classes,
            bindings=bindings,
            out_defs=out_defs,
            used_def_ids=used_def_ids,
            class_fields=class_fields,
            fn_returns=fn_returns,
            source_lines=source_lines,
        )
        if m_steps or (is_main_module and main_guard_idx == 0):
            mod_entry_id = f"entry:{rel}:__module__"
            first_line = getattr(non_guard_stmts[0], "lineno", 1) if non_guard_stmts else 1
            last_line = getattr(non_guard_stmts[-1], "end_lineno", file_info.get("lineCount", 1)) or first_line
            out_defs.append({
                "id": mod_entry_id,
                "file": rel,
                "kind": "entrypoint",
                "entryKind": "main_module" if is_main_module else "module",
                "name": "__main__.py" if is_main_module else "<module>",
                "qualname": rel,
                "line": first_line,
                "endLine": last_line,
                "steps": m_steps,
            })
            if is_main_module:
                entry_seeds.append({
                    "defId": mod_entry_id,
                    "file": rel,
                    "entryKind": "main_module",
                    "label": f"{rel} (module entry)",
                    "line": first_line,
                    "endLine": last_line,
                })

    return {
        "definitions": out_defs,
        "entrySeeds": entry_seeds,
        "classFields": class_fields_json,
        "fnReturns": {k: list(v) for k, v in fn_returns.items()},
    }


def link_hierarchy_definitions(
    summaries_by_file: dict[str, dict[str, Any]],
    module_index: dict[str, str],
    resolve_module_fn: Any,
    *,
    max_defs: int = MAX_SCALABLE_DEFS,
) -> dict[str, Any]:
    """
    Resolve cross-file aliases, re-exports, class constructors, and method calls
    across compact file summaries in O(D + calls) with cycle guards and zero ASTs.
    """
    # Build lookup indexes across all files
    top_def_by_file_name: dict[tuple[str, str], dict[str, Any]] = {}
    def_by_id: dict[str, dict[str, Any]] = {}
    classes_by_file_name: dict[tuple[str, str], dict[str, Any]] = {}
    bindings_by_file: dict[str, dict[str, dict[str, Any]]] = {}
    bindings_by_id: dict[str, dict[str, dict[str, Any]]] = {}
    prefixes_by_file: dict[str, dict[str, str]] = {}
    class_fields_by_cls: dict[tuple[str, str], dict[str, Any]] = {}
    fn_returns_by_file: dict[str, dict[str, list[str]]] = {}
    entry_seeds: list[dict[str, Any]] = []
    truncated_defs = False
    defs_truncated_files: set[str] = set()

    # Recompute import status against current module_index so incremental cache stays 100% fresh on renames/deletes
    for rel, fsum in summaries_by_file.items():
        bindings: dict[str, dict[str, Any]] = {}
        id_bindings: dict[str, dict[str, Any]] = {}
        mod_prefixes: dict[str, str] = {}
        for imp in fsum.get("rawImports", []):
            kind = imp["kind"]
            is_local = bool(imp.get("isLocal", False))
            if kind == "import":
                status, tfile, rmod = resolve_module_fn(imp["module"], 0, rel, module_index)
                rec = {
                    "id": imp["id"],
                    "status": status,
                    "targetFile": tfile,
                    "resolvedModule": rmod,
                    "symbol": None,
                    "module": imp["module"],
                    "localName": imp["localName"],
                    "line": imp["line"],
                }
                id_bindings[imp["id"]] = rec
                if not is_local:
                    bindings[imp["localName"]] = rec
                    if status == "resolved" and tfile and imp.get("noAlias"):
                        mod_prefixes[imp["module"]] = tfile
            else:
                base_mod = imp.get("baseModule", "")
                sym = imp.get("rawSymbol", "")
                level = imp.get("level", 0)
                combined = f"{base_mod}.{sym}" if base_mod and sym != "*" else (sym if sym != "*" else base_mod)
                status, tfile, rmod = resolve_module_fn(combined, level, rel, module_index)
                is_sub = status == "resolved" and tfile is not None and (
                    base_mod == "" or rmod.endswith(f".{sym}") or rmod == sym
                )
                if not is_sub:
                    status, tfile, rmod = resolve_module_fn(base_mod, level, rel, module_index)
                rec = {
                    "id": imp["id"],
                    "status": status,
                    "targetFile": tfile,
                    "resolvedModule": rmod,
                    "symbol": None if is_sub else sym,
                    "module": imp["module"],
                    "localName": imp["localName"],
                    "line": imp["line"],
                    "isStar": sym == "*",
                }
                id_bindings[imp["id"]] = rec
                if sym != "*" and not is_local:
                    bindings[imp["localName"]] = rec
        bindings_by_file[rel] = bindings
        bindings_by_id[rel] = id_bindings
        prefixes_by_file[rel] = mod_prefixes

        hraw = fsum.get("hierarchyRaw") or {}
        for cname, cdata in (hraw.get("classFields") or {}).items():
            class_fields_by_cls[(rel, cname)] = cdata
        if hraw.get("fnReturns"):
            fn_returns_by_file[rel] = hraw["fnReturns"]
        for d in hraw.get("definitions", []):
            if len(def_by_id) >= max_defs:
                truncated_defs = True
                if len(defs_truncated_files) < 50:
                    defs_truncated_files.add(rel)
                break
            d_copy = dict(d)
            def_by_id[d["id"]] = d_copy
            if d["kind"] in ("function", "class"):
                top_def_by_file_name[(rel, d["name"])] = d_copy
                if d["kind"] == "class":
                    classes_by_file_name[(rel, d["name"])] = d_copy
            elif d["kind"] == "method":
                top_def_by_file_name[(rel, d["qualname"])] = d_copy
        for seed in hraw.get("entrySeeds", []):
            entry_seeds.append(seed)

    # A resolved module is insufficient evidence for a named import.
    # Follow actual exported bindings, with cycles treated as unknown.
    export_names = {f: set(summaries_by_file[f].get("exportNames", []))
                    for f in summaries_by_file}

    def has_export(file: str, name: str, seen: set[tuple[str, str]]) -> bool:
        key = (file, name)
        if key in seen:
            return False
        seen.add(key)
        if name in export_names.get(file, set()):
            return True
        b = bindings_by_file.get(file, {}).get(name)
        if not b or b.get("status") != "resolved" or not b.get("targetFile"):
            return False
        target_name = b.get("symbol")
        if target_name:
            return has_export(b["targetFile"], target_name, seen)
        return b["targetFile"] in summaries_by_file

    invalid = []
    for file, records in bindings_by_id.items():
        for rec in records.values():
            name = rec.get("symbol")
            target = rec.get("targetFile")
            if rec.get("status") == "resolved" and name and name != "*" and target:
                if not has_export(target, name, set()):
                    invalid.append(rec)
    for rec in invalid:
        rec["status"] = "unresolved"
        rec["targetFile"] = None

    def resolve_reexport(file_rel: str, symbol: str) -> tuple[str, str | None]:
        """Follow cross-file re-exports/aliases with cycle guard."""
        cur_file = file_rel
        cur_sym: str | None = symbol
        visited: set[tuple[str, str | None]] = set()
        for _ in range(MAX_REEXPORT_HOPS):
            key = (cur_file, cur_sym)
            if key in visited:
                return cur_file, cur_sym
            visited.add(key)
            if cur_sym is None:
                return cur_file, None
            if (cur_file, cur_sym) in top_def_by_file_name:
                return cur_file, cur_sym
            b = bindings_by_file.get(cur_file, {}).get(cur_sym)
            if not b or b["status"] != "resolved" or not b.get("targetFile"):
                return cur_file, cur_sym
            cur_file = b["targetFile"]
            cur_sym = b.get("symbol") or cur_sym
        return cur_file, cur_sym

    def resolve_class_target(file_rel: str, name: str) -> tuple[str, str] | None:
        if (file_rel, name) in classes_by_file_name:
            return (file_rel, name)
        b = bindings_by_file.get(file_rel, {}).get(name)
        if b and b["status"] == "resolved" and b.get("targetFile"):
            tf, sym = resolve_reexport(b["targetFile"], b.get("symbol") or name)
            if sym and (tf, sym) in classes_by_file_name:
                return (tf, sym)
        return None

    def find_method_on_class(cls_file: str, cls_name: str, method_name: str, seen: set[tuple[str, str]] | None = None) -> dict[str, Any] | None:
        if seen is None:
            seen = set()
        if (cls_file, cls_name) in seen:
            return None
        seen.add((cls_file, cls_name))
        m = top_def_by_file_name.get((cls_file, f"{cls_name}.{method_name}"))
        if m and not m.get("isProperty"):
            return m
        cls_def = classes_by_file_name.get((cls_file, cls_name))
        if not cls_def:
            return None
        for base_raw in cls_def.get("basesRaw", []):
            parts = base_raw.split(".")
            if len(parts) == 1:
                bc = resolve_class_target(cls_file, parts[0])
                if bc:
                    found = find_method_on_class(bc[0], bc[1], method_name, seen)
                    if found:
                        return found
        return None

    def resolve_type_expr(src_file: str, expr: Any, depth: int = 0) -> tuple[str, Any] | None:
        if depth > 6 or not expr or expr in (AMBIGUOUS_TYPE, UNTYPED_FIELD):
            return None
        if isinstance(expr, str):
            ct = resolve_class_target(src_file, expr)
            if ct:
                return ("workspace_cls", ct)
            b = bindings_by_file.get(src_file, {}).get(expr)
            if b and b.get("status") == "external":
                return ("external", b.get("module") or expr)
            return None
        if not isinstance(expr, (tuple, list)) or len(expr) == 0:
            return None
        tag = expr[0]
        if tag == "type":
            chain = list(expr[1:])
            if len(chain) == 1:
                ct = resolve_class_target(src_file, chain[0])
                if ct:
                    return ("workspace_cls", ct)
                b = bindings_by_file.get(src_file, {}).get(chain[0])
                if b and b.get("status") == "external":
                    return ("external", b.get("module") or chain[0])
                return None
            # mod.Class
            b = bindings_by_file.get(src_file, {}).get(chain[0])
            if not b:
                return None
            if b.get("status") == "external":
                return ("external", f"{b.get('module') or chain[0]}.{'.'.join(chain[1:])}")
            if b.get("status") == "resolved" and b.get("targetFile") and not b.get("symbol"):
                tf = b["targetFile"]
                sym = chain[1]
                mod_prefixes = prefixes_by_file.get(src_file, {})
                for plen in range(len(chain) - 1, 0, -1):
                    pfx = ".".join(chain[:plen])
                    if pfx in mod_prefixes and plen < len(chain):
                        tf = mod_prefixes[pfx]
                        sym = chain[plen]
                        break
                rtf, rsym = resolve_reexport(tf, sym)
                if rsym and (rtf, rsym) in classes_by_file_name:
                    return ("workspace_cls", (rtf, rsym))
            return None
        if tag == "call_or_ctor" and len(expr) >= 2:
            name = expr[1]
            b = bindings_by_file.get(src_file, {}).get(name)
            if b:
                if b.get("status") == "external":
                    return ("external", b.get("module") or name)
                if b.get("status") == "resolved" and b.get("targetFile"):
                    sym = b.get("symbol") or name
                    tf, rsym = resolve_reexport(b["targetFile"], sym)
                    if rsym and (tf, rsym) in classes_by_file_name:
                        return ("workspace_cls", (tf, rsym))
                    if rsym:
                        ret = (fn_returns_by_file.get(tf) or {}).get(rsym)
                        if ret:
                            return resolve_type_expr(tf, ["type", *ret], depth + 1)
            return None
        if tag == "ret_call" and len(expr) >= 2:
            name = expr[1]
            b = bindings_by_file.get(src_file, {}).get(name)
            if b and b.get("status") == "resolved" and b.get("targetFile"):
                sym = b.get("symbol") or name
                tf, rsym = resolve_reexport(b["targetFile"], sym)
                if rsym:
                    ret = (fn_returns_by_file.get(tf) or {}).get(rsym)
                    if ret:
                        return resolve_type_expr(tf, ["type", *ret], depth + 1)
            return None
        if tag == "ret_self" and len(expr) >= 3:
            owner_cls = expr[1]
            mname = expr[2]
            mdef = find_method_on_class(src_file, owner_cls, mname)
            if mdef:
                ret = (fn_returns_by_file.get(mdef["file"]) or {}).get(mdef["qualname"])
                if ret:
                    return resolve_type_expr(mdef["file"], ["type", *ret], depth + 1)
            return None
        if tag == "ret_var" and len(expr) >= 3:
            base_res = resolve_type_expr(src_file, expr[1], depth + 1)
            if not base_res or base_res[0] != "workspace_cls":
                return None
            walked = walk_class_fields(base_res, list(expr[2:-1]), depth + 1)
            if walked and walked[0] == "workspace_cls":
                tf, tc = walked[1]
                mdef = find_method_on_class(tf, tc, expr[-1])
                if mdef:
                    ret = (fn_returns_by_file.get(mdef["file"]) or {}).get(mdef["qualname"])
                    if ret:
                        return resolve_type_expr(mdef["file"], ["type", *ret], depth + 1)
            return None
        if tag in ("ret_bind", "bind_call_or_ctor") and len(expr) >= 3:
            chain = list(expr[1:])
            b = bindings_by_file.get(src_file, {}).get(chain[0])
            if not b:
                return None
            if b.get("status") == "external" and tag == "bind_call_or_ctor":
                return ("external", f"{b.get('module') or chain[0]}.{'.'.join(chain[1:])}")
            if b.get("status") == "resolved" and b.get("targetFile"):
                tf = b["targetFile"]
                sym = chain[1]
                mod_prefixes = prefixes_by_file.get(src_file, {})
                for plen in range(len(chain) - 1, 0, -1):
                    pfx = ".".join(chain[:plen])
                    if pfx in mod_prefixes and plen < len(chain):
                        tf = mod_prefixes[pfx]
                        sym = chain[plen]
                        break
                rtf, rsym = resolve_reexport(tf, sym)
                if rsym:
                    if tag == "bind_call_or_ctor" and (rtf, rsym) in classes_by_file_name:
                        return ("workspace_cls", (rtf, rsym))
                    ret = (fn_returns_by_file.get(rtf) or {}).get(rsym)
                    if ret:
                        return resolve_type_expr(rtf, ["type", *ret], depth + 1)
            return None
        if tag == "field_self" and len(expr) >= 3:
            return walk_class_fields(("workspace_cls", (src_file, expr[1])), list(expr[2:]), depth + 1)
        if tag == "field_var" and len(expr) >= 3:
            base_res = resolve_type_expr(src_file, expr[1], depth + 1)
            if not base_res:
                return None
            return walk_class_fields(base_res, list(expr[2:]), depth + 1)
        return None

    def find_field_on_class(cls_file: str, cls_name: str, attr_name: str, seen: set[tuple[str, str]] | None = None) -> tuple[str, Any] | None:
        if seen is None:
            seen = set()
        if (cls_file, cls_name) in seen:
            return None
        seen.add((cls_file, cls_name))
        cdata = class_fields_by_cls.get((cls_file, cls_name))
        if cdata:
            fields_map = cdata.get("fields") or {}
            if attr_name in fields_map:
                return (cls_file, fields_map[attr_name])
            if attr_name in (cdata.get("methodNames") or ()):
                return (cls_file, "__NON_FIELD_METHOD__")
        cls_def = classes_by_file_name.get((cls_file, cls_name))
        if cls_def:
            for base_raw in cls_def.get("basesRaw", []):
                parts = base_raw.split(".")
                if len(parts) == 1:
                    bc = resolve_class_target(cls_file, parts[0])
                    if bc:
                        hit = find_field_on_class(bc[0], bc[1], attr_name, seen)
                        if hit is not None:
                            return hit
        return None

    def walk_class_fields(start_res: tuple[str, Any], segs: list[str], depth: int = 0) -> tuple[str, Any] | None:
        cur = start_res
        for seg in segs:
            if cur[0] == "external":
                return cur
            if cur[0] != "workspace_cls":
                return None
            cls_file, cls_name = cur[1]
            fhit = find_field_on_class(cls_file, cls_name, seg)
            if not fhit:
                return None
            owner_file, fval = fhit
            if fval in (AMBIGUOUS_TYPE, UNTYPED_FIELD, "__NON_FIELD_METHOD__"):
                return None
            nxt = resolve_type_expr(owner_file, ["type", *fval], depth + 1)
            if not nxt:
                return None
            cur = nxt
        return cur

    cross_file_calls: list[tuple[str, str, str, int]] = []  # (src_file, target_file, symbol, line)

    def resolve_step(step: dict[str, Any], src_file: str) -> dict[str, Any]:
        if step["kind"] == "branch":
            resolved_branches = []
            for br in step.get("branches", []):
                r_steps = [resolve_step(s, src_file) for s in br.get("steps", [])]
                resolved_branches.append({
                    "label": br["label"],
                    "line": br["line"],
                    "steps": r_steps,
                })
            return {
                "kind": "branch",
                "branchKind": step.get("branchKind", "if"),
                "line": step["line"],
                "label": step["label"],
                "branches": resolved_branches,
            }

        res_type = step.get("resolution", "")
        line = step.get("line", 1)
        col = step.get("column", 1)
        label = step.get("label", "")

        if res_type == "local_def":
            tid = step.get("targetDefId", "")
            tdef = def_by_id.get(tid)
            if tdef:
                return {
                    "kind": "call",
                    "line": line,
                    "column": col,
                    "label": label,
                    "status": "resolved",
                    "targetDefId": tid,
                    "targetFile": src_file,
                    "targetLine": tdef["line"],
                    "targetName": tdef["qualname"],
                }

        elif res_type == "local_class":
            cname = step.get("className", "")
            init_def = top_def_by_file_name.get((src_file, f"{cname}.__init__"))
            cls_def = classes_by_file_name.get((src_file, cname))
            tdef = init_def or cls_def
            if tdef:
                return {
                    "kind": "call",
                    "line": line,
                    "column": col,
                    "label": label,
                    "status": "resolved",
                    "targetDefId": tdef["id"],
                    "targetFile": src_file,
                    "targetLine": tdef["line"],
                    "targetName": tdef["qualname"],
                    "isClass": True,
                }

        elif res_type == "self_method":
            owner_cls = step.get("ownerClass", "")
            mname = step.get("methodName", "")
            mdef = find_method_on_class(src_file, owner_cls, mname)
            if mdef:
                if mdef["file"] != src_file:
                    cross_file_calls.append((src_file, mdef["file"], mdef["qualname"], line))
                return {
                    "kind": "call",
                    "line": line,
                    "column": col,
                    "label": f"{owner_cls}.{mname}()",
                    "status": "resolved",
                    "targetDefId": mdef["id"],
                    "targetFile": mdef["file"],
                    "targetLine": mdef["line"],
                    "targetName": mdef["qualname"],
                }
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": label,
                "status": "unresolved",
                "detail": f"Method '{mname}' not statically found on {owner_cls}",
            }

        elif res_type == "super_call":
            owner_cls = step.get("ownerClass", "")
            attr = step.get("attr", "")
            cls_def = classes_by_file_name.get((src_file, owner_cls))
            if cls_def:
                for base_raw in cls_def.get("basesRaw", []):
                    bc = resolve_class_target(src_file, base_raw.split(".")[0])
                    if bc:
                        mdef = find_method_on_class(bc[0], bc[1], attr)
                        if mdef:
                            if mdef["file"] != src_file:
                                cross_file_calls.append((src_file, mdef["file"], mdef["qualname"], line))
                            return {
                                "kind": "call",
                                "line": line,
                                "column": col,
                                "label": f"super().{attr}()",
                                "status": "resolved",
                                "targetDefId": mdef["id"],
                                "targetFile": mdef["file"],
                                "targetLine": mdef["line"],
                                "targetName": mdef["qualname"],
                            }
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": label,
                "status": "unresolved",
                "detail": f"super().{attr} target not statically resolved",
            }

        elif res_type == "class_method":
            cname = step.get("className", "")
            mname = step.get("methodName", "")
            mdef = find_method_on_class(src_file, cname, mname)
            if mdef:
                return {
                    "kind": "call",
                    "line": line,
                    "column": col,
                    "label": label,
                    "status": "resolved",
                    "targetDefId": mdef["id"],
                    "targetFile": mdef["file"],
                    "targetLine": mdef["line"],
                    "targetName": mdef["qualname"],
                }

        elif res_type == "typed_method":
            texpr = step.get("typeExpr")
            tname = step.get("typeName", "")
            mname = step.get("methodName", "")
            resolved_recv = resolve_type_expr(src_file, texpr) if texpr else None
            if resolved_recv and resolved_recv[0] == "external":
                return {
                    "kind": "call",
                    "line": line,
                    "column": col,
                    "label": label,
                    "status": "external",
                    "detail": f"External/stdlib method call on {resolved_recv[1]}",
                }
            ct = resolved_recv[1] if resolved_recv and resolved_recv[0] == "workspace_cls" else resolve_class_target(src_file, tname)
            if ct:
                mdef = find_method_on_class(ct[0], ct[1], mname)
                if mdef:
                    if mdef["file"] != src_file:
                        cross_file_calls.append((src_file, mdef["file"], mdef["qualname"], line))
                    return {
                        "kind": "call",
                        "line": line,
                        "column": col,
                        "label": f"{ct[1]}.{mname}()",
                        "status": "resolved",
                        "targetDefId": mdef["id"],
                        "targetFile": mdef["file"],
                        "targetLine": mdef["line"],
                        "targetName": mdef["qualname"],
                    }
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": label,
                "status": "unresolved",
                "detail": f"Method '.{mname}()' on '{tname}' could not be statically resolved",
            }

        elif res_type == "nested_field_call":
            chain = step.get("chain", [])
            root_kind = step.get("rootKind", "")
            start_res: tuple[str, Any] | None = None
            if root_kind == "self":
                start_res = ("workspace_cls", (src_file, step.get("ownerClass", "")))
            else:
                start_res = resolve_type_expr(src_file, step.get("typeExpr"))
            walked = walk_class_fields(start_res, chain[1:-1]) if start_res and len(chain) >= 3 else start_res
            if walked and walked[0] == "external":
                return {
                    "kind": "call",
                    "line": line,
                    "column": col,
                    "label": label,
                    "status": "external",
                    "detail": f"External/stdlib method call on {walked[1]}",
                }
            if walked and walked[0] == "workspace_cls":
                ct = walked[1]
                mname = chain[-1]
                mdef = find_method_on_class(ct[0], ct[1], mname)
                if mdef:
                    if mdef["file"] != src_file:
                        cross_file_calls.append((src_file, mdef["file"], mdef["qualname"], line))
                    return {
                        "kind": "call",
                        "line": line,
                        "column": col,
                        "label": f"{ct[1]}.{mname}()",
                        "status": "resolved",
                        "targetDefId": mdef["id"],
                        "targetFile": mdef["file"],
                        "targetLine": mdef["line"],
                        "targetName": mdef["qualname"],
                    }
            return {
                "kind": "call",
                "line": line,
                "column": col,
                "label": label if label.endswith(")") else f"{label}()",
                "status": "unresolved",
                "detail": f"Nested field call '{label}' could not be statically resolved",
            }

        elif res_type == "binding_call":
            bname = step.get("bindingName", "")
            bid = step.get("bindingId")
            b = (bindings_by_id.get(src_file, {}).get(bid) if bid else None) or bindings_by_file.get(src_file, {}).get(bname)
            if b:
                if b["status"] == "resolved" and b.get("targetFile"):
                    sym = b.get("symbol") or bname
                    tf, rsym = resolve_reexport(b["targetFile"], sym)
                    if rsym:
                        tdef = top_def_by_file_name.get((tf, rsym))
                        if tdef and tdef["kind"] == "class":
                            init_def = top_def_by_file_name.get((tf, f"{rsym}.__init__"))
                            chosen = init_def or tdef
                            if tf != src_file:
                                cross_file_calls.append((src_file, tf, rsym, line))
                            return {
                                "kind": "call",
                                "line": line,
                                "column": col,
                                "label": label,
                                "status": "resolved",
                                "targetDefId": chosen["id"],
                                "targetFile": tf,
                                "targetLine": chosen["line"],
                                "targetName": chosen["qualname"],
                                "isClass": True,
                            }
                        if tdef:
                            if tf != src_file:
                                cross_file_calls.append((src_file, tf, rsym, line))
                            return {
                                "kind": "call",
                                "line": line,
                                "column": col,
                                "label": label,
                                "status": "resolved",
                                "targetDefId": tdef["id"],
                                "targetFile": tf,
                                "targetLine": tdef["line"],
                                "targetName": tdef["qualname"],
                            }
                    return {
                        "kind": "call",
                        "line": line,
                        "column": col,
                        "label": label,
                        "status": "unresolved",
                        "detail": f"Imported symbol '{sym}' not defined in {tf}",
                    }
                return {
                    "kind": "call",
                    "line": line,
                    "column": col,
                    "label": label,
                    "status": b["status"],
                    "detail": f"Imported from {b['module']} ({b['status']})",
                }

        elif res_type == "binding_attr_call":
            bname = step.get("bindingName", "")
            bid = step.get("bindingId")
            chain = step.get("chain", [])
            b = (bindings_by_id.get(src_file, {}).get(bid) if bid else None) or bindings_by_file.get(src_file, {}).get(bname)
            if b:
                if b["status"] == "resolved" and b.get("targetFile") and len(chain) >= 2:
                    tf = b["targetFile"]
                    sym = chain[1]
                    mod_prefixes = prefixes_by_file.get(src_file, {})
                    for plen in range(len(chain) - 1, 0, -1):
                        pfx = ".".join(chain[:plen])
                        if pfx in mod_prefixes and plen < len(chain):
                            tf = mod_prefixes[pfx]
                            sym = chain[plen]
                            break
                    # Check if b imports a class (e.g. from models import Processor; Processor.create())
                    if b.get("symbol"):
                        cls_t = resolve_class_target(b["targetFile"], b["symbol"])
                        if cls_t:
                            if len(chain) >= 3:
                                walked = walk_class_fields(("workspace_cls", cls_t), chain[1:-1])
                                if walked and walked[0] == "external":
                                    return {
                                        "kind": "call",
                                        "line": line,
                                        "column": col,
                                        "label": label,
                                        "status": "external",
                                        "detail": f"External/stdlib method call on {walked[1]}",
                                    }
                                if walked and walked[0] == "workspace_cls":
                                    wt = walked[1]
                                    mdef = find_method_on_class(wt[0], wt[1], chain[-1])
                                    if mdef:
                                        if mdef["file"] != src_file:
                                            cross_file_calls.append((src_file, mdef["file"], mdef["qualname"], line))
                                        return {
                                            "kind": "call",
                                            "line": line,
                                            "column": col,
                                            "label": f"{wt[1]}.{chain[-1]}()",
                                            "status": "resolved",
                                            "targetDefId": mdef["id"],
                                            "targetFile": mdef["file"],
                                            "targetLine": mdef["line"],
                                            "targetName": mdef["qualname"],
                                        }
                                return {
                                    "kind": "call",
                                    "line": line,
                                    "column": col,
                                    "label": label,
                                    "status": "unresolved",
                                    "detail": f"Field call '{label}' could not be statically resolved",
                                }
                            mdef = find_method_on_class(cls_t[0], cls_t[1], chain[1])
                            if mdef:
                                if mdef["file"] != src_file:
                                    cross_file_calls.append((src_file, mdef["file"], mdef["qualname"], line))
                                return {
                                    "kind": "call",
                                    "line": line,
                                    "column": col,
                                    "label": label,
                                    "status": "resolved",
                                    "targetDefId": mdef["id"],
                                    "targetFile": mdef["file"],
                                    "targetLine": mdef["line"],
                                    "targetName": mdef["qualname"],
                                }
                    rtf, rsym = resolve_reexport(tf, sym)
                    if rsym:
                        tdef = top_def_by_file_name.get((rtf, rsym))
                        if tdef and tdef["kind"] == "class":
                            init_def = top_def_by_file_name.get((rtf, f"{rsym}.__init__"))
                            chosen = init_def or tdef
                            if rtf != src_file:
                                cross_file_calls.append((src_file, rtf, rsym, line))
                            return {
                                "kind": "call",
                                "line": line,
                                "column": col,
                                "label": label,
                                "status": "resolved",
                                "targetDefId": chosen["id"],
                                "targetFile": rtf,
                                "targetLine": chosen["line"],
                                "targetName": chosen["qualname"],
                                "isClass": True,
                            }
                        if tdef:
                            if rtf != src_file:
                                cross_file_calls.append((src_file, rtf, rsym, line))
                            return {
                                "kind": "call",
                                "line": line,
                                "column": col,
                                "label": label,
                                "status": "resolved",
                                "targetDefId": tdef["id"],
                                "targetFile": rtf,
                                "targetLine": tdef["line"],
                                "targetName": tdef["qualname"],
                            }
                    return {
                        "kind": "call",
                        "line": line,
                        "column": col,
                        "label": label,
                        "status": "unresolved",
                        "detail": f"Symbol '{sym}' not statically found in {rtf}",
                    }
                return {
                    "kind": "call",
                    "line": line,
                    "column": col,
                    "label": label,
                    "status": b["status"],
                    "detail": f"Call on {b['module']} ({b['status']})",
                }

        return {
            "kind": "call",
            "line": line,
            "column": col,
            "label": label,
            "status": step.get("resolution", "unresolved") if step.get("resolution") in ("dynamic", "external", "unresolved") else "unresolved",
            "detail": step.get("detail", ""),
        }

    # Resolve all definitions' steps cleanly
    definitions_out: list[dict[str, Any]] = []
    for def_id in sorted(def_by_id.keys()):
        d = def_by_id[def_id]
        r_steps = [resolve_step(s, d["file"]) for s in d.get("steps", [])]
        rec = {
            "id": d["id"],
            "file": d["file"],
            "kind": d["kind"],
            "name": d["name"],
            "qualname": d["qualname"],
            "line": d["line"],
            "endLine": d["endLine"],
            "steps": r_steps,
        }
        if d.get("selectionColumn"):
            rec["selectionColumn"] = d["selectionColumn"]
        if d.get("selectionLine"):
            rec["selectionLine"] = d["selectionLine"]
        if d.get("args"):
            rec["args"] = d["args"]
        if d.get("isAsync"):
            rec["isAsync"] = True
        if d.get("ownerClass"):
            rec["ownerClass"] = d["ownerClass"]
        if d.get("parentId"):
            rec["parentId"] = d["parentId"]
        if d.get("entryKind"):
            rec["entryKind"] = d["entryKind"]
        if d.get("docstring"):
            rec["docstring"] = d["docstring"]
        definitions_out.append(rec)

    entry_seeds.sort(key=lambda s: (s["file"], s["line"], s["defId"]))

    return {
        "definitions": definitions_out,
        "entrySeeds": entry_seeds,
        "crossFileCalls": cross_file_calls,
        "bindingsByFile": bindings_by_file,
        "rawImportBindings": bindings_by_id,
        "defsTruncated": truncated_defs,
        "defsTruncatedFiles": sorted(defs_truncated_files),
    }
