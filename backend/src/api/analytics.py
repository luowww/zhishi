"""学习分析 + 笔记 API。"""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..schemas import ai as ai_schemas
from ..schemas import learning as l_schemas
from ..services.analytics import analytics_service
from ..services.note import note_service

router = APIRouter(prefix="/api/v1", tags=["analytics"])


@router.get("/analytics/stats")
def stats(db: Session = Depends(get_db)):
    return analytics_service.get_stats(db)


@router.get("/analytics/tag-stats")
def tag_stats(document_id: Optional[str] = None, db: Session = Depends(get_db)):
    return analytics_service.get_tag_stats(db, document_id)


@router.get("/analytics/activity")
def activity(db: Session = Depends(get_db)):
    return analytics_service.get_activity(db)


@router.post("/analytics/activity")
def report_activity(body: l_schemas.ReportActivityIn, db: Session = Depends(get_db)):
    return analytics_service.report_activity(db, body.seconds)


@router.get("/analytics/streak")
def streak(db: Session = Depends(get_db)):
    return analytics_service.get_streak(db)


@router.post("/analytics/learning-report")
async def learning_report(db: Session = Depends(get_db)):
    from ..services.report import report_service
    report, saved = await report_service.generate_report(db)
    return {"report": report, "saved_to_notes": saved}


# ---- 笔记 ----

@router.post("/notes/tips", response_model=ai_schemas.NoteItem)
def save_tip(body: ai_schemas.NoteTipCreate, db: Session = Depends(get_db)):
    note = note_service.save_tip(
        db,
        document_id=body.document_id,
        page_number=body.page_number,
        title=body.title,
        content=body.content,
        tags=body.tags,
    )
    from ..services.cloud_note import push_note

    push_note(db, note.id)
    return note_service.note_to_item(db, note)


@router.post("/notes", response_model=ai_schemas.NoteItem)
def create_note(body: ai_schemas.NoteCreate, db: Session = Depends(get_db)):
    note = note_service.create_note(
        db,
        title=body.title,
        content_md=body.content_md,
        folder=body.folder,
        document_id=body.document_id,
        page_number=body.page_number,
        tags=body.tags,
        is_draft=body.is_draft,
    )
    # 写侧上云：读侧走远端，不上传另一台设备就看不到这条笔记
    from ..services.cloud_note import push_note

    push_note(db, note.id)
    return note_service.note_to_item(db, note)


@router.get("/notes", response_model=ai_schemas.NoteListResult)
def list_notes(
    document_id: Optional[str] = None,
    note_type: Optional[str] = None,
    folder: Optional[str] = None,
    limit: int = 100,
    db: Session = Depends(get_db),
):
    # 读侧走远端：笔记以云端为准（未登录/不可用自动回退本地）
    from ..services import cloud_read

    cloud = cloud_read.list_notes(db, limit=0)
    if cloud is not None:
        notes = cloud["notes"]
        if document_id:
            notes = [n for n in notes if n.get("document_id") == document_id]
        if note_type:
            notes = [n for n in notes if n.get("note_type") == note_type]
        if folder:
            notes = [n for n in notes if (n.get("folder") or "我的笔记") == folder]
        return {"notes": notes[:limit], "total": len(notes)}

    return note_service.list_notes(
        db, document_id=document_id, note_type=note_type, folder=folder, limit=limit
    )


@router.get("/notes/tip-tags", response_model=ai_schemas.TipTagList)
def list_tip_tags(db: Session = Depends(get_db)):
    from ..services import cloud_read

    cloud = cloud_read.list_notes(db, limit=0)
    if cloud is not None:
        tags: list[str] = []
        seen: set[str] = set()
        for note in cloud["notes"]:
            if note.get("note_type") not in ("tip", "question_reflection"):
                continue
            for tag in note.get("tags") or []:
                if tag not in seen:
                    seen.add(tag)
                    tags.append(tag)
        return {"tags": tags}
    return {"tags": note_service.list_tip_tags(db)}


@router.get("/notes/folders", response_model=ai_schemas.NoteFolderList)
def list_note_folders(db: Session = Depends(get_db)):
    from ..services import cloud_read

    local_folders = note_service.list_folders(db)
    cloud = cloud_read.list_notes(db, limit=0)
    if cloud is None:
        return {"folders": local_folders}
    counts: dict[str, int] = {}
    for note in cloud["notes"]:
        if note.get("note_type") in ("tip", "question_reflection"):
            continue
        name = note.get("folder") or "我的笔记"
        counts[name] = counts.get(name, 0) + 1
    names = {item["name"] for item in local_folders} | set(counts) | {"我的笔记"}
    ordered = sorted(names, key=lambda name: (-counts.get(name, 0), name))
    return {"folders": [{"name": name, "count": counts.get(name, 0)} for name in ordered]}


@router.post("/notes/folders")
def create_note_folder(body: ai_schemas.NoteFolderCreate, db: Session = Depends(get_db)):
    """新建（可为空的）笔记文件夹，之后可在选择列表里选到。"""
    name = note_service.create_folder(db, body.name)
    if not name:
        raise HTTPException(status_code=400, detail="文件夹名不能为空")
    return {"name": name}


@router.get("/notes/tips/{document_id}", response_model=ai_schemas.NoteListResult)
def list_tips(document_id: str, db: Session = Depends(get_db)):
    from ..services import cloud_read

    cloud = cloud_read.list_notes(db, limit=0)
    if cloud is not None:
        items = [
            n for n in cloud["notes"]
            if n.get("document_id") == document_id
            and n.get("note_type") in ("tip", "question_reflection")
        ]
        note_service._attach_question_brief(db, items)
        return {"notes": items, "total": len(items)}
    return note_service.list_tips(db, document_id)


@router.patch("/notes/{note_id}", response_model=ai_schemas.NoteItem)
def update_note(note_id: str, body: ai_schemas.NoteUpdate, db: Session = Depends(get_db)):
    note = note_service.update_note(
        db,
        note_id,
        title=body.title,
        content_md=body.content_md,
        folder=body.folder,
        document_id=body.document_id,
        page_number=body.page_number,
        tags=body.tags,
        is_draft=body.is_draft,
    )
    if not note:
        # 本地没有（另一台设备刚建的笔记）→ 直接改云端
        from ..services.cloud_note import update_note_cloud

        merged = update_note_cloud(
            db,
            note_id,
            {
                "title": body.title,
                "content_md": body.content_md,
                "folder": body.folder,
                "document_id": body.document_id,
                "page_number": body.page_number,
                "tags": body.tags,
                "is_draft": body.is_draft,
            },
        )
        if merged is None:
            raise HTTPException(status_code=404, detail="笔记不存在")
        return merged
    from ..services.cloud_note import push_note

    push_note(db, note.id)
    return note_service.note_to_item(db, note)


@router.delete("/notes/{note_id}")
def delete_note(note_id: str, db: Session = Depends(get_db)):
    from ..services import cloud_read
    from ..services.cloud_import import push_notes
    from ..services.cloud_note import push_note
    from ..services.sync import _access_token

    if note_service.delete_note(db, note_id):
        push_note(db, note_id, deleted=True)
        return {"ok": True}

    # 本地没有（另一台设备建的笔记）→ 只删云端
    if cloud_read.get_note(db, note_id) is None:
        raise HTTPException(status_code=404, detail="笔记不存在")
    token = _access_token(db)
    if not token:
        raise HTTPException(status_code=404, detail="笔记不存在")
    push_notes(db, deleted_ids=[note_id], token=token)
    return {"ok": True}


@router.get("/notes/{note_id}", response_model=ai_schemas.NoteItem)
def get_note(note_id: str, db: Session = Depends(get_db)):
    from ..services import cloud_read

    cloud = cloud_read.get_note(db, note_id)
    if cloud is not None:
        return cloud
    note = note_service.get_note(db, note_id)
    if not note:
        raise HTTPException(status_code=404, detail="笔记不存在")
    return note_service.note_to_item(db, note)
