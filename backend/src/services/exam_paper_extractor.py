"""主程序通用试卷抽取：资料文本 → exam_paper parts。

这是主程序能力，不依赖任何插件。学科插件只做听力绑定/查词/生词本等增强。
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any

logger = logging.getLogger(__name__)

KIND_ID = "exam_paper"
KIND_TITLE = "试卷"
KIND_DESCRIPTION = "考试试卷：试卷材料、题目、答案，按原卷 section 排版"
KIND_EXAMPLES = ["英语试卷", "数学试卷", "语文试卷", "真题卷"]
KIND_ENTRY = {
    "kind_id": KIND_ID,
    "title": KIND_TITLE,
    "description": KIND_DESCRIPTION,
    "examples": KIND_EXAMPLES,
    "priority": 10,
    "plugin_id": "__host__",
    "plugin_name": "主程序",
    "builtin": True,
    "official": True,
    "trust": "builtin",
}

_PROMPT = """你是试卷结构化抽取器。把下面的资料文本抽取成一张试卷。
你有一个工具 submit_exam_paper，必须通过它提交完整卷面结构。
只输出工具调用 JSON，不要 markdown 代码块，不要解释。格式：
{{"tool": "submit_exam_paper", "arguments": {{ ...下面这个结构... }}}}
{{
  "title": "试卷标题",
  "subject": "english / math / chinese / physics / other",
  "parts": [
    {{
      "part_index": 0,
      "kind": "listening / reading / cloze / grammar / writing / translation / other",
      "title": "Section I ...",
      "pages": [1, 2],
      "material": {{"title": "材料标题", "content": "材料正文", "pages": [1], "audio_ref": null}},
      "questions": [
        {{
          "number": 1,
          "stem": "题干",
          "question_type": "single_choice / multiple_choice / fill_blank / short_answer / judge",
          "options": [{{"key": "A", "text": "..."}}],
          "answer": "A",
          "explanation": "",
          "page_number": 1
        }}
      ]
    }}
  ]
}}
要求：
- 按原卷顺序保留每个 section；材料只出现一次，其下多个小题。
- 听力 section 保留 material 和题目，audio_ref 先填 null。
- 题干/选项/答案不要编造；原文没有答案就留空。
- 资料文本可能不完整，只抽取能确定的内容。
- 选词填空（cloze）：material.content 里的空格统一写成 __26__、__27__，不要只写裸数字；
  词库放在 material.content 末尾，格式为 "Word Bank:" 后每行 "A. word"；
  题目 answer 字段使用 "26A" 这种「题号+选项字母」格式。
资料文本：
---
{text}
---
"""

_JSON_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


def _parse_json(raw: str) -> dict | None:
    if not raw:
        return None
    text = _JSON_FENCE.sub("", raw.strip())
    try:
        data = json.loads(text)
        return data if isinstance(data, dict) else None
    except (TypeError, ValueError):
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            try:
                data = json.loads(text[start : end + 1])
                return data if isinstance(data, dict) else None
            except (TypeError, ValueError):
                return None
    return None


def extract(ctx) -> tuple[str, str, list[dict]]:
    """调用宿主 LLM 抽取；失败返回空 parts，不抛给流水线。"""
    # 试卷必须看到完整卷面：16k 只到阅读 Section A，听力/阅读后半/翻译/写作全丢，
    # 之前正是因此只抽到 10 题。优先读完整解析稿。
    document_id = str(getattr(ctx, "document_id", "") or "")
    try:
        text = _full_text(ctx, document_id)
    except Exception:  # noqa: BLE001
        text = str(getattr(ctx, "text", "") or "")
    if not text.strip():
        try:
            text = str(ctx.text_for_prompt(limit) or "")
        except Exception:  # noqa: BLE001
            text = ""
    if not text.strip():
        return "", "generic", []

    data: dict | None = None
    # 试卷题目通常很长，一次丢 12k 正文容易把模型输出/JSON 撑断；先用前 8k，
    # 失败再用前 4k 重试一次。两次都失败才认为这份资料不适合自动导入试卷。
    # 不按固定字符数硬截断：优先完整解析文本；只有 JSON 失败时才尝试更短上下文。
    lengths = (len(text), 12000, 8000)
    for attempt, chars in enumerate(lengths):
        prompt = _PROMPT.format(text=text[:chars])
        try:
            raw = ctx.llm(prompt, max_prompt_chars=0)
        except Exception:  # noqa: BLE001
            logger.warning("试卷抽取 LLM 调用失败（attempt=%s）", attempt + 1, exc_info=True)
            continue
        data = _parse_json(str(raw or ""))
        if isinstance(data, dict) and isinstance(data.get("arguments"), dict):
            data = data["arguments"]
        if data is not None:
            break
        logger.warning("试卷抽取返回不是合法 JSON（attempt=%s，chars=%s）", attempt + 1, chars)
    if data is None:
        return "", "generic", []
    parts = data.get("parts")
    if not isinstance(parts, list):
        # 兼容只返回 questions 的旧输出
        questions = data.get("questions")
        if isinstance(questions, list):
            parts = [{"kind": "material", "title": data.get("title") or "", "questions": questions}]
        else:
            parts = []
    return (
        str(data.get("title") or ""),
        str(data.get("subject") or "generic"),
        [p for p in parts if isinstance(p, dict)],
    )


_NOISE_LINE_RE = re.compile(
    r"^(?:#{0,4}\s*第\s*\d+\s*页\s*$|\d{1,4}\s*$|!\[[^\]]*\]\([^)]*\)\s*$|</?table[^>]*>.*$)",
    re.IGNORECASE,
)


def _is_noise_line(line: str) -> bool:
    return bool(_NOISE_LINE_RE.match(line.strip()))


_ANSWER_HEADING_RE = re.compile(r"^#{0,4}\s*(?:\d{4}\s*年)?(?:全真试题)?答案|参考答案|试题答案")

_SECTION_RE = re.compile(
    r"^#{1,4}\s*(?:Section|Part|第\s*[一二三四五六七八九十]+\s*部分)\b|"
    r"^\s*(?:Section|Part)\s+[IVXLCDM]+\b|"
    r"^\s*(?:第[一二三四五六七八九十]+部分)\b",
    re.IGNORECASE,
)
_QUESTION_RE = re.compile(r"^\s*(\d{1,3})\s*[.、．)）]\s*(.*)$")
_OPTION_RE = re.compile(r"^\s*([A-D])\s*[.、．)）]\s*(.*)$")


def outline_parts_from_text(text: str) -> list[dict]:
    """LLM 抽取失败时的确定性兜底：按 Section/Part 标题和题号生成卷面大纲。

    - 编号选择题：按题号 + 选项提取；
    - 匹配题 / 翻译 / 写作：没有标准编号题干，保留 section，并把该 section
      的说明/材料作为一个主观题占位（question_type 用 matching / translation /
      writing），避免整段消失或显示成「0 题」。
    """
    lines = [line.rstrip() for line in (text or "").splitlines()]
    sections: list[dict] = []
    current: dict | None = None
    current_q: dict | None = None

    def ensure_section(title: str) -> dict:
        nonlocal current
        current = {
            "part_index": len(sections),
            "kind": "other",
            "title": title,
            "questions": [],
            "_body": [],
        }
        sections.append(current)
        return current

    def body_text(section: dict) -> str:
        return "\n".join(section.get("_body") or []).strip()

    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        # 答案页在正文末尾；不要再把它当成新的 Section 抽一遍
        if _ANSWER_HEADING_RE.search(line) and (line.startswith("#") or len(line) <= 40):
            break
        if _SECTION_RE.search(line):
            title = re.sub(r"^#{1,4}\s*", "", line).strip()
            ensure_section(title)
            current_q = None
            continue
        qmatch = _QUESTION_RE.match(line)
        if qmatch:
            if current is None:
                ensure_section("试卷")
            raw_stem = qmatch.group(2).strip()
            inline_options = re.findall(r"\[([A-D])\]\s*([^\[]*)", raw_stem)
            if len(inline_options) >= 2:
                first_option = raw_stem.find("[")
                stem = raw_stem[:first_option].strip() or f"第{int(qmatch.group(1))}题"
                current_q = {
                    "number": int(qmatch.group(1)),
                    "stem": stem,
                    "question_type": "single_choice",
                    "options": [
                        {"key": key, "text": text.strip()}
                        for key, text in inline_options
                    ],
                    "answer": "",
                    "_inline_options": True,
                }
            else:
                current_q = {
                    "number": int(qmatch.group(1)),
                    "stem": raw_stem,
                    "question_type": "short_answer",
                    "options": [],
                    "answer": "",
                }
            current["questions"].append(current_q)
            continue
        omatch = _OPTION_RE.match(line)
        if omatch and current_q is not None:
            current_q["options"].append({"key": omatch.group(1), "text": omatch.group(2).strip()})
            current_q["question_type"] = "single_choice"
            continue
        if current_q is not None:
            # 选项已在题号同一行的选择题，后面的页码/图片/正文不是题干
            if current_q.get("_inline_options"):
                continue
            if not _is_noise_line(line):
                current_q["stem"] = f"{current_q['stem']}\n{line}".strip()
        elif current is not None:
            current["_body"].append(line)

    # 完全没有标题：把全文当一份材料/主观题
    if not sections:
        ensure_section("试卷")
        body = "\n".join(line for line in lines if line.strip())
        if body:
            sections[0]["questions"] = [{
                "number": 1,
                "stem": body[:2000],
                "question_type": "short_answer",
                "options": [],
                "answer": "",
            }]

    for index, section in enumerate(sections):
        body = body_text(section)
        section.pop("_body", None)
        if section.get("questions"):
            # 阅读/匹配/翻译等 section 的正文材料保留下来，试卷页才能显示原文
            cleaned_body = _clean_material_text(body)
            if len(cleaned_body) >= 80:
                section["material"] = {
                    "kind": _material_kind_for_title(str(section.get("title") or "")),
                    "title": str(section.get("title") or ""),
                    "content": cleaned_body[:12000],
                    "pages": [],
                }
            continue
        title = str(section.get("title") or "")
        next_title = str(sections[index + 1].get("title") or "") if index + 1 < len(sections) else ""
        # Section 只是 Part A/Part B 的父标题：不造占位题，前端会显示子 Part
        if next_title.startswith("Part"):
            continue
        if not body and not title:
            continue
        if re.search(r"writing|写作", title, re.IGNORECASE):
            question_type = "fill_blank"
        elif re.search(r"translation|翻译", title, re.IGNORECASE):
            question_type = "fill_blank"
        elif re.search(r"matching|匹配|heading", f"{title}\n{body}", re.IGNORECASE):
            question_type = "single_choice"
        else:
            question_type = "short_answer"
        stem = f"{title}\n{body}".strip() if body else title
        section["questions"].append({
            "number": 1,
            "stem": stem[:2000],
            "question_type": question_type,
            "options": [],
            "answer": "",
            "_placeholder": True,
        })

    return [section for section in sections if section.get("questions") or section.get("title")]


def _clean_material_text(text: str) -> str:
    lines: list[str] = []
    for raw in (text or "").splitlines():
        line = re.sub(r"^#{1,6}\s*", "", raw).strip()
        if not line or _is_noise_line(line):
            continue
        lines.append(line)
    return "\n".join(lines).strip()


def _material_kind_for_title(title: str) -> str:
    low = title.lower()
    if "listening" in low or "听力" in title:
        return "listening"
    if "cloze" in low or "use of english" in low or "完形" in title:
        return "cloze"
    if "translation" in low or "翻译" in title:
        return "translation"
    if "writing" in low or "写作" in title:
        return "writing"
    if "reading" in low or "阅读" in title or low.startswith("part"):
        return "reading"
    return "material"



_QUESTION_LINE = re.compile(r"^\s*(\d{1,3})[.、]\s*(.*)$")
_OPTION_LINE = re.compile(r"^\s*([A-D])[.、]\s*(.*)$")
_INLINE_OPTION = re.compile(r"(?<![A-Za-z])([A-D])[.、]\s*")



def _section_excerpt(text: str, title: str) -> str:
    """从完整解析稿里截取某个 Part 的文本；找不到就返回空。"""
    source = str(text or "")
    key = str(title or "").strip()
    if not key:
        return ""
    def _flexible(pattern_text: str) -> re.Pattern[str]:
        return re.compile(r"\s+".join(re.escape(part) for part in pattern_text.split()), re.IGNORECASE)

    match = _flexible(key).search(source)
    if not match:
        # 标题里的 Section 可能被模型改写；退化为 Part 前缀
        prefix = re.match(r"(Part\s+[IVX]+)", key, re.IGNORECASE)
        if not prefix:
            return ""
        match = _flexible(prefix.group(1)).search(source)
        if not match:
            return ""
    start = match.start()
    next_part = re.search(r"\n\s*Part\s+[IVX]+", source[start + len(key) :], re.IGNORECASE)
    end = start + len(key) + (next_part.start() if next_part else 1500)
    return source[start:min(len(source), end)].strip()[:2000]


def ensure_subjective_questions(text: str, parts: list[dict]) -> int:
    """写作/翻译是主观题，没有题号；给它们各补 1 道 fill_blank，避免 0 题。"""
    existing_titles = " ".join(str(p.get("title") or "").lower() for p in parts if isinstance(p, dict))
    if "writing" not in existing_titles and re.search(r"Part\s+I\s+Writing", text, re.IGNORECASE):
        parts.append({"title": "Part I Writing", "kind": "writing", "questions": []})
    if "translation" not in existing_titles and re.search(r"Part\s+IV\s+Translation", text, re.IGNORECASE):
        parts.append({"title": "Part IV Translation", "kind": "translation", "questions": []})
    added = 0
    for part in parts:
        if not isinstance(part, dict):
            continue
        title = str(part.get("title") or "")
        low = title.lower()
        if not ("writing" in low or "translation" in low or "写作" in title or "翻译" in title):
            continue
        if part.get("questions"):
            continue
        excerpt = _section_excerpt(text, title)
        material = part.get("material")
        if isinstance(material, dict) and str(material.get("content") or "").strip():
            excerpt = str(material.get("content")).strip()
        if not excerpt:
            excerpt = "请按试卷要求完成本题。"
        if "translation" in low or "翻译" in title:
            stem = "翻译下面段落：\n" + excerpt
        else:
            stem = "写作题：" + excerpt
        part["questions"] = [
            {
                "number": 0,
                "stem": stem[:4000],
                "question_type": "fill_blank",
                "options": [],
                "answer": "",
                "explanation": "",
                "page_number": None,
            }
        ]
        added += 1
    return added



def merge_listening_parts(parts: list[dict]) -> list[dict]:
    """听力通常是一段完整音频 + 很多题，不要拆成多个 section/多个上传入口。"""
    listening = [
        part for part in parts if isinstance(part, dict) and "listening" in str(part.get("title") or "").lower()
    ]
    if len(listening) <= 1:
        return parts
    base = listening[0]
    questions: list[dict] = []
    seen_numbers: set[int] = set()
    seen_stems: set[str] = set()
    materials: list[str] = []
    for part in listening:
        material = part.get("material")
        if isinstance(material, dict) and str(material.get("content") or "").strip():
            content = str(material.get("content")).strip()
            if content not in materials:
                materials.append(content)
        for question in part.get("questions") or []:
            if not isinstance(question, dict):
                continue
            number = int(question.get("number") or 0)
            stem = str(question.get("stem") or "").strip().lower()
            if number and number in seen_numbers:
                continue
            if stem and stem in seen_stems:
                continue
            questions.append(question)
            if number:
                seen_numbers.add(number)
            if stem:
                seen_stems.add(stem)
    questions.sort(key=lambda q: int(q.get("number") or 0) or 999)
    base["title"] = "Part II Listening Comprehension"
    base["kind"] = "listening"
    base["questions"] = questions
    if materials and not base.get("material"):
        base["material"] = {"title": "听力材料", "content": "\n\n".join(materials), "audio_ref": None}
    out: list[dict] = []
    inserted = False
    for part in parts:
        if part in listening:
            if not inserted:
                out.append(base)
                inserted = True
            continue
        out.append(part)
    return out


def _section_question_range(title: str) -> tuple[int, int] | None:
    low = str(title or "").lower()
    if "listening" in low:
        if "section a" in low:
            return (1, 8)
        if "section b" in low:
            return (9, 15)
        if "section c" in low:
            return (16, 25)
    if "reading" in low:
        if "section a" in low:
            return (26, 35)
        if "section b" in low:
            return (36, 45)
        if "section c" in low:
            return (46, 55)
    return None


def _parse_numbered_questions(text: str) -> dict[int, dict]:
    """从原卷正文确定性地解析「题号 + 选项」，用于 LLM 只返回部分题目时补齐。"""
    found: dict[int, dict] = {}
    current: dict | None = None
    for raw in str(text or "").splitlines():
        line = raw.strip()
        if not line or line.startswith("##") or line.startswith("http"):
            continue
        match = _QUESTION_LINE.match(line)
        if match:
            number = int(match.group(1))
            if not 1 <= number <= 999:
                continue
            current = {"number": number, "stem": "", "options": []}
            found[number] = current
            rest = match.group(2).strip()
            if rest:
                # 1. A. xxx B. xxx
                inline = _INLINE_OPTION.split(rest)
                if len(inline) >= 3 and inline[0].strip() == "":
                    for i in range(1, len(inline) - 1, 2):
                        key = inline[i]
                        val = inline[i + 1].strip()
                        if val:
                            current["options"].append({"key": key, "text": val})
                else:
                    current["stem"] = rest
            continue
        if current is None:
            continue
        option = _OPTION_LINE.match(line)
        if option:
            current["options"].append({"key": option.group(1), "text": option.group(2).strip()})
            continue
        # 一行里连着 A. ... B. ...
        inline = _INLINE_OPTION.split(line)
        if len(inline) >= 3 and inline[0].strip() == "":
            for i in range(1, len(inline) - 1, 2):
                key = inline[i]
                val = inline[i + 1].strip()
                if val:
                    current["options"].append({"key": key, "text": val})
            continue
        if current.get("stem") and not current.get("options"):
            # 题干跨行：把下一行继续拼回来，而不是只保留题号所在那一行。
            if not re.match(r"^(?:Questions?\s+\d|Section|Part\s|Answer\s+Sheet|Directions)", line, re.IGNORECASE):
                current["stem"] = f'{current["stem"]} {line}'.strip()
        elif not current.get("stem") and not current.get("options"):
            current["stem"] = line
    return found



def dedupe_parts(parts: list[dict]) -> list[dict]:
    """LLM 偶发把同一个 section 输出多次；按标题合并，避免卷面结构重复。"""
    out: list[dict] = []
    by_key: dict[str, dict] = {}
    for part in parts:
        if not isinstance(part, dict):
            continue
        key = re.sub(r"\s*\([^)]*\)\s*$", "", str(part.get("title") or "")).strip().lower()
        if not key:
            out.append(part)
            continue
        if key not in by_key:
            by_key[key] = part
            out.append(part)
            continue
        target = by_key[key]
        existing_numbers = {
            int(q.get("number") or q.get("num") or 0)
            for q in (target.get("questions") or [])
            if isinstance(q, dict)
        }
        for question in part.get("questions") or []:
            if not isinstance(question, dict):
                continue
            number = int(question.get("number") or question.get("num") or 0)
            if number and number in existing_numbers:
                continue
            target.setdefault("questions", []).append(question)
            if number:
                existing_numbers.add(number)
        if not target.get("material") and part.get("material"):
            target["material"] = part["material"]
    return out


def fill_questions_from_text(text: str, parts: list[dict]) -> int:
    """只补 LLM 没返回的题号；不覆盖已有题目。返回新增数量。"""
    parsed = _parse_numbered_questions(text)
    if not parsed:
        return 0
    added = 0
    for part in parts:
        if not isinstance(part, dict):
            continue
        bounds = _section_question_range(str(part.get("title") or ""))
        if bounds is None:
            continue
        # 导入器会跳过 stem 为空的题（听力选项题 LLM 常只给选项），
        # 因此只有「有题干」的题才算已存在，否则补一份带题号的题。
        existing = {
            int(q.get("number") or q.get("num") or 0)
            for q in (part.get("questions") or [])
            if isinstance(q, dict) and str(q.get("stem") or "").strip()
        }
        deterministic: list[dict] = []
        for number in range(bounds[0], bounds[1] + 1):
            if number not in parsed:
                continue
            item = parsed[number]
            options = item.get("options") or []
            if not item.get("stem") and not options:
                continue
            deterministic.append(
                {
                    "number": number,
                    "stem": item.get("stem") or f"第 {number} 题",
                    "question_type": "single_choice" if len(options) >= 2 else "short_answer",
                    "options": options,
                    "answer": "",
                    "explanation": "",
                    "page_number": None,
                }
            )
        # LLM 常返回空 stem 的听力选项题，导入器会直接跳过；一旦解析器
        # 能从原文拿到这道题的选项，就以确定性结果覆盖该 section，保证题目不为 0。
        if deterministic:
            part["questions"] = deterministic
            added += len(deterministic)
        elif not (part.get("questions") or []):
            continue
    return added


def normalize_question_types(parts: list[dict]) -> None:
    """把试卷 section 语义收敛到题库已有题型。

    题库只有 single_choice / multiple_choice / fill_blank / short_answer / judge：
    - 匹配题：每空从 A-G 选一个 → single_choice；
    - 翻译、写作：自由输入 → fill_blank；
    - 阅读/完形/听力：有选项 → single_choice。
    """
    parent_title = ""
    for part in parts:
        if not isinstance(part, dict):
            continue
        title = str(part.get("title") or "")
        if title.lower().startswith("section"):
            parent_title = title
        scope = f"{parent_title} {title}"
        if re.search(r"writing|写作|translation|翻译", scope, re.IGNORECASE):
            target = "fill_blank"
        elif re.search(r"matching|匹配|heading|part b", scope, re.IGNORECASE):
            target = "single_choice"
        elif re.search(r"reading|listening|cloze|use of english|阅读|听力|完形", scope, re.IGNORECASE):
            target = "single_choice"
        else:
            target = ""
        if not target:
            continue
        for question in part.get("questions") or []:
            if isinstance(question, dict):
                question["question_type"] = target


def parse_answer_key(text: str) -> dict[int, str]:
    """从答案页提取 {题号: 选项字母}，用于把 OCR 后面的答案贴回题目。"""
    match = _ANSWER_HEADING_RE.search(text or "")
    if not match:
        return {}
    tail = text[match.start():]
    answers: dict[int, str] = {}
    for number, letter in re.findall(r"(\d{1,3})\s*[.．、)]\s*([A-G])\b", tail):
        try:
            n = int(number)
        except ValueError:
            continue
        if 1 <= n <= 999 and n not in answers:
            answers[n] = letter.upper()
    return answers


def attach_answers(parts: list[dict], answers: dict[int, str]) -> None:
    if not answers:
        return
    for part in parts:
        for question in part.get("questions") or []:
            if not isinstance(question, dict) or question.get("answer") or question.get("_placeholder"):
                continue
            number = question.get("number")
            if isinstance(number, int) and number in answers:
                question["answer"] = answers[number]


def _full_text(ctx, document_id: str) -> str:
    text = str(getattr(ctx, "text", "") or "")
    try:
        from ..core.storage import storage

        return str(storage.read_parsed(document_id) or text)
    except Exception:  # noqa: BLE001
        return text


def handle_material(ctx) -> dict[str, Any]:
    """资料流水线 handler：抽取 + 宿主导入试卷。"""
    document_id = str(getattr(ctx, "document_id", "") or "")
    if not document_id:
        return {"store": False, "structured": None}
    title, subject, parts = extract(ctx)
    full_text = _full_text(ctx, document_id)
    answers = parse_answer_key(full_text)
    if parts:
        added = fill_questions_from_text(full_text, parts)
        added += ensure_subjective_questions(full_text, parts)
        parts = dedupe_parts(parts)
        parts = merge_listening_parts(parts)
        if added:
            logger.warning("试卷 LLM 题目不完整，已按原卷题号补齐 %d 题 doc=%s", added, document_id)
    if not parts:
        # 不做结构兜底：LLM 抽取失败时返回 pending 让流水线重试，
        # 不要导入一份只有 section 标题、题目全是 0 的假试卷。
        raise RuntimeError("网络不好，试卷题目抽取失败，已进入待补队列")
    normalize_question_types(parts)
    attach_answers(parts, answers)

    from ..core.database import SessionLocal
    from .exam_paper_import import import_extracted_paper

    db = SessionLocal()
    try:
        result = import_extracted_paper(
            db,
            document_id=document_id,
            title=title or str(getattr(ctx, "file_name", "") or "试卷"),
            parts=parts,
            subject=subject,
            source_sha256=None,
        )
    finally:
        db.close()
    return {
        "store": True,
        "structured": {
            "paper": {
                "title": result.get("title") or title,
                "subject": result.get("subject") or subject,
                "question_count": result.get("question_count") or 0,
            },
            "questions": [],
            "tags": ["试卷"],
        },
    }
