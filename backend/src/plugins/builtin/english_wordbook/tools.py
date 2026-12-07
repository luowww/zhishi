"""生词本给 Tina 的工具（``api.tool``）。

**不要加 ``from __future__ import annotations``**：Tina 用 ``inspect`` 读真实
类型生成 JSON Schema，推迟求值会把 ``str`` 变成字符串、参数被当成 object
（见 ``tools/chat_tools.py`` 顶部与 ``builtin/english/tools.py`` 的说明）。

工具统一返回**给模型看的纯文本**（Tina 的工具结果是文本）：成功给词卡，失败给
可读中文原因，不抛未处理异常。需要结构化 JSON 的是路由（见 ``routes.py``）。

``due`` / ``stats`` 是「真实入口」，会先调 ``store.ensure_seeded_safely(api)``：
内置插件不会走安装生命周期，示例词只能在这里懒播种（见 ``store.ensure_seeded``）。
"""

from typing import Callable

from ....core.errors import AppError
from . import store

#: review 的评分说明（模型据此选 rating）。
_RATING_HINT = "again=忘了（10 分钟后再考）/ hard=勉强（1 天后）/ easy=轻松（3 天后）"


def _as_int(value) -> int:
    """坏数据防御：``reviews`` 被写成 "abc" 时不让工具崩（P3-5）。"""
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _card_text(title: str, card: dict) -> str:
    """把一个词卡渲染成多行文本。"""
    word = str(card.get("word") or "")
    phonetic = str(card.get("phonetic") or "")
    head = f"{title}：{word} {phonetic}".rstrip()
    lines = [head, f"释义：{card.get('meaning') or '（未填写）'}"]
    if card.get("example"):
        lines.append(f"例句：{card['example']}")
    lines.append(
        f"复习：{_as_int(card.get('reviews'))} 次"
        f"（上次 {card.get('last_result') or '未复习'}）；下次 due：{card.get('due_at') or '未知'}"
    )
    return "\n".join(lines)


def _due_line(index: int, card: dict) -> str:
    """待复习列表的一行：`1. abandon /əˈbændən/ — 放弃（due ...）`。"""
    phonetic = f" {card['phonetic']}" if card.get("phonetic") else ""
    return (
        f"{index}. {card.get('word', '')}{phonetic} — {card.get('meaning', '')}"
        f"（due {card.get('due_at', '')}）"
    )


def build_tools(api) -> list[Callable]:
    """构造工具函数（闭包持有 ``api`` 句柄，注册由 ``register()`` 完成）。

    返回列表里的函数签名/文档字符串是给 Tina 生成 schema 用的，别改成
    ``*args/**kwargs`` 或把 ``api`` 放进参数。
    """

    def add(word: str, meaning: str, phonetic: str = "", example: str = "") -> str:
        """把一个英文单词加入生词本；单词已存在时更新释义并保留复习进度。

        Args:
            word: 要加入的英文单词或短语，例如 abandon
            meaning: 中文释义，例如 放弃；抛弃
            phonetic: 可选，音标，例如 /əˈbændən/
            example: 可选，英文例句
        """
        try:
            card, existed = store.add_word(
                api, word, meaning, phonetic=phonetic, example=example
            )
        except AppError as exc:
            return f"添加失败：{exc.message}"
        return _card_text("已更新生词" if existed else "已加入生词本", card)

    def due(limit: int = 10) -> str:
        """列出当前到期、该复习的单词（按到期时间从早到晚，只返回最多 limit 个）。

        Args:
            limit: 最多返回几个词，默认 10
        """
        store.ensure_seeded_safely(api)
        try:
            cards = store.due_words(api, limit=limit)
        except AppError as exc:
            return f"读取生词本失败：{exc.message}"
        if not cards:
            return "今天没有到期的生词。可以用 english_wordbook_add 加新词，或先休息。"
        lines = [f"待复习 {len(cards)} 个词："]
        lines.extend(_due_line(index, card) for index, card in enumerate(cards, start=1))
        lines.append(f"复习结果用 english_wordbook_review 记录（{_RATING_HINT}）。")
        return "\n".join(lines)

    def review(word: str, rating: str) -> str:
        """记录一次复习结果，按评分安排下次复习时间。

        Args:
            word: 刚复习的英文单词
            rating: 复习结果，只能是 again / hard / easy
        """
        try:
            card = store.review_word(api, word, rating)
        except AppError as exc:
            return f"记录复习失败：{exc.message}"
        return _card_text("已记录复习", card) + f"\n评分说明：{_RATING_HINT}"

    def stats() -> str:
        """查看生词本统计：总词数、当前待复习数、今天新学数。"""
        store.ensure_seeded_safely(api)
        try:
            data = store.stats_data(api)
        except AppError as exc:
            return f"读取统计失败：{exc.message}"
        return (
            f"生词本共 {data['total']} 个词，"
            f"待复习 {data['due_today']} 个，"
            f"今天新学 {data['learned_today']} 个。"
        )

    return [add, due, review, stats]
