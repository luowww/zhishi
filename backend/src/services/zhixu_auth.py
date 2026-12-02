"""zhixu 账号凭据的本地存取（表 ``zhixu_accounts``）。

单用户：``user_id`` 恒为 1（见契约 §2.3）。token 明文存本地 SQLite，v1 不加密。

对外只有 4 个函数，``api/auth.py`` 和 Agent A 的 ``services/sync.py`` 都从这里取：

- :func:`get_account` / :func:`current_token`：读凭据
- :func:`save_account`：登录成功后 upsert（同一 user_id 只留一条）
- :func:`clear_account`：退出云端账号
- :func:`build_client`：按当前配置造一个 :class:`ZhixuClient`
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy.orm import Session

from ..core.config import config
from ..core.zhixu_client import ZhixuClient
from ..models import ZhixuAccount

logger = logging.getLogger(__name__)

LOCAL_USER_ID = 1


def _utcnow_naive() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def build_client() -> ZhixuClient:
    """按 config.yml 的 ``zhixu.base_url`` / ``zhixu.timeout_seconds`` 造客户端。"""
    return ZhixuClient(config.zhixu_base_url, config.zhixu_timeout)


def get_account(db: Session, user_id: int = LOCAL_USER_ID) -> Optional[ZhixuAccount]:
    """当前绑定的 zhixu 账号（没有则 None）。"""
    return (
        db.query(ZhixuAccount)
        .filter(ZhixuAccount.user_id == user_id)
        .order_by(ZhixuAccount.updated_at.desc())
        .first()
    )


def current_token(db: Session, user_id: int = LOCAL_USER_ID) -> Optional[str]:
    """当前 zhixu JWT（Agent A 同步时用）。"""
    account = get_account(db, user_id)
    return account.access_token if account is not None else None


def save_account(
    db: Session,
    *,
    email: str,
    access_token: str,
    base_url: str,
    user_id: int = LOCAL_USER_ID,
) -> ZhixuAccount:
    """upsert：同一 ``user_id`` 只保留一条（顺带清掉历史重复行）。"""
    account = get_account(db, user_id)
    now = _utcnow_naive()
    if account is None:
        account = ZhixuAccount(
            user_id=user_id,
            email=(email or "").strip(),
            access_token=access_token,
            base_url=base_url,
        )
        db.add(account)
    else:
        account.email = (email or "").strip()
        account.access_token = access_token
        account.base_url = base_url
        account.updated_at = now
        db.query(ZhixuAccount).filter(
            ZhixuAccount.user_id == user_id, ZhixuAccount.id != account.id
        ).delete(synchronize_session=False)
    db.commit()
    db.refresh(account)
    logger.info("已保存 zhixu 账号凭据：%s @ %s", account.email, account.base_url)
    return account


def clear_account(db: Session, user_id: int = LOCAL_USER_ID) -> int:
    """退出云端账号（只删本地凭据，不调 zhixu）。返回删除行数。"""
    removed = (
        db.query(ZhixuAccount)
        .filter(ZhixuAccount.user_id == user_id)
        .delete(synchronize_session=False)
    )
    db.commit()
    return int(removed or 0)
