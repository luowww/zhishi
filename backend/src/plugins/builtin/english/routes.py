"""英语插件的 HTTP 接口。

最终路径都是 ``/api/v1/plugins/english/<path>``（前缀由 ``registry.mount_routes`` 加）：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | ``/dict?word=`` | 查音标 + 中文释义（前端 hover / 点开时才查） |
| POST | ``/dict/batch`` | 批量查词（卷面预热，命中缓存的不再请求） |
| GET | ``/papers`` | 卷子列表 |
| POST | ``/papers`` | 把一份已上传的知识库文档登记成卷子 |
| GET | ``/papers/{paper_id}`` | 卷子实体（含 ``extensions.english.paper``） |
| DELETE | ``/papers/{paper_id}`` | 删除卷子（含听力音频） |
| POST | ``/papers/{paper_id}/audio`` | 上传听力音频（multipart） |
| GET | ``/papers/{paper_id}/audio/{audio_id}`` | 播放/下载听力音频 |

卷面文件本身走现成的 ``POST /api/v1/kb/upload``（PDF/图片 → 解析稿 + 分页），
这里只做「文档 → 卷子」的关联，不重复造上传链路。
"""

from __future__ import annotations

from fastapi import Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ....core.database import get_db
from ....models import Document
from ...hooks import emit_entity
from . import papers
from .dict import lookup, lookup_many, stats as dict_stats


class PaperCreate(BaseModel):
    """登记一份卷子：卷面文档已经通过 /api/v1/kb/upload 上传好了。"""

    document_id: str
    title: str | None = None
    kind: str = "exam"
    collection_id: str | None = None
    answer_key: dict | None = None


class DictBatchIn(BaseModel):
    words: list[str] = []


# ---- 词典 ----


def dict_lookup(word: str = "") -> dict:
    """查一个英文词（音标 + 中文释义）。查不到返回空 dict，前端只保留发音按钮。"""
    return lookup(word)


def dict_batch(body: DictBatchIn) -> dict:
    """批量查词。卷面正文预热用：一次最多 20 个词，命中缓存的不再打网络。"""
    results = lookup_many(body.words, limit=20)
    return {"results": results, "cache": dict_stats()}


# ---- 卷子 ----


def list_papers_route() -> dict:
    items = papers.list_papers()
    return {"papers": items, "total": len(items)}


def create_paper_route(body: PaperCreate, db: Session = Depends(get_db)) -> dict:
    """把知识库文档登记成卷子。同一份文档重复登记返回原来那份（幂等）。"""
    doc = db.get(Document, body.document_id)
    if doc is None:
        raise HTTPException(404, "卷面文档不存在，请先上传")
    paper = papers.create_paper(
        body.document_id,
        title=body.title or doc.display_name,
        kind=body.kind,
        collection_id=body.collection_id or doc.collection_id,
        answer_key=body.answer_key,
    )
    return {"paper": papers.summary(paper), "paper_id": paper["paper_id"]}


def get_paper_route(paper_id: str, db: Session = Depends(get_db)) -> dict:
    """卷子实体：前端拿 ``extensions`` 交给通用渲染器画。

    和题目一样走一次 ``paper.presented`` 钩子，别的插件（比如 TCN 上报）也能
    往这份卷子上挂东西。
    """
    paper = papers.get_paper(paper_id)
    if paper is None:
        raise HTTPException(404, "卷子不存在")
    return emit_entity("paper", papers.paper_entity(paper, db=db))


def delete_paper_route(paper_id: str) -> dict:
    if not papers.delete_paper(paper_id):
        raise HTTPException(404, "卷子不存在")
    return {"deleted": True, "paper_id": paper_id}


async def upload_audio_route(
    paper_id: str,
    file: UploadFile = File(...),
    label: str | None = Form(None),
) -> dict:
    """上传听力音频，挂在卷子下面（``papers/{paper_id}/audio/…``）。"""
    if papers.get_paper(paper_id) is None:
        raise HTTPException(404, "卷子不存在")
    content = await file.read()
    try:
        entry = papers.add_audio(paper_id, file.filename or "audio.mp3", content, label)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    if entry is None:
        raise HTTPException(404, "卷子不存在")
    return {"audio": entry, "paper_id": paper_id}


def get_audio_route(paper_id: str, audio_id: str) -> Response:
    found = papers.get_audio(paper_id, audio_id)
    if found is None:
        raise HTTPException(404, "音频不存在")
    content, mime, name = found
    return Response(
        content=content,
        media_type=mime,
        headers={"Content-Disposition": f'inline; filename="{name}"'},
    )
