"""L3：answer.graded 异步上报、白名单、幂等去重、跳过统计与会话回执。"""

from __future__ import annotations

import json
from datetime import datetime

import pytest
from sqlalchemy import text

from src.core.database import SessionLocal

from official_plugins.tcn import bridge, sync


def _transport(calls):
    def fake(method, url, headers, body, timeout):
        if url.endswith("/api/v1/kt/summary"):
            return 200, json.dumps({"user_hash": "uhash_test", "total_steps": 0})
        if "/api/v1/kb/documents" in url:
            return 200, json.dumps({"documents": [{"id": "d1", "tcn_domain": "higher_math"}, {"id": "d_art", "tcn_domain": "art_history"}]})
        if method == "POST" and url.endswith("/v1/user/predict"):
            calls.append(json.loads(body.decode("utf-8")))
            return 200, "{}"
        return 404, '{"detail":"nf"}'
    return fake


def _setup_db():
    from src.core.database import init_db

    init_db()
    now = datetime.utcnow()
    with SessionLocal() as db:
        db.execute(text("INSERT INTO global_questions (id, content_hash, stem, question_type, source_type, tags, created_at) VALUES (:i,:h,:s,:t,:src,:tags,:c)"), {"i": "q_hit", "h": "h1", "s": "求极限", "t": "single_choice", "src": "generated", "tags": json.dumps(["洛必达法则"], ensure_ascii=False), "c": now})
        db.execute(text("INSERT INTO global_questions (id, content_hash, stem, question_type, source_type, tags, created_at) VALUES (:i,:h,:s,:t,:src,:tags,:c)"), {"i": "q_ocr", "h": "h2", "s": "毛概", "t": "single_choice", "src": "ocr", "tags": None, "c": now})
        db.execute(text("INSERT INTO global_questions (id, content_hash, stem, question_type, source_type, tags, created_at) VALUES (:i,:h,:s,:t,:src,:tags,:c)"), {"i": "q_art", "h": "h3", "s": "文艺复兴", "t": "single_choice", "src": "generated", "tags": json.dumps(["文艺复兴"], ensure_ascii=False), "c": now})
        for qid, doc in (("q_hit", "d1"), ("q_ocr", "d1"), ("q_art", "d_art")):
            db.execute(text("INSERT INTO question_provenance (id, question_id, document_id) VALUES (:i,:q,:d)"), {"i": "p_" + qid, "q": qid, "d": doc})
        db.commit()


@pytest.fixture()
def env(monkeypatch, db):
    calls: list = []
    bridge._token_override = "tok"
    monkeypatch.setattr(bridge, "_base_url", lambda: "http://cloud.test")
    monkeypatch.setattr(bridge, "_tcn_base_url", lambda: "http://tcn.test")
    monkeypatch.setenv("TCN_API_KEY", "test-key")
    bridge._transport = _transport(calls)
    bridge.cache_clear(None)
    bridge._USER_HASH_CACHE.clear()
    bridge._DOC_CACHE.clear()
    sync.reset_state()
    _setup_db()
    yield calls
    bridge._cache_clear = None  # noqa: B018
    bridge.cache_clear(None)
    bridge._token_override = None
    sync.reset_state()
    bridge._transport = None


def _event(qid, status, session="sess_1"):
    return {"question_id": qid, "status": status, "session_id": session, "user_answer_preview": "", "user_answer_len": 0, "correct_answer_preview": "", "correct_answer_len": 0}


def test_event_correct_wrong_syncs_and_dedupes(env):
    calls = env
    sync.handle_answer_graded(None, _event("q_hit", "correct"))
    assert sync.wait_idle(5)
    assert len(calls) == 1 and calls[0]["current_node"] == "higher_math:洛必达法则" and calls[0]["user_action"] == "correct"
    status = sync.sync_status(None, session_id="sess_1")
    assert status["synced"] == 1 and status["queued"] == 0
    assert status["session_result"]["status"] == "synced"
    assert status["session_result"]["updated_nodes"][0]["id"] == "higher_math:洛必达法则"
    # 同 (session, question) 重复触发 → 幂等去重
    sync.handle_answer_graded(None, _event("q_hit", "correct"))
    assert sync.wait_idle(5)
    assert len(calls) == 1
    # wrong 也上报，换 session
    sync.handle_answer_graded(None, _event("q_hit", "wrong", "sess_2"))
    assert sync.wait_idle(5)
    assert len(calls) == 2 and calls[-1]["user_action"] == "incorrect"
    # 非白名单状态忽略
    for st in ("partial", "unknown", "pending"):
        sync.handle_answer_graded(None, _event("q_hit", st, "sess_3"))
    assert sync.wait_idle(5) and len(calls) == 2
    assert sync.sync_status(None)["failed"] == 0


def test_ocr_and_unsupported_domain_are_skipped(env):
    calls = env
    sync.handle_answer_graded(None, _event("q_ocr", "correct", "s1"))
    sync.handle_answer_graded(None, _event("q_art", "correct", "s1"))
    assert sync.wait_idle(5)
    assert calls == []
    status = sync.sync_status(None)
    assert status["skipped_no_node"] == 1 and status["skipped_unsupported_domain"] == 1
    assert status["failed"] == 0
