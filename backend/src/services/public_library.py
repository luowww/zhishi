"""公开资料书架（官方公开资料 + 开放教材）的目录抓取、校验与下载入库。

设计要点：
- 目录（catalog.json）与文件都由静态服务器托管（HTTPS）。后端代理目录、校验
  结构后下发给前端；下载文件在后端后台作业里完成，**先校验大小与 SHA-256，
  再交给资料库现有的 parse/segment/索引流水线**，与用户手动上传进入同一条链路。
- 下载地址只允许与目录同源、且位于目录同级 ``files/`` 下，禁止清单把请求引到
  任意外部地址；只放行 HTTPS（本地回环地址用于开发/测试）。
- 目录响应缓存 5 分钟；拉取失败时在 24 小时内回退上一次成功的缓存。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import posixpath
import re
import threading
import time
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx
from sqlalchemy.orm import Session

from ..core.config import config
from ..core.database import SessionLocal
from ..core.errors import AppError
from ..models import Document, KBCollection
from .jobs import jobs
from .kb import kb_service

logger = logging.getLogger(__name__)

USER_AGENT = "Zhishi-PublicLibrary/1.0"
PUBLIC_COLLECTION_ID = "public-library"
PUBLIC_COLLECTION_NAME = "公开资料"
ALLOWED_FILE_TYPES = {"pdf", "md", "txt"}

_ITEM_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,63}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_PATH_RE = re.compile(r"^files/[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$")

MAX_CATALOG_BYTES = 2 * 1024 * 1024
_LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1", "testserver"}


class CatalogFormatError(ValueError):
    """目录结构不符合约定。"""


_cache: dict[str, Any] = {"url": None, "payload": None, "fetched_at": 0.0, "fetched_iso": ""}
_cache_lock = threading.Lock()


def reset_cache() -> None:
    """测试/手动刷新用：清空目录缓存。"""
    with _cache_lock:
        _cache.update({"url": None, "payload": None, "fetched_at": 0.0, "fetched_iso": ""})


def _env_int(name: str, default: int) -> int:
    raw = (os.environ.get(name) or "").strip()
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def _cache_ttl() -> float:
    return float(_env_int("ZHISHI_PUBLIC_LIBRARY_CACHE_TTL", 300))


def _stale_ttl() -> float:
    return float(_env_int("ZHISHI_PUBLIC_LIBRARY_STALE_TTL", 24 * 3600))


def _max_item_bytes() -> int:
    mb = _env_int("ZHISHI_PUBLIC_LIBRARY_MAX_MB", 100)
    return min(mb, 512) * 1024 * 1024


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _required_text(value: Any, field: str, max_len: int) -> str:
    text = _text(value)
    if not text:
        raise ValueError(f"缺少 {field}")
    if len(text) > max_len:
        raise ValueError(f"{field} 过长")
    return text


def _is_local_http(url: str) -> bool:
    parts = urlsplit(url)
    return parts.scheme == "http" and parts.hostname in _LOCAL_HOSTS


def _allowed_scheme(url: str) -> bool:
    if url.startswith("https://"):
        return True
    return _is_local_http(url)


def _clean_license(raw: Any) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("缺少 license")
    license_id = _required_text(raw.get("id"), "license.id", 48)
    name = _required_text(raw.get("name"), "license.name", 80)
    # 署名义务是能下载的前提：没有署名文本的条目一律视为无效
    attribution = _required_text(raw.get("attribution"), "license.attribution", 1200)

    def _url(key: str) -> str | None:
        value = _text(raw.get(key))
        return value[:300] if value.startswith(("http://", "https://")) else None

    return {
        "id": license_id,
        "name": name,
        "url": _url("url"),
        "commercial_use": raw.get("commercial_use") is not False,
        "share_alike": raw.get("share_alike") is True,
        "attribution": attribution,
        "modifications": _text(raw.get("modifications"))[:120] or None,
        "source_url": _url("source_url"),
        "notes": _text(raw.get("notes"))[:300] or None,
    }


def _clean_item(raw: Any, group_ids: set[str]) -> dict | None:
    if not isinstance(raw, dict):
        logger.warning("公开资料目录条目不是对象，已跳过")
        return None
    try:
        item_id = _required_text(raw.get("id"), "id", 64)
        if not _ITEM_ID_RE.match(item_id):
            raise ValueError("id 格式非法")
        group = _required_text(raw.get("group"), "group", 64)
        if group not in group_ids:
            raise ValueError("group 不在 groups 中")
        title = _required_text(raw.get("title"), "title", 160)
        version = _required_text(raw.get("version"), "version", 40)
        file_name = _required_text(raw.get("file_name"), "file_name", 200)
        if any(ch in file_name for ch in '/\\:*?"<>|') or file_name in {".", ".."}:
            raise ValueError("file_name 含非法字符")
        file_type = _required_text(raw.get("file_type"), "file_type", 10).lower()
        if file_type not in ALLOWED_FILE_TYPES:
            raise ValueError("file_type 不支持")
        path = _required_text(raw.get("path"), "path", 140)
        if not _PATH_RE.match(path) or ".." in path or "//" in path or "\\" in path:
            raise ValueError("path 非法")
        if not path.lower().endswith("." + file_type):
            raise ValueError("path 后缀与 file_type 不一致")
        size = raw.get("size")
        if not isinstance(size, int) or isinstance(size, bool) or size <= 0:
            raise ValueError("size 非法")
        if size > _max_item_bytes():
            raise ValueError("size 超过上限")
        sha256 = _required_text(raw.get("sha256"), "sha256", 64).lower()
        if not _SHA256_RE.match(sha256):
            raise ValueError("sha256 非法")
        license_info = _clean_license(raw.get("license"))
        pages = raw.get("pages")
        if not isinstance(pages, int) or isinstance(pages, bool) or pages <= 0:
            pages = None
        published = raw.get("published") is True
        hold_reason = _text(raw.get("hold_reason"))[:300] or None
    except ValueError as exc:
        logger.warning("公开资料目录条目无效，已跳过：%s", exc)
        return None
    return {
        "id": item_id,
        "group": group,
        "title": title,
        "subtitle": _text(raw.get("subtitle"))[:160] or None,
        "summary": _text(raw.get("summary"))[:400],
        "category": _text(raw.get("category"))[:40],
        "version": version,
        "file_name": file_name,
        "path": path,
        "file_type": file_type,
        "size": size,
        "sha256": sha256,
        "pages": pages,
        "license": license_info,
        "published": published,
        "hold_reason": hold_reason,
    }


def validate_catalog(raw: Any) -> dict:
    """校验并清理远端目录。顶层不合法直接拒绝；单条不合法跳过并记日志。"""
    if not isinstance(raw, dict):
        raise CatalogFormatError("顶层不是对象")
    if raw.get("schema_version") != 1:
        raise CatalogFormatError("不支持的 schema_version")
    raw_groups, raw_items = raw.get("groups"), raw.get("items")
    if not isinstance(raw_groups, list) or not isinstance(raw_items, list):
        raise CatalogFormatError("缺少 groups / items")
    groups: list[dict] = []
    group_ids: set[str] = set()
    for group in raw_groups:
        if not isinstance(group, dict):
            continue
        gid, name = _text(group.get("id")), _text(group.get("name"))
        if not gid or not name or gid in group_ids:
            continue
        group_ids.add(gid)
        groups.append(
            {
                "id": gid[:40],
                "name": name[:80],
                "description": _text(group.get("description"))[:300],
            }
        )
    items: list[dict] = []
    seen: set[str] = set()
    for raw_item in raw_items:
        item = _clean_item(raw_item, group_ids)
        if item is None:
            continue
        if item["id"] in seen:
            logger.warning("公开资料目录条目重复，已跳过：%s", item["id"])
            continue
        seen.add(item["id"])
        items.append(item)
    if not items:
        raise CatalogFormatError("目录中没有任何有效条目")
    catalog_version = _text(raw.get("catalog_version"))[:40] or "unknown"
    generated_at = _text(raw.get("generated_at"))[:40]
    return {
        "schema_version": 1,
        "catalog_version": catalog_version,
        "generated_at": generated_at,
        "groups": groups,
        "items": items,
    }


def _fetch_remote(url: str) -> dict:
    if not _allowed_scheme(url):
        raise AppError(
            "公开资料目录地址必须为 HTTPS",
            status_code=502,
            code="PUBLIC_LIBRARY_INVALID_CATALOG_URL",
        )
    try:
        resp = httpx.get(
            url,
            timeout=httpx.Timeout(10.0, connect=5.0),
            follow_redirects=True,
            headers={"Accept": "application/json", "User-Agent": USER_AGENT},
        )
    except httpx.HTTPError as exc:
        raise AppError(
            "公开资料目录暂时无法获取，请检查网络后重试",
            status_code=502,
            code="PUBLIC_LIBRARY_UNAVAILABLE",
        ) from exc
    if resp.status_code != 200:
        raise AppError(
            f"公开资料目录暂时无法获取（HTTP {resp.status_code}）",
            status_code=502,
            code="PUBLIC_LIBRARY_UNAVAILABLE",
        )
    if len(resp.content) > MAX_CATALOG_BYTES:
        raise AppError(
            "公开资料目录体积异常，已拒绝",
            status_code=502,
            code="PUBLIC_LIBRARY_INVALID_CATALOG",
        )
    try:
        raw = json.loads(resp.content.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise AppError(
            "公开资料目录格式错误",
            status_code=502,
            code="PUBLIC_LIBRARY_INVALID_CATALOG",
        ) from exc
    try:
        return validate_catalog(raw)
    except CatalogFormatError as exc:
        raise AppError(
            f"公开资料目录格式错误：{exc}",
            status_code=502,
            code="PUBLIC_LIBRARY_INVALID_CATALOG",
        ) from exc


def load_catalog(force: bool = False) -> tuple[dict, str, str]:
    """返回 (目录, 来源 remote/cache, 抓取时间)。"""
    url = config.public_library_url
    now = time.monotonic()
    with _cache_lock:
        same_url = _cache["url"] == url
        cached = _cache["payload"] if same_url else None
        fetched_at = float(_cache["fetched_at"]) if same_url else 0.0
        fetched_iso = _cache["fetched_iso"] if same_url else ""
    if not force and cached is not None and (now - fetched_at) < _cache_ttl():
        return cached, "remote", fetched_iso
    try:
        catalog = _fetch_remote(url)
    except AppError:
        if cached is not None and (now - fetched_at) < _stale_ttl():
            logger.warning("公开资料目录拉取失败，回退到缓存（%s）", fetched_iso)
            return cached, "cache", fetched_iso
        raise
    fetched_iso = _now_iso()
    with _cache_lock:
        _cache.update(
            {"url": url, "payload": catalog, "fetched_at": now, "fetched_iso": fetched_iso}
        )
    return catalog, "remote", fetched_iso


def _resolve_item_url(catalog_url: str, item_path: str) -> str:
    """把清单里的相对路径解析成下载地址，并强制同源 + files/ 目录。"""
    base = urlsplit(catalog_url)
    base_dir = posixpath.dirname(base.path)
    joined = urljoin(catalog_url, item_path)
    parts = urlsplit(joined)
    if not _allowed_scheme(joined):
        raise AppError(
            "公开资料下载地址必须使用 HTTPS",
            status_code=502,
            code="PUBLIC_LIBRARY_INVALID_DOWNLOAD_URL",
        )
    if (parts.scheme, parts.hostname, parts.port) != (base.scheme, base.hostname, base.port):
        raise AppError(
            "公开资料下载地址与目录不同源，已拒绝",
            status_code=502,
            code="PUBLIC_LIBRARY_INVALID_DOWNLOAD_URL",
        )
    prefix = (base_dir.rstrip("/") + "/files/") if base_dir else "/files/"
    if not parts.path.startswith(prefix) or ".." in parts.path:
        raise AppError(
            "公开资料下载路径不在 files/ 目录内，已拒绝",
            status_code=502,
            code="PUBLIC_LIBRARY_INVALID_DOWNLOAD_URL",
        )
    return joined


def _download_item(job, item: dict, catalog_url: str) -> bytes:
    """流式下载并校验大小/SHA-256；任何不符都直接取消安装。"""
    url = _resolve_item_url(catalog_url, item["path"])
    expected_size = int(item["size"])
    expected_sha = item["sha256"]
    digest = hashlib.sha256()
    buf = bytearray()
    last_pct = -1
    try:
        with httpx.stream(
            "GET",
            url,
            timeout=httpx.Timeout(30.0, connect=10.0),
            follow_redirects=False,
            headers={"Accept": "*/*", "User-Agent": USER_AGENT},
        ) as resp:
            if resp.status_code != 200:
                raise AppError(
                    f"下载失败（HTTP {resp.status_code}）",
                    status_code=502,
                    code="PUBLIC_LIBRARY_DOWNLOAD_FAILED",
                )
            declared = (resp.headers.get("content-length") or "").strip()
            if declared.isdigit() and int(declared) != expected_size:
                raise AppError(
                    "文件大小与目录不一致，已取消安装",
                    code="PUBLIC_LIBRARY_SIZE_MISMATCH",
                )
            received = 0
            for chunk in resp.iter_bytes(1 << 16):
                if not chunk:
                    continue
                received += len(chunk)
                if received > expected_size:
                    raise AppError(
                        "文件大小超过目录声明，已取消安装",
                        code="PUBLIC_LIBRARY_SIZE_MISMATCH",
                    )
                buf.extend(chunk)
                digest.update(chunk)
                pct = int(received * 100 / max(1, expected_size))
                if pct != last_pct and (pct - last_pct >= 5 or pct >= 100):
                    last_pct = pct
                    job.report(
                        message=f"正在下载… {pct}%",
                        progress=min(0.65, 0.05 + 0.6 * received / max(1, expected_size)),
                    )
    except httpx.HTTPError as exc:
        raise AppError(
            "下载失败，请检查网络后重试",
            status_code=502,
            code="PUBLIC_LIBRARY_DOWNLOAD_FAILED",
        ) from exc
    if len(buf) != expected_size:
        raise AppError("文件大小与目录不一致，已取消安装", code="PUBLIC_LIBRARY_SIZE_MISMATCH")
    if digest.hexdigest() != expected_sha:
        raise AppError(
            "文件校验失败（SHA-256 不一致），已取消安装",
            code="PUBLIC_LIBRARY_CHECKSUM_MISMATCH",
        )
    return bytes(buf)


def _ensure_public_collection(db: Session) -> KBCollection:
    """固定 id 的「公开资料」分区：多端同步后 id 一致，不会各建各的。"""
    col = db.get(KBCollection, PUBLIC_COLLECTION_ID)
    if col is None:
        col = (
            db.query(KBCollection)
            .filter(KBCollection.name == PUBLIC_COLLECTION_NAME, KBCollection.zone == "study")
            .first()
        )
    if col is not None:
        return col
    col = KBCollection(
        id=PUBLIC_COLLECTION_ID,
        name=PUBLIC_COLLECTION_NAME,
        zone="study",
        description="从公开资料书架下载入库的资料（可删除、可重新下载）",
    )
    db.add(col)
    db.commit()
    db.refresh(col)
    try:
        from .kb import _enqueue_collection

        _enqueue_collection(db, col)
    except Exception:  # noqa: BLE001 - 同步失败不影响下载
        logger.warning("公开资料分区入队失败", exc_info=True)
    return col


def _latest_installed(db: Session, item_id: str) -> Document | None:
    """该条目在「公开资料」分区里的官方文档；个人资料即使被旧版本误标也不当作官方资料。"""
    public_col = _public_collection_id(db)
    if public_col is None:
        return None
    return (
        db.query(Document)
        .filter(
            Document.public_item_id == item_id,
            Document.collection_id == public_col,
        )
        .order_by(Document.created_at.desc())
        .first()
    )


def _public_collection_id(db: Session) -> str | None:
    if db.get(KBCollection, PUBLIC_COLLECTION_ID) is not None:
        return PUBLIC_COLLECTION_ID
    col = (
        db.query(KBCollection)
        .filter(KBCollection.name == PUBLIC_COLLECTION_NAME, KBCollection.zone == "study")
        .first()
    )
    return col.id if col is not None else None


def _find_item(catalog: dict, item_id: str) -> dict | None:
    return next((item for item in catalog["items"] if item["id"] == item_id), None)


def catalog(db: Session, *, force: bool = False) -> dict:
    data, source, fetched_at = load_catalog(force=force)
    # 只有 published=True 的条目会下发给客户端；未上架条目（如 GFDL 待合规）留在远端目录里
    items = [item for item in data["items"] if item.get("published")]
    item_ids = [item["id"] for item in items]
    installed: dict[str, Document] = {}
    public_col = _public_collection_id(db)
    if item_ids and public_col is not None:
        rows = (
            db.query(Document)
            .filter(
                Document.public_item_id.in_(item_ids),
                Document.collection_id == public_col,
            )
            .order_by(Document.created_at.asc())
            .all()
        )
        for row in rows:
            if row.public_item_id:
                installed[row.public_item_id] = row
    out_items = []
    for item in items:
        entry = dict(item)
        doc = installed.get(item["id"])
        if doc is not None:
            entry["installed"] = {
                "document_id": doc.id,
                "version": doc.public_item_version or "",
                "status": doc.indexing_status or "processing",
            }
            entry["update_available"] = bool(
                doc.public_item_version and doc.public_item_version != item["version"]
            )
        else:
            entry["installed"] = None
            entry["update_available"] = False
        out_items.append(entry)
    return {
        "schema_version": data["schema_version"],
        "catalog_version": data["catalog_version"],
        "generated_at": data["generated_at"],
        "groups": data["groups"],
        "items": out_items,
        "source": source,
        "fetched_at": fetched_at,
    }


def _cleanup_failed_install(db: Session, item_id: str, content_hash: str) -> None:
    """首次安装失败时清掉本次留下的半成品文档与文件，不碰其它资料。"""
    rows = (
        db.query(Document)
        .filter(
            Document.public_item_id == item_id,
            Document.content_hash == content_hash,
        )
        .all()
    )
    for row in rows:
        try:
            kb_service.delete_document(db, row.id)
        except Exception:  # noqa: BLE001 - 清理失败只记日志，不掩盖原始错误
            logger.warning("清理安装失败的公开资料失败 doc=%s", row.id, exc_info=True)
            db.rollback()
    # 失败过程中可能新建了唯一的全局内容记录，清理它避免留下指向已删文件的空壳
    try:
        from ..models import GlobalDocument

        gdoc = (
            db.query(GlobalDocument)
            .filter(GlobalDocument.content_hash == content_hash)
            .first()
        )
        if gdoc is not None:
            still_used = (
                db.query(Document).filter(Document.global_document_id == gdoc.id).count()
            )
            if not still_used:
                db.delete(gdoc)
                db.commit()
    except Exception:  # noqa: BLE001
        db.rollback()
        logger.warning("清理公开资料全局内容记录失败", exc_info=True)


def _install_worker(job, item: dict, catalog_url: str) -> dict:
    job.report(message="正在下载…", progress=0.02)
    content = _download_item(job, item, catalog_url)
    content_hash = hashlib.sha256(content).hexdigest()
    job.report(message="校验通过，正在加入资料库…", progress=0.7)

    db = SessionLocal()
    try:
        collection = _ensure_public_collection(db)
        installed = _latest_installed(db, item["id"])
        if installed is not None:
            # Issue #26：已有官方资料时**原地更新**，保留文档 ID —— 笔记、刷题记录、
            # 辅导会话、学习计划都按 document_id 关联，ID 不变这些记录就不会丢。
            # 新版本先在暂存文档里解析/分段成功后才切换；失败则保留当前可用版本。
            job.report(message="正在解析新版本…", progress=0.75)
            doc = kb_service.replace_document_content(
                db,
                installed.id,
                filename=item["file_name"],
                content=content,
                public_item_id=item["id"],
                public_item_version=item["version"],
            )
            job.report(message="已更新，当前版本已可用", progress=0.95)
            return {
                "document_id": doc.id,
                "item_id": item["id"],
                "version": item["version"],
                "indexing_status": doc.indexing_status,
                "replaced_document_ids": [],
                "updated_in_place": True,
            }

        # 首次安装：始终创建归属独立的官方文档。资料库里即使已有相同内容的个人文档，
        # 也只复用内容（内容寻址）而不会把个人文档标记成官方资料，更不会去删改它。
        try:
            doc = kb_service.ingest_upload(
                db,
                filename=item["file_name"],
                content=content,
                collection_id=collection.id,
                async_parse=False,
                public_item_id=item["id"],
                public_item_version=item["version"],
                allow_duplicate_content=True,
            )
        except AppError:
            _cleanup_failed_install(db, item["id"], content_hash)
            raise
        except Exception:
            _cleanup_failed_install(db, item["id"], content_hash)
            raise
        parsing = doc.indexing_status == "processing"
        job.report(
            message="已加入资料库，后台解析中…" if parsing else "已加入资料库",
            progress=0.95,
        )
        return {
            "document_id": doc.id,
            "item_id": item["id"],
            "version": item["version"],
            "indexing_status": doc.indexing_status,
            "replaced_document_ids": [],
            "updated_in_place": False,
        }
    finally:
        db.close()


def start_install(db: Session, item_id: str, *, force: bool = False) -> dict:
    item_id = (item_id or "").strip()
    if not item_id:
        raise AppError("缺少资料标识")
    data, _source, _fetched_at = load_catalog()
    item = _find_item(data, item_id)
    if item is None or not item.get("published"):
        raise AppError(
            "该公开资料不存在或暂未上架",
            status_code=404,
            code="PUBLIC_LIBRARY_ITEM_NOT_FOUND",
        )
    existing = _latest_installed(db, item_id)
    if (
        existing is not None
        and existing.public_item_version == item["version"]
        and not force
    ):
        return {
            "status": "already_installed",
            "document_id": existing.id,
            "message": "该资料已在资料库中",
        }
    catalog_url = config.public_library_url
    job = jobs.submit(
        "public_library_install",
        lambda job_handle: _install_worker(job_handle, item, catalog_url),
        title=f"下载公开资料《{item['title']}》",
        key=f"public-library:{item['id']}:{item['version']}",
    )
    return {
        "status": "started",
        "job_id": job["id"],
        "message": "已开始下载",
    }
