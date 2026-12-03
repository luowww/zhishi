"""zhixu 同步引擎回归测试（完全不真调 zhixu：mock 掉 _zhixu_request / _access_token）。

覆盖：
1. enqueue 写 outbox；
2. 幂等：同一 table+record 只保留一条 outbox（内容取最新）；
3. push 成功后删 outbox 行 + 记 last_push_at；
4. push 失败后 attempts + 1，并按 3/9/27… 退避（没到时间不重试）；
5. pull 写回 user_notes（含「其余表跳过」）；
6. pull 写回 chapter_study_plan_progress / quiz_answers；
7. 未登录 zhixu：push/pull 安全返回，不丢 outbox。

只用临时 SQLite（见 conftest.py），不碰 data/zhishi.db。
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime

import pytest

from src.models import ChapterStudyPlanProgress, QuizAnswer, SyncOutbox, SyncState, UserNote
from src.services import sync as sync_module
from src.services.sync import SYNC_TABLES, SyncService, backoff_seconds

TOKEN = "test-token"


@pytest.fixture()
def svc():
    """独立的 SyncService，关掉 3 秒防抖 Timer（否则测试跑完后台线程还在动）。"""
    service = SyncService()
    service.debounce_enabled = False
    return service


@pytest.fixture()
def logged_in(monkeypatch):
    """假装已经登录 zhixu。"""
    monkeypatch.setattr(sync_module, "_access_token", lambda db: TOKEN)


def _fake_request(monkeypatch, response=None, error: Exception | None = None):
    """替换 _zhixu_request，记录调用参数。"""
    calls: list[dict] = []

    async def fake(method, path, *, token=None, **kw):
        calls.append({"method": method, "path": path, "token": token, **kw})
        if error is not None:
            raise error
        return response if response is not None else {"ok": True}

    monkeypatch.setattr(sync_module, "_zhixu_request", fake)
    return calls


# ---------------------------------------------------------------- enqueue


def test_enqueue_writes_outbox(db, svc):
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "笔记", "content_md": "hi"})

    rows = db.query(SyncOutbox).all()
    assert len(rows) == 1
    row = rows[0]
    assert (row.table_name, row.record_id, row.op) == ("user_notes", "note_1", "upsert")
    assert json.loads(row.payload) == {"title": "笔记", "content_md": "hi"}
    assert row.attempts == 0
    assert row.next_retry_at is None


def test_enqueue_is_idempotent(db, svc):
    """同一 table+record 连续入队只留一条，内容取最新（防抖之外的兜底）。"""
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "一"})
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "二"})

    rows = db.query(SyncOutbox).all()
    assert len(rows) == 1
    assert json.loads(rows[0].payload)["title"] == "二"

    # 不同记录 / 不同表各自一行
    svc.enqueue(db, "user_notes", "note_2", "upsert", {"title": "三"})
    svc.enqueue(db, "quiz_answers", "note_1", "delete")
    assert db.query(SyncOutbox).count() == 3


# ---------------------------------------------------------------- push


def test_push_success_clears_outbox(db, svc, logged_in, monkeypatch):
    calls = _fake_request(monkeypatch, {"ok": True, "conflicts": []})
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "笔记"})
    svc.enqueue(db, "quiz_answers", "ans_1", "upsert", {"status": "correct"})

    out = asyncio.run(svc.push(db))

    assert out["pushed"] == 2
    assert out["failed"] == 0
    assert out["pending"] == 0
    assert db.query(SyncOutbox).count() == 0

    # 请求体符合 zhixu 契约 §3.2：device_id + tables{表名: [{id, updated_at, payload, deleted}]}
    assert len(calls) == 1
    call = calls[0]
    assert (call["method"], call["path"], call["token"]) == ("POST", "/api/v1/sync/push", TOKEN)
    body = call["json"]
    assert body["device_id"]
    assert set(body["tables"]) == {"user_notes", "quiz_answers"}
    item = body["tables"]["user_notes"][0]
    assert item["id"] == "note_1"
    assert item["payload"]["title"] == "笔记"
    assert item["deleted"] is False
    assert item["updated_at"]

    # 记了 last_push_at
    state = db.query(SyncState).filter_by(table_name="user_notes").one()
    assert state.last_push_at is not None


def test_push_failure_bumps_attempts_and_backs_off(db, svc, logged_in, monkeypatch):
    _fake_request(monkeypatch, error=RuntimeError("connection refused"))
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "笔记"})

    out = asyncio.run(svc.push(db))

    assert out["pushed"] == 0
    assert out["failed"] == 1
    assert "connection refused" in out["error"]
    assert out["retry_in"] == 3.0

    row = db.query(SyncOutbox).one()
    assert row.attempts == 1
    assert "connection refused" in row.last_error
    assert row.next_retry_at is not None

    # 退避没到期：第二轮不再尝试（attempts 不变，数据不丢）
    again = asyncio.run(svc.push(db))
    assert again["pushed"] == 0
    assert db.query(SyncOutbox).one().attempts == 1


def test_backoff_schedule():
    assert [backoff_seconds(n) for n in (1, 2, 3, 4, 5)] == [3, 9, 27, 81, 243]
    assert backoff_seconds(6) == 300  # 上限 5 分钟
    assert backoff_seconds(99) == 300


def test_push_without_login_keeps_outbox(db, svc, monkeypatch):
    monkeypatch.setattr(sync_module, "_access_token", lambda db: None)
    _fake_request(monkeypatch, error=AssertionError("不该调 zhixu"))
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "笔记"})

    out = asyncio.run(svc.push(db))

    assert out["error"] == "未登录 zhixu"
    assert out["pushed"] == 0
    assert db.query(SyncOutbox).count() == 1  # 离线优先：不丢


# ---------------------------------------------------------------- pull


def test_pull_writes_back_user_notes(db, svc, logged_in, monkeypatch):
    server_time = "2026-12-03T10:00:00Z"
    calls = _fake_request(
        monkeypatch,
        {
            "server_time": server_time,
            "tables": {
                "user_notes": [
                    {
                        "id": "note_srv",
                        "updated_at": server_time,
                        "deleted": False,
                        "payload": {"title": "服务器笔记", "content_md": "来自平板", "folder": "我的笔记"},
                    }
                ],
                # 契约 §3.4：其余表只记日志跳过
                "chat_messages": [{"id": "msg_1", "payload": {"content": "hi"}}],
            },
        },
    )

    out = asyncio.run(svc.pull(db))

    assert out["pulled"] == 1
    # tables 里可能包含「拉到了但 0 条」的表，所以用子集断言
    assert {"user_notes": 1}.items() <= out["tables"].items()
    # chat_messages 现在也有写回函数了，不再进 skipped
    assert out["skipped"] == []

    note = db.get(UserNote, "note_srv")
    assert note is not None
    assert note.title == "服务器笔记"
    assert note.content_md == "来自平板"
    assert note.folder == "我的笔记"

    # 拉了哪些表就推进哪些表的游标（chat_messages 现在也支持写回了）
    assert db.get(SyncState, "user_notes").last_pull_at is not None
    assert calls[0]["params"]["tables"] == (
        "user_notes,chapter_study_plan_progress,quiz_answers,global_questions,"
        "documents,document_segments,question_provenance,user_profiles,"
        "kb_collections,chat_sessions,chat_messages,goals,"
        "document_learning_paths,chapter_study_plans,daily_tasks"
    )

    # 幂等：再拉一次还是同一条（upsert 而不是插入新行）
    asyncio.run(svc.pull(db))
    assert db.query(UserNote).filter(UserNote.id == "note_srv").count() == 1


def test_pull_writes_back_progress_and_answers(db, svc, logged_in, monkeypatch):
    server_time = "2026-12-03T11:00:00Z"
    _fake_request(
        monkeypatch,
        {
            "server_time": server_time,
            "tables": {
                "chapter_study_plan_progress": [
                    {
                        "id": "plan_srv",
                        "payload": {
                            "current_level": 2,
                            "queue_json": json.dumps(["q_test_1"]),
                            "cleared_json": "[]",
                            "attempts_json": "{}",
                            "status": "active",
                        },
                    }
                ],
                "quiz_answers": [
                    {
                        "id": "ans_srv",
                        "payload": {
                            "session_id": "sess_srv",
                            "question_id": "q_test_1",
                            "status": "correct",
                            "user_answer": "2",
                            "answered_at": server_time,
                        },
                    }
                ],
            },
        },
    )

    out = asyncio.run(svc.pull(db))

    assert out["pulled"] == 2
    assert out["tables"] == {"chapter_study_plan_progress": 1, "quiz_answers": 1}

    progress = db.get(ChapterStudyPlanProgress, "plan_srv")
    assert progress is not None
    assert progress.current_level == 2
    assert progress.status == "active"

    answer = db.get(QuizAnswer, "ans_srv")
    assert answer is not None
    assert (answer.session_id, answer.question_id, answer.status) == ("sess_srv", "q_test_1", "correct")
    assert answer.user_answer == "2"


def test_pull_isolates_bad_record(db, svc, logged_in, monkeypatch):
    """单条写坏不影响同批其它记录（每条一个 SAVEPOINT）。"""
    real = sync_module._WRITE_BACK["user_notes"]

    def flaky(db_, record):
        if record.get("id") == "bad":
            raise ValueError("坏数据")
        return real(db_, record)

    monkeypatch.setitem(sync_module._WRITE_BACK, "user_notes", flaky)
    _fake_request(
        monkeypatch,
        {
            "server_time": "2026-12-03T10:00:00Z",
            "tables": {
                "user_notes": [
                    {"id": "bad", "payload": {"title": "坏"}},
                    {"id": "good", "payload": {"title": "好"}},
                ]
            },
        },
    )

    out = asyncio.run(svc.pull(db))

    assert out["tables"] == {"user_notes": 1}
    assert db.get(UserNote, "good") is not None
    assert db.get(UserNote, "bad") is None


def test_pull_without_login_returns_error(db, svc, monkeypatch):
    monkeypatch.setattr(sync_module, "_access_token", lambda db: None)

    out = asyncio.run(svc.pull(db))

    assert out["error"] == "未登录 zhixu"
    assert out["pulled"] == 0
    assert db.query(SyncState).count() == 0


# ---------------------------------------------------------------- 全量


def test_sync_all_runs_push_then_pull(db, svc, logged_in, monkeypatch):
    _fake_request(monkeypatch, {"ok": True, "tables": {}, "server_time": "2026-12-03T12:00:00Z"})
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "笔记"})

    out = asyncio.run(svc.sync_all(db))

    assert out["push"]["pushed"] == 1
    assert out["pull"]["pulled"] == 0
    assert db.query(SyncOutbox).count() == 0
    assert svc.status(db)["pending"] == 0


def test_pull_all_resets_cursor_to_full(db, svc, logged_in, monkeypatch):
    """登录 zhixu 成功后要能全量拉：pull_all 先清游标，请求里就不带 since。"""
    calls = _fake_request(monkeypatch, {"server_time": "2026-12-03T12:00:00Z", "tables": {}})
    for name in SYNC_TABLES:
        db.add(SyncState(table_name=name, last_pull_at=datetime(2026, 12, 1)))
    db.commit()

    asyncio.run(svc.pull(db))
    assert calls[-1]["params"]["since"].startswith("2026-12-01")  # 增量

    asyncio.run(svc.pull_all(db))
    assert "since" not in calls[-1]["params"]  # 全量
