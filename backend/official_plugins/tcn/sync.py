"""本地作答同步队列、sync-status / check 与 Tina 核验写回。"""

from __future__ import annotations

import os
import queue
import threading
import time
from collections import OrderedDict
from typing import Any

from src.core.errors import AppError

from . import analytics, bridge
from .catalog import all_nodes_index, node_info, node_name, domain_of, resolve_node_id
from .domain_labels import ALL_DOMAINS
from .node_matcher import SKIPPED_UNSUPPORTED, match_tags

_QUEUE: "queue.Queue[dict]" = queue.Queue()
_WORKER: threading.Thread | None = None
_WORKER_LOCK = threading.Lock()
_STATE_LOCK = threading.Lock()
_STATE: dict[str, dict] = {}
_MAX_SESSIONS = 50
_ACTION = {"correct": "correct", "wrong": "incorrect"}
_PERSIST_NAMESPACE = "tcn_sync"
_PERSIST_RECORD = "state"
_HYDRATED: set[str] = set()


def _account_state(account: str) -> dict:
    with _STATE_LOCK:
        state = _STATE.get(account)
        if state is None:
            state = {
                "queued": 0,
                "synced": 0,
                "skipped_no_node": 0,
                "skipped_unsupported_domain": 0,
                "failed": 0,
                "last_synced_at": None,
                "updated_at": None,
                "last_error": "",
                "sessions": OrderedDict(),
                "processed": set(),
            }
            _STATE[account] = state
        return state


def reset_state(account: str | None = None) -> None:
    with _STATE_LOCK:
        if account is None:
            _STATE.clear()
            _HYDRATED.clear()
        else:
            _STATE.pop(account, None)
            _HYDRATED.discard(account)


def _hydrate(api, account: str) -> None:
    """从 PluginDataStore 恢复同步统计与会话回执（重启/停用后不丢）。"""
    if api is None or account in _HYDRATED:
        return
    _HYDRATED.add(account)
    try:
        raw = api.data.get(_PERSIST_NAMESPACE, _PERSIST_RECORD)
    except Exception:  # noqa: BLE001 - 未登录/沙箱/无权限时保持内存态
        return
    if not isinstance(raw, dict):
        return
    state = _account_state(account)
    with _STATE_LOCK:
        for key in ("synced", "skipped_no_node", "skipped_unsupported_domain", "failed"):
            if isinstance(raw.get(key), int):
                state[key] = raw[key]
        state["last_synced_at"] = raw.get("last_synced_at")
        state["updated_at"] = raw.get("updated_at")
        state["last_error"] = str(raw.get("last_error") or "")
        for item in raw.get("processed") or []:
            if isinstance(item, list) and len(item) == 2:
                state["processed"].add((str(item[0]), str(item[1])))
        sessions = raw.get("sessions") or []
        if isinstance(sessions, list):
            for item in sessions[-_MAX_SESSIONS:]:
                if isinstance(item, dict) and item.get("session_id"):
                    record = _new_session(str(item["session_id"]))
                    record.update({k: item.get(k) for k in ("status", "skipped_count", "failed_count", "pending")})
                    record["updated_nodes"] = list(item.get("updated_nodes") or [])[:50]
                    _session_set(state, str(item["session_id"]), record)


def _persist(api, account: str) -> None:
    if api is None:
        return
    state = _account_state(account)
    with _STATE_LOCK:
        payload = {
            "synced": state["synced"],
            "skipped_no_node": state["skipped_no_node"],
            "skipped_unsupported_domain": state["skipped_unsupported_domain"],
            "failed": state["failed"],
            "last_synced_at": state["last_synced_at"],
            "updated_at": state["updated_at"],
            "last_error": state["last_error"],
            "processed": [list(item) for item in list(state["processed"])[-2000:]],
            "sessions": list(state["sessions"].values())[-_MAX_SESSIONS:],
        }
    try:
        api.data.set(_PERSIST_NAMESPACE, _PERSIST_RECORD, payload)
    except Exception:  # noqa: BLE001 - 持久化失败不影响作答与同步
        return


def _new_session(session_id: str) -> dict:
    return {
        "session_id": session_id,
        "status": "pending",
        "updated_nodes": [],
        "skipped_count": 0,
        "failed_count": 0,
        "pending": 0,
    }


def _session_set(state: dict, session_id: str, record: dict) -> None:
    sessions: OrderedDict = state["sessions"]
    sessions[session_id] = record
    sessions.move_to_end(session_id)
    while len(sessions) > _MAX_SESSIONS:
        sessions.popitem(last=False)


def _refresh_session_status(record: dict) -> None:
    if record.get("pending", 0) > 0:
        record["status"] = "pending"
    elif record.get("failed_count", 0) > 0:
        record["status"] = "failed"
    elif record.get("updated_nodes"):
        record["status"] = "synced"
    elif record.get("skipped_count", 0) > 0:
        record["status"] = "skipped"
    else:
        record["status"] = "skipped"


def _worker_loop() -> None:
    while True:
        job = _QUEUE.get()
        try:
            _process_job(job)
        except Exception as exc:  # noqa: BLE001
            _finish_failed(job, f"同步异常：{exc}")
        finally:
            _QUEUE.task_done()


def _ensure_worker() -> None:
    global _WORKER
    with _WORKER_LOCK:
        if _WORKER is not None and _WORKER.is_alive():
            return
        _WORKER = threading.Thread(target=_worker_loop, name="tcn-sync", daemon=True)
        _WORKER.start()


def handle_answer_graded(api, payload: Any) -> None:
    """answer.graded：仅入队；correct/wrong 白名单，幂等去重。"""
    if not isinstance(payload, dict):
        return
    status = str(payload.get("status") or "").strip().lower()
    if status not in _ACTION:
        return
    question_id = str(payload.get("question_id") or "").strip()
    if not question_id:
        return
    account = bridge.current_account_key()
    _hydrate(api, account)
    session_id = str(payload.get("session_id") or "").strip()
    state = _account_state(account)
    idem = (session_id, question_id)
    with _STATE_LOCK:
        if idem in state["processed"]:
            return
        state["queued"] += 1
        state["updated_at"] = bridge.now_iso()
        if session_id:
            record = state["sessions"].get(session_id)
            if record is None:
                record = _new_session(session_id)
                _session_set(state, session_id, record)
            record["pending"] += 1
            record["status"] = "pending"
    _QUEUE.put(
        {
            "account": account,
            "question_id": question_id,
            "status": status,
            "session_id": session_id,
            "idem": idem,
            "api": api,
        }
    )
    _ensure_worker()


def _finish_accounting(job: dict, outcome: str) -> None:
    account = job["account"]
    state = _account_state(account)
    now = bridge.now_iso()
    with _STATE_LOCK:
        state["queued"] = max(0, state["queued"] - 1)
        state["updated_at"] = now
        if outcome == "synced":
            state["synced"] += 1
            state["processed"].add(job.get("idem"))
            state["last_synced_at"] = now
            state["last_error"] = ""
        elif outcome == "skipped_no_node":
            state["skipped_no_node"] += 1
        elif outcome == "skipped_unsupported_domain":
            state["skipped_unsupported_domain"] += 1
        else:
            state["failed"] += 1
        session_id = str(job.get("session_id") or "")
        record = state["sessions"].get(session_id) if session_id else None
        if record is not None:
            record["pending"] = max(0, record.get("pending", 0) - 1)
            if outcome == "synced":
                node = job.get("_updated_node")
                if node and node not in record["updated_nodes"]:
                    record["updated_nodes"].append(node)
            elif outcome in ("skipped_no_node", "skipped_unsupported_domain"):
                record["skipped_count"] = int(record.get("skipped_count", 0)) + 1
            elif outcome == "failed":
                record["failed_count"] = int(record.get("failed_count", 0)) + 1
            _refresh_session_status(record)
    _persist(job.get("api"), account)


def _finish_failed(job: dict, message: str) -> None:
    account = str(job.get("account") or "anonymous")
    state = _account_state(account)
    with _STATE_LOCK:
        state["last_error"] = message
    _finish_accounting(job, "failed")


def _process_job(job: dict) -> None:
    account = job["account"]
    if bridge.current_account_key() != account:
        _finish_failed(job, "账号已切换，跳过旧账号的同步任务")
        return
    question_id = job["question_id"]
    status = job["status"]
    question = next((q for q in bridge.local_questions() if q["id"] == question_id), None)
    if question is None:
        _finish_accounting(job, "skipped_no_node")
        return
    doc_domains = bridge.local_document_domain_map(job.get("api"))
    doc_domain = doc_domains.get(str(question.get("document_id") or ""))
    preferred = sorted({d for d in doc_domains.values() if d in ALL_DOMAINS}) or None
    result = match_tags(question.get("tags") or [], document_domain=doc_domain, preferred_domains=preferred)
    if result["reason"] == SKIPPED_UNSUPPORTED:
        _finish_accounting(job, "skipped_unsupported_domain")
        return
    node_id = result.get("node_id")
    if not node_id:
        _finish_accounting(job, "skipped_no_node")
        return
    info = node_info(node_id)
    if info is None:
        _finish_accounting(job, "skipped_no_node")
        return
    try:
        user_hash = bridge.resolve_user_hash(job.get("api"))
        bridge.tcn_predict(
            user_hash=user_hash,
            node_id=node_id,
            domain_id=info["domain"],
            action=_ACTION[status],
            session_id=job.get("session_id") or "",
        )
    except Exception as exc:  # noqa: BLE001
        _finish_failed(job, bridge._sanitize(exc))
        return
    bridge.cache_clear(account)
    job["_updated_node"] = {"id": node_id, "name": info["name"]}
    _finish_accounting(job, "synced")


def wait_idle(timeout: float = 10.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if _QUEUE.unfinished_tasks == 0:
            return True
        time.sleep(0.02)
    return False


# ---------------------------------------------------------------- sync-status / check


def _sync_payload(api, *, session_id: str | None = None, probe: bool = False) -> dict:
    account = bridge.current_account_key()
    _hydrate(api, account)
    sandbox = bridge.sandbox_restricted(api)
    token = "" if sandbox else bridge._token_for_current_user()
    logged_in = bool(token)
    state = _account_state(account)
    with _STATE_LOCK:
        snapshot_state = dict(state)
        sessions = dict(state["sessions"])
    service_ok = bool(logged_in)
    mode = "ok"
    message = "连接正常，本地作答会自动同步"
    if getattr(api, "_closed", False):
        mode = "paused"
        message = "智能诊断已暂停"
    elif sandbox:
        mode = "sandbox_restricted"
        service_ok = False
        message = "当前运行方式无法读取账号登录态"
    elif not logged_in:
        logged_in = False
        message = "请先登录竹渐账号"
    elif probe:
        try:
            bridge.cache_clear(account)
            analytics.build_snapshot(api, refresh=True)
            service_ok = True
            mode = "ok"
            message = "连接正常，本地作答会自动同步"
        except AppError as exc:
            service_ok = False
            mode = "offline"
            message = bridge._sanitize(exc.message)

    payload: dict[str, Any] = {
        "logged_in": logged_in,
        "service_ok": service_ok,
        "mode": mode,
        "message": message,
        "covered_domains_count": len(ALL_DOMAINS),
        "updated_at": snapshot_state.get("updated_at") or bridge.now_iso(),
        "last_synced_at": snapshot_state.get("last_synced_at"),
        "queued": int(snapshot_state.get("queued", 0)),
        "synced": int(snapshot_state.get("synced", 0)),
        "skipped_no_node": int(snapshot_state.get("skipped_no_node", 0)),
        "skipped_unsupported_domain": int(snapshot_state.get("skipped_unsupported_domain", 0)),
        "failed": int(snapshot_state.get("failed", 0)),
    }
    if session_id:
        record = sessions.get(session_id)
        if record is not None:
            payload["session_result"] = {
                "session_id": session_id,
                "status": record.get("status", "pending"),
                "updated_nodes": list(record.get("updated_nodes") or []),
                "skipped_count": int(record.get("skipped_count", 0)),
                "failed_count": int(record.get("failed_count", 0)),
            }
        else:
            payload["session_result"] = None
    else:
        payload["session_result"] = None
    return payload


def sync_status(api, session_id: str | None = None) -> dict:
    return _sync_payload(api, session_id=str(session_id or "").strip() or None, probe=False)


def check(api) -> dict:
    data = _sync_payload(api, probe=True)
    data["covered_domains"] = list(ALL_DOMAINS)
    return data


# ---------------------------------------------------------------- Tina 核验写回（P1 BE-7）


def verify(api, body: Any) -> dict:
    if not isinstance(body, dict):
        raise AppError("核验信息不完整", status_code=422, code="INVALID_VERIFY")
    forbidden = [k for k in ("mastery", "new_value", "manual_override", "status") if k in body]
    if forbidden:
        raise AppError("不支持直接覆盖掌握度，请通过核验结果写回", status_code=422, code="INVALID_VERIFY")
    if str(body.get("evidence_type") or "").strip() != "tina_check":
        raise AppError("仅支持 Tina 核验结果，不支持手动改分", status_code=422, code="INVALID_VERIFY")
    outcome = str(body.get("outcome") or "").strip().lower()
    if outcome not in ("pass", "fail", "uncertain"):
        raise AppError("核验结果只能是 pass / fail / uncertain", status_code=422, code="INVALID_VERIFY")
    node_id = resolve_node_id(str(body.get("node_id") or ""))
    if not node_id or node_id not in all_nodes_index():
        raise AppError("未找到该知识点", status_code=404, code="NODE_NOT_FOUND")
    bridge.require_token(api)
    account = bridge.current_account_key()
    if outcome in ("pass", "fail"):
        info = node_info(node_id) or {"domain": domain_of(node_id)}
        try:
            user_hash = bridge.resolve_user_hash(api)
            bridge.tcn_predict(
                user_hash=user_hash,
                node_id=node_id,
                domain_id=info["domain"],
                action="correct" if outcome == "pass" else "incorrect",
                session_id="",
            )
        except AppError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise AppError("核验结果写回失败，请稍后重试", status_code=502, code="UPSTREAM_UNAVAILABLE") from exc
    bridge.cache_clear(account)
    try:
        snap = analytics.build_snapshot(api, refresh=True, include_report=True)
        point = analytics._point(snap, node_id)
        status, mastery = point["status"], point["mastery"]
        updated_at = snap.get("updated_at") or bridge.now_iso()
    except AppError:
        status, mastery, updated_at = "verify", None, bridge.now_iso()
    return {
        "ok": True,
        "node_id": node_id,
        "status": status,
        "mastery": mastery,
        "updated_at": updated_at,
    }
