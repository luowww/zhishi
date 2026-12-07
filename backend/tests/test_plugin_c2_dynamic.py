"""C2 动态数据绑定（list / stat 组件 + source 安全加载）。

覆盖：

- 组件校验：source 只允许合法 key；route 只能是本插件相对路径（拒绝协议/域名、
  ``..``、反斜杠、查询串、片段、空白）；method 只允许 GET；
  ``items_path`` / ``value_path`` / ``total_path`` / item 映射只允许点分简单 key，
  且拒绝 ``__proto__`` / ``constructor`` / ``prototype``；``params`` 只允许 ≤5 个
  字母数字 `_-.` 标量；静态 list 与动态 list 不能混用；单页最多 3 个动态组件。
- registry 守卫：插件**加载完成后**校验 ``source.route`` 能在本插件已注册路由里
  找到，找不到只降级该页面 + warning，不拖垮整个插件；读路径再滤一次并**记 warning**
  （兜住 register() 返回后延迟注册/畸形页面，且不重复刷屏）。
- 防御式 walker 深度上限：畸形超深页面树不能让读路径 RecursionError。
- 示例集成：english_wordbook 生词本页用 stat + list 绑定 ``GET /stats`` /
  ``GET /words``（``params.limit=100`` + ``total_path=total`` 如实提示）；
  page-demo 的 dynamic 页（见 test_plugin_page_demo.py）。
"""

from __future__ import annotations

import json
import shutil

import pytest

from src.core.errors import AppError
from src.plugins import external
from src.plugins.api import PluginAPI
from src.plugins.pages import (
    count_dynamic_nodes,
    count_host_nodes,
    dynamic_source_entries,
)
from src.plugins.registry import plugin_registry

#: 一个合法的动态列表节点（测试里按需覆盖字段）。
def _dynamic_list(**overrides) -> dict:
    node = {
        "type": "list",
        "source": {"route": "/words", "method": "GET", "items_path": "words"},
        "empty": "还没有词",
        "item": {"title": "word", "subtitle": "meaning", "badge": "phonetic"},
    }
    node.update(overrides)
    return node


def _stat(**overrides) -> dict:
    node = {
        "type": "stat",
        "source": {"route": "/stats", "method": "GET"},
        "value_path": "total",
        "label": "总词数",
    }
    node.update(overrides)
    return node


def _api(permissions=("ui_page",)) -> PluginAPI:
    return PluginAPI("demo", permissions=list(permissions))


def _message(exc_info) -> str:
    exc: AppError = exc_info.value
    return exc.message


# ---------------------------------------------------------------- 组件校验：正例


def test_accepts_dynamic_list_and_stat_and_normalizes():
    api = _api()
    api.page(
        "dyn",
        {
            "type": "grid",
            "columns": 1,
            "children": [{"type": "heading", "text": "动态"}, _stat(), _dynamic_list()],
        },
    )
    layout = api.pages[0]["layout"]
    stat, dynamic_list = layout["children"][1], layout["children"][2]
    # method 省略/小写都归一化成 GET
    assert stat["source"] == {"route": "/stats", "method": "GET"}
    assert stat["value_path"] == "total"
    assert stat["label"] == "总词数"
    assert dynamic_list["source"] == {
        "route": "/words",
        "method": "GET",
        "items_path": "words",
    }
    assert dynamic_list["empty"] == "还没有词"
    assert dynamic_list["item"] == {
        "title": "word",
        "subtitle": "meaning",
        "badge": "phonetic",
    }
    assert count_dynamic_nodes(layout) == 2
    assert dynamic_source_entries(layout) == [
        {"route": "/stats", "method": "GET"},
        {"route": "/words", "method": "GET"},
    ]


def test_dynamic_source_allows_params_and_total_path_and_default_method():
    api = _api()
    api.page(
        "dyn",
        {
            "type": "list",
            "source": {
                "route": "/words",
                "items_path": "data.items",
                "params": {"limit": 100, "q": "abc", "flag": True, "n": 1.5},
                "total_path": "data.total",
            },
        },
    )
    source = api.pages[0]["layout"]["source"]
    assert source == {
        "route": "/words",
        "method": "GET",
        "items_path": "data.items",
        "params": {"limit": "100", "q": "abc", "flag": "true", "n": "1.5"},
        "total_path": "data.total",
    }
    # stat 也允许 params（如按字典筛统计）
    api.page("stat", _stat(source={"route": "/stats", "params": {"scope": "all"}}))
    assert api.pages[1]["layout"]["source"]["params"] == {"scope": "all"}


def test_cursor_path_is_rejected_in_v1():
    """v1 不做 cursor 分页：声明了却不消费会误导插件作者，直接 fail fast。"""
    with pytest.raises(AppError) as exc_info:
        _api().page(
            "bad",
            {
                "type": "list",
                "source": {
                    "route": "/words",
                    "items_path": "words",
                    "cursor_path": "next_cursor",
                },
            },
        )
    assert "不支持属性" in _message(exc_info)


@pytest.mark.parametrize(
    "params, keyword",
    [
        ({"a": "x", "b": "y", "c": "z", "d": "w", "e": "v", "f": "u"}, "最多 5 个参数"),
        ({"bad key": "x"}, "参数名不合法"),
        ({"ok": "bad value"}, "参数值只允许"),
        ({"ok": "x" * 65}, "参数值只允许"),
        ({"ok": ""}, "参数值只允许"),
        ({"ok": {"nested": 1}}, "只支持字符串/数字/布尔"),
        ({"ok": ["a"]}, "只支持字符串/数字/布尔"),
        ({"ok": float("inf")}, "有限值"),
        (["not", "dict"], "键值对象"),
    ],
)
def test_dynamic_source_rejects_bad_params(params, keyword):
    with pytest.raises(AppError) as exc_info:
        _api().page(
            "bad",
            _dynamic_list(source={"route": "/words", "items_path": "words", "params": params}),
        )
    assert keyword in _message(exc_info)


def test_static_list_still_supported():
    """动态 list 与静态 list 共用一个 type：没有 source 时仍是原来的 items 语义。"""
    api = _api()
    api.page("static", {"type": "list", "items": ["甲", "乙"], "ordered": True})
    node = api.pages[0]["layout"]
    assert node["items"] == ["甲", "乙"]
    assert node["ordered"] is True
    assert count_dynamic_nodes(node) == 0


def test_dynamic_node_inside_split_is_counted():
    api = _api()
    api.page(
        "dyn",
        {
            "type": "split",
            "left": {"type": "text", "text": "左"},
            "right": {"type": "grid", "children": [_stat()]},
        },
    )
    layout = api.pages[0]["layout"]
    assert count_dynamic_nodes(layout) == 1
    assert dynamic_source_entries(layout) == [{"route": "/stats", "method": "GET"}]


# ---------------------------------------------------------------- 组件校验：route


@pytest.mark.parametrize(
    "route, keyword",
    [
        ("words", "必须以 / 开头"),
        ("//evil.example.com/words", "协议相对"),
        ("https://evil.example.com/words", "协议/域名"),
        ("/../other", "不能包含 .."),
        ("/./items", "路径段"),
        ("/a/./b", "路径段"),
        ("/a/../b", "不能包含 .."),
        ("/words?limit=1", "查询串"),
        ("/words#frag", "查询串"),
        ("/words\\x", "反斜杠"),
        ("/wo rds", "空白"),
        (" /words", "空白"),
        ("/words:80", "只能包含"),
        ("/words/中文", "只能包含"),
    ],
)
def test_dynamic_source_rejects_unsafe_route(route, keyword):
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _stat(source={"route": route}))
    assert "PLUGIN_PAGE_INVALID" == exc_info.value.code
    assert keyword in _message(exc_info)


@pytest.mark.parametrize("route", ["https://evil.example.com/x", "/../x", "/x y"])
def test_dynamic_list_source_route_also_validated(route):
    with pytest.raises(AppError):
        _api().page(
            "bad",
            _dynamic_list(source={"route": route, "items_path": "words"}),
        )


def test_dynamic_source_rejects_non_get_method():
    for method in ("POST", "PUT", "DELETE"):
        with pytest.raises(AppError) as exc_info:
            _api().page("bad", _stat(source={"route": "/stats", "method": method}))
        assert "只支持 GET" in _message(exc_info)


def test_dynamic_source_missing_route_rejected():
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _stat(source={"method": "GET"}))
    assert "缺少 route" in _message(exc_info)


def test_dynamic_list_requires_items_path():
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _dynamic_list(source={"route": "/words"}))
    assert "items_path" in _message(exc_info)


def test_stat_requires_value_path_and_label():
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _stat(value_path=None))
    assert "value_path" in _message(exc_info)

    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _stat(label=None))
    assert "不能为空" in _message(exc_info)


def test_dynamic_source_rejects_unknown_keys():
    with pytest.raises(AppError) as exc_info:
        _api().page(
            "bad",
            _stat(source={"route": "/stats", "url": "https://evil.example.com"}),
        )
    assert "不支持属性" in _message(exc_info)

    # stat 的 source 里不能塞 value_path（它在组件节点上与 source 平级）
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _stat(source={"route": "/stats", "value_path": "total"}))
    assert "不支持属性" in _message(exc_info)


def test_stat_rejects_list_only_fields():
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _stat(items_path="items"))
    assert "不支持属性" in _message(exc_info)


# ---------------------------------------------------------------- 组件校验：字段路径


@pytest.mark.parametrize(
    "path",
    [
        "",
        " words",
        "words ",
        "words[0]",
        "a..b",
        "a-b",
        "$.words",
        "a b",
        "1abc",
        "a.2b",
        "a.*",
    ],
)
def test_dynamic_field_path_rejects_non_dotted_key(path):
    with pytest.raises(AppError) as exc_info:
        _api().page(
            "bad",
            _dynamic_list(source={"route": "/words", "items_path": path}),
        )
    assert "items_path" in _message(exc_info)


def test_dynamic_field_path_rejects_prototype_keys():
    """字段路径与上下文键用同一套黑名单，避免未来写链路踩原型链。"""
    for path in ("__proto__", "constructor", "prototype", "a.__proto__", "a.constructor.b"):
        for node in (
            _dynamic_list(source={"route": "/words", "items_path": path}),
            _dynamic_list(source={"route": "/words", "items_path": "words", "total_path": path}),
            _dynamic_list(item={"title": path}),
            _stat(value_path=path),
        ):
            with pytest.raises(AppError) as exc_info:
                _api().page("bad", node)
            assert "保留名" in _message(exc_info)


def test_dynamic_total_path_validated():
    with pytest.raises(AppError):
        _api().page(
            "bad",
            _dynamic_list(
                source={"route": "/words", "items_path": "words", "total_path": "items[0]"}
            ),
        )
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _stat(source={"route": "/stats"}, total_path="total"))
    assert "不支持属性" in _message(exc_info)


def test_dynamic_value_path_and_item_mapping_validated():
    with pytest.raises(AppError):
        _api().page("bad", _stat(value_path="stats[0].total"))
    for mapping in (
        {"html": "word"},
        {"title": 1},
        {"title": "words[0]"},
        {},
    ):
        with pytest.raises(AppError):
            _api().page("bad", _dynamic_list(item=mapping))


def test_mixing_static_items_and_source_rejected():
    with pytest.raises(AppError) as exc_info:
        _api().page(
            "bad",
            _dynamic_list(items=["静态"], source={"route": "/words", "items_path": "words"}),
        )
    assert "动态列表不支持属性" in _message(exc_info)


# ---------------------------------------------------------------- 每页动态组件上限


def test_page_allows_at_most_three_dynamic_nodes():
    api = _api()
    api.page(
        "three",
        {
            "type": "grid",
            "children": [
                _stat(source={"route": "/stats"}),
                _stat(source={"route": "/stats"}),
                _dynamic_list(),
            ],
        },
    )
    assert count_dynamic_nodes(api.pages[0]["layout"]) == 3

    with pytest.raises(AppError) as exc_info:
        _api().page(
            "four",
            {
                "type": "grid",
                "children": [
                    _stat(source={"route": "/stats"}),
                    _stat(source={"route": "/stats"}),
                    _dynamic_list(),
                    _dynamic_list(),
                ],
            },
        )
    assert "最多 3 个动态数据组件" in _message(exc_info)


# ---------------------------------------------------------------- registry 守卫


def test_page_source_guard_drops_page_with_missing_route():
    api = _api()
    api.route("/words", lambda: {"ok": True, "words": []})
    api.page("good", _dynamic_list())
    api.page("bad", _stat(source={"route": "/missing"}))

    errors: list[dict] = []
    warnings = plugin_registry._apply_page_source_guard("demo", api, errors)

    assert [page["name"] for page in api.pages] == ["good"]
    assert len(warnings) == 1 and "bad" in warnings[0] and "/missing" in warnings[0]
    assert errors == [{"plugin_id": "demo", "error": warnings[0]}]
    # 其它页面不受影响
    assert dynamic_source_entries(api.pages[0]["layout"]) == [
        {"route": "/words", "method": "GET"}
    ]


def test_page_source_guard_keeps_pages_when_routes_registered():
    api = _api()
    api.route("/words", lambda: {})
    api.route("/stats", lambda: {}, methods=("GET",))
    api.page("good", {"type": "grid", "children": [_stat(), _dynamic_list()]})
    errors: list[dict] = []
    assert plugin_registry._apply_page_source_guard("demo", api, errors) == []
    assert errors == []
    assert [page["name"] for page in api.pages] == ["good"]


def test_read_path_filters_late_registered_dynamic_page():
    """register() 返回后再注册的页面绕过加载期守卫，读路径必须再滤一次。"""
    from src.plugins import pages

    api = _api()
    api.route("/words", lambda: {})
    api.page("good", _dynamic_list())
    late = pages.build_page(
        api.plugin_id,
        "late",
        _stat(source={"route": "/nope"}, label="迟到的页面"),
    )
    api.pages = [*api.pages, late]  # 模拟延迟注册/其它写路径

    visible = plugin_registry._visible_pages(api.plugin_id, api)
    assert [page["name"] for page in visible] == ["good"]
    assert plugin_registry._page_missing_sources(late, plugin_registry._registered_route_pairs(api))
    assert plugin_registry._page_missing_sources(
        api.pages[0], plugin_registry._registered_route_pairs(api)
    ) == []


def test_read_path_degradation_emits_warning_once():
    """P3-3：读路径降级不能静默；同一页面只记一次，避免每次 status 刷屏。"""
    from src.plugins import pages

    plugin_registry._page_source_warnings = set()
    plugin_registry._external_errors = []
    api = _api()
    api.route("/words", lambda: {})
    api.page("good", _dynamic_list())
    api.pages = [
        *api.pages,
        pages.build_page(
            api.plugin_id,
            "late",
            _stat(source={"route": "/missing"}, label="迟到的页面"),
        ),
    ]

    first = plugin_registry._visible_pages(api.plugin_id, api)
    assert [page["name"] for page in first] == ["good"]
    warnings = [
        entry
        for entry in plugin_registry._external_errors
        if entry.get("plugin_id") == api.plugin_id and "late" in entry.get("error", "")
    ]
    assert len(warnings) == 1
    # 再读一次不重复记
    plugin_registry._visible_pages(api.plugin_id, api)
    assert (
        len(
            [
                entry
                for entry in plugin_registry._external_errors
                if entry.get("plugin_id") == api.plugin_id and "late" in entry.get("error", "")
            ]
        )
        == 1
    )


def test_visible_pages_skips_malformed_page_dicts():
    """P3-8：插件直接改写 api.pages 塞畸形页面，不能让插件页列表 500。"""
    plugin_registry._page_source_warnings = set()
    api = _api()
    api.route("/words", lambda: {})
    api.page("good", _dynamic_list())
    api.pages = [
        *api.pages,
        "not-a-page",
        {"name": "no-layout", "title": "x"},
        {"name": "bad-layout", "title": "x", "layout": "nope"},
    ]
    visible = plugin_registry._visible_pages(api.plugin_id, api)
    assert [page["name"] for page in visible] == ["good"]


def test_dynamic_walkers_tolerate_very_deep_layout():
    """P3-8：无深度上限的递归会把读路径打成 RecursionError；walker 必须止损。"""
    from src.plugins.pages import MAX_LAYOUT_WALK_DEPTH, layout_uses_host

    deep: dict = {"type": "stat", "source": {"route": "/stats"}, "value_path": "total", "label": "x"}
    for _ in range(3000):
        deep = {"type": "card", "children": [deep]}
    # 不抛 RecursionError；超出深度上限的部分直接不遍历
    assert dynamic_source_entries(deep) == []
    assert count_dynamic_nodes(deep) == 0
    assert count_host_nodes(deep) == 0
    assert layout_uses_host(deep) is False
    # 浅层仍能正确识别
    shallow = {"type": "card", "children": [_stat()]}
    assert len(dynamic_source_entries(shallow)) == 1
    assert MAX_LAYOUT_WALK_DEPTH >= 6


# ---------------------------------------------------------------- 示例 / 集成


@pytest.fixture()
def loaded_builtins():
    """确保内置插件已加载（其它测试文件可能 reload / 关闭过 api）。"""
    plugin_registry.status()
    api = plugin_registry._apis.get("english_wordbook")
    if api is None or api.closed:
        plugin_registry.reload()
    yield


def test_english_wordbook_page_uses_dynamic_stat_and_list(loaded_builtins):
    entry = plugin_registry.page_entry("english_wordbook", "wordbook")
    assert entry is not None
    layout = entry["layout"]
    assert layout["type"] == "split"
    # host 左栏保持（P3）
    assert layout["left"]["type"] == "host"
    assert count_host_nodes(layout) == 1

    right = layout["right"]
    stat = next(child for child in right["children"] if child["type"] == "stat")
    dynamic_list = next(child for child in right["children"] if child["type"] == "list")
    buttons = [child for child in right["children"] if child["type"] == "button"]
    assert len(buttons) == 2
    assert stat["source"] == {"route": "/stats", "method": "GET"}
    assert stat["value_path"] == "total"
    assert dynamic_list["source"]["route"] == "/words"
    assert dynamic_list["source"]["items_path"] == "words"
    # P2-2：一页取 100 条并用 total 如实提示「共 N 条，已显示前 M 条」；
    # v1 不做 cursor 分页 → source 里不应再有 cursor_path。
    assert dynamic_list["source"]["params"] == {"limit": "100"}
    assert dynamic_list["source"]["total_path"] == "total"
    assert "cursor_path" not in dynamic_list["source"]
    assert dynamic_list["item"]["title"] == "word"
    assert dynamic_list["item"]["subtitle"] == "meaning"
    assert dynamic_list["item"]["badge"] == "phonetic"
    # 页面引用的两个接口都是本插件已注册路由
    registered = {
        (path, str(method).upper())
        for path, _handler, methods in plugin_registry._apis["english_wordbook"].routes
        for method in methods
    }
    for source in dynamic_source_entries(layout):
        assert (source["route"], source["method"]) in registered


def test_wordbook_words_route_returns_total_for_dynamic_list(loaded_builtins, monkeypatch):
    """/words 必须返回 total，页面才能显示「共 N 条，已显示前 M 条」。"""
    import sys

    # 生词本已迁到 official_plugins，动态加载成 zhishi_plugin_english_wordbook；
    # 路由 handler 引用的是**动态模块**的 store，monkeypatch 必须打在同一份模块上。
    store = sys.modules["zhishi_plugin_english_wordbook.store"]

    api = plugin_registry._apis["english_wordbook"]
    handlers = {path: handler for path, handler, _methods in api.routes}
    monkeypatch.setattr(store, "ensure_seeded_safely", lambda _api: 0)
    monkeypatch.setattr(store, "page_words", lambda *_a, **_k: ([{"word": "a"}], None))
    monkeypatch.setattr(
        store, "stats_data", lambda _api: {"total": 600, "due_today": 1, "learned_today": 0}
    )
    result = handlers["/words"](limit=100)
    assert result["ok"] is True
    assert result["total"] == 600
    assert result["count"] == 1


_PLUGIN_ID = "c2-broken-demo"
_MANIFEST = {
    "id": _PLUGIN_ID,
    "name": "坏数据源演示",
    "version": "0.1.0",
    "api_version": "1",
    "entry": "main.py",
    "permissions": ["ui_page"],
}
_MAIN_PY = '''\
PLUGIN = {"id": "c2-broken-demo", "name": "坏数据源演示"}


def register(api):
    api.route("/ok", lambda: {"ok": True, "items": []})
    api.page(
        "good",
        {
            "type": "list",
            "source": {"route": "/ok", "items_path": "items"},
            "empty": "没有数据",
        },
    )
    api.page(
        "bad",
        {
            "type": "stat",
            "source": {"route": "/missing"},
            "value_path": "total",
            "label": "坏页面",
        },
    )
'''


@pytest.fixture()
def broken_external(monkeypatch):
    """真实外部插件：一个页面数据源合法、一个引用未注册接口。

    期望：插件整体加载成功（ready），坏页面降级移除并写 warning——**不整包失败**。
    """
    monkeypatch.setattr(external, "trust_of", lambda pkg: (True, "verified"))
    target = external.plugins_root() / _PLUGIN_ID
    shutil.rmtree(target, ignore_errors=True)
    target.mkdir(parents=True)
    (target / "plugin.json").write_text(
        json.dumps(_MANIFEST, ensure_ascii=False), encoding="utf-8"
    )
    (target / "main.py").write_text(_MAIN_PY, encoding="utf-8")
    plugin_registry.reload()
    try:
        yield target
    finally:
        shutil.rmtree(target, ignore_errors=True)
        plugin_registry.reload()


def test_missing_route_degrades_page_not_plugin(broken_external):
    status = plugin_registry.status()
    item = {row["plugin_id"]: row for row in status["external"]}[_PLUGIN_ID]
    assert item["enabled"] is True
    assert item["state"] == "ready"
    assert [page["name"] for page in item["pages"]] == ["good"]
    assert plugin_registry.page_entry(_PLUGIN_ID, "bad") is None
    assert plugin_registry.page_entry(_PLUGIN_ID, "good") is not None

    errors = [row for row in status["errors"] if row.get("plugin_id") == _PLUGIN_ID]
    assert any("bad" in row["error"] and "/missing" in row["error"] for row in errors)

def test_item_dict_flag_accepts_bool_and_rejects_other():
    """item.dict 让生词本这类词表把 title 当英文单词渲染（悬停查词/点击发音）。"""
    from src.core.errors import AppError
    from src.plugins import pages

    def layout(item: dict) -> dict:
        return {
            "type": "list",
            "source": {"route": "/words", "method": "GET", "items_path": "words"},
            "item": item,
        }

    page = pages.build_page(
        "demo", "dictlist", layout({"title": "word", "subtitle": "meaning", "dict": True})
    )
    assert page["layout"]["item"]["dict"] is True

    for bad in ("yes", 1, None):
        try:
            pages.build_page("demo", "dictlist", layout({"title": "word", "dict": bad}))
        except AppError as exc:
            assert "dict" in str(exc)
        else:
            raise AssertionError(f"item.dict={bad!r} 应该被拒")
