"""插件钩子总线。

知拾的插入点分两类（见 ``plugins/api.py``）：

- **provider**：替换某种能力（解析器、判题器、复习算法）。影响结果，
  找不到实现时要回退默认实现。
- **hook**：在某件事之后补充数据（比如题目要展示前挂上发音按钮）。只追加，
  **失败必须吞掉**——不能因为一个插件挂了，整条业务链路断掉。

本模块只管 hook。provider 等真有第二个实现时再加，避免过早抽象。

事件命名约定 ``<名词>.<时机>``，例如 ``question.presented``。

两种投递方式
------------

- :func:`emit`：**同步内联**，handler 的返回值可以**改写 payload**。
  用在「实体要发给前端前」这种必须拿到改写结果的地方（``emit_entity``）。
- :func:`emit_async`：**丢到线程池**，主流程立刻继续，返回值丢弃、异常只记日志。
  「资料上传 / 解析完成 / 判题结束」这类**热路径**和**纯通知类**事件必须用它：
  插件在钩子里查数据库、发 HTTP、跑模型都不会拖慢上传和判题。

**热路径用 emit_async，只有需要改写 payload 时才用同步 emit。**
"""

from __future__ import annotations

import logging
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Callable

logger = logging.getLogger(__name__)

# event -> [(priority, plugin_id, handler)]
_handlers: dict[str, list[tuple[int, str, Callable]]] = {}
_lock = threading.Lock()


def register(event: str, plugin_id: str, handler: Callable, priority: int = 100) -> None:
    """注册钩子。priority 小的先跑。"""
    with _lock:
        bucket = _handlers.setdefault(event, [])
        bucket.append((int(priority), plugin_id, handler))
        bucket.sort(key=lambda item: item[0])


def unregister_plugin(plugin_id: str) -> None:
    """插件被禁用/重载时清掉它的钩子。"""
    with _lock:
        for event, bucket in list(_handlers.items()):
            _handlers[event] = [item for item in bucket if item[1] != plugin_id]
            if not _handlers[event]:
                _handlers.pop(event, None)


def clear() -> None:
    with _lock:
        _handlers.clear()


def handlers_for(event: str) -> list[tuple[int, str, Callable]]:
    with _lock:
        return list(_handlers.get(event, []))


def emit(event: str, payload: dict) -> dict:
    """依次调用钩子，每个都能改写 payload。

    handler 返回 dict 表示"用这个替换 payload"，返回 None 表示不改。
    任何异常都只记日志——钩子不能影响主流程。

    **只在需要改写 payload 时用它**（如 ``emit_entity`` 给实体挂 extensions）。
    纯通知类 / 热路径（上传、解析完成、判题）请用 :func:`emit_async`：
    同步 emit 是在调用方线程里跑的，插件慢一点就直接拖慢接口响应。
    """
    handlers = handlers_for(event)
    if not handlers:
        return payload
    current = payload
    for _priority, plugin_id, handler in handlers:
        try:
            result = handler(current)
        except Exception as exc:
            logger.warning(
                "插件 %s 处理钩子 %s 失败，已跳过", plugin_id, event, exc_info=True
            )
            try:
                from . import log_buffer

                log_buffer.append(plugin_id, "warning", f"钩子 {event} 异常：{exc}")
            except Exception:  # noqa: BLE001 - 记日志失败不能再抛
                pass
            continue
        if isinstance(result, dict):
            current = result
    return current


# ---- 异步投递（热路径用）----
#
# 为什么要有两条路：``emit`` 是同步内联的，钩子里查一次数据库、发一次 HTTP
# 都会直接加在上传/判题接口的响应时间上。插件是第三方代码，不能让它决定
# 主流程快慢，所以通知类事件走这个线程池。
#
# 线程池很小（2 个 worker）且**不排队到爆**：积压超过 ``_MAX_PENDING`` 就丢事件
# 并记 warning —— 插件跟不上时宁可少收几个事件，也不能把内存吃光。

_EMIT_MAX_WORKERS = 2
_MAX_PENDING = 256

_executor_lock = threading.Lock()
_executor: ThreadPoolExecutor | None = None
_pending: set[Future] = set()


def _get_executor() -> ThreadPoolExecutor:
    global _executor
    with _executor_lock:
        if _executor is None:
            _executor = ThreadPoolExecutor(
                max_workers=_EMIT_MAX_WORKERS,
                thread_name_prefix="plugin-hook",
            )
        return _executor


def _run_handlers(event: str, payload: dict) -> None:
    """线程池里跑一遍 handler：返回值丢弃（异步没法改写主流程的数据）。"""
    for _priority, plugin_id, handler in handlers_for(event):
        try:
            handler(payload)
        except Exception as exc:
            logger.warning(
                "插件 %s 处理异步钩子 %s 失败，已跳过", plugin_id, event, exc_info=True
            )
            try:
                from . import log_buffer

                log_buffer.append(plugin_id, "warning", f"异步钩子 {event} 异常：{exc}")
            except Exception:  # noqa: BLE001
                pass


def _discard(fut: Future) -> None:
    with _executor_lock:
        _pending.discard(fut)


def emit_async(event: str, payload: dict) -> Future | None:
    """投递到线程池后立刻返回，**不阻塞调用方**。

    - 没有 handler 时直接返回 None，零开销（不会白起线程）。
    - 异常在 worker 线程里吞掉（只记 warning），不会冒到业务代码，也不会冒到
      返回的 Future 上——``future.result()`` 不会抛。
    - payload 会**浅拷贝**一份再交给 worker：插件改了也不会影响调用方后续用的 dict。
    - 积压超过上限（默认 256）时丢弃并记 warning，避免插件卡住时把队列撑爆。

    返回 Future 只给「测试 / 优雅退出时等一下」用（见 :func:`wait_pending`），
    业务代码不需要它。

    什么时候用：**热路径 + 纯通知**。上传（``document.uploaded``）、解析完成
    （``document.parsed``）、判题结束（``answer.graded``）、会话完成
    （``quiz.completed``）都是这类——插件收到事件后自己慢慢干活（写错题本、
    更新术语表、上报），主流程不等它。

    什么时候**不要**用：需要拿 handler 的返回值改写数据时（比如题目发给前端前
    挂 extensions），那种必须用同步的 :func:`emit`。
    """
    if not handlers_for(event):
        return None
    _prune_pending()
    with _executor_lock:
        if len(_pending) >= _MAX_PENDING:
            logger.warning(
                "插件异步钩子积压 %d 个，丢弃事件 %s（插件处理太慢或卡死）",
                len(_pending),
                event,
            )
            return None
    try:
        fut = _get_executor().submit(_run_handlers, event, dict(payload))
    except Exception:
        logger.warning("投递异步钩子 %s 失败", event, exc_info=True)
        return None
    with _executor_lock:
        _pending.add(fut)
    fut.add_done_callback(_discard)
    return fut


def _prune_pending() -> None:
    """清掉已完成的 Future，避免 _pending 只涨不落。"""
    with _executor_lock:
        done = [f for f in _pending if f.done()]
        for fut in done:
            _pending.discard(fut)


def wait_pending(timeout: float = 5.0) -> bool:
    """等已投递的异步钩子跑完；返回是否全部完成。

    给测试和优雅退出用——业务代码不要调它（那就变成同步了）。
    """
    deadline = time.monotonic() + max(0.0, timeout)
    while True:
        with _executor_lock:
            pending = list(_pending)
        if not pending:
            return True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        for fut in pending:
            try:
                fut.result(timeout=remaining)
            except Exception:  # pragma: no cover - worker 内部已吞异常
                pass


def has_handlers(event: str) -> bool:
    return bool(handlers_for(event))


# ---- 实体扩展槽（extensions）----


def add_extension(payload: dict, plugin_id: str, data: dict) -> dict:
    """往实体的 ``extensions`` 槽里塞一个插件的数据。

    前端不认识具体插件，只按固定键渲染（audio / words / dict / iframe …），
    见 ``frontend/src/components/blocks/EntityExtensions.tsx``。
    """
    if not isinstance(payload, dict) or not isinstance(data, dict) or not data:
        return payload
    extensions = payload.get("extensions")
    if not isinstance(extensions, dict):
        extensions = {}
    extensions[plugin_id] = {**extensions.get(plugin_id, {}), **data}
    payload["extensions"] = extensions
    return payload


def emit_entity(kind: str, payload: dict) -> dict:
    """实体要发给前端前调用：``kind`` 如 question / material / tip / message。"""
    return emit(f"{kind}.presented", payload)


def describe() -> dict[str, list[str]]:
    """当前注册了哪些事件、分别被哪些插件挂过（排查用）。"""
    out: dict[str, list[str]] = {}
    for event, bucket in list(_handlers.items()):
        out[event] = [f"{pid}@{prio}" for prio, pid, _fn in bucket]
    return out
