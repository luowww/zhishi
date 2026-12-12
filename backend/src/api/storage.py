"""资料云存储：上传到云端 blob、下载回本机、暂停/恢复同步。

5GB 配额由云端统一计算；这里只负责单份资料的文件搬运和本地状态。
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..core.config import config
from ..core.database import get_db
from ..core.storage import storage
from ..models import Document
from ..services.sync import _access_token

router = APIRouter(prefix="/api/v1/storage", tags=["storage"])
logger = logging.getLogger(__name__)


class PauseRequest(BaseModel):
    paused: bool


def _prefs_path() -> Path:
    return Path(config.storage_dir).resolve().parent / "cloud_materials.json"


def _load_prefs() -> dict[str, dict[str, Any]]:
    try:
        data = json.loads(_prefs_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_prefs(prefs: dict[str, dict[str, Any]]) -> None:
    path = _prefs_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(prefs, ensure_ascii=False, indent=2), encoding="utf-8")


def _cloud_headers(db: Session) -> tuple[str, dict[str, str]]:
    token = _access_token(db)
    base = (config.zhixu_base_url or "").rstrip("/")
    if not token or not base:
        raise HTTPException(status_code=401, detail="未登录云端账号")
    return base, {"Authorization": f"Bearer {token}"}


def _state(local: bool, cloud: bool, paused: bool) -> str:
    if cloud and paused:
        return "paused"
    if cloud and local:
        return "synced"
    if cloud:
        return "cloud_only"
    return "local"


def _cloud_blob(db: Session, doc_id: str) -> dict[str, Any] | None:
    """查云端是否已有这份资料的文件（跨设备灰云状态）。"""
    try:
        base, headers = _cloud_headers(db)
        with httpx.Client(timeout=8.0) as client:
            resp = client.get(
                base + f"/api/v1/sync/blob/by-document/{doc_id}", headers=headers
            )
        return resp.json() if resp.status_code == 200 else None
    except Exception:  # noqa: BLE001 - 云端不可用不影响本地列表
        return None


def _doc_item(
    doc: Document,
    prefs: dict[str, dict[str, Any]],
    cloud_info: dict[str, Any] | None = None,
) -> dict[str, Any]:
    raw = storage.original_path(doc.id)
    local_size = raw.stat().st_size if raw and raw.is_file() else 0
    saved = prefs.get(doc.id) or {}
    cloud_size = int(cloud_info.get("size") or 0) if cloud_info else 0
    if not cloud_size and saved.get("blob_id"):
        cloud_size = int(saved.get("size") or 0)
    cloud_cached = bool(cloud_info) or bool(saved.get("blob_id"))
    paused = bool(saved.get("paused"))
    return {
        "id": doc.id,
        "name": doc.display_name,
        "file_type": doc.file_type,
        "local_bytes": local_size,
        "cloud_bytes": cloud_size,
        "local_cached": local_size > 0,
        "cloud_cached": cloud_cached,
        "paused": paused,
        "state": _state(local_size > 0, cloud_cached, paused),
    }


@router.get("/items")
def list_items(db: Session = Depends(get_db)):
    prefs = _load_prefs()
    docs = db.execute(select(Document).order_by(Document.updated_at.desc())).scalars().all()
    return {"items": [_doc_item(doc, prefs, _cloud_blob(db, doc.id)) for doc in docs]}


@router.post("/items/{doc_id}/upload")
def upload_item(doc_id: str, db: Session = Depends(get_db)):
    doc = db.get(Document, doc_id)
    if not doc:
        raise HTTPException(status_code=404, detail="资料不存在")
    raw = storage.original_path(doc.id)
    if not raw or not raw.is_file():
        raise HTTPException(status_code=400, detail="本机没有原始文件")
    base, headers = _cloud_headers(db)
    content = raw.read_bytes()
    file_name = doc.display_name or raw.name
    try:
        with httpx.Client(timeout=600.0) as client:
            resp = client.post(
                base + "/api/v1/sync/blob",
                headers=headers,
                data={"document_id": doc.id, "file_name": file_name},
                files={"file": (file_name, content, "application/octet-stream")},
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"云端上传失败：{exc}") from exc
    if resp.status_code >= 400:
        raise HTTPException(status_code=502, detail=f"云端上传失败：HTTP {resp.status_code}")
    payload = resp.json()
    prefs = _load_prefs()
    prefs[doc.id] = {
        "blob_id": payload.get("blob_id"),
        "size": int(payload.get("size") or len(content)),
        "file_name": file_name,
        "paused": False,
    }
    _save_prefs(prefs)
    return {"ok": True, "item": _doc_item(doc, prefs)}


@router.post("/items/{doc_id}/download")
def download_item(doc_id: str, db: Session = Depends(get_db)):
    doc = db.get(Document, doc_id)
    if not doc:
        raise HTTPException(status_code=404, detail="资料不存在")
    prefs = _load_prefs()
    saved = prefs.get(doc.id) or {}
    blob_id = saved.get("blob_id")
    cloud_info = None
    if not blob_id:
        cloud_info = _cloud_blob(db, doc.id)
        blob_id = (cloud_info or {}).get("blob_id")
    if not blob_id:
        raise HTTPException(status_code=404, detail="这份资料还没有上传到云端")
    base, headers = _cloud_headers(db)
    try:
        with httpx.Client(timeout=600.0) as client:
            resp = client.get(base + f"/api/v1/sync/blob/{blob_id}", headers=headers)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"云端下载失败：{exc}") from exc
    if resp.status_code >= 400:
        raise HTTPException(status_code=502, detail=f"云端下载失败：HTTP {resp.status_code}")
    file_name = saved.get("file_name") or (cloud_info or {}).get("file_name") or doc.display_name or "document.pdf"
    storage.save_original(doc.id, file_name, resp.content)
    prefs[doc.id] = {
        **(prefs.get(doc.id) or {}),
        "blob_id": blob_id,
        "size": len(resp.content),
        "file_name": file_name,
    }
    _save_prefs(prefs)
    return {"ok": True, "item": _doc_item(doc, prefs)}


@router.post("/items/{doc_id}/pause")
def pause_item(doc_id: str, body: PauseRequest, db: Session = Depends(get_db)):
    if not db.get(Document, doc_id):
        raise HTTPException(status_code=404, detail="资料不存在")
    prefs = _load_prefs()
    saved = prefs.get(doc_id)
    if not saved or not saved.get("blob_id"):
        raise HTTPException(status_code=400, detail="这份资料还没有上传到云端")
    saved["paused"] = bool(body.paused)
    prefs[doc_id] = saved
    _save_prefs(prefs)
    doc = db.get(Document, doc_id)
    return {"ok": True, "item": _doc_item(doc, prefs)}