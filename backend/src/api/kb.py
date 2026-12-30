"""知识库 API：集合 CRUD、上传、文档列表/状态/内容/文件/分段/页、图片、缩略图。"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import shutil
import tempfile
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, Query
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from ..core.config import config
from ..core.database import get_db
from ..core.errors import AppError
from ..core.storage import storage
from ..models import Document, DocumentImage, DocumentLearningPath, DocumentSegment
from ..schemas import kb as kb_schemas
from ..services.kb import kb_service
from ..services.question import question_service
from ..services.thumbnail import thumb_service
from ..services.export import export_service

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/kb", tags=["kb"])

# 单个书本包的大小上限（MB）：超限直接拒绝并给明确错误，而不是把内存/磁盘打爆
MAX_PACKAGE_MB = max(1, int(os.environ.get("ZHISHI_MAX_PACKAGE_MB") or 512))

# ─── 分片上传（弱网 / 大文件）────────────────────────────
# 弱网下整文件单请求很容易中途断掉，前端改为按 1MiB 分片上传，每片可单独重试；
# 服务端把分片落在当前账号 storage 下的临时目录，complete 时按序拼回再走原有入库逻辑。
UPLOAD_CHUNK_SIZE = 1024 * 1024
# 与界面「单文件上限 200MB」保持一致；分片上传也必须走同一上限，不能只靠前端拦
MAX_UPLOAD_MB = max(1, int(os.environ.get("ZHISHI_MAX_UPLOAD_MB") or 200))
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024
_MAX_UPLOAD_CHUNKS = MAX_UPLOAD_BYTES // UPLOAD_CHUNK_SIZE + 2
_UPLOAD_TMP_TTL_SECONDS = 24 * 3600
# 完成结果保留久一点：弱网下客户端可能隔很久才重试 complete，重试要能拿到同一个结果
_UPLOAD_DONE_TTL_SECONDS = 7 * 24 * 3600
_COMPLETE_LOCK_TIMEOUT_SECONDS = 120.0


def _uploads_tmp_root() -> Path:
    root = Path(storage.base) / "uploads_tmp"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _cleanup_stale_uploads(root: Path) -> None:
    """清掉过期上传目录：未完成的 24h，已完成的保留 7 天供幂等重试。"""
    now = time.time()
    try:
        for entry in root.iterdir():
            if not entry.is_dir():
                continue
            try:
                done = (entry / "result.json").is_file()
                ttl = _UPLOAD_DONE_TTL_SECONDS if done else _UPLOAD_TMP_TTL_SECONDS
                if now - entry.stat().st_mtime > ttl:
                    shutil.rmtree(entry, ignore_errors=True)
            except OSError:
                continue
    except OSError:
        pass


def _upload_session_dir(upload_id: str) -> Optional[Path]:
    uid = str(upload_id or "").strip()
    if not uid or "/" in uid or "\\" in uid or ".." in uid:
        return None
    root = _uploads_tmp_root().resolve()
    d = (root / uid).resolve()
    try:
        d.relative_to(root)
    except ValueError:
        return None
    return d if d.is_dir() and (d / "meta.json").is_file() else None


def _load_done_result(d: Path) -> Optional[dict]:
    """读取已持久化的完成结果；没有/损坏返回 None。"""
    p = d / "result.json"
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _save_done_result(d: Path, result: kb_schemas.UploadResult) -> None:
    data = result.model_dump() if hasattr(result, "model_dump") else dict(result)
    tmp = d / "result.json.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, d / "result.json")


def _load_pending_marker(d: Path) -> Optional[dict]:
    p = d / "pending.json"
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _save_pending_marker(d: Path, *, content_hash: str) -> None:
    tmp = d / "pending.json.tmp"
    tmp.write_text(
        json.dumps({"content_hash": content_hash, "at": time.time()}, ensure_ascii=False),
        encoding="utf-8",
    )
    os.replace(tmp, d / "pending.json")


@contextmanager
def _complete_lock(d: Path):
    """同一 upload_id 的 complete 互斥（跨线程/进程用文件锁）。

    并发 complete 如果都去入库会产生重复文档或 500：后到的请求等前一个写结果，
    拿到 result.json 直接返回同一个结果。
    """
    lock = d / "complete.lock"
    deadline = time.time() + _COMPLETE_LOCK_TIMEOUT_SECONDS
    while True:
        try:
            fd = os.open(str(lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.close(fd)
            break
        except FileExistsError:
            if time.time() > deadline:
                raise AppError("文件正在处理中，请稍后重试", status_code=503)
            time.sleep(0.1)
    try:
        yield
    finally:
        try:
            lock.unlink()
        except OSError:
            pass


def _result_from_document(db: Session, doc: Document) -> kb_schemas.UploadResult:
    """把已入库文档还原成 UploadResult（complete 崩溃恢复用）。"""
    ocr_status = "processing" if (doc.indexing_status == "processing" and doc.is_scanned_pdf) else None
    from ..services.task import evaluate

    completed = evaluate(db)
    return kb_schemas.UploadResult(
        message="上传成功",
        batch_id=doc.id,
        document_id=doc.id,
        id=doc.id,
        file_name=doc.display_name,
        collection_id=doc.collection_id,
        status=doc.indexing_status,
        ocr_processed=doc.is_scanned_pdf,
        ocr_status=ocr_status,
        completed_tasks=completed or None,
    )


def _ingest_upload_content(
    db: Session,
    *,
    filename: str,
    content: bytes,
    collection_id: Optional[str] = None,
    force_scanned: bool = False,
    group_id: Optional[str] = None,
) -> kb_schemas.UploadResult:
    """把已收到完整字节的文件入库（普通上传与分片上传 complete 共用）。"""
    if not content:
        raise AppError("空文件不能入库")
    is_pdf = filename.lower().endswith(".pdf")
    doc = kb_service.ingest_upload(
        db,
        filename=filename or "unnamed",
        content=content,
        collection_id=collection_id,
        force_scanned=force_scanned,
        # PDF（尤其扫描件）解析耗时，放后台执行，前端轮询状态
        async_parse=is_pdf,
        group_id=group_id or None,
    )
    ocr_status = "processing" if (doc.indexing_status == "processing" and doc.is_scanned_pdf) else None
    # 插件钩子：document.uploaded（入库成功后）。用 emit_async —— 上传是热路径，
    # 插件在钩子里写错题本/术语表/上报都可能慢，不能让用户等它。
    from ..plugins.hooks import emit_async

    emit_async(
        "document.uploaded",
        {
            "document_id": doc.id,
            "file_name": doc.display_name,
            "file_type": doc.file_type,
            "size": len(content),
            "collection_id": doc.collection_id,
        },
    )
    from ..services.task import evaluate
    completed = evaluate(db)
    return kb_schemas.UploadResult(
        message="上传成功",
        batch_id=doc.id,
        document_id=doc.id,
        id=doc.id,
        file_name=doc.display_name,
        collection_id=doc.collection_id,
        status=doc.indexing_status,
        ocr_processed=doc.is_scanned_pdf,
        ocr_status=ocr_status,
        completed_tasks=completed or None,
    )


class UploadInitBody(BaseModel):
    filename: str = "unnamed"
    size: int = 0
    collection_id: Optional[str] = None
    force_scanned: bool = False
    group_id: Optional[str] = None


class UploadCompleteBody(BaseModel):
    upload_id: str


@router.post("/upload/init")
def upload_init(body: UploadInitBody):
    """开启一次分片上传，返回 upload_id 与建议分片大小。"""
    size = int(body.size or 0)
    if size <= 0:
        raise AppError("文件大小非法，请重新选择文件", status_code=400)
    if size > MAX_UPLOAD_BYTES:
        raise AppError(
            f"文件超过大小上限（{MAX_UPLOAD_MB}MB），请压缩或拆分后再上传",
            status_code=413,
        )
    root = _uploads_tmp_root()
    _cleanup_stale_uploads(root)
    upload_id = uuid.uuid4().hex
    d = root / upload_id
    d.mkdir(parents=True, exist_ok=True)
    meta = {
        "filename": body.filename or "unnamed",
        "size": size,
        "collection_id": body.collection_id,
        "force_scanned": bool(body.force_scanned),
        "group_id": body.group_id,
        "chunk_size": UPLOAD_CHUNK_SIZE,
        "created_at": time.time(),
    }
    (d / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    return {"upload_id": upload_id, "chunk_size": UPLOAD_CHUNK_SIZE}


@router.post("/upload/chunk")
async def upload_chunk(
    upload_id: str = Form(...),
    index: int = Form(...),
    file: UploadFile = File(...),
):
    """接收一个分片。同一 index 重试会覆盖旧分片（幂等）。"""
    d = _upload_session_dir(upload_id)
    if d is None:
        raise AppError("上传会话不存在或已过期，请重新上传", status_code=404)
    if _load_done_result(d) is not None:
        raise AppError("该上传已完成，无需再传分片", status_code=409)
    try:
        meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise AppError("上传会话信息损坏，请重新上传", status_code=400)
    chunk_size = int(meta.get("chunk_size") or UPLOAD_CHUNK_SIZE)
    expected = int(meta.get("size") or 0)
    expected_chunks = math.ceil(expected / chunk_size) if expected > 0 else 0
    if index < 0 or index >= max(1, expected_chunks) or index >= _MAX_UPLOAD_CHUNKS:
        raise AppError("分片序号非法", status_code=400)
    # 只读 chunk_size+1 字节：超出的分片直接拒绝，避免恶意大分片把内存打爆
    data = await file.read(chunk_size + 1)
    if not data:
        raise AppError("分片内容为空", status_code=400)
    if len(data) > chunk_size:
        raise AppError(f"分片过大（单片的 {chunk_size} 字节上限）", status_code=413)
    target = d / f"chunk_{index:06d}.part"
    tmp = d / f"chunk_{index:06d}.tmp"
    tmp.write_bytes(data)
    os.replace(tmp, target)
    return {"upload_id": upload_id, "index": index, "size": len(data), "received": True}


@router.post("/upload/complete", response_model=kb_schemas.UploadResult)
def upload_complete(body: UploadCompleteBody, db: Session = Depends(get_db)):
    """合并全部分片并入库；结果按 upload_id 持久化，重复/并发 complete 返回同一结果。"""
    d = _upload_session_dir(body.upload_id)
    if d is None:
        raise AppError("上传会话不存在或已过期，请重新上传", status_code=404)
    done = _load_done_result(d)
    if done is not None:
        return kb_schemas.UploadResult(**done)
    with _complete_lock(d):
        done = _load_done_result(d)
        if done is not None:
            return kb_schemas.UploadResult(**done)
        try:
            meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise AppError("上传会话信息损坏，请重新上传", status_code=400)
        expected = int(meta.get("size") or 0)
        chunk_size = int(meta.get("chunk_size") or UPLOAD_CHUNK_SIZE)
        if expected <= 0:
            raise AppError("文件大小非法，请重新上传", status_code=400)
        if expected > MAX_UPLOAD_BYTES:
            raise AppError(
                f"文件超过大小上限（{MAX_UPLOAD_MB}MB），请压缩或拆分后再上传",
                status_code=413,
            )
        expected_chunks = math.ceil(expected / chunk_size)
        if expected_chunks > _MAX_UPLOAD_CHUNKS:
            raise AppError("分片数量超过上限，请重新上传", status_code=400)
        parts = sorted(d.glob("chunk_*.part"))
        if not parts:
            raise AppError("还没有收到任何分片，请重新上传")
        if len(parts) != expected_chunks:
            raise AppError(
                f"分片不完整：收到 {len(parts)} 片，应为 {expected_chunks} 片，请重试",
                status_code=400,
            )
        indexes: list[int] = []
        for part in parts:
            try:
                indexes.append(int(part.stem.split("_", 1)[1]))
            except (IndexError, ValueError):
                continue
        if indexes != list(range(expected_chunks)):
            raise AppError("分片不连续，请重新上传", status_code=400)

        # 流式拼装到临时文件（每片只读一次进内存），同时算内容 hash
        assembled = d / "assembled.tmp"
        hasher = hashlib.sha256()
        total = 0
        try:
            with open(assembled, "wb") as out:
                for part in parts:
                    part_size = part.stat().st_size
                    if part_size > chunk_size:
                        raise AppError("分片大小超过上限，请重新上传", status_code=413)
                    data = part.read_bytes()
                    hasher.update(data)
                    out.write(data)
                    total += len(data)
        except OSError:
            assembled.unlink(missing_ok=True)
            raise AppError("读取分片失败，请重新上传", status_code=400)
        if total != expected:
            assembled.unlink(missing_ok=True)
            raise AppError(
                f"文件不完整：收到 {total} 字节，应为 {expected} 字节，请重试",
                status_code=400,
            )
        content_hash = hasher.hexdigest()

        # 崩溃恢复：上次已写 pending 且文档其实已入库 → 直接复用已有 document_id
        pending = _load_pending_marker(d)
        if pending and pending.get("content_hash") == content_hash:
            existing = db.query(Document).filter(Document.content_hash == content_hash).first()
            if existing is not None:
                result = _result_from_document(db, existing)
                assembled.unlink(missing_ok=True)
                _save_done_result(d, result)
                for part in parts:
                    part.unlink(missing_ok=True)
                return result
        _save_pending_marker(d, content_hash=content_hash)
        content = assembled.read_bytes()
        assembled.unlink(missing_ok=True)
        try:
            result = _ingest_upload_content(
                db,
                filename=str(meta.get("filename") or "unnamed"),
                content=content,
                collection_id=meta.get("collection_id"),
                force_scanned=bool(meta.get("force_scanned")),
                group_id=meta.get("group_id"),
            )
        except Exception:
            # 入库失败（例如重复文件 409）：清掉 pending 标记，下次重试得到同样的错误
            try:
                (d / "pending.json").unlink(missing_ok=True)
            except OSError:
                pass
            raise
        _save_done_result(d, result)
        # 保留 meta.json + result.json 供重试幂等返回；分片清掉释放空间
        for part in parts:
            part.unlink(missing_ok=True)
        try:
            (d / "pending.json").unlink(missing_ok=True)
        except OSError:
            pass
        return result


@router.get("/collections", response_model=kb_schemas.CollectionList)
def list_collections(db: Session = Depends(get_db)):
    cols = kb_service.list_collections(db)
    return {
        "collections": [kb_schemas.KbCollection(**vars(c)) for c in cols],
        "total": len(cols),
    }


@router.post("/collections", response_model=kb_schemas.KbCollection)
def create_collection(body: kb_schemas.CollectionCreate, db: Session = Depends(get_db)):
    col = kb_service.create_collection(db, body.name, body.zone, body.description)
    return kb_schemas.KbCollection(**vars(col))


@router.patch("/collections/{collection_id}", response_model=kb_schemas.KbCollection)
def update_collection(collection_id: str, body: kb_schemas.CollectionUpdate, db: Session = Depends(get_db)):
    col = kb_service.update_collection(db, collection_id, body.name, body.description)
    return kb_schemas.KbCollection(**vars(col))


@router.post("/upload", response_model=kb_schemas.UploadResult)
async def upload(
    file: UploadFile = File(...),
    collection_id: Optional[str] = Form(None),
    force_scanned: Optional[str] = Form(None),
    group_id: Optional[str] = Form(None),
    db: Session = Depends(get_db),
):
    content = await file.read()
    force = (force_scanned or "").lower() in ("1", "true", "yes", "on")
    return _ingest_upload_content(
        db,
        filename=file.filename or "unnamed",
        content=content,
        collection_id=collection_id,
        force_scanned=force,
        group_id=group_id or None,
    )


def _attach_material_kinds(db: Session, result: dict) -> dict:
    """云端资料列表补上本地已识别的资料分类（云端老版本没有 material_kind 字段）。"""
    docs = [d for d in (result.get("documents") or []) if isinstance(d, dict)]
    ids = [str(d.get("id") or "") for d in docs if d.get("id")]
    if not ids:
        return result
    kind_map: dict[str, tuple[str, str | None]] = {}
    public_map: dict[str, tuple[str, str | None]] = {}
    try:
        for doc_id, kind, title, public_item_id, public_item_version in (
            db.query(
                Document.id,
                Document.material_kind,
                Document.material_kind_title,
                Document.public_item_id,
                Document.public_item_version,
            )
            .filter(Document.id.in_(ids))
            .all()
        ):
            if kind:
                kind_map[str(doc_id)] = (str(kind), title)
            if public_item_id:
                public_map[str(doc_id)] = (str(public_item_id), public_item_version)
    except Exception:  # noqa: BLE001
        pass
    try:
        from ..models.english_paper import ExamPaper

        exam_ids = {
            str(row[0])
            for row in db.query(ExamPaper.document_id)
            .filter(ExamPaper.document_id.in_(ids), ExamPaper.deleted == 0)
            .all()
        }
    except Exception:  # noqa: BLE001
        exam_ids = set()
    for d in docs:
        doc_id = str(d.get("id") or "")
        if "public_item_id" not in d:
            public = public_map.get(doc_id)
            if public:
                d["public_item_id"], d["public_item_version"] = public[0], public[1]
        if d.get("material_kind"):
            continue
        kind = kind_map.get(doc_id)
        if kind:
            d["material_kind"], d["material_kind_title"] = kind[0], kind[1]
        elif doc_id in exam_ids:
            d["material_kind"], d["material_kind_title"] = "exam_paper", "试卷"

    # 本地刚上传、还没同步到云端的资料也必须出现在列表里（否则用户会觉得资料丢了）
    cloud_ids = {str(d.get("id") or "") for d in docs}
    try:
        local_docs = db.query(Document).order_by(Document.created_at.desc()).all()
    except Exception:  # noqa: BLE001
        local_docs = []
    for doc in local_docs:
        if doc.id in cloud_ids or (doc.global_document_id and doc.global_document_id in cloud_ids):
            continue
        try:
            tags = json.loads(doc.tags) if doc.tags else []
        except Exception:  # noqa: BLE001
            tags = []
        from ..services.kb import read_ocr_progress
        progress = read_ocr_progress(doc.id) if doc.indexing_status == "processing" else None
        docs.append({
            "id": doc.id,
            "name": doc.display_name,
            "ocr_status": "processing" if doc.indexing_status == "processing" and doc.is_scanned_pdf else None,
            "ocr_current_page": progress[0] if progress else None,
            "ocr_total_pages": progress[1] if progress else None,
            "type": doc.file_type or "txt",
            "tags": tags,
            "status": doc.indexing_status,
            "segment_status": doc.segment_status,
            "question_gen_status": doc.question_gen_status,
            "zone": doc.zone,
            "collection_id": doc.collection_id,
            "group_id": doc.group_id,
            "material_kind": doc.material_kind,
            "material_kind_title": doc.material_kind_title,
            "public_item_id": doc.public_item_id,
            "public_item_version": doc.public_item_version,
            "created_at": doc.created_at.isoformat() if doc.created_at else None,
            "updated_at": doc.updated_at.isoformat() if doc.updated_at else None,
            "local_pending": True,
        })
    result["documents"] = docs
    if isinstance(result.get("total"), int):
        result["total"] = max(result["total"], len(docs))
    return result


@router.get("/documents")
def list_documents(
    page: int = 1,
    limit: int = 20,
    collection_id: Optional[str] = None,
    group_id: Optional[str] = None,
    ungrouped_only: bool = Query(False),
    zone: Optional[str] = None,
    db: Session = Depends(get_db),
):
    # 读侧走远端：解析结果已经在云端，列表以云端为准（不可用时自动回退本地）
    from ..services import cloud_read

    cloud = cloud_read.list_documents(
        db,
        page=page,
        limit=limit,
        collection_id=collection_id,
        group_id=group_id,
        ungrouped_only=ungrouped_only,
        zone=zone,
    )
    if cloud is not None:
        return _attach_material_kinds(db, cloud)

    data = kb_service.list_documents(
        db,
        page=page,
        limit=limit,
        collection_id=collection_id,
        group_id=group_id,
        ungrouped_only=ungrouped_only,
        zone=zone,
    )
    docs = []
    doc_ids = [d.id for d in data["documents"]]
    exam_doc_ids: set[str] = set()
    if doc_ids:
        try:
            from ..models.english_paper import ExamPaper

            exam_doc_ids = {
                row[0]
                for row in db.query(ExamPaper.document_id)
                .filter(ExamPaper.document_id.in_(doc_ids), ExamPaper.deleted == 0)
                .all()
            }
        except Exception:  # noqa: BLE001 - 分类展示失败不影响资料列表
            exam_doc_ids = set()
    from ..services.kb import read_ocr_progress
    from ..services import material_pipeline

    for d in data["documents"]:
        tags = json.loads(d.tags) if d.tags else []
        if d.indexing_status == "processing" and (d.is_scanned_pdf or (d.file_type or "").lower() == "pdf"):
            ocr_status = "processing"
        elif d.is_scanned_pdf:
            ocr_status = "completed"
        else:
            ocr_status = None
        material_kind = d.material_kind or ("exam_paper" if d.id in exam_doc_ids else None)
        material_kind_title = d.material_kind_title or ("试卷" if material_kind == "exam_paper" else None)
        pipeline_state = material_pipeline.document_status(d.id) if not material_kind else {}
        docs.append(kb_schemas.KnowledgeDoc(
            id=d.id,
            name=d.display_name,
            type=d.file_type or "txt",
            tags=tags,
            material_kind=material_kind,
            material_kind_title=material_kind_title,
            material_kind_status=pipeline_state.get("status"),
            material_kind_error=pipeline_state.get("reason"),
            status=d.indexing_status,
            segment_status=d.segment_status,
            question_gen_status=d.question_gen_status,
            ocr_status=ocr_status,
            ocr_current_page=(lambda p: p[0] if p else None)(read_ocr_progress(d.id) if ocr_status == "processing" else None),
            ocr_total_pages=(lambda p: p[1] if p else None)(read_ocr_progress(d.id) if ocr_status == "processing" else None),
            parse_reason=d.parse_reason,
            pdf_page_count=d.pdf_page_count,
            zone=d.zone,
            group_id=d.group_id,
            public_item_id=d.public_item_id,
            public_item_version=d.public_item_version,
        ))
    return {**data, "documents": docs}


@router.get("/documents/{doc_id}/status", response_model=kb_schemas.DocumentStatus)
def document_status(doc_id: str, db: Session = Depends(get_db)):
    doc = kb_service.get_document(db, doc_id)
    if doc.indexing_status == "processing" and (doc.is_scanned_pdf or (doc.file_type or "").lower() == "pdf"):
        ocr_status = "processing"
    elif doc.is_scanned_pdf:
        ocr_status = "completed"
    else:
        ocr_status = None
    from ..services.task import evaluate
    from ..services.kb import read_ocr_progress

    completed = evaluate(db) if doc.indexing_status == "completed" else []
    # OCR 进度：解析期间写进 documents 目录下的 progress.json，这里读出来给前端。
    # 之前界面只能显示「OCR 识别中…」，用户不知道还要等多久（实测 800 页要 10 分钟）。
    progress = read_ocr_progress(doc.id) if ocr_status == "processing" else None
    # blocked / failed 都是终态：必须把原因带出去，否则前端只能显示
    # 「正在索引 0/0」一直转圈（实测踩过：扫描件超过云端 OCR 上限就卡在这里）。
    terminal = doc.indexing_status in {"blocked", "failed", "error"}
    return kb_schemas.DocumentStatus(
        batch_id=doc.id,
        status=doc.indexing_status,
        error_message=doc.parse_reason if terminal else None,
        parse_reason=doc.parse_reason,
        completed_segments=None,
        total_segments=None,
        ocr_status=ocr_status,
        ocr_current_page=progress[0] if progress else None,
        ocr_total_pages=progress[1] if progress else None,
        completed_tasks=completed or None,
    )


@router.delete("/documents/{doc_id}", response_model=kb_schemas.DeleteResult)
def delete_document(doc_id: str, db: Session = Depends(get_db)):
    kb_service.delete_document(db, doc_id)
    return kb_schemas.DeleteResult(message="已删除", doc_id=doc_id)


@router.post("/documents/{doc_id}/reparse", response_model=kb_schemas.UploadResult)
def reparse_document(
    doc_id: str,
    force: bool = Query(False),
    db: Session = Depends(get_db),
):
    """用当前解析策略重新解析已入库文档（覆盖解析稿/分段/向量索引）。"""
    doc = kb_service.reparse_document(db, doc_id, force_scanned=force)
    return kb_schemas.UploadResult(
        message="已触发重新解析",
        batch_id=doc.id,
        document_id=doc.id,
        id=doc.id,
        file_name=doc.display_name,
        collection_id=doc.collection_id,
        status=doc.indexing_status,
        ocr_status="processing",
    )


@router.get("/tasks/active")
def list_active_tasks(
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
):
    """全局解析/上传任务：仍在 pending/processing 的文档（跨集合）。"""
    return {"tasks": kb_service.list_active_tasks(db, limit=limit)}


@router.post("/reindex")
def reindex_vectors(
    document_id: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    """用当前 embedding 重建向量索引（更换嵌入实现/模型后调用）。"""
    n = kb_service.reindex_vectors(db, document_id=document_id)
    return {"documents": n}


@router.post("/tasks/retry-blocked")
def retry_blocked_tasks(db: Session = Depends(get_db)):
    """重试所有「等待 OCR」的资料（MinerU 就绪后；安装完成会自动调用）。"""
    n = kb_service.retry_blocked(db)
    return {"requeued": n}


@router.post("/tasks/retry")
def retry_stuck_tasks(db: Session = Depends(get_db)):
    """重试「卡住」的解析：等待 OCR 的 + 中断后卡在 pending/processing 的。

    与 retry-blocked 的区别：那个只处理 blocked（MinerU 未就绪），
    这个还兜住「请求中断/进程被杀」留下的 pending 与太久没动的 processing。
    """
    n = kb_service.retry_stuck(db)
    return {"requeued": n}


def _reading_preview_mode(doc) -> str:
    """阅读页打开方式：原 PDF / 原 DOCX / MD；扫描件 PDF 强制走解析稿。"""
    ft = (doc.file_type or "").lower()
    has_raw = storage.original_path(doc.id) is not None
    if ft == "md":
        return "markdown"
    if ft == "pdf":
        if getattr(doc, "is_scanned_pdf", False) or not has_raw:
            return "markdown"
        return "pdf"
    if ft == "docx":
        return "docx" if has_raw else "markdown"
    return "markdown" if ft in ("txt",) else "text"


@router.get("/documents/{doc_id}/content", response_model=kb_schemas.DocumentContentMeta)
def document_content(
    doc_id: str,
    meta_only: bool = False,
    db: Session = Depends(get_db),
):
    doc = kb_service.get_document(db, doc_id)
    content = "" if meta_only else (storage.read_parsed(doc.id) or "")
    preview_mode = _reading_preview_mode(doc)
    warning = None
    if doc.file_type == "pdf" and getattr(doc, "is_scanned_pdf", False):
        warning = "扫描件已打开解析稿（MD），可划选 tip；原图阅读不支持 tip。"
    elif preview_mode == "pdf":
        warning = "正在阅读原 PDF。浏览器 PDF 内无法划选 tip，需要 tip 请切到解析稿。"
    elif preview_mode == "docx":
        warning = "正在阅读 DOCX。可划选文字 tip；若排版异常可切到解析稿。"
    return kb_schemas.DocumentContentMeta(
        doc_id=doc.id,
        file_name=doc.display_name,
        content=content,
        file_type=doc.file_type,
        preview_mode=preview_mode,
        has_raw_file=storage.original_path(doc.id) is not None,
        is_scanned_pdf=bool(getattr(doc, "is_scanned_pdf", False)),
        parse_reason=doc.parse_reason,
        pdf_page_count=doc.pdf_page_count,
        warning=warning,
    )


@router.get("/documents/{doc_id}/file")
def fetch_document_file(doc_id: str, db: Session = Depends(get_db)):
    doc = kb_service.get_document(db, doc_id)
    content = storage.read_original(doc.id)
    if not content:
        raise HTTPException(404, "原始文件不存在")
    ft = (doc.file_type or "").lower()
    media = {
        "pdf": "application/pdf",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "md": "text/markdown; charset=utf-8",
        "txt": "text/plain; charset=utf-8",
    }.get(ft, "application/octet-stream")
    return Response(content=content, media_type=media)


@router.get("/documents/{doc_id}/thumbnail")
def fetch_thumbnail(doc_id: str, db: Session = Depends(get_db)):
    if not doc_id or "/" in doc_id or "\\" in doc_id or ".." in doc_id or "\x00" in doc_id:
        raise HTTPException(400, "非法文档标识")
    # 不强制本地存在：云端专属的资料本机没有副本，也要能出封面
    doc = db.query(Document).filter(Document.id == doc_id).first()
    if doc is not None:
        cached = storage.read_thumbnail(doc.id)
        if cached:
            return Response(content=cached, media_type="image/png")
        content = storage.read_original(doc.id)
        if content and doc.file_type == "pdf":
            png = thumb_service.ensure_thumbnail(doc.id, content)
            if png:
                return Response(content=png, media_type="image/png")
    # 本地没有 → 回源云端（客户端导入的资料封面只存在云端），拿到就缓存
    from ..services import cloud_read

    cloud = cloud_read.fetch_thumbnail(db, doc_id)
    if cloud:
        try:
            storage.save_thumbnail(doc_id, cloud)
        except Exception:  # noqa: BLE001 - 缓存失败不影响返回
            pass
        return Response(content=cloud, media_type="image/png")
    return Response(status_code=404)


@router.get("/documents/{doc_id}/images", response_model=kb_schemas.DocumentImageList)
def list_document_images(
    doc_id: str,
    page: Optional[int] = Query(None, ge=1, description="按页筛选；不传则返回全书图片"),
    db: Session = Depends(get_db),
):
    """列出文档图床中的图片（供 tip 选图）。"""
    kb_service.get_document(db, doc_id)
    q = db.query(DocumentImage).filter(DocumentImage.document_id == doc_id)
    if page is not None:
        q = q.filter(DocumentImage.page_num == page)
    rows = q.order_by(DocumentImage.page_num, DocumentImage.image_index, DocumentImage.file_name).all()
    items = [
        kb_schemas.DocumentImageItem(
            file_name=r.file_name,
            page_num=int(r.page_num or 0),
            url_path=f"/api/v1/kb/documents/{doc_id}/images/{r.file_name}",
        )
        for r in rows
    ]
    return kb_schemas.DocumentImageList(document_id=doc_id, images=items)


@router.get("/documents/{doc_id}/images/{filename}")
def fetch_image(doc_id: str, filename: str, db: Session = Depends(get_db)):
    if not filename or "/" in filename or "\\" in filename or ".." in filename or "\x00" in filename:
        raise HTTPException(400, "非法图片文件名")
    kb_service.get_document(db, doc_id)
    data = storage.read_image(doc_id, filename)
    if not data:
        raise HTTPException(404, "图片不存在")
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else "png"
    media_type = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
                  "gif": "image/gif", "webp": "image/webp", "bmp": "image/bmp"}.get(ext, "application/octet-stream")
    return Response(content=data, media_type=media_type)


@router.get("/documents/{doc_id}/segments", response_model=kb_schemas.DocumentSegmentList)
def document_segments(doc_id: str, db: Session = Depends(get_db)):
    # 读侧走远端（云端有就再也不依赖本地副本）
    from ..services import cloud_read

    cloud = cloud_read.list_segments(db, doc_id)
    if cloud is not None:
        return cloud
    kb_service.get_document(db, doc_id)
    segs = db.query(DocumentSegment).filter(DocumentSegment.document_id == doc_id).order_by(DocumentSegment.order_index).all()
    return kb_schemas.DocumentSegmentList(
        document_id=doc_id,
        segment_status="completed" if segs else "not_started",
        total=len(segs),
        segments=[kb_schemas.DocumentSegment(**vars(s)) for s in segs],
    )


@router.get("/documents/{doc_id}/pages", response_model=kb_schemas.DocumentPageList)
def document_pages(doc_id: str, db: Session = Depends(get_db)):
    doc = kb_service.get_document(db, doc_id)
    storage.ensure_page_headings(doc.id)
    pages = storage.list_pages(doc.id)
    counts = question_service.page_question_counts(db, doc.id)
    items = []
    # 与 storage 拼 parsed.md 一致：页与页之间用 \n\n
    cursor = 0
    for i, (num, p) in enumerate(pages):
        content = p.read_text(encoding="utf-8")
        start = cursor
        end = start + len(content)
        items.append(kb_schemas.DocumentPage(
            page_number=num,
            title=f"第 {num} 页",
            preview=content[:200],
            char_start=start,
            char_end=end,
            content_length=len(content),
            question_count=counts.get(num, 0),
        ))
        cursor = end + (2 if i < len(pages) - 1 else 0)
    has_page_markers = len(items) > 0
    if not items:
        full = storage.read_parsed(doc.id) or ""
        if full.strip():
            items.append(kb_schemas.DocumentPage(
                page_number=1,
                title=doc.display_name,
                preview=full[:200],
                char_start=0,
                char_end=len(full),
                content_length=len(full),
                question_count=counts.get(1, 0),
            ))
            has_page_markers = False
    return kb_schemas.DocumentPageList(
        document_id=doc.id,
        document_name=doc.display_name,
        total_pages=len(items),
        has_page_markers=has_page_markers,
        pages=items,
        file_type=doc.file_type,
        preview_mode=_reading_preview_mode(doc),
        has_raw_file=storage.original_path(doc.id) is not None,
    )


@router.get("/documents/{doc_id}/pages/{page_number}", response_model=kb_schemas.DocumentPageDetail)
def document_page(doc_id: str, page_number: int, db: Session = Depends(get_db)):
    kb_service.get_document(db, doc_id)
    content = storage.read_page(doc_id, page_number)
    if content is None and page_number == 1 and not storage.list_pages(doc_id):
        content = storage.read_parsed(doc_id)
    if content is None:
        raise HTTPException(404, "页不存在")
    counts = question_service.page_question_counts(db, doc_id)
    return kb_schemas.DocumentPageDetail(
        page_number=page_number,
        title=f"第 {page_number} 页",
        content=content,
        content_length=len(content),
        question_count=counts.get(page_number, 0),
    )


@router.get("/documents/{doc_id}/export")
def export_doc(
    doc_id: str,
    include_original: bool = False,
    db: Session = Depends(get_db),
):
    from urllib.parse import quote
    data, filename = export_service.export_document(
        db, doc_id, include_original=include_original
    )
    from fastapi.responses import StreamingResponse
    import io as _io
    disposition = f"attachment; filename*=UTF-8''{quote(filename)}"
    return StreamingResponse(
        _io.BytesIO(data),
        media_type="application/zip",
        headers={"Content-Disposition": disposition},
    )


@router.post("/import", response_model=kb_schemas.ImportPackageResult)
async def import_doc(
    file: UploadFile = File(...),
    collection_id: Optional[str] = Form(None),
):
    filename = file.filename or "package.zip"

    # 立刻返回 job_id，解包/落盘/分段/向量化交给后台有界 worker：
    # ① 不再堵事件循环（502 的根因）；② 请求不再挂几分钟被 nginx 掐断；
    # ③ 前端能区分「上传中」（XHR 上传百分比）与「处理中」（轮询 /api/v1/jobs/{id}）。
    #
    # 上传分块流式落盘，不把整份 zip 读进内存：旧实现 `await file.read()` 之后
    # import_package 里还有一个 `io.BytesIO(content)`，190MB 的包会先占掉 380MB。
    from ..core.database import SessionLocal
    from ..services.jobs import jobs
    from ..utils import sha256_file

    staging = Path(tempfile.mkdtemp(prefix=".upload-", dir=str(storage.base)))
    zip_path = staging / "package.zip"
    limit = MAX_PACKAGE_MB * 1024 * 1024
    total = 0
    try:
        with open(zip_path, "wb") as out:
            while True:
                block = await file.read(1 << 20)
                if not block:
                    break
                total += len(block)
                if total > limit:
                    raise AppError(f"书本包超过 {MAX_PACKAGE_MB}MB 上限，请拆分后再导入")
                out.write(block)
        if total == 0:
            raise AppError("空文件不能入库")
        digest = sha256_file(zip_path)
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise

    def _worker(job) -> dict:
        # 请求的 session 会随响应关闭，后台必须自建（与 _background_parse 同款做法）
        worker_db = SessionLocal()
        try:
            return export_service.import_package(
                worker_db,
                zip_path,
                filename,
                collection_id,
                on_stage=lambda message, progress=None: job.report(
                    message=message, progress=progress
                ),
            )
        finally:
            worker_db.close()
            # 导入结束（成功/失败/异常）即回收上传的临时包
            shutil.rmtree(staging, ignore_errors=True)

    known = {j["id"] for j in jobs.list_jobs(limit=200)}
    job = jobs.submit(
        "import_package",
        _worker,
        title=f"导入《{filename}》",
        key=f"import:{digest}",
    )
    if job["id"] in known:
        # 同一个包已经在跑（key 命中复用），这份临时文件没人会用，立刻回收
        shutil.rmtree(staging, ignore_errors=True)
    return kb_schemas.ImportPackageResult(status=job["status"], job_id=job["id"])


def _as_optional_page(value) -> int | None:
    """把目录里的页码收成正整数；None / 非法值一律 None（宁可不填，也不瞎填）。"""
    if value is None or isinstance(value, bool):
        return None
    try:
        page = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return page if page > 0 else None


def _learning_path_out(doc_id: str, rec: DocumentLearningPath | None) -> kb_schemas.LearningPathResult:
    if rec is None:
        return kb_schemas.LearningPathResult(document_id=doc_id, status="missing")
    from ..tools.learning_path_tools import clean_key_points

    path: dict = {}
    if rec.path_json:
        try:
            parsed = json.loads(rec.path_json)
            if isinstance(parsed, dict):
                path = parsed
        except json.JSONDecodeError:
            path = {}
    raw_chapters = path.get("chapters") or []
    chapters = []
    for i, ch in enumerate(raw_chapters):
        if not isinstance(ch, dict):
            continue
        try:
            order = int(ch.get("order") or i + 1)
        except (TypeError, ValueError):
            order = i + 1
        chapters.append(kb_schemas.LearningPathChapter(
            id=str(ch.get("id") or ""),
            title=str(ch.get("title") or ""),
            order=order,
            key_points=clean_key_points(ch.get("key_points") or []),
            learned=bool(ch.get("learned")),
            # 页码一定要透出：库里/目录 Agent 已经算好的 start_page、end_page，
            # 之前这里漏传，schema 默认 None —— 前端永远拿不到页码，表现为
            # 「目录没有页码」，而数据库里其实是有值的。
            start_page=_as_optional_page(ch.get("start_page")),
            end_page=_as_optional_page(ch.get("end_page")),
        ))
    chapters.sort(key=lambda c: c.order)
    return kb_schemas.LearningPathResult(
        document_id=doc_id,
        status=rec.status or "pending",
        title=path.get("title") or None,
        chapters=chapters,
    )


@router.get("/documents/{doc_id}/learning-path", response_model=kb_schemas.LearningPathResult)
def get_learning_path(doc_id: str, db: Session = Depends(get_db)):
    # 优先返回本地已生成目录：章节 id 是生成学习计划/题目溯源时使用的 canonical id。
    # 云端 document_tocs 的 id 是另一套；如果先返回云端，画布拿云端 id 去建计划，
    # 后端按本地目录找不到页码，就会报「这一章找不到对应页码」。
    kb_service.get_document(db, doc_id)
    rec = db.query(DocumentLearningPath).filter_by(document_id=doc_id).first()
    local = _learning_path_out(doc_id, rec)
    if str(getattr(local, "status", "") or "") == "generated" and getattr(local, "chapters", None):
        return local

    from ..services import cloud_read

    cloud = cloud_read.get_learning_path(db, doc_id)
    if cloud is not None:
        return cloud
    return local


@router.post("/documents/{doc_id}/learning-path", response_model=kb_schemas.LearningPathResult)
async def generate_learning_path(doc_id: str, db: Session = Depends(get_db)):
    """后台重新提取书本目录（学习路径）。已有结果会被覆盖。"""
    kb_service.get_document(db, doc_id)
    rec = db.query(DocumentLearningPath).filter_by(document_id=doc_id).first()
    if rec is None:
        rec = DocumentLearningPath(document_id=doc_id, status="pending")
        db.add(rec)
    else:
        rec.status = "pending"
        rec.path_json = None
    db.commit()

    from ..agents.learning_path_agent import schedule_learning_path
    schedule_learning_path(doc_id)
    return _learning_path_out(doc_id, rec)


@router.get("/config", response_model=kb_schemas.KbConfig)
def kb_config():
    return kb_schemas.KbConfig(
        rag_backend="chroma",
        use_oss=False,
        max_upload_size=200 * 1024 * 1024,
        max_upload_size_display="200MB",
        supported_extensions=sorted(list({".pdf", ".docx", ".md", ".txt", ".zip", ".png", ".jpg", ".jpeg"})),
        max_questions_per_document=500,
        max_pages_per_gen=config.question_gen_max_pages,
        question_gen_max_concurrency=config.question_gen_max_concurrency,
    )


# ─── 资料组 ───────────────────────────────────────────

@router.get("/groups", response_model=kb_schemas.DocumentGroupList)
def list_groups(collection_id: Optional[str] = None, db: Session = Depends(get_db)):
    from ..services.doc_group import doc_group_service

    groups = doc_group_service.list_groups(db, collection_id=collection_id)
    items = [kb_schemas.DocumentGroupItem(**doc_group_service.group_item(db, g)) for g in groups]
    return kb_schemas.DocumentGroupList(groups=items, total=len(items))


@router.post("/groups", response_model=kb_schemas.DocumentGroupItem)
def create_group(body: kb_schemas.DocumentGroupCreate, db: Session = Depends(get_db)):
    from ..services.doc_group import doc_group_service

    g = doc_group_service.create(
        db, name=body.name, collection_id=body.collection_id, description=body.description
    )
    return kb_schemas.DocumentGroupItem(**doc_group_service.group_item(db, g))


@router.get("/groups/{group_id}", response_model=kb_schemas.DocumentGroupDetail)
def get_group(group_id: str, db: Session = Depends(get_db)):
    from ..services.doc_group import doc_group_service

    return kb_schemas.DocumentGroupDetail(**doc_group_service.group_detail(db, group_id))


@router.patch("/groups/{group_id}", response_model=kb_schemas.DocumentGroupItem)
def update_group(group_id: str, body: kb_schemas.DocumentGroupUpdate, db: Session = Depends(get_db)):
    from ..services.doc_group import doc_group_service

    g = doc_group_service.update(
        db,
        group_id,
        name=body.name,
        description=body.description,
        cover_document_id=body.cover_document_id,
    )
    return kb_schemas.DocumentGroupItem(**doc_group_service.group_item(db, g))


@router.delete("/groups/{group_id}", response_model=kb_schemas.DeleteResult)
def delete_group(group_id: str, db: Session = Depends(get_db)):
    from ..services.doc_group import doc_group_service

    doc_group_service.delete(db, group_id)
    return kb_schemas.DeleteResult(message="已解散资料组（文档未删除）", doc_id=group_id)


@router.post("/groups/{group_id}/documents", response_model=kb_schemas.DocumentGroupDetail)
def add_group_documents(
    group_id: str, body: kb_schemas.DocumentGroupAddDocs, db: Session = Depends(get_db)
):
    from ..services.doc_group import doc_group_service

    detail = doc_group_service.add_documents(db, group_id, body.document_ids or [])
    return kb_schemas.DocumentGroupDetail(**{k: v for k, v in detail.items() if k != "added"})


@router.delete("/groups/{group_id}/documents/{document_id}", response_model=kb_schemas.DocumentGroupDetail)
def remove_group_document(group_id: str, document_id: str, db: Session = Depends(get_db)):
    from ..services.doc_group import doc_group_service

    return kb_schemas.DocumentGroupDetail(**doc_group_service.remove_document(db, group_id, document_id))
