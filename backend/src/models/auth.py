"""登录鉴权：单账号 + 服务端会话 + zhixu 云端账号凭据。

- AuthUser：唯一的管理员账号（用户名 + scrypt 密码哈希）
- AuthSession：服务端会话令牌（存哈希，Cookie 只放原始 token），可撤销
- ZhixuAccount：zhixu（云端）账号的 JWT 与服务器地址，用于同步代理
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from ..core.database import Base


def _uuid() -> str:
    return uuid.uuid4().hex


def _utcnow_naive() -> datetime:
    """SQLite 存的是 naive 时间，统一用 naive UTC，便于比较。"""
    return datetime.now(timezone.utc).replace(tzinfo=None)


class AuthUser(Base):
    """管理员账号（单账号）。"""

    __tablename__ = "auth_users"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    username: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow_naive)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=_utcnow_naive, onupdate=_utcnow_naive
    )


class AuthSession(Base):
    """服务端会话（token 只存哈希）。"""

    __tablename__ = "auth_sessions"

    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(36), index=True, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow_naive)


class ZhixuAccount(Base):
    """zhixu（云端）账号凭据：每个本地用户只保留一条（契约 §2.3）。

    token 是 zhixu 的 JWT，**明文**存在本地 SQLite（APK 沙箱内，单机自用）；
    v1 不做加密，要加密再上 ``cryptography``。

    另外两个字段是 **LLM 网关** 的凭据（zhixu 上线 OpenAI 兼容网关后下发的）：

    - ``api_key``：``sk-zhixu-xxx``，登录时 zhixu 首次下发明文，之后只给前缀；
      所以「登录响应里没有它」时必须保留本地已有的（不能覆盖成 NULL）
    - ``llm_base_url``：网关地址（``https://xxx/v1``），LLM 请求与扫描件 OCR 都打这里

    有了它们，用户不用再自己配 DeepSeek key / MinerU token。
    """

    __tablename__ = "zhixu_accounts"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid)
    # 本地用户：现在恒为 1（单用户），见 services/zhixu_auth.py 的 LOCAL_USER_ID
    user_id: Mapped[int] = mapped_column(Integer, nullable=False, default=1, index=True)
    email: Mapped[str] = mapped_column(String(255), nullable=False)
    access_token: Mapped[str] = mapped_column(Text, nullable=False)
    base_url: Mapped[str] = mapped_column(String(255), nullable=False)
    # 网关凭据（老库没有这两列，core/database._sync_sqlite_schema 会自动 ALTER 补上）
    api_key: Mapped[str | None] = mapped_column(String(64), nullable=True)
    llm_base_url: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # 短效网关 key：到期前由后台线程自动续；过期后 LLM 不可用（不再回退本地 tina.env）
    api_key_expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    api_key_issued_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow_naive)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=_utcnow_naive, onupdate=_utcnow_naive
    )
    # 被云端踢下线的标记：某次请求拿到 401/403 就写上，表示「你在其他设备登录了」。
    # 界面据此提示重新登录；重新登录成功后清空。
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
