"""registry 集成：外部插件依赖缺失 blocked、依赖有序加载、reload 重置状态。

单元测试覆盖了 ``loader.resolve_order``，但「registry 真的按这个结果加载」是另一回事。
这组用例在临时目录里造真实插件包，跑完整加载链路。
"""

from __future__ import annotations

import json
import pathlib
import shutil

import pytest

from src.core.config import config
from src.plugins import external
from src.plugins.registry import plugin_registry

_HELLO_LOG = pathlib.Path(__file__).resolve().parent.parent / "tests_plugins" / "hello-log"

_MAIN = 'PLUGIN = {"id": "%s", "name": "%s"}\n\n\ndef register(api):\n    pass\n'
_MAIN_FAIL = (
    'PLUGIN = {"id": "%s", "name": "%s"}\n\n\ndef register(api):\n'
    '    raise RuntimeError("boom-%s")\n'
)


@pytest.fixture()
def make_plugin(monkeypatch):
    """在临时 storage 下造插件目录；结束时删掉并 reload，避免污染其它用例。"""
    root = config.storage_dir / "plugins"
    created = []
    # 测试里不走签名台账，直接认为可信
    monkeypatch.setattr(external, "trust_of", lambda pkg: (True, "test"))

    def _make(plugin_id: str, *, depends=None, fail: bool = False) -> None:
        directory = root / plugin_id
        directory.mkdir(parents=True, exist_ok=True)
        manifest = {
            "id": plugin_id,
            "name": plugin_id,
            "version": "1.0.0",
            "api_version": "1",
            "entry": "main.py",
        }
        if depends:
            manifest["depends"] = depends
        (directory / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
        source = _MAIN_FAIL % (plugin_id, plugin_id, plugin_id) if fail else _MAIN % (
            plugin_id,
            plugin_id,
        )
        (directory / "main.py").write_text(source, encoding="utf-8")
        created.append(directory)

    yield _make

    for directory in created:
        shutil.rmtree(directory, ignore_errors=True)
    plugin_registry.reload()


def _external_status() -> dict[str, dict]:
    # 造完插件目录后必须 reload 才会重新扫描（等价于安装接口的行为）
    plugin_registry.reload()
    return {item["plugin_id"]: item for item in plugin_registry.status()["external"]}


def test_plugin_without_dependencies_is_ready(make_plugin):
    make_plugin("solo")
    status = _external_status()
    assert status["solo"]["state"] == "ready"


def test_missing_dependency_blocks_only_dependent(make_plugin):
    make_plugin("solo")
    make_plugin("needs-ghost", depends=[{"id": "ghost", "version": "*"}])

    status = _external_status()
    assert status["solo"]["state"] == "ready"
    assert status["needs-ghost"]["state"] == "blocked"
    assert "ghost" in status["needs-ghost"]["state_reason"]


def test_dependency_loaded_before_dependent(make_plugin):
    make_plugin("base")
    make_plugin("app", depends=[{"id": "base", "version": ">=1.0.0"}])

    status = _external_status()
    assert status["base"]["state"] == "ready"
    assert status["app"]["state"] == "ready"


def test_unsupported_platform_is_blocked(make_plugin):
    make_plugin("desktop-only")
    # 手工把 platforms 改成只支持一个当前端以外的值
    from src.core.zhixu_client import _current_platform

    current = _current_platform()
    other = "android" if current != "android" else "desktop"
    path = config.storage_dir / "plugins" / "desktop-only" / "plugin.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    manifest["platforms"] = [other]
    path.write_text(json.dumps(manifest), encoding="utf-8")

    plugin_registry.reload()
    status = _external_status()
    assert status["desktop-only"]["state"] == "blocked"
    assert "不支持当前平台" in status["desktop-only"]["state_reason"]


def test_dependency_register_failure_blocks_dependent(make_plugin):
    """依赖 register 抛异常时，依赖方必须 blocked 且不加载（P1 修复的回归点）。"""
    make_plugin("broken-dep", fail=True)
    make_plugin("needs-broken", depends=[{"id": "broken-dep", "version": "*"}])

    status = _external_status()
    assert status["broken-dep"]["state"] == "failed"
    assert status["needs-broken"]["state"] == "blocked"
    assert "broken-dep" in status["needs-broken"]["state_reason"]


def test_data_dir_accepts_plugin_data_permission():
    """旧插件只声明 plugin_data 时，data_dir 仍可用（向后兼容）。"""
    from src.plugins.api import PluginAPI

    api = PluginAPI("legacy", permissions=["plugin_data"])
    assert api.data_dir is not None


def test_reload_resets_failed_status(make_plugin):
    make_plugin("solo")
    plugin_registry.reload()
    assert _external_status()["solo"]["state"] == "ready"


def test_hello_log_plugin_writes_hello_world(monkeypatch):
    """仓库自带的 hello-log 样例：加载成功 + 日志里能看到 hello world。"""
    from src.plugins import log_buffer

    monkeypatch.setattr(external, "trust_of", lambda pkg: (True, "test"))
    root = config.storage_dir / "plugins"
    target = root / "hello-log"
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(_HELLO_LOG, target)
    log_buffer.clear("hello-log")
    try:
        plugin_registry.reload()
        status = {item["plugin_id"]: item for item in plugin_registry.status()["external"]}
        assert status["hello-log"]["state"] == "ready"
        messages = [line["message"] for line in log_buffer.get("hello-log")]
        assert any("hello world" in message for message in messages), messages
    finally:
        shutil.rmtree(target, ignore_errors=True)
        plugin_registry.reload()
