"""P2-2：``/plugins-ui`` 读路径与 ``reload()`` 竞态的回归测试。

``reload()`` 会把 ``_apis`` 整体换成空 dict 再重建；读路径如果「先 sorted(self._apis)
再 self._apis[id]」，中间被换掉就会 KeyError → 偶发 500。这里用翻转线程 + 很小的
GIL 切换间隔把窗口放大，断言 ``page_entries()/slot_entries()`` 不抛异常。
"""

from __future__ import annotations

import sys
import threading

from src.plugins.registry import plugin_registry


def _snapshot() -> dict:
    plugin_registry.status()  # 确保内置插件已加载
    snapshot = dict(plugin_registry._apis)
    assert snapshot
    return snapshot


def test_page_entries_survives_concurrent_reload(monkeypatch):
    snapshot = _snapshot()
    # 避免懒加载逻辑在压测期间再动 _apis
    monkeypatch.setattr(plugin_registry, "_ensure_builtin", lambda: None)
    monkeypatch.setattr(plugin_registry, "_ensure_external", lambda: None)
    monkeypatch.setattr(plugin_registry, "_ensure_skills", lambda: None)

    stop = threading.Event()
    failures: list[BaseException] = []

    def flipper() -> None:
        while not stop.is_set():
            plugin_registry._apis = {}
            plugin_registry._apis = dict(snapshot)

    old_interval = sys.getswitchinterval()
    sys.setswitchinterval(1e-6)
    thread = threading.Thread(target=flipper, daemon=True)
    thread.start()
    try:
        for _ in range(4000):
            try:
                plugin_registry.page_entries()
                plugin_registry.slot_entries("quiz.question.detail")
            except BaseException as exc:  # noqa: BLE001 - 任何异常都算竞态失败
                failures.append(exc)
                break
    finally:
        stop.set()
        thread.join(timeout=5)
        sys.setswitchinterval(old_interval)
        plugin_registry._apis = dict(snapshot)

    assert failures == [], f"{type(failures[0]).__name__}: {failures[0]}"
