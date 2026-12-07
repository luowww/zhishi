"""AI 对话 / 伴学 / 笔记 schemas。"""

from __future__ import annotations
from datetime import datetime

from typing import Optional

from pydantic import BaseModel, ConfigDict


# ---- 对话 ----

class PluginContextIn(BaseModel):
    """插件页面带来的本轮对话上下文（``POST /api/v1/chat`` 的 ``plugin_context``）。

    只在**本次请求**有效：服务层把它追加到本轮 agent 的 system prompt，不写库。
    语义校验（字段/键名/长度/8KB 上限）在 ``plugins/host_ui.py``，这里只保证类型。
    额外字段直接拒绝（``extra="forbid"``），避免前端悄悄扩展协议。
    """

    model_config = ConfigDict(extra="forbid")

    plugin_id: str
    # 必填：chat 侧要校验「该插件的这个页面真实存在且含 host 组件」，不能只点名插件（P1-2）
    page: str
    # 扁平标量：键名规则与长度在服务端校验
    context: dict[str, str | int | float | bool] = {}


class SkillSelectionIn(BaseModel):
    """本轮聊天选中的插件技能（F11，``POST /api/v1/chat`` 的 ``skills`` 元素）。

    ``{plugin_id, name}`` 只是「点了哪个」；技能是否存在、插件是否已加载/可信由
    ``plugins/registry.resolve_skill_selections`` 校验（400/403）。
    额外字段直接拒绝，避免前端悄悄扩展协议。
    """

    model_config = ConfigDict(extra="forbid")

    plugin_id: str
    name: str


class ChatSend(BaseModel):
    content: str = ""
    session_id: Optional[str] = None
    collection_id: Optional[str] = None
    stream: bool = False
    crisis: bool = False
    remaining_pages: Optional[list[str]] = None
    kickoff: bool = False
    attachments: list[str] = []  # 上传图片 id（/api/v1/uploads/image 返回）
    # 插件页面注入的上下文（P3）；非法时 chat 接口返回 403/400
    plugin_context: Optional[PluginContextIn] = None
    # 本轮选中的插件技能（F11，≤3 个）；非法时 chat 接口返回 400/403
    skills: list[SkillSelectionIn] = []



class QuizContextIn(BaseModel):
    """刷题模式：前端告诉后端「现在在刷哪场会话 / 哪道题」。"""

    quiz_session_id: Optional[str] = None
    question_id: Optional[str] = None


class StudyContextIn(BaseModel):
    """学习关卡：前端告诉后端「现在在学哪份关卡计划 / 第几关 / 哪道题」。

    三个字段都传 None 表示离开关卡页，清掉上下文。
    """

    plan_id: Optional[str] = None
    level_index: Optional[int] = None
    question_id: Optional[str] = None


class ChatSessionMeta(BaseModel):
    id: str
    title: str = "对话"
    kind: str = "chat"
    crisis: bool = False
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    message_count: int = 0


class ChatHistory(BaseModel):
    session_id: str
    crisis: bool = False
    messages: list[dict] = []


class ChatSessionList(BaseModel):
    sessions: list[ChatSessionMeta] = []


# ---- 伴学 ----

class CompanionSend(BaseModel):
    document_id: str
    content: str
    page_number: Optional[int] = None
    page_content: Optional[str] = None


class CompanionMessage(BaseModel):
    role: str
    content: str
    created_at: Optional[datetime] = None
    citations: Optional[list[dict]] = None


class CompanionHistory(BaseModel):
    document_id: str
    document_name: Optional[str] = None
    updated_at: Optional[datetime] = None
    messages: list[CompanionMessage] = []


# ---- 笔记 ----

class NoteTipCreate(BaseModel):
    document_id: Optional[str] = None
    page_number: Optional[int] = None
    title: str
    content: str
    tags: Optional[list[str]] = None


class NoteCreate(BaseModel):
    title: str = "无标题"
    content_md: str = ""
    folder: Optional[str] = None
    document_id: Optional[str] = None
    page_number: Optional[int] = None
    tags: Optional[list[str]] = None
    is_draft: bool = False


class NoteUpdate(BaseModel):
    title: Optional[str] = None
    content_md: Optional[str] = None
    folder: Optional[str] = None
    document_id: Optional[str] = None
    page_number: Optional[int] = None
    tags: Optional[list[str]] = None
    is_draft: Optional[bool] = None


class NoteItem(BaseModel):
    id: str
    title: Optional[str] = None
    content_md: Optional[str] = None
    note_type: str = "manual"
    folder: Optional[str] = None
    document_id: Optional[str] = None
    document_name: Optional[str] = None
    question_id: Optional[str] = None
    page_number: Optional[int] = None
    tags: list[str] = []
    is_draft: bool = False
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class NoteListResult(BaseModel):
    notes: list[NoteItem]
    total: int = 0


class NoteFolder(BaseModel):
    name: str
    count: int = 0


class NoteFolderList(BaseModel):
    folders: list[NoteFolder] = []


class NoteFolderCreate(BaseModel):
    name: str


class TipTagList(BaseModel):
    tags: list[str] = []
