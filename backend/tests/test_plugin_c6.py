"""P5-C6：插件自定义 UI（sandbox iframe + 短期资源 token）后端测试。

覆盖四层：

1. **bundle 路径 / token 原语**（``plugins/c6.py``）：小写 ASCII 相对路径白名单、
   拒绝 ``..``/绝对路径/反斜杠/URL/大小写别名/非 NFC；token 签名、过期、跨插件、
   跨路径前缀、篡改全部拒绝，且错误文案不回显 token。
2. **C2 页面声明**（``plugins/pages.py`` / ``plugins/api.py``）：``{"type":"c6"}``
   校验、height 范围、单页 1 个、``ui_c6`` 权限、信任门降级 + warning。
3. **registry**：bundle 文件缺失只降级该页面、不可信插件 C6 页面注册期丢弃、
   读路径再过滤一次、status 的 ``c6`` 可用性字段。
4. **HTTP 端点**（``api/plugin_ui.py`` + ``main.py`` 中间件）：c6.index 签发
   短期 token、静态服务的 CSP/nosniff/MIME/路径穿越/符号链接、sandbox iframe
   无 Cookie 也能取静态资源、无/坏 token 一律 403、POST 与其它 ``/api/v1``
   仍要求会话。
"""

from __future__ import annotations

import os
import pathlib
import shutil
import subprocess
import time
import uuid
from contextlib import contextmanager

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.plugin_ui import router as plugin_ui_router
from src.core.database import SessionLocal, init_db
from src.core.errors import AppError
from src.models import AuthSession, AuthUser
from src.plugins import c6, external
from src.plugins.api import ALL_PERMISSIONS, UI_C6_PERMISSION, PluginAPI
from src.plugins.pages import build_page, count_c6_nodes
from src.plugins.registry import plugin_registry
from src.services import auth as auth_service

_DEMO_SRC = pathlib.Path(__file__).resolve().parent.parent / "tests_plugins" / "c6-demo"
_PLUGIN_ID = "c6-demo"
_INVALID_TOKEN_CODE = "PLUGIN_C6_TOKEN_INVALID"


# ---------------------------------------------------------------- 夹具 / 工具


@contextmanager
def _demo_installed(monkeypatch, *, trust: str = "verified", remove_bundle: bool = False):
    """把 c6-demo 拷进临时 storage 并 reload；结束删掉再 reload（不影响其它测试）。

    ``trust`` 决定外部插件信任依据（verified 保留 C6 页面；explicit 触发降级）。
    额外造一个 ``data/`` 插件数据目录（含 secret.json / index.js），供 P2-1 的
    「C6 不得读插件 data/」端到端回归使用（真实插件在运行期也会有 data/）。
    """
    monkeypatch.setattr(external, "trust_of", lambda _pkg: (True, trust))
    target = external.plugins_root() / _PLUGIN_ID
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(_DEMO_SRC, target)
    if remove_bundle:
        (target / "ui" / "index.html").unlink()
    data_dir = target / "data"
    data_dir.mkdir(exist_ok=True)
    (data_dir / "secret.json").write_text(
        '{"password": "do-not-serve"}', encoding="utf-8"
    )
    (data_dir / "index.js").write_text("window.DATA_LEAK = true", encoding="utf-8")
    plugin_registry.reload()
    try:
        yield target
    finally:
        shutil.rmtree(target, ignore_errors=True)
        plugin_registry.reload()


@pytest.fixture()
def c6_plugin(monkeypatch):
    with _demo_installed(monkeypatch) as target:
        yield target


def _client(cookie: str | None = None) -> TestClient:
    """只挂 plugin_ui router（不依赖 main.py 会话中间件），验证端点自身行为。"""
    app = FastAPI()
    app.include_router(plugin_ui_router)
    if cookie:
        return TestClient(app, cookies={auth_service.SESSION_COOKIE: cookie})
    return TestClient(app)


def _create_local_session() -> str:
    """建一个真实本地登录会话（AuthSession 行），返回 Cookie 原始 token。"""
    init_db()
    db = SessionLocal()
    try:
        user = auth_service.create_user(
            db, f"c6-{uuid.uuid4().hex[:10]}", "pw-123456"
        )
        return auth_service.create_session(db, user)
    finally:
        db.close()


def _delete_local_session(token: str) -> None:
    db = SessionLocal()
    try:
        session = db.get(AuthSession, auth_service._token_hash(token))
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


@pytest.fixture()
def c6_session():
    """真实本地登录会话；index 签发 RPC token 需要它（P1-3 会话绑定）。"""
    token = _create_local_session()
    try:
        yield token
    finally:
        _delete_local_session(token)


def _api(*permissions: str, c6_trusted: bool = True) -> PluginAPI:
    return PluginAPI("demo", permissions=list(permissions), c6_trusted=c6_trusted)


def _c6_page(bundle: str = "ui/index.html", **extra) -> dict:
    node = {"type": "c6", "bundle": bundle}
    node.update(extra)
    return {"type": "grid", "columns": 1, "children": [{"type": "text", "text": "说明"}, node]}


def _assert_token_denied(exc_info) -> None:
    exc: AppError = exc_info.value
    assert exc.status_code == 403
    assert exc.code == _INVALID_TOKEN_CODE


# ---------------------------------------------------------------- bundle 路径


@pytest.mark.parametrize(
    "bundle",
    [
        "ui/index.html",
        "ui/sub/index.html",
        "ui/app-1.2.html",
        "bundle-2/screen.html",
    ],
)
def test_bundle_accepts_plugin_relative_html(bundle):
    assert c6.normalize_bundle_path(bundle) == bundle


@pytest.mark.parametrize(
    "bundle, keyword",
    [
        ("../index.html", ".."),
        ("ui/../../index.html", ".."),
        ("./index.html", "路径"),
        # 根目录入口在 v1 明确禁止：token 会授权整个插件目录（P2-1）
        ("index.html", "子目录"),
        ("root.html", "子目录"),
        ("/etc/index.html", "绝对路径"),
        ("//evil.example/index.html", "相对路径"),
        ("https://evil.example/index.html", "路径"),
        ("ui\\index.html", "反斜杠"),
        ("C:/ui/index.html", "冒号"),
        ("ui/index.html?x=1", "查询串"),
        ("ui/index.html#x", "片段"),
        ("ui/%2e%2e/index.html", "URL 编码"),
        ("UI/index.html", "小写"),
        ("ui/Index.html", "小写"),
        ("ui/index.html ", "空白"),
        ("ui/ind ex.html", "空白"),
        ("ui/.hidden.html", "小写"),
        ("data/index.html", "保留目录"),
        # Windows 尾点/尾空格别名（P2-1）：`data.` 在 Win32 上就是 `data`
        ("data./index.html", "别名"),
        ("data../index.html", "别名"),
        ("ui./index.html", "别名"),
        ("ui/index.html.", "别名"),
        ("con/index.html", "保留设备名"),
        ("ui/nul.html", "保留设备名"),
        ("ui/index.htm", ".html"),
        ("ui/index.txt", ".html"),
        ("ui/index.html\x00", "控制字符"),
        ("ui/é.html", "ASCII"),
        ("ui/\u202eindex.html", "ASCII"),
        ("", "不能为空"),
        (None, "字符串"),
        (123, "字符串"),
        ("ui/" + "a" * 300 + ".html", "上限"),
    ],
)
def test_bundle_rejects_unsafe_paths(bundle, keyword):
    with pytest.raises(AppError) as exc_info:
        c6.normalize_bundle_path(bundle)
    assert exc_info.value.code == "PLUGIN_C6_BUNDLE_INVALID"
    assert keyword in exc_info.value.message


def test_bundle_must_be_in_subdirectory():
    """根目录入口会让 token 前缀为空、等于授权整个插件目录（P2-1 收口）。"""
    with pytest.raises(AppError) as exc_info:
        c6.normalize_bundle_path("index.html")
    assert "子目录" in exc_info.value.message
    with pytest.raises(AppError):
        c6.issue_token(_PLUGIN_ID, "index.html")
    with pytest.raises(AppError):
        build_page("demo", "demo", _c6_page(bundle="index.html"))


def test_static_path_allows_assets_but_rejects_reserved_root_files():
    assert c6.normalize_static_path("ui/app.js") == "ui/app.js"
    assert c6.normalize_static_path("ui/icon.svg") == "ui/icon.svg"
    # 插件根部保留文件/目录：即使 bundle 在根目录也不服务
    assert c6.normalize_static_path("plugin.json") is None
    assert c6.normalize_static_path("config.json") is None
    assert c6.normalize_static_path("data/words.json") is None
    assert c6.normalize_static_path("../plugin.json") is None
    assert c6.normalize_static_path("/etc/passwd") is None


@pytest.mark.parametrize(
    "path",
    [
        # Windows 尾点/尾空格别名：Win32 会先把段尾的 . / 空格去掉再访问文件系统
        "data./words.json",
        "data../words.json",
        "ui./style.css",
        "ui/style.css.",
        "ui/style.css ",
        "config.json.",
        "plugin.json.",
        "/data./words.json",
        "ui/index.html.",
        # Windows 保留设备名
        "con/words.json",
        "ui/con.json",
        "ui/nul.js",
        "ui/aux.html",
        "ui/com1.css",
        "ui/lpt9.png",
        # 其它别名/特殊路径
        "ui/..\\..\\config.json",
        "ui/CON.json",
        "ui/~1.json",
    ],
)
def test_static_path_rejects_windows_aliases(path):
    assert c6.normalize_static_path(path) is None


def test_mime_whitelist_is_exactly_six_types():
    for name in ("a.html", "a.js", "a.css", "a.svg", "a.png", "a.json"):
        assert c6.mime_type_for(name)
    for name in ("a.py", "a.pyc", "a.txt", "a.wasm", "a", "a.php"):
        assert c6.mime_type_for(name) is None


# ---------------------------------------------------------------- token 原语


def test_issue_and_verify_token_binds_plugin_and_directory_prefix():
    token, expires_at = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    assert expires_at - int(time.time()) <= c6.MAX_TOKEN_TTL_SECONDS
    payload = c6.verify_token(token, _PLUGIN_ID, "ui/index.html")
    assert payload["v"] == 1
    assert payload["p"] == _PLUGIN_ID
    assert payload["d"] == "ui"
    # bundle 目录下的子资源都放行（相对子资源会继承路径段里的 token）
    assert c6.verify_token(token, _PLUGIN_ID, "ui/app.js")["p"] == _PLUGIN_ID
    # token 授权之外的前缀一律拒绝（跨路径）
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(token, _PLUGIN_ID, "other/app.js")
    _assert_token_denied(exc_info)


def test_token_ttl_is_clamped_to_max():
    token, expires_at = c6.issue_token(_PLUGIN_ID, "ui/index.html", ttl=99_999)
    assert expires_at - int(time.time()) <= c6.MAX_TOKEN_TTL_SECONDS


def test_token_rejects_tampering_and_does_not_echo_token():
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    tampered = token[:-1] + ("A" if token[-1] != "A" else "B")
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(tampered, _PLUGIN_ID, "ui/index.html")
    _assert_token_denied(exc_info)
    # 错误文案不能回显 token（可能拿到的是别人的 token，不能写日志/回显）
    assert token not in exc_info.value.message


@pytest.mark.parametrize(
    "token",
    ["", "not-a-token", "a.b", "a.b.c", "A" * 5000, "abc.def", None, 123],
)
def test_token_rejects_garbage(token):
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(token, _PLUGIN_ID, "ui/index.html")
    _assert_token_denied(exc_info)


def test_token_rejects_expired_and_future_expiry():
    token, expires_at = c6.issue_token(_PLUGIN_ID, "ui/index.html", ttl=60, now=1_000)
    assert expires_at == 1_060
    assert c6.verify_token(token, _PLUGIN_ID, "ui/index.html", now=1_059)["e"] == 1_060
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(token, _PLUGIN_ID, "ui/index.html", now=1_060)
    _assert_token_denied(exc_info)


def test_token_rejects_cross_plugin():
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(token, "page-demo", "ui/index.html")
    _assert_token_denied(exc_info)


def test_token_invalidated_when_process_secret_rotates(monkeypatch):
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    monkeypatch.setattr(c6, "_SECRET", b"x" * 32)
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(token, _PLUGIN_ID, "ui/index.html")
    _assert_token_denied(exc_info)


def test_subdirectory_token_does_not_authorize_other_dirs():
    token, _payload = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    assert c6.verify_token(token, _PLUGIN_ID, "ui/app.js")["d"] == "ui"
    # 根目录入口已禁止，空前缀 token 不存在；旧/伪造的 d="" token 也必须被拒
    import hashlib
    import hmac
    import json

    body = json.dumps(
        {"v": 1, "p": _PLUGIN_ID, "d": "", "e": int(time.time()) + 60},
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    root_token = (
        c6._b64encode(body)
        + "."
        + c6._b64encode(hmac.new(c6._SECRET, body, hashlib.sha256).digest())
    )
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(root_token, _PLUGIN_ID, "ui/app.js")
    _assert_token_denied(exc_info)


def test_verify_token_normalizes_path_before_prefix_check():
    """P3-1：verify_token 自己拒绝尾点别名/穿越，不依赖调用方先 normalize。"""
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    for bad in (
        "data./../config.json",
        "ui/../plugin.json",
        "ui/./app.js",
        "ui/index.html.",
        "ui//app.js",
        "ui/app.js ",
    ):
        with pytest.raises(AppError) as exc_info:
            c6.verify_token(token, _PLUGIN_ID, bad)
        _assert_token_denied(exc_info)


def test_forged_token_with_alias_prefix_rejected():
    """token 里的 d 前缀也要过路径规范化（旧/伪造的 ``ui.`` 前缀不能被接受）。"""
    import hashlib
    import hmac
    import json

    body = json.dumps(
        {"v": 1, "p": _PLUGIN_ID, "d": "ui.", "e": int(time.time()) + 60},
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    token = (
        c6._b64encode(body)
        + "."
        + c6._b64encode(hmac.new(c6._SECRET, body, hashlib.sha256).digest())
    )
    with pytest.raises(AppError) as exc_info:
        c6.verify_token(token, _PLUGIN_ID, "ui/app.js")
    _assert_token_denied(exc_info)


def test_build_static_url_puts_token_in_path_segment():
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    url = c6.build_static_url(_PLUGIN_ID, token, "ui/index.html")
    assert url.startswith(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/")
    assert f"/{token}/ui/index.html" in url


def test_c6_token_is_redacted_from_access_logs():
    """token 在 URL 路径段里，访问日志不能出现它（启动时装过滤器）。"""
    import logging

    from src.main import _C6TokenRedactFilter, _redact_c6_token_url

    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    url = c6.build_static_url(_PLUGIN_ID, token, "ui/index.html")
    redacted = _redact_c6_token_url(f'GET {url} HTTP/1.1')
    assert token not in redacted
    assert f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/<redacted>/ui/index.html" in redacted
    # 非 C6 路径原样保留
    assert _redact_c6_token_url("/api/v1/plugins-ui/pages") == "/api/v1/plugins-ui/pages"

    record = logging.LogRecord(
        "uvicorn.access",
        logging.INFO,
        "",
        0,
        '%s - "%s %s HTTP/%s" %d',
        ("1.2.3.4", "GET", url, "1.1", 200),
        None,
    )
    assert _C6TokenRedactFilter().filter(record) is True
    assert token not in str(record.args)


# ---------------------------------------------------------------- 页面声明


def test_c6_page_is_accepted_and_normalized():
    api = _api("ui_page", "ui_c6")
    api.page("demo", _c6_page(title="  C6 演示  ", height=640), title="C6")
    page = api.pages[0]
    node = page["layout"]["children"][1]
    assert node == {
        "type": "c6",
        "bundle": "ui/index.html",
        "title": "C6 演示",
        "height": 640,
    }
    assert count_c6_nodes(page["layout"]) == 1


def test_c6_page_height_defaults_to_480():
    node = build_page("demo", "demo", _c6_page())["layout"]["children"][1]
    assert node["height"] == c6.DEFAULT_HEIGHT


@pytest.mark.parametrize("height", [0, 119, 2001, 480.0, "480", True, None])
def test_c6_page_rejects_invalid_height(height):
    with pytest.raises(AppError) as exc_info:
        build_page("demo", "demo", _c6_page(height=height))
    assert exc_info.value.code == "PLUGIN_PAGE_INVALID"
    assert "height" in exc_info.value.message


def test_c6_page_rejects_unknown_props_and_long_title():
    with pytest.raises(AppError) as exc_info:
        build_page("demo", "demo", _c6_page(src="x"))
    assert "不支持属性" in exc_info.value.message
    with pytest.raises(AppError) as exc_info:
        build_page("demo", "demo", _c6_page(title="t" * (c6.MAX_TITLE_CHARS + 1)))
    assert "上限" in exc_info.value.message


def test_c6_page_allows_at_most_one_per_page():
    two = {
        "type": "grid",
        "columns": 1,
        "children": [
            {"type": "c6", "bundle": "ui/index.html"},
            {"type": "c6", "bundle": "ui/index.html"},
        ],
    }
    with pytest.raises(AppError) as exc_info:
        build_page("demo", "demo", two)
    assert "最多 1 个 C6 组件" in exc_info.value.message


def test_c6_page_requires_permission():
    with pytest.raises(AppError) as exc_info:
        _api("ui_page").page("demo", _c6_page())
    assert exc_info.value.code == "PLUGIN_PERMISSION_DENIED"
    assert UI_C6_PERMISSION in str(exc_info.value.message)


def test_c6_page_trust_gate_drops_page_with_warning():
    api = _api("ui_page", "ui_c6", c6_trusted=False)
    api.page("demo", _c6_page())
    assert api.pages == []
    assert api.c6_warnings
    assert "信任级别不足" in api.c6_warnings[0]


def test_ui_c6_is_in_all_permissions():
    assert UI_C6_PERMISSION in ALL_PERMISSIONS


# ---------------------------------------------------------------- registry 集成


def test_demo_plugin_loads_and_exposes_c6_page(c6_plugin):
    item = {row["plugin_id"]: row for row in plugin_registry.status()["external"]}[_PLUGIN_ID]
    assert item["state"] == "ready"
    assert item["c6"] is True
    assert [page["name"] for page in item["pages"]] == ["demo", "fallback"]
    entry = plugin_registry.page_entry(_PLUGIN_ID, "demo")
    assert entry is not None
    node = entry["layout"]
    assert node["type"] == "c6"
    assert node["bundle"] == "ui/index.html"
    assert node["height"] == 420
    # C6 端点入口信息只能取到真实存在的 bundle
    assert plugin_registry.c6_page_entry(_PLUGIN_ID, "demo")["bundle"] == "ui/index.html"
    assert plugin_registry.c6_static_allowed(_PLUGIN_ID) is True


def test_untrusted_plugin_c6_page_dropped_at_registration(monkeypatch):
    with _demo_installed(monkeypatch, trust="explicit"):
        item = {
            row["plugin_id"]: row for row in plugin_registry.status()["external"]
        }[_PLUGIN_ID]
        assert item["state"] == "ready"
        assert item["c6"] is False
        # demo 页被丢弃，普通 C2 页面 fallback 仍可用
        assert [page["name"] for page in item["pages"]] == ["fallback"]
        assert plugin_registry.page_entry(_PLUGIN_ID, "demo") is None
        errors = " ".join(
            str(row.get("error") or "")
            for row in plugin_registry.status()["errors"]
            if row.get("plugin_id") == _PLUGIN_ID
        )
        assert "C6" in errors and "信任级别不足" in errors
        # 没有页面入口 → 端点也不可用
        assert plugin_registry.c6_page_entry(_PLUGIN_ID, "demo") is None
        assert plugin_registry.c6_static_allowed(_PLUGIN_ID) is False


def test_missing_bundle_degrades_only_that_page(monkeypatch):
    with _demo_installed(monkeypatch, remove_bundle=True):
        item = {
            row["plugin_id"]: row for row in plugin_registry.status()["external"]
        }[_PLUGIN_ID]
        assert item["state"] == "ready"
        assert item["c6"] is False
        assert [page["name"] for page in item["pages"]] == ["fallback"]
        errors = " ".join(
            str(row.get("error") or "")
            for row in plugin_registry.status()["errors"]
            if row.get("plugin_id") == _PLUGIN_ID
        )
        assert "C6 bundle 不存在" in errors


def test_bundle_deleted_after_load_is_filtered_with_dedup_warning(c6_plugin):
    bundle = c6_plugin / "ui" / "index.html"
    bundle.unlink()
    plugin_registry._page_source_warnings = set()
    try:
        first = plugin_registry.page_entry(_PLUGIN_ID, "demo")
        assert first is None
        errors_first = [
            row for row in plugin_registry.status()["errors"] if row.get("plugin_id") == _PLUGIN_ID
        ]
        # 再读一次不应重复刷 warning（去重）
        assert plugin_registry.page_entry(_PLUGIN_ID, "demo") is None
        errors_second = [
            row for row in plugin_registry.status()["errors"] if row.get("plugin_id") == _PLUGIN_ID
        ]
        assert len(errors_first) == len(errors_second)
        assert any("已在读路径降级" in str(row.get("error") or "") for row in errors_first)
    finally:
        plugin_registry._page_source_warnings = set()


def test_c6_page_entries_visible_through_plugin_ui_pages(c6_plugin):
    client = _client()
    response = client.get("/api/v1/plugins-ui/pages")
    assert response.status_code == 200
    page = next(
        item
        for item in response.json()["pages"]
        if item["plugin_id"] == _PLUGIN_ID and item["name"] == "demo"
    )
    assert page["title"] == "C6 演示"

    response = client.get(f"/api/v1/plugins-ui/pages/{_PLUGIN_ID}/demo")
    assert response.status_code == 200
    assert response.json()["layout"]["type"] == "c6"


# ---------------------------------------------------------------- c6.index 端点


def test_c6_index_requires_login_session(c6_plugin):
    """P1-3：没有本地登录会话时不能签发任何 token。"""
    response = _client().post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo")
    assert response.status_code == 401
    assert "token" not in response.json()


def test_c6_index_issues_short_lived_token(c6_plugin, c6_session):
    client = _client(c6_session)
    response = client.post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["plugin_id"] == _PLUGIN_ID
    assert payload["page"] == "demo"
    assert payload["bundle"] == "ui/index.html"
    assert payload["height"] == 420
    assert payload["url"].startswith(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/")
    assert payload["url"].endswith("/ui/index.html")
    assert payload["token"] in payload["url"]
    assert 0 < payload["expires_at"] - int(time.time()) <= c6.MAX_TOKEN_TTL_SECONDS
    # RPC token：绑定 plugin/page/sid/bundle + 会话 hash + 当前账号 key
    assert payload["rpc_token"] and payload["rpc_token"] not in payload["url"]
    assert c6.is_valid_rpc_sid(payload["sid"])
    claims = c6.verify_rpc_token(payload["rpc_token"])
    assert claims["p"] == _PLUGIN_ID and claims["g"] == "demo"
    assert claims["s"] == payload["sid"] and claims["d"] == "ui"
    assert claims["h"] == auth_service._token_hash(c6_session)
    from src.core.database import current_user_key

    assert claims["u"] == (current_user_key() or "")
    # token 不能被中间缓存保存
    assert response.headers["cache-control"] == "no-store"


def test_c6_index_reuses_sid_only_for_same_session(c6_plugin, c6_session):
    client = _client(c6_session)
    first = client.post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo").json()
    again = client.post(
        f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo&sid={first['sid']}"
    ).json()
    assert again["sid"] == first["sid"]
    # 另一个登录会话不能复用这个 sid（否则换 sid 可绕限流桶）
    other = _create_local_session()
    try:
        foreign = _client(other).post(
            f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo&sid={first['sid']}"
        ).json()
        assert foreign["sid"] != first["sid"]
        assert c6.is_valid_rpc_sid(foreign["sid"])
    finally:
        _delete_local_session(other)


def test_static_endpoint_is_get_only(c6_plugin):
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    url = c6.build_static_url(_PLUGIN_ID, token, "ui/index.html")
    assert client.post(url).status_code == 405
    assert client.put(url).status_code == 405


def test_c6_index_404_for_unknown_or_c2_only_page(c6_plugin, c6_session):
    client = _client(c6_session)
    assert (
        client.post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=nope").status_code == 404
    )
    # fallback 是普通 C2 页面，没有 C6 bundle
    assert (
        client.post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=fallback").status_code
        == 404
    )
    assert client.post("/api/v1/plugins-ui/c6/no-such-plugin/index?page=demo").status_code == 404


# ---------------------------------------------------------------- 静态服务


def _served(client: TestClient, token: str, rel_path: str):
    return client.get(c6.build_static_url(_PLUGIN_ID, token, rel_path))


def test_static_serves_html_with_strict_headers(c6_plugin):
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    response = _served(client, token, "ui/index.html")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/html")
    assert "C6 演示" in response.text
    # 严格 CSP：默认全禁 + 脚本允许 inline/同源 + iframe 只能连宿主同源（C6 SDK RPC）
    csp = response.headers["content-security-policy"]
    assert "sandbox allow-scripts" in csp
    assert "default-src 'none'" in csp
    assert "script-src 'unsafe-inline'" in csp
    assert "connect-src 'self'" in csp
    assert "connect-src 'none'" not in csp
    assert "object-src 'none'" in csp
    assert "base-uri 'none'" in csp
    assert "form-action 'none'" in csp
    assert "http://testserver" in csp  # 显式同源，sandbox 下 'self' 不可用
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert "camera=()" in response.headers["permissions-policy"]


def test_static_serves_bundle_assets_with_whitelisted_mime(c6_plugin):
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    css = _served(client, token, "ui/style.css")
    assert css.status_code == 200
    assert css.headers["content-type"].startswith("text/css")
    js = _served(client, token, "ui/app.js")
    assert js.status_code == 200
    assert js.headers["content-type"].startswith("text/javascript")


@pytest.mark.parametrize(
    "rel_path",
    [
        "ui/app.py",
        "ui/unknown.txt",
        "ui/plugin.json",
        "ui/.hidden.html",
        "../plugin.json",
        "data/words.json",
    ],
)
def test_static_404_for_bad_path_or_mime(c6_plugin, rel_path):
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    assert _served(client, token, rel_path).status_code == 404


def test_static_404_for_unknown_file(c6_plugin):
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    assert _served(client, token, "ui/missing.js").status_code == 404


def test_static_404_for_percent_encoded_traversal(c6_plugin):
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    # 编码后的 .. 最终会解码进 path 参数，路径语法检查直接拒绝 → 404（绝不读文件）
    response = client.get(
        f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/{token}/ui/%2e%2e/plugin.json"
    )
    assert response.status_code == 404


def test_static_403_without_valid_token(c6_plugin):
    client = _client()
    assert (
        client.get(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/not-a-token/ui/index.html").status_code
        == 403
    )
    assert (
        client.get(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index/ui/index.html").status_code
        == 403
    )


def test_static_endpoint_does_not_leak_plugin_state_before_token(c6_plugin):
    """P2-4：先判路径/token 再判插件门，未鉴权请求不能靠 403/404 枚举插件/信任态。"""
    client = _client()
    # 路径非法：无论插件是否存在、是否可信，都是 404
    assert client.get("/api/v1/plugins-ui/c6/no-such-plugin/x/BadPath").status_code == 404
    assert client.get(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/x/BadPath").status_code == 404
    # 合法路径 + 坏 token：插件存在/不存在都统一 403（不暴露插件门结果）
    assert (
        client.get("/api/v1/plugins-ui/c6/no-such-plugin/badtoken/ui/index.html").status_code
        == 403
    )
    assert (
        client.get(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/badtoken/ui/index.html").status_code
        == 403
    )
    # 不带 token 的合法路径也 403
    assert (
        client.get("/api/v1/plugins-ui/c6/no-such-plugin/ui/index.html").status_code == 403
    )


def test_static_403_when_token_expired(c6_plugin):
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html", ttl=1, now=time.time() - 60)
    assert _served(client, token, "ui/index.html").status_code == 403


def test_static_403_for_cross_plugin_or_cross_path_token(c6_plugin):
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    # 另一个插件签的 token 拿来服务 c6-demo
    other_token, _ = c6.issue_token("page-demo", "ui/index.html")
    assert _served(client, other_token, "ui/index.html").status_code == 403
    # 同一个 token 只能读 bundle 目录（跨路径前缀）
    assert _served(client, token, "other/app.js").status_code == 403


def test_static_404_for_symlink_escape(c6_plugin, tmp_path):
    secret = tmp_path / "secret.html"
    secret.write_text("outside plugin dir", encoding="utf-8")
    link = c6_plugin / "ui" / "escape.html"
    try:
        link.symlink_to(secret)
    except (OSError, NotImplementedError):  # pragma: no cover - 平台不支持时跳过
        pytest.skip("当前环境不允许创建符号链接")
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    assert _served(client, token, "ui/escape.html").status_code == 404


def test_static_403_when_plugin_not_trusted(monkeypatch):
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    with _demo_installed(monkeypatch, trust="explicit"):
        client = _client()
        assert _served(client, token, "ui/index.html").status_code == 403


# ---------------------------------------------------------------- P2-1：data/ 黑名单


def test_static_cannot_read_plugin_data_directory(c6_plugin):
    """C6 不得经静态服务读插件私有 data/（含 Windows 尾点/尾空格别名，P2-1）。"""
    client = _client()
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    # 正常资源可读，证明 404 是访问控制而不是 token/文件缺失
    assert _served(client, token, "ui/style.css").status_code == 200
    for rel_path in (
        "data/secret.json",
        "data/index.js",
        "data./secret.json",
        "data../secret.json",
        "data /secret.json",
        "ui/../data/secret.json",
    ):
        assert _served(client, token, rel_path).status_code == 404, rel_path
    # 根目录入口已被禁止，无法拿到「授权整个插件目录」的 token
    with pytest.raises(AppError):
        c6.issue_token(_PLUGIN_ID, "index.html")


def test_static_404_for_junction_into_plugin_data(c6_plugin):
    """junction（Windows 目录联接）把 ui/link 指到 data/：resolve 后必须再判黑名单。"""
    if os.name != "nt":
        pytest.skip("junction 只在 Windows 上验证")
    data_dir = c6_plugin / "data"
    link = c6_plugin / "ui" / "link"
    try:
        result = subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(data_dir)],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:  # pragma: no cover - 环境不支持 cmd
        pytest.skip("当前环境无法创建 junction")
    if result.returncode != 0:
        pytest.skip(f"创建 junction 失败：{result.stderr or result.stdout}")
    try:
        client = _client()
        # token 授权 link/ 目录（issue_token 不要求文件存在）；真实路径落在 data/
        token, _ = c6.issue_token(_PLUGIN_ID, "link/index.html")
        assert _served(client, token, "link/secret.json").status_code == 404
    finally:
        if link.exists():
            link.rmdir()


# ---------------------------------------------------------------- P3-2 / P3-12：畸形 layout


def test_read_path_rechecks_single_c6_per_page(c6_plugin):
    """插件注册后改写 api.pages 塞两个 c6：读路径必须整页降级（P3-2）。"""
    api = plugin_registry._apis[_PLUGIN_ID]
    page = next(item for item in api.pages if item["name"] == "demo")
    original = page["layout"]
    page["layout"] = {
        "type": "grid",
        "columns": 1,
        "children": [original, {"type": "c6", "bundle": "ui/index.html"}],
    }
    plugin_registry._page_source_warnings = set()
    try:
        assert plugin_registry.page_entry(_PLUGIN_ID, "demo") is None
        errors = " ".join(
            str(row.get("error") or "")
            for row in plugin_registry.status()["errors"]
            if row.get("plugin_id") == _PLUGIN_ID
        )
        assert "C6 节点数" in errors
        # 单页两个 c6 也不允许签发入口
        assert plugin_registry.c6_page_entry(_PLUGIN_ID, "demo") is None
    finally:
        page["layout"] = original
        plugin_registry._page_source_warnings = set()


def test_c6_index_404_for_malformed_layout(c6_plugin, c6_session):
    """插件运行期把 c6 节点 height 改成脏类型：index 返回 404，不能 500（P3-12）。"""
    api = plugin_registry._apis[_PLUGIN_ID]
    page = next(item for item in api.pages if item["name"] == "demo")
    original = page["layout"]
    client = _client(c6_session)
    try:
        for bad_height in ("abc", 999999, 10, True, {"x": 1}):
            page["layout"] = {**original, "height": bad_height}
            response = client.post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo")
            assert response.status_code == 404, bad_height
        # height 缺省仍可用（默认 480）
        page["layout"] = {k: v for k, v in original.items() if k != "height"}
        response = client.post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo")
        assert response.status_code == 200
        assert response.json()["height"] == c6.DEFAULT_HEIGHT
    finally:
        page["layout"] = original


# ---------------------------------------------------------------- main.py 中间件


@pytest.fixture()
def main_client(c6_plugin):
    """真实 main.py app（含会话中间件）+ 重新挂载当前插件路由。"""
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


def test_main_allows_c6_static_get_without_cookie(main_client):
    """sandbox iframe 不带会话 Cookie：GET 静态资源仍凭 token 成功。"""
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    response = main_client.get(c6.build_static_url(_PLUGIN_ID, token, "ui/index.html"))
    assert response.status_code == 200, response.text
    assert response.headers["x-content-type-options"] == "nosniff"


def test_main_c6_static_still_rejects_bad_token(main_client):
    response = main_client.get(
        f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/badtoken/ui/index.html"
    )
    # 不是 401（中间件放行）也不是 200（端点验 token）——必须 403
    assert response.status_code == 403


def test_main_c6_index_post_still_requires_session(main_client):
    response = main_client.post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo")
    assert response.status_code == 401


def test_main_c6_index_with_session_issues_bound_tokens(main_client, c6_session):
    """真实 main.py 会话中间件 + index：返回的 RPC token 绑定该会话。"""
    main_client.cookies.set(auth_service.SESSION_COOKIE, c6_session)
    response = main_client.post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo")
    assert response.status_code == 200, response.text
    claims = c6.verify_rpc_token(response.json()["rpc_token"])
    assert claims["h"] == auth_service._token_hash(c6_session)


def test_main_other_api_without_session_still_401(main_client):
    """放行范围只限 C6 静态 GET，不能顺手放大到其它 /api/v1 接口。"""
    assert main_client.get("/api/v1/plugins-ui/pages").status_code == 401
    assert main_client.get(f"/api/v1/plugins-ui/pages/{_PLUGIN_ID}/demo").status_code == 401
    assert main_client.post(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/index?page=demo").status_code == 401


def test_c6_failure_responses_have_safety_headers(main_client):
    """P3-4：失败响应（403/404）也要 no-store / nosniff / frame-ancestors。"""
    token, _ = c6.issue_token(_PLUGIN_ID, "ui/index.html")
    responses = [
        main_client.get(f"/api/v1/plugins-ui/c6/{_PLUGIN_ID}/badtoken/ui/index.html"),
        main_client.get(c6.build_static_url(_PLUGIN_ID, token, "ui/missing.js")),
        main_client.get(c6.build_static_url(_PLUGIN_ID, token, "ui/app.py")),
    ]
    for response in responses:
        assert response.status_code in (403, 404)
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["x-frame-options"] == "DENY"
        assert "frame-ancestors 'none'" in response.headers["content-security-policy"]
        assert response.headers["referrer-policy"] == "no-referrer"


def test_c6_auth_guard_variants_still_401_or_404(main_client):
    """P2/P1-1 复核：前缀放行只可能落到 C6 handler 或 404，碰不到其它接口。"""
    for path in [
        "/api/v1/plugins-ui/c6/../pages",
        "/api/v1/plugins-ui/c6/%2e%2e/pages",
        "/api/v1/plugins-ui/c6/./../auth/status",
        "/api/v1/plugins-ui/c6/../../api/v1/plugins-ui/pages",
    ]:
        response = main_client.get(path, follow_redirects=False)
        assert response.status_code in (401, 403, 404), (path, response.status_code)
        assert response.status_code != 200
    # 大小写不同不是 C6 前缀 → 仍要会话
    assert (
        main_client.get("/api/v1/PLUGINS-UI/c6/x/y/z", follow_redirects=False).status_code
        == 401
    )
