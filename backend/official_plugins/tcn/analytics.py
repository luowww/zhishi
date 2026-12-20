"""TCN 认知诊断只读分析：summary / gaps / vulnerabilities / lvr / graph / node / footprint。"""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from src.core.errors import AppError

from . import bridge
from .catalog import all_nodes_index, domain_of, is_valid_domain, load_domain_graph, node_info, node_name, resolve_node_id
from .domain_labels import ALL_DOMAINS, DOMAIN_LABELS, domain_label, normalize_lvr_level
from .node_matcher import SKIPPED_UNSUPPORTED, match_tags
from .state_classifier import node_view

STATUS_RANK = {"unseen": 0, "mastered": 1, "verify": 2, "familiar": 3, "risk": 4}


def _truthy(value: Any) -> bool:
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def _safe_call(fn, default):
    try:
        return fn()
    except AppError as exc:
        if exc.status_code == 404:
            return default
        raise


def _float_or_none(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _int_or(value: Any, default: int = 0) -> int:
    if isinstance(value, bool) or value is None:
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _domain_error(domain: str) -> AppError:
    return AppError(f"不支持的学科：{domain}", status_code=400, code="INVALID_DOMAIN")


def _parse_bool(value: Any, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    return _truthy(value)


def _dedupe_domain(domain: str | None) -> str | None:
    value = str(domain or "").strip()
    return value or None


def _report_nodes(report: dict) -> dict[str, dict]:
    nodes = report.get("nodes") if isinstance(report.get("nodes"), dict) else {}
    out: dict[str, dict] = {}
    for nid, row in nodes.items():
        if isinstance(row, dict):
            out[str(nid)] = row
    return out


_SNAPSHOT_LOCKS: dict[str, threading.Lock] = {}
_SNAPSHOT_LOCKS_GUARD = threading.Lock()


def _snapshot_lock(account: str) -> threading.Lock:
    with _SNAPSHOT_LOCKS_GUARD:
        return _SNAPSHOT_LOCKS.setdefault(account, threading.Lock())


def build_snapshot(api=None, *, refresh: bool = False, include_report: bool = False) -> dict:
    """按账号串行构建快照，避免前端并发 5 个请求把上游打 5 遍。"""
    # 轻量快照（summary）与完整快照（gaps/graph 等）分开串行，避免前端并发时
    # summary 被 1116 节点 report 的构建阻塞，导致前端先判成 offline。
    lock = _snapshot_lock(f"{bridge.current_account_key()}:{'full' if include_report else 'basic'}")
    with lock:
        return _build_snapshot_unlocked(api, refresh=refresh, include_report=include_report)


def _build_snapshot_unlocked(api=None, *, refresh: bool = False, include_report: bool = False) -> dict:
    """构建只读快照。

    - 默认不拉取 1116 节点的 /v1/user/report（大响应，只在需要逐节点掌握度的
      graph / node / footprint / verify 时拉取），summary/gaps/vulns/lvr 用轻量依赖；
    - 缓存按账号隔离，TTL 10s；写入成功后由 sync 清空。
    """
    account = bridge.current_account_key()
    cache_name = "snapshot_full" if include_report else "snapshot_basic"
    if not refresh:
        cached = bridge.cache_get(account, cache_name)
        if cached is not None:
            return cached
        if not include_report:
            full = bridge.cache_get(account, "snapshot_full")
            if full is not None:
                return full

    bridge.require_token(api)
    # 上游请求互不依赖：并发拉取，避免前端 5 个组件各打一遍、也缩短单次快照耗时。
    tasks = {
        "summary": lambda: bridge.fetch_summary_raw(api),
        "docs": lambda: bridge.local_document_domain_map(api),
        "gaps": lambda: bridge.fetch_gaps_raw(200, 0.6, api),
        "vulns": lambda: bridge.fetch_vulnerabilities_raw(200, api),
        "lvr": lambda: bridge.fetch_lvr_raw(100, api),
        "states": lambda: bridge.fetch_states_raw(api),
    }
    if include_report:
        tasks["report"] = lambda: bridge.fetch_report_raw(api)
    with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
        futures = {name: pool.submit(_safe_call, fn, {}) for name, fn in tasks.items()}
        results = {name: future.result() for name, future in futures.items()}
    summary_raw = results.get("summary") or {}
    total_steps = _int_or(summary_raw.get("total_steps"), 0)
    domain_map = results.get("docs") or {}
    docs_domains = sorted({d for d in domain_map.values() if is_valid_domain(d)})
    gaps_raw = results.get("gaps") or {}
    vulns_raw = results.get("vulns") or {}
    lvr_raw = results.get("lvr") or {}
    states_raw = results.get("states") or {}
    report_raw = results.get("report") or {}
    if not total_steps:
        gaps_raw = {"gaps": [], "total_gaps": 0}
        vulns_raw = {"vulnerabilities": [], "total_vulnerabilities": 0}
        lvr_raw = {"violations": [], "total_violations": 0}

    # ---- 本地题目匹配（上报与节点反查同一函数） ----
    local_questions = bridge.local_questions()
    local_answers = bridge.local_answers()
    preferred = docs_domains
    local_stats: dict[str, dict] = {}
    for q in local_questions:
        document_domain = domain_map.get(str(q.get("document_id") or ""))
        result = match_tags(q["tags"], document_domain=document_domain, preferred_domains=preferred)
        nid = result.get("node_id")
        if not nid:
            continue
        entry = local_stats.setdefault(
            nid,
            {
                "attempts": 0,
                "correct": 0,
                "wrong": 0,
                "unknown": 0,
                "last_answered_at": None,
                "matched_question_count": 0,
                "matched_tags": [],
                "question_ids": set(),
            },
        )
        entry["question_ids"].add(q["id"])
        ans = local_answers.get(q["id"])
        if ans:
            entry["correct"] += int(ans.get("correct") or 0)
            entry["wrong"] += int(ans.get("wrong") or 0)
            entry["unknown"] += int(ans.get("unknown") or 0)
            entry["attempts"] += int(ans.get("correct") or 0) + int(ans.get("wrong") or 0) + int(ans.get("unknown") or 0)
            if ans.get("last_answered_at"):
                last = ans["last_answered_at"]
                if not entry["last_answered_at"] or last > entry["last_answered_at"]:
                    entry["last_answered_at"] = last
        for tag in q["tags"]:
            if tag not in entry["matched_tags"]:
                entry["matched_tags"].append(tag)
    for entry in local_stats.values():
        entry["matched_question_count"] = len(entry.pop("question_ids"))
        entry["matched_tags"] = entry["matched_tags"][:20]

    # ---- 上游节点级地图 ----
    report_nodes = _report_nodes(report_raw)
    mastery_map: dict[str, float | None] = {}
    conf_map: dict[str, float | None] = {}
    upstream_evidence: dict[str, dict] = {}
    visited: set[str] = set()
    for nid, row in report_nodes.items():
        mastery_map[nid] = _float_or_none(row.get("mastery"))
        conf_map[nid] = _float_or_none(row.get("confidence"))
        if "visited" in row:
            if row.get("visited"):
                visited.add(nid)
        elif "is_visited" in row:
            if row.get("is_visited"):
                visited.add(nid)
        if any(k in row for k in ("attempts", "correct", "wrong", "unknown")):
            upstream_evidence[nid] = {
                "attempts": _int_or(row.get("attempts"), 0),
                "correct": _int_or(row.get("correct"), 0),
                "wrong": _int_or(row.get("wrong"), 0),
                "unknown": _int_or(row.get("unknown"), 0),
                "last_answered_at": bridge._iso(row.get("last_answered_at")),
            }

    gaps_items = gaps_raw.get("gaps") if isinstance(gaps_raw.get("gaps"), list) else []
    gap_set: set[str] = set()
    gap_map: dict[str, dict] = {}
    for item in gaps_items:
        if not isinstance(item, dict):
            continue
        nid = str(item.get("node_id") or "").strip()
        if not nid:
            continue
        is_visited = item.get("is_visited")
        if total_steps <= 0 or is_visited is False:
            continue
        gap_set.add(nid)
        gap_map[nid] = item
        if is_visited is True:
            visited.add(nid)
        if item.get("mastery") is not None:
            mastery_map[nid] = _float_or_none(item.get("mastery"))
        if item.get("attempts") is not None:
            upstream_evidence.setdefault(nid, {})["attempts"] = _int_or(item.get("attempts"), 0)

    vuln_items = vulns_raw.get("vulnerabilities") if isinstance(vulns_raw.get("vulnerabilities"), list) else []
    vuln_map: dict[str, dict] = {}
    for item in vuln_items:
        if not isinstance(item, dict):
            continue
        nid = str(item.get("node_id") or "").strip()
        if not nid:
            continue
        vuln_map[nid] = item
        visited.add(nid)
        if item.get("mastery") is not None:
            mastery_map[nid] = _float_or_none(item.get("mastery"))

    violations_raw = lvr_raw.get("violations") if isinstance(lvr_raw.get("violations"), list) else []
    violations: list[dict] = []
    blocking_parents: set[str] = set()
    for item in violations_raw:
        if not isinstance(item, dict):
            continue
        parent_id = str(item.get("parent_node") or item.get("parent_id") or "").strip()
        child_id = str(item.get("child_node") or item.get("child_id") or "").strip()
        if not parent_id or not child_id:
            continue
        violations.append(item)
        blocking_parents.add(parent_id)
        visited.add(parent_id)
        visited.add(child_id)
        for nid, key in ((parent_id, "parent_mastery"), (child_id, "child_mastery")):
            if item.get(key) is not None:
                mastery_map[nid] = _float_or_none(item.get(key))
    backtrack = lvr_raw.get("backtrack_recommended") if isinstance(lvr_raw.get("backtrack_recommended"), list) else []

    if isinstance(states_raw, dict):
        state_nodes = states_raw.get("states") if isinstance(states_raw.get("states"), dict) else states_raw
        for nid, value in (state_nodes or {}).items():
            if isinstance(value, (int, float)) and not isinstance(value, bool) and str(nid) in all_nodes_index():
                visited.add(str(nid))
                mastery_map.setdefault(str(nid), float(value))

    for nid, entry in local_stats.items():
        if entry["attempts"] > 0:
            visited.add(nid)
    last_active = str(summary_raw.get("last_active_node") or "").strip() or None
    if last_active and total_steps > 0 and last_active in all_nodes_index():
        visited.add(last_active)
    if total_steps <= 0:
        visited = set()
        mastery_map = {}
        conf_map = {}
        local_stats = {}
        gap_set = set()
        vuln_map = {}
        violations = []
        blocking_parents = set()
        backtrack = []

    # 合并本地证据与上游证据
    evidence: dict[str, dict] = {}
    for nid in set(upstream_evidence) | set(local_stats):
        up = upstream_evidence.get(nid, {})
        local = local_stats.get(nid, {})
        if local.get("attempts", 0) > 0:
            correct = local.get("correct", 0)
            wrong = local.get("wrong", 0)
            unknown = local.get("unknown", 0)
            attempts = local.get("attempts", 0)
            last = local.get("last_answered_at")
            source = "local"
        else:
            correct = up.get("correct", 0)
            wrong = up.get("wrong", 0)
            unknown = up.get("unknown", 0)
            attempts = up.get("attempts", 0)
            last = up.get("last_answered_at")
            source = "cloud_only" if nid in visited else "local"
        evidence[nid] = {
            "attempts": int(attempts or 0),
            "correct": int(correct or 0),
            "wrong": int(wrong or 0),
            "unknown": int(unknown or 0),
            "last_answered_at": last,
            "source": source,
        }
    for nid in visited:
        evidence.setdefault(
            nid,
            {"attempts": 0, "correct": 0, "wrong": 0, "unknown": 0, "last_answered_at": None, "source": "cloud_only" if nid not in local_stats else "local"},
        )

    # 学科关联：云端资料归属 + 已访问节点 + 本地证据节点
    related: set[str] = set(docs_domains)
    for nid in visited:
        info = node_info(nid)
        if info:
            related.add(info["domain"])
    for nid in local_stats:
        if local_stats[nid]["attempts"] > 0:
            info = node_info(nid)
            if info:
                related.add(info["domain"])
    raw_domains = summary_raw.get("domain_summary") if isinstance(summary_raw.get("domain_summary"), list) else []
    for item in raw_domains:
        if isinstance(item, dict) and item.get("user_related") is True and item.get("domain"):
            related.add(str(item["domain"]))
        if isinstance(item, dict) and (_int_or(item.get("visited_count"), 0) > 0 or _int_or(item.get("total_steps"), 0) > 0):
            if item.get("domain"):
                related.add(str(item["domain"]))

    snapshot = {
        "account_key": account,
        "total_steps": total_steps,
        "summary_raw": summary_raw,
        "mastery_map": mastery_map,
        "conf_map": conf_map,
        "visited": visited,
        "gap_set": gap_set,
        "gap_map": gap_map,
        "vuln_map": vuln_map,
        "violations": violations,
        "blocking_parents": blocking_parents,
        "backtrack": backtrack,
        "local_stats": local_stats,
        "evidence": evidence,
        "related_domains": related,
        "doc_domains": domain_map,
        "lvr_raw": lvr_raw,
        "updated_at": bridge._iso(summary_raw.get("computed_at") or summary_raw.get("updated_at")) or bridge.now_iso(),
    }
    bridge.cache_set(account, cache_name, snapshot)
    return snapshot


def _node_flags(snap: dict, nid: str) -> tuple[bool, bool, bool]:
    return (
        nid in snap["vuln_map"],
        nid in snap["gap_set"],
        nid in snap["blocking_parents"],
    )


def _point(snap: dict, nid: str) -> dict:
    info = node_info(nid) or {"id": nid, "name": node_name(nid), "domain": domain_of(nid), "domain_label": domain_label(domain_of(nid))}
    local = snap["local_stats"].get(nid) or {}
    is_vuln, is_gap, is_blocking = _node_flags(snap, nid)
    visited = nid in snap["visited"]
    mastery = snap["mastery_map"].get(nid)
    attempts = local.get("attempts")
    if attempts is None:
        attempts = (snap["evidence"].get(nid) or {}).get("attempts", 0)
    view = node_view(
        total_steps=snap["total_steps"],
        node_id=nid,
        name=info["name"],
        mastery=mastery,
        visited=visited,
        confidence=snap["conf_map"].get(nid),
        attempts=attempts,
        correct=local.get("correct", 0) or (snap["evidence"].get(nid) or {}).get("correct", 0),
        wrong=local.get("wrong", 0) or (snap["evidence"].get(nid) or {}).get("wrong", 0),
        unknown=local.get("unknown", 0) or (snap["evidence"].get(nid) or {}).get("unknown", 0),
        is_vulnerability=is_vuln,
        is_gap=is_gap,
        is_lvr_blocking_parent=is_blocking,
    )
    view["domain"] = info["domain"]
    view["domain_label"] = info["domain_label"]
    return view


def _brief_point(snap: dict, nid: str) -> dict:
    p = _point(snap, nid)
    return {k: p[k] for k in ("id", "name", "mastery", "status", "visited")}


def _incoming(snap: dict, domain: str, nid: str) -> list[str]:
    graph = load_domain_graph(domain)
    return [e["source"] for e in graph["inner_edges"] if e.get("target") == nid]


def _outgoing(domain: str, nid: str) -> list[str]:
    graph = load_domain_graph(domain)
    return [e["target"] for e in graph["inner_edges"] if e.get("source") == nid]


# ---------------------------------------------------------------- HTTP 层接口


def get_summary(api=None, *, only_user_related: bool | str = True, refresh: bool | str = False) -> dict:
    refresh_flag = _parse_bool(refresh, False)
    snap = build_snapshot(api, refresh=refresh_flag)
    raw = snap["summary_raw"]
    total_steps = snap["total_steps"]
    overall = _float_or_none(raw.get("overall_mastery")) if total_steps > 0 else None
    global_lvr = _float_or_none(raw.get("global_lvr")) or 0.0
    level = normalize_lvr_level(raw.get("lvr_level"))
    if total_steps <= 0:
        global_lvr = 0.0
        level = "none"

    raw_domains = {str(item.get("domain")): item for item in (raw.get("domain_summary") or []) if isinstance(item, dict) and item.get("domain")}
    only_related = _parse_bool(only_user_related, True)
    out_domains: list[dict] = []
    for domain in ALL_DOMAINS:
        entry = raw_domains.get(domain) or {}
        graph = load_domain_graph(domain)
        node_count = _int_or(entry.get("node_count"), len(graph["nodes"]))
        visited_nodes = [nid for nid in snap["visited"] if nid.startswith(domain + ":")]
        masteries = [snap["mastery_map"].get(nid) for nid in visited_nodes if snap["mastery_map"].get(nid) is not None]
        raw_visited = _int_or(entry.get("visited_count"), 0)
        if total_steps <= 0:
            visited_count = 0
            mastery_avg = None
        else:
            visited_count = raw_visited if raw_visited > 0 else len(visited_nodes)
            raw_avg = _float_or_none(entry.get("mastery_avg"))
            if raw_avg is not None:
                mastery_avg = raw_avg
            elif masteries:
                mastery_avg = sum(masteries) / len(masteries)
            else:
                mastery_avg = None
        gap_count = sum(1 for item in snap["gap_set"] if str(item).startswith(domain + ":"))
        vuln_count = sum(1 for item in snap["vuln_map"] if str(item).startswith(domain + ":"))
        related = domain in snap["related_domains"] or bool(entry.get("user_related"))
        item = {
            "domain": domain,
            "domain_label": domain_label(domain),
            "mastery_avg": mastery_avg,
            "node_count": node_count,
            "visited_count": visited_count,
            "gap_count": gap_count,
            "vulnerability_count": vuln_count,
            "user_related": related,
        }
        if only_related and not related:
            continue
        out_domains.append(item)

    return {
        "overall_mastery": overall,
        "global_lvr": global_lvr,
        "lvr_level": level,
        "total_steps": total_steps,
        "last_active_node": raw.get("last_active_node") if total_steps > 0 else None,
        "updated_at": snap["updated_at"],
        "covered_domains_count": len(ALL_DOMAINS),
        "domain_summary": out_domains,
    }


def get_gaps(api=None, domain: str | None = None, limit: int = 50, threshold: float = 0.6) -> dict:
    dom = _dedupe_domain(domain)
    if dom and not is_valid_domain(dom):
        raise _domain_error(dom)
    limit = max(1, min(200, _int_or(limit, 50)))
    threshold = max(0.0, min(1.0, _float_or_none(threshold) if _float_or_none(threshold) is not None else 0.6))
    snap = build_snapshot(api, include_report=True)
    if snap["total_steps"] <= 0:
        return {"total": 0, "items": []}
    candidate_ids: set[str] = set()
    for nid in snap["visited"]:
        if nid not in all_nodes_index():
            continue
        m = snap["mastery_map"].get(nid)
        if m is not None and m < threshold:
            candidate_ids.add(nid)
    candidate_ids |= snap["gap_set"]
    if dom:
        candidate_ids = {nid for nid in candidate_ids if nid.startswith(dom + ":")}
    items: list[dict] = []
    for nid in candidate_ids:
        if nid not in snap["visited"] or nid not in all_nodes_index():
            continue
        point = _point(snap, nid)
        if point["mastery"] is None or point["mastery"] >= threshold and nid not in snap["gap_set"]:
            continue
        info = node_info(nid)
        deps = _outgoing(info["domain"], nid)
        dep_names = [node_name(d) for d in deps][:3]
        local = snap["local_stats"].get(nid) or {}
        ev = snap["evidence"].get(nid) or {}
        items.append(
            {
                "node_id": nid,
                "name": info["name"],
                "domain": info["domain"],
                "domain_label": info["domain_label"],
                "mastery": point["mastery"],
                "status": point["status"],
                "visited": True,
                "child_count": len(deps),
                "prereq_ids": _incoming(snap, info["domain"], nid),
                "blocking_names": dep_names,
                "local_evidence": {
                    "correct": int(local.get("correct") or ev.get("correct") or 0),
                    "wrong": int(local.get("wrong") or ev.get("wrong") or 0),
                    "unknown": int(local.get("unknown") or ev.get("unknown") or 0),
                },
            }
        )
    items.sort(key=lambda row: (0 if row["child_count"] > 0 else 1, row["mastery"] if row["mastery"] is not None else 1.0, row["node_id"]))
    return {"total": len(items), "items": items[:limit]}


def get_vulnerabilities(api=None, domain: str | None = None, limit: int = 50, threshold: float = 0.7) -> dict:
    dom = _dedupe_domain(domain)
    if dom and not is_valid_domain(dom):
        raise _domain_error(dom)
    limit = max(1, min(200, _int_or(limit, 50)))
    snap = build_snapshot(api, include_report=True)
    if snap["total_steps"] <= 0:
        return {"total": 0, "items": []}
    items: list[dict] = []
    for nid, raw in snap["vuln_map"].items():
        if nid not in all_nodes_index():
            continue
        info = node_info(nid)
        if dom and info["domain"] != dom:
            continue
        point = _point(snap, nid)
        raw_mastery = _float_or_none(raw.get("mastery"))
        mastery = raw_mastery if raw_mastery is not None else point["mastery"]
        weak_raw = raw.get("weak_prerequisites") or raw.get("weak_prereqs") or []
        weak: list[dict] = []
        if isinstance(weak_raw, list):
            for wp in weak_raw:
                if not isinstance(wp, dict):
                    continue
                pid = str(wp.get("node_id") or wp.get("id") or "").strip()
                if not pid:
                    continue
                pinfo = node_info(pid)
                p_mastery = _float_or_none(wp.get("mastery"))
                p_status = "risk" if (p_mastery is not None and p_mastery < 0.6) else ("verify" if p_mastery is not None and p_mastery < 0.7 else "mastered")
                weak.append(
                    {
                        "node_id": pid,
                        "name": (pinfo or {}).get("name") or node_name(pid),
                        "mastery": p_mastery,
                        "status": p_status,
                    }
                )
        score = _float_or_none(raw.get("vulnerability_score"))
        if score is None:
            score = _float_or_none(raw.get("fragility_score")) or 0.0
        items.append(
            {
                "node_id": nid,
                "name": info["name"],
                "domain": info["domain"],
                "domain_label": info["domain_label"],
                "mastery": mastery,
                "status": "familiar",
                "vulnerability_score": score,
                "weak_prereqs": weak,
            }
        )
    items.sort(key=lambda row: (-row["vulnerability_score"], row["node_id"]))
    return {"total": len(items), "items": items[:limit]}


def _normalize_violation(snap: dict, raw: dict) -> dict | None:
    parent_id = str(raw.get("parent_node") or raw.get("parent_id") or "").strip()
    child_id = str(raw.get("child_node") or raw.get("child_id") or "").strip()
    if not parent_id or not child_id:
        return None
    pinfo = node_info(parent_id)
    cinfo = node_info(child_id)
    p_name = (pinfo or {}).get("name") or node_name(parent_id)
    c_name = (cinfo or {}).get("name") or node_name(child_id)
    p_mastery = _float_or_none(raw.get("parent_mastery"))
    if p_mastery is None:
        p_mastery = snap["mastery_map"].get(parent_id)
    c_mastery = _float_or_none(raw.get("child_mastery"))
    if c_mastery is None:
        c_mastery = snap["mastery_map"].get(child_id)
    gap = _float_or_none(raw.get("gap"))
    if gap is None and p_mastery is not None and c_mastery is not None:
        gap = c_mastery - p_mastery
    domain = (cinfo or pinfo or {}).get("domain") or domain_of(child_id)
    suggestion = str(raw.get("suggestion") or "") or f"先巩固「{p_name}」，再回头验证「{c_name}」"
    return {
        "parent_id": parent_id,
        "parent_name": p_name,
        "parent_mastery": p_mastery,
        "child_id": child_id,
        "child_name": c_name,
        "child_mastery": c_mastery,
        "gap": round(gap, 4) if gap is not None else 0.0,
        "domain": domain,
        "domain_label": domain_label(domain),
        "suggestion": suggestion,
    }


def get_lvr(api=None, domain: str | None = None, limit: int = 20) -> dict:
    dom = _dedupe_domain(domain)
    if dom and not is_valid_domain(dom):
        raise _domain_error(dom)
    limit = max(1, min(100, _int_or(limit, 20)))
    snap = build_snapshot(api, include_report=True)
    raw = snap["summary_raw"]
    global_lvr = _float_or_none(raw.get("global_lvr")) or 0.0
    level = normalize_lvr_level(raw.get("lvr_level") or snap["lvr_raw"].get("lvr_level"))
    if snap["total_steps"] <= 0:
        return {"global_lvr": 0.0, "lvr_level": "none", "total": 0, "items": []}
    normalized = [v for v in (_normalize_violation(snap, item) for item in snap["violations"]) if v]
    if level == "none" and normalized:
        level = "medium"
    filtered = [v for v in normalized if not dom or v["domain"] == dom]
    return {"global_lvr": global_lvr, "lvr_level": level, "total": len(filtered), "items": filtered[:limit]}


def get_graph(api=None, domain: str = "", only_visited: bool | str = False) -> dict:
    dom = str(domain or "").strip()
    if not is_valid_domain(dom):
        raise _domain_error(dom or "(空)")
    only = _parse_bool(only_visited, False)
    snap = build_snapshot(api, include_report=True)
    graph = load_domain_graph(dom)
    nodes_out: list[dict] = []
    included: set[str] = set()
    for asset_node in graph["nodes"]:
        nid = str(asset_node.get("id") or "")
        if not nid:
            continue
        point = _point(snap, nid)
        has_local = nid in snap["local_stats"]
        # 关键边界：未访问节点强制 mastery=None/status=unseen（即使上游给了默认先验）
        if not point["visited"] or snap["total_steps"] <= 0:
            point.update({"mastery": None, "status": "unseen", "visited": False, "confidence": None, "attempts": 0, "correct": 0, "wrong": 0, "unknown": 0})
        if only and not point["visited"]:
            continue
        out = {
            "id": point["id"],
            "name": point["name"],
            "mastery": point["mastery"],
            "status": point["status"],
            "visited": point["visited"],
            "confidence": point["confidence"],
            "attempts": point["attempts"],
            "correct": point["correct"],
            "wrong": point["wrong"],
            "unknown": point["unknown"],
        }
        if asset_node.get("exam_weight") is not None:
            out["exam_weight"] = asset_node.get("exam_weight")
        if has_local:
            pass
        nodes_out.append(out)
        included.add(nid)
    edges = [
        {"source": e["source"], "target": e["target"], "weight": float(e.get("weight", 1.0))}
        for e in graph["inner_edges"]
        if e.get("source") in included and e.get("target") in included
    ]
    next_nodes = _next_nodes(snap, dom, included)
    return {
        "domain": dom,
        "domain_label": domain_label(dom),
        "updated_at": snap["updated_at"],
        "nodes": nodes_out,
        "edges": edges,
        "next_nodes": next_nodes,
    }


def _next_nodes(snap: dict, domain: str, included: set[str]) -> list[dict]:
    if snap["total_steps"] <= 0:
        return []
    candidates = []
    for nid in included:
        point = _point(snap, nid)
        if not point["visited"] or point["mastery"] is None:
            continue
        if point["status"] not in ("risk", "familiar", "verify"):
            continue
        deps = [d for d in _outgoing(domain, nid) if d in included]
        blocking = sum(1 for d in deps if (_point(snap, d)["status"] != "mastered") or True)
        if point["status"] == "risk":
            kind = "prereq" if deps else "risk"
        elif point["status"] == "familiar":
            kind = "familiar"
        else:
            kind = "risk"
        if kind == "prereq" and deps:
            reason = f"阻挡「{node_name(deps[0])}」等 {len(deps)} 个后续知识点"
        elif point["status"] == "familiar":
            reason = "表面掌握，前置基础仍需回补验证"
        elif point["status"] == "verify":
            reason = "证据不足，建议再做 1–2 道题验证"
        else:
            reason = f"掌握度偏低（{point['mastery'] * 100:.0f}%）"
        candidates.append(
            {
                "id": nid,
                "name": point["name"],
                "mastery": point["mastery"],
                "status": point["status"],
                "kind": kind,
                "reason": reason,
                "_score": (0 if kind == "prereq" else 1, point["mastery"] or 0.0, nid),
            }
        )
    candidates.sort(key=lambda row: row["_score"])
    return [{k: v for k, v in row.items() if k != "_score"} for row in candidates[:3]]


def get_node(api=None, node_id: str = "") -> dict:
    nid = resolve_node_id(str(node_id or ""))
    if not nid or nid not in all_nodes_index():
        raise AppError("未找到该知识点", status_code=404, code="NODE_NOT_FOUND")
    snap = build_snapshot(api, include_report=True)
    info = node_info(nid)
    point = _point(snap, nid)
    if not point["visited"] or snap["total_steps"] <= 0:
        point.update({"mastery": None, "status": "unseen", "visited": False, "confidence": None})
    local = snap["local_stats"].get(nid) or {}
    ev = snap["evidence"].get(nid) or {
        "attempts": 0,
        "correct": 0,
        "wrong": 0,
        "unknown": 0,
        "last_answered_at": None,
        "source": "cloud_only" if point["visited"] else "local",
    }
    local_evidence = {
        "attempts": int(local.get("attempts") or ev.get("attempts") or 0),
        "correct": int(local.get("correct") or ev.get("correct") or 0),
        "wrong": int(local.get("wrong") or ev.get("wrong") or 0),
        "unknown": int(local.get("unknown") or ev.get("unknown") or 0),
        "last_answered_at": local.get("last_answered_at") or ev.get("last_answered_at"),
        "source": ev.get("source") if not local.get("attempts") else "local",
    }
    if local_evidence["attempts"] == 0 and point["visited"]:
        local_evidence["source"] = "cloud_only"
    vuln = snap["vuln_map"].get(nid)
    vuln_score = None
    if vuln:
        vuln_score = _float_or_none(vuln.get("vulnerability_score"))
        if vuln_score is None:
            vuln_score = _float_or_none(vuln.get("fragility_score"))
    prereq_ids = _incoming(snap, info["domain"], nid)
    dep_ids = _outgoing(info["domain"], nid)
    return {
        "id": nid,
        "name": info["name"],
        "domain": info["domain"],
        "domain_label": info["domain_label"],
        "status": point["status"],
        "mastery": point["mastery"],
        "confidence": point["confidence"],
        "visited": point["visited"],
        "vulnerability_score": vuln_score,
        "local_evidence": local_evidence,
        "matched_question_count": int(local.get("matched_question_count") or 0) if local_evidence["attempts"] or local else 0,
        "matched_tags": list(local.get("matched_tags") or []),
        "prerequisites": [_brief_point(snap, pid) for pid in prereq_ids],
        "dependents": [_brief_point(snap, cid) for cid in dep_ids],
    }


def get_footprint_graph(api=None, include_cross: bool | str = True) -> dict:
    cross_flag = _parse_bool(include_cross, True)
    snap = build_snapshot(api, include_report=True)
    visited_ids = {nid for nid in snap["visited"] if nid in all_nodes_index()}
    domains = sorted({nid.split(":", 1)[0] for nid in visited_ids})
    nodes_out: list[dict] = []
    for nid in sorted(visited_ids):
        point = _point(snap, nid)
        info = node_info(nid)
        nodes_out.append(
            {
                "id": nid,
                "name": info["name"],
                "domain": info["domain"],
                "domain_label": info["domain_label"],
                "status": point["status"],
                "mastery": point["mastery"],
            }
        )
    edges: list[dict] = []
    seen_edges: set[tuple[str, str, str]] = set()
    for domain in domains:
        graph = load_domain_graph(domain)
        for e in graph["inner_edges"]:
            s, t = e.get("source"), e.get("target")
            if s in visited_ids and t in visited_ids and (s, t, "inner") not in seen_edges:
                seen_edges.add((s, t, "inner"))
                edges.append({"source": s, "target": t, "kind": "inner", "weight": float(e.get("weight", 1.0))})
        if cross_flag:
            for e in graph["cross_edges"]:
                s, t = e.get("source"), e.get("target")
                if s in visited_ids and t in visited_ids and (s, t, "cross") not in seen_edges:
                    seen_edges.add((s, t, "cross"))
                    edges.append({"source": s, "target": t, "kind": "cross", "weight": float(e.get("weight", 1.0))})
    return {"nodes": nodes_out, "edges": edges}
