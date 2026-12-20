"""宿主桥接层：登录态、账号隔离缓存、上游调用（云端 KT 代理 / 直连 TCN）与本地作答读数。

安全红线：
- 任何错误文案都不出现 TCN_API_KEY、user_hash、云端 URL、Token 或 traceback；
- 所有缓存 key 均带 account_key，切换账号/登出立即隔离；
- 与宿主耦合的 import 都放在函数内，便于离线测试注入与沙箱降级。
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable

from src.core.errors import AppError

CACHE_TTL = 10.0
_READ_CACHE: dict[tuple[str, str], tuple[float, Any]] = {}
_CACHE_LOCK = threading.Lock()
_USER_HASH_CACHE: dict[str, tuple[float, str]] = {}
_DOC_CACHE: dict[str, tuple[float, dict[str, str]]] = {}
_META_LOCK = threading.Lock()

#: 测试可注入的 HTTP 传输函数：(method, url, headers, body, timeout) -> (status, text)
_transport: Callable[..., tuple[int, str]] | None = None
#: 测试可注入的登录态 / 上游响应（None = 走真实宿主）
_token_override: str | None = None


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _iso(value: Any) -> str | None:
    text = str(value or "").strip()
    if not text:
        return None
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    except ValueError:
        return None


def current_account_key() -> str:
    try:
        from src.core.database import current_user_key

        return str(current_user_key() or "anonymous")
    except Exception:  # noqa: BLE001
        return "anonymous"


def trust_basis(api=None) -> str:
    return str(getattr(api, "trust_basis", "") or "").strip().lower()


def sandbox_restricted(api=None) -> bool:
    basis = trust_basis(api)
    if any(word in basis for word in ("explicit", "allow_unsigned", "sandbox")):
        return True
    try:
        from src.core.database import SessionLocal  # noqa: F401
        from src.services.sync import _access_token  # noqa: F401
    except Exception:  # noqa: BLE001
        return True
    return False


def require_not_sandbox(api=None) -> None:
    if sandbox_restricted(api):
        raise AppError(
            "当前运行方式无法读取账号登录态",
            status_code=403,
            code="SANDBOX_RESTRICTED",
        )


def _token_for_current_user() -> str:
    if _token_override is not None:
        return str(_token_override or "").strip()
    try:
        from src.core.database import SessionLocal
        from src.services.sync import _access_token

        db = SessionLocal()
        try:
            return str(_access_token(db) or "").strip()
        finally:
            db.close()
    except Exception:  # noqa: BLE001
        return ""


def require_token(api=None) -> str:
    require_not_sandbox(api)
    token = _token_for_current_user()
    if not token:
        raise AppError(
            "请先登录竹渐账号后查看认知诊断",
            status_code=401,
            code="AUTH_REQUIRED",
        )
    return token


def _base_url() -> str:
    try:
        from src.core.config import config

        return str(getattr(config, "zhixu_base_url", "") or "").rstrip("/")
    except Exception:  # noqa: BLE001
        return ""


def _tcn_base_url() -> str:
    return (os.environ.get("TCN_BASE_URL") or "http://47.82.118.95:8001").rstrip("/")


def tcn_direct_enabled() -> bool:
    return bool(os.environ.get("TCN_API_KEY", "").strip())


def _sanitize(text: Any, limit: int = 160) -> str:
    cleaned = str(text or "")
    cleaned = re.sub(r"https?://\S+", "", cleaned)
    cleaned = re.sub(r"\b[0-9a-f]{24,}\b", "", cleaned, flags=re.I)
    cleaned = re.sub(r"(?i)(bearer|api[_-]?key|token)\s*[:=]?\s*\S+", "", cleaned)
    cleaned = " ".join(cleaned.split())
    return cleaned[:limit]


def _default_transport(method: str, url: str, headers: dict, body: bytes | None, timeout: float) -> tuple[int, str]:
    req = urllib.request.Request(url, data=body, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read(1024 * 1024).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        try:
            text = exc.read(65536).decode("utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            text = ""
        return exc.code, text


def http_json(method: str, url: str, *, headers: dict | None = None, body: Any = None, timeout: float = 8.0) -> tuple[int, dict | list | None, str]:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    hdrs = {"Accept": "application/json"}
    if data is not None:
        hdrs["Content-Type"] = "application/json"
    hdrs.update(headers or {})
    fn = _transport or _default_transport
    try:
        status, text = fn(method, url, hdrs, data, timeout)
    except TimeoutError as exc:
        raise AppError("认知诊断服务响应超时，请稍后重试", status_code=504, code="UPSTREAM_TIMEOUT") from exc
    except Exception as exc:  # noqa: BLE001
        name = type(exc).__name__.lower()
        if "timeout" in name:
            raise AppError("认知诊断服务响应超时，请稍后重试", status_code=504, code="UPSTREAM_TIMEOUT") from exc
        raise AppError("暂时无法连接认知诊断服务，请稍后重试", status_code=502, code="UPSTREAM_UNAVAILABLE") from exc
    payload: dict | list | None = None
    detail = ""
    try:
        payload = json.loads(text) if text else None
    except ValueError:
        payload = None
    if isinstance(payload, dict):
        raw_detail = payload.get("detail") or payload.get("message") or ""
        if isinstance(raw_detail, list):
            raw_detail = "；".join(str(i.get("msg") if isinstance(i, dict) else i) for i in raw_detail)
        detail = _sanitize(raw_detail)
    if status >= 400:
        if status in (401, 403):
            raise AppError("竹渐登录已失效，请重新登录后重试", status_code=401, code="AUTH_REQUIRED")
        if status == 404:
            raise AppError("认知诊断资源暂未就绪", status_code=404, code="UPSTREAM_NOT_FOUND")
        if status == 429:
            raise AppError("请求过于频繁，请稍后重试", status_code=429, code="UPSTREAM_RATE_LIMITED")
        if status in (504,):
            raise AppError("认知诊断服务响应超时，请稍后重试", status_code=504, code="UPSTREAM_TIMEOUT")
        suffix = f"（{detail}）" if detail else ""
        raise AppError(
            f"认知诊断服务暂时不可用{suffix}，请稍后重试",
            status_code=502,
            code="UPSTREAM_UNAVAILABLE",
        )
    return status, payload, detail


# ---------------------------------------------------------------- 缓存（按 account_key 隔离）


def cache_get(account_key: str, name: str) -> Any | None:
    now = time.monotonic()
    with _CACHE_LOCK:
        hit = _READ_CACHE.get((account_key, name))
        if not hit:
            return None
        expires, value = hit
        if expires < now:
            _READ_CACHE.pop((account_key, name), None)
            return None
        return value


def cache_set(account_key: str, name: str, value: Any, ttl: float = CACHE_TTL) -> None:
    with _CACHE_LOCK:
        if len(_READ_CACHE) > 512:
            _READ_CACHE.clear()
        _READ_CACHE[(account_key, name)] = (time.monotonic() + ttl, value)


def cache_clear(account_key: str | None = None) -> None:
    with _CACHE_LOCK:
        if account_key is None:
            _READ_CACHE.clear()
            return
        for key in [k for k in _READ_CACHE if k[0] == account_key]:
            _READ_CACHE.pop(key, None)


# ---------------------------------------------------------------- 上游访问


def cloud_get(path: str, params: dict | None = None, *, api=None, timeout: float = 8.0) -> dict:
    token = require_token(api)
    base = _base_url()
    if not base:
        raise AppError("未配置竹渐云端地址，无法读取认知诊断", status_code=502, code="UPSTREAM_UNAVAILABLE")
    url = base + path
    if params:
        clean = {str(k): v for k, v in params.items() if v is not None and v != ""}
        if clean:
            url += "?" + urllib.parse.urlencode(clean)
    _status, payload, _detail = http_json("GET", url, headers={"Authorization": f"Bearer {token}"}, timeout=timeout)
    if not isinstance(payload, dict):
        raise AppError("认知诊断服务返回结构异常", status_code=502, code="UPSTREAM_UNAVAILABLE")
    return payload


def _user_hash(api=None) -> str:
    account = current_account_key()
    now = time.monotonic()
    with _META_LOCK:
        hit = _USER_HASH_CACHE.get(account)
        if hit and hit[0] > now and hit[1]:
            return hit[1]
    summary = cloud_get("/api/v1/kt/summary", api=api)
    value = str(summary.get("user_hash") or "").strip()
    if not value:
        raise AppError("账号的认知诊断档案暂未就绪", status_code=502, code="UPSTREAM_UNAVAILABLE")
    with _META_LOCK:
        _USER_HASH_CACHE[account] = (time.monotonic() + 300.0, value)
    return value


def tcn_get(path: str, params: dict | None = None, *, timeout: float = 8.0) -> dict:
    key = os.environ.get("TCN_API_KEY", "").strip()
    url = _tcn_base_url() + path
    if params:
        clean = {str(k): v for k, v in params.items() if v is not None and v != ""}
        if clean:
            url += "?" + urllib.parse.urlencode(clean)
    _status, payload, _detail = http_json("GET", url, headers={"X-Api-Key": key}, timeout=timeout)
    return payload if isinstance(payload, dict) else {}


def _direct_hash_path(prefix: str) -> str:
    return prefix + urllib.parse.quote(_user_hash(), safe="")


def fetch_summary_raw(api=None) -> dict:
    if tcn_direct_enabled():
        return tcn_get(_direct_hash_path("/v1/user/summary/"))
    return cloud_get("/api/v1/kt/summary", api=api)


def fetch_report_raw(api=None) -> dict:
    if not tcn_direct_enabled():
        return {}
    try:
        return tcn_get(_direct_hash_path("/v1/user/report/"))
    except AppError:
        return {}


def fetch_gaps_raw(limit: int = 200, threshold: float = 0.6, api=None) -> dict:
    if tcn_direct_enabled():
        return tcn_get(_direct_hash_path("/v1/user/gaps/"), {"limit": int(limit), "threshold": threshold})
    return cloud_get("/api/v1/kt/gaps", {"limit": int(limit), "threshold": threshold}, api=api)


def fetch_vulnerabilities_raw(limit: int = 200, api=None) -> dict:
    if tcn_direct_enabled():
        return tcn_get(_direct_hash_path("/v1/user/vulnerabilities/"), {"limit": int(limit)})
    return cloud_get("/api/v1/kt/vulnerabilities", {"limit": int(limit)}, api=api)


def fetch_lvr_raw(limit: int = 100, api=None) -> dict:
    if tcn_direct_enabled():
        return tcn_get(_direct_hash_path("/v1/user/lvr_alert/"), {"limit": int(limit)})
    return cloud_get("/api/v1/kt/lvr-alert", {"limit": int(limit)}, api=api)


def fetch_states_raw(api=None) -> dict:
    try:
        if tcn_direct_enabled():
            try:
                return tcn_get(_direct_hash_path("/v1/user/states/"))
            except AppError:
                return {}
        return cloud_get("/api/v1/kt/states", api=api)
    except AppError:
        return {}


def cloud_document_domains(api=None) -> dict[str, str]:
    """云端资料 id → tcn_domain（失败时返回空表，不阻断主流程）。"""
    account = current_account_key()
    now = time.monotonic()
    with _META_LOCK:
        hit = _DOC_CACHE.get(account)
        if hit and hit[0] > now:
            return dict(hit[1])
    mapping: dict[str, str] = {}
    try:
        data = cloud_get("/api/v1/kb/documents", {"page": 1, "limit": 100}, api=api)
        for doc in data.get("documents") or []:
            if isinstance(doc, dict) and doc.get("id") and doc.get("tcn_domain"):
                mapping[str(doc["id"])] = str(doc["tcn_domain"]).strip()
    except AppError:
        mapping = {}
    with _META_LOCK:
        _DOC_CACHE[account] = (time.monotonic() + 60.0, mapping)
    return dict(mapping)


def tcn_predict(*, user_hash: str, node_id: str, domain_id: str, action: str, session_id: str = "") -> dict:
    key = os.environ.get("TCN_API_KEY", "").strip()
    if not key:
        raise AppError("本地未配置认知诊断写入凭据，暂时无法同步", status_code=503, code="TCN_KEY_MISSING")
    body = {
        "api_key": "",
        "user_hash": user_hash,
        "domain_id": domain_id,
        "current_node": node_id,
        "user_action": action,
        "step_index": 0,
        "session_id": str(session_id or ""),
    }
    _status, payload, _detail = http_json(
        "POST",
        _tcn_base_url() + "/v1/user/predict",
        headers={"X-Api-Key": key},
        body=body,
        timeout=20.0,
    )
    return payload if isinstance(payload, dict) else {}


def resolve_user_hash(api=None) -> str:
    return _user_hash(api)


# ---------------------------------------------------------------- 本地数据读取


def local_rows(sql: str, params: dict | None = None) -> list[dict]:
    from sqlalchemy import text

    from src.core.database import SessionLocal

    db = SessionLocal()
    try:
        return [dict(row) for row in db.execute(text(sql), params or {}).mappings().all()]
    except Exception:  # noqa: BLE001 - 表缺失/沙箱环境按空处理
        return []
    finally:
        try:
            db.close()
        except Exception:  # noqa: BLE001
            pass


def local_questions() -> list[dict]:
    """本地题目：[{id, tags: list[str], document_id}]。"""
    rows = local_rows("SELECT id, tags FROM global_questions")
    prov = {
        str(r.get("question_id")): str(r.get("document_id"))
        for r in local_rows(
            "SELECT question_id, document_id FROM question_provenance WHERE document_id IS NOT NULL"
        )
    }
    refs = {
        str(r.get("question_id")): str(r.get("document_id"))
        for r in local_rows("SELECT question_id, document_id FROM question_refs")
    }
    out = []
    for row in rows:
        qid = str(row.get("id") or "")
        if not qid:
            continue
        tags: list[str] = []
        raw = row.get("tags")
        if raw:
            try:
                parsed = json.loads(raw) if isinstance(raw, str) else raw
                if isinstance(parsed, list):
                    tags = [str(t).strip() for t in parsed if str(t).strip()]
            except (ValueError, TypeError):
                tags = []
        out.append({"id": qid, "tags": tags, "document_id": prov.get(qid) or refs.get(qid)})
    return out


def local_answers() -> dict[str, dict]:
    """question_id → {correct, wrong, unknown, last_answered_at}。"""
    rows = local_rows(
        "SELECT question_id, status, COUNT(*) AS cnt, MAX(answered_at) AS last_at "
        "FROM quiz_answers GROUP BY question_id, status"
    )
    out: dict[str, dict] = {}
    for row in rows:
        qid = str(row.get("question_id") or "")
        if not qid:
            continue
        entry = out.setdefault(qid, {"correct": 0, "wrong": 0, "unknown": 0, "last_answered_at": None})
        status = str(row.get("status") or "").lower()
        count = int(row.get("cnt") or 0)
        if status == "correct":
            entry["correct"] += count
        elif status == "wrong":
            entry["wrong"] += count
        else:
            entry["unknown"] += count
        last_at = row.get("last_at")
        if last_at:
            iso = _iso(str(last_at).replace(" ", "T"))
            if iso and (not entry["last_answered_at"] or iso > entry["last_answered_at"]):
                entry["last_answered_at"] = iso
    return out


def local_document_domain_map(api=None) -> dict[str, str]:
    return cloud_document_domains(api)
