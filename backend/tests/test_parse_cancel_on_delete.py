"""删除文档要能叫停后台解析线程。

实测：删掉一本 800 页的书后，线程还在继续跑 OCR，又发了 4 段 200 页请求，
白烧约 1000 页云端额度。改成在分片边界检查取消标记、立刻退出。
"""

from __future__ import annotations

import io
import sys

import pytest

from src.services import gateway as gateway_service
from src.services import kb as kb_service
from src.services.mineru import ParseCancelled, mineru_service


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


def test_cancel_stops_before_next_chunk(monkeypatch, no_fitz, tmp_path):
    calls: list[int] = []
    monkeypatch.setattr(gateway_service, "ocr_via_gateway_enabled", lambda: True)
    monkeypatch.setattr(
        gateway_service, "gateway_credentials", lambda: ("sk-test", "http://zhixu.test/v1")
    )

    def ocr(api_key, base_url, content, filename="document.pdf"):
        from pypdf import PdfReader

        pages = len(PdfReader(io.BytesIO(content)).pages)
        calls.append(pages)
        return {
            "total_pages": pages,
            "page_mds": [{"page": i + 1, "markdown": f"p{i+1}"} for i in range(pages)],
            "images": {},
        }

    monkeypatch.setattr(gateway_service, "ocr_via_gateway_sync", ocr)

    # 第 1 段之后「文档被删除」
    seen: list[tuple[int, int]] = []

    def should_cancel() -> bool:
        return seen[-1][0] >= 50 if seen else False

    def progress(done, total):
        seen.append((done, total))

    with pytest.raises(ParseCancelled):
        mineru_service._parse_pdf_via_gateway(
            make_pdf(125),
            filename="book.pdf",
            progress=progress,
            cache_dir=tmp_path,
            should_cancel=should_cancel,
        )

    # 125 页本应 3 段；取消后只发了 1 段
    assert seen == [(0, 125), (50, 125)]
    assert calls == [50]


def test_cancel_flags_helper():
    kb_service._cancel_parse("doc-x")
    try:
        assert kb_service._parse_cancelled("doc-x") is True
    finally:
        kb_service._clear_cancel("doc-x")
    assert kb_service._parse_cancelled("doc-x") is False
