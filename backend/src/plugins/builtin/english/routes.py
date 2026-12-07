"""英语插件的 HTTP 接口。

最终路径都是 ``/api/v1/plugins/english/<path>``（前缀由 ``registry.mount_routes`` 加）：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | ``/dict?word=`` | 查音标 + 中文释义（前端 hover / 点开时才查） |
| POST | ``/dict/batch`` | 批量查词（卷面预热，命中缓存的不再请求） |
| GET | ``/papers`` | 卷子列表 |
| POST | ``/papers`` | 把一份已上传的知识库文档登记成卷子 |
| GET | ``/papers/imported`` | 资料流水线抽取出的试卷列表（`api.data` ↑ `papers`） |
| GET | ``/papers/imported/{document_id}`` | 单份资料的抽取结果（标题 + 题目） |
| GET | ``/papers/{paper_id}`` | 卷子实体（含 ``extensions.english.paper``） |
| DELETE | ``/papers/{paper_id}`` | 删除卷子（含听力音频） |
| POST | ``/papers/{paper_id}/audio`` | 上传听力音频（multipart） |
| GET | ``/papers/{paper_id}/audio/{audio_id}`` | 播放/下载听力音频 |

卷面文件本身走现成的 ``POST /api/v1/kb/upload``（PDF/图片 → 解析稿 + 分页），
这里只做「文档 → 卷子」的关联，不重复造上传链路。

``/papers/imported`` 系列是「资料类型流水线」的读取端：宿主分类命中
``english_exam_paper`` 后，本插件的 handler 把结构化结果写进 ``api.data``，
卷子页/前端从这里读（**只读**，不写题库）。注意路由注册顺序：
``/papers/imported`` 必须在 ``/papers/{paper_id}`` **之前**注册，否则会被
``paper_id`` 路径参数吃掉（见 ``english/__init__.py``）。

**登录/权限**：真实 HTTP 路径下 ``/api/v1/*`` 由 ``main.py`` 的 ``_auth_guard``
统一拦截，未登录返回 HTTP 401，到不了 handler。handler 里 ``{ok: false, ...}``
的兜底只在**进程内直接调用**（测试/调试）时可见。
"""

from __future__ import annotations

from fastapi import Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ....core.database import get_db
from ....core.errors import AppError
from ....models import Document
from ...hooks import emit_entity
from . import exam_paper, papers
from .dict import lookup, lookup_many, stats as dict_stats

# 流式上传的分块大小：边读边写，大文件的内存峰值只有这一块（而不是整个文件）
UPLOAD_CHUNK_BYTES = 1024 * 1024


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


# ---- 资料流水线抽取结果（只读，来自 api.data 的 papers 命名空间） ----

#: 列表单页上限（卷子量级小，但仍限死响应体大小）
MAX_IMPORTED_LIMIT = 100
#: 底层翻页批量（api.data.list 单次上限 500，这里取 200 保守）
_IMPORTED_SCAN_BATCH = 200
#: 全量扫描防御上限（异常数据不能把内存撑大；卷子量级远小于此）
_IMPORTED_SCAN_MAX = 5000


def _imported_error(exc: AppError) -> dict:
    return {"ok": False, "error": exc.message, "code": exc.code}


def _positive_int(value, *, default: int, maximum: int, label: str) -> int:
    if value is None or value == "":
        return default
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise AppError(
            f"{label} 必须是正整数（当前 {value!r}）",
            status_code=400,
            code="ENGLISH_PAPER_LIMIT_INVALID",
        ) from None
    if number <= 0:
        raise AppError(
            f"{label} 必须是正整数（当前 {number}）",
            status_code=400,
            code="ENGLISH_PAPER_LIMIT_INVALID",
        )
    return min(number, maximum)


def _non_negative_int(value, *, label: str) -> int:
    if value is None or value == "":
        return 0
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise AppError(
            f"{label} 必须是非负整数（当前 {value!r}）",
            status_code=400,
            code="ENGLISH_PAPER_OFFSET_INVALID",
        ) from None
    if number < 0:
        raise AppError(
            f"{label} 必须是非负整数（当前 {number}）",
            status_code=400,
            code="ENGLISH_PAPER_OFFSET_INVALID",
        )
    return number


def _all_imported(api) -> list[dict]:
    """翻页取回当前用户的全部抽取结果（api.data 按 record_id 升序翻页）。"""
    out: list[dict] = []
    cursor = None
    while len(out) < _IMPORTED_SCAN_MAX:
        rows = api.data.list(
            exam_paper.NAMESPACE, limit=_IMPORTED_SCAN_BATCH, cursor=cursor
        )
        if not rows:
            break
        for row in rows:
            payload = row.get("payload") if isinstance(row, dict) else None
            if isinstance(payload, dict):
                out.append(payload)
        next_cursor = str((rows[-1] or {}).get("record_id") or "")
        if len(rows) < _IMPORTED_SCAN_BATCH or not next_cursor:
            break
        cursor = next_cursor
    return out


def build_imported_routes(api):
    """构造 ``(path, handler, methods)``，由 ``register()`` 逐个 ``api.route``。

    闭包持有插件句柄（用于读 ``api.data``）；``api.data`` 是用户级数据，
    天然按登录账号隔离。
    """

    def list_imported(limit: int = 20, offset: int = 0) -> dict:
        """列出资料流水线抽取出的英语试卷（按抽取时间倒序，offset 分页）。

        返回 ``{ok, papers: [...摘要...], total, limit, offset, next_offset}``。
        ``papers`` 摘要不含题目正文（列表不泄露/不撑爆响应体）；要看题目用
        ``GET /papers/imported/{document_id}``。
        """
        try:
            safe_limit = _positive_int(
                limit,
                default=20,
                maximum=MAX_IMPORTED_LIMIT,
                label="limit",
            )
            start = _non_negative_int(offset, label="offset")
            records = _all_imported(api)
        except AppError as exc:
            return _imported_error(exc)
        records.sort(
            key=lambda item: (
                str(item.get("extracted_at") or ""),
                str(item.get("document_id") or ""),
            ),
            reverse=True,
        )
        total = len(records)
        page = records[start : start + safe_limit]
        next_offset = start + len(page)
        return {
            "ok": True,
            "papers": [exam_paper.summary(item) for item in page],
            "total": total,
            "limit": safe_limit,
            "offset": start,
            "next_offset": next_offset if next_offset < total else None,
        }

    def get_imported(document_id: str) -> dict:
        """单份资料的抽取结果：``{ok, paper: {title, questions, page_count, ...}}``。

        没有抽取结果（未命中分类 / 还在排队 / 抽取降级）→ 404。
        """
        doc_id = str(document_id or "").strip()
        if not doc_id:
            raise HTTPException(404, "缺少 document_id")
        try:
            record_id = exam_paper.record_id_for(doc_id)
            payload = api.data.get(exam_paper.NAMESPACE, record_id)
        except AppError as exc:
            return _imported_error(exc)
        if not isinstance(payload, dict):
            raise HTTPException(404, "这份资料还没有英语试卷抽取结果")
        return {"ok": True, "paper": payload}

    return [
        ("/papers/imported", list_imported, ("GET",)),
        ("/papers/imported/{document_id}", get_imported, ("GET",)),
    ]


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
    """上传听力音频，挂在卷子下面（``papers/{paper_id}/audio/…``）。

    分块读（``UPLOAD_CHUNK_BYTES``）边读边写到临时文件，成功后才 rename 收编；
    失败清理半成品，**不 ``await file.read()`` 整块读进内存**。
    """
    if papers.get_paper(paper_id) is None:
        raise HTTPException(404, "卷子不存在")

    filename = file.filename or "audio.mp3"
    # 先校验扩展名：不要为一个注定 400 的文件白写几百 MB
    if papers.audio_extension(filename) is None:
        raise HTTPException(400, papers.audio_format_error())

    max_bytes = papers.max_audio_bytes()
    declared_size = getattr(file, "size", None)
    if isinstance(declared_size, int) and declared_size > max_bytes:
        raise HTTPException(400, papers.audio_size_error())

    temp_path = papers.new_upload_path()
    written = 0
    try:
        try:
            with temp_path.open("wb") as sink:
                while True:
                    chunk = await file.read(UPLOAD_CHUNK_BYTES)
                    if not chunk:
                        break
                    written += len(chunk)
                    # 客户端声明的 size 不可信，实际写了多少才是准的
                    if written > max_bytes:
                        raise HTTPException(400, papers.audio_size_error())
                    sink.write(chunk)
        except OSError as exc:
            raise HTTPException(500, "音频保存失败") from exc

        try:
            entry = papers.add_audio_file(paper_id, filename, temp_path, written, label)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        if entry is None:
            raise HTTPException(404, "卷子不存在")
        return {"audio": entry, "paper_id": paper_id}
    finally:
        # 成功时已经 rename 走了；失败时把半成品清掉
        temp_path.unlink(missing_ok=True)


def get_audio_route(paper_id: str, audio_id: str) -> Response:
    """播放/下载听力音频。

    返回 ``FileResponse``：Starlette 自带 ``Accept-Ranges: bytes``，带
    ``Range`` 请求返回 206 + ``Content-Range``（长音频可以拖动 seek）。
    """
    found = papers.get_audio_path(paper_id, audio_id)
    if found is None:
        raise HTTPException(404, "音频不存在")
    path, mime, name = found
    # 不返回绝对路径：响应里只有 MIME / 文件名 / 大小，由 FileResponse 流式发送
    return FileResponse(
        path,
        media_type=mime,
        headers={
            "Content-Disposition": f'inline; filename="{name}"',
            # 音频 id 是随机且内容不可变的，私有缓存 1 小时对 seek 友好
            "Cache-Control": "private, max-age=3600",
        },
    )
