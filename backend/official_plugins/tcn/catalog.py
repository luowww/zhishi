"""随插件打包的 21 学科知识图谱资产加载（节点、先修边、跨学科边）。"""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

from .domain_labels import ALL_DOMAINS, DOMAIN_LABELS

ASSETS_DIR = Path(__file__).resolve().parent / "assets"
DOMAINS_DIR = ASSETS_DIR / "domains"


@lru_cache(maxsize=32)
def load_domain_graph(domain: str) -> dict:
    path = DOMAINS_DIR / f"{domain}.json"
    if not path.is_file():
        return {"domain": domain, "domain_label": DOMAIN_LABELS.get(domain, domain), "nodes": [], "inner_edges": [], "cross_edges": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    return {
        "domain": domain,
        "domain_label": DOMAIN_LABELS.get(domain, domain),
        "nodes": list(data.get("nodes") or []),
        "inner_edges": list(data.get("inner_edges") or []),
        "cross_edges": list(data.get("cross_edges") or []),
    }


@lru_cache(maxsize=1)
def all_nodes_index() -> dict[str, dict]:
    """node_id → {id, name, domain, domain_label}。"""
    out: dict[str, dict] = {}
    for domain in ALL_DOMAINS:
        graph = load_domain_graph(domain)
        for node in graph["nodes"]:
            nid = str(node.get("id") or "").strip()
            if not nid:
                continue
            out[nid] = {
                "id": nid,
                "name": str(node.get("name") or nid.split(":", 1)[-1]),
                "domain": domain,
                "domain_label": graph["domain_label"],
            }
    return out


@lru_cache(maxsize=1)
def domain_catalog() -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for domain in ALL_DOMAINS:
        out[domain] = list(load_domain_graph(domain)["nodes"])
    return out


def is_valid_domain(domain: str | None) -> bool:
    return str(domain or "").strip() in DOMAIN_LABELS


#: 交接文档示例里出现的旧节点 ID → 当前真实图谱 ID（只做查询兼容，不参与上报）
NODE_ID_ALIASES = {
    "higher_math:0/0型不定式极限": "higher_math:0/0型不定式",
}


def resolve_node_id(node_id: str) -> str:
    key = str(node_id or "").strip()
    return NODE_ID_ALIASES.get(key, key)


def node_info(node_id: str) -> dict | None:
    key = resolve_node_id(node_id)
    return all_nodes_index().get(key)


def node_name(node_id: str) -> str:
    info = node_info(node_id)
    if info:
        return info["name"]
    return str(node_id or "").split(":", 1)[-1]


def domain_of(node_id: str) -> str:
    info = node_info(node_id)
    if info:
        return info["domain"]
    return str(node_id or "").split(":", 1)[0]
