"""打开页面先对账：云端更新用云端，本地更新就回推云端。

用户语义：不是「本地为主」，而是「谁新用谁」。原来 `_write_learning_path`
在本地更全/更新时只 return 0 保护本地，**从不回推** —— 另一台设备永远看到旧目录。
"""

from __future__ import annotations

import asyncio
import json

from src.models import DocumentLearningPath
from src.services import sync as sync_mod

DOC = "doc-rw-1"


def _path(chapters: int) -> str:
    return json.dumps(
        {
            "title": "某书",
            "chapters": [
                {"id": f"c{i}", "title": f"第{i}章", "order": i, "key_points": []}
                for i in range(1, chapters + 1)
            ],
        },
        ensure_ascii=False,
    )


def _seed(db, chapters: int) -> DocumentLearningPath:
    row = DocumentLearningPath(
        id="lp-local",
        document_id=DOC,
        path_json=_path(chapters),
        status="generated",
        model="deepseek-v4-flash",
    )
    db.add(row)
    db.commit()
    return row


def test_local_wins_is_queued_for_push(db):
    _seed(db, 36)
    sync_mod._LOCAL_WINS.clear()

    n = sync_mod._write_learning_path(
        db,
        {
            "id": "lp-remote",
            "updated_at": "2026-12-05T09:00:00Z",
            "payload": {
                "document_id": DOC,
                "path_json": _path(2),
                "status": "generated",
            },
            "deleted": False,
        },
    )

    assert n == 0
    assert sync_mod._LOCAL_WINS, "本地更全时必须把本地版本排进回推队列"
    table, rid, payload = sync_mod._LOCAL_WINS[0]
    assert table == "document_learning_paths"
    assert rid == "lp-local"
    assert sync_mod._chapter_count(payload.get("path_json")) == 36
    sync_mod._LOCAL_WINS.clear()


def test_pull_drains_local_wins_into_outbox(db, monkeypatch, tmp_path):
    _seed(db, 36)
    sync_mod._LOCAL_WINS.clear()

    async def fake_request(method, path, *, token=None, **kw):
        return {
            "server_time": "2026-12-05T09:00:10Z",
            "has_more": False,
            "tables": {
                "document_learning_paths": [
                    {
                        "id": "lp-remote",
                        "updated_at": "2026-12-05T09:00:00Z",
                        "payload": {
                            "document_id": DOC,
                            "path_json": _path(2),
                            "status": "generated",
                        },
                        "deleted": False,
                    }
                ]
            },
        }

    monkeypatch.setattr(sync_mod, "_access_token", lambda db: "tok")
    monkeypatch.setattr(sync_mod, "_zhixu_request", fake_request)
    monkeypatch.setattr(
        sync_mod.storage, "document_dir", lambda doc_id: tmp_path / doc_id
    )
    monkeypatch.setattr(sync_mod, "_PULL_DEPTH", [0])

    asyncio.run(
        sync_mod.sync_service.pull(db, tables=["document_learning_paths"])
    )

    from src.models import SyncOutbox

    rows = db.query(SyncOutbox).filter_by(table_name="document_learning_paths").all()
    assert rows, "拉完必须把本地较新的目录入队回推"
    assert any(r.op == "upsert" for r in rows)
