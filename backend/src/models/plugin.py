"""插件数据表（A1 契约）。

- ``PluginData``：插件业务数据，主键 ``(plugin_id, namespace, record_id)``。
  本地库本身按用户分库，所以**不再存 user_key 列**（契约 D4）。
- ``PluginDataOutbox``：待同步队列。同一插件同一记录只保留一条（写入合并），
  独立于业务的 ``sync_outbox``（契约 D5：队列独立、工具函数复用）。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from ..core.database import Base


def _uuid() -> str:
    return uuid.uuid4().hex


def _now() -> datetime:
    return datetime.now(timezone.utc)


class PluginData(Base):
    """插件数据：``namespace`` 是插件自定义的分组（如 words / ext:question）。"""

    __tablename__ = "plugin_data"
    __table_args__ = (
        Index("ix_plugin_data_ns", "plugin_id", "namespace", "updated_at"),
    )

    plugin_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    namespace: Mapped[str] = mapped_column(String(64), primary_key=True)
    record_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    payload: Mapped[str] = mapped_column(Text, nullable=False)
    # 写入方的插件版本；读之前用它判断"数据比插件新"（契约 §9.7）
    schema_version: Mapped[str] = mapped_column(String(40), nullable=False, default="")
    # 本地修订号：每次写 +1，同步冲突时用来做 base_rev
    rev: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
    deleted: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class PluginDataOutbox(Base):
    """待推送的插件数据变更；推送成功后删除，失败记 attempts + 退避。"""

    __tablename__ = "plugin_data_outbox"
    __table_args__ = (
        Index("ix_plugin_data_outbox_pending", "created_at"),
        # 同一插件同一记录只留最新一条：连续写同一个 key 不该推很多次
        UniqueConstraint(
            "plugin_id", "namespace", "record_id", name="uq_plugin_data_outbox_record"
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    plugin_id: Mapped[str] = mapped_column(String(64), nullable=False)
    namespace: Mapped[str] = mapped_column(String(64), nullable=False)
    record_id: Mapped[str] = mapped_column(String(64), nullable=False)
    op: Mapped[str] = mapped_column(String(16), nullable=False)  # upsert / delete
    payload: Mapped[str | None] = mapped_column(Text)
    schema_version: Mapped[str] = mapped_column(String(40), nullable=False, default="")
    base_rev: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    next_retry_at: Mapped[datetime | None] = mapped_column(DateTime)
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
