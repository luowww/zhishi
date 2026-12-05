"""做题记录 / 学习计划 / 进度 的写入侧上云（best-effort）。

在业务 commit 之后调用；失败只记日志，不影响本地结果（离线仍可用）。
"""

from __future__ import annotations

import logging

from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)


def push_progress_safe(db: Session) -> None:
    try:
        from .cloud_import import push_progress
        from .sync import _access_token

        token = _access_token(db)
        if not token:
            return
        result = push_progress(db, token)
        if result.get("ok"):
            logger.info(
                "进度已上云：做题 %s / 计划 %s / 进度 %s",
                result.get("quiz_answers"),
                result.get("study_plans"),
                result.get("progress"),
            )
        else:
            logger.info("进度未上云（%s）", result.get("error"))
    except Exception:  # noqa: BLE001 - 上云失败不能影响做题/学习
        logger.warning("进度上云失败", exc_info=True)
