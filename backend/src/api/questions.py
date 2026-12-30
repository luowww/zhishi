"""题目 API：列表、生成（页面/整篇）、详情、删除。"""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..models import GlobalQuestion, QuestionProvenance, QuestionRef
from ..schemas import question as q_schemas
from ..services.question import question_service
from ..services.question_gen_jobs import question_gen_jobs
from ..agents.question_gen_agent import generate_for_document

router = APIRouter(prefix="/api/v1/questions", tags=["questions"])

# 0 = 由 Agent 自行决定每页题数；None 时沿用默认 3
def _questions_per_page(value: Optional[int], default: int = 3) -> int:
    if value is None:
        return default
    return max(0, int(value))


def _apply_question_extensions(data):
    """给题目应用插件钩子（英文题挂发音按钮 / 生词）。

    钩子是原地改 payload 的 ``extensions`` 槽；插件抛异常只会记日志，
    这里不需要 try——``hooks.emit`` 已经吞掉了。
    """
    from ..plugins.hooks import emit_entity

    questions = data.get("questions") if isinstance(data, dict) else None
    if isinstance(questions, list):
        for item in questions:
            if isinstance(item, dict):
                emit_entity("question", item)
    elif isinstance(data, dict) and data.get("id"):
        emit_entity("question", data)
    return data


def _merge_cloud_and_local_questions(cloud: dict, local: dict) -> dict:
    """合并云端与本地题目列表。

    云端列表可能滞后于本地刚生成的题（出题/同步是异步的）：如果云优先直接整体
    返回，刚出好的题在资料页/题库里会显示「没有题目」。这里以云端为底，把本地
    有而云端没有的题补进去（按 id 与规范化内容双重去重）。
    """
    from ..services.question import _canonical

    def _key(item: dict) -> str:
        material = item.get("material") if isinstance(item.get("material"), dict) else {}
        # 优先 material_id（云端/本地都有），没有再退回材料内容 hash
        material_ref = (
            item.get("material_id")
            or material.get("id")
            or material.get("content_hash")
            or None
        )
        return _canonical(
            {
                "stem": item.get("stem", ""),
                "question_type": item.get("question_type") or "single_choice",
                "options": item.get("options") or [],
                "answer": item.get("answer", ""),
            },
            material_ref,
        )

    cloud_items = [q for q in (cloud.get("questions") or []) if isinstance(q, dict)]
    local_items = [q for q in (local.get("questions") or []) if isinstance(q, dict)]
    seen_ids: set[str] = set()
    seen_keys: set[str] = set()
    merged: list[dict] = []
    for item in [*cloud_items, *local_items]:
        qid = str(item.get("id") or "")
        try:
            key = _key(item)
        except Exception:  # noqa: BLE001 - 单题字段异常不影响整个列表
            key = ""
        if qid and qid in seen_ids:
            continue
        if key and key in seen_keys:
            continue
        if qid:
            seen_ids.add(qid)
        if key:
            seen_keys.add(key)
        merged.append(item)
    out = dict(cloud)
    out["questions"] = merged
    out["total"] = len(merged)
    return out


@router.get("", response_model=q_schemas.QuestionListResult)
def list_questions(
    document_id: Optional[str] = None,
    collection_id: Optional[str] = None,
    group_id: Optional[str] = None,
    keyword: Optional[str] = None,
    chapter_id: Optional[str] = None,
    db: Session = Depends(get_db),
):
    # 读侧走远端：题目以云端为准（未登录/不可用自动回退本地）
    from ..services import cloud_read

    cloud = cloud_read.list_questions(
        db,
        document_id=document_id,
        collection_id=collection_id,
        group_id=group_id,
        keyword=keyword,
        chapter_id=chapter_id,
    )
    if cloud is not None:
        # 云端可用时也合并本地：刚出的题还没同步上云时不能从列表里消失
        try:
            local = question_service.list_questions(
                db,
                document_id=document_id,
                collection_id=collection_id,
                keyword=keyword,
                group_id=group_id,
                chapter_id=chapter_id,
            )
        except Exception:  # noqa: BLE001 - 本地合并失败就返回云端结果
            local = None
        if isinstance(local, dict):
            cloud = _merge_cloud_and_local_questions(cloud, local)
        return _apply_question_extensions(cloud)

    data = question_service.list_questions(
        db,
        document_id=document_id,
        collection_id=collection_id,
        keyword=keyword,
        group_id=group_id,
        chapter_id=chapter_id,
    )
    return _apply_question_extensions(data)


@router.post("/generate-from-pages", response_model=q_schemas.PageQuestionResult)
async def generate_from_pages(body: q_schemas.GenerateRequest, db: Session = Depends(get_db)):
    result = await generate_for_document(
        body.document_id,
        page_numbers=body.page_numbers,
        questions_per_page=_questions_per_page(body.questions_per_page),
    )
    from ..services.task import evaluate
    return q_schemas.PageQuestionResult(
        document_id=body.document_id,
        page_numbers=body.page_numbers,
        mode="pages",
        questions_created=result["questions_created"],
        questions_reused=result["questions_reused"],
        total_questions=result["total_questions"],
        completed_tasks=evaluate(db) or None,
    )


@router.post("/generate-whole-document", response_model=q_schemas.PageQuestionResult)
async def generate_whole_document(body: q_schemas.GenerateWholeRequest, db: Session = Depends(get_db)):
    result = await generate_for_document(
        body.document_id,
        questions_per_page=_questions_per_page(body.questions_per_page),
    )
    from ..services.task import evaluate
    return q_schemas.PageQuestionResult(
        document_id=body.document_id,
        page_numbers=[],
        mode="whole",
        questions_created=result["questions_created"],
        questions_reused=result["questions_reused"],
        total_questions=result["total_questions"],
        completed_tasks=evaluate(db) or None,
    )


@router.post("/generate-stream")
async def generate_stream(body: q_schemas.GenerateRequest):
    """SSE 流式出题：逐 chunk 推送进度，完成推送 result 事件。"""
    import asyncio
    import json as _json

    async def gen():
        queue: asyncio.Queue = asyncio.Queue()
        loop = asyncio.get_running_loop()

        def emit(ev: dict):
            try:
                loop.call_soon_threadsafe(queue.put_nowait, ev)
            except Exception:
                pass

        task = asyncio.create_task(
            generate_for_document(
                body.document_id,
                page_numbers=body.page_numbers,
                questions_per_page=_questions_per_page(body.questions_per_page),
                stream_handler=emit,
            )
        )

        while True:
            if task.done() and queue.empty():
                break
            try:
                ev = await asyncio.wait_for(queue.get(), timeout=1.0)
                yield f"data: {_json.dumps(ev, ensure_ascii=False)}\n\n"
            except asyncio.TimeoutError:
                continue
        if task.done() and not task.cancelled():
            exc = task.exception()
            if exc is not None:
                from ..core.llm import format_agent_error

                # 前端读的是 content；detail 保留给日志/调试。两边都给，避免详情丢失。
                message = format_agent_error(exc)
                yield f"data: {_json.dumps({'event': 'error', 'content': message, 'detail': message}, ensure_ascii=False)}\n\n"
                yield "data: [DONE]\n\n"
                return
        from ..core.database import SessionLocal
        from ..services.task import evaluate
        check_db = SessionLocal()
        try:
            done_tasks = evaluate(check_db)
            if done_tasks:
                yield f"data: {_json.dumps({'event': 'completed_tasks', 'completed_tasks': done_tasks}, ensure_ascii=False)}\n\n"
        finally:
            check_db.close()
        yield "data: [DONE]\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream")


@router.get("/jobs")
def list_generation_jobs():
    """当前正在运行的出题 Agent 任务（题库页轮询）。"""
    return {"jobs": question_gen_jobs.list_running()}


@router.websocket("/jobs/{job_id}/stream")
async def job_stream(websocket: WebSocket, job_id: str):
    """旁路观看出题 Agent：先回放缓冲，再推 on_stream_chunk。"""
    from ..core.database import SessionLocal
    from ..services import auth as auth_service

    auth_db = SessionLocal()
    try:
        user = auth_service.resolve_session(
            auth_db, websocket.cookies.get(auth_service.SESSION_COOKIE)
        )
    finally:
        auth_db.close()
    if user is None:
        await websocket.close(code=1008)
        return

    await websocket.accept()
    sub = question_gen_jobs.subscribe(job_id)
    if not sub:
        await websocket.send_json({"event": "error", "content": "任务不存在或已结束"})
        await websocket.close()
        return
    snapshot, replay, queue = sub
    try:
        await websocket.send_json({"event": "hello", "job": snapshot})
        for ev in replay:
            await websocket.send_json(ev)
        if snapshot.get("status") == "done":
            return
        while True:
            ev = await queue.get()
            await websocket.send_json(ev)
            if ev.get("event") == "done":
                break
    except WebSocketDisconnect:
        pass
    finally:
        question_gen_jobs.unsubscribe(job_id, queue)


@router.get("/{question_id}")
def get_question(question_id: str, db: Session = Depends(get_db)):
    if db.get(GlobalQuestion, question_id) is None:
        from ..services import cloud_read

        cloud = cloud_read.get_question(db, question_id)
        if cloud is not None:
            return _apply_question_extensions(cloud)
    return _apply_question_extensions(question_service.get_question(db, question_id))


@router.delete("", response_model=q_schemas.DeleteResult)
def delete_by_document(document_id: str, db: Session = Depends(get_db)):
    deleted = question_service.delete_by_document(db, document_id)
    return q_schemas.DeleteResult(deleted_count=deleted, document_id=document_id)


@router.delete("/bulk", response_model=q_schemas.DeleteResult)
def delete_bulk(body: q_schemas.DeleteBulkRequest, db: Session = Depends(get_db)):
    deleted = question_service.delete_bulk(
        db,
        document_id=body.document_id,
        collection_id=body.collection_id,
        question_ids=body.question_ids,
    )
    return q_schemas.DeleteResult(deleted_count=deleted)
