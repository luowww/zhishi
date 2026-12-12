"""云端读取（读侧切远端）。

知拾把解析结果上传 zhixu 之后，**读**就走远端：本机只保留缓存。
这里把 zhixu 的返回映射成知拾原有的响应结构，前端一行都不用改。
"""

from __future__ import annotations

import json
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
    """zhixu DocumentOut → 知拾 KnowledgeDoc，保留本地筛选需要的字段。"""
    created = item.get("updated_at") or item.get("created_at")
    updated: Optional[datetime] = None
    if isinstance(created, str):
        try:
            updated = datetime.fromisoformat(created.replace("Z", "+00:00"))
        except ValueError:
            updated = None
    tags = item.get("tags") or []
    if isinstance(tags, str):
        try:
            tags = json.loads(tags)
        except (TypeError, ValueError):
            tags = []
    return {
        "id": item.get("id"),
        "name": item.get("name") or item.get("display_name") or "",
        "type": item.get("file_type") or "pdf",
        "tags": tags if isinstance(tags, list) else [],
        "status": item.get("indexing_status") or "pending",
        "segment_status": item.get("segment_status"),
        "question_gen_status": item.get("question_gen_status"),
        "ocr_status": item.get("ocr_status"),
        "ocr_current_page": item.get("ocr_current_page"),
        "ocr_total_pages": item.get("ocr_total_pages"),
        "parse_reason": item.get("parse_reason"),
        "pdf_page_count": item.get("pdf_page_count"),
        "warning": item.get("warning"),
        "questionCount": item.get("question_count") or 0,
        "zone": item.get("zone"),
        "group_id": item.get("group_id"),
        "wordCount": int(item.get("word_count") or 0),
        "updatedAt": updated,
    }


def list_documents(
    db: Session,
    *,
    page: int,
    limit: int,
    collection_id: str | None = None,
    group_id: str | None = None,
    ungrouped_only: bool = False,
    zone: str | None = None,
) -> dict | None:
    """云端资料列表；筛选语义必须与本地回退路径一致。"""
    params: dict[str, Any] = {"page": page, "limit": limit}
    if collection_id:
        params["collection_id"] = collection_id
    if group_id:
        params["group_id"] = group_id
    if ungrouped_only:
        params["ungrouped_only"] = True
    if zone:
        params["zone"] = zone
    data = _get(db, "/documents", params)
    if not isinstance(data, dict):
        return None
    items = [d for d in (data.get("documents") or data.get("items") or []) if isinstance(d, dict)]
    # 老版 zhixu 可能忽略新增参数；客户端再过滤一次，避免云端在线时按钮语义改变。
    if collection_id:
        items = [d for d in items if not d.get("collection_id") or d.get("collection_id") == collection_id]
    if group_id:
        items = [d for d in items if d.get("group_id") == group_id]
    if ungrouped_only:
        items = [d for d in items if not d.get("group_id")]
    if zone:
        items = [d for d in items if d.get("zone") == zone]
    filtered = any((group_id, ungrouped_only, zone))
    return {
        "documents": [_to_doc(d) for d in items],
        "total": len(items) if filtered else int(data.get("total") or len(items)),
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
            "char_start": s.get("char_start") or 0,
            "char_end": s.get("char_end") or 0,
            "created_at": s.get("created_at"),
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
    group_id: str | None = None,
    keyword: str | None = None,
    chapter_id: str | None = None,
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
    if group_id:
        params["group_id"] = group_id
    if keyword:
        params["keyword"] = keyword
    if chapter_id:
        params["chapter_id"] = chapter_id
    try:
        with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
            resp = client.get(
                base + "/api/v1/questions",
                params=params,
                headers={"Authorization": f"Bearer {token}"},
            )
        if resp.status_code >= 400:
            if resp.status_code in (401, 403):
                _mark_revoked(db, f"read questions HTTP {resp.status_code}")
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

    def _provenance(q: dict) -> list[dict]:
        rows = q.get("provenance") or q.get("provenances") or []
        return [p for p in rows if isinstance(p, dict)] if isinstance(rows, list) else []

    if keyword:
        needle = keyword.strip().lower()
        questions = [q for q in questions if needle in str(q.get("stem") or "").lower()]
    if chapter_id:
        questions = [
            q for q in questions
            if q.get("chapter_id") == chapter_id
            or any(p.get("chapter_id") == chapter_id for p in _provenance(q))
        ]
    if group_id:
        from ..models import Document

        doc_ids = {
            row[0] for row in db.query(Document.id).filter(Document.group_id == group_id).all()
        }
        questions = [
            q for q in questions
            if q.get("group_id") == group_id
            or q.get("document_id") in doc_ids
            or any(p.get("document_id") in doc_ids for p in _provenance(q))
        ]
    client_filtered = bool(keyword or chapter_id or group_id)
    result: dict[str, Any] = {
        "questions": questions,
        "total": len(questions) if client_filtered else int((data.get("total") if isinstance(data, dict) else 0) or len(questions)),
        "document_id": document_id,
        "collection_id": collection_id,
        "group_id": group_id,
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


def get_question(db: Session, question_id: str) -> dict | None:
    """读取云端单题；本地没有副本时详情页仍能打开。"""
    data = _get_absolute(db, f"/api/v1/questions/{question_id}")
    if not isinstance(data, dict):
        return None
    question = data.get("question") if isinstance(data.get("question"), dict) else data
    if not question.get("id"):
        return None
    if data.get("provenance") is not None and question.get("provenance") is None:
        question = {**question, "provenance": data.get("provenance")}
    return question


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
        if resp.status_code in (401, 403):
            _mark_revoked(db, f"read thumbnail {doc_id} HTTP {resp.status_code}")
        if resp.status_code >= 400 or not resp.content:
            return None
        return resp.content
    except Exception:  # noqa: BLE001
        logger.info("云端封面读取失败 doc=%s", doc_id, exc_info=True)
        return None


def _note_to_local(
    db: Session,
    n: dict,
    *,
    local_notes: dict[str, Any] | None = None,
    doc_names: dict[str, str] | None = None,
) -> dict:
    """云端笔记 → NoteItem；云端旧模型缺字段时用本地副本补齐。"""
    from .note import _note_out, note_service

    note_id = str(n.get("id") or "")
    if local_notes is not None:
        local = local_notes.get(note_id)
    else:
        local = note_service.get_note(db, note_id) if note_id else None
    # _note_out 是模块级函数（不是 NoteService 的方法），第二个参数是
    # document_id → 书名 的映射，这里传当前这条的映射即可。
    local_data = (
        _note_out(local, {local.document_id: ""} if getattr(local, "document_id", None) else None)
        if local is not None
        else {}
    )
    note_type = n.get("note_type") or local_data.get("note_type") or "manual"
    folder = n.get("folder") or local_data.get("folder")
    if not folder:
        folder = "学习报告" if note_type == "report" else ("tip" if note_type in ("tip", "question_reflection") else "我的笔记")
    tags = n.get("tags") if n.get("tags") is not None else local_data.get("tags")
    document_id = n.get("document_id") if "document_id" in n else local_data.get("document_id")
    document_name = n.get("document_name") or local_data.get("document_name")
    if document_id and not document_name:
        if doc_names is not None:
            document_name = doc_names.get(document_id)
        else:
            from ..models import Document

            doc = db.get(Document, document_id)
            document_name = doc.display_name if doc else None
    return {
        "id": note_id,
        "title": n.get("title") if "title" in n else local_data.get("title"),
        "content_md": n.get("content_md") if "content_md" in n else local_data.get("content_md"),
        "note_type": note_type,
        "collection_id": n.get("collection_id") if "collection_id" in n else getattr(local, "collection_id", None),
        "folder": folder,
        "document_id": document_id,
        "document_name": document_name,
        "question_id": n.get("question_id") if "question_id" in n else local_data.get("question_id"),
        "page_number": n.get("page_number") if "page_number" in n else local_data.get("page_number"),
        "tags": tags or [],
        "is_draft": bool(n.get("is_draft")) if "is_draft" in n else bool(local_data.get("is_draft", False)),
        "created_at": n.get("created_at") or local_data.get("created_at"),
        "updated_at": n.get("updated_at") or local_data.get("updated_at"),
    }


def list_notes(db: Session, *, limit: int = 200) -> dict | None:
    """云端笔记列表；``limit=0`` 表示先取全量供调用方筛选。"""
    data = _get_absolute(db, "/api/v1/notes")
    if data is None:
        return None
    items = data if isinstance(data, list) else (data.get("notes") or [])
    if not isinstance(items, list):
        return None
    raw_notes = [n for n in items if isinstance(n, dict) and n.get("id")]
    note_ids = [str(n["id"]) for n in raw_notes]
    local_notes: dict[str, Any] = {}
    if note_ids:
        from ..models import UserNote

        rows = db.query(UserNote).filter(UserNote.id.in_(note_ids)).all()
        local_notes = {r.id: r for r in rows}

    doc_ids: set[str] = set()
    for n in raw_notes:
        did = n.get("document_id") if "document_id" in n else getattr(local_notes.get(str(n["id"])), "document_id", None)
        if did and not n.get("document_name"):
            doc_ids.add(str(did))
    doc_names: dict[str, str] = {}
    if doc_ids:
        from ..models import Document

        doc_rows = db.query(Document.id, Document.display_name).filter(Document.id.in_(doc_ids)).all()
        doc_names = {r.id: r.display_name for r in doc_rows}

    notes = [
        _note_to_local(db, n, local_notes=local_notes, doc_names=doc_names)
        for n in raw_notes
    ]
    total = len(notes)
    if limit and limit > 0:
        notes = notes[:limit]
    return {"notes": notes, "total": total}


def get_note(db: Session, note_id: str) -> dict | None:
    """云端单条笔记；本地缺失字段仍由同一映射器补齐。"""
    data = _get_absolute(db, f"/api/v1/notes/{note_id}")
    if not isinstance(data, dict) or not data.get("id"):
        return None
    return _note_to_local(db, data)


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
        start = c.get("start_page") if c.get("start_page") is not None else c.get("page_start")
        end = c.get("end_page") if c.get("end_page") is not None else c.get("page_end")
        points = c.get("key_points") or c.get("keyPoints") or []
        if isinstance(points, str):
            try:
                points = json.loads(points)
            except (TypeError, ValueError):
                points = []
        chapters.append(
            {
                "id": c.get("id") or f"c{i}",
                "title": c.get("title") or "",
                "order": int(c.get("order") or c.get("order_index") or i + 1),
                "key_points": [str(p) for p in points] if isinstance(points, list) else [],
                "learned": bool(c.get("learned", False)),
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
        "title": data.get("title") if isinstance(data, dict) else None,
        "chapters": chapters,
    }
