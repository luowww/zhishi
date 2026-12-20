"""题目 tags ↔ TCN 节点匹配器（上报与反查共用的唯一纯函数模块）。

严格遵循交接文档 §4.2：
1. 文档学科非法 → skipped_unsupported_domain；tags 为空 → skipped_no_node；
2. 显式 `domain:node_name` 精确命中；
3. 规范化后的精确名 / 显式别名表（短词如「导数」只能走别名表指向基础概念节点）；
4. 仅 len(normalized_tag) >= 4 才允许受限子串匹配，禁止泛化短词误配；
5. 多学科候选且文档未指定学科 → 歧义宁跳过。
"""

from __future__ import annotations

import unicodedata
from functools import lru_cache
from typing import Iterable

from .catalog import all_nodes_index, is_valid_domain

SKIPPED_NO_NODE = "skipped_no_node"
SKIPPED_UNSUPPORTED = "skipped_unsupported_domain"
MATCHED = "matched"

#: 短词黑名单：必须靠精确节点名或显式别名，不能参与子串模糊匹配。
SHORT_WORDS = frozenset(
    {
        "导数", "极限", "函数", "矩阵", "概率", "图", "树", "集合", "积分", "微分",
        "方程", "向量", "级数", "连续", "排列", "组合", "关系", "逻辑", "定理", "公式",
    }
)

#: 显式别名表（规范化 key → 节点 id）；避免「导数 → 偏导数」这类泛化误配。
EXPLICIT_ALIASES: dict[str, str] = {
    "导数": "higher_math:导数概念",
    "极限": "higher_math:函数极限",
    "0/0型不定式": "higher_math:0/0型不定式极限",
    "0/0型": "higher_math:0/0型不定式极限",
}

_SUFFIXES = ("的概念", "的定义", "基本原理", "原理", "基本方法", "方法")


def normalize_tag(value: object) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).strip().lower()
    text = "".join(ch for ch in text if not ch.isspace())
    text = text.strip("。.,，;；:：!！?？\"'“”‘’()（）[]【】")
    return text


def _strip_suffix(text: str) -> str:
    for suffix in _SUFFIXES:
        if len(text) > len(suffix) + 1 and text.endswith(suffix):
            return text[: -len(suffix)]
    return text


@lru_cache(maxsize=1)
def _indexes():
    """精确名索引：normalized name/suffix → set(node_id)，以及 node_id → name。"""
    info = all_nodes_index()
    exact: dict[str, set[str]] = {}
    short: dict[str, set[str]] = {}
    names: dict[str, str] = {}
    for nid, row in info.items():
        name = normalize_tag(row["name"])
        suffix = normalize_tag(nid.split(":", 1)[-1])
        names[nid] = name
        for token in {name, suffix, _strip_suffix(name), _strip_suffix(suffix)}:
            if token:
                exact.setdefault(token, set()).add(nid)
        if len(name) >= 2:
            short.setdefault(name, set()).add(nid)
    return exact, names, info


def _pick(candidates: set[str], doc_domain: str | None, preferred: Iterable[str] | None) -> str | None:
    ids = [nid for nid in candidates if nid in all_nodes_index()]
    if not ids:
        return None
    if doc_domain and is_valid_domain(doc_domain):
        ids = [nid for nid in ids if nid.startswith(doc_domain + ":")]
    elif not doc_domain and preferred:
        pref = set(preferred)
        narrowed = [nid for nid in ids if nid.split(":", 1)[0] in pref]
        if narrowed:
            ids = narrowed
    domains = {nid.split(":", 1)[0] for nid in ids}
    if len(domains) > 1:
        return None  # 歧义：宁跳过不乱配
    if not ids:
        return None
    # 同一学科多候选时优先短名（更基础）再按 id 稳定排序
    return sorted(ids, key=lambda nid: (len(all_nodes_index()[nid]["name"]), nid))[0]


def match_tags(
    tags: Iterable[object] | None,
    *,
    document_domain: str | None = None,
    preferred_domains: Iterable[str] | None = None,
) -> dict:
    """返回 {node_id, reason, matched_tag}。tags 任意可迭代。"""
    doc_domain = str(document_domain or "").strip() or None
    if doc_domain and not is_valid_domain(doc_domain):
        return {"node_id": None, "reason": SKIPPED_UNSUPPORTED, "matched_tag": None}
    raw_tags = [str(tag).strip() for tag in (tags or []) if str(tag).strip()]
    if not raw_tags:
        return {"node_id": None, "reason": SKIPPED_NO_NODE, "matched_tag": None}

    info = all_nodes_index()
    exact, names, _info = _indexes()

    # 第 1 级：带前缀节点 ID 精确命中
    for tag in raw_tags:
        clean = unicodedata.normalize("NFKC", tag).strip()
        if ":" in clean and clean in info:
            nid = clean
            if doc_domain and is_valid_domain(doc_domain) and not nid.startswith(doc_domain + ":"):
                continue
            return {"node_id": nid, "reason": MATCHED, "matched_tag": tag}

    # 第 2 级：显式别名 + 精确名（含去可选后缀）
    for tag in raw_tags:
        norm = normalize_tag(tag)
        if not norm:
            continue
        alias_id = EXPLICIT_ALIASES.get(norm)
        if alias_id and alias_id in info:
            if not (doc_domain and is_valid_domain(doc_domain) and not alias_id.startswith(doc_domain + ":")):
                return {"node_id": alias_id, "reason": MATCHED, "matched_tag": tag}
        candidates = set(exact.get(norm, set())) | set(exact.get(_strip_suffix(norm), set()))
        picked = _pick(candidates, doc_domain, preferred_domains)
        if picked:
            return {"node_id": picked, "reason": MATCHED, "matched_tag": tag}

    # 第 3 级：受限子串匹配（短词禁止）
    for tag in raw_tags:
        norm = normalize_tag(tag)
        if len(norm) < 4 or norm in SHORT_WORDS:
            continue
        candidates: set[str] = set()
        for nid, node_norm in names.items():
            if len(node_norm) < 4 and node_norm not in norm:
                # 允许中文 2-3 字节点名被更长的 tag 完全包含
                if not (len(node_norm) >= 2 and node_norm in norm):
                    continue
            if norm in node_norm or (len(node_norm) >= 2 and node_norm in norm):
                candidates.add(nid)
        picked = _pick(candidates, doc_domain, preferred_domains)
        if picked:
            return {"node_id": picked, "reason": MATCHED, "matched_tag": tag}

    return {"node_id": None, "reason": SKIPPED_NO_NODE, "matched_tag": None}


def match_question(
    tags: Iterable[object] | None,
    *,
    document_domain: str | None = None,
    preferred_domains: Iterable[str] | None = None,
) -> str | None:
    return match_tags(tags, document_domain=document_domain, preferred_domains=preferred_domains)["node_id"]
