"""插件市场客户端：检索目录、下载包。

配置读取顺序：
1. 环境变量 ``ZHISHI_PLUGIN_MARKET_URL`` / ``ZHISHI_PLUGIN_MARKET_TOKEN``
2. ``config.yml`` 的 ``plugins.market_url`` / ``plugins.market_token``
3. 默认 ``http://127.0.0.1:8790`` + ``dev-user-token``（本地开发用）

市场服务器要求下载带 Bearer token；目录是公开的。
"""

from __future__ import annotations

import hashlib
import logging
import os
from typing import Any, Optional

import httpx

from ..core.config import config

logger = logging.getLogger(__name__)

DEFAULT_URL = "http://127.0.0.1:8790"
DEFAULT_TOKEN = "dev-user-token"


class MarketError(RuntimeError):
    pass


def market_url() -> str:
    raw = os.getenv("ZHISHI_PLUGIN_MARKET_URL") or config.plugins.get("market_url") or DEFAULT_URL
    return str(raw).rstrip("/")


def market_token() -> str:
    return str(
        os.getenv("ZHISHI_PLUGIN_MARKET_TOKEN")
        or config.plugins.get("market_token")
        or DEFAULT_TOKEN
    )


def _headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {market_token()}"}


def list_plugins(query: str | None = None, *, timeout: float = 10.0) -> dict[str, Any]:
    """市场目录（公开接口，不需要 token）。"""
    url = market_url()
    try:
        with httpx.Client(base_url=url, timeout=timeout) as client:
            resp = client.get("/api/v1/plugins", params={"q": query} if query else None)
            resp.raise_for_status()
            data = resp.json()
    except Exception as exc:  # noqa: BLE001 - 市场不可达要变成可读错误
        logger.info("插件市场不可达：%s", exc)
        raise MarketError(f"连不上插件市场（{url}）：{exc}") from exc
    return {
        "configured": True,
        "market_url": url,
        "plugins": data.get("plugins") or [],
        "total": data.get("total") or 0,
    }


def download_package(plugin_id: str, version: str | None = None) -> dict[str, Any]:
    """按版本下载插件包，返回 ``{content, sha256, version}``。"""
    url = market_url()
    try:
        with httpx.Client(base_url=url, timeout=60.0, headers=_headers()) as client:
            detail = client.get(f"/api/v1/plugins/{plugin_id}")
            detail.raise_for_status()
            info = detail.json()
            if info.get("status") != "active":
                raise MarketError(f"插件当前状态是 {info.get('status')}，不可安装")
            target_version = version or (info.get("latest") or {}).get("version")
            if not target_version:
                raise MarketError("这个插件还没有已通过审核的版本")

            link = client.get(
                f"/api/v1/plugins/{plugin_id}/versions/{target_version}/download-url"
            )
            link.raise_for_status()
            payload = link.json()
            download_url = payload["url"]
            # 下载链接可能是绝对地址（跨主机部署时正常），这里统一交给同一个 client
            path = download_url
            if download_url.startswith(url):
                path = download_url[len(url) :]
            resp = client.get(path)
            resp.raise_for_status()
    except MarketError:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.info("从市场下载插件失败：%s", exc)
        raise MarketError(f"从市场下载失败：{exc}") from exc

    content = resp.content
    expected = payload.get("sha256") or resp.headers.get("x-plugin-sha256")
    actual = hashlib.sha256(content).hexdigest()
    if not expected:
        # 没有期望哈希就不能自算自证（那样 trust="verified" 是空的）
        raise MarketError("市场没有返回插件包 sha256，拒绝安装")
    if expected != actual:
        raise MarketError("下载的插件包 sha256 校验失败，已丢弃")
    return {
        "content": content,
        "sha256": actual,
        "version": target_version,
        "plugin_id": plugin_id,
    }
