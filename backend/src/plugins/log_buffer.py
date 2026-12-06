"""插件运行日志：每插件一个环形缓冲，供设置页排障。

为什么单独存：插件抛的异常大多被 hooks/loader 吞掉（这是设计），
如果只写进程日志，用户在 UI 上永远看不到"插件为什么没反应"。
这里保留最近 500 行，`GET /api/v1/system/plugins/{id}/logs` 暴露给前端。
"""

from __future__ import annotations

import logging
import threading
import time
from collections import deque
from typing import Any, Optional

logger = logging.getLogger(__name__)

MAX_LINES = 500


class _Buffer:
    __slots__ = ("lines", "seq")

    def __init__(self) -> None:
        self.lines: deque[dict[str, Any]] = deque(maxlen=MAX_LINES)
        self.seq = 0


_buffers: dict[str, _Buffer] = {}
# 可重入锁：append() 持锁时会调用 _buffer()，后者也要拿锁——普通 Lock 会自死锁
_lock = threading.RLock()


def _buffer(plugin_id: str) -> _Buffer:
    with _lock:
        buf = _buffers.get(plugin_id)
        if buf is None:
            buf = _Buffer()
            _buffers[plugin_id] = buf
        return buf


_MAX_MESSAGE_CHARS = 4000


def append(plugin_id: str, level: str, message: str, **extra: Any) -> None:
    """写一行日志；``level`` 取 ``debug/info/warning/error``。"""
    plugin_id = str(plugin_id or "").strip()
    if not plugin_id:
        return
    text = str(message)
    if len(text) > _MAX_MESSAGE_CHARS:
        text = text[:_MAX_MESSAGE_CHARS] + "…（已截断）"
    # extra 里的值可能不是 JSON 友好的（Path/bytes/异常），统一转字符串
    safe_extra = {str(k): str(v)[:500] for k, v in (extra or {}).items()} if extra else {}
    with _lock:
        buf = _buffer(plugin_id)
        buf.seq += 1
        buf.lines.append(
            {
                "seq": buf.seq,
                "ts": time.time(),
                "level": level,
                "message": text,
                **({"extra": safe_extra} if safe_extra else {}),
            }
        )


def get(plugin_id: str, *, limit: int = 200, since: Optional[int] = None) -> list[dict[str, Any]]:
    """取该插件的日志，``since`` 是上一页最大 seq（不含）。

    读接口**不能创建 buffer**：否则请求任意 plugin_id 都能让内存里多一个空缓冲。
    """
    with _lock:
        buf = _buffers.get(plugin_id)
        rows = list(buf.lines) if buf is not None else []
    if since is not None:
        rows = [row for row in rows if int(row.get("seq") or 0) > int(since)]
    return rows[-max(1, min(int(limit or 200), MAX_LINES)) :]


def clear(plugin_id: Optional[str] = None) -> None:
    """清空某个插件或全部（插件页"清空"按钮用）。"""
    with _lock:
        if plugin_id is None:
            _buffers.clear()
            return
        buf = _buffers.get(str(plugin_id))
        if buf is not None:
            buf.lines.clear()


class PluginLogger:
    """``api.log`` 的实现：同时写环形缓冲与进程日志。"""

    __slots__ = ("plugin_id",)

    def __init__(self, plugin_id: str) -> None:
        self.plugin_id = plugin_id

    def _log(self, level: str, message: str, *args: Any, **extra: Any) -> None:
        text = message % args if args else str(message)
        append(self.plugin_id, level, text, **extra)
        logger.log(
            {"debug": logging.DEBUG, "info": logging.INFO, "warning": logging.WARNING, "error": logging.ERROR}.get(
                level, logging.INFO
            ),
            "[plugin:%s] %s",
            self.plugin_id,
            text,
        )

    def debug(self, message: str, *args: Any, **extra: Any) -> None:
        self._log("debug", message, *args, **extra)

    def info(self, message: str, *args: Any, **extra: Any) -> None:
        self._log("info", message, *args, **extra)

    def warning(self, message: str, *args: Any, **extra: Any) -> None:
        self._log("warning", message, *args, **extra)

    def error(self, message: str, *args: Any, **extra: Any) -> None:
        self._log("error", message, *args, **extra)


_loggers: dict[str, PluginLogger] = {}
_logger_lock = threading.Lock()


def plugin_logger(plugin_id: str) -> PluginLogger:
    with _logger_lock:
        inst = _loggers.get(plugin_id)
        if inst is None:
            inst = PluginLogger(plugin_id)
            _loggers[plugin_id] = inst
        return inst
