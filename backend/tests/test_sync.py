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
    # 契约 §3.6.1：服务端按记录回执，客户端只删 written/skipped_ids 里出现过的
    calls = _fake_request(
        monkeypatch,
        {
            "accepted": 2,
            "skipped": 0,
            "written": {"user_notes": ["note_1"], "quiz_answers": ["ans_1"]},
            "skipped_ids": {},
            "conflicts": [],
        },
    )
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
        "document_learning_paths,chapter_study_plans,daily_tasks,"
        "english_paper_imports,exam_attempts"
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
    _fake_request(
        monkeypatch,
        {
            "accepted": 1,
            "written": {"user_notes": ["note_1"]},
            "skipped_ids": {},
            "tables": {},
            "server_time": "2026-12-03T12:00:00Z",
        },
    )
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "笔记"})

    out = asyncio.run(svc.sync_all(db))

    assert out["push"]["pushed"] == 1
    assert out["pull"]["pulled"] == 0
    assert db.query(SyncOutbox).count() == 0
    assert svc.status(db)["pending"] == 0


# ---------------------------------------------------------------- 回执 / 孤儿 / 游标（契约 §3.6）


def test_push_only_confirmed_rows_leave_outbox(db, svc, logged_in, monkeypatch):
    """服务端只确认了一条 → 另一条必须留在 outbox 重试（不能「200 就全删」）。"""
    _fake_request(
        monkeypatch,
        {"accepted": 1, "written": {"user_notes": ["note_1"]}, "skipped_ids": {}},
    )
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "确认了"})
    svc.enqueue(db, "user_notes", "note_2", "upsert", {"title": "没回执"})

    out = asyncio.run(svc.push(db))

    assert out["pushed"] == 1
    assert out["failed"] == 1
    left = db.query(SyncOutbox).all()
    assert [r.record_id for r in left] == ["note_2"]
    assert left[0].attempts == 1  # 已退避
    assert "未回执" in (left[0].last_error or "")


def test_push_conflict_rows_are_dropped(db, svc, logged_in, monkeypatch):
    """冲突（服务端已有更新版本）也算「处理过」：删 outbox，等 pull 收敛。"""
    _fake_request(
        monkeypatch,
        {
            "accepted": 0,
            "written": {},
            "skipped_ids": {"user_notes": ["note_1"]},
            "conflicts": [{"table": "user_notes", "id": "note_1", "reason": "stale_client_ts"}],
        },
    )
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "旧"})

    out = asyncio.run(svc.push(db))

    assert out["pushed"] == 1  # 视为已处理
    assert out["failed"] == 0
    assert db.query(SyncOutbox).count() == 0
    assert out["conflicts"]


def test_push_legacy_response_without_receipt(db, svc, logged_in, monkeypatch):
    """老服务端没有 written：accepted 够数就全删（向后兼容）。"""
    _fake_request(monkeypatch, {"accepted": 2, "skipped": 0})
    svc.enqueue(db, "user_notes", "note_1", "upsert", {"title": "a"})
    svc.enqueue(db, "user_notes", "note_2", "upsert", {"title": "b"})

    out = asyncio.run(svc.push(db))

    assert out["pushed"] == 2
    assert db.query(SyncOutbox).count() == 0


def test_repush_ignores_table_watermark(db, svc):
    """孤儿补推：表级 last_push_at 已推进，repush 仍要把行重新入队。"""
    from src.models import UserNote

    db.add(UserNote(id="note_x", user_id=1, title="孤儿笔记", content_md="x"))
    db.add(SyncState(table_name="user_notes", last_push_at=datetime(2026, 12, 1)))
    db.commit()

    # 日常补推：user_notes 的水位线已过 → 跳过它（其他没推过的表照旧入队）
    daily = svc.enqueue_all(db)
    assert "user_notes" not in daily
    assert db.query(SyncOutbox).filter_by(record_id="note_x").count() == 0

    # 全量重推：忽略水位线 → 入队
    counts = svc.repush(db)
    assert counts.get("user_notes") == 1
    assert db.query(SyncOutbox).filter_by(record_id="note_x").count() == 1


def test_repush_once_only_runs_once(db, svc, logged_in):
    from src.models import UserNote

    db.add(UserNote(id="note_y", user_id=1, title="孤儿", content_md="x"))
    db.commit()

    assert svc.repush_once(db)  # 第一次：入队
    db.query(SyncOutbox).delete()
    db.commit()

    assert svc.repush_once(db) == {}  # 第二次：哨兵在，直接返回
    assert db.query(SyncOutbox).count() == 0
    # 哨兵不能出现在 status 的 tables 里
    assert "__repush_once__" not in svc.status(db)["tables"]
    assert svc.status(db)["repush_done"] is True


def test_repush_once_skips_when_not_logged_in(db, svc):
    """未登录不该全量入队（否则几千行塞进 outbox 白占空间，且哨兵会置位）。"""
    from src.models import UserNote

    db.add(UserNote(id="note_nl", user_id=1, title="离线", content_md="x"))
    db.commit()

    assert svc.repush_once(db) == {}
    assert db.query(SyncOutbox).count() == 0
    assert svc.status(db)["repush_done"] is False  # 没置位，登录后还能补


def test_pull_full_when_local_table_empty(db, svc, logged_in, monkeypatch):
    """本地表为空 + 游标已推进 → 仍要全量拉（否则历史数据永远进不来）。"""
    calls = _fake_request(
        monkeypatch, {"server_time": "2026-12-03T12:00:00Z", "tables": {}}
    )
    db.add(SyncState(table_name="user_notes", last_pull_at=datetime(2026, 12, 1)))
    db.commit()

    asyncio.run(svc.pull(db, tables=["user_notes"]))

    assert "since" not in calls[-1]["params"]  # 空表 → 全量


def test_pull_incremental_when_local_has_rows(db, svc, logged_in, monkeypatch):
    from src.models import UserNote

    calls = _fake_request(
        monkeypatch, {"server_time": "2026-12-03T12:00:00Z", "tables": {}}
    )
    db.add(UserNote(id="note_z", user_id=1, title="已有", content_md="x"))
    db.add(SyncState(table_name="user_notes", last_pull_at=datetime(2026, 12, 1)))
    db.commit()

    asyncio.run(svc.pull(db, tables=["user_notes"]))

    assert calls[-1]["params"]["since"].startswith("2026-12-01")  # 增量


def test_write_back_daily_task_converts_date(db):
    """daily_tasks.for_date 是 Date 列：payload 里是字符串，必须转成 date 再落库。

    回归：以前没转换 → SQLite 方言抛 TypeError → 这条记录被静默跳过、游标照样推进，
    结果「今日任务」跨设备从来没同步成功过。
    """
    from src.services.sync import _write_daily_task

    written = _write_daily_task(
        db,
        {
            "id": "task_sync_1",
            "updated_at": "2026-12-04T12:00:00Z",
            "payload": {
                "id": "task_sync_1",
                "user_id": 1,
                "for_date": "2026-12-04",
                "title": "刷行列式基础 5 题",
                "kind": "quiz",
                "checker": "quiz_n",
                "fingerprint": "fp-1",
                "status": "pending",
                # DateTime 列也要转（踩过：due_at/completed_at/expired_at 漏在白名单外）
                "due_at": "2026-12-04T23:59:59Z",
                "created_at": "2026-12-04T11:00:00Z",
            },
        },
    )
    assert written == 1

    from src.models import DailyTask

    db.flush()  # 写回 handler 不自己 commit，由 pull 统一提交
    row = db.query(DailyTask).filter(DailyTask.id == "task_sync_1").one_or_none()
    assert row is not None
    assert str(row.for_date) == "2026-12-04"
    assert isinstance(row.due_at, datetime)  # DateTime 列也转好了
    assert row.title == "刷行列式基础 5 题"


def test_delete_chat_session_enqueues_tombstones(db):
    """删除会话必须入队墓碑（契约 §3.6.5）。

    回归：以前 delete_session 只删本地、不入队 → 云端还在 → 下次 pull
    把整段会话**复活**（真机实测：平板上删掉 21 个会话，一 pull 全回来了）。
    """
    from src.models import ChatMessage, ChatSession
    from src.services.chat import chat_service

    db.add(ChatSession(id="sess_del_1", title="要删的会话", kind="chat"))
    db.add(ChatMessage(id="msg_del_1", session_id="sess_del_1", role="user", content="hi"))
    db.add(ChatMessage(id="msg_del_2", session_id="sess_del_1", role="assistant", content="yo"))
    db.commit()

    chat_service.delete_session(db, "sess_del_1")

    assert db.get(ChatSession, "sess_del_1") is None
    rows = {(r.table_name, r.record_id): r.op for r in db.query(SyncOutbox).all()}
    assert rows[("chat_sessions", "sess_del_1")] == "delete"
    assert rows[("chat_messages", "msg_del_1")] == "delete"
    assert rows[("chat_messages", "msg_del_2")] == "delete"


def test_delete_document_enqueues_tombstone(db):
    """删除资料必须入队墓碑，否则云端留着、下次 pull 复活。"""
    from src.models import Document
    from src.services.kb import kb_service

    db.add(
        Document(
            id="doc_del_1",
            display_name="要删的书",
            zone="study",
            content_hash="hash-del-1",
            file_type="pdf",
        )
    )
    db.commit()

    kb_service.delete_document(db, "doc_del_1")

    assert db.get(Document, "doc_del_1") is None
    row = (
        db.query(SyncOutbox)
        .filter_by(table_name="documents", record_id="doc_del_1")
        .one_or_none()
    )
    assert row is not None and row.op == "delete"


def test_onboarding_status_never_regresses(db, svc):
    """引导状态单调：completed 不能被云端的 in_progress 回退（契约 §3.6.4）。"""
    from src.models import UserProfile
    from src.services.sync import _write_user_profile

    db.add(
        UserProfile(
            user_id=1,
            nickname="王晨",
            onboarding_status="completed",
            updated_at=datetime(2026, 12, 1),
        )
    )
    db.commit()

    written = _write_user_profile(
        db,
        {
            "id": "1",
            "updated_at": "2026-12-04T12:00:00Z",
            "payload": {
                "nickname": "小李",
                "onboarding_status": "in_progress",
                "updated_at": "2026-12-04T12:00:00Z",
            },
        },
    )

    assert written == 1
    row = db.get(UserProfile, 1)
    assert row.nickname == "小李"  # 其他字段照样同步
    assert row.onboarding_status == "completed"  # 但不回退


def test_pull_all_resets_cursor_to_full(db, svc, logged_in, monkeypatch):
    """本地表为空时本轮就是全量（不带 since）；pull_all 清游标后依然全量。"""
    calls = _fake_request(monkeypatch, {"server_time": "2026-12-03T12:00:00Z", "tables": {}})
    for name in SYNC_TABLES:
        db.add(SyncState(table_name=name, last_pull_at=datetime(2026, 12, 1)))
    db.commit()

    # 空表 + 游标已推进 → 仍然全量（契约 §3.6.3）
    asyncio.run(svc.pull(db))
    assert "since" not in calls[-1]["params"]

    asyncio.run(svc.pull_all(db))
    assert "since" not in calls[-1]["params"]  # 全量


def test_timeout_reads_config_zhixu_timeout(monkeypatch):
    """config.yml 的 zhixu.timeout_seconds 要真的生效。

    历史 bug：这里读的是 ``config.zhixu_timeout_seconds``，而属性实际叫
    ``zhixu_timeout`` —— getattr 每次都拿默认值，平板把 timeout 调到 20 秒也没用。
    """
    from src.core.config import config

    monkeypatch.setitem(config._data, "zhixu", {"timeout_seconds": 42})
    assert sync_module._timeout() == 42.0

    monkeypatch.setitem(config._data, "zhixu", {"timeout_seconds": 0})
    assert sync_module._timeout() == 15.0  # 非法值回默认

    monkeypatch.setitem(config._data, "zhixu", {})
    assert sync_module._timeout() == 15.0

