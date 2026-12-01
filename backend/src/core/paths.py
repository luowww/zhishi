"""打包 / 开发环境下的路径解析。

- 开发：backend/ 与仓库根目录
- PyInstaller 冻结：只读资源在 sys._MEIPASS，可写数据在 exe 同目录
- Android（Chaquopy）：Python 代码和前端产物都在 APK 的 python/ 目录里
"""

from __future__ import annotations

import os
import sys
from pathlib import Path


def is_android() -> bool:
    """Chaquopy 里 sys.platform 是 linux，靠环境变量认（server.py 启动时设）。"""
    return os.environ.get("ZHISHI_ANDROID") == "1"


def is_frozen() -> bool:
    return bool(getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"))


def resource_dir() -> Path:
    """只读资源根：prompts、默认 config、打包进的前端静态文件。"""
    if is_frozen():
        return Path(sys._MEIPASS)  # type: ignore[attr-defined]
    # backend/
    return Path(__file__).resolve().parent.parent.parent


def runtime_dir() -> Path:
    """可写运行目录：数据库、storage、tina.env（用户可改）。"""
    if is_frozen():
        return Path(sys.executable).resolve().parent
    if is_android():
        # Chaquopy：Python 代码在只读的 AssetFinder 里，可写目录用环境变量传进来
        return Path(os.environ.get("ZHISHI_ANDROID_DATA") or os.path.expanduser("~"))
    # 仓库根目录
    return resource_dir().parent


def backend_dir() -> Path:
    """兼容旧语义：开发时为 backend/；冻结时等同 resource_dir。"""
    return resource_dir()


def frontend_dist_dir() -> Path:
    if is_frozen():
        return resource_dir() / "frontend_dist"
    if is_android():
        # 前端产物由 CI 复制到 python/web/，和 Python 代码同一个包
        return resource_dir() / "web"
    return runtime_dir() / "frontend" / "dist"


def tina_env_path() -> Path:
    """优先 exe/仓库旁的可写配置，其次打包内嵌示例。"""
    candidates = [
        runtime_dir() / "tina.env",
        resource_dir() / "tina.env",
    ]
    for p in candidates:
        if p.is_file():
            return p
    return candidates[0]
