"""插件数据表（A1 契约）。

- ``PluginData``：插件业务数据，主键 ``(plugin_id, namespace, record_id)``。
  本地库本身按用户分库，所以**不再存 user_key 列**（契约 D4）。
- ``PluginDataOutbox``：待同步队列。同一插件同一记录只保留一条（写入合并），
  独立于业务的 ``sync_outbox``（契约 D5：队列独立、工具函数复用）。
- ``PluginDataSyncState``：插件数据 pull 的 seq 游标（契约 §3.2 要求游标用单调
  seq，而业务同步的 ``sync_state`` 只有时间列，所以单开一张小表）。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    BigInteger,
    DateTime,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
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
        # 配额统计走 (plugin_id, size_bytes) 覆盖索引：写路径不再把整插件 payload
        # 拉进 Python 求和（P2-15，5000 行时单次写从 ~30ms 降到亚毫秒）。
        Index("ix_plugin_data_plugin_size", "plugin_id", "size_bytes"),
    )

    plugin_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    namespace: Mapped[str] = mapped_column(String(64), primary_key=True)
    record_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    payload: Mapped[str] = mapped_column(Text, nullable=False)
    # payload 的 UTF-8 字节数（墓碑归零），配额检查只读这一列。
    size_bytes: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )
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


class PluginDataSyncState(Base):
    """插件数据 pull 游标：``last_pull_seq`` 是服务端单调 seq（契约 §3.2）。

    ``last_pull_at`` 只作为旧服务端（还没有 seq 列）的时间游标兜底：
    新服务端返回 ``next_seq`` 时用 seq，返回不了时回退时间游标。
    """

    __tablename__ = "plugin_data_sync_state"

    key: Mapped[str] = mapped_column(String(64), primary_key=True, default="plugin_data")
    last_pull_seq: Mapped[int | None] = mapped_column(BigInteger)
    last_pull_at: Mapped[datetime | None] = mapped_column(DateTime)


class PluginPendingPurge(Base):
    """「云端删除待重试」队列：卸载插件时云端删除没成功（离线/未登录/429）。

    行落在**账号库**里：该账号下次登录 sync_now 时用本账号 token 调
    ``DELETE /me/plugins/{id}/data``，成功后删掉这一行。
    注意：插件重新安装时必须清掉对应行（否则会误删新数据），见 api/system.py
    安装流程里的 clear_plugin_purge。
    """

    __tablename__ = "plugin_pending_purge"

    plugin_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
