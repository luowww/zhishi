"""外部不可信插件进程隔离 v1（E3）。

信任分层（v1）：

======================  ==========================================  ==============
信任依据                 加载方式                                     依据
======================  ==========================================  ==============
``builtin``              宿主进程内（本来就是主程序的一部分）              registry
``official``             宿主进程内（服务端签发台账）                      registry
``verified``             宿主进程内（安装时 sha256 校验通过）              registry
``explicit``             **子进程**（用户手装、未校验）                    本包
``allow_unsigned``       **子进程**（allow_unsigned 放行的手写目录）        本包
======================  ==========================================  ==============

能力范围（v1 能做什么）：

- 不可信插件代码在 ``python -I`` 子进程里执行，通过 JSON-lines RPC 与宿主通信；
- 路由 / 工具 / 钩子 / 业务事件 / 生命周期钩子 / 页面 / 扩展槽 / 提示词片段 /
  技能 / 资料类型声明都能注册（**元数据上报，宿主用真 PluginAPI 复核权限与信任门**）；
- ``api.data`` / ``api.state`` / ``api.data_dir`` 由子进程 RPC 回宿主执行（插件
  拿不到 Session/DB）；
- 单次调用 5s 超时 → 杀子进程 + status=failed，其它插件不受影响；崩溃同样隔离；
- 卸载 / 停用 / reload 会停子进程（不留孤儿）。

**不能做什么（别谎报"完全隔离"）**：子进程与宿主同一 OS 用户、同一文件系统，
插件仍能读写用户文件、读环境变量（宿主只传最小 env）、起自己的进程。没有
seccomp / AppContainer / 网络与文件系统访问控制。真正的 OS 级沙箱是后续工作。
详见 ``docs/plugins/plugin-sandbox-isolation.md``。
"""

from __future__ import annotations

from . import manager
from .client import (
    CALL_TIMEOUT,
    REGISTER_TIMEOUT,
    SANDBOX_TRUST_BASES,
    SandboxCallError,
    SandboxClient,
    SandboxCrashed,
    SandboxError,
    SandboxTimeout,
    SandboxUnavailable,
    apply_registration,
    should_isolate,
)

__all__ = [
    "CALL_TIMEOUT",
    "REGISTER_TIMEOUT",
    "SANDBOX_TRUST_BASES",
    "SandboxCallError",
    "SandboxClient",
    "SandboxCrashed",
    "SandboxError",
    "SandboxTimeout",
    "SandboxUnavailable",
    "apply_registration",
    "manager",
    "should_isolate",
]
