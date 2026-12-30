"""关卡式学习路径：计划（生成后不再改）+ 进度（单独存，便于续做）。

命名说明：`StudyPlan` 已被 models/tracking.py 的「学习计划」（title/goal）占用，
这里是「按章节切关卡的刷题路径」，所以叫 ChapterStudyPlan，表名 chapter_study_plans。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from ..core.database import Base


def _uuid() -> str:
    return uuid.uuid4().hex


def _now() -> datetime:
    return datetime.now(timezone.utc)


class ChapterStudyPlan(Base):
    """一章一份学习路径（知识点 → 题目 → 知识点 → 题目）。

    plan_json: {"levels":[{"index":0,
                           "knowledge_point":{"title","points","tip"},
                           "question_ids":["..."]}]}
    """

    __tablename__ = "chapter_study_plans"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    document_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    chapter_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    chapter_title: Mapped[str | None] = mapped_column(String(200))
    plan_json: Mapped[str | None] = mapped_column(Text)
    # pending / generating / ready / failed
    status: Mapped[str] = mapped_column(String(20), default="pending")
    # basic = 正常学这一章；advanced = 进阶挑战（只拿中等/困难题重新编排）
    kind: Mapped[str] = mapped_column(String(20), default="basic")
    # 生成中的子阶段（前端据此显示「正在生成题目」这类提示）：questions / orchestrating
    phase: Mapped[str | None] = mapped_column(String(20))
    model: Mapped[str | None] = mapped_column(String(100))
    error: Mapped[str | None] = mapped_column(Text)
    # 这份计划专属的 Tina 会话（学习页右侧挂它；生成成功后自动建）
    chat_session_id: Mapped[str | None] = mapped_column(String(36))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now, onupdate=_now)


class ChapterStudyPlanProgress(Base):
    """学习进度（计划本身不可变，续做只动这张表）。

    - queue_json：本轮还没答对的题目 id 顺序（队首就是当前该做的题）
    - cleared_json：本轮已答对的题目 id
    - attempts_json：{题目 id: 本关答错次数}
    - session_id：当前挂靠的 QuizSession（每次作答要落一条 QuizAnswer）
    """

    __tablename__ = "chapter_study_plan_progress"

    plan_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    current_level: Mapped[int] = mapped_column(Integer, default=0)
    queue_json: Mapped[str | None] = mapped_column(Text)
    cleared_json: Mapped[str | None] = mapped_column(Text)
    attempts_json: Mapped[str | None] = mapped_column(Text)
    # 答疑记录：{关卡下标: {疑惑点 id（或 "free"）: [{question, answer, at}]}}
    # 挂在这张表而不是计划上——计划不可变，答疑是用户产生的进度
    doubts_json: Mapped[str | None] = mapped_column(Text)
    # active / completed
    status: Mapped[str] = mapped_column(String(20), default="active")
    # 进阶挑战（本章中等+困难题）是否也过了：过了 UI 上「已学完」胶囊尾巴点一笔橙黄
    advanced_completed: Mapped[bool] = mapped_column(Boolean, default=False)
    session_id: Mapped[str | None] = mapped_column(String(36))
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now, onupdate=_now)


class ChapterStudyPlanAttempt(Base):
    """学习关卡的一次作答提交记录（幂等键 / 最近提交记录）。

    弱网重试、连点、响应丢失后重发同一个请求时，按 ``attempt_id``（客户端幂等键）
    或短时间内的同题同答案记录直接返回第一次的结果，不重复判题、不重复写
    QuizAnswer、不重复 attempts+1、不重复插回队列。
    """

    __tablename__ = "chapter_study_plan_attempts"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    plan_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 客户端幂等键：同一次提交重试复用同一个 key
    attempt_id: Mapped[str | None] = mapped_column(String(64), index=True)
    question_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 本次提交内容的归一化 hash（题 id + 答案 + 状态提示），用于识别「最近提交」重试
    answer_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    # 判题状态（correct / wrong / partial / unknown）或 processing（并发占位）
    answer_status: Mapped[str] = mapped_column(String(20), default="processing")
    level_cleared: Mapped[bool] = mapped_column(Boolean, default=False)
    plan_completed: Mapped[bool] = mapped_column(Boolean, default=False)
    result_json: Mapped[str] = mapped_column(Text, default="{}")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now, index=True)


class StudyPlanStuck(Base):
    """「我卡住了」记录（也是「我不会」的落库形态，两者在数据层是同一件事）。

    只追加不改：一行就是用户在某道题上卡了一次。
    reason 取值见 services/study_plan.py 的 STUCK_REASONS：
    concept（概念没懂）/ apply（概念懂但不会做）/ careless（看错算错）/
    no_idea（完全没思路）/ unknown（点「我不会」）/ free（自由说明）。
    """

    __tablename__ = "study_plan_stuck"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    plan_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    # 允许为空：将来可能整关「卡住」（还没具体到某道题）
    question_id: Mapped[str | None] = mapped_column(String(36), index=True)
    reason: Mapped[str] = mapped_column(String(20), default="unknown")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
