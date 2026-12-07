"""英语生词本的数据层：``api.data`` 读写 + 最简间隔重复（SRS）+ 每日学习闭环。

为什么把数据逻辑从 ``register()`` 里拆出来
------------------------------------------
``register()`` 只做注册。**它不能碰 ``api.data`` / ``api.state``**：插件在启动预加载 /
未登录时就会注册，``api.data`` 会抛 401（``PLUGIN_DATA_NOT_LOGGED_IN``），整包会加载
失败。所以工具、路由、生命周期钩子都调本模块的函数，由调用方决定「未登录时怎么降级」。

数据形态（``namespace="words"``）
---------------------------------
::

    {
      word, meaning, phonetic?, example?,
      added_at, ease, due_at, reviews, last_result,
      first_review_at?, last_review_at?, easy_streak?, introduced_at?,
    }

- ``record_id`` 是 ``NFC(word.casefold())`` 的 **sha1 前 16 位十六进制**。
  不同单词不会因为标点折叠而合并（``café``/``cafè``、``C++``/``c`` 各占一条）；
  大小写 / Unicode 组合形式（NFC）仍按同一个词合并。
- ``added_at`` / ``due_at`` / ``first_review_at`` / ``last_review_at`` /
  ``introduced_at`` 是 ISO8601（UTC）字符串；老数据缺字段时按「未知」处理
  （``_hydrate`` 补齐），统计/会话不会炸。
- ``ease`` 是 SM-2 的难度因子（1.3~3.0），**当前只记录、不参与间隔计算**（最简
  SRS：``again +10min`` / ``hard +1d`` / ``easy +3d`` 固定间隔），完整 SM-2 留待后续。
- ``easy_streak``：连续 ``easy`` 次数；非 easy 评分清零。它和 ``reviews`` 一起决定
  「已掌握」（见 :data:`MASTERED_MIN_REVIEWS` / :data:`MASTERED_MIN_EASY_STREAK`）。
- ``first_review_at`` 只在第一次复习（``reviews 0 → 1``）写；``last_review_at`` 每次
  复习都写；``introduced_at`` 是**复习会话第一次把词介绍给用户**的时间（每天第一次
  介绍时刷新），它是「今日新学」与「每日新词额度」的**单一事实来源**。
- 所有「今天」口径都按 **UTC 日界**（与 ``services/tracking.py`` /
  ``services/analytics.py`` 一致），即中国时间早上 08:00 换日；这一点在文档里显式
  声明（它是已知边界，不是 bug，但会影响「今日」的直觉）。

每日学习闭环（三种状态 + 一个目标）
-----------------------------------
:func:`card_status` 给每张卡分四种状态（**互斥**，按优先级判断）：

1. ``mastered``：``reviews >= 5`` 且 ``easy_streak >= 2``（已掌握 → **毕业**：
   不再进复习队列）。想再学用 :func:`reopen_word` / ``english_wordbook_reopen``
   显式重新排入复习（``easy_streak`` 清零、``due_at = now``）。
2. ``new``：``reviews == 0``（加进生词本但还没学过；受「每日新词上限」约束）；
3. ``due``：``reviews > 0`` 且 ``due_at <= now``（学过、到期该复习）；
4. ``scheduled``：其余（学过、还没到期；只在 ``status=all`` 的词表里出现）。

``stats_data`` 返回:

- ``total`` / ``due_today`` / ``mastered_today`` / ``learned_today`` / ``reviewed_today``；
- ``new_today``：今天「新学」的词数 = ``introduced_at`` 在 UTC 今天 ∪ ``first_review_at``
  在 UTC 今天（被会话介绍过或今天第一次复习都算，同一张卡只算一次）；
- ``new_introduced_today`` / ``new_reviewed_today``：上面两项的细分；
- ``new_pending``：``reviews == 0`` 的新词总数（含已介绍未复习）；
- ``new_remaining``：``max(0, new_limit - new_today)``——**与复习会话配额同一套账**，
  介绍过的词即使还没 review 也计入，不会再出现「stats 说还能学、session 说额度用完」；
- ``goal`` / ``new_limit``：每日目标 / 每日新词上限（``api.state``，**设备级、不上云**，
  可用 ``english_wordbook_goal`` 调整；语义是「本设备」，见文档 §3.4 / §11）。

复习会话（``namespace="session"``，``record_id="active"``）
----------------------------------------------------------
``session_next`` 返回「下一个该学的词」：**due 优先，其次 new**；把取过的
``record_id`` 记在会话里，同一轮不会重复取同一个词。**「一轮」有明确生命周期**：

- **跨 UTC 日自动清空 ``asked``**（并写回），第二天到期词不会被「上一轮」挡住；
- 一轮取完（所有可学词都进过 ``asked``）时返回 ``done``，并在工具文案里提示用
  ``reset`` 开始新一轮（页面「开始背单词」按钮本身就带 ``reset``）；本轮跳过/没评分
  的词由 ``skipped_pending`` 计数，不会永久藏起（reset 后会重新排队）；
- 单轮最多取 ``SESSION_ASKED_LIMIT`` 个词，取满后返回「本轮已满，reset 再来」，
  **不做截断式去重**（>200 词也不会重复返回同一个词）；
- ``review`` 之后词的状态变化（变成 scheduled / mastered）让下一次会话自然推进。

每日配额放 ``api.state``（设备级），会话状态放 ``api.data``（跨端可继续）；会话每次
都用「今天的 UTC 日 + 卡片当前 introduced_at/first_review_at/reviews」重算配额，
不依赖某台设备的写入顺序（不引入跨端时序耦合）。
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from src.core.errors import AppError

#: 数据命名空间：一个插件可以有很多 namespace，生词本固定用 words。
NAMESPACE = "words"
#: 复习会话状态（api.data）：避免同一轮重复取同一个词。
SESSION_NAMESPACE = "session"
SESSION_RECORD_ID = "active"
#: 插件元数据（api.data）：目前只放「懒播种完成」标记；随账号/词本一起同步。
META_NAMESPACE = "meta"
SEED_RECORD_ID = "seed"
#: 每日目标 / 每日新词上限（api.state，设备级、可调、不上云）。
DAILY_STATE_NAMESPACE = "daily"

#: SM-2 难度因子默认值与边界（当前只记录，不参与间隔）。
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

#: 「已掌握」判定：复习次数 + 连续 easy 次数（连续 easy 用 ``easy_streak`` 记录）。
MASTERED_MIN_REVIEWS = 5
MASTERED_MIN_EASY_STREAK = 2

#: 卡片状态（互斥）。
STATUS_NEW = "new"
STATUS_DUE = "due"
STATUS_MASTERED = "mastered"
STATUS_SCHEDULED = "scheduled"
#: ``GET /words?status=`` 允许的过滤值（``all`` 不过滤）。
VALID_FILTER_STATUSES: tuple[str, ...] = ("all", STATUS_DUE, STATUS_NEW, STATUS_MASTERED)

#: 每日目标 / 每日新词上限的默认值与边界（存 api.state，设备级可调）。
DEFAULT_DAILY_GOAL = 10
MIN_DAILY_GOAL = 1
MAX_DAILY_GOAL = 100
DEFAULT_DAILY_NEW_LIMIT = 5
MIN_DAILY_NEW_LIMIT = 0
MAX_DAILY_NEW_LIMIT = 50

#: ``GET /words`` 单页上限（``api.data.list`` 自己最多 500，这里留出 +1 探测空间）。
MAX_PAGE_LIMIT = 200
#: ``due`` 工具最多返回多少个词（只影响返回条数，不影响统计/正确性）。
MAX_DUE_LIMIT = 50
#: ``list`` 工具单次最多列多少个词。
MAX_LIST_LIMIT = 100
#: 单轮复习会话最多记多少个「已取过」的词。取满即结束本轮（reset 再来），
#: **不做截断**，避免大词本里同一轮重复返回同一个词。
SESSION_ASKED_LIMIT = 2000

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


def _utc_date(value: Any):
    """ISO 时间戳 → UTC 日期；坏数据返回 None。"""
    parsed = parse_iso(value)
    return parsed.date() if parsed is not None else None


# ---------------------------------------------------------------- 校验 / 归一化


def _as_int(value: Any) -> int:
    """坏数据防御：``reviews`` / ``easy_streak`` 被写成 "abc" 时当 0，不抛异常。"""
    try:
        if isinstance(value, bool):
            return int(value)
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _clamp_int(value: Any, *, default: int, minimum: int, maximum: int) -> int:
    """把状态文件里的脏值夹到合法区间；读配置时永远不抛异常。"""
    if value is None or value == "":
        return default
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(number, maximum))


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
    """按游标翻出全部原始行（保留 ``record_id``，供旧记录迁移/清理查找用）。"""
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
    """把旧 key 的卡片写到 hash key，再删旧 key（幂等：重复调用只剩 hash 一条）。

    删旧 key 失败**不能裸抛**（P2-1）：记 warning，下一次 ``_load_for_mutation``
    的 hash 命中快路径会再尝试清理。
    """
    api.data.set(NAMESPACE, hash_key, card)
    try:
        api.data.delete(NAMESPACE, legacy_key)
    except Exception as exc:  # noqa: BLE001 - 迁移清理失败不影响主流程
        try:
            api.log.warning(
                "生词本迁移旧记录后删除旧 key 失败（%s）：%s", legacy_key, exc
            )
        except Exception:  # noqa: BLE001 - 记日志失败也不能上抛
            pass
    else:
        api.log.info(
            "生词本迁移旧记录：%s → %s（word=%s）", legacy_key, hash_key, word
        )
    return card


def _drop_legacy_duplicate(api, word: str, hash_key: str) -> bool:
    """hash 命中时顺手清理**同词旧 key 记录**（O(1) 精确查），返回是否清理了。

    P2-1：跨版本设备混跑 / 同步回放可能让同一词同时存在 hash 记录和旧 key 记录；
    只靠「hash 未命中」触发迁移不够——hash 记录已经存在时旧记录会永远留着，
    造成统计双计、列表两条、remove 删不干净。
    """
    legacy_key = legacy_record_id_for(word)
    if not legacy_key or legacy_key == hash_key:
        return False
    payload = api.data.get(NAMESPACE, legacy_key)
    if not isinstance(payload, dict):
        return False
    if _fold_word(payload.get("word") or word) != _fold_word(word):
        return False
    try:
        api.data.delete(NAMESPACE, legacy_key)
    except Exception as exc:  # noqa: BLE001 - 清理失败不影响主流程
        try:
            api.log.warning("生词本清理重复旧记录失败（%s）：%s", legacy_key, exc)
        except Exception:  # noqa: BLE001
            pass
        return False
    try:
        api.log.info(
            "生词本清理重复旧记录：%s（word=%s 已有 hash 记录）", legacy_key, word
        )
    except Exception:  # noqa: BLE001
        pass
    return True


def _load_for_mutation(
    api, word: str, hash_key: str
) -> tuple[Optional[dict], Optional[str]]:
    """读一张卡，返回 ``(卡片, 待删除的旧 key)``。

    - hash key 有记录：直接用，并**顺手清理同词旧 key 记录**（P2-1，避免双卡）；
    - hash 没有：按旧 key/word 字段找旧记录，命中后返回旧 key，由调用方在
      写入新卡片后删除。
    """
    payload = api.data.get(NAMESPACE, hash_key)
    if isinstance(payload, dict):
        _drop_legacy_duplicate(api, word, hash_key)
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


def _positive_limit(value: Any, *, default: int, maximum: int, label: str = "limit") -> int:
    """校验分页/列出条数：必须是正整数，超过上限夹到上限。

    负数 / 0 / 非数字给可读 ``AppError``（P3-7），不再静默变成 1 条。
    """
    if value is None or value == "":
        return default
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise AppError(
            f"{label} 必须是正整数（当前 {value!r}）。", code="WORDBOOK_LIMIT_INVALID"
        )
    if number <= 0:
        raise AppError(
            f"{label} 必须是正整数（当前 {number}）。", code="WORDBOOK_LIMIT_INVALID"
        )
    return min(number, maximum)


def normalize_status(value: Any) -> str:
    """``GET /words?status=`` 归一化：``all`` / ``due`` / ``new`` / ``mastered``。

    非法值抛 ``AppError``（工具/路由转成可读中文错误），不静默当成 all。
    """
    text = str(value or "").strip().lower() or "all"
    if text not in VALID_FILTER_STATUSES:
        raise AppError(
            "status 只能是 all / due / new / mastered 之一。",
            code="WORDBOOK_STATUS_INVALID",
        )
    return text


# ---------------------------------------------------------------- 状态分类


def card_status(card: dict, *, now: Optional[datetime] = None) -> str:
    """一张卡片的学习状态：``mastered`` / ``new`` / ``due`` / ``scheduled``（互斥）。

    优先级：已掌握 > 新词 > 待复习 > 已排期。``mastered`` 是**毕业态**：不再自动
    进复习队列；想再学请显式调用 :func:`reopen_word`（``easy_streak`` 清零、
    ``due_at = now``，重新变为 ``due``）。
    """
    if not isinstance(card, dict):
        return STATUS_NEW
    reviews = _as_int(card.get("reviews"))
    if (
        reviews >= MASTERED_MIN_REVIEWS
        and _as_int(card.get("easy_streak")) >= MASTERED_MIN_EASY_STREAK
    ):
        return STATUS_MASTERED
    if reviews == 0:
        return STATUS_NEW
    stamp = now or now_utc()
    due_at = parse_iso(card.get("due_at"))
    # 与 due_words 同口径：坏 / 缺失 due_at 当“立即到期”，不让它永远沉底
    if due_at is None or due_at <= stamp:
        return STATUS_DUE
    return STATUS_SCHEDULED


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
        "easy_streak": 0,
        "first_review_at": "",
        "last_review_at": "",
        "introduced_at": "",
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
    # 新增字段：老数据没有就按「未知」处理（空串/0），不算今天的新学、不算已掌握
    card.setdefault("easy_streak", 0)
    card.setdefault("first_review_at", "")
    card.setdefault("last_review_at", "")
    card.setdefault("introduced_at", "")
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

    覆盖时**保留复习进度**（``added_at/ease/due_at/reviews/last_result/
    easy_streak/first_review_at/last_review_at/introduced_at``），只更新释义与
    用户新填的音标/例句——否则改个释义就把背词记录清零了。

    升级兼容：hash key 未命中时会先找**旧版 record_id** 下的同名单词，把它当作
    已存在的卡片（保留复习进度），写回 hash key 后删旧 key；hash 已存在时顺手清理
    同词旧 key 记录（P2-1，避免双记录）。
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


def _dedupe_rows(rows: list[dict]) -> list[dict]:
    """同词多条记录（hash + 旧 key）去重：优先保留 hash 记录。

    P2-1 的最后一道防线：即使同步/迁移异常留下双记录，读路径（列表/统计/复习队列）
    也按 ``NFC(word).casefold()`` 只算一条，不会再出现「删了还在」「幽灵新词」。
    """

    def _key(row: dict) -> str:
        word = str(row["card"].get("word") or "").strip()
        return _fold_word(word) if word else row["record_id"]

    deduped: dict[str, dict] = {}
    order: list[str] = []
    for row in rows:
        key = _key(row)
        if key not in deduped:
            deduped[key] = row
            order.append(key)
            continue
        word = str(row["card"].get("word") or "").strip()
        hash_id = record_id_for(word) if word else ""
        existing = deduped[key]
        if hash_id and row["record_id"] == hash_id and existing["record_id"] != hash_id:
            deduped[key] = row
    return [deduped[key] for key in order]


def all_rows(api) -> list[dict]:
    """翻页取回**全部**词卡，返回 ``[{"record_id": str, "card": dict}, ...]``。

    生词本「超过 500 词」是正常量级（四六级/GRE），不能像早期实现那样截断：
    截断会让第 501 个词永远不进复习队列、统计少报，而 ``GET /words`` 又能看到它。
    这里按 ``record_id`` 游标一直翻到空页为止；存储层还有 64KB/条、50MB/插件
    的配额兜底。顺序是 ``record_id`` 升序（与 ``api.data.list`` 一致）。

    保留 ``record_id`` 是为了让「按状态过滤 + 游标分页」「复习会话去重」能用同一份
    全量快照，不额外查库；返回前按单词去重（P2-1：hash + 旧 key 双记录只留 hash）。
    """
    rows_out: list[dict] = []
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
            rows_out.append(
                {
                    "record_id": str(row.get("record_id") or ""),
                    "card": _hydrate(payload, fallback),
                }
            )
        next_cursor = str(rows[-1].get("record_id") or "")
        if len(rows) < 200 or not next_cursor:
            break
        cursor = next_cursor
    return _dedupe_rows(rows_out)


def all_words(api) -> list[dict]:
    """翻页取回**全部**词卡（只保留卡片本身，已按词去重）。"""
    return [row["card"] for row in all_rows(api)]


def page_words(
    api, *, limit: Any = 20, cursor: Any = None, status: Any = "all"
) -> tuple[list[dict], Optional[str]]:
    """``GET /words`` 的分页实现：返回 ``(词卡列表, 下一页游标)``。

    - ``status`` 见 :func:`normalize_status`；过滤后仍按 ``record_id`` 升序，
      游标就是上一页最后一条的 ``record_id``，翻页不重复不遗漏；
    - 多取一条判断「还有没有下一页」，不额外 count（data 层没有 count 接口）；
    - ``record_id`` 现在是 hash，所以列表按 hash 升序，**不是字母序**（需要字典序
      用 ``list_words`` 工具，它会按单词排序）。
    """
    safe_limit = _positive_limit(limit, default=20, maximum=MAX_PAGE_LIMIT)
    clean_status = normalize_status(status)
    cursor_text = str(cursor or "").strip()
    matched: list[dict] = []
    for row in all_rows(api):
        record_id = row["record_id"]
        if cursor_text and record_id <= cursor_text:
            continue
        if clean_status == "all" or card_status(row["card"]) == clean_status:
            matched.append(row)
    has_more = len(matched) > safe_limit
    page = matched[:safe_limit]
    next_cursor = page[-1]["record_id"] if has_more and page else None
    return [row["card"] for row in page], next_cursor


def count_words(api, *, status: Any = "all") -> int:
    """按状态统计词数（与 :func:`page_words` 同一套过滤口径，已去重）。"""
    clean_status = normalize_status(status)
    if clean_status == "all":
        return len(all_words(api))
    return sum(1 for card in all_words(api) if card_status(card) == clean_status)


def get_word(api, word: Any) -> Optional[dict]:
    """按单词查卡片；没有返回 None（非法单词仍抛 AppError）。

    升级兼容：hash 未命中时找旧 key 同名记录并**迁移**回 hash key（幂等）；
    hash 命中时顺手清理同词旧 key 记录（P2-1）。
    """
    display, key = normalize_word(word)
    payload, legacy_key = _load_for_mutation(api, display, key)
    if not isinstance(payload, dict):
        return None
    if legacy_key:
        return _migrate_legacy_record(api, display, key, legacy_key, payload)
    return payload


def due_words(api, *, limit: Any = 10) -> list[dict]:
    """按 ``due_at`` 从早到晚返回**该复习**的词（状态 ``due``：学过且到期）。

    从未学过的新词（``reviews == 0``）不算「待复习」——它们由复习会话按每日
    新词上限介绍；已掌握（毕业）的词也不在复习队列里，想再学用 ``reopen``。
    """
    safe_limit = _positive_limit(limit, default=10, maximum=MAX_DUE_LIMIT)
    now = now_utc()
    pending: list[tuple[datetime, str, dict]] = []
    for row in all_rows(api):
        card = row["card"]
        if card_status(card, now=now) != STATUS_DUE:
            continue
        due_at = parse_iso(card.get("due_at")) or now
        pending.append((due_at, row["record_id"], card))
    pending.sort(key=lambda item: (item[0], item[1]))
    return [card for _due_at, _record_id, card in pending[:safe_limit]]


def list_words(
    api, *, prefix: Any = "", limit: Any = 20, status: Any = "all"
) -> tuple[list[dict], int]:
    """按前缀（大小写不敏感）列词，按单词字典序排序，返回 ``(当页词卡, 匹配总数)``。

    与 ``page_words`` 的区别：这个给工具用（人类阅读顺序 + 前缀筛选），
    分页游标式接口给 ``GET /words``。
    """
    safe_limit = _positive_limit(limit, default=20, maximum=MAX_LIST_LIMIT)
    clean_status = normalize_status(status)
    wanted = _fold_word(prefix)
    matched = [
        card
        for card in all_words(api)
        if (clean_status == "all" or card_status(card) == clean_status)
        and (not wanted or _fold_word(card.get("word")).startswith(wanted))
    ]
    matched.sort(key=lambda card: (_fold_word(card.get("word")), str(card.get("word") or "")))
    total = len(matched)
    return matched[:safe_limit], total


def review_word(api, word: Any, rating: Any) -> dict:
    """记录一次复习，更新 ``reviews / last_result / ease / due_at`` 与复习时间戳。

    ``rating`` 只接受 ``again`` / ``hard`` / ``easy``（大小写、首尾空白会归一化）。

    - ``first_review_at`` 只在**第一次**复习（``reviews 0 → 1``）时写入，用于统计
      「今天新学」；
    - ``last_review_at`` 每次复习都更新，用于统计「今天完成」；
    - ``easy_streak`` 记录连续 easy 次数，非 easy 清零；配合 ``reviews`` 判定
      「已掌握」（见 :func:`card_status`）。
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
    reviews = _as_int(card.get("reviews"))
    card["reviews"] = reviews + 1
    card["last_result"] = clean_rating
    stamp = to_iso(now)
    if reviews == 0:
        card["first_review_at"] = stamp
    card["last_review_at"] = stamp
    try:
        current_ease = float(card.get("ease") or DEFAULT_EASE)
    except (TypeError, ValueError):
        current_ease = DEFAULT_EASE
    card["ease"] = round(
        min(MAX_EASE, max(MIN_EASE, current_ease + EASE_STEPS[clean_rating])), 2
    )
    streak = _as_int(card.get("easy_streak"))
    card["easy_streak"] = streak + 1 if clean_rating == "easy" else 0
    card["due_at"] = to_iso(now + LEARNING_STEPS[clean_rating])

    if legacy_key:
        _migrate_legacy_record(api, display, key, legacy_key, card)
    else:
        api.data.set(NAMESPACE, key, card)
    return card


def reopen_word(api, word: Any) -> dict:
    """把一个**已掌握（毕业）**的词重新排入复习队列（P1-3 的显式入口）。

    - 只对 ``mastered`` 状态生效；其它状态提示「无需重学」；
    - ``easy_streak`` 清零、``due_at = now``（立即到期）、``last_result = "reopen"``；
    - ``reviews`` 保留（保留历史次数），重新积累连续 easy 后会再次进入已掌握。
    """
    display, key = normalize_word(word)
    payload, legacy_key = _load_for_mutation(api, display, key)
    if not isinstance(payload, dict):
        raise AppError(
            f"生词本里没有「{display}」，无法重新学习。",
            code="WORDBOOK_WORD_MISSING",
        )
    card = _hydrate(payload, display)
    status = card_status(card)
    if status != STATUS_MASTERED:
        raise AppError(
            f"「{display}」当前不是「已掌握」（状态：{status}），不需要重学。",
            code="WORDBOOK_NOT_MASTERED",
        )
    card["easy_streak"] = 0
    card["last_result"] = "reopen"
    card["due_at"] = to_iso(now_utc())
    if legacy_key:
        _migrate_legacy_record(api, display, key, legacy_key, card)
    else:
        api.data.set(NAMESPACE, key, card)
    return card


def remove_word(api, word: Any) -> dict:
    """从生词本删除一个词（含复习进度与所有旧 key 副本），返回被删的卡片。

    P2-1：remove 不能只删 hash——同词旧 key 记录（跨版本/同步回放残留）也要删，
    否则用户看到「已移除」但词还在列表/统计里。这里删 hash key、精确旧 key，
    并全量扫描同词记录兜底。
    """
    display, key = normalize_word(word)
    payload, legacy_key = _load_for_mutation(api, display, key)
    if not isinstance(payload, dict):
        raise AppError(
            f"生词本里没有「{display}」，无法删除。",
            code="WORDBOOK_WORD_MISSING",
        )
    card = _hydrate(payload, display)
    wanted = _fold_word(display)
    keys = {key}
    if legacy_key:
        keys.add(legacy_key)
    for row in _iter_rows(api):
        record_id = str(row.get("record_id") or "")
        row_payload = row.get("payload")
        if isinstance(row_payload, dict) and _fold_word(
            row_payload.get("word") or ""
        ) == wanted:
            keys.add(record_id)
    for record_id in keys:
        try:
            api.data.delete(NAMESPACE, record_id)
        except Exception as exc:  # noqa: BLE001 - 单个 key 删除失败尽量删完其它的
            try:
                api.log.warning("生词本删除记录失败（%s）：%s", record_id, exc)
            except Exception:  # noqa: BLE001
                pass
    return card


# ---------------------------------------------------------------- 每日目标配置


def default_daily_settings() -> dict:
    """每日目标 / 每日新词上限的默认值。"""
    return {"goal": DEFAULT_DAILY_GOAL, "new_limit": DEFAULT_DAILY_NEW_LIMIT}


def get_daily_settings(api) -> dict:
    """读每日目标配置（``api.state``，**设备级、不上云**）。

    丢失 / 坏值 / 越界一律回落到合法默认值，读路径不抛异常；未登录时
    ``api.state`` 会抛 401，由工具/路由层转成可读错误。
    """
    raw = api.state.get(DAILY_STATE_NAMESPACE)
    if not isinstance(raw, dict):
        return default_daily_settings()
    return {
        "goal": _clamp_int(
            raw.get("goal"),
            default=DEFAULT_DAILY_GOAL,
            minimum=MIN_DAILY_GOAL,
            maximum=MAX_DAILY_GOAL,
        ),
        "new_limit": _clamp_int(
            raw.get("new_limit"),
            default=DEFAULT_DAILY_NEW_LIMIT,
            minimum=MIN_DAILY_NEW_LIMIT,
            maximum=MAX_DAILY_NEW_LIMIT,
        ),
    }


def _coerce_setting(value: Any, *, minimum: int, maximum: int, label: str) -> int:
    """校验用户在工具里给的数字（越界/非数字给可读中文错误）。"""
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise AppError(f"{label}必须是整数。", code="WORDBOOK_GOAL_INVALID")
    if number < minimum or number > maximum:
        raise AppError(
            f"{label}必须在 {minimum}~{maximum} 之间（当前 {number}）。",
            code="WORDBOOK_GOAL_INVALID",
        )
    return number


def set_daily_settings(api, *, goal: Any = None, new_limit: Any = None) -> dict:
    """更新每日目标 / 每日新词上限（只改传进来的字段），返回新配置。

    ``goal=None`` / ``new_limit=None`` 表示「不修改」。配置写 ``api.state``
    （用户级、**设备级、不上云**）：换设备不会把另一台设备的节奏覆盖掉，也不和
    ``api.data`` 的跨端同步产生时序耦合；语义是「本设备」，工具/文档都明确标注。
    """
    current = get_daily_settings(api)
    next_goal = (
        current["goal"]
        if goal is None
        else _coerce_setting(goal, minimum=MIN_DAILY_GOAL, maximum=MAX_DAILY_GOAL, label="每日目标")
    )
    next_new_limit = (
        current["new_limit"]
        if new_limit is None
        else _coerce_setting(
            new_limit,
            minimum=MIN_DAILY_NEW_LIMIT,
            maximum=MAX_DAILY_NEW_LIMIT,
            label="每日新词上限",
        )
    )
    payload = {
        "goal": next_goal,
        "new_limit": next_new_limit,
        "updated_at": to_iso(now_utc()),
    }
    api.state.set(DAILY_STATE_NAMESPACE, payload)
    return {"goal": next_goal, "new_limit": next_new_limit}


# ---------------------------------------------------------------- 复习会话


def _str_list(value: Any) -> list[str]:
    """坏数据防御：不是 list/tuple 的字段当空列表，元素只保留字符串。

    P3-2：``{"asked": 123}`` 这类坏 payload 不能让 ``for item in 123`` 抛 TypeError。
    """
    if not isinstance(value, (list, tuple)):
        return []
    return [item for item in value if isinstance(item, str)]


def _load_session(api) -> dict:
    """读会话状态；坏数据 / 不存在都返回空会话，不让一条脏记录炸掉复习。"""
    raw = api.data.get(SESSION_NAMESPACE, SESSION_RECORD_ID)
    if not isinstance(raw, dict):
        raw = {}
    return {
        "asked": _str_list(raw.get("asked")),
        "asked_new_today": _str_list(raw.get("asked_new_today")),
        "new_today_date": str(raw.get("new_today_date") or ""),
        "current": str(raw.get("current") or ""),
        "updated_at": str(raw.get("updated_at") or ""),
    }


def _save_session(api, state: dict) -> None:
    """保存会话状态（api.data，跨端；只存 record_id，不含用户内容）。"""
    api.data.set(SESSION_NAMESPACE, SESSION_RECORD_ID, state)


def _new_today_count(cards: dict[str, dict], today) -> int:
    """「今天新学」的唯一口径：``introduced_at`` 或 ``first_review_at`` 落在 UTC 今天。"""
    return sum(
        1
        for card in cards.values()
        if _utc_date(card.get("introduced_at")) == today
        or _utc_date(card.get("first_review_at")) == today
    )


def _mark_introduced(api, record_id: str, card: dict, *, now: datetime) -> bool:
    """复习会话把新词介绍给用户：写 ``introduced_at``（每天第一次介绍时刷新）。

    返回是否真的写入（当天已经介绍过的不重复写）。这是「今日新学 / 每日新词额度」
    的**单一事实来源**（P1-2）：stats、会话配额、页面 stat 都从这里算。
    """
    today = now.astimezone(timezone.utc).date()
    if _utc_date(card.get("introduced_at")) == today:
        return False
    card["introduced_at"] = to_iso(now)
    api.data.set(NAMESPACE, record_id, card)
    return True


def reset_session(api) -> dict:
    """重置复习会话（``asked`` 清空，下一轮重新从 due / new 里挑）。"""
    now = now_utc()
    state = {
        "asked": [],
        "asked_new_today": [],
        "new_today_date": now.astimezone(timezone.utc).date().isoformat(),
        "current": "",
        "updated_at": to_iso(now),
    }
    _save_session(api, state)
    return state


def session_next(api, *, reset: bool = False) -> dict:
    """返回「下一个该学的词」：**due 优先，其次 new**（受每日新词上限约束）。

    返回结构::

        {
          card, kind, remaining_due, remaining_new, new_pending, new_unserved,
          new_today, new_limit, asked_count, total, done, reason, skipped_pending,
        }

    - ``kind``：``"due"`` / ``"new"`` / ``""``（本轮结束）；
    - ``remaining_due``：本会话还能取的待复习词数（不含刚返回的这个）；
    - ``remaining_new``：今天还能学的新词数（已扣掉每日上限与今天已介绍的）；
    - ``new_pending``：词本里还没学过（``reviews == 0``）的新词**总数**；
    - ``new_unserved``：本轮还没取过的未学新词数（``new_pending`` 去掉 asked）；
    - ``skipped_pending``：本轮取过、但仍处于 due/new（跳过/没评分）的词数；
    - ``done=True`` 时 ``card`` 为 ``None``，``reason`` 说明原因：
      ``empty``（词本空）/ ``new_quota``（今日新词额度用完）/
      ``round_limit``（单轮取词上限，reset 再来）/ ``round_done``（本轮过完）/
      ``no_words``（暂时没有可学的词）。

    「一轮」有生命周期（P1-1）：跨 UTC 日自动清空 ``asked``；一轮取完时返回
    ``done`` 并提示 ``reset``（不自动重复发已取过的词）；``done`` 时也会把日界
    重置/清理写回。页面「开始背单词」按钮自带 ``reset``，用户路径不依赖模型记性。
    """
    now = now_utc()
    today = now.astimezone(timezone.utc).date()
    today_str = today.isoformat()
    settings = get_daily_settings(api)
    if reset:
        state = reset_session(api)
    else:
        state = _load_session(api)
        if state["new_today_date"] != today_str:
            # P1-1：跨 UTC 日 → 「上一轮」结束，asked 整体清空（并写回，即使本轮结束）
            state["asked"] = []
            state["asked_new_today"] = []
            state["new_today_date"] = today_str
            state["current"] = ""
            state["updated_at"] = to_iso(now)

    rows = all_rows(api)
    cards = {row["record_id"]: row["card"] for row in rows}
    # 旧版本会话里 asked_new_today 没有落到卡片的 introduced_at：补写，保证 stats 同账
    for record_id in list(state["asked_new_today"]):
        card = cards.get(record_id)
        if card is None or _as_int(card.get("reviews")) > 0:
            continue
        if (
            _utc_date(card.get("introduced_at")) != today
            and _utc_date(card.get("first_review_at")) != today
        ):
            _mark_introduced(api, record_id, card, now=now)
    state["asked_new_today"] = [
        record_id
        for record_id in state["asked_new_today"]
        if record_id in cards and _as_int(cards[record_id].get("reviews")) == 0
    ]

    asked = set(state["asked"])
    # P3-1：已删除/已迁移的词不占 asked，避免无意义地占满单轮上限
    asked = {record_id for record_id in asked if record_id in cards}
    state["asked"] = [record_id for record_id in state["asked"] if record_id in cards]
    new_today = _new_today_count(cards, today)
    new_quota = max(0, int(settings["new_limit"]) - new_today)
    new_pending_total = sum(
        1 for card in cards.values() if card_status(card, now=now) == STATUS_NEW
    )

    def _collect(asked_ids: set[str]):
        due: list[tuple[datetime, str, dict]] = []
        fresh: list[tuple[datetime, str, dict]] = []
        for record_id, card in cards.items():
            if record_id in asked_ids:
                continue
            status = card_status(card, now=now)
            if status == STATUS_DUE:
                due.append((parse_iso(card.get("due_at")) or now, record_id, card))
            elif status == STATUS_NEW:
                fresh.append((parse_iso(card.get("added_at")) or now, record_id, card))
        due.sort(key=lambda item: (item[0], item[1]))
        fresh.sort(key=lambda item: (item[0], item[1]))
        return due, fresh

    due_candidates, new_candidates = _collect(asked)

    base_result = {
        "card": None,
        "kind": "",
        "remaining_due": 0,
        "remaining_new": 0,
        "new_pending": new_pending_total,
        "new_unserved": 0,
        "new_today": new_today,
        "new_limit": int(settings["new_limit"]),
        "asked_count": len(asked),
        "total": len(cards),
        "done": True,
        "reason": "no_words",
        "skipped_pending": 0,
    }

    has_candidate = bool(due_candidates) or (bool(new_candidates) and new_quota > 0)
    if not has_candidate:
        # 本轮结束：把日界重置/清理后的状态写回（P1-1：done 也要持久化）
        state["updated_at"] = to_iso(now)
        _save_session(api, state)
        base_result["new_unserved"] = max(
            0,
            new_pending_total
            - sum(
                1
                for record_id in state["asked"]
                if record_id in cards
                and card_status(cards[record_id], now=now) == STATUS_NEW
            ),
        )
        # 上一轮取过、但仍是该学状态（due/new）的词：跳过/没评分，提示 reset 重排
        base_result["skipped_pending"] = sum(
            1
            for record_id in state["asked"]
            if record_id in cards
            and card_status(cards[record_id], now=now) in (STATUS_DUE, STATUS_NEW)
        )
        if not cards:
            base_result["reason"] = "empty"
        elif new_pending_total and new_quota <= 0:
            base_result["reason"] = "new_quota"
        elif state["asked"]:
            base_result["reason"] = "round_done"
        return base_result

    if len(asked) >= SESSION_ASKED_LIMIT:
        # P3-1：不做截断式去重；取满单轮上限就结束本轮，提示 reset
        state["updated_at"] = to_iso(now)
        _save_session(api, state)
        base_result["reason"] = "round_limit"
        return base_result

    if due_candidates:
        _due_at, record_id, card = due_candidates[0]
        remaining_due = len(due_candidates) - 1
        remaining_new = min(len(new_candidates), new_quota)
        kind = STATUS_DUE
        effective_new_today = new_today
    else:
        _added_at, record_id, card = new_candidates[0]
        kind = STATUS_NEW
        introduced_now = _mark_introduced(api, record_id, card, now=now)
        effective_new_today = new_today + (1 if introduced_now else 0)
        remaining_due = 0
        remaining_new = max(0, int(settings["new_limit"]) - effective_new_today)
        remaining_new = min(max(0, len(new_candidates) - 1), remaining_new)

    state["asked"] = state["asked"] + [record_id]
    state["current"] = record_id
    if kind == STATUS_NEW and record_id not in state["asked_new_today"]:
        state["asked_new_today"].append(record_id)
    state["updated_at"] = to_iso(now)
    _save_session(api, state)

    base_result.update(
        card=card,
        kind=kind,
        remaining_due=remaining_due,
        remaining_new=remaining_new,
        new_today=effective_new_today,
        asked_count=len(state["asked"]),
        done=False,
    )
    base_result["new_unserved"] = max(
        0,
        new_pending_total
        - sum(
            1
            for item in state["asked"]
            if item in cards and card_status(cards[item], now=now) == STATUS_NEW
        ),
    )
    return base_result


# ---------------------------------------------------------------- 统计


def stats_data(api) -> dict:
    """生词本统计（每日学习闭环看板）。

    返回字段（**「今日新学」与复习会话配额同口径**，P1-2）：

    - ``total``：词条总数（全量扫描 + 按词去重，不受 500 条限制）；
    - ``due_today``：状态 ``due`` 的数量（学过且到期；历史命名的兼容字段）；
    - ``new_today``：今天新学的词数 = ``introduced_at`` 今天 ∪ ``first_review_at`` 今天；
    - ``new_introduced_today`` / ``new_reviewed_today``：上面两项的细分；
    - ``mastered_today``：当前「已掌握（毕业）」的词数（历史命名，实际是总数）；
    - ``learned_today``：``added_at`` 落在 UTC 今天的词数（历史兼容口径）；
    - ``reviewed_today``：``last_review_at`` 落在 UTC 今天的词数（今天完成）；
    - ``new_pending``：``reviews == 0`` 的新词总数（含已介绍未复习）；
    - ``goal`` / ``new_limit``：每日目标 / 每日新词上限（api.state，**本设备**）；
    - ``new_remaining``：``max(0, new_limit - new_today)``——与 session 的
      ``remaining_new`` 完全同一套账（已介绍未复习也计入，不会再互相矛盾）；
    - ``goal_remaining``：每日目标还差多少词。

    所有「今天」都按 **UTC 日界**（中国时间 08:00 换日，文档 §3.4 显式声明）。
    坏时间戳一律按「未知」处理（不计入今天、不抛异常）。
    """
    now = now_utc()
    today = now.astimezone(timezone.utc).date()
    settings = get_daily_settings(api)
    total = 0
    due_today = 0
    mastered_today = 0
    new_pending = 0
    new_today = 0
    new_introduced_today = 0
    new_reviewed_today = 0
    learned_today = 0
    reviewed_today = 0
    for row in all_rows(api):
        card = row["card"]
        total += 1
        status = card_status(card, now=now)
        if status == STATUS_DUE:
            due_today += 1
        elif status == STATUS_MASTERED:
            mastered_today += 1
        elif status == STATUS_NEW:
            new_pending += 1
        introduced = _utc_date(card.get("introduced_at")) == today
        first_reviewed = _utc_date(card.get("first_review_at")) == today
        if introduced:
            new_introduced_today += 1
        if first_reviewed:
            new_reviewed_today += 1
        if introduced or first_reviewed:
            new_today += 1
        if _utc_date(card.get("last_review_at")) == today:
            reviewed_today += 1
        if _utc_date(card.get("added_at")) == today:
            learned_today += 1
    return {
        "total": total,
        "due_today": due_today,
        "new_today": new_today,
        "new_introduced_today": new_introduced_today,
        "new_reviewed_today": new_reviewed_today,
        "mastered_today": mastered_today,
        "learned_today": learned_today,
        "reviewed_today": reviewed_today,
        "new_pending": new_pending,
        "goal": settings["goal"],
        "new_limit": settings["new_limit"],
        "new_remaining": max(0, settings["new_limit"] - new_today),
        "goal_remaining": max(0, settings["goal"] - reviewed_today),
    }


# ---------------------------------------------------------------- 懒播种


def _read_seed_marker(api) -> Optional[dict]:
    """读懒播种标记（``api.data`` namespace ``meta``，随账号/词本一起同步）。"""
    marker = api.data.get(META_NAMESPACE, SEED_RECORD_ID)
    return marker if isinstance(marker, dict) else None


def _write_seed_marker(api, payload: dict) -> None:
    api.data.set(META_NAMESPACE, SEED_RECORD_ID, payload)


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
    所以示例词改在真实入口（``english_wordbook_session`` / ``due`` / ``stats`` /
    ``list`` / ``GET /words`` / ``GET /stats`` / 外部副本的 install 钩子）首次访问时补。

    **标记位置（P2-4）**：``api.data`` 的 ``namespace="meta"``、``record_id="seed"``，
    跟词本一起跨端同步——换设备/换账号后标记随数据回来，不会在另一台设备重复播种；
    若账号从没同步过、新设备在首次 pull 完成前就访问（本地空且标记为空），仍会播种
    3 个示例词（已知边界，见文档 §11；插件没有「同步是否完成」的查询接口）。

    1. 标记已 ``done`` → 跳过；
    2. 词本非空且**不是播种中失败** → 只写标记（``seeded=0``），不塞示例词；
    3. 词本为空 / 上次播种中断（标记 ``seeding=True``）→ 先写 ``seeding`` 标记，
       再逐词补播，**全部成功后**才写 ``done``。
    """
    marker = _read_seed_marker(api)
    if isinstance(marker, dict) and marker.get("done"):
        return 0

    retrying = isinstance(marker, dict) and bool(marker.get("seeding"))
    existing = all_words(api)
    if existing and not retrying:
        _write_seed_marker(
            api,
            {
                "done": True,
                "seeded": 0,
                "reason": "existing_words",
                "marked_at": to_iso(now_utc()),
            },
        )
        return 0

    # 先落「播种中」标记：中途失败时下一次访问能识别并重试补齐
    _write_seed_marker(
        api,
        {
            "done": False,
            "seeding": True,
            "started_at": to_iso(now_utc()),
        },
    )
    added = _seed_sample_words(api, only_missing=retrying or bool(existing))
    _write_seed_marker(
        api,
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

    未登录时 ``api.data`` 抛 401（``PLUGIN_DATA_NOT_LOGGED_IN``），这里吞掉；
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
