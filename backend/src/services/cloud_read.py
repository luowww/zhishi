"""云端读取（读侧切远端）。

知拾把解析结果上传 zhixu 之后，**读**就走远端：本机只保留缓存。
这里把 zhixu 的返回映射成知拾原有的响应结构，前端一行都不用改。
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Any, Optional

import httpx
from sqlalchemy.orm import Session

from ..core.config import config

logger = logging.getLogger(__name__)

_TIMEOUT = 30.0
KB = "/api/v1/kb"


def _mark_revoked(db: Session, reason: str) -> None:
    """401/403：账号被踢下线，写标记让界面提示重新登录。"""
    try:
        from .zhixu_auth import mark_revoked

        mark_revoked(db, reason=reason)
    except Exception:  # noqa: BLE001 - 标记失败不影响读路径
        logger.warning("标记账号失效失败", exc_info=True)


def _token(db: Session) -> str | None:
    try:
        from .sync import _access_token

        return _access_token(db)
    except Exception:  # noqa: BLE001
        return None


def _get(db: Session, path: str, params: dict[str, Any] | None = None) -> Any | None:
    token = _token(db)
    base = (config.zhixu_base_url or "").rstrip("/")
    if not token or not base:
        return None
    try:
        with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
            resp = client.get(
                base + KB + path,
                params=params or {},
                headers={"Authorization": f"Bearer {token}"},
            )
        if resp.status_code >= 400:
            # 401/403 = 账号在别处登录被踢；必须让界面知道，别静默回退本地
            if resp.status_code in (401, 403):
                _mark_revoked(db, f"read {path} HTTP {resp.status_code}")
            else:
                logger.info("云端读失败 %s HTTP %s", path, resp.status_code)
            return None
        return resp.json()
    except Exception:  # noqa: BLE001 - 云端不可用就回退本地
        logger.info("云端读异常 %s（回退本地）", path, exc_info=True)
        return None


def _to_doc(item: dict) -> dict:
    """zhixu DocumentOut → 知拾 KnowledgeDoc。"""
    created = item.get("created_at") or item.get("updated_at")
    updated: Optional[datetime] = None
    if isinstance(created, str):
        try:
            updated = datetime.fromisoformat(created.replace("Z", "+00:00"))
        except ValueError:
            updated = None
    return {
        "id": item.get("id"),
        "name": item.get("name") or "",
        "type": item.get("file_type") or "pdf",
        "tags": [],
        "status": item.get("indexing_status") or "pending",
        "segment_status": item.get("segment_status"),
        "question_gen_status": item.get("question_gen_status"),
        "ocr_status": item.get("ocr_status"),
        "ocr_current_page": item.get("ocr_current_page"),
        "ocr_total_pages": item.get("ocr_total_pages"),
        "parse_reason": None,
        "pdf_page_count": item.get("pdf_page_count"),
        "warning": None,
        "questionCount": item.get("question_count") or 0,
        "zone": item.get("zone"),
        "group_id": None,
        "wordCount": 0,
        "updatedAt": updated,
    }


def list_documents(
    db: Session, *, page: int, limit: int, collection_id: str | None = None
) -> dict | None:
    """云端资料列表；未登录/不可用返回 None（调用方回退本地）。"""
    data = _get(
        db,
        "/documents",
        {"page": page, "limit": limit, **({"collection_id": collection_id} if collection_id else {})},
    )
    if not isinstance(data, dict):
        return None
    items = data.get("documents") or data.get("items") or []
    return {
        "documents": [_to_doc(d) for d in items if isinstance(d, dict)],
        "total": int(data.get("total") or len(items)),
    }


def list_segments(db: Session, doc_id: str) -> dict | None:
    data = _get(db, f"/documents/{doc_id}/segments")
    if data is None:
        return None
    items = data if isinstance(data, list) else (data.get("segments") or [])
    segments = [
        {
            "id": s.get("id"),
            "document_id": doc_id,
            "order_index": s.get("order_index"),
            "title": s.get("title"),
            "content": s.get("content") or "",
            "page_start": s.get("page_start"),
            "page_end": s.get("page_end"),
        }
        for s in items
        if isinstance(s, dict)
    ]
    return {"document_id": doc_id, "segment_status": None, "segments": segments, "total": len(segments)}


def list_questions(
    db: Session,
    *,
    document_id: str | None = None,
    collection_id: str | None = None,
) -> dict | None:
    """云端题目列表；未登录/不可用返回 None（调用方回退本地）。

    题目接口不在 /kb 下面（是 /api/v1/questions），所以单独拼路径。
    zhixu 的 QuestionOut 与知拾 Question 字段基本一一对应，直接透传。
    """
    token = _token(db)
    base = (config.zhixu_base_url or "").rstrip("/")
    if not token or not base:
        return None
    params: dict[str, Any] = {}
    if document_id:
        params["document_id"] = document_id
    if collection_id:
        params["collection_id"] = collection_id
    try:
        with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
            resp = client.get(
                base + "/api/v1/questions",
                params=params,
                headers={"Authorization": f"Bearer {token}"},
            )
        if resp.status_code >= 400:
            logger.info("云端题目读失败 HTTP %s", resp.status_code)
            return None
        data = resp.json()
    except Exception:  # noqa: BLE001
        logger.info("云端题目读异常（回退本地）", exc_info=True)
        return None

    items = data.get("questions") if isinstance(data, dict) else data
    if not isinstance(items, list):
        return None
    questions = [q for q in items if isinstance(q, dict)]
    result: dict[str, Any] = {
        "questions": questions,
        "total": int((data.get("total") if isinstance(data, dict) else 0) or len(questions)),
        "document_id": document_id,
        "collection_id": collection_id,
    }
    if isinstance(data, dict):
        for key in (
            "answered_count",
            "correct_count",
            "wrong_count",
            "unknown_count",
            "best_streak",
        ):
            if key in data:
                result[key] = data[key]
    return result


def list_tasks(db: Session, task_date: str | None = None) -> list[dict] | None:
    """云端任务（客户端生成后上传的）；未登录/不可用返回 None。"""
    params = {"task_date": task_date} if task_date else {}
    data = _get(db, "/client-tasks", params)
    if not isinstance(data, dict):
        return None
    items = data.get("tasks")
    if not isinstance(items, list):
        return None
    return [t for t in items if isinstance(t, dict)]


def list_progress(
    db: Session, *, document_id: str | None = None, plan_id: str | None = None
) -> dict | None:
    """云端做题记录 / 学习计划 / 计划进度（B 方案：这三类数据以云端为准）。"""
    params: dict[str, Any] = {}
    if document_id:
        params["document_id"] = document_id
    if plan_id:
        params["plan_id"] = plan_id
    data = _get(db, "/client-progress", params)
    if not isinstance(data, dict):
        return None
    return data


def get_goal(db: Session) -> dict | None:
    """云端活跃目标（映射成知拾 GoalOut）；没有/不可用返回 None。"""
    data = _get(db, "/client-goal")
    if not isinstance(data, dict):
        return None
    goal = data.get("goal")
    if not isinstance(goal, dict) or not goal.get("text"):
        return None
    return {
        "id": goal.get("id") or "cloud-goal",
        "text": goal.get("text"),
        "attributes": goal.get("attributes") or {},
        "valid_until": goal.get("valid_until"),
        "status": goal.get("status") or "active",
        "created_at": None,
    }


def fetch_thumbnail(db: Session, doc_id: str) -> bytes | None:
    """从云端取封面缩略图字节（客户端导入的资料只有云端有一份）。"""
    token = _token(db)
    base = (config.zhixu_base_url or "").rstrip("/")
    if not token or not base:
        return None
    try:
        with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
            resp = client.get(
                f"{base}{KB}/documents/{doc_id}/thumbnail",
                headers={"Authorization": f"Bearer {token}"},
            )
        if resp.status_code >= 400 or not resp.content:
            return None
        return resp.content
    except Exception:  # noqa: BLE001
        logger.info("云端封面读取失败 doc=%s", doc_id, exc_info=True)
        return None


def list_notes(db: Session, *, limit: int = 200) -> dict | None:
    """云端笔记列表；未登录/不可用返回 None（调用方回退本地）。

    zhixu `GET /notes` 返回 NoteResponse[]（id/title/content_md/note_type/
    document_id/tags/page_number/revision/created_at/updated_at），
    映射成知拾的 NoteItem 结构。
    """
    data = _get_absolute(db, "/api/v1/notes")
    if data is None:
        return None
    items = data if isinstance(data, list) else (data.get("notes") or [])
    if not isinstance(items, list):
        return None
    notes = []
    for n in items:
        if not isinstance(n, dict):
            continue
        notes.append(
            {
                "id": n.get("id"),
                "title": n.get("title"),
                "content_md": n.get("content_md"),
                "note_type": n.get("note_type") or "manual",
                "folder": None,
                "document_id": n.get("document_id"),
                "document_name": None,
                "question_id": None,
                "page_number": n.get("page_number"),
                "tags": n.get("tags") or [],
                "is_draft": False,
                "created_at": n.get("created_at"),
                "updated_at": n.get("updated_at"),
            }
        )
        if len(notes) >= limit:
            break
    return {"notes": notes, "total": len(notes)}


def get_note(db: Session, note_id: str) -> dict | None:
    """云端单条笔记（映射成 NoteItem 形状）；不存在/不可用返回 None。"""
    data = _get_absolute(db, f"/api/v1/notes/{note_id}")
    if not isinstance(data, dict) or not data.get("id"):
        return None
    return {
        "id": data.get("id"),
        "title": data.get("title"),
        "content_md": data.get("content_md"),
        "note_type": data.get("note_type") or "manual",
        "folder": None,
        "document_id": data.get("document_id"),
        "document_name": None,
        "question_id": None,
        "page_number": data.get("page_number"),
        "tags": data.get("tags") or [],
        "is_draft": False,
        "created_at": data.get("created_at"),
        "updated_at": data.get("updated_at"),
    }


def _get_absolute(db: Session, path: str, params: dict[str, Any] | None = None) -> Any | None:
    """GET 一个不在 /kb 下的 zhixu 路径（如 /api/v1/questions、/api/v1/notes）。"""
    token = _token(db)
    base = (config.zhixu_base_url or "").rstrip("/")
    if not token or not base:
        return None
    try:
        with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
            resp = client.get(
                base + path,
                params=params or {},
                headers={"Authorization": f"Bearer {token}"},
            )
        if resp.status_code >= 400:
            # 401/403 = 账号在别处登录被踢；必须让界面知道，别静默回退本地
            if resp.status_code in (401, 403):
                _mark_revoked(db, f"read {path} HTTP {resp.status_code}")
            else:
                logger.info("云端读失败 %s HTTP %s", path, resp.status_code)
            return None
        return resp.json()
    except Exception:  # noqa: BLE001
        logger.info("云端读异常 %s（回退本地）", path, exc_info=True)
        return None


def get_learning_path(db: Session, doc_id: str) -> dict | None:
    """云端目录（document_tocs）→ 知拾 LearningPathResult 结构。"""
    data = _get(db, f"/documents/{doc_id}/toc")
    if data is None:
        return None
    items = data if isinstance(data, list) else (data.get("toc") or data.get("items") or [])
    chapters = []
    for i, c in enumerate(items):
        if not isinstance(c, dict):
            continue
        start = c.get("page_start")
        end = c.get("page_end")
        chapters.append(
            {
                "id": c.get("id") or f"c{i}",
                "title": c.get("title") or "",
                "order": int(c.get("order_index") or i + 1),
                "key_points": [],
                "learned": False,
                # 0 表示「客户端没给页码」，按空处理，别伪造成第 1 页
                "start_page": start or None,
                "end_page": end or None,
            }
        )
    if not chapters:
        return None
    chapters.sort(key=lambda c: c["order"])
    return {
        "document_id": doc_id,
        "status": "generated",
        "title": None,
        "chapters": chapters,
    }
