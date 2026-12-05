"""连续拉取必须沿用上一批的游标。

实测：`_pull_cursor` 有「本地某张表为空 → 本轮全量」的规则（防止漏掉比游标
更早的行）。续拉时若重新算游标，又会重置成全量 → 每次 pull 都返回同一批
21 文档 / 10437 分段，新书和目录永远进不来。
"""

from __future__ import annotations

import asyncio

from src.services import sync as sync_mod


def _doc(rid: str, name: str) -> dict:
    return {
        "id": rid,
        "updated_at": "2026-12-05T08:00:00Z",
        "payload": {"display_name": name, "content_hash": "h" * 32, "zone": "study"},
        "deleted": False,
    }


def test_continuation_uses_cursor_from_previous_batch(db, monkeypatch, tmp_path):
    seen_since: list[str | None] = []
    responses = [
        {
            "server_time": "2026-12-05T08:00:10Z",
            "has_more": True,
            "tables": {"documents": [_doc("doc-a", "第一本.pdf")]},
        },
        {
            "server_time": "2026-12-05T08:10:10Z",
            "has_more": False,
            "tables": {"documents": [_doc("doc-b", "第二本.pdf")]},
        },
    ]

    async def fake_request(method, path, *, token=None, **kw):
        params = kw.get("params") or {}
        seen_since.append(params.get("since"))
        return responses[min(len(seen_since) - 1, len(responses) - 1)]

    # 本地表为空 → _pull_cursor 会返回 None（全量）
    monkeypatch.setattr(sync_mod, "_access_token", lambda db: "tok")
    monkeypatch.setattr(sync_mod, "_zhixu_request", fake_request)
    monkeypatch.setattr(
        sync_mod.storage, "document_dir", lambda doc_id: tmp_path / doc_id
    )
    monkeypatch.setattr(sync_mod, "_PULL_DEPTH", [0])
    monkeypatch.setattr(sync_mod.sync_service, "_pull_cursor", lambda db, tables: None)

    asyncio.run(sync_mod.sync_service.pull(db, tables=["documents"]))

    assert len(seen_since) == 2
    assert seen_since[0] is None, "第一批可以是全量"
    # 第二批必须从上批 cursor 继续（server_time - 60s），而不是再次全量
    assert seen_since[1] == "2026-12-05T08:00:10Z" or (
        seen_since[1] is not None and seen_since[1] < "2026-12-05T08:10:10Z"
    )
