"""试卷排版 / 考试历史：主程序本地写入 + 入同步 outbox。

题目和材料仍由题库服务维护；这里只负责「原卷怎么排」和「这次考了多少分」。
"""

from __future__ import annotations

import json
from datetime import datetime, timezone

from sqlalchemy.orm import Session

from ..models import ExamPaper, ExamAttempt
from .sync import sync_service


def _now() -> datetime:
    return datetime.now(timezone.utc)


def save_exam_paper(
    db: Session,
    *,
    document_id: str,
    title: str,
    layout: list[dict],
    source_sha256: str | None = None,
    subject: str = "generic",
    status: str = "ready",
) -> ExamPaper:
    row = db.get(ExamPaper, document_id)
    if row is None:
        row = ExamPaper(id=document_id, document_id=document_id)
        db.add(row)
    row.title = (title or "试卷")[:200]
    row.subject = (subject or "generic")[:32]
    row.source_sha256 = source_sha256
    row.status = status[:20]
    row.layout_json = json.dumps(layout or [], ensure_ascii=False)
    row.imported_at = _now()
    row.updated_at = _now()
    row.deleted = 0
    db.commit()
    sync_service.enqueue(
        db,
        "exam_papers",
        document_id,
        payload={
            "id": document_id,
            "document_id": document_id,
            "title": row.title,
            "subject": row.subject,
            "source_sha256": row.source_sha256,
            "status": row.status,
            "layout_json": row.layout_json,
            "imported_at": row.imported_at.isoformat(),
            "updated_at": row.updated_at.isoformat(),
            "deleted": 0,
        },
    )
    return row


def save_exam_attempt(
    db: Session,
    *,
    attempt_id: str,
    document_id: str,
    title: str,
    total_questions: int,
    correct_count: int,
    wrong_count: int,
    unknown_count: int,
    score: int | None = None,
    max_score: int | None = None,
    duration_seconds: int | None = None,
    paper_import_id: str | None = None,
    status: str = "completed",
    started_at: datetime | None = None,
    submitted_at: datetime | None = None,
    attempt_no: int = 1,
) -> ExamAttempt:
    row = db.get(ExamAttempt, attempt_id)
    if row is None:
        row = ExamAttempt(id=attempt_id)
        db.add(row)
    row.document_id = document_id
    row.paper_import_id = paper_import_id or document_id
    row.attempt_no = attempt_no
    row.title = (title or "试卷")[:200]
    row.status = status[:20]
    row.total_questions = total_questions
    row.correct_count = correct_count
    row.wrong_count = wrong_count
    row.unknown_count = unknown_count
    row.score = score
    row.max_score = max_score
    row.duration_seconds = duration_seconds
    row.started_at = started_at
    row.submitted_at = submitted_at or _now()
    row.updated_at = _now()
    row.deleted = 0
    db.commit()
    sync_service.enqueue(
        db,
        "exam_attempts",
        attempt_id,
        payload={
            "id": attempt_id,
            "document_id": row.document_id,
            "paper_import_id": row.paper_import_id,
            "attempt_no": row.attempt_no,
            "title": row.title,
            "subject": row.subject,
            "status": row.status,
            "total_questions": row.total_questions,
            "correct_count": row.correct_count,
            "wrong_count": row.wrong_count,
            "unknown_count": row.unknown_count,
            "score": row.score,
            "max_score": row.max_score,
            "duration_seconds": row.duration_seconds,
            "started_at": row.started_at.isoformat() if row.started_at else None,
            "submitted_at": row.submitted_at.isoformat() if row.submitted_at else None,
            "updated_at": row.updated_at.isoformat(),
            "deleted": 0,
        },
    )
    return row

