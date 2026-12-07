"""P4-F10 业务事件：schema / 异步 / 队列上限 / 权限门 / 停用与 reload。

契约：

- 4 个真实事件（document.imported / answer.graded / question.presented /
  task.completed）有稳定 payload（信封 + 事件字段）；
- 校验失败/未知事件/超限只丢弃 + 计数 + 日志，不抛异常；
- 异步派发不阻塞业务主流程；
- 队列有上限，丢弃计数（``hooks.stats()["dropped_backlog"]``）；
- 只派发给**已加载 + 有 events 权限**的插件；停用后不再派发；
- reload 后监听不重复（``unregister_plugin`` 会清掉）。
"""

from __future__ import annotations

import asyncio
import threading
import time
from types import SimpleNamespace

import pytest

from src.plugins import events, hooks
from src.plugins.api import ALL_PERMISSIONS, PluginAPI
from src.plugins.registry import plugin_registry


@pytest.fixture()
def bus():
    hooks.clear()
    hooks.reset_stats()
    events.reset_stats()
    try:
        yield
    finally:
        hooks.wait_pending(5.0)
        hooks.clear()
        hooks.reset_stats()
        events.reset_stats()


@pytest.fixture()
def plugin(monkeypatch):
    """模拟一个已加载、声明了 events 权限的插件。"""
    api = PluginAPI("evt-plugin", permissions=[events.EVENTS_PERMISSION])
    monkeypatch.setitem(plugin_registry._apis, "evt-plugin", api)
    return api


def _register(event: str, into: list, plugin_id: str = "evt-plugin", priority: int = 100):
    def handler(payload):
        into.append(payload)

    hooks.register_event(event, plugin_id, handler, priority=priority)
    return handler


# ---------------------------------------------------------------- schema / 投递


def test_events_permission_is_a_real_permission():
    assert events.EVENTS_PERMISSION == "events"
    assert events.EVENTS_PERMISSION in ALL_PERMISSIONS
    api = PluginAPI("builtin-like", permissions=list(ALL_PERMISSIONS), official=True)
    assert api.has_permission(events.EVENTS_PERMISSION)


def test_four_events_delivered_with_stable_envelope(plugin, bus):
    """4 个事件都能派发，payload 有信封 + 事件字段，未知字段被忽略。"""
    samples = {
        "document.imported": {"document_id": "doc-1", "page_count": 3},
        "answer.graded": {"question_id": "q-1", "status": "correct"},
        "question.presented": {"question_id": "q-1", "source": "quiz_session"},
        "task.completed": {"task_id": "task-1", "kind": "quiz"},
    }
    received: dict[str, dict] = {}
    for name in samples:
        hooks.register_event(
            name, "evt-plugin", lambda payload, n=name: received.__setitem__(n, payload)
        )

    for name, data in samples.items():
        assert events.emit_async(name, data) is not None, name
    assert hooks.wait_pending(5.0)

    assert set(received) == set(samples)
    for name, payload in received.items():
        assert payload["event"] == name
        assert payload["schema_version"] == events.SCHEMA_VERSION == 1
        assert len(payload["event_id"]) == 32
        assert "+00:00" in payload["occurred_at"]
        # 必填业务字段在，未声明的字段不会被塞进来
        assert "unknown_field" not in payload
    assert received["document.imported"]["page_count"] == 3
    assert received["answer.graded"]["status"] == "correct"
    # 可选字段缺失时补默认值（不丢字段，schema 稳定）
    assert received["question.presented"]["document_id"] is None
    assert events.stats()["accepted"] == 4


def test_unknown_fields_are_ignored(plugin, bus):
    received: list[dict] = []
    _register("document.imported", received)
    events.emit_async("document.imported", {"document_id": "d1", "secret": "should-not-pass"})
    assert hooks.wait_pending(5.0)
    assert received and received[0]["document_id"] == "d1"
    assert "secret" not in received[0]


def test_invalid_payload_dropped_without_raising(plugin, bus, caplog):
    received: list[dict] = []
    _register("document.imported", received)
    _register("answer.graded", received)

    with caplog.at_level("WARNING", logger="src.plugins.events"):
        # 缺必填字段
        assert events.emit_async("document.imported", {}) is None
        # 类型错误
        assert events.emit_async("document.imported", {"document_id": 5}) is None
        # 非 dict
        assert events.emit_async("document.imported", ["not", "a", "dict"]) is None
        # 未知事件
        assert events.emit_async("no.such.event", {"x": 1}) is None

    assert received == []
    stats = events.stats()
    assert stats["dropped_invalid"] == 3
    assert stats["dropped_unknown"] == 1
    assert any("被丢弃" in record.message for record in caplog.records)


def test_payload_size_limit_and_string_truncation(plugin, bus, monkeypatch):
    """字符串字段超长按字段上限截断；整条 payload 超 8KB 上限则丢弃并计数。"""
    received: list[dict] = []
    _register("document.imported", received)

    # file_name 字段上限 256 字符（CJK/ASCII 都按字符截断）
    events.emit_async("document.imported", {"document_id": "d1", "file_name": "x" * 5000})
    assert hooks.wait_pending(5.0)
    assert len(received[0]["file_name"]) == 256

    # 整体超限 → 丢弃
    monkeypatch.setattr(events, "MAX_PAYLOAD_BYTES", 60)
    before = len(received)
    assert events.emit_async("document.imported", {"document_id": "d2", "file_name": "y" * 500}) is None
    assert len(received) == before
    assert events.stats()["dropped_too_large"] == 1


def test_long_cjk_answer_is_truncated_not_dropped(plugin, bus):
    """中文长答案不能整条丢（F10-10）：预览按字符截断，payload 不超 8KB。"""
    received: list[dict] = []
    _register("answer.graded", received)
    long_answer = "解" * 3000

    events.emit_async(
        "answer.graded",
        {
            "question_id": "q1",
            "status": "wrong",
            "user_answer_preview": long_answer,
            "user_answer_len": len(long_answer),
            "correct_answer_preview": long_answer,
            "correct_answer_len": len(long_answer),
        },
    )
    assert hooks.wait_pending(5.0)
    assert len(received) == 1, "长中文答案不能被整条丢弃"
    payload = received[0]
    assert len(payload["user_answer_preview"]) == 120
    assert payload["user_answer_len"] == 3000
    assert events.stats()["dropped_too_large"] == 0


def test_emit_async_does_not_block(plugin, bus):
    done = threading.Event()

    def slow(payload):
        time.sleep(0.5)
        done.set()

    hooks.register_event("document.imported", "evt-plugin", slow)
    started = time.monotonic()
    events.emit_async("document.imported", {"document_id": "d1"})
    elapsed = time.monotonic() - started
    assert elapsed < 0.2, f"emit_async 阻塞了业务线程 {elapsed:.3f}s"
    assert hooks.wait_pending(5.0)
    assert done.is_set()


def test_handler_exception_does_not_block_others(plugin, bus):
    seen: list[str] = []

    def boom(payload):
        raise RuntimeError("插件炸了")

    hooks.register_event("answer.graded", "evt-plugin", boom, priority=1)
    hooks.register_event("answer.graded", "evt-plugin", lambda p: seen.append(p["question_id"]))
    events.emit_async("answer.graded", {"question_id": "q1", "status": "correct"})
    assert hooks.wait_pending(5.0)
    assert seen == ["q1"]
    assert hooks.stats()["failed"] == 1


def test_handler_timeout_is_isolated(plugin, bus, monkeypatch):
    """单 handler 5s 超时（测试里缩短）：超时只记日志，后面的监听者照收。"""
    monkeypatch.setattr(hooks, "EVENT_HANDLER_TIMEOUT", 0.1)
    seen: list[str] = []

    hooks.register_event("question.presented", "evt-plugin", lambda p: time.sleep(0.5))
    hooks.register_event("question.presented", "evt-plugin", lambda p: seen.append(p["source"]))
    events.emit_async("question.presented", {"question_id": "q1", "source": "quiz_session"})
    assert hooks.wait_pending(2.0)
    assert seen == ["quiz_session"]
    assert hooks.stats()["timed_out"] == 1


def test_priority_order(plugin, bus):
    seen: list[str] = []
    hooks.register_event("task.completed", "evt-plugin", lambda p: seen.append("late"), priority=200)
    hooks.register_event("task.completed", "evt-plugin", lambda p: seen.append("first"), priority=10)
    events.emit_async("task.completed", {"task_id": "t1"})
    assert hooks.wait_pending(5.0)
    assert seen == ["first", "late"]


# ---------------------------------------------------------------- 队列上限


def test_queue_limit_drops_and_counts(plugin, bus, monkeypatch, caplog):
    """**防御性总量上限**分支（`_MAX_PENDING`）的丢弃计数 + warning。

    注意：默认配置下这条分支**不可达**——真正生效的门是「在途批次 ≤ `_MAX_INFLIGHT`
    = 8」，每条事件一接收就启动线程并占用一个在途槽，`_pending` 不会涨到 256。
    这里把 `_MAX_PENDING` monkeypatch 成 1 来单独验证该分支的计数/日志；
    实际运行时的丢弃由 `test_inflight_cap_drops_and_counts` 覆盖。
    """
    monkeypatch.setattr(hooks, "_MAX_PENDING", 1)
    monkeypatch.setattr(hooks, "EVENT_HANDLER_TIMEOUT", 2.0)

    def slow(payload):
        time.sleep(0.4)

    hooks.register_event("document.imported", "evt-plugin", slow)
    with caplog.at_level("WARNING", logger="src.plugins.hooks"):
        events.emit_async("document.imported", {"document_id": "d1"})
        events.emit_async("document.imported", {"document_id": "d2"})
        events.emit_async("document.imported", {"document_id": "d3"})
    assert hooks.stats()["dropped_backlog"] == 2
    assert any("丢弃事件" in record.message for record in caplog.records)
    assert hooks.wait_pending(5.0)


def test_inflight_cap_drops_and_counts(plugin, bus, monkeypatch, caplog):
    """**实际生效的**在途批次上限：8 个批次占满后，第 9 条立即丢弃 + 计数（N-2）。"""
    monkeypatch.setattr(hooks, "_MAX_INFLIGHT", 1)
    monkeypatch.setattr(hooks, "_inflight", threading.BoundedSemaphore(1))
    monkeypatch.setattr(hooks, "EVENT_HANDLER_TIMEOUT", 2.0)

    def slow(payload):
        time.sleep(0.3)

    hooks.register_event("document.imported", "evt-plugin", slow)
    with caplog.at_level("WARNING", logger="src.plugins.hooks"):
        events.emit_async("document.imported", {"document_id": "d1"})
        events.emit_async("document.imported", {"document_id": "d2"})
    assert hooks.stats()["dropped_backlog"] == 1
    assert any("执行槽已满" in record.message for record in caplog.records)
    assert hooks.wait_pending(5.0)


# ---------------------------------------------------------------- 权限门 / 停用


def test_api_on_event_requires_events_permission():
    from src.core.errors import AppError

    no_perm = PluginAPI("no-perm", permissions=[])
    with pytest.raises(AppError) as exc:
        no_perm.on_event("document.imported", lambda payload: None)
    assert exc.value.status_code == 403

    with_perm = PluginAPI("with-perm", permissions=[events.EVENTS_PERMISSION])
    with pytest.raises(AppError) as exc:
        with_perm.on_event("no.such.event", lambda payload: None)
    assert exc.value.code == "PLUGIN_EVENT_INVALID"


def test_unpermitted_or_unloaded_plugin_never_receives(bus, monkeypatch):
    received: list[str] = []
    no_perm_api = PluginAPI("no-perm", permissions=[])
    monkeypatch.setitem(plugin_registry._apis, "no-perm", no_perm_api)

    hooks.register_event("document.imported", "no-perm", lambda p: received.append("no-perm"))
    hooks.register_event("document.imported", "ghost", lambda p: received.append("ghost"))
    events.emit_async("document.imported", {"document_id": "d1"})
    assert hooks.wait_pending(5.0)
    assert received == []
    assert events.stats()["accepted"] == 1  # 事件本身有效，只是没有合格监听者


def test_disabled_plugin_stops_receiving(bus, monkeypatch):
    api = PluginAPI("evt-plugin", permissions=[events.EVENTS_PERMISSION])
    monkeypatch.setitem(plugin_registry._apis, "evt-plugin", api)
    received: list[str] = []
    hooks.register_event(
        "document.imported", "evt-plugin", lambda p: received.append(p["document_id"])
    )

    events.emit_async("document.imported", {"document_id": "d1"})
    assert hooks.wait_pending(5.0)
    assert received == ["d1"]

    # 停用 = reload 把插件从 _apis 摘掉
    monkeypatch.delitem(plugin_registry._apis, "evt-plugin")
    events.emit_async("document.imported", {"document_id": "d2"})
    assert hooks.wait_pending(5.0)
    assert received == ["d1"], "停用后不能再收到事件"
    assert hooks.stats()["dropped_by_filter"] >= 1


def test_reload_does_not_duplicate_listeners(plugin, bus):
    """reload = unregister_plugin + 重新 register；监听表里只应有一条，事件只收一次。"""
    api = plugin
    calls: list[str] = []

    @api.on_event("document.imported")
    def on_doc(payload):
        calls.append(payload["document_id"])

    # 模拟 reload：先清后重注册（registry.reload / _load_external 的真实顺序）
    hooks.unregister_plugin("evt-plugin")
    assert hooks.event_handlers_for("document.imported") == []

    @api.on_event("document.imported")
    def on_doc_again(payload):
        calls.append(payload["document_id"])

    assert len(hooks.event_handlers_for("document.imported")) == 1
    events.emit_async("document.imported", {"document_id": "d1"})
    assert hooks.wait_pending(5.0)
    assert calls == ["d1"]


def test_business_events_are_separate_from_legacy_hook_bus(plugin, bus):
    """``api.on``（同步可改写 hook）不会收到 ``api.on_event`` 的业务事件。"""
    legacy: list[dict] = []
    business: list[dict] = []
    hooks.register("document.imported", "evt-plugin", lambda p: legacy.append(dict(p)))
    hooks.register_event("document.imported", "evt-plugin", lambda p: business.append(dict(p)))

    events.emit_async("document.imported", {"document_id": "d1"})
    assert hooks.wait_pending(5.0)
    assert business and business[0]["document_id"] == "d1"
    assert legacy == [], "业务事件不应走 api.on 的 hook 总线"


def test_status_exposes_event_contract(bus, plugin):
    """设置页/排障接口能看到支持的事件、schema 版本、监听与计数。"""
    _register("document.imported", [])
    status = plugin_registry.status()
    event_status = status["events"]
    assert event_status["supported"] == list(events.EVENT_NAMES)
    assert event_status["schema_version"] == events.SCHEMA_VERSION == 1
    assert event_status["listeners"]["document.imported"] == ["evt-plugin@100"]
    # events 校验计数 + hooks 投递/超时/熔断计数都要可观测（F10-20）
    expected_stats = {
        "accepted",
        "dropped_unknown",
        "dropped_invalid",
        "dropped_too_large",
        "queued",
        "dropped_no_handlers",
        "dropped_by_filter",
        "dropped_backlog",
        "skipped_unhealthy",
        "failed",
        "timed_out",
    }
    assert set(event_status["stats"]) == expected_stats
    assert isinstance(event_status["unhealthy"], dict)
    assert isinstance(status["lifecycle_hooks"], dict)


def test_describe_schema_contract():
    rows = {item["event"]: item for item in events.describe()}
    assert set(rows) == set(events.EVENT_NAMES)
    assert rows["document.imported"]["fields"]["document_id"] == {
        "type": "str",
        "required": True,
    }
    assert rows["answer.graded"]["fields"]["status"]["required"] is True
    assert rows["task.completed"]["fields"]["title"]["required"] is False


# ---------------------------------------------------------------- 真实发射点
#
# events.emit_async 本身测完还不够：要锁住「业务代码真的在正确时机发了事件」，
# 否则事件总线再完美，插件也永远收不到。


def test_document_imported_trigger(plugin, bus):
    from src.services.kb import _emit_document_imported

    received: list[dict] = []
    hooks.register_event("document.imported", "evt-plugin", lambda p: received.append(p))
    doc = SimpleNamespace(
        id="doc-x",
        display_name="讲义.pdf",
        file_type="pdf",
        pdf_page_count=2,
        is_scanned_pdf=False,
    )

    _emit_document_imported(doc, text_len=123)
    assert hooks.wait_pending(5.0)

    payload = received[0]
    assert payload["event"] == "document.imported"
    assert payload["document_id"] == "doc-x"
    assert payload["file_name"] == "讲义.pdf"
    assert payload["file_type"] == "pdf"
    assert payload["page_count"] == 2
    assert payload["text_len"] == 123
    assert payload["is_scanned"] is False
    assert payload["reparsed"] is False

    # 重新解析走同一入口，用 reparsed=True 区分
    _emit_document_imported(doc, text_len=123, reparsed=True)
    assert hooks.wait_pending(5.0)
    assert received[1]["reparsed"] is True


def test_legacy_document_parsed_does_not_emit_business_event(plugin, bus, monkeypatch):
    """``document.parsed`` 是 legacy hook，不再由它顺带发业务事件（换统一完成点）。"""
    from src.services.kb import _emit_document_parsed

    received: list[dict] = []
    hooks.register_event("document.imported", "evt-plugin", lambda p: received.append(p))
    doc = SimpleNamespace(
        id="doc-y",
        display_name="a.txt",
        file_type="txt",
        pdf_page_count=None,
        is_scanned_pdf=False,
    )
    monkeypatch.setattr("src.services.kb.storage.list_pages", lambda _id: [])
    monkeypatch.setattr("src.services.kb.storage.read_parsed", lambda _id: "text")
    _emit_document_parsed(doc, text_len=4)
    assert hooks.wait_pending(5.0)
    assert received == []


def test_task_completed_trigger(plugin, bus):
    from src.services.task import _emit_task_completed

    received: list[dict] = []
    hooks.register_event("task.completed", "evt-plugin", lambda p: received.append(p))
    task = SimpleNamespace(
        id="task-9",
        title="刷题",
        kind="quiz",
        goal_id="goal-1",
        completed_at=None,
    )
    from src.services.task import _now

    task.completed_at = _now()
    _emit_task_completed(task)
    assert hooks.wait_pending(5.0)

    payload = received[0]
    assert payload["event"] == "task.completed"
    assert payload["task_id"] == "task-9"
    assert payload["title"] == "刷题"
    assert payload["kind"] == "quiz"
    assert payload["goal_id"] == "goal-1"
    assert payload["completed_at"]


def test_task_completed_emits_after_commit(db, plugin, bus, monkeypatch):
    """commit 之后才发（F10-7）：handler 看到库里已是 completed；并发只发一次。"""
    import json as _json

    from src.models.goal import DailyTask
    from src.services import task as task_service

    task = DailyTask(
        id="task-cas-1",
        user_id=1,
        for_date=task_service._today(),
        title="学一章",
        description="",
        kind="learn",
        checker="tina_verify",
        payload_json=_json.dumps({"document_id": "doc_test", "chapter_ids": ["c1"]}),
        fingerprint="fp-cas-1",
        status="pending",
    )
    db.add(task)
    db.commit()

    received: list[dict] = []
    hooks.register_event(
        "task.completed", "evt-plugin", lambda p: received.append(dict(p))
    )
    # 让 evaluate 命中：直接 mock 证据
    monkeypatch.setattr(task_service, "_evidence_for", lambda _db, _t: {"by": "test"})
    monkeypatch.setattr(task_service, "needs_refill", lambda _db: False)
    newly = task_service.evaluate(db)
    assert [item["id"] for item in newly] == ["task-cas-1"]
    assert hooks.wait_pending(5.0)
    assert received and received[0]["task_id"] == "task-cas-1"
    # 事件发出时（handler 执行时）库里已经提交为 completed
    assert db.get(DailyTask, "task-cas-1").status == "completed"

    # 并发/重复 evaluate 不应重复发（CAS 只成功一次）
    task_service.evaluate(db)
    assert hooks.wait_pending(5.0)
    assert len(received) == 1


def test_task_completed_not_emitted_when_commit_fails(db, plugin, bus, monkeypatch):
    from src.models.goal import DailyTask
    from src.services import task as task_service

    task = DailyTask(
        id="task-fail-commit",
        user_id=1,
        for_date=task_service._today(),
        title="x",
        description="",
        kind="learn",
        checker="tina_verify",
        payload_json="{}",
        fingerprint="fp-fail",
        status="pending",
    )
    db.add(task)
    db.commit()

    received: list[dict] = []
    hooks.register_event("task.completed", "evt-plugin", lambda p: received.append(p))
    monkeypatch.setattr(task_service, "_evidence_for", lambda _db, _t: {"by": "test"})
    monkeypatch.setattr(task_service, "needs_refill", lambda _db: False)

    def boom():
        raise RuntimeError("db busy")

    monkeypatch.setattr(db, "commit", boom)
    with pytest.raises(RuntimeError):
        task_service.evaluate(db)
    assert hooks.wait_pending(2.0)
    assert received == []


def test_question_presented_only_on_real_presentation(db, plugin, bus):
    """``GET /active-sessions`` / 轮询 / 交卷序列化都不发；创建/前进各一条（F10-3）。"""
    from src.models import GlobalQuestion
    from src.services.quiz import quiz_service

    db.add(
        GlobalQuestion(
            id="q_test_2",
            content_hash="hash-q-test-2",
            stem="2+2=?",
            question_type="fill_blank",
            answer="4",
        )
    )
    db.commit()

    received: list[dict] = []
    hooks.register_event("question.presented", "evt-plugin", lambda p: received.append(p))

    session = quiz_service.create_session(
        db,
        document_id="doc_test",
        question_ids=["q_test_1", "q_test_2"],
        title="t",
    )
    assert hooks.wait_pending(5.0)
    assert [(p["question_id"], p["trigger"]) for p in received] == [
        ("q_test_1", "session_open")
    ]

    # 序列化函数（续刷列表 / GET 会话 / 交卷）不产生事件
    quiz_service._session_out(db, session)
    quiz_service.list_unfinished_sessions(db)
    assert hooks.wait_pending(5.0)
    assert len(received) == 1

    # 同一 (session, question) 去重：重复打开/重复取进度不刷屏
    quiz_service.emit_question_presented(db, session, trigger="session_open")
    quiz_service.set_progress(db, session, 0)
    assert hooks.wait_pending(5.0)
    assert len(received) == 1

    # progress 前进到第二题 → 一条 progress_advance
    quiz_service.set_progress(db, session, 1)
    assert hooks.wait_pending(5.0)
    assert [(p["question_id"], p["trigger"]) for p in received[1:]] == [
        ("q_test_2", "progress_advance")
    ]

    # 再次取同一进度不重复
    quiz_service.set_progress(db, session, 1)
    assert hooks.wait_pending(5.0)
    assert len(received) == 2


def test_question_presented_not_emitted_from_plan_serialization(db, plugin, bus):
    from src.services.study_plan import study_plan_service

    received: list[dict] = []
    hooks.register_event("question.presented", "evt-plugin", lambda p: received.append(p))

    item = study_plan_service._question_payload(db, "q_test_1", None)
    assert item is not None
    assert hooks.wait_pending(5.0)
    assert received == [], "_question_payload / plan_out 序列化不应发 presented"

    plan = SimpleNamespace(id="plan-n5", document_id="doc_test")
    payload = {"next_question": {"question_id": "q_test_1", "question_type": "fill_blank"}}
    study_plan_service._emit_plan_question_presented(
        plan, payload, trigger="plan_level"
    )
    assert hooks.wait_pending(5.0)
    assert received[0]["event"] == "question.presented"
    assert received[0]["question_id"] == "q_test_1"
    assert received[0]["source"] == "study_plan"
    assert received[0]["trigger"] == "plan_level"

    # N-5：同一 (plan, question) 重复 remembered/reset_level/answer 不重复发
    study_plan_service._emit_plan_question_presented(
        plan, payload, trigger="plan_level"
    )
    assert hooks.wait_pending(5.0)
    assert len(received) == 1

    # 换一道题才发
    study_plan_service._emit_plan_question_presented(
        plan,
        {"next_question": {"question_id": "q_test_2", "question_type": "fill_blank"}},
        trigger="plan_level",
    )
    assert hooks.wait_pending(5.0)
    assert [item["question_id"] for item in received] == ["q_test_1", "q_test_2"]


def test_answer_graded_trigger_from_submit_endpoint(db, plugin, bus, monkeypatch):
    """即时作答接口（api/quiz.submit_answer）真的会发 answer.graded（预览字段）。"""
    from src.api import quiz as quiz_api
    from src.services.quiz import quiz_service

    received: list[dict] = []
    hooks.register_event("answer.graded", "evt-plugin", lambda p: received.append(p))

    monkeypatch.setattr(quiz_service, "get_session", lambda _db, sid: SimpleNamespace(id=sid))

    async def fake_submit(*args, **kwargs):
        return {"question_id": "q_test_1", "status": "correct", "correct_answer": "2"}

    monkeypatch.setattr(quiz_service, "submit_answer", fake_submit)
    monkeypatch.setattr("src.services.task.evaluate", lambda _db: [])

    body = SimpleNamespace(
        question_id="q_test_1",
        user_answer="2",
        status=None,
        time_spent_seconds=1,
        request_ai_grade=False,
        attachments=None,
        defer_grade=False,
    )
    asyncio.run(quiz_api.submit_answer("sess-1", body, db))
    assert hooks.wait_pending(5.0)

    payload = received[0]
    assert payload["event"] == "answer.graded"
    assert payload["question_id"] == "q_test_1"
    assert payload["status"] == "correct"
    # 隐私：只给预览 + 长度，不给全文
    assert payload["correct_answer_preview"] == "2"
    assert payload["correct_answer_len"] == 1
    assert payload["user_answer_preview"] == "2"
    assert payload["user_answer_len"] == 1
    assert "user_answer" not in payload and "correct_answer" not in payload
    assert payload["session_id"] == "sess-1"


# ---------------------------------------------------------------- 隔离 / 资源边界


def test_payload_isolated_between_handlers(plugin, bus):
    """A 插件改写 payload 不能污染 B（F10-6）。"""
    seen_b: list[dict] = []

    def tamper(payload):
        payload["status"] = "TAMPERED"
        payload.pop("question_id", None)

    hooks.register_event("answer.graded", "evt-plugin", tamper, priority=1)
    hooks.register_event(
        "answer.graded", "evt-plugin", lambda p: seen_b.append(dict(p)), priority=2
    )
    events.emit_async("answer.graded", {"question_id": "q1", "status": "correct"})
    assert hooks.wait_pending(5.0)
    assert seen_b[0]["status"] == "correct"
    assert seen_b[0]["question_id"] == "q1"


def test_slow_plugin_does_not_starve_others(plugin, bus):
    """慢插件占住自己的批次，另一个插件的事件照样立刻处理（不再共享 2-worker 池）。"""
    slow_done = threading.Event()
    fast_seen: list[str] = []

    def slow(payload):
        slow_done.wait(3.0)

    hooks.register_event("document.imported", "evt-plugin", slow)
    hooks.register_event(
        "answer.graded", "evt-plugin", lambda p: fast_seen.append(p["question_id"])
    )
    events.emit_async("document.imported", {"document_id": "d1"})
    started = time.monotonic()
    events.emit_async("answer.graded", {"question_id": "q-fast", "status": "correct"})
    while not fast_seen and time.monotonic() - started < 1.0:
        time.sleep(0.01)
    assert fast_seen == ["q-fast"], "慢插件把其它插件的事件饿死了"
    slow_done.set()
    assert hooks.wait_pending(5.0)


def test_listener_count_cap(plugin, bus):
    """单插件事件监听数量有上限（F10-8）。"""
    from src.plugins.api import PluginAPI

    api = PluginAPI("cap-plugin", permissions=[events.EVENTS_PERMISSION])
    for index in range(hooks.MAX_EVENT_LISTENERS_PER_PLUGIN):
        assert hooks.register_event(
            "document.imported", "cap-plugin", lambda p, i=index: None
        ) is True
    assert hooks.register_event(
        "document.imported", "cap-plugin", lambda p: None
    ) is False
    with pytest.raises(Exception) as exc:
        api.on_event("document.imported", lambda p: None)
    assert "上限" in str(exc.value) or "LIMIT" in str(exc.value)


def test_lifecycle_hook_count_cap_and_budget(bus, monkeypatch):
    """生命周期钩子数量有上限、总预算有界（F10-8）。"""
    from src.plugins.api import PluginAPI

    api = PluginAPI("cap-life", permissions=[])
    for index in range(hooks.MAX_LIFECYCLE_HOOKS_PER_PLUGIN):
        assert hooks.register_lifecycle(
            "cap-life", "uninstall", lambda ctx, i=index: None
        ) is True
    assert hooks.register_lifecycle("cap-life", "uninstall", lambda ctx: None) is False
    with pytest.raises(Exception) as exc:
        api.on_uninstall(lambda ctx: None)
    assert "上限" in str(exc.value) or "LIMIT" in str(exc.value)

    # 总预算耗尽：剩余钩子标记 skipped，报告不谎报 ok
    hooks.clear()
    for index in range(4):
        hooks.register_lifecycle(
            "budget", "uninstall", lambda ctx, i=index: time.sleep(0.08)
        )
    report = hooks.run_lifecycle("budget", "uninstall", timeout=1.0, budget=0.1)
    assert report["budget_exhausted"] is True
    assert report["ok"] is False
    assert report["skipped_hooks"] >= 1
    assert any(item["status"] == "skipped" for item in report["results"])


def test_hanging_handlers_trigger_circuit_breaker(plugin, bus, monkeypatch):
    """连续超时 → 熔断跳过（F10-8）：不再无限占用执行槽。"""
    monkeypatch.setattr(hooks, "EVENT_HANDLER_TIMEOUT", 0.05)
    monkeypatch.setattr(hooks, "UNHEALTHY_COOLDOWN", 30.0)
    calls: list[str] = []

    def hang(payload):
        time.sleep(0.2)

    hooks.register_event("document.imported", "evt-plugin", hang)
    for _ in range(hooks.MAX_CONSECUTIVE_TIMEOUTS):
        events.emit_async("document.imported", {"document_id": "d"})
    assert hooks.wait_pending(5.0)
    assert "evt-plugin" in hooks.unhealthy_plugins()
    assert hooks.is_unhealthy("evt-plugin") is True

    hooks.register_event("document.imported", "evt-plugin", lambda p: calls.append("late"))
    events.emit_async("document.imported", {"document_id": "d"})
    assert hooks.wait_pending(5.0)
    assert calls == [], "熔断期内不应再执行该插件的 handler"
    assert hooks.stats()["skipped_unhealthy"] >= 1

    hooks.reset_health()
    events.emit_async("document.imported", {"document_id": "d"})
    assert hooks.wait_pending(5.0)
    assert calls == ["late"], "冷却/重置后应恢复"


# ---------------------------------------------------------------- document.imported 覆盖面/时序


def _document_status(document_id: str):
    """用独立 Session 读文档状态（模拟异步 handler 另开连接的视角）。"""
    from src.core.database import SessionLocal
    from src.models import Document

    session = SessionLocal()
    try:
        doc = session.get(Document, document_id)
        return doc.indexing_status if doc else None
    finally:
        session.close()


def test_document_imported_covers_sync_upload_types(db, plugin, bus):
    """md/txt 等同步上传也要发 document.imported，且事件在 completed commit 之后（F10-9）。"""
    from src.services.kb import kb_service

    seen: list[tuple[str, str | None]] = []
    hooks.register_event(
        "document.imported",
        "evt-plugin",
        lambda p: (seen.append((p["document_id"], _document_status(p["document_id"])))),
    )

    md_doc = kb_service.ingest_upload(
        db, filename="笔记.md", content="# 标题\n\n正文内容。".encode(), async_parse=False
    )
    txt_doc = kb_service.ingest_upload(
        db, filename="笔记.txt", content=b"plain text content", async_parse=False
    )
    assert hooks.wait_pending(5.0)

    ids = [item[0] for item in seen]
    assert md_doc.id in ids and txt_doc.id in ids, "同步上传类型漏发 document.imported"
    # handler 执行时文档已经 completed（不是 processing）
    for document_id, status in seen:
        assert status == "completed", (document_id, status)


def test_ingest_md_text_emits_after_completed(db, plugin, bus):
    """解析工坊 ingest_md_text 不再在分段/commit 之前早发（F10-9）。"""
    from src.services.kb import kb_service

    seen: list[tuple[str, str | None]] = []
    hooks.register_event(
        "document.imported",
        "evt-plugin",
        lambda p: seen.append((p["document_id"], _document_status(p["document_id"]))),
    )
    doc = kb_service.ingest_md_text(
        db, filename="工坊导入.md", md_text="# 工坊\n\n内容。", images_map={}
    )
    assert hooks.wait_pending(5.0)
    assert seen and seen[-1][0] == doc.id
    assert seen[-1][1] == "completed"
    payloads = [p for p in seen if p[0] == doc.id]
    assert payloads, "解析工坊导入没有发 document.imported"


def test_reparse_marks_reparsed_flag(db, plugin, bus, monkeypatch):
    """重解析走同一事件但 reparsed=True（同一 document_id 可区分首导/重解析）。"""
    from src.services import kb as kb_module
    from src.services.kb import kb_service

    doc = kb_service.ingest_upload(
        db, filename="重解析.md", content=b"# old\n\nold body", async_parse=False
    )
    spawned: list[tuple] = []

    def fake_spawn(fn, *args):
        spawned.append((fn, args))

    monkeypatch.setattr(kb_module, "_spawn_background", fake_spawn)
    kb_service.reparse_document(db, doc.id)
    assert spawned, "reparse 没有调度后台解析"
    _fn, args = spawned[-1]
    assert args[-1] is True, "reparse 必须把 reparsed=True 传给后台解析"

    # 直接验证 emitter 用 reparsed 字段
    seen: list[dict] = []
    hooks.register_event("document.imported", "evt-plugin", lambda p: seen.append(dict(p)))
    kb_module._emit_document_imported(doc, text_len=5, reparsed=True)
    assert hooks.wait_pending(5.0)
    assert seen[-1]["reparsed"] is True


# ---------------------------------------------------------------- commit 之后才发（F10-7）


def _pending_grade_session(db):
    from src.models import QuizAnswer, QuizSessionQuestion
    from src.services.quiz import quiz_service

    session = quiz_service.create_session(
        db, document_id="doc_test", question_ids=["q_test_1"], title="结算"
    )
    assert (
        db.query(QuizSessionQuestion)
        .filter(QuizSessionQuestion.session_id == session.id)
        .count()
        == 1
    )
    db.add(
        QuizAnswer(
            session_id=session.id,
            question_id="q_test_1",
            user_answer="2",
            status="pending",
        )
    )
    db.commit()
    return session


def test_grade_all_emits_after_commit(db, plugin, bus, monkeypatch):
    """统一结算：answer.graded 只在 commit 成功之后发（F10-7）。"""
    from src.models import QuizAnswer
    from src.services.quiz import quiz_service

    session = _pending_grade_session(db)
    received: list[dict] = []
    hooks.register_event("answer.graded", "evt-plugin", lambda p: received.append(dict(p)))

    async def fake_grade(question, user_answer, status_hint=None, **kwargs):
        return "correct", "string", "match", None

    monkeypatch.setattr(quiz_service, "grade_answer", fake_grade)
    asyncio.run(quiz_service.grade_all(db, session))
    assert hooks.wait_pending(5.0)
    assert received and received[0]["question_id"] == "q_test_1"
    stored = db.query(QuizAnswer).filter_by(session_id=session.id).first()
    assert stored.status == "correct", "事件发出时答案必须已提交"


def test_grade_all_failure_emits_nothing(db, plugin, bus, monkeypatch):
    """结算中途失败（commit 前）：不得留下幽灵 answer.graded（F10-7）。"""
    from src.services.quiz import quiz_service

    session = _pending_grade_session(db)
    received: list[dict] = []
    hooks.register_event("answer.graded", "evt-plugin", lambda p: received.append(dict(p)))

    async def fake_grade(question, user_answer, status_hint=None, **kwargs):
        return "correct", "string", "match", None

    def boom(*args, **kwargs):
        raise RuntimeError("commit failed")

    monkeypatch.setattr(quiz_service, "grade_answer", fake_grade)
    monkeypatch.setattr(quiz_service, "update_ref_stats", lambda *a, **k: None)
    monkeypatch.setattr(db, "commit", boom)
    with pytest.raises(RuntimeError):
        asyncio.run(quiz_service.grade_all(db, session))
    assert hooks.wait_pending(2.0)
    assert received == []


def test_grade_all_partial_failure_keeps_committed_question_event(db, plugin, bus, monkeypatch):
    """N-1：第 2 题判题失败时，第 1 题已落库的事件必须已经发出；重试不重复发。"""
    from src.models import GlobalQuestion, QuizAnswer
    from src.services.quiz import quiz_service

    db.add(
        GlobalQuestion(
            id="q_grade_2",
            content_hash="hash-grade-2",
            stem="2+2=?",
            question_type="fill_blank",
            answer="4",
        )
    )
    db.commit()
    session = quiz_service.create_session(
        db,
        document_id="doc_test",
        question_ids=["q_test_1", "q_grade_2"],
        title="部分失败",
    )
    for qid, user_answer in (("q_test_1", "2"), ("q_grade_2", "4")):
        db.add(
            QuizAnswer(
                session_id=session.id,
                question_id=qid,
                user_answer=user_answer,
                status="pending",
            )
        )
    db.commit()

    received: list[dict] = []
    hooks.register_event("answer.graded", "evt-plugin", lambda p: received.append(dict(p)))
    calls: list[str] = []

    async def flaky_grade(question, user_answer, status_hint=None, **kwargs):
        calls.append(question.id)
        if len(calls) == 2:
            raise RuntimeError("第 2 题判题失败")
        return "correct", "string", "match", None

    monkeypatch.setattr(quiz_service, "grade_answer", flaky_grade)
    with pytest.raises(RuntimeError):
        asyncio.run(quiz_service.grade_all(db, session))
    assert hooks.wait_pending(5.0)

    # 第 1 题已 commit 且事件已发出；第 2 题仍 pending
    first_qid, second_qid = calls[0], calls[1]
    assert [item["question_id"] for item in received] == [first_qid]
    db.rollback()
    first_answer = db.query(QuizAnswer).filter_by(session_id=session.id, question_id=first_qid).first()
    second_answer = db.query(QuizAnswer).filter_by(session_id=session.id, question_id=second_qid).first()
    assert first_answer.status == "correct"
    assert second_answer.status == "pending"

    # 重试：只判第 2 题 → 只补一条事件，第 1 题不重复
    async def ok_grade(question, user_answer, status_hint=None, **kwargs):
        return "correct", "string", "match", None

    monkeypatch.setattr(quiz_service, "grade_answer", ok_grade)
    result = asyncio.run(quiz_service.grade_all(db, session))
    assert hooks.wait_pending(5.0)
    assert result["graded"] == 1
    assert [item["question_id"] for item in received] == [first_qid, second_qid]
