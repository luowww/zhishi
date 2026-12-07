"""云端笔记映射（回归：_note_out 是模块级函数，不能当 NoteService 方法调）。

背景：``cloud_read._note_to_local`` 曾写成 ``note_service._note_out(local)``，
而 ``_note_out`` 是 note.py 里的模块级函数 → AttributeError，导致
/notes、/notes/folders、/notes/tip-tags 三个接口全 500（笔记页打不开）。
"""

from __future__ import annotations

from datetime import datetime

from src.models import UserNote
from src.services import cloud_read


def _cloud_note(**over) -> dict:
    payload = {
        "id": "note-cloud-1",
        "title": "云端标题",
        "content_md": "云端正文",
        "note_type": "manual",
        "document_id": None,
        "tags": ["a", "b"],
        "page_number": 2,
        "created_at": "2026-12-05T10:00:00",
        "updated_at": "2026-12-05T10:00:00",
    }
    payload.update(over)
    return payload


def test_cloud_note_maps_without_local_copy(db):
    item = cloud_read._note_to_local(db, _cloud_note())

    assert item["id"] == "note-cloud-1"
    assert item["title"] == "云端标题"
    assert item["content_md"] == "云端正文"
    assert item["tags"] == ["a", "b"]
    # 云端没给 folder 时按类型落到默认文件夹
    assert item["folder"] == "我的笔记"


def test_cloud_note_falls_back_to_local_fields(db):
    db.add(
        UserNote(
            id="note-cloud-2",
            user_id=1,
            title="本地标题",
            content_md="本地正文",
            note_type="manual",
            folder="我的笔记",
            created_at=datetime(2026, 12, 5, 9, 0, 0),
        )
    )
    db.commit()

    # 云端这条没有 tags 字段 → 用本地副本补齐（本地也没有则空列表）
    item = cloud_read._note_to_local(db, _cloud_note(id="note-cloud-2", tags=None))

    assert item["id"] == "note-cloud-2"
    assert item["tags"] == []
    # 云端给了 title 就用云端的
    assert item["title"] == "云端标题"


def test_cloud_tip_goes_to_tip_folder(db):
    item = cloud_read._note_to_local(db, _cloud_note(id="tip-1", note_type="tip"))
    assert item["folder"] == "tip"
