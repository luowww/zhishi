"""插件注册接口：插件在 ``register(api)`` 里拿到的句柄。

一个领域插件（比如「英语」）往往要同时做几件事，所以 API 覆盖这些面：

- ``api.route(path, handler)``   → 挂到 ``/api/v1/plugins/<plugin_id>/<path>``
- ``api.tool(fn)``               → 给 Tina 的工具（工具名 ``<plugin_id>_<fn_name>``）
- ``api.on(event, fn)``          → 钩子（见 ``plugins/hooks.py``）
- ``api.prompt_section(text)``   → 往系统提示词末尾追加领域说明
- ``api.page(name, layout)``     → 声明式页面（C2，见 ``plugins/pages.py``）
- ``api.extensions(slot, items)``→ 往宿主既有界面的扩展槽塞数据（见 ``plugins/extensions.py``）

另外提供 ``api.data_dir``：插件自己的数据目录（``storage/plugins/<id>/data``），
安装/升级/卸载都不会动它。内置插件和外部插件拿到的是同一个路径。

插件**不碰前端代码**：要出界面就用声明式页面/扩展槽，
前端用内置的通用渲染器和槽位组件画。插件自带任意 JS/HTML 是 C6（沙箱 iframe），
本轮没做，见 ``docs/plugin-extension-design.md`` C6。
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Callable, Optional

from tina.agent.core.tools import Tools

from . import hooks

logger = logging.getLogger(__name__)

# C2 页面 / 宿主扩展槽 / 宿主组件的权限常量（P3）。插件在 manifest.permissions 里声明；
# 内置插件由 registry 注入 ALL_PERMISSIONS，自动拥有。
UI_PAGE_PERMISSION = "ui_page"
UI_SLOT_PERMISSION = "ui_slot"
HOST_UI_PERMISSION = "host_ui"

# 权限枚举：内置插件默认拥有全部；外部插件只能拿到 manifest 里声明的
ALL_PERMISSIONS: frozenset[str] = frozenset(
    {
        "plugin_data",      # api.data / api.state
        "storage:write",    # api.data_dir
        "kb:read",          # 读资料/分段
        "kb:write",         # api.kb.import（官方）
        "network",          # ctx.http / 外部登录
        "parser",           # 接管解析（官方）
        "upload_source",    # 注册上传入口（官方）
        "ui_bundle",        # C6 前端包（本轮未实现，先留枚举）
        "microphone",       # api.media.record
        UI_PAGE_PERMISSION,  # api.page：C2 声明式页面
        UI_SLOT_PERMISSION,  # api.extensions：宿主扩展槽数据
        HOST_UI_PERMISSION,  # C2 host 组件（Tina 对话）；还要求内置/verified 信任
    }
)

#: ``api.state`` 的进程内锁：set 是「读文件 → 改一个键 → 原子替换」，
#: 同进程两个线程同时写会丢更新（各自读到旧快照），这里串行化整段操作。
_STATE_LOCK = threading.Lock()


class PluginAPI:
    """单个插件的注册句柄。"""

    def __init__(
        self,
        plugin_id: str,
        *,
        permissions: Optional[list[str]] = None,
        official: bool = False,
        host_trusted: bool = False,
    ) -> None:
        self.plugin_id = plugin_id
        self.routes: list[tuple[str, Callable, tuple[str, ...]]] = []
        self.tools = Tools(name=plugin_id)
        self.prompt_parts: list[str] = []
        self._tool_count = 0
        # C2 声明式页面（已校验、可直接序列化）与宿主扩展槽数据
        self.pages: list[dict] = []
        self.extension_slots: dict[str, list[dict]] = {}
        # 宿主组件（host）的信任级别：True = 内置 or 外部 verified/official。
        # 由 registry 构造时注入；默认 False（安全默认值），不可由插件自己声明。
        self.host_trusted = host_trusted
        # 注册阶段被安全策略丢弃的页面原因（registry 收集进全局错误列表）
        self.host_ui_warnings: list[str] = []
        # 用户在设置页填的配置（manifest 的 settings 声明 + storage/plugins/<id>/config.json）
        self._config: dict = {}
        # 权限：内置插件由 registry 注入 ALL_PERMISSIONS；外部插件只拿到自己声明的
        self._permissions: set[str] = set(permissions or [])
        self.official = official
        # 加载失败/超时后关闭：插件线程可能还在跑，之后注册的东西必须丢弃
        self._closed = False

    def close(self) -> None:
        """关闭句柄：之后的 route/tool/on/prompt_section 全部 no-op。

        加载超时后 registry 会调用它——Python 线程杀不掉，只能让残留的注册失效。
        """
        self._closed = True

    @property
    def closed(self) -> bool:
        return self._closed

    # ---- 权限 ----

    @property
    def permissions(self) -> list[str]:
        return sorted(self._permissions)

    def has_permission(self, permission: str) -> bool:
        """是否声明了某个权限（内置插件恒为真）。"""
        return permission in self._permissions or "*" in self._permissions

    def require(self, permission: str) -> None:
        """未声明权限时抛 403；插件作者也可主动调用做前置校验。"""
        if self.has_permission(permission):
            return
        from ..core.errors import AppError

        raise AppError(
            f"插件 {self.plugin_id} 未声明权限 {permission}",
            status_code=403,
            code="PLUGIN_PERMISSION_DENIED",
        )

    def require_any(self, *permissions: str) -> None:
        """满足其中任意一个权限即可（兼容旧插件：plugin_data 也曾覆盖 data_dir）。"""
        if any(self.has_permission(perm) for perm in permissions):
            return
        self.require(permissions[0])

    # ---- 配置 ----

    def set_config(self, values: dict | None) -> None:
        """由 registry 在加载时注入；插件作者不用调。"""
        self._config = dict(values or {})

    @property
    def config(self) -> dict:
        """用户在设置页填的配置（只读）。

        键和默认值来自 ``plugin.json`` 的 ``settings``；用户没填过的键返回默认值。
        插件作者在 ``register()`` 里直接读 ``api.config["max_words"]`` 即可。

        改配置不需要重启：设置页保存后会 ``reload()``，插件重新加载时拿到新值。
        """
        return dict(self._config)

    @property
    def log(self):
        """插件日志句柄（写入环形缓冲，前端插件页可查）。"""
        from .log_buffer import plugin_logger

        return plugin_logger(self.plugin_id)

    # ---- 数据目录 ----

    @property
    def data_dir(self) -> Path:
        """插件自己的数据目录（用户级；未登录时回落到设备级，自动创建）。

        已登录：``<user_storage>/plugins/<plugin_id>/data``
        未登录/预加载：``<device_storage>/plugins/<plugin_id>/data``
        （预加载阶段插件在 ``register()`` 里可能就要建目录，不能因为没登录而失败。）

        需要 ``storage:write`` 或 ``plugin_data`` 权限（内置插件自动拥有）。
        """
        self.require_any("storage:write", "plugin_data")
        from ..core.config import config
        from ..core.database import current_user_key

        key = current_user_key()
        root = config.user_storage_dir(key) if key else Path(config.device_storage_dir)
        d = root / "plugins" / self.plugin_id / "data"
        d.mkdir(parents=True, exist_ok=True)
        if key:
            # 设备级 → 用户级的历史数据搬家（幂等；未登录时不迁移）
            from . import data_store

            data_store.migrate_device_plugin_data_dirs(self.plugin_id)
        return d

    # ---- 数据（A1）----

    def _require_login(self) -> str:
        from ..core.database import current_user_key
        from ..core.errors import AppError

        key = current_user_key()
        if not key:
            raise AppError(
                "插件数据需要先登录",
                status_code=401,
                code="PLUGIN_DATA_NOT_LOGGED_IN",
            )
        return key

    @property
    def data(self) -> "_PluginDataAPI":
        """``api.data.set/get/list/delete``：用户级、跨端同步的插件业务数据。"""
        self.require("plugin_data")
        return _PluginDataAPI(self)

    @property
    def state(self) -> "_PluginStateAPI":
        """``api.state.set/get/delete``：设备级、不上云的凭据/状态。"""
        self.require("plugin_data")
        return _PluginStateAPI(self)

    # ---- API 路由 ----

    def route(self, path: str, handler: Callable, methods: tuple[str, ...] = ("GET",)) -> None:
        """注册一个接口，最终路径是 ``/api/v1/plugins/<plugin_id><path>``。"""
        if self._closed:
            return
        if not path.startswith("/"):
            path = "/" + path
        self.routes.append((path, handler, tuple(methods)))

    # ---- Agent 工具 ----

    def tool(self, fn: Optional[Callable] = None):
        """注册工具。可以当装饰器用：``@api.tool``。"""

        def _add(func: Callable):
            if self._closed:
                return func
            self.tools.register_tool(tool=func)
            self._tool_count += 1
            return func

        if fn is None:
            return _add
        return _add(fn)

    # ---- 钩子 ----

    def on(self, event: str, fn: Optional[Callable] = None, priority: int = 100):
        """注册钩子。可以当装饰器用：``@api.on("question.presented")``。"""

        def _add(func: Callable):
            if self._closed:
                return func
            hooks.register(event, self.plugin_id, func, priority=priority)
            return func

        if fn is None:
            return _add
        return _add(fn)

    # ---- 提示词 ----

    def prompt_section(self, text: str) -> None:
        """往系统提示词末尾追加一段领域说明。"""
        if self._closed:
            return
        text = (text or "").strip()
        if text:
            self.prompt_parts.append(text)

    # ---- C2 声明式页面 ----

    def page(
        self,
        name: str,
        layout,
        *,
        title: Optional[str] = None,
        icon: Optional[str] = None,
    ) -> None:
        """声明一个页面，前端路由 ``/plugins/<plugin_id>/page/<name>`` 渲染。

        ``layout`` 是组件树：``{"type": "heading", "text": "..."}``，或组件数组。
        组件白名单：heading / text / card / list / button / link / grid / divider。
        按钮动作只允许调本插件已注册的接口::

            api.page("wordbook", {
                "type": "card",
                "title": "单词本",
                "children": [
                    {"type": "text", "text": "共 12 个词"},
                    {"type": "button", "label": "刷新",
                     "action": {"type": "route", "path": "/api/v1/plugins/my-id/stats"}},
                ],
            })

        需要 ``ui_page`` 权限；页面里用了宿主组件（``host`` / host 动作）时还需要
        ``host_ui`` 权限。校验不过抛 ``AppError``（插件会加载失败，错误进日志）。
        同名页面再次声明是覆盖（reload 幂等），不是追加。
        """
        if self._closed:
            return
        self.require(UI_PAGE_PERMISSION)
        from . import pages as pages_module

        page = pages_module.build_page(self.plugin_id, name, layout, title=title, icon=icon)
        if pages_module.layout_uses_host(page["layout"]):
            # 第一道门：权限（manifest 漏声明 host_ui → 403，插件加载失败，文档已显著说明）
            self.require(HOST_UI_PERMISSION)
            # 第二道门：信任级别（内置 / verified / official）。不满足时**丢弃该页面**，
            # 不拖垮整个插件；这里在注册阶段判定，register() 返回后再延迟注册同样会被拦下。
            if not self.host_trusted:
                warning = (
                    f"页面 {name} 使用宿主组件，但插件信任级别不足"
                    "（需要内置或 verified/official 外部插件），已忽略该页面"
                )
                self.host_ui_warnings.append(warning)
                logger.warning("插件 %s %s", self.plugin_id, warning)
                return
        if not any(item["name"] == name for item in self.pages):
            if len(self.pages) >= pages_module.MAX_PAGES_PER_PLUGIN:
                from ..core.errors import AppError

                raise AppError(
                    f"插件 {self.plugin_id} 最多声明 {pages_module.MAX_PAGES_PER_PLUGIN} 个页面",
                    code="PLUGIN_PAGE_INVALID",
                )
        self.pages = [item for item in self.pages if item["name"] != name] + [page]

    # ---- 宿主扩展槽 ----

    def extensions(self, slot: str, items) -> None:
        """往宿主既有界面的槽位注册一组数据，例如题目详情页底部::

            api.extensions("quiz.question.detail", [
                {"title": "生词", "text": "abandon：放弃", "links": [
                    {"label": "打开单词本", "href": "/plugins/my-id/page/wordbook"},
                ]},
            ])

        需要 ``ui_slot`` 权限；槽位白名单见 ``plugins/extensions.py`` 的
        ``HOST_SLOTS``。同一插件多次调用是**覆盖**该槽位（reload 幂等）。
        数据只在内存里，停用/卸载插件后槽位自动消失。
        """
        if self._closed:
            return
        self.require(UI_SLOT_PERMISSION)
        from . import extensions as extensions_module

        cleaned = extensions_module.build_slot(self.plugin_id, slot, items)
        self.extension_slots[slot] = cleaned

    # ---- 汇总 ----

    def prompt_block(self) -> str:
        if not self.prompt_parts:
            return ""
        body = "\n".join(self.prompt_parts)
        return f"## 插件能力（{self.plugin_id}）\n{body}\n"

    def summary(self) -> dict:
        return {
            "plugin_id": self.plugin_id,
            "routes": [path for path, _h, _m in self.routes],
            "tools": self.tools.tools_names,
            "hooks": hooks.describe(),
            "prompt": bool(self.prompt_parts),
            "pages": [item["name"] for item in self.pages],
            "extensions": sorted(self.extension_slots),
        }

class _PluginDataAPI:
    """``api.data``：每次调用开一个 Session，插件作者不用管数据库。"""

    __slots__ = ("_api",)

    def __init__(self, api: "PluginAPI") -> None:
        self._api = api

    def _session(self):
        from ..core.database import SessionLocal

        return SessionLocal()

    def set(self, namespace: str, record_id: str, payload, *, schema_version: str | None = None) -> None:
        from . import data_store

        self._api._require_login()
        db = self._session()
        try:
            data_store.set_record(
                db,
                self._api.plugin_id,
                namespace,
                record_id,
                payload,
                schema_version=schema_version,
            )
        finally:
            db.close()

    def get(self, namespace: str, record_id: str):
        from . import data_store

        self._api._require_login()
        db = self._session()
        try:
            row = data_store.get_record(db, self._api.plugin_id, namespace, record_id)
            return row["payload"] if row else None
        finally:
            db.close()

    def list(self, namespace: str, *, limit: int = 100, cursor: str | None = None) -> list[dict]:
        from . import data_store

        self._api._require_login()
        db = self._session()
        try:
            return data_store.list_records(
                db, self._api.plugin_id, namespace, limit=limit, cursor=cursor
            )
        finally:
            db.close()

    def delete(self, namespace: str, record_id: str) -> bool:
        from . import data_store

        self._api._require_login()
        db = self._session()
        try:
            return data_store.delete_record(db, self._api.plugin_id, namespace, record_id)
        finally:
            db.close()


class _PluginStateAPI:
    """``api.state``：设备级文件，不参与同步；原子写。"""

    __slots__ = ("_api",)

    MAX_BYTES = 256 * 1024

    def __init__(self, api: "PluginAPI") -> None:
        self._api = api

    def _path(self):
        import os

        from ..core.config import config

        key = self._api._require_login()
        root = config.user_storage_dir(key) / "plugins" / self._api.plugin_id
        root.mkdir(parents=True, exist_ok=True)
        return root / "state.json"

    def _read(self) -> dict:
        import json

        path = self._path()
        if not path.is_file():
            return {}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def get(self, namespace: str):
        # 读也加锁：写操作是「读-改-原子替换」，读不能看到替换中间态
        with _STATE_LOCK:
            return self._read().get(str(namespace))

    def set(self, namespace: str, payload) -> None:
        import json
        import os
        import tempfile

        from ..core.errors import AppError

        text = None
        with _STATE_LOCK:
            data = self._read()
            data[str(namespace)] = payload
            text = json.dumps(data, ensure_ascii=False)
            if len(text.encode("utf-8")) > self.MAX_BYTES:
                raise AppError("插件状态文件超过 256KB", code="PLUGIN_DATA_TOO_LARGE")
            path = self._path()
            fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(text)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp, path)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise

    def delete(self, namespace: str) -> None:
        import json
        import os
        import tempfile

        with _STATE_LOCK:
            data = self._read()
            if str(namespace) not in data:
                return
            data.pop(str(namespace), None)
            path = self._path()
            fd, tmp = tempfile.mkstemp(dir=str(path.parent), suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps(data, ensure_ascii=False))
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp, path)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise

