"""旧英语插件试卷数据 → 主程序通用 ExamPaper。

旧数据在 ``plugin_data(plugin_id='english', namespace='papers', record_id=document_id)``。
这里只迁移可确认的文档，幂等；找不到 document 的记录保留不删，避免误删。
"""

from __future__ import annotations

import json
import logging

from sqlalchemy.orm import Session

from ..models import Document, ExamPaper, PluginData
from .exam_paper_import import import_extracted_paper

logger = logging.getLogger(__name__)

LEGACY_PLUGIN_ID = "english"
LEGACY_NAMESPACE = "papers"


def migrate_legacy_english_papers(db: Session) -> dict:
    rows = (
        db.query(PluginData)
        .filter(
            PluginData.plugin_id == LEGACY_PLUGIN_ID,
            PluginData.namespace == LEGACY_NAMESPACE,
            PluginData.deleted == 0,
        )
        .all()
    )
    migrated = 0
    skipped = 0
    failed = 0
    for row in rows:
        if db.get(ExamPaper, row.record_id) is not None:
            skipped += 1
            continue
        doc = db.get(Document, row.record_id)
        if doc is None:
            skipped += 1
            continue
        try:
            payload = json.loads(row.payload or "{}")
        except (TypeError, ValueError):
            failed += 1
            continue
        if not isinstance(payload, dict):
            failed += 1
            continue
        questions = payload.get("questions")
        if not isinstance(questions, list) or not questions:
            skipped += 1
            continue
        try:
            import_extracted_paper(
                db,
                document_id=doc.id,
                title=str(payload.get("title") or doc.display_name or "英语试卷"),
                parts=[
                    {
                        "part_index": 0,
                        "kind": "material",
                        "title": str(payload.get("title") or ""),
                        "questions": questions,
                    }
                ],
                subject="english",
                source_sha256=payload.get("source_sha256"),
            )
            migrated += 1
        except Exception:  # noqa: BLE001 - 单条失败不能中断整批
            logger.warning("迁移旧英语试卷失败 doc=%s", row.record_id, exc_info=True)
            failed += 1
    return {"migrated": migrated, "skipped": skipped, "failed": failed, "total": len(rows)}
