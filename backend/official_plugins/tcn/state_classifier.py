"""统一状态分档判定（Single Source of Truth，5 态：含未开始）。"""

from __future__ import annotations

from typing import Any

STATUSES = ("unseen", "familiar", "risk", "verify", "mastered")


def classify_status(
    *,
    total_steps: int,
    visited: bool,
    mastery: float | None,
    attempts: int | None = None,
    confidence: float | None = None,
    is_vulnerability: bool = False,
    is_gap: bool = False,
    is_lvr_blocking_parent: bool = False,
) -> str:
    """严格优先级：unseen > familiar > risk > verify > mastered。"""
    if total_steps <= 0 or not visited or mastery is None:
        return "unseen"
    value = float(mastery)
    if is_vulnerability:
        return "familiar"
    if is_gap or is_lvr_blocking_parent or value < 0.60:
        return "risk"
    if (attempts is not None and attempts < 2) or (0.60 <= value < 0.70) or (
        confidence is not None and confidence < 0.50
    ):
        return "verify"
    return "mastered"


def node_view(
    *,
    total_steps: int,
    node_id: str,
    name: str,
    mastery: Any,
    visited: bool,
    confidence: Any = None,
    attempts: int = 0,
    correct: int = 0,
    wrong: int = 0,
    unknown: int = 0,
    is_vulnerability: bool = False,
    is_gap: bool = False,
    is_lvr_blocking_parent: bool = False,
    exam_weight: str | None = None,
) -> dict:
    """归一单个节点展示对象：未访问节点强制 mastery=None/status=unseen。"""
    visited_flag = bool(visited) and total_steps > 0
    mastery_val = None
    if visited_flag:
        try:
            mastery_val = float(mastery) if mastery is not None else None
        except (TypeError, ValueError):
            mastery_val = None
    conf_val = None
    if visited_flag and confidence is not None:
        try:
            conf_val = float(confidence)
        except (TypeError, ValueError):
            conf_val = None
    status = classify_status(
        total_steps=total_steps,
        visited=visited_flag,
        mastery=mastery_val,
        attempts=attempts,
        confidence=conf_val,
        is_vulnerability=is_vulnerability,
        is_gap=is_gap,
        is_lvr_blocking_parent=is_lvr_blocking_parent,
    )
    out = {
        "id": node_id,
        "name": name,
        "mastery": mastery_val,
        "status": status,
        "visited": visited_flag,
        "confidence": conf_val,
        "attempts": int(attempts or 0),
        "correct": int(correct or 0),
        "wrong": int(wrong or 0),
        "unknown": int(unknown or 0),
    }
    if exam_weight is not None:
        out["exam_weight"] = exam_weight
    return out
