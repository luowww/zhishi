"""page-demo 集成：真实插件包 → 加载 → 页面/扩展槽可见 → 卸载后消失。

用仓库自带的 ``tests_plugins/page-demo``（三个页面 + 一个扩展槽 + 两个接口；
其中一个页面用 C2 动态数据绑定，split 页面左栏嵌 Tina 对话），覆盖 registry
聚合、只读接口形状、动态数据源路由存在性、host 页面信任校验、以及「卸载即消失」
这条验收线。
"""

from __future__ import annotations

import pathlib
import shutil

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.plugin_ui import router as plugin_ui_router
from src.plugins import external
from src.plugins.registry import plugin_registry

_DEMO_SRC = pathlib.Path(__file__).resolve().parent.parent / "tests_plugins" / "page-demo"
_SLOT = "quiz.question.detail"


@pytest.fixture()
def demo_plugin(monkeypatch):
    """把示例插件拷进临时 storage，reload 后可用；结束时删掉并再 reload。

    trust 用 ``verified``：split 页面用了 host 组件，只有 verified/official
    的外部插件才会被保留（explicit/allow_unsigned 会被 registry 降级）。
    """
    monkeypatch.setattr(external, "trust_of", lambda pkg: (True, "verified"))
    target = external.plugins_root() / "page-demo"
    shutil.rmtree(target, ignore_errors=True)
    shutil.copytree(_DEMO_SRC, target)
    plugin_registry.reload()
    try:
        yield target
    finally:
        shutil.rmtree(target, ignore_errors=True)
        plugin_registry.reload()


def _status_item() -> dict:
    status = plugin_registry.status()
    return {item["plugin_id"]: item for item in status["external"]}["page-demo"]


def _client() -> TestClient:
    # 只读接口不依赖 main.py 的会话中间件；直接挂 router 验证返回形状
    app = FastAPI()
    app.include_router(plugin_ui_router)
    return TestClient(app)


def test_demo_plugin_loads_and_exposes_page_and_slot(demo_plugin):
    item = _status_item()
    assert item["state"] == "ready"
    # 插件页入口：status 里能看到页面摘要和扩展槽名
    assert item["pages"] == [
        {"name": "demo", "title": "页面演示", "icon": "layout"},
        {"name": "dynamic", "title": "动态数据", "icon": "layout"},
        {"name": "split", "title": "Tina 分栏", "icon": "layout"},
    ]
    assert item["extensions"] == [_SLOT]
    # verified 信任 → host 组件可用，但必须点名含 host 的页面
    assert item["host_ui"] is True
    assert plugin_registry.host_ui_allowed("page-demo", "split") is True
    assert plugin_registry.host_ui_allowed("page-demo", "demo") is False
    # 页面按钮要调的接口确实注册了（动态页的数据源 /items 也是）
    assert "/stats" in item["routes"]
    assert "/items" in item["routes"]
    # 宿主支持的槽位白名单
    names = [slot["name"] for slot in plugin_registry.status()["ui_slots"]]
    assert _SLOT in names


def test_page_entries_include_validated_layout(demo_plugin):
    pages = plugin_registry.page_entries()
    entry = next(
        item for item in pages if item["plugin_id"] == "page-demo" and item["name"] == "demo"
    )
    assert entry["plugin_name"] == "页面与扩展演示"
    layout = entry["layout"]
    assert layout["type"] == "grid"
    # 组件树是校验后序列化的：按钮 method 归一化、文本原样
    types = [child["type"] for child in layout["children"]]
    assert types == ["heading", "text", "card", "divider", "button", "link"]
    assert layout["children"][4]["action"]["method"] == "GET"


def test_dynamic_page_declares_sources_that_exist_on_plugin(demo_plugin):
    """C2 动态数据绑定：stat/list 的 source.route 都能在插件已注册路由里找到。"""
    entry = plugin_registry.page_entry("page-demo", "dynamic")
    assert entry is not None
    layout = entry["layout"]
    assert layout["type"] == "grid"
    stat = next(child for child in layout["children"] if child["type"] == "stat")
    dynamic_list = next(child for child in layout["children"] if child["type"] == "list")
    assert stat["source"] == {"route": "/items", "method": "GET"}
    assert stat["value_path"] == "count"
    assert stat["label"] == "示例条目"
    assert dynamic_list["source"] == {
        "route": "/items",
        "method": "GET",
        "params": {"limit": "100"},
        "items_path": "items",
        "total_path": "count",
    }
    assert dynamic_list["item"] == {
        "title": "word",
        "subtitle": "meaning",
        "badge": "phonetic",
    }
    # 路由存在性守卫没有把这一页降级掉（错误列表里不应出现 dynamic）
    status = plugin_registry.status()
    errors = [item for item in status["errors"] if item.get("plugin_id") == "page-demo"]
    assert not any("dynamic" in str(item.get("error") or "") for item in errors)


def test_split_page_embeds_tina_host_and_host_action(demo_plugin):
    split = plugin_registry.page_entry("page-demo", "split")
    assert split is not None
    layout = split["layout"]
    assert layout["type"] == "split"
    assert 0.2 <= layout["ratio"] <= 0.8
    left = layout["left"]
    assert left["type"] == "host"
    assert left["component"] == "tina.chat"
    assert left["props"]["compact"] is True
    assert left["props"]["context"] == {"word": "apple", "source": "page-demo"}
    right = layout["right"]
    assert right["type"] == "grid"
    button = next(
        child
        for child in right["children"]
        if child["type"] == "card"
    )["children"][0]
    assert button["type"] == "button"
    assert button["action"]["type"] == "host"
    assert button["action"]["component"] == "tina.chat"
    assert button["action"]["method"] == "send"
    assert button["action"]["args"]["text"] == "帮我看看 apple 这个词"
    assert button["action"]["args"]["context"]["word"] == "apple"


def test_slot_entries(demo_plugin):
    groups = plugin_registry.slot_entries(_SLOT)
    assert [group["plugin_id"] for group in groups] == ["page-demo"]
    assert groups[0]["plugin_name"] == "页面与扩展演示"
    items = groups[0]["items"]
    assert [item["id"] for item in items] == ["word-tip", "extra-practice"]
    assert items[1]["links"][0]["href"] == "/plugins/page-demo/page/demo"
    # 其它槽位（没插件注册）是空数组
    assert plugin_registry.slot_entries("__nope__") == []


def test_readonly_endpoints_shape(demo_plugin):
    client = _client()

    response = client.get("/api/v1/plugins-ui/pages")
    assert response.status_code == 200
    payload = response.json()
    assert any(page["plugin_id"] == "page-demo" for page in payload["pages"])
    # P3-11：列表只回摘要，不放大 128KB 的 layout
    assert all("layout" not in page for page in payload["pages"])

    response = client.get("/api/v1/plugins-ui/pages/page-demo/demo")
    assert response.status_code == 200
    page = response.json()
    assert page["plugin_id"] == "page-demo"
    assert page["layout"]["type"] == "grid"

    response = client.get("/api/v1/plugins-ui/pages/page-demo/split")
    assert response.status_code == 200
    assert response.json()["layout"]["left"]["component"] == "tina.chat"

    response = client.get("/api/v1/plugins-ui/pages/page-demo/dynamic")
    assert response.status_code == 200
    assert any(
        child["type"] == "stat" for child in response.json()["layout"]["children"]
    )

    assert client.get("/api/v1/plugins-ui/pages/page-demo/nope").status_code == 404

    response = client.get(f"/api/v1/plugins-ui/extensions/{_SLOT}")
    assert response.status_code == 200
    slot = response.json()
    assert slot["slot"] == _SLOT
    assert slot["items"][0]["plugin_id"] == "page-demo"
    assert len(slot["items"][0]["items"]) == 2

    assert client.get("/api/v1/plugins-ui/extensions/unknown.slot").status_code == 404

    response = client.get("/api/v1/plugins-ui/slots")
    assert response.status_code == 200
    assert [slot["name"] for slot in response.json()["slots"]] == [_SLOT]


def test_uninstall_removes_page_and_slot(demo_plugin):
    assert plugin_registry.page_entry("page-demo", "demo") is not None
    assert plugin_registry.page_entry("page-demo", "dynamic") is not None
    assert plugin_registry.page_entry("page-demo", "split") is not None
    assert plugin_registry.slot_entries(_SLOT)

    shutil.rmtree(demo_plugin, ignore_errors=True)
    plugin_registry.reload()

    assert plugin_registry.page_entry("page-demo", "demo") is None
    assert plugin_registry.page_entry("page-demo", "dynamic") is None
    assert plugin_registry.page_entry("page-demo", "split") is None
    assert plugin_registry.slot_entries(_SLOT) == []
    client = _client()
    assert client.get("/api/v1/plugins-ui/pages/page-demo/demo").status_code == 404
    assert client.get("/api/v1/plugins-ui/pages/page-demo/dynamic").status_code == 404
    assert client.get("/api/v1/plugins-ui/pages/page-demo/split").status_code == 404
    assert client.get(f"/api/v1/plugins-ui/extensions/{_SLOT}").json()["items"] == []


def test_mount_routes_exposes_ui_endpoints_and_plugin_route(demo_plugin):
    """registry.mount_routes 挂上宿主只读接口；页面按钮的 action 真能调到接口。"""
    from fastapi import FastAPI

    old_app = plugin_registry._app
    old_index = plugin_registry._route_insert_index
    old_mounted = list(plugin_registry._mounted_routes)
    try:
        app = FastAPI()
        plugin_registry._route_insert_index = None
        plugin_registry.mount_routes(app)

        paths = {route.path for route in app.router.routes}
        assert "/api/v1/plugins-ui/pages" in paths
        assert "/api/v1/plugins-ui/pages/{plugin_id}/{page_name}" in paths
        assert "/api/v1/plugins-ui/extensions/{slot}" in paths

        client = TestClient(app)
        response = client.get("/api/v1/plugins/page-demo/stats")
        assert response.status_code == 200
        assert response.json() == {
            "ok": True,
            "message": "hello from page-demo",
            "pages": ["demo", "dynamic", "split"],
        }

        # 动态数据页真正调用的接口：同源 /api/v1/plugins/page-demo/items
        response = client.get("/api/v1/plugins/page-demo/items")
        assert response.status_code == 200
        payload = response.json()
        assert payload["count"] == 3
        assert [item["word"] for item in payload["items"]] == [
            "abandon",
            "benefit",
            "curious",
        ]
        dynamic_page = plugin_registry.page_entry("page-demo", "dynamic")
        stat = next(
            child for child in dynamic_page["layout"]["children"] if child["type"] == "stat"
        )
        assert stat["source"]["route"] == "/items"

        page = plugin_registry.page_entry("page-demo", "demo")
        button = next(child for child in page["layout"]["children"] if child["type"] == "button")
        assert button["action"]["path"] == "/api/v1/plugins/page-demo/stats"
    finally:
        plugin_registry._app = old_app
        plugin_registry._route_insert_index = old_index
        plugin_registry._mounted_routes = old_mounted
