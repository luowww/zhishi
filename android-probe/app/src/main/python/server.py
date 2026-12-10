"""Android 入口：准备好环境 → 起**真后端**（backend/src/main.py 的 app）。

和之前那个 mock 版本的区别：这里 `from src.main import app`，跑的是 152 个真接口。

启动顺序很关键（config 是模块级单例，import 时就加载）：
1. 设 ZHISHI_ANDROID=1 + ZHISHI_ANDROID_DATA（可写目录）
2. 写一份 config.yml（数据库 / storage 指向 app 私有目录）
3. 设 ZHISHI_CONFIG 指向它
4. 才能 import src.main

在 Android 上装不了的包（chromadb / fastembed / pymupdf）都是**函数内延迟导入**，
所以启动不受影响；真正用到时才走 platform 分支降级。
"""

import json
import logging
import os
import threading
import time
from pathlib import Path

logger = logging.getLogger("zhishi.android")

# 端口：WebView 直接加载这个地址，所以必须是本机回环。
# 用环境变量覆盖只是为了本地调试（桌面端 17777 常被真后端占着）。
PORT = int(os.environ.get("ZHISHI_ANDROID_PORT") or 17777)

_STARTED_AT = time.time()


def _default_zhixu_base() -> str:
    """构建时注入的云端地址（CI 写 ``_build_config.py``），没有就用本机默认。

    探测包要在**任何设备**上装完即用，而云端地址只存在 config.yml 里、
    App 内又没有入口可改（``/setup`` 改的是本地后端地址）。所以让 CI 在打包时
    把测试服务器地址写进 ``_build_config.py``，首启生成的 config.yml 就带上它。
    """
    try:
        from _build_config import ZHIXU_BASE_URL  # type: ignore

        value = str(ZHIXU_BASE_URL or "").strip()
        if value:
            return value
    except Exception:  # noqa: BLE001 — 没有这个模块是正常情况
        pass
    return "http://127.0.0.1:8765"


def _prepare_env() -> Path:
    """在 import 真后端之前把路径和环境变量准备好。返回可写数据目录。"""
    # Chaquopy 会把这个环境变量设成 /data/data/<pkg>/files
    home = os.environ.get("ANDROID_PRIVATE") or os.environ.get("HOME") or str(Path.home())
    data_dir = Path(home) / "zhishi"
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / "storage").mkdir(parents=True, exist_ok=True)
    (data_dir / "storage" / "images").mkdir(parents=True, exist_ok=True)

    config_yml = data_dir / "config.yml"
    if not config_yml.is_file():
        config_yml.write_text(
            "\n".join(
                [
                    f"database_url: sqlite:///{(data_dir / 'zhishi.db').as_posix()}",
                    f"storage_dir: {(data_dir / 'storage').as_posix()}",
                    f"image_base_dir: {(data_dir / 'storage' / 'images').as_posix()}",
                    "max_concurrency: 1",
                    "pdf_parse_policy: scanned_only",  # Android 上不走 MinerU
                    "zhixu:",
                    f"  base_url: {_default_zhixu_base()}",
                    "  timeout_seconds: 30",
                    "",
                ]
            ),
            encoding="utf-8",
        )

    # 必须在 import src.* 之前设好
    os.environ["ZHISHI_ANDROID"] = "1"
    os.environ["ZHISHI_ANDROID_DATA"] = str(data_dir)
    os.environ["ZHISHI_CONFIG"] = str(config_yml)

    # tina 的 logger 初始化时会 `os.makedirs("logs")` —— 相对路径！
    # Android 的当前工作目录是只读的 APK 安装目录，会抛
    # OSError: [Errno 30] Read-only file system: 'logs'。
    # 切到 app 私有目录，顺带让所有相对路径写入都落在这里。
    os.chdir(data_dir)
    return data_dir


_DATA_DIR = _prepare_env()
logger.info("Android 数据目录：%s", _DATA_DIR)

# ---- 现在可以 import 真后端了 ----
from src.main import app  # noqa: E402

logger.info("真后端已加载：%d 条路由", len(app.routes))


# 移除真后端先注册的 /health，让下方的 Android 平台 /health 生效而不被遮蔽
app.router.routes[:] = [
    r for r in app.router.routes if getattr(r, "path", None) != "/health"
]


@app.get("/health")
def health() -> dict:
    """WebView 起来后先打这个，确认服务活着（真后端也有 /health，这里补平台信息）。"""
    return {
        "status": "ok",
        "platform": "android",
        "python": os.sys.version.split()[0],
        "uptime_seconds": round(time.time() - _STARTED_AT, 1),
        "routes": len(app.routes),
    }


# 注意：真后端的 SPA catch-all 注册在 /health 之前，单纯 append 一个
# @app.get("/health") 会被 catch-all 抢先命中并返回 404。用中间件在路由匹配前
# 直接回健康检查，保证 Android 启动探测一定能通。
from fastapi import Request
from fastapi.responses import JSONResponse


@app.middleware("http")
async def android_health_middleware(request: Request, call_next):
    if request.url.path == "/health":
        return JSONResponse(health())
    return await call_next(request)


def start_server() -> None:
    """在后台线程里起 uvicorn（Android 主线程不能被阻塞）。"""
    import uvicorn

    config = uvicorn.Config(
        app,
        host="127.0.0.1",  # 只监听回环：外部应用访问不到
        port=PORT,
        log_level="info",
        access_log=True,
    )
    server = uvicorn.Server(config)
    logger.info("知拾 Android 后端启动中：http://127.0.0.1:%s", PORT)
    server.run()


def start_in_thread() -> str:
    """给 Kotlin 调的入口：起线程，立刻返回一句状态（不阻塞）。"""
    thread = threading.Thread(target=start_server, name="zhishi-uvicorn", daemon=True)
    thread.start()
    return json.dumps({"port": PORT, "url": f"http://127.0.0.1:{PORT}"})


if __name__ == "__main__":
    start_server()
