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


class StudyPlanAskDoubt(BaseModel):
    """「我有疑惑」：点某个疑惑插入点，或自由提问。

    - 只传 doubt_id：按该概念的默认问法问；
    - 只传 question：自由提问（记在 "free" 下）；
    - 都传：带着这个概念问这句；
    - level_index 不传就用当前关卡。
    """

    doubt_id: Optional[str] = None
    question: Optional[str] = None
    level_index: Optional[int] = None
