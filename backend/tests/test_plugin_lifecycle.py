"""P4-F10 生命周期钩子：注册顺序 / 超时 / 异常隔离 / 卸载先于清理 / 启停时序。

覆盖 reviewer 会挑的每一条：

- ``api.on_install / on_enable / on_disable / on_uninstall`` 形状与非法事件；
- 执行顺序（priority 小的先跑、同优先级按注册顺序）稳定；
- 单钩子 5s 超时：超时不阻塞后续钩子，报告如实写 ``timed_out``；
- 异常隔离：一个钩子炸了，后面的照跑；进插件日志 + registry errors；
- 卸载钩子在删除代码/数据**之前**执行（``api/system.delete_plugin`` 调用顺序）；
- 停用钩子在 reload 之前、启用钩子在 reload 之后；
- 卸载/停用钩子失败也继续清理，并在回执里如实说明（不谎报成功）。
"""

from __future__ import annotations

import time
from types import SimpleNamespace

import pytest

from src.core.errors import AppError
from src.plugins import hooks, log_buffer
from src.plugins.api import PluginAPI
from src.plugins.registry import plugin_registry


@pytest.fixture()
def bus():
    """每个用例一份干净的钩子总线 + 插件日志。"""
    hooks.clear()
    log_buffer.clear()
    hooks.reset_stats()
    try:
        yield
    finally:
        hooks.clear()
        hooks.reset_stats()
        log_buffer.clear()


def _raise(exc_type=RuntimeError, message="boom"):
    def _fn(ctx):
        raise exc_type(message)

    return _fn


# ---------------------------------------------------------------- 注册 API


def test_lifecycle_timeout_constant_is_5_seconds():
    assert hooks.LIFECYCLE_TIMEOUT == 5.0
    assert hooks.LIFECYCLE_EVENTS == {"install", "enable", "disable", "uninstall"}


def test_api_registers_all_lifecycle_events(bus):
    """四个装饰器都注册得上；非法事件抛 PLUGIN_LIFECYCLE_INVALID。"""
    api = PluginAPI("demo-lifecycle", permissions=["plugin_data"])

    @api.on_install
    def on_install(ctx):
        pass

    @api.on_enable
    def on_enable(ctx):
        pass

    @api.on_disable
    def on_disable(ctx):
        pass

    @api.on_uninstall
    def on_uninstall(ctx):
        pass

    for event in ("install", "enable", "disable", "uninstall"):
        assert len(hooks.lifecycle_handlers("demo-lifecycle", event)) == 1, event
    assert hooks.lifecycle_events_for("demo-lifecycle") == [
        "disable",
        "enable",
        "install",
        "uninstall",
    ]

    with pytest.raises(AppError) as exc:
        api.lifecycle("boot", lambda ctx: None)
    assert exc.value.code == "PLUGIN_LIFECYCLE_INVALID"


def test_lifecycle_decorator_with_priority(bus):
    api = PluginAPI("prio-plugin", permissions=[])

    @api.on_uninstall(priority=5)
    def first(ctx):
        pass

    @api.on_uninstall(priority=50)
    def second(ctx):
        pass

    assert [fn.__name__ for _p, fn in hooks.lifecycle_handlers("prio-plugin", "uninstall")] == [
        "first",
        "second",
    ]


def test_closed_api_ignores_late_lifecycle_registration(bus):
    """加载超时后 registry 会 close()：之后注册的生命周期钩子必须丢弃。"""
    api = PluginAPI("late", permissions=[])
    api.close()

    @api.on_install
    def hook(ctx):
        pass

    assert hooks.lifecycle_handlers("late", "install") == []


# ---------------------------------------------------------------- 执行语义


def test_lifecycle_runs_by_priority_then_registration_order(bus):
    seen: list[str] = []
    hooks.register_lifecycle("p", "install", lambda ctx: seen.append("late"), priority=200)
    hooks.register_lifecycle("p", "install", lambda ctx: seen.append("first-a"), priority=10)
    hooks.register_lifecycle("p", "install", lambda ctx: seen.append("first-b"), priority=10)

    report = hooks.run_lifecycle("p", "install")

    assert seen == ["first-a", "first-b", "late"]
    assert report["ran"] == 3
    assert report["ok"] is True
    assert [item["status"] for item in report["results"]] == ["ok", "ok", "ok"]


def test_lifecycle_timeout_isolated_and_reported(bus):
    """一个钩子卡死：报告 timed_out、后面的钩子照跑、总耗时约等于超时时间。"""
    hooks.register_lifecycle("slow", "uninstall", lambda ctx: time.sleep(0.6), priority=1)
    after: list[str] = []
    hooks.register_lifecycle("slow", "uninstall", lambda ctx: after.append("after"), priority=2)

    started = time.monotonic()
    report = hooks.run_lifecycle("slow", "uninstall", timeout=0.15)
    elapsed = time.monotonic() - started

    assert report["timed_out"] == 1
    assert report["failed"] == 0
    assert report["ran"] == 2, "超时后必须继续跑下一个钩子"
    assert report["ok"] is False
    assert after == ["after"]
    assert elapsed < 0.6, f"超时后没有及时返回：{elapsed:.2f}s"
    messages = [row["message"] for row in log_buffer.get("slow")]
    assert any("超时" in message for message in messages), messages


def test_lifecycle_exception_isolated_and_logged(bus):
    """一个钩子抛异常：后面的照跑，插件日志里有记录。"""
    hooks.register_lifecycle("boom", "install", _raise(), priority=1)
    seen: list[str] = []
    hooks.register_lifecycle("boom", "install", lambda ctx: seen.append(ctx["plugin_id"]), priority=2)

    report = hooks.run_lifecycle("boom", "install")

    assert report["failed"] == 1
    assert report["ran"] == 2
    assert report["ok"] is False
    assert seen == ["boom"]
    messages = [row["message"] for row in log_buffer.get("boom")]
    assert any("失败" in message and "RuntimeError" in message for message in messages), messages


def test_lifecycle_supports_async_handler(bus):
    """``async def`` 钩子也能执行（在独立线程/事件循环里跑完）。"""
    seen: list[str] = []

    async def hook(ctx):
        seen.append(ctx["event"])

    hooks.register_lifecycle("a", "enable", hook)
    report = hooks.run_lifecycle("a", "enable")

    assert report["ok"] is True
    assert seen == ["enable"]


def test_unregister_plugin_clears_lifecycle(bus):
    hooks.register_lifecycle("p", "install", lambda ctx: None)
    assert hooks.lifecycle_handlers("p", "install")
    hooks.unregister_plugin("p")
    assert hooks.lifecycle_handlers("p", "install") == []
    assert hooks.run_lifecycle("p", "install")["ran"] == 0


# ---------------------------------------------------------------- registry 包装


def test_registry_run_lifecycle_builds_context_and_collects_errors(bus, monkeypatch):
    """registry 负责注入 context（含 data_dir）+ 把失败写进 registry errors。"""
    api = PluginAPI("lc-demo", permissions=[])
    seen: dict = {}
    hooks.register_lifecycle("lc-demo", "uninstall", lambda ctx: seen.update(ctx))
    hooks.register_lifecycle("lc-demo", "uninstall", _raise(message="收尾失败"), priority=2)
    monkeypatch.setitem(plugin_registry._apis, "lc-demo", api)
    errors_before = len(plugin_registry._external_errors)

    report = plugin_registry.run_lifecycle("lc-demo", "uninstall")

    assert seen["plugin_id"] == "lc-demo"
    assert seen["event"] == "uninstall"
    assert seen["data_dir"].replace("\\", "/").endswith("lc-demo/data")
    assert "data_dir_exists" in seen
    # state 位置也给了（未登录为 None，登录后是 state.json 路径）
    assert "state_file" in seen
    assert "state_exists" in seen
    assert report["ran"] == 2
    assert report["failed"] == 1
    assert report["ok"] is False
    new_errors = plugin_registry._external_errors[errors_before:]
    assert any(
        item["plugin_id"] == "lc-demo" and "uninstall" in item["error"] for item in new_errors
    ), new_errors


def test_registry_run_lifecycle_skips_unloaded_plugin(bus):
    """插件没加载（停用/未装）时没有钩子可跑：报告 skipped 且 ok=False，不谎报成功。"""
    report = plugin_registry.run_lifecycle("not-installed-plugin", "uninstall")
    assert report["ran"] == 0
    assert report["skipped"] is True
    assert report["ok"] is False
    assert "未加载" in report["error"]


# ---------------------------------------------------------------- 与启停/卸载的时序


def test_delete_plugin_runs_uninstall_hook_before_cleanup(monkeypatch):
    """卸载钩子必须在 unload 模块 / 清数据 / 删代码之前。"""
    from src.api import system as system_module
    from src.core.config import config
    from src.plugins import external

    order: list[str] = []

    def fake_lifecycle(plugin_id, event, context=None):
        order.append(f"lifecycle:{event}")
        return {"ok": True, "event": event, "ran": 1, "failed": 0, "timed_out": 0, "results": []}

    monkeypatch.setattr(plugin_registry, "run_lifecycle", fake_lifecycle)
    monkeypatch.setattr(external, "unload_plugin_modules", lambda pid: order.append("unload"))
    monkeypatch.setattr(
        system_module,
        "_purge_plugin_local_data",
        lambda pid: order.append("purge") or {"cloud": "deleted", "errors": [], "message": "数据已清理"},
    )
    monkeypatch.setattr(
        external,
        "uninstall",
        lambda pid: order.append("uninstall")
        or {"plugin_id": pid, "removed_code": True, "data_kept": False, "message": "代码已删除"},
    )
    monkeypatch.setattr(plugin_registry, "reload", lambda: order.append("reload"))
    monkeypatch.setattr(plugin_registry, "status", lambda: {"errors": [], "plugins_dir": ""})
    monkeypatch.setattr(type(config), "plugins", property(lambda self: {}))

    result = system_module.delete_plugin("order-demo")

    assert order == ["lifecycle:uninstall", "unload", "purge", "uninstall", "reload"]
    assert result["lifecycle"]["event"] == "uninstall"


def test_delete_plugin_hook_failure_still_cleans_and_reports(monkeypatch):
    """卸载钩子失败：清理照做，但回执明确写失败，不谎报成功。"""
    from src.api import system as system_module
    from src.core.config import config
    from src.plugins import external

    order: list[str] = []

    def failing_lifecycle(plugin_id, event, context=None):
        order.append(f"lifecycle:{event}")
        return {
            "ok": False,
            "ran": 1,
            "failed": 1,
            "timed_out": 0,
            "results": [{"handler": "on_uninstall", "status": "error", "priority": 100}],
        }

    monkeypatch.setattr(plugin_registry, "run_lifecycle", failing_lifecycle)
    monkeypatch.setattr(external, "unload_plugin_modules", lambda pid: order.append("unload"))
    monkeypatch.setattr(
        system_module,
        "_purge_plugin_local_data",
        lambda pid: order.append("purge")
        or {"cloud": "deleted", "errors": [], "message": f"已卸载 {pid}，数据已清理"},
    )
    monkeypatch.setattr(
        external,
        "uninstall",
        lambda pid: order.append("uninstall")
        or {"plugin_id": pid, "removed_code": True, "data_kept": False, "message": "代码已删除"},
    )
    monkeypatch.setattr(plugin_registry, "reload", lambda: order.append("reload"))
    monkeypatch.setattr(plugin_registry, "status", lambda: {"errors": [], "plugins_dir": ""})
    monkeypatch.setattr(type(config), "plugins", property(lambda self: {}))

    result = system_module.delete_plugin("order-demo")

    # 清理没有被跳过
    assert order == ["lifecycle:uninstall", "unload", "purge", "uninstall", "reload"]
    assert result["lifecycle"]["ok"] is False
    assert "钩子执行失败" in result["uninstall"]["message"]
    assert "已卸载" in result["uninstall"]["message"]


def test_legacy_put_endpoint_shares_patch_semantics(monkeypatch):
    """旧前端用 PUT 启停插件：必须和 PATCH 一样触发生命周期钩子。"""
    from src.api import system as system_module

    seen: list[tuple] = []
    monkeypatch.setattr(
        system_module,
        "patch_plugin_enabled",
        lambda plugin_id, body: seen.append((plugin_id, body.enabled)) or {"ok": True},
    )

    result = system_module.set_plugin_enabled("demo", SimpleNamespace(enabled=False))
    assert result == {"ok": True}
    assert seen == [("demo", False)]


def test_api_closed_rejects_data_access(bus):
    """api.close() 之后 data_dir / data / state 必须拒绝，不能重建目录（F10-1/16）。"""
    api = PluginAPI("closed-demo", permissions=["plugin_data", "storage:write"])

    @api.on_uninstall
    def hook(ctx):
        pass

    api.close()
    assert api.closed is True
    with pytest.raises(AppError) as exc:
        _ = api.data_dir
    assert exc.value.code == "PLUGIN_DETACHED"
    with pytest.raises(AppError) as exc:
        _ = api.data
    assert exc.value.code == "PLUGIN_DETACHED"
    with pytest.raises(AppError) as exc:
        _ = api.state
    assert exc.value.code == "PLUGIN_DETACHED"
    # 关闭后注册生命周期/事件钩子仍然 no-op
    hooks.clear()
    assert hooks.lifecycle_handlers("closed-demo", "uninstall") == []


def test_registry_detach_plugin_stops_events_and_tools(bus, monkeypatch):
    """detach = close + 摘监听 + 摘 _apis + 摘工具；事件派发门立刻 false（F10-1）。"""
    from src.plugins import events

    api = PluginAPI("detach-demo", permissions=[events.EVENTS_PERMISSION])
    monkeypatch.setitem(plugin_registry._apis, "detach-demo", api)
    calls: list[dict] = []

    @api.on_event("document.imported")
    def on_doc(payload):
        calls.append(payload)

    assert plugin_registry.event_eligible("detach-demo") is True
    assert hooks.event_handlers_for("document.imported")

    result = plugin_registry.detach_plugin("detach-demo")

    assert result == {"plugin_id": "detach-demo", "detached": True}
    assert api.closed is True
    assert plugin_registry.event_eligible("detach-demo") is False
    assert hooks.event_handlers_for("document.imported") == []
    assert "detach-demo" not in plugin_registry._apis
    # 已 detach 后事件不再进入 handler
    events.emit_async("document.imported", {"document_id": "d1"})
    assert hooks.wait_pending(5.0)
    assert calls == []


def test_delete_plugin_reports_skipped_hook_honestly(monkeypatch):
    """插件未加载（停用后卸载）→ 回执明说"钩子未执行"，不把跳过当成功（F10-5）。"""
    from src.api import system as system_module
    from src.core.config import config
    from src.plugins import external

    def skipped_lifecycle(plugin_id, event, context=None):
        return {
            "plugin_id": plugin_id,
            "event": event,
            "ran": 0,
            "failed": 0,
            "timed_out": 0,
            "ok": False,
            "skipped": True,
            "error": "插件未加载，生命周期钩子未执行",
        }

    monkeypatch.setattr(plugin_registry, "run_lifecycle", skipped_lifecycle)
    monkeypatch.setattr(plugin_registry, "detach_plugin", lambda pid: {"detached": False})
    monkeypatch.setattr(external, "forget_install", lambda pid: None)
    monkeypatch.setattr(external, "unload_plugin_modules", lambda pid: None)
    monkeypatch.setattr(
        system_module,
        "_purge_plugin_local_data",
        lambda pid: {"cloud": "deleted", "errors": [], "message": f"已卸载 {pid}"},
    )
    monkeypatch.setattr(
        external,
        "uninstall",
        lambda pid: {"plugin_id": pid, "removed_code": True, "data_kept": False},
    )
    monkeypatch.setattr(plugin_registry, "reload", lambda: None)
    monkeypatch.setattr(plugin_registry, "status", lambda: {"errors": [], "plugins_dir": ""})
    monkeypatch.setattr(type(config), "plugins", property(lambda self: {}))

    result = system_module.delete_plugin("skipped-demo")
    assert result["lifecycle"]["skipped"] is True
    assert result["lifecycle"]["ok"] is False
    assert "钩子未执行" in result["uninstall"]["message"]


def test_disable_hook_runs_before_reload(monkeypatch):
    from src.api import system as system_module

    order: list[str] = []
    contexts: list[dict] = []

    def fake_lifecycle(plugin_id, event, context=None):
        order.append(f"lifecycle:{event}")
        contexts.append(dict(context or {}))
        return {"ok": True, "event": event, "ran": 0}

    monkeypatch.setattr(plugin_registry, "run_lifecycle", fake_lifecycle)
    monkeypatch.setattr(
        system_module, "_write_plugin_toggle", lambda pid, enabled: order.append(f"toggle:{enabled}")
    )
    monkeypatch.setattr(plugin_registry, "reload", lambda: order.append("reload"))
    monkeypatch.setattr(plugin_registry, "status", lambda: {"errors": [], "plugins_dir": ""})

    result = system_module.patch_plugin_enabled("demo", SimpleNamespace(enabled=False))

    assert order == ["lifecycle:disable", "toggle:False", "reload"]
    assert result["lifecycle"]["event"] == "disable"
    # F10-14：enable/disable ctx 必须带 enabled（文档承诺）
    assert contexts == [{"enabled": False}]


def test_enable_hook_runs_after_reload(monkeypatch):
    from src.api import system as system_module

    order: list[str] = []
    contexts: list[dict] = []

    def fake_lifecycle(plugin_id, event, context=None):
        order.append(f"lifecycle:{event}")
        contexts.append(dict(context or {}))
        return {"ok": True, "event": event, "ran": 0}

    monkeypatch.setattr(plugin_registry, "run_lifecycle", fake_lifecycle)
    monkeypatch.setattr(
        system_module, "_write_plugin_toggle", lambda pid, enabled: order.append(f"toggle:{enabled}")
    )
    monkeypatch.setattr(plugin_registry, "reload", lambda: order.append("reload"))
    monkeypatch.setattr(plugin_registry, "status", lambda: {"errors": [], "plugins_dir": ""})

    result = system_module.patch_plugin_enabled("demo", SimpleNamespace(enabled=True))

    assert order == ["toggle:True", "reload", "lifecycle:enable"]
    assert result["lifecycle"]["event"] == "enable"
    assert contexts == [{"enabled": True}]
