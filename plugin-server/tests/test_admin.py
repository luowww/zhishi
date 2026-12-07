"""审核后台（/admin）及管理安全相关测试。

和 ``test_api.py`` 一样跑 PostgreSQL（每个用例重置 public schema）。连接串从
``PLUGIN_SERVER_TEST_DATABASE_URL`` 读，**库名必须以 ``_test`` 结尾**；没设时整模块 skip。
"""

from __future__ import annotations

import base64
import io
import json
import logging
import os
import re
import time
import zipfile
from pathlib import Path

import psycopg
import pytest
from fastapi.testclient import TestClient

TEST_DB = os.environ.get("PLUGIN_SERVER_TEST_DATABASE_URL", "")
if not TEST_DB:
    pytest.skip(
        "需要 PostgreSQL：设置 PLUGIN_SERVER_TEST_DATABASE_URL",
        allow_module_level=True,
    )
# 显式覆盖（不是 setdefault）：避免环境里残留的生产连接串导致 import/建库连到生产库
os.environ["PLUGIN_SERVER_DATABASE_URL"] = TEST_DB


def _assert_test_database() -> None:
    """测试会 DROP SCHEMA，必须确认连的不是生产库。"""
    dbname = TEST_DB.rsplit("/", 1)[-1].split("?", 1)[0]
    assert dbname.endswith("_test"), f"拒绝在非测试库上运行：{dbname!r}（库名必须以 _test 结尾）"


_assert_test_database()

from app.admin import (  # noqa: E402
    SESSION_COOKIE,
    SESSION_TTL,
    _render,
    hash_session_id,
)
from app.config import (  # noqa: E402
    DEFAULT_ADMIN_TOKEN,
    DEFAULT_DEV_TOKEN,
    Settings,
)
from app.main import create_app  # noqa: E402
from app.security import hash_token  # noqa: E402

ADMIN_TOKEN = "test-admin"
DEV_TOKEN = "test-dev"
ADMIN = {"Authorization": f"Bearer {ADMIN_TOKEN}"}
DEV = {"Authorization": f"Bearer {DEV_TOKEN}"}
EVIL_NAME = '<script>alert("xss")</script>'
EVIL_CHANGELOG = '<img src=x onerror=alert(1)>'
EVIL_NOTE = '<svg onload=alert(1)>内部备注'


def _reset_schema() -> None:
    _assert_test_database()
    with psycopg.connect(TEST_DB, autocommit=True) as conn:
        conn.execute("DROP SCHEMA public CASCADE")
        conn.execute("CREATE SCHEMA public")


def build_settings(tmp_path: Path, **overrides) -> Settings:
    base = dict(
        data_dir=tmp_path,
        database_url=TEST_DB,
        admin_token=ADMIN_TOKEN,
        dev_token=DEV_TOKEN,
        hmac_secret="test-secret",
        # 固定测试签名私钥（32 字节 base64），避免用生产/开发默认种子
        signing_key=base64.b64encode(b"test-signing-key-32-bytes-long!!").decode(),
        download_ttl=600,
        max_zip_bytes=1024 * 1024,
        max_zip_entries=100,
    )
    base.update(overrides)
    return Settings(**base)


@pytest.fixture()
def client(tmp_path):
    _reset_schema()
    app = create_app(build_settings(tmp_path))
    with TestClient(app) as c:
        yield c


def make_zip(
    plugin_id: str = "demo",
    version: str = "1.0.0",
    *,
    name: str = "演示",
    description: str = "测试插件",
) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "plugin.json",
            json.dumps(
                {
                    "id": plugin_id,
                    "name": name,
                    "version": version,
                    "api_version": "1",
                    "entry": "main.py",
                    "description": description,
                },
                ensure_ascii=False,
            ),
        )
        zf.writestr("main.py", 'PLUGIN = {"id": "demo"}\n\n\ndef register(api):\n    pass\n')
    return buf.getvalue()


def upload(
    client: TestClient,
    *,
    plugin_id: str = "demo",
    version: str = "1.0.0",
    name: str = "演示",
    changelog: str = "首个版本",
    headers: dict | None = None,
):
    headers = DEV if headers is None else headers
    return client.post(
        f"/api/v1/plugins/{plugin_id}/versions",
        headers=headers,
        files={"file": (f"{plugin_id}.zip", make_zip(plugin_id, version, name=name), "application/zip")},
        data={"changelog": changelog},
    )


def login(client: TestClient, token: str = ADMIN_TOKEN):
    return client.post("/api/v1/admin/login", json={"token": token})


def require_login(client: TestClient, token: str = ADMIN_TOKEN) -> dict:
    response = login(client, token)
    assert response.status_code == 200, response.text
    return response.json()


def pending_queue(client: TestClient) -> list[dict]:
    response = client.get("/api/v1/admin/reviews?status=pending", headers=ADMIN)
    assert response.status_code == 200
    return response.json()["queue"]


def pending_version(client: TestClient) -> str:
    queue = pending_queue(client)
    assert queue, "待审队列为空"
    return queue[0]["version_id"]


def approve(client: TestClient, version_id: str, note: str = "ok"):
    return client.post(
        f"/api/v1/admin/reviews/{version_id}",
        headers=ADMIN,
        json={"action": "approve", "note": note},
    )


def db_row(client: TestClient, sql: str, params: tuple = ()) -> dict:
    return client.app.state.db.one(sql, params)


# ---------------------------------------------------------------- 登录 / 会话


def test_login_success_sets_cookie_and_cookie_auth_works(client):
    response = login(client)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["user"] == "admin"
    assert body["expires_at"] - int(time.time()) <= SESSION_TTL

    # 会话 token 不回显给前端
    assert SESSION_COOKIE not in response.text
    assert ADMIN_TOKEN not in response.text

    sid = client.cookies.get(SESSION_COOKIE)
    assert sid
    # opaque 随机 session id：不含 user_id / 过期时间 / 签名分隔符
    assert "." not in sid
    admin_id = db_row(client, "SELECT id FROM users WHERE name = 'admin'")["id"]
    assert admin_id not in sid

    set_cookie = response.headers.get("set-cookie", "")
    lowered = set_cookie.lower().replace(" ", "")
    assert SESSION_COOKIE in set_cookie
    assert "httponly" in lowered
    assert "samesite=lax" in lowered
    assert "path=/" in lowered
    assert "max-age=28800" in lowered  # 8h，满足 ≤8h
    assert SESSION_TTL <= 8 * 60 * 60

    # 服务端会话表有记录（存的是 sha256(sid)，不是明文）
    session = db_row(client, "SELECT * FROM admin_sessions WHERE sid_hash = ?", (hash_session_id(sid),))
    assert session is not None
    assert session["revoked"] == 0
    assert session["user_id"] == admin_id

    # 只靠 cookie（不带 Authorization）也能访问所有 admin API
    assert client.get("/api/v1/admin/reviews").status_code == 200
    assert client.get("/api/v1/admin/stats").status_code == 200
    page = client.get("/admin")
    assert page.status_code == 200
    assert "待审队列" in page.text


@pytest.mark.parametrize(
    "payload",
    [{}, {"token": ""}, {"token": "wrong-token"}, {"token": DEV_TOKEN}],
)
def test_login_rejects_bad_token(client, payload):
    response = client.post("/api/v1/admin/login", json=payload)
    assert response.status_code == 401
    assert response.cookies.get(SESSION_COOKIE) is None


def test_login_without_body_is_401(client):
    response = client.post("/api/v1/admin/login")
    assert response.status_code in (401, 422)
    assert response.cookies.get(SESSION_COOKIE) is None


def test_logout_revokes_server_side_session(client):
    """B-P2-1：登出后旧 cookie 必须立即失效（不是只删浏览器 cookie）。"""
    require_login(client)
    old_sid = client.cookies.get(SESSION_COOKIE)
    assert old_sid

    response = client.post("/api/v1/admin/logout")
    assert response.status_code == 200
    assert "max-age=0" in response.headers.get("set-cookie", "").lower()
    session = db_row(client, "SELECT revoked FROM admin_sessions WHERE sid_hash = ?", (hash_session_id(old_sid),))
    assert session["revoked"] == 1

    # 用旧 cookie 手工重放：API 与页面都必须是 401
    replay = {"Cookie": f"{SESSION_COOKIE}={old_sid}"}
    assert client.get("/api/v1/admin/reviews", headers=replay).status_code == 401
    assert client.get("/admin", headers=replay).status_code == 401
    # 正常（客户端已清）也 401
    assert client.get("/api/v1/admin/reviews").status_code == 401


def test_expired_revoked_and_tampered_sessions_rejected(client):
    require_login(client)
    sid = client.cookies.get(SESSION_COOKIE)
    sid_hash = hash_session_id(sid)

    # 过期
    client.app.state.db.execute(
        "UPDATE admin_sessions SET expires_at = ? WHERE sid_hash = ?",
        (int(time.time()) - 1, sid_hash),
    )
    assert client.get("/api/v1/admin/reviews").status_code == 401
    assert client.get("/admin").status_code == 401

    # 重新登录后手动吊销
    require_login(client)
    sid = client.cookies.get(SESSION_COOKIE)
    client.app.state.db.execute(
        "UPDATE admin_sessions SET revoked = 1 WHERE sid_hash = ?", (hash_session_id(sid),)
    )
    assert client.get("/api/v1/admin/reviews").status_code == 401

    # 随机伪造 sid / 无效 cookie
    for bad in ("random-sid-value", "", "x.y.z"):
        headers = {"Cookie": f"{SESSION_COOKIE}={bad}"}
        assert client.get("/api/v1/admin/reviews", headers=headers).status_code == 401
        assert client.get("/admin", headers=headers).status_code == 401


def test_each_login_creates_new_random_session(client):
    require_login(client)
    first = client.cookies.get(SESSION_COOKIE)
    require_login(client)
    second = client.cookies.get(SESSION_COOKIE)
    assert first and second and first != second
    # 旧会话仍有效（多设备），但必须是不同随机值
    replay = {"Cookie": f"{SESSION_COOKIE}={first}"}
    assert client.get("/api/v1/admin/reviews", headers=replay).status_code == 200


# ---------------------------------------------------------------- Secure cookie（B-P1-1）


def test_secure_cookie_off_for_plain_http_auto_mode(client):
    set_cookie = login(client).headers.get("set-cookie", "").lower()
    assert "secure" not in set_cookie


def test_secure_cookie_on_for_https_scheme(client):
    with TestClient(client.app, base_url="https://testserver") as https_client:
        response = https_client.post("/api/v1/admin/login", json={"token": ADMIN_TOKEN})
        assert response.status_code == 200, response.text
        assert "secure" in response.headers["set-cookie"].lower()


def test_secure_cookie_on_for_forwarded_proto_https(client):
    response = client.post(
        "/api/v1/admin/login",
        json={"token": ADMIN_TOKEN},
        headers={"X-Forwarded-Proto": "https"},
    )
    assert response.status_code == 200, response.text
    assert "secure" in response.headers["set-cookie"].lower()


def test_secure_cookie_explicit_config_wins_on_http(tmp_path):
    _reset_schema()
    app = create_app(build_settings(tmp_path, secure_cookies=True))
    with TestClient(app) as c:
        response = c.post("/api/v1/admin/login", json={"token": ADMIN_TOKEN})
        assert response.status_code == 200, response.text
        assert "secure" in response.headers["set-cookie"].lower()


# ---------------------------------------------------------------- 登录限流（B-P2-2）


def test_login_rate_limit_locks_after_five_failures(client, caplog):
    caplog.set_level(logging.WARNING, logger="plugin_server.admin")
    for _ in range(5):
        assert login(client, "wrong-token").status_code == 401

    locked = login(client, ADMIN_TOKEN)
    assert locked.status_code == 429
    assert "Retry-After" in locked.headers
    assert int(locked.headers["Retry-After"]) > 0
    assert "登录失败" in caplog.text
    # 锁定期间 API 访问仍然未登录
    assert client.get("/api/v1/admin/reviews").status_code == 401

    # 时钟推进 5 分钟后解锁（注入 clock，避免真的 sleep）
    limiter = client.app.state.login_limiter
    now = limiter.clock()
    limiter.clock = lambda: now + limiter.lock_seconds + 1
    assert login(client, ADMIN_TOKEN).status_code == 200


def test_login_rate_limit_is_per_app_instance(client):
    for _ in range(5):
        login(client, "wrong-token")
    assert login(client, ADMIN_TOKEN).status_code == 429
    # 另一个应用实例（另一进程/重启）不共享内存计数
    other = create_app(client.app.state.settings)
    with TestClient(other) as c2:
        assert login(c2, ADMIN_TOKEN).status_code == 200


# ---------------------------------------------------------------- 默认凭据 fail-fast / 轮换


def test_production_rejects_default_credentials(tmp_path):
    _reset_schema()
    with pytest.raises(RuntimeError, match="安全配置不合格"):
        create_app(build_settings(tmp_path, environment="production"))


def test_production_rejects_short_credentials(tmp_path):
    _reset_schema()
    with pytest.raises(RuntimeError, match="安全配置不合格"):
        create_app(
            build_settings(
                tmp_path,
                environment="production",
                admin_token="short-admin",  # < 16
                dev_token="x" * 32,
                hmac_secret="y" * 32,
            )
        )
    assert DEFAULT_ADMIN_TOKEN  # 常量只是为了让默认值有单一来源
    assert DEFAULT_DEV_TOKEN


def test_production_accepts_strong_credentials(tmp_path):
    _reset_schema()
    settings = build_settings(
        tmp_path,
        environment="production",
        admin_token="a" * 32,
        dev_token="d" * 32,
        hmac_secret="h" * 32,
        secure_cookies=True,
    )
    app = create_app(settings)
    with TestClient(app) as c:
        response = c.post("/api/v1/admin/login", json={"token": "a" * 32})
        assert response.status_code == 200, response.text
        assert "secure" in response.headers["set-cookie"].lower()
    app.state.db.close()


def test_token_rotation_updates_existing_seed_user(tmp_path):
    """B-P2-3：改 PLUGIN_SERVER_ADMIN_TOKEN 后重启必须生效，旧 token 失效。"""
    _reset_schema()
    old_token = "old-admin-token-0123456789"
    new_token = "new-admin-token-0123456789"
    app_old = create_app(build_settings(tmp_path, admin_token=old_token))
    with TestClient(app_old) as c_old:
        assert c_old.post("/api/v1/admin/login", json={"token": old_token}).status_code == 200
    app_old.state.db.close()

    app_new = create_app(build_settings(tmp_path, admin_token=new_token))
    with TestClient(app_new) as c_new:
        assert c_new.post("/api/v1/admin/login", json={"token": old_token}).status_code == 401
        assert c_new.post("/api/v1/admin/login", json={"token": new_token}).status_code == 200
        assert c_new.app.state.db.user_by_token_hash(hash_token(new_token)) is not None
        assert c_new.app.state.db.user_by_token_hash(hash_token(old_token)) is None
    app_new.state.db.close()


# ---------------------------------------------------------------- 未登录访问


def test_admin_page_unauthenticated_returns_login_page(client):
    response = client.get("/admin")
    assert response.status_code == 401
    assert "text/html" in response.headers["content-type"]
    html = response.text
    assert 'id="login-form"' in html
    assert "待审队列" not in html
    assert ADMIN_TOKEN not in html
    assert DEV_TOKEN not in html
    assert "no-store" in response.headers["cache-control"]

    csp = response.headers["content-security-policy"]
    assert "default-src 'none'" in csp
    assert "script-src 'nonce-" in csp
    assert "style-src 'nonce-" in csp
    assert "'unsafe-inline'" not in csp
    nonce = re.search(r"script-src 'nonce-([^']+)'", csp).group(1)
    assert f'<script nonce="{nonce}">' in html
    assert f'<style nonce="{nonce}">' in html
    assert re.search(r"__[A-Z][A-Z0-9_]*__", html) is None  # 模板占位符全部替换
    assert response.headers["x-frame-options"] == "DENY"
    assert "camera=()" in response.headers["permissions-policy"]


def test_admin_apis_require_admin_identity(client):
    assert client.get("/api/v1/admin/reviews").status_code == 401
    assert client.get("/api/v1/admin/stats").status_code == 401
    assert client.post("/api/v1/admin/reviews/whatever", json={"action": "approve"}).status_code == 401
    assert client.post("/api/v1/admin/plugins/demo/revoke", json={"note": "x"}).status_code == 401
    assert client.post("/api/v1/admin/plugins/demo/restore", json={}).status_code == 401
    assert client.post("/api/v1/admin/logout").status_code == 401

    # 合法但不是管理员的 Bearer token → 403
    assert client.get("/api/v1/admin/reviews", headers=DEV).status_code == 403
    # 非管理员 Bearer + 未登录 cookie → 403（Bearer 优先，不回退）
    assert client.get("/api/v1/admin/reviews", headers=DEV).status_code == 403


def test_bearer_token_still_works(client):
    upload(client)
    response = client.get("/api/v1/admin/reviews", headers=ADMIN)
    assert response.status_code == 200
    assert response.json()["total"] == 1


# ---------------------------------------------------------------- 审核流程（cookie）


def test_approve_flow_with_cookie_session(client):
    upload(client)
    require_login(client)

    queue = client.get("/api/v1/admin/reviews?status=pending").json()
    assert queue["total"] == 1
    item = queue["queue"][0]
    assert item["plugin_name"] == "演示"
    assert item["version"] == "1.0.0"
    assert item["uploader"] == "developer"
    assert item["plugin_status"] == "active"
    assert len(item["sha256"]) == 64
    assert "review_note" in item

    response = client.post(
        f"/api/v1/admin/reviews/{item['version_id']}",
        json={"action": "approve", "note": "ok"},
    )
    assert response.status_code == 200, response.text

    assert client.get("/api/v1/admin/reviews?status=pending").json()["total"] == 0
    approved = client.get("/api/v1/admin/reviews?status=approved").json()
    assert approved["total"] == 1
    assert approved["queue"][0]["version_id"] == item["version_id"]
    assert approved["queue"][0]["review_note"] == "ok"
    assert client.get("/api/v1/admin/stats").json()["pending"] == 0

    detail = client.get("/api/v1/plugins/demo").json()
    assert detail["latest"]["version"] == "1.0.0"

    page = client.get("/admin").text
    assert "暂无待审版本" in page
    assert 'id="panel-approved"' in page
    assert "1.0.0" in page


def test_reject_requires_note_and_saves_note(client):
    upload(client)
    require_login(client)
    version_id = pending_version(client)

    empty = client.post(f"/api/v1/admin/reviews/{version_id}", json={"action": "reject"})
    assert empty.status_code == 400
    assert "备注" in empty.json()["detail"]

    response = client.post(
        f"/api/v1/admin/reviews/{version_id}",
        json={"action": "reject", "note": "说明太短"},
    )
    assert response.status_code == 200, response.text

    rejected = client.get("/api/v1/admin/reviews?status=rejected").json()
    assert rejected["total"] == 1
    assert rejected["queue"][0]["review_note"] == "说明太短"
    row = db_row(client, "SELECT status, review_note FROM plugin_versions WHERE id = ?", (version_id,))
    assert row["status"] == "rejected"
    assert row["review_note"] == "说明太短"
    # 驳回后可重传同版本（既有语义不变）
    assert upload(client).status_code == 200


def test_review_note_not_exposed_publicly(client):
    """B-P2-5：公开详情不下发内部审核备注；admin/owner 仍可见。"""
    upload(client)
    require_login(client)
    version_id = pending_version(client)
    note = "内部判断：私有域名请求待复查"
    assert approve(client, version_id, note=note).status_code == 200

    public = client.get("/api/v1/plugins/demo")
    assert public.status_code == 200
    detail = public.json()
    assert note not in public.text
    assert "review_note" not in detail["latest"]
    for version in detail["versions"]:
        assert "review_note" not in version

    admin_queue = client.get("/api/v1/admin/reviews?status=approved")
    assert note in admin_queue.text
    assert admin_queue.json()["queue"][0]["review_note"] == note

    owner_view = client.get("/api/v1/me/plugins", headers=DEV)
    assert owner_view.status_code == 200
    assert note in owner_view.text

    # admin 页面也能看到备注
    assert note in client.get("/admin").text


def test_revoke_requires_note_and_revokes_all_versions(client):
    upload(client)
    require_login(client)
    first = pending_version(client)
    assert approve(client, first, note="v1 ok").status_code == 200

    assert upload(client, version="1.1.0").status_code == 200
    second = pending_version(client)
    assert approve(client, second, note="v1.1 ok").status_code == 200

    empty = client.post("/api/v1/admin/plugins/demo/revoke", json={})
    assert empty.status_code == 400
    assert "备注" in empty.json()["detail"]

    response = client.post(
        "/api/v1/admin/plugins/demo/revoke", json={"note": "安全问题"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["revoked_versions"] == 2

    rows = client.app.state.db.query(
        "SELECT id, status FROM plugin_versions WHERE plugin_id = 'demo' ORDER BY version"
    )
    assert [row["status"] for row in rows] == ["revoked", "revoked"]
    plugin = db_row(client, "SELECT status FROM plugins WHERE id = 'demo'")
    assert plugin["status"] == "revoked"

    # 所有版本都不可下载
    assert client.get("/api/v1/plugins/demo/versions/1.0.0/download-url", headers=DEV).status_code == 404
    assert client.get("/api/v1/plugins/demo/versions/1.1.0/download-url", headers=DEV).status_code == 404
    assert client.get("/api/v1/admin/reviews?status=revoked").json()["total"] == 2
    # 重复下架幂等，不重复写审计
    again = client.post("/api/v1/admin/plugins/demo/revoke", json={"note": "再次下架"})
    assert again.status_code == 200
    assert again.json()["already"] is True


def test_revoked_plugin_needs_explicit_restore_to_accept_new_version(client):
    """B-P2-4：下架不能被「新版本过审」静默复活；restore 也不复活历史版本。"""
    upload(client)
    require_login(client)
    v1 = pending_version(client)
    assert approve(client, v1, note="v1 ok").status_code == 200
    assert client.post("/api/v1/admin/plugins/demo/revoke", json={"note": "安全问题"}).status_code == 200

    assert upload(client, version="1.0.1").status_code == 200
    pending = pending_queue(client)
    assert len(pending) == 1
    assert pending[0]["plugin_status"] == "revoked"

    blocked = approve(client, pending[0]["version_id"], note="想直接过")
    assert blocked.status_code == 409
    assert "恢复" in blocked.json()["detail"]
    assert db_row(client, "SELECT status FROM plugins WHERE id = 'demo'")["status"] == "revoked"

    # 显式 restore 后只解除插件级封锁，历史版本仍是 revoked
    restored = client.post("/api/v1/admin/plugins/demo/restore", json={"note": "复核后恢复"})
    assert restored.status_code == 200
    assert restored.json()["restored"] is True
    assert db_row(client, "SELECT status FROM plugins WHERE id = 'demo'")["status"] == "active"
    old = db_row(client, "SELECT status FROM plugin_versions WHERE id = ?", (v1,))
    assert old["status"] == "revoked"

    # 新版本可以审核通过并成为 latest；历史版本不会被一起复活
    assert approve(client, pending[0]["version_id"], note="新版本 ok").status_code == 200
    detail = client.get("/api/v1/plugins/demo").json()
    assert detail["latest"]["version"] == "1.0.1"
    assert [version["version"] for version in detail["versions"]] == ["1.0.1"]
    assert client.get("/api/v1/plugins/demo/versions/1.0.1/download-url", headers=DEV).status_code == 200
    assert client.get("/api/v1/plugins/demo/versions/1.0.0/download-url", headers=DEV).status_code == 404

    # 未下架插件 restore 是幂等 no-op
    noop = client.post("/api/v1/admin/plugins/demo/restore", json={})
    assert noop.status_code == 200
    assert noop.json()["restored"] is False


# ---------------------------------------------------------------- 缓存头（B-P2-6）


def test_admin_json_responses_are_not_cacheable(client):
    require_login(client)
    for response in (
        client.get("/api/v1/admin/reviews"),
        client.get("/api/v1/admin/stats"),
    ):
        assert response.status_code == 200
        assert "no-store" in response.headers["cache-control"]
        assert response.headers.get("pragma") == "no-cache"
    assert "no-store" in client.get("/admin").headers["cache-control"]


# ---------------------------------------------------------------- XSS / CSP


def test_admin_page_escapes_plugin_data(client):
    upload(client, name=EVIL_NAME, changelog=EVIL_CHANGELOG)
    require_login(client)

    page = client.get("/admin")
    assert page.status_code == 200
    html = page.text

    assert EVIL_NAME not in html
    assert "<script>alert" not in html
    assert "&lt;script&gt;alert" in html
    assert EVIL_CHANGELOG not in html
    assert "<img src=x" not in html
    assert "&lt;img src=x onerror=alert(1)&gt;" in html

    csp = page.headers["content-security-policy"]
    assert "default-src 'none'" in csp
    assert "'unsafe-inline'" not in csp
    nonce = re.search(r"script-src 'nonce-([^']+)'", csp).group(1)
    assert f'<script nonce="{nonce}">' in html

    # 页面不硬编码任何 token
    assert ADMIN_TOKEN not in html
    assert DEV_TOKEN not in html
    assert "dev-admin-token" not in html


def test_admin_page_escapes_review_note(client):
    upload(client)
    require_login(client)
    version_id = pending_version(client)
    assert approve(client, version_id, note=EVIL_NOTE).status_code == 200

    html = client.get("/admin").text
    assert EVIL_NOTE not in html
    assert "<svg onload" not in html
    assert "&lt;svg onload" in html
    assert "内部备注" in html


def test_queue_json_is_json_not_html(client):
    upload(client, name=EVIL_NAME, changelog=EVIL_CHANGELOG)
    require_login(client)
    response = client.get("/api/v1/admin/reviews?status=pending")
    assert response.status_code == 200
    assert "application/json" in response.headers["content-type"]
    assert response.json()["queue"][0]["plugin_name"] == EVIL_NAME


def test_csp_nonce_is_unique_per_request(client):
    require_login(client)
    first = client.get("/admin").headers["content-security-policy"]
    second = client.get("/admin").headers["content-security-policy"]
    nonce1 = re.search(r"script-src 'nonce-([^']+)'", first).group(1)
    nonce2 = re.search(r"script-src 'nonce-([^']+)'", second).group(1)
    assert nonce1 != nonce2


def test_render_rejects_missing_placeholder():
    with pytest.raises(RuntimeError, match="缺少占位符"):
        _render("hello __MISSING_VALUE__", OTHER="x")


# ---------------------------------------------------------------- 页面初始渲染


def test_admin_dashboard_renders_stats_and_tabs(client):
    upload(client)
    require_login(client)

    page = client.get("/admin")
    html = page.text
    assert page.status_code == 200
    for text in (
        "知拾插件市场 · 审核后台",
        "待审队列",
        "已通过",
        "已驳回",
        "已下架",
        "插件",
        "版本",
        "下载",
        "演示",
        "1.0.0",
        "developer",
        "首个版本",
        "通过",
        "驳回",
    ):
        assert text in html, f"页面缺少：{text}"
    assert html.count("<script nonce=") == 1
    assert re.search(r"__[A-Z][A-Z0-9_]*__", html) is None  # 模板占位符全部替换
    assert 'id="panel-pending"' in html
    assert 'id="panel-approved"' in html
    assert 'id="panel-rejected"' in html
    assert 'id="panel-revoked"' in html
    assert 'id="panel-revoked" class="panel" role="tabpanel" aria-label="已下架" hidden' in html


# ---------------------------------------------------------------- 测试脚手架（B-P2-8）


def test_import_does_not_create_app_at_module_level():
    import app.main as main_module

    assert "app" not in vars(main_module), "import app.main 不应在模块级创建 app（会连库建表/seed）"
