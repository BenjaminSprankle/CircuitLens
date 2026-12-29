"""
Pure-AST static integration evidence extractor for Python.
Extracts explicit routes, SSE endpoints, server port bindings, HTTP clients,
verified __file__/workspace-relative subprocess entrypoints, and ctypes/cffi native loads.
Never executes project code; ignores comments, dynamic strings, and shell-string guesses.
"""

from __future__ import annotations

import ast
from pathlib import Path
from typing import Any

if __package__:
    from .resource_refs import PathRef, _Extractor
else:
    from resource_refs import PathRef, _Extractor

HTTP_METHODS = frozenset({"GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"})


def _const_str(node: ast.AST | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _const_int(node: ast.AST | None) -> int | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, int) and not isinstance(node.value, bool):
        return node.value
    return None


def _attr_parts(node: ast.AST | None) -> list[str]:
    parts: list[str] = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
        parts.reverse()
        return parts
    return []


def _scope_nodes(stmts: list[ast.stmt]):
    pending = list(reversed(stmts))
    while pending:
        node = pending.pop()
        yield node
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            pending.extend(reversed(list(ast.iter_child_nodes(node))))


def _stable_assignments(stmts: list[ast.stmt]) -> dict[str, ast.expr]:
    """Only alias straight-line, singly assigned names in the current scope."""
    counts: dict[str, int] = {}
    mutated = set()
    for node in _scope_nodes(stmts):
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            counts[node.id] = counts.get(node.id, 0) + 1
        elif isinstance(node, (ast.Attribute, ast.Subscript)) and isinstance(node.ctx, (ast.Store, ast.Del)):
            root = node.value
            while isinstance(root, (ast.Attribute, ast.Subscript)):
                root = root.value
            if isinstance(root, ast.Name):
                mutated.add(root.id)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            counts[node.name] = counts.get(node.name, 0) + 1
    aliases: dict[str, ast.expr] = {}
    for st in stmts:
        if isinstance(st, ast.Assign) and len(st.targets) == 1:
            target = st.targets[0]
        elif isinstance(st, ast.AnnAssign):
            target = st.target
        else:
            continue
        if isinstance(target, ast.Name) and st.value is not None and counts.get(target.id) == 1:
            aliases[target.id] = st.value
    for name in mutated:
        for _ in range(6):
            value = aliases.pop(name, None)
            while isinstance(value, (ast.Attribute, ast.Subscript)):
                value = value.value
            if not isinstance(value, ast.Name):
                break
            name = value.id
    return aliases


def _follow_alias(node: ast.AST | None, assignments: dict[str, ast.expr]) -> ast.AST | None:
    for _ in range(6):
        if not isinstance(node, ast.Name) or node.id not in assignments:
            return node
        value = assignments[node.id]
        if (value.lineno, value.col_offset) >= (node.lineno, node.col_offset):
            return None
        node = value
    return None


def _single_returned_name(stmts: list[ast.stmt]) -> str | None:
    """Return the unique identifier returned directly by a function body, if unambiguously single-assigned."""
    rets = [n.value for n in _scope_nodes(stmts) if isinstance(n, ast.Return) and n.value is not None]
    if len(rets) != 1 or not isinstance(rets[0], ast.Name):
        return None
    name = rets[0].id
    writes = sum(
        1 for n in _scope_nodes(stmts)
        if (isinstance(n, ast.Name) and n.id == name and isinstance(n.ctx, (ast.Store, ast.Del)))
        or (isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and n.name == name)
    )
    return name if writes == 1 else None


def _full_call(node: ast.AST, aliases: dict[str, str]) -> str:
    parts = _attr_parts(node.func) if isinstance(node, ast.Call) else []
    return ".".join([aliases.get(parts[0], parts[0]), *parts[1:]]) if parts else ""


def _config_constructor_uses(tree: ast.Module, imports: dict[str, tuple[str, str, int]]) -> list[dict]:
    """Describe imported constructors called with a field of a loaded config."""
    scopes = [(tree.body, None, None)]
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            scopes.append((node.body, None, node))
        elif isinstance(node, ast.ClassDef):
            scopes.extend((m.body, node.name if m.name == "__init__" else None, m) for m in node.body
                          if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef)))
    constructions = []
    call_scopes = []
    for body, owner, fn in scopes:
        assigned = _stable_assignments(body)
        params = fn.args.posonlyargs + fn.args.args if fn else []
        writes = {n.id for n in _scope_nodes(body) if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del))}
        parameter_names = {p.arg for p in params}
        for node in _scope_nodes(body):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id not in writes and
                    node.func.id not in parameter_names):
                call_scopes.append((owner, params, writes, assigned, node))
                if owner is None:
                    constructions.append((node.func.id, node, assigned, writes))

    def loader(expr, assigned, writes):
        expr = _follow_alias(expr, assigned)
        if (isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name) and
                expr.func.id not in writes and expr.func.id in imports and not expr.args and not expr.keywords):
            return imports[expr.func.id]
        return None

    uses = []
    for owner, params, writes, assigned, call in call_scopes:
        imported = imports.get(call.func.id)
        if imported is None or any(isinstance(a, ast.Starred) for a in call.args) or any(k.arg is None for k in call.keywords):
            continue
        for slot, expression in enumerate([*call.args, *(k.value for k in call.keywords)]):
            expression = _follow_alias(expression, assigned)
            config = _follow_alias(expression.value, assigned) if isinstance(expression, ast.Attribute) else None
            sources = {loader(config, assigned, writes | {p.arg for p in params})}
            if owner and isinstance(config, ast.Name) and config.id not in writes:
                param_index = next((i - 1 for i, p in enumerate(params) if p.arg == config.id), -1)
                if param_index >= 0:
                    sources = set()
                    for name, constructor, env, assigned_names in constructions:
                        if name != owner:
                            continue
                        argument = next((k.value for k in constructor.keywords if k.arg == config.id),
                                        constructor.args[param_index] if param_index < len(constructor.args) else None)
                        sources.add(loader(argument, env, assigned_names))
            source = next(iter(sources)) if len(sources) == 1 else None
            uses.append({
                "classLine": imported[2], "className": imported[1],
                "paramIndex": slot if slot < len(call.args) else None,
                "param": call.keywords[slot - len(call.args)].arg if slot >= len(call.args) else None,
                **({"configAttr": expression.attr, "loaderLine": source[2], "loaderName": source[1]}
                   if source and isinstance(expression, ast.Attribute) else {}),
            })
            if len(uses) >= 128:
                return []
    return uses


def _join_url_prefix(prefix: str, route: str) -> str:
    p = (prefix or "").strip().rstrip("/")
    r = (route or "").strip()
    if not r.startswith("/"):
        r = "/" + r
    if not p or p == "/":
        return r
    return f"{p}{r}" if r != "/" else p


def _collect_imports(tree: ast.Module) -> tuple[dict[str, str], dict[str, tuple[str, str, int]], set[str], set[str]]:
    """Return alias_map (local -> full module/symbol), import_sources (local -> (mod, sym, line)), pathlib Path names, pathlib mod names."""
    aliases: dict[str, str] = {}
    import_sources: dict[str, tuple[str, str, int]] = {}
    path_names: set[str] = set()
    pathlib_names: set[str] = set()
    for st in tree.body:
        if isinstance(st, ast.Import):
            for a in st.names:
                local = a.asname or a.name.split(".")[0]
                aliases[local] = a.name if a.asname else local
                import_sources[local] = (a.name, "*", st.lineno)
                if a.name == "pathlib" and a.asname is None:
                    pathlib_names.add("pathlib")
                elif a.name == "pathlib" and a.asname:
                    pathlib_names.add(a.asname)
        elif isinstance(st, ast.ImportFrom) and st.module:
            for a in st.names:
                if a.name == "*":
                    continue
                local = a.asname or a.name
                aliases[local] = f"{st.module}.{a.name}"
                import_sources[local] = (st.module, a.name, st.lineno)
                if st.module == "pathlib" and a.name == "Path":
                    path_names.add(local)
    return aliases, import_sources, path_names, pathlib_names


def _eval_static_file_path(
    node: ast.AST | None,
    file_parts: tuple[str, ...],
    aliases: dict[str, str],
    path_names: set[str],
    pathlib_names: set[str],
    str_vars: dict[str, tuple[str, str]] | None = None,
    depth: int = 0,
) -> tuple[str | None, str | None]:
    """
    Resolve static __file__-rooted Path expressions or os.path.join(os.path.dirname(__file__), ...).
    Returns (rel_posix_from_workspace, path_mode) or (None, None).
    """
    if node is None or depth > 12 or not file_parts:
        return None, None

    if isinstance(node, ast.Name):
        if str_vars and node.id in str_vars:
            return str_vars[node.id]
        return None, None

    lit = _const_str(node)
    if lit is not None:
        clean = lit.replace("\\", "/").strip()
        if not clean or clean.startswith("/") or (len(clean) >= 2 and clean[1] == ":") or "\x00" in clean:
            return None, None
        return clean, "literal"

    # Path(...) wrapper or str(Path(...))
    if isinstance(node, ast.Call):
        parts = _attr_parts(node.func)
        joined = ".".join(parts)
        if len(node.args) == 1 and isinstance(node.func, ast.Name) and node.func.id == "str" and not node.keywords:
            return _eval_static_file_path(node.args[0], file_parts, aliases, path_names, pathlib_names, str_vars, depth + 1)

        is_path_ctor = (
            (len(parts) == 1 and parts[0] in path_names)
            or (len(parts) == 2 and parts[0] in pathlib_names and parts[1] == "Path")
        )
        if is_path_ctor and len(node.args) == 1 and not node.keywords:
            arg = node.args[0]
            if isinstance(arg, ast.Name) and arg.id == "__file__":
                return "/".join(file_parts), "file_anchor"
            return _eval_static_file_path(arg, file_parts, aliases, path_names, pathlib_names, str_vars, depth + 1)

        # os.path.dirname(__file__)
        if joined in ("os.path.dirname", "dirname") and len(node.args) == 1:
            arg = node.args[0]
            if isinstance(arg, ast.Name) and arg.id == "__file__":
                return "/".join(file_parts[:-1]), "file_rel"
            inner, _ = _eval_static_file_path(arg, file_parts, aliases, path_names, pathlib_names, str_vars, depth + 1)
            if inner is not None:
                segs = [s for s in inner.split("/") if s]
                if segs:
                    return "/".join(segs[:-1]), "file_rel"

        # os.path.join(base, "sub", ...)
        if joined in ("os.path.join", "path.join", "join") and len(node.args) >= 2:
            base, mode = _eval_static_file_path(node.args[0], file_parts, aliases, path_names, pathlib_names, str_vars, depth + 1)
            if base is None or mode == "literal":
                return None, None
            segs = [s for s in base.split("/") if s]
            for a in node.args[1:]:
                sval = _const_str(a)
                if sval is None or sval.startswith("/") or (len(sval) >= 2 and sval[1] == ":") or "\x00" in sval:
                    return None, None
                for seg in sval.replace("\\", "/").split("/"):
                    if not seg or seg == ".":
                        continue
                    if seg == "..":
                        if not segs:
                            return None, None
                        segs.pop()
                    else:
                        segs.append(seg)
            return "/".join(segs), "file_rel"

    # Path(__file__).resolve()
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "resolve" and not node.args and not node.keywords:
        return _eval_static_file_path(node.func.value, file_parts, aliases, path_names, pathlib_names, str_vars, depth + 1)

    # .parent
    if isinstance(node, ast.Attribute) and node.attr == "parent":
        base, mode = _eval_static_file_path(node.value, file_parts, aliases, path_names, pathlib_names, str_vars, depth + 1)
        if base is None or mode not in ("file_anchor", "file_rel"):
            return None, None
        segs = [s for s in base.split("/") if s]
        if not segs:
            return None, None
        return "/".join(segs[:-1]), "file_rel"

    # .parents[k]
    if (
        isinstance(node, ast.Subscript)
        and isinstance(node.value, ast.Attribute)
        and node.value.attr == "parents"
    ):
        idx = _const_int(node.slice)
        if idx is None or idx < 0:
            return None, None
        base, mode = _eval_static_file_path(node.value.value, file_parts, aliases, path_names, pathlib_names, str_vars, depth + 1)
        if base is None or mode not in ("file_anchor", "file_rel"):
            return None, None
        segs = [s for s in base.split("/") if s]
        steps = idx + 1 if mode == "file_anchor" else idx
        if steps > len(segs):
            return None, None
        return "/".join(segs[: len(segs) - steps]), "file_rel"

    # base / "sub"
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        base, mode = _eval_static_file_path(node.left, file_parts, aliases, path_names, pathlib_names, str_vars, depth + 1)
        seg_lit = _const_str(node.right)
        if base is None or mode != "file_rel" or seg_lit is None:
            return None, None
        if seg_lit.startswith("/") or (len(seg_lit) >= 2 and seg_lit[1] == ":") or "\x00" in seg_lit:
            return None, None
        segs = [s for s in base.split("/") if s]
        for seg in seg_lit.replace("\\", "/").split("/"):
            if not seg or seg == ".":
                continue
            if seg == "..":
                if not segs:
                    return None, None
                segs.pop()
            else:
                segs.append(seg)
        return "/".join(segs), "file_rel"

    return None, None


def _has_sse_response_evidence(fn_node: ast.FunctionDef | ast.AsyncFunctionDef, decorator_call: ast.Call | None = None) -> bool:
    if decorator_call:
        for kw in decorator_call.keywords:
            if kw.arg == "media_type" and _const_str(kw.value) == "text/event-stream":
                return True
    for sub in ast.walk(fn_node):
        if isinstance(sub, ast.Call):
            parts = _attr_parts(sub.func)
            name = parts[-1] if parts else ""
            if name in ("EventSourceResponse", "SseEmitter"):
                return True
            if name in ("StreamingResponse", "Response"):
                for kw in sub.keywords:
                    if kw.arg in ("media_type", "mimetype") and _const_str(kw.value) == "text/event-stream":
                        return True
    return False


def _is_sys_executable(node: ast.AST | None, aliases: dict[str, str]) -> bool:
    parts = _attr_parts(node)
    if parts == ["sys", "executable"] and aliases.get("sys") == "sys":
        return True
    if parts == ["executable"] and aliases.get("executable") == "sys.executable":
        return True
    lit = _const_str(node)
    if lit in ("python", "python3", "py"):
        return True
    return False


def _is_dataclass(cls_node: ast.ClassDef) -> bool:
    for d in cls_node.decorator_list:
        if isinstance(d, ast.Name) and d.id == "dataclass":
            return True
        if isinstance(d, ast.Attribute) and d.attr == "dataclass":
            return True
        if isinstance(d, ast.Call):
            fn = d.func
            if (isinstance(fn, ast.Name) and fn.id == "dataclass") or (
                isinstance(fn, ast.Attribute) and fn.attr == "dataclass"
            ):
                return True
    return False


def _extract_settings_and_configs(
    tree: ast.Module,
    aliases: dict[str, str],
    module_path_vars: dict[str, tuple[str, str]],
    file_parts: tuple[str, ...],
    path_names: set[str],
    pathlib_names: set[str],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """
    Extract @dataclass endpoint settings classes (with default scheme/host/port and URL builder method)
    and JSON config bindings from loader functions (e.g. `load_config` reading `DEFAULT_CONFIG_PATH`).
    """
    settings_classes: list[dict[str, Any]] = []
    settings_by_name: dict[str, dict[str, Any]] = {}

    for st in tree.body:
        if not isinstance(st, ast.ClassDef) or not _is_dataclass(st):
            continue
        defaults: dict[str, Any] = {}
        base_url_methods: list[str] = []
        base_url_properties: list[str] = []
        path_url_methods: list[str] = []
        endpoint_fields: dict[str, str] = {}
        annotated = [item.target.id for item in st.body
                     if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name)]
        for item in st.body:
            if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name) and item.value is not None:
                fname = item.target.id
                if isinstance(item.value, ast.Constant) and isinstance(item.value.value, (str, int)) and not isinstance(item.value.value, bool):
                    defaults[fname] = item.value.value
            elif isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                # Look for `return f"{self.scheme}://{self.host}:{self.port}"`
                rets = [b.value for b in item.body if isinstance(b, ast.Return) and isinstance(b.value, ast.JoinedStr)]
                if len(rets) == 1 and rets[0] is not None:
                    parts_ok = True
                    attrs_used: list[str] = []
                    for val in rets[0].values:
                        if isinstance(val, ast.FormattedValue) and isinstance(val.value, ast.Attribute) and isinstance(val.value.value, ast.Name) and val.value.value.id == "self":
                            attrs_used.append(val.value.attr)
                        elif isinstance(val, ast.Constant) and isinstance(val.value, str):
                            continue
                        else:
                            parts_ok = False
                            break
                    if parts_ok and "host" in attrs_used and "port" in attrs_used:
                        base_url_methods.append(item.name)
                        if [_attr_parts(d) for d in item.decorator_list] == [["property"]]:
                            base_url_properties.append(item.name)
                    values = rets[0].values
                    args = item.args.posonlyargs + item.args.args
                    if len(values) != 6 or len(args) != 2 or _const_str(values[1]) != "://" or _const_str(values[3]) != ":":
                        continue
                    children = [values[i] for i in (0, 2, 4, 5)]
                    if not all(isinstance(v, ast.FormattedValue) and v.conversion == -1 and v.format_spec is None for v in children):
                        continue
                    attrs = [_attr_parts(v.value) for v in children[:3]]
                    if not all(len(p) == 2 and p[0] == args[0].arg and p[1] in annotated for p in attrs):
                        continue
                    path_value = _follow_alias(children[3].value, _stable_assignments(item.body))
                    route_param = args[1].arg
                    if (isinstance(path_value, ast.IfExp) and
                            _attr_parts(path_value.body) == [route_param] and
                            isinstance(path_value.orelse, ast.JoinedStr) and len(path_value.orelse.values) == 2 and
                            _const_str(path_value.orelse.values[0]) == "/" and
                            isinstance(path_value.orelse.values[1], ast.FormattedValue) and
                            _attr_parts(path_value.orelse.values[1].value) == [route_param]):
                        path_value = path_value.body
                    if _attr_parts(path_value) != [route_param]:
                        continue
                    fields = dict(zip(("scheme", "host", "port"), (p[1] for p in attrs)))
                    if len(set(fields.values())) != 3 or (endpoint_fields and endpoint_fields != fields):
                        continue
                    endpoint_fields = fields
                    path_url_methods.append(item.name)
        if ("host" in defaults and "port" in defaults) or path_url_methods or base_url_methods:
            rec = {
                "name": st.name,
                "line": st.lineno,
                "fields": defaults,
                "baseUrlMethods": base_url_methods,
                "baseUrlProperties": base_url_properties,
                "pathUrlMethods": path_url_methods,
            }
            settings_classes.append(rec)
            settings_by_name[st.name] = rec
            if path_url_methods:
                rec["constructorFields"] = annotated
                rec["endpointFields"] = endpoint_fields

    # Scan small local helper functions like `_merge_section(raw, key)` -> section accessor
    merge_helpers: set[str] = set()
    for st in tree.body:
        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)) and len(st.args.args) == 2:
            p0, p1 = st.args.args[0].arg, st.args.args[1].arg
            txt = ast.unparse(st) if hasattr(ast, "unparse") else ""
            if f"{p0}.get({p1})" in txt:
                merge_helpers.add(st.name)

    def _const_from_expr(expr: ast.AST | None, str_vars: dict[str, str], sect_vars: dict[str, str]) -> tuple[str | None, Any]:
        """Extract `(json_section_name_or_None, fallback_const)` from `sec.get(key, default)` or `int(os.environ.get(..., sec.get(...)))`."""
        if expr is None:
            return None, None
        if isinstance(expr, ast.Constant) and isinstance(expr.value, (str, int)) and not isinstance(expr.value, bool):
            return None, expr.value
        if isinstance(expr, ast.Call):
            fn = expr.func
            if isinstance(fn, ast.Name) and fn.id in ("str", "int", "float", "bool") and len(expr.args) == 1:
                return _const_from_expr(expr.args[0], str_vars, sect_vars)
            # os.environ.get("VAR", fallback_expr)
            fparts = _attr_parts(fn)
            if fparts in (["os", "environ", "get"], ["os", "getenv"]) and len(expr.args) >= 2:
                return _const_from_expr(expr.args[1], str_vars, sect_vars)
            if isinstance(fn, ast.Attribute) and fn.attr == "get" and isinstance(fn.value, ast.Name) and fn.value.id in sect_vars:
                key_s = _const_str(expr.args[0]) if expr.args else None
                fb = _const_str(expr.args[1]) if len(expr.args) > 1 else _const_int(expr.args[1]) if len(expr.args) > 1 else None
                return (f"{sect_vars[fn.value.id]}.{key_s}" if key_s else None), fb
        return None, None

    config_bindings: list[dict[str, Any]] = []
    for st in tree.body:
        if not isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        # Detect unambiguous JSON config path used in this function (from DEFAULT_CONFIG_PATH etc.)
        cfg_paths_used: set[str] = set()
        for sub in ast.walk(st):
            if isinstance(sub, ast.Name) and sub.id in module_path_vars:
                p_rel, p_mode = module_path_vars[sub.id]
                if p_mode == "file_rel" and p_rel.endswith(".json"):
                    cfg_paths_used.add(p_rel)
        if len(cfg_paths_used) != 1:
            continue
        only_cfg_path = next(iter(cfg_paths_used))
        sect_vars: dict[str, str] = {}
        for b in st.body:
            if isinstance(b, ast.Assign) and len(b.targets) == 1 and isinstance(b.targets[0], ast.Name) and isinstance(b.value, ast.Call):
                cname = b.value.func.id if isinstance(b.value.func, ast.Name) else (b.value.func.attr if isinstance(b.value.func, ast.Attribute) else "")
                if cname in merge_helpers and len(b.value.args) >= 2:
                    sec_lit = _const_str(b.value.args[1])
                    if sec_lit:
                        sect_vars[b.targets[0].id] = sec_lit
                elif cname == "get" and len(b.value.args) >= 1:
                    sec_lit = _const_str(b.value.args[0])
                    if sec_lit:
                        sect_vars[b.targets[0].id] = sec_lit
        if not sect_vars:
            continue

        # Look for SettingsClass(...) constructions (either direct or inside ConfigClass(attr=SettingsClass(...)))
        for b in st.body:
            if isinstance(b, (ast.Assign, ast.Return)) and isinstance(b.value, ast.Call):
                # Keyword args constructing root config object: AppConfig(backend=BackendSettings(...), java=JavaServiceSettings(...))
                root_cls_parts = _attr_parts(b.value.func)
                root_cls_name = root_cls_parts[-1] if root_cls_parts else None
                for kw in b.value.keywords:
                    if not kw.arg or not isinstance(kw.value, ast.Call):
                        continue
                    sub_parts = _attr_parts(kw.value.func)
                    sub_cls = sub_parts[-1] if sub_parts else None
                    if not sub_cls or sub_cls not in settings_by_name:
                        continue
                    field_sources: dict[str, Any] = {}
                    fallbacks: dict[str, Any] = dict(settings_by_name[sub_cls]["fields"])
                    section_name: str | None = None
                    for skw in kw.value.keywords:
                        if skw.arg in ("scheme", "host", "port"):
                            sec_ref, fb = _const_from_expr(skw.value, {}, sect_vars)
                            if sec_ref and "." in sec_ref:
                                sname, kname = sec_ref.split(".", 1)
                                section_name = sname
                                field_sources[skw.arg] = kname
                            if fb is not None:
                                fallbacks[skw.arg] = fb
                    if section_name:
                        config_bindings.append({
                            "configFn": st.name,
                            "configClass": root_cls_name,
                            "attrName": kw.arg,
                            "settingsClass": sub_cls,
                            "configPath": only_cfg_path,
                            "section": section_name,
                            "fieldKeys": field_sources,
                            "defaults": fallbacks,
                            "line": b.lineno,
                        })

    # Trace exact JSON access paths for constructor-composed endpoint objects.
    # Source-root options and env overrides produce conditional configuration.
    root_helpers: dict[str, tuple[str, str]] = {}
    for fn in tree.body:
        if not isinstance(fn, ast.FunctionDef) or fn.decorator_list or fn.args.args or fn.args.posonlyargs or fn.args.kwonlyargs:
            continue
        if not fn.body or not isinstance(fn.body[-1], ast.Return):
            continue
        preceding = fn.body[:-1]
        if preceding:
            if (len(preceding) != 2 or not isinstance(preceding[0], ast.Assign) or
                    _full_call(preceding[0].value, aliases) not in ("os.environ.get", "os.getenv") or
                    len(preceding[0].targets) != 1 or not isinstance(preceding[1], ast.If) or
                    _attr_parts(preceding[1].test) != _attr_parts(preceding[0].targets[0]) or
                    not all(isinstance(s, ast.Return) for s in preceding[1].body) or preceding[1].orelse):
                continue
        p, mode = _eval_static_file_path(fn.body[-1].value, file_parts, aliases, path_names, pathlib_names, module_path_vars)
        if p is not None and mode == "file_rel":
            root_helpers[fn.name] = (p, "conditional" if preceding else mode)

    def bind_json_loader(fn: ast.FunctionDef | ast.AsyncFunctionDef):
        assigned = _stable_assignments(fn.body)
        shadowed = {n.id for n in _scope_nodes(fn.body) if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del))}
        known_paths = {k: v for k, v in module_path_vars.items() if k not in shadowed}
        optional = {a.arg for a, val in zip(reversed(fn.args.posonlyargs + fn.args.args), reversed(fn.args.defaults))
                    if isinstance(val, ast.Constant) and val.value is None and a.arg not in shadowed}
        conditional = set()
        for name, expr in assigned.items():
            arg = expr
            if (isinstance(arg, ast.Call) and isinstance(arg.func, ast.Attribute) and arg.func.attr == "resolve" and
                    not arg.args and not arg.keywords):
                arg = arg.func.value
            override = isinstance(arg, ast.BoolOp) and isinstance(arg.op, ast.Or) and len(arg.values) == 2 and (
                isinstance(arg.values[0], ast.Name) and arg.values[0].id in optional)
            if override:
                arg = arg.values[1]
            if (isinstance(arg, ast.Call) and isinstance(arg.func, ast.Name) and
                    arg.func.id in root_helpers and arg.func.id not in shadowed and not arg.args and not arg.keywords):
                p, mode = root_helpers[arg.func.id]
                known_paths[name] = (p, "file_rel")
                if override or mode == "conditional":
                    conditional.add(name)
            else:
                p, mode = _eval_static_file_path(expr, file_parts, aliases, path_names, pathlib_names, known_paths)
                if p is not None and mode == "file_rel":
                    known_paths[name] = (p, mode)
                    if any(isinstance(n, ast.Name) and n.id in conditional for n in ast.walk(expr)):
                        conditional.add(name)

        def json_origin(expr, depth=0):
            expr = _follow_alias(expr, assigned)
            if depth > 8:
                return None
            if isinstance(expr, ast.Subscript):
                former = json_origin(expr.value, depth + 1)
                key = _const_str(_follow_alias(expr.slice, assigned))
                return (former[0], (*former[1], key), former[2]) if former and key else None
            if _full_call(expr, aliases) != "json.loads" or len(expr.args) != 1:
                return None
            read = _follow_alias(expr.args[0], assigned)
            if not isinstance(read, ast.Call) or not isinstance(read.func, ast.Attribute) or read.func.attr != "read_text":
                return None
            read_root = read.func.value
            rel, mode = _eval_static_file_path(read_root, file_parts, aliases, path_names, pathlib_names, known_paths)
            if mode != "file_rel" or rel is None or not rel.endswith(".json"):
                return None
            return rel, (), any(isinstance(n, ast.Name) and n.id in conditional for n in ast.walk(read_root))

        returns = [n for n in _scope_nodes(fn.body) if isinstance(n, ast.Return)]
        if len(returns) != 1 or fn.body[-1] is not returns[0]:
            return
        config = _follow_alias(returns[0].value, assigned)
        if not isinstance(config, ast.Call) or not isinstance(config.func, ast.Name):
            return
        for kw in config.keywords:
            endpoint = _follow_alias(kw.value, assigned)
            if not isinstance(endpoint, ast.Call) or not isinstance(endpoint.func, ast.Name) or not kw.arg:
                continue
            schema = settings_by_name.get(endpoint.func.id, {})
            fields = schema.get("constructorFields", [])
            semantic_fields = schema.get("endpointFields")
            if not semantic_fields or endpoint.func.id in shadowed or len(endpoint.args) > len(fields):
                continue
            exprs = dict(zip(fields, endpoint.args))
            exprs.update({a.arg: a.value for a in endpoint.keywords if a.arg})
            origins = {}
            for key, field in semantic_fields.items():
                expr = _follow_alias(exprs.get(field), assigned)
                if (isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name) and expr.func.id in ("str", "int") and
                        expr.func.id not in shadowed and len(expr.args) == 1 and not expr.keywords):
                    expr = expr.args[0]
                origins[key] = json_origin(expr)
            if not all(origins.values()) or any(not o[1] for o in origins.values()):
                continue
            sections = {(o[0], o[1][:-1]) for o in origins.values()}
            if len(sections) != 1:
                continue
            config_path, section_path = next(iter(sections))
            config_bindings.append({
                "configFn": fn.name, "configClass": config.func.id, "attrName": kw.arg,
                "settingsClass": endpoint.func.id, "configPath": config_path, "section": list(section_path),
                "fieldKeys": {key: o[1][-1] for key, o in origins.items()},
                "conditional": any(o[2] for o in origins.values()), "line": endpoint.lineno,
            })

    for fn in tree.body:
        if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)) and fn.body:
            bind_json_loader(fn)
    return settings_classes, config_bindings


def extract_python_integration_refs(
    rel_path: str,
    tree: ast.Module | None,
    imported_consts: dict[str, Any] | None = None,
) -> dict[str, Any]:
    empty: dict[str, Any] = {
        "routes": [],
        "routerMounts": [],
        "serverListens": [],
        "httpRequests": [],
        "subprocesses": [],
        "nativeLoads": [],
        "settingsClasses": [],
        "configBindings": [],
    }
    if tree is None or not rel_path:
        return empty

    file_parts = tuple(p for p in rel_path.replace("\\", "/").split("/") if p)
    aliases, import_sources, path_names, pathlib_names = _collect_imports(tree)

    routes: list[dict[str, Any]] = []
    router_mounts: list[dict[str, Any]] = []
    server_listens: list[dict[str, Any]] = []
    http_requests: list[dict[str, Any]] = []
    subprocesses: list[dict[str, Any]] = []
    native_loads: list[dict[str, Any]] = []
    native_paths = None

    def native_target(arg, stmts, rebound):
        nonlocal native_paths
        if _const_str(arg) is not None:
            return _const_str(arg), "name"
        if native_paths is None:
            native_paths = _Extractor(rel_path, tree, imported_consts)
            native_paths.extract_top_consts()
        env = {k: v for k, v in native_paths.module_env.items() if k not in rebound}
        unknown = set(rebound) | native_paths.mod_shadowed
        for name, value in _stable_assignments(stmts).items():
            if (value.lineno, value.col_offset) >= (arg.lineno, arg.col_offset):
                continue
            stat, conditional = native_paths.eval_value(value, env, unknown)
            if stat is not None:
                env[name] = (stat, conditional)
                unknown.discard(name)
        result, conditional = native_paths.eval_value(arg, env, unknown)
        if not conditional and isinstance(result, PathRef) and not result.is_file_anchor:
            return result.rel_posix(), "file_rel"
        if not conditional and isinstance(result, str):
            return result, "name"
        return None, None

    router_prefixes: dict[str, str] = {}
    include_prefixes: dict[str, str | None] = {}
    include_prefix_ambiguous: set[str] = set()
    module_path_vars: dict[str, tuple[str, str]] = {}
    if imported_consts:
        for cname, cval in imported_consts.items():
            segs = getattr(cval, "segments", None)
            if isinstance(segs, tuple) and not getattr(cval, "is_file_anchor", True):
                module_path_vars[cname] = ("/".join(segs), "file_rel")
    cffi_vars: set[str] = set()
    client_vars: dict[str, str] = {}  # var -> base_url

    def _record_router_mount(app_var: str, r_parts: list[str], pfx: str, line_no: int) -> None:
        r_key = ".".join(r_parts)
        src_info = import_sources.get(r_parts[0])
        imp_sym = (r_parts[1] if len(r_parts) >= 2 and src_info and src_info[1] == "*" else (src_info[1] if src_info else None))
        router_mounts.append({
            "appVar": app_var,
            "routerVar": r_key,
            "prefix": pfx,
            "line": line_no,
            **({"importLine": src_info[2], "importSymbol": imp_sym} if src_info else {}),
        })
        if len(r_parts) == 1:
            local_r = r_parts[0]
            if local_r in include_prefixes and include_prefixes[local_r] != (pfx or ""):
                include_prefix_ambiguous.add(local_r)
                include_prefixes[local_r] = None
            elif local_r not in include_prefix_ambiguous:
                include_prefixes[local_r] = pfx or ""

    # Pre-scan top-level assignments for APIRouter/Blueprint prefixes, safe __file__ path vars, FFI instances, client sessions
    for st in tree.body:
        if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
            vname = st.targets[0].id
            if isinstance(st.value, ast.Call):
                parts = _attr_parts(st.value.func)
                cname = parts[-1] if parts else ""
                if cname in ("APIRouter", "Blueprint"):
                    for kw in st.value.keywords:
                        if kw.arg in ("prefix", "url_prefix"):
                            pfx = _const_str(kw.value)
                            if pfx and pfx.startswith("/"):
                                router_prefixes[vname] = pfx
                elif cname == "FFI" and (
                    aliases.get(parts[0], "").startswith("cffi") or aliases.get(cname, "").startswith("cffi")
                ):
                    cffi_vars.add(vname)
                elif cname in ("Client", "AsyncClient") and parts and aliases.get(parts[0], "").startswith("httpx"):
                    for kw in st.value.keywords:
                        if kw.arg == "base_url":
                            burl = _const_str(kw.value)
                            if burl:
                                client_vars[vname] = burl
            p_res, p_mode = _eval_static_file_path(st.value, file_parts, aliases, path_names, pathlib_names, module_path_vars)
            if p_res is not None and p_mode == "file_rel":
                module_path_vars[vname] = (p_res, p_mode)

        elif isinstance(st, ast.Expr) and isinstance(st.value, ast.Call) and isinstance(st.value.func, ast.Attribute):
            if st.value.func.attr in ("include_router", "register_blueprint") and st.value.args:
                app_var_name = st.value.func.value.id if isinstance(st.value.func.value, ast.Name) else ""
                r_parts = _attr_parts(st.value.args[0])
                if r_parts and app_var_name:
                    pfx_str = ""
                    for kw in st.value.keywords:
                        if kw.arg in ("prefix", "url_prefix"):
                            pfx = _const_str(kw.value)
                            if pfx and pfx.startswith("/"):
                                pfx_str = pfx
                    _record_router_mount(app_var_name, r_parts, pfx_str, getattr(st.value, "lineno", 1))

    settings_classes, config_bindings = _extract_settings_and_configs(
        tree, aliases, module_path_vars, file_parts, path_names, pathlib_names
    )

    def _scan_class_http_clients_and_sse(cls_node: ast.ClassDef, cls_id: str, route_app_var: str | None = None) -> None:
        # 1. Track self.<attr> annotated as imported Settings classes in __init__
        self_settings: dict[str, dict[str, Any]] = {}
        method_nodes: dict[str, ast.FunctionDef | ast.AsyncFunctionDef] = {}
        for item in cls_node.body:
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                method_nodes[item.name] = item
                if item.name == "__init__":
                    ann_by_param: dict[str, tuple[str, tuple[str, str, int]]] = {}
                    for a in item.args.posonlyargs + item.args.args + item.args.kwonlyargs:
                        aparts = _attr_parts(a.annotation)
                        if len(aparts) == 1 and aparts[0] in import_sources:
                            ann_by_param[a.arg] = (aparts[0], import_sources[aparts[0]])
                    constructor_args = item.args.posonlyargs + item.args.args + item.args.kwonlyargs
                    assignments = _stable_assignments(item.body)
                    for b in item.body:
                        if isinstance(b, ast.Assign) and len(b.targets) == 1:
                            t = b.targets[0]
                            value = _follow_alias(b.value, assignments)
                            if (
                                isinstance(t, ast.Attribute)
                                and isinstance(t.value, ast.Name)
                                and t.value.id == "self"
                                and isinstance(value, ast.Name)
                                and value.id in ann_by_param
                                and not any(isinstance(n, ast.Name) and n.id == value.id and
                                            isinstance(n.ctx, (ast.Store, ast.Del)) for n in _scope_nodes(item.body))
                            ):
                                cname, csrc = ann_by_param[value.id]
                                self_settings[t.attr] = {
                                    "settingsClass": csrc[1] if csrc[1] != "*" else cname,
                                    "importMod": csrc[0],
                                    "importSym": csrc[1],
                                    "importLine": csrc[2],
                                    "param": value.id,
                                    "paramIndex": next(i - 1 for i, a in enumerate(constructor_args) if a.arg == value.id),
                                }
        writes = {}
        for method in method_nodes.values():
            for node in _scope_nodes(method.body):
                if isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)):
                    members = _attr_parts(node)
                    if len(members) >= 2 and members[0] == "self":
                        writes[members[1]] = writes.get(members[1], 0) + 1
        self_settings = {k: v for k, v in self_settings.items() if writes.get(k) == 1}

        # 2. Detect BaseHTTPRequestHandler dispatch methods: `if method == "GET" and path == "/api/events/stream": self._handle_sse()`
        sse_methods: set[str] = set()
        for mname, mnode in method_nodes.items():
            for sub in ast.walk(mnode):
                if isinstance(sub, ast.Constant) and sub.value == "text/event-stream":
                    sse_methods.add(mname)
                    break
        for mname, mnode in method_nodes.items():
            for sub in ast.walk(mnode):
                if isinstance(sub, ast.If) and isinstance(sub.test, ast.BoolOp) and isinstance(sub.test.op, ast.And):
                    eq_strs: dict[str, str] = {}
                    for val in sub.test.values:
                        if (
                            isinstance(val, ast.Compare)
                            and len(val.ops) == 1
                            and isinstance(val.ops[0], ast.Eq)
                            and isinstance(val.left, ast.Name)
                            and len(val.comparators) == 1
                        ):
                            cs = _const_str(val.comparators[0])
                            if cs is not None:
                                eq_strs[val.left.id] = cs
                    m_val = eq_strs.get("method")
                    p_val = eq_strs.get("path")
                    if m_val and m_val.upper() in HTTP_METHODS and p_val and p_val.startswith("/"):
                        called_sse = False
                        for bsub in sub.body:
                            for call_n in ast.walk(bsub):
                                if (
                                    isinstance(call_n, ast.Call)
                                    and isinstance(call_n.func, ast.Attribute)
                                    and isinstance(call_n.func.value, ast.Name)
                                    and call_n.func.value.id == "self"
                                    and call_n.func.attr in sse_methods
                                ):
                                    called_sse = True
                        if called_sse or "text/event-stream" in (ast.unparse(sub) if hasattr(ast, "unparse") else ""):
                            routes.append({
                                "method": m_val.upper(),
                                "path": p_val,
                                "line": sub.lineno,
                                "col": sub.col_offset + 1,
                                "ownerId": cls_id,
                                "ownerName": cls_node.name,
                                "sse": called_sse,
                                "appVar": route_app_var or cls_node.name,
                                "framework": "http.server",
                            })

        # Match the actual URL and method passed to urllib, then substitute
        # literal arguments at direct or asyncio.to_thread wrapper calls.
        req_helpers = {}
        scopes = {name: _stable_assignments(m.body) for name, m in method_nodes.items()} if self_settings else {}
        for name, assigned in scopes.items():
            method = method_nodes[name]
            params = [a.arg for a in method.args.posonlyargs + method.args.args][1:]
            local_writes = {n.id for n in _scope_nodes(method.body) if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del))}
            local_aliases = {k: v for k, v in aliases.items() if k not in local_writes and k not in params}
            for call in _scope_nodes(method.body):
                full = _full_call(call, local_aliases)
                root = _attr_parts(call.func) if isinstance(call, ast.Call) else []
                if not root or root[0] not in local_aliases or full not in ("urllib.request.Request", "urllib.request.urlopen") or not call.args:
                    continue
                url = _follow_alias(call.args[0], assigned)
                builder, route = None, None
                takes_path = False
                if isinstance(url, ast.Call) and len(url.args) == 1 and not url.keywords:
                    builder, route, takes_path = url, _follow_alias(url.args[0], assigned), True
                elif isinstance(url, ast.JoinedStr) and len(url.values) == 2:
                    base, tail = url.values
                    if (isinstance(base, ast.FormattedValue) and (isinstance(base.value, ast.Attribute) or
                            isinstance(base.value, ast.Call) and not base.value.args and not base.value.keywords)):
                        builder = base.value
                        route = _follow_alias(tail.value, assigned) if isinstance(tail, ast.FormattedValue) else tail
                # An uncalled attribute counts only if the settings class declares it as a property.
                is_property = isinstance(builder, ast.Attribute)
                parts = _attr_parts(builder if is_property else builder.func) if builder else []
                if len(parts) != 3 or parts[0] != "self" or parts[1] not in self_settings:
                    continue
                uses_data = len(call.args) > 1 or any(k.arg in ("data", None) for k in call.keywords)
                verb = next((_follow_alias(k.value, assigned) for k in call.keywords if k.arg == "method"), None)
                method_expr = verb if verb is not None else ast.Constant(value="GET") if not uses_data else None
                if any(isinstance(v, ast.Name) and (v.id not in params or v.id in local_writes) for v in (route, method_expr)):
                    continue
                if not all(isinstance(v, (ast.Name, ast.Constant)) for v in (route, method_expr)):
                    continue
                info = (self_settings[parts[1]], parts[2], is_property, takes_path, route, method_expr, params)
                if isinstance(route, ast.Constant) and isinstance(method_expr, ast.Constant):
                    req_helpers.setdefault(name, []).append((info, call, []))
                else:
                    req_helpers.setdefault(name, []).append((info, None, []))

        for name, assigned in scopes.items():
            method = method_nodes[name]
            invocations = [rel for rel in req_helpers.get(name, []) if rel[1] is not None]
            for call in _scope_nodes(method.body):
                if not isinstance(call, ast.Call):
                    continue
                target = _attr_parts(call.func)
                args = call.args
                if (_full_call(call, aliases) == "asyncio.to_thread" and args and target[0] in aliases and
                        not any(isinstance(n, ast.Name) and n.id == target[0] and isinstance(n.ctx, (ast.Store, ast.Del))
                                for n in _scope_nodes(method.body))):
                    target = _attr_parts(_follow_alias(args[0], assigned))
                    args = args[1:]
                if len(target) != 2 or target[0] != "self" or target[1] not in req_helpers or target[1] == name:
                    continue
                if any(isinstance(a, ast.Starred) for a in args) or any(k.arg is None for k in call.keywords):
                    continue
                invocations.extend((info, call, args) for info, at, _ in req_helpers[target[1]] if at is None)
            for (settings, builder_name, is_property, takes_path, route, verb, params), call, args in invocations:
                actuals = dict(zip(params, args))
                actuals.update({k.arg: k.value for k in call.keywords if k.arg in params})
                raw_route = _const_str(_follow_alias(actuals.get(route.id), assigned) if isinstance(route, ast.Name) else route)
                raw_verb = _const_str(_follow_alias(actuals.get(verb.id), assigned) if isinstance(verb, ast.Name) else verb)
                if not raw_route or not raw_route.startswith("/") or raw_route.startswith("//") or not raw_verb or raw_verb.upper() not in HTTP_METHODS:
                    continue
                http_requests.append({
                    "kind": "http", "method": raw_verb.upper(), "rawUrl": raw_route,
                    "isConfigComposed": True, "settingsClass": settings["settingsClass"],
                    "settingsImportModule": settings["importMod"], "settingsImportSymbol": settings["importSym"],
                    "settingsImportLine": settings["importLine"], "baseUrlMethod": builder_name,
                    "baseUrlProperty": is_property,
                    "takesPath": takes_path, "settingsParameter": settings["param"],
                    "settingsParameterIndex": settings["paramIndex"], "clientClass": cls_node.name,
                    "line": call.lineno, "col": call.col_offset + 1,
                    "ownerId": f"method:{rel_path}:{cls_node.name}.{name}",
                    "ownerName": f"{cls_node.name}.{name}", "sse": False, "framework": "urllib.request.config",
                })

    def scan_body(
        stmts: list[ast.stmt],
        owner_id: str,
        owner_name: str,
        local_paths: dict[str, tuple[str, str]],
        shadowed: set[str],
    ) -> None:
        # Names bound anywhere in this scope cannot be assumed to refer to
        # imported path constructors. Nested scopes do not bind their locals here.
        rebound = set(shadowed)
        pending = list(stmts)
        while pending:
            item = pending.pop()
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                rebound.add(item.name)
                continue
            if isinstance(item, ast.Name) and isinstance(item.ctx, (ast.Store, ast.Del)):
                rebound.add(item.id)
            pending.extend(ast.iter_child_nodes(item))

        def trusted_executable_expr(expr: ast.AST) -> bool:
            for item in ast.walk(expr):
                if isinstance(item, ast.Name):
                    name = item.id
                    if name in rebound or not (name in path_names or name in pathlib_names or
                            name in aliases and aliases[name] in ("os", "os.path", "os.path.join", "os.path.dirname")
                            or name in ("__file__", "str")):
                        return False
                if isinstance(item, ast.Call):
                    parts = _attr_parts(item.func)
                    if isinstance(item.func, ast.Attribute) and item.func.attr == "resolve":
                        continue
                    if not parts:
                        return False
                    resolved = ".".join([aliases.get(parts[0], parts[0]), *parts[1:]])
                    if not ((len(parts) == 1 and parts[0] in path_names) or
                            resolved in ("pathlib.Path", "os.path.join", "os.path.dirname", "str")):
                        return False
            return True

        returned_name = _single_returned_name(stmts) if owner_name != "__module__" else None
        for st in stmts:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                # Check route decorators on function
                fn_id = f"fn:{rel_path}:{st.name}" if owner_id.startswith("entry:") else f"{owner_id}.{st.name}"
                for dec in st.decorator_list:
                    if not isinstance(dec, ast.Call) or not isinstance(dec.func, ast.Attribute):
                        continue
                    attr = dec.func.attr.lower()
                    app_name = dec.func.value.id if isinstance(dec.func.value, ast.Name) else ""
                    if owner_name != "__module__" and app_name in rebound and app_name not in shadowed:
                        route_app_var = owner_name if app_name == returned_name else f"{owner_name}.{app_name}"
                    else:
                        route_app_var = app_name
                    route_str = _const_str(dec.args[0]) if dec.args else None
                    if route_str is None:
                        for kw in dec.keywords:
                            if kw.arg in ("path", "rule"):
                                route_str = _const_str(kw.value)
                                break
                    if not route_str or not route_str.startswith("/"):
                        continue

                    raw_inc = None if app_name in include_prefix_ambiguous else (include_prefixes.get(app_name) or "")
                    full_route = _join_url_prefix(
                        _join_url_prefix(raw_inc, router_prefixes.get(app_name, "")),
                        route_str,
                    )
                    is_sse = _has_sse_response_evidence(st, dec)

                    if attr in ("get", "post", "put", "delete", "patch", "head", "options"):
                        routes.append({
                            "method": attr.upper(),
                            "path": full_route,
                            "line": st.lineno,
                            "col": st.col_offset + 1,
                            "ownerId": fn_id,
                            "ownerName": st.name,
                            "sse": is_sse,
                            "appVar": route_app_var,
                            "framework": "fastapi/flask",
                        })
                    elif attr in ("route", "api_route"):
                        methods_list: list[str] = ["GET"]
                        for kw in dec.keywords:
                            if kw.arg == "methods" and isinstance(kw.value, (ast.List, ast.Tuple, ast.Set)):
                                extracted = [
                                    m.upper()
                                    for elt in kw.value.elts
                                    if (m := _const_str(elt)) is not None and m.upper() in HTTP_METHODS
                                ]
                                if extracted:
                                    methods_list = extracted
                        for m in methods_list:
                            routes.append({
                                "method": m,
                                "path": full_route,
                                "line": st.lineno,
                                "col": st.col_offset + 1,
                                "ownerId": fn_id,
                                "ownerName": st.name,
                                "sse": is_sse,
                                "appVar": route_app_var,
                                "framework": "flask/fastapi",
                            })

                fn_shadowed = set(shadowed)
                for a in list(st.args.posonlyargs) + list(st.args.args) + list(st.args.kwonlyargs):
                    fn_shadowed.add(a.arg)
                fn_paths = {k: v for k, v in local_paths.items() if k not in fn_shadowed}
                scan_body(st.body, fn_id, st.name, fn_paths, fn_shadowed)
                continue

            if isinstance(st, ast.ClassDef):
                cls_id = f"cls:{rel_path}:{st.name}"
                cls_app_var = owner_name if (owner_name != "__module__" and returned_name == st.name) else st.name
                _scan_class_http_clients_and_sse(st, cls_id, cls_app_var)
                for item in st.body:
                    if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        m_id = f"method:{rel_path}:{st.name}.{item.name}"
                        scan_body(item.body, m_id, f"{st.name}.{item.name}", dict(local_paths), set(shadowed))
                _ = cls_id
                continue

            # Track local variable path assignments within function body
            if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
                tname = st.targets[0].id
                if isinstance(st.value, ast.Call):
                    cparts = _attr_parts(st.value.func)
                    if cparts and cparts[-1] == "FFI":
                        cffi_vars.add(tname)
                p_res, p_mode = _eval_static_file_path(st.value, file_parts, aliases, path_names, pathlib_names, local_paths)
                if p_res is not None and p_mode == "file_rel":
                    local_paths[tname] = (p_res, p_mode)
                elif tname in local_paths:
                    local_paths.pop(tname, None)

            # Inspect calls in statement (excluding nested defs already handled above)
            for node in ast.walk(st):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    continue
                if not isinstance(node, ast.Call):
                    continue
                parts = _attr_parts(node.func)
                if not parts:
                    continue
                root_sym = parts[0]
                if root_sym in shadowed:
                    continue
                resolved_root = aliases.get(root_sym, root_sym)
                full_mod = ".".join([resolved_root, *parts[1:]]) if len(parts) > 1 else resolved_root
                last = parts[-1]

                # 0b. Explicit app.include_router(router, ...) inside functions/closures
                if len(parts) == 2 and last in ("include_router", "register_blueprint") and node.args:
                    r_parts = _attr_parts(node.args[0])
                    if r_parts and parts[0]:
                        pfx_str = ""
                        for kw in node.keywords:
                            if kw.arg in ("prefix", "url_prefix"):
                                pfx = _const_str(kw.value)
                                if pfx and pfx.startswith("/"):
                                    pfx_str = pfx
                        if not any(rm["line"] == getattr(node, "lineno", 1) and rm["appVar"] == parts[0] and rm["routerVar"] == ".".join(r_parts) for rm in router_mounts):
                            _record_router_mount(parts[0], r_parts, pfx_str, getattr(node, "lineno", 1))

                # 0c. Custom Router.add("POST", "/api/orders", handler)
                elif len(parts) == 2 and last == "add" and len(node.args) >= 3:
                    m_arg = _const_str(node.args[0])
                    p_arg = _const_str(node.args[1])
                    if m_arg and m_arg.upper() in HTTP_METHODS and p_arg and p_arg.startswith("/"):
                        if owner_name == "__module__":
                            route_app_var = parts[0]
                        elif parts[0] == returned_name:
                            route_app_var = owner_name
                        else:
                            route_app_var = f"{owner_name}.{parts[0]}"
                        routes.append({
                            "method": m_arg.upper(),
                            "path": p_arg,
                            "line": node.lineno,
                            "col": node.col_offset + 1,
                            "ownerId": owner_id,
                            "ownerName": owner_name,
                            "sse": False,
                            "appVar": route_app_var,
                            "framework": "custom_router",
                        })

                # 0d. stdlib ThreadingHTTPServer / HTTPServer wiring ((config.<attr>.host, config.<attr>.port), handler_cls)
                elif (
                    full_mod in ("http.server.ThreadingHTTPServer", "http.server.HTTPServer")
                    or (last in ("ThreadingHTTPServer", "HTTPServer") and root_sym not in shadowed)
                ) and (
                    len(node.args) >= 2
                    or (len(node.args) >= 1 and any(kw.arg == "RequestHandlerClass" for kw in node.keywords))
                ):
                    addr_arg = node.args[0]
                    handler_arg = node.args[1] if len(node.args) >= 2 else next(
                        (kw.value for kw in node.keywords if kw.arg == "RequestHandlerClass"), None
                    )
                    if isinstance(addr_arg, ast.Tuple) and len(addr_arg.elts) == 2 and handler_arg is not None:
                        stable_assigns = _stable_assignments(stmts)
                        local_writes = {
                            n.id for n in _scope_nodes(stmts)
                            if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del))
                        }
                        h_parts = _attr_parts(addr_arg.elts[0])
                        p_parts = _attr_parts(addr_arg.elts[1])
                        host_lit = _const_str(addr_arg.elts[0])
                        port_lit = _const_int(addr_arg.elts[1])
                        config_attr: str | None = None
                        config_fn_import: tuple[str, str, int] | None = None
                        if len(h_parts) >= 3 and len(p_parts) >= 3 and h_parts[:-1] == p_parts[:-1] and h_parts[-1] == "host" and p_parts[-1] == "port":
                            config_attr = h_parts[-2]
                            cfg_var = h_parts[0]
                            if cfg_var not in shadowed and cfg_var in stable_assigns:
                                cfg_val = stable_assigns[cfg_var]
                                if (
                                    (cfg_val.lineno, cfg_val.col_offset) < (node.lineno, node.col_offset)
                                    and isinstance(cfg_val, ast.Call)
                                    and isinstance(cfg_val.func, ast.Name)
                                    and cfg_val.func.id in import_sources
                                    and cfg_val.func.id not in shadowed
                                    and cfg_val.func.id not in local_writes
                                ):
                                    config_fn_import = import_sources[cfg_val.func.id]
                        # Trace only the actual handler argument back via straight-line unambiguous assignments and factory call inputs.
                        # Only the outermost handler factory/class may share unscoped static mounts; dependency/router args cannot.
                        wired_factories: list[dict[str, Any]] = []
                        seen_wf: dict[tuple[str, str, int], dict[str, Any]] = {}
                        budget = [32]

                        def _record_factory_sym(sym: str, allow_share: bool) -> None:
                            if sym in shadowed or sym in local_writes or sym not in import_sources:
                                return
                            imp_s = import_sources[sym]
                            if imp_s == config_fn_import or imp_s[0] == "http.server" or imp_s[1] in ("ThreadingHTTPServer", "HTTPServer"):
                                return
                            existing = seen_wf.get(imp_s)
                            if existing is None:
                                rec = {
                                    "importMod": imp_s[0],
                                    "importSym": imp_s[1],
                                    "importLine": imp_s[2],
                                    "shareMounts": bool(allow_share),
                                }
                                seen_wf[imp_s] = rec
                                wired_factories.append(rec)
                            elif allow_share:
                                existing["shareMounts"] = True

                        def _trace_handler_expr(expr: ast.AST | None, seen_vars: frozenset[str], depth: int, is_handler_root: bool) -> None:
                            if expr is None or depth > 6 or budget[0] <= 0:
                                return
                            budget[0] -= 1
                            if isinstance(expr, ast.Name):
                                nm = expr.id
                                if nm in shadowed:
                                    return
                                if nm in stable_assigns:
                                    if nm in seen_vars:
                                        return
                                    rhs = stable_assigns[nm]
                                    if (rhs.lineno, rhs.col_offset) >= (expr.lineno, expr.col_offset):
                                        return
                                    _trace_handler_expr(rhs, seen_vars | {nm}, depth + 1, is_handler_root)
                                else:
                                    _record_factory_sym(nm, is_handler_root)
                            elif isinstance(expr, ast.Call):
                                callee = _follow_alias(expr.func, stable_assigns) if isinstance(expr.func, ast.Name) and expr.func.id not in shadowed else expr.func
                                if isinstance(callee, ast.Name):
                                    _record_factory_sym(callee.id, is_handler_root)
                                for arg_n in expr.args:
                                    if isinstance(arg_n, ast.Starred):
                                        continue
                                    _trace_handler_expr(arg_n, seen_vars, depth + 1, False)
                                for kw_n in expr.keywords:
                                    if kw_n.arg is None:
                                        continue
                                    _trace_handler_expr(kw_n.value, seen_vars, depth + 1, False)

                        _trace_handler_expr(handler_arg, frozenset(), 0, True)
                        app_key = owner_name if owner_name != "__module__" else (last or "server")
                        if port_lit or (config_attr and config_fn_import):
                            server_listens.append({
                                "scheme": "http",
                                "port": port_lit,
                                "host": host_lit,
                                **({
                                    "configFnImportMod": config_fn_import[0],
                                    "configFnImportSym": config_fn_import[1],
                                    "configFnImportLine": config_fn_import[2],
                                    "configAttr": config_attr,
                                } if config_attr and config_fn_import else {}),
                                "line": node.lineno,
                                "appVar": app_key,
                                "framework": "http.server",
                            })
                        for wf in wired_factories:
                            router_mounts.append({
                                "appVar": app_key,
                                "routerVar": wf["importSym"],
                                "prefix": "",
                                "line": node.lineno,
                                "importLine": wf["importLine"],
                                "importSymbol": wf["importSym"],
                                "shareMounts": wf["shareMounts"],
                            })

                # 1. Server listen bindings: uvicorn.run(..., port=8000) / app.run(port=5000)
                if full_mod in ("uvicorn.run", "hypercorn.asyncio.serve") or (
                    len(parts) == 2 and last == "run" and any(kw.arg == "port" for kw in node.keywords)
                ):
                    port_val: int | None = None
                    host_val = "localhost"
                    listen_app_var: str | None = parts[0] if (len(parts) == 2 and last == "run") else None
                    listen_target_ref: str | None = None
                    if full_mod == "uvicorn.run":
                        app_expr = node.args[0] if node.args else None
                        if app_expr is None:
                            for kw in node.keywords:
                                if kw.arg == "app":
                                    app_expr = kw.value
                                    break
                        if isinstance(app_expr, ast.Name):
                            listen_app_var = app_expr.id
                        elif (app_ref_s := _const_str(app_expr)) is not None and ":" in app_ref_s:
                            listen_target_ref = app_ref_s.strip()
                    for kw in node.keywords:
                        if kw.arg == "port":
                            port_val = _const_int(kw.value)
                        elif kw.arg == "host" and (hv := _const_str(kw.value)):
                            host_val = hv
                    if port_val and 1 <= port_val <= 65535:
                        server_listens.append({
                            "port": port_val,
                            "host": host_val,
                            "line": node.lineno,
                            "appVar": listen_app_var or None,
                            **({"targetRef": listen_target_ref} if listen_target_ref else {}),
                            "framework": full_mod,
                        })

                # 2. HTTP requests: requests.<method>(url), httpx.<method>(url), client.<method>(url)
                elif (
                    (resolved_root in ("requests", "httpx") and last.upper() in HTTP_METHODS)
                    or (root_sym in client_vars and last.upper() in HTTP_METHODS)
                ):
                    raw_url = _const_str(node.args[0]) if node.args else None
                    if raw_url is None:
                        for kw in node.keywords:
                            if kw.arg == "url":
                                raw_url = _const_str(kw.value)
                                break
                    if raw_url:
                        if root_sym in client_vars and raw_url.startswith("/"):
                            raw_url = client_vars[root_sym].rstrip("/") + raw_url
                        is_sse_req = False
                        for kw in node.keywords:
                            if kw.arg == "headers" and isinstance(kw.value, ast.Dict):
                                for k_n, v_n in zip(kw.value.keys, kw.value.values):
                                    if _const_str(k_n) and _const_str(k_n).lower() == "accept" and _const_str(v_n) == "text/event-stream":
                                        is_sse_req = True
                        http_requests.append({
                            "kind": "sse" if is_sse_req else "http",
                            "method": last.upper(),
                            "rawUrl": raw_url,
                            "line": node.lineno,
                            "col": node.col_offset + 1,
                            "ownerId": owner_id,
                            "ownerName": owner_name,
                            "sse": is_sse_req,
                            "framework": resolved_root,
                        })

                # 3. urllib.request.urlopen / Request
                elif full_mod in ("urllib.request.urlopen", "urllib.request.Request"):
                    raw_url = _const_str(node.args[0]) if node.args else None
                    method_val = "GET"
                    for kw in node.keywords:
                        if kw.arg == "method" and (mv := _const_str(kw.value)):
                            method_val = mv.upper()
                    if raw_url and method_val in HTTP_METHODS:
                        http_requests.append({
                            "kind": "http",
                            "method": method_val,
                            "rawUrl": raw_url,
                            "line": node.lineno,
                            "col": node.col_offset + 1,
                            "ownerId": owner_id,
                            "ownerName": owner_name,
                            "sse": False,
                            "framework": "urllib.request",
                        })

                # 4. Subprocess entrypoints: subprocess.run/Popen/call/check_call/check_output
                elif resolved_root == "subprocess" and last in ("run", "Popen", "call", "check_call", "check_output"):
                    # Refuse shell=True guessing
                    is_shell = any(kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True for kw in node.keywords)
                    cmd_expr = node.args[0] if node.args else None
                    for kw in node.keywords:
                        if kw.arg == "args":
                            cmd_expr = kw.value
                    if not is_shell and isinstance(cmd_expr, (ast.List, ast.Tuple)) and cmd_expr.elts:
                        first_elt = cmd_expr.elts[0]
                        executable, executable_mode = _eval_static_file_path(
                            first_elt, file_parts, aliases, path_names, pathlib_names, local_paths)
                        safe_exec_options = (len(node.args) <= 1 and all(
                            kw.arg is not None and kw.arg != "executable" and
                            (kw.arg != "shell" or isinstance(kw.value, ast.Constant) and kw.value.value is False)
                            for kw in node.keywords))
                        if (executable and executable_mode == "file_rel" and safe_exec_options
                                and root_sym in aliases and aliases[root_sym] == "subprocess"
                                and root_sym not in rebound and trusted_executable_expr(first_elt)):
                            subprocesses.append({
                                "runtime": "local_executable",
                                "relTarget": executable,
                                "pathMode": executable_mode,
                                "line": node.lineno,
                                "col": node.col_offset + 1,
                                "ownerId": owner_id,
                                "ownerName": owner_name,
                            })
                        elif _is_sys_executable(first_elt, aliases) and len(cmd_expr.elts) >= 2:
                            target_elt = cmd_expr.elts[1]
                            if _const_str(target_elt) == "-m":
                                continue
                            rel_t, mode = _eval_static_file_path(target_elt, file_parts, aliases, path_names, pathlib_names, local_paths)
                            if rel_t and mode == "file_rel":
                                subprocesses.append({
                                    "runtime": "python",
                                    "relTarget": rel_t,
                                    "pathMode": mode,
                                    "line": node.lineno,
                                    "col": node.col_offset + 1,
                                    "ownerId": owner_id,
                                    "ownerName": owner_name,
                                })
                        elif _const_str(first_elt) in ("node", "nodejs") and len(cmd_expr.elts) >= 2:
                            rel_t, mode = _eval_static_file_path(cmd_expr.elts[1], file_parts, aliases, path_names, pathlib_names, local_paths)
                            if rel_t and mode == "file_rel":
                                subprocesses.append({
                                    "runtime": "node",
                                    "relTarget": rel_t,
                                    "pathMode": mode,
                                    "line": node.lineno,
                                    "col": node.col_offset + 1,
                                    "ownerId": owner_id,
                                    "ownerName": owner_name,
                                })

                # 5. Native shared library loads: ctypes.CDLL/WinDLL / cffi dlopen
                elif full_mod in ("ctypes.CDLL", "ctypes.WinDLL", "ctypes.cdll.LoadLibrary") or (
                    last == "dlopen" and (root_sym in cffi_vars or resolved_root == "cffi")
                ):
                    if full_mod.startswith("ctypes.") and root_sym in rebound:
                        continue
                    arg0 = node.args[0] if node.args else None
                    raw_target, p_mode = native_target(arg0, stmts, rebound) if arg0 is not None else (None, None)
                    if raw_target:
                        lib_base = Path(raw_target.replace("\\", "/")).name
                        native_loads.append({
                            "kind": "cffi" if last == "dlopen" else "ctypes",
                            "rawTarget": raw_target,
                            "libName": lib_base,
                            "pathMode": p_mode or "name",
                            "line": node.lineno,
                            "col": node.col_offset + 1,
                            "ownerId": owner_id,
                            "ownerName": owner_name,
                        })

    scan_body(tree.body, f"entry:{rel_path}:__module__", "__module__", dict(module_path_vars), set())

    return {
        "routes": routes[:128],
        "routerMounts": router_mounts[:64],
        "serverListens": server_listens[:16],
        "httpRequests": http_requests[:128],
        "subprocesses": subprocesses[:64],
        "nativeLoads": native_loads[:64],
        "settingsClasses": settings_classes[:32],
        "configBindings": config_bindings[:32],
        "configConstructorUses": _config_constructor_uses(tree, import_sources),
    }
