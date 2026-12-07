"""英语生词本官方 reference 插件：加载、懒播种、工具、每日学习闭环、复习会话、
词表管理、路由（HTTP 层）、页面、技能、提示词、生命周期、事件、全量统计、时区日界、
真实账号隔离。

覆盖第四轮对抗审计（``docs/review-english-learning-adversarial.md``）的修复点：

- **P1-1**：会话 ``asked`` 跨 UTC 日自动清空、单轮结束自动开新一轮（跳过/未评分
  的词会重新出现）、``done`` 时也把日界重置写回、页面按钮带 reset 语义。
- **P1-2**：「今日新学 / 每日新词额度」以卡片 ``introduced_at`` 为单一事实来源，
  stats 的 ``new_remaining`` 与 session 的 ``remaining_new`` 同账（已介绍未复习也计入）。
- **P1-3**：``mastered`` 是毕业态（due/session 不再自动包含）；提供
  ``english_wordbook_reopen`` 显式重学入口，文档口径同步。
- **P2-1**：hash + 旧 key 双记录在读路径去重、写路径迁移/清理、remove 删干净。
- **P2-2/P2-3/P2-4**：UTC 日界、设备级 goal、懒播种标记放 ``api.data`` 的语义与测试。
- **P3**：单轮取词上限不重复、会话坏数据不崩、工具非 AppError 兜底、``new_pending``
  文案、未登录文案、``limit`` 负数、UTC ISO 标注等。

登录态夹具：``user`` 真正切到临时账号库（``switch_user``，用例结束切回匿名）；
数据库用 conftest 的临时 SQLite，不碰真实 data/zhishi.db。
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session as OrmSession

from src.core import user_context
from src.core.config import config
from src.core.database import SessionLocal, default_engine, switch_user
from src.core.user_context import account_key_for_email
from src.models.plugin import PluginData
from src.plugins import data_store, events, hooks, log_buffer
from src.plugins.api import _PluginDataAPI
from src.plugins.builtin import BUILTIN_PLUGINS
from src.plugins.pages import (
    count_dynamic_nodes,
    count_host_nodes,
    dynamic_source_entries,
    layout_uses_host,
)
from src.plugins.registry import plugin_registry

# 官方插件已从 builtin 迁到 backend/official_plugins（预装成外部插件，可停用/可市场
# 升级）；静态导入走 ``official_plugins`` 包（backend 在 sys.path 上），与动态加载的
# ``zhishi_plugin_english_wordbook`` 是同一份代码。
from official_plugins import english_wordbook
from official_plugins.english_wordbook import PROMPT_RULE, store

PLUGIN_ID = "english_wordbook"
NAMESPACE = "words"
SESSION_NAMESPACE = store.SESSION_NAMESPACE
TOOL_NAMES = [
    "english_wordbook_add",
    "english_wordbook_due",
    "english_wordbook_review",
    "english_wordbook_stats",
    "english_wordbook_session",
    "english_wordbook_remove",
    "english_wordbook_list",
    "english_wordbook_goal",
    "english_wordbook_reopen",
]
SKILL_NAMES = ["单词讲解", "背单词"]
PAGES = {"wordbook": "生词本", "review": "背单词"}


# ---------------------------------------------------------------- fixtures


@pytest.fixture(scope="module")
def loaded():
    """加载预装官方插件（module 级，避免每个用例都 reload 全局 registry）。

    生词本现在是 ``backend/official_plugins/english_wordbook``：首次加载时由
    ``external.preinstall_official_plugins()`` 预装到 ``storage/plugins/``，再按
    外部插件加载（台账 official_source="server" → trust_basis="official"）。

    其它测试文件会 ``hooks.clear()`` 做隔离（不 reload），所以这里发现钩子被清掉
    就主动 reload 一次；之后本模块内的用例复用同一份 api。

    还会检查 ``trust_basis``：别的测试会 monkeypatch ``external.trust_of`` 再 reload
    （例如 C6 信任门用例），那之后 english_wordbook 可能被加载成 verified 并留在
    registry 里；生产环境不会出现（预装台账就是 official），测试里必须 reload 回真实
    台账状态，否则「官方信任」断言会看到上一个测试的残留。
    """
    plugin_registry.status()
    api = plugin_registry._apis.get(PLUGIN_ID)
    hooks_ready = "install" in hooks.lifecycle_events_for(PLUGIN_ID)
    official_ready = api is not None and api.trust_basis == "official"
    if api is None or api.closed or not hooks_ready or not official_ready:
        plugin_registry.reload()
        api = plugin_registry._apis.get(PLUGIN_ID)
    assert api is not None, "预装官方插件 english_wordbook 未加载"
    # 关键：把本模块的 ``store`` 重绑到**真实加载的动态模块**（zhishi_plugin_*），
    # 否则静态导入的副本与插件实际执行的模块是两个对象，monkeypatch 不生效。
    global store
    runtime_store = _runtime_store()
    if runtime_store is not None and runtime_store is not store:
        store = runtime_store
    return api


@pytest.fixture(autouse=True)
def _clean_plugin_log():
    log_buffer.clear(PLUGIN_ID)
    yield


@pytest.fixture()
def user(db):
    """真实登录态：切到唯一账号库（不是 monkeypatch ``current_user_key``）。

    依赖 ``db`` 保证匿名库的表先建好/清空；用例结束后切回匿名库。
    """
    key = account_key_for_email(f"wb-{uuid.uuid4().hex[:10]}@example.com")
    switch_user(key, persist=False)
    try:
        yield key
    finally:
        switch_user(None, persist=False)


@pytest.fixture()
def anonymous():
    """显式匿名态（未登录），防止前一个用例/文件的残留。"""
    switch_user(None, persist=False)
    yield


@pytest.fixture()
def http_client(db):
    """真实 ``main.py`` app + 鉴权中间件 + 插件路由（HTTP 层测试用）。

    ``main`` import 时会 ``plugin_registry.mount_routes(app)``；如果插件在 import
    之后被 reload 过，路由 handler 会指向旧 api，所以这里重新 ``_sync_routes()``
    挂到同一个 app 的原始插入位置（插件路由必须在 SPA 兜底之前）。
    """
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


def _tool(api, short_name: str):
    return api.tools.get_tool(f"{PLUGIN_ID}_{short_name}")


def _route(api, path: str):
    return {item[0]: item[1] for item in api.routes}[path]


def _messages() -> list[str]:
    return [row["message"] for row in log_buffer.get(PLUGIN_ID)]


def _due_minutes(card: dict) -> float:
    due_at = datetime.fromisoformat(str(card["due_at"]))
    return (due_at - datetime.now(timezone.utc)).total_seconds() / 60


def _card(loaded, word: str):
    return loaded.data.get(NAMESPACE, store.record_id_for(word))


def _put(loaded, word: str, *, meaning: str = "释义", **fields) -> dict:
    """写/改一张卡（测试造分类状态用，不经过工具层）。"""
    key = store.record_id_for(word)
    card = loaded.data.get(NAMESPACE, key)
    if not isinstance(card, dict):
        card = store.build_card(word, meaning)
    card.update(fields)
    loaded.data.set(NAMESPACE, key, card)
    return card


def _make_due(loaded, word: str, *, minutes_ago: int = 60, reviews: int = 1, **fields) -> dict:
    """把词造成「学过、已到期」状态（状态 = due）。"""
    past = store.to_iso(datetime.now(timezone.utc) - timedelta(minutes=minutes_ago))
    base = {
        "reviews": reviews,
        "last_result": "hard",
        "easy_streak": 0,
        "due_at": past,
        "first_review_at": past,
        "last_review_at": past,
    }
    base.update(fields)
    return _put(loaded, word, **base)


def _make_mastered(loaded, word: str, **fields) -> dict:
    """把词造成「已掌握（毕业）」状态（reviews≥5 且连续 easy≥2）。"""
    past = store.to_iso(datetime.now(timezone.utc) - timedelta(minutes=60))
    base = {
        "reviews": 5,
        "last_result": "easy",
        "easy_streak": 2,
        "due_at": past,
        "first_review_at": past,
        "last_review_at": past,
    }
    base.update(fields)
    return _put(loaded, word, **base)


def _bulk_cards(count: int, *, prefix: str = "w") -> None:
    """直接批量写 N 张**已复习且到期**的卡（证明读路径能扫全量 + 分类正确）。"""
    now = datetime.now(timezone.utc)
    stamp = store.to_iso(now)
    rows = []
    for index in range(count):
        word = f"{prefix}{index:04d}"
        card = store.build_card(word, f"释义{index}", now=now, due_at=now)
        card.update(
            reviews=1,
            last_result="hard",
            easy_streak=0,
            first_review_at=stamp,
            last_review_at=stamp,
        )
        text = json.dumps(card, ensure_ascii=False, separators=(",", ":"))
        rows.append(
            PluginData(
                plugin_id=PLUGIN_ID,
                namespace=NAMESPACE,
                record_id=store.record_id_for(word),
                payload=text,
                size_bytes=len(text.encode("utf-8")),
                schema_version="",
                rev=1,
                updated_at=now,
                deleted=0,
            )
        )
    with SessionLocal() as session:
        session.add_all(rows)
        session.commit()


def _write_legacy_word(load, word: str, meaning: str = "旧释义", **fields) -> str:
    """手工造一条**旧版 record_id** 的记录（模拟升级前的数据）。"""
    legacy_key = store.legacy_record_id_for(word)
    assert legacy_key != store.record_id_for(word)
    card = store.build_card(word, meaning)
    card.update(fields)
    load.data.set(NAMESPACE, legacy_key, card)
    return legacy_key


def _seed_marker(loaded):
    """懒播种标记（api.data meta/seed，随账号同步）。"""
    return loaded.data.get(store.META_NAMESPACE, store.SEED_RECORD_ID)


def _mark_seed_done(loaded) -> None:
    """跳过懒播种（需要空词本/固定词本场景时用）。"""
    loaded.data.set(
        store.META_NAMESPACE,
        store.SEED_RECORD_ID,
        {"done": True, "seeded": 0, "reason": "test", "marked_at": store.to_iso(store.now_utc())},
    )


def _runtime_store():
    """真实被加载的 ``store`` 模块（外部插件动态加载成 ``zhishi_plugin_<id>.store``）。

    静态导入 ``official_plugins.english_wordbook.store`` 只用于纯函数/常量；插件注册的
    工具/路由引用的是**动态加载的模块**，所以任何 ``monkeypatch.setattr(store, ...)``
    都必须打在动态模块上，否则不会影响已注册的工具/路由（两份模块对象）。
    """
    import sys

    return sys.modules.get(f"zhishi_plugin_{PLUGIN_ID}.store")


def _freeze(monkeypatch, when: datetime) -> None:
    """固定 ``store.now_utc``（跨 UTC 日/到期时间测试用）。

    打在动态模块上：工具/路由里调用的是动态模块的 ``now_utc``。
    """
    target = _runtime_store() or store
    monkeypatch.setattr(target, "now_utc", lambda: when)


# ---------------------------------------------------------------- 加载 / 清单


def test_plugin_is_preinstalled_official_external(loaded):
    """生词本已从 builtin 迁到 official_plugins：官方身份不变，但走外部加载链路。"""
    assert PLUGIN_ID not in BUILTIN_PLUGINS
    assert loaded.plugin_id == PLUGIN_ID
    # P4-1：外部插件的 api.official 恒为 False（包内自声明不可信）；
    # 官方身份来自服务端预装台账 official_source="server" → trust_basis="official"。
    assert loaded.official is False
    assert loaded.trust_basis == "official"
    assert loaded.host_trusted is True
    assert loaded.ai_trusted is True
    item = next(
        row for row in plugin_registry.status()["external"] if row["plugin_id"] == PLUGIN_ID
    )
    assert item["official"] is True
    assert item["trust"] == "official"


def test_plugin_json_matches_metadata():
    from src.plugins import external

    source_dir = external.official_plugins_source_root() / PLUGIN_ID
    manifest_path = source_dir / "plugin.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["id"] == english_wordbook.PLUGIN["id"] == PLUGIN_ID
    assert manifest["official"] is True
    assert manifest["version"] == "0.1.1"
    assert {
        "plugin_data",
        "ui_page",
        "host_ui",
        "prompt",
        "skill",
        "events",
    } <= set(manifest["permissions"])
    # 静态导入的包与预装包源是同一份代码
    assert Path(english_wordbook.__file__).resolve().parent == source_dir.resolve()
    merged, err = external.read_manifest(source_dir)
    assert err is None, err
    assert merged["name"] == "英语生词本"
    assert merged["version"] == "0.1.1"
    assert english_wordbook.PLUGIN["default_enabled"] is True


def test_plugin_module_is_loaded_from_official_plugins_storage_copy():
    """真实加载的是预装到 ``storage/plugins`` 的那份代码（不是包源目录）。"""
    from src.plugins import external

    external.preinstall_official_plugins()
    assert external.plugin_dir(PLUGIN_ID).is_dir()
    manifest, err = external.read_manifest(external.plugin_dir(PLUGIN_ID))
    assert err is None, err
    assert manifest["id"] == PLUGIN_ID
    # 预装台账：服务端 official + source=preinstalled
    ledger_path = external.plugins_root() / external.TRUST_FILE
    record = json.loads(ledger_path.read_text(encoding="utf-8"))[PLUGIN_ID]
    assert record["official"] is True
    assert record["official_source"] == "server"
    assert record["source"] == "preinstalled"
    assert record["version"] == "0.1.1"
    assert external.is_preinstalled_official(PLUGIN_ID) is True


def test_registers_every_surface(loaded):
    from src.plugins import external

    manifest, _err = external.read_manifest(external.plugin_dir(PLUGIN_ID))
    # 外部插件只拿到清单声明的权限（内置插件才是 ALL_PERMISSIONS）
    assert loaded.permissions == sorted(manifest["permissions"])
    summary = loaded.summary()
    assert summary["routes"] == ["/words", "/stats"]
    assert summary["tools"] == TOOL_NAMES
    assert summary["pages"] == list(PAGES)
    assert summary["skills"] == SKILL_NAMES
    assert summary["prompt_fragments"] == [
        {"target": "chat", "slot": "system", "mode": "append"}
    ]
    assert summary["lifecycle"] == ["install", "uninstall"]
    assert summary["event_listeners"] == ["answer.graded"]


def test_official_status_exposes_pages_skills_and_trust(loaded):
    status = plugin_registry.status()
    item = next(row for row in status["external"] if row["plugin_id"] == PLUGIN_ID)
    assert item["enabled"] is True
    assert item["state"] == "ready"
    assert item["source"] == "external"
    assert item["official"] is True
    assert item["preinstalled"] is True
    assert item["trust"] == "official"
    assert item["host_ui"] is True
    assert item["pages"] == [
        {"name": "wordbook", "title": "生词本", "icon": "book"},
        {"name": "review", "title": "背单词", "icon": "repeat"},
    ]
    assert item["prompt_fragments"] == [
        {"target": "chat", "slot": "system", "mode": "append"}
    ]
    assert item["skills"] == [
        {"name": "单词讲解", "description": "用例句和词根把一个生词讲透，可顺手加入生词本", "icon": "book"},
        {"name": "背单词", "description": "用复习会话逐词提问，按你的回答更新下次复习时间", "icon": "repeat"},
    ]
    assert item["tools"] == TOOL_NAMES


# ---------------------------------------------------------------- 页面


def test_wordbook_page_has_split_host_stats_dynamic_list_and_buttons(loaded):
    entry = plugin_registry.page_entry(PLUGIN_ID, "wordbook")
    assert entry is not None
    assert entry["title"] == "生词本"
    assert entry["icon"] == "book"
    layout = entry["layout"]
    assert layout["type"] == "split"
    assert layout["left"]["type"] == "host"
    assert layout["left"]["component"] == "tina.chat"
    assert layout["left"]["props"]["compact"] is True
    assert layout_uses_host(layout) is True
    assert count_host_nodes(layout) == 1

    right = layout["right"]
    assert right["type"] == "grid"
    children = right["children"]
    types = [child["type"] for child in children]
    assert "heading" in types and "text" in types

    stats = [child for child in children if child["type"] == "stat"]
    assert len(stats) == 2
    assert stats[0]["value_path"] == "total"
    assert stats[0]["label"] == "总词数"
    assert stats[0]["source"] == {"route": "/stats", "method": "GET"}
    assert stats[1]["value_path"] == "due_today"
    assert stats[1]["label"] == "待复习"

    lists = [child for child in children if child["type"] == "list"]
    assert len(lists) == 1
    assert lists[0]["source"]["route"] == "/words"
    assert lists[0]["source"]["params"] == {"limit": "100"}
    assert lists[0]["source"]["items_path"] == "words"
    assert lists[0]["source"]["total_path"] == "total"
    assert lists[0]["item"] == {
        "title": "word",
        "subtitle": "meaning",
        "badge": "phonetic",
        "dict": True,
    }

    buttons = [child for child in children if child["type"] == "button"]
    assert len(buttons) == 2
    actions = [button["action"] for button in buttons]
    assert {
        "type": "host",
        "component": "tina.chat",
        "method": "send",
        "args": {"text": "考考我今天该复习的单词", "context": {"from": "wordbook"}},
    } in actions
    assert any(
        action["args"]["text"] == "帮我添加一个单词"
        and action["args"]["context"] == {"from": "wordbook"}
        for action in actions
    )
    links = [child for child in children if child["type"] == "link"]
    assert any(link["href"] == "/plugins/english_wordbook/page/review" for link in links)
    assert plugin_registry.host_ui_allowed(PLUGIN_ID, "wordbook") is True
    copy = "\n".join(
        child["text"] for child in children if child["type"] == "text"
    )
    assert "UTC" in copy and "english_wordbook_reopen" in copy


def test_review_page_is_focus_page_with_due_list(loaded):
    entry = plugin_registry.page_entry(PLUGIN_ID, "review")
    assert entry is not None
    assert entry["title"] == "背单词"
    assert entry["icon"] == "repeat"
    layout = entry["layout"]
    assert layout["type"] == "split"
    assert layout["left"]["type"] == "host"
    assert layout["left"]["props"]["context"] == {"from": "review"}
    assert count_host_nodes(layout) == 1

    children = layout["right"]["children"]
    stats = [child for child in children if child["type"] == "stat"]
    assert {stat["value_path"] for stat in stats} == {"new_today", "mastered_today"}
    assert all(stat["source"] == {"route": "/stats", "method": "GET"} for stat in stats)

    lists = [child for child in children if child["type"] == "list"]
    assert len(lists) == 1
    assert lists[0]["source"]["route"] == "/words"
    assert lists[0]["source"]["params"] == {"status": "due", "limit": "100"}
    assert lists[0]["source"]["items_path"] == "words"
    assert lists[0]["source"]["total_path"] == "total"
    assert lists[0]["item"] == {
        "title": "word",
        "subtitle": "meaning",
        "badge": "phonetic",
        "dict": True,
    }
    assert lists[0]["empty"]

    buttons = [child for child in children if child["type"] == "button"]
    assert len(buttons) == 2
    for button in buttons:
        action = button["action"]
        assert action["type"] == "host"
        assert action["component"] == "tina.chat"
        assert action["method"] == "send"
        assert action["args"].get("text")
        assert action["args"]["context"] == {"from": "review"}
    # P1-1：页面「开始背单词」路径自带 reset，不依赖模型记得新轮次
    assert any(
        "reset=true" in button["action"]["args"]["text"] for button in buttons
    )
    links = [child for child in children if child["type"] == "link"]
    assert any(link["href"] == "/plugins/english_wordbook/page/wordbook" for link in links)
    assert plugin_registry.host_ui_allowed(PLUGIN_ID, "review") is True
    copy = "\n".join(
        child["text"] for child in children if child["type"] == "text"
    )
    assert "UTC" in copy
    assert "错误提示" in copy
    assert "本设备" in copy
    assert "english_wordbook_reopen" in copy
    assert "默认最多介绍 5 个新词" in copy


def test_pages_respect_dynamic_component_and_host_caps(loaded):
    """每页最多 3 个动态组件 / 1 个 host；动态 source 必须指向本插件已注册路由。"""
    registered = {
        (path, str(method).upper())
        for path, _handler, methods in loaded.routes
        for method in methods
    }
    for page_name in PAGES:
        entry = plugin_registry.page_entry(PLUGIN_ID, page_name)
        layout = entry["layout"]
        assert count_dynamic_nodes(layout) <= 3, page_name
        assert count_host_nodes(layout) == 1, page_name
        assert layout_uses_host(layout) is True
        sources = dynamic_source_entries(layout)
        assert sources, page_name
        for source in sources:
            assert (source["route"], source["method"]) in registered
        for node in _walk(page_name, layout):
            if "source" in node and "params" in node["source"]:
                for key, value in node["source"]["params"].items():
                    assert isinstance(key, str) and isinstance(value, str)


def _walk(page_name: str, node):
    """测试辅助：遍历页面节点（只用于上面那个用例）。"""
    if isinstance(node, list):
        for item in node:
            yield from _walk(page_name, item)
        return
    if not isinstance(node, dict):
        return
    yield node
    for side in ("left", "right"):
        yield from _walk(page_name, node.get(side))
    yield from _walk(page_name, node.get("children"))


# ---------------------------------------------------------------- 技能 / 提示词


def test_skills_are_valid_and_reference_own_tools(loaded):
    assert [skill["name"] for skill in loaded.skills] == SKILL_NAMES
    by_name = {skill["name"]: skill for skill in loaded.skills}
    for skill in loaded.skills:
        assert skill["description"].strip()
        assert "\n" not in skill["description"]
        assert len(skill["name"]) <= 32
        assert len(skill["description"]) <= 80
    assert by_name["单词讲解"]["tools"] == ["english_wordbook_add"]
    assert by_name["背单词"]["tools"] == [
        "english_wordbook_session",
        "english_wordbook_review",
        "english_wordbook_list",
        "english_wordbook_stats",
        "english_wordbook_reopen",
    ]
    for skill in loaded.skills:
        for tool_name in skill["tools"]:
            assert tool_name in TOOL_NAMES
    assert "english_wordbook_add" in by_name["单词讲解"]["instruction"]
    session_instruction = by_name["背单词"]["instruction"]
    for tool_name in (
        "english_wordbook_session",
        "english_wordbook_review",
        "english_wordbook_list",
        "english_wordbook_stats",
        "english_wordbook_reopen",
    ):
        assert tool_name in session_instruction
    entries = [row for row in plugin_registry.skill_entries() if row["plugin_id"] == PLUGIN_ID]
    assert [row["name"] for row in entries] == SKILL_NAMES


def test_prompt_fragment_is_short_rule_in_chat_system(loaded):
    assert len(loaded.prompt_fragments) == 1
    fragment = loaded.prompt_fragments[0]
    assert (fragment["target"], fragment["slot"], fragment["mode"]) == (
        "chat",
        "system",
        "append",
    )
    text = fragment["text"]
    assert 0 < len(text) <= 200
    assert "english_wordbook_session" in text
    assert "不要编造" in text
    for seed in ("abandon", "benefit", "curious"):
        assert seed not in text
    entries = [
        row
        for row in plugin_registry.prompt_fragment_entries("chat")
        if row["plugin_id"] == PLUGIN_ID
    ]
    assert len(entries) == 1 and entries[0]["slot"] == "system"
    assert "english_wordbook" in plugin_registry.compose_chat_system_prompt("BASE")
    assert PROMPT_RULE == text


# ---------------------------------------------------------------- P1-1 懒播种（真实入口）


def test_session_entry_lazy_seeds_three_words_once(db, user, loaded):
    assert _seed_marker(loaded) is None
    text = _tool(loaded, "session")()  # 真实入口
    assert "下一个该学" in text
    marker = _seed_marker(loaded)
    assert marker["done"] is True and marker["seeded"] == 3
    rows = loaded.data.list(NAMESPACE, limit=100)
    assert {row["payload"]["word"] for row in rows} == {"abandon", "benefit", "curious"}
    assert any("已播种 3 个示例词" in message for message in _messages())

    # 再访问不重复播种
    assert "共 3 个词" in _tool(loaded, "stats")()
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 3


def test_stats_entry_lazy_seeds(db, user, loaded):
    text = _tool(loaded, "stats")()  # 空词本上的真实入口
    assert "共 3 个词：待复习 0 个，今日新学 0 个，已掌握 0 个" in text
    assert "每日目标 10 个" in text and "今天还可学 5 个新词" in text
    assert _seed_marker(loaded)["seeded"] == 3


def test_words_route_entry_lazy_seeds(db, user, loaded):
    listed = _route(loaded, "/words")(limit=10, cursor="")
    assert listed["ok"] is True
    assert listed["count"] == 3
    assert listed["total"] == 3
    words = {card["word"] for card in listed["words"]}
    assert words == {"abandon", "benefit", "curious"}
    assert _seed_marker(loaded)["seeded"] == 3


def test_lazy_seed_skips_when_words_exist(db, user, loaded):
    _tool(loaded, "add")(word="focus", meaning="专注")
    _tool(loaded, "stats")()
    marker = _seed_marker(loaded)
    assert marker["done"] is True and marker["seeded"] == 0
    assert marker["reason"] == "existing_words"
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 1


def test_lazy_seed_marker_prevents_reseed_after_clear(db, user, loaded):
    _tool(loaded, "stats")()  # 播种 3 个
    rows = loaded.data.list(NAMESPACE, limit=100)
    for row in rows:
        loaded.data.delete(NAMESPACE, row["record_id"])
    assert "共 0 个词" in _tool(loaded, "stats")()
    marker = _seed_marker(loaded)
    assert marker["seeded"] == 3  # 清空后也不复活示例词


def test_seed_marker_lives_in_synced_data(db, user, loaded):
    """P2-4：播种标记放 api.data（随账号/词本同步），不再放设备级 api.state。"""
    _tool(loaded, "stats")()
    marker = loaded.data.get(store.META_NAMESPACE, store.SEED_RECORD_ID)
    assert marker["done"] is True and marker["seeded"] == 3
    assert loaded.state.get("seed") is None
    # 设备级 state 丢失不影响幂等（标记随数据走）
    _tool(loaded, "stats")()
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 3


def test_new_device_before_sync_may_seed_samples_known_boundary(db, user, loaded):
    """P2-4 已知边界：新设备在首次同步到达前访问（本地空且无标记）会播种示例词。

    插件没有「同步是否完成」的查询接口，这条路径只能文档声明；本用例锁定现状，
    防止以后误以为「绝对不会抢跑」。
    """
    assert loaded.data.list(NAMESPACE) == []
    assert _seed_marker(loaded) is None
    _tool(loaded, "stats")()
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 3
    assert _seed_marker(loaded)["seeded"] == 3


def test_logged_out_entries_do_not_seed_or_raise(db, anonymous, loaded):
    calls = [
        lambda: _tool(loaded, "add")(word="apple", meaning="苹果"),
        lambda: _tool(loaded, "due")(),
        lambda: _tool(loaded, "review")(word="apple", rating="easy"),
        lambda: _tool(loaded, "stats")(),
        lambda: _tool(loaded, "session")(),
        lambda: _tool(loaded, "remove")(word="apple"),
        lambda: _tool(loaded, "list")(),
        lambda: _tool(loaded, "goal")(),
        lambda: _tool(loaded, "reopen")(word="apple"),
    ]
    for call in calls:
        text = call()
        assert isinstance(text, str) and "登录" in text, text
    listed = _route(loaded, "/words")(limit=10, cursor="")
    assert listed["ok"] is False and "登录" in listed["error"]
    stats = _route(loaded, "/stats")()
    assert stats["ok"] is False and "登录" in stats["error"]


def test_lazy_seed_retries_after_partial_failure(db, user, loaded, monkeypatch):
    """N3：播种中途失败不能留下半套数据；下次入口按 seeding 标记补齐。"""
    real_set = _PluginDataAPI.set
    state = {"fail_once": True}

    def flaky_set(self, namespace, record_id, payload, **kwargs):  # noqa: ANN001
        if (
            state["fail_once"]
            and namespace == NAMESPACE
            and isinstance(payload, dict)
            and payload.get("word") == "benefit"
        ):
            state["fail_once"] = False
            raise RuntimeError("模拟磁盘写失败")
        return real_set(self, namespace, record_id, payload, **kwargs)

    monkeypatch.setattr(_PluginDataAPI, "set", flaky_set)
    text = _tool(loaded, "session")()  # 第一次：abandon 写成，benefit 失败
    assert "下一个该学" in text  # 只有写成功的 abandon
    marker = _seed_marker(loaded)
    assert marker["done"] is False and marker["seeding"] is True
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 1

    text = _tool(loaded, "session")()  # 第二次：按 seeding 标记补齐
    assert "下一个该学" in text
    marker = _seed_marker(loaded)
    assert marker["done"] is True and marker["seeded"] == 3
    assert marker["reason"] == "retry_seeding"
    words = {row["payload"]["word"] for row in loaded.data.list(NAMESPACE, limit=100)}
    assert words == {"abandon", "benefit", "curious"}
    assert any("补齐 2 个示例词" in message for message in _messages())


# ---------------------------------------------------------------- P1-2 全量（>500）


def test_full_scan_beyond_500_words(db, user, loaded):
    _bulk_cards(600)
    assert len(store.all_words(loaded)) == 600

    data = store.stats_data(loaded)
    assert data["total"] == 600
    assert data["due_today"] == 600
    assert data["new_pending"] == 0
    assert "共 600 个词：待复习 600 个" in _tool(loaded, "stats")()
    assert "待复习 50 个词" in _tool(loaded, "due")(limit=50)

    # GET /words 与 stats 同口径：200/页翻满 600，无重复无遗漏
    handler = _route(loaded, "/words")
    seen: list[str] = []
    cursor = ""
    while True:
        page = handler(limit=200, cursor=cursor)
        assert page["ok"] is True
        seen.extend(card["word"] for card in page["words"])
        cursor = page["next_cursor"]
        if not cursor:
            break
    assert len(seen) == 600 and len(set(seen)) == 600
    assert handler(limit=200, cursor="")["next_cursor"] is not None
    # 过滤后的 total 也是 600
    assert handler(status="due")["total"] == 600
    # 复习会话优先取 due
    session_data = store.session_next(loaded)
    assert session_data["kind"] == store.STATUS_DUE
    assert session_data["remaining_due"] == 599


# ---------------------------------------------------------------- P2-1 record_id / 冲突


def test_record_id_is_nfc_casefold_hash():
    assert store.record_id_for("café") == store.record_id_for("cafe\u0301")
    assert store.record_id_for("Apple") == store.record_id_for("apple")
    assert len(store.record_id_for("abandon")) == 16
    assert all(ch in "0123456789abcdef" for ch in store.record_id_for("abandon"))
    assert store.record_id_for("café") != store.record_id_for("cafè")
    assert store.record_id_for("C++") != store.record_id_for("c")


def test_confusable_words_stay_separate(db, user, loaded):
    add = _tool(loaded, "add")
    add(word="café", meaning="咖啡馆")
    add(word="cafè", meaning="另一种拼写（测试用）")
    add(word="C++", meaning="C 加加")
    add(word="c", meaning="字母 C")
    rows = loaded.data.list(NAMESPACE, limit=100)
    assert len(rows) == 4
    by_word = {row["payload"]["word"]: row["payload"]["meaning"] for row in rows}
    assert by_word["café"] == "咖啡馆"
    assert by_word["cafè"] == "另一种拼写（测试用）"
    assert by_word["C++"] == "C 加加"
    assert by_word["c"] == "字母 C"


def test_case_and_nfc_variants_merge_intentionally(db, user, loaded):
    add = _tool(loaded, "add")
    add(word="Apple", meaning="苹果")
    text = add(word="apple", meaning="苹果（水果）")
    assert "已更新生词" in text
    rows = loaded.data.list(NAMESPACE, limit=100)
    assert len(rows) == 1
    assert rows[0]["payload"]["meaning"] == "苹果（水果）"


def test_review_migrates_legacy_record_id(db, user, loaded):
    """N1：旧 key 记录 review 时迁移到 hash key（保留复习进度、删旧 key、幂等）。"""
    legacy_key = _write_legacy_word(
        loaded, "abandon", "旧释义", reviews=2, last_result="hard"
    )
    text = _tool(loaded, "review")(word="abandon", rating="hard")
    assert "已记录复习" in text

    assert loaded.data.get(NAMESPACE, legacy_key) is None
    card = loaded.data.get(NAMESPACE, store.record_id_for("abandon"))
    assert card is not None
    assert card["meaning"] == "旧释义"
    assert card["reviews"] == 3 and card["last_result"] == "hard"
    assert card["last_review_at"]
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 1
    assert any("迁移旧记录" in message for message in _messages())

    # 幂等：再 review 一次仍是同一条 hash 记录
    _tool(loaded, "review")(word="abandon", rating="easy")
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 1


def test_add_migrates_legacy_record_id(db, user, loaded):
    """N1：旧 key 记录 add 时按「已存在」处理，迁移并保留复习进度，不建重复卡。"""
    legacy_key = _write_legacy_word(loaded, "focus", "旧释义", reviews=4, ease=2.1)
    text = _tool(loaded, "add")(word="focus", meaning="专注；焦点")
    assert "已更新生词" in text

    assert loaded.data.get(NAMESPACE, legacy_key) is None
    card = loaded.data.get(NAMESPACE, store.record_id_for("focus"))
    assert card["meaning"] == "专注；焦点"
    assert card["reviews"] == 4 and card["ease"] == 2.1
    rows = loaded.data.list(NAMESPACE, limit=100)
    assert len(rows) == 1
    assert rows[0]["payload"]["word"] == "focus"


def test_remove_deletes_legacy_record(db, user, loaded):
    """旧 key 记录也能被 remove 删掉（hash 未命中时按旧 key 找到并清理）。"""
    legacy_key = _write_legacy_word(loaded, "focus", "旧释义")
    text = _tool(loaded, "remove")(word="focus")
    assert "已从生词本移除" in text
    assert loaded.data.get(NAMESPACE, legacy_key) is None
    assert loaded.data.get(NAMESPACE, store.record_id_for("focus")) is None
    assert loaded.data.list(NAMESPACE, limit=100) == []


def test_duplicate_hash_and_legacy_records_are_deduped_in_reads(db, user, loaded):
    """P2-1：同一词同时存在 hash + 旧 key 两条记录时，读路径只算一条。"""
    _tool(loaded, "add")(word="focus", meaning="新卡")
    legacy_key = store.legacy_record_id_for("focus")
    loaded.data.set(NAMESPACE, legacy_key, store.build_card("focus", "旧卡"))
    _mark_seed_done(loaded)

    assert len(store.all_words(loaded)) == 1
    data = store.stats_data(loaded)
    assert data["total"] == 1 and data["new_pending"] == 1
    listed = _route(loaded, "/words")(limit=10, cursor="", status="all")
    assert listed["count"] == 1 and listed["total"] == 1
    # 读路径不主动写库（清理发生在写/删路径）
    assert loaded.data.get(NAMESPACE, legacy_key) is not None
    # 复习会话不应该把旧卡当「幽灵新词」再发一次：只有一张卡可介绍
    first = store.session_next(loaded)
    assert first["card"]["word"] == "focus"
    assert first["new_pending"] == 1


def test_mutation_cleans_duplicate_legacy_record(db, user, loaded):
    """P2-1：hash 命中时 review/add 顺手清理同词旧 key 记录。"""
    _tool(loaded, "add")(word="focus", meaning="新卡")
    legacy_key = store.legacy_record_id_for("focus")
    loaded.data.set(NAMESPACE, legacy_key, store.build_card("focus", "旧卡"))
    text = _tool(loaded, "review")(word="focus", rating="easy")
    assert "已记录复习" in text
    assert loaded.data.get(NAMESPACE, legacy_key) is None
    rows = loaded.data.list(NAMESPACE, limit=100)
    assert len(rows) == 1
    assert any("清理重复旧记录" in message for message in _messages())


def test_remove_deletes_all_duplicate_records(db, user, loaded):
    """P2-1：remove 必须把 hash + 旧 key 的副本都删掉，否则用户会看到「删了还在」。"""
    _tool(loaded, "add")(word="focus", meaning="新卡")
    legacy_key = store.legacy_record_id_for("focus")
    loaded.data.set(NAMESPACE, legacy_key, store.build_card("focus", "旧卡"))
    text = _tool(loaded, "remove")(word="focus")
    assert "已从生词本移除" in text
    assert loaded.data.get(NAMESPACE, legacy_key) is None
    assert loaded.data.get(NAMESPACE, store.record_id_for("focus")) is None
    assert loaded.data.list(NAMESPACE, limit=100) == []
    assert store.stats_data(loaded)["total"] == 0


# ---------------------------------------------------------------- 工具：add / remove / list


def test_add_tool_creates_full_card(db, user, loaded):
    text = _tool(loaded, "add")(
        word="Abandon",
        meaning="放弃；抛弃",
        phonetic="/əˈbændən/",
        example="Never abandon your dreams.",
    )
    assert "已加入生词本" in text and "放弃；抛弃" in text
    assert "新词（还没学过）" in text
    card = loaded.data.get(NAMESPACE, store.record_id_for("abandon"))
    assert card["word"] == "Abandon"
    assert card["meaning"] == "放弃；抛弃"
    assert card["phonetic"] == "/əˈbændən/"
    assert card["example"] == "Never abandon your dreams."
    assert card["added_at"] and card["due_at"]
    assert card["ease"] == 2.5
    assert card["reviews"] == 0 and card["last_result"] == ""
    assert card["easy_streak"] == 0
    assert card["first_review_at"] == "" and card["last_review_at"] == ""
    assert card["introduced_at"] == ""


def test_add_tool_rejects_bad_input_readably(db, user, loaded):
    add = _tool(loaded, "add")
    assert "请先给一个英文单词" in add(word="", meaning="释义")
    assert "没有英文字母" in add(word="中文", meaning="释义")
    assert "中文释义" in add(word="apple", meaning="")
    assert loaded.data.list(NAMESPACE) == []


def test_add_tool_overwrites_meaning_but_keeps_review_progress(db, user, loaded):
    add = _tool(loaded, "add")
    review = _tool(loaded, "review")
    add(word="apple", meaning="苹果", phonetic="/ˈæpl/")
    review(word="apple", rating="easy")
    key = store.record_id_for("apple")
    before = loaded.data.get(NAMESPACE, key)

    text = add(word="Apple", meaning="苹果（水果）")
    assert "已更新生词" in text
    after = loaded.data.get(NAMESPACE, key)
    assert after["meaning"] == "苹果（水果）"
    assert after["phonetic"] == "/ˈæpl/"
    assert after["reviews"] == before["reviews"] == 1
    assert after["last_result"] == "easy"
    assert after["easy_streak"] == 1
    assert after["first_review_at"] == before["first_review_at"]
    assert after["due_at"] == before["due_at"]
    assert after["added_at"] == before["added_at"]


def test_remove_tool_deletes_word(db, user, loaded):
    _tool(loaded, "add")(word="apple", meaning="苹果")
    _tool(loaded, "stats")()  # 先写播种标记，避免下面 list 重新播种
    text = _tool(loaded, "remove")(word="apple")
    assert "已从生词本移除「apple」" in text
    assert loaded.data.list(NAMESPACE, limit=100) == []
    assert "还没有词" in _tool(loaded, "list")()


def test_remove_tool_missing_word_is_readable(db, user, loaded):
    _tool(loaded, "stats")()  # 播种 3 个示例词
    text = _tool(loaded, "remove")(word="ghost")
    assert "删除失败" in text and "没有「ghost」" in text
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 3


def test_list_tool_filters_prefix_sorts_and_shows_status(db, user, loaded):
    add = _tool(loaded, "add")
    for word in ("banana", "apple", "application"):
        add(word=word, meaning=f"{word} 的释义")
    _tool(loaded, "stats")()  # 标记播种，避免 list 时塞示例词
    text = _tool(loaded, "list")()
    assert "生词本共 3 个词，显示前 3 个：" in text
    positions = [text.index(word) for word in ("apple", "application", "banana")]
    assert positions == sorted(positions)  # 按单词字典序
    assert "（新词）" in text

    prefixed = _tool(loaded, "list")(prefix="APP")
    assert "生词本共 2 个词（前缀「APP」），显示前 2 个：" in prefixed
    assert "application" in prefixed and "apple" in prefixed and "banana" not in prefixed

    assert "没有以「zzz」开头的词" in _tool(loaded, "list")(prefix="zzz")
    limited = _tool(loaded, "list")(limit=2)
    assert "生词本共 3 个词，显示前 2 个：" in limited


def test_list_tool_rejects_invalid_limit(db, user, loaded):
    """P3-7：limit<=0 / 非数字给可读错误，不静默变成 1 条。"""
    assert "正整数" in _tool(loaded, "list")(limit=0)
    assert "正整数" in _tool(loaded, "list")(limit=-5)
    assert "正整数" in _tool(loaded, "list")(limit="abc")


def test_list_tool_mentions_reopen_for_mastered(db, user, loaded):
    _tool(loaded, "stats")()
    _make_mastered(loaded, "gamma")
    text = _tool(loaded, "list")()
    assert "已掌握" in text
    assert "english_wordbook_reopen" in text


# ---------------------------------------------------------------- 工具：due / review / stats


def test_due_tool_returns_only_overdue_reviewed_words(db, user, loaded):
    add = _tool(loaded, "add")
    _make_due(loaded, "beta")
    add(word="alpha", meaning="阿尔法")  # 新词，不算待复习
    add(word="gamma", meaning="伽马")  # 新词，不算待复习

    text = _tool(loaded, "due")()
    assert "待复习 1 个词" in text
    assert "beta" in text
    assert "alpha" not in text and "gamma" not in text
    assert "UTC" in text  # P3-13：due 行标注 UTC
    assert "待复习 1 个词" in _tool(loaded, "due")(limit=1)


def test_due_tool_no_due_mentions_new_words(db, user, loaded):
    _tool(loaded, "add")(word="alpha", meaning="阿尔法")
    text = _tool(loaded, "due")()
    assert "没有待复习" in text and "还有 1 个新词没学过" in text

    _tool(loaded, "review")(word="alpha", rating="easy")
    text = _tool(loaded, "due")()
    assert "今天没有待复习的生词。" in text and "english_wordbook_add" in text


def test_review_tool_schedules_by_rating_and_tracks_ease(db, user, loaded):
    add = _tool(loaded, "add")
    review = _tool(loaded, "review")
    add(word="focus", meaning="专注")
    key = store.record_id_for("focus")

    hard_text = review(word="focus", rating="hard")
    assert "已记录复习" in hard_text
    assert "UTC" in hard_text  # P3-13：工具输出标注 UTC
    card = loaded.data.get(NAMESPACE, key)
    assert card["reviews"] == 1 and card["last_result"] == "hard"
    assert card["ease"] == 2.45
    assert card["easy_streak"] == 0
    assert card["first_review_at"] and card["last_review_at"]
    assert abs(_due_minutes(card) - 24 * 60) < 10

    review(word="focus", rating="again")
    card = loaded.data.get(NAMESPACE, key)
    assert card["reviews"] == 2 and card["last_result"] == "again"
    assert card["ease"] == 2.25
    assert card["easy_streak"] == 0
    assert abs(_due_minutes(card) - 10) < 5

    review(word="FOCUS", rating="EASY")
    card = loaded.data.get(NAMESPACE, key)
    assert card["reviews"] == 3 and card["last_result"] == "easy"
    assert card["ease"] == 2.35
    assert card["easy_streak"] == 1
    assert abs(_due_minutes(card) - 3 * 24 * 60) < 10


def test_review_first_review_at_only_set_once(db, user, loaded):
    add = _tool(loaded, "add")
    review = _tool(loaded, "review")
    add(word="focus", meaning="专注")
    review(word="focus", rating="hard")
    first = _card(loaded, "focus")["first_review_at"]
    review(word="focus", rating="easy")
    card = _card(loaded, "focus")
    assert card["first_review_at"] == first
    assert card["reviews"] == 2


def test_review_tool_marks_mastered_after_five_easy(db, user, loaded):
    add = _tool(loaded, "add")
    review = _tool(loaded, "review")
    add(word="focus", meaning="专注")
    text = ""
    for _ in range(5):
        text = review(word="focus", rating="easy")
    assert "已掌握（毕业" in text
    card = _card(loaded, "focus")
    assert card["reviews"] == 5 and card["easy_streak"] == 5
    assert store.card_status(card) == store.STATUS_MASTERED
    data = store.stats_data(loaded)
    assert data["mastered_today"] == 1
    assert data["due_today"] == 0


def test_review_tool_errors_are_readable(db, user, loaded):
    review = _tool(loaded, "review")
    bad_rating = review(word="focus", rating="perfect")
    assert "again" in bad_rating and "hard" in bad_rating and "easy" in bad_rating
    missing = review(word="ghost", rating="easy")
    assert "没有" in missing and "english_wordbook_add" in missing


def test_stats_tool_counts_daily_loop_buckets(db, user, loaded):
    add = _tool(loaded, "add")
    add(word="alpha", meaning="阿尔法")
    add(word="beta", meaning="贝塔")
    text = _tool(loaded, "stats")()
    assert "共 2 个词：待复习 0 个，今日新学 0 个，已掌握 0 个" in text
    assert "每日目标 10 个（今天已完成 0 个，还差 10 个）" in text
    assert "今天还可学 5 个新词" in text

    _tool(loaded, "review")(word="beta", rating="easy")
    text = _tool(loaded, "stats")()
    assert "共 2 个词：待复习 0 个，今日新学 1 个，已掌握 0 个" in text
    assert "今天已完成 1 个，还差 9 个" in text
    assert "今天还可学 4 个新词" in text


def test_stats_route_exposes_daily_loop_fields(db, user, loaded):
    _tool(loaded, "stats")()
    stats = _route(loaded, "/stats")()
    assert stats["ok"] is True
    for key in (
        "total",
        "due_today",
        "new_today",
        "new_introduced_today",
        "new_reviewed_today",
        "mastered_today",
        "learned_today",
        "reviewed_today",
        "new_pending",
        "goal",
        "new_limit",
        "new_remaining",
        "goal_remaining",
    ):
        assert key in stats
    assert stats["new_remaining"] == stats["new_limit"] - stats["new_today"]


# ---------------------------------------------------------------- 工具：每日目标 goal


def test_goal_tool_reads_defaults_and_updates_device_state(db, user, loaded):
    text = _tool(loaded, "goal")()
    assert "本设备每日目标 10 个词，每日新词上限 5 个" in text

    text = _tool(loaded, "goal")(goal=20, new_limit=2)
    assert "已更新本设备每日设置：每日目标 20 个词，每日新词上限 2 个" in text
    state = loaded.state.get(store.DAILY_STATE_NAMESPACE)
    assert state["goal"] == 20 and state["new_limit"] == 2
    # P2-3：每日设置是本设备状态，不进跨端同步的 api.data
    assert loaded.data.list(store.DAILY_STATE_NAMESPACE) == []

    data = store.stats_data(loaded)
    assert data["goal"] == 20 and data["new_limit"] == 2
    assert "本设备每日目标 20 个" in _tool(loaded, "goal")()

    # 只改一个字段，另一个保持
    _tool(loaded, "goal")(new_limit=0)
    state = loaded.state.get(store.DAILY_STATE_NAMESPACE)
    assert state["goal"] == 20 and state["new_limit"] == 0


def test_goal_tool_rejects_bad_values_readably(db, user, loaded):
    assert "每日目标必须在 1~100 之间" in _tool(loaded, "goal")(goal=0)
    assert "每日新词上限必须在 0~50 之间" in _tool(loaded, "goal")(new_limit=999)
    assert "整数" in _tool(loaded, "goal")(goal="abc")
    # 坏值不写状态
    assert loaded.state.get(store.DAILY_STATE_NAMESPACE) is None


def test_goal_tool_read_and_write_error_prefixes(db, user, loaded, monkeypatch):
    """P3-6：读路径失败不能报「设置失败」。"""

    def boom(_api):
        from src.core.errors import AppError

        raise AppError("模拟读取失败", code="TEST_BOOM")

    monkeypatch.setattr(_runtime_store() or store, "stats_data", boom)
    assert "读取每日设置失败" in _tool(loaded, "goal")()
    assert "设置每日目标失败" not in _tool(loaded, "goal")()


# ---------------------------------------------------------------- 复习会话 session


def test_session_advances_and_resets(db, user, loaded):
    add = _tool(loaded, "add")
    for word in ("alpha", "beta", "gamma"):
        add(word=word, meaning=f"{word} 的释义")
    _tool(loaded, "stats")()  # 标记播种，避免示例词

    served: list[str] = []
    for _ in range(3):
        data = store.session_next(loaded)
        assert data["done"] is False and data["kind"] == store.STATUS_NEW
        served.append(data["card"]["word"])
    assert len(set(served)) == 3
    # 逐词 review 后本轮没有可学的词
    for word in served:
        _tool(loaded, "review")(word=word, rating="easy")
    done = store.session_next(loaded)
    assert done["done"] is True and done["reason"] == "round_done"
    assert "这一轮已经过完 3 个词了" in _tool(loaded, "session")()
    session_payload = loaded.data.get(SESSION_NAMESPACE, store.SESSION_RECORD_ID)
    assert len(session_payload["asked"]) == 3
    assert loaded.state.get(SESSION_NAMESPACE) is None

    # reset 清空本轮记录（词都已排期，因此重置后没有可学的词）
    reset_data = store.session_next(loaded, reset=True)
    assert reset_data["done"] is True
    assert loaded.data.get(SESSION_NAMESPACE, store.SESSION_RECORD_ID)["asked"] == []


def test_session_skipped_words_reappear_after_reset(db, user, loaded):
    """P1-1：取过但没 review 的词不会被永久藏起——done 文案提示 reset，reset 后重排。"""
    add = _tool(loaded, "add")
    add(word="alpha", meaning="阿尔法")
    add(word="beta", meaning="贝塔")
    _tool(loaded, "stats")()
    first = store.session_next(loaded)
    second = store.session_next(loaded)
    assert first["card"]["word"] != second["card"]["word"]
    _tool(loaded, "review")(word=first["card"]["word"], rating="easy")

    done = store.session_next(loaded)
    assert done["done"] is True
    assert done["reason"] == "round_done"
    assert done["skipped_pending"] == 1  # 剩下那个没评分的词不会静默消失
    text = _tool(loaded, "session")()
    assert "没复习" in text and "reset=true" in text

    again = store.session_next(loaded, reset=True)
    assert again["done"] is False
    assert again["card"]["word"] == second["card"]["word"]


def test_session_asked_cleared_across_utc_days(db, user, loaded, monkeypatch):
    """P1-1 核心：day1 学过的词 day4 到期后必须能被 session 取到。"""
    day1 = datetime(2026, 12, 7, 4, 0, tzinfo=timezone.utc)
    _freeze(monkeypatch, day1)
    add = _tool(loaded, "add")
    add(word="alice", meaning="爱丽丝")
    add(word="bob", meaning="鲍勃")
    _tool(loaded, "stats")()
    served = [store.session_next(loaded)["card"]["word"] for _ in range(2)]
    assert len(set(served)) == 2
    for word in served:
        _tool(loaded, "review")(word=word, rating="easy")  # 3 天后到期

    day4 = datetime(2026, 12, 10, 4, 0, tzinfo=timezone.utc)
    _freeze(monkeypatch, day4)
    assert "待复习 2 个词" in _tool(loaded, "due")()
    data = store.session_next(loaded)
    assert data["done"] is False
    assert data["kind"] == store.STATUS_DUE
    assert data["asked_count"] == 1  # 跨日自动清空 asked，不跨天累加
    payload = loaded.data.get(SESSION_NAMESPACE, store.SESSION_RECORD_ID)
    assert payload["new_today_date"] == "2026-12-10"
    assert len(payload["asked"]) == 1


def test_session_unreviewed_new_word_reintroduced_next_day(db, user, loaded, monkeypatch):
    """P1-1 另一形态：day1 介绍但没评分的词，day2 必须能重新被介绍。"""
    day1 = datetime(2026, 12, 7, 4, 0, tzinfo=timezone.utc)
    _freeze(monkeypatch, day1)
    _tool(loaded, "add")(word="carol", meaning="卡罗尔")
    _tool(loaded, "stats")()
    first = store.session_next(loaded)
    assert first["card"]["word"] == "carol"

    day2 = datetime(2026, 12, 8, 4, 0, tzinfo=timezone.utc)
    _freeze(monkeypatch, day2)
    second = store.session_next(loaded)
    assert second["done"] is False and second["kind"] == store.STATUS_NEW
    assert second["card"]["word"] == "carol"
    assert second["asked_count"] == 1
    assert store.stats_data(loaded)["new_today"] == 1


def test_session_done_persists_day_rollover_state(db, user, loaded, monkeypatch):
    """P1-1：即使本轮返回 done，也要把跨日重置后的会话状态写回。"""
    day1 = datetime(2026, 12, 7, 4, 0, tzinfo=timezone.utc)
    _freeze(monkeypatch, day1)
    _tool(loaded, "add")(word="alpha", meaning="阿尔法")
    _tool(loaded, "stats")()
    served = store.session_next(loaded)
    assert served["card"]["word"] == "alpha"
    _tool(loaded, "review")(word="alpha", rating="hard")  # day2 04:00 到期

    session_payload = loaded.data.get(SESSION_NAMESPACE, store.SESSION_RECORD_ID)
    assert session_payload["asked"] == [store.record_id_for("alpha")]

    # 第二天 00:30（词还没到期）→ 本轮没有可学的词，但日界重置必须落库
    day2 = datetime(2026, 12, 8, 0, 30, tzinfo=timezone.utc)
    _freeze(monkeypatch, day2)
    data = store.session_next(loaded)
    assert data["done"] is True
    session_payload = loaded.data.get(SESSION_NAMESPACE, store.SESSION_RECORD_ID)
    assert session_payload["asked"] == []
    assert session_payload["current"] == ""
    assert session_payload["new_today_date"] == "2026-12-08"


def test_session_word_due_again_same_day_resumes_after_reset(db, user, loaded, monkeypatch):
    """P1-1：同一 UTC 日内词再次到期时，reset 开始新一轮可以继续考。"""
    day1 = datetime(2026, 12, 7, 4, 0, tzinfo=timezone.utc)
    _freeze(monkeypatch, day1)
    _tool(loaded, "add")(word="alpha", meaning="阿尔法")
    _tool(loaded, "stats")()
    assert store.session_next(loaded)["card"]["word"] == "alpha"
    _tool(loaded, "review")(word="alpha", rating="again")  # +10 分钟

    _freeze(monkeypatch, day1 + timedelta(minutes=11))
    done = store.session_next(loaded)
    assert done["done"] is True  # 本轮已取过，不重复发；提示 reset
    assert done["skipped_pending"] == 1
    assert "reset=true" in _tool(loaded, "session")()
    data = store.session_next(loaded, reset=True)
    assert data["done"] is False
    assert data["kind"] == store.STATUS_DUE
    assert data["card"]["word"] == "alpha"


def test_session_due_words_take_priority(db, user, loaded):
    add = _tool(loaded, "add")
    for word in ("alpha", "gamma"):
        add(word=word, meaning=f"{word} 的释义")
    _make_due(loaded, "beta")
    _tool(loaded, "stats")()

    first = store.session_next(loaded)
    assert first["kind"] == store.STATUS_DUE
    assert first["card"]["word"] == "beta"
    assert first["remaining_due"] == 0

    second = store.session_next(loaded)
    assert second["kind"] == store.STATUS_NEW
    assert second["card"]["word"] in {"alpha", "gamma"}


def test_session_skips_scheduled_and_mastered_words(db, user, loaded):
    _tool(loaded, "add")(word="alpha", meaning="阿尔法")  # 新词
    _make_due(loaded, "beta")
    _make_mastered(loaded, "gamma")
    _tool(loaded, "stats")()

    first = store.session_next(loaded)
    assert first["card"]["word"] == "beta"  # due 优先
    _tool(loaded, "review")(word="beta", rating="hard")  # 排期到 1 天后
    second = store.session_next(loaded)
    assert second["card"]["word"] == "alpha"  # scheduled / 已掌握都不取
    _tool(loaded, "review")(word="alpha", rating="easy")
    done = store.session_next(loaded)
    assert done["done"] is True


def test_session_respects_daily_new_limit_and_goal_tool(db, user, loaded):
    add = _tool(loaded, "add")
    for word in ("w1", "w2", "w3", "w4", "w5", "w6", "w7"):
        add(word=word, meaning=f"{word} 的释义")

    seen: list[str] = []
    for _ in range(5):  # 默认每日新词上限 5
        data = store.session_next(loaded)
        assert data["done"] is False and data["kind"] == store.STATUS_NEW
        assert data["card"]["word"] not in seen
        seen.append(data["card"]["word"])
        # P1-2：介绍即计入「今日新学」，与 stats 同账
        assert store.stats_data(loaded)["new_today"] == len(seen)

    blocked = store.session_next(loaded)
    assert blocked["done"] is True
    assert blocked["reason"] == "new_quota"
    assert blocked["remaining_new"] == 0
    assert "额度已经用完" in _tool(loaded, "session")()

    # 复习两个已介绍的新词 → 「今日新学」事实不变（介绍即算），额度不回升
    _tool(loaded, "review")(word=seen[0], rating="easy")
    _tool(loaded, "review")(word=seen[1], rating="easy")
    data = store.stats_data(loaded)
    assert data["new_today"] == 5
    assert data["new_introduced_today"] == 5
    assert data["new_reviewed_today"] == 2
    assert data["new_remaining"] == 0

    # 放宽上限后可以继续介绍剩下的新词（第 6 个介绍后今日新学 6，剩余 8-6=2）
    _tool(loaded, "goal")(new_limit=8)
    more = store.session_next(loaded)
    assert more["done"] is False and more["kind"] == store.STATUS_NEW
    assert more["card"]["word"] not in seen
    assert store.stats_data(loaded)["new_remaining"] == 2


def test_session_and_stats_share_same_new_quota(db, user, loaded):
    """P1-2：介绍 5 个未 review 时，stats.new_remaining 与 session 完全一致。"""
    add = _tool(loaded, "add")
    for word in ("a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"):
        add(word=word, meaning=word)
    for _ in range(5):
        store.session_next(loaded)
    stats = store.stats_data(loaded)
    session_done = store.session_next(loaded)
    assert stats["new_remaining"] == 0
    assert session_done["remaining_new"] == 0
    assert session_done["reason"] == "new_quota"
    # new_pending 是「还没学过的总数」（含已介绍未复习），new_unserved 才是本轮剩余
    assert stats["new_pending"] == 8
    assert session_done["new_pending"] == 8
    assert session_done["new_unserved"] == 3


def test_session_empty_wordbook_is_friendly(db, user, loaded):
    _mark_seed_done(loaded)
    assert "生词本是空的" in _tool(loaded, "session")()
    assert "还没有词" in _tool(loaded, "list")()


def test_session_state_is_persisted_in_data_not_state(db, user, loaded):
    _tool(loaded, "stats")()  # 播种
    first = store.session_next(loaded)
    payload = loaded.data.get(SESSION_NAMESPACE, store.SESSION_RECORD_ID)
    assert payload["asked"] == [store.record_id_for(first["card"]["word"])]
    assert payload["current"] == store.record_id_for(first["card"]["word"])
    assert loaded.state.get(SESSION_NAMESPACE) is None
    # 再调用推进，且不重复
    second = store.session_next(loaded)
    assert second["card"]["word"] != first["card"]["word"]
    assert len(loaded.data.get(SESSION_NAMESPACE, store.SESSION_RECORD_ID)["asked"]) == 2


def test_session_bad_payload_does_not_crash(db, user, loaded, monkeypatch):
    """P3-2：会话坏数据（字段类型错 / payload 非 dict）不能裸抛 TypeError。"""
    _tool(loaded, "add")(word="alpha", meaning="阿尔法")
    loaded.data.set(
        SESSION_NAMESPACE,
        store.SESSION_RECORD_ID,
        {"asked": 123, "asked_new_today": 3, "new_today_date": 42},
    )
    text = _tool(loaded, "session")()
    assert isinstance(text, str) and "下一个该学" in text

    # 存储层只接受 dict，但老版本/手工数据仍可能是别的类型；读路径要防御
    real_get = _PluginDataAPI.get

    def fake_get(self, namespace, record_id):  # noqa: ANN001
        if namespace == SESSION_NAMESPACE:
            return "not-a-dict"
        return real_get(self, namespace, record_id)

    monkeypatch.setattr(_PluginDataAPI, "get", fake_get)
    assert isinstance(_tool(loaded, "session")(), str)


def test_session_single_round_limit_does_not_repeat(db, user, loaded, monkeypatch):
    """P3-1：单轮取词上限到达后结束本轮，不截断式去重（不会重复返回）。"""
    monkeypatch.setattr(_runtime_store() or store, "SESSION_ASKED_LIMIT", 3)
    for index in range(5):
        _make_due(loaded, f"limit{index}")
    served: list[str] = []
    for _ in range(3):
        data = store.session_next(loaded)
        assert data["done"] is False
        served.append(data["card"]["word"])
    assert len(set(served)) == 3
    done = store.session_next(loaded)
    assert done["done"] is True and done["reason"] == "round_limit"
    assert "单轮上限" in _tool(loaded, "session")()


def test_session_large_round_205_due_words_no_repeats(db, user, loaded):
    """P3-1：205 个 due 词的一轮不重复返回（旧实现 200 截断后会重复）。"""
    _bulk_cards(205, prefix="big")
    served: list[str] = []
    for _ in range(205):
        data = store.session_next(loaded)
        assert data["done"] is False
        served.append(data["card"]["word"])
    assert len(served) == 205 and len(set(served)) == 205
    done = store.session_next(loaded)
    assert done["done"] is True


# ---------------------------------------------------------------- SRS 边界


def test_ease_clamps_to_min_and_max(db, user, loaded):
    add = _tool(loaded, "add")
    review = _tool(loaded, "review")
    add(word="focus", meaning="专注")
    for _ in range(10):
        review(word="focus", rating="again")
    card = _card(loaded, "focus")
    assert card["ease"] == store.MIN_EASE == 1.3
    assert card["reviews"] == 10
    assert card["easy_streak"] == 0
    assert abs(_due_minutes(card) - 10) < 5

    for _ in range(20):
        review(word="focus", rating="easy")
    card = _card(loaded, "focus")
    assert card["ease"] == store.MAX_EASE == 3.0
    assert card["easy_streak"] == 20
    assert abs(_due_minutes(card) - 3 * 24 * 60) < 10


def test_status_classification_boundaries(db, user, loaded):
    _mark_seed_done(loaded)
    now = store.now_utc()
    past = store.to_iso(now - timedelta(hours=1))
    future = store.to_iso(now + timedelta(days=3))
    cases = {
        "fresh": store.build_card("fresh", "新词"),
        "reviewed_due": {
            **store.build_card("reviewed_due", "待复习"),
            "reviews": 1,
            "due_at": past,
        },
        "reviewed_future": {
            **store.build_card("reviewed_future", "已排期"),
            "reviews": 1,
            "due_at": future,
        },
        "near_mastered": {
            **store.build_card("near_mastered", "差一次 easy"),
            "reviews": 5,
            "easy_streak": 1,
            "last_result": "easy",
            "due_at": future,
        },
        "mastered": {
            **store.build_card("mastered", "已掌握"),
            "reviews": 5,
            "easy_streak": 2,
            "last_result": "easy",
            "due_at": past,
        },
    }
    for word, card in cases.items():
        loaded.data.set(NAMESPACE, store.record_id_for(word), card)

    assert store.card_status(cases["fresh"]) == store.STATUS_NEW
    assert store.card_status(cases["reviewed_due"]) == store.STATUS_DUE
    assert store.card_status(cases["reviewed_future"]) == store.STATUS_SCHEDULED
    assert store.card_status(cases["near_mastered"]) == store.STATUS_SCHEDULED
    assert store.card_status(cases["mastered"]) == store.STATUS_MASTERED

    data = store.stats_data(loaded)
    assert data["total"] == 5
    assert data["due_today"] == 1
    assert data["new_pending"] == 1
    assert data["mastered_today"] == 1


# ---------------------------------------------------------------- P1-3 mastered 终态 + reopen


def test_mastered_is_terminal_and_reopen_requeues(db, user, loaded):
    _mark_seed_done(loaded)
    _make_mastered(loaded, "gamma", due_at=store.to_iso(
        datetime.now(timezone.utc) - timedelta(days=30)
    ))
    # 终态：due / session 都不再自动包含已掌握的词
    assert store.due_words(loaded) == []
    assert "今天没有待复习的生词。" in _tool(loaded, "due")()
    assert store.session_next(loaded)["done"] is True
    stats = store.stats_data(loaded)
    assert stats["mastered_today"] == 1 and stats["due_today"] == 0
    mastered_page = _route(loaded, "/words")(limit=10, cursor="", status="mastered")
    assert mastered_page["total"] == 1
    due_page = _route(loaded, "/words")(limit=10, cursor="", status="due")
    assert due_page["total"] == 0

    # 显式重学入口：reopen 后立即变为 due，重新进入复习队列
    text = _tool(loaded, "reopen")(word="gamma")
    assert "已重新排入复习" in text
    card = _card(loaded, "gamma")
    assert card["easy_streak"] == 0
    assert card["last_result"] == "reopen"
    assert store.card_status(card) == store.STATUS_DUE
    assert store.stats_data(loaded)["mastered_today"] == 0
    assert "gamma" in _tool(loaded, "due")()
    session_data = store.session_next(loaded)
    assert session_data["kind"] == store.STATUS_DUE
    assert session_data["card"]["word"] == "gamma"


def test_reopen_only_for_mastered_words(db, user, loaded):
    _mark_seed_done(loaded)
    _tool(loaded, "add")(word="fresh", meaning="新词")
    text = _tool(loaded, "reopen")(word="fresh")
    assert "重学失败" in text and "不是「已掌握」" in text
    assert "没有「ghost」" in _tool(loaded, "reopen")(word="ghost")


def test_direct_review_on_mastered_still_recomputes_status(db, user, loaded):
    """review 本身不校验 due（允许随时复习）；但它不是「回访入口」，入口是 reopen。"""
    _mark_seed_done(loaded)
    _make_mastered(loaded, "gamma")
    text = _tool(loaded, "review")(word="gamma", rating="hard")
    card = _card(loaded, "gamma")
    assert "已掌握" not in text.split("状态：")[1].split("\n")[0]
    assert card["easy_streak"] == 0
    assert store.card_status(card) == store.STATUS_SCHEDULED
    assert store.stats_data(loaded)["mastered_today"] == 0


# ---------------------------------------------------------------- P2-4 时区 / 统计口径


def test_learned_today_uses_utc_day_boundary(db, user, loaded, monkeypatch):
    fixed_now = datetime(2026, 12, 7, 0, 35, tzinfo=timezone.utc)
    cards = {
        # UTC 昨天 23:30 —— 中国时区（UTC+8）已经是 12-07 07:30，旧实现会算“今天”
        "yesterday": "2026-12-06T23:30:00+00:00",
        # UTC 今天 00:10，Z 后缀
        "today_z": "2026-12-07T00:10:00Z",
        # naive ISO 按 UTC 处理
        "today_naive": "2026-12-07T00:20:00",
        # 坏 added_at：不计入今天，也不能抛异常
        "bad_stamp": "not-a-timestamp",
    }
    for word, stamp in cards.items():
        card = store.build_card(word, "释义", now=fixed_now, due_at=fixed_now)
        card["added_at"] = stamp
        # 全部 overdue，验证 due_today 是“待复习”而不是自然日（新词不算 due）
        card["due_at"] = "2026-12-01T00:00:00+00:00"
        loaded.data.set(NAMESPACE, store.record_id_for(word), card)

    monkeypatch.setattr(store, "now_utc", lambda: fixed_now)
    data = store.stats_data(loaded)
    assert data["total"] == 4
    assert data["learned_today"] == 2  # today_z + today_naive（UTC 日界）
    assert data["new_today"] == 0  # 没介绍/没复习过，不算“今日新学”
    assert data["due_today"] == 0  # 从未学过的新词不算“待复习”
    assert data["new_pending"] == 4


def test_daily_quota_resets_at_utc_midnight(db, user, loaded, monkeypatch):
    """P2-2：文档明确 UTC 日界；每日额度在 UTC 00:00（北京 08:00）重置。"""
    add = _tool(loaded, "add")
    add(word="a", meaning="A")
    add(word="b", meaning="B")
    # 北京 12-08 00:30 = UTC 12-07 16:30
    evening = datetime(2026, 12, 7, 16, 30, tzinfo=timezone.utc)
    _freeze(monkeypatch, evening)
    first = store.session_next(loaded)
    assert first["kind"] == store.STATUS_NEW
    assert store.stats_data(loaded)["new_today"] == 1
    assert store.stats_data(loaded)["new_remaining"] == 4

    # 北京 12-08 08:10 = UTC 12-08 00:10 → UTC 日界翻转，额度/今日统计重置
    next_day = datetime(2026, 12, 8, 0, 10, tzinfo=timezone.utc)
    _freeze(monkeypatch, next_day)
    data = store.stats_data(loaded)
    assert data["new_today"] == 0
    assert data["new_remaining"] == 5
    second = store.session_next(loaded)
    assert second["kind"] == store.STATUS_NEW
    assert store.stats_data(loaded)["new_today"] == 1


def test_stats_treats_bad_due_at_as_due_like_due_queue(db, user, loaded):
    """``due`` 把坏/missing ``due_at`` 当立即到期，``stats`` 必须同口径（P3-5）。"""
    _mark_seed_done(loaded)
    now = datetime.now(timezone.utc)
    card = store.build_card("bad_due", "坏数据", now=now, due_at=now)
    card.update(reviews=1, last_result="hard", due_at="not-a-timestamp")
    loaded.data.set(NAMESPACE, store.record_id_for("bad_due"), card)
    data = store.stats_data(loaded)
    assert data["total"] == 1 and data["due_today"] == 1
    assert "bad_due" in _tool(loaded, "due")()
    assert store.session_next(loaded)["card"]["word"] == "bad_due"


# ---------------------------------------------------------------- P2-5 真实账号 / 隔离


def test_real_user_context_writes_to_account_db(db, user, loaded):
    assert user_context.current_user_key() == user
    _tool(loaded, "add")(word="focus", meaning="专注")
    _mark_seed_done(loaded)
    store.session_next(loaded)
    account_db = config.user_dir(user) / "zhishi.db"
    assert account_db.is_file()
    with SessionLocal() as session:
        rows = session.query(PluginData).filter_by(plugin_id=PLUGIN_ID).all()
        by_namespace: dict[str, list] = {}
        for row in rows:
            if not row.deleted:
                by_namespace.setdefault(row.namespace, []).append(row)
        assert len(by_namespace[NAMESPACE]) == 1
        assert by_namespace[NAMESPACE][0].record_id == store.record_id_for("focus")
        assert len(by_namespace[SESSION_NAMESPACE]) == 1
        assert len(by_namespace[store.META_NAMESPACE]) == 1
    # 匿名测试库里不应有这条（证明不是 monkeypatch 假登录态的混合写）
    with OrmSession(default_engine()) as anon:
        assert anon.query(PluginData).filter_by(plugin_id=PLUGIN_ID).count() == 0


def test_accounts_are_isolated(db, user, loaded):
    _tool(loaded, "add")(word="alpha", meaning="A 的词")
    other = account_key_for_email(f"wb-{uuid.uuid4().hex[:10]}@example.com")
    switch_user(other, persist=False)
    try:
        assert loaded.data.list(NAMESPACE) == []
        _tool(loaded, "add")(word="beta", meaning="B 的词")
        assert [row["payload"]["word"] for row in loaded.data.list(NAMESPACE)] == ["beta"]
        # 每日设置（设备级）与播种标记（数据级）也按账号隔离
        _tool(loaded, "goal")(goal=30)
        assert loaded.state.get(store.DAILY_STATE_NAMESPACE)["goal"] == 30
        assert _seed_marker(loaded) is None
    finally:
        switch_user(user, persist=False)
    words = [row["payload"]["word"] for row in loaded.data.list(NAMESPACE)]
    assert words == ["alpha"]
    assert loaded.state.get(store.DAILY_STATE_NAMESPACE) is None


# ---------------------------------------------------------------- 路由（handler + HTTP）


def test_routes_return_json_with_pagination(db, user, loaded):
    add = _tool(loaded, "add")
    for word in ("alpha", "beta", "gamma"):
        add(word=word, meaning=f"{word} 的释义")
    list_words = _route(loaded, "/words")
    first = list_words(limit=2, cursor="")
    json.dumps(first, ensure_ascii=False)
    assert first["ok"] is True and first["count"] == 2 and first["next_cursor"]
    assert first["total"] == 3 and first["status"] == "all"
    second = list_words(limit=2, cursor=first["next_cursor"])
    assert second["ok"] is True and second["count"] == 1
    assert second["next_cursor"] is None
    stats = _route(loaded, "/stats")()
    json.dumps(stats, ensure_ascii=False)
    assert stats["ok"] is True and stats["total"] == 3


def test_words_route_filters_by_status_with_total(db, user, loaded):
    add = _tool(loaded, "add")
    for word in ("newword", "dueword", "masteredword", "scheduledword"):
        add(word=word, meaning=f"{word} 的释义")
    _make_due(loaded, "dueword")
    _make_mastered(loaded, "masteredword")
    _tool(loaded, "review")(word="scheduledword", rating="easy")

    list_words = _route(loaded, "/words")
    all_page = list_words(limit=50, cursor="", status="all")
    assert all_page["total"] == 4 and all_page["count"] == 4

    due_page = list_words(limit=50, cursor="", status="due")
    assert due_page["total"] == 1 and due_page["count"] == 1
    assert due_page["words"][0]["word"] == "dueword"
    assert due_page["words"][0]["status"] == "due"

    new_page = list_words(limit=50, cursor="", status="new")
    assert new_page["total"] == 1 and new_page["words"][0]["word"] == "newword"

    mastered_page = list_words(limit=50, cursor="", status="mastered")
    assert mastered_page["total"] == 1
    assert mastered_page["words"][0]["word"] == "masteredword"

    scheduled_page = list_words(limit=50, cursor="", status="scheduled")
    assert scheduled_page["ok"] is False

    # 过滤后的游标分页：5 个新词按 2 条/页翻完，无重复无遗漏
    for index in range(5):
        add(word=f"page{index}", meaning="分页")
    seen: list[str] = []
    cursor = ""
    while True:
        page = list_words(limit=2, cursor=cursor, status="new")
        assert page["ok"] is True
        seen.extend(card["word"] for card in page["words"])
        cursor = page["next_cursor"]
        if not cursor:
            break
    assert len(seen) == 6 and len(set(seen)) == 6  # newword + page0..page4
    assert list_words(limit=2, cursor="", status="new")["total"] == 6


def test_words_route_rejects_bad_status_and_limit(db, user, loaded):
    handler = _route(loaded, "/words")
    bad_status = handler(limit=10, cursor="", status="bogus")
    assert bad_status["ok"] is False
    assert bad_status["code"] == "WORDBOOK_STATUS_INVALID"
    assert "status" in bad_status["error"]

    for bad_limit in (0, -5):
        result = handler(limit=bad_limit, cursor="")
        assert result["ok"] is False
        assert result["code"] == "WORDBOOK_LIMIT_INVALID"


def test_route_handler_fallback_is_in_process_only(db, anonymous, loaded):
    """真实 HTTP 未登录是 401（见 HTTP 用例）；这里锁 handler 的进程内兜底形状。"""
    listed = _route(loaded, "/words")(limit=10, cursor="")
    assert listed["ok"] is False
    assert "登录" in listed["error"]
    assert listed["code"] == "PLUGIN_DATA_NOT_LOGGED_IN"


def test_http_returns_401_when_logged_out(db, anonymous, http_client):
    for path in (
        f"/api/v1/plugins/{PLUGIN_ID}/words",
        f"/api/v1/plugins/{PLUGIN_ID}/stats",
    ):
        resp = http_client.get(path)
        assert resp.status_code == 401, resp.text
        assert resp.json() == {"detail": "未登录"}


def test_http_authenticated_routes_and_lazy_seeding(db, user, http_client, loaded):
    resp = http_client.post(
        "/api/v1/auth/setup", json={"username": "wb_http", "password": "pw123456"}
    )
    assert resp.status_code == 200, resp.text

    resp = http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/words")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["ok"] is True
    assert body["count"] == 3  # HTTP 真实入口触发懒播种
    assert _seed_marker(loaded)["seeded"] == 3

    stats = http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/stats")
    assert stats.status_code == 200
    stats_body = stats.json()
    assert stats_body["total"] == 3
    assert stats_body["due_today"] == 0
    assert stats_body["new_today"] == 0
    assert stats_body["mastered_today"] == 0
    assert stats_body["goal"] == 10
    assert stats_body["new_remaining"] == 5

    # status 过滤 / FastAPI 参数解析 / limit 边界
    assert (
        http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/words?status=new")
        .json()["count"]
        == 3
    )
    assert (
        http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/words?status=due")
        .json()["total"]
        == 0
    )
    assert (
        http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/words?limit=abc").status_code
        == 422
    )
    bad_limit = http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/words?limit=0")
    assert bad_limit.status_code == 200
    assert bad_limit.json()["ok"] is False
    assert bad_limit.json()["code"] == "WORDBOOK_LIMIT_INVALID"
    page = http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/words?limit=1").json()
    assert page["count"] == 1 and page["next_cursor"]


# ---------------------------------------------------------------- 生命周期 / P2-2


def test_install_hook_seeds_first_install_and_skips_upgrade(db, user, loaded):
    report = plugin_registry.run_lifecycle(PLUGIN_ID, "install", {"first_install": True})
    assert report["ok"] is True, report
    marker = _seed_marker(loaded)
    assert marker["seeded"] == 3
    assert any("本次播种 3 个示例词" in message for message in _messages())

    log_buffer.clear(PLUGIN_ID)
    report = plugin_registry.run_lifecycle(PLUGIN_ID, "install", {"first_install": False})
    assert report["ok"] is True
    assert any("升级，跳过示例词播种" in message for message in _messages())
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 3


def test_uninstall_log_matches_real_cleanup(db, user, loaded, monkeypatch):
    from src.api import system as system_api

    # 只验证「当前账号」的真实清理路径：不扫本进程里其它测试留下的账号库，
    # 否则会给它们写 PluginPendingPurge（后续 sync 测试可能去重试网络删除）。
    monkeypatch.setattr(system_api, "_local_plugin_db_paths", lambda: [])
    _tool(loaded, "stats")()  # 懒播种 3 个词
    log_buffer.clear(PLUGIN_ID)
    report = plugin_registry.run_lifecycle(PLUGIN_ID, "uninstall")
    assert report["ok"] is True, report
    messages = _messages()
    assert any("将在清理阶段由宿主删除（不会保留）" in message for message in messages)
    assert not any("保留 3 条词" in message for message in messages)

    # 真实卸载清理：当前账号库里的数据确实被清掉（日志不是谎话）
    try:
        stats = system_api._purge_plugin_local_data(PLUGIN_ID)
    finally:
        data_store.clear_device_plugin_uninstalled(PLUGIN_ID)
    assert stats["records_purged"] >= 3
    assert loaded.data.list(NAMESPACE) == []


# ---------------------------------------------------------------- 业务事件


def test_answer_graded_listener_only_logs(loaded):
    handlers = [
        handler
        for _priority, plugin_id, handler in hooks.event_handlers_for("answer.graded")
        if plugin_id == PLUGIN_ID
    ]
    assert handlers, "english_wordbook 应订阅 answer.graded"
    handlers[0]({"question_id": "q_direct", "status": "correct"})
    assert any("q_direct" in message and "correct" in message for message in _messages())

    assert plugin_registry.event_eligible(PLUGIN_ID) is True
    events.emit_async("answer.graded", {"question_id": "q_bus", "status": "wrong"})
    assert hooks.wait_pending(3.0) is True
    assert any("q_bus" in message for message in _messages())


# ---------------------------------------------------------------- P3 兜底


def test_tools_do_not_raise_on_unexpected_exceptions(db, user, loaded, monkeypatch):
    """P3-3：DB/磁盘等非 AppError 异常不能裸抛给模型。"""

    def boom(*_args, **_kwargs):
        raise RuntimeError("模拟数据库锁")

    monkeypatch.setattr(_runtime_store() or store, "review_word", boom)
    text = _tool(loaded, "review")(word="focus", rating="easy")
    assert isinstance(text, str)
    assert "记录复习失败" in text and "插件内部错误" in text
    assert any("未预期异常" in message for message in _messages())


def test_tool_output_labels_utc(db, user, loaded):
    """P3-13：工具输出必须标注 UTC，避免中国用户按本地时间误读。"""
    _tool(loaded, "add")(word="focus", meaning="专注")
    review_text = _tool(loaded, "review")(word="focus", rating="easy")
    assert "UTC" in review_text
    _make_due(loaded, "focus")
    due_text = _tool(loaded, "due")()
    assert "UTC" in due_text
    assert "已到期" in due_text or "分钟" in due_text
