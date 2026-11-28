"""关卡式学习刷题 API：生成学习路径、续做、逐题作答（答错重排）、重来本关。

计划本身不可变，进度单独存（ChapterStudyPlanProgress），所以「下次打开继续做」
只需要按 plan_id 取进度。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..schemas import study_plan as sp_schemas
from ..services.study_plan import study_plan_service

router = APIRouter(prefix="/api/v1/study-plans", tags=["study-plan"])


@router.post("")
async def create_plan(body: sp_schemas.StudyPlanCreate, db: Session = Depends(get_db)):
    """生成学习路径。编排（可能要补题）走后台任务，立刻返回 generating 状态。"""
    plan = study_plan_service.create_plan(
        db, document_id=body.document_id, chapter_id=body.chapter_id
    )
    study_plan_service.schedule_generation(plan.id)
    return study_plan_service.plan_out(db, plan)


@router.get("")
def list_plans(document_id: str, db: Session = Depends(get_db)):
    """该文档的全部学习路径（续做入口）。"""
    return study_plan_service.list_plans(db, document_id)


@router.get("/{plan_id}")
def get_plan(plan_id: str, db: Session = Depends(get_db)):
    return study_plan_service.get_plan(db, plan_id)


@router.post("/{plan_id}/remembered")
def remembered(plan_id: str, db: Session = Depends(get_db)):
    """用户点「我记住了」：本关开始做题，返回第一道题。"""
    return study_plan_service.remembered(db, plan_id)


@router.post("/{plan_id}/answer")
async def answer(
    plan_id: str,
    body: sp_schemas.StudyPlanAnswerSubmit,
    db: Session = Depends(get_db),
):
    """判题 + 重排：答对出队，答错插回本轮队列后面的随机位置。"""
    return await study_plan_service.answer(
        db,
        plan_id,
        question_id=body.question_id,
        user_answer=body.user_answer,
        status_hint=body.status,
        time_spent_seconds=body.time_spent_seconds,
        attachments=body.attachments,
    )


@router.post("/{plan_id}/reset")
def reset_level(plan_id: str, db: Session = Depends(get_db)):
    """重来本关：队列恢复成关卡原始顺序。"""
    return study_plan_service.reset_level(db, plan_id)


@router.post("/{plan_id}/ask")
async def ask_doubt(
    plan_id: str,
    body: sp_schemas.StudyPlanAskDoubt,
    db: Session = Depends(get_db),
):
    """「我有疑惑」：点某个疑惑插入点（或自由提问），回答挂在该知识点下面。

    返回整份计划 + 这一次的 `doubt`，前端一次 `setPlan` 就能把答疑渲染出来。
    """
    return await study_plan_service.ask_doubt(
        db,
        plan_id,
        level_index=body.level_index,
        doubt_id=body.doubt_id,
        question=body.question,
    )
