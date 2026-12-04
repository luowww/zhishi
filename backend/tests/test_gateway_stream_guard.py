"""zhixu 网关「流式缺 tool_calls」兜底路径的回归测试。

重点：兜底把非流式结果还原成 chunk 时，**必须把 reasoning_content 一起交回**。
tina 的流式循环靠 ``chunk["reasoning_content"]`` 累积推理并切进「回传模式」，
吞掉它会导致下一轮带 tools 的请求被上游拒绝（400 → 网关 502）。
"""

from __future__ import annotations

import asyncio

import pytest

from src.core.llm import _GatewayStreamGuard


class _Recovery(_GatewayStreamGuard):
    """只测兜底：apredict_no_stream 返回固定 payload。"""

    def __init__(self, payload):
        self.payload = payload

    async def apredict_no_stream(self, **kwargs):  # noqa: D401 - 测试替身
        return self.payload


def _chunks(payload, **kwargs):
    return asyncio.run(_Recovery(payload)._zhishi_recover_via_nonstream({}, **kwargs))


def test_recovery_keeps_reasoning_before_tool_chunks():
    payload = {
        "content": "",
        "reasoning_content": "先查一下天气再回答",
        "tool_calls": [
            {"id": "call_1", "type": "function", "function": {"name": "get_weather", "arguments": '{"city":"北京"}'}}
        ],
    }
    chunks = _chunks(payload)

    first = chunks[0]
    assert first["reasoning_content"] == "先查一下天气再回答"
    assert first["content"] == ""
    # tina 的分支判断：含 reasoning_content 且不能带 tool_* 键
    assert "tool_calls" not in first and "tool_name" not in first and "tool_arguments" not in first
    # 工具调用仍完整还原
    assert chunks[-1]["tool_calls"][0]["function"]["name"] == "get_weather"


def test_recovery_keeps_reasoning_on_content_only_reply():
    payload = {"content": "好的，我来说明一下。", "reasoning_content": "整理一下思路"}
    chunks = _chunks(payload)
    assert [c.get("reasoning_content") for c in chunks if c.get("reasoning_content")] == ["整理一下思路"]
    assert chunks[-1]["content"] == "好的，我来说明一下。"


def test_recovery_does_not_duplicate_reasoning_already_streamed():
    """流里已经给过 reasoning 时不要再补，否则 tina 会把同一段思考累积两次。"""
    payload = {"content": "", "reasoning_content": "想过了", "tool_calls": [
        {"id": "call_1", "type": "function", "function": {"name": "f", "arguments": "{}"}}
    ]}
    chunks = _chunks(payload, stream_saw_reasoning=True)
    assert not any("reasoning_content" in c for c in chunks)
    assert chunks[-1]["tool_calls"]


def test_recovery_without_reasoning_is_unchanged():
    payload = {"content": "", "tool_calls": [
        {"id": "call_1", "type": "function", "function": {"name": "f", "arguments": "{}"}}
    ]}
    chunks = _chunks(payload)
    assert all("reasoning_content" not in c for c in chunks)


def test_recovery_empty_payload_returns_empty():
    assert _chunks({"content": ""}) == []


def test_guard_yields_recovered_chunks_when_stream_is_silent():
    """流里什么都没有（无正文 / 无工具），才触发补取，并把 reasoning 交回去。"""

    api = _Recovery({
        "content": "",
        "reasoning_content": "想一想",
        "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "f", "arguments": "{}"}}],
    })

    async def silent():
        yield {"role": "assistant", "content": ""}

    async def run():
        out = []
        async for c in api._zhishi_guard_stream(silent(), {"tools": [{"type": "function"}]}):
            out.append(c)
        return out

    out = asyncio.run(run())
    assert any("reasoning_content" in c for c in out)
    assert any(c.get("tool_calls") for c in out)


def test_guard_does_not_recover_when_tools_absent():
    """不带 tools 的普通对话：即使流里是空的也不额外发请求（省一次调用）。"""
    calls = []

    class _Counting(_Recovery):
        async def apredict_no_stream(self, **kwargs):
            calls.append(kwargs)
            return {}

    api = _Counting({"content": "x"})

    async def silent():
        yield {"role": "assistant", "content": ""}

    async def run():
        out = []
        async for c in api._zhishi_guard_stream(silent(), {}):
            out.append(c)
        return out

    asyncio.run(run())
    assert calls == []


# ---------------------------------------------------- reasoning_content 兜底补齐


def test_reasoning_field_filled_for_tool_call_messages():
    """线上 400 的形状：assistant 有 content + tool_calls，但没有 reasoning_content。"""
    from src.core.llm import _ensure_reasoning_field

    messages = [
        {"role": "system", "content": "你是知识整理专家"},
        {"role": "user", "content": "文档ID: verify-doc-002"},
        {
            "role": "assistant",
            "content": "我会先检索文档，以了解它的结构和内容。",
            "tool_calls": [
                {"id": "call_1", "type": "function", "function": {"name": "f", "arguments": "{}"}}
            ],
        },
        {"role": "tool", "tool_call_id": "call_1", "content": "[]"},
    ]
    _ensure_reasoning_field(messages)

    assert messages[2]["reasoning_content"] == ""
    # 非 assistant / 无 tool_calls 的消息不动
    assert "reasoning_content" not in messages[1]
    assert "reasoning_content" not in messages[3]


def test_reasoning_field_keeps_existing_value():
    from src.core.llm import _ensure_reasoning_field

    messages = [
        {
            "role": "assistant",
            "content": "",
            "reasoning_content": "先搜目录再作答",
            "tool_calls": [{"id": "c", "type": "function", "function": {"name": "f", "arguments": "{}"}}],
        }
    ]
    _ensure_reasoning_field(messages)
    assert messages[0]["reasoning_content"] == "先搜目录再作答"


def test_reasoning_field_ignores_plain_assistant_and_bad_input():
    from src.core.llm import _ensure_reasoning_field

    messages = [
        {"role": "assistant", "content": "你好"},
        {"role": "user", "content": "hi"},
        "not a dict",
        None,
    ]
    _ensure_reasoning_field(messages)
    assert "reasoning_content" not in messages[0]
    _ensure_reasoning_field(None)  # 不炸
