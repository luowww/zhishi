"""断点续跑 + OCR 进度：一段 OCR 要 2 分钟，失败重试不能重头再来。

实测场景：800 页的书分 4 段，第 3 段遇到 504，整本重跑 → 又白烧 400 页额度。
"""

from __future__ import annotations

import io
import sys

import pytest

from src.services import gateway as gateway_service
from src.services import kb as kb_service
from src.services.mineru import mineru_service


def make_pdf(pages: int) -> bytes:
    from pypdf import PdfWriter

    w = PdfWriter()
    for _ in range(pages):
        w.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    w.write(buf)
    return buf.getvalue()


@pytest.fixture
def no_fitz(monkeypatch):
    monkeypatch.setitem(sys.modules, "fitz", None)


@pytest.fixture
def fake_gateway(monkeypatch):
    calls: list[tuple[int, int]] = []
    monkeypatch.setattr(gateway_service, "ocr_via_gateway_enabled", lambda: True)
    monkeypatch.setattr(
        gateway_service, "gateway_credentials", lambda: ("sk-test", "http://zhixu.test/v1")
    )

    def ocr(api_key, base_url, content, filename="document.pdf"):
        from pypdf import PdfReader

        pages = len(PdfReader(io.BytesIO(content)).pages)
        calls.append((pages, len(content)))
        return {
            "total_pages": pages,
            "page_mds": [{"page": i + 1, "markdown": f"p{i+1}"} for i in range(pages)],
            "images": {},
        }

    monkeypatch.setattr(gateway_service, "ocr_via_gateway_sync", ocr)
    return calls


def test_progress_callback_reports_running_total(monkeypatch, no_fitz, fake_gateway, tmp_path):
    seen: list[tuple[int, int]] = []

    mineru_service._parse_pdf_via_gateway(
        make_pdf(450),
        filename="book.pdf",
        progress=lambda done, total: seen.append((done, total)),
        cache_dir=tmp_path,
    )

    assert seen == [(200, 450), (400, 450), (450, 450)]


def test_resume_skips_already_done_chunks(monkeypatch, no_fitz, fake_gateway, tmp_path):
    """第一次：第 2 段失败；第二次：只补第 2 段，第 1 段直接复用缓存。"""
    good = gateway_service.ocr_via_gateway_sync
    state = {"calls": 0}

    def flaky(api_key, base_url, content, filename="document.pdf"):
        state["calls"] += 1
        if state["calls"] == 2:
            raise RuntimeError("HTTP 504")
        return good(api_key, base_url, content, filename)

    monkeypatch.setattr(gateway_service, "ocr_via_gateway_sync", flaky)

    with pytest.raises(Exception):
        mineru_service._parse_pdf_via_gateway(
            make_pdf(450), filename="book.pdf", cache_dir=tmp_path
        )

    # 第 1 段的结果必须已经落盘
    cached = sorted(p.name for p in tmp_path.glob("ocr_*.json"))
    assert cached == ["ocr_00001_00200.json"]

    # 第二次：只应该请求后两段
    calls_before = state["calls"]
    monkeypatch.setattr(gateway_service, "ocr_via_gateway_sync", good)
    out = mineru_service._parse_pdf_via_gateway(
        make_pdf(450), filename="book.pdf", cache_dir=tmp_path
    )

    assert out["total_pages"] == 450
    assert state["calls"] == calls_before  # 第二次没再打网络（除被替换的 good 外）
    assert sorted(p.name for p in tmp_path.glob("ocr_*.json")) == [
        "ocr_00001_00200.json",
        "ocr_00201_00400.json",
        "ocr_00401_00450.json",
    ]


def test_progress_file_roundtrip(tmp_path, monkeypatch):
    monkeypatch.setattr(kb_service.storage, "document_dir", lambda doc_id: tmp_path / doc_id)

    assert kb_service.read_ocr_progress("doc1") is None

    kb_service._write_ocr_progress("doc1", 400, 800)
    assert kb_service.read_ocr_progress("doc1") == (400, 800)
