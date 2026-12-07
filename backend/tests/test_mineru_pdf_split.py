"""PDF 分片：必须能在**没有 PyMuPDF**的 Android 上工作。

背景（真机实测）：平板把整本 >500 页的扫描件一次性发给 zhixu 网关 OCR，
被「今日 OCR 页数已达上限（500 页/天）」拒掉；而分片函数第一行是
``import fitz``——Chaquopy 的包里根本没有 PyMuPDF（构建里注释掉了），
于是扫描件在平板上永远走不到云端 OCR。
"""

from __future__ import annotations

import io
import sys

import pytest

from src.services import gateway as gateway_service
from src.services.mineru import (
    _pdf_page_count,
    _split_pdf,
    mineru_service,
)


def make_pdf(pages: int) -> bytes:
    """用 pypdf 造一份 N 页的空白 PDF。"""
    from pypdf import PdfWriter

    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


@pytest.fixture
def no_fitz(monkeypatch):
    """模拟 Android：fitz 不存在。"""
    monkeypatch.setitem(sys.modules, "fitz", None)


def test_page_count_without_fitz(no_fitz):
    assert _pdf_page_count(make_pdf(7)) == 7


def test_split_without_fitz(no_fitz):
    content = make_pdf(12)

    chunks = _split_pdf(content, max_pages=5, max_bytes=10 * 1024 * 1024)

    assert [(s, e) for s, e, _ in chunks] == [(1, 5), (6, 10), (11, 12)]
    # 每段还是能读的 PDF，页数对得上
    from pypdf import PdfReader

    assert [len(PdfReader(io.BytesIO(data)).pages) for _, _, data in chunks] == [5, 5, 2]


def test_small_pdf_not_split(no_fitz):
    content = make_pdf(3)

    chunks = _split_pdf(content, max_pages=200, max_bytes=10 * 1024 * 1024)

    assert len(chunks) == 1
    assert chunks[0][0] == 1 and chunks[0][1] == 3


def test_gateway_chunks_and_offsets_pages(monkeypatch, no_fitz):
    """>200 页时分段请求，合并后的页码要带偏移，不能每段都从 1 开始。"""
    calls: list[int] = []

    monkeypatch.setattr(gateway_service, "ocr_via_gateway_enabled", lambda: True)
    monkeypatch.setattr(
        gateway_service, "gateway_credentials", lambda: ("sk-test", "http://zhixu.test/v1")
    )

    def fake_ocr(api_key, base_url, content, filename="document.pdf"):
        from pypdf import PdfReader

        pages = len(PdfReader(io.BytesIO(content)).pages)
        calls.append(pages)
        return {
            "total_pages": pages,
            "page_mds": [
                {"page": i + 1, "markdown": f"p{i + 1}"} for i in range(pages)
            ],
            "images": {},
        }

    monkeypatch.setattr(gateway_service, "ocr_via_gateway_sync", fake_ocr)

    out = mineru_service._parse_pdf_via_gateway(make_pdf(450), filename="book.pdf")

    assert calls == [200, 200, 50]
    assert out["total_pages"] == 450
    assert out["page_mds"][0]["page"] == 1
    assert out["page_mds"][200]["page"] == 201
    assert out["page_mds"][-1]["page"] == 450


def test_gateway_single_request_when_small(monkeypatch, no_fitz):
    calls: list[int] = []
    monkeypatch.setattr(gateway_service, "ocr_via_gateway_enabled", lambda: True)
    monkeypatch.setattr(
        gateway_service, "gateway_credentials", lambda: ("sk-test", "http://zhixu.test/v1")
    )

    def fake_ocr(api_key, base_url, content, filename="document.pdf"):
        calls.append(1)
        return {"total_pages": 1, "page_mds": [{"page": 1, "markdown": "x"}], "images": {}}

    monkeypatch.setattr(gateway_service, "ocr_via_gateway_sync", fake_ocr)

    mineru_service._parse_pdf_via_gateway(make_pdf(20), filename="small.pdf")

    assert calls == [1]
