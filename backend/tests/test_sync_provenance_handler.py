"""question_provenance 写回的两条分支（回归：row 未定义会让整表游标卡死）。

背景：一次重构把 ``row = db.get(QuestionProvenance, rid)`` 删掉了，函数里提前
引用 ``row`` → 每次写回抛 UnboundLocalError。配合「写回失败的表不推进游标」，
这一个 bug 会让 question_provenance 每轮同步都被重拉、且永远同步不完。
"""

from __future__ import annotations

from src.models import QuestionProvenance
from src.services import sync as sync_mod


def _record(rid: str, *, deleted: bool = False) -> dict:
    return {
        "id": rid,
        "deleted": deleted,
        "payload": {
            "id": rid,
            "question_id": "q-prov-1",
            "document_id": "doc-prov-1",
            "segment_id": None,
            "page_number": 3,
            "excerpt": "题干片段",
        },
    }


def test_provenance_upsert_writes_row(db):
    written = sync_mod._write_question_provenance(db, _record("prov-1"))
    db.commit()

    assert written == 1
    row = db.get(QuestionProvenance, "prov-1")
    assert row is not None
    assert str(row.question_id) == "q-prov-1"
    assert str(row.document_id) == "doc-prov-1"


def test_provenance_delete_removes_row(db):
    sync_mod._write_question_provenance(db, _record("prov-2"))
    db.commit()
    assert db.get(QuestionProvenance, "prov-2") is not None

    written = sync_mod._write_question_provenance(db, {"id": "prov-2", "deleted": True})
    db.commit()

    assert written == 1
    assert db.get(QuestionProvenance, "prov-2") is None


def test_provenance_delete_missing_row_is_noop(db):
    written = sync_mod._write_question_provenance(db, {"id": "prov-absent", "deleted": True})
    assert written == 0
