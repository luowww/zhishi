"""pull 必须跟着 has_more 连续拉。

实测：服务器一批最多 500 条，分段 497 条把配额占满后，文档表/墓碑被挤到下一批，
而客户端只拉一批就收工 —— 笔记本少了两本书、删除墓碑也进不来。
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

from src.models import Document
from src.services import sync as sync_mod


def _doc(rid: str, name: str) -> dict:
    return {
        "id": rid,
        "updated_at": "2026-12-05T08:00:00Z",
        "payload": {
            "display_name": name,
            "content_hash": "h" * 32,
            "zone": "study",
            "indexing_status": "completed",
        },
        "deleted": False,
    }


def test_pull_follows_has_more(db, monkeypatch, tmp_path):
    responses = [
        {
            "server_time": "2026-12-05T08:00:10Z",
            "has_more": True,
            "tables": {"documents": [_doc("doc-a", "第一本.pdf")]},
        },
        {
            "server_time": "2026-12-05T08:00:20Z",
            "has_more": False,
            "tables": {"documents": [_doc("doc-b", "第二本.pdf")]},
        },
    ]
    calls: list[dict] = []

    async def fake_request(method, path, *, token=None, **kw):
        calls.append(kw.get("params") or {})
        return responses[min(len(calls) - 1, len(responses) - 1)]

    monkeypatch.setattr(sync_mod, "_access_token", lambda db: "tok")
    monkeypatch.setattr(sync_mod, "_zhixu_request", fake_request)
    monkeypatch.setattr(
        sync_mod.storage, "document_dir", lambda doc_id: tmp_path / doc_id
    )
    monkeypatch.setattr(sync_mod, "_PULL_DEPTH", [0])

    result = asyncio.run(sync_mod.sync_service.pull(db, tables=["documents"]))

    assert len(calls) == 2, "撑满一批后必须继续拉下一批"
    assert db.get(Document, "doc-a") is not None
    assert db.get(Document, "doc-b") is not None
    assert result["tables"]["documents"] == 2


def test_pull_stops_when_no_more(db, monkeypatch, tmp_path):
    calls: list[dict] = []

    async def fake_request(method, path, *, token=None, **kw):
        calls.append(kw.get("params") or {})
        return {
            "server_time": "2026-12-05T08:00:10Z",
            "has_more": False,
            "tables": {"documents": [_doc("doc-c", "第三本.pdf")]},
        }

    monkeypatch.setattr(sync_mod, "_access_token", lambda db: "tok")
    monkeypatch.setattr(sync_mod, "_zhixu_request", fake_request)
    monkeypatch.setattr(
        sync_mod.storage, "document_dir", lambda doc_id: tmp_path / doc_id
    )
    monkeypatch.setattr(sync_mod, "_PULL_DEPTH", [0])

    asyncio.run(sync_mod.sync_service.pull(db, tables=["documents"]))
    assert len(calls) == 1
