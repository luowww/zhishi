"""短效 LLM 网关 key 的后台续期线程。

服务端只给 3~7 分钟的随机 TTL；客户端在过期前约 30 秒带
``X-Key-Timestamp`` + 当前登录 token 再申请一把，并绑定本机 device_id。
没有本地 tina.env 兜底：续期失败时 LLM 会暂时不可用，而不是偷偷直连。
"""

from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timezone

import httpx
from sqlalchemy import create_engine, text

from ..core.config import config

logger = logging.getLogger(__name__)

_threads: dict[str, tuple[threading.Thread, str]] = {}
_stopped: set[str] = set()
_lock = threading.Lock()


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _parse_ts(value: object) -> datetime | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00")).astimezone(timezone.utc).replace(tzinfo=None)
    except ValueError:
        return None


def _read_expiry(db_path) -> datetime | None:
    try:
        engine = create_engine(f"sqlite:///{db_path}", pool_pre_ping=True)
        with engine.connect() as conn:
            row = conn.execute(text("SELECT api_key_expires_at FROM zhixu_accounts LIMIT 1")).first()
        engine.dispose()
        return _parse_ts(row[0]) if row else None
    except Exception:  # noqa: BLE001
        return None


def _write_key(db_path, payload: dict) -> None:
    key = str(payload.get("api_key") or "").strip()
    base = str(payload.get("llm_base_url") or "").strip()
    expires = _parse_ts(payload.get("expires_at"))
    issued = _parse_ts(payload.get("issued_at"))
    engine = create_engine(f"sqlite:///{db_path}", pool_pre_ping=True)
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE zhixu_accounts SET api_key=:key, llm_base_url=:base, "
                    "api_key_expires_at=:expires, api_key_issued_at=:issued, updated_at=:now"
                ),
                {
                    "key": key or None,
                    "base": base or None,
                    "expires": expires,
                    "issued": issued,
                    "now": _now(),
                },
            )
    finally:
        engine.dispose()


def _run(account_key: str, access_token: str, base_url: str, device_id: str, initial_expiry: datetime | None) -> None:
    if account_key in _stopped:
        return
    db_path = config.user_dir(account_key) / "zhishi.db"
    expiry = initial_expiry or _read_expiry(db_path)
    last_timestamp = str(int(time.time())) if expiry else "0"
    url = f"{base_url.rstrip('/')}/api/v1/auth/gateway-key"
    backoff = 30
    while True:
        now = _now()
        remaining = (expiry - now).total_seconds() if expiry else 0
        if remaining > 30:
            time.sleep(min(30.0, max(5.0, remaining - 30)))
            continue
        try:
            with httpx.Client(timeout=30) as client:
                resp = client.post(
                    url,
                    headers={
                        "Authorization": f"Bearer {access_token}",
                        "X-Device-Id": device_id,
                        "X-Key-Timestamp": last_timestamp,
                    },
                    json={},
                )
            if resp.status_code == 401:
                logger.warning("短效网关 key 续期 401，停止线程（需要重新登录）")
                return
            if resp.status_code == 403:
                logger.warning("短效网关 key 续期被拦截：%s", resp.text[:200])
                time.sleep(60)
                continue
            if resp.status_code >= 400:
                logger.warning("短效网关 key 续期失败 HTTP %s：%s", resp.status_code, resp.text[:200])
                time.sleep(min(30, max(5, remaining if remaining > 0 else 15)))
                continue
            payload = resp.json()
            _write_key(db_path, payload)
            expiry = _parse_ts(payload.get("expires_at")) or _now()
            last_timestamp = str(int(time.time()))
            backoff = 30
            logger.info("短效网关 key 已续期，过期时间 %s", expiry)
        except Exception as exc:  # noqa: BLE001
            logger.warning("短效网关 key 续期异常：%s", exc)
            time.sleep(backoff)
            backoff = min(backoff * 2, 120)


def start_refresher(
    account_key: str,
    access_token: str,
    base_url: str,
    device_id: str,
    initial_expiry: datetime | None = None,
) -> None:
    """每个账号只启一个续期线程（重复登录会替换）。"""
    if not account_key or not access_token or not base_url or not device_id:
        return
    with _lock:
        _stopped.discard(account_key)
        existing = _threads.get(account_key)
        # 同一 token 才复用；重新登录会换 token，旧线程的 token 已失效，必须换新线程
        if existing and existing[0].is_alive() and existing[1] == access_token:
            return
        thread = threading.Thread(
            target=_run,
            args=(account_key, access_token, base_url, device_id, initial_expiry),
            name=f"gateway-key-{account_key[:8]}",
            daemon=True,
        )
        _threads[account_key] = (thread, access_token)
        thread.start()


def stop_refresher(account_key: str) -> None:
    """退出登录时停止该账号的续期线程。"""
    if not account_key:
        return
    with _lock:
        _stopped.add(account_key)
        _threads.pop(account_key, None)
