"""E3 进程隔离测试插件：崩溃 / 卡死 / 宿主模块探测 / 数据代理。

这个插件在**子进程**里运行（trust=explicit / allow_unsigned）。它故意做几件
宿主必须能扛住的事：

- ``GET /crash``：``os._exit(7)`` 直接杀自己 → 宿主 reader 线程标 failed，其它插件正常；
- ``GET /hang``：``sleep(30)`` → 宿主 5s 调用超时后杀子进程并标 failed；
- ``GET /probe``：探测 ``import src.core.database`` / ``src.core.config``。
  子进程里 ``src`` 只是空壳包（只提供 ``src.core.errors.AppError``），所以这两条
  必须 ModuleNotFoundError —— 插件拿不到宿主 Session / DB。
- ``POST /data`` / ``POST /state``：``api.data`` / ``api.state`` 经 JSON-RPC 回到
  宿主执行（子进程没有数据库连接）。
- 工具 ``sandbox_echo`` / ``sandbox_slow``：验证工具调用也走同一条 RPC 与超时。

注意：``from src.core.errors import AppError`` 是**兼容老示例**的写法，运行器注入的
``src.core.errors`` shim 提供最小 AppError；要显式表达沙箱语义用 ``plugin_sdk``。
"""

import os
import time

import plugin_sdk
from src.core.errors import AppError

PLUGIN = {
    "id": "sandbox-demo",
    "name": "沙箱隔离演示",
    "version": "0.1.0",
    "description": "E3 进程隔离测试插件",
}


def register(api) -> None:
    api.log.info("sandbox-demo register in pid=%s", os.getpid())

    def ping():
        """GET /api/v1/plugins/sandbox-demo/ping"""
        return {"ok": True, "pid": os.getpid(), "mode": "sandbox"}

    def boom():
        """GET /api/v1/plugins/sandbox-demo/boom → 418 + code"""
        raise AppError("插件主动报错", status_code=418, code="PLUGIN_DEMO_BOOM")

    def crash():
        """GET /api/v1/plugins/sandbox-demo/crash → 子进程直接退出（无回包）"""
        os._exit(7)

    def hang():
        """GET /api/v1/plugins/sandbox-demo/hang → 卡死 30s，宿主应 5s 超时"""
        time.sleep(30)
        return {"ok": True}

    def probe():
        """GET /api/v1/plugins/sandbox-demo/probe → 宿主业务模块不可 import"""
        result: dict = {}
        for name, module in (
            ("src.core.database", "src.core.database"),
            ("src.core.config", "src.core.config"),
            ("src.plugins.registry", "src.plugins.registry"),
        ):
            try:
                __import__(module)
                result[name] = "imported"
            except Exception as exc:  # noqa: BLE001 - 探针：把失败类型报给测试
                result[name] = type(exc).__name__
        result["sdk_version"] = plugin_sdk.__version__
        result["cwd"] = os.getcwd()
        return result

    def data_roundtrip(body: dict | None = None):
        """POST /data：api.data 经 RPC 回宿主读写（需要登录）。"""
        key = str((body or {}).get("key") or "k")
        try:
            api.data.set("sandbox", key, {"v": "sandbox", "pid": os.getpid()})
            return {"ok": True, "value": api.data.get("sandbox", key)}
        except AppError as exc:
            return {"ok": False, "error": exc.message, "code": exc.code}

    def state_roundtrip(body: dict | None = None):
        """POST /state：api.state 经 RPC 回宿主读写（需要登录）。"""
        try:
            api.state.set("boot", {"n": 1, "pid": os.getpid()})
            return {"ok": True, "value": api.state.get("boot")}
        except AppError as exc:
            return {"ok": False, "error": exc.message, "code": exc.code}

    def data_dir_info():
        """GET /data-dir：api.data_dir 由宿主下发（子进程拿到的是真实用户目录）。"""
        try:
            path = api.data_dir
            return {"ok": True, "dir": str(path), "exists": path.exists()}
        except AppError as exc:
            return {"ok": False, "error": exc.message, "code": exc.code}

    def echo_tool(text: str) -> str:
        """回显文本（沙箱工具示例）。

        Args:
            text: 要回显的文本
        """
        return f"sandbox-echo:{text}"

    def slow_tool(text: str) -> str:
        """故意卡 30s 的工具（宿主 5s 超时）。

        Args:
            text: 原样返回的文本
        """
        time.sleep(30)
        return text

    api.route("/ping", ping)
    api.route("/boom", boom)
    api.route("/crash", crash)
    api.route("/hang", hang)
    api.route("/probe", probe)
    api.route("/data", data_roundtrip, methods=("POST",))
    api.route("/state", state_roundtrip, methods=("POST",))
    api.route("/data-dir", data_dir_info)
    api.tool(echo_tool)
    api.tool(slow_tool)
    api.prompt("chat", "system", "append", "沙箱插件的提示词片段（explicit 应被宿主信任门丢弃）")
    api.page("demo", {"type": "text", "text": "沙箱插件的 C2 页面"})
