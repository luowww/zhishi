"""关卡式学习刷题 API：生成学习路径、续做、逐题作答（答错重排）、重来本关。

计划本身不可变，进度单独存（ChapterStudyPlanProgress），所以「下次打开继续做」
只需要按 plan_id 取进度。
"""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..schemas import study_plan as sp_schemas
from ..services.study_plan import study_plan_service

router = APIRouter(prefix="/api/v1/study-plans", tags=["study-plan"])


@router.post("")
async def create_plan(body: sp_schemas.StudyPlanCreate, db: Session = Depends(get_db)):
    """生成学习路径。编排（可能要补题）走后台任务，立刻返回 generating 状态。

    幂等：同 (document_id, chapter_id) 的最近一份计划还没通关时直接返回那一份
    （`reused=true`），重复点「学习这一章」不会生成两份；
    传 `force_new=true` 则跳过复用、一定新建（「这一章我要重学一遍」）。
    """
    plan, created = study_plan_service.create_or_get_plan(
        db,
        document_id=body.document_id,
        chapter_id=body.chapter_id,
        force_new=body.force_new,
        kind=body.kind,
    )
    study_plan_service.schedule_generation(plan.id)
    out = study_plan_service.plan_out(db, plan)
    out["reused"] = not created
    return out


@router.get("")
def list_plans(document_id: Optional[str] = None, db: Session = Depends(get_db)):
    """学习路径列表。

    - 不传 `document_id`：「学习」首页用，返回全部计划（updated_at desc），
      每项带 `document_title` / `completed` / `progress`；
    - 传 `document_id`：只列该文档（续做入口，行为同旧版）。
    """
    return study_plan_service.list_plans(db, document_id)


@router.get("/{plan_id}")
def get_plan(plan_id: str, db: Session = Depends(get_db)):
    return study_plan_service.get_plan(db, plan_id)


@router.get("/{plan_id}/history")
def get_plan_history(plan_id: str, db: Session = Depends(get_db)):
    """这一章的学习记录：每关的知识点 + 每道题的作答情况（耗时、次数、结果）。

    学完的章节点「查看学习」看的就是它 —— 回顾自己每道题花了多久、错在哪。
    """
    return study_plan_service.plan_history(db, plan_id)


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
    """判题 + 重排：答对出队，答错插回本轮队列后面的随机位置。

    `status=unknown`（点「我不会」）会额外记一条卡住记录：默认 reason=unknown，
    带 `stuck_reason`（点「我卡住了」）时按用户选的原因落库。
    """
    return await study_plan_service.answer(
        db,
        plan_id,
        question_id=body.question_id,
        user_answer=body.user_answer,
        status_hint=body.status,
        stuck_reason=body.stuck_reason,
        time_spent_seconds=body.time_spent_seconds,
        attachments=body.attachments,
        attempt_id=body.attempt_id,
    )


@router.post("/{plan_id}/stuck")
def record_stuck(
    plan_id: str,
    body: sp_schemas.StudyPlanStuckCreate,
    db: Session = Depends(get_db),
):
    """「我卡住了」：记一条卡住原因，返回 `{ok, reason, attempts}`。

    reason 取值：concept / apply / careless / no_idea / unknown / free。
    """
    return study_plan_service.record_stuck(
        db,
        plan_id,
        question_id=body.question_id,
        reason=body.reason,
    )


@router.post("/{plan_id}/doubts")
def record_doubt(
    plan_id: str,
    body: sp_schemas.StudyPlanDoubtWriteback,
    db: Session = Depends(get_db),
):
    """Tina 答完一轮，把答疑回写进计划进度（与「我有疑惑」同一份 doubts_json）。

    返回写入后的整条记录 `{level_index, doubt_id, question, answer, at}`。
    """
    return study_plan_service.record_doubt(
        db,
        plan_id,
        level_index=body.level_index,
        doubt_id=body.doubt_id,
        question=body.question,
        answer=body.answer,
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
