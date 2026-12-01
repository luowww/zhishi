"""学习计划章节迁移的回归测试（目录重新提取时用）。

覆盖的是 ``kb.migrate_study_plans``：重新提取目录会生成新 chapter_id，
计划必须跟着迁过去，否则工作台会显示「这一章没有计划」，用户进度看起来就丢了。
"""

from __future__ import annotations

import pytest

from src.models import ChapterStudyPlan


def _plan(db, plan_id: str, chapter_id: str, title: str) -> ChapterStudyPlan:
    plan = ChapterStudyPlan(
        id=plan_id,
        document_id="doc_test",
        chapter_id=chapter_id,
        chapter_title=title,
        status="ready",
    )
    db.add(plan)
    db.commit()
    return plan


OLD_PATH = {
    "title": "测试讲义",
    "chapters": [
        {"id": "old_ch1", "title": "第1章 线性表"},
        {"id": "old_ch2", "title": "第2章 栈与队列"},
    ],
}

# 新目录：标题只差空格 / 标点（这是重新提取的常态），实质用词不变
NEW_PATH = {
    "title": "测试讲义",
    "chapters": [
        {"id": "new_ch1", "title": "第1章　线性表"},
        {"id": "new_ch2", "title": "第2章 栈与队列"},  # 只差空格
        {"id": "new_ch3", "title": "第3章 树"},
    ],
}


def test_migrates_by_normalized_title(db):
    """标题归一化后相同 → 迁到新 id，并同步更新章节名。"""
    from src.services.kb import migrate_study_plans

    _plan(db, "p1", "old_ch1", "第1章 线性表")
    _plan(db, "p2", "old_ch2", "第2章 栈与队列")

    stats = migrate_study_plans(db, "doc_test", OLD_PATH, NEW_PATH)

    assert stats["updated"] == 2
    assert db.get(ChapterStudyPlan, "p1").chapter_id == "new_ch1"
    # 章节名以新目录为准（标题可能被重新措辞过）
    assert db.get(ChapterStudyPlan, "p1").chapter_title == "第1章　线性表"


def test_already_new_id_is_kept(db):
    """已经在用新 id 的计划不动（重复跑迁移应该幂等）。"""
    from src.services.kb import migrate_study_plans

    _plan(db, "p1", "new_ch1", "第1章 线性表")

    stats = migrate_study_plans(db, "doc_test", OLD_PATH, NEW_PATH)

    assert stats["updated"] == 0
    assert stats["kept"] == 1
    assert db.get(ChapterStudyPlan, "p1").chapter_id == "new_ch1"


def test_unmatched_plan_kept_untouched(db):
    """新目录里找不到同名章节 → 保持原样（宁可显示「没有计划」，也不串到别的章）。"""
    from src.services.kb import migrate_study_plans

    _plan(db, "p1", "old_gone", "已经删掉的章节")

    stats = migrate_study_plans(db, "doc_test", OLD_PATH, NEW_PATH)

    assert stats["updated"] == 0
    assert stats["kept"] == 1
    assert db.get(ChapterStudyPlan, "p1").chapter_id == "old_gone"


def test_other_document_untouched(db):
    """别的书的计划一律不碰。"""
    from src.services.kb import migrate_study_plans

    plan = _plan(db, "p1", "old_ch1", "第1章 线性表")
    plan.document_id = "doc_other"
    db.commit()

    stats = migrate_study_plans(db, "doc_test", OLD_PATH, NEW_PATH)

    assert stats["updated"] == 0
    assert db.get(ChapterStudyPlan, "p1").chapter_id == "old_ch1"


def test_empty_new_path_is_noop(db):
    """新目录空（提取失败）→ 什么都不动。"""
    from src.services.kb import migrate_study_plans

    _plan(db, "p1", "old_ch1", "第1章 线性表")

    stats = migrate_study_plans(db, "doc_test", OLD_PATH, {"chapters": []})

    assert stats["updated"] == 0
    assert db.get(ChapterStudyPlan, "p1").chapter_id == "old_ch1"


@pytest.mark.parametrize(
    "old_title,new_title",
    [
        ("第1章 线性表", "第1章　线性表"),  # 全角空格
        ("第1章 线性表", "第1章线性表"),  # 没空格
        ("第1章 线性表", "第1章 · 线性表"),  # 加了分隔符
    ],
)
def test_title_normalization_variants(db, old_title, new_title):
    """标点 / 空格差异不该影响匹配。"""
    from src.services.kb import migrate_study_plans

    _plan(db, "p1", "old_x", old_title)
    new_path = {"chapters": [{"id": "new_x", "title": new_title}]}

    stats = migrate_study_plans(db, "doc_test", {"chapters": []}, new_path)

    assert stats["updated"] == 1
    assert db.get(ChapterStudyPlan, "p1").chapter_id == "new_x"
