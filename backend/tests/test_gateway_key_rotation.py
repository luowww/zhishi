"""回归：短效网关 Key 续期时，长任务/长对话不能继续使用已吊销的旧 Key。"""

from __future__ import annotations

import json
from functools import partial

import httpx
import pytest

from src.core.errors import AppError


@pytest.mark.asyncio
@pytest.mark.parametrize("multimodal", [False, True], ids=["text", "multimodal"])
@pytest.mark.parametrize("guard_source", [None, "env", "config"], ids=["default", "env", "config"])
async def test_llm_stream_uses_current_credentials_and_only_resends_when_enabled(
    monkeypatch, multimodal, guard_source
):
    from src.core.config import config
    from src.core.llm import _GatewayDeviceHeader, _GatewayStreamGuard, create_llm
    from src.services import gateway, sync

    monkeypatch.delenv("ZHISHI_GATEWAY_STREAM_GUARD", raising=False)
    monkeypatch.delitem(config._data, "gateway_stream_guard", raising=False)
    if guard_source == "env":
        monkeypatch.setenv("ZHISHI_GATEWAY_STREAM_GUARD", "1")
    elif guard_source == "config":
        monkeypatch.setitem(config._data, "gateway_stream_guard", True)

    key = "initial-key"
    monkeypatch.setattr(
        gateway,
        "gateway_credentials",
        lambda db=None: (key, "https://gateway.test/v1"),
    )
    monkeypatch.setattr(sync, "device_id", lambda: "test-device")
    api = create_llm(multimodal=multimodal)
    assert isinstance(api, _GatewayDeviceHeader)
    guard_enabled = guard_source is not None
    assert isinstance(api, _GatewayStreamGuard) is guard_enabled

    calls = []
    tool_call = {
        "id": "call_1",
        "type": "function",
        "function": {"name": "lookup", "arguments": "{}"},
    }

    def respond(request):
        payload = json.loads(request.content)
        calls.append((payload, request.headers["Authorization"], request.headers["X-Device-Id"]))
        if not payload["stream"]:
            return httpx.Response(200, json={"choices": [{"message": {"content": "补取结果"}}]})
        if len(calls) == 1:
            choice = {"delta": {"tool_calls": [{"index": 0, **tool_call}]}, "finish_reason": "tool_calls"}
        else:
            choice = {"delta": {}, "finish_reason": "stop"}
        event = json.dumps({"choices": [choice]})
        return httpx.Response(200, text=f"data: {event}\n\ndata: [DONE]\n\n")

    tools = [{"type": "function", "function": {"name": "lookup", "parameters": {"type": "object"}}}]
    transport = httpx.MockTransport(respond)
    async with httpx.AsyncClient(transport=transport) as client:
        # Tina 的多模态非流式接口会临时创建自己的客户端。
        monkeypatch.setattr(httpx, "AsyncClient", partial(httpx.AsyncClient, transport=transport))
        monkeypatch.setattr(api, "_async_client", client)
        stream = await api.apredict(input_text="查找资料", tools=tools, stream=True)
        first_round = [chunk async for chunk in stream]
        assert first_round[-1]["tool_calls"][0]["id"] == "call_1"
        assert len(calls) == 1

        key = "renewed-key"
        messages = [
            {"role": "user", "content": "查找资料"},
            {"role": "assistant", "content": "", "tool_calls": [tool_call]},
            {"role": "tool", "tool_call_id": "call_1", "content": "结果"},
        ]
        stream = await api.apredict(messages=messages, tools=tools, stream=True)
        second_round = [chunk async for chunk in stream]

    expected_requests = [(True, "Bearer initial-key"), (True, "Bearer renewed-key")]
    if guard_enabled:
        expected_requests.append((False, "Bearer renewed-key"))
    assert [(payload["stream"], auth) for payload, auth, _ in calls] == expected_requests
    assert all(device == "test-device" for _, _, device in calls)
    for payload, _, _ in calls[1:]:
        assistant_message = next(message for message in payload["messages"] if message["role"] == "assistant")
        assert assistant_message["reasoning_content"] == ""
    assert any(chunk.get("content") == "补取结果" for chunk in second_round) is guard_enabled


@pytest.mark.asyncio
@pytest.mark.parametrize("multimodal", [False, True], ids=["text", "multimodal"])
async def test_llm_stream_retry_refreshes_rotated_gateway_key(monkeypatch, multimodal):
    """流式首包前触发瞬时网络错误重试时，第二次物理发送必须读取轮换后的最新短效 key。"""
    import asyncio
    from src.core.llm import create_llm
    from src.services import gateway, sync

    key = "key-before-retry"
    monkeypatch.setattr(
        gateway,
        "gateway_credentials",
        lambda db=None: (key, "https://gateway.test/v1"),
    )
    monkeypatch.setattr(sync, "device_id", lambda: "retry-device")

    async def fast_sleep(_delay):
        return None

    monkeypatch.setattr(asyncio, "sleep", fast_sleep)

    api = create_llm(multimodal=multimodal)
    seen_auth: list[str] = []

    def respond(request):
        nonlocal key
        seen_auth.append(request.headers["Authorization"])
        if len(seen_auth) == 1:
            key = "key-after-retry"
            raise httpx.ReadError("simulated disconnect", request=request)
        event = json.dumps({"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]})
        return httpx.Response(200, text=f"data: {event}\n\ndata: [DONE]\n\n")

    transport = httpx.MockTransport(respond)
    async with httpx.AsyncClient(transport=transport) as client:
        monkeypatch.setattr(api, "_async_client", client)
        stream = await api.apredict(input_text="测试重试", stream=True)
        chunks = [chunk async for chunk in stream]

    assert seen_auth == ["Bearer key-before-retry", "Bearer key-after-retry"]
    assert any(chunk.get("content") == "ok" for chunk in chunks)


def test_ocr_401_retries_with_fresh_gateway_key(monkeypatch):
    from src.services import gateway
    from src.services.mineru import MineruService

    creds = iter(
        [
            ("stale-key", "http://gateway.test/v1"),  # 入口检查
            ("stale-key", "http://gateway.test/v1"),  # 第一次请求
            ("fresh-key", "http://gateway.test/v1"),  # 401 后重取
        ]
    )
    seen: list[str] = []

    monkeypatch.setattr(gateway, "gateway_credentials", lambda db=None: next(creds))

    svc = MineruService()

    def fake_ocr(api_key, base_url, data, filename):
        seen.append(api_key)
        if api_key == "stale-key":
            raise AppError("无效的 API Key", status_code=401)
        return {"page_mds": [{"page": 1, "markdown": "ok"}], "images": {}}

    monkeypatch.setattr(svc, "_gateway_ocr_call", fake_ocr)
    result = svc._parse_pdf_via_gateway(b"not-a-real-pdf", filename="scan.pdf")

    assert seen == ["stale-key", "fresh-key"]
    assert result["page_mds"][0]["markdown"] == "ok"


@pytest.mark.asyncio
@pytest.mark.parametrize("multimodal", [False, True], ids=["text", "multimodal"])
async def test_llm_injects_default_and_scenario_max_tokens_without_overriding_explicit(
    monkeypatch, multimodal
):
    """默认注入 DEFAULT_CHAT_MAX_TOKENS，长输出场景注入 LONG_OUTPUT_MAX_TOKENS，调用方显式传参优先。"""
    from src.core.llm import DEFAULT_CHAT_MAX_TOKENS, LONG_OUTPUT_MAX_TOKENS, create_llm
    from src.services import gateway, sync

    monkeypatch.setattr(
        gateway,
        "gateway_credentials",
        lambda db=None: ("test-key", "https://gateway.test/v1"),
    )
    monkeypatch.setattr(sync, "device_id", lambda: "budget-device")

    seen_max_tokens: list[int | None] = []

    def respond(request):
        payload = json.loads(request.content)
        seen_max_tokens.append(payload.get("max_tokens"))
        event = json.dumps({"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]})
        return httpx.Response(200, text=f"data: {event}\n\ndata: [DONE]\n\n")

    transport = httpx.MockTransport(respond)
    async with httpx.AsyncClient(transport=transport) as client:
        default_api = create_llm(multimodal=multimodal)
        monkeypatch.setattr(default_api, "_async_client", client)
        _ = [c async for c in await default_api.apredict(input_text="普通对话", stream=True)]
        _ = [c async for c in await default_api.apredict(input_text="记忆摘要", stream=True, max_tokens=800)]

        long_api = create_llm(multimodal=multimodal, max_tokens=LONG_OUTPUT_MAX_TOKENS)
        monkeypatch.setattr(long_api, "_async_client", client)
        _ = [c async for c in await long_api.apredict(input_text="出题", stream=True)]

    assert seen_max_tokens == [DEFAULT_CHAT_MAX_TOKENS, 800, LONG_OUTPUT_MAX_TOKENS]

    with pytest.raises(ValueError):
        create_llm(multimodal=multimodal, max_tokens=0)
    with pytest.raises(ValueError):
        create_llm(multimodal=multimodal, max_tokens=False)
