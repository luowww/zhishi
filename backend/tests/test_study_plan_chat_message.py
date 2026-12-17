"""关卡学习：编排结果写进 Tina 会话（结构化消息）的回归测试。

覆盖：
1. 生成计划后，会话里有一条 ``payload.type == "study_plan"`` 的消息，plan_id 对得上；
2. 同一份计划再跑一次 generate_plan → 消息数量不增加（原地更新）；
3. ``chat_session_id`` 为空时会话会被建出来并写回计划；
4. 章节标题为空时，会话标题退化成文档名，不出现 chapter_id。

只用临时 SQLite（见 conftest.py），模型选题返回固定的两关，真实写入会话。
"""

from __future__ import annotations

import asyncio
import json

import pytest

from src.models import (
    ChapterStudyPlan,
    ChatMessage,
    ChatSession,
    DocumentLearningPath,
    GlobalQuestion,
    QuestionProvenance,
)


@pytest.fixture()
def agent_plan_service(service, monkeypatch):
    async def fake_agent_levels(_db, _plan, _title, _key_points):
        return [
            {
                "index": 0,
                "knowledge_point": {"title": "单链表", "points": ["单链表"]},
                "question_ids": ["q_test_1", "q_test_3"],
            },
            {
                "index": 1,
                "knowledge_point": {"title": "顺序表", "points": ["顺序表"]},
                "question_ids": ["q_test_2"],
            },
        ]

    monkeypatch.setattr(service, "_agent_levels", fake_agent_levels)
    return service


def _seed_chapter(db, *, chapter_title: str = "第2章 线性表", chapter_id: str = "ch1") -> None:
    """建立章节和模型返回的两关所引用的三道题。"""
    db.add(
        DocumentLearningPath(
            document_id="doc_test",
            path_json=json.dumps(
                {
                    "title": "数据结构",
                    "chapters": [
                        {
                            "id": chapter_id,
                            "title": chapter_title,
                            "key_points": ["单链表", "顺序表"],
                        }
                    ],
                },
                ensure_ascii=False,
            ),
            status="generated",
        )
    )
    extra = [
        ("q_test_2", "顺序表的随机访问怎么实现？", ["顺序表"]),
        ("q_test_3", "单链表插入要注意什么？", ["单链表"]),
    ]
    for qid, stem, tags in extra:
        db.add(
            GlobalQuestion(
                id=qid,
                content_hash=f"hash-{qid}",
                stem=stem,
                question_type="short_answer",
                answer="略",
                explanation="",
                tags=json.dumps(tags, ensure_ascii=False),
            )
        )
    # q_test_1 来自 conftest，这里补标签与溯源
    q1 = db.get(GlobalQuestion, "q_test_1")
    q1.tags = json.dumps(["单链表"], ensure_ascii=False)
    for index, qid in enumerate(["q_test_1", "q_test_2", "q_test_3"], start=1):
        db.add(
            QuestionProvenance(
                question_id=qid,
                document_id="doc_test",
                chapter_id=chapter_id,
                page_number=index,
            )
        )
    db.commit()


def _plan_messages(db, session_id: str) -> list[dict]:
    """会话里所有 study_plan 结构化消息（走 chat 的 history，与前端同一份数据）。"""
    from src.api.chat import history

    payload = history(session_id, db)
    return [
        m
        for m in payload["messages"]
        if isinstance(m.get("payload"), dict)
        and m["payload"].get("type") == "study_plan"
    ]


def _generate(db, service, *, document_id: str = "doc_test", chapter_id: str = "ch1"):
    """建计划 + 同步跑一遍编排（不排后台任务，测试里直接等它跑完）。"""
    plan, _created = service.create_or_get_plan(
        db, document_id=document_id, chapter_id=chapter_id
    )
    asyncio.run(service.generate_plan(plan.id))
    db.expire_all()
    return db.get(ChapterStudyPlan, plan.id)


def test_generate_writes_structured_message(db, agent_plan_service):
    """编排完成后会话里有一条 study_plan 消息，plan_id / 关卡数对得上。"""
    _seed_chapter(db)
    plan = _generate(db, agent_plan_service)

    assert plan.status == "ready"
    assert plan.chat_session_id, "生成成功后应挂一条 Tina 会话"

    messages = _plan_messages(db, plan.chat_session_id)
    assert len(messages) == 1
    message = messages[0]
    payload = message["payload"]

    assert message["role"] == "assistant"
    assert payload["plan_id"] == plan.id
    assert payload["document_id"] == "doc_test"
    assert payload["chapter_id"] == "ch1"
    assert payload["chapter_title"] == "第2章 线性表"
    assert payload["model"] == "agent-selection"
    assert payload["level_count"] == len(payload["levels"]) == 2

    first = payload["levels"][0]
    assert first["index"] == 0
    assert first["title"] == "单链表"
    assert "单链表" in first["points"]
    assert first["question_count"] == 2
    assert first["doubts"] == []
    assert payload["levels"][1]["question_count"] == 1

    # 正文是给用户看的一句话，不是说明书
    assert "第2章 线性表" in message["content"]
    assert "2 关" in message["content"]

    # 列表接口（前端「查看过去生成的」入口）也要带 chat_session_id
    from src.services.study_plan import study_plan_service

    listed = study_plan_service.list_plans(db, document_id="doc_test")["plans"]
    assert listed[0]["chat_session_id"] == plan.chat_session_id


def test_generate_twice_does_not_duplicate_message(db, agent_plan_service):
    """同一份计划重复生成 → 消息原地更新，不追加。"""
    _seed_chapter(db)
    plan = _generate(db, agent_plan_service)

    messages = _plan_messages(db, plan.chat_session_id)
    assert len(messages) == 1
    first_id = messages[0]["id"]

    # 再跑一遍编排（模拟重复调度 / 手工重跑）
    asyncio.run(agent_plan_service.generate_plan(plan.id))
    db.expire_all()

    again = _plan_messages(db, db.get(ChapterStudyPlan, plan.id).chat_session_id)
    assert len(again) == 1, "重复生成不该追加消息"
    assert again[0]["id"] == first_id, "应是更新同一条，而不是新建"
    assert again[0]["payload"]["plan_id"] == plan.id

    # 库里的条数也要对得上（history 之外再确认一次）
    assert (
        db.query(ChatMessage)
        .filter(ChatMessage.session_id == plan.chat_session_id)
        .count()
        == 1
    )


def test_missing_chat_session_is_created_and_written_back(db, agent_plan_service):
    """chat_session_id 为空 → 生成时建会话、写回计划、写消息。"""
    _seed_chapter(db)
    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id="ch1",
        chapter_title="第2章 线性表",
        status="generating",
    )
    db.add(plan)
    db.commit()
    db.refresh(plan)
    assert plan.chat_session_id is None

    asyncio.run(agent_plan_service.generate_plan(plan.id))
    db.expire_all()
    plan = db.get(ChapterStudyPlan, plan.id)

    assert plan.status == "ready"
    assert plan.chat_session_id
    session = db.get(ChatSession, plan.chat_session_id)
    assert session is not None
    assert session.title == "关卡学习 · 第2章 线性表"

    messages = _plan_messages(db, plan.chat_session_id)
    assert len(messages) == 1
    assert messages[0]["payload"]["plan_id"] == plan.id


def test_session_title_falls_back_to_document_name(db, agent_plan_service):
    """章节标题为空 → 会话标题用文档名，不出现 chapter_id 乱码。"""
    _seed_chapter(db, chapter_title="")
    plan = _generate(db, agent_plan_service)

    assert plan.chapter_title in (None, "")
    session = db.get(ChatSession, plan.chat_session_id)
    assert session.title == "关卡学习 · 测试讲义"
    assert "ch1" not in session.title

    payload = _plan_messages(db, plan.chat_session_id)[0]["payload"]
    assert payload["chapter_title"] == "测试讲义"  # 卡片标题也不留空


def test_session_title_plain_when_document_missing(db, service):
    """文档也查不到 → 只写「关卡学习」（不会拼出 chapter_id）。"""
    plan = ChapterStudyPlan(
        document_id="doc_missing",
        chapter_id="ch1",
        chapter_title=None,
        status="generating",
    )
    assert service._chat_session_title(db, plan) == "关卡学习"


def test_old_message_without_payload_still_readable(db, agent_plan_service):
    """老消息 payload 为 null 时，history 照样能读（前端渲染要注意这点）。"""
    _seed_chapter(db)
    plan = _generate(db, agent_plan_service)

    session = db.get(ChatSession, plan.chat_session_id)
    db.add(
        ChatMessage(
            session_id=session.id,
            role="user",
            content="[2024-01-01 10:00] 这一章怎么学？",
            payload=None,
        )
    )
    db.commit()

    from src.api.chat import history

    messages = history(session.id, db)["messages"]
    assert any(m["payload"] is None for m in messages)
    assert len([m for m in messages if m["payload"]]) == 1
