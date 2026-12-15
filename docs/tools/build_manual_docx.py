"""把《知拾使用说明书.md》渲染成同风格的 Word 文档。

用法（仓库根目录）：
    .venv/Scripts/python docs/tools/build_manual_docx.py

沿用 Web 端「纸本设定集」配色：纸色底、墨色字、青绿强调、赭石点缀。
"""
from __future__ import annotations

import re
from pathlib import Path

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

# ---------- 设计令牌 ----------
INK = RGBColor(0x14, 0x21, 0x2B)
INK_SOFT = RGBColor(0x2A, 0x3A, 0x47)
INK_DISABLED = RGBColor(0x8C, 0x93, 0x98)
SEA = RGBColor(0x1F, 0x5C, 0x5A)
EMBER = RGBColor(0xC4, 0x5C, 0x26)

INK_HEX = "14212B"
SEA_HEX = "1F5C5A"
EMBER_HEX = "C45C26"
PAPER_HEX = "F3EFE6"
PAPER2_HEX = "E8E2D4"

BODY_EA = "微软雅黑"
BODY_LATIN = "微软雅黑"
HEAD_EA = "宋体"
HEAD_LATIN = "Georgia"
MONO = "Consolas"

INLINE_RE = re.compile(r"(\*\*.+?\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))")


def _set_font(run, size, color=INK, bold=False, italic=False,
              latin=BODY_LATIN, ea=BODY_EA):
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.italic = italic
    run.font.color.rgb = color
    run.font.name = latin
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.get_or_add_rFonts()
    rfonts.set(qn("w:ascii"), latin)
    rfonts.set(qn("w:hAnsi"), latin)
    rfonts.set(qn("w:eastAsia"), ea)


def _shade(element, fill):
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    element.append(shd)


def _shade_paragraph(paragraph, fill):
    _shade(paragraph._p.get_or_add_pPr(), fill)


def _shade_run(run, fill):
    _shade(run._element.get_or_add_rPr(), fill)


def _left_border(paragraph, color=SEA_HEX, size=18):
    ppr = paragraph._p.get_or_add_pPr()
    borders = OxmlElement("w:pBdr")
    left = OxmlElement("w:left")
    left.set(qn("w:val"), "single")
    left.set(qn("w:sz"), str(size))
    left.set(qn("w:space"), "8")
    left.set(qn("w:color"), color)
    borders.append(left)
    ppr.append(borders)


def _bottom_border(paragraph, color="D9D2C4", size=6):
    ppr = paragraph._p.get_or_add_pPr()
    borders = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), str(size))
    bottom.set(qn("w:space"), "2")
    bottom.set(qn("w:color"), color)
    borders.append(bottom)
    ppr.append(borders)


def _add_hyperlink(paragraph, url, text):
    part = paragraph.part
    r_id = part.relate_to(url, RT.HYPERLINK, is_external=True)
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), r_id)
    run = OxmlElement("w:r")
    rpr = OxmlElement("w:rPr")
    color = OxmlElement("w:color")
    color.set(qn("w:val"), SEA_HEX)
    rpr.append(color)
    u = OxmlElement("w:u")
    u.set(qn("w:val"), "single")
    rpr.append(u)
    run.append(rpr)
    t = OxmlElement("w:t")
    t.text = text
    run.append(t)
    hyperlink.append(run)
    paragraph._p.append(hyperlink)


def add_inline(paragraph, text, size=10.5, color=INK, bold=False,
               latin=BODY_LATIN, ea=BODY_EA):
    for part in INLINE_RE.split(text):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**"):
            run = paragraph.add_run(part[2:-2])
            _set_font(run, size, color=color, bold=True, latin=latin, ea=ea)
        elif part.startswith("`") and part.endswith("`"):
            run = paragraph.add_run(part[1:-1])
            _set_font(run, size - 0.5, color=INK, latin=MONO, ea=ea)
            _shade_run(run, PAPER2_HEX)
        elif part.startswith("["):
            match = re.match(r"\[([^\]]+)\]\(([^)]+)\)", part)
            if match:
                _add_hyperlink(paragraph, match.group(2), match.group(1))
            else:
                run = paragraph.add_run(part)
                _set_font(run, size, color=color, bold=bold, latin=latin, ea=ea)
        else:
            run = paragraph.add_run(part)
            _set_font(run, size, color=color, bold=bold, latin=latin, ea=ea)


def _setup_styles(doc: Document):
    normal = doc.styles["Normal"]
    normal.font.size = Pt(10.5)
    normal.font.name = BODY_LATIN
    normal.font.color.rgb = INK
    normal.element.rPr.rFonts.set(qn("w:eastAsia"), BODY_EA)
    pf = normal.paragraph_format
    pf.line_spacing = 1.5
    pf.space_after = Pt(6)


def _page_setup(doc: Document):
    section = doc.sections[0]
    section.top_margin = Cm(2.2)
    section.bottom_margin = Cm(2.2)
    section.left_margin = Cm(2.4)
    section.right_margin = Cm(2.4)


def _add_heading(doc: Document, level: int, text: str):
    # 使用内置标题样式，便于 Word 导航窗格 / 自动目录识别
    style = {1: "Title", 2: "Heading 1", 3: "Heading 2", 4: "Heading 3"}[level]
    p = doc.add_paragraph(style=style)
    pf = p.paragraph_format
    if level == 1:  # 文档标题
        pf.space_before = Pt(0)
        pf.space_after = Pt(4)
        add_inline(p, text, size=26, color=INK, bold=True,
                   latin=HEAD_LATIN, ea=HEAD_EA)
    elif level == 2:  # ## 章
        pf.space_before = Pt(22)
        pf.space_after = Pt(8)
        add_inline(p, text, size=16, color=SEA, bold=True,
                   latin=HEAD_LATIN, ea=HEAD_EA)
        _bottom_border(p, color=SEA_HEX, size=8)
    elif level == 3:  # ### 节
        pf.space_before = Pt(14)
        pf.space_after = Pt(4)
        add_inline(p, text, size=12.5, color=INK, bold=True,
                   latin=HEAD_LATIN, ea=HEAD_EA)
    else:  # #### 子标题
        pf.space_before = Pt(10)
        pf.space_after = Pt(2)
        add_inline(p, text, size=11, color=INK, bold=True, ea=BODY_EA)
    return p


def _add_paragraph(doc: Document, text: str, color=INK, size=10.5, italic=False,
                   align=None):
    p = doc.add_paragraph()
    if align is not None:
        p.alignment = align
    add_inline(p, text, size=size, color=color)
    for run in p.runs:
        run.font.italic = italic
    return p


def _add_list_item(doc: Document, text: str, ordered: bool):
    style = "List Number" if ordered else "List Bullet"
    p = doc.add_paragraph(style=style)
    p.paragraph_format.space_after = Pt(3)
    add_inline(p, text)
    return p


def _add_callout(doc: Document, text: str):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(6)
    p.paragraph_format.space_after = Pt(10)
    p.paragraph_format.left_indent = Cm(0.15)
    p.paragraph_format.right_indent = Cm(0.15)
    add_inline(p, text, size=10, color=INK_SOFT)
    _shade_paragraph(p, PAPER2_HEX)
    _left_border(p, color=EMBER_HEX, size=20)
    return p


def _add_code_block(doc: Document, lines: list[str]):
    p = doc.add_paragraph()
    pf = p.paragraph_format
    pf.space_before = Pt(4)
    pf.space_after = Pt(10)
    pf.left_indent = Cm(0.2)
    pf.line_spacing = 1.25
    for i, line in enumerate(lines):
        run = p.add_run(line)
        _set_font(run, 9.5, color=INK, latin=MONO, ea=MONO)
        if i != len(lines) - 1:
            run.add_break()
    _shade_paragraph(p, PAPER2_HEX)
    _left_border(p, color="C5D0C8", size=16)
    return p


def _add_rule(doc: Document):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(6)
    p.paragraph_format.space_after = Pt(6)
    _bottom_border(p, color="D9D2C4", size=6)


def _add_table(doc: Document, header: list[str], rows: list[list[str]]):
    table = doc.add_table(rows=1, cols=len(header))
    table.style = "Table Grid"
    table.autofit = True
    hdr = table.rows[0].cells
    for i, text in enumerate(header):
        hdr[i].text = ""
        p = hdr[i].paragraphs[0]
        p.paragraph_format.space_after = Pt(0)
        add_inline(p, text, size=10, color=INK, bold=True)
        _shade(hdr[i]._tc.get_or_add_tcPr(), PAPER2_HEX)
    for row in rows:
        cells = table.add_row().cells
        for i, text in enumerate(row):
            cells[i].text = ""
            p = cells[i].paragraphs[0]
            p.paragraph_format.space_after = Pt(0)
            add_inline(p, text, size=10)
    doc.add_paragraph().paragraph_format.space_after = Pt(4)
    return table


def parse_table_row(line: str) -> list[str]:
    cells = line.strip().strip("|").split("|")
    return [c.strip() for c in cells]


def is_separator_row(line: str) -> bool:
    return bool(re.match(r"^\|[\s:\-|]+\|?$", line.strip()))


def build(md_path: Path, docx_path: Path):
    lines = md_path.read_text(encoding="utf-8").splitlines()

    doc = Document()
    _setup_styles(doc)
    _page_setup(doc)

    i = 0
    total = len(lines)
    while i < total:
        line = lines[i]
        stripped = line.strip()

        # 空行
        if not stripped:
            i += 1
            continue

        # 代码块
        if stripped.startswith("```"):
            i += 1
            code_lines: list[str] = []
            while i < total and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            i += 1
            _add_code_block(doc, code_lines)
            continue

        # 表格
        if stripped.startswith("|"):
            block = []
            while i < total and lines[i].strip().startswith("|"):
                block.append(lines[i])
                i += 1
            header = parse_table_row(block[0])
            body = [parse_table_row(r) for r in block[2:]] if len(block) > 1 else []
            _add_table(doc, header, body)
            continue

        # 水平线
        if re.match(r"^-{3,}$", stripped):
            _add_rule(doc)
            i += 1
            continue

        # 标题
        m = re.match(r"^(#{1,4})\s+(.*)$", stripped)
        if m:
            _add_heading(doc, len(m.group(1)), m.group(2).strip())
            i += 1
            continue

        # 引用 / 提示块
        if stripped.startswith(">"):
            buf = []
            while i < total and lines[i].strip().startswith(">"):
                buf.append(lines[i].strip().lstrip(">").strip())
                i += 1
            _add_callout(doc, " ".join(buf))
            continue

        # 有序列表
        if re.match(r"^\d+\.\s+", stripped):
            while i < total and re.match(r"^\d+\.\s+", lines[i].strip()):
                text = re.sub(r"^\d+\.\s+", "", lines[i].strip())
                _add_list_item(doc, text, ordered=True)
                i += 1
            continue

        # 无序列表
        if re.match(r"^[-*]\s+", stripped):
            while i < total and re.match(r"^[-*]\s+", lines[i].strip()):
                text = re.sub(r"^[-*]\s+", "", lines[i].strip())
                _add_list_item(doc, text, ordered=False)
                i += 1
            continue

        # 普通段落
        _add_paragraph(doc, stripped)
        i += 1

    doc.save(str(docx_path))
    print(f"已生成 {docx_path}")


if __name__ == "__main__":
    here = Path(__file__).resolve().parent
    build(here / "知拾使用说明书.md", here / "知拾使用说明书.docx")
