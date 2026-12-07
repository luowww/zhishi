#!/usr/bin/env python3
"""把 ``backend/official_plugins/<plugin_id>/`` 打成可上传到插件市场的 zip。

官方插件有两种「分发形态」，都从**同一份包源**来：

1. **随主程序预装**：``backend/official_plugins/<id>/`` → 首次启动复制到
   ``storage/plugins/<id>/``（见 ``plugins/external.py::preinstall_official_plugins``）；
2. **市场分发/升级**：本脚本打成 zip → 管理员上传到插件市场 → 审核通过 →
   管理员标记 official → 客户端安装时市场返回 ``official: true`` + sha256，
   安装台账写服务端 official（信任级别 official）。

为什么单独一个脚本而不是让市场直接扫源码目录
----------------------------------------------
市场只接受 zip、并且要校验 ``plugin.json``；zip 内容决定 sha256，客户端下载后
再按市场返回的 sha256 复核。本脚本保证**same source → same zip → same sha256**
（文件按相对路径排序、固定 zip 时间戳），便于复现构建和排查。

用法::

    # 打一个官方插件（输出到 dist/official_plugins/）
    python scripts/build_official_plugin.py english_wordbook

    # 指定输出目录
    python scripts/build_official_plugin.py english_wordbook --out build/market

    # 打包全部官方插件
    python scripts/build_official_plugin.py --all

输出一行 JSON（可用 ``--json`` 只输出机器可读结果；默认也打印一行 JSON）：:

    {"ok": true, "built": [{"plugin_id": ..., "version": ..., "sha256": ...}]}

设计约束
--------
- 包内**不带** ``data/``（运行期数据）与 ``__pycache__`` / ``*.pyc``；
- ``plugin.json`` 必须在包根目录（入口 ``entry`` 相对包根）；
- 目录名必须等于 ``plugin.json`` 的 ``id``；
- 不做网络/上传：上传动作留给市场后台或运营脚本。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import zipfile
from pathlib import Path

#: 仓库根目录（scripts/ 的上一级）
REPO_ROOT = Path(__file__).resolve().parent.parent
OFFICIAL_PLUGINS_ROOT = REPO_ROOT / "backend" / "official_plugins"
DEFAULT_OUT_DIR = REPO_ROOT / "dist" / "official_plugins"

MANIFEST_NAME = "plugin.json"
DATA_DIR_NAME = "data"
#: 固定 zip 时间戳（1980-01-01，zip 格式能表示的最早时间）→ 构建可复现
ZIP_DATE_TIME = (1980, 1, 1, 0, 0, 0)
#: 不打包的文件/目录（运行期数据、缓存、版本库元数据、系统垃圾）
SKIP_DIR_NAMES = frozenset(
    {DATA_DIR_NAME, "__pycache__", ".git", ".svn", ".hg", ".pytest_cache", ".mypy_cache"}
)
SKIP_FILE_NAMES = frozenset({".DS_Store", "Thumbs.db"})
#: 单插件包上限（和客户端/服务端一致：20MB）
MAX_OFFICIAL_ZIP_BYTES = 20 * 1024 * 1024

_REQUIRED_FIELDS = ("id", "name", "version", "api_version", "entry")


class BuildError(RuntimeError):
    """包源不合法 / 打包失败（CLI 会转成非 0 退出码）。"""


def _read_manifest(plugin_dir: Path) -> dict:
    path = plugin_dir / MANIFEST_NAME
    if not path.is_file():
        raise BuildError(f"{plugin_dir} 缺少 {MANIFEST_NAME}")
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        raise BuildError(f"{path} 不是合法 JSON：{exc}") from exc
    if not isinstance(raw, dict):
        raise BuildError(f"{path} 顶层必须是 JSON 对象")
    return raw


def _validate(plugin_dir: Path, manifest: dict) -> None:
    """最小清单校验（不引入后端依赖；安装时后端会做完整的 validate_manifest）。"""
    missing = [k for k in _REQUIRED_FIELDS if not str(manifest.get(k) or "").strip()]
    if missing:
        raise BuildError(f"plugin.json 缺少必填字段：{'、'.join(missing)}")
    plugin_id = str(manifest["id"]).strip()
    if plugin_id != plugin_dir.name:
        raise BuildError(
            f"目录名 {plugin_dir.name} 与 plugin.json 的 id={plugin_id} 不一致"
            "（预装/安装都要求目录名 == id）"
        )
    entry = str(manifest["entry"]).strip().replace("\\", "/")
    if not entry or entry.startswith("/") or ".." in Path(entry).parts:
        raise BuildError(f"entry 必须是包内相对路径：{manifest['entry']}")
    entry_path = plugin_dir / entry
    if not entry_path.is_file():
        raise BuildError(f"entry 指向的文件不存在：{entry_path}")


def _iter_package_files(plugin_dir: Path) -> list[Path]:
    """插件目录内要打进 zip 的文件（排序后返回，保证可复现）。

    跳过运行期数据、缓存、VCS 元数据、系统垃圾与隐藏文件；符号链接一律拒绝。
    """
    files: list[Path] = []
    for path in sorted(plugin_dir.rglob("*")):
        if path.is_symlink():
            raise BuildError(f"官方插件包源包含符号链接，拒绝打包：{path}")
        if not path.is_file():
            continue
        rel = path.relative_to(plugin_dir)
        if any(part in SKIP_DIR_NAMES or part.startswith(".") for part in rel.parts):
            continue
        if path.name in SKIP_FILE_NAMES or path.name.startswith(".") or path.suffix == ".pyc":
            continue
        files.append(path)
    return files


def _packaged_manifest_bytes(path: Path) -> bytes:
    """打包时**去掉 plugin.json 里的 ``official``**（P3-3）。

    包内自声明 official 不参与信任（P4-1），留着只会误导；official 由市场签发 +
    客户端签名校验决定。其它字段原样保留。
    """
    try:
        manifest = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError):
        return path.read_bytes()
    if isinstance(manifest, dict) and "official" in manifest:
        manifest = {k: v for k, v in manifest.items() if k != "official"}
        return json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    return path.read_bytes()


def build_plugin_zip(plugin_id: str, out_dir: Path | str | None = None) -> dict:
    """把一个官方插件打成 zip，返回 ``{plugin_id, name, version, sha256, size, path}``。

    同名 zip（``<id>-<version>.zip``）会覆盖旧文件——包源是唯一事实来源。
    """
    plugin_id = str(plugin_id or "").strip()
    if not plugin_id or "/" in plugin_id or "\\" in plugin_id or ".." in plugin_id:
        raise BuildError(f"插件 id 不合法：{plugin_id!r}")
    plugin_dir = OFFICIAL_PLUGINS_ROOT / plugin_id
    if not plugin_dir.is_dir():
        raise BuildError(f"官方插件包源不存在：{plugin_dir}")

    manifest = _read_manifest(plugin_dir)
    _validate(plugin_dir, manifest)
    version = str(manifest["version"]).strip()

    target_dir = Path(out_dir) if out_dir is not None else DEFAULT_OUT_DIR
    target_dir.mkdir(parents=True, exist_ok=True)
    zip_path = target_dir / f"{plugin_id}-{version}.zip"

    files = _iter_package_files(plugin_dir)
    if not files:
        raise BuildError(f"{plugin_dir} 里没有可打包的文件")

    total = 0
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for path in files:
            arcname = path.relative_to(plugin_dir).as_posix()
            info = zipfile.ZipInfo(arcname, date_time=ZIP_DATE_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            data = (
                _packaged_manifest_bytes(path)
                if arcname == MANIFEST_NAME
                else path.read_bytes()
            )
            total += len(data)
            if total > MAX_OFFICIAL_ZIP_BYTES:
                zip_path.unlink(missing_ok=True)
                raise BuildError(
                    f"{plugin_id} 打包后超过 {MAX_OFFICIAL_ZIP_BYTES // (1024 * 1024)}MB 上限"
                )
            zf.writestr(info, data)

    sha256 = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    return {
        "plugin_id": plugin_id,
        "name": str(manifest.get("name") or plugin_id),
        "version": version,
        "sha256": sha256,
        "size": zip_path.stat().st_size,
        "files": len(files),
        "path": str(zip_path),
    }


def discover_official_plugins() -> list[str]:
    """列出所有官方插件 id（``backend/official_plugins/`` 下的子目录）。"""
    if not OFFICIAL_PLUGINS_ROOT.is_dir():
        return []
    return sorted(
        path.name
        for path in OFFICIAL_PLUGINS_ROOT.iterdir()
        if path.is_dir() and not path.name.startswith((".", "_"))
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="把 backend/official_plugins/<id>/ 打成市场分发的 zip"
    )
    parser.add_argument("plugin_id", nargs="?", help="官方插件 id（例如 english_wordbook）")
    parser.add_argument("--all", action="store_true", help="打包全部官方插件")
    parser.add_argument(
        "--out",
        default=None,
        help=f"输出目录（默认 {DEFAULT_OUT_DIR}）",
    )
    parser.add_argument("--json", action="store_true", help="只输出机器可读 JSON")
    args = parser.parse_args(argv)

    if args.all and args.plugin_id:
        parser.error("--all 和 plugin_id 不能同时给")
    if not args.all and not args.plugin_id:
        parser.error("需要 plugin_id 或 --all")

    ids = discover_official_plugins() if args.all else [args.plugin_id]
    built: list[dict] = []
    errors: list[dict] = []
    for plugin_id in ids:
        try:
            built.append(build_plugin_zip(plugin_id, args.out))
        except BuildError as exc:
            errors.append({"plugin_id": plugin_id, "error": str(exc)})

    result = {"ok": not errors, "built": built, "errors": errors}
    print(json.dumps(result, ensure_ascii=False))
    if not args.json:
        for item in built:
            print(
                f"已打包 {item['plugin_id']} v{item['version']} → {item['path']}"
                f"（sha256 {item['sha256'][:12]}…，{item['files']} 个文件）",
                file=sys.stderr,
            )
        for item in errors:
            print(f"打包失败 {item['plugin_id']}：{item['error']}", file=sys.stderr)
    return 0 if not errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
