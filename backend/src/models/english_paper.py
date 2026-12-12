"""试卷跨端同步：试卷排版与考试历史（主程序通用）。

题目/材料仍存题库（QuestionMaterial/GlobalQuestion），这两张表只保存
「原卷怎么排版」和「某次考试考了多少分」，客户端为权威，云端存快照。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from ..core.database import Base


def _uuid() -> str:
    return uuid.uuid4().hex


def _now() -> datetime:
    return datetime.now(timezone.utc)


class ExamPaper(Base):
    """一份试卷的排版记录（主程序通用，id = 客户端 document_id）。"""

    __tablename__ = "exam_papers"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    document_id: Mapped[str] = mapped_column(String(36), unique=True, index=True, nullable=False)
    title: Mapped[str] = mapped_column(String(200), default="试卷")
    subject: Mapped[str] = mapped_column(String(32), default="generic")
    source_sha256: Mapped[str | None] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(20), default="ready")
    # JSON: [{part_index, kind, title, material_id, question_ids, page_start, page_end}]
    layout_json: Mapped[str] = mapped_column(Text, default="[]")
    # JSON: {"26": "I", "27": "B", ...}，独立答案来源（答案文件/粘贴），不塞进原卷文件
    answer_key_json: Mapped[str | None] = mapped_column(Text)
    imported_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now, onupdate=_now)
    deleted: Mapped[bool] = mapped_column(Integer, default=0)


class ExamAttempt(Base):
    """一次英语试卷考试（id = 本地 quiz session id）。"""

    __tablename__ = "exam_attempts"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    document_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    paper_import_id: Mapped[str | None] = mapped_column(String(36), index=True)
    attempt_no: Mapped[int] = mapped_column(Integer, default=1)
    title: Mapped[str] = mapped_column(String(200), default="英语试卷")
    status: Mapped[str] = mapped_column(String(20), default="in_progress")
    total_questions: Mapped[int] = mapped_column(Integer, default=0)
    correct_count: Mapped[int] = mapped_column(Integer, default=0)
    wrong_count: Mapped[int] = mapped_column(Integer, default=0)
    unknown_count: Mapped[int] = mapped_column(Integer, default=0)
    score: Mapped[int | None] = mapped_column(Integer)
    max_score: Mapped[int | None] = mapped_column(Integer)
    duration_seconds: Mapped[int | None] = mapped_column(Integer)
    started_at: Mapped[datetime | None] = mapped_column(DateTime)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now, onupdate=_now)
    deleted: Mapped[bool] = mapped_column(Integer, default=0)
