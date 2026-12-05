"""文档状态接口：blocked / failed 必须把原因带出去。

实测踩过的坑：扫描件超过云端 OCR 上限时后端把文档标成 ``blocked``，
但 ``/documents/{id}/status`` 的 ``error_message`` 恒为 None，
前端轮询只好当「还在索引」，界面永远显示「正在索引 0/0」——
用户看到的就是「上传完一直卡着不动」。
"""

from src.api.kb import document_status
from src.models import Document

BLOCKED_REASON = "扫描件（无文本层）（等待 OCR：云端 OCR 不可用（文件超过大小上限 52428800 字节））"


def _make_doc(db, status: str, reason: str | None) -> Document:
    doc = Document(
        display_name="扫描版教材.pdf",
        content_hash="deadbeef" * 8,
        file_type="pdf",
        is_scanned_pdf=True,
        parse_reason=reason,
        indexing_status=status,
    )
    db.add(doc)
    db.commit()
    return doc


def test_blocked_status_exposes_reason(db):
    doc = _make_doc(db, "blocked", BLOCKED_REASON)

    out = document_status(doc.id, db)

    assert out.status == "blocked"
    assert out.error_message == BLOCKED_REASON
    assert out.parse_reason == BLOCKED_REASON


def test_failed_status_exposes_reason(db):
    doc = _make_doc(db, "failed", "PyMuPDF 解析失败：文件损坏")

    out = document_status(doc.id, db)

    assert out.status == "failed"
    assert out.error_message == "PyMuPDF 解析失败：文件损坏"


def test_completed_status_has_no_error_message(db):
    doc = _make_doc(db, "completed", "扫描件（命中 OCR 策略）")

    out = document_status(doc.id, db)

    assert out.status == "completed"
    assert out.error_message is None
    assert out.parse_reason == "扫描件（命中 OCR 策略）"
