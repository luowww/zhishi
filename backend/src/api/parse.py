"""扫描件解析工坊 API：preview / import-md / import-zip（MinerU）。"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from typing import Optional

from fastapi import APIRouter, File, Form, UploadFile

from ..core.database import SessionLocal
from ..core.errors import AppError
from ..schemas import parse as parse_schemas
from ..services.kb import kb_service
from ..services.mineru import mineru_service
from ..utils import escape_ordered_list_numbers

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/parse", tags=["parse"])


@router.post("/preview", response_model=parse_schemas.DocParsePreview)
async def preview(file: UploadFile = File(...)):
    """PDF → MinerU 解析 → 逐页 md + 图片（不落库，图片转 base64 返回）。"""
    content = await file.read()
    filename = file.filename or "document.pdf"
    # MinerU 可能几十分钟：必须丢线程池，否则堵住事件循环 → 全站请求排队超时（502）
    result = await asyncio.to_thread(
        mineru_service.parse_pdf, content, filename=filename
    )

    pages = []
    for p in result["page_mds"]:
        pages.append(parse_schemas.DocParsePage(page=p["page"], text=p["markdown"]))

    images: dict[str, str] = {}
    for name, data in result["images"].items():
        ext = name.rsplit(".", 1)[-1].lower() if "." in name else "png"
        images[name] = f"data:image/{ext};base64,{base64.b64encode(data).decode()}"

    return parse_schemas.DocParsePreview(
        filename=filename,
        total_pages=len(pages),
        pages=pages,
        images=images,
    )


def _ingest_md_sync(
    *,
    filename: str,
    md_text: str,
    images_map: dict[str, bytes] | None,
    collection_id: Optional[str],
) -> parse_schemas.DocParseImportResult:
    """在工作线程内独立开 Session 执行同步入库，避免跨线程复用请求级 Session。"""
    db = SessionLocal()
    try:
        doc = kb_service.ingest_md_text(
            db,
            filename=filename,
            md_text=md_text,
            images_map=images_map,
            collection_id=collection_id,
        )
        return parse_schemas.DocParseImportResult(
            message="导入成功",
            status="ok",
            document_id=doc.id,
            id=doc.id,
            file_name=doc.display_name,
            collection_id=doc.collection_id,
            segment_status=doc.segment_status,
            indexing_status=doc.indexing_status,
        )
    finally:
        db.close()


@router.post("/import-md", response_model=parse_schemas.DocParseImportResult)
async def import_markdown(
    markdown: str = Form(...),
    filename: str = Form(...),
    collection_id: Optional[str] = Form(None),
    images: Optional[str] = Form(None),
):
    """导入已解析的 markdown（图片 base64 落图床 + 改写引用 + 入库）。"""
    img_map: dict[str, bytes] = {}
    if images:
        try:
            data = json.loads(images)
            for name, b64 in data.items():
                if isinstance(b64, str) and "," in b64:
                    b64 = b64.split(",", 1)[1]
                try:
                    img_map[name] = base64.b64decode(b64)
                except Exception:
                    pass
        except Exception as e:
            raise AppError(f"images 参数解析失败: {e}")

    # 转义有序列表编号（避免渲染成列表）；图片落图床与引用改写统一由 ingest_md_text 单次完成
    md_text = escape_ordered_list_numbers(markdown)

    return await asyncio.to_thread(
        _ingest_md_sync,
        filename=filename,
        md_text=md_text,
        images_map=img_map,
        collection_id=collection_id,
    )


@router.post("/import-zip", response_model=parse_schemas.DocParseImportResult)
async def import_zip(
    file: UploadFile = File(...),
    collection_id: Optional[str] = Form(None),
):
    """导入 md.zip 压缩包。"""
    content = await file.read()
    from ..services import parser

    # 解包 + 入库同样是阻塞活儿，全部丢线程池
    md_text, zip_images = await asyncio.to_thread(parser.parse_zip_markdown, content)
    return await asyncio.to_thread(
        _ingest_md_sync,
        filename=file.filename or "document.zip",
        md_text=md_text,
        images_map=zip_images,
        collection_id=collection_id,
    )
