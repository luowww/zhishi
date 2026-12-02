"""鉴权请求 / 响应模型。"""

from __future__ import annotations

from pydantic import BaseModel, Field


class AuthCredentials(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=128)


class AuthSetup(AuthCredentials):
    username: str = Field(min_length=3, max_length=64)
    password: str = Field(min_length=6, max_length=128)


# ---- zhixu（云端账号）----


class ZhixuLoginIn(BaseModel):
    """云端登录：zhixu 用 email 当 username。"""

    username: str = Field(min_length=1, max_length=255)
    password: str = Field(min_length=1, max_length=128)


class ZhixuRegisterIn(BaseModel):
    """云端注册：邮箱 + 验证码 + 密码。"""

    email: str = Field(min_length=3, max_length=255)
    password: str = Field(min_length=6, max_length=128)
    verification_code: str = Field(min_length=4, max_length=12)


class ZhixuSendCodeIn(BaseModel):
    """发邮箱验证码。"""

    email: str = Field(min_length=3, max_length=255)
