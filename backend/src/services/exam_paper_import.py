"""主程序试卷导入：抽取结果 parts[] → 材料/题库/试卷排版。

抽取器只负责产出结构化 parts；这里在宿主事务里落库，任何学科插件都不参与。
"""

from __future__ import annotations

import json
import re
from typing import Any

from sqlalchemy.orm import Session

from ..core.errors import AppError
from ..models import Document, QuestionMaterial
from ..models.question import GlobalQuestion, QuestionProvenance, QuestionRef
from .english_paper import save_exam_paper
from .question import question_service

# 抽取器可能返回的学科题型 → 题库现有枚举
_TYPE_MAP = {
    "reading": "single_choice",
    "listening": "single_choice",
    "cloze": "single_choice",
    "grammar": "single_choice",
    # 题库只有这些基础题型：匹配题按单选（每题 A-G 选一个），翻译/写作按填空
    "matching": "single_choice",
    "translation": "fill_blank",
    "writing": "fill_blank",
    "short_answer": "short_answer",
    "fill_blank": "fill_blank",
    "single_choice": "single_choice",
    "multiple_choice": "multiple_choice",
    "judge": "judge",
}


_INLINE_HEADING = re.compile(
    r"\s*(?:#{1,6}\s*)?(?:Text|Section|Part)\s+\d+\b|\s*!\[|\s*##\s*第\s*\d+",
    re.IGNORECASE,
)


def _split_inline_options(stem: str) -> tuple[str, list[dict]]:
    """把题干里拼进来的 [A]...[B]... 拆成 options；砍掉后面误粘的 Text N 正文。"""
    matches = list(re.finditer(r"\[([A-D])\]\s*([^\[]*)", stem or ""))
    if len(matches) < 2:
        return stem, []
    options: list[dict] = []
    for match in matches:
        text = str(match.group(2) or "")
        cut = _INLINE_HEADING.search(text)
        if cut:
            text = text[: cut.start()]
        options.append({"key": match.group(1), "text": text.strip()})
    return stem[: matches[0].start()].strip(), options


def _clean_blanks(text: str) -> str:
    """把 OCR 的空白占位转成试卷里常见的 (1) ______。"""
    cleaned = str(text or "")
    while "\\\\" in cleaned:
        cleaned = cleaned.replace("\\\\", "\\")
    cleaned = cleaned.replace("\\_", "_")
    return re.sub(r"_(\d{1,3})_", r"(\1) ______", cleaned)


def _clean_pages(value: Any) -> list[int]:
    out: set[int] = set()
    for item in value or []:
        try:
            n = int(item)
        except (TypeError, ValueError):
            continue
        if n > 0:
            out.add(n)
    return sorted(out)


def _normalise_question(raw: dict, *, sub_index: int, page: int | None) -> dict:
    qtype = str(raw.get("question_type") or raw.get("type") or "single_choice")
    stem = _clean_blanks(str(raw.get("stem") or raw.get("question") or "").strip())
    options = raw.get("options") or []
    if not options:
        stem, options = _split_inline_options(stem)
        if options:
            qtype = "single_choice"
    return {
        "stem": stem,
        "question_type": _TYPE_MAP.get(qtype, "single_choice"),
        "options": options,
        "answer": raw.get("answer") or "",
        "explanation": raw.get("explanation") or "",
        "tags": raw.get("tags") or [],
        "source_type": "textbook",
        "difficulty": raw.get("difficulty"),
        "page_number": raw.get("page_number") or page,
        "sub_index": raw.get("sub_index") or sub_index,
        "reference_text": raw.get("reference_text") or "",
    }



def _purge_old_questions(db: Session, document_id: str) -> None:
    """重新导入试卷前清掉上一次导入的题，避免反复 reprocess 产生重复题目。"""
    provenance = (
        db.query(QuestionProvenance)
        .filter(QuestionProvenance.document_id == document_id)
        .all()
    )
    question_ids = {str(item.question_id) for item in provenance}
    if not question_ids:
        return
    db.query(QuestionProvenance).filter(
        QuestionProvenance.document_id == document_id
    ).delete(synchronize_session=False)
    db.query(QuestionRef).filter(QuestionRef.document_id == document_id).delete(
        synchronize_session=False
    )
    for question_id in question_ids:
        still_provenance = (
            db.query(QuestionProvenance)
            .filter(QuestionProvenance.question_id == question_id)
            .count()
        )
        still_ref = (
            db.query(QuestionRef).filter(QuestionRef.question_id == question_id).count()
        )
        if not still_provenance and not still_ref:
            db.query(GlobalQuestion).filter(GlobalQuestion.id == question_id).delete(
                synchronize_session=False
            )
    db.flush()

def import_extracted_paper(
    db: Session,
    *,
    document_id: str,
    title: str,
    parts: list[dict],
    subject: str | None = None,
    source_sha256: str | None = None,
) -> dict:
    """把抽取结果导入主程序题库与试卷排版。

    parts: [{part_index, kind, title, material:{content,pages,audio_ref}|str,
             questions:[...]}]
    """
    doc = db.query(Document).filter(Document.id == document_id).first()
    if doc is None:
        raise AppError("资料不存在", status_code=404, code="DOCUMENT_NOT_FOUND")
    _purge_old_questions(db, document_id)

    layout: list[dict] = []
    total_questions = 0
    for index, part in enumerate(parts or []):
        if not isinstance(part, dict):
            continue
        raw_material = part.get("material")
        material = None
        if isinstance(raw_material, str):
            raw_material = {"content": raw_material}
        material_id = None
        if isinstance(raw_material, dict):
            content = _clean_blanks(str(raw_material.get("content") or "").strip())
            audio_ref = raw_material.get("audio_ref") or part.get("audio_ref")
            if content or audio_ref:
                material, _ = question_service.get_or_create_material(
                    db,
                    doc,
                    kind=str(part.get("kind") or "material")[:20],
                    title=str(raw_material.get("title") or part.get("title") or "")[:200],
                    content=content,
                    pages=_clean_pages(raw_material.get("pages") or part.get("pages")),
                    audio_ref=audio_ref,
                )
                material_id = material.id

        question_ids: list[str] = []
        for sub_index, raw_q in enumerate(part.get("questions") or [], start=1):
            if not isinstance(raw_q, dict):
                continue
            payload = _normalise_question(
                raw_q,
                sub_index=sub_index,
                page=_clean_pages(raw_q.get("pages") or raw_q.get("page_numbers"))[0]
                if _clean_pages(raw_q.get("pages") or raw_q.get("page_numbers"))
                else None,
            )
            if not payload["stem"]:
                continue
            if material_id:
                payload["material_id"] = material_id
            gq, _ = question_service.store_question(db, doc, payload)
            question_ids.append(gq.id)
            total_questions += 1

        section_pages = _clean_pages(part.get("pages"))
        layout.append(
            {
                "part_index": int(part.get("part_index") or index),
                "kind": str(part.get("kind") or "material")[:20],
                "title": str(part.get("title") or "")[:200],
                "material_id": material_id,
                "question_ids": question_ids,
                "listening_ref": part.get("listening_ref"),
                "page_start": section_pages[0] if section_pages else None,
                "page_end": section_pages[-1] if section_pages else None,
            }
        )

    db.commit()
    save_exam_paper(
        db,
        document_id=document_id,
        title=title or doc.display_name or "试卷",
        layout=layout,
        source_sha256=source_sha256,
        subject=subject or "generic",
        status="ready",
    )
    return {
        "document_id": document_id,
        "title": title,
        "question_count": total_questions,
        "section_count": len(layout),
        "subject": subject,
    }
