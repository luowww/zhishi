"""英语生词本官方 reference 插件：加载、懒播种、工具、路由（HTTP 层）、页面、技能、
提示词、生命周期、事件、全量统计、时区日界、真实账号隔离。

覆盖两轮审计后的验收点（`docs/review-english-wordbook-adversarial.md`）：

- **P1-1**：示例词走**真实入口懒播种**（`due`/`stats` 工具、`GET /words`/`GET /stats`、
  以及 HTTP 路由），`api.state` 标记幂等；不再用「直接调 install 钩子」制造假绿。
- **P1-2**：`all_words` 全量翻页，>500 词（600 词）时 stats / due / `/words` 口径一致。
- **P2-1**：record_id = NFC+casefold 的 sha1，`café`/`cafè`、`C++`/`c` 不会互相覆盖。
- **P2-2**：卸载日志是「将被宿主删除」，并用真实 `_purge_plugin_local_data` 验证清理。
- **P2-3**：HTTP 层未登录是 401 `{"detail":"未登录"}`；handler fallback 只测进程内调用。
- **P2-4**：`learned_today` 用 UTC 日界（与 tracking/analytics 一致），含 `Z`/naive ISO。
- **P2-5**：登录态用真实 `switch_user`（不是 monkeypatch），覆盖账号库与 A/B 隔离。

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
from src.plugins.api import ALL_PERMISSIONS, _PluginDataAPI
from src.plugins.builtin import BUILTIN_PLUGINS, english_wordbook, iter_builtin
from src.plugins.builtin.english_wordbook import store
from src.plugins.pages import count_host_nodes, layout_uses_host
from src.plugins.registry import plugin_registry

PLUGIN_ID = "english_wordbook"
NAMESPACE = "words"
TOOL_NAMES = [
    "english_wordbook_add",
    "english_wordbook_due",
    "english_wordbook_review",
    "english_wordbook_stats",
]
SKILL_NAMES = ["单词讲解", "背单词"]


# ---------------------------------------------------------------- fixtures


@pytest.fixture(scope="module")
def loaded():
    """加载内置插件（module 级，避免每个用例都 reload 全局 registry）。

    其它测试文件会 ``hooks.clear()`` 做隔离（不 reload），所以这里发现钩子被清掉
    就主动 reload 一次；之后本模块内的用例复用同一份 api。
    """
    plugin_registry.status()
    api = plugin_registry._apis.get(PLUGIN_ID)
    hooks_ready = "install" in hooks.lifecycle_events_for(PLUGIN_ID)
    if api is None or api.closed or not hooks_ready:
        plugin_registry.reload()
        api = plugin_registry._apis.get(PLUGIN_ID)
    assert api is not None, "内置插件 english_wordbook 未加载"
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


def _bulk_cards(count: int, *, prefix: str = "w") -> None:
    """直接批量写 600 张卡到**当前账号库**（证明读路径能扫全量，不走 600 次工具）。"""
    now = datetime.now(timezone.utc)
    rows = []
    for index in range(count):
        word = f"{prefix}{index:04d}"
        card = store.build_card(word, f"释义{index}", now=now, due_at=now)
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


# ---------------------------------------------------------------- 加载 / 清单


def test_plugin_listed_as_builtin(loaded):
    assert PLUGIN_ID in BUILTIN_PLUGINS
    assert loaded.plugin_id == PLUGIN_ID
    assert loaded.official is True
    assert loaded.host_trusted is True
    assert loaded.trust_basis == "builtin"


def test_plugin_json_matches_metadata():
    manifest_path = Path(english_wordbook.__file__).with_name("plugin.json")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["id"] == english_wordbook.PLUGIN["id"] == PLUGIN_ID
    assert manifest["official"] is True
    assert manifest["version"] == "0.1.0"
    assert {
        "plugin_data",
        "ui_page",
        "host_ui",
        "prompt",
        "skill",
        "events",
    } <= set(manifest["permissions"])
    merged = {pid: meta for pid, meta, _fn in iter_builtin()}[PLUGIN_ID]
    assert merged["name"] == "英语生词本"
    assert merged["version"] == "0.1.0"
    assert merged["default_enabled"] is True


def test_registers_every_surface(loaded):
    assert loaded.permissions == sorted(ALL_PERMISSIONS)
    summary = loaded.summary()
    assert summary["routes"] == ["/words", "/stats"]
    assert summary["tools"] == TOOL_NAMES
    assert summary["pages"] == ["wordbook"]
    assert summary["skills"] == SKILL_NAMES
    assert summary["prompt_fragments"] == [
        {"target": "chat", "slot": "system", "mode": "append"}
    ]
    assert summary["lifecycle"] == ["install", "uninstall"]
    assert summary["event_listeners"] == ["answer.graded"]


def test_builtin_status_exposes_pages_skills_and_trust(loaded):
    status = plugin_registry.status()
    item = next(row for row in status["builtin"] if row["plugin_id"] == PLUGIN_ID)
    assert item["enabled"] is True
    assert item["state"] == "ready"
    assert item["source"] == "builtin"
    assert item["official"] is True
    assert item["host_ui"] is True
    assert item["pages"] == [{"name": "wordbook", "title": "生词本", "icon": "book"}]
    assert item["prompt_fragments"] == [
        {"target": "chat", "slot": "system", "mode": "append"}
    ]
    assert item["skills"] == [
        {"name": "单词讲解", "description": "用例句和词根把一个生词讲透，可顺手加入生词本", "icon": "book"},
        {"name": "背单词", "description": "从待复习词里逐词提问，按你的回答更新下次复习时间", "icon": "repeat"},
    ]
    assert item["tools"] == TOOL_NAMES


# ---------------------------------------------------------------- 页面


def test_page_has_split_host_and_two_legal_host_buttons(loaded):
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
    assert all(action["type"] == "host" and action["args"].get("text") for action in actions)
    assert plugin_registry.host_ui_allowed(PLUGIN_ID, "wordbook") is True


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
        "english_wordbook_due",
        "english_wordbook_review",
        "english_wordbook_stats",
    ]
    for skill in loaded.skills:
        for tool_name in skill["tools"]:
            assert tool_name in TOOL_NAMES
    assert "english_wordbook_add" in by_name["单词讲解"]["instruction"]
    assert "english_wordbook_review" in by_name["背单词"]["instruction"]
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
    assert "english_wordbook" in text
    for seed in ("abandon", "benefit", "curious"):
        assert seed not in text
    entries = [
        row
        for row in plugin_registry.prompt_fragment_entries("chat")
        if row["plugin_id"] == PLUGIN_ID
    ]
    assert len(entries) == 1 and entries[0]["slot"] == "system"
    assert "english_wordbook" in plugin_registry.compose_chat_system_prompt("BASE")


# ---------------------------------------------------------------- P1-1 懒播种（真实入口）


def test_due_entry_lazy_seeds_three_words_once(db, user, loaded):
    assert loaded.state.get(store.SEED_STATE_NAMESPACE) is None
    text = _tool(loaded, "due")()  # 真实入口
    assert "待复习 2 个词" in text  # abandon 已过期 / benefit 现在到期
    marker = loaded.state.get(store.SEED_STATE_NAMESPACE)
    assert marker["done"] is True and marker["seeded"] == 3
    rows = loaded.data.list(NAMESPACE, limit=100)
    assert {row["payload"]["word"] for row in rows} == {"abandon", "benefit", "curious"}
    assert any("已播种 3 个示例词" in message for message in _messages())

    # 再访问不重复播种
    assert "共 3 个词" in _tool(loaded, "stats")()
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 3


def test_stats_entry_lazy_seeds(db, user, loaded):
    text = _tool(loaded, "stats")()  # 空词本上的真实入口
    assert "共 3 个词，待复习 2 个，今天新学 3 个" in text
    assert loaded.state.get(store.SEED_STATE_NAMESPACE)["seeded"] == 3


def test_words_route_entry_lazy_seeds(db, user, loaded):
    listed = _route(loaded, "/words")(limit=10, cursor="")
    assert listed["ok"] is True
    assert listed["count"] == 3
    words = {card["word"] for card in listed["words"]}
    assert words == {"abandon", "benefit", "curious"}
    assert loaded.state.get(store.SEED_STATE_NAMESPACE)["seeded"] == 3


def test_lazy_seed_skips_when_words_exist(db, user, loaded):
    _tool(loaded, "add")(word="focus", meaning="专注")
    _tool(loaded, "stats")()
    marker = loaded.state.get(store.SEED_STATE_NAMESPACE)
    assert marker["done"] is True and marker["seeded"] == 0
    assert marker["reason"] == "existing_words"
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 1


def test_lazy_seed_marker_prevents_reseed_after_clear(db, user, loaded):
    _tool(loaded, "stats")()  # 播种 3 个
    rows = loaded.data.list(NAMESPACE, limit=100)
    for row in rows:
        loaded.data.delete(NAMESPACE, row["record_id"])
    assert "共 0 个词" in _tool(loaded, "stats")()
    marker = loaded.state.get(store.SEED_STATE_NAMESPACE)
    assert marker["seeded"] == 3  # 清空后也不复活示例词


def test_logged_out_entries_do_not_seed_or_raise(db, anonymous, loaded):
    texts = [_tool(loaded, "due")(), _tool(loaded, "stats")()]
    for text in texts:
        assert "登录" in text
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
    due_text = _tool(loaded, "due")()  # 第一次：abandon 写成，benefit 失败
    assert "待复习 1 个词" in due_text  # 只有写成功的 abandon
    marker = loaded.state.get(store.SEED_STATE_NAMESPACE)
    assert marker["done"] is False and marker["seeding"] is True
    assert len(loaded.data.list(NAMESPACE, limit=100)) == 1

    due_text = _tool(loaded, "due")()  # 第二次：按 seeding 标记补齐
    assert "待复习 2 个词" in due_text  # abandon + benefit（curious 明天才到期）
    marker = loaded.state.get(store.SEED_STATE_NAMESPACE)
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
    assert "共 600 个词，待复习 600 个" in _tool(loaded, "stats")()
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


# ---------------------------------------------------------------- 工具：add


def test_add_tool_creates_full_card(db, user, loaded):
    text = _tool(loaded, "add")(
        word="Abandon",
        meaning="放弃；抛弃",
        phonetic="/əˈbændən/",
        example="Never abandon your dreams.",
    )
    assert "已加入生词本" in text and "放弃；抛弃" in text
    card = loaded.data.get(NAMESPACE, store.record_id_for("abandon"))
    assert card["word"] == "Abandon"
    assert card["meaning"] == "放弃；抛弃"
    assert card["phonetic"] == "/əˈbændən/"
    assert card["example"] == "Never abandon your dreams."
    assert card["added_at"] and card["due_at"]
    assert card["ease"] == 2.5
    assert card["reviews"] == 0 and card["last_result"] == ""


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
    assert after["due_at"] == before["due_at"]
    assert after["added_at"] == before["added_at"]


# ---------------------------------------------------------------- 工具：due / review / stats


def test_due_tool_returns_only_overdue_words(db, user, loaded):
    add = _tool(loaded, "add")
    review = _tool(loaded, "review")
    add(word="alpha", meaning="阿尔法")
    add(word="beta", meaning="贝塔")
    add(word="gamma", meaning="伽马")
    review(word="beta", rating="easy")

    text = _tool(loaded, "due")()
    assert "待复习 2 个词" in text
    assert "alpha" in text and "gamma" in text
    assert "beta" not in text
    assert "待复习 1 个词" in _tool(loaded, "due")(limit=1)


def test_due_tool_says_no_due_words_when_all_scheduled(db, user, loaded):
    add = _tool(loaded, "add")
    review = _tool(loaded, "review")
    add(word="alpha", meaning="阿尔法")
    review(word="alpha", rating="easy")
    assert "没有到期的生词" in _tool(loaded, "due")()


def test_review_tool_schedules_by_rating_and_tracks_ease(db, user, loaded):
    add = _tool(loaded, "add")
    review = _tool(loaded, "review")
    add(word="focus", meaning="专注")
    key = store.record_id_for("focus")

    assert "已记录复习" in review(word="focus", rating="hard")
    card = loaded.data.get(NAMESPACE, key)
    assert card["reviews"] == 1 and card["last_result"] == "hard"
    assert card["ease"] == 2.45
    assert abs(_due_minutes(card) - 24 * 60) < 10

    review(word="focus", rating="again")
    card = loaded.data.get(NAMESPACE, key)
    assert card["reviews"] == 2 and card["last_result"] == "again"
    assert card["ease"] == 2.25
    assert abs(_due_minutes(card) - 10) < 5

    review(word="FOCUS", rating="EASY")
    card = loaded.data.get(NAMESPACE, key)
    assert card["reviews"] == 3 and card["last_result"] == "easy"
    assert card["ease"] == 2.35
    assert abs(_due_minutes(card) - 3 * 24 * 60) < 10


def test_review_tool_errors_are_readable(db, user, loaded):
    review = _tool(loaded, "review")
    bad_rating = review(word="focus", rating="perfect")
    assert "again" in bad_rating and "hard" in bad_rating and "easy" in bad_rating
    missing = review(word="ghost", rating="easy")
    assert "没有" in missing and "english_wordbook_add" in missing


def test_stats_tool_counts_total_due_and_new_words(db, user, loaded):
    add = _tool(loaded, "add")
    add(word="alpha", meaning="阿尔法")
    add(word="beta", meaning="贝塔")
    assert "共 2 个词，待复习 2 个，今天新学 2 个" in _tool(loaded, "stats")()
    _tool(loaded, "review")(word="beta", rating="easy")
    assert "共 2 个词，待复习 1 个，今天新学 2 个" in _tool(loaded, "stats")()


def test_tools_degrade_readably_when_logged_out(db, anonymous, loaded):
    texts = [
        _tool(loaded, "add")(word="apple", meaning="苹果"),
        _tool(loaded, "due")(),
        _tool(loaded, "review")(word="apple", rating="easy"),
        _tool(loaded, "stats")(),
    ]
    for text in texts:
        assert "登录" in text, text
        assert isinstance(text, str)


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
        # 全部 overdue（含几天前的逾期），验证 due_today 是“所有待复习”而不是自然日
        card["due_at"] = "2026-12-01T00:00:00+00:00"
        loaded.data.set(NAMESPACE, store.record_id_for(word), card)

    monkeypatch.setattr(store, "now_utc", lambda: fixed_now)
    data = store.stats_data(loaded)
    assert data["total"] == 4
    assert data["learned_today"] == 2  # today_z + today_naive（UTC 日界）
    assert data["due_today"] == 4  # 几天前的逾期也算“待复习”


def test_stats_treats_bad_due_at_as_due_like_due_queue(db, user, loaded):
    """``due`` 把坏/missing ``due_at`` 当立即到期，``stats`` 必须同口径（P3-5）。"""
    now = datetime.now(timezone.utc)
    card = store.build_card("bad_due", "坏数据", now=now, due_at=now)
    card["due_at"] = "not-a-timestamp"
    loaded.data.set(NAMESPACE, store.record_id_for("bad_due"), card)
    data = store.stats_data(loaded)
    assert data["total"] == 1 and data["due_today"] == 1
    assert "bad_due" in _tool(loaded, "due")()


# ---------------------------------------------------------------- P2-5 真实账号 / 隔离


def test_real_user_context_writes_to_account_db(db, user, loaded):
    assert user_context.current_user_key() == user
    _tool(loaded, "add")(word="focus", meaning="专注")
    account_db = config.user_dir(user) / "zhishi.db"
    assert account_db.is_file()
    with SessionLocal() as session:
        rows = session.query(PluginData).filter_by(plugin_id=PLUGIN_ID).all()
        assert len(rows) == 1
        assert rows[0].record_id == store.record_id_for("focus")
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
    finally:
        switch_user(user, persist=False)
    words = [row["payload"]["word"] for row in loaded.data.list(NAMESPACE)]
    assert words == ["alpha"]


# ---------------------------------------------------------------- 路由（handler + HTTP）


def test_routes_return_json_with_pagination(db, user, loaded):
    add = _tool(loaded, "add")
    for word in ("alpha", "beta", "gamma"):
        add(word=word, meaning=f"{word} 的释义")
    list_words = _route(loaded, "/words")
    first = list_words(limit=2, cursor="")
    json.dumps(first, ensure_ascii=False)
    assert first["ok"] is True and first["count"] == 2 and first["next_cursor"]
    second = list_words(limit=2, cursor=first["next_cursor"])
    assert second["ok"] is True and second["count"] == 1
    assert second["next_cursor"] is None
    stats = _route(loaded, "/stats")()
    json.dumps(stats, ensure_ascii=False)
    assert stats["ok"] is True and stats["total"] == 3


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
    assert loaded.state.get(store.SEED_STATE_NAMESPACE)["seeded"] == 3

    stats = http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/stats")
    assert stats.status_code == 200
    assert stats.json()["total"] == 3

    # FastAPI 参数解析：非法 limit → 422；正常分页
    assert (
        http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/words?limit=abc").status_code
        == 422
    )
    page = http_client.get(f"/api/v1/plugins/{PLUGIN_ID}/words?limit=1").json()
    assert page["count"] == 1 and page["next_cursor"]


# ---------------------------------------------------------------- 生命周期 / P2-2


def test_install_hook_seeds_first_install_and_skips_upgrade(db, user, loaded):
    report = plugin_registry.run_lifecycle(PLUGIN_ID, "install", {"first_install": True})
    assert report["ok"] is True, report
    marker = loaded.state.get(store.SEED_STATE_NAMESPACE)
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
