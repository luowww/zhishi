"""插件数据同步（A1 F6）：本地 outbox → zhixu ``/sync/push``，增量 pull 回本地。

设计：
- 表名映射 ``plugin:<plugin_id>:<namespace>``，复用 zhixu 现有 ``client_snapshots``
  （服务端已按 ``plugin:*`` 放行，见 zhixu ``app/services/sync_service.py``）
- 游标存 ``sync_state`` 的 ``plugin_data`` 行（独立于业务同步）
- 与业务同步一样「离线优先」：发不出去不报错，退避重试
- LWW：服务端返回 conflicts 说明服务器版本更新，客户端以服务器为准（pull 会覆盖本地）
"""

from __future__ import annotations

import json
import logging
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import httpx
from sqlalchemy import or_
from sqlalchemy.orm import Session

from ..core.database import SessionLocal
from ..models.plugin import PluginData, PluginDataOutbox
from ..models.sync import SyncState
from ..services.sync import (
    _access_token,
    _base_url,
    _timeout,
    backoff_seconds,
    device_id,
)

logger = logging.getLogger(__name__)

PUSH_PATH = "/api/v1/sync/push"
PULL_PATH = "/api/v1/sync/pull"
STATE_TABLE = "plugin_data"
PLUGIN_WILDCARD = "plugin:*"
BATCH_LIMIT = 200
PULL_LIMIT = 500
DEBOUNCE_SECONDS = 3.0
# pull 游标往回退 60s：server_ts 游标边界上同时刻的行可能被跳过，
# 重拉一小段靠 LWW 幂等应用（业务同步同样这么做）。
PULL_SLACK_SECONDS = 60
MAX_PUSH_BATCHES = 10


def table_name(plugin_id: str, namespace: str) -> str:
    return f"plugin:{plugin_id}:{namespace}"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: Optional[datetime]) -> Optional[str]:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat().replace("+00:00", "Z")


def _parse_dt(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        text = str(value).replace("Z", "+00:00")
        parsed = datetime.fromisoformat(text)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed
    except (TypeError, ValueError):
        return None


def _state(db: Session) -> SyncState:
    row = db.get(SyncState, STATE_TABLE)
    if row is None:
        row = SyncState(table_name=STATE_TABLE)
        db.add(row)
        db.commit()
    return row


def _post(path: str, token: str, body: dict) -> dict:
    url = f"{_base_url()}{path}"
    headers = {"Authorization": f"Bearer {token}"}
    with httpx.Client(timeout=_timeout()) as client:
        resp = client.post(url, json=body, headers=headers)
        resp.raise_for_status()
        return resp.json()


def _get(path: str, token: str, params: dict) -> dict:
    url = f"{_base_url()}{path}"
    headers = {"Authorization": f"Bearer {token}"}
    with httpx.Client(timeout=_timeout()) as client:
        resp = client.get(url, params=params, headers=headers)
        resp.raise_for_status()
        return resp.json()


# ---------------------------------------------------------------- push


def push(db: Session, *, limit: int = BATCH_LIMIT, max_batches: int = MAX_PUSH_BATCHES) -> dict[str, Any]:
    """把 outbox 里的插件数据推到 zhixu；成功的删除，失败的退避。

    - 一次调用最多推 ``max_batches`` 批（防止 500 条只推 200 条）
    - 只删「推的时候是什么、回来还是什么」的行：push 在途时又被改写的新版本必须留下
    """
    token = _access_token(db)
    if not token:
        return {"ok": False, "reason": "not_logged_in"}

    pushed = 0
    conflicts = 0
    batches = 0
    last_server_time = None

    while batches < max_batches:
        batches += 1
        now = _now()
        rows = (
            db.query(PluginDataOutbox)
            .filter(
                or_(
                    PluginDataOutbox.next_retry_at.is_(None),
                    PluginDataOutbox.next_retry_at <= now.replace(tzinfo=None),
                )
            )
            .order_by(PluginDataOutbox.created_at.asc())
            .limit(limit)
            .all()
        )
        if not rows:
            break

        tables: dict[str, list[dict]] = {}
        snapshot: dict[str, tuple] = {}
        for row in rows:
            name = table_name(row.plugin_id, row.namespace)
            tables.setdefault(name, []).append(
                {
                    "id": row.record_id,
                    "updated_at": _iso(row.created_at),
                    "payload": json.loads(row.payload) if row.payload else {},
                    "deleted": row.op == "delete",
                }
            )
            snapshot[row.id] = (row.created_at, row.payload, row.op)

        try:
            resp = _post(PUSH_PATH, token, {"device_id": device_id(), "tables": tables})
        except Exception as exc:  # noqa: BLE001 - 离线优先，失败退避
            logger.info("插件数据 push 失败：%s", exc)
            _retry_later(db, rows)
            return {
                "ok": False,
                "reason": str(exc),
                "pushed": pushed,
                "conflicts": conflicts,
            }

        last_server_time = resp.get("server_time")
        written = resp.get("written") or {}
        written_keys = {(name, rid) for name, ids in written.items() for rid in ids}
        skipped = resp.get("skipped_ids") or {}
        skipped_keys = {(name, rid) for name, ids in skipped.items() for rid in ids}
        pushed += len(written_keys)
        conflicts += len(skipped_keys)

        # 在途期间被改写过的行不能删（否则新的本地修改永远同步不出去）
        current = {
            row.id: row
            for row in db.query(PluginDataOutbox)
            .filter(PluginDataOutbox.id.in_(list(snapshot)))
            .all()
        }
        for outbox_id, snap in snapshot.items():
            row = current.get(outbox_id)
            if row is None:
                continue
            if (row.created_at, row.payload, row.op) != snap:
                continue
            key = (table_name(row.plugin_id, row.namespace), row.record_id)
            if key in written_keys or key in skipped_keys:
                db.delete(row)
        db.commit()

        if len(rows) < limit:
            break

    return {
        "ok": True,
        "pushed": pushed,
        "conflicts": conflicts,
        "batches": batches,
        "server_time": last_server_time,
    }


def _retry_later(db: Session, rows: list[PluginDataOutbox]) -> None:
    now = _now()
    for row in rows:
        row.attempts = int(row.attempts or 0) + 1
        delay = backoff_seconds(row.attempts)
        row.next_retry_at = (now + timedelta(seconds=delay)).replace(tzinfo=None)
        row.last_error = "push failed"
    db.commit()


# ---------------------------------------------------------------- pull


def pull(db: Session, *, max_rounds: int = 10) -> dict[str, Any]:
    """按 server_time 增量拉插件数据，应用到本地 PluginData。"""
    token = _access_token(db)
    if not token:
        return {"ok": False, "reason": "not_logged_in"}

    state = _state(db)
    since_ts = state.last_pull_at
    if since_ts is not None:
        if since_ts.tzinfo is None:
            since_ts = since_ts.replace(tzinfo=timezone.utc)
        # 往回退 60s 补边界；未来游标钳制到 now，避免时钟问题永久漏行
        since_ts = min(since_ts - timedelta(seconds=PULL_SLACK_SECONDS), _now())
    since = _iso(since_ts)

    applied = 0
    deleted = 0
    rounds = 0

    while rounds < max_rounds:
        rounds += 1
        params: dict[str, Any] = {"tables": PLUGIN_WILDCARD, "limit": PULL_LIMIT}
        if since:
            params["since"] = since
        try:
            resp = _get(PULL_PATH, token, params)
        except Exception as exc:  # noqa: BLE001
            logger.info("插件数据 pull 失败：%s", exc)
            return {
                "ok": False,
                "reason": str(exc),
                "applied": applied,
                "deleted": deleted,
            }

        for name, items in (resp.get("tables") or {}).items():
            if not str(name).startswith("plugin:"):
                continue
            # namespace 允许带冒号（如 ext:question），只 split 前两段
            parts = str(name).split(":", 2)
            if len(parts) != 3:
                continue
            plugin_id, namespace = parts[1], parts[2]
            for item in items:
                changed, was_delete = _apply_remote(db, plugin_id, namespace, item)
                if changed and was_delete:
                    deleted += 1
                elif changed:
                    applied += 1

        server_time = resp.get("server_time")
        if server_time:
            since = server_time
            parsed = _parse_dt(server_time)
            state.last_pull_at = parsed
        db.commit()

        if not resp.get("has_more"):
            break

    return {
        "ok": True,
        "applied": applied,
        "deleted": deleted,
        "since": since,
        "rounds": rounds,
    }


def _apply_remote(
    db: Session, plugin_id: str, namespace: str, item: dict
) -> tuple[bool, bool]:
    """服务器一行 → 本地。返回 (是否写入, 是否删除)。"""
    record_id = str(item.get("id") or "")
    if not record_id:
        return False, False
    incoming_ts = _parse_dt(item.get("updated_at"))
    is_delete = bool(item.get("deleted"))

    row = (
        db.query(PluginData)
        .filter_by(plugin_id=plugin_id, namespace=namespace, record_id=record_id)
        .one_or_none()
    )

    if row is not None and incoming_ts is not None and row.updated_at is not None:
        local_ts = row.updated_at
        if local_ts.tzinfo is None:
            local_ts = local_ts.replace(tzinfo=timezone.utc)
        if local_ts > incoming_ts:
            # 本地更新更晚：不覆盖，等下一次 push 把它推上去
            return False, False

    if is_delete:
        if row is None:
            return False, False
        row.deleted = 1
        row.rev = int(row.rev or 0) + 1
        row.updated_at = incoming_ts or _now()
        return True, True

    payload = item.get("payload") or {}
    if row is None:
        row = PluginData(
            plugin_id=plugin_id,
            namespace=namespace,
            record_id=record_id,
            payload=json.dumps(payload, ensure_ascii=False),
            schema_version="",
            rev=1,
            updated_at=incoming_ts or _now(),
            deleted=0,
        )
        db.add(row)
        return True, False

    row.payload = json.dumps(payload, ensure_ascii=False)
    row.rev = int(row.rev or 0) + 1
    row.updated_at = incoming_ts or _now()
    row.deleted = 0
    return True, False


# ---------------------------------------------------------------- 调度


_lock = threading.Lock()
_timer: Optional[threading.Timer] = None


def schedule_push(delay: float = DEBOUNCE_SECONDS) -> None:
    """数据写完后延迟合并推送（3 秒内的多次写只推一次）。"""
    global _timer
    with _lock:
        if _timer is not None and _timer.is_alive():
            return
        _timer = threading.Timer(delay, _run_scheduled_push)
        _timer.daemon = True
        _timer.start()


def _run_scheduled_push() -> None:
    db = SessionLocal()
    try:
        push(db)
    except Exception:  # noqa: BLE001 - 后台线程不能把异常抛出去
        logger.warning("定时推送插件数据失败", exc_info=True)
    finally:
        db.close()


def sync_now(db: Optional[Session] = None) -> dict[str, Any]:
    """推 + 拉一次（手动触发/登录后调用）。"""
    own = db is None
    if own:
        db = SessionLocal()
    try:
        pushed = push(db)
        pulled = pull(db)
        return {"push": pushed, "pull": pulled}
    finally:
        if own:
            db.close()
