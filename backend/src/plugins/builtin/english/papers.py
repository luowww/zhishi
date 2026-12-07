"""英语卷子：卷面文档 + 听力音频 + 答案表的存储与装配。

设计取舍
--------
1. **卷面文件复用知识库上传链路**（``POST /api/v1/kb/upload``）：PDF/图片进来就有
   解析稿、分页、OCR，插件不再自己造一套解析。插件只记「哪份文档是卷子」。
2. **卷子元数据落文件，不进数据库**：
   ``storage/plugins/english/papers/{paper_id}.json``。插件被禁用/卸载时主库不受影响，
   也不用为插件加迁移；卷子是几十份的量级，文件读写完全够用。
3. **听力音频存插件自己的目录**：``papers/{paper_id}/audio/{audio_id}.mp3``。
   听力 mp3 不是「文档」，塞进 documents 表会污染资料列表、也没法解析。

装配（``paper_payload``）产出前端 ``extensions.english.paper`` 那个键的数据，
卷面正文、音频地址、题目（含题目自己的 ``extensions``）都在里面，前端只负责画。
"""

from __future__ import annotations

import json
import logging
import re
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path

from ....core.config import config
from ....core.storage import storage

logger = logging.getLogger(__name__)

PLUGIN_ID = "english"

# 卷子类型：真题 / 练习 / 纯听力
_PAPER_KINDS = ("exam", "exercise", "listening")

# 听力资料允许的扩展名 -> MIME
_AUDIO_MIME = {
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
}

# 单份音频上限（MB）：听力一般是几 MB，超了多半选错文件
MAX_AUDIO_MB = 200

# 卷面正文总长上限：防止把整本书塞进一个 JSON 里（前端一次渲染不了）
_MAX_PAGE_CHARS = 120_000

# 分页文件开头的「## 第 N 页」标题，展示卷面时去掉
_PAGE_HEAD_RE = re.compile(r"^#{1,3}\s*第\s*\d+\s*页\b[^\n]*\n?", re.MULTILINE)

# 卷子里下发给前端的题目字段（**不含答案/解析**：没判题前不给答案）
_QUESTION_KEYS = (
    "id",
    "stem",
    "question_type",
    "options",
    "difficulty",
    "tags",
    "material_id",
    "sub_index",
    "chapter_id",
    "user_answer_status",
    "attempt_count",
    "extensions",
)

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

# 流式上传的临时文件目录（放在 papers 目录里，和最终文件同一文件系统，rename 不跨盘）
STAGING_DIR_NAME = ".staging"


# ---- 路径 ----


def papers_dir() -> Path:
    d = Path(config.storage_dir) / "plugins" / PLUGIN_ID / "papers"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _paper_path(paper_id: str) -> Path | None:
    if not _ID_RE.match(paper_id or ""):
        return None
    return papers_dir() / f"{paper_id}.json"


def _audio_dir(paper_id: str) -> Path:
    d = papers_dir() / paper_id / "audio"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _staging_dir() -> Path:
    d = papers_dir() / STAGING_DIR_NAME
    d.mkdir(parents=True, exist_ok=True)
    return d


def new_upload_path() -> Path:
    """给流式上传准备一个临时文件路径。

    放在 ``papers/.staging/`` 下：和最终音频目录同一文件系统，成功时可以直接
    ``Path.replace`` 收编，不用把内容再读一遍/写一遍。
    """
    return _staging_dir() / f"{uuid.uuid4().hex}.part"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ---- 读写 ----


def _write(paper: dict) -> dict:
    path = _paper_path(paper["paper_id"])
    if path is None:
        raise ValueError("非法的卷子 id")
    paper["updated_at"] = _now()
    path.write_text(json.dumps(paper, ensure_ascii=False, indent=2), encoding="utf-8")
    return paper


def get_paper(paper_id: str) -> dict | None:
    path = _paper_path(paper_id)
    if path is None or not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("卷子文件读不出来：%s", paper_id, exc_info=True)
        return None
    return data if isinstance(data, dict) else None


def list_papers() -> list[dict]:
    """卷子摘要列表，按创建时间倒序。"""
    items: list[dict] = []
    for path in papers_dir().glob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and data.get("paper_id"):
            items.append(data)
    items.sort(key=lambda p: str(p.get("created_at") or ""), reverse=True)
    return [summary(p) for p in items]


def summary(paper: dict) -> dict:
    """卷子摘要（列表用，不带卷面正文）。"""
    return {
        "paper_id": paper.get("paper_id"),
        "document_id": paper.get("document_id"),
        "title": paper.get("title") or "英语卷子",
        "kind": paper.get("kind") or "exam",
        "audio_count": len(paper.get("audio") or []),
        "created_at": paper.get("created_at"),
        "updated_at": paper.get("updated_at"),
    }


def find_by_document(document_id: str) -> dict | None:
    for item in list_papers():
        if item.get("document_id") == document_id:
            return get_paper(str(item["paper_id"]))
    return None


def create_paper(
    document_id: str,
    *,
    title: str | None = None,
    kind: str = "exam",
    collection_id: str | None = None,
    answer_key: dict | None = None,
) -> dict:
    """把一份知识库文档登记成「卷子」。同一份文档只建一份（幂等）。"""
    document_id = (document_id or "").strip()
    if not document_id:
        raise ValueError("缺少 document_id")
    existing = find_by_document(document_id)
    if existing is not None:
        return existing

    paper = {
        "paper_id": uuid.uuid4().hex,
        "document_id": document_id,
        "title": (title or "").strip() or "英语卷子",
        "kind": kind if kind in _PAPER_KINDS else "exam",
        "collection_id": collection_id,
        "answer_key": dict(answer_key or {}),
        "audio": [],
        "created_at": _now(),
        "updated_at": _now(),
    }
    return _write(paper)


def delete_paper(paper_id: str) -> bool:
    path = _paper_path(paper_id)
    if path is None or not path.is_file():
        return False
    path.unlink()
    folder = papers_dir() / paper_id
    if folder.is_dir():
        shutil.rmtree(folder, ignore_errors=True)
    return True


# ---- 听力音频 ----


def audio_url(paper_id: str, audio_id: str) -> str:
    return f"/api/v1/plugins/{PLUGIN_ID}/papers/{paper_id}/audio/{audio_id}"


def _audio_out(paper_id: str, entry: dict) -> dict:
    return {
        "id": entry.get("id"),
        "label": entry.get("label") or "听力",
        "src": audio_url(paper_id, str(entry.get("id") or "")),
        "mime": entry.get("mime") or "audio/mpeg",
        "size": int(entry.get("size") or 0),
    }


def add_audio(
    paper_id: str, filename: str, content: bytes, label: str | None = None
) -> dict | None:
    """兼容旧调用：整段 bytes 先写临时文件，再交给 ``add_audio_file`` 落盘。

    HTTP 上传走 ``routes.upload_audio_route`` 的**流式**路径，不再调用这里。
    卷子不存在返回 None；扩展名/大小不合法抛 ValueError。
    """
    if get_paper(paper_id) is None:
        return None
    if not content:
        raise ValueError("音频是空文件")
    if len(content) > max_audio_bytes():
        raise ValueError(audio_size_error())
    temp_path = new_upload_path()
    try:
        temp_path.write_bytes(content)
        return add_audio_file(paper_id, filename, temp_path, len(content), label)
    finally:
        temp_path.unlink(missing_ok=True)


def audio_extension(filename: str) -> str | None:
    """文件名对应的合法音频扩展名（含点、小写）；不支持返回 None。"""
    ext = Path(filename or "").suffix.lower()
    return ext if ext in _AUDIO_MIME else None


def audio_format_error() -> str:
    return "只支持 " + "、".join(sorted(e.lstrip(".") for e in _AUDIO_MIME))


def max_audio_bytes() -> int:
    return MAX_AUDIO_MB * 1024 * 1024


def audio_size_error() -> str:
    return f"音频超过 {MAX_AUDIO_MB} MB"


def add_audio_file(
    paper_id: str,
    filename: str,
    temp_path: str | Path,
    size: int,
    label: str | None = None,
) -> dict | None:
    """把「已经流式落盘」的临时文件收编成听力音频，**不把内容读进内存**。

    调用方负责在失败时清理 ``temp_path``；成功 rename 之后临时文件自然消失。
    卷子不存在返回 None；空文件/超出上限/扩展名不合法抛 ValueError。
    """
    paper = get_paper(paper_id)
    if paper is None:
        return None
    if not size:
        raise ValueError("音频是空文件")
    if size > max_audio_bytes():
        raise ValueError(audio_size_error())

    ext = audio_extension(filename)
    if ext is None:
        raise ValueError(audio_format_error())

    audio_id = uuid.uuid4().hex[:12]
    dest = _audio_dir(paper_id) / f"{audio_id}{ext}"
    # 同文件系统 rename（原子），失败会把 OSError 往上抛（磁盘问题按 500 处理）。
    Path(temp_path).replace(dest)
    entry = {
        "id": audio_id,
        "label": (label or "").strip() or Path(filename or "").stem or "听力",
        "file": f"{audio_id}{ext}",
        "mime": _AUDIO_MIME[ext],
        "size": size,
        "created_at": _now(),
    }
    paper.setdefault("audio", []).append(entry)
    try:
        _write(paper)
    except Exception:
        # 元数据没写成功就不能留下孤儿文件
        dest.unlink(missing_ok=True)
        raise
    return _audio_out(paper_id, entry)


def get_audio_path(paper_id: str, audio_id: str) -> tuple[Path, str, str] | None:
    """定位一段音频：``(绝对路径, MIME, 文件名)``；不存在/校验失败返回 None。

    只做归属、扩展名和路径穿越校验，**不读内容**——播放路由把路径交给
    ``FileResponse``，由 Starlette 处理 Range/206。
    """
    paper = get_paper(paper_id)
    if paper is None:
        return None
    for entry in paper.get("audio") or []:
        if not isinstance(entry, dict) or entry.get("id") != audio_id:
            continue
        name = str(entry.get("file") or "")
        stem, dot, ext = name.rpartition(".")
        ext = f".{ext.lower()}"
        if not dot or not _ID_RE.match(stem) or ext not in _AUDIO_MIME:
            return None
        folder = papers_dir() / paper_id / "audio"
        try:
            base = folder.resolve()
            path = (folder / name).resolve()
        except OSError:  # pragma: no cover - resolve 基本不抛
            return None
        # 纵深防御：文件名来自磁盘上的 JSON，万一被改过也不能跳出 audio 目录
        if not path.is_relative_to(base) or not path.is_file():
            return None
        return path, _AUDIO_MIME[ext], name
    return None


def get_audio(paper_id: str, audio_id: str) -> tuple[bytes, str, str] | None:
    """读一段音频，返回 ``(内容, MIME, 文件名)``。

    兼容旧调用（小文件/内部使用）；播放路由已改 ``get_audio_path`` + FileResponse，
    不再整段读进内存。
    """
    found = get_audio_path(paper_id, audio_id)
    if found is None:
        return None
    path, mime, name = found
    return path.read_bytes(), mime, name


# ---- 装配给前端的数据 ----


def _pages(document_id: str) -> tuple[list[dict], bool]:
    """卷面正文（按页）。返回 ``(页列表, 是否被截断)``。"""
    pages: list[dict] = []
    total = 0
    truncated = False
    for num, path in storage.list_pages(document_id):
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        text = _PAGE_HEAD_RE.sub("", text, count=1).strip()
        total += len(text)
        if total > _MAX_PAGE_CHARS:
            truncated = True
            break
        pages.append({"number": num, "title": f"第 {num} 页", "text": text})

    if not pages:
        full = storage.read_parsed(document_id) or ""
        if full.strip():
            pages.append(
                {"number": 1, "title": "卷面", "text": full[:_MAX_PAGE_CHARS].strip()}
            )
            truncated = len(full) > _MAX_PAGE_CHARS
    return pages, truncated


def _questions(db, document_id: str) -> list[dict]:
    """卷子里的题目。顺手跑一遍 ``question.presented``，发音/生词跟着一起下发。"""
    if db is None or not document_id:
        return []
    try:
        from ....services.question import question_service
        from ...hooks import emit_entity

        data = question_service.list_questions(db, document_id=document_id)
    except Exception:
        logger.warning("卷子装配题目失败：%s", document_id, exc_info=True)
        return []

    items = [q for q in (data.get("questions") or []) if isinstance(q, dict)]
    # list_questions 按创建时间倒序；卷子按出题顺序（旧 → 新）展示
    items.reverse()
    out: list[dict] = []
    for item in items:
        emit_entity("question", item)
        out.append({key: item.get(key) for key in _QUESTION_KEYS})
    return out


def paper_payload(paper: dict, *, db=None) -> dict:
    """卷子的 ``extensions.english.paper`` 数据。"""
    paper_id = str(paper.get("paper_id") or "")
    document_id = str(paper.get("document_id") or "")
    pages, truncated = _pages(document_id)
    questions = _questions(db, document_id)
    audio = [_audio_out(paper_id, a) for a in (paper.get("audio") or []) if isinstance(a, dict)]
    answered = sum(1 for q in questions if q.get("attempt_count"))

    return {
        "paper_id": paper_id,
        "document_id": document_id,
        "title": paper.get("title") or "英语卷子",
        "kind": paper.get("kind") or "exam",
        "created_at": paper.get("created_at"),
        "audio": audio,
        "pages": pages,
        "questions": questions,
        "answer_key": paper.get("answer_key") or {},
        "truncated": truncated,
        "stats": {
            "page_count": len(pages),
            "question_count": len(questions),
            "answered_count": answered,
            "audio_count": len(audio),
        },
    }


def paper_entity(paper: dict, *, db=None) -> dict:
    """实体形态：``{paper_id, title, extensions: {english: {paper: …}}}``。

    走和其它实体一样的 ``extensions`` 槽，前端用同一个通用渲染器画。
    """
    payload = paper_payload(paper, db=db)
    return {
        "paper_id": payload["paper_id"],
        "title": payload["title"],
        "extensions": {PLUGIN_ID: {"paper": payload}},
    }

