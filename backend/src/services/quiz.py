"""刷题服务：会话创建、答题判题（字符串/AI）、题目统计更新、结果汇总。

QuizService 持有刷题领域逻辑；判题纯函数保留为模块级工具。
"""

from __future__ import annotations

import json
import logging
import random
import re
import threading
from collections import OrderedDict
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..core.errors import AppError, NotFoundError
from ..models import (
    Document,
    DocumentSegment,
    GlobalQuestion,
    QuestionMaterial,
    QuestionProvenance,
    QuestionRef,
    QuizAnswer,
    QuizSession,
    QuizSessionQuestion,
)
from ..utils import absolutize_image_refs, document_image_base, parse_tags


# ---- 纯函数工具 ----

logger = logging.getLogger(__name__)

# ---- F10 question.presented：只在"真正展示"时发 + (session, question) 去重 ----
#
# 之前把它放在 _session_out 里，结果续刷列表 / 交卷 / GET 轮询每次序列化都发，
# 用户根本没看到题（F10-3）。现在只有 create_session / 打开会话 / progress 前进
# 这些**展示转换点**才调用这里；同一 (session_id, question_id) 只发一次，轮询不刷屏。
_presented_lock = threading.Lock()
_presented_seen: "OrderedDict[tuple[str, str], None]" = OrderedDict()
_PRESENTED_MAX = 4096


def answer_preview(value: Optional[str], *, limit: int = 120) -> tuple[Optional[str], int]:
    """``answer.graded`` 的隐私预览：只给前 N 字符 + 原始长度，不整条外发。"""
    text = "" if value is None else str(value)
    if not text:
        return None, 0
    return text[:limit], len(text)


def _parse_multi_blank_values(answer: Optional[str]) -> list[str]:
    """解析填空题多空答案。"""
    if not answer:
        return []
    text = answer.strip()
    if text.startswith("["):
        try:
            data = json.loads(text)
            if isinstance(data, list):
                return [str(v).strip() for v in data if str(v).strip()]
        except Exception:
            pass
    return [p.strip() for p in re.split(r"[;；,，]", text) if p.strip()]


def _normalize_blank_text(text: str) -> str:
    return re.sub(r"\s+", "", str(text or "")).strip()


def _grade_fill_blank_string(question: GlobalQuestion, user_answer: Optional[str]) -> str:
    if not user_answer or not user_answer.strip():
        return "wrong"
    correct_parts = _parse_multi_blank_values(question.answer)
    user_parts = _parse_multi_blank_values(user_answer)
    if not correct_parts:
        return "wrong"
    if len(user_parts) != len(correct_parts):
        return "wrong"
    for u, c in zip(user_parts, correct_parts):
        if _normalize_blank_text(u) != _normalize_blank_text(c):
            return "wrong"
    return "correct"


def _parse_ai_grade_response(content: str) -> tuple[str, str]:
    text = (content or "").strip()
    if not text:
        return "wrong", ""
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        data = json.loads(text)
        if isinstance(data, dict):
            status = str(data.get("status", "wrong")).strip().lower()
            reason = str(data.get("reason", "")).strip()
            if status in ("correct", "partial", "wrong"):
                return status, reason
    except Exception:
        pass
    lower = text.lower()
    if "partial" in lower or "部分" in text:
        return "partial", text[:200]
    if "correct" in lower or "正确" in text:
        if "wrong" in lower or "错误" in text:
            return "wrong", text[:200]
        return "correct", text[:200]
    return "wrong", text[:200] if text else ""


def _current_streak(db: Session, question_id: str) -> int:
    """该题最近连续答对次数（基于 quiz_answers 倒序）。"""
    answers = (
        db.query(QuizAnswer)
        .filter(QuizAnswer.question_id == question_id)
        .order_by(QuizAnswer.answered_at.desc())
        .limit(10)
        .all()
    )
    streak = 0
    for a in answers:
        if a.status == "correct":
            streak += 1
        else:
            break
    return streak


_TYPE_ORDER = [
    "single_choice",
    "multiple_choice",
    "fill_blank",
    "short_answer",
    "application",
    "custom",
]


def _enqueue_answer(db: Session, answer: QuizAnswer) -> None:
    """把作答投进同步 outbox（失败不影响判题）。

    在业务 commit **之后**调用（`enqueue` 自己会 commit）。
    离线优先：同步失败只记日志，判题结果照常返回。
    """
    try:
        from .sync import sync_service

        sync_service.enqueue(
            db,
            "quiz_answers",
            answer.id,
            "upsert",
            {
                "id": answer.id,
                "user_id": answer.user_id,
                "session_id": answer.session_id,
                "question_id": answer.question_id,
                "user_answer": answer.user_answer,
                "status": answer.status,
                "grade_method": answer.grade_method,
                "string_match_status": answer.string_match_status,
                "ai_reason": answer.ai_reason,
                "time_spent_seconds": answer.time_spent_seconds,
                "attachments": answer.attachments,
                "answered_at": answer.answered_at.isoformat() if answer.answered_at else None,
            },
        )
    except Exception:  # noqa: BLE001 - 同步失败不能影响判题
        logger.warning(
            "enqueue quiz_answers 失败 id=%s", getattr(answer, "id", "?"), exc_info=True
        )
    # B 方案：做题记录直接写云端（失败不影响判题）
    try:
        from .cloud_progress import push_progress_safe

        push_progress_safe(db)
    except Exception:  # noqa: BLE001
        logger.warning("做题记录上云失败", exc_info=True)


class QuizService:
    """刷题领域服务。"""

    # ---- 会话 ----

    def _scope_doc_ids(
        self,
        db: Session,
        *,
        document_id: Optional[str],
        group_id: Optional[str],
    ) -> list[str] | None:
        """刷题范围（文档 / 资料组）。返回 None 表示不限（全库）。"""
        if group_id:
            return [
                r[0] for r in db.query(Document.id).filter(Document.group_id == group_id).all()
            ]
        if document_id:
            return [document_id]
        return None

    def _candidate_ids(
        self,
        db: Session,
        *,
        document_id: Optional[str],
        group_id: Optional[str],
        chapter_ids: Optional[list[str]] = None,
        question_types: Optional[list[str]] = None,
        difficulties: Optional[list[int]] = None,
        filter_mode: str = "all",
        tags: Optional[list[str]] = None,
    ) -> list[str]:
        """把「范围 + 章节 + 题型 + 难度 + 作答状态 + 知识点」一次过滤成候选题 id。

        顺序沿用 provenance 的原始顺序（便于「按原顺序刷」）。
        """
        scope_doc_ids = self._scope_doc_ids(db, document_id=document_id, group_id=group_id)
        if group_id and not scope_doc_ids:
            return []

        q = db.query(QuestionProvenance.question_id)
        if scope_doc_ids:
            q = q.filter(QuestionProvenance.document_id.in_(scope_doc_ids))
        chapter_list = [str(c).strip() for c in (chapter_ids or []) if str(c or "").strip()]
        if chapter_list:
            q = q.filter(QuestionProvenance.chapter_id.in_(chapter_list))
        ids = list(dict.fromkeys(r[0] for r in q.all()))
        if not ids:
            return []

        type_set = {str(t).strip() for t in (question_types or []) if str(t or "").strip()}
        diff_set: set[int] = set()
        for d in difficulties or []:
            try:
                n = int(d)
            except (TypeError, ValueError):
                continue
            if 1 <= n <= 3:
                diff_set.add(n)
        if type_set or diff_set:
            kept: list[str] = []
            for qid, qtype, diff in (
                db.query(
                    GlobalQuestion.id, GlobalQuestion.question_type, GlobalQuestion.difficulty
                )
                .filter(GlobalQuestion.id.in_(ids))
                .all()
            ):
                if type_set and (qtype or "single_choice") not in type_set:
                    continue
                # 勾了具体难度时，未标注的老题不入选
                if diff_set and diff not in diff_set:
                    continue
                kept.append(qid)
            keep = set(kept)
            ids = [qid for qid in ids if qid in keep]
            if not ids:
                return []

        if filter_mode in ("wrong", "unknown", "undone", "done") and scope_doc_ids:
            refs = (
                db.query(QuestionRef)
                .filter(QuestionRef.document_id.in_(scope_doc_ids))
                .all()
            )
            # 同题跨文档：取 attempt 最高的 ref 作为状态
            ref_map: dict[str, QuestionRef] = {}
            for r in refs:
                prev = ref_map.get(r.question_id)
                if prev is None or (r.attempt_count or 0) > (prev.attempt_count or 0):
                    ref_map[r.question_id] = r
            filtered = []
            for qid in ids:
                ref = ref_map.get(qid)
                if filter_mode == "undone" and (ref is None or (ref.attempt_count or 0) == 0):
                    filtered.append(qid)
                elif filter_mode == "done" and ref and (ref.attempt_count or 0) > 0:
                    filtered.append(qid)
                elif filter_mode == "wrong" and ref and ref.last_status == "wrong":
                    filtered.append(qid)
                elif filter_mode == "unknown" and ref and ref.last_status == "unknown":
                    filtered.append(qid)
            ids = filtered

        tag_set = {t.strip() for t in (tags or []) if t and str(t).strip()}
        if tag_set:
            kept = [
                gq.id
                for gq in db.query(GlobalQuestion).filter(GlobalQuestion.id.in_(ids)).all()
                if set(parse_tags(gq.tags)) & tag_set
            ]
            kept_set = set(kept)
            ids = [qid for qid in ids if qid in kept_set]
        return ids

    def _bucket_by_type(
        self, db: Session, ids: list[str]
    ) -> tuple[dict[str, list[str]], list[str]]:
        """候选按题型分桶（材料子题不单独计题型，返回材料 id 列表）。"""
        by_type: dict[str, list[str]] = {}
        mat_ids: list[str] = []
        for qid, qtype, mid in (
            db.query(
                GlobalQuestion.id, GlobalQuestion.question_type, GlobalQuestion.material_id
            )
            .filter(GlobalQuestion.id.in_(ids))
            .all()
        ):
            if mid:
                if mid not in mat_ids:
                    mat_ids.append(mid)
                continue
            by_type.setdefault(qtype or "single_choice", []).append(qid)
        return by_type, mat_ids

    def _sample_balanced(self, db: Session, ids: list[str], count: int) -> list[str]:
        """随机抽 count 题，题型之间尽量均衡（轮转取，先取规模小的桶）。"""
        count = int(count)
        if count <= 0 or len(ids) <= count:
            return ids
        by_type, mat_ids = self._bucket_by_type(db, ids)
        buckets = [list(v) for v in by_type.values()]
        if mat_ids:
            buckets.append([m for m in mat_ids])
        picked: list[str] = []
        while len(picked) < count and any(buckets):
            for bucket in buckets:
                if len(picked) >= count:
                    break
                if not bucket:
                    continue
                picked.append(bucket.pop(random.randrange(len(bucket))))
            buckets = [b for b in buckets if b]
        # 材料题：抽到材料就把该材料整组带回来
        if mat_ids:
            mat_set = set(mat_ids)
            material_ids = [qid for qid in picked if qid in mat_set]
            real = [qid for qid in picked if qid not in mat_set]
            extras: list[str] = []
            for mid in material_ids:
                extras.extend(
                    s[0]
                    for s in db.query(GlobalQuestion.id)
                    .filter(GlobalQuestion.material_id == mid)
                    .order_by(GlobalQuestion.sub_index)
                    .all()
                )
            picked = real + extras
        return picked

    def _sample_by_type_counts(
        self, db: Session, ids: list[str], type_counts: dict
    ) -> list[str]:
        """按题型配额随机抽题（material=材料题，按材料抽，带全部子题）。"""
        by_type, mat_ids = self._bucket_by_type(db, ids)
        picked: list[str] = []
        for qtype in _TYPE_ORDER:
            n = int(type_counts.get(qtype, 0) or 0)
            if n <= 0:
                continue
            cand = by_type.get(qtype, [])
            picked.extend(random.sample(cand, min(n, len(cand))))
        m_count = int(type_counts.get("material", 0) or 0)
        if m_count > 0 and mat_ids:
            for mid in random.sample(mat_ids, min(m_count, len(mat_ids))):
                picked.extend(
                    s[0]
                    for s in db.query(GlobalQuestion.id)
                    .filter(GlobalQuestion.material_id == mid)
                    .order_by(GlobalQuestion.sub_index)
                    .all()
                )
        return picked

    def _resolve_question_ids(
        self,
        db: Session,
        *,
        document_id: Optional[str],
        collection_id: Optional[str],
        group_id: Optional[str] = None,
        chapter_id: Optional[str] = None,
        chapter_ids: Optional[list[str]] = None,
        question_ids: Optional[list[str]],
        filter_mode: str = "all",
        tags: Optional[list[str]] = None,
        question_types: Optional[list[str]] = None,
        difficulties: Optional[list[int]] = None,
        count: Optional[int] = None,
        type_counts: Optional[dict] = None,
        sort: Optional[str] = None,
    ) -> list[str]:
        """解析会话题目 ID 集合（范围 → 章节/题型/难度/状态/知识点 → 抽题）。"""
        del collection_id  # 目前在候选过滤里不参与（保留入参兼容旧调用）
        if question_ids:
            ids = list(question_ids)
        else:
            cids = [str(c).strip() for c in (chapter_ids or []) if str(c or "").strip()]
            if chapter_id and chapter_id not in cids:
                cids.append(chapter_id)
            candidates = self._candidate_ids(
                db,
                document_id=document_id,
                group_id=group_id,
                chapter_ids=cids,
                question_types=question_types,
                difficulties=difficulties,
                filter_mode=filter_mode,
                tags=tags,
            )
            if type_counts:
                ids = self._sample_by_type_counts(db, candidates, type_counts)
            elif count and int(count) > 0:
                ids = self._sample_balanced(db, candidates, int(count))
            else:
                ids = candidates
        if sort == "type":
            ids = self._order_ids_by_type(db, ids)
        return list(dict.fromkeys(self._expand_material_questions(db, ids)))

    def _order_ids_by_type(self, db: Session, ids: list[str]) -> list[str]:
        """按题型固定顺序稳定排序（单选→多选→填空→简答→应用→自定义），同类型保持原顺序。"""
        if not ids:
            return ids
        rows = (
            db.query(GlobalQuestion.id, GlobalQuestion.question_type)
            .filter(GlobalQuestion.id.in_(ids))
            .all()
        )
        type_by_qid = {qid: (qtype or "single_choice") for qid, qtype in rows}
        pos = {qid: i for i, qid in enumerate(ids)}
        rank = {t: i for i, t in enumerate(_TYPE_ORDER)}
        return sorted(
            ids,
            key=lambda qid: (
                rank.get(type_by_qid.get(qid, "single_choice"), len(_TYPE_ORDER)),
                pos[qid],
            ),
        )

    def _expand_material_questions(self, db: Session, ids: list[str]) -> list[str]:
        """带材料的题目自动补上同材料的所有子题，并按 sub_index 排序。

        阅读/完形这类材料题：抽到任意一题，就把「材料 + 它的全部子题」整组带进来，
        组插入在首次出现的位置，子题按 sub_index 排。
        """
        if not ids:
            return ids
        mid_by_qid = {
            qid: mid
            for qid, mid in db.query(GlobalQuestion.id, GlobalQuestion.material_id)
            .filter(GlobalQuestion.id.in_(ids))
            .all()
            if mid
        }
        if not mid_by_qid:
            return ids

        mids = set(mid_by_qid.values())
        group: dict[str, list[tuple[int, str]]] = {}
        for qid, mid, sub in (
            db.query(GlobalQuestion.id, GlobalQuestion.material_id, GlobalQuestion.sub_index)
            .filter(GlobalQuestion.material_id.in_(mids))
            .all()
        ):
            group.setdefault(mid, []).append((sub if sub is not None else 10**9, qid))
        for mid in group:
            group[mid].sort(key=lambda t: t[0])

        out: list[str] = []
        seen: set[str] = set()
        placed: set[str] = set()
        for qid in ids:
            mid = mid_by_qid.get(qid)
            if not mid:
                if qid not in seen:
                    seen.add(qid)
                    out.append(qid)
                continue
            if mid in placed:
                continue
            placed.add(mid)
            for _sub, sid in group.get(mid, []):
                if sid not in seen:
                    seen.add(sid)
                    out.append(sid)
        return out

    def _current_question_id(self, db: Session, session: QuizSession) -> Optional[str]:
        """当前游标指向的题（用于 question.presented）。"""
        total = (
            db.query(QuizSessionQuestion)
            .filter(QuizSessionQuestion.session_id == session.id)
            .count()
        )
        if total <= 0:
            return None
        index = max(0, min(int(getattr(session, "progress_index", 0) or 0), total - 1))
        row = (
            db.query(QuizSessionQuestion.question_id)
            .filter(
                QuizSessionQuestion.session_id == session.id,
                QuizSessionQuestion.order_index == index,
            )
            .first()
        )
        return row[0] if row else None

    def emit_question_presented(
        self, db: Session, session: QuizSession, *, trigger: str
    ) -> Optional[str]:
        """在**真正的展示转换点**发 ``question.presented``（F10-3）。

        只允许：创建会话、用户打开会话、进度游标前进、关卡发题。**不要**在
        ``_session_out`` / ``plan_out`` 这类序列化函数里调用——续刷列表、计划列表、
        GET 轮询会被批量误发。

        同一 ``(session_id, question_id)`` 只发一次（内存 LRU 去重），刷新/轮询不刷屏。
        返回真正发出去的 question_id（去重/无题时 None）。
        """
        if session is None:
            return None
        question_id = self._current_question_id(db, session)
        if not question_id:
            return None
        key = (str(session.id), str(question_id))
        with _presented_lock:
            if key in _presented_seen:
                return None
            _presented_seen[key] = None
            while len(_presented_seen) > _PRESENTED_MAX:
                _presented_seen.popitem(last=False)
        question_type = ""
        gq = db.get(GlobalQuestion, question_id)
        if gq is not None:
            question_type = str(gq.question_type or "")
        try:
            from ..plugins import events

            events.emit_async(
                "question.presented",
                {
                    "question_id": question_id,
                    "question_type": question_type,
                    "document_id": session.document_id,
                    "session_id": session.id,
                    "source": "quiz_session",
                    "trigger": trigger,
                },
            )
        except Exception:  # noqa: BLE001 - 事件投递绝不能影响刷题接口
            logger.warning(
                "投递 question.presented 失败 session=%s", session.id, exc_info=True
            )
            return None
        return question_id

    def create_session(
        self,
        db: Session,
        *,
        document_id: Optional[str],
        collection_id: Optional[str] = None,
        group_id: Optional[str] = None,
        chapter_id: Optional[str] = None,
        chapter_ids: Optional[list[str]] = None,
        question_ids: Optional[list[str]] = None,
        title: Optional[str] = None,
        filter_mode: str = "all",
        tags: Optional[list[str]] = None,
        question_types: Optional[list[str]] = None,
        difficulties: Optional[list[int]] = None,
        count: Optional[int] = None,
        distribute: Optional[str] = None,
        type_counts: Optional[dict] = None,
        sort: Optional[str] = None,
        resume: bool = True,
        task_id: Optional[str] = None,
        mode: str = "instant",
        advanced_plan_id: Optional[str] = None,
    ) -> QuizSession:
        del distribute  # 目前只有 balanced 一种算法；自定义配额走 type_counts
        ids = self._resolve_question_ids(
            db,
            document_id=document_id,
            collection_id=collection_id,
            group_id=group_id,
            chapter_id=chapter_id,
            chapter_ids=chapter_ids,
            question_ids=question_ids,
            filter_mode=filter_mode,
            tags=tags,
            question_types=question_types,
            difficulties=difficulties,
            count=count,
            type_counts=type_counts,
            sort=sort,
        )
        if not ids:
            raise AppError("没有可刷的题目（可能该文档还没有生成题目）")

        if resume and question_ids:
            # 只对「明确的题集」复用会话（今日任务、错题重做）：同一批题再点一次
            # 不该新建一场。
            #
            # 按文档 / 章节 / 筛选条件开的练习**不复用**：用户选了「未做 + 单选题」
            # 就是想要这样一批题，隐式返回旧会话会让筛选看起来完全没生效
            # （旧会话可能是「全部题型、全部状态」）。想接着上次刷，走列表页的
            # 「继续最近刷题」入口，那里是显式续刷。
            existing = self.find_unfinished_by_question_ids(db, ids, document_id=document_id)
            if existing:
                if task_id:
                    self.bind_quiz_task_session(db, task_id, existing.id)
                # 用户点「刷题」进入的已有会话 = 真展示（去重后轮询不会重发）
                self.emit_question_presented(db, existing, trigger="session_open")
                return existing

        session = QuizSession(
            document_id=document_id,
            collection_id=collection_id,
            group_id=group_id,
            title=title,
            status="active",
            mode=(mode or "instant") if (mode or "instant") in ("instant", "deferred") else "instant",
            advanced_plan_id=(advanced_plan_id or "").strip() or None,
        )
        db.add(session)
        db.flush()

        for i, qid in enumerate(ids):
            db.add(QuizSessionQuestion(session_id=session.id, question_id=qid, order_index=i))
        db.commit()
        db.refresh(session)
        if task_id:
            self.bind_quiz_task_session(db, task_id, session.id)
        # 新会话创建 = 用户看到第一道题（F10-3 真正的展示转换点）
        self.emit_question_presented(db, session, trigger="session_open")
        return session

    def find_recent_unfinished(
        self,
        db: Session,
        *,
        document_id: Optional[str] = None,
        group_id: Optional[str] = None,
        collection_id: Optional[str] = None,
    ) -> Optional[QuizSession]:
        """同一本书 / 同一个资料组 / 同一个分区里，最近一场还没答完的会话。

        用于「再点一次刷题」时接着上次继续，而不是每次新建一场（否则多设备、
        或者 Tina 面板和刷题页会各自持有一份互不相通的进度）。
        """
        if not (document_id or group_id or collection_id):
            return None

        q = db.query(QuizSession).filter(QuizSession.status == "active")
        if document_id:
            q = q.filter(QuizSession.document_id == document_id)
        elif group_id:
            q = q.filter(QuizSession.group_id == group_id)
        else:
            q = q.filter(QuizSession.collection_id == collection_id)

        for session in q.order_by(QuizSession.started_at.desc()).limit(10).all():
            total = (
                db.query(QuizSessionQuestion)
                .filter(QuizSessionQuestion.session_id == session.id)
                .count()
            )
            if total <= 0:
                continue
            answered = (
                db.query(QuizAnswer).filter(QuizAnswer.session_id == session.id).count()
            )
            if answered < total:
                return session
            # 已经答完但状态没更新：顺手收尾，继续找下一场
            self.complete_session(db, session)
        return None

    def find_unfinished_by_question_ids(
        self,
        db: Session,
        question_ids: list[str],
        *,
        document_id: Optional[str] = None,
    ) -> Optional[QuizSession]:
        """同一批题目、仍在进行中的会话（可续刷）。"""
        want = {str(q).strip() for q in (question_ids or []) if str(q).strip()}
        if not want:
            return None
        q = db.query(QuizSession).filter(QuizSession.status == "active")
        if document_id:
            q = q.filter(QuizSession.document_id == document_id)
        for session in q.order_by(QuizSession.started_at.desc()).limit(40).all():
            rows = (
                db.query(QuizSessionQuestion.question_id)
                .filter(QuizSessionQuestion.session_id == session.id)
                .all()
            )
            have = {r[0] for r in rows}
            if have != want:
                continue
            answered = db.query(QuizAnswer).filter(QuizAnswer.session_id == session.id).count()
            if answered < len(have):
                return session
            self.complete_session(db, session)
        return None

    def bind_quiz_task_session(self, db: Session, task_id: str, session_id: str) -> None:
        """把刷题任务入口改成 session_id，下次点任务直接续刷。"""
        from ..models.goal import DailyTask
        from ..services.task import USER_ID, _loads

        tid = (task_id or "").strip()
        sid = (session_id or "").strip()
        if not tid or not sid:
            return
        row = (
            db.query(DailyTask)
            .filter(DailyTask.user_id == USER_ID, DailyTask.id == tid)
            .first()
        )
        if not row or row.kind != "quiz":
            return
        payload = _loads(row.payload_json)
        payload["session_id"] = sid
        row.payload_json = json.dumps(payload, ensure_ascii=False)
        row.href = f"/quiz/session?session_id={sid}"
        db.commit()

    def set_progress(self, db: Session, session: QuizSession, index: int) -> QuizSession:
        """记录做题游标（用户当前停在第几题），多端/多入口据此对齐位置。

        游标真正变化 = 一道题被展示出来（F10-3）：在这里发 ``question.presented``
        （``trigger=progress_advance``），而不是在 ``_session_out`` 序列化里发。
        """
        total = (
            db.query(QuizSessionQuestion)
            .filter(QuizSessionQuestion.session_id == session.id)
            .count()
        )
        upper = max(0, total - 1)
        try:
            value = int(index)
        except Exception:
            return session
        old = int(getattr(session, "progress_index", 0) or 0)
        session.progress_index = max(0, min(value, upper))
        db.commit()
        db.refresh(session)
        if int(session.progress_index or 0) != old:
            self.emit_question_presented(db, session, trigger="progress_advance")
        return session

    def _emit_quiz_completed(self, db: Session, session: QuizSession) -> None:
        """会话刚标记 completed → 投递 ``quiz.completed``。

        只在**状态真的从别的值翻成 completed** 之后调一次，别重复通知：
        前端可能先 submit 到最后一题（这里翻 completed），再点「交卷」走
        ``complete_session``（那时已经不是 active，不会二次 emit）。

        emit_async：交卷/答完最后一题都在用户等待路径上，插件（错题本、学习报告、
        外部上报）不该拖慢它。统计走单独 count，不碰 session 的懒加载关系。
        """
        try:
            from ..plugins.hooks import emit_async

            rows = (
                db.query(QuizAnswer.status)
                .filter(QuizAnswer.session_id == session.id)
                .all()
            )
            statuses = [str(r[0] or "") for r in rows]
            total = (
                db.query(QuizSessionQuestion)
                .filter(QuizSessionQuestion.session_id == session.id)
                .count()
            )
            emit_async(
                "quiz.completed",
                {
                    "session_id": session.id,
                    "total": int(total),
                    "correct": statuses.count("correct"),
                    "wrong": statuses.count("wrong"),
                    "unknown": statuses.count("unknown"),
                },
            )
        except Exception:
            logger.warning("投递 quiz.completed 失败 session=%s", session.id, exc_info=True)

    def complete_session(self, db: Session, session: QuizSession) -> QuizSession:
        if session.status != "completed":
            session.status = "completed"
            session.finished_at = datetime.now(timezone.utc)
            db.commit()
            db.refresh(session)
            self._emit_quiz_completed(db, session)
            # 进阶挑战做完 → 给对应章节的关卡打上「进阶也过了」标记
            self._mark_advanced_completed(db, session)
        return session

    def _mark_advanced_completed(self, db: Session, session: QuizSession) -> None:
        """这场会话如果是「进阶挑战」，做完就回写对应计划的 advanced_completed。

        判定标准：会话带 ``advanced_plan_id``，且**这场会话的题全部答对**
        （错了就不算过 —— 进阶挑战的意义是把中等/困难题也做对）。
        失败只记 warning：这是锦上添花的标记，不能影响交卷。
        """
        plan_id = (getattr(session, "advanced_plan_id", None) or "").strip()
        if not plan_id:
            return
        try:
            from ..models import ChapterStudyPlanProgress

            rows = (
                db.query(QuizAnswer.status)
                .filter(QuizAnswer.session_id == session.id)
                .all()
            )
            statuses = [str(r[0] or "") for r in rows]
            total = (
                db.query(QuizSessionQuestion)
                .filter(QuizSessionQuestion.session_id == session.id)
                .count()
            )
            if total == 0 or len(statuses) < total:
                return  # 没做完
            if any(s != "correct" for s in statuses):
                return  # 还有错的，不算过
            progress = db.get(ChapterStudyPlanProgress, plan_id)
            if progress is None or getattr(progress, "advanced_completed", False):
                return
            progress.advanced_completed = True
            db.commit()
            logger.info("进阶挑战完成：plan=%s 标记 advanced_completed", plan_id)
        except Exception:
            logger.warning(
                "进阶挑战回写 advanced_completed 失败 plan=%s（不影响交卷）",
                plan_id,
                exc_info=True,
            )

    def list_unfinished_sessions(self, db: Session, *, limit: int = 20) -> list[dict]:
        """未答完的刷题会话，供续刷页展示。"""
        from ..models import Document

        rows = (
            db.query(QuizSession)
            .filter(QuizSession.status == "active")
            .order_by(QuizSession.started_at.desc())
            .limit(max(1, min(limit, 50)))
            .all()
        )
        out = []
        for session in rows:
            data = self._session_out(db, session)
            total = int(data.get("total_questions") or 0)
            answered = int(data.get("answered_count") or 0)
            if total <= 0 or answered >= total:
                if answered >= total > 0:
                    self.complete_session(db, session)
                continue
            doc_name = None
            if session.document_id:
                doc = db.get(Document, session.document_id)
                doc_name = doc.display_name if doc else None
            data["document_name"] = doc_name
            out.append(data)
        return out

    def list_recent_sessions(self, db: Session, *, limit: int = 30) -> list[dict]:
        """最近的刷题会话（含已完成），供独立刷题页的历史列表使用。

        轻量输出：不带题目详情，避免历史列表把整份会话题目都拖下来。
        """
        rows = (
            db.query(QuizSession)
            .order_by(QuizSession.started_at.desc())
            .limit(max(1, min(limit, 100)))
            .all()
        )
        out = []
        for session in rows:
            total = (
                db.query(QuizSessionQuestion)
                .filter(QuizSessionQuestion.session_id == session.id)
                .count()
            )
            answered = (
                db.query(QuizAnswer)
                .filter(QuizAnswer.session_id == session.id)
                .count()
            )
            status = session.status
            # 答完却没显式结束的会话，按已完成处理（与续刷页判定保持一致）
            if status != "completed" and total > 0 and answered >= total:
                self.complete_session(db, session)
                status = "completed"
            doc = db.get(Document, session.document_id) if session.document_id else None
            out.append({
                "id": session.id,
                "title": session.title,
                "status": status,
                "document_id": session.document_id,
                "document_name": doc.display_name if doc else None,
                "total_questions": total,
                "answered_count": answered,
                "started_at": session.started_at.isoformat() if session.started_at else None,
                "finished_at": session.finished_at.isoformat() if session.finished_at else None,
            })
        return out

    def get_session(self, db: Session, session_id: str) -> QuizSession:
        session = db.get(QuizSession, session_id)
        if not session:
            raise NotFoundError("会话不存在")
        return session

    def get_recent_active_by_document(self, db: Session, document_id: str) -> Optional[QuizSession]:
        rows = (
            db.query(QuizSession)
            .filter(QuizSession.document_id == document_id, QuizSession.status == "active")
            .order_by(QuizSession.started_at.desc())
            .limit(10)
            .all()
        )
        for session in rows:
            total = (
                db.query(QuizSessionQuestion)
                .filter(QuizSessionQuestion.session_id == session.id)
                .count()
            )
            answered = db.query(QuizAnswer).filter(QuizAnswer.session_id == session.id).count()
            if total > 0 and answered < total:
                return session
            if total > 0 and answered >= total:
                self.complete_session(db, session)
        return None

    def _session_out(self, db: Session, session: QuizSession) -> dict:
        rows = (
            db.query(QuizSessionQuestion, GlobalQuestion)
            .join(GlobalQuestion, GlobalQuestion.id == QuizSessionQuestion.question_id)
            .filter(QuizSessionQuestion.session_id == session.id)
            .order_by(QuizSessionQuestion.order_index)
            .all()
        )
        qids = [gq.id for _, gq in rows]
        last_times: dict[str, int] = {}
        if qids:
            # 每题最近一次历史耗时（不含本会话未提交的）
            answers = (
                db.query(QuizAnswer)
                .filter(QuizAnswer.question_id.in_(qids), QuizAnswer.time_spent_seconds.isnot(None))
                .order_by(QuizAnswer.answered_at.desc())
                .all()
            )
            for a in answers:
                if a.question_id not in last_times and a.time_spent_seconds is not None:
                    last_times[a.question_id] = int(a.time_spent_seconds)
        # 本会话已答过的题（供每题标注 answered，前端据此定位第一道未答题）
        answered_ids = {
            r[0]
            for r in db.query(QuizAnswer.question_id)
            .filter(QuizAnswer.session_id == session.id)
            .all()
        }
        image_base = document_image_base(session.document_id)
        # 插件钩子：英文题挂发音按钮 / 生词（只算一次，别在循环里 import）
        from ..plugins.hooks import emit_entity

        questions = []
        for sq, gq in rows:
            item = {
                "question_id": gq.id,
                "order_index": sq.order_index,
                "stem": absolutize_image_refs(gq.stem or "", image_base),
                "question_type": gq.question_type,
                "options": json.loads(gq.options) if gq.options else None,
                "source_type": gq.source_type,
                "html_content": gq.html_content,
                "answer_params": gq.answer_params,
                "material_id": gq.material_id,
                "sub_index": gq.sub_index,
                "last_time_spent_seconds": last_times.get(gq.id),
                # 本会话里这题是否已答：前端据此定位到第一道未答题，
                # 而不是用「最后答的题」当游标（回看旧题会让进度看起来倒退）
                "answered": gq.id in answered_ids,
            }
            questions.append(emit_entity("question", item))
        # 材料题：带上材料正文，供前端在题目上方展示
        from .question import question_service

        question_service.attach_materials(db, questions)
        # 注意：``question.presented`` **不在这里发**（F10-3）。_session_out 被
        # 续刷列表 / 交卷 / GET 轮询等只读路径复用，序列化 ≠ 用户看到题；真正的
        # 展示点在 create_session / 打开会话 / set_progress（见 emit_question_presented）。
        answered = len(answered_ids)
        return {
            "id": session.id,
            "title": session.title,
            "status": session.status,
            "document_id": session.document_id,
            "collection_id": session.collection_id,
            "group_id": session.group_id,
            "total_questions": len(questions),
            "answered_count": answered,
            "mode": getattr(session, "mode", None) or "instant",
            "progress_index": int(getattr(session, "progress_index", 0) or 0),
            "started_at": session.started_at.isoformat() if session.started_at else None,
            "finished_at": session.finished_at.isoformat() if session.finished_at else None,
            "questions": questions,
        }

    # ---- 判题 ----

    async def _grade_by_ai(
        self,
        question: GlobalQuestion,
        user_answer: Optional[str],
        qtype: str,
        *,
        image_paths: Optional[list[str]] = None,
        file_ids: Optional[list[str]] = None,
    ) -> tuple[str, str]:
        """AI 判题（走 tina 流式，消费全部 chunk）。可附图片（手写解答照片）。"""
        from ..core.llm import create_agent, predict_stream
        from ..core.prompts import render_prompt

        multimodal = bool(image_paths)
        if (not user_answer or not user_answer.strip()) and not multimodal:
            # 没作答也没图：直接判错，不必调模型
            return "", "未作答"
        try:
            type_label = {
                "fill_blank": "填空题",
                "short_answer": "简答题",
                "application": "应用题",
                "custom": "自定义题",
            }.get(qtype, "主观题")
            correct_display = question.answer or ""
            if qtype == "fill_blank":
                parts = _parse_multi_blank_values(question.answer)
                correct_display = "；".join(parts)

            agent = create_agent(
                system_prompt=render_prompt("quiz/grade_system.md.j2"),
                multimodal=multimodal,
            )
            user_prompt = render_prompt(
                "quiz/grade_prompt.md.j2",
                type_label=type_label,
                stem=question.stem or "",
                correct_display=correct_display,
                user_answer=(user_answer or "").strip() or "（见附上的图片）",
            )
            result = ""
            async for chunk in predict_stream(
                agent,
                user_prompt,
                multimodal=multimodal,
                file_ids=file_ids,
                image_paths=image_paths,
            ):
                content = chunk.get("content", "") if isinstance(chunk, dict) else str(chunk)
                result += content
            return _parse_ai_grade_response(result)
        except Exception:
            # 返回空 status，让调用方决定兜底（填空题退回字符串匹配、主观题判错）
            return "", ""

    async def grade_answer(
        self,
        question: GlobalQuestion,
        user_answer: Optional[str],
        status_hint: Optional[str],
        *,
        request_ai_grade: bool = False,
        image_paths: Optional[list[str]] = None,
        file_ids: Optional[list[str]] = None,
    ) -> tuple[str, Optional[str], Optional[str], Optional[str]]:
        """返回 (status, grade_method, string_match_status, ai_reason)。"""
        if status_hint == "unknown":
            return "unknown", None, None, None

        qtype = (question.question_type or "single_choice").lower()

        if qtype == "fill_blank":
            string_status = _grade_fill_blank_string(question, user_answer)
            # 填空题一律交给模型判：关键字匹配对同义表达、语序、大小写太苛刻，
            # 学生明明写对了也会被判错。字符串匹配只留作 AI 不可用时的兜底参考。
            ai_status, ai_reason = await self._grade_by_ai(
                question,
                user_answer,
                qtype="fill_blank",
                image_paths=image_paths,
                file_ids=file_ids,
            )
            if ai_status:
                return ai_status, "ai", string_status, ai_reason or None
            return string_status, "string", string_status, None

        if qtype in ("short_answer", "application", "custom"):
            ai_status, ai_reason = await self._grade_by_ai(
                question,
                user_answer,
                qtype=qtype,
                image_paths=image_paths,
                file_ids=file_ids,
            )
            # AI 不可用时按错处理（主观题没法用字符串兜底）
            return (ai_status or "wrong"), "ai", None, ai_reason or None

        # single_choice / 其他：字符串匹配
        if not user_answer or not user_answer.strip():
            return "wrong", "string", None, None
        correct = (question.answer or "").strip().upper()
        user = user_answer.strip().upper()
        status = "correct" if user == correct else "wrong"
        return status, "string", None, None

    # ---- 答题 ----

    def update_ref_stats(self, db: Session, question_id: str, document_id: Optional[str], status: str) -> None:
        """更新题目文档级统计（attempt/correct/wrong/unknown/best_streak/last_status）。"""
        if not document_id:
            return
        ref = db.query(QuestionRef).filter_by(question_id=question_id, document_id=document_id).first()
        if not ref:
            return
        ref.attempt_count = (ref.attempt_count or 0) + 1
        if status == "correct":
            ref.correct_count = (ref.correct_count or 0) + 1
        elif status == "wrong":
            ref.wrong_count = (ref.wrong_count or 0) + 1
        elif status == "unknown":
            ref.unknown_count = (ref.unknown_count or 0) + 1
        if status == "correct":
            streak = _current_streak(db, question_id)
            if streak > (ref.best_streak or 0):
                ref.best_streak = streak
        ref.last_status = status
        ref.last_answered_at = datetime.now(timezone.utc)

    def revise_ref_stats(
        self,
        db: Session,
        question_id: str,
        document_id: Optional[str],
        old_status: str,
        new_status: str,
    ) -> None:
        """同一会话内重判题：修正 correct/wrong/unknown 计数，不重复计 attempt。"""
        if not document_id or old_status == new_status:
            return
        ref = db.query(QuestionRef).filter_by(question_id=question_id, document_id=document_id).first()
        if not ref:
            return
        if old_status == "correct":
            ref.correct_count = max(0, (ref.correct_count or 0) - 1)
        elif old_status == "wrong":
            ref.wrong_count = max(0, (ref.wrong_count or 0) - 1)
        elif old_status == "unknown":
            ref.unknown_count = max(0, (ref.unknown_count or 0) - 1)
        if new_status == "correct":
            ref.correct_count = (ref.correct_count or 0) + 1
        elif new_status == "wrong":
            ref.wrong_count = (ref.wrong_count or 0) + 1
        elif new_status == "unknown":
            ref.unknown_count = (ref.unknown_count or 0) + 1
        if new_status == "correct":
            streak = _current_streak(db, question_id)
            if streak > (ref.best_streak or 0):
                ref.best_streak = streak
        ref.last_status = new_status
        ref.last_answered_at = datetime.now(timezone.utc)

    async def submit_answer(
        self,
        db: Session,
        session: QuizSession,
        question_id: str,
        user_answer: Optional[str],
        status_hint: Optional[str],
        time_spent_seconds: Optional[int],
        request_ai_grade: Optional[bool],
        attachments: Optional[list[str]] = None,
        defer_grade: bool = False,
    ) -> dict:
        """提交答题并判题。defer_grade=True 时只记答案，判题留到统一结算。"""
        question = db.get(GlobalQuestion, question_id)
        if not question:
            raise NotFoundError("题目不存在")

        from ..core.llm import prepare_images

        image_paths, file_ids = await prepare_images(attachments)

        if defer_grade:
            # 统一结算模式：先原样记下答案，不判题、不更新统计
            status, grade_method, string_match_status, ai_reason = (
                "pending",
                None,
                None,
                None,
            )
        else:
            status, grade_method, string_match_status, ai_reason = await self.grade_answer(
                question,
                user_answer,
                status_hint,
                request_ai_grade=bool(request_ai_grade),
                image_paths=image_paths,
                file_ids=file_ids,
            )

        # 答案/解析展示：错题给正确答案 + citation；答对也给解析（学习者要确认自己的思路）
        # 统一结算模式下先不返回，避免提前泄题
        correct_answer = None
        explanation = None
        citation = None
        if not defer_grade:
            explanation = question.explanation
            if status != "correct":
                correct_answer = question.answer
                prov = db.query(QuestionProvenance).filter_by(question_id=question_id).first()
                if prov and prov.document_id:
                    seg = None
                    if prov.segment_id:
                        seg = db.get(DocumentSegment, prov.segment_id)
                    if not seg:
                        seg = db.query(DocumentSegment).filter_by(document_id=prov.document_id).first()
                    if seg:
                        citation = {
                            "doc_id": prov.document_id,
                            "segment_id": seg.id,
                            "title": seg.title,
                            "char_start": seg.char_start,
                            "char_end": seg.char_end,
                            "snippet": seg.content[:200],
                        }

        existing = (
            db.query(QuizAnswer)
            .filter_by(session_id=session.id, question_id=question_id)
            .first()
        )
        # 组会话无 document_id 时，用题目溯源文档更新统计
        ref_doc_id = session.document_id
        if not ref_doc_id:
            if session.group_id:
                from ..models import Document

                group_doc_ids = [
                    r[0]
                    for r in db.query(Document.id).filter(Document.group_id == session.group_id).all()
                ]
                prov = (
                    db.query(QuestionProvenance)
                    .filter(
                        QuestionProvenance.question_id == question_id,
                        QuestionProvenance.document_id.in_(group_doc_ids),
                    )
                    .first()
                    if group_doc_ids
                    else None
                )
            else:
                prov = db.query(QuestionProvenance).filter_by(question_id=question_id).first()
            ref_doc_id = prov.document_id if prov else None

        # 拍照作答：图片记进答题记录（错题回顾里能看到），没文字时给个占位
        from pathlib import Path as _Path

        saved_ids = [_Path(p).name for p in image_paths]
        stored_answer = user_answer
        if (not user_answer or not user_answer.strip()) and saved_ids:
            stored_answer = "（图片作答）"
        stored_attachments = json.dumps(saved_ids, ensure_ascii=False) if saved_ids else None

        if existing:
            old_status = existing.status
            existing.user_answer = stored_answer
            existing.status = status
            existing.grade_method = grade_method
            existing.string_match_status = string_match_status
            existing.ai_reason = ai_reason
            if stored_attachments is not None:
                existing.attachments = stored_attachments
            if time_spent_seconds is not None:
                existing.time_spent_seconds = time_spent_seconds
            existing.answered_at = datetime.now(timezone.utc)
            if not defer_grade:
                self.revise_ref_stats(db, question_id, ref_doc_id, old_status, status)
        else:
            answer = QuizAnswer(
                session_id=session.id,
                question_id=question_id,
                user_answer=stored_answer,
                status=status,
                grade_method=grade_method,
                string_match_status=string_match_status,
                ai_reason=ai_reason,
                time_spent_seconds=time_spent_seconds,
                attachments=stored_attachments,
            )
            db.add(answer)
            try:
                db.flush()
            except IntegrityError:
                # 另一端刚刚提交了同一题（唯一索引挡住）：改成更新那条，别插重复行
                db.rollback()
                dup = (
                    db.query(QuizAnswer)
                    .filter_by(session_id=session.id, question_id=question_id)
                    .first()
                )
                if dup is not None:
                    dup.user_answer = stored_answer
                    dup.status = status
                    dup.grade_method = grade_method
                    dup.string_match_status = string_match_status
                    dup.ai_reason = ai_reason
                    dup.time_spent_seconds = time_spent_seconds
                    dup.answered_at = datetime.now(timezone.utc)
                else:
                    raise
            else:
                if not defer_grade:
                    self.update_ref_stats(db, question_id, ref_doc_id, status)

        answered = db.query(QuizAnswer).filter(QuizAnswer.session_id == session.id).count()
        total = db.query(QuizSessionQuestion).filter(QuizSessionQuestion.session_id == session.id).count()

        # 做题游标推进到下一题：多端/多入口（刷题页 vs Tina 面板）据此对齐位置
        sq = (
            db.query(QuizSessionQuestion)
            .filter_by(session_id=session.id, question_id=question_id)
            .first()
        )
        if sq is not None and total > 0:
            session.progress_index = max(0, min(int(sq.order_index or 0) + 1, total - 1))

        session_status = session.status
        just_completed = False
        if total > 0 and answered >= total and session.status == "active":
            session.status = "completed"
            session.finished_at = datetime.now(timezone.utc)
            session_status = "completed"
            just_completed = True

        db.commit()
        _enqueue_answer(db, answer)

        if just_completed:
            # 答完最后一题即收卷：同样通知插件（和 complete_session 走同一个 helper）
            self._emit_quiz_completed(db, session)

        return {
            "question_id": question_id,
            "status": status,
            "correct_answer": correct_answer,
            "explanation": explanation,
            "citation": citation,
            "grade_method": grade_method,
            "string_match_status": string_match_status,
            "ai_reason": ai_reason,
            "attachments": saved_ids,
            "answered_count": answered,
            "total_questions": total,
            "session_status": session_status,
            "current_streak": _current_streak(db, question_id),
            "deferred": defer_grade,
        }

    async def grade_all(self, db: Session, session: QuizSession) -> dict:
        """统一结算：把这场会话里所有 pending 的答案逐题判出来。

        用于「作答完统一结算」模式：答题时只存答案，最后一次性判题并出结果。
        """
        pending = (
            db.query(QuizAnswer)
            .filter(QuizAnswer.session_id == session.id, QuizAnswer.status == "pending")
            .all()
        )
        if not pending:
            return {"graded": 0, "total": 0}

        # 统计要落在哪本书上：会话本身没有文档时（资料组）用题目溯源
        ref_doc_id = session.document_id
        if not ref_doc_id:
            prov = db.query(QuestionProvenance).first()
            ref_doc_id = prov.document_id if prov else None

        graded = 0
        for ans in pending:
            question = db.get(GlobalQuestion, ans.question_id)
            if question is None:
                continue
            status, grade_method, string_match_status, ai_reason = await self.grade_answer(
                question, ans.user_answer, None
            )
            ans.status = status
            ans.grade_method = grade_method
            ans.string_match_status = string_match_status
            ans.ai_reason = ai_reason
            self.update_ref_stats(db, ans.question_id, ref_doc_id, status)
            graded += 1
            # F10-7 / N-1：**逐题 commit 成功后就投递这一题的事件**，再继续下一题。
            # 不能等循环结束统一发：第 2 题判题失败时，第 1 题已经落库（graded），
            # 若事件还没发就抛错，插件会永久丢这一题；而重试时第 1 题已不是 pending，
            # 也不会补发 → 事件与真实状态不一致。
            db.commit()
            _enqueue_answer(db, ans)
            user_preview, user_len = answer_preview(ans.user_answer)
            correct_preview, correct_len = answer_preview(question.answer)
            self._emit_answer_graded(
                [
                    {
                        # legacy hook（api.on）保留原始字段，兼容历史插件
                        "legacy": {
                            "question_id": ans.question_id,
                            "status": status,
                            "user_answer": ans.user_answer,
                            "correct_answer": question.answer,
                            "session_id": session.id,
                        },
                        # 新业务事件（api.on_event）：只给预览 + 长度，不整条外发
                        "event": {
                            "question_id": ans.question_id,
                            "status": status,
                            "user_answer_preview": user_preview,
                            "user_answer_len": user_len,
                            "correct_answer_preview": correct_preview,
                            "correct_answer_len": correct_len,
                            "session_id": session.id,
                        },
                    }
                ]
            )

        # 全部判完 → 收尾（这里必须自己 commit：complete_session 在会话已 completed 时不会提交）
        total = (
            db.query(QuizSessionQuestion)
            .filter(QuizSessionQuestion.session_id == session.id)
            .count()
        )
        answered = db.query(QuizAnswer).filter(QuizAnswer.session_id == session.id).count()
        just_completed = False
        if total > 0 and answered >= total and session.status != "completed":
            session.status = "completed"
            session.finished_at = datetime.now(timezone.utc)
            just_completed = True
        db.commit()
        if just_completed:
            self._emit_quiz_completed(db, session)
        return {"graded": graded, "total": total}

    @staticmethod
    def _emit_answer_graded(notifications: list[dict]) -> None:
        """commit 之后投递 answer.graded（legacy hook + 新业务事件各一份）。"""
        if not notifications:
            return
        try:
            from ..plugins import events
            from ..plugins.hooks import emit_async

            for item in notifications:
                try:
                    emit_async("answer.graded", dict(item["legacy"]))
                    events.emit_async("answer.graded", dict(item["event"]))
                except Exception:  # noqa: BLE001 - 单条失败不影响其它题/主流程
                    logger.warning("投递 answer.graded 失败", exc_info=True)
        except Exception:  # noqa: BLE001 - 插件系统异常不能影响判题结果
            logger.warning("answer.graded 投递初始化失败", exc_info=True)

    async def grade_standalone(
        self,
        db: Session,
        question_id: str,
        user_answer: Optional[str],
        status_hint: Optional[str],
        document_id: Optional[str] = None,
        request_ai_grade: Optional[bool] = None,
        attachments: Optional[list[str]] = None,
    ) -> dict:
        """对话里单题判分，不依赖刷题会话。"""
        question = db.get(GlobalQuestion, question_id)
        if not question:
            raise NotFoundError("题目不存在")

        from ..core.llm import prepare_images

        image_paths, file_ids = await prepare_images(attachments)

        status, grade_method, string_match_status, ai_reason = await self.grade_answer(
            question,
            user_answer,
            status_hint,
            request_ai_grade=bool(request_ai_grade),
            image_paths=image_paths,
            file_ids=file_ids,
        )

        if not document_id:
            prov = db.query(QuestionProvenance).filter_by(question_id=question_id).first()
            document_id = prov.document_id if prov else None

        correct_answer = None
        explanation = question.explanation
        citation = None
        if status != "correct":
            correct_answer = question.answer
            if document_id:
                prov = db.query(QuestionProvenance).filter_by(question_id=question_id, document_id=document_id).first()
                if not prov:
                    prov = db.query(QuestionProvenance).filter_by(question_id=question_id).first()
                if prov and prov.document_id:
                    seg = None
                    if prov.segment_id:
                        seg = db.get(DocumentSegment, prov.segment_id)
                    if not seg:
                        seg = db.query(DocumentSegment).filter_by(document_id=prov.document_id).first()
                    if seg:
                        citation = {
                            "doc_id": prov.document_id,
                            "segment_id": seg.id,
                            "title": seg.title,
                            "char_start": seg.char_start,
                            "char_end": seg.char_end,
                            "snippet": seg.content[:200],
                        }

        self.update_ref_stats(db, question_id, document_id, status)
        db.commit()

        return {
            "question_id": question_id,
            "status": status,
            "correct_answer": correct_answer,
            "explanation": explanation,
            "citation": citation,
            "grade_method": grade_method,
            "string_match_status": string_match_status,
            "ai_reason": ai_reason,
            "answered_count": 1,
            "total_questions": 1,
            "session_status": "active",
            "current_streak": _current_streak(db, question_id),
        }

    # ---- 结果 ----

    def get_results(self, db: Session, session: QuizSession) -> dict:
        rows = (
            db.query(QuizAnswer, GlobalQuestion)
            .join(GlobalQuestion, GlobalQuestion.id == QuizAnswer.question_id)
            .filter(QuizAnswer.session_id == session.id)
            .order_by(QuizAnswer.answered_at)
            .all()
        )
        image_base = document_image_base(session.document_id)
        correct = wrong = unknown = partial = 0
        items = []
        for a, gq in rows:
            if a.status == "correct":
                correct += 1
            elif a.status == "wrong":
                wrong += 1
            elif a.status == "unknown":
                unknown += 1
            elif a.status == "partial":
                # 上次漏了这支：partial 既不计数也不进错题汇总，
                # 页面出现「正确 2 + 错误 5 + 我不会 0 = 7」而实际作答 9 条的矛盾。
                partial += 1
            if a.status in ("wrong", "unknown", "partial"):
                items.append({
                    "question_id": gq.id,
                    "stem": absolutize_image_refs(gq.stem or "", image_base),
                    "user_answer": a.user_answer,
                    "status": a.status,
                    "correct_answer": absolutize_image_refs(gq.answer or "", image_base),
                    "explanation": absolutize_image_refs(gq.explanation or "", image_base),
                    "attachments": json.loads(a.attachments) if a.attachments else [],
                })
        total = db.query(QuizSessionQuestion).filter(QuizSessionQuestion.session_id == session.id).count()
        time_rows = (
            db.query(QuizAnswer.time_spent_seconds)
            .filter(QuizAnswer.session_id == session.id)
            .all()
        )
        total_time = sum(int(t[0] or 0) for t in time_rows)
        # 三类之和必须能与总题数对账：未作答 = 总题数 - 已作答，
        # 否则用户看到「7/10」却找不到剩下 3 题去哪了。
        answered = correct + wrong + unknown + partial
        return {
            "session_id": session.id,
            "status": session.status,
            "total_questions": total,
            "correct_count": correct,
            "wrong_count": wrong,
            "unknown_count": unknown,
            "partial_count": partial,
            "answered_count": answered,
            "unanswered_count": max(total - answered, 0),
            "total_time_spent_seconds": total_time,
            "items": items,
        }


    # ---- 单题详情（题目 + 统计 + 历次作答 + 来源）----

    def question_history(self, db: Session, question_id: str) -> dict:
        """题目详情页用：题目本身、累计统计、历次作答（含拍照的图）、来源文档。"""
        question = db.get(GlobalQuestion, question_id)
        if not question:
            raise NotFoundError("题目不存在")

        answers = (
            db.query(QuizAnswer)
            .filter(QuizAnswer.question_id == question_id)
            .order_by(QuizAnswer.answered_at.desc())
            .all()
        )
        correct = sum(1 for a in answers if a.status == "correct")
        wrong = sum(1 for a in answers if a.status == "wrong")
        unknown = sum(1 for a in answers if a.status == "unknown")
        attempt = len(answers)

        provs = (
            db.query(QuestionProvenance)
            .filter(QuestionProvenance.question_id == question_id)
            .all()
        )
        doc_ids = [p.document_id for p in provs if p.document_id]
        doc_names: dict[str, str] = {}
        if doc_ids:
            for d in db.query(Document).filter(Document.id.in_(doc_ids)).all():
                doc_names[d.id] = d.display_name or d.id

        return {
            "question": {
                "id": question.id,
                "question_type": question.question_type,
                "stem": question.stem,
                "options": json.loads(question.options) if question.options else None,
                "answer": question.answer,
                "explanation": question.explanation,
                "tags": parse_tags(question.tags) if question.tags else [],
                "html_content": question.html_content,
                "answer_params": question.answer_params,
                "material_id": question.material_id,
                "sub_index": question.sub_index,
            },
            "stats": {
                "attempt_count": attempt,
                "correct_count": correct,
                "wrong_count": wrong,
                "unknown_count": unknown,
                "accuracy_rate": round(correct / attempt, 3) if attempt else None,
                "current_streak": _current_streak(db, question_id),
                "last_status": answers[0].status if answers else None,
                "last_answered_at": (
                    answers[0].answered_at.isoformat()
                    if answers and answers[0].answered_at
                    else None
                ),
            },
            "answers": [
                {
                    "id": a.id,
                    "session_id": a.session_id,
                    "status": a.status,
                    "user_answer": a.user_answer,
                    "ai_reason": a.ai_reason,
                    "grade_method": a.grade_method,
                    "attachments": json.loads(a.attachments) if a.attachments else [],
                    "time_spent_seconds": a.time_spent_seconds,
                    "answered_at": a.answered_at.isoformat() if a.answered_at else None,
                }
                for a in answers
            ],
            "provenance": [
                {
                    "document_id": p.document_id,
                    "document_name": doc_names.get(p.document_id or ""),
                    "page_number": p.page_number,
                    "chapter_id": p.chapter_id,
                    "excerpt": ((p.excerpt or "")[:200] or None),
                }
                for p in provs
            ],
            "material_questions": self._material_siblings(db, question),
            "material": self._material_brief(db, question),
        }

    def _material_brief(self, db: Session, question: GlobalQuestion) -> dict | None:
        """题目所属材料的正文（详情页上方只显示一次，子题在其下切换）。"""
        if not question.material_id:
            return None
        m = db.get(QuestionMaterial, question.material_id)
        if not m:
            return None
        return {"id": m.id, "kind": m.kind, "title": m.title, "content": m.content}

    def _material_siblings(self, db: Session, question: GlobalQuestion) -> list[dict]:
        """同一材料下的全部小题（按 sub_index 排）。

        材料题在详情页要按「一篇材料 + 若干小题」组织，前端靠这个列表做子题切换，
        而不是每道题各自贴一遍材料。
        """
        if not question.material_id:
            return []
        rows = (
            db.query(GlobalQuestion)
            .filter(GlobalQuestion.material_id == question.material_id)
            .all()
        )
        rows.sort(key=lambda r: (r.sub_index is None, r.sub_index or 0, r.created_at or 0))
        doc_id = None
        prov = (
            db.query(QuestionProvenance)
            .filter(QuestionProvenance.question_id == question.id)
            .first()
        )
        if prov:
            doc_id = prov.document_id
        base = document_image_base(doc_id)
        return [
            {
                "id": r.id,
                "sub_index": r.sub_index,
                "question_type": r.question_type,
                "difficulty": r.difficulty,
                "stem": absolutize_image_refs(r.stem or "", base),
            }
            for r in rows
        ]


# 模块级单例：调用方仍用 quiz_service.xxx()
quiz_service = QuizService()
