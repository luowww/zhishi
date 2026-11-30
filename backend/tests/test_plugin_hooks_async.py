"""插件钩子总线：异步投递 + 插件工具注入开关的回归测试。

重点验两条容易悄悄坏掉的语义：

1. ``emit_async`` **不能阻塞主流程**（上传/判题在热路径上），
   并且插件抛异常**不能冒到业务代码**；
2. ``config.plugins_agent_tools`` 关闭时，其它 Agent 拿到的工具
   **和改之前完全一样**（否则「出题 Agent 行为不变」这条承诺就是空话）。
"""

from __future__ import annotations

import threading
import time
from types import SimpleNamespace

import pytest

from src.plugins import hooks


@pytest.fixture()
def clean_hooks():
    """每个用例一份干净的钩子总线（别的用例/插件注册不会串味）。"""
    hooks.clear()
    try:
        yield hooks
    finally:
        hooks.wait_pending(5.0)
        hooks.clear()


# ---- emit_async ----


def test_emit_async_does_not_block(clean_hooks):
    """慢钩子（500ms）不能加在调用方身上。"""
    ran = threading.Event()

    def slow(payload):
        time.sleep(0.5)
        ran.set()

    clean_hooks.register("document.parsed", "slow", slow)

    started = time.monotonic()
    fut = clean_hooks.emit_async("document.parsed", {"document_id": "d1"})
    elapsed = time.monotonic() - started

    assert fut is not None
    assert elapsed < 0.2, f"emit_async 阻塞了 {elapsed:.3f}s，热路径会被拖死"
    assert clean_hooks.wait_pending(5.0), "钩子没跑完"
    assert ran.is_set()


def test_emit_async_swallows_exception(clean_hooks, caplog):
    """插件炸了只记日志：不冒到调用方，也不冒到 Future 上。"""

    def boom(payload):
        raise RuntimeError("插件炸了")

    clean_hooks.register("answer.graded", "broken", boom)

    with caplog.at_level("WARNING", logger="src.plugins.hooks"):
        fut = clean_hooks.emit_async("answer.graded", {"question_id": "q1"})
        assert fut is not None
        # 线程池里的异常必须被吞掉：result() 不能抛
        fut.result(timeout=5)
        assert clean_hooks.wait_pending(5.0)

    assert any("answer.graded" in r.message for r in caplog.records)


def test_emit_async_keeps_running_after_one_handler_fails(clean_hooks):
    """一个插件炸了，排在后面的插件照样收到事件。"""
    seen = []

    def boom(payload):
        raise RuntimeError("炸")

    clean_hooks.register("quiz.completed", "broken", boom, priority=1)
    clean_hooks.register("quiz.completed", "ok", lambda p: seen.append(p["session_id"]))

    fut = clean_hooks.emit_async("quiz.completed", {"session_id": "s1"})
    fut.result(timeout=5)
    assert seen == ["s1"]


def test_emit_async_without_handlers_is_free(clean_hooks):
    """没插件时返回 None，且不白起线程。"""
    assert clean_hooks.emit_async("document.uploaded", {"document_id": "d1"}) is None


def test_emit_async_copies_payload(clean_hooks):
    """插件改 payload 不能污染调用方后面还要用的 dict。"""
    done = threading.Event()

    def mutate(payload):
        payload["document_id"] = "被插件改了"
        payload["extra"] = True
        done.set()

    clean_hooks.register("document.uploaded", "mut", mutate)
    payload = {"document_id": "d1"}

    clean_hooks.emit_async("document.uploaded", payload)
    assert done.wait(5)
    clean_hooks.wait_pending(5.0)

    assert payload == {"document_id": "d1"}


def test_emit_still_rewrites_payload(clean_hooks):
    """同步 emit 的「返回 dict 替换 payload」语义不能被异步那条路带偏。"""

    def add(payload):
        return {**payload, "extension": "x"}

    clean_hooks.register("question.presented", "p", add)
    assert clean_hooks.emit("question.presented", {"id": "q1"}) == {
        "id": "q1",
        "extension": "x",
    }


# ---- 插件工具注入开关 ----


@pytest.fixture()
def agent_tools_module(monkeypatch):
    """拿一个和真实插件注册表解耦的 agent_tools（不加载任何插件）。"""
    from src.plugins import agent_tools

    fake_tool = SimpleNamespace(name="english_lookup_word")
    monkeypatch.setattr(agent_tools, "plugin_tools", lambda: [fake_tool])
    monkeypatch.setattr(agent_tools, "plugin_mcp_client", lambda: "fake-client")
    return agent_tools, fake_tool


def test_agent_kwargs_off_keeps_tools_untouched(agent_tools_module, monkeypatch):
    """开关关闭：tools 原样返回（同一个对象），也不塞 mcp_client。"""
    agent_tools, _fake = agent_tools_module
    monkeypatch.setattr(
        agent_tools, "config", SimpleNamespace(plugins_agent_tools=False)
    )

    base = SimpleNamespace(name="question_gen_tools")
    kwargs = agent_tools.plugin_agent_kwargs(base)

    assert kwargs == {"tools": base}
    assert kwargs["tools"] is base, "关闭开关时工具必须原封不动"


def test_agent_kwargs_on_appends_plugin_tools(agent_tools_module, monkeypatch):
    """开关打开：插件工具追加在后面，并带上 MCP client。"""
    agent_tools, fake_tool = agent_tools_module
    monkeypatch.setattr(agent_tools, "config", SimpleNamespace(plugins_agent_tools=True))

    base = SimpleNamespace(name="question_gen_tools")
    kwargs = agent_tools.plugin_agent_kwargs(base)

    assert kwargs["tools"] == [base, fake_tool]
    assert kwargs["mcp_client"] == "fake-client"


def test_agent_kwargs_off_ignores_missing_plugins(agent_tools_module, monkeypatch):
    """开关关闭时连插件注册表都不碰（插件坏了也不能影响出题）。"""
    agent_tools, _fake = agent_tools_module
    monkeypatch.setattr(
        agent_tools, "config", SimpleNamespace(plugins_agent_tools=False)
    )
    called = []
    monkeypatch.setattr(agent_tools, "plugin_tools", lambda: called.append(1) or [])

    assert agent_tools.plugin_agent_kwargs(None) == {"tools": None}
    assert called == []
