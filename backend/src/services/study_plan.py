"""关卡式学习刷题：把一章的知识点与题目编排成「知识点 → 题目」的关卡。

编排走两条路，**优先让 Agent 选题**：

1. **Agent 编排**（``_agent_levels``，主路径）：给模型一组检索工具
   （``tools/study_plan_tools.py``：翻页看候选题、按知识点搜题、按 id 看详情、
   检索本章原文、结构化提交），由它决定「哪个知识点配哪几道题、每关几道」。
   知识点标签来自 learning_path Agent 提取的章节 key_points。
2. **规则版兜底**（``build_levels``）：Agent 不可用/超时/提交不合法时，
   按 tag 把题目分桶到知识点下——注意这条路的题量完全不受控（一个知识点可能
   吞掉上百题），只用来保证「有东西可做」，不是正常路径。

不管走哪条路，``normalize_agent_levels`` / ``build_levels`` 之后都要过一遍
「题目 id 必须真实存在、跨关不重复、每关有上限」（``MAX_QUESTIONS_PER_LEVEL``）。
题目不够时复用出题 Agent 补几道（``_try_generate_questions``）。

判题/重排规则（见 reschedule_after_wrong + StudyPlanService.answer）：
- 答对：出队、记进 cleared；
- 答错（含 partial）：随机插回「当前位置之后」的位置，至少隔开 1 题，队列只有 1 题就留在队首；
- 队列空 = 本关通过，current_level + 1，等用户再点「我记住了」；
- 全部通关 → progress.status = completed。

判题本身完全复用 services/quiz.py（quiz_service.submit_answer），不重写。

配套的三块数据（都在本文件里）：
- **建计划幂等**（create_or_get_plan）：同 (文档, 章节) 已有未通关的计划就复用，
  用户连点「学习这一章」不会生成两份；
- **卡住记录**（StudyPlanStuck 表）：`我卡住了` 的四种原因 + `我不会`（answer 时
  status=unknown 自动记 reason=unknown）——两者在数据层是同一件事；
- **答疑记录**（progress.doubts_json）：`我有疑惑`（ask_doubt，模型现答）与
  Tina 回写（record_doubt，答完存回来）共用 `_append_doubt`，同一概念最多 5 轮。
计划还会挂一条专属 Tina 会话（chapter_study_plans.chat_session_id），
学习页右侧直接用它，左侧是关卡。编排完成后会往这条会话里写一条
``payload.type == "study_plan"`` 的结构化消息（见 ``_sync_plan_message``），
所以「过去生成的编排」在 Tina 里翻得到；同一份计划重复编排只更新那一条，不追加。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import random
import re
import threading
import time
from collections import OrderedDict
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Optional

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..core.database import SessionLocal
from ..core.errors import AppError, NotFoundError
from ..models import (
    ChapterStudyPlan,
    ChapterStudyPlanAttempt,
    ChapterStudyPlanProgress,
    ChatMessage,
    ChatSession,
    Document,
    DocumentLearningPath,
    GlobalQuestion,
    QuestionMaterial,
    QuestionProvenance,
    QuizAnswer,
    QuizSession,
    QuizSessionQuestion,
)
from ..models.study_plan import StudyPlanStuck
from ..tools.learning_path_tools import clean_key_points, resolve_chapter_id, title_key
from ..utils import absolutize_image_refs, document_image_base, parse_tags
from .quiz import quiz_service

logger = logging.getLogger(__name__)

# F10 question.presented 去重：同一 (plan_id, question_id) 只发一次，避免
# remembered/reset_level/answer 重复调用同一题时刷屏（N-5）。
_plan_presented_lock = threading.Lock()
_plan_presented_seen: "OrderedDict[tuple[str, str], None]" = OrderedDict()
_PLAN_PRESENTED_MAX = 4096

# 关卡数**不设硬上限**：切几关由 Agent 按这一章的知识点密度自己定。
# 以前这里写死 6，超过就截断 —— 等于人为规定「一章最多 6 个知识点」，
# 内容多的章节被迫合并、内容少的硬凑。现在只留一个安全阀（防止模型输出
# 失控导致 plan_json 过大），实际等于不限制。
MAX_LEVELS = 99
# 一关最多几道题：**只做兜底校验**，正常由 Agent 自己按知识点挑
MAX_QUESTIONS_PER_LEVEL = 6
# 该章题目少于这个数时，试着让出题 Agent 补几道
MIN_CHAPTER_QUESTIONS = 3
# 补题时最多看几页，避免一次把整本书重新出题
MAX_GEN_PAGES = 6
# read_chapter_page 单页最多返回多少字
PAGE_TEXT_LIMIT = 6000
# 作答幂等：不带 attempt_id 的旧客户端按「同题 + 同答案 + 短时间内」识别重试
RECENT_ATTEMPT_WINDOW_SECONDS = 120.0

# 编排 Agent 跑完一轮却没成功提交时，补一句提醒再让它跑一轮。
# 实测模型很容易「只翻题、不提交」（日志里 submit_study_plan 一次都没被调用过），
# 直接降级成规则版太可惜 —— 它其实已经看过候选池了。
# 两种情况话术不同：压根没调工具 / 调了但内容被拒（把拒绝原因回给它）。
_REMIND_SUBMIT_NOT_CALLED = (
    "你这一轮结束了，但**没有调用 submit_study_plan**，所以这一章还没有排出来。\n"
    "现在直接调用它提交编排结果，不要再翻题、也不要解释。\n"
    "格式：levels 数组，每关含 title / points / details / tip / doubts / question_ids；\n"
    "question_ids 只能来自你已经看过的候选池，每关题数按档位要求。"
)

_REMIND_SUBMIT_REJECTED = (
    "你刚才调用 submit_study_plan 没通过校验：{error}\n"
    "按上面这条提示修正后，**重新调用 submit_study_plan 提交一次**，不要再翻题。"
)

# 学习强度档位 → 编排规则（关卡数 / 每关题数）。
# 温柔档「尽可能少题」：3~4 关、每关 2~3 道，只挑最直接的题；
# 严格档要多做：5~8 道，还要覆盖易错点和变式。
STUDY_TIER_RULES: dict[str, dict] = {
    "gentle": {"levels": (3, 4), "per_level": (2, 3)},
    "normal": {"levels": (3, 6), "per_level": (3, 6)},
    "strict": {"levels": (4, 6), "per_level": (5, 8)},
}


def study_tier_rules(tier: str | None) -> dict:
    return STUDY_TIER_RULES.get((tier or "").strip(), STUDY_TIER_RULES["normal"])

# 这些状态的计划可以复用（用户连点「学习这一章」不该生成两份）
REUSABLE_STATUSES = ("pending", "generating", "ready", "failed")

# 编排结果写进 Tina 会话时用的消息类型（payload.type）与角色
STUDY_PLAN_MESSAGE_TYPE = "study_plan"
PLAN_MESSAGE_ROLE = "assistant"  # ChatMessage.role 的取值就是 user/assistant

# 「我卡住了」的原因：unknown 是点「我不会」时自动记的，free 是自由说明
STUCK_REASONS = ("concept", "apply", "careless", "no_idea", "unknown", "free")
STUCK_REASON_DEFAULT = "unknown"


def normalize_stuck_reason(reason: Optional[str]) -> str:
    """收一下前端传来的卡住原因：不认识的值一律按 unknown（不报错）。"""
    raw = str(reason or "").strip().lower()
    return raw if raw in STUCK_REASONS else STUCK_REASON_DEFAULT


# ---- 纯函数：重排 + 编排 ----

def reschedule_after_wrong(
    queue: list[str],
    question_id: str,
    rand: Optional[random.Random] = None,
) -> list[str]:
    """答错的题插回本轮队列「当前位置之后」的随机位置。

    - 先把它从队列里摘掉；
    - 摘完为空（队列原本只有这一题）→ 留在队首，原样返回；
    - 否则插入位置 p ∈ [1, len(rest)]：
      p = 0 会紧接下一题（等于没隔开），所以至少隔开 1 题；
      p = len(rest) 就是排到队尾。
    """
    rest = list(queue)
    try:
        rest.remove(question_id)
    except ValueError:
        # 不在队列里也允许，按新题插回
        pass
    if not rest:
        return [question_id]
    rng = rand or random
    pos = rng.randint(1, len(rest))
    return rest[:pos] + [question_id] + rest[pos:]


def _match_knowledge_point(points: list[str], tags: list[str]) -> Optional[str]:
    """题目 tag 命中哪个知识点（短标签，包含关系也算命中）。"""
    for tag in tags or []:
        if not tag:
            continue
        for point in points:
            if tag == point or tag in point or point in tag:
                return point
    return None


def build_levels(
    chapter_title: str,
    key_points: list[str],
    questions: list[tuple[str, list[str]]],
) -> list[dict]:
    """把「章节知识点 + 该章题目」编排成交错的关卡列表。

    questions: [(question_id, tags)]，顺序沿用题库里的原始顺序。
    返回 [{"index", "knowledge_point": {title, points, tip}, "question_ids": [...]}]
    """
    if not questions:
        return []

    qids = [qid for qid, _tags in questions]
    tags_by_qid = {qid: tags for qid, tags in questions}

    points = [str(p).strip() for p in (key_points or []) if str(p or "").strip()]
    points = list(dict.fromkeys(points))[:MAX_LEVELS]
    if not points:
        # 目录没给要点：用题目标签兜底
        from_tags: list[str] = []
        for _qid, tags in questions:
            for tag in tags or []:
                if tag and tag not in from_tags:
                    from_tags.append(tag)
        points = from_tags[:MAX_LEVELS]
    if not points:
        points = [chapter_title or "本章要点"]

    buckets: dict[str, list[str]] = {p: [] for p in points}
    leftover: list[str] = []
    for qid in qids:
        target = _match_knowledge_point(points, tags_by_qid.get(qid) or [])
        if target is None:
            leftover.append(qid)
        else:
            buckets[target].append(qid)

    # 没命中知识点的题也都要用上：补到当前题数最少的关
    for qid in leftover:
        target = min(points, key=lambda p: (len(buckets[p]), points.index(p)))
        buckets[target].append(qid)

    levels: list[dict] = []
    for point in points:
        level_qids = buckets.get(point) or []
        if not level_qids:
            continue
        related: list[str] = []
        for qid in level_qids:
            for tag in tags_by_qid.get(qid) or []:
                if tag != point and tag not in related:
                    related.append(tag)
        levels.append({
            "index": len(levels),
            "knowledge_point": {
                "title": point,
                "points": [point] + related[:5],
                "tip": f"看完要点点「我记住了」，开始第 {len(levels) + 1} 关的 {len(level_qids)} 道题。",
                # 规则版不生成疑惑插入点（前端仍可自由提问）
                "doubts": [],
            },
            "question_ids": level_qids,
        })
    return levels


def parse_level_points(text: str) -> list[dict]:
    """解析模型返回的「知识点关键点」JSON（容忍 ```json 围栏、前后废话）。"""
    raw = (text or "").strip()
    if not raw:
        return []
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    start, end = raw.find("{"), raw.rfind("}")
    if start >= 0 and end > start:
        raw = raw[start : end + 1]
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return []
    items = data.get("levels") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return []

    out: list[dict] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "").strip()
        points = item.get("points")
        if isinstance(points, str):
            points = [points]
        if not isinstance(points, list):
            points = []
        raw_details = item.get("details")
        if isinstance(raw_details, str):
            raw_details = [raw_details]
        if not isinstance(raw_details, list):
            raw_details = []
        # 挑要点时会丢一些（太长 / 重复），details 要按同样的下标跟着走，
        # 否则展开第 N 条看到的是第 N+1 条的说明
        clean: list[str] = []
        clean_details: list[str] = []
        for index, raw_point in enumerate(points):
            text_point = str(raw_point or "").strip()
            if not text_point or len(text_point) > 40 or text_point in clean:
                continue
            clean.append(text_point)
            clean_details.append(str(raw_details[index] or "") if index < len(raw_details) else "")
            if len(clean) >= 6:
                break
        if not title or not clean:
            continue
        entry = {
            "title": title,
            "points": clean,
            "tip": str(item.get("tip") or "").strip(),
        }
        details = normalize_point_details(clean_details, len(clean))
        if details:
            entry["details"] = details
        out.append(entry)
    return out


def normalize_doubts(raw_doubts, *, limit: int = 4) -> list[dict]:
    """把 Agent 给的疑惑插入点整理成 ``[{id, label, why}]``。

    id 由位置生成（``d1``/``d2``…）：计划不可变，答疑记录按这个 id 落库，
    所以同一份计划里必须稳定。

    字段名要宽容：``submit_study_plan`` 的 ``levels`` 在工具 schema 里只是
    ``array``（没有 item 结构），模型会自己起名——实测出现过 ``concept`` /
    ``point`` / 直接给字符串三种写法。
    """
    items = raw_doubts
    if isinstance(items, str):
        items = [items]
    if not isinstance(items, list):
        return []

    label_keys = ("label", "concept", "title", "name", "point", "text", "doubt", "keyword")
    why_keys = ("why", "hint", "detail", "reason", "note", "desc", "description")

    out: list[dict] = []
    for item in items:
        if isinstance(item, str):
            label, why = item, ""
        elif isinstance(item, dict):
            label = ""
            for key in label_keys:
                value = item.get(key)
                if isinstance(value, str) and value.strip():
                    label = value.strip()
                    break
            if not label:  # 兜底：取第一个非空字符串值
                for value in item.values():
                    if isinstance(value, str) and value.strip():
                        label = value.strip()
                        break
            why = ""
            for key in why_keys:
                value = item.get(key)
                if isinstance(value, str) and value.strip():
                    why = value.strip()
                    break
        else:
            continue
        label = label.strip(" 　·:：.。、,，;；-—_")
        if not label or len(label) > 30:
            continue
        if any(d["label"] == label for d in out):
            continue
        out.append({"id": f"d{len(out) + 1}", "label": label[:20], "why": why[:40]})
        if len(out) >= limit:
            break
    return out


def normalize_point_details(raw, count: int) -> list[str]:
    """把「每条要点配的详细说明」对齐到 points（缺的补空串，全空就不存）。

    前端展开某一条要点时显示 details[同一下标]，所以必须和 points 一一对应；
    否则会出现「每一条展开都是同一句话」。
    """
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, list):
        raw = []
    out = [_plain_point_detail(x) for x in raw[:count]]
    out += [""] * (count - len(out))
    return out if any(out) else []


def _plain_point_detail(value) -> str:
    text = str(value or "").strip()
    return text[:400]


def normalize_agent_levels(
    raw_levels: list[dict],
    candidate_ids: set[str],
    *,
    max_levels: int = MAX_LEVELS,
    per_level_cap: int = MAX_QUESTIONS_PER_LEVEL,
) -> list[dict]:
    """把 Agent 提交的关卡整理成 plan_json 结构（模型输出不可信，必须校验）。

    - 只留候选池里**真实存在**的题目 id（模型偶尔编 id）；
    - 同一道题只留在第一次出现的那一关；
    - 每关题数上限 ``per_level_cap``：选题是 Agent 的事，这里只防「一关挂 30 题」跑飞；
    - 没有题目的关卡丢掉，关卡数上限 ``max_levels``。
    """
    out: list[dict] = []
    seen: set[str] = set()
    for raw in raw_levels or []:
        if not isinstance(raw, dict):
            continue
        title = str(raw.get("title") or "").strip()
        if not title:
            continue
        ids: list[str] = []
        for item in raw.get("question_ids") or []:
            qid = str(item or "").strip()
            if not qid or qid in seen or qid not in candidate_ids:
                continue
            seen.add(qid)
            ids.append(qid)
            if len(ids) >= per_level_cap:
                break
        if not ids:
            continue
        raw_points = [
            str(p).strip() for p in (raw.get("points") or []) if str(p or "").strip()
        ]
        raw_details = raw.get("details")
        if isinstance(raw_details, str):
            raw_details = [raw_details]
        if not isinstance(raw_details, list):
            raw_details = []
        # 去掉与标题重复的那条并去重；details 跟着同样的下标走，
        # 否则（模型常把标题也写进 points）展开第 N 条会显示第 N+1 条的说明
        points: list[str] = []
        point_details: list[str] = []
        for index, point in enumerate(raw_points):
            if point == title or point in points:
                continue
            points.append(point)
            point_details.append(
                str(raw_details[index] or "") if index < len(raw_details) else ""
            )
            if len(points) >= 6:
                break
        details = normalize_point_details(point_details, len(points))
        tip = str(raw.get("tip") or "").strip() or (
            f"看完要点点「我记住了」，开始第 {len(out) + 1} 关的 {len(ids)} 道题。"
        )
        # 小点：每关再拆成更细的 1~4 个点，题目挂到具体小点。
        # 旧计划没有 subpoints 时，用 points 生成标题，并把题目按顺序轮转分配，
        # 保证前端仍能把「小点 → 题目 → 勾」串起来。
        raw_subpoints = raw.get("subpoints")
        if not isinstance(raw_subpoints, list):
            raw_subpoints = []
        subpoints: list[dict] = []
        assigned: set[str] = set()
        for raw_sp in raw_subpoints:
            if not isinstance(raw_sp, dict):
                continue
            sp_title = str(raw_sp.get("title") or "").strip()
            if not sp_title:
                continue
            sp_ids: list[str] = []
            for item in raw_sp.get("question_ids") or []:
                qid = str(item or "").strip()
                if qid and qid in ids and qid not in assigned:
                    assigned.add(qid)
                    sp_ids.append(qid)
            subpoints.append({
                "title": sp_title[:80],
                "detail": str(raw_sp.get("detail") or "").strip()[:400],
                "question_ids": sp_ids,
            })
        if not subpoints:
            source_points = points or ["本关要点"]
            source_details = list(details or []) + [""] * len(source_points)
            subpoints = [
                {
                    "title": source_points[i][:80],
                    "detail": (source_details[i] if i < len(source_details) else "")[:400],
                    "question_ids": [],
                }
                for i in range(len(source_points))
            ]
            for i, qid in enumerate(ids):
                subpoints[i % len(subpoints)]["question_ids"].append(qid)
        else:
            # 没挂到小点的题，补到最后一个有题的小点，避免丢失。
            loose = [qid for qid in ids if qid not in assigned]
            if loose:
                target = next((sp for sp in reversed(subpoints) if sp["question_ids"]), None)
                if target is None:
                    target = subpoints[-1]
                target["question_ids"].extend(loose)
            if not points:
                points = [sp["title"] for sp in subpoints][:6]
                details = normalize_point_details([sp["detail"] for sp in subpoints], len(points))
        knowledge_point = {
            "title": title[:40],
            "points": points,
            "tip": tip[:60],
            # 疑惑插入点：前端在关卡页渲染成可点概念，点了就向 Agent 提问
            "doubts": normalize_doubts(raw.get("doubts")),
        }
        if details:
            knowledge_point["details"] = details
        out.append({
            "index": len(out),
            "knowledge_point": knowledge_point,
            "question_ids": ids,
            "subpoints": subpoints,
        })
        if len(out) >= max_levels:
            break
    return out


def _titles_alike(a: str, b: str) -> bool:
    """两个知识点标题算不算同一关。

    模型常写「矩阵的运算」，而目录给的是「矩阵运算」——归一化去掉标点也去不掉
    「的」，精确匹配照样失败，于是整关退回规则版（要点重复关卡名、没有详细说明）。
    这里退一步按字面相似度认一下。
    """
    ka, kb = title_key(a), title_key(b)
    if not ka or not kb:
        return False
    if ka in kb or kb in ka:
        return True
    short, long = (ka, kb) if len(ka) <= len(kb) else (kb, ka)
    common = sum(1 for ch in set(short) if ch in long)
    return common / max(1, len(set(short))) >= 0.6


def merge_level_points(levels: list[dict], parsed: list[dict]) -> list[dict]:
    """把模型写的关键点合进关卡。

    匹配顺序：归一化标题 → 字面相似度 → 位置（关数一致时）。

    以前只按标题**精确**匹配：模型只要把标题改个标点或加个「的」就整关合不上，
    于是要点还是规则版拿题目标签拼的那几条（第一条恒等于关卡名）、`details`
    一条没有，而 `model` 却记成 llm-keypoints —— 界面上看着像"AI 排得很敷衍"，
    其实是一次静默降级。
    """
    merged: list[dict] = []
    used: set[int] = set()
    same_count = len(parsed) == len(levels)

    for index, level in enumerate(levels):
        kp = dict(level.get("knowledge_point") or {})
        title = str(kp.get("title") or "").strip()

        hit_idx: Optional[int] = None
        key = title_key(title)
        for i, item in enumerate(parsed):
            if i not in used and title_key(item["title"]) == key:
                hit_idx = i
                break
        if hit_idx is None:
            for i, item in enumerate(parsed):
                if i not in used and _titles_alike(title, item["title"]):
                    hit_idx = i
                    break
        if hit_idx is None and same_count and index not in used:
            hit_idx = index

        if hit_idx is None:
            merged.append({**level, "knowledge_point": kp})
            continue

        used.add(hit_idx)
        hit = parsed[hit_idx]
        raw_points = [str(p) for p in hit.get("points") or []]
        keep = [i for i, p in enumerate(raw_points) if p.strip() and p != title]
        points = [raw_points[i] for i in keep]
        details = list(hit.get("details") or [])
        # details 是跟「模型的 points」一一对应的：剔掉与标题重复的那条后
        # 必须按同样的下标过滤，否则展开第 N 条会显示第 N+1 条的说明
        if details:
            details = [details[i] if i < len(details) else "" for i in keep]
        if points:
            kp["points"] = points
        if hit.get("tip"):
            kp["tip"] = hit["tip"]
        if any(details):
            kp["details"] = details
        # 标题以模型为准：它写的比目录标签更贴近这一关的实际内容
        # （「矩阵运算」→「矩阵的运算」，用户看到的关卡名也对得上要点）
        new_title = str(hit.get("title") or "").strip()
        if new_title:
            kp["title"] = new_title[:40]
        merged.append({**level, "knowledge_point": kp})
    return merged


def _loads_list(raw: str | None) -> list[str]:
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    return [str(x) for x in data if str(x or "").strip()]


def _loads_dict(raw: str | None) -> dict[str, int]:
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    out: dict[str, int] = {}
    for k, v in data.items():
        try:
            out[str(k)] = int(v)
        except (TypeError, ValueError):
            continue
    return out


def _loads_doubts(raw: str | None) -> dict[str, dict[str, list[dict]]]:
    """答疑记录 JSON → {关卡下标: {疑惑点 id: [{question, answer, at}]}}（脏数据一律当空）。"""
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    out: dict[str, dict[str, list[dict]]] = {}
    for level_key, bucket in data.items():
        if not isinstance(bucket, dict):
            continue
        clean: dict[str, list[dict]] = {}
        for doubt_key, entries in bucket.items():
            if not isinstance(entries, list):
                continue
            rows = [
                {
                    "question": str(e.get("question") or ""),
                    "answer": str(e.get("answer") or ""),
                    "at": str(e.get("at") or ""),
                }
                for e in entries
                if isinstance(e, dict)
            ]
            if rows:
                clean[str(doubt_key)] = rows
        if clean:
            out[str(level_key)] = clean
    return out


def _iso(value: Optional[datetime]) -> Optional[str]:
    return value.isoformat() if value else None


def _answer_sort_key(answer) -> float:
    """本地 SQLite 的 naive datetime 与云端带时区的时间也能一起排序。"""
    value = getattr(answer, "answered_at", None)
    if value is None:
        value = datetime.now(timezone.utc)
    elif value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.timestamp()


class _ProgressShim:
    """云端进度的轻量包装：字段和 ChapterStudyPlanProgress 同形。"""

    __slots__ = (
        "plan_id",
        "current_level",
        "queue_json",
        "cleared_json",
        "attempts_json",
        "doubts_json",
        "status",
        "advanced_completed",
        "session_id",
        "updated_at",
    )

    def __init__(self, item: dict) -> None:
        self.plan_id = item.get("plan_id")
        self.current_level = int(item.get("current_level") or 0)
        self.queue_json = item.get("queue_json")
        self.cleared_json = item.get("cleared_json")
        self.attempts_json = item.get("attempts_json")
        self.doubts_json = item.get("doubts_json")
        self.status = item.get("status") or "active"
        self.advanced_completed = bool(item.get("advanced_completed"))
        self.session_id = item.get("session_id")
        self.updated_at = _parse_cloud_ts(item.get("updated_at"))


def _parse_cloud_ts(value) -> Optional[datetime]:
    """云端 updated_at（ISO 字符串 / 时间戳）→ 带时区 datetime。"""
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, (int, float)):
        try:
            return datetime.fromtimestamp(float(value), tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _progress_ts(value) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    return None


class _CloudAnswer:
    """云端做题记录的轻量包装（历史页按属性访问，和 ORM 行保持同形）。"""

    __slots__ = ("id", "question_id", "status", "time_spent_seconds", "answered_at", "ai_reason")

    def __init__(self, item: dict) -> None:
        self.id = item.get("id")
        self.question_id = item.get("question_id")
        self.status = item.get("status")
        self.time_spent_seconds = item.get("time_spent_seconds")
        self.ai_reason = item.get("ai_reason")
        raw = item.get("answered_at")
        self.answered_at = None
        if raw:
            try:
                self.answered_at = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
            except ValueError:
                self.answered_at = None

def _enqueue_chapter_plan(db: Session, plan: ChapterStudyPlan) -> None:
    """把关卡编排（学习计划）投进同步 outbox。

    学习功能完全依赖它（知识点 → 题目 → 关卡）。不同步的话，
    另一台设备点「学习这一章」会从头编排一遍。
    """
    try:
        from .sync import sync_service

        sync_service.enqueue(
            db,
            "chapter_study_plans",
            plan.id,
            "upsert",
            {
                "id": plan.id,
                "document_id": plan.document_id,
                "chapter_id": plan.chapter_id,
                "chapter_title": plan.chapter_title,
                "plan_json": plan.plan_json,
                "status": plan.status,
                "kind": plan.kind,
                "phase": plan.phase,
                "model": plan.model,
                "error": plan.error,
                "chat_session_id": plan.chat_session_id,
                "created_at": plan.created_at.isoformat() if plan.created_at else None,
                "updated_at": plan.updated_at.isoformat() if plan.updated_at else None,
            },
        )
    except Exception:  # noqa: BLE001 - 同步失败不能影响学习
        logger.warning(
            "enqueue chapter_study_plans 失败 id=%s",
            getattr(plan, "id", "?"),
            exc_info=True,
        )
    # B 方案：学习计划直接写云端
    try:
        from .cloud_progress import push_progress_safe

        push_progress_safe(db)
    except Exception:  # noqa: BLE001
        logger.warning("学习计划上云失败", exc_info=True)


def _enqueue_progress(db: Session, progress: ChapterStudyPlanProgress) -> None:
    """把关卡进度投进同步 outbox（失败不影响学习流程）。

    在业务 commit **之后**调用（`enqueue` 自己会 commit）。
    record_id 用 plan_id —— 进度表的主键就是 plan_id。
    """
    try:
        from .sync import sync_service

        sync_service.enqueue(
            db,
            "chapter_study_plan_progress",
            progress.plan_id,
            "upsert",
            {
                "plan_id": progress.plan_id,
                "current_level": progress.current_level,
                "queue_json": progress.queue_json,
                "cleared_json": progress.cleared_json,
                "attempts_json": progress.attempts_json,
                "doubts_json": progress.doubts_json,
                "status": progress.status,
                "advanced_completed": bool(progress.advanced_completed),
                "session_id": progress.session_id,
                "updated_at": progress.updated_at.isoformat() if progress.updated_at else None,
            },
        )
    except Exception:  # noqa: BLE001 - 同步失败不能影响学习
        logger.warning(
            "enqueue chapter_study_plan_progress 失败 plan_id=%s",
            getattr(progress, "plan_id", "?"),
            exc_info=True,
        )
    # B 方案：学习进度直接写云端
    try:
        from .cloud_progress import push_progress_safe

        push_progress_safe(db)
    except Exception:  # noqa: BLE001
        logger.warning("学习进度上云失败", exc_info=True)


class StudyPlanService:
    """关卡式学习路径服务。"""

    # 是否让模型给每个知识点写「你需要知道的关键点」（关掉就走规则版，探针用）
    enable_llm = True

    # 是否让 Agent 检索题目并选题编排（关掉就整条走规则版分桶，调试/兜底用）
    enable_agent_selection = True

    # ---- 计划生成 ----

    def _load_chapter(self, db: Session, document_id: str, chapter_id: str) -> tuple[str, list[str]]:
        """从学习路径里取章节标题 + 知识点标签。"""
        path = self._load_path(db, document_id)
        if not path:
            return "", []
        cid = resolve_chapter_id(path, chapter_id) or chapter_id
        for ch in path.get("chapters") or []:
            if not isinstance(ch, dict):
                continue
            if str(ch.get("id") or "").strip() != cid:
                continue
            title = str(ch.get("title") or "").strip()
            points = clean_key_points(ch.get("key_points") or [])
            return title, points
        return "", []

    def collect_chapter_questions(
        self, db: Session, document_id: str, chapter_id: str
    ) -> list[tuple[str, list[str]]]:
        """该章题目（题目 id + tags），按页码/子题序号排。"""
        rows = (
            db.query(
                GlobalQuestion.id,
                GlobalQuestion.tags,
                QuestionProvenance.page_number,
                GlobalQuestion.sub_index,
                GlobalQuestion.created_at,
            )
            .join(QuestionProvenance, QuestionProvenance.question_id == GlobalQuestion.id)
            .filter(
                QuestionProvenance.document_id == document_id,
                QuestionProvenance.chapter_id == chapter_id,
            )
            .all()
        )
        seen: set[str] = set()
        picked: list[tuple] = []
        for qid, tags, page, sub, created in rows:
            if qid in seen:
                continue
            seen.add(qid)
            picked.append((qid, tags, page, sub, created))
        picked.sort(
            key=lambda r: (
                r[2] if r[2] is not None else 10**9,
                r[3] if r[3] is not None else 10**9,
                r[4].timestamp() if r[4] else 0,
            )
        )
        # 即使本章已有一部分题，也要把「按页码属于本章但没挂上 chapter_id」的
        # 孤儿题并进来：否则同一章里新出的题（没挂上章节）在关卡里看不到，
        # 表现为「编排时有题、点进去/刷新后没这题」。
        orphan_rows = self._orphan_questions_by_pages(db, document_id, chapter_id)
        if orphan_rows:
            seen_ids = {r[0] for r in picked}
            for qid, tags in orphan_rows:
                if qid in seen_ids:
                    continue
                seen_ids.add(qid)
                picked.append((qid, tags, None, None, None))
        if picked:
            return [(r[0], parse_tags(r[1]) if isinstance(r[1], str) else (r[1] or [])) for r in picked]
        return []

    def _assign_chapter_to_generated(
        self,
        db: Session,
        plan: ChapterStudyPlan,
        pages: list[int] | None,
        question_ids: list[str] | None = None,
    ) -> None:
        """给本次按页码出的题补挂章节 id。

        出题 Agent 提交题目时 chapter_id 可能为空/写错（模型偶尔漏填或填标题），
        题会入库成「无章节」的孤儿题：GlobalQuestion 里查得到，但本章候选池
        ``collect_chapter_questions`` 按 chapter_id 查不到，编排就报「没有题目」，
        重新进文档又能看到题。

        修复（Issue #20 P1）：只回填「本次入库的题目 id」且页码落在「目录里本章
        页码范围」内的题，不再按出题页码扫全表：
        - 目录缺失 / 本章没有目录页码 → 不写（避免相邻章推断页重叠把别章题挂错）；
        - 已有合法 chapter_id（挂在目录里的其它章）→ 不覆盖；
        - Agent 传了邻页但题不在本章页码内 → 不写。
        """
        ids = [str(q) for q in (question_ids or []) if str(q or "").strip()]
        if not ids:
            return
        page_list = [int(p) for p in (pages or []) if str(p).strip()]
        if not page_list:
            return
        path = self._load_path(db, plan.document_id)
        chapters = [c for c in (path or {}).get("chapters") or [] if isinstance(c, dict)]
        known = {
            str(c.get("id") or "")
            for c in chapters
            if isinstance(c, dict) and str(c.get("id") or "")
        }
        target = self._canonical_chapter_id(db, plan.document_id, plan.chapter_id)
        if not known or target not in known:
            # 没有目录（或目录里找不到这一章）时不写：无从判断题目到底属于哪章
            return
        chapter_pages = set(self._pages_from_path(db, plan, limit=10_000))
        allowed_pages = chapter_pages & set(page_list)
        if not allowed_pages:
            return
        try:
            changed = 0
            for start in range(0, len(ids), 500):
                batch = ids[start : start + 500]
                rows = (
                    db.query(QuestionProvenance)
                    .filter(
                        QuestionProvenance.document_id == plan.document_id,
                        QuestionProvenance.question_id.in_(batch),
                    )
                    .all()
                )
                for prov in rows:
                    current = str(prov.chapter_id or "").strip()
                    if current and current in known:
                        continue  # 已挂在目录里的章节上，不抢
                    if current == target:
                        continue
                    if prov.page_number is None or int(prov.page_number) not in allowed_pages:
                        continue  # 不是本章目录页码范围内的题，不写
                    prov.chapter_id = target
                    changed += 1
            if changed:
                db.commit()
                logger.info(
                    "关卡学习：按本次题目 id 回填 %d 道题的 chapter_id=%s plan=%s",
                    changed,
                    target,
                    plan.id,
                )
        except Exception:  # noqa: BLE001 - 回填失败不影响出题结果
            db.rollback()
            logger.warning("关卡学习：回填 chapter_id 失败 plan=%s", plan.id, exc_info=True)

    def _orphan_questions_by_pages(
        self, db: Session, document_id: str, chapter_id: str
    ) -> list[tuple[str, list[str]]]:
        """章节题量的兜底：把「孤儿题」按页码归回本章。

        目录重新提取后 chapter_id 会变，老题仍挂在不存在的 id 上 —— 按 id 查是 0 道，
        但它们的页码还在这一章里。用本章页码范围把它们捞回来，章节题量和出题判断才准。

        只捞两种题：chapter_id 不在当前目录里（孤儿）、以及没挂章节的。
        正常挂在其它现存章节上的题一律跳过，免得同一道题同时算进两章。
        """
        path = self._load_path(db, document_id)
        chapters = [c for c in (path or {}).get("chapters") or [] if isinstance(c, dict)]
        known = {str(c.get("id") or "") for c in chapters if str(c.get("id") or "")}
        title = ""
        for c in chapters:
            if str(c.get("id") or "") == str(chapter_id):
                title = str(c.get("title") or "")
                break
        # _chapter_pages 只用到这三个字段，用个轻量对象省得造一条假计划
        stub = SimpleNamespace(
            document_id=document_id, chapter_id=chapter_id, chapter_title=title
        )
        pages = self._chapter_pages(db, stub)
        if not pages:
            return []

        rows = (
            db.query(
                GlobalQuestion.id,
                GlobalQuestion.tags,
                QuestionProvenance.page_number,
                QuestionProvenance.chapter_id,
                GlobalQuestion.sub_index,
            )
            .join(QuestionProvenance, QuestionProvenance.question_id == GlobalQuestion.id)
            .filter(
                QuestionProvenance.document_id == document_id,
                QuestionProvenance.page_number.in_(pages),
            )
            .all()
        )
        seen: set[str] = set()
        picked: list[tuple] = []
        for qid, tags, page, prov_chapter, sub in rows:
            if qid in seen:
                continue
            if prov_chapter and str(prov_chapter) in known:
                continue  # 正常挂在现存章节上，不抢
            seen.add(qid)
            picked.append((qid, tags, page, sub))
        if not picked:
            return []
        logger.info(
            "关卡学习：章节 %s 按页码 %s~%s 捞回 %d 道孤儿题（目录重新提取过）",
            chapter_id,
            pages[0],
            pages[-1],
            len(picked),
        )
        picked.sort(
            key=lambda r: (
                r[2] if r[2] is not None else 10**9,
                r[3] if r[3] is not None else 10**9,
            )
        )
        return [(r[0], parse_tags(r[1])) for r in picked]

    def _pages_from_path(
        self, db: Session, plan: ChapterStudyPlan, limit: int
    ) -> list[int]:
        """目录里这一章的 start_page / end_page → 页码列表。

        目录页码是抽取目录时 Agent 用 search_document_pages 查出来、
        再由 sanitize_chapter_pages 校验过的，可信度最高。以前这一级压根没实现，
        导致「抽了页码却没人用」，出题只能靠模型自己猜这页属于哪章。

        取不到（没目录 / 这章没页码 / 页码非法）就返回空，让调用方退回兜底。
        """
        path = self._load_path(db, plan.document_id)
        if not path:
            return []
        chapters = path.get("chapters")
        if not isinstance(chapters, list):
            return []

        def _as_page(value: object) -> int | None:
            try:
                num = int(value)  # type: ignore[arg-type]
            except (TypeError, ValueError):
                return None
            return num if num > 0 else None

        # 老计划里的 chapter_id 可能和目录里的 id 对不上，先归一化再比
        target = self._canonical_chapter_id(db, plan.document_id, plan.chapter_id)
        chapter: dict | None = None
        for ch in chapters:
            if not isinstance(ch, dict):
                continue
            cid = str(ch.get("id") or "").strip()
            if cid and target and cid == target:
                chapter = ch
                break
        if chapter is None:
            return []

        start = _as_page(chapter.get("start_page"))
        end = _as_page(chapter.get("end_page"))
        if start is None or end is None or end < start:
            return []

        try:
            from ..core.storage import storage

            total = len(storage.list_pages(plan.document_id))
        except Exception as exc:  # 拿不到总页数就不夹上界
            logger.info("关卡学习：读取分页总数失败 doc=%s: %s", plan.document_id, exc)
            total = 0
        if total > 0:
            start = min(start, total)
            end = min(end, total)

        logger.info(
            "关卡学习：章节 %s 用目录页码 %s~%s（doc=%s）",
            plan.chapter_id,
            start,
            end,
            plan.document_id,
        )
        return list(range(start, end + 1))[:limit]

    def _chapter_pages(
        self, db: Session, plan: ChapterStudyPlan, limit: int = MAX_GEN_PAGES
    ) -> list[int]:
        """该章覆盖的页码。

        优先级（可信度从高到低）：
        0. 目录里的 start_page / end_page（Agent 查过 + sanitize 校验过）
        1. 题目溯源页（QuestionProvenance.page_number）
        2. 按章标题搜分页文本
        3. 用相邻章节的页码夹出来
        """
        from_path = self._pages_from_path(db, plan, limit=limit)
        if from_path:
            return from_path

        rows = (
            db.query(QuestionProvenance.page_number)
            .filter(
                QuestionProvenance.document_id == plan.document_id,
                QuestionProvenance.chapter_id == plan.chapter_id,
                QuestionProvenance.page_number.isnot(None),
            )
            .all()
        )
        pages = sorted({int(r[0]) for r in rows if r[0] is not None})
        if pages:
            return pages[:limit]

        title = (plan.chapter_title or "").strip()
        found: list[int] = []
        if title:
            try:
                from ..core.storage import storage

                needle = title[:12]
                for num, page_path in storage.list_pages(plan.document_id):
                    try:
                        text = page_path.read_text(encoding="utf-8")
                    except OSError:
                        continue
                    if needle and needle in text:
                        found.append(int(num))
                    if len(found) >= limit:
                        break
            except Exception as exc:  # 分页文件缺失不该让整个计划失败
                logger.info("关卡学习：定位章节页码失败 doc=%s: %s", plan.document_id, exc)
        if found:
            return found[:limit]

        # 本章一道题都没有、标题也没在正文里出现：用前后两章的页码把它夹出来
        return self._infer_pages_from_neighbors(db, plan, limit)

    def _infer_pages_from_neighbors(
        self, db: Session, plan: ChapterStudyPlan, limit: int
    ) -> list[int]:
        """本章没有题目溯源时，用「上一章最后一页 ~ 下一章第一页」推断本章页码范围。

        没题就没有页码，而没页码就出不了题 —— 这是「这一章还没有题目」的死结。
        用相邻章节的页码夹一下，至少能给出一段合理的原文去出题。
        """
        path = self._load_path(db, plan.document_id)
        chapters = [c for c in (path or {}).get("chapters") or [] if isinstance(c, dict)]
        if not chapters:
            return []
        ids = [
            self._canonical_chapter_id(db, plan.document_id, str(c.get("id") or ""))
            for c in chapters
        ]
        target = self._canonical_chapter_id(db, plan.document_id, plan.chapter_id)
        if target not in ids:
            return []
        pos = ids.index(target)

        rows = (
            db.query(QuestionProvenance.chapter_id, QuestionProvenance.page_number)
            .filter(
                QuestionProvenance.document_id == plan.document_id,
                QuestionProvenance.page_number.isnot(None),
            )
            .all()
        )
        by_chapter: dict[str, list[int]] = {}
        for cid, page in rows:
            if page is None:
                continue
            key = self._canonical_chapter_id(db, plan.document_id, str(cid or ""))
            by_chapter.setdefault(key, []).append(int(page))

        before = [p for cid in ids[:pos] for p in by_chapter.get(cid, [])]
        after = [p for cid in ids[pos + 1 :] for p in by_chapter.get(cid, [])]
        start = max(before) + 1 if before else None
        end = min(after) - 1 if after else None
        if start is None and end is None:
            # 整本书都没有题目溯源（常见于扫描版/整卷）：按章节顺序均分 PDF 页，
            # 至少给这一章一段可出题的原文，别让「章节没有页码」把整章卡死。
            try:
                from ..core.storage import storage

                total_pages = len(storage.list_pages(plan.document_id))
                if total_pages > 0:
                    span = max(1, -(-total_pages // max(1, len(ids))))
                    start = pos * span + 1
                    end = min(total_pages, start + span - 1)
                    logger.info(
                        "关卡学习：整本书无题目页码，按章节均分推断 %s~%s（doc=%s）",
                        start,
                        end,
                        plan.document_id,
                    )
            except Exception as exc:  # noqa: BLE001 - 推断失败按原逻辑放弃
                logger.info("关卡学习：按章节均分页码失败 doc=%s: %s", plan.document_id, exc)
        if start is None and end is None:
            return []
        if start is None:
            start = max(1, int(end) - 7)
        if end is None or end < start:
            end = start + 7
        logger.info(
            "关卡学习：本章没有题目溯源，按相邻章节推断页码 %s~%s（doc=%s）",
            start,
            end,
            plan.document_id,
        )
        return list(range(int(start), int(end) + 1))[:limit]

    def _chapter_page_map(self, db: Session, plan: ChapterStudyPlan) -> dict[int, str]:
        """本章每一页的原文 {页码: 文本} —— 整章都给模型，按页码索引方便它回查。

        页码来自题目的溯源（本章题目落在哪些页）；一页都没有就退化成按标题搜。
        """
        pages = self._chapter_pages(db, plan, limit=10_000)
        if not pages:
            return {}
        try:
            from ..core.storage import storage

            wanted = set(pages)
            out: dict[int, str] = {}
            for num, page_path in storage.list_pages(plan.document_id):
                page_no = int(num)
                if page_no not in wanted:
                    continue
                try:
                    text = page_path.read_text(encoding="utf-8").strip()
                except OSError:
                    continue
                if text:
                    out[page_no] = text
            return dict(sorted(out.items()))
        except Exception as exc:
            logger.info("关卡学习：读取章节原文失败 doc=%s: %s", plan.document_id, exc)
            return {}

    def _book_page_map(self, document_id: str) -> dict[int, str]:
        """整本书每一页的原文 {页码: 文本} —— 模型要跨章翻书时才用到（惰性读盘）。"""
        try:
            from ..core.storage import storage

            out: dict[int, str] = {}
            for num, page_path in storage.list_pages(document_id):
                try:
                    text = page_path.read_text(encoding="utf-8").strip()
                except OSError:
                    continue
                if text:
                    out[int(num)] = text
            return dict(sorted(out.items()))
        except Exception as exc:
            logger.info("关卡学习：读取全书原文失败 doc=%s: %s", document_id, exc)
            return {}

    async def _chapter_context(self, db: Session, plan: ChapterStudyPlan) -> str:
        """章节原文（整章，带【第 N 页】标记），给模型写关键点 / 检索用。

        整章全给，**不做字符截断**：模型窗口 1M token，而一章是按目录切出来的，
        最多几十页、几万字符，离窗口差着两个数量级。真遇到超大章，模型自己会用
        read_chapter_page 按页读。
        """
        page_map = self._chapter_page_map(db, plan)
        if not page_map:
            return ""
        return "\n\n".join(f"【第 {no} 页】\n{text}" for no, text in page_map.items())

    def _candidates(self, db: Session, plan: ChapterStudyPlan) -> list[dict]:
        """本章候选题目的完整信息，给 Agent 的检索工具用（保持题库顺序）。"""
        rows = self.collect_chapter_questions(db, plan.document_id, plan.chapter_id)
        if not rows:
            return []
        order = [qid for qid, _tags in rows]
        tags_by_id = {qid: tags for qid, tags in rows}
        pages = {
            qid: page
            for qid, page in db.query(
                QuestionProvenance.question_id, QuestionProvenance.page_number
            )
            .filter(
                QuestionProvenance.document_id == plan.document_id,
                QuestionProvenance.chapter_id == plan.chapter_id,
            )
            .all()
        }

        out: list[dict] = []
        for start in range(0, len(order), 500):  # SQLite 参数上限，分批查
            chunk = order[start : start + 500]
            for gq in (
                db.query(GlobalQuestion).filter(GlobalQuestion.id.in_(chunk)).all()
            ):
                options = None
                if gq.options:
                    try:
                        options = json.loads(gq.options)
                    except (TypeError, ValueError):
                        options = None
                out.append({
                    "id": gq.id,
                    "stem": gq.stem or "",
                    "tags": tags_by_id.get(gq.id) or [],
                    "question_type": gq.question_type,
                    "options": options,
                    "answer": gq.answer,
                    "explanation": gq.explanation,
                    "difficulty": gq.difficulty,
                    "page": pages.get(gq.id),
                    "material_id": gq.material_id,
                })
        rank = {qid: i for i, qid in enumerate(order)}
        out.sort(key=lambda q: rank.get(q["id"], 10 ** 9))

        # 历史重复题（同题干/同选项/同答案但不同 id）只留第一道，
        # 避免同一关里出现两道一模一样的题；带材料 hash 区分不同材料下的同文子题。
        try:
            from .question import _canonical

            material_ids = {q.get("material_id") for q in out if q.get("material_id")}
            material_hashes: dict[str, str] = {}
            if material_ids:
                for mid, content_hash in (
                    db.query(QuestionMaterial.id, QuestionMaterial.content_hash)
                    .filter(QuestionMaterial.id.in_(material_ids))
                    .all()
                ):
                    if mid and content_hash:
                        material_hashes[str(mid)] = str(content_hash)
            seen_keys: set[str] = set()
            deduped: list[dict] = []
            for q in out:
                mid = q.get("material_id")
                material_ref = material_hashes.get(str(mid)) if mid else None
                key = _canonical(
                    {
                        "stem": q.get("stem") or "",
                        "question_type": q.get("question_type") or "single_choice",
                        "options": q.get("options") or [],
                        "answer": q.get("answer") or "",
                    },
                    material_ref,
                )
                if key and key in seen_keys:
                    continue
                if key:
                    seen_keys.add(key)
                deduped.append(q)
            if len(deduped) != len(out):
                logger.info(
                    "关卡学习：候选池去重 %d → %d 道 plan=%s",
                    len(out),
                    len(deduped),
                    plan.id,
                )
            out = deduped
        except Exception:  # noqa: BLE001 - 去重失败不影响候选池
            logger.debug("关卡学习：候选池去重失败", exc_info=True)

        # 进阶挑战：候选池只留中等 / 困难题（1 简单 / 2 中等 / 3 困难）。
        # 未标注难度的老题也排除 —— 没法判断它够不够难，放进进阶会拉低强度。
        if (getattr(plan, "kind", None) or "basic") == "advanced":
            kept = [q for q in out if q.get("difficulty") in (2, 3)]
            logger.info(
                "关卡学习：进阶挑战候选池 %d → %d 道（只留中等/困难）plan=%s",
                len(out),
                len(kept),
                plan.id,
            )
            return kept
        return out

    async def _agent_levels(
        self,
        db: Session,
        plan: ChapterStudyPlan,
        title: str,
        key_points: list[str],
    ) -> list[dict]:
        """让 Agent 检索题目并挑题编排（主路径）。失败返回 []，调用方退回规则版。

        为什么不让 service 自己按 tag 分桶：一章上百题时「一个知识点吞掉 132 题」
        根本做不完；挑哪几道题是这个知识点的事，交给模型判断。
        """
        if not self.enable_llm or not self.enable_agent_selection:
            return []
        candidates = self._candidates(db, plan)
        # 候选为空**也要跑**：让 Agent 先用 generate_chapter_questions 现场出题，
        # 出完再编排（否则「这一章还没题目」就只能干等用户去别处出题）。
        try:
            from ..core.llm import create_agent, predict_stream
            from ..core.prompts import render_prompt
            from .profile import get_study_tier
            from ..tools.study_plan_tools import build_study_plan_tools

            tier = get_study_tier(db)
            rules = study_tier_rules(tier)
            level_min, level_max = rules["levels"]
            per_min, per_max = rules["per_level"]

            page_map = self._chapter_page_map(db, plan)
            chapter_text = await self._chapter_context(db, plan)

            def _reload_candidates() -> list[dict]:
                # 出题 Agent 用另一个 Session 写库，这里先丢掉身份映射再读，免得拿到旧数据
                db.expire_all()
                return self._candidates(db, plan)

            tools, holder = build_study_plan_tools(
                plan.document_id,
                plan.chapter_id,
                candidates,
                pages=page_map,
                book_page_loader=lambda: self._book_page_map(plan.document_id),
                generate_questions=lambda pages, per_page: self._generate_questions_for_agent(
                    db, plan, pages, per_page
                ),
                reload_candidates=_reload_candidates,
                chapter_title=title,
                key_points=key_points,
                per_level_min=per_min,
                per_level_max=per_max,
            )
            from ..core.llm import LONG_OUTPUT_MAX_TOKENS

            agent = create_agent(
                tools=tools,
                system_prompt=render_prompt(
                    "study_plan/select_questions.md.j2",
                    tier=tier,
                    level_min=level_min,
                    level_max=level_max,
                    per_min=per_min,
                    per_max=per_max,
                    # 进阶挑战：候选池只有中等/困难题，切关策略也不同
                    advanced=(getattr(plan, "kind", None) or "basic") == "advanced",
                ),
                max_tokens=LONG_OUTPUT_MAX_TOKENS,
            )
            instruction = (
                f"章节：{title or plan.chapter_title or plan.chapter_id}\n"
                f"知识点标签（来自本书目录的学习路径）："
                f"{'、'.join(key_points) if key_points else '（目录没给，请按题目 tag 自己归纳）'}\n"
                f"候选题目总数：{len(candidates)}"
                + (
                    "（**候选池是空的**：先用 generate_chapter_questions 按章节页码出几道题，"
                    "出完再检索、再编排；出题失败才放弃）\n"
                    if not candidates
                    else "\n"
                )
                + (
                    # 页码说清楚：Agent 出题 / 回看时要按页操作，别让它自己数
                    f"本章页码范围：第 {min(page_map)}~{max(page_map)} 页，"
                    f"共 {len(page_map)} 页（下方原文每页都带【第 N 页】标记；"
                    "要单独回看某页用 read_chapter_page，跨章找前置知识用 search_book / read_book_page）\n\n"
                    if page_map
                    else "章节原文：没有可用的分页原文，只依据题目本身判断\n\n"
                )
                + f"章节原文：\n{chapter_text or '（没有原文，只依据题目本身判断）'}"
            )
            # 每一轮推理结束都记一笔：模型到底调没调工具、提交没提交。
            # （`on_turn_end` 不带参数，只能从闭包里的 holder 看状态）
            def _on_turn_end() -> None:
                logger.info(
                    "关卡学习：一轮推理结束 plan=%s 已提交=%s 已攒关卡=%d",
                    plan.id,
                    bool(holder.get("submitted")),
                    len(holder.get("levels") or []),
                )

            try:
                agent.add_on_turn_end_handler(_on_turn_end)
            except Exception:  # 老版本 tina 没这个钩子也不该让编排挂掉
                logger.debug("tina 不支持 on_turn_end 钩子，跳过", exc_info=True)

            # 托管流式：工具循环由 tina 自己跑，这里只等它跑完
            db.commit()  # 让 set_phase 的另一个 Session 能拿到写锁
            self.set_phase(plan.id, "orchestrating")
            async for _chunk in predict_stream(agent, instruction):
                pass
            db.commit()
            self.set_phase(plan.id, None)

            # 模型经常只翻题、不提交：直接降级太可惜，先提醒它一次再跑一轮。
            # 提醒走同一个 agent（历史是累积的），所以它能接着刚才看过的内容提交。
            if not holder.get("submitted"):
                if holder.get("attempted"):
                    remind = _REMIND_SUBMIT_REJECTED.format(
                        error=(holder.get("last_error") or "（工具没有返回原因）")
                    )
                    logger.info(
                        "关卡学习：Agent 提交没通过校验（%s），提醒一次 plan=%s",
                        holder.get("last_error") or "无原因",
                        plan.id,
                    )
                else:
                    remind = _REMIND_SUBMIT_NOT_CALLED
                    logger.info(
                        "关卡学习：Agent 一轮结束没调用 submit_study_plan，提醒一次 plan=%s",
                        plan.id,
                    )
                self.set_phase(plan.id, "orchestrating")
                async for _chunk in predict_stream(agent, remind):
                    pass
                db.commit()
                self.set_phase(plan.id, None)
                if not holder.get("submitted"):
                    logger.info(
                        "关卡学习：提醒后仍未提交，退回规则版 plan=%s", plan.id
                    )

            # Agent 可能现场调出题 Agent 出过题：重新读一遍候选池再校验
            candidates = _reload_candidates() or candidates
            levels = normalize_agent_levels(
                holder.get("levels") or [],
                {q["id"] for q in candidates},
                max_levels=level_max,
                per_level_cap=per_max,
            )
            if not levels:
                logger.info("关卡学习：Agent 没提交可用编排，退回规则版 plan=%s", plan.id)
                return []
            logger.info(
                "关卡学习：Agent 编排完成 plan=%s：%d 关，各关题数=%s（候选 %d 道）",
                plan.id,
                len(levels),
                [len(lv["question_ids"]) for lv in levels],
                len(candidates),
            )
            return levels
        except Exception as exc:
            logger.warning("关卡学习：Agent 编排失败，退回规则版 plan=%s: %s", plan.id, exc)
            return []

    async def _enrich_levels(
        self, db: Session, plan: ChapterStudyPlan, levels: list[dict]
    ) -> tuple[list[dict], bool]:
        """让模型给每个知识点写「你需要知道的关键点」；失败就保留规则版。"""
        if not self.enable_llm or not levels:
            return levels, False
        try:
            from ..core.llm import LONG_OUTPUT_MAX_TOKENS, create_agent, predict_stream
            from ..core.prompts import render_prompt

            context = await self._chapter_context(db, plan)
            titles = [
                str((lv.get("knowledge_point") or {}).get("title") or "") for lv in levels
            ]
            instruction = (
                f"章节：{plan.chapter_title or plan.chapter_id}\n"
                f"知识点标签：{'、'.join(t for t in titles if t)}\n\n"
                f"原文片段：\n{context or '（没有原文片段，请只依据知识点标签与学科常识）'}"
            )
            agent = create_agent(
                system_prompt=render_prompt("study_plan/knowledge_points.md.j2"),
                max_tokens=LONG_OUTPUT_MAX_TOKENS,
            )
            text = ""
            async for chunk in predict_stream(agent, instruction):
                content = chunk.get("content", "") if isinstance(chunk, dict) else str(chunk)
                text += content
            parsed = parse_level_points(text)
            if not parsed:
                logger.info("关卡学习：模型没有给出可用关键点，保留规则版")
                return levels, False
            merged = merge_level_points(levels, parsed)
            # 只认「真的合上了」：一关都没拿到 details 就还是规则版内容，
            # 这时记成 llm-keypoints 会让人以为降级是模型写的（界面上要点重复关卡名、
            # 展开没有说明，就是这个状态）。
            hit = sum(
                1
                for lv in merged
                if any((lv.get("knowledge_point") or {}).get("details") or [])
            )
            if hit == 0:
                logger.info(
                    "关卡学习：关键点一关都没合上（标题/条数都对不上），保留规则版"
                )
                return levels, False
            if hit < len(levels):
                logger.info(
                    "关卡学习：关键点只合上 %d/%d 关，其余保留规则版", hit, len(levels)
                )
            return merged, True
        except Exception as exc:
            logger.warning("关卡学习：生成关键点失败，保留规则版: %s", exc)
            return levels, False

    async def _try_generate_questions(
        self, db: Session, plan: ChapterStudyPlan
    ) -> Optional[str]:
        """该章题目太少时，复用出题 Agent 给这一章补几道。

        失败不影响主流程，但**要把原因返回给调用方**：前端只显示「这一章还没有题目」
        时用户根本不知道是没页码、还是出题挂了。
        """
        pages = self._chapter_pages(db, plan)
        if not pages:
            logger.info(
                "关卡学习：章节 %s 没有可用页码，跳过补题", plan.chapter_id
            )
            return "这一章找不到对应页码（原文没分页，或目录里的页码对不上）"
        # 出题 Agent 自己开 Session，先把当前事务提交掉，别占着 SQLite 写锁
        db.commit()
        self.set_phase(plan.id, "questions")
        try:
            from ..agents.question_gen_agent import generate_for_document

            result = await generate_for_document(
                plan.document_id, page_numbers=pages, questions_per_page=2
            )
            self._assign_chapter_to_generated(
                db, plan, pages, question_ids=result.get("question_ids")
            )
            made = int(result.get("questions_created") or 0) + int(
                result.get("questions_reused") or 0
            )
            if made <= 0:
                return f"给第 {pages[0]}~{pages[-1]} 页出题没有产出题目"
            return None
        except Exception as exc:
            logger.warning(
                "关卡学习：补题失败 doc=%s chapter=%s: %s",
                plan.document_id,
                plan.chapter_id,
                exc,
            )
            return f"补题失败：{exc}"[:200]
        finally:
            self.set_phase(plan.id, None)

    def set_phase(self, plan_id: str, phase: str | None) -> None:
        """更新「生成中的子阶段」——**必须另开短事务并提交**，
        前端是另一个连接轮询读的，不提交就看不到。"""
        db = SessionLocal()
        try:
            plan = db.get(ChapterStudyPlan, plan_id)
            if plan is None:
                return
            plan.phase = phase
            db.commit()
        except Exception:
            logger.info("关卡学习：更新阶段失败 plan=%s phase=%s", plan_id, phase)
            db.rollback()
        finally:
            db.close()

    async def _generate_questions_for_agent(
        self,
        db: Session,
        plan: ChapterStudyPlan,
        pages: list[int] | None = None,
        per_page: int = 2,
    ) -> dict:
        """编排 Agent 调用的「现场出题」：按页码让出题 Agent 出题，再把新题加进候选池。"""
        db.commit()  # 让出题 Agent 拿到干净的写锁
        target_pages = [int(p) for p in (pages or []) if str(p).strip()] or self._chapter_pages(db, plan)
        if not target_pages:
            return {"created": 0, "error": "这一章没有可用的页码，没法出题"}

        self.set_phase(plan.id, "questions")
        try:
            from ..agents.question_gen_agent import generate_for_document

            result = await generate_for_document(
                plan.document_id, page_numbers=target_pages, questions_per_page=per_page
            )
            self._assign_chapter_to_generated(
                db, plan, target_pages, question_ids=result.get("question_ids")
            )
            return {
                "created": int(result.get("questions_created") or 0),
                "reused": int(result.get("questions_reused") or 0),
                "pages": target_pages,
            }
        except Exception as exc:
            logger.warning(
                "关卡学习：Agent 现场出题失败 doc=%s chapter=%s: %s",
                plan.document_id,
                plan.chapter_id,
                exc,
            )
            return {"created": 0, "error": str(exc)[:200]}
        finally:
            self.set_phase(plan.id, None)

    async def _build_levels(
        self, db: Session, plan: ChapterStudyPlan
    ) -> tuple[list[dict], Optional[str]]:
        """规则版编排；返回 (关卡列表, 补题失败原因)。

        失败原因要带出去：补题失败（没页码 / 出题没产出 / 出题报错）以前只记 logger，
        而 app 日志不落盘，前端就只剩一句笼统的「这一章还没有题目」。
        """
        title, key_points = self._load_chapter(db, plan.document_id, plan.chapter_id)
        if not plan.chapter_title and title:
            plan.chapter_title = title
        questions = self.collect_chapter_questions(db, plan.document_id, plan.chapter_id)
        reason: Optional[str] = None
        if len(questions) < MIN_CHAPTER_QUESTIONS:
            reason = await self._try_generate_questions(db, plan)
            questions = self.collect_chapter_questions(db, plan.document_id, plan.chapter_id)
        return build_levels(title or (plan.chapter_title or ""), key_points, questions), reason

    def create_plan(
        self,
        db: Session,
        *,
        document_id: str,
        chapter_id: str,
        force_new: bool = False,
    ) -> ChapterStudyPlan:
        """建一条 generating 状态的计划（幂等：见 create_or_get_plan）。"""
        plan, _created = self.create_or_get_plan(
            db, document_id=document_id, chapter_id=chapter_id, force_new=force_new
        )
        return plan

    def create_or_get_plan(
        self,
        db: Session,
        *,
        document_id: str,
        chapter_id: str,
        force_new: bool = False,
        kind: str = "basic",
    ) -> tuple[ChapterStudyPlan, bool]:
        """建计划；**幂等**——同 (文档, 章节, 类型) 的最近一份计划还能做就直接用它。

        ``kind``：
        - ``basic``：正常「学这一章」
        - ``advanced``：进阶挑战 —— 同一个 Agent 流程，但候选池只取中等/困难题

        两种计划**互不复用**：进阶挑战要在已学完的基础上另开一份，不能盖掉基础计划。
        ``force_new=True``（「重新学习」）跳过复用，一定新建。
        """
        document = db.get(Document, document_id)
        if document is None:
            raise NotFoundError("文档不存在")
        cid = str(chapter_id or "").strip()
        if not cid:
            raise AppError("缺少章节 id")
        plan_kind = "advanced" if str(kind or "").strip() == "advanced" else "basic"
        if not force_new:
            existing = self.find_reusable_plan(
                db, document_id=document_id, chapter_id=cid, kind=plan_kind
            )
            if existing is not None:
                logger.info(
                    "关卡学习：复用已有计划 plan=%s status=%s kind=%s doc=%s chapter=%s",
                    existing.id,
                    existing.status,
                    plan_kind,
                    document_id,
                    cid,
                )
                # 上次没排成功（比如那一章当时没题）：复用同一份重跑，
                # 不要每点一次就新建一份 failed 记录堆在列表里
                if existing.status == "failed":
                    existing.status = "generating"
                    existing.error = None
                    existing.plan_json = None
                    db.commit()
                    db.refresh(existing)
                return existing, False
        title, _points = self._load_chapter(db, document_id, cid)
        plan = ChapterStudyPlan(
            document_id=document_id,
            chapter_id=cid,
            chapter_title=title or None,
            status="generating",
            kind=plan_kind,
        )
        db.add(plan)
        db.commit()
        db.refresh(plan)
        _enqueue_chapter_plan(db, plan)
        return plan, True

    def find_reusable_plan(
        self,
        db: Session,
        *,
        document_id: str,
        chapter_id: str,
        kind: str = "basic",
    ) -> Optional[ChapterStudyPlan]:
        """同章**最近一份**计划能不能接着做。

        只看最近一份（updated_at desc 的第一条），并且：
        - 状态在 REUSABLE_STATUSES 且进度没通关 → 复用它；
        - 已完成 / 没有记录 → 返回 None，调用方新建一份。

        `failed` 也算可复用：上次没排成功（例如那一章当时没题）时复用同一份重跑，
        避免用户每点一次「学这一章」就多堆一份失败记录。

        **绝不往前翻更旧的计划**：否则用户把最新一份刷通关后再点「学习这一章」，
        会被塞回一份很早以前的进度里——那不是「再学一遍」，是「穿越回去」。

        章节 id 用目录里的 canonical id 比较（前端可能传章标题或旧 id），
        所以按文档把计划捞出来再比对，计划数量很少，代价可忽略。
        """
        rows = (
            db.query(ChapterStudyPlan)
            .filter(ChapterStudyPlan.document_id == document_id)
            .order_by(ChapterStudyPlan.updated_at.desc(), ChapterStudyPlan.created_at.desc())
            .all()
        )
        if not rows:
            return None
        target = self._canonical_chapter_id(db, document_id, chapter_id)
        plan_kind = "advanced" if str(kind or "").strip() == "advanced" else "basic"
        latest = next(
            (
                p
                for p in rows
                if self._canonical_chapter_id(db, document_id, p.chapter_id) == target
                and (getattr(p, "kind", None) or "basic") == plan_kind
            ),
            None,
        )
        if latest is None:
            return None
        if latest.status not in REUSABLE_STATUSES:
            return None
        # 旧规则版/只补关键点的计划不再复用：它们不是模型编排的结果。
        if str(getattr(latest, "model", "") or "") in {"rule-based", "llm-keypoints"}:
            return None
        progress = db.get(ChapterStudyPlanProgress, latest.id)
        if progress is not None and (progress.status or "") == "completed":
            return None
        return latest

    def _canonical_chapter_id(self, db: Session, document_id: str, chapter_id: str) -> str:
        """章节 id 归一到目录里的 id（对不上就原样返回）。"""
        raw = str(chapter_id or "").strip()
        if not raw:
            return ""
        path = self._load_path(db, document_id)
        if path:
            resolved = resolve_chapter_id(path, raw)
            if resolved:
                return resolved
        return raw

    def _load_path(self, db: Session, document_id: str) -> dict | None:
        """该文档的学习路径（目录），没有就 None。"""
        rec = (
            db.query(DocumentLearningPath)
            .filter(DocumentLearningPath.document_id == document_id)
            .first()
        )
        if rec is None or not rec.path_json:
            return None
        try:
            parsed = json.loads(rec.path_json)
        except (TypeError, ValueError):
            return None
        return parsed if isinstance(parsed, dict) else None

    async def generate_plan(self, plan_id: str) -> None:
        """后台编排：写 plan_json + 初始化进度。"""
        db = SessionLocal()
        try:
            plan = db.get(ChapterStudyPlan, plan_id)
            if plan is None:
                return
            try:
                title, key_points = self._load_chapter(
                    db, plan.document_id, plan.chapter_id
                )
                # 只走模型编排。没有规则版兜底：模型没排成就明确失败，让用户重试，
                # 不再用题目标签拼一份看起来能用、实际上质量很差的关卡。
                levels = await self._agent_levels(db, plan, title, key_points)
                mode = "agent-selection"
                if not levels:
                    plan.status = "failed"
                    plan.phase = None
                    plan.error = "模型没有提交可用的关卡编排，请点「重新排一次」重试"
                    db.commit()
                    return
            except Exception as exc:  # 生成失败要留下原因，前端好提示
                logger.warning("关卡学习：编排失败 plan=%s: %s", plan_id, exc)
                plan.status = "failed"
                plan.phase = None
                plan.error = f"编排失败：{exc}"[:500]
                db.commit()
                return

            plan.plan_json = json.dumps({"levels": levels}, ensure_ascii=False)
            plan.status = "ready"
            plan.phase = None
            plan.error = None
            # 记一下这份编排是谁做的：agent-selection = 模型选题（正常路径），
            # 另外两种是兜底，排查「一关几百题」时先看这里
            plan.model = mode
            # 学习页右侧挂的 Tina 会话：生成成功后就建好，前端直接按 id 挂载
            if not plan.chat_session_id:
                plan.chat_session_id = self._ensure_chat_session(db, plan)
            if db.get(ChapterStudyPlanProgress, plan.id) is None:
                db.add(
                    ChapterStudyPlanProgress(
                        plan_id=plan.id,
                        current_level=0,
                        queue_json="[]",
                        cleared_json="[]",
                        attempts_json="{}",
                        status="active",
                    )
                )
            db.commit()
            # ready 的编排和初始进度都要上云；否则另一台设备只能看到 generating 缓存，
            # 或拿到计划后又从空进度重新生成一份。
            progress = db.get(ChapterStudyPlanProgress, plan.id)
            _enqueue_chapter_plan(db, plan)
            _enqueue_progress(db, progress)
            # 编排结果也落进那条会话：Tina 里能翻到「过去生成的编排」（幂等，见方法注释）
            self._sync_plan_message(db, plan, levels)
        finally:
            db.close()

    def _chapter_label(self, db: Session, plan: ChapterStudyPlan) -> str:
        """章节名（会话标题 / 消息正文用）：空就退化成文档名，再不行「本章」。

        以前直接用 ``plan.chapter_title or plan.chapter_id``，目录没给标题时
        用户会在会话列表里看到一串 id，认不出这是哪一章。
        """
        title = (plan.chapter_title or "").strip()
        if title:
            return title
        document = db.get(Document, plan.document_id) if plan.document_id else None
        name = (getattr(document, "display_name", None) or "").strip()
        return name or "本章"

    def _chat_session_title(self, db: Session, plan: ChapterStudyPlan) -> str:
        """计划专属会话的标题：``关卡学习 · {章节名}``，绝不出现 chapter_id。

        章节名缺失时用文档名兜底；文档也查不到就只写「关卡学习」。
        """
        label = self._chapter_label(db, plan)
        if label == "本章":
            return "关卡学习"
        return f"关卡学习 · {label}"[:200]

    def _ensure_chat_session(self, db: Session, plan: ChapterStudyPlan) -> Optional[str]:
        """给计划建一条 Tina 会话（学习页右侧挂它），失败不影响计划生成。

        会话走 chat_service.create_session，不另造表；标题见 _chat_session_title。
        """
        try:
            from .chat import chat_service

            session = chat_service.create_session(
                # kind="study"：历史会话列表按它分成「对话 / 学习关卡」两组
                db, title=self._chat_session_title(db, plan), kind="study"
            )
            return session.id
        except Exception as exc:  # 会话建不出来不该让整份计划失败
            logger.warning("关卡学习：创建 Tina 会话失败 plan=%s: %s", plan.id, exc)
            return None

    # ---- 编排结果 → Tina 会话里的那条结构化消息 ----

    def _plan_message_payload(
        self, db: Session, plan: ChapterStudyPlan, levels: list[dict]
    ) -> dict:
        """编排结果的结构化卡片数据（前端按 ``payload.type == "study_plan"`` 渲染）。

        字段名是前端契约，别改::

            {"type": "study_plan", "plan_id", "document_id", "chapter_id",
             "chapter_title", "level_count",
             "levels": [{"index", "title", "points", "doubts", "question_count"}],
             "model"}

        ``chapter_title`` 已做兜底（章节名为空时给文档名），前端直接显示即可；
        ``model`` 说明这份编排是谁做的（agent-selection / llm-keypoints / rule-based）。
        """
        items: list[dict] = []
        for idx, level in enumerate(levels):
            if not isinstance(level, dict):
                continue
            kp = level.get("knowledge_point") or {}
            points = [
                str(p).strip() for p in (kp.get("points") or []) if str(p or "").strip()
            ]
            doubts = [
                {"id": str(d.get("id")), "label": str(d.get("label") or "")}
                for d in (kp.get("doubts") or [])
                if isinstance(d, dict) and str(d.get("id") or "").strip()
            ]
            items.append({
                "index": idx,
                "title": str(kp.get("title") or "").strip(),
                "points": points,
                "doubts": doubts,
                "question_count": len(level.get("question_ids") or []),
            })
        return {
            "type": STUDY_PLAN_MESSAGE_TYPE,
            "plan_id": plan.id,
            "document_id": plan.document_id,
            "chapter_id": plan.chapter_id,
            "chapter_title": self._chapter_label(db, plan),
            "level_count": len(items),
            "levels": items,
            "model": plan.model or "",
        }

    def _plan_message_content(
        self, db: Session, plan: ChapterStudyPlan, levels: list[dict]
    ) -> str:
        """给用户看的一句话摘要（不是说明书，别写成功能清单）。"""
        label = self._chapter_label(db, plan)
        counts = [
            len(level.get("question_ids") or [])
            for level in levels
            if isinstance(level, dict)
        ]
        if not counts:
            return f"「{label}」还没排出关卡。"
        low, high = min(counts), max(counts)
        per_level = f"每关 {low} 道题" if low == high else f"每关 {low}~{high} 道题"
        return f"把「{label}」排成了 {len(counts)} 关，{per_level}，一共 {sum(counts)} 道。"

    def _find_plan_message(
        self, db: Session, session_id: str, plan_id: str
    ) -> Optional[ChatMessage]:
        """会话里已经写过的「本计划」那条消息（幂等用）。

        payload 是 JSON 文本列，SQLite 没有 JSON 查询，所以只把该会话里带
        payload 的消息捞出来逐条解析——一条计划的会话消息很少，代价可忽略。
        """
        rows = (
            db.query(ChatMessage)
            .filter(ChatMessage.session_id == session_id, ChatMessage.payload.isnot(None))
            .order_by(ChatMessage.created_at.asc(), ChatMessage.id.asc())
            .all()
        )
        for row in rows:
            try:
                data = json.loads(row.payload or "")
            except (TypeError, ValueError):
                continue
            if (
                isinstance(data, dict)
                and data.get("type") == STUDY_PLAN_MESSAGE_TYPE
                and str(data.get("plan_id") or "") == plan_id
            ):
                return row
        return None

    def _sync_plan_message(
        self, db: Session, plan: ChapterStudyPlan, levels: list[dict]
    ) -> Optional[str]:
        """把编排结果写进计划专属 Tina 会话，返回消息 id。

        **幂等**：同一会话里已有 ``plan_id`` 相同的 study_plan 消息就原地更新
        （content + payload），不再追加——重复生成/重复调度不该让 Tina 里堆一串
        一模一样的卡片。会话被用户删了（chat_session_id 指向不存在的会话）就
        重建一条并写回计划。写消息失败只记日志：计划本身已经 ready，不影响做题。
        """
        try:
            session = (
                db.get(ChatSession, plan.chat_session_id) if plan.chat_session_id else None
            )
            if session is None:
                plan.chat_session_id = self._ensure_chat_session(db, plan)
                db.commit()
                session = (
                    db.get(ChatSession, plan.chat_session_id)
                    if plan.chat_session_id
                    else None
                )
            if session is None:
                return None

            content = self._plan_message_content(db, plan, levels)
            payload_json = json.dumps(
                self._plan_message_payload(db, plan, levels), ensure_ascii=False
            )
            message = self._find_plan_message(db, session.id, plan.id)
            if message is None:
                message = ChatMessage(
                    session_id=session.id,
                    role=PLAN_MESSAGE_ROLE,
                    content=content,
                    payload=payload_json,
                )
                db.add(message)
            else:
                message.content = content
                message.payload = payload_json
            # 会话列表按 updated_at 排序：有新内容就顶到前面
            session.updated_at = datetime.now(timezone.utc)
            db.commit()
            db.refresh(message)
            logger.info(
                "关卡学习：编排已写进 Tina 会话 plan=%s session=%s message=%s",
                plan.id,
                session.id,
                message.id,
            )
            return message.id
        except Exception as exc:
            db.rollback()
            logger.warning("关卡学习：写会话消息失败 plan=%s: %s", plan.id, exc)
            return None

    def _needs_generation(self, plan_id: str) -> bool:
        """这份计划还要不要（重新）跑编排：只有 pending/generating 才需要。"""
        db = SessionLocal()
        try:
            plan = db.get(ChapterStudyPlan, plan_id)
            return plan is not None and plan.status in ("pending", "generating")
        finally:
            db.close()

    def schedule_generation(self, plan_id: str):
        """接口里调用：在事件循环内挂后台 task 立即返回，前端轮询 status。

        同一份计划同时只会有一个编排任务（重复点「学习这一章」不会重复编排）；
        已经 ready / failed 的计划不再重新生成。
        """
        if plan_id in _running:
            logger.info("关卡学习：计划正在生成，跳过重复调度 plan=%s", plan_id)
            return None
        if not self._needs_generation(plan_id):
            return None
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            _running.add(plan_id)
            try:
                asyncio.run(self.generate_plan(plan_id))
            finally:
                _running.discard(plan_id)
            return None
        _running.add(plan_id)
        task = loop.create_task(self.generate_plan(plan_id))
        # 保存强引用，否则可能在跑完前被 GC
        _tasks.add(task)

        def _release(t: asyncio.Task) -> None:
            _running.discard(plan_id)
            _tasks.discard(t)

        task.add_done_callback(_release)
        return task

    # ---- 读取 ----

    def _levels(self, plan: ChapterStudyPlan) -> list[dict]:
        if not plan.plan_json:
            return []
        try:
            data = json.loads(plan.plan_json)
        except (TypeError, ValueError):
            return []
        levels = data.get("levels") if isinstance(data, dict) else None
        if not isinstance(levels, list):
            return []
        return [lv for lv in levels if isinstance(lv, dict)]

    def _get_plan(self, db: Session, plan_id: str) -> ChapterStudyPlan:
        plan = db.get(ChapterStudyPlan, plan_id)
        if plan is None:
            raise NotFoundError("学习路径不存在")
        return plan

    def _state(
        self, plan: ChapterStudyPlan, progress: ChapterStudyPlanProgress | None
    ) -> dict:
        levels = self._levels(plan)
        total = len(levels)
        current = int(getattr(progress, "current_level", 0) or 0) if progress else 0
        current = max(0, min(current, max(0, total - 1)))
        return {
            "current_level": current,
            "queue": _loads_list(progress.queue_json) if progress else [],
            "cleared": _loads_list(progress.cleared_json) if progress else [],
            "attempts": _loads_dict(progress.attempts_json) if progress else {},
            "doubts": _loads_doubts(progress.doubts_json) if progress else {},
            "status": (progress.status if progress and progress.status else "active"),
            "session_id": progress.session_id if progress else None,
            "level_total": total,
        }

    def _progress_out(self, state: dict) -> dict:
        queue = state["queue"]
        completed = state["status"] == "completed"
        return {
            "current_level": state["current_level"],
            "level_total": state["level_total"],
            "cleared_levels": state["level_total"] if completed else state["current_level"],
            "status": state["status"],
            "queue": queue,
            "cleared": state["cleared"],
            "attempts": state["attempts"],
            # {关卡下标: {疑惑点 id / "free": [{question, answer, at}]}}，刷新后还在
            "doubts": state.get("doubts") or {},
            "remaining": len(queue),
            # 队列空 = 本关还没点「我记住了」（或刚通关，等下一关的要点展示）
            "awaiting_knowledge": (not completed) and (not queue),
            "next_question_id": queue[0] if queue and not completed else None,
        }

    def _question_payload(
        self, db: Session, question_id: str, document_id: Optional[str]
    ) -> Optional[dict]:
        """一道题的渲染数据（结构与刷题页的 QuizSessionQuestion 对齐）。"""
        gq = db.get(GlobalQuestion, question_id)
        if gq is None:
            # 本地没有副本（例如计划/题目从云端同步下来、本地题库还没拉全）：
            # 兜底读云端单题，避免计划里明明排了题、点进去却显示「这一关还没有题目」。
            cloud_q = None
            try:
                from . import cloud_read

                cloud_q = cloud_read.get_question(db, question_id)
            except Exception:  # noqa: BLE001 - 云端不可用按本地缺失处理
                logger.info("关卡学习：云端取题失败 question=%s", question_id, exc_info=True)
            if not isinstance(cloud_q, dict) or not cloud_q.get("id"):
                return None
            image_base = document_image_base(document_id)
            options = cloud_q.get("options")
            if isinstance(options, str):
                try:
                    options = json.loads(options)
                except (TypeError, ValueError):
                    options = None
            item = {
                "question_id": str(cloud_q.get("id")),
                "order_index": 0,
                "stem": absolutize_image_refs(str(cloud_q.get("stem") or ""), image_base),
                "question_type": cloud_q.get("question_type") or "single_choice",
                "options": options,
                "source_type": cloud_q.get("source_type") or "ai_generated",
                "html_content": cloud_q.get("html_content"),
                "answer_params": cloud_q.get("answer_params"),
                "material_id": cloud_q.get("material_id"),
                "sub_index": cloud_q.get("sub_index"),
                "answered": False,
            }
            from ..plugins.hooks import emit_entity

            item = emit_entity("question", item)
            return item
        image_base = document_image_base(document_id)
        item = {
            "question_id": gq.id,
            "order_index": 0,
            "stem": absolutize_image_refs(gq.stem or "", image_base),
            "question_type": gq.question_type,
            "options": json.loads(gq.options) if gq.options else None,
            "source_type": gq.source_type,
            "html_content": gq.html_content,
            "answer_params": gq.answer_params,
            "material_id": gq.material_id,
            "sub_index": gq.sub_index,
            "answered": False,
        }
        from ..plugins.hooks import emit_entity

        item = emit_entity("question", item)
        from .question import question_service

        question_service.attach_materials(db, [item])
        # 注意：question.presented **不在这里发**（F10-3）。_question_payload 被
        # plan_out 序列化复用（计划列表/轮询会调用），序列化 ≠ 用户看到题。
        # 真正的展示点在 remembered / reset_level / answer（见 _emit_plan_question_presented）。
        return item

    def _emit_plan_question_presented(
        self, plan: ChapterStudyPlan, out: Optional[dict], *, trigger: str = "plan_level"
    ) -> None:
        """关卡发题时投递 ``question.presented``（F10-3；只通知、异步）。

        按 ``(plan_id, question_id)`` 去重：重复点「我记住了」/刷新/重试同一题
        不会反复发（N-5）。
        """
        next_question = (out or {}).get("next_question") or {}
        question_id = str(next_question.get("question_id") or "")
        if not question_id:
            return
        key = (str(plan.id), question_id)
        with _plan_presented_lock:
            if key in _plan_presented_seen:
                return
            _plan_presented_seen[key] = None
            while len(_plan_presented_seen) > _PLAN_PRESENTED_MAX:
                _plan_presented_seen.popitem(last=False)
        try:
            from ..plugins import events

            events.emit_async(
                "question.presented",
                {
                    "question_id": question_id,
                    "question_type": str(next_question.get("question_type") or ""),
                    "document_id": plan.document_id,
                    "session_id": None,
                    "source": "study_plan",
                    "trigger": trigger,
                },
            )
        except Exception:  # noqa: BLE001 - 事件投递绝不能影响关卡接口
            logger.warning(
                "投递 question.presented 失败 question=%s", question_id, exc_info=True
            )

    def _cloud_progress(self, db: Session, plan_id: str, local=None):
        """云端进度（B 方案：以云端为准）；拿不到就用本地行。

        ``local`` 传入本地 ORM 进度时做一次新旧比较：进度上云是 0.5s 防抖后台推送，
        刚答完题的瞬间云端还是旧队列，若直接拿云端覆盖，会回滚到上一题/空队列
        （表现为「答完又出现同一题」「这一关还没开始」「不在本关队列」）。
        云端比本地旧时返回 None，调用方回退本地。
        """
        try:
            from .cloud_read import list_progress

            cloud = list_progress(db, plan_id=plan_id)
            rows = (cloud or {}).get("progress") or []
            rows = [row for row in rows if isinstance(row, dict)]
            if rows:
                shims = [_ProgressShim(row) for row in rows]
                latest = max(
                    shims,
                    key=lambda item: _progress_ts(item.updated_at) or -1.0,
                )
                if local is not None:
                    cloud_ts = _progress_ts(latest.updated_at)
                    local_ts = _progress_ts(getattr(local, "updated_at", None))
                    # 云端时间戳缺失（旧记录没带 updated_at）或与本地相同，都无法证明
                    # 云端比本地新：本地刚写完（如答题 _save）时应以本地为准。
                    # 只有云端时间戳明确更新时才用云端（多设备场景）。
                    if local_ts is not None and (cloud_ts is None or local_ts >= cloud_ts):
                        return None
                return latest
        except Exception:  # noqa: BLE001 - 云端不可用就用本地
            logger.info("读云端进度失败 plan=%s", plan_id, exc_info=True)
        return None

    def plan_out(
        self,
        db: Session,
        plan: ChapterStudyPlan,
        *,
        progress=None,
    ) -> dict:
        """计划 + 进度 + 当前关卡 + 当前该做的题（前端一个请求就能渲染）。

        ``progress`` 传入本次刚写入的进度时直接用这一份，不再回读云端：进度上云是
        异步防抖推送，刚答完题立刻回读仍是旧队列，会把「下一题」回滚成刚答完的原题。
        """
        levels = self._levels(plan)
        if progress is None:
            local_progress = db.get(ChapterStudyPlanProgress, plan.id)
            progress = self._cloud_progress(db, plan.id, local=local_progress) or local_progress
        state = self._state(plan, progress)
        out = {
            "id": plan.id,
            "document_id": plan.document_id,
            "chapter_id": plan.chapter_id,
            "chapter_title": plan.chapter_title,
            "status": plan.status,
            "phase": plan.phase,
            "model": plan.model,
            "error": plan.error,
            "created_at": _iso(plan.created_at),
            "updated_at": _iso(plan.updated_at),
            # 学习页右侧直接挂这个 Tina 会话（生成成功时建好）
            "chat_session_id": plan.chat_session_id,
            "levels": levels,
            "progress": None,
            "level": None,
            "next_question": None,
            "completed": False,
        }
        if plan.status != "ready":
            return out

        completed = state["status"] == "completed"
        out["completed"] = completed
        # 进阶挑战是否也过了：过了就在「已学完」胶囊尾巴上点一笔橙黄
        out["advanced_completed"] = bool(getattr(progress, "advanced_completed", False))
        out["progress"] = self._progress_out(state)
        if not completed and 0 <= state["current_level"] < len(levels):
            level = levels[state["current_level"]]
            qids = [str(q) for q in (level.get("question_ids") or [])]
            out["level"] = {**level, "question_ids": qids, "question_count": len(qids)}
            if state["queue"]:
                out["next_question"] = self._question_payload(
                    db, state["queue"][0], plan.document_id
                )
        return out

    def get_plan(self, db: Session, plan_id: str) -> dict:
        return self.plan_out(db, self._get_plan(db, plan_id))

    def _mark_basic_advanced_completed(
        self, db: Session, advanced_plan: ChapterStudyPlan
    ) -> None:
        """进阶计划通关 → 把**同章的基础计划**标成「进阶也过了」。

        UI 上「已学完 · 进阶」的橙黄尾巴读的是基础计划的 ``advanced_completed``；
        进阶挑战自己那份计划的进度是独立的，通关后要把这个结果回写到基础计划上。
        失败只记 warning：这只是个展示标记，不能影响通关。
        """
        try:
            target = self._canonical_chapter_id(
                db, advanced_plan.document_id, advanced_plan.chapter_id
            )
            rows = (
                db.query(ChapterStudyPlan)
                .filter(
                    ChapterStudyPlan.document_id == advanced_plan.document_id,
                    ChapterStudyPlan.id != advanced_plan.id,
                )
                .all()
            )
            for p in rows:
                if (getattr(p, "kind", None) or "basic") != "basic":
                    continue
                if self._canonical_chapter_id(db, p.document_id, p.chapter_id) != target:
                    continue
                prog = db.get(ChapterStudyPlanProgress, p.id)
                if prog is None or getattr(prog, "advanced_completed", False):
                    continue
                prog.advanced_completed = True
                db.commit()
                logger.info(
                    "进阶挑战通关：基础计划 plan=%s 标记 advanced_completed（进阶 plan=%s）",
                    p.id,
                    advanced_plan.id,
                )
        except Exception:
            logger.warning(
                "进阶挑战通关：回写基础计划失败（不影响通关）", exc_info=True
            )

    def plan_history(self, db: Session, plan_id: str) -> dict:
        """一章的学习记录：按关卡分组，每关带知识点 + 每道题的作答明细。

        数据来自 QuizAnswer（每答一次一行：结果 / 耗时 / 时间）+ 计划里的关卡结构。
        学完的章节点「查看学习」看它 —— 回顾哪道题花了多久、错了几次。
        """
        plan = self._get_plan(db, plan_id)
        levels = []
        if plan.plan_json:
            try:
                levels = json.loads(plan.plan_json).get("levels") or []
            except ValueError:
                levels = []

        # 这一章所有作答（按题目聚合：次数、总耗时、最后一次的结果与时间）
        qids = [
            str(q)
            for lv in levels
            for q in (lv.get("question_ids") or [])
            if str(q).strip()
        ]
        answers_by_qid: dict[str, list] = {}
        seen_answer_ids: set[str] = set()
        if qids:
            rows = (
                db.query(QuizAnswer)
                .filter(QuizAnswer.question_id.in_(qids))
                .order_by(QuizAnswer.answered_at.asc())
                .all()
            )
            for row in rows:
                answer_id = str(row.id or "").strip()
                if answer_id:
                    seen_answer_ids.add(answer_id)
                answers_by_qid.setdefault(str(row.question_id), []).append(row)

        # 云优先：把云端的做题记录合并进来（另一台设备做的题这里也要看到）。
        # 同一 answer.id 可能同时存在本地缓存和云端，只能统计一次。
        # 云端不可用时保持本地结果，不影响历史页打开。
        try:
            from .cloud_read import list_progress

            cloud = list_progress(db)
            if cloud:
                wanted = set(qids)
                for item in cloud.get("quiz_answers") or []:
                    qid = str(item.get("question_id") or "")
                    if qid not in wanted:
                        continue
                    answer = _CloudAnswer(item)
                    answer_id = str(answer.id or "").strip()
                    if answer_id and answer_id in seen_answer_ids:
                        continue
                    if answer_id:
                        seen_answer_ids.add(answer_id)
                    answers_by_qid.setdefault(qid, []).append(answer)
                for qid in answers_by_qid:
                    answers_by_qid[qid].sort(key=_answer_sort_key)
        except Exception:  # noqa: BLE001 - 云端读失败不能挡住历史页
            logger.warning("历史页合并云端做题记录失败 plan=%s", plan_id, exc_info=True)

        # 题目详情（题干 + 难度）
        gq_map = {}
        if qids:
            for gq in db.query(GlobalQuestion).filter(GlobalQuestion.id.in_(qids)).all():
                gq_map[str(gq.id)] = gq

        out_levels = []
        total_seconds = 0
        total_answers = 0
        for idx, lv in enumerate(levels):
            kp = lv.get("knowledge_point") or {}
            questions = []
            for qid in [str(q) for q in (lv.get("question_ids") or [])]:
                gq = gq_map.get(qid)
                attempts = answers_by_qid.get(qid, [])
                spent = sum(int(getattr(a, "time_spent_seconds", 0) or 0) for a in attempts)
                total_seconds += spent
                total_answers += len(attempts)
                last = attempts[-1] if attempts else None
                questions.append(
                    {
                        "question_id": qid,
                        "stem": (gq.stem or "")[:160] if gq else "",
                        "question_type": (gq.question_type if gq else "") or "",
                        "difficulty": getattr(gq, "difficulty", None) if gq else None,
                        "attempts": len(attempts),
                        "spent_seconds": spent,
                        "status": (last.status if last else "") or "",
                        "last_answered_at": _iso(last.answered_at) if last and last.answered_at else None,
                    }
                )
            out_levels.append(
                {
                    "index": idx,
                    "title": kp.get("title") or f"第 {idx + 1} 关",
                    "points": kp.get("points") or [],
                    "questions": questions,
                }
            )

        return {
            "plan_id": plan.id,
            "chapter_title": plan.chapter_title,
            "document_id": plan.document_id,
            "completed": bool(
                (db.get(ChapterStudyPlanProgress, plan.id) or None)
                and (db.get(ChapterStudyPlanProgress, plan.id).status or "") == "completed"
            ),
            "levels": out_levels,
            "summary": {
                "level_count": len(out_levels),
                "question_count": sum(len(lv["questions"]) for lv in out_levels),
                "answer_count": total_answers,
                "total_seconds": total_seconds,
            },
        }

    def list_plans(self, db: Session, document_id: Optional[str] = None) -> dict:
        """学习路径列表（「学习」首页 + 文档内续做入口）。

        - 传 document_id：只列该文档（沿用旧的 created_at desc 顺序）；
        - 不传：列全部计划，按 updated_at desc（最近动过的排前面）。

        每项除 plan_out 的字段外补 ``document_title``；``progress`` 一定有值
        （还没生成好的计划给 ``{current_level, level_total, status, remaining}`` 全 0），
        前端列表页不用判空。
        """
        query = db.query(ChapterStudyPlan)
        doc_id = str(document_id or "").strip()
        if doc_id:
            rows = (
                query.filter(ChapterStudyPlan.document_id == doc_id)
                .order_by(ChapterStudyPlan.created_at.desc())
                .all()
            )
        else:
            rows = query.order_by(ChapterStudyPlan.updated_at.desc()).all()
        if not rows:
            return {"plans": []}

        titles = self._document_titles(db, {plan.document_id for plan in rows})
        plans: list[dict] = []
        for plan in rows:
            item = self.plan_out(db, plan)
            item["document_title"] = titles.get(plan.document_id)
            if not item.get("progress"):
                # 还没 ready 的计划：给列表页一份最小进度，字段名与 ready 时一致
                progress = db.get(ChapterStudyPlanProgress, plan.id)
                item["progress"] = self._summary_progress(plan, progress)
            plans.append(item)
        return {"plans": plans}

    def _summary_progress(
        self, plan: ChapterStudyPlan, progress: ChapterStudyPlanProgress | None
    ) -> dict:
        """列表页用的进度摘要（只有首页要看的四个字段）。"""
        state = self._state(plan, progress)
        return {
            "current_level": state["current_level"],
            "level_total": state["level_total"],
            "status": state["status"],
            "remaining": len(state["queue"]),
        }

    def _document_titles(self, db: Session, document_ids: set[str]) -> dict[str, str]:
        """document_id → 标题。documents 表的标题列是 ``display_name``（没有 name 列）。"""
        ids = [i for i in document_ids if i]
        if not ids:
            return {}
        rows = (
            db.query(Document.id, Document.display_name)
            .filter(Document.id.in_(ids))
            .all()
        )
        return {r[0]: (r[1] or "") for r in rows}

    # ---- 做题 ----

    def _require_ready(self, db: Session, plan_id: str) -> tuple[ChapterStudyPlan, ChapterStudyPlanProgress, dict]:
        plan = self._get_plan(db, plan_id)
        if plan.status == "failed":
            raise AppError(plan.error or "学习路径生成失败，请重新生成")
        if plan.status != "ready":
            raise AppError("学习路径还在生成中，稍等一下")
        levels = self._levels(plan)
        if not levels:
            raise AppError("学习路径还没有关卡")
        progress = db.get(ChapterStudyPlanProgress, plan.id)
        is_new = progress is None
        if progress is None:
            progress = ChapterStudyPlanProgress(
                plan_id=plan.id,
                current_level=0,
                queue_json="[]",
                cleared_json="[]",
                attempts_json="{}",
                status="active",
            )
            db.add(progress)

        # 展示以云端为准，写回也必须从同一份进度开始，否则会用本地旧队列/疑惑
        # 覆盖另一台设备的新进度。shim 只是 DTO，不能 flush/commit；逐字段复制到
        # 本地 ORM 行，后续 _save / _append_doubt 仍只处理真正的 ORM 对象。
        cloud = self._cloud_progress(db, plan.id, local=progress)
        if cloud is not None:
            for field in (
                "current_level",
                "queue_json",
                "cleared_json",
                "attempts_json",
                "doubts_json",
                "status",
                "advanced_completed",
                "session_id",
            ):
                setattr(progress, field, getattr(cloud, field))
        if is_new or cloud is not None:
            db.commit()
            db.refresh(progress)
        return plan, progress, self._state(plan, progress)

    def _save(self, db: Session, progress: ChapterStudyPlanProgress, state: dict) -> None:
        progress.current_level = int(state["current_level"])
        progress.queue_json = json.dumps(state["queue"], ensure_ascii=False)
        progress.cleared_json = json.dumps(state["cleared"], ensure_ascii=False)
        progress.attempts_json = json.dumps(state["attempts"], ensure_ascii=False)
        progress.status = state["status"]
        progress.session_id = state.get("session_id")
        db.commit()
        _enqueue_progress(db, progress)

    def remembered(self, db: Session, plan_id: str) -> dict:
        """用户点「我记住了」：把本关题目排进队列，返回第一道题。"""
        plan, progress, state = self._require_ready(db, plan_id)
        if state["status"] == "completed":
            return self.plan_out(db, plan, progress=progress)
        levels = self._levels(plan)
        level = levels[state["current_level"]]
        if not state["queue"]:
            state["queue"] = [str(q) for q in (level.get("question_ids") or [])]
            state["cleared"] = []
            state["attempts"] = {}
            self._save(db, progress, state)
        out = self.plan_out(db, plan, progress=progress)
        # F10：队列刚生成 → 用户看到第一道题 = 真展示
        self._emit_plan_question_presented(plan, out, trigger="plan_level")
        return out

    def reset_level(self, db: Session, plan_id: str) -> dict:
        """重来本关：队列恢复成关卡原始顺序，换一场会话记新一轮作答。"""
        plan, progress, state = self._require_ready(db, plan_id)
        if state["status"] == "completed":
            raise AppError("这份学习路径已经全部通关")
        levels = self._levels(plan)
        level = levels[state["current_level"]]
        state["queue"] = [str(q) for q in (level.get("question_ids") or [])]
        state["cleared"] = []
        state["attempts"] = {}
        state["session_id"] = None
        self._save(db, progress, state)
        out = self.plan_out(db, plan, progress=progress)
        # F10：重来本关后重新发第一题 = 真展示
        self._emit_plan_question_presented(plan, out, trigger="plan_level")
        return out

    def _session_for_attempt(
        self,
        db: Session,
        plan: ChapterStudyPlan,
        progress: ChapterStudyPlanProgress,
        level: dict,
        question_id: str,
    ) -> QuizSession:
        """每次作答都要落一条 QuizAnswer，而 quiz_answers 有 (session_id, question_id)
        唯一约束 —— 同一道题在同一场会话里只能记一条。所以：
        沿用本计划的会话；如果这道题已经在里面答过了，就换一场新会话，
        这样「答错 → 重排 → 再答对」两笔记录都在库里。
        """
        session = db.get(QuizSession, progress.session_id) if progress.session_id else None
        if session is not None:
            answered = (
                db.query(QuizAnswer)
                .filter_by(session_id=session.id, question_id=question_id)
                .first()
            )
            if answered is not None:
                session = None
        base_title = self._chat_session_title(db, plan)

        if session is None:
            session = QuizSession(
                document_id=plan.document_id,
                title=base_title[:200],
                status="active",
                mode="instant",
            )
            db.add(session)
            db.flush()
            progress.session_id = session.id

        have = {
            r[0]
            for r in db.query(QuizSessionQuestion.question_id)
            .filter(QuizSessionQuestion.session_id == session.id)
            .all()
        }
        next_index = len(have)
        for qid in [str(q) for q in (level.get("question_ids") or [])]:
            if qid in have:
                continue
            db.add(
                QuizSessionQuestion(
                    session_id=session.id, question_id=qid, order_index=next_index
                )
            )
            have.add(qid)
            next_index += 1
        db.commit()
        return session

    # ---- 作答幂等（Issue #20 P1-3）----

    @staticmethod
    def _answer_signature(
        question_id: str,
        user_answer: Optional[str],
        status_hint: Optional[str],
        stuck_reason: Optional[str] = None,
    ) -> str:
        """一次提交的归一化签名：题 id + 答案 + 状态提示 + 卡住原因。"""
        payload = json.dumps(
            {
                "question_id": str(question_id or ""),
                "user_answer": "" if user_answer is None else str(user_answer),
                "status_hint": str(status_hint or ""),
                "stuck_reason": str(stuck_reason or ""),
            },
            ensure_ascii=False,
            sort_keys=True,
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    @staticmethod
    def _attempt_age_seconds(row: ChapterStudyPlanAttempt) -> Optional[float]:
        ts = getattr(row, "created_at", None)
        if ts is None:
            return None
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        return (datetime.now(timezone.utc) - ts).total_seconds()

    def _find_replay_attempt(
        self,
        db: Session,
        *,
        plan_id: str,
        question_id: str,
        attempt_id: Optional[str],
        answer_hash: str,
        state: dict,
    ) -> Optional[ChapterStudyPlanAttempt]:
        """找到可幂等回放的已提交记录；找不到返回 None。"""
        if attempt_id:
            row = (
                db.query(ChapterStudyPlanAttempt)
                .filter(
                    ChapterStudyPlanAttempt.plan_id == plan_id,
                    ChapterStudyPlanAttempt.attempt_id == attempt_id,
                )
                .order_by(ChapterStudyPlanAttempt.created_at.desc())
                .first()
            )
            if row is None or str(row.question_id) != str(question_id):
                return None
            return None if row.answer_status == "processing" else row
        # 旧客户端 / 不带幂等键：按「同题 + 同答案 + 短时间」识别最近一次提交的重试
        row = (
            db.query(ChapterStudyPlanAttempt)
            .filter(
                ChapterStudyPlanAttempt.plan_id == plan_id,
                ChapterStudyPlanAttempt.question_id == question_id,
                ChapterStudyPlanAttempt.answer_hash == answer_hash,
                ChapterStudyPlanAttempt.answer_status != "processing",
            )
            .order_by(ChapterStudyPlanAttempt.created_at.desc())
            .first()
        )
        if row is None:
            return None
        age = self._attempt_age_seconds(row)
        if age is None or age > RECENT_ATTEMPT_WINDOW_SECONDS:
            return None
        queue = [str(q) for q in (state.get("queue") or [])]
        if row.answer_status == "correct":
            # 下一关又出现同一道题时它是待答题，属于新的作答而不是重试
            return None if question_id in queue else row
        # 答错 / partial / unknown：题还在本轮队列里才算重试；已过关/通关不再回放
        return row if question_id in queue else None

    def _replay_answer(
        self,
        db: Session,
        plan: ChapterStudyPlan,
        progress: ChapterStudyPlanProgress,
        state: dict,
        row: ChapterStudyPlanAttempt,
    ) -> dict:
        """按第一次提交的结果幂等返回（不改队列/不重复判题）。"""
        out = self.plan_out(db, plan, progress=progress)
        try:
            saved = json.loads(row.result_json or "{}")
        except (TypeError, ValueError):
            saved = {}
        answer = dict(saved) if isinstance(saved, dict) else {}
        if answer.get("status") == "correct":
            answer["original_status"] = "correct"
            answer["status"] = "already_answered"
        answer["already_answered"] = True
        answer.setdefault("question_id", row.question_id)
        out["answer"] = answer
        out["level_cleared"] = bool(row.level_cleared)
        out["plan_completed"] = bool(row.plan_completed) or state.get("status") == "completed"
        out["next_question_id"] = (out.get("progress") or {}).get("next_question_id")
        return out

    def _claim_attempt(
        self,
        db: Session,
        *,
        plan_id: str,
        attempt_id: str,
        question_id: str,
        answer_hash: str,
    ) -> tuple[Optional[ChapterStudyPlanAttempt], Optional[ChapterStudyPlanAttempt]]:
        """为带 attempt_id 的提交占位，避免并发重复处理。

        返回 (claim_row, replay_row)：拿到占位返回 (row, None)；
        发现同 key 已完成/正在处理返回 (None, done_row)。
        """
        deadline = time.time() + 10.0
        while True:
            existing = (
                db.query(ChapterStudyPlanAttempt)
                .filter(
                    ChapterStudyPlanAttempt.plan_id == plan_id,
                    ChapterStudyPlanAttempt.attempt_id == attempt_id,
                )
                .order_by(ChapterStudyPlanAttempt.created_at.desc())
                .first()
            )
            if existing is not None:
                if existing.answer_status != "processing":
                    return None, existing
                age = self._attempt_age_seconds(existing)
                if age is not None and age > 60:
                    # 上次处理中途崩溃留下的占位：删掉重来
                    try:
                        db.delete(existing)
                        db.commit()
                    except Exception:  # noqa: BLE001
                        db.rollback()
                    continue
                if time.time() >= deadline:
                    raise AppError("这次作答正在处理中，请稍后重试", status_code=503)
                time.sleep(0.1)
                db.expire_all()
                continue
            row = ChapterStudyPlanAttempt(
                plan_id=plan_id,
                attempt_id=attempt_id,
                question_id=question_id,
                answer_hash=answer_hash,
                answer_status="processing",
                result_json="{}",
            )
            db.add(row)
            try:
                db.commit()
                db.refresh(row)
                return row, None
            except IntegrityError:
                db.rollback()
                continue

    def _finish_attempt(
        self,
        db: Session,
        row: Optional[ChapterStudyPlanAttempt],
        *,
        plan_id: str,
        question_id: str,
        answer_hash: str,
        result: dict,
        answer_status: str,
        level_cleared: bool,
        plan_completed: bool,
    ) -> None:
        if row is None:
            row = ChapterStudyPlanAttempt(
                plan_id=plan_id,
                attempt_id=None,
                question_id=question_id,
                answer_hash=answer_hash,
            )
            db.add(row)
        row.answer_status = str(answer_status or "wrong")
        row.level_cleared = bool(level_cleared)
        row.plan_completed = bool(plan_completed)
        row.result_json = json.dumps(result or {}, ensure_ascii=False, default=str)
        try:
            db.commit()
        except Exception:  # noqa: BLE001 - 幂等记录失败不影响本次作答结果
            db.rollback()
            logger.warning("关卡学习：记录作答提交失败 plan=%s", plan_id, exc_info=True)

    async def answer(
        self,
        db: Session,
        plan_id: str,
        *,
        question_id: str,
        user_answer: Optional[str],
        status_hint: Optional[str] = None,
        stuck_reason: Optional[str] = None,
        time_spent_seconds: Optional[int] = None,
        attachments: Optional[list[str]] = None,
        attempt_id: Optional[str] = None,
    ) -> dict:
        """判题（复用 quiz_service）→ 按对错重排队列 → 返回下一题/过关状态。

        幂等：同一次提交（attempt_id 相同，或旧客户端短时间内同题同答案重试）
        直接返回第一次的结果，不重复判题、不重复写 QuizAnswer、不重复 attempts+1。
        """
        plan, progress, state = self._require_ready(db, plan_id)
        attempt_key = str(attempt_id or "").strip()[:64] or None
        answer_hash = self._answer_signature(
            question_id, user_answer, status_hint, stuck_reason
        )
        replay_row = self._find_replay_attempt(
            db,
            plan_id=plan.id,
            question_id=question_id,
            attempt_id=attempt_key,
            answer_hash=answer_hash,
            state=state,
        )
        if replay_row is not None:
            return self._replay_answer(db, plan, progress, state, replay_row)

        if state["status"] == "completed":
            out = self.plan_out(db, plan, progress=progress)
            out["answer"] = {
                "status": "already_completed",
                "question_id": question_id,
                "already_answered": True,
            }
            out["level_cleared"] = False
            out["plan_completed"] = True
            out["next_question_id"] = None
            return out
        if not state["queue"]:
            # 队列为空通常是刚过关/还没点「我记住了」；如果这道题其实刚答对过
            # （网络重试 / 连点），按幂等返回当前状态，不报错吓用户。
            if question_id in state["cleared"]:
                out = self.plan_out(db, plan, progress=progress)
                out["answer"] = {
                    "status": "already_answered",
                    "question_id": question_id,
                    "already_answered": True,
                }
                out["level_cleared"] = False
                out["plan_completed"] = False
                out["next_question_id"] = (out.get("progress") or {}).get("next_question_id")
                return out
            raise AppError("这一关还没开始，先点「我记住了」")
        if question_id not in state["queue"]:
            if question_id in state["cleared"]:
                # 重复提交已答对的题（连点 / 弱网重试）：幂等返回，别报「不在本关」
                out = self.plan_out(db, plan, progress=progress)
                out["answer"] = {
                    "status": "already_answered",
                    "question_id": question_id,
                    "already_answered": True,
                }
                out["level_cleared"] = False
                out["plan_completed"] = False
                out["next_question_id"] = (out.get("progress") or {}).get("next_question_id")
                return out
            raise AppError("这道题不在本关的待答队列里")

        claim_row: Optional[ChapterStudyPlanAttempt] = None
        if attempt_key:
            claim_row, existing_row = self._claim_attempt(
                db,
                plan_id=plan.id,
                attempt_id=attempt_key,
                question_id=question_id,
                answer_hash=answer_hash,
            )
            if existing_row is not None:
                return self._replay_answer(db, plan, progress, state, existing_row)

        levels = self._levels(plan)
        level = levels[state["current_level"]]
        session = self._session_for_attempt(db, plan, progress, level, question_id)

        try:
            result = await quiz_service.submit_answer(
                db,
                session,
                question_id,
                user_answer,
                status_hint,
                time_spent_seconds,
                None,
                attachments=attachments,
            )
        except Exception:
            # 判题失败：释放占位，同一个 attempt_id 可以重试
            if claim_row is not None:
                try:
                    db.delete(claim_row)
                    db.commit()
                except Exception:  # noqa: BLE001
                    db.rollback()
            raise
        status = str(result.get("status") or "wrong")

        queue = list(state["queue"])
        level_cleared = False
        chapter_completed = False
        if status == "correct":
            queue.remove(question_id)
            if question_id not in state["cleared"]:
                state["cleared"].append(question_id)
            state["queue"] = queue
            if not queue:
                level_cleared = True
                state["current_level"] = state["current_level"] + 1
                state["queue"] = []
                state["cleared"] = []
                state["attempts"] = {}
                state["session_id"] = None
                if state["current_level"] >= len(levels):
                    state["current_level"] = len(levels) - 1
                    state["status"] = "completed"
                    chapter_completed = True
        else:
            # 答错（含 partial）→ 随机插回后面的位置，直到答对才出队
            state["queue"] = reschedule_after_wrong(queue, question_id)
            state["attempts"][question_id] = int(state["attempts"].get(question_id) or 0) + 1

        self._save(db, progress, state)

        # 本章全部通关 → 目录里这章标「学习过」。
        # 资料页的「学习过 / 未学」、Tina 派任务的判断都读这个字段；
        # **不依赖 Tina 验收任务**：用户自己把关卡打完就算学过，不需要再走一遍验收。
        if chapter_completed:
            try:
                from .task import set_chapters_learned

                marked, mark_msg = set_chapters_learned(
                    db, plan.document_id, [plan.chapter_id], learned=True
                )
                if marked:
                    logger.info(
                        "关卡学习：目录里标记 %d 章学习过（%s）", marked, mark_msg
                    )
            except Exception:
                logger.warning(
                    "关卡学习：标记目录「学习过」失败（不影响通关）", exc_info=True
                )

            # 进阶计划通关 → 把同章的基础计划标成「进阶也过了」（橙黄尾巴）
            if (getattr(plan, "kind", None) or "basic") == "advanced":
                self._mark_basic_advanced_completed(db, plan)

        # 「我不会」和「我卡住了」在数据层是同一件事：都记一条卡住记录。
        # 区别只在原因——「我卡住了」带了用户选的原因（concept/apply/…），
        # 「我不会」没带，就按 unknown 落库。
        if status == "unknown":
            self._save_stuck(
                db,
                plan,
                question_id=question_id,
                reason=normalize_stuck_reason(stuck_reason) if stuck_reason else "unknown",
            )

        plan_completed = state["status"] == "completed"
        self._finish_attempt(
            db,
            claim_row,
            plan_id=plan.id,
            question_id=question_id,
            answer_hash=answer_hash,
            result=result,
            answer_status=status,
            level_cleared=level_cleared,
            plan_completed=plan_completed,
        )

        out = self.plan_out(db, plan, progress=progress)
        out["answer"] = result
        out["level_cleared"] = level_cleared
        out["plan_completed"] = plan_completed
        out["next_question_id"] = (out.get("progress") or {}).get("next_question_id")
        # F10：答完返回下一题 = 真展示（在 plan_out 之后单独发，序列化本身不发）
        self._emit_plan_question_presented(plan, out, trigger="plan_level")
        return out

    # ---- 卡住记录（「我卡住了」/「我不会」）----

    def _save_stuck(
        self,
        db: Session,
        plan: ChapterStudyPlan,
        *,
        question_id: Optional[str],
        reason: Optional[str],
    ) -> StudyPlanStuck:
        """写一条卡住记录（只追加）。"""
        row = StudyPlanStuck(
            plan_id=plan.id,
            question_id=str(question_id or "").strip() or None,
            reason=normalize_stuck_reason(reason),
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return row

    def record_stuck(
        self,
        db: Session,
        plan_id: str,
        *,
        question_id: Optional[str] = None,
        reason: Optional[str] = None,
    ) -> dict:
        """「我卡住了」：记下这道题卡在哪（概念没懂 / 不会做 / 看错算错 / 没思路）。

        返回 ``{ok, reason, attempts}``：attempts 是这道题在本关累计答错次数，
        前端据此决定要不要把难度降一档（0 说明还没答过）。
        """
        plan = self._get_plan(db, plan_id)
        row = self._save_stuck(db, plan, question_id=question_id, reason=reason)
        progress = db.get(ChapterStudyPlanProgress, plan.id)
        attempts = 0
        if progress is not None and row.question_id:
            attempts = int(_loads_dict(progress.attempts_json).get(row.question_id) or 0)
        return {"ok": True, "reason": row.reason, "attempts": attempts}

    def list_stuck(self, db: Session, plan_id: str, *, limit: int = 200) -> list[dict]:
        """某份计划的卡住记录（新的在前）。"""
        rows = (
            db.query(StudyPlanStuck)
            .filter(StudyPlanStuck.plan_id == plan_id)
            .order_by(StudyPlanStuck.created_at.desc())
            .limit(max(1, int(limit)))
            .all()
        )
        return [
            {
                "id": r.id,
                "plan_id": r.plan_id,
                "question_id": r.question_id,
                "reason": r.reason,
                "created_at": _iso(r.created_at),
            }
            for r in rows
        ]

    # ---- 答疑（「我有疑惑」）----

    async def _answer_doubt(
        self,
        db: Session,
        plan: ChapterStudyPlan,
        level: dict,
        doubt: Optional[dict],
        question: str,
    ) -> str:
        """就本关的一个概念回答学生（纯文本，不落库）。"""
        from ..core.llm import create_agent, predict_stream
        from ..core.prompts import render_prompt

        kp = level.get("knowledge_point") or {}
        points = [str(p) for p in (kp.get("points") or []) if str(p or "").strip()]
        chapter_text = await self._chapter_context(db, plan)

        # 本关题目题干（最多 3 道，截断）：学生常问「这题为什么这么选」
        stems: list[str] = []
        for qid in [str(q) for q in (level.get("question_ids") or [])][:3]:
            gq = db.get(GlobalQuestion, qid)
            if gq is not None and (gq.stem or "").strip():
                stems.append((gq.stem or "").strip()[:300])

        lines = [
            f"章节：{plan.chapter_title or plan.chapter_id}",
            f"本关知识点：{kp.get('title') or ''}",
        ]
        if points:
            lines.append("本关要点：\n- " + "\n- ".join(points[:6]))
        if kp.get("tip"):
            lines.append(f"关卡提示：{kp['tip']}")
        if doubt:
            lines.append(
                f"学生点开的概念：{doubt.get('label')}"
                + (f"（一般卡在：{doubt.get('why')}）" if doubt.get("why") else "")
            )
        lines.append(f"学生的问题：{question}")
        if stems:
            lines.append("本关的题目（供参考）：\n" + "\n".join(f"- {s}" for s in stems))
        if chapter_text:
            lines.append(f"章节原文片段：\n{chapter_text[:1500]}")

        agent = create_agent(system_prompt=render_prompt("study_plan/answer_doubt.md.j2"))
        text = ""
        async for chunk in predict_stream(agent, "\n\n".join(lines)):
            text += chunk.get("content", "") if isinstance(chunk, dict) else str(chunk)
        return text.strip()

    async def ask_doubt(
        self,
        db: Session,
        plan_id: str,
        *,
        level_index: Optional[int] = None,
        doubt_id: Optional[str] = None,
        question: Optional[str] = None,
    ) -> dict:
        """「我有疑惑」：就本关的某个疑惑插入点（或自由提问）向 Agent 提问。

        回答落到 ``progress.doubts_json``，所以关掉页面再回来还在。
        """
        plan, progress, state = self._require_ready(db, plan_id)
        levels = self._levels(plan)
        idx = state["current_level"] if level_index is None else int(level_index)
        if idx < 0 or idx >= len(levels):
            raise AppError("没有这一关")
        level = levels[idx]
        kp = level.get("knowledge_point") or {}

        doubt: Optional[dict] = None
        for item in kp.get("doubts") or []:
            if not isinstance(item, dict):
                continue
            if str(item.get("id") or "") == str(doubt_id or ""):
                doubt = item
                break
        if doubt_id and doubt is None:
            # 计划是旧的（还没生成疑惑插入点）或前端传错了，当自由提问处理
            doubt_id = None

        text = str(question or "").strip()
        if not text and doubt is not None:
            text = f"我不太懂「{doubt.get('label')}」，能讲清楚一点吗？"
        if not text:
            raise AppError("先说说你哪里不明白")
        if len(text) > 500:
            text = text[:500]

        if not self.enable_llm:
            raise AppError("答疑需要模型，当前已关闭")
        try:
            answer = await self._answer_doubt(db, plan, level, doubt, text)
        except Exception as exc:
            logger.warning("关卡学习：答疑失败 plan=%s: %s", plan_id, exc)
            raise AppError("答疑失败，稍后再试") from exc
        if not answer:
            raise AppError("这次没答上来，换个说法再问一次？")

        key = str(doubt.get("id")) if doubt is not None else "free"
        entry = self._append_doubt(db, progress, idx, key, text, answer)

        out = self.plan_out(db, plan, progress=progress)
        out["doubt"] = {"level_index": idx, "doubt_id": key, **entry}
        return out

    # ---- 答疑记录写入（「我有疑惑」与 Tina 回写共用同一条路）----

    MAX_DOUBT_ROUNDS = 5

    def _append_doubt(
        self,
        db: Session,
        progress: ChapterStudyPlanProgress,
        level_index: int,
        doubt_key: str,
        question: str,
        answer: str,
    ) -> dict:
        """把一轮答疑写进 ``progress.doubts_json``，返回这一轮记录。

        结构：{关卡下标: {疑惑点 id（或 "free"）: [{question, answer, at}]}}，
        同一概念最多留 ``MAX_DOUBT_ROUNDS`` 轮，避免 JSON 越滚越大。
        「我有疑惑」和 Tina 回写都走这里，别复制第二份实现。
        """
        doubts = _loads_doubts(progress.doubts_json)
        bucket = doubts.setdefault(str(int(level_index)), {})
        key = str(doubt_key or "free")
        entry = {
            "question": str(question or ""),
            "answer": str(answer or ""),
            "at": _iso(datetime.now(timezone.utc)) or "",
        }
        bucket[key] = [*(bucket.get(key) or []), entry][-self.MAX_DOUBT_ROUNDS:]
        progress.doubts_json = json.dumps(doubts, ensure_ascii=False)
        db.commit()
        _enqueue_progress(db, progress)
        return entry

    def record_doubt(
        self,
        db: Session,
        plan_id: str,
        *,
        level_index: Optional[int] = None,
        doubt_id: Optional[str] = None,
        question: str,
        answer: str = "",
    ) -> dict:
        """Tina 那边答完，把这一轮答疑回写进计划进度（同一份 doubts_json）。

        返回写入后的整条记录：``{level_index, doubt_id, question, answer, at}``。
        """
        plan, progress, state = self._require_ready(db, plan_id)
        levels = self._levels(plan)
        idx = state["current_level"] if level_index is None else int(level_index)
        if idx < 0 or idx >= len(levels):
            raise AppError("没有这一关")
        text = str(question or "").strip()
        if not text:
            raise AppError("答疑记录缺少问题")
        if len(text) > 500:
            text = text[:500]
        reply = str(answer or "").strip()
        if len(reply) > 4000:
            reply = reply[:4000]

        # 疑惑点 id 原样当 key：对得上计划里的插入点就是那个概念；对不上（Tina 自己
        # 起的概念名）也照样「一个概念一格」，5 轮上限照样生效
        key = str(doubt_id or "").strip() or "free"

        entry = self._append_doubt(db, progress, idx, key, text, reply)
        return {"level_index": idx, "doubt_id": key, **entry}


# 后台任务的强引用，避免被 GC
_tasks: set[asyncio.Task] = set()
# 正在编排中的计划 id：防止同一份计划被并发调度两次
_running: set[str] = set()

# 模块级单例：调用方仍用 study_plan_service.xxx()
study_plan_service = StudyPlanService()
