"""AI 对话与伴学历史（入 DB，替代旧 JSON 文件）。"""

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


class ChatSession(Base):
    """AI 对话会话。"""

    __tablename__ = "chat_sessions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    title: Mapped[str] = mapped_column(String(200), default="对话")
    kind: Mapped[str | None] = mapped_column(String(20), default="chat")  # chat/onboarding
    crisis: Mapped[bool] = mapped_column(Boolean, default=False)
    # 已压缩进长期记忆的历史消息条数：回放时跳过这些，改由记忆摘要承接
    memory_cursor: Mapped[int] = mapped_column(Integer, default=0)
    # 最近一次请求模型时，API 返回的 prompt token 占用（压缩触发依据）
    last_prompt_tokens: Mapped[int] = mapped_column(Integer, default=0)
    # 刷题模式：当前在 Tina 里刷的是哪场会话 / 哪道题（把题目信息带进对话）
    active_quiz_session_id: Mapped[str | None] = mapped_column(String(36))
    active_quiz_question_id: Mapped[str | None] = mapped_column(String(36))
    # 已经跟模型交代过的那一「题」（会话:题目:作答数）：
    # 同一题没变化时追问不再重复贴题干，换题 / 刚判过才重新交代一次
    active_quiz_announced_key: Mapped[str | None] = mapped_column(String(120))
    # 这题在这轮刷题里答过几次（作答数变了 = 状态变了，要重新交代）
    active_quiz_answered: Mapped[int | None] = mapped_column(Integer)
    # 学习关卡：当前在学哪份关卡计划 / 第几关 / 哪道题（同样把上下文带进对话）
    active_study_plan_id: Mapped[str | None] = mapped_column(String(36))
    active_study_level_index: Mapped[int | None] = mapped_column(Integer)
    active_study_question_id: Mapped[str | None] = mapped_column(String(36))
    # 已经跟模型交代过的那一「题」（plan:level:question）：
    # 同一题下的追问不再重复拼上下文，换题/换关才重新交代一次
    active_study_announced_key: Mapped[str | None] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now, onupdate=_now)


class ChatMessage(Base):
    """对话消息。"""

    __tablename__ = "chat_messages"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    session_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    role: Mapped[str] = mapped_column(String(20), nullable=False)  # user/assistant
    content: Mapped[str] = mapped_column(Text, nullable=False)
    reasoning_content: Mapped[str | None] = mapped_column(Text)
    citations: Mapped[str | None] = mapped_column(Text)  # JSON
    payload: Mapped[str | None] = mapped_column(Text)  # JSON：对话内答题卡等
    attachments: Mapped[str | None] = mapped_column(Text)  # JSON：图片附件（上传 id 列表）
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)


class CompanionSession(Base):
    """伴学对话（按文档持久化）。"""

    __tablename__ = "companion_sessions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    document_id: Mapped[str] = mapped_column(String(36), unique=True, index=True, nullable=False)
    document_name: Mapped[str | None] = mapped_column(String(255))
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now, onupdate=_now)


class CompanionMessage(Base):
    """伴学消息。"""

    __tablename__ = "companion_messages"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    session_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    role: Mapped[str] = mapped_column(String(20), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    citations: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
