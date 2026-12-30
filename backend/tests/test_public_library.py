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
from src.core.storage import storage
from src.main import app
from src.models import (
    Document,
    DocumentSegment,
    GlobalQuestion,
    KBCollection,
    QuizAnswer,
    QuizSession,
    QuizSessionQuestion,
    UserNote,
)
from src.services import public_library as svc
from src.services.kb import kb_service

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


MD_V2_TEXT = MD_TEXT + "\n\n## 第三章\n\n新增章节。\n"
MD_V2 = MD_V2_TEXT.encode("utf-8")


def _publish_v2(site: dict, item_id: str = "public-demo") -> None:
    (site["root"] / "files" / "demo-v2.md").write_bytes(MD_V2)
    upgraded = _item(item_id, version="2027.01", path="files/demo-v2.md")
    upgraded["sha256"] = hashlib.sha256(MD_V2).hexdigest()
    upgraded["size"] = len(MD_V2)
    _write_catalog(site, [upgraded])


def _seed_learning_data(doc_id: str) -> None:
    """在文档上挂一条笔记 + 一场刷题会话/答题记录，模拟用户学习数据。"""
    with SessionLocal() as session:
        session.add(
            UserNote(
                id="note_keep",
                document_id=doc_id,
                title="我的笔记",
                content_md="重点：极限的定义",
                folder="我的笔记",
            )
        )
        session.add(
            GlobalQuestion(
                id="q_pub_1",
                content_hash="hash-q-pub-1",
                stem="极限的定义是什么？",
                question_type="single_choice",
                answer="A",
                explanation="按定义判断。",
            )
        )
        session.add(
            QuizSession(id="quiz_keep", document_id=doc_id, title="极限练习", status="completed")
        )
        session.add(
            QuizSessionQuestion(session_id="quiz_keep", question_id="q_pub_1", order_index=0)
        )
        session.add(
            QuizAnswer(
                id="ans_keep",
                session_id="quiz_keep",
                question_id="q_pub_1",
                user_answer="A",
                status="correct",
            )
        )
        session.commit()


def _assert_learning_data_intact(doc_id: str) -> None:
    with SessionLocal() as session:
        note = session.get(UserNote, "note_keep")
        assert note is not None, "更新后笔记不应丢失"
        assert note.document_id == doc_id
        assert note.content_md == "重点：极限的定义"
        quiz = session.get(QuizSession, "quiz_keep")
        assert quiz is not None and quiz.document_id == doc_id, "更新后刷题会话不应丢失"
        answer = session.get(QuizAnswer, "ans_keep")
        assert answer is not None, "更新后答题记录不应丢失"
        assert answer.question_id == "q_pub_1" and answer.status == "correct"
        assert (
            session.query(QuizSessionQuestion)
            .filter(QuizSessionQuestion.session_id == "quiz_keep")
            .count()
            == 1
        )


def _doc_dirs() -> set[str]:
    root = storage.base / "documents"
    return {p.name for p in root.iterdir()} if root.is_dir() else set()


def test_update_keeps_document_id_and_learning_records(db, site):
    """复现 A（成功更新）：升级后文档 ID 保留，笔记与答题记录仍可访问。"""
    first = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    old_job = _wait_job(first.json()["job_id"])
    doc_id = old_job["result"]["document_id"]
    assert storage.read_original(doc_id) == MD
    _seed_learning_data(doc_id)
    with SessionLocal() as session:
        old_segment_ids = {
            sid
            for (sid,) in session.query(DocumentSegment.id)
            .filter(DocumentSegment.document_id == doc_id)
            .all()
        }
    dirs_before = _doc_dirs()

    _publish_v2(site)
    catalog = client.get("/api/v1/public-library/catalog").json()
    state = catalog["items"][0]
    assert state["update_available"] is True
    assert state["installed"]["version"] == "2026.12"

    resp = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    job = _wait_job(resp.json()["job_id"])
    assert job["status"] == "done", job
    assert job["result"]["document_id"] == doc_id, "更新必须保留文档 ID"
    assert job["result"]["updated_in_place"] is True
    assert job["result"]["version"] == "2027.01"

    with SessionLocal() as session:
        rows = session.query(Document).filter(Document.public_item_id == "public-demo").all()
        assert [row.id for row in rows] == [doc_id], "不应新建第二份官方文档"
        assert rows[0].public_item_version == "2027.01"
        assert rows[0].content_hash == hashlib.sha256(MD_V2).hexdigest()
        assert rows[0].indexing_status == "completed"
        segments = (
            session.query(DocumentSegment)
            .filter(DocumentSegment.document_id == doc_id)
            .all()
        )
        assert segments and any("新增章节" in seg.content for seg in segments), "分段应更新为新版本内容"
        assert not (old_segment_ids & {seg.id for seg in segments}), "旧版本分段应被新分段替换"
    assert storage.read_original(doc_id) == MD_V2
    _assert_learning_data_intact(doc_id)

    catalog = client.get("/api/v1/public-library/catalog?refresh=true").json()
    installed = catalog["items"][0]["installed"]
    assert installed["document_id"] == doc_id and installed["version"] == "2027.01"
    # 升级不留下临时文档目录或备份目录
    assert _doc_dirs() == dirs_before and doc_id in dirs_before


def test_update_parse_failure_keeps_old_version(db, site):
    """复现 A（导入失败）：新版本解析失败时旧版本、文档 ID、记录原样保留。"""
    first = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    doc_id = _wait_job(first.json()["job_id"])["result"]["document_id"]
    _seed_learning_data(doc_id)
    dirs_before = _doc_dirs()

    _publish_v2(site)

    def _boom(*args, **kwargs):
        raise RuntimeError("模拟解析失败")

    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setattr(kb_service, "_parse_and_ingest", _boom)
    try:
        resp = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
        job = _wait_job(resp.json()["job_id"])
    finally:
        monkeypatch.undo()
    assert job["status"] == "failed", job
    assert "保留当前可用版本" in (job["error"] or "")

    with SessionLocal() as session:
        rows = session.query(Document).filter(Document.public_item_id == "public-demo").all()
        assert [row.id for row in rows] == [doc_id]
        assert rows[0].public_item_version == "2026.12", "失败后版本号不能变"
        assert rows[0].content_hash == hashlib.sha256(MD).hexdigest()
        assert rows[0].indexing_status == "completed"
        segments = (
            session.query(DocumentSegment)
            .filter(DocumentSegment.document_id == doc_id)
            .all()
        )
        assert segments and all("新增章节" not in seg.content for seg in segments)
        # 没有任何暂存文档残留
        assert (
            session.query(Document)
            .filter(Document.public_item_id.is_(None), Document.id != "doc_test")
            .count()
            == 0
        )
    assert storage.read_original(doc_id) == MD, "失败后原文件必须保持 v1"
    _assert_learning_data_intact(doc_id)
    assert _doc_dirs() == dirs_before, "失败后不应留下暂存目录或备份目录"

    catalog = client.get("/api/v1/public-library/catalog?refresh=true").json()
    installed = catalog["items"][0]["installed"]
    assert installed["document_id"] == doc_id and installed["version"] == "2026.12"
    assert catalog["items"][0]["update_available"] is True


def test_update_pdf_parse_failure_keeps_old_version(db, site):
    """复现 A（PDF 解析失败）：坏 PDF 不能让已装好的版本失效。"""
    first = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    doc_id = _wait_job(first.json()["job_id"])["result"]["document_id"]
    _seed_learning_data(doc_id)
    dirs_before = _doc_dirs()

    broken = b"%PDF-1.4\nthis is not a real pdf body\n"
    (site["root"] / "files" / "broken.pdf").write_bytes(broken)
    pdf_item = _item(
        "public-demo",
        version="2027.02",
        path="files/broken.pdf",
        file_type="pdf",
        sha=hashlib.sha256(broken).hexdigest(),
        size=len(broken),
    )
    pdf_item["file_name"] = "损坏的教材.pdf"
    _write_catalog(site, [pdf_item])

    resp = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    job = _wait_job(resp.json()["job_id"])
    assert job["status"] == "failed", job

    with SessionLocal() as session:
        rows = session.query(Document).filter(Document.public_item_id == "public-demo").all()
        assert [row.id for row in rows] == [doc_id]
        assert rows[0].public_item_version == "2026.12"
        assert rows[0].content_hash == hashlib.sha256(MD).hexdigest()
    assert storage.read_original(doc_id) == MD
    _assert_learning_data_intact(doc_id)
    assert _doc_dirs() == dirs_before


def test_install_with_identical_personal_file_keeps_ownership(db, site):
    """复现 B：同内容的个人文档不被官方资料占用，更新后个人文档/笔记保持不变。"""
    with SessionLocal() as session:
        session.add(KBCollection(id="personal-col", name="我的资料", zone="study"))
        session.add(
            Document(
                id="personal_doc",
                collection_id="personal-col",
                display_name="我的公开资料副本.md",
                zone="study",
                content_hash=hashlib.sha256(MD).hexdigest(),
                file_type="md",
                indexing_status="completed",
                segment_status="completed",
            )
        )
        session.add(
            UserNote(
                id="personal_note",
                document_id="personal_doc",
                collection_id="personal-col",
                title="个人笔记",
                content_md="我在个人资料里记的笔记",
                folder="我的笔记",
            )
        )
        session.commit()
    storage.save_original("personal_doc", "我的公开资料副本.md", MD)
    storage.save_parsed("personal_doc", "# 我的副本\n\n个人解读。\n")

    first = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    job = _wait_job(first.json()["job_id"])
    assert job["status"] == "done", job
    official_id = job["result"]["document_id"]
    assert official_id != "personal_doc", "官方资料必须拥有独立文档，不能占用个人文档"

    with SessionLocal() as session:
        personal = session.get(Document, "personal_doc")
        assert personal is not None
        assert personal.public_item_id is None, "个人文档不应被标记成官方资料"
        assert personal.public_item_version is None
        assert personal.collection_id == "personal-col"
        assert personal.content_hash == hashlib.sha256(MD).hexdigest()
        official = session.get(Document, official_id)
        assert official is not None
        assert official.public_item_id == "public-demo"
        assert official.public_item_version == "2026.12"
        assert official.collection_id == "public-library"
        note = session.get(UserNote, "personal_note")
        assert note is not None and note.document_id == "personal_doc"
        assert note.content_md == "我在个人资料里记的笔记"
    assert storage.read_original("personal_doc") == MD
    assert storage.read_parsed("personal_doc") == "# 我的副本\n\n个人解读。\n"

    _publish_v2(site)
    resp = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    job2 = _wait_job(resp.json()["job_id"])
    assert job2["status"] == "done", job2
    assert job2["result"]["document_id"] == official_id

    with SessionLocal() as session:
        personal = session.get(Document, "personal_doc")
        assert personal is not None, "更新官方资料不得删除个人文档"
        assert personal.public_item_id is None and personal.public_item_version is None
        assert personal.collection_id == "personal-col"
        assert personal.content_hash == hashlib.sha256(MD).hexdigest()
        note = session.get(UserNote, "personal_note")
        assert note is not None and note.document_id == "personal_doc"
        official = session.get(Document, official_id)
        assert official is not None and official.public_item_version == "2027.01"
        assert official.content_hash == hashlib.sha256(MD_V2).hexdigest()
    assert storage.read_original("personal_doc") == MD
    assert storage.read_original(official_id) == MD_V2

    catalog = client.get("/api/v1/public-library/catalog?refresh=true").json()
    assert catalog["items"][0]["installed"]["document_id"] == official_id


def test_legacy_flag_on_personal_document_is_not_treated_as_official(db, site):
    """旧版本把同内容个人文档误标成官方资料：新逻辑不把它当官方文档更新/覆盖。"""
    with SessionLocal() as session:
        session.add(KBCollection(id="personal-col", name="我的资料", zone="study"))
        session.add(
            Document(
                id="legacy_personal",
                collection_id="personal-col",
                display_name="我的副本.md",
                zone="study",
                content_hash=hashlib.sha256(MD).hexdigest(),
                file_type="md",
                indexing_status="completed",
                segment_status="completed",
                public_item_id="public-demo",
                public_item_version="2026.12",
            )
        )
        session.add(
            UserNote(
                id="legacy_note",
                document_id="legacy_personal",
                collection_id="personal-col",
                title="笔记",
                content_md="重要笔记",
                folder="我的笔记",
            )
        )
        session.commit()
    storage.save_original("legacy_personal", "我的副本.md", MD)
    storage.save_parsed("legacy_personal", "# 旧内容\n\n不能被覆盖\n")

    catalog = client.get("/api/v1/public-library/catalog").json()
    assert catalog["items"][0]["installed"] is None, "个人资料不应显示为已安装公开资料"

    first = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    job = _wait_job(first.json()["job_id"])
    assert job["status"] == "done", job
    official_id = job["result"]["document_id"]
    assert official_id != "legacy_personal"

    _publish_v2(site)
    resp = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    job2 = _wait_job(resp.json()["job_id"])
    assert job2["status"] == "done", job2
    assert job2["result"]["document_id"] == official_id

    with SessionLocal() as session:
        personal = session.get(Document, "legacy_personal")
        assert personal is not None and personal.collection_id == "personal-col"
        assert personal.content_hash == hashlib.sha256(MD).hexdigest()
        note = session.get(UserNote, "legacy_note")
        assert note is not None and note.document_id == "legacy_personal"
    assert storage.read_original("legacy_personal") == MD
    assert storage.read_parsed("legacy_personal") == "# 旧内容\n\n不能被覆盖\n"


def test_repeated_install_and_update_preserve_learning_records(db, site):
    """重复安装 / 强制重装 / 再次更新都不应丢失学习记录。"""
    first = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    doc_id = _wait_job(first.json()["job_id"])["result"]["document_id"]
    _seed_learning_data(doc_id)

    # 同版本再点一次：直接返回 already_installed，不改动任何数据
    again = client.post("/api/v1/public-library/install", json={"item_id": "public-demo"})
    assert again.json()["status"] == "already_installed"
    assert again.json()["document_id"] == doc_id

    # 强制重装同版本：原地替换，文档 ID 与记录保留
    forced = client.post(
        "/api/v1/public-library/install", json={"item_id": "public-demo", "force": True}
    )
    job = _wait_job(forced.json()["job_id"])
    assert job["status"] == "done", job
    assert job["result"]["document_id"] == doc_id
    _assert_learning_data_intact(doc_id)

    # 再升级一版，再强制重装一次
    _publish_v2(site)
    for payload in ({"item_id": "public-demo"}, {"item_id": "public-demo", "force": True}):
        resp = client.post("/api/v1/public-library/install", json=payload)
        job = _wait_job(resp.json()["job_id"])
        assert job["status"] == "done", job
        assert job["result"]["document_id"] == doc_id
        _assert_learning_data_intact(doc_id)

    with SessionLocal() as session:
        rows = session.query(Document).filter(Document.public_item_id == "public-demo").all()
        assert [row.id for row in rows] == [doc_id]
        assert rows[0].public_item_version == "2027.01"
    assert storage.read_original(doc_id) == MD_V2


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
