"""鉴权与下载签名。

- 用户鉴权：``Authorization: Bearer <token>``，库里只存 token 的 sha256。
- 下载签名：HMAC-SHA256 over ``plugin_id/version/exp``，URL 有效期默认 600s。
  签名 URL 每次下载都会**重新查库**，插件被 revoke 后立即失效。
"""

from __future__ import annotations

import hashlib
import hmac
import time
from dataclasses import dataclass

from fastapi import Depends, Header, HTTPException

from .db import Database


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


@dataclass
class CurrentUser:
    id: str
    name: str
    is_admin: bool


def _extract_token(authorization: str | None) -> str | None:
    if not authorization:
        return None
    parts = authorization.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    return parts[1].strip() or None


def make_auth(db: Database):
    """返回 FastAPI 依赖：解析当前用户（必须是已注册 token）。"""

    def current_user(authorization: str | None = Header(default=None)) -> CurrentUser:
        token = _extract_token(authorization)
        if not token:
            raise HTTPException(status_code=401, detail="缺少 Bearer token")
        row = db.user_by_token_hash(hash_token(token))
        if row is None:
            raise HTTPException(status_code=401, detail="token 无效")
        return CurrentUser(id=row["id"], name=row["name"], is_admin=bool(row["is_admin"]))

    return current_user


def make_admin(db: Database, current_user):
    def admin_user(user: CurrentUser = Depends(current_user)) -> CurrentUser:  # type: ignore[valid-type]
        if not user.is_admin:
            raise HTTPException(status_code=403, detail="需要管理员权限")
        return user

    return admin_user


def sign_download(secret: str, plugin_id: str, version: str, expires_at: int) -> str:
    payload = f"{plugin_id}/{version}/{expires_at}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()


def verify_download(secret: str, plugin_id: str, version: str, expires_at: int, signature: str) -> bool:
    if int(expires_at) < int(time.time()):
        return False
    expected = sign_download(secret, plugin_id, version, int(expires_at))
    return hmac.compare_digest(expected, signature or "")
