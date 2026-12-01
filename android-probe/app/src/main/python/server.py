"""Android 上的最小 FastAPI 服务：验证「Python 后端跑在 APK 里」这条路。

只做三件事：
1. 起一个 HTTP 服务（127.0.0.1:17777，只监听本地）
2. /health —— 给 WebView 和调试用
3. /api/v1/rag/search —— **返回假向量结果**（Android 上没有 onnxruntime/chromadb，
   这里用确定性 hash 造向量 + 关键词命中，先把链路跑通）

真正的后端（23K 行）接进来时，这个文件会被替换成 `from src.main import app`，
并按 platform 判断切换 rag / parser 的实现。
"""

import json
import logging
import os
import threading
import time
import zlib

from fastapi import FastAPI, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pathlib import Path

logger = logging.getLogger("zhishi.android")

# 端口：WebView 直接加载这个地址，所以必须是本机回环。
# 用环境变量覆盖只是为了本地调试（桌面端 17777 常被真后端占着）。
PORT = int(os.environ.get("ZHISHI_ANDROID_PORT") or 17777)

app = FastAPI(title="知拾 · Android 本地后端")

# WebView 的 origin 是 http://127.0.0.1:17777（同源），正常不需要 CORS；
# 这里放开是为了调试时能从别的端口访问（正式版应删掉）。
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

_STARTED_AT = time.time()


# ---- 假向量：确定性 hash → 固定维度浮点数组 ----
#
# 为什么用 hash 而不是随机：同样的文本要得到同样的向量，
# 否则「索引时算一次、检索时再算一次」会永远匹配不上。
_FAKE_DIM = 128


def fake_embed(text: str) -> list[float]:
    """把文本映射成 128 维确定性向量（纯 hash，无语义）。"""
    text = (text or "").strip()
    values = []
    for i in range(_FAKE_DIM):
        # 用 crc32 保证跨进程/跨次运行一致（Python 的 hash() 带随机盐）
        seed = zlib.crc32(f"{i}:{text}".encode("utf-8")) & 0xFFFFFFFF
        values.append((seed / 0xFFFFFFFF) * 2 - 1)  # 归一到 [-1, 1]
    norm = sum(v * v for v in values) ** 0.5 or 1.0
    return [v / norm for v in values]


@app.get("/health")
def health() -> dict:
    """WebView 起来后先打这个，确认服务活着。"""
    return {
        "status": "ok",
        "platform": "android",
        "python": os.sys.version.split()[0],
        "uptime_seconds": round(time.time() - _STARTED_AT, 1),
        "vector_backend": "fake",  # 明确告诉前端：这是假向量
    }


# ---- 让前端能走完启动流程的最小 mock ----
#
# 前端启动顺序：checkServer(/health) → authApi.status() → profileApi.get()
# 真后端接进来时这几个函数会被删掉（`from src.main import app` 自带真实实现）。


@app.get("/api/v1/auth/status")
def auth_status() -> dict:
    """假装已经登录：跳过 setup / login，直接进主界面。"""
    return {"configured": True, "authenticated": True, "username": "本地用户"}


@app.get("/api/v1/me/profile")
def me_profile() -> dict:
    """用户资料：给前端一个能用的默认值。"""
    return {
        "nickname": "本地用户",
        "role": None,
        "goal": None,
        "onboarding_status": "completed",  # 跳过新手引导
        "tina_style": "default",
        "study_tier": "balanced",
        "task_max_daily_count": None,
        "task_max_study_minutes": None,
    }


@app.get("/api/v1/system/mineru")
def system_mineru() -> dict:
    """MinerU 设置：Android 上没有，返回未安装状态。"""
    return {
        "available": False,
        "installed": False,
        "mode": "api",
        "api_token": "",
        "api_base": "https://mineru.net",
    }


@app.get("/api/v1/rag/search")
def rag_search(
    query: str = Query(..., description="检索词"),
    top_k: int = Query(5, ge=1, le=50),
) -> dict:
    """假向量检索：算 query 的假向量，和一个固定的假语料比余弦相似度。

    返回结构和真接口保持一致，前端不用改。真正接进来时把这个函数体换成
    `rag_service.search_documents(...)` 即可。
    """
    q_vec = fake_embed(query)

    # 固定的一小撮假语料（够验证链路，不需要真数据）
    corpus = [
        "矩阵的秩等于行阶梯形矩阵中非零行的个数",
        "行列式为零说明向量组线性相关",
        "特征值与特征向量满足 Ax=λx",
        "若函数在某点可导，则在该点连续",
        "数列收敛的必要条件是有界",
    ]
    scored = []
    for text in corpus:
        vec = fake_embed(text)
        score = sum(a * b for a, b in zip(q_vec, vec))
        scored.append({"text": text, "score": round(score, 6)})
    scored.sort(key=lambda x: x["score"], reverse=True)

    return {
        "query": query,
        "backend": "fake",
        "note": "Android 上没有 onnxruntime/chromadb，这里返回确定性 hash 向量 + 假语料",
        "dim": _FAKE_DIM,
        "results": scored[:top_k],
    }


@app.get("/api/v1/rag/embed")
def rag_embed(text: str = Query(..., description="要向量化的文本")) -> dict:
    """假向量接口：返回固定维度的确定性向量（前 8 位方便肉眼对比）。"""
    vec = fake_embed(text)
    return {
        "text": text,
        "backend": "fake",
        "dim": _FAKE_DIM,
        "vector": vec,
        "preview": [round(v, 4) for v in vec[:8]],
    }


def start_server() -> None:
    """在后台线程里起 uvicorn（Android 主线程不能被阻塞）。

    Chaquopy 的 Python 跑在独立线程，uvicorn 自己的事件循环在这里是安全的。
    """
    import uvicorn

    # 前端 dist 由 CI 复制到 python/web/（Chaquopy 会把 python/ 下的文件一起打进 APK
    # 并提取到文件系统，所以 StaticFiles 能按普通目录读）。
    # 挂载放在所有 /api 路由之后：FastAPI 按注册顺序匹配，"/" 兜底不会盖住 /api。
    web_dir = Path(__file__).parent / "web"
    if web_dir.is_dir():
        app.mount("/", StaticFiles(directory=str(web_dir), html=True), name="web")
        logger.info("前端已挂载：%s", web_dir)
    else:
        logger.warning("没有前端产物（%s），只提供 API", web_dir)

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
