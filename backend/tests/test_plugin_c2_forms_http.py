"""C2 表单提交的真实 HTTP 链路（``src.main.app`` + 会话鉴权 + 宿主中间件）。

覆盖对抗审查 P2-1 / P3-5 / P3-7 要求：

- 带 ``X-Zhishi-Plugin-Form: 1`` 的表单 POST 由宿主强制契约：JSON Content-Type、
  ≤64KB、扁平对象、≤10 字段、字段名白名单、值仅字符串/有限数字/布尔、
  字符串 ≤2000 字符；不合法 400 / 413；
- 表单提交要求 ``Origin`` 存在且与 ``Host`` 同源（缺 Origin / 跨站 403）；
- 未登录仍是 401（鉴权先于表单校验）；
- 不带 form 头的普通插件 POST 行为不变（不误伤 english 上传等既有接口）；
- POST-only 路由被 GET 时的**生产**语义（有 SPA 兜底时 404，不是裸 app 的 405）。
"""

from __future__ import annotations

import json
import pathlib
import shutil

import pytest
from fastapi.testclient import TestClient

from src.plugins import external
from src.plugins.registry import plugin_registry

_PLUGIN_ID = "page-demo"
_DEMO_SRC = pathlib.Path(__file__).resolve().parent.parent / "tests_plugins" / "page-demo"
_ORIGIN = "http://testserver"
_FORM_HEADER = "X-Zhishi-Plugin-Form"


def _login(client: TestClient) -> None:
    """真实本地账号初始化/登录（拿会话 Cookie）。"""
    client.cookies.clear()
    response = client.post(
        "/api/v1/auth/setup", json={"username": "form-http", "password": "pw123456"}
    )
    if response.status_code != 200:
        response = client.post(
            "/api/v1/auth/login", json={"username": "form-http", "password": "pw123456"}
        )
    assert response.status_code == 200, response.text


def _headers(**overrides) -> dict[str, str]:
    headers = {
        _FORM_HEADER: "1",
        "Origin": _ORIGIN,
        "Content-Type": "application/json",
    }
    headers.update(overrides)
    return headers


@pytest.fixture()
def app_client(monkeypatch, db):
    """真实 ``src.main.app``（含鉴权/CSRF/SPA 兜底）+ 当前 page-demo 路由。"""
    monkeypatch.setattr(external, "trust_of", lambda pkg: (True, "verified"))
    target = external.plugins_root() / _PLUGIN_ID
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(_DEMO_SRC, target)
    plugin_registry.reload()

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
        shutil.rmtree(target, ignore_errors=True)
        plugin_registry.reload()
        try:
            plugin_registry._sync_routes()
        except Exception:  # pragma: no cover - 测试清理兜底
            pass


def _add_url() -> str:
    return f"/api/v1/plugins/{_PLUGIN_ID}/form/add"


def _items_url() -> str:
    return f"/api/v1/plugins/{_PLUGIN_ID}/form/items"


# ---------------------------------------------------------------- 鉴权 / CSRF


def test_form_post_without_session_is_401(app_client):
    """未登录的合法表单请求先被会话中间件拦下（401，不是 400）。"""
    response = app_client.post(
        _add_url(),
        json={"word": "apple", "meaning": "苹果"},
        headers=_headers(),
    )
    assert response.status_code == 401, response.text
    assert response.json() == {"detail": "未登录"}


def test_form_post_requires_same_origin(app_client):
    _login(app_client)

    missing = app_client.post(
        _add_url(),
        json={"word": "apple", "meaning": "苹果"},
        headers={k: v for k, v in _headers().items() if k != "Origin"},
    )
    assert missing.status_code == 403, missing.text
    assert missing.json()["code"] == "PLUGIN_FORM_ORIGIN_DENIED"

    evil = app_client.post(
        _add_url(),
        json={"word": "apple", "meaning": "苹果"},
        headers=_headers(Origin="https://evil.example"),
    )
    assert evil.status_code == 403, evil.text
    assert evil.json()["detail"] == "跨站请求被拒绝"


# ---------------------------------------------------------------- 请求体契约


def test_form_post_accepts_valid_contract(app_client):
    _login(app_client)
    response = app_client.post(
        _add_url(),
        json={"word": "apple", "meaning": "苹果", "mastered": True},
        headers=_headers(),
    )
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True
    assert response.json()["word"] == "apple"
    # 真正写进了插件（GET 列表可见）
    listed = app_client.get(_items_url(), headers={"Origin": _ORIGIN})
    assert listed.status_code == 200
    assert "apple" in [item["word"] for item in listed.json()["items"]]


def test_form_post_enforces_content_type(app_client):
    _login(app_client)
    response = app_client.post(
        _add_url(),
        content=json.dumps({"word": "apple", "meaning": "苹果"}),
        headers=_headers(**{"Content-Type": "text/plain"}),
    )
    assert response.status_code == 400, response.text
    assert "application/json" in response.json()["detail"]


@pytest.mark.parametrize(
    "payload, keyword",
    [
        ([1, 2], "顶层必须是"),
        ("x", "顶层必须是"),
        ({f"f{i}": "x" for i in range(11)}, "最多 10 个字段"),
        ({"Bad": "x"}, "字段名不合法"),
        ({"__proto__": "x"}, "字段名不合法"),
        ({"nested": {"a": 1}}, "只支持字符串/数字/布尔"),
        ({"arr": [1]}, "只支持字符串/数字/布尔"),
        ({"none": None}, "只支持字符串/数字/布尔"),
        ({"long": "x" * 2001}, "字符上限"),
    ],
)
def test_form_post_rejects_bad_body(app_client, payload, keyword):
    _login(app_client)
    response = app_client.post(_add_url(), json=payload, headers=_headers())
    assert response.status_code == 400, response.text
    body = response.json()
    assert body["code"] == "PLUGIN_FORM_INVALID"
    assert keyword in body["detail"]


def test_form_post_rejects_non_finite_number(app_client):
    _login(app_client)
    response = app_client.post(
        _add_url(), content='{"n": NaN}', headers=_headers()
    )
    assert response.status_code == 400, response.text
    assert "有限值" in response.json()["detail"]


def test_form_post_rejects_invalid_json(app_client):
    _login(app_client)
    response = app_client.post(_add_url(), content="{bad", headers=_headers())
    assert response.status_code == 400, response.text
    assert "合法 JSON" in response.json()["detail"]


def test_form_post_rejects_oversized_body_with_413(app_client):
    _login(app_client)
    oversized = json.dumps({"word": "x" * (70 * 1024), "meaning": "y"})
    response = app_client.post(_add_url(), content=oversized, headers=_headers())
    assert response.status_code == 413, response.text
    body = response.json()
    assert body["code"] == "PLUGIN_FORM_PAYLOAD_TOO_LARGE"
    assert "64" in body["detail"] or "字节" in body["detail"]


def test_form_post_rejects_chunked_oversized_body(app_client):
    """没有 Content-Length（chunked）时也必须流式止损（P2-1）。"""
    _login(app_client)

    def chunks():
        yield b"x" * (40 * 1024)
        yield b"x" * (40 * 1024)

    response = app_client.post(_add_url(), content=chunks(), headers=_headers())
    assert response.status_code == 413, response.text
    assert response.json()["code"] == "PLUGIN_FORM_PAYLOAD_TOO_LARGE"


def test_form_post_accepts_legal_max_combination(app_client):
    """10 字段 × 2000 字符的合法声明组合（≈20KB > 旧 16KB 上限）必须不被宿主拦下。

    宿主只负责结构契约；这里 word 超长会被 page-demo 的业务校验拒绝，所以断言
    「不是 413、不是 PLUGIN_FORM_INVALID」——即请求通过宿主中间件到达了 handler。
    """
    _login(app_client)
    raw = json.dumps({f"f{i}": "x" * 2000 for i in range(10)})
    assert 16 * 1024 < len(raw.encode("utf-8")) < 64 * 1024
    response = app_client.post(_add_url(), content=raw, headers=_headers())
    assert response.status_code != 413, response.text
    assert response.json().get("code") != "PLUGIN_FORM_INVALID", response.text


def test_plain_plugin_post_without_form_header_is_unchanged(app_client):
    """不带 form 头的普通插件 POST 不走新契约（仍由插件 handler 正常处理）。"""
    _login(app_client)
    response = app_client.post(
        _add_url(),
        json={"word": "plain", "meaning": "兼容"},
        headers={"Origin": _ORIGIN},
    )
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True


# ---------------------------------------------------------------- 生产 GET 语义


def test_get_on_post_only_route_matches_production(app_client):
    """POST-only 插件路由被 GET：真实 app 由 SPA 兜底处理为 404（裸 app 才是 405）。"""
    _login(app_client)
    response = app_client.get(_add_url())
    from src.core.paths import frontend_dist_dir

    dist = frontend_dist_dir()
    spa_enabled = dist.is_dir() and (dist / "index.html").is_file()
    expected = 404 if spa_enabled else 405
    assert response.status_code == expected, response.text
    assert response.status_code != 200
