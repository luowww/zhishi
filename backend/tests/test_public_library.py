"""公开资料书架：目录校验、下载校验、入库与状态合并的回归测试。

不触网：用本地 ThreadingHTTPServer 模拟静态目录（/catalog.json + /files/*），
通过 ZHISHI_PUBLIC_LIBRARY_URL 注入地址。
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from src.core.database import SessionLocal
from src.main import app
from src.models import Document, DocumentSegment, KBCollection
from src.services import public_library as svc

client = TestClient(app)


@pytest.fixture(autouse=True)
def _logged_in(monkeypatch):
    """接口走会话中间件：测试里直接让任意请求都被视为已登录。"""
    from src.services import auth as auth_service

    monkeypatch.setattr(
        auth_service,
        "resolve_session",
        lambda db, token: SimpleNamespace(id=1, username="tester"),
    )

MD_TEXT = "# 公开资料测试\n\n## 第一章\n\n极限的定义与性质。\n\n## 第二章\n\n导数的定义。\n"
MD = MD_TEXT.encode("utf-8")


class _SiteState:
    def __init__(self) -> None:
        self.fail = False
        self.requests = 0


class _Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, directory: str | None = None, site: _SiteState | None = None, **kwargs):
        self.site = site
        super().__init__(*args, directory=directory, **kwargs)

    def log_message(self, format, *args):  # noqa: A002 - 静音测试日志
        pass

    def do_GET(self):
        assert self.site is not None
        self.site.requests += 1
        if self.site.fail:
            self.send_error(500, "simulated outage")
            return
        super().do_GET()


def _item(item_id: str, *, sha: str | None = None, size: int | None = None, version: str = "2026.12",
          published: bool = True, path: str = "files/demo.md", file_type: str = "md") -> dict:
    return {
        "id": item_id,
        "group": "official-guide",
        "title": "公开资料示例",
        "subtitle": "测试条目",
        "summary": "用于测试的公开资料条目。",
        "category": "测试",
        "version": version,
        "file_name": "公开资料示例.md",
        "path": path,
        "file_type": file_type,
        "size": len(MD) if size is None else size,
        "sha256": hashlib.sha256(MD).hexdigest() if sha is None else sha,
        "license": {
            "id": "ZHIJIAN-ORIGINAL",
            "name": "竹渐原创内容",
            "attribution": "竹渐整理，不含真题。",
            "modifications": None,
        },
        "published": published,
        "hold_reason": None if published else "待合规确认",
    }


def _catalog(items: list[dict], version: str = "2026.12.30") -> dict:
    return {
        "schema_version": 1,
        "catalog_version": version,
        "generated_at": "2026-12-30T00:00:00Z",
        "groups": [
            {"id": "official-guide", "name": "官方公开资料", "description": "测试分组"},
        ],
        "items": items,
    }


@pytest.fixture()
def site(tmp_path: Path, monkeypatch):
    files_dir = tmp_path / "files"
    files_dir.mkdir(parents=True)
    (files_dir / "demo.md").write_bytes(MD)
    (tmp_path / "catalog.json").write_text(
        json.dumps(_catalog([_item("public-demo")]), ensure_ascii=False), encoding="utf-8"
    )
    state = _SiteState()
    handler = partial(_Handler, directory=str(tmp_path), site=state)
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    monkeypatch.setenv("ZHISHI_PUBLIC_LIBRARY_URL", f"{base}/catalog.json")
    svc.reset_cache()
    try:
        yield {"base": base, "state": state, "root": tmp_path}
    finally:
        svc.reset_cache()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def _write_catalog(site: dict, items: list[dict]) -> None:
    (site["root"] / "catalog.json").write_text(
        json.dumps(_catalog(items), ensure_ascii=False), encoding="utf-8"
    )
    svc.reset_cache()


def _wait_job(job_id: str, timeout: float = 15.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        resp = client.get(f"/api/v1/jobs/{job_id}")
        assert resp.status_code == 200
        job = resp.json()
        if job["status"] in ("done", "failed", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} did not finish in {timeout}s")


def test_catalog_hides_unpublished_and_exposes_published(db, site):
    _write_catalog(
        site,
        [
            _item("public-demo"),
            _item("public-held", published=False),
        ],
    )
    resp = client.get("/api/v1/public-library/catalog")
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["catalog_version"] == "2026.12.30"
    assert body["source"] == "remote"
    ids = [item["id"] for item in body["items"]]
    assert ids == ["public-demo"], "未上架条目不应下发给客户端"
    item = body["items"][0]
    assert item["installed"] is None and item["update_available"] is False
    assert item["license"]["attribution"] == "竹渐整理，不含真题。"


def test_install_downloads_verifies_and_ingests(db, site):
    resp = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    assert resp.status_code == 200, resp.text
    started = resp.json()
    assert started["status"] == "started" and started["job_id"]

    job = _wait_job(started["job_id"])
    assert job["status"] == "done", job
    result = job["result"]
    doc_id = result["document_id"]
    assert result["item_id"] == "public-demo"
    assert result["version"] == "2026.12"

    with SessionLocal() as session:
        doc = session.get(Document, doc_id)
        assert doc is not None
        assert doc.public_item_id == "public-demo"
        assert doc.public_item_version == "2026.12"
        assert doc.content_hash == hashlib.sha256(MD).hexdigest()
        assert doc.indexing_status == "completed"
        assert doc.zone == "study"
        collection = session.get(KBCollection, doc.collection_id)
        assert collection is not None
        assert collection.name == "公开资料"
        assert collection.id == "public-library"
        segments = (
            session.query(DocumentSegment).filter(DocumentSegment.document_id == doc_id).count()
        )
        assert segments > 0, "公开资料入库后应完成分段"

    catalog = client.get("/api/v1/public-library/catalog").json()
    installed = next(i for i in catalog["items"] if i["id"] == "public-demo")
    assert installed["installed"] == {
        "document_id": doc_id,
        "version": "2026.12",
        "status": "completed",
    }
    assert installed["update_available"] is False

    again = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    assert again.status_code == 200
    assert again.json()["status"] == "already_installed"
    assert again.json()["document_id"] == doc_id


def test_install_rejects_checksum_mismatch(db, site):
    _write_catalog(site, [_item("public-bad", sha="0" * 64)])
    resp = client.post("/api/v1/public-library/install", json={"item_id": "public-bad"})
    assert resp.status_code == 200, resp.text
    job = _wait_job(resp.json()["job_id"])
    assert job["status"] == "failed", job
    assert "SHA-256" in (job["error"] or "")
    with SessionLocal() as session:
        assert session.query(Document).filter(Document.public_item_id == "public-bad").count() == 0

    catalog = client.get("/api/v1/public-library/catalog").json()
    bad = next(i for i in catalog["items"] if i["id"] == "public-bad")
    assert bad["installed"] is None


def test_install_rejects_size_mismatch(db, site):
    _write_catalog(site, [_item("public-small", size=10)])
    resp = client.post("/api/v1/public-library/install", json={"item_id": "public-small"})
    assert resp.status_code == 200, resp.text
    job = _wait_job(resp.json()["job_id"])
    assert job["status"] == "failed", job
    assert "大小" in (job["error"] or "")
    with SessionLocal() as session:
        assert session.query(Document).filter(Document.public_item_id == "public-small").count() == 0


def test_install_upgrade_replaces_old_document(db, site):
    first = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    old_job = _wait_job(first.json()["job_id"])
    old_doc_id = old_job["result"]["document_id"]

    new_md = (MD_TEXT + "\n\n## 第三章\n\n新增章节。\n").encode("utf-8")
    (site["root"] / "files" / "demo-v2.md").write_bytes(new_md)
    upgraded = _item("public-demo", version="2027.01", path="files/demo-v2.md")
    upgraded["sha256"] = hashlib.sha256(new_md).hexdigest()
    upgraded["size"] = len(new_md)
    _write_catalog(site, [upgraded])

    catalog = client.get("/api/v1/public-library/catalog").json()
    state = catalog["items"][0]
    assert state["update_available"] is True
    assert state["installed"]["version"] == "2026.12"

    resp = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    job = _wait_job(resp.json()["job_id"])
    assert job["status"] == "done", job
    new_doc_id = job["result"]["document_id"]
    assert new_doc_id != old_doc_id
    assert old_doc_id in job["result"]["replaced_document_ids"]
    with SessionLocal() as session:
        assert session.get(Document, old_doc_id) is None, "升级后应替换旧版本文档"
        rows = session.query(Document).filter(Document.public_item_id == "public-demo").all()
        assert [row.id for row in rows] == [new_doc_id]
        assert rows[0].public_item_version == "2027.01"


def test_install_rejects_unknown_or_unpublished_item(db, site):
    _write_catalog(site, [_item("public-demo"), _item("public-held", published=False)])
    missing = client.post("/api/v1/public-library/install", json={"item_id": "nope"})
    assert missing.status_code == 404
    assert "不存在" in missing.json()["detail"]
    held = client.post("/api/v1/public-library/install", json={"item_id": "public-held"})
    assert held.status_code == 404


def test_catalog_falls_back_to_cache_when_remote_fails(db, site):
    first = client.get("/api/v1/public-library/catalog")
    assert first.status_code == 200 and first.json()["source"] == "remote"
    site["state"].fail = True
    second = client.get("/api/v1/public-library/catalog?refresh=true")
    assert second.status_code == 200
    body = second.json()
    assert body["source"] == "cache"
    assert [item["id"] for item in body["items"]] == ["public-demo"]


def test_catalog_unavailable_without_cache_returns_502(db, site, monkeypatch):
    svc.reset_cache()
    monkeypatch.setenv("ZHISHI_PUBLIC_LIBRARY_URL", "http://127.0.0.1:9/catalog.json")
    resp = client.get("/api/v1/public-library/catalog")
    assert resp.status_code == 502
    assert "公开资料目录暂时无法获取" in resp.json()["detail"]


def test_resolve_item_url_enforces_same_origin_and_files_dir():
    catalog_url = "https://bamborder.com/zhishi-updates/public-library/catalog.json"
    assert (
        svc._resolve_item_url(catalog_url, "files/ula.pdf")
        == "https://bamborder.com/zhishi-updates/public-library/files/ula.pdf"
    )
    for bad in (
        "https://evil.example/files/x.pdf",
        "http://bamborder.com/files/x.pdf",
        "files/../catalog.json",
        "../files/x.pdf",
    ):
        with pytest.raises(Exception) as excinfo:
            svc._resolve_item_url(catalog_url, bad)
        assert "https" in str(excinfo.value).lower() or "拒绝" in str(excinfo.value)


def test_validate_catalog_skips_invalid_items_and_rejects_bad_top_level():
    with pytest.raises(svc.CatalogFormatError):
        svc.validate_catalog({"schema_version": 2, "groups": [], "items": []})
    with pytest.raises(svc.CatalogFormatError):
        svc.validate_catalog({"schema_version": 1, "groups": [], "items": []})

    good = _item("public-demo")
    no_attribution = _item("public-no-attribution")
    no_attribution["license"] = {"id": "X", "name": "X", "attribution": ""}
    escape = _item("public-escape", path="files/../catalog.json")
    bad_sha = _item("public-bad-sha", sha="xyz")
    result = svc.validate_catalog(_catalog([good, no_attribution, escape, bad_sha, "oops"]))
    assert [item["id"] for item in result["items"]] == ["public-demo"]
