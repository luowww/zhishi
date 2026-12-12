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

import json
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


REMOTE_ACCOUNT_MARKER = ".remote-account.json"


def _marker_path(key: str):
    return config.user_dir(key) / REMOTE_ACCOUNT_MARKER


def _reset_if_remote_account_changed(key: str, remote_user_id: str) -> None:
    """同一个邮箱注销后重新注册时，远程账号 id 会变。

    本地数据目录目前按邮箱哈希命名，不能直接让新账号复用旧账号的数据。
    检测到 id 变化就把旧目录整体挪到备份目录，新账号从空库开始。
    """
    if not remote_user_id:
        return
    marker = _marker_path(key)
    previous = ""
    try:
        if marker.is_file():
            raw = json.loads(marker.read_text(encoding="utf-8"))
            previous = str(raw.get("remote_user_id") or "").strip()
    except (OSError, ValueError):
        previous = ""
    if previous and previous != remote_user_id:
        if current_user_key() == key:
            switch_user(None, persist=False)
        user_dir = config.user_dir(key)
        if user_dir.exists():
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            backup = user_dir.with_name(f"{user_dir.name}.bak-remote-{stamp}")
            try:
                user_dir.rename(backup)
                logger.warning(
                    "远程账号 id 变化（%s -> %s），旧本地数据已备份到 %s，新账号使用空库",
                    previous,
                    remote_user_id,
                    backup,
                )
            except OSError:
                logger.warning("远程账号 id 变化，但旧本地目录备份失败：%s", user_dir, exc_info=True)


def _write_remote_marker(key: str, remote_user_id: str, email: str) -> None:
    if not remote_user_id:
        return
    path = _marker_path(key)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps(
                {"remote_user_id": remote_user_id, "email": email},
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
    except OSError:
        logger.warning("写入远程账号标记失败：%s", path, exc_info=True)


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


def mark_revoked(
    db: Session, user_id: int = LOCAL_USER_ID, *, reason: str = ""
) -> None:
    """标记「账号被云端踢下线」：某次请求吃到 401/403 时调用。

    只写本地标记，不改 token（重新登录会覆盖）。界面读 /zhixu/status
    看到 revoked 就提示「你已经在其他地方登录了」。
    """
    account = get_account(db, user_id)
    if account is None:
        return
    if account.revoked_at is not None:
        return
    account.revoked_at = _utcnow_naive()
    try:
        db.commit()
    except Exception:  # noqa: BLE001 - 标记失败不影响调用方
        db.rollback()
    logger.info("账号已被踢下线（%s）user=%s", reason or "401", user_id)


def clear_revoked(db: Session, user_id: int = LOCAL_USER_ID) -> None:
    """重新登录成功后清掉踢下线标记。"""
    account = get_account(db, user_id)
    if account is None or account.revoked_at is None:
        return
    account.revoked_at = None
    try:
        db.commit()
    except Exception:  # noqa: BLE001
        db.rollback()


def current_token(db: Session, user_id: int = LOCAL_USER_ID) -> Optional[str]:
    """当前 zhixu JWT（Agent A 同步时用）。"""
    account = get_account(db, user_id)
    return account.access_token if account is not None else None


def _clean(value: Optional[str]) -> str:
    """空 / None / 纯空白 → 空串（用于判断「这次要不要覆盖」）。"""
    return str(value or "").strip()


def _upsert_account(
    db: Session,
    *,
    email: str,
    access_token: str,
    base_url: str,
    user_id: int,
    api_key: Optional[str] = None,
    llm_base_url: Optional[str] = None,
) -> ZhixuAccount:
    """写入/更新凭据。``api_key`` / ``llm_base_url`` 为空时**保留旧值**。

    zhixu 的 ``/auth/token`` 只在「首次下发」时给 ``api_key`` 明文，之后返回
    ``null`` + ``api_key_prefix``。所以登录响应里没有明文时绝不能把本地已有的
    覆盖成 NULL，否则用户每次重新登录都会把网关 key 弄丢。
    """
    account = get_account(db, user_id)
    now = _utcnow_naive()
    new_key = _clean(api_key)
    new_llm_base = _clean(llm_base_url).rstrip("/")
    if account is None:
        account = ZhixuAccount(
            user_id=user_id,
            email=(email or "").strip(),
            access_token=access_token,
            base_url=base_url,
            api_key=new_key or None,
            llm_base_url=new_llm_base or None,
        )
        db.add(account)
    else:
        account.email = (email or "").strip()
        account.access_token = access_token
        account.base_url = base_url
        if new_key:
            account.api_key = new_key
        if new_llm_base:
            account.llm_base_url = new_llm_base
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
    remote_user_id: Optional[str] = None,
    api_key: Optional[str] = None,
    llm_base_url: Optional[str] = None,
) -> ZhixuAccount:
    """登录成功后：**先切到该账号的本地库**，再把凭据 upsert 进去。

    顺序很重要：切库必须在写库之前，否则凭据会写进「上一个账号 / 匿名」的库。
    ``api/auth.py`` 里 ``db`` 是 ``get_db`` 给的**延迟绑定**会话（第一次用才连库），
    所以这里切完库之后 ``db`` 自然落在新库上 —— 调用方一行都不用改。

    ``api_key`` / ``llm_base_url`` 是 LLM 网关凭据（zhixu 的 ``/auth/token`` 下发）；
    传空表示「这次没拿到」，此时保留本地旧值（见 :func:`_upsert_account`）。

    另外顺手做一次「匿名数据搬家」（只在账号库还空着时生效，见
    ``database.adopt_anonymous_data``）：用户先匿名用了很久、第一次登录 zhixu 时，
    不会看到空数据。
    """
    key = account_key_for_email(email)
    remote_id = str(remote_user_id or "").strip()
    _reset_if_remote_account_changed(key, remote_id)
    switch_user(key)

    # 远程账号分支不读取/迁移匿名库；旧单用户数据不能混进账号库。
    if not config.remote_only:
        try:
            adopted = adopt_anonymous_data()
            if adopted.get("adopted"):
                logger.warning("首次登录：已把匿名数据搬进账号库 %s", key)
        except Exception:  # noqa: BLE001 - 搬家失败不该挡住登录
            logger.warning("匿名数据迁移失败（不影响登录）", exc_info=True)

    account = _upsert_account(
        db,
        email=email,
        access_token=access_token,
        base_url=base_url,
        user_id=user_id,
        api_key=api_key,
        llm_base_url=llm_base_url,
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
                    api_key=api_key,
                    llm_base_url=llm_base_url,
                )
                logger.warning("凭据补写进当前库（会话绑定到了旧库）")

    logger.info(
        "已保存 zhixu 账号凭据：%s @ %s（本地库 %s，网关 %s）",
        account.email,
        account.base_url,
        current_user_key(),
        "已启用" if account.api_key and account.llm_base_url else "未启用",
    )
    _write_remote_marker(key, remote_id, email)
    return account


def set_gateway_credentials(
    db: Session,
    *,
    email: str,
    api_key: str,
    llm_base_url: str,
    expires_at: Optional[datetime] = None,
    issued_at: Optional[datetime] = None,
) -> None:
    """更新短效网关 key（登录/后台续期共用；不改 access_token）。"""
    account = db.query(ZhixuAccount).filter(ZhixuAccount.email == email).first()
    if account is None:
        return
    account.api_key = api_key or None
    account.llm_base_url = llm_base_url or None
    account.api_key_expires_at = expires_at
    account.api_key_issued_at = issued_at
    db.commit()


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
