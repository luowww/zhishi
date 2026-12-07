"""刷题 API：会话创建/查询/答题/结果。"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..models import QuizSession
from ..schemas import quiz as quiz_schemas
from ..services.note import note_service
from ..services.quiz import quiz_service

router = APIRouter(prefix="/api/v1/quiz", tags=["quiz"])


@router.post("/sessions", response_model=quiz_schemas.QuizSession)
def create_session(body: quiz_schemas.QuizSessionCreate, db: Session = Depends(get_db)):
    session = quiz_service.create_session(
        db,
        document_id=body.document_id,
        collection_id=body.collection_id,
        group_id=body.group_id,
        chapter_id=body.chapter_id,
        chapter_ids=body.chapter_ids,
        question_ids=body.question_ids,
        title=body.title,
        filter_mode=body.filter or "all",
        tags=body.tags,
        question_types=body.question_types,
        difficulties=body.difficulties,
        count=body.count,
        distribute=body.distribute,
        type_counts=body.type_counts,
        sort=body.sort,
        resume=body.resume if body.resume is not None else True,
        task_id=body.task_id,
        mode=body.mode or "instant",
        advanced_plan_id=body.advanced_plan_id,
    )
    return quiz_service._session_out(db, session)


@router.get("/questions/{question_id}/notes")
def list_question_notes(question_id: str, db: Session = Depends(get_db)):
    """某题的全部「做题思路」，按时间升序（旧 → 新）。"""
    notes = note_service.list_question_reflections(db, question_id)
    return {"notes": [note_service.note_to_item(db, n) for n in notes]}


@router.post("/questions/{question_id}/notes")
def add_question_note(
    question_id: str,
    body: quiz_schemas.QuizQuestionNoteCreate,
    db: Session = Depends(get_db),
):
    """追加一条「做题思路」（只增不改，旧条不可编辑）。"""
    note = note_service.save_question_reflection(
        db,
        question_id=question_id,
        content_md=body.content_md,
        document_id=body.document_id,
        title=body.title,
    )
    return note_service.note_to_item(db, note)


@router.get("/questions/{question_id}/history")
def question_history(question_id: str, db: Session = Depends(get_db)):
    """单题详情：题目 + 累计统计 + 历次作答（含照片）+ 来源文档。"""
    return quiz_service.question_history(db, question_id)


@router.get("/active-sessions")
def list_active_sessions(db: Session = Depends(get_db)):
    """未答完的刷题会话，供续刷页使用。"""
    return {"sessions": quiz_service.list_unfinished_sessions(db)}


@router.get("/session-history")
def list_session_history(limit: int = 30, db: Session = Depends(get_db)):
    """最近的刷题会话（含已完成），供独立刷题页的历史列表使用。"""
    return {"sessions": quiz_service.list_recent_sessions(db, limit=limit)}


@router.post("/sessions/{session_id}/complete", response_model=quiz_schemas.QuizSession)
def complete_session(session_id: str, db: Session = Depends(get_db)):
    session = quiz_service.get_session(db, session_id)
    session = quiz_service.complete_session(db, session)
    return quiz_service._session_out(db, session)


@router.get("/sessions/{session_id}", response_model=quiz_schemas.QuizSession)
def get_session(session_id: str, db: Session = Depends(get_db)):
    session = quiz_service.get_session(db, session_id)
    # F10：用户打开会话 = 真展示（同 (session, question) 去重，轮询不会刷屏）
    quiz_service.emit_question_presented(db, session, trigger="session_open")
    return quiz_service._session_out(db, session)


@router.post("/sessions/{session_id}/grade-all")
async def grade_all(session_id: str, db: Session = Depends(get_db)):
    """统一结算：把本场会话里 pending 的答案一次性判出来。"""
    session = quiz_service.get_session(db, session_id)
    result = await quiz_service.grade_all(db, session)
    return result


@router.post("/sessions/{session_id}/progress", response_model=quiz_schemas.QuizSession)
def set_progress(
    session_id: str,
    body: quiz_schemas.QuizProgressIn,
    db: Session = Depends(get_db),
):
    """记录做题游标（当前停在第几题），多端/多入口据此对齐位置。"""
    session = quiz_service.get_session(db, session_id)
    session = quiz_service.set_progress(db, session, body.index)
    return quiz_service._session_out(db, session)


@router.get("/sessions/recent/by-document/{document_id}")
def recent_active(document_id: str, db: Session = Depends(get_db)):
    session = quiz_service.get_recent_active_by_document(db, document_id)
    if not session:
        return None
    return quiz_service._session_out(db, session)


@router.post("/sessions/{session_id}/answers", response_model=quiz_schemas.QuizAnswerResult)
async def submit_answer(
    session_id: str,
    body: quiz_schemas.QuizAnswerSubmit,
    db: Session = Depends(get_db),
):
    session = quiz_service.get_session(db, session_id)
    result = await quiz_service.submit_answer(
        db,
        session,
        body.question_id,
        body.user_answer,
        body.status,
        body.time_spent_seconds,
        body.request_ai_grade,
        attachments=body.attachments,
        defer_grade=bool(body.defer_grade),
    )
    # 插件钩子：answer.graded（判题结束）。emit_async：判题在答题热路径上，
    # 插件写错题本/更新术语表再慢也不该让用户等这一下。
    # status == "pending" 表示「统一结算」模式还没判，等 grade-all 再通知。
    if result.get("status") != "pending":
        from ..plugins import events
        from ..plugins.hooks import emit_async
        from ..services.quiz import answer_preview

        # legacy hook 保持原字段（兼容历史插件）；新业务事件只给预览 + 长度
        payload = {
            "question_id": result.get("question_id"),
            "status": result.get("status"),
            "user_answer": body.user_answer,
            "correct_answer": result.get("correct_answer"),
            "session_id": session.id,
        }
        emit_async("answer.graded", payload)
        user_preview, user_len = answer_preview(body.user_answer)
        correct_preview, correct_len = answer_preview(result.get("correct_answer"))
        # F10 业务事件（schema 校验 + events 权限门；监听者用 api.on_event）
        events.emit_async(
            "answer.graded",
            {
                "question_id": result.get("question_id"),
                "status": result.get("status"),
                "user_answer_preview": user_preview,
                "user_answer_len": user_len,
                "correct_answer_preview": correct_preview,
                "correct_answer_len": correct_len,
                "session_id": session.id,
            },
        )
    from ..services.task import evaluate
    done = evaluate(db)
    if done:
        result["completed_tasks"] = done
    return result


@router.post("/grade", response_model=quiz_schemas.QuizAnswerResult)
async def grade_standalone(body: quiz_schemas.QuizAnswerSubmit, db: Session = Depends(get_db)):
    result = await quiz_service.grade_standalone(
        db,
        body.question_id,
        body.user_answer,
        body.status,
        document_id=body.document_id,
        request_ai_grade=body.request_ai_grade,
        attachments=body.attachments,
    )
    if body.chat_message_id:
        from ..services.chat import chat_service
        chat_service.update_widget_result(
            body.chat_message_id,
            body.question_id,
            result,
            body.user_answer,
        )
    # 插件钩子：answer.graded。聊天里 show_question 卡片作答走这条路径，
    # 不 emit 的话插件（错题本/术语表）完全感知不到这种作答。
    if result.get("status") and result.get("status") != "pending":
        from ..plugins import events
        from ..plugins.hooks import emit_async
        from ..services.quiz import answer_preview

        payload = {
            "question_id": result.get("question_id") or body.question_id,
            "status": result.get("status"),
            "user_answer": body.user_answer,
            "correct_answer": result.get("correct_answer"),
            "session_id": None,  # 卡片作答没有刷题会话
        }
        emit_async("answer.graded", payload)
        user_preview, user_len = answer_preview(body.user_answer)
        correct_preview, correct_len = answer_preview(result.get("correct_answer"))
        events.emit_async(
            "answer.graded",
            {
                "question_id": result.get("question_id") or body.question_id,
                "status": result.get("status"),
                "user_answer_preview": user_preview,
                "user_answer_len": user_len,
                "correct_answer_preview": correct_preview,
                "correct_answer_len": correct_len,
                "session_id": None,
            },
        )
    return result


@router.get("/sessions/{session_id}/results", response_model=quiz_schemas.QuizResults)
def get_results(session_id: str, db: Session = Depends(get_db)):
    session = quiz_service.get_session(db, session_id)
    return quiz_service.get_results(db, session)
