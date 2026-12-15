"""宿主侧沙箱子进程客户端（E3 v1）。

每个不可信（``explicit`` / ``allow_unsigned``）插件一个 ``SandboxClient``：

- ``python -I runner.py`` 起子进程（isolated 模式：不带 cwd / PYTHONPATH / 用户 site）；
- JSON-lines RPC：宿主 → 子进程（route/tool/hook/event/lifecycle/ping/shutdown），
  子进程 → 宿主（log / 延迟注册 / 反向数据调用 api.data / api.state / api.data_dir）；
- **注册元数据回传**：插件在子进程里注册的 route/tool/page/skill/prompt/event…
  只上报「描述」，宿主用**真的** ``PluginAPI`` 再走一遍权限与信任门，所以沙箱
  不会绕过宿主已有的安全策略（提示词/技能/页面降级、host_ui/c6 信任门等）；
- **崩溃/卡死隔离**：子进程退出 → 宿主 reader 线程标记 failed；单次调用超过
  ``CALL_TIMEOUT``（5s）→ 宿主**杀掉子进程**并标记 failed，其它插件不受影响；
- 卸载/停用/reload 会 ``stop()`` 子进程（不留孤儿）。

安全边界：子进程和宿主同 OS 用户、同文件系统，插件仍能读写用户文件；本模块
保证的是「不在宿主进程里跑、拿不到宿主 Session/DB、不 import 宿主业务模块」。
不是 OS 级沙箱，见 ``docs/plugins/plugin-sandbox-isolation.md``。
"""

from __future__ import annotations

import inspect
import json
import logging
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

try:  # 宿主一定装了 fastapi；单独 import 沙箱模块（脚本/测试）时也不炸
    from fastapi import Request
    from fastapi.concurrency import run_in_threadpool
    from fastapi.exceptions import HTTPException
except Exception:  # pragma: no cover - 仅在极端精简环境触发
    Request = Any  # type: ignore[assignment,misc]
    run_in_threadpool = None  # type: ignore[assignment]
    HTTPException = RuntimeError  # type: ignore[assignment,misc]

#: 单次插件调用（route/tool/hook/event/lifecycle）的硬超时。超时后直接杀子进程。
CALL_TIMEOUT = 5.0
#: 子进程启动 + 加载插件 + register() 的预算（import 第三方库可能慢一点）。
REGISTER_TIMEOUT = 10.0
#: 停子进程时给 shutdown 的宽限时间。
STOP_GRACE = 1.0
#: 协议单行上限（防恶意子进程用超长行吃爆宿主内存）。
MAX_LINE_BYTES = 4 * 1024 * 1024

#: 哪些信任依据走子进程。verified/official/内置仍在宿主进程内。
SANDBOX_TRUST_BASES: frozenset[str] = frozenset({"explicit", "allow_unsigned"})

#: 子进程 runner（与本文件同目录；必须自包含、只用标准库）。
RUNNER_PATH = Path(__file__).with_name("runner.py")


def should_isolate(trust_basis: str) -> bool:
    """该信任依据是否要求子进程隔离（fail-closed 由调用方处理：沙箱起不来就 failed）。"""
    return str(trust_basis or "").strip().lower() in SANDBOX_TRUST_BASES


# ---------------------------------------------------------------- 异常


class SandboxError(RuntimeError):
    """沙箱基础设施错误（起不来 / 崩了 / 通信失败）。"""

    code = "PLUGIN_SANDBOX_ERROR"
    status_code = 503


class SandboxUnavailable(SandboxError):
    """当前环境起不了子进程（打包 exe / Android / 无解释器）→ 不可信插件不加载。"""

    code = "PLUGIN_SANDBOX_UNAVAILABLE"


class SandboxCrashed(SandboxError):
    """子进程已崩溃/被终止。"""

    code = "PLUGIN_SANDBOX_CRASHED"


class SandboxTimeout(SandboxError):
    """单次调用超过 ``CALL_TIMEOUT``（子进程已被终止）。"""

    code = "PLUGIN_SANDBOX_TIMEOUT"


class SandboxCallError(SandboxError):
    """插件代码自己抛出的错误（AppError / 普通异常），带插件给的状态码。"""

    def __init__(
        self,
        message: str,
        *,
        status_code: int = 500,
        code: Optional[str] = None,
        kind: str = "exception",
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = int(status_code or 500)
        self.code = code or ("PLUGIN_SANDBOX_PLUGIN_ERROR" if kind != "app_error" else None)
        self.kind = kind


# ---------------------------------------------------------------- 最小 env


_ENV_ALLOWLIST = (
    "PATH",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "HOME",
    "LANG",
    "LC_ALL",
    "PATHEXT",
    "COMSPEC",
)


def _child_env() -> dict[str, str]:
    """只给子进程最小环境：不传宿主的 token / 配置 / PYTHONPATH 等敏感变量。"""
    env = {key: os.environ[key] for key in _ENV_ALLOWLIST if key in os.environ}
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


# ---------------------------------------------------------------- 客户端


class SandboxClient:
    """一个不可信插件的子进程 + JSON-line RPC 客户端。"""

    def __init__(
        self,
        plugin_id: str,
        *,
        plugin_dir: Path,
        entry: str,
        on_failure: Optional[Callable[[str], None]] = None,
        on_registration_error: Optional[Callable[[str], None]] = None,
    ) -> None:
        self.plugin_id = str(plugin_id)
        self.plugin_dir = Path(plugin_dir)
        self.entry = str(entry)
        self.on_failure = on_failure
        self.on_registration_error = on_registration_error

        self._proc: Optional[subprocess.Popen] = None
        self._api: Optional[Any] = None
        self._reader: Optional[threading.Thread] = None
        self._stderr_reader: Optional[threading.Thread] = None
        self._write_lock = threading.Lock()
        self._pending: dict[int, dict] = {}
        self._pending_lock = threading.Lock()
        self._lock = threading.RLock()
        self._next_id = 0
        self._failed = False
        self._stopping = False
        self._ready = False
        self._metadata: dict = {}
        self._child_pid: Optional[int] = None
        self._last_error = ""
        self._timeouts = 0
        self._crash_count = 0
        self._pending_notifications: list[tuple[str, dict]] = []

    # ---- 生命周期 ----

    def start(
        self,
        *,
        config: dict,
        permissions: list[str],
        trust_basis: str,
        timeout: float = REGISTER_TIMEOUT,
    ) -> dict:
        """起子进程并完成 init（加载插件 + register）。失败时清理并抛 ``SandboxError``。"""
        if getattr(sys, "frozen", False):
            raise SandboxUnavailable(
                "当前是打包运行（没有可用的 Python 解释器），不能为不可信插件起子进程；"
                "该插件不加载（fail-closed）"
            )
        executable = str(sys.executable or "").strip()
        if not executable or not Path(executable).exists():
            raise SandboxUnavailable("找不到 Python 解释器，不能为不可信插件起子进程（fail-closed）")
        if not RUNNER_PATH.is_file():
            raise SandboxUnavailable(f"沙箱 runner 缺失：{RUNNER_PATH}")

        command = [
            executable,
            "-I",
            str(RUNNER_PATH),
            "--plugin-dir",
            str(self.plugin_dir),
            "--entry",
            self.entry,
            "--plugin-id",
            self.plugin_id,
        ]
        try:
            self._proc = subprocess.Popen(
                command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=_child_env(),
            )
        except OSError as exc:
            self._proc = None
            raise SandboxUnavailable(f"启动沙箱子进程失败：{exc}") from exc

        self._reader = threading.Thread(
            target=self._reader_loop, name=f"sandbox-reader-{self.plugin_id}"[:64], daemon=True
        )
        self._reader.start()
        self._stderr_reader = threading.Thread(
            target=self._stderr_loop, name=f"sandbox-stderr-{self.plugin_id}"[:64], daemon=True
        )
        self._stderr_reader.start()

        try:
            metadata = self.request(
                "init",
                {
                    "plugin_id": self.plugin_id,
                    "plugin_dir": str(self.plugin_dir),
                    "entry": self.entry,
                    "config": dict(config or {}),
                    "permissions": list(permissions or []),
                    "trust_basis": trust_basis,
                },
                timeout=timeout,
            )
        except SandboxCallError as exc:
            # register() 自己抛错：等价进程内插件加载失败
            self.stop()
            raise SandboxError(f"沙箱插件 register() 失败：{exc.message}") from exc
        except BaseException:
            self.stop()
            raise
        if not isinstance(metadata, dict):
            self.stop()
            raise SandboxError("沙箱子进程 init 返回了非法元数据")
        self._metadata = metadata
        self._child_pid = int(metadata["pid"]) if isinstance(metadata.get("pid"), int) else None
        self._ready = True
        self._append_log("info", f"沙箱子进程已就绪（pid={self.pid}，信任依据 {trust_basis}）")
        return metadata

    @property
    def metadata(self) -> dict:
        """init 回包（注册元数据快照；registry 用它应用宿主 API）。"""
        return self._metadata

    @property
    def pid(self) -> Optional[int]:
        """**插件真正运行的 Python 进程 pid**（init 回包里自报的）。

        注意：Windows 上某些 venv（如 uv 创建的）``python.exe`` 是 launcher，
        ``Popen.pid`` 是 launcher 的 pid，真正解释器是它的子进程；这里用子进程
        自报的 pid，保证 status/日志里看到的是实际执行插件的进程。
        """
        return self._child_pid if self._child_pid is not None else (
            self._proc.pid if self._proc is not None else None
        )

    @property
    def launcher_pid(self) -> Optional[int]:
        return self._proc.pid if self._proc is not None else None

    @property
    def alive(self) -> bool:
        proc = self._proc
        return bool(proc is not None and proc.poll() is None and not self._failed)

    @property
    def failed(self) -> bool:
        return self._failed

    @property
    def ready(self) -> bool:
        return self._ready and not self._failed

    @property
    def last_error(self) -> str:
        return self._last_error

    def set_api(self, api: Any) -> None:
        """绑定宿主 ``PluginAPI``（反向数据调用/延迟注册都要用它）。"""
        self._api = api
        with self._lock:
            pending = list(self._pending_notifications)
            self._pending_notifications = []
        for kind, item in pending:
            self.apply_registration_item(kind, item)

    def stop(self, grace: float = STOP_GRACE) -> None:
        """停掉子进程（幂等；用于卸载/停用/reload）。"""
        with self._lock:
            if self._proc is None:
                return
            self._stopping = True
        proc = self._proc
        if proc.poll() is None and not self._failed:
            try:
                # shutdown 走普通 request；子进程回包后自行退出
                self.request("shutdown", {}, timeout=max(0.2, grace))
            except Exception:  # noqa: BLE001 - 停进程失败也要继续兜底杀
                pass
            try:
                proc.wait(timeout=max(0.2, grace))
            except subprocess.TimeoutExpired:
                self._terminate(proc)
        else:
            try:
                proc.wait(timeout=0.2)
            except subprocess.TimeoutExpired:  # pragma: no cover
                self._terminate(proc)
        if self._reader is not None:
            self._reader.join(timeout=1.0)
        if self._stderr_reader is not None:
            self._stderr_reader.join(timeout=0.5)

    @staticmethod
    def _terminate(proc: subprocess.Popen) -> None:
        """结束子进程（Windows 上连同 launcher 的整棵进程树）。

        ``Popen.pid`` 可能是 venv launcher（uv 等），真正解释器是它的子进程；
        只 terminate launcher 会把解释器留成孤儿，所以 Windows 用
        ``taskkill /T`` 杀掉整棵树（插件自己再 fork 的进程也在树里）。
        """
        if proc.poll() is not None:
            return
        if os.name == "nt":  # pragma: no cover - Windows 专有路径（CI 主要在这跑）
            try:
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5,
                    check=False,
                )
            except (OSError, subprocess.SubprocessError):
                pass
        try:
            proc.terminate()
            proc.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except OSError:  # pragma: no cover
                pass
        except OSError:  # pragma: no cover - 已经退出
            pass

    # ---- 调用 ----

    def request(self, method: str, params: dict, *, timeout: float = CALL_TIMEOUT) -> Any:
        """发一次 JSON-RPC 并等回包；超时/崩溃抛 ``SandboxError`` 子类。"""
        if self._failed:
            raise SandboxCrashed(f"插件沙箱子进程已失败：{self._last_error or 'unknown'}")
        proc = self._proc
        if proc is None or proc.poll() is not None:
            self._fail("子进程已退出", kill=False)
            raise SandboxCrashed(f"插件沙箱子进程已退出：{self._last_error or 'unknown'}")

        with self._lock:
            self._next_id += 1
            request_id = self._next_id
        slot: dict = {"event": threading.Event(), "message": None}
        with self._pending_lock:
            self._pending[request_id] = slot
        try:
            self._write({"id": request_id, "method": method, "params": params or {}})
            if not slot["event"].wait(timeout):
                self._timeouts += 1
                self._fail(
                    f"调用 {method} 超时（>{timeout:g}s），已终止子进程以避免卡死宿主",
                    kill=True,
                )
                raise SandboxTimeout(
                    f"插件执行超时（>{timeout:g}s），已隔离并标记失败：{method}"
                )
        finally:
            with self._pending_lock:
                self._pending.pop(request_id, None)

        message = slot.get("message") or {}
        if not isinstance(message, dict) or not message:
            # 回包槽被 _fail 唤醒（子进程崩溃）：按崩溃处理，不是插件业务错误
            raise SandboxCrashed(
                f"插件沙箱子进程已崩溃：{self._last_error or 'unknown'}"
            )
        if not message.get("ok"):
            error = message.get("error") or {}
            raise SandboxCallError(
                str(error.get("message") or "插件执行失败"),
                status_code=int(error.get("status_code") or 500),
                code=error.get("code"),
                kind=str(error.get("kind") or "exception"),
            )
        return message.get("result")

    def call_route(self, route: str, method: str, query: dict, body: Any) -> Any:
        return self.request(
            "route",
            {
                "route": route,
                "method": str(method or "GET").upper(),
                "query": dict(query or {}),
                "body": body,
            },
        )

    def call_tool(self, tool: str, args: dict) -> Any:
        return self.request("tool", {"tool": tool, "args": dict(args or {})})

    def call_hook(self, handler: str, event: str, payload: Any) -> Any:
        return self.request("hook", {"handler": handler, "event": event, "payload": payload})

    def call_event(self, handler: str, payload: Any) -> None:
        self.request("event", {"handler": handler, "payload": payload})

    def call_lifecycle(self, handler: str, event: str, context: dict) -> None:
        self.request("lifecycle", {"handler": handler, "event": event, "context": context})

    def health(self, *, timeout: float = 1.0) -> bool:
        """健康检查（ping）。只报告，不主动标记失败——调用超时才是失败信号。"""
        if not self.alive:
            return False
        try:
            result = self.request("ping", {}, timeout=timeout)
            return bool(isinstance(result, dict) and result.get("pong"))
        except SandboxError:
            return False

    def info(self) -> dict:
        proc = self._proc
        code = None
        if proc is not None:
            try:
                code = proc.poll()
            except Exception:  # noqa: BLE001
                code = None
        return {
            "mode": "subprocess",
            "transport": "jsonl",
            "python": sys.version.split()[0],
            "pid": self.pid,
            "launcher_pid": self.launcher_pid,
            "alive": self.alive,
            "ready": self._ready,
            "failed": self._failed,
            "exit_code": code,
            "last_error": self._last_error,
            "timeouts": self._timeouts,
            "crashes": self._crash_count,
        }

    # ---- 内部：写 / 读 / 失败 ----

    def _write(self, message: dict) -> None:
        proc = self._proc
        if proc is None or proc.stdin is None:
            raise SandboxCrashed("子进程 stdin 不可用")
        text = json.dumps(message, ensure_ascii=False, default=str)
        with self._write_lock:
            try:
                proc.stdin.write(text + "\n")
                proc.stdin.flush()
            except (OSError, ValueError) as exc:
                self._fail(f"写入子进程失败：{exc}", kill=True)
                raise SandboxCrashed(f"写入子进程失败：{exc}") from exc

    def _fail(self, reason: str, *, kill: bool = True) -> None:
        with self._lock:
            if self._failed:
                return
            self._failed = True
            self._last_error = str(reason)
            self._crash_count += 1
            stopping = self._stopping
        # 唤醒所有等待中的请求（它们会看到 failed 并抛 SandboxCrashed）
        with self._pending_lock:
            pending = list(self._pending.values())
        for slot in pending:
            event = slot.get("event")
            if event is not None:
                event.set()
        if kill:
            proc = self._proc
            if proc is not None and proc.poll() is None:
                self._terminate(proc)
        if stopping:
            return
        self._append_log("error", f"沙箱子进程失败：{reason}")
        callback = self.on_failure
        if callback is not None:
            try:
                callback(str(reason))
            except Exception:  # noqa: BLE001 - 回调失败不能拖垮 reader 线程
                logger.warning("沙箱失败回调异常 plugin=%s", self.plugin_id, exc_info=True)

    def _reader_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        while True:
            try:
                line = proc.stdout.readline()
            except (OSError, ValueError):  # pragma: no cover - 管道关闭
                line = ""
            if not line:
                code = None
                try:
                    code = proc.wait(timeout=0.2)
                except Exception:  # noqa: BLE001
                    pass
                if not self._stopping:
                    self._fail(f"子进程异常退出/崩溃（exit_code={code}）", kill=False)
                return
            if len(line) > MAX_LINE_BYTES:  # pragma: no cover - 恶意子进程
                self._fail("子进程输出了超长协议行，已终止", kill=True)
                return
            try:
                message = json.loads(line)
            except ValueError:
                self._append_log("warning", f"沙箱非协议输出（已忽略）：{line[:300].strip()}")
                continue
            if not isinstance(message, dict):
                continue
            self._dispatch(message)

    def _dispatch(self, message: dict) -> None:
        request_id = message.get("id")
        method = message.get("method")
        if request_id is None:
            if method == "log":
                params = message.get("params") or {}
                self._append_log(str(params.get("level") or "info"), str(params.get("message") or ""))
            elif method == "register":
                params = message.get("params") or {}
                self._handle_registration_notification(
                    str(params.get("kind") or ""), params.get("item") or {}
                )
            return
        if method is None:
            with self._pending_lock:
                slot = self._pending.get(int(request_id))
            if slot is not None:
                slot["message"] = message
                slot["event"].set()
            return
        self._handle_reverse_request(message)

    def _handle_reverse_request(self, message: dict) -> None:
        request_id = message.get("id")
        method = str(message.get("method") or "")
        params = message.get("params") or {}
        try:
            result = self._run_reverse(method, params)
        except Exception as exc:  # noqa: BLE001 - 错误要回给子进程，不能让宿主线程炸
            self._write(
                {
                    "id": request_id,
                    "ok": False,
                    "error": _error_payload(exc),
                }
            )
            return
        try:
            self._write({"id": request_id, "ok": True, "result": result})
        except SandboxError:  # pragma: no cover - 子进程已死
            return

    def _run_reverse(self, method: str, params: dict) -> Any:
        api = self._api
        if api is None:
            raise SandboxError("宿主 PluginAPI 尚未绑定")
        if method == "data.set":
            api.data.set(
                str(params.get("namespace") or ""),
                str(params.get("record_id") or ""),
                params.get("payload"),
                schema_version=params.get("schema_version"),
            )
            return None
        if method == "data.get":
            return api.data.get(
                str(params.get("namespace") or ""), str(params.get("record_id") or "")
            )
        if method == "data.list":
            return api.data.list(
                str(params.get("namespace") or ""),
                limit=int(params.get("limit") or 100),
                cursor=params.get("cursor"),
            )
        if method == "data.delete":
            return bool(
                api.data.delete(
                    str(params.get("namespace") or ""), str(params.get("record_id") or "")
                )
            )
        if method == "state.get":
            return api.state.get(str(params.get("namespace") or ""))
        if method == "state.set":
            api.state.set(str(params.get("namespace") or ""), params.get("payload"))
            return None
        if method == "state.delete":
            api.state.delete(str(params.get("namespace") or ""))
            return None
        if method == "plugin.data_dir":
            return str(api.data_dir)
        raise SandboxError(f"不支持的子进程反向调用：{method}")

    # ---- 内部：日志 / 注册 ----

    def _append_log(self, level: str, message: str) -> None:
        text = str(message or "")
        if not text:
            return
        try:
            from .. import log_buffer

            log_buffer.append(self.plugin_id, str(level or "info"), text)
        except Exception:  # noqa: BLE001 - 日志失败不能影响运行
            pass
        logger.debug("[sandbox:%s] %s", self.plugin_id, text)

    def _stderr_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        try:
            for line in proc.stderr:
                text = line.rstrip()
                if not text:
                    continue
                lowered = text.lower()
                level = "warning" if ("traceback" in lowered or "error" in lowered) else "info"
                self._append_log(level, f"[plugin stderr] {text[:1000]}")
        except (OSError, ValueError):  # pragma: no cover - 管道关闭
            return

    def _handle_registration_notification(self, kind: str, item: dict) -> None:
        with self._lock:
            if self._api is None:
                self._pending_notifications.append((kind, item))
                return
        self.apply_registration_item(kind, item)

    # ---- 注册元数据 → 宿主 PluginAPI ----

    def apply_registration_item(self, kind: str, item: dict) -> None:
        """把沙箱上报的一条注册元数据交给宿主真正的 ``PluginAPI`` 再校验一次。"""
        api = self._api
        if api is None:
            return
        try:
            _apply_registration_item(api, self, kind, item)
        except Exception as exc:  # noqa: BLE001 - 延迟注册失败只记 warning（不拖垮插件）
            message = f"沙箱插件延迟注册 {kind} 被拒绝：{exc}"
            self._append_log("warning", message)
            callback = self.on_registration_error
            if callback is not None:
                try:
                    callback(message)
                except Exception:  # noqa: BLE001
                    logger.debug("沙箱注册错误回调异常", exc_info=True)


# ---------------------------------------------------------------- 错误载荷


def _error_payload(exc: BaseException) -> dict:
    try:
        from ...core.errors import AppError
    except Exception:  # pragma: no cover - 理论上宿主一定有
        AppError = ()  # type: ignore[assignment,misc]
    if AppError and isinstance(exc, AppError):
        return {
            "message": exc.message,
            "status_code": int(exc.status_code or 400),
            "code": exc.code,
            "kind": "app_error",
        }
    return {
        "message": f"{type(exc).__name__}: {exc}",
        "status_code": 500,
        "code": "PLUGIN_SANDBOX_HOST_ERROR",
        "kind": "exception",
    }


# ---------------------------------------------------------------- 注册元数据应用


_PY_TYPES = {
    "string": str,
    "integer": int,
    "number": float,
    "boolean": bool,
    "array": list,
    "object": dict,
    "null": type(None),
}


def _py_type(spec: Any) -> type:
    if isinstance(spec, str):
        return _PY_TYPES.get(spec.strip().lower(), str)
    return str


def _make_tool_proxy(client: SandboxClient, meta: dict) -> Callable:
    """按上报的参数 schema 造一个「签名正确」的宿主 proxy 函数（供 Tina Tools 用）。"""
    name = str(meta.get("name") or "tool")
    description = str(meta.get("description") or "")
    parameters = meta.get("parameters") or {}
    properties = parameters.get("properties") or {}
    required = {str(item) for item in (parameters.get("required") or [])}
    handler = str(meta.get("handler") or "")

    def _proxy(**kwargs):
        try:
            return client.call_tool(name, kwargs)
        except SandboxCallError as exc:
            raise RuntimeError(exc.message) from exc
        except SandboxError as exc:
            raise RuntimeError(str(exc)) from exc

    parameters_list = []
    annotations: dict[str, Any] = {}
    args_docs: list[str] = []
    for param_name, spec in properties.items():
        if not isinstance(param_name, str) or not param_name.isidentifier():
            continue
        annotation = _py_type((spec or {}).get("type"))
        default = inspect.Parameter.empty if param_name in required else None
        parameters_list.append(
            inspect.Parameter(
                param_name,
                inspect.Parameter.POSITIONAL_OR_KEYWORD,
                default=default,
                annotation=annotation,
            )
        )
        annotations[param_name] = annotation
        doc = str((spec or {}).get("description") or "").strip()
        if doc:
            args_docs.append(f"    {param_name}: {doc.splitlines()[0][:200]}")

    doc = description
    if args_docs:
        doc = (doc + "\n\nArgs:\n" + "\n".join(args_docs)).strip()

    _proxy.__name__ = name
    _proxy.__qualname__ = name
    _proxy.__doc__ = doc
    _proxy.__annotations__ = annotations
    try:
        _proxy.__signature__ = inspect.Signature(parameters_list)  # type: ignore[attr-defined]
    except ValueError:  # pragma: no cover - 重名/非法参数
        pass
    _proxy._sandbox_handler = handler  # type: ignore[attr-defined]
    return _proxy


def _make_route_proxy(client: SandboxClient, route: str, methods: tuple[str, ...]) -> Callable:
    async def _proxy(request: Request):  # noqa: ANN001 - FastAPI 按注解注入 Request
        body: Any = None
        raw_method = str(getattr(request, "method", "GET") or "GET").upper()
        if raw_method not in ("GET", "HEAD", "OPTIONS"):
            try:
                raw = await request.body()
            except Exception:  # noqa: BLE001 - 读 body 失败按空处理
                raw = b""
            if raw:
                try:
                    body = json.loads(raw.decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    raise HTTPException(  # noqa: TRY003
                        status_code=400, detail="插件接口只接受 JSON 请求体"
                    ) from None
        query = {str(key): str(value) for key, value in (getattr(request, "query_params", {}) or {}).items()}
        try:
            if run_in_threadpool is not None:
                return await run_in_threadpool(client.call_route, route, raw_method, query, body)
            return client.call_route(route, raw_method, query, body)
        except SandboxCallError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
        except SandboxTimeout as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except SandboxError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    _proxy.__name__ = f"sandbox_route_{route.strip('/').replace('/', '_') or 'root'}"
    _proxy._sandbox_route = route  # type: ignore[attr-defined]
    _proxy._sandbox_methods = methods  # type: ignore[attr-defined]
    return _proxy


def _make_hook_proxy(client: SandboxClient, handler: str, event: str) -> Callable:
    def _proxy(payload):
        try:
            return client.call_hook(handler, event, payload)
        except SandboxCallError as exc:
            raise RuntimeError(exc.message) from exc
        except SandboxError as exc:
            raise RuntimeError(str(exc)) from exc

    _proxy.__name__ = f"sandbox_hook_{event}".replace(".", "_")
    return _proxy


def _make_event_proxy(client: SandboxClient, handler: str, event: str) -> Callable:
    def _proxy(payload):
        client.call_event(handler, payload)

    _proxy.__name__ = f"sandbox_event_{event}".replace(".", "_")
    return _proxy


def _make_lifecycle_proxy(client: SandboxClient, handler: str, event: str) -> Callable:
    def _proxy(context):
        client.call_lifecycle(handler, event, dict(context or {}))

    _proxy.__name__ = f"sandbox_lifecycle_{event}"
    return _proxy


def _make_material_proxy(client: SandboxClient, kind_id: str) -> Callable:
    def _proxy(ctx):  # noqa: ANN001 - 资料流水线 ctx 不可序列化
        raise RuntimeError(
            "资料处理钩子需要可信插件（进程内运行）；不可信插件在沙箱子进程里不能接管资料流水线"
        )

    _proxy.__name__ = f"sandbox_material_{kind_id}"
    return _proxy


def _apply_registration_item(api: Any, client: SandboxClient, kind: str, item: dict) -> None:
    """单条注册元数据 → 宿主 PluginAPI 方法（权限/信任门全部照旧）。"""
    if not isinstance(item, dict):
        return
    if kind == "route":
        path = str(item.get("path") or "")
        methods = tuple(str(method).upper() for method in (item.get("methods") or ("GET",)))
        api.route(path, _make_route_proxy(client, path, methods), methods)
        return
    if kind == "tool":
        api.tool(_make_tool_proxy(client, item))
        return
    if kind == "skill":
        api.skill(
            str(item.get("name") or ""),
            str(item.get("description") or ""),
            instruction=item.get("instruction"),
            tools=list(item.get("tools") or []),
            icon=item.get("icon"),
        )
        return
    if kind == "prompt":
        api.prompt(
            str(item.get("target") or ""),
            str(item.get("slot") or ""),
            str(item.get("mode") or "append"),
            str(item.get("text") or ""),
        )
        return
    if kind == "prompt_section":
        api.prompt_section(str(item.get("text") or ""))
        return
    if kind == "page":
        api.page(
            str(item.get("name") or ""),
            item.get("layout"),
            title=item.get("title"),
            icon=item.get("icon"),
        )
        return
    if kind == "extensions":
        api.extensions(str(item.get("slot") or ""), item.get("items"))
        return
    if kind == "material_kind":
        api.material_kind(
            item.get("kind_id"),
            str(item.get("title") or ""),
            str(item.get("description") or ""),
            examples=list(item.get("examples") or []) or None,
            priority=int(item.get("priority") or 100),
        )
        return
    if kind == "material_handler":
        api.material_handler(
            str(item.get("kind_id") or ""),
            _make_material_proxy(client, str(item.get("kind_id") or "")),
        )
        return
    if kind == "hook":
        api.on(
            str(item.get("event") or ""),
            _make_hook_proxy(client, str(item.get("handler") or ""), str(item.get("event") or "")),
            int(item.get("priority") or 100),
        )
        return
    if kind == "event":
        api.on_event(
            str(item.get("event") or ""),
            _make_event_proxy(client, str(item.get("handler") or ""), str(item.get("event") or "")),
            int(item.get("priority") or 100),
        )
        return
    if kind == "lifecycle":
        api.lifecycle(
            str(item.get("event") or ""),
            _make_lifecycle_proxy(client, str(item.get("handler") or ""), str(item.get("event") or "")),
            int(item.get("priority") or 100),
        )
        return


#: 注册元数据的应用顺序（有依赖的排在后面：tools 先于 skill，kinds 先于 handler）。
REGISTRATION_ORDER = (
    "route",
    "tool",
    "skill",
    "prompt",
    "prompt_section",
    "page",
    "extensions",
    "material_kind",
    "material_handler",
    "hook",
    "event",
    "lifecycle",
)

#: 单数 kind → 子进程 init 回包里的列表字段名（延迟注册通知仍用单数 kind）。
_METADATA_KEYS = {
    "route": "routes",
    "tool": "tools",
    "skill": "skills",
    "prompt": "prompts",
    "prompt_section": "prompt_sections",
    "page": "pages",
    "extensions": "extensions",
    "material_kind": "material_kinds",
    "material_handler": "material_handlers",
    "hook": "hooks",
    "event": "events",
    "lifecycle": "lifecycle",
}


def apply_registration(api: Any, client: SandboxClient, metadata: dict) -> None:
    """把子进程上报的完整注册元数据应用到一个**新的宿主 PluginAPI** 上。

    关键点：**走的是宿主真 API**，所以权限（403）、信任门（提示词/技能/page 降级）、
    组件树校验、同名页面覆盖等既有语义全部保留；沙箱子进程只是代码执行环境。
    任何 ``AppError``（例如非法页面）都会抛回调用方 → 等价进程内「register 失败」。
    """
    client.set_api(api)
    for kind in REGISTRATION_ORDER:
        items = metadata.get(_METADATA_KEYS[kind], [])
        if not isinstance(items, list):
            continue
        if kind == "prompt_section":
            # init 回包里是纯字符串数组；延迟注册通知里是 {"text": ...}
            for entry in items:
                text = entry.get("text") if isinstance(entry, dict) else entry
                api.prompt_section(str(text or ""))
            continue
        for item in items:
            _apply_registration_item(api, client, kind, item)
