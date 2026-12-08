"""生词本数据迁移到 english 插件。"""

from __future__ import annotations

from src.models import PluginData, PluginDataOutbox
from src.services.wordbook_migration import migrate_wordbook_data


def test_migrate_wordbook_rows_into_english(db):
    db.add(
        PluginData(
            plugin_id="english_wordbook",
            namespace="words",
            record_id="benefit",
            payload='{"word":"benefit","meaning":"好处"}',
            size_bytes=30,
        )
    )
    db.commit()
    result = migrate_wordbook_data(db)
    assert result["copied"] == 1
    row = db.get(PluginData, ("english", "words", "benefit"))
    assert row is not None
    assert "benefit" in row.payload
    outbox = (
        db.query(PluginDataOutbox)
        .filter(PluginDataOutbox.plugin_id == "english", PluginDataOutbox.record_id == "benefit")
        .first()
    )
    assert outbox is not None
    # 幂等
    again = migrate_wordbook_data(db)
    assert again["copied"] == 0
