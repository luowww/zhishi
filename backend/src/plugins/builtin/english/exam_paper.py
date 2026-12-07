"""英语试卷资料类型：注册领域表 + 宿主 LLM 抽取 + ``api.data`` 持久化。

这个模块把内置 ``english`` 插件接进「资料类型流水线」
（``docs/plugin-material-pipeline.md``），属于**真业务**，不是演示：

1. :func:`register_material` 用 ``api.material_kind`` 声明 ``english_exam_paper``
   （「英语试卷」），再注册 ``api.material_handler``；
2. 宿主在资料解析完成后用宿主 LLM 分类，命中后把 ``ctx`` 交给 handler；
3. handler 用 ``ctx.llm`` 让宿主 LLM 抽取结构化卷子
   ``{title, questions: [{stem, options?, answer?, type?}], page_count}``；
4. 结果写 ``api.data``（namespace ``papers``，``record_id = document_id``）——
   **用户级、跨端同步**，卷子页/前端通过本插件路由读取
   （``GET /api/v1/plugins/english/papers/imported[...]``）；
5. **宿主题库默认不写**（``store: true`` 只表示插件意图，见流水线文档 §5），
   具体抽取结果由本插件自己保存。

关键设计取舍
------------

- **幂等**：``record_id`` 就是 ``document_id``，重复处理只会 upsert 同一条记录。
  更关键的是 handler 会先算正文的 ``source_sha256``，与已存记录一致时**直接跳过
  LLM 与写库**（免掉一次真实 LLM 费用、也避免同步数据无谓 churn）；正文变了才
  重新抽取并覆盖。
- **降级不阻塞**：LLM 失败/超时/返回非法 JSON/没解析出题目/``api.data`` 写失败
  都只写插件日志（warning），handler 正常返回 ``{"store": False}``。**异常绝不上抛
  到宿主**；已有抽取结果不会被一次失败覆盖。
- **大小控制**：``api.data`` 单条硬上限 64KB（``data_store.MAX_PAYLOAD_BYTES``）。
  这里逐题裁剪到 :data:`MAX_PAYLOAD_BYTES` 以内，并写 ``truncated`` /
  ``questions_dropped``，前端可提示「已截断」。
- **隐私**：抽取只把正文前 :data:`PROMPT_TEXT_CHARS` 字拼进 prompt（每次处理
  最多一次 ``ctx.llm``，走宿主网关，数据可能离开设备）；插件日志只写条数/体积。
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from datetime import datetime, timezone

from ....core.errors import AppError

logger = logging.getLogger(__name__)

# ---- 领域表声明（与 material-demo 的 demo_english_paper 刻意区分，避免撞名） ----

KIND_ID = "english_exam_paper"
KIND_TITLE = "英语试卷"
KIND_DESCRIPTION = (
    "英语试卷或练习卷：通常包含听力、单项选择、完形填空、阅读理解、写作等题型，"
    "题干与选项以英文为主，可能带中文说明。"
)
KIND_EXAMPLES = (
    "中考英语真题卷",
    "Unit 3 单元测试卷",
    "高一英语期中考试卷（含听力）",
)
#: 越小越靠前。内置官方 english 排在演示/第三方类型前面，分类提示词更靠前。
KIND_PRIORITY = 10

#: api.data 里的命名空间。``record_id`` 直接用 document_id（见 record_id_for）。
NAMESPACE = "papers"
#: 抽取结果的数据版本：升级提示词/字段时 +1，旧结果会被重抽（幂等判定用）。
EXTRACT_VERSION = 1

#: 单次喂给 ctx.llm 的正文上限（< ctx.text 的 20000 上限，留出静态提示词空间）。
PROMPT_TEXT_CHARS = 8000
#: 单次 ctx.llm 超时。流水线总预算 120s，这里留足余量。
LLM_TIMEOUT_SECONDS = 60.0

MAX_TITLE_CHARS = 200
MAX_QUESTIONS = 120
MAX_STEM_CHARS = 800
MAX_OPTION_CHARS = 300
MAX_OPTIONS_PER_QUESTION = 10
MAX_ANSWER_CHARS = 500
MAX_TYPE_CHARS = 32
#: 单条 api.data 的软上限：data_store 硬上限 64KB，留 8KB 给未来字段/编码差异。
MAX_PAYLOAD_BYTES = 56 * 1024

#: document_id → api.data record_id 的合法字符集（与 data_store._KEY_RE 对齐）。
_RECORD_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
#: 题型只保留小写字母/数字/下划线/连字符。
_TYPE_CLEAN_RE = re.compile(r"[^a-z0-9_-]+")
#: 从 LLM 输出里抠 JSON 用。
_JSON_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _sha256(text: str) -> str:
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()[:32]


def record_id_for(document_id: str) -> str:
    """``document_id`` → ``api.data`` 的 ``record_id``。

    正常情况下 document_id（UUID）本身就合法，直接当 key 用，便于排障与
    「资料 ↔ 抽取结果」一一对应；只有含非法字符/超长时才回落成 sha256。
    """
    text = str(document_id or "").strip()
    if _RECORD_ID_RE.match(text):
        return text
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:32]


def _clean_text(value, *, max_chars: int) -> str:
    """LLM 字段归一化：转字符串、去首尾空白、截断。"""
    text = str(value or "").strip()
    return text[:max_chars]


def _clean_type(value) -> str:
    text = str(value or "").strip().lower()
    text = _TYPE_CLEAN_RE.sub("_", text).strip("_")
    return text[:MAX_TYPE_CHARS] or "unknown"


def _clean_options(raw) -> list[dict]:
    """选项归一化：接受 ``["A. xxx", ...]`` 或 ``[{"key","text"}, ...]``。"""
    if not isinstance(raw, (list, tuple)):
        return []
    out: list[dict] = []
    for index, item in enumerate(raw[:MAX_OPTIONS_PER_QUESTION]):
        if isinstance(item, dict):
            key = _clean_text(
                item.get("key") or item.get("label") or item.get("option") or "",
                max_chars=8,
            )
            text = _clean_text(
                item.get("text") or item.get("value") or item.get("content") or "",
                max_chars=MAX_OPTION_CHARS,
            )
        else:
            key = ""
            text = _clean_text(item, max_chars=MAX_OPTION_CHARS)
        if not text:
            continue
        out.append({"key": key or chr(ord("A") + index), "text": text})
    return out


def _clean_answer(value) -> str:
    """答案归一化：字符串直接用；数组（多空/多选）用 ``; `` 连接。"""
    if isinstance(value, (list, tuple)):
        parts = [str(item).strip() for item in value if str(item or "").strip()]
        return "; ".join(parts)[:MAX_ANSWER_CHARS]
    return _clean_text(value, max_chars=MAX_ANSWER_CHARS)


def _clean_questions(raw, *, limit: int = MAX_QUESTIONS) -> list[dict]:
    """题目数组归一化 + 去重（同题干重复通常来自 LLM 复读/分页重复）。"""
    if not isinstance(raw, (list, tuple)):
        return []
    questions: list[dict] = []
    seen: set[str] = set()
    for item in raw:
        if len(questions) >= limit:
            break
        if not isinstance(item, dict):
            continue
        stem = _clean_text(item.get("stem"), max_chars=MAX_STEM_CHARS)
        if not stem or stem in seen:
            continue
        seen.add(stem)
        question: dict = {"stem": stem, "type": _clean_type(item.get("type"))}
        options = _clean_options(item.get("options"))
        if options:
            question["options"] = options
        answer = _clean_answer(item.get("answer"))
        if answer:
            question["answer"] = answer
        questions.append(question)
    return questions


def parse_llm_payload(raw) -> dict | None:
    """从 LLM 输出里抠出 JSON 对象（容忍 ```json 代码块/前后说明）。

    输出不是合法 JSON 对象/数组时返回 ``None``（调用方走降级，不抛异常）。
    顶层是数组时按「题目数组」处理，兼容模型省略外层对象的输出。
    """
    text = str(raw or "").strip()
    if not text:
        return None
    text = _JSON_FENCE_RE.sub("", text).strip()
    candidates: list[str] = []
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        candidates.append(text[start : end + 1])
    start = text.find("[")
    end = text.rfind("]")
    if start >= 0 and end > start:
        candidates.append(text[start : end + 1])
    for candidate in candidates:
        try:
            data = json.loads(candidate)
        except (TypeError, ValueError):
            continue
        if isinstance(data, dict):
            return data
        if isinstance(data, list):
            return {"questions": data}
    return None


def normalize_extraction(data: dict, *, fallback_title: str = "") -> tuple[str, list[dict]]:
    """LLM JSON → ``(title, questions)``（字段归一化 + 条数上限）。"""
    title = _clean_text(data.get("title"), max_chars=MAX_TITLE_CHARS)
    if not title:
        title = _clean_text(fallback_title, max_chars=MAX_TITLE_CHARS) or "英语试卷"
    questions = _clean_questions(data.get("questions"))
    return title, questions


def build_prompt(ctx) -> tuple[str, bool]:
    """拼抽取 prompt，返回 ``(prompt, 正文是否被截断)``。

    正文只取前 :data:`PROMPT_TEXT_CHARS` 字（``ctx.text`` 最多 20000 字）；
    大资料的可读降级：结果里写 ``truncated``，不把整篇塞进 prompt 撞宿主上限。
    """
    body = ctx.text_for_prompt(PROMPT_TEXT_CHARS)
    text_truncated = len(body) < len(ctx.text)
    prompt = (
        "下面是宿主提供的一份英语试卷/练习卷的解析文本。\n"
        "请抽取试卷标题与题目，严格只输出一个 JSON 对象（不要解释、不要 Markdown）：\n"
        '{"title": "试卷标题", '
        '"questions": [{"stem": "题干", "options": ["A. …", "B. …"], '
        '"answer": "答案", "type": "single_choice"}]}\n'
        "要求：\n"
        f"1. 最多 {MAX_QUESTIONS} 道题，按卷面顺序；\n"
        f"2. 题干压缩到 {MAX_STEM_CHARS} 字以内，保留关键信息；\n"
        "3. 没有选项就省略 options；没有答案就省略 answer；\n"
        f"4. type 用英文小写（single_choice / multiple_choice / fill_blank / "
        "reading / listening / writing / translation / unknown）；\n"
        "5. 只输出 JSON。\n\n"
        "## 试卷正文\n" + body
    )
    return prompt, text_truncated


def _page_count(meta: dict) -> int:
    try:
        value = int((meta or {}).get("page_count") or 0)
    except (TypeError, ValueError):
        return 0
    return max(0, min(value, 100_000))


def build_payload(
    ctx,
    *,
    title: str,
    questions: list[dict],
    text_truncated: bool,
) -> dict:
    """组装要写进 ``api.data`` 的记录（再做大小裁剪）。"""
    payload: dict = {
        "schema": "english_exam_paper/v1",
        "extract_version": EXTRACT_VERSION,
        "kind_id": KIND_ID,
        "document_id": str(ctx.document_id or ""),
        "title": title,
        "questions": questions,
        "question_count": len(questions),
        "page_count": _page_count(getattr(ctx, "meta", None) or {}),
        "source_sha256": _sha256(str(getattr(ctx, "text", "") or "")),
        "text_len": len(str(getattr(ctx, "text", "") or "")),
        "text_truncated": bool(text_truncated),
        "truncated": bool(text_truncated),
        "questions_dropped": 0,
        "extracted_at": _now(),
    }
    return _fit_payload(payload)


def _payload_bytes(payload: dict) -> int:
    try:
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):  # pragma: no cover - 结构固定，理论不会
        return 0
    return len(text.encode("utf-8"))


def _fit_payload(payload: dict) -> dict:
    """把 payload 逐题裁剪到 :data:`MAX_PAYLOAD_BYTES` 以内（不抛异常）。

    ``api.data`` 单条硬上限 64KB；超过时优先丢**末尾**题目（通常是写作/附加题），
    写 ``questions_dropped`` / ``truncated``，用户仍能看到前 N 道题。
    """
    questions = list(payload.get("questions") or [])
    dropped = 0
    while questions:
        probe = dict(payload)
        probe["questions"] = questions
        probe["question_count"] = len(questions)
        if _payload_bytes(probe) <= MAX_PAYLOAD_BYTES:
            break
        remove = max(1, len(questions) // 4)
        dropped += len(questions[-remove:])
        questions = questions[:-remove]
    if dropped or len(questions) != len(payload.get("questions") or []):
        payload["questions"] = questions
        payload["question_count"] = len(questions)
        payload["questions_dropped"] = dropped
        payload["truncated"] = True
    return payload


def structured_result(payload: dict) -> dict:
    """handler 返回给宿主的 ``structured`` 形状（宿主只做浅校验，不写题库）。"""
    return {
        "paper": {
            "title": payload.get("title") or "英语试卷",
            "page_count": payload.get("page_count") or 0,
            "truncated": bool(payload.get("truncated")),
        },
        "questions": list(payload.get("questions") or []),
        "tags": ["英语", "试卷"],
    }


def summary(payload: dict) -> dict:
    """列表用摘要（不带题目正文，避免列表响应过大/泄露内容）。"""
    return {
        "document_id": payload.get("document_id") or "",
        "title": payload.get("title") or "英语试卷",
        "question_count": int(payload.get("question_count") or 0),
        "page_count": int(payload.get("page_count") or 0),
        "truncated": bool(payload.get("truncated")),
        "extracted_at": payload.get("extracted_at") or "",
        "kind_id": payload.get("kind_id") or KIND_ID,
    }


# ---- handler 内部 ----


def _safe_ctx_log(ctx, message: str) -> None:
    """``ctx.log`` 在超时/停用后会抛异常；插件日志不能反过来炸 handler。"""
    try:
        ctx.log(message)
    except Exception:  # noqa: BLE001 - 日志失败必须静默
        pass


def _safe_warn(api, message: str) -> None:
    """写一条 warning 级插件日志（设置页插件详情可见）；失败静默。"""
    try:
        api.log.warning(message)
    except Exception:  # noqa: BLE001
        pass


def _load_existing(api, record_id: str) -> dict | None:
    payload = api.data.get(NAMESPACE, record_id)
    return payload if isinstance(payload, dict) else None


def _is_up_to_date(existing: dict | None, source_sha256: str) -> bool:
    """已有结果是否就是「同一份正文、同一抽取版本」的产物（可直接跳过）。"""
    if not isinstance(existing, dict):
        return False
    try:
        version = int(existing.get("extract_version") or 0)
    except (TypeError, ValueError):
        version = 0
    return (
        version == EXTRACT_VERSION
        and str(existing.get("source_sha256") or "") == source_sha256
        and isinstance(existing.get("questions"), list)
        and bool(existing.get("questions"))
    )


def _same_content(existing: dict, payload: dict) -> bool:
    """重新抽取的结果与已有记录内容一致（只有时间戳不同）→ 不必重写。"""
    return all(
        existing.get(key) == payload.get(key)
        for key in (
            "extract_version",
            "title",
            "questions",
            "question_count",
            "page_count",
            "source_sha256",
            "truncated",
            "questions_dropped",
        )
    )


def handle_material(api, ctx) -> dict:
    """资料处理钩子主体（**绝不把异常抛给宿主**）。

    返回值语义：``store=True`` 表示本次产出了可展示的结构化结果（或已有结果
    仍然有效）；``store=False`` 表示本次降级、没有新结果。宿主当前策略下
    ``store`` 不触发任何题库写入（见 ``docs/plugin-material-pipeline.md`` §5）。
    """
    document_id = str(getattr(ctx, "document_id", "") or "").strip()
    try:
        record_id = record_id_for(document_id)
        if not document_id or not record_id:
            _safe_warn(api, "英语试卷抽取降级：缺少 document_id")
            return {"store": False, "structured": None}

        source_sha256 = _sha256(str(getattr(ctx, "text", "") or ""))
        existing = _load_existing(api, record_id)
        if _is_up_to_date(existing, source_sha256):
            _safe_ctx_log(
                ctx,
                f"英语试卷已抽取过（doc={document_id}），跳过重复处理，不重复写库",
            )
            return {
                "store": True,
                "structured": structured_result(existing),
                "skipped": True,
            }

        prompt, text_truncated = build_prompt(ctx)
        if text_truncated:
            _safe_ctx_log(
                ctx,
                f"资料较长（{len(ctx.text)} 字），本次只抽取前 {PROMPT_TEXT_CHARS} 字；"
                "结果会标记 truncated",
            )

        raw = ctx.llm(prompt, timeout=LLM_TIMEOUT_SECONDS)
        data = parse_llm_payload(raw)
        if data is None:
            _safe_warn(
                api,
                f"英语试卷抽取降级：LLM 输出无法解析为 JSON（doc={document_id}），"
                "未写入结构化结果",
            )
            return {"store": False, "structured": None}

        fallback_title = ""
        try:
            from pathlib import Path

            fallback_title = Path(str(getattr(ctx, "file_name", "") or "")).stem
        except Exception:  # noqa: BLE001 - 标题兜底失败无所谓
            fallback_title = ""
        title, questions = normalize_extraction(data, fallback_title=fallback_title)
        if not questions:
            _safe_warn(
                api,
                f"英语试卷抽取降级：没有解析出题目（doc={document_id}），"
                "保留已有结果（如有）",
            )
            return {"store": False, "structured": None}

        payload = build_payload(
            ctx, title=title, questions=questions, text_truncated=text_truncated
        )

        # 落库前最后校验：超时/账号切换都不要再写（写错账号无法回滚，见流水线 §9）
        try:
            ctx.check_deadline()
            ctx.check_account()
        except Exception:  # noqa: BLE001 - 关闭/切号都按降级处理
            _safe_warn(
                api,
                f"英语试卷抽取降级：处理上下文已失效（doc={document_id}），未写入",
            )
            return {"store": False, "structured": None}

        if isinstance(existing, dict) and _same_content(existing, payload):
            _safe_ctx_log(
                ctx,
                f"英语试卷抽取结果未变化（doc={document_id}），跳过重复写入",
            )
            return {
                "store": True,
                "structured": structured_result(existing),
                "skipped": True,
            }

        existing_before = bool(isinstance(existing, dict) and existing.get("questions"))
        api.data.set(NAMESPACE, record_id, payload)
        _safe_ctx_log(
            ctx,
            f"英语试卷抽取完成：{payload['question_count']} 道题"
            f"（page_count={payload.get('page_count')}，"
            f"truncated={payload.get('truncated')}，"
            f"dropped={payload.get('questions_dropped')}，"
            f"覆盖已有结果={existing_before}）",
        )
        return {"store": True, "structured": structured_result(payload)}

    except AppError as exc:
        # 账号未登录 / api.data 拒写 / LLM 配额/超时/信任门等：降级，不上抛
        _safe_warn(
            api,
            f"英语试卷抽取降级（{exc.code}）：{exc.message}（doc={document_id}）",
        )
        return {"store": False, "structured": None, "error": exc.code}
    except Exception as exc:  # noqa: BLE001 - handler 原则上不能抛到宿主
        logger.warning("英语试卷 handler 异常，已降级 doc=%s", document_id, exc_info=True)
        _safe_warn(
            api,
            f"英语试卷抽取降级（{type(exc).__name__}）：未写入结构化结果"
            f"（doc={document_id}）",
        )
        return {"store": False, "structured": None}


def build_handler(api):
    """构造 ``api.material_handler`` 用的处理函数（闭包持有插件句柄以读写 api.data）。"""

    def handle(ctx):
        return handle_material(api, ctx)

    return handle


def register_material(api) -> None:
    """注册资料类型 + 处理钩子（由 ``english.register()`` 调用）。

    会走宿主的两道门：``material`` 权限 + 内置/verified/official 信任门；
    不满足时宿主**丢弃声明并记 warning**（不会让整个 english 插件加载失败）。
    """
    api.material_kind(
        KIND_ID,
        KIND_TITLE,
        KIND_DESCRIPTION,
        examples=list(KIND_EXAMPLES),
        priority=KIND_PRIORITY,
    )
    api.material_handler(KIND_ID, build_handler(api))
