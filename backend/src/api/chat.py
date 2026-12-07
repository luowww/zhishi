"""Chat API：发送（普通/SSE）、历史、会话列表、删除。引导会话走同一条接口。"""

from __future__ import annotations

import json
import logging
from datetime import date, datetime

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from ..core.database import SessionLocal, get_db
from ..core.llm import (
    format_agent_error,
    is_tool_related_chunk,
    last_prompt_tokens,
    predict_stream,
    visible_assistant_delta,
)
from ..schemas import ai as ai_schemas
from ..services.chat import (
    GLITCH_THINK,
    SHUATI_ACK,
    _append_text_block,
    _merge_tool_ui,
    chat_service,
    drain_tool_ui,
    is_glitch_cmd,
    is_shuati_cmd,
    is_style_cmd,
    pack_assistant_payload,
)
from ..tools.tina_mood_actions import last_assistant_raw_text
from ..services.profile import get_or_create_profile, profile_out

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/chat", tags=["chat"])


def _release_request_db(db: Session) -> None:
    """流式响应返回前归还连接，避免整段 LLM 输出期间占着连接池。"""
    try:
        db.close()
    except Exception:
        pass


def _json_line(data: dict) -> str:
    def _default(obj):
        if isinstance(obj, (datetime, date)):
            return obj.isoformat()
        raise TypeError(f"Object of type {obj.__class__.__name__} is not JSON serializable")

    return f"data: {json.dumps(data, ensure_ascii=False, default=_default)}\n\n"


def _emit_mood_events(mood_actions, sid: str) -> list[str]:
    if mood_actions is None:
        return []
    lines = []
    for mood in mood_actions.drain():
        lines.append(_json_line({
            "event": "tina_mood",
            "mood": mood,
            "session_id": sid,
        }))
    return lines


def _emit_tool_events(tools, sid: str, widgets: list, tips: list, onboarding: list, plots: list, canvases: list, blocks: list):
    questions, tip_items, items, plot_items, canvas_items = drain_tool_ui(tools)
    lines = []
    _merge_tool_ui(widgets, tips, onboarding, plots, canvases, blocks, questions, tip_items, items, plot_items, canvas_items)
    for q in questions:
        lines.append(_json_line({
            "event": "show_question",
            "question": q,
            "session_id": sid,
        }))
    for t in tip_items:
        lines.append(_json_line({
            "event": "show_tip",
            "tip": t,
            "session_id": sid,
        }))
    for plot in plot_items:
        lines.append(_json_line({
            "event": "show_plot",
            "plot": plot,
            "session_id": sid,
        }))
    for canvas in canvas_items:
        lines.append(_json_line({
            "event": "show_canvas",
            "canvas": canvas,
            "session_id": sid,
        }))
    for item in items:
        lines.append(_json_line({
            "event": "onboarding_ui",
            "item": item,
            "session_id": sid,
        }))
    return lines


def _normalize_plugin_context(body: ai_schemas.ChatSend) -> dict | None:
    """校验插件页面带来的 ``plugin_context``（P3）；不合法直接 400/403。

    两道检查：
    1. 结构校验（字段白名单、扁平标量、≤8KB）→ ``host_ui.normalize_plugin_context``
    2. 权限+信任校验：插件必须已加载、声明 ``host_ui``、且内置/verified
       （见 ``registry.host_ui_allowed``）——否则任何本机进程都能往 Tina 的
       系统提示词里塞内容
    """
    if body.plugin_context is None:
        return None
    from ..core.errors import AppError
    from ..plugins.host_ui import normalize_plugin_context
    from ..plugins.registry import plugin_registry

    context = normalize_plugin_context(body.plugin_context.model_dump())
    # P1-2：不能只点名 plugin_id——必须 **plugin + page 都存在，且该页面递归包含 host 组件**。
    # 否则内置 english 这类“有权限但没页面”的插件会变成任意客户端注入 system prompt 的通道。
    if not plugin_registry.host_ui_allowed(context["plugin_id"], context["page"]):
        raise AppError(
            "插件页面不存在、未声明宿主组件、或信任级别不足，不能注入对话上下文",
            status_code=403,
            code="PLUGIN_CONTEXT_DENIED",
        )
    return context


def _normalize_plugin_skills(body: ai_schemas.ChatSend) -> list[dict]:
    """校验本轮选中的插件技能（F11）；返回解析后的技能定义（已含 instruction）。

    - 结构/数量（≤3、不重复）→ 400 ``PLUGIN_SKILL_INVALID``
    - 插件未加载 / 技能不存在 / 信任级别不足 → 403 ``PLUGIN_SKILL_DENIED``

    解析结果交给 ``chat_service.send_message``，只注入**本轮** system prompt
    （不写库、不伪造用户消息、下一轮失效）。
    """
    from ..plugins.registry import plugin_registry

    raw = [item.model_dump() for item in (body.skills or [])]
    return plugin_registry.resolve_skill_selections(raw)



@router.post("")
async def send(body: ai_schemas.ChatSend, db: Session = Depends(get_db)):
    plugin_context = _normalize_plugin_context(body)
    session_id = body.session_id
    if not session_id:
        session = chat_service.create_session(db)
        session_id = session.id
    else:
        chat_service.get_session(db, session_id)

    if body.kickoff and any(m.get("role") == "assistant" for m in chat_service.get_history(db, session_id)):
        _release_request_db(db)

        async def already_started():
            yield _json_line({"event": "session", "session_id": session_id})
            yield "data: [DONE]\n\n"

        return StreamingResponse(already_started(), media_type="text/event-stream")

    if is_glitch_cmd(body.content):
        chat_service.enable_crisis(db, session_id)
        _release_request_db(db)

        async def glitch_gen():
            yield _json_line({
                "event": "tina_glitch",
                "session_id": session_id,
            })
            yield "data: [DONE]\n\n"

        return StreamingResponse(glitch_gen(), media_type="text/event-stream")

    if is_shuati_cmd(body.content):
        from ..services.quiz import quiz_service

        sessions = quiz_service.list_recent_sessions(db, limit=20)
        chat_service.set_quiz_context(db, session_id, None, None)
        _release_request_db(db)

        async def shuati_gen():
            yield _json_line({"event": "session", "session_id": session_id})
            # 右侧面板切到刷题模式：先给会话列表，用户在面板里挑一场
            yield _json_line({
                "event": "quiz_mode",
                "session_id": session_id,
                "sessions": sessions,
            })
            yield _json_line({
                "content": SHUATI_ACK,
                "session_id": session_id,
                "role": "assistant",
            })
            yield "data: [DONE]\n\n"

        return StreamingResponse(shuati_gen(), media_type="text/event-stream")

    if is_style_cmd(body.content):
        new_style, ack = chat_service.apply_style_command(db, session_id, body.content or "/tina")
        _release_request_db(db)

        async def style_gen():
            yield _json_line({"event": "session", "session_id": session_id})
            yield _json_line({
                "event": "tina_style",
                "tina_style": new_style,
                "session_id": session_id,
            })
            yield _json_line({"content": ack, "session_id": session_id, "role": "assistant"})
            sdb = SessionLocal()
            try:
                profile = get_or_create_profile(sdb)
                yield _json_line({
                    "event": "profile",
                    "profile": profile_out(sdb, profile),
                    "session_id": session_id,
                })
            finally:
                sdb.close()
            yield "data: [DONE]\n\n"

        return StreamingResponse(style_gen(), media_type="text/event-stream")

    # 技能校验放在所有「不消费 skills 的指令分支」之后（P3-4）：陈旧技能不该让
    # /tina、/shuati、kickoff、crisis 补发这些请求一起 403。
    plugin_skills = _normalize_plugin_skills(body)
    agent, sid, user_content, tools, mood_actions, media = await chat_service.send_message(
        db, session_id, body.content, body.collection_id,
        stream=body.stream, crisis=body.crisis,
        remaining_pages=body.remaining_pages,
        kickoff=body.kickoff,
        attachments=body.attachments,
        plugin_context=plugin_context,
        plugin_skills=plugin_skills,
    )

    if body.stream:
        # 归还请求级连接后再流式输出；流内写库用短生命周期 Session
        _release_request_db(db)

        async def gen():
            full = ""
            reasoning = ""
            widgets: list[dict] = []
            tips: list[dict] = []
            onboarding: list[dict] = []
            plots: list[dict] = []
            canvases: list[dict] = []
            blocks: list[dict] = []
            yield _json_line({"event": "session", "session_id": sid})
            using_tool = False
            used_tools = False
            try:
                async for chunk in predict_stream(agent, user_content, **media):
                    for line in _emit_tool_events(tools, sid, widgets, tips, onboarding, plots, canvases, blocks):
                        yield line
                    for line in _emit_mood_events(mood_actions, sid):
                        yield line
                    toolish = is_tool_related_chunk(chunk)
                    if toolish and not using_tool:
                        using_tool = True
                        used_tools = True
                        yield _json_line({
                            "event": "tool_status",
                            "using": True,
                            "session_id": sid,
                        })
                    c, r = visible_assistant_delta(chunk)
                    if (c or r) and using_tool and not toolish:
                        using_tool = False
                        yield _json_line({
                            "event": "tool_status",
                            "using": False,
                            "session_id": sid,
                        })
                    if c:
                        full += c
                        _append_text_block(blocks, c)
                        yield _json_line({"content": c, "session_id": sid, "role": "assistant"})
                    if r:
                        reasoning += r
                        yield _json_line({"content": r, "session_id": sid, "role": "assistant", "reasoning_content": True})
                for line in _emit_tool_events(tools, sid, widgets, tips, onboarding, plots, canvases, blocks):
                    yield line
                for line in _emit_mood_events(mood_actions, sid):
                    yield line
            except Exception as e:
                logger.exception("chat 流式失败")
                err = f"（出错了：{format_agent_error(e)}）"
                if not full:
                    full = err
                    _append_text_block(blocks, err)
                yield _json_line({"content": err, "session_id": sid, "role": "assistant"})
            if using_tool:
                yield _json_line({
                    "event": "tool_status",
                    "using": False,
                    "session_id": sid,
                })
            # 可见流已 Hide 标签；入库用原文，便于历史回放表情；blocks 保持无标签展示
            persist_text = last_assistant_raw_text(agent) or full
            payload = pack_assistant_payload(widgets, onboarding, tips, blocks, plots, canvases, tools_used=used_tools)
            sdb = SessionLocal()
            try:
                in_crisis = chat_service.session_in_crisis(sdb, sid)
                kind = chat_service.session_kind(sdb, sid)
                think = GLITCH_THINK if in_crisis else (reasoning or None)
                message_id = chat_service.persist_assistant(sid, persist_text, think, None, payload)
                # 记下这轮模型 API 报的上下文占用，下一轮据此判断要不要压缩
                chat_service.record_usage(sid, last_prompt_tokens(agent))
                yield _json_line({
                    "event": "assistant_saved",
                    "message_id": message_id,
                    "session_id": sid,
                })
                if onboarding or kind == "onboarding":
                    profile = get_or_create_profile(sdb)
                    yield _json_line({
                        "event": "profile",
                        "profile": profile_out(sdb, profile),
                        "session_id": sid,
                    })
            finally:
                sdb.close()
            yield "data: [DONE]\n\n"
        return StreamingResponse(gen(), media_type="text/event-stream")

    full, reasoning, citations = await chat_service.consume_and_save(
        agent, sid, user_content, tools, media
    )
    chat_service.record_usage(sid, last_prompt_tokens(agent))
    return {
        "content": full,
        "session_id": sid,
        "role": "assistant",
        "reasoning_content": reasoning,
        "citations": citations,
    }


@router.post("/sessions/{session_id}/quiz-context")
def set_quiz_context(
    session_id: str,
    body: ai_schemas.QuizContextIn,
    db: Session = Depends(get_db),
):
    """刷题模式：记录当前在刷哪场会话 / 哪道题（题目信息会带进对话）。"""
    chat_service.set_quiz_context(db, session_id, body.quiz_session_id, body.question_id)
    return {"ok": True}


@router.post("/sessions/{session_id}/study-context")
def set_study_context(
    session_id: str,
    body: ai_schemas.StudyContextIn,
    db: Session = Depends(get_db),
):
    """学习关卡：记录当前在学哪份计划 / 第几关 / 哪道题（题目信息会带进对话）。"""
    chat_service.set_study_context(
        db, session_id, body.plan_id, body.level_index, body.question_id
    )
    return {"ok": True}


@router.get("/history")
def history(session_id: str, db: Session = Depends(get_db)):
    messages = chat_service.get_history(db, session_id)
    crisis = chat_service.session_in_crisis(db, session_id)
    return {
        "session_id": session_id,
        "kind": chat_service.session_kind(db, session_id),
        "crisis": crisis,
        "messages": messages,
    }


@router.get("/sessions", response_model=ai_schemas.ChatSessionList)
def sessions(db: Session = Depends(get_db)):
    return {"sessions": chat_service.list_sessions(db)}


@router.delete("/sessions/{session_id}")
def delete(session_id: str, db: Session = Depends(get_db)):
    chat_service.delete_session(db, session_id)
    return {"deleted": True}
