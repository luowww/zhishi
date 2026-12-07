"""书本目录同步：章节更全的一方赢。

实测：同一本书，平板生成 2 章、笔记本生成 36 章；两端各自生成导致本地
updated_at 不同，按时间比较时平板（时钟更快）的 2 章永远压住 36 章，
两端长期不一致。目录是结构化数据，「章多」= 信息更全。
"""

from __future__ import annotations

import json

from src.models import DocumentLearningPath
from src.services import sync as sync_mod

DOC = "doc-lp-1"


def _path(chapters: int, title: str = "某书") -> str:
    return json.dumps(
        {
            "title": title,
            "chapters": [
                {"id": f"c{i}", "title": f"第{i}章", "order": i, "key_points": []}
                for i in range(1, chapters + 1)
            ],
        },
        ensure_ascii=False,
    )


def _record(rid: str, path_json: str, updated_at: str) -> dict:
    return {
        "id": rid,
        "updated_at": updated_at,
        "payload": {
            "document_id": DOC,
            "path_json": path_json,
            "status": "generated",
            "model": "deepseek-v4-flash",
        },
        "deleted": False,
    }


def _seed(db, path_json: str, updated_at: str) -> DocumentLearningPath:
    row = DocumentLearningPath(
        id="lp-local",
        document_id=DOC,
        path_json=path_json,
        status="generated",
        model="deepseek-v4-flash",
    )
    db.add(row)
    db.commit()
    row.updated_at = __import__("datetime").datetime.fromisoformat(
        updated_at.replace("Z", "+00:00")
    ).replace(tzinfo=None)
    db.commit()
    return row


def test_richer_toc_wins_even_if_local_is_newer(db):
    """本地 2 章且时间更新，服务器 36 章更旧 —— 仍应采纳 36 章。"""
    _seed(db, _path(2), "2026-12-05T09:00:00Z")

    n = sync_mod._write_learning_path(
        db, _record("lp-remote", _path(36), "2026-12-05T08:00:00Z")
    )
    db.commit()

    assert n == 1
    row = db.query(DocumentLearningPath).filter_by(document_id=DOC).one()
    assert sync_mod._chapter_count(row.path_json) == 36


def test_poorer_toc_does_not_overwrite_richer_local(db):
    _seed(db, _path(36), "2026-12-05T08:00:00Z")

    n = sync_mod._write_learning_path(
        db, _record("lp-remote", _path(2), "2026-12-05T09:00:00Z")
    )

    assert n == 0
    row = db.query(DocumentLearningPath).filter_by(document_id=DOC).one()
    assert sync_mod._chapter_count(row.path_json) == 36


def test_degraded_remote_toc_is_ignored(db):
    _seed(db, _path(5), "2026-12-05T08:00:00Z")

    degraded = json.dumps(
        {"title": "未识别文档", "chapters": [{"id": "c1", "title": "全文"}]},
        ensure_ascii=False,
    )
    assert sync_mod._write_learning_path(db, _record("lp-x", degraded, "2026-12-05T09:00:00Z")) == 0
