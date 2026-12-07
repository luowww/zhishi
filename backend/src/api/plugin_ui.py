"""插件 UI 只读接口：C2 声明式页面 + 宿主扩展槽 + P4 提示词片段 / 技能摘要。

路径刻意用 ``/api/v1/plugins-ui`` 而不是 ``/api/v1/plugins/{id}``：
后者是插件**自己的**路由命名空间（``registry._sync_routes`` 按插件 id 挂载），
宿主接口混进去会有「插件路由 /pages 抢注」的风险。

路由的挂载点在 ``PluginRegistry._sync_routes``（跟插件路由一起随 reload 重挂），
所以 ``main.py`` 不需要改动。

认证：这些接口都在 ``/api/v1`` 下，走 ``main.py`` 的会话中间件（要登录）。
插件只负责提供数据，读写权限在注册阶段由 ``api.page`` / ``api.extensions`` /
``api.prompt`` / ``api.skill`` 的权限 + 信任门检查；这里只读 registry 的**内存快照**，
插件停用/卸载后数据立即消失（不落库）。
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from ..plugins.extensions import HOST_SLOTS
from ..plugins.registry import plugin_registry

router = APIRouter(prefix="/api/v1/plugins-ui", tags=["plugin-ui"])


@router.get("/pages")
def list_pages(plugin_id: str | None = None) -> dict:
    """所有启用插件的页面**摘要**（不含组件树，P3-11）。

    完整组件树走 ``GET /pages/{plugin_id}/{page_name}`` —— 列表页按插件数 × 页面数
    返回 128KB/页的 layout 没有意义，而且会放大响应体。
    """
    pages = plugin_registry.page_entries()
    if plugin_id:
        pages = [item for item in pages if item["plugin_id"] == plugin_id]
    return {
        "pages": [
            {key: value for key, value in entry.items() if key != "layout"} for entry in pages
        ]
    }


@router.get("/pages/{plugin_id}/{page_name}")
def get_page(plugin_id: str, page_name: str) -> dict:
    """单个页面（含组件树）；插件停用 / 页面不存在 → 404。"""
    entry = plugin_registry.page_entry(plugin_id, page_name)
    if entry is None:
        raise HTTPException(status_code=404, detail="插件页面不存在或插件未启用")
    return entry


@router.get("/slots")
def list_slots() -> dict:
    """宿主支持的扩展槽白名单（前端/插件作者查可用槽位）。"""
    return {
        "slots": [
            {
                "name": name,
                "title": str(meta.get("title") or name),
                "description": str(meta.get("description") or ""),
                "max_items": int(meta.get("max_items") or 0),
            }
            for name, meta in sorted(HOST_SLOTS.items())
        ]
    }


@router.get("/extensions/{slot}")
def get_slot(slot: str) -> dict:
    """一个宿主槽位上所有插件的数据；未知槽位 404，没有数据返回空数组。"""
    if slot not in HOST_SLOTS:
        raise HTTPException(
            status_code=404,
            detail=f"未知扩展槽 {slot}（可用：{', '.join(sorted(HOST_SLOTS))}）",
        )
    return {"slot": slot, "items": plugin_registry.slot_entries(slot)}


@router.get("/skills")
def list_skills(plugin_id: str | None = None) -> dict:
    """所有启用插件声明的技能**摘要**（F11；Tina 输入框下方的 chips 用）。

    只返回 ``plugin_id / plugin_name / name / description / icon``：
    ``instruction`` 是给模型的本轮注入内容，不下发前端（也不需要）。
    插件停用/卸载后立刻从列表消失（数据只在内存、读的是 registry 快照）。
    """
    skills = plugin_registry.skill_entries()
    if plugin_id:
        skills = [item for item in skills if item["plugin_id"] == plugin_id]
    return {"skills": skills}


@router.get("/prompts")
def list_prompt_fragments(target: str | None = None) -> dict:
    """所有启用插件的提示词片段**摘要**（F9，排查「插件到底往提示词里加了什么」用）。

    不返回片段正文（正文只在服务端注入本轮 system prompt）；``target`` 可过滤
    chat / task / grading / question_gen。顺序与注入顺序一致。
    """
    entries = plugin_registry.prompt_fragment_entries(target)
    return {
        "fragments": [
            {
                "plugin_id": item["plugin_id"],
                "plugin_name": item["plugin_name"],
                "target": item["target"],
                "slot": item["slot"],
                "mode": item["mode"],
                "official": item["official"],
            }
            for item in entries
        ]
    }

