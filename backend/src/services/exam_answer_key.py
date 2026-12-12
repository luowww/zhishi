"""独立答案资源：解析答案文本并回填到试卷题目。

答案和原卷可以是两个文件。这里只做两件事：
1. 从答案文本里识别 ``26. I) once`` / ``26A`` / ``26 I`` 这类条目；
2. 按试卷 section 的题号区间把字母回填到 GlobalQuestion.answer。

题号区间来自原卷排版，而不是猜答案文件里的标题，避免把另一套卷子的
答案错填到当前试卷。
"""

from __future__ import annotations

import json
import re
from typing import Any

from sqlalchemy.orm import Session

from ..models import ExamPaper, GlobalQuestion

_ANSWER_LINE = re.compile(
    r"^\s*(\d{1,3})\s*(?:[.．、:：]\s*)?(?:([A-O])\s*[)）.．、:：]?\s*(.*))?$",
    re.IGNORECASE,
)
_RANGE_HEADER = re.compile(r"^#{1,4}\s*(.+)$")


_SET_RE = re.compile(r"(\d{4})\s*[-年]\s*(\d{1,2}).*?第\s*([0-9一二三四五六七八九十]+)\s*套")


def _normalize_set(value: str) -> tuple[str, str, str] | None:
    match = _SET_RE.search(value or "")
    if not match:
        return None
    return (match.group(1), str(int(match.group(2))), match.group(3))


def select_answer_block(text: str, paper_title: str) -> tuple[str, str]:
    """答案文件含多套时，按试卷标题选对应的一套；选不到就用全文。"""
    target = _normalize_set(paper_title)
    blocks = re.split(r"(?m)^##\s+(.+)$", str(text or ""))
    if len(blocks) > 2:
        for index in range(1, len(blocks), 2):
            heading = blocks[index]
            if target and _normalize_set(heading) == target:
                return blocks[index + 1], heading.strip()
    return str(text or ""), ""


def parse_answer_text(text: str) -> dict[str, str]:
    """解析答案文本，返回 ``{"26": "I", "27": "B"}``。"""
    found: dict[str, str] = {}
    for raw_line in str(text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = _ANSWER_LINE.match(line)
        if not match:
            continue
        number = str(int(match.group(1)))
        letter = (match.group(2) or "").upper()
        if len(letter) == 1:
            found[number] = letter
    return found


_NUMBERED_START = re.compile(r"^(\d{1,3})\s*[.．、]\s*(.+)$")
_OPTION_START = re.compile(r"^[A-O]\s*[.．、)]")


def parse_numbered_statements(text: str) -> dict[str, str]:
    """从原卷文本恢复「题号 + 完整题干」，合并 OCR 的换行续写。"""
    found: dict[str, list[str]] = {}
    current: str | None = None
    for raw in str(text or "").splitlines():
        line = raw.strip()
        if not line or line.startswith("##") or line.startswith("http"):
            continue
        match = _NUMBERED_START.match(line)
        if match:
            number = str(int(match.group(1)))
            current = number
            found[number] = [match.group(2).strip()]
            continue
        if current is None or _OPTION_START.match(line):
            continue
        # 选项/页眉/下一节/中文说明不并入题干
        if line.startswith("Section") or line.startswith("Part ") or "Answer Sheet" in line:
            current = None
            continue
        found[current].append(line)
    return {number: " ".join(parts).strip() for number, parts in found.items()}


def _section_start(section: dict[str, Any], questions: list[GlobalQuestion]) -> int | None:
    """根据 section 的题型/标题推断原卷题号起点。"""
    title = str(section.get("title") or "").lower()
    kind = str(section.get("kind") or "").lower()
    if kind in {"writing", "translation"}:
        return None
    if "listening" in title:
        return 1
    if "section a" in title or kind == "cloze":
        return 26
    if "section b" in title:
        return 36
    if "section c" in title:
        return 46
    if kind in {"reading", "cloze"}:
        return 26
    # 最后兜底：按题目数量从 1 开始
    return 1 if questions else None


def import_answer_key(
    db: Session,
    *,
    paper: ExamPaper,
    text: str,
    apply: bool = True,
) -> dict[str, Any]:
    """解析答案；``apply`` 为真时写回题目和试卷。"""
    selected_text, detected_set = select_answer_block(text, str(paper.title or ""))
    key = parse_answer_text(selected_text)
    layout = json.loads(paper.layout_json or "[]")
    sections = layout if isinstance(layout, list) else []

    qids: list[str] = []
    for section in sections:
        qids.extend(section.get("question_ids") or [])
    questions = {
        q.id: q
        for q in db.query(GlobalQuestion).filter(GlobalQuestion.id.in_(qids)).all()
    } if qids else {}

    applied: dict[str, str] = {}
    missing_sections: list[str] = []
    matched_numbers: set[str] = set()
    for section in sections:
        section_qs = [questions[qid] for qid in (section.get("question_ids") or []) if qid in questions]
        if not section_qs:
            continue
        start = _section_start(section, section_qs)
        if start is None:
            continue
        for index, question in enumerate(section_qs):
            number = str(start + index)
            letter = key.get(number)
            if not letter:
                continue
            matched_numbers.add(number)
            if apply:
                question.answer = letter
                applied[number] = letter
        if not any(key.get(str(start + i)) for i in range(len(section_qs))):
            missing_sections.append(str(section.get("title") or "未命名部分"))

    if apply:
        paper.answer_key_json = json.dumps(key, ensure_ascii=False)
        db.commit()

    unmatched = sorted(set(key) - matched_numbers, key=lambda value: int(value))
    return {
        "detected_set": detected_set,
        "parsed": len(key),
        "applied": len(applied),
        "matched_numbers": sorted(matched_numbers, key=lambda value: int(value)),
        "unmatched_numbers": unmatched,
        "missing_sections": missing_sections,
        "answer_key": key,
        "applied_answers": applied,
    }
