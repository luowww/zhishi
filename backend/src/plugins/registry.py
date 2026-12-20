"""插件注册表：外部插件 + 内置插件 + 外部 MCP server + skill。

四个来源
--------
1. **外部插件**（``storage/plugins/<id>/plugin.json`` + 代码）：**主推形态**。
   官方插件（bundled）、用户本地装的（local）、以后从插件服务器下的（remote）都落到这里，
   见 :mod:`src.plugins.external`。能注册 API 路由、Agent 工具、钩子、提示词补充——
   知拾的有价值扩展（发音、词典、判题器、复习算法、出题模板）都得读自己的数据库，
   MCP 接不进来。
2. **内置插件**（``plugins/builtin/<id>/``）：随主程序编译进来的老形态，
   现在只剩英语插件，等它迁成外部插件（下一轮）之后这里就空了。
3. **MCP server**（``config.yml`` 的 ``plugins.mcp_servers``）：逃生口，默认空。
   tina 自带客户端，零成本，想接 Notion / Obsidian / 某个学校服务时加一行配置就行。
4. **skill**（``SKILL.md``，见 :mod:`src.plugins.skills`）：纯文本的「怎么做」，
   不需要 Python。用户自己写的放 ``storage/skills/``，和插件无关；
   插件作者附带的放 ``storage/plugins/<id>/skills/``，**跟着插件启停**
   （插件停用 → 它的 skill 根本不加载，``_load_skills`` 只传启用中的插件目录）。

开关在 ``config.yml``::

    plugins:
      builtin:
        english: true            # 内置插件
      external:
        hello: false             # 外部插件（不写默认启用）
      allow_unsigned: false      # 是否允许加载没签名/没校验过的外部插件
      mcp_servers: []

加载是**惰性 + 后台预热**的：启动时 ``warmup_async()`` 在后台跑一遍，
第一次对话就不用等连接。任何插件出错都只记日志，不影响主流程。

路由挂载是**可重挂**的：``mount_routes(app)`` 记下 app 和插入位置，
``reload()`` 之后 ``_sync_routes()`` 会把插件路由整体摘掉重挂，
所以「停用 → 路由消失」「装完 → 路由立刻可用」都不用重启后端。

skill 也走 ``reload()``：``reload()`` 会 ``skills.skill_registry.clear()`` 再重扫，
所以「删掉 SKILL.md → 摘要从系统提示词里消失」同样不用重启。
"""

from __future__ import annotations

import logging
import threading
import time
from pathlib import Path
from typing import Any, Optional

from tina.agent.core.tools import Tools

from ..core.config import config
from . import (
    events,
    external,
    hooks,
    loader,
    log_buffer,
    material_kinds,
    plugin_skills,
    prompt_fragments,
    sandbox,
    skills,
)
from .api import ALL_PERMISSIONS, HOST_UI_PERMISSION, UI_C6_PERMISSION, PluginAPI
from .builtin import iter_builtin

logger = logging.getLogger(__name__)

# 连不上的 MCP server 会阻塞启动流程，超时给短一点
_DEFAULT_TIMEOUT = 15

#: 运行期插件错误（资料流水线 handler 失败等）的环形上限：逐条资料失败只写插件
#: 日志（本身有 500 行环形缓冲），registry errors 只留最近若干条且相同错误去重，
#: 避免「一份失败资料一条 error」把内存/设置页响应撑爆（review P2-3）。
_MAX_RUNTIME_ERRORS = 100
#: 运行期错误去重键（plugin_id + 错误前缀）的容量上限。
_MAX_RUNTIME_ERROR_KEYS = 500


def _mcp_server_configs() -> list[dict]:
    """读 ``config.yml`` 的 ``plugins.mcp_servers``，容忍各种残缺写法。"""
    raw = config.plugins
    servers = raw.get("mcp_servers")
    if not isinstance(servers, list):
        return []
    out: list[dict] = []
    for item in servers:
        if isinstance(item, dict) and str(item.get("id") or "").strip():
            out.append(item)
    return out


def _host_trust_bases() -> frozenset[str]:
    """host 组件允许的外部插件信任依据（延迟导入，避免模块级循环依赖）。"""
    from .host_ui import HOST_TRUST_BASES

    return HOST_TRUST_BASES


def _host_slots() -> list[dict]:
    """宿主支持的扩展槽白名单（status 展示用；真正校验在 plugins/extensions.py）。"""
    from .extensions import HOST_SLOTS

    return [
        {
            "name": name,
            "title": str(meta.get("title") or name),
            "description": str(meta.get("description") or ""),
            "max_items": int(meta.get("max_items") or 0),
        }
        for name, meta in sorted(HOST_SLOTS.items())
    ]


def _builtin_enabled(plugin_id: str, meta: dict) -> bool:
    """配置里显式写的开关优先，否则用插件自己声明的默认值。"""
    raw = config.plugins.get("builtin")
    if isinstance(raw, dict) and plugin_id in raw:
        return bool(raw[plugin_id])
    return bool(meta.get("default_enabled", False))


def _external_enabled(plugin_id: str) -> bool:
    """外部插件的开关：``plugins.external.<id>``，**不写默认启用**。"""
    raw = config.plugins.get("external")
    if isinstance(raw, dict) and plugin_id in raw:
        return bool(raw[plugin_id])
    return True


def _blocked_by_unavailable(pkg: external.ExternalPlugin, unavailable: set[str]) -> str:
    """硬依赖里只要有已经 failed/blocked 的，就返回原因（调用方据此跳过加载）。"""
    for dep in pkg.manifest.get("depends") or []:
        if bool(dep.get("optional")):
            continue
        dep_id = str(dep.get("id") or "")
        if dep_id in unavailable:
            return f"依赖不可用：{dep_id}"
    return ""


class PluginRegistry:
    """进程级单例。"""

    def __init__(self) -> None:
        # 插件（内置 + 外部共用 _apis：路由/工具/提示词的取用方不关心来源）
        self._apis: dict[str, PluginAPI] = {}
        self._builtin_tools: list[Tools] = []
        self._builtin_errors: list[dict] = []
        self._builtin_loaded = False
        # 运行期错误（有上限 + 去重；见 record_plugin_error）
        self._runtime_errors: list[dict] = []
        self._runtime_error_counts: dict[tuple[str, str], int] = {}
        self._runtime_errors_lock = threading.Lock()
        # 外部插件
        self._external_tools: list[Tools] = []
        self._external_errors: list[dict] = []
        self._external_found: dict[str, external.ExternalPlugin] = {}
        self._external_trust: dict[str, str] = {}
        # 真正按「外部插件」加载成功的 id（不能只看 _apis：和内置插件同 id 时是同一个键）
        self._external_active: set[str] = set()
        self._external_loaded = False
        # skill（用户目录 + 启用中的插件目录；跟着插件启停，见 plugins/skills.py）
        self._skills_loaded = False
        # MCP
        self._client: Optional[Any] = None
        self._mcp_tools: Optional[Tools] = None
        self._mcp_errors: list[dict] = []
        self._mcp_loaded = False
        # 路由挂载（reload 后可重挂）
        self._app: Optional[Any] = None
        self._route_insert_index: Optional[int] = None
        self._mounted_routes: list[Any] = []
        # 读路径页面降级 warning 去重键（plugin_id, page, detail）；reload 时清空。
        # 延迟注册/畸形页面在读路径被过滤时至少留一条可观测记录（P3-3），
        # 但不能每次 status/page_entries 都重复刷屏。
        self._page_source_warnings: set[tuple[str, str, str]] = set()

        self._lock = threading.Lock()
        # 加载队列：依赖拓扑、状态机、超时、失败隔离（P1）
        self._loader = loader.PluginLoader()

    # ---- 加载 ----

    def _ensure_builtin(self) -> None:
        """内置插件是纯 Python 注册，很快，可以同步做（挂路由需要）。"""
        if self._builtin_loaded:
            return
        with self._lock:
            if self._builtin_loaded:
                return
            try:
                self._load_builtin()
            except Exception:
                logger.warning("内置插件加载失败", exc_info=True)
                self._builtin_errors.append({"plugin_id": "*", "error": "加载异常"})
            finally:
                self._builtin_loaded = True

    def _ensure_external(self) -> None:
        """外部插件要读文件、import 代码，也是同步做（挂路由需要）。"""
        if self._external_loaded:
            return
        with self._lock:
            if self._external_loaded:
                return
            try:
                self._load_external()
            except Exception:
                logger.warning("外部插件加载失败", exc_info=True)
                self._external_errors.append({"plugin_id": "*", "error": "加载异常"})
            finally:
                self._external_loaded = True

    def _ensure_mcp(self) -> None:
        """MCP 要起子进程/建连接，可能慢，只在后台预热或首次用到时加载。"""
        if self._mcp_loaded:
            return
        with self._lock:
            if self._mcp_loaded:
                return
            try:
                self._load_mcp()
            except Exception:
                logger.warning("MCP 插件加载失败", exc_info=True)
                self._mcp_errors.append({"server_id": "*", "error": "加载异常"})
            finally:
                self._mcp_loaded = True

    def ensure_skills_loaded(self) -> None:
        """公开的懒加载入口（只读接口 / 排查脚本用）。

        正常流程由 ``tools()`` / ``prompt_section()`` / ``status()`` 顺带触发；
        单独读 skill 的接口需要显式调一次，否则第一次请求会看到空列表。
        """
        self._ensure_skills()

    def _ensure_skills(self) -> None:
        """扫描 skill（用户目录 + 启用中的插件目录）。

        必须在 ``_ensure_external()`` 之后：插件自带的 skill 要跟着插件启停，
        所以得先知道哪些插件真的加载成功了。读几个小文件，同步做没问题。
        """
        if self._skills_loaded:
            return
        # 注意：先在外面把外部插件加载完再拿锁（Lock 不可重入）
        self._ensure_external()
        with self._lock:
            if self._skills_loaded:
                return
            try:
                self._load_skills()
            except Exception:
                logger.warning("skill 加载失败", exc_info=True)
            finally:
                self._skills_loaded = True

    def _load_skills(self) -> None:
        """只把**启用中**的插件目录交给 skill 加载器，停用的插件连带它的 skill 一起消失。"""
        plugin_roots: list[tuple[str, Path]] = []
        for plugin_id in sorted(self._external_active):
            pkg = self._external_found.get(plugin_id)
            if pkg is not None:
                plugin_roots.append((plugin_id, pkg.path))
        skills.skill_registry.load(plugin_roots)

    def _ensure_loaded(self) -> None:
        self._ensure_builtin()
        self._ensure_external()
        self._ensure_skills()
        self._ensure_mcp()

    def _load_builtin(self) -> None:
        for plugin_id, meta, register in iter_builtin():
            if not _builtin_enabled(plugin_id, meta):
                logger.info("内置插件 %s 已禁用", plugin_id)
                self._loader.set(plugin_id, loader.BLOCKED, reason="已禁用")
                continue
            # 幂等：先清掉这个插件可能残留的钩子（reload / 重复加载时不会叠加）
            hooks.unregister_plugin(plugin_id)
            # 内置插件是我们自己发布的，默认授予全部权限
            api = PluginAPI(
                plugin_id,
                permissions=list(ALL_PERMISSIONS),
                official=True,
                host_trusted=True,
                trust_basis="builtin",
                c6_trusted=True,
            )
            ok, error = self._loader.load(plugin_id, lambda: register(api))
            if not ok:
                api.close()
                logger.warning("内置插件 %s 注册失败：%s", plugin_id, error)
                self._builtin_errors.append({"plugin_id": plugin_id, "error": error or ""})
                log_buffer.append(plugin_id, "error", f"内置插件注册失败：{error}")
                hooks.unregister_plugin(plugin_id)
                continue
            self._loader.set(plugin_id, loader.READY)
            self._apis[plugin_id] = api
            # C2：页面动态数据源必须指向本插件已注册接口；找不到只降级该页面
            self._apply_page_source_guard(plugin_id, api, self._builtin_errors)
            # C6：bundle 文件必须存在；缺失只降级该页面（不拖垮插件）
            self._apply_c6_bundle_guard(plugin_id, api, self._builtin_errors)
            self._collect_ai_warnings(plugin_id, api)
            self._collect_material_warnings(plugin_id, api)
            if api.tools.tools:
                self._builtin_tools.append(api.tools)
            logger.info(
                "内置插件已加载：%s（%d 个工具、%d 个接口）",
                plugin_id,
                len(api.tools.tools),
                len(api.routes),
            )

    def _load_external(self) -> None:
        """扫描外部插件：先发现，再按依赖拓扑加载（P1 加载队列）。

        顺序很重要：依赖方先加载会拿不到依赖的能力，而且不会报错（静默降级），
        所以先解析依赖图再逐个加载；失败/依赖缺失只影响该插件及其依赖方。

        开头先做**官方插件预装**：把 ``backend/official_plugins/<id>/`` 复制到
        ``storage/plugins/<id>/`` 并写服务端官方台账（幂等；已存在不覆盖；失败只
        warning 不阻断）。之后官方插件和普通外部插件走完全同一条加载/信任/启停链路。
        """
        from ..core.zhixu_client import _current_platform
        from .builtin import BUILTIN_PLUGINS

        try:
            preinstall_report = external.preinstall_official_plugins()
        except Exception:  # noqa: BLE001 - 预装失败绝不能拖垮启动
            preinstall_report = {}
            logger.warning("官方插件预装失败，跳过", exc_info=True)
        for item in (preinstall_report or {}).get("errors") or []:
            # 预装失败要能在设置页/排查接口看到（复制失败不阻断，但也不能静默）
            self._external_errors.append(
                {
                    "plugin_id": str(item.get("plugin_id") or "*"),
                    "error": f"官方插件预装失败：{item.get('error') or '未知错误'}",
                }
            )

        self._external_found = {}
        self._external_trust = {}
        self._external_active = set()
        builtin_ids = set(BUILTIN_PLUGINS)
        platform = _current_platform()
        pending: dict[str, external.ExternalPlugin] = {}

        # ---- 第一阶段：发现 + 资格检查（不加载） ----
        for pkg in external.iter_external(self._external_errors):
            plugin_id = pkg.plugin_id
            if plugin_id in self._external_found:
                self._external_errors.append(
                    {"plugin_id": plugin_id, "error": "同一个 id 出现多次，只加载第一个", "path": str(pkg.path)}
                )
                continue
            self._external_found[plugin_id] = pkg

            if plugin_id in builtin_ids:
                self._external_errors.append(
                    {
                        "plugin_id": plugin_id,
                        "error": "与内置插件同 id，已跳过外部版本（先卸掉内置那份）",
                        "path": str(pkg.path),
                    }
                )
                self._loader.set(plugin_id, loader.BLOCKED, reason="与内置插件同 id")
                continue

            # 信任依据先算出来，停用的插件也要能在 status 里看到它为什么不可信
            trusted, basis = external.trust_of(pkg)
            self._external_trust[plugin_id] = basis
            if not _external_enabled(plugin_id):
                logger.info("外部插件 %s 已禁用（plugins.external.%s: false）", plugin_id, plugin_id)
                self._loader.set(plugin_id, loader.BLOCKED, reason="已禁用")
                continue
            if not trusted:
                self._external_errors.append(
                    {
                        "plugin_id": plugin_id,
                        "error": (
                            "插件未签名、也没有 sha256 校验记录，已跳过；"
                            "确认可信后把 config.yml 的 plugins.allow_unsigned 设为 true，"
                            "或通过安装接口安装"
                        ),
                        "path": str(pkg.path),
                    }
                )
                self._loader.set(plugin_id, loader.BLOCKED, reason="未签名且无校验记录")
                continue

            declared = pkg.manifest.get("platforms")
            if declared and platform not in declared:
                self._external_errors.append(
                    {
                        "plugin_id": plugin_id,
                        "error": f"不支持当前平台 {platform}（声明：{', '.join(declared)}）",
                        "path": str(pkg.path),
                    }
                )
                self._loader.set(plugin_id, loader.BLOCKED, reason=f"不支持当前平台 {platform}")
                continue

            pending[plugin_id] = pkg

        # ---- 第二阶段：依赖拓扑排序（缺失/版本不符/环 → blocked） ----
        manifests = {pid: pkg.manifest for pid, pkg in pending.items()}
        versions = {pid: pkg.version for pid, pkg in pending.items()}
        # 内置插件已经在运行，外部插件可以直接依赖它们（否则会误判「缺少依赖」）
        builtin_known = {
            bid: str(meta.get("version") or "1.0.0")
            for bid, meta, _fn in iter_builtin()
            if _builtin_enabled(bid, meta)
        }
        order, blocked = loader.resolve_order(manifests, versions=versions, known=builtin_known)
        self._loader.mark_blocked(blocked)
        for pid, reason in blocked.items():
            logger.warning("外部插件 %s 依赖不满足：%s", pid, reason)
            self._external_errors.append(
                {"plugin_id": pid, "error": reason, "path": str(pending[pid].path)}
            )
            log_buffer.append(pid, "error", f"依赖不满足：{reason}")

        # ---- 第三阶段：按序加载（失败只影响自己与依赖方） ----
        # unavailable：静态 blocked + 运行期 failed。加载每个插件前先看它的硬依赖，
        # 命中就跳过（不加载），避免「依赖已经挂了，依赖方还带着空依赖跑」。
        unavailable: set[str] = set(blocked)
        for plugin_id in order:
            pkg = pending[plugin_id]
            reason = _blocked_by_unavailable(pkg, unavailable)
            if reason:
                self._loader.set(plugin_id, loader.BLOCKED, reason=reason)
                self._external_errors.append(
                    {"plugin_id": plugin_id, "error": reason, "path": str(pkg.path)}
                )
                log_buffer.append(plugin_id, "error", reason)
                unavailable.add(plugin_id)
                continue
            # 幂等：先清钩子 + 清模块，reload 时不会叠加、也不会拿到旧代码
            hooks.unregister_plugin(plugin_id)
            external.unload_plugin_modules(plugin_id)

            # 信任分层（E3）：内置 / official / verified 仍进程内；explicit /
            # allow_unsigned（不可信）走子进程。子进程里的插件代码不在宿主进程执行，
            # 注册元数据回传后由宿主**真 PluginAPI** 再走一遍权限/信任门。
            trust_basis = self._external_trust.get(plugin_id, "")
            api = self._build_external_api(plugin_id, pkg, trust_basis)
            if sandbox.should_isolate(trust_basis):
                ok, error, meta = self._register_sandboxed(plugin_id, pkg, api, trust_basis)
            else:
                ok, error, meta = self._register_in_process(plugin_id, pkg, api)

            if not ok:
                api.close()
                sandbox.manager.stop(plugin_id)
                self._external_errors.append(
                    {"plugin_id": plugin_id, "error": error or "", "path": str(pkg.path)}
                )
                log_buffer.append(plugin_id, "error", error or "")
                self._loader.set(plugin_id, loader.FAILED, error=error or "")
                logger.warning("外部插件 %s 加载失败：%s", plugin_id, error)
                hooks.unregister_plugin(plugin_id)
                external.unload_plugin_modules(plugin_id)
                # 依赖它的插件在轮到时会因为 unavailable 被 blocked（见循环开头）
                unavailable.add(plugin_id)
                continue

            self._finish_external_loaded(plugin_id, pkg, api, meta or {})

    # ---- 外部插件加载（进程内 / 沙箱）----

    def _build_external_api(self, plugin_id: str, pkg, trust_basis: str) -> PluginAPI:
        """外部插件只拿到自己声明的权限；official 由服务端签发，不信任包内声明。

        host_trusted / c6_trusted：与信任依据绑定（verified/official 才有），沙箱
        不会放宽这两个门——注册元数据回传后宿主仍按同一套规则过滤。
        """
        trusted = trust_basis in _host_trust_bases()
        api = PluginAPI(
            plugin_id,
            permissions=list(pkg.manifest.get("permissions") or []),
            official=False,
            host_trusted=trusted,
            trust_basis=trust_basis,
            c6_trusted=trusted,
        )
        # 把「用户填的配置 + 清单默认值」注入，插件在 register() 里读 api.config
        try:
            api.set_config(
                external.resolved_config(pkg.manifest, external.read_config(plugin_id))
            )
        except Exception:  # 配置坏了也不该让插件加载失败
            logger.warning("插件 %s 配置读取失败，按默认值", plugin_id, exc_info=True)
        return api

    def _register_in_process(self, plugin_id: str, pkg, api: PluginAPI):
        """可信插件：宿主进程内 import + register（原有行为不变）。"""
        try:
            meta, register = external.load_plugin(pkg)
        except Exception as exc:
            logger.warning("外部插件 %s 加载失败", plugin_id, exc_info=True)
            return False, f"加载失败：{exc}", {}
        ok, error = self._loader.load(plugin_id, lambda: register(api))
        if not ok:
            return False, f"register(api) 失败：{error}", {}
        return True, None, meta or {}

    def _register_sandboxed(
        self, plugin_id: str, pkg, api: PluginAPI, trust_basis: str
    ):
        """不可信插件：起子进程加载，注册元数据用宿主真 API 复核。

        沙箱起不来（打包 exe / Android / 无解释器）时 **fail-closed**：返回失败、
        插件标 failed，绝不偷偷回退到宿主进程内执行。
        """
        self._loader.set(plugin_id, loader.LOADING)
        started = time.monotonic()
        try:
            client = sandbox.manager.start(
                plugin_id,
                plugin_dir=pkg.path,
                entry=str(pkg.manifest.get("entry") or ""),
                config=api.config,
                permissions=api.permissions,
                trust_basis=trust_basis,
                on_failure=lambda reason: self._on_sandbox_failure(plugin_id, reason),
                on_registration_error=lambda message: self._on_sandbox_registration_error(
                    plugin_id, message
                ),
            )
            metadata = client.metadata
            sandbox.apply_registration(api, client, metadata)
        except sandbox.SandboxError as exc:
            sandbox.manager.stop(plugin_id)
            return False, f"沙箱隔离加载失败：{exc}", {}
        except Exception as exc:  # noqa: BLE001 - 注册元数据被宿主门拒绝等
            sandbox.manager.stop(plugin_id)
            logger.warning("不可信插件 %s 沙箱注册失败", plugin_id, exc_info=True)
            return False, f"沙箱插件注册失败：{exc}", {}
        duration = int((time.monotonic() - started) * 1000)
        self._loader.set(plugin_id, loader.LOADED, duration_ms=duration)
        meta = metadata.get("plugin") if isinstance(metadata, dict) else {}
        return True, None, meta if isinstance(meta, dict) else {}

    def _finish_external_loaded(self, plugin_id: str, pkg, api: PluginAPI, meta: dict) -> None:
        """加载成功后的公共收尾：收集降级 warning、守卫、工具表、状态与日志。"""
        self._apis[plugin_id] = api
        self._external_active.add(plugin_id)
        self._collect_host_ui_warnings(plugin_id, api)
        self._collect_c6_warnings(plugin_id, api)
        # C2：页面动态数据源必须指向本插件已注册接口；找不到只降级该页面
        self._apply_page_source_guard(plugin_id, api, self._external_errors)
        # C6：bundle 文件必须存在；缺失只降级该页面（不拖垮插件）
        self._apply_c6_bundle_guard(plugin_id, api, self._external_errors)
        self._collect_ai_warnings(plugin_id, api)
        self._collect_material_warnings(plugin_id, api)
        self._loader.set(plugin_id, loader.READY)
        if api.tools.tools:
            self._external_tools.append(api.tools)
        # 清单里的 description 是可选的，插件自己的 PLUGIN 元信息兜底
        if not pkg.manifest.get("description") and meta.get("description"):
            pkg.manifest["description"] = str(meta["description"])
        isolation = sandbox.manager.info(plugin_id)
        suffix = f"，沙箱子进程 pid={isolation.get('pid')}" if isolation else ""
        log_buffer.append(
            plugin_id,
            "info",
            f"已加载 v{pkg.version}（信任依据 {self._external_trust.get(plugin_id, '')}{suffix}）",
        )
        logger.info(
            "外部插件已加载：%s v%s（%d 个工具、%d 个接口，信任依据 %s%s）",
            plugin_id,
            pkg.version,
            len(api.tools.tools),
            len(api.routes),
            self._external_trust.get(plugin_id, ""),
            suffix,
        )

    def _on_sandbox_failure(self, plugin_id: str, reason: str) -> None:
        """子进程崩溃/超时：只把该插件标 failed，其它插件不受影响。"""
        message = f"沙箱子进程失败：{reason}"
        self._loader.set(plugin_id, loader.FAILED, error=message)
        self._external_errors.append({"plugin_id": plugin_id, "error": message})
        log_buffer.append(plugin_id, "error", message)
        logger.error("插件 %s %s", plugin_id, message)

    def _on_sandbox_registration_error(self, plugin_id: str, message: str) -> None:
        """沙箱插件延迟注册被宿主门拒绝（只记录/降级，不拖垮正在跑的插件）。"""
        self._external_errors.append({"plugin_id": plugin_id, "error": message})
        log_buffer.append(plugin_id, "warning", message)
        logger.warning("插件 %s %s", plugin_id, message)

    # ---- 宿主组件（C2 host）信任校验 ----

    def _host_ui_trusted(self, plugin_id: str, api: PluginAPI) -> bool:
        """内置插件恒可；外部插件看构造时注入的 ``api.host_trusted``（来源台账判定）。"""
        if api.official:
            return True
        return bool(api.host_trusted)

    def _collect_host_ui_warnings(self, plugin_id: str, api: PluginAPI) -> None:
        """注册阶段被丢弃的 host 页面原因收进全局错误列表（设置页/日志可观测）。"""
        for warning in api.host_ui_warnings:
            reason = f"{warning}（信任级别 {self._external_trust.get(plugin_id) or 'unknown'}）"
            self._external_errors.append({"plugin_id": plugin_id, "error": reason})
            log_buffer.append(plugin_id, "warning", reason)
            logger.warning("插件 %s %s", plugin_id, reason)

    # ---- C6 自定义界面（sandbox iframe）信任校验 / bundle 存在性 ----

    def _c6_trusted(self, plugin_id: str, api: PluginAPI) -> bool:
        """C6 的信任门：内置恒可；外部只看构造时注入的 ``api.c6_trusted``。"""
        if api.official:
            return True
        return bool(api.c6_trusted)

    def _collect_c6_warnings(self, plugin_id: str, api: PluginAPI) -> None:
        """注册阶段被 C6 信任门丢弃的页面原因收进全局错误列表（可观测）。"""
        for warning in api.c6_warnings:
            reason = f"{warning}（信任级别 {self._external_trust.get(plugin_id) or 'unknown'}）"
            self._external_errors.append({"plugin_id": plugin_id, "error": reason})
            log_buffer.append(plugin_id, "warning", reason)
            logger.warning("插件 %s %s", plugin_id, reason)

    def _apply_c6_bundle_guard(
        self, plugin_id: str, api: PluginAPI, errors: list[dict]
    ) -> list[str]:
        """**插件加载完成后**校验 C6 页面的 bundle 文件确实存在。

        与 C2 动态数据源守卫同样的策略：文件缺失 → **只降级该页面**（从
        ``api.pages`` 移除 + warning），插件本体和其它页面照常可用。读路径
        ``_visible_pages`` 还会再过滤一次，兜住加载完成后延迟注册/文件被删。

        顺序：必须在 ``api.page()`` 的信任门之后（不可信插件页面已被丢弃，
        这里只处理保留页面），并且不改变页面内容。
        """
        from . import c6 as c6_module
        from .pages import c6_bundle_entries

        if not api.pages:
            return []
        kept: list[dict] = []
        warnings: list[str] = []
        for page in api.pages:
            if (
                not isinstance(page, dict)
                or not isinstance(page.get("name"), str)
                or not isinstance(page.get("layout"), (dict, list))
            ):
                # 结构非法的页面交给别的守卫/读路径处理，这里只关心 C6 文件
                kept.append(page)
                continue
            missing = [
                bundle
                for bundle in c6_bundle_entries(page["layout"])
                if c6_module.resolve_static_file(plugin_id, bundle) is None
            ]
            if missing:
                detail = "、".join(missing)
                warning = (
                    f"页面 {page['name']} 的 C6 bundle 不存在（{detail}），已忽略该页面"
                )
                warnings.append(warning)
                errors.append({"plugin_id": plugin_id, "error": warning})
                log_buffer.append(plugin_id, "warning", warning)
                logger.warning("插件 %s %s", plugin_id, warning)
                continue
            kept.append(page)
        if len(kept) != len(api.pages):
            api.pages = kept
        return warnings

    def _warn_c6_degraded(
        self, plugin_id: str, api: PluginAPI, page_name: str, detail: str
    ) -> None:
        """读路径 C6 页面降级的可观测记录（去重；只记一次）。"""
        key = (plugin_id, page_name, f"c6:{detail}")
        if key in self._page_source_warnings:
            return
        self._page_source_warnings.add(key)
        warning = (
            f"页面 {page_name} 的 C6 bundle 不可用（{detail}），已在读路径降级"
        )
        target = self._builtin_errors if api.official else self._external_errors
        target.append({"plugin_id": plugin_id, "error": warning})
        log_buffer.append(plugin_id, "warning", warning)
        logger.warning("插件 %s %s", plugin_id, warning)

    def _c6_flag(self, plugin_id: str, api: Optional[PluginAPI]) -> bool:
        """设置页展示：该插件当前是否真有可用的 C6 页面。"""
        if api is None or not api.has_permission(UI_C6_PERMISSION):
            return False
        if not self._c6_trusted(plugin_id, api):
            return False
        from . import c6 as c6_module
        from .pages import c6_bundle_entries, layout_uses_c6

        for page in api.pages:
            if not isinstance(page, dict) or not isinstance(page.get("layout"), (dict, list)):
                continue
            if not layout_uses_c6(page["layout"]):
                continue
            bundles = c6_bundle_entries(page["layout"])
            if bundles and all(
                c6_module.resolve_static_file(plugin_id, bundle) is not None
                for bundle in bundles
            ):
                return True
        return False

    def c6_page_entry(self, plugin_id: str, page_name: str) -> Optional[dict]:
        """取一个可用 C6 页面的入口信息（c6.index 端点用）；不可用返回 None。

        必须同时满足：插件已加载、声明 ``ui_c6``、内置/verified/official、
        页面真实存在且声明了 C6、bundle 文件存在。
        """
        self._ensure_builtin()
        self._ensure_external()
        api = dict(self._apis).get(str(plugin_id or ""))
        if api is None or not api.has_permission(UI_C6_PERMISSION):
            return None
        if not self._c6_trusted(plugin_id, api):
            return None
        entry = self.page_entry(plugin_id, page_name)
        if entry is None:
            return None
        from . import c6 as c6_module
        from .pages import first_c6_bundle, first_c6_node

        node = first_c6_node(entry["layout"])
        bundle = first_c6_bundle(entry["layout"])
        if node is None or not bundle:
            return None
        if c6_module.resolve_static_file(plugin_id, bundle) is None:
            return None
        return {**entry, "bundle": bundle, "c6_node": node}

    def c6_static_allowed(self, plugin_id: str) -> bool:
        """静态资源请求的插件级门：插件仍加载、有 ``ui_c6`` 权限且可信。

        token 只证明「曾由可信插件页面签发」，插件停用/卸载后 token 也不能
        继续读文件（端点里先过这个门，再验 token）。
        """
        self._ensure_builtin()
        self._ensure_external()
        api = dict(self._apis).get(str(plugin_id or ""))
        if api is None or not api.has_permission(UI_C6_PERMISSION):
            return False
        return self._c6_trusted(plugin_id, api)

    def _visible_pages(self, plugin_id: str, api: PluginAPI) -> list[dict]:
        """读路径再滤一次 host 页面（P2-1：防延迟注册/其它写路径绕过注册期校验）。

        C2 动态数据源（list/stat 的 ``source.route``）与 C2 表单提交
        （``form.submit.route``）同样在这里**再校验一次**：
        页面可能在插件加载完成后被延迟注册（register 返回后的线程），那条路径不经过
        加载期守卫；这里按当前 ``api.routes`` 过滤，保证前端拿到的页面引用的接口
        一定存在（GET 只读接口 / POST 写接口都按 ``(route, method)`` 精确匹配）。

        P3-3：读路径降级**不再静默**——首次过滤时写一条 warning（registry errors +
        插件日志 + logger），用 ``_page_source_warnings`` 去重，避免每次
        ``status()``/``page_entries()`` 重复刷屏。畸形页面（非对象、缺 name/layout）
        也在读路径跳过并记警告，不能让插件直接改写 ``api.pages`` 把宿主接口打成 500。
        """
        from . import c6 as c6_module
        from .pages import (
            MAX_C6_NODES_PER_PAGE,
            c6_bundle_entries,
            count_c6_nodes,
            form_limits_problem,
            layout_uses_c6,
            layout_uses_host,
        )

        registered = self._registered_route_pairs(api)
        visible: list[dict] = []
        for page in api.pages:
            if (
                not isinstance(page, dict)
                or not isinstance(page.get("name"), str)
                or not isinstance(page.get("layout"), (dict, list))
            ):
                self._warn_page_source_degraded(
                    plugin_id, api, "<invalid>", "页面结构非法（缺少 name/对象/组件树）"
                )
                continue
            if not self._host_ui_trusted(plugin_id, api) and layout_uses_host(page["layout"]):
                continue
            # C2 表单：读路径再夹一次表单数/字段数（插件可在 register() 返回后直接
            # 改写 api.pages 塞上百个 form / 超 10 字段的 form，绕过注册期 build_page
            # 上限）；失败只降级该页 + warning。
            form_problem = form_limits_problem(page["layout"])
            if form_problem:
                self._warn_page_form_degraded(
                    plugin_id, api, page["name"], form_problem
                )
                continue
            # C6 页面：读路径再判一次信任（防延迟注册绕过注册期门）+ 文件存在性
            # （兜住加载完成后 bundle 被删/被替换）+ 单页节点数上限（插件可在
            # register() 返回后直接改写 api.pages 塞多个 c6，读路径必须再夹一次，
            # 否则前端会为一页建 N 个 iframe/token = 宿主 DoS）；失败只降级该页。
            if layout_uses_c6(page["layout"]):
                if not self._c6_trusted(plugin_id, api):
                    continue
                c6_count = count_c6_nodes(page["layout"])
                if c6_count > MAX_C6_NODES_PER_PAGE:
                    self._warn_c6_degraded(
                        plugin_id,
                        api,
                        page["name"],
                        f"C6 节点数 {c6_count} 超过每页上限 {MAX_C6_NODES_PER_PAGE}",
                    )
                    continue
                missing_bundles = [
                    bundle
                    for bundle in c6_bundle_entries(page["layout"])
                    if c6_module.resolve_static_file(plugin_id, bundle) is None
                ]
                if missing_bundles:
                    self._warn_c6_degraded(
                        plugin_id, api, page["name"], "、".join(missing_bundles)
                    )
                    continue
            missing = self._page_missing_sources(page, registered)
            if missing:
                detail = "、".join(
                    f"{entry['method']} {entry['route']}" for entry in missing
                )
                self._warn_page_source_degraded(plugin_id, api, page["name"], detail)
                continue
            visible.append(page)
        return visible

    # ---- C2 动态数据源（list/stat）路由存在性校验 ----

    def _warn_page_source_degraded(
        self, plugin_id: str, api: PluginAPI, page_name: str, detail: str
    ) -> None:
        """读路径页面降级的可观测记录（去重；只记一次）。

        覆盖两类页面引用：动态数据源（``list``/``stat`` 的 ``source.route``）与
        表单提交（``form.submit.route``）——它们都必须是本插件已注册的接口。
        """
        key = (plugin_id, page_name, detail)
        if key in self._page_source_warnings:
            return
        self._page_source_warnings.add(key)
        warning = (
            f"页面 {page_name} 引用的接口不可用（{detail}），已在读路径降级"
        )
        target = self._builtin_errors if api.official else self._external_errors
        target.append({"plugin_id": plugin_id, "error": warning})
        log_buffer.append(plugin_id, "warning", warning)
        logger.warning("插件 %s %s", plugin_id, warning)

    def _warn_page_form_degraded(
        self, plugin_id: str, api: PluginAPI, page_name: str, detail: str
    ) -> None:
        """读路径表单上限降级的可观测记录（去重；只记一次）。"""
        key = (plugin_id, page_name, f"form:{detail}")
        if key in self._page_source_warnings:
            return
        self._page_source_warnings.add(key)
        warning = f"页面 {page_name} 的表单超出上限（{detail}），已在读路径降级"
        target = self._builtin_errors if api.official else self._external_errors
        target.append({"plugin_id": plugin_id, "error": warning})
        log_buffer.append(plugin_id, "warning", warning)
        logger.warning("插件 %s %s", plugin_id, warning)

    @staticmethod
    def _registered_route_pairs(api: PluginAPI) -> set[tuple[str, str]]:
        """插件已注册路由的 ``(path, METHOD)`` 集合（``api.routes`` 快照）。

        route path 是**插件相对路径**（如 ``/words``），与页面 ``source.route`` /
        表单 ``submit.route`` 同一个坐标系；method 统一大写后比较。
        """
        return {
            (path, str(method).upper())
            for path, _handler, methods in api.routes
            for method in methods
        }

    @staticmethod
    def _page_missing_sources(
        page: dict, registered: set[tuple[str, str]]
    ) -> list[dict]:
        """页面引用的接口里找不到已注册路由的那些（空列表 = 全部存在）。

        两类引用都查：
        - 动态数据组件（``list`` 带 ``source`` / ``stat``）→ GET 只读接口；
        - 表单提交（``form.submit``）→ POST 写接口。
        """
        from .pages import dynamic_source_entries, submit_source_entries

        entries = [
            *dynamic_source_entries(page.get("layout")),
            *submit_source_entries(page.get("layout")),
        ]
        return [
            entry
            for entry in entries
            if (entry["route"], entry["method"]) not in registered
        ]

    def _apply_page_source_guard(
        self, plugin_id: str, api: PluginAPI, errors: list[dict]
    ) -> list[str]:
        """**插件加载完成后**校验页面动态数据源 / 表单提交：route 必须是本插件已注册的接口。

        为什么放在注册之后：``register()`` 里 ``api.page()`` 和 ``api.route()`` 的
        先后顺序不该影响结果（插件可以先声明页面再注册接口）。

        找不到 → **只降级该页面**（从 ``api.pages`` 移除 + warning），不拖垮整个
        插件——其余页面 / 路由 / 工具照常可用。错误进 registry 的 errors 列表和
        插件日志（设置页可观测）。读路径 ``_visible_pages`` 还会再过滤一次，兜住
        加载完成后延迟注册的页面。
        """
        if not api.pages:
            return []
        registered = self._registered_route_pairs(api)
        kept: list[dict] = []
        warnings: list[str] = []
        for page in api.pages:
            if (
                not isinstance(page, dict)
                or not isinstance(page.get("name"), str)
                or not isinstance(page.get("layout"), (dict, list))
            ):
                warning = "页面结构非法（缺少 name/对象/组件树），已忽略该页面"
                warnings.append(warning)
                errors.append({"plugin_id": plugin_id, "error": warning})
                log_buffer.append(plugin_id, "warning", warning)
                logger.warning("插件 %s %s", plugin_id, warning)
                continue
            missing = self._page_missing_sources(page, registered)
            if missing:
                detail = "、".join(
                    f"{entry['method']} {entry['route']}" for entry in missing
                )
                warning = (
                    f"页面 {page['name']} 引用了未注册的接口（{detail}），已忽略该页面"
                )
                warnings.append(warning)
                errors.append({"plugin_id": plugin_id, "error": warning})
                log_buffer.append(plugin_id, "warning", warning)
                logger.warning("插件 %s %s", plugin_id, warning)
                continue
            kept.append(page)
        if len(kept) != len(api.pages):
            api.pages = kept
        return warnings

    def _host_ui_flag(self, plugin_id: str, api: Optional[PluginAPI]) -> bool:
        """设置页展示：**真有可用的 host 页面**才是 True（内置 english 没页面 → False）。"""
        if api is None or not api.has_permission(HOST_UI_PERMISSION):
            return False
        if not self._host_ui_trusted(plugin_id, api):
            return False
        from .pages import layout_uses_host

        return any(layout_uses_host(page["layout"]) for page in api.pages)

    def host_ui_allowed(self, plugin_id: str, page: str | None = None) -> bool:
        """插件页面是否有资格注入 ``plugin_context``（chat 接口用，P1-2）。

        必须同时满足：
        1. 插件已加载 + 声明 ``host_ui`` 权限
        2. 内置或 trust=verified/official
        3. **该 page 真实存在，且组件树递归包含 host 组件**——不能只点名插件
        """
        self._ensure_builtin()
        self._ensure_external()
        if not page:
            return False
        api = dict(self._apis).get(plugin_id)
        if api is None or not api.has_permission(HOST_UI_PERMISSION):
            return False
        if not self._host_ui_trusted(plugin_id, api):
            return False
        entry = self.page_entry(plugin_id, page)
        if entry is None:
            return False
        from .pages import layout_uses_host

        return layout_uses_host(entry["layout"])

    # ---- P4 提示词槽位 / 技能（只读快照 + 信任门）----

    def _ai_trusted(self, plugin_id: str, api: Optional[PluginAPI]) -> bool:
        """提示词/技能的能力门：内置恒可；外部只认 verified/official。

        ``api`` 为 None（插件停用/卸载）一律不可用。与 ``host_ui`` 同一套信任依据，
        但读路径**再判一次**，不依赖注册期裁剪（防延迟注册/其它写路径绕过）。
        """
        if api is None:
            return False
        return api.ai_trusted

    def _collect_ai_warnings(self, plugin_id: str, api: PluginAPI) -> None:
        """注册期被 AI 信任策略丢弃的片段/技能原因收进全局错误列表（可观测）。"""
        if not api.ai_warnings:
            return
        basis = (
            "builtin"
            if api.official
            else (self._external_trust.get(plugin_id) or api.trust_basis or "unknown")
        )
        target = self._builtin_errors if api.official else self._external_errors
        for warning in api.ai_warnings:
            reason = f"{warning}（信任级别 {basis}）"
            target.append({"plugin_id": plugin_id, "error": reason})
            log_buffer.append(plugin_id, "warning", reason)
            logger.warning("插件 %s %s", plugin_id, reason)

    def _visible_prompt_fragments(
        self, plugin_id: str, api: Optional[PluginAPI], target: Optional[str] = None
    ) -> list[dict]:
        """读路径过滤：信任不足的插件一条片段都不暴露（防绕过注册期丢弃）。"""
        if not self._ai_trusted(plugin_id, api):
            return []
        fragments = list(api.prompt_fragments)  # type: ignore[union-attr]
        if target is not None:
            fragments = [item for item in fragments if item["target"] == target]
        return fragments

    def _visible_skills(self, plugin_id: str, api: Optional[PluginAPI]) -> list[dict]:
        if not self._ai_trusted(plugin_id, api):
            return []
        return list(api.skills)  # type: ignore[union-attr]

    # ---- 资料类型流水线（领域表 / 处理钩子：只读快照 + 派发）----

    def _collect_material_warnings(self, plugin_id: str, api: PluginAPI) -> None:
        """注册阶段被资料类型信任门丢弃的类型/钩子原因收进全局错误列表（可观测）。"""
        if not api.material_warnings:
            return
        basis = (
            "builtin"
            if api.official
            else (self._external_trust.get(plugin_id) or api.trust_basis or "unknown")
        )
        target = self._builtin_errors if api.official else self._external_errors
        for warning in api.material_warnings:
            reason = f"{warning}（信任级别 {basis}）"
            target.append({"plugin_id": plugin_id, "error": reason})
            log_buffer.append(plugin_id, "warning", reason)
            logger.warning("插件 %s %s", plugin_id, reason)

    def material_kind_entries(self) -> list[dict]:
        """所有启用插件的资料类型**只读快照**（分类提示词 / status / 业务接口用）。

        插件跟着启停：停用/卸载后 ``_apis`` 里没有它，类型立即不参与分类
        （不需要等缓存过期，也没有单独的注册表要清）。顺序稳定
        ``(priority, plugin_id, 注册顺序)``，见 ``material_kinds.collect``。

        读路径**再判一次**插件未关闭（``api.closed``），防 reload/卸载窗口里
        旧句柄还在内存中被读到。
        """
        self._ensure_builtin()
        self._ensure_external()
        apis = dict(self._apis)
        external_found = dict(self._external_found)
        return material_kinds.collect(
            apis, plugin_name=lambda pid: self._plugin_name(pid, external_found)
        )

    def material_handler_for(self, kind_id: str) -> Optional[dict]:
        """按类型 id 取**当前可派发**的 handler（停用插件/无 handler 返回 None）。

        返回 ``{"kind": entry, "plugin_id", "handler", "plugin_api"}``；调用方
        （``services/material_pipeline.py``）拿它构造 ctx 并执行。``plugin_api``
        给 ``ctx`` 用：插件在 handler 运行期间被停用/卸载（``api.close()``）后，
        ``ctx.llm`` / ``ctx.log`` 立即拒绝（review P2-6）。

        这里是唯一的「按目标过滤」点：类型必须仍然在启用插件上注册、插件未关闭、
        handler 可调用；只有 handler 没有类型的孤儿钩子不会被执行。
        """
        clean = str(kind_id or "").strip()
        if not clean:
            return None
        entry = material_kinds.find(self.material_kind_entries(), clean)
        if entry is None:
            return None
        plugin_id = entry["plugin_id"]
        api = dict(self._apis).get(plugin_id)
        if api is None or api.closed:
            return None
        handler = api.material_handlers.get(clean)
        if not callable(handler):
            return None
        return {
            "kind": entry,
            "plugin_id": plugin_id,
            "handler": handler,
            "plugin_api": api,
        }

    def record_plugin_error(self, plugin_id: str, message: str) -> None:
        """把「运行期」插件错误写进 registry errors + 插件日志（**有上限、去重**）。

        资料流水线的 handler 异常/超时走这里：只影响该次处理，不影响资料入库，
        也不影响其它插件。为避免「每篇失败资料一条 error」无限增长（review P2-3）：

        - 相同 ``(plugin_id, 错误前缀)`` 只留第一条（后续次数在插件日志里可见）；
        - 运行期错误独立列表，最多 :data:`_MAX_RUNTIME_ERRORS` 条（FIFO 淘汰）；
        - 插件日志仍逐次记录（日志本身是 500 行环形缓冲）。
        """
        plugin_id = str(plugin_id or "").strip()
        if not plugin_id:
            return
        text = str(message)
        prefix = text[:120]
        key = (plugin_id, prefix)
        with self._runtime_errors_lock:
            count = self._runtime_error_counts.get(key, 0) + 1
            if len(self._runtime_error_counts) >= _MAX_RUNTIME_ERROR_KEYS and key not in self._runtime_error_counts:
                # 键容量到顶：清掉最老的（dict 插入序），防止内存无界
                try:
                    self._runtime_error_counts.pop(next(iter(self._runtime_error_counts)))
                except StopIteration:  # pragma: no cover - 理论上不会
                    pass
            self._runtime_error_counts[key] = count
            if count == 1:
                self._runtime_errors.append({"plugin_id": plugin_id, "error": text})
                if len(self._runtime_errors) > _MAX_RUNTIME_ERRORS:
                    self._runtime_errors.pop(0)
        try:
            log_buffer.append(plugin_id, "error", text)
        except Exception:  # noqa: BLE001 - 记日志失败不能影响处理
            pass
        logger.warning("插件 %s %s", plugin_id, text)

    def prompt_fragment_entries(self, target: Optional[str] = None) -> list[dict]:
        """所有启用插件的提示词片段（**只读快照**，防 reload 竞态）。

        顺序稳定：``(slot, plugin_id, 注册顺序)``（``compose_system_prompt`` 再排一次，
        这里按 plugin_id 排序是给排查接口的稳定展示）。

        P4-6：同一 target 的片段总字节超过 ``MAX_TARGET_FRAGMENT_BYTES`` 时按顺序截断
        （尾部丢弃并记 warning），避免多个插件叠加把 system prompt 吃光。
        """
        self._ensure_builtin()
        self._ensure_external()
        apis = dict(self._apis)
        external_found = dict(self._external_found)
        candidates: list[dict] = []
        for plugin_id in sorted(apis):
            api = apis[plugin_id]
            fragments = self._visible_prompt_fragments(plugin_id, api, target)
            if not fragments:
                continue
            plugin_name = self._plugin_name(plugin_id, external_found)
            for index, fragment in enumerate(fragments):
                candidates.append(
                    {
                        "plugin_id": plugin_id,
                        "plugin_name": plugin_name,
                        "target": fragment["target"],
                        "slot": fragment["slot"],
                        "mode": fragment["mode"],
                        "text": fragment["text"],
                        "index": index,
                        "bytes": len(fragment["text"].encode("utf-8", errors="replace")),
                        "builtin": bool(api.official),
                        "official": bool(api.official or api.trust_basis == "official"),
                    }
                )
        candidates.sort(
            key=lambda item: (
                prompt_fragments.PROMPT_SLOTS.index(item["slot"]),
                item["plugin_id"],
                item["index"],
            )
        )
        entries: list[dict] = []
        total = 0
        truncated = 0
        for entry in candidates:
            if total + entry["bytes"] > prompt_fragments.MAX_TARGET_FRAGMENT_BYTES:
                truncated += 1
                continue
            total += entry["bytes"]
            entries.append(entry)
        if truncated:
            logger.warning(
                "插件提示词片段超过单 target %d 字节预算，已截断 %d 条",
                prompt_fragments.MAX_TARGET_FRAGMENT_BYTES,
                truncated,
            )
        return entries

    def skill_entries(self) -> list[dict]:
        """所有启用插件声明的技能**摘要**（公开只读；不含 instruction，防泄漏给前端）。"""
        self._ensure_builtin()
        self._ensure_external()
        apis = dict(self._apis)
        external_found = dict(self._external_found)
        entries: list[dict] = []
        for plugin_id in sorted(apis):
            skills_list = self._visible_skills(plugin_id, apis[plugin_id])
            if not skills_list:
                continue
            plugin_name = self._plugin_name(plugin_id, external_found)
            for skill in skills_list:
                entries.append(
                    {
                        "plugin_id": plugin_id,
                        "plugin_name": plugin_name,
                        "name": skill["name"],
                        "description": skill["description"],
                        "icon": skill.get("icon"),
                    }
                )
        return entries

    def resolve_skill_selections(self, raw: Any) -> list[dict]:
        """校验聊天请求里的 ``skills`` 选择并解析成技能定义（交给注入层）。

        规则（P4）：
        - 结构：对象 ``{plugin_id, name}``，扁平；**最多 3 个**、不允许重复选择
        - 插件必须**已加载**、技能必须**真实存在**、插件信任级别必须是
          内置 / verified / official
        - 结构/数量问题 → 400 ``PLUGIN_SKILL_INVALID``；
          插件未加载 / 技能不存在 / 信任不足 → 403 ``PLUGIN_SKILL_DENIED``
          （与 plugin_context 的 403 语义一致：不能只点名就去改 system prompt）
        """
        from ..core.errors import AppError

        if not raw:
            return []
        if not isinstance(raw, list):
            raise AppError(
                "聊天请求的 skills 必须是数组",
                status_code=400,
                code="PLUGIN_SKILL_INVALID",
            )
        if len(raw) > plugin_skills.MAX_SKILLS_PER_REQUEST:
            raise AppError(
                f"一轮最多选择 {plugin_skills.MAX_SKILLS_PER_REQUEST} 个技能"
                f"（当前 {len(raw)}）",
                status_code=400,
                code="PLUGIN_SKILL_INVALID",
            )
        # 先做结构校验（不依赖加载状态），再对快照做存在性/信任校验
        selections: list[tuple[str, str]] = []
        seen: set[tuple[str, str]] = set()
        for item in raw:
            if not isinstance(item, dict):
                raise AppError(
                    "skills 的每一项必须是 {plugin_id, name} 对象",
                    status_code=400,
                    code="PLUGIN_SKILL_INVALID",
                )
            unknown = set(item) - {"plugin_id", "name"}
            if unknown:
                raise AppError(
                    f"skills 含未知字段 {sorted(unknown)}（只允许 plugin_id/name）",
                    status_code=400,
                    code="PLUGIN_SKILL_INVALID",
                )
            plugin_id = item.get("plugin_id")
            if not isinstance(plugin_id, str) or not plugin_skills.PLUGIN_ID_RE.match(plugin_id):
                raise AppError(
                    "skills[].plugin_id 必须是小写字母/数字/_/- 组成的插件 id，最长 64",
                    status_code=400,
                    code="PLUGIN_SKILL_INVALID",
                )
            name = plugin_skills.validate_selection_name(item.get("name"))
            key = (plugin_id, name)
            if key in seen:
                raise AppError(
                    f"技能 {plugin_id}/{name} 重复选择",
                    status_code=400,
                    code="PLUGIN_SKILL_INVALID",
                )
            seen.add(key)
            selections.append(key)

        self._ensure_builtin()
        self._ensure_external()
        apis = dict(self._apis)
        external_found = dict(self._external_found)
        resolved: list[dict] = []
        for plugin_id, name in selections:
            api = apis.get(plugin_id)
            if api is None:
                raise AppError(
                    f"插件 {plugin_id} 未加载或未启用，不能使用它的技能",
                    status_code=403,
                    code="PLUGIN_SKILL_DENIED",
                )
            if not self._ai_trusted(plugin_id, api):
                raise AppError(
                    f"插件 {plugin_id} 信任级别不足，不能使用它的技能（需要内置或 verified/official）",
                    status_code=403,
                    code="PLUGIN_SKILL_DENIED",
                )
            skill = next((item for item in api.skills if item["name"] == name), None)
            if skill is None:
                raise AppError(
                    f"插件 {plugin_id} 没有名为 {name!r} 的技能",
                    status_code=403,
                    code="PLUGIN_SKILL_DENIED",
                )
            resolved.append(
                {
                    **skill,
                    "plugin_id": plugin_id,
                    "plugin_name": self._plugin_name(plugin_id, external_found),
                }
            )
        # P4-6：一轮选中的技能 instruction 合计限额（防 3 × 4KB 把 system prompt 吃光）
        instruction_bytes = plugin_skills.skill_injection_bytes(resolved)
        if instruction_bytes > plugin_skills.MAX_SKILLS_INJECTION_BYTES:
            raise AppError(
                f"选中技能的注入内容合计 {instruction_bytes} 字节，"
                f"超过 {plugin_skills.MAX_SKILLS_INJECTION_BYTES} 字节上限；请少选几个技能",
                status_code=400,
                code="PLUGIN_SKILL_INVALID",
            )
        return resolved

    def compose_chat_system_prompt(
        self,
        base_prompt: str,
        *,
        persona: str = "normal",
        skills: Optional[list[dict]] = None,
        plugin_context: Optional[dict] = None,
    ) -> str:
        """把片段 / 技能 / 页面上下文**一次组装**进本轮 system prompt（P4-4）。

        - 片段：``prompt_fragment_entries("chat")`` 快照 + 人设过滤（P4-10）；
        - 技能：只在 ``persona == "normal"`` 时注入（危机/引导不叠加技能说明）；
        - plugin_context：P3 的页面上下文块（数据），三种人设都可带；
        - 总注入预算在 ``prompt_fragments.compose_system_prompt`` 内统一裁剪（P4-6）。

        返回的字符串由 ``create_agent(system_prompt=...)`` **一次性**设置；
        调用方**不要**再对已创建的 agent 反复 get/set system prompt。
        """
        from . import host_ui

        entries = self.prompt_fragment_entries("chat")
        extra_blocks: list[str] = []
        if persona == "normal" and skills:
            extra_blocks.extend(plugin_skills.compose_skill_blocks(skills))
        context_block = host_ui.format_plugin_context_block(plugin_context or {})
        if context_block:
            extra_blocks.append(context_block)
        if not entries and not extra_blocks:
            return base_prompt
        warnings: list[str] = []
        composed = prompt_fragments.compose_system_prompt(
            base_prompt,
            entries,
            persona=persona,
            extra_blocks=extra_blocks,
            warnings=warnings,
        )
        for warning in warnings:
            logger.warning("插件提示词注入：%s", warning)
        return composed

    def _load_mcp(self) -> None:
        servers = [s for s in _mcp_server_configs() if s.get("enabled", True) is not False]
        if not servers:
            return
        try:
            from tina.mcp.client import MCPClient
        except ImportError:
            self._mcp_errors.append(
                {"server_id": "*", "error": "未安装 mcp 依赖，请 pip install mcp"}
            )
            return

        client = MCPClient()
        connected = 0
        for item in servers:
            server_id = str(item.get("id") or "").strip()
            transport = str(item.get("type") or "stdio").strip().lower()
            try:
                ok = client.add_server(
                    server_id,
                    type=transport,
                    command=item.get("command"),
                    args=item.get("args"),
                    env=item.get("env"),
                    url=item.get("url"),
                    headers=item.get("headers"),
                    max_retries=int(item.get("max_retries") or 1),
                    timeout=int(item.get("timeout") or _DEFAULT_TIMEOUT),
                )
            except Exception as exc:
                logger.warning("MCP server %s 启动失败：%s", server_id, exc)
                self._mcp_errors.append({"server_id": server_id, "error": str(exc)})
                continue
            if ok:
                connected += 1
            else:
                self._mcp_errors.append(
                    {"server_id": server_id, "error": f"连接失败（{transport}）"}
                )

        self._client = client
        if connected:
            try:
                self._mcp_tools = client.to_tina_tools()
                logger.info(
                    "MCP 插件已加载：%d 个 server，%d 个工具",
                    connected,
                    len(self._mcp_tools.tools),
                )
            except Exception as exc:
                logger.warning("MCP 工具转换失败：%s", exc)
                self._mcp_errors.append({"server_id": "*", "error": str(exc)})
                self._mcp_tools = None

    def warmup_async(self) -> None:
        """启动时后台预热，避免第一次对话卡在连接上。"""

        def _run() -> None:
            try:
                self._ensure_loaded()
            except Exception:  # pragma: no cover
                logger.warning("插件预热失败", exc_info=True)

        threading.Thread(target=_run, name="plugin-warmup", daemon=True).start()

    # ---- 供 Agent / 主流程使用 ----

    def tools(self) -> Optional[list[Tools]]:
        """插件工具包列表；没有任何插件工具时返回 None。"""
        self._ensure_loaded()
        out: list[Tools] = [*self._builtin_tools, *self._external_tools]
        # skill 只有 ``use_skill`` 一个工具，而且只在真有 skill 时才装（省 schema）
        skill_tools = skills.skill_registry.tools()
        if skill_tools is not None:
            out.append(skill_tools)
        if self._mcp_tools is not None and self._mcp_tools.tools:
            out.append(self._mcp_tools)
        return out or None

    def mcp_client(self) -> Optional[Any]:
        """执行 MCP 工具必须用同一个 client 实例（按工具名反查 server）。"""
        self._ensure_loaded()
        return self._client if self._mcp_tools is not None else None

    def mount_routes(self, app) -> None:
        """把插件注册的接口挂到 FastAPI app 上。

        必须在 app 创建后、开始服务前调用（见 ``main.py``）。
        插件接口走 ``/api/v1/plugins/<plugin_id><path>``。

        这里只同步加载内置 + 外部插件（纯 Python 注册，毫秒级）——MCP 要起子进程/建连接，
        交给 ``warmup_async()`` 在后台做，不能拖慢启动。

        记下 app 与插入位置，之后 ``reload()`` 才能把插件路由整体摘掉重挂
        （停用插件 → 路由消失，装完插件 → 路由立刻可用，都不用重启）。
        """
        self._ensure_builtin()
        self._ensure_external()
        self._app = app
        if self._route_insert_index is None:
            # 插在当前位置，保证在 SPA 兜底路由之前（否则 /api/v1/plugins/** 会被兜底吃掉）
            self._route_insert_index = len(app.router.routes)
        self._sync_routes()

    def _sync_routes(self) -> None:
        """摘掉上一轮挂的插件路由，按当前 ``_apis`` 重新挂。"""
        app = self._app
        if app is None:
            return
        routes = app.router.routes
        for route in self._mounted_routes:
            try:
                routes.remove(route)
            except ValueError:  # pragma: no cover - 已被别人摘掉
                pass
        self._mounted_routes = []

        from fastapi import APIRouter

        index = self._route_insert_index if self._route_insert_index is not None else len(routes)
        mounted: list[Any] = []
        # 宿主只读 UI 接口（C2 页面 / 扩展槽）先挂，和插件自己的路由分开命名空间：
        # /api/v1/plugins-ui/...。挂在这里而不是 main.py，是因为 registry 已经负责
        # 「reload 后整体重挂」，主程序不用再为一个新模块改挂载顺序。
        from ..api.plugin_ui import router as plugin_ui_router

        for route in plugin_ui_router.routes:
            routes.insert(index, route)
            index += 1
            mounted.append(route)
        for plugin_id, api in list(self._apis.items()):
            if not api.routes:
                continue
            router = APIRouter(prefix=f"/api/v1/plugins/{plugin_id}", tags=[f"plugin:{plugin_id}"])
            for path, handler, methods in api.routes:
                router.add_api_route(path, handler, methods=list(methods))
            for route in router.routes:
                routes.insert(index, route)
                index += 1
                mounted.append(route)
            logger.info("插件 %s 已挂载 %d 个接口", plugin_id, len(api.routes))
        self._mounted_routes = mounted
        # /docs 的 schema 有缓存，清掉才看得到新挂/摘掉的接口
        app.openapi_schema = None

    def prompt_section(self) -> str:
        """给系统提示词用的插件段落；没有插件时返回空串。

        段落顺序固定：插件能力（**按 plugin_id 排序**，P3-11：新装插件不改变
        系统提示词前缀，prompt 缓存稳定）→ skill 摘要 → MCP 工具。
        插件能力段落里的 ``api.prompt_section`` 文本已在注册期过权限 + 信任门
        （P4-2），这里只负责拼接。
        """
        self._ensure_loaded()
        parts: list[str] = []
        for plugin_id in sorted(self._apis):
            block = self._apis[plugin_id].prompt_block()
            if block:
                parts.append(block)

        # skill 只注入摘要（name/description/when_to_use），正文靠 use_skill 按需取
        skill_block = skills.skill_registry.prompt_section()
        if skill_block:
            parts.append(skill_block)

        if self._mcp_tools is not None and self._mcp_tools.tools:
            lines = []
            for tool in self._mcp_tools.tools:
                desc = (tool.description or "").replace("\n", " ").strip()
                lines.append(f"- `{tool.name}`：{desc}")
            parts.append(
                "## 插件工具（外部 MCP，用户自己装的）\n"
                "这些是用户通过插件接进来的外部能力。需要用到对应数据时才调，"
                "拿不到就直说，不要编造结果。\n" + "\n".join(lines) + "\n"
            )

        return "\n".join(parts)

    # ---- C2 页面 / 扩展槽（只读给前端）----

    def _plugin_name(self, plugin_id: str, external_found: Optional[dict] = None) -> str:
        """插件的展示名；内置的读元信息，外部的读清单，都没有就回落到 id。"""
        found = self._external_found if external_found is None else external_found
        pkg = found.get(plugin_id)
        if pkg is not None:
            return str(pkg.manifest.get("name") or plugin_id)
        for pid, meta, _fn in iter_builtin():
            if pid == plugin_id:
                return str(meta.get("name") or plugin_id)
        return plugin_id

    def _api_source(self, plugin_id: str, external_active: Optional[set[str]] = None) -> str:
        active = self._external_active if external_active is None else external_active
        return "external" if plugin_id in active else "builtin"

    def page_entries(self) -> list[dict]:
        """所有启用插件的 C2 页面（含组件树）；前端页面宿主用。

        只同步加载内置 + 外部插件（毫秒级），MCP 与页面无关。

        读路径并发安全（P2-2）：先对 ``_apis`` / ``_external_found`` 做快照再遍历，
        否则 ``reload()`` 把 ``_apis`` 换成空 dict 的瞬间会 ``KeyError`` → 偶发 500。
        同时再按信任过滤一次 host 页面（P2-1），不依赖加载期裁剪。
        """
        self._ensure_builtin()
        self._ensure_external()
        apis = dict(self._apis)
        external_found = dict(self._external_found)
        external_active = set(self._external_active)
        entries: list[dict] = []
        for plugin_id in sorted(apis):
            api = apis[plugin_id]
            pages = self._visible_pages(plugin_id, api)
            if not pages:
                continue
            plugin_name = self._plugin_name(plugin_id, external_found)
            source = self._api_source(plugin_id, external_active)
            for page in pages:
                entries.append(
                    {**page, "plugin_id": plugin_id, "plugin_name": plugin_name, "source": source}
                )
        return entries

    def page_entry(self, plugin_id: str, page_name: str) -> Optional[dict]:
        """单页；插件停用/不存在/页面没声明都返回 None（接口层转 404）。"""
        for item in self.page_entries():
            if item["plugin_id"] == plugin_id and item["name"] == page_name:
                return item
        return None

    def slot_entries(self, slot: str) -> list[dict]:
        """一个宿主槽位上所有插件的数据，按 plugin_id 排序保证渲染稳定。

        同样先做快照，避免 ``reload()`` 竞态（P2-2）。
        """
        from .extensions import HOST_SLOTS

        if slot not in HOST_SLOTS:
            return []
        self._ensure_builtin()
        self._ensure_external()
        apis = dict(self._apis)
        external_found = dict(self._external_found)
        entries: list[dict] = []
        for plugin_id in sorted(apis):
            items = apis[plugin_id].extension_slots.get(slot)
            if items:
                entries.append(
                    {
                        "plugin_id": plugin_id,
                        "plugin_name": self._plugin_name(plugin_id, external_found),
                        "items": items,
                    }
                )
        return entries

    # ---- 状态（设置页 / 排查用）----

    def _external_policy_fields(self, plugin_id: str, manifest: dict) -> dict:
        trust = self._external_trust.get(plugin_id, "")
        is_official = trust == "official"
        preinstalled = external.is_preinstalled_official(plugin_id)
        declared_tier = str(manifest.get("tier") or "").strip().lower()
        if is_official and preinstalled and declared_tier == "core":
            tier = "core"
        elif is_official:
            tier = "official"
        else:
            tier = "community"
        hide = bool(manifest.get("hide_from_market")) and is_official
        nav_hidden = (bool(manifest.get("nav_hidden")) and is_official) or tier == "core"
        return {"tier": tier, "hide_from_market": hide, "nav_hidden": nav_hidden}

    def status(self) -> dict:
        """插件状态（设置页用）。

        只同步加载内置 + 外部插件（毫秒级）；MCP 由启动时的 warmup_async 在后台连，
        这里只报当前已连上的，不为了看一眼状态去等 15 秒超时。
        """
        self._ensure_builtin()
        self._ensure_external()
        self._ensure_skills()
        from .builtin import BUILTIN_PLUGINS

        # 资料类型快照算一次：status 顶层给全量，每个插件项给摘要（前端/排障用）
        kind_entries = self.material_kind_entries()
        kinds_by_plugin: dict[str, list[dict]] = {}
        for entry in kind_entries:
            kinds_by_plugin.setdefault(entry["plugin_id"], []).append(entry)
        # 资料流水线运行状态（只读；导入失败不影响 status）
        material_status: dict = {}
        try:
            from ..services import material_pipeline

            material_status = material_pipeline.stats()
        except Exception:  # noqa: BLE001 - 状态接口不能因为流水线模块坏掉而 500
            logger.debug("读取资料流水线状态失败", exc_info=True)

        all_meta = {pid: meta for pid, meta, _fn in iter_builtin()}
        builtin = []
        for plugin_id in BUILTIN_PLUGINS:
            meta = all_meta.get(plugin_id) or {}
            api = self._apis.get(plugin_id)
            builtin.append(
                {
                    "plugin_id": plugin_id,
                    "name": meta.get("name") or plugin_id,
                    "description": meta.get("description") or "",
                    "enabled": api is not None,
                    "routes": [path for path, _h, _m in api.routes] if api else [],
                    "tools": api.tools.tools_names if api else [],
                    "prompt": bool(api.prompt_parts) if api else False,
                    # 新增字段：来源 / 官方 / 版本（老前端忽略即可）
                    "source": "builtin",
                    "official": True,  # 随主程序编译发布，等同于官方
                    "tier": "core" if plugin_id == "tcn" else "official",
                    "hide_from_market": False,
                    "nav_hidden": plugin_id == "tcn",
                    "version": str(meta.get("version") or ""),
                    "path": None,
                    # 内置插件也补齐这几个展示字段，前端一个渲染逻辑就够
                    "author": str(meta.get("author") or "竹渐官方"),
                    "homepage": meta.get("homepage"),
                    "features": list(meta.get("features") or []),
                    "permissions": list(meta.get("permissions") or []),
                    # 加载队列状态（P1）：ready / failed / blocked
                    "state": self._loader.get(plugin_id)["state"],
                    "state_reason": self._loader.get(plugin_id)["reason"],
                    "state_error": self._loader.get(plugin_id)["error"],
                    # C2 页面 / 扩展槽（P3）：只给摘要，完整组件树走
                    # GET /api/v1/plugins-ui/pages/{plugin_id}/{page_name}
                    "pages": [
                        {"name": page["name"], "title": page["title"], "icon": page.get("icon"), "nav": page.get("nav", "plugins")}
                        for page in (self._visible_pages(plugin_id, api) if api else [])
                    ],
                    "extensions": sorted(api.extension_slots) if api else [],
                    # C2 host 组件是否可用（内置恒可；外部要 verified/official）
                    "host_ui": self._host_ui_flag(plugin_id, api),
                    # C6 自定义界面是否可用（同上信任门；页面还得有存在的 bundle）
                    "c6": self._c6_flag(plugin_id, api),
                    # P4 智能层摘要（F9/F11）：只给名字/位置，正文不下发前端
                    "prompt_fragments": [
                        {"target": item["target"], "slot": item["slot"], "mode": item["mode"]}
                        for item in self._visible_prompt_fragments(plugin_id, api)
                    ],
                    "skills": [
                        {"name": item["name"], "description": item["description"], "icon": item.get("icon")}
                        for item in self._visible_skills(plugin_id, api)
                    ],
                    # 资料类型流水线：该插件声明的类型摘要（完整条目见 status.kinds）
                    "material_kinds": [
                        {
                            "kind_id": entry["kind_id"],
                            "title": entry["title"],
                            "has_handler": entry["has_handler"],
                        }
                        for entry in kinds_by_plugin.get(plugin_id, [])
                    ],
                }
            )

        ext_list = []
        for plugin_id, pkg in self._external_found.items():
            # 只有真按「外部插件」加载过才算 enabled；和内置插件同 id 时不能借用内置那份 api
            api = self._apis.get(plugin_id) if plugin_id in self._external_active else None
            item = pkg.summary()
            item.update(
                {
                    "enabled": api is not None,
                    "routes": [path for path, _h, _m in api.routes] if api else [],
                    "tools": api.tools.tools_names if api else [],
                    "prompt": bool(api.prompt_parts) if api else False,
                    "source": "external",
                    "trust": self._external_trust.get(plugin_id, ""),
                    # 官方只认服务端台账标记（official_source="server"）：
                    # 预装官方 / 市场官方安装的 trust 是 official；包内自声明不算。
                    "official": self._external_trust.get(plugin_id) == "official",
                    # 预装官方插件「可停用不可卸载」：前端可据此隐藏删除按钮
                    "preinstalled": external.is_preinstalled_official(plugin_id),
                    # 元数据信任门：tier=core / hide_from_market / nav_hidden 只对官方生效，
                    # 第三方包即使在 plugin.json 里自写这些字段也一律无效（P4 防提权）。
                    **self._external_policy_fields(plugin_id, pkg.manifest),
                    "data_dir": str(pkg.path / external.DATA_DIR_NAME),
                    "state": self._loader.get(plugin_id)["state"],
                    "state_reason": self._loader.get(plugin_id)["reason"],
                    "state_error": self._loader.get(plugin_id)["error"],
                    "depends": list(pkg.manifest.get("depends") or []),
                    "platforms": list(pkg.manifest.get("platforms") or []),
                    "pages": [
                        {"name": page["name"], "title": page["title"], "icon": page.get("icon"), "nav": page.get("nav", "plugins")}
                        for page in (self._visible_pages(plugin_id, api) if api else [])
                    ],
                    "extensions": sorted(api.extension_slots) if api else [],
                    "host_ui": self._host_ui_flag(plugin_id, api),
                    # C6 自定义界面可用性（与内置插件字段形状一致）
                    "c6": self._c6_flag(plugin_id, api),
                    # P4 智能层摘要（F9/F11），形状与内置插件一致
                    "prompt_fragments": [
                        {"target": item["target"], "slot": item["slot"], "mode": item["mode"]}
                        for item in self._visible_prompt_fragments(plugin_id, api)
                    ],
                    "skills": [
                        {"name": item["name"], "description": item["description"], "icon": item.get("icon")}
                        for item in self._visible_skills(plugin_id, api)
                    ],
                    # 资料类型流水线：该插件声明的类型摘要（完整条目见 status.kinds）
                    "material_kinds": [
                        {
                            "kind_id": entry["kind_id"],
                            "title": entry["title"],
                            "has_handler": entry["has_handler"],
                        }
                        for entry in kinds_by_plugin.get(plugin_id, [])
                    ],
                }
            )
            # E3：不可信插件的子进程信息（pid/存活/失败原因/重启次数）。
            # 没进沙箱的插件没有这个字段（前端按缺失处理）。
            isolation = sandbox.manager.info(plugin_id)
            if isolation is not None:
                item["isolation"] = isolation
            ext_list.append(item)

        mcp_servers: dict[str, list[str]] = {}
        if self._mcp_tools is not None:
            for tool in self._mcp_tools.tools:
                parts = tool.name.split("_", 2)
                sid = parts[1] if len(parts) >= 3 and parts[0] == "mcp" else "*"
                mcp_servers.setdefault(sid, []).append(tool.name)
        return {
            "builtin": builtin,
            "external": ext_list,
            "mcp": {
                "configured": bool(_mcp_server_configs()),
                "connected": self._mcp_tools is not None,
                "servers": [
                    {"server_id": sid, "tools": names}
                    for sid, names in mcp_servers.items()
                ],
            },
            "hooks": hooks.describe(),
            # F10：业务事件支持列表 / 当前监听 / 投递统计；生命周期钩子数量
            "events": {
                "supported": list(events.EVENT_NAMES),
                "listeners": hooks.describe_events(),
                "stats": {**events.stats(), **hooks.stats()},
                "unhealthy": hooks.unhealthy_plugins(),
                "schema_version": events.SCHEMA_VERSION,
            },
            "lifecycle_hooks": hooks.describe_lifecycle(),
            # 资料类型流水线：所有启用插件声明的类型（领域表）快照。
            # 停用/卸载插件后这里立即没有它的条目（分类也立即不再使用）。
            "kinds": kind_entries,
            # 资料流水线的运行状态（队列深度/worker 存活/在途 handler/超时与重试计数/
            # 上次分类提示词体积），排障与设置页用（review P1-2/P1-3/P2-1/P2-7）。
            "material": {
                **material_status,
                "kinds": len(kind_entries),
                "global_kind_limit": material_kinds.MAX_GLOBAL_KINDS,
            },
            # skill：只有摘要，正文用 GET /api/v1/system/skills/<skill_id> 看
            "skills": skills.skill_registry.status(),
            "skills_dir": str(skills.user_skills_root()),
            "errors": [
                *self._builtin_errors,
                *self._external_errors,
                # 运行期错误（有上限 + 去重，见 record_plugin_error）
                *self._runtime_errors,
                *skills.skill_registry.errors(),
                *self._mcp_errors,
            ],
            # 外部插件相关（设置页展示用）
            "plugins_dir": str(external.plugins_root()),
            # E3 进程隔离：策略（哪些信任依据进子进程）+ 当前隔离中的插件与安全边界
            "sandbox": sandbox.manager.snapshot(),
            "api_version": external.PLUGIN_API_VERSION,
            "allow_unsigned": config.plugins_allow_unsigned,
            # 宿主支持的扩展槽白名单（P3；前端 PluginSlot 从这里知道能挂哪些名字）
            "ui_slots": _host_slots(),
        }

    # ---- 生命周期钩子 / 业务事件（P4-F10）----

    def event_eligible(self, plugin_id: str) -> bool:
        """业务事件派发门：插件**已加载** + 未关闭 + 声明了 ``events`` 权限。

        业务事件总线在**排队时**和**执行时**各判一次（事件排队后插件可能被停用/
        卸载），所以这里每次都读当前 ``_apis`` 快照，不做缓存。卸载流程在
        ``run_lifecycle`` 返回后**立即 detach**（close + 摘监听），所以 teardown
        窗口内事件不会再派发给正在卸载的插件。
        """
        api = dict(self._apis).get(str(plugin_id or ""))
        if api is None or api.closed:
            return False
        return api.has_permission(events.EVENTS_PERMISSION)

    def detach_plugin(self, plugin_id: str) -> dict:
        """把插件从运行态摘掉（停用/卸载的**第一步**），不碰磁盘。

        顺序很重要（F10-1）：``api.close()`` 让所有数据访问立刻拒绝，先摘监听表，
        再从 ``_apis`` 摘除。这样从「卸载钩子跑完」到「reload」之间的窗口里：

        - 事件派发门 ``event_eligible == False``（不再投递）；
        - 在途/残留 handler 调 ``api.data_dir`` / ``api.data`` / ``api.state`` 抛
          ``PLUGIN_DETACHED``，不会把清掉的 data/ 重新建出来；
        - 工具列表同步摘掉，安装/卸载期间不会被 Agent 调用。
        """
        plugin_id = str(plugin_id or "").strip()
        with self._lock:
            api = self._apis.pop(plugin_id, None)
            self._external_active.discard(plugin_id)
            self._external_tools = [
                t for t in self._external_tools if getattr(t, "name", None) != plugin_id
            ]
            self._builtin_tools = [
                t for t in self._builtin_tools if getattr(t, "name", None) != plugin_id
            ]
        hooks.unregister_plugin(plugin_id)
        # E3：停掉该插件的沙箱子进程（卸载/停用/reload 都不留孤儿）
        sandbox.manager.stop(plugin_id)
        if api is not None:
            api.close()
        return {"plugin_id": plugin_id, "detached": api is not None}

    def _lifecycle_context(self, plugin_id: str, event: str, api: PluginAPI) -> dict:
        """给生命周期钩子的只读 context（路径都是字符串，跨线程安全）。

        卸载钩子执行时 ``data_dir`` 还在（代码/数据删除在钩子之后）；``state``
        的位置也给出提示（``api.state`` 需要登录，路径随账号变化，所以给
        ``state_file``/``state_exists``，未登录时为 None）。
        """
        data_dir = external.plugin_data_dir(plugin_id, create=False)
        version = ""
        pkg = self._external_found.get(plugin_id)
        if pkg is not None:
            version = pkg.version
        else:
            for pid, meta, _fn in iter_builtin():
                if pid == plugin_id:
                    version = str(meta.get("version") or "")
                    break
        # api.state 是「用户级 state.json」（未登录不可用），路径随当前账号变化
        state_file = None
        try:
            from ..core.database import current_user_key

            key = current_user_key()
            if key:
                state_file = (
                    Path(config.user_storage_dir(key)) / "plugins" / plugin_id / "state.json"
                )
        except Exception:  # noqa: BLE001 - 取不到只是少了路径提示，不影响钩子
            state_file = None
        return {
            "plugin_id": plugin_id,
            "event": event,
            "name": self._plugin_name(plugin_id),
            "version": version,
            "official": bool(api.official),
            "trust": "builtin" if api.official else (self._external_trust.get(plugin_id) or api.trust_basis or ""),
            "plugin_dir": str(external.plugin_dir(plugin_id)),
            "data_dir": str(data_dir),
            "data_dir_exists": data_dir.is_dir(),
            "state_file": str(state_file) if state_file is not None else None,
            "state_exists": bool(state_file is not None and state_file.is_file()),
        }

    def run_lifecycle(self, plugin_id: str, event: str, context: Optional[dict] = None) -> dict:
        """执行某插件的生命周期钩子，返回可序列化的执行报告（如实反映失败）。

        调用时机由调用方保证（见 ``api/system.py``）：

        - ``install``：安装成功 + reload 之后；
        - ``enable``：reload 加载成功之后；
        - ``disable``：reload **之前**（插件代码还在）；
        - ``uninstall``：删除代码/数据**之前**（``data_dir`` 还在）。

        插件未加载（停用/未装/加载失败）时没有钩子可跑：返回
        ``{ok: False, ran: 0, skipped: True, error: ...}``——**不把"跳过"伪装成
        成功**，调用方必须在回执里明说"插件未加载，钩子未执行"。
        钩子失败/超时会写插件日志（hooks 内）并追加到 registry errors，
        ``ok`` 置 False、``results`` 保留逐条状态、``errors`` 给逐条摘要——调用方
        据此在接口回执里如实说明，但仍然继续清理。
        """
        plugin_id = str(plugin_id or "").strip()
        event = str(event or "").strip().lower()
        report: dict = {
            "plugin_id": plugin_id,
            "event": event,
            "ran": 0,
            "failed": 0,
            "timed_out": 0,
            "skipped": False,
            "skipped_hooks": 0,
            "budget_exhausted": False,
            "ok": True,
            "results": [],
            "errors": [],
        }
        if event not in hooks.LIFECYCLE_EVENTS:
            report.update(ok=False, error=f"未知生命周期事件：{event}")
            return report
        api = dict(self._apis).get(plugin_id)
        if api is None:
            report.update(
                ok=False,
                skipped=True,
                error="插件未加载（停用/安装失败/被信任门拦截），生命周期钩子未执行",
            )
            return report
        ctx = self._lifecycle_context(plugin_id, event, api)
        # 调用方补充的上下文优先（比如 install 的 first_install/upgraded/source、
        # enable/disable 的 enabled）
        ctx.update(dict(context or {}))
        result = hooks.run_lifecycle(plugin_id, event, ctx)
        report.update(result)
        if report.get("failed") or report.get("timed_out") or report.get("budget_exhausted"):
            basis = (
                "builtin"
                if api.official
                else (self._external_trust.get(plugin_id) or api.trust_basis or "unknown")
            )
            details = "；".join(
                item["handler"]
                for item in report.get("results", [])
                if item.get("status") != "ok"
            )
            message = f"生命周期钩子 {event} 执行失败：{details}（信任级别 {basis}）"
            target = self._builtin_errors if api.official else self._external_errors
            target.append({"plugin_id": plugin_id, "error": message})
            # 逐条失败已在 hooks 里写进插件日志，这里只补一条汇总到进程日志
            logger.warning("插件 %s %s", plugin_id, message)
        return report

    def reload(self) -> None:
        """改完配置 / 装完插件后重建（会断开 MCP 会话、清掉钩子、重挂路由）。

        管理员主动操作，所以这里**同步**加载（含 MCP），让调用方拿到最新状态。
        reload 会清掉该插件所有 hook / 业务事件监听 / 生命周期钩子再重新注册，
        所以事件监听不会重复、停用后也不会再收到事件。
        """
        with self._lock:
            # E3：先停掉所有不可信插件的沙箱子进程（reload 会重新起，避免孤儿进程
            # 与旧代码继续运行）
            try:
                stopped = sandbox.manager.stop_all()
                if stopped:
                    logger.info("插件 reload：已停止 %d 个沙箱子进程", stopped)
            except Exception:  # noqa: BLE001 - 停子进程失败不能阻塞 reload
                logger.warning("停止沙箱子进程失败（继续 reload）", exc_info=True)
            if self._client is not None:
                try:
                    self._client.close()
                except Exception:  # pragma: no cover
                    pass
            # 旧 api 一律 close：插件自起的残留线程 / 超时钩子线程在 reload 后
            # 不能再通过 api.data_dir 写盘（F10-16）。
            for _plugin_id, api in list(self._apis.items()):
                try:
                    api.close()
                except Exception:  # pragma: no cover
                    pass
            # 整体清表（hook / 业务事件 / 生命周期 + 熔断状态），随后重新加载的插件
            # 重新注册；这样停用/卸载后不会残留任何监听。
            hooks.clear()
            # 外部插件的模块要清掉，否则 reload 拿到的还是旧代码
            external.unload_all_plugin_modules()
            self._apis = {}
            self._builtin_tools = []
            self._builtin_errors = []
            self._builtin_loaded = False
            self._external_tools = []
            self._external_errors = []
            self._external_found = {}
            self._external_trust = {}
            self._external_active = set()
            self._external_loaded = False
            self._client = None
            self._mcp_tools = None
            self._mcp_errors = []
            self._mcp_loaded = False
            # 读路径降级 warning 的去重表跟着错误列表一起清空（重新加载后重新记）
            self._page_source_warnings = set()
            # 运行期错误（有上限/去重）也清空：reload 后重新累计
            with self._runtime_errors_lock:
                self._runtime_errors = []
                self._runtime_error_counts = {}
            # skill 跟着插件一起重建：插件停用后它的 skill 必须消失
            skills.skill_registry.clear()
            self._skills_loaded = False
            self._loader = loader.PluginLoader()
        self._ensure_loaded()
        self._sync_routes()


plugin_registry = PluginRegistry()
