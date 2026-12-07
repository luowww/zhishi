"""当前本地用户（zhixu 账号）的进程级状态。

为什么单独一个模块（而且不 import 任何其它模块）：

- ``core/database.py`` 要用它决定「当前用哪个 engine」
- ``core/config.py`` 要用它决定「storage 根目录」
- 而 ``database`` 又依赖 ``config``（数据库路径），两边互相 import 会成环

把它抽成一个零依赖的小模块，两边都只依赖它，就没有环了。

**语义**：一个进程（一台设备）同一时刻只服务一个 zhixu 账号 —— 切换是**全局**的，
不是 thread-local 的。后台线程（``threading.Timer`` / ``asyncio`` 轮询）必须用
「切换后」的库，所以当前用户只能是全局状态（见契约：切库时后台线程跟着走）。
"""

from __future__ import annotations

import hashlib
import re
import threading

#: 账号目录名允许的字符（sha256 十六进制 / 手工指定的 key 都落在里面）
_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

_lock = threading.RLock()
_key: str | None = None


def current_user_key() -> str | None:
    """当前账号的目录名；``None`` = 匿名库（未登录 zhixu）。"""
    return _key


def set_user_key(key: str | None) -> None:
    """只改内存状态。**外部不要直接调**，用 ``database.switch_user``。"""
    global _key
    with _lock:
        _key = normalize_key(key)


def normalize_key(key: str | None) -> str | None:
    """校验并规范化账号目录名（None / 空串 → None）。"""
    if key is None:
        return None
    value = str(key).strip().lower()
    if not value:
        return None
    if not _KEY_RE.match(value):
        raise ValueError(f"非法的账号目录名：{key!r}（只允许小写字母/数字/下划线/连字符）")
    return value


def account_key_for_email(email: str) -> str:
    """zhixu 邮箱 → 本地账号目录名（``sha256(小写邮箱)[:16]``）。

    用哈希而不是邮箱本身：邮箱里有 ``@`` / ``+`` 等字符，做目录名不安全
    （Windows 保留字符、大小写不敏感文件系统都会出问题），而且不泄露邮箱。
    """
    normalized = (email or "").strip().lower()
    if not normalized:
        raise ValueError("账号邮箱为空，无法确定本地库目录")
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:16]
