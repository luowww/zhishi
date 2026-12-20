"""登录 / 注册人机验证（本地图形验证码，区分大小写 + 强干扰）。

- 5 位混合大小写字母 + 数字；**严格区分大小写**（输入原样比对，不做 upper/lower）；
- 随机多字体、随机字号、随机旋转、字符错位/重叠；
- 渐变噪点底、正弦曲线/弧线/短划线穿字干扰、噪点斑;
- 图片由服务端生成（PNG，不依赖外部服务），答案不下发；
- 一次一验：校验后立即作废（无论对错），防重放；5 分钟过期；
- 校验成功注册后签发一次性 `login_ticket`：注册页自动登录时免去再输一次图形码。
"""

from __future__ import annotations

import base64
import hmac
import io
import math
import random
import secrets
import threading
import time
from functools import lru_cache
from typing import Any

CAPTCHA_TTL = 300
TICKET_TTL = 120
MAX_CHALLENGES = 2000
MAX_TICKETS = 500
_CODE_LENGTH = 5
#: 去掉 0/O/o/1/I/i/L/l 等易混淆字符；保留大小写字母，要求用户区分大小写
_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789"

_LOCK = threading.Lock()
_CHALLENGES: dict[str, dict[str, Any]] = {}
_TICKETS: dict[str, dict[str, Any]] = {}
_RNG = random.SystemRandom()

_FONT_CANDIDATES = (
    "C:/Windows/Fonts/arialbd.ttf",
    "C:/Windows/Fonts/ariali.ttf",
    "C:/Windows/Fonts/arial.ttf",
    "C:/Windows/Fonts/calibrib.ttf",
    "C:/Windows/Fonts/courbd.ttf",
    "C:/Windows/Fonts/georgiab.ttf",
    "C:/Windows/Fonts/timesbd.ttf",
    "C:/Windows/Fonts/verdanab.ttf",
    "C:/Windows/Fonts/comicbd.ttf",
    "C:/Windows/Fonts/segoeuib.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Oblique.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/System/Library/Fonts/Supplemental/Times New Roman Bold.ttf",
)


def _cleanup_locked(now: float) -> None:
    for store, limit in ((_CHALLENGES, MAX_CHALLENGES), (_TICKETS, MAX_TICKETS)):
        if len(store) <= limit:
            continue
        expired = [key for key, item in store.items() if float(item.get("expires") or 0) <= now]
        for key in expired[: max(1, len(store) - limit)]:
            store.pop(key, None)


def _normalize_answer(value: Any) -> str:
    """去掉空白但**保留大小写**（人机验证严格区分大小写）。"""
    return "".join(str(value or "").split())


def _normalize_email(value: Any) -> str:
    return str(value or "").strip().lower()


def _generate_code() -> str:
    return "".join(secrets.choice(_ALPHABET) for _ in range(_CODE_LENGTH))


@lru_cache(maxsize=1)
def _available_font_paths() -> tuple[str, ...]:
    import os

    return tuple(path for path in _FONT_CANDIDATES if os.path.isfile(path))


@lru_cache(maxsize=64)
def _font(path: str, size: int):
    from PIL import ImageFont  # type: ignore

    try:
        return ImageFont.truetype(path, size)
    except Exception:  # noqa: BLE001
        try:
            return ImageFont.load_default(size=size)
        except TypeError:
            return ImageFont.load_default()


def _dark_color(lo: int = 20, hi: int = 105) -> tuple[int, int, int]:
    base = _RNG.randint(lo, hi)
    return (
        max(0, min(190, base + _RNG.randint(-25, 35))),
        max(0, min(190, base + _RNG.randint(-25, 30))),
        max(0, min(200, base + _RNG.randint(-10, 45))),
    )


def _render_png(code: str) -> str:
    """生成强干扰 PNG data URL；Pillow 不可用时退化为 SVG。"""
    try:
        from PIL import Image, ImageDraw, ImageFilter  # type: ignore

        width, height = 164, 54
        # 1) 渐变 + 噪点底
        base = Image.new("RGB", (width, height))
        pixels = base.load()
        top = (_RNG.randint(236, 250), _RNG.randint(232, 247), _RNG.randint(224, 242))
        bottom = (_RNG.randint(216, 238), _RNG.randint(222, 242), _RNG.randint(226, 246))
        for y in range(height):
            ratio = y / max(1, height - 1)
            row_color = tuple(int(top[i] * (1 - ratio) + bottom[i] * ratio) for i in range(3))
            for x in range(width):
                jitter = _RNG.randint(-8, 8)
                pixels[x, y] = tuple(max(0, min(255, row_color[i] + jitter)) for i in range(3))
        try:
            noise = Image.effect_noise((width, height), 46).convert("L")
            base = Image.blend(base, Image.merge("RGB", (noise, noise, noise)), 0.10)
        except Exception:  # noqa: BLE001
            pass

        canvas = base.convert("RGBA")
        fonts = _available_font_paths()

        # 2) 先铺背景干扰片段（曲线、短划线、斑点、空心弧）
        bg_draw = ImageDraw.Draw(canvas)
        for _ in range(8):
            x0, y0 = _RNG.randint(-10, width), _RNG.randint(-6, height)
            x1, y1 = x0 + _RNG.randint(-40, 40), y0 + _RNG.randint(-24, 24)
            bg_draw.line(
                [(x0, y0), (x1, y1)],
                fill=(*_dark_color(130, 205), _RNG.randint(120, 200)),
                width=_RNG.choice((1, 1, 2)),
            )
        for _ in range(3):
            x0, y0 = _RNG.randint(-20, width - 10), _RNG.randint(-16, height - 10)
            bg_draw.ellipse(
                (x0, y0, x0 + _RNG.randint(28, 90), y0 + _RNG.randint(18, 50)),
                outline=(*_dark_color(90, 180), _RNG.randint(90, 165)),
                width=_RNG.choice((1, 2)),
            )
        for _ in range(190):
            x, y = _RNG.randint(0, width - 1), _RNG.randint(0, height - 1)
            color = _RNG.choice(
                (
                    _dark_color(110, 200),
                    (250, 250, 248),
                    (255, 255, 255),
                )
            )
            r = _RNG.choice((0, 0, 1))
            if r:
                bg_draw.ellipse((x, y, x + 1, y + 1), fill=color)
            else:
                bg_draw.point((x, y), fill=color)

        # 3) 字符逐个绘制：多字体 / 随机字号 / 随机角度 / 阴影 / 错位重叠
        chars = list(code)
        slot = (width - 18) / max(1, len(chars))
        for index, char in enumerate(chars):
            size = _RNG.randint(31, 43)
            if fonts:
                font = _font(_RNG.choice(fonts), size)
            else:
                try:
                    from PIL import ImageFont  # type: ignore

                    font = ImageFont.load_default(size=size)
                except TypeError:
                    from PIL import ImageFont  # type: ignore

                    font = ImageFont.load_default()
            tile = Image.new("RGBA", (110, 110), (0, 0, 0, 0))
            tile_draw = ImageDraw.Draw(tile)
            bbox = tile_draw.textbbox((0, 0), char, font=font)
            tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
            tx = (110 - tw) / 2 - bbox[0]
            ty = (110 - th) / 2 - bbox[1]
            shadow = (12, 18, 28, _RNG.randint(75, 130))
            tile_draw.text((tx + 2, ty + 3), char, font=font, fill=shadow)
            tile_draw.text((tx, ty), char, font=font, fill=(*_dark_color(15, 110), _RNG.randint(215, 255)))
            angle = _RNG.uniform(-32, 32)
            tile = tile.rotate(angle, resample=Image.Resampling.BICUBIC, expand=False)
            cx = 16 + slot * index + slot / 2 + _RNG.uniform(-4, 4)
            cy = height / 2 + _RNG.uniform(-7, 7)
            canvas.alpha_composite(tile, (int(cx - 55), int(cy - 55)))

        # 4) 穿字干扰：正弦波曲线 + 短划线 + 稀疏噪点
        fg_draw = ImageDraw.Draw(canvas)
        for wave_index in range(4):
            amplitude = _RNG.uniform(3.5, 11.0)
            frequency = _RNG.uniform(0.10, 0.26)
            phase = _RNG.uniform(0, math.pi * 2)
            y_mid = _RNG.uniform(10, height - 10)
            color = (*_dark_color(35, 140), _RNG.randint(170, 235))
            line_width = _RNG.choice((1, 2, 2, 3))
            points = []
            for x in range(-4, width + 5, 3):
                y = y_mid + amplitude * math.sin(frequency * x + phase) + _RNG.uniform(-1.8, 1.8)
                points.append((x, y))
            fg_draw.line(points, fill=color, width=line_width, joint="curve")
        for _ in range(7):
            x0, y0 = _RNG.randint(6, width - 20), _RNG.randint(6, height - 10)
            fg_draw.line(
                [(x0, y0), (x0 + _RNG.randint(10, 34), y0 + _RNG.randint(-10, 10))],
                fill=(*_dark_color(25, 130), _RNG.randint(170, 235)),
                width=_RNG.choice((1, 2)),
            )
        for _ in range(70):
            x, y = _RNG.randint(0, width - 1), _RNG.randint(0, height - 1)
            fg_draw.point((x, y), fill=(*_dark_color(20, 150), _RNG.randint(150, 230)))

        image = canvas.convert("RGB").filter(ImageFilter.GaussianBlur(radius=0.35))
        buffer = io.BytesIO()
        image.save(buffer, format="PNG", optimize=True)
        return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")
    except Exception:  # noqa: BLE001 - 极端环境无 Pillow 时仍能出题
        elements = []
        for i, char in enumerate(code):
            x = 12 + i * 29 + _RNG.randint(-4, 4)
            y = 32 + _RNG.randint(-8, 8)
            angle = _RNG.randint(-30, 30)
            color = "#%02x%02x%02x" % _dark_color(15, 120)
            elements.append(
                f'<text x="{x}" y="{y}" font-size="{_RNG.randint(26, 36)}" '
                f'font-family="monospace" font-weight="bold" '
                f'transform="rotate({angle} {x} {y})" fill="{color}">{char}</text>'
            )
        lines = []
        for _ in range(6):
            lines.append(
                f'<line x1="{_RNG.randint(0, 164)}" y1="{_RNG.randint(0, 54)}" '
                f'x2="{_RNG.randint(0, 164)}" y2="{_RNG.randint(0, 54)}" '
                f'stroke="#{_RNG.randint(0x333333, 0x999999):06x}" stroke-width="{_RNG.choice((1, 2))}"/>'
            )
        svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" width="164" height="54">'
            '<rect width="164" height="54" fill="#f4f2ec"/>'
            + "".join(lines)
            + "".join(elements)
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
        "case_sensitive": True,
        "length": _CODE_LENGTH,
    }


def verify_challenge(captcha_id: str | None, answer: str | None, *, scene: str | None = None) -> tuple[bool, str]:
    """校验并消费验证码（严格区分大小写）。返回 (ok, 面向用户的错误文案)。"""
    cid = str(captcha_id or "").strip()
    text = _normalize_answer(answer)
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
        return False, "验证码错误（区分大小写），请重新输入"
    return True, ""


def issue_login_ticket(email: str) -> str:
    token = secrets.token_urlsafe(32)
    now = time.time()
    with _LOCK:
        _cleanup_locked(now)
        if len(_TICKETS) >= MAX_TICKETS:
            oldest = min(_TICKETS, key=lambda key: float(_TICKETS[key].get("expires") or 0))
            _TICKETS.pop(oldest, None)
        _TICKETS[token] = {"email": _normalize_email(email), "expires": now + TICKET_TTL}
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
    return hmac.compare_digest(str(item.get("email") or ""), _normalize_email(email))


def reset_for_tests() -> None:
    with _LOCK:
        _CHALLENGES.clear()
        _TICKETS.clear()


def peek_answer_for_tests(captcha_id: str) -> str:
    """仅测试使用：读取未过期的验证码答案（不消费）。"""
    with _LOCK:
        item = _CHALLENGES.get(str(captcha_id or ""))
        return str(item.get("answer") or "") if item else ""
