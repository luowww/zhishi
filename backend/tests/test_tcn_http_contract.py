"""L2：HTTP 接口契约、空画像防泄露、含 `/` node_id、自检与核验校验。"""

from __future__ import annotations

import json

import pytest

from src.core.errors import AppError
from src.plugins.api import PluginAPI

import official_plugins.tcn as tcn_plugin
from official_plugins.tcn import analytics, bridge, sync

SUMMARY = {
    "user_hash": "uhash_fixture", "total_steps": 5, "overall_mastery": 0.55,
    "global_lvr": 0.12, "lvr_level": "normal", "computed_at": "2026-12-17T10:30:00Z",
    "last_active_node": "higher_math:洛必达法则",
    "domain_summary": [{"domain": "higher_math", "mastery_avg": 0.6, "node_count": 233, "visited_count": 3}],
}
GAPS = {"gaps": [{"node_id": "higher_math:洛必达法则", "domain": "higher_math", "mastery": 0.38, "children_count": 3, "is_visited": True}]}
VULN = {"vulnerabilities": [{"node_id": "higher_math:微分中值定理", "mastery": 0.81, "fragility_score": 0.62, "weak_prerequisites": [{"node_id": "higher_math:洛必达法则", "mastery": 0.38}]}]}
LVR = {"global_lvr": 0.12, "lvr_level": "normal", "violations": [{"parent_node": "higher_math:洛必达法则", "child_node": "higher_math:微分中值定理", "parent_mastery": 0.38, "child_mastery": 0.81, "gap": 0.43}]}
STATES = {"higher_math:洛必达法则": 0.38, "higher_math:微分中值定理": 0.81, "higher_math:0/0型不定式": 0.42}
REPORT = {"nodes": {k: {"mastery": v, "visited": True, "confidence": 0.7, "attempts": 3, "correct": 1, "wrong": 2} for k, v in STATES.items()}}


def _fake_transport(empty=False, fail=False):
    def fake(method, url, headers, body, timeout):
        if fail:
            return 503, '{"detail":"TCN 引擎不可达"}'
        if url.endswith("/api/v1/kt/summary"):
            data = dict(SUMMARY)
            if empty:
                data.update({"total_steps": 0, "overall_mastery": None, "global_lvr": 0, "lvr_level": "normal", "domain_summary": []})
            return 200, json.dumps(data)
        if empty:
            if "/api/v1/kt/gaps" in url:
                return 200, json.dumps({"gaps": []})
            if "/api/v1/kt/vulnerabilities" in url:
                return 200, json.dumps({"vulnerabilities": []})
            if "/api/v1/kt/lvr-alert" in url:
                return 200, json.dumps({"violations": []})
            if url.endswith("/api/v1/kt/states"):
                return 200, "{}"
        if "/api/v1/kt/gaps" in url:
            return 200, json.dumps(GAPS)
        if "/api/v1/kt/vulnerabilities" in url:
            return 200, json.dumps(VULN)
        if "/api/v1/kt/lvr-alert" in url:
            return 200, json.dumps(LVR)
        if url.endswith("/api/v1/kt/states"):
            return 200, json.dumps(STATES)
        if "/api/v1/kb/documents" in url:
            return 200, json.dumps({"documents": [{"id": "d1", "tcn_domain": "higher_math"}]})
        if "/v1/user/report/uhash_fixture" in url:
            return 200, json.dumps(REPORT)
        if method == "POST" and url.endswith("/v1/user/predict"):
            return 200, "{}"
        return 404, '{"detail":"not found"}'
    return fake


@pytest.fixture()
def env(monkeypatch):
    bridge._token_override = "tok"
    monkeypatch.setattr(bridge, "_base_url", lambda: "http://cloud.test")
    monkeypatch.setattr(bridge, "_tcn_base_url", lambda: "http://tcn.test")
    monkeypatch.delenv("TCN_API_KEY", raising=False)
    bridge.cache_clear(None)
    bridge._USER_HASH_CACHE.clear()
    bridge._DOC_CACHE.clear()
    sync.reset_state()
    yield
    bridge.cache_clear(None)
    bridge._token_override = None
    sync.reset_state()


def _handler(path: str):
    api = PluginAPI("tcn", permissions=["events"], trust_basis="official")
    tcn_plugin.register(api)
    for p, fn, _m in api.routes:
        if p == path:
            return fn
    raise AssertionError(path)


def test_summary_normal_and_only_user_related(env, monkeypatch):
    bridge._transport = _fake_transport()
    data = analytics.get_summary(None)
    assert data["total_steps"] == 5 and data["overall_mastery"] == 0.55
    assert data["lvr_level"] == "none"
    assert [d["domain"] for d in data["domain_summary"]] == ["higher_math"]
    all_data = analytics.get_summary(None, only_user_related=False)
    assert len(all_data["domain_summary"]) == 21


def test_empty_profile_never_leaks_default_nodes(env, monkeypatch):
    bridge._transport = _fake_transport(empty=True)
    data = analytics.get_summary(None)
    assert data["total_steps"] == 0 and data["overall_mastery"] is None and data["lvr_level"] == "none"
    assert analytics.get_gaps(None) == {"total": 0, "items": []}
    assert analytics.get_vulnerabilities(None) == {"total": 0, "items": []}
    lvr = analytics.get_lvr(None)
    assert lvr["total"] == 0 and lvr["items"] == []


def test_vulnerability_field_normalization(env, monkeypatch):
    bridge._transport = _fake_transport()
    data = analytics.get_vulnerabilities(None)
    item = data["items"][0]
    assert item["vulnerability_score"] == 0.62
    assert item["weak_prereqs"][0]["node_id"] == "higher_math:洛必达法则"


def test_graph_contract_and_slash_node(env, monkeypatch):
    bridge._transport = _fake_transport()
    graph = analytics.get_graph(None, "higher_math")
    assert graph["domain"] == "higher_math" and len(graph["nodes"]) == 233 and graph["edges"]
    unseen = next(n for n in graph["nodes"] if not n["visited"])
    assert unseen["mastery"] is None and unseen["status"] == "unseen"
    only = analytics.get_graph(None, "higher_math", only_visited=True)
    ids = {n["id"] for n in only["nodes"]}
    assert all(e["source"] in ids and e["target"] in ids for e in only["edges"])
    node = analytics.get_node(None, "higher_math:0/0型不定式极限")
    assert node["id"] == "higher_math:0/0型不定式"
    with pytest.raises(AppError) as exc:
        analytics.get_graph(None, "invalid_xxx")
    assert exc.value.code == "INVALID_DOMAIN" and exc.value.status_code == 400


def test_node_not_found(env, monkeypatch):
    bridge._transport = _fake_transport()
    with pytest.raises(AppError) as exc:
        analytics.get_node(None, "higher_math:不存在节点")
    assert exc.value.status_code == 404 and exc.value.code == "NODE_NOT_FOUND"


def test_unlogged_returns_401(env, monkeypatch):
    bridge._token_override = ""
    with pytest.raises(AppError) as exc:
        analytics.get_summary(None)
    assert exc.value.status_code == 401 and exc.value.code == "AUTH_REQUIRED"


def test_sandbox_returns_403_and_sync_mode(env):
    api = PluginAPI("tcn", permissions=["events"], trust_basis="explicit")
    with pytest.raises(AppError) as exc:
        analytics.get_summary(api)
    assert exc.value.status_code == 403 and exc.value.code == "SANDBOX_RESTRICTED"
    status = sync.sync_status(api)
    assert status["mode"] == "sandbox_restricted" and status["service_ok"] is False


def test_sync_status_and_check_structured(env, monkeypatch):
    bridge._transport = _fake_transport()
    status = sync.sync_status(None)
    assert status["mode"] == "ok" and status["logged_in"] is True
    checked = sync.check(None)
    assert isinstance(checked.get("covered_domains"), list) and "higher_math" in checked["covered_domains"]


def test_verify_rejects_manual_override(env):
    with pytest.raises(AppError) as exc:
        sync.verify(None, {"node_id": "higher_math:洛必达法则", "outcome": "pass", "evidence_type": "manual"})
    assert exc.value.status_code == 422 and exc.value.code == "INVALID_VERIFY"
    with pytest.raises(AppError) as exc2:
        sync.verify(None, {"node_id": "higher_math:洛必达法则", "outcome": "pass", "evidence_type": "tina_check", "mastery": 1.0})
    assert exc2.value.status_code == 422
