"""C6 插件自带前端包：bundle 路径解析 + 短期 HMAC 资源 token。

C6 让插件在 **sandbox iframe**（``sandbox="allow-scripts"``，不加
``allow-same-origin``）里跑自己的 HTML/JS/CSS。iframe 是 opaque origin：
拿不到宿主的 cookie/localStorage，也不能用普通 ``fetch`` 访问需要会话的宿主接口。
所以静态资源不用会话鉴权，而用**短期、只读、绑定插件**的 HMAC token：

- ``POST /api/v1/plugins-ui/c6/{plugin_id}/index?page=...``（正常会话鉴权）
  校验「插件已加载 + 有 ``ui_c6`` 权限 + 内置/verified/official + 页面真实
  声明了 C6 bundle + bundle 文件存在」后签发**静态资源 token**；同一响应里再
  签发一个**RPC token**（只经 postMessage 注入 SDK，用于调用插件自己的接口）；
- ``GET /api/v1/plugins-ui/c6/{plugin_id}/{token}/{path}``（无会话鉴权，靠 token）
  服务插件目录内的静态文件。

**token 为什么放在 URL 路径段而不是 query**：sandbox iframe 里相对地址
（``./app.js``、``./style.css``）会继承文档 URL 的路径前缀，但**不会继承 query**。
放在路径段里，bundle 内的相对子资源天然带上同一个 token；否则子资源一律 403。

security 边界（实现时逐条落地，见本模块函数注释）：

1. token = HMAC-SHA256(进程级随机密钥, payload)，payload 绑定 plugin_id + 过期时间
   （默认 180s，硬上限 300s）+ bundle **所在子目录**前缀（只授权该目录下的文件）；
2. 路径只允许**插件目录内**的小写 ASCII 相对路径：拒绝绝对路径、盘符、
   ``\\``、``..``、``.``、URL 编码（``%``）、``?``/``#``、空白/控制字符、
   非 ASCII（顺带覆盖 NFC/大小写混用别名）、**段尾 ``.``/空格**（Win32 会把
   它们吃掉形成目录别名，如 ``data.`` → ``data``）、Windows 保留设备名、
   隐藏文件/``__pycache__``；静态服务只允许 6 种 MIME，其它一律 404；
3. 解析文件时逐段检查符号链接，``resolve()`` 后还必须仍在插件目录内；并且
   **对解析后的真实相对路径再判一次黑名单**（``data/``、``plugin.json`` 等）——
   尾点别名/junction/短名最终都会落到真实路径上，这是 P2-1 的修复点；
4. 不允许访问插件根部的 ``plugin.json`` / ``config.json`` / ``state.json`` /
   ``data/``（插件数据目录）；**入口 bundle 必须在子目录里**（如
   ``ui/index.html``），所以 token 前缀永远非空，不会授权整个插件目录；
5. token 不写日志：本模块与端点都不记录 token；错误文案不包含 token；
   ``main.py`` 还会对进程内 ``uvicorn.access`` 日志做 ``<redacted>`` 脱敏；
6. **v2 宿主调用（RPC）**：额外签发一种 **RPC token**（payload ``k="rpc"``，绑定
   plugin + page + sid + bundle 前缀 + **本地会话 hash + 进程账号 key**，TTL 300s）。
   RPC token 由宿主通过 ``postMessage(c6.init)`` 注入 SDK、**不写 iframe URL、不写
   日志**；SDK 用它调 ``POST /api/v1/plugins-ui/c6/rpc``，端点再用 registry 的插件
   路由表做 ``(route, method)`` 精确匹配，只允许调用该插件自己注册的接口。注意
   **postMessage 不是保密通道**：iframe 文档内脚本能监听到 token，威胁模型按
   "插件自己能拿到 token" 审核；宿主只在预期的首次 load 注入一次，且刷新要求
   一次性 nonce（见 ``C6Frame``），被导航进来的第三方页面拿不到 token/nonce。
   静态资源 token 与 RPC token 是两种 kind，互相不能用。

密钥是**进程级随机**（``secrets.token_bytes``）：**服务进程重启**后旧 token 全部
失效；``plugin_registry.reload()`` **不会**轮换密钥（避免正在显示的 iframe 子资源
突然 403），插件停用/卸载靠 ``c6_static_allowed`` / ``c6_page_entry`` 立即 403。
**静态 token 不绑定会话**（只读、短期，属已知残余风险）；**RPC token 绑定本地会话
hash + 账号 key**，RPC 每次校验会话仍存在且当前账号一致，登出/换账号立即失效。
短期 token 不需要持久化密钥；不落盘的另一个好处是不存在「配置泄露即伪造」。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import threading
import time
import unicodedata
from pathlib import Path
from typing import Any, Optional

from ..core.errors import AppError

#: token 默认有效期（秒）与硬上限。task 要求 ≤300s；默认 180s 够 iframe 首屏
#: 加载 + 少量懒加载子资源，同时把泄漏窗口压到最小。
DEFAULT_TOKEN_TTL_SECONDS = 180
MAX_TOKEN_TTL_SECONDS = 300
#: 签发 / 校验时允许的 token 长度上限（base64 payload + 签名）。
MAX_TOKEN_LENGTH = 1024
#: bundle 相对路径上限（字符）。
MAX_BUNDLE_PATH = 256
#: C6 页面高度：默认 / 最小 / 最大（前端 postMessage 也按这个上限夹取）。
DEFAULT_HEIGHT = 480
MIN_HEIGHT = 120
MAX_HEIGHT = 2000
#: C6 组件标题上限（单行元数据，与 C2 卡片标题同级别）。
MAX_TITLE_CHARS = 80
#: 单个静态文件上限（超过按 404 处理，避免把大文件读进内存）。
MAX_FILE_BYTES = 4 * 1024 * 1024

#: RPC token 有效期（秒）。RPC token 只用于进程内调用，硬上限 300s；宿主在过期前
#: 通过重新 index 刷新（SDK 遇到 401/403 会自动请求 ``c6.token`` 并重试一次）。
RPC_TOKEN_TTL_SECONDS = 300
#: RPC 请求体上限（SDK 只传 route/method/body，64KB 足够）。
MAX_RPC_REQUEST_BYTES = 64 * 1024
#: RPC 返回值上限（task 硬要求：结果 JSON 序列化后 ≤256KB）。
MAX_RPC_RESPONSE_BYTES = 256 * 1024
#: RPC 允许的 HTTP 方法；必须与插件注册路由的 methods **精确匹配**。
RPC_METHODS: frozenset[str] = frozenset({"GET", "POST", "PUT", "DELETE"})
#: RPC route 最大字符数。
MAX_RPC_ROUTE_CHARS = 256
#: 限流：每「插件 + sid」在时间窗内最多 30 次（内存滑动窗口，进程级）。
RPC_RATE_LIMIT_PER_MINUTE = 30
RPC_RATE_WINDOW_SECONDS = 60.0
#: 未通过 token 校验的请求（坏 JSON / 超大 body / 坏 token）按来源 IP 计数：
#: 防探测、防审计日志刷屏。窗口内超过上限后直接 429（不再做 HMAC/registry 扫描）。
RPC_FAILURE_LIMIT_PER_MINUTE = 120
#: RPC token 必须绑定本地会话：payload ``h`` 是会话 token 的 sha256（AuthSession 主键），
#: ``u`` 是签发时进程账号 key（None → 空串）。RPC 每次校验会话仍有效且账号一致。
_MAX_SID_OWNERS = 2048

#: 页面名：与 ``pages.PAGE_NAME_RE`` 一致（RPC token 会绑定页面）。
_PAGE_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
#: 账号目录名：与 ``core.user_context._KEY_RE`` 一致（RPC token 的 ``u``）。
_USER_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
#: 本地会话 hash：``sha256(session_token)`` 的十六进制（与 services.auth._token_hash 一致）。
_SESSION_HASH_RE = re.compile(r"^[0-9a-f]{64}$")
#: RPC sid：index 端点生成/复用的随机会话 id（base64url 风格）。
_SID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")

#: 静态服务 MIME 白名单（plugin_ui 端点一一对应）。未知扩展名一律 404：
#: 不服务 .py/.pyc/.json 之外的任意文件，尤其不能把插件源码当文本吐出去。
MIME_TYPES: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json; charset=utf-8",
}
#: C6 入口 bundle 必须是 HTML 文档（子资源再按上面 6 种 MIME 白名单）。
ENTRY_SUFFIXES: frozenset[str] = frozenset({".html"})

#: 插件 id 与 external.py 的目录名规则一致。
_PLUGIN_ID_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
#: 相对路径：小写 ASCII，每段以字母/数字开头，只允许 ``a-z0-9._-``。
#: 这一段正则同时拒绝：绝对路径（首字符 ``/``）、``.``/``..`` 段、
#: 大写字母（Windows/macOS 大小写不敏感会被当别名）、反斜杠、``:``、``%``、
#: 空白、``?``/``#``、非 ASCII（NFC/NFD、全角、零宽等）。
_SAFE_REL_PATH_RE = re.compile(r"^[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)*$")
#: 根部禁止服务的文件名 / 目录（插件清单、用户配置、设备状态、插件数据）。
_DENY_TOP_FILES: frozenset[str] = frozenset(
    {"plugin.json", "config.json", "state.json", ".trust.json"}
)
_DENY_TOP_DIRS: frozenset[str] = frozenset({"data", "__pycache__"})
#: Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）：Win32 会把这些名字当
#: 设备而不是文件，历史上可被用来绕过路径判断；C6 bundle 不需要它们，直接拒绝。
_WINDOWS_RESERVED_STEMS: frozenset[str] = frozenset(
    {"con", "prn", "aux", "nul"}
    | {f"com{i}" for i in range(1, 10)}
    | {f"lpt{i}" for i in range(1, 10)}
)

#: 进程级随机签名密钥（不落盘）。
#: **重启**进程后旧 token 全部失效；``registry.reload()`` 不轮换（见模块 docstring）。
_SECRET: bytes = secrets.token_bytes(32)
_TOKEN_VERSION = 1
#: token 类型：静态资源 token（可放 iframe URL 路径段）与 RPC token（只经
#: postMessage 注入、只用于调用插件自己的接口）严格区分，互相不能串用。
_TOKEN_KIND_STATIC = "static"
_TOKEN_KIND_RPC = "rpc"
_B64_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def _bundle_fail(message: str) -> None:
    raise AppError(
        f"C6 bundle 路径非法：{message}",
        status_code=400,
        code="PLUGIN_C6_BUNDLE_INVALID",
    )


def _token_fail(message: str = "C6 资源令牌无效或已过期") -> None:
    # 注意：**不要**把 token 本身拼进错误文案/日志（可能是别人的 token）。
    raise AppError(message, status_code=403, code="PLUGIN_C6_TOKEN_INVALID")


def ensure_plugin_id(plugin_id: Any) -> str:
    """插件 id 白名单（同时是目录名）；不合法抛 ``PLUGIN_C6_TOKEN_INVALID``。"""
    text = str(plugin_id or "")
    if not _PLUGIN_ID_RE.match(text):
        _token_fail("插件 id 不合法")
    return text


def _segment_has_windows_tail_alias(segment: str) -> bool:
    """段尾是 ``.`` 或空格 → Win32 会去掉它们，形成目录/文件别名（P2-1）。

    例如 ``data.`` / ``data `` 在 Windows 上就是 ``data``；``index.html.`` 就是
    ``index.html``。这类别名必须在**入口**就拒绝，不能等文件系统解析才拦。
    """
    return segment != segment.rstrip(". ")


def _is_windows_reserved(segment: str) -> bool:
    """段名（去掉扩展名后）是否是 Windows 保留设备名。"""
    stem = segment.split(".", 1)[0].strip().lower()
    return stem in _WINDOWS_RESERVED_STEMS


def deny_real_relative(rel: Path) -> bool:
    """对 **resolve 后的真实相对路径**再判一次黑名单（P2-1 的核心修复）。

    ``data./x.js``、junction 到 ``data/``、Windows 短名等最终都会落到真实路径
    ``data/x.js`` 上；只在请求字符串上匹配黑名单是不够的。
    """
    parts = rel.parts
    if not parts:
        return True
    lowered = [part.lower() for part in parts]
    # 真实路径上也不允许「尾点/尾空格」段（用扩展路径 API 创建出来的怪文件）。
    if any(part != part.rstrip(". ") for part in lowered):
        return True
    if lowered[0] in _DENY_TOP_DIRS:
        return True
    if len(lowered) == 1 and lowered[0] in _DENY_TOP_FILES:
        return True
    return any(_is_windows_reserved(part) for part in lowered)


def _normalize_path(raw: Any, *, what: str = "路径") -> str:
    """把插件内相对路径规范成 POSIX 形式；非法抛 ``PLUGIN_C6_BUNDLE_INVALID``。

    这是 bundle 与静态资源共用的**唯一**路径入口；任何绕过它的路径都不能
    用来拼文件系统路径。
    """
    if not isinstance(raw, str):
        _bundle_fail(f"{what}必须是字符串")
    text = raw
    # 不做 strip：首尾空白是可疑输入，不能"帮它修好"。
    if text != text.strip():
        _bundle_fail(f"{what}不能包含首尾空白")
    if not text:
        _bundle_fail(f"{what}不能为空")
    if len(text) > MAX_BUNDLE_PATH:
        _bundle_fail(f"{what}超过 {MAX_BUNDLE_PATH} 字符上限")
    try:
        text.encode("ascii")
    except UnicodeEncodeError:
        _bundle_fail(
            f"{what}只允许 ASCII 小写相对路径（拒绝非 ASCII / NFC/NFD 别名 / 全角字符）"
        )
    # ASCII 下 NFC 恒等；保留这行是为了把「归一化后再比较」的意图写死在入口。
    if unicodedata.normalize("NFC", text) != text:
        _bundle_fail(f"{what}必须是 NFC 归一化形式")
    if "\\" in text:
        _bundle_fail(f"{what}不能包含反斜杠（Windows 路径分隔符）")
    if ":" in text:
        _bundle_fail(f"{what}不能包含冒号（盘符 / Windows 数据流 / URL scheme）")
    if text.startswith("/"):
        _bundle_fail(f"{what}必须是插件目录内的相对路径，不能是绝对路径")
    if "%" in text:
        _bundle_fail(f"{what}不能包含 URL 编码（%），避免编码变体绕过")
    if "?" in text or "#" in text:
        _bundle_fail(f"{what}不能包含查询串或片段（? / #）")
    if any(ch in "\x00\r\n\t" for ch in text):
        _bundle_fail(f"{what}不能包含控制字符")
    if not _SAFE_REL_PATH_RE.match(text):
        _bundle_fail(
            f"{what}只允许小写字母/数字/``.``/``_``/``-`` 组成的相对路径"
            "（不允许大写、空白、``..``、``.`` 路径段）"
        )
    segments = text.split("/")
    if any(segment in (".", "..") for segment in segments):
        _bundle_fail(f"{what}不能包含 . 或 .. 路径段")
    # P2-1：段尾 `.` / 空格在 Win32 上会被吃掉（`data.` == `data`），入口直接拒绝。
    if any(_segment_has_windows_tail_alias(segment) for segment in segments):
        _bundle_fail(
            f"{what}的路径段不能以 ``.`` 或空格结尾"
            "（Windows 会把它当目录/文件别名，绕过黑名单）"
        )
    # Windows 保留设备名（con/aux/nul/com1…）：不是普通文件，直接拒绝。
    if any(_is_windows_reserved(segment) for segment in segments):
        _bundle_fail(f"{what}不能使用 Windows 保留设备名（con/prn/aux/nul/com1…）")
    if segments[0] in _DENY_TOP_DIRS:
        _bundle_fail(f"{what}不能指向插件根部保留目录 {segments[0]}/")
    if len(segments) == 1 and segments[0] in _DENY_TOP_FILES:
        _bundle_fail(f"{what}不能指向插件根部保留文件 {segments[0]}")
    return text


def normalize_bundle_path(raw: Any) -> str:
    """校验 C6 页面声明的 ``bundle``：插件目录内**子目录**里的 ``.html`` 入口。

    非法抛 ``AppError(PLUGIN_C6_BUNDLE_INVALID, 400)``；``pages.py`` 会把错误
    转成 ``PLUGIN_PAGE_INVALID``（页面声明非法 → 插件加载失败，不半成品上线）。

    **不接受根目录入口**（``index.html``）：token 的作用域是「bundle 所在目录」，
    根目录入口会让 token 前缀为空、等于授权整个插件目录（含 ``data/`` 风险面）。
    要求像 ``ui/index.html`` 这样放在子目录里，token 只授权该子目录。
    """
    text = _normalize_path(raw, what="bundle ")
    if "/" not in text:
        _bundle_fail(
            "入口 bundle 必须位于插件子目录内（例如 ui/index.html）；"
            "根目录入口会让资源 token 覆盖整个插件目录，v1 不支持"
        )
    suffix = "." + text.rsplit("/", 1)[-1].rsplit(".", 1)[-1].lower() if "." in text.rsplit("/", 1)[-1] else ""
    if suffix not in ENTRY_SUFFIXES:
        _bundle_fail("入口 bundle 必须是 .html 文件（子资源再按 MIME 白名单）")
    return text


def normalize_static_path(raw: Any) -> Optional[str]:
    """校验静态资源请求路径；非法返回 ``None``（端点按 404 处理，不暴露原因）。"""
    try:
        return _normalize_path(raw, what="资源路径")
    except AppError:
        return None


def mime_type_for(rel_path: str) -> Optional[str]:
    """按扩展名取 MIME；不在白名单（含无扩展名）返回 ``None`` → 端点 404。"""
    suffix = Path(rel_path).suffix.lower()
    return MIME_TYPES.get(suffix)


def bundle_prefix(bundle: str) -> str:
    """bundle 所在子目录前缀（``ui/index.html`` → ``ui``）；入口在根目录时抛错。

    token 只授权该前缀下的文件：bundle 在 ``ui/`` 时不能拿它去读插件根部的
    ``main.py``（MIME 也不允许）、``data/`` 或别的目录。
    """
    if "/" not in bundle:
        _bundle_fail("bundle 必须在插件子目录内，不能是根目录文件")
    return bundle.rsplit("/", 1)[0]


def _b64encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64decode(text: str) -> Optional[bytes]:
    """严格 base64url 解码：拒绝填充/非规范字符/非规范编码（防止多表示绕过）。"""
    if not text or not _B64_RE.match(text):
        return None
    try:
        padded = text + "=" * (-len(text) % 4)
        raw = base64.b64decode(padded, altchars=b"-_", validate=True)
    except (ValueError, TypeError):
        return None
    # 只接受规范编码：同一个字节串只有一种 base64url 写法。
    if _b64encode(raw) != text:
        return None
    return raw


def _sign_payload(payload: dict) -> str:
    """内部：把 payload 序列化 + HMAC 签名成 ``<b64(body)>.<b64(sig)>``。"""
    body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    signature = hmac.new(_SECRET, body, hashlib.sha256).digest()
    return f"{_b64encode(body)}.{_b64encode(signature)}"


def _decode_signed_payload(token: Any) -> dict:
    """内部：严格校验 token 格式/签名/版本，返回 payload；任何失败 403。

    只证明「本进程签发过、没被篡改」；绑定关系（插件/路径/kind/过期）由调用方
    各自校验（静态 token 与 RPC token 的约束不同）。
    """
    if not isinstance(token, str) or not token or len(token) > MAX_TOKEN_LENGTH:
        _token_fail()
    parts = token.split(".")
    if len(parts) != 2:
        _token_fail()
    body = _b64decode(parts[0])
    signature = _b64decode(parts[1])
    if body is None or signature is None:
        _token_fail()
    expected = hmac.new(_SECRET, body, hashlib.sha256).digest()
    if not hmac.compare_digest(signature, expected):
        _token_fail()
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        _token_fail()
    if not isinstance(payload, dict) or payload.get("v") != _TOKEN_VERSION:
        _token_fail()
    return payload


def _check_expiry(payload: dict, *, ttl_cap: int, now: Optional[float]) -> None:
    """内部：校验 ``e`` 字段（整数、未过期、不超过 ttl_cap+60 的宽限）。"""
    expires_at = payload.get("e")
    if not isinstance(expires_at, int) or isinstance(expires_at, bool):
        _token_fail()
    current = int(time.time() if now is None else now)
    if expires_at <= current:
        _token_fail()
    # 签名已经防伪造；这条兜住「实现写错签了长生 token」的回归。
    if expires_at > current + ttl_cap + 60:
        _token_fail()


def ensure_page_name(page: Any) -> str:
    """页面名白名单（与 ``pages.PAGE_NAME_RE`` 一致）；不合法抛 token 403。"""
    text = str(page or "")
    if not _PAGE_NAME_RE.match(text):
        _token_fail("C6 页面名不合法")
    return text


def new_rpc_sid() -> str:
    """生成一个新的 RPC 会话 id（每个页面视图一个；刷新 token 时复用）。"""
    return secrets.token_urlsafe(16)


def is_valid_rpc_sid(sid: Any) -> bool:
    """RPC sid 是否合法（index 端点判断「复用旧 sid」还是「生成新 sid」）。"""
    return isinstance(sid, str) and bool(_SID_RE.match(sid))


def ensure_rpc_sid(sid: Any) -> str:
    if not is_valid_rpc_sid(sid):
        _token_fail("C6 会话 id 不合法")
    return sid  # type: ignore[return-value]


def issue_token(
    plugin_id: Any,
    bundle: Any,
    *,
    ttl: int = DEFAULT_TOKEN_TTL_SECONDS,
    now: Optional[float] = None,
) -> tuple[str, int]:
    """签发一个短期只读静态资源 token，返回 ``(token, expires_at)``。

    payload：``{"v":1, "k":"static", "p":plugin_id, "d":bundle 目录前缀, "e":exp}``。
    ``ttl`` 夹到 ``[1, MAX_TOKEN_TTL_SECONDS]``——即使调用方写错，也不会签发
    长寿命 token。
    """
    pid = ensure_plugin_id(plugin_id)
    bundle_path = normalize_bundle_path(bundle)
    try:
        ttl_value = int(ttl)
    except (TypeError, ValueError):
        ttl_value = DEFAULT_TOKEN_TTL_SECONDS
    ttl_value = max(1, min(ttl_value, MAX_TOKEN_TTL_SECONDS))
    current = int(time.time() if now is None else now)
    expires_at = current + ttl_value
    payload = {
        "v": _TOKEN_VERSION,
        "k": _TOKEN_KIND_STATIC,
        "p": pid,
        "d": bundle_prefix(bundle_path),
        "e": expires_at,
    }
    return _sign_payload(payload), expires_at


def verify_token(
    token: Any,
    plugin_id: Any,
    rel_path: Any,
    *,
    now: Optional[float] = None,
) -> dict:
    """校验静态资源 token；通过返回 payload，任何失败都抛 403。

    失败条件（全部 403，不区分细节，避免给探测者枚举信息）：
    格式错误 / 签名不匹配（篡改）/ 过期 / 跨插件 / 跨路径前缀 / 版本或 kind 不对。

    P3-1：本函数**自己**先对 ``rel_path`` 做与端点相同的路径规范化（拒绝
    ``data./../config.json`` 这类「前缀对但含别名/穿越」的路径）。安全不能依赖
    「调用方先 normalize 了」——未来新增调用点（SDK v2 / Range 下载）也不会踩坑。
    """
    pid = ensure_plugin_id(plugin_id)
    rel = normalize_static_path(rel_path)
    if rel is None:
        _token_fail()
    payload = _decode_signed_payload(token)
    # RPC token 不能拿来当静态资源 token（kind 严格区分）
    if payload.get("k") != _TOKEN_KIND_STATIC:
        _token_fail()
    if payload.get("p") != pid:
        _token_fail()
    prefix = payload.get("d")
    if not isinstance(prefix, str) or not prefix:
        # 合法 token 的 d 一定是非空子目录（issue_token 不接受根目录 bundle）；
        # 空前缀会授权整个插件目录，旧/伪造 token 一律拒绝。
        _token_fail()
    try:
        if _normalize_path(prefix, what="token 路径前缀") != prefix:
            _token_fail()
    except AppError:
        _token_fail()
    _check_expiry(payload, ttl_cap=MAX_TOKEN_TTL_SECONDS, now=now)
    if not rel.startswith(prefix + "/"):
        _token_fail()
    return payload


def issue_rpc_token(
    plugin_id: Any,
    page: Any,
    sid: Any,
    bundle: Any,
    *,
    user_key: Optional[str],
    session_hash: Any,
    ttl: int = RPC_TOKEN_TTL_SECONDS,
    now: Optional[float] = None,
) -> tuple[str, int]:
    """签发 RPC token，返回 ``(token, expires_at)``。

    payload：``{"v":1, "k":"rpc", "p":plugin_id, "g":page, "s":sid,
    "u":user_key/空串, "h":session_hash, "d":bundle 目录前缀, "e":exp}``。

    - **绑定 plugin + page + sid + bundle 前缀**：同一个 iframe 视图（sid）的 token
      不能被挪到别的插件/页面/目录；
    - **绑定本地登录会话 + 进程账号**（P1-3）：``h`` 是会话 token 的 sha256、
      ``u`` 是签发时的账号 key；RPC 端点在执行 handler 前会重新确认会话仍存在、
      账号一致，登出/换账号立即 403；
    - TTL 夹到 ``[1, RPC_TOKEN_TTL_SECONDS]``（硬上限 300s）；
    - 这个 token 只经 postMessage 注入 SDK，不写 iframe URL、不写日志；
    - 与静态资源 token 是不同 kind，互相不能串用。
    """
    pid = ensure_plugin_id(plugin_id)
    page_name = ensure_page_name(page)
    sid_value = ensure_rpc_sid(sid)
    bundle_path = normalize_bundle_path(bundle)
    user_value = "" if user_key is None else str(user_key)
    if user_value and not _USER_KEY_RE.match(user_value):
        _token_fail("C6 账号标识不合法")
    if not isinstance(session_hash, str) or not _SESSION_HASH_RE.match(session_hash):
        _token_fail("C6 会话标识不合法")
    try:
        ttl_value = int(ttl)
    except (TypeError, ValueError):
        ttl_value = RPC_TOKEN_TTL_SECONDS
    ttl_value = max(1, min(ttl_value, RPC_TOKEN_TTL_SECONDS))
    current = int(time.time() if now is None else now)
    expires_at = current + ttl_value
    payload = {
        "v": _TOKEN_VERSION,
        "k": _TOKEN_KIND_RPC,
        "p": pid,
        "g": page_name,
        "s": sid_value,
        "u": user_value,
        "h": session_hash,
        "d": bundle_prefix(bundle_path),
        "e": expires_at,
    }
    return _sign_payload(payload), expires_at


def verify_rpc_token(token: Any, *, now: Optional[float] = None) -> dict:
    """校验 RPC token；通过返回 payload，任何失败抛 403。

    失败条件：格式/签名/版本/kind 不对、绑定字段畸形（page/sid/bundle/user/session）、
    过期、exp 超出硬上限。
    **不校验会话当前是否有效、插件是否加载**——分别由 RPC 端点查会话表 /
    registry 当前快照完成。
    """
    payload = _decode_signed_payload(token)
    if payload.get("k") != _TOKEN_KIND_RPC:
        _token_fail()
    ensure_plugin_id(payload.get("p"))
    ensure_page_name(payload.get("g"))
    ensure_rpc_sid(payload.get("s"))
    user_value = payload.get("u")
    if not isinstance(user_value, str) or (user_value and not _USER_KEY_RE.match(user_value)):
        _token_fail("C6 账号标识不合法")
    session_hash = payload.get("h")
    if not isinstance(session_hash, str) or not _SESSION_HASH_RE.match(session_hash):
        _token_fail("C6 会话标识不合法")
    prefix = payload.get("d")
    if not isinstance(prefix, str) or not prefix:
        _token_fail()
    try:
        if _normalize_path(prefix, what="token bundle 前缀") != prefix:
            _token_fail()
    except AppError:
        _token_fail()
    _check_expiry(payload, ttl_cap=RPC_TOKEN_TTL_SECONDS, now=now)
    return payload


# ---- RPC 限流 / sid 归属 / 未认证失败计数（进程内滑动窗口）----

_RPC_RATE_LOCK = threading.Lock()
#: key = (plugin_id, sid) → 时间窗内的调用时刻（monotonic 秒）。
_RPC_RATE: dict[tuple[str, str], list[float]] = {}
#: sid → (session_hash, 过期 monotonic)：index 签发时登记，刷新只有在同一会话下
#: 才能复用旧 sid（防止客户端随便换 sid 重置限流桶）。
_RPC_SID_OWNERS: dict[str, tuple[str, float]] = {}
#: 未认证失败计数：key = 来源 IP（或 TestClient host）→ 失败时刻。
_RPC_FAILURES: dict[str, list[float]] = {}
#: 限流表 key 上限：sid 每次重新打开页面会换，进程长时间运行要防止无界增长。
_MAX_RATE_KEYS = 2048


def reset_rpc_rate_limits() -> None:
    """清空 RPC 限流/sid 归属/失败计数表（测试用；生产不需要）。"""
    with _RPC_RATE_LOCK:
        _RPC_RATE.clear()
        _RPC_SID_OWNERS.clear()
        _RPC_FAILURES.clear()


def register_rpc_sid(sid: Any, session_hash: Any, *, now: Optional[float] = None) -> str:
    """登记 sid 的服务端归属（同一会话可复用；跨会话不能复用）。"""
    sid_value = ensure_rpc_sid(sid)
    if not isinstance(session_hash, str) or not _SESSION_HASH_RE.match(session_hash):
        _token_fail("C6 会话标识不合法")
    current = time.monotonic() if now is None else float(now)
    with _RPC_RATE_LOCK:
        if len(_RPC_SID_OWNERS) > _MAX_SID_OWNERS:
            for stale_key in [
                item
                for item, (_, expires_at) in _RPC_SID_OWNERS.items()
                if expires_at <= current
            ]:
                _RPC_SID_OWNERS.pop(stale_key, None)
        _RPC_SID_OWNERS[sid_value] = (
            session_hash,
            current + RPC_TOKEN_TTL_SECONDS + 60,
        )
    return sid_value


def rpc_sid_owned_by(sid: Any, session_hash: Any, *, now: Optional[float] = None) -> bool:
    """sid 是否由**这个会话**登记过（刷新 token 时复用旧 sid 的前提）。"""
    if not is_valid_rpc_sid(sid) or not isinstance(session_hash, str):
        return False
    current = time.monotonic() if now is None else float(now)
    with _RPC_RATE_LOCK:
        record = _RPC_SID_OWNERS.get(str(sid))
        if record is None:
            return False
        owner, expires_at = record
        if expires_at <= current:
            _RPC_SID_OWNERS.pop(str(sid), None)
            return False
        return hmac.compare_digest(owner, session_hash)


def rpc_failure_allowed(client_key: Any, *, now: Optional[float] = None) -> bool:
    """未认证/坏请求按来源计数：窗口内超过上限返回 ``False``（端点回 429）。

    只计数"token 校验通过之前"的失败（坏 body / 坏 token），用来防探测和日志刷屏；
    正常请求不占这个桶。
    """
    key = str(client_key or "")[:128] or "unknown"
    current = time.monotonic() if now is None else float(now)
    with _RPC_RATE_LOCK:
        stamps = [
            stamp
            for stamp in _RPC_FAILURES.get(key, ())
            if current - stamp < RPC_RATE_WINDOW_SECONDS
        ]
        if len(stamps) >= RPC_FAILURE_LIMIT_PER_MINUTE:
            _RPC_FAILURES[key] = stamps
            return False
        stamps.append(current)
        _RPC_FAILURES[key] = stamps
        if len(_RPC_FAILURES) > _MAX_RATE_KEYS:
            for stale_key in [
                item
                for item, bucket in _RPC_FAILURES.items()
                if not bucket or current - bucket[-1] >= RPC_RATE_WINDOW_SECONDS
            ]:
                _RPC_FAILURES.pop(stale_key, None)
        return True


def rpc_rate_allow(
    plugin_id: Any, sid: Any, *, now: Optional[float] = None
) -> bool:
    """RPC 限流：每「插件 + sid」每 60s 最多 30 次；超限返回 ``False``。

    在 token 校验通过后**立刻**调用（早于插件门/registry 扫描/路由匹配），所以
    坏 route / 跨插件探测也计入配额。``now`` 只给测试注入；时间窗是滑动的。
    """
    pid = ensure_plugin_id(plugin_id)
    sid_value = ensure_rpc_sid(sid)
    current = time.monotonic() if now is None else float(now)
    key = (pid, sid_value)
    with _RPC_RATE_LOCK:
        stamps = [
            stamp
            for stamp in _RPC_RATE.get(key, ())
            if current - stamp < RPC_RATE_WINDOW_SECONDS
        ]
        if len(stamps) >= RPC_RATE_LIMIT_PER_MINUTE:
            _RPC_RATE[key] = stamps
            return False
        stamps.append(current)
        _RPC_RATE[key] = stamps
        if len(_RPC_RATE) > _MAX_RATE_KEYS:
            # 顺带清掉时间窗内已经没有记录的 key（sid 轮换后旧桶不再需要）。
            for stale_key in [
                item
                for item, bucket in _RPC_RATE.items()
                if not bucket or current - bucket[-1] >= RPC_RATE_WINDOW_SECONDS
            ]:
                _RPC_RATE.pop(stale_key, None)
        return True


def build_static_url(plugin_id: str, token: str, rel_path: str) -> str:
    """拼静态资源 URL：**token 在路径段**（相对子资源会继承路径前缀）。"""
    from urllib.parse import quote

    safe_plugin = quote(ensure_plugin_id(plugin_id), safe="")
    return (
        f"/api/v1/plugins-ui/c6/{safe_plugin}/"
        f"{quote(token, safe='-_')}/{quote(rel_path, safe='/')}"
    )


def resolve_static_file(plugin_id: Any, rel_path: Any) -> Optional[Path]:
    """把相对路径解析为插件目录内的真实文件；任何不安全/不存在返回 ``None``。

    安全检查顺序：路径语法 → MIME 白名单 → 逐段拒绝符号链接 → ``resolve()``
    后必须仍在插件目录内 → **对真实相对路径再判一次黑名单**（尾点别名/junction/
    短名最终都会落到真实路径上）→ 必须是普通文件。调用方按 404 处理 ``None``。
    """
    try:
        pid = ensure_plugin_id(plugin_id)
    except AppError:
        return None
    path_text = normalize_static_path(rel_path)
    if path_text is None or mime_type_for(path_text) is None:
        return None

    # 延迟导入：external 依赖 core.config，c6 被 pages/api/registry 使用，避免环。
    from .external import plugin_dir

    root = Path(plugin_dir(pid))
    try:
        # 插件根目录本身若是符号链接（手工放置/异常安装），直接拒绝：否则下面的
        # relative_to 只保证「在 resolve 后的根里」，实际可能落在 plugins/ 之外。
        if root.is_symlink():
            return None
        root_resolved = root.resolve(strict=True)
    except OSError:
        return None
    if not root_resolved.is_dir():
        return None

    current = root
    for segment in path_text.split("/"):
        current = current / segment
        try:
            if current.is_symlink():
                return None
        except OSError:
            return None
    try:
        resolved = current.resolve(strict=True)
    except OSError:
        return None
    try:
        real_rel = resolved.relative_to(root_resolved)
    except ValueError:
        return None
    # P2-1：黑名单必须作用在**真实路径**上。否则 Windows 上 ``data.`` 会被
    # Win32 解析成 ``data``，只匹配请求字符串的黑名单就被绕过。
    if deny_real_relative(real_rel):
        return None
    try:
        if not resolved.is_file():
            return None
    except OSError:
        return None
    return resolved


#: C6 SDK（v2）：由 ``GET /api/v1/plugins-ui/c6/sdk.js`` 原样下发（无构建、无依赖）。
#:
#: 设计约束（与 ``docs/plugin-c6-sdk.md`` 对齐）：
#: - 只暴露 ``window.zhishi``（``call/refreshToken/toast/openRoute/context``）；
#:   RPC token 放在闭包里、不挂到 ``window.zhishi``，但**postMessage 不是保密通道**：
#:   iframe 文档内任意脚本都能监听 ``message`` 拿到宿主注入的 token。威胁模型按
#:   "插件自己能拿到 token" 审核（token 只授权该插件自己的接口，且绑定会话/账号）；
#: - RPC token 只从宿主 ``postMessage(c6.init)`` 拿（宿主只在**预期的首次 load**
#:   注入一次）；过期/失效时向 parent 发 ``c6.token {nonce}`` 请求，宿主重新 index
#:   后回 ``c6.token {token, nonce}`` 并**轮换 nonce**，SDK 自动重试一次；
#: - 所有出站 postMessage 都带 ``type``；入站只认 ``event.source === parent``
#:   且只处理 ``c6.init`` / ``c6.token`` 两种类型，未知消息直接忽略；
#: - ``fetch`` 用 ``Content-Type: text/plain``（简单请求，**不触发 CORS 预检**；
#:   服务进程的全局 CORS 白名单不放行 ``null``，预检会 400）。RPC 端点以
#:   ``Access-Control-Allow-Origin: null`` 响应 opaque origin；这个头在 token 泄漏
#:   时会把"可读响应"放大到任意 opaque origin，属已知取舍（见文档 §10）。
SDK_JS = r"""/* 知拾 C6 SDK v2（无构建、无依赖；由 GET /api/v1/plugins-ui/c6/sdk.js 下发）。
 *
 * 用法：<script src="/api/v1/plugins-ui/c6/sdk.js"></script>
 *   zhishi.call("/score").then(function (data) { ... })
 *   zhishi.call("/score", { method: "POST", body: { score: 128 } })
 *   zhishi.toast("新纪录！")
 *   zhishi.openRoute("/plugins/my-plugin/page/home")
 *
 * 安全：RPC token 只由宿主通过 postMessage(c6.init) 注入（宿主只在预期的首次
 * iframe load 注入一次，刷新要一次性 nonce），不写 URL、不写日志，也不暴露到
 * window.zhishi 上；但 postMessage 不是保密通道——本 iframe 文档内的脚本能监听
 * message 拿到它，威胁模型按"插件自己能拿到 token"审核。所有出站消息都带 type，
 * 入站只认 parent。
 */
(function () {
  "use strict";

  var SDK_VERSION = "2";
  var API_VERSION = "1";
  var RPC_PATH = "/api/v1/plugins-ui/c6/rpc";
  var MAX_TOKEN_CHARS = 1024;
  var MAX_NONCE_CHARS = 128;
  var MAX_ROUTE_CHARS = 256;
  var MAX_TOAST_CHARS = 200;
  var MAX_OPEN_ROUTE_CHARS = 300;
  var INIT_TIMEOUT_MS = 8000;
  var TOKEN_TIMEOUT_MS = 5000;

  if (window.zhishi && window.zhishi.__c6sdk === 1) return;

  var state = {
    token: "",
    nonce: "",
    context: {},
    theme: { mode: "light" },
    initialized: false
  };
  var initWaiters = [];
  var tokenWaiters = [];
  var refreshPromise = null;
  var resizeAttached = false;

  function isObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  function copyInto(target, source) {
    if (!isObject(source)) return target;
    for (var key in source) {
      if (Object.prototype.hasOwnProperty.call(source, key)) target[key] = source[key];
    }
    return target;
  }

  function sanitizeText(value) {
    return String(value)
      .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
      .replace(/[\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/g, "")
      .replace(/[\uD800-\uDFFF]/g, "")
      .trim();
  }

  function post(type, payload) {
    var message = copyInto({ type: type }, payload);
    try {
      window.parent.postMessage(message, "*");
    } catch (err) {
      /* 宿主窗口不可用：忽略（比如 iframe 已被移除） */
    }
  }

  function makeError(message, code, status) {
    var error = new Error(typeof message === "string" && message ? message : "C6 调用失败");
    if (code) error.code = code;
    if (typeof status === "number") error.status = status;
    return error;
  }

  function isValidNonce(value) {
    return typeof value === "string" && value.length > 0 && value.length <= MAX_NONCE_CHARS;
  }

  /* ---- 握手：宿主 c6.init 注入 RPC token / 一次性 nonce / context / theme ---- */

  function settleInit(payload) {
    var token = typeof payload.token === "string" ? payload.token : "";
    state.token = token.length > 0 && token.length <= MAX_TOKEN_CHARS ? token : "";
    state.nonce = isValidNonce(payload.nonce) ? payload.nonce : "";
    state.context = isObject(payload.context) ? copyInto({}, payload.context) : {};
    state.theme = isObject(payload.theme) ? copyInto({}, payload.theme) : { mode: "light" };
    state.initialized = true;
    var waiters = initWaiters;
    initWaiters = [];
    for (var i = 0; i < waiters.length; i++) {
      clearTimeout(waiters[i].timer);
      waiters[i].resolve();
    }
  }

  function settleToken(token, error) {
    if (typeof token === "string" && token.length > 0 && token.length <= MAX_TOKEN_CHARS) {
      state.token = token;
    } else {
      token = "";
    }
    var waiters = tokenWaiters;
    tokenWaiters = [];
    for (var i = 0; i < waiters.length; i++) {
      clearTimeout(waiters[i].timer);
      if (token) waiters[i].resolve(token);
      else waiters[i].reject(makeError(error || "宿主没有返回新的 C6 调用令牌", "C6_TOKEN_REFRESH_FAILED"));
    }
  }

  function reportHeight(height) {
    var value = typeof height === "number" ? height : null;
    if (value === null) {
      try {
        value = document.documentElement ? document.documentElement.scrollHeight : 0;
      } catch (err) {
        value = 0;
      }
    }
    value = Math.round(Number(value));
    if (!isFinite(value) || value <= 0) return;
    post("c6.resize", { height: value });
  }

  function reportReady() {
    var height = 0;
    try {
      height = document.documentElement ? document.documentElement.scrollHeight : 0;
    } catch (err) {
      height = 0;
    }
    height = Math.round(Number(height));
    var payload = {};
    if (isValidNonce(state.nonce)) payload.nonce = state.nonce;
    if (isFinite(height) && height > 0) payload.height = height;
    post("c6.ready", payload);
    if (!resizeAttached) {
      resizeAttached = true;
      try {
        window.addEventListener("resize", function () {
          reportHeight();
        });
      } catch (err) {
        /* ignore */
      }
    }
  }

  function onMessage(event) {
    /* opaque origin 下 event.origin 是 "null"，只能靠 source 判断来源。 */
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!isObject(data) || typeof data.type !== "string") return;
    if (data.type === "c6.init") {
      settleInit(data);
      reportReady();
      return;
    }
    if (data.type === "c6.token") {
      /* 宿主每次刷新都轮换 nonce：先更新（失败响应也会带新 nonce，方便下次重试） */
      if (isValidNonce(data.nonce)) state.nonce = data.nonce;
      var error = typeof data.error === "string" ? sanitizeText(data.error) : "";
      settleToken(data.token, error);
      return;
    }
    /* 未知消息类型：忽略（协议外的扩展不能影响 SDK） */
  }

  /* ---- RPC ---- */

  function whenReady() {
    if (state.initialized) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var waiter = { resolve: resolve, reject: reject, timer: null };
      waiter.timer = setTimeout(function () {
        var index = initWaiters.indexOf(waiter);
        if (index >= 0) initWaiters.splice(index, 1);
        reject(makeError("C6 宿主未完成初始化（没有收到 c6.init）", "C6_NOT_INITIALIZED"));
      }, INIT_TIMEOUT_MS);
      initWaiters.push(waiter);
    });
  }

  function refreshToken() {
    if (refreshPromise) return refreshPromise;
    var promise = new Promise(function (resolve, reject) {
      var waiter = { resolve: resolve, reject: reject, timer: null };
      waiter.timer = setTimeout(function () {
        var index = tokenWaiters.indexOf(waiter);
        if (index >= 0) tokenWaiters.splice(index, 1);
        reject(makeError("获取新的 C6 调用令牌超时", "C6_TOKEN_REFRESH_TIMEOUT"));
      }, TOKEN_TIMEOUT_MS);
      tokenWaiters.push(waiter);
      post("c6.token", { nonce: isValidNonce(state.nonce) ? state.nonce : "" });
    });
    refreshPromise = promise;
    var clear = function () {
      if (refreshPromise === promise) refreshPromise = null;
    };
    promise.then(clear, clear);
    return promise;
  }

  function ensureToken() {
    return whenReady().then(function () {
      return state.token ? state.token : refreshToken();
    });
  }

  function rpcRequest(text) {
    return fetch(RPC_PATH, {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: text
    }).then(function (response) {
      return response.json().then(
        function (data) {
          return { status: response.status, data: data };
        },
        function () {
          return { status: response.status, data: null };
        }
      );
    });
  }

  function call(route, options) {
    if (
      typeof route !== "string" ||
      route.length === 0 ||
      route.length > MAX_ROUTE_CHARS ||
      route.charAt(0) !== "/" ||
      route.indexOf("?") >= 0 ||
      route.indexOf("#") >= 0
    ) {
      return Promise.reject(
        makeError("zhishi.call 的 route 必须是插件内相对路径（以 / 开头）", "C6_BAD_ROUTE")
      );
    }
    var opts = isObject(options) ? options : {};
    var method = typeof opts.method === "string" ? opts.method.toUpperCase() : "GET";
    if (["GET", "POST", "PUT", "DELETE"].indexOf(method) < 0) {
      return Promise.reject(makeError("zhishi.call 不支持的方法：" + method, "C6_BAD_METHOD"));
    }
    var body = opts.body;
    if (method === "GET") {
      body = undefined;
    } else if (body === undefined || body === null) {
      body = {};
    } else if (!isObject(body)) {
      return Promise.reject(makeError("zhishi.call 的 body 必须是普通对象", "C6_BAD_BODY"));
    }
    try {
      JSON.stringify({ route: route, method: method, body: body });
    } catch (err) {
      return Promise.reject(makeError("zhishi.call 的 body 不可序列化", "C6_BAD_BODY"));
    }

    function attempt(token, retried) {
      var text;
      try {
        text = JSON.stringify({ token: token, route: route, method: method, body: body });
      } catch (err) {
        return Promise.reject(makeError("zhishi.call 的 body 不可序列化", "C6_BAD_BODY"));
      }
      return rpcRequest(text).then(function (out) {
        var status = out.status;
        var data = out.data;
        if ((status === 401 || status === 403) && retried === 0) {
          /* token 过期/被轮换：向宿主请求一次新 token，然后只重试一次。 */
          return refreshToken().then(function (fresh) {
            return attempt(fresh, 1);
          });
        }
        if (!isObject(data)) {
          throw makeError("C6 宿主返回了无效响应（HTTP " + status + "）", "C6_BAD_RESPONSE", status);
        }
        if (data.ok !== true) {
          throw makeError(data.error, data.code, status);
        }
        return data.data;
      });
    }

    return ensureToken().then(function (token) {
      return attempt(token, 0);
    });
  }

  /* ---- 宿主能力 ---- */

  function toast(message) {
    if (typeof message !== "string" && typeof message !== "number") return;
    var text = sanitizeText(message).slice(0, MAX_TOAST_CHARS);
    if (!text) return;
    post("c6.toast", { message: text });
  }

  function normalizeOpenRoute(path) {
    if (typeof path !== "string") return "";
    var value = sanitizeText(path);
    if (value.length === 0 || value.length > MAX_OPEN_ROUTE_CHARS) return "";
    var base;
    try {
      base = window.location.protocol + "//" + window.location.host;
    } catch (err) {
      return "";
    }
    var url;
    try {
      /* URL 解析器会归一化 %2e/%2e%2e 等点段；用规范化后的 pathname 校验。 */
      url = new URL(value, base);
    } catch (err) {
      return "";
    }
    if (url.origin !== base) return "";
    if (url.search || url.hash) return "";
    var pathname = url.pathname;
    if (pathname.slice(0, 9) !== "/plugins/") return "";
    if (pathname.indexOf("..") >= 0) return "";
    if (/%2e|%2f|%5c/i.test(pathname)) return "";
    return pathname;
  }

  function openRoute(path) {
    var normalized = normalizeOpenRoute(path);
    if (!normalized) return;
    post("c6.openRoute", { path: normalized });
  }

  function resize(height) {
    reportHeight(height);
  }

  var api = {
    __c6sdk: 1,
    sdkVersion: SDK_VERSION,
    apiVersion: API_VERSION,
    call: call,
    refreshToken: refreshToken,
    toast: toast,
    openRoute: openRoute,
    resize: resize
  };
  if (Object.defineProperty) {
    try {
      Object.defineProperty(api, "context", {
        get: function () {
          return copyInto({}, state.context);
        },
        enumerable: true
      });
      Object.defineProperty(api, "theme", {
        get: function () {
          return copyInto({}, state.theme);
        },
        enumerable: true
      });
    } catch (err) {
      /* 老环境没有 Object.defineProperty on plain object（不会发生）：忽略 */
    }
  }
  window.zhishi = api;
  window.addEventListener("message", onMessage);
})();
"""
