"""上传 → 解析 → 入队 的回归测试。

背景（2026-12-04 平板实测）：上传 Markdown 后，云端只有 `document_segments`、
**没有 `documents` 行** —— 另一台设备拉下来就是一堆指向不存在文档的孤儿分段。

原因：`ingest_upload` 有两条解析路径
- `async_parse=True`（PDF）→ `_background_parse`，里面有 `_enqueue_document` / `_enqueue_segments`
- `async_parse=False`（md / txt / docx 等）→ 同步解析，**结尾漏了入队**

这里锁住两条路都要入队。
"""

from __future__ import annotations

from src.models import Document, SyncOutbox
from src.services.kb import kb_service

MD = b"""#  \xe4\xb8\x8a\xe4\xbc\xa0\xe6\xb5\x8b\xe8\xaf\x95

## \xe7\xac\xac\xe4\xb8\x80\xe7\xab\xa0

\xe8\xa1\x8c\xe5\x88\x97\xe5\xbc\x8f\xe7\x9a\x84\xe5\xae\x9a\xe4\xb9\x89\xe3\x80\x82

## \xe7\xac\xac\xe4\xba\x8c\xe7\xab\xa0

\xe5\x88\x9d\xe7\xad\x89\xe8\xa1\x8c\xe5\x8f\x98\xe6\x8d\xa2\xe3\x80\x82
"""


def _outbox_pairs(db):
    return {(r.table_name, r.record_id) for r in db.query(SyncOutbox).all()}


def test_sync_parse_upload_enqueues_document_and_segments(db):
    """md 走同步解析：文档元数据和分段都要进 outbox。"""
    doc = kb_service.ingest_upload(db, filename="上传测试.md", content=MD, async_parse=False)

    stored = db.get(Document, doc.id)
    assert stored is not None
    assert stored.indexing_status == "completed"

    pairs = _outbox_pairs(db)
    assert ("documents", doc.id) in pairs, "文档元数据没入队 —— 其他设备会看不到这本资料"
    seg_ids = {rid for (table, rid) in pairs if table == "document_segments"}
    assert seg_ids, "分段没入队 —— 其他设备拿不到正文"


def test_sync_parse_upload_payload_has_display_name(db):
    """documents 的 outbox payload 要带文件名/状态，否则对端还原不出条目。"""
    import json

    doc = kb_service.ingest_upload(db, filename="带名字.md", content=MD, async_parse=False)
    row = (
        db.query(SyncOutbox)
        .filter(SyncOutbox.table_name == "documents", SyncOutbox.record_id == doc.id)
        .one()
    )
    payload = json.loads(row.payload)
    assert payload.get("display_name") == "带名字.md"
    assert payload.get("indexing_status") == "completed"
