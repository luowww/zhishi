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
    """云端注册：邮箱 + 验证码 + 密码（+ 同意项）。

    ``confirmed_adult`` 必须由前端显式传 True：zhixu 在注册第一步就校验它，
    缺了/False 直接 422 ``ADULT_CONFIRM_REQUIRED``（协议 V1.6 §1.3）。
    这里默认 False，是为了让「没传」等价于「没同意」——不能替用户默认同意。
    """

    email: str = Field(min_length=3, max_length=255)
    password: str = Field(min_length=6, max_length=128)
    verification_code: str = Field(min_length=4, max_length=12)
    confirmed_adult: bool = False
    agreed_terms: bool | None = None
    agreed_privacy: bool | None = None


class ZhixuSendCodeIn(BaseModel):
    """发邮箱验证码。"""

    email: str = Field(min_length=3, max_length=255)
