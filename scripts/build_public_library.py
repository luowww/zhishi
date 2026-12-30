#!/usr/bin/env python3
"""Build the public-library release directory (catalog.json + files/).

Source material (NOT committed): the commercial education material package
("考研数学商用素材包"), passed with --source.

Output:
  <out>/catalog.json   manifest consumed by the app (backend proxies it)
  <out>/files/*        files referenced by catalog.json (ASCII slugs)

Generated text documents (exam structure / knowledge points / original
samples) are also written into public-library/files/ so the manifest can be
reviewed in git; PDFs are never committed and only land in --out.

Usage:
  python scripts/build_public_library.py --source D:/path/to/sucai \
      --out public-library/dist --catalog-out public-library/catalog.json \
      --text-out public-library/files
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path

SCHEMA_VERSION = 1

# --- groups -----------------------------------------------------------------

GROUPS = [
    {
        "id": "official-guide",
        "name": "官方公开资料",
        "description": "竹渐整理的公开考试信息、考点清单与原创样题。不含历年真题与考试大纲原文。",
    },
    {
        "id": "textbook-cc-by",
        "name": "开放教材 · CC BY 4.0",
        "description": "仅需署名的开放教材，可原样下载、检索与问答。",
    },
    {
        "id": "textbook-cc-by-sa",
        "name": "开放教材 · CC BY-SA",
        "description": "原样收录、未作修改。摘录改编须以同协议开放，请勿与自有内容混编。",
    },
    {
        "id": "textbook-gfdl",
        "name": "开放教材 · GNU FDL",
        "description": "GNU FDL 教材：须随附许可全文、提供透明格式副本且不得添加额外限制。合规落地完成前暂不上架。",
    },
]

# --- fixed metadata ---------------------------------------------------------

FACTS_LICENSE = {
    "id": "ZHIJIAN-FACTS",
    "name": "事实性信息整理",
    "url": None,
    "commercial_use": True,
    "share_alike": False,
    "attribution": (
        "竹渐整理。仅包含试卷结构、题型分值、知识范围等事实性信息，"
        "不含考试大纲原文与历年真题。"
    ),
    "modifications": None,
    "source_url": None,
    "notes": "事实与通用学科术语不受著作权保护，可自由引用。",
}

ORIGINAL_LICENSE = {
    "id": "ZHIJIAN-ORIGINAL",
    "name": "竹渐原创内容",
    "url": None,
    "commercial_use": True,
    "share_alike": False,
    "attribution": (
        "竹渐独立命制/整理。依据公开考点独立编写，未参照任何历年真题表述，"
        "不含真题内容。"
    ),
    "modifications": None,
    "source_url": None,
    "notes": "原创内容，可用于产品内展示、检索与问答。",
}

TEXT_ITEMS = [
    {
        "id": "math1-exam-structure",
        "group": "official-guide",
        "title": "考研数学（一）考试结构与知识范围",
        "subtitle": "满分 150 分 · 180 分钟 · 8 单选 + 6 填空 + 9 解答",
        "summary": "试卷基本信息、题型与分值、内容占比，以及高等数学 / 线性代数 / 概率论与数理统计的知识范围。",
        "category": "考试说明",
        "version": "2026.12",
        "file_name": "考研数学一_考试结构与知识范围.md",
        "path": "files/math1-exam-structure.md",
        "file_type": "md",
        "kind": "exam-structure",
        "license": FACTS_LICENSE,
        "published": True,
    },
    {
        "id": "math1-knowledge-points",
        "group": "official-guide",
        "title": "考研数学（一）101 考点清单",
        "subtitle": "高等数学 51 · 线性代数 21 · 概率论与数理统计 29",
        "summary": "按模块与章节组织的 101 个考点，含考频、难度、对应开放教材章节与命题备注。",
        "category": "考点清单",
        "version": "2026.12",
        "file_name": "考研数学一_101考点清单.md",
        "path": "files/math1-knowledge-points.md",
        "file_type": "md",
        "kind": "knowledge-points",
        "license": ORIGINAL_LICENSE,
        "published": True,
    },
    {
        "id": "math1-original-samples",
        "group": "official-guide",
        "title": "考研数学（一）原创样题 14 道（含解析）",
        "subtitle": "单项选择题 4 · 填空题 3 · 解答题 7",
        "summary": "覆盖高数与数理统计的原创样题，含答案、解析与命题说明，用于展示题型与解析写法。",
        "category": "原创样题",
        "version": "2026.12",
        "file_name": "考研数学一_原创样题14道.md",
        "path": "files/math1-original-samples.md",
        "file_type": "md",
        "kind": "original-samples",
        "license": ORIGINAL_LICENSE,
        "published": True,
    },
]

PDF_ITEMS = [
    {
        "id": "textbook-understanding-linear-algebra",
        "group": "textbook-cc-by",
        "title": "Understanding Linear Algebra",
        "subtitle": "David Austin · 517 页 · 英文",
        "summary": "线性代数开放教材，强调几何直觉与数值计算，覆盖方程组、矩阵、特征值、正交性等内容。",
        "category": "线性代数",
        "version": "2026-12",
        "file_name": "线性代数_Understanding Linear Algebra.pdf",
        "path": "files/ula.pdf",
        "pages": 517,
        "source_rel": "01_可商用开放教材/线性代数_UnderstandingLinearAlgebra_CC-BY-4.0/Understanding Linear Algebra.pdf",
        "license": {
            "id": "CC-BY-4.0",
            "name": "CC BY 4.0",
            "url": "https://creativecommons.org/licenses/by/4.0/",
            "commercial_use": True,
            "share_alike": False,
            "attribution": (
                "Understanding Linear Algebra by David Austin (Grand Valley State University) "
                "is licensed under a Creative Commons Attribution 4.0 International License. "
                "Source: https://scholarworks.gvsu.edu/books/26"
            ),
            "modifications": "未修改",
            "source_url": "https://scholarworks.gvsu.edu/books/26",
            "notes": "义务最轻：只需署名，可商用、可改写、无传染性。",
        },
        "published": True,
    },
    {
        "id": "textbook-active-calculus-2e",
        "group": "textbook-cc-by-sa",
        "title": "Active Calculus, 2nd Edition",
        "subtitle": "Boelkins 等 · 593 页 · 英文 · 单变量微积分",
        "summary": "以活动驱动的高等数学教材，覆盖极限、导数、积分、级数与微分方程。",
        "category": "高等数学",
        "version": "2025-08",
        "file_name": "高等数学_Active Calculus 2e.pdf",
        "path": "files/acs2e.pdf",
        "pages": 593,
        "source_rel": "01_可商用开放教材/高等数学_ActiveCalculus2e_CC-BY-SA-4.0/acs2e-8-7-25.pdf",
        "license": {
            "id": "CC-BY-SA-4.0",
            "name": "CC BY-SA 4.0",
            "url": "https://creativecommons.org/licenses/by-sa/4.0/",
            "commercial_use": True,
            "share_alike": True,
            "attribution": (
                "Active Calculus, 2nd Edition by Matthew Boelkins, David Austin, "
                "Christina Safranski, and Steven Schlicker is licensed under a "
                "Creative Commons Attribution-ShareAlike 4.0 International License. "
                "Source: https://activecalculus.org"
            ),
            "modifications": "未修改",
            "source_url": "https://activecalculus.org",
            "notes": "原样引用：保留版权页与署名即不构成改编；摘录改编须以同协议开放。",
        },
        "published": True,
    },
    {
        "id": "textbook-active-calculus-multivariable",
        "group": "textbook-cc-by-sa",
        "title": "Active Calculus - Multivariable, 2nd Edition",
        "subtitle": "Long & Keller 等 · 736 页 · 英文 · 多元微积分",
        "summary": "多元微积分教材，含向量、偏导、重积分与向量微积分（部分内容超出数一要求）。",
        "category": "多元微积分",
        "version": "2026-08",
        "file_name": "多元微积分_Active Calculus Multivariable 2e.pdf",
        "path": "files/acm2e.pdf",
        "pages": 736,
        "source_rel": "01_可商用开放教材/多元微积分_ActiveCalculusMultivariable2e_CC-BY-SA-4.0/acm2e.pdf",
        "license": {
            "id": "CC-BY-SA-4.0",
            "name": "CC BY-SA 4.0",
            "url": "https://creativecommons.org/licenses/by-sa/4.0/",
            "commercial_use": True,
            "share_alike": True,
            "attribution": (
                "Active Calculus - Multivariable, 2nd Edition by Nicholas Long and "
                "Mitchel T. Keller, with contributing authors Steve Schlicker, "
                "David Austin, and Matt Boelkins, is licensed under a Creative Commons "
                "Attribution-ShareAlike 4.0 International License. "
                "Source: https://activecalculus.org"
            ),
            "modifications": "未修改",
            "source_url": "https://activecalculus.org",
            "notes": "原样引用：保留版权页与署名即不构成改编；摘录改编须以同协议开放。",
        },
        "published": True,
    },
    {
        "id": "textbook-active-calculus-multivariable-workbook",
        "group": "textbook-cc-by-sa",
        "title": "Active Calculus - Multivariable 活动手册",
        "subtitle": "Long & Keller 等 · 490 页 · 英文",
        "summary": "多元微积分配套活动手册，按章节设计课堂与自学活动。",
        "category": "多元微积分",
        "version": "2026-08",
        "file_name": "多元微积分_Active Calculus Multivariable 活动手册.pdf",
        "path": "files/acm2e-workbook.pdf",
        "pages": 490,
        "source_rel": "01_可商用开放教材/多元微积分_ActiveCalculusMultivariable2e_CC-BY-SA-4.0/acm2e-workbook.pdf",
        "license": {
            "id": "CC-BY-SA-4.0",
            "name": "CC BY-SA 4.0",
            "url": "https://creativecommons.org/licenses/by-sa/4.0/",
            "commercial_use": True,
            "share_alike": True,
            "attribution": (
                "Active Calculus - Multivariable Activities Workbook is licensed under a "
                "Creative Commons Attribution-ShareAlike 4.0 International License. "
                "Source: https://activecalculus.org"
            ),
            "modifications": "未修改",
            "source_url": "https://activecalculus.org",
            "notes": "原样引用：保留版权页与署名即不构成改编；摘录改编须以同协议开放。",
        },
        "published": True,
    },
    {
        "id": "textbook-hefferon-linear-algebra",
        "group": "textbook-cc-by-sa",
        "title": "Linear Algebra, Fourth Edition",
        "subtitle": "Jim Hefferon · 525 页 · 英文",
        "summary": "强调证明与线性映射的线性代数教材，适合系统学习向量空间、线性变换与特征值。",
        "category": "线性代数",
        "version": "4th",
        "file_name": "线性代数_Hefferon 4th.pdf",
        "path": "files/hefferon-book.pdf",
        "pages": 525,
        "source_rel": "01_可商用开放教材/线性代数_Hefferon_CC-BY-SA-3.0/book.pdf",
        "license": {
            "id": "CC-BY-SA-3.0-US",
            "name": "CC BY-SA 3.0 US",
            "url": "https://creativecommons.org/licenses/by-sa/3.0/us/",
            "commercial_use": True,
            "share_alike": True,
            "attribution": (
                "Linear Algebra, Fourth Edition by Jim Hefferon is licensed under a "
                "Creative Commons Attribution-ShareAlike 3.0 United States License "
                "(also available under the GNU Free Documentation License). "
                "Source: https://hefferon.net/linearalgebra/"
            ),
            "modifications": "未修改",
            "source_url": "https://hefferon.net/linearalgebra/",
            "notes": (
                "正文 PDF 内无版权页，授权依据为作者站点声明（已存档于授权凭证/）；"
                "与原答案册分别署名，不可只署其一。"
            ),
        },
        "published": True,
    },
    {
        "id": "textbook-hefferon-linear-algebra-answers",
        "group": "textbook-cc-by-sa",
        "title": "Linear Algebra 4th · 习题答案册",
        "subtitle": "Jim Hefferon · 404 页 · 英文 · 全部习题完整解答",
        "summary": "第四版全部习题的完整解答，含证明过程。",
        "category": "线性代数",
        "version": "4th",
        "file_name": "线性代数_Hefferon 4th 答案册.pdf",
        "path": "files/hefferon-answers.pdf",
        "pages": 404,
        "source_rel": "01_可商用开放教材/线性代数_Hefferon_CC-BY-SA-3.0/jhanswer.pdf",
        "license": {
            "id": "CC-BY-SA-3.0-US",
            "name": "CC BY-SA 3.0 US",
            "url": "https://creativecommons.org/licenses/by-sa/3.0/us/",
            "commercial_use": True,
            "share_alike": True,
            "attribution": (
                "Answers to exercises, Linear Algebra, Fourth Edition by Jim Hefferon "
                "is licensed under a Creative Commons Attribution-ShareAlike 3.0 "
                "United States License (also available under the GNU Free Documentation License). "
                "Source: https://hefferon.net/linearalgebra/"
            ),
            "modifications": "未修改",
            "source_url": "https://hefferon.net/linearalgebra/",
            "notes": (
                "答案册 PDF 内无版权页，授权依据为作者站点声明（已存档于授权凭证/）；"
                "与正文分别署名，不可只署其一。"
            ),
        },
        "published": True,
    },
    {
        "id": "textbook-probability-grinstead-snell",
        "group": "textbook-gfdl",
        "title": "Introduction to Probability",
        "subtitle": "Grinstead & Snell · GNU 版整理 Peter G. Doyle · 518 页 · 英文",
        "summary": "概率论开放教材，覆盖概率模型、随机变量、期望与中心极限定理（不含数理统计后段）。",
        "category": "概率论",
        "version": "2006-07-22",
        "file_name": "概率论_Grinstead & Snell.pdf",
        "path": "files/prob.pdf",
        "pages": 518,
        "source_rel": "01_可商用开放教材/概率论_GrinsteadSnell_GFDL/prob.pdf",
        "license": {
            "id": "GFDL",
            "name": "GNU FDL",
            "url": "https://www.gnu.org/licenses/fdl-1.3.html",
            "commercial_use": True,
            "share_alike": True,
            "attribution": (
                "Introduction to Probability, 2nd edition, by Charles M. Grinstead and "
                "J. Laurie Snell. GNU Free Documentation License version, prepared by "
                "Peter G. Doyle, Copyright (C) 2006 Peter G. Doyle. "
                "Licensed under the GNU Free Documentation License. "
                "Source: https://math.dartmouth.edu/~doyle/docs/prob/prob.pdf"
            ),
            "modifications": "未修改",
            "source_url": "https://math.dartmouth.edu/~doyle/docs/prob/prob.pdf",
            "notes": (
                "GFDL 与 CC BY-SA 不兼容，必须独立成篇、不与 CC 内容混编；"
                "需附许可全文、提供透明格式副本入口并不得添加额外限制。"
            ),
        },
        "published": False,
        "hold_reason": (
            "待合规落地后上架：需先在应用内提供开源许可页（含 GNU FDL 全文）、"
            "透明格式副本获取说明与修订记录，并经法务确认不与付费/同步限制冲突。"
        ),
    },
]

TYPE_LABELS = {
    "single_choice": "单项选择题",
    "blank": "填空题",
    "solution": "解答题",
}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def md_cell(value: str) -> str:
    text = (value or "").replace("\r", " ").replace("\n", " ").strip()
    return text.replace("|", "\\|") or "—"


def build_exam_structure_md(source: Path) -> str:
    src = source / "02_官方公开信息" / "考研数学一_考试结构与知识范围.md"
    text = src.read_text(encoding="utf-8").lstrip("\ufeff").replace("\r\n", "\n")
    return text.rstrip() + "\n"


def _iter_knowledge_points(source: Path) -> list[dict]:
    src = source / "03_自建原创题库" / "数学一_知识点清单.csv"
    return list(csv.DictReader(io.open(src, encoding="utf-8-sig")))


def build_knowledge_points_md(source: Path) -> str:
    rows = _iter_knowledge_points(source)
    if not rows:
        raise SystemExit("知识点清单为空")
    total_by_module: dict[str, int] = {}
    for row in rows:
        module = (row.get("模块") or "").strip()
        total_by_module[module] = total_by_module.get(module, 0) + 1

    lines = [
        "# 考研数学（一）101 考点清单",
        "",
        f"> 共 {len(rows)} 个考点。考频为内部整理口径（高 / 中 / 低），难度 1–5；"
        "「对应开放教材」仅供拓展阅读，标注「无」的考点暂无对应开放教材。",
        "> 性质：竹渐自建考点体系，不含任何历年真题表述。",
        "",
    ]
    current_module = ""
    current_chapter = ""
    for row in rows:
        module = (row.get("模块") or "").strip()
        chapter = (row.get("章节") or "").strip()
        if module != current_module:
            current_module = module
            current_chapter = ""
            lines += [
                "",
                f"## {module}（{total_by_module[module]} 个考点）",
                "",
            ]
        if chapter != current_chapter:
            current_chapter = chapter
            if lines[-1] != "":
                lines.append("")
            lines += [
                f"### {chapter}",
                "",
                "| 编号 | 知识点 | 考频 | 难度 | 对应开放教材 | 备注 |",
                "|---|---|---|---|---|---|",
            ]
        lines.append(
            "| {code} | {name} | {freq} | {level} | {book} | {note} |".format(
                code=md_cell(row.get("知识点编号", "")),
                name=md_cell(row.get("知识点", "")),
                freq=md_cell(row.get("考频", "")),
                level=md_cell(row.get("难度", "")),
                book=md_cell(row.get("对应开放教材", "")),
                note=md_cell(row.get("备注", "")),
            )
        )
    return "\n".join(lines).rstrip() + "\n"


def _load_samples(source: Path) -> list[dict]:
    base = source / "03_自建原创题库"
    items: list[dict] = []
    for name in ("示例_原创题.jsonl", "示例_数理统计原创题.jsonl"):
        path = base / name
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            items.append(json.loads(line))
    return items


def _clean_block(text: str) -> str:
    return (text or "").replace("\r\n", "\n").strip()


def build_original_samples_md(source: Path) -> str:
    items = _load_samples(source)
    counts: dict[str, int] = {}
    for item in items:
        label = TYPE_LABELS.get(item.get("type", ""), item.get("type") or "题目")
        counts[label] = counts.get(label, 0) + 1
    count_text = " · ".join(f"{label} {counts[label]}" for label in ("单项选择题", "填空题", "解答题") if label in counts)
    lines = [
        "# 考研数学（一）原创样题（含解析）",
        "",
        f"> 共 {len(items)} 道：{count_text}。",
        "> 性质：全部为竹渐独立命制的原创样题（source_type=original），"
        "用于展示题型与解析写法，不含任何历年真题；可随产品迭代调整。",
        "",
        "---",
        "",
    ]
    for index, item in enumerate(items, start=1):
        label = TYPE_LABELS.get(item.get("type", ""), item.get("type") or "题目")
        chapter = item.get("chapter") or "未分章"
        knowledge = "、".join(item.get("knowledge_points") or []) or "—"
        difficulty = item.get("difficulty")
        lines += [
            f"## {index}. {label}（难度 {difficulty}）",
            "",
            f"- 章节：{chapter}",
            f"- 考点：{knowledge}",
            "",
            "**题干**",
            "",
            _clean_block(item.get("stem", "")),
            "",
        ]
        options = item.get("options") or {}
        if options:
            lines += ["**选项**", ""]
            for key in sorted(options.keys()):
                lines.append(f"- {key}. {_clean_block(options[key])}")
            lines.append("")
        answer = _clean_block(item.get("answer", ""))
        if answer:
            lines += ["**答案**", "", answer, ""]
        solution = _clean_block(item.get("solution", ""))
        if solution:
            lines += ["**解析**", "", solution, ""]
        origin = _clean_block(item.get("origin_note", ""))
        if origin:
            lines += ["**命题说明**", "", origin, ""]
        lines += ["---", ""]
    # 去掉末尾多余分隔线
    while lines and lines[-1] in ("", "---"):
        lines.pop()
    return "\n".join(lines).rstrip() + "\n"


TEXT_BUILDERS = {
    "exam-structure": (build_exam_structure_md, "2026-12"),
    "knowledge-points": (build_knowledge_points_md, "2026-12"),
    "original-samples": (build_original_samples_md, "2026-12"),
}


def build(source: Path, out: Path, version: str, generated_at: str, files_out: Path | None) -> dict:
    files_dir = out / "files"
    files_dir.mkdir(parents=True, exist_ok=True)
    if files_out is not None:
        files_out.mkdir(parents=True, exist_ok=True)

    items: list[dict] = []

    for meta in TEXT_ITEMS:
        builder, _ = TEXT_BUILDERS[meta["kind"]]
        content = builder(source).encode("utf-8")
        rel_name = Path(meta["path"]).name
        target = files_dir / rel_name
        target.write_bytes(content)
        if files_out is not None:
            (files_out / rel_name).write_bytes(content)
        entry = {k: v for k, v in meta.items() if k not in ("kind",)}
        entry["size"] = len(content)
        entry["sha256"] = hashlib.sha256(content).hexdigest()
        items.append(entry)

    for meta in PDF_ITEMS:
        src = source / meta["source_rel"]
        if not src.is_file():
            raise SystemExit(f"缺少素材文件: {src}")
        size = src.stat().st_size
        if size <= 0:
            raise SystemExit(f"素材文件为空: {src}")
        digest = sha256_file(src)
        target = files_dir / Path(meta["path"]).name
        shutil.copyfile(src, target)
        entry = {k: v for k, v in meta.items() if k not in ("source_rel",)}
        entry["size"] = size
        entry["sha256"] = digest
        entry["file_type"] = "pdf"
        items.append(entry)

    catalog = {
        "schema_version": SCHEMA_VERSION,
        "catalog_version": version,
        "generated_at": generated_at,
        "groups": GROUPS,
        "items": items,
    }
    text = json.dumps(catalog, ensure_ascii=False, indent=2) + "\n"
    (out / "catalog.json").write_text(text, encoding="utf-8")
    return catalog


def main() -> None:
    parser = argparse.ArgumentParser(description="构建公开资料发布目录")
    parser.add_argument("--source", required=True, help="素材包目录（含 01_可商用开放教材 / 02_官方公开信息 / 03_自建原创题库）")
    parser.add_argument("--out", default="public-library/dist", help="输出目录（catalog.json + files/）")
    parser.add_argument("--version", default=datetime.now(timezone.utc).strftime("%Y.%m.%d"), help="catalog_version")
    parser.add_argument("--generated-at", default=None, help="覆盖 generated_at（UTC，ISO8601，用于可复现构建）")
    parser.add_argument("--catalog-out", default=None, help="额外写入一份 catalog.json（如 public-library/catalog.json）")
    parser.add_argument("--text-out", default=None, help="额外写出文本类文件目录（如 public-library/files）")
    args = parser.parse_args()

    generated_at = args.generated_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    out = Path(args.out)
    catalog = build(
        Path(args.source),
        out,
        args.version,
        generated_at,
        Path(args.text_out) if args.text_out else None,
    )
    if args.catalog_out:
        catalog_out = Path(args.catalog_out)
        catalog_out.parent.mkdir(parents=True, exist_ok=True)
        catalog_out.write_text(
            json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    published = [item for item in catalog["items"] if item.get("published")]
    held = [item for item in catalog["items"] if not item.get("published")]
    print(
        f"catalog {catalog['catalog_version']} -> {out} | "
        f"{len(published)} 条已上架 / {len(held)} 条暂缓"
    )
    for item in catalog["items"]:
        flag = "上架" if item.get("published") else "暂缓"
        print(f"  [{flag}] {item['id']:<46} {item['size']:>10,} B  {item['sha256'][:12]}…")


if __name__ == "__main__":
    main()
