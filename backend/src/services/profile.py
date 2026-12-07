"""单用户档案：名字、身份、引导状态。"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional

from sqlalchemy.orm import Session

from ..models.goal import UserProfile
from .task import USER_ID, get_active_goal, goal_out


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _enqueue_profile(db: Session, row: UserProfile) -> None:
    """把档案变更投进同步 outbox（引导状态、昵称、Tina 风格等跨设备一致）。

    没有这一步的话：平板走完引导（onboarding_status=done），笔记本还是
    pending，用户要重走一遍引导。
    """
    try:
        from .sync import sync_service

        sync_service.enqueue(
            db,
            "user_profiles",
            str(row.user_id),
            "upsert",
            {
                "user_id": row.user_id,
                "nickname": row.nickname,
                "role": row.role,
                "onboarding_status": row.onboarding_status,
                "onboarding_session_id": row.onboarding_session_id,
                "tina_style": row.tina_style,
                "study_tier": row.study_tier,
                "task_max_daily_count": row.task_max_daily_count,
                "task_max_study_minutes": row.task_max_study_minutes,
                "tina_memory_json": row.tina_memory_json,
                "updated_at": (
                    row.updated_at.isoformat() if row.updated_at else None
                ),
            },
        )
    except Exception:  # noqa: BLE001 - 同步失败不能影响档案更新
        import logging

        logging.getLogger(__name__).warning(
            "enqueue user_profiles 失败 user_id=%s",
            getattr(row, "user_id", "?"),
            exc_info=True,
        )


def get_or_create_profile(db: Session) -> UserProfile:
    row = db.get(UserProfile, USER_ID)
    if row:
        return row
    row = UserProfile(user_id=USER_ID, onboarding_status="pending")
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def profile_out(db: Session, row: Optional[UserProfile] = None) -> dict[str, Any]:
    row = row or get_or_create_profile(db)
    goal = get_active_goal(db)
    style = (row.tina_style or "default").strip() or "default"
    return {
        "user_id": row.user_id,
        "nickname": row.nickname,
        "role": row.role,
        "onboarding_status": row.onboarding_status or "pending",
        "has_goal": bool(goal and goal.text),
        "goal": goal_out(goal) if goal else None,
        "onboarding_session_id": row.onboarding_session_id,
        "tina_style": style,
        "study_tier": get_study_tier(db),
        "task_max_daily_count": row.task_max_daily_count if (row.task_max_daily_count or 0) > 0 else None,
        "task_max_study_minutes": row.task_max_study_minutes if (row.task_max_study_minutes or 0) > 0 else None,
    }


def get_tina_style(db: Session) -> str:
    row = get_or_create_profile(db)
    style = (row.tina_style or "default").strip() or "default"
    return style if style in ("default", "tsundere") else "default"


# 学习强度档位：温柔（少题）/ 标准 / 严格（多题、多易错）
STUDY_TIERS = ("gentle", "normal", "strict")


def get_study_tier(db: Session) -> str:
    row = get_or_create_profile(db)
    tier = (getattr(row, "study_tier", None) or "normal").strip() or "normal"
    return tier if tier in STUDY_TIERS else "normal"


def toggle_tina_style(db: Session) -> str:
    """在 default ↔ tsundere 之间切换，返回切换后的风格。"""
    row = get_or_create_profile(db)
    current = get_tina_style(db)
    nxt = "default" if current == "tsundere" else "tsundere"
    row.tina_style = nxt
    row.updated_at = _now()
    db.commit()
    db.refresh(row)
    return nxt


def update_profile(
    db: Session,
    *,
    nickname: Optional[str] = None,
    role: Optional[str] = None,
    onboarding_status: Optional[str] = None,
    onboarding_session_id: Optional[str] = None,
    tina_style: Optional[str] = None,
    study_tier: Optional[str] = None,
    task_max_daily_count: Optional[int] = None,
    task_max_study_minutes: Optional[int] = None,
    set_task_max_daily_count: bool = False,
    set_task_max_study_minutes: bool = False,
) -> UserProfile:
    row = get_or_create_profile(db)
    if nickname is not None:
        text = nickname.strip()
        row.nickname = text or None
    if role is not None:
        text = role.strip()
        row.role = text or None
    if onboarding_status is not None:
        row.onboarding_status = onboarding_status
    if onboarding_session_id is not None:
        row.onboarding_session_id = onboarding_session_id
    if tina_style is not None:
        style = tina_style.strip() or "default"
        row.tina_style = style if style in ("default", "tsundere") else "default"
    if study_tier is not None:
        tier = study_tier.strip() or "normal"
        row.study_tier = tier if tier in STUDY_TIERS else "normal"
    if set_task_max_daily_count:
        try:
            n = int(task_max_daily_count or 0)
        except (TypeError, ValueError):
            n = 0
        row.task_max_daily_count = n if n > 0 else None
    if set_task_max_study_minutes:
        try:
            n = int(task_max_study_minutes or 0)
        except (TypeError, ValueError):
            n = 0
        row.task_max_study_minutes = n if n > 0 else None
    row.updated_at = _now()
    db.commit()
    db.refresh(row)
    _enqueue_profile(db, row)
    return row
