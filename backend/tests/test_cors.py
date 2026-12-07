"""CORS 白名单回归（C6 审查 P1-1）。

旧配置 `allow_origin_regex=".*"` + `allow_credentials=True` 会把任意 Origin
（包括 `null`）反射并允许凭证：同 site 的恶意页面能读走整个会话，也让泄漏的
C6 token 对任意 origin 可读。现在只允许本机回环 + Capacitor 本地壳，额外 origin
必须显式配置在 `ZHISHI_CORS_ORIGINS` 里。
"""

from __future__ import annotations

import re

from fastapi.testclient import TestClient

from src.main import _CORS_LOOPBACK_ORIGIN_RE, _extra_cors_origins, app

client = TestClient(app)


def _get(origin: str | None) -> dict:
    headers = {"Origin": origin} if origin is not None else {}
    response = client.get("/api/v1/auth/status", headers=headers)
    assert response.status_code == 200
    return dict(response.headers)


def _preflight(origin: str) -> object:
    return client.options(
        "/api/v1/plugins-ui/c6/c6-demo/index?page=demo",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )


def test_evil_origin_is_not_reflected(db):
    headers = _get("http://evil.example")
    assert "access-control-allow-origin" not in headers
    assert "access-control-allow-credentials" not in headers


def test_null_origin_is_not_reflected(db):
    """沙盒/data:/file: 页面会发 Origin: null；绝不能反射 + 允许凭证。"""
    headers = _get("null")
    assert "access-control-allow-origin" not in headers
    assert "access-control-allow-credentials" not in headers


def test_loopback_origins_are_allowed_with_credentials(db):
    for origin in (
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "http://[::1]:17777",
        "http://127.0.0.1",
        "capacitor://localhost",
    ):
        headers = _get(origin)
        assert headers.get("access-control-allow-origin") == origin, origin
        assert headers.get("access-control-allow-credentials") == "true", origin


def test_lan_ip_is_not_allowed_by_default(db):
    headers = _get("http://192.168.1.5:5173")
    assert "access-control-allow-origin" not in headers


def test_preflight_evil_origin_has_no_cors_headers():
    response = _preflight("http://evil.example")
    assert response.status_code == 400
    assert "access-control-allow-origin" not in response.headers


def test_preflight_loopback_origin_ok():
    response = _preflight("http://127.0.0.1:5173")
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://127.0.0.1:5173"
    assert "POST" in response.headers["access-control-allow-methods"]
    assert response.headers["access-control-allow-credentials"] == "true"


def test_loopback_regex_rejects_null_and_evil():
    regex = re.compile(_CORS_LOOPBACK_ORIGIN_RE)
    for allowed in (
        "http://127.0.0.1:5173",
        "https://localhost",
        "http://[::1]:17777",
        "capacitor://localhost",
        "ionic://localhost",
    ):
        assert regex.match(allowed), allowed
    for rejected in (
        "null",
        "http://evil.example",
        "http://127.0.0.1.evil.example",
        "http://192.168.1.5:5173",
        "file://",
        "data:text/html,x",
    ):
        assert regex.match(rejected) is None, rejected


def test_extra_origins_from_env_filters_invalid(monkeypatch):
    monkeypatch.setenv(
        "ZHISHI_CORS_ORIGINS",
        " https://app.example.com , http://192.168.1.5:5173/ , null, *, _, "
        "https://app.example.com",
    )
    assert _extra_cors_origins() == [
        "https://app.example.com",
        "http://192.168.1.5:5173",
    ]


def test_extra_origins_absent_by_default(monkeypatch):
    monkeypatch.delenv("ZHISHI_CORS_ORIGINS", raising=False)
    assert _extra_cors_origins() == []
