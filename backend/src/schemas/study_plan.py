"""关卡式学习刷题 schemas（对齐前端 StudyPlan*）。"""

from __future__ import annotations

from typing import Optional

from pydantic import BaseModel


class StudyPlanCreate(BaseModel):
    """为一章生成学习路径。"""

    document_id: str
    chapter_id: str


class StudyPlanAnswerSubmit(BaseModel):
    question_id: str
    user_answer: Optional[str] = None
    # unknown = 用户标记「我不会」，判题逻辑复用刷题服务（按错处理 → 重排队列）
    status: Optional[str] = None
    time_spent_seconds: Optional[int] = None
    attachments: list[str] = []
