"""zhixu 同步 API：手动触发 push / pull / run，查询同步状态。

契约见 docs/architecture/zhixu-sync-contract.md §3.3。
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
    """服务层不抛异常（离线优先），由 API 层翻译成 HTTP 错误。

    **「未登录 zhixu」不算错误**：这个分支上数据共享必须登录云端，但
    「没登录 / 刚登出 / token 过期」是正常状态，不是客户端把请求发错了。
    以前这里翻译成 400，导致前端每次切页面拉一次 pull 都在控制台/平板 logcat
    里留一条 `Failed to load resource: 400`（功能没坏，纯噪音 + 白跑一趟）。
    现在原样返回 200，让调用方自己看 ``skipped`` / ``error``。
    """
    error = result.get("error")
    if not error:
        return result
    if "未登录" in str(error):
        # 200 + 说明。注意 `pull` 的结果里本来就有 `skipped`（未写回的表名列表，
        # 类型是 list），**不能**拿它放原因，另开一个 `reason` 键。
        payload = {k: v for k, v in result.items() if k != "error"}
        payload["reason"] = str(error)
        payload["logged_in"] = False
        return payload
    # 网络/服务器问题算上游失败（502）
    raise AppError(str(error), status_code=502)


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
    # 未登录是正常状态（见 _raise_if_error），不当失败
    not_logged_in = [e for e in errors if "未登录" in e]
    if not_logged_in:
        return {**result, "reason": not_logged_in[0], "logged_in": False}
    if errors:
        # 任何一半失败都算这轮同步没完成（离线优先：本地数据不动，下次再来）
        raise AppError(errors[0], status_code=502)
    return result


@router.get("/status")
def status(db: Session = Depends(get_db)):
    """同步状态：待发条数 / 失败条数 / 上次同步时间 / 是否已登录 zhixu。"""
    return sync_service.status(db)


@router.post("/repush")
async def repush(
    tables: Optional[str] = Query(
        None, description="逗号分隔的表名；不传=全部同步表"
    ),
    push_now: bool = Query(True, description="入队后立刻推一轮"),
    db: Session = Depends(get_db),
):
    """**全量重推**：忽略表级水位线，把本地全部行重新入队（契约 §3.6.2）。

    用来修复「本地有、云端没有」的历史孤儿数据（服务端曾经静默丢过数据、
    或推送时表级水位线已推进导致永不再试）。幂等：服务端按 client_ts 后写胜出，
    重推不会产生重复行。
    """
    names = [t.strip() for t in (tables or "").split(",") if t.strip()] or None
    counts = sync_service.repush(db, tables=names)
    result: dict = {"enqueued": counts, "pending": sync_service.status(db)["pending"]}
    if push_now:
        result["push"] = _raise_if_error(await sync_service.push(db))
        result["pending"] = sync_service.status(db)["pending"]
    return result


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
