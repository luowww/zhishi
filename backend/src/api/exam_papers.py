"""主程序通用试卷 API：列表、原卷详情、整卷交卷。"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..core.storage import storage
from ..models import Document, ExamPaper, GlobalQuestion, QuestionMaterial, QuestionProvenance, QuizAnswer
from ..services.english_paper import save_exam_attempt
from ..services.quiz import quiz_service
from ..services.exam_answer_key import _section_start, import_answer_key, parse_answer_text, parse_numbered_statements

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


def _question_ids(db: Session, paper: ExamPaper, document_id: str) -> list[str]:
    layout = _parse_json(paper.layout_json, [])
    ids: list[str] = []
    for section in layout if isinstance(layout, list) else []:
        for qid in section.get("question_ids") or []:
            if qid not in ids:
                ids.append(qid)
    if not ids:
        provs = (
            db.query(QuestionProvenance)
            .filter(QuestionProvenance.document_id == document_id)
            .all()
        )
        ids = list({p.question_id for p in provs})
    return ids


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
    question_ids = _question_ids(db, paper, document_id)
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
        "subject": paper.subject,
        "status": paper.status,
        "source_sha256": paper.source_sha256,
        "sections": sections,
        "question_count": len(questions),
        "imported_at": paper.imported_at.isoformat() if paper.imported_at else None,
        "updated_at": paper.updated_at.isoformat() if paper.updated_at else None,
    }


class AnswerImportIn(BaseModel):
    text: str = ""
    apply: bool = True


@router.post("/{document_id}/repair-stems")
def repair_exam_stems(document_id: str, db: Session = Depends(get_db)):
    """用原卷 parsed.md 补全被抽取截断的题干（尤其是段落匹配题）。"""
    _owned_document(db, document_id)
    paper = db.query(ExamPaper).filter(ExamPaper.document_id == document_id).first()
    if paper is None:
        raise HTTPException(status_code=404, detail="这份资料还不是试卷")
    source = parse_numbered_statements(storage.read_parsed(document_id) or "")
    layout = json.loads(paper.layout_json or "[]")
    repaired = []
    for section in layout:
        # 只修复段落匹配题；听力等 section 的原卷题干是「选项行」，不能用同样规则覆盖。
        if "section b" not in str(section.get("title") or "").lower():
            continue
        qids = section.get("question_ids") or []
        questions = db.query(GlobalQuestion).filter(GlobalQuestion.id.in_(qids)).all() if qids else []
        by_id = {q.id: q for q in questions}
        ordered = [by_id[qid] for qid in qids if qid in by_id]
        start = _section_start(section, ordered)
        if start is None:
            continue
        for index, question in enumerate(ordered):
            number = str(start + index)
            complete = source.get(number, "").strip()
            if complete and len(complete) > len(str(question.stem or "").strip()):
                repaired.append({"number": int(number), "before": question.stem, "after": complete})
                question.stem = complete
    if repaired:
        db.commit()
    return {"ok": True, "repaired": len(repaired), "items": repaired}


@router.get("/{document_id}/answers")
def get_exam_answers(document_id: str, db: Session = Depends(get_db)):
    _owned_document(db, document_id)
    paper = db.query(ExamPaper).filter(ExamPaper.document_id == document_id).first()
    if paper is None:
        raise HTTPException(status_code=404, detail="这份资料还不是试卷")
    key = json.loads(paper.answer_key_json or "{}") if paper.answer_key_json else {}
    return {"ok": True, "answer_key": key, "count": len(key)}


@router.post("/{document_id}/answers")
def set_exam_answers(
    document_id: str,
    body: AnswerImportIn,
    db: Session = Depends(get_db),
):
    _owned_document(db, document_id)
    paper = db.query(ExamPaper).filter(ExamPaper.document_id == document_id).first()
    if paper is None:
        raise HTTPException(status_code=404, detail="这份资料还不是试卷")
    if not str(body.text or "").strip():
        raise HTTPException(status_code=400, detail="答案文本为空")
    result = import_answer_key(db, paper=paper, text=body.text, apply=bool(body.apply))
    return {"ok": True, **result}


class ExamSubmitIn(BaseModel):
    answers: dict[str, str] = Field(default_factory=dict)


def _norm_answer(value: str | None) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    # 26A / A) / A. 统一取首个选项字母
    import re

    match = re.match(r"^(?:\d+\s*)?([A-O])(?:\b|[).:：、])", text, re.IGNORECASE)
    if match:
        return match.group(1).upper()
    return " ".join(text.split()).casefold()


@router.post("/{document_id}/sections/{part_index}/submit")
def submit_exam_section(
    document_id: str,
    part_index: int,
    body: ExamSubmitIn,
    db: Session = Depends(get_db),
):
    """单独给一个大题判分，不要求整卷做完，也不写整卷考试历史。"""
    _owned_document(db, document_id)
    paper = db.query(ExamPaper).filter(ExamPaper.document_id == document_id).first()
    if paper is None:
        raise HTTPException(status_code=404, detail="这份资料还不是试卷")
    layout = json.loads(paper.layout_json or "[]")
    section = next(
        (item for item in layout if int(item.get("part_index", -1)) == int(part_index)),
        None,
    )
    if section is None:
        raise HTTPException(status_code=404, detail="试卷没有这个部分")
    qids = [str(qid) for qid in (section.get("question_ids") or [])]
    questions = {
        q.id: q
        for q in db.query(GlobalQuestion).filter(GlobalQuestion.id.in_(qids)).all()
    } if qids else {}
    correct = wrong = unknown = unanswered = 0
    details = []
    section_questions = [questions[qid] for qid in qids if qid in questions]
    start = _section_start(section, section_questions)
    for index, qid in enumerate(qids):
        question = questions.get(qid)
        if question is None:
            continue
        raw = str(body.answers.get(qid, "") or "").strip()
        expected = _norm_answer(question.answer)
        if not raw:
            status = "unanswered"
            unanswered += 1
        elif not expected:
            status = "unknown"
            unknown += 1
        elif _norm_answer(raw) == expected:
            status = "correct"
            correct += 1
        else:
            status = "wrong"
            wrong += 1
        details.append({
            "question_id": qid,
            "number": (start + index) if start is not None else index + 1,
            "status": status,
            "user_answer": raw,
            "expected_answer": expected,
        })
    total = len(qids)
    score = round(correct / total * 100) if total else 0
    return {
        "part_index": part_index,
        "title": section.get("title") or "",
        "total": total,
        "correct": correct,
        "wrong": wrong,
        "unknown": unknown,
        "unanswered": unanswered,
        "score": score,
        "details": details,
    }


@router.post("/{document_id}/submit")
async def submit_exam_paper(
    document_id: str, body: ExamSubmitIn, db: Session = Depends(get_db)
):
    """整卷交卷：一次性建 deferred 会话、写全部答案、统一判分、写考试历史。"""
    doc = _owned_document(db, document_id)
    paper = db.query(ExamPaper).filter(ExamPaper.document_id == document_id).first()
    if paper is None:
        raise HTTPException(status_code=404, detail="这份资料还不是试卷")
    question_ids = _question_ids(db, paper, document_id)
    if not question_ids:
        raise HTTPException(status_code=400, detail="试卷还没有导入题目")

    session = quiz_service.create_session(
        db,
        document_id=document_id,
        question_ids=question_ids,
        title=paper.title,
        filter_mode="all",
        resume=False,
        mode="deferred",
    )
    started_at = datetime.now(timezone.utc)
    for qid in question_ids:
        answer = body.answers.get(qid)
        if answer is None:
            continue
        await quiz_service.submit_answer(
            db,
            session,
            question_id=qid,
            user_answer=answer,
            status_hint=None,
            time_spent_seconds=0,
            request_ai_grade=False,
            defer_grade=True,
        )
    await quiz_service.grade_all(db, session)
    session = quiz_service.complete_session(db, session)

    answers = db.query(QuizAnswer).filter(QuizAnswer.session_id == session.id).all()
    correct = sum(1 for a in answers if a.status == "correct")
    wrong = sum(1 for a in answers if a.status == "wrong")
    unknown = sum(1 for a in answers if a.status == "unknown")
    total = len(question_ids)
    score = round(correct / total * 100) if total else 0
    attempt = save_exam_attempt(
        db,
        attempt_id=session.id,
        document_id=document_id,
        paper_import_id=paper.id,
        title=paper.title,
        total_questions=total,
        correct_count=correct,
        wrong_count=wrong,
        unknown_count=unknown,
        score=score,
        max_score=100,
        started_at=started_at,
        submitted_at=datetime.now(timezone.utc),
    )
    return {
        "session_id": session.id,
        "attempt_id": attempt.id,
        "total": total,
        "correct": correct,
        "wrong": wrong,
        "unknown": unknown,
        "unanswered": total - len(answers),
        "score": score,
    }
