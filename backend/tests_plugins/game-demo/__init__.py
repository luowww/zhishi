"""小游戏合集（示例插件，零编译）。

- 页面 ``game``：C6 沙箱 iframe 里的 2048（纯 HTML/CSS/JS，手写静态文件，无构建步骤）
  - v2 起通过 **C6 SDK**（``window.zhishi``）调用本插件自己的 ``/score`` 接口：
    读最高分、每次得分变化/结束时保存、破纪录弹宿主 toast；
- 页面 ``guess``：C2 声明式页面（表单 + 动态列表 + 按钮），后端逻辑只有几十行 Python

安装方式与普通插件完全一致：打包成 zip → 上传市场 → 审核通过 → 应用内一键安装。
没有编译步骤：Python 解释执行，HTML/JS/CSS 原样下发。
"""

import random

from src.core.errors import AppError

PLUGIN = {
    "id": "game-demo",
    "name": "小游戏合集",
    "description": "演示插件无需编译：C6 沙箱页（2048）+ C2 声明式页（猜数字）",
    "default_enabled": True,
}

_NS = "guess"
_RID = "state"
_LO = 1
_HI = 100

#: 2048 最高分：用 ``api.data``（用户级、跨端同步）存；namespace/id 固定。
_SCORE_NS = "score"
_SCORE_RID = "best"
_MAX_SCORE = 10_000_000


def _load_state(api) -> dict:
    row = api.data.get(_NS, _RID)
    if not isinstance(row, dict) or not isinstance(row.get("target"), int):
        row = {"target": random.randint(_LO, _HI), "attempts": []}
        api.data.set(_NS, _RID, row)
    row.setdefault("attempts", [])
    return row


def _save_state(api, state: dict) -> None:
    api.data.set(_NS, _RID, state)


def _hint(guess: int, target: int) -> str:
    if guess == target:
        return "猜中了！"
    if guess < target:
        return "小了，往大猜"
    return "大了，往小猜"


def _best_score(api) -> int:
    """读 2048 最高分；数据缺失/脏数据按 0（不让坏记录弄崩页面）。"""
    row = api.data.get(_SCORE_NS, _SCORE_RID)
    raw = row.get("best") if isinstance(row, dict) else None
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0:
        return 0
    return min(raw, _MAX_SCORE)


def _guard(fn):
    """未登录/数据异常时给页面一个可读结果，而不是 500。"""

    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except AppError as exc:
            return {"ok": False, "error": str(exc) or "需要登录后使用"}

    return wrapper


def register(api) -> None:
    # ---- 页面 1：2048（C6 sandbox iframe，静态文件零构建）----
    api.page(
        "game",
        {
            "type": "c6",
            "bundle": "ui/index.html",
            "title": "2048",
            "height": 600,
        },
        title="2048",
        icon="gamepad",
    )

    # ---- 页面 2：猜数字（C2 声明式：表单 + 动态统计/列表 + 按钮）----
    @_guard
    def post_guess(body: dict) -> dict:
        raw = body.get("n")
        try:
            guess = int(raw)
        except (TypeError, ValueError):
            return {"ok": False, "error": "请输入 1~100 的整数"}
        if not (_LO <= guess <= _HI):
            return {"ok": False, "error": f"请输入 {_LO}~{_HI} 的整数"}
        state = _load_state(api)
        target = int(state["target"])
        state["attempts"].append({"guess": guess, "hint": _hint(guess, target)})
        _save_state(api, state)
        return {
            "ok": True,
            "guess": guess,
            "hint": _hint(guess, target),
            "count": len(state["attempts"]),
            "solved": guess == target,
        }

    @_guard
    def post_reset(body: dict) -> dict:
        _save_state(api, {"target": random.randint(_LO, _HI), "attempts": []})
        return {"ok": True, "message": "已重新开始"}

    @_guard
    def get_attempts() -> dict:
        state = _load_state(api)
        items = [
            {"guess": str(item.get("guess")), "hint": item.get("hint") or ""}
            for item in state.get("attempts", [])
        ]
        return {"ok": True, "count": len(items), "items": items}

    def post_guess_route(body: dict) -> dict:
        return post_guess(body)

    def post_reset_route(body: dict | None = None) -> dict:
        return post_reset(body or {})

    def get_attempts_route() -> dict:
        return get_attempts()

    api.route("/guess", post_guess_route, methods=("POST",))
    api.route("/reset", post_reset_route, methods=("POST",))
    api.route("/attempts", get_attempts_route)

    # ---- C6 SDK 示例：2048 最高分（api.data 的 ``score`` namespace）----
    # 未登录时 api.data 抛 401 AppError，_guard 会转成可读结果（C6 页面不会 500）。
    @_guard
    def get_score() -> dict:
        return {"ok": True, "best": _best_score(api)}

    @_guard
    def post_score(body: dict) -> dict:
        raw = body.get("score")
        if isinstance(raw, bool):
            return {"ok": False, "error": "score 必须是整数"}
        try:
            value = int(raw)
        except (TypeError, ValueError):
            return {"ok": False, "error": "score 必须是整数"}
        if value < 0 or value > _MAX_SCORE:
            return {"ok": False, "error": f"score 必须在 0~{_MAX_SCORE} 之间"}
        best = _best_score(api)
        if value <= best:
            return {"ok": True, "best": best, "new_record": False}
        api.data.set(_SCORE_NS, _SCORE_RID, {"best": value})
        return {"ok": True, "best": value, "new_record": True}

    def get_score_route() -> dict:
        return get_score()

    def post_score_route(body: dict) -> dict:
        return post_score(body)

    api.route("/score", get_score_route)
    api.route("/score", post_score_route, methods=("POST",))

    api.page(
        "guess",
        {
            "type": "split",
            "ratio": 0.45,
            "left": {
                "type": "host",
                "component": "tina.chat",
                "props": {
                    "compact": True,
                    "title": "Tina · 猜数字",
                    "placeholder": "要不要让 Tina 给你点提示？",
                },
            },
            "right": {
                "type": "grid",
                "columns": 1,
                "children": [
                    {"type": "heading", "level": 2, "text": "猜数字"},
                    {
                        "type": "text",
                        "text": "我想了一个 1~100 的整数，你猜猜看。每猜一次下面会记录你的结果。",
                    },
                    {
                        "type": "stat",
                        "source": {"route": "/attempts", "method": "GET"},
                        "value_path": "count",
                        "label": "已猜次数",
                    },
                    {
                        "type": "form",
                        "title": "猜一次",
                        "fields": [
                            {
                                "name": "n",
                                "label": "你的数字",
                                "type": "number",
                                "required": True,
                                "placeholder": "1~100",
                            }
                        ],
                        "submit": {
                            "label": "猜！",
                            "route": "/guess",
                            "method": "POST",
                            "success_text": "已提交，刷新页面看结果",
                            "reset": True,
                        },
                    },
                    {
                        "type": "list",
                        "source": {"route": "/attempts", "method": "GET", "items_path": "items"},
                        "empty": "还没猜过，输入一个数字试试",
                        "item": {"title": "guess", "subtitle": "hint"},
                    },
                    {
                        "type": "button",
                        "label": "重新开始",
                        "action": {"type": "route", "path": "/api/v1/plugins/game-demo/reset", "method": "POST"},
                    },
                ],
            },
        },
        title="猜数字",
        icon="puzzle",
    )
