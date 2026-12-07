"""插件数据的本地存储（A1 契约 F5）。

约束：
- 主键 ``(plugin_id, namespace, record_id)``；本地库按用户分库，所以不存 user_key
- ``namespace`` / ``record_id`` 只允许 ``[A-Za-z0-9_.:-]``，长度 ≤64
- 单条 payload ≤64KB，单插件总量 ≤50MB
- 删除写墓碑（``deleted=1``），同步时作为 delete 事件推出去
- 每次写入都进 ``plugin_data_outbox``（同一条记录只留最新一条）
"""

from __future__ import annotations

import json
import re
import threading
from datetime import datetime, timezone
from typing import Any, Optional

from sqlalchemy.orm import Session

from ..core.errors import AppError
from ..models.plugin import PluginData, PluginDataOutbox

_WRITE_LOCK = threading.RLock()

_KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
MAX_PAYLOAD_BYTES = 64 * 1024
MAX_PLUGIN_BYTES = 50 * 1024 * 1024


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _check_key(value: str, field: str) -> str:
    text = str(value or "").strip()
    if not _KEY_RE.match(text):
        raise AppError(
            f"{field} 不合法：{text or '(空)'}（只允许字母、数字、_ . : -，1~64 位）",
            code="PLUGIN_DATA_INVALID",
        )
    return text


def _encode(payload: Any) -> str:
    if not isinstance(payload, dict):
        raise AppError(
            "payload 必须是 JSON 对象（dict）", code="PLUGIN_DATA_INVALID"
        )
    try:
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise AppError(f"payload 不能序列化为 JSON：{exc}", code="PLUGIN_DATA_INVALID") from exc
    if len(text.encode("utf-8")) > MAX_PAYLOAD_BYTES:
        raise AppError(
            f"单条数据超过 {MAX_PAYLOAD_BYTES // 1024}KB", code="PLUGIN_DATA_TOO_LARGE"
        )
    return text


def _plugin_size(db: Session, plugin_id: str, exclude: tuple[str, str] | None = None) -> int:
    rows = (
        db.query(PluginData.namespace, PluginData.record_id, PluginData.payload)
        .filter(PluginData.plugin_id == plugin_id)
        .all()
    )
    total = 0
    for namespace, record_id, payload in rows:
        if exclude and (namespace, record_id) == exclude:
            continue
        total += len((payload or "").encode("utf-8"))
    return total


def set_record(
    db: Session,
    plugin_id: str,
    namespace: str,
    record_id: str,
    payload: Any,
    *,
    schema_version: Optional[str] = None,
) -> dict[str, Any]:
    with _WRITE_LOCK:
        return _set_record_locked(
            db, plugin_id, namespace, record_id, payload, schema_version=schema_version
        )


def _set_record_locked(
    db: Session,
    plugin_id: str,
    namespace: str,
    record_id: str,
    payload: Any,
    *,
    schema_version: Optional[str] = None,
) -> dict[str, Any]:
    namespace = _check_key(namespace, "namespace")
    record_id = _check_key(record_id, "record_id")
    text = _encode(payload)

    used = _plugin_size(db, plugin_id, exclude=(namespace, record_id))
    if used + len(text.encode("utf-8")) > MAX_PLUGIN_BYTES:
        raise AppError(
            f"插件数据总量超过 {MAX_PLUGIN_BYTES // (1024 * 1024)}MB",
            code="PLUGIN_DATA_TOO_LARGE",
        )

    row = (
        db.query(PluginData)
        .filter_by(plugin_id=plugin_id, namespace=namespace, record_id=record_id)
        .one_or_none()
    )
    if row is None:
        row = PluginData(
            plugin_id=plugin_id,
            namespace=namespace,
            record_id=record_id,
            payload=text,
            schema_version=str(schema_version or ""),
            rev=1,
            updated_at=_now(),
            deleted=0,
        )
        db.add(row)
    else:
        row.payload = text
        row.schema_version = str(schema_version or row.schema_version or "")
        row.rev = int(row.rev or 0) + 1
        row.updated_at = _now()
        row.deleted = 0

    _enqueue(db, plugin_id, namespace, record_id, "upsert", text, row.schema_version, row.rev)
    db.commit()
    _schedule_push()
    return {"record_id": record_id, "rev": row.rev}


def get_record(db: Session, plugin_id: str, namespace: str, record_id: str) -> Optional[dict[str, Any]]:
    namespace = _check_key(namespace, "namespace")
    record_id = _check_key(record_id, "record_id")
    row = (
        db.query(PluginData)
        .filter_by(plugin_id=plugin_id, namespace=namespace, record_id=record_id)
        .one_or_none()
    )
    if row is None or row.deleted:
        return None
    try:
        payload = json.loads(row.payload)
    except ValueError:
        payload = None
    return {
        "record_id": row.record_id,
        "payload": payload,
        "schema_version": row.schema_version,
        "rev": row.rev,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def list_records(
    db: Session,
    plugin_id: str,
    namespace: str,
    *,
    limit: int = 100,
    cursor: Optional[str] = None,
) -> list[dict[str, Any]]:
    namespace = _check_key(namespace, "namespace")
    query = db.query(PluginData).filter(
        PluginData.plugin_id == plugin_id,
        PluginData.namespace == namespace,
        PluginData.deleted == 0,
    )
    if cursor:
        query = query.filter(PluginData.record_id > cursor)
    rows = query.order_by(PluginData.record_id.asc()).limit(max(1, min(int(limit), 500))).all()
    out = []
    for row in rows:
        try:
            payload = json.loads(row.payload)
        except ValueError:
            payload = None
        out.append({"record_id": row.record_id, "payload": payload})
    return out


def delete_record(db: Session, plugin_id: str, namespace: str, record_id: str) -> bool:
    with _WRITE_LOCK:
        return _delete_record_locked(db, plugin_id, namespace, record_id)


def _delete_record_locked(db: Session, plugin_id: str, namespace: str, record_id: str) -> bool:
    namespace = _check_key(namespace, "namespace")
    record_id = _check_key(record_id, "record_id")
    row = (
        db.query(PluginData)
        .filter_by(plugin_id=plugin_id, namespace=namespace, record_id=record_id)
        .one_or_none()
    )
    if row is None or row.deleted:
        return False
    row.deleted = 1
    row.rev = int(row.rev or 0) + 1
    row.updated_at = _now()
    _enqueue(db, plugin_id, namespace, record_id, "delete", None, row.schema_version, row.rev)
    db.commit()
    _schedule_push()
    return True


def clear_plugin(db: Session, plugin_id: str) -> int:
    """删除插件全部数据：写墓碑 + 入删除队列（让其它设备也删掉）。"""
    with _WRITE_LOCK:
        rows = (
            db.query(PluginData)
            .filter(PluginData.plugin_id == plugin_id, PluginData.deleted == 0)
            .all()
        )
        now = _now()
        for row in rows:
            row.deleted = 1
            row.rev = int(row.rev or 0) + 1
            row.updated_at = now
            _enqueue(
                db,
                plugin_id,
                row.namespace,
                row.record_id,
                "delete",
                None,
                row.schema_version,
                row.rev,
            )
        db.commit()
        if rows:
            _schedule_push()
        return len(rows)


def _schedule_push() -> None:
    """写入后延迟合并推送（失败不影响本地写入）。"""
    try:
        from .data_sync import schedule_push

        schedule_push()
    except Exception:  # noqa: BLE001 - 同步是后台能力，不能污染本地写
        pass


def _enqueue(
    db: Session,
    plugin_id: str,
    namespace: str,
    record_id: str,
    op: str,
    payload: Optional[str],
    schema_version: str,
    base_rev: int,
) -> None:
    row = (
        db.query(PluginDataOutbox)
        .filter_by(plugin_id=plugin_id, namespace=namespace, record_id=record_id)
        .one_or_none()
    )
    if row is None:
        db.add(
            PluginDataOutbox(
                plugin_id=plugin_id,
                namespace=namespace,
                record_id=record_id,
                op=op,
                payload=payload,
                schema_version=schema_version or "",
                base_rev=base_rev,
            )
        )
        return
    row.op = op
    row.payload = payload
    row.schema_version = schema_version or ""
    row.base_rev = base_rev
    # 合并必须刷新时间：push 拿 created_at 当 LWW 的 updated_at，
    # 不刷新会让「第一次写入时间」冒充最新编辑时间 → 服务器判旧、丢弃更新。
    row.created_at = _now()
    row.attempts = 0
    row.next_retry_at = None
    row.last_error = None
