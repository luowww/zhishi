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
    """云端登录：``username`` 可传邮箱或 11 位手机号（云端按是否带 @ 分流）。"""

    username: str = Field(min_length=1, max_length=255)
    password: str = Field(min_length=1, max_length=128)
    # 本地人机验证（图形码）：与注册页一致，客户端提交前必须完成；注册成功的
    # 一次性 login_ticket 可替代本次图形码（注册后自动登录免二次输入）。
    human_captcha_id: str | None = Field(default=None, max_length=128)
    human_captcha_answer: str | None = Field(default=None, max_length=32)
    login_ticket: str | None = Field(default=None, max_length=256)


class ZhixuRegisterIn(BaseModel):
    """云端注册：邮箱或手机号 + 验证码 + 密码（+ 同意项 + 验证码挑战）。

    ``email`` 字段名沿用历史契约，实际接受邮箱地址或 **11 位中国大陆手机号**：
    手机号由 BFF 映射为 ``<号码>@phone.local`` 提交云端（云端账号表用占位邮箱
    复用同一套账号字段），随后登录用纯手机号即可。

    ``confirmed_adult`` 必须由前端显式传 True：zhixu 在注册第一步就校验它，
    缺了/False 直接 422 ``ADULT_CONFIRM_REQUIRED``（协议 V1.6 §1.3）。
    这里默认 False，是为了让「没传」等价于「没同意」——不能替用户默认同意。

    人机校验（BUG-20261210-01）：zhixu 的 ``GET /auth/register-policy`` 会下发
    ``captcha.provider``，客户端必须按 provider 取对应凭据：

    - ``turnstile`` → ``captcha_token``（Cloudflare widget 的 response token）
    - ``image`` → ``captcha_id`` + ``captcha_answer``（``GET /auth/register-captcha`` 下发的图形码）

    三个字段都可选：云端未启用 captcha 时不能强制要求，否则注册永远 422。
    校验由云端做（缺少时返回 ``CAPTCHA_REQUIRED``），客户端只负责透传。
    """

    email: str = Field(min_length=3, max_length=255)
    password: str = Field(min_length=6, max_length=128)
    verification_code: str = Field(min_length=4, max_length=12)
    confirmed_adult: bool = False
    agreed_terms: bool | None = None
    agreed_privacy: bool | None = None
    # 人机校验凭据（按 register-policy 的 provider 二选一）
    captcha_token: str | None = Field(default=None, max_length=4096)
    captcha_id: str | None = Field(default=None, max_length=128)
    captcha_answer: str | None = Field(default=None, max_length=32)
    # 本地人机验证（始终要求；字段名与云端 captcha_* 区分，避免互相覆盖）
    human_captcha_id: str | None = Field(default=None, max_length=128)
    human_captcha_answer: str | None = Field(default=None, max_length=32)


class ZhixuSendCodeIn(BaseModel):
    """发验证码：邮箱地址，或 11 位中国大陆手机号（云端按号码走短信通道）。"""

    email: str = Field(min_length=3, max_length=255)
