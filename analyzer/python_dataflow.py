#!/usr/bin/env python3
"""
Python AST static data-flow extractor targeting the language-neutral DataFlowGraph.

Never imports, evaluates, or executes target workspace code.
"""

from __future__ import annotations

import ast
import builtins
from dataclasses import dataclass, field
from typing import Any

from dataflow_model import DataFlowGraph
from python_type_helpers import (
    AMBIGUOUS_TYPE,
    UNTYPED_FIELD,
    collect_class_field_info,
    collect_fn_return_chains,
    is_property_method,
)

MUTATING_METHODS = {"append", "extend", "insert", "add", "update", "setdefault"}
TRANSPARENT_BUILTINS = {
    "str", "int", "float", "bool", "list", "tuple", "set", "dict", "len",
    "sorted", "reversed", "enumerate", "zip", "min", "max", "sum", "any", "all",
    "abs", "round", "repr",
}
DYNAMIC_CALL_NAMES = {"getattr", "setattr", "delattr", "__import__", "eval", "exec"}
DYNAMIC_MODULE_CALLS = {("importlib", "import_module"), ("importlib", "reload")}
COMMON_NON_TRACKED_METHODS = {
    "strip", "lstrip", "rstrip", "split", "rsplit", "join", "replace", "lower", "upper",
    "startswith", "endswith", "format", "encode", "decode", "get", "items", "keys",
    "values", "pop", "remove", "clear", "copy", "count", "index", "sort", "reverse",
    "discard", "union", "intersection", "read", "write", "close",
}


def _unparse_short(node: ast.AST | None, limit: int = 72) -> str:
    if node is None:
        return ""
    try:
        text = " ".join(ast.unparse(node).split())
        return text if len(text) <= limit else text[: limit - 3] + "..."
    except Exception:
        return ""


def _attr_chain(node: ast.AST) -> list[str] | None:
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


def _is_main_guard(stmt: ast.If) -> bool:
    test = stmt.test
    if isinstance(test, ast.Compare) and len(test.ops) == 1 and isinstance(test.ops[0], ast.Eq) and len(test.comparators) == 1:
        left, right = test.left, test.comparators[0]
        if isinstance(left, ast.Name) and left.id == "__name__" and isinstance(right, ast.Constant) and right.value == "__main__":
            return True
        if isinstance(right, ast.Name) and right.id == "__name__" and isinstance(left, ast.Constant) and left.value == "__main__":
            return True
    return False


@dataclass
class VarBinding:
    """Abstract value state for a variable in a local environment."""

    node_ids: tuple[str, ...] = ()
    class_types: tuple[tuple[str, str], ...] = ()  # ((file_rel, class_name), ...)


@dataclass
class ExprResult:
    """Result of evaluating an AST expression in the current abstract environment."""

    node_ids: tuple[str, ...] = ()
    class_types: tuple[tuple[str, str], ...] = ()
    certainty: str = "direct"
    is_external: bool = False


@dataclass
class CallableSpec:
    """Registered function, method, or dataclass constructor."""

    file: str
    scope_name: str
    scope_id: str
    node: ast.FunctionDef | ast.AsyncFunctionDef | None
    is_method: bool = False
    is_static: bool = False
    is_classmethod: bool = False
    owner_class: tuple[str, str] | None = None
    params: list[str] = field(default_factory=list)
    kwonly_params: list[str] = field(default_factory=list)
    vararg: str | None = None
    kwarg: str | None = None
    defaults: dict[str, ast.expr] = field(default_factory=dict)
    param_nodes: dict[str, str] = field(default_factory=dict)
    param_class_hints: dict[str, tuple[str, str]] = field(default_factory=dict)
    return_node: str = ""
    return_class_types: set[tuple[str, str]] = field(default_factory=set)
    is_synthetic_init: bool = False
    is_property: bool = False


@dataclass
class ClassSpec:
    """Registered class definition with methods, bases, and field nodes."""

    file: str
    name: str
    scope_id: str
    node: ast.ClassDef
    bases: list[tuple[str, str]] = field(default_factory=list)
    methods: dict[str, CallableSpec] = field(default_factory=dict)
    field_nodes: dict[str, str] = field(default_factory=dict)
    field_class_types: dict[str, tuple[str, str]] = field(default_factory=dict)
    external_fields: set[str] = field(default_factory=set)
    property_names: set[str] = field(default_factory=set)
    dataclass_fields: list[tuple[str, ast.expr | None, ast.expr | None]] = field(default_factory=list)
    is_dataclass: bool = False


def _collect_assigned_locals(node: ast.AST) -> tuple[set[str], set[str]]:
    """
    Collect names bound directly in this function/module body (excluding nested defs/classes/comprehensions)
    and names explicitly declared `global`.
    """
    assigned: set[str] = set()
    globals_declared: set[str] = set()

    def walk_body(stmts: list[ast.stmt]) -> None:
        for stmt in stmts:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                assigned.add(stmt.name)
                continue
            if isinstance(stmt, ast.Global):
                globals_declared.update(stmt.names)
                continue
            if isinstance(stmt, ast.Nonlocal):
                continue
            for child in ast.iter_child_nodes(stmt):
                _scan_expr_targets(child)

    def _scan_expr_targets(n: ast.AST) -> None:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            assigned.add(n.name)
            return
        if isinstance(n, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp, ast.Lambda)):
            return
        if isinstance(n, ast.Global):
            globals_declared.update(n.names)
            return
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store):
            assigned.add(n.id)
        elif isinstance(n, ast.ExceptHandler) and n.name:
            assigned.add(n.name)
        for child in ast.iter_child_nodes(n):
            _scan_expr_targets(child)

    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Module)):
        walk_body(node.body)
    return assigned, globals_declared


def _has_dataclass_decorator(cls_node: ast.ClassDef) -> bool:
    for dec in cls_node.decorator_list:
        if isinstance(dec, ast.Name) and dec.id == "dataclass":
            return True
        if isinstance(dec, ast.Attribute) and dec.attr == "dataclass":
            return True
        if isinstance(dec, ast.Call):
            if isinstance(dec.func, ast.Name) and dec.func.id == "dataclass":
                return True
            if isinstance(dec.func, ast.Attribute) and dec.func.attr == "dataclass":
                return True
    return False


def _decorator_kind(fn_node: ast.FunctionDef | ast.AsyncFunctionDef) -> tuple[bool, bool]:
    is_static = False
    is_cls = False
    for dec in fn_node.decorator_list:
        if isinstance(dec, ast.Name):
            if dec.id == "staticmethod":
                is_static = True
            elif dec.id == "classmethod":
                is_cls = True
    return is_static, is_cls


class PythonDataFlowAnalyzer:
    """Two-phase static AST data-flow builder across all workspace Python files."""

    def __init__(self, parsed_files: dict[str, dict[str, Any]]) -> None:
        self.files = parsed_files
        self.dfg = DataFlowGraph()
        self.functions: dict[tuple[str, str], CallableSpec] = {}
        self.classes: dict[tuple[str, str], ClassSpec] = {}
        self.module_envs: dict[str, dict[str, VarBinding]] = {}
        self.builtins_set = set(dir(builtins))

    def analyze(self) -> DataFlowGraph:
        # Phase 1: Register all classes, methods, top-level functions, and module-level constants
        for rel in sorted(self.files.keys()):
            info = self.files[rel]
            tree = info.get("tree")
            if tree is None:
                continue
            self._register_module_symbols(rel, info, tree)

        # Resolve class bases & provable field types after all classes are registered
        fn_rets_by_file: dict[str, dict[str, tuple[str, ...]]] = {}
        for cls_spec in self.classes.values():
            for base_expr in cls_spec.node.bases:
                resolved_cls = self._resolve_class_expr(cls_spec.file, base_expr)
                if resolved_cls is not None:
                    cls_spec.bases.append(resolved_cls)
            if cls_spec.file not in fn_rets_by_file:
                fn_rets_by_file[cls_spec.file] = collect_fn_return_chains(self.files.get(cls_spec.file, {}).get("tree"))
            cinfo = collect_class_field_info(cls_spec.node, fn_rets_by_file[cls_spec.file])
            cls_spec.property_names = set(cinfo["propertyNames"])
            f_info = self.files.get(cls_spec.file, {})
            for fname, fval in cinfo["fields"].items():
                if not isinstance(fval, tuple) or not fval:
                    continue
                if len(fval) == 1:
                    if fval[0] in f_info.get("classes", {}):
                        cls_spec.field_class_types[fname] = (cls_spec.file, fval[0])
                        continue
                    res = self._resolve_binding_target(cls_spec.file, fval[0])
                    if res and res[1] and (res[0], res[1]) in self.classes:
                        cls_spec.field_class_types[fname] = (res[0], res[1])
                        continue
                    imp_b = f_info.get("bindings", {}).get(fval[0])
                    if imp_b and imp_b.get("status") == "external":
                        cls_spec.external_fields.add(fname)
                else:
                    res = self._resolve_attr_target(cls_spec.file, list(fval), set())
                    if res and res[0] == "class" and (res[1], res[2]) in self.classes:
                        cls_spec.field_class_types[fname] = (res[1], res[2])
                    else:
                        imp_b = f_info.get("bindings", {}).get(fval[0])
                        if imp_b and imp_b.get("status") == "external":
                            cls_spec.external_fields.add(fname)

        # Phase 2: Analyze module-level flow first so module constants/vars exist, then functions & methods
        for rel in sorted(self.files.keys()):
            info = self.files[rel]
            tree = info.get("tree")
            if tree is None:
                continue
            self._analyze_module_body(rel, tree)

        for rel in sorted(self.files.keys()):
            info = self.files[rel]
            tree = info.get("tree")
            if tree is None:
                continue
            self._analyze_file_callables(rel, tree)

        return self.dfg

    # ------------------------------------------------------------------
    # Import & Symbol Resolution (including aliases & __init__.py re-exports)
    # ------------------------------------------------------------------

    def _resolve_binding_target(self, file_rel: str, name: str) -> tuple[str, str | None] | None:
        """
        Follow bindings and unambiguous __init__.py re-exports from `file_rel` for `name`.
        Returns (target_file_rel, target_symbol_or_None) if resolved within workspace.
        """
        visited: set[tuple[str, str]] = set()
        cur_file = file_rel
        cur_name = name

        for _ in range(6):
            if (cur_file, cur_name) in visited:
                return None
            visited.add((cur_file, cur_name))

            f_info = self.files.get(cur_file)
            if not f_info:
                return None

            # Direct definition in cur_file?
            if cur_name in f_info["functions"] or cur_name in f_info["classes"] or cur_name in f_info["constants"]:
                return (cur_file, cur_name)

            b = f_info["bindings"].get(cur_name)
            if not b or b.get("status") != "resolved" or not b.get("targetFile"):
                return None

            target_file = b["targetFile"]
            sym = b.get("symbol")
            if sym is None:
                # Module import (e.g. `import pipeline.ingest as ing`)
                return (target_file, None)

            # `from target_file import sym`: check if target_file defines `sym` or re-exports it
            t_info = self.files.get(target_file)
            if not t_info:
                return None
            if sym in t_info["functions"] or sym in t_info["classes"] or sym in t_info["constants"]:
                return (target_file, sym)
            if sym in t_info["bindings"]:
                cur_file = target_file
                cur_name = sym
                continue
            return (target_file, sym)

        return None

    def _resolve_attr_target(
        self,
        file_rel: str,
        chain: list[str],
        local_assigned: set[str],
    ) -> tuple[str, str, str] | None:
        """
        Resolve a dotted expression like `mod.func`, `pkg.sub.func`, or `Cls.method`
        when not shadowed by a local variable.
        Returns (kind, target_file, symbol_name) where kind is 'callable' | 'class' | 'data' | 'import_module'.
        """
        if not chain:
            return None
        root = chain[0]
        if root in local_assigned:
            return None

        f_info = self.files.get(file_rel)
        if not f_info:
            return None

        # Check multi-segment dotted module import like `import pipeline.ingest` -> chain ['pipeline', 'ingest', 'load_readings']
        mod_prefixes = f_info.get("modulePrefixes", {})
        for prefix_len in range(len(chain) - 1, 0, -1):
            prefix = ".".join(chain[:prefix_len])
            if prefix in mod_prefixes:
                target_file = mod_prefixes[prefix]
                rest = chain[prefix_len:]
                if len(rest) == 1:
                    sym = rest[0]
                    t_info = self.files.get(target_file)
                    if t_info:
                        if sym in t_info["functions"]:
                            return ("callable", target_file, sym)
                        if sym in t_info["classes"]:
                            return ("class", target_file, sym)
                        if sym in t_info["constants"]:
                            return ("data", target_file, sym)
                        # Check re-export
                        reexp = self._resolve_binding_target(target_file, sym)
                        if reexp and reexp[1]:
                            rf, rs = reexp
                            r_info = self.files.get(rf)
                            if r_info and rs in r_info["functions"]:
                                return ("callable", rf, rs)
                            if r_info and rs in r_info["classes"]:
                                return ("class", rf, rs)
                            if r_info and rs in r_info["constants"]:
                                return ("data", rf, rs)
                elif len(rest) == 2:
                    cls_name, method_name = rest
                    if (target_file, f"{cls_name}.{method_name}") in self.functions:
                        return ("callable", target_file, f"{cls_name}.{method_name}")

        # Single-root alias import: `import pipeline.ingest as ing` -> `ing.load_readings`
        if len(chain) == 2:
            resolved = self._resolve_binding_target(file_rel, root)
            if resolved:
                t_file, t_sym = resolved
                if t_sym is None:
                    sym = chain[1]
                    t_info = self.files.get(t_file)
                    if t_info:
                        if sym in t_info["functions"]:
                            return ("callable", t_file, sym)
                        if sym in t_info["classes"]:
                            return ("class", t_file, sym)
                        if sym in t_info["constants"]:
                            return ("data", t_file, sym)
                        reexp = self._resolve_binding_target(t_file, sym)
                        if reexp and reexp[1]:
                            rf, rs = reexp
                            r_info = self.files.get(rf)
                            if r_info and rs in r_info["functions"]:
                                return ("callable", rf, rs)
                            if r_info and rs in r_info["classes"]:
                                return ("class", rf, rs)
                            if r_info and rs in r_info["constants"]:
                                return ("data", rf, rs)
                else:
                    # `from models import Alert` -> `Alert.summary`
                    if (t_file, f"{t_sym}.{chain[1]}") in self.functions:
                        return ("callable", t_file, f"{t_sym}.{chain[1]}")
            elif root in f_info["classes"]:
                if (file_rel, f"{root}.{chain[1]}") in self.functions:
                    return ("callable", file_rel, f"{root}.{chain[1]}")

        return None

    def _resolve_class_expr(self, file_rel: str, expr: ast.AST | None) -> tuple[str, str] | None:
        if expr is None:
            return None
        if isinstance(expr, ast.Name):
            f_info = self.files.get(file_rel)
            if f_info and expr.id in f_info["classes"]:
                return (file_rel, expr.id)
            res = self._resolve_binding_target(file_rel, expr.id)
            if res and res[1] and (res[0], res[1]) in self.classes:
                return (res[0], res[1])
        else:
            chain = _attr_chain(expr)
            if chain:
                res = self._resolve_attr_target(file_rel, chain, set())
                if res and res[0] == "class" and (res[1], res[2]) in self.classes:
                    return (res[1], res[2])
        return None

    # ------------------------------------------------------------------
    # Phase 1: Registration
    # ------------------------------------------------------------------

    def _register_module_symbols(self, rel: str, info: dict[str, Any], tree: ast.Module) -> None:
        for stmt in tree.body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self._register_callable(rel, stmt.name, f"fn:{rel}:{stmt.name}", stmt)
            elif isinstance(stmt, ast.ClassDef):
                self._register_class(rel, stmt)

    def _register_callable(
        self,
        rel: str,
        scope_name: str,
        scope_id: str,
        node: ast.FunctionDef | ast.AsyncFunctionDef,
        *,
        owner_class: tuple[str, str] | None = None,
        is_method: bool = False,
        is_static: bool = False,
        is_classmethod: bool = False,
    ) -> CallableSpec:
        pos_args = [a.arg for a in node.args.posonlyargs] + [a.arg for a in node.args.args]
        kw_args = [a.arg for a in node.args.kwonlyargs]
        vararg = node.args.vararg.arg if node.args.vararg else None
        kwarg = node.args.kwarg.arg if node.args.kwarg else None

        # Map positional default values from right to left
        defaults: dict[str, ast.expr] = {}
        if node.args.defaults:
            for arg_name, default_expr in zip(pos_args[-len(node.args.defaults):], node.args.defaults):
                defaults[arg_name] = default_expr
        for arg_node, default_expr in zip(node.args.kwonlyargs, node.args.kw_defaults):
            if default_expr is not None:
                defaults[arg_node.arg] = default_expr

        # Strip implicit self/cls from call-matching param list
        match_params = list(pos_args)
        if is_method and not is_static and match_params:
            match_params = match_params[1:]

        spec = CallableSpec(
            file=rel,
            scope_name=scope_name,
            scope_id=scope_id,
            node=node,
            is_method=is_method,
            is_static=is_static,
            is_classmethod=is_classmethod,
            owner_class=owner_class,
            params=match_params,
            kwonly_params=kw_args,
            vararg=vararg,
            kwarg=kwarg,
            defaults=defaults,
        )

        # Create parameter nodes (including `self` for instance methods so receiver flow preserves call-site context)
        all_arg_nodes = list(node.args.posonlyargs) + list(node.args.args) + list(node.args.kwonlyargs)
        for idx, arg_ast in enumerate(all_arg_nodes):
            pname = arg_ast.arg
            if is_method and not is_static and idx == 0:
                spec.param_nodes[pname] = self.dfg.add_node(
                    file=rel,
                    scope=scope_name,
                    scope_id=scope_id,
                    symbol=pname,
                    line=getattr(arg_ast, "lineno", node.lineno),
                    kind="parameter",
                    certainty="direct",
                    evidence=f"receiver '{pname}' of {scope_name}()",
                    class_type=f"{owner_class[0]}:{owner_class[1]}" if owner_class else "",
                )
                continue
            cls_hint = self._resolve_class_expr(rel, arg_ast.annotation)
            if cls_hint:
                spec.param_class_hints[pname] = cls_hint
            spec.param_nodes[pname] = self.dfg.add_node(
                file=rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=pname,
                line=getattr(arg_ast, "lineno", node.lineno),
                kind="parameter",
                certainty="direct",
                evidence=f"parameter '{pname}' of {scope_name}()",
                class_type=f"{cls_hint[0]}:{cls_hint[1]}" if cls_hint else "",
            )

        if vararg:
            spec.param_nodes[vararg] = self.dfg.add_node(
                file=rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=f"*{vararg}",
                line=node.lineno,
                kind="parameter",
                certainty="direct",
                evidence=f"variadic *{vararg} parameter of {scope_name}()",
            )
        if kwarg:
            spec.param_nodes[kwarg] = self.dfg.add_node(
                file=rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=f"**{kwarg}",
                line=node.lineno,
                kind="parameter",
                certainty="direct",
                evidence=f"keyword **{kwarg} parameter of {scope_name}()",
            )

        # Return node for the callable
        ret_hint = self._resolve_class_expr(rel, node.returns)
        if ret_hint:
            spec.return_class_types.add(ret_hint)

        spec.return_node = self.dfg.add_node(
            file=rel,
            scope=scope_name,
            scope_id=scope_id,
            symbol="<return>",
            line=getattr(node, "end_lineno", node.lineno) or node.lineno,
            kind="return",
            certainty="direct",
            evidence=f"return of {scope_name}()",
        )

        self.functions[(rel, scope_name)] = spec
        return spec

    def _register_class(self, rel: str, cls_node: ast.ClassDef) -> ClassSpec:
        cls_id = f"cls:{rel}:{cls_node.name}"
        is_dc = _has_dataclass_decorator(cls_node)
        cls_spec = ClassSpec(
            file=rel,
            name=cls_node.name,
            scope_id=cls_id,
            node=cls_node,
            is_dataclass=is_dc,
        )

        for item in cls_node.body:
            if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
                cls_spec.dataclass_fields.append((item.target.id, item.annotation, item.value))
            elif isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                is_static, is_cls = _decorator_kind(item)
                method_scope = f"{cls_node.name}.{item.name}"
                spec = self._register_callable(
                    rel,
                    method_scope,
                    cls_id,
                    item,
                    owner_class=(rel, cls_node.name),
                    is_method=True,
                    is_static=is_static,
                    is_classmethod=is_cls,
                )
                spec.is_property = is_property_method(item)
                cls_spec.methods[item.name] = spec

        # Synthesize __init__ for @dataclass without explicit __init__
        if is_dc and "__init__" not in cls_spec.methods and cls_spec.dataclass_fields:
            init_scope = f"{cls_node.name}.__init__"
            init_spec = CallableSpec(
                file=rel,
                scope_name=init_scope,
                scope_id=cls_id,
                node=None,
                is_method=True,
                owner_class=(rel, cls_node.name),
                params=[fname for fname, _, _ in cls_spec.dataclass_fields],
                is_synthetic_init=True,
            )
            for fname, fannot, _ in cls_spec.dataclass_fields:
                cls_hint = self._resolve_class_expr(rel, fannot)
                pnode = self.dfg.add_node(
                    file=rel,
                    scope=init_scope,
                    scope_id=cls_id,
                    symbol=fname,
                    line=cls_node.lineno,
                    kind="parameter",
                    certainty="direct",
                    evidence=f"dataclass field '{fname}' on {cls_node.name}",
                    class_type=f"{cls_hint[0]}:{cls_hint[1]}" if cls_hint else "",
                )
                init_spec.param_nodes[fname] = pnode
                fnode = self._get_or_create_field_node(cls_spec, fname, cls_node.lineno)
                self.dfg.add_edge(
                    source=pnode,
                    target=fnode,
                    file=rel,
                    line=cls_node.lineno,
                    relation="field_write",
                    certainty="direct",
                    evidence=f"dataclass {cls_node.name}.{fname} initialized from arg '{fname}'",
                )
            init_spec.return_node = self.dfg.add_node(
                file=rel,
                scope=init_scope,
                scope_id=cls_id,
                symbol="<return>",
                line=cls_node.lineno,
                kind="return",
                certainty="direct",
                evidence=f"instance of {cls_node.name}",
            )
            cls_spec.methods["__init__"] = init_spec
            self.functions[(rel, init_scope)] = init_spec

        self.classes[(rel, cls_node.name)] = cls_spec
        return cls_spec

    def _get_or_create_field_node(self, cls_spec: ClassSpec, attr_name: str, line: int) -> str:
        if attr_name not in cls_spec.field_nodes:
            cls_spec.field_nodes[attr_name] = self.dfg.add_node(
                file=cls_spec.file,
                scope=cls_spec.name,
                scope_id=cls_spec.scope_id,
                symbol=f"self.{attr_name}",
                line=line,
                kind="variable",
                certainty="direct",
                evidence=f"attribute self.{attr_name} on {cls_spec.name}",
            )
        return cls_spec.field_nodes[attr_name]

    def _lookup_method(self, cls_key: tuple[str, str], method_name: str, visited: set[tuple[str, str]] | None = None) -> CallableSpec | None:
        if visited is None:
            visited = set()
        if cls_key in visited:
            return None
        visited.add(cls_key)
        cls_spec = self.classes.get(cls_key)
        if not cls_spec:
            return None
        if method_name in cls_spec.methods:
            m = cls_spec.methods[method_name]
            return None if m.is_property else m
        for base in cls_spec.bases:
            found = self._lookup_method(base, method_name, visited)
            if found is not None:
                return found
        return None

    def _lookup_field_kind(
        self,
        cls_key: tuple[str, str],
        attr_name: str,
        visited: set[tuple[str, str]] | None = None,
    ) -> tuple[str, Any] | None:
        if visited is None:
            visited = set()
        if cls_key in visited:
            return None
        visited.add(cls_key)
        cls_spec = self.classes.get(cls_key)
        if not cls_spec:
            return None
        if attr_name in cls_spec.field_class_types:
            return ("ws", cls_spec.field_class_types[attr_name])
        if attr_name in cls_spec.external_fields:
            return ("ext", None)
        for base in cls_spec.bases:
            hit = self._lookup_field_kind(base, attr_name, visited)
            if hit is not None:
                return hit
        return None

    def _walk_receiver_chain(
        self,
        file_rel: str,
        chain_prefix: list[str],
        env: dict[str, VarBinding],
        owner_class: tuple[str, str] | None,
    ) -> tuple[str, tuple[str, str] | None, tuple[str, ...]]:
        """
        Walk `chain[:-1]` starting from `self` or a typed binding in `env`.
        Returns (kind, cls_key, node_ids) where kind is 'ws' | 'ext' | 'unknown'.
        """
        if not chain_prefix:
            return ("unknown", None, ())
        root = chain_prefix[0]
        cur_cls: tuple[str, str] | None = None
        recv_ids: tuple[str, ...] = ()
        is_ext = False

        if root == "self" and owner_class is not None:
            cur_cls = owner_class
            recv_ids = env["self"].node_ids if "self" in env else ()
        elif root in env:
            recv_ids = env[root].node_ids
            if len(env[root].class_types) == 1:
                cur_cls = env[root].class_types[0]
            else:
                return ("unknown", None, recv_ids)
        else:
            return ("unknown", None, ())

        for idx, seg in enumerate(chain_prefix[1:]):
            if is_ext:
                return ("ext", None, recv_ids)
            if cur_cls is None:
                return ("unknown", None, recv_ids)
            if idx == 0 and root == "self":
                cls_spec = self.classes.get(cur_cls)
                if cls_spec and seg in cls_spec.field_nodes:
                    recv_ids = tuple(dict.fromkeys([cls_spec.field_nodes[seg], *recv_ids]))
            fhit = self._lookup_field_kind(cur_cls, seg)
            if not fhit:
                return ("unknown", None, recv_ids)
            if fhit[0] == "ext":
                is_ext = True
                cur_cls = None
            elif fhit[0] == "ws":
                cur_cls = fhit[1]
            else:
                return ("unknown", None, recv_ids)

        if is_ext:
            return ("ext", None, recv_ids)
        if cur_cls is not None:
            return ("ws", cur_cls, recv_ids)
        return ("unknown", None, recv_ids)

    # ------------------------------------------------------------------
    # Phase 2: Body Analysis
    # ------------------------------------------------------------------

    def _analyze_module_body(self, rel: str, tree: ast.Module) -> None:
        env: dict[str, VarBinding] = {}
        self.module_envs[rel] = env
        assigned, globals_decl = _collect_assigned_locals(tree)
        # Walk module-level statements (except class/function defs which have their own scopes)
        for stmt in tree.body:
            if isinstance(stmt, (ast.Import, ast.ImportFrom, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            if isinstance(stmt, ast.If) and _is_main_guard(stmt):
                main_env = dict(env)
                self._walk_stmts(
                    stmt.body,
                    file_rel=rel,
                    scope_name="__main__",
                    scope_id=f"entry:{rel}:__module__",
                    env=main_env,
                    local_assigned=set(),
                    globals_decl=globals_decl,
                    owner_class=None,
                    callable_spec=None,
                )
                continue
            self._walk_stmt(
                stmt,
                file_rel=rel,
                scope_name="<module>",
                scope_id=f"file:{rel}",
                env=env,
                local_assigned=assigned,
                globals_decl=globals_decl,
                owner_class=None,
                callable_spec=None,
            )

    def _analyze_file_callables(self, rel: str, tree: ast.Module) -> None:
        for stmt in tree.body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                spec = self.functions.get((rel, stmt.name))
                if spec:
                    self._analyze_callable_body(spec)
            elif isinstance(stmt, ast.ClassDef):
                cls_spec = self.classes.get((rel, stmt.name))
                if cls_spec:
                    # Analyze __init__ first so field writes establish self.<attr>
                    ordered_methods = sorted(
                        cls_spec.methods.items(),
                        key=lambda kv: (0 if kv[0] == "__init__" else 1, kv[1].node.lineno if kv[1].node else 0),
                    )
                    for _, mspec in ordered_methods:
                        if mspec.node is not None:
                            self._analyze_callable_body(mspec)

    def _analyze_callable_body(self, spec: CallableSpec) -> None:
        if spec.node is None:
            return
        env: dict[str, VarBinding] = {}
        assigned, globals_decl = _collect_assigned_locals(spec.node)

        # Initialize parameters in scope environment
        for pname, pnode_id in spec.param_nodes.items():
            clean_name = pname.lstrip("*")
            if spec.is_method and not spec.is_static and pname == "self" and spec.owner_class:
                env[clean_name] = VarBinding((pnode_id,), (spec.owner_class,))
                continue
            cls_types = (spec.param_class_hints[clean_name],) if clean_name in spec.param_class_hints else ()
            env[clean_name] = VarBinding(node_ids=(pnode_id,), class_types=cls_types)

            # Connect default expression if it references a workspace symbol/constant
            if clean_name in spec.defaults:
                def_res = self._eval_expr(
                    spec.defaults[clean_name],
                    file_rel=spec.file,
                    scope_name=spec.scope_name,
                    scope_id=spec.scope_id,
                    env={},
                    local_assigned=set(),
                    globals_decl=set(),
                    owner_class=spec.owner_class,
                )
                for src_id in def_res.node_ids:
                    self.dfg.add_edge(
                        source=src_id,
                        target=pnode_id,
                        file=spec.file,
                        line=spec.node.lineno,
                        relation="direct_assign",
                        certainty="possible",
                        evidence=f"default value for parameter '{clean_name}' in {spec.scope_name}()",
                    )

        self._walk_stmts(
            spec.node.body,
            file_rel=spec.file,
            scope_name=spec.scope_name,
            scope_id=spec.scope_id,
            env=env,
            local_assigned=assigned,
            globals_decl=globals_decl,
            owner_class=spec.owner_class,
            callable_spec=spec,
        )

    # ------------------------------------------------------------------
    # Statement & Expression Abstract Interpretation
    # ------------------------------------------------------------------

    def _walk_stmts(
        self,
        stmts: list[ast.stmt],
        *,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        env: dict[str, VarBinding],
        local_assigned: set[str],
        globals_decl: set[str],
        owner_class: tuple[str, str] | None,
        callable_spec: CallableSpec | None,
        in_branch: bool = False,
    ) -> bool:
        """Walk a statement list. Returns True if control flow definitely terminated (return/raise)."""
        for stmt in stmts:
            terminated = self._walk_stmt(
                stmt,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                callable_spec=callable_spec,
                in_branch=in_branch,
            )
            if terminated:
                return True
        return False

    def _walk_stmt(
        self,
        stmt: ast.stmt,
        *,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        env: dict[str, VarBinding],
        local_assigned: set[str],
        globals_decl: set[str],
        owner_class: tuple[str, str] | None,
        callable_spec: CallableSpec | None,
        in_branch: bool = False,
    ) -> bool:
        line = getattr(stmt, "lineno", 1)

        if isinstance(stmt, ast.Assign):
            rhs = self._eval_expr(
                stmt.value,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                preferred_target_symbol=stmt.targets[0].id if len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name) else "",
                materialize_constants=True,
            )
            for target in stmt.targets:
                self._assign_target(
                    target,
                    rhs,
                    line=line,
                    stmt_text=_unparse_short(stmt),
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    is_direct_rhs=isinstance(stmt.value, (ast.Name, ast.Constant)),
                )
            return False

        if isinstance(stmt, ast.AnnAssign):
            annot_cls = self._resolve_class_expr(file_rel, stmt.annotation)
            if stmt.value is not None:
                rhs = self._eval_expr(
                    stmt.value,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    preferred_target_symbol=stmt.target.id if isinstance(stmt.target, ast.Name) else "",
                    materialize_constants=True,
                )
                if annot_cls and annot_cls not in rhs.class_types:
                    rhs = ExprResult(rhs.node_ids, rhs.class_types + (annot_cls,), rhs.certainty)
                self._assign_target(
                    stmt.target,
                    rhs,
                    line=line,
                    stmt_text=_unparse_short(stmt),
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    is_direct_rhs=isinstance(stmt.value, (ast.Name, ast.Constant)),
                )
            elif isinstance(stmt.target, ast.Name) and annot_cls:
                existing = env.get(stmt.target.id)
                if existing:
                    env[stmt.target.id] = VarBinding(existing.node_ids, (annot_cls,))
                else:
                    nid = self.dfg.add_node(
                        file=file_rel,
                        scope=scope_name,
                        scope_id=scope_id,
                        symbol=stmt.target.id,
                        line=line,
                        kind="variable",
                        certainty="direct",
                        evidence=f"annotated {stmt.target.id}: {annot_cls[1]}",
                        class_type=f"{annot_cls[0]}:{annot_cls[1]}",
                    )
                    env[stmt.target.id] = VarBinding((nid,), (annot_cls,))
            return False

        if isinstance(stmt, ast.AugAssign):
            lhs_val = self._eval_expr(
                stmt.target,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            rhs_val = self._eval_expr(
                stmt.value,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            combined = ExprResult(
                node_ids=tuple(dict.fromkeys(lhs_val.node_ids + rhs_val.node_ids)),
                class_types=lhs_val.class_types,
                certainty="inferred",
            )
            self._assign_target(
                stmt.target,
                combined,
                line=line,
                stmt_text=_unparse_short(stmt),
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                is_direct_rhs=False,
            )
            return False

        if isinstance(stmt, ast.Expr):
            self._eval_expr(
                stmt.value,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            return False

        if isinstance(stmt, ast.Return):
            if stmt.value is not None and callable_spec is not None:
                res = self._eval_expr(
                    stmt.value,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    materialize_constants=True,
                )
                callable_spec.return_class_types.update(res.class_types)
                for src_id in res.node_ids:
                    src_node = self.dfg.nodes.get(src_id)
                    # Avoid redundant return_value if src_id already came from return_to directly on return line?
                    # No: keeping return_value -> <return> makes return node always the unified exit!
                    cert = "possible" if in_branch else (res.certainty if res.certainty in ("dynamic", "unknown") else "direct")
                    self.dfg.add_edge(
                        source=src_id,
                        target=callable_spec.return_node,
                        file=file_rel,
                        line=line,
                        relation="return_value",
                        certainty=cert,
                        evidence=f"return {_unparse_short(stmt.value)} in {scope_name}()",
                    )
            return True

        if isinstance(stmt, ast.Raise):
            if stmt.exc:
                self._eval_expr(
                    stmt.exc,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                )
            return True

        if isinstance(stmt, ast.If):
            self._eval_expr(
                stmt.test,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            then_env = dict(env)
            else_env = dict(env)
            then_term = self._walk_stmts(
                stmt.body,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=then_env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                callable_spec=callable_spec,
                in_branch=True,
            )
            else_term = False
            if stmt.orelse:
                else_term = self._walk_stmts(
                    stmt.orelse,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=else_env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    callable_spec=callable_spec,
                    in_branch=True,
                )

            if then_term and else_term:
                return True
            if then_term and not else_term:
                env.clear()
                env.update(else_env)
                return False
            if else_term and not then_term:
                env.clear()
                env.update(then_env)
                return False

            self._merge_branch_envs(
                env,
                [then_env, else_env],
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                line=line,
                evidence_prefix=f"branch merge after if {_unparse_short(stmt.test, 40)}",
            )
            return False

        if isinstance(stmt, (ast.For, ast.AsyncFor)):
            iter_res = self._eval_expr(
                stmt.iter,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            pre_env = dict(env)
            loop_env = dict(env)
            iter_binding = ExprResult(
                node_ids=iter_res.node_ids,
                class_types=(),
                certainty="inferred",
            )
            self._assign_target(
                stmt.target,
                iter_binding,
                line=line,
                stmt_text=f"for {_unparse_short(stmt.target)} in {_unparse_short(stmt.iter)}",
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=loop_env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                is_direct_rhs=False,
                relation_override="iteration",
            )
            self._walk_stmts(
                stmt.body,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=loop_env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                callable_spec=callable_spec,
                in_branch=True,
            )
            if stmt.orelse:
                self._walk_stmts(
                    stmt.orelse,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=loop_env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    callable_spec=callable_spec,
                    in_branch=True,
                )
            # Loop body may execute 0 or more times: keep loop effects and pre-loop state
            self._merge_branch_envs(
                env,
                [loop_env, pre_env],
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                line=line,
                evidence_prefix=f"loop merge ({_unparse_short(stmt.target)} in {_unparse_short(stmt.iter, 32)})",
                prefer_first_if_mutated=True,
            )
            return False

        if isinstance(stmt, ast.While):
            self._eval_expr(
                stmt.test,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            pre_env = dict(env)
            body_env = dict(env)
            self._walk_stmts(
                stmt.body,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=body_env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                callable_spec=callable_spec,
                in_branch=True,
            )
            self._merge_branch_envs(
                env,
                [body_env, pre_env],
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                line=line,
                evidence_prefix="while-loop merge",
                prefer_first_if_mutated=True,
            )
            return False

        if isinstance(stmt, (ast.With, ast.AsyncWith)):
            for item in stmt.items:
                ctx_res = self._eval_expr(
                    item.context_expr,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                )
                if item.optional_vars is not None:
                    self._assign_target(
                        item.optional_vars,
                        ctx_res,
                        line=line,
                        stmt_text=_unparse_short(item.context_expr),
                        file_rel=file_rel,
                        scope_name=scope_name,
                        scope_id=scope_id,
                        env=env,
                        local_assigned=local_assigned,
                        globals_decl=globals_decl,
                        owner_class=owner_class,
                        is_direct_rhs=False,
                    )
            return self._walk_stmts(
                stmt.body,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                callable_spec=callable_spec,
                in_branch=in_branch,
            )

        if isinstance(stmt, ast.Try):
            pre_env = dict(env)
            try_env = dict(env)
            try_term = self._walk_stmts(
                stmt.body,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=try_env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                callable_spec=callable_spec,
                in_branch=True,
            )
            branch_envs: list[dict[str, VarBinding]] = []
            if not try_term:
                branch_envs.append(try_env)
            for handler in stmt.handlers:
                h_env = dict(pre_env)
                if handler.name:
                    exc_id = self.dfg.add_node(
                        file=file_rel,
                        scope=scope_name,
                        scope_id=scope_id,
                        symbol=handler.name,
                        line=handler.lineno,
                        kind="variable",
                        certainty="possible",
                        evidence=f"except handler variable '{handler.name}'",
                    )
                    h_env[handler.name] = VarBinding((exc_id,), ())
                h_term = self._walk_stmts(
                    handler.body,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=h_env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    callable_spec=callable_spec,
                    in_branch=True,
                )
                if not h_term:
                    branch_envs.append(h_env)
            if branch_envs:
                self._merge_branch_envs(
                    env,
                    branch_envs,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    line=line,
                    evidence_prefix="try/except merge",
                )
            if stmt.finalbody:
                self._walk_stmts(
                    stmt.finalbody,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    callable_spec=callable_spec,
                    in_branch=in_branch,
                )
            return False

        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            # Nested function: register & analyze in its own isolated scope so shadowing never leaks
            nested_scope = f"{scope_name}.{stmt.name}"
            nested_spec = self._register_callable(file_rel, nested_scope, scope_id, stmt)
            self._analyze_callable_body(nested_spec)
            fn_node = self.dfg.add_node(
                file=file_rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=stmt.name,
                line=line,
                kind="variable",
                certainty="direct",
                evidence=f"nested function {stmt.name}()",
            )
            env[stmt.name] = VarBinding((fn_node,), ())
            return False

        return False

    def _merge_branch_envs(
        self,
        out_env: dict[str, VarBinding],
        branch_envs: list[dict[str, VarBinding]],
        *,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        line: int,
        evidence_prefix: str,
        prefer_first_if_mutated: bool = False,
    ) -> None:
        all_names: set[str] = set()
        for b in branch_envs:
            all_names.update(b.keys())

        for name in sorted(all_names):
            node_ids: list[str] = []
            cls_types: list[tuple[str, str]] = []
            for b in branch_envs:
                binding = b.get(name)
                if binding:
                    for nid in binding.node_ids:
                        if nid not in node_ids:
                            node_ids.append(nid)
                    for ct in binding.class_types:
                        if ct not in cls_types:
                            cls_types.append(ct)

            if len(node_ids) == 0:
                continue
            if len(node_ids) == 1:
                out_env[name] = VarBinding((node_ids[0],), tuple(cls_types))
                continue

            # If this is a loop merge where loop mutated e.g. `readings = []` -> `readings.append(...)`,
            # node_ids[0] already has an edge from node_ids[1] (pre-loop), so avoid redundant branch merge when strictly linear.
            if prefer_first_if_mutated and len(node_ids) == 2 and self._is_direct_ancestor(node_ids[1], node_ids[0]):
                out_env[name] = VarBinding((node_ids[0],), tuple(cls_types))
                continue

            merge_id = self.dfg.add_node(
                file=file_rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=name,
                line=line,
                kind="branch_merge",
                certainty="possible",
                evidence=f"{evidence_prefix} for '{name}'",
                class_type=f"{cls_types[0][0]}:{cls_types[0][1]}" if len(cls_types) == 1 else "",
            )
            for nid in node_ids:
                self.dfg.add_edge(
                    source=nid,
                    target=merge_id,
                    file=file_rel,
                    line=line,
                    relation="branch_merge",
                    certainty="possible",
                    evidence=f"possible path for '{name}' ({evidence_prefix})",
                )
            out_env[name] = VarBinding((merge_id,), tuple(cls_types))

    def _is_direct_ancestor(self, candidate_prev: str, candidate_next: str) -> bool:
        return self.dfg.has_edge_between(candidate_prev, candidate_next)

    def _assign_target(
        self,
        target: ast.AST,
        rhs: ExprResult,
        *,
        line: int,
        stmt_text: str,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        env: dict[str, VarBinding],
        local_assigned: set[str],
        globals_decl: set[str],
        owner_class: tuple[str, str] | None,
        is_direct_rhs: bool,
        relation_override: str | None = None,
    ) -> None:
        if isinstance(target, ast.Name):
            var_name = target.id
            # If RHS already created a single node specifically for this assignment (e.g. direct call result or constant)
            # check if we can reuse or create variable node cleanly:
            existing_rhs_node = self.dfg.nodes.get(rhs.node_ids[0]) if len(rhs.node_ids) == 1 else None
            if (
                existing_rhs_node is not None
                and existing_rhs_node.file == file_rel
                and existing_rhs_node.scope == scope_name
                and existing_rhs_node.symbol == var_name
                and existing_rhs_node.line == line
                and relation_override is None
            ):
                env[var_name] = VarBinding((existing_rhs_node.id,), rhs.class_types)
                return

            kind = "instance" if rhs.class_types else ("constant" if scope_name == "<module>" and is_direct_rhs and not rhs.node_ids else "variable")
            cert = rhs.certainty if rhs.certainty in ("possible", "dynamic", "unknown") else ("direct" if is_direct_rhs else "inferred")
            if relation_override == "iteration":
                cert = "inferred"

            var_node_id = self.dfg.add_node(
                file=file_rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=var_name,
                line=line,
                kind=kind,
                certainty=cert,
                evidence=stmt_text or f"{var_name} = ...",
                class_type=f"{rhs.class_types[0][0]}:{rhs.class_types[0][1]}" if len(rhs.class_types) == 1 else "",
            )

            for src_id in rhs.node_ids:
                src_node = self.dfg.nodes.get(src_id)
                if relation_override:
                    rel_kind = relation_override
                    edge_cert = "inferred"
                elif src_node and src_node.kind == "return":
                    # Handled if return_to wasn't already emitted
                    rel_kind = "direct_assign"
                    edge_cert = "direct"
                elif is_direct_rhs:
                    rel_kind = "direct_assign"
                    edge_cert = rhs.certainty if rhs.certainty in ("dynamic", "unknown", "possible") else "direct"
                else:
                    rel_kind = "transformed"
                    edge_cert = rhs.certainty if rhs.certainty in ("dynamic", "unknown", "possible") else "inferred"

                self.dfg.add_edge(
                    source=src_id,
                    target=var_node_id,
                    file=file_rel,
                    line=line,
                    relation=rel_kind,
                    certainty=edge_cert,
                    evidence=stmt_text or f"assigns to {var_name}",
                )

            env[var_name] = VarBinding((var_node_id,), rhs.class_types)
            if scope_name != "<module>" and var_name in globals_decl and file_rel in self.module_envs:
                self.module_envs[file_rel][var_name] = env[var_name]
            return

        if isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                self._assign_target(
                    elt,
                    ExprResult(rhs.node_ids, (), "inferred"),
                    line=line,
                    stmt_text=stmt_text,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    is_direct_rhs=False,
                    relation_override=relation_override or "transformed",
                )
            return

        if isinstance(target, ast.Attribute):
            if isinstance(target.value, ast.Name) and target.value.id == "self" and owner_class is not None:
                cls_spec = self.classes.get(owner_class)
                if cls_spec:
                    fnode = self._get_or_create_field_node(cls_spec, target.attr, line)
                    for src_id in rhs.node_ids:
                        self.dfg.add_edge(
                            source=src_id,
                            target=fnode,
                            file=file_rel,
                            line=line,
                            relation="field_write",
                            certainty="direct" if is_direct_rhs else "inferred",
                            evidence=stmt_text or f"writes self.{target.attr}",
                        )
            return

        if isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name):
            base_name = target.value.id
            prev_binding = env.get(base_name)
            mut_id = self.dfg.add_node(
                file=file_rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=base_name,
                line=line,
                kind="variable",
                certainty="inferred",
                evidence=stmt_text or f"mutates {base_name}[...]",
                class_type=(
                    f"{prev_binding.class_types[0][0]}:{prev_binding.class_types[0][1]}"
                    if prev_binding and len(prev_binding.class_types) == 1
                    else ""
                ),
            )
            if prev_binding:
                for prev_id in prev_binding.node_ids:
                    self.dfg.add_edge(
                        source=prev_id,
                        target=mut_id,
                        file=file_rel,
                        line=line,
                        relation="direct_assign",
                        certainty="direct",
                        evidence=f"prior state of {base_name}",
                    )
            for src_id in rhs.node_ids:
                self.dfg.add_edge(
                    source=src_id,
                    target=mut_id,
                    file=file_rel,
                    line=line,
                    relation="mutation",
                    certainty="inferred",
                    evidence=stmt_text or f"updates {base_name}",
                )
            env[base_name] = VarBinding((mut_id,), prev_binding.class_types if prev_binding else ())

    def _eval_expr(
        self,
        expr: ast.AST | None,
        *,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        env: dict[str, VarBinding],
        local_assigned: set[str],
        globals_decl: set[str],
        owner_class: tuple[str, str] | None,
        preferred_target_symbol: str = "",
        materialize_constants: bool = False,
    ) -> ExprResult:
        if expr is None:
            return ExprResult()

        line = getattr(expr, "lineno", 1)

        if isinstance(expr, ast.Name):
            name = expr.id
            if name in env:
                b = env[name]
                return ExprResult(b.node_ids, b.class_types, "direct")
            # Module-level fallback if not shadowed as an unassigned local
            if name not in local_assigned or name in globals_decl:
                mod_env = self.module_envs.get(file_rel, {})
                if name in mod_env:
                    b = mod_env[name]
                    return ExprResult(b.node_ids, b.class_types, "direct")
                resolved = self._resolve_binding_target(file_rel, name)
                if resolved and resolved[1]:
                    t_file, t_sym = resolved
                    t_mod_env = self.module_envs.get(t_file, {})
                    if t_sym in t_mod_env:
                        b = t_mod_env[t_sym]
                        return ExprResult(b.node_ids, b.class_types, "direct")
            return ExprResult()

        if isinstance(expr, ast.Constant):
            if not materialize_constants:
                return ExprResult()
            val_preview = _unparse_short(expr, 40)
            lit_id = self.dfg.add_node(
                file=file_rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=preferred_target_symbol or f"literal({val_preview})",
                line=line,
                kind="constant",
                certainty="direct",
                evidence=f"literal {val_preview}",
            )
            return ExprResult((lit_id,), (), "direct")

        if isinstance(expr, (ast.List, ast.Tuple, ast.Set)):
            # Collapse pure-literal containers into a single constant node when assigned/returned
            if materialize_constants and expr.elts and all(isinstance(e, ast.Constant) for e in expr.elts):
                preview = _unparse_short(expr, 44)
                lit_id = self.dfg.add_node(
                    file=file_rel,
                    scope=scope_name,
                    scope_id=scope_id,
                    symbol=preferred_target_symbol or preview,
                    line=line,
                    kind="constant",
                    certainty="direct",
                    evidence=f"constant {preview}",
                )
                return ExprResult((lit_id,), (), "direct")
            collected: list[str] = []
            for elt in expr.elts:
                r = self._eval_expr(
                    elt,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                )
                collected.extend(r.node_ids)
            if not collected:
                if not materialize_constants:
                    return ExprResult()
                preview = _unparse_short(expr, 36) or "[]"
                lit_id = self.dfg.add_node(
                    file=file_rel,
                    scope=scope_name,
                    scope_id=scope_id,
                    symbol=preferred_target_symbol or preview,
                    line=line,
                    kind="constant",
                    certainty="direct",
                    evidence=f"container literal {preview}",
                )
                return ExprResult((lit_id,), (), "direct")
            return ExprResult(tuple(dict.fromkeys(collected)), (), "inferred")

        if isinstance(expr, ast.Dict):
            collected: list[str] = []
            for k in expr.keys:
                if k is not None:
                    collected.extend(
                        self._eval_expr(
                            k,
                            file_rel=file_rel,
                            scope_name=scope_name,
                            scope_id=scope_id,
                            env=env,
                            local_assigned=local_assigned,
                            globals_decl=globals_decl,
                            owner_class=owner_class,
                        ).node_ids
                    )
            for v in expr.values:
                collected.extend(
                    self._eval_expr(
                        v,
                        file_rel=file_rel,
                        scope_name=scope_name,
                        scope_id=scope_id,
                        env=env,
                        local_assigned=local_assigned,
                        globals_decl=globals_decl,
                        owner_class=owner_class,
                    ).node_ids
                )
            if not collected:
                lit_id = self.dfg.add_node(
                    file=file_rel,
                    scope=scope_name,
                    scope_id=scope_id,
                    symbol=preferred_target_symbol or "{}",
                    line=line,
                    kind="constant",
                    certainty="direct",
                    evidence="empty dict literal {}",
                )
                return ExprResult((lit_id,), (), "direct")
            return ExprResult(tuple(dict.fromkeys(collected)), (), "inferred")

        if isinstance(expr, ast.Await):
            return self._eval_expr(
                expr.value,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                preferred_target_symbol=preferred_target_symbol,
                materialize_constants=materialize_constants,
            )

        if isinstance(expr, ast.Attribute):
            # self.attr inside class method
            if isinstance(expr.value, ast.Name) and expr.value.id == "self" and owner_class is not None:
                cls_spec = self.classes.get(owner_class)
                if cls_spec:
                    fnode = self._get_or_create_field_node(cls_spec, expr.attr, line)
                    self_ids = env["self"].node_ids if "self" in env else ()
                    combined = tuple(dict.fromkeys([fnode, *self_ids]))
                    fhit = self._lookup_field_kind(owner_class, expr.attr)
                    cls_types = (fhit[1],) if fhit and fhit[0] == "ws" else ()
                    is_ext = bool(fhit and fhit[0] == "ext")
                    return ExprResult(combined, cls_types, "direct", is_external=is_ext)
            chain = _attr_chain(expr)
            if chain:
                res = self._resolve_attr_target(file_rel, chain, local_assigned)
                if res and res[0] == "data":
                    _, t_file, t_sym = res
                    b = self.module_envs.get(t_file, {}).get(t_sym)
                    if b:
                        return ExprResult(b.node_ids, b.class_types, "direct")
                if len(chain) >= 2:
                    rkind, rcls, rids = self._walk_receiver_chain(file_rel, chain, env, owner_class)
                    if rkind == "ws" and rcls is not None:
                        return ExprResult(rids, (rcls,), "inferred" if rids else "direct")
                    if rkind == "ext":
                        return ExprResult(rids, (), "inferred" if rids else "direct", is_external=True)
            base_res = self._eval_expr(
                expr.value,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            return ExprResult(base_res.node_ids, (), "inferred" if base_res.node_ids else "direct")

        if isinstance(expr, ast.Call):
            return self._eval_call(
                expr,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                preferred_target_symbol=preferred_target_symbol,
            )

        if isinstance(expr, (ast.ListComp, ast.SetComp, ast.GeneratorExp)):
            return self._eval_comprehension(
                expr,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )

        if isinstance(expr, ast.DictComp):
            return self._eval_comprehension(
                expr,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )

        if isinstance(expr, ast.IfExp):
            self._eval_expr(
                expr.test,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            b1 = self._eval_expr(
                expr.body,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            b2 = self._eval_expr(
                expr.orelse,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            merged_ids = tuple(dict.fromkeys(b1.node_ids + b2.node_ids))
            merged_cls = tuple(dict.fromkeys(b1.class_types + b2.class_types))
            return ExprResult(merged_ids, merged_cls, "possible")

        if isinstance(expr, ast.Subscript):
            val_res = self._eval_expr(
                expr.value,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            self._eval_expr(
                expr.slice,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            return ExprResult(val_res.node_ids, (), "inferred")

        # Generic composite expression (BinOp, Compare, BoolOp, JoinedStr, UnaryOp, Await, etc.)
        collected: list[str] = []
        worst_cert = "inferred"
        for child in ast.iter_child_nodes(expr):
            if isinstance(child, (ast.expr_context, ast.operator, ast.unaryop, ast.cmpop, ast.boolop)):
                continue
            r = self._eval_expr(
                child,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            for nid in r.node_ids:
                if nid not in collected:
                    collected.append(nid)
            if r.certainty in ("dynamic", "unknown"):
                worst_cert = r.certainty
        return ExprResult(tuple(collected), (), worst_cert if collected else "direct")

    def _eval_comprehension(
        self,
        comp: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp,
        *,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        env: dict[str, VarBinding],
        local_assigned: set[str],
        globals_decl: set[str],
        owner_class: tuple[str, str] | None,
    ) -> ExprResult:
        # Isolated child environment so comprehension variables never shadow outer variables
        comp_env = dict(env)
        comp_locals = set(local_assigned)

        for gen in comp.generators:
            iter_res = self._eval_expr(
                gen.iter,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=comp_env,
                local_assigned=comp_locals,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            for tname in self._target_names(gen.target):
                comp_locals.add(tname)
            self._assign_target(
                gen.target,
                ExprResult(iter_res.node_ids, (), "inferred"),
                line=getattr(comp, "lineno", 1),
                stmt_text=f"comprehension {_unparse_short(gen.target)} in {_unparse_short(gen.iter)}",
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=comp_env,
                local_assigned=comp_locals,
                globals_decl=globals_decl,
                owner_class=owner_class,
                is_direct_rhs=False,
                relation_override="iteration",
            )
            for if_cond in gen.ifs:
                self._eval_expr(
                    if_cond,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=comp_env,
                    local_assigned=comp_locals,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                )

        if isinstance(comp, ast.DictComp):
            k_res = self._eval_expr(
                comp.key,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=comp_env,
                local_assigned=comp_locals,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            v_res = self._eval_expr(
                comp.value,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=comp_env,
                local_assigned=comp_locals,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            ids = tuple(dict.fromkeys(k_res.node_ids + v_res.node_ids))
            return ExprResult(ids, (), "inferred")

        elt_res = self._eval_expr(
            comp.elt,
            file_rel=file_rel,
            scope_name=scope_name,
            scope_id=scope_id,
            env=comp_env,
            local_assigned=comp_locals,
            globals_decl=globals_decl,
            owner_class=owner_class,
        )
        return ExprResult(elt_res.node_ids, (), "inferred")

    def _target_names(self, node: ast.AST) -> list[str]:
        if isinstance(node, ast.Name):
            return [node.id]
        if isinstance(node, (ast.Tuple, ast.List)):
            out: list[str] = []
            for e in node.elts:
                out.extend(self._target_names(e))
            return out
        return []

    def _eval_call(
        self,
        call: ast.Call,
        *,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        env: dict[str, VarBinding],
        local_assigned: set[str],
        globals_decl: set[str],
        owner_class: tuple[str, str] | None,
        preferred_target_symbol: str = "",
    ) -> ExprResult:
        line = getattr(call, "lineno", 1)
        call_text = _unparse_short(call, 72)

        # Helper to evaluate all call arguments once when callee is external/dynamic/unresolved
        def eval_all_args() -> list[str]:
            ids: list[str] = []
            for a in call.args:
                arg_expr = a.value if isinstance(a, ast.Starred) else a
                r = self._eval_expr(
                    arg_expr,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                )
                for nid in r.node_ids:
                    if nid not in ids:
                        ids.append(nid)
            for kw in call.keywords:
                r = self._eval_expr(
                    kw.value,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                )
                for nid in r.node_ids:
                    if nid not in ids:
                        ids.append(nid)
            return ids

        func = call.func

        # 1. Dynamic subscript or chained call: handlers[k](...) or get_fn()(...)
        if isinstance(func, (ast.Subscript, ast.Call)):
            self._eval_expr(
                func,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )
            arg_ids = eval_all_args()
            b_id = self.dfg.add_node(
                file=file_rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=f"{_unparse_short(func, 28)}()",
                line=line,
                kind="unknown_boundary",
                certainty="dynamic",
                boundary_kind="dynamic",
                evidence=f"dynamic call {call_text}",
            )
            for aid in arg_ids:
                self.dfg.add_edge(
                    source=aid,
                    target=b_id,
                    file=file_rel,
                    line=line,
                    relation="dynamic_call",
                    certainty="dynamic",
                    evidence=f"passed to dynamic call {call_text}",
                )
            return ExprResult((b_id,), (), "dynamic")

        chain = _attr_chain(func)
        if not chain:
            # Constant receiver method like `"\n".join(lines)` or `"{}".format(x)`
            if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Constant):
                arg_ids = eval_all_args()
                if func.attr in COMMON_NON_TRACKED_METHODS:
                    return ExprResult(tuple(arg_ids), (), "inferred" if arg_ids else "direct")
                b_id = self.dfg.add_node(
                    file=file_rel,
                    scope=scope_name,
                    scope_id=scope_id,
                    symbol=f"literal.{func.attr}()",
                    line=line,
                    kind="unknown_boundary",
                    certainty="inferred",
                    boundary_kind="external",
                    evidence=f"literal method call {call_text}",
                )
                for aid in arg_ids:
                    self.dfg.add_edge(
                        source=aid,
                        target=b_id,
                        file=file_rel,
                        line=line,
                        relation="external_call",
                        certainty="inferred",
                        evidence=f"passed to {call_text}",
                    )
                return ExprResult((b_id,), (), "inferred")

            # super().method(...) inside a subclass method
            if (
                isinstance(func, ast.Attribute)
                and isinstance(func.value, ast.Call)
                and isinstance(func.value.func, ast.Name)
                and func.value.func.id == "super"
                and owner_class is not None
            ):
                cls_spec = self.classes.get(owner_class)
                if cls_spec:
                    for base in cls_spec.bases:
                        mspec = self._lookup_method(base, func.attr)
                        if mspec is not None:
                            return self._invoke_callable_spec(
                                mspec,
                                call=call,
                                file_rel=file_rel,
                                scope_name=scope_name,
                                scope_id=scope_id,
                                env=env,
                                local_assigned=local_assigned,
                                globals_decl=globals_decl,
                                owner_class=owner_class,
                                preferred_target_symbol=preferred_target_symbol,
                            )

            arg_ids = eval_all_args()
            b_id = self.dfg.add_node(
                file=file_rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol="dynamic_call()",
                line=line,
                kind="unknown_boundary",
                certainty="dynamic",
                boundary_kind="dynamic",
                evidence=f"dynamic expression call {call_text}",
            )
            for aid in arg_ids:
                self.dfg.add_edge(
                    source=aid,
                    target=b_id,
                    file=file_rel,
                    line=line,
                    relation="dynamic_call",
                    certainty="dynamic",
                    evidence=f"passed to {call_text}",
                )
            return ExprResult((b_id,), (), "dynamic")

        root_name = chain[0]
        full_name = ".".join(chain)

        # 2. Explicit dynamic primitives (getattr, importlib.import_module, etc.)
        if (len(chain) == 1 and root_name in DYNAMIC_CALL_NAMES) or (
            len(chain) >= 2 and (root_name, chain[1]) in DYNAMIC_MODULE_CALLS
        ):
            arg_ids = eval_all_args()
            b_id = self.dfg.add_node(
                file=file_rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=f"{full_name}()",
                line=line,
                kind="unknown_boundary",
                certainty="dynamic",
                boundary_kind="dynamic",
                evidence=f"dynamic runtime call {call_text}",
            )
            for aid in arg_ids:
                self.dfg.add_edge(
                    source=aid,
                    target=b_id,
                    file=file_rel,
                    line=line,
                    relation="dynamic_call",
                    certainty="dynamic",
                    evidence=f"passed to {full_name}()",
                )
            return ExprResult((b_id,), (), "dynamic")

        # 3. Single-name call: foo(...)
        if len(chain) == 1:
            is_module_scope = scope_name in ("<module>", "__main__")
            # Shadowed local variable / parameter callback? (Only inside function/method scopes, or if rebound in module env)
            is_local_callback = (
                root_name in env and not (is_module_scope and ((file_rel, root_name) in self.functions or (file_rel, root_name) in self.classes))
            ) or (
                not is_module_scope and root_name in local_assigned and root_name not in globals_decl
            )
            if is_local_callback:
                cb_binding = env.get(root_name)
                arg_ids = eval_all_args()
                b_id = self.dfg.add_node(
                    file=file_rel,
                    scope=scope_name,
                    scope_id=scope_id,
                    symbol=f"{root_name}()",
                    line=line,
                    kind="unknown_boundary",
                    certainty="dynamic",
                    boundary_kind="dynamic",
                    evidence=f"callback parameter/local '{root_name}()' resolved at runtime",
                )
                if cb_binding:
                    for cid in cb_binding.node_ids:
                        self.dfg.add_edge(
                            source=cid,
                            target=b_id,
                            file=file_rel,
                            line=line,
                            relation="dynamic_call",
                            certainty="dynamic",
                            evidence=f"callable value '{root_name}' invoked here",
                        )
                for aid in arg_ids:
                    self.dfg.add_edge(
                        source=aid,
                        target=b_id,
                        file=file_rel,
                        line=line,
                        relation="dynamic_call",
                        certainty="dynamic",
                        evidence=f"passed to callback {root_name}()",
                    )
                return ExprResult((b_id,), (), "dynamic")

            # Local function or local class?
            if (file_rel, root_name) in self.functions:
                return self._invoke_callable_spec(
                    self.functions[(file_rel, root_name)],
                    call=call,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    preferred_target_symbol=preferred_target_symbol,
                )
            if (file_rel, root_name) in self.classes:
                return self._invoke_class_instantiation(
                    self.classes[(file_rel, root_name)],
                    call=call,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    preferred_target_symbol=preferred_target_symbol,
                )

            # Imported function or class (including aliases & __init__.py re-exports)?
            resolved = self._resolve_binding_target(file_rel, root_name)
            if resolved and resolved[1]:
                t_file, t_sym = resolved
                if (t_file, t_sym) in self.functions:
                    return self._invoke_callable_spec(
                        self.functions[(t_file, t_sym)],
                        call=call,
                        file_rel=file_rel,
                        scope_name=scope_name,
                        scope_id=scope_id,
                        env=env,
                        local_assigned=local_assigned,
                        globals_decl=globals_decl,
                        owner_class=owner_class,
                        preferred_target_symbol=preferred_target_symbol,
                    )
                if (t_file, t_sym) in self.classes:
                    return self._invoke_class_instantiation(
                        self.classes[(t_file, t_sym)],
                        call=call,
                        file_rel=file_rel,
                        scope_name=scope_name,
                        scope_id=scope_id,
                        env=env,
                        local_assigned=local_assigned,
                        globals_decl=globals_decl,
                        owner_class=owner_class,
                        preferred_target_symbol=preferred_target_symbol,
                    )

            # Builtin transparent conversions (str, float, int, len, etc.)
            if root_name in TRANSPARENT_BUILTINS:
                arg_ids = eval_all_args()
                return ExprResult(tuple(arg_ids), (), "inferred" if arg_ids else "direct")

            # Builtin I/O / other builtins (print, open, etc.) or unresolved identifier
            is_builtin = root_name in self.builtins_set or root_name == "super"
            f_info = self.files.get(file_rel, {})
            imp_rec = f_info.get("bindings", {}).get(root_name)
            boundary_kind = "external" if (is_builtin or (imp_rec and imp_rec.get("status") == "external")) else "unresolved"
            arg_ids = eval_all_args()
            b_id = self.dfg.add_node(
                file=file_rel,
                scope=scope_name,
                scope_id=scope_id,
                symbol=f"{root_name}()",
                line=line,
                kind="unknown_boundary",
                certainty="inferred" if boundary_kind == "external" else "unknown",
                boundary_kind=boundary_kind,
                evidence=(
                    f"built-in/stdlib call {call_text}"
                    if boundary_kind == "external"
                    else f"unresolved call {call_text}"
                ),
            )
            for aid in arg_ids:
                self.dfg.add_edge(
                    source=aid,
                    target=b_id,
                    file=file_rel,
                    line=line,
                    relation="external_call" if boundary_kind == "external" else "unresolved_call",
                    certainty="inferred" if boundary_kind == "external" else "unknown",
                    evidence=f"passed to {root_name}()",
                )
            return ExprResult((b_id,), (), "inferred" if boundary_kind == "external" else "unknown")

        # 4. Attribute call: a.b(...) or a.b.c(...)
        attr_target = self._resolve_attr_target(file_rel, chain, local_assigned)
        if attr_target:
            kind, t_file, t_sym = attr_target
            if kind == "callable" and (t_file, t_sym) in self.functions:
                return self._invoke_callable_spec(
                    self.functions[(t_file, t_sym)],
                    call=call,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    preferred_target_symbol=preferred_target_symbol,
                )
            if kind == "class" and (t_file, t_sym) in self.classes:
                return self._invoke_class_instantiation(
                    self.classes[(t_file, t_sym)],
                    call=call,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    preferred_target_symbol=preferred_target_symbol,
                )

        # Check direct or nested instance method call (`self.method(...)`, `self.worker.run(...)`, `obj.worker.run(...)`)
        walked_kind, walked_cls, walked_recv_ids = self._walk_receiver_chain(file_rel, chain[:-1], env, owner_class)
        if walked_kind == "ws" and walked_cls is not None:
            mspec = self._lookup_method(walked_cls, chain[-1])
            if mspec is not None:
                return self._invoke_callable_spec(
                    mspec,
                    call=call,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                    preferred_target_symbol=preferred_target_symbol,
                    receiver_node_ids=walked_recv_ids,
                )

        if len(chain) == 2:
            recv_name, method_name = chain
            # Mutating container method like `readings.append(item)`
            if method_name in MUTATING_METHODS and recv_name in env:
                arg_ids = eval_all_args()
                prev_binding = env[recv_name]
                mut_id = self.dfg.add_node(
                    file=file_rel,
                    scope=scope_name,
                    scope_id=scope_id,
                    symbol=recv_name,
                    line=line,
                    kind="variable",
                    certainty="inferred",
                    evidence=f"{call_text}",
                )
                for pid in prev_binding.node_ids:
                    self.dfg.add_edge(
                        source=pid,
                        target=mut_id,
                        file=file_rel,
                        line=line,
                        relation="direct_assign",
                        certainty="direct",
                        evidence=f"prior value of {recv_name}",
                    )
                for aid in arg_ids:
                    self.dfg.add_edge(
                        source=aid,
                        target=mut_id,
                        file=file_rel,
                        line=line,
                        relation="mutation",
                        certainty="inferred",
                        evidence=f"{recv_name}.{method_name}() adds item",
                    )
                env[recv_name] = VarBinding((mut_id,), prev_binding.class_types)
                return ExprResult((mut_id,), (), "inferred")

            # Common non-mutating string/dict methods (e.g. `line.strip()`, `payload.get("unit", "C")`)
            if method_name in COMMON_NON_TRACKED_METHODS and (recv_name in env or recv_name in local_assigned):
                recv_ids = env[recv_name].node_ids if recv_name in env else ()
                arg_ids = eval_all_args()
                all_ids = tuple(dict.fromkeys(list(recv_ids) + arg_ids))
                return ExprResult(all_ids, (), "inferred" if all_ids else "direct")

        # External module/field call (`json.loads(...)`, `self.path.read_text()`) vs unresolved receiver call
        f_info = self.files.get(file_rel, {})
        imp_rec = f_info.get("bindings", {}).get(root_name)
        is_external = (walked_kind == "ext") or bool(imp_rec and imp_rec.get("status") == "external")
        if imp_rec and imp_rec.get("module") == "importlib" and len(chain) >= 2 and chain[1] == "import_module":
            is_external = False

        recv_ids: tuple[str, ...] = walked_recv_ids
        if not recv_ids and isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id in env:
            recv_ids = env[func.value.id].node_ids
        arg_ids = eval_all_args()
        all_inputs = list(dict.fromkeys(list(recv_ids) + arg_ids))

        boundary_kind = "external" if is_external else "unresolved"
        cert = "inferred" if is_external else "unknown"
        rel_kind = "external_call" if is_external else "unresolved_call"
        b_id = self.dfg.add_node(
            file=file_rel,
            scope=scope_name,
            scope_id=scope_id,
            symbol=f"{full_name}()",
            line=line,
            kind="unknown_boundary",
            certainty=cert,
            boundary_kind=boundary_kind,
            evidence=(
                f"stdlib/external call {call_text}"
                if is_external
                else f"unresolved call {call_text} (receiver type not established statically)"
            ),
        )
        for aid in all_inputs:
            self.dfg.add_edge(
                source=aid,
                target=b_id,
                file=file_rel,
                line=line,
                relation=rel_kind,
                certainty=cert,
                evidence=f"passed to {full_name}()",
            )
        return ExprResult((b_id,), (), cert)

    def _bind_call_arguments(
        self,
        spec: CallableSpec,
        call: ast.Call,
        call_site_id: str,
        *,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        env: dict[str, VarBinding],
        local_assigned: set[str],
        globals_decl: set[str],
        owner_class: tuple[str, str] | None,
    ) -> None:
        line = getattr(call, "lineno", 1)

        # Positional arguments
        for idx, arg in enumerate(call.args):
            if isinstance(arg, ast.Starred):
                arg_res = self._eval_expr(
                    arg.value,
                    file_rel=file_rel,
                    scope_name=scope_name,
                    scope_id=scope_id,
                    env=env,
                    local_assigned=local_assigned,
                    globals_decl=globals_decl,
                    owner_class=owner_class,
                )
                target_params = spec.params[idx:] or ([spec.vararg] if spec.vararg else [])
                for pname in target_params:
                    pnode = spec.param_nodes.get(pname)
                    if not pnode:
                        continue
                    for src_id in arg_res.node_ids:
                        self.dfg.add_edge(
                            source=src_id,
                            target=pnode,
                            file=file_rel,
                            line=line,
                            relation="arg_pass",
                            certainty="possible",
                            evidence=f"*{_unparse_short(arg.value, 30)} passed to {spec.scope_name}({pname})",
                            call_site_id=call_site_id,
                            param_name=pname,
                        )
                continue

            arg_res = self._eval_expr(
                arg,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                materialize_constants=True,
            )
            pname: str | None = None
            if idx < len(spec.params):
                pname = spec.params[idx]
            elif spec.vararg:
                pname = spec.vararg
            if pname and pname in spec.param_nodes:
                pnode = spec.param_nodes[pname]
                for src_id in arg_res.node_ids:
                    self.dfg.add_edge(
                        source=src_id,
                        target=pnode,
                        file=file_rel,
                        line=line,
                        relation="arg_pass",
                        certainty="direct",
                        evidence=f"{scope_name} passes {_unparse_short(arg, 28)} to {spec.scope_name}({pname})",
                        call_site_id=call_site_id,
                        param_name=pname,
                    )

        # Keyword arguments
        valid_kw_targets = set(spec.params) | set(spec.kwonly_params)
        for kw in call.keywords:
            arg_res = self._eval_expr(
                kw.value,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
                materialize_constants=True,
            )
            if kw.arg is None:
                # **kwargs expansion
                targets = [spec.kwarg] if spec.kwarg else list(valid_kw_targets)
                for pname in targets:
                    if not pname or pname not in spec.param_nodes:
                        continue
                    for src_id in arg_res.node_ids:
                        self.dfg.add_edge(
                            source=src_id,
                            target=spec.param_nodes[pname],
                            file=file_rel,
                            line=line,
                            relation="arg_pass",
                            certainty="possible",
                            evidence=f"**{_unparse_short(kw.value, 28)} to {spec.scope_name}({pname})",
                            call_site_id=call_site_id,
                            param_name=pname,
                        )
            else:
                pname = kw.arg if kw.arg in spec.param_nodes else spec.kwarg
                if pname and pname in spec.param_nodes:
                    for src_id in arg_res.node_ids:
                        self.dfg.add_edge(
                            source=src_id,
                            target=spec.param_nodes[pname],
                            file=file_rel,
                            line=line,
                            relation="arg_pass",
                            certainty="direct",
                            evidence=f"keyword {kw.arg}={_unparse_short(kw.value, 24)} into {spec.scope_name}({pname})",
                            call_site_id=call_site_id,
                            param_name=pname,
                        )

    def _invoke_callable_spec(
        self,
        spec: CallableSpec,
        *,
        call: ast.Call,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        env: dict[str, VarBinding],
        local_assigned: set[str],
        globals_decl: set[str],
        owner_class: tuple[str, str] | None,
        preferred_target_symbol: str = "",
        receiver_node_ids: tuple[str, ...] = (),
    ) -> ExprResult:
        line = getattr(call, "lineno", 1)
        call_site_id = self.dfg.next_call_site_id()
        if receiver_node_ids and spec.is_method and not spec.is_static and "self" in spec.param_nodes:
            for r_id in receiver_node_ids:
                self.dfg.add_edge(
                    source=r_id,
                    target=spec.param_nodes["self"],
                    file=file_rel,
                    line=line,
                    relation="arg_pass",
                    certainty="direct",
                    evidence=f"receiver passed as self to {spec.scope_name}()",
                    call_site_id=call_site_id,
                    param_name="self",
                )
        self._bind_call_arguments(
            spec,
            call,
            call_site_id,
            file_rel=file_rel,
            scope_name=scope_name,
            scope_id=scope_id,
            env=env,
            local_assigned=local_assigned,
            globals_decl=globals_decl,
            owner_class=owner_class,
        )

        res_symbol = preferred_target_symbol or f"{spec.scope_name}()"
        res_node_id = self.dfg.add_node(
            file=file_rel,
            scope=scope_name,
            scope_id=scope_id,
            symbol=res_symbol,
            line=line,
            kind="variable" if preferred_target_symbol else "call_result",
            certainty="direct",
            evidence=f"return value from {spec.scope_name}()",
            class_type=(
                f"{next(iter(spec.return_class_types))[0]}:{next(iter(spec.return_class_types))[1]}"
                if len(spec.return_class_types) == 1
                else ""
            ),
        )
        self.dfg.add_edge(
            source=spec.return_node,
            target=res_node_id,
            file=file_rel,
            line=line,
            relation="return_to",
            certainty="direct",
            evidence=f"{spec.scope_name}() returns to {scope_name}",
            call_site_id=call_site_id,
        )
        return ExprResult((res_node_id,), tuple(sorted(spec.return_class_types)), "direct")

    def _invoke_class_instantiation(
        self,
        cls_spec: ClassSpec,
        *,
        call: ast.Call,
        file_rel: str,
        scope_name: str,
        scope_id: str,
        env: dict[str, VarBinding],
        local_assigned: set[str],
        globals_decl: set[str],
        owner_class: tuple[str, str] | None,
        preferred_target_symbol: str = "",
    ) -> ExprResult:
        line = getattr(call, "lineno", 1)
        cls_key = (cls_spec.file, cls_spec.name)
        init_spec = self._lookup_method(cls_key, "__init__")
        call_site_id = self.dfg.next_call_site_id()

        if init_spec is not None:
            self._bind_call_arguments(
                init_spec,
                call,
                call_site_id,
                file_rel=file_rel,
                scope_name=scope_name,
                scope_id=scope_id,
                env=env,
                local_assigned=local_assigned,
                globals_decl=globals_decl,
                owner_class=owner_class,
            )

        inst_symbol = preferred_target_symbol or f"{cls_spec.name}()"
        inst_id = self.dfg.add_node(
            file=file_rel,
            scope=scope_name,
            scope_id=scope_id,
            symbol=inst_symbol,
            line=line,
            kind="instance",
            certainty="direct",
            evidence=f"instance of {cls_spec.name}",
            class_type=f"{cls_spec.file}:{cls_spec.name}",
        )
        if init_spec is not None:
            # Connect init parameter nodes or init return to instance so backward/forward trace crosses __init__
            for pnode in init_spec.param_nodes.values():
                self.dfg.add_edge(
                    source=pnode,
                    target=init_spec.return_node,
                    file=cls_spec.file,
                    line=init_spec.node.lineno if init_spec.node else cls_spec.node.lineno,
                    relation="return_value",
                    certainty="inferred",
                    evidence=f"{cls_spec.name}.__init__ initializes instance",
                )
            self.dfg.add_edge(
                source=init_spec.return_node,
                target=inst_id,
                file=file_rel,
                line=line,
                relation="return_to",
                certainty="direct",
                evidence=f"new {cls_spec.name} instance",
                call_site_id=call_site_id,
            )
        return ExprResult((inst_id,), (cls_key,), "direct")
