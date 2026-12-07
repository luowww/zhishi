"""插件市场服务器的配置。

生产：PostgreSQL（``PLUGIN_SERVER_DATABASE_URL=postgresql://...``）。
测试：同样跑 PostgreSQL（``PLUGIN_SERVER_TEST_DATABASE_URL``，库名必须含 ``_test``）。

安全相关环境变量
----------------
- ``PLUGIN_SERVER_ENV``：``dev``（默认）/ ``test`` / ``production``。非 dev 环境启动时
  拒绝默认凭据和过短密钥（见 :func:`validate_security_settings`）。
- ``PLUGIN_SERVER_ADMIN_TOKEN`` / ``PLUGIN_SERVER_DEV_TOKEN`` / ``PLUGIN_SERVER_HMAC_SECRET``：
  非 dev 环境必须显式设置且 ≥16 字符。
- ``PLUGIN_SERVER_SIGNING_KEY``：**official 签名的 Ed25519 私钥**（32 字节 base64 种子
  或 PKCS8 PEM）。非 dev 环境不允许用默认 dev 种子；用
  ``scripts/generate_plugin_signing_key.py`` 生成，并把公钥配置到客户端
  ``config.yml`` 的 ``plugins.market_public_key``。
- ``PLUGIN_SERVER_SECURE_COOKIES``：``auto``（默认）/ ``true`` / ``false``。
  auto 时，ASGI 请求 scheme 为 https，或请求头 ``X-Forwarded-Proto: https``（需 uvicorn
  信任代理，见 README「HTTPS 反向代理」）才给会话 cookie 加 ``Secure``；显式 ``true``
  可在代理不转发协议头时强制开启，``false`` 仅用于本地 http 开发。
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from pathlib import Path

from .signing import DEFAULT_SIGNING_KEY

DEFAULT_ADMIN_TOKEN = "dev-admin-token"
DEFAULT_DEV_TOKEN = "dev-user-token"
DEFAULT_HMAC_SECRET = "dev-hmac-secret"

#: 非生产环境名（这些环境允许默认开发凭据，但会打警告）
DEV_ENVIRONMENTS = frozenset({"dev", "development", "local", "test", "testing"})

_TRUTHY = frozenset({"1", "true", "yes", "on"})
_FALSY = frozenset({"0", "false", "no", "off", "auto", ""})

logger = logging.getLogger("plugin_server.config")

DEFAULT_SECRET_MIN_LENGTH = 16


@dataclass
class Settings:
    data_dir: Path
    database_url: str
    admin_token: str
    dev_token: str
    hmac_secret: str
    #: official 版权签名的 Ed25519 私钥（base64 种子或 PKCS8 PEM）
    signing_key: str = DEFAULT_SIGNING_KEY
    download_ttl: int = 600
    max_zip_bytes: int = 20 * 1024 * 1024
    max_zip_entries: int = 5000
    #: None = auto（按请求 scheme / X-Forwarded-Proto 判定），True/False 强制
    secure_cookies: bool | None = None
    environment: str = "dev"

    @property
    def blob_dir(self) -> Path:
        return self.data_dir / "blobs"

    @property
    def is_production(self) -> bool:
        return self.environment.strip().lower() not in DEV_ENVIRONMENTS


def _parse_secure_cookies(raw: str) -> bool | None:
    value = (raw or "").strip().lower()
    if value in ("", "auto"):
        return None
    if value in _TRUTHY:
        return True
    if value in _FALSY:
        return False
    raise ValueError(
        f"PLUGIN_SERVER_SECURE_COOKIES 只能是 auto / true / false，当前为 {raw!r}"
    )


def load_settings(data_dir: str | os.PathLike[str] | None = None) -> Settings:
    root = Path(data_dir or os.getenv("PLUGIN_SERVER_DATA") or "./data").resolve()
    root.mkdir(parents=True, exist_ok=True)
    database_url = os.getenv("PLUGIN_SERVER_DATABASE_URL") or str(root / "market.db")
    return Settings(
        data_dir=root,
        database_url=database_url,
        admin_token=os.getenv("PLUGIN_SERVER_ADMIN_TOKEN", DEFAULT_ADMIN_TOKEN),
        dev_token=os.getenv("PLUGIN_SERVER_DEV_TOKEN", DEFAULT_DEV_TOKEN),
        hmac_secret=os.getenv("PLUGIN_SERVER_HMAC_SECRET", DEFAULT_HMAC_SECRET),
        signing_key=os.getenv("PLUGIN_SERVER_SIGNING_KEY", DEFAULT_SIGNING_KEY),
        secure_cookies=_parse_secure_cookies(
            os.getenv("PLUGIN_SERVER_SECURE_COOKIES", "auto")
        ),
        environment=os.getenv("PLUGIN_SERVER_ENV", "dev").strip().lower(),
    )


def _weak(value: str | None, default: str) -> bool:
    return not value or value.strip() in ("", default) or len(value.strip()) < DEFAULT_SECRET_MIN_LENGTH


def validate_security_settings(settings: Settings) -> list[str]:
    """检查安全配置。

    - 生产环境（``environment`` 不是 dev/test 等）发现默认/过短凭据 → ``RuntimeError``，
      让服务直接启动失败，避免用 README 里公开的 dev token 上线。
    - 开发环境保留默认值 → 返回警告列表（调用方负责 log），不阻断本地开发。
    """
    problems: list[str] = []
    if _weak(settings.admin_token, DEFAULT_ADMIN_TOKEN):
        problems.append("PLUGIN_SERVER_ADMIN_TOKEN 仍是默认值或短于 16 字符")
    if _weak(settings.dev_token, DEFAULT_DEV_TOKEN):
        problems.append("PLUGIN_SERVER_DEV_TOKEN 仍是默认值或短于 16 字符")
    if _weak(settings.hmac_secret, DEFAULT_HMAC_SECRET):
        problems.append("PLUGIN_SERVER_HMAC_SECRET 仍是默认值或短于 16 字符")
    if not settings.signing_key or settings.signing_key.strip() == DEFAULT_SIGNING_KEY:
        problems.append("PLUGIN_SERVER_SIGNING_KEY 仍是开发默认种子（official 签名私钥必须独立生成）")
    if settings.is_production and settings.secure_cookies is False:
        problems.append("生产环境不允许 PLUGIN_SERVER_SECURE_COOKIES=false")

    if problems and settings.is_production:
        raise RuntimeError(
            "生产环境安全配置不合格，拒绝启动（PLUGIN_SERVER_ENV="
            f"{settings.environment!r}）："
            + "；".join(problems)
            + "。请设置足够长的随机 token/密钥（≥16 字符）后重启。"
        )
    if problems:
        logger.warning("检测到开发默认凭据/短密钥（仅限本地）：%s", "；".join(problems))
    return problems
