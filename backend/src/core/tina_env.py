"""``tina.env``（LLM 配置）的读写。

为什么单独拎出来：以前只有 ``api/system.py`` 读写它，现在「网关优先、tina.env
兜底」的逻辑在 ``services/gateway.py`` 里也要读，两边各抄一份解析器迟早跑偏。

格式就是 ``KEY=VALUE``，支持 ``#`` 注释和空行；写入时保留原有顺序与注释，
新键追加到末尾（用户手改过的文件不会被打乱）。
"""

from __future__ import annotations

import logging
from pathlib import Path

from .paths import tina_env_path

logger = logging.getLogger(__name__)


def env_path() -> Path:
    """当前读写的 tina.env 路径（开发：仓库根目录；冻结：exe 同目录）。"""
    return tina_env_path()


def read_env(path: Path | None = None) -> dict:
    """解析 tina.env → dict（读不到 / 读坏了返回空 dict）。"""
    target = path or env_path()
    out: dict = {}
    if not target.is_file():
        return out
    try:
        for line in target.read_text(encoding="utf-8").splitlines():
            text = line.strip()
            if not text or text.startswith("#") or "=" not in text:
                continue
            key, _, value = text.partition("=")
            out[key.strip()] = value.strip().strip("'\"")
    except OSError:
        logger.warning("读取 %s 失败", target, exc_info=True)
    return out


def write_env(updates: dict, path: Path | None = None) -> None:
    """更新 tina.env 里指定的键，保留注释和顺序；新键追加到末尾。

    OSError 由调用方翻译成用户能看懂的提示（这里是底层写盘）。
    """
    target = path or env_path()
    lines: list[str] = []
    if target.is_file():
        try:
            lines = target.read_text(encoding="utf-8").splitlines()
        except OSError:
            lines = []

    seen: set[str] = set()
    merged: list[str] = []
    for line in lines:
        text = line.strip()
        if text and not text.startswith("#") and "=" in text:
            key = text.split("=", 1)[0].strip()
            if key in updates:
                merged.append(f"{key}={updates[key]}")
                seen.add(key)
                continue
        merged.append(line)
    for key, value in updates.items():
        if key not in seen:
            merged.append(f"{key}={value}")

    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("\n".join(merged).rstrip() + "\n", encoding="utf-8")


def llm_key(data: dict | None = None) -> str:
    """tina.env 里的 LLM key（兼容老的 ``DEEPSEEK_API_KEY``）。"""
    env = read_env() if data is None else data
    return str(env.get("LLM_API_KEY") or env.get("DEEPSEEK_API_KEY") or "").strip()
