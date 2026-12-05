"""设备指纹：机型 / 系统版本 / 应用版本。

- 安卓（APK，Chaquopy）：读 android.os.Build
- 桌面 / 其它：platform 模块
拿不到就返回 None，不能因为取设备信息让登录失败。
"""

from __future__ import annotations

import logging
import platform
import sys
from typing import Optional

logger = logging.getLogger(__name__)


def device_model() -> Optional[str]:
    """机型：Android 上是 Build.MODEL（如 'Pixel 7'），桌面上是主机名 + 系统。"""
    try:
        if sys.platform == "android" or "ANDROID_ROOT" in __import__("os").environ:
            from java import jclass  # type: ignore

            build = jclass("android.os.Build")
            manufacturer = str(build.MANUFACTURER or "").strip()
            model = str(build.MODEL or "").strip()
            if model:
                return f"{manufacturer} {model}".strip()[:120]
    except Exception:  # noqa: BLE001 - 非 Chaquopy 环境
        pass
    try:
        node = platform.node() or ""
        return (node or platform.system() or "").strip()[:120] or None
    except Exception:  # noqa: BLE001
        return None


def os_version() -> Optional[str]:
    """系统版本：Android 是 Build.VERSION.RELEASE（如 '14'），桌面上是 Windows 版本号。"""
    try:
        if sys.platform == "android" or "ANDROID_ROOT" in __import__("os").environ:
            from java import jclass  # type: ignore

            version = jclass("android.os.Build$VERSION")
            release = str(version.RELEASE or "").strip()
            sdk = str(version.SDK_INT or "").strip()
            if release:
                return (f"Android {release} (SDK {sdk})" if sdk else f"Android {release}")[:120]
    except Exception:  # noqa: BLE001
        pass
    try:
        return (platform.platform() or platform.system() or "").strip()[:120] or None
    except Exception:  # noqa: BLE001
        return None


def app_version() -> Optional[str]:
    """知拾自身版本：优先环境变量 ZHISHI_APP_VERSION（构建时写入），否则 Unknown。"""
    import os

    value = (os.getenv("ZHISHI_APP_VERSION") or "").strip()
    if value:
        return value[:40]
    try:
        from ..core.config import config

        raw = getattr(config, "app_version", None)
        if raw:
            return str(raw)[:40]
    except Exception:  # noqa: BLE001
        pass
    return "dev"
