"""本轮 bug 修复的回归测试（去重 / 进度新旧 / 幂等 / 列表合并）。"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

from src.api.questions import _merge_cloud_and_local_questions
from src.models import (
    ChapterStudyPlan,
    ChapterStudyPlanProgress,
    Document,
    GlobalQuestion,
)
from src.services.question import _canonical, _hash_question, question_service
from src.services.study_plan import _ProgressShim


def test_canonical_normalizes_stem_options_and_answer():
    q1 = {
        "stem": "1. 下列说法正确的是？",
        "question_type": "single_choice",
        "options": [{"key": "A", "text": "甲"}, {"key": "B", "text": "乙"}],
        "answer": "A",
    }
    q2 = {
        "stem": "下列说法正确的是",
        "question_type": "single_choice",
        "options": [{"key": "B", "text": "乙。"}, {"key": "A", "text": "甲"}],
        "answer": "甲",
    }
    assert _canonical(q1) == _canonical(q2)
    assert _hash_question(q1) == _hash_question(q2)


def test_store_question_reuses_normalized_duplicate(db):
    doc = db.get(Document, "doc_test")
    q1 = {
        "stem": "下列说法正确的是？",
        "question_type": "single_choice",
        "options": [{"key": "A", "text": "甲"}, {"key": "B", "text": "乙"}],
        "answer": "A",
        "explanation": "解析",
    }
    q2 = {
        "stem": "1. 下列说法正确的是",
        "question_type": "single_choice",
        "options": [{"key": "B", "text": "乙"}, {"key": "A", "text": "甲"}],
        "answer": "甲",
        "explanation": "解析",
    }
    gq1, created1 = question_service.store_question(db, doc, q1)
    db.commit()
    gq2, created2 = question_service.store_question(db, doc, q2)
    db.commit()

    assert created1 is True
    assert created2 is False
    assert gq1.id == gq2.id
    assert db.query(GlobalQuestion).filter(GlobalQuestion.id == gq1.id).count() == 1


def test_progress_prefers_newer_local_over_stale_cloud(db, service, monkeypatch):
    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id="ch1",
        chapter_title="第一章",
        status="ready",
        plan_json=json.dumps(
            {
                "levels": [
                    {
                        "index": 0,
                        "knowledge_point": {"title": "加法", "points": ["加法"], "tip": ""},
                        "question_ids": ["q_test_1"],
                    }
                ]
            },
            ensure_ascii=False,
        ),
    )
    db.add(plan)
    db.flush()
    now = datetime.now(timezone.utc)
    local = ChapterStudyPlanProgress(
        plan_id=plan.id,
        current_level=0,
        queue_json=json.dumps(["q_test_1"]),
        cleared_json="[]",
        attempts_json="{}",
        status="active",
        updated_at=now,
    )
    db.add(local)
    db.commit()

    stale_cloud = {
        "plan_id": plan.id,
        "current_level": 0,
        "queue_json": "[]",
        "cleared_json": "[]",
        "attempts_json": "{}",
        "status": "active",
        "updated_at": (now - timedelta(seconds=10)).isoformat(),
    }

    monkeypatch.setattr(
        "src.services.cloud_read.list_progress",
        lambda _db, *, document_id=None, plan_id=None: {"progress": [stale_cloud]},
    )

    out = service.plan_out(db, plan)
    assert out["progress"]["queue"] == ["q_test_1"]
    assert out["progress"]["awaiting_knowledge"] is False
    assert out["next_question"] is not None
    assert out["next_question"]["question_id"] == "q_test_1"


def test_answer_repeat_for_cleared_question_is_idempotent(db, service, monkeypatch):
    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id="ch1",
        chapter_title="第一章",
        status="ready",
        plan_json=json.dumps(
            {
                "levels": [
                    {
                        "index": 0,
                        "knowledge_point": {"title": "加法", "points": ["加法"], "tip": ""},
                        "question_ids": ["q_test_1"],
                    },
                    {
                        "index": 1,
                        "knowledge_point": {"title": "减法", "points": ["减法"], "tip": ""},
                        "question_ids": ["q_test_1"],
                    },
                ]
            },
            ensure_ascii=False,
        ),
    )
    db.add(plan)
    db.flush()
    db.add(
        ChapterStudyPlanProgress(
            plan_id=plan.id,
            current_level=0,
            queue_json=json.dumps(["q_test_1", "q_test_2"]),
            cleared_json="[]",
            attempts_json="{}",
            status="active",
        )
    )
    db.add(
        GlobalQuestion(
            id="q_test_2",
            content_hash="hash-q-test-2",
            stem="2-1=?",
            question_type="fill_blank",
            answer="1",
            explanation="",
        )
    )
    db.commit()

    async def fake_submit_answer(*_args, **_kwargs):
        return {"status": "correct", "feedback": "答对了"}

    monkeypatch.setattr("src.services.study_plan.quiz_service.submit_answer", fake_submit_answer)

    first = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="2",
            time_spent_seconds=1,
        )
    )
    assert first["progress"]["queue"] == ["q_test_2"]

    second = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="2",
            time_spent_seconds=1,
        )
    )
    assert second["answer"]["status"] == "already_answered"
    assert second["progress"]["queue"] == ["q_test_2"]


def test_merge_cloud_and_local_questions_keeps_local_new_questions():
    cloud = {
        "questions": [{"id": "q1", "stem": "1+1=?", "question_type": "fill_blank", "answer": "2"}],
        "total": 1,
    }
    local = {
        "questions": [
            {"id": "q1", "stem": "1+1=?", "question_type": "fill_blank", "answer": "2"},
            {"id": "q2", "stem": "2+2=?", "question_type": "fill_blank", "answer": "4"},
        ],
        "total": 2,
    }
    merged = _merge_cloud_and_local_questions(cloud, local)
    assert [q["id"] for q in merged["questions"]] == ["q1", "q2"]
    assert merged["total"] == 2


def test_progress_shim_parses_updated_at():
    shim = _ProgressShim({"plan_id": "p", "updated_at": "2026-01-01T10:00:00Z"})
    assert shim.updated_at is not None
    assert shim.updated_at.tzinfo is not None
