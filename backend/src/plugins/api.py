"""插件注册接口：插件在 ``register(api)`` 里拿到的句柄。

一个领域插件（比如「英语」）往往要同时做几件事，所以 API 覆盖这些面：

- ``api.route(path, handler)``   → 挂到 ``/api/v1/plugins/<plugin_id>/<path>``
- ``api.tool(fn)``               → 给 Tina 的工具（工具名 ``<plugin_id>_<fn_name>``）
- ``api.on(event, fn)``          → 钩子（见 ``plugins/hooks.py``）
- ``api.on_event(event, fn)``    → 业务事件订阅（F10；见 ``plugins/events.py``）
- ``api.on_install / on_enable / on_disable / on_uninstall(fn)`` → 生命周期钩子（F10）
- ``api.prompt_section(text)``   → 往系统提示词末尾追加领域说明
- ``api.prompt(target, slot, mode, text)`` → 提示词槽位（F9，见 ``plugins/prompt_fragments.py``）
- ``api.skill(name, description, ...)``    → 可被用户选择的技能（F11，见 ``plugins/plugin_skills.py``）
- ``api.material_kind(kind_id, title, description, ...)`` → 声明资料类型（领域表，见 ``plugins/material_kinds.py``）
- ``api.material_handler(kind_id, fn)``     → 该类型的处理钩子（``fn(ctx)`` 同步/异步均可）
- ``api.page(name, layout)``     → 声明式页面（C2，见 ``plugins/pages.py``）
- ``api.extensions(slot, items)``→ 往宿主既有界面的扩展槽塞数据（见 ``plugins/extensions.py``）

另外提供 ``api.data_dir``：插件自己的数据目录（``storage/plugins/<id>/data``），
安装/升级/卸载都不会动它。内置插件和外部插件拿到的是同一个路径。

插件**不碰前端代码**：要出界面就用声明式页面/扩展槽，
前端用内置的通用渲染器和槽位组件画。插件自带任意 JS/HTML 是 C6（沙箱 iframe），
本轮没做，见 ``docs/plugins/plugin-development.md`` C6。
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Callable, Optional

from tina.agent.core.tools import Tools

from . import events, hooks

logger = logging.getLogger(__name__)

# C2 页面 / 宿主扩展槽 / 宿主组件的权限常量（P3）。插件在 manifest.permissions 里声明；
# 内置插件由 registry 注入 ALL_PERMISSIONS，自动拥有。
UI_PAGE_PERMISSION = "ui_page"
UI_SLOT_PERMISSION = "ui_slot"
HOST_UI_PERMISSION = "host_ui"
#: C6：插件自带前端包（sandbox iframe）。除权限外还有信任门（内置/verified/official），
#: 见 ``plugins/c6.py`` 与 ``PluginAPI.page`` 的 C6 分支。
UI_C6_PERMISSION = "ui_c6"
# P4 智能层：提示词槽位（F9）与技能（F11）。同样要在 manifest.permissions 里声明，
# 且注册期还有信任门（内置 / verified / official；override 仅内置 / official）。
PROMPT_PERMISSION = "prompt"
SKILL_PERMISSION = "skill"
#: 资料类型流水线（领域表 + 处理钩子）。注册期还有信任门（内置 / verified / official），
#: 见 ``PluginAPI.material_trusted`` 与 ``plugins/material_kinds.py``。
MATERIAL_PERMISSION = "material"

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
        "ui_bundle",        # C6 前端包（历史占位，已被 ui_c6 取代；保留枚举兼容）
        UI_C6_PERMISSION,   # C6 自定义界面 bundle（sandbox iframe）；还要求内置/verified 信任
        "microphone",       # api.media.record
        UI_PAGE_PERMISSION,  # api.page：C2 声明式页面
        UI_SLOT_PERMISSION,  # api.extensions：宿主扩展槽数据
        HOST_UI_PERMISSION,  # C2 host 组件（Tina 对话）；还要求内置/verified 信任
        PROMPT_PERMISSION,  # api.prompt：提示词槽位（F9）；还要求内置/verified 信任
        SKILL_PERMISSION,   # api.skill：技能（F11）；还要求内置/verified 信任
        MATERIAL_PERMISSION,  # api.material_kind / api.material_handler；还要求内置/verified 信任
        # F10 业务事件：api.on_event 订阅事件（document.imported 等）。
        events.EVENTS_PERMISSION,
    }
)

#: ``api.state`` 的进程内锁：set 是「读文件 → 改一个键 → 原子替换」，
#: 同进程两个线程同时写会丢更新（各自读到旧快照），这里串行化整段操作。
_STATE_LOCK = threading.Lock()

#: 注册期降级 warning 的条数上限（防不可信插件循环调用把错误列表撑大）。
_MAX_AI_WARNINGS = 50
#: 资料类型相关 warning 的条数上限（同上限思想，独立计数）。
_MAX_MATERIAL_WARNINGS = 50


class PluginAPI:
    """单个插件的注册句柄。"""

    def __init__(
        self,
        plugin_id: str,
        *,
        permissions: Optional[list[str]] = None,
        official: bool = False,
        host_trusted: bool = False,
        trust_basis: str = "",
        c6_trusted: bool = False,
    ) -> None:
        self.plugin_id = plugin_id
        self.routes: list[tuple[str, Callable, tuple[str, ...]]] = []
        self.tools = Tools(name=plugin_id)
        self.prompt_parts: list[str] = []
        self._tool_count = 0
        # C2 声明式页面（已校验、可直接序列化）与宿主扩展槽数据
        self.pages: list[dict] = []
        self.extension_slots: dict[str, list[dict]] = {}
        # P4 智能层：提示词片段（F9）与技能（F11），注册期已校验/消毒
        self.prompt_fragments: list[dict] = []
        self.skills: list[dict] = []
        # 注册阶段被 AI 信任策略丢弃的片段/技能原因（registry 收集进全局错误列表）
        self.ai_warnings: list[str] = []
        # 资料类型流水线（领域表）：类型定义 + 每类型的处理钩子。数据只在内存，
        # 跟着插件对象走；停用/卸载（api 从 registry 摘除）后立即不再参与分类。
        self.material_kinds: list[dict] = []
        self.material_handlers: dict[str, Callable] = {}
        # 注册阶段被资料类型信任门丢弃的原因（registry 收集进全局错误列表）
        self.material_warnings: list[str] = []
        # 宿主组件（host）的信任级别：True = 内置 or 外部 verified/official。
        # 由 registry 构造时注入；默认 False（安全默认值），不可由插件自己声明。
        self.host_trusted = host_trusted
        # C6 自定义界面（sandbox iframe）的信任级别：与 host 同一套来源判定
        # （内置 / 外部 verified/official），同样由 registry 注入，插件不能自声明。
        self.c6_trusted = c6_trusted
        # 信任依据（registry 注入）：内置 = "builtin"；外部 = official/verified/
        # explicit/allow_unsigned 等。提示词/技能的门用它判断 verified/official。
        self.trust_basis = trust_basis
        # 注册阶段被安全策略丢弃的页面原因（registry 收集进全局错误列表）
        self.host_ui_warnings: list[str] = []
        # C6 页面在注册阶段被信任门丢弃的原因（registry 收集进全局错误列表）
        self.c6_warnings: list[str] = []
        # 用户在设置页填的配置（manifest 的 settings 声明 + storage/plugins/<id>/config.json）
        self._config: dict = {}
        # 权限：内置插件由 registry 注入 ALL_PERMISSIONS；外部插件只拿到自己声明的
        self._permissions: set[str] = set(permissions or [])
        self.official = official
        # 加载失败/超时后关闭：插件线程可能还在跑，之后注册的东西必须丢弃
        self._closed = False

    def close(self) -> None:
        """关闭句柄：之后的 route/tool/on/on_event/lifecycle 全部 no-op，
        并且 ``data_dir`` / ``data`` / ``state`` 一律拒绝。

        加载超时、reload、卸载都会调用它。关闭后仍可能被两个来源访问：
        插件自己的残留线程、以及卸载前已排队的事件 handler——所以**数据相关
        属性必须在关闭后拒绝**，不能靠「注册已经 no-op」兜底（F10-1：卸载清理
        之后残留 handler 会通过 ``api.data_dir`` 把 data/ 重新建出来）。
        """
        self._closed = True

    @property
    def closed(self) -> bool:
        return self._closed

    def _require_active(self, what: str = "使用插件能力") -> None:
        """已关闭（停用/卸载/加载失败）后拒绝数据访问，防止清理后写回。"""
        if not self._closed:
            return
        from ..core.errors import AppError

        raise AppError(
            f"插件 {self.plugin_id} 已停用或卸载，不能再{what}",
            status_code=410,
            code="PLUGIN_DETACHED",
        )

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

    # ---- P4 信任门（提示词槽位 / 技能）----

    @property
    def ai_trusted(self) -> bool:
        """能否使用 ``api.prompt`` / ``api.skill``。

        内置插件恒可；外部插件只看安装台账的信任依据（verified / official）。
        与 ``host_ui`` 的 ``HOST_TRUST_BASES`` 是**同一套**规则（见 ``host_ui.py``）。
        """
        if self.official:
            return True
        from .host_ui import HOST_TRUST_BASES

        return self.trust_basis in HOST_TRUST_BASES

    @property
    def ai_may_override(self) -> bool:
        """能否用 ``mode="override"`` 替换 slot 默认内容：仅内置 / official。"""
        return self.official or self.trust_basis == "official"

    @property
    def material_trusted(self) -> bool:
        """能否注册资料类型/处理钩子：内置恒可；外部只认 verified / official。

        与 ``api.prompt`` / ``api.skill`` / host 组件同一套信任依据
        （``host_ui.HOST_TRUST_BASES``）：``explicit``（手装未校验）、
        ``allow_unsigned``、``untrusted`` 一律不能用资料流水线。
        """
        if self.official:
            return True
        from .host_ui import HOST_TRUST_BASES

        return self.trust_basis in HOST_TRUST_BASES

    def _drop_ai_feature(self, feature: str, reason: str) -> None:
        """信任级别不足时**丢弃**该片段/技能并记 warning（不拖垮整个插件）。

        与 P3 host 页面的降级策略一致：手装插件仍可正常加载，只是智能层能力不可用；
        原因进 ``ai_warnings``，registry 收进全局 errors / 插件日志，设置页可观测。
        warning 数量有上限（防插件循环调用把列表撑大）。
        """
        warning = f"{feature}已忽略：{reason}"
        if len(self.ai_warnings) < _MAX_AI_WARNINGS:
            self.ai_warnings.append(warning)
            logger.warning("插件 %s %s", self.plugin_id, warning)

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
        self._require_active("访问 data_dir")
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
        self._require_active("访问 api.data")
        self.require("plugin_data")
        return _PluginDataAPI(self)

    @property
    def state(self) -> "_PluginStateAPI":
        """``api.state.set/get/delete``：设备级、不上云的凭据/状态。"""
        self._require_active("访问 api.state")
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
        return self._register_hook(event, fn, priority, register=hooks.register)

    def _register_hook(self, event: str, fn, priority: int, *, register):
        def _add(func: Callable):
            if self._closed:
                return func
            register(event, self.plugin_id, func, priority=priority)
            return func

        if fn is None:
            return _add
        return _add(fn)

    # ---- 业务事件（F10）----

    def on_event(self, event: str, fn: Optional[Callable] = None, priority: int = 100):
        """订阅一条业务事件（异步、只通知）。可以当装饰器用::

            @api.on_event("document.imported")
            def on_document(payload):
                api.log.info("解析完成：%s", payload["document_id"])

        需要 ``events`` 权限（manifest.permissions 里声明；内置插件自动拥有），
        未声明时注册即抛 403（插件加载失败，错误进插件日志/errors），与原
        ``api.page`` 的权限语义一致。

        - 事件名必须是 :data:`plugins.events.EVENT_SCHEMAS` 里的（当前：
          ``document.imported`` / ``answer.graded`` / ``question.presented`` /
          ``task.completed`` / ``material.classified`` / ``material.processed``），
          未知事件抛 ``PLUGIN_EVENT_INVALID``；
        - payload 是总线生成的稳定结构（信封 + 事件字段），handler **不能改写**；
        - 投递异步、不阻塞业务主流程；handler 抛异常/超 5s 只进日志，不影响插件
          其它能力，也不影响其它监听者；
        - 插件停用/卸载后不再派发（reload 会清掉监听）。
        """
        event = str(event or "").strip()
        self.require(events.EVENTS_PERMISSION)
        if event not in events.EVENT_SCHEMAS:
            from ..core.errors import AppError

            raise AppError(
                f"未知业务事件：{event}（支持：{', '.join(events.EVENT_NAMES)}）",
                status_code=400,
                code="PLUGIN_EVENT_INVALID",
            )

        def _add(func: Callable):
            if self._closed:
                return func
            if not hooks.register_event(event, self.plugin_id, func, priority=priority):
                from ..core.errors import AppError

                raise AppError(
                    f"插件 {self.plugin_id} 的业务事件监听数已达上限"
                    f"（{hooks.MAX_EVENT_LISTENERS_PER_PLUGIN} 个）",
                    status_code=400,
                    code="PLUGIN_EVENT_LIMIT",
                )
            return func

        if fn is None:
            return _add
        return _add(fn)

    # ---- 生命周期钩子（F10）----

    def lifecycle(self, event: str, fn: Optional[Callable] = None, priority: int = 100):
        """注册生命周期钩子。可以当装饰器用：``@api.lifecycle("install")``。

        事件：``install`` / ``enable`` / ``disable`` / ``uninstall``。分别等价于
        ``api.on_install`` / ``on_enable`` / ``on_disable`` / ``on_uninstall``。

        handler 收到**只读 context**（不要改它）::

            {"plugin_id", "event", "data_dir", "data_dir_exists", "plugin_dir",
             "name", "version", "official", "trust",
             # install 额外：first_install / upgraded / source
             # enable/disable 额外：enabled
            }

        执行时机（主程序保证）：

        - ``install``：安装**成功且 reload 之后**（插件代码已加载，钩子才注册得上）；
          ``first_install`` 区分新装/升级；
        - ``enable``：reload 加载成功**之后**；
        - ``disable``：**reload 之前**（插件代码还在）；
        - ``uninstall``：**删除代码/数据之前**（``data_dir`` 还在，可写收尾文件）；
          钩子失败也继续清理，失败原因写进插件日志 + registry errors，并在卸载
          接口回执里如实返回。

        执行规则：priority 小的先跑、同优先级按注册顺序；单钩子 ≤5s 超时、总预算
        10s；**每个钩子拿到独立的 context 副本**（改它不影响其它钩子）；异常隔离
        （不影响插件其它钩子、不影响启停/卸载主流程）。
        """
        event = str(event or "").strip().lower()
        if event not in hooks.LIFECYCLE_EVENTS:
            from ..core.errors import AppError

            raise AppError(
                f"未知生命周期事件：{event}（支持：{', '.join(sorted(hooks.LIFECYCLE_EVENTS))}）",
                status_code=400,
                code="PLUGIN_LIFECYCLE_INVALID",
            )

        def _add(func: Callable):
            if self._closed:
                return func
            if not hooks.register_lifecycle(self.plugin_id, event, func, priority=priority):
                from ..core.errors import AppError

                raise AppError(
                    f"插件 {self.plugin_id} 的生命周期钩子数已达上限"
                    f"（{hooks.MAX_LIFECYCLE_HOOKS_PER_PLUGIN} 个）",
                    status_code=400,
                    code="PLUGIN_LIFECYCLE_LIMIT",
                )
            return func

        if fn is None:
            return _add
        return _add(fn)

    def on_install(self, fn: Optional[Callable] = None, priority: int = 100):
        """安装成功（reload 之后）触发：可初始化数据、回填历史。"""
        return self.lifecycle("install", fn, priority)

    def on_enable(self, fn: Optional[Callable] = None, priority: int = 100):
        """插件被启用、reload 加载成功后触发。"""
        return self.lifecycle("enable", fn, priority)

    def on_disable(self, fn: Optional[Callable] = None, priority: int = 100):
        """插件被停用、**卸载代码之前**触发：可落盘临时状态。"""
        return self.lifecycle("disable", fn, priority)

    def on_uninstall(self, fn: Optional[Callable] = None, priority: int = 100):
        """删除代码/数据之前触发：可清理外部资源、写收尾标记。"""
        return self.lifecycle("uninstall", fn, priority)

    # ---- 提示词 ----

    def prompt_section(self, text: str) -> None:
        """往系统提示词末尾追加一段领域说明（历史 API）。

        **P4 起同样过门禁**（P4-2/P4-9）：外部插件要 ``prompt`` 权限 + 信任级别
        （内置 / verified / official）；不满足时**丢弃 + warning（不整包失败）**，
        与 ``api.prompt`` 的降级语义一致。文本走统一消毒（控制字符/不可见字符/
        宿主保留标记/行首标题转义/≤4KB）；历史插件文本不合法也只丢弃 + warning，
        不因为升级让老插件整体加载失败（兼容层）。

        约束：单插件最多 4 段、合计 ≤8KB（旧 API 无限追加会无界吃 system prompt）。
        此 API 仍是**裸拼**进 ``## 插件能力`` 小节（不是 JSON 块），新插件请优先用
        ``api.prompt(...)``。
        """
        if self._closed:
            return
        from . import prompt_fragments

        if not self.has_permission(PROMPT_PERMISSION):
            self._drop_ai_feature(
                "prompt_section 文本", f"未声明 {PROMPT_PERMISSION} 权限"
            )
            return
        if not self.ai_trusted:
            self._drop_ai_feature(
                "prompt_section 文本",
                "信任级别不足（需要内置或 verified/official 外部插件）",
            )
            return
        raw = (text or "").strip()
        if not raw:
            return
        try:
            cleaned = prompt_fragments.sanitize_prompt_text(raw)
        except Exception as exc:  # noqa: BLE001 - 历史 API：消毒失败降级，不失败整包
            self._drop_ai_feature("prompt_section 文本", f"文本不合法（{exc}）")
            return
        if len(self.prompt_parts) >= prompt_fragments.MAX_LEGACY_SECTIONS_PER_PLUGIN:
            self._drop_ai_feature(
                "prompt_section 文本",
                f"超过 {prompt_fragments.MAX_LEGACY_SECTIONS_PER_PLUGIN} 段上限",
            )
            return
        used = sum(len(part.encode("utf-8", errors="replace")) for part in self.prompt_parts)
        size = len(cleaned.encode("utf-8", errors="replace"))
        if used + size > prompt_fragments.MAX_LEGACY_SECTION_BYTES:
            self._drop_ai_feature(
                "prompt_section 文本",
                f"超过 {prompt_fragments.MAX_LEGACY_SECTION_BYTES} 字节总上限",
            )
            return
        self.prompt_parts.append(cleaned)

    # ---- P4 提示词槽位（F9）----

    def prompt(self, target: str, slot: str, mode: str, text: str) -> None:
        """声明一条提示词片段（target × slot × mode）::

            api.prompt(
                "chat", "system", "append",
                "回答英语问题时先给音标，再给中文释义。",
            )

        - ``target``：``chat`` / ``task`` / ``grading`` / ``question_gen``
          （当前**只有 chat 接通**本轮对话；其余目标先登记、供后续 agent 接线）
        - ``slot``：``system`` / ``context`` / ``rubric``。chat 的 ``system`` 默认内容
          是渲染后的 Tina 提示词；context/rubric 默认空
        - ``mode``：``append`` 追加（所有可信插件）；``override`` 替换该 slot 默认内容
          （**仅内置 / official**，且文本仍以「官方声明块」注入，不会裸拼）
        - ``text``：≤4KB，允许换行，但行首 Markdown 标题会被转义（不能伪造 ``##`` 小节）

        需要 ``prompt`` 权限；注册期还要过信任门（内置 / verified / official），
        不满足时**丢弃该片段并记 warning**（``ai_warnings``），插件本体照常加载。
        非法参数抛 ``AppError(PLUGIN_PROMPT_INVALID, 400)``，插件加载失败。
        """
        if self._closed:
            return
        self.require(PROMPT_PERMISSION)
        from . import prompt_fragments

        # P4-8：先过信任门再校验文本——不可信插件的坏文本只丢弃 + warning，
        # 不能因为智能层能力把整个插件加载失败（与 api.skill 顺序一致）。
        if not self.ai_trusted:
            self._drop_ai_feature(
                f"提示词片段（{target}/{slot}/{mode}）",
                "信任级别不足（需要内置或 verified/official 外部插件）",
            )
            return
        if mode == "override" and not self.ai_may_override:
            self._drop_ai_feature(
                f"提示词覆盖片段（{target}/{slot}）",
                "override 模式仅内置/official 插件可用",
            )
            return
        fragment = prompt_fragments.build_fragment(self.plugin_id, target, slot, mode, text)
        if len(self.prompt_fragments) >= prompt_fragments.MAX_PROMPT_FRAGMENTS_PER_PLUGIN:
            from ..core.errors import AppError

            raise AppError(
                f"插件 {self.plugin_id} 最多声明 "
                f"{prompt_fragments.MAX_PROMPT_FRAGMENTS_PER_PLUGIN} 条提示词片段",
                status_code=400,
                code="PLUGIN_PROMPT_INVALID",
            )
        self.prompt_fragments.append(fragment)

    # ---- P4 技能（F11）----

    def skill(
        self,
        name: str,
        description: str,
        instruction: Optional[str] = None,
        tools: Optional[list[str]] = None,
        icon: Optional[str] = None,
    ) -> None:
        """声明一个可被用户选择的技能（Tina 输入框下方「技能」chips）::

            @api.tool
            def lookup_word(word: str) -> str: ...

            api.skill(
                "词汇精讲",
                "把一个生词拆成音标、词性、例句讲清楚",
                instruction="拿到生词后先给音标，再逐条例句…",
                tools=["lookup_word"],
                icon="book",
            )

        用户选中后，聊天请求带 ``skills: [{plugin_id, name}]``，``instruction`` 只注入
        **本轮** system prompt（不写库、不伪造用户消息）；未选中不生效。

        - ``name`` 必填、≤32、单行；``description`` 必填、≤80、单行
        - ``instruction`` 可选、≤4KB（多行允许，行首标题会转义）
        - ``tools`` 可选，必须引用**本插件已注册**的工具（``@api.tool`` 注册过）
        - ``icon`` 可选，``[a-z0-9-]{1,40}``
        - 同插件内 ``name`` 重名直接拒绝

        需要 ``skill`` 权限；信任门与丢弃策略同 ``api.prompt``。
        """
        if self._closed:
            return
        self.require(SKILL_PERMISSION)
        from . import plugin_skills

        if not self.ai_trusted:
            self._drop_ai_feature(
                f"技能 {name!r}",
                "信任级别不足（需要内置或 verified/official 外部插件）",
            )
            return
        built = plugin_skills.build_skill(
            self.plugin_id,
            name,
            description,
            instruction=instruction,
            tools=tools,
            icon=icon,
            registered_tools=self.tools.tools_names,
        )
        if any(item["name"] == built["name"] for item in self.skills):
            from ..core.errors import AppError

            raise AppError(
                f"插件 {self.plugin_id} 内技能重名：{built['name']}",
                status_code=400,
                code="PLUGIN_SKILL_INVALID",
            )
        if len(self.skills) >= plugin_skills.MAX_SKILLS_PER_PLUGIN:
            from ..core.errors import AppError

            raise AppError(
                f"插件 {self.plugin_id} 最多声明 {plugin_skills.MAX_SKILLS_PER_PLUGIN} 个技能",
                status_code=400,
                code="PLUGIN_SKILL_INVALID",
            )
        built["plugin_id"] = self.plugin_id
        self.skills.append(built)

    # ---- 资料类型流水线（领域表 + 处理钩子）----

    def _drop_material_feature(self, feature: str, reason: str) -> None:
        """资源类型信任门不满足时**丢弃**该声明并记 warning（不拖垮整个插件）。

        与 ``_drop_ai_feature`` 同语义：手装未校验插件仍可正常加载，只是用不了
        资料流水线；原因进 ``material_warnings``，registry 收进 errors / 插件日志。
        """
        warning = f"{feature}已忽略：{reason}"
        if len(self.material_warnings) < _MAX_MATERIAL_WARNINGS:
            self.material_warnings.append(warning)
            logger.warning("插件 %s %s", self.plugin_id, warning)

    def _material_kind_owners(self) -> dict[str, str]:
        """当前**其它已加载插件**声明的 kind_id → plugin_id 快照（全局重名检查用）。

        只读 ``plugin_registry._apis`` 快照，不触发懒加载（注册阶段正处在 loader
        线程里，不能再拿 registry 锁）。注册阶段还没进 ``_apis`` 的插件不在快照里，
        所以同一次 load 内重复声明由本插件列表自查兜住。
        """
        try:
            from .registry import plugin_registry

            snapshot = dict(plugin_registry._apis)  # noqa: SLF001 - 同包内部快照
        except Exception:  # noqa: BLE001 - registry 不可用时只做插件内查重
            return {}
        owners: dict[str, str] = {}
        for owner_id, other in snapshot.items():
            if owner_id == self.plugin_id:
                continue
            for kind in getattr(other, "material_kinds", None) or []:
                owners.setdefault(kind["kind_id"], owner_id)
        return owners

    def material_kind(
        self,
        kind_id: str,
        title: str,
        description: str,
        *,
        examples: Optional[list[str]] = None,
        priority: int = 100,
    ) -> None:
        """声明一个资料类型（领域表）::

            api.material_kind(
                "english_exam_paper", "英语试卷",
                "英语试卷/练习卷，包含听力、单选、完形、阅读、写作等题型",
                examples=["中考英语真题", "Unit 3 单元测试卷"],
            )

        宿主在文档解析完成后，用**所有启用插件**声明的类型做一次 LLM 分类
        （见 ``services/material_pipeline.py``）；命中后调用同插件注册的
        ``api.material_handler(kind_id, fn)``。领域表为空时**完全不调用 LLM**。

        参数/校验：

        - ``kind_id``：``[a-z0-9_]{1,32}``；**全局唯一**。撞名（另一个插件已声明 /
          同一插件内重复）**只丢弃这一个类型并记 warning**（插件本体照常加载，
          不会因为第三方插件抢占 id 而整包失败——review P2-4）；
        - ``title`` / ``description``：必填、单行（不允许换行/制表符）、≤200 字；
        - ``examples``：可选，≤5 条，每条单行 ≤200 字（给分类器看，越具体越准）；
        - ``priority``：整数 0~10000，默认 100，越小越靠前（多类型时优先展示）。

        需要 ``material`` 权限（manifest.permissions 声明；内置插件自动拥有），
        还要过信任门（内置 / verified / official）：不满足时**丢弃该类型并记
        warning**（``material_warnings``），插件本体照常加载。
        参数非法抛 ``AppError(PLUGIN_MATERIAL_INVALID, 400)``（插件加载失败）。
        """
        if self._closed:
            return
        self.require(MATERIAL_PERMISSION)
        from . import material_kinds

        if not self.material_trusted:
            self._drop_material_feature(
                f"资料类型 {kind_id!r}",
                "信任级别不足（需要内置或 verified/official 外部插件）",
            )
            return
        kind = material_kinds.build_kind(
            self.plugin_id,
            kind_id,
            title,
            description,
            examples=examples,
            priority=priority,
        )
        if any(item["kind_id"] == kind["kind_id"] for item in self.material_kinds):
            self._drop_material_feature(
                f"资料类型 {kind['kind_id']!r}",
                "同一插件内重复声明，已跳过该类型",
            )
            return
        if len(self.material_kinds) >= material_kinds.MAX_KINDS_PER_PLUGIN:
            self._drop_material_feature(
                f"资料类型 {kind['kind_id']!r}",
                f"超过单插件 {material_kinds.MAX_KINDS_PER_PLUGIN} 个类型上限",
            )
            return
        owner = self._material_kind_owners().get(kind["kind_id"])
        if owner:
            # 不整包失败：只丢这一个类型（官方/社区插件都可能被抢占 id，review P2-4）
            self._drop_material_feature(
                f"资料类型 {kind['kind_id']!r}",
                f"kind_id 已被插件 {owner} 声明（全局唯一），已跳过该类型",
            )
            return
        self.material_kinds.append(kind)

    def material_handler(self, kind_id: str, fn: Optional[Callable] = None):
        """为已声明的资料类型注册处理钩子。可以当装饰器用::

            @api.material_handler("english_exam_paper")
            def handle(ctx):
                raw = ctx.llm("抽取试卷标题与题目…")
                return {"store": True, "structured": {"questions": [...]}}

        - ``kind_id`` 必须是**本插件**已用 ``api.material_kind`` 声明过的类型
          （给自己的类型处理别人的资料 = 串台）。类型没声明成功（撞名被丢弃/
          信任门未过）时本钩子**同样丢弃 + warning**，不会让插件加载失败；
        - ``fn(ctx)`` 同步或 ``async def`` 均可；宿主在解析完成后**后台线程**里调用，
          单次处理总预算 120s、单次 handler 超时 120s，异常/超时只记插件日志 +
          registry errors，不影响资料入库；
        - ctx 字段与 ``ctx.llm`` 配额见 ``docs/plugins/plugin-material-pipeline.md``。

        需要 ``material`` 权限 + 同一套信任门（不满足时丢弃 + warning）。
        """
        if self._closed:
            return None
        self.require(MATERIAL_PERMISSION)
        from . import material_kinds

        if not self.material_trusted:
            self._drop_material_feature(
                f"资料类型 {kind_id!r} 的处理钩子",
                "信任级别不足（需要内置或 verified/official 外部插件）",
            )
            return None

        def _add(func: Callable):
            if self._closed:
                return func
            clean_id = material_kinds.clean_kind_id(kind_id)
            if not any(item["kind_id"] == clean_id for item in self.material_kinds):
                # 类型没声明成功（撞名丢弃/信任门/参数非法）：钩子一起丢弃，
                # 不因为一个类型让插件的页面/工具全部不可用。
                self._drop_material_feature(
                    f"资料类型 {clean_id!r} 的处理钩子",
                    "本插件没有成功声明该类型（先调 api.material_kind，且没被撞名/信任门丢弃）",
                )
                return func
            if not callable(func):
                from ..core.errors import AppError

                raise AppError(
                    "api.material_handler 的处理函数必须可调用",
                    status_code=400,
                    code="PLUGIN_MATERIAL_INVALID",
                )
            self.material_handlers[clean_id] = func
            return func

        if fn is None:
            return _add
        return _add(fn)

    # ---- C2 声明式页面 ----

    def page(
        self,
        name: str,
        layout,
        *,
        title: Optional[str] = None,
        icon: Optional[str] = None,
        nav: Optional[str] = None,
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
        ``host_ui`` 权限；页面里用了 C6（``{"type": "c6", "bundle": "ui/index.html"}``）
        时还需要 ``ui_c6`` 权限，并且只有内置 / verified / official 插件才会保留该页面
        （不满足时丢弃该页面 + warning，不拖垮整个插件；bundle 文件是否存在由
        registry 在 register() 完成后校验，缺失同样只降级该页面）。
        校验不过抛 ``AppError``（插件会加载失败，错误进日志）。
        同名页面再次声明是覆盖（reload 幂等），不是追加。
        """
        if self._closed:
            return
        self.require(UI_PAGE_PERMISSION)
        from . import pages as pages_module

        page = pages_module.build_page(
            self.plugin_id, name, layout, title=title, icon=icon, nav=nav
        )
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
        if pages_module.layout_uses_c6(page["layout"]):
            # C6 跑第三方 JS（sandbox iframe）：权限之外还要信任级别。
            # 第一道门：manifest 漏声明 ui_c6 → 403，插件加载失败（文档显著说明）。
            self.require(UI_C6_PERMISSION)
            # 第二道门：内置 / 外部 verified/official。不满足时**丢弃该页面**并记
            # warning（不拖垮整个插件；手装插件通常还有普通 C2 页面可用）。
            if not self.c6_trusted:
                warning = (
                    f"页面 {name} 使用 C6 自定义界面，但插件信任级别不足"
                    "（需要内置或 verified/official 外部插件），已忽略该页面"
                )
                self.c6_warnings.append(warning)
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
            # F10：该插件订阅的业务事件 / 注册的生命周期钩子（只给名字）
            "event_listeners": hooks.event_names_for(self.plugin_id),
            "lifecycle": hooks.lifecycle_events_for(self.plugin_id),
            "prompt": bool(self.prompt_parts),
            "prompt_fragments": [
                {"target": item["target"], "slot": item["slot"], "mode": item["mode"]}
                for item in self.prompt_fragments
            ],
            "skills": [item["name"] for item in self.skills],
            # 资料类型流水线：类型 id + 已注册处理钩子的类型 id
            "material_kinds": [item["kind_id"] for item in self.material_kinds],
            "material_handlers": sorted(self.material_handlers),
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

        self._api._require_active("读写 api.data")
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

        self._api._require_active("读写 api.data")
        self._api._require_login()
        db = self._session()
        try:
            row = data_store.get_record(db, self._api.plugin_id, namespace, record_id)
            return row["payload"] if row else None
        finally:
            db.close()

    def list(self, namespace: str, *, limit: int = 100, cursor: str | None = None) -> list[dict]:
        from . import data_store

        self._api._require_active("读写 api.data")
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

        self._api._require_active("读写 api.data")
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

        self._api._require_active("读写 api.state")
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

