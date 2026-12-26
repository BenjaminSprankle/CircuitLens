#!/usr/bin/env python3
"""
Static AST callable-level fact extractor for CircuitLens.

Extracts grounded, ordered statement/operation facts for top-level functions,
async functions, class methods, and nested functions without executing target code.
"""

from __future__ import annotations

import ast
import builtins
from typing import Any

MAX_CALLABLE_OPS = 24
MAX_SUB_OPS = 4
MAX_CALL_SITES = 24
MAX_RETURNS = 12
MAX_NESTING_DEPTH = 3

BUILTINS_SET = set(dir(builtins))
DYNAMIC_CALL_NAMES = {"getattr", "setattr", "delattr", "__import__", "eval", "exec"}
DYNAMIC_MODULE_CALLS = {("importlib", "import_module"), ("importlib", "reload")}
MUTATING_LIST_METHODS = {"append", "extend", "insert", "add", "update", "setdefault"}


def _clip(text: str | None, limit: int = 72) -> str:
    cleaned = " ".join((text or "").split())
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: limit - 3] + "..."


def _unparse(node: ast.AST | None, limit: int = 72) -> str:
    if node is None:
        return ""
    try:
        return _clip(ast.unparse(node), limit)
    except Exception:
        return ""


def _attr_chain(node: ast.AST | None) -> list[str] | None:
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


def _collect_expr_inputs(node: ast.AST | None, local_vars: set[str], file_info: dict[str, Any]) -> list[str]:
    if node is None:
        return []
    seen: list[str] = []
    constants = file_info.get("constants", {})
    for sub in ast.walk(node):
        if isinstance(sub, ast.Attribute) and isinstance(sub.value, ast.Name) and sub.value.id == "self":
            label = f"self.{sub.attr}"
            if label not in seen:
                seen.append(label)
        elif isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Load):
            if sub.id in ("self", "cls", "True", "False", "None"):
                continue
            if sub.id in local_vars or sub.id in constants:
                if sub.id not in seen:
                    seen.append(sub.id)
        if len(seen) >= 8:
            break
    return seen


def _collect_locals(fn_node: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    names: set[str] = set()
    for a in fn_node.args.posonlyargs + fn_node.args.args + fn_node.args.kwonlyargs:
        names.add(a.arg)
    if fn_node.args.vararg:
        names.add(fn_node.args.vararg.arg)
    if fn_node.args.kwarg:
        names.add(fn_node.args.kwarg.arg)
    for child in ast.walk(fn_node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and child is not fn_node:
            names.add(child.name)
        elif isinstance(child, ast.Name) and isinstance(child.ctx, ast.Store):
            names.add(child.id)
    return names


def _resolve_call_target(
    call: ast.Call,
    file_info: dict[str, Any],
    all_files: dict[str, dict[str, Any]],
    local_vars: set[str],
    owner_class: str,
    callable_index: dict[tuple[str, str], dict[str, Any]],
    var_types: dict[str, tuple[str, str]],
) -> dict[str, Any]:
    line = getattr(call, "lineno", 1)
    func = call.func
    raw_args = [_unparse(a, 36) for a in call.args[:4]]
    raw_kwargs = [f"{kw.arg}={_unparse(kw.value, 28)}" if kw.arg else f"**{_unparse(kw.value, 28)}" for kw in call.keywords[:4]]

    def with_bindings(base: dict[str, Any], target_params: list[str] | None = None) -> dict[str, Any]:
        bindings: list[str] = []
        if target_params:
            for idx, arg in enumerate(call.args[:4]):
                if isinstance(arg, ast.Starred):
                    bindings.append(_unparse(arg, 36))
                elif idx < len(target_params):
                    bindings.append(f"{target_params[idx]}={_unparse(arg, 32)}")
                else:
                    bindings.append(_unparse(arg, 32))
            for kw in call.keywords[:4]:
                if kw.arg:
                    bindings.append(f"{kw.arg}={_unparse(kw.value, 32)}")
                else:
                    bindings.append(f"**{_unparse(kw.value, 28)}")
        else:
            bindings = raw_args + raw_kwargs
        if bindings:
            base["bindings"] = bindings[:5]
        return base

    if isinstance(func, (ast.Subscript, ast.Call)):
        return with_bindings({
            "line": line,
            "target": f"{_unparse(func, 36)}()",
            "status": "dynamic",
        })

    chain = _attr_chain(func)
    if not chain:
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Call) and isinstance(func.value.func, ast.Name) and func.value.func.id == "super" and owner_class:
            return with_bindings({
                "line": line,
                "target": f"super().{func.attr}",
                "status": "resolved",
                "targetFile": file_info["id"],
            })
        return with_bindings({
            "line": line,
            "target": _unparse(func, 40) or "dynamic_call",
            "status": "dynamic",
        })

    root = chain[0]
    full = ".".join(chain)
    rel = file_info["id"]
    bindings = file_info.get("bindings", {})

    if (len(chain) == 1 and root in DYNAMIC_CALL_NAMES) or (len(chain) >= 2 and (root, chain[1]) in DYNAMIC_MODULE_CALLS):
        return with_bindings({"line": line, "target": full, "status": "dynamic"})

    if len(chain) == 1:
        # Local parameter or assignment shadows module-level definitions, classes, imports, and builtins
        if root in local_vars:
            return with_bindings({
                "line": line,
                "target": root,
                "status": "dynamic",
            })
        # Local definition in same file
        if (rel, root) in callable_index:
            meta = callable_index[(rel, root)]
            return with_bindings({
                "line": line,
                "target": root,
                "status": "resolved",
                "targetFile": rel,
                "targetCallableId": meta["id"],
                "targetLine": meta["line"],
            }, meta.get("paramNames"))
        if root in file_info.get("classes", {}):
            cls_info = file_info["classes"][root]
            init_meta = callable_index.get((rel, f"{root}.__init__"))
            return with_bindings({
                "line": line,
                "target": root,
                "status": "resolved",
                "targetFile": rel,
                "targetCallableId": init_meta["id"] if init_meta else cls_info["id"],
                "targetLine": cls_info["line"],
                "isClass": True,
            }, init_meta.get("paramNames") if init_meta else None)
        # Imported symbol
        if root in bindings:
            b = bindings[root]
            if b["status"] == "resolved" and b.get("targetFile"):
                tf = b["targetFile"]
                sym = b.get("symbol") or root
                meta = callable_index.get((tf, sym))
                if meta:
                    return with_bindings({
                        "line": line,
                        "target": root,
                        "status": "resolved",
                        "targetFile": tf,
                        "targetCallableId": meta["id"],
                        "targetLine": meta["line"],
                    }, meta.get("paramNames"))
                t_file_info = all_files.get(tf)
                if t_file_info and sym in t_file_info.get("classes", {}):
                    cls_info = t_file_info["classes"][sym]
                    init_meta = callable_index.get((tf, f"{sym}.__init__"))
                    return with_bindings({
                        "line": line,
                        "target": root,
                        "status": "resolved",
                        "targetFile": tf,
                        "targetCallableId": init_meta["id"] if init_meta else cls_info["id"],
                        "targetLine": cls_info["line"],
                        "isClass": True,
                    }, init_meta.get("paramNames") if init_meta else None)
                return with_bindings({
                    "line": line,
                    "target": root,
                    "status": "resolved",
                    "targetFile": tf,
                })
            return with_bindings({
                "line": line,
                "target": root,
                "status": b["status"],
            })
        if root in BUILTINS_SET or root == "super":
            return with_bindings({
                "line": line,
                "target": root,
                "status": "external",
            })
        return with_bindings({"line": line, "target": root, "status": "unresolved"})

    # Attribute call a.b(...)
    if root == "self" and owner_class:
        meta = callable_index.get((rel, f"{owner_class}.{chain[1]}"))
        if meta:
            return with_bindings({
                "line": line,
                "target": f"{owner_class}.{chain[1]}",
                "status": "resolved",
                "targetFile": rel,
                "targetCallableId": meta["id"],
                "targetLine": meta["line"],
            }, meta.get("paramNames"))
        return with_bindings({"line": line, "target": full, "status": "unresolved"})

    if root in var_types:
        t_file, t_cls = var_types[root]
        meta = callable_index.get((t_file, f"{t_cls}.{chain[1]}"))
        if meta:
            return with_bindings({
                "line": line,
                "target": f"{t_cls}.{chain[1]}",
                "status": "resolved",
                "targetFile": t_file,
                "targetCallableId": meta["id"],
                "targetLine": meta["line"],
            }, meta.get("paramNames"))

    if root in local_vars:
        if chain[-1] in MUTATING_LIST_METHODS:
            return with_bindings({"line": line, "target": full, "status": "external", "isMutation": True})
        return with_bindings({"line": line, "target": full, "status": "unresolved"})

    if root in bindings:
        b = bindings[root]
        if b["status"] == "resolved" and b.get("targetFile"):
            tf = b["targetFile"]
            sym = chain[1]
            mod_prefixes = file_info.get("modulePrefixes", {})
            for plen in range(len(chain) - 1, 0, -1):
                pfx = ".".join(chain[:plen])
                if pfx in mod_prefixes and plen < len(chain):
                    tf = mod_prefixes[pfx]
                    sym = chain[plen]
                    break
            meta = callable_index.get((tf, sym))
            if meta:
                return with_bindings({
                    "line": line,
                    "target": full,
                    "status": "resolved",
                    "targetFile": tf,
                    "targetCallableId": meta["id"],
                    "targetLine": meta["line"],
                }, meta.get("paramNames"))
            return with_bindings({
                "line": line,
                "target": full,
                "status": "resolved",
                "targetFile": tf,
            })
        return with_bindings({"line": line, "target": full, "status": b["status"]})

    if chain[-1] in MUTATING_LIST_METHODS:
        return with_bindings({"line": line, "target": full, "status": "external", "isMutation": True})

    return with_bindings({"line": line, "target": full, "status": "unresolved"})


def _classify_expr(
    expr: ast.AST | None,
    file_info: dict[str, Any],
    all_files: dict[str, dict[str, Any]],
    local_vars: set[str],
    owner_class: str,
    callable_index: dict[tuple[str, str], dict[str, Any]],
    var_types: dict[str, tuple[str, str]],
) -> tuple[str, str, list[str], dict[str, Any] | None, bool]:
    """Return (op_tag, expr_text, input_names, call_info, is_await)."""
    if expr is None:
        return ("none", "", [], None, False)

    is_await = False
    inner = expr
    if isinstance(inner, ast.Await):
        is_await = True
        inner = inner.value

    expr_text = _unparse(expr, 68)
    inputs = _collect_expr_inputs(inner, local_vars, file_info)

    if isinstance(inner, ast.Constant):
        return ("literal", expr_text, [], None, is_await)
    if isinstance(inner, ast.Name):
        return ("copy", expr_text, inputs, None, is_await)
    if isinstance(inner, ast.BinOp):
        op_map = {
            ast.Add: "add",
            ast.Sub: "subtract",
            ast.Mult: "multiply",
            ast.Div: "divide",
            ast.FloorDiv: "divide",
            ast.Mod: "remainder",
            ast.Pow: "power",
        }
        return (op_map.get(type(inner.op), "calculate"), expr_text, inputs, None, is_await)
    if isinstance(inner, ast.Compare):
        return ("compare", expr_text, inputs, None, is_await)
    if isinstance(inner, (ast.BoolOp,)):
        return ("logic", expr_text, inputs, None, is_await)
    if isinstance(inner, ast.JoinedStr):
        return ("format_text", expr_text, inputs, None, is_await)
    if isinstance(inner, (ast.List, ast.ListComp, ast.Tuple)):
        return ("build_list", expr_text, inputs, None, is_await)
    if isinstance(inner, (ast.Dict, ast.DictComp)):
        return ("build_dict", expr_text, inputs, None, is_await)
    if isinstance(inner, (ast.Set, ast.SetComp)):
        return ("build_set", expr_text, inputs, None, is_await)
    if isinstance(inner, ast.Subscript):
        return ("lookup", expr_text, inputs, None, is_await)
    if isinstance(inner, ast.IfExp):
        nested_call = None
        for sub in ast.walk(inner):
            if isinstance(sub, ast.Call):
                cand = _resolve_call_target(sub, file_info, all_files, local_vars, owner_class, callable_index, var_types)
                if cand.get("status") in ("dynamic", "unresolved") or nested_call is None:
                    nested_call = cand
                    if cand.get("status") in ("dynamic", "unresolved"):
                        break
        return ("conditional_expr", expr_text, inputs, nested_call, is_await)
    if isinstance(inner, ast.Call):
        cinfo = _resolve_call_target(inner, file_info, all_files, local_vars, owner_class, callable_index, var_types)
        op_tag = "call"
        if cinfo.get("status") == "external":
            tgt = cinfo.get("target", "")
            if tgt == "sum":
                op_tag = "add"
            elif tgt == "len":
                op_tag = "count"
            elif tgt == "sorted":
                op_tag = "sort"
            elif tgt in ("min", "max"):
                op_tag = "pick_extreme"
            elif tgt == "round":
                op_tag = "round"
            elif tgt in ("str", "int", "float", "bool", "list", "dict", "set"):
                op_tag = "convert"
            elif cinfo.get("isMutation"):
                op_tag = "append"
        elif cinfo.get("status") == "dynamic":
            op_tag = "dynamic_call"
        elif cinfo.get("status") == "unresolved":
            op_tag = "unresolved_call"
        return (op_tag, expr_text, inputs, cinfo, is_await)
    if isinstance(inner, ast.Attribute):
        return ("attribute", expr_text, inputs, None, is_await)
    return ("compute", expr_text, inputs, None, is_await)


def _build_callable_index(all_files: dict[str, dict[str, Any]]) -> dict[tuple[str, str], dict[str, Any]]:
    idx: dict[tuple[str, str], dict[str, Any]] = {}
    for rel, info in all_files.items():
        for fn_name, fn in info.get("functions", {}).items():
            idx[(rel, fn_name)] = {
                "id": fn["id"],
                "line": fn["line"],
                "paramNames": list(fn.get("args", [])),
            }
        for cls_name, cls_info in info.get("classes", {}).items():
            for m in cls_info.get("methods", []):
                m_args = [a for a in (m.get("args") or []) if a not in ("self", "cls")]
                idx[(rel, f"{cls_name}.{m['name']}")] = {
                    "id": f"method:{rel}:{cls_name}.{m['name']}",
                    "line": m["line"],
                    "paramNames": m_args,
                }
    return idx


def _extract_single_callable(
    node: ast.FunctionDef | ast.AsyncFunctionDef,
    *,
    callable_id: str,
    kind: str,
    qualname: str,
    owner_class: str,
    parent_id: str,
    file_info: dict[str, Any],
    all_files: dict[str, dict[str, Any]],
    callable_index: dict[tuple[str, str], dict[str, Any]],
    nesting_depth: int,
    out_callables: list[dict[str, Any]],
    used_ids: set[str],
) -> dict[str, Any]:
    rel = file_info["id"]
    local_vars = _collect_locals(node)
    bindings = file_info.get("bindings", {})
    constants = file_info.get("constants", {})

    # Collect simple local class hints for method call resolution (e.g. `proc = Processor(...)`)
    var_types: dict[str, tuple[str, str]] = {}
    for arg in node.args.posonlyargs + node.args.args + node.args.kwonlyargs:
        if isinstance(arg.annotation, ast.Name):
            ann = arg.annotation.id
            if ann in file_info.get("classes", {}):
                var_types[arg.arg] = (rel, ann)
            elif ann in bindings and bindings[ann].get("status") == "resolved" and bindings[ann].get("targetFile"):
                var_types[arg.arg] = (bindings[ann]["targetFile"], bindings[ann].get("symbol") or ann)
    for sub in ast.walk(node):
        if isinstance(sub, ast.Assign) and len(sub.targets) == 1 and isinstance(sub.targets[0], ast.Name):
            if isinstance(sub.value, ast.Call) and isinstance(sub.value.func, ast.Name):
                cname = sub.value.func.id
                if cname in file_info.get("classes", {}):
                    var_types[sub.targets[0].id] = (rel, cname)
                elif cname in bindings and bindings[cname].get("status") == "resolved" and bindings[cname].get("targetFile"):
                    var_types[sub.targets[0].id] = (bindings[cname]["targetFile"], bindings[cname].get("symbol") or cname)

    # Parameter metadata
    pos_all = list(node.args.posonlyargs) + list(node.args.args)
    defaults_map: dict[str, str] = {}
    if node.args.defaults:
        for arg_node, def_expr in zip(pos_all[-len(node.args.defaults):], node.args.defaults):
            defaults_map[arg_node.arg] = _unparse(def_expr, 36)
    for arg_node, def_expr in zip(node.args.kwonlyargs, node.args.kw_defaults):
        if def_expr is not None:
            defaults_map[arg_node.arg] = _unparse(def_expr, 36)

    params: list[dict[str, Any]] = []
    for a in pos_all + list(node.args.kwonlyargs):
        p: dict[str, Any] = {"name": a.arg}
        if a.annotation:
            p["annotation"] = _unparse(a.annotation, 36)
        if a.arg in defaults_map:
            p["default"] = defaults_map[a.arg]
        params.append(p)
    if node.args.vararg:
        params.append({"name": f"*{node.args.vararg.arg}"})
    if node.args.kwarg:
        params.append({"name": f"**{node.args.kwarg.arg}"})

    doc_raw = ast.get_docstring(node) or ""
    first_doc = ""
    for dl in doc_raw.splitlines():
        if dl.strip():
            first_doc = _clip(dl.strip(), 120)
            break

    reads_globals: list[str] = []
    writes_fields: list[str] = []
    reads_fields: list[str] = []
    call_sites: list[dict[str, Any]] = []
    returns_list: list[dict[str, Any]] = []
    flags = {
        "unresolvedCount": 0,
        "dynamicCount": 0,
        "hasBranches": False,
        "hasLoops": False,
        "hasTry": False,
        "hasAwait": isinstance(node, ast.AsyncFunctionDef),
    }

    def note_call(cinfo: dict[str, Any] | None) -> None:
        if not cinfo:
            return
        st = cinfo.get("status")
        if st == "unresolved":
            flags["unresolvedCount"] += 1
        elif st == "dynamic":
            flags["dynamicCount"] += 1

    def compact_step(step: dict[str, Any], s_line: int, s_end: int) -> dict[str, Any]:
        if s_end and s_end != s_line:
            step["endLine"] = s_end
        return step

    def summarize_stmts(stmts: list[ast.stmt], limit: int, in_branch: bool) -> tuple[list[dict[str, Any]], int]:
        out: list[dict[str, Any]] = []
        total = 0
        for idx, st in enumerate(stmts):
            # Skip docstring Expr
            if idx == 0 and isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str):
                continue
            total += 1
            if len(out) >= limit:
                continue

            s_line = getattr(st, "lineno", 1)
            s_end = getattr(st, "end_lineno", s_line) or s_line

            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                nested_qual = f"{qualname}.{st.name}"
                base_nid = f"nested:{rel}:{nested_qual}"
                nid = base_nid if base_nid not in used_ids else f"{base_nid}@{s_line}"
                used_ids.add(nid)
                if nesting_depth < MAX_NESTING_DEPTH:
                    _extract_single_callable(
                        st,
                        callable_id=nid,
                        kind="nested_function",
                        qualname=nested_qual,
                        owner_class="",
                        parent_id=callable_id,
                        file_info=file_info,
                        all_files=all_files,
                        callable_index=callable_index,
                        nesting_depth=nesting_depth + 1,
                        out_callables=out_callables,
                        used_ids=used_ids,
                    )
                out.append(compact_step({
                    "kind": "nested_def",
                    "line": s_line,
                    "name": st.name,
                    "callableId": nid,
                }, s_line, s_end))
                continue

            if isinstance(st, ast.Assign):
                tgt = _unparse(st.targets[0], 36) if st.targets else ""
                op, expr_t, ins, cinfo, is_aw = _classify_expr(st.value, file_info, all_files, local_vars, owner_class, callable_index, var_types)
                note_call(cinfo)
                if is_aw:
                    flags["hasAwait"] = True
                is_attr_w = bool(st.targets and isinstance(st.targets[0], ast.Attribute) and isinstance(st.targets[0].value, ast.Name) and st.targets[0].value.id == "self")
                if is_attr_w and st.targets[0].attr not in writes_fields:
                    writes_fields.append(st.targets[0].attr)
                step: dict[str, Any] = {
                    "kind": "attr_write" if is_attr_w else "assign",
                    "line": s_line,
                    "target": tgt,
                    "op": op,
                    "expr": expr_t,
                }
                if ins:
                    step["inputs"] = ins
                if cinfo:
                    step["call"] = cinfo
                if is_aw:
                    step["isAwait"] = True
                out.append(compact_step(step, s_line, s_end))
                continue

            if isinstance(st, ast.AnnAssign):
                tgt = _unparse(st.target, 36)
                is_attr_w = isinstance(st.target, ast.Attribute) and isinstance(st.target.value, ast.Name) and st.target.value.id == "self"
                if is_attr_w and st.target.attr not in writes_fields:
                    writes_fields.append(st.target.attr)
                if st.value is not None:
                    op, expr_t, ins, cinfo, is_aw = _classify_expr(st.value, file_info, all_files, local_vars, owner_class, callable_index, var_types)
                    note_call(cinfo)
                    if is_aw:
                        flags["hasAwait"] = True
                    step = {
                        "kind": "attr_write" if is_attr_w else "assign",
                        "line": s_line,
                        "target": tgt,
                        "op": op,
                        "expr": expr_t,
                    }
                    if ins:
                        step["inputs"] = ins
                    if cinfo:
                        step["call"] = cinfo
                    if is_aw:
                        step["isAwait"] = True
                    out.append(compact_step(step, s_line, s_end))
                continue

            if isinstance(st, ast.AugAssign):
                tgt = _unparse(st.target, 36)
                op_map = {ast.Add: "add", ast.Sub: "subtract", ast.Mult: "multiply", ast.Div: "divide", ast.FloorDiv: "divide", ast.Mod: "remainder"}
                op_tag = op_map.get(type(st.op), "update")
                _, val_t, ins, cinfo, is_aw = _classify_expr(st.value, file_info, all_files, local_vars, owner_class, callable_index, var_types)
                note_call(cinfo)
                step = {
                    "kind": "update",
                    "line": s_line,
                    "target": tgt,
                    "op": op_tag,
                    "expr": _unparse(st, 68),
                    "rhs": val_t,
                }
                if ins:
                    step["inputs"] = ins
                if cinfo:
                    step["call"] = cinfo
                out.append(compact_step(step, s_line, s_end))
                continue

            if isinstance(st, ast.Expr):
                op, expr_t, ins, cinfo, is_aw = _classify_expr(st.value, file_info, all_files, local_vars, owner_class, callable_index, var_types)
                note_call(cinfo)
                if is_aw:
                    flags["hasAwait"] = True
                if cinfo or is_aw:
                    step = {
                        "kind": "call",
                        "line": s_line,
                        "op": op,
                        "expr": expr_t,
                    }
                    if ins:
                        step["inputs"] = ins
                    if cinfo:
                        step["call"] = cinfo
                    if is_aw:
                        step["isAwait"] = True
                    out.append(compact_step(step, s_line, s_end))
                continue

            if isinstance(st, ast.If):
                flags["hasBranches"] = True
                then_ops, _ = summarize_stmts(st.body, MAX_SUB_OPS, True)
                else_ops, _ = summarize_stmts(st.orelse, MAX_SUB_OPS, True) if st.orelse else ([], 0)
                step = {
                    "kind": "branch",
                    "line": s_line,
                    "condition": _unparse(st.test, 56),
                    "thenSteps": then_ops,
                }
                cond_ins = _collect_expr_inputs(st.test, local_vars, file_info)
                if cond_ins:
                    step["inputs"] = cond_ins
                if st.orelse:
                    step["hasElse"] = True
                if else_ops:
                    step["elseSteps"] = else_ops
                out.append(compact_step(step, s_line, s_end))
                continue

            if isinstance(st, (ast.For, ast.AsyncFor)):
                flags["hasLoops"] = True
                is_aw = isinstance(st, ast.AsyncFor)
                if is_aw:
                    flags["hasAwait"] = True
                body_ops, _ = summarize_stmts(st.body, MAX_SUB_OPS, True)
                step = {
                    "kind": "loop",
                    "loopKind": "for",
                    "line": s_line,
                    "target": _unparse(st.target, 32),
                    "iterExpr": _unparse(st.iter, 48),
                    "bodySteps": body_ops,
                }
                if is_aw:
                    step["isAsync"] = True
                loop_ins = _collect_expr_inputs(st.iter, local_vars, file_info)
                if loop_ins:
                    step["inputs"] = loop_ins
                out.append(compact_step(step, s_line, s_end))
                continue

            if isinstance(st, ast.While):
                flags["hasLoops"] = True
                body_ops, _ = summarize_stmts(st.body, MAX_SUB_OPS, True)
                out.append(compact_step({
                    "kind": "loop",
                    "loopKind": "while",
                    "line": s_line,
                    "condition": _unparse(st.test, 48),
                    "bodySteps": body_ops,
                }, s_line, s_end))
                continue

            if isinstance(st, (ast.With, ast.AsyncWith)):
                is_aw = isinstance(st, ast.AsyncWith)
                if is_aw:
                    flags["hasAwait"] = True
                body_ops, _ = summarize_stmts(st.body, MAX_SUB_OPS, in_branch)
                ctx_str = ", ".join(_unparse(item.context_expr, 36) for item in st.items[:2])
                as_vars = ", ".join(_unparse(item.optional_vars, 24) for item in st.items[:2] if item.optional_vars)
                step = {
                    "kind": "with",
                    "line": s_line,
                    "context": ctx_str,
                    "bodySteps": body_ops,
                }
                if is_aw:
                    step["isAsync"] = True
                if as_vars:
                    step["asVar"] = as_vars
                out.append(compact_step(step, s_line, s_end))
                continue

            if isinstance(st, ast.Try):
                flags["hasTry"] = True
                body_ops, _ = summarize_stmts(st.body, MAX_SUB_OPS, True)
                handlers = [_unparse(h.type, 28) or "Exception" for h in st.handlers[:4]]
                step = {
                    "kind": "try",
                    "line": s_line,
                    "handlers": handlers,
                    "bodySteps": body_ops,
                }
                if st.finalbody:
                    step["hasFinally"] = True
                out.append(compact_step(step, s_line, s_end))
                continue

            if isinstance(st, ast.Return):
                op, expr_t, ins, cinfo, is_aw = _classify_expr(st.value, file_info, all_files, local_vars, owner_class, callable_index, var_types)
                note_call(cinfo)
                if is_aw:
                    flags["hasAwait"] = True
                if len(returns_list) < MAX_RETURNS:
                    r_item: dict[str, Any] = {
                        "line": s_line,
                        "expr": expr_t or "None",
                    }
                    if in_branch:
                        r_item["inBranch"] = True
                    returns_list.append(r_item)
                step = {
                    "kind": "return",
                    "line": s_line,
                    "op": op,
                    "expr": expr_t or "None",
                }
                if in_branch:
                    step["inBranch"] = True
                if ins:
                    step["inputs"] = ins
                if cinfo:
                    step["call"] = cinfo
                if is_aw:
                    step["isAwait"] = True
                out.append(compact_step(step, s_line, s_end))
                continue

            if isinstance(st, ast.Raise):
                out.append(compact_step({
                    "kind": "raise",
                    "line": s_line,
                    "expr": _unparse(st.exc, 56) or "re-raise",
                }, s_line, s_end))
                continue

        return out, total

    steps, total_ops = summarize_stmts(node.body, MAX_CALLABLE_OPS, False)

    # Scan for module globals/constants & self.<attr> reads
    for sub in ast.walk(node):
        if isinstance(sub, ast.Attribute) and isinstance(sub.value, ast.Name) and sub.value.id == "self":
            if isinstance(sub.ctx, ast.Load) and sub.attr not in reads_fields:
                reads_fields.append(sub.attr)
        elif isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Load):
            if sub.id not in local_vars and (sub.id in constants or sub.id in bindings):
                if sub.id not in reads_globals and len(reads_globals) < 12:
                    reads_globals.append(sub.id)

    compact_limits: dict[str, Any] = {"totalTopOps": total_ops}
    for k, v in flags.items():
        if v:
            compact_limits[k] = v
    if total_ops > MAX_CALLABLE_OPS:
        compact_limits["stepsTruncated"] = True

    rec: dict[str, Any] = {
        "id": callable_id,
        "kind": kind,
        "name": node.name,
        "qualname": qualname,
        "line": node.lineno,
        "endLine": getattr(node, "end_lineno", node.lineno) or node.lineno,
        "params": params,
        "steps": steps,
        "returnsList": returns_list,
        "limits": compact_limits,
    }
    if isinstance(node, ast.AsyncFunctionDef):
        rec["isAsync"] = True
    if owner_class:
        rec["ownerClass"] = owner_class
    if parent_id:
        rec["parentId"] = parent_id
    if node.returns:
        rec["returns"] = _unparse(node.returns, 48)
    if first_doc:
        rec["docstring"] = first_doc
    if reads_globals:
        rec["readsGlobals"] = reads_globals
    if writes_fields:
        rec["writesFields"] = writes_fields[:12]
    if reads_fields:
        rec["readsFields"] = reads_fields[:12]

    out_callables.append(rec)
    return rec


def extract_all_file_callables(all_files: dict[str, dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    """Extract ordered, grounded static facts for every function, method, and nested function per file."""
    callable_index = _build_callable_index(all_files)
    result: dict[str, list[dict[str, Any]]] = {}

    for rel in sorted(all_files.keys()):
        info = all_files[rel]
        tree = info.get("tree")
        if tree is None:
            result[rel] = []
            continue

        out_callables: list[dict[str, Any]] = []
        used_ids: set[str] = set()

        for stmt in tree.body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                cid = f"fn:{rel}:{stmt.name}"
                if cid in used_ids:
                    cid = f"{cid}@{stmt.lineno}"
                used_ids.add(cid)
                _extract_single_callable(
                    stmt,
                    callable_id=cid,
                    kind="function",
                    qualname=stmt.name,
                    owner_class="",
                    parent_id="",
                    file_info=info,
                    all_files=all_files,
                    callable_index=callable_index,
                    nesting_depth=0,
                    out_callables=out_callables,
                    used_ids=used_ids,
                )
            elif isinstance(stmt, ast.ClassDef):
                cls_id = f"cls:{rel}:{stmt.name}"
                for item in stmt.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        qual = f"{stmt.name}.{item.name}"
                        mid = f"method:{rel}:{qual}"
                        if mid in used_ids:
                            mid = f"{mid}@{item.lineno}"
                        used_ids.add(mid)
                        _extract_single_callable(
                            item,
                            callable_id=mid,
                            kind="method",
                            qualname=qual,
                            owner_class=stmt.name,
                            parent_id=cls_id,
                            file_info=info,
                            all_files=all_files,
                            callable_index=callable_index,
                            nesting_depth=0,
                            out_callables=out_callables,
                            used_ids=used_ids,
                        )

        result[rel] = out_callables

    return result
