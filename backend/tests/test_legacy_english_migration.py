"""旧英语试卷迁移 + 主程序整卷交卷。"""

from __future__ import annotations

import asyncio
import json

from src.api.exam_papers import ExamSubmitIn, submit_exam_paper
from src.models import ExamPaper, GlobalQuestion, PluginData
from src.services.legacy_english_paper_migration import migrate_legacy_english_papers


def _layout(question_ids: list[str]) -> str:
    return json.dumps(
        [
            {
                "part_index": 0,
                "kind": "material",
                "title": "Section",
                "material_id": None,
                "question_ids": question_ids,
            }
        ],
        ensure_ascii=False,
    )


def test_submit_exam_paper_grades_and_writes_attempt(db):
    db.add(
        GlobalQuestion(
            id="q_exam_choice",
            content_hash="hash-exam-choice",
            stem="Choose A",
            question_type="single_choice",
            options=json.dumps([{"key": "A", "text": "right"}, {"key": "B", "text": "wrong"}]),
            answer="A",
            source_type="textbook",
        )
    )
    db.add(
        ExamPaper(
            id="doc_test",
            document_id="doc_test",
            title="测试试卷",
            subject="english",
            layout_json=_layout(["q_exam_choice"]),
            status="ready",
        )
    )
    db.commit()
    result = asyncio.run(
        submit_exam_paper("doc_test", ExamSubmitIn(answers={"q_exam_choice": "A"}), db=db)
    )
    assert result["total"] == 1
    assert result["correct"] == 1
    assert result["score"] == 100
    from src.models import ExamAttempt

    attempt = db.get(ExamAttempt, result["attempt_id"])
    assert attempt is not None
    assert attempt.score == 100


def test_migrate_legacy_english_paper(db):
    db.add(
        PluginData(
            plugin_id="english",
            namespace="papers",
            record_id="doc_test",
            payload=json.dumps(
                {
                    "title": "旧英语卷",
                    "source_sha256": "abc",
                    "questions": [
                        {
                            "stem": "旧题 1+1=?",
                            "question_type": "fill_blank",
                            "answer": "2",
                            "page_number": 1,
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            size_bytes=10,
        )
    )
    db.commit()
    result = migrate_legacy_english_papers(db)
    assert result["migrated"] == 1
    paper = db.get(ExamPaper, "doc_test")
    assert paper is not None
    assert paper.subject == "english"
    assert db.query(GlobalQuestion).filter(GlobalQuestion.stem == "旧题 1+1=?").count() == 1
    again = migrate_legacy_english_papers(db)
    assert again["migrated"] == 0
