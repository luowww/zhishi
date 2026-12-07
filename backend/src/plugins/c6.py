"""C6 插件自带前端包：bundle 路径解析 + 短期 HMAC 资源 token。

C6 让插件在 **sandbox iframe**（``sandbox="allow-scripts"``，不加
``allow-same-origin``）里跑自己的 HTML/JS/CSS。iframe 是 opaque origin：
拿不到宿主的 cookie/localStorage，也不能用普通 ``fetch`` 访问宿主接口。
所以静态资源不用会话鉴权，而用**短期、只读、绑定插件**的 HMAC token：

- ``POST /api/v1/plugins-ui/c6/{plugin_id}/index?page=...``（正常会话鉴权）
  校验「插件已加载 + 有 ``ui_c6`` 权限 + 内置/verified/official + 页面真实
  声明了 C6 bundle + bundle 文件存在」后签发 token；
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
6. v1 不提供宿主 API / 用户身份 / cookie：iframe 内拿到的只有静态文件。

密钥是**进程级随机**（``secrets.token_bytes``）：**服务进程重启**后旧 token 全部
失效；``plugin_registry.reload()`` **不会**轮换密钥（避免正在显示的 iframe 子资源
突然 403），插件停用/卸载靠 ``c6_static_allowed`` 立即 403。token 也不绑定会话：
登出后 token 在其 TTL 内仍可读该插件 bundle（只读、短期，属已知残余风险）。
短期只读 token 不需要持久化密钥；不落盘的另一个好处是不存在「配置泄露即伪造」。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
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


def issue_token(
    plugin_id: Any,
    bundle: Any,
    *,
    ttl: int = DEFAULT_TOKEN_TTL_SECONDS,
    now: Optional[float] = None,
) -> tuple[str, int]:
    """签发一个短期只读资源 token，返回 ``(token, expires_at)``。

    payload：``{"v":1, "p":plugin_id, "d":bundle 目录前缀, "e":exp}``。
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
        "p": pid,
        "d": bundle_prefix(bundle_path),
        "e": expires_at,
    }
    body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    signature = hmac.new(_SECRET, body, hashlib.sha256).digest()
    return f"{_b64encode(body)}.{_b64encode(signature)}", expires_at


def verify_token(
    token: Any,
    plugin_id: Any,
    rel_path: Any,
    *,
    now: Optional[float] = None,
) -> dict:
    """校验静态资源 token；通过返回 payload，任何失败都抛 403。

    失败条件（全部 403，不区分细节，避免给探测者枚举信息）：
    格式错误 / 签名不匹配（篡改）/ 过期 / 跨插件 / 跨路径前缀 / 版本不对。

    P3-1：本函数**自己**先对 ``rel_path`` 做与端点相同的路径规范化（拒绝
    ``data./../config.json`` 这类「前缀对但含别名/穿越」的路径）。安全不能依赖
    「调用方先 normalize 了」——未来新增调用点（SDK v2 / Range 下载）也不会踩坑。
    """
    pid = ensure_plugin_id(plugin_id)
    rel = normalize_static_path(rel_path)
    if rel is None:
        _token_fail()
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
    expires_at = payload.get("e")
    if not isinstance(expires_at, int) or isinstance(expires_at, bool):
        _token_fail()
    current = int(time.time() if now is None else now)
    if expires_at <= current:
        _token_fail()
    # 签名已经防伪造；这条兜住「实现写错签了长生 token」的回归。
    if expires_at > current + MAX_TOKEN_TTL_SECONDS + 60:
        _token_fail()
    if not rel.startswith(prefix + "/"):
        _token_fail()
    return payload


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
