"""业务事件总线（P4-F10）。

插件通过 ``@api.on_event("document.imported")`` 订阅；主程序在真实业务点上
``events.emit_async(...)``。与 ``plugins/hooks.py`` 的 hook 总线分开：

===============  ==========================================  =====================
总线              入口                                        语义
===============  ==========================================  =====================
hook 总线         ``api.on(event)``                          同步可改写 / 历史异步
业务事件          ``api.on_event(event)``                    **只通知**、异步、schema 固定
===============  ==========================================  =====================

硬约束（reviewer 会验的四条）
-----------------------------

1. **不阻塞业务主流程**：``emit_async`` 只做 payload 校验/规范化和一次入队，实际
   handler 在 ``hooks`` 的线程池里跑；业务代码拿到 Future 也不用等。
2. **队列有上限**：复用 hooks 的 256 上限，丢弃会计数（``stats()`` 的
   ``dropped_backlog``）并写 warning。
3. **payload 稳定 schema**：事件名与字段固定（见 :data:`EVENT_SCHEMAS`），统一
   信封字段 ``event / schema_version / event_id / occurred_at``；字符串按字段上限
   截断，整个 payload ≤ :data:`MAX_PAYLOAD_BYTES`（8KB），超限整条丢弃并计数。
4. **权限门**：只派发给**已加载**且 manifest 声明了 ``events`` 权限的插件；
   在排队时过滤一次、执行时再过滤一次（事件排队后插件可能已被停用）。

事件是「通知」，不是数据通道：插件要改写实体请用 ``api.extensions`` /
``api.on``（同步可改写 hook，历史路径）。事件可能重复投递，写外部系统请自行幂等。
"""

from __future__ import annotations

import json
import logging
import threading
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

from . import hooks

logger = logging.getLogger(__name__)

#: 订阅业务事件需要的权限（manifest.permissions 里声明；内置插件自动拥有）。
EVENTS_PERMISSION = "events"

#: payload 信封版本。**当前 F10 尚未对外发布**：首个发布前允许在 version=1 内调整
#: 字段（例如 `answer.graded` 从全文改成 preview）；**发布之后**字段增删必须 +1，
#: 老插件按 version 兼容处理（见开发者指南 §6.1）。
SCHEMA_VERSION = 1

#: 单条 payload 的 UTF-8 字节上限；超限整条丢弃（不静默截断 JSON 结构）。
MAX_PAYLOAD_BYTES = 8 * 1024

#: 单个字符串字段的默认上限（超出截断并保留有效内容）。
MAX_STRING_CHARS = 4096

#: 单条事件的字段 schema。
#:
#: ``required``：缺失/None 即整条丢弃；``default``：可选字段缺失时补的值；
#: ``max_len``：字符串字段截断上限（**字符**；CJK 1 字符 ≈ 3 字节）。
#: 未声明的字段一律**忽略**（向前兼容，不让插件/业务代码塞私货进 payload）。
#:
#: 隐私边界（F10-10）：``answer.graded`` **不下发原始作答/标准答案全文**，只给
#: 截断到 120 字符的 preview + 长度；``document.imported`` 会带文件名（可能含
#: 用户隐私），``task.completed`` 会带任务标题。声明 ``events`` 权限的插件都能
#: 收到这些字段——插件是进程内完全信任，但这仍是**产品层面的数据边界**，见开发者
#: 指南 §6.1。
EVENT_SCHEMAS: dict[str, dict[str, Any]] = {
    "document.imported": {
        "description": "文档解析/导入完成（可开始出题、学习）",
        "fields": {
            "document_id": {"type": str, "required": True},
            "file_name": {"type": str, "default": "", "max_len": 256},
            "file_type": {"type": str, "default": "", "max_len": 32},
            "page_count": {"type": int, "default": 0},
            "text_len": {"type": int, "default": 0},
            "is_scanned": {"type": bool, "default": False},
            # 重新解析（reparse）会复用同一 document_id，用这个字段区分首导/重解析
            "reparsed": {"type": bool, "default": False},
        },
    },
    "answer.graded": {
        "description": "一道题判分完成（即时作答与统一结算都会发）；答案是截断预览",
        "fields": {
            "question_id": {"type": str, "required": True},
            "status": {"type": str, "required": True},
            # 隐私：只给预览（前 120 字符）+ 原始长度，不给全文
            "user_answer_preview": {"type": str, "default": None, "max_len": 120},
            "user_answer_len": {"type": int, "default": 0},
            "correct_answer_preview": {"type": str, "default": None, "max_len": 120},
            "correct_answer_len": {"type": int, "default": 0},
            "session_id": {"type": str, "required": False, "default": None},
        },
    },
    "question.presented": {
        "description": "一道题被真正展示给用户（列表/轮询不发）",
        "fields": {
            "question_id": {"type": str, "required": True},
            "question_type": {"type": str, "default": "", "max_len": 32},
            "document_id": {"type": str, "required": False, "default": None},
            "session_id": {"type": str, "required": False, "default": None},
            "source": {"type": str, "default": "", "max_len": 32},
            # session_open / progress_advance / plan_level；消费方可只处理真展示
            "trigger": {"type": str, "default": "", "max_len": 32},
        },
    },
    "task.completed": {
        "description": "每日任务/学习计划的一项被标记完成",
        "fields": {
            "task_id": {"type": str, "required": True},
            "title": {"type": str, "default": "", "max_len": 256},
            "kind": {"type": str, "default": "", "max_len": 32},
            "goal_id": {"type": str, "required": False, "default": None},
            "completed_at": {"type": str, "default": "", "max_len": 64},
        },
    },
    # 资料类型流水线（services/material_pipeline.py 投递）。领域表由插件通过
    # api.material_kind 声明；分类与处理都在后台线程，不影响上传/解析主流程。
    "material.classified": {
        "description": "资料分类完成（kind_id 为空 = 未命中任何已注册类型）",
        "fields": {
            "document_id": {"type": str, "required": True},
            "kind_id": {"type": str, "default": "", "max_len": 32},
            # 0.0~1.0；只用来观测分类质量，不落库
            "confidence": {"type": float, "default": 0.0},
            "reason": {"type": str, "default": "", "max_len": 500},
            # matched / unmatched / error（LLM 失败/超时也发一条，便于排障）
            "status": {"type": str, "default": "", "max_len": 16},
        },
    },
    "material.processed": {
        "description": "资料处理钩子执行完成（宿主题库默认不写入，见 docs/plugins/plugin-material-pipeline.md）",
        "fields": {
            "document_id": {"type": str, "required": True},
            "kind_id": {"type": str, "required": True, "max_len": 32},
            # handler 是否正常返回（异常/超时 = False，资料本身不受影响）
            "ok": {"type": bool, "default": False},
            # 语义固定为「题库写入条数」；当前宿主策略是 A（不写题库）→ 恒为 0
            "stored_questions": {"type": int, "default": 0},
            "duration_ms": {"type": int, "default": 0},
            # 失败分类：timeout / busy / handler_error / account_changed / ""（成功）
            "error_kind": {"type": str, "default": "", "max_len": 32},
            "error": {"type": str, "default": "", "max_len": 500},
        },
    },
}

#: 当前支持的事件名（稳定顺序，给 status / 文档用）。
EVENT_NAMES: tuple[str, ...] = tuple(EVENT_SCHEMAS)

_STATS_KEYS = (
    "accepted",          # 通过 schema 校验的事件数（是否真有监听者看 hooks.stats）
    "dropped_unknown",   # 未知事件名（代码写错 / 版本不匹配）
    "dropped_invalid",   # 字段校验失败（必填缺失 / 类型错 / 非 dict）
    "dropped_too_large", # payload 超过 MAX_PAYLOAD_BYTES
)
_stats = {key: 0 for key in _STATS_KEYS}
_stats_lock = threading.Lock()


def _bump(key: str, amount: int = 1) -> None:
    with _stats_lock:
        _stats[key] = _stats.get(key, 0) + int(amount)


def stats() -> dict[str, int]:
    with _stats_lock:
        return dict(_stats)


def reset_stats() -> None:
    with _stats_lock:
        for key in _STATS_KEYS:
            _stats[key] = 0


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _type_ok(value: Any, expected: type) -> bool:
    if expected is int:
        # bool 是 int 的子类，``page_count=True`` 不应该算合法数字
        return isinstance(value, int) and not isinstance(value, bool)
    if expected is bool:
        return isinstance(value, bool)
    return isinstance(value, expected)


def _normalize(event: str, data: Any) -> tuple[Optional[dict], Optional[str]]:
    """校验并规范化 payload，返回 ``(payload, error)``。

    - 未知事件 / 非 dict payload / 必填字段缺失 / 类型错误 → ``(None, 原因)``；
    - 未知字段忽略；可选字段缺失补默认值；字符串超长按字段上限截断；
    - 信封字段由总线统一生成，调用方不能覆盖。
    """
    schema = EVENT_SCHEMAS.get(event)
    if schema is None:
        return None, f"未知业务事件：{event}（支持：{', '.join(EVENT_NAMES)}）"
    if data is None:
        data = {}
    if not isinstance(data, dict):
        return None, "payload 必须是 dict"
    fields: dict = schema["fields"]
    out: dict[str, Any] = {}
    for name, spec in fields.items():
        value = data.get(name, spec.get("default"))
        if value is None:
            if spec.get("required"):
                return None, f"缺少必填字段 {name}"
            out[name] = spec.get("default")
            continue
        expected = spec["type"]
        if not _type_ok(value, expected):
            return None, f"字段 {name} 类型错误：需要 {expected.__name__}"
        if isinstance(value, str):
            limit = int(spec.get("max_len") or MAX_STRING_CHARS)
            if len(value) > limit:
                value = value[:limit]
        out[name] = value
    payload = {
        "event": event,
        "schema_version": SCHEMA_VERSION,
        "event_id": uuid.uuid4().hex,
        "occurred_at": _now_iso(),
        **out,
    }
    size = len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    if size > MAX_PAYLOAD_BYTES:
        return None, f"payload 过大：{size} 字节（上限 {MAX_PAYLOAD_BYTES}）"
    return payload, None


def _eligible(plugin_id: str) -> bool:
    """该插件现在能否收事件：已加载 + 未关闭 + 声明了 ``events`` 权限。

    每次执行都重新判定（排队后插件可能被停用/卸载）；registry 缺失或判定异常
    一律按不可派发处理（fail-closed），绝不让业务路径被插件状态影响。
    """
    if not plugin_id:
        return False
    try:
        from .registry import plugin_registry

        checker = getattr(plugin_registry, "event_eligible", None)
        if checker is None:  # pragma: no cover - registry 旧版本兜底
            return False
        return bool(checker(plugin_id))
    except Exception:  # noqa: BLE001 - 判定失败按不可派发
        return False


def emit_async(event: str, data: Any = None) -> Optional[Any]:
    """派发一条业务事件（异步、非阻塞），返回 Future 或 None。

    参数 ``data`` 只放 schema 声明的业务字段（不用带 plugin_id）；总线负责加
    信封字段。校验失败/未知事件只记 warning + 计数，**不抛异常**——业务代码
    永远不需要 try/except 包着它。

    调用点（主程序，已接线）：

    - ``document.imported``：``services/kb.py::_emit_document_imported``（解析/导入完成）
    - ``answer.graded``：``api/quiz.py``（即时作答 ×2）、
      ``services/quiz.py::grade_all``（统一结算，commit 之后）
    - ``question.presented``：``services/quiz.py``（create_session / set_progress）、
      ``services/study_plan.py``（remembered / reset_level / answer）
    - ``task.completed``：``services/task.py``（evaluate / restore / Tina 验收，commit 之后）

    **账号边界警告**：handler 在后台线程执行，``api.data`` / ``api.state`` /
    ``api.data_dir`` 取的是**执行时**的当前账号。事件排队期间用户切号，A 的事件
    可能写进 B 的数据。写用户级数据请先取 ``payload`` 里的业务 id 落到自己的
    设备级缓存，或只在单账号场景使用（与 ``review-p4-f10-adversarial.md`` 一致）。
    """
    event = str(event or "").strip()
    # 热路径快速短路：已知事件且没有任何监听者时不做 normalize/json.dumps（F10-25）。
    # 未知事件仍然走校验，保证 dropped_unknown 计数/告警可见。
    if event in EVENT_SCHEMAS and not hooks.has_event_handlers(event):
        return None
    payload, error = _normalize(event, data)
    if error is not None:
        key = "dropped_unknown" if event not in EVENT_SCHEMAS else "dropped_invalid"
        if "过大" in error:
            key = "dropped_too_large"
        _bump(key)
        logger.warning("业务事件 %s 被丢弃：%s", event or "(空)", error)
        return None
    _bump("accepted")
    return hooks.emit_async(
        event, payload, kind="event", handler_predicate=_eligible
    )


def describe() -> list[dict[str, Any]]:
    """事件 schema 摘要（status / 文档用；不含内部实现细节）。"""
    out: list[dict[str, Any]] = []
    for name, schema in EVENT_SCHEMAS.items():
        out.append(
            {
                "event": name,
                "description": schema["description"],
                "schema_version": SCHEMA_VERSION,
                "fields": {
                    field: {
                        "type": spec["type"].__name__,
                        "required": bool(spec.get("required")),
                    }
                    for field, spec in schema["fields"].items()
                },
            }
        )
    return out
