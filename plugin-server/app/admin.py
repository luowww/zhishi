"""极简审核后台（v1.1，无构建链）。

给独立插件市场服务器加一个浏览器可用的审核页面，省掉 curl：

- ``GET  /admin``                     单页 HTML（未登录时返回登录页，状态码 401）
- ``POST /api/v1/admin/login``        ``{"token": "..."}`` → 签发 HttpOnly 会话 cookie
- ``POST /api/v1/admin/logout``       吊销当前服务端会话并清 cookie

认证设计
--------
管理 API 同时接受两种身份：

1. ``Authorization: Bearer <admin token>``（curl / 自动化，既有方式）
2. 登录后拿到的会话 cookie（浏览器页面用；前端 JS 不接触 token）

会话是**服务端可吊销**的 opaque 随机值：

- cookie 里是 ``secrets.token_urlsafe(32)`` 的随机 sid，不含 user_id / 过期时间；
- 服务端 ``admin_sessions`` 表存 ``sha256(sid)``、user_id、expires_at、revoked、created_at；
- 登录写一行、登出置 ``revoked=1``、每次请求查表校验；过期/吊销后旧 cookie 立即 401；
- 有效期 8 小时（需求上限），Path=/，HttpOnly，SameSite=Lax，并按
  ``settings.secure_cookies`` / 请求 scheme / ``X-Forwarded-Proto`` 决定是否 Secure。

登录防爆破
----------
同一来源 IP 连续失败 5 次锁 5 分钟（进程内计数 + 失败审计日志）。锁定期间 login
返回 429 + ``Retry-After``。

安全
----
- 除 login 外所有 admin 路由都走 ``make_admin_auth``；未登录 401，非管理员 403。
- 页面 CSP：``default-src 'none'`` + script/style 仅 nonce，不放开 ``'unsafe-inline'``；
  页面不使用外链资源，JS 全部走 ``addEventListener``，无内联事件属性。
- 所有来自数据库的字段（插件名 / changelog / 上传者 / sha256 / 时间 / 审核备注）在服务端
  ``html.escape``，前端刷新时用 ``textContent`` 重建 DOM，双保险防 XSS。
- 管理后台所有响应 ``Cache-Control: no-store, private``（由 main.py 中间件统一加）。
"""

from __future__ import annotations

import hashlib
import hmac
import html as html_lib
import logging
import math
import re
import secrets
import threading
import time
from urllib.parse import urlsplit

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Request, Response
from fastapi.responses import HTMLResponse

from .config import Settings
from .db import Database
from .security import CurrentUser, hash_token

SESSION_COOKIE = "market_admin_session"
SESSION_TTL = 8 * 60 * 60  # 8 小时（需求上限：≤8h）

logger = logging.getLogger("plugin_server.admin")


def check_admin_origin(request: Request) -> None:
    """管理写接口的 Origin/Referer 校验（CSRF 防线，配合 SameSite=Lax）。

    为什么 SameSite=Lax 不够：``localhost:8790`` 与本机其它端口是 **same-site**
    （SameSite 不比较端口），恶意页面 ``fetch(..., {credentials:"include"})`` 仍会带
    cookie；子域被控时同理。所以**有** Origin/Referer 时必须与当前后台同源；没有时
    放行（curl / 自动化没有 Origin，它们本来就要带 Bearer token 或显式会话）。

    ``Origin: null``（sandbox iframe / 某些重定向）一律拒绝。
    """
    origin = request.headers.get("origin")
    referer = request.headers.get("referer")
    candidate = origin if origin is not None else referer
    if candidate is None:
        return
    text = candidate.strip()
    if not text or text.lower() == "null":
        raise HTTPException(status_code=403, detail="跨站请求被拒绝（Origin 校验失败）")
    parsed = urlsplit(text)
    expected_host = request.headers.get("host") or request.url.netloc
    # 去掉默认端口后比较 host:port；协议在反代后面可能被改写，所以只比 host。
    expected = expected_host.strip().lower()
    actual = (parsed.netloc or "").lower()
    if not actual or actual != expected:
        raise HTTPException(status_code=403, detail="跨站请求被拒绝（Origin 与后台不同源）")
    if parsed.scheme not in ("http", "https"):
        raise HTTPException(status_code=403, detail="跨站请求被拒绝（Origin 协议非法）")


# ---------------------------------------------------------------- 登录限流


class LoginRateLimiter:
    """进程内登录失败限流：同一 key（IP）连续失败 max_failures 次 → 锁 lock_seconds。"""

    def __init__(
        self,
        max_failures: int = 5,
        lock_seconds: int = 300,
        max_entries: int = 2048,
        clock=None,
    ) -> None:
        self.max_failures = max_failures
        self.lock_seconds = lock_seconds
        self.max_entries = max_entries
        self.clock = clock or time.monotonic
        self._lock = threading.Lock()
        self._entries: dict[str, dict[str, float]] = {}

    def retry_after(self, key: str) -> int:
        """仍在锁定期则返回剩余秒数（≥1），否则 0。"""
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                return 0
            now = self.clock()
            locked_until = entry.get("locked_until", 0.0)
            if locked_until > now:
                return max(1, int(math.ceil(locked_until - now)))
            return 0

    def record_failure(self, key: str) -> int:
        """记一次失败；返回本次失败后仍需锁定的剩余秒数（0 = 未锁）。"""
        with self._lock:
            if key not in self._entries and len(self._entries) >= self.max_entries:
                # 容量保护：极端情况下清空，避免内存无界增长
                self._entries.clear()
            entry = self._entries.setdefault(key, {"failures": 0.0, "locked_until": 0.0})
            now = self.clock()
            if entry["locked_until"] and entry["locked_until"] <= now:
                entry["failures"] = 0.0
                entry["locked_until"] = 0.0
            entry["failures"] += 1
            if entry["failures"] >= self.max_failures:
                entry["locked_until"] = now + self.lock_seconds
            locked_until = entry["locked_until"]
            if locked_until > now:
                return max(1, int(math.ceil(locked_until - now)))
            return 0

    def reset(self, key: str) -> None:
        with self._lock:
            self._entries.pop(key, None)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


# ---------------------------------------------------------------- 会话


def new_session_id() -> str:
    return secrets.token_urlsafe(32)


def hash_session_id(sid: str) -> str:
    return hashlib.sha256(sid.encode("utf-8")).hexdigest()


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _cookie_secure(settings: Settings, request: Request) -> bool:
    """会话 cookie 是否加 Secure。

    - 显式 ``PLUGIN_SERVER_SECURE_COOKIES=true/false`` 优先；
    - auto：ASGI scheme 是 https，或反代转发的 ``X-Forwarded-Proto: https``。
      后者需要 uvicorn 信任代理（``--proxy-headers --forwarded-allow-ips``），见 README。
    """
    if settings.secure_cookies is not None:
        return settings.secure_cookies
    if request.url.scheme == "https":
        return True
    forwarded = request.headers.get("x-forwarded-proto", "")
    return forwarded.split(",")[0].strip().lower() == "https"


def _bearer_token(authorization: str | None) -> str | None:
    if not authorization:
        return None
    parts = authorization.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    return parts[1].strip() or None


def _admin_from_request(
    db: Database,
    settings: Settings,
    request: Request,
    authorization: str | None,
) -> CurrentUser:
    """从 Bearer 或服务端会话 cookie 解析管理员身份；失败抛 401/403。"""
    bearer = _bearer_token(authorization)
    if bearer is not None:
        row = db.user_by_token_hash(hash_token(bearer))
        if row is None:
            raise HTTPException(status_code=401, detail="token 无效")
        if not row["is_admin"]:
            raise HTTPException(status_code=403, detail="需要管理员权限")
        return CurrentUser(id=row["id"], name=row["name"], is_admin=True)

    if authorization:
        # 带了 Authorization 但格式不是 Bearer <token>：明确拒绝，避免含糊降级
        raise HTTPException(status_code=401, detail="Authorization 头格式应为 Bearer <token>")

    sid = request.cookies.get(SESSION_COOKIE)
    if not sid:
        raise HTTPException(status_code=401, detail="未登录或会话已过期")
    session = db.admin_session_by_hash(hash_session_id(sid))
    if session is None or session["revoked"]:
        raise HTTPException(status_code=401, detail="会话已失效，请重新登录")
    now = int(time.time())
    if int(session["expires_at"]) <= now:
        db.delete_expired_admin_sessions(now)
        raise HTTPException(status_code=401, detail="会话已过期，请重新登录")
    row = db.one("SELECT * FROM users WHERE id = ?", (session["user_id"],))
    if row is None:
        raise HTTPException(status_code=401, detail="会话用户不存在")
    if not row["is_admin"]:
        raise HTTPException(status_code=403, detail="需要管理员权限")
    return CurrentUser(id=row["id"], name=row["name"], is_admin=True)


def make_admin_auth(db: Database, settings: Settings):
    """FastAPI 依赖：管理员身份（cookie 或 Bearer 均可）。"""

    def admin_user(
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> CurrentUser:
        return _admin_from_request(db, settings, request, authorization)

    return admin_user


# ---------------------------------------------------------------- 只读查询


def _queue_rows(db: Database, status: str) -> list[dict]:
    return db.query(
        "SELECT v.*, p.name AS plugin_name, p.status AS plugin_status,"
        " p.official AS plugin_official, u.name AS uploader FROM plugin_versions v "
        "JOIN plugins p ON p.id = v.plugin_id LEFT JOIN users u ON u.id = v.uploaded_by "
        "WHERE v.status = ? ORDER BY v.created_at ASC",
        (status,),
    )


def _stats(db: Database) -> dict:
    def count(sql: str) -> int:
        return db.one(sql)["n"]

    return {
        "plugins": count("SELECT COUNT(*) AS n FROM plugins"),
        "versions": count("SELECT COUNT(*) AS n FROM plugin_versions"),
        "pending": count("SELECT COUNT(*) AS n FROM plugin_versions WHERE status = 'pending'"),
        "approved": count("SELECT COUNT(*) AS n FROM plugin_versions WHERE status = 'approved'"),
        "rejected": count("SELECT COUNT(*) AS n FROM plugin_versions WHERE status = 'rejected'"),
        "revoked": count("SELECT COUNT(*) AS n FROM plugin_versions WHERE status = 'revoked'"),
        "downloads": count("SELECT COUNT(*) AS n FROM downloads"),
    }


# ---------------------------------------------------------------- 渲染辅助


def _esc(value: object) -> str:
    return html_lib.escape("" if value is None else str(value), quote=True)


_STATUS_LABELS = {
    "pending": "待审",
    "approved": "已通过",
    "rejected": "已驳回",
    "withdrawn": "已撤回",
    "revoked": "已下架",
    "active": "上架",
}


def _status_pill(status: object) -> str:
    raw = "" if status is None else str(status)
    label = _STATUS_LABELS.get(raw, raw or "—")
    safe_class = re.sub(r"[^a-z_]", "", raw.lower())
    return f'<span class="pill pill-{safe_class}">{_esc(label)}</span>'


def _official_pill(flag: object) -> str:
    """官方标记展示：官方 / 普通（插件级字段，不是包内自声明）。"""
    if bool(flag):
        return '<span class="pill pill-official">官方</span>'
    return '<span class="pill">普通</span>'


def _official_action(row: dict) -> str:
    """官方标记切换按钮（插件级；后台只有管理员能点）。"""
    plugin_id = _esc(row["plugin_id"])
    official = bool(row.get("plugin_official"))
    if official:
        return (
            '<button type="button" class="btn ghost" data-action="unofficial"'
            f' data-plugin-id="{plugin_id}">取消官方</button>'
        )
    return (
        '<button type="button" class="btn primary" data-action="official"'
        f' data-plugin-id="{plugin_id}">设为官方</button>'
    )


def _fmt_size(value: object) -> str:
    try:
        size = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return "—"
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size / (1024 * 1024):.1f} MB"


def _table(headers: list[str], rows: list[str], empty_text: str) -> str:
    if not rows:
        return f'<p class="empty">{_esc(empty_text)}</p>'
    head = "".join(f'<th scope="col">{_esc(header)}</th>' for header in headers)
    return (
        '<table class="queue"><thead><tr>'
        + head
        + "</tr></thead><tbody>"
        + "".join(rows)
        + "</tbody></table>"
    )


def _uploader_text(row: dict) -> str:
    uploader = row.get("uploader")
    return _esc(uploader if uploader else "（用户已删除）")


def _pending_row(row: dict) -> str:
    sha = _esc(str(row["sha256"])[:12])
    version_id = _esc(row["id"])
    plugin_status = row.get("plugin_status")
    approve_attrs = ' class="btn primary" data-action="approve"'
    if plugin_status == "revoked":
        approve_attrs += ' disabled title="插件已下架，请先到「已下架」tab 恢复上架"'
    return (
        "<tr>"
        f'<td class="strong">{_esc(row["plugin_name"])}</td>'
        f'<td class="mono">{_esc(row["version"])}</td>'
        f"<td>{_uploader_text(row)}</td>"
        f'<td class="changelog">{_esc(row["changelog"])}</td>'
        f'<td class="mono">{_esc(_fmt_size(row["size"]))}</td>'
        f'<td class="mono" title="{_esc(row["sha256"])}">{sha}</td>'
        f'<td class="mono">{_esc(row["created_at"])}</td>'
        f"<td>{_status_pill(plugin_status)}</td>"
        f"<td>{_official_pill(row.get('plugin_official'))}</td>"
        '<td class="actions">'
        f'<button type="button"{approve_attrs} data-version-id="{version_id}">通过</button>'
        f'<button type="button" class="btn danger" data-action="reject" data-version-id="{version_id}">驳回</button>'
        "</td></tr>"
    )


def _approved_row(row: dict) -> str:
    sha = _esc(str(row["sha256"])[:12])
    plugin_id = _esc(row["plugin_id"])
    return (
        "<tr>"
        f'<td class="strong">{_esc(row["plugin_name"])}</td>'
        f'<td class="mono">{_esc(row["version"])}</td>'
        f"<td>{_uploader_text(row)}</td>"
        f'<td class="mono">{_esc(_fmt_size(row["size"]))}</td>'
        f'<td class="mono" title="{_esc(row["sha256"])}">{sha}</td>'
        f'<td class="mono">{_esc(row["created_at"])}</td>'
        f'<td class="note">{_esc(row.get("review_note") or "—")}</td>'
        f"<td>{_official_pill(row.get('plugin_official'))}</td>"
        '<td class="actions">'
        f"{_official_action(row)}"
        f'<button type="button" class="btn danger" data-action="revoke" data-plugin-id="{plugin_id}">下架</button>'
        "</td></tr>"
    )


def _rejected_row(row: dict) -> str:
    sha = _esc(str(row["sha256"])[:12])
    return (
        "<tr>"
        f'<td class="strong">{_esc(row["plugin_name"])}</td>'
        f'<td class="mono">{_esc(row["version"])}</td>'
        f"<td>{_uploader_text(row)}</td>"
        f'<td class="mono">{_esc(_fmt_size(row["size"]))}</td>'
        f'<td class="mono" title="{_esc(row["sha256"])}">{sha}</td>'
        f'<td class="mono">{_esc(row["created_at"])}</td>'
        f'<td class="note">{_esc(row.get("review_note") or "—")}</td>'
        "</tr>"
    )


def _revoked_rows(rows: list[dict]) -> list[str]:
    html_rows: list[str] = []
    seen_plugins: set[str] = set()
    for row in rows:
        sha = _esc(str(row["sha256"])[:12])
        plugin_id = row["plugin_id"]
        plugin_status = row.get("plugin_status")
        action = "—"
        if plugin_status == "revoked" and plugin_id not in seen_plugins:
            action = (
                '<button type="button" class="btn primary" data-action="restore"'
                f' data-plugin-id="{_esc(plugin_id)}">恢复上架</button>'
            )
        seen_plugins.add(plugin_id)
        html_rows.append(
            "<tr>"
            f'<td class="strong">{_esc(row["plugin_name"])}</td>'
            f'<td class="mono">{_esc(row["version"])}</td>'
            f"<td>{_uploader_text(row)}</td>"
            f'<td class="mono">{_esc(_fmt_size(row["size"]))}</td>'
            f'<td class="mono" title="{_esc(row["sha256"])}">{sha}</td>'
            f'<td class="mono">{_esc(row["created_at"])}</td>'
            f"<td>{_status_pill(plugin_status)}</td>"
            f'<td class="actions">{action}</td>'
            "</tr>"
        )
    return html_rows


def _pending_table(rows: list[dict]) -> str:
    return _table(
        ["插件", "版本", "上传者", "Changelog", "大小", "SHA-256", "提交时间", "插件状态", "官方", "操作"],
        [_pending_row(row) for row in rows],
        "暂无待审版本",
    )


def _approved_table(rows: list[dict]) -> str:
    return _table(
        ["插件", "版本", "上传者", "大小", "SHA-256", "提交时间", "审核备注", "官方", "操作"],
        [_approved_row(row) for row in rows],
        "暂无已通过版本",
    )


def _rejected_table(rows: list[dict]) -> str:
    return _table(
        ["插件", "版本", "上传者", "大小", "SHA-256", "提交时间", "审核备注"],
        [_rejected_row(row) for row in rows],
        "暂无已驳回版本",
    )


def _revoked_table(rows: list[dict]) -> str:
    return _table(
        ["插件", "版本", "上传者", "大小", "SHA-256", "提交时间", "插件状态", "操作"],
        _revoked_rows(rows),
        "暂无已下架版本",
    )


_PLACEHOLDER_RE = re.compile(r"__([A-Z][A-Z0-9_]*)__")


def _render(template: str, **values: str) -> str:
    """单遍替换 ``__NAME__`` 占位符（用户数据不会被二次替换）。

    模板里出现但没传值的占位符会直接报错，避免上线后页面露出 ``__STAT_FOO__``。
    """
    missing = set(_PLACEHOLDER_RE.findall(template)) - set(values)
    if missing:
        raise RuntimeError(f"页面模板缺少占位符值：{sorted(missing)}")
    return _PLACEHOLDER_RE.sub(lambda match: values.get(match.group(1), match.group(0)), template)


# ---------------------------------------------------------------- 页面模板

_STYLE = """
:root { color-scheme: light; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  background: #f4f6fb; color: #1b2333; line-height: 1.5;
}
h1 { font-size: 1.25rem; margin: 0; }
.muted { color: #6b7487; }
.mono { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; font-size: .82rem; }
.strong { font-weight: 600; }
.note { max-width: 260px; white-space: pre-wrap; word-break: break-word; color: #55607a; }
.topbar {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  padding: 16px 24px; background: #fff; border-bottom: 1px solid #e3e8f2;
  position: sticky; top: 0; z-index: 10;
}
.topbar .sub { margin: 2px 0 0; color: #6b7487; font-size: .85rem; }
main { max-width: 1320px; margin: 0 auto; padding: 20px 24px 48px; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(132px, 1fr)); gap: 12px; margin-bottom: 18px; }
.stat {
  background: #fff; border: 1px solid #e3e8f2; border-radius: 10px; padding: 12px 14px;
  display: flex; flex-direction: column; gap: 2px;
}
.stat-label { color: #6b7487; font-size: .82rem; }
.stat strong { font-size: 1.5rem; line-height: 1.2; }
.tabs { display: flex; gap: 8px; margin: 0 0 14px; flex-wrap: wrap; }
.tab {
  border: 1px solid #d7deea; background: #fff; color: #3a4356; border-radius: 999px;
  padding: 7px 14px; font-size: .9rem; cursor: pointer;
}
.tab:hover { border-color: #9fb4d8; }
.tab.active { background: #1f6feb; border-color: #1f6feb; color: #fff; }
.badge {
  display: inline-block; min-width: 1.4em; padding: 0 6px; margin-left: 4px;
  border-radius: 999px; background: rgba(0, 0, 0, .08); font-size: .78rem; text-align: center;
}
.tab.active .badge { background: rgba(255, 255, 255, .25); }
.panel { background: #fff; border: 1px solid #e3e8f2; border-radius: 10px; overflow-x: auto; }
table.queue { width: 100%; border-collapse: collapse; font-size: .88rem; }
table.queue th, table.queue td {
  text-align: left; padding: 10px 12px; border-bottom: 1px solid #eef1f7; vertical-align: top;
}
table.queue th { background: #f8fafd; color: #55607a; font-weight: 600; white-space: nowrap; }
table.queue tbody tr:hover { background: #f6f9ff; }
td.changelog { max-width: 280px; white-space: pre-wrap; word-break: break-word; }
td.actions { white-space: nowrap; }
td.actions .btn { margin-right: 6px; }
.pill {
  display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: .78rem;
  background: #eef1f7; color: #55607a; white-space: nowrap;
}
.pill-pending { background: #fff3d6; color: #8a5a00; }
.pill-approved, .pill-active { background: #e7f7ec; color: #116329; }
.pill-rejected { background: #fdecea; color: #b42318; }
.pill-revoked { background: #f1e8ff; color: #5b2a9e; }
.pill-withdrawn { background: #eef1f7; color: #55607a; }
.pill-official { background: #e8f0ff; color: #1f4fbf; font-weight: 600; }
.btn {
  font: inherit; font-size: .85rem; border-radius: 7px; padding: 6px 12px;
  border: 1px solid transparent; cursor: pointer;
}
.btn.primary { background: #1f6feb; color: #fff; }
.btn.primary:hover { background: #1858c4; }
.btn.danger { background: #fff; color: #b42318; border-color: #f1b2ab; }
.btn.danger:hover { background: #fdecea; }
.btn.ghost { background: #fff; color: #3a4356; border-color: #d7deea; }
.btn.ghost:hover { background: #f2f5fa; }
.btn.wide { width: 100%; padding: 9px 12px; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.empty { margin: 0; padding: 32px 16px; text-align: center; color: #8a93a6; }
.notice { margin: 0 0 14px; padding: 10px 14px; border-radius: 8px; font-size: .9rem; }
.notice.ok { background: #e7f7ec; color: #116329; border: 1px solid #b7e4c4; }
.notice.err { background: #fdecea; color: #b42318; border: 1px solid #f1b2ab; }
.login-body { display: flex; min-height: 100vh; align-items: center; justify-content: center; }
.login-wrap { width: 100%; max-width: 420px; padding: 24px; }
.card { background: #fff; border: 1px solid #e3e8f2; border-radius: 14px; padding: 28px; }
.login-card h1 { margin-bottom: 2px; }
.login-card .muted { margin: 0 0 20px; font-size: .9rem; }
.login-card label { display: block; font-size: .88rem; color: #3a4356; margin-bottom: 6px; }
.login-card input {
  width: 100%; padding: 10px 12px; margin-bottom: 14px; font: inherit;
  border: 1px solid #cfd7e6; border-radius: 8px; background: #fff;
}
.login-card input:focus { outline: 2px solid #b6cdf7; border-color: #1f6feb; }
.hint { margin: 18px 0 0; color: #7b8498; font-size: .8rem; }
.form-error { margin: 12px 0 0; color: #b42318; font-size: .88rem; }
"""

_LOGIN_TEMPLATE = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 · 知拾插件市场审核后台</title>
<style nonce="__NONCE__">__STYLE__</style>
</head>
<body class="login-body">
<main class="login-wrap">
  <section class="card login-card">
    <h1>审核后台</h1>
    <p class="muted">知拾插件市场 · 管理员登录</p>
    <form id="login-form" novalidate>
      <label for="token">管理员 token</label>
      <input id="token" name="token" type="password" autocomplete="current-password"
             placeholder="PLUGIN_SERVER_ADMIN_TOKEN" required autofocus>
      <button id="login-submit" class="btn primary wide" type="submit">登录</button>
      <p id="login-error" class="form-error" role="alert" hidden></p>
    </form>
    <p class="hint">token 由服务端环境变量 PLUGIN_SERVER_ADMIN_TOKEN 配置。登录成功后前端不保存 token，
      只使用 HttpOnly 会话 cookie（最长 8 小时，可在服务端吊销）。同一 IP 连续失败 5 次会锁定 5 分钟。</p>
  </section>
</main>
<script nonce="__NONCE__">
__LOGIN_JS__
</script>
</body>
</html>
"""

_DASH_TEMPLATE = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>审核后台 · 知拾插件市场</title>
<style nonce="__NONCE__">__STYLE__</style>
</head>
<body>
<header class="topbar">
  <div>
    <h1>知拾插件市场 · 审核后台</h1>
    <p class="sub">当前管理员：<strong>__USER_NAME__</strong> · 会话最长 8 小时，退出登录会在服务端立即吊销</p>
  </div>
  <button type="button" id="logout" class="btn ghost">退出登录</button>
</header>
<main>
  <section class="stats" aria-label="统计">
    <div class="stat"><span class="stat-label">插件</span><strong id="stat-plugins">__STAT_PLUGINS__</strong></div>
    <div class="stat"><span class="stat-label">版本</span><strong id="stat-versions">__STAT_VERSIONS__</strong></div>
    <div class="stat"><span class="stat-label">待审</span><strong id="stat-pending">__STAT_PENDING__</strong></div>
    <div class="stat"><span class="stat-label">已通过</span><strong id="stat-approved">__STAT_APPROVED__</strong></div>
    <div class="stat"><span class="stat-label">已驳回</span><strong id="stat-rejected">__STAT_REJECTED__</strong></div>
    <div class="stat"><span class="stat-label">已下架</span><strong id="stat-revoked">__STAT_REVOKED__</strong></div>
    <div class="stat"><span class="stat-label">下载</span><strong id="stat-downloads">__STAT_DOWNLOADS__</strong></div>
  </section>

  <div id="notice" class="notice" role="status" hidden></div>

  <nav class="tabs" role="tablist" aria-label="审核状态">
    <button type="button" class="tab active" data-tab="pending" role="tab" aria-selected="true">待审 <span class="badge" id="badge-pending">__COUNT_PENDING__</span></button>
    <button type="button" class="tab" data-tab="approved" role="tab" aria-selected="false">已通过 <span class="badge" id="badge-approved">__COUNT_APPROVED__</span></button>
    <button type="button" class="tab" data-tab="rejected" role="tab" aria-selected="false">已驳回 <span class="badge" id="badge-rejected">__COUNT_REJECTED__</span></button>
    <button type="button" class="tab" data-tab="revoked" role="tab" aria-selected="false">已下架 <span class="badge" id="badge-revoked">__COUNT_REVOKED__</span></button>
  </nav>

  <section id="panel-pending" class="panel" role="tabpanel" aria-label="待审队列">__QUEUE_PENDING__</section>
  <section id="panel-approved" class="panel" role="tabpanel" aria-label="已通过" hidden>__QUEUE_APPROVED__</section>
  <section id="panel-rejected" class="panel" role="tabpanel" aria-label="已驳回" hidden>__QUEUE_REJECTED__</section>
  <section id="panel-revoked" class="panel" role="tabpanel" aria-label="已下架" hidden>__QUEUE_REVOKED__</section>
</main>
<script nonce="__NONCE__">
__DASH_JS__
</script>
</body>
</html>
"""

_LOGIN_JS = """
(function () {
  'use strict';
  var form = document.getElementById('login-form');
  var input = document.getElementById('token');
  var errorBox = document.getElementById('login-error');
  var submit = document.getElementById('login-submit');

  function showError(message) {
    errorBox.textContent = message;
    errorBox.hidden = false;
  }

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    errorBox.hidden = true;
    var token = input.value.trim();
    if (!token) {
      showError('请输入管理员 token');
      input.focus();
      return;
    }
    submit.disabled = true;
    try {
      var response = await fetch('/api/v1/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token })
      });
      if (response.ok) {
        window.location.reload();
        return;
      }
      var data = await response.json().catch(function () { return {}; });
      showError(data.detail || '登录失败');
    } catch (error) {
      showError('网络错误，请稍后重试');
    } finally {
      submit.disabled = false;
    }
  });
})();
"""

_DASH_JS = """
(function () {
  'use strict';

  var STATUS_LABELS = {
    pending: '待审', approved: '已通过', rejected: '已驳回',
    withdrawn: '已撤回', revoked: '已下架', active: '上架'
  };
  var noticeTimer = null;

  function toast(message, kind) {
    var box = document.getElementById('notice');
    if (!box) return;
    box.textContent = message;
    box.className = 'notice ' + (kind === 'err' ? 'err' : 'ok');
    box.hidden = false;
    if (noticeTimer) window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(function () { box.hidden = true; }, 4000);
  }

  async function api(path, options) {
    var opts = options || {};
    var response = await fetch(path, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: opts.body
    });
    if (response.status === 401 || response.status === 403) {
      window.location.reload();
      throw new Error('会话已失效，请重新登录');
    }
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok) {
      throw new Error(data.detail || ('请求失败（HTTP ' + response.status + '）'));
    }
    return data;
  }

  function setText(id, value) {
    var node = document.getElementById(id);
    if (node) node.textContent = (value === null || value === undefined) ? '—' : String(value);
  }

  function fmtSize(value) {
    var n = Number(value);
    if (!isFinite(n)) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function addCell(row, text, className) {
    var cell = document.createElement('td');
    if (className) cell.className = className;
    var value = (text === null || text === undefined || text === '') ? '—' : String(text);
    cell.textContent = value;
    row.appendChild(cell);
    return cell;
  }

  function statusCell(row, status) {
    var cell = document.createElement('td');
    var pill = document.createElement('span');
    var key = String(status || '');
    pill.className = 'pill pill-' + key.replace(/[^a-z_]/g, '');
    pill.textContent = STATUS_LABELS[key] || key || '—';
    cell.appendChild(pill);
    row.appendChild(cell);
    return cell;
  }

  function officialCell(row, flag) {
    var cell = document.createElement('td');
    var pill = document.createElement('span');
    pill.className = flag ? 'pill pill-official' : 'pill';
    pill.textContent = flag ? '官方' : '普通';
    cell.appendChild(pill);
    row.appendChild(cell);
    return cell;
  }

  function emptyState(text) {
    var p = document.createElement('p');
    p.className = 'empty';
    p.textContent = text;
    return p;
  }

  function buildTable(headers) {
    var table = document.createElement('table');
    table.className = 'queue';
    var thead = document.createElement('thead');
    var headerRow = document.createElement('tr');
    headers.forEach(function (label) {
      var th = document.createElement('th');
      th.scope = 'col';
      th.textContent = label;
      headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);
    table.appendChild(document.createElement('tbody'));
    return table;
  }

  function actionButton(label, action, data) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn ' + (action === 'revoke' || action === 'reject' ? 'danger' : 'primary');
    button.textContent = label;
    button.dataset.action = action;
    Object.keys(data).forEach(function (key) { button.dataset[key] = data[key]; });
    return button;
  }

  function shortSha(value) {
    return String(value || '').slice(0, 12);
  }

  function addUploader(row, item) {
    addCell(row, item.uploader || '（用户已删除）');
  }

  function fillPending(items) {
    var panel = document.getElementById('panel-pending');
    if (!items.length) { panel.replaceChildren(emptyState('暂无待审版本')); return; }
    var table = buildTable(['插件', '版本', '上传者', 'Changelog', '大小', 'SHA-256', '提交时间', '插件状态', '官方', '操作']);
    var tbody = table.querySelector('tbody');
    items.forEach(function (item) {
      var row = tbody.insertRow();
      addCell(row, item.plugin_name, 'strong');
      addCell(row, item.version, 'mono');
      addUploader(row, item);
      addCell(row, item.changelog, 'changelog');
      addCell(row, fmtSize(item.size), 'mono');
      addCell(row, shortSha(item.sha256), 'mono').title = item.sha256 || '';
      addCell(row, item.created_at, 'mono');
      statusCell(row, item.plugin_status);
      officialCell(row, item.plugin_official);
      var actions = row.insertCell();
      actions.className = 'actions';
      var approve = actionButton('通过', 'approve', { versionId: item.version_id });
      if (item.plugin_status === 'revoked') {
        approve.disabled = true;
        approve.title = '插件已下架，请先到「已下架」tab 恢复上架';
      }
      actions.appendChild(approve);
      actions.appendChild(actionButton('驳回', 'reject', { versionId: item.version_id }));
    });
    panel.replaceChildren(table);
  }

  function fillApproved(items) {
    var panel = document.getElementById('panel-approved');
    if (!items.length) { panel.replaceChildren(emptyState('暂无已通过版本')); return; }
    var table = buildTable(['插件', '版本', '上传者', '大小', 'SHA-256', '提交时间', '审核备注', '官方', '操作']);
    var tbody = table.querySelector('tbody');
    items.forEach(function (item) {
      var row = tbody.insertRow();
      addCell(row, item.plugin_name, 'strong');
      addCell(row, item.version, 'mono');
      addUploader(row, item);
      addCell(row, fmtSize(item.size), 'mono');
      addCell(row, shortSha(item.sha256), 'mono').title = item.sha256 || '';
      addCell(row, item.created_at, 'mono');
      addCell(row, item.review_note, 'note');
      officialCell(row, item.plugin_official);
      var actions = row.insertCell();
      actions.className = 'actions';
      if (item.plugin_official) {
        var uno = actionButton('取消官方', 'unofficial', { pluginId: item.plugin_id });
        uno.className = 'btn ghost';
        actions.appendChild(uno);
      } else {
        actions.appendChild(actionButton('设为官方', 'official', { pluginId: item.plugin_id }));
      }
      actions.appendChild(actionButton('下架', 'revoke', { pluginId: item.plugin_id }));
    });
    panel.replaceChildren(table);
  }

  function fillRejected(items) {
    var panel = document.getElementById('panel-rejected');
    if (!items.length) { panel.replaceChildren(emptyState('暂无已驳回版本')); return; }
    var table = buildTable(['插件', '版本', '上传者', '大小', 'SHA-256', '提交时间', '审核备注']);
    var tbody = table.querySelector('tbody');
    items.forEach(function (item) {
      var row = tbody.insertRow();
      addCell(row, item.plugin_name, 'strong');
      addCell(row, item.version, 'mono');
      addUploader(row, item);
      addCell(row, fmtSize(item.size), 'mono');
      addCell(row, shortSha(item.sha256), 'mono').title = item.sha256 || '';
      addCell(row, item.created_at, 'mono');
      addCell(row, item.review_note, 'note');
    });
    panel.replaceChildren(table);
  }

  function fillRevoked(items) {
    var panel = document.getElementById('panel-revoked');
    if (!items.length) { panel.replaceChildren(emptyState('暂无已下架版本')); return; }
    var table = buildTable(['插件', '版本', '上传者', '大小', 'SHA-256', '提交时间', '插件状态', '操作']);
    var tbody = table.querySelector('tbody');
    var seen = {};
    items.forEach(function (item) {
      var row = tbody.insertRow();
      addCell(row, item.plugin_name, 'strong');
      addCell(row, item.version, 'mono');
      addUploader(row, item);
      addCell(row, fmtSize(item.size), 'mono');
      addCell(row, shortSha(item.sha256), 'mono').title = item.sha256 || '';
      addCell(row, item.created_at, 'mono');
      statusCell(row, item.plugin_status);
      var actions = row.insertCell();
      actions.className = 'actions';
      if (item.plugin_status === 'revoked' && !seen[item.plugin_id]) {
        actions.appendChild(actionButton('恢复上架', 'restore', { pluginId: item.plugin_id }));
      } else {
        actions.textContent = '—';
      }
      seen[item.plugin_id] = true;
    });
    panel.replaceChildren(table);
  }

  async function refresh() {
    var results = await Promise.all([
      api('/api/v1/admin/reviews?status=pending'),
      api('/api/v1/admin/reviews?status=approved'),
      api('/api/v1/admin/reviews?status=rejected'),
      api('/api/v1/admin/reviews?status=revoked'),
      api('/api/v1/admin/stats')
    ]);
    var pending = results[0].queue || [];
    var approved = results[1].queue || [];
    var rejected = results[2].queue || [];
    var revoked = results[3].queue || [];
    var stats = results[4] || {};

    fillPending(pending);
    fillApproved(approved);
    fillRejected(rejected);
    fillRevoked(revoked);

    setText('stat-plugins', stats.plugins);
    setText('stat-versions', stats.versions);
    setText('stat-pending', stats.pending);
    setText('stat-approved', stats.approved);
    setText('stat-rejected', stats.rejected);
    setText('stat-revoked', stats.revoked);
    setText('stat-downloads', stats.downloads);
    setText('badge-pending', pending.length);
    setText('badge-approved', approved.length);
    setText('badge-rejected', rejected.length);
    setText('badge-revoked', revoked.length);
  }

  async function perform(action, button) {
    button.disabled = true;
    try {
      if (action === 'approve') {
        if (!window.confirm('确认通过该版本？')) return;
        await api('/api/v1/admin/reviews/' + encodeURIComponent(button.dataset.versionId), {
          method: 'POST',
          body: JSON.stringify({ action: 'approve' })
        });
        toast('已通过，列表已刷新', 'ok');
      } else if (action === 'reject') {
        var note = window.prompt('驳回备注（必填）：');
        if (note === null) return;
        note = note.trim();
        if (!note) { toast('驳回必须填写备注', 'err'); return; }
        await api('/api/v1/admin/reviews/' + encodeURIComponent(button.dataset.versionId), {
          method: 'POST',
          body: JSON.stringify({ action: 'reject', note: note })
        });
        toast('已驳回，列表已刷新', 'ok');
      } else if (action === 'revoke') {
        if (!window.confirm('确认下架该插件？该插件所有已通过/待审版本都会立即不可用。')) return;
        var revokeNote = window.prompt('下架备注（必填）：');
        if (revokeNote === null) return;
        revokeNote = revokeNote.trim();
        if (!revokeNote) { toast('下架必须填写备注', 'err'); return; }
        await api('/api/v1/admin/plugins/' + encodeURIComponent(button.dataset.pluginId) + '/revoke', {
          method: 'POST',
          body: JSON.stringify({ note: revokeNote })
        });
        toast('已下架，列表已刷新', 'ok');
      } else if (action === 'restore') {
        if (!window.confirm('确认恢复该插件？历史版本不会自动恢复，需新版本审核通过后才会重新上架。')) return;
        var restoreNote = window.prompt('恢复备注（可选）：');
        if (restoreNote === null) return;
        await api('/api/v1/admin/plugins/' + encodeURIComponent(button.dataset.pluginId) + '/restore', {
          method: 'POST',
          body: JSON.stringify({ note: restoreNote })
        });
        toast('已恢复上架状态，列表已刷新', 'ok');
      } else if (action === 'official') {
        if (!window.confirm('确认把该插件标记为官方？官方标记会让客户端在 sha256 校验通过后写入服务端 official 台账。')) return;
        await api('/api/v1/admin/plugins/' + encodeURIComponent(button.dataset.pluginId) + '/official', {
          method: 'POST',
          body: JSON.stringify({ official: true })
        });
        toast('已标记为官方，列表已刷新', 'ok');
      } else if (action === 'unofficial') {
        if (!window.confirm('确认取消该插件的官方标记？已安装的客户端不会自动降级，但后续安装会按普通插件处理。')) return;
        await api('/api/v1/admin/plugins/' + encodeURIComponent(button.dataset.pluginId) + '/official', {
          method: 'POST',
          body: JSON.stringify({ official: false })
        });
        toast('已取消官方标记，列表已刷新', 'ok');
      } else {
        return;
      }
      await refresh();
    } catch (error) {
      toast(error.message || '操作失败', 'err');
    } finally {
      button.disabled = false;
    }
  }

  function switchTab(name) {
    document.querySelectorAll('.tab').forEach(function (tab) {
      var active = tab.dataset.tab === name;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('.panel').forEach(function (panel) {
      panel.hidden = panel.id !== 'panel-' + name;
    });
  }

  document.addEventListener('click', function (event) {
    var button = event.target.closest('[data-action]');
    if (button) {
      perform(button.dataset.action, button);
      return;
    }
    var tab = event.target.closest('.tab');
    if (tab) switchTab(tab.dataset.tab);
  });

  var logout = document.getElementById('logout');
  if (logout) {
    logout.addEventListener('click', async function () {
      try {
        await api('/api/v1/admin/logout', { method: 'POST' });
      } finally {
        window.location.reload();
      }
    });
  }

  refresh().catch(function (error) {
    toast(error.message || '加载失败', 'err');
  });
})();
"""


# ---------------------------------------------------------------- 页面渲染


def _html(body: str, *, status_code: int, nonce: str) -> HTMLResponse:
    response = HTMLResponse(content=body, status_code=status_code)
    response.headers["Content-Security-Policy"] = (
        f"default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; "
        "connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'self'; "
        "frame-ancestors 'none'"
    )
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    response.headers["Cache-Control"] = "no-store, private"
    return response


def _login_page(nonce: str) -> str:
    return _render(_LOGIN_TEMPLATE, NONCE=nonce, STYLE=_STYLE, LOGIN_JS=_LOGIN_JS)


def _dashboard_page(db: Database, user: CurrentUser, nonce: str) -> str:
    pending = _queue_rows(db, "pending")
    approved = _queue_rows(db, "approved")
    rejected = _queue_rows(db, "rejected")
    revoked = _queue_rows(db, "revoked")
    stats = _stats(db)
    return _render(
        _DASH_TEMPLATE,
        NONCE=nonce,
        STYLE=_STYLE,
        DASH_JS=_DASH_JS,
        USER_NAME=_esc(user.name),
        STAT_PLUGINS=_esc(stats["plugins"]),
        STAT_VERSIONS=_esc(stats["versions"]),
        STAT_PENDING=_esc(stats["pending"]),
        STAT_APPROVED=_esc(stats["approved"]),
        STAT_REJECTED=_esc(stats["rejected"]),
        STAT_REVOKED=_esc(stats["revoked"]),
        STAT_DOWNLOADS=_esc(stats["downloads"]),
        COUNT_PENDING=_esc(len(pending)),
        COUNT_APPROVED=_esc(len(approved)),
        COUNT_REJECTED=_esc(len(rejected)),
        COUNT_REVOKED=_esc(len(revoked)),
        QUEUE_PENDING=_pending_table(pending),
        QUEUE_APPROVED=_approved_table(approved),
        QUEUE_REJECTED=_rejected_table(rejected),
        QUEUE_REVOKED=_revoked_table(revoked),
    )


# ---------------------------------------------------------------- 路由


def create_admin_router(
    db: Database,
    settings: Settings,
    limiter: LoginRateLimiter | None = None,
) -> APIRouter:
    router = APIRouter()
    admin_user = make_admin_auth(db, settings)
    limiter = limiter or LoginRateLimiter()

    @router.get("/admin", response_class=HTMLResponse)
    def admin_page(
        request: Request,
        authorization: str | None = Header(default=None),
    ):
        """单页审核后台。未登录返回登录页（状态码 401），登录后返回控制台。"""
        nonce = secrets.token_urlsafe(16)
        try:
            user = _admin_from_request(db, settings, request, authorization)
        except HTTPException:
            return _html(_login_page(nonce), status_code=401, nonce=nonce)
        return _html(_dashboard_page(db, user, nonce), status_code=200, nonce=nonce)

    @router.post("/api/v1/admin/login")
    def login(
        request: Request,
        response: Response,
        payload: dict | None = Body(default=None),
    ) -> dict:
        client_ip = request.client.host if request.client else "unknown"
        retry_after = limiter.retry_after(client_ip)
        if retry_after:
            raise HTTPException(
                status_code=429,
                detail=f"登录失败次数过多，请 {retry_after} 秒后再试",
                headers={"Retry-After": str(retry_after)},
            )

        token = ""
        if isinstance(payload, dict):
            token = str(payload.get("token") or "").strip()
        row = db.user_by_token_hash(hash_token(token)) if token else None
        if row is None or not row["is_admin"]:
            limiter.record_failure(client_ip)
            logger.warning("管理员登录失败 ip=%s reason=%s", client_ip, "token 无效或缺失")
            raise HTTPException(status_code=401, detail="管理员 token 无效")

        limiter.reset(client_ip)
        logger.info("管理员登录成功 ip=%s user=%s", client_ip, row["name"])

        now = int(time.time())
        db.delete_expired_admin_sessions(now)
        sid = new_session_id()
        expires_at = now + SESSION_TTL
        db.insert_admin_session(hash_session_id(sid), row["id"], expires_at, _now_iso())
        response.set_cookie(
            SESSION_COOKIE,
            sid,
            max_age=SESSION_TTL,
            path="/",
            httponly=True,
            samesite="lax",
            secure=_cookie_secure(settings, request),
        )
        response.headers["Cache-Control"] = "no-store, private"
        return {"ok": True, "user": row["name"], "expires_at": expires_at}

    @router.post("/api/v1/admin/logout")
    def logout(
        request: Request,
        response: Response,
        user: CurrentUser = Depends(admin_user),
    ) -> dict:
        sid = request.cookies.get(SESSION_COOKIE)
        if sid:
            db.revoke_admin_session(hash_session_id(sid))
            logger.info("管理员退出登录 user=%s", user.name)
        response.delete_cookie(SESSION_COOKIE, path="/")
        response.headers["Cache-Control"] = "no-store, private"
        return {"ok": True}

    return router
