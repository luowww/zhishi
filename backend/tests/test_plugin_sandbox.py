"""E3 外部不可信插件进程隔离 v1 回归。

覆盖验收点：

1. 信任分层：``explicit`` / ``allow_unsigned`` 走子进程；``verified`` / ``official``
   仍进程内，行为不变；
2. 沙箱插件加载后 route / tool / 页面 / 提示词门全部可用（提示词被宿主信任门丢弃）；
3. 子进程无法 import 宿主业务模块（``src.core.database`` / ``src.core.config``），
   拿不到 Session/DB；``api.data`` / ``api.state`` / ``api.data_dir`` 经 RPC 回宿主执行；
4. 崩溃隔离：``os._exit`` 后宿主存活、其它插件正常、该插件 status=failed；
5. 超时隔离：单次调用 5s 超时 → 杀子进程 + failed，后续调用 fail-fast；
6. 卸载 / 停用（detach）清理子进程，不留孤儿；
7. reload 能把崩溃的插件重新拉起来（可重启/重载）；
8. 沙箱起不来时 fail-closed（不回退宿主进程内执行）。
"""

from __future__ import annotations

import contextlib
import os
import pathlib
import shutil
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.plugins import external, log_buffer, sandbox
from src.plugins.registry import plugin_registry

_TESTS_PLUGINS = pathlib.Path(__file__).resolve().parent.parent / "tests_plugins"
_PLUGIN_ID = "sandbox-demo"


# ---------------------------------------------------------------- fixtures / helpers


@pytest.fixture()
def installer(monkeypatch):
    """把 tests_plugins/<id> 装进临时 storage，并按插件注入信任依据。"""
    root = external.plugins_root()
    trusts: dict[str, str] = {}
    original_trust_of = external.trust_of

    def _trust(pkg):
        if pkg.plugin_id in trusts:
            return True, trusts[pkg.plugin_id]
        return original_trust_of(pkg)

    # 测试只改被测插件的信任依据；预装官方插件保持 official（否则会被一起送进沙箱）
    monkeypatch.setattr(external, "trust_of", _trust)
    created: list[pathlib.Path] = []

    def _install(plugin_id: str, *, trust: str = "explicit") -> pathlib.Path:
        trusts[plugin_id] = trust
        source = _TESTS_PLUGINS / plugin_id
        target = root / plugin_id
        shutil.rmtree(target, ignore_errors=True)
        shutil.copytree(source, target, ignore=shutil.ignore_patterns("__pycache__", "data"))
        created.append(target)
        return target

    yield _install

    sandbox.manager.stop_all()
    for target in created:
        shutil.rmtree(target, ignore_errors=True)
    plugin_registry.reload()


def _reload_status() -> dict[str, dict]:
    plugin_registry.reload()
    return {item["plugin_id"]: item for item in plugin_registry.status()["external"]}


@contextlib.contextmanager
def _mounted_routes():
    """把当前插件路由挂到一个裸 FastAPI 上（不依赖 main.py 的登录中间件）。"""
    old_app = plugin_registry._app  # noqa: SLF001 - 测试挂载辅助
    old_index = plugin_registry._route_insert_index  # noqa: SLF001
    old_mounted = list(plugin_registry._mounted_routes)  # noqa: SLF001
    try:
        app = FastAPI()
        plugin_registry._route_insert_index = None  # noqa: SLF001
        plugin_registry.mount_routes(app)
        with TestClient(app) as client:
            yield client
    finally:
        plugin_registry._app = old_app  # noqa: SLF001
        plugin_registry._route_insert_index = old_index  # noqa: SLF001
        plugin_registry._mounted_routes = old_mounted  # noqa: SLF001


def _tool(plugin_id: str, name: str):
    api = plugin_registry._apis[plugin_id]  # noqa: SLF001 - 断言工具真的注册了
    return api.tools.get_tool(name)


# ---------------------------------------------------------------- 1. 信任分层


def test_trust_tiers_choose_isolation():
    assert sandbox.should_isolate("explicit")
    assert sandbox.should_isolate("allow_unsigned")
    for basis in ("verified", "official", "builtin", "test", ""):
        assert not sandbox.should_isolate(basis), basis
    assert sandbox.CALL_TIMEOUT == 5.0


def test_verified_plugin_stays_in_process(installer):
    installer("hello", trust="verified")
    status = _reload_status()
    item = status["hello"]

    assert item["state"] == "ready"
    assert "isolation" not in item
    assert sandbox.manager.get("hello") is None
    # 进程内加载：路由 handler 是插件自己的函数，不是沙箱 proxy
    api = plugin_registry._apis["hello"]  # noqa: SLF001
    _path, handler, _methods = api.routes[0]
    assert getattr(handler, "_sandbox_route", None) is None
    with _mounted_routes() as client:
        response = client.get("/api/v1/plugins/hello/ping")
    assert response.status_code == 200
    assert response.json()["reply"] == "pong-v1"


# ---------------------------------------------------------------- 2. 沙箱插件可用性


def test_explicit_plugin_runs_in_subprocess_and_route_works(installer):
    installer(_PLUGIN_ID, trust="explicit")
    status = _reload_status()
    item = status[_PLUGIN_ID]

    assert item["state"] == "ready", item
    isolation = item["isolation"]
    assert isolation["mode"] == "subprocess"
    assert isolation["transport"] == "jsonl"
    assert isolation["alive"] is True
    assert isolation["pid"] and isolation["pid"] != os.getpid()
    assert "/ping" in item["routes"]
    assert "/crash" in item["routes"]
    # 工具名与进程内规则一致：<plugin_id>_<fn>
    assert f"{_PLUGIN_ID}_echo_tool" in item["tools"]
    assert f"{_PLUGIN_ID}_slow_tool" in item["tools"]
    # 页面保留（普通 C2 页），提示词片段被宿主既有信任门丢弃（explicit 不可信）
    assert [page["name"] for page in item["pages"]] == ["demo"]
    assert item["prompt_fragments"] == []
    errors = " ".join(
        str(row.get("error") or "")
        for row in plugin_registry.status()["errors"]
        if row.get("plugin_id") == _PLUGIN_ID
    )
    assert "信任级别不足" in errors

    sandbox_pid = isolation["pid"]
    with _mounted_routes() as client:
        response = client.get("/api/v1/plugins/sandbox-demo/ping")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["ok"] is True
    assert payload["mode"] == "sandbox"
    assert payload["pid"] == sandbox_pid
    assert sandbox_pid != os.getpid()


def test_tool_call_crosses_sandbox(installer):
    installer(_PLUGIN_ID)
    _reload_status()

    tool = _tool(_PLUGIN_ID, f"{_PLUGIN_ID}_echo_tool")
    assert tool(text="hi") == "sandbox-echo:hi"


def test_child_cannot_import_host_business_modules(installer):
    """子进程里 src 只是空壳包：拿不到 database/config/registry。"""
    installer(_PLUGIN_ID)
    _reload_status()
    with _mounted_routes() as client:
        response = client.get("/api/v1/plugins/sandbox-demo/probe")
    assert response.status_code == 200, response.text
    payload = response.json()
    for module in ("src.core.database", "src.core.config", "src.plugins.registry"):
        assert payload[module] in ("ModuleNotFoundError", "ImportError"), (module, payload)
    assert payload["sdk_version"] == "1"
    assert payload["cwd"]  # cwd 不暴露也无所谓；这里只断言探针真的执行了


def test_health_check_and_status_snapshot(installer):
    """健康检查（ping）与 status 顶层 sandbox 段：策略 / 隔离清单 / 安全边界。"""
    installer(_PLUGIN_ID)
    _reload_status()

    assert sandbox.manager.health(_PLUGIN_ID) is True
    snapshot = plugin_registry.status()["sandbox"]
    assert snapshot["enabled"] is True
    assert set(snapshot["policy"]) == {"explicit", "allow_unsigned"}
    assert snapshot["count"] == 1
    assert snapshot["isolated"] == [_PLUGIN_ID]
    assert snapshot["boundary"] == {
        "process": True,
        "same_os_user": True,
        "same_filesystem": True,
        "host_modules": False,
        "host_db": False,
        "os_level_sandbox": False,
    }

    with _mounted_routes() as client:
        assert client.get("/api/v1/plugins/sandbox-demo/crash").status_code == 503
    assert sandbox.manager.health(_PLUGIN_ID) is False


def test_sync_hook_crosses_sandbox(installer):
    """``api.on`` 历史钩子（可改写 payload）也经 RPC 往返；hello 的 greet 是现成例子。"""
    from src.plugins import hooks

    installer("hello")
    _reload_status()
    payload = hooks.emit("question.presented", {"question_id": "q1"})
    # hello 插件里的 greet 通过 add_extension（ImportError 时手写合并）挂 extensions.hello
    assert payload["extensions"]["hello"]["greeting"] == "你好"


# ---------------------------------------------------------------- 3. 数据代理


def test_data_state_and_data_dir_proxy(installer, db, monkeypatch):
    installer(_PLUGIN_ID)
    _reload_status()
    monkeypatch.setattr("src.core.database.current_user_key", lambda: "sandbox-user")

    with _mounted_routes() as client:
        response = client.post("/api/v1/plugins/sandbox-demo/data", json={"key": "k1"})
        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["ok"] is True, payload
        assert payload["value"]["v"] == "sandbox"

        state = client.post("/api/v1/plugins/sandbox-demo/state", json={})
        assert state.status_code == 200, state.text
        assert state.json()["ok"] is True, state.json()

        data_dir = client.get("/api/v1/plugins/sandbox-demo/data-dir")
        assert data_dir.status_code == 200, data_dir.text
        info = data_dir.json()
        assert info["ok"] is True, info
        assert _PLUGIN_ID in info["dir"].replace("\\", "/")

    # 子进程写的数据真的落在宿主 DB 里（由宿主 api.data 执行）
    api = plugin_registry._apis[_PLUGIN_ID]  # noqa: SLF001
    assert api.data.get("sandbox", "k1")["pid"] != os.getpid()


def test_data_proxy_reports_not_logged_in(installer):
    installer(_PLUGIN_ID)
    _reload_status()
    with _mounted_routes() as client:
        response = client.post("/api/v1/plugins/sandbox-demo/data", json={"key": "k"})
    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is False
    assert payload["code"] == "PLUGIN_DATA_NOT_LOGGED_IN"


# ---------------------------------------------------------------- 4. 崩溃隔离


def test_crash_isolated_and_other_plugins_unaffected(installer):
    installer(_PLUGIN_ID)
    installer("hello")
    status = _reload_status()
    assert status[_PLUGIN_ID]["state"] == "ready"
    assert status["hello"]["state"] == "ready"

    with _mounted_routes() as client:
        crashed = client.get("/api/v1/plugins/sandbox-demo/crash")
        assert crashed.status_code == 503, crashed.text

        # 宿主存活，其它沙箱插件正常
        other = client.get("/api/v1/plugins/hello/ping")
        assert other.status_code == 200, other.text
        assert other.json()["reply"] == "pong-v1"

        # crash 后同一插件的调用 fail-fast（不再等 5s）
        started = time.monotonic()
        again = client.get("/api/v1/plugins/sandbox-demo/ping")
        assert again.status_code == 503
        assert time.monotonic() - started < 2.0

    status = {item["plugin_id"]: item for item in plugin_registry.status()["external"]}
    assert status[_PLUGIN_ID]["state"] == "failed"
    assert status[_PLUGIN_ID]["isolation"]["failed"] is True
    assert "崩溃" in status[_PLUGIN_ID]["isolation"]["last_error"]
    assert status["hello"]["state"] == "ready"
    assert sandbox.manager.get("hello") is not None  # hello 也在沙箱里（explicit）
    assert sandbox.manager.get(_PLUGIN_ID).alive is False


# ---------------------------------------------------------------- 5. 超时隔离


def test_call_timeout_5s_marks_failed_and_kills(installer):
    installer(_PLUGIN_ID)
    _reload_status()
    client_handle = sandbox.manager.get(_PLUGIN_ID)
    assert client_handle is not None and client_handle.alive

    with _mounted_routes() as test_client:
        started = time.monotonic()
        response = test_client.get("/api/v1/plugins/sandbox-demo/hang")
        elapsed = time.monotonic() - started

    assert response.status_code == 503, response.text
    assert "超时" in response.json()["detail"]
    assert 4.5 <= elapsed < 9.0, f"应在 5s 左右超时返回，实际 {elapsed:.2f}s"
    assert client_handle.alive is False
    assert client_handle.info()["timeouts"] == 1

    item = {row["plugin_id"]: row for row in plugin_registry.status()["external"]}[_PLUGIN_ID]
    assert item["state"] == "failed"
    assert item["isolation"]["failed"] is True


def test_tool_timeout_isolated(installer):
    installer(_PLUGIN_ID)
    _reload_status()
    tool = _tool(_PLUGIN_ID, f"{_PLUGIN_ID}_slow_tool")
    started = time.monotonic()
    with pytest.raises(RuntimeError) as exc_info:
        tool(text="x")
    elapsed = time.monotonic() - started
    assert "超时" in str(exc_info.value)
    assert 4.5 <= elapsed < 9.0
    item = {row["plugin_id"]: row for row in plugin_registry.status()["external"]}[_PLUGIN_ID]
    assert item["state"] == "failed"


# ---------------------------------------------------------------- 6. 卸载 / 停用清理


def test_unload_stops_sandbox_process(installer):
    target = installer(_PLUGIN_ID)
    _reload_status()
    instance = sandbox.manager.get(_PLUGIN_ID)
    assert instance is not None and instance.alive

    shutil.rmtree(target, ignore_errors=True)
    plugin_registry.reload()

    assert sandbox.manager.get(_PLUGIN_ID) is None
    assert instance.alive is False
    assert (_PLUGIN_ID not in {row["plugin_id"] for row in plugin_registry.status()["external"]})


def test_detach_stops_sandbox_process(installer):
    installer(_PLUGIN_ID)
    _reload_status()
    instance = sandbox.manager.get(_PLUGIN_ID)
    assert instance is not None and instance.alive

    result = plugin_registry.detach_plugin(_PLUGIN_ID)
    assert result["detached"] is True
    assert instance.alive is False
    assert sandbox.manager.get(_PLUGIN_ID) is None


# ---------------------------------------------------------------- 7. 重启 / 重载


def test_reload_restarts_crashed_sandbox_plugin(installer):
    installer(_PLUGIN_ID)
    _reload_status()
    with _mounted_routes() as client:
        assert client.get("/api/v1/plugins/sandbox-demo/ping").status_code == 200
        assert client.get("/api/v1/plugins/sandbox-demo/crash").status_code == 503

    assert {row["plugin_id"]: row for row in plugin_registry.status()["external"]}[_PLUGIN_ID][
        "state"
    ] == "failed"

    plugin_registry.reload()
    status = {item["plugin_id"]: item for item in plugin_registry.status()["external"]}
    item = status[_PLUGIN_ID]
    assert item["state"] == "ready", item
    assert item["isolation"]["starts"] >= 2
    with _mounted_routes() as client:
        response = client.get("/api/v1/plugins/sandbox-demo/ping")
    assert response.status_code == 200
    assert response.json()["mode"] == "sandbox"


# ---------------------------------------------------------------- 8. 生命周期 / 事件 / fail-closed


def test_sandbox_lifecycle_and_events(installer):
    installer("event-demo")
    _reload_status()
    item = {row["plugin_id"]: row for row in plugin_registry.status()["external"]}["event-demo"]
    assert item["state"] == "ready"
    assert item["isolation"]["mode"] == "subprocess"

    log_buffer.clear("event-demo")
    report = plugin_registry.run_lifecycle("event-demo", "install")
    assert report["ok"] is True, report
    assert report["ran"] == 1, report
    messages = [row["message"] for row in log_buffer.get("event-demo")]
    assert any("生命周期 install" in message for message in messages), messages

    from src.plugins import events, hooks

    events.emit_async("document.imported", {"document_id": "doc-sandbox-1"})
    assert hooks.wait_pending(5.0)
    messages = [row["message"] for row in log_buffer.get("event-demo")]
    assert any("收到业务事件" in message for message in messages), messages


def test_sandbox_unavailable_fails_closed(installer):
    """沙箱起不来时必须 failed，绝不偷偷回退宿主进程内执行。"""
    installer(_PLUGIN_ID)
    sandbox.manager.set_enabled(False)
    try:
        plugin_registry.reload()
        item = {row["plugin_id"]: row for row in plugin_registry.status()["external"]}[_PLUGIN_ID]
        assert item["state"] == "failed"
        assert _PLUGIN_ID not in plugin_registry._apis  # noqa: SLF001 - 没有进程内回退
        errors = " ".join(
            str(row.get("error") or "")
            for row in plugin_registry.status()["errors"]
            if row.get("plugin_id") == _PLUGIN_ID
        )
        assert "沙箱" in errors
    finally:
        sandbox.manager.set_enabled(True)
        plugin_registry.reload()
    item = {row["plugin_id"]: row for row in plugin_registry.status()["external"]}[_PLUGIN_ID]
    assert item["state"] == "ready"
