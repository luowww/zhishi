"""生词本插件的 HTTP 接口（``api.route``）。

最终路径都是 ``/api/v1/plugins/english_wordbook/<path>``（前缀由
``registry.mount_routes`` 加）：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | ``/words?limit=&cursor=`` | 分页列出全部生词，返回 ``{words, count, total, next_cursor}``；页面动态列表用 |
| GET | ``/stats`` | 统计 ``{total, due_today, learned_today}`` |

**未登录契约（重要）**：真实 HTTP 路径下，``/api/v1/*`` 由 ``main.py`` 的
``_auth_guard`` 中间件在路由之前拦截，未登录返回 **HTTP 401**
``{"detail": "未登录"}``，根本到不了本模块的 handler。handler 里
``{ok: false, error}`` 的兜底只在**进程内直接调用 handler**（测试/调试）时可见。

``GET /words`` / ``GET /stats`` 是「真实入口」，会先做懒播种
（``store.ensure_seeded_safely``）：内置插件不走安装生命周期，示例词只能在这里补。
"""

from __future__ import annotations

from typing import Callable

from ....core.errors import AppError
from . import store


def _error(exc: AppError) -> dict:
    return {"ok": False, "error": exc.message, "code": exc.code}


def build_routes(api) -> list[tuple[str, Callable, tuple[str, ...]]]:
    """构造 ``(path, handler, methods)``，由 ``register()`` 逐个 ``api.route``。"""

    def list_words(limit: int = 20, cursor: str = "") -> dict:
        """分页列出全部生词（按 record_id 升序；cursor 传上一页的 next_cursor）。

        record_id 是单词的 hash，所以顺序不是字母序；需要按词排序请客户端自己排。

        额外返回 ``total``：页面用 ``stat`` 显示总词数、``list`` 只取一页时，
        用户能对照「共 N 条 / 当前显示前 M 条」，不会误以为词丢了（P2-2）。
        代价是一次全量扫描；生词本量级（几百到几千）可接受，与 /stats 同源同口径。
        """
        store.ensure_seeded_safely(api)
        try:
            words, next_cursor = store.page_words(api, limit=limit, cursor=cursor)
            total = int(store.stats_data(api)["total"])
        except AppError as exc:
            return _error(exc)
        return {
            "ok": True,
            "words": words,
            "count": len(words),
            "total": total,
            "next_cursor": next_cursor,
        }

    def get_stats() -> dict:
        """生词本统计：``{total, due_today, learned_today}``。

        ``due_today`` 是历史命名的兼容字段，实际是「所有已到期待复习数」。
        """
        store.ensure_seeded_safely(api)
        try:
            data = store.stats_data(api)
        except AppError as exc:
            return _error(exc)
        return {"ok": True, **data}

    return [
        ("/words", list_words, ("GET",)),
        ("/stats", get_stats, ("GET",)),
    ]
