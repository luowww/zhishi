"""网关内模型切换（Issue #24）。

覆盖：
- 模型目录只含网关 model_id 与展示信息（无供应商地址 / 密钥 / 费用字段）；
- 切换模型只改 ``config.yml`` 的 ``gateway_model``，沿用同一网关凭据与地址；
- 新请求（文本/多模态、流式/非流式）携带选中模型；
- 直连模式与第三方 API Key 写入路径已移除；
- 网关拒绝模型时给出明确提示且不自动回退默认模型；
- 重启后回显（重读 config.yml）与切回默认模型。
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from src.api import system as system_api
from src.core import tina_env
from src.core.config import config
from src.core.database import get_db
from src.core.errors import AppError
from src.core.llm import create_agent, create_llm, format_agent_error
from src.models import ZhixuAccount
from src.services import gateway, llm_models, sync

GATEWAY_KEY = "sk-zhixu-abcdefgh1234"
GATEWAY_BASE = "https://gw.zhixu.test/v1"
MODEL_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")


@pytest.fixture()
def sys_api(db):
    app = FastAPI()
    app.include_router(system_api.router)

    @app.exception_handler(AppError)
    async def _handler(request, exc: AppError):  # noqa: ARG001
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.message, "code": exc.code})

    app.dependency_overrides[get_db] = lambda: (yield db)
    with TestClient(app) as client:
        yield client


@pytest.fixture()
def env_store(monkeypatch):
    """隔离 tina.env：记录写入，断言切换模型不会碰任何密钥字段。"""
    store: dict[str, str] = {}

    def _read(path=None):  # noqa: ARG001
        return dict(store)

    def _write(updates, path=None):  # noqa: ARG001
        for key, value in updates.items():
            store[str(key)] = str(value)

    monkeypatch.setattr(tina_env, "read_env", _read)
    monkeypatch.setattr(tina_env, "write_env", _write)
    return store


@pytest.fixture(autouse=True)
def _isolate_config(monkeypatch):
    """每个用例前后还原 config 内存与临时 config.yml，并清掉环境变量覆盖。"""
    monkeypatch.delenv("ZHIXU_GATEWAY_MODEL", raising=False)
    snapshot_data = dict(config._data)
    path: Path = config.config_path()
    original_text = path.read_text(encoding="utf-8") if path.is_file() else None
    yield
    config._data.clear()
    config._data.update(snapshot_data)
    if original_text is None:
        if path.is_file():
            path.unlink()
    else:
        path.write_text(original_text, encoding="utf-8")


def _add_account(db):
    account = ZhixuAccount(
        user_id=1,
        email="u@example.com",
        access_token="tok-1",
        base_url="http://zhixu.test",
        api_key=GATEWAY_KEY,
        llm_base_url=GATEWAY_BASE,
    )
    db.add(account)
    db.commit()
    db.refresh(account)
    return account


def test_model_catalog_only_has_gateway_model_ids(sys_api, env_store, db):
    _add_account(db)
    resp = sys_api.get("/api/v1/system/llm")
    assert resp.status_code == 200, resp.text
    payload = resp.json()

    # 未选择模型时沿用现有默认模型
    assert payload["provider"] == "gateway"
    assert payload["model_name"] == "deepseek-flash"
    assert payload["model_source"] == "default"
    assert payload["base_url"] == GATEWAY_BASE

    models = payload["models"]
    assert len(models) == 4
    # DeepSeek 为首要/默认，排第一且标记推荐
    first = models[0]
    assert first["model_id"] == "deepseek-flash"
    assert first["display_name"] == "DeepSeek-Flash"
    assert first["provider_id"] == "deepseek"
    assert first["recommended"] is True
    assert first["default"] is True
    assert {item["provider_id"] for item in models} == {"deepseek", "zhipu", "qwen", "minimax"}
    assert all(item["recommended"] is False for item in models[1:])

    # 目录只展示模型名与供应商；供应商地址、密钥、费用字段不得再出现
    for item in models:
        assert set(item) == {
            "model_id",
            "display_name",
            "provider_id",
            "provider_name",
            "tags",
            "recommended",
            "default",
        }
        assert MODEL_ID_RE.match(item["model_id"]), item["model_id"]
        assert "base_url" not in item
        assert "pricing" not in item
        assert "api_key" not in item
    assert "mode" not in payload
    assert "direct_ready" not in payload


def test_switch_model_keeps_same_gateway_credentials_and_key(sys_api, env_store, db):
    _add_account(db)
    before = sys_api.get("/api/v1/system/llm").json()
    assert before["model_name"] == "deepseek-flash"

    resp = sys_api.put("/api/v1/system/llm", json={"model_id": "glm-5.3-flash"})
    assert resp.status_code == 200, resp.text
    payload = resp.json()
    assert payload["provider"] == "gateway"
    assert payload["model_name"] == "glm-5.3-flash"
    assert payload["model_source"] == "config"
    # 网关地址、短效 Key、邮箱完全不变
    assert payload["base_url"] == before["base_url"] == GATEWAY_BASE
    assert payload["api_key"] == before["api_key"]
    assert payload["gateway_email"] == "u@example.com"
    # 模型名写入 config.yml，不碰 tina.env（不保存任何第三方密钥/地址）
    assert config._data["gateway_model"] == "glm-5.3-flash"
    assert env_store == {}
    assert gateway.resolve_llm_config(db) == (GATEWAY_KEY, GATEWAY_BASE, "glm-5.3-flash")

    # 再切到另一家供应商的模型：仍是同一把网关 Key / 同一网关地址
    second = sys_api.put("/api/v1/system/llm", json={"model_id": "qwen3.8-flash"})
    assert second.status_code == 200, second.text
    assert second.json()["model_name"] == "qwen3.8-flash"
    assert second.json()["api_key"] == before["api_key"]
    assert gateway.resolve_llm_config(db) == (GATEWAY_KEY, GATEWAY_BASE, "qwen3.8-flash")
    assert env_store == {}

    # 切回默认模型
    back = sys_api.put("/api/v1/system/llm", json={"model_id": "deepseek-flash"})
    assert back.status_code == 200, back.text
    assert back.json()["model_name"] == "deepseek-flash"
    assert gateway.resolve_llm_config(db) == (GATEWAY_KEY, GATEWAY_BASE, "deepseek-flash")


def test_new_requests_carry_selected_model_for_text_multimodal_stream_and_agent(
    sys_api, env_store, db, monkeypatch
):
    _add_account(db)
    assert sys_api.put("/api/v1/system/llm", json={"model_id": "glm-5.3-flash"}).status_code == 200

    # 文本 / 多模态客户端都指向同一个网关与同一把 Key，只换 model
    for multimodal in (False, True):
        llm = create_llm(multimodal=multimodal)
        assert llm.model == "glm-5.3-flash"
        assert llm.base_url == f"{GATEWAY_BASE}/chat/completions"
        assert type(llm).__name__ != "_DirectBaseAPI"
        assert llm._BaseAPI__api_key == GATEWAY_KEY  # noqa: SLF001
        # 流式与非流式请求体都携带选中的模型名
        for stream in (True, False):
            body = llm._prepare_payload(  # noqa: SLF001
                messages=[{"role": "user", "content": "hi"}],
                temperature=1.0,
                top_p=0.9,
                stream=stream,
            )
            assert body["model"] == "glm-5.3-flash"

    # 聊天 / 出题等 Agent 入口同样拿到选中模型
    assert create_agent().llm.model == "glm-5.3-flash"
    assert create_agent(multimodal=True).llm.model == "glm-5.3-flash"


def test_gateway_rejecting_model_is_reported_without_fallback(sys_api, env_store, db, monkeypatch):
    import asyncio

    _add_account(db)
    assert sys_api.put("/api/v1/system/llm", json={"model_id": "glm-5.3-flash"}).status_code == 200
    monkeypatch.setattr(sync, "device_id", lambda: "test-device")

    calls: list[tuple[dict, str]] = []

    def respond(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        calls.append((body, request.headers["Authorization"]))
        return httpx.Response(
            400,
            json={"detail": {"code": "MODEL_NOT_AVAILABLE", "message": "该模型当前不可用"}},
        )

    async def _call() -> BaseException | None:
        api = create_llm()
        transport = httpx.MockTransport(respond)
        async with httpx.AsyncClient(transport=transport) as client:
            monkeypatch.setattr(api, "_async_client", client)
            try:
                stream = await api.apredict(input_text="你好", stream=True)
                async for _chunk in stream:
                    pass
            except BaseException as exc:  # noqa: BLE001 - 捕获真实调用抛出的异常
                return exc
        return None

    caught = asyncio.run(_call())
    assert caught is not None, "网关 400 必须向上报错"
    # 只发了一次请求，没有自动换默认模型重试 / 绕过网关
    assert len(calls) == 1
    assert calls[0][0]["model"] == "glm-5.3-flash"
    assert calls[0][1] == f"Bearer {GATEWAY_KEY}"
    message = format_agent_error(caught)
    assert "当前模型不可用（glm-5.3-flash）" in message
    assert "该模型当前不可用" in message
    assert "设置" in message


def test_model_unavailable_error_message_other_shapes(monkeypatch):
    class FakeAPIError(Exception):
        def __init__(self, payload):
            super().__init__("API request failed")
            self.error_details = json.dumps(payload, ensure_ascii=False)

    monkeypatch.setitem(config._data, "gateway_model", "minimax-m3.1-flash")
    # FastAPI 顶层平铺 + detail
    exc = FakeAPIError({"code": "MODEL_FORBIDDEN", "message": "当前账号无权使用该模型", "detail": {"code": "MODEL_FORBIDDEN"}})
    msg = format_agent_error(exc)
    assert "当前模型不可用（minimax-m3.1-flash）" in msg
    assert "当前账号无权使用该模型" in msg
    # 计费单价未配置
    exc2 = FakeAPIError({"detail": {"code": "model_price_unavailable", "message": "该模型尚未配置完整计费价格"}})
    assert "该模型尚未配置完整计费价格" in format_agent_error(exc2)
    # 普通网关错误保持原文，不被模型提示覆盖
    other = FakeAPIError({"error": {"message": "请求过于频繁（1 次/分钟）"}})
    assert format_agent_error(other) == "请求过于频繁（1 次/分钟）"


def test_direct_mode_and_provider_keys_removed(sys_api, env_store, db):
    _add_account(db)
    # 旧客户端带 mode=direct / 第三方 Key：直接拒绝，不写 tina.env 也不改 config
    resp = sys_api.put(
        "/api/v1/system/llm",
        json={
            "mode": "direct",
            "provider_id": "zhipu",
            "model_id": "glm-5.3-flash",
            "api_key": "sk-zhipu-test-key-5678",
            "base_url": "https://open.bigmodel.cn/api/paas/v4",
        },
    )
    assert resp.status_code == 400
    body = resp.json()
    assert body["code"] == "LLM_DIRECT_MODE_REMOVED"
    assert "直连" in body["detail"]
    assert "sk-zhipu-test-key-5678" not in resp.text
    assert env_store == {}
    assert config.gateway_model == "deepseek-flash"
    assert "gateway_model" not in config._data or config._data["gateway_model"] == "deepseek-flash"

    # 空模型 / 不支持的模型（包括供应商大小写原名，网关只认小写 slug）
    empty = sys_api.put("/api/v1/system/llm", json={"model_id": ""})
    assert empty.status_code == 400
    assert empty.json()["code"] == "LLM_MODEL_REQUIRED"

    for bad in ("no-such-model", "MiniMax-M3.1-Flash", "deepseek:deepseek-flash"):
        bad_resp = sys_api.put("/api/v1/system/llm", json={"model_id": bad})
        assert bad_resp.status_code == 400, bad
        assert bad_resp.json()["code"] == "LLM_MODEL_UNSUPPORTED"
    assert config.gateway_model == "deepseek-flash"


def test_env_override_wins_and_blocks_settings_override(sys_api, env_store, db, monkeypatch):
    _add_account(db)
    monkeypatch.setenv("ZHIXU_GATEWAY_MODEL", "glm-5.3-flash")
    payload = sys_api.get("/api/v1/system/llm").json()
    assert payload["model_name"] == "glm-5.3-flash"
    assert payload["model_source"] == "env"

    locked = sys_api.put("/api/v1/system/llm", json={"model_id": "qwen3.8-flash"})
    assert locked.status_code == 409
    assert locked.json()["code"] == "LLM_MODEL_ENV_LOCKED"
    assert config.gateway_model == "glm-5.3-flash"

    # 选择与环境变量一致的模型时允许（幂等，不写 config）
    same = sys_api.put("/api/v1/system/llm", json={"model_id": "glm-5.3-flash"})
    assert same.status_code == 200, same.text
    assert "gateway_model" not in config._data


def test_selected_model_persists_across_restart_and_default_fallback(sys_api, env_store, db):
    _add_account(db)
    resp = sys_api.put("/api/v1/system/llm", json={"model_id": "minimax-m3.1-flash"})
    assert resp.status_code == 200, resp.text

    # config.yml 已落盘，重启重读配置后仍回显选中模型
    path = config.config_path()
    assert "minimax-m3.1-flash" in path.read_text(encoding="utf-8")
    config.reload()
    assert config.gateway_model == "minimax-m3.1-flash"
    after_restart = sys_api.get("/api/v1/system/llm").json()
    assert after_restart["model_name"] == "minimax-m3.1-flash"
    assert after_restart["model_source"] == "config"
    assert gateway.resolve_llm_config(db)[2] == "minimax-m3.1-flash"

    # 没有任何配置时（未选择模型）沿用默认 deepseek-flash
    config._data.pop("gateway_model", None)
    assert gateway.resolve_llm_config(db)[2] == "deepseek-flash"
    assert llm_models.default_model_id() == "deepseek-flash"
