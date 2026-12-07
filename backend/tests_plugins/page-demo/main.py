"""C2 声明式页面 + 宿主组件 + 宿主扩展槽的示例插件（后端测试用，也可装进真实实例看效果）。

- ``api.page("demo", ...)``：声明一个页面，前端路由
  ``/plugins/page-demo/page/demo`` 用内置组件渲染
- ``api.page("dynamic", ...)``：C2 动态数据绑定示例——``stat`` / ``list`` 组件用
  ``source`` 从本插件自己的 ``GET /items`` 拉数据，前端负责加载/空/错误态
- ``api.page("split", ...)``：左栏 ``host: tina.chat``（嵌 Tina 对话），右栏插件内容；
  按钮用 ``{"type": "host", ..., "method": "send", "args": {...}}`` 把消息 +
  上下文交给 Tina（本轮有效）
- ``api.extensions("quiz.question.detail", [...])``：往题目详情页的槽位塞两张卡片
- ``api.route("/stats", ...)`` / ``api.route("/items", ...)``：页面上的按钮通过
  ``{"type": "route", "path": "/api/v1/plugins/page-demo/stats"}`` 调用它；
  ``/items`` 是动态列表页的数据源

注意：页面/扩展槽的声明是**注册阶段**做的（register 里直接调），不是请求时；
数据只在内存，插件停用/卸载后页面和槽位数据一起消失。
"""

PLUGIN = {
    "id": "page-demo",
    "name": "页面与扩展演示",
    "version": "0.2.0",
    "description": "C2 页面 + 扩展槽示例",
}


def register(api):
    def stats():
        """页面按钮调用的接口：返回一段 JSON，前端展示在按钮下面。"""
        return {
            "ok": True,
            "message": "hello from page-demo",
            "pages": [page["name"] for page in api.pages],
        }

    def items():
        """动态列表页的数据源：记录数组 + 统计字段 + 分页游标。

        ``stat`` 用 ``value_path="count"``，``list`` 用 ``items_path="items"``；
        字段名可以自由取，页面声明里写清路径即可。
        """
        return {
            "ok": True,
            "count": 3,
            "items": [
                {"word": "abandon", "meaning": "放弃；抛弃", "phonetic": "/əˈbændən/"},
                {"word": "benefit", "meaning": "益处；受益", "phonetic": "/ˈbenɪfɪt/"},
                {"word": "curious", "meaning": "好奇的", "phonetic": "/ˈkjʊəriəs/"},
            ],
            "next_cursor": None,
        }

    api.route("/stats", stats)
    api.route("/items", items)

    # ---- 一个完整页面：用到全部基础组件 ----
    api.page(
        "demo",
        {
            "type": "grid",
            "columns": 1,
            "children": [
                {"type": "heading", "text": "页面与扩展演示", "level": 2},
                {
                    "type": "text",
                    "text": "这个页面完全由插件用声明式组件树描述，主程序负责渲染，插件没有注入任何 JS。",
                },
                {
                    "type": "card",
                    "title": "声明式页面（C2）",
                    "text": "组件白名单：heading / text / card / list / button / link / grid / divider。",
                    "children": [
                        {
                            "type": "list",
                            "items": [
                                "后端在注册阶段严格校验组件与属性",
                                "前端按组件树渲染，样式与原生一致",
                                "按钮只能调用插件自己注册的接口",
                            ],
                        }
                    ],
                },
                {"type": "divider"},
                {
                    "type": "button",
                    "label": "调用插件接口 /stats",
                    "action": {
                        "type": "route",
                        "path": "/api/v1/plugins/page-demo/stats",
                        "method": "GET",
                    },
                },
                {"type": "link", "label": "回到题库", "href": "/quiz"},
            ],
        },
        title="页面演示",
        icon="layout",
    )

    # ---- 动态数据页：stat / list 从本插件自己的接口拉数据（C2 动态绑定）----
    # 页面只声明「去哪个接口、取哪个字段」，前端负责 fetch、加载/空/错误态和重试；
    # source.route 必须是本插件已注册的相对路径（registry 加载后会校验，缺失只降级
    # 这一页）。item 映射把记录字段映射到 title/subtitle/badge 三个展示位。
    api.page(
        "dynamic",
        {
            "type": "grid",
            "columns": 1,
            "children": [
                {"type": "heading", "text": "动态数据演示", "level": 2},
                {
                    "type": "text",
                    "text": (
                        "下面的统计和列表不是写死的：页面声明 source 指向本插件的 "
                        "GET /items，前端同源拉取后按 items_path / value_path 渲染。"
                        "接口失败时显示错误态和重试按钮，字段过长会截断。"
                    ),
                },
                {
                    "type": "stat",
                    "source": {"route": "/items", "method": "GET"},
                    "value_path": "count",
                    "label": "示例条目",
                },
                {
                    "type": "list",
                    "source": {
                        "route": "/items",
                        "method": "GET",
                        # GET /items 不读 query 参数，这里演示 params 的写法（会被拼成
                        # ?limit=100）；total_path 让页面显示「共 N 条，已显示前 M 条」。
                        "params": {"limit": "100"},
                        "items_path": "items",
                        "total_path": "count",
                    },
                    "empty": "接口这次没有返回任何条目",
                    "item": {
                        "title": "word",
                        "subtitle": "meaning",
                        "badge": "phonetic",
                    },
                },
            ],
        },
        title="动态数据",
        icon="layout",
    )

    # ---- split 页面：左侧嵌宿主组件 Tina 对话，右侧插件自己的内容 ----
    # 需要 host_ui 权限；外部插件还要安装台账 trust=verified/official 才会保留
    # 这一页（否则 registry 加载时降级移除，见 plugins/registry.py）。
    api.page(
        "split",
        {
            "type": "split",
            "ratio": 0.46,
            "left": {
                "type": "host",
                "component": "tina.chat",
                "props": {
                    "compact": True,
                    "placeholder": "问 Tina 关于这个词的问题…",
                    # 面板默认上下文：用户在面板里手打消息也会带上
                    "context": {"word": "apple", "source": "page-demo"},
                },
            },
            "right": {
                "type": "grid",
                "columns": 1,
                "children": [
                    {"type": "heading", "text": "插件内容", "level": 2},
                    {
                        "type": "text",
                        "text": "左边是本插件页面嵌入的 Tina 对话。点下面的按钮，会把「这个词」和上下文一起交给 Tina——只影响本轮，不会变成用户消息。",
                    },
                    {
                        "type": "card",
                        "title": "把上下文传给 Tina",
                        "text": "按钮动作只允许 host 动作调用宿主组件；插件决定发什么文字、带什么 context。",
                        "children": [
                            {
                                "type": "button",
                                "label": "让 Tina 看 apple",
                                "action": {
                                    "type": "host",
                                    "component": "tina.chat",
                                    "method": "send",
                                    "args": {
                                        "text": "帮我看看 apple 这个词",
                                        "context": {
                                            "word": "apple",
                                            "note": "来自 page-demo split 页面",
                                        },
                                    },
                                },
                            }
                        ],
                    },
                ],
            },
        },
        title="Tina 分栏",
        icon="layout",
    )

    # ---- 题目详情页的扩展槽：前端挂载在 QuizQuestionDetailPage ----
    api.extensions(
        "quiz.question.detail",
        [
            {
                "id": "word-tip",
                "title": "生词提示（来自插件）",
                "text": "题目里的生词会被插件整理成便携卡片，展示在详情页底部。",
            },
            {
                "id": "extra-practice",
                "title": "拓展练习",
                "text": "同一知识点的变式题由插件生成。",
                "links": [
                    {"label": "打开插件页面", "href": "/plugins/page-demo/page/demo"},
                    {"label": "去题库", "href": "/quiz"},
                ],
            },
        ],
    )
