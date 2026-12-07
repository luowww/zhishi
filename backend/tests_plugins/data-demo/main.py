"""最小 api.data 示例：POST /put 写一条，GET /get 读回来。

注意：**不要在 register() 里调 api.data**——预加载阶段还没登录，
会抛 PLUGIN_DATA_NOT_LOGGED_IN。数据操作放在 route/事件里。
"""

PLUGIN = {"id": "data-demo", "name": "数据演示"}


def register(api):
    def put():
        api.data.set("demo", "k", {"v": 1})
        return {"ok": True}

    def get():
        return {"value": api.data.get("demo", "k")}

    api.route("/put", put, methods=("POST",))
    api.route("/get", get)
