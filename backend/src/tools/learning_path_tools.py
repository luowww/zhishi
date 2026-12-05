"""学习路径 Agent 的工具：检索当前文档 + 结构化提交学习路径。

工具隔离：每个文档实例化自己的 Tools（闭包绑定 document_id）。
"""

from __future__ import annotations

import json
import re
import uuid

from tina import Tools

_CHAPTER_PREFIX = re.compile(
    r"^第\s*[一二三四五六七八九十百零两\d]+\s*[章节单元篇部分讲点]\s*[、:：.．\-—]?\s*"
)
_KP_SPLIT = re.compile(r"[、，,；;|/／]+")
_KP_NOISE = re.compile(
    r"(p\.?\s*\d+|第\s*\d+\s*页|\d+\s*题|选择题|判断题|填空题|问答题|简答题|论述题|材料分析题|题型|本部分|本章|本节|本讲)"
)


def _expand_key_point(raw: str) -> list[str]:
    """把一个要点串按分隔符 / 括号里的并列概念拆成候选标签。"""
    s = (raw or "").strip()
    if not s:
        return []
    # 把括号替换成分隔符，让括号里的并列概念也能拆出来
    normalized = re.sub(r"[（(]([^（()）]*)[）)]", lambda m: "、" + m.group(1) + "、", s)
    return [part.strip() for part in _KP_SPLIT.split(normalized) if part.strip()]


# ---------------------------------------------------------------- 目录页识别

#: 目录行里「第N章 / 第N讲」这类章节标题
_CHAPTER_LINE = re.compile(r"第\s*[0-9一二三四五六七八九十百零两]+\s*[章讲节]")
#: 目录行的点线 + 页码：「第1章 函数极限.... 7」
#: 必须带 ``re.M``：整页文本要按行匹配，否则 ``$`` 只认整个字符串的末尾。
_DOT_LEADER = re.compile(r"[.．·…]{3,}\s*(\d{1,4})\s*$", re.M)


def toc_score(text: str) -> int:
    """给一页打「像不像目录页」的分。

    = 章节标题行数 + 点线行数。目录页两者都多，正文页基本为 0。
    """
    if not text:
        return 0
    chapter_lines = 0
    dotted = 0
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if _CHAPTER_LINE.search(line):
            chapter_lines += 1
        if _DOT_LEADER.search(line):
            dotted += 1
    return chapter_lines + dotted


def printed_page_span(pages: list[tuple[int, str]]) -> int:
    """目录点线行里出现的**最大印刷页码**（没有点线行就是 0）。

    用来识别「摘录」：PDF 只有 12 页，但目录点线写着「第9章 .... 125」，
    说明这是整本书的节选，印刷页码跟 PDF 页码对不上，页码只能留空。
    """
    biggest = 0
    for _num, text in pages or []:
        for match in _DOT_LEADER.finditer(text or ""):
            try:
                biggest = max(biggest, int(match.group(1)))
            except (TypeError, ValueError):
                continue
    return biggest


def pick_front_pages(
    pages: list[tuple[int, str]], *, limit: int = 8, toc_threshold: int = 3
) -> list[int]:
    """挑要喂给模型的页：**目录区** + 最前面两页（封面/前言），而不是死磕前 8 页。

    为什么：完整教材的目录常在 3~15 页，前面还可能有封面、版权、序言；固定
    ``[:8]`` 很容易把目录尾部（甚至整个目录）切掉，模型就只能列出前几章。
    实测一本 476 页的刷题本，目录横跨多页，前 8 页只覆盖到第 10 章。
    """
    ordered = [(int(no), txt or "") for no, txt in (pages or [])]
    if not ordered:
        return []
    ordered.sort(key=lambda item: item[0])

    scores = {no: toc_score(txt) for no, txt in ordered}
    best_no, best_score = max(scores.items(), key=lambda kv: kv[1])

    chosen: set[int] = set()
    toc_range: list[int] = []
    if best_score >= toc_threshold:
        # 目录可能连续好几页：把最高分那页和左右各一页都要上
        toc_range = [n for n in (best_no - 1, best_no, best_no + 1) if n in scores]
        chosen.update(toc_range)
    # 封面/前言：最前面两页
    chosen.update(no for no, _ in ordered[:2])
    # 还不够就按目录区往后顺延（目录往往连着好几页）
    cursor = (max(toc_range) + 1) if toc_range else 1
    while len(chosen) < limit and cursor in scores:
        chosen.add(cursor)
        cursor += 1
    # 还不够就从头补
    for no, _ in ordered:
        if len(chosen) >= limit:
            break
        chosen.add(no)

    picked = sorted(chosen)
    if len(picked) > limit:
        # 超了就优先留目录区，其次留封面
        keep = [n for n in picked if n in toc_range][:limit]
        for n in picked:
            if len(keep) >= limit:
                break
            if n not in keep:
                keep.append(n)
        picked = sorted(keep)
    return picked


def clean_key_points(points) -> list[str]:
    """把模型输出的要点整理成短标签：拆并列、去章号、去页码/题型等噪声。

    兼容模型偶尔返回单个字符串 / 非列表的情况。
    """
    if isinstance(points, (str, int, float)):
        points = [points]
    if not isinstance(points, list):
        points = [points] if points else []

    result: list[str] = []
    seen: set[str] = set()
    for raw in points:
        if isinstance(raw, (int, float)):
            raw = str(raw)
        if not isinstance(raw, str):
            continue
        for token in _expand_key_point(raw):
            token = token.strip(" 　·:：.。、,，;；-—_【】[]()（）")
            token = _CHAPTER_PREFIX.sub("", token).strip()
            if not token or len(token) > 24:
                continue
            if _KP_NOISE.search(token):
                continue
            if token in seen:
                continue
            seen.add(token)
            result.append(token)
    return result[:8]


#: 模型给章节标题时用过的各种键名（不同模型/不同轮次会变）
_TITLE_KEYS = (
    "title",
    "chapter_title",
    "chapterTitle",
    "chapter",
    "name",
    "label",
    "heading",
    "zh",
    "raw",
    "章节",
    "标题",
)


def norm_title(title) -> str:
    """兼容 LLM 各种 title 输出形态。

    实测（2026-12-04 平板）：模型把标题放在 ``chapter_title`` 里，``title`` 缺省，
    结果目录生成成功但**每章标题都是空串** —— 知识库目录直接不可读。这里把常见
    键名都试一遍，再退化到「任意非空字符串值」。
    """
    if isinstance(title, str):
        return title.strip()
    if isinstance(title, dict):
        for key in _TITLE_KEYS:
            v = title.get(key)
            if isinstance(v, str) and v.strip():
                return v.strip()
        for v in title.values():
            if isinstance(v, str) and v.strip():
                return v.strip()
    return ""


def norm_chapters(chapters) -> list[dict]:
    """兼容 LLM 各种 chapters 输出形态，递归提取实际章节数组。"""
    if chapters is None:
        return []

    if isinstance(chapters, str):
        try:
            chapters = json.loads(chapters)
        except Exception:
            return []

    if isinstance(chapters, list):
        items = chapters
    elif isinstance(chapters, dict):
        for key in ("chapters", "items", "list", "data"):
            v = chapters.get(key)
            if isinstance(v, list):
                items = v
                break
        else:
            if "title" in chapters or "order" in chapters:
                items = [chapters]
            else:
                return []
    else:
        return []

    result: list[dict] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        title = norm_title(
            item.get("title")
            or item.get("chapter_title")
            or item.get("chapterTitle")
            or item.get("chapter")
            or item.get("name")
            or item.get("章节")
            or item.get("标题")
            or ""
        )
        order = item.get("order")
        try:
            order = int(order)
        except (TypeError, ValueError):
            order = len(result) + 1
        kp = item.get("key_points") or item.get("points") or item.get("keywords") or []
        if isinstance(kp, dict):
            kp = kp.get("items") or kp.get("list") or []
        if not isinstance(kp, list):
            kp = [kp]
        kp = clean_key_points(kp)
        cid = str(item.get("id") or "").strip()
        row = {"title": title, "order": order, "key_points": kp}
        if cid:
            row["id"] = cid
        # 页码：模型给的（已由 sanitize_chapter_pages 校验过），没有就不写
        for key in ("start_page", "end_page"):
            page = _as_page(item.get(key))
            if page is not None:
                row[key] = page
        result.append(row)
    return result


def _as_page(value) -> int | None:
    """把模型给的页码转成正整数；转不了就 None（宁可没有，也不瞎填）。"""
    if isinstance(value, bool):
        return None
    try:
        page = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return page if page > 0 else None


def sanitize_chapter_pages(path: dict, total_pages: int) -> list[str]:
    """校验目录里的章节页码，不合规的**直接丢掉**（返回被丢掉的章节名）。

    「页码不许猜」不能只写在 prompt 里——模型照样会编。这里用硬规则兜底：
    越界 / 不递增 / 重叠 / 单章跨度离谱，一律把该章的 start_page/end_page 删掉，
    让它退回「按题目溯源 + 相邻章节夹」的推断路径。

    没页码的章节不参与校验（老目录 / 模型留空的都算正常）。
    """
    chapters = [c for c in (path or {}).get("chapters") or [] if isinstance(c, dict)]
    if not chapters:
        return []
    dropped: list[str] = []
    limit = max(1, int(total_pages or 0))
    max_span = max(1, limit // 2)
    prev_end = 0
    for ch in chapters:
        start = _as_page(ch.get("start_page"))
        end = _as_page(ch.get("end_page"))
        if start is None and end is None:
            continue
        bad = False
        if start is None or end is None:
            bad = True
        elif start < 1 or end < 1 or start > limit or end > limit:
            bad = True  # ① 越界
        elif start > end:
            bad = True
        elif start <= prev_end:
            bad = True  # ②③ 不递增 / 和上一章重叠
        elif end - start + 1 > max_span:
            bad = True  # ④ 跨度离谱（一章吃掉半本书）
        if bad:
            ch.pop("start_page", None)
            ch.pop("end_page", None)
            dropped.append(str(ch.get("title") or ""))
            continue
        prev_end = end
    return dropped


def fill_chapter_pages(document_id: str, path: dict) -> int:
    """模型没给页码的章，用章节标题在分页文本里字面匹配算出来。

    为什么不让模型查：prompt 里让它用 ``search_document_pages`` 定位页码，
    但"查不到就留空"是安全选项 —— 实测 50 份目录 **0 章有页码**，它每次都选留空。
    而这件事本身是确定的（章节标题会出现在正文该章的页眉/首段），交给代码更靠谱。

    返回补了多少章。算不出来的章保持原样（宁可没有，也不瞎填）。

    算法：
    1. 整页文本和章节标题都过 ``title_key`` 归一化（去空格标点），再互相包含匹配
    2. **先识别目录页**：一页里命中 ≥3 个不同章节标题的，那是目录/索引页，不当正文起点
    3. 每章 ``start_page`` = 正文里第一次出现的页码
    4. ``end_page`` = 下一个能定位到的章的 ``start_page`` - 1；最后一章到全书末页
    5. 已经带了 start_page + end_page 的章不覆盖（模型给了就用模型的）
    """
    chapters = [c for c in (path or {}).get("chapters") or [] if isinstance(c, dict)]
    if not chapters:
        return 0
    try:
        from ..core.storage import storage

        pages: list[tuple[int, str]] = []
        for num, page_path in storage.list_pages(document_id):
            try:
                pages.append((int(num), page_path.read_text(encoding="utf-8")))
            except OSError:
                continue
    except Exception:  # 读盘失败就不补，别让抽取流程挂掉
        return 0
    if not pages:
        return 0
    pages.sort(key=lambda item: item[0])
    total = pages[-1][0]

    keys = [_match_key(ch.get("title") or "") for ch in chapters]

    # ① 先算每页命中了哪几章 —— 用来识别目录页
    hits_by_page: dict[int, set[int]] = {}
    for page_no, text in pages:
        flat = title_key(text)
        for idx, key in enumerate(keys):
            needle = key[:_MATCH_PREFIX]
            if needle and needle in flat:
                hits_by_page.setdefault(page_no, set()).add(idx)
    # 目录页两种认法：
    # 1) 一页命中 ≥3 章（章多的书）；
    # 2) 一页里有 ≥3 行「……页码」点线（章少时也能认出来 —— 曾经因为只认第 1 种，
    #    2 章的书把目录页当成正文起点，start_page=1、span 撑满全书，最后被
    #    sanitize_chapter_pages 整条丢掉，用户看到的就是「页码全空」）。
    toc_pages = {
        no
        for no, idxs in hits_by_page.items()
        if len(idxs) >= 3
    } | {
        no
        for no, text in pages
        if len(_DOT_LEADER.findall(text or "")) >= 3
    }

    # ② 每章取正文里第一次出现的页
    starts: dict[int, int] = {}
    for idx, key in enumerate(keys):
        needle = key[:_MATCH_PREFIX]
        if not needle:
            continue
        for page_no, text in pages:
            if page_no in toc_pages:
                continue
            if needle in title_key(text):
                starts[idx] = page_no
                break

    # ③ 回填（不覆盖模型给的）
    filled = 0
    for idx, ch in enumerate(chapters):
        if _as_page(ch.get("start_page")) and _as_page(ch.get("end_page")):
            continue
        start = starts.get(idx)
        if start is None:
            continue
        end = total
        for j in range(idx + 1, len(chapters)):
            nxt = starts.get(j) or _as_page(chapters[j].get("start_page"))
            if nxt and nxt > start:
                end = nxt - 1
                break
        if end < start:
            continue
        ch["start_page"] = start
        ch["end_page"] = end
        filled += 1
    return filled


def title_key(title: str) -> str:
    """章节标题的归一化 key，用来跨版本认同一章。

    模型两次提取时标题常只差标点或空格（"第0讲 零基础课：线性代数入门" vs
    "第0讲 零基础课 线性代数入门"）。以前这里精确比字符串，一旦对不上就生成新
    chapter_id，老题全挂在旧 id 上变成孤儿 —— 表现为「这一章还没有题目」。
    """
    text = re.sub(r"[\s\u3000]+", "", str(title or ""))
    # 连 markdown 标记一起去掉：分页正文是 "# 第1章 …" / "## 第一篇 … ## 零基础"，
    # 不剥 '#' 的话「第一篇高等数学零基础」会被 '##' 隔开，字面匹配永远落空。
    return re.sub(r"[：:·・,，、;；.。\-—_()（）\[\]【】#*_>~|]+", "", text)


# 旧名保留：模块内还有引用
_title_key = title_key


def _match_key(title: str) -> str:
    """用于「标题 → 正文页」字面匹配的 key。

    在 :func:`title_key` 基础上**去掉括号里的限定语**：模型给的章节标题常带
    「（基础篇）」「（第一册）」这类后缀，而正文页眉只写半个标题，不去掉就永远
    匹配不上（实测：`第1章 函数极限与连续（基础篇）` 在正文里只出现
    `第1章 函数极限与连续`）。
    """
    text = re.sub(r"[（(][^（()）]*[）)]", "", str(title or ""))
    return title_key(text)


# 匹配用前缀长度：太短易误命中，太长又会被标题细节差异卡住
_MATCH_PREFIX = 12


def ensure_chapter_ids(path: dict | None, previous: dict | None = None) -> bool:
    """给目录章节补上稳定 id，并尽量继承上一版的 learned。返回是否改过 path。"""
    if not isinstance(path, dict):
        return False
    chapters = path.get("chapters")
    if not isinstance(chapters, list):
        return False
    prev_by_title: dict[str, str] = {}
    prev_learned_by_id: dict[str, bool] = {}
    prev_learned_by_title: dict[str, bool] = {}
    for ch in (previous or {}).get("chapters") or []:
        if not isinstance(ch, dict):
            continue
        cid = str(ch.get("id") or "").strip()
        title = str(ch.get("title") or "").strip()
        if cid and title:
            prev_by_title[_title_key(title)] = cid
        learned = bool(ch.get("learned"))
        if cid:
            prev_learned_by_id[cid] = learned
        if title:
            prev_learned_by_title[_title_key(title)] = learned
    changed = False
    for ch in chapters:
        if not isinstance(ch, dict):
            continue
        cid = str(ch.get("id") or "").strip()
        title = str(ch.get("title") or "").strip()
        prev_id = prev_by_title.get(_title_key(title)) if title else None
        if prev_id:
            # 旧目录里有同一章：id 以旧为准。模型这次编的新 id 会让这一章的老题、
            # 老计划、老作答全部对不上，所以哪怕它给了 id 也换回旧的。
            if cid != prev_id:
                ch["id"] = prev_id
                changed = True
            cid = prev_id
        elif cid:
            if ch.get("id") != cid:
                ch["id"] = cid
                changed = True
        else:
            ch["id"] = uuid.uuid4().hex[:8]
            cid = ch["id"]
            changed = True
        if "learned" not in ch:
            inherited = prev_learned_by_id.get(cid)
            if inherited is None and title:
                inherited = prev_learned_by_title.get(_title_key(title))
            if inherited is not None:
                ch["learned"] = inherited
                changed = True
            else:
                ch["learned"] = False
                changed = True
    return changed


def resolve_chapter_id(learning_path: dict | None, chapter_id: str) -> str:
    """把模型填的 chapter_id（或误填的章标题）收成目录里的 id。"""
    raw = str(chapter_id or "").strip().strip('"').strip("'")
    if not raw:
        return ""
    chapters = (learning_path or {}).get("chapters") or []
    ids = []
    for ch in chapters:
        if not isinstance(ch, dict):
            continue
        cid = str(ch.get("id") or "").strip()
        if cid:
            ids.append((cid, str(ch.get("title") or "").strip()))
    for cid, _title in ids:
        if raw == cid:
            return cid
    for cid, title in ids:
        if raw and title and (raw == title or raw in title or title in raw):
            return cid
    return ""


_path_store: dict[str, dict] = {}


def store_path(document_id: str, path: dict) -> None:
    _path_store[document_id] = path


def get_generated_path(document_id: str) -> dict | None:
    return _path_store.get(document_id)


#: 工具组名。tina 会给工具名加 ``<组名>_`` 前缀（见 tina/agent/core/tools.py:
#: ``logic_name = f"{self.instance_name}_{original_name}"``），模型实际看到的是
#: ``learning_path_search_document_pages`` —— **提示词里必须写全名**，否则模型
#: 会去调一个不存在的工具，然后退回 chroma 语义检索（那个不带页码）。
TOOL_GROUP = "learning_path"
SEARCH_TOOL_NAME = f"{TOOL_GROUP}_search_document_pages"
SUBMIT_TOOL_NAME = f"{TOOL_GROUP}_submit_learning_path"


def build_learning_path_tools(document_id: str):
    """构建学习路径 Agent 的工具集（工具隔离）。

    除了 ChromaStore 的语义检索，另外给一个**字面匹配 + 带页码**的
    ``search_document_pages``：目录里的章节名是页眉/标题的字面重复，
    向量检索反而容易命中同主题的其它页，而按字面扫分页文件既准又快。
    """
    from ..services.rag import chroma_store

    tools = Tools(name=TOOL_GROUP)
    tools += chroma_store.get_tools()

    @tools.register(
        description="按关键词在全书分页正文里搜，返回命中的页码和该页片段（找章节起始页用这个）"
    )
    def search_document_pages(query: str, limit: int = 5) -> str:
        """在全书每一页的正文里做字面匹配，返回命中的页码。

        Args:
            query: 要搜的词，通常是章节标题，例如「第1讲 行列式」「矩阵的秩」
            limit: 最多返回几页（默认 5，最大 10）
        """
        from ..core.storage import storage

        q = (query or "").strip()
        if not q:
            return "query 不能为空。"
        try:
            cap = max(1, min(int(limit or 5), 10))
        except (TypeError, ValueError):
            cap = 5

        # 去掉章号后的关键词也要能命中（页眉常写成「第 1 讲 行列式」，中间带空格）
        tokens = [t for t in re.split(r"[\s　]+", q) if len(t) >= 2]
        needles = {q, title_key(q), q.replace(" ", "")}
        needles.discard("")

        hits: list[str] = []
        try:
            pages = list(storage.list_pages(document_id))
        except Exception as exc:  # 读盘失败不该让 Agent 崩
            return f"读取分页失败：{exc}"
        for num, page_path in pages:
            try:
                text = page_path.read_text(encoding="utf-8")
            except OSError:
                continue
            flat = text.replace(" ", "").replace("　", "")
            matched = any(n and (n in text or n in flat) for n in needles)
            if not matched and tokens:
                matched = all(t in text or t in flat for t in tokens)
            if not matched:
                continue
            snippet = " ".join(text.split())[:300]
            hits.append(f"## 第 {num} 页\n{snippet}")
            if len(hits) >= cap:
                break

        if not hits:
            return (
                f"全书没找到「{q}」。换个更短的关键词再试（比如只搜「行列式」）；"
                "实在找不到就把 start_page / end_page 留空，不要猜。"
            )
        return "\n\n".join(hits)

    @tools.register(description="提交文档的学习路径（结构化输出，仅调用一次）")
    async def submit_learning_path(title, chapters) -> str:
        """提交文档学习路径。
        Args:
            title: 文档标题
            chapters: 章节列表。每项是一个对象，含：
                title: 章节名
                order: 序号（从 1 开始）
                key_points: 该章 3~6 个核心知识标签（短标签，每项 2~10 个字的
                    名词/名词短语；不要句子、不要页码、不要题型、不要照抄章标题）
                start_page: 该章在正文里的起始页码（用 search_document_pages 查到的）
                end_page: 该章结束页码（一般是下一章 start_page - 1；最后一章到全书末页）
        """
        path = {"title": norm_title(title), "chapters": norm_chapters(chapters)}
        ensure_chapter_ids(path)
        store_path(document_id, path)
        return "已保存"

    return tools
