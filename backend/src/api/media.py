"""主程序媒体（听力音频）：上传 / Range 播放。

音频属于试卷资料，不归学科插件；英语插件只保存“哪份卷子哪个 section 用哪个 media”。
"""

from __future__ import annotations

import re
import uuid
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import Response

from ..core.storage import storage

router = APIRouter(prefix="/api/v1/media", tags=["media"])

_AUDIO_MIME = {
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
}
_MAX_BYTES = 200 * 1024 * 1024
_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$")


@router.post("/audio")
async def upload_audio(file: UploadFile = File(...)):
    ext = Path(file.filename or "").suffix.lower()
    if ext not in _AUDIO_MIME:
        raise HTTPException(status_code=400, detail="只支持 mp3/m4a/aac/wav/ogg/opus")
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="空文件")
    if len(content) > _MAX_BYTES:
        raise HTTPException(status_code=400, detail="音频超过 200MB")
    name = f"{uuid.uuid4().hex}{ext}"
    storage.save_upload(name, content)
    return {"id": name, "url": f"/api/v1/media/audio/{name}", "bytes": len(content)}


@router.get("/audio/{name}")
def get_audio(name: str, request: Request):
    if not _NAME_RE.match(name):
        raise HTTPException(status_code=400, detail="非法文件名")
    media_type = _AUDIO_MIME.get(Path(name).suffix.lower())
    if not media_type:
        raise HTTPException(status_code=404, detail="文件不存在")
    data = storage.read_upload(name)
    if data is None:
        raise HTTPException(status_code=404, detail="文件不存在")
    total = len(data)
    range_header = request.headers.get("range") or ""
    if range_header.startswith("bytes="):
        try:
            raw = range_header[6:].split(",")[0]
            start_s, end_s = raw.split("-", 1)
            start = int(start_s) if start_s else max(0, total - int(end_s))
            end = int(end_s) if end_s else total - 1
        except (ValueError, TypeError):
            start, end = 0, total - 1
        start = max(0, min(start, total - 1))
        end = max(start, min(end, total - 1))
        chunk = data[start : end + 1]
        return Response(
            content=chunk,
            status_code=206,
            media_type=media_type,
            headers={
                "Content-Range": f"bytes {start}-{end}/{total}",
                "Accept-Ranges": "bytes",
                "Content-Length": str(len(chunk)),
                "Cache-Control": "private, max-age=86400",
            },
        )
    return Response(
        content=data,
        media_type=media_type,
        headers={"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=86400"},
    )
