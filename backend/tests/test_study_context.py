"""学习关卡上下文：用户自己在 Tina 里手打问题时，也要带上「在第几关 / 哪道题」。

上下文是**附在用户消息前面**（跟关卡页自己拼的【学习关卡】前缀同一套写法），
不进系统提示词 —— 系统提示词保持稳定，上下文只跟着这一轮走。

覆盖：
1. 设了 study-context → 前缀里有章节、第几关、知识点、当前题干、作答状态；
2. 传 None 清空 → 不再附前缀（退出关卡页就失效）；
3. 消息自己已经以【学习关卡】开头时不重复拼；
4. 计划 / 会话不存在时不抛异常，返回空串。

只用临时 SQLite（见 conftest.py），不碰 data/zhishi.db。
"""

from __future__ import annotations

import json

from src.models import ChapterStudyPlan, ChapterStudyPlanProgress, ChatSession
from src.services.chat import chat_service


def _seed_plan(db, *, level_index: int = 0) -> ChapterStudyPlan:
    """一份两关的计划：第 0 关是 conftest 里那道 q_test_1。"""
    session = ChatSession(title="关卡学习 · 第2章 线性表")
    db.add(session)

    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id="ch1",
        chapter_title="第2章 线性表",
        status="ready",
        plan_json=json.dumps(
            {
                "levels": [
                    {
                        "index": 0,
                        "knowledge_point": {
                            "title": "单链表",
                            "points": ["结点含 data/next", "插入要先改指针再断链"],
                        },
                        "question_ids": ["q_test_1"],
                    },
                    {
                        "index": 1,
                        "knowledge_point": {"title": "顺序表", "points": ["随机访问 O(1)"]},
                        "question_ids": [],
                    },
                ]
            },
            ensure_ascii=False,
        ),
    )
    db.add(plan)
    db.commit()
    db.refresh(plan)

    plan.chat_session_id = session.id
    db.add(
        ChapterStudyPlanProgress(
            plan_id=plan.id,
            current_level=level_index,
            attempts_json=json.dumps({"q_test_1": 2}),
            cleared_json=json.dumps([]),
        )
    )
    db.commit()
    return plan


def test_study_context_has_level_and_question(db):
    plan = _seed_plan(db)
    chat_service.set_study_context(db, plan.chat_session_id, plan.id, 0, "q_test_1")

    text = chat_service._study_context_text(db, plan.chat_session_id)

    assert text.startswith("【学习关卡】")
    assert "第2章 线性表" in text
    assert "第 1/2 关" in text
    assert "知识点：单链表" in text
    assert "1+1=?" in text  # 当前题干
    assert "答错 2 次" in text


def test_study_context_cleared_when_leaving(db):
    plan = _seed_plan(db)
    chat_service.set_study_context(db, plan.chat_session_id, plan.id, 0, "q_test_1")
    assert chat_service._study_context_text(db, plan.chat_session_id)

    chat_service.set_study_context(db, plan.chat_session_id, None)
    assert chat_service._study_context_text(db, plan.chat_session_id) == ""


def test_prefix_attached_once_per_question(db):
    """换题/换关才交代一次：同一题的追问不再重复拼前缀。"""
    plan = _seed_plan(db)
    chat_service.set_study_context(db, plan.chat_session_id, plan.id, 0, "q_test_1")

    first = chat_service._with_study_context(db, plan.chat_session_id, "为什么单调才可逆？")
    assert first.startswith("【学习关卡】")
    assert first.endswith("为什么单调才可逆？")
    assert "\n\n" in first

    # 同一题继续追问 → 只发自己的问题
    second = chat_service._with_study_context(db, plan.chat_session_id, "那反过来呢？")
    assert second == "那反过来呢？"

    # 换到下一题 → 重新交代一次
    chat_service.set_study_context(db, plan.chat_session_id, plan.id, 0, "q_test_2")
    third = chat_service._with_study_context(db, plan.chat_session_id, "这题怎么做？")
    assert third.startswith("【学习关卡】")
    assert third.endswith("这题怎么做？")


def test_button_message_keeps_its_own_prefix(db):
    """关卡页按钮发的消息自带【学习关卡】前缀 → 原样放行，也不算「已交代」。"""
    plan = _seed_plan(db)
    chat_service.set_study_context(db, plan.chat_session_id, plan.id, 0, "q_test_1")

    already = "【学习关卡】第 1 / 2 关\n知识点：单链表\n我的问题：这一步为什么？"
    assert chat_service._with_study_context(db, plan.chat_session_id, already) == already

    # 之后手打的第一句仍然会带上完整上下文
    merged = chat_service._with_study_context(db, plan.chat_session_id, "再讲讲")
    assert merged.startswith("【学习关卡】")
    assert "1+1=?" in merged


def test_study_context_survives_unknown_ids(db):
    plan = _seed_plan(db)
    # 计划不存在：返回空串而不是 500
    chat_service.set_study_context(db, plan.chat_session_id, "plan_missing", 0, None)
    assert chat_service._study_context_text(db, plan.chat_session_id) == ""
    assert chat_service._with_study_context(db, plan.chat_session_id, "原话") == "原话"
    # 会话不存在：不抛异常
    chat_service.set_study_context(db, "session_missing", plan.id, 0, None)
