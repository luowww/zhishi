"""关卡式学习刷题 schemas（对齐前端 StudyPlan*）。"""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel


class StudyPlanCreate(BaseModel):
    """为一章生成学习路径。

    - 幂等：同 (document_id, chapter_id, kind) 的最近一份计划还能做就直接返回它；
    - force_new=True：跳过复用，一定新建（「这一章我要重学一遍」）；
    - kind="advanced"：进阶挑战 —— 同一个编排流程，但候选池只取中等/困难题。
    """

    document_id: str
    chapter_id: str
    force_new: bool = False
    kind: Literal["basic", "advanced"] = "basic"


class StudyPlanAnswerSubmit(BaseModel):
    question_id: str
    user_answer: Optional[str] = None
    # unknown = 用户标记「我不会」，判题逻辑复用刷题服务（按错处理 → 重排队列），
    # 同时自动记一条 reason=unknown 的卡住记录
    status: Optional[str] = None
    # 「我卡住了」比「我不会」多一个原因：同一道题错到第 3 次才出现，
    # 带上来就按这个 reason 落库（不再多记一条 unknown），不带就还是 unknown
    stuck_reason: Optional[str] = None
    time_spent_seconds: Optional[int] = None
    attachments: list[str] = []
    # 作答幂等键：同一次提交（弱网重试 / 连点）复用同一个 id，后端返回第一次的结果
    attempt_id: Optional[str] = None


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


class StudyPlanStuckCreate(BaseModel):
    """「我卡住了」：记一条卡住原因（与「我不会」写同一张表）。

    reason 取值：concept（概念没懂）/ apply（概念懂但不会做）/ careless（看错算错）/
    no_idea（完全没思路）/ unknown（点「我不会」）/ free。
    不认识的值一律按 unknown 落库，不 4xx——前端版本比后端旧时不该报错。
    """

    question_id: Optional[str] = None
    reason: Optional[str] = "unknown"


class StudyPlanDoubtWriteback(BaseModel):
    """答疑记录回写（Tina 那边答完，把这一轮存进计划进度里）。

    与「我有疑惑」共用 progress.doubts_json：同一概念最多保留 5 轮。
    doubt_id 不传就记在 "free" 下；level_index 不传就用当前关卡。
    """

    level_index: Optional[int] = None
    doubt_id: Optional[str] = None
    question: str
    answer: str = ""
