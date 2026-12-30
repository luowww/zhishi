"""zhixu 同步引擎：本地变更入队 → 推送；服务器变更 → 写回本地表。

契约见 docs/architecture/zhixu-sync-contract.md §3。

设计要点：
- **离线优先**：未登录 zhixu 时所有入口都安全返回（`{"error": "未登录 zhixu"}`），
  不抛异常、不丢本地数据，本地功能完全不受影响。
- **入队幂等**：同一 table+record 只保留最新一条 outbox（另有唯一索引兜底）。
- **防抖**：enqueue 之后 3 秒内的重复变更合并成一次 push（threading.Timer）。
  Timer 里自己开 `SessionLocal()`——请求的 db 到那时早就关了。
- **退避**：push 失败 attempts += 1，下次重试 3/9/27/81/243… 上限 300 秒。
"""

from __future__ import annotations

import asyncio
import contextvars
import json
import logging
import shutil
import threading
import uuid
import weakref
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable

from sqlalchemy import Date, DateTime, inspect as sa_inspect
from sqlalchemy import or_, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..core.config import config
from ..core.database import SessionLocal
from ..core.storage import storage
from ..models import (
    ChapterStudyPlan,
    DailyTask,
    ChapterStudyPlanProgress,
    ChatMessage,
    ChatSession,
    Document,
    Goal,
    KBCollection,
    DocumentLearningPath,
    DocumentSegment,
    GlobalQuestion,
    QuestionProvenance,
    QuestionRef,
    QuizAnswer,
    SyncOutbox,
    SyncState,
    UserNote,
    UserProfile,
    ExamPaper,
    ExamAttempt,
)

logger = logging.getLogger(__name__)

# ---- zhixu 客户端：优先用 Agent B 的 core/zhixu_client.py ----
try:  # pragma: no cover - 依赖 Agent B 的模块是否存在
    from ..core.zhixu_client import ZhixuClient  # type: ignore[attr-defined]
except Exception:  # ImportError（还没合并）或模块内部错误，一律降级到最小实现
    ZhixuClient = None  # type: ignore[assignment]

try:  # pragma: no cover
    from ..core.zhixu_client import ZhixuError  # type: ignore[attr-defined]
except Exception:  # pragma: no cover

    class ZhixuError(Exception):
        """zhixu 调用失败（本地占位版；Agent B 的模块合并后自动用它的）。"""

        def __init__(self, status: int = 0, detail: str = "") -> None:
            super().__init__(detail or f"zhixu 请求失败（HTTP {status}）")
            self.status = status
            self.status_code = int(status)
            self.detail = detail


DEBOUNCE_SECONDS = 3.0
BACKOFF_BASE_SECONDS = 3.0
BACKOFF_MAX_SECONDS = 300.0
DEFAULT_PUSH_LIMIT = 100
DEFAULT_PULL_LIMIT = 500

# 参与同步的表（pull 写回也只做这几张，其余见 _WRITE_BACK 的 TODO）
SYNC_TABLES: tuple[str, ...] = (
    "user_notes",
    "chapter_study_plan_progress",
    "quiz_answers",
    "global_questions",
    "documents",
    "document_segments",
    "question_provenance",
    "user_profiles",
    "kb_collections",
    "chat_sessions",
    "chat_messages",
    "goals",
    "document_learning_paths",
    "chapter_study_plans",
    "daily_tasks",
    "exam_papers",
    "exam_attempts",
)

PUSH_PATH = "/api/v1/sync/push"
PULL_PATH = "/api/v1/sync/pull"

# pull 游标的容错窗口：服务器返回的 server_time 是「这一批的最后一个」，
# 可能晚于同批里别的表实际写入的 server_ts。留一个窗口避免永久跳过；
# 重复拉是安全的（handler 都按 id upsert），但窗口越大越浪费：
# 原来是 10 分钟，导致每次 pull 都把最近 10 分钟的记录重新拉一遍
# （实测：稳定重复 497 条）。收到 60 秒，足够覆盖同批写入的时间差。
_CURSOR_SLACK = timedelta(seconds=60)

#: 服务器一批撑满（has_more）时最多续拉几次。200 批 × 500 条 = 10 万条：
#: 首次全量（实测 1 万条分段）必须能在一轮里拉完，否则下一轮又从头发起、
#: 永远追不上新数据（曾经设 20 批，10497 条要 21 批，结果差最后一批卡死）。
_MAX_PULL_BATCHES = 200
_PULL_DEPTH: list[int] = [0]

#: 本轮 pull 中「本地更新、云端较旧」的记录：拉完要反向推上去。
#: 用户要的语义是「打开页面先对账，谁新用谁」——本地新就必须把云端补上，
#: 否则另一台设备永远看到旧数据（原来只保护本地，从不回推）。
_LOCAL_WINS: list[tuple[str, str, dict]] = []
#: 每次 pull 独立的本地胜出队列，避免并发 pull 串台；未在 pull 上下文中时退回 _LOCAL_WINS。
_LOCAL_WINS_CTX: contextvars.ContextVar[list[tuple[str, str, dict]] | None] = (
    contextvars.ContextVar("_LOCAL_WINS_CTX", default=None)
)


def _record_local_win(table_name: str, rid: str, payload: dict) -> None:
    target = _LOCAL_WINS_CTX.get()
    if target is None:
        target = _LOCAL_WINS
    target.append((table_name, rid, payload))


# ---------------------------------------------------------------- 小工具


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso_z(value: datetime | None) -> str | None:
    """UTC 时间 → ``2026-12-03T10:00:00Z``（zhixu 契约里的时间格式）。"""
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _parse_dt(value: Any) -> datetime | None:
    """解析服务器返回的时间（支持 ``...Z`` / 带偏移 / 纯日期时间）。"""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value
    raw = str(value).strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        return datetime.fromisoformat(raw)
    except ValueError:
        return None


def _epoch(value: datetime | None) -> float:
    """时间戳（naive 按 UTC 处理），用于比较 SQLite 读出来的时间。"""
    if value is None:
        return 0.0
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.timestamp()


def backoff_seconds(attempts: int) -> float:
    """第 n 次失败后的等待秒数：3 / 9 / 27 / 81 / 243 … 上限 300。"""
    n = max(1, int(attempts or 1))
    return min(BACKOFF_MAX_SECONDS, BACKOFF_BASE_SECONDS * (3 ** (n - 1)))


def _base_url() -> str:
    """zhixu 服务器地址（Agent B 在 config 里加 zhixu_base_url，没有就给默认值）。"""
    raw = getattr(config, "zhixu_base_url", "") or ""
    return str(raw).strip().rstrip("/") or "http://127.0.0.1:8765"


def _timeout() -> float:
    """调 zhixu 的超时秒数（config.yml 的 ``zhixu.timeout_seconds``，默认 15）。

    属性名是 ``zhixu_timeout``（见 ``core/config.py``）。这里以前写成
    ``zhixu_timeout_seconds`` —— 属性不存在，``getattr`` 永远拿默认值，配置里
    写多少都不生效（平板把 timeout 调到 20 秒也没用）。
    """
    raw = getattr(config, "zhixu_timeout", 15.0) or 15.0
    try:
        return max(1.0, float(raw))
    except (TypeError, ValueError):
        return 15.0


_DEVICE_ID: str | None = None


def device_id() -> str:
    """本机设备标识（push 时告诉服务器是哪台机器，冲突时「后写胜出」靠它定位）。

    优先 config.zhixu_device_id；否则在**设备级** storage 目录落一个 uuid 复用
    （重启、匿名/账号库切换都不变）。旧版本可能把它写在当前账号的
    ``config.storage_dir``：设备级文件不存在时，只迁移当前这一份旧文件；不枚举、
    不读取其它账号目录。设备级文件一旦存在就永远是权威值，后登录的账号不能覆盖。
    """
    global _DEVICE_ID
    if _DEVICE_ID:
        return _DEVICE_ID
    configured = str(getattr(config, "zhixu_device_id", "") or "").strip()
    if configured:
        _DEVICE_ID = configured
        return _DEVICE_ID
    try:
        path = config.device_storage_dir / "zhixu_device_id"
        legacy_path = config.storage_dir / "zhixu_device_id"
        candidates = [path] if legacy_path == path else [path, legacy_path]
        for candidate in candidates:
            if not candidate.is_file():
                continue
            existing = candidate.read_text(encoding="utf-8").strip()
            if not existing:
                continue
            if candidate != path:
                try:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(existing, encoding="utf-8")
                except OSError:
                    # 本次仍沿用旧 ID；下次还会重试迁移，不退化成随机 ID。
                    logger.warning("无法把设备标识迁移到设备级目录", exc_info=True)
            _DEVICE_ID = existing
            return _DEVICE_ID
        generated = uuid.uuid4().hex
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(generated, encoding="utf-8")
        _DEVICE_ID = generated
        return _DEVICE_ID
    except OSError:
        logger.warning("无法持久化设备标识，本次运行使用临时 id")
        _DEVICE_ID = uuid.uuid4().hex
        return _DEVICE_ID


def _access_token(db: Session) -> str | None:
    """取 zhixu 的 access_token（Agent B 的 zhixu_accounts 表）。

    表还没建（Agent B 未合并）、没登录、或读表出错 → 一律返回 None，
    调用方按「未登录 zhixu」处理（离线优先，不报错）。
    """
    try:
        if not sa_inspect(db.get_bind()).has_table("zhixu_accounts"):
            return None
    except Exception:  # pragma: no cover - 极端情况下 inspect 失败
        return None
    row = None
    try:
        row = db.execute(
            text(
                "SELECT access_token FROM zhixu_accounts "
                "ORDER BY updated_at DESC, created_at DESC LIMIT 1"
            )
        ).fetchone()
    except Exception:
        # 表结构跟契约不完全一致时退回最简单的查询
        try:
            db.rollback()
            row = db.execute(text("SELECT access_token FROM zhixu_accounts LIMIT 1")).fetchone()
        except Exception:
            logger.debug("读取 zhixu token 失败", exc_info=True)
            return None
    token = (row[0] if row else "") or ""
    return str(token).strip() or None


class _FallbackZhixuClient:
    """zhixu HTTP 客户端最小可用版（httpx）。

    TODO(Agent B): ``core/zhixu_client.py`` 合并后本类就是死代码，直接删掉。
    签名与契约 §2.1 的 ``ZhixuClient.request(method, path, *, token=None, **kw)``
    保持一致，所以上层 ``_zhixu_request()`` 不用改。
    """

    def __init__(self, base_url: str, timeout: float = 15.0) -> None:
        self.base_url = (base_url or "").rstrip("/")
        self.timeout = timeout

    async def request(self, method: str, path: str, *, token: str | None = None, **kw) -> dict:
        import httpx

        url = f"{self.base_url}{path}"
        headers = dict(kw.pop("headers", {}) or {})
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                resp = await client.request(method, url, headers=headers, **kw)
        except Exception as exc:  # 网络错误 / 超时
            raise ZhixuError(0, f"连接 zhixu 失败：{exc}") from exc
        if resp.status_code >= 400:
            raise ZhixuError(resp.status_code, (resp.text or "")[:500])
        if not resp.content:
            return {}
        try:
            data = resp.json()
        except ValueError:
            return {"raw": resp.text}
        return data if isinstance(data, dict) else {"data": data}


def _make_client():
    """按 Agent B 的客户端是否可用，选实现。"""
    if ZhixuClient is not None:
        return ZhixuClient(_base_url(), _timeout())
    return _FallbackZhixuClient(_base_url(), _timeout())


async def _zhixu_request(method: str, path: str, *, token: str | None = None, **kw) -> dict:
    """统一出口（测试里 monkeypatch 这个函数就能完全离线）。"""
    client = _make_client()
    return await client.request(method, path, token=token, **kw)


# ---------------------------------------------------------------- pull 写回


_USER_NOTE_FIELDS = (
    "user_id",
    "collection_id",
    "document_id",
    "question_id",
    "page_number",
    "title",
    "content_md",
    "note_type",
    "folder",
    "is_draft",
    "user_tags",
    "created_at",
    "updated_at",
)

_GLOBAL_QUESTION_FIELDS = (
    "content_hash",
    "stem",
    "question_type",
    "options",
    "answer",
    "explanation",
    "tags",
    "source_type",
    "difficulty",
    "html_content",
    "answer_params",
    "material_id",
    "sub_index",
)

_DOCUMENT_FIELDS = (
    "user_id",
    "collection_id",
    "group_id",
    "global_document_id",
    "display_name",
    "zone",
    "content_hash",
    "file_type",
    "pdf_page_count",
    "is_scanned_pdf",
    "parse_reason",
    "tags",
    "indexing_status",
    "segment_status",
    "question_gen_status",
    "public_item_id",
    "public_item_version",
    "created_at",
    "updated_at",
)

_DAILY_TASK_FIELDS = (
    "user_id",
    "goal_id",
    "for_date",
    "title",
    "description",
    "kind",
    "payload_json",
    "checker",
    "fingerprint",
    "status",
    "href",
    "due_at",
    "completed_at",
    "expired_at",
    "evidence_json",
    "created_at",
)

_CHAPTER_PLAN_FIELDS = (
    "document_id",
    "chapter_id",
    "chapter_title",
    "plan_json",
    "status",
    "kind",
    "phase",
    "model",
    "error",
    "chat_session_id",
    "created_at",
    "updated_at",
)

_LEARNING_PATH_FIELDS = (
    "document_id",
    "path_json",
    "status",
    "model",
    "created_at",
    "updated_at",
)

_GOAL_FIELDS = (
    "user_id",
    "text",
    "attributes_json",
    "valid_until",
    "status",
    "created_at",
    "completed_at",
)

_CHAT_SESSION_FIELDS = (
    "title",
    "kind",
    "crisis",
    "memory_cursor",
    "last_prompt_tokens",
    "active_quiz_session_id",
    "active_quiz_question_id",
)

_CHAT_MESSAGE_FIELDS = (
    "session_id",
    "role",
    "content",
    "reasoning_content",
    "citations",
    "payload",
    "attachments",
    "created_at",
)

_COLLECTION_FIELDS = (
    "user_id",
    "name",
    "zone",
    "description",
    "is_default",
    "created_at",
)

_USER_PROFILE_FIELDS = (
    "nickname",
    "role",
    "onboarding_status",
    "onboarding_session_id",
    "task_closed_on",
    "task_refill_round",
    "task_refill_round_on",
    "tina_style",
    "study_tier",
    "tina_memory_json",
    "task_max_daily_count",
    "task_max_study_minutes",
    "updated_at",
)

_QUESTION_PROVENANCE_FIELDS = (
    "question_id",
    "document_id",
    "excerpt",
    "page_number",
    "chapter_id",
)

_DOCUMENT_SEGMENT_FIELDS = (
    "document_id",
    "order_index",
    "title",
    "content",
    "char_start",
    "char_end",
)

_PROGRESS_FIELDS = (
    "current_level",
    "queue_json",
    "cleared_json",
    "attempts_json",
    "doubts_json",
    "status",
    "advanced_completed",
    "session_id",
    "updated_at",
)

_QUIZ_ANSWER_FIELDS = (
    "user_id",
    "session_id",
    "question_id",
    "user_answer",
    "status",
    "grade_method",
    "string_match_status",
    "ai_reason",
    "time_spent_seconds",
    "attachments",
    "answered_at",
)

_DATETIME_FIELDS = frozenset({"created_at", "updated_at", "answered_at"})

#: 每个模型「哪些字段是 Date / DateTime」的缓存（按类缓存，进程内复用）。
#:
#: **不要再手工维护字段名单**：payload 里这些字段都是**字符串**，赋值前必须转成
#: ``datetime`` / ``date``，否则 SQLAlchemy 的 SQLite 方言会抛
#: ``TypeError: SQLite Date(Time) type only accepts Python date(time) objects``，
#: 而 pull 的写回是「单条 SAVEPOINT + 失败只跳过这一条」—— 记录**静默丢掉**，
#: 游标却照样推进。
#:
#: 实测踩了两次：先是 ``daily_tasks.for_date``（Date），补了名单又漏了
#: ``due_at`` / ``completed_at`` / ``expired_at``（DateTime）—— 今日任务跨设备
#: 从来没同步成功过。所以改成按模型的真实列类型判断。
_COLUMN_KINDS: dict[type, dict[str, str]] = {}


def _column_kinds(model: type) -> dict[str, str]:
    """``{字段名: "date" | "datetime"}``（只含时间类列，其它字段不在表里）。"""
    cached = _COLUMN_KINDS.get(model)
    if cached is not None:
        return cached
    kinds: dict[str, str] = {}
    try:
        for col in model.__table__.columns:  # type: ignore[attr-defined]
            if isinstance(col.type, DateTime):
                kinds[col.name] = "datetime"
            elif isinstance(col.type, Date):
                kinds[col.name] = "date"
    except Exception:  # noqa: BLE001 - 非 ORM 对象就退回下面的白名单
        kinds = {}
    _COLUMN_KINDS[model] = kinds
    return kinds


def _should_overwrite(row: Any, payload: dict) -> bool:
    """服务器数据是否应该覆盖本地行（比较时间戳）。

    增量同步的正确语义：**谁的时间戳新用谁**，不能无条件用服务器覆盖本地。
    否则本地刚改、还没推上去的数据会被服务器上的旧版本冲掉
    （这正是「两边数据不统一」的根因）。

    比较规则：
    - 服务器没带时间戳 → 覆盖（没法比，以服务器为准）
    - 本地没有该行（新建）→ 覆盖
    - 服务器 >= 本地 → 覆盖；否则保留本地
    """
    server_ts = _parse_dt(payload.get("updated_at") or payload.get("created_at"))
    if server_ts is None:
        return True
    local_ts = getattr(row, "updated_at", None) or getattr(row, "created_at", None)
    if local_ts is None:
        return True
    return _epoch(server_ts) >= _epoch(local_ts)


def _apply_fields(
    row: Any, payload: dict, allowed: tuple[str, ...], *, compare_ts: bool = True
) -> bool:
    """把服务器 payload 的字段刷到本地行上（只认白名单里的列）。

    ``compare_ts=True`` 时先比时间戳：本地更新就**不覆盖**，返回 False。
    返回 True 表示确实写入了。
    """
    if compare_ts and not _should_overwrite(row, payload):
        return False
    kinds = _column_kinds(type(row))
    for field in allowed:
        if field not in payload:
            continue
        value = payload[field]
        kind = kinds.get(field)
        if kind is None:
            # 非 ORM 对象（或模型里没有这列）时退回手写白名单
            kind = (
                "date"
                if field in {"for_date", "task_closed_on", "task_refill_round_on", "valid_until"}
                else ("datetime" if field in _DATETIME_FIELDS else None)
            )
        if kind in ("date", "datetime"):
            parsed = _parse_dt(value)
            if parsed is None:
                continue
            value = parsed.date() if kind == "date" else parsed
        setattr(row, field, value)
    return True


def _record_id(record: dict) -> str:
    return str(record.get("id") or "").strip()


def _payload_of(record: dict) -> dict:
    payload = record.get("payload")
    return payload if isinstance(payload, dict) else {}


def _write_user_note(db: Session, record: dict) -> int:
    """user_notes：按 id upsert / 删除。"""
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(UserNote, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        row = UserNote(id=rid)
        db.add(row)
    if not _apply_fields(row, payload, _USER_NOTE_FIELDS):
        return 0  # 本地更新，保留本地
    if not row.folder:
        row.folder = "我的笔记"  # 列是 NOT NULL，服务器没带就兜底
    return 1


def _write_global_question(db: Session, record: dict) -> int:
    """global_questions：按 id upsert（题库，多端共享）。

    content_hash 有唯一约束：如果本地已有同 hash 的题（不同 id），
    说明是同一个题目换了 id —— 以服务器为准更新那一行。
    """
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(GlobalQuestion, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0

    content_hash = str(payload.get("content_hash") or "").strip()
    if row is None and content_hash:
        # 同 hash 已存在（另一台设备生成的同一题）→ 按 hash 找出来更新
        row = (
            db.query(GlobalQuestion)
            .filter(GlobalQuestion.content_hash == content_hash)
            .first()
        )
    if row is None:
        stem = str(payload.get("stem") or "").strip()
        if not stem:
            return 0  # stem 是 NOT NULL，没有就跳过
        row = GlobalQuestion(
            id=rid,
            content_hash=content_hash or rid,
            stem=stem,
            question_type=str(payload.get("question_type") or "single_choice"),
        )
        db.add(row)
    if not _apply_fields(row, payload, _GLOBAL_QUESTION_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _is_degraded_path(path_json: str | None) -> bool:
    """判断是不是「降级目录」（没识别出正文时生成的兜底结构）。

    降级版只有一章「全文（章节结构待人工确认）」，同步它只会把另一台
    设备的正确目录覆盖掉。
    """
    if not path_json:
        return True
    try:
        data = json.loads(path_json)
    except (TypeError, ValueError):
        return True
    title = str(data.get("title") or "")
    markers = ("未识别文档", "未命名文档", "标题无法确认", "正文不可检索", "待人工确认")
    return any(m in title for m in markers)


def _write_daily_task(db: Session, record: dict) -> int:
    """daily_tasks：按 id upsert（今日任务）。

    必须同步：否则两台设备的「今日任务」各生成一套，进度对不上。
    (user_id, for_date, fingerprint) 有唯一约束——同一件事在另一台设备
    已经生成过就更新那条，不要插重复。
    """
    rid = _record_id(record)
    if not rid:
        return 0
    payload = _payload_of(record)
    if not payload:
        return 0
    row = db.get(DailyTask, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    if row is None:
        fp = str(payload.get("fingerprint") or "").strip()
        for_date = payload.get("for_date")
        if fp and for_date:
            # for_date 是 Date 列，必须拿 .date() 去比：
            # 拿 datetime 比 SQLite 里存成 '2026-12-03' 的 DATE 永远不相等
            # （更糟的是驱动会抛类型错误，被外层 except 吞掉 → 那条记录静默丢失）。
            parsed = _parse_dt(for_date)
            day = parsed.date() if parsed is not None else None
            if day is not None:
                row = (
                    db.query(DailyTask)
                    .filter(
                        DailyTask.user_id == int(payload.get("user_id") or 1),
                        DailyTask.for_date == day,
                        DailyTask.fingerprint == fp,
                    )
                    .first()
                )
        if row is None:
            title = str(payload.get("title") or "").strip()
            kind = str(payload.get("kind") or "").strip()
            checker = str(payload.get("checker") or "").strip()
            if not title or not kind or not checker or not fp:
                return 0  # 这几个都是 NOT NULL
            parsed_date = _parse_dt(for_date)
            if parsed_date is None:
                return 0
            row = DailyTask(
                id=rid,
                user_id=int(payload.get("user_id") or 1),
                for_date=parsed_date.date() if hasattr(parsed_date, "date") else parsed_date,
                title=title,
                kind=kind,
                checker=checker,
                fingerprint=fp,
            )
            db.add(row)
    if not _apply_fields(row, payload, _DAILY_TASK_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _write_chapter_plan(db: Session, record: dict) -> int:
    """chapter_study_plans：按 id upsert（关卡编排 = 学习计划）。

    必须同步：学习功能完全依赖它（知识点 → 题目 → 关卡）。
    没有它，另一台设备点「学习这一章」会重新编排一遍（慢且结果不同）。
    """
    rid = _record_id(record)
    if not rid:
        return 0
    payload = _payload_of(record)
    if not payload:
        return 0
    row = db.get(ChapterStudyPlan, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    if row is None:
        doc_id = str(payload.get("document_id") or "").strip()
        chapter_id = str(payload.get("chapter_id") or "").strip()
        if not doc_id or not chapter_id:
            return 0  # 两个都是 NOT NULL
        # (document_id, chapter_id) 有唯一约束：另一台设备可能已经建过一条
        row = (
            db.query(ChapterStudyPlan)
            .filter(
                ChapterStudyPlan.document_id == doc_id,
                ChapterStudyPlan.chapter_id == chapter_id,
            )
            .first()
        )
        if row is None:
            row = ChapterStudyPlan(
                id=rid,
                document_id=doc_id,
                chapter_id=chapter_id,
            )
            db.add(row)
    if not _apply_fields(row, payload, _CHAPTER_PLAN_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _chapter_count(path_json: str | None) -> int:
    """目录里有多少章（解析失败按 0 章算）。"""
    if not path_json:
        return 0
    try:
        data = json.loads(path_json)
    except (TypeError, ValueError):
        return 0
    chapters = data.get("chapters") if isinstance(data, dict) else None
    return len(chapters) if isinstance(chapters, list) else 0


def _write_learning_path(db: Session, record: dict) -> int:
    """document_learning_paths：按 id upsert（书本目录结构）。

    必须同步：章节/知识点都是从这条 `path_json` 渲染的。
    没有它，另一台设备的资料页会降级成「1 章全文（章节结构待人工确认）」。

    两种特殊情况：
    1. 服务器推来的是**降级目录**（没识别出正文）→ 直接丢弃，不要覆盖本地的正确目录
    2. 本地是降级目录、服务器是正确目录 → **强制覆盖**（不能因为本地 updated_at
       更新就保留降级版）
    """
    rid = _record_id(record)
    if not rid:
        return 0
    payload = _payload_of(record)
    if not payload:
        return 0

    server_path = payload.get("path_json")
    if _is_degraded_path(server_path):
        return 0  # 降级目录不参与同步

    row = db.get(DocumentLearningPath, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    if row is None:
        doc_id = str(payload.get("document_id") or "").strip()
        if not doc_id:
            return 0  # document_id 是 NOT NULL + unique
        # 同文档可能已有一条（另一台设备生成的）→ 按 document_id 找出来更新
        row = (
            db.query(DocumentLearningPath)
            .filter(DocumentLearningPath.document_id == doc_id)
            .first()
        )
        if row is None:
            row = DocumentLearningPath(id=rid, document_id=doc_id)
            db.add(row)

    # 本地是降级目录 → 无条件用服务器的正确版覆盖
    if _is_degraded_path(row.path_json):
        _apply_fields(row, payload, _LEARNING_PATH_FIELDS, compare_ts=False)
        return 1

    # **章节更全的一方赢**。两台设备各自生成过目录时：平板出 2 章、笔记本出 36 章，
    # 按 updated_at 比大小会被设备时钟差异左右（实测平板时钟更快 → 2 章的旧结果
    # 永远压住 36 章的新结果，两端长期不一致）。目录是结构化数据，「章多」就是
    # 信息更全，直接以它为准；两边章数一样才回到时间比较。
    incoming_chapters = _chapter_count(server_path)
    local_chapters = _chapter_count(row.path_json)
    if incoming_chapters > local_chapters:
        _apply_fields(row, payload, _LEARNING_PATH_FIELDS, compare_ts=False)
        return 1
    if incoming_chapters < local_chapters:
        # 本地的更全：保留本地，但要把云端补上（否则另一台设备永远看到旧目录）
        _record_local_win("document_learning_paths", str(row.id), _row_payload(row))
        return 0

    if not _apply_fields(row, payload, _LEARNING_PATH_FIELDS):
        _record_local_win("document_learning_paths", str(row.id), _row_payload(row))
        return 0  # 本地更新，保留本地（同样要回推）
    return 1


def _write_goal(db: Session, record: dict) -> int:
    """goals：按 id upsert（学习目标）。

    必须同步：否则平板设了目标，笔记本首页还是「写下这段时间要学什么」。
    """
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(Goal, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        text = str(payload.get("text") or "").strip()
        if not text:
            return 0  # text 是 NOT NULL
        row = Goal(
            id=rid,
            user_id=int(payload.get("user_id") or 1),
            text=text,
            status=str(payload.get("status") or "active"),
        )
        db.add(row)
    if not _apply_fields(row, payload, _GOAL_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _write_chat_session(db: Session, record: dict) -> int:
    """chat_sessions：按 id upsert（Tina 会话）。"""
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(ChatSession, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        row = ChatSession(
            id=rid,
            title=str(payload.get("title") or "对话"),
            kind=str(payload.get("kind") or "chat"),
        )
        db.add(row)
    if not _apply_fields(row, payload, _CHAT_SESSION_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _write_chat_message(db: Session, record: dict) -> int:
    """chat_messages：按 id upsert（Tina 消息）。

    多端同步后，另一台设备能看到同一段对话（Tina 记忆是本地向量库，
    不在同步范围，所以换设备后她"忘了"上下文，但历史消息还在）。
    """
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(ChatMessage, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        sid = str(payload.get("session_id") or "").strip()
        role = str(payload.get("role") or "").strip()
        if not sid or not role:
            return 0  # 两个都是 NOT NULL
        row = ChatMessage(
            id=rid,
            session_id=sid,
            role=role,
            content=str(payload.get("content") or ""),
        )
        db.add(row)
    if not _apply_fields(row, payload, _CHAT_MESSAGE_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _write_collection(db: Session, record: dict) -> int:
    """kb_collections：按 id upsert（分区/学习区·生活区）。

    必须同步：否则平板和笔记本各自生成默认分区（id 不同），
    平板上传的资料挂在平板的分区下，笔记本按自己的分区过滤就看不到。
    """
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(KBCollection, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        name = str(payload.get("name") or "").strip()
        if not name:
            return 0  # name 是 NOT NULL
        row = KBCollection(
            id=rid,
            name=name,
            zone=str(payload.get("zone") or "study"),
        )
        db.add(row)
    if not _apply_fields(row, payload, _COLLECTION_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _write_user_profile(db: Session, record: dict) -> int:
    """user_profiles：按 user_id upsert（引导状态、昵称、Tina 风格等）。

    **引导状态必须同步**：否则平板走完引导（``onboarding_status=done``），
    笔记本还是 ``pending``，用户要重走一遍。
    record_id 是 ``user_id``（这张表的主键就是 user_id，不是 uuid）。
    """
    rid = _record_id(record)
    if not rid:
        return 0
    try:
        uid = int(rid)
    except (TypeError, ValueError):
        return 0
    payload = _payload_of(record)
    if not payload:
        return 0
    row = db.get(UserProfile, uid)
    if row is None:
        row = UserProfile(user_id=uid)
        db.add(row)
    prev_status = (getattr(row, "onboarding_status", None) or "").strip()
    prev_nickname = (getattr(row, "nickname", None) or "").strip()
    # 本地还是「出厂默认」时，无条件用云端覆盖。
    # 新设备登录时 user_profiles 是空的 → get_or_create_profile 建了 pending，
    # updated_at 是「刚刚」→ 走时间戳比较会被判定「本地更新」，
    # 结果不但不拉云端，反而把 pending 推上去把云端的 completed 覆盖掉
    # （用户在新设备上又看到一次新手引导）。
    if _is_default_profile(row):
        applied = _apply_fields(row, payload, _USER_PROFILE_FIELDS, compare_ts=False)
    else:
        applied = _apply_fields(row, payload, _USER_PROFILE_FIELDS)
        if not applied:
            return 0  # 本地更新，保留本地
    # 引导状态**单调**（契约 §3.6.4）：completed 不能被另一台设备的
    # pending/in_progress 回退，否则用户在已完成引导的设备上又看一遍引导页。
    # 实测：平板 completed（王晨/在职）被笔记本 in_progress（小李）覆盖。
    # 昵称同样不能被另一台设备的空值覆盖（实测云端王晨被 null 覆盖后，
    # 默认 Tina 页会显示成“学习者”）。
    if applied and prev_nickname and not (row.nickname or "").strip():
        logger.info("pull：nickname 不回退（保留 %s）", prev_nickname)
        row.nickname = prev_nickname
    if applied and prev_status == "completed" and (row.onboarding_status or "") != "completed":
        logger.info(
            "pull：onboarding_status 不回退（completed ← %s）", row.onboarding_status
        )
        row.onboarding_status = "completed"
    return 1


def _is_default_profile(row: UserProfile) -> bool:
    """还没被用户动过的档案（新设备刚建的）。

    判据：昵称空 + 引导没完成 + 没有 Tina 记忆 + 没有自定义任务上限。
    只要用户填过任意一项，就不算默认值，正常走时间戳比较。
    """
    return (
        not (row.nickname or "").strip()
        and (row.onboarding_status or "pending") in {"pending", "in_progress"}
        and not (row.tina_memory_json or "").strip()
        and row.task_max_daily_count is None
        and row.task_max_study_minutes is None
    )


def _write_question_provenance(db: Session, record: dict) -> int:
    """question_provenance：按 id upsert（题目溯源，决定题目属于哪本书哪一页）。

    同步来的题如果缺这条，`list_questions(document_id=...)` 就查不到，
    资料页会显示「未出题」——题库里有题但挂不到书上。
    """
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(QuestionProvenance, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        question_id = row.question_id
        document_id = row.document_id
        db.delete(row)
        db.query(QuestionRef).filter_by(
            question_id=question_id, document_id=document_id
        ).delete(synchronize_session=False)
        db.flush()
        _rebuild_question_refs(db, question_id)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        qid = str(payload.get("question_id") or "").strip()
        did = str(payload.get("document_id") or "").strip()
        if not qid or not did:
            return 0  # 两个都是 NOT NULL
        row = QuestionProvenance(id=rid, question_id=qid, document_id=did)
        db.add(row)
    if not _apply_fields(row, payload, _QUESTION_PROVENANCE_FIELDS):
        return 0  # 本地更新，保留本地
    db.flush()
    _rebuild_question_refs(db, row.question_id)
    return 1


def _write_document(db: Session, record: dict) -> int:
    """documents：按 id upsert（资料元数据，不含原文件）。"""
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(Document, rid)
    if record.get("deleted"):
        # 用户在某一端删除是**权威操作**：云端墓碑必须把本地这份连同它的分段、
        # 解析稿一起清掉。否则会出现「删了又回来」——分段还在，界面照着分段
        # 把资料又列出来（实测：删掉的书在重启后被同步拉回）。
        db.query(DocumentSegment).filter(DocumentSegment.document_id == rid).delete(
            synchronize_session=False
        )
        deleted = 0
        if row is not None:
            db.delete(row)
            deleted = 1
        try:
            shutil.rmtree(str(storage.document_dir(rid)), ignore_errors=True)
        except Exception:  # noqa: BLE001 - 清存储失败不能挡住同步
            logger.debug("删除墓碑清理存储失败 doc=%s", rid, exc_info=True)
        return deleted
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        name = str(payload.get("display_name") or "").strip()
        if not name:
            return 0  # display_name 是 NOT NULL
        row = Document(
            id=rid,
            display_name=name,
            content_hash=str(payload.get("content_hash") or rid),
            zone=str(payload.get("zone") or "study"),
        )
        db.add(row)
    if not _apply_fields(row, payload, _DOCUMENT_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _write_document_segment(db: Session, record: dict) -> int:
    """document_segments：按 id upsert（分段/目录文本）。

    多端同步后，笔记本端即使没有原 PDF，也能看到分段内容和目录。
    """
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(DocumentSegment, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        doc_id = str(payload.get("document_id") or "").strip()
        if not doc_id:
            return 0  # document_id 是 NOT NULL
        row = DocumentSegment(
            id=rid,
            document_id=doc_id,
            order_index=int(payload.get("order_index") or 0),
            content=str(payload.get("content") or ""),
        )
        db.add(row)
    if not _apply_fields(row, payload, _DOCUMENT_SEGMENT_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _write_chapter_study_plan_progress(db: Session, record: dict) -> int:
    """chapter_study_plan_progress：主键是 plan_id（记录 id 即 plan_id）。"""
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(ChapterStudyPlanProgress, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        db.delete(row)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        row = ChapterStudyPlanProgress(plan_id=rid)
        db.add(row)
    if not _apply_fields(row, payload, _PROGRESS_FIELDS):
        return 0  # 本地更新，保留本地
    return 1


def _rebuild_question_refs(db: Session, question_id: str) -> None:
    """云端作答写回后重建本地 QuestionRef，供统计/针对训练使用。"""
    provenance = db.query(QuestionProvenance).filter(
        QuestionProvenance.question_id == question_id
    ).all()
    if not provenance:
        return
    answers = (
        db.query(QuizAnswer)
        .filter(QuizAnswer.question_id == question_id)
        .order_by(QuizAnswer.answered_at.asc())
        .all()
    )
    counts = {
        "correct": sum(a.status == "correct" for a in answers),
        "wrong": sum(a.status == "wrong" for a in answers),
        "unknown": sum(a.status == "unknown" for a in answers),
    }
    streak = best = 0
    for answer in answers:
        streak = streak + 1 if answer.status == "correct" else 0
        best = max(best, streak)
    last = answers[-1] if answers else None
    for prov in provenance:
        if not prov.document_id:
            continue
        ref = db.query(QuestionRef).filter_by(
            question_id=question_id, document_id=prov.document_id
        ).first()
        if ref is None:
            doc = db.get(Document, prov.document_id)
            ref = QuestionRef(
                question_id=question_id,
                document_id=prov.document_id,
                collection_id=doc.collection_id if doc else None,
            )
            db.add(ref)
        ref.attempt_count = len(answers)
        ref.correct_count = counts["correct"]
        ref.wrong_count = counts["wrong"]
        ref.unknown_count = counts["unknown"]
        ref.best_streak = best
        ref.last_status = last.status if last else None
        ref.last_answered_at = last.answered_at if last else None


def _write_quiz_answer(db: Session, record: dict) -> int:
    """quiz_answers：按 id upsert；同会话同题已有别 id 的行时后写胜出（改那一行）。"""
    rid = _record_id(record)
    if not rid:
        return 0
    row = db.get(QuizAnswer, rid)
    if record.get("deleted"):
        if row is None:
            return 0
        question_id = row.question_id
        db.delete(row)
        db.flush()
        _rebuild_question_refs(db, question_id)
        return 1
    payload = _payload_of(record)
    if not payload:
        return 0
    if row is None:
        session_id = payload.get("session_id")
        question_id = payload.get("question_id")
        status = payload.get("status")
        if not session_id or not question_id or not status:
            logger.warning("quiz_answers 记录缺 session_id/question_id/status，跳过：%s", rid)
            return 0
        # 另一端先写过同一题：直接覆盖那一条，别撞 uq_quiz_answers_session_question
        existing = (
            db.query(QuizAnswer)
            .filter(
                QuizAnswer.session_id == session_id,
                QuizAnswer.question_id == question_id,
            )
            .first()
        )
        if existing is not None:
            row = existing
        else:
            row = QuizAnswer(id=rid)
            db.add(row)
    if not _apply_fields(row, payload, _QUIZ_ANSWER_FIELDS):
        return 0  # 本地更新，保留本地
    db.flush()
    _rebuild_question_refs(db, row.question_id)
    return 1


# 表名 → 写回函数；不在这里的表只记日志跳过（契约 §3.4）
def _write_exam_paper(db: Session, record: dict) -> int:
    """exam_papers：按 document_id 快照 upsert。"""
    rid = _record_id(record)
    payload = _payload_of(record)
    if not rid or not payload:
        return 0
    row = db.get(ExamPaper, rid)
    if record.get("deleted"):
        if row is not None:
            db.delete(row)
            return 1
        return 0
    if row is None:
        row = ExamPaper(id=rid, document_id=str(payload.get("document_id") or rid))
        db.add(row)
    row.document_id = str(payload.get("document_id") or rid)
    row.title = str(payload.get("title") or "试卷")[:200]
    row.subject = str(payload.get("subject") or "generic")[:32]
    row.source_sha256 = payload.get("source_sha256") or None
    row.status = str(payload.get("status") or "ready")[:20]
    row.layout_json = payload.get("layout_json") or payload.get("sections_json") or "[]"
    row.imported_at = _parse_dt(payload.get("imported_at")) or row.imported_at
    row.updated_at = _parse_dt(payload.get("updated_at")) or row.updated_at
    row.deleted = 0
    return 1


def _write_exam_attempt(db: Session, record: dict) -> int:
    """exam_attempts：按 session id 快照 upsert。"""
    rid = _record_id(record)
    payload = _payload_of(record)
    if not rid or not payload:
        return 0
    row = db.get(ExamAttempt, rid)
    if record.get("deleted"):
        if row is not None:
            db.delete(row)
            return 1
        return 0
    if row is None:
        row = ExamAttempt(id=rid, document_id=str(payload.get("document_id") or ""))
        db.add(row)
    row.document_id = str(payload.get("document_id") or row.document_id or "")
    row.paper_import_id = payload.get("paper_import_id") or None
    row.attempt_no = int(payload.get("attempt_no") or 1)
    row.title = str(payload.get("title") or "英语试卷")[:200]
    row.status = str(payload.get("status") or "in_progress")[:20]
    row.total_questions = int(payload.get("total_questions") or 0)
    row.correct_count = int(payload.get("correct_count") or 0)
    row.wrong_count = int(payload.get("wrong_count") or 0)
    row.unknown_count = int(payload.get("unknown_count") or 0)
    row.score = payload.get("score")
    row.max_score = payload.get("max_score")
    row.duration_seconds = payload.get("duration_seconds")
    row.started_at = _parse_dt(payload.get("started_at"))
    row.submitted_at = _parse_dt(payload.get("submitted_at"))
    row.updated_at = _parse_dt(payload.get("updated_at")) or row.updated_at
    row.deleted = 0
    return 1


# 表名 → 模型（全量补推时用来遍历本地所有行）
_TABLE_MODELS: dict[str, Any] = {
    "user_notes": UserNote,
    "chapter_study_plan_progress": ChapterStudyPlanProgress,
    "quiz_answers": QuizAnswer,
    "global_questions": GlobalQuestion,
    "documents": Document,
    "document_segments": DocumentSegment,
    "question_provenance": QuestionProvenance,
    "user_profiles": UserProfile,
    "kb_collections": KBCollection,
    "chat_sessions": ChatSession,
    "chat_messages": ChatMessage,
    "goals": Goal,
    "document_learning_paths": DocumentLearningPath,
    "chapter_study_plans": ChapterStudyPlan,
    "daily_tasks": DailyTask,
    "exam_papers": ExamPaper,
    "exam_attempts": ExamAttempt,
}

# 主键不是 id 的表：record_id 用哪个列
_TABLE_ID_COLUMN: dict[str, str] = {
    "user_profiles": "user_id",  # 单行档案，主键就是 user_id
}


def _row_payload(row: Any) -> dict:
    """把 ORM 行反射成 payload（日期转 ISO，其余原样）。"""
    out: dict[str, Any] = {}
    for col in row.__table__.columns:
        value = getattr(row, col.name, None)
        if isinstance(value, datetime):
            value = _iso_z(value) if value.tzinfo else value.isoformat()
        elif isinstance(value, date):
            value = value.isoformat()
        out[col.name] = value
    return out


_WRITE_BACK: dict[str, Callable[[Session, dict], int]] = {
    "user_notes": _write_user_note,
    "chapter_study_plan_progress": _write_chapter_study_plan_progress,
    "quiz_answers": _write_quiz_answer,
    "global_questions": _write_global_question,
    "documents": _write_document,
    "document_segments": _write_document_segment,
    "question_provenance": _write_question_provenance,
    "user_profiles": _write_user_profile,
    "kb_collections": _write_collection,
    "chat_sessions": _write_chat_session,
    "chat_messages": _write_chat_message,
    "goals": _write_goal,
    "document_learning_paths": _write_learning_path,
    "chapter_study_plans": _write_chapter_plan,
    "daily_tasks": _write_daily_task,
    "exam_papers": _write_exam_paper,
    "exam_attempts": _write_exam_attempt,
}


def _outbox_item(row: SyncOutbox) -> dict:
    """outbox 行 → zhixu 契约里的表项（{id, updated_at, payload, deleted}）。"""
    payload: Any = {}
    if row.payload:
        try:
            payload = json.loads(row.payload)
        except (TypeError, ValueError):
            payload = {}
    if not isinstance(payload, dict):
        payload = {"value": payload}
    updated_at = payload.get("updated_at")
    if not isinstance(updated_at, str) or not updated_at:
        updated_at = _iso_z(row.created_at)
    return {
        "id": row.record_id,
        "updated_at": updated_at,
        "payload": payload,
        "deleted": row.op == "delete",
    }


class SyncService:
    """同步引擎（模块级单例 ``sync_service``）。"""

    def __init__(self) -> None:
        # 测试里关掉防抖 Timer，免得后台线程跟临时库较劲
        self.debounce_enabled = True
        self.debounce_seconds = DEBOUNCE_SECONDS
        self._timer: threading.Timer | None = None
        self._timer_lock = threading.Lock()
        # push 串行化：定时器 / 防抖 / 手动「立即同步」可能同时触发，
        # 并发 push 会在服务器撞唯一约束（client_snapshots 409），
        # 客户端看到的是 502，白跑一轮。用锁保证同一时刻只有一次 push。
        self._push_lock = threading.Lock()
        # pull 串行化（按事件循环持有 AsyncLock）：防止后台同步与切页 usePageSync 并发拉取写库。
        self._pull_locks: weakref.WeakKeyDictionary[
            asyncio.AbstractEventLoop, asyncio.Lock
        ] = weakref.WeakKeyDictionary()

    def _get_pull_lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        lock = self._pull_locks.get(loop)
        if lock is None:
            lock = asyncio.Lock()
            self._pull_locks[loop] = lock
        return lock

    # ---- 入队（业务代码改完数据后调） ----

    def enqueue(
        self,
        db: Session,
        table_name: str,
        record_id: str,
        op: str = "upsert",
        payload: dict | None = None,
    ) -> None:
        """写一条 outbox 记录（幂等：同 table+record 只保留最新一条）。

        **会自己 commit**：调用方应在业务数据已提交之后调用。
        入队失败不会打断业务流程（只记日志），离线优先。
        """
        table = str(table_name or "").strip()
        rid = str(record_id or "").strip()
        if not table or not rid:
            logger.warning("enqueue 参数不完整：table=%r record=%r", table_name, record_id)
            return
        normalized_op = str(op or "upsert").strip().lower()
        if normalized_op not in ("upsert", "delete"):
            normalized_op = "upsert"
        data = json.dumps(payload, ensure_ascii=False, default=str) if payload is not None else None

        try:
            row = self._find_outbox(db, table, rid)
            if row is None:
                db.add(
                    SyncOutbox(
                        table_name=table,
                        record_id=rid,
                        op=normalized_op,
                        payload=data,
                        created_at=_now(),
                    )
                )
            else:
                self._refresh_outbox(row, normalized_op, data)
            db.commit()
        except IntegrityError:
            # 并发 enqueue 撞唯一索引：回滚后按「更新已有行」再来一次
            db.rollback()
            try:
                row = self._find_outbox(db, table, rid)
                if row is None:
                    raise
                self._refresh_outbox(row, normalized_op, data)
                db.commit()
            except Exception:
                db.rollback()
                logger.exception("enqueue 重试失败：%s/%s", table, rid)
                return
        except Exception:
            db.rollback()
            logger.exception("enqueue 失败：%s/%s", table, rid)
            return

        self._schedule_push()

    @staticmethod
    def _find_outbox(db: Session, table: str, record_id: str) -> SyncOutbox | None:
        return (
            db.query(SyncOutbox)
            .filter(SyncOutbox.table_name == table, SyncOutbox.record_id == record_id)
            .first()
        )

    @staticmethod
    def _refresh_outbox(row: SyncOutbox, op: str, data: str | None) -> None:
        row.op = op
        row.payload = data
        row.created_at = _now()  # 保留最新一条：时间也刷新
        row.attempts = 0
        row.last_error = None
        row.next_retry_at = None

    # ---- 防抖 ----

    def _schedule_push(self, delay: float | None = None) -> None:
        """3 秒防抖：重复 enqueue 只保留最后一个 Timer。"""
        if not self.debounce_enabled:
            return
        wait = self.debounce_seconds if delay is None else delay
        with self._timer_lock:
            if self._timer is not None:
                self._timer.cancel()
            timer = threading.Timer(wait, self._run_debounced_push)
            timer.daemon = True
            self._timer = timer
            timer.start()

    def _run_debounced_push(self) -> None:
        """Timer 回调：**自己开 Session**（请求的 db 到这里已经失效）。"""
        with self._timer_lock:
            self._timer = None
        db = SessionLocal()
        try:
            result = asyncio.run(self.push(db))
            logger.info("防抖 push 完成：%s", result)
        except Exception:
            logger.exception("防抖 push 失败")
        finally:
            db.close()

    # ---- 推送 ----

    async def push(self, db: Session, *, limit: int = DEFAULT_PUSH_LIMIT) -> dict:
        """把 outbox 里到期的行按表分组推给 zhixu。

        成功 → 删 outbox 行并记 last_push_at；
        失败 → attempts += 1、记 last_error、按退避安排下次重试（不丢数据）。

        **串行化**：定时器 / 防抖 / 手动「立即同步」可能同时触发，
        并发 push 会在服务器撞唯一约束（409），这里用锁保证同一时刻只有一次。
        """
        if not self._push_lock.acquire(blocking=False):
            # 已有一次 push 在跑，这一轮直接跳过（outbox 里的数据还在，下一轮再推）
            return {
                "pushed": 0,
                "failed": 0,
                "conflicts": [],
                "pending": db.query(SyncOutbox).count(),
                "skipped": "push in progress",
            }
        try:
            return await self._push_locked(db, limit=limit)
        finally:
            self._push_lock.release()

    async def _push_locked(self, db: Session, *, limit: int) -> dict:
        """push 的真正实现（调用方已持有 ``_push_lock``）。"""
        limit = max(1, int(limit or DEFAULT_PUSH_LIMIT))
        now = _now()
        rows = (
            db.query(SyncOutbox)
            .filter(or_(SyncOutbox.next_retry_at.is_(None), SyncOutbox.next_retry_at <= now))
            .order_by(SyncOutbox.created_at.asc())
            .limit(limit)
            .all()
        )
        if not rows:
            # 没有「到期可发」的行 —— 但 outbox 里可能还有正在退避的，
            # pending 必须按真实条数报，否则前端「待同步 N 条」会显示 0，
            # 用户以为同步完了，其实数据还压在本地。
            return {
                "pushed": 0,
                "failed": 0,
                "conflicts": [],
                "pending": db.query(SyncOutbox).count(),
            }

        token = _access_token(db)
        if not token:
            logger.info("未登录 zhixu，跳过 push（本地 %s 条待发）", len(rows))
            return {
                "pushed": 0,
                "failed": 0,
                "conflicts": [],
                "pending": db.query(SyncOutbox).count(),
                "error": "未登录 zhixu",
            }

        tables: dict[str, list[dict]] = {}
        for row in rows:
            tables.setdefault(row.table_name, []).append(_outbox_item(row))
        body = {"device_id": device_id(), "tables": tables}

        try:
            resp = await _zhixu_request("POST", PUSH_PATH, token=token, json=body)
        except Exception as exc:
            # 401/403 = 账号在别处登录被踢：立刻标记，界面才能提示重新登录。
            # 否则用户会一直往本地写、推送静默失败（实测桌面端聊天就是这样丢的）。
            if getattr(exc, "status_code", 0) in (401, 403):
                try:
                    from .zhixu_auth import mark_revoked

                    mark_revoked(db, reason=f"push HTTP {exc.status_code}")
                except Exception:  # noqa: BLE001
                    logger.warning("标记账号失效失败", exc_info=True)
            wait = self._mark_failed(db, rows, exc)
            db.commit()
            logger.warning("push 失败（%s 条，%.0f 秒后重试）：%s", len(rows), wait, exc)
            return {
                "pushed": 0,
                "failed": len(rows),
                "conflicts": [],
                "error": str(exc),
                "retry_in": wait,
            }

        resp = resp if isinstance(resp, dict) else {}
        # 记录级回执（契约 §3.6.1）：**只有服务端明确处理过的行才删 outbox**。
        # 以前是「HTTP 200 就把这一批全删」，服务端静默丢数据时客户端毫无察觉
        # （实测某台 zhixu 上 6 张表 0 行，但客户端 outbox 早已清空）。
        written_map = resp.get("written")
        skipped_map = resp.get("skipped_ids")
        if isinstance(written_map, dict):
            confirmed: set[tuple[str, str]] = set()
            for table, ids in written_map.items():
                for rid in ids or []:
                    confirmed.add((table, str(rid)))
            if isinstance(skipped_map, dict):
                # 冲突行：服务端已有更新版本，本地这条已过时 → 也算「处理过」，删掉等 pull 收敛
                for table, ids in skipped_map.items():
                    for rid in ids or []:
                        confirmed.add((table, str(rid)))
            ok_rows = [r for r in rows if (r.table_name, r.record_id) in confirmed]
            unconfirmed = [r for r in rows if (r.table_name, r.record_id) not in confirmed]
        else:
            # 老服务端没有记录级回执：按 accepted 数量保守判断，宁可重试也别丢数据
            accepted_raw = resp.get("accepted")
            if accepted_raw is None:
                # 既没有 written 也没有 accepted（老桩/畸形响应）：无法校验，按成功处理
                logger.warning("push 响应既无 written 也无 accepted，按成功处理（无法校验）")
                ok_rows, unconfirmed = rows, []
            else:
                accepted_n = int(accepted_raw or 0)
                logger.warning(
                    "push 响应缺少记录级回执（written），按 accepted=%s/%s 保守处理",
                    accepted_n,
                    len(rows),
                )
                if accepted_n >= len(rows):
                    ok_rows, unconfirmed = rows, []
                else:
                    ok_rows, unconfirmed = [], rows

        retry_in = 0.0
        if unconfirmed:
            retry_in = self._mark_failed(db, unconfirmed, "服务端未确认写入（未回执）")
        if ok_rows:
            db.query(SyncOutbox).filter(
                SyncOutbox.id.in_([r.id for r in ok_rows])
            ).delete(synchronize_session=False)
            self._touch_push_state(db, {r.table_name for r in ok_rows})
        db.commit()

        return {
            "pushed": len(ok_rows),
            "failed": len(unconfirmed),
            "conflicts": list(resp.get("conflicts") or []),
            "pending": db.query(SyncOutbox).count(),
            **({"retry_in": retry_in} if unconfirmed else {}),
        }

    def _mark_failed(self, db: Session, rows: list[SyncOutbox], error: Any) -> float:
        """失败退避：attempts += 1，下次重试时间 = 3 * 3^(attempts-1)，上限 300 秒。"""
        message = str(error)[:500]
        wait = 0.0
        for row in rows:
            row.attempts = int(row.attempts or 0) + 1
            row.last_error = message
            wait = max(wait, backoff_seconds(row.attempts))
            row.next_retry_at = _now() + timedelta(seconds=backoff_seconds(row.attempts))
        return wait

    # ---- 拉取 ----

    async def pull(
        self,
        db: Session,
        *,
        tables: list[str] | None = None,
        limit: int = DEFAULT_PULL_LIMIT,
        since_override: str | None = None,
        _failed_tables: set[str] | None = None,
        _write_failures: list[dict[str, str]] | None = None,
        _depth: int = 0,
        _local_wins: list[tuple[str, str, dict]] | None = None,
    ) -> dict:
        """从上次 server_time 开始拉增量，写回本地表并推进游标。

        ``since_override``：**连续拉取的续批必须用它**。``_pull_cursor`` 有一条
        「本地某张表为空 → 本轮全量」的规则（防止漏掉比游标更早的行），续拉时
        若重新算游标就会又从头开始，永远拉不到后面的批次 —— 实测笔记本每次都
        返回同一批 21 文档 / 10437 分段，新书和目录永远进不来。

        ``_failed_tables`` / ``_write_failures`` 是同一轮续批共享的内部状态：
        任一续批有记录写回异常，该表整轮都不推进游标，避免后一批成功又把它推进。
        """
        if _depth == 0:
            async with self._get_pull_lock():
                local_wins: list[tuple[str, str, dict]] = []
                ctx_token = _LOCAL_WINS_CTX.set(local_wins)
                try:
                    return await self._pull_batch(
                        db,
                        tables=tables,
                        limit=limit,
                        since_override=since_override,
                        _failed_tables=_failed_tables,
                        _write_failures=_write_failures,
                        _depth=0,
                        _local_wins=local_wins,
                    )
                finally:
                    _LOCAL_WINS_CTX.reset(ctx_token)
        return await self._pull_batch(
            db,
            tables=tables,
            limit=limit,
            since_override=since_override,
            _failed_tables=_failed_tables,
            _write_failures=_write_failures,
            _depth=_depth,
            _local_wins=_local_wins,
        )

    async def _pull_batch(
        self,
        db: Session,
        *,
        tables: list[str] | None = None,
        limit: int = DEFAULT_PULL_LIMIT,
        since_override: str | None = None,
        _failed_tables: set[str] | None = None,
        _write_failures: list[dict[str, str]] | None = None,
        _depth: int = 0,
        _local_wins: list[tuple[str, str, dict]] | None = None,
    ) -> dict:
        limit = max(1, int(limit or DEFAULT_PULL_LIMIT))
        failed_tables = _failed_tables if _failed_tables is not None else set()
        write_failures = _write_failures if _write_failures is not None else []
        local_wins = _local_wins if _local_wins is not None else []
        wanted = [str(t).strip() for t in (tables or SYNC_TABLES) if str(t).strip()]
        if not wanted:
            return {
                "pulled": 0,
                "tables": {},
                "skipped": [],
                "failed_tables": sorted(failed_tables),
                "write_failures": list(write_failures),
            }

        token = _access_token(db)
        if not token:
            logger.info("未登录 zhixu，跳过 pull")
            return {
                "pulled": 0,
                "tables": {},
                "skipped": [],
                "failed_tables": sorted(failed_tables),
                "write_failures": list(write_failures),
                "error": "未登录 zhixu",
            }

        params: dict[str, Any] = {"limit": limit, "tables": ",".join(wanted)}
        since = since_override if since_override is not None else self._pull_cursor(db, wanted)
        if since is not None:
            params["since"] = since

        try:
            resp = await _zhixu_request("GET", PULL_PATH, token=token, params=params)
        except Exception as exc:
            # 401/403 = 账号在别处登录被踢：标记失效，界面才会提示重新登录。
            # 不标记的话，页面照旧显示本地旧数据，用户刷新多少次都一样。
            if getattr(exc, "status_code", 0) in (401, 403):
                try:
                    from .zhixu_auth import mark_revoked

                    mark_revoked(db, reason=f"pull HTTP {exc.status_code}")
                except Exception:  # noqa: BLE001
                    logger.warning("标记账号失效失败", exc_info=True)
            logger.warning("pull 失败：%s", exc)
            return {
                "pulled": 0,
                "tables": {},
                "skipped": [],
                "failed_tables": sorted(failed_tables),
                "write_failures": list(write_failures),
                "error": str(exc),
            }

        resp = resp if isinstance(resp, dict) else {}
        remote = resp.get("tables")
        if not isinstance(remote, dict):
            remote = {}
        server_time = _parse_dt(resp.get("server_time")) or _now()

        counts: dict[str, int] = {}
        skipped: list[str] = []
        for table_name, records in remote.items():
            handler = _WRITE_BACK.get(table_name)
            if handler is None:
                # TODO(写回): chat_messages / chat_sessions / daily_activity / reminders
                # 契约 §3.4 只要求写回 3 张表，其余先只记日志跳过。
                logger.info(
                    "pull 跳过未支持写回的表：%s（%s 条）",
                    table_name,
                    len(records) if isinstance(records, list) else 0,
                )
                skipped.append(table_name)
                continue
            if not isinstance(records, list):
                continue
            written = 0
            for record in records:
                if not isinstance(record, dict):
                    continue
                try:
                    # 每条一个 SAVEPOINT：单条写坏只回滚这一条，同批其它记录仍可落库。
                    # 但该表游标本轮不能再推进，否则失败记录以后再也拉不到。
                    with db.begin_nested():
                        written += handler(db, record)
                except Exception as exc:
                    failed_tables.add(table_name)
                    failure = {
                        "table": table_name,
                        "record_id": str(record.get("id") or ""),
                        "error": str(exc)[:500],
                    }
                    write_failures.append(failure)
                    logger.exception(
                        "写回 %s 失败，本表游标不推进：%s", table_name, record.get("id")
                    )
            counts[table_name] = written

        # 每批先提交成功写回，单表失败不影响其它记录落库。
        # 游标必须等最外层续批全部结束再写：若某表前一批成功、后一批失败，
        # 提前推进前一批游标仍会造成整轮水位线前移，可能永久漏掉失败记录。
        db.commit()
        # 分段同步过来了，但解析全文（storage 里的 parsed.md）不在同步范围。
        # 章节识别/正文索引都靠它，所以用分段内容在本地重建一份。
        if counts.get("document_segments"):
            self._rebuild_parsed_from_segments(db)

        # 这一批被撑满（has_more）：必须接着拉下一批。
        # 服务器一批最多 limit 条，早期实现只拉一批就收工 —— 分段 497 条把 500 的
        # 配额占满后，文档表/墓碑永远轮不到（实测：笔记本少了两本书，删除也进不来）。
        if resp.get("has_more") and _depth < _MAX_PULL_BATCHES:
            nxt = await self.pull(
                db,
                tables=wanted,
                limit=limit,
                # **必须用精确的 server_time**，不能用减去容错窗口后的 cursor：
                # 这一批的数据全都晚于 cursor，用它续拉会把同样的前 500 条
                # 反复拉 200 轮（实测 pulled=100497，而服务器只有 1486 条）。
                since_override=_iso_z(server_time),
                _failed_tables=failed_tables,
                _write_failures=write_failures,
                _depth=_depth + 1,
                _local_wins=local_wins,
            )
            for name, value in (nxt.get("tables") or {}).items():
                counts[name] = counts.get(name, 0) + int(value or 0)
            skipped.extend(nxt.get("skipped") or [])
            server_time = _parse_dt(nxt.get("server_time")) or server_time
            if _depth == 0:
                logger.info("pull 连续拉取完成（含续拉批次）：%s", counts)

        # 只有最外层在整轮续批完成后推进游标。这样无论失败发生在第几批，
        # 失败表都保留本轮开始前的游标；其它成功表推进到最后一批的水位线。
        if _depth == 0:
            # 所有「写回成功」的请求表都推进游标（包括这次没数据的）：
            # 否则它永远是 None，_pull_cursor 会一直退回全量（每 5 分钟全表重拉）。
            # 任一记录异常的表不推进，让下一轮从旧游标重拉；其它表不受影响。
            #
            # **减一个容错窗口**：zhixu 返回的 server_time 是「这一批的最后一个」，
            # 可能晚于某些表里实际数据的 server_ts（同一批里别的表先写）。
            # 直接用它会把这批里更早的行永久跳过——实测 daily_tasks 就是这么丢的
            # （server_ts 13:16:37，但游标被推到 13:19:52）。
            # 重复拉是安全的：所有 handler 都按 id upsert。
            cursor = server_time - _CURSOR_SLACK
            # 再兜一层：游标**不能超前于本机当前时间**。服务端/数据库时区配错（naive 列
            # 里塞了本地时间）或客户端时钟跑快时，游标会被推到未来 → 之后所有
            # `server_ts > since` 都查不到东西，同步**静默死亡且没有任何报错**。
            # 钳到 now() 最多多拉一轮（handler 幂等），换的是不会永久漏数据。
            now_local = _now()
            if cursor > now_local:
                logger.warning(
                    "pull 游标超前（server_time=%s > now=%s），已钳到当前时间",
                    _iso_z(server_time),
                    _iso_z(now_local),
                )
                cursor = now_local
            for table_name in wanted:
                if table_name in failed_tables:
                    continue
                self._state(db, table_name).last_pull_at = cursor
            db.commit()

        # 对账回推：本轮里「本地更新、云端较旧」的记录，拉完立刻推上去。
        # 只在最外层做一次（续批共用同一个列表），避免每批都触发推送。
        if _depth == 0 and local_wins:
            pending = list(local_wins)
            local_wins.clear()
            for table_name, rid, payload in pending:
                try:
                    self.enqueue(db, table_name, rid, "upsert", payload)
                except Exception:  # noqa: BLE001 - 回推失败不影响本轮拉取
                    logger.warning("对账回推入队失败 %s/%s", table_name, rid, exc_info=True)
            if pending:
                logger.info("对账回推：%d 条本地较新的记录", len(pending))

        return {
            "pulled": sum(counts.values()),
            "tables": counts,
            "skipped": sorted(set(skipped)),
            "failed_tables": sorted(failed_tables),
            "write_failures": list(write_failures),
            "server_time": _iso_z(server_time),
        }

    def _pull_cursor(self, db: Session, tables: list[str]) -> str | None:
        """这批表里最早的有效 ``last_pull_at`` 作为 since。

        **只要有一张表从没拉过（``last_pull_at`` 为 None）就返回 None（全量）**：
        ``since`` 是全局的，用别的表的时间当游标会把「那张表里 server_ts 更早
        的记录」永久漏掉 —— 实测 daily_tasks 就是这样丢的（server_ts 13:16:33
        比其它表的 last_pull_at 13:16:37 早 4 秒，再也不会被拉下来）。

        **本地表为空也返回 None（全量）**：游标是「表级水位线」，一旦推进，
        比它更早的云端记录就再也进不来。实测笔记本 `global_questions` 是 0 条、
        游标已过 → 平板推上去的 19 道题永远拉不到。空表全量拉的代价只是多查一次，
        而 handler 都是按 id upsert，重复拉不会写重复数据。
        """
        states = (
            db.query(SyncState).filter(SyncState.table_name.in_(list(tables))).all()
        )
        by_name = {s.table_name: s for s in states}
        times: list[datetime] = []
        for name in tables:
            state = by_name.get(name)
            if state is None or state.last_pull_at is None:
                # 有表没拉过 → 全量，别拿别表的游标去裁它
                return None
            if self._is_local_table_empty(db, name):
                logger.info("pull：%s 本地为空，本轮全量拉（不受游标限制）", name)
                return None
            times.append(state.last_pull_at)
        if not times:
            return None
        return _iso_z(min(times, key=_epoch))

    @staticmethod
    def _is_local_table_empty(db: Session, table_name: str) -> bool:
        """本地这张表有没有行（判断不了就当「不空」，不影响正常增量）。"""
        model = _TABLE_MODELS.get(table_name)
        if model is None:
            return False
        try:
            return db.query(model).first() is None
        except Exception:  # noqa: BLE001 - 查不动就当不空，走增量
            return False

    # ---- 向量同步（多端复用，换设备不用重算）----

    async def push_vectors(self, db: Session, document_id: str) -> dict:
        """把本地某文档的向量推给 zhixu。

        本地没有向量（关键词库 / 文档还没索引）时直接返回 0，不算失败。
        """
        token = _access_token(db)
        if not token:
            return {"error": "未登录 zhixu", "pushed": 0}
        try:
            from .rag import chroma_store

            chunks = chroma_store.export_vectors(document_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("导出本地向量失败 doc=%s: %s", document_id, exc)
            return {"pushed": 0, "error": str(exc)}
        if not chunks:
            return {"pushed": 0, "reason": "本地没有向量"}

        dim = int(getattr(chroma_store, "dimension", 512) or 512)
        model = str(getattr(chroma_store, "model_name", "") or "bge-small-zh-v1.5")
        try:
            await _zhixu_request(
                "POST",
                "/sync/vectors",
                token=token,
                json={
                    "document_id": str(document_id),
                    "model": model,
                    "dim": dim,
                    "chunks": chunks,
                },
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("上传向量失败 doc=%s: %s", document_id, exc)
            return {"pushed": 0, "error": str(exc)}
        logger.info("向量已上传 doc=%s chunks=%d", document_id, len(chunks))
        return {"pushed": len(chunks)}

    async def pull_vectors(self, db: Session, document_id: str) -> dict:
        """从 zhixu 拉某文档的向量写回本地（本地已有就跳过，不覆盖）。

        向量体积大，不放登录全量 pull；打开某本书时才调这个。
        本地已经算过向量（自己解析过）就不该拉——那会把本地的覆盖掉，
        而且没必要（同样的文本算出来是一样的）。
        """
        token = _access_token(db)
        if not token:
            return {"error": "未登录 zhixu", "pulled": 0}

        # 本地已有向量 → 跳过
        try:
            from .rag import chroma_store

            if chroma_store.export_vectors(document_id):
                return {"pulled": 0, "skipped": "本地已有向量"}
        except Exception:  # noqa: BLE001 - 检查失败就当没有，继续拉
            pass

        try:
            resp = await _zhixu_request(
                "GET",
                "/sync/vectors",
                token=token,
                params={"document_id": str(document_id)},
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("拉取向量失败 doc=%s: %s", document_id, exc)
            return {"pulled": 0, "error": str(exc)}
        chunks = (resp or {}).get("chunks") or []
        if not chunks:
            return {"pulled": 0}
        try:
            from .rag import chroma_store

            n = chroma_store.import_vectors(
                document_id,
                chunks,
                model=str((resp or {}).get("model") or ""),
                dim=int((resp or {}).get("dim") or 0),
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("写入本地向量失败 doc=%s: %s", document_id, exc)
            return {"pulled": 0, "error": str(exc)}
        logger.warning("按需拉取向量：doc=%s chunks=%s", document_id, n)
        return {"pulled": n}

    # ---- 解析全文重建（parsed.md 不在同步范围，用分段拼回来）----

    def _rebuild_parsed_from_segments(self, db: Session) -> int:
        """给「有分段但本地没有 parsed.md」的文档重建解析全文。

        章节识别、正文索引、知识点提取都依赖 `storage/parsed/{doc}.md`。
        多端同步只传 `document_segments`（结构化文本），所以新设备拉完后
        必须用分段内容拼一份 parsed.md 出来，否则资料页会显示
        「正文索引不可用（章节结构待人工确认）」。
        """
        try:
            from ..core.storage import storage
        except Exception:  # noqa: BLE001
            return 0

        doc_ids = [
            row[0]
            for row in db.query(DocumentSegment.document_id)
            .distinct()
            .all()
        ]
        rebuilt = 0
        for doc_id in doc_ids:
            try:
                if storage.read_parsed(doc_id):
                    continue  # 本地已有（自己解析过的），不覆盖
                segs = (
                    db.query(DocumentSegment)
                    .filter(DocumentSegment.document_id == doc_id)
                    .order_by(DocumentSegment.order_index)
                    .all()
                )
                if not segs:
                    continue
                text = "\n\n".join((s.content or "").strip() for s in segs).strip()
                if not text:
                    continue
                storage.save_parsed(doc_id, text)
                rebuilt += 1
            except Exception:  # noqa: BLE001
                logger.warning("重建 parsed 失败 doc=%s", doc_id, exc_info=True)
        if rebuilt:
            logger.warning("用分段重建解析全文：%s 篇", rebuilt)
        return rebuilt

    # ---- 全量补推（历史数据：装新版本前创建的数据从没入过队）----

    def enqueue_all(
        self, db: Session, tables: list[str] | None = None, *, only_never_pushed: bool = True
    ) -> dict:
        """把本地数据全部入队。

        ``only_never_pushed=True``（默认，日常用）时只处理「从没 push 过」的表 ——
        这是登录/启动时自动补推历史数据用的：升级前创建的数据（目标、
        聊天、笔记、资料…）当时没有 enqueue 代码，永远推不上去。

        ``only_never_pushed=False``（修复用，见 :meth:`repush`）时**忽略表级水位线**，
        把全部本地行重新入队。为什么需要它：``last_push_at`` 是**表级**水位线，
        一旦推进，历史上「没推成功 / 服务端静默丢了」的行就永远不会再试 ——
        实测某台设备 32 条数据（19 道题、5 条笔记…）只存在本地、云端一行没有，
        换设备永远看不到。全量重推是幂等 upsert（服务端按 client_ts 后写胜出），
        不会产生重复行，所以可以安全地兜这个底。
        """
        wanted = [t for t in (tables or SYNC_TABLES) if t in _TABLE_MODELS]
        counts: dict[str, int] = {}
        for table in wanted:
            try:
                state = self._state(db, table)
                if only_never_pushed and state.last_push_at is not None:
                    continue  # 推过就跳过，避免每次启动重推全部
                model = _TABLE_MODELS[table]
                id_col = _TABLE_ID_COLUMN.get(table, "id")
                rows = db.query(model).all()
                if not rows:
                    continue
                for row in rows:
                    rid = getattr(row, id_col, None)
                    if rid is None:
                        continue
                    self.enqueue(db, table, str(rid), "upsert", _row_payload(row))
                counts[table] = len(rows)
            except Exception:  # noqa: BLE001 - 单表失败不能拖累其它表
                logger.warning("补推 %s 失败，跳过", table, exc_info=True)
                continue
        if counts:
            logger.warning("全量补推入队：%s", counts)  # 用 warning 保证能进日志
        return counts

    def enqueue_all_detached(self) -> dict:
        """在线程里跑 :meth:`enqueue_all`（同步重活）。

        为什么要单独一个方法：``enqueue_all`` 会逐表全量遍历、逐条 ``enqueue``
        且每条都 commit，outbox 上万条时是分钟级的活。直接在事件循环线程里跑会
        把整个服务卡死 —— 端口已经 listen，但所有请求都得不到响应，
        表现就是「后端起来了但连不上」（``/health`` 一直超时）。

        自己开 Session 是因为 Session 不能跨线程用。
        """
        from ..core.database import SessionLocal

        db = SessionLocal()
        try:
            return self.enqueue_all(db)
        finally:
            db.close()

    # ---- 一次性修复：把历史孤儿全量重推 ----

    #: sync_state 里的一次性哨兵（不是真表名，status() 会过滤掉）
    REPUSH_ONCE_KEY = "__repush_once__"

    def repush(self, db: Session, tables: list[str] | None = None) -> dict:
        """**忽略表级水位线**，把全部本地行重新入队（契约 §3.6.2）。

        幂等：服务端按 ``client_ts`` 后写胜出，重推不会产生重复行。
        返回 ``{table: 入队行数}``。
        """
        return self.enqueue_all(db, tables, only_never_pushed=False)

    def repush_once(self, db: Session) -> dict:
        """启动时**一次性**全量重推，做完在 ``sync_state`` 留哨兵。

        目的：升级上来的客户端自动把「历史上没推成功 / 服务端静默丢了」的行补上，
        不用用户手动点。只跑一次，之后靠日常 enqueue + 防抖 push 维持。

        **未登录 zhixu 直接跳过**：没有云端可推，全量入队只会把几千行塞进 outbox
        白占空间（实测未登录实例被塞了 9517 条），而且哨兵一旦置位就再也不补了
        —— 所以必须在真正登录后才跑。
        """
        if _access_token(db) is None:
            logger.info("未登录 zhixu，跳过一次性全量重推")
            return {}
        state = db.get(SyncState, self.REPUSH_ONCE_KEY)
        if state is not None:
            return {}
        counts = self.repush(db)
        # 哨兵：复用 sync_state 表（last_push_at 记时间），status() 里会过滤掉
        marker = SyncState(table_name=self.REPUSH_ONCE_KEY, last_push_at=_now())
        db.add(marker)
        db.commit()
        logger.warning("一次性全量重推已入队（升级修复）：%s", counts)
        return counts

    def repush_once_detached(self) -> dict:
        """在线程里跑 :meth:`repush_once`（启动时调，别阻塞事件循环）。"""
        from ..core.database import SessionLocal

        db = SessionLocal()
        try:
            return self.repush_once(db)
        finally:
            db.close()

    async def bootstrap(self, db: Session) -> dict:
        """登录 zhixu 后 / 启动时：拉云端 + 补推本地历史数据。

        这样换设备或升级版本后，用户不需要手动点任何按钮。

        **云端优先**：全新设备（本地只有出厂默认值）登录时只拉不推。
        否则「本地刚建的默认档案（updated_at=现在）」会盖掉云端的真实数据
        —— 用户换台设备就被要求重走一遍新手引导。
        本地已经有真实数据时（老用户升级上来）才补推，避免丢历史。
        """
        fresh = self._is_fresh_install(db)
        pulled = await self.pull_all(db)
        if fresh:
            enqueued = 0
            logger.info("bootstrap：全新设备，以云端为准（不补推本地默认值）")
            # 全新设备的数据全部来自云端，没有「历史上没推成功的行」可补。
            # 必须在这里写掉 repush 标记：否则下一次启动会触发全量补推，
            # 把刚拉下来的几千行又塞回 outbox（实测新实例启动后积压 887 条）。
            try:
                if db.get(SyncState, self.REPUSH_ONCE_KEY) is None:
                    db.add(SyncState(table_name=self.REPUSH_ONCE_KEY, last_push_at=_now()))
                    db.commit()
            except Exception:  # noqa: BLE001 - 写标记失败不影响本次同步
                db.rollback()
                logger.warning("写 repush 标记失败（不影响本次 bootstrap）", exc_info=True)
        else:
            # 全量补推是同步重活，必须挪出事件循环（见 enqueue_all_detached）
            enqueued = await asyncio.to_thread(self.enqueue_all_detached)
        # 登录后把积压排空：单次 push 上限 100 条，积压几百条时若只推一批，
        # 剩下的要等 5 分钟一轮的定时推送（实测 887 条要 40 多分钟才推完，
        # 期间另一台设备一直看不到）。
        pushed = await self.drain_outbox(db)
        logger.info(
            "bootstrap：拉取 %s 条，补推入队 %s，推送 %s（剩余 %s）",
            pulled.get("pulled"),
            enqueued,
            pushed.get("pushed"),
            pushed.get("pending"),
        )
        return {"pull": pulled, "enqueued": enqueued, "push": pushed, "fresh": fresh}

    async def drain_outbox(self, db: Session, *, max_batches: int = 50) -> dict:
        """循环 push 直到 outbox 排空（或失败/达到批次上限）。"""
        total = 0
        for _ in range(max(1, int(max_batches))):
            result = await self.push(db)
            total += int(result.get("pushed") or 0)
            # 没有推出去、或本批有失败（正在退避）就停下，交给定时任务
            if not result.get("pushed") or result.get("failed"):
                break
        return {"pushed": total, "pending": db.query(SyncOutbox).count()}

    def _is_fresh_install(self, db: Session) -> bool:
        """本地是不是「全新设备」（除了出厂默认值什么都没有）。

        判据（全部满足才算全新）：
        - user_profiles 只有一条，且是默认值（见 ``_is_default_profile``）
        - 业务表全空：笔记 / 资料 / 题库 / 会话 / 目标

        只要有任何一张表有数据，就按老用户处理（补推本地历史）。
        """
        from ..models import (
            ChatMessage,
            ChatSession,
            Document,
            Goal,
            GlobalQuestion,
            UserNote,
        )

        profile = db.get(UserProfile, 1)
        if profile is not None and not _is_default_profile(profile):
            return False
        for model in (UserNote, Document, GlobalQuestion, ChatSession, ChatMessage, Goal):
            try:
                if db.query(model).first() is not None:
                    return False
            except Exception:  # noqa: BLE001 - 表不存在就当空
                continue
        return True

    # ---- 全量 ----

    async def sync_all(self, db: Session) -> dict:
        """push + pull 一轮（前端「立即同步」/ 每 5 分钟的定时任务）。"""
        pushed = await self.push(db)
        pulled = await self.pull(db)
        return {"push": pushed, "pull": pulled}

    def reset_cursor(self, db: Session, tables: list[str] | None = None) -> None:
        """清掉游标 → 下次 pull 走全量（契约 §3.5：登录 zhixu 成功后调）。"""
        wanted = [str(t).strip() for t in (tables or SYNC_TABLES) if str(t).strip()]
        for name in wanted:
            self._state(db, name).last_pull_at = None
        db.commit()

    async def pull_all(self, db: Session) -> dict:
        """重置游标后全量拉一遍（登录 zhixu 成功后用，Agent B 的 api/auth.py 调它）。"""
        self.reset_cursor(db)
        return await self.pull(db)

    # ---- 状态 ----

    def status(self, db: Session) -> dict:
        """给前端/调试看的同步状态。"""
        pending = db.query(SyncOutbox).count()
        failed = db.query(SyncOutbox).filter(SyncOutbox.attempts > 0).count()
        # 过滤掉内部哨兵行（__repush_once__ 不是真表）
        states = [
            s for s in db.query(SyncState).all() if not s.table_name.startswith("__")
        ]
        pull_times = [s.last_pull_at for s in states if s.last_pull_at is not None]
        push_times = [s.last_push_at for s in states if s.last_push_at is not None]
        last_pull = max(pull_times, key=_epoch) if pull_times else None
        last_push = max(push_times, key=_epoch) if push_times else None
        return {
            "pending": pending,
            "failed": failed,
            "last_pull_at": _iso_z(last_pull),
            "last_push_at": _iso_z(last_push),
            "logged_in": _access_token(db) is not None,
            "base_url": _base_url(),
            "repush_done": db.get(SyncState, self.REPUSH_ONCE_KEY) is not None,
            "tables": {
                s.table_name: {
                    "last_pull_at": _iso_z(s.last_pull_at),
                    "last_push_at": _iso_z(s.last_push_at),
                }
                for s in states
            },
        }

    # ---- 游标写入 ----

    def _state(self, db: Session, table_name: str) -> SyncState:
        state = db.get(SyncState, table_name)
        if state is None:
            state = SyncState(table_name=table_name)
            db.add(state)
        return state

    def _touch_push_state(self, db: Session, table_names: set[str]) -> None:
        now = _now()
        for table_name in table_names:
            self._state(db, table_name).last_push_at = now


# 模块级单例
sync_service = SyncService()
