"""插件市场客户端：检索目录、下载包、验 official 签名。

配置读取顺序：
1. 环境变量 ``ZHISHI_PLUGIN_MARKET_URL`` / ``ZHISHI_PLUGIN_MARKET_TOKEN`` /
   ``ZHISHI_PLUGIN_MARKET_PUBLIC_KEY``
2. ``config.yml`` 的 ``plugins.market_url`` / ``plugins.market_token`` /
   ``plugins.market_public_key``
3. 默认 ``http://127.0.0.1:8790`` + ``dev-user-token``（本地开发用）

官方插件的信任锚点
------------------
市场把 ``official`` 标到**版本级**，并对 ``plugin_id|version|sha256`` 做 Ed25519 签名，
签名随公开详情返回。客户端必须：

1. 市场是 **https 或 loopback**（明文远程市场一律不授予 official）；
2. 配置了市场公钥（``plugins.market_public_key``：base64 raw 32 字节或 PEM）；
3. 下载后按**实际字节**重算 sha256，与该版本声明一致；
4. 用公钥验证 ``plugin_id|version|sha256`` 的签名。

四条全过 → ``official=True``（``system.install_from_market`` 才会写服务端 official
台账）；任一失败 → 降级为 ``verified`` + warning，**不阻断普通安装**。

安全原因：市场 URL/响应内容都可能被中间人或被控市场替换，只信 JSON 里的布尔值等于
没有校验；签名公钥是客户端本地配置的，不通过网络获取，中间人无法替换。
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import logging
import os
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx

from ..core.config import config

logger = logging.getLogger(__name__)

DEFAULT_URL = "http://127.0.0.1:8790"
DEFAULT_TOKEN = "dev-user-token"

#: 本机回环地址（开发/单机市场允许 http 授予 official；远程必须 https）
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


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


def market_public_key() -> str:
    """official 签名公钥（base64 raw 32 字节或 PEM；空串 = 未配置）。"""
    return str(
        os.getenv("ZHISHI_PLUGIN_MARKET_PUBLIC_KEY")
        or config.plugins.get("market_public_key")
        or ""
    ).strip()


def _headers() -> dict[str, str]:
    return {"Authorization": f"Bearer {market_token()}"}


def _is_loopback(hostname: str | None) -> bool:
    return (hostname or "").strip().lower() in _LOOPBACK_HOSTS


def secure_market_transport(url: str | None = None) -> bool:
    """市场是否可信传输：https，或本机 loopback（开发用）。

    明文远程市场 + 只信响应里的布尔值/official 字段 = 中间人可以换包换哈希换签名声明，
    所以 official 必须在 https（或本机回环）上才成立。
    """
    parsed = urlsplit(url or market_url())
    if parsed.scheme.lower() == "https":
        return True
    return _is_loopback(parsed.hostname)


def _same_origin(base_url: str, candidate: str) -> bool:
    """``candidate`` 是否与市场同源（scheme + host + 显式端口）。"""
    base = urlsplit(base_url)
    target = urlsplit(candidate)
    if not target.netloc:  # 相对路径
        return True
    base_port = base.port or (443 if base.scheme.lower() == "https" else 80)
    target_port = target.port or (443 if target.scheme.lower() == "https" else 80)
    return (
        target.scheme.lower() == base.scheme.lower()
        and (target.hostname or "").lower() == (base.hostname or "").lower()
        and target_port == base_port
    )


def _load_public_key(text: str):
    """把 base64 raw / PEM 公钥加载成 Ed25519PublicKey；失败抛 ValueError。"""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    stripped = (text or "").strip()
    if not stripped:
        raise ValueError("空公钥")
    if "BEGIN PUBLIC KEY" in stripped:
        key = serialization.load_pem_public_key(stripped.encode("utf-8"))
        if not isinstance(key, Ed25519PublicKey):
            raise ValueError("PEM 公钥不是 Ed25519")
        return key
    try:
        raw = base64.b64decode(stripped, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError(f"公钥不是合法 base64：{exc}") from exc
    if len(raw) != 32:
        raise ValueError(f"Ed25519 公钥必须是 32 字节（当前 {len(raw)}）")
    return Ed25519PublicKey.from_public_bytes(raw)


def canonical_official_payload(plugin_id: str, version: str, sha256: str) -> bytes:
    """与市场侧一致的签名串：``plugin_id|version|sha256``（sha256 小写）。"""
    return (
        f"{str(plugin_id).strip()}|{str(version).strip()}|{str(sha256).strip().lower()}"
    ).encode("utf-8")


def verify_official_signature(
    *,
    plugin_id: str,
    version: str,
    sha256: str,
    signature: str,
    public_key: str | None = None,
) -> tuple[bool, str]:
    """验市场 official 签名，返回 ``(是否通过, 失败原因)``。"""
    key_text = market_public_key() if public_key is None else public_key
    if not key_text:
        return False, "客户端未配置 plugins.market_public_key，official 降级为 verified"
    try:
        key = _load_public_key(key_text)
    except Exception as exc:  # noqa: BLE001 - 公钥坏掉不能阻断安装
        return False, f"市场公钥不可用：{exc}"
    try:
        from cryptography.exceptions import InvalidSignature

        raw_sig = base64.b64decode(str(signature or "").strip(), validate=True)
        key.verify(raw_sig, canonical_official_payload(plugin_id, version, sha256))
        return True, ""
    except ImportError:  # pragma: no cover - cryptography 是硬依赖，缺了也不崩
        return False, "缺少 cryptography，无法验证 official 签名"
    except InvalidSignature:
        return False, "official 签名校验失败（包或元数据可能被替换）"
    except (binascii.Error, ValueError) as exc:
        return False, f"official 签名格式不合法：{exc}"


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


def _pick_version(info: dict, version: str | None) -> dict:
    """从公开详情里挑出目标版本记录（含 sha256 / official / official_signature）。"""
    versions = [item for item in (info.get("versions") or []) if isinstance(item, dict)]
    latest = info.get("latest") if isinstance(info.get("latest"), dict) else None
    if version:
        for item in versions:
            if str(item.get("version")) == version:
                return item
        if latest is not None and str(latest.get("version")) == version:
            return latest
        raise MarketError(f"市场返回的版本列表里没有 {version}")
    if latest is not None:
        return latest
    if versions:
        return versions[0]
    raise MarketError("这个插件还没有已通过审核的版本")


def download_package(plugin_id: str, version: str | None = None) -> dict[str, Any]:
    """按版本下载插件包，返回下载结果 + official 判定。

    返回字段：

    - ``content`` / ``sha256`` / ``version`` / ``plugin_id``：包内容与校验后的哈希；
    - ``official``：只有「市场声明该版本 official + https/回环 + 签名验签通过」才为 True；
    - ``official_signature`` / ``official_reason``：审计/排障信息；
    - ``official_declared``：市场是否声明了 official（降级时前端可提示）。
    """
    plugin_id = str(plugin_id or "").strip()
    if not plugin_id:
        raise MarketError("需要 plugin_id")
    url = market_url()
    transport_ok = secure_market_transport(url)
    try:
        with httpx.Client(base_url=url, timeout=60.0, headers=_headers()) as client:
            detail = client.get(f"/api/v1/plugins/{plugin_id}")
            detail.raise_for_status()
            info = detail.json()
            if str(info.get("plugin_id") or "") != plugin_id:
                raise MarketError("市场返回的插件 id 与请求不一致，已拒绝安装")
            if info.get("status") != "active":
                raise MarketError(f"插件当前状态是 {info.get('status')}，不可安装")
            version_row = _pick_version(info, version)
            target_version = str(version_row.get("version") or "")
            expected_sha = str(version_row.get("sha256") or "").strip().lower()
            if not target_version or not expected_sha:
                raise MarketError("市场没有返回插件包版本/sha256，拒绝安装")

            link = client.get(
                f"/api/v1/plugins/{plugin_id}/versions/{target_version}/download-url"
            )
            link.raise_for_status()
            payload = link.json()
            link_sha = str(payload.get("sha256") or "").strip().lower()
            if link_sha and link_sha != expected_sha:
                raise MarketError("市场返回的 sha256 与版本详情不一致，拒绝安装")
            download_url = str(payload.get("url") or "")
            # P2-5：下载链接必须与市场同源，否则 Bearer token 会被发到任意主机
            if not _same_origin(url, download_url):
                raise MarketError(
                    f"下载链接与市场不同源（{urlsplit(download_url).netloc}），"
                    "拒绝携带市场 token 访问，已中止安装"
                )
            if download_url.startswith(url):
                path = download_url[len(url):]
            else:
                path = urljoin(url + "/", download_url)
            resp = client.get(path)
            resp.raise_for_status()
    except MarketError:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.info("从市场下载插件失败：%s", exc)
        raise MarketError(f"从市场下载失败：{exc}") from exc

    content = resp.content
    actual = hashlib.sha256(content).hexdigest()
    if not expected_sha:
        # 没有期望哈希就不能自算自证（那样 trust="verified" 是空的）
        raise MarketError("市场没有返回插件包 sha256，拒绝安装")
    if expected_sha != actual:
        raise MarketError("下载的插件包 sha256 校验失败，已丢弃")

    declared = bool(version_row.get("official"))
    signature = str(version_row.get("official_signature") or "").strip()
    official = False
    reason = ""
    if declared:
        if not transport_ok:
            reason = "市场不是 https 且不是 loopback，拒绝授予 official（改为 verified）"
        elif not signature:
            reason = "市场声明 official 但没有返回签名，降级为 verified"
        else:
            official, reason = verify_official_signature(
                plugin_id=plugin_id,
                version=target_version,
                sha256=actual,
                signature=signature,
            )
        if not official:
            logger.warning(
                "插件 %s v%s 的 official 声明未通过校验：%s", plugin_id, target_version, reason
            )
    if not declared:
        reason = "市场未声明该版本为 official"

    return {
        "content": content,
        "sha256": actual,
        "version": target_version,
        "plugin_id": plugin_id,
        "official": official,
        "official_declared": declared,
        "official_signature": signature if official else None,
        "official_reason": reason or None,
        "transport_secure": transport_ok,
    }
