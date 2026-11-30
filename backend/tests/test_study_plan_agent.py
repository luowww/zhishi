"""编排 Agent：整章原文 + 学习强度档位 + 工具结果校验。

这里把模型换成假的（不联网），只验证「我们喂给它的东西」和「它交回来的东西怎么处理」：
1. 整章原文都给了（带【第 N 页】），不再只给前 3 页；
2. 档位规则进 prompt，且每关题数按档位封顶；
3. Agent 提交的 id 会被校验（候选池外丢掉、跨关去重）。

只用临时 SQLite（见 conftest.py），不碰 data/zhishi.db。
"""

from __future__ import annotations

import asyncio
import json

from src.core.storage import storage
from src.models import (
    ChapterStudyPlan,
    DocumentLearningPath,
    GlobalQuestion,
    QuestionProvenance,
)
from src.services.profile import update_profile
from src.services.study_plan import study_plan_service


def _seed_chapter(db) -> None:
    """一份目录 + 该章 3 道题（带溯源页码）+ 3 页原文。"""
    db.add(
        DocumentLearningPath(
            document_id="doc_test",
            path_json=json.dumps(
                {
                    "title": "数据结构",
                    "chapters": [
                        {
                            "id": "ch1",
                            "title": "第2章 线性表",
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
        ("q_test_2", "顺序表的随机访问怎么实现？", ["顺序表"], 102),
        ("q_test_3", "单链表插入要注意什么？", ["单链表"], 103),
    ]
    for qid, stem, tags, page in extra:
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
    q1 = db.get(GlobalQuestion, "q_test_1")
    q1.tags = json.dumps(["单链表"], ensure_ascii=False)
    for qid, page in (("q_test_1", 101), ("q_test_2", 102), ("q_test_3", 103)):
        db.add(
            QuestionProvenance(
                question_id=qid, document_id="doc_test", chapter_id="ch1", page_number=page
            )
        )
    db.commit()

    pages_dir = storage.document_dir("doc_test") / "pages"
    pages_dir.mkdir(parents=True, exist_ok=True)
    for page, text in (
        (101, "第101页：单链表的结点含 data 与 next，插入要先连后断。"),
        (102, "第102页：顺序表支持随机访问，复杂度 O(1)。"),
        (103, "第103页：循环链表首尾相连，判空要看 head->next。"),
    ):
        (pages_dir / f"page_{page:03d}.md").write_text(text, encoding="utf-8")


def _run_agent(monkeypatch, submit_levels: list[dict]) -> dict:
    """把 create_agent / predict_stream 换成假的，返回它捕获到的 prompt 与 instruction。"""
    captured: dict = {}

    def fake_create_agent(tools=None, system_prompt=None, **_kw):
        captured["prompt"] = system_prompt
        captured["tools"] = tools
        return object()

    async def fake_predict_stream(agent, instruction, **_kw):
        # 记录每一次：编排没提交时会补一轮提醒，最后一次不是最初那条 instruction
        captured.setdefault("instructions", []).append(instruction)
        captured["instruction"] = instruction
        submit = {t.name: t for t in captured["tools"].tools}["study_plan_submit_study_plan"]
        captured["submit_reply"] = submit.execute(levels=submit_levels)
        yield {"content": "done"}

    monkeypatch.setattr("src.core.llm.create_agent", fake_create_agent)
    monkeypatch.setattr("src.core.llm.predict_stream", fake_predict_stream)
    return captured


def _make_plan(db) -> ChapterStudyPlan:
    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id="ch1",
        chapter_title="第2章 线性表",
        status="generating",
    )
    db.add(plan)
    db.commit()
    db.refresh(plan)
    return plan


def test_agent_gets_whole_chapter_and_tier_rules(db, service, monkeypatch):
    _seed_chapter(db)
    plan = _make_plan(db)
    update_profile(db, study_tier="gentle")
    study_plan_service.enable_llm = True
    study_plan_service.enable_agent_selection = True

    captured = _run_agent(
        monkeypatch,
        [
            {"title": "单链表", "points": ["先连后断"], "question_ids": ["q_test_1", "q_test_3"]},
            {"title": "顺序表", "points": ["随机访问 O(1)"], "question_ids": ["q_test_2"]},
        ],
    )
    levels = asyncio.run(
        study_plan_service._agent_levels(db, plan, "第2章 线性表", ["单链表", "顺序表"])
    )

    # 1) 档位规则进了 prompt
    assert "gentle" in captured["prompt"]
    assert "2~3 道" in captured["prompt"]

    # 2) 整章原文都给了（三页都在，带页码标记）
    instruction = captured["instruction"]
    for page in (101, 102, 103):
        assert f"【第 {page} 页】" in instruction
    assert "共 3 页" in instruction

    # 3) 结果按档位校验后返回
    assert [lv["knowledge_point"]["title"] for lv in levels] == ["单链表", "顺序表"]
    assert levels[0]["question_ids"] == ["q_test_1", "q_test_3"]


def test_normalize_point_details_aligns_with_points():
    """details 必须和 points 一一对应（缺的补空串，全空不存）。"""
    from src.services.study_plan import normalize_point_details

    assert normalize_point_details(["甲", "乙"], 3) == ["甲", "乙", ""]
    assert normalize_point_details("只有一条", 1) == ["只有一条"]
    assert normalize_point_details([], 3) == []
    assert normalize_point_details(None, 2) == []
    # 多出来的丢掉，别串到别的要点上
    assert normalize_point_details(["甲", "乙", "丙"], 2) == ["甲", "乙"]


def test_agent_details_kept_and_aligned(db, service, monkeypatch):
    """Agent 给的 details 要原样落到 knowledge_point.details（和 points 同序）。"""
    _seed_chapter(db)
    plan = _make_plan(db)
    update_profile(db, study_tier="normal")
    study_plan_service.enable_llm = True
    study_plan_service.enable_agent_selection = True

    _run_agent(
        monkeypatch,
        [
            {
                "title": "单链表",
                "points": ["结点含 data/next", "空表是 L->next==NULL"],
                "details": ["**data** 存值、**next** 存地址", "带头结点后判空看 $L\\to next$"],
                "question_ids": ["q_test_1", "q_test_3"],
            }
        ],
    )
    levels = asyncio.run(
        study_plan_service._agent_levels(db, plan, "第2章 线性表", ["单链表"])
    )

    kp = levels[0]["knowledge_point"]
    assert kp["points"] == ["结点含 data/next", "空表是 L->next==NULL"]
    assert kp["details"][0].startswith("**data**")
    assert len(kp["details"]) == len(kp["points"])


def test_agent_runs_even_with_no_candidates(db, service, monkeypatch):
    """候选池为空也要把 Agent 叫起来（它得先调出题工具，而不是直接判死）。"""
    _seed_chapter(db)
    plan = ChapterStudyPlan(
        document_id="doc_test",
        chapter_id="ch_empty",
        chapter_title="第9章 还没有题的章",
        status="generating",
    )
    db.add(plan)
    db.commit()
    db.refresh(plan)

    update_profile(db, study_tier="normal")
    study_plan_service.enable_llm = True
    study_plan_service.enable_agent_selection = True

    captured = _run_agent(monkeypatch, [])
    levels = asyncio.run(
        study_plan_service._agent_levels(db, plan, "第9章 还没有题的章", [])
    )

    assert levels == []
    # 第一轮才是最初那条 instruction（没提交时会补一轮提醒，覆盖 captured["instruction"]）
    first = captured["instructions"][0]
    assert "候选池是空的" in first
    assert "generate_chapter_questions" in first
    assert captured.get("prompt"), "Agent 应该被创建（而不是提前 return）"
    # 提交空 levels 会被工具拒掉 → 应该补一轮「提交没通过校验」的提醒，而不是直接降级
    assert len(captured["instructions"]) >= 2
    assert "submit_study_plan 没通过校验" in captured["instructions"][1]


def test_chapter_pages_inferred_from_neighbors(db, service):
    """本章一道题都没有时，用前后两章页码夹出页码范围（否则永远出不了题）。"""
    db.add(
        DocumentLearningPath(
            document_id="doc_test",
            path_json=json.dumps(
                {
                    "title": "数据结构",
                    "chapters": [
                        {"id": "c1", "title": "第1章", "key_points": []},
                        {"id": "c2", "title": "第2章（没题）", "key_points": []},
                        {"id": "c3", "title": "第3章", "key_points": []},
                    ],
                },
                ensure_ascii=False,
            ),
            status="generated",
        )
    )
    for qid, chapter, page in (
        ("qa", "c1", 3),
        ("qb", "c1", 5),
        ("qc", "c3", 20),
        ("qd", "c3", 22),
    ):
        db.add(
            QuestionProvenance(
                question_id=qid, document_id="doc_test", chapter_id=chapter, page_number=page
            )
        )
    db.commit()

    plan = ChapterStudyPlan(
        document_id="doc_test", chapter_id="c2", chapter_title="第2章（没题）", status="generating"
    )
    db.add(plan)
    db.commit()
    db.refresh(plan)

    pages = study_plan_service._chapter_pages(db, plan, limit=100)
    assert pages == list(range(6, 20))


def _q(qid: str, stem: str) -> dict:
    return {
        "id": qid,
        "stem": stem,
        "tags": ["单链表"],
        "question_type": "single_choice",
        "options": None,
        "answer": "A",
        "explanation": "",
        "difficulty": None,
        "page": 101,
    }


def test_generate_questions_tool_refreshes_pool():
    """Agent 现场出题后，新题要立刻进候选池（能被 detail / submit 用上）。"""
    from src.tools.study_plan_tools import build_study_plan_tools

    async def fake_gen(pages, per_page):
        return {"created": 1, "reused": 0, "pages": [101]}

    tools, _holder = build_study_plan_tools(
        "doc",
        "ch1",
        [_q("q1", "老题")],
        pages={101: "原文"},
        generate_questions=fake_gen,
        reload_candidates=lambda: [_q("q1", "老题"), _q("q2", "刚出的新题")],
    )
    by_name = {t.name: t for t in tools.tools}

    reply = asyncio.run(by_name["study_plan_generate_chapter_questions"].tool(pages=[101], per_page=2))
    assert "新增 1 道" in reply
    assert "候选池现在共 2 道" in reply

    detail = by_name["study_plan_get_question_detail"].tool("q2")
    assert "刚出的新题" in detail


def test_generate_questions_sets_and_clears_phase(db, service, monkeypatch):
    """现场出题期间把计划标成「正在生成题目」，出完清掉。"""
    _seed_chapter(db)
    plan = _make_plan(db)

    phases: list[str | None] = []
    monkeypatch.setattr(study_plan_service, "set_phase", lambda pid, ph: phases.append(ph))

    async def fake_generate(document_id, page_numbers=None, questions_per_page=2, **_kw):
        return {"questions_created": 3, "questions_reused": 0, "total_questions": 3}

    monkeypatch.setattr(
        "src.agents.question_gen_agent.generate_for_document", fake_generate
    )

    result = asyncio.run(
        study_plan_service._generate_questions_for_agent(db, plan, [101, 102], 2)
    )
    assert result["created"] == 3
    assert phases == ["questions", None]


def test_agent_levels_drop_unknown_and_duplicate_ids(db, service, monkeypatch):
    """Agent 提交的 id 要校验：候选池外的丢掉、跨关去重。"""
    _seed_chapter(db)
    plan = _make_plan(db)
    update_profile(db, study_tier="normal")
    study_plan_service.enable_llm = True
    study_plan_service.enable_agent_selection = True

    captured = _run_agent(
        monkeypatch,
        [
            {
                "title": "单链表",
                "points": ["先连后断"],
                "question_ids": ["q_test_1", "编造的id"],
            },
            {"title": "顺序表", "points": ["O(1)"], "question_ids": ["q_test_1", "q_test_2"]},
        ],
    )
    levels = asyncio.run(
        study_plan_service._agent_levels(db, plan, "第2章 线性表", ["单链表", "顺序表"])
    )

    assert "不在候选池" in captured["submit_reply"]
    # 编造的 id 被丢掉；q_test_1 只留在第一关
    assert levels[0]["question_ids"] == ["q_test_1"]
    assert levels[1]["question_ids"] == ["q_test_2"]
