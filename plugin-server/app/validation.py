"""上传包校验：zin 结构、路径安全、plugin.json 合法性。

规则与客户端安装器保持一致（backend/src/plugins/external.py）：
- 20MB / 5000 条目上限，按实际写入字节计数（不信 zip 头）
- 拒绝绝对路径 / `..` / 盘符 / 反斜杠
- plugin.json 必须在根目录或唯一的顶层目录里
"""

from __future__ import annotations

import json
import re
import zipfile
from pathlib import Path

_ID_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
_VERSION_RE = re.compile(r"^\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.\-]+)?$")
_API_VERSION = "1"
_REQUIRED = ("id", "name", "version", "api_version", "entry")


class ValidationError(ValueError):
    pass


def _safe_name(name: str) -> str:
    text = str(name or "").replace("\\", "/")
    if not text or text.startswith("/") or "://" in text:
        raise ValidationError(f"非法路径：{name}")
    parts = [p for p in text.split("/") if p not in ("", ".")]
    if not parts or ".." in parts or ":" in parts[0]:
        raise ValidationError(f"非法路径：{name}")
    return "/".join(parts)


def inspect_zip(path: Path, *, max_bytes: int, max_entries: int) -> dict:
    try:
        zf = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError) as exc:
        raise ValidationError(f"不是有效的 zip：{exc}") from exc

    with zf:
        infos = [i for i in zf.infolist() if not i.is_dir()]
        if len(infos) > max_entries:
            raise ValidationError(f"文件太多（{len(infos)} 个）")
        total = 0
        names: list[str] = []
        for info in infos:
            name = _safe_name(info.filename)
            if name.startswith("__MACOSX/"):
                continue
            names.append(name)
            total += info.file_size  # 预检；真正写入时还会按实际字节复核
            if total > max_bytes:
                raise ValidationError("解压后超过大小上限")

        # 找 plugin.json：根目录或唯一顶层目录
        roots = [n for n in names if n.endswith("plugin.json") and n.count("/") <= 1]
        if not roots:
            raise ValidationError("压缩包里没有 plugin.json")
        if len(roots) > 1:
            raise ValidationError("压缩包里有多份 plugin.json，无法确定用哪个")
        manifest_path = roots[0]

        try:
            raw = json.loads(zf.read(manifest_path).decode("utf-8-sig"))
        except (KeyError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValidationError(f"plugin.json 不是合法 JSON：{exc}") from exc

    if not isinstance(raw, dict):
        raise ValidationError("plugin.json 顶层必须是对象")
    missing = [k for k in _REQUIRED if not str(raw.get(k) or "").strip()]
    if missing:
        raise ValidationError("缺少必填字段：" + "、".join(missing))

    plugin_id = str(raw["id"]).strip()
    if not _ID_RE.match(plugin_id):
        raise ValidationError(f"插件 id 不合法：{plugin_id}")
    version = str(raw["version"]).strip()
    if not _VERSION_RE.match(version):
        raise ValidationError(f"version 不合法：{version}")
    if str(raw["api_version"]).strip() != _API_VERSION:
        raise ValidationError(f"api_version 需要 {_API_VERSION}，收到 {raw['api_version']}")

    entry = str(raw["entry"]).strip().replace("\\", "/")
    if entry.startswith("/") or ".." in entry.split("/"):
        raise ValidationError(f"entry 必须是包内相对路径：{entry}")
    prefix = manifest_path[: -len("plugin.json")]
    if entry and f"{prefix}{entry}" not in names:
        raise ValidationError(f"entry 指向的文件不存在：{entry}")

    return {
        "id": plugin_id,
        "name": str(raw["name"]).strip(),
        "version": version,
        "api_version": _API_VERSION,
        "entry": entry,
        "description": str(raw.get("description") or "").strip(),
        "author": str(raw.get("author") or "").strip(),
        "official": bool(raw.get("official") or False),
        "permissions": [str(p) for p in (raw.get("permissions") or [])],
        "raw": raw,
    }
