"""可信认知网络（tcn）核心插件：知拾 C 端学情诊断后端。

按《TCN_COGNITIVE_BACKEND_HANDOFF.md》实现：
- 只读：summary / gaps / vulnerabilities / lvr / graph / node / footprint-graph；
- 同步：sync-status / check；verify（Tina 核验写回）；
- 事件：订阅本地 answer.graded → 异步队列 → TCN predict（幂等、账号隔离、停用即停）。
"""

from __future__ import annotations

from . import analytics, bridge, sync

PLUGIN = {
    "id": "tcn",
    "name": "可信认知网络",
    "description": "实时知识追踪与前置断点诊断，本地作答自动同步，学情与知识地图随作答更新",
    "default_enabled": True,
}


def register(api) -> None:
    def summary(only_user_related: bool = True, refresh: bool = False) -> dict:
        return analytics.get_summary(api, only_user_related=only_user_related, refresh=refresh)

    def gaps(domain: str | None = None, limit: int = 50, threshold: float = 0.6) -> dict:
        return analytics.get_gaps(api, domain=domain, limit=limit, threshold=threshold)

    def vulnerabilities(domain: str | None = None, limit: int = 50, threshold: float = 0.7) -> dict:
        return analytics.get_vulnerabilities(api, domain=domain, limit=limit, threshold=threshold)

    def lvr(domain: str | None = None, limit: int = 20) -> dict:
        return analytics.get_lvr(api, domain=domain, limit=limit)

    def graph(domain: str = "", only_visited: bool = False) -> dict:
        return analytics.get_graph(api, domain=domain, only_visited=only_visited)

    def node(node_id: str = "") -> dict:
        return analytics.get_node(api, node_id=node_id)

    def footprint_graph(include_cross: bool = True) -> dict:
        return analytics.get_footprint_graph(api, include_cross=include_cross)

    def sync_status(session_id: str | None = None) -> dict:
        return sync.sync_status(api, session_id=session_id)

    def check() -> dict:
        return sync.check(api)

    def verify(body: dict) -> dict:
        return sync.verify(api, body)

    def on_answer_graded(payload: dict) -> None:
        try:
            sync.handle_answer_graded(api, payload)
        except Exception:  # noqa: BLE001 - 事件处理不能影响判题
            pass

    api.route("/summary", summary, methods=("GET",))
    api.route("/gaps", gaps, methods=("GET",))
    api.route("/vulnerabilities", vulnerabilities, methods=("GET",))
    api.route("/lvr", lvr, methods=("GET",))
    api.route("/graph", graph, methods=("GET",))
    api.route("/node", node, methods=("GET",))
    api.route("/footprint-graph", footprint_graph, methods=("GET",))
    api.route("/sync-status", sync_status, methods=("GET",))
    api.route("/check", check, methods=("POST",))
    api.route("/verify", verify, methods=("POST",))

    api.on_event("answer.graded", on_answer_graded)
