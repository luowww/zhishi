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
签发 token 的 ``POST .../c6/{plugin_id}/index`` 仍走正常会话鉴权，并把 RPC token
绑定到该登录会话 + 当前账号；``POST /api/v1/plugins-ui/c6/rpc`` 免会话，但端点内
校验 RPC token 的会话仍有效且账号一致（登出/换号立即失效）。

**M6 增量**：

- **媒体签名 URL**：SDK 用已认证 RPC（``{op:"media", path}``）换 media token；
  ``GET /api/v1/plugins-ui/c6/media/{plugin_id}/{token}/{path}`` 用 ``FileResponse``
  服务图片/音频/视频（支持 Range/206），MIME 白名单与静态资源不同、带
  ``Cache-Control: private, max-age=300``。media token 绑定 plugin + bundle 前缀 +
  ≤300s 过期，与 static/rpc token 三种 kind 互斥，错误码 403。
- **iframe 错误上报**：SDK 用 RPC token ``POST /api/v1/plugins-ui/c6/error``
  （``{token,message,stack?,source?}``），端点校验 RPC token（插件 id 只来自签名
  载荷）、限长（message ≤2KB / stack ≤8KB）、按「插件+sid」10 次/分钟限流，写插件
  日志（``log_buffer``）与 audit（不记 token/正文），成功 204。
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.concurrency import run_in_threadpool

from ..core.errors import AppError
from ..plugins import c6, log_buffer
from ..plugins.extensions import HOST_SLOTS
from ..plugins.registry import plugin_registry

router = APIRouter(prefix="/api/v1/plugins-ui", tags=["plugin-ui"])

#: C6 RPC 审计日志（只记 plugin/page/route/method/status/耗时；**不记 token/body**）。
_C6_AUDIT_LOGGER = logging.getLogger("zhishi.c6.audit")
#: 单个 RPC handler 的执行上限（秒）：插件接口卡住不能把请求挂死。
_RPC_HANDLER_TIMEOUT_SECONDS = 10.0
#: RPC 同步 handler 专用线程池：与 FastAPI 的同步端点线程池隔离，避免一个卡死的
#: 插件 handler 把宿主所有同步接口（大量 def 路由/DB）拖住。
_RPC_EXECUTOR_WORKERS = 4
_RPC_EXECUTOR = ThreadPoolExecutor(
    max_workers=_RPC_EXECUTOR_WORKERS, thread_name_prefix="c6-rpc"
)
#: 同步 handler 在途上限 = 线程池大小。超时后线程还活着（无法强杀），所以槽位
#: 要等它真正结束才释放；打满时直接 503，不再往线程池队列里堆任务。
_RPC_MAX_SYNC_INFLIGHT = _RPC_EXECUTOR_WORKERS
_RPC_EXECUTOR_LOCK = threading.Lock()
_RPC_SYNC_INFLIGHT = 0
#: 超时后仍未回收的同步 handler 次数（可观测；不随请求重置）。
_RPC_TIMEOUT_LEAKS = 0
#: RPC 请求体允许的字段（严格白名单，未知字段直接 400）。
#: ``op`` / ``path`` 是 M6 的宿主能力调用（目前只有 ``{op:"media", path}``：
#: 换媒体签名 URL）；普通插件调用只带 token/route/method/body。
_RPC_REQUEST_FIELDS = frozenset({"token", "route", "method", "body", "op", "path"})
#: ``op`` 目前只有媒体签名 URL 一种；未知 op 一律 400（协议外能力必须显式实现）。
_RPC_MEDIA_OP = "media"
#: C6 错误上报允许的字段（严格白名单；插件 id/page/sid 只从签名的 RPC token 取）。
_ERROR_REQUEST_FIELDS = frozenset({"token", "message", "stack", "source"})
#: JSON 嵌套深度上限：``json.loads`` 对深嵌套会抛 RecursionError（未鉴权 500），
#: 先做廉价预检；32 层足够 C6 业务数据。
_MAX_RPC_JSON_DEPTH = 32


def _utcnow_naive() -> datetime:
    """与 models/auth.py 一致：SQLite 存 naive UTC。"""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _rpc_client_key(request: Request) -> str:
    """未认证失败计数的来源标识（只用于内存限流，不写审计日志）。"""
    try:
        host = request.client.host if request.client else ""
    except Exception:  # noqa: BLE001
        host = ""
    return str(host or "unknown")[:128]


def _try_acquire_rpc_slot() -> bool:
    global _RPC_SYNC_INFLIGHT
    with _RPC_EXECUTOR_LOCK:
        if _RPC_SYNC_INFLIGHT >= _RPC_MAX_SYNC_INFLIGHT:
            return False
        _RPC_SYNC_INFLIGHT += 1
        return True


def _release_rpc_slot() -> None:
    global _RPC_SYNC_INFLIGHT
    with _RPC_EXECUTOR_LOCK:
        if _RPC_SYNC_INFLIGHT > 0:
            _RPC_SYNC_INFLIGHT -= 1


def _rpc_executor_stats() -> dict:
    """RPC executor 观测值（排查/测试用）。"""
    with _RPC_EXECUTOR_LOCK:
        return {
            "max_workers": _RPC_EXECUTOR_WORKERS,
            "max_sync_inflight": _RPC_MAX_SYNC_INFLIGHT,
            "sync_inflight": _RPC_SYNC_INFLIGHT,
            "timeout_leaks": _RPC_TIMEOUT_LEAKS,
        }


async def _read_limited_body(request: Request, limit: int) -> bytes | None:
    """流式读取请求体，累计超过 ``limit`` 立刻返回 ``None``（不整体读入内存）。

    有 ``Content-Length`` 时调用方已经早拒；这里覆盖 chunked / 无长度的情况。
    超限后不再消费剩余数据（连接由服务器/反向代理关闭），不会把巨量 body 读进内存。
    """
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > limit:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


def _json_nesting_too_deep(raw: bytes, max_depth: int = _MAX_RPC_JSON_DEPTH) -> bool:
    """预检 JSON 嵌套深度（忽略字符串内的括号），防止 ``json.loads`` RecursionError。"""
    depth = 0
    in_string = False
    escaped = False
    for byte in raw:
        if in_string:
            if escaped:
                escaped = False
            elif byte == 0x5C:  # backslash
                escaped = True
            elif byte == 0x22:  # quote
                in_string = False
            continue
        if byte == 0x22:
            in_string = True
        elif byte in (0x5B, 0x7B):  # [ {
            depth += 1
            if depth > max_depth:
                return True
        elif byte in (0x5D, 0x7D):  # ] }
            if depth > 0:
                depth -= 1
    return False


def _c6_session_hash(raw_token: str) -> str:
    """会话 token → AuthSession 主键 hash（必须与 services.auth._token_hash 一致）。"""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _resolve_c6_session(request: Request) -> tuple[str, str]:
    """C6 index 用：从会话 Cookie 解析出 ``(session_hash, 当前账号 key)``。

    ``index`` 仍然走会话中间件；这里再显式解析一次，是为了把 RPC token 绑定到
    "登录会话 + 账号"，而不是绑定到"能拿到 token 的任意请求"。无会话 401。
    """
    from ..core.database import SessionLocal, current_user_key
    from ..models import AuthSession, AuthUser
    from ..services.auth import SESSION_COOKIE

    raw_token = request.cookies.get(SESSION_COOKIE) or ""
    if not raw_token:
        raise HTTPException(status_code=401, detail="需要登录后打开插件界面")
    session_hash = _c6_session_hash(raw_token)
    db = SessionLocal()
    try:
        session = db.get(AuthSession, session_hash)
        if session is None:
            raise HTTPException(status_code=401, detail="登录会话已失效，请重新登录")
        if session.expires_at and session.expires_at < _utcnow_naive():
            raise HTTPException(status_code=401, detail="登录会话已过期，请重新登录")
        user = db.get(AuthUser, session.user_id)
        if user is None or not user.is_active:
            raise HTTPException(status_code=401, detail="登录账号不可用")
    finally:
        db.close()
    return session_hash, current_user_key() or ""


def _validate_c6_rpc_session(session_hash: str, user_key: str) -> str:
    """RPC 用（在线程池里跑）：会话仍有效且进程账号与签发时一致才允许执行。

    返回空串表示通过，否则返回稳定错误码（``PLUGIN_C6_SESSION_INVALID`` /
    ``PLUGIN_C6_SESSION_CHANGED``）。
    """
    from ..core.database import SessionLocal, current_user_key
    from ..models import AuthSession, AuthUser

    db = SessionLocal()
    try:
        session = db.get(AuthSession, session_hash)
        if session is None:
            return "PLUGIN_C6_SESSION_INVALID"
        if session.expires_at and session.expires_at < _utcnow_naive():
            return "PLUGIN_C6_SESSION_INVALID"
        user = db.get(AuthUser, session.user_id)
        if user is None or not user.is_active:
            return "PLUGIN_C6_SESSION_INVALID"
    finally:
        db.close()
    # handler 的数据访问走进程全局 current_user_key()：账号在 token 生命周期内
    # 被切换（zhixu 登录/登出）时拒绝执行，避免旧 token 作用到新账号的库。
    if (current_user_key() or "") != (user_key or ""):
        return "PLUGIN_C6_SESSION_CHANGED"
    return ""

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
    """C6 静态资源的 CSP（严格：默认全禁，只放行脚本/样式/图片必需来源 + RPC）。

    **为什么脚本要显式列 origin + ``'unsafe-inline'``，而不是 ``'self'``**：
    sandbox iframe 没开 ``allow-same-origin`` 时文档是 opaque origin，CSP 的
    ``'self'`` 匹配不到任何来源，同源的 ``<script src>`` 会被拦掉；所以把
    请求实际所在 origin 显式写进 CSP，并允许 inline（bundle 的首屏脚本通常内联）。
    允许的来源**只有这个 iframe 自己的同源地址**：没有外部域、没有 ``data:`` 脚本。

    ``connect-src`` 从 v1 的 ``'none'`` 放宽为 ``'self'``（再加显式同源）：C6 SDK
    的 RPC 走同源 ``POST /api/v1/plugins-ui/c6/rpc``，iframe 需要能 fetch；因为
    opaque origin 下 ``'self'`` 同样匹配不到，所以显式 origin 也列上。没有外部域，
    iframe 仍然只能连宿主自己的地址。

    M6 新增 ``media-src``：媒体签名 URL 是宿主同源地址，``<audio>/<video>`` 需要
    显式放行该 origin（opaque origin 下 ``'self'`` 不匹配）；依然没有外部域，也
    没有 ``data:`` 媒体（避免 base64 大 payload 绕过签名 URL）。

    额外加了 ``sandbox allow-scripts`` 指令：CSP 的 sandbox 对**任何**加载方式
    生效（包括用户把 iframe URL 直接粘到浏览器标签页打开），保证 C6 bundle
    永远以 opaque origin 运行，拿不到宿主的 cookie/localStorage。
    """
    origin = _request_origin(request)
    remote = f" {origin}" if origin else ""
    # ``media-src ;``（空来源列表）是非法 CSP：没有 origin 时退回 ``'none'``。
    media_src = f"media-src {origin}; " if origin else "media-src 'none'; "
    return (
        "sandbox allow-scripts; "
        "default-src 'none'; "
        f"script-src 'unsafe-inline'{remote}; "
        f"style-src 'unsafe-inline'{remote}; "
        f"img-src data:{remote}; "
        f"font-src data:{remote}; "
        f"{media_src}"
        f"connect-src 'self'{remote}; object-src 'none'; "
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


# ---- C6 自定义界面（sandbox iframe + 短期资源 / RPC token）----


def _rpc_headers(extra: dict | None = None) -> dict:
    """RPC 响应的安全头。

    ``Access-Control-Allow-Origin: null`` 是**故意**的：sandbox iframe 没开
    ``allow-same-origin``，文档是 opaque origin，fetch 时浏览器发 ``Origin: null``；
    不允许 null 的话 SDK 读不到响应。RPC 鉴权完全靠请求体里的短期 bearer token
    （不依赖 Cookie/会话），攻击者没有 token 一律 403。**但 token 就此等价于能力**：
    一旦 token 泄漏（postMessage 不是保密通道），ACAO:null 会让任意 opaque-origin
    页面也能读取 RPC 响应——这是已知取舍，见文档 §10；token 已绑定会话+账号且 TTL
    ≤300s，宿主也只在预期的首次 load 注入一次。SDK 用 ``Content-Type: text/plain``
    发简单请求，不触发 CORS 预检（全局 CORS 白名单不放行 null，预检会被 400）。
    """
    headers = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Access-Control-Allow-Origin": "null",
        "Vary": "Origin",
    }
    if extra:
        headers.update(extra)
    return headers


def _rpc_error(
    status_code: int,
    message: str,
    code: str = "",
    extra_headers: dict | None = None,
) -> JSONResponse:
    """RPC 统一错误响应：``{ok:false, error, code?}``。"""
    content: dict = {"ok": False, "error": message}
    if code:
        content["code"] = code
    return JSONResponse(
        content=content,
        status_code=status_code,
        headers=_rpc_headers(extra_headers),
    )


def _audit_rpc(
    plugin_id: str,
    page: str,
    route: str,
    method: str,
    status: str,
    started: float,
) -> None:
    """C6 RPC 审计日志：只记 plugin/page/route/method/status/耗时。

    **绝不记 token 或请求/响应 body**（token 是 bearer 凭据，body 是插件业务数据）。
    """
    duration_ms = int((time.perf_counter() - started) * 1000)
    _C6_AUDIT_LOGGER.info(
        "c6.rpc plugin=%s page=%s route=%s method=%s status=%s duration_ms=%d",
        plugin_id or "-",
        page or "-",
        route or "-",
        method or "-",
        status,
        duration_ms,
    )


def _audit_error(
    plugin_id: str,
    page: str,
    source: str,
    status: str,
    started: float,
    *,
    message_chars: int = 0,
    stack_chars: int = 0,
) -> None:
    """C6 iframe 错误上报的审计日志：只记 plugin/page/source/status/长度/耗时。

    **不记 token，也不记 message/stack 正文**：正文只写插件自己的 ``log_buffer``
    （设置页排障可见），审计日志保持可长期保存的元数据。
    """
    duration_ms = int((time.perf_counter() - started) * 1000)
    _C6_AUDIT_LOGGER.info(
        "c6.error plugin=%s page=%s source=%s status=%s message_chars=%d "
        "stack_chars=%d duration_ms=%d",
        plugin_id or "-",
        page or "-",
        source or "-",
        status,
        message_chars,
        stack_chars,
        duration_ms,
    )


def _valid_rpc_route(route: object) -> bool:
    """RPC route 语法：插件内相对路径，非空、无 query/fragment/反斜杠/空白/控制符。"""
    if not isinstance(route, str) or not route.startswith("/"):
        return False
    if len(route) > c6.MAX_RPC_ROUTE_CHARS:
        return False
    if any(char in route for char in "?#\\") or any(char.isspace() for char in route):
        return False
    return not any(ord(char) < 0x20 for char in route)


@router.post("/c6/{plugin_id}/index")
def create_c6_index(
    plugin_id: str,
    request: Request,
    page: str = Query(..., min_length=1, max_length=64, description="页面名"),
    sid: str | None = Query(
        None,
        max_length=64,
        description="刷新时复用旧 sid；只有登记在同一登录会话下才接受（否则发新 sid）",
    ),
) -> JSONResponse:
    """为 C6 页面签发短期静态资源 token + RPC token，并返回 iframe 入口 URL。

    仍走正常会话鉴权（``main.py`` 只放行 C6 的 GET 静态资源与 POST RPC）。
    只对**已加载 + 声明 ui_c6 + 内置/verified/official + 页面真实声明 C6 +
    bundle 文件存在**的插件页面签发；否则 404（不泄露具体原因）。

    - **静态资源 token** 有效期 ≤300s、只授权 ``plugin_id`` 的 bundle 目录前缀，
      放在 iframe URL 的**路径段**里（相对子资源要继承它）；
    - **RPC token** 有效期 300s、绑定 plugin+page+sid+bundle 前缀 + **本地登录会话
      hash + 进程账号 key**，只经 postMessage 注入 SDK（不在 URL 里）；刷新时由宿主
      重新调用本接口：``sid`` 只有在同一会话下登记过才复用（否则发新 sid，客户端
      不能靠换 sid 重置限流桶）；
    - 响应带 ``Cache-Control: no-store``：token 不能被任何中间缓存保存。
    """
    # P1-3：token 必须绑定当前登录会话；无有效会话直接 401（不签发任何 token）。
    session_hash, user_key = _resolve_c6_session(request)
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
    # sid 服务端生成；只有"同一登录会话登记过"的旧 sid 才允许复用（刷新 token）。
    if c6.is_valid_rpc_sid(sid) and c6.rpc_sid_owned_by(sid, session_hash):
        sid_value = sid
    else:
        sid_value = c6.new_rpc_sid()
    try:
        token, expires_at = c6.issue_token(plugin_id, bundle)
        rpc_token, rpc_expires_at = c6.issue_rpc_token(
            plugin_id,
            page_name,
            sid_value,
            bundle,
            user_key=user_key,
            session_hash=session_hash,
        )
        c6.register_rpc_sid(sid_value, session_hash)
    except AppError as exc:  # pragma: no cover - 页面已校验过，兜住实现错误
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from None
    payload = {
        "plugin_id": plugin_id,
        "page": page_name,
        "bundle": bundle,
        "title": title_value,
        "height": height_value,
        # 静态资源 token 在路径段：sandbox iframe 里的相对子资源会继承路径前缀
        "url": c6.build_static_url(plugin_id, token, bundle),
        "token": token,
        "expires_at": expires_at,
        # RPC token 只给 C6Frame 注入 SDK（不写 URL、不写日志）
        "rpc_token": rpc_token,
        "rpc_expires_at": rpc_expires_at,
        "sid": sid_value,
    }
    return JSONResponse(content=payload, headers={"Cache-Control": "no-store"})


@router.get("/c6/sdk.js")
def serve_c6_sdk() -> Response:
    """下发 C6 SDK（单文件、无构建）；iframe 用 ``<script src>`` 加载。

    免会话鉴权（sandbox iframe 没有宿主 Cookie）：这是**公开的静态 JS**，不含
    任何 token/密钥/用户数据；CSP 的 ``script-src`` 只允许 iframe 自己的同源。
    响应带 ``nosniff`` / ``no-store``，避免被中间缓存换成本地旧版。
    """
    return Response(
        content=c6.SDK_JS,
        media_type="text/javascript; charset=utf-8",
        headers={
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        },
    )


@router.post("/c6/rpc")
async def c6_rpc(request: Request) -> Response:
    """C6 SDK 的宿主 RPC：调用**插件自己注册**的接口。

    请求体（**简单请求**，SDK 用 text/plain 避免 CORS 预检）::

        {"token": "<RPC token>", "route": "/score", "method": "POST",
         "body": {"score": 128}}

    安全边界（顺序执行，任何一步失败都不执行插件 handler）：

    1. body ≤64KB（**流式累计**，chunked/无 Content-Length 也一样）、JSON 对象、
       嵌套深度 ≤32、字段白名单（token/route/method/body）；
    2. RPC token：签名/过期/kind/plugin+page+sid+bundle 前缀 + 会话 hash + 账号 key；
    3. 限流（token 校验后**立刻**计数）：每「插件+sid」30 次/分钟；坏 route /
       跨插件探测也计入；
    4. 会话门：本地会话仍存在且未过期、进程账号与 token 一致（登出/换号 → 403）；
    5. 插件级门（线程池里做，避免阻塞事件循环）：插件仍加载、有 ``ui_c6``、
       内置/verified/official、页面仍存在、bundle 前缀与 token 一致；
    6. ``(route, method)`` 必须是该插件注册路由表的**精确匹配**；GET 无参、
       POST/PUT/DELETE 传 dict body；
    7. 同步 handler 在**专用的有界线程池**里执行：超时只放弃等待（线程无法强杀），
       槽位打满时新请求 503，不会把 FastAPI 的同步线程池拖死。

    token 校验前的失败（坏 body/坏 token）按来源 IP 计数，窗口内超过 120 次直接
    429（防探测/日志刷屏）。

    handler 异常/返回值不可序列化 → ``{ok:false,error}``（**不用 401/403**：避免
    SDK 误以为 token 失效而重复执行写接口）；结果 JSON ≤256KB，超限 413。
    审计日志只记 plugin/page/route/method/status/耗时，不记 token/body。
    """
    started = time.perf_counter()
    plugin_id = page = route = method = ""
    client_key = _rpc_client_key(request)

    def _fail_before_token(
        status_code: int, message: str, code: str
    ) -> JSONResponse:
        """token 校验之前的失败：按来源 IP 计数；超限直接 429。"""
        if not c6.rpc_failure_allowed(client_key):
            _audit_rpc("", "", "", "", "rate_limited", started)
            return _rpc_error(
                429,
                "C6 调用失败过于频繁，请稍后重试",
                "PLUGIN_C6_RATE_LIMITED",
                {"Retry-After": "60"},
            )
        return _rpc_error(status_code, message, code)

    # ---- 请求体：Content-Length 早拒 + 流式读取上限（chunked 也覆盖，P1-2）----
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            declared_bytes = int(declared)
        except ValueError:
            return _fail_before_token(
                400, "Content-Length 不合法", "PLUGIN_C6_RPC_INVALID"
            )
        if declared_bytes < 0:
            return _fail_before_token(
                400, "Content-Length 不合法", "PLUGIN_C6_RPC_INVALID"
            )
        if declared_bytes > c6.MAX_RPC_REQUEST_BYTES:
            return _fail_before_token(
                413, "C6 调用请求体过大", "PLUGIN_C6_RPC_TOO_LARGE"
            )
    raw = await _read_limited_body(request, c6.MAX_RPC_REQUEST_BYTES)
    if raw is None:
        return _fail_before_token(
            413, "C6 调用请求体过大", "PLUGIN_C6_RPC_TOO_LARGE"
        )
    if not raw:
        return _fail_before_token(
            400, "C6 调用请求体不能为空", "PLUGIN_C6_RPC_INVALID"
        )
    # 深嵌套（"[" * N）会让 json.loads 抛 RecursionError → 未鉴权 500（P2-2）。
    if _json_nesting_too_deep(raw):
        return _fail_before_token(
            400, "C6 调用请求体嵌套过深", "PLUGIN_C6_RPC_INVALID"
        )
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return _fail_before_token(
            400, "C6 调用请求体不是合法 JSON", "PLUGIN_C6_RPC_INVALID"
        )
    if not isinstance(payload, dict):
        return _fail_before_token(
            400, "C6 调用请求体必须是 JSON 对象", "PLUGIN_C6_RPC_INVALID"
        )
    unknown = set(payload) - _RPC_REQUEST_FIELDS
    if unknown:
        return _fail_before_token(
            400,
            f"C6 调用请求含未知字段 {sorted(unknown)}",
            "PLUGIN_C6_RPC_INVALID",
        )

    # ---- token ----
    try:
        claims = c6.verify_rpc_token(payload.get("token"))
    except AppError:
        if not c6.rpc_failure_allowed(client_key):
            _audit_rpc("", "", "", "", "rate_limited", started)
            return _rpc_error(
                429,
                "C6 调用失败过于频繁，请稍后重试",
                "PLUGIN_C6_RATE_LIMITED",
                {"Retry-After": "60"},
            )
        _audit_rpc("", "", "", "", "invalid_token", started)
        return _rpc_error(
            403, "C6 调用令牌无效或已过期", "PLUGIN_C6_TOKEN_INVALID"
        )
    plugin_id = claims["p"]
    page = claims["g"]
    sid = claims["s"]

    # ---- 限流前移（P2-1）：坏 route / 跨插件探测也计入插件+sid 桶 ----
    if not c6.rpc_rate_allow(plugin_id, sid):
        _audit_rpc(plugin_id, page, "", "", "rate_limited", started)
        return _rpc_error(
            429,
            "C6 调用过于频繁（每插件每会话 30 次/分钟）",
            "PLUGIN_C6_RATE_LIMITED",
            {"Retry-After": "60"},
        )

    # ---- 会话门（P1-3）：登出/换账号立即失效（DB 查询放线程池）----
    session_problem = await run_in_threadpool(
        _validate_c6_rpc_session, claims["h"], claims["u"]
    )
    if session_problem:
        _audit_rpc(plugin_id, page, "", "", "session_invalid", started)
        return _rpc_error(
            403,
            "登录会话已失效或账号已切换，请重新打开插件界面",
            session_problem,
        )

    # ---- 插件级门（当前 registry 快照；同步扫描放线程池，P3-2）----
    entry = await run_in_threadpool(
        plugin_registry.c6_page_entry, plugin_id, page
    )
    if entry is None:
        _audit_rpc(plugin_id, page, "", "", "denied", started)
        return _rpc_error(403, "插件不可用或页面已失效", "PLUGIN_C6_RPC_DENIED")
    entry_bundle = entry.get("bundle")
    try:
        current_prefix = c6.bundle_prefix(entry_bundle) if isinstance(entry_bundle, str) else ""
    except AppError:  # pragma: no cover - 页面已校验过
        current_prefix = ""
    if current_prefix != claims["d"]:
        _audit_rpc(plugin_id, page, "", "", "denied", started)
        return _rpc_error(403, "C6 调用令牌与页面不匹配", "PLUGIN_C6_RPC_DENIED")
    api = dict(plugin_registry._apis).get(plugin_id)
    if api is None or api.closed:
        _audit_rpc(plugin_id, page, "", "", "denied", started)
        return _rpc_error(403, "插件不可用或已停用", "PLUGIN_C6_RPC_DENIED")

    # ---- 宿主能力 op（M6）：{op:"media", path} → 当前页面 bundle 内的媒体签名 URL ----
    # token/限流/会话/插件门都已通过，这里只做"该页面 bundle 目录内 + 媒体 MIME"校验，
    # 用 media token（kind=media，绑定 plugin + bundle 前缀 + ≤300s）换 URL。
    raw_op = payload.get("op")
    if raw_op is not None:
        if raw_op != _RPC_MEDIA_OP:
            _audit_rpc(plugin_id, page, "", "", "invalid_op", started)
            return _rpc_error(
                400,
                f"不支持的宿主能力 op（只支持 {_RPC_MEDIA_OP}）",
                "PLUGIN_C6_RPC_INVALID",
            )
        if set(payload) - {"token", "op", "path"}:
            _audit_rpc(plugin_id, page, "", "", "invalid_op", started)
            return _rpc_error(
                400,
                "媒体签名 URL 请求只能带 token/op/path",
                "PLUGIN_C6_RPC_INVALID",
            )
        raw_media_path = payload.get("path")
        normalized = c6.normalize_media_path(raw_media_path)
        if normalized is None or c6.media_mime_type_for(normalized) is None:
            _audit_rpc(plugin_id, page, "", "", "invalid_media_path", started)
            return _rpc_error(
                400,
                "媒体路径必须是 bundle 内的相对路径且为图片/音频/视频类型",
                "PLUGIN_C6_RPC_INVALID",
            )
        prefix = claims["d"]
        if (not isinstance(prefix, str) or not prefix) or not normalized.startswith(
            prefix + "/"
        ):
            _audit_rpc(plugin_id, page, "", "", "denied", started)
            return _rpc_error(
                403,
                "媒体路径超出当前页面 bundle 目录",
                "PLUGIN_C6_RPC_DENIED",
            )
        try:
            media_token, media_expires_at = c6.issue_media_token(plugin_id, entry_bundle)
        except AppError:  # pragma: no cover - 页面 bundle 已校验过
            _audit_rpc(plugin_id, page, "", "", "denied", started)
            return _rpc_error(403, "无法签发媒体地址", "PLUGIN_C6_RPC_DENIED")
        url = c6.build_media_url(plugin_id, media_token, normalized)
        _audit_rpc(plugin_id, page, "/__media__", "GET", "ok", started)
        payload_out = json.dumps(
            {
                "ok": True,
                "data": {
                    "url": url,
                    "expires_at": media_expires_at,
                    "mime": c6.media_mime_type_for(normalized),
                },
            },
            ensure_ascii=False,
            separators=(",", ":"),
        )
        return Response(
            content=payload_out,
            media_type="application/json",
            headers=_rpc_headers(),
        )

    # ---- route / method ----
    raw_route = payload.get("route")
    if not _valid_rpc_route(raw_route):
        _audit_rpc(plugin_id, page, "", "", "invalid_route", started)
        return _rpc_error(
            400, "route 必须是插件内相对路径（以 / 开头）", "PLUGIN_C6_RPC_INVALID"
        )
    route = raw_route  # type: ignore[assignment]
    raw_method = payload.get("method", "GET")
    if not isinstance(raw_method, str):
        _audit_rpc(plugin_id, page, route, "", "invalid_method", started)
        return _rpc_error(400, "method 必须是字符串", "PLUGIN_C6_RPC_INVALID")
    method = raw_method.upper()
    if method not in c6.RPC_METHODS:
        _audit_rpc(plugin_id, page, route, method, "invalid_method", started)
        return _rpc_error(
            400,
            f"method 不在允许范围（{'/'.join(sorted(c6.RPC_METHODS))}）",
            "PLUGIN_C6_RPC_INVALID",
        )
    handler = None
    # 快照一次路由表：插件延迟注册（register 返回后另起线程）可能在遍历时 append
    routes_snapshot = list(api.routes)
    for path, candidate, methods in routes_snapshot:
        if path == route and method in {str(item).upper() for item in methods}:
            handler = candidate
            break
    if handler is None:
        _audit_rpc(plugin_id, page, route, method, "not_found", started)
        return _rpc_error(
            404,
            f"插件未注册接口 {method} {route}",
            "PLUGIN_C6_ROUTE_NOT_FOUND",
        )

    # ---- body ----
    raw_body = payload.get("body")
    if method == "GET":
        args: tuple = ()
    else:
        if raw_body is None:
            raw_body = {}
        if not isinstance(raw_body, dict):
            _audit_rpc(plugin_id, page, route, method, "invalid_body", started)
            return _rpc_error(400, "body 必须是 JSON 对象", "PLUGIN_C6_RPC_INVALID")
        args = (dict(raw_body),)

    # ---- 进程内调用插件 handler ----
    if inspect.iscoroutinefunction(handler):
        try:
            result = await asyncio.wait_for(
                handler(*args), timeout=_RPC_HANDLER_TIMEOUT_SECONDS
            )
        except asyncio.TimeoutError:
            _audit_rpc(plugin_id, page, route, method, "timeout", started)
            return _rpc_error(200, "插件接口执行超时", "PLUGIN_C6_RPC_TIMEOUT")
        except AppError as exc:
            _audit_rpc(plugin_id, page, route, method, "error", started)
            return _rpc_error(200, exc.message or "插件接口执行失败", exc.code or "")
        except Exception as exc:  # noqa: BLE001
            _C6_AUDIT_LOGGER.warning(
                "c6.rpc handler 异常 plugin=%s route=%s type=%s",
                plugin_id,
                route,
                type(exc).__name__,
            )
            _audit_rpc(plugin_id, page, route, method, "error", started)
            return _rpc_error(200, "插件接口执行失败", "PLUGIN_C6_RPC_ERROR")
    else:
        # P2-3：同步 handler 用专用有界 executor；超时后线程无法强杀，槽位等它真正
        # 结束才释放；打满时 503（不把 FastAPI 的同步线程池拖住）。
        if not _try_acquire_rpc_slot():
            _audit_rpc(plugin_id, page, route, method, "busy", started)
            return _rpc_error(
                503,
                "插件接口繁忙，请稍后重试",
                "PLUGIN_C6_RPC_BUSY",
                {"Retry-After": "5"},
            )
        global _RPC_TIMEOUT_LEAKS
        future = _RPC_EXECUTOR.submit(handler, *args)
        future.add_done_callback(lambda _future: _release_rpc_slot())
        try:
            result = await asyncio.wait_for(
                asyncio.wrap_future(future), timeout=_RPC_HANDLER_TIMEOUT_SECONDS
            )
        except asyncio.TimeoutError:
            with _RPC_EXECUTOR_LOCK:
                _RPC_TIMEOUT_LEAKS += 1
            _C6_AUDIT_LOGGER.warning(
                "c6.rpc 同步 handler 超时（线程仍在运行，槽位占用）plugin=%s route=%s",
                plugin_id,
                route,
            )
            _audit_rpc(plugin_id, page, route, method, "timeout", started)
            return _rpc_error(200, "插件接口执行超时", "PLUGIN_C6_RPC_TIMEOUT")
        except AppError as exc:
            _audit_rpc(plugin_id, page, route, method, "error", started)
            return _rpc_error(200, exc.message or "插件接口执行失败", exc.code or "")
        except Exception as exc:  # noqa: BLE001 - 插件代码完全不可信，统一转可读错误
            _C6_AUDIT_LOGGER.warning(
                "c6.rpc handler 异常 plugin=%s route=%s type=%s",
                plugin_id,
                route,
                type(exc).__name__,
            )
            _audit_rpc(plugin_id, page, route, method, "error", started)
            return _rpc_error(200, "插件接口执行失败", "PLUGIN_C6_RPC_ERROR")

    # ---- 返回值：必须可 JSON 序列化且 ≤256KB ----
    try:
        result_text = json.dumps(
            result, ensure_ascii=False, allow_nan=False, separators=(",", ":")
        )
    except (TypeError, ValueError):
        _audit_rpc(plugin_id, page, route, method, "bad_result", started)
        return _rpc_error(
            200, "插件接口返回值不可 JSON 序列化", "PLUGIN_C6_RPC_BAD_RESULT"
        )
    if len(result_text.encode("utf-8")) > c6.MAX_RPC_RESPONSE_BYTES:
        _audit_rpc(plugin_id, page, route, method, "too_large", started)
        return _rpc_error(
            413,
            "插件接口返回值超过 256KB 上限",
            "PLUGIN_C6_RPC_TOO_LARGE",
        )
    _audit_rpc(plugin_id, page, route, method, "ok", started)
    return Response(
        content='{"ok":true,"data":' + result_text + "}",
        media_type="application/json",
        headers=_rpc_headers(),
    )


#: 媒体响应的安全头（``Cache-Control`` 与 media token TTL 对齐）。
#: ``Content-Security-Policy: ... sandbox`` 兜底：媒体端点同源、不在 sandbox iframe
#: 里，SVG 等可执行文档被直接导航时也不允许脚本（媒体 MIME 已排除 html/js）。
_MEDIA_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": c6.MEDIA_CACHE_CONTROL,
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Frame-Options": "DENY",
}


def _read_media_range(path: Path, start: int, length: int):
    with path.open("rb") as stream:
        stream.seek(start)
        while length > 0:
            chunk = stream.read(min(length, FileResponse.chunk_size))
            if not chunk:
                break
            length -= len(chunk)
            yield chunk


def _media_range_response(
    response: FileResponse,
    request: Request,
    path: Path,
    total: int,
    range_header: str,
) -> Response:
    """由宿主统一处理 Range，避免新版 Starlette 原生 416/400 丢失安全头。"""
    headers = dict(response.headers)
    match = re.fullmatch(
        r"bytes=([0-9]{0,20})-([0-9]{0,20})",
        range_header.strip(),
        flags=re.IGNORECASE,
    )
    if match is None or not any(match.groups()):
        return StreamingResponse(
            _read_media_range(path, 0, total),
            status_code=200,
            headers=headers,
        )
    if_range = request.headers.get("if-range")
    if if_range is not None and if_range not in (
        response.headers.get("etag"),
        response.headers.get("last-modified"),
    ):
        return StreamingResponse(
            _read_media_range(path, 0, total),
            status_code=200,
            headers=headers,
        )

    first, last = match.groups()
    if first:
        start = int(first)
        end = min(int(last), total - 1) if last else total - 1
    else:
        start = max(0, total - int(last))
        end = total - 1
    if start > end:
        headers["content-range"] = f"bytes */{total}"
        headers["content-length"] = "0"
        return Response(status_code=416, headers=headers)

    length = end - start + 1
    headers["content-range"] = f"bytes {start}-{end}/{total}"
    headers["content-length"] = str(length)
    return StreamingResponse(
        _read_media_range(path, start, length),
        status_code=206,
        headers=headers,
    )


@router.get("/c6/media/{plugin_id}/{token}/{path:path}")
def serve_c6_media(plugin_id: str, token: str, path: str, request: Request) -> Response:
    """服务 C6 插件 bundle 内的媒体文件（图片/音频/视频；**支持 Range**）。

    token 由已认证 RPC（``{op:"media"}``）签发，绑定 plugin + bundle 目录前缀 +
    ≤300s 过期；这里校验顺序与静态资源一致：路径语法 + **媒体 MIME 白名单**
    （404）→ media token（签名/过期/跨插件/跨路径前缀/kind，统一 403）→ 插件级门
    （仍加载 + ``ui_c6`` + 内置/verified/official，403）→ 真实路径解析（符号链接
    逃逸/黑名单/不存在 404）。

    带 ``Range`` 的请求统一由宿主解析：单字节区间返回 206 + ``Content-Range``，
    不可满足或越界区间返回 416；语法无效或未支持的多区间按 RFC 9110 忽略，
    返回完整 200。所有分支都保留安全头与 ``Accept-Ranges: bytes``，不把
    Range 交回 Starlette 原生 ``FileResponse``。``Cache-Control:
    private, max-age=300`` 与 token TTL 对齐（private 防共享缓存保存签名 URL），
    并带 ``nosniff`` / CSP ``sandbox`` / ``Referrer-Policy: no-referrer``。
    token 不写日志、不拼进错误文案。
    """
    rel_path = c6.normalize_media_path(path)
    if rel_path is None:
        raise HTTPException(status_code=404, detail="资源不存在")
    media_type = c6.media_mime_type_for(rel_path)
    if media_type is None:
        raise HTTPException(status_code=404, detail="资源不存在")
    try:
        c6.verify_media_token(token, plugin_id, rel_path)
    except AppError:
        raise HTTPException(status_code=403, detail="C6 媒体不可用") from None
    if not plugin_registry.c6_static_allowed(plugin_id):
        raise HTTPException(status_code=403, detail="C6 媒体不可用")
    file_path = c6.resolve_media_file(plugin_id, rel_path)
    if file_path is None:
        raise HTTPException(status_code=404, detail="资源不存在")
    try:
        stat_result = file_path.stat()
        if stat_result.st_size > c6.MAX_MEDIA_FILE_BYTES:
            raise HTTPException(status_code=404, detail="资源不存在")
    except OSError:
        raise HTTPException(status_code=404, detail="资源不存在") from None
    response = FileResponse(
        path=file_path,
        media_type=media_type,
        headers={**_MEDIA_SECURITY_HEADERS, "Accept-Ranges": "bytes"},
        stat_result=stat_result,
    )
    range_header = request.headers.get("range")
    if range_header is None:
        return response
    return _media_range_response(
        response,
        request,
        file_path,
        stat_result.st_size,
        range_header,
    )


@router.post("/c6/error")
async def c6_report_error(request: Request) -> Response:
    """C6 iframe 错误上报（SDK ``zhishi.reportError``；**凭 RPC token，无会话**）。

    请求体（简单请求 ``text/plain``，避免 CORS 预检）::

        {"token": "<RPC token>", "message": "播放失败", "stack": "...", "source": "player"}

    安全边界：

    1. body ≤16KB（流式累计；Content-Length 早拒 413）、JSON 对象、嵌套深度 ≤32、
       字段白名单 ``token/message/stack/source``——**不接受插件 id 字段**，插件
       id/page/sid 只从签名 RPC token 取（不能给任意插件伪造日志）；
    2. RPC token：签名/过期/kind/绑定字段（``verify_rpc_token``）；坏 token 按来源
       IP 记失败并 403（同 RPC），失败过多 429；
    3. 限流：每「插件 + sid」10 次/分钟（token 校验后计数）；超限 429 + Retry-After；
    4. 限长：message ≤2KB、stack ≤8KB、source ≤128 字符；控制字符（含换行）替换成
       空格后再写日志（防日志注入），超长截断并追加固定标记；
    5. 写入插件日志（``log_buffer``，设置页可见）与审计日志（``zhishi.c6.audit``：
       只记 plugin/page/source/status/长度/耗时，**不记 token / message / stack**）。

    成功返回 **204**（SDK 只看状态码）；token 无效 403；请求体非法 400；超限 413；
    限流 429。
    """
    started = time.perf_counter()
    client_key = _rpc_client_key(request)

    def _fail_before_token(status_code: int, message: str, code: str) -> JSONResponse:
        if not c6.rpc_failure_allowed(client_key):
            _audit_error("", "", "", "rate_limited", started)
            return _rpc_error(
                429,
                "C6 错误上报失败过于频繁，请稍后重试",
                "PLUGIN_C6_RATE_LIMITED",
                {"Retry-After": "60"},
            )
        return _rpc_error(status_code, message, code)

    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            declared_bytes = int(declared)
        except ValueError:
            return _fail_before_token(
                400, "Content-Length 不合法", "PLUGIN_C6_ERROR_INVALID"
            )
        if declared_bytes < 0:
            return _fail_before_token(
                400, "Content-Length 不合法", "PLUGIN_C6_ERROR_INVALID"
            )
        if declared_bytes > c6.MAX_ERROR_REQUEST_BYTES:
            return _fail_before_token(
                413, "C6 错误上报请求体过大", "PLUGIN_C6_ERROR_TOO_LARGE"
            )
    raw = await _read_limited_body(request, c6.MAX_ERROR_REQUEST_BYTES)
    if raw is None:
        return _fail_before_token(
            413, "C6 错误上报请求体过大", "PLUGIN_C6_ERROR_TOO_LARGE"
        )
    if not raw:
        return _fail_before_token(
            400, "C6 错误上报请求体不能为空", "PLUGIN_C6_ERROR_INVALID"
        )
    if _json_nesting_too_deep(raw):
        return _fail_before_token(
            400, "C6 错误上报请求体嵌套过深", "PLUGIN_C6_ERROR_INVALID"
        )
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return _fail_before_token(
            400, "C6 错误上报请求体不是合法 JSON", "PLUGIN_C6_ERROR_INVALID"
        )
    if not isinstance(payload, dict):
        return _fail_before_token(
            400, "C6 错误上报请求体必须是 JSON 对象", "PLUGIN_C6_ERROR_INVALID"
        )
    unknown = set(payload) - _ERROR_REQUEST_FIELDS
    if unknown:
        return _fail_before_token(
            400,
            f"C6 错误上报请求含未知字段 {sorted(unknown)}",
            "PLUGIN_C6_ERROR_INVALID",
        )

    try:
        claims = c6.verify_rpc_token(payload.get("token"))
    except AppError:
        if not c6.rpc_failure_allowed(client_key):
            _audit_error("", "", "", "rate_limited", started)
            return _rpc_error(
                429,
                "C6 错误上报失败过于频繁，请稍后重试",
                "PLUGIN_C6_RATE_LIMITED",
                {"Retry-After": "60"},
            )
        _audit_error("", "", "", "invalid_token", started)
        return _rpc_error(
            403, "C6 调用令牌无效或已过期", "PLUGIN_C6_TOKEN_INVALID"
        )
    plugin_id = claims["p"]
    page = claims["g"]
    sid = claims["s"]

    raw_message = payload.get("message")
    if not isinstance(raw_message, str) or not raw_message.strip():
        _audit_error(plugin_id, page, "", "invalid", started)
        return _rpc_error(
            400, "错误上报必须带非空字符串 message", "PLUGIN_C6_ERROR_INVALID"
        )

    if not c6.error_rate_allow(plugin_id, sid):
        _audit_error(plugin_id, page, "", "rate_limited", started)
        return _rpc_error(
            429,
            "C6 错误上报过于频繁（每插件每会话 10 次/分钟）",
            "PLUGIN_C6_RATE_LIMITED",
            {"Retry-After": "60"},
        )

    message = c6.sanitize_error_text(raw_message, c6.MAX_ERROR_MESSAGE_CHARS)
    stack = c6.sanitize_error_text(payload.get("stack"), c6.MAX_ERROR_STACK_CHARS)
    source = c6.sanitize_error_text(payload.get("source"), c6.MAX_ERROR_SOURCE_CHARS)
    if not message:
        message = "(空错误信息)"
    # 插件日志（设置页排障用）：正文进 log_buffer；stack 作为 extra（buffer 会按
    # 自身规则截断 extra 值）。审计只记长度，不落正文。
    log_buffer.append(
        plugin_id,
        "error",
        f"C6 iframe 错误：{message}",
        page=page,
        source=source or "-",
        stack=stack[:2000] if stack else "-",
    )
    _audit_error(
        plugin_id,
        page,
        source,
        "reported",
        started,
        message_chars=len(message),
        stack_chars=len(stack),
    )
    return Response(status_code=204, headers=_rpc_headers())


@router.get("/c6/{plugin_id}/{token}/{path:path}")
def serve_c6_asset(plugin_id: str, token: str, path: str, request: Request) -> Response:
    """服务 C6 插件目录内的静态文件（**只 GET**）。

    安全检查顺序（P2-4：**先路径/token、后插件门**，避免未鉴权请求靠 403/404
    状态码枚举"插件是否存在 / 是否 C6 可信"）：

    1. 路径语法 + MIME 白名单（否则 404；不暴露"是路径非法还是文件不存在"）；
    2. token 校验（无/坏/过期/跨插件/跨路径前缀 → 统一 403）；
    3. 插件级门：插件仍加载、有 ``ui_c6``、内置/verified/official（否则统一 403；
       token 有效说明它曾由可信页面签发，此时不需要对匿名探测者隐藏状态）；
    4. 解析到插件目录内的真实文件（符号链接逃逸/不存在 → 404）。

    响应头：严格 CSP（见 ``_c6_csp``）、``X-Content-Type-Options: nosniff``、
    ``Cache-Control: no-store``（token 在 URL 里，不能被共享缓存复用）、
    ``Referrer-Policy: no-referrer``。token 不写日志、不拼进错误文案。
    """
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
    if not plugin_registry.c6_static_allowed(plugin_id):
        # 只能凭有效 token 走到这里（未鉴权探测无法区分"插件不存在/不可信"）
        raise HTTPException(status_code=403, detail="C6 资源不可用")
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

