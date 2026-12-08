"""生词本数据迁移：独立 official 插件 english_wordbook → english 插件。

只复制本地 ``plugin_data`` 行；旧行保留一个版本，确认无误后再由发布流程清理。
"""

from __future__ import annotations

from sqlalchemy.orm import Session

from ..models import PluginData, PluginDataOutbox

LEGACY_PLUGIN_ID = "english_wordbook"
TARGET_PLUGIN_ID = "english"
#: 只迁移生词本自己的命名空间，避免把旧插件其它数据带过来
NAMESPACES = ("words", "session", "meta", "daily")


def migrate_wordbook_data(db: Session) -> dict:
    rows = (
        db.query(PluginData)
        .filter(
            PluginData.plugin_id == LEGACY_PLUGIN_ID,
            PluginData.namespace.in_(NAMESPACES),
            PluginData.deleted == 0,
        )
        .all()
    )
    copied = 0
    skipped = 0
    for row in rows:
        exists = (
            db.query(PluginData)
            .filter(
                PluginData.plugin_id == TARGET_PLUGIN_ID,
                PluginData.namespace == row.namespace,
                PluginData.record_id == row.record_id,
            )
            .first()
        )
        if exists is not None:
            skipped += 1
            continue
        db.add(
            PluginData(
                plugin_id=TARGET_PLUGIN_ID,
                namespace=row.namespace,
                record_id=row.record_id,
                payload=row.payload,
                size_bytes=row.size_bytes,
                schema_version=row.schema_version,
                rev=row.rev,
                updated_at=row.updated_at,
                deleted=0,
            )
        )
        # 新增/更新都要入插件数据同步队列
        enqueue = (
            db.query(PluginDataOutbox)
            .filter(
                PluginDataOutbox.plugin_id == TARGET_PLUGIN_ID,
                PluginDataOutbox.namespace == row.namespace,
                PluginDataOutbox.record_id == row.record_id,
            )
            .first()
        )
        if enqueue is None:
            db.add(
                PluginDataOutbox(
                    plugin_id=TARGET_PLUGIN_ID,
                    namespace=row.namespace,
                    record_id=row.record_id,
                    op="upsert",
                    payload=row.payload,
                    schema_version=row.schema_version,
                    base_rev=0,
                )
            )
        copied += 1
    db.commit()
    return {"copied": copied, "skipped": skipped, "total": len(rows)}
