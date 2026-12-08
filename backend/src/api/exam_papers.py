"""主程序通用试卷 API：列表、原卷详情（材料 + 题目 + 排版）。

试卷是基础资料类型，不依赖任何学科插件；英语插件只通过听力绑定增强。
"""

from __future__ import annotations

import json
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..models import Document, ExamPaper, GlobalQuestion, QuestionMaterial, QuestionProvenance

router = APIRouter(prefix="/api/v1/exam-papers", tags=["exam-papers"])


def _parse_json(value: Any, fallback: Any) -> Any:
    if not value:
        return fallback
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return fallback


def _question_out(q: GlobalQuestion, material: Optional[dict] = None) -> dict:
    return {
        "id": q.id,
        "stem": q.stem or "",
        "question_type": q.question_type or "single_choice",
        "options": _parse_json(q.options, None),
        "answer": q.answer or "",
        "explanation": q.explanation,
        "tags": _parse_json(q.tags, []),
        "source_type": q.source_type,
        "difficulty": q.difficulty,
        "html_content": q.html_content,
        "answer_params": _parse_json(q.answer_params, None),
        "material_id": q.material_id,
        "sub_index": q.sub_index,
        "material": material,
    }


def _material_out(m: QuestionMaterial) -> dict:
    return {
        "id": m.id,
        "document_id": m.document_id,
        "kind": m.kind,
        "title": m.title,
        "content": m.content,
        "pages": _parse_json(m.pages_json, []),
        "audio_ref": getattr(m, "audio_ref", None),
    }


def _owned_document(db: Session, document_id: str) -> Document:
    doc = db.query(Document).filter(Document.id == document_id).first()
    if doc is None:
        raise HTTPException(status_code=404, detail="资料不存在")
    return doc


@router.get("")
def list_exam_papers(db: Session = Depends(get_db)):
    rows = (
        db.query(ExamPaper, Document)
        .join(Document, Document.id == ExamPaper.document_id)
        .filter(ExamPaper.deleted == 0)
        .order_by(ExamPaper.updated_at.desc())
        .all()
    )
    return {
        "papers": [
            {
                "id": paper.id,
                "document_id": paper.document_id,
                "title": paper.title,
                "subject": paper.subject,
                "document_name": doc.display_name,
                "status": paper.status,
                "imported_at": paper.imported_at.isoformat() if paper.imported_at else None,
                "updated_at": paper.updated_at.isoformat() if paper.updated_at else None,
            }
            for paper, doc in rows
        ],
        "total": len(rows),
    }


@router.get("/{document_id}")
def get_exam_paper(document_id: str, db: Session = Depends(get_db)):
    doc = _owned_document(db, document_id)
    paper = db.query(ExamPaper).filter(ExamPaper.document_id == document_id).first()
    if paper is None:
        raise HTTPException(status_code=404, detail="这份资料还不是试卷")

    layout = _parse_json(paper.layout_json, [])
    materials = {
        m.id: _material_out(m)
        for m in db.query(QuestionMaterial)
        .filter(QuestionMaterial.document_id == document_id)
        .all()
    }
    question_ids: list[str] = []
    for section in layout if isinstance(layout, list) else []:
        for qid in section.get("question_ids") or []:
            if qid not in question_ids:
                question_ids.append(qid)
    # 没排版数据时，按 provenance 回退整份资料的题
    if not question_ids:
        provs = (
            db.query(QuestionProvenance)
            .filter(QuestionProvenance.document_id == document_id)
            .all()
        )
        question_ids = list({p.question_id for p in provs})
    questions = {
        q.id: q
        for q in db.query(GlobalQuestion).filter(GlobalQuestion.id.in_(question_ids)).all()
    } if question_ids else {}

    sections = []
    for index, section in enumerate(layout if isinstance(layout, list) else []):
        mid = section.get("material_id")
        section_questions = [
            _question_out(questions[qid], materials.get(mid))
            for qid in section.get("question_ids") or []
            if qid in questions
        ]
        sections.append(
            {
                "part_index": section.get("part_index", index),
                "kind": section.get("kind") or "material",
                "title": section.get("title") or "",
                "material": materials.get(mid) if mid else None,
                "listening_ref": section.get("listening_ref"),
                "questions": section_questions,
            }
        )
    if not sections:
        sections = [
            {
                "part_index": 0,
                "kind": "material",
                "title": paper.title,
                "material": None,
                "listening_ref": None,
                "questions": [
                    _question_out(questions[qid], materials.get(questions[qid].material_id))
                    for qid in question_ids
                    if qid in questions
                ],
            }
        ]

    return {
        "id": paper.id,
        "document_id": paper.document_id,
        "document_name": doc.display_name,
        "title": paper.title,
        "status": paper.status,
        "source_sha256": paper.source_sha256,
        "sections": sections,
        "question_count": len(questions),
        "imported_at": paper.imported_at.isoformat() if paper.imported_at else None,
        "updated_at": paper.updated_at.isoformat() if paper.updated_at else None,
    }

