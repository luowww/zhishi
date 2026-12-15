"""插件加载队列：依赖拓扑排序 + 状态机 + 超时 + 失败隔离。

设计要点（对应 docs/plugins/plugin-development.md F2）：

- **顺序**：先按依赖拓扑（被依赖的先加载），同层保持调用方给的原始顺序。
- **状态**：``queued → loading → loaded → ready``；异常 ``failed``；
  依赖不满足 ``blocked``。依赖方失败会级联 blocked。
- **超时**：单个插件注册超过 ``timeout`` 秒标记 failed，**不阻塞其它插件**。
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

QUEUED = "queued"
LOADING = "loading"
LOADED = "loaded"
READY = "ready"
FAILED = "failed"
BLOCKED = "blocked"

DEFAULT_LOAD_TIMEOUT = 5.0

_VERSION_PART_RE = re.compile(r"\d+")
# 单个比较项：>=1.0.0 / <2.0 / >1 / <=3.1.4-beta（不允许 ">=1.0.0<2.0.0" 这种粘连写法）
_CMP_TOKEN_RE = re.compile(r"^(>=|<=|>|<)\s*(\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.\-]+)?)$")
_RANGE_SPEC_RE = re.compile(r"^(?:(?:>=|<=|>|<)\s*\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.\-]+)?\s*)+$")


def _version_tuple(value: str) -> tuple[int, int, int]:
    """把 ``1.2.3-beta`` 转成 ``(1, 2, 3)``；缺位补 0；超过 3 段只取前 3 段。"""
    parts = [int(x) for x in _VERSION_PART_RE.findall(str(value or ""))[:3]]
    while len(parts) < 3:
        parts.append(0)
    return (parts[0], parts[1], parts[2])


def _written_parts(value: str) -> int:
    """版本号里写了几段：``~1`` → 1，``~1.2`` → 2。"""
    return min(3, max(1, len(_VERSION_PART_RE.findall(str(value or "")))))


def version_satisfies(version: str, spec: str) -> bool:
    """判断版本是否满足区间（按 semver 语义）。

    - ``*`` / 空 → 任意
    - ``1.2.3`` → 精确（``1.2`` 等价 ``1.2.0``）
    - ``^1.2.3`` → ``>=1.2.3 <2.0.0``；``^0.2.3`` → ``>=0.2.3 <0.3.0``；
      ``^0.0.3`` → ``>=0.0.3 <0.0.4``（0.x 不能按主版本相等处理）
    - ``~1.2.3`` → ``>=1.2.3 <1.3.0``；``~1.2`` → ``>=1.2.0 <1.3.0``；``~1`` → ``>=1.0.0 <2.0.0``
    - ``>=1.0.0 <2.0.0``（空格分隔，全部满足）

    畸形区间（如 ``>=1.0.0<2.0.0``）**返回 False**（fail-closed），避免误放行。
    """
    spec = (spec or "").strip()
    if not spec or spec == "*":
        return True
    current = _version_tuple(version)

    if spec.startswith("^"):
        raw = spec[1:].strip()
        if not re.match(r"^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.\-]+)?$", raw):
            return False
        base = _version_tuple(raw)
        if base[0] > 0:
            upper = (base[0] + 1, 0, 0)
        elif base[1] > 0:
            upper = (0, base[1] + 1, 0)
        else:
            upper = (0, 0, base[2] + 1)
        return base <= current < upper

    if spec.startswith("~"):
        raw = spec[1:].strip()
        if not re.match(r"^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.\-]+)?$", raw):
            return False
        base = _version_tuple(raw)
        if _written_parts(raw) >= 2:
            upper = (base[0], base[1] + 1, 0)
        else:
            upper = (base[0] + 1, 0, 0)
        return base <= current < upper

    if spec[0] in "<>":
        if not _RANGE_SPEC_RE.match(spec):
            return False  # 粘连/畸形写法直接判不满足
        for token in spec.split():
            m = _CMP_TOKEN_RE.match(token)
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

    if not re.match(r"^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.\-]+)?$", spec):
        return False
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
    known: Optional[dict[str, str]] = None,
) -> tuple[list[str], dict[str, str]]:
    """按依赖拓扑排序。

    参数
    ----
    manifests: ``plugin_id -> manifest``（本次要加载的外部插件）。
    versions: ``plugin_id -> 实际版本``；缺省用 manifest 的 version。
    known: 已经在运行、可直接作为依赖的插件（内置插件）：``id -> version``。

    返回 ``(有序 id 列表, blocked 原因字典)``。blocked 的插件不在有序列表里。

    **可选依赖（optional）不参与环检测与 blocked 判定**：它只是「有更好」，
    不能让一个可满足的硬依赖因为可选边成环而被拒。
    """
    versions = dict(versions or {})
    known = dict(known or {})
    for pid, manifest in manifests.items():
        versions.setdefault(pid, str(manifest.get("version") or ""))

    def dep_version(dep_id: str) -> Optional[str]:
        if dep_id in versions:
            return versions[dep_id]
        if dep_id in known:
            return known[dep_id]
        return None

    blocked: dict[str, str] = {}

    # 1) 逐项检查硬依赖是否满足
    for pid, manifest in manifests.items():
        for dep in manifest.get("depends") or []:
            if bool(dep.get("optional")):
                continue
            dep_id = str(dep.get("id") or "")
            spec = str(dep.get("version") or "*")
            if dep_id == pid:
                blocked[pid] = "依赖了自身"
                break
            actual = dep_version(dep_id)
            if actual is None:
                blocked[pid] = f"缺少依赖：{dep_id}"
                break
            if not version_satisfies(actual, spec):
                blocked[pid] = f"依赖 {dep_id} 版本不满足：需要 {spec}，当前 {actual}"
                break

    # 2) 依赖被 blocked 的，级联 blocked（循环到稳定）
    changed = True
    while changed:
        changed = False
        for pid, manifest in manifests.items():
            if pid in blocked:
                continue
            for dep in manifest.get("depends") or []:
                if bool(dep.get("optional")):
                    continue
                dep_id = str(dep.get("id") or "")
                if dep_id in blocked:
                    blocked[pid] = f"依赖不可用：{dep_id}（{blocked[dep_id]}）"
                    changed = True
                    break

    # 3) Kahn 拓扑排序（只排没有 blocked 的；可选边不参与）
    alive = [pid for pid in manifests if pid not in blocked]
    alive_set = set(alive)
    indegree: dict[str, int] = {pid: 0 for pid in alive}
    children: dict[str, list[str]] = {pid: [] for pid in alive}
    for pid in alive:
        for dep in manifests[pid].get("depends") or []:
            dep_id = str(dep.get("id") or "")
            if bool(dep.get("optional")) or dep_id not in alive_set or dep_id == pid:
                continue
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
