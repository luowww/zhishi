"""M0：英语插件听力音频的 Range（206/416）与流式上传落盘。

覆盖验收报告 B-1 的两个缺口：

- ``GET /papers/{paper_id}/audio/{audio_id}`` 走 ``FileResponse``：无 ``Range``
  返回 200 + 完整长度，带 ``Range`` 返回 206 + ``Content-Range``（长音频可 seek），
  越界 Range 稳定返回 416；路径穿越/文件不存在返回 404，响应头不泄露绝对路径。
- ``POST /papers/{paper_id}/audio`` 分块读写落盘：用假 ``UploadFile`` 记录
  ``read(size)`` 调用，证明没有 ``await file.read()`` 整块读；超大上传中途失败
  要清理半成品；真实 multipart 小文件内容一致、扩展名/大小校验语义不变。

不依赖真实 200MB 文件：分块用 3MB 假数据 + monkeypatch 上限验证清理路径。
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from src.plugins.builtin.english import papers, routes

# 音频扩展名 -> 期望 MIME（与 papers._AUDIO_MIME 保持一致）
MIME_CASES = [
    ("listen.mp3", "audio/mpeg"),
    ("listen.wav", "audio/wav"),
    ("listen.m4a", "audio/mp4"),
    ("listen.ogg", "audio/ogg"),
    ("listen.aac", "audio/aac"),
]


# ---------------------------------------------------------------- fixtures


@pytest.fixture()
def papers_home(tmp_path, monkeypatch):
    """把插件存储目录指到 pytest 临时目录，不碰真实 storage/plugins。"""
    root = tmp_path / "papers"

    def _dir() -> Path:
        root.mkdir(parents=True, exist_ok=True)
        return root

    monkeypatch.setattr(papers, "papers_dir", _dir)
    return root


@pytest.fixture()
def client(papers_home):
    """只挂 M0 两个路由的轻量 app：真实 multipart / ASGI / FileResponse 链路。"""
    app = FastAPI()
    app.add_api_route(
        "/papers/{paper_id}/audio", routes.upload_audio_route, methods=["POST"]
    )
    app.add_api_route("/papers/{paper_id}/audio/{audio_id}", routes.get_audio_route)
    with TestClient(app) as test_client:
        yield test_client


# ---------------------------------------------------------------- helpers


def _paper() -> str:
    return papers.create_paper("doc_test")["paper_id"]


def _staged_files() -> list[Path]:
    staging = papers.papers_dir() / papers.STAGING_DIR_NAME
    return list(staging.iterdir()) if staging.is_dir() else []


def _payload(size: int = 2048) -> bytes:
    return (bytes(range(256)) * ((size // 256) + 1))[:size]


class _ChunkedUpload:
    """假的 ``UploadFile``：记录每次 ``read(size)`` 的 size，按请求切块返回。"""

    def __init__(self, data: bytes, *, size: int | None = None, chunk: int | None = None):
        self._source = data
        self._pos = 0
        self._chunk = chunk
        self.filename = "listen.mp3"
        self.size = size
        self.reads: list[int] = []

    async def read(self, size: int = -1) -> bytes:
        self.reads.append(size)
        # 路由必须带分块大小；整块 read()（-1/None）说明又退回旧实现
        assert isinstance(size, int) and size > 0, "上传必须分块 read(size)，不能整块读"
        if self._chunk is not None:
            size = min(size, self._chunk)
        chunk = self._source[self._pos : self._pos + size]
        self._pos += len(chunk)
        return chunk


class _NoReadUpload:
    """声明体积已超限的假上传：路由不应再读 body。"""

    filename = "big.mp3"
    size = 3 * 1024 * 1024

    async def read(self, size: int = -1) -> bytes:  # pragma: no cover - 不应被调用
        raise AssertionError("超过声明上限时不应该读取 body")


# ---------------------------------------------------------------- GET Range


def test_get_audio_without_range_returns_full_body_and_mime(client, papers_home):
    paper_id = _paper()
    data = _payload()
    entry = papers.add_audio(paper_id, "listen.mp3", data, "听力一")

    resp = client.get(f"/papers/{paper_id}/audio/{entry['id']}")

    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("audio/mpeg")
    assert resp.headers["accept-ranges"] == "bytes"
    assert resp.headers["content-length"] == str(len(data))
    assert resp.content == data
    disposition = resp.headers["content-disposition"]
    assert disposition.startswith("inline;")
    assert entry["id"] in disposition
    assert "max-age=3600" in resp.headers["cache-control"]

    # 不泄露服务端绝对路径（只允许 MIME/文件名/长度这类元数据）
    wire = "\n".join(f"{key}: {value}" for key, value in resp.headers.items())
    assert str(papers_home) not in wire
    assert str(papers.papers_dir()) not in wire


def test_get_audio_range_returns_206_and_partial_bytes(client):
    paper_id = _paper()
    data = _payload(2048)
    entry = papers.add_audio(paper_id, "listen.mp3", data)
    url = f"/papers/{paper_id}/audio/{entry['id']}"

    # 播放器刚打开：前 1KB
    resp = client.get(url, headers={"Range": "bytes=0-1023"})
    assert resp.status_code == 206
    assert resp.headers["content-range"] == f"bytes 0-1023/{len(data)}"
    assert resp.headers["content-length"] == "1024"
    assert resp.content == data[:1024]

    # 拖动进度条：从 100 字节到结尾
    resp = client.get(url, headers={"Range": "bytes=100-"})
    assert resp.status_code == 206
    assert resp.headers["content-range"] == f"bytes 100-{len(data) - 1}/{len(data)}"
    assert resp.content == data[100:]

    # 拖到结尾附近：最后 256 字节（suffix range）
    resp = client.get(url, headers={"Range": "bytes=-256"})
    assert resp.status_code == 206
    assert (
        resp.headers["content-range"]
        == f"bytes {len(data) - 256}-{len(data) - 1}/{len(data)}"
    )
    assert resp.content == data[-256:]


def test_get_audio_unsatisfiable_and_malformed_range(client):
    paper_id = _paper()
    data = _payload(1024)
    entry = papers.add_audio(paper_id, "listen.mp3", data)
    url = f"/papers/{paper_id}/audio/{entry['id']}"

    # 越界 Range：Starlette FileResponse 稳定返回 416 + 总量（不再 200 整段回退）
    resp = client.get(url, headers={"Range": f"bytes={len(data) + 10}-"})
    assert resp.status_code == 416
    assert resp.headers["content-range"] == f"bytes */{len(data)}"

    # 语法非法的 Range：Starlette 1.10 判 400（若升版行为变化，这里应同步更新）
    resp = client.get(url, headers={"Range": "bytes=abc"})
    assert resp.status_code == 400


@pytest.mark.parametrize(("filename", "expected_mime"), MIME_CASES)
def test_get_audio_mime_follows_extension(client, filename, expected_mime):
    paper_id = _paper()
    entry = papers.add_audio(paper_id, filename, b"x" * 64)

    resp = client.get(f"/papers/{paper_id}/audio/{entry['id']}")

    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith(expected_mime)


def test_get_audio_404_for_missing_paper_audio_and_lost_file(client):
    paper_id = _paper()

    assert client.get(f"/papers/{paper_id}/audio/nope").status_code == 404
    assert client.get("/papers/unknown/audio/nope").status_code == 404

    # 非法 paper_id（路径穿越）直接调 handler：路由参数本来就不含斜杠
    with pytest.raises(HTTPException) as info:
        routes.get_audio_route(paper_id="../../etc", audio_id="x")
    assert info.value.status_code == 404

    # 文件登记在元数据里但磁盘上没了 -> 404
    entry = papers.add_audio(paper_id, "a.mp3", b"abc")
    path, _mime, _name = papers.get_audio_path(paper_id, entry["id"])
    path.unlink()
    assert papers.get_audio_path(paper_id, entry["id"]) is None
    with pytest.raises(HTTPException) as info:
        routes.get_audio_route(paper_id, entry["id"])
    assert info.value.status_code == 404


def test_get_audio_path_rejects_tampered_metadata(client):
    paper_id = _paper()
    entry = papers.add_audio(paper_id, "a.mp3", b"abc")

    # 模拟磁盘上的卷子 JSON 被改过：file 指向 audio 目录外
    meta_path = papers.papers_dir() / f"{paper_id}.json"
    paper = json.loads(meta_path.read_text(encoding="utf-8"))
    paper["audio"][0]["file"] = "../../../../etc/passwd"
    meta_path.write_text(json.dumps(paper), encoding="utf-8")

    assert papers.get_audio_path(paper_id, entry["id"]) is None
    with pytest.raises(HTTPException) as info:
        routes.get_audio_route(paper_id, entry["id"])
    assert info.value.status_code == 404


def test_get_audio_path_rejects_symlink_escape(client, papers_home):
    """纵深防御：audio 目录里被塞了指向外部的符号链接也不能读。"""
    paper_id = _paper()
    entry = papers.add_audio(paper_id, "a.mp3", b"abc")
    outside = papers_home / "secret.mp3"
    outside.write_bytes(b"secret")
    audio_dir = papers.papers_dir() / paper_id / "audio"
    link = audio_dir / "linked.mp3"
    try:
        link.symlink_to(outside)
    except (OSError, NotImplementedError):  # Windows 默认没符号链接权限
        pytest.skip("当前环境不能创建符号链接")

    paper = papers.get_paper(paper_id)
    paper["audio"].append(
        {"id": "linked", "file": "linked.mp3", "mime": "audio/mpeg", "size": 6}
    )
    (papers.papers_dir() / f"{paper_id}.json").write_text(
        json.dumps(paper), encoding="utf-8"
    )

    assert entry["id"] != "linked"
    assert papers.get_audio_path(paper_id, "linked") is None


# ---------------------------------------------------------------- POST 流式上传


def test_upload_multipart_small_file_persists_exact_content(client):
    paper_id = _paper()
    data = b"ID3\x04\x00" + _payload(1024)

    resp = client.post(
        f"/papers/{paper_id}/audio",
        files={"file": ("listen.mp3", data, "audio/mpeg")},
        data={"label": "听力一"},
    )

    assert resp.status_code == 200, resp.text
    body = resp.json()
    audio = body["audio"]
    assert body["paper_id"] == paper_id
    assert audio["label"] == "听力一"
    assert audio["mime"] == "audio/mpeg"
    assert audio["size"] == len(data)

    # 落盘内容与上传内容逐字节一致
    found = papers.get_audio_path(paper_id, audio["id"])
    assert found is not None
    path, mime, name = found
    assert path.is_file()
    assert path.read_bytes() == data
    assert mime == "audio/mpeg"
    assert name == f"{audio['id']}.mp3"
    assert path.parent == papers.papers_dir() / paper_id / "audio"

    # 卷子元数据登记了这段音频；临时目录清空
    paper = papers.get_paper(paper_id)
    assert [item["id"] for item in paper["audio"]] == [audio["id"]]
    assert _staged_files() == []

    # 上传完立刻能播（完整内容 + Range 都能走）
    played = client.get(f"/papers/{paper_id}/audio/{audio['id']}")
    assert played.status_code == 200 and played.content == data
    part = client.get(
        f"/papers/{paper_id}/audio/{audio['id']}", headers={"Range": "bytes=0-9"}
    )
    assert part.status_code == 206 and part.content == data[:10]


def test_upload_rejects_bad_extension_and_empty_file(client):
    paper_id = _paper()

    bad = client.post(
        f"/papers/{paper_id}/audio",
        files={"file": ("evil.exe", b"MZ\x90\x00", "application/octet-stream")},
    )
    assert bad.status_code == 400
    assert "只支持" in bad.json()["detail"]
    assert papers.get_paper(paper_id)["audio"] == []
    assert _staged_files() == []

    empty = client.post(
        f"/papers/{paper_id}/audio",
        files={"file": ("empty.mp3", b"", "audio/mpeg")},
    )
    assert empty.status_code == 400
    assert "空文件" in empty.json()["detail"]
    assert papers.get_paper(paper_id)["audio"] == []
    assert _staged_files() == []


def test_upload_404_when_paper_missing(client):
    resp = client.post(
        "/papers/does-not-exist/audio",
        files={"file": ("listen.mp3", b"abc", "audio/mpeg")},
    )
    assert resp.status_code == 404
    assert _staged_files() == []


def test_upload_streams_in_chunks_instead_of_whole_file_read(papers_home):
    """假 UploadFile 记录 read(size)：证明写盘是分块的，不是 ``await file.read()``。"""
    paper_id = _paper()
    data = _payload(3 * 1024 * 1024)  # 3MB，够 3 个 1MB 分块
    upload = _ChunkedUpload(data)

    result = asyncio.run(
        routes.upload_audio_route(paper_id=paper_id, file=upload, label="大文件")
    )

    assert result["audio"]["size"] == len(data)
    # 每次 read 都带分块大小，且分块数 >= 3（若整块读只会调用 1 次）
    assert len(upload.reads) >= 3
    assert all(size == routes.UPLOAD_CHUNK_BYTES for size in upload.reads)
    assert routes.UPLOAD_CHUNK_BYTES == 1024 * 1024

    path, _mime, _name = papers.get_audio_path(paper_id, result["audio"]["id"])
    assert path.stat().st_size == len(data)
    assert path.read_bytes() == data
    assert _staged_files() == []


def test_upload_over_limit_mid_stream_cleans_partial_file(papers_home, monkeypatch):
    """超过上限中途失败：返回 400，临时半成品和元数据都不能留。"""
    paper_id = _paper()
    monkeypatch.setattr(papers, "MAX_AUDIO_MB", 2)  # 2MB 上限
    upload = _ChunkedUpload(_payload(3 * 1024 * 1024), chunk=routes.UPLOAD_CHUNK_BYTES)
    assert upload.size is None  # 未声明体积，必须在流式写入时拦截

    with pytest.raises(HTTPException) as info:
        asyncio.run(
            routes.upload_audio_route(paper_id=paper_id, file=upload, label=None)
        )

    assert info.value.status_code == 400
    assert "音频超过 2 MB" in info.value.detail
    assert papers.get_paper(paper_id)["audio"] == []
    audio_dir = papers.papers_dir() / paper_id / "audio"
    assert not audio_dir.is_dir() or not any(audio_dir.iterdir())
    assert _staged_files() == []


def test_upload_declared_oversize_rejected_without_reading_body(papers_home, monkeypatch):
    """客户端声明的体积已超限：直接 400，连临时文件都不建、body 不读。"""
    paper_id = _paper()
    monkeypatch.setattr(papers, "MAX_AUDIO_MB", 2)

    with pytest.raises(HTTPException) as info:
        asyncio.run(
            routes.upload_audio_route(paper_id=paper_id, file=_NoReadUpload(), label=None)
        )

    assert info.value.status_code == 400
    assert "音频超过 2 MB" in info.value.detail
    assert papers.get_paper(paper_id)["audio"] == []
    assert _staged_files() == []


# ---------------------------------------------------------------- 真实 app 端到端


def test_real_app_mounted_audio_route_supports_range(db):
    """真实 main.py（认证中间件 + 插件前缀挂载）下 Range 仍然 206。

    前面的用例用轻量 app 覆盖 handler 行为；这里防的是「中间件链 / 挂载位置
    把 206 或 Content-Range 吃掉」这类只有真实 app 才暴露的问题。
    """
    from src.main import app as main_app
    from src.plugins.registry import plugin_registry

    plugin_registry._app = main_app
    if plugin_registry._route_insert_index is None:
        plugin_registry.mount_routes(main_app)
    else:
        plugin_registry._sync_routes()
    client = TestClient(main_app)
    try:
        setup = client.post(
            "/api/v1/auth/setup", json={"username": "m0_audio", "password": "pw123456"}
        )
        assert setup.status_code == 200, setup.text

        paper_id = _paper()  # 走真实 config.storage_dir（conftest 已指到临时目录）
        data = _payload(4096)
        uploaded = client.post(
            f"/api/v1/plugins/english/papers/{paper_id}/audio",
            files={"file": ("listen.mp3", data, "audio/mpeg")},
        )
        assert uploaded.status_code == 200, uploaded.text
        audio_id = uploaded.json()["audio"]["id"]
        url = f"/api/v1/plugins/english/papers/{paper_id}/audio/{audio_id}"

        full = client.get(url)
        assert full.status_code == 200
        assert full.content == data
        assert full.headers["accept-ranges"] == "bytes"

        part = client.get(url, headers={"Range": "bytes=0-1023"})
        assert part.status_code == 206
        assert part.headers["content-range"] == f"bytes 0-1023/{len(data)}"
        assert part.content == data[:1024]
    finally:
        client.close()
