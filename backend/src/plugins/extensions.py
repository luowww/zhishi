"""宿主扩展槽（``api.extensions(slot, items)``）：插件往主程序既有界面里塞数据。

和 C2 页面（``pages.py``）的区别：

- **页面**是插件自己的整页，前端路由 ``/plugins/:pluginId/page/:pageName``
- **扩展槽**是主程序页面上预留的位置，例如题目详情页底部的
  ``quiz.question.detail``。插件只提交结构化数据，渲染由宿主组件
  ``PluginSlot.tsx`` 负责，插件接触不到页面结构

数据存在 ``PluginAPI`` 实例上（内存），卸载/停用插件时 registry 重建 ``_apis``，
槽位数据自然消失——这一点和持久化到 ``plugin_data`` 的 C3 实体扩展不同。
后续如果要做「预计算 + 实体维度」（设计文档 §8.3 路径 A/B），在本模块加
``entity_id`` 维度与缓存即可，接口形状不用变。

校验同样严格：槽位必须在 ``HOST_SLOTS`` 白名单里，条目字段白名单、长度与
总字节上限都有，非法声明在插件注册阶段直接抛 ``AppError``。
"""

from __future__ import annotations

import json
import re
from typing import Any

from ..core.errors import AppError
from .pages import reject_unsafe_text, validate_href

#: 宿主真实提供的挂载点。加槽位时这里 + 前端挂载组件 + 文档三处一起改。
HOST_SLOTS: dict[str, dict] = {
    "quiz.question.detail": {
        "title": "题目详情",
        "description": "题库「题目详情」页底部，展示插件补充的卡片/链接",
        "max_items": 20,
    },
}

#: 硬上限（槽位自己的 ``max_items`` 不能超过它）。
MAX_ITEMS = 20
MAX_TITLE = 200
MAX_TEXT = 2000
MAX_LINKS = 10
MAX_LINK_LABEL = 60
MAX_SLOT_BYTES = 64 * 1024

_ITEM_KEYS = frozenset({"id", "title", "text", "links"})
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def _fail(path: str, message: str) -> None:
    raise AppError(
        f"插件扩展槽声明非法（{path}）：{message}",
        status_code=400,
        code="PLUGIN_EXTENSION_INVALID",
    )


def slot_names() -> list[str]:
    """当前宿主支持的槽位名（前端/状态接口展示用）。"""
    return sorted(HOST_SLOTS)


def _clean_text(
    value: Any,
    path: str,
    max_len: int,
    *,
    required: bool = False,
    allow_newline: bool = False,
) -> str:
    if value is None and not required:
        return ""
    if not isinstance(value, str):
        _fail(path, "必须是字符串")
    text = value.strip()
    if not text and required:
        _fail(path, "不能为空")
    if len(text) > max_len:
        _fail(path, f"超过 {max_len} 字符上限（当前 {len(text)}）")
    reject_unsafe_text(text, path, allow_newline=allow_newline, fail=_fail)
    return text


def _validate_item(item: Any, path: str) -> dict:
    if not isinstance(item, dict):
        _fail(path, "每个条目必须是对象")
    unknown = set(item) - _ITEM_KEYS
    if unknown:
        _fail(path, f"未知属性 {sorted(unknown)}（只允许 {sorted(_ITEM_KEYS)}）")

    cleaned: dict[str, Any] = {}
    item_id = item.get("id")
    if item_id is not None:
        if not isinstance(item_id, str) or not _ID_RE.match(item_id):
            _fail(path + ".id", "必须是小写字母/数字/_/- 开头的小写串，最长 64")
        cleaned["id"] = item_id

    title = _clean_text(item.get("title"), path + ".title", MAX_TITLE)
    if title:
        cleaned["title"] = title

    text = _clean_text(item.get("text"), path + ".text", MAX_TEXT, allow_newline=True)
    if text:
        cleaned["text"] = text

    raw_links = item.get("links")
    links: list[dict] = []
    if raw_links is not None:
        if not isinstance(raw_links, list):
            _fail(path + ".links", "必须是数组")
        if len(raw_links) > MAX_LINKS:
            _fail(path + ".links", f"最多 {MAX_LINKS} 个链接（当前 {len(raw_links)}）")
        for i, link in enumerate(raw_links):
            link_path = f"{path}.links[{i}]"
            if not isinstance(link, dict):
                _fail(link_path, "必须是对象 {label, href}")
            unknown_link = set(link) - {"label", "href"}
            if unknown_link:
                _fail(link_path, f"未知属性 {sorted(unknown_link)}（只允许 metadata 里的 label/href）")
            links.append(
                {
                    "label": _clean_text(link.get("label"), link_path + ".label", MAX_LINK_LABEL, required=True),
                    "href": validate_href(link.get("href"), link_path + ".href"),
                }
            )
    if links:
        cleaned["links"] = links

    if not title and not text and not links:
        _fail(path, "条目至少要有 title / text / links 之一")
    return cleaned


def build_slot(plugin_id: str, slot: Any, items: Any) -> list[dict]:
    """校验并序列化一个槽位声明；非法时抛 ``AppError(PLUGIN_EXTENSION_INVALID)``。"""
    if not isinstance(slot, str) or slot not in HOST_SLOTS:
        _fail("slot", f"不支持的槽位 {slot!r}（宿主提供：{', '.join(slot_names())}）")
    if not isinstance(items, list):
        _fail("items", "必须是条目数组（一个插件一次提交一组）")
    limit = min(MAX_ITEMS, int(HOST_SLOTS[slot].get("max_items") or MAX_ITEMS))
    if not items:
        _fail("items", "不能为空数组")
    if len(items) > limit:
        _fail("items", f"槽位 {slot} 最多 {limit} 条（当前 {len(items)}）")

    cleaned = [_validate_item(item, f"items[{i}]") for i, item in enumerate(items)]
    # id 是前端渲染 key：同一槽位内必须唯一，否则 React key 冲突/渲染异常
    seen_ids: set[str] = set()
    for i, item in enumerate(cleaned):
        item_id = item.get("id")
        if item_id is None:
            continue
        if item_id in seen_ids:
            _fail(f"items[{i}].id", f"条目 id 重复：{item_id!r}")
        seen_ids.add(item_id)
    text = json.dumps({"plugin_id": plugin_id, "slot": slot, "items": cleaned}, ensure_ascii=False)
    # 文本已过滤代理项；errors="replace" 兜底，避免计量时 500
    if len(text.encode("utf-8", errors="replace")) > MAX_SLOT_BYTES:
        _fail("items", f"序列化后超过 {MAX_SLOT_BYTES} 字节上限")
    return cleaned
