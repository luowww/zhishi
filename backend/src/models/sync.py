"""zhixu 同步引擎的表：同步游标 + 待发队列（outbox）。

契约见 docs/architecture/zhixu-sync-contract.md §3.1。

- SyncState：每张表一条游标，记录上次 pull 的 server_time / 上次 push 的时间
- SyncOutbox：本地变更「先落队、再推送」的待发队列（离线优先，发不出去也不丢）
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from ..core.database import Base


def _uuid() -> str:
    return uuid.uuid4().hex


def _now() -> datetime:
    return datetime.now(timezone.utc)


class SyncState(Base):
    """同步游标（每张表一行）。"""

    __tablename__ = "sync_state"

    table_name: Mapped[str] = mapped_column(String(64), primary_key=True)
    # 上次 pull 拿到的 server_time；下次带 since 只拉增量（None = 全量）
    last_pull_at: Mapped[datetime | None] = mapped_column(DateTime)
    last_push_at: Mapped[datetime | None] = mapped_column(DateTime)


class SyncOutbox(Base):
    """待推送的本地变更（push 成功后删除，失败则记 attempts + 退避）。"""

    __tablename__ = "sync_outbox"
    __table_args__ = (
        Index("ix_sync_outbox_pending", "table_name", "created_at"),
        # 幂等：同一张表同一条记录只保留一行（enqueue 走「有则更新」），
        # 避免连续编辑同一条笔记时把 outbox 撑成几十条重复推送。
        Index("uq_sync_outbox_record", "table_name", "record_id", unique=True),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    table_name: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    record_id: Mapped[str] = mapped_column(String(64), nullable=False)
    op: Mapped[str] = mapped_column(String(16), nullable=False)  # upsert / delete
    payload: Mapped[str | None] = mapped_column(Text)  # JSON：记录字段
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    last_error: Mapped[str | None] = mapped_column(Text)
    # 退避用：早于此刻的行不参与本轮 push（3s/9s/27s/81s…，上限 300 秒）。
    # 契约 §3.2 的退避要跨进程/重启仍然生效，所以落库而不是放内存。
    next_retry_at: Mapped[datetime | None] = mapped_column(DateTime)
