"""外部不可信插件的**子进程运行器**（E3 v1，宿主用 ``python -I`` 启动）。

这个文件必须**自包含**：它只 import 标准库，不允许 import ``src.*`` 或任何宿主
业务模块。宿主启动它时带 ``-I``（isolated 模式），所以脚本目录、cwd、``PYTHONPATH``
都不在 ``sys.path`` 上——插件只能 import：

- Python 标准库；
- 它自己目录里的模块（运行器把插件目录加进 ``sys.path``）；
- 运行器注入的两个 shim：``plugin_sdk``（最小 SDK）与 ``src.core.errors``
  （只提供 ``AppError`` 等异常类，兼容 ``from src.core.errors import AppError`` 的
  现有示例代码）。

**安全边界（不要谎报"完全隔离"）**：子进程与宿主同一 OS 用户、同一文件系统，
插件仍能读写用户文件、读环境变量（宿主已尽量只传最小 env）、起自己的进程。
本运行器保证的是「插件代码不在宿主机进程里执行，拿不到宿主 DB/Session，
不 import 宿主业务模块」；OS 级沙箱（seccomp / AppContainer / 权限降级）是后续
工作，见 ``docs/plugins/plugin-sandbox-isolation.md``。

协议（JSON-lines，stdin/stdout 各一行一个 JSON 对象）
------------------------------------------------------

宿主 → 子进程请求::

    {"id": 1, "method": "init", "params": {"config": {...}, "permissions": [...],
                                            "trust_basis": "explicit", "plugin_id": "x"}}
    {"id": 2, "method": "ping", "params": {}}
    {"id": 3, "method": "route", "params": {"route": "/ping", "method": "GET",
                                            "query": {...}, "body": null}}
    {"id": 4, "method": "tool", "params": {"tool": "lookup_word", "args": {...}}}
    {"id": 5, "method": "hook", "params": {"handler": "hook:0", "event": "x", "payload": {...}}}
    {"id": 6, "method": "event", "params": {"handler": "event:0", "payload": {...}}}
    {"id": 7, "method": "lifecycle", "params": {"handler": "lifecycle:0",
                                                "event": "install", "context": {...}}}
    {"id": 8, "method": "shutdown", "params": {}}

子进程 → 宿主响应::

    {"id": 1, "ok": true, "result": {...}}
    {"id": 3, "ok": false, "error": {"message": "...", "status_code": 400,
                                     "code": "...", "kind": "app_error"}}

子进程 → 宿主通知（无 id，宿主 reader 线程处理，不占用请求槽）::

    {"id": null, "method": "log", "params": {"level": "info", "message": "..."}}
    {"id": null, "method": "register", "params": {"kind": "route", "item": {...}}}

子进程也会**反向请求**宿主（``api.data`` / ``api.state`` / ``api.data_dir``）::

    {"id": 100, "method": "data.get", "params": {"namespace": "x", "record_id": "y"}}

宿主 reader 线程执行后用同样的 ``{id, ok, result/error}`` 回包。
"""

from __future__ import annotations

import inspect
import json
import os
import sys
import threading
import traceback
import types

#: 子进程自己认的协议版本（宿主只做提示，不做兼容分支）。
PROTOCOL_VERSION = 1

#: 插件里 ``api.log`` 写日志不阻塞：直接推给宿主，宿主写环形缓冲。
#: 插件自己的 ``print`` 会被重定向到 stderr（宿主 reader 收进插件日志）。
_REAL_STDOUT = None
_IN_STREAM = None
_OUT_STREAM = None
_WRITE_LOCK = threading.Lock()

#: 本进程里「已注册的回调」：handler id -> callable。
_CALLBACKS: dict[str, object] = {}
#: 主机是单线程交互的：主线程直接读 stdin（可重入处理宿主请求）；
#: 插件自己起的线程调 ``api.data`` 时把请求登记到 _PENDING，由主循环回填。
_PENDING: dict[int, "list"] = {}
_PENDING_LOCK = threading.Lock()
_NEXT_ID = [0]
_ID_LOCK = threading.Lock()
_MAIN_THREAD_ID = None
#: init 是否已回包；回包之后注册是「延迟注册」，用通知推给宿主。
_REGISTERED = [False]


class HostGone(Exception):
    """宿主 stdin 关闭 / 子进程被要求退出。"""


# ---------------------------------------------------------------- 协议底层


def _send(message: dict) -> None:
    text = json.dumps(message, ensure_ascii=False, default=str)
    with _WRITE_LOCK:
        _OUT_STREAM.write(text + "\n")
        _OUT_STREAM.flush()


def _read_line() -> str:
    line = _IN_STREAM.readline()
    if not line:
        raise HostGone("宿主已关闭 stdin")
    return line


def _next_id() -> int:
    with _ID_LOCK:
        _NEXT_ID[0] += 1
        return _NEXT_ID[0]


class _AppError(Exception):
    """``src.core.errors.AppError`` 的最小替身（插件用它抛业务错误）。"""

    def __init__(self, message: str, *, status_code: int = 400, code: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code


def _install_shims() -> None:
    """注入最小 SDK / ``src.core.errors`` shim（**不暴露宿主业务模块**）。

    ``src`` 是一个 ``__path__ = []`` 的空包：``from src.core.errors import AppError``
    能成功（兼容老示例），但 ``import src.core.database`` 会直接
    ``ModuleNotFoundError``——插件拿不到 Session / DB 模型。
    """
    errors_mod = types.ModuleType("src.core.errors")
    errors_mod.AppError = _AppError  # type: ignore[attr-defined]

    class NotFoundError(_AppError):
        def __init__(self, message: str = "资源不存在") -> None:  # noqa: D107
            super().__init__(message, status_code=404)

    class ConflictError(_AppError):
        def __init__(self, message: str = "资源冲突") -> None:  # noqa: D107
            super().__init__(message, status_code=409)

    errors_mod.NotFoundError = NotFoundError  # type: ignore[attr-defined]
    errors_mod.ConflictError = ConflictError  # type: ignore[attr-defined]

    core_mod = types.ModuleType("src.core")
    core_mod.__path__ = []  # type: ignore[attr-defined] - 空包：子模块一律 import 不到
    core_mod.errors = errors_mod  # type: ignore[attr-defined]

    src_mod = types.ModuleType("src")
    src_mod.__path__ = []  # type: ignore[attr-defined]
    src_mod.core = core_mod  # type: ignore[attr-defined]

    sdk = types.ModuleType("plugin_sdk")
    sdk.AppError = _AppError  # type: ignore[attr-defined]
    sdk.NotFoundError = NotFoundError  # type: ignore[attr-defined]
    sdk.ConflictError = ConflictError  # type: ignore[attr-defined]
    sdk.__version__ = "1"  # type: ignore[attr-defined]
    sdk.protocol_version = PROTOCOL_VERSION  # type: ignore[attr-defined]

    sys.modules.update(
        {
            "src": src_mod,
            "src.core": core_mod,
            "src.core.errors": errors_mod,
            "plugin_sdk": sdk,
        }
    )


# ---------------------------------------------------------------- 类型 / schema


_SIMPLE_TYPES = {
    "str": str,
    "int": int,
    "float": float,
    "bool": bool,
    "list": list,
    "dict": dict,
    "tuple": tuple,
    "set": set,
    "bytes": bytes,
    "None": type(None),
    "NoneType": type(None),
}


def _resolve_annotation(annotation):
    """把注解归一成 Python 类型（PEP 563 字符串注解 / PEP 604 联合类型都认）。"""
    if annotation is inspect.Parameter.empty:
        return str
    if isinstance(annotation, str):
        return _SIMPLE_TYPES.get(annotation.strip(), str)
    # ``dict | None``（PEP 604）：剥掉 None 取主类型
    if isinstance(annotation, types.UnionType):
        args = [item for item in annotation.__args__ if item is not type(None)]
        if len(args) == 1:
            return _resolve_annotation(args[0])
        return str
    origin = getattr(annotation, "__origin__", None)
    if origin is types.UnionType or str(origin) == "typing.Union":
        args = [item for item in getattr(annotation, "__args__", ()) if item is not type(None)]
        if args:
            return _resolve_annotation(args[0])
    if origin in (list, tuple, set):
        return list
    if origin is dict:
        return dict
    if annotation in (dict, list):
        return annotation
    if isinstance(annotation, type):
        return annotation
    return str


def _type_hints(fn) -> dict:
    try:
        import typing

        return typing.get_type_hints(fn)
    except Exception:  # noqa: BLE001 - 注解解析失败按 sign 上的原始注解处理
        return {}


def _json_type(annotation) -> str:
    base = _resolve_annotation(annotation)
    if base is str:
        return "string"
    if base is int:
        return "integer"
    if base is float:
        return "number"
    if base is bool:
        return "boolean"
    if base is list:
        return "array"
    if base is dict:
        return "object"
    if base is type(None):
        return "null"
    return "string"


#: JSON schema type -> Python 类型（宿主侧造 proxy 签名时用同一份映射的宿主副本）。
JSON_TYPE_TO_PY = {
    "string": str,
    "integer": int,
    "number": float,
    "boolean": bool,
    "array": list,
    "object": dict,
    "null": type(None),
}


def _clean_doc(doc) -> str:
    text = str(doc or "").strip()
    if not text:
        return ""
    head = text.split("\n\nArgs:", 1)[0]
    return head.strip()


def _param_docs(doc) -> dict:
    """从 docstring 的 ``Args:`` 段抓 ``name: 描述``（轻量实现，够用即可）。"""
    out: dict[str, str] = {}
    if not doc:
        return out
    in_args = False
    for raw_line in str(doc).splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.lower().startswith(("args:", "arguments:", "参数:")):
            in_args = True
            continue
        if in_args and line.endswith(":") and not line.startswith((" ", "\t")) and " " not in line[:-1]:
            break
        if not in_args:
            continue
        if ":" in line:
            name, description = line.split(":", 1)
            name = name.split()[0].strip()
            if name:
                out[name] = description.strip()
    return out


def _tool_meta(fn) -> dict:
    """把插件函数转成宿主能重建 ``Tools`` 的元数据（name/描述/参数 JSON schema）。"""
    sig = inspect.signature(fn)
    hints = _type_hints(fn)
    props: dict = {}
    required: list[str] = []
    docs = _param_docs(getattr(fn, "__doc__", None))
    for name, param in sig.parameters.items():
        if param.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
            continue
        entry = {"type": _json_type(hints.get(name, param.annotation))}
        if docs.get(name):
            entry["description"] = docs[name]
        props[name] = entry
        if param.default is inspect.Parameter.empty:
            required.append(name)
    return {
        "name": str(getattr(fn, "__name__", "") or "tool"),
        "description": _clean_doc(getattr(fn, "__doc__", None)),
        "parameters": {"type": "object", "properties": props, "required": required},
    }


# ---------------------------------------------------------------- 调用 host（反向 RPC）


def _deliver(message: dict) -> None:
    """把宿主回包交给等待中的插件线程。"""
    with _PENDING_LOCK:
        slot = _PENDING.pop(int(message.get("id") or 0), None)
    if slot is not None:
        slot[0] = message
        slot[1].set()


def _raise_host_error(message: dict):
    error = message.get("error") or {}
    raise _AppError(
        str(error.get("message") or "宿主调用失败"),
        status_code=int(error.get("status_code") or 500),
        code=error.get("code"),
    )


def _host_error_to_dict(exc: BaseException) -> dict:
    if isinstance(exc, _AppError):
        return {
            "message": exc.message,
            "status_code": int(exc.status_code or 400),
            "code": exc.code,
            "kind": "app_error",
        }
    text = str(exc).strip() or type(exc).__name__
    return {
        "message": f"{type(exc).__name__}: {text}" if text != type(exc).__name__ else text,
        "status_code": 500,
        "code": "PLUGIN_SANDBOX_PLUGIN_ERROR",
        "kind": "exception",
    }


def _host_error_to_dict_public(exc: BaseException) -> dict:
    return _host_error_to_dict(exc)


def _read_until(request_id: int) -> dict:
    """主线程直接读：等自己的回包，顺带处理宿主反向请求 / 其它线程的回包。

    只有主线程会进这个循环（插件自己的线程走 ``_PENDING`` 等待），所以这里不会
    和主循环抢 stdin。
    """
    while True:
        line = _read_line()
        try:
            message = json.loads(line)
        except ValueError:  # pragma: no cover - 协议被插件写坏
            continue
        mid = message.get("id")
        if mid == request_id:
            return message
        if mid is not None and mid in _PENDING:
            _deliver(message)
            continue
        if message.get("method") is not None:
            # 宿主在等第一个请求时又发来请求（如 init 期间 ping）：就地处理
            _handle_and_reply(message)
            continue
        # 其它（孤儿回包）：忽略


def _call_host(method: str, params: dict | None = None) -> object:
    """子进程 → 宿主 RPC。插件 API（api.data / api.state / api.data_dir）用它。"""
    request_id = _next_id()
    _send({"id": request_id, "method": method, "params": params or {}})
    if _MAIN_THREAD_ID is not None and threading.get_ident() == _MAIN_THREAD_ID:
        message = _read_until(request_id)
        if not message.get("ok"):
            _raise_host_error(message)
        return message.get("result")

    # 插件自己起的线程：登记 pending，主循环负责把回包塞回来。
    event = threading.Event()
    slot = [None, event]
    with _PENDING_LOCK:
        _PENDING[request_id] = slot
    try:
        if not event.wait(timeout=10.0):
            raise _AppError(
                "宿主在 10s 内没有响应插件的数据调用",
                status_code=504,
                code="PLUGIN_SANDBOX_HOST_TIMEOUT",
            )
    finally:
        with _PENDING_LOCK:
            _PENDING.pop(request_id, None)
    message = slot[0] or {}
    if not message.get("ok"):
        _raise_host_error(message)
    return message.get("result")


# ---------------------------------------------------------------- 插件 API shim


class _LogHandle:
    """``api.log``：写日志走宿主环形缓冲（不直接写 stdout）。"""

    def _log(self, level: str, message: str, *args, **extra) -> None:
        try:
            text = message % args if args else str(message)
        except Exception:  # noqa: BLE001 - 格式化失败也不能炸插件
            text = f"{message} {args}"
        if extra:
            try:
                text = f"{text} {json.dumps(extra, ensure_ascii=False, default=str)}"
            except Exception:  # noqa: BLE001
                pass
        _send(
            {
                "id": None,
                "method": "log",
                "params": {"level": level, "message": str(text)[:4000]},
            }
        )

    def debug(self, message: str, *args, **extra) -> None:  # noqa: D102
        self._log("debug", message, *args, **extra)

    def info(self, message: str, *args, **extra) -> None:  # noqa: D102
        self._log("info", message, *args, **extra)

    def warning(self, message: str, *args, **extra) -> None:  # noqa: D102
        self._log("warning", message, *args, **extra)

    def error(self, message: str, *args, **extra) -> None:  # noqa: D102
        self._log("error", message, *args, **extra)

    def exception(self, message: str, *args, **extra) -> None:  # noqa: D102
        self._log("error", message, *args, **extra)


class _DataProxy:
    def __init__(self, api: "SandboxAPI") -> None:
        self._api = api

    def set(self, namespace: str, record_id: str, payload, *, schema_version=None) -> None:
        _call_host(
            "data.set",
            {
                "namespace": str(namespace),
                "record_id": str(record_id),
                "payload": payload,
                "schema_version": schema_version,
            },
        )

    def get(self, namespace: str, record_id: str):
        return _call_host(
            "data.get", {"namespace": str(namespace), "record_id": str(record_id)}
        )

    def list(self, namespace: str, *, limit: int = 100, cursor=None):
        return _call_host(
            "data.list",
            {"namespace": str(namespace), "limit": int(limit), "cursor": cursor},
        )

    def delete(self, namespace: str, record_id: str) -> bool:
        return bool(
            _call_host(
                "data.delete",
                {"namespace": str(namespace), "record_id": str(record_id)},
            )
        )


class _StateProxy:
    def __init__(self, api: "SandboxAPI") -> None:
        self._api = api

    def get(self, namespace: str):
        return _call_host("state.get", {"namespace": str(namespace)})

    def set(self, namespace: str, payload) -> None:
        _call_host("state.set", {"namespace": str(namespace), "payload": payload})

    def delete(self, namespace: str) -> None:
        _call_host("state.delete", {"namespace": str(namespace)})


class _ToolsStub:
    """``api.tools`` 的最小替身（插件一般只用 ``api.tool``）。"""

    def __init__(self) -> None:
        self._names: list[str] = []

    @property
    def tools_names(self) -> list[str]:
        return list(self._names)

    @property
    def tools(self):
        return list(self._names)

    def register_tool(self, tool=None, **_kwargs):
        if tool is not None and getattr(tool, "__name__", None):
            self._names.append(tool.__name__)
        return tool


def _register_callback(prefix: str, fn) -> str:
    handler_id = f"{prefix}:{len(_CALLBACKS)}"
    _CALLBACKS[handler_id] = fn
    return handler_id


class SandboxAPI:
    """宿主 ``PluginAPI`` 在子进程里的最小替身。

    只做两件事：**收集注册元数据**（回包给宿主，由宿主用真 ``PluginAPI`` 复核
    权限/信任门）和**运行期能力代理**（api.data / api.state / api.data_dir / api.log
    走 JSON-RPC 回宿主执行）。插件代码从这里拿不到 Session、DB、宿主模块。
    """

    def __init__(self, plugin_id: str, *, config: dict, permissions: list[str], trust_basis: str) -> None:
        self.plugin_id = plugin_id
        self._config = dict(config or {})
        self._permissions = set(permissions or [])
        self.trust_basis = trust_basis
        self.official = False
        self._data_dir_cache: str | None = None
        self._tools_stub = _ToolsStub()
        # 收集中的注册元数据
        self._routes: list[dict] = []
        self._tools: list[dict] = []
        self._pages: list[dict] = []
        self._skills: list[dict] = []
        self._prompts: list[dict] = []
        self._prompt_sections: list[str] = []
        self._extensions: list[dict] = []
        self._hooks: list[dict] = []
        self._events: list[dict] = []
        self._lifecycle: list[dict] = []
        self._material_kinds: list[dict] = []
        self._material_handlers: list[dict] = []

    # ---- 通用 ----

    @property
    def permissions(self) -> list[str]:
        return sorted(self._permissions)

    def has_permission(self, permission: str) -> bool:
        return permission in self._permissions or "*" in self._permissions

    def require(self, permission: str) -> None:
        if not self.has_permission(permission):
            raise _AppError(
                f"插件 {self.plugin_id} 未声明权限 {permission}",
                status_code=403,
                code="PLUGIN_PERMISSION_DENIED",
            )

    def require_any(self, *permissions: str) -> None:
        if not any(self.has_permission(perm) for perm in permissions):
            self.require(permissions[0])

    @property
    def config(self) -> dict:
        return dict(self._config)

    @property
    def log(self) -> _LogHandle:
        return _LogHandle()

    @property
    def data(self) -> _DataProxy:
        self.require("plugin_data")
        return _DataProxy(self)

    @property
    def state(self) -> _StateProxy:
        self.require("plugin_data")
        return _StateProxy(self)

    @property
    def data_dir(self):
        if self._data_dir_cache is None:
            value = _call_host("plugin.data_dir", {})
            self._data_dir_cache = str(value or "")
        return _PathShim(self._data_dir_cache)

    @property
    def tools(self) -> _ToolsStub:
        return self._tools_stub

    @property
    def pages(self) -> list[dict]:
        return [dict(item) for item in self._pages]

    # ---- 注册 ----

    def _notify_register(self, kind: str, item: dict) -> None:
        if _REGISTERED[0]:
            _send({"id": None, "method": "register", "params": {"kind": kind, "item": item}})

    def route(self, path: str, handler, methods=("GET",)) -> None:
        if not callable(handler):
            raise _AppError("api.route 的 handler 必须可调用", code="PLUGIN_ROUTE_INVALID")
        clean = str(path or "")
        if not clean.startswith("/"):
            clean = "/" + clean
        methods_list = [str(item).upper() for item in (methods or ("GET",))]
        item = {
            "path": clean,
            "methods": methods_list,
            "handler": _register_callback("route", handler),
        }
        item["_route_key"] = f"{clean}|{','.join(methods_list)}|{item['handler']}"
        self._routes.append(item)
        self._notify_register("route", {k: v for k, v in item.items() if k != "_route_key"})

    def tool(self, fn=None):
        def _add(func):
            meta = _tool_meta(func)
            meta["handler"] = _register_callback("tool", func)
            self._tools.append(meta)
            self._tools_stub._names.append(meta["name"])
            self._notify_register("tool", meta)
            return func

        if fn is None:
            return _add
        return _add(fn)

    def _add_hook(self, bucket: list[dict], prefix: str, event: str, fn, priority: int):
        def _add(func):
            item = {
                "event": str(event),
                "handler": _register_callback(prefix, func),
                "priority": int(priority),
            }
            bucket.append(item)
            self._notify_register(prefix, item)
            return func

        if fn is None:
            return _add
        return _add(fn)

    def on(self, event: str, fn=None, priority: int = 100):
        return self._add_hook(self._hooks, "hook", event, fn, priority)

    def on_event(self, event: str, fn=None, priority: int = 100):
        return self._add_hook(self._events, "event", event, fn, priority)

    def lifecycle(self, event: str, fn=None, priority: int = 100):
        return self._add_hook(
            self._lifecycle, "lifecycle", str(event or "").strip().lower(), fn, priority
        )

    def on_install(self, fn=None, priority: int = 100):
        return self.lifecycle("install", fn, priority)

    def on_enable(self, fn=None, priority: int = 100):
        return self.lifecycle("enable", fn, priority)

    def on_disable(self, fn=None, priority: int = 100):
        return self.lifecycle("disable", fn, priority)

    def on_uninstall(self, fn=None, priority: int = 100):
        return self.lifecycle("uninstall", fn, priority)

    def prompt_section(self, text: str) -> None:
        value = str(text or "")
        if not value.strip():
            return
        self._prompt_sections.append(value)
        self._notify_register("prompt_section", {"text": value})

    def prompt(self, target: str, slot: str, mode: str, text: str) -> None:
        item = {
            "target": str(target),
            "slot": str(slot),
            "mode": str(mode),
            "text": str(text),
        }
        self._prompts.append(item)
        self._notify_register("prompt", item)

    def skill(
        self,
        name: str,
        description: str,
        instruction: str | None = None,
        tools: list[str] | None = None,
        icon: str | None = None,
    ) -> None:
        item = {
            "name": name,
            "description": description,
            "instruction": instruction,
            "tools": list(tools or []),
            "icon": icon,
        }
        self._skills.append(item)
        self._notify_register("skill", item)

    def page(self, name: str, layout, *, title=None, icon=None) -> None:
        item = {
            "name": str(name),
            "layout": layout,
            "title": title,
            "icon": icon,
        }
        # 组件树必须能过 JSON（宿主还要再校验组件白名单）
        json.dumps(item, ensure_ascii=False)
        self._pages = [row for row in self._pages if row.get("name") != item["name"]] + [item]
        self._notify_register("page", item)

    def extensions(self, slot: str, items) -> None:
        item = {"slot": str(slot), "items": items}
        json.dumps(item, ensure_ascii=False)
        self._extensions = [row for row in self._extensions if row.get("slot") != item["slot"]] + [item]
        self._notify_register("extensions", item)

    def material_kind(self, kind_id, title, description, *, examples=None, priority: int = 100) -> None:
        item = {
            "kind_id": kind_id,
            "title": title,
            "description": description,
            "examples": list(examples or []),
            "priority": int(priority),
        }
        self._material_kinds.append(item)
        self._notify_register("material_kind", item)

    def material_handler(self, kind_id, fn=None):
        def _add(func):
            item = {"kind_id": kind_id, "handler": _register_callback("material", func)}
            self._material_handlers.append(item)
            self._notify_register("material_handler", item)
            return func

        if fn is None:
            return _add
        return _add(fn)

    def close(self) -> None:  # 兼容 api.close() 调用
        pass

    # ---- 元数据快照 ----

    def snapshot(self) -> dict:
        return {
            "protocol": PROTOCOL_VERSION,
            "pid": os.getpid(),
            "python": sys.version.split()[0],
            "routes": [{k: v for k, v in item.items() if not k.startswith("_")} for item in self._routes],
            "tools": list(self._tools),
            "pages": list(self._pages),
            "skills": list(self._skills),
            "prompts": list(self._prompts),
            "prompt_sections": list(self._prompt_sections),
            "extensions": list(self._extensions),
            "hooks": list(self._hooks),
            "events": list(self._events),
            "lifecycle": list(self._lifecycle),
            "material_kinds": list(self._material_kinds),
            "material_handlers": list(self._material_handlers),
        }


class _PathShim:
    """``api.data_dir`` 的返回值：只暴露插件目录的 Path 能力（就是 pathlib.Path）。"""

    def __init__(self, raw: str) -> None:
        self._raw = raw

    def __getattr__(self, name):
        from pathlib import Path

        return getattr(Path(self._raw), name)

    def __str__(self) -> str:  # noqa: D105
        return self._raw

    def __repr__(self) -> str:  # noqa: D105
        return f"Path({self._raw!r})"

    def __fspath__(self) -> str:  # noqa: D105
        return self._raw

    def __truediv__(self, other):
        from pathlib import Path

        return Path(self._raw) / other

    def __eq__(self, other) -> bool:  # noqa: D105
        return str(self._raw) == str(other)


# ---------------------------------------------------------------- 调用插件 handler


def _run_awaitable(awaitable):
    """同步上下文里跑 ``async def`` handler（插件线程没有事件循环）。"""
    import asyncio

    return asyncio.run(_await_result(awaitable))


async def _await_result(awaitable):
    return await awaitable


def _invoke(fn, *args, **kwargs):
    result = fn(*args, **kwargs)
    if inspect.isawaitable(result):
        return _run_awaitable(result)
    return result


def _is_body_type(base) -> bool:
    if base in (dict, list):
        return True
    if isinstance(base, type) and base not in (str, int, float, bool, bytes):
        # Pydantic model / 自定义类：按 body 处理（FastAPI 同语义）
        return True
    return False


def _coerce(value, base):
    if value is None:
        return None
    try:
        if base is int and isinstance(value, str):
            return int(value)
        if base is float and isinstance(value, str):
            return float(value)
        if base is bool and isinstance(value, str):
            return value.strip().lower() in {"1", "true", "yes", "on"}
    except (TypeError, ValueError):
        pass
    return value


class _BadRequest(Exception):
    def __init__(self, message: str, status_code: int = 422) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def _call_route(fn, params: dict):
    sig = inspect.signature(fn)
    hints = _type_hints(fn)
    query = params.get("query") or {}
    body = params.get("body")
    kwargs: dict = {}
    for name, param in sig.parameters.items():
        if param.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
            continue
        base = _resolve_annotation(hints.get(name, param.annotation))
        if _is_body_type(base):
            if body is not None:
                value = body
            elif param.default is not inspect.Parameter.empty:
                value = param.default
            else:
                raise _BadRequest(f"缺少请求体参数 {name}")
        else:
            if name in query:
                value = _coerce(query[name], base)
            elif isinstance(body, dict) and name in body:
                value = _coerce(body[name], base)
            elif param.default is not inspect.Parameter.empty:
                value = param.default
            else:
                raise _BadRequest(f"缺少参数 {name}")
        kwargs[name] = value
    return _invoke(fn, **kwargs)


def _call_tool(fn, args: dict):
    sig = inspect.signature(fn)
    accepts_kwargs = any(
        item.kind is inspect.Parameter.VAR_KEYWORD for item in sig.parameters.values()
    )
    if accepts_kwargs:
        return _invoke(fn, **dict(args or {}))
    accepted = {name for name in sig.parameters}
    filtered = {key: value for key, value in dict(args or {}).items() if key in accepted}
    return _invoke(fn, **filtered)


# ---------------------------------------------------------------- 主循环


def _handle(method: str, params: dict, state: dict):
    if method == "ping":
        return {"pong": True, "pid": os.getpid()}
    if method == "shutdown":
        raise HostGone("shutdown")
    if method == "init":
        return _init_plugin(params, state)
    api = state.get("api")
    if api is None:
        raise _AppError("插件尚未初始化", status_code=503, code="PLUGIN_SANDBOX_NOT_READY")
    if method == "route":
        route = str(params.get("route") or "")
        route_method = str(params.get("method") or "GET").upper()
        for item in api._routes:  # noqa: SLF001 - 同进程内部
            if item["path"] == route and route_method in item["methods"]:
                return _call_route(_CALLBACKS[item["handler"]], params)
        raise _BadRequest(f"插件未注册接口 {route_method} {route}", status_code=404)
    if method == "tool":
        name = str(params.get("tool") or "")
        for item in api._tools:  # noqa: SLF001
            if item["name"] == name:
                return _call_tool(_CALLBACKS[item["handler"]], params.get("args") or {})
        raise _AppError("工具不存在", status_code=404, code="PLUGIN_TOOL_NOT_FOUND")
    if method in ("hook", "event", "lifecycle"):
        handler_id = str(params.get("handler") or "")
        fn = _CALLBACKS.get(handler_id)
        if fn is None:
            raise _AppError("回调不存在（插件可能已被重新加载）", status_code=404)
        if method == "lifecycle":
            return _invoke(fn, dict(params.get("context") or {}))
        if method == "hook":
            return _invoke(fn, params.get("payload"))
        return _invoke(fn, params.get("payload"))
    raise _AppError(f"未知的沙箱方法：{method}", status_code=400, code="PLUGIN_SANDBOX_BAD_METHOD")


def _init_plugin(params: dict, state: dict) -> dict:
    plugin_dir = state["plugin_dir"]
    entry = state["entry"]
    plugin_id = state["plugin_id"]
    config = params.get("config") or {}
    permissions = params.get("permissions") or []
    trust_basis = str(params.get("trust_basis") or "")

    api = SandboxAPI(
        plugin_id, config=config, permissions=list(permissions), trust_basis=trust_basis
    )
    module = _load_plugin_module(plugin_id, plugin_dir, entry)
    meta = getattr(module, "PLUGIN", None)
    register = getattr(module, "register", None)
    if not isinstance(meta, dict):
        raise _AppError("入口模块缺少 PLUGIN 元信息字典", code="PLUGIN_SANDBOX_BAD_ENTRY")
    if not callable(register):
        raise _AppError("入口模块缺少 register(api) 函数", code="PLUGIN_SANDBOX_BAD_ENTRY")
    module_id = str(meta.get("id") or plugin_id)
    if module_id != plugin_id:
        raise _AppError(
            f"入口模块的 PLUGIN['id']={module_id} 与 plugin.json 的 id={plugin_id} 不一致",
            code="PLUGIN_SANDBOX_BAD_ENTRY",
        )
    register(api)
    state["api"] = api
    _REGISTERED[0] = True
    snapshot = api.snapshot()
    snapshot["plugin"] = {
        "id": module_id,
        "name": str(meta.get("name") or plugin_id),
        "description": str(meta.get("description") or ""),
        "version": str(meta.get("version") or ""),
    }
    return snapshot


def _load_plugin_module(plugin_id: str, plugin_dir: str, entry: str):
    """从插件目录加载入口模块（等价宿主 ``external.load_module`` 的沙箱版）。"""
    import importlib.util
    from pathlib import Path

    base_dir = Path(plugin_dir).resolve()
    rel = Path(str(entry or "").replace("\\", "/"))
    if rel.is_absolute() or ".." in rel.parts:
        raise _AppError(f"entry 必须是插件目录内的相对路径：{entry}", code="PLUGIN_SANDBOX_BAD_ENTRY")
    if rel.suffix != ".py":
        rel = rel.with_suffix(".py")
    entry_path = (base_dir / rel).resolve()
    try:
        entry_path.relative_to(base_dir)
    except ValueError:
        raise _AppError(f"entry 越出了插件目录：{rel}", code="PLUGIN_SANDBOX_BAD_ENTRY") from None
    if not entry_path.is_file():
        raise _AppError(f"入口文件不存在：{rel}", code="PLUGIN_SANDBOX_BAD_ENTRY")

    # 插件目录加入 sys.path：允许插件绝对 import 自己的辅助模块（宿主加载不支持，
    # 但作为兼容超集没有额外风险——插件目录本来就是不可信代码的根）。
    if plugin_dir not in sys.path:
        sys.path.insert(0, plugin_dir)

    module_base = "zhishi_plugin_" + "".join(
        char if (char.isalnum() or char == "_") else "_" for char in plugin_id
    )
    parts = rel.parent.parts
    if parts:
        package = module_base
        module = types.ModuleType(package)
        module.__path__ = [str(base_dir)]
        module.__package__ = package
        sys.modules[package] = module
        current = base_dir
        for part in parts:
            current = current / part
            package = f"{package}.{part}"
            stub = types.ModuleType(package)
            stub.__path__ = [str(current)]
            stub.__package__ = package
            sys.modules[package] = stub
        name = f"{package}.{rel.stem}"
        spec = importlib.util.spec_from_file_location(name, entry_path)
    else:
        name = module_base
        spec = importlib.util.spec_from_file_location(
            name, entry_path, submodule_search_locations=[str(entry_path.parent)]
        )
    if spec is None or spec.loader is None:
        raise _AppError("无法为入口文件建立加载器", code="PLUGIN_SANDBOX_BAD_ENTRY")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    return module


def _handle_and_reply(message: dict) -> None:
    """处理宿主请求并回包（主循环 / 主线程 _read_until 共用）。"""
    request_id = message.get("id")
    method = str(message.get("method") or "")
    if method == "shutdown":
        # 先回包再退出：宿主 stop() 等的是这个回包，不是 EOF
        _send({"id": request_id, "ok": True, "result": None})
        raise HostGone("shutdown")
    state = _STATE
    try:
        result = _handle(method, message.get("params") or {}, state)
    except HostGone:
        raise
    except BaseException as exc:  # noqa: BLE001 - 插件代码什么都可能抛
        _send({"id": request_id, "ok": False, "error": _host_error_to_dict_public(exc)})
        return
    _send({"id": request_id, "ok": True, "result": result})


_STATE: dict = {}


def _parse_args(argv: list[str]) -> dict:
    out: dict[str, str] = {}
    index = 0
    while index < len(argv):
        token = argv[index]
        if token.startswith("--"):
            key = token[2:]
            if index + 1 < len(argv):
                out[key] = argv[index + 1]
                index += 2
                continue
        index += 1
    return out


def main() -> int:
    global _REAL_STDOUT, _IN_STREAM, _OUT_STREAM, _MAIN_THREAD_ID
    _MAIN_THREAD_ID = threading.get_ident()
    args = _parse_args(sys.argv[1:])
    plugin_dir = args.get("plugin-dir") or ""
    entry = args.get("entry") or ""
    plugin_id = args.get("plugin-id") or ""
    if not plugin_dir or not plugin_id:
        sys.stderr.write("sandbox runner: 缺少 --plugin-dir / --plugin-id\n")
        return 2

    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001 - 某些流不支持 reconfigure
            pass
    _IN_STREAM = sys.stdin
    _OUT_STREAM = sys.stdout
    _REAL_STDOUT = sys.stdout

    # 协议用真 stdout；插件里的 print 一律进 stderr（宿主 reader 收进插件日志），
    # 防止插件随手 print 把 JSON 协议写坏。
    sys.stdout = sys.stderr
    sys.__stdout__ = sys.stderr

    _install_shims()
    _STATE.update({"plugin_dir": plugin_dir, "entry": entry, "plugin_id": plugin_id, "api": None})
    while True:
        try:
            line = _read_line()
        except HostGone:
            break
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if not isinstance(message, dict):
            continue
        if message.get("id") is None:
            continue
        try:
            _handle_and_reply(message)
        except HostGone:
            break
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:  # pragma: no cover - 宿主强制结束
        raise SystemExit(130) from None
