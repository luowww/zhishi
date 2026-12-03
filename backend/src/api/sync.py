"""zhixu 同步 API：手动触发 push / pull / run，查询同步状态。

契约见 docs/zhixu-sync-contract.md §3.3。
路由前缀 ``/api/v1/sync``（注册在 main.py）。
"""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..core.errors import AppError
from ..services.sync import DEFAULT_PULL_LIMIT, sync_service

router = APIRouter(prefix="/api/v1/sync", tags=["sync"])


def _raise_if_error(result: dict) -> dict:
    """服务层不抛异常（离线优先），由 API 层翻译成 HTTP 错误。"""
    error = result.get("error")
    if not error:
        return result
    # 未登录是「配置/账号问题」（400），网络/服务器问题算上游失败（502）
    status = 400 if "未登录" in str(error) else 502
    raise AppError(str(error), status_code=status)


@router.post("/push")
async def push(
    limit: int = Query(100, ge=1, le=1000, description="本次最多推多少条 outbox"),
    db: Session = Depends(get_db),
):
    """把本地待发变更推给 zhixu（手动触发 / 调试用）。"""
    return _raise_if_error(await sync_service.push(db, limit=limit))


@router.post("/pull")
async def pull(
    tables: Optional[str] = Query(
        None, description="逗号分隔的表名；默认 user_notes,chapter_study_plan_progress,quiz_answers"
    ),
    limit: int = Query(DEFAULT_PULL_LIMIT, ge=1, le=5000),
    db: Session = Depends(get_db),
):
    """从 zhixu 拉增量并写回本地表。"""
    names = [t.strip() for t in (tables or "").split(",") if t.strip()] or None
    return _raise_if_error(await sync_service.pull(db, tables=names, limit=limit))


@router.post("/run")
async def run(db: Session = Depends(get_db)):
    """push + pull 一轮（前端「立即同步」）。"""
    result = await sync_service.sync_all(db)
    errors = [
        str(r.get("error"))
        for r in (result.get("push", {}), result.get("pull", {}))
        if r.get("error")
    ]
    if errors:
        # 任何一半失败都算这轮同步没完成（离线优先：本地数据不动，下次再来）
        first = errors[0]
        raise AppError(first, status_code=400 if "未登录" in first else 502)
    return result


@router.get("/status")
def status(db: Session = Depends(get_db)):
    """同步状态：待发条数 / 失败条数 / 上次同步时间 / 是否已登录 zhixu。"""
    return sync_service.status(db)


@router.post("/pull-vectors")
async def pull_vectors(
    document_id: str = Query(..., description="要拉向量的文档 id"),
    db: Session = Depends(get_db),
):
    """按需拉某本文档的向量（打开资料时调）。

    向量体积大（100 页书 ≈ 500KB base64），不放进登录全量 pull，
    而是打开某本书时才拉那一本。本地没有向量时才能从云端补——
    否则会把本地算好的覆盖掉。
    """
    return _raise_if_error(await sync_service.pull_vectors(db, document_id))


@router.post("/push-vectors")
async def push_vectors(
    document_id: str = Query(..., description="要推向量的文档 id"),
    db: Session = Depends(get_db),
):
    """手动把某本文档的向量推给 zhixu（解析完成后会自动推，这里是兜底）。"""
    return _raise_if_error(await sync_service.push_vectors(db, document_id))
