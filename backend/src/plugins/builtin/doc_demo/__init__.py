"""doc_demo：只依据项目文档写的 C2 声明式页面示例插件。

只使用 Python 标准库，不 import 主程序模块，也不做网络请求或用户数据读写。
因此它只依赖文档写明的插件契约，不依赖宿主内部实现。

文档依据（本次只阅读了 docs/ 下的文档）：
- docs/plugins/plugin-c2-page-api.md：api.page 签名、组件白名单、动态数据绑定、只读接口
- docs/plugins/plugin-nav.md：页面如何进入左侧「插件页面」分组、图标白名单
- docs/plugins/plugin-development.md：manifest、权限、外部插件最小目录
- docs/plugins/plugin-sandbox-isolation.md：explicit 插件在子进程中运行、可用 API 子集

装好后可访问：
- 页面：/plugins/doc_demo/page/demo
- 自检：GET /api/v1/plugins/doc_demo/info
- 页面数据源：GET /api/v1/plugins/doc_demo/board
"""

import json
from pathlib import Path

PLUGIN = {
    "default_enabled": True,
    "id": "doc_demo",
    "name": "文档演示插件（内置）",
    "description": "按文档从零写的 C2 声明式页面示例：侧栏入口、动态列表与自检按钮。",
}

_PLUGIN_DIR = Path(__file__).resolve().parent

# 静态资源跟着插件代码走（不是用户数据，不写 api.data_dir）。
_MANIFEST = json.loads((_PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
_CONTENT = json.loads((_PLUGIN_DIR / "content.json").read_text(encoding="utf-8"))

_VERSION = str(_MANIFEST.get("version", "unknown"))


def _tips() -> list:
    """把 content.json 的提示整理成动态列表需要的记录数组。"""
    tips = []
    for item in _CONTENT.get("tips", []):
        if not isinstance(item, dict):
            continue
        tips.append(
            {
                "title": str(item.get("title", "")),
                "detail": str(item.get("detail", "")),
                "tag": str(item.get("tag", "")),
            }
        )
    return tips


def info() -> dict:
    """GET /api/v1/plugins/doc_demo/info：页面按钮调用的自检接口。"""
    return {
        "plugin": PLUGIN["id"],
        "ok": True,
        "version": _VERSION,
        "page": "demo",
        "tips": len(_tips()),
    }


def board() -> dict:
    """GET /api/v1/plugins/doc_demo/board：页面 stat / list 的只读数据源。"""
    tips = _tips()
    return {"ok": True, "total": len(tips), "items": tips}


def register(api) -> None:
    # C2 的页面数据源与按钮目标都必须是本插件已注册的路由；
    # 文档要求路由在 register() 内同步注册完，不能等 register() 返回后再补。
    api.route("/info", info, methods=("GET",))
    api.route("/board", board, methods=("GET",))

    api.page(
        "demo",
        {
            "type": "grid",
            "columns": 1,
            "children": [
                {"type": "heading", "text": _CONTENT["heading"], "level": 2},
                {"type": "text", "text": _CONTENT["intro"]},
                {
                    "type": "stat",
                    "source": {"route": "/board", "method": "GET"},
                    "value_path": "total",
                    "label": "内置提示条数",
                },
                {
                    "type": "list",
                    "source": {
                        "route": "/board",
                        "method": "GET",
                        "items_path": "items",
                        "total_path": "total",
                    },
                    "empty": "插件没有返回任何提示。",
                    "item": {
                        "title": "title",
                        "subtitle": "detail",
                        "badge": "tag",
                    },
                },
                {
                    "type": "button",
                    "label": "运行自检：GET /info",
                    "action": {
                        "type": "route",
                        "path": f"/api/v1/plugins/{PLUGIN['id']}/info",
                        "method": "GET",
                    },
                },
            ],
        },
        title="演示页",
        icon="note",
    )
