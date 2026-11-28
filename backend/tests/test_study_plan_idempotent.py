"""关卡学习「建计划幂等 + 卡住记录」回归测试。

覆盖：
1. 连点两次 → 同一份计划，第二次 created=False；
2. 最近一份已通关 → 再点会新建（**不会**复用更旧的那份）；
3. force_new=True → 一定新建；
4. 最近一份失败 → 新建（失败的计划不参与复用）；
5. 乱填 reason 落库为 unknown；status=unknown 作答会写一条 reason=unknown 的卡住记录。

只用临时 SQLite（见 conftest.py），不碰 data/zhishi.db。
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

from src.models import ChapterStudyPlan, ChapterStudyPlanProgress
from src.models.study_plan import StudyPlanStuck


def _now_minus(minutes: int) -> datetime:
    return datetime.now(timezone.utc) - timedelta(minutes=minutes)


def _make_plan(
    db,
    *,
    chapter_id: str = "ch1",
    status: str = "ready",
    progress_status: str = "active",
    age_minutes: int = 0,
    queue: list[str] | None = None,
) -> ChapterStudyPlan:
    """直接造一份计划 + 进度（不走后台编排，方便控制「谁更新」）。"""
    ts = _now_minus(age_minutes)
    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id=chapter_id,
        chapter_title="第一章 加法",
        status=status,
        model="rule-based",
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
        created_at=ts,
        updated_at=ts,
    )
    db.add(plan)
    db.commit()
    db.refresh(plan)
    db.add(
        ChapterStudyPlanProgress(
            plan_id=plan.id,
            current_level=0,
            queue_json=json.dumps(queue or [], ensure_ascii=False),
            cleared_json="[]",
            attempts_json="{}",
            status=progress_status,
            updated_at=ts,
        )
    )
    db.commit()
    return plan


def test_create_twice_returns_same_plan(db, service):
    """连点两次「学习这一章」只出一份计划。"""
    first, created_first = service.create_or_get_plan(
        db, document_id="doc_test", chapter_id="ch1"
    )
    second, created_second = service.create_or_get_plan(
        db, document_id="doc_test", chapter_id="ch1"
    )

    assert created_first is True
    assert created_second is False
    assert first.id == second.id
    assert db.query(ChapterStudyPlan).count() == 1


def test_latest_completed_creates_new_not_older(db, service):
    """最近一份通关后要新建，不能把用户塞回更旧的进度里。"""
    older = _make_plan(db, age_minutes=60)
    newer = _make_plan(db, age_minutes=10)

    progress = db.get(ChapterStudyPlanProgress, newer.id)
    progress.status = "completed"
    db.commit()

    plan, created = service.create_or_get_plan(db, document_id="doc_test", chapter_id="ch1")

    assert created is True
    assert plan.id not in (older.id, newer.id)
    assert db.query(ChapterStudyPlan).count() == 3
    # 更旧的那份不该被动过
    assert db.get(ChapterStudyPlan, older.id).status == "ready"


def test_latest_completed_only_old_one_left(db, service):
    """只有一份且已通关 → 也是新建（不存在「没有可复用就翻旧的」这种逻辑）。"""
    done = _make_plan(db, progress_status="completed")

    plan, created = service.create_or_get_plan(db, document_id="doc_test", chapter_id="ch1")

    assert created is True
    assert plan.id != done.id


def test_force_new_always_creates(db, service):
    """force_new=True（「这一章我要重学一遍」）跳过复用。"""
    reusable = _make_plan(db, age_minutes=5)

    plan, created = service.create_or_get_plan(
        db, document_id="doc_test", chapter_id="ch1", force_new=True
    )
    assert created is True
    assert plan.id != reusable.id

    # 不传 force_new 时仍然复用最新那份
    again, created_again = service.create_or_get_plan(
        db, document_id="doc_test", chapter_id="ch1"
    )
    assert created_again is False
    assert again.id == plan.id


def test_latest_failed_is_reused_and_retried(db, service):
    """最近一份失败 → 复用同一份重跑（不再每次点都新建一份失败记录）。"""
    older = _make_plan(db, age_minutes=30)
    failed = _make_plan(db, age_minutes=5, status="failed")
    failed.error = "这一章还没有题目"
    failed.plan_json = None
    db.commit()

    plan, created = service.create_or_get_plan(db, document_id="doc_test", chapter_id="ch1")

    assert created is False
    assert plan.id == failed.id != older.id
    # 复用后重置成 generating，等着重新编排
    assert plan.status == "generating"
    assert plan.error is None


def test_stuck_reason_normalized(db, service):
    """乱填的 reason 落库为 unknown，不报错。"""
    plan = _make_plan(db)

    result = service.record_stuck(db, plan.id, question_id="q_test_1", reason="???")
    assert result == {"ok": True, "reason": "unknown", "attempts": 0}

    row = db.query(StudyPlanStuck).filter_by(plan_id=plan.id).one()
    assert row.question_id == "q_test_1"
    assert row.reason == "unknown"


def test_stuck_reason_kept(db, service):
    """合法 reason 原样落库，attempts 取本关该题的答错次数。"""
    plan = _make_plan(db)
    progress = db.get(ChapterStudyPlanProgress, plan.id)
    progress.attempts_json = json.dumps({"q_test_1": 2})
    db.commit()

    result = service.record_stuck(db, plan.id, question_id="q_test_1", reason="apply")
    assert result == {"ok": True, "reason": "apply", "attempts": 2}


def test_answer_unknown_records_stuck(db, service):
    """点「我不会」（status=unknown）会自动写一条 reason=unknown 的卡住记录。"""
    plan = _make_plan(db, queue=["q_test_1"])

    out = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer=None,
            status_hint="unknown",
        )
    )

    assert out["answer"]["status"] == "unknown"
    rows = db.query(StudyPlanStuck).filter_by(plan_id=plan.id).all()
    assert len(rows) == 1
    assert rows[0].question_id == "q_test_1"
    assert rows[0].reason == "unknown"


def test_answer_unknown_keeps_stuck_reason(db, service):
    """点「我卡住了」带原因时，卡住记录按这个 reason 落库（不再记一条 unknown）。"""
    plan = _make_plan(db, queue=["q_test_1"])

    out = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer=None,
            status_hint="unknown",
            stuck_reason="apply",
        )
    )

    assert out["answer"]["status"] == "unknown"
    rows = db.query(StudyPlanStuck).filter_by(plan_id=plan.id).all()
    assert len(rows) == 1
    assert rows[0].reason == "apply"


def test_answer_unknown_normalizes_bad_stuck_reason(db, service):
    """前端给了不认识的原因 → 按 unknown 落库，不报错。"""
    plan = _make_plan(db, queue=["q_test_1"])

    asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer=None,
            status_hint="unknown",
            stuck_reason="whatever",
        )
    )

    row = db.query(StudyPlanStuck).filter_by(plan_id=plan.id).one()
    assert row.reason == "unknown"
