"""登录 / 注册人机验证（本地图形验证码）。

- 图片由服务端生成（PNG，不依赖外部服务），答案不下发；
- 一次一验：校验后立即作废（无论对错），防重放；
- 5 分钟过期；内存上限防止无限增长；
- 校验成功注册后签发一次性 `login_ticket`：注册页自动登录时免去再输一次图形码，
  仍能证明「刚通过人机校验的是同一个人」。
"""

from __future__ import annotations

import base64
import hmac
import io
import secrets
import threading
import time
from typing import Any

CAPTCHA_TTL = 300
TICKET_TTL = 120
MAX_CHALLENGES = 2000
MAX_TICKETS = 500
_CODE_LENGTH = 4
#: 去掉 0/O/1/I/L 等易混淆字符
_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"

_LOCK = threading.Lock()
_CHALLENGES: dict[str, dict[str, Any]] = {}
_TICKETS: dict[str, dict[str, Any]] = {}


def _cleanup_locked(now: float) -> None:
    for store, limit in ((_CHALLENGES, MAX_CHALLENGES), (_TICKETS, MAX_TICKETS)):
        if len(store) <= limit:
            continue
        expired = [key for key, item in store.items() if float(item.get("expires") or 0) <= now]
        for key in expired[: max(1, len(store) - limit)]:
            store.pop(key, None)


def _normalize(value: Any) -> str:
    return "".join(str(value or "").split()).upper()


def _generate_code() -> str:
    return "".join(secrets.choice(_ALPHABET) for _ in range(_CODE_LENGTH))


def _render_png(code: str) -> str:
    """生成带干扰的 PNG data URL；Pillow 不可用时退化为 SVG。"""
    try:
        from PIL import Image, ImageDraw, ImageFont  # type: ignore

        width, height = 132, 44
        image = Image.new("RGB", (width, height), (249, 247, 243))
        draw = ImageDraw.Draw(image)
        # 干扰线
        for _ in range(6):
            color = (150 + secrets.randbelow(70), 160 + secrets.randbelow(60), 150 + secrets.randbelow(70))
            draw.line(
                [
                    (secrets.randbelow(width), secrets.randbelow(height)),
                    (secrets.randbelow(width), secrets.randbelow(height)),
                ],
                fill=color,
                width=1 + secrets.randbelow(2),
            )
        # 噪点
        for _ in range(90):
            x, y = secrets.randbelow(width), secrets.randbelow(height)
            draw.point((x, y), fill=(140 + secrets.randbelow(80), 140 + secrets.randbelow(80), 140 + secrets.randbelow(80)))
        font = None
        for candidate in (
            "C:/Windows/Fonts/arialbd.ttf",
            "C:/Windows/Fonts/arial.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        ):
            try:
                font = ImageFont.truetype(candidate, 28)
                break
            except Exception:  # noqa: BLE001
                continue
        if font is None:
            try:
                font = ImageFont.load_default(size=26)
            except TypeError:
                font = ImageFont.load_default()
        step = (width - 20) // max(1, len(code))
        for index, char in enumerate(code):
            x = 12 + index * step + secrets.randbelow(5)
            y = 4 + secrets.randbelow(8)
            color = (30 + secrets.randbelow(60), 60 + secrets.randbelow(60), 80 + secrets.randbelow(70))
            draw.text((x + 1, y + 1), char, font=font, fill=(205, 205, 205))
            draw.text((x, y), char, font=font, fill=color)
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")
    except Exception:  # noqa: BLE001 - 极端环境无 Pillow 时仍能出题
        escaped = "".join(
            f'<text x="{18 + i * 28}" y="{30 + secrets.randbelow(6)}" '
            f'font-size="26" font-family="monospace" '
            f'transform="rotate({secrets.randbelow(21) - 10} {18 + i * 28} 22)" '
            f'fill="#24455c">{char}</text>'
            for i, char in enumerate(code)
        )
        svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" width="132" height="44">'
            '<rect width="132" height="44" fill="#f9f7f3"/>'
            + "".join(
                f'<line x1="{secrets.randbelow(132)}" y1="{secrets.randbelow(44)}" '
                f'x2="{secrets.randbelow(132)}" y2="{secrets.randbelow(44)}" '
                f'stroke="#9aa" stroke-width="1"/>'
                for _ in range(4)
            )
            + escaped
            + "</svg>"
        )
        return "data:image/svg+xml;base64," + base64.b64encode(svg.encode("utf-8")).decode("ascii")


def issue_challenge(scene: str = "login") -> dict:
    scene_value = str(scene or "login").strip().lower()
    if scene_value not in ("login", "register"):
        scene_value = "login"
    code = _generate_code()
    captcha_id = secrets.token_urlsafe(24)
    now = time.time()
    with _LOCK:
        _cleanup_locked(now)
        if len(_CHALLENGES) >= MAX_CHALLENGES:
            # 丢最早过期的条目，避免内存被刷爆
            oldest = min(_CHALLENGES, key=lambda key: float(_CHALLENGES[key].get("expires") or 0))
            _CHALLENGES.pop(oldest, None)
        _CHALLENGES[captcha_id] = {
            "answer": code,
            "scene": scene_value,
            "expires": now + CAPTCHA_TTL,
        }
    return {
        "captcha_id": captcha_id,
        "image_data_url": _render_png(code),
        "expires_in": CAPTCHA_TTL,
        "scene": scene_value,
    }


def verify_challenge(captcha_id: str | None, answer: str | None, *, scene: str | None = None) -> tuple[bool, str]:
    """校验并消费验证码。返回 (ok, 面向用户的错误文案)。"""
    cid = str(captcha_id or "").strip()
    text = _normalize(answer)
    if not cid or not text:
        return False, "请先完成人机验证"
    now = time.time()
    with _LOCK:
        _cleanup_locked(now)
        item = _CHALLENGES.pop(cid, None)
    if item is None:
        return False, "验证码已失效，请刷新后重试"
    if float(item.get("expires") or 0) <= now:
        return False, "验证码已过期，请刷新后重试"
    if scene and str(item.get("scene") or "") != str(scene):
        return False, "验证码场景不匹配，请刷新后重试"
    if not hmac.compare_digest(text, str(item.get("answer") or "")):
        return False, "验证码错误，请重新输入"
    return True, ""


def issue_login_ticket(email: str) -> str:
    token = secrets.token_urlsafe(32)
    now = time.time()
    with _LOCK:
        _cleanup_locked(now)
        if len(_TICKETS) >= MAX_TICKETS:
            oldest = min(_TICKETS, key=lambda key: float(_TICKETS[key].get("expires") or 0))
            _TICKETS.pop(oldest, None)
        _TICKETS[token] = {"email": _normalize(email), "expires": now + TICKET_TTL}
    return token


def consume_login_ticket(token: str | None, email: str) -> bool:
    value = str(token or "").strip()
    if not value:
        return False
    now = time.time()
    with _LOCK:
        _cleanup_locked(now)
        item = _TICKETS.get(value)
        if not item:
            return False
        # 只允许同邮箱消费，无论成功与否都作废（防重放/防撞库）
        _TICKETS.pop(value, None)
    if float(item.get("expires") or 0) <= now:
        return False
    return hmac.compare_digest(str(item.get("email") or ""), _normalize(email))


def reset_for_tests() -> None:
    with _LOCK:
        _CHALLENGES.clear()
        _TICKETS.clear()


def peek_answer_for_tests(captcha_id: str) -> str:
    """仅测试使用：读取未过期的验证码答案（不消费）。"""
    with _LOCK:
        item = _CHALLENGES.get(str(captcha_id or ""))
        return str(item.get("answer") or "") if item else ""
