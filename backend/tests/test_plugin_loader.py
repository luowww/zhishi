"""加载队列：依赖拓扑排序、版本区间、循环检测、失败隔离。"""

from __future__ import annotations

import pytest

from src.plugins import loader


def _m(depends=None) -> dict:
    return {"depends": depends or []}


def test_version_satisfies_exact_and_star():
    assert loader.version_satisfies("1.2.3", "1.2.3")
    assert not loader.version_satisfies("1.2.3", "1.2.4")
    assert loader.version_satisfies("9.9.9", "*")


def test_version_satisfies_caret_and_tilde():
    assert loader.version_satisfies("1.4.0", "^1.2")
    assert not loader.version_satisfies("2.0.0", "^1.2")
    assert loader.version_satisfies("1.2.9", "~1.2.3")
    assert not loader.version_satisfies("1.3.0", "~1.2.3")


def test_version_satisfies_ranges():
    assert loader.version_satisfies("1.5.0", ">=1.0.0 <2.0.0")
    assert not loader.version_satisfies("2.0.0", ">=1.0.0 <2.0.0")


def test_topological_order_dependency_first():
    manifests = {
        "app": _m([{"id": "core", "version": "*"}]),
        "core": _m([{"id": "base", "version": "*"}]),
        "base": _m(),
    }
    order, blocked = loader.resolve_order(manifests)
    assert blocked == {}
    assert order.index("base") < order.index("core") < order.index("app")


def test_missing_dependency_blocks_dependent_only():
    manifests = {
        "app": _m([{"id": "core", "version": "*"}]),
        "solo": _m(),
    }
    order, blocked = loader.resolve_order(manifests)
    assert "app" in blocked and "core" in blocked["app"]
    assert "solo" in order


def test_version_mismatch_blocks():
    manifests = {
        "app": _m([{"id": "core", "version": ">=2.0.0"}]),
        "core": {**_m(), "version": "1.0.0"},
    }
    order, blocked = loader.resolve_order(manifests, versions={"core": "1.0.0"})
    assert "app" in blocked
    assert "版本不满足" in blocked["app"]


def test_cycle_blocks_all_members():
    manifests = {
        "a": _m([{"id": "b", "version": "*"}]),
        "b": _m([{"id": "a", "version": "*"}]),
        "c": _m(),
    }
    order, blocked = loader.resolve_order(manifests)
    assert "a" in blocked and "b" in blocked
    assert "存在循环依赖" in blocked["a"]
    assert order == ["c"]


def test_optional_dependency_missing_is_fine():
    manifests = {"app": _m([{"id": "extra", "version": "*", "optional": True}])}
    order, blocked = loader.resolve_order(manifests)
    assert blocked == {}
    assert order == ["app"]


def test_load_timeout_marks_failed_without_blocking():
    import time

    plugin_loader = loader.PluginLoader(timeout=0.2)

    def slow() -> None:
        time.sleep(1.0)

    ok, error = plugin_loader.load("slow", slow)
    assert ok is False
    assert "超时" in (error or "")
    assert plugin_loader.get("slow")["state"] == loader.FAILED


def test_load_exception_isolated():
    plugin_loader = loader.PluginLoader(timeout=1.0)

    def boom() -> None:
        raise RuntimeError("bad")

    ok, error = plugin_loader.load("boom", boom)
    assert ok is False
    assert "bad" in (error or "")

    ok2, _ = plugin_loader.load("good", lambda: None)
    assert ok2 is True
    assert plugin_loader.get("good")["state"] == loader.LOADED


def test_blocked_reason_snapshot():
    plugin_loader = loader.PluginLoader()
    plugin_loader.mark_blocked({"x": "缺少依赖：y"})
    assert plugin_loader.get("x")["state"] == loader.BLOCKED
    assert "缺少依赖" in plugin_loader.get("x")["reason"]
