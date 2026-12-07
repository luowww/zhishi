"""生词本给 Tina 的工具（``api.tool``）。

**不要加 ``from __future__ import annotations``**：Tina 用 ``inspect`` 读真实
类型生成 JSON Schema，推迟求值会把 ``str`` 变成字符串、参数被当成 object
（见 ``tools/chat_tools.py`` 顶部与 ``builtin/english/tools.py`` 的说明）。

工具统一返回**给模型看的纯文本**（Tina 的工具结果是文本）：成功给词卡/进度，
失败给可读中文原因。**每个工具最外层都有一层 ``except Exception`` 兜底**（P3-3）：
DB 锁 / 磁盘满 / 非 ``AppError`` 的异常不会裸抛给模型，只写插件日志并返回
「插件内部错误」。

工具体系（每日学习闭环）：

- ``add`` / ``remove`` / ``reopen`` / ``list``：词表管理（reopen 让「已掌握」的词重学）；
- ``session``：复习会话取下一个该学的词（due 优先、其次 new，受每日新词上限约束）；
- ``review``：记录评分、推进 SRS（下一次 ``session`` 自动推进）；
- ``due`` / ``stats`` / ``goal``：概览与每日目标。

``due`` / ``stats`` / ``session`` / ``list`` 是「真实入口」，会先调
``store.ensure_seeded_safely(api)``：内置插件不会走安装生命周期，示例词只能在这里
懒播种（见 ``store.ensure_seeded``）。
"""

import functools
from typing import Callable

from ....core.errors import AppError
from . import store

#: review 的评分说明（模型据此选 rating）。
_RATING_HINT = "again=忘了（10 分钟后再考）/ hard=勉强（1 天后）/ easy=轻松（3 天后）"

#: 状态 → 短中文（词表列表用）。
_STATUS_LABELS = {
    store.STATUS_NEW: "新词",
    store.STATUS_DUE: "待复习",
    store.STATUS_MASTERED: "已掌握",
    store.STATUS_SCHEDULED: "已排期",
}
#: 状态 → 解释（词卡详情用）。
_STATUS_HINTS = {
    store.STATUS_NEW: "新词（还没学过）",
    store.STATUS_DUE: "待复习（已学过、到期）",
    store.STATUS_MASTERED: "已掌握（毕业，不再自动复习）",
    store.STATUS_SCHEDULED: "已排期（还没到期）",
}


def _as_int(value) -> int:
    """坏数据防御：``reviews`` 被写成 "abc" 时不让工具崩（P3-5）。"""
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _humanize_interval(value) -> str:
    """ISO 时间戳 → 人话相对时间（本地时区未知，统一按 UTC 差值描述）。"""
    parsed = store.parse_iso(value)
    if parsed is None:
        return "未知"
    minutes = (parsed - store.now_utc()).total_seconds() / 60
    if minutes <= -1:
        overdue = abs(minutes)
        if overdue >= 24 * 60:
            return f"已到期 {int(overdue // (24 * 60))} 天"
        if overdue >= 60:
            return f"已到期 {int(overdue // 60)} 小时"
        return f"已到期 {int(overdue)} 分钟"
    if minutes < 60:
        return f"{max(1, int(minutes))} 分钟后"
    if minutes < 24 * 60:
        return f"{int(minutes // 60)} 小时后"
    return f"{int(minutes // (24 * 60))} 天后"


def _due_text(card: dict) -> str:
    """due_at 的可读文本：相对时间 + 明确的 UTC 时间戳（P3-13，中国用户不误读）。"""
    value = str(card.get("due_at") or "")
    if not value:
        return "未知"
    return f"{value}（UTC，{_humanize_interval(value)}）"


def _card_text(title: str, card: dict) -> str:
    """把一个词卡渲染成多行文本（含学习状态 / 复习进度 / 下次到期）。"""
    word = str(card.get("word") or "")
    phonetic = str(card.get("phonetic") or "")
    head = f"{title}：{word} {phonetic}".rstrip()
    lines = [head, f"释义：{card.get('meaning') or '（未填写）'}"]
    if card.get("example"):
        lines.append(f"例句：{card['example']}")
    status = store.card_status(card)
    lines.append(
        f"状态：{_STATUS_HINTS.get(status, status)}；复习 {_as_int(card.get('reviews'))} 次"
        f"（上次 {card.get('last_result') or '未复习'}，连续 easy "
        f"{_as_int(card.get('easy_streak'))} 次）"
    )
    lines.append(f"下次 due：{_due_text(card)}")
    return "\n".join(lines)


def _due_line(index: int, card: dict) -> str:
    """待复习列表的一行：`1. abandon /əˈbændən/ — 放弃（due ... UTC）`。"""
    phonetic = f" {card['phonetic']}" if card.get("phonetic") else ""
    due = str(card.get("due_at") or "")
    return (
        f"{index}. {card.get('word', '')}{phonetic} — {card.get('meaning', '')}"
        f"（due {due} UTC，{_humanize_interval(due)}）"
    )


def _word_line(index: int, card: dict) -> str:
    """词表列表的一行：`1. abandon /əˈbændən/ — 放弃（新词）`。"""
    phonetic = f" {card['phonetic']}" if card.get("phonetic") else ""
    status = store.card_status(card)
    return (
        f"{index}. {card.get('word', '')}{phonetic} — {card.get('meaning', '')}"
        f"（{_STATUS_LABELS.get(status, status)}）"
    )


def build_tools(api) -> list[Callable]:
    """构造工具函数（闭包持有 ``api`` 句柄，注册由 ``register()`` 完成）。

    返回列表里的函数签名/文档字符串是给 Tina 生成 schema 用的，别改成
    ``*args/**kwargs`` 或把 ``api`` 放进参数；函数名决定工具名
    （``<plugin_id>_<函数名>``），所以本地函数名就要叫 ``add`` / ``session`` 等。
    """

    def _guard(action: str):
        """工具最外层兜底：非 AppError 异常 → 插件日志 + 可读错误（P3-3）。"""

        def decorator(fn: Callable) -> Callable:
            @functools.wraps(fn)
            def wrapper(*args, **kwargs):
                try:
                    return fn(*args, **kwargs)
                except AppError as exc:  # 内层通常已转文案，兜住漏网的
                    return f"{action}失败：{exc.message}"
                except Exception as exc:  # noqa: BLE001 - 工具层不能裸抛给模型
                    try:
                        api.log.error("%s失败（未预期异常）：%s", action, exc)
                    except Exception:  # noqa: BLE001
                        pass
                    return f"{action}失败：插件内部错误，请稍后重试（可查看插件日志）。"

            return wrapper

        return decorator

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
        """列出当前该复习的单词（已学过且到期，按到期时间从早到晚，最多 limit 个）。

        Args:
            limit: 最多返回几个词，默认 10
        """
        store.ensure_seeded_safely(api)
        try:
            cards = store.due_words(api, limit=limit)
            data = store.stats_data(api)
        except AppError as exc:
            return f"读取生词本失败：{exc.message}"
        if not cards:
            if data["new_pending"]:
                return (
                    "今天没有待复习的生词"
                    f"（还有 {data['new_pending']} 个新词没学过，"
                    "用 english_wordbook_session 开始学）。"
                )
            return (
                "今天没有待复习的生词。可以用 english_wordbook_add 加新词，"
                "或先休息。"
            )
        lines = [f"待复习 {len(cards)} 个词："]
        lines.extend(_due_line(index, card) for index, card in enumerate(cards, start=1))
        lines.append(f"复习结果用 english_wordbook_review 记录（{_RATING_HINT}）。")
        return "\n".join(lines)

    def review(word: str, rating: str) -> str:
        """记录一次复习结果，按评分安排下次复习时间（并自动推进复习会话）。

        Args:
            word: 刚复习的英文单词
            rating: 复习结果，只能是 again / hard / easy
        """
        try:
            card = store.review_word(api, word, rating)
        except AppError as exc:
            return f"记录复习失败：{exc.message}"
        text = _card_text("已记录复习", card) + f"\n评分说明：{_RATING_HINT}"
        if store.card_status(card) == store.STATUS_MASTERED:
            text += (
                "\n这个单词已进入「已掌握」（毕业）状态，不再自动复习；"
                "想重学可以调用 english_wordbook_reopen。"
            )
        return text

    def reopen(word: str) -> str:
        """把已掌握的单词重新排入复习队列（重学；只对「已掌握」状态生效）。

        Args:
            word: 想重学的英文单词
        """
        try:
            card = store.reopen_word(api, word)
        except AppError as exc:
            return f"重学失败：{exc.message}"
        return _card_text("已重新排入复习", card) + (
            "\n这个词会重新进入待复习队列（下次复习立即到期）。"
        )

    def stats() -> str:
        """查看生词本统计：总词数、待复习、今日新学、已掌握与每日目标进度。"""
        store.ensure_seeded_safely(api)
        try:
            data = store.stats_data(api)
        except AppError as exc:
            return f"读取统计失败：{exc.message}"
        return (
            f"生词本共 {data['total']} 个词：待复习 {data['due_today']} 个，"
            f"今日新学 {data['new_today']} 个，已掌握 {data['mastered_today']} 个；"
            f"每日目标 {data['goal']} 个（今天已完成 {data['reviewed_today']} 个，"
            f"还差 {data['goal_remaining']} 个），今天还可学 "
            f"{data['new_remaining']} 个新词（UTC 日界）。"
        )

    def session(reset: bool = False) -> str:
        """开始/继续复习会话：返回下一个该学的词（待复习优先，其次新词）。

        一次只返回一个词；记录过 review 之后再次调用会自动推进到下一个词。
        同一轮里已经取过的词不会重复返回；跨天或一轮取完时会自动开启新一轮。

        Args:
            reset: 是否清空本轮会话重新开始，默认 False
        """
        store.ensure_seeded_safely(api)
        try:
            data = store.session_next(api, reset=reset)
        except AppError as exc:
            return f"读取复习会话失败：{exc.message}"
        card = data.get("card")
        if isinstance(card, dict):
            kind = "待复习" if data.get("kind") == store.STATUS_DUE else "新词"
            lines = [
                _card_text(f"下一个该学（{kind}）", card),
                f"评分建议：{_RATING_HINT}",
                (
                    f"今天还剩：待复习 {data['remaining_due']} 个，可学新词 "
                    f"{data['remaining_new']} 个（今日已新学 "
                    f"{data['new_today']}/{data['new_limit']}）。"
                ),
                (
                    "回答后用 english_wordbook_review 记录评分；"
                    "要重新开始一轮用 english_wordbook_session(reset=true)。"
                ),
            ]
            return "\n".join(lines)
        if data.get("total", 0) == 0:
            return "生词本是空的。先用 english_wordbook_add 加几个词，再开始复习会话。"
        reason = str(data.get("reason") or "")
        if reason == "new_quota":
            return (
                f"今天的 {data['new_limit']} 个新词额度已经用完了"
                f"（今日新学 {data['new_today']} 个，已介绍未复习的也计入）。"
                "可以用 english_wordbook_goal 调整每日新词上限，或先复习待复习的词。"
            )
        if reason == "round_limit":
            return (
                f"这一轮已经取满 {data['asked_count']} 个词（单轮上限），"
                "为避免重复不再继续。要再来一轮，调用 "
                "english_wordbook_session(reset=true)。"
            )
        if reason == "round_done":
            skipped = int(data.get("skipped_pending") or 0)
            extra = (
                f"本轮还有 {skipped} 个词取过但没复习（跳过/没评分）。"
                if skipped
                else ""
            )
            return (
                f"这一轮已经过完 {data['asked_count']} 个词了。{extra}"
                "要再来一轮，调用 english_wordbook_session(reset=true)。"
            )
        return "今天没有要复习的词，也没有到额度上限的新词可学，先休息一下或加几个新词吧。"

    def remove(word: str) -> str:
        """把单词从生词本删除（复习进度也一并删除，不可恢复）。

        Args:
            word: 要删除的英文单词
        """
        try:
            card = store.remove_word(api, word)
        except AppError as exc:
            return f"删除失败：{exc.message}"
        return f"已从生词本移除「{card.get('word') or word}」（含复习进度）。"

    def list(prefix: str = "", limit: int = 20) -> str:  # noqa: A001 - 工具名固定
        """列出词表（按单词字典序；可选前缀筛选），含每词的学习状态。

        Args:
            prefix: 可选，只看以该前缀开头的词（大小写不敏感）
            limit: 最多列几个词，默认 20
        """
        store.ensure_seeded_safely(api)
        try:
            cards, total = store.list_words(api, prefix=prefix, limit=limit)
        except AppError as exc:
            return f"读取生词本失败：{exc.message}"
        clean_prefix = str(prefix or "").strip()
        if total == 0:
            if clean_prefix:
                return f"生词本里没有以「{clean_prefix}」开头的词。"
            return "生词本里还没有词，先用 english_wordbook_add 加一个吧。"
        scope = f"（前缀「{clean_prefix}」）" if clean_prefix else ""
        lines = [f"生词本共 {total} 个词{scope}，显示前 {len(cards)} 个："]
        lines.extend(_word_line(index, card) for index, card in enumerate(cards, start=1))
        if any(store.card_status(card) == store.STATUS_MASTERED for card in cards):
            lines.append(
                "（已掌握的词默认毕业、不再自动复习；想重学可以调用 "
                "english_wordbook_reopen。）"
            )
        return "\n".join(lines)

    def goal(goal: int = -1, new_limit: int = -1) -> str:
        """查看或修改每日目标：总学习目标与每日新词上限（**本设备**设置，可随时调整）。

        Args:
            goal: 每日目标词数（1~100）；不传或 -1 表示不修改
            new_limit: 每日新词上限（0~50）；不传或 -1 表示不修改
        """
        try:
            if goal == -1 and new_limit == -1:
                data = store.stats_data(api)
                return (
                    f"本设备每日目标 {data['goal']} 个词，每日新词上限 "
                    f"{data['new_limit']} 个；今天已完成 {data['reviewed_today']} 个"
                    f"（还差 {data['goal_remaining']} 个），今日新学 "
                    f"{data['new_today']} 个，待复习 {data['due_today']} 个，"
                    f"已掌握 {data['mastered_today']} 个。"
                )
            changed = store.set_daily_settings(
                api,
                goal=None if goal == -1 else goal,
                new_limit=None if new_limit == -1 else new_limit,
            )
        except AppError as exc:
            if goal == -1 and new_limit == -1:
                return f"读取每日设置失败：{exc.message}"
            return f"设置每日目标失败：{exc.message}"
        return (
            f"已更新本设备每日设置：每日目标 {changed['goal']} 个词，"
            f"每日新词上限 {changed['new_limit']} 个。"
        )

    return [
        _guard("添加")(add),
        _guard("读取待复习词")(due),
        _guard("记录复习")(review),
        _guard("读取统计")(stats),
        _guard("读取复习会话")(session),
        _guard("删除")(remove),
        _guard("读取生词本")(list),
        _guard("设置每日目标")(goal),
        _guard("重学")(reopen),
    ]
