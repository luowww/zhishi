PLUGIN = {"id": "hello-log", "name": "日志示例"}


def register(api) -> None:
    api.log.info("hello world")
    api.log.info("hello world from %s v0.1.0", PLUGIN["id"])

    def ping():
        """GET /api/v1/plugins/hello-log/ping"""
        return {"ok": True, "reply": "hello world"}

    api.route("/ping", ping)
