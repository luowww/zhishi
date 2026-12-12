"""笔记写侧：本地写完顺带推云端（失败不影响本地）。

读侧已经走云端；写侧如果只写本地，另一台设备就看不到新笔记，所以这里提供
一个 best-effort 的推送，放在 create/update/delete 之后调用。
"""

from __future__ import annotations

import logging
import threading

from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)


def push_note(db: Session, note_id: str, *, deleted: bool = False) -> None:
    """后台直推；可靠的离线重试仍由 note service 已写入的 outbox 负责。"""
    try:
        bind = db.get_bind()
    except Exception:  # noqa: BLE001
        return

    def _run() -> None:
        try:
            from .cloud_import import push_notes
            from .sync import _access_token

            with Session(bind=bind) as fresh:
                token = _access_token(fresh)
                if not token:
                    return
                if deleted:
                    push_notes(fresh, deleted_ids=[note_id], token=token)
                else:
                    push_notes(fresh, note_ids=[note_id], token=token)
        except Exception:  # noqa: BLE001 - outbox 已保留，失败不影响本地保存
            logger.warning("笔记推送云端失败 note=%s", note_id, exc_info=True)

    threading.Thread(target=_run, daemon=True, name=f"zhishi-note-sync-{note_id[:8]}").start()


def update_note_cloud(db: Session, note_id: str, fields: dict) -> dict | None:
    """云端笔记直接改（本地没有副本时用，比如另一台设备刚建的）。

    先读云端当前值，合并本次修改，再按 id 覆盖导入。
    """
    try:
        from datetime import datetime, timezone
        import httpx

        from ..core.config import config
        from . import cloud_read
        from .sync import _access_token

        token = _access_token(db)
        base = (config.zhixu_base_url or "").rstrip("/")
        if not token or not base:
            return None
        current = cloud_read.get_note(db, note_id)
        if current is None:
            return None
        merged = dict(current)
        for key, value in (fields or {}).items():
            if value is not None:
                merged[key] = value
        now_iso = datetime.now(timezone.utc).isoformat()
        payload = {
            "id": note_id,
            "title": merged.get("title") or "",
            "content_md": merged.get("content_md") or "",
            "note_type": merged.get("note_type") or "manual",
            "collection_id": merged.get("collection_id"),
            "document_id": merged.get("document_id"),
            "question_id": merged.get("question_id"),
            "folder": merged.get("folder"),
            "is_draft": bool(merged.get("is_draft", False)),
            "tags": merged.get("tags") or [],
            "page_number": merged.get("page_number"),
            "created_at": merged.get("created_at"),
            "updated_at": now_iso,
        }
        with httpx.Client(timeout=30.0, follow_redirects=True) as client:
            resp = client.post(
                base + "/api/v1/kb/import-notes",
                json={"notes": [payload], "deleted_ids": []},
                headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            )
        if resp.status_code >= 400:
            logger.info("云端笔记更新失败 HTTP %s", resp.status_code)
            return None
        return {**merged, **payload}
    except Exception:  # noqa: BLE001
        logger.warning("云端笔记更新异常 note=%s", note_id, exc_info=True)
        return None
