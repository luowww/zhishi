"""英语生词本的数据层：``api.data`` 读写 + 最简间隔重复（SRS）。

为什么把数据逻辑从 ``register()`` 里拆出来
------------------------------------------
``register()`` 只做注册。**它不能碰 ``api.data``**：插件在启动预加载 / 未登录时
就会注册，``api.data`` 会抛 401（``PLUGIN_DATA_NOT_LOGGED_IN``），整包会加载失败。
所以工具、路由、生命周期钩子都调本模块的函数，由调用方决定「未登录时怎么降级」。

数据形态（``namespace="words"``）
---------------------------------
::

    {word, meaning, phonetic?, example?, added_at, ease, due_at, reviews, last_result}

- ``record_id`` 是 ``NFC(word.casefold())`` 的 **sha1 前 16 位十六进制**。
  不能再用「标点折叠成下划线」当主键：``café``/``cafè``、``C++``/``c`` 这类
  不同单词会折叠成同一个 key，后加的覆盖前者并继承旧词的复习进度（静默丢词）。
  hash 方案保证不同单词不同 key；大小写 / Unicode 组合形式（NFC）仍按同一词合并。
  ``word`` 字段保留用户输入原文用于展示。
- ``added_at`` / ``due_at`` 是 ISO8601（UTC）字符串，跨端同步后前端可直接解析。
- ``ease`` 是 SM-2 的难度因子（1.3~3.0）；本轮用最简实现：
  ``again`` 降 0.2、``hard`` 降 0.05、``easy`` 升 0.1，间隔固定
  ``again +10min`` / ``hard +1d`` / ``easy +3d``。
- ``learned_today`` 按 **UTC 日界**统计（与 ``services/tracking.py`` /
  ``services/analytics.py`` 的「今天」口径一致），避免 hosted（容器默认 UTC）下
  中国用户 00:00–08:00 新增的词算不进「今天」。
- ``due_today`` 是历史命名的兼容字段，实际语义是「``due_at <= now`` 的待复习数」
  （包含所有逾期词，不限于自然日）；工具文案统一叫「待复习」。
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable, Optional

from ....core.errors import AppError

#: 数据命名空间：一个插件可以有很多 namespace，生词本固定用 words。
NAMESPACE = "words"

#: 懒播种标记：写在 ``api.state``（设备级、不上云、按账号隔离）。
SEED_STATE_NAMESPACE = "seed"

#: SM-2 难度因子默认值与边界。
DEFAULT_EASE = 2.5
MIN_EASE = 1.3
MAX_EASE = 3.0

#: 一次 review 推进的间隔（最简版，不参与 ease 公式）。
LEARNING_STEPS: dict[str, timedelta] = {
    "again": timedelta(minutes=10),
    "hard": timedelta(days=1),
    "easy": timedelta(days=3),
}
#: 一次 review 对 ease 的调整量。
EASE_STEPS: dict[str, float] = {"again": -0.2, "hard": -0.05, "easy": 0.1}

#: ``GET /words`` 单页上限（``api.data.list`` 自己最多 500，这里留出 +1 探测空间）。
MAX_PAGE_LIMIT = 200
#: ``due`` 工具最多返回多少个词（只影响返回条数，不影响统计/正确性）。
MAX_DUE_LIMIT = 50

_ASCII_LETTER_RE = re.compile(r"[a-z]")
#: 旧版 record_id 规则（小写 + 非允许字符合并成 `_` + 去首尾 `_`）。
#: 只用于**升级兼容**：hash 未命中时按它和 ``word`` 字段找回旧记录并迁移。
_LEGACY_KEY_RE = re.compile(r"[^a-z0-9_.:-]+")

#: 安装/首次访问时播种的示例词。``due_in_days``：负=已过期、0=现在到期、正=未来到期。
#: 放在数据层，懒播种入口和（外部副本的）安装钩子共用同一份数据。
SAMPLE_WORDS: tuple[dict, ...] = (
    {
        "word": "abandon",
        "meaning": "放弃；抛弃",
        "phonetic": "/əˈbændən/",
        "example": "Never abandon your dreams.",
        "due_in_days": -1,
    },
    {
        "word": "benefit",
        "meaning": "益处；受益",
        "phonetic": "/ˈbenɪfɪt/",
        "example": "Reading benefits everyone.",
        "due_in_days": 0,
    },
    {
        "word": "curious",
        "meaning": "好奇的",
        "phonetic": "/ˈkjʊəriəs/",
        "example": "I'm curious about how it works.",
        "due_in_days": 1,
    },
)


# ---------------------------------------------------------------- 时间工具


def now_utc() -> datetime:
    """当前 UTC 时间（带时区，避免 naive datetime 比较报错）。测试会 monkeypatch 它。"""
    return datetime.now(timezone.utc)


def to_iso(value: datetime) -> str:
    """datetime → 跨端友好的 ISO8601 字符串（秒级精度，UTC）。"""
    return value.astimezone(timezone.utc).isoformat(timespec="seconds")


def parse_iso(value: Any) -> Optional[datetime]:
    """ISO8601 字符串 → UTC datetime；坏数据返回 None（不让一条脏数据炸整页）。"""
    text = str(value or "").strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


# ---------------------------------------------------------------- 校验 / 归一化


def record_id_for(word: str) -> str:
    """单词 → ``record_id``：NFC + casefold 后取 sha1 前 16 位。

    - NFC：``café``（U+00E9）与 ``cafe`` + 组合重音（U+0065 U+0301）视为同一个词；
    - casefold：大小写合并（``Apple``/``apple`` 是同一个词）；
    - hash：不同单词（``café``/``cafè``、``C++``/``c``）不会因为标点折叠而碰撞。
    """
    normalized = unicodedata.normalize("NFC", str(word or "").strip()).casefold()
    return hashlib.sha1(normalized.encode("utf-8")).hexdigest()[:16]


def legacy_record_id_for(word: str) -> str:
    """**旧版** record_id 规则（升级兼容用）：小写 + 非允许字符合并成 ``_``。

    旧实现还会 ``.strip("_")``，这里保留同样规则，用于 hash 未命中时快速找回
    旧记录；找不到再按 ``word`` 字段全量扫描（见 :func:`find_legacy_record`）。
    """
    lowered = str(word or "").strip().lower()
    return _LEGACY_KEY_RE.sub("_", lowered).strip("_")[:64]


def _fold_word(value: Any) -> str:
    """跨版本比较单词用的归一化（NFC + casefold）。"""
    return unicodedata.normalize("NFC", str(value or "").strip()).casefold()


def _iter_rows(api):
    """按游标翻出全部原始行（保留 ``record_id``，供旧记录迁移查找用）。"""
    cursor: Optional[str] = None
    while True:
        rows = api.data.list(NAMESPACE, limit=200, cursor=cursor)
        if not rows:
            break
        yield from rows
        next_cursor = str(rows[-1].get("record_id") or "")
        if len(rows) < 200 or not next_cursor:
            break
        cursor = next_cursor


def find_legacy_record(api, word: str, hash_key: str) -> Optional[tuple[str, dict]]:
    """hash 未命中时找**旧版 key** 下的同名单词，返回 ``(旧 record_id, 卡片)``。

    1. 先按旧规则算 key 精确查（快路径，升级后第一次 review/add 常见）；
    2. 再按 ``payload["word"]`` 归一化后全量扫描（旧数据可能被别的实现/手工改过 key）。
    只查同名记录本身是不是 hash key；命中后由调用方迁移。
    """
    wanted = _fold_word(word)
    legacy_key = legacy_record_id_for(word)
    if legacy_key and legacy_key != hash_key:
        payload = api.data.get(NAMESPACE, legacy_key)
        if isinstance(payload, dict) and _fold_word(payload.get("word") or word) == wanted:
            return legacy_key, _hydrate(payload, word)
    for row in _iter_rows(api):
        record_id = str(row.get("record_id") or "")
        if record_id == hash_key:
            continue
        payload = row.get("payload")
        if not isinstance(payload, dict):
            continue
        if _fold_word(payload.get("word") or "") == wanted:
            return record_id, _hydrate(payload, word)
    return None


def _migrate_legacy_record(
    api, word: str, hash_key: str, legacy_key: str, card: dict
) -> dict:
    """把旧 key 的卡片写到 hash key，再删旧 key（幂等：重复调用只剩 hash 一条）。"""
    api.data.set(NAMESPACE, hash_key, card)
    try:
        api.data.delete(NAMESPACE, legacy_key)
    except AppError:
        # 删旧 key 失败（极端情况）不影响主流程；下次再访问会重试清理
        pass
    api.log.info(
        "生词本迁移旧记录：%s → %s（word=%s）", legacy_key, hash_key, word
    )
    return card


def _load_for_mutation(
    api, word: str, hash_key: str
) -> tuple[Optional[dict], Optional[str]]:
    """读一张卡，返回 ``(卡片, 待删除的旧 key)``。

    - hash key 有记录：直接用（旧 key 若同时存在留给下次 hash 命中时不再处理，
      避免每次读都全量扫描）；
    - hash 没有：按旧 key/word 字段找旧记录，命中后返回旧 key，由调用方在
      写入新卡片后删除。
    """
    payload = api.data.get(NAMESPACE, hash_key)
    if isinstance(payload, dict):
        return _hydrate(payload, word), None
    found = find_legacy_record(api, word, hash_key)
    if found is None:
        return None, None
    return found[1], found[0]


def normalize_word(word: Any) -> tuple[str, str]:
    """校验用户/模型给的单词，返回 ``(展示用词, record_id)``。

    - 展示用词保留用户输入的大小写（只去首尾空白与 NFC 组合）；
    - ``record_id`` 是 :func:`record_id_for` 的 hash；
    - 非法输入抛 ``AppError``，调用方（工具/路由）转成可读中文错误。
    """
    text = unicodedata.normalize("NFC", str(word or "").strip())
    if not text:
        raise AppError("请先给一个英文单词。", code="WORDBOOK_WORD_REQUIRED")
    if len(text) > 64:
        raise AppError(
            "单词太长（最多 64 个字符），生词本只收单个词或很短的短语。",
            code="WORDBOOK_WORD_INVALID",
        )
    if not _ASCII_LETTER_RE.search(text.casefold()):
        raise AppError(
            f"「{text}」里没有英文字母，生词本只收英文单词。",
            code="WORDBOOK_WORD_INVALID",
        )
    return text, record_id_for(text)


def _clean_meaning(meaning: Any) -> str:
    text = str(meaning or "").strip()
    if not text:
        raise AppError("请给这个单词一个中文释义。", code="WORDBOOK_MEANING_REQUIRED")
    if len(text) > 2000:
        raise AppError("释义太长（最多 2000 个字符）。", code="WORDBOOK_MEANING_INVALID")
    return text


def _clamp_limit(value: Any, *, default: int, maximum: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(1, min(number, maximum))


# ---------------------------------------------------------------- 卡片读写


def build_card(
    word: str,
    meaning: str,
    *,
    phonetic: str = "",
    example: str = "",
    now: Optional[datetime] = None,
    due_at: Optional[datetime] = None,
) -> dict:
    """构造一张新词卡（默认「现在就到期待复习」，加完可以马上背）。

    公开成函数是给测试/迁移脚本复用的：批量造卡时不必走 ``add_word``
    的一条一条写库。
    """
    stamp = to_iso(now or now_utc())
    card = {
        "word": word,
        "meaning": meaning,
        "added_at": stamp,
        "ease": DEFAULT_EASE,
        "due_at": to_iso(due_at or (now or now_utc())),
        "reviews": 0,
        "last_result": "",
    }
    if phonetic:
        card["phonetic"] = phonetic
    if example:
        card["example"] = example
    return card


def _hydrate(payload: dict, fallback_word: str) -> dict:
    """补齐老数据缺失的字段（跨版本升级 / 别的路径写进来的卡片）。"""
    card = dict(payload)
    card.setdefault("word", fallback_word)
    stamp = to_iso(now_utc())
    card.setdefault("added_at", stamp)
    card.setdefault("ease", DEFAULT_EASE)
    card.setdefault("due_at", stamp)
    card.setdefault("reviews", 0)
    card.setdefault("last_result", "")
    return card


def add_word(
    api,
    word: Any,
    meaning: Any,
    *,
    phonetic: Any = "",
    example: Any = "",
) -> tuple[dict, bool]:
    """新增或覆盖一个单词，返回 ``(卡片, 是否覆盖了旧词)``。

    覆盖时**保留复习进度**（``added_at/ease/due_at/reviews/last_result``），
    只更新释义与用户新填的音标/例句——否则改个释义就把背词记录清零了。

    升级兼容：hash key 未命中时会先找**旧版 record_id** 下的同名单词，把它当作
    已存在的卡片（保留复习进度），写回 hash key 后删旧 key。
    """
    display, key = normalize_word(word)
    clean_meaning = _clean_meaning(meaning)
    existing, legacy_key = _load_for_mutation(api, display, key)
    existed = isinstance(existing, dict)
    card = (
        _hydrate(existing, display)
        if existed
        else build_card(display, clean_meaning)
    )

    card["word"] = display
    card["meaning"] = clean_meaning
    phonetic_text = str(phonetic or "").strip()
    if phonetic_text:
        card["phonetic"] = phonetic_text[:200]
    example_text = str(example or "").strip()
    if example_text:
        card["example"] = example_text[:1000]

    if legacy_key:
        _migrate_legacy_record(api, display, key, legacy_key, card)
    else:
        api.data.set(NAMESPACE, key, card)
    return card, existed


def all_words(api) -> list[dict]:
    """翻页取回**全部**词卡。

    生词本「超过 500 词」是正常量级（四六级/GRE），不能像早期实现那样截断：
    截断会让第 501 个词永远不进复习队列、统计少报，而 ``GET /words`` 又能看到它。
    这里按 ``record_id`` 游标一直翻到空页为止；存储层还有 64KB/条、50MB/插件
    的配额兜底。
    """
    words: list[dict] = []
    cursor: Optional[str] = None
    while True:
        rows = api.data.list(NAMESPACE, limit=200, cursor=cursor)
        if not rows:
            break
        for row in rows:
            payload = row.get("payload")
            if not isinstance(payload, dict):
                continue
            fallback = str(payload.get("word") or row.get("record_id") or "")
            words.append(_hydrate(payload, fallback))
        next_cursor = str(rows[-1].get("record_id") or "")
        if len(rows) < 200 or not next_cursor:
            break
        cursor = next_cursor
    return words


def page_words(
    api, *, limit: Any = 20, cursor: Any = None
) -> tuple[list[dict], Optional[str]]:
    """``GET /words`` 的分页实现：返回 ``(词卡列表, 下一页游标)``。

    游标就是上一页最后一条的 ``record_id``（与 ``api.data.list`` 的契约一致）。
    多取一条判断「还有没有下一页」，不额外 count（data 层没有 count 接口）。
    ``record_id`` 现在是 hash，所以列表按 hash 升序，**不是字母序**。
    """
    safe_limit = _clamp_limit(limit, default=20, maximum=MAX_PAGE_LIMIT)
    rows = api.data.list(
        NAMESPACE,
        limit=safe_limit + 1,
        cursor=str(cursor or "").strip() or None,
    )
    has_more = len(rows) > safe_limit
    rows = rows[:safe_limit]
    words = [
        _hydrate(row["payload"], str(row.get("record_id") or ""))
        for row in rows
        if isinstance(row.get("payload"), dict)
    ]
    next_cursor = str(rows[-1].get("record_id")) if has_more and rows else None
    return words, next_cursor


def get_word(api, word: Any) -> Optional[dict]:
    """按单词查卡片；没有返回 None（非法单词仍抛 AppError）。

    升级兼容：hash 未命中时找旧 key 同名记录并**迁移**回 hash key（幂等）。
    """
    display, key = normalize_word(word)
    payload = api.data.get(NAMESPACE, key)
    if isinstance(payload, dict):
        return _hydrate(payload, str(payload.get("word") or display))
    found = find_legacy_record(api, display, key)
    if found is None:
        return None
    legacy_key, card = found
    return _migrate_legacy_record(api, display, key, legacy_key, card)


def due_words(api, *, limit: Any = 10) -> list[dict]:
    """按 ``due_at`` 从早到晚返回已到期的词（最简复习队列）。"""
    safe_limit = _clamp_limit(limit, default=10, maximum=MAX_DUE_LIMIT)
    now = now_utc()
    pending: list[tuple[datetime, dict]] = []
    for card in all_words(api):
        due_at = parse_iso(card.get("due_at"))
        if due_at is None:
            due_at = now  # 缺/坏 due_at 的老数据当成立即到期，不让它永远沉底
        if due_at <= now:
            pending.append((due_at, card))
    pending.sort(key=lambda item: item[0])
    return [card for _due_at, card in pending[:safe_limit]]


def review_word(api, word: Any, rating: Any) -> dict:
    """记录一次复习，更新 ``reviews / last_result / ease / due_at``。

    ``rating`` 只接受 ``again`` / ``hard`` / ``easy``（大小写、首尾空白会归一化）。
    """
    display, key = normalize_word(word)
    clean_rating = str(rating or "").strip().lower()
    if clean_rating not in LEARNING_STEPS:
        raise AppError(
            "rating 只能是 again（忘了）/ hard（勉强）/ easy（轻松）之一。",
            code="WORDBOOK_RATING_INVALID",
        )

    payload, legacy_key = _load_for_mutation(api, display, key)
    if not isinstance(payload, dict):
        raise AppError(
            f"生词本里没有「{display}」，先用 english_wordbook_add 把它加进来。",
            code="WORDBOOK_WORD_MISSING",
        )

    card = _hydrate(payload, display)
    now = now_utc()
    try:
        reviews = int(card.get("reviews") or 0)
    except (TypeError, ValueError):
        reviews = 0
    card["reviews"] = reviews + 1
    card["last_result"] = clean_rating
    try:
        current_ease = float(card.get("ease") or DEFAULT_EASE)
    except (TypeError, ValueError):
        current_ease = DEFAULT_EASE
    card["ease"] = round(
        min(MAX_EASE, max(MIN_EASE, current_ease + EASE_STEPS[clean_rating])), 2
    )
    card["due_at"] = to_iso(now + LEARNING_STEPS[clean_rating])

    if legacy_key:
        _migrate_legacy_record(api, display, key, legacy_key, card)
    else:
        api.data.set(NAMESPACE, key, card)
    return card


def stats_data(api) -> dict:
    """生词本统计：``{total, due_today, learned_today}``。

    - ``total``：词条总数（全量扫描，不受 500 条限制）；
    - ``due_today``：``due_at <= now`` 的待复习数（历史命名，**含所有逾期**，
      不限自然日；工具/文档统一叫「待复习」）；
    - ``learned_today``：``added_at`` 落在 **UTC 当天**的词数（与 tracking /
      analytics 的日界一致；坏 ``added_at`` 不计入，不抛异常）。
    """
    now = now_utc()
    today = now.astimezone(timezone.utc).date()
    total = 0
    due_today = 0
    learned_today = 0
    for card in all_words(api):
        total += 1
        due_at = parse_iso(card.get("due_at"))
        # 与 due_words 同口径：坏/缺失 due_at 当“立即到期”，否则两处统计会打架
        if due_at is None or due_at <= now:
            due_today += 1
        added_at = parse_iso(card.get("added_at"))
        if added_at is not None and added_at.astimezone(timezone.utc).date() == today:
            learned_today += 1
    return {"total": total, "due_today": due_today, "learned_today": learned_today}


# ---------------------------------------------------------------- 懒播种


def _sample_card(sample: dict, *, now: datetime) -> tuple[str, str, dict]:
    """一条示例词 → ``(display, record_id, 卡片)``。"""
    display, key = normalize_word(sample.get("word"))
    try:
        due_offset_days = int(sample.get("due_in_days") or 0)
    except (TypeError, ValueError):
        due_offset_days = 0
    card = build_card(
        display,
        str(sample.get("meaning") or "（示例词，可在生词本里改释义）"),
        phonetic=str(sample.get("phonetic") or "")[:200],
        example=str(sample.get("example") or "")[:1000],
        now=now,
        due_at=now + timedelta(days=due_offset_days),
    )
    return display, key, card


def _seed_sample_words(api, *, only_missing: bool = False) -> int:
    """写入 :data:`SAMPLE_WORDS`，返回本次实际新增条数。

    ``only_missing=True`` 用于**失败重试**：已经写成功的示例词不覆盖（用户可能
    已经改过释义），只补缺的那几条。
    """
    now = now_utc()
    added = 0
    for sample in SAMPLE_WORDS:
        _display, key, card = _sample_card(sample, now=now)
        if only_missing and api.data.get(NAMESPACE, key) is not None:
            continue
        api.data.set(NAMESPACE, key, card)
        added += 1
    return added


def ensure_seeded(api) -> int:
    """首次访问真实入口时的**懒播种**（幂等、可断点续播），返回本次新增条数。

    为什么不放在 ``on_install``：内置插件由 registry 直接 ``register(api)`` 加载，
    **不会**走安装生命周期，``on_install`` 在生产里永远不会执行（内置也不能卸载）。
    所以示例词改在真实入口（``english_wordbook_due`` / ``stats`` / ``GET /words``
    / ``GET /stats`` / 外部副本的 install 钩子）首次访问时补：

    1. 已登录（``api.state`` 可读）且 ``api.state["seed"]`` 已 ``done`` → 跳过；
    2. 词本非空且**不是播种中失败** → 只写标记（``seeded=0``），不塞示例词；
    3. 词本为空 / 上次播种中断（标记 ``seeding=True``）→ 先写 ``seeding`` 标记，
       再逐词补播，**全部成功后**才写 ``done``。

    标记放 ``api.state``（用户级、设备级、不上云）：换账号各自独立；用户清空
    生词本后也不会被再次塞示例词；中途失败（磁盘满/权限/异常）下次访问会按
    ``seeding`` 标记重试补齐，不会因为「已有部分示例词」被误判成 ``existing_words``
    而永久半套数据。
    """
    marker = api.state.get(SEED_STATE_NAMESPACE)
    if isinstance(marker, dict) and marker.get("done"):
        return 0

    retrying = isinstance(marker, dict) and bool(marker.get("seeding"))
    existing = all_words(api)
    if existing and not retrying:
        api.state.set(
            SEED_STATE_NAMESPACE,
            {
                "done": True,
                "seeded": 0,
                "reason": "existing_words",
                "marked_at": to_iso(now_utc()),
            },
        )
        return 0

    # 先落「播种中」标记：中途失败时下一次访问能识别并重试补齐
    api.state.set(
        SEED_STATE_NAMESPACE,
        {
            "done": False,
            "seeding": True,
            "started_at": to_iso(now_utc()),
        },
    )
    added = _seed_sample_words(api, only_missing=retrying or bool(existing))
    api.state.set(
        SEED_STATE_NAMESPACE,
        {
            "done": True,
            "seeded": len(SAMPLE_WORDS),
            "reason": "retry_seeding" if retrying else "empty_wordbook",
            "marked_at": to_iso(now_utc()),
        },
    )
    if added:
        api.log.info(
            "生词本首次访问：%s %d 个示例词",
            "补齐" if retrying else "已播种",
            added,
        )
    return added


def ensure_seeded_safely(api) -> int:
    """入口用的懒播种包装：未登录 / 任何异常都**不打断读路径**。

    未登录时 ``api.state`` 抛 401（``PLUGIN_DATA_NOT_LOGGED_IN``），这里吞掉；
    工具/路由随后由 ``api.data`` 给出「请先登录」的可读错误。
    """
    try:
        return ensure_seeded(api)
    except AppError:
        return 0
    except Exception as exc:  # noqa: BLE001 - 播种失败不能影响主功能
        try:
            api.log.warning("生词本懒播种失败：%s", exc)
        except Exception:  # noqa: BLE001 - 记日志失败也不能上抛
            pass
        return 0
