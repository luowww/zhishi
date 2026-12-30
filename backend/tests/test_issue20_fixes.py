"""Issue #20 P1/P2 回归测试：上传 complete 幂等、章节回填范围、作答重试幂等。

全部使用临时 SQLite / 临时存储目录，不访问网络、不调用真实 LLM。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import threading
import time
from collections import OrderedDict

import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

import src.services.study_plan as study_plan_module
from src.api import kb as kb_api
from src.api.questions import _merge_cloud_and_local_questions
from src.core.database import get_db
from src.core.errors import AppError
from src.models import (
    ChapterStudyPlan,
    ChapterStudyPlanProgress,
    Document,
    DocumentLearningPath,
    GlobalQuestion,
    QuestionMaterial,
    QuestionProvenance,
    QuizSession,
)
from src.services import material_pipeline


# ---------------------------------------------------------------- 夹具


@pytest.fixture()
def upload_client(db, monkeypatch):
    from src.plugins import events, hooks

    # 上传入库会异步投递插件事件；测试里禁用后台线程，避免下一用例重建库时被线程写库
    monkeypatch.setattr(hooks, "emit_async", lambda *args, **kwargs: None)
    monkeypatch.setattr(events, "emit_async", lambda *args, **kwargs: None)

    app = FastAPI()
    app.include_router(kb_api.router)

    @app.exception_handler(AppError)
    async def _app_error_handler(request, exc: AppError):  # noqa: ARG001
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.message})

    def _override_db():
        yield db

    app.dependency_overrides[get_db] = _override_db
    with TestClient(app) as client:
        yield client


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
    levels: list[dict] | None = None,
    current_level: int = 0,
    queue: list[str] | None = None,
    attempts: dict[str, int] | None = None,
) -> ChapterStudyPlan:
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
        plan_json=json.dumps({"levels": levels or _levels()}, ensure_ascii=False),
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
            doubts_json="{}",
            status="active",
        )
    )
    db.commit()
    db.refresh(plan)
    return plan


def _prepare_answer_env(service, monkeypatch):
    monkeypatch.setattr(service, "_cloud_progress", lambda *args, **kwargs: None)
    monkeypatch.setattr(study_plan_module, "_enqueue_progress", lambda *args: None)


# ---------------------------------------------------------------- P1-1 分片上传


def test_chunk_upload_complete_is_idempotent(upload_client, db):
    content = b"# upload test\n\nhello world\n"
    init = upload_client.post(
        "/api/v1/kb/upload/init", json={"filename": "idempotent.md", "size": len(content)}
    )
    assert init.status_code == 200, init.text
    upload_id = init.json()["upload_id"]

    chunk = upload_client.post(
        "/api/v1/kb/upload/chunk",
        data={"upload_id": upload_id, "index": "0"},
        files={"file": ("part0", content, "application/octet-stream")},
    )
    assert chunk.status_code == 200, chunk.text

    first = upload_client.post("/api/v1/kb/upload/complete", json={"upload_id": upload_id})
    assert first.status_code == 200, first.text
    doc_id = first.json()["document_id"]
    assert doc_id

    # 响应丢失后重试：不再 404，返回同一个 document_id，不重复入库
    second = upload_client.post("/api/v1/kb/upload/complete", json={"upload_id": upload_id})
    assert second.status_code == 200, second.text
    assert second.json()["document_id"] == doc_id
    db.expire_all()
    assert (
        db.query(Document)
        .filter(Document.content_hash == hashlib.sha256(content).hexdigest())
        .count()
        == 1
    )


def test_chunk_upload_rejects_bad_size_and_chunk(upload_client, db, monkeypatch):
    # 0 字节 / 超过上限都直接拒绝
    assert (
        upload_client.post(
            "/api/v1/kb/upload/init", json={"filename": "empty.md", "size": 0}
        ).status_code
        == 400
    )
    too_big = upload_client.post(
        "/api/v1/kb/upload/init",
        json={"filename": "big.md", "size": kb_api.MAX_UPLOAD_BYTES + 1},
    )
    assert too_big.status_code == 413

    monkeypatch.setattr(kb_api, "UPLOAD_CHUNK_SIZE", 8)
    content = b"0123456789"  # 10 字节 → 2 片（8 + 2）
    init = upload_client.post(
        "/api/v1/kb/upload/init", json={"filename": "small.md", "size": len(content)}
    )
    assert init.status_code == 200
    assert init.json()["chunk_size"] == 8
    upload_id = init.json()["upload_id"]

    # 序号越界
    bad_index = upload_client.post(
        "/api/v1/kb/upload/chunk",
        data={"upload_id": upload_id, "index": "5"},
        files={"file": ("p", b"12345678", "application/octet-stream")},
    )
    assert bad_index.status_code == 400

    # 单片超过上限
    too_large_chunk = upload_client.post(
        "/api/v1/kb/upload/chunk",
        data={"upload_id": upload_id, "index": "0"},
        files={"file": ("p", b"123456789", "application/octet-stream")},
    )
    assert too_large_chunk.status_code == 413

    # 只传了第一片就 complete → 分片不完整
    upload_client.post(
        "/api/v1/kb/upload/chunk",
        data={"upload_id": upload_id, "index": "0"},
        files={"file": ("p", content[:8], "application/octet-stream")},
    )
    incomplete = upload_client.post("/api/v1/kb/upload/complete", json={"upload_id": upload_id})
    assert incomplete.status_code == 400
    assert "分片不完整" in incomplete.json()["detail"]

    # 补齐第二片后成功
    upload_client.post(
        "/api/v1/kb/upload/chunk",
        data={"upload_id": upload_id, "index": "1"},
        files={"file": ("p", content[8:], "application/octet-stream")},
    )
    done = upload_client.post("/api/v1/kb/upload/complete", json={"upload_id": upload_id})
    assert done.status_code == 200, done.text
    assert done.json()["document_id"]


def test_chunk_upload_complete_recovers_existing_document(upload_client, db):
    """上次已写 pending 且文档已入库（进程中途崩溃）：重试返回已有 document_id。"""
    content = b"# crash recovery\n\ncontent\n"
    content_hash = hashlib.sha256(content).hexdigest()
    existing = Document(
        display_name="recovered.md",
        zone="study",
        content_hash=content_hash,
        file_type="md",
        indexing_status="completed",
    )
    db.add(existing)
    db.commit()
    db.refresh(existing)

    init = upload_client.post(
        "/api/v1/kb/upload/init", json={"filename": "recovered.md", "size": len(content)}
    )
    upload_id = init.json()["upload_id"]
    upload_client.post(
        "/api/v1/kb/upload/chunk",
        data={"upload_id": upload_id, "index": "0"},
        files={"file": ("p", content, "application/octet-stream")},
    )
    session_dir = kb_api._upload_session_dir(upload_id)
    assert session_dir is not None
    kb_api._save_pending_marker(session_dir, content_hash=content_hash)

    resp = upload_client.post("/api/v1/kb/upload/complete", json={"upload_id": upload_id})
    assert resp.status_code == 200, resp.text
    assert resp.json()["document_id"] == existing.id
    assert (
        db.query(Document).filter(Document.content_hash == content_hash).count() == 1
    )


def test_complete_lock_serializes_same_upload(tmp_path):
    d = tmp_path / "upload"
    d.mkdir()
    order: list[str] = []

    with kb_api._complete_lock(d):
        started = threading.Event()

        def worker():
            started.set()
            with kb_api._complete_lock(d):
                order.append("second")

        t = threading.Thread(target=worker)
        t.start()
        assert started.wait(2)
        time.sleep(0.2)
        assert order == []
    t.join(2)
    assert order == ["second"]


# ---------------------------------------------------------------- P1-2 章节回填


def _seed_backfill_doc(db, *, with_path: bool = True):
    if with_path:
        from src.core.storage import storage

        pages_dir = storage.document_dir("doc_test") / "pages"
        pages_dir.mkdir(parents=True, exist_ok=True)
        for page in range(1, 11):
            (pages_dir / f"page_{page:03d}.md").write_text(
                f"第{page}页", encoding="utf-8"
            )
        db.add(
            DocumentLearningPath(
                document_id="doc_test",
                path_json=json.dumps(
                    {
                        "title": "数据结构",
                        "chapters": [
                            {
                                "id": "ch1",
                                "title": "第一章",
                                "start_page": 1,
                                "end_page": 5,
                            },
                            {
                                "id": "ch2",
                                "title": "第二章",
                                "start_page": 6,
                                "end_page": 10,
                            },
                        ],
                    },
                    ensure_ascii=False,
                ),
                status="generated",
            )
        )
    for qid, chapter, page in (
        ("q_new", None, 2),
        ("q_old", None, 3),
        ("q_wrong_page", None, 7),
        ("q_other_chapter", "ch2", 2),
        ("q_orphan_old_id", "stale-chapter", 4),
    ):
        db.add(
            QuestionProvenance(
                question_id=qid,
                document_id="doc_test",
                chapter_id=chapter,
                page_number=page,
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
    db.commit()
    db.refresh(plan)
    return plan


def test_assign_chapter_only_backfills_generated_ids_within_chapter_pages(db, service):
    plan = _seed_backfill_doc(db)
    service._assign_chapter_to_generated(
        db,
        plan,
        [2, 3, 4, 7],
        question_ids=["q_new", "q_wrong_page", "q_other_chapter", "q_orphan_old_id"],
    )
    db.expire_all()
    by_id = {
        p.question_id: p.chapter_id
        for p in db.query(QuestionProvenance).filter_by(document_id="doc_test").all()
    }
    # 本次生成且在第一章目录页码内 → 回填
    assert by_id["q_new"] == "ch1"
    # 本次生成但 Agent 传了邻页（第 7 页属于第二章）→ 不回填
    assert by_id["q_wrong_page"] is None
    # 已挂在目录里的其它章 → 不覆盖
    assert by_id["q_other_chapter"] == "ch2"
    # 本次生成、页码在第一章、原 chapter_id 是失效旧 id → 归一化回填
    assert by_id["q_orphan_old_id"] == "ch1"
    # 不是本次生成的题（哪怕页码在第一章）→ 不动
    assert by_id["q_old"] is None


def test_assign_chapter_skips_when_directory_missing(db, service):
    plan = _seed_backfill_doc(db, with_path=False)
    service._assign_chapter_to_generated(db, plan, [2], question_ids=["q_new"])
    db.expire_all()
    prov = db.query(QuestionProvenance).filter_by(question_id="q_new").one()
    assert prov.chapter_id is None


# ---------------------------------------------------------------- P1-3 作答幂等


def test_last_question_correct_retry_is_idempotent(db, service, monkeypatch):
    """答对最后一题（本关最后一道）后重试：不再报「这一关还没开始」。"""
    _prepare_answer_env(service, monkeypatch)
    plan = _make_plan(db, queue=["q_test_1"])

    calls = {"n": 0}

    async def correct(*args, **kwargs):
        calls["n"] += 1
        return {"status": "correct", "question_id": "q_test_1"}

    monkeypatch.setattr(study_plan_module.quiz_service, "submit_answer", correct)

    first = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="2",
            time_spent_seconds=1,
            attempt_id="att-last-1",
        )
    )
    assert first["level_cleared"] is True
    assert first["next_question_id"] is None
    assert first["progress"]["current_level"] == 1

    # 带同一个 attempt_id 重试
    second = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="2",
            time_spent_seconds=1,
            attempt_id="att-last-1",
        )
    )
    assert second["level_cleared"] is True
    assert second["next_question_id"] is None
    assert second["answer"]["already_answered"] is True
    assert second["progress"]["current_level"] == 1

    # 旧客户端不带 attempt_id：按最近提交兜底，同样不报错
    third = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="2",
            time_spent_seconds=1,
        )
    )
    assert third["level_cleared"] is True
    assert third["answer"]["already_answered"] is True
    assert calls["n"] == 1


def test_wrong_answer_retry_is_idempotent(db, service, monkeypatch):
    """答错重试：不重复判题、不重复 attempts+1、不重复插队列、不新建会话。"""
    _prepare_answer_env(service, monkeypatch)
    levels = [
        {
            "index": 0,
            "knowledge_point": {"title": "第一关", "points": ["加法"], "tip": ""},
            "question_ids": ["q_test_1", "q_test_2"],
        },
        {
            "index": 1,
            "knowledge_point": {"title": "第二关", "points": ["减法"], "tip": ""},
            "question_ids": ["q_test_2"],
        },
    ]
    plan = _make_plan(db, levels=levels, queue=["q_test_1", "q_test_2"])

    calls = {"n": 0}

    async def wrong(*args, **kwargs):
        calls["n"] += 1
        return {"status": "wrong", "question_id": "q_test_1", "correct_answer": "2"}

    monkeypatch.setattr(study_plan_module.quiz_service, "submit_answer", wrong)

    first = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="3",
            time_spent_seconds=1,
            attempt_id="att-wrong-1",
        )
    )
    assert first["answer"]["status"] == "wrong"
    assert first["progress"]["attempts"] == {"q_test_1": 1}
    first_queue = list(first["progress"]["queue"])
    assert sorted(first_queue) == ["q_test_1", "q_test_2"]
    session_id = first["progress"].get("session_id") or db.get(
        ChapterStudyPlanProgress, plan.id
    ).session_id
    sessions_before = db.query(QuizSession).count()

    # 同一个 attempt_id 重试
    second = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="3",
            time_spent_seconds=1,
            attempt_id="att-wrong-1",
        )
    )
    assert second["answer"]["status"] == "wrong"
    assert second["answer"]["already_answered"] is True
    assert second["progress"]["attempts"] == {"q_test_1": 1}
    assert list(second["progress"]["queue"]) == first_queue
    assert calls["n"] == 1
    assert db.query(QuizSession).count() == sessions_before
    assert db.get(ChapterStudyPlanProgress, plan.id).session_id == session_id

    # 旧客户端不带 attempt_id：短时间同题同答案也按重试处理
    third = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="3",
            time_spent_seconds=1,
        )
    )
    assert third["progress"]["attempts"] == {"q_test_1": 1}
    assert calls["n"] == 1

    # 新的 attempt_id 表示用户确实重新提交：正常再记一次
    fourth = asyncio.run(
        service.answer(
            db,
            plan.id,
            question_id="q_test_1",
            user_answer="3",
            time_spent_seconds=1,
            attempt_id="att-wrong-2",
        )
    )
    assert fourth["progress"]["attempts"] == {"q_test_1": 2}
    assert calls["n"] == 2


def test_answer_retry_does_not_duplicate_stuck_record(db, service, monkeypatch):
    _prepare_answer_env(service, monkeypatch)
    plan = _make_plan(db, queue=["q_test_1", "q_test_2"])

    async def unknown(*args, **kwargs):
        return {"status": "unknown", "question_id": "q_test_1"}

    monkeypatch.setattr(study_plan_module.quiz_service, "submit_answer", unknown)
    for _ in range(2):
        asyncio.run(
            service.answer(
                db,
                plan.id,
                question_id="q_test_1",
                user_answer=None,
                status_hint="unknown",
                attempt_id="att-unknown-1",
            )
        )
    from src.models import StudyPlanStuck

    assert db.query(StudyPlanStuck).filter_by(plan_id=plan.id).count() == 1


# ---------------------------------------------------------------- P2 去重 / 分类缓存


def test_merge_questions_keeps_same_text_under_different_material():
    base = {
        "stem": "根据材料回答：作者的态度是什么？",
        "question_type": "single_choice",
        "options": [{"key": "A", "text": "支持"}, {"key": "B", "text": "反对"}],
        "answer": "A",
    }
    cloud = {
        "questions": [
            {**base, "id": "q1", "material_id": "mat1", "material": {"content_hash": "h-mat-1"}},
            {**base, "id": "q2", "material_id": "mat2", "material": {"content_hash": "h-mat-2"}},
        ],
        "total": 2,
    }
    local = {
        "questions": [
            {**base, "id": "q3", "material_id": "mat1", "material": {"content_hash": "h-mat-1"}},
        ],
        "total": 1,
    }
    merged = _merge_cloud_and_local_questions(cloud, local)
    # 不同材料下的同文子题不能合并；同材料同题才去重
    assert [q["id"] for q in merged["questions"]] == ["q1", "q2"]


def test_candidates_dedup_keeps_different_materials(db, service):
    for mid, chash in (("mat1", "hash-mat-1"), ("mat2", "hash-mat-2")):
        db.add(
            QuestionMaterial(
                id=mid,
                document_id="doc_test",
                kind="reading",
                title=mid,
                content=f"material {mid}",
                content_hash=chash,
            )
        )
    for qid, mid in (("qc1", "mat1"), ("qc2", "mat2"), ("qc3", "mat1")):
        db.add(
            GlobalQuestion(
                id=qid,
                content_hash=f"hash-{qid}",
                stem="作者的态度是什么？",
                question_type="single_choice",
                options=json.dumps([{"key": "A", "text": "支持"}, {"key": "B", "text": "反对"}]),
                answer="A",
                explanation="",
                material_id=mid,
            )
        )
        db.add(
            QuestionProvenance(
                question_id=qid, document_id="doc_test", chapter_id="ch1", page_number=2
            )
        )
    db.commit()
    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id="ch1",
        chapter_title="第一章",
        status="ready",
        plan_json=json.dumps({"levels": _levels()}, ensure_ascii=False),
    )
    db.add(plan)
    db.commit()

    candidates = service._candidates(db, plan)
    ids = [c["id"] for c in candidates]
    # mat1 的两道同题去重成一道；mat2 同文子题保留
    assert sorted(ids) == ["qc1", "qc2"]


def test_classify_cache_skips_invalid_output(tmp_path, monkeypatch):
    monkeypatch.setattr(
        material_pipeline, "_classify_cache_path", lambda: tmp_path / "classify_cache.json"
    )
    monkeypatch.setattr(material_pipeline, "_CLASSIFY_CACHE", OrderedDict())
    calls = {"n": 0}
    outputs = iter(
        [
            "这不是 JSON",  # 第一次：非法输出，不能进缓存
            '{"kind": "exam", "confidence": 0.9, "reason": "ok"}',  # 第二次：合法，进缓存
            '{"kind": "exam", "confidence": 0.9, "reason": "ok"}',
        ]
    )

    def fake_generate(*args, **kwargs):
        calls["n"] += 1
        return next(outputs)

    monkeypatch.setattr(material_pipeline, "_generate_text", fake_generate)

    first = material_pipeline._call_classifier("prompt-x")
    assert first == "这不是 JSON"
    second = material_pipeline._call_classifier("prompt-x")
    assert "exam" in second
    assert calls["n"] == 2
    # 第三次命中缓存，不再调用模型
    third = material_pipeline._call_classifier("prompt-x")
    assert third == second
    assert calls["n"] == 2
