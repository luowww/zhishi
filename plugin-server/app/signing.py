"""Official 插件的 Ed25519 签名（市场侧）。

为什么需要签名
--------------
``official`` 如果只是数据库里的一个布尔值，那么市场被入侵 / HTTP 中间人 /
管理员误操作都能凭空签发「官方」。官方的密码学锚点是：

    市场用**离线私钥**对 ``plugin_id|version|sha256`` 的规范化字符串签名（Ed25519）；
    客户端内置/配置**公钥**，安装时校验签名——签名对不上就不写 official 台账。

私钥只在本进程通过环境变量 ``PLUGIN_SERVER_SIGNING_KEY`` 注入：

- 32 字节种子（base64）——推荐，用 ``scripts/generate_plugin_signing_key.py`` 生成；
- 或 PKCS8 PEM（多行，含 ``-----BEGIN PRIVATE KEY-----``）。

公钥由私钥派生，配置到客户端 ``config.yml`` 的 ``plugins.market_public_key``
（base64 raw 32 字节或 PEM SPKI 均可）。签名串必须是**客户端能独立重建**的：

    f"{plugin_id}|{version}|{sha256}"

其中 ``sha256`` 是市场响应里该版本的包哈希，客户端下载后会用实际字节再算一次。
"""

from __future__ import annotations

import base64
import binascii

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)

#: 开发默认私钥种子（仅 dev/test；生产环境启动时会拒绝默认值）。
#: 32 字节 base64 = 44 字符。
DEFAULT_SIGNING_KEY = base64.b64encode(b"zhishi-dev-official-signing-key!").decode()

#: 密钥提示里允许的最大长度（PEM 也就几百字符）
MAX_KEY_LENGTH = 8192


class SigningKeyError(ValueError):
    """签名私钥不可用（格式错 / 生产用默认值）。"""


def _decode_seed(raw: str) -> bytes:
    text = (raw or "").strip()
    if not text:
        raise SigningKeyError("PLUGIN_SERVER_SIGNING_KEY 为空")
    if len(text) > MAX_KEY_LENGTH:
        raise SigningKeyError("PLUGIN_SERVER_SIGNING_KEY 过长")
    try:
        seed = base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise SigningKeyError(f"PLUGIN_SERVER_SIGNING_KEY 不是合法 base64：{exc}") from exc
    if len(seed) != 32:
        raise SigningKeyError(
            f"PLUGIN_SERVER_SIGNING_KEY 种子必须是 32 字节（当前 {len(seed)}）"
        )
    return seed


def load_private_key(raw: str) -> Ed25519PrivateKey:
    """从 base64 种子或 PEM 私钥加载 Ed25519 私钥。"""
    text = (raw or "").strip()
    if "BEGIN PRIVATE KEY" in text:
        if len(text) > MAX_KEY_LENGTH:
            raise SigningKeyError("PLUGIN_SERVER_SIGNING_KEY（PEM）过长")
        try:
            key = serialization.load_pem_private_key(text.encode("utf-8"), password=None)
        except Exception as exc:  # noqa: BLE001 - 统一转成可读错误
            raise SigningKeyError(f"PEM 私钥加载失败：{exc}") from exc
        if not isinstance(key, Ed25519PrivateKey):
            raise SigningKeyError("PLUGIN_SERVER_SIGNING_KEY 必须是 Ed25519 私钥")
        return key
    return Ed25519PrivateKey.from_private_bytes(_decode_seed(text))


def canonical_payload(plugin_id: str, version: str, sha256: str) -> bytes:
    """签名/验签使用的规范化字符串（客户端必须能独立重建）。

    ``sha256`` 统一小写；``plugin_id`` / ``version`` 去空白。分隔符是 ``|``：
    id 与版本号都受严格正则约束（不含 ``|``），不存在歧义拼接。
    """
    return (
        f"{str(plugin_id).strip()}|{str(version).strip()}|{str(sha256).strip().lower()}"
    ).encode("utf-8")


def sign_version(
    private_key: Ed25519PrivateKey, plugin_id: str, version: str, sha256: str
) -> str:
    """对 ``plugin_id|version|sha256`` 签名，返回 base64 字符串。"""
    return base64.b64encode(
        private_key.sign(canonical_payload(plugin_id, version, sha256))
    ).decode("ascii")


def public_key_bytes(private_key: Ed25519PrivateKey) -> bytes:
    """私钥 → 32 字节 raw 公钥（供客户端 base64 配置）。"""
    return private_key.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )


def public_key_b64(private_key) -> str:
    return base64.b64encode(public_key_bytes(private_key)).decode("ascii")


def verify_signature(
    public_key, *, plugin_id: str, version: str, sha256: str, signature: str
) -> bool:
    """市场测试/运维自检用：验证签名（客户端实现独立，不依赖本模块）。"""
    from cryptography.exceptions import InvalidSignature

    try:
        raw = base64.b64decode(str(signature or "").strip(), validate=True)
        public_key.verify(raw, canonical_payload(plugin_id, version, sha256))
        return True
    except (InvalidSignature, binascii.Error, ValueError):
        return False
