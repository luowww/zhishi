"""C6 SDK v3：宿主 RPC（iframe → 插件自己的接口）后端定向测试。

覆盖（含对抗性审查后的加固点）：

1. **RPC token 原语**（``plugins/c6.py``）：绑定 plugin+page+sid+bundle 前缀 +
   **本地会话 hash + 账号 key**、TTL 300s 硬上限、伪造/过期/kind 混用
   （静态 token ↔ RPC token）/畸形字段全部 403，错误文案不回显 token；
2. **限流 / sid 归属**：每「插件+sid」60s 滑窗 30 次；坏 token 按来源 IP 计数；
   坏 route 也占插件桶；sid 服务端生成、只有同一会话能复用（P2-1）；
3. **index 端点**：必须登录会话；返回静态 token + RPC token + sid，token 绑定
   会话/账号，跨会话不能复用 sid（P1-3 / P2-1）；
4. **RPC 端点**（``api/plugin_ui.py`` + ``main.py`` 中间件）：GET/POST/PUT/DELETE
   精确路由匹配、未注册/方法不对 404、token 无效 403、插件不可信/页面失效 403、
   会话登出 403 / 换账号 403、限流 429、**流式 body 限额**（含 chunked）、
   **深嵌套 JSON 400（不 500）**、handler 异常/不可序列化/超 256KB 的可读错误、
   同步 handler 超时 + 线程池饱和 503、no-store/nosniff/CORS(null) 头、
   审计日志不记 token/body；
5. **SDK 静态文件端点**：公开可读、无 token、`window.zhishi` 能力齐全（含 nonce /
   openRoute 归一化）；
6. **main.py 中间件**：POST /c6/rpc 无会话可进端点（凭 RPC token），其它
   ``/api/v1`` 接口仍 401；
7. **game-demo**：加载 + ``/score`` GET/POST 读写（登录态）、未登录可读错误、
   两个账号的数据互不串且旧 token 换号即 403；
8. **M6 媒体签名 URL**：media token 绑定 plugin+bundle 前缀+≤300s、与 static/rpc
   kind 互斥、伪造/过期/跨插件/跨前缀/穿越/尾点全部拒绝；媒体端点正确 bytes、
   Range→206/Content-Range、416、MIME、``private, max-age=300``；RPC ``{op:"media"}``
   换 URL 且路径限制在 bundle 内、坏路径 400/403；
9. **M6 iframe 错误上报**：合法 204 + 写 ``log_buffer`` + 审计不记 token/正文、
   超长截断/控制符净化、每插件+sid 10 次/分钟限流 429、坏 token 403、
   请求体字段白名单（不能伪造任意插件 id）、``text/plain`` 简单请求可进、
   main.py 中间件放行该精确路径而其它写路径仍 401。
"""

from __future__ import annotations

import asyncio
import json
import logging
import pathlib
import shutil
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api import plugin_ui as plugin_ui_module
from src.api.plugin_ui import _read_limited_body
from src.api.plugin_ui import router as plugin_ui_router
from src.core.database import (
    SessionLocal,
    current_user_key,
    init_db,
    switch_user,
)
from src.core.errors import AppError
from src.core.user_context import account_key_for_email
from src.models import AuthSession, AuthUser
from src.plugins import c6, external, log_buffer
from src.plugins.registry import plugin_registry
from src.services import auth as auth_service

_RPC_PLUGIN_ID = "c6-rpc-demo"
_GAME_PLUGIN_ID = "game-demo"
_GAME_SRC = pathlib.Path(__file__).resolve().parent.parent / "tests_plugins" / "game-demo"
_SID = "sid-test-0001"
_TOKEN_INVALID = "PLUGIN_C6_TOKEN_INVALID"
#: 媒体测试文件的固定内容（Range 断言用；写进临时插件的 ui/media/song.mp3）。
_MEDIA_PAYLOAD = "ID3" + "x" * 200
#: 直接 issue_rpc_token 时使用的固定会话 hash（fixture 会建一条对应 AuthSession 行）。
_KNOWN_SESSION_HASH = "a" * 64
_SESSION_HASH = _KNOWN_SESSION_HASH
#: index 端点用的真实会话 Cookie（fixture 设置）。
_SESSION_COOKIE = ""
_SESSION_USER_ID = ""
_UNSET = object()


def _utcnow_naive():
    return datetime.now(timezone.utc).replace(tzinfo=None)


@pytest.fixture(scope="module")
def _rpc_account():
    """模块级本地账号（scrypt 建号贵，整个文件复用；结束删掉）。"""
    init_db()
    db = SessionLocal()
    try:
        user = auth_service.create_user(
            db, f"c6sdk-mod-{uuid.uuid4().hex[:10]}", "pw-123456"
        )
        user_id = user.id
    finally:
        db.close()
    try:
        yield user_id
    finally:
        db = SessionLocal()
        try:
            db.query(AuthSession).filter(AuthSession.user_id == user_id).delete(
                synchronize_session=False
            )
            db.query(AuthUser).filter(AuthUser.id == user_id).delete(
                synchronize_session=False
            )
            db.commit()
        finally:
            db.close()


@pytest.fixture(autouse=True)
def rpc_session(_rpc_account):
    """每个用例建一份真实本地登录会话（RPC token 绑定会话 + 账号，P1-3）。

    - ``_KNOWN_SESSION_HASH`` 对应一条 AuthSession 行，供直接 ``issue_rpc_token`` 的
      单测使用（RPC 端点确实会查会话表）；
    - ``_SESSION_COOKIE`` 是真实 Cookie 原始 token，供 index 端点用例使用；
    - 用例结束删掉本用例的会话行（账号复用，不污染其它测试文件）。
    """
    global _SESSION_HASH, _SESSION_COOKIE, _SESSION_USER_ID
    db = SessionLocal()
    try:
        user = db.get(AuthUser, _rpc_account)
        raw = auth_service.create_session(db, user)
        db.add(
            AuthSession(
                token_hash=_KNOWN_SESSION_HASH,
                user_id=user.id,
                expires_at=_utcnow_naive() + timedelta(hours=1),
            )
        )
        db.commit()
        _SESSION_COOKIE = raw
        _SESSION_USER_ID = user.id
    finally:
        db.close()
    _SESSION_HASH = _KNOWN_SESSION_HASH
    try:
        yield
    finally:
        db = SessionLocal()
        try:
            db.query(AuthSession).filter(AuthSession.user_id == _SESSION_USER_ID).delete(
                synchronize_session=False
            )
            db.commit()
        finally:
            db.close()
        _SESSION_COOKIE = ""
        _SESSION_USER_ID = ""

_RPC_PLUGIN_INIT = '''
"""C6 RPC 测试插件（测试运行时写入临时 storage，不随仓库分发）。"""

import time

PLUGIN = {"id": "c6-rpc-demo", "name": "C6 RPC 测试"}


def register(api):
    api.page(
        "demo",
        {"type": "c6", "bundle": "ui/index.html", "title": "RPC 测试", "height": 400},
        title="RPC 测试",
    )

    def get_ping():
        return {"pong": True, "plugin": api.plugin_id}

    def post_echo(body):
        return {"echo": body}

    def put_put(body):
        return {"method": "PUT", "body": body}

    def delete_delete(body):
        return {"method": "DELETE", "body": body}

    def get_boom():
        raise RuntimeError("boom-token-must-not-echo")

    def get_not_serializable():
        return {"bad": object()}

    def get_oversize():
        return {"blob": "x" * (c6.MAX_RPC_RESPONSE_BYTES + 1024)}

    def get_huge_ok():
        return {"text": "x" * 1024}

    def get_slow():
        time.sleep(0.4)
        return {"slow": True}

    api.route("/ping", get_ping)
    api.route("/echo", post_echo, methods=("POST",))
    api.route("/put", put_put, methods=("PUT",))
    api.route("/delete", delete_delete, methods=("DELETE",))
    api.route("/boom", get_boom)
    api.route("/not-serializable", get_not_serializable)
    api.route("/oversize", get_oversize)
    api.route("/huge-ok", get_huge_ok)
    api.route("/slow", get_slow)
'''.replace("c6.MAX_RPC_RESPONSE_BYTES", str(c6.MAX_RPC_RESPONSE_BYTES))


# ---------------------------------------------------------------- 夹具 / 工具


@contextmanager
def _write_plugin(monkeypatch, plugin_id: str, files: dict[str, str], *, trust: str = "verified"):
    """把测试插件写进临时 storage/plugins 并 reload；结束删除再 reload。"""
    monkeypatch.setattr(external, "trust_of", lambda _pkg: (True, trust))
    target = external.plugins_root() / plugin_id
    shutil.rmtree(target, ignore_errors=True)
    for rel_path, content in files.items():
        path = target / rel_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    plugin_registry.reload()
    try:
        yield target
    finally:
        shutil.rmtree(target, ignore_errors=True)
        plugin_registry.reload()


@pytest.fixture()
def rpc_plugin(monkeypatch):
    files = {
        "plugin.json": json.dumps(
            {
                "id": _RPC_PLUGIN_ID,
                "name": "C6 RPC 测试",
                "version": "0.1.0",
                "api_version": "1",
                "entry": "__init__.py",
                "permissions": ["ui_page", "ui_c6", "plugin_data"],
            }
        ),
        "__init__.py": _RPC_PLUGIN_INIT,
        "ui/index.html": "<!doctype html><html><body>rpc demo</body></html>",
        # M6 媒体签名 URL：bundle 内的图片/音频（内容只需可预测的 ASCII 字节）
        "ui/media/pic.png": "fake-png-bytes-0123456789",
        "ui/media/song.mp3": _MEDIA_PAYLOAD,
        "ui/media/empty.mp3": "",
        "ui/media/other.mp3": "other-media-bytes",
    }
    with _write_plugin(monkeypatch, _RPC_PLUGIN_ID, files) as target:
        c6.reset_rpc_rate_limits()
        yield target


@pytest.fixture()
def game_plugin(monkeypatch):
    """把仓库里的 game-demo 拷贝到临时 storage 并 reload（trust=verified）。"""
    monkeypatch.setattr(external, "trust_of", lambda _pkg: (True, "verified"))
    target = external.plugins_root() / _GAME_PLUGIN_ID
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(_GAME_SRC, target)
    plugin_registry.reload()
    c6.reset_rpc_rate_limits()
    try:
        yield target
    finally:
        shutil.rmtree(target, ignore_errors=True)
        plugin_registry.reload()


@pytest.fixture()
def logged_in():
    """真实登录态：切到临时账号库（用例结束由 conftest 兜底切回匿名）。"""
    key = account_key_for_email(f"c6-sdk-{uuid.uuid4().hex[:10]}@example.com")
    switch_user(key, persist=False)
    try:
        yield key
    finally:
        switch_user(None, persist=False)


@pytest.fixture()
def main_client(rpc_plugin):
    """真实 main.py app（含会话中间件）+ 当前插件路由。"""
    from src.main import app as main_app

    plugin_registry._app = main_app
    if plugin_registry._route_insert_index is None:
        plugin_registry.mount_routes(main_app)
    else:
        plugin_registry._sync_routes()
    client = TestClient(main_app)
    try:
        yield client
    finally:
        client.close()


def _client(cookie: str | None = None) -> TestClient:
    """只挂 plugin_ui router（不依赖 main.py 会话中间件），验证端点自身行为。"""
    app = FastAPI()
    app.include_router(plugin_ui_router)
    if cookie:
        return TestClient(app, cookies={auth_service.SESSION_COOKIE: cookie})
    return TestClient(app)


def _token(
    plugin_id: str = _RPC_PLUGIN_ID,
    page: str = "demo",
    sid: str = _SID,
    bundle: str = "ui/index.html",
    user_key=_UNSET,
    session_hash: str = "",
    **kwargs,
) -> str:
    """直接签发 RPC token（绑定当前账号 + fixture 的已知会话行）。"""
    if user_key is _UNSET:
        user_key = current_user_key()
    token, _ = c6.issue_rpc_token(
        plugin_id,
        page,
        sid,
        bundle,
        user_key=user_key,
        session_hash=session_hash or _SESSION_HASH,
        **kwargs,
    )
    return token


def _call(
    client: TestClient,
    token: str,
    route: str,
    method: str = "GET",
    body=None,
    **extra,
) -> object:
    payload = {"token": token, "route": route, "method": method}
    if body is not None:
        payload["body"] = body
    payload.update(extra)
    return client.post("/api/v1/plugins-ui/c6/rpc", json=payload)


def _assert_denied(response, code: str = _TOKEN_INVALID) -> None:
    assert response.status_code == 403, response.text
    data = response.json()
    assert data["ok"] is False
    assert data["code"] == code, data


def _media_url(
    plugin_id: str = _RPC_PLUGIN_ID,
    bundle: str = "ui/index.html",
    rel_path: str = "ui/media/song.mp3",
) -> str:
    """直接签发 media token 并拼媒体签名 URL（模拟 RPC 换 URL 的结果）。"""
    token, _ = c6.issue_media_token(plugin_id, bundle)
    return c6.build_media_url(plugin_id, token, rel_path)


def _assert_media_headers(response) -> None:
    assert response.headers["accept-ranges"] == "bytes"
    assert response.headers["cache-control"] == "private, max-age=300"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert response.headers["x-frame-options"] == "DENY"
    csp = response.headers["content-security-policy"]
    assert "default-src 'none'" in csp and "sandbox" in csp


def _post_media(client: TestClient, token: str, path: object, **extra):
    """调用 RPC 的媒体签名 URL 能力：``{token, op:"media", path}``。"""
    payload = {"token": token, "op": "media", "path": path}
    payload.update(extra)
    return client.post("/api/v1/plugins-ui/c6/rpc", json=payload)


def _post_error(client: TestClient, token: object, **body):
    """调用 iframe 错误上报端点：``{token, message, stack?, source?}``。"""
    payload = {"token": token}
    payload.update(body)
    return client.post("/api/v1/plugins-ui/c6/error", json=payload)


# ---------------------------------------------------------------- RPC token 原语


def test_issue_rpc_token_binds_plugin_page_sid_bundle_and_session():
    before = int(time.time())
    token, expires_at = c6.issue_rpc_token(
        _RPC_PLUGIN_ID,
        "demo",
        _SID,
        "ui/index.html",
        user_key=None,
        session_hash=_KNOWN_SESSION_HASH,
    )
    claims = c6.verify_rpc_token(token)
    assert claims["k"] == "rpc"
    assert claims["p"] == _RPC_PLUGIN_ID
    assert claims["g"] == "demo"
    assert claims["s"] == _SID
    assert claims["d"] == "ui"
    assert claims["u"] == ""
    assert claims["h"] == _KNOWN_SESSION_HASH
    assert before <= claims["e"] <= before + c6.RPC_TOKEN_TTL_SECONDS + 1
    assert 0 < expires_at - before <= c6.RPC_TOKEN_TTL_SECONDS
    # 错误文案/异常都不回显 token
    assert token not in repr(claims)


@pytest.mark.parametrize(
    "user_key, session_hash",
    [
        ("Bad/Key", _KNOWN_SESSION_HASH),
        (None, ""),
        (None, "short"),
        (None, "Z" * 64),
        (None, None),
    ],
)
def test_issue_rpc_token_rejects_bad_session_binding(user_key, session_hash):
    with pytest.raises(AppError):
        c6.issue_rpc_token(
            _RPC_PLUGIN_ID,
            "demo",
            _SID,
            "ui/index.html",
            user_key=user_key,
            session_hash=session_hash,
        )


def test_rpc_token_ttl_is_clamped_to_300s():
    token, expires_at = c6.issue_rpc_token(
        _RPC_PLUGIN_ID,
        "demo",
        _SID,
        "ui/index.html",
        user_key=None,
        session_hash=_KNOWN_SESSION_HASH,
        ttl=99_999,
    )
    assert expires_at - int(time.time()) <= c6.RPC_TOKEN_TTL_SECONDS
    assert c6.verify_rpc_token(token)["k"] == "rpc"


def test_rpc_token_rejects_tampering_garbage_and_expiry():
    token = _token()
    tampered = token[:-1] + ("A" if token[-1] != "A" else "B")
    for bad in (tampered, "", "not-a-token", "a.b.c", token + ".x", None, 123):
        with pytest.raises(AppError) as exc_info:
            c6.verify_rpc_token(bad)
        assert exc_info.value.status_code == 403
        assert exc_info.value.code == _TOKEN_INVALID
        assert token not in exc_info.value.message
    expired = _token(now=time.time() - 60 - c6.RPC_TOKEN_TTL_SECONDS)
    with pytest.raises(AppError):
        c6.verify_rpc_token(expired)
    with pytest.raises(AppError):
        c6.verify_rpc_token(_token(now=1_000), now=1_000 + c6.RPC_TOKEN_TTL_SECONDS)


def test_static_and_rpc_tokens_cannot_be_swapped():
    static_token, _ = c6.issue_token(_RPC_PLUGIN_ID, "ui/index.html")
    rpc_token = _token()
    with pytest.raises(AppError) as exc_info:
        c6.verify_rpc_token(static_token)
    assert exc_info.value.code == _TOKEN_INVALID
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(rpc_token, _RPC_PLUGIN_ID, "ui/index.html")
    assert exc_info.value.code == _TOKEN_INVALID


def test_rpc_token_rejects_malformed_claims_signed_by_process():
    """签名正确但绑定字段畸形（page/sid/前缀/会话/账号）的 token 也必须拒绝。"""
    base = {
        "v": 1,
        "k": "rpc",
        "p": _RPC_PLUGIN_ID,
        "g": "demo",
        "s": _SID,
        "u": "",
        "h": _KNOWN_SESSION_HASH,
        "d": "ui",
        "e": int(time.time()) + 60,
    }
    for override in (
        {"g": "Bad Page"},
        {"g": "../x"},
        {"s": "short"},
        {"s": "a" * 65},
        {"d": ""},
        {"d": "data/"},
        {"d": "ui."},
        {"p": "Bad/Id"},
        {"k": "static"},
        {"u": "Bad/Key"},
        {"h": ""},
        {"h": "not-a-hash"},
        {"e": int(time.time()) + c6.RPC_TOKEN_TTL_SECONDS + 600},
    ):
        payload = {**base, **override}
        token = c6._sign_payload(payload)
        with pytest.raises(AppError):
            c6.verify_rpc_token(token)


# ---------------------------------------------------------------- 限流原语


def test_rate_limit_allows_30_per_plugin_sid_per_minute():
    c6.reset_rpc_rate_limits()
    now = 1_000.0
    for index in range(c6.RPC_RATE_LIMIT_PER_MINUTE):
        assert c6.rpc_rate_allow(_RPC_PLUGIN_ID, _SID, now=now + index * 0.1)
    assert c6.rpc_rate_allow(_RPC_PLUGIN_ID, _SID, now=now + 5) is False
    # 跨 sid / 跨插件互不影响
    assert c6.rpc_rate_allow(_RPC_PLUGIN_ID, "sid-test-0002", now=now + 5) is True
    assert c6.rpc_rate_allow("another-plugin", _SID, now=now + 5) is True
    # 滑窗：60s 后额度恢复
    assert c6.rpc_rate_allow(_RPC_PLUGIN_ID, _SID, now=now + c6.RPC_RATE_WINDOW_SECONDS + 1) is True


# ---------------------------------------------------------------- index 端点


def test_index_requires_login_session(rpc_plugin):
    """P1-3：index 必须绑定本地登录会话，没有会话不签发任何 token。"""
    response = _client().post(f"/api/v1/plugins-ui/c6/{_RPC_PLUGIN_ID}/index?page=demo")
    assert response.status_code == 401
    assert "rpc_token" not in response.json()


def test_index_returns_static_and_rpc_tokens_bound_to_session(rpc_plugin):
    client = _client(_SESSION_COOKIE)
    response = client.post(f"/api/v1/plugins-ui/c6/{_RPC_PLUGIN_ID}/index?page=demo")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["token"] in payload["url"]
    assert payload["rpc_token"] and payload["rpc_token"] not in payload["url"]
    assert payload["sid"] and c6.is_valid_rpc_sid(payload["sid"])
    assert 0 < payload["rpc_expires_at"] - int(time.time()) <= c6.RPC_TOKEN_TTL_SECONDS
    claims = c6.verify_rpc_token(payload["rpc_token"])
    assert claims["p"] == _RPC_PLUGIN_ID
    assert claims["g"] == "demo"
    assert claims["s"] == payload["sid"]
    assert claims["d"] == "ui"
    # 绑定当前登录会话 hash + 当前账号 key（P1-3）
    assert claims["h"] == auth_service._token_hash(_SESSION_COOKIE)
    assert claims["u"] == (current_user_key() or "")
    assert response.headers["cache-control"] == "no-store"


def test_index_reuses_sid_only_for_same_session(rpc_plugin):
    client = _client(_SESSION_COOKIE)
    first = client.post(
        f"/api/v1/plugins-ui/c6/{_RPC_PLUGIN_ID}/index?page=demo"
    ).json()
    again = client.post(
        f"/api/v1/plugins-ui/c6/{_RPC_PLUGIN_ID}/index?page=demo&sid={first['sid']}"
    ).json()
    assert again["sid"] == first["sid"]
    assert c6.verify_rpc_token(again["rpc_token"])["s"] == first["sid"]
    # 畸形 sid / 别的会话的 sid 都不复用：生成新的合法 sid（防换 sid 绕限流桶）
    fresh = client.post(
        f"/api/v1/plugins-ui/c6/{_RPC_PLUGIN_ID}/index?page=demo&sid=bad"
    ).json()
    assert fresh["sid"] != "bad"
    assert c6.is_valid_rpc_sid(fresh["sid"])
    # 另一个登录会话（新 AuthSession）拿不到旧 sid 的归属
    other = _create_other_session()
    try:
        foreign = _client(other).post(
            f"/api/v1/plugins-ui/c6/{_RPC_PLUGIN_ID}/index?page=demo&sid={first['sid']}"
        ).json()
        assert foreign["sid"] != first["sid"]
    finally:
        _delete_other_session(other)


def _create_other_session() -> str:
    """另建一个真实本地会话（用于跨会话 sid 归属测试）。"""
    db = SessionLocal()
    try:
        user = auth_service.create_user(db, f"c6other-{uuid.uuid4().hex[:10]}", "pw-123456")
        return auth_service.create_session(db, user)
    finally:
        db.close()


def _delete_other_session(raw: str) -> None:
    db = SessionLocal()
    try:
        session = db.get(AuthSession, auth_service._token_hash(raw))
        user_id = session.user_id if session is not None else None
        if session is not None:
            db.delete(session)
            db.commit()
        if user_id:
            db.query(AuthSession).filter(AuthSession.user_id == user_id).delete(
                synchronize_session=False
            )
            db.query(AuthUser).filter(AuthUser.id == user_id).delete(
                synchronize_session=False
            )
            db.commit()
    finally:
        db.close()


# ---------------------------------------------------------------- RPC 端点：成功路径


def test_rpc_get_calls_registered_get_handler(rpc_plugin):
    client = _client()
    response = _call(client, _token(), "/ping")
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["ok"] is True
    assert data["data"] == {"pong": True, "plugin": _RPC_PLUGIN_ID}
    # 响应头：不可缓存 / 防嗅探 / null origin（opaque iframe 可读）
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["access-control-allow-origin"] == "null"
    assert "origin" in response.headers.get("vary", "").lower()


@pytest.mark.parametrize(
    "route, method, body, key",
    [
        ("/echo", "POST", {"hello": "world"}, "echo"),
        ("/put", "PUT", {"n": 1}, "body"),
        ("/delete", "DELETE", {"id": "x"}, "body"),
    ],
)
def test_rpc_write_methods_pass_dict_body(rpc_plugin, route, method, body, key):
    client = _client()
    response = _call(client, _token(), route, method, body)
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data[key] == body
    if method != "POST":
        assert data["method"] == method


def test_rpc_post_without_body_passes_empty_dict(rpc_plugin):
    client = _client()
    response = _call(client, _token(), "/echo", "POST")
    assert response.status_code == 200
    assert response.json()["data"]["echo"] == {}


def test_rpc_route_must_match_registered_path_and_method(rpc_plugin):
    client = _client()
    token = _token()
    not_found = [
        ("/ping/", "GET"),
        ("/ping", "POST"),  # 路径存在但没有 POST
        ("/other", "GET"),
        ("/ping?x=1", "GET"),
        ("../ping", "GET"),
        ("", "GET"),
    ]
    for route, method in not_found:
        response = _call(client, token, route, method)
        assert response.status_code in (400, 404), (route, method, response.text)
        assert response.json()["ok"] is False
    # 不在允许列表的方法
    response = _call(client, token, "/ping", "PATCH")
    assert response.status_code == 400
    assert response.json()["code"] == "PLUGIN_C6_RPC_INVALID"


# ---------------------------------------------------------------- RPC 端点：拒绝路径


def test_rpc_rejects_invalid_or_expired_token(rpc_plugin):
    client = _client()
    _assert_denied(_call(client, "bogus", "/ping"))
    expired = c6.issue_rpc_token(
        _RPC_PLUGIN_ID,
        "demo",
        _SID,
        "ui/index.html",
        user_key=None,
        session_hash=_KNOWN_SESSION_HASH,
        now=time.time() - 10_000,
    )[0]
    _assert_denied(_call(client, expired, "/ping"))
    static_token = c6.issue_token(_RPC_PLUGIN_ID, "ui/index.html")[0]
    _assert_denied(_call(client, static_token, "/ping"))


def test_rpc_rejects_token_for_other_bundle_prefix(rpc_plugin):
    """签名有效但 bundle 前缀与当前页面不一致：403（token 被挪用/页面已变）。"""
    now = int(time.time())
    forged = c6._sign_payload(
        {
            "v": 1,
            "k": "rpc",
            "p": _RPC_PLUGIN_ID,
            "g": "demo",
            "s": _SID,
            "u": "",
            "h": _KNOWN_SESSION_HASH,
            "d": "other",
            "e": now + 60,
        }
    )
    _assert_denied(_call(_client(), forged, "/ping"), "PLUGIN_C6_RPC_DENIED")


def test_rpc_rejects_page_that_no_longer_exists(rpc_plugin):
    token = _token(page="nope")
    _assert_denied(_call(_client(), token, "/ping"), "PLUGIN_C6_RPC_DENIED")


def test_rpc_denied_after_plugin_becomes_untrusted(monkeypatch, rpc_plugin):
    token = _token()
    client = _client()
    assert _call(client, token, "/ping").status_code == 200
    # 重新加载为 explicit（不可信）：C6 页面被丢弃 → 旧 token 立即不可用
    monkeypatch.setattr(external, "trust_of", lambda _pkg: (True, "explicit"))
    plugin_registry.reload()
    _assert_denied(_call(client, token, "/ping"), "PLUGIN_C6_RPC_DENIED")


def test_rpc_rate_limit_returns_429(rpc_plugin):
    client = _client()
    token = _token()
    for _ in range(c6.RPC_RATE_LIMIT_PER_MINUTE):
        assert _call(client, token, "/ping").status_code == 200
    response = _call(client, token, "/ping")
    assert response.status_code == 429, response.text
    assert response.json()["code"] == "PLUGIN_C6_RATE_LIMITED"
    assert response.headers.get("retry-after")


def test_rpc_request_validation(rpc_plugin):
    client = _client()
    token = _token()
    # 未知字段
    response = _call(client, token, "/ping", extra_field=1)
    assert response.status_code == 400
    # 非对象 body
    response = client.post(
        "/api/v1/plugins-ui/c6/rpc",
        json={"token": token, "route": "/echo", "method": "POST", "body": [1, 2]},
    )
    assert response.status_code == 400
    # 非 JSON / 非法 JSON
    response = client.post(
        "/api/v1/plugins-ui/c6/rpc",
        content=b"{not-json",
        headers={"content-type": "text/plain"},
    )
    assert response.status_code == 400
    # 超过 64KB 的 body
    big = json.dumps(
        {"token": token, "route": "/echo", "method": "POST", "body": {"x": "y" * 70_000}}
    ).encode("utf-8")
    assert len(big) > c6.MAX_RPC_REQUEST_BYTES
    response = client.post(
        "/api/v1/plugins-ui/c6/rpc", content=big, headers={"content-type": "text/plain"}
    )
    assert response.status_code == 413


def test_rpc_session_revoked_after_logout_rejects_old_token(rpc_plugin):
    """P1-3：登出（删会话）后旧 RPC token 立即 403。"""
    client = _client()
    token = _token()
    assert _call(client, token, "/ping").status_code == 200
    # 模拟 /auth/logout：删除 AuthSession 行
    db = SessionLocal()
    try:
        db.query(AuthSession).filter(AuthSession.token_hash == _KNOWN_SESSION_HASH).delete(
            synchronize_session=False
        )
        db.commit()
    finally:
        db.close()
    response = _call(client, token, "/ping")
    assert response.status_code == 403, response.text
    assert response.json()["code"] == "PLUGIN_C6_SESSION_INVALID"


def test_rpc_rejects_token_after_account_switch(rpc_plugin):
    """P1-3：token 绑定签发时的账号 key；换账号后旧 token 403（不落到新账号）。"""
    key_a = account_key_for_email(f"c6-a-{uuid.uuid4().hex[:8]}@example.com")
    key_b = account_key_for_email(f"c6-b-{uuid.uuid4().hex[:8]}@example.com")
    switch_user(key_a, persist=False)
    try:
        client = _client()
        token = _token()  # u = key_a
        assert _call(client, token, "/ping").status_code == 200
        switch_user(key_b, persist=False)
        response = _call(client, token, "/ping")
        assert response.status_code == 403, response.text
        assert response.json()["code"] == "PLUGIN_C6_SESSION_CHANGED"
        # 切回原账号：会话仍有效，token 恢复可用
        switch_user(key_a, persist=False)
        assert _call(client, token, "/ping").status_code == 200
    finally:
        switch_user(None, persist=False)


def test_rpc_body_is_read_with_streaming_limit(rpc_plugin):
    """P1-2：chunked/无 Content-Length 的请求体也是「边读边断」，不是整体读入。"""

    class _FakeRequest:
        def __init__(self, chunk: bytes, count: int):
            self._chunk = chunk
            self._count = count
            self.consumed = 0

        async def stream(self):
            for _ in range(self._count):
                self.consumed += len(self._chunk)
                yield self._chunk

    request = _FakeRequest(b"x" * 1024, 200)
    raw = asyncio.run(_read_limited_body(request, c6.MAX_RPC_REQUEST_BYTES))
    assert raw is None
    # 最多多读一个 chunk 就停止（64KB + 1KB），不会消费全部 200KB
    assert request.consumed <= c6.MAX_RPC_REQUEST_BYTES + 1024
    assert request.consumed < 200 * 1024


def test_rpc_chunked_body_over_limit_is_413(rpc_plugin):
    """chunked（无 Content-Length）大 body：端点 413，不整体读入。"""
    client = _client()
    payload = b"x" * (c6.MAX_RPC_REQUEST_BYTES + 1024)
    response = client.post(
        "/api/v1/plugins-ui/c6/rpc",
        content=iter([payload[i : i + 1024] for i in range(0, len(payload), 1024)]),
        headers={"content-type": "text/plain"},
    )
    assert response.status_code == 413, response.text
    assert response.json()["code"] == "PLUGIN_C6_RPC_TOO_LARGE"


def test_rpc_deeply_nested_json_is_400_not_500(rpc_plugin):
    """P2-2：``"[" * 60000`` 这种深嵌套不能未鉴权 500。"""
    client = _client()
    body = b"[" * 60_000
    assert len(body) <= c6.MAX_RPC_REQUEST_BYTES
    response = client.post(
        "/api/v1/plugins-ui/c6/rpc", content=body, headers={"content-type": "text/plain"}
    )
    assert response.status_code == 400, response.text
    assert response.json()["code"] == "PLUGIN_C6_RPC_INVALID"


def test_rpc_invalid_token_attempts_are_rate_limited(
    rpc_plugin, monkeypatch
):
    """P2-1：坏 token 也按来源计数，超过阈值直接 429（防探测/日志刷屏）。"""
    monkeypatch.setattr(c6, "RPC_FAILURE_LIMIT_PER_MINUTE", 3)
    c6.reset_rpc_rate_limits()
    client = _client()
    statuses = [_call(client, "bad-token", "/ping").status_code for _ in range(4)]
    assert statuses[:3] == [403, 403, 403]
    assert statuses[3] == 429
    assert _call(client, "bad-token", "/ping").json()["code"] == "PLUGIN_C6_RATE_LIMITED"


def test_rpc_bad_route_requests_count_towards_plugin_rate_limit(rpc_plugin):
    """P2-1：坏 route 也计入插件+sid 桶（限流前移到 route 匹配之前）。"""
    client = _client()
    token = _token()
    for _ in range(c6.RPC_RATE_LIMIT_PER_MINUTE):
        assert _call(client, token, "/not-registered").status_code == 404
    response = _call(client, token, "/ping")
    assert response.status_code == 429, response.text
    assert response.json()["code"] == "PLUGIN_C6_RATE_LIMITED"


def test_rpc_slow_handler_returns_timeout_then_busy(monkeypatch, rpc_plugin):
    """P2-3：同步 handler 超时只放弃等待；线程未回收时槽位打满返回 503。"""
    monkeypatch.setattr(plugin_ui_module, "_RPC_HANDLER_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(plugin_ui_module, "_RPC_MAX_SYNC_INFLIGHT", 1)
    client = _client()
    token = _token()
    timeout = _call(client, token, "/slow")
    assert timeout.status_code == 200, timeout.text
    assert timeout.json()["code"] == "PLUGIN_C6_RPC_TIMEOUT"
    # 超时线程还在跑（0.4s），槽位未释放 → 第二个请求 503，而不是排队拖死宿主
    busy = _call(client, token, "/slow")
    assert busy.status_code == 503, busy.text
    assert busy.json()["code"] == "PLUGIN_C6_RPC_BUSY"
    time.sleep(0.5)
    recovered = _call(client, token, "/slow")
    assert recovered.status_code in (200, 429), recovered.text
    stats = plugin_ui_module._rpc_executor_stats()
    assert stats["timeout_leaks"] >= 1


# ---------------------------------------------------------------- handler 结果


def test_rpc_handler_exception_returns_readable_error(rpc_plugin):
    response = _call(_client(), _token(), "/boom")
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["ok"] is False
    assert data["code"] == "PLUGIN_C6_RPC_ERROR"
    # 插件异常文案不下发给前端（避免把内部细节/业务数据带出去）
    assert "boom-token-must-not-echo" not in json.dumps(data, ensure_ascii=False)


def test_rpc_handler_result_must_be_json_serializable(rpc_plugin):
    response = _call(_client(), _token(), "/not-serializable")
    assert response.status_code == 200
    data = response.json()
    assert data["ok"] is False
    assert data["code"] == "PLUGIN_C6_RPC_BAD_RESULT"


def test_rpc_result_is_capped_at_256kb(rpc_plugin):
    client = _client()
    ok = _call(client, _token(), "/huge-ok")
    assert ok.status_code == 200 and ok.json()["ok"] is True
    big = _call(client, _token(), "/oversize")
    assert big.status_code == 413, big.text
    data = big.json()
    assert data["ok"] is False
    assert data["code"] == "PLUGIN_C6_RPC_TOO_LARGE"


# ---------------------------------------------------------------- 审计日志


def test_rpc_audit_log_records_metadata_but_not_token_or_body(rpc_plugin, caplog):
    token = _token()
    secret = "audit-secret-body-123"
    with caplog.at_level(logging.INFO, logger="zhishi.c6.audit"):
        response = _call(_client(), token, "/echo", "POST", {"secret": secret})
    assert response.status_code == 200
    text = caplog.text
    assert token not in text
    assert secret not in text
    assert f"plugin={_RPC_PLUGIN_ID}" in text
    assert "page=demo" in text
    assert "route=/echo" in text
    assert "method=POST" in text
    assert "status=ok" in text
    assert "duration_ms=" in text


# ---------------------------------------------------------------- SDK 静态文件


def test_sdk_endpoint_serves_public_javascript(rpc_plugin):
    client = _client()
    response = client.get("/api/v1/plugins-ui/c6/sdk.js")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/javascript")
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["cache-control"] == "no-store"
    body = response.text
    for marker in (
        "window.zhishi",
        "c6.token",
        "c6.init",
        "nonce",
        "normalizeOpenRoute",
        "call: call",
        "mediaUrl: mediaUrl",
        "reportError: reportError",
        "/api/v1/plugins-ui/c6/error",
        "op: \"media\"",
        "unhandledrejection",
        "window.onerror",
        "SDK_VERSION = \"3\"",
        "refreshToken",
        "openRoute",
        "toast",
        "text/plain",
    ):
        assert marker in body, marker
    # SDK 里不能有 token 样板内容 / 用户身份
    assert "token: \"\"" in body or "token: ''" in body


# ---------------------------------------------------------------- main.py 中间件


def test_main_rpc_path_is_reachable_without_session(main_client):
    token = _token()
    response = _call(main_client, token, "/ping")
    assert response.status_code == 200, response.text
    assert response.json()["data"]["pong"] is True
    # 无/坏 token 时是 403（端点内鉴权），不是 401（会话中间件）
    denied = _call(main_client, "bad-token", "/ping")
    assert denied.status_code == 403


def test_main_other_api_still_requires_session(main_client):
    assert main_client.get("/api/v1/plugins-ui/pages").status_code == 401
    assert (
        main_client.post(f"/api/v1/plugins-ui/c6/{_RPC_PLUGIN_ID}/index?page=demo").status_code
        == 401
    )
    # sdk.js 是公开静态 JS，无需会话
    assert main_client.get("/api/v1/plugins-ui/c6/sdk.js").status_code == 200


def test_main_does_not_allow_rpc_through_other_http_methods(main_client):
    response = main_client.get("/api/v1/plugins-ui/c6/rpc")
    assert response.status_code in (401, 404, 405)


# ---------------------------------------------------------------- game-demo 分数


def _score_token(sid: str = "game-sid-0001") -> str:
    return _token(_GAME_PLUGIN_ID, "game", sid)


def test_game_demo_registers_score_routes(game_plugin):
    api = plugin_registry._apis[_GAME_PLUGIN_ID]
    pairs = {(path, str(method).upper()) for path, _h, methods in api.routes for method in methods}
    assert ("/score", "GET") in pairs
    assert ("/score", "POST") in pairs
    entry = plugin_registry.c6_page_entry(_GAME_PLUGIN_ID, "game")
    assert entry is not None
    assert entry["bundle"] == "ui/index.html"


def test_game_demo_score_is_readable_error_when_anonymous(game_plugin):
    client = _client()
    response = _call(client, _score_token(), "/score")
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["ok"] is True  # RPC 本身成功，插件业务结果是可读错误
    result = data["data"]
    assert result["ok"] is False
    assert "登录" in result["error"]
    # 写接口同样返回可读错误，而不是 500
    write = _call(client, _score_token("game-sid-0002"), "/score", "POST", {"score": 64})
    assert write.status_code == 200
    assert write.json()["data"]["ok"] is False


def test_game_demo_score_read_write_roundtrip(game_plugin, logged_in):
    client = _client()
    sid = "game-sid-0003"
    token = _score_token(sid)
    assert _call(client, token, "/score").json()["data"] == {"ok": True, "best": 0}
    first = _call(client, token, "/score", "POST", {"score": 128}).json()["data"]
    assert first == {"ok": True, "best": 128, "new_record": True}
    lower = _call(client, token, "/score", "POST", {"score": 64}).json()["data"]
    assert lower == {"ok": True, "best": 128, "new_record": False}
    assert _call(client, token, "/score").json()["data"] == {"ok": True, "best": 128}
    invalid = _call(client, token, "/score", "POST", {"score": "abc"}).json()["data"]
    assert invalid["ok"] is False


def test_game_demo_score_is_scoped_to_token_account(game_plugin):
    """P1-3：RPC token 绑定账号；换账号后旧 token 403，且两个账号数据互不串。"""
    client = _client()
    key_a = account_key_for_email(f"c6-score-a-{uuid.uuid4().hex[:8]}@example.com")
    key_b = account_key_for_email(f"c6-score-b-{uuid.uuid4().hex[:8]}@example.com")
    token_a = token_b = ""
    switch_user(key_a, persist=False)
    try:
        token_a = _score_token("game-sid-aa")
        assert (
            _call(client, token_a, "/score", "POST", {"score": 100})
            .json()["data"]["best"]
            == 100
        )
        switch_user(key_b, persist=False)
        token_b = _score_token("game-sid-bb")
        assert _call(client, token_b, "/score").json()["data"]["best"] == 0
        assert (
            _call(client, token_b, "/score", "POST", {"score": 50})
            .json()["data"]["best"]
            == 50
        )
        # 旧 token A 在账号 B 上下文被拒（不会作用到 B 的库）
        denied = _call(client, token_a, "/score")
        assert denied.status_code == 403, denied.text
        assert denied.json()["code"] == "PLUGIN_C6_SESSION_CHANGED"
        # 切回 A：A 的 token 恢复，数据仍是 A 的
        switch_user(key_a, persist=False)
        assert _call(client, token_a, "/score").json()["data"]["best"] == 100
        switch_user(key_b, persist=False)
        assert _call(client, token_b, "/score").json()["data"]["best"] == 50
    finally:
        switch_user(None, persist=False)


# ================================================================ M6：媒体签名 URL


def test_issue_media_token_binds_plugin_bundle_prefix_and_ttl():
    before = int(time.time())
    token, expires_at = c6.issue_media_token(_RPC_PLUGIN_ID, "ui/index.html")
    claims = c6.verify_media_token(token, _RPC_PLUGIN_ID, "ui/media/song.mp3")
    assert claims["k"] == "media"
    assert claims["p"] == _RPC_PLUGIN_ID
    assert claims["d"] == "ui"
    assert before <= claims["e"] <= before + c6.MEDIA_TOKEN_TTL_SECONDS + 1
    assert 0 < expires_at - before <= c6.MEDIA_TOKEN_TTL_SECONDS
    assert c6.MEDIA_TOKEN_TTL_SECONDS <= c6.MAX_TOKEN_TTL_SECONDS
    # 错误文案/claims 都不回显 token 明文（claims 里本来就只有哈希后的绑定字段）
    assert token not in repr(claims)


def test_issue_media_token_ttl_is_clamped_to_300s():
    token, expires_at = c6.issue_media_token(
        _RPC_PLUGIN_ID, "ui/index.html", ttl=99_999
    )
    assert expires_at - int(time.time()) <= c6.MAX_TOKEN_TTL_SECONDS
    assert c6.verify_media_token(token, _RPC_PLUGIN_ID, "ui/media/song.mp3")["k"] == "media"


def test_media_token_cannot_be_mixed_with_static_or_rpc():
    media_token, _ = c6.issue_media_token(_RPC_PLUGIN_ID, "ui/index.html")
    static_token, _ = c6.issue_token(_RPC_PLUGIN_ID, "ui/index.html")
    rpc_token = _token()
    # media token 不能当 static / rpc token
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(media_token, _RPC_PLUGIN_ID, "ui/index.html")
    assert exc_info.value.code == _TOKEN_INVALID
    with pytest.raises(AppError) as exc_info:
        c6.verify_rpc_token(media_token)
    assert exc_info.value.code == _TOKEN_INVALID
    # static / rpc token 不能当 media token
    for token in (static_token, rpc_token):
        with pytest.raises(AppError) as exc_info:
            c6.verify_media_token(token, _RPC_PLUGIN_ID, "ui/media/song.mp3")
        assert exc_info.value.code == _TOKEN_INVALID


def test_media_token_rejects_tampering_expiry_cross_plugin_and_prefix():
    token, _ = c6.issue_media_token(_RPC_PLUGIN_ID, "ui/index.html")
    tampered = token[:-1] + ("A" if token[-1] != "A" else "B")
    for bad in (tampered, "", "not-a-token", "a.b.c", token + ".x", None, 123):
        with pytest.raises(AppError) as exc_info:
            c6.verify_media_token(bad, _RPC_PLUGIN_ID, "ui/media/song.mp3")
        assert exc_info.value.status_code == 403
        assert exc_info.value.code == _TOKEN_INVALID
        assert token not in exc_info.value.message
    # 过期
    expired, _ = c6.issue_media_token(
        _RPC_PLUGIN_ID, "ui/index.html", ttl=1, now=time.time() - 60
    )
    with pytest.raises(AppError):
        c6.verify_media_token(expired, _RPC_PLUGIN_ID, "ui/media/song.mp3")
    # 跨插件 / 跨 bundle 前缀 / 跨路径
    with pytest.raises(AppError):
        c6.verify_media_token(token, "other-plugin", "ui/media/song.mp3")
    with pytest.raises(AppError):
        c6.verify_media_token(token, _RPC_PLUGIN_ID, "other/media/song.mp3")
    # 签名正确但绑定字段畸形（d 为空/尾点）也必须拒绝
    for override in ({"d": ""}, {"d": "ui."}, {"e": int(time.time()) + 3600}):
        payload = {
            "v": 1,
            "k": "media",
            "p": _RPC_PLUGIN_ID,
            "d": "ui",
            "e": int(time.time()) + 60,
            **override,
        }
        with pytest.raises(AppError):
            c6.verify_media_token(
                c6._sign_payload(payload), _RPC_PLUGIN_ID, "ui/media/song.mp3"
            )


def test_media_endpoint_serves_bytes_with_range_and_cache_headers(rpc_plugin):
    client = _client()
    expected = _MEDIA_PAYLOAD.encode("utf-8")
    url = _media_url()
    full = client.get(url)
    assert full.status_code == 200, full.text
    assert full.content == expected
    assert full.headers["content-type"].startswith("audio/mpeg")
    _assert_media_headers(full)
    # Range：单区间 206 + Content-Range + 精确切片；不可满足区间 416
    ranged = client.get(url, headers={"Range": "bytes=0-3"})
    assert ranged.status_code == 206, ranged.text
    assert ranged.content == expected[:4]
    assert ranged.headers["content-range"] == f"bytes 0-3/{len(expected)}"
    assert ranged.headers["content-length"] == "4"
    assert ranged.headers["content-type"].startswith("audio/mpeg")
    _assert_media_headers(ranged)
    for header, expected_slice in [("bytes=5-", expected[5:]), ("bytes=-4", expected[-4:])]:
        partial = client.get(url, headers={"Range": header})
        assert partial.status_code == 206
        assert partial.content == expected_slice
        _assert_media_headers(partial)
    stale = client.get(url, headers={"Range": "bytes=0-3", "If-Range": '"stale"'})
    assert stale.status_code == 200
    assert stale.content == expected
    _assert_media_headers(stale)
    bad_range = client.get(url, headers={"Range": "bytes=99999-100000"})
    assert bad_range.status_code == 416, bad_range.text
    assert bad_range.content == b""
    assert bad_range.headers["content-range"] == f"bytes */{len(expected)}"
    assert bad_range.headers["content-length"] == "0"
    assert bad_range.headers["content-type"].startswith("audio/mpeg")
    _assert_media_headers(bad_range)
    # 图片 MIME 按扩展名正确下发
    png = client.get(_media_url(rel_path="ui/media/pic.png"))
    assert png.status_code == 200
    assert png.headers["content-type"].startswith("image/png")


def test_media_endpoint_handles_empty_file_and_malformed_range(rpc_plugin):
    client = _client()
    empty_url = _media_url(rel_path="ui/media/empty.mp3")
    full = client.get(empty_url)
    assert full.status_code == 200, full.text
    assert full.content == b""
    assert full.headers["content-length"] == "0"
    assert full.headers["content-type"].startswith("audio/mpeg")
    _assert_media_headers(full)

    unsatisfiable = client.get(empty_url, headers={"Range": "bytes=0-0"})
    assert unsatisfiable.status_code == 416, unsatisfiable.text
    assert unsatisfiable.content == b""
    assert unsatisfiable.headers["content-range"] == "bytes */0"
    assert unsatisfiable.headers["content-length"] == "0"
    assert unsatisfiable.headers["content-type"].startswith("audio/mpeg")
    _assert_media_headers(unsatisfiable)

    expected = _MEDIA_PAYLOAD.encode("utf-8")
    url = _media_url()
    for range_header in ("bytes=abc", "bytes=", "bytes=1-2-3"):
        malformed = client.get(url, headers={"Range": range_header})
        assert malformed.status_code == 200, (range_header, malformed.text)
        assert malformed.content == expected
        assert malformed.headers["content-length"] == str(len(expected))
        assert malformed.headers["content-type"].startswith("audio/mpeg")
        _assert_media_headers(malformed)


def test_media_endpoint_rejects_bad_expired_and_mixed_tokens(rpc_plugin):
    client = _client()
    pid = _RPC_PLUGIN_ID
    assert (
        client.get(f"/api/v1/plugins-ui/c6/media/{pid}/badtoken/ui/media/song.mp3").status_code
        == 403
    )
    expired, _ = c6.issue_media_token(
        pid, "ui/index.html", ttl=1, now=time.time() - 60
    )
    assert (
        client.get(c6.build_media_url(pid, expired, "ui/media/song.mp3")).status_code
        == 403
    )
    # 静态 token 混用：403（kind 严格区分），不是 200
    static_token, _ = c6.issue_token(pid, "ui/index.html")
    assert (
        client.get(c6.build_media_url(pid, static_token, "ui/media/song.mp3")).status_code
        == 403
    )


def test_media_endpoint_rejects_cross_plugin_and_out_of_prefix(rpc_plugin):
    client = _client()
    token, _ = c6.issue_media_token(_RPC_PLUGIN_ID, "ui/index.html")
    # 跨插件
    assert (
        client.get(c6.build_media_url("other-plugin", token, "ui/media/song.mp3")).status_code
        == 403
    )
    # 同一 token 只能读 bundle 目录；别的目录/父路径 403
    assert (
        client.get(c6.build_media_url(_RPC_PLUGIN_ID, token, "other/media/song.mp3")).status_code
        == 403
    )
    sub_token, _ = c6.issue_media_token(_RPC_PLUGIN_ID, "ui/sub/index.html")
    assert (
        client.get(c6.build_media_url(_RPC_PLUGIN_ID, sub_token, "ui/media/song.mp3")).status_code
        == 403
    )


def test_media_endpoint_rejects_bad_paths_and_non_media_mime(rpc_plugin):
    client = _client()
    token, _ = c6.issue_media_token(_RPC_PLUGIN_ID, "ui/index.html")
    # 绝对路径在路径入口就被拒绝（端点无法表达 leading slash，直接测原语）
    assert c6.normalize_media_path("/etc/passwd") is None
    assert c6.normalize_media_path("C:/secret.png") is None
    for rel_path in (
        "../plugin.json",
        "ui/../plugin.json",
        "ui/../data/secret.png",
        "data/secret.png",
        "ui/media./song.mp3",
        "ui/media /song.mp3",
        "UI/media/song.mp3",
        "ui/media/song.mp3?x=1",
        "ui/media/song.mp3#frag",
        "ui\\media\\song.mp3",
    ):
        response = client.get(c6.build_media_url(_RPC_PLUGIN_ID, token, rel_path))
        assert response.status_code in (403, 404), (rel_path, response.status_code)
    # URL 编码的 .. 进 path 参数后被路径语法检查拒绝 → 404（绝不读文件）
    encoded = (
        f"/api/v1/plugins-ui/c6/media/{_RPC_PLUGIN_ID}/{token}/ui/%2e%2e/plugin.json"
    )
    assert client.get(encoded).status_code == 404
    # 媒体 MIME 白名单：html/js/json（哪怕文件存在）一律 404
    for rel_path in ("ui/index.html", "ui/app.js", "ui/plugin.json"):
        assert (
            client.get(c6.build_media_url(_RPC_PLUGIN_ID, token, rel_path)).status_code
            == 404
        )
    # 合法媒体类型但文件不存在 → 404
    assert (
        client.get(c6.build_media_url(_RPC_PLUGIN_ID, token, "ui/media/missing.mp3")).status_code
        == 404
    )


def test_static_csp_allows_same_origin_media(rpc_plugin):
    """M6：C6 iframe 的 CSP 必须放行同源媒体（否则 <audio>/<video> 被 media-src 拦）。"""
    token, _ = c6.issue_token(_RPC_PLUGIN_ID, "ui/index.html")
    response = _client().get(c6.build_static_url(_RPC_PLUGIN_ID, token, "ui/index.html"))
    assert response.status_code == 200
    csp = response.headers["content-security-policy"]
    assert "media-src" in csp
    assert "media-src 'none'" not in csp
    assert "http://testserver" in csp


def test_main_allows_c6_media_get_without_cookie(main_client):
    response = main_client.get(_media_url())
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, max-age=300"


def test_media_token_is_redacted_from_access_logs():
    """媒体签名 URL 里的 token 也是 URL 路径段：访问日志必须脱敏（M6）。"""
    from src.main import _redact_c6_token_url

    token, _ = c6.issue_media_token(_RPC_PLUGIN_ID, "ui/index.html")
    url = c6.build_media_url(_RPC_PLUGIN_ID, token, "ui/media/song.mp3")
    redacted = _redact_c6_token_url(f'GET {url} HTTP/1.1')
    assert token not in redacted
    assert (
        f"/api/v1/plugins-ui/c6/media/{_RPC_PLUGIN_ID}/<redacted>/ui/media/song.mp3"
        in redacted
    )


# ================================================================ M6：RPC 换媒体 URL


def test_rpc_media_op_returns_working_signed_url(rpc_plugin):
    client = _client()
    token = _token()
    response = _post_media(client, token, "ui/media/song.mp3")
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["ok"] is True
    result = data["data"]
    url = result["url"]
    prefix = f"/api/v1/plugins-ui/c6/media/{_RPC_PLUGIN_ID}/"
    assert url.startswith(prefix)
    assert url.endswith("/ui/media/song.mp3")
    assert result["mime"] == "audio/mpeg"
    assert 0 < result["expires_at"] - int(time.time()) <= c6.MEDIA_TOKEN_TTL_SECONDS
    # RPC token 不进媒体 URL；媒体 URL 里的是 media token
    assert token not in url
    media_token = url[len(prefix) :].split("/", 1)[0]
    claims = c6.verify_media_token(
        media_token, _RPC_PLUGIN_ID, "ui/media/song.mp3"
    )
    assert claims["k"] == "media" and claims["d"] == "ui"
    # RPC 响应本身不可缓存/防嗅探/opaque origin 可读
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["access-control-allow-origin"] == "null"
    # 拿到的 URL 能直接服务（含 Range）
    served = client.get(url)
    assert served.status_code == 200
    assert served.content == _MEDIA_PAYLOAD.encode("utf-8")
    ranged = client.get(url, headers={"Range": "bytes=5-9"})
    assert ranged.status_code == 206
    assert ranged.headers["content-range"] == f"bytes 5-9/{len(_MEDIA_PAYLOAD)}"
    # 图片也能换到正确的 MIME
    png = _post_media(client, token, "ui/media/pic.png")
    assert png.status_code == 200
    assert png.json()["data"]["mime"] == "image/png"


def test_rpc_media_op_rejects_bad_paths(rpc_plugin):
    client = _client()
    token = _token()
    for bad_path in (
        "../plugin.json",
        "ui/../plugin.json",
        "data/pic.png",
        "/etc/passwd",
        "ui/media./song.mp3",
        "ui/index.html",  # 非媒体 MIME
        "ui/media/song.mp3?x=1",
        "UI/media/song.mp3",
        "",
    ):
        response = _post_media(client, token, bad_path)
        assert response.status_code == 400, (bad_path, response.text)
        assert response.json()["ok"] is False
    # bundle 前缀之外（路径合法但不在当前页面目录）→ 403
    outside = _post_media(client, token, "other/media/song.mp3")
    assert outside.status_code == 403, outside.text
    assert outside.json()["code"] == "PLUGIN_C6_RPC_DENIED"
    # 未知 op / 混带其它字段 / 缺 path → 400
    for payload in (
        {"token": token, "op": "shell", "path": "ui/media/song.mp3"},
        {"token": token, "op": "media", "path": "ui/media/song.mp3", "route": "/ping"},
        {"token": token, "op": "media"},
    ):
        response = client.post("/api/v1/plugins-ui/c6/rpc", json=payload)
        assert response.status_code == 400, response.text
        assert response.json()["ok"] is False


def test_rpc_media_op_requires_valid_token_and_live_page(rpc_plugin):
    client = _client()
    _assert_denied(_post_media(client, "bogus", "ui/media/song.mp3"))
    expired = c6.issue_rpc_token(
        _RPC_PLUGIN_ID,
        "demo",
        _SID,
        "ui/index.html",
        user_key=None,
        session_hash=_KNOWN_SESSION_HASH,
        now=time.time() - 10_000,
    )[0]
    _assert_denied(_post_media(client, expired, "ui/media/song.mp3"))
    static_token = c6.issue_token(_RPC_PLUGIN_ID, "ui/index.html")[0]
    _assert_denied(_post_media(client, static_token, "ui/media/song.mp3"))
    # 页面已不存在（token 绑定 page 但当前快照没有该页）→ 403
    _assert_denied(
        _post_media(client, _token(page="nope"), "ui/media/song.mp3"),
        "PLUGIN_C6_RPC_DENIED",
    )


# ================================================================ M6：iframe 错误上报


def _latest_plugin_log(plugin_id: str) -> dict:
    rows = log_buffer.get(plugin_id)
    assert rows, "插件日志为空"
    return rows[-1]


def test_report_error_returns_204_and_logs_without_token(rpc_plugin, caplog):
    client = _client()
    token = _token()
    log_buffer.clear(_RPC_PLUGIN_ID)
    with caplog.at_level(logging.INFO, logger="zhishi.c6.audit"):
        response = _post_error(
            client,
            token,
            message="播放失败：音频解码错误",
            stack="Error: boom at app.js:42",
            source="player",
        )
    assert response.status_code == 204, response.text
    assert response.content == b""
    # 204 也要带 opaque-origin 可读 / 不可缓存 / 防嗅探头
    assert response.headers["access-control-allow-origin"] == "null"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    # 插件日志（设置页可见）里有 message/source/page/stack
    row = _latest_plugin_log(_RPC_PLUGIN_ID)
    assert row["level"] == "error"
    assert "播放失败：音频解码错误" in row["message"]
    assert row["extra"]["source"] == "player"
    assert row["extra"]["page"] == "demo"
    assert "Error: boom at app.js:42" in row["extra"]["stack"]
    # 审计只记元数据，不记 token/正文
    audit = caplog.text
    assert "c6.error" in audit
    assert f"plugin={_RPC_PLUGIN_ID}" in audit
    assert "page=demo" in audit
    assert "status=reported" in audit
    assert token not in audit
    assert "播放失败" not in audit
    assert "Error: boom" not in audit


def test_report_error_truncates_and_sanitizes_long_fields(rpc_plugin):
    client = _client()
    token = _token()
    log_buffer.clear(_RPC_PLUGIN_ID)
    # 字段超过 2KB/8KB 但整体 body 仍在 16KB 上限内：应当截断而不是 413
    response = _post_error(
        client,
        token,
        message="M" * 3000 + "\n伪造日志行",
        stack="S" * 9000,
        source="x" * 500,
    )
    assert response.status_code == 204, response.text
    row = _latest_plugin_log(_RPC_PLUGIN_ID)
    # message 截断到 ≤2KB（+固定标记）；换行被替换成空格，不能伪造日志行
    assert row["message"].count("M") <= c6.MAX_ERROR_MESSAGE_CHARS
    assert "已截断" in row["message"]
    assert "\n" not in row["message"]
    # log_buffer 自身还会把 extra 值截到 500 字符（stack 只用于排障，不进审计）
    assert len(row["extra"]["stack"]) <= 500
    assert row["extra"]["source"].startswith("x")
    assert len(row["extra"]["source"]) <= c6.MAX_ERROR_SOURCE_CHARS + 10


def test_report_error_rate_limit_returns_429(rpc_plugin):
    client = _client()
    token = _token()
    for index in range(c6.ERROR_RATE_LIMIT_PER_MINUTE):
        assert (
            _post_error(client, token, message=f"err-{index}").status_code == 204
        ), index
    limited = _post_error(client, token, message="one-too-many")
    assert limited.status_code == 429, limited.text
    assert limited.json()["code"] == "PLUGIN_C6_RATE_LIMITED"
    assert limited.headers.get("retry-after")
    # 另一个 sid 有独立桶
    other = _token(sid="sid-test-0002")
    assert _post_error(client, other, message="other sid").status_code == 204


def test_report_error_rejects_bad_token_and_arbitrary_plugin_fields(rpc_plugin):
    client = _client()
    log_buffer.clear(_RPC_PLUGIN_ID)
    _assert_denied(_post_error(client, "bogus", message="x"))
    token = _token()
    # 插件 id / page 只能来自签名 token：请求体里夹带一律 400
    for extra in ({"plugin_id": "other-plugin"}, {"plugin": "other-plugin"}, {"page": "x"}):
        response = client.post(
            "/api/v1/plugins-ui/c6/error",
            json={"token": token, "message": "x", **extra},
        )
        assert response.status_code == 400, response.text
        assert response.json()["ok"] is False
    # 坏 token 的请求不能写到任意插件日志（get 不会创建 buffer）
    assert log_buffer.get("other-plugin") == []
    assert log_buffer.get(_RPC_PLUGIN_ID) == []


def test_report_error_validates_body_and_size(rpc_plugin):
    client = _client()
    token = _token()
    assert _post_error(client, token).status_code == 400  # 缺 message
    assert _post_error(client, token, message="").status_code == 400
    assert _post_error(client, token, message=123).status_code == 400
    # 空 body / 非法 JSON / 深嵌套
    for raw in (b"", b"{bad", b"[" * 1000):
        response = client.post(
            "/api/v1/plugins-ui/c6/error",
            content=raw,
            headers={"content-type": "text/plain"},
        )
        assert response.status_code == 400, (raw[:10], response.status_code)
    # 超过 16KB（Content-Length 早拒）→ 413
    big = json.dumps({"token": token, "message": "x" * 20_000}).encode("utf-8")
    assert len(big) > c6.MAX_ERROR_REQUEST_BYTES
    response = client.post(
        "/api/v1/plugins-ui/c6/error",
        content=big,
        headers={"content-type": "text/plain"},
    )
    assert response.status_code == 413, response.text
    assert response.json()["code"] == "PLUGIN_C6_ERROR_TOO_LARGE"


def test_report_error_accepts_sdk_simple_request_content_type(rpc_plugin):
    """SDK 用 ``text/plain`` 简单请求（无 CORS 预检）：端点必须按原始字节解析。"""
    client = _client()
    token = _token()
    body = json.dumps(
        {"token": token, "message": "simple request", "source": "window.onerror"}
    ).encode("utf-8")
    response = client.post(
        "/api/v1/plugins-ui/c6/error",
        content=body,
        headers={"content-type": "text/plain;charset=UTF-8"},
    )
    assert response.status_code == 204, response.text


def test_main_allows_c6_error_post_without_session(main_client):
    response = main_client.post(
        "/api/v1/plugins-ui/c6/error",
        json={"token": _token(), "message": "main app 错误"},
    )
    assert response.status_code == 204, response.text
    # 坏 token 是 403（端点内鉴权），不是 401（会话中间件）
    denied = main_client.post(
        "/api/v1/plugins-ui/c6/error",
        json={"token": "bad-token", "message": "x"},
    )
    assert denied.status_code == 403
    # 放行范围没有扩大：其它写路径仍要会话
    assert (
        main_client.post(
            "/api/v1/plugins-ui/c6/error/extra",
            json={"token": "x", "message": "x"},
        ).status_code
        == 401
    )
    assert main_client.get("/api/v1/plugins-ui/pages").status_code == 401

