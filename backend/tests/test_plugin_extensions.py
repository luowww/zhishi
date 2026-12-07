"""宿主扩展槽（api.extensions）：槽位白名单、字段校验、权限与覆盖。"""

from __future__ import annotations

import pytest

from src.core.errors import AppError
from src.plugins import extensions
from src.plugins.api import PluginAPI

SLOT = "quiz.question.detail"


def _api(permissions=("ui_slot",)) -> PluginAPI:
    return PluginAPI("demo", permissions=list(permissions))


def test_registers_items_on_known_slot():
    api = _api()
    api.extensions(
        SLOT,
        [
            {"id": "word-tip", "title": "生词", "text": "abandon：放弃"},
            {
                "title": "拓展",
                "links": [{"label": "去题库", "href": "/quiz"}],
            },
        ],
    )
    assert list(api.extension_slots) == [SLOT]
    items = api.extension_slots[SLOT]
    assert len(items) == 2
    assert items[0] == {"id": "word-tip", "title": "生词", "text": "abandon：放弃"}
    assert items[1]["links"] == [{"label": "去题库", "href": "/quiz"}]
    assert api.summary()["extensions"] == [SLOT]


def test_unknown_slot_rejected():
    with pytest.raises(AppError) as exc_info:
        _api().extensions("quiz.unknown.slot", [{"title": "x"}])
    assert exc_info.value.code == "PLUGIN_EXTENSION_INVALID"
    assert "不支持的槽位" in exc_info.value.message
    assert SLOT in exc_info.value.message


def test_requires_ui_slot_permission():
    api = PluginAPI("demo", permissions=["ui_page"])
    with pytest.raises(AppError) as exc_info:
        api.extensions(SLOT, [{"title": "x"}])
    assert exc_info.value.status_code == 403
    assert exc_info.value.code == "PLUGIN_PERMISSION_DENIED"


@pytest.mark.parametrize(
    "items, keyword",
    [
        ([], "不能为空数组"),
        ({"title": "不是数组"}, "必须是条目数组"),
        ([{"title": "x", "html": "<b>x</b>"}], "未知属性"),
        ([{"id": "BAD ID", "title": "x"}], "id"),
        ([{"title": "x" * (extensions.MAX_TITLE + 1)}], "字符上限"),
        ([{"text": "x" * (extensions.MAX_TEXT + 1)}], "字符上限"),
        ([{"links": [{"label": "x", "href": "javascript:alert(1)"}]}], "只允许"),
        ([{"title": "   "}], "至少要有"),
        ([{"title": "x"}] * (extensions.MAX_ITEMS + 1), "最多"),
    ],
)
def test_rejects_invalid_items(items, keyword):
    with pytest.raises(AppError) as exc_info:
        _api().extensions(SLOT, items)
    assert keyword in exc_info.value.message


def test_rejects_unknown_link_keys():
    with pytest.raises(AppError) as exc_info:
        _api().extensions(SLOT, [{"links": [{"label": "x", "href": "/quiz", "target": "_blank"}]}])
    assert "未知属性" in exc_info.value.message


def test_same_slot_overwrites_previous_payload():
    api = _api()
    api.extensions(SLOT, [{"title": "第一版"}])
    api.extensions(SLOT, [{"title": "第二版"}, {"title": "第二版-2"}])
    assert [item["title"] for item in api.extension_slots[SLOT]] == ["第二版", "第二版-2"]


def test_closed_api_drops_late_registrations():
    api = _api()
    api.close()
    api.extensions(SLOT, [{"title": "x"}])
    assert api.extension_slots == {}
