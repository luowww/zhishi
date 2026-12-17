"""Read the mounted FastAPI route table without importing the application."""
import ast
import json
import sys
from functools import lru_cache
from pathlib import Path

ROOT = Path(sys.argv[1])
METHODS = {"get", "post", "put", "patch", "delete", "head", "options", "websocket"}


def keyword(call, name, default=None):
    return next((item.value for item in call.keywords if item.arg == name), default)


def expression(node):
    return ast.unparse(node) if node is not None else ""


@lru_cache(maxsize=None)
def module(path):
    return ast.parse(path.read_text(encoding="utf-8-sig"), filename=str(path))


def module_path(parts):
    path = ROOT.joinpath(*parts)
    for candidate in (path.with_suffix(".py"), path / "__init__.py"):
        if candidate.is_file():
            return candidate
    return None


def resolve(path, target):
    name, *attributes = expression(target).split(".")
    for node in module(path).body:
        if isinstance(node, ast.ImportFrom):
            package = path.parent.relative_to(ROOT).parts
            if node.level:
                base = package[:len(package) - node.level + 1]
                if node.module:
                    base += tuple(node.module.split("."))
            else:
                base = tuple((node.module or "").split("."))
                if base[:1] != (ROOT.name,):
                    continue
                base = base[1:]
            for imported in node.names:
                if (imported.asname or imported.name) != name:
                    continue
                if attributes:
                    candidate = module_path((*base, imported.name, *attributes[:-1]))
                    if candidate:
                        return candidate, attributes[-1]
                elif candidate := module_path(base):
                    return candidate, imported.name
        elif isinstance(node, ast.Import):
            for imported in node.names:
                parts = imported.name.split(".")
                reference = [imported.asname] if imported.asname else parts
                full = [name, *attributes]
                if parts[0] == ROOT.name and full[:len(reference)] == reference and len(full) > len(reference):
                    remainder = full[len(reference):]
                    if candidate := module_path((*parts[1:], *remainder[:-1])):
                        return candidate, remainder[-1]
    if not attributes:
        return path, name
    raise ValueError(f"{path}: unresolved router {expression(target)}")


def prefix(call):
    value = ast.literal_eval(keyword(call, "prefix", ast.Constant("")))
    if not isinstance(value, str):
        raise ValueError(f"invalid router prefix: {value!r}")
    return value


def collect(path, name, parent_prefix="", ancestors=()):
    identity = (path, name)
    if identity in ancestors:
        raise ValueError(f"{path}: cyclic mount of {name}")
    tree = module(path)
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(expression(target) == name for target in node.targets):
            if not isinstance(node.value, ast.Call) or expression(node.value.func).split(".")[-1] not in {"APIRouter", "FastAPI"}:
                continue
            router_prefix = parent_prefix + prefix(node.value)
            break
    else:
        raise ValueError(f"{path}: unresolved FastAPI/APIRouter declaration {name}")

    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and expression(node.func) == f"{name}.include_router":
            target = node.args[0] if node.args else keyword(node, "router")
            child_path, child_name = resolve(path, target)
            yield from collect(child_path, child_name, router_prefix + prefix(node), (*ancestors, identity))
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for decorator in node.decorator_list:
            if not isinstance(decorator, ast.Call) or not isinstance(decorator.func, ast.Attribute):
                continue
            verb = decorator.func.attr
            if expression(decorator.func.value) != name or verb not in METHODS | {"api_route"}:
                continue
            route = ast.literal_eval(decorator.args[0] if decorator.args else keyword(decorator, "path"))
            if not isinstance(route, str) or (route and not route.startswith("/")):
                raise ValueError(f"{path}:{decorator.lineno}: invalid route {route!r}")
            verbs = ast.literal_eval(keyword(decorator, "methods", ast.Tuple(elts=[ast.Constant("GET")]))) if verb == "api_route" else ["WS" if verb == "websocket" else verb]
            for method in verbs:
                yield method.upper(), router_prefix + route


main = ROOT / "main.py"
routes = set(collect(main, "app"))
# The plugin registry inserts the host UI router's concrete routes during reload.
if any(isinstance(node, ast.Call) and expression(node.func).endswith(".mount_routes")
       and any(expression(arg) == "app" for arg in node.args) for node in ast.walk(module(main))):
    registry = ROOT / "plugins" / "registry.py"
    for node in ast.walk(module(registry)):
        if not isinstance(node, ast.For) or expression(node.iter) != "plugin_ui_router.routes":
            continue
        if any(isinstance(call, ast.Call) and expression(call.func) == "routes.insert"
               and any(expression(arg) == expression(node.target) for arg in call.args) for call in ast.walk(node)):
            # This import is local to the registry's mount function.
            host = next(statement for statement in ast.walk(module(registry)) if isinstance(statement, ast.ImportFrom)
                        and any(alias.asname == "plugin_ui_router" for alias in statement.names))
            host_path = module_path(tuple(host.module.split(".")))
            host_name = next(alias.name for alias in host.names if alias.asname == "plugin_ui_router")
            routes.update(collect(host_path, host_name))
            break
print(json.dumps(sorted(routes)))
