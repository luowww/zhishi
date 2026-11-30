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


def norm_title(title) -> str:
    """兼容 LLM 各种 title 输出形态。"""
    if isinstance(title, str):
        return title
    if isinstance(title, dict):
        for key in ("title", "zh", "raw", "name"):
            v = title.get(key)
            if isinstance(v, str) and v:
                return v
        for v in title.values():
            if isinstance(v, str) and v:
                return v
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
        title = norm_title(item.get("title") or item.get("name") or "")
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


def title_key(title: str) -> str:
    """章节标题的归一化 key，用来跨版本认同一章。

    模型两次提取时标题常只差标点或空格（"第0讲 零基础课：线性代数入门" vs
    "第0讲 零基础课 线性代数入门"）。以前这里精确比字符串，一旦对不上就生成新
    chapter_id，老题全挂在旧 id 上变成孤儿 —— 表现为「这一章还没有题目」。
    """
    text = re.sub(r"[\s\u3000]+", "", str(title or ""))
    return re.sub(r"[：:·・,，、;；.。\-—_()（）\[\]【】]+", "", text)


# 旧名保留：模块内还有引用
_title_key = title_key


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


def build_learning_path_tools(document_id: str):
    """构建学习路径 Agent 的工具集（工具隔离）。

    除了 ChromaStore 的语义检索，另外给一个**字面匹配 + 带页码**的
    ``search_document_pages``：目录里的章节名是页眉/标题的字面重复，
    向量检索反而容易命中同主题的其它页，而按字面扫分页文件既准又快。
    """
    from ..services.rag import chroma_store

    tools = Tools(name="learning_path")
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
