"""章节归一化的回归测试。

背景（2026-12-04 平板实测）：目录生成成功，但**每一章的标题都是空串**，
只有 key_points 是对的。原因是模型把标题放在 ``chapter_title`` 键里，
而 ``norm_title`` 只认 title / name / zh / raw。
"""

from __future__ import annotations

from src.tools.learning_path_tools import norm_chapters, norm_title


def test_title_key_variants():
    assert norm_title("第一章 行列式") == "第一章 行列式"
    assert norm_title({"title": "第一章"}) == "第一章"
    assert norm_title({"chapter_title": "第二章 性质"}) == "第二章 性质"
    assert norm_title({"chapterTitle": "第三章"}) == "第三章"
    assert norm_title({"章节": "第四章"}) == "第四章"
    # 未知键但只有一个非空字符串 -> 退化取它
    assert norm_title({"whatever": "第五章"}) == "第五章"
    assert norm_title(None) == ""
    assert norm_title({"title": "  "}) == ""


def test_norm_chapters_keeps_title_from_chapter_title():
    """线上失败的形状：title 缺省、chapter_title 有值。"""
    raw = [
        {
            "order": 1,
            "chapter_title": "第一章 行列式的基本概念",
            "key_points": ["行列式的定义", "逆序数"],
            "start_page": 1,
            "end_page": 3,
        },
        {
            "order": 2,
            "chapter_title": "第二章 行列式的性质",
            "key_points": ["转置不变性", "行交换变号"],
        },
    ]
    chapters = norm_chapters(raw)

    assert [c["title"] for c in chapters] == ["第一章 行列式的基本概念", "第二章 行列式的性质"]
    assert chapters[0]["start_page"] == 1 and chapters[0]["end_page"] == 3
    assert chapters[1]["key_points"] == ["转置不变性", "行交换变号"]


def test_norm_chapters_accepts_json_string():
    raw = '[{"title": "第一章", "order": 1, "key_points": ["定义"]}]'
    chapters = norm_chapters(raw)
    assert len(chapters) == 1
    assert chapters[0]["title"] == "第一章"


def test_norm_chapters_skips_junk():
    assert norm_chapters(None) == []
    assert norm_chapters("not json") == []
    assert norm_chapters([{"order": 1}, "x", None]) == [
        {"title": "", "order": 1, "key_points": []}
    ]
