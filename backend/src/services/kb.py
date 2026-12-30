"""知识库服务：上传入库、解析分发、图片落图床、分段、查询。

KnowledgeBaseService 持有知识库领域逻辑；模块级保留 ensure_default_collections
（启动种子）与 _resolve_collection / _now_iso helper。
"""

from __future__ import annotations

import gc
import json
import logging
import re
import shutil
import time
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from sqlalchemy import inspect as sa_inspect, text as sql_text
from sqlalchemy.orm import Session

from ..core.config import config
from ..core.errors import AppError, NotFoundError
from ..core.storage import storage
from ..models import (
    CompanionMessage,
    CompanionSession,
    Document,
    DocumentImage,
    DocumentLearningPath,
    DocumentSegment,
    GlobalDocument,
    GlobalQuestion,
    KBCollection,
    QuestionProvenance,
    QuestionRef,
    QuizAnswer,
    QuizSession,
    QuizSessionQuestion,
    TutorSession,
    UserNote,
)
from ..utils import image_file_name, sha256_hex
from . import parser
from .mineru import MineruUnavailable, ParseCancelled, mineru_service
from .question_gen_jobs import question_gen_jobs
from .rag import chroma_store

logger = logging.getLogger(__name__)


def _enqueue_collection(db: Session, col: KBCollection) -> None:
    """把分区投进同步 outbox（多端分区 id 必须一致）。"""
    try:
        from .sync import sync_service

        sync_service.enqueue(
            db,
            "kb_collections",
            col.id,
            "upsert",
            {
                "id": col.id,
                "user_id": col.user_id,
                "name": col.name,
                "zone": col.zone,
                "description": col.description,
                "is_default": col.is_default,
                "created_at": col.created_at.isoformat() if col.created_at else None,
            },
        )
    except Exception:  # noqa: BLE001
        logger.warning(
            "enqueue kb_collections 失败 id=%s", getattr(col, "id", "?"), exc_info=True
        )


def _enqueue_document(db: Session, doc: Document) -> None:
    """把资料元数据投进同步 outbox。

    多端同步后，另一台设备能看到「这本书」的条目（名称/页数/状态），
    但**没有原文件**——原 PDF 不上传。
    """
    try:
        from .sync import sync_service

        sync_service.enqueue(
            db,
            "documents",
            doc.id,
            "upsert",
            {
                "id": doc.id,
                "user_id": doc.user_id,
                "collection_id": doc.collection_id,
                "group_id": doc.group_id,
                "display_name": doc.display_name,
                "zone": doc.zone,
                "content_hash": doc.content_hash,
                "file_type": doc.file_type,
                "pdf_page_count": doc.pdf_page_count,
                "is_scanned_pdf": doc.is_scanned_pdf,
                "indexing_status": doc.indexing_status,
                "segment_status": doc.segment_status,
                "question_gen_status": doc.question_gen_status,
                "public_item_id": doc.public_item_id,
                "public_item_version": doc.public_item_version,
                "created_at": doc.created_at.isoformat() if doc.created_at else None,
                "updated_at": doc.updated_at.isoformat() if doc.updated_at else None,
            },
        )
    except Exception:  # noqa: BLE001 - 同步失败不能影响解析
        logger.warning(
            "enqueue documents 失败 id=%s", getattr(doc, "id", "?"), exc_info=True
        )


def _enqueue_segments(db: Session, doc_id: str) -> int:
    """把该文档的所有分段投进同步 outbox（多端可见目录/正文）。"""
    try:
        from ..models import DocumentSegment
        from .sync import sync_service

        segs = (
            db.query(DocumentSegment)
            .filter(DocumentSegment.document_id == doc_id)
            .all()
        )
        for seg in segs:
            sync_service.enqueue(
                db,
                "document_segments",
                seg.id,
                "upsert",
                {
                    "id": seg.id,
                    "document_id": seg.document_id,
                    "order_index": seg.order_index,
                    "title": seg.title,
                    "content": seg.content,
                    "char_start": seg.char_start,
                    "char_end": seg.char_end,
                },
            )
        return len(segs)
    except Exception:  # noqa: BLE001
        logger.warning(
            "enqueue document_segments 失败 doc=%s", doc_id, exc_info=True
        )
        return 0

_IMAGE_RE = re.compile(r"!\[[^\]]*\]\(([^)]+)\)")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _resolve_pdf_parse(
    content: bytes, *, force_scanned: bool
) -> tuple[bool, str, str, "parser.PdfInspection"]:
    """决定 PDF 怎么解析。

    返回 (use_mineru, parse_method, reason, inspection)。
    - 扫描件（无文本层）→ MinerU，parse_method=auto；
    - **图多字少**（有文本层但大部分页只剩页眉）→ MinerU，parse_method=ocr；
      这类 PDF 的文本层是假的，不 OCR 出来就是「目录页 + 一堆图片引用」；
    - 有文本层但公式/结构缺失（可疑）或策略=all → MinerU，parse_method=ocr；
    - 否则 → PyMuPDF。
    """
    inspection = parser.inspect_pdf(content)
    if force_scanned:
        return (
            True,
            "auto" if inspection.is_scanned else "ocr",
            "手动强制 OCR",
            inspection,
        )
    if inspection.is_scanned:
        return True, "auto", "扫描件（无文本层）", inspection
    # 「图多字少」跟策略无关：scanned_only 的意图是「纯文本书别浪费 OCR 额度」，
    # 而这类 PDF 本来就不是能用的纯文本 PDF。
    if inspection.sparse_text:
        return True, "ocr", inspection.sparse_reason, inspection
    policy = config.pdf_parse_policy
    if policy == "all":
        return True, "ocr", "策略：全部 PDF 走 MinerU", inspection
    if policy == "smart" and inspection.needs_mineru:
        return True, "ocr", f"可疑：{inspection.reason}", inspection
    return False, "", "", inspection


def _document_import_counts(doc: Document, text_len: int | None = None) -> tuple[int, int]:
    """解析完成时的页数/文本长度（取不到按 0，绝不抛）。"""
    try:
        page_count = doc.pdf_page_count
        if page_count is None:
            page_count = len(storage.list_pages(doc.id))
    except Exception:  # noqa: BLE001 - 统计失败不能影响解析结果
        page_count = 0
    try:
        if text_len is None:
            text_len = len(storage.read_parsed(doc.id) or "")
    except Exception:  # noqa: BLE001
        text_len = 0
    return int(page_count or 0), int(text_len or 0)


def _emit_document_parsed(doc: Document, *, text_len: int | None = None) -> None:
    """解析完成 → 投递 ``document.parsed``（legacy hook，历史 ``api.on`` 插件用）。

    payload 里都是**普通值**，不放 ORM 对象：钩子在线程池里跑，跨线程用
    Session 上的对象会踩到「属性过期要重新查库」的坑。
    """
    try:
        page_count, text_len = _document_import_counts(doc, text_len)
        from ..plugins.hooks import emit_async

        emit_async(
            "document.parsed",
            {
                "document_id": doc.id,
                "page_count": page_count,
                "text_len": text_len,
                "is_scanned": bool(doc.is_scanned_pdf),
            },
        )
    except Exception:
        logger.warning(
            "投递 document.parsed 失败 doc=%s", getattr(doc, "id", "?"), exc_info=True
        )


def _emit_document_imported(
    doc: Document, *, text_len: int | None = None, reparsed: bool = False
) -> None:
    """解析/导入**完成** → 投递业务事件 ``document.imported``（F10）。

    这是**统一**的完成点（调用方必须已 commit ``indexing_status="completed"``）：
    后台 PDF 解析、同步上传（md/txt/csv/json/html/docx/图片/md.zip）、解析工坊
    ``ingest_md_text``、重新解析都走这里；不要再在解析中途（分段/commit 之前）发。
    ``reparsed=True`` 区分「首次导入」和「重新解析」。
    """
    try:
        page_count, text_len = _document_import_counts(doc, text_len)
        from ..plugins import events

        events.emit_async(
            "document.imported",
            {
                "document_id": doc.id,
                "file_name": str(getattr(doc, "display_name", "") or ""),
                "file_type": str(getattr(doc, "file_type", "") or ""),
                "page_count": page_count,
                "text_len": text_len,
                "is_scanned": bool(getattr(doc, "is_scanned_pdf", False)),
                "reparsed": bool(reparsed),
            },
        )
    except Exception:  # noqa: BLE001 - 事件投递不能影响解析结果
        logger.warning(
            "投递 document.imported 失败 doc=%s", getattr(doc, "id", "?"), exc_info=True
        )
    # 资料类型流水线：与 document.imported **同一完成时机**入队（后台线程执行，
    # 不阻塞解析/上传；领域表为空时不会调用 LLM；异常只会写日志）。
    try:
        from .material_pipeline import schedule as _schedule_material_pipeline

        _schedule_material_pipeline(getattr(doc, "id", ""))
    except Exception:  # noqa: BLE001 - 流水线调度失败不能影响资料入库
        logger.warning(
            "调度资料类型流水线失败 doc=%s", getattr(doc, "id", "?"), exc_info=True
        )


def migrate_question_chapters(
    db: Session, document_id: str, old_path: dict | None, new_path: dict
) -> dict:
    """目录重新提取后，把题目的 chapter_id 迁到新目录（返回统计）。

    为什么必须迁：`chapter_id` 是所有下游数据的锚点 —— 题目溯源、学习关卡、
    章节练习全按它查。重新提取会生成新 id，不迁的话老题全变孤儿：
    章节题量显示 0、学习关卡报「这一章还没有题目」，而题目其实好好躺在库里。

    映射优先级：
    1. **标题匹配**（归一化后相同）—— 最准，多数情况只是重新提取、章节没变
    2. **页码归属** —— 题目 `page_number` 落在新章节 `[start_page, end_page]` 里
       （依赖目录带页码，见 `sanitize_chapter_pages`）
    3. 都不中 → 保持不动（留在旧 id 上，由章节题量的页码兜底捞回）
    """
    from ..tools.learning_path_tools import title_key

    new_chapters = [
        c for c in (new_path or {}).get("chapters") or [] if isinstance(c, dict)
    ]
    if not new_chapters:
        return {"updated": 0, "by_title": 0, "by_page": 0, "kept": 0}

    new_ids = {str(c.get("id") or "").strip() for c in new_chapters}

    # ① 旧标题 → 旧 id
    old_by_key: dict[str, str] = {}
    for c in (old_path or {}).get("chapters") or []:
        if not isinstance(c, dict):
            continue
        oid = str(c.get("id") or "").strip()
        otitle = str(c.get("title") or "").strip()
        if oid and otitle:
            old_by_key[title_key(otitle)] = oid

    # 旧 id → 新 id（同名章节）
    by_title: dict[str, str] = {}
    for c in new_chapters:
        nid = str(c.get("id") or "").strip()
        ntitle = str(c.get("title") or "").strip()
        if not nid or not ntitle:
            continue
        oid = old_by_key.get(title_key(ntitle))
        if oid and oid != nid:
            by_title[oid] = nid

    # ② 页码 → 新章节 id
    ranges: list[tuple[int, int, str]] = []
    for c in new_chapters:
        nid = str(c.get("id") or "").strip()
        start = _page_of(c.get("start_page"))
        end = _page_of(c.get("end_page"))
        if nid and start is not None and end is not None and start <= end:
            ranges.append((start, end, nid))

    def page_chapter(page) -> str | None:
        page = _page_of(page)
        if page is None:
            return None
        for start, end, nid in ranges:
            if start <= page <= end:
                return nid
        return None

    rows = (
        db.query(QuestionProvenance)
        .filter(QuestionProvenance.document_id == document_id)
        .all()
    )
    updated = by_title_n = by_page_n = kept = 0
    for row in rows:
        current = str(row.chapter_id or "").strip()
        if current in new_ids:
            kept += 1
            continue
        target, reason = None, ""
        if current in by_title:
            target, reason = by_title[current], "title"
        else:
            target, reason = page_chapter(row.page_number), "page"
        if not target or target == current:
            kept += 1
            continue
        row.chapter_id = target
        updated += 1
        if reason == "title":
            by_title_n += 1
        else:
            by_page_n += 1
    if updated:
        db.commit()
        logger.info(
            "题目章节迁移 doc=%s：%d 道（标题 %d / 页码 %d），未动 %d 道",
            document_id,
            updated,
            by_title_n,
            by_page_n,
            kept,
        )
    return {
        "updated": updated,
        "by_title": by_title_n,
        "by_page": by_page_n,
        "kept": kept,
    }


def migrate_study_plans(
    db: Session, document_id: str, old_path: dict | None, new_path: dict
) -> dict:
    """目录重新提取后，把**学习计划**的 chapter_id 迁到新目录。

    和题目迁移是同一件事的两半：题目迁了、计划没迁的话，工作台会显示
    「这一章没有计划」，用户之前学了一半的进度看起来就像凭空丢了。

    映射只用**标题**（归一化后相同）—— 计划是「一章一份」的，按页码猜风险太大：
    猜错会把 A 章的进度挂到 B 章上，比不迁更糟。迁不动的保持原样（工作台里
    显示成「没有计划」，用户可以重新学，至少不会串到别的章）。
    """
    from ..tools.learning_path_tools import title_key

    new_chapters = [
        c for c in (new_path or {}).get("chapters") or [] if isinstance(c, dict)
    ]
    if not new_chapters:
        return {"updated": 0, "kept": 0}

    new_ids = {str(c.get("id") or "").strip() for c in new_chapters}

    # 旧标题 → 新 id
    new_by_key: dict[str, str] = {}
    for c in new_chapters:
        nid = str(c.get("id") or "").strip()
        ntitle = str(c.get("title") or "").strip()
        if nid and ntitle:
            new_by_key[title_key(ntitle)] = nid

    # 旧 id → 旧标题（用来查新 id）
    old_title_by_id: dict[str, str] = {}
    for c in (old_path or {}).get("chapters") or []:
        if not isinstance(c, dict):
            continue
        oid = str(c.get("id") or "").strip()
        otitle = str(c.get("title") or "").strip()
        if oid and otitle:
            old_title_by_id[oid] = otitle

    from ..models import ChapterStudyPlan

    rows = (
        db.query(ChapterStudyPlan)
        .filter(ChapterStudyPlan.document_id == document_id)
        .all()
    )
    updated = kept = 0
    for plan in rows:
        current = str(plan.chapter_id or "").strip()
        if current in new_ids:
            kept += 1
            continue
        title = old_title_by_id.get(current) or str(plan.chapter_title or "").strip()
        target = new_by_key.get(title_key(title)) if title else None
        if not target or target == current:
            kept += 1
            continue
        plan.chapter_id = target
        # 章节名以新目录为准（标题可能被重新措辞过）
        for c in new_chapters:
            if str(c.get("id") or "").strip() == target:
                new_title = str(c.get("title") or "").strip()
                if new_title:
                    plan.chapter_title = new_title[:200]
                break
        updated += 1
    if updated:
        db.commit()
        logger.info(
            "学习计划章节迁移 doc=%s：%d 份，未动 %d 份", document_id, updated, kept
        )
    return {"updated": updated, "kept": kept}


def _page_of(value) -> int | None:
    """页码转正整数（脏值一律 None）。"""
    if isinstance(value, bool):
        return None
    try:
        page = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return page if page > 0 else None


def _ocr_progress_path(doc_id: str) -> Path:
    return storage.document_dir(doc_id) / "ocr_parts" / "progress.json"


#: 已请求取消解析的 doc_id。后台线程在每段 OCR 之间检查一次，
#: 发现命中就立刻退出 —— 删掉文档后不能再继续烧云端 OCR 额度。
_CANCELLED_PARSE: set[str] = set()
_CANCEL_LOCK = threading.Lock()


def _cancel_parse(doc_id: str) -> None:
    """请求取消某文档的后台解析（解析线程会在下一个分片边界退出）。"""
    with _CANCEL_LOCK:
        _CANCELLED_PARSE.add(doc_id)


def _parse_cancelled(doc_id: str) -> bool:
    with _CANCEL_LOCK:
        return doc_id in _CANCELLED_PARSE


def _clear_cancel(doc_id: str) -> None:
    with _CANCEL_LOCK:
        _CANCELLED_PARSE.discard(doc_id)


def _write_ocr_progress(doc_id: str, done_pages: int, total_pages: int) -> None:
    """把 OCR 进度写成 progress.json，状态接口据此显示「已 OCR x/y 页」。

    不用 DB 列：documents 表没有这两个字段，加列要动迁移；
    而进度本来就是「解析期间的临时状态」，跟着分段缓存放一起最合适，
    整本解析成功后会随缓存目录一起删掉。
    """
    path = _ocr_progress_path(doc_id)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps({"done": int(done_pages), "total": int(total_pages)}),
            encoding="utf-8",
        )
    except Exception:  # noqa: BLE001 - 进度写失败不能影响解析
        logger.debug("写 OCR 进度失败 doc=%s", doc_id, exc_info=True)


def read_ocr_progress(doc_id: str) -> tuple[int, int] | None:
    """读回 (已完成页数, 总页数)；没有进度返回 None。"""
    path = _ocr_progress_path(doc_id)
    try:
        if not path.is_file():
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
        return int(data.get("done") or 0), int(data.get("total") or 0)
    except Exception:  # noqa: BLE001
        return None


def _background_parse(
    doc_id: str,
    filename: str,
    content: bytes,
    collection_id: Optional[str],
    force_scanned: bool,
    reparsed: bool = False,
) -> None:
    """后台线程执行文档解析（MinerU 可能耗时数分钟）。

    MinerU 轮询期间不占用 DB 连接，避免拖垮连接池。
    """
    from ..core.database import SessionLocal

    # 新的一轮解析开始：清掉上一轮可能残留的取消标记
    _clear_cancel(doc_id)
    t_start = time.monotonic()
    print(f"[parse] start doc={doc_id} bytes={len(content)}", flush=True)

    # 重活先在无 Session 下做：扫描 PDF 的 MinerU 可能长达数十分钟
    pre_mineru: dict | None = None
    pre_reason: str | None = None
    blocked_reason: str | None = None
    # 分段 OCR 结果缓存：一段 200 页约 2 分钟，超时/断网后重试要能从断点继续，
    # 而不是把整本书重跑一遍（实测重跑一次白烧 200 页额度）。
    ocr_cache_dir = storage.document_dir(doc_id) / "ocr_parts"
    ext = parser.file_extension(filename)
    try:
        if ext in parser.PDF_EXTENSIONS:
            if _parse_cancelled(doc_id):
                logger.info("解析已取消（文档已删除）doc=%s", doc_id)
                return
            use_mineru, parse_method, reason, _insp = _resolve_pdf_parse(
                content, force_scanned=force_scanned
            )
            print(
                f"[parse] policy doc={doc_id} mineru={use_mineru} method={parse_method} reason={reason} elapsed={time.monotonic()-t_start:.2f}s",
                flush=True,
            )
            if use_mineru:
                try:
                    logger.info(
                        "后台 MinerU 开始（不占 DB）doc=%s parse_method=%s reason=%s",
                        doc_id,
                        parse_method,
                        reason,
                    )
                    pre_mineru = mineru_service.parse_pdf(
                        content,
                        parse_method=parse_method,
                        filename=filename,
                        progress=lambda done, total: _write_ocr_progress(doc_id, done, total),
                        cache_dir=ocr_cache_dir,
                        should_cancel=lambda: _parse_cancelled(doc_id),
                    )
                    pre_reason = reason
                    print(
                        f"[parse] mineru_done doc={doc_id} elapsed={time.monotonic()-t_start:.2f}s pages={len((pre_mineru or {}).get('pages') or [])}",
                        flush=True,
                    )
                except ParseCancelled:
                    logger.info("解析被取消（文档已删除）doc=%s", doc_id)
                    shutil.rmtree(str(ocr_cache_dir), ignore_errors=True)
                    return
                except MineruUnavailable as exc:
                    # 需要 OCR 但本机不可用：排队等待，不算失败
                    blocked_reason = f"{reason}（等待 OCR：{exc.message}）"
    except Exception as e:
        logger.warning("后台 MinerU 失败 doc=%s: %s", doc_id, e)
        db = SessionLocal()
        try:
            doc = db.query(Document).filter(Document.id == doc_id).first()
            if doc:
                doc.indexing_status = "failed"
                doc.parse_reason = f"解析失败：{str(e)[:450]}"
                doc.updated_at = datetime.now(timezone.utc)
                db.commit()
        except Exception:
            pass
        finally:
            db.close()
        return

    if blocked_reason is not None:
        # 需要 OCR 但本机 MinerU 不可用：排队等待，不占资源、不自动重试
        db = SessionLocal()
        try:
            doc = db.query(Document).filter(Document.id == doc_id).first()
            if doc:
                doc.indexing_status = "blocked"
                doc.parse_reason = blocked_reason
                doc.updated_at = datetime.now(timezone.utc)
                db.commit()
                logger.info("文档等待 OCR（MinerU 未就绪）doc=%s", doc_id)
        finally:
            db.close()
        return

    db = SessionLocal()
    try:
        doc = db.query(Document).filter(Document.id == doc_id).first()
        if not doc:
            return
        kb = KnowledgeBaseService()
        if pre_mineru is not None:
            pages_md = pre_mineru["page_mds"]
            all_images = pre_mineru["images"] or {}
            name_map = kb._persist_mineru_images_once(db, doc, all_images)
            rewritten_pages: list[str] = []
            for p in pages_md:
                rewritten = kb._apply_image_refs(p["markdown"], name_map)
                rewritten_pages.append(rewritten)
                p["markdown"] = rewritten
            storage.save_pages(doc.id, rewritten_pages)
            doc.is_scanned_pdf = True
            doc.parse_reason = pre_reason
        else:
            t_ingest = time.monotonic()
            kb._parse_and_ingest(db, doc, content, force_scanned=force_scanned)
            print(
                f"[parse] ingest_done doc={doc_id} ingest={time.monotonic()-t_ingest:.2f}s total={time.monotonic()-t_start:.2f}s",
                flush=True,
            )
        # PDF 字节用完立刻放：46.9 MB 的 content 如果一直持有到函数结束，
        # 平板上白白占着内存（实测解析后 PSS 多 189 MB）。
        del content
        gc.collect()
        # 整本解析成功：分段缓存可以清掉了（它只为「断点续跑」存在）
        shutil.rmtree(str(ocr_cache_dir), ignore_errors=True)
        doc.indexing_status = "completed"
        doc.pdf_page_count = len(storage.list_pages(doc_id))
        kb.segment_document(db, doc)
        print(f"[parse] segment_done doc={doc_id} total={time.monotonic()-t_start:.2f}s", flush=True)
        doc.segment_status = "completed"
        doc.updated_at = datetime.now(timezone.utc)
        db.commit()
        # 多端同步：资料元数据 + 全部分段（笔记本端没有原文件也能看目录/正文）
        _enqueue_document(db, doc)
        _enqueue_segments(db, doc_id)

        # 读侧走远端之后，解析结果必须尽快出现在云端：解析完成即上传
        # （幂等；失败只记日志，下一轮同步会再次上传）
        try:
            from .cloud_import import push_thumbnail, upload_document
            from .sync import _access_token

            token = _access_token(db)
            uploaded = upload_document(db, doc_id, token)
            if not uploaded.get("ok"):
                logger.info("解析结果未上传（%s）doc=%s", uploaded.get("error"), doc_id)
            else:
                # 封面也一起传：其他端没有本机缩略图，不上传就只能显示占位图。
                # 缩略图是懒生成的（以前只在前端请求时才生成），这里先主动生成。
                try:
                    from .thumbnail import thumb_service

                    original = storage.read_original(doc_id)
                    if original and (doc.file_type or "").lower() == "pdf":
                        thumb_service.ensure_thumbnail(doc_id, original)
                    thumb = push_thumbnail(db, doc_id, token)
                    if not thumb.get("ok"):
                        logger.info(
                            "封面未上传（%s）doc=%s", thumb.get("error"), doc_id
                        )
                except Exception:  # noqa: BLE001
                    logger.warning("封面上传失败 doc=%s", doc_id, exc_info=True)
        except Exception:  # noqa: BLE001 - 上传失败不能影响本地解析结果
            logger.warning("解析结果上传失败 doc=%s", doc_id, exc_info=True)
        parsed_text = storage.read_parsed(doc_id) or ""
        # 插件事件：document.parsed（legacy）+ document.imported（F10 业务事件）。
        # 此时 indexing_status 已 commit 为 completed，插件能看到完整分段（F10-9）。
        _emit_document_parsed(doc, text_len=len(parsed_text))
        _emit_document_imported(doc, text_len=len(parsed_text), reparsed=reparsed)
        if parsed_text.strip():
            try:
                chroma_store.index_document(doc_id, parsed_text)
            except Exception as ie:
                logger.warning("向量化失败 doc=%s: %s", doc_id, ie)
            # 索引建好后把向量推给 zhixu（多端复用，换设备不用重算）。
            # _background_parse 跑在独立线程里，可以安全地新开事件循环。
            try:
                import asyncio

                from .sync import sync_service

                loop = asyncio.new_event_loop()
                try:
                    loop.run_until_complete(sync_service.push_vectors(db, doc_id))
                finally:
                    loop.close()
            except Exception as se:
                logger.warning("推送向量失败 doc=%s: %s", doc_id, se)
        print(f"[parse] complete doc={doc_id} total={time.monotonic()-t_start:.2f}s", flush=True)
        try:
            from .task import evaluate
            evaluate(db)
        except Exception as te:
            logger.warning("任务检查失败 doc=%s: %s", doc_id, te)

        if doc.zone == "study":
            try:
                from ..agents.learning_path_agent import schedule_learning_path

                def _schedule():
                    try:
                        schedule_learning_path(doc_id)
                    except Exception as le:
                        logger.warning("后台调度学习路径失败 doc=%s: %s", doc_id, le)

                _spawn_background(_schedule)
            except Exception as le:
                logger.warning("调度学习路径失败 doc=%s: %s", doc_id, le)
    except Exception as e:
        logger.warning("后台解析失败 doc=%s: %s", doc_id, e)
        try:
            doc = db.query(Document).filter(Document.id == doc_id).first()
            if doc:
                doc.indexing_status = "failed"
                doc.updated_at = datetime.now(timezone.utc)
                db.commit()
        except Exception:
            pass
    finally:
        db.close()


def _spawn_background(fn, *args) -> None:
    """在后台执行：统一走有界 worker，避免"随用随开裸线程"把并发打满。

    以前这里是直接 threading.Thread(...)，几个大活一起来就会同时读大文件、
    抢 SQLite 写。现在由 services/jobs.py 统一限并发（见 JOB_MAX_WORKERS）。
    """
    from .jobs import jobs

    jobs.spawn(fn, *args)


DEFAULT_STUDY_COLLECTION_ID = "default-study"
DEFAULT_LIFE_COLLECTION_ID = "default-life"


def ensure_default_collections(db: Session) -> None:
    """确保默认**学习区**存在。

    **ID 必须固定**（不用随机 UUID）：两台设备各自生成 UUID 的话，
    平板上传的资料挂在平板的分区下，笔记本默认选中自己的分区就看不到
    （数据同步过来了，但按 collection_id 过滤时对不上）。

    **不再建「生活区」**：产品上资料一律归学习区（生活区只在检索/对话里用，
    不需要独立分区）。老库里残留的 zone=life 分区由
    :func:`merge_collections_into_study` 迁移时清掉。
    """
    if db.query(KBCollection).first() is not None:
        return

    study = KBCollection(
        id=DEFAULT_STUDY_COLLECTION_ID, name="学习区", zone="study", is_default=True
    )
    db.add(study)
    db.commit()
    _enqueue_collection(db, study)


def merge_collections_into_study(db: Session) -> dict:
    """把历史遗留的重复分区合并进 ``default-study``，并清掉 zone=life。

    老版本用随机 UUID 建默认分区，两台设备同步后会出现
    「学习区/生活区/学习区/生活区」四个同名标签；产品上又不需要生活区。
    这里做一次性收口：

    1. 所有 zone=life 的资料 → zone=study、collection_id=default-study
    2. 所有非 default-study 的 study 分区 → 其资料的 collection_id 改成 default-study
    3. 删掉除 default-study 外的所有分区
    4. 被改过的资料 enqueue 到同步 outbox（推到 zhixu + 其他设备）
    """
    from ..models import Document, DocumentGroup

    study = db.get(KBCollection, DEFAULT_STUDY_COLLECTION_ID)
    if study is None:
        # 老库里可能已经有一个同名「学习区」（老版本用随机 UUID 建的默认分区）。
        # 这时直接插 default-study 会撞 UNIQUE(user_id, name) —— 先把老分区改个名让出位置，
        # 下面的合并会把它的资料重新指到 default-study，最后再把它删掉。
        legacy = db.query(KBCollection).filter(KBCollection.name == "学习区").first()
        if legacy is not None:
            legacy.name = f"学习区（旧-{str(legacy.id)[:8]}）"
            db.flush()
        study = KBCollection(
            id=DEFAULT_STUDY_COLLECTION_ID, name="学习区", zone="study", is_default=True
        )
        db.add(study)
        db.commit()

    others = (
        db.query(KBCollection)
        .filter(KBCollection.id != DEFAULT_STUDY_COLLECTION_ID)
        .all()
    )
    other_ids = [c.id for c in others]

    moved = 0
    if other_ids:
        # 资料：分区改成 default-study，生活区的一并改成 study
        docs = (
            db.query(Document)
            .filter(Document.collection_id.in_(other_ids))
            .all()
        )
        for doc in docs:
            doc.collection_id = DEFAULT_STUDY_COLLECTION_ID
            doc.zone = "study"
            moved += 1
        # 资料组也归到学习区（GlobalDocument 是全局去重表，不分分区，不用动）
        db.query(DocumentGroup).filter(
            DocumentGroup.collection_id.in_(other_ids)
        ).update(
            {DocumentGroup.collection_id: DEFAULT_STUDY_COLLECTION_ID},
            synchronize_session=False,
        )
        # 生活区但 collection_id 已经是 default-study 的（理论上没有）也顺手清 zone
        db.query(Document).filter(Document.zone == "life").update(
            {Document.zone: "study"}, synchronize_session=False
        )

    # 删掉多余分区
    removed = 0
    for col in others:
        db.delete(col)
        removed += 1

    db.commit()

    # 被改过的资料要同步出去，否则其他设备还挂在老分区下
    if moved:
        for doc in db.query(Document).filter(
            Document.collection_id == DEFAULT_STUDY_COLLECTION_ID
        ).all():
            _enqueue_document(db, doc)

    if removed or moved:
        logger.warning(
            "分区合并完成：移走 %s 本资料、删掉 %s 个多余分区（统一到 %s）",
            moved,
            removed,
            DEFAULT_STUDY_COLLECTION_ID,
        )
    return {"documents_moved": moved, "collections_removed": removed}


def _existing_tables(db: Session) -> set[str]:
    """当前库里真实存在的表（用于过滤「老库历史表名」的兜底清单）。

    注意用 db.connection()（Connection 才有 exec_driver_sql；Engine 上没这个方法）。
    """
    try:
        conn = db.connection()
        if getattr(conn.dialect, "name", "") != "sqlite":
            return set()
        return {
            row[0]
            for row in conn.exec_driver_sql(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
    except Exception:
        logger.warning("读取表清单失败，跳过表名过滤", exc_info=True)
        return set()


def _fk_columns_to(db: Session, target: str) -> list[tuple[str, str]]:
    """自省「真实外键」：找出所有 -> target 的 (表, 列)。

    为什么要自省而不是硬编码：老库里 question_id 是**真实外键**（NO ACTION），
    而 ORM 里这些列只是普通 String、没有声明外键；只查 ORM 认为的引用表会漏，
    一旦漏掉就 FOREIGN KEY constraint failed、整个删除 500。
    """
    rows: list[tuple[str, str]] = []
    try:
        conn = db.connection()
        if getattr(conn.dialect, "name", "") != "sqlite":
            return rows
        tables = [
            r[0]
            for r in conn.exec_driver_sql(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        ]
        for table in tables:
            if table.startswith("sqlite_"):
                continue
            for row in conn.exec_driver_sql(f'PRAGMA foreign_key_list("{table}")'):
                # row = (id, seq, table, from, to, on_update, on_delete, match)
                if row[2] == target and row[3] != "id":
                    rows.append((table, row[3]))
    except Exception:
        logger.warning("自省外键失败（target=%s），将只用内置清单", target, exc_info=True)
    return rows


# 内置兜底：非 SQLite 或自省失败时至少覆盖已知的这几张表
_FK_TO_QUESTIONS_FALLBACK: tuple[tuple[str, str], ...] = (
    ("question_provenance", "question_id"),
    ("quiz_answers", "question_id"),
    ("quiz_session_questions", "question_id"),
    ("tutor_sessions", "question_id"),
    ("user_question_refs", "question_id"),
)

# 删资料时要一并清掉的「按 document_id 外键指向 documents」的已知表（自省之外兜底）
_FK_TO_DOCUMENTS_FALLBACK: tuple[tuple[str, str], ...] = (
    ("document_segments", "document_id"),
    ("question_provenance", "document_id"),
    ("question_tags", "document_id"),
    ("quiz_sessions", "document_id"),
    ("tutor_sessions", "document_id"),
    ("user_notes", "document_id"),
    ("user_question_refs", "document_id"),
    # 试卷是主程序独立表，模型里没有声明真实外键；显式列入，否则删资料后
    # exam_papers 会留下孤儿行，试卷列表还能看到、再点删除就直接 500。
    ("exam_papers", "document_id"),
    ("exam_attempts", "document_id"),
)


def _question_referenced_elsewhere(db: Session, qid: str, refs: list[tuple[str, str]]) -> bool:
    """这道全局题是否还被任何一张表引用（题目会跨资料复用）。"""
    for table, column in refs:
        if table == "global_questions":
            continue
        try:
            hit = db.execute(
                sql_text(f'SELECT 1 FROM "{table}" WHERE "{column}" = :qid LIMIT 1'),
                {"qid": qid},
            ).first()
        except Exception:
            # 表/列不存在等：宁可保守不删（少删一道题不会坏数据，删错会 500）
            logger.warning("检查题目引用失败 %s.%s", table, column, exc_info=True)
            return True
        if hit:
            return True
    return False


def resume_interrupted_parses(db: Session) -> tuple[int, int]:
    """进程启动时处理「中断的解析」：优先重新入队，而不是一律标失败。

    背景：解析跑在后台线程里，进程一重启线程就没了；而文档行可能停在
    pending（线程还没起）或 processing（跑到一半）。旧实现只把 processing
    标成 failed，pending 则永远显示「排队中」，既没有线程也没有出口。

    返回 (重新入队数, 判失败数)：
    - 原文件还在       → 重新起线程解析（结果覆盖写，可重入）
    - 原文件缺失/读不出 → 标 failed，别再假装在排队
    - "importing"      → 来源是书本包（分页稿已随包落盘），**绝不重解析**，只标 failed

    注意最后一条：书本包导入期间文档是 "importing"（不是 "processing"）。进程在这几分钟里
    重启的话，导入线程就没了；此时若按「中断的解析」重新入队，就会白跑 MinerU 甚至把包里
    已经解析好的分页稿覆盖掉 —— 所以这里只把状态收干净，让用户重新导入。

    这个函数只在**进程启动时**调用（main.py），那一刻不可能有活的导入，所以
    "importing → failed" 不需要再判「多久没动」。
    """
    rows = (
        db.query(Document)
        .filter(Document.indexing_status.in_(("pending", "processing", "importing")))
        .all()
    )
    if not rows:
        return (0, 0)

    requeued = 0
    failed = 0
    for doc in rows:
        if doc.indexing_status == "importing":
            doc.indexing_status = "failed"
            doc.parse_reason = "书本包导入中断，请重新导入（分页稿可能不完整）"
            doc.updated_at = datetime.now(timezone.utc)
            db.commit()
            failed += 1
            continue
        path = storage.original_path(doc.id)
        content: bytes | None = None
        if path is not None and path.is_file():
            try:
                content = path.read_bytes()
            except Exception:
                content = None
        if not content:
            doc.indexing_status = "failed"
            doc.parse_reason = "重启导致解析中断，且原文件缺失，请删除后重新上传"
            doc.updated_at = datetime.now(timezone.utc)
            failed += 1
            continue
        doc.indexing_status = "processing"
        doc.parse_reason = None
        doc.updated_at = datetime.now(timezone.utc)
        db.commit()
        _spawn_background(
            _background_parse,
            doc.id,
            path.name if path is not None else doc.display_name,
            content,
            doc.collection_id,
            bool(doc.is_scanned_pdf),
        )
        requeued += 1
    db.commit()
    return (requeued, failed)


def _resolve_collection(db: Session, collection_id: Optional[str]) -> KBCollection:
    if collection_id:
        col = db.get(KBCollection, collection_id)
        if not col:
            raise AppError("集合不存在")
        return col
    col = db.query(KBCollection).filter(KBCollection.zone == "study").first()
    if not col:
        col = KBCollection(name="默认", zone="study")
        db.add(col)
        db.commit()
    return col


class KnowledgeBaseService:
    """知识库领域服务。"""

    # 是否在解析完成后自动调度学习路径 Agent（由 api 层设置）
    AUTO_LEARNING_PATH = True

    # ---- 集合 ----

    def list_collections(self, db: Session) -> list[KBCollection]:
        return db.query(KBCollection).order_by(KBCollection.created_at).all()

    def create_collection(self, db: Session, name: str, zone: str = "study", description: Optional[str] = None) -> KBCollection:
        col = KBCollection(name=name, zone=zone, description=description)
        db.add(col)
        db.commit()
        db.refresh(col)
        _enqueue_collection(db, col)
        return col

    def update_collection(self, db: Session, collection_id: str, name: Optional[str], description: Optional[str]) -> KBCollection:
        col = db.get(KBCollection, collection_id)
        if not col:
            raise NotFoundError("集合不存在")
        if name is not None:
            col.name = name
        if description is not None:
            col.description = description
        db.commit()
        db.refresh(col)
        _enqueue_collection(db, col)
        return col

    # ---- 文档上传 ----

    def ingest_md_text(
        self,
        db: Session,
        *,
        filename: str,
        md_text: str,
        images_map: dict[str, bytes] | None = None,
        collection_id: Optional[str] = None,
    ) -> Document:
        """导入 markdown 文本（含图片）：落图床 + 改写引用 + 注册 + 入库 + 分段 + 向量化。

        用于 doc-parse 工坊（MinerU 解析结果导入）与 md.zip 导入。
        """
        content = md_text.encode("utf-8")
        content_hash = sha256_hex(content)
        col = _resolve_collection(db, collection_id)

        existing_doc = db.query(Document).filter(Document.content_hash == content_hash).first()
        if existing_doc:
            raise AppError("该文件已上传过，请勿重复上传", status_code=409)

        doc = Document(
            collection_id=col.id,
            display_name=filename,
            zone=col.zone,
            content_hash=content_hash,
            file_type="md",
            # 同 ingest_upload：本函数在请求内同步完成解析，直接写 processing，
            # 不要留下「已入库但没人在解析」的 pending 中间态
            indexing_status="processing",
        )
        db.add(doc)
        db.commit()
        db.refresh(doc)

        # 保存 md 文本 + 原始文件
        storage.save_parsed(doc.id, md_text)
        storage.save_original(doc.id, filename, content)

        # 图片落图床 + 改写引用 + 注册
        md_final = md_text
        for idx, (name, data) in enumerate((images_map or {}).items(), 1):
            ext = Path(name).suffix or ".png"
            new_name = image_file_name(Path(filename).stem, 0, idx, ext.lstrip("."))
            storage.save_image(doc.id, new_name, data)
            db.add(DocumentImage(
                document_id=doc.id, page_num=0, image_index=idx,
                file_name=new_name, relative_path=f"images/{new_name}",
            ))
            md_final = md_final.replace(name, f"images/{new_name}")
            md_final = md_final.replace(f"images/images/{new_name}", f"images/{new_name}")
        db.commit()
        storage.save_parsed(doc.id, md_final)

        # 分段 + 向量化
        try:
            self.segment_document(db, doc)
            doc.segment_status = "completed"
        except Exception as e:
            logger.warning("分段失败 doc=%s: %s", doc.id, e)
        try:
            if md_final.strip():
                chroma_store.index_document(doc.id, md_final)
        except Exception as e:
            logger.warning("向量化失败 doc=%s: %s", doc.id, e)

        doc.indexing_status = "completed"
        db.commit()
        # 解析工坊：**commit completed 之后**才发事件（F10-9：否则插件抢先看到
        # processing / 还没分段的文档）
        _emit_document_parsed(doc, text_len=len(md_final))
        _emit_document_imported(doc, text_len=len(md_final))
        # 解析工坊 / md.zip 与普通上传共用同一条多端同步出口。
        _enqueue_document(db, doc)
        _enqueue_segments(db, doc.id)
        return doc

    def ingest_upload(
        self,
        db: Session,
        *,
        filename: str,
        content: bytes,
        collection_id: Optional[str] = None,
        force_scanned: bool = False,
        async_parse: bool = False,
        group_id: Optional[str] = None,
        public_item_id: Optional[str] = None,
        public_item_version: Optional[str] = None,
        allow_duplicate_content: bool = False,
    ) -> Document:
        """上传入库：全局去重 + 存储 + 解析分发。async_parse=True 时解析放后台。

        allow_duplicate_content=True（公开资料书架专用）：允许与已有文档内容相同，
        生成一份归属独立的文档（不占用、不改动别人的文档）。普通上传仍按 409 拒绝。
        """
        ext = parser.file_extension(filename)
        if ext not in parser.SUPPORTED_EXTENSIONS:
            raise AppError(f"不支持的文件类型: {ext}")

        content_hash = sha256_hex(content)
        col = _resolve_collection(db, collection_id)

        # 全局文件去重
        existing_doc = db.query(Document).filter(Document.content_hash == content_hash).first()
        if existing_doc and not allow_duplicate_content:
            raise AppError("该文件已上传过，请勿重复上传", status_code=409)

        global_doc = db.query(GlobalDocument).filter(GlobalDocument.content_hash == content_hash).first()

        doc = Document(
            collection_id=col.id,
            global_document_id=global_doc.id if global_doc else None,
            display_name=filename,
            zone=col.zone,
            content_hash=content_hash,
            file_type=parser.detect_file_type(filename),
            # 直接写 processing：以前是先落 pending、等文件落盘后才改 processing 并起线程，
            # 那个窗口里数据库写着「排队中」但根本没人干活 —— 请求一旦在这窗口里中断
            # 或进程被杀，文档就永久卡在 pending（无线程、也没有任何重试能救）。
            indexing_status="processing",
            # 公开资料书架下载入库时写入来源标识；普通上传保持 NULL
            public_item_id=(public_item_id or None),
            public_item_version=(public_item_version or None),
        )
        if not doc.id:
            from ..utils import new_id

            doc.id = new_id()
        if group_id:
            from .doc_group import doc_group_service

            doc_group_service.assign_doc(db, doc, group_id)
        db.add(doc)
        db.commit()
        db.refresh(doc)

        # 保存原始文件到文档文件夹
        storage.save_original(doc.id, filename, content)
        if not global_doc:
            original_path = storage.original_path(doc.id)
            gpath = original_path if original_path else storage.save_original(doc.id, filename, content)
            global_doc = GlobalDocument(
                content_hash=content_hash,
                original_filename=filename,
                mime_type=ext,
                file_size=len(content),
                storage_path=str(gpath),
            )
            db.add(global_doc)
            db.commit()
            doc.global_document_id = global_doc.id
            db.commit()

        # 解析分发：async_parse=True 时后台执行（扫描件可能耗时数分钟），立即返回 pending
        if async_parse:
            doc.indexing_status = "processing"
            if force_scanned:
                doc.is_scanned_pdf = True
            doc.updated_at = datetime.now(timezone.utc)
            db.commit()
            _spawn_background(
                _background_parse,
                doc.id,
                filename,
                content,
                collection_id,
                force_scanned,
            )
            return doc

        try:
            result = self._parse_and_ingest(db, doc, content, force_scanned=force_scanned)
            doc.indexing_status = "completed"
            doc.pdf_page_count = len(result.get("pages", [])) if result.get("pages") else None
            self.segment_document(db, doc)
            doc.segment_status = "completed"
            parsed_text = storage.read_parsed(doc.id) or ""
            if parsed_text.strip():
                try:
                    chroma_store.index_document(doc.id, parsed_text)
                except Exception as ie:
                    logger.warning("向量化失败 doc=%s: %s", doc.id, ie)
        except Exception as e:
            doc.indexing_status = "failed"
            doc.updated_at = datetime.now(timezone.utc)
            db.commit()
            raise AppError(f"解析失败: {e}") from e

        doc.updated_at = datetime.now(timezone.utc)
        db.commit()
        # 同步上传完成（md / txt / csv / json / html / docx / 图片 / md.zip / 小 PDF）：
        # 统一在 commit completed 之后发事件（F10-9，之前这些类型完全不发）。
        parsed_text = storage.read_parsed(doc.id) or ""
        _emit_document_parsed(doc, text_len=len(parsed_text))
        _emit_document_imported(doc, text_len=len(parsed_text))
        # 多端同步：资料元数据 + 全部分段。
        # 后台解析（PDF）在 `_background_parse` 里入队；**同步解析这条路（md / txt /
        # docx 等）以前漏了文档这一条** —— 结果云端只有分段、没有 documents 行，
        # 另一台设备拉下来就是一堆指向不存在文档的孤儿分段（2026-12-04 平板上实测）。
        _enqueue_document(db, doc)
        _enqueue_segments(db, doc.id)
        return doc

    def _discard_staged_document(self, db: Session, doc_id: str) -> None:
        """清理暂存/半成品文档：数据库行、分段、图片、文件都删掉，不动其它文档。"""
        try:
            db.rollback()
        except Exception:  # noqa: BLE001
            pass
        try:
            db.query(DocumentSegment).filter(DocumentSegment.document_id == doc_id).delete(
                synchronize_session=False
            )
            db.query(DocumentImage).filter(DocumentImage.document_id == doc_id).delete(
                synchronize_session=False
            )
            db.query(Document).filter(Document.id == doc_id).delete(
                synchronize_session=False
            )
            db.commit()
        except Exception:  # noqa: BLE001
            db.rollback()
            logger.warning("清理暂存文档失败 doc=%s", doc_id, exc_info=True)
        try:
            storage.delete_document(doc_id)
            storage.delete_thumbnail(doc_id)
        except Exception:  # noqa: BLE001
            logger.warning("清理暂存文档文件失败 doc=%s", doc_id, exc_info=True)

    def replace_document_content(
        self,
        db: Session,
        doc_id: str,
        *,
        filename: str,
        content: bytes,
        public_item_id: Optional[str] = None,
        public_item_version: Optional[str] = None,
    ) -> Document:
        """用新文件原地替换已有文档的内容，**保留文档 ID 与全部学习记录**。

        为什么这么做（Issue #26）：笔记、刷题会话/答题记录、辅导会话、学习计划都按
        document_id 关联。以前更新公开资料是「先删旧文档再入库新文档」，删除会级联清掉
        这些记录，且删除独立提交、新版本入库失败也回不来。这里改成：

        1. 新版本先放进同库的**暂存文档**（独立 id、独立目录）完成解析与分段；
        2. 暂存解析失败 → 丢弃暂存数据，正式文档的原文件、分段、版本号原样保留；
        3. 暂存成功 → 文件目录与分段/图片行一次性切到正式文档 id 上，文档行原地更新
           内容字段（id 不变），所有按 document_id 关联的用户数据继续有效；
        4. 历史题目（question_provenance）保留，只把指向旧分段的 segment_id 置空
           （与重新解析 `reparse_document` 的处理一致）。
        """
        doc = self.get_document(db, doc_id)
        ext = parser.file_extension(filename)
        if ext not in parser.SUPPORTED_EXTENSIONS:
            raise AppError(f"不支持的文件类型: {ext}")
        content_hash = sha256_hex(content)
        from ..utils import new_id

        staging_id = new_id()
        staging = Document(
            id=staging_id,
            collection_id=doc.collection_id,
            group_id=None,
            display_name=filename[:255],
            zone=doc.zone,
            content_hash=content_hash,
            file_type=parser.detect_file_type(filename),
            indexing_status="processing",
        )
        db.add(staging)
        db.commit()

        try:
            storage.save_original(staging_id, filename, content)
            result = self._parse_and_ingest(db, staging, content, force_scanned=False)
            if staging.indexing_status == "blocked":
                raise AppError("新版本需要 OCR 解析，当前 OCR 服务不可用，已保留当前版本")
            pages = result.get("pages") or []
            staging.pdf_page_count = len(pages) if pages else None
            staging.indexing_status = "completed"
            staging.updated_at = datetime.now(timezone.utc)
            db.commit()
            self.segment_document(db, staging)
            staging.segment_status = "completed"
            db.commit()
        except Exception as exc:
            logger.warning(
                "公开资料更新暂存失败，保留原版本 doc=%s: %s", doc_id, exc, exc_info=True
            )
            self._discard_staged_document(db, staging_id)
            if isinstance(exc, AppError):
                raise
            raise AppError("新版本解析失败，已保留当前可用版本") from exc

        # ---- 切换：先搬目录（出问题可恢复），再在一个事务里切 DB ----
        _cancel_parse(doc_id)
        docs_root = storage.document_dir(doc_id).parent
        live_dir = storage.document_dir(doc_id)
        stage_dir = storage.document_dir(staging_id)
        backup_dir = docs_root / f".backup-{doc_id}-{new_id()[:8]}"
        moved_old = False
        try:
            if live_dir.exists():
                live_dir.rename(backup_dir)
                moved_old = True
            stage_dir.rename(live_dir)
        except Exception as exc:
            if moved_old and backup_dir.exists() and not live_dir.exists():
                backup_dir.rename(live_dir)
            self._discard_staged_document(db, staging_id)
            raise AppError("更新失败，已保留当前可用版本") from exc

        def _restore_dirs() -> None:
            try:
                if live_dir.exists():
                    shutil.rmtree(str(live_dir), ignore_errors=True)
                if moved_old and backup_dir.exists():
                    backup_dir.rename(live_dir)
            except Exception:  # noqa: BLE001
                logger.error("恢复文档目录失败 doc=%s", doc_id, exc_info=True)

        try:
            existing_tables = set(sa_inspect(db.get_bind()).get_table_names())
            for table in ("question_provenance", "user_question_refs", "tutor_sessions"):
                if table in existing_tables:
                    db.execute(
                        sql_text(f"UPDATE {table} SET segment_id = NULL WHERE document_id = :d"),
                        {"d": doc_id},
                    )
            db.query(DocumentSegment).filter(DocumentSegment.document_id == doc_id).delete(
                synchronize_session=False
            )
            db.query(DocumentImage).filter(DocumentImage.document_id == doc_id).delete(
                synchronize_session=False
            )
            # 暂存文档的分段/图片归到正式文档名下（ID 保留，引用不断）
            db.query(DocumentSegment).filter(
                DocumentSegment.document_id == staging_id
            ).update({"document_id": doc_id}, synchronize_session=False)
            db.query(DocumentImage).filter(
                DocumentImage.document_id == staging_id
            ).update({"document_id": doc_id}, synchronize_session=False)

            doc = self.get_document(db, doc_id)
            doc.display_name = filename[:255]
            doc.content_hash = content_hash
            doc.file_type = staging.file_type
            doc.pdf_page_count = staging.pdf_page_count
            doc.is_scanned_pdf = bool(staging.is_scanned_pdf)
            doc.parse_reason = staging.parse_reason
            doc.indexing_status = "completed"
            doc.segment_status = "completed"
            if public_item_id is not None:
                doc.public_item_id = public_item_id
            if public_item_version is not None:
                doc.public_item_version = public_item_version
            doc.updated_at = datetime.now(timezone.utc)

            global_doc = (
                db.query(GlobalDocument)
                .filter(GlobalDocument.content_hash == content_hash)
                .first()
            )
            if global_doc is None:
                original_path = storage.original_path(doc_id)
                global_doc = GlobalDocument(
                    content_hash=content_hash,
                    original_filename=filename[:255],
                    mime_type=ext,
                    file_size=len(content),
                    storage_path=str(original_path or ""),
                )
                db.add(global_doc)
                db.flush()
            doc.global_document_id = global_doc.id

            db.query(Document).filter(Document.id == staging_id).delete(
                synchronize_session=False
            )
            db.commit()
        except Exception as exc:
            db.rollback()
            _restore_dirs()
            self._discard_staged_document(db, staging_id)
            logger.warning("公开资料切换失败，已回滚 doc=%s: %s", doc_id, exc, exc_info=True)
            raise AppError("更新失败，已保留当前可用版本") from exc

        # 切换成功：清理旧目录备份与旧缩略图
        shutil.rmtree(str(backup_dir), ignore_errors=True)
        storage.delete_thumbnail(doc_id)

        parsed_text = storage.read_parsed(doc_id) or ""
        if parsed_text.strip():
            try:
                chroma_store.index_document(doc_id, parsed_text)
            except Exception as e:  # noqa: BLE001
                logger.warning("向量化失败 doc=%s: %s", doc_id, e)
        _emit_document_parsed(doc, text_len=len(parsed_text))
        _emit_document_imported(doc, text_len=len(parsed_text), reparsed=True)
        _enqueue_document(db, doc)
        _enqueue_segments(db, doc_id)
        return doc

    def reparse_document(
        self,
        db: Session,
        doc_id: str,
        *,
        force_scanned: bool = False,
    ) -> Document:
        """用当前策略重新解析已入库文档：覆盖解析稿/分段/向量索引。

        旧的分段与图片注册表先清空；原始文件已在库时直接复用。
        """
        doc = self.get_document(db, doc_id)
        content = storage.read_original(doc_id)
        if not content:
            raise AppError("原始文件不存在，无法重新解析")

        # 旧分段将被替换：先解除挂在分段上的引用（旧库对 document_segments 有外键约束）
        existing_tables = set(sa_inspect(db.get_bind()).get_table_names())
        for table in ("question_provenance", "user_question_refs", "tutor_sessions"):
            if table in existing_tables:
                db.execute(
                    sql_text(f"UPDATE {table} SET segment_id = NULL WHERE document_id = :d"),
                    {"d": doc_id},
                )
        db.query(DocumentSegment).filter(DocumentSegment.document_id == doc_id).delete(
            synchronize_session=False
        )
        db.query(DocumentImage).filter(DocumentImage.document_id == doc_id).delete(
            synchronize_session=False
        )
        doc.indexing_status = "processing"
        doc.segment_status = "not_started"
        doc.is_scanned_pdf = False
        doc.parse_reason = None
        doc.pdf_page_count = None
        doc.updated_at = datetime.now(timezone.utc)
        db.commit()

        _spawn_background(
            _background_parse,
            doc_id,
            doc.display_name,
            content,
            doc.collection_id,
            force_scanned,
            True,  # reparsed：同一 document_id 再发 document.imported 时区分首导/重解析
        )
        return doc

    def _parse_and_ingest(
        self,
        db: Session,
        doc: Document,
        content: bytes,
        *,
        force_scanned: bool = False,
    ) -> dict:
        """解析 + 图片落图床 + 图片注册表 + 分段。"""
        ext = parser.file_extension(doc.display_name)
        result: dict = {"pages": [], "images": {}}

        # 1) md.zip：解压 md + 图片
        if ext in parser.ZIP_EXTENSIONS:
            md_text, zip_images = parser.parse_zip_markdown(content)
            self._ingest_md_with_images(db, doc, md_text, zip_images, page_num=0)
            result["pages"] = []
            return result

        # 2) 图片文件 / 扫描 PDF → MinerU
        is_image = ext in parser.IMAGE_EXTENSIONS
        if is_image:
            img_name = image_file_name(Path(doc.display_name).stem, 1, 1, ext.lstrip("."))
            storage.save_image(doc.id, img_name, content)
            db.add(DocumentImage(
                document_id=doc.id, page_num=1, image_index=1,
                file_name=img_name, relative_path=f"images/{img_name}",
            ))
            db.commit()
            storage.save_parsed(doc.id, f"![image](images/{img_name})")
            return result

        # 3) PDF
        if ext in parser.PDF_EXTENSIONS:
            use_mineru, parse_method, reason, inspection = _resolve_pdf_parse(
                content, force_scanned=force_scanned
            )
            text, pages = inspection.text, inspection.pages
            if use_mineru:
                try:
                    mineru = mineru_service.parse_pdf(
                        content,
                        parse_method=parse_method,
                        filename=doc.display_name or "document.pdf",
                    )
                except MineruUnavailable as exc:
                    doc.indexing_status = "blocked"
                    doc.parse_reason = f"{reason}（等待 OCR：{exc.message}）"
                    doc.updated_at = datetime.now(timezone.utc)
                    return result
                pages_md = mineru["page_mds"]
                all_images = mineru["images"] or {}
                name_map = self._persist_mineru_images_once(db, doc, all_images)
                rewritten_pages: list[str] = []
                for p in pages_md:
                    rewritten = self._apply_image_refs(p["markdown"], name_map)
                    rewritten_pages.append(rewritten)
                    p["markdown"] = rewritten
                storage.save_pages(doc.id, rewritten_pages)
                result["pages"] = pages_md
                doc.is_scanned_pdf = True
                doc.parse_reason = reason
                return result
            if pages:
                # 图片也进图床、并把引用插回页正文：出题 Agent 靠 md 里的
                # `![](images/x.jpg)` 才能把图抄进题干（prompt 里已经写好了这条规则）
                images_by_page = parser.extract_pdf_images(content)
                if images_by_page:
                    pages = self._persist_pdf_images(db, doc, pages, images_by_page)
                storage.save_pages(doc.id, pages)
                result["pages"] = [{"page": i + 1, "markdown": t} for i, t in enumerate(pages)]
            else:
                storage.save_parsed(doc.id, text)
                # 事件统一由调用方在 commit completed 之后发（见 ingest_upload /
                # _background_parse），这里不再提前发，避免重复/早发（F10-9）。
            return result

        # 4) docx / 文本类
        if ext in parser.RICH_EXTENSIONS:
            md_text = parser.parse_docx_bytes(content)
        else:
            md_text = parser.parse_text_bytes(content, ext)
        self._ingest_md_with_images(db, doc, md_text, {}, page_num=0)
        storage.save_parsed(doc.id, md_text)
        return result

    def _ingest_md_with_images(
        self,
        db: Session,
        doc: Document,
        md_text: str,
        zip_images: dict[str, bytes],
        *,
        page_num: int,
    ) -> None:
        """md 文本入库：zip 附带图片落图床并改写引用。"""
        if not zip_images:
            return
        for idx, (name, data) in enumerate(zip_images.items(), 1):
            ext = Path(name).suffix
            new_name = image_file_name(doc.display_name, page_num, idx, ext.lstrip("."))
            storage.save_image(doc.id, new_name, data)
            db.add(DocumentImage(
                document_id=doc.id, page_num=page_num, image_index=idx,
                file_name=new_name, relative_path=f"images/{new_name}",
            ))
            md_text = md_text.replace(f"images/{name}", f"images/{new_name}")
            md_text = md_text.replace(name, f"images/{new_name}")
        db.commit()
        storage.save_parsed(doc.id, md_text)

    def _persist_mineru_images_once(
        self,
        db: Session,
        doc: Document,
        images: dict[str, bytes],
    ) -> dict[str, str]:
        """全书图片只落盘一次，返回 MinerU 原文件名 → 图床文件名。"""
        name_map: dict[str, str] = {}
        for idx, (name, data) in enumerate(images.items(), 1):
            ext = Path(name).suffix or ".png"
            new_name = image_file_name(doc.display_name, 0, idx, ext.lstrip("."))
            storage.save_image(doc.id, new_name, data)
            db.add(DocumentImage(
                document_id=doc.id, page_num=0, image_index=idx,
                file_name=new_name, relative_path=f"images/{new_name}",
            ))
            name_map[name] = new_name
            name_map[Path(name).name] = new_name
        db.commit()
        return name_map

    def _persist_pdf_images(
        self,
        db: Session,
        doc: Document,
        pages: list[str],
        images_by_page: dict[int, list[dict]],
    ) -> list[str]:
        """文本型 PDF 的图片：存进图床 + 登记 + 把引用插回该页正文末尾。

        为什么不插到正文中间：文本层只给整页文字，拿不到"这张图在第几行"的
        可靠对应（`get_image_rects` 给的是页面坐标，和提取出来的文字行对不上）。
        插在页尾并保持出现顺序，出题 Agent 至少知道「这一页有这几张图」，
        能把引用抄进题干；前端按 md 顺序渲染，图就在这一页的末尾。
        """
        out = list(pages)
        for page_no, items in images_by_page.items():
            idx = page_no - 1
            if not (0 <= idx < len(out)):
                continue
            refs: list[str] = []
            for i, item in enumerate(items, 1):
                data = item.get("data") or b""
                if not data:
                    continue
                ext = str(item.get("ext") or "png").lstrip(".")
                name = image_file_name(doc.display_name, page_no, i, ext)
                storage.save_image(doc.id, name, data)
                db.add(
                    DocumentImage(
                        document_id=doc.id,
                        page_num=page_no,
                        image_index=i,
                        file_name=name,
                        relative_path=f"images/{name}",
                    )
                )
                refs.append(f"![](images/{name})")
            if refs:
                db.commit()
                out[idx] = out[idx].rstrip() + "\n\n" + "\n".join(refs)
        return out

    def _apply_image_refs(self, md_text: str, name_map: dict[str, str]) -> str:
        """只改 markdown 引用，不再写盘。"""
        for old, new in name_map.items():
            md_text = md_text.replace(f"images/{old}", f"images/{new}")
            md_text = md_text.replace(old, f"images/{new}")
            md_text = md_text.replace(f"images/images/{new}", f"images/{new}")
        return md_text

    def _rewrite_md_images(
        self,
        db: Session,
        doc: Document,
        md_text: str,
        page_images: dict[str, bytes],
        *,
        page_num: int,
    ) -> str:
        """MinerU 该页图片：落图床 + 注册 + 改写引用。返回改写后的 md。"""
        for idx, (name, data) in enumerate(page_images.items(), 1):
            ext = Path(name).suffix or ".png"
            new_name = image_file_name(doc.display_name, page_num, idx, ext.lstrip("."))
            storage.save_image(doc.id, new_name, data)
            db.add(DocumentImage(
                document_id=doc.id, page_num=page_num, image_index=idx,
                file_name=new_name, relative_path=f"images/{new_name}",
            ))
            md_text = md_text.replace(name, f"images/{new_name}")
            md_text = md_text.replace(f"images/images/{new_name}", f"images/{new_name}")
        db.commit()
        return md_text

    # ---- 分段 ----

    def segment_document(self, db: Session, doc: Document) -> int:
        """文档分段：按标题切分，写 document_segments。返回段数。

        **流式处理**：不构建 sections 列表、不一次性 add 所有 ORM 对象。
        480 页的书如果全量建对象，内存会多占 100+ MB（平板实测 282→471 MB）；
        这里改成攒一段写一段、每 50 段 flush + expunge，峰值只跟单段大小有关。
        """
        text = storage.read_parsed(doc.id) or ""
        if not text.strip():
            return 0

        db.query(DocumentSegment).filter(DocumentSegment.document_id == doc.id).delete()

        written = 0
        buffer: list[str] = []

        def write_section() -> None:
            """把 buffer 里攒的这几行写成一段，然后清空 buffer。"""
            nonlocal written
            if not buffer or not any(line.strip() for line in buffer):
                buffer.clear()
                return
            content = "\n".join(buffer).strip()
            if not content:
                buffer.clear()
                return
            title = None
            for line in buffer:
                matched = re.match(r"^#{1,6}\s+(.*)", line.strip())
                if matched:
                    title = matched.group(1).strip()
                    break
            db.add(
                DocumentSegment(
                    document_id=doc.id,
                    order_index=written,
                    title=title,
                    content=content,
                    char_start=0,
                    char_end=len(content),
                )
            )
            written += 1
            buffer.clear()
            # 每 50 段落一次盘并把**已写入的分段对象**从 session 里摘掉，
            # 避免 480 个 ORM 对象堆到 commit 时才释放。
            # 不能 expunge_all：那会把调用方的 doc 也摘掉，后面改状态会报 detached。
            if written % 50 == 0:
                db.flush()
                for obj in list(db.new):
                    if isinstance(obj, DocumentSegment):
                        db.expunge(obj)

        for line in text.splitlines():
            if re.match(r"^#{1,6}\s", line.strip()) and buffer:
                write_section()
            buffer.append(line)
        write_section()

        # 一段都没有（没有标题的纯文本）→ 整篇当一段
        if written == 0:
            content = text.strip()
            if content:
                db.add(
                    DocumentSegment(
                        document_id=doc.id,
                        order_index=0,
                        title=None,
                        content=content,
                        char_start=0,
                        char_end=len(content),
                    )
                )
                written = 1

        db.commit()
        return written

    def reindex_vectors(self, db: Session, *, document_id: Optional[str] = None) -> int:
        """用当前 embedding 重建向量索引（更换嵌入实现后调用）。返回处理的文档数。"""
        q = db.query(Document).filter(Document.indexing_status == "completed")
        if document_id:
            q = q.filter(Document.id == document_id)
        done = 0
        for doc in q.all():
            text = storage.read_parsed(doc.id) or ""
            if not text.strip():
                continue
            try:
                chroma_store.index_document(doc.id, text)
                done += 1
            except Exception as e:
                logger.warning("重建向量失败 doc=%s: %s", doc.id, e)
        return done

    def retry_blocked(self, db: Session, *, document_id: Optional[str] = None) -> int:
        """把「等待 OCR」的文档重新入队解析（MinerU 就绪后调用）。返回入队数量。"""
        q = db.query(Document).filter(Document.indexing_status == "blocked")
        if document_id:
            q = q.filter(Document.id == document_id)
        n = 0
        for doc in q.all():
            content = storage.read_original(doc.id)
            if not content:
                doc.indexing_status = "failed"
                doc.parse_reason = "原始文件不存在，无法重试"
                db.commit()
                continue
            doc.indexing_status = "processing"
            doc.updated_at = datetime.now(timezone.utc)
            db.commit()
            _spawn_background(
                _background_parse, doc.id, doc.display_name, content, doc.collection_id, False
            )
            n += 1
        return n

    def retry_stuck(self, db: Session, *, document_id: Optional[str] = None) -> int:
        """重试「卡住」的解析（前端 banner 的「重试」按钮）。

        - blocked：等 OCR，MinerU 就绪后重排（等同 retry_blocked）
        - pending：说明线程压根没起来过，直接重排（现在新数据不会再出现这个态）
        - processing：可能真的还在跑，所以只在 updated_at 超过 10 分钟才重排，
          避免把正在解析的文档重复跑一遍
        """
        n = self.retry_blocked(db, document_id=document_id)

        stuck_seconds = 10 * 60
        now = datetime.now(timezone.utc)
        q = db.query(Document).filter(
            Document.indexing_status.in_(("pending", "processing", "importing"))
        )
        if document_id:
            q = q.filter(Document.id == document_id)
        for doc in q.all():
            if doc.indexing_status in ("processing", "importing") and doc.updated_at is not None:
                updated = doc.updated_at
                if updated.tzinfo is None:
                    updated = updated.replace(tzinfo=timezone.utc)
                if (now - updated).total_seconds() < stuck_seconds:
                    continue
            if doc.indexing_status == "importing":
                # 断掉的书本包导入：分页稿来自包里，**不能**重新解析（会把包里的稿覆盖成 OCR）
                doc.indexing_status = "failed"
                doc.parse_reason = "书本包导入中断，请重新导入（分页稿可能不完整）"
                doc.updated_at = now
                db.commit()
                n += 1
                continue
            content = storage.read_original(doc.id)
            if not content:
                doc.indexing_status = "failed"
                doc.parse_reason = "原始文件不存在，无法重试"
                db.commit()
                continue
            doc.indexing_status = "processing"
            doc.parse_reason = None
            doc.updated_at = now
            db.commit()
            _spawn_background(
                _background_parse, doc.id, doc.display_name, content, doc.collection_id, False
            )
            n += 1
        return n

    # ---- 查询 ----

    def list_documents(
        self,
        db: Session,
        page: int = 1,
        limit: int = 20,
        collection_id: Optional[str] = None,
        *,
        group_id: Optional[str] = None,
        ungrouped_only: bool = False,
        zone: Optional[str] = None,
    ) -> dict:
        q = db.query(Document)
        if collection_id:
            q = q.filter(Document.collection_id == collection_id)
        # 按区（study/life）过滤而不是按 collection_id：
        # 多端同步后可能同时存在多个「学习区」（历史遗留的随机 UUID），
        # 用 zone 过滤才不会因为分区 id 对不上而看不到资料。
        if zone:
            q = q.filter(Document.zone == zone)
        if group_id:
            q = q.filter(Document.group_id == group_id)
        elif ungrouped_only:
            q = q.filter(Document.group_id.is_(None))
        total = q.count()
        docs = q.order_by(Document.created_at.desc()).offset((page - 1) * limit).limit(limit).all()
        return {"documents": docs, "total": total, "page": page, "limit": limit}

    def list_active_tasks(self, db: Session, limit: int = 50) -> list[dict]:
        """全局解析/上传任务：仍待处理（pending/processing/importing）或等待 OCR（blocked）的文档。"""
        rows = (
            db.query(Document)
            .filter(Document.indexing_status.in_(("pending", "processing", "importing", "blocked")))
            .order_by(Document.updated_at.desc())
            .limit(limit)
            .all()
        )
        col_names = {c.id: c.name for c in db.query(KBCollection).all()}
        result = []
        for d in rows:
            progress = read_ocr_progress(d.id) if d.indexing_status == "processing" else None
            result.append({
                "id": d.id,
                "name": d.display_name,
                "file_type": d.file_type or "txt",
                "status": d.indexing_status,
                "is_scanned_pdf": bool(d.is_scanned_pdf),
                # 只有「还没有解析稿」的扫描件才真的在走 MinerU：
                # 书本包导入时 is_scanned_pdf 会从 meta 继承过来，但正文其实已经在了
                "using_ocr": bool(d.is_scanned_pdf and not storage.list_pages(d.id)),
                "parse_reason": d.parse_reason,
                "collection_id": d.collection_id,
                "collection_name": col_names.get(d.collection_id),
                "zone": d.zone,
                "ocr_status": "processing" if d.indexing_status == "processing" and d.is_scanned_pdf else None,
                "ocr_current_page": progress[0] if progress else None,
                "ocr_total_pages": progress[1] if progress else None,
                "updated_at": d.updated_at,
            })
        return result

    def get_document(self, db: Session, doc_id: str) -> Document:
        doc = db.get(Document, doc_id)
        if not doc:
            raise NotFoundError("文档不存在")
        return doc

    def delete_document(self, db: Session, doc_id: str) -> None:
        """删除资料及其全部关联：分段/图片、题库引用、刷题会话、伴学、Tip、学习路径、文件与向量。"""
        local = db.query(Document).filter(Document.id == doc_id).first()
        if local is None:
            # 本地已无文档时，先清掉可能残留的试卷孤儿行（旧版本删资料没清）。
            try:
                from ..models.english_paper import ExamAttempt, ExamPaper

                orphan_papers = (
                    db.query(ExamPaper).filter(ExamPaper.document_id == doc_id).delete(
                        synchronize_session=False
                    )
                )
                db.query(ExamAttempt).filter(ExamAttempt.document_id == doc_id).delete(
                    synchronize_session=False
                )
                if orphan_papers:
                    db.commit()
                    storage.delete_document(doc_id)
                    storage.delete_thumbnail(doc_id)
                    return
            except Exception:  # noqa: BLE001 - 清理失败仍走云端删除
                db.rollback()
                logger.warning("清理试卷孤儿行失败 doc=%s", doc_id, exc_info=True)
            # 读侧走远端后，很多资料本地根本没有副本（云端专属）。
            # 这时只需要删云端，别再抛「文档不存在」。
            try:
                from .cloud_import import delete_document_cloud
                from .sync import _access_token

                cloud = delete_document_cloud(db, doc_id, _access_token(db))
                if not cloud.get("ok"):
                    raise NotFoundError("文档不存在")
                storage.delete_document(doc_id)
                storage.delete_thumbnail(doc_id)
                return
            except NotFoundError:
                raise
            except Exception:  # noqa: BLE001
                logger.warning("云端删除失败 doc=%s", doc_id, exc_info=True)
                raise NotFoundError("文档不存在")
        doc = local

        # 先叫停后台解析线程：不然删了它还在继续 OCR，白烧云端额度
        # （实测：删掉一本 800 页的书后，线程又跑了 4 段 200 页）。
        _cancel_parse(doc_id)

        # 刷题会话 → 答题 / 会话题目
        session_ids = [
            sid
            for (sid,) in db.query(QuizSession.id)
            .filter(QuizSession.document_id == doc_id)
            .all()
        ]
        if session_ids:
            db.query(QuizAnswer).filter(QuizAnswer.session_id.in_(session_ids)).delete(
                synchronize_session=False
            )
            db.query(QuizSessionQuestion).filter(
                QuizSessionQuestion.session_id.in_(session_ids)
            ).delete(synchronize_session=False)
            db.query(QuizSession).filter(QuizSession.id.in_(session_ids)).delete(
                synchronize_session=False
            )

        db.query(TutorSession).filter(TutorSession.document_id == doc_id).delete(
            synchronize_session=False
        )

        # 伴学
        companion = (
            db.query(CompanionSession).filter(CompanionSession.document_id == doc_id).first()
        )
        if companion:
            db.query(CompanionMessage).filter(
                CompanionMessage.session_id == companion.id
            ).delete(synchronize_session=False)
            db.delete(companion)

        # Tip / 笔记（挂在该资料上的）
        db.query(UserNote).filter(UserNote.document_id == doc_id).delete(
            synchronize_session=False
        )

        db.query(DocumentLearningPath).filter(
            DocumentLearningPath.document_id == doc_id
        ).delete(synchronize_session=False)

        # 题库：溯源 + 文档级引用
        provs = (
            db.query(QuestionProvenance)
            .filter(QuestionProvenance.document_id == doc_id)
            .all()
        )
        question_ids = {p.question_id for p in provs}
        db.query(QuestionProvenance).filter(
            QuestionProvenance.document_id == doc_id
        ).delete(synchronize_session=False)
        db.query(QuestionRef).filter(QuestionRef.document_id == doc_id).delete(
            synchronize_session=False
        )

        # 题目会**跨资料复用**（同一道题可能被另一本书的会话/辅导引用），而老库里
        # question_id 是真实外键（NO ACTION）—— 只查 provenance/refs 会漏掉
        # quiz_session_questions 之类，导致 FOREIGN KEY constraint failed、整个删除 500。
        # 所以先自省真实外键：任何一张表还引用着，就保留这道题。
        fk_to_questions = sorted(
            set(_FK_TO_QUESTIONS_FALLBACK) | set(_fk_columns_to(db, "global_questions"))
        )
        # 只看「当前库真实存在」的表：老库的历史表名（如 user_question_refs）在新库里没有，
        # 不滤掉的话既会每次删资料打一段 no such table 的报错，也会让"保守不删"过头
        existing_tables = _existing_tables(db)
        if existing_tables:
            fk_to_questions = [p for p in fk_to_questions if p[0] in existing_tables]
        for qid in question_ids:
            still = (
                db.query(QuestionProvenance)
                .filter(QuestionProvenance.question_id == qid)
                .count()
            )
            still_ref = (
                db.query(QuestionRef).filter(QuestionRef.question_id == qid).count()
            )
            if still or still_ref:
                continue
            if _question_referenced_elsewhere(db, qid, fk_to_questions):
                continue
            gq = db.get(GlobalQuestion, qid)
            if gq:
                db.delete(gq)

        # 兜底：把所有「真实外键指向 documents」的表中属于本资料的行清掉
        # （例如 question_tags；漏了同样会在删主行时被外键拦下）
        doc_fk = sorted(
            set(_FK_TO_DOCUMENTS_FALLBACK) | set(_fk_columns_to(db, "documents"))
        )
        if existing_tables:
            doc_fk = [p for p in doc_fk if p[0] in existing_tables]
        for table, column in doc_fk:
            if table == "documents":
                continue
            try:
                db.execute(
                    sql_text(f'DELETE FROM "{table}" WHERE "{column}" = :d'),
                    {"d": doc_id},
                )
            except Exception:
                logger.warning("清理表 %s 中本资料的行失败 doc=%s", table, doc_id, exc_info=True)

        db.query(DocumentSegment).filter(DocumentSegment.document_id == doc_id).delete(
            synchronize_session=False
        )
        db.query(DocumentImage).filter(DocumentImage.document_id == doc_id).delete(
            synchronize_session=False
        )
        db.delete(doc)
        db.commit()

        # 删除必须入队墓碑（契约 §3.6.5）：否则云端还留着这本资料，
        # 下次 pull 会把资料（连同目录/题目引用）**复活**。
        # 只推 documents 一条：分段/题目可能有上千条，逐条推太重；
        # 资料没了，那些孤儿分段在别的设备上也读不到（无害）。
        from .sync import sync_service

        try:
            sync_service.enqueue(db, "documents", doc_id, "delete")
        except Exception:  # noqa: BLE001 - 入队失败不能影响删除本身
            logger.warning("资料删除入队失败 doc=%s", doc_id, exc_info=True)

        try:
            question_gen_jobs.discard_by_document(doc_id)
        except Exception as je:
            logger.warning("清理出题任务失败 doc=%s: %s", doc_id, je)

        storage.delete_document(doc_id)
        storage.delete_thumbnail(doc_id)
        try:
            chroma_store.delete_document_index(doc_id)
        except Exception as ie:
            logger.warning("删除向量索引失败 doc=%s: %s", doc_id, ie)

        # 读侧已经走远端：云端也必须删掉，否则下一次读列表它又回来了
        try:
            from .cloud_import import delete_document_cloud
            from .sync import _access_token

            cloud = delete_document_cloud(db, doc_id, _access_token(db))
            if not cloud.get("ok"):
                logger.info("云端删除未完成 doc=%s：%s", doc_id, cloud.get("error"))
        except Exception:  # noqa: BLE001 - 云端删失败不能挡住本地删除
            logger.warning("云端删除异常 doc=%s", doc_id, exc_info=True)


# 模块级单例：调用方仍用 kb_service.xxx()
kb_service = KnowledgeBaseService()
