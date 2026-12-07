"""插件钩子总线（hook / 业务事件 / 生命周期）。

知拾的插入点分三类（见 ``plugins/api.py``）：

- **provider**：替换某种能力（解析器、判题器、复习算法）。影响结果，
  找不到实现时要回退默认实现。
- **hook**：在某件事之后补充数据（比如题目要展示前挂上发音按钮）。只追加，
  **失败必须吞掉**——不能因为一个插件挂了，整条业务链路断掉。入口 ``api.on``。
- **业务事件**（P4/F10）：``api.on_event`` 监听 ``document.imported`` /
  ``answer.graded`` / ``question.presented`` / ``task.completed``。payload 有
  稳定 schema（见 ``plugins/events.py``），只派发给**已加载且声明了
  ``events`` 权限**的插件；投递全异步、有队列上限、单钩子 5s 超时。
- **生命周期**（P4/F10）：``api.on_install / on_enable / on_disable /
  on_uninstall``。安装成功后、启用后、停用前、**删除代码/数据前**执行；
  单个钩子 ≤5s 超时，异常隔离（插件日志 + registry errors），不阻塞启停/卸载。

本模块只管三类投递的注册表与执行语义。provider 等真有第二个实现时再加，
避免过早抽象。

事件命名约定 ``<名词>.<时机>``，例如 ``question.presented``。

两种投递方式（hook 总线）
------------------------

- :func:`emit`：**同步内联**，handler 的返回值可以**改写 payload**。
  用在「实体要发给前端前」这种必须拿到改写结果的地方（``emit_entity``）。
- :func:`emit_async`：**丢到线程池**，主流程立刻继续，返回值丢弃、异常只记日志。
  「资料上传 / 解析完成 / 判题结束」这类**热路径**和**纯通知类**事件必须用它：
  插件在钩子里查数据库、发 HTTP、跑模型都不会拖慢上传和判题。

**热路径用 emit_async，只有需要改写 payload 时才用同步 emit。**
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import threading
import time
from concurrent.futures import Future
from typing import Callable, Optional

logger = logging.getLogger(__name__)

# ---- 注册表（三套，一起由 unregister_plugin / clear 清理）----
#
# 1) hook 总线：event -> [(priority, plugin_id, handler)]（api.on）
_handlers: dict[str, list[tuple[int, str, Callable]]] = {}
# 2) 业务事件（api.on_event）：event -> [(priority, plugin_id, handler)]。
#    与 hook 总线**分开**：``api.on("question.presented")`` 是历史同步可改写钩子，
#    ``api.on_event("question.presented")`` 是 F10 业务通知，语义/权限/执行都不同。
_event_handlers: dict[str, list[tuple[int, str, Callable]]] = {}
# 3) 生命周期钩子：plugin_id -> lifecycle_event -> [(priority, handler)]
_lifecycle: dict[str, dict[str, list[tuple[int, Callable]]]] = {}
_lock = threading.Lock()


def _add_sorted(bucket: list[tuple], item: tuple) -> None:
    """按 priority 稳定插入（list.sort 是稳定的，同优先级保持注册顺序）。"""
    bucket.append(item)
    bucket.sort(key=lambda entry: entry[0])


# ---------------------------------------------------------------- hook 总线


def register(event: str, plugin_id: str, handler: Callable, priority: int = 100) -> None:
    """注册 hook（``api.on``）。priority 小的先跑。"""
    with _lock:
        _add_sorted(_handlers.setdefault(event, []), (int(priority), plugin_id, handler))


def handlers_for(event: str) -> list[tuple[int, str, Callable]]:
    with _lock:
        return list(_handlers.get(event, []))


# ---------------------------------------------------------------- 业务事件注册


def register_event(event: str, plugin_id: str, handler: Callable, priority: int = 100) -> bool:
    """注册业务事件监听（``api.on_event``）；权限与 schema 校验在 ``plugins/events.py``。

    返回 False 表示超过单插件监听数量上限（``MAX_EVENT_LISTENERS_PER_PLUGIN``）。
    """
    with _lock:
        if _plugin_event_listener_count(plugin_id) >= MAX_EVENT_LISTENERS_PER_PLUGIN:
            return False
        _add_sorted(
            _event_handlers.setdefault(event, []), (int(priority), plugin_id, handler)
        )
    return True


def event_handlers_for(event: str) -> list[tuple[int, str, Callable]]:
    with _lock:
        return list(_event_handlers.get(event, []))


def has_event_handlers(event: str) -> bool:
    return bool(event_handlers_for(event))


# ---------------------------------------------------------------- 生命周期注册

#: 生命周期事件名（安装 / 启用 / 停用 / 卸载）。安装钩子在 reload **之后**执行
#: （插件代码已加载，才能注册它的 on_install）；卸载钩子在删除代码/数据**之前**执行。
LIFECYCLE_EVENTS = frozenset({"install", "enable", "disable", "uninstall"})

#: 单个生命周期钩子 / 异步事件 handler 的超时（秒）。线程杀不掉，超时后继续
#: 下一个钩子，并把超时如实写进执行报告。
LIFECYCLE_TIMEOUT = 5.0

#: 异步 hook / 业务事件 handler 的单个超时；与生命周期一致（5s）。单独命名是为了
#: 测试能 monkeypatch，不影响生命周期钩子的默认行为。
EVENT_HANDLER_TIMEOUT = LIFECYCLE_TIMEOUT

#: 一次生命周期事件执行的总预算（秒）：钩子数再多也不能把停用/卸载请求拖过这个上限。
LIFECYCLE_TOTAL_BUDGET = 10.0

#: 注册数量上限：防插件无限注册把事件表/生命周期执行时间撑爆。
MAX_EVENT_LISTENERS_PER_PLUGIN = 32
MAX_LIFECYCLE_HOOKS_PER_PLUGIN = 16

#: 连续超时 N 次 → 该插件进入 unhealthy 冷却期，事件派发跳过它（避免一个卡死插件
#: 持续占用执行槽）。冷却结束后的第一条事件当探针，成功即恢复。
MAX_CONSECUTIVE_TIMEOUTS = 3
UNHEALTHY_COOLDOWN = 120.0


def _plugin_event_listener_count(plugin_id: str) -> int:
    """该插件当前注册的业务事件监听总数（调用方需持 ``_lock``）。"""
    return sum(
        1
        for bucket in _event_handlers.values()
        for _prio, pid, _fn in bucket
        if pid == plugin_id
    )


def _plugin_lifecycle_hook_count(plugin_id: str) -> int:
    """该插件当前注册的生命周期钩子总数（调用方需持 ``_lock``）。"""
    return sum(
        len(bucket) for bucket in _lifecycle.get(plugin_id, {}).values()
    )


def register_lifecycle(
    plugin_id: str, event: str, handler: Callable, priority: int = 100
) -> bool:
    """注册生命周期钩子；event 不合法 / 超过数量上限返回 False。"""
    event = str(event or "").strip().lower()
    if event not in LIFECYCLE_EVENTS:
        return False
    with _lock:
        if _plugin_lifecycle_hook_count(plugin_id) >= MAX_LIFECYCLE_HOOKS_PER_PLUGIN:
            return False
        bucket = _lifecycle.setdefault(plugin_id, {}).setdefault(event, [])
        _add_sorted(bucket, (int(priority), handler))
    return True


def lifecycle_handlers(plugin_id: str, event: str) -> list[tuple[int, Callable]]:
    with _lock:
        return list(_lifecycle.get(plugin_id, {}).get(event, []))


def lifecycle_events_for(plugin_id: str) -> list[str]:
    """该插件注册了哪些生命周期钩子（只做展示/排查）。"""
    with _lock:
        return sorted(
            event for event, bucket in _lifecycle.get(plugin_id, {}).items() if bucket
        )


def event_names_for(plugin_id: str) -> list[str]:
    """该插件订阅了哪些业务事件（只做展示/排查）。"""
    with _lock:
        return sorted(
            event
            for event, bucket in _event_handlers.items()
            if any(item[1] == plugin_id for item in bucket)
        )


# ---------------------------------------------------------------- 清理


def unregister_plugin(plugin_id: str) -> None:
    """插件被禁用/重载时清掉它的 hook、业务事件监听、生命周期钩子。"""
    with _lock:
        for event, bucket in list(_handlers.items()):
            _handlers[event] = [item for item in bucket if item[1] != plugin_id]
            if not _handlers[event]:
                _handlers.pop(event, None)
        for event, bucket in list(_event_handlers.items()):
            _event_handlers[event] = [item for item in bucket if item[1] != plugin_id]
            if not _event_handlers[event]:
                _event_handlers.pop(event, None)
        _lifecycle.pop(plugin_id, None)


def clear() -> None:
    with _lock:
        _handlers.clear()
        _event_handlers.clear()
        _lifecycle.clear()
    reset_health()


def describe() -> dict[str, list[str]]:
    """当前注册了哪些 hook、分别被哪些插件挂过（排查用）。"""
    out: dict[str, list[str]] = {}
    with _lock:
        items = [(event, list(bucket)) for event, bucket in _handlers.items()]
    for event, bucket in items:
        out[event] = [f"{pid}@{prio}" for prio, pid, _fn in bucket]
    return out


def describe_events() -> dict[str, list[str]]:
    """业务事件监听注册表（排查/status 用）。"""
    out: dict[str, list[str]] = {}
    with _lock:
        items = [(event, list(bucket)) for event, bucket in _event_handlers.items()]
    for event, bucket in items:
        out[event] = [f"{pid}@{prio}" for prio, pid, _fn in bucket]
    return out


def describe_lifecycle() -> dict[str, dict[str, int]]:
    """每个插件注册了几条生命周期钩子（排查/status 用）。"""
    out: dict[str, dict[str, int]] = {}
    with _lock:
        items = [
            (plugin_id, {event: len(bucket) for event, bucket in events.items()})
            for plugin_id, events in _lifecycle.items()
        ]
    for plugin_id, bucket in items:
        counts = {event: count for event, count in bucket.items() if count}
        if counts:
            out[plugin_id] = counts
    return out


# ---------------------------------------------------------------- 执行统计
#
# 队列上限丢弃必须**可观测**：只写 logger 的话用户/测试都只能翻日志。
# 计数器是进程级的，重置见 :func:`reset_stats`（测试用）。

_STATS_KEYS = (
    "queued",               # 成功投递到事件线程的异步事件/hook 数
    "dropped_no_handlers",  # 没有 handler：零开销直接返回
    "dropped_by_filter",    # 事件有 handler 但被权限/加载状态过滤掉
    "dropped_backlog",      # 在途/排队超过上限被丢弃
    "skipped_unhealthy",    # 插件连续超时进入未健康冷却期，跳过其 handler
    "failed",               # handler 抛异常（已隔离）
    "timed_out",            # 单 handler 超过 5s（已隔离，继续下一个）
)
_stats = {key: 0 for key in _STATS_KEYS}
_stats_lock = threading.Lock()


def _bump(key: str, amount: int = 1) -> None:
    with _stats_lock:
        _stats[key] = _stats.get(key, 0) + int(amount)


def stats() -> dict[str, int]:
    with _stats_lock:
        return dict(_stats)


def reset_stats() -> None:
    with _stats_lock:
        for key in _STATS_KEYS:
            _stats[key] = 0


# ---- 插件健康度：连续超时熔断（F10-8）----

_health_lock = threading.Lock()
#: plugin_id -> 连续超时次数（成功一次清零）
_timeout_streak: dict[str, int] = {}
#: plugin_id -> 进入 unhealthy 的时间（monotonic）；冷却期内跳过派发
_unhealthy_since: dict[str, float] = {}


def _record_timeout(plugin_id: str) -> None:
    with _health_lock:
        streak = _timeout_streak.get(plugin_id, 0) + 1
        _timeout_streak[plugin_id] = streak
        if streak >= MAX_CONSECUTIVE_TIMEOUTS and plugin_id not in _unhealthy_since:
            _unhealthy_since[plugin_id] = time.monotonic()
            logger.error(
                "插件 %s 连续 %d 次事件/生命周期钩子超时，暂停派发 %gs",
                plugin_id,
                streak,
                UNHEALTHY_COOLDOWN,
            )
            try:
                from . import log_buffer

                log_buffer.append(
                    plugin_id,
                    "error",
                    f"连续 {streak} 次钩子超时，已暂停派发事件 {UNHEALTHY_COOLDOWN:g}s",
                )
            except Exception:  # noqa: BLE001 - 记日志失败不能再抛
                pass


def _record_handler_ok(plugin_id: str) -> None:
    with _health_lock:
        _timeout_streak.pop(plugin_id, None)
        _unhealthy_since.pop(plugin_id, None)


def is_unhealthy(plugin_id: str) -> bool:
    """是否处于「连续超时」冷却期（冷却结束后自动放行一条探针）。"""
    with _health_lock:
        since = _unhealthy_since.get(plugin_id)
        if since is None:
            return False
        if time.monotonic() - since >= UNHEALTHY_COOLDOWN:
            _unhealthy_since.pop(plugin_id, None)
            _timeout_streak.pop(plugin_id, None)
            return False
        return True


def unhealthy_plugins() -> dict[str, dict]:
    """用于 status/排障：哪些插件被熔断、连续超时次数。"""
    with _health_lock:
        now = time.monotonic()
        out: dict[str, dict] = {}
        for plugin_id, since in _unhealthy_since.items():
            out[plugin_id] = {
                "consecutive_timeouts": _timeout_streak.get(plugin_id, 0),
                "cooldown_remaining_seconds": max(
                    0.0, round(UNHEALTHY_COOLDOWN - (now - since), 1)
                ),
            }
        return out


def reset_health() -> None:
    with _health_lock:
        _timeout_streak.clear()
        _unhealthy_since.clear()


# ---------------------------------------------------------------- 执行 helpers


def _run_awaitable(awaitable) -> None:
    async def _wait():
        return await awaitable

    asyncio.run(_wait())


def _invoke(handler: Callable, arg) -> None:
    """调用 handler；async def 的 handler 在本线程用独立事件循环跑完。

    生命周期/事件钩子没有「改写返回值」的语义，返回值一律丢弃。
    """
    result = handler(arg)
    if inspect.isawaitable(result):
        _run_awaitable(result)


def _report_hook_failure(
    plugin_id: str, event: str, handler_name: str, error: str, *, kind: str
) -> None:
    """异常/超时只进日志：进程日志 + 插件日志，绝不冒到业务代码。"""
    logger.warning(
        "插件 %s 执行%s %s 的钩子 %s 失败，已跳过：%s",
        plugin_id,
        kind,
        event,
        handler_name,
        error,
    )
    try:
        from . import log_buffer

        log_buffer.append(
            plugin_id, "warning", f"{kind} {event} 钩子 {handler_name} 失败：{error}"
        )
    except Exception:  # noqa: BLE001 - 记日志失败不能再抛
        pass


def _run_single_handler(
    event: str,
    plugin_id: str,
    handler: Callable,
    payload: dict,
    *,
    kind: str,
    timeout: float = LIFECYCLE_TIMEOUT,
) -> str:
    """在线程里跑一个钩子，最多等 ``timeout`` 秒。返回 ``ok/error/timeout``。

    超时不会杀线程（Python 不支持），但调用方立刻继续跑下一个钩子——这样
    「一个插件卡死」不会连坐其它插件，也不会卡住停用/卸载/业务主流程。
    """
    name = getattr(handler, "__name__", "") or repr(handler)
    box: dict = {}

    def runner(h=handler, b=box) -> None:
        try:
            _invoke(h, payload)
            b["ok"] = True
        except BaseException as exc:  # noqa: BLE001 - 插件代码什么都可能抛
            b["ok"] = False
            b["error"] = f"{type(exc).__name__}: {exc}"

    thread = threading.Thread(
        target=runner,
        name=f"plugin-{kind}-{event}-{plugin_id}"[:80],
        daemon=True,
    )
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        _bump("timed_out")
        _record_timeout(plugin_id)
        _report_hook_failure(plugin_id, event, name, f"超时（>{timeout:g}s）", kind=kind)
        return "timeout"
    if box.get("ok"):
        _record_handler_ok(plugin_id)
        return "ok"
    _bump("failed")
    _record_handler_ok(plugin_id)
    _report_hook_failure(
        plugin_id, event, name, str(box.get("error") or "未知错误"), kind=kind
    )
    return "error"


# ---------------------------------------------------------------- 生命周期执行


def run_lifecycle(
    plugin_id: str,
    event: str,
    context: Optional[dict] = None,
    timeout: Optional[float] = None,
    budget: Optional[float] = None,
) -> dict:
    """顺序执行某插件某个生命周期事件的全部钩子，返回可序列化的执行报告。

    执行语义：

    - **顺序稳定**：priority 小的先跑，同 priority 按注册顺序；
    - **单钩子超时** ``timeout``（默认 5s）：超时/异常只记录，继续下一个；
    - **总预算** ``budget``（默认 10s）：钩子太多时剩余钩子标记 ``skipped``，
      不让一次停用/卸载被插件数量拖成分钟级；
    - **每个钩子拿到独立的 context 副本**：一个钩子改 ctx 不会污染其它钩子；
    - **如实回报**：报告里 ``ok/failed/timed_out/skipped_hooks/budget_exhausted``
      反映真实执行情况，调用方（registry / ``api/system.py``）据此决定是否把失败
      写进 registry errors、并在接口回执里说明。

    报告字段::

        {plugin_id, event, timeout_seconds, ran, failed, timed_out, skipped_hooks,
         budget_exhausted, ok, results: [{handler, priority, status}],
         errors: [str]}   # errors 是逐条失败摘要，供回执直接展示
    """
    timeout = LIFECYCLE_TIMEOUT if timeout is None else max(0.0, float(timeout))
    budget = LIFECYCLE_TOTAL_BUDGET if budget is None else max(0.0, float(budget))
    handlers = lifecycle_handlers(plugin_id, event)
    report: dict = {
        "plugin_id": plugin_id,
        "event": event,
        "timeout_seconds": timeout,
        "budget_seconds": budget,
        "ran": 0,
        "failed": 0,
        "timed_out": 0,
        "skipped_hooks": 0,
        "budget_exhausted": False,
        "ok": True,
        "results": [],
        "errors": [],
    }
    if not handlers:
        return report
    ctx = dict(context or {})
    ctx.setdefault("plugin_id", plugin_id)
    ctx.setdefault("event", event)
    started_all = time.monotonic()
    for priority, handler in handlers:
        name = getattr(handler, "__name__", "") or repr(handler)
        remaining = budget - (time.monotonic() - started_all)
        if remaining <= 0:
            report["budget_exhausted"] = True
            report["skipped_hooks"] += 1
            report["results"].append(
                {"handler": name, "priority": priority, "status": "skipped", "duration_ms": 0}
            )
            report["errors"].append(f"{name}: skipped（生命周期总预算 {budget:g}s 已用尽）")
            continue
        started = time.monotonic()
        # 每个钩子一份独立 ctx：文档承诺「宿主保证不互相污染」
        status = _run_single_handler(
            event,
            plugin_id,
            handler,
            dict(ctx),
            kind="生命周期钩子",
            timeout=min(timeout, remaining),
        )
        report["ran"] += 1
        if status == "timeout":
            report["timed_out"] += 1
        elif status == "error":
            report["failed"] += 1
        if status != "ok":
            report["errors"].append(f"{name}: {status}")
        report["results"].append(
            {
                "handler": name,
                "priority": priority,
                "status": status,
                "duration_ms": int((time.monotonic() - started) * 1000),
            }
        )
    report["ok"] = (
        report["failed"] == 0
        and report["timed_out"] == 0
        and not report["budget_exhausted"]
    )
    return report


# ---------------------------------------------------------------- 同步 emit


def emit(event: str, payload: dict) -> dict:
    """依次调用 hook，每个都能改写 payload。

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
# 每个事件批次一条**独立 daemon 线程**（不再共享 2-worker 池）：慢插件只占它自己的
# 批次，不会把全局事件吞吐压到 ≤2 条/5s；同时用 ``_MAX_INFLIGHT`` 限制并发批次数，
# 防止插件刷事件时线程无限增长。
#
# **实际生效的上限是在途批次数（_MAX_INFLIGHT = 8）**：第 9 条事件立即被丢弃，
# 计数进 ``stats()["dropped_backlog"]`` 并写 warning。``_MAX_PENDING``（256）是
# 第二道防御性总量上限（已接收未完成的批次），默认配置下不会先于 8 触发，只在
# 测试里 monkeypatch 成小值验证分支。
#
# 连续超时的插件会被熔断（``MAX_CONSECUTIVE_TIMEOUTS``），冷却期内跳过派发，
# 避免一个卡死插件持续占用执行槽（F10-8）。超时线程杀不掉是 Python 限制，文档写明。

_MAX_PENDING = 256
#: 同时在跑的事件批次数上限（每个批次内部按注册顺序串行执行 handler）。
_MAX_INFLIGHT = 8

_executor_lock = threading.Lock()
_pending: set[Future] = set()
_inflight = threading.BoundedSemaphore(_MAX_INFLIGHT)


def _run_handlers(
    event: str,
    payload: dict,
    *,
    kind: str = "hook",
    handler_predicate: Optional[Callable[[str], bool]] = None,
) -> None:
    """跑一遍 handler：返回值丢弃（异步没法改写主流程的数据）。

    ``kind="event"`` 时读业务事件监听表；``handler_predicate`` 用来在**执行时**
    再判一次插件的加载状态/权限（事件排队后插件可能已被停用）。

    **每个 handler 拿一份独立的 payload 浅拷贝**：前面插件改写字段不会污染后面
    的插件；业务字段都是标量（schema 校验过），浅拷贝足够。
    """
    handlers = event_handlers_for(event) if kind == "event" else handlers_for(event)
    for _priority, plugin_id, handler in handlers:
        if handler_predicate is not None:
            try:
                if not handler_predicate(plugin_id):
                    _bump("dropped_by_filter")
                    continue
            except Exception:  # noqa: BLE001 - 判定失败按不可派发处理（fail-closed）
                _bump("dropped_by_filter")
                continue
        if is_unhealthy(plugin_id):
            # 连续超时熔断：跳过该插件所有监听者，避免继续占用执行槽
            _bump("skipped_unhealthy")
            continue
        _run_single_handler(
            event,
            plugin_id,
            handler,
            dict(payload),
            kind="异步钩子",
            timeout=EVENT_HANDLER_TIMEOUT,
        )


def _discard(fut: Future) -> None:
    with _executor_lock:
        _pending.discard(fut)


def _dispatch_batch(
    event: str,
    payload: dict,
    kind: str,
    handler_predicate: Optional[Callable[[str], bool]],
    fut: Future,
) -> None:
    """一条事件批次的执行体：跑完/炸掉都要释放执行槽并完成 Future。"""
    try:
        _run_handlers(event, payload, kind=kind, handler_predicate=handler_predicate)
    except BaseException:  # noqa: BLE001 - 批次线程不能把异常带出去
        logger.warning("插件事件批次 %s 异常结束", event, exc_info=True)
    finally:
        try:
            if not fut.done():
                fut.set_result(None)
        except Exception:  # pragma: no cover - Future 状态异常兜底
            pass
        _inflight.release()


def emit_async(
    event: str,
    payload: dict,
    *,
    kind: str = "hook",
    handler_predicate: Optional[Callable[[str], bool]] = None,
) -> Optional[Future]:
    """投递到**独立事件线程**后立刻返回，**不阻塞调用方**。

    - 没有 handler 时直接返回 None，零开销（不会白起线程）。
    - 异常在事件线程里吞掉（只记 warning），不会冒到业务代码，也不会冒到
      返回的 Future 上——``future.result()`` 不会抛。
    - 单 handler 最多跑 5s（``EVENT_HANDLER_TIMEOUT``）：超时只记日志并继续下一个。
    - 每个 handler 拿到独立的 payload 副本：插件改写不会影响其它插件/调用方。
    - **实际生效的丢弃门是在途批次数**（``_MAX_INFLIGHT = 8``）：超过就丢弃并记
      warning + 计数；``_MAX_PENDING = 256`` 是第二道防御性总量上限，默认配置下
      不会先触发。计数见 :func:`stats`。
    - ``kind="event"``：走业务事件监听表（``api.on_event``），并可带
      ``handler_predicate`` 做「已加载 + 有 events 权限」过滤（F10）。

    返回 Future 只给「测试 / 优雅退出时等一下」用（见 :func:`wait_pending`），
    业务代码不需要它。

    什么时候用：**热路径 + 纯通知**。上传（``document.uploaded``）、解析完成
    （``document.parsed`` / ``document.imported``）、判题结束
    （``answer.graded``）、会话完成（``quiz.completed``）都是这类——插件收到
    事件后自己慢慢干活（写错题本、更新术语表、上报），主流程不等它。

    什么时候**不要**用：需要拿 handler 的返回值改写数据时（比如题目发给前端前
    挂 extensions），那种必须用同步的 :func:`emit`。
    """
    handlers = event_handlers_for(event) if kind == "event" else handlers_for(event)
    if not handlers:
        _bump("dropped_no_handlers")
        return None
    if handler_predicate is not None:
        try:
            eligible = [item for item in handlers if handler_predicate(item[1])]
        except Exception:  # noqa: BLE001 - fail-closed
            eligible = []
        if not eligible:
            _bump("dropped_by_filter")
            return None
    _prune_pending()
    # 先占执行槽（BoundedSemaphore 保证并发上限），再在锁内做"排队上限 + 登记"，
    # 把 check-then-submit 的竞态收进同一把锁，硬上限成立。
    if not _inflight.acquire(blocking=False):
        _bump("dropped_backlog")
        logger.warning(
            "插件事件执行槽已满（%d 个在途批次），丢弃事件 %s", _MAX_INFLIGHT, event
        )
        return None
    fut = Future()
    with _executor_lock:
        if len(_pending) >= _MAX_PENDING:
            _inflight.release()
            _bump("dropped_backlog")
            logger.warning(
                "插件异步钩子积压 %d 个，丢弃事件 %s（插件处理太慢或卡死）",
                len(_pending),
                event,
            )
            return None
        _pending.add(fut)
    fut.add_done_callback(_discard)
    try:
        threading.Thread(
            target=_dispatch_batch,
            args=(event, dict(payload), kind, handler_predicate, fut),
            name=f"plugin-event-{event}"[:60],
            daemon=True,
        ).start()
    except Exception:
        with _executor_lock:
            _pending.discard(fut)
        _inflight.release()
        logger.warning("投递异步钩子 %s 失败", event, exc_info=True)
        return None
    _bump("queued")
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
