"""MinerU 扫描件解析服务。

支持两种模式（config.yml / 设置页）：
- local：懒拉起本机 mineru-api，POST /file_parse（同步）
- cloud：mineru.net 精准解析 API（申请上传链 → PUT → 轮询 → 下 zip）
"""

from __future__ import annotations

import io
import json
import logging
import os
import socket
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from pathlib import Path
from shutil import which
from typing import Callable, Iterator, Optional

import requests

from ..core.config import config
from ..core.errors import AppError

logger = logging.getLogger(__name__)


class MineruUnavailable(AppError):
    """本机 MinerU 未安装/未就绪（需要 OCR 但当前不可用）。"""


class ParseCancelled(Exception):
    """解析被主动取消（文档被删除）。

    只在分片边界检查，已经发出去的那一段会跑完；但下一段不会再发，
    也不会再花额度 —— 删了文档之后后台线程必须停下来。
    """


def _friendly_error(exc: BaseException) -> str:
    """网关 OCR 失败的说明（AppError 有 ``message``，其它用类型名兜底）。"""
    message = getattr(exc, "message", None)
    if isinstance(message, str) and message.strip():
        return message.strip()
    text = str(exc).strip()
    return text or type(exc).__name__


_BACKEND_DIR = Path(__file__).resolve().parent.parent.parent

DEFAULT_MINERU_PORT = 49683
MINERU_HOST = "127.0.0.1"
_CLOUD_POLL_INTERVAL = 3.0
_CLOUD_POLL_TIMEOUT = 1800
_CLOUD_MAX_PAGES = 200
_CLOUD_MAX_BYTES = 200 * 1024 * 1024
_CLOUD_APPLY_RETRIES = 3
_CLOUD_SEGMENT_RETRIES = 3
_CLOUD_DOWNLOAD_RETRIES = 5
_CLOUD_PUT_RETRIES = 3

#: 网关 OCR 单次请求的页数上限。zhixu 侧按整份 PDF 的页数扣当日额度，
#: 整本发送会让「>500 页的书」永远失败，所以按这个粒度分页请求再合并。
_GATEWAY_CHUNK_PAGES = max(
    1, min(100, int(os.environ.get("ZHISHI_OCR_CHUNK_PAGES") or 50))
)
#: 网关卡单段体积上限。固定 50 页在“图片特别多/文件结构异常”的页段会切出 60MB+，
#: 上游 MinerU 容易返回不完整页数或 502；按 30MB 再拆小，成功页段仍是 50 页。
_GATEWAY_CHUNK_MAX_BYTES = max(
    5 * 1024 * 1024,
    int(float(os.environ.get("ZHISHI_OCR_CHUNK_MB") or 30) * 1024 * 1024),
)

# 进程级 OCR 并发闸门：多个资料同时上传时，限制真正打到网关的 OCR 请求数，
# 避免 3 个资料 × 各自分片把网关/ MinerU 额度打爆；这里只排队，不丢任务。
_OCR_GLOBAL_CONCURRENCY = max(
    1, min(4, int(os.environ.get("ZHISHI_OCR_MAX_CONCURRENT") or 2))
)
_OCR_GLOBAL_SEM = threading.Semaphore(_OCR_GLOBAL_CONCURRENCY)


def _pdf_page_count(content: bytes) -> int:
    """PDF 页数：PyMuPDF 优先，装不上时退回 pypdf（纯 Python，Android 上有）。"""
    try:
        import fitz  # type: ignore

        doc = fitz.open(stream=content, filetype="pdf")
        try:
            return int(doc.page_count or 0)
        finally:
            doc.close()
    except Exception:  # noqa: BLE001 - 没装/读不了都退回 pypdf
        pass
    try:
        from pypdf import PdfReader

        return len(PdfReader(io.BytesIO(content)).pages)
    except Exception as e:  # noqa: BLE001
        raise AppError(f"无法读取 PDF: {e}") from e


def _extract_pdf_pages(content: bytes, start: int, end: int) -> bytes:
    """抽出 ``[start, end)`` 页（0-based）另存为一份小 PDF。"""
    try:
        import fitz  # type: ignore

        doc = fitz.open(stream=content, filetype="pdf")
        try:
            part = fitz.open()
            try:
                part.insert_pdf(doc, from_page=start, to_page=end - 1)
                return part.tobytes(deflate=True, garbage=3)
            finally:
                part.close()
        finally:
            doc.close()
    except Exception:  # noqa: BLE001 - Android 上没有 fitz，走 pypdf
        pass

    from pypdf import PdfReader, PdfWriter

    reader = PdfReader(io.BytesIO(content))
    writer = PdfWriter()
    for i in range(start, end):
        writer.add_page(reader.pages[i])
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _chunk_cache_path(cache_dir: Optional[Path], start: int, end: int) -> Optional[Path]:
    if cache_dir is None:
        return None
    return Path(cache_dir) / f"ocr_{start:05d}_{end:05d}.json"


def _load_chunk_cache(
    cache_dir: Optional[Path], start: int, end: int
) -> Optional[list[dict]]:
    """读回已完成的分段结果；没有/损坏都当未完成。"""
    path = _chunk_cache_path(cache_dir, start, end)
    if path is None or not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        pages = data.get("page_mds")
        return pages if isinstance(pages, list) and pages else None
    except Exception:  # noqa: BLE001
        logger.debug("分段缓存损坏，忽略：%s", path, exc_info=True)
        return None


def _save_chunk_cache(
    cache_dir: Optional[Path], start: int, end: int, page_mds: list[dict]
) -> None:
    """把一段 OCR 结果落盘。写失败不影响主流程（最多是不能续跑）。"""
    path = _chunk_cache_path(cache_dir, start, end)
    if path is None or not page_mds:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps({"page_mds": page_mds}, ensure_ascii=False), encoding="utf-8"
        )
    except Exception:  # noqa: BLE001
        logger.warning("分段 OCR 结果落盘失败（无法续跑）：%s", path, exc_info=True)


def _iter_split_pdf(
    content: bytes, *, max_pages: int, max_bytes: int
) -> Iterator[tuple[int, int, bytes]]:
    """**惰性**切分 PDF：一次只在内存里留一段，避免整本书的分段同时驻留。

    实测教训：600+ 页的书一次性把 3 段（每段 200 页）都切出来，平板上
    Python 内存直接顶到 OOM，App 被系统杀掉（第 4 段请求 499）。
    改成生成器后，调用方处理完一段就能把它释放掉。
    """
    n = _pdf_page_count(content)
    if n <= 0:
        raise AppError("PDF 没有可解析的页面")
    if n <= max_pages and len(content) <= max_bytes:
        yield (1, n, content)
        return

    # 整本只解析一次；pypdf 的 Reader 复用，避免每段都重新解析一遍文件
    reader = None
    extractor = None
    try:
        import fitz  # type: ignore

        doc = fitz.open(stream=content, filetype="pdf")

        def extractor(s0: int, e0: int) -> bytes:  # type: ignore[misc]
            part = fitz.open()
            try:
                part.insert_pdf(doc, from_page=s0, to_page=e0 - 1)
                return part.tobytes(deflate=True, garbage=3)
            finally:
                part.close()

    except Exception:  # noqa: BLE001 - Android 上没有 fitz，走 pypdf
        from pypdf import PdfReader, PdfWriter

        reader = PdfReader(io.BytesIO(content))

        def extractor(s0: int, e0: int) -> bytes:  # type: ignore[misc]
            writer = PdfWriter()
            for i in range(s0, e0):
                writer.add_page(reader.pages[i])
            buf = io.BytesIO()
            writer.write(buf)
            return buf.getvalue()

    emitted = 0

    def emit(s0: int, e0: int):
        nonlocal emitted
        if e0 <= s0:
            return
        data = extractor(s0, e0)
        if (e0 - s0) <= max_pages and len(data) <= max_bytes:
            emitted += 1
            yield (s0 + 1, e0, data)
            return
        if (e0 - s0) <= 1:
            raise AppError(
                f"第 {s0 + 1} 页单独仍超过云端 {max_bytes // (1024 * 1024)}MB 限制，"
                "请压缩扫描件后重试，或改用本地 MinerU"
            )
        mid = (s0 + e0) // 2
        yield from emit(s0, mid)
        yield from emit(mid, e0)

    try:
        for s0 in range(0, n, max_pages):
            yield from emit(s0, min(n, s0 + max_pages))
    finally:
        if reader is not None:
            try:
                reader.close()
            except Exception:  # noqa: BLE001
                pass
        try:
            doc.close()  # type: ignore[name-defined]
        except Exception:  # noqa: BLE001
            pass

    if not emitted:
        raise AppError("PDF 拆分后没有可上传的分段")


def _split_pdf(
    content: bytes, *, max_pages: int, max_bytes: int
) -> list[tuple[int, int, bytes]]:
    """一次性拿走所有分段（mineru.net 链路用；那條路会重试，需要多次访问）。"""
    return list(_iter_split_pdf(content, max_pages=max_pages, max_bytes=max_bytes))



def _venv_exe(venv_dir: Path, name: str) -> Path:
    sub = "Scripts" if os.name == "nt" else "bin"
    suffix = ".exe" if os.name == "nt" else ""
    return venv_dir / sub / f"{name}{suffix}"


def _mineru_api_exe() -> Optional[str]:
    """定位 mineru-api：优先独立安装目录，其次当前环境，最后系统 PATH。"""
    cand = _venv_exe(config.mineru_install_dir / "venv", "mineru-api")
    if cand.is_file():
        return str(cand)
    here = Path(sys.executable).parent / ("mineru-api.exe" if os.name == "nt" else "mineru-api")
    if here.is_file():
        return str(here)
    return which("mineru-api")


def _is_mineru_up(port: int) -> bool:
    """HTTP 就绪探测：只连上 TCP 不够，端口被别的服务占用时也要判为未就绪。"""
    for path in ("/openapi.json", "/docs"):
        try:
            with urllib.request.urlopen(
                f"http://{MINERU_HOST}:{port}{path}", timeout=2
            ) as resp:
                if 200 <= int(getattr(resp, "status", 0) or 0) < 300:
                    return True
        except Exception:  # noqa: BLE001 - 继续试下一个路径
            continue
    return False


class MineruService:
    """MinerU 解析服务。

    - 按需才拉起 mineru-api（无任务不启动）；空闲超时自动释放
    - 未安装时不报错失败，抛 MineruUnavailable 交给上层「排队等待」
    - 可一键安装到独立环境（~/.zhishi/mineru），不污染应用依赖
    """

    def __init__(self) -> None:
        self._proc: Optional[subprocess.Popen] = None
        self._log_path: Path = config.mineru_install_dir.parent / "mineru-api.log"
        self._last_used = 0.0
        self._lock = threading.Lock()
        self._reaper_started = False
        self._install_state = "idle"  # idle/installing/done/failed
        self._install_log: list[str] = []
        self._install_lock = threading.Lock()

    # ---- 状态 ----

    def is_installed(self) -> bool:
        return _mineru_api_exe() is not None

    def is_ready(self, port: int = DEFAULT_MINERU_PORT) -> bool:
        return _is_mineru_up(port)

    def install_status(self) -> dict:
        return {
            "state": self._install_state,
            "log": self._install_log[-30:],
            "install_dir": str(config.mineru_install_dir),
            "installed": self.is_installed(),
        }

    # ---- 生命周期：按需启动 + 空闲释放 ----

    def _start_reaper(self) -> None:
        if self._reaper_started:
            return
        self._reaper_started = True
        threading.Thread(target=self._reap_loop, daemon=True, name="mineru-reaper").start()

    def _reap_loop(self) -> None:
        while True:
            time.sleep(30)
            try:
                self.release_if_idle()
            except Exception:
                pass

    def _stop_locked(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except Exception:
                proc.kill()
        except Exception:
            pass

    def release_if_idle(self) -> bool:
        """空闲超过阈值则释放 mineru-api 进程（只关我们自己拉起的）。"""
        idle = config.mineru_idle_seconds
        if idle <= 0:
            return False
        with self._lock:
            proc = self._proc
            if proc is None or proc.poll() is not None:
                return False
            if time.time() - self._last_used < idle:
                return False
            logger.info("MinerU 空闲超过 %ss，释放进程", idle)
            self._stop_locked()
            return True

    def release(self) -> bool:
        with self._lock:
            if self._proc is None:
                return False
            self._stop_locked()
            return True

    def ensure_mineru_api(self, port: int = DEFAULT_MINERU_PORT, timeout: int = 300) -> bool:
        """按需拉起 mineru-api；已就绪则直接返回。未安装返回 False。"""
        if _is_mineru_up(port):
            self._last_used = time.time()
            return True

        exe = _mineru_api_exe()
        if not exe:
            return False

        self._start_reaper()
        with self._lock:
            if _is_mineru_up(port):
                self._last_used = time.time()
                return True
            if self._proc is None or self._proc.poll() is not None:
                cmd = [exe, "--host", MINERU_HOST, "--port", str(port)]
                env = dict(os.environ)
                env.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
                logger.info(
                    "拉起 mineru-api: %s（日志：%s）", " ".join(cmd), self._log_path
                )
                try:
                    self._log_path.parent.mkdir(parents=True, exist_ok=True)
                    log_handle = open(self._log_path, "ab", buffering=0)
                    try:
                        self._proc = subprocess.Popen(
                            cmd,
                            env=env,
                            cwd=str(_BACKEND_DIR),
                            stdout=log_handle,
                            stderr=subprocess.STDOUT,
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                        )
                    finally:
                        log_handle.close()
                except Exception as e:
                    logger.warning("拉起 mineru-api 失败: %s", e)
                    return False

        deadline = time.time() + timeout
        while time.time() < deadline:
            if _is_mineru_up(port):
                self._last_used = time.time()
                return True
            time.sleep(2)
        return False

    # ---- 安装到独立环境 ----

    def _log(self, line: str) -> None:
        text = (line or "").rstrip()
        if not text:
            return
        self._install_log.append(text)
        if len(self._install_log) > 500:
            del self._install_log[:-200]

    def _run(self, cmd: list[str]) -> None:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=str(config.mineru_install_dir),
        )
        assert proc.stdout is not None
        for line in proc.stdout:
            self._log(line)
        code = proc.wait()
        if code != 0:
            raise RuntimeError(f"命令失败({code}): {' '.join(cmd)}")

    def install_mineru(self) -> dict:
        """后台安装 MinerU 到独立环境（不阻塞请求）。"""
        with self._install_lock:
            if self._install_state == "installing":
                return self.install_status()
            self._install_state = "installing"
            self._install_log = ["开始安装 MinerU（独立环境，约 2–4GB，需联网）…"]
        threading.Thread(target=self._do_install, daemon=True, name="mineru-install").start()
        return self.install_status()

    def _do_install(self) -> None:
        try:
            target = config.mineru_install_dir
            target.mkdir(parents=True, exist_ok=True)
            venv_dir = target / "venv"
            if not venv_dir.is_dir():
                self._log(f"创建独立环境: {venv_dir}")
                self._run([sys.executable, "-m", "venv", str(venv_dir)])
            pip = str(_venv_exe(venv_dir, "pip"))
            self._log("升级 pip …")
            self._run([pip, "install", "-U", "pip"])
            self._log("安装 mineru（体积较大，请耐心等待）…")
            self._run([pip, "install", "-U", "mineru"])
            self._install_state = "done"
            self._log("安装完成，启动服务并重试排队中的资料…")
            try:
                self.ensure_mineru_api()
                self._retry_blocked()
            except Exception as e:
                self._log(f"安装后重试失败: {e}")
        except Exception as e:
            self._install_state = "failed"
            self._log(f"安装失败: {e}")

    def _retry_blocked(self) -> None:
        from ..core.database import SessionLocal

        db = SessionLocal()
        try:
            from .kb import kb_service

            n = kb_service.retry_blocked(db)
            self._log(f"已重新入队 {n} 份等待 OCR 的文档")
        finally:
            db.close()


    def parse_pdf(
        self,
        content: bytes,
        port: int = DEFAULT_MINERU_PORT,
        *,
        lang: str = "ch",
        formula_enable: bool = True,
        parse_method: str = "auto",
        filename: str = "document.pdf",
        progress: Optional[Callable[[int, int], None]] = None,
        cache_dir: Optional[Path] = None,
        should_cancel: Optional[Callable[[], bool]] = None,
    ) -> dict:
        """提交 PDF 解析，返回 {total_pages, page_mds, images}。

        parse_method（本地 mineru-api）：auto=自动 / txt=只用文本层 / ocr=强制渲染+OCR。
        文本型但公式丢失的 PDF 应传 "ocr"，否则会沿用坏掉的文本层。

        ``progress``：``(已完成页数, 总页数)`` 回调，每完成一个 OCR 分段调一次，
        供调用方把进度写进 DB（前端据此显示「已 OCR x/y 页」）。
        ``cache_dir``：分段结果缓存目录。OCR 一段要 2 分钟，中途超时/断网后
        重试能从断点继续，而不是把整本书重跑一遍。

        **优先 zhixu 网关**：登录了 zhixu（有 api_key + llm_base_url）且设置页的
        「扫描件用云端 OCR」开着时，先打 ``POST /v1/ocr``；未登录 / 开关关闭 /
        网关报错（含 429 额度用完）都**回退**本地 mineru-api（或 mineru.net），
        回退失败时把网关那边的失败原因一并带出来，用户才知道到底卡在哪。
        """
        gateway_error = ""
        try:
            via_gateway = self._parse_pdf_via_gateway(
                content,
                filename=filename,
                progress=progress,
                cache_dir=cache_dir,
                should_cancel=should_cancel,
            )
            if via_gateway is not None:
                return via_gateway
        except Exception as exc:  # noqa: BLE001 - 网关挂了不能挡住解析
            gateway_error = _friendly_error(exc)
            logger.warning("网关 OCR 失败，回退本地 MinerU：%s", gateway_error)

        if config.remote_only and config.mineru_mode != "cloud":
            # remote_only 的服务端部署没有本地 MinerU；继续尝试只会白等/报 10053。
            if gateway_error:
                raise AppError(
                    f"云端 OCR 失败（{gateway_error}）；当前 remote_only=true，"
                    "已禁用本地 MinerU 回退"
                )
            raise AppError(
                "当前 remote_only=true 且未启用云端 MinerU（mineru.net），"
                "无法解析扫描件；请启用云端 OCR 或改用 mineru.net"
            )

        try:
            return self._parse_pdf_local_or_cloud(
                content,
                port=port,
                lang=lang,
                formula_enable=formula_enable,
                parse_method=parse_method,
            )
        except MineruUnavailable as exc:
            if gateway_error:
                raise MineruUnavailable(
                    f"云端 OCR 不可用（{gateway_error}）；{exc.message}"
                ) from exc
            raise
        except Exception as exc:
            if not gateway_error:
                raise
            raise AppError(
                f"云端 OCR 失败（{gateway_error}）；本地 MinerU 也失败：{_friendly_error(exc)}"
            ) from exc

    @staticmethod
    def _gateway_ocr_call(api_key: str, llm_base_url: str, data: bytes, filename: str) -> dict:
        """所有资料共用同一个 OCR 并发闸门；同时上传时在这里排队。"""
        from . import gateway as gateway_service

        with _OCR_GLOBAL_SEM:
            return gateway_service.ocr_via_gateway_sync(
                api_key, llm_base_url, data, filename
            )

    def _parse_pdf_via_gateway(
        self,
        content: bytes,
        *,
        filename: str,
        progress: Optional[Callable[[int, int], None]] = None,
        cache_dir: Optional[Path] = None,
        should_cancel: Optional[Callable[[], bool]] = None,
    ) -> Optional[dict]:
        """走 zhixu 网关 OCR；**没启用时返回 None**（不报错，交给调用方走本地）。

        返回结构与 MinerU 完全一致（``total_pages`` / ``page_mds`` / ``images``），
        所以 kb.py 里落盘、改写图片引用、分段那些逻辑一行都不用改。
        """
        from . import gateway as gateway_service

        enabled = gateway_service.ocr_via_gateway_enabled()
        creds = gateway_service.gateway_credentials()
        print(
            f"[parse] gateway enabled={enabled} creds={bool(creds)} pages_input={len(content)}",
            flush=True,
        )
        if not enabled:
            return None
        if creds is None:
            return None

        def call_gateway(data: bytes, *, retry_transient: bool = True) -> dict:
            """每次请求都取当前最新 key；刚跨过续期点时旧 key 会被服务端吊销。

            ``retry_transient``：单段小请求可直接重试 502/503/504；大段由调用方
            捕获后拆成更小的页段再试，避免整段重复等一次长超时。
            """
            last_exc: Optional[Exception] = None
            for attempt in range(2):
                current = gateway_service.gateway_credentials()
                if current is None:
                    raise AppError(
                        "未登录或短效网关 Key 未就绪：AI 功能暂不可用，请重新登录云端账号",
                        status_code=503,
                        code="LLM_NOT_READY",
                    )
                try:
                    return self._gateway_ocr_call(current[0], current[1], data, filename)
                except AppError as exc:
                    last_exc = exc
                    status = getattr(exc, "status_code", 0)
                    retryable = status in (401, 403) or (
                        retry_transient and status in (502, 504)
                    )
                    if attempt == 0 and retryable:
                        logger.warning(
                            "网关 OCR 临时失败（%s），重试一次", _friendly_error(exc)
                        )
                        continue
                    raise
            assert last_exc is not None
            raise last_exc

        # 整本发送的问题：zhixu 按整份 PDF 的页数扣当日额度（500 页/天），
        # >500 页的书一次请求就必然 429（实测：「今日 OCR 页数已达上限（0/500 页）」）。
        # 按 _GATEWAY_CHUNK_PAGES 分页请求再合并，单次请求才可能落在额度内。
        # 注意：数不出页数（畸形/加密 PDF）时不要卡住，按原样发一次，让上游给准确错误。
        try:
            pages = _pdf_page_count(content)
        except AppError:
            pages = 0
        if pages <= 0 or (
            pages <= _GATEWAY_CHUNK_PAGES and len(content) <= _GATEWAY_CHUNK_MAX_BYTES
        ):
            return call_gateway(content)

        # 用**惰性**生成器：一次只在内存里留一段 PDF。整本 600 页的书如果先把
        # 3 段全切出来，平板 Python 内存会直接 OOM（实测第 4 段请求 499、进程被杀）。
        if progress is not None:
            try:
                progress(0, pages)
            except Exception:  # noqa: BLE001
                logger.debug("OCR 初始进度回调失败", exc_info=True)
        logger.info(
            "网关 OCR 分页提交（共 %d 页，每段 ≤%d 页 / ≤%dMB）",
            pages,
            _GATEWAY_CHUNK_PAGES,
            _GATEWAY_CHUNK_MAX_BYTES // (1024 * 1024),
        )
        merged: list[dict] = []
        chunks_done = 0
        reused = 0
        concurrency = max(1, min(4, int(os.environ.get("ZHISHI_OCR_CONCURRENCY") or 1)))

        def process_chunk(
            start: int, end: int, data: bytes, depth: int = 0
        ) -> tuple[list[dict], bool]:
            if should_cancel is not None and should_cancel():
                raise ParseCancelled(f"解析已取消（已完成 {len(merged)} 页）")
            cached = _load_chunk_cache(cache_dir, start, end)
            if cached is not None:
                return cached, True
            try:
                print(
                    f"[parse] gateway_ocr_chunk {start}-{end} pages={end - start + 1} bytes={len(data)}",
                    flush=True,
                )
                part = call_gateway(data, retry_transient=False)
            except AppError as exc:
                status = getattr(exc, "status_code", 0)
                if status in (502, 504) and end - start > 1 and depth < 4:
                    # 上游把该段判成失败（常见是 60MB 大段/坏页导致返回不完整）。
                    # 不整段重复等超时，直接对半拆页；最坏缩到单页再报错。
                    mid = (start + end) // 2
                    logger.warning(
                        "网关 OCR 第 %d–%d 页失败（%s），拆成 %d–%d 与 %d–%d 重试",
                        start, end, _friendly_error(exc),
                        start, mid, mid + 1, end,
                    )
                    left = _extract_pdf_pages(content, start - 1, mid)
                    right = _extract_pdf_pages(content, mid, end)
                    left_mds = process_chunk(start, mid, left, depth + 1)[0]
                    right_mds = process_chunk(mid + 1, end, right, depth + 1)[0]
                    # 每个子段返回的页码都是相对子段 1..N；合并到父段时必须右移，
                    # 否则顶层 collect 再加 start-1 会得到 1,2,1,2 这种重复页码。
                    left_pages = mid - start + 1
                    merged_mds = left_mds + [
                        {
                            **pm,
                            "page": int(pm.get("page") or 1) + left_pages,
                        }
                        for pm in right_mds
                    ]
                    _save_chunk_cache(cache_dir, start, end, merged_mds)
                    return merged_mds, False
                raise AppError(
                    f"第 {start}–{end} 页云端 OCR 失败：{_friendly_error(exc)}"
                ) from exc
            except Exception as exc:  # noqa: BLE001
                raise AppError(
                    f"第 {start}–{end} 页云端 OCR 失败：{_friendly_error(exc)}"
                ) from exc
            page_mds = part.get("page_mds") or []
            print(
                f"[parse] gateway_ocr_chunk_done {start}-{end} pages={len(page_mds)}",
                flush=True,
            )
            _save_chunk_cache(cache_dir, start, end, page_mds)
            return page_mds, False

        def collect(future, start: int, end: int) -> None:
            nonlocal chunks_done, reused
            page_mds, was_cached = future.result()
            if was_cached:
                reused += 1
            for pm in page_mds:
                merged.append(
                    {
                        "page": int(pm.get("page") or 1) + start - 1,
                        "markdown": pm.get("markdown") or "",
                    }
                )
            chunks_done += 1
            print(
                f"[parse] gateway_ocr_progress pages={len(merged)}/{pages} chunk={start}-{end} cached={was_cached}",
                flush=True,
            )
            if progress is not None:
                try:
                    progress(len(merged), pages)
                except Exception:  # noqa: BLE001
                    logger.debug("OCR 进度回调失败", exc_info=True)

        pending: list[tuple[int, int, object]] = []
        with ThreadPoolExecutor(max_workers=concurrency) as pool:
            for start, end, data in _iter_split_pdf(
                content,
                max_pages=_GATEWAY_CHUNK_PAGES,
                max_bytes=_GATEWAY_CHUNK_MAX_BYTES,
            ):
                if should_cancel is not None and should_cancel():
                    raise ParseCancelled(f"解析已取消（已完成 {len(merged)} 页）")
                pending.append((start, end, pool.submit(process_chunk, start, end, data)))
                if len(pending) >= concurrency:
                    s, e, future = pending.pop(0)
                    collect(future, s, e)
            while pending:
                s, e, future = pending.pop(0)
                collect(future, s, e)

        logger.info(
            "网关 OCR 分段完成：%d 段（复用 %d 段），共 %d 页",
            chunks_done,
            reused,
            len(merged),
        )
        if not merged:
            raise AppError("云端 OCR 没有返回任何页面")
        return {"total_pages": len(merged), "page_mds": merged, "images": {}}

    def _parse_pdf_local_or_cloud(
        self,
        content: bytes,
        *,
        port: int,
        lang: str,
        formula_enable: bool,
        parse_method: str,
    ) -> dict:
        """原来的两条路：云端 mineru.net 或本地 mineru-api。"""
        if config.mineru_mode == "cloud":
            return self._parse_pdf_cloud(content, lang=lang, formula_enable=formula_enable)
        return self._parse_pdf_local(
            content,
            port=port,
            lang=lang,
            formula_enable=formula_enable,
            parse_method=parse_method,
        )

    def _parse_pdf_local(
        self,
        content: bytes,
        *,
        port: int,
        lang: str,
        formula_enable: bool,
        parse_method: str = "auto",
    ) -> dict:
        if not self.is_installed():
            raise MineruUnavailable(
                "本机未安装 MinerU（可在设置中一键安装，或改用云端 mineru.net）"
            )
        up = self.ensure_mineru_api(port)
        if not up:
            raise MineruUnavailable("MinerU 服务启动失败（可改用云端 mineru.net）")
        self._last_used = time.time()

        base = f"http://{MINERU_HOST}:{port}"
        filename = f"doc_{uuid.uuid4().hex[:8]}.pdf"

        boundary = "----zhishi" + uuid.uuid4().hex[:8]

        def field(name: str, value: str) -> bytes:
            return (
                f"--{boundary}\r\n".encode()
                + f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode()
                + value.encode()
                + b"\r\n"
            )

        body = b"".join(
            [
                f"--{boundary}\r\n".encode(),
                f'Content-Disposition: form-data; name="files"; filename="{filename}"\r\n'.encode(),
                b"Content-Type: application/pdf\r\n\r\n",
                content,
                b"\r\n",
                field("lang_list", lang),
                field("formula_enable", "true" if formula_enable else "false"),
                field("return_md", "true"),
                field("return_images", "true"),
                field("return_content_list", "true"),
                field("backend", "pipeline"),
                field("parse_method", parse_method or "auto"),
                f"--{boundary}--\r\n".encode(),
            ]
        )

        req = urllib.request.Request(f"{base}/file_parse", method="POST")
        req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")

        logger.info("MinerU 本地解析: %s (parse_method=%s)", filename, parse_method or "auto")
        try:
            with urllib.request.urlopen(req, data=body, timeout=1800) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", errors="replace")[:500]
            raise AppError(f"MinerU 解析失败（HTTP {e.code}）: {detail}") from e
        except Exception as e:
            proc = self._proc
            exit_code = proc.poll() if proc is not None else None
            exited = (
                f"；本地 mineru-api 已退出（exit={exit_code}）"
                if exit_code is not None
                else "；本地 mineru-api 仍在运行或非本进程拉起"
            )
            raise AppError(
                f"MinerU 请求失败: {e}{exited}；详见 {self._log_path}"
            ) from e

        results = payload.get("results") or {}
        file_results = next(iter(results.values()), {}) if results else {}

        md_text = file_results.get("md_content") or ""
        images: dict[str, bytes] = {}
        for name, data_uri in (file_results.get("images") or {}).items():
            if isinstance(data_uri, str) and "," in data_uri:
                import base64

                try:
                    images[name] = base64.b64decode(data_uri.split(",", 1)[1])
                except Exception:
                    pass

        if not md_text.strip():
            raise AppError(f"MinerU 解析完成但未产出内容: {payload.get('status')}")

        content_list = file_results.get("content_list")
        if isinstance(content_list, str):
            try:
                content_list = json.loads(content_list)
            except Exception:
                content_list = None
        page_mds = self._pages_from_content_list(content_list)
        if not page_mds:
            page_mds = self._split_pages(md_text)
        return {
            "total_pages": len(page_mds),
            "page_mds": page_mds,
            "images": images,
        }

    def _parse_pdf_cloud(
        self,
        content: bytes,
        *,
        lang: str,
        formula_enable: bool,
    ) -> dict:
        token = config.mineru_api_token
        if not token:
            raise AppError("云端 MinerU 未配置 Token，请到设置页填写")

        api_base = config.mineru_api_base
        model_version = config.mineru_model_version
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        }

        chunks = self._split_pdf_for_cloud(content)
        if len(chunks) > 1:
            logger.info(
                "MinerU 云端拆分: %s 段（云端限制 ≤%s 页 / ≤%sMB）",
                len(chunks),
                _CLOUD_MAX_PAGES,
                _CLOUD_MAX_BYTES // (1024 * 1024),
            )

        merged_pages: list[dict] = []
        merged_images: dict[str, bytes] = {}

        def run_chunk(idx: int, start_page: int, end_page: int, part_bytes: bytes) -> None:
            last_err: Exception | None = None
            for attempt in range(1, _CLOUD_SEGMENT_RETRIES + 1):
                try:
                    logger.info(
                        "MinerU 云端分段 %s/%s (尝试 %s/%s): 原书第 %s–%s 页，%.1fMB",
                        idx,
                        len(chunks),
                        attempt,
                        _CLOUD_SEGMENT_RETRIES,
                        start_page,
                        end_page,
                        len(part_bytes) / (1024 * 1024),
                    )
                    part = self._cloud_parse_one_file(
                        part_bytes,
                        filename=f"doc_{uuid.uuid4().hex[:8]}_p{start_page}-{end_page}.pdf",
                        api_base=api_base,
                        headers=headers,
                        model_version=model_version,
                        lang=lang,
                        formula_enable=formula_enable,
                    )
                    # 清除该段页码范围旧结果再合并（支持缺页重试）
                    merged_pages[:] = [
                        p
                        for p in merged_pages
                        if not (start_page <= int(p.get("page") or 0) <= end_page)
                    ]
                    # 去掉该段旧图前缀
                    for k in [k for k in merged_images if k.startswith(f"c{idx:02d}_")]:
                        merged_images.pop(k, None)

                    prefix = f"c{idx:02d}_"
                    page_offset = start_page - 1
                    renamed: dict[str, str] = {}
                    for name, data in (part.get("images") or {}).items():
                        new_name = f"{prefix}{Path(name).name}"
                        if new_name in merged_images:
                            new_name = f"{prefix}{uuid.uuid4().hex[:6]}_{Path(name).name}"
                        merged_images[new_name] = data
                        renamed[Path(name).name] = new_name
                        renamed[name] = new_name

                    got: set[int] = set()
                    for pg in part.get("page_mds") or []:
                        local_no = int(pg.get("page") or 1)
                        global_no = page_offset + local_no
                        if global_no < start_page or global_no > end_page:
                            # 防御：仍收入，但缺页检测用区间
                            pass
                        md = self._rewrite_image_refs(str(pg.get("markdown") or ""), renamed)
                        merged_pages.append({"page": global_no, "markdown": md})
                        got.add(global_no)

                    expected = set(range(start_page, end_page + 1))
                    missing = expected - got
                    # MinerU 偶发少页：若缺页超过 0 且本段并非空，允许重试
                    if missing and attempt < _CLOUD_SEGMENT_RETRIES:
                        logger.warning(
                            "MinerU 分段 %s 缺页 %s，将重试 (%s/%s)",
                            idx,
                            sorted(missing)[:20],
                            attempt,
                            _CLOUD_SEGMENT_RETRIES,
                        )
                        time.sleep(2 * attempt)
                        continue
                    if not got and attempt < _CLOUD_SEGMENT_RETRIES:
                        logger.warning(
                            "MinerU 分段 %s 无页面内容，将重试 (%s/%s)",
                            idx,
                            attempt,
                            _CLOUD_SEGMENT_RETRIES,
                        )
                        time.sleep(2 * attempt)
                        continue

                    if missing:
                        logger.warning(
                            "MinerU 分段 %s 仍缺页 %s（已达重试上限，保留已有页）",
                            idx,
                            sorted(missing)[:20],
                        )
                    return
                except Exception as e:
                    last_err = e
                    logger.warning(
                        "MinerU 分段 %s 失败 (%s/%s): %s",
                        idx,
                        attempt,
                        _CLOUD_SEGMENT_RETRIES,
                        e,
                    )
                    time.sleep(2 * attempt)
            raise AppError(
                f"MinerU 分段解析失败（第 {start_page}–{end_page} 页，已重试 {_CLOUD_SEGMENT_RETRIES} 次）: {last_err}"
            ) from last_err

        for idx, (start_page, end_page, part_bytes) in enumerate(chunks, 1):
            run_chunk(idx, start_page, end_page, part_bytes)

        # 全书视角：中间缺页再针对覆盖缺页的分段重试一轮
        expected_all: set[int] = set()
        for start_page, end_page, _ in chunks:
            expected_all.update(range(start_page, end_page + 1))
        got_all = {int(p.get("page") or 0) for p in merged_pages}
        missing_all = sorted(expected_all - got_all)
        if missing_all:
            logger.warning("MinerU 合并后仍缺页 %s，对相关分段追加重试", missing_all[:30])
            for idx, (start_page, end_page, part_bytes) in enumerate(chunks, 1):
                overlap = [p for p in missing_all if start_page <= p <= end_page]
                if overlap:
                    run_chunk(idx, start_page, end_page, part_bytes)

        if not merged_pages:
            raise AppError("MinerU 云端解析完成但未产出页面内容")

        merged_pages.sort(key=lambda p: int(p.get("page") or 0))
        # 去重同页（保留最后一次）
        by_page: dict[int, dict] = {}
        for p in merged_pages:
            by_page[int(p.get("page") or 0)] = p
        merged_pages = [by_page[k] for k in sorted(by_page)]
        return {
            "total_pages": len(merged_pages),
            "page_mds": merged_pages,
            "images": merged_images,
        }

    def _split_pdf_for_cloud(self, content: bytes) -> list[tuple[int, int, bytes]]:
        """拆成多段 (start_page_1based, end_page_1based, pdf_bytes)，满足云端页数/体积上限。

        **优先 PyMuPDF，装不上时退回 pypdf**：Android（Chaquopy）上没有 fitz，
        而 pypdf 是纯 Python、已经在 APK 里。以前这里第一行就 ``import fitz``，
        在平板上直接 ImportError，扫描件永远走不到云端 OCR。
        """
        return _split_pdf(content, max_pages=_CLOUD_MAX_PAGES, max_bytes=_CLOUD_MAX_BYTES)

    def _cloud_parse_one_file(
        self,
        content: bytes,
        *,
        filename: str,
        api_base: str,
        headers: dict,
        model_version: str,
        lang: str,
        formula_enable: bool,
    ) -> dict:
        data_id = uuid.uuid4().hex[:16]
        apply_url = f"{api_base}/api/v4/file-urls/batch"
        apply_body = {
            "files": [{"name": filename, "data_id": data_id}],
            "model_version": model_version,
            "enable_formula": bool(formula_enable),
            "enable_table": True,
            "language": lang or "ch",
        }

        apply_json = None
        apply_res = None
        last_err = ""
        for attempt in range(1, _CLOUD_APPLY_RETRIES + 1):
            try:
                apply_res = requests.post(apply_url, headers=headers, json=apply_body, timeout=60)
                apply_json = apply_res.json()
            except requests.RequestException as e:
                last_err = str(e)
                logger.warning("MinerU 申请上传失败(%s/%s): %s", attempt, _CLOUD_APPLY_RETRIES, e)
                time.sleep(2 * attempt)
                continue
            except Exception:
                last_err = f"HTTP {getattr(apply_res, 'status_code', '?')}"
                time.sleep(2 * attempt)
                continue

            if apply_res is not None and apply_res.status_code == 200 and apply_json.get("code") == 0:
                break
            last_err = (apply_json or {}).get("msg") or getattr(apply_res, "text", "")[:300]
            logger.warning("MinerU 申请上传拒绝(%s/%s): %s", attempt, _CLOUD_APPLY_RETRIES, last_err)
            time.sleep(2 * attempt)
        else:
            raise AppError(f"MinerU 申请上传失败: {last_err}")

        batch_id = (apply_json.get("data") or {}).get("batch_id")
        file_urls = (apply_json.get("data") or {}).get("file_urls") or []
        if not batch_id or not file_urls:
            raise AppError("MinerU 未返回上传地址")

        upload_url = file_urls[0]
        put_res = None
        last_put_err = ""
        for attempt in range(1, _CLOUD_PUT_RETRIES + 1):
            try:
                put_res = requests.put(upload_url, data=content, timeout=600)
                if put_res.status_code in (200, 201):
                    break
                last_put_err = f"HTTP {put_res.status_code}"
            except requests.RequestException as e:
                last_put_err = str(e)
                logger.warning("MinerU 上传失败(%s/%s): %s", attempt, _CLOUD_PUT_RETRIES, e)
                time.sleep(2 * attempt)
                continue
            logger.warning("MinerU 上传拒绝(%s/%s): %s", attempt, _CLOUD_PUT_RETRIES, last_put_err)
            time.sleep(2 * attempt)
        else:
            raise AppError(f"MinerU 文件上传失败: {last_put_err}")

        logger.info("MinerU 云端上传完成，轮询 batch=%s", batch_id)
        zip_url = self._poll_cloud_batch(api_base, headers, batch_id)
        return self._result_from_cloud_zip(zip_url)

    @staticmethod
    def _rewrite_image_refs(md: str, renamed: dict[str, str]) -> str:
        if not md or not renamed:
            return md
        out = md
        # 长键优先，避免短文件名误伤
        for old in sorted(renamed.keys(), key=len, reverse=True):
            new = renamed[old]
            if old == new:
                continue
            out = out.replace(f"](images/{old})", f"](images/{new})")
            out = out.replace(f"]({old})", f"]({new})")
        return out

    def _poll_cloud_batch(self, api_base: str, headers: dict, batch_id: str) -> str:
        url = f"{api_base}/api/v4/extract-results/batch/{batch_id}"
        deadline = time.time() + _CLOUD_POLL_TIMEOUT
        last_state = ""
        while time.time() < deadline:
            try:
                res = requests.get(url, headers=headers, timeout=60)
                payload = res.json()
            except Exception as e:
                logger.warning("MinerU 轮询失败: %s", e)
                time.sleep(_CLOUD_POLL_INTERVAL)
                continue

            if res.status_code != 200 or payload.get("code") != 0:
                msg = payload.get("msg") or res.text[:200]
                raise AppError(f"MinerU 查询任务失败: {msg}")

            results = (payload.get("data") or {}).get("extract_result") or []
            if not results:
                time.sleep(_CLOUD_POLL_INTERVAL)
                continue

            item = results[0]
            state = (item.get("state") or "").lower()
            if state != last_state:
                logger.info("MinerU 云端状态: %s", state)
                last_state = state

            if state == "done":
                zip_url = item.get("full_zip_url") or ""
                if not zip_url:
                    raise AppError("MinerU 解析完成但未返回结果包")
                return zip_url
            if state == "failed":
                raise AppError(f"MinerU 解析失败: {item.get('err_msg') or '未知错误'}")

            time.sleep(_CLOUD_POLL_INTERVAL)

        raise AppError(f"MinerU 云端解析超时（>{_CLOUD_POLL_TIMEOUT}s），请稍后在设置中重试或改用本地")

    def _result_from_cloud_zip(self, zip_url: str) -> dict:
        zip_bytes = None
        last_err = ""
        for attempt in range(1, _CLOUD_DOWNLOAD_RETRIES + 1):
            try:
                zip_res = requests.get(zip_url, timeout=300)
                zip_res.raise_for_status()
                zip_bytes = zip_res.content
                if zip_bytes:
                    break
                last_err = "空响应"
            except requests.RequestException as e:
                last_err = str(e)
                logger.warning(
                    "MinerU 结果包下载失败(%s/%s): %s",
                    attempt,
                    _CLOUD_DOWNLOAD_RETRIES,
                    e,
                )
                time.sleep(min(30, 2 * attempt))
        if not zip_bytes:
            raise AppError(f"下载 MinerU 结果包失败（已重试 {_CLOUD_DOWNLOAD_RETRIES} 次）: {last_err}")

        md_text = ""
        content_list = None
        images: dict[str, bytes] = {}

        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
            names = [n for n in zf.namelist() if not n.endswith("/")]
            # full.md 优先
            md_candidates = [n for n in names if n.lower().endswith("full.md")]
            if not md_candidates:
                md_candidates = [n for n in names if n.lower().endswith(".md")]
            if md_candidates:
                # 取路径最短的 full.md / md
                md_name = sorted(md_candidates, key=lambda n: (n.count("/"), len(n)))[0]
                md_text = zf.read(md_name).decode("utf-8", errors="replace")

            list_candidates = [
                n for n in names if n.lower().endswith("content_list.json") or n.lower().endswith("_content_list.json")
            ]
            if list_candidates:
                list_name = sorted(list_candidates, key=lambda n: (n.count("/"), len(n)))[0]
                try:
                    content_list = json.loads(zf.read(list_name).decode("utf-8"))
                except Exception:
                    content_list = None

            for name in names:
                lower = name.lower()
                if "/images/" in lower.replace("\\", "/") or lower.startswith("images/"):
                    base = Path(name).name
                    if base:
                        images[base] = zf.read(name)

        if not md_text.strip():
            raise AppError("MinerU 结果包中没有 Markdown")

        # 云端 md 常引用 images/xxx，统一成文件名便于后续改写
        page_mds = self._pages_from_content_list(content_list)
        if not page_mds:
            page_mds = self._split_pages(md_text)
        # 若 content_list 带路径图片，补进 images 键的引用名
        return {
            "total_pages": len(page_mds),
            "page_mds": page_mds,
            "images": images,
        }

    def _pages_from_content_list(self, content_list) -> list[dict]:
        """用 MinerU content_list 按 page_idx 拆页。"""
        if not isinstance(content_list, list) or not content_list:
            return []
        from collections import defaultdict

        def block_text(item: dict) -> str:
            for key in ("text", "md", "content"):
                val = item.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
            img = item.get("img_path") or item.get("image_path")
            if img:
                return f"![]({Path(str(img)).name})"
            return ""

        # v2: 外层按页
        if isinstance(content_list[0], list):
            pages = []
            for i, blocks in enumerate(content_list, 1):
                parts = [block_text(b) for b in blocks if isinstance(b, dict)]
                pages.append({"page": i, "markdown": "\n\n".join(p for p in parts if p)})
            return pages

        buckets: dict[int, list[str]] = defaultdict(list)
        for item in content_list:
            if not isinstance(item, dict):
                continue
            idx = item.get("page_idx", item.get("page_no", item.get("page")))
            if idx is None:
                continue
            text = block_text(item)
            if text:
                buckets[int(idx)].append(text)
        if not buckets:
            return []
        return [{"page": i + 1, "markdown": "\n\n".join(buckets[i])} for i in sorted(buckets)]

    def _split_pages(self, md_text: str) -> list[dict]:
        """按页码标题把整份 md 拆成逐页。"""
        import re

        # 必须带「第 N 页」或 Page N，避免把「## 26 版…」误当成页码
        pat = re.compile(r"(?mi)^#{1,3}\s*(?:第\s*(\d+)\s*页|page\s+(\d+))\s*$")
        matches = list(pat.finditer(md_text))
        if not matches:
            return [{"page": 1, "markdown": md_text}]
        page_mds: list[dict] = []
        for i, m in enumerate(matches):
            page_no = int(m.group(1) or m.group(2))
            start = m.end()
            end = matches[i + 1].start() if i + 1 < len(matches) else len(md_text)
            page_mds.append({"page": page_no, "markdown": md_text[start:end].strip()})
        return page_mds or [{"page": 1, "markdown": md_text}]


# 模块级单例
mineru_service = MineruService()
