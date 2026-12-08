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
只输出 JSON，不要 markdown 代码块，不要解释。格式：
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
          "question_type": "single_choice / fill_blank / short_answer / judge / multiple_choice",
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
    text = str(getattr(ctx, "text", "") or "")[:12000]
    if not text.strip():
        return "", "generic", []
    prompt = _PROMPT.format(text=text)
    try:
        raw = ctx.llm(prompt)
    except Exception:  # noqa: BLE001
        logger.warning("试卷抽取 LLM 调用失败", exc_info=True)
        return "", "generic", []
    data = _parse_json(str(raw or ""))
    if data is None:
        logger.warning("试卷抽取返回不是合法 JSON")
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


def handle_material(ctx) -> dict[str, Any]:
    """资料流水线 handler：抽取 + 宿主导入试卷。"""
    document_id = str(getattr(ctx, "document_id", "") or "")
    if not document_id:
        return {"store": False, "structured": None}
    title, subject, parts = extract(ctx)
    if not parts:
        return {"store": False, "structured": None}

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
