"""zhixu（云端服务器）HTTP 客户端。

只做一件事：把请求打到 zhixu，并把失败翻译成 :class:`ZhixuError`，
由 API 层（``api/auth.py``）再翻译成 zhishi 的统一错误格式 ``AppError``。

约定（见 docs/architecture/zhixu-sync-contract.md §2.1）：

- ``POST /api/v1/auth/token`` 是 **OAuth2 password 流程 → form-data**，不是 JSON；
- ``/auth/register``、``/auth/send-verification`` 是 JSON；
- ``GET /auth/users/me`` 用 ``Authorization: Bearer <token>``；
- 其余接口（Agent A 的 sync 代理）走 :meth:`ZhixuClient.request`。

路径写 ``/auth/token`` 会自动补 ``/api/v1`` 前缀；已经带 ``/api/v1`` 的原样使用。
"""

from __future__ import annotations

import logging
from typing import Any, Optional

import httpx

logger = logging.getLogger(__name__)

DEFAULT_BASE_URL = "http://127.0.0.1:8765"
DEFAULT_TIMEOUT = 15.0
API_PREFIX = "/api/v1"


class ZhixuError(Exception):
    """zhixu 调用失败。

    - ``status_code``：给前端看的 HTTP 状态码（4xx 来自 zhixu 原样透传，
      连不上 / 超时分别是 502 / 504）
    - ``detail``：可直接展示的中文提示
    """

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = int(status_code)
        self.detail = str(detail)

    def __str__(self) -> str:  # pragma: no cover - 仅调试用
        return f"{self.status_code}: {self.detail}"


def _detail_from_body(resp: httpx.Response) -> str:
    """从 zhixu 的错误响应里抠出人话（FastAPI 的 detail 可能是 str 或 list）。"""
    fallback = f"HTTP {resp.status_code}"
    try:
        data = resp.json()
    except ValueError:
        text = (resp.text or "").strip()
        return text[:300] or fallback
    if isinstance(data, dict):
        detail = data.get("detail") or data.get("message") or data.get("error")
        if isinstance(detail, list):
            msgs = [
                str(item.get("msg") if isinstance(item, dict) else item)
                for item in detail
            ]
            joined = "；".join(m for m in msgs if m)
            return joined or fallback
        if detail:
            return str(detail)
    elif isinstance(data, str) and data.strip():
        return data.strip()[:300]
    return fallback


def _current_platform() -> str:
    """当前端类型：android / web / desktop。

    优先读环境变量 `ZHISHI_DEVICE_PLATFORM`（APK 构建、桌面壳会预设）；
    没有就按运行环境猜：Android 上有 ANDROID_ROOT，其余算 desktop。
    """
    import os

    explicit = (os.getenv("ZHISHI_DEVICE_PLATFORM") or "").strip().lower()
    if explicit in ("android", "web", "desktop"):
        return explicit
    if os.getenv("ANDROID_ROOT") or os.getenv("ANDROID_BOOTLOGO"):
        return "android"
    return "desktop"


class ZhixuClient:
    """调 zhixu 服务器的 HTTP 客户端（httpx.AsyncClient）。"""

    def __init__(
        self,
        base_url: str,
        timeout: float = DEFAULT_TIMEOUT,
        *,
        client: Optional[httpx.AsyncClient] = None,
    ) -> None:
        self.base_url = (str(base_url or "").strip() or DEFAULT_BASE_URL).rstrip("/")
        try:
            self.timeout = float(timeout)
        except (TypeError, ValueError):
            self.timeout = DEFAULT_TIMEOUT
        # 注入的 client 只给测试用（MockTransport）；None 则每次请求自建、用完即关
        self._client = client

    # ---- 基础 ----

    def url_for(self, path: str) -> str:
        """把相对路径拼成完整 URL（自动补 ``/api/v1`` 前缀）。"""
        raw = str(path or "").strip()
        if raw.startswith("http://") or raw.startswith("https://"):
            return raw
        p = raw if raw.startswith("/") else "/" + raw
        if p == API_PREFIX or p.startswith(API_PREFIX + "/"):
            return self.base_url + p
        return self.base_url + API_PREFIX + p

    async def request(
        self,
        method: str,
        path: str,
        *,
        token: Optional[str] = None,
        timeout: Optional[float] = None,
        **kw: Any,
    ) -> dict:
        """通用请求：成功返回 dict（空响应返回 ``{}``），失败抛 ZhixuError。"""
        headers = dict(kw.pop("headers", None) or {})
        if token:
            headers.setdefault("Authorization", f"Bearer {token}")
        try:
            req_timeout = self.timeout if timeout is None else float(timeout)
        except (TypeError, ValueError):
            req_timeout = self.timeout

        url = self.url_for(path)
        try:
            if self._client is not None:
                resp = await self._client.request(
                    method.upper(), url, headers=headers, timeout=req_timeout, **kw
                )
            else:
                async with httpx.AsyncClient(timeout=req_timeout) as client:
                    resp = await client.request(method.upper(), url, headers=headers, **kw)
        except httpx.TimeoutException as exc:
            raise ZhixuError(
                504, f"连接 zhixu 超时（{req_timeout:g} 秒），请检查服务器地址或网络"
            ) from exc
        except httpx.HTTPError as exc:
            raise ZhixuError(
                502, f"无法连接 zhixu 服务器（{self.base_url}）：{exc}"
            ) from exc

        if resp.status_code >= 400:
            raise ZhixuError(resp.status_code, _detail_from_body(resp))

        if not resp.content:
            return {}
        try:
            data = resp.json()
        except ValueError:
            return {"text": resp.text}
        if isinstance(data, dict):
            return data
        return {"data": data}

    # ---- 认证相关 ----

    @staticmethod
    def _ascii_header(value: object) -> str:
        """HTTP header 只能是 ASCII；中文计算机名/机型不能把登录打成 500。"""
        text = str(value or "").strip()
        safe = text.encode("ascii", "ignore").decode("ascii").strip()
        return safe or "unknown"

    async def login(self, username: str, password: str) -> dict:
        """POST {base}/api/v1/auth/token（**form-data**，OAuth2 password）。

        返回 ``{"access_token": str, "token_type": "bearer"}``。

        同时上报设备信息：zhixu 按平台限额（安卓 2 / Web 1 / 安装版 1），
        超了就踢掉该平台最旧的那台。``device_id`` 复用同步用的安装 ID。
        """
        try:
            from ..services.sync import device_id as _device_id
            from .device_info import app_version as _app_version
            from .device_info import device_model as _device_model
            from .device_info import os_version as _os_version

            headers = {
                "X-Device-Id": self._ascii_header(_device_id()),
                "X-Device-Platform": self._ascii_header(_current_platform()),
            }
            # 设备指纹（机型 / 系统 / 应用版本）：zhixu 记进 auth_sessions，
            # 用于设备管理和排查「哪台设备把我踢了」。
            for key, getter in (
                ("X-Device-Model", _device_model),
                ("X-Device-Os", _os_version),
                ("X-App-Version", _app_version),
            ):
                try:
                    value = getter()
                    if value:
                        headers[key] = self._ascii_header(value)
                except Exception:  # noqa: BLE001 - 单个字段失败不影响登录
                    pass
        except Exception:  # noqa: BLE001 - 取不到设备信息也不影响登录
            headers = {}
        return await self.request(
            "POST",
            "/auth/token",
            data={
                "username": (username or "").strip(),
                "password": password,
                "grant_type": "password",
            },
            headers=headers,
        )

    async def register(
        self,
        email: str,
        password: str,
        verification_code: str,
        *,
        confirmed_adult: bool = True,
        agreed_terms: bool = True,
        agreed_privacy: bool = True,
        captcha_token: str | None = None,
        captcha_id: str | None = None,
        captcha_answer: str | None = None,
    ) -> dict:
        """POST {base}/api/v1/auth/register（JSON）。

        ``agreed_terms`` / ``agreed_privacy`` 在 zhixu 侧是可选字段；前端点「注册」
        即视为已同意（登录页没有勾选框），所以默认传 True，需要时也可显式关掉。

        ``confirmed_adult`` **不是**可选的：zhixu 在注册第一步就校验
        ``confirmed_adult is True``，否则 422 ``ADULT_CONFIRM_REQUIRED``
        （协议 V1.6 §1.3「未勾选不能完成注册」，没有降级分支）。

        人机校验（BUG-20261210-01）：云端 ``register-policy`` 决定 provider。
        - ``turnstile`` → 传 ``captcha_token``；
        - ``image`` → 传 ``captcha_id`` + ``captcha_answer``。
        空串一律不放进 payload（云端按「字段存在但为空」会判无效）。
        """
        payload: dict = {
            "email": (email or "").strip(),
            "password": password,
            "verification_code": (verification_code or "").strip(),
        }
        if confirmed_adult:
            payload["confirmed_adult"] = True
        if agreed_terms:
            payload["agreed_terms"] = True
        if agreed_privacy:
            payload["agreed_privacy"] = True
        for key, value in (
            ("captcha_token", captcha_token),
            ("captcha_id", captcha_id),
            ("captcha_answer", captcha_answer),
        ):
            text = (value or "").strip()
            if text:
                payload[key] = text
        return await self.request("POST", "/auth/register", json=payload)

    async def send_verification(self, email: str) -> dict:
        """POST {base}/api/v1/auth/send-verification（JSON）。

        ``email`` 字段名沿用云端契约，实际可传邮箱或 11 位手机号（手机号走短信）。
        """
        return await self.request(
            "POST", "/auth/send-verification", json={"email": (email or "").strip()}
        )

    async def me(self, token: str) -> dict:
        """GET {base}/api/v1/auth/users/me（Bearer token）。"""
        return await self.request("GET", "/auth/users/me", token=token)

    async def issue_gateway_key(
        self,
        access_token: str,
        device_id: str,
        last_timestamp: str = "",
    ) -> dict:
        """申请短效 LLM 网关 key（TTL 随机 3~7 分钟，绑定设备）。"""
        headers = {
            "Authorization": f"Bearer {access_token}",
            "X-Device-Id": self._ascii_header(device_id),
        }
        if last_timestamp:
            headers["X-Key-Timestamp"] = self._ascii_header(last_timestamp)
        return await self.request(
            "POST",
            "/auth/gateway-key",
            headers=headers,
            json={},
        )

    async def create_api_key(self, access_token: str, name: str = "") -> dict:
        """``POST /api/v1/api-keys``：给当前用户新建一把 LLM 网关 key。

        用于「登录只回 api_key_prefix、明文拿不回来」的场景：客户端本地没有
        key 时主动建一把（每设备一把，吊销互不影响）。返回里带明文 ``api_key``。
        """
        body: dict[str, Any] = {}
        if name:
            body["name"] = name[:100]
        return await self.request(
            "POST", "/api/v1/api-keys", token=access_token, json=body
        )
