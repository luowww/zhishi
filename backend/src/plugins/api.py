"""插件注册接口：插件在 ``register(api)`` 里拿到的句柄。

一个领域插件（比如「英语」）往往要同时做几件事，所以 API 覆盖四个面：

- ``api.route(path, handler)``   → 挂到 ``/api/v1/plugins/<plugin_id>/<path>``
- ``api.tool(fn)``               → 给 Tina 的工具（工具名 ``<plugin_id>_<fn_name>``）
- ``api.on(event, fn)``          → 钩子（见 ``plugins/hooks.py``）
- ``api.prompt_section(text)``   → 往系统提示词末尾追加领域说明

另外提供 ``api.data_dir``：插件自己的数据目录（``storage/plugins/<id>/data``），
安装/升级/卸载都不会动它。内置插件和外部插件拿到的是同一个路径。

插件**不碰前端代码**：要出界面就往实体的 ``extensions`` 槽里塞数据，
前端用内置的通用渲染器画（audio / words / dict / iframe …）。
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Callable, Optional

from tina.agent.core.tools import Tools

from . import hooks

logger = logging.getLogger(__name__)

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
        "ui_bundle",        # C6 前端包
        "microphone",       # api.media.record
    }
)


class PluginAPI:
    """单个插件的注册句柄。"""

    def __init__(
        self,
        plugin_id: str,
        *,
        permissions: Optional[list[str]] = None,
        official: bool = False,
    ) -> None:
        self.plugin_id = plugin_id
        self.routes: list[tuple[str, Callable, tuple[str, ...]]] = []
        self.tools = Tools(name=plugin_id)
        self.prompt_parts: list[str] = []
        self._tool_count = 0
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
        """插件自己的数据目录 ``<device_storage_dir>/plugins/<plugin_id>/data``（自动创建）。

        约定：插件的数据只写这里，安装/升级/卸载都不动它；别往主库加表。
        设备级（不随 zhixu 账号切换）：插件装在哪台机器上，数据就跟着那台机器。
        需要 ``storage:write`` 权限（内置插件自动拥有）。
        """
        # 兼容旧插件：声明 plugin_data 的插件历史上也能用 data_dir
        self.require_any("storage:write", "plugin_data")
        from ..core.config import config

        d = Path(config.device_storage_dir) / "plugins" / self.plugin_id / "data"
        d.mkdir(parents=True, exist_ok=True)
        return d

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
        }
