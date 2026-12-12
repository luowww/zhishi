"""关卡式学习：给编排 Agent 的「检索题目 / 读章节原文 / 提交编排」工具。

和 ``learning_path_tools`` 一样走工具隔离：每个 (文档, 章节) 实例化自己的 ``Tools``，
候选题目、章节原文都通过闭包绑进来——模型看不到数据库，也够不着别的章节。

**选题是模型的事**（new.md：Agent 拿到检索题目和检索章节细节的工具，最后输出编排）。
这里的工具只负责把候选摊开、按关键词缩小、按 id 取详情、按页读原文、收结构化结果，
**不做任何自动分配**——规则版的 ``build_levels`` 只当兜底（见 services/study_plan.py）。

为什么不直接把上百道题的题干全塞进 user message：
全塞进去既挤上下文、又诱导模型「按顺序切段」而不是「按知识点挑」。
所以给分页列表 + 关键词检索 + 按 id 取详情，让它主动收窄。

章节原文反过来是**整章给**（页码 → 全文），再配 ``read_chapter_page`` 按页回看：
模型上下文够大，别让它只能看前几页猜。
"""

from __future__ import annotations

import json
import re

from tina import Tools

# 列表一页多少题：太多挤上下文，太少模型要翻很多次
PAGE_SIZE = 25
# 列表里题干预览长度
STEM_PREVIEW = 70
# 原文检索：每段片段长度 / 最多返回几段
SNIPPET_CHARS = 800
MAX_SNIPPETS = 3
# read_chapter_page 单页最多返回多少字
PAGE_TEXT_LIMIT = 6000
# get_question_detail 一次最多取几道：再多一轮就问完，比一道一道问快得多
MAX_DETAIL_BATCH = 50

_WS_RE = re.compile(r"\s+")
_TOKEN_SPLIT = re.compile(r"[\s,，、;；|/]+")


def _plain(text: str) -> str:
    return _WS_RE.sub(" ", (text or "")).strip()


def _split_ids(raw) -> list[str]:
    """把模型传的 id 列表拆成干净的字符串数组。

    模型可能传 ``"a,b"`` / ``"a b c"`` / JSON 数组字符串 / 真数组 —— 都兜住。
    去重但**保持传入顺序**（模型按它挑题的顺序看，顺序有意义）。
    """
    if raw is None:
        return []
    items: list = []
    if isinstance(raw, (list, tuple)):
        items = list(raw)
    else:
        text = str(raw).strip()
        if not text:
            return []
        if text.startswith("["):
            try:
                parsed = json.loads(text)
                items = parsed if isinstance(parsed, list) else [text]
            except ValueError:
                items = _TOKEN_SPLIT.split(text)
        else:
            items = _TOKEN_SPLIT.split(text)
    out: list[str] = []
    seen: set[str] = set()
    for item in items:
        qid = _plain(str(item or "")).strip("\"'")
        if not qid or qid in seen:
            continue
        seen.add(qid)
        out.append(qid)
    return out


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
    pages: dict[int, str] | None = None,
    book_page_loader=None,
    generate_questions=None,
    reload_candidates=None,
    chapter_title: str = "",
    key_points: list[str] | None = None,
    per_level_min: int = 3,
    per_level_max: int = 6,
):
    """构建编排 Agent 的工具集。

    Args:
        candidates: 候选题目，每项 ``{id, stem, tags, question_type, options,
            answer, explanation, difficulty, page}``（由 service 查库装配）
        pages: 本章原文 ``{页码: 文本}``，供 ``read_chapter_page`` / ``search_chapter_text`` 用
        book_page_loader: 惰性加载**整本书**分页的回调（模型真要跨章翻书时才读盘）
        generate_questions: ``async (pages, per_page) -> dict``，现场调出题 Agent 出题
        reload_candidates: ``() -> list[dict]``，出完题后重新拉候选池
        per_level_min/max: 每关题数区间（跟着「学习强度档位」走）
    Returns:
        ``(tools, holder)``，模型调 ``submit_study_plan`` 后结果落在
        ``holder["levels"]``（**未做校验的原始提交**，校验在 service 里）。
    """
    by_id = {str(q["id"]): q for q in candidates}
    page_map = {int(k): str(v or "") for k, v in (pages or {}).items() if str(v or "").strip()}
    holder: dict = {"levels": [], "submitted": False, "attempted": False, "last_error": ""}
    book_cache: dict[int, str] = {}

    def _book_pages() -> dict[int, str]:
        """整本书的 {页码: 文本}，第一次用到才读。"""
        if not book_cache and callable(book_page_loader):
            try:
                book_cache.update(book_page_loader() or {})
            except Exception:
                book_cache.clear()
        return book_cache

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

    @tools.register(
        description="按 id 取题目完整内容（题干/选项/tag/答案要点）；一次最多 50 道，超过用 offset 翻页"
    )
    def get_question_detail(
        question_ids: str = "", offset: int = 0, limit: int = MAX_DETAIL_BATCH
    ) -> str:
        """按 id 取题目完整内容（判断它是否真的考这个知识点时用）。

        **一次可以传多道**：把要看的 id 一起给它，比一道一道问快得多
        （每多问一轮就多一次模型往返）。一次最多 50 道，超过用 offset 翻页。

        Args:
            question_ids: 题目 id，多个用逗号 / 空格 / 换行分隔，也可以直接传 JSON 数组字符串。
                来自 list_chapter_questions / search_chapter_questions 的结果。
            offset: 从第几道开始返回（传的 id 超过 50 道时用它翻页，默认 0）
            limit: 本次最多返回几道（默认 50，最大 50）
        """
        raw_ids = _split_ids(question_ids)
        if not raw_ids:
            return (
                "question_ids 不能为空。把要看的题目 id 一起传进来，"
                "多个用逗号分隔，例如 `id1,id2,id3`。"
            )
        try:
            start = max(0, int(offset or 0))
        except (TypeError, ValueError):
            start = 0
        try:
            cap = max(1, min(int(limit or MAX_DETAIL_BATCH), MAX_DETAIL_BATCH))
        except (TypeError, ValueError):
            cap = MAX_DETAIL_BATCH

        chunk = raw_ids[start : start + cap]
        if not chunk:
            return f"offset={start} 已经超出你传的 {len(raw_ids)} 个 id 了。"

        blocks: list[str] = []
        missing: list[str] = []
        for qid in chunk:
            q = by_id.get(qid)
            if q is None:
                missing.append(qid)
                continue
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
            blocks.append("\n".join(parts))

        head = f"取回 {len(blocks)} / {len(raw_ids)} 道（offset={start}）"
        rest = len(raw_ids) - start - len(chunk)
        if rest > 0:
            head += f"，还有 {rest} 道：用 offset={start + len(chunk)} 继续"
        out = [head]
        if missing:
            out.append(
                f"这些 id 不在候选池里，已跳过：{', '.join(missing[:8])}"
                "（id 必须来自 list_chapter_questions / search_chapter_questions）"
            )
        out.extend(blocks)
        return "\n\n".join(out)

    @tools.register(description="列出本章原文有哪些页（页码 + 该页开头几个字）")
    def list_chapter_pages() -> str:
        """列出本章覆盖的页码，方便决定 read_chapter_page 读哪一页。"""
        if not page_map:
            return "本章没有可用的原文分页（只有题目本身可依据）。"
        lines = [f"本章原文共 {len(page_map)} 页："]
        for page_no, text in page_map.items():
            lines.append(f"- p{page_no}：{_preview(text, 40)}")
        return "\n".join(lines)

    @tools.register(description="按页码读本章某一页的原文全文")
    def read_chapter_page(page: int) -> str:
        """读本章某一页的原文（确认概念定义、公式、例题细节时用）。

        Args:
            page: 页码，来自 list_chapter_pages / search_chapter_text 的结果
        """
        try:
            page_no = int(page)
        except (TypeError, ValueError):
            return "page 必须是整数页码。"
        text = page_map.get(page_no)
        if text is None:
            if not page_map:
                return "本章没有可用的原文分页，请只依据知识点标签和题目本身判断。"
            span = f"{min(page_map)}~{max(page_map)}"
            return f"本章没有第 {page_no} 页（可用页码：{span}）。先用 list_chapter_pages 看看有哪些页。"
        body = text if len(text) <= PAGE_TEXT_LIMIT else text[:PAGE_TEXT_LIMIT] + "…（本页过长，已截断）"
        return f"【第 {page_no} 页】\n{body}"

    @tools.register(description="在本章原文里检索概念/公式，返回命中页码与上下文片段")
    def search_chapter_text(query: str) -> str:
        """在本章原文里检索（确认某个概念是不是本章内容、怎么表述）。

        返回会带页码，可以直接 read_chapter_page 读整页。

        Args:
            query: 关键词，例如「循环队列」「虚拟语气」
        """
        q = _plain(query)
        if not q:
            return "query 不能为空。"
        if not page_map:
            return "本章没有可用的原文，请只依据知识点标签和题目本身判断。"
        tokens = [t for t in _TOKEN_SPLIT.split(q) if len(t) > 1]
        hits: list[str] = []
        seen_pages: set[int] = set()
        for page_no, text in page_map.items():
            hay = text.lower()
            pos = hay.find(q.lower())
            if pos < 0:
                for tok in tokens:
                    pos = hay.find(tok.lower())
                    if pos >= 0:
                        break
            if pos < 0:
                continue
            seen_pages.add(page_no)
            start = max(0, pos - SNIPPET_CHARS // 3)
            snippet = _plain(text[start : start + SNIPPET_CHARS])
            hits.append(f"【第 {page_no} 页】\n{snippet}")
            if len(hits) >= MAX_SNIPPETS:
                break
        if not hits:
            return f"本章原文里没找到「{q}」。可以换更短的关键词、用 list_chapter_pages 逐页看，或用 search_book 到全书找。"
        head = f"命中「{q}」共 {len(seen_pages)} 页（最多返回 {MAX_SNIPPETS} 段，要看全文用 read_chapter_page）："
        return "\n\n".join([head, *hits])

    @tools.register(description="在整本书里检索（跨章确认概念、找前置知识时用），返回页码与片段")
    def search_book(query: str) -> str:
        """在整本书的原文里检索（本章之外的概念、前置知识）。

        Args:
            query: 关键词，例如「极限的定义」「虚拟语气」
        """
        q = _plain(query)
        if not q:
            return "query 不能为空。"
        book = _book_pages()
        if not book:
            return "这本书没有可用的原文分页，请只依据本章原文与题目本身判断。"
        tokens = [t for t in _TOKEN_SPLIT.split(q) if len(t) > 1]
        hits: list[str] = []
        for page_no, text in book.items():
            hay = text.lower()
            pos = hay.find(q.lower())
            if pos < 0:
                for tok in tokens:
                    pos = hay.find(tok.lower())
                    if pos >= 0:
                        break
            if pos < 0:
                continue
            start = max(0, pos - SNIPPET_CHARS // 3)
            snippet = _plain(text[start : start + SNIPPET_CHARS])
            where = "（本章）" if page_no in page_map else ""
            hits.append(f"【第 {page_no} 页】{where}\n{snippet}")
            if len(hits) >= MAX_SNIPPETS:
                break
        if not hits:
            return f"全书没找到「{q}」。可以换更短的关键词。"
        return "\n\n".join(
            [f"全书命中「{q}」（最多返回 {MAX_SNIPPETS} 段，要看全文用 read_book_page）：", *hits]
        )

    @tools.register(description="按页码读整本书任意一页的原文全文（含本章之外的页）")
    def read_book_page(page: int) -> str:
        """读整本书里某一页的原文（本章之外的页也能读）。

        Args:
            page: 页码，来自 search_book 的结果
        """
        try:
            page_no = int(page)
        except (TypeError, ValueError):
            return "page 必须是整数页码。"
        book = _book_pages()
        text = book.get(page_no)
        if text is None:
            text = page_map.get(page_no)
        if text is None:
            if not book:
                return "这本书没有可用的原文分页。"
            span = f"{min(book)}~{max(book)}"
            return f"这本书没有第 {page_no} 页（可用页码：{span}）。"
        body = text if len(text) <= PAGE_TEXT_LIMIT else text[:PAGE_TEXT_LIMIT] + "…（本页过长，已截断）"
        where = "本章" if page_no in page_map else "本章之外"
        return f"【第 {page_no} 页】（{where}）\n{body}"

    @tools.register(
        description="这一章题目不够、或某个知识点在候选池里没有题时，让出题 Agent 按页码现场出几道（出完自动加进候选池）"
    )
    async def generate_chapter_questions(pages: list = None, per_page: int = 2) -> str:
        """让出题 Agent 读原文现场出题，出完再回到编排。

        Args:
            pages: 要出题的页码数组（来自 list_chapter_pages / search_chapter_text）；
                不传就整章每页都出
            per_page: 每页出几道，默认 2，最多 5
        """
        if not callable(generate_questions):
            return "现在不能现场出题，请只从现有候选池里挑题。"
        try:
            per_page_i = max(1, min(int(per_page or 2), 5))
        except (TypeError, ValueError):
            per_page_i = 2
        page_list: list[int] = []
        if isinstance(pages, (int, str)):
            pages = [pages]
        for item in pages or []:
            try:
                page_list.append(int(item))
            except (TypeError, ValueError):
                continue

        result = await generate_questions(page_list or None, per_page_i)
        if result.get("error"):
            return f"出题失败：{result['error']}。请先用现有候选池编排。"

        # 出完题：重新拉一次候选池（新题要能被 list/search/detail/submit 看见）
        nonlocal candidates, by_id
        if callable(reload_candidates):
            fresh = reload_candidates() or []
            if fresh:
                candidates = fresh
                by_id = {str(q["id"]): q for q in candidates}

        created = int(result.get("created") or 0)
        reused = int(result.get("reused") or 0)
        head = f"出题完成：新增 {created} 道"
        if reused:
            head += f"（另有 {reused} 道与题库重复，已复用）"
        return (
            f"{head}，候选池现在共 {len(candidates)} 道。"
            "用 search_chapter_questions / list_chapter_questions 看看新题，再决定要不要用。"
        )

    @tools.register(
        description=(
            f"提交关卡编排（结构化输出，仅调用一次）；每关 question_ids 要 {per_level_min}~{per_level_max} 道"
        )
    )
    def submit_study_plan(levels: list) -> str:
        """提交关卡编排结果。

        Args:
            levels: 关卡列表，每项含：
                title: 知识点名（短标签，2~10 字，不要章标题）
                points: 3~5 条「你必须掌握的关键点」，每条不超过 24 字，
                    写定义 / 判据 / 易错点，不许复述题干
                details: 与 points **一一对应**的详细说明数组，每条 1~3 句（≤120 字），
                    讲清「为什么 / 怎么用 / 容易错在哪」；关键 1~2 个词用 **粗体** 标出
                    （前端会标橙），公式用 $...$ 写
                tip: 一句话提示（不超过 30 字）
                doubts: 2~4 个疑惑插入点，每项是对象：
                    label: 概念名（不超过 12 字，写概念不写问句）
                    why: 学生一般卡在哪（不超过 20 字，可省略）
                question_ids: 本关要做的题目 id 数组，题数按档位要求，只能来自候选池
                subpoints: 可选的小点数组，每项 {title, detail, question_ids}；
                    每个 question_id 只挂一个小点，所有题目都要分配到小点
        """
        # 记一笔「调用过」：区分「模型压根没调这个工具」和「调了但内容不合格」，
        # 两种情况的提醒话术完全不同（见 services/study_plan.py 的 _REMIND_SUBMIT）
        holder["attempted"] = True

        def _reject(message: str) -> str:
            holder["last_error"] = message
            return message

        # 有些模型会把整个数组当 JSON 字符串传过来，兜一下
        if isinstance(levels, str):
            try:
                levels = json.loads(levels)
            except (TypeError, ValueError):
                return _reject("levels 需要是数组，不是字符串。")
        if not isinstance(levels, list) or not levels:
            return _reject(
                "levels 必须是非空数组，每项含 title / points / tip / question_ids。"
            )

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
            # 小点：每关再拆细，题目挂到具体小点；模型不写时后端会从 points 推导。
            level_ids = set(ids)
            raw_subpoints = raw.get("subpoints")
            if isinstance(raw_subpoints, str):
                try:
                    raw_subpoints = json.loads(raw_subpoints)
                except (TypeError, ValueError):
                    raw_subpoints = []
            if not isinstance(raw_subpoints, list):
                raw_subpoints = []
            subpoints: list[dict] = []
            for raw_sp in raw_subpoints:
                if not isinstance(raw_sp, dict):
                    continue
                stitle = _plain(str(raw_sp.get("title") or ""))
                if not stitle:
                    continue
                sp_raw_ids = raw_sp.get("question_ids")
                if isinstance(sp_raw_ids, str):
                    sp_raw_ids = _TOKEN_SPLIT.split(sp_raw_ids)
                if not isinstance(sp_raw_ids, list):
                    sp_raw_ids = []
                sp_ids: list[str] = []
                for item in sp_raw_ids:
                    qid = _plain(str(item or ""))
                    if not qid or qid not in by_id:
                        continue
                    if qid not in level_ids:
                        if qid in used:
                            continue
                        used.add(qid)
                        ids.append(qid)
                        level_ids.add(qid)
                    if qid not in sp_ids:
                        sp_ids.append(qid)
                subpoints.append({
                    "title": stitle[:80],
                    "detail": _plain(str(raw_sp.get("detail") or ""))[:400],
                    "question_ids": sp_ids,
                })
            if not ids:
                continue

            points = raw.get("points")
            if isinstance(points, str):
                points = [points]
            if not isinstance(points, list):
                points = []
            points = [_plain(str(p or "")) for p in points if _plain(str(p or ""))]
            points = points[:6]
            details = raw.get("details")
            if isinstance(details, str):
                details = [details]
            if not isinstance(details, list):
                details = []
            details = [_plain(str(d or ""))[:400] for d in details[: len(points)]]
            details += [""] * (len(points) - len(details))
            doubts = raw.get("doubts")
            if isinstance(doubts, str):
                doubts = [doubts]
            if not isinstance(doubts, list):
                doubts = []
            if not title or not ids:
                continue
            entry = {
                "title": title[:40],
                "points": points,
                "tip": _plain(str(raw.get("tip") or ""))[:60],
                "doubts": doubts,
                "question_ids": ids,
                "subpoints": subpoints,
            }
            if any(details):
                entry["details"] = details
            cleaned.append(entry)

        if not cleaned:
            return _reject(
                "没有可用的关卡：每关都必须有 title 和至少 1 个来自候选池的 question_ids。"
                "请先用 list_chapter_questions / search_chapter_questions 拿到真实 id 再提交。"
            )

        holder["levels"] = cleaned
        holder["submitted"] = True
        holder["last_error"] = ""
        thin = [lv["title"] for lv in cleaned if len(lv["question_ids"]) < per_level_min]
        msg = f"已收到 {len(cleaned)} 关，共 {sum(len(lv['question_ids']) for lv in cleaned)} 道题（候选 {len(candidates)} 道）。"
        if thin:
            msg += (
                f"\n这些关题数不足 {per_level_min} 道：{'、'.join(thin[:5])}"
                "——除非候选池里真的没有更合适的题，否则请补到要求区间再提交一次。"
            )
        if missing:
            msg += f"\n这些 id 不在候选池里，已忽略：{', '.join(missing[:8])}"
        unused = len(candidates) - len(used)
        if unused > 0:
            msg += f"\n还有 {unused} 道题没被用上（不必全部用上）。"
        return msg

    return tools, holder


__all__ = ["build_study_plan_tools", "PAGE_SIZE"]
