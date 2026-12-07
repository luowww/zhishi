"""插件 UI 只读接口：C2 声明式页面 + 宿主扩展槽 + P4 提示词片段 / 技能摘要 + C6 静态资源。

路径刻意用 ``/api/v1/plugins-ui`` 而不是 ``/api/v1/plugins/{id}``：
后者是插件**自己的**路由命名空间（``registry._sync_routes`` 按插件 id 挂载），
宿主接口混进去会有「插件路由 /pages 抢注」的风险。

路由的挂载点在 ``PluginRegistry._sync_routes``（跟插件路由一起随 reload 重挂），
所以 ``main.py`` 不需要改动。

认证：这些接口都在 ``/api/v1`` 下，走 ``main.py`` 的会话中间件（要登录）。
插件只负责提供数据，读写权限在注册阶段由 ``api.page`` / ``api.extensions`` /
``api.prompt`` / ``api.skill`` 的权限 + 信任门检查；这里只读 registry 的**内存快照**，
插件停用/卸载后数据立即消失（不落库）。

**C6 静态资源例外**（见 ``plugins/c6.py``）：C6 跑在 sandbox iframe（无
``allow-same-origin``，拿不到会话 cookie）。静态资源请求
``GET /api/v1/plugins-ui/c6/{plugin_id}/{token}/{path}`` 不走会话鉴权，而是校验
**短期 HMAC token**（绑定 plugin_id + 过期时间 + bundle 目录前缀），token 放在
**路径段**里——iframe 内的相对子资源（``./app.js``）会继承路径前缀，query 不会。
签发 token 的 ``POST .../c6/{plugin_id}/index`` 仍走正常会话鉴权。
"""

from __future__ import annotations

import re

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response

from ..core.errors import AppError
from ..plugins import c6
from ..plugins.extensions import HOST_SLOTS
from ..plugins.registry import plugin_registry

router = APIRouter(prefix="/api/v1/plugins-ui", tags=["plugin-ui"])

#: 从请求推导 iframe 文档的真实 origin，用于 CSP 的 script/style/img 来源。
#: 只做严格字符白名单，避免把 Host 头里的怪字符拼进响应头（header 注入）。
_ORIGIN_RE = re.compile(r"^https?://[A-Za-z0-9.\-:\[\]]+$")


def _request_origin(request: Request) -> str:
    try:
        candidate = f"{request.url.scheme}://{request.url.netloc}"
    except Exception:  # noqa: BLE001 - 极端环境下只是少一个 CSP 来源
        return ""
    return candidate if _ORIGIN_RE.match(candidate) else ""


def _c6_csp(request: Request) -> str:
    """C6 静态资源的 CSP（严格：默认全禁，只允许脚本/样式自身需要的东西）。

    **为什么脚本要显式列 origin + ``'unsafe-inline'``，而不是 ``'self'``**：
    sandbox iframe 没开 ``allow-same-origin`` 时文档是 opaque origin，CSP 的
    ``'self'`` 匹配不到任何来源，同源的 ``<script src>`` 会被拦掉；所以把
    请求实际所在 origin 显式写进 CSP，并允许 inline（bundle 的首屏脚本通常内联）。
    允许的来源**只有这个 iframe 自己的同源地址**：没有外部域、没有 ``data:``
    脚本、没有 ``connect-src``（v1 不给 iframe 调宿主 API / 发网络请求）。

    额外加了 ``sandbox allow-scripts`` 指令：CSP 的 sandbox 对**任何**加载方式
    生效（包括用户把 iframe URL 直接粘到浏览器标签页打开），保证 C6 bundle
    永远以 opaque origin 运行，拿不到宿主的 cookie/localStorage。
    """
    origin = _request_origin(request)
    remote = f" {origin}" if origin else ""
    return (
        "sandbox allow-scripts; "
        "default-src 'none'; "
        f"script-src 'unsafe-inline'{remote}; "
        f"style-src 'unsafe-inline'{remote}; "
        f"img-src data:{remote}; "
        f"font-src data:{remote}; "
        "connect-src 'none'; media-src 'none'; object-src 'none'; "
        "frame-src 'none'; child-src 'none'; worker-src 'none'; "
        "base-uri 'none'; form-action 'none'"
    )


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


# ---- C6 自定义界面（sandbox iframe + 短期资源 token）----


@router.post("/c6/{plugin_id}/index")
def create_c6_index(
    plugin_id: str,
    page: str = Query(..., min_length=1, max_length=64, description="页面名"),
) -> JSONResponse:
    """为 C6 页面签发一个短期静态资源 token，并返回 iframe 入口 URL。

    仍走正常会话鉴权（``main.py`` 只放行 C6 的 GET 静态资源，POST 不放行）。
    只对**已加载 + 声明 ui_c6 + 内置/verified/official + 页面真实声明 C6 +
    bundle 文件存在**的插件页面签发；否则 404（不泄露具体原因）。
    token 有效期 ≤300s，只授权 ``plugin_id`` 的 bundle 目录前缀。响应带
    ``Cache-Control: no-store``：token 不能被任何中间缓存保存。
    """
    entry = plugin_registry.c6_page_entry(plugin_id, page)
    if entry is None:
        raise HTTPException(
            status_code=404, detail="插件页面不存在、未启用 C6 或插件不可信"
        )
    bundle = entry.get("bundle")
    node = entry.get("c6_node")
    page_name = entry.get("name")
    if not isinstance(bundle, str) or not isinstance(page_name, str) or not isinstance(node, dict):
        # 插件在注册后可能直接改写 api.pages（进程内完全信任）：畸形 layout 一律
        # 当页面不可用（404），不能 int()/str() 抛异常变成 500 噪音（P3-12）。
        raise HTTPException(status_code=404, detail="插件页面数据不合法")
    height = node.get("height")
    if height is None:
        height_value = c6.DEFAULT_HEIGHT
    elif (
        isinstance(height, int)
        and not isinstance(height, bool)
        and c6.MIN_HEIGHT <= height <= c6.MAX_HEIGHT
    ):
        height_value = height
    else:
        raise HTTPException(status_code=404, detail="插件页面数据不合法")
    title_value = node.get("title")
    if not isinstance(title_value, str):
        title_value = entry.get("title")
    if not isinstance(title_value, str):
        title_value = ""
    try:
        token, expires_at = c6.issue_token(plugin_id, bundle)
    except AppError as exc:  # pragma: no cover - 页面已校验过，兜住实现错误
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from None
    payload = {
        "plugin_id": plugin_id,
        "page": page_name,
        "bundle": bundle,
        "title": title_value,
        "height": height_value,
        # token 在路径段：sandbox iframe 里的相对子资源会继承路径前缀
        "url": c6.build_static_url(plugin_id, token, bundle),
        "token": token,
        "expires_at": expires_at,
    }
    return JSONResponse(content=payload, headers={"Cache-Control": "no-store"})


@router.get("/c6/{plugin_id}/{token}/{path:path}")
def serve_c6_asset(plugin_id: str, token: str, path: str, request: Request) -> Response:
    """服务 C6 插件目录内的静态文件（**只 GET**）。

    安全检查顺序（任何一步失败都不读文件、不把原因写到响应体）：

    1. 插件级门：插件仍加载、有 ``ui_c6``、内置/verified/official（否则 403）；
    2. 路径语法 + MIME 白名单（否则 404；不暴露"是路径非法还是文件不存在"）；
    3. token 校验（无/坏/过期/跨插件/跨路径前缀 → 403）；
    4. 解析到插件目录内的真实文件（符号链接逃逸/不存在 → 404）。

    响应头：严格 CSP（见 ``_c6_csp``）、``X-Content-Type-Options: nosniff``、
    ``Cache-Control: no-store``（token 在 URL 里，不能被共享缓存复用）、
    ``Referrer-Policy: no-referrer``。token 不写日志、不拼进错误文案。
    """
    if not plugin_registry.c6_static_allowed(plugin_id):
        # 统一文案：不让无会话探测者靠 403 detail 区分插件是否存在/可信（P3-3）
        raise HTTPException(status_code=403, detail="C6 资源不可用")
    rel_path = c6.normalize_static_path(path)
    if rel_path is None:
        raise HTTPException(status_code=404, detail="资源不存在")
    media_type = c6.mime_type_for(rel_path)
    if media_type is None:
        raise HTTPException(status_code=404, detail="资源不存在")
    try:
        c6.verify_token(token, plugin_id, rel_path)
    except AppError:
        raise HTTPException(status_code=403, detail="C6 资源不可用") from None
    file_path = c6.resolve_static_file(plugin_id, rel_path)
    if file_path is None:
        raise HTTPException(status_code=404, detail="资源不存在")
    try:
        if file_path.stat().st_size > c6.MAX_FILE_BYTES:
            raise HTTPException(status_code=404, detail="资源不存在")
        content = file_path.read_bytes()
    except OSError:
        raise HTTPException(status_code=404, detail="资源不存在") from None
    return Response(
        content=content,
        media_type=media_type,
        headers={
            "Content-Security-Policy": _c6_csp(request),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            # sandbox 没开的能力一律显式关掉（CSP sandbox 已兜底，这里再声明一次）
            "Permissions-Policy": (
                "camera=(), microphone=(), geolocation=(), payment=(), usb=(), "
                "fullscreen=()"
            ),
        },
    )

