"""zhixu **LLM 网关**的回归测试（LLM 优先走网关 + 扫描件走 /v1/ocr）。

覆盖四块：

1. 登录后领取并保存绑定设备的短效网关凭据（``api_key`` / ``llm_base_url``）
2. ``resolve_llm_config``：仅接受可用的网关凭据
3. 扫描件：网关 OCR 成功 / 失败回退本地 MinerU / 开关关闭 / 未登录
4. 设置页接口：反映「现在走哪条路」

全部用 ``httpx.MockTransport``，不联网、不碰真 MinerU。
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from src.api import auth as auth_api
from src.api import system as system_api
from src.core import tina_env
from src.core.config import config
from src.core.database import get_db
from src.core.errors import AppError
from src.core.llm import create_llm
from src.core.zhixu_client import ZhixuClient
from src.models import ZhixuAccount
from src.services import auth as auth_service
from src.services import gateway
from src.services.mineru import MineruService, MineruUnavailable, mineru_service

GATEWAY_KEY = "sk-zhixu-abcdefgh1234"
GATEWAY_BASE = "https://gw.zhixu.test/v1"


# ---------------------------------------------------------------- 工具 / 夹具


def _client(handler, base_url: str = "http://zhixu.test") -> ZhixuClient:
    transport = httpx.MockTransport(handler)
    return ZhixuClient(base_url, 5.0, client=httpx.AsyncClient(transport=transport))


def _use_transport(monkeypatch, handler, base_url: str = "http://zhixu.test") -> None:
    monkeypatch.setattr(
        auth_api, "_zhixu_client", lambda: _client(handler, base_url), raising=True
    )


def _use_gateway_http(monkeypatch, handler) -> None:
    """把网关 OCR 的 HTTP 客户端换成 MockTransport（不联网）。"""
    monkeypatch.setattr(
        gateway,
        "_new_client",
        lambda timeout: httpx.Client(transport=httpx.MockTransport(handler)),
    )


def _minimal_app(router, db) -> TestClient:
    app = FastAPI()
    app.include_router(router)

    @app.exception_handler(AppError)
    async def _app_error_handler(request, exc: AppError):  # noqa: ARG001
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.message})

    app.dependency_overrides[get_db] = lambda: (yield db)
    return TestClient(app)


@pytest.fixture(autouse=True)
def _reset_login_failures():
    auth_service._FAILS.clear()
    yield
    auth_service._FAILS.clear()


@pytest.fixture()
def api(db, isolate_login_background, monkeypatch):
    """auth 路由（登录保存凭据用）。"""
    from src.services import captcha as _captcha

    monkeypatch.setattr(_captcha, "verify_challenge", lambda *a, **k: (True, ""))
    with _minimal_app(auth_api.router, db) as client:
        yield client


@pytest.fixture()
def sys_api(db):
    """system 路由（设置页接口用）。"""
    with _minimal_app(system_api.router, db) as client:
        yield client


def _add_account(db, *, api_key=GATEWAY_KEY, llm_base_url=GATEWAY_BASE) -> ZhixuAccount:
    account = ZhixuAccount(
        user_id=1,
        email="u@example.com",
        access_token="tok-1",
        base_url="http://zhixu.test",
        api_key=api_key,
        llm_base_url=llm_base_url,
    )
    db.add(account)
    db.commit()
    db.refresh(account)
    return account


def _login(api, token_payload, monkeypatch, *, issued_key=None):
    def handler(request):
        if request.url.path == "/api/v1/auth/token":
            return httpx.Response(200, json=token_payload)
        if request.url.path == "/api/v1/auth/users/me":
            return httpx.Response(200, json={"id": 1})
        assert request.url.path == "/api/v1/auth/gateway-key"
        assert request.method == "POST"
        assert request.headers["authorization"] == f"Bearer {token_payload['access_token']}"
        assert request.headers["x-device-id"]
        assert request.headers["x-key-timestamp"] == "0"
        if issued_key is None:
            return httpx.Response(503, json={"detail": "gateway not ready"})
        now = datetime.now(timezone.utc)
        return httpx.Response(200, json={
            "api_key": issued_key,
            "llm_base_url": GATEWAY_BASE,
            "issued_at": now.isoformat(),
            "expires_at": (now + timedelta(minutes=5)).isoformat(),
        })

    _use_transport(monkeypatch, handler)
    return api.post(
        "/api/v1/auth/zhixu/login",
        json={"username": "u@example.com", "password": "pw123456"},
    )


# ---------------------------------------------------------------- 1. 登录保存凭据


def test_zhixu_login_saves_gateway_credentials(api, db, monkeypatch):
    """首次登录后，客户端从网关端点领取凭据并保存有效期。"""
    resp = _login(
        api,
        {"access_token": "tok-1"},
        monkeypatch,
        issued_key=GATEWAY_KEY,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["gateway"] is True

    account = db.query(ZhixuAccount).one()
    assert account.api_key == GATEWAY_KEY
    assert account.llm_base_url == GATEWAY_BASE
    assert account.api_key_expires_at - account.api_key_issued_at == timedelta(minutes=5)


def test_zhixu_login_rotates_short_lived_key_when_token_response_has_none(api, db, monkeypatch):
    """重登后独立领取新 key，即使 token 响应没有附带明文 key。"""
    assert _login(
        api,
        {"access_token": "tok-1"},
        monkeypatch,
        issued_key=GATEWAY_KEY,
    ).status_code == 200

    rotated_key = "sk-zhixu-rotated-test"
    resp = _login(
        api,
        {
            "access_token": "tok-2",
            "api_key": None,
            "api_key_prefix": "sk-zhixu-abcd",
        },
        monkeypatch,
        issued_key=rotated_key,
    )
    assert resp.status_code == 200, resp.text

    db.expire_all()
    account = db.query(ZhixuAccount).one()
    assert account.access_token == "tok-2"
    assert account.api_key == rotated_key
    assert account.llm_base_url == GATEWAY_BASE
    assert gateway.gateway_credentials(db) == (rotated_key, GATEWAY_BASE)


def test_login_without_short_lived_gateway_key_leaves_columns_empty(api, db, monkeypatch):
    """签发暂不可用时仍可登录，token 响应里的旧凭据不能被用于 LLM。"""
    resp = _login(api, {
        "access_token": "tok-1", "api_key": "legacy-test-key", "llm_base_url": GATEWAY_BASE,
    }, monkeypatch)
    assert resp.status_code == 200
    assert resp.json()["gateway"] is False

    account = db.query(ZhixuAccount).one()
    assert account.api_key is None
    assert account.llm_base_url is None
    assert gateway.gateway_credentials(db) is None


# ---------------------------------------------------------------- 2. resolve_llm_config


def test_resolve_llm_config_prefers_gateway(db):
    _add_account(db)
    assert gateway.resolve_llm_config(db) == (
        GATEWAY_KEY,
        GATEWAY_BASE,
        "deepseek-flash",
    )


def test_resolve_llm_config_requires_login_even_with_tina_env(db, monkeypatch):
    monkeypatch.setattr(
        tina_env,
        "read_env",
        lambda path=None: {
            "LLM_API_KEY": "sk-local-deepseek",
            "BASE_URL": "https://api.deepseek.com",
            "MODEL_NAME": "deepseek-chat",
        },
    )
    assert gateway.resolve_llm_config(db) == ("", "", "")


def test_resolve_llm_config_ignores_incomplete_account(db, monkeypatch):
    """已登录的账号也必须拿到完整网关凭据才能使用 LLM。"""
    _add_account(db, api_key=None)
    monkeypatch.setattr(
        tina_env,
        "read_env",
        lambda path=None: {"LLM_API_KEY": "sk-local", "BASE_URL": "https://local.test", "MODEL_NAME": "m1"},
    )
    assert gateway.resolve_llm_config(db) == ("", "", "")


def test_resolve_llm_config_without_db_opens_own_session(db):
    """create_llm() 那些调用点手上没有会话：db=None 时自己开一个短会话。"""
    _add_account(db)
    assert gateway.resolve_llm_config() == (GATEWAY_KEY, GATEWAY_BASE, "deepseek-flash")


def test_gateway_model_can_be_overridden(db, monkeypatch):
    """网关只认注册表里的 model_id：万一 deepseek-flash 不对，改配置就能换。"""
    _add_account(db)
    monkeypatch.setenv("ZHIXU_GATEWAY_MODEL", "deepseek-pro")
    assert gateway.resolve_llm_config(db)[2] == "deepseek-pro"


def test_create_llm_uses_gateway(db, monkeypatch):
    """真正发请求的客户端（tina BaseAPI）拿到的是网关的 key / base_url / 模型名。"""
    _add_account(db)
    monkeypatch.setattr(tina_env, "read_env", lambda path=None: {})

    llm = create_llm()

    assert llm.model == "deepseek-flash"
    assert llm.base_url == "https://gw.zhixu.test/v1/chat/completions"
    assert llm._BaseAPI__api_key == GATEWAY_KEY  # noqa: SLF001 - tina 内部字段，仅测试断言


def test_create_llm_fails_closed_with_tina_env(db, monkeypatch):
    monkeypatch.setattr(
        tina_env,
        "read_env",
        lambda path=None: {
            "LLM_API_KEY": "sk-local",
            "BASE_URL": "https://api.deepseek.com",
            "MODEL_NAME": "deepseek-chat",
        },
    )
    with pytest.raises(AppError) as excinfo:
        create_llm()
    assert excinfo.value.status_code == 503
    assert excinfo.value.code == "LLM_NOT_READY"


# ---------------------------------------------------------------- 3. 网关 OCR


def test_ocr_via_gateway_posts_file_with_bearer(monkeypatch):
    seen: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization", "")
        seen["ctype"] = request.headers.get("content-type", "")
        seen["body"] = request.content
        return httpx.Response(
            200, json={"markdown": "## 第 1 页\n\n扫描出来的正文", "pages": 1}
        )

    _use_gateway_http(monkeypatch, handler)

    result = gateway.ocr_via_gateway_sync(
        GATEWAY_KEY, GATEWAY_BASE, b"%PDF-1.4 fake", "扫描讲义.pdf"
    )

    assert seen["url"] == "https://gw.zhixu.test/v1/ocr"
    assert seen["auth"] == f"Bearer {GATEWAY_KEY}"
    assert seen["ctype"].startswith("multipart/form-data")
    assert b'name="file"' in seen["body"]
    assert b"%PDF-1.4 fake" in seen["body"]

    assert result["total_pages"] == 1
    assert result["page_mds"] == [{"page": 1, "markdown": "扫描出来的正文"}]
    assert result["images"] == {}


def test_ocr_url_handles_bare_host():
    assert gateway.ocr_url("https://gw.test/v1") == "https://gw.test/v1/ocr"
    assert gateway.ocr_url("https://gw.test/v1/") == "https://gw.test/v1/ocr"
    assert gateway.ocr_url("https://gw.test") == "https://gw.test/v1/ocr"
    assert gateway.ocr_url("https://gw.test/v1/ocr") == "https://gw.test/v1/ocr"


def test_split_markdown_pages_by_form_feed():
    md = "第一页内容\n\f第二页内容"
    pages = gateway.split_markdown_pages(md, 2)
    assert [p["page"] for p in pages] == [1, 2]
    assert pages[1]["markdown"] == "第二页内容"


def test_split_markdown_pages_single_page_when_unmarked():
    pages = gateway.split_markdown_pages("没有分页标记的一整篇", 3)
    assert pages == [{"page": 1, "markdown": "没有分页标记的一整篇"}]


@pytest.mark.parametrize(
    ("status", "error_body", "expected"),
    [
        (
            429,
            {"json": {"detail": "今日 OCR 页数已达上限（4998/5000 页），请明天再试"}},
            "今日 OCR 页数已达上限（4998/5000 页），请明天再试",
        ),
        (
            429,
            {"json": {"detail": "quota"}},
            "云端 OCR 今日页数额度已用完，请明天再试或改用本地 MinerU：quota",
        ),
        (
            429,
            {"json": {"detail": "Try again in 10 seconds"}},
            "云端 OCR 请求过于频繁，请稍后重试：Try again in 10 seconds",
        ),
        (
            413,
            {"json": {"detail": "Maximum file size is 25 MB"}},
            "文件超过云端 OCR 大小上限，请压缩或分段后重试：Maximum file size is 25 MB",
        ),
        (
            413,
            {"json": {"detail": "too large", "error": {"message": "单次上传不得超过 25MB"}}},
            "单次上传不得超过 25MB",
        ),
        (413, {"text": "此文件超过上游 25MB 限制"}, "此文件超过上游 25MB 限制"),
        (413, {"json": {"detail": ""}}, "文件超过云端 OCR 大小上限，请压缩或分段后重试"),
    ],
    ids=[
        "gateway-quota",
        "english-quota",
        "english-rate-limit",
        "english-size",
        "gateway-size",
        "plain-text-size",
        "generic-size",
    ],
)
def test_ocr_via_gateway_reports_limit_errors(monkeypatch, status, error_body, expected):
    _use_gateway_http(monkeypatch, lambda request: httpx.Response(status, **error_body))

    with pytest.raises(AppError) as excinfo:
        gateway.ocr_via_gateway_sync(GATEWAY_KEY, GATEWAY_BASE, b"%PDF", "a.pdf")

    assert excinfo.value.status_code == status
    assert excinfo.value.message == expected


def test_ocr_via_gateway_rejects_oversize_before_upload(monkeypatch):
    called: list[str] = []
    _use_gateway_http(
        monkeypatch,
        lambda request: called.append("hit") or httpx.Response(200, json={}),
    )
    # 真实上限 200MB，直接构造 200MB bytes 会吃掉测试进程内存；
    # 这里把常量调小到 1KB，验证的是「本地先挡住、不发请求」这条逻辑。
    monkeypatch.setattr(gateway, "OCR_MAX_BYTES", 1024)

    with pytest.raises(AppError) as excinfo:
        gateway.ocr_via_gateway_sync(
            GATEWAY_KEY, GATEWAY_BASE, b"x" * 1025, "big.pdf"
        )
    assert "MB" in excinfo.value.message
    assert called == []  # 本地就挡住了，不发请求


def test_ocr_via_gateway_async_wrapper(monkeypatch):
    _use_gateway_http(
        monkeypatch,
        lambda request: httpx.Response(200, json={"markdown": "正文", "pages": 1}),
    )
    result = asyncio.run(
        gateway.ocr_via_gateway(GATEWAY_KEY, GATEWAY_BASE, b"%PDF", "a.pdf")
    )
    assert result["page_mds"][0]["markdown"] == "正文"


# ---- parse_pdf：网关优先 / 回退本地 / 开关 ----


@pytest.fixture()
def fake_local(monkeypatch):
    """把本地 MinerU 换成假实现，记录是否被调用。"""
    state: dict = {"calls": 0}

    def _fake(self, content, *, port, lang, formula_enable, parse_method="auto"):  # noqa: ARG001
        state["calls"] += 1
        return {
            "total_pages": 1,
            "page_mds": [{"page": 1, "markdown": "本地 MinerU 的结果"}],
            "images": {},
        }

    monkeypatch.setattr(MineruService, "_parse_pdf_local", _fake)
    return state


def test_parse_pdf_prefers_gateway(db, monkeypatch, fake_local):
    _add_account(db)
    _use_gateway_http(
        monkeypatch,
        lambda request: httpx.Response(
            200, json={"markdown": "网关 OCR 的结果", "pages": 1}
        ),
    )

    result = mineru_service.parse_pdf(b"%PDF-1.4 scanned", filename="book.pdf")

    assert result["page_mds"][0]["markdown"] == "网关 OCR 的结果"
    assert fake_local["calls"] == 0  # 完全没碰本地 MinerU


def test_parse_pdf_falls_back_to_local_on_gateway_error(db, monkeypatch, fake_local):
    _add_account(db)
    _use_gateway_http(
        monkeypatch,
        lambda request: httpx.Response(500, json={"detail": "gateway boom"}),
    )

    result = mineru_service.parse_pdf(b"%PDF-1.4 scanned", filename="book.pdf")

    assert result["page_mds"][0]["markdown"] == "本地 MinerU 的结果"
    assert fake_local["calls"] == 1


def test_parse_pdf_skips_gateway_when_switch_off(db, monkeypatch, fake_local):
    _add_account(db)
    monkeypatch.setitem(config._data, "ocr_via_gateway", False)
    hits: list[str] = []
    _use_gateway_http(
        monkeypatch,
        lambda request: hits.append("hit") or httpx.Response(200, json={"markdown": "x"}),
    )

    result = mineru_service.parse_pdf(b"%PDF-1.4 scanned")

    assert result["page_mds"][0]["markdown"] == "本地 MinerU 的结果"
    assert fake_local["calls"] == 1
    assert hits == []


def test_parse_pdf_skips_gateway_when_not_logged_in(db, monkeypatch, fake_local):
    """没登录 zhixu（离线用户）：一次网络请求都不发，直接本地 MinerU。"""
    hits: list[str] = []
    _use_gateway_http(
        monkeypatch,
        lambda request: hits.append("hit") or httpx.Response(200, json={"markdown": "x"}),
    )

    result = mineru_service.parse_pdf(b"%PDF-1.4 scanned")

    assert result["page_mds"][0]["markdown"] == "本地 MinerU 的结果"
    assert fake_local["calls"] == 1
    assert hits == []


def test_parse_pdf_reports_gateway_reason_when_local_unavailable(db, monkeypatch):
    """网关额度用完 + 本机没装 MinerU：错误里两条信息都要有。"""
    _add_account(db)
    detail = "今日 OCR 页数已达上限（5000/5000 页），请明天再试"
    _use_gateway_http(
        monkeypatch,
        lambda request: httpx.Response(429, json={"detail": detail}),
    )

    def _no_local(self, content, *, port, lang, formula_enable, parse_method="auto"):  # noqa: ARG001
        raise MineruUnavailable("本机未安装 MinerU")

    monkeypatch.setattr(MineruService, "_parse_pdf_local", _no_local)

    with pytest.raises(MineruUnavailable) as excinfo:
        mineru_service.parse_pdf(b"%PDF-1.4 scanned")

    message = excinfo.value.message
    assert "云端 OCR 不可用" in message
    assert detail in message
    assert "本机未安装 MinerU" in message


# ---------------------------------------------------------------- 4. 设置页接口


def test_llm_settings_show_gateway_when_logged_in(sys_api, db, monkeypatch):
    _add_account(db)
    monkeypatch.setattr(tina_env, "read_env", lambda path=None: {})

    resp = sys_api.get("/api/v1/system/llm")
    assert resp.status_code == 200, resp.text
    payload = resp.json()

    assert payload["provider"] == "gateway"
    assert payload["gateway_ready"] is True
    assert payload["gateway_email"] == "u@example.com"
    assert payload["base_url"] == GATEWAY_BASE
    assert payload["model_name"] == "deepseek-flash"
    # key 只给前缀 + 后 4 位，明文不出接口
    assert payload["api_key"].startswith("sk-zhixu")
    assert payload["api_key"].endswith(GATEWAY_KEY[-4:])
    assert GATEWAY_KEY not in payload["api_key"]
    assert payload["ocr_via_gateway"] is True


def test_llm_settings_show_tina_env_when_not_logged_in(sys_api, db, monkeypatch):
    monkeypatch.setattr(
        tina_env,
        "read_env",
        lambda path=None: {
            "LLM_API_KEY": "sk-local-abcd1234",
            "BASE_URL": "https://api.deepseek.com",
            "MODEL_NAME": "deepseek-chat",
        },
    )

    payload = sys_api.get("/api/v1/system/llm").json()
    assert payload["provider"] == "tina_env"
    assert payload["gateway_ready"] is False
    assert payload["api_key_set"] is True
    assert payload["api_key"] == "sk-****1234"
    assert payload["model_name"] == "deepseek-chat"


def test_put_llm_toggles_ocr_via_gateway(sys_api, db):
    """设置页的「扫描件用云端 OCR」开关写进 config.yml。"""
    old = config._data.get("ocr_via_gateway", True)
    try:
        resp = sys_api.put("/api/v1/system/llm", json={"ocr_via_gateway": False})
        assert resp.status_code == 200, resp.text
        assert resp.json()["ocr_via_gateway"] is False
        assert config._data["ocr_via_gateway"] is False

        resp = sys_api.put("/api/v1/system/llm", json={"ocr_via_gateway": True})
        assert resp.json()["ocr_via_gateway"] is True
        assert config._data["ocr_via_gateway"] is True
    finally:
        config.update_values({"ocr_via_gateway": old})


def test_ocr_status_endpoint(sys_api, db):
    payload = sys_api.get("/api/v1/system/ocr").json()
    assert payload["effective"] == "mineru"  # 没登录

    _add_account(db)
    payload = sys_api.get("/api/v1/system/ocr").json()
    assert payload["gateway_ready"] is True
    assert payload["effective"] == "gateway"


def test_mineru_settings_expose_ocr_switch(sys_api, db):
    payload = sys_api.get("/api/v1/system/mineru").json()
    assert "ocr_via_gateway" in payload


def test_zhixu_status_reports_gateway_ready(api, db):
    payload = api.get("/api/v1/auth/zhixu/status").json()
    assert payload["gateway_ready"] is False

    _add_account(db)
    payload = api.get("/api/v1/auth/zhixu/status").json()
    assert payload["gateway_ready"] is True
    assert payload["llm_base_url"] == GATEWAY_BASE
    assert GATEWAY_KEY not in payload["api_key_hint"]


# ------------------------------------------------- 5. 换了服务器地址后的网关地址


def _account_on(db, *, base_url: str, llm_base_url: str) -> ZhixuAccount:
    account = ZhixuAccount(
        user_id=1,
        email="u@example.com",
        access_token="tok-1",
        base_url=base_url,
        api_key=GATEWAY_KEY,
        llm_base_url=llm_base_url,
    )
    db.add(account)
    db.commit()
    db.refresh(account)
    return account


def test_llm_base_follows_config_after_zhixu_address_change(db, monkeypatch):
    """USB 反代（127.0.0.1）登录后改成局域网地址：LLM 必须跟着换，否则「同步正常、聊天全挂」。"""
    monkeypatch.setitem(config._data, "zhixu", {"base_url": "http://127.0.0.1:8765"})
    _account_on(db, base_url="http://127.0.0.1:8765", llm_base_url="http://127.0.0.1:8765/v1")
    assert gateway.gateway_credentials(db)[1] == "http://127.0.0.1:8765/v1"

    monkeypatch.setitem(config._data, "zhixu", {"base_url": "http://192.168.50.203:8765"})
    assert gateway.gateway_credentials(db)[1] == "http://192.168.50.203:8765/v1"


def test_llm_base_kept_when_gateway_is_on_another_host(db, monkeypatch):
    """网关和 API 分属不同主机是 zhixu 的合法配置，不能被「重定基」改坏。"""
    monkeypatch.setitem(config._data, "zhixu", {"base_url": "http://192.168.50.203:8765"})
    _account_on(db, base_url="http://zhixu.test", llm_base_url=GATEWAY_BASE)
    assert gateway.gateway_credentials(db)[1] == GATEWAY_BASE


def test_llm_base_override_for_public_gateway_via_tunnel(db, monkeypatch):
    """zhixu 下发的是公网网关地址，本机经反代/隧道访问：必须用覆盖地址。

    症状对照：同步走 ``zhixu.base_url`` 正常，聊天却全 502——因为 LLM 还在打公网。
    """
    monkeypatch.setitem(config._data, "zhixu", {"base_url": "http://127.0.0.1:8769"})
    _account_on(
        db,
        base_url="http://127.0.0.1:8769",
        llm_base_url="http://111.231.255.88:8769/v1",
    )
    monkeypatch.setenv("ZHIXU_GATEWAY_BASE_URL", "http://127.0.0.1:8769/v1/")
    assert gateway.gateway_credentials(db)[1] == "http://127.0.0.1:8769/v1"

    monkeypatch.delenv("ZHIXU_GATEWAY_BASE_URL")
    # 没覆盖时保持原行为（不能乱改分属不同主机的合法配置）
    assert gateway.gateway_credentials(db)[1] == "http://111.231.255.88:8769/v1"


def test_llm_base_untouched_when_address_unchanged(db, monkeypatch):
    monkeypatch.setitem(config._data, "zhixu", {"base_url": "http://127.0.0.1:8765"})
    _account_on(db, base_url="http://127.0.0.1:8765", llm_base_url="http://127.0.0.1:8765/v1")
    assert gateway.aligned_llm_base(gateway.get_gateway_account(db)) == "http://127.0.0.1:8765/v1"


def test_zhixu_status_reports_aligned_llm_base(api, db, monkeypatch):
    """状态接口要报「现在真正会用的地址」，而不是登录时固化的那个。"""
    monkeypatch.setitem(config._data, "zhixu", {"base_url": "http://192.168.50.203:8765"})
    _account_on(db, base_url="http://127.0.0.1:8765", llm_base_url="http://127.0.0.1:8765/v1")

    payload = api.get("/api/v1/auth/zhixu/status").json()
    assert payload["base_url"] == "http://192.168.50.203:8765"
    assert payload["account_base_url"] == "http://127.0.0.1:8765"
    assert payload["stale"] is True  # 仍旧提示需要重新登录
    assert payload["gateway_ready"] is True
    assert payload["llm_base_url"] == "http://192.168.50.203:8765/v1"

