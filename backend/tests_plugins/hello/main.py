"""最小外部插件（demo）：/ping 接口 + 一个工具 + 一个钩子。

放在插件目录根部，由 ``plugin.json`` 的 ``entry`` 指到这里。
外部插件的模块名会被加 ``zhishi_plugin_`` 前缀加载，所以这里**用相对导入互相引用**，
不要写 ``import main`` 之类的绝对导入。

注意：**工具函数所在模块不要写 `from __future__ import annotations`**
（Tina 用 inspect.signature 读真实类型生成 JSON Schema，推迟求值会让参数类型变成字符串）。
"""

# 改这个值可以验证「reload 拿到的是新代码」：装完后改文件 → POST /plugins/reload
REPLY = "pong-v1"


PLUGIN = {
    "id": "hello",
    "name": "问候",
    "description": "最小外部插件示例：/ping 接口、一个工具、一个钩子",
}


def ping() -> dict:
    """GET /api/v1/plugins/hello/ping"""
    return {"reply": REPLY, "plugin": PLUGIN["id"]}


def hello_who(name: str) -> str:
    """跟用户打个招呼（外部插件的工具示例）。

    Args:
        name: 用户的名字
    """
    return f"你好，{name}（来自外部插件 hello）"


def greet(payload: dict) -> dict:
    """钩子：题目要发给前端前挂一句问候。

    走 ``add_extension`` 往 ``extensions.hello`` 里塞数据；前端不认识这个键就不渲染，
    所以它只是「挂上了」，不影响主流程。
    """
    if not isinstance(payload, dict):
        return payload
    try:
        from src.plugins.hooks import add_extension
    except ImportError:  # 后端不是以 src.* 方式启动时，退化成手写合并
        extensions = payload.get("extensions")
        if not isinstance(extensions, dict):
            extensions = {}
        extensions["hello"] = {"greeting": "你好"}
        payload["extensions"] = extensions
        return payload
    return add_extension(payload, PLUGIN["id"], {"greeting": "你好"})


def register(api) -> None:
    api.route("/ping", ping)
    api.tool(hello_who)
    api.on("question.presented", greet)
    api.prompt_section("看到 hello 扩展时，跟用户打个招呼（这是外部插件 hello 的能力）。")
