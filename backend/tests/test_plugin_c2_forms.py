"""C2 表单（``form`` 组件 + POST 提交 + 路由存在性守卫）。

覆盖：

- 组件校验：字段名 ``^[a-z][a-z0-9_]{0,31}$``、字段类型白名单（text/number/
  textarea/select/checkbox）、属性按类型白名单（``maxLength`` 只给文本类、
  ``options`` 只给 select、checkbox 不吃 placeholder）、字段数 ≤10、字段名唯一、
  未知属性拒绝；单页 ≤2 个 form。
- 提交校验：``submit`` 只允许 POST、route 与动态数据源**同一套**相对路径白名单
  （拒绝协议/域名、``..``、``.``/``..`` 路径段、反斜杠、查询串、片段、空白、危险字符）；
  ``success_text`` / ``reset`` 归一化与上限。
- 文本安全：标题/label/placeholder/success_text 必须单行，拒绝控制符/双向字符/
  零宽字符/孤立代理项。
- registry 守卫：``submit.route`` 必须是本插件**已注册的 POST 路由**，找不到只降级
  该页面 + warning，不拖垮插件；读路径再滤一次（防延迟注册/畸形页面），并去重 warning。
- walker：嵌套在 split/card 里的 form 也能被计数/收集；超深畸形树不 RecursionError。
"""

from __future__ import annotations

import copy
import json
import shutil

import pytest

from src.core.errors import AppError
from src.plugins import external
from src.plugins.api import PluginAPI
from src.plugins.pages import (
    MAX_FORM_FIELDS,
    MAX_FORM_TITLE,
    MAX_FORMS_PER_PAGE,
    MAX_LAYOUT_WALK_DEPTH,
    count_forms,
    form_limits_problem,
    form_submit_entries,
    submit_source_entries,
    validate_form_request_body,
)
from src.plugins.registry import plugin_registry


def _api(permissions=("ui_page",)) -> PluginAPI:
    return PluginAPI("demo", permissions=list(permissions))


def _field(**overrides) -> dict:
    node = {"name": "word", "label": "单词", "type": "text"}
    node.update(overrides)
    return node


def _submit(**overrides) -> dict:
    node = {"label": "保存", "route": "/words", "method": "POST"}
    node.update(overrides)
    return node


def _form(**overrides) -> dict:
    node = {
        "type": "form",
        "fields": [_field()],
        "submit": _submit(),
    }
    node.update(overrides)
    return node


def _message(exc_info) -> str:
    exc: AppError = exc_info.value
    return exc.message


# ---------------------------------------------------------------- 正例 / 归一化


def test_accepts_form_with_all_field_types_and_normalizes():
    api = _api()
    api.page(
        "form-page",
        {
            "type": "grid",
            "columns": 1,
            "children": [
                {
                    "type": "form",
                    "title": "新增条目",
                    "fields": [
                        _field(name="word", required=True, maxLength=32, placeholder="如 apple"),
                        {
                            "name": "meaning",
                            "label": "释义",
                            "type": "textarea",
                            "placeholder": "最多 300 字",
                            "maxLength": 300,
                        },
                        {"name": "goal", "label": "目标", "type": "number"},
                        {
                            "name": "kind",
                            "label": "分类",
                            "type": "select",
                            "options": ["基础", "进阶"],
                        },
                        {"name": "mastered", "label": "已掌握", "type": "checkbox"},
                    ],
                    "submit": {
                        "label": "保存",
                        "route": "/words",
                        "method": "post",
                        "success_text": "已保存",
                        "reset": True,
                    },
                }
            ],
        },
    )
    node = api.pages[0]["layout"]["children"][0]
    assert node["type"] == "form"
    assert node["title"] == "新增条目"
    # 默认值被补全：required 默认 False；text 默认 maxLength 200、textarea 默认 1000；
    # 没有 placeholder 的字段不产生空字符串属性。
    assert node["fields"] == [
        {
            "type": "text",
            "name": "word",
            "label": "单词",
            "required": True,
            "placeholder": "如 apple",
            "maxLength": 32,
        },
        {
            "type": "textarea",
            "name": "meaning",
            "label": "释义",
            "required": False,
            "placeholder": "最多 300 字",
            "maxLength": 300,
        },
        {"type": "number", "name": "goal", "label": "目标", "required": False},
        {
            "type": "select",
            "name": "kind",
            "label": "分类",
            "required": False,
            "options": ["基础", "进阶"],
        },
        {"type": "checkbox", "name": "mastered", "label": "已掌握", "required": False},
    ]
    # method 归一化成大写 POST；reset 默认 False（这里显式 True）
    assert node["submit"] == {
        "label": "保存",
        "route": "/words",
        "method": "POST",
        "success_text": "已保存",
        "reset": True,
    }
    assert count_forms(api.pages[0]["layout"]) == 1
    assert form_submit_entries(api.pages[0]["layout"]) == [
        {"route": "/words", "method": "POST"}
    ]
    assert submit_source_entries(api.pages[0]["layout"]) == [
        {"route": "/words", "method": "POST"}
    ]


def test_form_defaults_and_optional_attributes():
    api = _api()
    api.page("form-page", _form())
    node = api.pages[0]["layout"]
    assert "title" not in node  # 没声明 title 就不产生空标题
    # 文本类默认 maxLength、required 默认 False；submit 默认 POST、reset=False
    assert node["fields"] == [
        {"type": "text", "name": "word", "label": "单词", "required": False, "maxLength": 200}
    ]
    assert node["submit"] == {"label": "保存", "route": "/words", "method": "POST", "reset": False}


def test_form_field_max_length_is_clamped_by_upper_bound():
    api = _api()
    api.page("form-page", _form(fields=[_field(maxLength=2000)]))
    assert api.pages[0]["layout"]["fields"][0]["maxLength"] == 2000
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(fields=[_field(maxLength=2001)]))
    assert "只支持 1~2000" in _message(exc_info)


# ---------------------------------------------------------------- 页面级上限


def test_page_allows_at_most_two_forms():
    api = _api()
    api.page(
        "two",
        {
            "type": "grid",
            "children": [
                _form(),
                _form(fields=[_field(name="goal", label="目标", type="number")]),
            ],
        },
    )
    assert count_forms(api.pages[0]["layout"]) == 2

    with pytest.raises(AppError) as exc_info:
        _api().page(
            "three",
            {"type": "grid", "children": [_form(), _form(), _form()]},
        )
    assert f"最多 {MAX_FORMS_PER_PAGE} 个表单" in _message(exc_info)


# ---------------------------------------------------------------- 字段校验矩阵


@pytest.mark.parametrize(
    "fields, keyword",
    [
        (None, "非空字段数组"),
        ([], "非空字段数组"),
        ("not-a-list", "非空字段数组"),
        ([_field()] * (MAX_FORM_FIELDS + 1), f"最多 {MAX_FORM_FIELDS} 个字段"),
        (["not-a-field"], "字段必须是对象"),
        ([_field(type="date")], "未知字段类型"),
        ([_field(type=None)], "未知字段类型"),
        ([{"label": "x", "type": "text"}], "字段名"),
        ([_field(name="Word")], "字段名"),
        ([_field(name="1word")], "字段名"),
        ([_field(name="word-name")], "字段名"),
        ([_field(name="a" * 33)], "字段名"),
        ([_field(name="")], "字段名"),
        ([_field(name="__proto__")], "保留"),
        ([_field(name="constructor")], "保留"),
        ([_field(name="prototype")], "保留"),
        ([_field(label=None)], "不能为空"),
        ([_field(label="x" * 61)], "字符上限"),
        ([_field(required="yes")], "布尔值"),
        ([_field(placeholder="a\nb")], "换行"),
        ([_field(placeholder="a\u202eb")], "格式控制"),
        ([_field(placeholder="x" * 201)], "字符上限"),
        # 属性按字段类型白名单：maxLength 只给文本类、options 只给 select、
        # checkbox 不吃 placeholder
        ([_field(type="number", maxLength=10)], "不支持属性"),
        ([_field(options=["a"])], "不支持属性"),
        ([_field(type="checkbox", placeholder="x")], "不支持属性"),
        ([_field(maxLength=0)], "只支持 1~2000"),
        ([_field(maxLength=True)], "只支持 1~2000"),
        ([_field(maxLength="10")], "只支持 1~2000"),
    ],
)
def test_rejects_invalid_form_fields(fields, keyword):
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(fields=fields))
    assert exc_info.value.code == "PLUGIN_PAGE_INVALID"
    assert keyword in _message(exc_info)


def test_rejects_duplicate_field_names():
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(fields=[_field(), _field(label="重复")]))
    assert "字段名重复" in _message(exc_info)


@pytest.mark.parametrize(
    "options, keyword",
    [
        (None, "1~20 个非空字符串"),
        ([], "1~20 个非空字符串"),
        ("基础", "1~20 个非空字符串"),
        ([f"o{i}" for i in range(21)], "最多 20 个选项"),
        (["基础", "基础"], "选项重复"),
        ([""], "不能为空"),
        (["x" * 65], "字符上限"),
        ([1], "必须是字符串"),
        (["基础", ("进阶",)], "必须是字符串"),
    ],
)
def test_rejects_invalid_select_options(options, keyword):
    with pytest.raises(AppError) as exc_info:
        _api().page(
            "bad",
            _form(fields=[_field(name="kind", label="分类", type="select", options=options)]),
        )
    assert keyword in _message(exc_info)


def test_rejects_unknown_form_attributes():
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(action={"type": "route"}))
    assert "不支持属性" in _message(exc_info)

    with pytest.raises(AppError) as exc_info:
        _api().page("bad", {"type": "form", "submit": _submit()})
    assert "字段数组" in _message(exc_info)

    with pytest.raises(AppError) as exc_info:
        _api().page("bad", {"type": "form", "fields": [_field()]})
    assert "submit" in _message(exc_info)


def test_form_title_validated():
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(title="x" * (MAX_FORM_TITLE + 1)))
    assert "字符上限" in _message(exc_info)
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(title="标题\u202eevil"))
    assert "格式控制" in _message(exc_info)


@pytest.mark.parametrize(
    "char",
    [
        "\u061c",  # ARABIC LETTER MARK（bidi）
        "\u2060",  # WORD JOINER
        "\u2063",  # INVISIBLE SEPARATOR
        "\u00ad",  # SOFT HYPHEN
        "\u180e",  # MONGOLIAN VOWEL SEPARATOR
        "\ufff9",  # INTERLINEAR ANNOTATION ANCHOR
    ],
)
def test_form_text_rejects_newly_covered_invisible_chars(char):
    """P3-4：ALM / word joiner / 软连字符 / U+180E / interlinear 也要拒绝。"""
    for node in (
        _form(title=f"标题{char}"),
        _form(fields=[_field(label=f"单词{char}")]),
        _form(fields=[_field(placeholder=f"x{char}")]),
        _form(submit=_submit(success_text=f"成功{char}")),
    ):
        with pytest.raises(AppError) as exc_info:
            _api().page("bad", node)
        assert "格式控制" in _message(exc_info)


# ---------------------------------------------------------------- 服务端请求体校验（P2-1）


def _body(payload) -> bytes:
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


def test_validate_form_request_body_accepts_flat_scalars():
    cleaned = validate_form_request_body(
        _body({"word": "apple", "goal": 3, "ratio": 0.5, "mastered": True})
    )
    assert cleaned == {"word": "apple", "goal": 3, "ratio": 0.5, "mastered": True}
    assert validate_form_request_body(b"{}") == {}
    # 10 × 2000 字符的合法声明组合 ≈20KB：旧的 16KB 上限会误杀，64KB 必须放行
    big = {f"f{i}": "x" * 2000 for i in range(MAX_FORM_FIELDS)}
    raw = _body(big)
    assert 64 * 1024 >= len(raw) > 16 * 1024
    assert validate_form_request_body(raw) == big


@pytest.mark.parametrize(
    "raw, keyword",
    [
        (b"not-json", "合法 JSON"),
        (b'{"word": "\xff"}', "合法 JSON"),
        (_body(["a"]), "顶层必须是"),
        (_body("x"), "顶层必须是"),
        (
            _body({f"f{i}": "x" for i in range(MAX_FORM_FIELDS + 1)}),
            f"最多 {MAX_FORM_FIELDS}",
        ),
        (_body({"Bad": "x"}), "字段名不合法"),
        (_body({"1bad": "x"}), "字段名不合法"),
        (_body({"__proto__": "x"}), "字段名不合法"),
        (_body({"constructor": "x"}), "保留"),
        (_body({"nested": {"a": 1}}), "只支持字符串/数字/布尔"),
        (_body({"arr": [1]}), "只支持字符串/数字/布尔"),
        (_body({"none": None}), "只支持字符串/数字/布尔"),
        (b'{"n": NaN}', "有限值"),
        (b'{"n": Infinity}', "有限值"),
        (_body({"long": "x" * 2001}), "字符上限"),
    ],
)
def test_validate_form_request_body_rejects(raw, keyword):
    with pytest.raises(AppError) as exc_info:
        validate_form_request_body(raw)
    assert keyword in _message(exc_info)
    assert exc_info.value.code in (
        "PLUGIN_FORM_INVALID",
        "PLUGIN_FORM_PAYLOAD_TOO_LARGE",
    )


def test_validate_form_request_body_rejects_oversized_raw():
    # 独立用例：超长 bytes 不放进 parametrize（否则 pytest 的 PYTEST_CURRENT_TEST
    # 环境变量会超过 Windows 32767 字符上限而报错）。
    with pytest.raises(AppError) as exc_info:
        validate_form_request_body(b"x" * (64 * 1024 + 1))
    assert "字节上限" in _message(exc_info)
    assert exc_info.value.code == "PLUGIN_FORM_PAYLOAD_TOO_LARGE"


def test_validate_form_request_body_requires_bytes():
    for raw in ({"word": "x"}, None, "{\"word\": \"x\"}"):
        with pytest.raises(AppError) as exc_info:
            validate_form_request_body(raw)
        assert exc_info.value.code == "PLUGIN_FORM_INVALID"


# ---------------------------------------------------------------- 提交动作校验


def test_submit_requires_post_and_normalizes():
    api = _api()
    api.page("form-page", _form(submit=_submit(method="post")))
    assert api.pages[0]["layout"]["submit"]["method"] == "POST"

    for method in ("GET", "get", "PUT", "DELETE", "PATCH"):
        with pytest.raises(AppError) as exc_info:
            _api().page("bad", _form(submit=_submit(method=method)))
        assert "只支持 POST" in _message(exc_info)


def test_submit_method_omitted_defaults_to_post():
    api = _api()
    api.page("form-page", _form(submit={"label": "保存", "route": "/words"}))
    assert api.pages[0]["layout"]["submit"]["method"] == "POST"


@pytest.mark.parametrize(
    "route, keyword",
    [
        ("words", "必须以 / 开头"),
        ("//evil.example.com/words", "协议相对"),
        ("https://evil.example.com/words", "协议/域名"),
        ("/../other", "不能包含 .."),
        ("/./items", "路径段"),
        ("/a/./b", "路径段"),
        ("/words?limit=1", "查询串"),
        ("/words#frag", "查询串"),
        ("/words\\x", "反斜杠"),
        ("/wo rds", "空白"),
        (" /words", "空白"),
        ("/words:80", "只能包含"),
        ("/words/中文", "只能包含"),
        (None, "必须是字符串"),
        (42, "必须是字符串"),
    ],
)
def test_submit_route_uses_same_whitelist_as_source(route, keyword):
    """``submit.route`` 与动态数据源 ``source.route`` 同一套相对路径白名单。"""
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(submit=_submit(route=route)))
    assert exc_info.value.code == "PLUGIN_PAGE_INVALID"
    assert keyword in _message(exc_info)


def test_source_route_and_submit_route_share_validation_matrix():
    """两个入口对同一批非法 route 的判定必须一致（防止只加固其中一条路径）。"""

    def _reason(exc: AppError) -> str:
        # 错误文案形如「插件页面声明非法（layout.submit.route）：<原因>」，
        # 路径部分不同，比较冒号后的原因即可。
        return exc.message.split("：", 1)[-1]

    for route in ("words", "//h/x", "https://h/x", "/../x", "/./x", "/x?y=1", "/x\\y", " /x"):
        with pytest.raises(AppError) as source_exc:
            _api().page(
                "bad-source",
                {
                    "type": "stat",
                    "source": {"route": route},
                    "value_path": "total",
                    "label": "x",
                },
            )
        with pytest.raises(AppError) as submit_exc:
            _api().page("bad-submit", _form(submit=_submit(route=route)))
        assert source_exc.value.code == submit_exc.value.code == "PLUGIN_PAGE_INVALID"
        assert _reason(source_exc.value) == _reason(submit_exc.value)


def test_submit_rejects_unknown_attributes_and_bad_limits():
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(submit=_submit(url="https://evil.example.com")))
    assert "不支持属性" in _message(exc_info)

    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(submit={"route": "/words"}))
    assert "不能为空" in _message(exc_info)

    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(submit=_submit(success_text="x" * 201)))
    assert "字符上限" in _message(exc_info)

    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(submit=_submit(success_text="成功\n换行")))
    assert "换行" in _message(exc_info)

    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(submit=_submit(reset="yes")))
    assert "布尔值" in _message(exc_info)

    with pytest.raises(AppError) as exc_info:
        _api().page("bad", _form(submit=["not", "object"]))
    assert "必须是对象" in _message(exc_info)


# ---------------------------------------------------------------- walker


def test_form_walkers_find_nested_forms_and_submit_entries():
    api = _api()
    api.page(
        "nested",
        {
            "type": "split",
            "left": {"type": "text", "text": "左"},
            "right": {
                "type": "grid",
                "children": [
                    {
                        "type": "card",
                        "title": "卡片",
                        "children": [
                            _form(fields=[_field(name="a", label="A")], submit=_submit(route="/a")),
                            _form(
                                fields=[_field(name="b", label="B", type="number")],
                                submit=_submit(route="/b", label="删除"),
                            ),
                        ],
                    }
                ],
            },
        },
    )
    layout = api.pages[0]["layout"]
    assert count_forms(layout) == 2
    assert form_submit_entries(layout) == [
        {"route": "/a", "method": "POST"},
        {"route": "/b", "method": "POST"},
    ]


def test_form_and_c6_can_share_a_page():
    """form + c6 混合页（P3-7）：两类组件的注册规则互不干扰。"""
    from src.plugins.pages import layout_uses_c6

    api = PluginAPI(
        "demo", permissions=["ui_page", "ui_c6"], c6_trusted=True
    )
    api.route("/words", lambda: {}, methods=("POST",))
    api.page(
        "mixed",
        {
            "type": "grid",
            "columns": 1,
            "children": [
                {"type": "c6", "bundle": "ui/index.html", "title": "自定义界面"},
                _form(submit=_submit(route="/words")),
            ],
        },
    )
    layout = api.pages[0]["layout"]
    assert layout_uses_c6(layout) is True
    assert count_forms(layout) == 1
    assert form_submit_entries(layout) == [{"route": "/words", "method": "POST"}]


def test_form_walkers_tolerate_very_deep_layout():
    deep: dict = _form()
    for _ in range(3000):
        deep = {"type": "card", "children": [deep]}
    # 超出 walker 深度上限的部分不遍历；关键是**不抛 RecursionError**
    assert count_forms(deep) == 0
    assert form_submit_entries(deep) == []
    shallow = {"type": "card", "children": [_form()]}
    assert count_forms(shallow) == 1
    assert MAX_LAYOUT_WALK_DEPTH >= 6


# ---------------------------------------------------------------- registry 守卫


def test_submit_route_missing_degrades_page_not_plugin():
    api = _api()
    api.route("/words", lambda: {}, methods=("POST",))
    api.page("good", _form(submit=_submit(route="/words")))
    api.page(
        "bad",
        _form(
            fields=[_field(name="word", label="单词")],
            submit=_submit(route="/missing"),
        ),
    )

    errors: list[dict] = []
    warnings = plugin_registry._apply_page_source_guard("demo", api, errors)

    assert [page["name"] for page in api.pages] == ["good"]
    assert len(warnings) == 1 and "bad" in warnings[0] and "POST /missing" in warnings[0]
    assert errors == [{"plugin_id": "demo", "error": warnings[0]}]


def test_submit_route_must_be_registered_as_post():
    """只注册了 GET 的同名路由不算：表单是写操作，必须 (route, POST) 精确匹配。"""
    api = _api()
    api.route("/words", lambda: {})  # 默认 GET
    api.page("bad", _form(submit=_submit(route="/words")))
    errors: list[dict] = []
    warnings = plugin_registry._apply_page_source_guard("demo", api, errors)
    assert warnings and "/words" in warnings[0]
    assert api.pages == []


def test_submit_route_registered_as_post_keeps_page():
    api = _api()
    api.route("/words", lambda: {}, methods=("GET", "POST"))
    api.page("good", _form(submit=_submit(route="/words")))
    errors: list[dict] = []
    assert plugin_registry._apply_page_source_guard("demo", api, errors) == []
    assert errors == []
    assert [page["name"] for page in api.pages] == ["good"]


def test_read_path_filters_late_registered_form_page():
    """register() 返回后再注册的页面绕过加载期守卫，读路径必须再滤一次。"""
    from src.plugins import pages

    api = _api()
    api.route("/words", lambda: {}, methods=("POST",))
    api.page("good", _form(submit=_submit(route="/words")))
    late = pages.build_page(
        api.plugin_id,
        "late",
        _form(submit=_submit(route="/nope")),
    )
    api.pages = [*api.pages, late]  # 模拟延迟注册/其它写路径

    visible = plugin_registry._visible_pages(api.plugin_id, api)
    assert [page["name"] for page in visible] == ["good"]
    registered = plugin_registry._registered_route_pairs(api)
    assert plugin_registry._page_missing_sources(late, registered) == [
        {"route": "/nope", "method": "POST"}
    ]
    assert plugin_registry._page_missing_sources(api.pages[0], registered) == []


def test_read_path_form_degradation_emits_warning_once():
    from src.plugins import pages

    plugin_registry._page_source_warnings = set()
    plugin_registry._external_errors = []
    api = _api()
    api.route("/words", lambda: {}, methods=("POST",))
    api.page("good", _form(submit=_submit(route="/words")))
    api.pages = [
        *api.pages,
        pages.build_page(
            api.plugin_id,
            "late",
            _form(title="迟到的表单", submit=_submit(route="/missing")),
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


# ---------------------------------------------------------------- 读路径复查 form 上限（P3-2）


def _valid_form_node(api) -> dict:
    """用 build_page 生成一个已校验的 form 节点（供篡改 api.pages 用）。"""
    from src.plugins import pages

    return pages.build_page(api.plugin_id, "one", _form())["layout"]


def test_read_path_degrades_page_with_too_many_forms():
    plugin_registry._page_source_warnings = set()
    plugin_registry._external_errors = []
    api = _api()
    api.route("/words", lambda: {}, methods=("POST",))
    api.page("good", _form(submit=_submit(route="/words")))
    form_node = _valid_form_node(api)
    api.pages = [
        *api.pages,
        {
            "name": "tampered",
            "title": "被改写",
            "layout": {
                "type": "grid",
                "children": [copy.deepcopy(form_node) for _ in range(MAX_FORMS_PER_PAGE + 1)],
            },
        },
    ]

    visible = plugin_registry._visible_pages(api.plugin_id, api)
    assert [page["name"] for page in visible] == ["good"]
    errors = [
        entry["error"]
        for entry in plugin_registry._external_errors
        if entry.get("plugin_id") == api.plugin_id
    ]
    assert any("tampered" in err and "表单数" in err for err in errors)
    assert form_limits_problem(api.pages[1]["layout"]) is not None


def test_read_path_degrades_page_with_too_many_form_fields():
    plugin_registry._page_source_warnings = set()
    plugin_registry._external_errors = []
    api = _api()
    api.route("/words", lambda: {}, methods=("POST",))
    api.page("good", _form(submit=_submit(route="/words")))
    tampered_form = {
        "type": "form",
        "fields": [
            {"type": "text", "name": f"f{i}", "label": f"F{i}", "required": False, "maxLength": 200}
            for i in range(MAX_FORM_FIELDS + 1)
        ],
        "submit": {"label": "保存", "route": "/words", "method": "POST", "reset": False},
    }
    api.pages = [
        *api.pages,
        {"name": "tampered", "title": "被改写", "layout": tampered_form},
    ]

    visible = plugin_registry._visible_pages(api.plugin_id, api)
    assert [page["name"] for page in visible] == ["good"]
    errors = [
        entry["error"]
        for entry in plugin_registry._external_errors
        if entry.get("plugin_id") == api.plugin_id
    ]
    assert any("tampered" in err and "字段数" in err for err in errors)


# ---------------------------------------------------------------- 真实外部插件降级


_PLUGIN_ID = "c2-form-broken-demo"
_MANIFEST = {
    "id": _PLUGIN_ID,
    "name": "坏表单演示",
    "version": "0.1.0",
    "api_version": "1",
    "entry": "main.py",
    "permissions": ["ui_page"],
}
_MAIN_PY = '''\
PLUGIN = {"id": "c2-form-broken-demo", "name": "坏表单演示"}


def register(api):
    api.route("/add", lambda: {"ok": True}, methods=("POST",))
    api.page(
        "good",
        {
            "type": "form",
            "fields": [{"name": "word", "label": "单词", "type": "text"}],
            "submit": {"label": "添加", "route": "/add", "method": "POST"},
        },
    )
    api.page(
        "bad",
        {
            "type": "form",
            "fields": [{"name": "word", "label": "单词", "type": "text"}],
            # 只注册了 GET 的接口 → 表单页应被降级
            "submit": {"label": "删除", "route": "/remove", "method": "POST"},
        },
    )
'''


@pytest.fixture()
def broken_form_external(monkeypatch):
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


def test_missing_submit_route_degrades_page_not_plugin(broken_form_external):
    status = plugin_registry.status()
    item = {row["plugin_id"]: row for row in status["external"]}[_PLUGIN_ID]
    assert item["enabled"] is True
    assert item["state"] == "ready"
    assert [page["name"] for page in item["pages"]] == ["good"]
    assert plugin_registry.page_entry(_PLUGIN_ID, "bad") is None
    assert plugin_registry.page_entry(_PLUGIN_ID, "good") is not None
    errors = [row for row in status["errors"] if row.get("plugin_id") == _PLUGIN_ID]
    assert any("bad" in row["error"] and "/remove" in row["error"] for row in errors)
