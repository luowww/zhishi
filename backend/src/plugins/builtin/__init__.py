"""内置插件（领域包）。

每个插件是 ``builtin/<id>/`` 下一个 Python 包，必须提供：

- ``PLUGIN``：元数据字典（id / name / description / default_enabled）
- ``register(api)``：用 ``plugins.api.PluginAPI`` 注册路由、工具、钩子、提示词

可选：同目录放一份 ``plugin.json``（和外部插件同一个清单格式），补上
``version`` / ``api_version`` / ``official`` / ``permissions`` 这些 PLUGIN 字典里没有的字段。
这样设置页里「随包发布的官方插件」和「装进来的插件」能显示同一套信息。

**官方插件默认不放这里**（P5 起）：需要「预装常驻 + 用户可勾选 + 市场可升级」
的官方插件放 ``backend/official_plugins/<id>/``，由
``plugins.external.preinstall_official_plugins()`` 首次启动预装成外部插件
（能停用、能从市场升级，台账 ``official``）。``builtin`` 只留必须随进程编译、
不可卸载的老形态插件（英语核心 ``english``）。

``config.yml`` 里用 ``plugins.builtin.<id>: true/false`` 开关。
不在清单里的插件不会被导入，所以写坏一个插件不会影响后端启动。
"""

from __future__ import annotations

import importlib
import json
import logging
from pathlib import Path
from typing import Iterator

logger = logging.getLogger(__name__)

_PKG_DIR = Path(__file__).parent

# 内置插件清单。新增插件时在这里登记，并按需在 config.yml.example 里加开关示例。
# 官方插件（官方 reference 生词本等）不在这里：见 backend/official_plugins/ +
# external.preinstall_official_plugins()（预装成外部插件，可停用、可市场升级）。
BUILTIN_PLUGINS: tuple[str, ...] = ("english", "doc_demo")


def _read_manifest(plugin_id: str) -> dict:
    """读内置插件目录下的 ``plugin.json``（可选）：版本号 / official / 权限声明。"""
    path = _PKG_DIR / plugin_id / "plugin.json"
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("内置插件 %s 的 plugin.json 读不出来，已忽略", plugin_id)
        return {}
    return data if isinstance(data, dict) else {}


def iter_builtin() -> Iterator[tuple[str, dict, object]]:
    """逐个产出 (plugin_id, PLUGIN 元数据, register 函数)。

    ``plugin.json`` 里的字段会并进元数据，但 **PLUGIN 字典优先**
    （代码里写死的 id/name 永远是权威，清单只是补版本与标记）。

    导入失败只记日志——插件写错不该拖垮后端。
    """
    for plugin_id in BUILTIN_PLUGINS:
        try:
            module = importlib.import_module(f"{__name__}.{plugin_id}")
        except Exception:
            logger.warning("内置插件 %s 导入失败，已跳过", plugin_id, exc_info=True)
            continue
        meta = getattr(module, "PLUGIN", None)
        register = getattr(module, "register", None)
        if not isinstance(meta, dict) or not callable(register):
            logger.warning("内置插件 %s 缺少 PLUGIN 元数据或 register()", plugin_id)
            continue
        merged = {**_read_manifest(plugin_id), **meta}
        merged.setdefault("official", True)  # 随包发布的都是官方插件
        yield plugin_id, merged, register
