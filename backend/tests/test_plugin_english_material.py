"""内置 ``english`` 插件接入「资料类型流水线」的定向测试（task-19）。

覆盖：

- 领域表注册：``english_exam_paper``（title/description/examples/priority）+
  ``material_handler``；``material`` 权限门、信任门（verified/official 保留、
  explicit 丢弃 + warning）；
- 与 ``material-demo`` 示例插件**不撞名**：demo 改用 ``demo_english_paper``，
  两个类型同时在场、各自归自己的插件、没有撞名 warning；
- 分类命中 → 宿主派发到本插件 handler → 结构化结果写 ``api.data``（用户级）；
- 宿主题库默认不写（``GlobalQuestion`` 不增加）；
- 幂等：同一文档重复处理不重复调 LLM、不重复写库；正文变化才重抽覆盖；
- 降级：LLM 异常 / 超时 / 非法 JSON / 空题目 → handler 不上抛、写 warning、
  保留已有结果、不阻塞资料；
- 大小：超大数据被裁剪到 ``api.data`` 单条上限以内并标记 truncated；
- 读取路由 ``GET /papers/imported`` / ``GET /papers/imported/{document_id}``：
  进程内直调与真实 HTTP（登录 200 / 未登录 401）都要覆盖。

**所有 LLM 调用都 monkeypatch**（``material_pipeline._call_classifier`` /
``_generate_text``），不产生真实费用。
"""

from __future__ import annotations

import json
import pathlib
import shutil
import time
import uuid

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from src.core.database import SessionLocal, switch_user
from src.core.errors import AppError
from src.core.storage import storage
from src.core.user_context import account_key_for_email
from src.models import Document, GlobalQuestion
from src.plugins import data_store, external, hooks, log_buffer
from src.plugins.api import PluginAPI
from src.plugins.builtin.english import exam_paper
from src.plugins.registry import plugin_registry
from src.services import material_pipeline

PLUGIN_ID = "english"
KIND_ID = exam_paper.KIND_ID
NAMESPACE = exam_paper.NAMESPACE
#: 演示插件（backend/tests_plugins/material-demo）自己的类型 id。
_DEMO_ID = "material-demo"
_DEMO_KIND = "demo_english_paper"
_DEMO_SRC = pathlib.Path(__file__).resolve().parent.parent / "tests_plugins" / "material-demo"


# ---------------------------------------------------------------- fixtures


@pytest.fixture(autouse=True)
def _material_state(monkeypatch):
    """每个用例前后清流水线认领表 / 临时定时器 / 插件日志（不产生真实费用）。"""
    monkeypatch.setattr(material_pipeline, "RETRY_BASE_DELAY_SECONDS", 3600.0)
    material_pipeline.reset_state()
    log_buffer.clear(PLUGIN_ID)
    yield
    hooks.wait_pending(5.0)
    material_pipeline.cancel_pending_retries()
    material_pipeline.wait_idle(10.0)
    material_pipeline.reset_state()
    log_buffer.clear(PLUGIN_ID)


@pytest.fixture()
def english_api(db):
    """返回真实加载的内置 english 插件句柄（official + material 权限）。"""
    plugin_registry.status()  # 触发内置 + 外部插件加载
    api = plugin_registry._apis.get(PLUGIN_ID)
    if api is None or getattr(api, "closed", False) or KIND_ID not in api.material_handlers:
        plugin_registry.reload()
        api = plugin_registry._apis.get(PLUGIN_ID)
    assert api is not None and not api.closed, "内置 english 插件未加载"
    return api


@pytest.fixture()
def user(db):
    """真实登录态：切到一个全新的临时账号库（用完切回匿名库）。"""
    key = account_key_for_email(f"eng-material-{uuid.uuid4().hex[:10]}@example.com")
    switch_user(key, persist=False)
    try:
        yield key
    finally:
        switch_user(None, persist=False)


@pytest.fixture()
def anonymous(db):
    """显式匿名态（未登录），防止前一个用例/文件残留登录态。"""
    switch_user(None, persist=False)
    yield


@pytest.fixture()
def http_client(db):
    """真实 ``main.py`` app（含鉴权中间件 + 插件路由）的 TestClient。"""
    from src.main import app as main_app

    plugin_registry._app = main_app
    if plugin_registry._route_insert_index is None:
        plugin_registry.mount_routes(main_app)
    else:
        plugin_registry._sync_routes()
    client = TestClient(main_app)
    try:
        yield client
    finally:
        client.close()


# ---------------------------------------------------------------- helpers


def _messages() -> list[str]:
    return [row["message"] for row in log_buffer.get(PLUGIN_ID)]


def _route(api, path: str):
    return {item[0]: item[1] for item in api.routes}[path]


def _ctx(
    *,
    document_id: str = "doc_material",
    text: str = "英语试卷 第一部分 听力。1. What does the man want to buy?",
    file_name: str = "英语试卷.pdf",
    page_count: int = 2,
):
    return material_pipeline.MaterialContext(
        document_id=document_id,
        file_name=file_name,
        mime="pdf",
        text=text,
        meta={
            "file_name": file_name,
            "file_type": "pdf",
            "page_count": page_count,
            "is_scanned": False,
            "text_len": len(text),
        },
        kind_id=KIND_ID,
        plugin_id=PLUGIN_ID,
        llm_allowed=True,
        deadline=time.monotonic() + 60,
    )


def _patch_llm(monkeypatch, response: str | Exception, calls: list[str] | None = None):
    """把 ``ctx.llm`` 背后的宿主网关调用替换掉（不产生真实费用）。"""
    seen = calls if calls is not None else []

    def fake(prompt: str, *, system_prompt: str, timeout: float):
        seen.append(prompt)
        if isinstance(response, Exception):
            raise response
        return response

    monkeypatch.setattr(material_pipeline, "_generate_text", fake)
    return seen


def _extraction_json(*, title="Unit 3 单元测试卷", count=2) -> str:
    questions = [
        {
            "stem": f"What does the man want to buy? (Q{i})",
            "options": ["A. Apples", "B. Books", "C. Bananas"],
            "answer": "B",
            "type": "single_choice",
        }
        for i in range(1, count + 1)
    ]
    return json.dumps({"title": title, "questions": questions}, ensure_ascii=False)


def _store_document(document_id: str, *, text: str = "英语试卷正文") -> None:
    """当前账号库里建一条文档 + 解析文本（模拟上传解析完成）。"""
    session = SessionLocal()
    try:
        session.add(
            Document(
                id=document_id,
                display_name="英语试卷.pdf",
                zone="study",
                content_hash=f"hash-{document_id}",
                file_type="pdf",
                pdf_page_count=2,
            )
        )
        session.commit()
    finally:
        session.close()
    storage.save_parsed(document_id, text)


# ---------------------------------------------------------------- 注册 / 权限门 / 信任门


def test_register_declares_english_exam_paper_kind_and_handler(english_api):
    kind = next(item for item in english_api.material_kinds if item["kind_id"] == KIND_ID)
    assert kind["title"] == "英语试卷"
    assert len(kind["title"]) <= 200 and len(kind["description"]) <= 200
    assert "英语" in kind["description"] and "听力" in kind["description"]
    assert kind["examples"] and all(isinstance(item, str) for item in kind["examples"])
    assert kind["priority"] == exam_paper.KIND_PRIORITY
    assert callable(english_api.material_handlers[KIND_ID])

    entry = next(
        row
        for row in plugin_registry.material_kind_entries()
        if row["kind_id"] == KIND_ID
    )
    assert entry["plugin_id"] == PLUGIN_ID
    assert entry["has_handler"] is True
    assert entry["builtin"] is True
    assert entry["trust"] == "builtin"

    status = plugin_registry.status()
    assert any(row["kind_id"] == KIND_ID for row in status["kinds"])
    builtin = next(row for row in status["builtin"] if row["plugin_id"] == PLUGIN_ID)
    assert [item["kind_id"] for item in builtin["material_kinds"]] == [KIND_ID]
    assert builtin["material_kinds"][0]["has_handler"] is True


def test_register_requires_material_permission():
    api = PluginAPI("english-material-test")
    with pytest.raises(AppError) as excinfo:
        exam_paper.register_material(api)
    assert excinfo.value.code == "PLUGIN_PERMISSION_DENIED"


def test_register_trust_gate_drops_explicit_plugin():
    """explicit（手装未校验）插件：丢弃类型 + handler + warning，但不抛异常。"""
    api = PluginAPI("english-material-test", permissions=["material"], trust_basis="explicit")
    exam_paper.register_material(api)
    assert api.material_kinds == []
    assert api.material_handlers == {}
    assert len(api.material_warnings) == 2
    assert all("信任级别不足" in warning for warning in api.material_warnings)
    api.close()


def test_register_duplicate_kind_id_is_dropped_with_warning(english_api):
    """全局唯一：别的插件声明同一个 id 会被丢弃 + warning，绝不静默覆盖官方类型。"""
    api = PluginAPI(
        "english-material-dup", permissions=["material"], trust_basis="verified"
    )
    exam_paper.register_material(api)
    assert api.material_kinds == []
    assert api.material_handlers == {}
    assert any("全局唯一" in warning for warning in api.material_warnings), api.material_warnings
    assert any("已被插件 english 声明" in warning for warning in api.material_warnings)
    # 官方类型仍归内置 english（没有被覆盖）
    entry = next(
        row for row in plugin_registry.material_kind_entries() if row["kind_id"] == KIND_ID
    )
    assert entry["plugin_id"] == PLUGIN_ID
    api.close()


def test_material_trust_flags_match_gate():
    assert PluginAPI("p", permissions=["material"], trust_basis="verified").material_trusted
    assert PluginAPI("p", permissions=["material"], official=True).material_trusted
    assert not PluginAPI(
        "p", permissions=["material"], trust_basis="explicit"
    ).material_trusted


def test_demo_plugin_uses_separate_kind_id_without_collision(monkeypatch, db):
    """material-demo 现在用 demo_english_paper，和官方 english_exam_paper 不撞名。"""
    monkeypatch.setattr(external, "trust_of", lambda pkg: (True, "verified"))
    shutil.rmtree(external.plugin_dir(_DEMO_ID), ignore_errors=True)
    shutil.copytree(_DEMO_SRC, external.plugin_dir(_DEMO_ID))
    try:
        plugin_registry.reload()
        entries = {
            entry["kind_id"]: entry for entry in plugin_registry.material_kind_entries()
        }
        assert entries[KIND_ID]["plugin_id"] == PLUGIN_ID
        assert entries[_DEMO_KIND]["plugin_id"] == _DEMO_ID

        english = plugin_registry._apis[PLUGIN_ID]
        demo = plugin_registry._apis[_DEMO_ID]
        assert english.material_warnings == []
        assert demo.material_warnings == []
        assert any(item["kind_id"] == KIND_ID for item in english.material_kinds)
        assert [item["kind_id"] for item in demo.material_kinds] == [_DEMO_KIND]
        # 防串台：官方插件只处理自己的 id，演示插件也只处理自己的 id
        assert KIND_ID in english.material_handlers
        assert _DEMO_KIND not in english.material_handlers
        assert _DEMO_KIND in demo.material_handlers

        # status 里两个类型同时存在且各归各的插件（不是静默覆盖）
        owners = {
            row["kind_id"]: row["plugin_id"] for row in plugin_registry.status()["kinds"]
        }
        assert owners[KIND_ID] == PLUGIN_ID
        assert owners[_DEMO_KIND] == _DEMO_ID
    finally:
        shutil.rmtree(external.plugin_dir(_DEMO_ID), ignore_errors=True)
        plugin_registry.reload()


# ---------------------------------------------------------------- handler：抽取 / 入库 / 幂等


def test_handler_extracts_questions_and_stores_in_api_data(user, english_api, monkeypatch):
    calls = _patch_llm(monkeypatch, _extraction_json(count=2))
    ctx = _ctx()
    result = exam_paper.handle_material(english_api, ctx)
    assert result["store"] is True
    assert result["structured"]["paper"]["title"] == "Unit 3 单元测试卷"
    assert len(result["structured"]["questions"]) == 2
    assert calls and "## 试卷正文" in calls[0]

    payload = english_api.data.get(NAMESPACE, "doc_material")
    assert isinstance(payload, dict)
    assert payload["document_id"] == "doc_material"
    assert payload["kind_id"] == KIND_ID
    assert payload["extract_version"] == exam_paper.EXTRACT_VERSION
    assert payload["title"] == "Unit 3 单元测试卷"
    assert payload["question_count"] == 2
    assert payload["page_count"] == 2
    assert payload["questions"][0]["stem"].startswith("What does the man")
    assert payload["questions"][0]["options"][0] == {"key": "A", "text": "A. Apples"}
    assert payload["questions"][0]["answer"] == "B"
    assert payload["questions"][0]["type"] == "single_choice"
    assert len(payload["source_sha256"]) == 32

    messages = _messages()
    assert any("英语试卷抽取完成" in message for message in messages), messages

    # 宿主题库默认不写：当前账号库的 GlobalQuestion 仍为 0
    session = SessionLocal()
    try:
        assert session.query(GlobalQuestion).count() == 0
    finally:
        session.close()


def test_handler_is_idempotent_for_same_document(user, english_api, monkeypatch):
    calls = _patch_llm(monkeypatch, _extraction_json(count=2))
    assert exam_paper.handle_material(english_api, _ctx())["store"] is True

    session = SessionLocal()
    try:
        first = data_store.get_record(session, PLUGIN_ID, NAMESPACE, "doc_material")
    finally:
        session.close()
    first_rev = first["rev"]
    first_payload = dict(first["payload"])

    # 同一份正文再处理：不调 LLM、不重写记录（rev 不变）
    second = exam_paper.handle_material(english_api, _ctx())
    assert second["store"] is True and second.get("skipped") is True
    assert len(calls) == 1, "同一正文重复处理不应再次调用 LLM"
    session = SessionLocal()
    try:
        again = data_store.get_record(session, PLUGIN_ID, NAMESPACE, "doc_material")
    finally:
        session.close()
    assert again["rev"] == first_rev, "重复处理不应重复写库"
    assert again["payload"] == first_payload
    assert any("跳过重复处理" in message for message in _messages())

    # 正文变了 → 强制再处理会重新抽取并覆盖（rev +1）
    changed = _ctx(text="英语试卷 第二部分 阅读。2. What is the main idea?")
    assert exam_paper.handle_material(english_api, changed)["store"] is True
    assert len(calls) == 2
    session = SessionLocal()
    try:
        third = data_store.get_record(session, PLUGIN_ID, NAMESPACE, "doc_material")
    finally:
        session.close()
    assert third["rev"] == first_rev + 1
    assert third["payload"]["source_sha256"] != first_payload["source_sha256"]


def test_handler_content_unchanged_skips_second_write(user, english_api, monkeypatch):
    """正文没变但强制重跑（比如点了 reprocess）：结果一致就只跳过写入，不报错。"""
    responses = iter([_extraction_json(count=1), _extraction_json(count=1)])
    seen: list[str] = []
    monkeypatch.setattr(
        material_pipeline,
        "_generate_text",
        lambda prompt, *, system_prompt, timeout: seen.append(prompt)
        or next(responses),
    )
    # 第一次：直接写；第二次：extract_version/source 一致 → 连 LLM 都不会调（幂等快路径）
    assert exam_paper.handle_material(english_api, _ctx())["store"] is True
    assert exam_paper.handle_material(english_api, _ctx()).get("skipped") is True
    assert len(seen) == 1


# ---------------------------------------------------------------- handler：降级


def test_handler_llm_error_degrades_without_raising(user, english_api, monkeypatch):
    _patch_llm(monkeypatch, RuntimeError("宿主网关 502"))
    result = exam_paper.handle_material(english_api, _ctx(document_id="doc_degrade"))
    assert result["store"] is False
    assert result["structured"] is None
    assert english_api.data.get(NAMESPACE, "doc_degrade") is None
    assert any("英语试卷抽取降级" in message for message in _messages())


def test_handler_llm_timeout_degrades_without_raising(user, english_api, monkeypatch):
    _patch_llm(monkeypatch, TimeoutError("模拟 LLM 超时"))
    result = exam_paper.handle_material(english_api, _ctx(document_id="doc_timeout"))
    assert result["store"] is False
    messages = _messages()
    assert any("PLUGIN_MATERIAL_TIMEOUT" in message for message in messages), messages


def test_handler_invalid_json_degrades(user, english_api, monkeypatch):
    _patch_llm(monkeypatch, "抱歉，我无法输出 JSON。")
    result = exam_paper.handle_material(english_api, _ctx(document_id="doc_bad_json"))
    assert result["store"] is False
    assert english_api.data.get(NAMESPACE, "doc_bad_json") is None
    assert any("无法解析为 JSON" in message for message in _messages())


def test_handler_empty_questions_degrades(user, english_api, monkeypatch):
    _patch_llm(monkeypatch, json.dumps({"title": "某试卷", "questions": []}))
    result = exam_paper.handle_material(english_api, _ctx(document_id="doc_empty_q"))
    assert result["store"] is False
    assert english_api.data.get(NAMESPACE, "doc_empty_q") is None
    assert any("没有解析出题目" in message for message in _messages())


def test_handler_failure_keeps_previous_extraction(user, english_api, monkeypatch):
    _patch_llm(monkeypatch, _extraction_json(title="旧结果", count=1))
    assert exam_paper.handle_material(english_api, _ctx(document_id="doc_keep"))["store"] is True
    old = english_api.data.get(NAMESPACE, "doc_keep")

    # 正文变了、这次 LLM 挂了：旧结果不能被清空/覆盖
    _patch_llm(monkeypatch, RuntimeError("网关挂了"))
    ctx = _ctx(document_id="doc_keep", text="英语试卷 第二部分 阅读。")
    result = exam_paper.handle_material(english_api, ctx)
    assert result["store"] is False
    assert english_api.data.get(NAMESPACE, "doc_keep") == old


def test_handler_payload_is_capped_under_api_data_limit(user, english_api, monkeypatch):
    """超多/超长题目要裁剪到 api.data 单条上限以内（否则宿主 set 会抛 TOO_LARGE）。"""
    huge = json.dumps(
        {
            "title": "超大英语试卷",
            "questions": [
                {
                    "stem": f"Q{index}" + "Q" * 798,
                    "options": ["A. " + "x" * 300] * 4,
                    "answer": "A" * 500,
                    "type": "single_choice",
                }
                for index in range(exam_paper.MAX_QUESTIONS + 20)
            ],
        }
    )
    _patch_llm(monkeypatch, huge)
    result = exam_paper.handle_material(english_api, _ctx(document_id="doc_huge"))
    assert result["store"] is True

    payload = english_api.data.get(NAMESPACE, "doc_huge")
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    assert len(encoded) <= data_store.MAX_PAYLOAD_BYTES
    assert payload["question_count"] < exam_paper.MAX_QUESTIONS + 20
    assert payload["questions_dropped"] > 0
    assert payload["truncated"] is True


# ---------------------------------------------------------------- 真实流水线：分类命中 → handler → api.data


def test_material_pipeline_dispatches_to_english_handler(user, english_api, monkeypatch):
    _store_document("doc_pipeline", text="英语试卷 第一部分 听力。1. What does the man want to buy?")

    llm_prompts: list[str] = []
    monkeypatch.setattr(
        material_pipeline,
        "_call_classifier",
        lambda prompt: json.dumps(
            {"kind": KIND_ID, "confidence": 0.93, "reason": "含英语听力与选择题"},
            ensure_ascii=False,
        ),
    )
    _patch_llm(monkeypatch, _extraction_json(count=1), llm_prompts)
    material_pipeline.reset_state()

    result = material_pipeline.process_document("doc_pipeline")
    assert result["status"] == "processed", result
    assert result["kind_id"] == KIND_ID
    assert result["plugin_id"] == PLUGIN_ID
    assert result["ok"] is True
    # 宿主题库默认不写（store=true 只表示插件意图）
    assert result["stored_questions"] == 0
    assert len(llm_prompts) == 1

    payload = english_api.data.get(NAMESPACE, "doc_pipeline")
    assert isinstance(payload, dict)
    assert payload["document_id"] == "doc_pipeline"
    assert payload["question_count"] == 1
    assert payload["questions"][0]["answer"] == "B"

    session = SessionLocal()
    try:
        assert session.query(GlobalQuestion).count() == 0
    finally:
        session.close()

    messages = _messages()
    assert any("资料处理开始" in message for message in messages), messages
    assert any("英语试卷抽取完成" in message for message in messages), messages


# ---------------------------------------------------------------- 读取路由（进程内）


def test_imported_routes_read_extracted_results(user, english_api, monkeypatch):
    _patch_llm(monkeypatch, _extraction_json(title="卷 A", count=2))
    assert exam_paper.handle_material(english_api, _ctx(document_id="doc_a"))["store"] is True
    _patch_llm(monkeypatch, _extraction_json(title="卷 B", count=3))
    assert exam_paper.handle_material(english_api, _ctx(document_id="doc_b"))["store"] is True

    listed = _route(english_api, "/papers/imported")(limit=10)
    assert listed["ok"] is True
    assert listed["total"] == 2
    assert listed["next_offset"] is None
    summaries = {item["document_id"]: item for item in listed["papers"]}
    assert summaries["doc_a"]["title"] == "卷 A"
    assert summaries["doc_a"]["question_count"] == 2
    assert summaries["doc_b"]["question_count"] == 3
    # 列表摘要不带题目正文（响应体可控）
    assert "questions" not in summaries["doc_a"]

    single = _route(english_api, "/papers/imported/{document_id}")(document_id="doc_b")
    assert single["ok"] is True
    assert single["paper"]["title"] == "卷 B"
    assert len(single["paper"]["questions"]) == 3

    # 不存在的资料 → 404
    with pytest.raises(HTTPException) as excinfo:
        _route(english_api, "/papers/imported/{document_id}")(document_id="no_such_doc")
    assert excinfo.value.status_code == 404

    # offset 分页
    page2 = _route(english_api, "/papers/imported")(limit=1, offset=1)
    assert len(page2["papers"]) == 1
    assert page2["next_offset"] is None
    assert page2["offset"] == 1


def test_imported_routes_reject_bad_paging(user, english_api):
    listed = _route(english_api, "/papers/imported")(limit=0)
    assert listed["ok"] is False and listed["code"] == "ENGLISH_PAPER_LIMIT_INVALID"
    listed = _route(english_api, "/papers/imported")(offset=-1)
    assert listed["ok"] is False and listed["code"] == "ENGLISH_PAPER_OFFSET_INVALID"


# ---------------------------------------------------------------- 读取路由（真实 HTTP / 鉴权）


def test_imported_http_requires_login(anonymous, http_client):
    for path in (
        "/api/v1/plugins/english/papers/imported",
        "/api/v1/plugins/english/papers/imported/some-doc",
    ):
        resp = http_client.get(path)
        assert resp.status_code == 401, resp.text
        assert resp.json() == {"detail": "未登录"}


def test_imported_route_in_process_fallback_when_anonymous(anonymous, english_api):
    """未登录时进程内直调 handler：返回可读错误形状（真实 HTTP 是 401，见上）。"""
    listed = _route(english_api, "/papers/imported")(limit=10, offset=0)
    assert listed["ok"] is False
    assert "登录" in listed["error"]
    assert listed["code"] == "PLUGIN_DATA_NOT_LOGGED_IN"

    single = _route(english_api, "/papers/imported/{document_id}")(
        document_id="doc_anonymous"
    )
    assert single["ok"] is False
    assert single["code"] == "PLUGIN_DATA_NOT_LOGGED_IN"


def test_imported_http_returns_data_when_logged_in(db, user, http_client, english_api):
    # 真实登录：POST /auth/setup 建本地账号并种下会话 Cookie（同生词本 HTTP 用例）
    resp = http_client.post(
        "/api/v1/auth/setup", json={"username": "eng_material", "password": "pw123456"}
    )
    assert resp.status_code == 200, resp.text

    # 当前账号库里写一条抽取结果（与 handler 写库同一条路径）
    payload = {
        "schema": "english_exam_paper/v1",
        "extract_version": exam_paper.EXTRACT_VERSION,
        "kind_id": KIND_ID,
        "document_id": "doc_http",
        "title": "HTTP 英语卷",
        "questions": [{"stem": "Q1", "answer": "A", "type": "single_choice"}],
        "question_count": 1,
        "page_count": 1,
        "source_sha256": "x" * 32,
        "extracted_at": "2026-12-08T00:00:00+00:00",
        "truncated": False,
    }
    english_api.data.set(NAMESPACE, "doc_http", payload)

    listed = http_client.get("/api/v1/plugins/english/papers/imported")
    assert listed.status_code == 200, listed.text
    body = listed.json()
    assert body["ok"] is True and body["total"] == 1
    assert body["papers"][0]["document_id"] == "doc_http"
    assert body["papers"][0]["title"] == "HTTP 英语卷"

    single = http_client.get("/api/v1/plugins/english/papers/imported/doc_http")
    assert single.status_code == 200, single.text
    assert single.json()["paper"]["questions"][0]["stem"] == "Q1"

    # FastAPI 参数解析：非整数 limit 是 422（与生词本路由一致）
    assert (
        http_client.get("/api/v1/plugins/english/papers/imported?limit=abc").status_code
        == 422
    )


# ---------------------------------------------------------------- 路由注册顺序


def test_imported_routes_registered_before_paper_id_route(english_api):
    paths = [item[0] for item in english_api.routes]
    assert paths.index("/papers/imported") < paths.index("/papers/{paper_id}")
    assert paths.index("/papers/imported/{document_id}") < paths.index("/papers/{paper_id}")
