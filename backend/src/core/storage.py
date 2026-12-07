"""文件存储服务。

布局（每个 zhixu 账号一份，根目录随 ``database.switch_user()`` 变）：

  storage_dir/
    documents/{doc_id}/          # 每文档独立文件夹
      original.{ext}             # 原始上传文件
      parsed.md                  # 分页拼接的全文（带「第 N 页」标题，供预览/RAG）
      manifest.json              # {total_pages, pages_dir}
      pages/page_001.md ...      # 按页解析产物（出题/伴学的真源）
      images/                    # 该文档的图片（图床引用目录）
    thumbnails/{doc_id}.png      # 文档封面缩略图

匿名（未登录 zhixu）用 ``config.yml`` 的 ``storage_dir``；
登录后是 ``<data>/users/<account_key>/storage``。插件/skill 例外，它们是设备级的
（``config.device_storage_dir``）。

图床说明：
- 所有 md 图片统一以相对路径 images/{file_name} 引用
- 图片实际命名 image_{文档名}-{页码}-{图序号}-{5位uuid}.png（见 images 服务）
- DB（document_images）记录 文档→页→序号→文件名→相对路径
"""

from __future__ import annotations

import json
import re
import shutil
import time
from pathlib import Path

from .config import config

_PAGE_HEAD_RE = re.compile(r"^#{1,3}\s*第\s*(\d+)\s*页\b")
_UPLOAD_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$")


def _safe_child(parent: Path, name: str) -> Path | None:
    """将单个路径段解析到 parent 下，阻止目录穿越（.. / 分隔符 / 空字节 / 软链逃逸）。"""
    raw = str(name or "").strip()
    if not raw or raw in (".", "..") or "/" in raw or "\\" in raw or "\x00" in raw:
        return None
    root = parent.resolve()
    candidate = (root / raw).resolve()
    try:
        candidate.relative_to(root)
    except ValueError:
        return None
    return candidate


def _with_page_heading(num: int, text: str) -> str:
    body = (text or "").strip()
    m = _PAGE_HEAD_RE.match(body)
    if m:
        if int(m.group(1)) == num:
            return body
        body = _PAGE_HEAD_RE.sub("", body, count=1).lstrip()
    return f"## 第 {num} 页\n\n{body}" if body else f"## 第 {num} 页"


class StorageService:
    """文件存储门面。

    根目录**不是固定的**：默认取 ``config.storage_dir``，而 ``config.storage_dir``
    会跟着 ``database.switch_user()`` 变（每个 zhixu 账号一个 storage）。
    所以 ``storage`` 这个模块级单例换账号后自动指向新账号的目录，不用重建。

    传 ``base_dir`` 可以钉死一个目录（测试/导出用，不跟账号切换）。
    """

    def __init__(self, base_dir: str | Path | None = None) -> None:
        self._fixed_base = Path(base_dir).resolve() if base_dir else None

    @property
    def base(self) -> Path:
        """当前用户的 storage 根目录（随切库变化，自动创建）。"""
        d = self._fixed_base or Path(config.storage_dir)
        d = Path(d).resolve()
        d.mkdir(parents=True, exist_ok=True)
        return d

    # ---- 文档文件夹 ----

    def document_dir(self, doc_id: str) -> Path:
        docs_root = self.base / "documents"
        docs_root.mkdir(parents=True, exist_ok=True)
        d = _safe_child(docs_root, doc_id)
        if d is None:
            raise ValueError("非法文档路径")
        d.mkdir(parents=True, exist_ok=True)
        return d

    def images_dir(self, doc_id: str) -> Path:
        d = self.document_dir(doc_id) / "images"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def pages_dir(self, doc_id: str) -> Path:
        d = self.document_dir(doc_id) / "pages"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def save_original(self, doc_id: str, filename: str, content: bytes) -> Path:
        """保存原始上传文件到文档文件夹。"""
        ext = Path(filename).suffix.lower()
        path = self.document_dir(doc_id) / f"original{ext}"
        path.write_bytes(content)
        return path

    def read_original(self, doc_id: str) -> bytes | None:
        for p in self.document_dir(doc_id).glob("original.*"):
            return p.read_bytes()
        return None

    def original_path(self, doc_id: str) -> Path | None:
        for p in self.document_dir(doc_id).glob("original.*"):
            return p
        return None

    def save_parsed(self, doc_id: str, content: str) -> Path:
        """保存解析后的 markdown 全文。"""
        path = self.document_dir(doc_id) / "parsed.md"
        path.write_text(content, encoding="utf-8")
        return path

    def read_parsed(self, doc_id: str) -> str | None:
        path = self.document_dir(doc_id) / "parsed.md"
        if path.is_file():
            return path.read_text(encoding="utf-8")
        return None

    def save_pages(self, doc_id: str, page_texts: list[str]) -> None:
        """按页保存解析产物（page_001.md 等），并写 manifest；parsed.md 由分页拼接。"""
        pages = self.pages_dir(doc_id)
        keep = set()
        bodies: list[str] = []
        for i, text in enumerate(page_texts, 1):
            name = f"page_{i:03d}.md"
            keep.add(name)
            body = _with_page_heading(i, text)
            bodies.append(body)
            (pages / name).write_text(body, encoding="utf-8")
        for p in pages.glob("page_*.md"):
            if p.name not in keep:
                p.unlink()
        manifest = {"version": 1, "total_pages": len(bodies), "pages_dir": "pages"}
        (self.document_dir(doc_id) / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        if bodies:
            self.save_parsed(doc_id, "\n\n".join(bodies))

    def list_pages(self, doc_id: str) -> list[tuple[int, Path]]:
        pages: list[tuple[int, Path]] = []
        d = self.document_dir(doc_id) / "pages"
        if d.is_dir():
            for p in sorted(d.glob("page_*.md")):
                num = int(p.stem.split("_")[1])
                pages.append((num, p))
        return pages

    def read_page(self, doc_id: str, page_number: int) -> str | None:
        path = self.document_dir(doc_id) / "pages" / f"page_{page_number:03d}.md"
        if path.is_file():
            return path.read_text(encoding="utf-8")
        return None

    def ensure_page_headings(self, doc_id: str) -> bool:
        """给已有分页补上「第 N 页」标题，并按分页重写 parsed.md。已规范则跳过。"""
        listed = self.list_pages(doc_id)
        if not listed:
            return False
        first = listed[0][1].read_text(encoding="utf-8")
        man = self.document_dir(doc_id) / "manifest.json"
        if _PAGE_HEAD_RE.match(first.strip()) and man.is_file():
            return False
        changed = False
        bodies: list[str] = []
        for num, path in listed:
            raw = path.read_text(encoding="utf-8")
            body = _with_page_heading(num, raw)
            bodies.append(body)
            if body != raw:
                path.write_text(body, encoding="utf-8")
                changed = True
        man.write_text(
            json.dumps({"version": 1, "total_pages": len(listed), "pages_dir": "pages"}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        self.save_parsed(doc_id, "\n\n".join(bodies))
        return True

    def save_image(self, doc_id: str, file_name: str, content: bytes) -> Path:
        """保存图片到文档 images 目录。"""
        path = _safe_child(self.images_dir(doc_id), file_name)
        if path is None:
            raise ValueError("非法图片文件名")
        path.write_bytes(content)
        return path

    def read_image(self, doc_id: str, file_name: str) -> bytes | None:
        try:
            images = self.images_dir(doc_id)
        except ValueError:
            return None
        path = _safe_child(images, file_name)
        if path is not None and path.is_file():
            return path.read_bytes()
        return None

    # ---- 对话/刷题上传的图片（不绑定文档）----

    def uploads_dir(self) -> Path:
        d = self.base / "uploads"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def upload_path(self, file_name: str) -> Path:
        return self.uploads_dir() / file_name

    def save_upload(self, file_name: str, content: bytes) -> Path:
        path = self.upload_path(file_name)
        path.write_bytes(content)
        return path

    def read_upload(self, file_name: str) -> bytes | None:
        path = self.upload_path(file_name)
        return path.read_bytes() if path.is_file() else None

    def resolve_upload(self, file_name: str) -> Path | None:
        """把上传 id 解析为本地路径（防目录穿越）；不存在返回 None。"""
        if not _UPLOAD_NAME_RE.match(file_name or ""):
            return None
        path = self.upload_path(file_name)
        return path if path.is_file() else None

    def list_uploads(self) -> list[Path]:
        d = self.base / "uploads"
        if not d.is_dir():
            return []
        return [p for p in d.iterdir() if p.is_file()]

    def delete_uploads_older_than(self, days: int) -> tuple[int, int]:
        """删除 N 天前的上传图片（days<=0 表示全部），返回 (文件数, 释放字节数)。"""
        now = time.time()
        deleted = 0
        freed = 0
        for path in self.list_uploads():
            try:
                stat = path.stat()
                if days > 0 and (now - stat.st_mtime) < days * 86400:
                    continue
                path.unlink()
                deleted += 1
                freed += stat.st_size
            except OSError:
                continue
        return deleted, freed

    # ---- 缩略图 ----

    def thumbnail_dir(self) -> Path:
        d = self.base / "thumbnails"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def save_thumbnail(self, doc_id: str, content: bytes) -> Path:
        path = _safe_child(self.thumbnail_dir(), f"{doc_id}.png")
        if path is None:
            raise ValueError("非法缩略图路径")
        path.write_bytes(content)
        return path

    def read_thumbnail(self, doc_id: str) -> bytes | None:
        path = _safe_child(self.thumbnail_dir(), f"{doc_id}.png")
        if path is not None and path.is_file():
            return path.read_bytes()
        return None

    # ---- 清理 ----

    def delete_document(self, doc_id: str) -> bool:
        d = self.document_dir(doc_id)
        if d.exists():
            shutil.rmtree(d)
            return True
        return False

    def delete_thumbnail(self, doc_id: str) -> bool:
        path = _safe_child(self.thumbnail_dir(), f"{doc_id}.png")
        if path is not None and path.exists():
            path.unlink()
            return True
        return False


# 模块级单例
storage = StorageService()


def upload_paths(names: list[str] | None) -> list[str]:
    """把上传 id 列表解析为本地绝对路径列表（非法/缺失的跳过）。"""
    paths: list[str] = []
    for name in names or []:
        path = storage.resolve_upload(name)
        if path is not None:
            paths.append(str(path))
    return paths
