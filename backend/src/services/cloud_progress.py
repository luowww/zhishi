"""做题记录 / 学习计划 / 进度 的写入侧上云（best-effort）。

业务 commit 之后调用。直接上传只是专用业务读接口的加速通道，通用 outbox
才是可靠队列；因此这里短防抖后在后台执行，不能让 zhixu 超时阻塞答题请求。
"""

from __future__ import annotations

import logging
import threading

from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

_timer_lock = threading.Lock()
_timer: threading.Timer | None = None


def _push_detached(bind) -> None:
    try:
        from .cloud_import import push_progress
        from .sync import _access_token

        # 绑定触发时的 engine，避免定时器触发前切换账号后写到另一账号。
        with Session(bind=bind) as db:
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
    except Exception:  # noqa: BLE001 - 通用 outbox 会保留并 retries
        logger.warning("进度上云失败", exc_info=True)


def push_progress_safe(db: Session) -> None:
    """合并短时间内的连续写进度，并在后台推送，立即返回调用方。"""
    global _timer
    try:
        bind = db.get_bind()
    except Exception:  # noqa: BLE001
        return
    with _timer_lock:
        if _timer is not None:
            _timer.cancel()
        timer = threading.Timer(0.5, _push_detached, args=(bind,))
        timer.daemon = True
        _timer = timer
        timer.start()
