"""题目服务：入库（hash 去重）、溯源、文档级统计、查询、删除。

QuestionService 持有题目领域逻辑；纯函数（规范化/hash/输出）保留为模块级工具。
"""

from __future__ import annotations

import json
import logging
import re
import unicodedata
from typing import Optional

from sqlalchemy import func
from sqlalchemy.orm import Session

from ..core.errors import AppError
from ..models import (
    Document,
    GlobalQuestion,
    QuestionMaterial,
    QuestionProvenance,
    QuestionRef,
)
from ..utils import (
    absolutize_image_refs,
    document_image_base,
    parse_tags,
    sha256_hex,
)


# ---- 纯函数工具 ----

_WS_RE = re.compile(r"\s+")
_LEAD_NUM_RE = re.compile(r"^\s*(?:第?\s*\d+\s*[题、.．)）]|[（(]\s*\d+\s*[)）])\s*")
_OPTION_PREFIX_RE = re.compile(r"^\s*[a-zA-Z]\s*[.、．:：)）]\s*")
_TRAILING_PUNCT = "。．.？?！!；;：:，,、 "


def _norm_text(value) -> str:
    """题干/选项/答案的归一化文本：全角转半角、折叠空白、去尾部标点、忽略大小写。"""
    text = unicodedata.normalize("NFKC", str(value or ""))
    text = text.replace("\u3000", " ")
    text = _WS_RE.sub(" ", text).strip()
    text = text.rstrip(_TRAILING_PUNCT).strip()
    return text.lower()


def _norm_stem(value) -> str:
    text = _norm_text(value)
    # 去掉题号前缀（模型偶尔把「1.」「（2）」带进题干，同一道题会因此算成两道）
    text = _LEAD_NUM_RE.sub("", text).strip()
    return text


def _option_pairs(options) -> list[tuple[str, str]]:
    """把选项统一成 [(key, normalized_text)]；字符串选项视为没有 key。"""
    pairs: list[tuple[str, str]] = []
    if isinstance(options, dict):
        options = [options]
    for opt in options or []:
        if isinstance(opt, dict):
            key = str(opt.get("key") or "").strip().upper()
            text = _norm_text(opt.get("text") or opt.get("content") or "")
            pairs.append((key, text))
        else:
            text = _norm_text(opt)
            # 字符串选项可能自带 "A. xxx" 前缀，去掉后再参与比较
            text = _OPTION_PREFIX_RE.sub("", text).strip()
            pairs.append(("", text))
    return pairs


def _norm_options(options) -> list[str]:
    """选项文本集合（忽略选项顺序和 A/B/C/D 字母）。"""
    return sorted(text for _key, text in _option_pairs(options) if text)


def _norm_answer(answer, options) -> str:
    """答案归一：如果答案写的是选项字母，就折算成对应选项文本再比较。

    这样同一道题「选项打乱 + 答案字母跟着变」也能识别成重复题。
    """
    mapping = {key: text for key, text in _option_pairs(options) if key and text}
    if isinstance(answer, (list, tuple, set)):
        raw_items = [str(a) for a in answer]
    else:
        raw_items = [str(answer or "")]
    resolved: list[str] = []
    for item in raw_items:
        token = _norm_text(item).replace(" ", "").upper()
        if mapping and token:
            letters = [ch for ch in token if ch.isalpha()]
            other = [ch for ch in token if not ch.isalpha() and ch not in ",，、;；/"]
            if letters and not other and all(ch in mapping for ch in letters):
                resolved.extend(mapping[ch] for ch in letters)
                continue
        text = _norm_text(item)
        if text:
            resolved.append(text)
    return "|".join(sorted(set(resolved)))


def _canonical(question: dict, material_hash: Optional[str] = None) -> str:
    """规范化题目用于 hash：材料内容 + 题型 + 题干 + 选项 + 答案。

    - 题干/选项/答案做归一化（空白、全角半角、尾部标点、大小写、题号前缀），
      避免同一道题因为格式微差被当成新题重复入库；
    - 选项按文本排序、答案字母折算为选项文本，选项顺序变化也能识别为同一题；
    - 带 material_hash 时纳入 hash，避免不同材料下同一道子题被误判为重复。
    """
    options = question.get("options") or []
    parts = [
        _norm_stem(question.get("stem", "")),
        str(question.get("question_type") or "single_choice").strip().lower(),
        "|".join(_norm_options(options)),
        _norm_answer(question.get("answer", ""), options),
    ]
    if material_hash:
        parts.insert(0, f"material:{material_hash}")
    return "|".join(parts)


def _legacy_canonical(question: dict, material_hash: Optional[str] = None) -> str:
    """旧版 hash 规则（保留用于兼容已入库题目的 content_hash）。"""
    parts = [
        str(question.get("stem", "")),
        json.dumps(question.get("options", []), ensure_ascii=False, sort_keys=True),
        str(question.get("answer", "")),
    ]
    if material_hash:
        parts.insert(0, f"material:{material_hash}")
    return "|".join(parts)


def _hash_question(question: dict, material_hash: Optional[str] = None) -> str:
    return sha256_hex(_canonical(question, material_hash).encode("utf-8"))


def _hash_legacy_question(question: dict, material_hash: Optional[str] = None) -> str:
    return sha256_hex(_legacy_canonical(question, material_hash).encode("utf-8"))


def _hash_material(kind: str, content: str) -> str:
    return sha256_hex(f"{kind or ''}|{content or ''}".encode("utf-8"))


_DIFFICULTY_LABELS = {
    "简单": 1,
    "容易": 1,
    "基础": 1,
    "低": 1,
    "中等": 2,
    "一般": 2,
    "适中": 2,
    "中": 2,
    "困难": 3,
    "难": 3,
    "高难": 3,
    "高": 3,
}


def _norm_difficulty(value) -> Optional[int]:
    """难度归一：三档 1=简单 2=中等 3=困难。其余（缺省/越界/乱七八糟）一律 None。

    老题目 difficulty 为空表示「未标注」，不要强行折算成中间档。
    """
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if text in _DIFFICULTY_LABELS:
            return _DIFFICULTY_LABELS[text]
        try:
            value = int(float(text))
        except (TypeError, ValueError):
            return None
    try:
        n = int(value)
    except (TypeError, ValueError):
        return None
    return n if 1 <= n <= 3 else None


def _pages_from_json(raw: Optional[str]) -> list[int]:
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    out: list[int] = []
    for n in data:
        try:
            out.append(int(n))
        except (TypeError, ValueError):
            continue
    return sorted(set(out))


def _material_out(m: QuestionMaterial) -> dict:
    return {
        "id": m.id,
        "document_id": m.document_id,
        "kind": m.kind,
        "title": m.title,
        "content": m.content,
        "pages": _pages_from_json(m.pages_json),
        "chapter_id": m.chapter_id,
        "audio_ref": m.audio_ref,
        "created_at": m.created_at.isoformat() if m.created_at else None,
    }


def normalize_question(q: dict) -> dict | None:
    """规范题目标准形态。"""
    stem = str(q.get("stem", "")).strip()
    if not stem:
        return None
    qtype = q.get("question_type") or "single_choice"
    page_number = q.get("page_number")
    try:
        page_number = int(page_number) if page_number is not None else None
    except (TypeError, ValueError):
        page_number = None
    sub_index = q.get("sub_index")
    try:
        sub_index = int(sub_index) if sub_index is not None else None
    except (TypeError, ValueError):
        sub_index = None
    return {
        "stem": stem,
        "question_type": qtype,
        "options": q.get("options") or [],
        "answer": q.get("answer") or "",
        "explanation": q.get("explanation") or "",
        "tags": parse_tags(q.get("tags")),
        "source_type": q.get("source") or q.get("source_type") or "ai_generated",
        "reference_text": q.get("reference_text") or "",
        "html_content": q.get("html_content"),
        "answer_params": q.get("answer_params"),
        "difficulty": _norm_difficulty(q.get("difficulty")),
        "page_number": page_number,
        "chapter_id": str(q.get("chapter_id") or "").strip() or None,
        "material_id": str(q.get("material_id") or "").strip() or None,
        "sub_index": sub_index,
    }


def _question_out(
    gq: GlobalQuestion,
    ref: QuestionRef | None,
    doc_id: Optional[str],
    chapter_id: Optional[str] = None,
):
    tags = parse_tags(gq.tags)
    options = json.loads(gq.options) if gq.options else None
    if ref and ref.attempt_count > 0:
        user_status = ref.last_status
    else:
        user_status = None
    # 题干/答案/解析里的 images/xxx 统一改成绝对 URL：题目会在列表、详情、答题、
    # tip 等多个入口渲染，靠每个入口各自传 document_id 迟早漏一个（漏了就 404）
    image_base = document_image_base(doc_id)
    return {
        "id": gq.id,
        "stem": absolutize_image_refs(gq.stem or "", image_base),
        "question_type": gq.question_type,
        "options": options,
        "answer": absolutize_image_refs(gq.answer or "", image_base),
        "explanation": absolutize_image_refs(gq.explanation or "", image_base),
        "tags": tags,
        "source_type": gq.source_type,
        "document_id": doc_id,
        "chapter_id": chapter_id,
        "html_content": gq.html_content,
        "answer_params": gq.answer_params,
        "difficulty": gq.difficulty,
        "material_id": gq.material_id,
        "sub_index": gq.sub_index,
        "created_at": gq.created_at.isoformat() if gq.created_at else None,
        "user_answer_status": user_status,
        "attempt_count": ref.attempt_count if ref else 0,
    }


logger = logging.getLogger(__name__)


def _enqueue_question(db: Session, gq: GlobalQuestion) -> None:
    """把题目投进同步 outbox（失败不影响出题）。

    在业务 commit **之后**调用（`enqueue` 自己会 commit）。
    """
    try:
        from .sync import sync_service

        sync_service.enqueue(
            db,
            "global_questions",
            gq.id,
            "upsert",
            {
                "id": gq.id,
                "content_hash": gq.content_hash,
                "stem": gq.stem,
                "question_type": gq.question_type,
                "options": gq.options,
                "answer": gq.answer,
                "explanation": gq.explanation,
                "tags": gq.tags,
                "source_type": gq.source_type,
                "difficulty": gq.difficulty,
                "html_content": gq.html_content,
                "answer_params": gq.answer_params,
                "material_id": gq.material_id,
                "sub_index": gq.sub_index,
            },
        )
        # 溯源也要同步：没有它，另一台设备虽然能在题库里看到题，
        # 但 `list_questions(document_id=...)` 查不到，资料页显示「未出题」。
        for prov in (
            db.query(QuestionProvenance)
            .filter(QuestionProvenance.question_id == gq.id)
            .all()
        ):
            sync_service.enqueue(
                db,
                "question_provenance",
                prov.id,
                "upsert",
                {
                    "id": prov.id,
                    "question_id": prov.question_id,
                    "document_id": prov.document_id,
                    "excerpt": prov.excerpt,
                    "page_number": prov.page_number,
                    "chapter_id": prov.chapter_id,
                },
            )
    except Exception:  # noqa: BLE001 - 同步失败不能影响出题
        logger.warning(
            "enqueue global_questions 失败 id=%s", getattr(gq, "id", "?"), exc_info=True
        )


def _enqueue_provenance_delete(db: Session, provenance_id: str) -> None:
    """删除溯源的云端墓碑；否则云优先题目列表会在刷新后复活。"""
    try:
        from .sync import sync_service

        sync_service.enqueue(db, "question_provenance", provenance_id, "delete")
    except Exception:  # noqa: BLE001 - 本地删除不被同步故障打断
        logger.warning("enqueue question_provenance 删除失败 id=%s", provenance_id, exc_info=True)


class QuestionService:
    """题库领域服务。"""

    def store_question(
        self,
        db: Session,
        document: Document,
        question: dict,
    ) -> tuple[GlobalQuestion, bool]:
        """入库一道题。返回 (题目, 是否新建)。hash 相同则复用。"""
        q = normalize_question(question)
        if q is None:
            raise AppError("题目缺题干")

        material = None
        if q["material_id"]:
            material = db.get(QuestionMaterial, q["material_id"])
            if material is not None and material.document_id != document.id:
                material = None  # 材料不跨文档
        content_hash = _hash_question(q, material.content_hash if material else None)

        gq = db.query(GlobalQuestion).filter(GlobalQuestion.content_hash == content_hash).first()
        if gq is None:
            # 兼容旧数据：老题目存的是旧规则 hash，按旧规则再查一次
            legacy_hash = _hash_legacy_question(q, material.content_hash if material else None)
            if legacy_hash != content_hash:
                gq = (
                    db.query(GlobalQuestion)
                    .filter(GlobalQuestion.content_hash == legacy_hash)
                    .first()
                )
        if gq is None:
            # 老题目的 hash 是「原始文本」算的，归一化后仍可能撞不上：
            # 在同一文档已有题目里按新规范化规则比对一次，避免历史重复题继续累加。
            gq = self._find_normalized_duplicate(db, document, q, material)
        created = gq is None
        if created:
            gq = GlobalQuestion(
                content_hash=content_hash,
                stem=q["stem"],
                question_type=q["question_type"],
                options=json.dumps(q["options"], ensure_ascii=False) if q["options"] else None,
                answer=q["answer"],
                explanation=q["explanation"],
                tags=json.dumps(q["tags"], ensure_ascii=False) if q["tags"] else None,
                source_type=q["source_type"],
                html_content=q["html_content"],
                answer_params=q["answer_params"],
                difficulty=q["difficulty"],
                material_id=q["material_id"] if material else None,
                sub_index=q["sub_index"],
            )
            db.add(gq)
            db.flush()
        elif material and not gq.material_id:
            gq.material_id = material.id
            if q["sub_index"] is not None:
                gq.sub_index = q["sub_index"]

        # 复用的老题：难度为空时补上（已有的不覆盖）
        if not created and gq.difficulty is None and q["difficulty"] is not None:
            gq.difficulty = q["difficulty"]

        # 溯源
        existing = db.query(QuestionProvenance).filter_by(
            question_id=gq.id, document_id=document.id
        ).first()
        if not existing:
            db.add(QuestionProvenance(
                question_id=gq.id,
                document_id=document.id,
                excerpt=q["reference_text"][:500] or None,
                page_number=q.get("page_number"),
                chapter_id=q.get("chapter_id"),
            ))
        else:
            if existing.page_number is None and q.get("page_number") is not None:
                existing.page_number = q.get("page_number")
            if not existing.chapter_id and q.get("chapter_id"):
                existing.chapter_id = q.get("chapter_id")

        # 文档级 refs（统计，未写过则计数 0）
        ref = db.query(QuestionRef).filter_by(
            question_id=gq.id, document_id=document.id
        ).first()
        if not ref:
            db.add(QuestionRef(
                question_id=gq.id,
                document_id=document.id,
                collection_id=document.collection_id,
            ))

        return gq, created

    def _find_normalized_duplicate(
        self,
        db: Session,
        document: Document,
        q: dict,
        material: Optional[QuestionMaterial],
    ) -> Optional[GlobalQuestion]:
        """在本文档已有题目里按归一化规则找同题（兼容旧 hash 的历史数据）。"""
        try:
            rows = (
                db.query(GlobalQuestion)
                .join(QuestionProvenance, QuestionProvenance.question_id == GlobalQuestion.id)
                .filter(QuestionProvenance.document_id == document.id)
                .limit(2000)
                .all()
            )
            if not rows:
                return None
            target = _canonical(q, material.content_hash if material else None)
            material_cache: dict[str, Optional[str]] = {}
            for row in rows:
                try:
                    options = json.loads(row.options) if row.options else []
                except (TypeError, ValueError):
                    options = []
                mat_hash = None
                if row.material_id:
                    if row.material_id not in material_cache:
                        mat = db.get(QuestionMaterial, row.material_id)
                        material_cache[row.material_id] = mat.content_hash if mat else None
                    mat_hash = material_cache[row.material_id]
                candidate = _canonical(
                    {
                        "stem": row.stem,
                        "question_type": row.question_type,
                        "options": options,
                        "answer": row.answer,
                    },
                    mat_hash,
                )
                if candidate == target:
                    return row
        except Exception:  # noqa: BLE001 - 去重兜底失败不影响入库
            logger.warning("规范化去重查询失败 doc=%s", document.id, exc_info=True)
        return None

    def get_or_create_material(
        self,
        db: Session,
        document: Document,
        *,
        kind: str,
        title: str = "",
        content: str = "",
        pages: Optional[list[int]] = None,
        chapter_id: Optional[str] = None,
        audio_ref: Optional[str] = None,
    ) -> tuple[QuestionMaterial, bool]:
        """按 (文档, kind, 内容) 去重地取或建一个材料。返回 (材料, 是否新建)。"""
        kind = (kind or "").strip() or "material"
        content = (content or "").strip()
        audio_ref = (audio_ref or "").strip() or None
        if not content and not audio_ref:
            raise AppError("材料内容为空")
        content_hash = _hash_material(kind, content or f"audio:{audio_ref}")
        mat = (
            db.query(QuestionMaterial)
            .filter(
                QuestionMaterial.document_id == document.id,
                QuestionMaterial.content_hash == content_hash,
            )
            .first()
        )
        page_list = sorted({int(p) for p in (pages or []) if p is not None})
        created = mat is None
        if created:
            mat = QuestionMaterial(
                document_id=document.id,
                kind=kind,
                title=(title or "").strip()[:200] or None,
                content=content,
                pages_json=json.dumps(page_list) if page_list else None,
                chapter_id=chapter_id or None,
                audio_ref=audio_ref or None,
                content_hash=content_hash,
            )
            db.add(mat)
            db.flush()
        else:
            # 复用已有材料：并入覆盖页；补标题
            covered = _pages_from_json(mat.pages_json)
            merged = sorted(set(covered) | set(page_list))
            if merged and merged != covered:
                mat.pages_json = json.dumps(merged)
            if not mat.title and (title or "").strip():
                mat.title = (title or "").strip()[:200]
            if not mat.audio_ref and audio_ref:
                mat.audio_ref = audio_ref
        return mat, created

    def get_material(self, db: Session, material_id: str) -> Optional[QuestionMaterial]:
        if not material_id:
            return None
        return db.get(QuestionMaterial, material_id)

    def materials_covering(
        self,
        db: Session,
        document_id: str,
        pages: list[int],
    ) -> list[QuestionMaterial]:
        """返回覆盖了给定页面中任意一页的材料（按创建时间倒序）。"""
        want = {int(p) for p in (pages or []) if p is not None}
        if not document_id or not want:
            return []
        rows = (
            db.query(QuestionMaterial)
            .filter(QuestionMaterial.document_id == document_id)
            .order_by(QuestionMaterial.created_at.desc())
            .all()
        )
        return [m for m in rows if set(_pages_from_json(m.pages_json)) & want]

    def list_materials(
        self,
        db: Session,
        *,
        document_id: Optional[str] = None,
        keyword: Optional[str] = None,
        limit: int = 50,
    ) -> list[dict]:
        """列出材料（可按文档 / 关键词过滤），供笔记侧栏检索。"""
        q = db.query(QuestionMaterial)
        if document_id:
            q = q.filter(QuestionMaterial.document_id == document_id)
        rows = q.order_by(QuestionMaterial.created_at.desc()).all()
        kw = (keyword or "").strip().lower()
        if kw:
            rows = [
                m for m in rows
                if kw in f"{m.title or ''}\n{m.content or ''}".lower()
            ]
        if limit and limit > 0:
            rows = rows[:limit]
        return [_material_out(m) for m in rows]

    def attach_materials(self, db: Session, items: list[dict]) -> list[dict]:
        """给题目输出补上 material 详情（批量查询，避免 N+1）。"""
        ids = {it.get("material_id") for it in items if it.get("material_id")}
        if not ids:
            return items
        mats = {
            m.id: _material_out(m)
            for m in db.query(QuestionMaterial).filter(QuestionMaterial.id.in_(ids)).all()
        }
        for it in items:
            mid = it.get("material_id")
            if mid:
                it["material"] = mats.get(mid)
        return items

    def list_questions(
        self,
        db: Session,
        document_id: Optional[str] = None,
        collection_id: Optional[str] = None,
        keyword: Optional[str] = None,
        group_id: Optional[str] = None,
        chapter_id: Optional[str] = None,
    ) -> dict:
        """列出题目（带文档级统计）。``chapter_id`` 给了就只取那一章的题。

        用 **outerjoin** 而不是 join：多端同步来的题只有 global_questions、
        没有 question_provenance（不知道来自哪本书哪一页）。INNER JOIN 会把
        这些题整批过滤掉，导致「题库」列表空白（详情接口却能查到）。
        """
        q = db.query(GlobalQuestion).outerjoin(
            QuestionProvenance,
            QuestionProvenance.question_id == GlobalQuestion.id,
        )
        scope_doc_ids: list[str] | None = None
        if group_id:
            from ..models import Document

            scope_doc_ids = [
                r[0] for r in db.query(Document.id).filter(Document.group_id == group_id).all()
            ]
            if not scope_doc_ids:
                return {
                    "questions": [],
                    "total": 0,
                    "document_id": document_id,
                    "collection_id": collection_id,
                    "group_id": group_id,
                    "answered_count": 0,
                    "correct_count": 0,
                    "wrong_count": 0,
                    "unknown_count": 0,
                    "best_streak": 0,
                }
            q = q.filter(QuestionProvenance.document_id.in_(scope_doc_ids))
        elif document_id:
            scope_doc_ids = [document_id]
            q = q.filter(QuestionProvenance.document_id == document_id)
        if collection_id:
            q = q.join(QuestionRef, QuestionRef.question_id == GlobalQuestion.id).filter(
                QuestionRef.collection_id == collection_id
            )
        if keyword:
            q = q.filter(GlobalQuestion.stem.like(f"%{keyword}%"))
        if chapter_id:
            # 只取这一章的题：靠题目溯源里的 chapter_id 过滤
            q = q.filter(QuestionProvenance.chapter_id == chapter_id)

        # 去重（组内同题可能多 provenance）
        questions = q.order_by(GlobalQuestion.created_at.desc()).all()
        seen: set[str] = set()
        unique: list = []
        for gq in questions:
            if gq.id in seen:
                continue
            seen.add(gq.id)
            unique.append(gq)
        questions = unique
        total = len(questions)

        result = []
        for gq in questions:
            doc_id = document_id
            prov = None
            if doc_id:
                prov = db.query(QuestionProvenance).filter_by(
                    question_id=gq.id, document_id=doc_id
                ).first()
            elif scope_doc_ids:
                prov = (
                    db.query(QuestionProvenance)
                    .filter(
                        QuestionProvenance.question_id == gq.id,
                        QuestionProvenance.document_id.in_(scope_doc_ids),
                    )
                    .first()
                )
                doc_id = prov.document_id if prov else None
            else:
                prov = db.query(QuestionProvenance).filter_by(question_id=gq.id).first()
                doc_id = prov.document_id if prov else None
            ref = None
            if scope_doc_ids and len(scope_doc_ids) > 1:
                refs = (
                    db.query(QuestionRef)
                    .filter(
                        QuestionRef.question_id == gq.id,
                        QuestionRef.document_id.in_(scope_doc_ids),
                    )
                    .all()
                )
                for r in refs:
                    if ref is None or (r.attempt_count or 0) > (ref.attempt_count or 0):
                        ref = r
            elif doc_id:
                ref = db.query(QuestionRef).filter_by(question_id=gq.id, document_id=doc_id).first()
            result.append(_question_out(
                gq, ref, doc_id, chapter_id=prov.chapter_id if prov else None,
            ))

        # 统计
        answered = correct = wrong = unknown = 0
        best_streak = 0
        if scope_doc_ids:
            refs = db.query(QuestionRef).filter(QuestionRef.document_id.in_(scope_doc_ids)).all()
            for r in refs:
                answered += r.attempt_count or 0
                correct += r.correct_count or 0
                wrong += r.wrong_count or 0
                unknown += r.unknown_count or 0
                best_streak = max(best_streak, r.best_streak or 0)

        self.attach_materials(db, result)
        return {
            "questions": result,
            "total": total,
            "document_id": document_id,
            "collection_id": collection_id,
            "group_id": group_id,
            "answered_count": answered,
            "correct_count": correct,
            "wrong_count": wrong,
            "unknown_count": unknown,
            "best_streak": best_streak,
        }

    def get_question(self, db: Session, question_id: str) -> dict:
        gq = db.get(GlobalQuestion, question_id)
        if not gq:
            raise AppError("题目不存在", status_code=404)
        provs = db.query(QuestionProvenance).filter_by(question_id=question_id).all()
        provenance = [
            {
                "id": p.id,
                "document_id": p.document_id,
                "segment_id": p.segment_id,
                "excerpt": p.excerpt,
                "page_number": p.page_number,
                "chapter_id": p.chapter_id,
            }
            for p in provs
        ]
        out = {
            **_question_out(
                gq, None, provs[0].document_id if provs else None,
                chapter_id=provs[0].chapter_id if provs else None,
            ),
            "provenance": provenance,
        }
        self.attach_materials(db, [out])
        return out

    def delete_by_document(self, db: Session, document_id: str) -> int:
        provs = db.query(QuestionProvenance).filter_by(document_id=document_id).all()
        provenance_ids = [p.id for p in provs]
        question_ids = {p.question_id for p in provs}
        db.query(QuestionProvenance).filter_by(document_id=document_id).delete()
        db.query(QuestionRef).filter_by(document_id=document_id).delete()
        db.query(QuestionMaterial).filter_by(document_id=document_id).delete()
        db.commit()
        for provenance_id in provenance_ids:
            _enqueue_provenance_delete(db, provenance_id)
        return len(question_ids)

    def delete_bulk(
        self,
        db: Session,
        document_id: Optional[str] = None,
        collection_id: Optional[str] = None,
        question_ids: Optional[list[str]] = None,
    ) -> int:
        q = db.query(QuestionRef)
        if document_id:
            q = q.filter(QuestionRef.document_id == document_id)
        if collection_id:
            q = q.filter(QuestionRef.collection_id == collection_id)
        if question_ids:
            q = q.filter(QuestionRef.question_id.in_(question_ids))
        deleted = q.delete()
        db.commit()
        return deleted

    def page_question_counts(self, db: Session, document_id: str) -> dict[int, int]:
        """各页已入库题目数量。"""
        rows = (
            db.query(QuestionProvenance.page_number, func.count())
            .filter(
                QuestionProvenance.document_id == document_id,
                QuestionProvenance.page_number.isnot(None),
            )
            .group_by(QuestionProvenance.page_number)
            .all()
        )
        return {int(page): int(n) for page, n in rows if page is not None}


# 模块级单例：调用方仍用 question_service.xxx()
question_service = QuestionService()
