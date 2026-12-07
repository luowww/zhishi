"""插件数据同步（A1 F6）：本地 outbox → zhixu ``/sync/push``，增量 pull 回本地。

设计：
- 表名映射 ``plugin:<plugin_id>:<namespace>``，复用 zhixu 现有 ``client_snapshots``
  （服务端已按 ``plugin:*`` 放行，见 zhixu ``app/services/sync_service.py``）
- **游标用服务端单调 seq（契约 §3.2），不用时间戳**：服务端返回 ``next_seq``
  时客户端存 ``plugin_data_sync_state.last_pull_seq``；服务端还是旧版本、响应里
  没有 ``next_seq`` 时自动回退到旧的 ``server_time`` 时间游标（含 60s 回看），
  保证客户端先升级也能用。
- 与业务同步一样「离线优先」：发不出去不报错，退避重试
- LWW：服务端返回 conflicts 说明服务器版本更新，客户端以服务器为准
"""

from __future__ import annotations

import json
import logging
import re
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

import httpx
from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from ..core.database import SessionLocal
from ..models.plugin import PluginData, PluginDataOutbox, PluginDataSyncState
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
# 旧服务端时间游标往回退 60s：server_ts 游标边界上同时刻的行可能被跳过，
# 重拉一小段靠 LWW 幂等应用（业务同步同样这么做）。seq 游标不需要 slack。
PULL_SLACK_SECONDS = 60
MAX_PUSH_BATCHES = 10
# 一次 sync_now 最多续拉多少轮（防止服务端异常时死循环；每轮 500 行）
MAX_PULL_ROUNDS_CONTINUATION = 100
MAX_PAYLOAD_BYTES = 64 * 1024
_PLUGIN_ID_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
_KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")

# 本地表可能缺失（升级前建的库由 init_db 补表；这里再兜一层，测试/极端场景安全）
_seq_state_ready = False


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
    """业务同步的 ``sync_state`` 行：只在旧服务端时间游标回退时使用。"""
    row = db.get(SyncState, STATE_TABLE)
    if row is None:
        row = SyncState(table_name=STATE_TABLE)
        db.add(row)
        db.commit()
    return row


def _seq_state(db: Session) -> PluginDataSyncState:
    """插件数据的 seq 游标行（独立表，见 models/plugin.py）。"""
    global _seq_state_ready
    if not _seq_state_ready:
        try:
            PluginDataSyncState.__table__.create(bind=db.get_bind(), checkfirst=True)
        except Exception:  # noqa: BLE001 - 建表失败时下面 get 会报错，交给调用方兜底
            logger.warning("无法确认 plugin_data_sync_state 表存在", exc_info=True)
        _seq_state_ready = True
    row = db.get(PluginDataSyncState, "plugin_data")
    if row is None:
        row = PluginDataSyncState(key="plugin_data")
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
    - body 带 ``schema_version`` / ``base_rev``（P2-20 / P2-22）：服务端会存下来，
      重试同一条（同 device + 同 client_ts + 同 base_rev）按幂等键直接成功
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
                    "schema_version": row.schema_version or "",
                    "base_rev": int(row.base_rev or 0),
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

    pending = int(db.query(PluginDataOutbox).count() or 0)
    return {
        "ok": True,
        "pushed": pushed,
        "conflicts": conflicts,
        "batches": batches,
        "pending": pending,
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
    """增量拉插件数据，应用到本地 PluginData。

    游标优先用服务端 ``next_seq``（契约 §3.2）；老服务端没有该字段时自动回退到
    原来的 ``server_time`` 时间游标。两种模式都只处理 ``plugin:*`` 表。
    """
    token = _access_token(db)
    if not token:
        return {"ok": False, "reason": "not_logged_in"}

    state = _state(db)
    seq_state = _seq_state(db)
    since_ts = state.last_pull_at
    legacy_since: Optional[str] = None
    if since_ts is not None:
        if since_ts.tzinfo is None:
            since_ts = since_ts.replace(tzinfo=timezone.utc)
        # 往回退 60s 补边界；未来游标钳制到 now，避免时钟问题永久漏行
        since_ts = min(since_ts - timedelta(seconds=PULL_SLACK_SECONDS), _now())
        legacy_since = _iso(since_ts)

    since_seq = int(seq_state.last_pull_seq or 0)
    applied = 0
    deleted = 0
    rounds = 0
    has_more = False
    mode = "seq"
    last_server_time = None
    last_seq: Optional[int] = seq_state.last_pull_seq

    while rounds < max_rounds:
        rounds += 1
        params: dict[str, Any] = {
            "tables": PLUGIN_WILDCARD,
            "limit": PULL_LIMIT,
            # 新服务端优先 seq；老服务端忽略未知参数，继续用 since 时间游标
            "since_seq": since_seq,
        }
        if legacy_since:
            params["since"] = legacy_since
        try:
            resp = _get(PULL_PATH, token, params)
        except Exception as exc:  # noqa: BLE001
            logger.info("插件数据 pull 失败：%s", exc)
            return {
                "ok": False,
                "reason": str(exc),
                "applied": applied,
                "deleted": deleted,
                "rounds": rounds,
                "mode": mode,
            }

        entries = _collect_plugin_entries(resp)
        round_applied, round_deleted = _apply_remote_batch(db, entries)
        applied += round_applied
        deleted += round_deleted

        next_seq_raw = resp.get("next_seq")
        if next_seq_raw is not None:
            # ── 新服务端：单调 seq 游标 ──
            last_server_time = resp.get("server_time")
            try:
                next_seq = int(next_seq_raw)
            except (TypeError, ValueError):
                next_seq = since_seq + max(1, len(entries))
            if next_seq <= since_seq and resp.get("has_more"):
                # 服务端游标没前进：不能原地死循环，交给下一次 pull
                logger.warning("插件 pull 的 next_seq 没有前进：%s", next_seq_raw)
                has_more = True
                break
            since_seq = max(next_seq, since_seq)
            seq_state.last_pull_seq = since_seq
            last_seq = since_seq
            mode = "seq"
            db.commit()
            has_more = bool(resp.get("has_more"))
            if not has_more:
                break
        else:
            # ── 老服务端：时间游标（行为与升级前一致）──
            mode = "time"
            server_time = resp.get("server_time")
            if server_time:
                parsed = _parse_dt(server_time)
                state.last_pull_at = parsed
                legacy_since = server_time
                last_server_time = server_time
            db.commit()
            has_more = bool(resp.get("has_more"))
            if not has_more or not server_time:
                break

    # 拉取也是"定期发生"的时机：顺手做 30 天墓碑惰性清理（不常驻线程）
    _lazy_purge_tombstones(db)

    result: dict[str, Any] = {
        "ok": True,
        "applied": applied,
        "deleted": deleted,
        "rounds": rounds,
        "mode": mode,
        "has_more": has_more,
        "last_seq": last_seq,
    }
    if mode == "seq":
        result["since"] = last_server_time
    else:
        result["since"] = legacy_since
    return result


def _collect_plugin_entries(resp: dict) -> list[tuple[str, str, dict]]:
    """把 pull 响应里的 ``plugin:*`` 表摊平成 (plugin_id, namespace, item)。"""
    entries: list[tuple[str, str, dict]] = []
    for name, items in (resp.get("tables") or {}).items():
        name = str(name)
        if not name.startswith("plugin:"):
            continue
        # namespace 允许带冒号（如 ext:question），只 split 前两段
        parts = name.split(":", 2)
        if len(parts) != 3:
            logger.warning("pull 收到无法解析的插件表名：%s", name)
            continue
        plugin_id, namespace = parts[1], parts[2]
        if not _PLUGIN_ID_RE.match(plugin_id) or not _KEY_RE.match(namespace):
            logger.warning("pull 收到非法插件表名：%s", name)
            continue
        for item in items or []:
            if isinstance(item, dict):
                entries.append((plugin_id, namespace, item))
    return entries


def _load_local_rows(
    db: Session, keys: list[tuple[str, str, str]]
) -> dict[tuple[str, str, str], PluginData]:
    """一次查出本批涉及的本地行（分块 OR，避免 N+1 和 SQLite 变量数上限）。"""
    existing: dict[tuple[str, str, str], PluginData] = {}
    chunk_size = 100
    for start in range(0, len(keys), chunk_size):
        chunk = keys[start : start + chunk_size]
        conditions = [
            and_(
                PluginData.plugin_id == plugin_id,
                PluginData.namespace == namespace,
                PluginData.record_id == record_id,
            )
            for plugin_id, namespace, record_id in chunk
        ]
        if not conditions:
            continue
        rows = db.query(PluginData).filter(or_(*conditions)).all()
        for row in rows:
            existing[(row.plugin_id, row.namespace, row.record_id)] = row
    return existing


def _apply_remote_batch(db: Session, entries: list[tuple[str, str, dict]]) -> tuple[int, int]:
    """批量应用服务器行：先一次查询已有记录，再逐行 LWW 合并。

    单行异常只跳过该行（P3-30 的逐行隔离），不影响整轮；墓碑归零 payload
    并刷新 size_bytes，保证配额统计准确。
    """
    if not entries:
        return 0, 0
    keys = [
        (plugin_id, namespace, str(item.get("id") or ""))
        for plugin_id, namespace, item in entries
        if str(item.get("id") or "")
    ]
    existing = _load_local_rows(db, keys) if keys else {}

    applied = 0
    deleted = 0
    for plugin_id, namespace, item in entries:
        record_id = str(item.get("id") or "")
        if not record_id or not _KEY_RE.match(record_id):
            logger.warning("pull 跳过非法 record_id：%r", record_id)
            continue
        try:
            changed, was_delete = _merge_remote(
                db, plugin_id, namespace, item, existing.get((plugin_id, namespace, record_id))
            )
        except Exception:  # noqa: BLE001 - 单行坏数据不能拖垮整轮
            logger.warning(
                "pull 应用单行失败：%s/%s/%s", plugin_id, namespace, record_id, exc_info=True
            )
            continue
        if changed and was_delete:
            deleted += 1
        elif changed:
            applied += 1
    db.commit()
    return applied, deleted


def _merge_remote(
    db: Session,
    plugin_id: str,
    namespace: str,
    item: dict,
    row: Optional[PluginData],
) -> tuple[bool, bool]:
    """服务器一行 → 本地。返回 (是否写入, 是否删除)。"""
    record_id = str(item.get("id") or "")
    incoming_ts = _parse_dt(item.get("updated_at"))
    is_delete = bool(item.get("deleted"))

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
        # 墓碑不需要内容：归零 payload，配额立刻释放（P2-16）
        row.payload = ""
        row.size_bytes = 0
        return True, True

    payload = item.get("payload")
    if not isinstance(payload, dict):
        logger.warning("pull 跳过非 dict payload：%s/%s/%s", plugin_id, namespace, record_id)
        return False, False
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    size = len(text.encode("utf-8"))
    if size > MAX_PAYLOAD_BYTES:
        logger.warning(
            "pull 跳过超过 64KB 的行：%s/%s/%s（%s 字节）",
            plugin_id,
            namespace,
            record_id,
            size,
        )
        return False, False
    schema_version = str(item.get("schema_version") or "")

    if row is None:
        row = PluginData(
            plugin_id=plugin_id,
            namespace=namespace,
            record_id=record_id,
            payload=text,
            size_bytes=size,
            schema_version=schema_version,
            rev=1,
            updated_at=incoming_ts or _now(),
            deleted=0,
        )
        db.add(row)
        return True, False

    row.payload = text
    row.size_bytes = size
    row.schema_version = schema_version or row.schema_version or ""
    row.rev = int(row.rev or 0) + 1
    row.updated_at = incoming_ts or _now()
    row.deleted = 0
    return True, False


def _lazy_purge_tombstones(db: Session) -> None:
    try:
        from . import data_store

        data_store._maybe_purge_tombstones(db)
    except Exception:  # noqa: BLE001 - 清理失败不能影响同步
        logger.warning("pull 后清理墓碑失败", exc_info=True)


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
        result = push(db)
        # 一次 push 只推 max_batches 批；outbox 还有剩（批量导入 >2000 条）
        # 就自己再排一次，不然用户不操作数据永远上不去（P1-5 续推）。
        if result.get("ok") and int(result.get("pending") or 0) > 0:
            schedule_push(0.5)
    except Exception:  # noqa: BLE001 - 后台线程不能把异常抛出去
        logger.warning("定时推送插件数据失败", exc_info=True)
    finally:
        db.close()


def sync_now(db: Optional[Session] = None) -> dict[str, Any]:
    """推 + 拉一次（手动触发/登录后调用）；拉取按 ``has_more`` 续到空。"""
    own = db is None
    if own:
        db = SessionLocal()
    try:
        pushed = push(db)
        pulled = pull(db)
        rounds = 1
        while pulled.get("has_more") and rounds < MAX_PULL_ROUNDS_CONTINUATION:
            more = pull(db)
            if not more.get("ok"):
                break
            pulled["applied"] = int(pulled.get("applied") or 0) + int(more.get("applied") or 0)
            pulled["deleted"] = int(pulled.get("deleted") or 0) + int(more.get("deleted") or 0)
            pulled["rounds"] = int(pulled.get("rounds") or 0) + int(more.get("rounds") or 0)
            pulled["last_seq"] = more.get("last_seq")
            pulled["has_more"] = more.get("has_more")
            rounds += 1
        return {"push": pushed, "pull": pulled}
    finally:
        if own:
            db.close()
