"""event-demo 集成：真实插件包 → 生命周期钩子 → 业务事件 → 卸载先于清理。

用仓库自带的 ``tests_plugins/event-demo``（on_install / on_uninstall 写日志 +
订阅 document.imported）。覆盖：

- 插件加载成功、``events`` / ``storage:write`` 权限生效；
- install 钩子（reload 之后）真实执行：插件日志 + data/ 有记录；
- document.imported 真实派发到插件：插件日志 + data/ 有记录；
- uninstall 钩子在``external.uninstall`` 删除代码之前执行，且能写 data/；
- 安装/卸载接口回执里带 ``lifecycle`` 报告（失败不谎报）。
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import pathlib
import shutil
import threading
import time
import zipfile

import pytest
from starlette.datastructures import Address

from src.core.config import config
from src.plugins import events, external, hooks, log_buffer
from src.plugins.registry import plugin_registry

_DEMO_SRC = pathlib.Path(__file__).resolve().parent.parent / "tests_plugins" / "event-demo"
_PLUGIN_ID = "event-demo"


def _reset_plugin() -> None:
    hooks.wait_pending(5.0)
    hooks.clear()
    shutil.rmtree(external.plugin_dir(_PLUGIN_ID), ignore_errors=True)
    plugin_registry.reload()
    log_buffer.clear(_PLUGIN_ID)


@pytest.fixture()
def installed(monkeypatch):
    """把 event-demo 装进临时 storage/plugins（视为 verified）并 reload 加载。"""
    monkeypatch.setattr(external, "trust_of", lambda pkg: (True, "verified"))
    hooks.clear()
    shutil.rmtree(external.plugin_dir(_PLUGIN_ID), ignore_errors=True)
    shutil.copytree(_DEMO_SRC, external.plugin_dir(_PLUGIN_ID))
    log_buffer.clear(_PLUGIN_ID)
    plugin_registry.reload()
    try:
        yield external.plugin_dir(_PLUGIN_ID)
    finally:
        _reset_plugin()


def _status_item() -> dict:
    status = plugin_registry.status()
    return {item["plugin_id"]: item for item in status["external"]}[_PLUGIN_ID]


class _JsonRequest:
    """从本机请求安装本地目录，与桌面客户端的请求一致。"""

    headers = {"content-type": "application/json"}
    client = Address("127.0.0.1", 30000)

    def __init__(self, body: dict) -> None:
        self._body = body

    async def json(self) -> dict:
        return self._body


def _install_via_endpoint(monkeypatch) -> dict:
    from src.api import system as system_module

    hooks.clear()
    shutil.rmtree(external.plugin_dir(_PLUGIN_ID), ignore_errors=True)
    log_buffer.clear(_PLUGIN_ID)
    return asyncio.run(
        system_module.install_plugin(_JsonRequest({"path": str(_DEMO_SRC)}))
    )


# ---------------------------------------------------------------- 加载 + 生命周期


def test_demo_plugin_loads_with_events_permission(installed):
    item = _status_item()
    assert item["state"] == "ready", item
    assert "events" in item["permissions"]
    # register() 里注册的事件监听在 hooks 表里可见
    assert hooks.describe_events().get("document.imported") == ["event-demo@100"]


def test_install_hook_writes_log_and_data(installed):
    report = plugin_registry.run_lifecycle(
        _PLUGIN_ID,
        "install",
        {"first_install": True, "upgraded": False, "source": "local"},
    )
    assert report["ok"] is True, report
    assert report["ran"] == 1, report

    messages = [row["message"] for row in log_buffer.get(_PLUGIN_ID)]
    assert any("生命周期 install" in message for message in messages), messages

    trace = external.plugin_data_dir(_PLUGIN_ID) / "events.log"
    assert trace.is_file(), "install 钩子应能写 api.data_dir"
    text = trace.read_text(encoding="utf-8")
    assert "install plugin=event-demo" in text
    assert "first_install=True" in text


def test_event_listener_receives_document_imported(installed):
    # 插件加载时已注册监听（register 里 on_event）
    events.emit_async(
        "document.imported",
        {"document_id": "doc-evt-1", "file_name": "讲义.pdf", "page_count": 7},
    )
    assert hooks.wait_pending(5.0)

    messages = [row["message"] for row in log_buffer.get(_PLUGIN_ID)]
    assert any("document.imported" in message and "doc-evt-1" in message for message in messages), messages

    text = (external.plugin_data_dir(_PLUGIN_ID) / "events.log").read_text(encoding="utf-8")
    assert "event=document.imported" in text
    assert "document_id=doc-evt-1" in text


def test_reload_keeps_single_listener(installed):
    """reload 后监听表不重复、事件只投递一次（停用/重载不能叠加）。"""

    def count_lines() -> int:
        path = external.plugin_data_dir(_PLUGIN_ID) / "events.log"
        return len(path.read_text(encoding="utf-8").splitlines()) if path.is_file() else 0

    plugin_registry.reload()
    assert hooks.describe_events().get("document.imported") == ["event-demo@100"]
    before = count_lines()

    events.emit_async("document.imported", {"document_id": "doc-reload"})
    assert hooks.wait_pending(5.0)

    assert count_lines() == before + 1, "reload 后一个事件只应写一行"


# ---------------------------------------------------------------- 卸载先于清理


def test_uninstall_hook_runs_before_code_and_data_removal(installed):
    # 先初始化 data/ 内容
    plugin_registry.run_lifecycle(_PLUGIN_ID, "install", {"first_install": True})
    data_dir = external.plugin_data_dir(_PLUGIN_ID)
    assert data_dir.is_dir()

    # 卸载钩子在 registry 里执行时，代码和 data/ 都还在
    report = plugin_registry.run_lifecycle(_PLUGIN_ID, "uninstall")
    assert report["ok"] is True, report
    assert report["ran"] == 1
    assert (installed / "main.py").is_file()
    assert data_dir.is_dir()
    trace = data_dir / "events.log"
    assert "uninstall plugin=event-demo" in trace.read_text(encoding="utf-8")
    assert "data_dir_exists=True" in trace.read_text(encoding="utf-8")

    # 真正删代码：external.uninstall 保留 data/，所以钩子写的内容仍可核对
    result = external.uninstall(_PLUGIN_ID)
    assert result["removed_code"] is True
    assert not (installed / "main.py").exists()
    assert data_dir.is_dir()
    assert "uninstall" in (data_dir / "events.log").read_text(encoding="utf-8")


# ---------------------------------------------------------------- 接口垂直切片


def test_install_endpoint_runs_install_hook(monkeypatch):
    result = _install_via_endpoint(monkeypatch)
    try:
        assert result["ok"] is True
        assert result["install"]["plugin_id"] == _PLUGIN_ID
        lifecycle = result["lifecycle"]
        assert lifecycle["event"] == "install"
        assert lifecycle["ran"] == 1 and lifecycle["ok"] is True, lifecycle
        messages = [row["message"] for row in log_buffer.get(_PLUGIN_ID)]
        assert any("生命周期 install" in message for message in messages), messages
    finally:
        _reset_plugin()


def test_delete_endpoint_runs_uninstall_hook_and_finishes_cleanup(db, monkeypatch):
    from src.api import system as system_module

    _install_via_endpoint(monkeypatch)
    try:
        assert (external.plugin_dir(_PLUGIN_ID) / "main.py").is_file()
        # 未登录：云端删除待重试，但本地清理必须做完（不谎报云端已删）
        from src.plugins import data_sync

        monkeypatch.setattr(data_sync, "_access_token", lambda _db: None)
        monkeypatch.setattr(
            data_sync,
            "delete_plugin_data_remote",
            lambda _db, _pid: {"ok": False, "reason": "not_logged_in"},
        )
        result = system_module.delete_plugin(_PLUGIN_ID)

        assert result["ok"] is True
        lifecycle = result["lifecycle"]
        assert lifecycle["event"] == "uninstall"
        assert lifecycle["ran"] == 1 and lifecycle["ok"] is True, lifecycle
        messages = [row["message"] for row in log_buffer.get(_PLUGIN_ID)]
        assert any("生命周期 uninstall" in message for message in messages), messages
        # 代码与设备级数据目录都清掉了（delete 接口语义：连带数据删除）
        assert not external.plugin_dir(_PLUGIN_ID).exists()
        assert result["data_cleanup"]["cloud"] == "pending"
    finally:
        _reset_plugin()


def test_delete_endpoint_reports_hook_failure_honestly(monkeypatch):
    """卸载钩子失败：清理照做，回执 message 里明确写失败（不谎报成功）。"""
    from src.api import system as system_module
    from src.plugins import data_sync

    _install_via_endpoint(monkeypatch)
    try:

        def failing_uninstall_hook(plugin_id, event, context=None):
            return {
                "ok": False,
                "event": event,
                "ran": 1,
                "failed": 1,
                "timed_out": 0,
                "results": [{"handler": "on_uninstall", "status": "error", "priority": 100}],
            }

        monkeypatch.setattr(plugin_registry, "run_lifecycle", failing_uninstall_hook)
        monkeypatch.setattr(data_sync, "_access_token", lambda _db: None)
        monkeypatch.setattr(
            data_sync,
            "delete_plugin_data_remote",
            lambda _db, _pid: {"ok": False, "reason": "not_logged_in"},
        )
        result = system_module.delete_plugin(_PLUGIN_ID)

        assert result["lifecycle"]["ok"] is False
        assert "钩子执行失败" in result["uninstall"]["message"]
        # 清理没被跳过
        assert not external.plugin_dir(_PLUGIN_ID).exists()
    finally:
        _reset_plugin()


# ---------------------------------------------------------------- F10-1 teardown 探针


def test_uninstall_teardown_blocks_late_event_writes(db, monkeypatch):
    """卸载 teardown 窗口：已 detach，残留 handler 不能重建 data_dir、事件不再派发。"""
    from src.api import system as system_module

    result = _install_via_endpoint(monkeypatch)
    assert result["lifecycle"]["ran"] == 1
    plugin_api = plugin_registry._apis[_PLUGIN_ID]
    data_dir = external.plugin_data_dir(_PLUGIN_ID)

    started = threading.Event()
    release = threading.Event()
    late_observed: list[str] = []

    def late_handler(payload):
        started.set()
        release.wait(5.0)
        try:
            target = plugin_api.data_dir / "late.txt"
            target.write_text("written after purge", encoding="utf-8")
            late_observed.append("wrote")
        except Exception as exc:  # noqa: BLE001 - 探针记录真实行为
            late_observed.append(str(getattr(exc, "code", type(exc).__name__)))

    hooks.register_event("document.imported", _PLUGIN_ID, late_handler)
    events.emit_async("document.imported", {"document_id": "late-doc"})
    assert started.wait(3.0), "事件 handler 没启动"

    during_purge: list[int] = []
    original_purge = system_module._purge_plugin_local_data

    def purge_with_probe(plugin_id: str) -> dict:
        # 此时插件已 detach：再注册监听/再发事件都不该执行
        hooks.register_event(
            "document.imported", "probe-late", lambda p: during_purge.append(1)
        )
        assert plugin_registry.event_eligible(_PLUGIN_ID) is False
        events.emit_async("document.imported", {"document_id": "during-purge"})
        hooks.wait_pending(0.5)
        return original_purge(plugin_id)

    monkeypatch.setattr(system_module, "_purge_plugin_local_data", purge_with_probe)

    worker = threading.Thread(target=lambda: system_module.delete_plugin(_PLUGIN_ID))
    worker.start()
    time.sleep(0.3)  # 让 delete 进到 detach/purge
    release.set()
    worker.join(15)
    assert not worker.is_alive()
    try:
        assert during_purge == [], "detach 后事件不能再派发"
        assert late_observed and late_observed[0] == "PLUGIN_DETACHED"
        # api.close + 清理后兜底 sweep：目录不能被残留线程重建
        assert not data_dir.exists()
        assert not external.plugin_dir(_PLUGIN_ID).exists()
    finally:
        plugin_api.close()
        _reset_plugin()


def test_delete_clears_trust_ledger_and_blocks_hand_drop(db, monkeypatch):
    """卸载清台账（F10-4）：手工放回同名目录不能复用 verified/explicit 信任。"""
    from src.api import system as system_module
    from src.plugins import data_sync

    _install_via_endpoint(monkeypatch)
    ledger_path = external.plugins_root() / external.TRUST_FILE
    assert ledger_path.is_file()
    assert _PLUGIN_ID in json.loads(ledger_path.read_text(encoding="utf-8"))

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: None)
    monkeypatch.setattr(
        data_sync,
        "delete_plugin_data_remote",
        lambda _db, _pid: {"ok": False, "reason": "not_logged_in"},
    )
    system_module.delete_plugin(_PLUGIN_ID)

    ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
    assert _PLUGIN_ID not in ledger, "卸载后安装台账必须没有该插件"

    # 手工把同名目录丢回去：没有台账 + 未签名 → 不可信，不会加载
    shutil.copytree(_DEMO_SRC, external.plugin_dir(_PLUGIN_ID))
    pkg = next(
        item for item in external.iter_external() if item.plugin_id == _PLUGIN_ID
    )
    trusted, basis = external.trust_of(pkg)
    assert trusted is False
    assert basis == "untrusted"
    _reset_plugin()


# ---------------------------------------------------------------- F10-2 市场安装


def _demo_zip_bytes() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name in ("plugin.json", "main.py"):
            zf.write(_DEMO_SRC / name, arcname=name)
    return buf.getvalue()


def test_install_endpoint_does_not_block_event_loop(monkeypatch):
    """install 钩子在 async 端点里必须放线程池执行（F10-12：不能停摆事件循环）。"""
    from src.api import system as system_module

    ticks = 0

    def slow_lifecycle(plugin_id, event, context=None):
        time.sleep(0.25)  # 模拟慢 install 钩子
        return {
            "ok": True,
            "event": event,
            "ran": 1,
            "failed": 0,
            "timed_out": 0,
            "results": [],
            "errors": [],
        }

    monkeypatch.setattr(plugin_registry, "run_lifecycle", slow_lifecycle)
    hooks.clear()
    shutil.rmtree(external.plugin_dir(_PLUGIN_ID), ignore_errors=True)

    async def main():
        nonlocal ticks
        stop = False

        async def ticker():
            nonlocal ticks
            while not stop:
                ticks += 1
                await asyncio.sleep(0.02)

        task = asyncio.create_task(ticker())
        try:
            result = await system_module.install_plugin(
                _JsonRequest({"path": str(_DEMO_SRC)})
            )
        finally:
            stop = True
            await task
        return result

    try:
        result = asyncio.run(main())
        assert result["lifecycle"]["event"] == "install"
        assert ticks >= 5, "install 钩子阻塞了事件循环（期间 ticker 跑不动）"
    finally:
        _reset_plugin()


def test_market_install_runs_install_hook_and_clears_purge_markers(db, monkeypatch):
    """市场安装是主路径：也要跑 install 钩子、回执带 lifecycle、清卸载标记（F10-2）。"""
    from src.api import system as system_module
    from src.plugins import data_store, market_client

    content = _demo_zip_bytes()
    digest = hashlib.sha256(content).hexdigest()

    def fake_download(plugin_id: str, version=None) -> dict:
        return {"content": content, "sha256": digest, "version": "0.1.0"}

    monkeypatch.setattr(market_client, "download_package", fake_download)
    hooks.clear()
    shutil.rmtree(external.plugin_dir(_PLUGIN_ID), ignore_errors=True)
    log_buffer.clear(_PLUGIN_ID)
    # 模拟"以前卸载过"：留下待删标记
    data_store.enqueue_plugin_purge(db, _PLUGIN_ID)
    data_store.mark_device_plugin_uninstalled(_PLUGIN_ID)

    try:
        result = system_module.install_from_market({"plugin_id": _PLUGIN_ID})

        assert result["ok"] is True
        lifecycle = result["lifecycle"]
        assert lifecycle["event"] == "install"
        assert lifecycle["ran"] == 1 and lifecycle["ok"] is True, lifecycle
        messages = [row["message"] for row in log_buffer.get(_PLUGIN_ID)]
        assert any("生命周期 install" in message for message in messages), messages
        # 重装要撤销旧卸载标记，避免下次登录把新数据再删一遍
        assert data_store.list_pending_plugin_purges(db) == []
        assert data_store.list_device_plugin_uninstalled() == []
        item = next(
            p for p in plugin_registry.status()["external"] if p["plugin_id"] == _PLUGIN_ID
        )
        assert item["state"] == "ready"
    finally:
        _reset_plugin()
