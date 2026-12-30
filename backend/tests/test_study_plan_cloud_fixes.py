"""学习计划云端合并 / 写回的聚焦回归测试。

所有云端读取、同步入队和判题都使用替身；只操作 conftest 提供的临时 SQLite，
不访问真实网络，也不调用 LLM。
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

import pytest

import src.services.study_plan as study_plan_module
from src.models import (
    ChapterStudyPlan,
    ChapterStudyPlanProgress,
    GlobalQuestion,
    QuizAnswer,
    QuizSession,
)


_PROGRESS_FIELDS = (
    "current_level",
    "queue_json",
    "cleared_json",
    "attempts_json",
    "doubts_json",
    "status",
    "advanced_completed",
    "session_id",
)


def _levels() -> list[dict]:
    return [
        {
            "index": 0,
            "knowledge_point": {"title": "第一关", "points": ["加法"], "tip": ""},
            "question_ids": ["q_test_1"],
        },
        {
            "index": 1,
            "knowledge_point": {"title": "第二关", "points": ["减法"], "tip": ""},
            "question_ids": ["q_test_2"],
        },
    ]


def _make_plan(
    db,
    *,
    current_level: int = 0,
    queue: list[str] | None = None,
    attempts: dict[str, int] | None = None,
    doubts: dict | None = None,
) -> ChapterStudyPlan:
    """造一份 ready 计划和一份刻意落后于云端的本地进度。"""
    if db.get(GlobalQuestion, "q_test_2") is None:
        db.add(
            GlobalQuestion(
                id="q_test_2",
                content_hash="hash-q-test-2",
                stem="2-1=?",
                question_type="fill_blank",
                answer="1",
                explanation="基础题",
            )
        )
    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id="ch1",
        chapter_title="第一章",
        status="ready",
        plan_json=json.dumps({"levels": _levels()}, ensure_ascii=False),
    )
    db.add(plan)
    db.flush()
    db.add(
        ChapterStudyPlanProgress(
            plan_id=plan.id,
            current_level=current_level,
            queue_json=json.dumps(queue or [], ensure_ascii=False),
            cleared_json="[]",
            attempts_json=json.dumps(attempts or {}, ensure_ascii=False),
            doubts_json=json.dumps(doubts or {}, ensure_ascii=False),
            status="active",
        )
    )
    db.commit()
    db.refresh(plan)
    return plan


def _cloud_row(
    plan: ChapterStudyPlan,
    *,
    current_level: int = 0,
    queue: list[str] | None = None,
    cleared: list[str] | None = None,
    attempts: dict[str, int] | None = None,
    doubts: dict | None = None,
    status: str = "active",
    advanced_completed: bool = False,
    session_id: str | None = None,
    updated_at: str | None = None,
) -> dict:
    row = {
        "plan_id": plan.id,
        "current_level": current_level,
        "queue_json": json.dumps(queue or [], ensure_ascii=False),
        "cleared_json": json.dumps(cleared or [], ensure_ascii=False),
        "attempts_json": json.dumps(attempts or {}, ensure_ascii=False),
        "doubts_json": json.dumps(doubts or {}, ensure_ascii=False),
        "status": status,
        "advanced_completed": advanced_completed,
        "session_id": session_id,
    }
    if updated_at is not None:
        row["updated_at"] = updated_at
    return row


# 云端明确比本地新（多设备场景）：本地刚写入的 updated_at 是当前时间
_CLOUD_NEWER_TS = "2099-01-01T00:00:00+00:00"


def _mock_cloud_row(monkeypatch, row: dict) -> None:
    def fake_list_progress(_db, *, document_id=None, plan_id=None):  # noqa: ARG001
        if plan_id is not None and plan_id != row["plan_id"]:
            return {"progress": []}
        return {"progress": [row]}

    monkeypatch.setattr("src.services.cloud_read.list_progress", fake_list_progress)


def _capture_progress_sync(monkeypatch, cloud_row: dict) -> list[dict]:
    """截获上云，并让后续读取看到刚写入的进度（模拟同步成功）。"""
    calls: list[dict] = []

    def fake_enqueue(_db, progress):
        # 回归关键：提交的必须是 ORM 行，不能直接提交 _ProgressShim。
        assert isinstance(progress, ChapterStudyPlanProgress)
        snapshot = {field: getattr(progress, field) for field in _PROGRESS_FIELDS}
        calls.append({"plan_id": progress.plan_id, **snapshot})
        cloud_row.update(snapshot)

    monkeypatch.setattr(study_plan_module, "_enqueue_progress", fake_enqueue)
    return calls


def test_plan_history_deduplicates_local_and_cloud_answer_ids(db, service, monkeypatch):
    """同一作答同时存在本地与云端时，次数、耗时和汇总都只能算一次。"""
    plan = _make_plan(db)
    answered_at = datetime(2026, 1, 1, 10, 0, tzinfo=timezone.utc)
    db.add(
        QuizSession(
            id="history-session",
            document_id="doc_test",
            title="历史测试",
            status="active",
            mode="instant",
        )
    )
    db.add(
        QuizAnswer(
            id="answer-shared",
            session_id="history-session",
            question_id="q_test_1",
            user_answer="1",
            status="wrong",
            time_spent_seconds=3,
            answered_at=answered_at,
        )
    )
    db.commit()

    def fake_list_progress(_db, *, document_id=None, plan_id=None):  # noqa: ARG001
        return {
            "quiz_answers": [
                {
                    "id": "answer-shared",
                    "question_id": "q_test_1",
                    "status": "wrong",
                    "time_spent_seconds": 3,
                    "answered_at": "2026-01-01T10:00:00Z",
                },
                {
                    "id": "answer-cloud-only",
                    "question_id": "q_test_1",
                    "status": "correct",
                    "time_spent_seconds": 5,
                    "answered_at": "2026-01-01T10:01:00Z",
                },
                {
                    "id": "answer-other-question",
                    "question_id": "q_other",
                    "status": "correct",
                    "time_spent_seconds": 100,
                    "answered_at": "2026-01-01T10:02:00Z",
                },
            ]
        }

    monkeypatch.setattr("src.services.cloud_read.list_progress", fake_list_progress)

    history = service.plan_history(db, plan.id)
    question = history["levels"][0]["questions"][0]

    assert question["attempts"] == 2
    assert question["spent_seconds"] == 8
    assert question["status"] == "correct"
    assert history["summary"]["answer_count"] == 2
    assert history["summary"]["total_seconds"] == 8


def test_generate_ready_enqueues_plan_and_initial_progress(db, service, monkeypatch):
    """后台生成提交 ready + plan_json + 初始进度后，两类数据都必须上云。"""
    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id="ch1",
        chapter_title="第一章",
        status="generating",
    )
    db.add(plan)
    db.commit()
    db.refresh(plan)

    levels = [_levels()[0]]

    async def fake_agent_levels(_db, _plan, _title, _key_points):
        return levels

    monkeypatch.setattr(service, "_agent_levels", fake_agent_levels)
    monkeypatch.setattr(service, "_ensure_chat_session", lambda _db, _plan: None)
    monkeypatch.setattr(service, "_sync_plan_message", lambda *_args: None)

    events: list[dict] = []

    def fake_enqueue_plan(_db, generated_plan):
        events.append(
            {
                "kind": "plan",
                "id": generated_plan.id,
                "status": generated_plan.status,
                "plan_json": generated_plan.plan_json,
            }
        )

    def fake_enqueue_progress(_db, progress):
        assert isinstance(progress, ChapterStudyPlanProgress)
        events.append(
            {
                "kind": "progress",
                "id": progress.plan_id,
                "queue_json": progress.queue_json,
                "status": progress.status,
            }
        )

    monkeypatch.setattr(study_plan_module, "_enqueue_chapter_plan", fake_enqueue_plan)
    monkeypatch.setattr(study_plan_module, "_enqueue_progress", fake_enqueue_progress)

    asyncio.run(service.generate_plan(plan.id))

    assert [event["kind"] for event in events] == ["plan", "progress"]
    assert events[0]["status"] == "ready"
    assert json.loads(events[0]["plan_json"])["levels"] == levels
    assert events[1]["queue_json"] == "[]"
    assert events[1]["status"] == "active"
    assert {event["id"] for event in events} == {plan.id}

    db.expire_all()
    assert db.get(ChapterStudyPlan, plan.id).status == "ready"
    assert db.get(ChapterStudyPlanProgress, plan.id) is not None


@pytest.mark.parametrize("method_name", ["remembered", "reset_level"])
def test_level_writes_start_from_cloud_progress(
    db, service, monkeypatch, method_name
):
    """我记住了 / 重来本关都应操作云端当前关，而不是本地旧的第一关。"""
    old_doubts = {
        "1": {"free": [{"question": "云端旧问题", "answer": "旧回答", "at": "before"}]}
    }
    plan = _make_plan(db, current_level=0, queue=["q_test_1"])
    cloud = _cloud_row(
        plan,
        current_level=1,
        queue=[],
        attempts={"q_test_2": 2},
        doubts=old_doubts,
        advanced_completed=True,
        updated_at=_CLOUD_NEWER_TS,
    )
    _mock_cloud_row(monkeypatch, cloud)
    calls = _capture_progress_sync(monkeypatch, cloud)

    out = getattr(service, method_name)(db, plan.id)

    db.expire_all()
    saved = db.get(ChapterStudyPlanProgress, plan.id)
    assert saved.current_level == 1
    assert json.loads(saved.queue_json) == ["q_test_2"]
    assert json.loads(saved.doubts_json) == old_doubts
    assert saved.advanced_completed is True
    assert len(calls) == 1
    assert calls[0]["current_level"] == 1
    assert json.loads(calls[0]["queue_json"]) == ["q_test_2"]
    assert out["progress"]["queue"] == ["q_test_2"]


def test_answer_uses_cloud_queue_and_attempts(db, service, monkeypatch):
    """本地队列为空时，只要云端有待答题就应能作答并累加云端 attempts。"""
    plan = _make_plan(db, queue=[], attempts={})
    cloud = _cloud_row(
        plan,
        queue=["q_test_1"],
        attempts={"q_test_1": 2},
        updated_at=_CLOUD_NEWER_TS,
    )
    _mock_cloud_row(monkeypatch, cloud)
    calls = _capture_progress_sync(monkeypatch, cloud)

    async def fake_submit_answer(*_args, **_kwargs):
        return {"status": "wrong", "feedback": "再试一次"}

    monkeypatch.setattr(study_plan_module.quiz_service, "submit_answer", fake_submit_answer)

    out = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="3",
            time_spent_seconds=1,
        )
    )

    db.expire_all()
    saved = db.get(ChapterStudyPlanProgress, plan.id)
    assert json.loads(saved.queue_json) == ["q_test_1"]
    assert json.loads(saved.attempts_json) == {"q_test_1": 3}
    assert len(calls) == 1
    assert json.loads(calls[0]["attempts_json"]) == {"q_test_1": 3}
    assert out["progress"]["attempts"] == {"q_test_1": 3}


def test_record_doubt_appends_to_cloud_history_and_enqueues(db, service, monkeypatch):
    """答疑应保留云端旧记录，写入本地 ORM 后触发进度上云。"""
    local_doubts = {
        "0": {"free": [{"question": "本地旧问题", "answer": "不应覆盖云端", "at": "local"}]}
    }
    cloud_doubts = {
        "0": {"free": [{"question": "云端已有问题", "answer": "云端回答", "at": "cloud"}]}
    }
    plan = _make_plan(db, doubts=local_doubts)
    cloud = _cloud_row(plan, doubts=cloud_doubts, updated_at=_CLOUD_NEWER_TS)
    _mock_cloud_row(monkeypatch, cloud)
    calls = _capture_progress_sync(monkeypatch, cloud)

    entry = service.record_doubt(
        db,
        plan.id,
        level_index=0,
        question="新问题",
        answer="新回答",
    )

    assert entry["question"] == "新问题"
    db.expire_all()
    saved = db.get(ChapterStudyPlanProgress, plan.id)
    entries = json.loads(saved.doubts_json)["0"]["free"]
    assert [item["question"] for item in entries] == ["云端已有问题", "新问题"]
    assert len(calls) == 1
    synced_entries = json.loads(calls[0]["doubts_json"])["0"]["free"]
    assert [item["question"] for item in synced_entries] == ["云端已有问题", "新问题"]


def test_stale_read(db, service, monkeypatch):
    """云端旧记录没有 updated_at 且仍是旧队列：答题响应必须用本次写入后的进度。"""
    plan = _make_plan(db, queue=["q_test_1"])
    _mock_cloud_row(monkeypatch, _cloud_row(plan, queue=["q_test_1"]))
    monkeypatch.setattr(study_plan_module, "_enqueue_progress", lambda *args: None)

    async def correct(*args, **kwargs):
        return {"status": "correct"}

    monkeypatch.setattr(study_plan_module.quiz_service, "submit_answer", correct)
    out = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="4",
            time_spent_seconds=1,
        )
    )
    assert out["level_cleared"] is True
    assert out["next_question_id"] is None
    assert out["next_question"] is None
    assert json.loads(db.get(ChapterStudyPlanProgress, plan.id).queue_json) == []


def _set_local_progress(db, plan, *, queue, ts):
    row = db.get(ChapterStudyPlanProgress, plan.id)
    row.queue_json = json.dumps(queue, ensure_ascii=False)
    row.updated_at = ts
    db.commit()


@pytest.mark.parametrize(
    ("cloud_offset", "expect_queue"),
    [
        (None, ["q_test_1"]),  # 云端时间戳缺失：无法证明云端更新，以本地为准
        (0, ["q_test_1"]),  # 时间戳相同：本地是刚写入的那份
        (-60, ["q_test_1"]),  # 云端更旧：本地为准
        (60, ["q_test_2"]),  # 云端确实更新：云端为准（多设备）
    ],
)
def test_cloud_progress_timestamp_priority(
    db, service, monkeypatch, cloud_offset, expect_queue
):
    """云端进度与本地进度的新旧比较：缺失 / 相同 / 更旧 / 确实更新。"""
    base = datetime(2026, 1, 1, 10, 0, tzinfo=timezone.utc)
    plan = _make_plan(db, queue=[])
    _set_local_progress(db, plan, queue=["q_test_1"], ts=base)
    cloud = _cloud_row(plan, queue=["q_test_2"])
    if cloud_offset is not None:
        cloud["updated_at"] = (base + timedelta(seconds=cloud_offset)).isoformat()
    _mock_cloud_row(monkeypatch, cloud)

    out = service.plan_out(db, plan)
    assert out["progress"]["queue"] == expect_queue
