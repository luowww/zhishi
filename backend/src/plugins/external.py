"""外部插件：清单校验 + 目录扫描 + 动态加载 + 安装/卸载。

一个收口，三个来源
------------------
安装的最终形态**统一**是「插件目录落到 ``storage/plugins/<plugin_id>/``，
里面有 ``plugin.json`` + 代码」；来源只影响「怎么拿到这个目录」：

============  ==========================================================
``bundled``   随主程序发布（官方插件从这里装进 storage/plugins，或直接从只读目录加载）
``local``     用户自己把目录丢进去 / 上传 zip
``remote``    从插件服务器下载（本轮只留协议与校验骨架，**不实现网络**）
============  ==========================================================

代码与数据分离（重要）
----------------------
``<插件目录>/data/`` 归插件自己写数据，**安装 / 升级 / 卸载都不动它**。
卸载只删代码、留 ``data/``；升级时把旧 ``data/`` 搬进新目录。
（英语插件现在把卷子写在 ``storage/plugins/english/papers/``，是它还在 builtin 里
的历史路径；迁成外部插件时按本约定挪到 ``data/papers/``，见手册「外部插件」一节。）

信任边界（别含糊）
------------------
**E3 v1（2026-12）起按信任分层加载**：

- ``verified`` / ``official``（以及内置插件）：仍**进程内** Python 代码 = 完全信任，
  能读整个数据库、能删文件；
- ``explicit`` / ``allow_unsigned``（不可信）：代码在**独立子进程**里运行
  （``plugins/sandbox/``），不 import 宿主模块、拿不到 DB/Session，``api.data`` 等
  走 JSON-RPC 回宿主执行；单次调用 5s 超时直接杀子进程。详见
  ``docs/plugins/plugin-sandbox-isolation.md``。

所以默认只加载安装台账可信的插件：安装时 sha256 校验通过（``verified``）或
用户通过安装接口显式安装（``explicit``）；手动拷进 ``storage/plugins/`` 的目录
需要 ``plugins.allow_unsigned: true`` 才加载（记为 ``allow_unsigned``）。
**包内 manifest 的 ``official`` 字段不参与信任判定**；``official`` 只来自内置插件或
服务端写入台账且带签发标记（``official_source == "server"`` / ``signed_by``）的插件。
签名这一轮只留 ``signature`` 字段和校验钩子（没有公钥就跳过），**没有假装做了**。

注意：进程隔离是安全加固，**不是 OS 级沙箱**——子进程仍与宿主同用户、同文件系统，
插件仍能读写用户文件。开放社区插件前仍需 E1 运行时权限强制 + E4 数据声明。

加载失败只记 errors，绝不抛给主流程。
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import threading
import types
import zipfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Optional

from ..core.config import config
from ..core.errors import AppError
from ..core.paths import resource_dir

logger = logging.getLogger(__name__)

# 插件 API 版本：清单里的 api_version 必须与它主版本号一致。
# 加/删/改 PluginAPI 的语义时 +1，并在手册里写清变更。
PLUGIN_API_VERSION = "1"

MANIFEST_NAME = "plugin.json"
DATA_DIR_NAME = "data"
BACKUP_SUFFIX = ".bak"

# 安装台账：记「这个目录是谁装的、校验过没有」。放在 plugins 根目录，扫描时跳过（以 . 开头）
TRUST_FILE = ".trust.json"

# 动态加载的模块名前缀：加前缀是为了不和主程序/其它插件撞名，卸载时也按前缀清
MODULE_PREFIX = "zhishi_plugin_"

# id 只允许小写字母/数字/下划线/连字符：它同时是目录名、路由前缀、extensions 的键
_ID_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
# 版本号：1 / 1.0 / 1.0.0 / 1.2.3-beta.1 / 1.0.0+local 都收，宽容但明确
_VERSION_RE = re.compile(r"^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.\-]+)?$")

_REQUIRED_FIELDS = ("id", "name", "version", "api_version", "entry")

# 解压上限：插件就是几十个 py 文件；20MB 足够，超大包多半是塞了资源或选错文件
_MAX_ZIP_BYTES = 20 * 1024 * 1024
_MAX_ZIP_ENTRIES = 5000

# 官方插件包源目录名（与 ``backend/`` 同级下的 ``official_plugins/``）。
# 官方插件第一次启动时从这里复制到 ``storage/plugins/<id>/``，之后与市场装的外部
# 插件完全同构：能停用、能升级、台账带服务端 official 标记。
OFFICIAL_PLUGINS_DIRNAME = "official_plugins"

#: 预装来源标记（台账 ``source``）：只有这种来源才「可停用不可卸载」。
PREINSTALL_SOURCE = "preinstalled"
#: 允许用环境变量覆盖官方插件包源目录（特殊打包布局 / 测试用）。
OFFICIAL_PLUGINS_DIR_ENV = "ZHISHI_OFFICIAL_PLUGINS_DIR"

# 插件可运行的平台；缺省表示全平台
ALLOWED_PLATFORMS = frozenset({"android", "desktop"})

# 依赖版本区间：支持 "1.2.3" / "^1.2" / "~1.2.3" / ">=1.0.0 <2.0.0"
_DEP_VERSION_RE = re.compile(
    r"^(?:\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.\-]+)?"
    r"|[\^~]\d+(?:\.\d+){0,2}"
    r"|(?:[<>]=?\d+(?:\.\d+){0,3}\s*)+)$"
)

_ledger_lock = threading.Lock()


# ---------------------------------------------------------------- 路径


def plugins_root() -> Path:
    """外部插件根目录：``<device_storage_dir>/plugins``（设备级，不随账号切换）。"""
    return Path(config.device_storage_dir) / "plugins"


def official_plugins_source_root() -> Path:
    """官方插件包源目录（只读，随主程序发布）。

    解析顺序：
    1. 环境变量 ``ZHISHI_OFFICIAL_PLUGINS_DIR``（特殊打包布局 / 测试）；
    2. ``core.paths.resource_dir() / "official_plugins"``——和 ``prompts`` / ``skills``
       **同一套冻结/Android 机制**：开发时是 ``backend/official_plugins``；
       PyInstaller 冻结时是 ``sys._MEIPASS/official_plugins``（spec 的 ``datas`` 需带上）；
       Android（Chaquopy）由构建把目录复制到 Python 资源根。

    目录结构：``<root>/<plugin_id>/{plugin.json, ...}``。
    不用 ``__file__.parents[2]``：冻结/Android 下相对层级不可靠（P1-4）。
    """
    override = os.getenv(OFFICIAL_PLUGINS_DIR_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    return resource_dir() / OFFICIAL_PLUGINS_DIRNAME


def is_core_plugin(plugin_id: str) -> bool:
    """仅「官方预装包源 + manifest tier=core」才算核心能力插件（第三方不能自封）。"""
    if not is_preinstalled_official(plugin_id):
        return False
    manifest, err = read_manifest(plugin_dir(plugin_id))
    return bool(manifest and not err and str(manifest.get("tier") or "").lower() == "core")


def plugin_dir(plugin_id: str) -> Path:
    """某个外部插件的安装目录：``<device_storage_dir>/plugins/<plugin_id>``。"""
    return plugins_root() / plugin_id


def plugin_data_dir(plugin_id: str, *, create: bool = True) -> Path:
    """插件自己的数据目录：``<插件目录>/data``（安装/升级/卸载都不动它）。"""
    d = plugin_dir(plugin_id) / DATA_DIR_NAME
    if create:
        d.mkdir(parents=True, exist_ok=True)
    return d


CONFIG_NAME = "config.json"


def config_path(plugin_id: str) -> Path:
    """设置页填的配置存这里（和 ``data/`` 并列，安装/升级都不动）。"""
    return plugin_dir(plugin_id) / CONFIG_NAME


def read_config(plugin_id: str) -> dict:
    """读用户配置（没有 / 坏了都返回空 dict，绝不抛）。"""
    path = config_path(plugin_id)
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        logger.warning("插件 %s 的 config.json 读不出来，按空配置处理", plugin_id)
        return {}
    return data if isinstance(data, dict) else {}


def write_config(plugin_id: str, values: dict) -> dict:
    """写用户配置（先写临时文件再替换，避免写一半崩掉留下坏 JSON）。"""
    path = config_path(plugin_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(
        json.dumps(values, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    os.replace(tmp, path)
    return values


def resolved_config(manifest: dict, values: dict | None = None) -> dict:
    """把「用户填的值」和「清单里的默认值」合并成插件实际能读到的配置。"""
    out: dict = {}
    for item in manifest.get("settings") or []:
        if not isinstance(item, dict):
            continue
        out[str(item.get("key") or "")] = item.get("default")
    for key, value in (values or {}).items():
        if key in out:
            out[key] = value
    return out


def _module_base(plugin_id: str) -> str:
    """插件模块名前缀：id 里的 ``-`` 换成 ``_``（模块名不能带连字符）。"""
    return MODULE_PREFIX + re.sub(r"[^0-9A-Za-z_]", "_", plugin_id)


# ---------------------------------------------------------------- 清单


def _api_compatible(declared: str) -> bool:
    """``api_version`` 与主程序是否兼容。

    这一轮只比**主版本号**（``1`` 与 ``1.0`` 都算兼容 ``1``）；
    次版本号只用于提示，不做限制——避免插件作者为了一个可选字段被迫升版本。
    """
    d = re.match(r"^(\d+)", str(declared or "").strip())
    c = re.match(r"^(\d+)", PLUGIN_API_VERSION)
    if not d or not c:
        return False
    return d.group(1) == c.group(1)


def _entry_relative(entry: str) -> Path:
    """把清单里的 ``entry`` 规范化成插件目录内的相对路径。"""
    raw = str(entry or "").strip().replace("\\", "/")
    if not raw:
        raise AppError("清单里的 entry 不能为空")
    rel = Path(raw)
    if rel.is_absolute() or ".." in rel.parts:
        raise AppError(f"entry 必须是插件目录内的相对路径：{entry}")
    if rel.suffix != ".py":
        rel = rel.with_suffix(".py")
    return rel


def _is_safe_relative_path(value: str) -> bool:
    """只接受插件目录内的相对路径。

    拒绝：绝对路径、Windows 盘符、反斜杠、URL、含 ``..`` 的路径。
    """
    text = str(value or "").strip().replace("\\", "/")
    if not text or text.startswith("/") or text.startswith("//"):
        return False
    if "://" in text or ":" in text.split("/")[0]:
        return False
    if "\\" in value:
        return False
    parts = [p for p in text.split("/") if p]
    return bool(parts) and ".." not in parts and "." not in parts


def _normalize_platforms(raw: Any) -> tuple[Optional[list[str]], Optional[str]]:
    """``platforms``：插件支持哪些端；缺省 = 全平台。"""
    if raw is None:
        return None, None
    if not isinstance(raw, list):
        return None, "platforms 必须是字符串数组（android / desktop）"
    out: list[str] = []
    for item in raw:
        value = str(item or "").strip().lower()
        if value not in ALLOWED_PLATFORMS:
            return None, f"platforms 里有不支持的平台：{item}（只能是 android / desktop）"
        if value not in out:
            out.append(value)
    return out or None, None


def _normalize_depends(raw: Any) -> tuple[list[dict], Optional[str]]:
    """``depends``：依赖的插件与版本区间。硬依赖不满足时插件不可用。"""
    if raw is None:
        return [], None
    if not isinstance(raw, list):
        return [], "depends 必须是数组"
    out: list[dict] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            return [], "depends 的每一项必须是对象（{id, version, optional}）"
        dep_id = str(item.get("id") or "").strip()
        if not _ID_RE.match(dep_id):
            return [], f"depends 里的 id 不合法：{dep_id or '(空)'}"
        if dep_id in seen:
            return [], f"depends 里的 id 重复：{dep_id}"
        seen.add(dep_id)
        spec = str(item.get("version") or "").strip()
        if spec and spec != "*" and not _DEP_VERSION_RE.match(spec):
            return [], f"依赖 {dep_id} 的版本区间不合法：{spec}"
        out.append(
            {
                "id": dep_id,
                "version": spec or "*",
                # 只认真正的 true/1/"true"，避免 "false" 被当成 True
                "optional": item.get("optional") in (True, 1, "1", "true", "True"),
            }
        )
    return out, None


def _normalize_pages(raw: Any) -> tuple[list[dict], Optional[str]]:
    """``pages``：插件声明的页面入口（详细校验在 page.py，这里只做结构检查）。"""
    if raw is None:
        return [], None
    if not isinstance(raw, list):
        return [], "pages 必须是数组"
    out: list[dict] = []
    for item in raw:
        if not isinstance(item, dict):
            return [], "pages 的每一项必须是对象"
        page_id = str(item.get("id") or "").strip()
        if not _ID_RE.match(page_id):
            return [], f"pages 里的 id 不合法：{page_id or '(空)'}"
        out.append(dict(item))
    return out, None


def _normalize_ui(raw: Any) -> tuple[dict, Optional[str]]:
    """``ui``：C6 前端包声明（bundle 路径必填时才有效）。"""
    if raw is None:
        return {}, None
    if not isinstance(raw, dict):
        return {}, "ui 必须是对象（{bundle, pages}）"
    bundle = str(raw.get("bundle") or "").strip()
    if bundle and not _is_safe_relative_path(bundle):
        return {}, "ui.bundle 必须是插件目录内的相对路径（不能是绝对路径 / URL / 含 ..）"
    return {"bundle": bundle or None}, None


def _normalize_data_usage(raw: Any) -> tuple[dict, Optional[str]]:
    """``data_usage``：声明采集哪些用户数据、做什么用。"""
    if raw is None:
        return {}, None
    if not isinstance(raw, dict):
        return {}, "data_usage 必须是对象"
    collects = raw.get("collects")
    if collects is not None and not isinstance(collects, list):
        return {}, "data_usage.collects 必须是字符串数组"
    third = str(raw.get("third_party") or "").strip() or None
    if third and not (third.startswith("https://") or third.startswith("http://")):
        return {}, "data_usage.third_party 必须是 http(s) 地址"
    return (
        {
            "collects": [str(x) for x in (collects or [])],
            "purpose": str(raw.get("purpose") or "").strip(),
            "retention": str(raw.get("retention") or "").strip() or None,
            "third_party": third,
        },
        None,
    )


def _normalize_security(raw: Any) -> tuple[dict, Optional[str]]:
    """``security``：离线宽限等安全相关配置。"""
    if raw is None:
        return {}, None
    if not isinstance(raw, dict):
        return {}, "security 必须是对象"
    grace = raw.get("offline_grace_hours")
    if grace is None:
        return {"offline_grace_hours": None}, None
    try:
        value = int(grace)
    except (TypeError, ValueError):
        return {}, "security.offline_grace_hours 必须是整数"
    if not 1 <= value <= 720:
        return {}, "security.offline_grace_hours 必须在 1~720 之间"
    return {"offline_grace_hours": value}, None


def _normalize_str_list(raw: Any, field: str, *, max_items: int = 100) -> tuple[list[str], Optional[str]]:
    if raw is None:
        return [], None
    if not isinstance(raw, list):
        return [], f"{field} 必须是字符串数组"
    return [str(x).strip() for x in raw if str(x).strip()][:max_items], None


def validate_manifest(raw: Any) -> tuple[Optional[dict], Optional[str]]:
    """校验清单，返回 ``(规范化后的清单, 错误说明)``。

    宽容但明确：缺字段 / id 非法 / 版本号非法 / api_version 不匹配，都只返回错误串，
    由调用方决定「跳过这个插件」还是「拒绝这次安装」——绝不抛。
    """
    if not isinstance(raw, dict):
        return None, f"{MANIFEST_NAME} 顶层必须是一个 JSON 对象"

    missing = [k for k in _REQUIRED_FIELDS if not str(raw.get(k) or "").strip()]
    if missing:
        return None, "缺少必填字段：" + "、".join(missing)

    plugin_id = str(raw["id"]).strip()
    if not _ID_RE.match(plugin_id):
        return None, (
            f"插件 id 不合法：{plugin_id}"
            "（只允许小写字母、数字、下划线、连字符，1~64 位）"
        )

    version = str(raw["version"]).strip()
    if not _VERSION_RE.match(version):
        return None, f"version 不合法：{version}（形如 1.0.0 / 0.2.1-beta）"

    api_version = str(raw["api_version"]).strip()
    if not _VERSION_RE.match(api_version):
        return None, f"api_version 不合法：{api_version}（形如 1 / 1.0）"
    if not _api_compatible(api_version):
        return None, f"需要 api_version={api_version}，当前 {PLUGIN_API_VERSION}"

    try:
        entry = _entry_relative(str(raw["entry"]))
    except AppError as exc:
        return None, exc.message

    min_app = str(raw.get("min_app_version") or "").strip()
    if min_app and not _VERSION_RE.match(min_app):
        return None, f"min_app_version 不合法：{min_app}"

    permissions = raw.get("permissions")
    if permissions is not None and not isinstance(permissions, list):
        return None, "permissions 必须是字符串数组（这一轮只做展示，不做限制）"

    features = raw.get("features")
    if features is not None and not isinstance(features, list):
        return None, "features 必须是字符串数组（写「这个插件能干什么」，设置页展示用）"

    settings, settings_err = _normalize_settings(raw.get("settings"))
    if settings_err:
        return None, settings_err

    platforms, platforms_err = _normalize_platforms(raw.get("platforms"))
    if platforms_err:
        return None, platforms_err

    depends, depends_err = _normalize_depends(raw.get("depends"))
    if depends_err:
        return None, depends_err

    pages, pages_err = _normalize_pages(raw.get("pages"))
    if pages_err:
        return None, pages_err

    ui, ui_err = _normalize_ui(raw.get("ui"))
    if ui_err:
        return None, ui_err

    data_usage, usage_err = _normalize_data_usage(raw.get("data_usage"))
    if usage_err:
        return None, usage_err

    security, security_err = _normalize_security(raw.get("security"))
    if security_err:
        return None, security_err

    public_routes, routes_err = _normalize_str_list(raw.get("public_routes"), "public_routes")
    if routes_err:
        return None, routes_err

    requires, requires_err = _normalize_str_list(raw.get("requires"), "requires", max_items=50)
    if requires_err:
        return None, requires_err

    entities = raw.get("entities")
    if entities is not None and not isinstance(entities, list):
        return None, "entities 必须是数组"

    tier_raw = str(raw.get("tier") or "").strip().lower()
    if tier_raw and tier_raw not in {"core", "official", "community"}:
        return None, f"tier 不支持：{tier_raw}（只能是 core/official/community）"

    manifest = {
        "id": plugin_id,
        "name": str(raw["name"]).strip(),
        "version": version,
        "api_version": api_version,
        "entry": entry.as_posix(),
        "description": str(raw.get("description") or "").strip(),
        # 开发者 / 主页 / 功能清单：都只做展示，不参与加载逻辑
        "author": str(raw.get("author") or "").strip(),
        "homepage": str(raw.get("homepage") or "").strip() or None,
        "features": [str(f).strip() for f in (features or []) if str(f).strip()],
        # 设置项声明：设置页按它渲染表单，值存 storage/plugins/<id>/config.json
        "settings": settings,
        "official": bool(raw.get("official") or False),
        # tier / hide_from_market 的信任判定在 registry.status 里做：
        # 只有官方预装来源才允许输出 core / 生效 hide_from_market（第三方自声明无效）
        "tier": tier_raw or None,
        "hide_from_market": bool(raw.get("hide_from_market") or False),
        "nav_hidden": bool(raw.get("nav_hidden") or False),
        "min_app_version": min_app or None,
        "permissions": [str(p) for p in (permissions or [])],
        # 插件系统扩展字段（P1）：不认识的字段仍然忽略，但这几个会被保留下来
        "platforms": platforms,
        "depends": depends,
        "pages": pages,
        "ui": ui,
        "data_usage": data_usage,
        "security": security,
        "public_routes": public_routes,
        "requires": requires,
        "entities": list(entities or []),
        # 预留：签名（本轮只做校验钩子，见 verify_signature）
        "signature": str(raw.get("signature") or "").strip() or None,
    }
    return manifest, None


def _normalize_settings(raw: Any) -> tuple[list[dict], Optional[str]]:
    """校验并规范化 ``plugin.json`` 的 ``settings``（设置页据此渲染表单）。

    每项形如 ``{key, type, label, default?, options?, secret?}``，
    ``type`` 只允许 string / number / boolean / select —— 够用且前端好渲染。
    """
    if raw is None:
        return [], None
    if not isinstance(raw, list):
        return [], "settings 必须是数组"
    allowed = {"string", "number", "boolean", "select"}
    out: list[dict] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            return [], "settings 的每一项必须是对象"
        key = str(item.get("key") or "").strip()
        if not key or not _ID_RE.match(key):
            return [], f"settings 里的 key 不合法：{key or '(空)'}"
        if key in seen:
            return [], f"settings 里的 key 重复：{key}"
        seen.add(key)
        kind = str(item.get("type") or "string").strip().lower()
        if kind not in allowed:
            return [], f"settings[{key}].type 不支持：{kind}（只能是 {'/'.join(sorted(allowed))}）"
        options: list[str] = []
        if kind == "select":
            raw_options = item.get("options")
            if not isinstance(raw_options, list) or not raw_options:
                return [], f"settings[{key}] 是 select，必须给 options 数组"
            options = [str(o) for o in raw_options if str(o).strip()]
        out.append(
            {
                "key": key,
                "type": kind,
                "label": str(item.get("label") or key).strip(),
                "description": str(item.get("description") or "").strip(),
                "default": item.get("default"),
                "options": options,
                # secret 只是「前端显示成密码框 + 列表里打码」，不加密存储
                "secret": bool(item.get("secret") or False),
            }
        )
    return out, None


def read_manifest(path: Path) -> tuple[Optional[dict], Optional[str]]:
    """读 ``<path>/plugin.json`` 并校验。"""
    manifest_path = Path(path) / MANIFEST_NAME
    if not manifest_path.is_file():
        return None, f"缺少 {MANIFEST_NAME}"
    try:
        # utf-8-sig：Windows 上用 PowerShell Set-Content -Encoding UTF8 会写 BOM，
        # 带 BOM 的 JSON 用 utf-8 解会直接报错，对开发者太不友好
        raw = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as exc:
        return None, f"{MANIFEST_NAME} 不是合法 JSON：{exc}"
    except OSError as exc:
        return None, f"读取 {MANIFEST_NAME} 失败：{exc}"
    return validate_manifest(raw)


# ---------------------------------------------------------------- 扫描


@dataclass
class ExternalPlugin:
    """一个通过清单校验的外部插件（还没加载代码）。"""

    plugin_id: str
    path: Path
    manifest: dict
    entry_path: Path

    @property
    def version(self) -> str:
        return str(self.manifest.get("version") or "")

    @property
    def official(self) -> bool:
        return bool(self.manifest.get("official"))

    def summary(self) -> dict:
        return {
            "plugin_id": self.plugin_id,
            "name": self.manifest.get("name") or self.plugin_id,
            "description": self.manifest.get("description") or "",
            "version": self.version,
            "api_version": self.manifest.get("api_version") or "",
            "entry": self.manifest.get("entry") or "",
            "official": self.official,
            "path": str(self.path),
            # 设置页展示用：谁写的、能干什么、要什么权限、主页在哪
            "author": self.manifest.get("author") or "",
            "homepage": self.manifest.get("homepage"),
            "features": self.manifest.get("features") or [],
            "permissions": self.manifest.get("permissions") or [],
            # 设置项声明（设置页按它渲染表单）
            "settings": self.manifest.get("settings") or [],
        }


def _record_error(errors: Optional[list[dict]], plugin_id: str, message: str, path: Path) -> None:
    logger.warning("外部插件 %s 不可用：%s（%s）", plugin_id or "?", message, path)
    if errors is not None:
        errors.append({"plugin_id": plugin_id or path.name, "error": message, "path": str(path)})


def _builtin_ids() -> frozenset[str]:
    """仍在主包里的内置插件 id（它们的 ``storage/plugins/<id>/`` 是数据区，不是外部插件）。"""
    try:
        from .builtin import BUILTIN_PLUGINS

        return frozenset(BUILTIN_PLUGINS)
    except Exception:  # pragma: no cover - 内置插件包缺失时按没有处理
        return frozenset()


def iter_external(errors: Optional[list[dict]] = None) -> Iterator[ExternalPlugin]:
    """扫描 ``<storage_dir>/plugins/*/plugin.json``，逐个产出通过校验的插件。

    跳过：隐藏目录（``.trust.json``/临时安装目录）、``*.bak``（升级备份）、
    以及任何清单不合法的目录。**所有错误都只追加到 ``errors``，不抛**。
    """
    root = plugins_root()
    if not root.is_dir():
        return
    try:
        children = sorted(root.iterdir())
    except OSError as exc:  # pragma: no cover - 权限/盘符异常
        _record_error(errors, "*", f"读取插件目录失败：{exc}", root)
        return

    for child in children:
        if not child.is_dir() or child.name.startswith(".") or child.name.endswith(BACKUP_SUFFIX):
            continue
        # 内置插件（还在主包里的，比如 english）的目录是它自己的数据区（卷子/音频），
        # 不是「没清单的外部插件」——不能报错，否则设置页会显示一条莫名其妙的红字
        if child.name in _builtin_ids():
            logger.debug("跳过内置插件的数据目录：%s", child)
            continue
        if not (child / MANIFEST_NAME).is_file():
            # 卸载后留下的「只有 data/」的目录是正常状态（代码删了、数据还在），不当错误报
            leftovers = {p.name for p in child.iterdir()}
            if leftovers and leftovers <= {DATA_DIR_NAME}:
                continue
            # 既没有清单、也没有任何 .py：多半是数据目录或残留，不是「插件坏了」
            if not any(p.suffix == ".py" for p in child.iterdir() if p.is_file()):
                logger.debug("跳过无清单也无代码的目录：%s", child)
                continue
        manifest, err = read_manifest(child)
        if err:
            _record_error(errors, child.name, err, child)
            continue
        plugin_id = str(manifest["id"])
        if plugin_id != child.name:
            _record_error(
                errors,
                plugin_id,
                f"plugin.json 的 id={plugin_id} 与目录名 {child.name} 不一致（目录名必须等于插件 id）",
                child,
            )
            continue
        entry_path = child / _entry_relative(str(manifest["entry"]))
        if not entry_path.is_file():
            _record_error(errors, plugin_id, f"入口文件不存在：{manifest['entry']}", child)
            continue
        yield ExternalPlugin(plugin_id=plugin_id, path=child, manifest=manifest, entry_path=entry_path)


# ---------------------------------------------------------------- 动态加载


def _ensure_parent_packages(plugin_id: str, plugin_path: Path, parts: tuple[str, ...]) -> str:
    """给 ``pkg/plugin.py`` 这种嵌套入口造出父级空壳包，让相对导入能用。

    返回入口模块的完整模块名。所有模块名都在 ``zhishi_plugin_<id>`` 前缀下，
    卸载时按前缀一把清掉。
    """
    base = _module_base(plugin_id)
    if not parts:
        # 入口在插件根目录：入口模块自身就当作包根（有 __path__，能 `from . import x`）
        return base

    module = types.ModuleType(base)
    module.__path__ = [str(plugin_path)]
    module.__package__ = base
    sys.modules[base] = module

    name = base
    cur = plugin_path
    for part in parts:
        cur = cur / part
        name = f"{name}.{part}"
        stub = types.ModuleType(name)
        stub.__path__ = [str(cur)]
        stub.__package__ = name
        sys.modules[name] = stub
    return name


def load_module(pkg: ExternalPlugin) -> Any:
    """用 ``importlib.util.spec_from_file_location`` 从文件路径加载入口模块。"""
    rel = _entry_relative(str(pkg.manifest["entry"]))
    entry_path = (pkg.path / rel).resolve()
    try:
        entry_path.relative_to(pkg.path.resolve())
    except ValueError:
        raise AppError(f"entry 越出了插件目录：{rel}") from None
    if not entry_path.is_file():
        raise AppError(f"入口文件不存在：{rel}")

    parts = rel.parent.parts
    name = _ensure_parent_packages(pkg.plugin_id, pkg.path, parts)
    if parts:
        # 嵌套入口：模块名挂在父级空壳包下，__package__ 就是那个包，
        # 于是 `from . import helper` 会解析成 zhishi_plugin_<id>.<pkg>.helper
        name = f"{name}.{rel.stem}"
        spec = importlib.util.spec_from_file_location(name, entry_path)
    else:
        # 入口在插件根目录：入口模块自身当作包根（有 __path__），`from . import x` 才能用
        spec = importlib.util.spec_from_file_location(
            name, entry_path, submodule_search_locations=[str(entry_path.parent)]
        )
    if spec is None or spec.loader is None:  # pragma: no cover - 极端异常
        raise AppError(f"无法为入口文件建立加载器：{rel}")
    module = importlib.util.module_from_spec(spec)
    # 先注册再执行：模块内的 dataclass / 相对导入都要求它已经在 sys.modules 里
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(name, None)
        raise
    return module


def load_plugin(pkg: ExternalPlugin) -> tuple[dict, Any]:
    """加载入口模块并取出 ``(PLUGIN 元信息, register 函数)``。"""
    module = load_module(pkg)
    meta = getattr(module, "PLUGIN", None)
    register = getattr(module, "register", None)
    if not isinstance(meta, dict):
        raise AppError("入口模块缺少 PLUGIN 元信息字典")
    if not callable(register):
        raise AppError("入口模块缺少 register(api) 函数")
    module_id = str(meta.get("id") or pkg.plugin_id)
    if module_id != pkg.plugin_id:
        raise AppError(
            f"入口模块的 PLUGIN['id']={module_id} 与 plugin.json 的 id={pkg.plugin_id} 不一致"
        )
    return meta, register


def unload_plugin_modules(plugin_id: str) -> int:
    """清掉 ``sys.modules`` 里属于这个插件的模块（热重载必须做，否则拿到旧代码）。"""
    base = _module_base(plugin_id)
    names = [n for n in list(sys.modules) if n == base or n.startswith(base + ".")]
    for name in names:
        sys.modules.pop(name, None)
    return len(names)


def unload_all_plugin_modules() -> int:
    """清掉所有外部插件的模块（registry.reload 用）。"""
    names = [n for n in list(sys.modules) if n.startswith(MODULE_PREFIX)]
    for name in names:
        sys.modules.pop(name, None)
    return len(names)


# ---------------------------------------------------------------- 信任


def _read_ledger() -> dict:
    path = plugins_root() / TRUST_FILE
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        logger.warning("插件安装台账 %s 读取失败，按空处理", path, exc_info=True)
        return {}
    return data if isinstance(data, dict) else {}


def _write_ledger_unlocked(data: dict) -> None:
    """写台账（调用方必须已持有 ``_ledger_lock``）。"""
    root = plugins_root()
    root.mkdir(parents=True, exist_ok=True)
    path = root / TRUST_FILE
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _write_ledger(data: dict) -> None:
    with _ledger_lock:
        _write_ledger_unlocked(data)


def _record_install(plugin_id: str, record: dict) -> bool:
    """读-改-写在**同一把锁**内完成（P3-1：并发安装不会丢台账条目）。

    返回是否写入成功；失败只 warning（调用方决定是否升级成错误，预装会据此报
    ``report.errors`` 并在下次启动自愈，绝不静默吞掉）。
    """
    try:
        with _ledger_lock:
            data = _read_ledger()
            data[plugin_id] = record
            _write_ledger_unlocked(data)
        return True
    except OSError:
        logger.warning("写插件安装台账失败（不影响插件本身）", exc_info=True)
        return False


def _forget_install(plugin_id: str) -> bool:
    try:
        with _ledger_lock:
            data = _read_ledger()
            if data.pop(plugin_id, None) is None:
                return True
            _write_ledger_unlocked(data)
        return True
    except OSError:
        logger.warning("更新插件安装台账失败", exc_info=True)
        return False


def _server_official_healthy(pkg: "ExternalPlugin", record: dict) -> bool:
    """服务端 official 台账与安装目录内容是否一致（P2-1：official 不能只凭一个 JSON）。

    台账里记「安装目录代码树摘要」（``tree_sha256``，不含 ``data/``）。预装台账的
    ``sha256`` 本身就是这个树摘要（两者相同）；市场安装的 ``sha256`` 是 zip 哈希，
    但安装后同样会记 ``tree_sha256``，所以市场 official 被篡改也会 fail-closed。
    """
    expected = str(
        record.get("tree_sha256") or record.get("sha256") or ""
    ).strip().lower()
    source = str(record.get("source") or "").strip().lower()
    if source != PREINSTALL_SOURCE and not record.get("tree_sha256"):
        # 历史台账（本轮之前市场官方安装）没有 tree_sha256：无法比较目录树，只能
        # 依赖安装时的 zip sha（下一版本安装会补上 tree_sha256）。
        return True
    if not expected:
        return False
    try:
        actual = _sha256_tree(pkg.path, skip_data=True, skip_config=True).lower()
    except OSError:  # pragma: no cover - 读文件失败按不可信处理
        logger.warning("校验官方插件 %s 内容失败", pkg.plugin_id, exc_info=True)
        return False
    if actual != expected:
        logger.warning(
            "官方插件 %s 的代码内容与安装台账不一致（可能被篡改），已降级为不可信",
            pkg.plugin_id,
        )
        return False
    return True


def trust_of(pkg: ExternalPlugin) -> tuple[bool, str]:
    """判断这个插件能不能加载，返回 ``(是否可信, 依据)``。

    依据取值：``official``（**服务端签发**的安装台账标记）/
    ``verified``（安装时 sha256 校验通过）/
    ``explicit``（用户通过安装接口显式装的）/ ``allow_unsigned``（配置放行）/ ``untrusted``。

    **不信任包内自声明的 official**：手工丢一个写 ``"official": true`` 的目录即可免签名加载，
    那是安全漏洞。official 只由内置插件（随主程序编译）或**服务端写入且带签发标记**的
    安装台账决定（``official_source == "server"`` 或非空 ``signed_by``，见 ``_server_official``）。
    P4-1 起 ``install_package`` 一律写 ``official: false``，不再从包内 manifest 取值；
    旧版安装留下的 ``official: true`` / ``trust: official`` 没有签发标记 → **自动失效**：
    有安装记录（sha256/installed_at/source）的按 verified/explicit 降级加载，
    裸 ``official`` 字段视为不可信（fail closed）。
    """
    record = _read_ledger().get(pkg.plugin_id) or {}
    if _server_official(record):
        if not _server_official_healthy(pkg, record):
            return False, "untrusted"
        return True, "official"
    trust = str(record.get("trust") or "").strip().lower()
    if trust in ("verified", "explicit"):
        return True, trust
    official_flag = record.get("official")
    official_truthy = official_flag is True or (
        isinstance(official_flag, str) and official_flag.strip().lower() == "true"
    )
    if trust == "official" or official_truthy:
        # 旧版安装接口曾把包内 official:true 写成 trust=official / official=true。
        # P4 起没有服务端签发标记的 official 一律**自动失效**：
        # - 有安装记录（sha256 / installed_at / source）→ 按已装包降级加载
        #   （有 sha256 算 verified，否则 explicit），不阻塞用户已装的插件；
        # - 裸 official 字段、没有安装记录 → 视为不可信（fail closed）。
        sha = str(record.get("sha256") or "").strip()
        has_install_record = bool(sha or record.get("installed_at") or record.get("source"))
        if trust == "official" or has_install_record:
            return True, ("verified" if sha else "explicit")
        return False, "untrusted"
    if config.plugins_allow_unsigned:
        return True, "allow_unsigned"
    return False, "untrusted"


#: 只有这个字段值才代表「服务端签发的官方」；包内 manifest 和用户安装都写不出来。
SERVER_OFFICIAL_SOURCE = "server"


def _server_official(record: dict) -> bool:
    """台账里的 official 是否**由服务端写入**（旧版用户的 official:true 不算）。

    判定条件：``official`` 为真 **且** 带服务端签发标记——
    ``official_source == "server"`` 或非空 ``signed_by``。
    没有标记的旧台账一律不认（P4-1 的后续清理），避免历史自封记录继续生效。
    """
    official_flag = record.get("official")
    official_str = isinstance(official_flag, str) and official_flag.strip().lower() == "true"
    if not (official_flag is True or official_str):
        return False
    source = str(record.get("official_source") or "").strip().lower()
    signed_by = str(record.get("signed_by") or "").strip()
    return source == SERVER_OFFICIAL_SOURCE or bool(signed_by)


def install_record(plugin_id: str) -> dict:
    """读某个插件的安装台账（没有返回空 dict；只读，不触发预装）。"""
    return dict(_read_ledger().get(str(plugin_id or "").strip()) or {})


def is_official_package_id(plugin_id: str) -> bool:
    """``official_plugins/<id>/`` 是否是随主程序发布的官方包源。"""
    plugin_id = str(plugin_id or "").strip()
    if not plugin_id or not _ID_RE.match(plugin_id):
        return False
    src = official_plugins_source_root() / plugin_id
    return src.is_dir() and (src / MANIFEST_NAME).is_file()


def is_preinstalled_official(plugin_id: str) -> bool:
    """这个插件是不是**随主程序预装**的官方插件（卸载语义不同）。

    判定条件（三者同时成立）：台账带服务端 official 标记 + ``source == "preinstalled"``。
    预装插件可以停用（PATCH enable/disable），但**不能卸载**：``DELETE /plugins/{id}``
    返回 400「预装官方插件只能停用」（见 ``api/system.py``）。

    从市场升级/重装过的同名插件，``source`` 会变成 ``market``（台账更新），因此
    不再算「预装」；它仍然是 official（信任级别不变）。
    """
    record = _read_ledger().get(str(plugin_id or "").strip()) or {}
    if not _server_official(record):
        return False
    return str(record.get("source") or "").strip().lower() == PREINSTALL_SOURCE


def verify_signature(manifest: dict, plugin_path: Path, public_key: Optional[str] = None) -> str:
    """签名校验钩子（**本轮没有实现算法**）。

    返回 ``skipped``（没有公钥，跳过）/ ``ok`` / ``unsupported``（配了公钥但校验没实现）。
    没公钥就跳过，绝不说「已校验」——见手册「信任边界」。
    """
    if not public_key:
        return "skipped"
    if not manifest.get("signature"):
        return "unsupported"
    # 真做的时候：用公钥验 <plugin_path> 的摘要与 manifest["signature"] 是否匹配。
    # 现在返回 unsupported，让调用方明确报错，而不是静默放行。
    return "unsupported"


# ---------------------------------------------------------------- 安装


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sha256_tree(root: Path, *, skip_data: bool = False, skip_config: bool = False) -> str:
    """算「包内容」的稳定摘要（预装没有 zip 文件，用它写台账 sha256）。

    按相对路径排序，逐个混入 ``相对路径 + \\0 + 文件字节 + \\0``；跳过
    ``__pycache__`` / ``*.pyc``（它们随 Python 版本变化，不该影响包摘要）。
    ``skip_data=True`` 时跳过第一段是 ``data`` 的目录（运行期数据，属于用户）。
    """
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        rel_parts = path.relative_to(root).parts
        if "__pycache__" in rel_parts or path.name.endswith(".pyc"):
            continue
        if skip_data and rel_parts and rel_parts[0].lower() == DATA_DIR_NAME:
            continue
        if skip_config and rel_parts == (CONFIG_NAME,):
            # 用户设置不属于插件代码；官方插件的 config.json 不能把自身降级为不可信。
            continue
        digest.update("/".join(rel_parts).encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def _contains_symlink(root: Path) -> bool:
    """源目录里是否有符号链接（P2-4/P3：拒绝跟随链接，避免把源外文件带进安装目录）。"""
    try:
        if root.is_symlink():
            return True
        for path in root.rglob("*"):
            if path.is_symlink():
                return True
    except OSError:  # pragma: no cover - 读目录失败按「有链接」保守处理
        return True
    return False


def _tree_stats(root: Path) -> tuple[int, int]:
    """源目录的 ``(文件数, 总字节数)``（预装也套 20MB/5000 条上限）。"""
    files = 0
    total = 0
    for path in root.rglob("*"):
        if path.is_file():
            files += 1
            total += path.stat().st_size
    return files, total


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _staging_dir() -> Path:
    """在 plugins 根目录下建临时目录（同一个文件系统，才能 os.replace 原子替换）。"""
    root = plugins_root()
    root.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix=".staging-", dir=str(root)))


def _extract_zip(zip_path: Path, dest: Path) -> bool:
    """解压 zip 到 ``dest``，返回是否跳过了包里的 ``data/``。

    防目录穿越：成员路径里出现 ``..`` 或解析后跑出 ``dest`` 一律拒绝。
    """
    skipped_data = False
    total = 0
    try:
        zf = zipfile.ZipFile(zip_path)
    except (zipfile.BadZipFile, OSError) as exc:
        raise AppError(f"不是有效的 zip 压缩包：{exc}") from exc
    with zf:
        infos = [i for i in zf.infolist() if not i.is_dir()]
        if len(infos) > _MAX_ZIP_ENTRIES:
            raise AppError(f"压缩包里文件太多（{len(infos)} 个），拒绝安装")
        for info in infos:
            name = info.filename.replace("\\", "/")
            if name.startswith("__MACOSX/") or name.rsplit("/", 1)[-1] in (".DS_Store", "Thumbs.db"):
                continue
            parts = tuple(p for p in name.split("/") if p not in ("", "."))
            if not parts:
                continue
            if ".." in parts:
                raise AppError(f"压缩包里有非法路径：{info.filename}")
            if parts[0].lower() == DATA_DIR_NAME:
                # 运行期数据不该进安装包；旧版本的 data/ 由安装流程自己保留
                # （大小写不敏感：Windows 上 Data/ 不能被当成代码落进安装目录）
                skipped_data = True
                continue
            target = dest.joinpath(*parts)
            try:
                target.resolve().relative_to(dest.resolve())
            except ValueError:
                raise AppError(f"压缩包里有非法路径：{info.filename}") from None
            target.parent.mkdir(parents=True, exist_ok=True)
            # 按**实际写入字节**计数：zip 头里声明的 file_size 可以伪造（zip 炸弹）
            with zf.open(info) as src, open(target, "wb") as out:
                while True:
                    chunk = src.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > _MAX_ZIP_BYTES:
                        out.close()
                        try:
                            target.unlink()
                        except OSError:
                            pass
                        raise AppError("压缩包解压后超过 20MB，拒绝安装")
                    out.write(chunk)
    return skipped_data


def _find_manifest_root(dest: Path) -> Path:
    """在解压结果里找插件目录：根目录直接有 plugin.json，或唯一子目录里有。"""
    if (dest / MANIFEST_NAME).is_file():
        return dest
    candidates = [
        p
        for p in sorted(dest.iterdir())
        if p.is_dir() and not p.name.startswith(".") and (p / MANIFEST_NAME).is_file()
    ]
    if not candidates:
        raise AppError(f"压缩包里没找到 {MANIFEST_NAME}（应放在压缩包根目录或单个子目录里）")
    if len(candidates) > 1:
        names = "、".join(p.name for p in candidates)
        raise AppError(f"压缩包里有多个插件目录（{names}），一次只能装一个")
    return candidates[0]


def _stage_ignore(_directory: str, names: list[str]) -> set[str]:
    """copytree 忽略规则：``data/``（大小写不敏感）、pycache、*.pyc。"""
    return {
        name
        for name in names
        if name.lower() == DATA_DIR_NAME
        or name == "__pycache__"
        or name.endswith(".pyc")
    }


def _stage_from_dir(src_dir: Path) -> tuple[Path, bool]:
    """把本地目录拷进 plugins 根下的临时目录（跳过 data/），返回 (包目录, 是否跳过 data)。

    - 拒绝符号链接（P2-4：不跟随链接，避免把源外文件带进安装目录）；
    - 复制/中途失败时清掉自己的 staging 目录（P3-2：不留 ``.staging-*`` 垃圾）。
    """
    if not src_dir.is_dir():
        raise AppError(f"目录不存在：{src_dir}")
    if _contains_symlink(src_dir):
        raise AppError(f"插件目录包含符号链接，拒绝安装/预装：{src_dir}")
    staging = _staging_dir()
    pkg_root = staging / "pkg"
    skipped_data = any(
        child.name.lower() == DATA_DIR_NAME for child in src_dir.iterdir()
    )
    try:
        shutil.copytree(src_dir, pkg_root, ignore=_stage_ignore)
    except OSError as exc:
        shutil.rmtree(staging, ignore_errors=True)
        raise AppError(f"复制插件目录失败：{exc}") from exc
    return pkg_root, skipped_data


def _replace_atomically(staged: Path, plugin_id: str, *, force: bool = False) -> dict:
    """把 ``staged`` 目录原子替换到 ``storage/plugins/<id>/``，旧版本备份成 ``<id>.bak``。

    失败必须回滚：先备份、再替换，替换失败就把备份换回来，**不能把已装好的版本搞坏**。

    ``force=True``（仅预装自愈用）：即使目标目录不是合法插件（篡改/半删残留），
    也允许替换——预装官方目录的唯一事实来源是随程序发布的包源，``data/`` 仍会搬回。
    普通安装保持严格：不覆盖「不是插件却有用户数据」的目录。
    """
    root = plugins_root()
    target = root / plugin_id
    backup = root / f"{plugin_id}{BACKUP_SUFFIX}"

    if target.is_dir() and not force:
        names = {p.name for p in target.iterdir()}
        # 目录里已经有东西、但既不是插件也不是「卸载后只剩 data/」的残留 —— 拒绝覆盖，
        # 免得把用户数据（比如英语插件历史遗留的 papers/）当成旧版本打进 .bak
        if MANIFEST_NAME not in names and not names <= {DATA_DIR_NAME}:
            raise AppError(
                f"{plugin_id} 的目录里已经有数据但不是插件（缺少 {MANIFEST_NAME}），"
                f"为避免覆盖用户数据已拒绝安装：{target}；"
                "请先备份并挪走这个目录，或用别的插件 id"
            )

    if backup.exists():
        shutil.rmtree(backup, ignore_errors=True)
    had_previous = target.exists()
    if had_previous:
        try:
            os.replace(target, backup)
        except OSError as exc:
            raise AppError(f"备份旧版本失败，未做任何改动：{exc}") from exc

    try:
        os.replace(staged, target)
    except OSError as exc:
        if had_previous and backup.exists():
            try:
                os.replace(backup, target)
            except OSError:  # pragma: no cover - 极端情况
                logger.error("回滚 %s 失败，旧版本留在 %s", plugin_id, backup, exc_info=True)
        raise AppError(f"安装 {plugin_id} 失败，已回滚到原版本：{exc}") from exc

    data_moved = False
    old_data = backup / DATA_DIR_NAME
    if had_previous and old_data.is_dir() and not (target / DATA_DIR_NAME).exists():
        try:
            os.replace(old_data, target / DATA_DIR_NAME)
            data_moved = True
        except OSError:
            logger.warning(
                "插件 %s 的旧数据没搬过来，仍在 %s，请手动移回", plugin_id, old_data, exc_info=True
            )

    return {"had_previous": had_previous, "backup": str(backup) if had_previous else None, "data_moved": data_moved}


def _preinstall_ledger_record(manifest: dict, package_sha256: str) -> dict:
    return {
        "version": manifest["version"],
        "api_version": manifest["api_version"],
        "source": PREINSTALL_SOURCE,
        "trust": "official",
        # 服务端签名标记：只有预装/市场官方安装这两条服务端路径会写
        "official": True,
        "official_source": SERVER_OFFICIAL_SOURCE,
        "sha256": package_sha256,
        # 安装目录代码树摘要（加载前校验；预装时与 sha256 相同，因为 sha256 就是树摘要）
        "tree_sha256": package_sha256,
        "installed_at": _now(),
    }


def _preinstall_repair_reason(plugin_id: str, record: dict) -> str:
    """检查已存在的安装目录是否健康；返回修复原因（空串 = 健康，跳过）。

    P1-3：预装不能「target 存在就跳过」——台账丢失 / 半删 / 只剩 data/ / 代码被
    篡改都要自愈。健康条件：

    - 目录里有合法 ``plugin.json`` 且 id 匹配；
    - 台账是服务端 official；
    - 预装来源（``source == preinstalled``）时，目录内容树摘要必须与台账 sha256 一致。
    - 市场官方升级过（``source == market``）的目录不按包源覆盖（升级是用户意图）。
    """
    target = plugin_dir(plugin_id)
    if not target.exists():
        return "安装目录不存在"
    if not target.is_dir():
        return "安装路径不是目录"
    if not (target / MANIFEST_NAME).is_file():
        return "缺少 plugin.json（半删除 / 只剩 data 残留）"
    installed_manifest, err = read_manifest(target)
    if err or installed_manifest is None or str(installed_manifest.get("id")) != plugin_id:
        return f"安装目录清单不合法（{err or 'id 不匹配'}）"
    if not _server_official(record):
        return "安装台账缺失或不是服务端官方记录"
    source = str(record.get("source") or "").strip().lower()
    if source == PREINSTALL_SOURCE:
        expected = str(record.get("sha256") or "").strip().lower()
        try:
            actual = _sha256_tree(target, skip_data=True).lower()
        except OSError:  # pragma: no cover - 读失败按需要修复处理
            return "读取安装目录失败"
        if not expected or actual != expected:
            return "安装目录内容与预装台账不一致（可能被篡改）"
    return ""


def preinstall_official_plugins() -> dict:
    """首次启动预装官方插件（幂等 + 自愈；失败只 warning，绝不阻断启动）。

    对 ``backend/official_plugins/<id>/``（经 ``core.paths.resource_dir()`` 解析，
    兼容开发/PyInstaller/Android 布局）里的每个插件包：

    - 目标不存在 → 复制代码（跳过 ``data/`` / ``__pycache__``）并写官方台账；
    - 目标存在但**台账缺失/非 official、缺 plugin.json、只剩 data/、或代码与台账
      摘要不一致** → 用包源重新 stage 覆盖（保留 ``data/``）并重写台账（P1-3 自愈）；
    - 目标健康 → 跳过（幂等；市场官方升级过的目录不降级覆盖）；
    - 复制/写台账失败 → 只记 ``report.errors[]`` + 进程 warning，下次启动自动重试；
    - 源目录缺失/不可读 → **明确 warning**（打包漏了 official_plugins 不能静默，P1-4）；
    - 默认启用：预装**不写** ``plugins.external.<id>``，用户停用后重启不会复活。

    返回 ``{"installed": [...], "repaired": [...], "skipped": [...], "errors": [...]}``。
    """
    report: dict = {"installed": [], "repaired": [], "skipped": [], "errors": []}
    source_root = official_plugins_source_root()
    if not source_root.is_dir():
        message = (
            f"官方插件包源目录不存在：{source_root}（打包/Android 资源可能漏了 "
            f"{OFFICIAL_PLUGINS_DIRNAME}/，官方插件不会被预装）"
        )
        report["errors"].append({"plugin_id": "*", "error": message})
        logger.warning(message)
        return report
    try:
        candidates = sorted(source_root.iterdir())
    except OSError as exc:  # pragma: no cover - 权限/盘符异常
        report["errors"].append({"plugin_id": "*", "error": f"读取官方插件目录失败：{exc}"})
        logger.warning("读取官方插件目录失败（不影响启动）：%s", exc)
        return report

    for src in candidates:
        if not src.is_dir() or src.name.startswith((".", "_")):
            continue
        plugin_id = src.name
        try:
            manifest, err = read_manifest(src)
            if err or manifest is None:
                raise AppError(f"插件清单不合法：{err}")
            if str(manifest["id"]) != plugin_id:
                raise AppError(
                    f"plugin.json 的 id={manifest['id']} 与目录名 {plugin_id} 不一致"
                )
            if plugin_id in _builtin_ids():
                report["skipped"].append(
                    {"plugin_id": plugin_id, "reason": "与内置插件同 id，交给内置加载"}
                )
                continue

            # 源包安全约束（P2-4/P3-5）：拒绝符号链接 + 20MB/5000 文件上限
            if _contains_symlink(src):
                raise AppError("官方插件包源包含符号链接，拒绝预装")
            file_count, total_bytes = _tree_stats(src)
            if file_count > _MAX_ZIP_ENTRIES:
                raise AppError(f"官方插件包源文件太多（{file_count} 个），拒绝预装")
            if total_bytes > _MAX_ZIP_BYTES:
                raise AppError(
                    f"官方插件包源超过 {_MAX_ZIP_BYTES // (1024 * 1024)}MB，拒绝预装"
                )

            record = _read_ledger().get(plugin_id) or {}
            repair_reason = _preinstall_repair_reason(plugin_id, record)
            if not repair_reason:
                report["skipped"].append(
                    {
                        "plugin_id": plugin_id,
                        "reason": "已是最新官方预装（幂等跳过）",
                        "source": str(record.get("source") or ""),
                    }
                )
                continue

            # 复制到 plugins 根目录下的临时目录再原子替换（同一文件系统，避免半装目录）
            cleanup_root: Optional[Path] = None
            try:
                staged_root, _skipped_data = _stage_from_dir(src)
                cleanup_root = staged_root.parent
                # force=True：目标可能是被篡改/半删的残留，预装是官方目录的事实来源
                _replace_atomically(staged_root, plugin_id, force=True)
            finally:
                if cleanup_root is not None:
                    shutil.rmtree(cleanup_root, ignore_errors=True)

            target = plugin_dir(plugin_id)
            package_sha256 = _sha256_tree(target, skip_data=True)
            ledger_record = _preinstall_ledger_record(manifest, package_sha256)
            if not _record_install(plugin_id, ledger_record):
                raise AppError("写安装台账失败（下次启动会重试，预装目录已就位）")
            saved = _read_ledger().get(plugin_id) or {}
            if str(saved.get("sha256") or "") != package_sha256:
                raise AppError("安装台账写入校验失败（下次启动会重试）")

            item = {
                "plugin_id": plugin_id,
                "version": manifest["version"],
                "sha256": package_sha256,
                "path": str(target),
            }
            existed = bool(record) or repair_reason != "安装目录不存在"
            if existed:
                item["reason"] = repair_reason
                report["repaired"].append(item)
                logger.info(
                    "官方插件已自愈预装：%s v%s（%s）→ %s",
                    plugin_id,
                    manifest["version"],
                    repair_reason,
                    target,
                )
            else:
                report["installed"].append(item)
                logger.info(
                    "官方插件已预装：%s v%s → %s", plugin_id, manifest["version"], target
                )
        except Exception as exc:  # noqa: BLE001 - 预装失败不能拖垮启动
            report["errors"].append({"plugin_id": plugin_id, "error": str(exc)})
            logger.warning("官方插件 %s 预装失败（不影响启动）：%s", plugin_id, exc)
    return report


def peek_package_manifest(package: Path) -> tuple[Optional[dict], Optional[str]]:
    """只读地解析插件包（zip）里的 ``plugin.json``，**不落盘到 storage**。

    市场安装必须先确认「下载到的包 id == 请求的 plugin_id」，否则一个被控市场/中间人
    可以让「安装 demo」的请求实际替换预装官方插件（P1-2）。返回 ``(manifest, error)``。
    目录包直接读；zip 包按安装同款安全规则解压到临时目录后读清单。
    """
    package = Path(package)
    if package.is_dir():
        return read_manifest(package)
    if not package.is_file():
        return None, f"插件包不存在：{package}"
    staging = _staging_dir()
    try:
        _extract_zip(package, staging)
        root = _find_manifest_root(staging)
        return read_manifest(root)
    except AppError as exc:
        return None, exc.message
    except OSError as exc:  # pragma: no cover - 极端 IO 异常
        return None, f"读取插件包失败：{exc}"
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def install_package(
    package: Path,
    *,
    source: str = "local",
    expected_sha256: Optional[str] = None,
    public_key: Optional[str] = None,
    official: bool = False,
    expected_plugin_id: Optional[str] = None,
) -> dict:
    """安装一个「已经拿到的」插件包（zip 或目录）。

    远端安装将来只需要补「下载」一步，然后调这个函数——校验/替换/回滚全在这里。
    返回安装结果 dict（**不负责 reload**，调用方 reload 后一起返回状态）。

    ``expected_plugin_id``：市场安装必须传「请求的 plugin_id」；包内 manifest.id
    与之不一致 → 400 拒绝（P1-2：防止「装 demo」实际替换预装官方插件）。

    ``official=True`` 只允许**服务端官方分发**用（当前唯一入口是
    ``POST /system/plugins/market/install``：市场声明 official + sha256 校验通过）。
    绝不允许从包内 ``plugin.json`` 读取 official（P4-1：自封官方 = 提权）：
    这里要求 ``source == "market"`` 且提供了 ``expected_sha256`` 且实际校验通过，
    否则降级为普通安装（日志 warning），台账不写服务端 official 标记。
    """
    package = Path(package)
    official_requested = bool(official)
    expected_plugin_id = str(expected_plugin_id or "").strip() or None
    plugins_root().mkdir(parents=True, exist_ok=True)

    if package.is_dir():
        package_sha256 = ""
        staged_root, skipped_data = _stage_from_dir(package)
        cleanup_root = staged_root.parent
    elif package.is_file():
        package_sha256 = _sha256_file(package)
        staging = _staging_dir()
        cleanup_root = staging
        try:
            skipped_data = _extract_zip(package, staging)
            staged_root = _find_manifest_root(staging)
        except AppError:
            shutil.rmtree(staging, ignore_errors=True)
            raise
        except OSError as exc:
            shutil.rmtree(staging, ignore_errors=True)
            raise AppError(f"解压失败：{exc}") from exc
    else:
        raise AppError(f"插件包不存在：{package}")

    try:
        if expected_sha256 and not package_sha256:
            raise AppError("指定了 sha256 但安装源是目录，无法校验；请改用 zip 包安装")
        if expected_sha256 and package_sha256:
            if package_sha256.lower() != expected_sha256.strip().lower():
                raise AppError(
                    "插件包 sha256 校验失败（可能下载损坏或被替换）："
                    f"期望 {expected_sha256}，实际 {package_sha256}"
                )

        manifest, err = read_manifest(staged_root)
        if err:
            raise AppError(f"插件清单不合法：{err}")
        assert manifest is not None
        plugin_id = str(manifest["id"])

        # P1-2：市场请求的是 A，包内却是 B → 拒绝（否则可替换任意同机插件，含预装官方）
        if expected_plugin_id and plugin_id != expected_plugin_id:
            raise AppError(
                f"安装包内的插件 id「{plugin_id}」与请求的「{expected_plugin_id}」不一致，"
                "已拒绝安装（包可能被替换或市场返回错误）",
                status_code=400,
                code="PLUGIN_ID_MISMATCH",
            )

        # 内置插件的目录（storage/plugins/english/）是它自己的数据区（卷子、音频）。
        # 外部包用同名 id 装进去会污染这些数据；而且扫描时会被当数据区跳过 ——
        # 装了不加载、status 里也看不到，用户只会以为「装成功了但没反应」。
        # 所以这里直接拒绝，别让它落地。
        if plugin_id in _builtin_ids():
            raise AppError(
                f"插件 id「{plugin_id}」与内置插件重名，不能作为外部插件安装；"
                "请换一个 id 重新打包（内置插件想停用，到设置 → 插件里关掉即可）"
            )

        # P2-7：预装官方插件的「升级/替换」只能走 official 渠道。非官方包（本地 zip、
        # 自填 sha256 的 verified 包）不得静默覆盖官方目录——否则一次安装就把
        # 「不可卸载的官方」降级成可卸载的第三方代码。
        if not official and is_preinstalled_official(plugin_id):
            raise AppError(
                f"{plugin_id} 是预装官方插件，只能通过官方渠道（市场 official + 签名校验）"
                "升级/替换；已拒绝这次非官方安装",
                status_code=400,
                code="OFFICIAL_PLUGIN_REQUIRES_OFFICIAL_UPGRADE",
            )

        entry_path = staged_root / _entry_relative(str(manifest["entry"]))
        if not entry_path.is_file():
            raise AppError(f"清单里的 entry 指向的文件不存在：{manifest['entry']}")

        signature = verify_signature(manifest, staged_root, public_key)
        if signature == "unsupported":
            raise AppError(
                "这个插件声明了签名，但签名校验尚未实现；请改用 sha256 校验，"
                "或让插件作者提供 official 包"
            )

        # 信任级别：sha256 校验通过 > 用户显式安装（安装接口本身就是明确动作）。
        # **绝不从包内 manifest 读取 official**（P4-1）：任意安装包写 "official": true
        # 就能自封官方、拿到 prompt override / host_ui / 提示词技能信任，这是提权不是声明。
        # official 只能来自服务端官方分发：调用方（市场安装入口）显式传 official=True，
        # 且必须 source="market" + sha256 已校验通过；否则一律降级并打 warning。
        if expected_sha256:
            trust = "verified"
        else:
            trust = "explicit"

        official = bool(official) and str(source or "").strip().lower() == "market"
        official = official and bool(expected_sha256) and bool(package_sha256)
        if official:
            trust = "official"
        elif official_requested:
            logger.warning(
                "插件 %s 的官方标记被忽略：只有「来源 market + 提供 sha256 且校验通过」"
                "的安装才允许写服务端 official 台账",
                plugin_id,
            )

        replaced = _replace_atomically(staged_root, plugin_id)
    finally:
        shutil.rmtree(cleanup_root, ignore_errors=True)

    install_record: dict = {
        "version": manifest["version"],
        "api_version": manifest["api_version"],
        "source": source,
        "trust": trust,
        # official 只由服务端官方分发写入；包内自声明不可信（P4-1）。
        "official": bool(official),
        "sha256": package_sha256,
        # 安装目录代码树摘要：加载前校验（P2-1，市场 official 被篡改也 fail-closed）
        "tree_sha256": _sha256_tree(plugin_dir(plugin_id), skip_data=True),
        "installed_at": _now(),
    }
    if official:
        # 服务端签发标记：trust_of 只认带这个标记的 official（见 _server_official）
        install_record["official_source"] = SERVER_OFFICIAL_SOURCE
    _record_install(plugin_id, install_record)

    logger.info(
        "外部插件已安装：%s v%s（来源 %s，信任 %s%s）",
        plugin_id,
        manifest["version"],
        source,
        trust,
        "，官方" if official else "",
    )
    return {
        "plugin_id": plugin_id,
        "name": manifest["name"],
        "version": manifest["version"],
        "api_version": manifest["api_version"],
        "source": source,
        "trust": trust,
        # 安装结果里的 official 与台账一致：只有服务端官方分发才是 True；
        # 包内声明只作为展示信息（``manifest.official``），不参与信任判定。
        "official": bool(official),
        "installed_to": str(plugin_dir(plugin_id)),
        "backup": replaced["backup"],
        "upgraded": replaced["had_previous"],
        "data_moved": replaced["data_moved"],
        "data_kept": (plugin_dir(plugin_id) / DATA_DIR_NAME).is_dir(),
        "skipped_data_in_package": skipped_data,
        "sha256": package_sha256,
        "message": f"插件 {manifest['name']} v{manifest['version']} 安装成功",
    }


def install_from_zip(
    zip_path: Path,
    *,
    source: str = "local",
    expected_sha256: Optional[str] = None,
    official: bool = False,
    expected_plugin_id: Optional[str] = None,
) -> dict:
    """从 zip 安装（上传 / 本地文件 / 市场下载）。

    ``official=True`` 仅市场官方分发入口使用；见 :func:`install_package` 的校验条件。
    """
    return install_package(
        Path(zip_path),
        source=source,
        expected_sha256=expected_sha256,
        official=official,
        expected_plugin_id=expected_plugin_id,
    )


def install_from_directory(
    src_dir: Path,
    *,
    source: str = "local",
    expected_sha256: Optional[str] = None,
    official: bool = False,
    expected_plugin_id: Optional[str] = None,
) -> dict:
    """从本地目录安装（用户把目录丢在别处，指定路径装进来）。"""
    return install_package(
        Path(src_dir),
        source=source,
        expected_sha256=expected_sha256,
        official=official,
        expected_plugin_id=expected_plugin_id,
    )


def install_from_remote(
    server_url: str,
    plugin_id: str,
    *,
    version: Optional[str] = None,
    expected_sha256: Optional[str] = None,
    public_key: Optional[str] = None,
) -> dict:
    """从插件服务器安装（**本轮只留骨架，不实现网络**）。

    将来要补的只有「下载」这一步，其余全复用 :func:`install_package`：

    1. ``GET <server_url>/plugins/index.json`` 拿清单（协议见手册「外部插件」一节）；
    2. 挑出 ``id == plugin_id``（``version`` 给定时必须是这一版）；
    3. 下载 ``download_url`` 到临时文件，校验 ``sha256``（可选 ``signature``）；
    4. ``install_package(临时文件, source="remote", expected_sha256=..., public_key=...)``；
    5. 调用方 ``plugin_registry.reload()``。

    下载要用流式写文件 + 上限（别把整个包读进内存），并只信任 https。
    """
    raise NotImplementedError(
        "远端安装尚未实现：本轮只提供安装骨架（下载 → 校验 sha256 → 解压 → 校验清单 → "
        "原子替换 → reload），请先用本地上传 zip 或指定目录安装。"
    )


# ---------------------------------------------------------------- 卸载


def forget_install(plugin_id: str) -> None:
    """清掉某个插件的安装台账记录（幂等；F10-4）。

    卸载接口即使遇到「代码目录已不存在（404）」也必须调用它：``_purge_plugin_local_data``
    会先删掉整个 ``plugins/<id>``（含代码），随后 ``uninstall`` 永远 404，
    旧台账里的 ``verified/explicit`` 会让手工丢回的同名目录绕过加载门禁。
    """
    plugin_id = str(plugin_id or "").strip()
    if not _ID_RE.match(plugin_id):
        return
    _forget_install(plugin_id)


def uninstall(plugin_id: str) -> dict:
    """卸载外部插件：删代码，**保留 ``data/``**。

    返回 ``{removed_code, data_kept, path, message}``；没装过就报 404 语义的 AppError。
    **预装官方插件不允许卸载**（可停用不可卸载）：返回 400 明确错误，调用方
    （``DELETE /system/plugins/{id}``）也先做同一个判断，这里再兜一层。
    """
    plugin_id = str(plugin_id or "").strip()
    if not _ID_RE.match(plugin_id):
        raise AppError(f"插件 id 不合法：{plugin_id}")
    if is_preinstalled_official(plugin_id) or (
        is_official_package_id(plugin_id) and not install_record(plugin_id)
    ):
        raise AppError(
            f"{plugin_id} 是预装官方插件，只能停用不能卸载；"
            f"请用 PATCH /api/v1/system/plugins/{plugin_id} 传 enabled=false",
            status_code=400,
            code="OFFICIAL_PLUGIN_PREINSTALLED",
        )
    target = plugin_dir(plugin_id)
    if not target.is_dir():
        # 目录已经不在了：台账也可能残留，顺手清掉再报 404（幂等卸载路径）
        _forget_install(plugin_id)
        raise AppError(f"没有安装这个外部插件：{plugin_id}", status_code=404)

    data_dir = target / DATA_DIR_NAME
    has_data = data_dir.is_dir() and any(data_dir.iterdir())
    try:
        if has_data:
            for child in target.iterdir():
                if child.name == DATA_DIR_NAME:
                    continue
                if child.is_dir():
                    shutil.rmtree(child)
                else:
                    child.unlink()
        else:
            shutil.rmtree(target)
    except OSError as exc:
        raise AppError(f"删除插件代码失败：{exc}") from exc

    _forget_install(plugin_id)
    logger.info("外部插件已卸载：%s（data/ %s）", plugin_id, "保留" if has_data else "无")
    return {
        "plugin_id": plugin_id,
        "removed_code": True,
        "data_kept": has_data,
        "path": str(target),
        "message": (
            f"已卸载 {plugin_id}，代码已删除，data/ 目录保留"
            if has_data
            else f"已卸载 {plugin_id}，目录已删除"
        ),
    }
