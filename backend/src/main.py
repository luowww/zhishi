"""知拾后端入口。

启动：python -m src.main
也可打包为 zhishi-backend.exe（无窗口后台模式）。
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import sys
import time
from contextlib import asynccontextmanager
from logging.handlers import RotatingFileHandler
from pathlib import Path

# 确保 backend/ 在 sys.path（python -m src.main 时 cwd=backend）
_BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .api.kb import router as kb_router
from .api.public_library import router as public_library_router
from .api.questions import router as questions_router
from .api.exam_papers import router as exam_papers_router
from .api.materials import router as materials_router
from .api.quiz import router as quiz_router
from .api.study_plan import router as study_plan_router
from .api.tutor import router as tutor_router
from .api.chat import router as chat_router
from .api.companion import router as companion_router
from .api.analytics import router as analytics_router
from .api.tracking import router as tracking_router
from .api.learning import router as learning_router
from .api.parse import router as parse_router
from .api.tasks import router as tasks_router
from .api.onboarding import router as onboarding_router
from .api.system import router as system_router
from .api.auth import router as auth_router
from .api.uploads import router as uploads_router
from .api.media import router as media_router
from .api.jobs import router as jobs_router
from .api.sync import router as sync_router
from .api.storage import router as storage_router
from .api.points import router as points_router
from .core.config import config
from .core.database import SessionLocal, init_db, migrate_legacy_data, restore_active_user
from .core.errors import AppError
from .core.paths import frontend_dist_dir, is_frozen, runtime_dir
from .services import auth as auth_service
from .services.kb import ensure_default_collections, resume_interrupted_parses

logger = logging.getLogger(__name__)

_FRONTEND_DIST = frontend_dist_dir()


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    """启动/关闭钩子。

    用 lifespan 而不是 ``@app.on_event("startup")``：后者在 FastAPI 0.165 已标
    废弃（会打 DeprecationWarning），下个大版本会直接删掉。两个启动步骤的顺序
    保持原样：先同步初始化（建库 / 恢复账号库 / 收口分区 / 续跑解析），再起后台轮询。

    ``_on_startup`` / ``_start_task_poll`` 定义在文件后面：Python 在**调用时**才
    解析名字，所以这里提前引用没问题。
    """
    _on_startup()
    await _start_task_poll()
    yield


app = FastAPI(title="知拾", version="0.1.0", lifespan=_lifespan)

# 插件接口必须在开始服务前挂上（内置插件是纯 Python 注册，毫秒级；
# MCP 走 warmup_async 在后台连，不拖慢启动）
from .plugins.registry import plugin_registry as _plugin_registry

_plugin_registry.mount_routes(app)


@app.exception_handler(AppError)
async def _app_error_handler(request: Request, exc: AppError):
    content: dict = {"detail": exc.message}
    if getattr(exc, "code", None):
        content["code"] = exc.code
    return JSONResponse(status_code=exc.status_code, content=content)

#: 默认允许的浏览器来源：只放行**本机回环**（桌面端 / vite dev）与 Capacitor
#: 本地壳。生产同源托管时浏览器根本不需要 CORS；跨 origin 部署用
#: ``ZHISHI_CORS_ORIGINS`` 显式追加（逗号分隔），**绝不放行 ``null`` / ``*``**。
#: 旧配置 ``allow_origin_regex=".*"`` 会把任意 Origin（含 ``null``）反射并允许
#: 凭证，等于把整个会话/泄漏的 C6 token 交给同 site 恶意页面（C6 审查 P1-1）。
_CORS_LOOPBACK_ORIGIN_RE = (
    r"^(?:https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?"
    r"|(?:capacitor|ionic)://localhost)$"
)
#: 额外 origin 的精确语法：scheme + host + 可选端口；不接受通配/``null``。
_CORS_EXTRA_ORIGIN_RE = re.compile(
    r"^(?:https?|capacitor|ionic)://[A-Za-z0-9.\-\[\]]+(?::\d{1,5})?$"
)


def _extra_cors_origins() -> list[str]:
    """``ZHISHI_CORS_ORIGINS``（逗号分隔）里的额外 origin；非法项直接忽略。"""
    raw = os.environ.get("ZHISHI_CORS_ORIGINS", "")
    origins: list[str] = []
    for part in raw.split(","):
        origin = part.strip().rstrip("/")
        if not origin or not _CORS_EXTRA_ORIGIN_RE.match(origin):
            continue
        if origin not in origins:
            origins.append(origin)
    return origins


app.add_middleware(
    CORSMiddleware,
    allow_origins=_extra_cors_origins(),
    allow_origin_regex=_CORS_LOOPBACK_ORIGIN_RE,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)


@app.middleware("http")
async def _cors_credentials_only_with_origin(request: Request, call_next):
    """Starlette 对**未匹配**的 Origin 也会带 ``Allow-Credentials: true``。

    浏览器只在同时收到 ``Access-Control-Allow-Origin`` 时才放行，所以单独一个
    credentials 头不可利用；但为了不留下「任意 Origin 允许凭证」的误读（C6 审查
    P1-1 的检查项），这里在缺少 ACAO 时把它删掉。
    """
    response = await call_next(request)
    if response.headers.get("access-control-allow-credentials") and not response.headers.get(
        "access-control-allow-origin"
    ):
        del response.headers["access-control-allow-credentials"]
    return response

# 需要登录的白名单：这几个接口公开（首次初始化 / 登录 / 探活 / 清缓存）
_PUBLIC_API = {
    "/api/v1/auth/status",
    "/api/v1/auth/setup",
    "/api/v1/auth/login",
    # 云端账号（zhixu）：登录页此时还没有本地会话，必须放行
    "/api/v1/auth/zhixu/status",
    "/api/v1/auth/zhixu/login",
    "/api/v1/auth/zhixu/register",
    "/api/v1/auth/zhixu/send-code",
    # 注册页要先问「用哪种人机校验」再取挑战（BUG-20261210-01）；
    # 与 api/auth.py 的 ZHIXU_PUBLIC_PATHS 保持同步
    "/api/v1/auth/zhixu/register-policy",
    "/api/v1/auth/zhixu/register-captcha",
    "/api/v1/auth/captcha",
    "/api/v1/pwa-reset",
}


#: C6 插件静态资源前缀：请求来自 sandbox iframe（无 allow-same-origin），
#: 浏览器不保证带会话 Cookie；这些是**只读静态文件**，鉴权靠端点内校验的
#: 短期 HMAC token（见 plugins/c6.py）。这里只放行 GET，签发 token 的
#: POST /api/v1/plugins-ui/c6/{id}/index 以及其它 /api/v1 接口仍走会话鉴权。
_C6_STATIC_PREFIX = "/api/v1/plugins-ui/c6/"

#: C6 SDK 的宿主 RPC 端点：sandbox iframe 没有会话 Cookie，鉴权靠请求体里的
#: **短期 RPC token**（HMAC，绑定 plugin/page/sid/bundle，TTL 300s），不是 Cookie。
#: 只放行这一个精确路径的 POST；其它写接口、以及签发 token 的 index 仍要会话。
_C6_RPC_PATH = "/api/v1/plugins-ui/c6/rpc"

#: C6 iframe 错误上报端点（M6）：同样凭请求体里的 RPC token（无会话），只放行
#: 这一个精确路径的 POST；插件 id/page 只从签名 token 取，不能伪造任意插件日志。
_C6_ERROR_PATH = "/api/v1/plugins-ui/c6/error"

#: C2 表单提交（带 ``X-Zhishi-Plugin-Form`` 头）的宿主侧硬约束。普通插件 POST
#: 不带该头，行为完全不变（不误伤 english 的上传等既有写接口）。
_FORM_GUARD_PATH_PREFIX = "/api/v1/plugins/"


def _plugin_form_origin_ok(request: Request) -> bool:
    """表单提交必须带 Origin 且与 Host 同源（缺 Origin 也拒绝）。

    ``SameSite=Lax`` 是浏览器侧主防线；这里对**声明为表单提交**的请求再加一道
    Origin 校验，避免未来 Cookie 策略/个别客户端丢 Origin 时整条链路裸奔。
    """
    origin = request.headers.get("origin")
    host = request.headers.get("host")
    if not origin or not host:
        return False
    from urllib.parse import urlparse

    try:
        return urlparse(origin).netloc == host
    except ValueError:  # pragma: no cover - urlparse 对异常输入也能返回，防御式兜底
        return False


async def _read_plugin_form_body(request: Request) -> bytes | None:
    """流式累计读取表单请求体，超过上限返回 ``None``（不把巨量 body 读进内存）。

    Starlette 的 ``BaseHTTPMiddleware`` 里调用 ``request.stream()`` 会把下游 body
    变成空；这里手动缓存到 ``request._body``（与 ``Request.body()`` 同名的私有缓存），
    下游 FastAPI 仍能正常解析请求体。
    """
    from .plugins.pages import MAX_FORM_BODY_BYTES

    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_FORM_BODY_BYTES:
            return None
        chunks.append(chunk)
    raw = b"".join(chunks)
    request._body = raw  # type: ignore[attr-defined] - Starlette 的 body 缓存
    return raw


async def _guard_plugin_form_request(request: Request) -> JSONResponse | None:
    """C2 表单提交的宿主侧请求体校验（P2-1：把文档宣称的契约真正落地）。

    只对「POST /api/v1/plugins/** + ``X-Zhishi-Plugin-Form: 1``」生效：

    - Origin 必须存在且与 Host 同源（CSRF 纵深防御）；
    - ``Content-Type`` 必须是 ``application/json``（宿主强制 JSON-only，不依赖插件
      handler 自己怎么写）；
    - body ≤ 64KB（先看 Content-Length 早拒，再看实际字节；超限 413）；
    - body 必须是扁平 JSON 对象：≤10 字段、字段名白名单、值仅字符串/有限数字/
      布尔、字符串 ≤2000 字符（不合法 400）。

    校验通过后 ``request.body()`` 已缓存，下游 FastAPI 仍能正常解析请求体。
    """
    from .plugins.pages import (
        FORM_REQUEST_HEADER,
        FORM_REQUEST_HEADER_VALUE,
        MAX_FORM_BODY_BYTES,
        validate_form_request_body,
    )

    if request.method != "POST" or not request.url.path.startswith(
        _FORM_GUARD_PATH_PREFIX
    ):
        return None
    if request.headers.get(FORM_REQUEST_HEADER) != FORM_REQUEST_HEADER_VALUE:
        return None
    if not _plugin_form_origin_ok(request):
        return JSONResponse(
            status_code=403,
            content={"detail": "跨站请求被拒绝", "code": "PLUGIN_FORM_ORIGIN_DENIED"},
        )
    content_type = (
        request.headers.get("content-type", "").split(";")[0].strip().lower()
    )
    if content_type != "application/json":
        return JSONResponse(
            status_code=400,
            content={
                "detail": "表单提交必须使用 Content-Type: application/json",
                "code": "PLUGIN_FORM_INVALID",
            },
        )
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            declared_bytes = int(declared)
        except ValueError:
            declared_bytes = -1
        if declared_bytes < 0:
            return JSONResponse(
                status_code=400,
                content={"detail": "Content-Length 不合法", "code": "PLUGIN_FORM_INVALID"},
            )
        if declared_bytes > MAX_FORM_BODY_BYTES:
            return JSONResponse(
                status_code=413,
                content={
                    "detail": f"表单提交体超过 {MAX_FORM_BODY_BYTES} 字节上限",
                    "code": "PLUGIN_FORM_PAYLOAD_TOO_LARGE",
                },
            )
    raw = await _read_plugin_form_body(request)
    if raw is None:
        return JSONResponse(
            status_code=413,
            content={
                "detail": f"表单提交体超过 {MAX_FORM_BODY_BYTES} 字节上限",
                "code": "PLUGIN_FORM_PAYLOAD_TOO_LARGE",
            },
        )
    try:
        validate_form_request_body(raw)
    except AppError as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={"detail": exc.message, "code": exc.code},
        )
    return None


@app.middleware("http")
async def _auth_guard(request: Request, call_next):
    """保护 /api/v1/*：解析会话 Cookie，未登录返回 401；写操作校验同源。"""
    path = request.url.path
    if request.method == "OPTIONS" or not path.startswith("/api/v1"):
        return await call_next(request)

    # C6 的两个免会话通道：sandbox iframe 没有宿主 Cookie，鉴权在端点内用 HMAC
    # token 完成。**先放行再解析会话**，避免未认证请求白跑一次会话 DB 查询。
    # - 静态资源 / sdk.js / 媒体签名 URL：只放行 GET，端点内验短期 token；
    # - RPC / 错误上报：只放行精确路径 POST，端点内验 RPC token（会话/账号也由
    #   RPC 端点校验；错误上报只校验 token 本身）。
    if request.method == "GET" and path.startswith(_C6_STATIC_PREFIX):
        return await call_next(request)
    if request.method == "POST" and path in (_C6_RPC_PATH, _C6_ERROR_PATH):
        return await call_next(request)

    db = SessionLocal()
    try:
        user = auth_service.resolve_session(
            db, request.cookies.get(auth_service.SESSION_COOKIE)
        )
    finally:
        db.close()
    request.state.user = user

    if path in _PUBLIC_API:
        return await call_next(request)

    if user is None:
        return JSONResponse(status_code=401, content={"detail": "未登录"})

    # 简单的 CSRF 防护：写操作若带 Origin，必须与当前 Host 同源
    if request.method in ("POST", "PUT", "PATCH", "DELETE"):
        origin = request.headers.get("origin")
        host = request.headers.get("host")
        if origin and host:
            from urllib.parse import urlparse

            if urlparse(origin).netloc != host:
                return JSONResponse(status_code=403, content={"detail": "跨站请求被拒绝"})

    # C2 表单提交：宿主强制 JSON Content-Type / Origin / 体积 / 扁平标量 / 字段白名单
    rejection = await _guard_plugin_form_request(request)
    if rejection is not None:
        return rejection

    return await call_next(request)


@app.middleware("http")
async def _sse_no_buffering(request: Request, call_next):
    """给所有 SSE 响应打上「别缓冲、别压缩」的头。

    流式回复必须边生成边到达客户端，否则前端只能等整段结束才看到字
    （平板上表现为「光标一直闪、一个字都不出来」）。
    `no-transform` 挡压缩型反代，`X-Accel-Buffering` 挡 nginx 一类缓冲。
    """
    response = await call_next(request)
    if response.headers.get("content-type", "").startswith("text/event-stream"):
        response.headers["Cache-Control"] = "no-cache, no-transform"
        response.headers["X-Accel-Buffering"] = "no"
    return response


#: C6 失败响应（403/404/405/401…）的兜底安全头。成功响应由端点设置完整头；
#: 失败响应走 FastAPI 默认处理器，需要在这里统一补 no-store / 防嗅探 / 禁被框。
_C6_FAILURE_CSP = "default-src 'none'; frame-ancestors 'none'"


@app.middleware("http")
async def _c6_failure_headers(request: Request, call_next):
    """给 ``/api/v1/plugins-ui/c6/`` 的所有失败响应补安全头（C6 审查 P3-4）。"""
    response = await call_next(request)
    if request.url.path.startswith(_C6_STATIC_PREFIX) and response.status_code >= 400:
        response.headers.setdefault("Cache-Control", "no-store")
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Content-Security-Policy", _C6_FAILURE_CSP)
        response.headers.setdefault("Referrer-Policy", "no-referrer")
    return response


app.include_router(auth_router)
app.include_router(kb_router)
app.include_router(public_library_router)
app.include_router(questions_router)
app.include_router(exam_papers_router)
app.include_router(materials_router)
app.include_router(quiz_router)
app.include_router(study_plan_router)
app.include_router(tutor_router)
app.include_router(chat_router)
app.include_router(companion_router)
app.include_router(analytics_router)
app.include_router(tracking_router)
app.include_router(learning_router)
app.include_router(parse_router)
app.include_router(tasks_router)
app.include_router(onboarding_router)
app.include_router(system_router)
app.include_router(uploads_router)
app.include_router(media_router)
app.include_router(jobs_router)
app.include_router(sync_router)
app.include_router(storage_router)
app.include_router(points_router)

_START_TIME = time.time()


@app.get("/health")
def health() -> dict:
    return {
        "status": "ok",
        "uptime_seconds": int(time.time() - _START_TIME),
        "max_concurrency": config.max_concurrency,
    }


def _on_startup() -> None:
    """同步启动逻辑（由 :func:`_lifespan` 调用）。"""
    # C6 token 不落日志：uvicorn 日志配置在 run() 时才生效，所以在这里装过滤器
    _install_c6_log_redaction()
    config.ensure_dirs()
    # 多用户：先把匿名库建好（迁移要读它的表），再按 active_user.json 切回上次
    # 登录的账号库；升级上来的老单用户库（匿名库里还挂着 zhixu 账号）在第一次
    # 启动时自动搬到对应账号库。
    init_db()
    try:
        restored = restore_active_user()
        if restored:
            logger.info("已恢复上次登录的账号库：%s", restored)
        elif not config.remote_only:
            migrated = migrate_legacy_data()
            if migrated:
                logger.warning("单用户数据已迁移到账号库：%s", migrated)
    except Exception:
        logger.exception("恢复账号库失败")
    config.ensure_dirs()  # 当前账号的 storage 目录

    # 恢复短效 LLM 网关 key 的后台续期线程（重启后不能等用户重新登录）
    try:
        from .core.database import current_user_key
        from .services import zhixu_auth
        from .services.gateway_key_refresher import start_refresher
        from .services.sync import device_id as _device_id

        account_key = current_user_key()
        refresh_db = SessionLocal()
        try:
            account = zhixu_auth.get_account(refresh_db)
        finally:
            refresh_db.close()
        if account_key and account is not None and (account.access_token or "").strip():
            start_refresher(
                account_key,
                account.access_token,
                account.base_url,
                _device_id(),
                getattr(account, "api_key_expires_at", None),
            )
    except Exception:  # noqa: BLE001 - 续期线程失败不阻断启动
        logger.warning("启动短效网关 key 续期线程失败", exc_info=True)

    # 旧数据迁移：英语插件卷子 → 主程序 exam_papers；生词本 → english 插件
    try:
        from .models import PluginData, PluginDataOutbox
        from .services.legacy_english_paper_migration import migrate_legacy_english_papers
        from .services.wordbook_migration import migrate_wordbook_data

        mig_db = SessionLocal()
        try:
            paper_report = migrate_legacy_english_papers(mig_db)
            wordbook_report = migrate_wordbook_data(mig_db)
            if paper_report["migrated"] or wordbook_report["copied"]:
                logger.warning(
                    "旧英语数据迁移完成：试卷=%s 生词本=%s",
                    paper_report,
                    wordbook_report,
                )
        finally:
            mig_db.close()
    except Exception:  # noqa: BLE001 - 迁移失败不阻塞启动
        logger.exception("旧英语数据迁移失败（不影响启动）")

    db = SessionLocal()
    try:
        ensure_default_collections(db)
        # 一次性收口：老版本用随机 UUID 建的默认分区 → 统一到 default-study，
        # 并清掉「生活区」（产品上不做）。幂等：没有多余分区时什么都不做。
        try:
            from .services.kb import merge_collections_into_study

            merge_collections_into_study(db)
        except Exception:
            logger.warning("分区合并失败，跳过", exc_info=True)
            # 合并中途失败会把 session 留成 pending-rollback 状态，
            # 不 rollback 的话后面任何查询都会抛 PendingRollbackError，整个启动就挂了。
            db.rollback()
        requeued, failed = resume_interrupted_parses(db)
        if requeued or failed:
            logger.warning(
                "中断的解析已处理：重新入队 %s 个、原文件缺失判失败 %s 个", requeued, failed
            )
    finally:
        db.close()
    # 插件（MCP server）在后台连，避免第一次对话卡在握手/超时上
    from .plugins.registry import plugin_registry

    plugin_registry.warmup_async()


async def _poll_task_completion() -> None:
    from .services.task import evaluate

    while True:
        await asyncio.sleep(180)
        db = SessionLocal()
        try:
            evaluate(db)
        except Exception:
            logger.exception("定时检查任务完成失败")
        finally:
            db.close()


async def _poll_sync() -> None:
    """每 5 分钟把本地 outbox 推给 zhixu（未登录时静默跳过）。

    启动时先跑一次 bootstrap：补推「从没推过」的表（升级前创建的历史数据），
    用户不需要手动点任何按钮。
    """
    from .services.sync import sync_service

    # 启动先补推一次（已登录才有意义；未登录时内部直接返回）
    db = SessionLocal()
    try:
        result = await sync_service.bootstrap(db)
        if result.get("enqueued"):
            logger.info("启动补推：%s", result.get("enqueued"))
    except Exception:
        logger.warning("启动补推失败", exc_info=True)
    finally:
        db.close()

    # 插件数据：启动时拉一次（失败不影响启动）
    try:
        from .plugins import data_sync

        await asyncio.to_thread(data_sync.sync_now)
    except Exception:
        logger.warning("启动插件数据同步失败", exc_info=True)

    # 一次性全量重推（契约 §3.6.2）：把「历史上没推成功 / 服务端静默丢了」的
    # 孤儿行补上。只跑一次（sync_state 留哨兵），重活放线程里别卡事件循环。
    try:
        counts = await asyncio.to_thread(sync_service.repush_once_detached)
        if counts:
            logger.warning("一次性全量重推入队：%s", counts)
    except Exception:
        logger.warning("一次性全量重推失败（不影响同步）", exc_info=True)

    while True:
        await asyncio.sleep(300)
        db = SessionLocal()
        try:
            # 每次定时也检查一遍「有没有从没推过的表」（比如升级后新加的表）
            # enqueue_all 是同步重活，放线程里跑，别卡住事件循环（见 enqueue_all_detached）
            await asyncio.to_thread(sync_service.enqueue_all_detached)
            result = await sync_service.push(db)
            if result.get("pushed"):
                logger.info("定时同步：推送 %s 条", result.get("pushed"))
        except Exception:
            logger.warning("定时同步失败", exc_info=True)
        finally:
            db.close()

        # 插件数据：独立队列轮询（也负责 next_retry_at 到期的重试）
        try:
            from .plugins import data_sync

            await asyncio.to_thread(data_sync.sync_now)
        except Exception:
            logger.warning("定时插件数据同步失败", exc_info=True)


async def _start_task_poll() -> None:
    """起后台轮询任务（由 :func:`_lifespan` 调用）。"""
    asyncio.create_task(_poll_task_completion())
    asyncio.create_task(_poll_sync())


_NO_STORE = {
    "Cache-Control": "no-cache, no-store, must-revalidate",
    "Pragma": "no-cache",
}
_NO_CACHE_FILES = {"index.html", "sw.js", "registerSW.js", "manifest.webmanifest"}


@app.get("/api/v1/pwa-reset", include_in_schema=False)
def pwa_reset():
    return HTMLResponse(
        content="""<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><title>刷新缓存</title></head>
<body>
<p>正在清除离线缓存并重新加载…</p>
<script>
(async () => {
  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((r) => r.unregister()));
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
  } catch (e) {}
  location.replace("/");
})();
</script>
</body>
</html>""",
        headers={**_NO_STORE, "Clear-Site-Data": '"cache", "storage"'},
    )


def _mount_frontend() -> None:
    if not _FRONTEND_DIST.is_dir() or not (_FRONTEND_DIST / "index.html").is_file():
        logger.warning("未找到前端产物 %s，跳过静态托管（请先在 frontend 执行 npm run build）", _FRONTEND_DIST)
        return

    assets = _FRONTEND_DIST / "assets"
    if assets.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets)), name="assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa_fallback(full_path: str):
        if full_path.startswith("api/") or full_path == "health":
            raise HTTPException(status_code=404)
        target = (_FRONTEND_DIST / full_path).resolve()
        try:
            target.relative_to(_FRONTEND_DIST.resolve())
        except ValueError:
            raise HTTPException(status_code=404)
        if full_path and target.is_file():
            if target.name in _NO_CACHE_FILES:
                return FileResponse(target, headers=_NO_STORE)
            return FileResponse(target)
        return FileResponse(_FRONTEND_DIST / "index.html", headers=_NO_STORE)

    logger.info("前端静态托管已启用: %s", _FRONTEND_DIST)


_mount_frontend()


def _setup_file_logging() -> None:
    """应用日志落盘（幂等）。

    **必须在模块级调用**：`uvicorn --reload` 时子进程只 import 这个模块、不执行
    `main()`。只在 `main()` 里挂 FileHandler 的话，reload 模式下应用日志一行都
    不会落盘 —— 排查「关卡学习为什么降级」时就吃过这个亏。
    """
    log_path = (
        runtime_dir() / "zhishi-backend.log"
        if is_frozen()
        else _BACKEND_DIR.parent / "logs" / "backend.log"
    )
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        app_logger = logging.getLogger("src")
        if any(getattr(h, "_zhishi_file", False) for h in app_logger.handlers):
            return
        fh = RotatingFileHandler(
            log_path, maxBytes=8 * 1024 * 1024, backupCount=3, encoding="utf-8"
        )
        fh._zhishi_file = True  # 标记：reload 时同一进程会再跑一遍，别挂第二个
        fh.setFormatter(
            logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
        )
        app_logger.addHandler(fh)
        if app_logger.level in (logging.NOTSET, logging.WARNING):
            app_logger.setLevel(logging.INFO)
    except OSError:
        pass


#: C6 静态/媒体资源的 token 在 URL 路径段里（sandbox iframe 相对子资源要继承它，
#: 媒体签名 URL 也把 media token 放路径段）。访问日志（uvicorn.access）会打完整
#: URL，所以这里统一脱敏：**任何日志里都不出现 token**。token 本身短期
#: （≤300s）、只读、绑定插件，脱敏是纵深防御。媒体路径形如
#: ``/api/v1/plugins-ui/c6/media/{plugin_id}/{token}/{path}``，静态路径形如
#: ``/api/v1/plugins-ui/c6/{plugin_id}/{token}/{path}``，两者都只保留 token 前的
#: 前缀 + token 后的路径段，中间 token 换成 ``<redacted>``。
_C6_TOKEN_IN_LOG_RE = re.compile(
    r"(/api/v1/plugins-ui/c6/(?:media/)?[^/\s]+/)[^/\s\"']+(/[^\s\"']*)?"
)


def _redact_c6_token_url(value: str) -> str:
    """把日志里的 C6 静态资源 token 换成 ``<redacted>``（纯函数，方便测试）。"""
    if not isinstance(value, str) or "/api/v1/plugins-ui/c6/" not in value:
        return value
    return _C6_TOKEN_IN_LOG_RE.sub(r"\1<redacted>\2", value)


class _C6TokenRedactFilter(logging.Filter):
    """给 uvicorn access 日志挂的过滤器（访问日志可能带完整 URL）。"""

    def filter(self, record: logging.LogRecord) -> bool:  # noqa: A003 - logging API
        args = record.args
        if isinstance(args, tuple):
            redacted = tuple(_redact_c6_token_url(item) for item in args)
            if redacted != args:
                record.args = redacted
        elif isinstance(args, dict):
            record.args = {
                key: _redact_c6_token_url(item) for key, item in args.items()
            }
        return True


def _install_c6_log_redaction() -> None:
    """安装日志脱敏过滤器（幂等；在启动时调用，此时 uvicorn 日志配置已生效）。"""
    access_logger = logging.getLogger("uvicorn.access")
    if any(isinstance(item, _C6TokenRedactFilter) for item in access_logger.filters):
        return
    access_logger.addFilter(_C6TokenRedactFilter())


_setup_file_logging()


def main() -> None:
    import logging
    import uvicorn

    desktop = (
        is_frozen()
        or os.environ.get("ZHISHI_DESKTOP", "").strip().lower() in {"1", "true", "yes"}
    )
    reload = (
        not desktop
        and os.environ.get("ZHISHI_RELOAD", "1").strip().lower() not in {"0", "false", "no"}
    )
    host = "127.0.0.1" if desktop else "0.0.0.0"
    # 端口可配置：同一台机器跑多个实例时用 ZHISHI_PORT 区分
    try:
        port = int(os.environ.get("ZHISHI_PORT", "").strip() or 17777)
    except ValueError:
        port = 17777

    # 应用日志落盘在模块级已经挂好（见 _setup_file_logging），这里只切工作目录
    try:
        os.chdir(runtime_dir())
    except OSError:
        pass

    print()
    print("=============== 知拾 访问地址 ===============")
    print(f"  本机访问:   http://127.0.0.1:{port}")
    if not desktop:
        print(f"  局域网:     同一 WiFi 下用本机 IP:{port}")
    if desktop:
        print("  模式:       后台（冻结/桌面）")
    print("=============================================")
    print()
    sys.stdout.flush()

    if desktop or is_frozen():
        uvicorn.run(app, host=host, port=port, reload=False, log_level="info")
    else:
        uvicorn.run("src.main:app", host=host, port=port, reload=reload)


if __name__ == "__main__":
    main()

