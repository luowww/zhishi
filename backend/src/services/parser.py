"""文档解析：文本类文档提取为 markdown，扫描件交由 MinerU。

支持的输入类型：
  - 文本：txt / md / csv / json / html / htm
  - 富文本：docx
  - PDF：文本型（PyMuPDF 提取）；扫描型（无文本层）→ MinerU
  - 图片：png/jpg/jpeg/webp/bmp → 扫描件走 MinerU
  - zip：md 压缩包（可能带图片）→ 解压后作为 markdown 文档
"""

from __future__ import annotations

import csv
import json
import logging
import re
import zipfile
import io
from pathlib import Path
from typing import Optional

from ..core.errors import AppError

logger = logging.getLogger(__name__)

TEXT_EXTENSIONS = {".txt", ".md", ".markdown", ".csv", ".json", ".html", ".htm"}
RICH_EXTENSIONS = {".docx"}
PDF_EXTENSIONS = {".pdf"}
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
ZIP_EXTENSIONS = {".zip"}

SUPPORTED_EXTENSIONS = (
    TEXT_EXTENSIONS | RICH_EXTENSIONS | PDF_EXTENSIONS | IMAGE_EXTENSIONS | ZIP_EXTENSIONS
)


def file_extension(filename: str) -> str:
    return Path(filename).suffix.lower()


def detect_file_type(filename: str) -> str:
    """返回前端 KnowledgeDoc.type 所需类型。"""
    ext = file_extension(filename)
    if ext in TEXT_EXTENSIONS:
        return "md" if ext in (".md", ".markdown") else "txt"
    if ext in RICH_EXTENSIONS:
        return "docx"
    if ext in PDF_EXTENSIONS:
        return "pdf"
    if ext in IMAGE_EXTENSIONS:
        return "image"
    if ext in ZIP_EXTENSIONS:
        return "md"
    return "txt"


class ParseResult:
    """解析产物。"""

    __slots__ = ("text", "pages", "images", "is_scanned_pdf")

    def __init__(
        self,
        text: str,
        pages: list[str] | None = None,
        images: dict[str, bytes] | None = None,
        is_scanned_pdf: bool = False,
    ) -> None:
        self.text = text
        self.pages = pages or []
        self.images = images or {}
        self.is_scanned_pdf = is_scanned_pdf


def parse_text_bytes(content: bytes, ext: str) -> str:
    """解析文本类文件 → markdown 字符串。"""
    text = content.decode("utf-8", errors="replace")
    if ext == ".md":
        return text
    if ext == ".csv":
        try:
            rows = list(csv.reader(io.StringIO(text)))
        except Exception:
            return text
        return "\n".join(" | ".join(r) for r in rows) if rows else text
    if ext == ".json":
        try:
            data = json.loads(text)
            return json.dumps(data, ensure_ascii=False, indent=2)
        except Exception:
            return text
    if ext in (".html", ".htm"):
        return text
    return text


def parse_docx_bytes(content: bytes) -> str:
    """解析 docx → markdown（段落 + 表格）。"""
    from docx import Document

    doc = Document(io.BytesIO(content))
    lines: list[str] = []
    for para in doc.paragraphs:
        text = para.text.strip()
        if text:
            style = (para.style.name or "").lower()
            if "heading 1" in style or style == "title":
                lines.append(f"# {text}")
            elif "heading 2" in style:
                lines.append(f"## {text}")
            elif "heading 3" in style:
                lines.append(f"### {text}")
            else:
                lines.append(text)
    return "\n\n".join(lines)


def parse_pdf_text(content: bytes) -> tuple[str, list[str]]:
    """提取 PDF 文本（PyMuPDF）。返回 (全文, 逐页文本)。

    若无可提取文本（扫描件），返回空 text 与空 pages。

    Android 上没有 PyMuPDF（C 扩展装不了），走 pdfminer.six（纯 Python，
    慢 3~5 倍但能力够用：逐页文本提取）。
    """
    from ..core.paths import is_android

    if is_android():
        return _parse_pdf_text_pdfminer(content)

    import fitz  # PyMuPDF

    doc = fitz.open(stream=content, filetype="pdf")
    pages: list[str] = []
    for page in doc:
        pages.append(page.get_text("text"))
    doc.close()

    combined = "\n".join(pages).strip()
    return combined, pages


def _parse_pdf_text_pdfminer(content: bytes) -> tuple[str, list[str]]:
    """Android 上的 PDF 文本提取（pdfminer.six，纯 Python）。

    pdfminer 按 layout 元素逐个给文本，比 PyMuPDF 慢，但只依赖纯 Python，
    能在 Chaquopy 里跑。只取 LTTextContainer（正文），跳过线条/图片。
    """
    from io import BytesIO

    from pdfminer.high_level import extract_pages
    from pdfminer.layout import LTTextContainer

    pages: list[str] = []
    for page_layout in extract_pages(BytesIO(content)):
        chunks = [
            element.get_text()
            for element in page_layout
            if isinstance(element, LTTextContainer)
        ]
        pages.append("".join(chunks))

    combined = "\n".join(pages).strip()
    return combined, pages


def is_pdf_scanned(content: bytes) -> bool:
    """判定 PDF 是否扫描件（无可提取文本层）。"""
    from ..core.paths import is_android

    if is_android():
        # 复用上面的 pdfminer 提取，统计非空白字符数
        try:
            text, _pages = _parse_pdf_text_pdfminer(content)
        except Exception:  # noqa: BLE001 - 解析失败就当扫描件（走 OCR 兜底）
            return True
        return len(text.strip()) < 20

    import fitz

    doc = fitz.open(stream=content, filetype="pdf")
    total = 0
    for page in doc:
        total += len(page.get_text("text").strip())
    doc.close()
    return total < 20  # 全文档几乎无文本 → 扫描件


# 「文本型 PDF」也常丢掉公式：公式要么是 Type3/数学字体（无 Unicode 映射被丢弃），
# 要么是矢量图形，get_text 都拿不到。命中这些信号就改走 MinerU（渲染+OCR+公式识别）。
_MATH_FONT_MARKERS = (
    "cmmi", "cmsy", "cmex", "cmr", "cmbx", "cmti", "cmss",
    "msam", "msbm", "math", "euclid", "mtmi", "mtsy", "mt extra",
    "symbol", "stix", "xits", "asana", "mathematica",
    "latin modern math", "cambria math",
)
_DETECT_MAX_PAGES = 8  # 只抽样前几页，够判断且不慢
_DRAWING_MIN = 50  # 矢量图绝对下限，避免把表格线/背景误判为公式


class PdfInspection:
    """一次开文档得到的 PDF 检查结果。"""

    __slots__ = (
        "text",
        "pages",
        "is_scanned",
        "needs_mineru",
        "reason",
        "sparse_text",
        "sparse_reason",
    )

    def __init__(
        self,
        text: str,
        pages: list[str],
        is_scanned: bool,
        needs_mineru: bool,
        reason: str,
        sparse_text: bool = False,
        sparse_reason: str = "",
    ) -> None:
        self.text = text
        self.pages = pages
        self.is_scanned = is_scanned
        self.needs_mineru = needs_mineru
        self.reason = reason
        #: 「图多字少」：有文本层，但大部分页面只剩页眉/页码级别的残留。
        #: 这类 PDF 的文本层是**假**的（正文是整页图片），必须走 OCR 才有内容。
        self.sparse_text = sparse_text
        self.sparse_reason = sparse_reason


#: 单页可提取字符少于这个数，视为「这页其实没有文本」（页眉/页码级别）
SPARSE_PAGE_CHARS = 80
#: 这种「空页」的占比达到阈值 → 整本判为图多字少
SPARSE_PAGE_RATIO = 0.5
#: 少于这么多页时样本太小，不做判断
SPARSE_MIN_PAGES = 2


def detect_sparse_text(pages: list[str]) -> tuple[bool, str]:
    """判断「图多字少」：大部分页面几乎取不到文字。

    为什么不能只看全书平均字数：实测一本 12 页的刷题本，前 3 页是目录（3807/4121/1032
    字），后 9 页每页只有 61 字的页眉 —— 平均下来 792 字/页，像本正常书；但正文其实
    全是扫描图片。只有看**逐页分布**才能识别出这种「文本层是假的」。
    """
    total = len(pages or [])
    if total < SPARSE_MIN_PAGES:
        return False, ""
    sparse = sum(1 for p in pages if len((p or "").strip()) < SPARSE_PAGE_CHARS)
    ratio = sparse / total
    if ratio >= SPARSE_PAGE_RATIO:
        return True, (
            f"图多字少：{sparse}/{total} 页几乎无文本（每页 < {SPARSE_PAGE_CHARS} 字）"
        )
    return False, ""


#: 异常乱码判定：大量符号、极少正常字母/中文，说明 PDF 字体没有 ToUnicode 映射
GARBLED_MIN_CHARS = 400
GARBLED_SYMBOL_RATIO = 0.22
GARBLED_LETTER_RATIO = 0.35
GARBLED_CJK_RATIO = 0.25
_GARBLED_SYMBOLS = set("!$%&'()*+,-./:;<=>?@[\\]^_`{|}~")


def detect_garbled_text(pages: list[str]) -> tuple[bool, str]:
    """识别「文本层是乱码」的 PDF（字体编码缺失时 PyMuPDF 会提一堆 !$%& 符号）。

    这类 PDF 文本量正常，``detect_sparse_text`` 抓不到，但直接入库会让 RAG/目录/问答
    全部读到乱码；命中后应走 OCR。
    """
    sample = re.sub(r"\s+", "", "\n".join(pages or []))[:8000]
    if len(sample) < GARBLED_MIN_CHARS:
        return False, ""
    symbols = sum(1 for ch in sample if ch in _GARBLED_SYMBOLS)
    letters = sum(1 for ch in sample if ch.isalpha())
    cjk = sum(1 for ch in sample if "\u4e00" <= ch <= "\u9fff")
    symbol_ratio = symbols / len(sample)
    letter_ratio = letters / len(sample)
    cjk_ratio = cjk / len(sample)
    if symbol_ratio >= GARBLED_SYMBOL_RATIO and letter_ratio < GARBLED_LETTER_RATIO and cjk_ratio < GARBLED_CJK_RATIO:
        return True, f"文本层疑似乱码（{symbols}/{len(sample)} 为异常符号，字体编码可能缺失）"
    return False, ""


def _font_is_math(basefont: str) -> bool:
    name = (basefont or "").lower()
    return any(marker in name for marker in _MATH_FONT_MARKERS)


def _detect_needs_mineru(doc) -> tuple[bool, str]:
    """启发式判断 native PDF 是否「文本层拿不到公式/结构」。"""
    reasons: list[str] = []
    for idx in range(min(doc.page_count, _DETECT_MAX_PAGES)):
        page = doc[idx]
        for font in page.get_fonts(full=True) or []:
            ftype = font[2] if len(font) > 2 else ""
            base = font[3] if len(font) > 3 else ""
            if ftype == "Type3":
                reasons.append(f"p{idx + 1}:Type3字体")
            elif _font_is_math(base):
                reasons.append(f"p{idx + 1}:数学字体 {base}")
        try:
            drawings = len(page.get_drawings())
        except Exception:
            drawings = 0
        text_len = len(page.get_text("text").strip())
        if drawings > max(_DRAWING_MIN, text_len // 10):
            reasons.append(f"p{idx + 1}:大量矢量图形 {drawings}")
        if len(reasons) >= 4:
            break
    if reasons:
        return True, "；".join(reasons[:4])
    return False, ""


def inspect_pdf(content: bytes) -> PdfInspection:
    """一次开文档：文本、是否扫描、是否需要走 MinerU（含原因）。"""
    from ..core.paths import is_android

    if is_android():
        # Android：pdfminer 只做文本提取，不检测矢量图形/公式（那需要 PyMuPDF 的
        # page.get_drawings()）。但「图多字少」只看逐页字数，这里能算 —— 而且
        # 现在有 zhixu 的 ``POST /v1/ocr`` 转发，平板不需要本地装 MinerU 也能 OCR。
        text, pages = _parse_pdf_text_pdfminer(content)
        is_scanned = len(text) < 20
        sparse, sparse_reason = (False, "") if is_scanned else detect_sparse_text(pages)
        return PdfInspection(text, pages, is_scanned, False, "", sparse, sparse_reason)

    import fitz

    doc = fitz.open(stream=content, filetype="pdf")
    try:
        pages = [page.get_text("text") for page in doc]
        combined = "\n".join(pages).strip()
        is_scanned = len(combined) < 20
        if is_scanned:
            needs, reason = False, ""
            sparse, sparse_reason = False, ""
        else:
            needs, reason = _detect_needs_mineru(doc)
            garbled, garbled_reason = detect_garbled_text(pages)
            if garbled:
                needs = True
                reason = f"{reason}；{garbled_reason}" if reason else garbled_reason
            sparse, sparse_reason = detect_sparse_text(pages)
    finally:
        doc.close()
    return PdfInspection(combined, pages, is_scanned, needs, reason, sparse, sparse_reason)


def extract_pdf_images(content: bytes, *, min_size: int = 32) -> dict[int, list[dict]]:
    """提取 PDF 内嵌图片：``{页码(1 基): [{data, ext, width, height, y}]}``。

    文本型 PDF 以前只 `get_text("text")`，图片全丢 —— 几何图、函数图像、受力图
    都拿不到，出题 Agent 也就没法把它们抄进题干。这里用 PyMuPDF 自带的
    `get_images` + `extract_image` 抽出来（**不需要任何新依赖**）。

    - 跳过 ``min_size`` 以下的小图：MinerU 会把公式符号切成一堆碎图，
      文本型 PDF 里也常混着图标/装饰线，收进来只会把图床撑爆；
    - 按页面 y 坐标排序，方便调用方按出现顺序插回正文。

    Android 上没有 PyMuPDF（C 扩展装不了），改调 Kotlin 侧的 PDFBox
    （[`_extract_pdf_images_android`]），返回结构与这里完全一致。
    """
    from ..core.paths import is_android

    if is_android():
        # PyMuPDF 装不上；pdfminer.six 虽然纯 Python 能跑，但提不到图
        # （实测 480 页的书：PyMuPDF 168 张，pdfminer 0 张）。走 PDFBox。
        return _extract_pdf_images_android(content, min_size=min_size)

    import fitz

    doc = fitz.open(stream=content, filetype="pdf")
    out: dict[int, list[dict]] = {}
    try:
        for pno in range(doc.page_count):
            page = doc[pno]
            items: list[dict] = []
            try:
                infos = page.get_images(full=True) or []
            except Exception:  # pragma: no cover - 坏页不该让整篇解析失败
                continue
            for info in infos:
                xref = info[0] if info else None
                if not xref:
                    continue
                try:
                    img = doc.extract_image(xref)
                except Exception:  # pragma: no cover
                    continue
                width = int(img.get("width") or 0)
                height = int(img.get("height") or 0)
                if width < min_size or height < min_size:
                    continue
                y = 0.0
                try:
                    rects = page.get_image_rects(xref)
                    if rects:
                        y = float(rects[0].y0)
                except Exception:  # pragma: no cover
                    pass
                items.append(
                    {
                        "data": img.get("image") or b"",
                        "ext": str(img.get("ext") or "png"),
                        "width": width,
                        "height": height,
                        "y": y,
                    }
                )
            if items:
                items.sort(key=lambda it: it["y"])
                out[pno + 1] = items
    finally:
        doc.close()
    return out


# ---------------------------------------------------------------------------
# Android：PDFBox（Kotlin）提图
# ---------------------------------------------------------------------------

#: Kotlin 侧入口，见 android-probe/.../PdfImageExtractor.kt
_PDF_IMAGE_EXTRACTOR_CLASS = "com.zhishi.probe.PdfImageExtractor"

#: jclass 拿到的类对象缓存（每次 jclass() 都要走一次 JNI 查找，没必要反复做）
_pdf_image_extractor = None


def _pdf_image_extractor_cls():
    """惰性取 Kotlin 的 ``PdfImageExtractor`` 类（只有 Android / Chaquopy 上有）。"""
    global _pdf_image_extractor
    if _pdf_image_extractor is None:
        from java import jclass  # noqa: PLC0415 - 桌面端没有 java 模块，只能放函数里

        _pdf_image_extractor = jclass(_PDF_IMAGE_EXTRACTOR_CLASS)
    return _pdf_image_extractor


def _android_context():
    """从 Chaquopy 的 AndroidPlatform 拿 Application（它就是一个 Context）。"""
    from com.chaquo.python import Python  # noqa: PLC0415

    platform = Python.getPlatform()
    return platform.getApplication()


def _extract_pdf_images_android(
    content: bytes, *, min_size: int = 32
) -> dict[int, list[dict]]:
    """Android：调 Kotlin 的 PDFBox 提图，返回和桌面（PyMuPDF）同结构的数据。

    流程：``bytes → 临时 PDF 文件 → jclass 调 Kotlin → 读回图片字节 → 组装``。
    PDFBox 只吃真实文件路径（不认 BytesIO），所以必须先落盘。

    返回 ``{页码(1 基): [{"data": b"...", "ext": "jpg", "width": 258,
    "height": 258, "y": 0.0}]}`` —— 和 PyMuPDF 分支逐字段一致，
    因为 ``kb.py`` 的 ``_persist_pdf_images()`` 直接消费它（存图床 + 登记 +
    往该页正文末尾插 ``![](images/xxx)``）。

    与桌面版的两点差别（都可接受）：

    - ``ext`` 恒为 ``jpg``：Kotlin 侧统一压成 JPEG（质量 85），原图是 PNG 的
      也会转码（PDFBox 解出来是 Bitmap，没有「原始编码字节」可取）；
    - ``y`` 恒为 ``0.0``：要拿图片在页面上的位置得自己解析内容流
      （``PDFStreamEngine`` 子类 + 变换矩阵），这一版不做。反正调用方只是
      按顺序把图插到页尾，同页内的相对顺序由 PDFBox 遍历资源字典的顺序决定。

    任何异常都返回 ``{}``：图片是增强项，缺图不能把整篇解析搞挂（和改动前的
    降级行为一致）。
    """
    import shutil
    import tempfile

    from ..core.paths import runtime_dir

    work_dir: Optional[str] = None
    try:
        extractor = _pdf_image_extractor_cls()

        # 临时目录放在运行目录下：Android 上没有 /tmp，tempfile 的默认值
        # （TMPDIR → /tmp → cwd）在 Chaquopy 里要么不存在要么不可写
        base = runtime_dir() / "tmp"
        base.mkdir(parents=True, exist_ok=True)
        work_dir = tempfile.mkdtemp(prefix="pdfimg_", dir=str(base))

        pdf_path = Path(work_dir) / "input.pdf"
        pdf_path.write_bytes(content)
        out_dir = Path(work_dir) / "images"
        out_dir.mkdir(parents=True, exist_ok=True)

        # PDFBox 的资源加载器（字体 / ICC）：提图基本用不到，best-effort 初始化一次
        try:
            extractor.ensureInitialized(_android_context())
        except Exception as exc:  # noqa: BLE001 - 拿不到 Context 也不影响提图
            logger.debug("PDFBoxResourceLoader 初始化跳过：%s: %s", type(exc).__name__, exc)

        raw = extractor.extractImagesJson(
            str(pdf_path), str(out_dir), max(1, int(min_size))
        )
        # Kotlin 出错时返回 "[]"，不会抛异常；这里再兜一层解析失败
        items = json.loads(str(raw) if raw is not None else "[]")
        if not isinstance(items, list):
            logger.warning("PDFBox 提图返回了非数组 JSON，跳过图片")
            return {}

        out: dict[int, list[dict]] = {}
        for item in items:
            try:
                page_no = int(item.get("page") or 0)
                file_name = str(item.get("file") or "")
                if page_no <= 0 or not file_name:
                    continue
                image_path = out_dir / file_name
                if not image_path.is_file():
                    continue
                data = image_path.read_bytes()
                if not data:
                    continue
                ext = Path(file_name).suffix.lstrip(".").lower() or "jpg"
                out.setdefault(page_no, []).append(
                    {
                        "data": data,
                        "ext": ext,
                        "width": int(item.get("w") or 0),
                        "height": int(item.get("h") or 0),
                        "y": float(item.get("y") or 0.0),
                    }
                )
            except Exception:  # noqa: BLE001 - 单张图坏了不影响其它图
                continue

        for page_items in out.values():
            page_items.sort(key=lambda it: it["y"])

        logger.info(
            "Android PDF 提图（PDFBox）：%s 页 / %s 张（min_size=%s）",
            len(out),
            sum(len(v) for v in out.values()),
            min_size,
        )
        return out
    except Exception as exc:  # noqa: BLE001 - 降级：没有图也能解析文本
        logger.warning(
            "Android PDF 提图失败，跳过图片：%s: %s", type(exc).__name__, exc
        )
        return {}
    finally:
        if work_dir:
            # 图片字节已经读进内存了，临时 PDF / JPEG 立刻删掉（一本书可能几十 MB）
            shutil.rmtree(work_dir, ignore_errors=True)


def parse_zip_markdown(content: bytes) -> tuple[str, dict[str, bytes]]:
    """解压 md.zip：返回 (合并 markdown, 附带图片 {文件名: bytes})。

    - 内部所有 .md 按文件名排序合并为单一文档
    - 其余图片文件收集（后续入图床 + 改写引用）
    """
    zf = zipfile.ZipFile(io.BytesIO(content))
    md_files: list[tuple[str, str]] = []
    images: dict[str, bytes] = {}
    for name in zf.namelist():
        if name.endswith("/"):
            continue
        ext = Path(name).suffix.lower()
        if ext == ".md":
            md_files.append((name, zf.read(name).decode("utf-8", errors="replace")))
        elif ext in IMAGE_EXTENSIONS:
            images[Path(name).name] = zf.read(name)
    zf.close()

    if not md_files:
        raise AppError("zip 中未找到 .md 文件")

    md_files.sort(key=lambda x: x[0])
    combined = "\n\n".join(content for _, content in md_files)
    return combined, images
