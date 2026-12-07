"""插件数据的本地存储（A1 契约 F5）。

约束：
- 主键 ``(plugin_id, namespace, record_id)``；本地库按用户分库，所以不存 user_key
- ``namespace`` / ``record_id`` 只允许 ``[A-Za-z0-9_.:-]``，长度 ≤64
- 单条 payload ≤64KB，单插件总量 ≤50MB
- 删除写墓碑（``deleted=1``），同步时作为 delete 事件推出去；墓碑保留 30 天后
  物理删除（契约 §2，靠写/拉路径上的惰性清理，无需额外定时线程）
- 每次写入都进 ``plugin_data_outbox``（同一条记录只留最新一条）

配额不变量（P2-15）：``PluginData.size_bytes`` 是 payload 的 UTF-8 字节数，
写路径只对 ``(plugin_id, size_bytes)`` 索引做 SUM，不再把整插件 payload 拉进
内存；旧库第一次写某个插件时按插件惰性回填一次 size_bytes。墓碑把 payload
和 size_bytes 一起归零（删掉的数据立刻腾出配额，P2-16）。
"""

from __future__ import annotations

import logging
import json
import os
import re
import shutil
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

from sqlalchemy import func
from sqlalchemy.orm import Session

from ..core.errors import AppError
from ..models.plugin import PluginData, PluginDataOutbox

logger = logging.getLogger(__name__)

_WRITE_LOCK = threading.RLock()

_KEY_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
# 插件 id：与安装白名单 external._ID_RE 一致（允许首字符 _ / -，避免合法插件
# 能装却写不了数据：P2-11）
_PLUGIN_ID_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
MAX_PAYLOAD_BYTES = 64 * 1024
MAX_PLUGIN_BYTES = 50 * 1024 * 1024

# 契约 §2：墓碑保留 30 天后物理删除
TOMBSTONE_TTL_DAYS = 30
# 惰性清理节流：写/拉路径上最多每小时扫一次墓碑，不引入常驻线程
_PURGE_INTERVAL_SECONDS = 3600
_purge_lock = threading.Lock()
_last_purge_monotonic = 0.0

# data_dir 迁移加锁：两个线程/两次访问同时迁移时不能互相踩（P1-4）
_MIGRATION_LOCK = threading.Lock()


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


def _check_plugin_id(plugin_id: str) -> str:
    text = str(plugin_id or "").strip()
    if not _PLUGIN_ID_RE.match(text):
        raise AppError(f"插件 id 不合法：{text or '(空)'}", code="PLUGIN_DATA_INVALID")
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


def _size_of(text: Optional[str]) -> int:
    return len((text or "").encode("utf-8"))


def _to_naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _backfill_size_bytes(db: Session, plugin_id: str, *, batch: int = 2000) -> int:
    """旧库（没有 size_bytes 列）第一次写某插件时按行回填，不把 payload 拉进 Python。

    ``size_bytes == 0`` 且 payload 非空 = 升级前写入的行（墓碑 payload 已被归零，
    不会命中）。SQLite 用 ``length(CAST(payload AS BLOB))``（字节数）一条 SQL 回填；
    其它方言退回分批 Python 计算（本项目的本地库是 SQLite）。
    """
    bind = db.get_bind()
    if bind is not None and bind.dialect.name == "sqlite":
        from sqlalchemy import LargeBinary, cast, func

        updated = (
            db.query(PluginData)
            .filter(
                PluginData.plugin_id == plugin_id,
                PluginData.size_bytes == 0,
                PluginData.payload != "",
                # 升级前的老墓碑 payload 可能还没归零：不回填墓碑（P2-7）
                PluginData.deleted == 0,
            )
            .update(
                {
                    PluginData.size_bytes: func.length(
                        cast(PluginData.payload, LargeBinary)
                    )
                },
                synchronize_session=False,
            )
        )
        db.flush()
        return int(updated or 0)

    total = 0
    while True:
        rows = (
            db.query(PluginData)
            .filter(
                PluginData.plugin_id == plugin_id,
                PluginData.size_bytes == 0,
                PluginData.payload != "",
                PluginData.deleted == 0,
            )
            .limit(batch)
            .all()
        )
        if not rows:
            break
        for row in rows:
            row.size_bytes = _size_of(row.payload)
        total += len(rows)
        db.flush()
        if len(rows) < batch:
            break
    return total


def _plugin_size(db: Session, plugin_id: str) -> int:
    """插件已用字节数（只算活数据，墓碑 payload 已归零；走覆盖索引）。"""
    backfilled = _backfill_size_bytes(db, plugin_id)
    if backfilled:
        # 回填用 SQL 直接改库，identity map 里的旧对象要重新读，否则下面
        # 覆盖写减旧体积时会用到过期的 size_bytes。
        db.expire_all()
    total = (
        db.query(func.coalesce(func.sum(PluginData.size_bytes), 0))
        .filter(PluginData.plugin_id == plugin_id, PluginData.deleted == 0)
        .scalar()
    )
    return int(total or 0)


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
    plugin_id = _check_plugin_id(plugin_id)
    namespace = _check_key(namespace, "namespace")
    record_id = _check_key(record_id, "record_id")
    text = _encode(payload)
    new_size = _size_of(text)

    row = (
        db.query(PluginData)
        .filter_by(plugin_id=plugin_id, namespace=namespace, record_id=record_id)
        .one_or_none()
    )
    used = _plugin_size(db, plugin_id)
    if row is not None and not row.deleted:
        # 覆盖写不算新增：先减掉这条记录的旧体积。
        used -= int(row.size_bytes or 0)
    if used + new_size > MAX_PLUGIN_BYTES:
        raise AppError(
            f"插件数据总量超过 {MAX_PLUGIN_BYTES // (1024 * 1024)}MB",
            code="PLUGIN_DATA_TOO_LARGE",
        )

    if row is None:
        row = PluginData(
            plugin_id=plugin_id,
            namespace=namespace,
            record_id=record_id,
            payload=text,
            size_bytes=new_size,
            schema_version=str(schema_version or ""),
            rev=1,
            updated_at=_now(),
            deleted=0,
        )
        db.add(row)
    else:
        row.payload = text
        row.size_bytes = new_size
        row.schema_version = str(schema_version or row.schema_version or "")
        row.rev = int(row.rev or 0) + 1
        row.updated_at = _now()
        row.deleted = 0

    _enqueue(db, plugin_id, namespace, record_id, "upsert", text, row.schema_version, row.rev)
    db.commit()
    _schedule_push()
    _maybe_purge_tombstones(db)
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
    try:
        safe_limit = max(1, min(int(limit), 500))
    except (TypeError, ValueError):
        # 插件传 None / 非数字按默认值处理，不把 500 抛给插件（P3-30）
        safe_limit = 100
    query = db.query(PluginData).filter(
        PluginData.plugin_id == plugin_id,
        PluginData.namespace == namespace,
        PluginData.deleted == 0,
    )
    if cursor:
        query = query.filter(PluginData.record_id > cursor)
    rows = query.order_by(PluginData.record_id.asc()).limit(safe_limit).all()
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
    plugin_id = _check_plugin_id(plugin_id)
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
    # 墓碑不需要 payload：立刻归零，删掉的数据马上腾出配额（P2-16）
    row.payload = ""
    row.size_bytes = 0
    _enqueue(db, plugin_id, namespace, record_id, "delete", None, row.schema_version, row.rev)
    db.commit()
    _schedule_push()
    _maybe_purge_tombstones(db)
    return True


def clear_plugin(db: Session, plugin_id: str) -> int:
    """删除插件全部数据：写墓碑 + 入删除队列（让其它设备/云端也删掉）。"""
    plugin_id = _check_plugin_id(plugin_id)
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
            # 墓碑归零 payload/体积：sync 只推 delete 事件，不需要再传内容
            row.payload = ""
            row.size_bytes = 0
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


def purge_plugin(db: Session, plugin_id: str, *, keep_outbox: bool = False) -> dict[str, int]:
    """物理删除某插件的本地数据（卸载用；墓碑已在 :func:`clear_plugin` 写过）。

    ``keep_outbox=True`` 时保留 outbox 里的 delete 事件：卸载时若云端删除没推成功，
    这些事件会在后续 drain 时继续把删除推到云端（不会把数据留给重装后的自己）。
    """
    plugin_id = _check_plugin_id(plugin_id)
    with _WRITE_LOCK:
        records = (
            db.query(PluginData)
            .filter(PluginData.plugin_id == plugin_id)
            .delete(synchronize_session=False)
        )
        outbox = 0
        if not keep_outbox:
            outbox = (
                db.query(PluginDataOutbox)
                .filter(PluginDataOutbox.plugin_id == plugin_id)
                .delete(synchronize_session=False)
            )
        db.commit()
    return {"records": int(records or 0), "outbox": int(outbox or 0)}


def purge_tombstones(
    db: Session, *, ttl_days: int = TOMBSTONE_TTL_DAYS, plugin_id: Optional[str] = None
) -> int:
    """物理删除超过 ``ttl_days`` 的墓碑（契约 §2：墓碑保留 30 天）。

    删除事件仍在 outbox 里的不受影响；下次 pull 也不会把墓碑复活（服务端还留着
    墓碑，本地没有行时 ``_apply_remote`` 直接跳过删除事件）。
    """
    cutoff = _to_naive_utc(_now() - timedelta(days=int(ttl_days)))
    query = db.query(PluginData).filter(
        PluginData.deleted == 1, PluginData.updated_at < cutoff
    )
    if plugin_id:
        query = query.filter(PluginData.plugin_id == plugin_id)
    count = query.delete(synchronize_session=False)
    db.commit()
    if count:
        logger.info("清理插件墓碑 %s 条（保留 %s 天）", count, ttl_days)
    return int(count or 0)


def _maybe_purge_tombstones(db: Session) -> int:
    """写/拉路径上的惰性墓碑清理：进程内最多每小时一次。"""
    global _last_purge_monotonic
    now_mono = time.monotonic()
    if now_mono - _last_purge_monotonic < _PURGE_INTERVAL_SECONDS:
        return 0
    with _purge_lock:
        if time.monotonic() - _last_purge_monotonic < _PURGE_INTERVAL_SECONDS:
            return 0
        try:
            count = purge_tombstones(db)
        except Exception:  # noqa: BLE001 - 清理失败不能影响本地读写
            logger.warning("惰性清理插件墓碑失败", exc_info=True)
            count = 0
        _last_purge_monotonic = time.monotonic()
        return count


def reset_lazy_purge_clock() -> None:
    """测试用：重置惰性清理节流。

    不能只置 0：`time.monotonic()` 是开机秒数，机器开机不足 1 小时时
    `现在 - 0` 仍小于节流间隔，测试会随环境偶发失败。
    """
    global _last_purge_monotonic
    _last_purge_monotonic = -1e9


def migrate_device_plugin_data_dirs(plugin_id: str) -> dict[str, Any]:
    """把设备级 ``plugins/<id>/data`` 迁移到当前用户 storage（P2-21，幂等）。

    背景：未登录/启动预加载阶段 ``api.data_dir`` 指向设备级
    ``<device_storage>/plugins/<id>/data``；登录后按用户级
    ``<user_storage>/plugins/<id>/data``。旧版本插件写在设备级目录的数据在
    升级后按用户级路径读不到（看起来"数据丢了"）。

    语义：
    - 只在已登录时迁移（未登录的 data_dir 本来就是设备级，没有"用户级"目标）；
    - 目标目录优先：目标已有同名文件时保留目标、跳过该文件（不覆盖新旧任一版本）；
    - 幂等：设备级目录不存在/为空时返回 moved=0；
    - **单个文件搬移失败只记日志继续**（P1-4：插件持有文件句柄/权限问题时
      ``shutil.move`` 会抛错，绝不能从 ``api.data_dir`` 属性冒泡成插件 API 500）；
    - 进程内加锁：并发访问/多线程同时迁移不会互相踩（TOCTOU）；
    - 多账号：设备级目录无归属，谁先登录访问就迁给谁（先到先得），其它账号得到
      各自独立的用户级目录；文档需注明**插件不得缓存 ``api.data_dir`` 的 Path**。
    - 迁移完删掉空的设备级 data 目录（插件代码目录不动）。

    返回 ``{"moved": n, "skipped": [names], "errors": [names],
    "source": str|None, "target": str|None}``。
    调用点：``PluginAPI.data_dir`` 访问时调用（api.py，P3 负责人接线）。
    """
    plugin_id = _check_plugin_id(plugin_id)
    from ..core.config import config
    from ..core.database import current_user_key

    key = current_user_key()
    empty = {"moved": 0, "skipped": [], "errors": [], "source": None, "target": None}
    if not key:
        return empty

    source = Path(config.device_storage_dir) / "plugins" / plugin_id / "data"
    target = Path(config.user_storage_dir(key)) / "plugins" / plugin_id / "data"
    if not source.is_dir():
        return {"moved": 0, "skipped": [], "errors": [], "source": str(source), "target": str(target)}

    moved = 0
    skipped: list[str] = []
    errors: list[str] = []
    with _MIGRATION_LOCK:
        # 加锁后重查，避免两个线程同时看到 source 存在
        if not source.is_dir():
            return {"moved": 0, "skipped": [], "errors": [], "source": str(source), "target": str(target)}
        try:
            target.mkdir(parents=True, exist_ok=True)
        except OSError:
            logger.warning("插件 %s 用户级 data 目录创建失败", plugin_id, exc_info=True)
            return {
                "moved": 0,
                "skipped": [],
                "errors": [str(target)],
                "source": str(source),
                "target": str(target),
            }
        try:
            children = sorted(source.iterdir(), key=lambda p: p.name)
        except OSError:
            children = []
        for child in children:
            dest = target / child.name
            if dest.exists():
                skipped.append(child.name)
                continue
            try:
                shutil.move(str(child), str(dest))
                moved += 1
            except OSError:
                # 文件被占用/跨盘失败：保留源文件，下次访问再试，不冒泡
                errors.append(child.name)
                logger.warning(
                    "插件 %s 迁移文件 %s 失败（保留原文件稍后重试）",
                    plugin_id,
                    child.name,
                    exc_info=True,
                )
        try:
            source.rmdir()  # 只有搬空了才删得掉；有 skipped/errors 就留着
        except OSError:
            pass
    if moved or skipped or errors:
        logger.info(
            "插件 %s 设备级数据目录迁移：moved=%s skipped=%s errors=%s",
            plugin_id,
            moved,
            skipped,
            errors,
        )
    return {
        "moved": moved,
        "skipped": skipped,
        "errors": errors,
        "source": str(source),
        "target": str(target),
    }


# ---------------------------------------------------------------- 云端删除待重试队列


def _ensure_pending_purge_table(db: Session) -> None:
    """旧库/账号库可能还没这张表（init_db 建过；跨账号直连引擎时兜底建）。"""
    from ..models.plugin import PluginPendingPurge

    try:
        PluginPendingPurge.__table__.create(bind=db.get_bind(), checkfirst=True)
    except Exception:  # noqa: BLE001 - 建表失败时后面的写入会报错，交由调用方处理
        pass


def enqueue_plugin_purge(db: Session, plugin_id: str) -> None:
    """登记「该插件云端数据待删除」，下次登录 sync_now 时用本账号 token 重试。"""
    from ..models.plugin import PluginPendingPurge

    plugin_id = _check_plugin_id(plugin_id)
    _ensure_pending_purge_table(db)
    row = db.get(PluginPendingPurge, plugin_id)
    if row is None:
        db.add(PluginPendingPurge(plugin_id=plugin_id))
    db.commit()


def clear_plugin_purge(db: Session, plugin_id: str) -> None:
    """插件重新安装时清掉待删队列（否则下次登录会误删新数据）。"""
    from ..models.plugin import PluginPendingPurge

    _ensure_pending_purge_table(db)
    db.query(PluginPendingPurge).filter(
        PluginPendingPurge.plugin_id == plugin_id
    ).delete(synchronize_session=False)
    db.commit()


def list_pending_plugin_purges(db: Session) -> list[str]:
    from ..models.plugin import PluginPendingPurge

    _ensure_pending_purge_table(db)
    rows = db.query(PluginPendingPurge.plugin_id).order_by(
        PluginPendingPurge.created_at.asc()
    ).all()
    return [row[0] for row in rows]


def record_plugin_purge_failure(db: Session, plugin_id: str, error: str) -> None:
    from ..models.plugin import PluginPendingPurge

    row = db.get(PluginPendingPurge, plugin_id)
    if row is None:
        return
    row.attempts = int(row.attempts or 0) + 1
    row.last_error = str(error)[:500]
    db.commit()


def finish_plugin_purge(db: Session, plugin_id: str) -> None:
    from ..models.plugin import PluginPendingPurge

    row = db.get(PluginPendingPurge, plugin_id)
    if row is not None:
        db.delete(row)
        db.commit()


# -------------------------------------------------- 设备级「已卸载待删云端」标记
#
# 卸载是设备级操作，但云端删除要按账号 token 调；未登录/离线时无法立刻删。
# 设备级标记文件 `<device_storage>/plugins/.pending_purge.json` 记录被卸载的插件，
# 每个账号下次登录 sync_now 时补一次 DELETE（成功后把该账号记入 done，不再重复）；
# 重新安装插件时清掉标记。文件放在 plugins/ 下、插件目录之外，卸载删目录不会丢。

_PENDING_LOCK = threading.Lock()


def _device_pending_purge_path() -> Path:
    from ..core.config import config

    return Path(config.device_storage_dir) / "plugins" / ".pending_purge.json"


def _read_device_pending_purges() -> dict[str, dict]:
    path = _device_pending_purge_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_device_pending_purges(data: dict[str, dict]) -> None:
    path = _device_pending_purge_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        logger.warning("写设备级待删云端标记失败", exc_info=True)


def mark_device_plugin_uninstalled(plugin_id: str) -> None:
    plugin_id = _check_plugin_id(plugin_id)
    with _PENDING_LOCK:
        data = _read_device_pending_purges()
        entry = data.get(plugin_id)
        if entry is None:
            data[plugin_id] = {"created_at": _now().isoformat(), "done": []}
        _write_device_pending_purges(data)


def list_device_plugin_uninstalled() -> list[dict]:
    with _PENDING_LOCK:
        data = _read_device_pending_purges()
    out = []
    for plugin_id, entry in data.items():
        if not isinstance(entry, dict):
            entry = {}
        out.append(
            {
                "plugin_id": plugin_id,
                "done": list(entry.get("done") or []),
                "created_at": entry.get("created_at"),
            }
        )
    return out


def mark_device_purge_done(plugin_id: str, account_key: str) -> None:
    with _PENDING_LOCK:
        data = _read_device_pending_purges()
        entry = data.get(plugin_id)
        if not isinstance(entry, dict):
            entry = {"created_at": _now().isoformat(), "done": []}
        done = list(entry.get("done") or [])
        if account_key not in done:
            done.append(account_key)
        entry["done"] = done
        data[plugin_id] = entry
        _write_device_pending_purges(data)


def clear_device_plugin_uninstalled(plugin_id: str) -> None:
    """插件重新安装时清掉设备级待删标记（否则会误删新数据）。"""
    with _PENDING_LOCK:
        data = _read_device_pending_purges()
        if plugin_id in data:
            data.pop(plugin_id, None)
            _write_device_pending_purges(data)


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
