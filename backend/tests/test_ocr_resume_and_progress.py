"""断点续跑 + OCR 进度：一段 OCR 要 2 分钟，失败重试不能重头再来。

任务中途失败后重跑时，已成功的页段必须复用磁盘缓存，避免重复消耗额度。
"""

from __future__ import annotations

import io
import sys

import pytest

from src.core.errors import AppError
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


def test_progress_callback_reports_running_total(no_fitz, fake_gateway, tmp_path):
    seen: list[tuple[int, int]] = []

    mineru_service._parse_pdf_via_gateway(
        make_pdf(125),
        filename="book.pdf",
        progress=lambda done, total: seen.append((done, total)),
        cache_dir=tmp_path,
    )

    assert seen == [(0, 125), (50, 125), (100, 125), (125, 125)]


def test_resume_skips_already_done_chunks(monkeypatch, no_fitz, fake_gateway, tmp_path):
    """第一次：第 2 段配额不足。恢复后复用第 1 段，只请求后两段。"""
    good = gateway_service.ocr_via_gateway_sync
    content = make_pdf(125)

    def flaky(api_key, base_url, content, filename="document.pdf"):
        if fake_gateway:
            raise AppError("OCR 额度不足", status_code=429)
        return good(api_key, base_url, content, filename)

    monkeypatch.setattr(gateway_service, "ocr_via_gateway_sync", flaky)

    with pytest.raises(AppError, match="第 51–100 页云端 OCR 失败"):
        mineru_service._parse_pdf_via_gateway(
            content, filename="book.pdf", cache_dir=tmp_path
        )

    # 第 1 段的结果必须已经落盘
    cached = sorted(p.name for p in tmp_path.glob("ocr_*.json"))
    assert cached == ["ocr_00001_00050.json"]
    assert [pages for pages, _ in fake_gateway] == [50]

    # 第二次：只应该请求后两段
    fake_gateway.clear()
    monkeypatch.setattr(gateway_service, "ocr_via_gateway_sync", good)
    out = mineru_service._parse_pdf_via_gateway(
        content, filename="book.pdf", cache_dir=tmp_path
    )

    assert out["total_pages"] == 125
    assert [page["page"] for page in out["page_mds"]] == list(range(1, 126))
    assert [pages for pages, _ in fake_gateway] == [50, 25]
    assert sorted(p.name for p in tmp_path.glob("ocr_*.json")) == [
        "ocr_00001_00050.json",
        "ocr_00051_00100.json",
        "ocr_00101_00125.json",
    ]


def test_progress_file_roundtrip(tmp_path, monkeypatch):
    monkeypatch.setattr(kb_service.storage, "document_dir", lambda doc_id: tmp_path / doc_id)

    assert kb_service.read_ocr_progress("doc1") is None

    kb_service._write_ocr_progress("doc1", 400, 800)
    assert kb_service.read_ocr_progress("doc1") == (400, 800)
