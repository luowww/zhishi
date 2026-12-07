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

from ..core.database import SessionLocal, current_user_key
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
# 契约 §1.2：attempts > 12 视为失败但保留（死信：不再自动重试，等新写入重置）
MAX_OUTBOX_ATTEMPTS = 12
# sync_now 一次最多推多少轮（每轮 max_batches 批）
MAX_PUSH_DRAIN_ROUNDS = 50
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


def _delete(path: str, token: str) -> dict:
    url = f"{_base_url()}{path}"
    headers = {"Authorization": f"Bearer {token}"}
    with httpx.Client(timeout=_timeout()) as client:
        resp = client.delete(url, headers=headers)
        resp.raise_for_status()
        return resp.json()


def delete_plugin_data_remote(db: Session, plugin_id: str) -> dict[str, Any]:
    """调用 zhixu ``DELETE /me/plugins/{id}/data`` 删除云端该插件全部数据。

    A1 契约 §3.3；这是「卸载插件 → 连带删除云端数据」的唯一正确入口（P0-1）：
    它按 user+plugin 删服务端**全部**行，不依赖本机拉到过哪些记录。

    返回 ``{"ok": True, "deleted": n}`` 或 ``{"ok": False, "reason": ...}``；
    旧服务端没有该路由时返回 ``reason="unsupported"``（不是 200，不能当成功）。
    """
    token = _access_token(db)
    if not token:
        return {"ok": False, "reason": "not_logged_in"}
    from urllib.parse import quote

    path = f"/api/v1/me/plugins/{quote(str(plugin_id), safe='')}/data"
    try:
        resp = _delete(path, token)
    except httpx.HTTPStatusError as exc:
        status = exc.response.status_code
        if status in (404, 405):
            return {"ok": False, "reason": "unsupported"}
        return {"ok": False, "reason": f"http_{status}"}
    except Exception as exc:  # noqa: BLE001 - 卸载不能因为网络失败而 500
        return {"ok": False, "reason": str(exc)}
    return {"ok": True, "deleted": int(resp.get("deleted") or 0)}


def process_pending_plugin_purges(db: Session) -> dict[str, Any]:
    """重试「云端删除待办」队列（未登录/离线卸载时登记的；P0-1/P1-3）。

    队列行在账号库里，所以只在该账号登录、``_access_token`` 可用时执行。
    """
    from . import data_store

    pending = data_store.list_pending_plugin_purges(db)
    if not pending:
        return {"processed": 0, "processed_ids": [], "remaining": 0}
    processed = 0
    processed_ids: list[str] = []
    for plugin_id in pending:
        result = delete_plugin_data_remote(db, plugin_id)
        if result.get("ok"):
            data_store.finish_plugin_purge(db, plugin_id)
            processed += 1
            processed_ids.append(plugin_id)
        else:
            data_store.record_plugin_purge_failure(
                db, plugin_id, str(result.get("reason") or "unknown")
            )
    remaining = len(data_store.list_pending_plugin_purges(db))
    return {"processed": processed, "processed_ids": processed_ids, "remaining": remaining}


def _enqueue_device_pending_purges(db: Session, account_key: str) -> list[str]:
    """把设备级「已卸载插件」补进本账号的待删队列（未登录时卸载的场景）。

    同一账号只补一次（成功后写进设备标记的 done 列表，不再重复调云端）。
    """
    from . import data_store

    queued: list[str] = []
    try:
        entries = data_store.list_device_plugin_uninstalled()
    except Exception:  # noqa: BLE001 - 标记文件坏了不影响同步
        return queued
    for entry in entries:
        plugin_id = entry.get("plugin_id")
        if not plugin_id or account_key in (entry.get("done") or []):
            continue
        try:
            data_store.enqueue_plugin_purge(db, plugin_id)
            queued.append(plugin_id)
        except Exception:  # noqa: BLE001
            logger.warning("登记云端删除待办失败：%s", plugin_id, exc_info=True)
    return queued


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
    skipped_deletes = 0
    last_server_time = None

    while batches < max_batches:
        batches += 1
        now = _now()
        rows = (
            db.query(PluginDataOutbox)
            .filter(
                PluginDataOutbox.attempts < MAX_OUTBOX_ATTEMPTS,
                or_(
                    PluginDataOutbox.next_retry_at.is_(None),
                    PluginDataOutbox.next_retry_at <= now.replace(tzinfo=None),
                ),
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
            _retry_later(db, rows, str(exc))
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
        skipped_deletes = 0
        for outbox_id, snap in snapshot.items():
            row = current.get(outbox_id)
            if row is None:
                continue
            if (row.created_at, row.payload, row.op) != snap:
                continue
            key = (table_name(row.plugin_id, row.namespace), row.record_id)
            if key in written_keys:
                db.delete(row)
                continue
            if key not in skipped_keys:
                continue
            # P0-1(B)：skipped 的语义是「服务端版本更新（LWW 不采纳）」
            # - upsert：服务器版本更新，pull 会覆盖本地 → 删 outbox 是对的；
            # - delete：用户卸载/删除意图不能被 LWW 否决 → 保留 outbox，并把
            #   client_ts 刷新成 now，下一轮以更新的时间戳强制删除。
            if row.op == "delete":
                row.created_at = _now()
                row.attempts = int(row.attempts or 0) + 1
                row.next_retry_at = None
                row.last_error = "delete skipped by server (will retry with newer ts)"
                skipped_deletes += 1
            else:
                db.delete(row)
        db.commit()

        if len(rows) < limit:
            break

    pending = int(
        db.query(PluginDataOutbox)
        .filter(PluginDataOutbox.attempts < MAX_OUTBOX_ATTEMPTS)
        .count()
        or 0
    )
    return {
        "ok": True,
        "pushed": pushed,
        "conflicts": conflicts,
        "skipped_deletes": skipped_deletes,
        "batches": batches,
        "pending": pending,
        "server_time": last_server_time,
    }


def _retry_later(db: Session, rows: list[PluginDataOutbox], reason: str = "push failed") -> None:
    now = _now()
    for row in rows:
        row.attempts = int(row.attempts or 0) + 1
        if row.attempts >= MAX_OUTBOX_ATTEMPTS:
            # 契约 §1.2：超过重试上限标记失败但保留（不物理删，插件可排查/回灌）；
            # 队列查询会跳过它，避免一行坏数据永久毒住整条队列（P2-3 的兜底）。
            row.next_retry_at = None
            row.last_error = f"{reason}（重试 {row.attempts} 次，已停止自动重试）"[:500]
            logger.warning(
                "插件数据 outbox 行进入死信（%s/%s/%s）：%s",
                row.plugin_id,
                row.namespace,
                row.record_id,
                reason,
            )
            continue
        delay = backoff_seconds(row.attempts)
        row.next_retry_at = (now + timedelta(seconds=delay)).replace(tzinfo=None)
        row.last_error = reason[:500]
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
    skipped_quota = 0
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
                "skipped_quota": skipped_quota,
                "rounds": rounds,
                "mode": mode,
            }

        entries = _collect_plugin_entries(resp)
        round_applied, round_deleted, round_skipped = _apply_remote_batch(db, entries)
        applied += round_applied
        deleted += round_deleted
        skipped_quota += round_skipped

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
        "skipped_quota": skipped_quota,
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


def _apply_remote_batch(
    db: Session, entries: list[tuple[str, str, dict]]
) -> tuple[int, int, int]:
    """批量应用服务器行：先一次查询已有记录，再逐行 LWW 合并。

    单行异常只跳过该行（P3-30 的逐行隔离），不影响整轮；导入同样走 50MB 配额
    （P1-5：多端各自合规、合并后超限会让本地永久写不进去），超限的行跳过并记日志。
    返回 (applied, deleted, skipped_quota)。
    """
    if not entries:
        return 0, 0, 0
    keys = [
        (plugin_id, namespace, str(item.get("id") or ""))
        for plugin_id, namespace, item in entries
        if str(item.get("id") or "")
    ]
    existing = _load_local_rows(db, keys) if keys else {}

    from . import data_store

    sizes: dict[str, int] = {}

    def used_bytes(plugin_id: str) -> int:
        if plugin_id not in sizes:
            try:
                sizes[plugin_id] = data_store._plugin_size(db, plugin_id)
            except Exception:  # noqa: BLE001 - 配额统计失败不阻断同步
                sizes[plugin_id] = 0
        return sizes[plugin_id]

    applied = 0
    deleted = 0
    skipped = 0
    for plugin_id, namespace, item in entries:
        record_id = str(item.get("id") or "")
        if not record_id or not _KEY_RE.match(record_id):
            logger.warning("pull 跳过非法 record_id：%r", record_id)
            continue
        try:
            changed, was_delete, delta, skipped_quota = _merge_remote(
                db,
                plugin_id,
                namespace,
                item,
                existing.get((plugin_id, namespace, record_id)),
                used_bytes=used_bytes(plugin_id),
            )
        except Exception:  # noqa: BLE001 - 单行坏数据不能拖垮整轮
            logger.warning(
                "pull 应用单行失败：%s/%s/%s", plugin_id, namespace, record_id, exc_info=True
            )
            continue
        if skipped_quota:
            skipped += 1
            continue
        if changed:
            sizes[plugin_id] = used_bytes(plugin_id) + delta
        if changed and was_delete:
            deleted += 1
        elif changed:
            applied += 1
    db.commit()
    return applied, deleted, skipped


def _merge_remote(
    db: Session,
    plugin_id: str,
    namespace: str,
    item: dict,
    row: Optional[PluginData],
    *,
    used_bytes: int = 0,
) -> tuple[bool, bool, int, bool]:
    """服务器一行 → 本地。返回 (是否写入, 是否删除, 体积增量, 是否因配额跳过)。"""
    record_id = str(item.get("id") or "")
    incoming_ts = _parse_dt(item.get("updated_at"))
    is_delete = bool(item.get("deleted"))

    if row is not None and incoming_ts is not None and row.updated_at is not None:
        local_ts = row.updated_at
        if local_ts.tzinfo is None:
            local_ts = local_ts.replace(tzinfo=timezone.utc)
        if local_ts > incoming_ts:
            # 本地更新更晚：不覆盖，等下一次 push 把它推上去
            return False, False, 0, False

    if is_delete:
        if row is None:
            return False, False, 0, False
        old_size = 0 if row.deleted else int(row.size_bytes or 0)
        row.deleted = 1
        row.rev = int(row.rev or 0) + 1
        row.updated_at = incoming_ts or _now()
        # 墓碑不需要内容：归零 payload，配额立刻释放（P2-16）
        row.payload = ""
        row.size_bytes = 0
        return True, True, -old_size, False

    payload = item.get("payload")
    if not isinstance(payload, dict):
        logger.warning("pull 跳过非 dict payload：%s/%s/%s", plugin_id, namespace, record_id)
        return False, False, 0, False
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
        return False, False, 0, False
    old_size = 0 if row is None or row.deleted else int(row.size_bytes or 0)
    if used_bytes - old_size + size > _plugin_byte_cap():
        logger.warning(
            "pull 跳过超过本地 50MB 配额的行：%s/%s/%s（已用 %s + 新 %s - 旧 %s）",
            plugin_id,
            namespace,
            record_id,
            used_bytes,
            size,
            old_size,
        )
        return False, False, 0, True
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
        return True, False, size, False

    row.payload = text
    row.size_bytes = size
    row.schema_version = schema_version or row.schema_version or ""
    row.rev = int(row.rev or 0) + 1
    row.updated_at = incoming_ts or _now()
    row.deleted = 0
    return True, False, size - old_size, False


def _plugin_byte_cap() -> int:
    """读 data_store 的配额（测试会 monkeypatch 它，必须运行期取）。"""
    from . import data_store

    return int(getattr(data_store, "MAX_PLUGIN_BYTES", 50 * 1024 * 1024))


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
    global _timer
    # Timer 回调里 _timer 就是「自己」，is_alive() 恒 True；必须先清掉，
    # 否则下面 schedule_push() 100% 被 return（P1-2 的死代码）。
    with _lock:
        _timer = None
    db = SessionLocal()
    try:
        result = push(db)
        # 一次 push 只推 max_batches 批；outbox 还有剩（批量导入 >2000 条）且本轮
        # 有进展就再排一次。要求 pushed>0 避免 0.5s 忙轮询。
        if (
            result.get("ok")
            and int(result.get("pushed") or 0) > 0
            and int(result.get("pending") or 0) > 0
        ):
            schedule_push(0.5)
    except Exception:  # noqa: BLE001 - 后台线程不能把异常抛出去
        logger.warning("定时推送插件数据失败", exc_info=True)
    finally:
        db.close()


def sync_now(db: Optional[Session] = None) -> dict[str, Any]:
    """推 + 拉一次（手动触发/登录后调用）。

    - 先重试「云端删除待办」（卸载插件时未登录/离线留下的，P0-1）；
    - push 在 ``pending>0 && pushed>0`` 时继续 drain（P1-2/P2-5）；
    - pull 按 ``has_more`` 续到空。
    """
    own = db is None
    if own:
        db = SessionLocal()
    try:
        account_key = current_user_key()
        if account_key:
            _enqueue_device_pending_purges(db, account_key)
        purges = process_pending_plugin_purges(db)
        if account_key:
            from . import data_store

            for plugin_id in purges.get("processed_ids") or []:
                data_store.mark_device_purge_done(plugin_id, account_key)
        pushed = push(db)
        pushed_total = dict(pushed)
        drain_rounds = 1
        while (
            pushed_total.get("ok")
            and int(pushed_total.get("pushed") or 0) > 0
            and int(pushed_total.get("pending") or 0) > 0
            and drain_rounds < MAX_PUSH_DRAIN_ROUNDS
        ):
            more_push = push(db)
            if not more_push.get("ok"):
                break
            pushed_total["pushed"] = int(pushed_total.get("pushed") or 0) + int(
                more_push.get("pushed") or 0
            )
            pushed_total["conflicts"] = int(pushed_total.get("conflicts") or 0) + int(
                more_push.get("conflicts") or 0
            )
            pushed_total["pending"] = more_push.get("pending")
            drain_rounds += 1
        pushed_total["drain_rounds"] = drain_rounds

        pulled = pull(db)
        rounds = 1
        while pulled.get("has_more") and rounds < MAX_PULL_ROUNDS_CONTINUATION:
            more = pull(db)
            if not more.get("ok"):
                break
            pulled["applied"] = int(pulled.get("applied") or 0) + int(more.get("applied") or 0)
            pulled["deleted"] = int(pulled.get("deleted") or 0) + int(more.get("deleted") or 0)
            pulled["skipped_quota"] = int(pulled.get("skipped_quota") or 0) + int(
                more.get("skipped_quota") or 0
            )
            pulled["rounds"] = int(pulled.get("rounds") or 0) + int(more.get("rounds") or 0)
            pulled["last_seq"] = more.get("last_seq")
            pulled["has_more"] = more.get("has_more")
            rounds += 1
        return {"push": pushed_total, "pull": pulled, "purges": purges}
    finally:
        if own:
            db.close()
