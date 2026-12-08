"""英语插件合并检查：生词本不再独立，页面/工具都在 english 插件下。"""

from __future__ import annotations


def test_english_plugin_owns_wordbook_pages_and_tools():
    from src.plugins.registry import plugin_registry

    plugin_registry.status()
    api = plugin_registry._apis.get("english")
    assert api is not None
    assert "english_wordbook" not in plugin_registry._apis
    assert plugin_registry.page_entry("english", "wordbook") is not None
    assert plugin_registry.page_entry("english", "review") is not None
    # 生词本工具已注册在 english 插件 API 上
    assert getattr(api, "tools", None) is not None
