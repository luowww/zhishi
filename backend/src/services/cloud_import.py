"""解析结果上传云端（`POST /kb/import-parsed`）。

知拾在本机解析 / OCR / 生成目录，完成后把结果整体推到 zhixu；之后所有端的读都走远端。
上传是**幂等**的：document_id 由本机生成，重复上传覆盖分段与目录、向量按 chunk 增量。
"""

from __future__ import annotations

import base64
import json
import logging
from typing import Any

import httpx
from sqlalchemy.orm import Session

from ..core import storage as storage_mod
from ..core.config import config
from ..models import Document, DocumentLearningPath, DocumentSegment, QuestionMaterial

logger = logging.getLogger(__name__)

IMPORT_PATH = "/api/v1/kb/import-parsed"
KB = "/api/v1/kb"
_TIMEOUT = 120.0


def _zhixu_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}


def build_payload(db: Session, doc_id: str) -> dict[str, Any] | None:
    """把本地解析结果组装成 import-parsed 的请求体；没有分段就返回 None。"""
    doc = db.query(Document).filter(Document.id == doc_id).first()
    if doc is None:
        return None

    rows = (
        db.query(DocumentSegment)
        .filter(DocumentSegment.document_id == doc_id)
        .order_by(DocumentSegment.order_index)
        .all()
    )
    if not rows:
        return None

    segments = [
        {
            # order_index 必须**唯一且连续**：本地表允许重复（多次解析残留），
            # 云端有 (document_id, order_index) 唯一约束，直接沿用会撞约束。
            "order_index": idx,
            "title": (r.title or "")[:255],
            "content": r.content or "",
            "page_start": getattr(r, "page_start", None),
            "page_end": getattr(r, "page_end", None),
        }
        for idx, r in enumerate(r for r in rows if (r.content or "").strip())
    ]
    if not segments:
        return None

    toc = None
    lp = (
        db.query(DocumentLearningPath)
        .filter(DocumentLearningPath.document_id == doc_id)
        .first()
    )
    if lp is not None and lp.path_json and lp.status == "generated":
        try:
            path = json.loads(lp.path_json)
        except json.JSONDecodeError:
            path = {}
        chapters = [
            {
                "title": str(c.get("title") or "")[:255],
                "order": int(c.get("order") or i + 1),
                "start_page": c.get("start_page"),
                "end_page": c.get("end_page"),
                "key_points": [str(k) for k in (c.get("key_points") or [])][:12],
            }
            for i, c in enumerate(path.get("chapters") or [])
            if isinstance(c, dict) and c.get("title")
        ]
        if chapters:
            toc = {"title": str(path.get("title") or doc.display_name), "chapters": chapters}

    return {
        "document_id": doc.id,
        "display_name": doc.display_name,
        "content_hash": doc.content_hash or doc.id,
        "zone": doc.zone or "study",
        "page_count": getattr(doc, "pdf_page_count", None),
        "segments": segments,
        "toc": toc,
    }


QUESTIONS_PATH = "/api/v1/kb/import-questions"


NOTES_PATH = "/api/v1/kb/import-notes"
GOAL_PATH = "/api/v1/kb/import-goal"


TASKS_PATH = "/api/v1/kb/import-tasks"


def push_tasks(db: Session, token: str | None) -> dict[str, Any]:
    """把本地任务推到云端（client_id 幂等）。任务归属：客户端生成、云端存。"""
    if not token:
        return {"ok": False, "error": "未登录 zhixu"}
    from ..models import DailyTask

    rows = db.query(DailyTask).all()
    tasks = [
        {
            "id": r.id,
            "for_date": r.for_date.isoformat(),
            "title": r.title,
            "description": getattr(r, "description", None),
            "kind": r.kind,
            "status": r.status,
            "href": getattr(r, "href", None),
            "completed_at": r.completed_at.isoformat() if getattr(r, "completed_at", None) else None,
        }
        for r in rows
    ]
    base = (config.zhixu_base_url or "").rstrip("/")
    with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
        resp = client.post(
            base + TASKS_PATH,
            json={"tasks": tasks, "deleted_ids": []},
            headers=_zhixu_headers(token),
        )
    if resp.status_code >= 400:
        raise RuntimeError(f"import-tasks HTTP {resp.status_code}: {resp.text[:200]}")
    return {"ok": True, **resp.json()}


def push_goal(
    db: Session,
    *,
    text: str,
    attributes: dict | None = None,
    valid_until: Any = None,
    token: str | None = None,
) -> dict[str, Any]:
    """把活跃目标推到云端（按 user 覆盖，不需要 id 映射）。"""
    if not token:
        return {"ok": False, "error": "未登录 zhixu"}
    base = (config.zhixu_base_url or "").rstrip("/")
    payload = {
        "text": text or "",
        "attributes": attributes or {},
        "valid_until": valid_until.isoformat() if valid_until else None,
        "status": "active",
    }
    with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
        resp = client.post(base + GOAL_PATH, json=payload, headers=_zhixu_headers(token))
    if resp.status_code >= 400:
        raise RuntimeError(f"import-goal HTTP {resp.status_code}: {resp.text[:200]}")
    return {"ok": True, **resp.json()}


PROGRESS_PATH = "/api/v1/kb/import-progress"


def push_progress(db: Session, token: str | None) -> dict[str, Any]:
    """把做题记录 / 学习计划 / 计划进度推到云端（B 方案：云端是唯一数据源）。

    这三类数据以前只走通用快照 + 本地副本，换设备要等拉完；现在写入即上云。
    """
    if not token:
        return {"ok": False, "error": "未登录 zhixu"}
    from ..models import ChapterStudyPlan, ChapterStudyPlanProgress, QuizAnswer

    answers = (
        db.query(QuizAnswer).order_by(QuizAnswer.answered_at.desc()).limit(500).all()
    )
    plans = db.query(ChapterStudyPlan).order_by(ChapterStudyPlan.updated_at.desc()).limit(300).all()
    progress = (
        db.query(ChapterStudyPlanProgress)
        .order_by(ChapterStudyPlanProgress.updated_at.desc())
        .limit(300)
        .all()
    )
    if not answers and not plans and not progress:
        return {"ok": True, "skipped": True, "quiz_answers": 0, "study_plans": 0, "progress": 0}

    payload = {
        "quiz_answers": [
            {
                "id": a.id,
                "session_id": a.session_id,
                "question_id": a.question_id,
                "user_answer": a.user_answer,
                "status": a.status,
                "grade_method": getattr(a, "grade_method", None),
                "string_match_status": getattr(a, "string_match_status", None),
                "ai_reason": getattr(a, "ai_reason", None),
                "time_spent_seconds": getattr(a, "time_spent_seconds", None),
                "attachments": getattr(a, "attachments", None),
                "answered_at": a.answered_at.isoformat() if a.answered_at else None,
            }
            for a in answers
        ],
        "study_plans": [
            {
                "id": p.id,
                "document_id": p.document_id,
                "chapter_id": p.chapter_id,
                "chapter_title": getattr(p, "chapter_title", None),
                "plan_json": getattr(p, "plan_json", None),
                "status": getattr(p, "status", None),
                "kind": getattr(p, "kind", None),
                "phase": getattr(p, "phase", None),
                "model": getattr(p, "model", None),
                "error": getattr(p, "error", None),
                "chat_session_id": getattr(p, "chat_session_id", None),
                "created_at": p.created_at.isoformat() if getattr(p, "created_at", None) else None,
                "updated_at": p.updated_at.isoformat() if getattr(p, "updated_at", None) else None,
            }
            for p in plans
        ],
        "progress": [
            {
                "plan_id": g.plan_id,
                "current_level": int(getattr(g, "current_level", 0) or 0),
                "queue_json": getattr(g, "queue_json", None),
                "cleared_json": getattr(g, "cleared_json", None),
                "attempts_json": getattr(g, "attempts_json", None),
                "doubts_json": getattr(g, "doubts_json", None),
                "status": getattr(g, "status", None),
                "advanced_completed": bool(getattr(g, "advanced_completed", False)),
                "session_id": getattr(g, "session_id", None),
                "updated_at": g.updated_at.isoformat() if getattr(g, "updated_at", None) else None,
            }
            for g in progress
        ],
    }

    base = (config.zhixu_base_url or "").rstrip("/")
    with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
        resp = client.post(base + PROGRESS_PATH, json=payload, headers=_zhixu_headers(token))
    if resp.status_code >= 400:
        raise RuntimeError(f"import-progress HTTP {resp.status_code}: {resp.text[:200]}")
    return {"ok": True, **resp.json()}


def push_notes(
    db: Session,
    *,
    note_ids: list[str] | None = None,
    deleted_ids: list[str] | None = None,
    token: str | None = None,
) -> dict[str, Any]:
    """把笔记推到云端（按 id 覆盖，幂等）。"""
    if not token:
        return {"ok": False, "error": "未登录 zhixu"}
    from ..models import UserNote

    notes: list[dict[str, Any]] = []
    for note_id in note_ids or []:
        row = db.query(UserNote).filter(UserNote.id == note_id).first()
        if row is None:
            continue
        notes.append(
            {
                "id": row.id,
                "title": row.title or "",
                "content_md": row.content_md or "",
                "note_type": row.note_type or "manual",
                "collection_id": getattr(row, "collection_id", None),
                "document_id": getattr(row, "document_id", None),
                "question_id": getattr(row, "question_id", None),
                "folder": getattr(row, "folder", None),
                "is_draft": bool(getattr(row, "is_draft", False)),
                "tags": json.loads(row.user_tags) if getattr(row, "user_tags", None) else [],
                "source": None,
                "page_number": getattr(row, "page_number", None),
                "created_at": row.created_at.isoformat() if row.created_at else None,
                "updated_at": row.updated_at.isoformat() if getattr(row, "updated_at", None) else None,
            }
        )
    if not notes and not deleted_ids:
        return {"ok": True, "created": 0, "updated": 0}

    base = (config.zhixu_base_url or "").rstrip("/")
    if not base:
        return {"ok": False, "error": "未配置 zhixu.base_url"}
    with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
        resp = client.post(
            base + NOTES_PATH,
            json={"notes": notes, "deleted_ids": deleted_ids or []},
            headers=_zhixu_headers(token),
        )
    if resp.status_code >= 400:
        raise RuntimeError(f"import-notes HTTP {resp.status_code}: {resp.text[:300]}")
    return {"ok": True, **resp.json()}


def upload_questions(db: Session, doc_id: str, token: str | None) -> dict[str, Any]:
    """把某本书的本地题目推到云端（幂等）。"""
    if not token:
        return {"ok": False, "error": "未登录 zhixu"}
    from ..models import GlobalQuestion, QuestionProvenance

    provs = (
        db.query(QuestionProvenance)
        .filter(QuestionProvenance.document_id == doc_id)
        .all()
    )
    qids = {p.question_id for p in provs}
    if not qids:
        return {"ok": True, "created": 0, "updated": 0, "skipped": True}
    rows = db.query(GlobalQuestion).filter(GlobalQuestion.id.in_(qids)).all()

    # 材料跟随题目一起上传：服务端把材料落 QuestionMaterial，题目带 material_id
    material_ids = {q.material_id for q in rows if q.material_id}
    materials = []
    if material_ids:
        for m in db.query(QuestionMaterial).filter(QuestionMaterial.id.in_(material_ids)).all():
            pages = []
            try:
                pages = [int(x) for x in json.loads(m.pages_json or "[]")]
            except (TypeError, ValueError, json.JSONDecodeError):
                pages = []
            materials.append(
                {
                    "id": m.id,
                    "kind": m.kind or "material",
                    "title": m.title,
                    "content": m.content or "",
                    "pages": pages,
                    "audio_ref": getattr(m, "audio_ref", None),
                }
            )

    provenance_by_q: dict[str, list[dict]] = {}
    for p in provs:
        provenance_by_q.setdefault(p.question_id, []).append({
            "id": p.id,
            "document_id": p.document_id,
            "segment_id": p.segment_id,
            "excerpt": p.excerpt,
            "page_number": p.page_number,
            "chapter_id": p.chapter_id,
        })
    questions = []
    for q in rows:
        options = None
        if q.options:
            try:
                options = json.loads(q.options)
            except (TypeError, ValueError):
                options = None
        tags = []
        if q.tags:
            try:
                tags = json.loads(q.tags) or []
            except (TypeError, ValueError):
                tags = []
        prov = (provenance_by_q.get(q.id) or [{}])[0]
        questions.append(
            {
                "id": q.id,
                "content_hash": q.content_hash,
                "stem": q.stem or "",
                "question_type": q.question_type or "single_choice",
                "options": options,
                "answer": q.answer or "",
                "explanation": q.explanation,
                "tags": tags,
                "source_type": q.source_type or "client",
                "difficulty": q.difficulty,
                "html_content": q.html_content,
                "answer_params": q.answer_params,
                "material_id": q.material_id,
                "sub_index": q.sub_index,
                "page_number": prov.get("page_number"),
                "reference_text": prov.get("excerpt"),
                "created_at": q.created_at.isoformat() if q.created_at else None,
                "provenance": provenance_by_q.get(q.id) or [],
            }
        )
    if not questions:
        return {"ok": True, "created": 0, "updated": 0}

    base = (config.zhixu_base_url or "").rstrip("/")
    with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
        resp = client.post(
            base + QUESTIONS_PATH,
            json={"document_id": doc_id, "materials": materials, "questions": questions},
            headers=_zhixu_headers(token),
        )
    if resp.status_code >= 400:
        raise RuntimeError(f"import-questions HTTP {resp.status_code}: {resp.text[:300]}")
    return {"ok": True, **resp.json()}


THUMBNAIL_PATH = "/api/v1/kb/documents/{doc_id}/thumbnail"


def push_thumbnail(db: Session, doc_id: str, token: str | None) -> dict[str, Any]:
    """把本机生成的封面缩略图传到云端。

    客户端导入的资料没有 global_documents，服务端生成不了封面；
    不上传的话，其他端打开资料列表只有灰底占位图。
    """
    if not token:
        return {"ok": False, "error": "未登录 zhixu"}
    try:
        from ..core import storage as storage_mod

        data = storage_mod.storage.read_thumbnail(doc_id)
    except Exception:  # noqa: BLE001
        data = None
    if not data:
        return {"ok": False, "error": "本地没有缩略图"}
    base = (config.zhixu_base_url or "").rstrip("/")
    with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
        resp = client.post(
            base + THUMBNAIL_PATH.format(doc_id=doc_id),
            content=data,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "image/png",
            },
        )
    if resp.status_code >= 400:
        raise RuntimeError(f"thumbnail HTTP {resp.status_code}: {resp.text[:200]}")
    return {"ok": True, "bytes": len(data)}


def delete_document_cloud(db: Session, doc_id: str, token: str | None) -> dict[str, Any]:
    """删除云端资料（读侧走远端后，本地删了云端必须跟着删，否则刷新又回来）。"""
    if not token:
        return {"ok": False, "error": "未登录 zhixu"}
    base = (config.zhixu_base_url or "").rstrip("/")
    if not base:
        return {"ok": False, "error": "未配置 zhixu.base_url"}
    try:
        with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
            resp = client.delete(
                f"{base}{KB}/documents/{doc_id}",
                headers={"Authorization": f"Bearer {token}"},
            )
        if resp.status_code >= 400 and resp.status_code != 404:
            return {"ok": False, "error": f"HTTP {resp.status_code}"}
        return {"ok": True, "status": resp.status_code}
    except Exception as exc:  # noqa: BLE001 - 云端删失败不能挡住本地删除
        logger.warning("云端删除失败 doc=%s", doc_id, exc_info=True)
        return {"ok": False, "error": str(exc)}


def upload_document(db: Session, doc_id: str, token: str | None) -> dict[str, Any]:
    """把一本书的解析结果推到云端。返回 {ok, ...}；失败抛异常由调用方决定重试。"""
    if not token:
        return {"ok": False, "error": "未登录 zhixu，跳过上传"}
    payload = build_payload(db, doc_id)
    if payload is None:
        return {"ok": False, "error": "本地没有可上传的分段"}

    base = (config.zhixu_base_url or "").rstrip("/")
    if not base:
        return {"ok": False, "error": "未配置 zhixu.base_url"}

    with httpx.Client(timeout=_TIMEOUT, follow_redirects=True) as client:
        resp = client.post(base + IMPORT_PATH, json=payload, headers=_zhixu_headers(token))
        if resp.status_code >= 400:
            raise RuntimeError(f"import-parsed HTTP {resp.status_code}: {resp.text[:300]}")
        data = resp.json()
    logger.info(
        "解析结果已上传 doc=%s segments=%s toc=%s",
        doc_id,
        data.get("segments"),
        data.get("toc_chapters"),
    )
    return {"ok": True, **data}
