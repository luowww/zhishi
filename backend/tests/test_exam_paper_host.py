"""主程序通用试卷：抽取结果导入题库 + 试卷排版 + 同步入队。"""

from __future__ import annotations

import json

from src.models import (
    ExamPaper,
    GlobalQuestion,
    QuestionMaterial,
    SyncOutbox,
)
from src.services.exam_paper_import import import_extracted_paper


PARTS = [
    {
        "part_index": 0,
        "kind": "listening",
        "title": "Section A Listening",
        "pages": [1, 2],
        "material": {"title": "Listening", "content": "", "audio_ref": None},
        "questions": [
            {
                "number": 1,
                "stem": "What does the man want?",
                "question_type": "single_choice",
                "options": [{"key": "A", "text": "Coffee"}, {"key": "B", "text": "Tea"}],
                "answer": "A",
                "page_number": 1,
            }
        ],
    },
    {
        "part_index": 1,
        "kind": "reading",
        "title": "Section B Reading",
        "pages": [2, 3],
        "material": {
            "title": "Passage 1",
            "content": "A short passage about travel.",
            "pages": [2, 3],
        },
        "questions": [
            {
                "number": 2,
                "stem": "What is the passage about?",
                "question_type": "reading",
                "options": [{"key": "A", "text": "Travel"}],
                "answer": "A",
                "page_number": 2,
            },
            {
                "number": 3,
                "stem": "The word 'trip' means ___.",
                "question_type": "fill_blank",
                "answer": "journey",
                "page_number": 3,
            },
        ],
    },
]


def test_import_extracted_paper_creates_generic_paper(db):
    result = import_extracted_paper(
        db,
        document_id="doc_test",
        title="2010 英语真题",
        parts=PARTS,
        subject="english",
    )
    assert result["question_count"] == 3
    assert result["section_count"] == 2

    paper = db.get(ExamPaper, "doc_test")
    assert paper is not None
    assert paper.subject == "english"
    layout = json.loads(paper.layout_json)
    assert [s["kind"] for s in layout] == ["listening", "reading"]
    assert len(layout[1]["question_ids"]) == 2
    material = db.get(QuestionMaterial, layout[1]["material_id"])
    assert material is not None
    assert material.content == "A short passage about travel."
    assert db.query(GlobalQuestion).filter(GlobalQuestion.id.in_(layout[1]["question_ids"])).count() == 2

    # 排版/试卷变更要进同步 outbox（跨端）
    tables = {row.table_name for row in db.query(SyncOutbox).all()}
    assert "exam_papers" in tables


def test_host_material_kind_is_registered():
    from src.services.material_pipeline import _handler_for, _kind_entries

    kinds = {k["kind_id"] for k in _kind_entries()}
    assert "exam_paper" in kinds
    dispatch = _handler_for("exam_paper")
    assert dispatch is not None
    assert dispatch["plugin_id"] == "__host__"
    assert callable(dispatch["handler"])


def test_import_extracted_paper_is_idempotent(db):
    first = import_extracted_paper(db, document_id="doc_test", title="卷", parts=PARTS)
    second = import_extracted_paper(db, document_id="doc_test", title="卷", parts=PARTS)
    assert first["question_count"] == second["question_count"] == 3
    assert db.query(ExamPaper).count() == 1
    # 夹具自带 1 道题，导入新增 3 道；重复导入不新增
    assert db.query(GlobalQuestion).count() == 4
