"""英语插件：听力材料托管。

试卷本身是主程序通用类型；本插件只保存「哪份卷子的哪个 section 用哪个音频」
并提供听力页。音频二进制走主程序媒体 URL（可 Range 播放）。
"""

from __future__ import annotations

from typing import Optional

from pydantic import BaseModel
from sqlalchemy.orm import Session
from fastapi import Depends

from ....core.database import get_db
from ....models import ExamPaper

NAMESPACE = "listening"


class ListeningBindIn(BaseModel):
    paper_id: str
    section_id: str
    media_url: str
    title: str | None = None
    transcript: str | None = None
    duration: int | None = None


class ListeningUnit(BaseModel):
    paper_id: str
    section_id: str
    media_url: str
    title: str | None = None
    transcript: str | None = None
    duration: int | None = None


def _payload(api, paper_id: str) -> dict:
    current = api.data.get(NAMESPACE, paper_id) or {}
    if not isinstance(current, dict):
        current = {}
    units = current.get("units")
    if not isinstance(units, list):
        units = []
    return {"paper_id": paper_id, "title": current.get("title") or "", "units": units}


def _list_units(api, paper_id: Optional[str] = None) -> list[dict]:
    if paper_id:
        return _payload(api, paper_id)["units"]
    rows = api.data.list(NAMESPACE, limit=500) or []
    out: list[dict] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        for unit in row.get("units") or []:
            if isinstance(unit, dict):
                out.append(unit)
    return out


def build_routes(api):
    """由 register() 注入 plugin api，闭包读写本插件的 api.data。"""

    def list_listening(paper_id: str = "") -> dict:
        units = _list_units(api, paper_id or None)
        return {"units": units, "total": len(units), "ok": True}

    def bind_listening(body: ListeningBindIn, db: Session = Depends(get_db)) -> dict:
        paper = db.get(ExamPaper, body.paper_id) or (
            db.query(ExamPaper).filter(ExamPaper.document_id == body.paper_id).first()
        )
        if paper is None:
            return {"ok": False, "error": "试卷不存在"}
        payload = _payload(api, paper.id)
        payload["title"] = payload.get("title") or paper.title
        units = [u for u in payload["units"] if isinstance(u, dict) and u.get("section_id") != body.section_id]
        units.append(
            {
                "paper_id": paper.id,
                "section_id": body.section_id,
                "media_url": body.media_url,
                "title": body.title or "",
                "transcript": body.transcript or "",
                "duration": body.duration,
            }
        )
        payload["units"] = units
        api.data.set(NAMESPACE, paper.id, payload)
        return {"ok": True, "unit": units[-1], "count": len(units)}

    def get_paper_listening(paper_id: str) -> dict:
        return {"ok": True, "paper_id": paper_id, "units": _list_units(api, paper_id)}

    return [
        ("/listening", list_listening, ("GET",)),
        ("/listening/bind", bind_listening, ("POST",)),
        ("/listening/{paper_id}", get_paper_listening, ("GET",)),
    ]


def page_layout() -> dict:
    return {
        "type": "grid",
        "columns": 1,
        "children": [
            {"type": "heading", "text": "英语听力", "level": 2},
            {
                "type": "text",
                "text": "这里托管英语试卷的听力材料。上传试卷被识别为英语后，可在试卷页上传听力；"
                "这里按试卷列出已绑定的音频，可播放、看文字稿。",
            },
            {
                "type": "list",
                "source": {"route": "/listening", "method": "GET", "items_path": "units"},
                "empty": "还没有上传听力材料。",
                "item": {
                    "title": "title",
                    "subtitle": "paper_id",
                    "badge": "section_id",
                },
            },
        ],
    }
