"""PDF 解析路由的回归测试：扫描件 / 图多字少 / 普通文本。

背景（2026-12-05 平板实测）：一本 12 页刷题本，前 3 页是目录（3807/4121/1032 字），
后 9 页每页只有 61 字的页眉 —— 平均 792 字/页，看着像正常书；但正文全是扫描图片，
本地 PyMuPDF 只提得到页眉，目录 Agent 拿不到内容，最后整本 `failed`。

原来只有两个判据：全文 < 20 字算扫描件、字体/矢量图算「可疑」，都不看**逐页分布**；
Android 上还硬编码了 needs_mineru=False（当时没有云端 OCR）。
"""

from __future__ import annotations

import pytest

from src.services import parser as parser_module
from src.services.kb import _resolve_pdf_parse


def _pages(*counts: int) -> list[str]:
    return ["字" * n for n in counts]


# ---------------------------------------------------------------- 空页占比判据


def test_sparse_detects_image_heavy_book():
    """真实形状：3 页目录 + 9 页页眉。"""
    sparse, reason = parser_module.detect_sparse_text(_pages(3807, 4121, 1032, *([61] * 9)))
    assert sparse is True
    assert "9/12" in reason


def test_sparse_ignores_normal_book():
    sparse, _ = parser_module.detect_sparse_text(_pages(337, 383, 421))
    assert sparse is False


def test_sparse_ignores_short_document():
    """单页文档样本太小，不判。"""
    sparse, _ = parser_module.detect_sparse_text(_pages(10))
    assert sparse is False


def test_sparse_threshold_is_ratio_based():
    # 一半空页 -> 触发；四分之一 -> 不触发
    assert parser_module.detect_sparse_text(_pages(500, 500, 61, 61))[0] is True
    assert parser_module.detect_sparse_text(_pages(500, 500, 500, 61))[0] is False


# ---------------------------------------------------------------- 文本层乱码


def test_garbled_text_detected_for_broken_font_encoding():
    bad = "!#$%&'()*+,-./0123456789:;<=>?@ABC!\"?E年全真试题答案" * 30
    ok, reason = parser_module.detect_garbled_text([bad])
    assert ok is True
    assert "乱码" in reason


def test_garbled_text_ignores_normal_chinese_and_english():
    good = "这是一段正常的中文资料，包含标点符号和 English words，用于学习。" * 30
    assert parser_module.detect_garbled_text([good])[0] is False


# ---------------------------------------------------------------- 解析路由


def _inspection(**kwargs):
    base = dict(text="x" * 500, pages=_pages(500, 500), is_scanned=False, needs_mineru=False, reason="")
    base.update(kwargs)
    return parser_module.PdfInspection(**base)


@pytest.fixture()
def fake_inspect(monkeypatch):
    def install(**kwargs):
        monkeypatch.setattr(parser_module, "inspect_pdf", lambda content: _inspection(**kwargs))

    return install


def test_sparse_pdf_uses_mineru_even_with_scanned_only_policy(fake_inspect, monkeypatch):
    """图多字少必须 OCR —— 哪怕策略是 scanned_only（那本来就不是能用的文本 PDF）。"""
    from src.core.config import config

    monkeypatch.setitem(config._data, "pdf_parse_policy", "scanned_only")
    fake_inspect(sparse_text=True, sparse_reason="图多字少：9/12 页几乎无文本")

    use_mineru, method, reason, _ = _resolve_pdf_parse(b"", force_scanned=False)
    assert use_mineru is True
    assert method == "ocr"
    assert "图多字少" in reason


def test_normal_text_pdf_stays_local(fake_inspect, monkeypatch):
    from src.core.config import config

    monkeypatch.setitem(config._data, "pdf_parse_policy", "smart")
    fake_inspect()

    use_mineru, method, _, _ = _resolve_pdf_parse(b"", force_scanned=False)
    assert use_mineru is False
    assert method == ""


def test_scanned_pdf_uses_auto(fake_inspect):
    fake_inspect(is_scanned=True)
    use_mineru, method, reason, _ = _resolve_pdf_parse(b"", force_scanned=False)
    assert (use_mineru, method) == (True, "auto")
    assert "扫描件" in reason


def test_font_suspicion_still_policy_gated(fake_inspect, monkeypatch):
    """公式/字体可疑仍只在 smart 策略下 OCR（scanned_only 不该被它刷额度）。"""
    from src.core.config import config

    fake_inspect(needs_mineru=True, reason="p1:数学字体 SimSun")

    monkeypatch.setitem(config._data, "pdf_parse_policy", "scanned_only")
    assert _resolve_pdf_parse(b"", force_scanned=False)[0] is False

    monkeypatch.setitem(config._data, "pdf_parse_policy", "smart")
    use_mineru, method, reason, _ = _resolve_pdf_parse(b"", force_scanned=False)
    assert (use_mineru, method) == (True, "ocr")


def test_policy_all_forces_ocr(fake_inspect, monkeypatch):
    from src.core.config import config

    monkeypatch.setitem(config._data, "pdf_parse_policy", "all")
    fake_inspect()
    assert _resolve_pdf_parse(b"", force_scanned=False)[0] is True
