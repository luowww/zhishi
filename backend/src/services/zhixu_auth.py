"""zhixu 账号凭据的本地存取（表 ``zhixu_accounts``）+ **切库**。

多用户（B 方案：每账号一个本地库）之后，这个模块多了一个职责：
**登录/退出 zhixu 时把整个进程切到对应账号的本地库**。

- :func:`get_account` / :func:`current_token`：读凭据（从**当前库**读）
- :func:`save_account`：登录成功后 upsert（顺带 ``switch_user(邮箱哈希)``）
- :func:`clear_account`：退出云端账号（顺带切回匿名库）
- :func:`build_client`：按当前配置造一个 :class:`ZhixuClient`
- :func:`account_key_for_email`：邮箱 → 本地账号目录名

为什么凭据必须落在「账号自己的库」里：

``services/sync.py`` 是从 ``db.get_bind()`` 对应的库里直接查 ``zhixu_accounts``
拿 token 的（不能改 sync.py）。如果凭据还留在匿名库，那么退出登录后匿名库还挂着
上一个账号的 token，``enqueue_all()`` 会把匿名数据推到那个账号上 —— 正是要修的泄露。

``user_id`` 仍然恒为 1：一个本地库里只有一个用户（那个账号自己）。
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy.orm import Session

from ..core.config import config
from ..core.database import (
    SessionLocal,
    adopt_anonymous_data,
    current_engine,
    current_user_key,
    switch_user,
)
from ..core.user_context import account_key_for_email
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
    """当前库绑定的 zhixu 账号（没有则 None）。"""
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


def _upsert_account(
    db: Session,
    *,
    email: str,
    access_token: str,
    base_url: str,
    user_id: int,
) -> ZhixuAccount:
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
    return account


def save_account(
    db: Session,
    *,
    email: str,
    access_token: str,
    base_url: str,
    user_id: int = LOCAL_USER_ID,
) -> ZhixuAccount:
    """登录成功后：**先切到该账号的本地库**，再把凭据 upsert 进去。

    顺序很重要：切库必须在写库之前，否则凭据会写进「上一个账号 / 匿名」的库。
    ``api/auth.py`` 里 ``db`` 是 ``get_db`` 给的**延迟绑定**会话（第一次用才连库），
    所以这里切完库之后 ``db`` 自然落在新库上 —— 调用方一行都不用改。

    另外顺手做一次「匿名数据搬家」（只在账号库还空着时生效，见
    ``database.adopt_anonymous_data``）：用户先匿名用了很久、第一次登录 zhixu 时，
    不会看到空数据。
    """
    key = account_key_for_email(email)
    switch_user(key)

    try:
        adopted = adopt_anonymous_data()
        if adopted.get("adopted"):
            logger.warning("首次登录：已把匿名数据搬进账号库 %s", key)
    except Exception:  # noqa: BLE001 - 搬家失败不该挡住登录
        logger.warning("匿名数据迁移失败（不影响登录）", exc_info=True)

    account = _upsert_account(
        db, email=email, access_token=access_token, base_url=base_url, user_id=user_id
    )

    # 兜底：万一会话在切库前就被用过了（绑到了旧库），凭据也得在「当前库」里有一份。
    # 同步只认当前库，缺了它退出登录后旧库的 token 就会被用来推数据。
    if current_engine() is not _engine_of(db):
        with SessionLocal() as fresh:
            if get_account(fresh, user_id) is None:
                _upsert_account(
                    fresh,
                    email=email,
                    access_token=access_token,
                    base_url=base_url,
                    user_id=user_id,
                )
                logger.warning("凭据补写进当前库（会话绑定到了旧库）")

    logger.info(
        "已保存 zhixu 账号凭据：%s @ %s（本地库 %s）",
        account.email,
        account.base_url,
        current_user_key(),
    )
    return account


def _engine_of(db: Session):
    """会话当前绑的 engine（会话对象可能是延迟绑定的代理）。"""
    try:
        bind = db.get_bind()
    except Exception:  # noqa: BLE001
        return None
    return getattr(bind, "engine", bind)


def clear_account(db: Session, user_id: int = LOCAL_USER_ID) -> int:
    """退出云端账号：删掉当前库的凭据，然后切回匿名库。返回删除行数。"""
    removed = (
        db.query(ZhixuAccount)
        .filter(ZhixuAccount.user_id == user_id)
        .delete(synchronize_session=False)
    )
    db.commit()
    # 切回匿名库：之后所有读写（含后台同步线程）都不再碰这个账号的数据
    switch_user(None)
    logger.info("已退出 zhixu 账号（删除 %s 条凭据，切回匿名库）", removed)
    return int(removed or 0)
