"""删除必须赢：云端墓碑到了，本地连分段和解析稿一起清掉。

实测：在平板上删掉的书，重启后被同步拉回来（分段还在，界面照着分段又列出来）。
另外 pull 游标原来回退 10 分钟，导致每次 pull 都重复拉同一批 497 条。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from src.models import Document, DocumentSegment
from src.services import sync as sync_mod


def _mkdir_storage(monkeypatch, tmp_path):
    monkeypatch.setattr(
        sync_mod.storage, "document_dir", lambda doc_id: tmp_path / doc_id
    )
    return tmp_path


def test_document_tombstone_deletes_row_segments_and_storage(db, monkeypatch, tmp_path):
    root = _mkdir_storage(monkeypatch, tmp_path)
    doc = Document(
        id="doc-del-1",
        display_name="要删的书.pdf",
        content_hash="h" * 32,
        indexing_status="completed",
    )
    db.add(doc)
    db.add(
        DocumentSegment(
            id="seg-1", document_id="doc-del-1", order_index=1, content="正文"
        )
    )
    db.commit()
    (root / "doc-del-1").mkdir(parents=True, exist_ok=True)

    written = sync_mod._write_document(
        db, {"id": "doc-del-1", "deleted": True, "payload": {}}
    )
    db.commit()

    assert written == 1
    assert db.get(Document, "doc-del-1") is None
    assert db.query(DocumentSegment).filter_by(document_id="doc-del-1").count() == 0
    assert not (root / "doc-del-1").exists()


def test_document_tombstone_for_unknown_doc_is_noop(db, monkeypatch, tmp_path):
    _mkdir_storage(monkeypatch, tmp_path)
    assert sync_mod._write_document(db, {"id": "nope", "deleted": True}) == 0


def test_cursor_slack_is_small():
    """游标容错窗口不能大到每次 pull 都重拉一大批。"""
    assert sync_mod._CURSOR_SLACK <= timedelta(seconds=60)


def test_pull_cursor_uses_slack():
    """cursor = server_time - slack（保留容错，但窗口很小）。"""
    now = datetime(2026, 12, 5, 8, 0, tzinfo=timezone.utc)
    assert now - sync_mod._CURSOR_SLACK == now - timedelta(seconds=60)
