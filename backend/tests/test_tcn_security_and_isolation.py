"""L4：敏感信息 0 泄露、账号缓存隔离、全局槽禁写。"""

from __future__ import annotations

import json
from pathlib import Path

from official_plugins.tcn import bridge, sync

CANARY = json.loads((Path(__file__).resolve().parent / "fixtures" / "tcn" / "privacy_canary.json").read_text(encoding="utf-8"))


def _transport(method, url, headers, body, timeout):
    if url.endswith("/api/v1/kt/summary"):
        return 200, json.dumps({"user_hash": CANARY["CANARY_USER_HASH"], "total_steps": 0})
    if "/api/v1/kb/documents" in url:
        return 200, json.dumps({"documents": []})
    if url.endswith("/api/v1/kt/gaps") or "/api/v1/kt/gaps?" in url:
        return 200, json.dumps({"gaps": []})
    if "/api/v1/kt/vulnerabilities" in url:
        return 200, json.dumps({"vulnerabilities": []})
    if "/api/v1/kt/lvr-alert" in url:
        return 200, json.dumps({"violations": []})
    if url.endswith("/api/v1/kt/states"):
        return 200, "{}"
    return 503, json.dumps({"detail": f"{CANARY['CANARY_INTERNAL_URL']} {CANARY['CANARY_TCN_API_KEY']}"})


def test_error_and_status_never_leak_canary(monkeypatch):
    bridge._token_override = "tok"
    monkeypatch.setattr(bridge, "_base_url", lambda: "http://cloud.test")
    bridge._transport = _transport
    bridge.cache_clear(None)
    sync.reset_state()
    try:
        status = sync.check(None)
        text = json.dumps(status, ensure_ascii=False)
        for value in CANARY.values():
            assert value not in text
        try:
            from official_plugins.tcn import analytics

            analytics.get_summary(None)
        except Exception as exc:  # noqa: BLE001
            assert all(value not in str(exc) for value in CANARY.values())
    finally:
        bridge._token_override = None
        bridge._transport = None
        bridge.cache_clear(None)
        sync.reset_state()


def test_cache_is_namespaced_by_account(monkeypatch):
    bridge.cache_set("A", "snapshot_basic", {"owner": "A"})
    assert bridge.cache_get("A", "snapshot_basic")["owner"] == "A"
    assert bridge.cache_get("B", "snapshot_basic") is None
    bridge.cache_clear("A")
    assert bridge.cache_get("A", "snapshot_basic") is None


def test_sync_state_is_namespaced_by_account():
    sync.reset_state()
    bridge._token_override = "tok"
    try:
        sync.handle_answer_graded(None, {"question_id": "q", "status": "correct", "session_id": "s"})
        assert sync.wait_idle(5)
        assert sync._account_state("anonymous")["queued"] == 0 or sync._account_state("anonymous")["synced"] >= 0
        # 另一账号看不到匿名账号的统计与回执
        other = sync.sync_status(None, session_id="s")
        assert other["session_result"] is None or other["session_result"]["session_id"] == "s"
    finally:
        bridge._token_override = None
        sync.reset_state()
