"""生词本插件的 HTTP 接口（``api.route``）。

最终路径都是 ``/api/v1/plugins/english_wordbook/<path>``（前缀由
``registry.mount_routes`` 加）：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | ``/words?limit=&cursor=&status=`` | 按状态过滤 + 游标分页列出词卡，返回 ``{words, count, total, next_cursor, status}``；页面动态列表用 |
| GET | ``/stats`` | 每日学习闭环统计，至少含 ``{total, due_today, new_today, mastered_today, goal}`` |

``status`` 取值：``all``（默认，全部）/ ``due``（学过且到期）/ ``new``（还没学过）/
``mastered``（已掌握，毕业态）。``due`` 不包含已掌握的词——想重学请用
``english_wordbook_reopen`` 工具把它放回复习队列（P1-3 的产品决策）。
``limit`` 必须是正整数：``0`` / 负数 / 非数字返回可读错误（``WORDBOOK_LIMIT_INVALID``），
不再静默变成 1 条（P3-7）。``total`` 是**当前过滤条件**下的总数（``status=all`` 时等于
词本总数），页面用 ``total_path`` 显示「共 N 条，已显示前 M 条」。

**未登录契约（重要）**：真实 HTTP 路径下，``/api/v1/*`` 由 ``main.py`` 的
``_auth_guard`` 中间件在路由之前拦截，未登录返回 **HTTP 401**
``{"detail": "未登录"}``，根本到不了本模块的 handler。handler 里
``{ok: false, error}`` 的兜底只在**进程内直接调用 handler**（测试/调试）时可见。

``GET /words`` / ``GET /stats`` 是「真实入口」，会先做懒播种
（``store.ensure_seeded_safely``）：内置插件不走安装生命周期，示例词只能在这里补。
"""

from __future__ import annotations

from typing import Callable

from src.core.errors import AppError
from . import store


def _error(exc: AppError) -> dict:
    return {"ok": False, "error": exc.message, "code": exc.code}


def build_routes(api) -> list[tuple[str, Callable, tuple[str, ...]]]:
    """构造 ``(path, handler, methods)``，由 ``register()`` 逐个 ``api.route``。"""

    def list_words(limit: int = 20, cursor: str = "", status: str = "all") -> dict:
        """按状态过滤分页列出词卡（按 record_id 升序；cursor 传上一页的 next_cursor）。

        record_id 是单词的 hash，所以顺序不是字母序；需要按词排序请用
        ``english_wordbook_list`` 工具或客户端自己排。

        额外返回 ``total``：页面用 ``stat`` 显示统计、``list`` 只取一页时，
        用户能对照「共 N 条 / 当前显示前 M 条」，不会误以为词丢了（P2-2）。
        代价是一次全量扫描；生词本量级（几百到几千）可接受，与 /stats 同源同口径。
        """
        store.ensure_seeded_safely(api)
        try:
            clean_status = store.normalize_status(status)
            words, next_cursor = store.page_words(
                api, limit=limit, cursor=cursor, status=clean_status
            )
            if clean_status == "all":
                total = int(store.stats_data(api)["total"])
            else:
                total = store.count_words(api, status=clean_status)
        except AppError as exc:
            return _error(exc)
        return {
            "ok": True,
            "status": clean_status,
            "words": [
                {**card, "status": store.card_status(card)} for card in words
            ],
            "count": len(words),
            "total": total,
            "next_cursor": next_cursor,
        }

    def get_stats() -> dict:
        """每日学习闭环统计：``{total, due_today, new_today, mastered_today, goal, ...}``。

        ``due_today`` 是历史命名的兼容字段，实际是「学过且到期待复习」的数量。
        """
        store.ensure_seeded_safely(api)
        try:
            data = store.stats_data(api)
        except AppError as exc:
            return _error(exc)
        return {"ok": True, **data}

    def add_word_route(body: dict) -> dict:
        """从阅读/对话的词条浮窗把单词加入生词本（POST /words/add）。"""
        payload = body if isinstance(body, dict) else {}
        word = str(payload.get("word") or "").strip()
        meaning = str(payload.get("meaning") or "").strip()
        if not word or not meaning:
            return {"ok": False, "error": "word 和 meaning 必填"}
        try:
            card, existed = store.add_word(
                api,
                word,
                meaning,
                phonetic=str(payload.get("phonetic") or ""),
                example=str(payload.get("example") or ""),
            )
        except AppError as exc:
            return _error(exc)
        return {
            "ok": True,
            "existed": existed,
            "word": card.get("word", word),
            "meaning": card.get("meaning", meaning),
            "phonetic": card.get("phonetic", ""),
        }

    return [
        ("/words", list_words, ("GET",)),
        ("/words/add", add_word_route, ("POST",)),
        ("/stats", get_stats, ("GET",)),
    ]
