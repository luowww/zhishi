"""本地图形人机验证：登录 / 注册必须通过；一次一验；注册票据免二次验证。"""

from __future__ import annotations

import base64

import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from src.api import auth as auth_api
from src.core.database import get_db
from src.core.errors import AppError
from src.services import captcha as captcha_service


class _FakeZhixuClient:
    base_url = "http://zhixu.test"

    async def login(self, username, password):
        return {"access_token": "tok-1", "token_type": "bearer"}

    async def register(self, email, password, code, **kwargs):
        return {"id": 7, "email": email}

    async def me(self, token):
        return {"id": 1}

    async def issue_gateway_key(self, token, device_id, last_timestamp=""):
        raise RuntimeError("no gateway")

    async def request(self, method, path, **kwargs):
        return {"ok": True}


class _NoThread:
    def __init__(self, *args, **kwargs):
        pass

    def start(self):
        pass


@pytest.fixture()
def api(db, monkeypatch):
    captcha_service.reset_for_tests()
    app = FastAPI()
    app.include_router(auth_api.router)

    @app.exception_handler(AppError)
    async def _handler(request, exc: AppError):  # noqa: ARG001
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.message, "code": exc.code})

    app.dependency_overrides[get_db] = lambda: db
    monkeypatch.setattr(auth_api, "_zhixu_client", lambda: _FakeZhixuClient())
    monkeypatch.setattr(auth_api.threading, "Thread", _NoThread)
    with TestClient(app) as client:
        yield client
    captcha_service.reset_for_tests()


def _challenge(api, scene="login"):
    resp = api.get(f"/api/v1/auth/captcha?scene={scene}")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["captcha_id"] and data["image_data_url"].startswith("data:image/")
    header, payload = data["image_data_url"].split(",", 1)
    raw = base64.b64decode(payload)
    if "png" in header:
        assert raw.startswith(b"\x89PNG")
    return data["captcha_id"], captcha_service.peek_answer_for_tests(data["captcha_id"])


def test_captcha_endpoint_returns_png_and_unknown_scene_defaults_login(api):
    cid, answer = _challenge(api, "login")
    assert len(answer) == 5
    bad = api.get("/api/v1/auth/captcha?scene=whatever")
    assert bad.status_code == 200 and bad.json()["scene"] == "login"


def test_login_requires_valid_one_time_captcha(api):
    body = {"username": "u@example.com", "password": "pw123456"}
    missing = api.post("/api/v1/auth/zhixu/login", json=body)
    assert missing.status_code == 400
    assert "人机验证" in missing.json()["detail"]

    cid, answer = _challenge(api, "login")
    wrong = api.post(
        "/api/v1/auth/zhixu/login",
        json={**body, "human_captcha_id": cid, "human_captcha_answer": "ZZZZ"},
    )
    assert wrong.status_code == 400
    assert "验证码" in wrong.json()["detail"]
    reused = api.post(
        "/api/v1/auth/zhixu/login",
        json={**body, "human_captcha_id": cid, "human_captcha_answer": answer},
    )
    assert reused.status_code == 400

    # 大小写写错必须拒绝（区分大小写）
    for _ in range(20):
        cid_case, answer_case = _challenge(api, "login")
        swapped = answer_case.swapcase()
        if swapped != answer_case:
            break
    else:  # pragma: no cover - 全是数字的概率极低
        swapped = answer_case + "x"
    case_bad = api.post(
        "/api/v1/auth/zhixu/login",
        json={**body, "human_captcha_id": cid_case, "human_captcha_answer": swapped},
    )
    assert case_bad.status_code == 400
    assert "区分大小写" in case_bad.json()["detail"]

    cid2, answer2 = _challenge(api, "login")
    ok = api.post(
        "/api/v1/auth/zhixu/login",
        json={**body, "human_captcha_id": cid2, "human_captcha_answer": answer2},
    )
    assert ok.status_code == 200, ok.text
    replay = api.post(
        "/api/v1/auth/zhixu/login",
        json={**body, "human_captcha_id": cid2, "human_captcha_answer": answer2},
    )
    assert replay.status_code == 400


def test_register_requires_captcha_and_returns_login_ticket(api):
    reg = {"email": "new@example.com", "password": "pw123456", "verification_code": "123456"}
    missing = api.post("/api/v1/auth/zhixu/register", json=reg)
    assert missing.status_code == 400

    cid, answer = _challenge(api, "register")
    ok = api.post(
        "/api/v1/auth/zhixu/register",
        json={**reg, "human_captcha_id": cid, "human_captcha_answer": answer},
    )
    assert ok.status_code == 200, ok.text
    ticket = ok.json().get("login_ticket")
    assert ticket

    login = api.post(
        "/api/v1/auth/zhixu/login",
        json={"username": "new@example.com", "password": "pw123456", "login_ticket": ticket},
    )
    assert login.status_code == 200, login.text
    replay = api.post(
        "/api/v1/auth/zhixu/login",
        json={"username": "new@example.com", "password": "pw123456", "login_ticket": ticket},
    )
    assert replay.status_code == 400
