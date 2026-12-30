"""公开资料书架 API：目录查询 + 下载入库（后台作业）。"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..schemas import public_library as schemas
from ..services import public_library as service

router = APIRouter(prefix="/api/v1/public-library", tags=["public-library"])


@router.get("/catalog", response_model=schemas.PublicCatalogResponse)
def get_catalog(
    refresh: bool = Query(False, description="忽略缓存，立即向远端重新拉取目录"),
    db: Session = Depends(get_db),
):
    return service.catalog(db, force=refresh)


@router.post("/install", response_model=schemas.PublicInstallStartResponse)
def install(body: schemas.PublicInstallRequest, db: Session = Depends(get_db)):
    """开始下载某条公开资料；进度/结果轮询 /api/v1/jobs/{job_id}。"""
    return service.start_install(db, body.item_id, force=body.force)
