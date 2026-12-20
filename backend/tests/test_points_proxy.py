"""积分中心代理的回归测试（钱包 / 签到 / 任务奖励 / 充值 / 活跃心跳）。

全部走 ``httpx.MockTransport``，不联网、不碰真实云端：
- 转发路径与鉴权头正确（带当前账号的云端 Bearer token）；
- 上游 4xx 原样透传状态码与错误码（如 ``REWARD_EXPIRED``）；
- 上游 401 标记账号 revoked 并回 401（不吞成 502）；
- 未登录云端时直接 401 ``CLOUD_NOT_LOGGED_IN``，不发上游请求。
"""

from __future__ import annotations

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from src.api import points as points_api
from src.core.database import get_db
from src.core.errors import AppError


@pytest.fixture()
def captured(monkeypatch):
    """记录上游请求；handler 可替换。返回 (seen, set_handler)。"""
    seen: list[httpx.Request] = []
    state = {"handler": None, "token": "cloud-token-1"}

    def dispatch(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        handler = state["handler"]
        return handler(request) if handler else httpx.Response(200, json={"ok": True})

    real_client = httpx.Client

    def fake_client(*args, **kwargs):  # noqa: ARG001
        kwargs.pop("timeout", None)
        kwargs.pop("follow_redirects", None)
        return real_client(transport=httpx.MockTransport(dispatch), **kwargs)

    monkeypatch.setattr(points_api.httpx, "Client", fake_client)
    monkeypatch.setattr(points_api, "_access_token", lambda db: state["token"])
    monkeypatch.setattr(
        points_api,
        "config",
        type("Cfg", (), {"zhixu_base_url": "http://zhixu.test"})(),
    )
    return seen, state


@pytest.fixture()
def client(db, captured):
    app = FastAPI()
    app.include_router(points_api.router)

    @app.exception_handler(AppError)
    async def _app_error_handler(request, exc: AppError):  # noqa: ARG001
        content = {"detail": exc.message}
        if getattr(exc, "code", None):
            content["code"] = exc.code
        return JSONResponse(status_code=exc.status_code, content=content)

    def _override_db():
        yield db

    app.dependency_overrides[get_db] = _override_db
    with TestClient(app) as test_client:
        yield test_client


def test_rewards_list_forwards_token_and_cursor(client, captured):
    seen, state = captured
    state["handler"] = lambda request: httpx.Response(
        200,
        json={"business_date": "2026-12-19", "tasks": [], "invitations": [], "active_seconds": 0},
    )

    resp = client.get("/api/v1/points/rewards?invite_cursor=cur-1")

    assert resp.status_code == 200
    assert resp.json()["business_date"] == "2026-12-19"
    assert len(seen) == 1
    req = seen[0]
    assert req.method == "GET"
    assert str(req.url).startswith("http://zhixu.test/api/v1/points/rewards")
    assert req.url.params["invite_cursor"] == "cur-1"
    assert req.headers["authorization"] == "Bearer cloud-token-1"


def test_claim_forwards_post_and_path(client, captured):
    seen, state = captured
    state["handler"] = lambda request: httpx.Response(
        200, json={"reward_id": "r1", "granted_amount": 50, "ledger_txn_id": "t1", "replayed": False}
    )

    resp = client.post("/api/v1/points/rewards/r1/claim")

    assert resp.status_code == 200
    assert resp.json()["granted_amount"] == 50
    assert seen[0].method == "POST"
    assert str(seen[0].url) == "http://zhixu.test/api/v1/points/rewards/r1/claim"


def test_upstream_4xx_passes_status_and_code(client, captured):
    _seen, state = captured
    state["handler"] = lambda request: httpx.Response(
        409, json={"detail": {"code": "REWARD_EXPIRED", "message": "奖励已过期"}}
    )

    resp = client.post("/api/v1/points/rewards/r1/claim")

    assert resp.status_code == 409
    body = resp.json()
    assert body["detail"] == "奖励已过期"
    assert body["code"] == "REWARD_EXPIRED"


def test_upstream_401_marks_revoked_and_returns_401(client, captured, monkeypatch):
    _seen, state = captured
    state["handler"] = lambda request: httpx.Response(401, json={"detail": "invalid token"})
    revoked: list[str] = []
    monkeypatch.setattr(points_api, "_mark_revoked", lambda db, reason: revoked.append(reason))

    resp = client.get("/api/v1/points/me")

    assert resp.status_code == 401
    assert resp.json()["code"] == "CLOUD_UNAUTHORIZED"
    assert revoked and "points" in revoked[0]


def test_missing_cloud_token_short_circuits(client, captured, monkeypatch):
    seen, state = captured
    state["token"] = None
    monkeypatch.setattr(points_api, "_access_token", lambda db: None)

    resp = client.get("/api/v1/points/checkin")

    assert resp.status_code == 401
    assert resp.json()["code"] == "CLOUD_NOT_LOGGED_IN"
    assert seen == []


def test_upstream_network_error_maps_to_502(client, captured):
    _seen, state = captured

    def boom(request):
        raise httpx.ConnectError("offline", request=request)

    state["handler"] = boom

    resp = client.get("/api/v1/points/mall/products")

    assert resp.status_code == 502
    assert resp.json()["code"] == "POINTS_UPSTREAM_UNAVAILABLE"


def test_heartbeat_forwards_body(client, captured):
    seen, state = captured
    state["handler"] = lambda request: httpx.Response(
        200, json={"day": "2026-12-19", "counted_seconds": 60, "effective_online_seconds": 60}
    )

    resp = client.post(
        "/api/v1/activity/heartbeat",
        json={"session_id": "s-1", "visible": True, "interacted": False},
    )

    assert resp.status_code == 200
    assert resp.json()["counted_seconds"] == 60
    assert str(seen[0].url) == "http://zhixu.test/api/v1/activity/heartbeat"
    assert seen[0].method == "POST"
    assert b'"session_id":"s-1"' in seen[0].content.replace(b" ", b"")


def test_mall_quote_forwards_json_body(client, captured):
    seen, state = captured
    state["handler"] = lambda request: httpx.Response(
        200, json={"sku": "single", "amount_cny": 1000, "points_amount": 10000, "quote_token": "q1"}
    )

    resp = client.post("/api/v1/points/mall/quote", json={"sku": "single", "amount_cny": 1000})

    assert resp.status_code == 200
    assert resp.json()["quote_token"] == "q1"
    assert str(seen[0].url) == "http://zhixu.test/api/v1/points/mall/quote"
    assert b'"amount_cny":1000' in seen[0].content.replace(b" ", b"")
