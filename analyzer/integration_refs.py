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
                aliases[local] = a.name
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


def extract_python_integration_refs(rel_path: str, tree: ast.Module | None) -> dict[str, list[dict[str, Any]]]:
    empty: dict[str, list[dict[str, Any]]] = {
        "routes": [],
        "serverListens": [],
        "httpRequests": [],
        "subprocesses": [],
        "nativeLoads": [],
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

    router_prefixes: dict[str, str] = {}
    include_prefixes: dict[str, str | None] = {}
    include_prefix_ambiguous: set[str] = set()
    module_path_vars: dict[str, tuple[str, str]] = {}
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

        for st in stmts:
            if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                # Check route decorators on function
                fn_id = f"fn:{rel_path}:{st.name}" if owner_id.startswith("entry:") else f"{owner_id}.{st.name}"
                for dec in st.decorator_list:
                    if not isinstance(dec, ast.Call) or not isinstance(dec.func, ast.Attribute):
                        continue
                    attr = dec.func.attr.lower()
                    app_name = dec.func.value.id if isinstance(dec.func.value, ast.Name) else ""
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
                            "appVar": app_name,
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
                                "appVar": app_name,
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
                    arg0 = node.args[0] if node.args else None
                    p_res, p_mode = _eval_static_file_path(arg0, file_parts, aliases, path_names, pathlib_names, local_paths)
                    raw_target = p_res if p_res else _const_str(arg0)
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
    }
