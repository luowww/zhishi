"""资料类型（领域表）注册：校验 + 快照聚合。

插件用 ``api.material_kind(...)`` 声明「我的插件认识哪类资料」（例如
``english_exam_paper`` / 「英语试卷」）。宿主在文档解析完成后拿**所有启用插件**
声明的类型去问 LLM「这份资料属于哪类」，命中后把活交给该类型的 handler
（``api.material_handler``）。完整时序见 ``docs/plugins/plugin-material-pipeline.md``。

本模块只做三件事（不碰数据库、不碰 LLM）：

1. **校验** ``build_kind``：``kind_id`` / title / description / examples / priority；
2. **聚合快照** ``collect``：从已加载的 ``PluginAPI`` 列表生成只读条目；类型数据
   跟着插件对象走（停用/卸载 = 从 registry 的快照里消失），与 ``api.prompt`` /
   ``api.skill`` 完全同一套生命周期写法；
3. 全局 ``kind_id`` 唯一性由 registry 在注册时检查（见 ``PluginAPI.material_kind``
   的 ``_material_kind_owners``）。

边界（与 docs 一致）：

- 类型是**宿主可见的领域知识**：注册期必须过了 ``material`` 权限 + 信任门
  （内置 / verified / official），所以这里不接收单位置的可信度参数；
- title/description/examples 会进**分类提示词**，统一走
  ``prompt_fragments.sanitize_single_line``（控制字符/不可见字符/换行），
  而提示词里再用 JSON 编码整块数据，插件文本无法伪造提示词结构。
"""

from __future__ import annotations

import logging
import re
from typing import Any, Callable, Mapping, Optional

from ..core.errors import AppError

logger = logging.getLogger(__name__)

#: kind_id 规则（与需求一致）：小写字母/数字/下划线，1~32 位。
KIND_ID_RE = re.compile(r"^[a-z0-9_]{1,32}$")

MAX_TITLE_CHARS = 200
MAX_DESCRIPTION_CHARS = 200
MAX_EXAMPLES = 5
MAX_EXAMPLE_CHARS = 200
#: 单插件最多声明多少个资料类型（防止注册阶段把分类提示词撑爆）。
MAX_KINDS_PER_PLUGIN = 32
#: **全局**参与分类的类型上限（所有启用插件合计）。超出部分按优先级截断并记
#: warning——防止多个插件把分类提示词撑到几百 KB（见 review P2-1）。
MAX_GLOBAL_KINDS = 64

#: priority 默认值；数值越小越靠前（分类提示词里的顺序、多类型命中时的偏好）。
DEFAULT_PRIORITY = 100
MIN_PRIORITY = 0
MAX_PRIORITY = 10_000

#: 错误码（与设计文档附录 B 的插件错误码约定一致）
ERROR_INVALID = "PLUGIN_MATERIAL_INVALID"
ERROR_DUPLICATE = "PLUGIN_MATERIAL_DUPLICATE"


def fail(message: str, *, code: str = ERROR_INVALID) -> None:
    """统一的 400：插件加载阶段抛它 = 该插件加载失败（错误进插件日志/errors）。"""
    raise AppError(message, status_code=400, code=code)


def clean_kind_id(value: Any) -> str:
    """校验并返回 kind_id（小写字母/数字/下划线，1~32 位）。"""
    if not isinstance(value, str) or not KIND_ID_RE.match(value):
        fail("kind_id 必须是小写字母/数字/下划线组成的 id，长度 1~32")
    return value


def _clean_single_line(value: Any, label: str, max_chars: int) -> str:
    """必填、单行、≤max_chars、至少一个可见字符。"""
    from . import prompt_fragments

    if value is None:
        fail(f"资料类型 {label} 必填")
    try:
        return prompt_fragments.sanitize_single_line(
            value, max_chars=max_chars, path=f"资料类型 {label} ", escape_markers=False
        )
    except AppError as exc:
        # 保留具体原因（超长/多行/不可见字符），错误码统一成资料类型的
        fail(str(exc.message or exc), code=ERROR_INVALID)


def clean_examples(value: Any) -> list[str]:
    """examples：最多 5 条，每条单行 ≤200 字；保持顺序去重。"""
    if value is None:
        return []
    if isinstance(value, str):
        fail("资料类型 examples 必须是字符串数组（收到单个字符串）")
    if not isinstance(value, (list, tuple)):
        fail("资料类型 examples 必须是字符串数组")
    if len(value) > MAX_EXAMPLES:
        fail(f"资料类型 examples 最多 {MAX_EXAMPLES} 条（当前 {len(value)}）")
    out: list[str] = []
    for index, item in enumerate(value):
        text = _clean_single_line(item, f"examples[{index}]", MAX_EXAMPLE_CHARS)
        if text not in out:
            out.append(text)
    return out


def clean_priority(value: Any) -> int:
    """priority：整数（默认 100），0~10000；越小越靠前。"""
    if value is None:
        return DEFAULT_PRIORITY
    if isinstance(value, bool) or not isinstance(value, int):
        fail("资料类型 priority 必须是整数")
    if not MIN_PRIORITY <= value <= MAX_PRIORITY:
        fail(f"资料类型 priority 必须在 {MIN_PRIORITY}~{MAX_PRIORITY} 之间")
    return value


def build_kind(
    plugin_id: str,
    kind_id: Any,
    title: Any,
    description: Any,
    *,
    examples: Any = None,
    priority: Any = DEFAULT_PRIORITY,
) -> dict:
    """校验并序列化一个资料类型（注册阶段调用；非法抛 ``PLUGIN_MATERIAL_INVALID``）。"""
    return {
        "kind_id": clean_kind_id(kind_id),
        "title": _clean_single_line(title, "title", MAX_TITLE_CHARS),
        "description": _clean_single_line(description, "description", MAX_DESCRIPTION_CHARS),
        "examples": clean_examples(examples),
        "priority": clean_priority(priority),
        "plugin_id": str(plugin_id),
    }


def collect(
    apis: Mapping[str, Any],
    *,
    plugin_name: Callable[[str], str],
    limit: Optional[int] = None,
) -> list[dict]:
    """把已加载插件的类型聚合成**只读快照**（供分类提示词 / registry.status）。

    - 顺序稳定：``(priority, plugin_id, 注册顺序)``；新装插件不会改变已有类型的
      相对顺序（分类提示词前缀缓存友好）；
    - 插件已关闭（停用/卸载中）时跳过，条目里 ``enabled`` 恒为 True（读路径只返回
      启用中的插件；停用后整条消失，前端/分类立即看不到）；
    - **全局数量上限**：默认最多 :data:`MAX_GLOBAL_KINDS` 条，超出按上面的稳定顺序
      截断并记 warning（防止多插件把分类提示词撑爆）；``limit`` 传 ``None`` 可关掉上限
      （仅供排查/测试）。
    - 不读数据库、不加锁：调用方传 ``_apis`` 的 dict 快照，避免 reload 竞态。
    """
    max_entries = MAX_GLOBAL_KINDS if limit is None else int(limit)
    entries: list[dict] = []
    for plugin_id in sorted(apis):
        api = apis[plugin_id]
        if getattr(api, "closed", False):
            continue
        kinds = list(getattr(api, "material_kinds", None) or [])
        handlers = getattr(api, "material_handlers", None) or {}
        plugin_label = plugin_name(plugin_id)
        for index, kind in enumerate(kinds):
            entries.append(
                {
                    "kind_id": kind["kind_id"],
                    "title": kind["title"],
                    "description": kind["description"],
                    "examples": list(kind.get("examples") or []),
                    "priority": int(kind.get("priority", DEFAULT_PRIORITY)),
                    "plugin_id": plugin_id,
                    "plugin_name": plugin_label,
                    "builtin": bool(getattr(api, "official", False)),
                    "official": bool(
                        getattr(api, "official", False)
                        or getattr(api, "trust_basis", "") == "official"
                    ),
                    # 信任依据（builtin / official / verified / explicit / ...）：
                    # 处理 ctx.llm 的信任门按它判定（与注册期同一套规则）。
                    "trust": (
                        "builtin"
                        if getattr(api, "official", False)
                        else (getattr(api, "trust_basis", "") or "unknown")
                    ),
                    "enabled": True,
                    "has_handler": callable(handlers.get(kind["kind_id"])),
                    "_index": index,
                }
            )
    entries.sort(key=lambda item: (item["priority"], item["plugin_id"], item["_index"]))
    for entry in entries:
        entry.pop("_index", None)
    if max_entries > 0 and len(entries) > max_entries:
        logger.warning(
            "全局资料类型数 %d 超过上限 %d，按优先级截断（低优先级类型不参与分类）",
            len(entries),
            max_entries,
        )
        entries = entries[:max_entries]
    return entries


def find(entries: list[dict], kind_id: str) -> Optional[dict]:
    """按 kind_id 找条目（线性查找：类型数量和插件数量都很小）。"""
    kind_id = str(kind_id or "")
    for entry in entries:
        if entry["kind_id"] == kind_id:
            return entry
    return None
