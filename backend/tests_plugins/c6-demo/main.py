"""C6 示例插件：声明一个 ``{"type": "c6"}`` 页面，前端用 sandbox iframe 加载自带 bundle。

- ``api.page("demo", {"type": "c6", "bundle": "ui/index.html", ...})``：页面整块
  换成插件自己的 HTML/JS/CSS（bundle 在插件目录内，随安装包分发）；
- 同时保留一个普通 C2 页面 ``fallback``：bundle 文件丢失 / 插件不可信 / 浏览器
  不支持时，用户仍能打开说明页（降级不白屏）；
- 没有 C6 路由：v1 不给 iframe 调宿主接口，页面内的 ``fetch`` 也由 CSP
  ``connect-src 'none'`` 拦住；要数据和宿主交互请继续用 C2 页面/组件。

前端协议见 ``docs/plugins/plugin-c6-sdk.md``。
"""

PLUGIN = {
    "id": "c6-demo",
    "name": "C6 自定义界面演示",
    "version": "0.1.0",
    "description": "sandbox iframe + postMessage 示例",
}


def register(api):
    api.page(
        "demo",
        {
            "type": "c6",
            "bundle": "ui/index.html",
            "title": "C6 演示（sandbox iframe）",
            "height": 420,
        },
        title="C6 演示",
        icon="layout",
    )
    api.page(
        "fallback",
        {
            "type": "grid",
            "columns": 1,
            "children": [
                {"type": "heading", "text": "C6 演示的说明页", "level": 2},
                {
                    "type": "text",
                    "text": (
                        "这个插件的 demo 页用 C6（sandbox iframe）渲染自定义界面；"
                        "如果你看到这一页，说明自定义界面被降级或浏览器不支持 iframe。"
                        "依赖数据的普通界面请继续用 C2 声明式页面。"
                    ),
                },
            ],
        },
        title="C6 说明",
        icon="layout",
    )
