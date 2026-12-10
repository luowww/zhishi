"""刷题与辅导 schemas（对齐前端 QuizSession/QuizAnswerResult/TutorSession）。"""

from __future__ import annotations
from datetime import datetime

from typing import Optional

from pydantic import BaseModel


class QuizQuestionMaterial(BaseModel):
    id: str
    kind: str
    title: Optional[str] = None
    content: Optional[str] = None
    pages: Optional[list[int]] = None
    chapter_id: Optional[str] = None


class QuizSessionQuestion(BaseModel):
    question_id: str
    order_index: int
    stem: str
    question_type: str
    options: Optional[list] = None
    source_type: Optional[str] = None
    html_content: Optional[str] = None
    answer_params: Optional[str] = None
    # 材料题：所属材料（阅读/完形）+ 子题序号
    material_id: Optional[str] = None
    sub_index: Optional[int] = None
    material: Optional[QuizQuestionMaterial] = None
    last_time_spent_seconds: Optional[int] = None
    # 本会话里这题是否已答：前端据此定位「接着往下做」的位置
    answered: bool = False
    # 插件扩展槽（英文题的发音按钮 / 生词）。必须在 schema 里声明，
    # 否则 response_model 会把 _session_out 里塞的 extensions 裁掉。
    extensions: Optional[dict] = None


class QuizSession(BaseModel):
    id: str
    title: Optional[str] = None
    status: str = "active"
    document_id: Optional[str] = None
    collection_id: Optional[str] = None
    group_id: Optional[str] = None
    total_questions: int = 0
    answered_count: int = 0
    # 作答方式：instant / deferred
    mode: str = "instant"
    # 做题游标：用户当前做到第几题（多端对齐位置用）
    progress_index: int = 0
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    questions: list[QuizSessionQuestion] = []


class QuizProgressIn(BaseModel):
    """做题游标：用户当前停在第几题。"""

    index: int = 0


class QuizSessionCreate(BaseModel):
    document_id: Optional[str] = None
    collection_id: Optional[str] = None
    group_id: Optional[str] = None
    question_ids: Optional[list[str]] = None
    chapter_id: Optional[str] = None  # 按书本章节刷题（仅取该章题目）
    chapter_ids: Optional[list[str]] = None  # 多章节（与 chapter_id 并集）
    sort: Optional[str] = None  # "type"=按题型排序（单选→…→应用），同类型内保持原顺序
    title: Optional[str] = None
    filter: Optional[str] = "all"  # all/undone/wrong/unknown
    tags: Optional[list[str]] = None  # 知识点；不传=全部；多选为并集（任一命中）
    question_types: Optional[list[str]] = None  # 题型筛选；不传=全部
    difficulties: Optional[list[int]] = None  # 1/2/3；不传=不限（含未标注的老题）
    count: Optional[int] = None  # 抽题数量；不传=符合条件的全部
    distribute: Optional[str] = "balanced"  # balanced=按题型尽量均衡随机；type_counts 给定时忽略
    # 试卷模式：按题型配额随机组卷，键为题型（material 表示材料题），值为数量
    type_counts: Optional[dict[str, int]] = None
    resume: bool = True  # 同一批题有未完成会话则续刷
    task_id: Optional[str] = None  # 今日刷题任务 id，续刷后回写 href
    # 进阶挑战：给哪份关卡计划开的（做完且全对 → 回写 advanced_completed）
    advanced_plan_id: Optional[str] = None
    # 作答方式：instant=每答一题立刻判题；deferred=先答完，最后统一结算
    mode: Optional[str] = "instant"


class QuizQuestionNoteCreate(BaseModel):
    content_md: str
    document_id: Optional[str] = None
    title: Optional[str] = None


class QuizAnswerSubmit(BaseModel):
    question_id: str
    user_answer: Optional[str] = None
    status: Optional[str] = None  # unknown 标记"我不会"
    time_spent_seconds: Optional[int] = None
    request_ai_grade: Optional[bool] = None
    document_id: Optional[str] = None
    chat_message_id: Optional[str] = None
    attachments: list[str] = []  # AI 判题时随答案一起提交的图片（手写解答照片等）
    # 统一结算模式：只记答案，判题留到最后的 grade-all
    defer_grade: Optional[bool] = None


class QuizAnswerResult(BaseModel):
    question_id: str
    status: str  # correct/wrong/unknown/partial
    correct_answer: Optional[str] = None
    explanation: Optional[str] = None
    citation: Optional[dict] = None
    grade_method: Optional[str] = None  # string/ai
    string_match_status: Optional[str] = None
    ai_reason: Optional[str] = None
    attachments: list[str] = []  # 拍照作答的图片（上传 id）
    answered_count: int = 0
    total_questions: int = 0
    session_status: str = "active"
    current_streak: Optional[int] = None
    completed_tasks: Optional[list[dict]] = None


class QuizReviewItem(BaseModel):
    question_id: str
    stem: str
    user_answer: Optional[str] = None
    status: str = "wrong"
    correct_answer: Optional[str] = None
    explanation: Optional[str] = None
    citation: Optional[dict] = None
    attachments: list[str] = []  # 拍照作答的图片（上传 id）


class QuizResults(BaseModel):
    session_id: str
    status: str
    total_questions: int
    correct_count: int = 0
    wrong_count: int = 0
    unknown_count: int = 0
    # 部分正确：AI 判题给出 partial 的题（视频/填空常见）。
    # 不单独列出会让「正确+错误+我不会」永远小于总题数。
    partial_count: int = 0
    answered_count: int = 0
    unanswered_count: int = 0
    total_time_spent_seconds: int = 0
    items: list[QuizReviewItem] = []


class TutorMessage(BaseModel):
    id: Optional[str] = None
    role: str  # user/assistant
    content: str
    reasoning_content: Optional[str] = None
    attachments: list[str] = []
    created_at: Optional[datetime] = None


class TutorSessionCreate(BaseModel):
    question_id: str
    quiz_session_id: Optional[str] = None
    quiz_answer_id: Optional[str] = None


class TutorSession(BaseModel):
    id: str
    question_id: str
    document_id: Optional[str] = None
    segment_id: Optional[str] = None
    quiz_answer_id: Optional[str] = None
    quiz_session_id: Optional[str] = None
    status: str = "active"
    question_stem: Optional[str] = None
    segment_context: Optional[dict] = None
    messages: list[TutorMessage] = []
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class TutorMessageSend(BaseModel):
    content: str
    stream: bool = False
    attachments: list[str] = []  # 上传图片 id
