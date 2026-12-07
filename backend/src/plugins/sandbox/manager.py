"""沙箱子进程管理器：一个插件一个 ``SandboxClient``，进程级单例。

registry 只跟这里打交道：

- ``should_isolate(trust_basis)``：信任分层判定（``explicit`` / ``allow_unsigned``
  走子进程；内置 / official / verified 仍在宿主进程内）；
- ``start(...)``：起子进程 + 收注册元数据（失败抛 ``SandboxError``，调用方标 failed）；
- ``stop(plugin_id)`` / ``stop_all()``：停用 / 卸载 / reload 时清理，不留孤儿进程；
- ``info(plugin_id)``：给 ``GET /system/plugins`` 的 ``isolation`` 字段；
- ``snapshot()``：status 顶层 ``sandbox`` 段（当前隔离的插件 / 累计启动次数等）。

**没有 in-process 回退**：沙箱起不来（打包 exe / Android / 无解释器）时不可信插件
fail-closed（标 failed），绝不偷偷回退到宿主进程内执行。
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Callable, Optional

from . import client as client_module
from .client import (
    SANDBOX_TRUST_BASES,
    REGISTER_TIMEOUT,
    SandboxClient,
    SandboxError,
    should_isolate,
)

logger = logging.getLogger(__name__)

_lock = threading.RLock()
_clients: dict[str, SandboxClient] = {}
_starts: dict[str, int] = {}
_policy = {"enabled": True}


def set_enabled(enabled: bool) -> None:
    """紧急开关（测试/排障用）：关闭后不可信插件**不加载**，不会回退 in-process。"""
    with _lock:
        _policy["enabled"] = bool(enabled)


def is_enabled() -> bool:
    with _lock:
        return bool(_policy["enabled"])


def start(
    plugin_id: str,
    *,
    plugin_dir: Path,
    entry: str,
    config: dict,
    permissions: list[str],
    trust_basis: str,
    on_failure: Optional[Callable[[str], None]] = None,
    on_registration_error: Optional[Callable[[str], None]] = None,
    timeout: float = REGISTER_TIMEOUT,
) -> SandboxClient:
    """起一个插件的沙箱子进程（同 id 旧进程先停掉）并完成 init。"""
    plugin_id = str(plugin_id or "").strip()
    with _lock:
        if not _policy["enabled"]:
            raise SandboxError("插件沙箱被管理员关闭，不可信插件不加载（fail-closed）")
        previous = _clients.pop(plugin_id, None)
    if previous is not None:
        try:
            previous.stop()
        except Exception:  # noqa: BLE001 - 旧进程清理失败不影响新进程启动
            logger.warning("停止旧沙箱进程失败 plugin=%s", plugin_id, exc_info=True)

    instance = SandboxClient(
        plugin_id,
        plugin_dir=Path(plugin_dir),
        entry=entry,
        on_failure=on_failure,
        on_registration_error=on_registration_error,
    )
    try:
        instance.start(
            config=config,
            permissions=permissions,
            trust_basis=trust_basis,
            timeout=timeout,
        )
    except BaseException:
        # start() 内部已经 stop()；这里只保证不把半死的实例登记进表
        raise
    with _lock:
        _clients[plugin_id] = instance
        _starts[plugin_id] = _starts.get(plugin_id, 0) + 1
    logger.info(
        "不可信插件已进入子进程：%s（pid=%s，信任依据 %s）",
        plugin_id,
        instance.pid,
        trust_basis,
    )
    return instance


def get(plugin_id: str) -> Optional[SandboxClient]:
    with _lock:
        return _clients.get(str(plugin_id or ""))


def stop(plugin_id: str) -> bool:
    """停掉某插件的子进程并摘表（幂等）。返回是否真的停了一个实例。"""
    plugin_id = str(plugin_id or "")
    with _lock:
        instance = _clients.pop(plugin_id, None)
    if instance is None:
        return False
    try:
        instance.stop()
    except Exception:  # noqa: BLE001 - 停进程失败也只记日志
        logger.warning("停止沙箱子进程失败 plugin=%s", plugin_id, exc_info=True)
    return True


def stop_all() -> int:
    """停掉所有沙箱子进程（registry.reload 用）。返回停掉的个数。"""
    with _lock:
        instances = list(_clients.items())
        _clients.clear()
    for _plugin_id, instance in instances:
        try:
            instance.stop()
        except Exception:  # noqa: BLE001
            logger.warning("停止沙箱子进程失败", exc_info=True)
    return len(instances)


def info(plugin_id: str) -> Optional[dict]:
    """给 status 的单个插件 ``isolation`` 字段（没隔离的插件返回 None）。"""
    instance = get(plugin_id)
    if instance is None:
        return None
    data = instance.info()
    with _lock:
        data["starts"] = _starts.get(str(plugin_id or ""), 1)
    return data


def health(plugin_id: str, *, timeout: float = 1.0) -> bool:
    instance = get(plugin_id)
    return bool(instance is not None and instance.health(timeout=timeout))


def snapshot() -> dict:
    """status 顶层 ``sandbox`` 段。"""
    with _lock:
        plugin_ids = sorted(_clients)
        rows = {plugin_id: _clients[plugin_id].info() for plugin_id in plugin_ids}
        starts = dict(_starts)
    return {
        "enabled": is_enabled(),
        "policy": sorted(SANDBOX_TRUST_BASES),
        "call_timeout_seconds": client_module.CALL_TIMEOUT,
        "register_timeout_seconds": client_module.REGISTER_TIMEOUT,
        "isolated": plugin_ids,
        "count": len(plugin_ids),
        "starts": starts,
        "plugins": rows,
        # 安全边界如实写清楚，前端/排障一眼能看出 v1 不是 OS 级沙箱
        "boundary": {
            "process": True,
            "same_os_user": True,
            "same_filesystem": True,
            "host_modules": False,
            "host_db": False,
            "os_level_sandbox": False,
        },
    }
