"""英语插件：听力材料托管。

试卷本身是主程序通用类型；本插件只保存「哪份卷子的哪个 section 用哪个音频」
并提供听力页。音频二进制走主程序媒体 URL（可 Range 播放）。
"""

from __future__ import annotations

from pathlib import Path

from datetime import datetime, timezone
from typing import Optional

from pydantic import BaseModel
from sqlalchemy.orm import Session
from fastapi import Depends

from ....core.database import get_db
from ....core.config import config
from ....models import ExamPaper
from ....services import asr as asr_service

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
        # data_store.list_records 返回 {"record_id","payload"}；payload 才是插件写入的对象。
        payload = row.get("payload") if isinstance(row.get("payload"), dict) else row
        for unit in payload.get("units") or []:
            if isinstance(unit, dict):
                out.append(unit)
    return out


def _with_created_at(units: list[dict], db: Session) -> list[dict]:
    """旧听力记录没有绑定时间时，用试卷导入时间兜底，避免左侧目录显示 UUID。"""
    papers: dict[str, ExamPaper | None] = {}
    for unit in units:
        if not isinstance(unit, dict) or unit.get("created_at"):
            continue
        paper_id = str(unit.get("paper_id") or "")
        if paper_id not in papers:
            papers[paper_id] = db.get(ExamPaper, paper_id)
        paper = papers[paper_id]
        if paper is not None and paper.imported_at is not None:
            unit["created_at"] = paper.imported_at.replace(tzinfo=timezone.utc).isoformat()
    return units


def _local_audio_units(units: list[dict]) -> list[dict]:
    """听力是设备本地数据：音频文件不在本机的条目不要显示成幽灵记录。"""
    storage_dir = Path(config.storage_dir)
    return [
        unit
        for unit in units
        if isinstance(unit, dict)
        and asr_service.resolve_audio_path(str(unit.get("media_url") or ""), storage_dir)
    ]


def build_routes(api):
    """由 register() 注入 plugin api，闭包读写本插件的 api.data。"""

    def list_listening(paper_id: str = "", db: Session = Depends(get_db)) -> dict:
        units = _local_audio_units(_with_created_at(_list_units(api, paper_id or None), db))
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
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
        )
        payload["units"] = units
        api.data.set(NAMESPACE, paper.id, payload)
        return {"ok": True, "unit": units[-1], "count": len(units)}

    def get_paper_listening(paper_id: str, db: Session = Depends(get_db)) -> dict:
        return {
            "ok": True,
            "paper_id": paper_id,
            "units": _local_audio_units(_with_created_at(_list_units(api, paper_id), db)),
        }

    def _paper_and_units(paper_id: str, db: Session) -> tuple[ExamPaper | None, list[dict]]:
        from ....models import ExamPaper as Paper

        paper = db.get(Paper, paper_id) or (
            db.query(Paper).filter(Paper.document_id == paper_id, Paper.deleted == 0).first()
        )
        if paper is None:
            return None, []
        return paper, _list_units(api, paper.id)

    def get_transcript_endpoint(paper_id: str, section_id: str = "", db: Session = Depends(get_db)) -> dict:
        paper, units = _paper_and_units(paper_id, db)
        if paper is None:
            return {"ok": False, "status": "error", "message": "试卷不存在", "segments": []}
        key = section_id or (str(units[0].get("section_id")) if units else "")
        payload = asr_service.load_transcript(str(paper.id), Path(config.storage_dir))
        return {"ok": True, "section_id": key, **payload}

    def start_transcript_endpoint(paper_id: str, section_id: str = "", db: Session = Depends(get_db)) -> dict:
        paper, units = _paper_and_units(paper_id, db)
        if paper is None:
            return {"ok": False, "status": "error", "message": "试卷不存在", "segments": []}
        unit = next(
            (item for item in units if not section_id or str(item.get("section_id")) == section_id),
            units[0] if units else None,
        )
        if not unit or not unit.get("media_url"):
            return {"ok": False, "status": "error", "message": "这份试卷还没有上传听力", "segments": []}
        audio = asr_service.resolve_audio_path(str(unit["media_url"]), Path(config.storage_dir))
        if audio is None:
            return {"ok": False, "status": "error", "message": "找不到音频文件", "segments": []}
        payload = asr_service.start_transcript(str(paper.id), audio, Path(config.storage_dir))
        return {"ok": True, "section_id": str(unit.get("section_id") or ""), **payload}

    def translate_transcript_endpoint(paper_id: str, db: Session = Depends(get_db)) -> dict:
        paper, _units = _paper_and_units(paper_id, db)
        if paper is None:
            return {"ok": False, "status": "error", "message": "试卷不存在", "segments": []}
        payload = asr_service.translate_cached(str(paper.id), Path(config.storage_dir))
        return {"ok": True, **payload}

    return [
        ("/listening", list_listening, ("GET",)),
        ("/listening/bind", bind_listening, ("POST",)),
        ("/listening/{paper_id}", get_paper_listening, ("GET",)),
        ("/listening/{paper_id}/transcript", get_transcript_endpoint, ("GET",)),
        ("/listening/{paper_id}/transcript", start_transcript_endpoint, ("POST",)),
        ("/listening/{paper_id}/transcript/translate", translate_transcript_endpoint, ("POST",)),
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
                    "audio": "media_url",
                },
            },
        ],
    }
