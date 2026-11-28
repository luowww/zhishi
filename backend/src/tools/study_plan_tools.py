"""关卡式学习：给编排 Agent 的「检索题目 / 检索章节细节 / 提交编排」工具。

和 ``learning_path_tools`` 一样走工具隔离：每个 (文档, 章节) 实例化自己的 ``Tools``，
候选题目、章节原文都通过闭包绑进来——模型看不到数据库，也够不着别的章节。

**选题是模型的事**（new.md：Agent 拿到检索题目和检索章节细节的工具，最后输出编排）。
这里的工具只负责把候选摊开、按关键词缩小、按 id 取详情、收结构化结果，
**不做任何自动分配**——规则版的 ``build_levels`` 只当兜底（见 services/study_plan.py）。

为什么不直接把 140 道题的题干全塞进 user message：
一章动辄上百题，全塞进去既挤上下文、又诱导模型"按顺序切段"而不是"按知识点挑"。
所以给分页列表 + 关键词检索 + 按 id 取详情，让它主动收窄。
"""

from __future__ import annotations

import json
import re

from tina import Tools

# 列表一页多少题：太多挤上下文，太少模型要翻很多次
PAGE_SIZE = 25
# 列表里题干预览长度
STEM_PREVIEW = 70
# 原文检索片段长度
SNIPPET_CHARS = 800
# 原文检索最多返回几段
MAX_SNIPPETS = 3

_WS_RE = re.compile(r"\s+")
_TOKEN_SPLIT = re.compile(r"[\s,，、;；|/]+")


def _plain(text: str) -> str:
    return _WS_RE.sub(" ", (text or "")).strip()


def _preview(stem: str, limit: int = STEM_PREVIEW) -> str:
    text = _plain(stem)
    return text if len(text) <= limit else text[:limit] + "…"


def _tags_text(tags: list[str], limit: int = 4) -> str:
    items = [t for t in (tags or []) if str(t or "").strip()]
    return "/".join(items[:limit]) or "无标签"


def _line(index: int, q: dict) -> str:
    """一行一道题：模型靠 id 和 tags 决定要不要细看。"""
    kind = q.get("question_type") or "unknown"
    page = q.get("page")
    where = f" p{page}" if page else ""
    return f"{index}. id={q['id']} | tags={_tags_text(q.get('tags'))} | {kind}{where} | {_preview(q.get('stem'))}"


def _options_text(options) -> str:
    if not isinstance(options, list) or not options:
        return ""
    parts: list[str] = []
    for opt in options:
        if not isinstance(opt, dict):
            continue
        key = str(opt.get("key") or "").strip()
        text = _plain(str(opt.get("text") or ""))
        if key or text:
            parts.append(f"{key}. {text}".strip())
    return "\n".join(parts)


def build_study_plan_tools(
    document_id: str,
    chapter_id: str,
    candidates: list[dict],
    *,
    chapter_title: str = "",
    chapter_text: str = "",
    key_points: list[str] | None = None,
):
    """构建编排 Agent 的工具集。

    Args:
        candidates: 候选题目，每项 ``{id, stem, tags, question_type, options,
            answer, explanation, difficulty, page}``（由 service 查库装配）
        chapter_text: 章节原文片段，供 ``search_chapter_text`` 检索
    Returns:
        ``(tools, holder)``，模型调 ``submit_study_plan`` 后结果落在
        ``holder["levels"]``（**未做校验的原始提交**，校验在 service 里）。
    """
    by_id = {str(q["id"]): q for q in candidates}
    holder: dict = {"levels": [], "submitted": False}

    tools = Tools(name="study_plan")

    @tools.register(description="分页浏览本章候选题目（id、知识点 tag、题型、题干预览）")
    def list_chapter_questions(offset: int = 0, limit: int = PAGE_SIZE) -> str:
        """分页浏览本章候选题目。

        Args:
            offset: 从第几道开始（0 起）
            limit: 本页取几道，默认 25，最大 50
        """
        try:
            offset = max(0, int(offset))
            limit = max(1, min(int(limit), 50))
        except (TypeError, ValueError):
            return "offset / limit 必须是整数"
        total = len(candidates)
        if total == 0:
            return "本章没有候选题目。"
        rows = candidates[offset : offset + limit]
        if not rows:
            return f"offset={offset} 超出范围，候选题共 {total} 道（0~{total - 1}）。"
        head = f"候选题共 {total} 道，本页 {len(rows)} 道（offset={offset}）："
        tail = ""
        if offset + len(rows) < total:
            tail = f"\n\n还有 {total - offset - len(rows)} 道，用 offset={offset + len(rows)} 继续。"
        return "\n".join([head, *[_line(offset + i + 1, q) for i, q in enumerate(rows)]]) + tail

    @tools.register(description="按关键词/知识点在题干和 tag 里搜本章题目")
    def search_chapter_questions(query: str, limit: int = 10) -> str:
        """按关键词搜本章题目（题干 + tag 双向匹配）。

        Args:
            query: 关键词，可以是知识点名、概念、符号，多个词用空格分开
            limit: 最多返回几道，默认 10
        """
        q = _plain(query)
        if not q:
            return "query 不能为空。"
        try:
            limit = max(1, min(int(limit), 30))
        except (TypeError, ValueError):
            limit = 10
        tokens = [t for t in _TOKEN_SPLIT.split(q) if len(t) >= 1]
        hits: list[dict] = []
        for item in candidates:
            hay = (str(item.get("stem") or "") + " " + " ".join(item.get("tags") or [])).lower()
            if q.lower() in hay or any(tok.lower() in hay for tok in tokens):
                hits.append(item)
            if len(hits) >= limit:
                break
        if not hits:
            return f"没有命中「{q}」的题目。可以换更短的关键词，或用 list_chapter_questions 翻一遍。"
        return "\n".join(
            [f"命中 {len(hits)} 道（关键词：{q}）：", *[_line(i + 1, q2) for i, q2 in enumerate(hits)]]
        )

    @tools.register(description="按 id 取一道题的完整题干、选项、知识点 tag 与答案要点")
    def get_question_detail(question_id: str) -> str:
        """按 id 取一道题的完整内容（判断它是否真的考这个知识点时用）。

        Args:
            question_id: 题目 id，来自 list/search 的结果
        """
        q = by_id.get(_plain(question_id))
        if q is None:
            return f"没有 id={question_id} 的题目。id 必须来自 list_chapter_questions / search_chapter_questions 的结果。"
        parts = [
            f"id={q['id']} | tags={_tags_text(q.get('tags'), 8)} | 题型={q.get('question_type') or 'unknown'}",
            f"题干：{_plain(str(q.get('stem') or ''))[:1200]}",
        ]
        opts = _options_text(q.get("options"))
        if opts:
            parts.append("选项：\n" + opts)
        answer = _plain(str(q.get("answer") or ""))
        if answer:
            parts.append(f"参考答案：{answer[:300]}")
        explanation = _plain(str(q.get("explanation") or ""))
        if explanation:
            parts.append(f"解析：{explanation[:400]}")
        if q.get("difficulty"):
            parts.append(f"难度：{q['difficulty']}")
        return "\n".join(parts)

    @tools.register(description="在本章原文片段里检索概念的定义/细节（确认知识点是否属于本章）")
    def search_chapter_text(query: str) -> str:
        """在本章原文里检索（确认某个概念是不是本章内容、知识点怎么表述）。

        Args:
            query: 关键词，例如「循环队列」「虚拟语气」
        """
        q = _plain(query)
        if not q:
            return "query 不能为空。"
        text = chapter_text or ""
        if not text.strip():
            return "本章没有可用的原文片段，请只依据知识点标签和题目本身判断。"
        hay = text.lower()
        pos = hay.find(q.lower())
        if pos < 0:
            tokens = [t for t in _TOKEN_SPLIT.split(q) if len(t) > 1]
            for tok in tokens:
                pos = hay.find(tok.lower())
                if pos >= 0:
                    break
        if pos < 0:
            return f"本章原文里没找到「{q}」。"
        start = max(0, pos - SNIPPET_CHARS // 3)
        snippet = _plain(text[start : start + SNIPPET_CHARS])
        return f"命中「{q}」附近原文：\n{snippet}"

    @tools.register(description="提交关卡编排（结构化输出，仅调用一次）")
    def submit_study_plan(levels: list) -> str:
        """提交关卡编排结果。

        Args:
            levels: 关卡列表，每项含：
                title: 知识点名（短标签，2~10 字，不要章标题）
                points: 3~5 条「你需要知道的关键点」，每条不超过 24 字
                tip: 一句话提示（不超过 30 字）
                doubts: 2~4 个疑惑插入点，每项是对象：
                    label: 概念名（不超过 12 字，写概念不写问句）
                    why: 学生一般卡在哪（不超过 20 字，可省略）
                question_ids: 本关要做的题目 id 数组（只能来自候选池，3~6 道）
        """
        # 有些模型会把整个数组当 JSON 字符串传过来，兜一下
        if isinstance(levels, str):
            try:
                levels = json.loads(levels)
            except (TypeError, ValueError):
                return "levels 需要是数组，不是字符串。"
        if not isinstance(levels, list) or not levels:
            return "levels 必须是非空数组，每项含 title / points / tip / question_ids。"

        cleaned: list[dict] = []
        missing: list[str] = []
        used: set[str] = set()
        for raw in levels:
            if not isinstance(raw, dict):
                continue
            title = _plain(str(raw.get("title") or ""))
            raw_ids = raw.get("question_ids")
            if isinstance(raw_ids, str):
                raw_ids = _TOKEN_SPLIT.split(raw_ids)
            if not isinstance(raw_ids, list):
                raw_ids = []
            ids: list[str] = []
            for item in raw_ids:
                qid = _plain(str(item or ""))
                if not qid:
                    continue
                if qid not in by_id:
                    if qid not in missing:
                        missing.append(qid)
                    continue
                # 跨关去重：同一道题只留在第一次出现的那关
                if qid in used:
                    continue
                used.add(qid)
                ids.append(qid)
            points = raw.get("points")
            if isinstance(points, str):
                points = [points]
            if not isinstance(points, list):
                points = []
            points = [_plain(str(p or "")) for p in points if _plain(str(p or ""))]
            doubts = raw.get("doubts")
            if isinstance(doubts, str):
                doubts = [doubts]
            if not isinstance(doubts, list):
                doubts = []
            if not title or not ids:
                continue
            cleaned.append(
                {
                    "title": title[:40],
                    "points": points[:6],
                    "tip": _plain(str(raw.get("tip") or ""))[:60],
                    "doubts": doubts,
                    "question_ids": ids,
                }
            )

        if not cleaned:
            return (
                "没有可用的关卡：每关都必须有 title 和至少 1 个来自候选池的 question_ids。"
                "请先用 list_chapter_questions / search_chapter_questions 拿到真实 id 再提交。"
            )

        holder["levels"] = cleaned
        holder["submitted"] = True
        msg = f"已收到 {len(cleaned)} 关，共 {sum(len(lv['question_ids']) for lv in cleaned)} 道题（候选 {len(candidates)} 道）。"
        if missing:
            msg += f"\n这些 id 不在候选池里，已忽略：{', '.join(missing[:8])}"
        unused = len(candidates) - len(used)
        if unused > 0:
            msg += f"\n还有 {unused} 道题没被用上（不必全部用上）。"
        return msg

    return tools, holder


__all__ = ["build_study_plan_tools", "PAGE_SIZE"]
