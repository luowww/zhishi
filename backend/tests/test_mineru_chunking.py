"""网关 OCR 分段/回退回归：坏段 502 拆分、remote_only 不回退本地。"""

from __future__ import annotations

import pytest

from src.core.errors import AppError


def _patch_gateway(monkeypatch, *, calls):
    from src.services import gateway

    monkeypatch.setattr(gateway, "ocr_via_gateway_enabled", lambda: True)
    monkeypatch.setattr(
        gateway, "gateway_credentials", lambda db=None: ("key-1", "http://gateway.test/v1")
    )


def test_chunk_502_splits_into_smaller_page_ranges(monkeypatch):
    from src.services import mineru
    from src.services.mineru import MineruService

    _patch_gateway(monkeypatch, calls=[])
    monkeypatch.setattr(mineru, "_pdf_page_count", lambda content: 4)
    monkeypatch.setattr(mineru, "_GATEWAY_CHUNK_MAX_BYTES", 10)
    monkeypatch.setattr(mineru, "_iter_split_pdf", lambda *a, **k: iter([(1, 4, b"0123456789ABCDEF")]))
    monkeypatch.setattr(
        mineru,
        "_extract_pdf_pages",
        lambda content, start, end: f"part-{start}-{end}".encode(),
    )

    seen: list[bytes] = []

    def fake_ocr(api_key, base, data, filename):
        seen.append(data)
        if data.startswith(b"0123") or data.startswith(b"part-"):
            if data == b"part-0-2":
                return {"page_mds": [{"page": 1, "markdown": "p1"}, {"page": 2, "markdown": "p2"}], "images": {}}
            if data == b"part-2-4":
                return {"page_mds": [{"page": 1, "markdown": "p3"}, {"page": 2, "markdown": "p4"}], "images": {}}
        if data.startswith(b"0123"):
            raise AppError("OCR 解析失败", status_code=502)
        raise AssertionError(f"unexpected data {data!r}")

    svc = MineruService()
    monkeypatch.setattr(svc, "_gateway_ocr_call", fake_ocr)
    result = svc._parse_pdf_via_gateway(b"x" * 20, filename="scan.pdf")

    assert [p["page"] for p in result["page_mds"]] == [1, 2, 3, 4]
    assert [p["markdown"] for p in result["page_mds"]] == ["p1", "p2", "p3", "p4"]
    assert seen[0] == b"0123456789ABCDEF"


def test_remote_only_does_not_fall_back_to_local_mineru(monkeypatch):
    from src.core.config import config
    from src.services.mineru import MineruService

    svc = MineruService()
    gateway_error = AppError("OCR 解析失败", status_code=502)
    monkeypatch.setattr(
        svc, "_parse_pdf_via_gateway", lambda *a, **k: (_ for _ in ()).throw(gateway_error)
    )

    def fail_local(*a, **k):
        raise AssertionError("remote_only 不应调用本地 MinerU")

    monkeypatch.setattr(svc, "_parse_pdf_local_or_cloud", fail_local)
    old_remote = config._data.get("remote_only")
    old_mode = config._data.get("mineru_mode")
    config._data["remote_only"] = True
    config._data["mineru_mode"] = "local"
    try:
        with pytest.raises(AppError) as exc:
            svc.parse_pdf(b"%PDF-1.4", filename="scan.pdf")
        assert "remote_only" in exc.value.message
        assert "OCR 解析失败" in exc.value.message
    finally:
        if old_remote is None:
            config._data.pop("remote_only", None)
        else:
            config._data["remote_only"] = old_remote
        if old_mode is None:
            config._data.pop("mineru_mode", None)
        else:
            config._data["mineru_mode"] = old_mode
