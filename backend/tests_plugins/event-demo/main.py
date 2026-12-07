"""F10 生命周期钩子 + 业务事件的示例插件（后端测试用，也可装进真实实例看效果）。

- ``@api.on_install`` / ``@api.on_uninstall``：安装成功后、卸载（删代码/数据前）
  往插件日志和 ``api.data_dir`` 写一行记录；卸载钩子执行时 data/ 还在，能写完
  收尾文件再被清理。
- ``@api.on_event("document.imported")``：订阅文档解析完成事件（需要 manifest
  声明 ``events`` 权限），收到后写插件日志 + 往 data/ 追加事件记录。

插件日志可在「设置 → 插件 → event-demo → 日志」查看
（``GET /api/v1/system/plugins/{id}/logs``）。
"""

PLUGIN = {
    "id": "event-demo",
    "name": "生命周期与事件演示",
    "version": "0.1.0",
    "description": "F10 生命周期 + 业务事件示例",
}

#: data/ 下的事件记录文件名（演示「钩子内可写 data_dir/state」）
TRACE_FILE = "events.log"


def _write_trace(api, line: str) -> None:
    """往插件自己的 data_dir 追加一行；失败只写日志，不影响生命周期/业务主流程。"""
    try:
        path = api.data_dir / TRACE_FILE
        with path.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except Exception as exc:  # noqa: BLE001 - 示例插件也不该拖垮主流程
        api.log.warning("写 %s 失败：%s", TRACE_FILE, exc)


def register(api) -> None:
    @api.on_install
    def on_install(ctx):
        line = (
            f"install plugin={ctx.get('plugin_id')} version={ctx.get('version')} "
            f"first_install={ctx.get('first_install')} upgraded={ctx.get('upgraded')}"
        )
        _write_trace(api, line)
        api.log.info("生命周期 install：%s", line)

    @api.on_uninstall
    def on_uninstall(ctx):
        # 卸载钩子在删除代码/数据**之前**执行：data_dir 还在，可以写收尾文件
        line = (
            f"uninstall plugin={ctx.get('plugin_id')} "
            f"data_dir_exists={ctx.get('data_dir_exists')} data_dir={ctx.get('data_dir')}"
        )
        _write_trace(api, line)
        api.log.info("生命周期 uninstall：%s", line)

    @api.on_event("document.imported")
    def on_document_imported(payload):
        line = (
            f"event={payload.get('event')} schema={payload.get('schema_version')} "
            f"document_id={payload.get('document_id')} "
            f"page_count={payload.get('page_count')}"
        )
        _write_trace(api, line)
        api.log.info("收到业务事件：%s", line)
