"""插件加载队列：依赖拓扑排序 + 状态机 + 超时 + 失败隔离。

设计要点（对应 docs/plugin-dev-playbook.md F2）：

- **顺序**：先按依赖拓扑（被依赖的先加载），同层保持调用方给的原始顺序
  （内置先于外部由 registry 保证）。
- **状态**：``queued → loading → loaded → ready``；异常 ``failed``；
  依赖不满足 ``blocked``。依赖方失败会级联 blocked。
- **超时**：单个插件注册超过 ``timeout`` 秒标记 failed，**不阻塞其它插件**。
  Python 线程杀不掉，所以超时的线程会继续跑到自然结束，但结果被丢弃。
- **失败隔离**：任何异常只影响该插件与其依赖方，绝不让启动失败。
"""

from __future__ import annotations

import logging
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

# 状态常量（前端/接口直接展示这些字符串）
QUEUED = "queued"
LOADING = "loading"
LOADED = "loaded"
READY = "ready"
FAILED = "failed"
BLOCKED = "blocked"

DEFAULT_LOAD_TIMEOUT = 5.0

_VERSION_PART_RE = re.compile(r"\d+")


def _version_tuple(value: str) -> tuple[int, ...]:
    """把 ``1.2.3-beta`` 转成 ``(1, 2, 3)``；缺位补 0。"""
    parts = [int(x) for x in _VERSION_PART_RE.findall(str(value or ""))[:3]]
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts)


def version_satisfies(version: str, spec: str) -> bool:
    """判断版本是否满足区间。

    支持：``*`` / ``1.2.3``（精确）/ ``^1.2`` / ``~1.2.3`` /
    ``>=1.0.0 <2.0.0``（空格分隔的多个条件，全部满足）。
    """
    spec = (spec or "").strip()
    if not spec or spec == "*":
        return True
    current = _version_tuple(version)

    if spec.startswith("^"):
        base = _version_tuple(spec[1:])
        return current >= base and current[0] == base[0]
    if spec.startswith("~"):
        base = _version_tuple(spec[1:])
        return current >= base and current[:2] == base[:2]

    if re.match(r"^[<>=]", spec):
        for token in spec.split():
            m = re.match(r"^(>=|<=|>|<)\s*(.+)$", token)
            if not m:
                return False
            op, raw = m.group(1), m.group(2)
            target = _version_tuple(raw)
            if op == ">=" and not current >= target:
                return False
            if op == "<=" and not current <= target:
                return False
            if op == ">" and not current > target:
                return False
            if op == "<" and not current < target:
                return False
        return True

    return current == _version_tuple(spec)


@dataclass
class LoadStatus:
    """单个插件的加载状态（可序列化给前端）。"""

    plugin_id: str
    state: str = QUEUED
    reason: str = ""
    duration_ms: int = 0
    error: str = ""
    updated_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "plugin_id": self.plugin_id,
            "state": self.state,
            "reason": self.reason,
            "duration_ms": self.duration_ms,
            "error": self.error,
            "updated_at": self.updated_at,
        }


def resolve_order(
    manifests: dict[str, dict],
    *,
    versions: Optional[dict[str, str]] = None,
) -> tuple[list[str], dict[str, str]]:
    """按依赖拓扑排序。

    参数
    ----
    manifests: ``plugin_id -> manifest``；manifest 里读 ``depends``。
    versions: 可选 ``plugin_id -> 实际版本``；缺省用 manifest 的 version。

    返回
    ----
    ``(有序 id 列表, blocked 原因字典)``。blocked 的插件不在有序列表里。
    """
    versions = versions or {pid: str(m.get("version") or "") for pid, m in manifests.items()}
    blocked: dict[str, str] = {}

    # 1) 逐项检查依赖是否满足
    for pid, manifest in manifests.items():
        for dep in manifest.get("depends") or []:
            dep_id = str(dep.get("id") or "")
            spec = str(dep.get("version") or "*")
            optional = bool(dep.get("optional"))
            if dep_id == pid:
                blocked[pid] = "依赖了自身"
                break
            if dep_id not in manifests:
                if optional:
                    continue
                blocked[pid] = f"缺少依赖：{dep_id}"
                break
            if not version_satisfies(versions.get(dep_id, ""), spec):
                if optional:
                    continue
                blocked[pid] = (
                    f"依赖 {dep_id} 版本不满足：需要 {spec}，当前 {versions.get(dep_id, '?')}"
                )
                break

    # 2) 依赖被 blocked 的，级联 blocked（循环到稳定）
    changed = True
    while changed:
        changed = False
        for pid, manifest in manifests.items():
            if pid in blocked:
                continue
            for dep in manifest.get("depends") or []:
                dep_id = str(dep.get("id") or "")
                if dep_id in blocked and not dep.get("optional"):
                    blocked[pid] = f"依赖不可用：{dep_id}（{blocked[dep_id]}）"
                    changed = True
                    break

    # 3) Kahn 拓扑排序（只排没有 blocked 的）
    alive = [pid for pid in manifests if pid not in blocked]
    alive_set = set(alive)
    indegree: dict[str, int] = {pid: 0 for pid in alive}
    children: dict[str, list[str]] = {pid: [] for pid in alive}
    for pid in alive:
        for dep in manifests[pid].get("depends") or []:
            dep_id = str(dep.get("id") or "")
            if dep_id in alive_set and dep_id != pid:
                indegree[pid] += 1
                children[dep_id].append(pid)

    order = [pid for pid in alive if indegree[pid] == 0]
    index = 0
    while index < len(order):
        current = order[index]
        index += 1
        for child in children[current]:
            indegree[child] -= 1
            if indegree[child] == 0:
                order.append(child)

    # 4) 剩下的就是环；环上所有节点 blocked
    if len(order) != len(alive):
        for pid in alive:
            if pid not in order:
                blocked[pid] = "存在循环依赖"

    return order, blocked


def run_with_timeout(
    fn: Callable[[], Any],
    timeout: float = DEFAULT_LOAD_TIMEOUT,
    *,
    name: str = "plugin",
) -> tuple[bool, Optional[str]]:
    """在线程里跑 ``fn``，超时返回 ``(False, "加载超时…")``。

    线程不会被强杀（Python 限制），但调用方会立刻得到结果并继续加载其它插件。
    """
    result: dict[str, Any] = {}

    def runner() -> None:
        try:
            fn()
            result["ok"] = True
        except Exception as exc:  # noqa: BLE001 - 交给调用方转成状态
            result["ok"] = False
            result["error"] = str(exc)

    thread = threading.Thread(target=runner, name=f"plugin-load-{name}", daemon=True)
    started = time.monotonic()
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        return False, f"加载超时（>{timeout:g}s）"
    if result.get("ok"):
        return True, None
    return False, result.get("error") or "未知错误"


class PluginLoader:
    """记录每个插件的加载状态；registry 用它出状态、做观测。"""

    def __init__(self, timeout: float = DEFAULT_LOAD_TIMEOUT) -> None:
        self.timeout = timeout
        self._status: dict[str, LoadStatus] = {}
        self._lock = threading.Lock()

    def set(self, plugin_id: str, state: str, *, reason: str = "", error: str = "", duration_ms: int = 0) -> None:
        with self._lock:
            self._status[plugin_id] = LoadStatus(
                plugin_id=plugin_id,
                state=state,
                reason=reason,
                error=error,
                duration_ms=duration_ms,
            )

    def get(self, plugin_id: str) -> dict[str, Any]:
        with self._lock:
            status = self._status.get(plugin_id)
            if status is None:
                return LoadStatus(plugin_id=plugin_id, state=QUEUED).to_dict()
            return status.to_dict()

    def snapshot(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            return {pid: s.to_dict() for pid, s in self._status.items()}

    def mark_blocked(self, blocked: dict[str, str]) -> None:
        for plugin_id, reason in blocked.items():
            self.set(plugin_id, BLOCKED, reason=reason)

    def load(
        self,
        plugin_id: str,
        fn: Callable[[], Any],
        *,
        timeout: Optional[float] = None,
    ) -> tuple[bool, Optional[str]]:
        """按状态机加载一个插件，返回 ``(成功, 错误)``。"""
        started = time.monotonic()
        self.set(plugin_id, LOADING)
        ok, error = run_with_timeout(fn, timeout or self.timeout, name=plugin_id)
        duration = int((time.monotonic() - started) * 1000)
        if ok:
            self.set(plugin_id, LOADED, duration_ms=duration)
            return True, None
        logger.warning("插件 %s 加载失败：%s", plugin_id, error)
        self.set(plugin_id, FAILED, error=error or "", duration_ms=duration)
        return False, error
