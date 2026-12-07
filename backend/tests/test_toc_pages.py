"""目录页定位 / 摘录识别 / 标题匹配 的回归测试。

背景（2026-12-05）：一本 476 页刷题本的 12 页摘录，目录横跨前几页。
- 原来固定喂 `pages[:8]`，完整教材的目录常在 3~15 页，前面还夹封面/序言，
  很容易把目录尾部切掉，模型只能列出前几章；
- 目录里的点线行自带**印刷页码**（`第1章 函数极限与连续.... 7`），以前完全没用上，
  也就没法识别「这是摘录、页码对不上」；
- 章节标题带「（基础篇）」这类后缀时，正文页眉只有半个标题，字面匹配永远落空。
"""

from __future__ import annotations

from src.tools.learning_path_tools import (
    _match_key,
    pick_front_pages,
    printed_page_span,
    toc_score,
)

TOC_PAGE = """26 版张宇 1000 题刷题本（数一）
一篇 高等数学（公众号：考研经验超市）.... 1
    零基础 .... 1
第1章 函数极限与连续.... 7
    基础篇 .... 7
    强化篇 .... 14
第2章 数列极限.... 27
    基础篇 .... 27
第3章 一元函数微分学的概念.... 38
"""

BODY_PAGE = "## 第 7 页\n\n函数极限的定义：设 f 在点 x0 的某去心邻域内有定义……" * 20


def test_toc_score_separates_toc_from_body():
    assert toc_score(TOC_PAGE) >= 6
    assert toc_score(BODY_PAGE) == 0
    assert toc_score("") == 0


def test_pick_front_pages_prefers_toc_block():
    # 第 1 页封面，4~5 页目录，6+ 正文
    pages = [
        (1, "封面 书名"),
        (2, "版权页"),
        (3, "前言"),
        (4, TOC_PAGE),
        (5, TOC_PAGE),
        (6, BODY_PAGE),
        (7, BODY_PAGE),
        (8, BODY_PAGE),
    ]
    picked = pick_front_pages(pages, limit=6)
    assert 4 in picked and 5 in picked  # 目录区必须在
    assert 1 in picked  # 封面留着
    assert len(picked) <= 6


def test_pick_front_pages_without_toc_falls_back_to_head():
    pages = [(i, BODY_PAGE) for i in range(1, 11)]
    assert pick_front_pages(pages, limit=4) == [1, 2, 3, 4]


def test_pick_front_pages_empty():
    assert pick_front_pages([], limit=8) == []


def test_printed_page_span_reads_dot_leaders():
    pages = [(4, TOC_PAGE), (5, "第9章 参数估计与假设检验.... 466")]
    assert printed_page_span(pages) == 466


def test_printed_page_span_without_dot_leaders():
    assert printed_page_span([(1, BODY_PAGE)]) == 0


def test_match_key_strips_parenthetical_suffix():
    # 正文页眉只写「第1章 函数极限与连续」，标题带（基础篇）也要能匹配
    assert _match_key("第1章 函数极限与连续（基础篇）") == _match_key("第1章 函数极限与连续")
    assert _match_key("零基础（预备知识）").startswith("零基础")


# ---------------------------------------------------------------- 页码回填


from src.tools.learning_path_tools import fill_chapter_pages  # noqa: E402

TOC_2 = """封面书
第1章 函数极限与连续.... 7
第2章 数列极限.... 27
零基础 .... 1
"""


def test_title_key_strips_markdown_markers():
    """分页正文带 '## '，不剥 '#' 的话标题永远匹配不上。"""
    from src.tools.learning_path_tools import title_key

    assert title_key("## 第一篇 高等数学 ## 零基础") == title_key("第一篇 高等数学 · 零基础")


def test_fill_chapter_pages_skips_toc_recognized_by_dot_leaders(tmp_path, monkeypatch):
    """只有 2 章时，目录页靠「点线行 ≥3」也能认出来，不会被当成正文起点。"""
    from src.core import storage as storage_mod

    pages = {
        1: TOC_2,
        2: "## 前言行",
        4: "## 第一篇 高等数学 ## 零基础\n题目 1 …",
        10: "## 第1章 函数极限与连续\n题目 2 …",
    }
    files = {}
    for num, text in pages.items():
        p = tmp_path / f"page_{num:03d}.md"
        p.write_text(text, encoding="utf-8")
        files[num] = p

    class FakeStorage:
        def list_pages(self, doc_id):
            return sorted(files.items())

    monkeypatch.setattr(storage_mod, "storage", FakeStorage())

    path = {
        "chapters": [
            {"title": "第一篇 高等数学 · 零基础", "order": 1},
            {"title": "第1章 函数极限与连续（基础篇）", "order": 2},
        ]
    }
    filled = fill_chapter_pages("doc", path)

    assert filled == 2
    assert path["chapters"][0]["start_page"] == 4
    assert path["chapters"][0]["end_page"] == 9
    assert path["chapters"][1]["start_page"] == 10
    assert path["chapters"][1]["end_page"] == 10  # 最后一章到全书末页（此处末页=10）


def test_learning_path_api_keeps_chapter_pages(db):
    """接口序列化不能丢页码。

    实测：库里 path_json 明明是 4~9 / 10~12，接口返回却全是 null ——
    `_learning_path_out` 构造 LearningPathChapter 时漏传了 start_page/end_page，
    schema 默认 None，前端因此永远看不到页码。
    """
    import json as _json

    from src.api.kb import _learning_path_out
    from src.models import DocumentLearningPath

    rec = DocumentLearningPath(
        document_id="doc-pages",
        status="generated",
        path_json=_json.dumps(
            {
                "title": "书",
                "chapters": [
                    {"id": "c1", "title": "第一章", "order": 1, "start_page": 3, "end_page": 7},
                    {"id": "c2", "title": "第二章", "order": 2},
                ],
            },
            ensure_ascii=False,
        ),
    )
    db.add(rec)
    db.commit()

    out = _learning_path_out("doc-pages", rec)
    assert out.chapters[0].start_page == 3
    assert out.chapters[0].end_page == 7
    assert out.chapters[1].start_page is None
    assert out.chapters[1].end_page is None

