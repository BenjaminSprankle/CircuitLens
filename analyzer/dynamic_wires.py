"""Conservative callable-table and explicit-alternative evidence. Never executes source."""
import ast
from collections import Counter


def _names(target):
    if isinstance(target, ast.Name):
        return [target.id]
    if isinstance(target, (ast.Tuple, ast.List)):
        return [n for item in target.elts for n in _names(item)]
    return []


def _root(node):
    while isinstance(node, (ast.Attribute, ast.Subscript)):
        node = node.value
    return node.id if isinstance(node, ast.Name) else None


def _scope_nodes(body):
    stack = list(reversed(body))
    while stack:
        node = stack.pop()
        yield node
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        stack.extend(reversed(list(ast.iter_child_nodes(node))))


def collect_wires(files):
    """Return source/target function locations for statically listed alternatives."""
    modules = {}
    scopes = {}
    for rel, info in files.items():
        tree = info.get("tree")
        if not tree:
            continue
        nodes = list(_scope_nodes(tree.body))
        counts = Counter()
        for n in nodes:
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                counts[n.name] += 1
            elif isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)):
                counts[n.id] += 1
            elif isinstance(n, (ast.Import, ast.ImportFrom)):
                counts.update(a.asname or a.name.split(".")[0] for a in n.names)
        invalid = set()
        for n in nodes:
            if isinstance(n, (ast.Subscript, ast.Attribute)) and isinstance(n.ctx, (ast.Store, ast.Del)):
                invalid.add(_root(n))
            if isinstance(n, ast.Call):
                if isinstance(n.func, ast.Attribute):
                    invalid.add(_root(n.func.value))
                for a in [*n.args, *(k.value for k in n.keywords)]:
                    if isinstance(a, ast.Name):
                        invalid.add(a.id)
            if isinstance(n, (ast.Global, ast.Nonlocal)):
                invalid.update(n.names)
        # A write or escape in another function can change a module table too.
        for n in ast.walk(tree):
            if isinstance(n, (ast.Subscript, ast.Attribute)) and isinstance(n.ctx, (ast.Store, ast.Del)):
                invalid.add(_root(n))
            if isinstance(n, ast.Call):
                if isinstance(n.func, ast.Attribute):
                    invalid.add(_root(n.func.value))
                invalid.update(a.id for a in [*n.args, *(k.value for k in n.keywords)] if isinstance(a, ast.Name))
            if isinstance(n, (ast.Global, ast.Nonlocal)):
                invalid.update(n.names)
        funcs = {n.name: n.lineno for n in tree.body
                 if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and counts[n.name] == 1 and n.name not in invalid}
        tables = {}
        for n in tree.body:
            if not isinstance(n, (ast.Assign, ast.AnnAssign)):
                continue
            targets = n.targets if isinstance(n, ast.Assign) else [n.target]
            if len(targets) != 1 or not isinstance(targets[0], ast.Name):
                continue
            name = targets[0].id
            if counts[name] != 1 or name in invalid:
                continue
            v = n.value
            if isinstance(v, ast.Dict) and all(isinstance(k, ast.Constant) and isinstance(k.value, (str, int)) for k in v.keys):
                keys = [k.value for k in v.keys]
                if len(set(keys)) == len(keys):
                    tables[name] = (dict(zip(keys, v.values)), False)
            elif isinstance(v, (ast.List, ast.Tuple)):
                tables[name] = (dict(enumerate(v.elts)), True)
        modules[rel] = (funcs, tables, info.get("bindings", {}))
        scopes[rel] = tree

    # A table that escapes, including through an imported alias, may be mutated
    # outside the visible call site. Only indexed reads preserve its evidence.
    invalid_tables = set()
    for rel, tree in scopes.items():
        parents = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
        for n in ast.walk(tree):
            if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load):
                imp = modules[rel][2].get(n.id, {})
                dest, sym = (imp.get("targetFile"), imp.get("symbol")) if imp else (rel, n.id)
                if dest not in modules or sym not in modules[dest][1]:
                    continue
                parent = parents.get(n)
                if not isinstance(parent, ast.Subscript) or parent.value is not n or not isinstance(parent.ctx, ast.Load):
                    invalid_tables.add((dest, sym))
            elif isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name):
                imp = modules[rel][2].get(n.value.id, {})
                dest, sym = imp.get("targetFile"), n.attr
                if dest in modules and sym in modules[dest][1]:
                    parent = parents.get(n)
                    if not isinstance(parent, ast.Subscript) or parent.value is not n or not isinstance(parent.ctx, ast.Load):
                        invalid_tables.add((dest, sym))
    for dest, sym in invalid_tables:
        modules[dest][1].pop(sym, None)

    def ref(rel, node, shadow):
        if not isinstance(node, ast.Name) or node.id in shadow:
            return None
        funcs, _, imports = modules[rel]
        if node.id in funcs:
            return (rel, funcs[node.id])
        imp = imports.get(node.id, {})
        dest = imp.get("targetFile")
        sym = imp.get("symbol")
        if imp.get("status") == "resolved" and dest in modules and sym in modules[dest][0]:
            return (dest, modules[dest][0][sym])
        return None

    def table(rel, expr, shadow):
        if isinstance(expr, ast.Name) and expr.id not in shadow:
            if expr.id in modules[rel][1]:
                entries, sequence = modules[rel][1][expr.id]
                return rel, entries, sequence
            imp = modules[rel][2].get(expr.id, {})
            dest, sym = imp.get("targetFile"), imp.get("symbol")
        elif isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name) and expr.value.id not in shadow:
            imp = modules[rel][2].get(expr.value.id, {})
            dest, sym = imp.get("targetFile"), expr.attr
        else:
            return None
        if imp.get("status") == "resolved" and dest in modules and sym in modules[dest][1]:
            entries, sequence = modules[dest][1][sym]
            return dest, entries, sequence
        return None

    def constant(node):
        if isinstance(node, ast.Constant) and isinstance(node.value, (str, int)):
            return True, node.value
        if (isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub)
                and isinstance(node.operand, ast.Constant) and type(node.operand.value) is int):
            return True, -node.operand.value
        return False, None

    out = []
    for rel, tree in scopes.items():
        def visit_scope(body, owner_line, args=()):
            nodes = list(_scope_nodes(body))
            counts = Counter(args)
            for n in nodes:
                if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)):
                    counts[n.id] += 1
                elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    counts[n.name] += 1
                elif isinstance(n, (ast.Import, ast.ImportFrom)):
                    counts.update(a.asname or a.name.split(".")[0] for a in n.names)
            shadow = set(counts) if owner_line else set()
            aliases = {}
            # Only unconditional, single assignments preceding the call.
            for n in body:
                if isinstance(n, (ast.Assign, ast.AnnAssign)):
                    ts = n.targets if isinstance(n, ast.Assign) else [n.target]
                    if len(ts) == 1 and isinstance(ts[0], ast.Name) and counts[ts[0].id] == 1:
                        aliases[ts[0].id] = (n.lineno, n.value)
            # A local write to or escape of a module table invalidates its evidence.
            mutated = set()
            for n in nodes:
                if isinstance(n, (ast.Subscript, ast.Attribute)) and isinstance(n.ctx, (ast.Store, ast.Del)):
                    mutated.add(_root(n))
                if isinstance(n, ast.Call):
                    if isinstance(n.func, ast.Attribute):
                        mutated.add(_root(n.func.value))
                    for a in [*n.args, *(k.value for k in n.keywords)]:
                        if isinstance(a, ast.Name):
                            mutated.add(a.id)
            local_tables = {}
            if owner_line:
                parents = {child: parent for parent in nodes for child in ast.iter_child_nodes(parent)}
                for n in body:
                    if not isinstance(n, (ast.Assign, ast.AnnAssign)):
                        continue
                    ts = n.targets if isinstance(n, ast.Assign) else [n.target]
                    if len(ts) != 1 or not isinstance(ts[0], ast.Name):
                        continue
                    name, v = ts[0].id, n.value
                    if counts[name] != 1 or name in mutated:
                        continue
                    if any(isinstance(x, ast.Name) and x.id == name and isinstance(x.ctx, ast.Load)
                           and not (isinstance(parents.get(x), ast.Subscript) and parents[x].value is x
                                    and isinstance(parents[x].ctx, ast.Load)) for x in nodes):
                        continue
                    if isinstance(v, ast.Dict) and all(isinstance(k, ast.Constant) and isinstance(k.value, (str, int)) for k in v.keys):
                        keys = [k.value for k in v.keys]
                        if len(set(keys)) == len(keys):
                            local_tables[name] = (n.lineno, dict(zip(keys, v.values)), False)
                    elif isinstance(v, (ast.List, ast.Tuple)):
                        local_tables[name] = (n.lineno, dict(enumerate(v.elts)), True)
            for n in nodes:
                if not isinstance(n, ast.Call):
                    continue
                expr = n.func
                seen = set()
                while isinstance(expr, ast.Name) and expr.id in aliases and expr.id not in seen:
                    seen.add(expr.id)
                    ln, value = aliases[expr.id]
                    if ln >= n.lineno:
                        break
                    expr = value
                refs = []
                partial = False
                direct = False
                if isinstance(expr, ast.IfExp):
                    for v in (expr.body, expr.orelse):
                        r = ref(rel, v, shadow)
                        if r: refs.append(r)
                        else: partial = True
                elif isinstance(expr, ast.Subscript):
                    if _root(expr.value) in mutated:
                        continue
                    local = local_tables.get(_root(expr.value)) if isinstance(expr.value, ast.Name) else None
                    t = (rel, local[1], local[2]) if local and local[0] < n.lineno else table(rel, expr.value, shadow)
                    if not t:
                        continue
                    dest, entries, sequence = t
                    key = expr.slice
                    known, value = constant(key)
                    if isinstance(key, ast.Name) and key.id in aliases:
                        ln, rhs = aliases[key.id]
                        if ln < n.lineno:
                            known, value = constant(rhs)
                    if known:
                        # Python sequence indices may be negative.
                        if sequence and type(value) is int and value < 0:
                            value += len(entries)
                        vals = [entries[value]] if value in entries else []
                        direct = bool(vals)
                    elif not isinstance(key, ast.Name) or key.id in aliases and constant(aliases[key.id][1])[0] is False and isinstance(aliases[key.id][1], (ast.Constant, ast.List, ast.Tuple, ast.Dict, ast.Set)):
                        vals = []
                    else:
                        vals = list(entries.values())
                    for v in vals:
                        r = ref(dest, v, shadow if local else set())
                        if r: refs.append(r)
                        else: partial = True
                else:
                    continue
                for dest, line in sorted(set(refs)):
                    out.append(dict(sourceFile=rel, ownerLine=owner_line, line=n.lineno,
                                    column=n.col_offset + 1, targetFile=dest, targetLine=line,
                                    expression=ast.unparse(n.func), partial=partial, direct=direct and not partial))
            for n in nodes:
                if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    a = n.args
                    names = [x.arg for x in [*a.posonlyargs, *a.args, *a.kwonlyargs]]
                    if a.vararg: names.append(a.vararg.arg)
                    if a.kwarg: names.append(a.kwarg.arg)
                    visit_scope(n.body, n.lineno, names)
        visit_scope(tree.body, 0)
    return out
