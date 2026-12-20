"""L5：图谱资产健康、悬空边清洗与文案回归。"""

from __future__ import annotations

import json
from pathlib import Path

from official_plugins.tcn.catalog import load_domain_graph
from official_plugins.tcn.domain_labels import ALL_DOMAINS

PLUGIN_DIR = Path(__file__).resolve().parent.parent / "official_plugins" / "tcn"


def test_all_domain_assets_parse_and_have_no_self_loops():
    for domain in ALL_DOMAINS:
        graph = load_domain_graph(domain)
        ids = {n["id"] for n in graph["nodes"]}
        assert ids, domain
        assert all(n["id"].startswith(domain + ":") for n in graph["nodes"]), domain
        for edge in graph["inner_edges"]:
            assert edge["source"] in ids and edge["target"] in ids, (domain, edge)
            assert edge["source"] != edge["target"], (domain, edge)
        for edge in graph["cross_edges"]:
            assert edge["source"] != edge["target"], (domain, edge)


def test_graph_cleans_dangling_edges():
    from official_plugins.tcn import analytics, bridge

    def fake(method, url, headers, body, timeout):
        if url.endswith("/api/v1/kt/summary"):
            return 200, json.dumps({"user_hash": "h", "total_steps": 1, "domain_summary": []})
        if "/api/v1/kt/gaps" in url:
            return 200, json.dumps({"gaps": []})
        if "/api/v1/kt/vulnerabilities" in url:
            return 200, json.dumps({"vulnerabilities": []})
        if "/api/v1/kt/lvr-alert" in url:
            return 200, json.dumps({"violations": []})
        if url.endswith("/api/v1/kt/states"):
            return 200, "{}"
        if "/api/v1/kb/documents" in url:
            return 200, json.dumps({"documents": []})
        if "/v1/user/report/h" in url:
            return 200, json.dumps({"nodes": {}})
        return 404, "{}"

    bridge._token_override = "tok"
    bridge._base_url = lambda: "http://cloud.test"  # type: ignore[assignment]
    bridge._transport = fake
    bridge.cache_clear(None)
    try:
        graph = analytics.get_graph(None, "higher_math")
        ids = {n["id"] for n in graph["nodes"]}
        assert all(e["source"] in ids and e["target"] in ids for e in graph["edges"])
        assert len(graph["nodes"]) >= 200
    finally:
        bridge._token_override = None
        bridge._transport = None
        bridge.cache_clear(None)


def test_no_stale_copy_in_plugin_sources():
    forbidden = ("仅覆盖 4 个学科", "本地刷题记录不会计入", "知拾官方", "zhi shi")
    for path in PLUGIN_DIR.rglob("*"):
        if not path.is_file() or path.suffix not in {".py", ".json", ".md"}:
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        for word in forbidden:
            assert word not in text, (path.name, word)
