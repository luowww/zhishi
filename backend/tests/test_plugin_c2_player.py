"""C2 ``player`` 组件节点（M1 听力播放器）的声明校验。

覆盖：合法声明归一化、地址白名单、cue 时间轴校验（顺序/区间/上限）、
每页 player 数量上限，以及 walker 在嵌套组件树里的计数。
"""

from __future__ import annotations

import pytest

from src.core.errors import AppError
from src.plugins import pages
from src.plugins.api import PluginAPI


def _api(permissions=("ui_page",)) -> PluginAPI:
    return PluginAPI("demo", permissions=list(permissions))


def _err(exc_info) -> AppError:
    return exc_info.value


def _player(**overrides) -> dict:
    node = {
        "type": "player",
        "src": "/api/v1/plugins/demo/audio/a1",
        "title": "听力 1",
        "cues": [
            {"start": 0, "end": 3.5, "text": "第一句"},
            {"start": 3.5, "end": 7},
        ],
    }
    node.update(overrides)
    return node


def test_accepts_player_node_and_normalizes():
    api = _api()
    api.page("listening", _player())

    page = api.pages[0]
    layout = page["layout"]
    assert layout["type"] == "player"
    assert layout["src"] == "/api/v1/plugins/demo/audio/a1"
    assert layout["title"] == "听力 1"
    # 时间是数字（int → float），缺 text 的 cue 保留，文本原样
    assert layout["cues"] == [
        {"start": 0.0, "end": 3.5, "text": "第一句"},
        {"start": 3.5, "end": 7.0},
    ]


def test_player_without_optional_fields():
    api = _api()
    api.page("listening", {"type": "player", "src": "/a.mp3"})
    layout = api.pages[0]["layout"]
    assert layout == {"type": "player", "src": "/a.mp3"}


def test_player_accepts_https_src():
    api = _api()
    api.page("listening", {"type": "player", "src": "https://cdn.example.com/a.mp3"})
    assert api.pages[0]["layout"]["src"] == "https://cdn.example.com/a.mp3"


def test_player_in_nested_tree_is_kept_and_counted():
    layout = {
        "type": "card",
        "title": "听力",
        "children": [
            {"type": "text", "text": "先听一遍"},
            _player(),
            {"type": "grid", "columns": 1, "children": [_player(title="第二段")]},
        ],
    }
    cleaned = pages.build_page("demo", "nested", layout)
    assert pages.count_player_nodes(cleaned["layout"]) == 2

    api = _api()
    api.page("nested", layout)
    assert api.pages[0]["layout"]["children"][1]["type"] == "player"


@pytest.mark.parametrize(
    "node, keyword",
    [
        # 组件属性白名单（音频必须平铺在 src，不是嵌套 audio 对象）
        (_player(audio={"src": "/a.mp3"}), "不支持属性"),
        (_player(speeds=[0.75, 1]), "不支持属性"),
        (_player(autoplay=True), "不支持属性"),
        # 地址必须是站内绝对路径或 https（与 link 同一套规则）
        ({"type": "player", "src": "javascript:alert(1)"}, "只允许站内绝对路径"),
        ({"type": "player", "src": "http://example.com/a.mp3"}, "只允许站内绝对路径"),
        ({"type": "player", "src": "//evil.example.com/a.mp3"}, "协议相对地址"),
        ({"type": "player", "src": "relative/a.mp3"}, "只允许站内绝对路径"),
        ({"type": "player", "src": "/\\evil.com/a.mp3"}, "反斜杠"),
        ({"type": "player", "src": ""}, "不能为空"),
        # cues 结构 / 类型
        (_player(cues=[{"start": 0, "end": 3, "speaker": "M"}]), "不支持属性"),
        (_player(cues=[{"start": "0", "end": 3}]), "有限的数字"),
        (_player(cues=[{"start": 0, "end": None}]), "有限的数字"),
        (_player(cues=[{"start": True, "end": 3}]), "有限的数字"),
        (_player(cues=[{"start": -1, "end": 3}]), "0 <= start < end"),
        (_player(cues=[{"start": 3, "end": 3}]), "0 <= start < end"),
        (_player(cues=[{"start": 5, "end": 3}]), "0 <= start < end"),
        (
            _player(cues=[{"start": 0, "end": pages.MAX_PLAYER_SECONDS + 1}]),
            "24 小时",
        ),
        (_player(cues=[{"start": 5, "end": 6}, {"start": 1, "end": 2}]), "升序"),
        (_player(cues="not-a-list"), "必须是数组"),
        (_player(cues=list(range(3))), "cue 必须是对象"),
        (
            _player(
                cues=[{"start": i, "end": i + 0.5} for i in range(pages.MAX_PLAYER_CUES + 1)]
            ),
            "条 cue",
        ),
        (_player(cues=[{"start": 0, "end": 1, "text": "x" * (pages.MAX_PLAYER_CUE_TEXT + 1)}]), "字符上限"),
        (_player(title="x" * (pages.MAX_PLAYER_TITLE + 1)), "字符上限"),
    ],
)
def test_rejects_invalid_player_nodes(node, keyword):
    with pytest.raises(AppError) as exc_info:
        _api().page("bad", node)
    assert _err(exc_info).code == "PLUGIN_PAGE_INVALID"
    assert keyword in _err(exc_info).message


def test_rejects_too_many_player_nodes_per_page():
    layout = {
        "type": "grid",
        "columns": 1,
        "children": [_player() for _ in range(pages.MAX_PLAYER_NODES_PER_PAGE + 1)],
    }
    with pytest.raises(AppError) as exc_info:
        _api().page("many", layout)
    assert "个 player 组件" in _err(exc_info).message


def test_player_page_is_serialized_into_payload():
    """页面声明最终会被 registry 序列化下发给前端：布局里必须有 player 节点。"""
    api = _api()
    api.page("listening", {"type": "player", "src": "/a.mp3", "cues": [{"start": 0, "end": 2}]})
    summary = api.pages[0]
    assert summary["name"] == "listening"
    assert summary["layout"]["type"] == "player"
    assert summary["layout"]["cues"] == [{"start": 0.0, "end": 2.0}]
