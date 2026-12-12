"""本地单词卡：内置 CET4/CET6/考研词表 + 简单间隔重复。

数据放在插件的 data_dir（用户级），不走 api.data 的单记录 500 条列表：
内置词表有 13k+ 张卡，必须用 SQLite 才能稳定地按 due_at 取下一张。
"""

from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from src.core.errors import AppError

DECK_DIR = Path(__file__).resolve().parent / "decks"
DEFAULT_NEW_PER_DAY = 20
DEFAULT_REVIEW_PER_DAY = 100
RATINGS = {"again", "hard", "good", "easy"}
INTERVALS = {
    "again": timedelta(minutes=10),
    "hard": timedelta(days=1),
    "good": timedelta(days=3),
    "easy": timedelta(days=7),
}
_SEED_LOCK = threading.Lock()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="seconds")


def _today_start() -> str:
    now = _now()
    start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    return _iso(start)


def _deck_files() -> list[Path]:
    return sorted(DECK_DIR.glob("*.json"))


def builtin_decks() -> list[dict[str, Any]]:
    decks: list[dict[str, Any]] = []
    for path in _deck_files():
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        decks.append(
            {
                "id": str(payload.get("id") or path.stem),
                "title": str(payload.get("title") or path.stem),
                "short": str(payload.get("short") or payload.get("id") or path.stem),
                "order": int(payload.get("order") or 999),
                "words": payload.get("words") or [],
            }
        )
    decks.sort(key=lambda item: (item["order"], item["id"]))
    return decks


def _db_path(api) -> Path:
    path = Path(api.data_dir) / "word_cards.db"
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def _connect(api) -> sqlite3.Connection:
    conn = sqlite3.connect(str(_db_path(api)), timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS decks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            short TEXT NOT NULL,
            builtin INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS cards (
            deck_id TEXT NOT NULL,
            word TEXT NOT NULL,
            phonetic TEXT DEFAULT '',
            meaning TEXT DEFAULT '',
            example TEXT DEFAULT '',
            state TEXT NOT NULL DEFAULT 'new',
            due_at TEXT,
            reps INTEGER NOT NULL DEFAULT 0,
            lapses INTEGER NOT NULL DEFAULT 0,
            ease REAL NOT NULL DEFAULT 2.5,
            last_rating TEXT DEFAULT '',
            last_reviewed_at TEXT,
            fsrs_state TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (deck_id, word)
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS reviews (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            deck_id TEXT NOT NULL,
            word TEXT NOT NULL,
            rating TEXT NOT NULL,
            reviewed_at TEXT NOT NULL,
            prev_due TEXT,
            next_due TEXT NOT NULL,
            was_new INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    columns = {row[1] for row in conn.execute("PRAGMA table_info(reviews)")}
    if "was_new" not in columns:
        conn.execute("ALTER TABLE reviews ADD COLUMN was_new INTEGER NOT NULL DEFAULT 0")
    card_columns = {row[1] for row in conn.execute("PRAGMA table_info(cards)")}
    if "fsrs_state" not in card_columns:
        conn.execute("ALTER TABLE cards ADD COLUMN fsrs_state TEXT")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_cards_due ON cards(deck_id, state, due_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_reviews_day ON reviews(deck_id, reviewed_at)")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
    )
    return conn


def _ensure_seeded(api, conn: sqlite3.Connection) -> None:
    with _SEED_LOCK:
        now = _iso(_now())
        # 每次打开都补 deck 元数据：老库已经 seeded_v1 时也要能补建 decks 表。
        for deck in builtin_decks():
            conn.execute(
                "INSERT OR IGNORE INTO decks(id, title, short, builtin, created_at) VALUES(?,?,?,?,?)",
                (deck["id"], deck["title"], deck["short"], 1, now),
            )
        row = conn.execute("SELECT value FROM meta WHERE key='seeded_v1'").fetchone()
        if row:
            conn.commit()
            return
        for deck in builtin_decks():
            conn.execute(
                "INSERT OR IGNORE INTO decks(id, title, short, builtin, created_at) VALUES(?,?,?,?,?)",
                (deck["id"], deck["title"], deck["short"], 1, now),
            )
            rows = []
            for card in deck["words"]:
                word = str(card.get("word") or "").strip()
                if not word:
                    continue
                rows.append(
                    (
                        deck["id"],
                        word,
                        str(card.get("phonetic") or "")[:80],
                        str(card.get("meaning") or "")[:800],
                        str(card.get("example") or "")[:1200],
                        "new",
                        None,
                        0,
                        0,
                        2.5,
                        "",
                        None,
                        now,
                        now,
                    )
                )
            if rows:
                conn.executemany(
                    """
                    INSERT OR IGNORE INTO cards
                    (deck_id, word, phonetic, meaning, example, state, due_at,
                     reps, lapses, ease, last_rating, last_reviewed_at,
                     created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    rows,
                )
        conn.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES('seeded_v1', ?)", (now,)
        )
        conn.commit()


def _deck_ids(conn: sqlite3.Connection) -> set[str]:
    return {str(row[0]) for row in conn.execute("SELECT id FROM decks")}


def _validate_deck(conn: sqlite3.Connection, deck_id: str) -> str:
    value = str(deck_id or "").strip()
    if not value or value not in _deck_ids(conn):
        raise AppError("词表不存在", status_code=404, code="DECK_NOT_FOUND")
    return value


def _counts(conn: sqlite3.Connection, deck_id: str) -> dict[str, int]:
    today = _today_start()
    row = conn.execute(
        """
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN state='new' THEN 1 ELSE 0 END) AS new_total,
          SUM(CASE WHEN state!='new' AND due_at IS NOT NULL AND due_at<=? THEN 1 ELSE 0 END) AS due
        FROM cards WHERE deck_id=?
        """,
        (_iso(_now()), deck_id),
    ).fetchone()
    reviewed = conn.execute(
        "SELECT COUNT(*) FROM reviews WHERE deck_id=? AND reviewed_at>=?", (deck_id, today)
    ).fetchone()[0]
    return {
        "total": int(row["total"] or 0),
        "new_total": int(row["new_total"] or 0),
        "due": int(row["due"] or 0),
        "reviewed_today": int(reviewed or 0),
    }


def decks(api) -> dict[str, Any]:
    conn = _connect(api)
    try:
        _ensure_seeded(api, conn)
        out = []
        seen: set[str] = set()
        for deck in builtin_decks():
            seen.add(deck["id"])
            counts = _counts(conn, deck["id"])
            out.append(
                {
                    "id": deck["id"],
                    "title": deck["title"],
                    "short": deck["short"],
                    "builtin": True,
                    **counts,
                }
            )
        for row in conn.execute(
            "SELECT id, title, short FROM decks WHERE builtin=0 ORDER BY created_at ASC"
        ):
            if row["id"] in seen:
                continue
            counts = _counts(conn, row["id"])
            out.append(
                {
                    "id": row["id"],
                    "title": row["title"],
                    "short": row["short"],
                    "builtin": False,
                    **counts,
                }
            )
        return {"decks": out, "ok": True}
    finally:
        conn.close()


def next_card(api, deck_id: str) -> dict[str, Any]:
    conn = _connect(api)
    try:
        _ensure_seeded(api, conn)
        deck = _validate_deck(conn, deck_id)
        now = _iso(_now())
        row = conn.execute(
            """
            SELECT * FROM cards
            WHERE deck_id=? AND state!='new' AND due_at IS NOT NULL AND due_at<=?
            ORDER BY due_at ASC LIMIT 1
            """,
            (deck, now),
        ).fetchone()
        is_new = False
        if row is None:
            new_today = conn.execute(
                "SELECT COUNT(*) FROM reviews WHERE deck_id=? AND reviewed_at>=? AND was_new=1",
                (deck, _today_start()),
            ).fetchone()[0]
            if new_today < DEFAULT_NEW_PER_DAY:
                row = conn.execute(
                    "SELECT * FROM cards WHERE deck_id=? AND state='new' ORDER BY rowid ASC LIMIT 1",
                    (deck,),
                ).fetchone()
                is_new = row is not None
        counts = _counts(conn, deck)
        if row is None:
            return {"ok": True, "deck_id": deck, "card": None, **counts}
        card = {
            "deck_id": deck,
            "word": row["word"],
            "phonetic": row["phonetic"],
            "meaning": row["meaning"],
            "example": row["example"],
            "state": row["state"],
            "is_new": is_new,
            "reps": row["reps"],
            "due_at": row["due_at"],
        }
        return {"ok": True, "deck_id": deck, "card": card, **counts}
    finally:
        conn.close()


def grade(api, *, deck_id: str, word: str, rating: str) -> dict[str, Any]:
    value = str(rating or "").strip().lower()
    if value not in RATINGS:
        raise AppError("评分必须是 again/hard/good/easy", status_code=400, code="BAD_RATING")
    conn = _connect(api)
    try:
        _ensure_seeded(api, conn)
        deck = _validate_deck(conn, deck_id)
        row = conn.execute(
            "SELECT * FROM cards WHERE deck_id=? AND word=?", (deck, str(word or ""))
        ).fetchone()
        if row is None:
            raise AppError("单词卡不存在", status_code=404, code="CARD_NOT_FOUND")
        was_new = 1 if str(row["state"]) == "new" else 0
        now = _now()
        # FSRS：卡片状态存 JSON（stability/difficulty/step/due），复习日志另存
        # reviews 表，方便以后换参数或做统计。
        from fsrs import Card, Rating, Scheduler

        rating_map = {
            "again": Rating.Again,
            "hard": Rating.Hard,
            "good": Rating.Good,
            "easy": Rating.Easy,
        }
        raw_state = row["fsrs_state"]
        try:
            fsrs_card = Card.from_dict(json.loads(raw_state)) if raw_state else Card()
        except (TypeError, ValueError, KeyError):
            fsrs_card = Card()
        # 第一张卡从“现在”开始调度；已有 due 的旧卡也保留当前时间基准。
        if fsrs_card.due is None:
            fsrs_card = Card(due=now)
        scheduler = Scheduler()
        fsrs_card, _review_log = scheduler.review_card(
            fsrs_card, rating_map[value], review_datetime=now
        )
        next_due = fsrs_card.due or now
        next_due = next_due.astimezone(timezone.utc)
        reps = int(row["reps"] or 0) + 1
        lapses = int(row["lapses"] or 0) + (1 if value == "again" else 0)
        ease = float(row["ease"] or 2.5)
        if value == "again":
            ease = max(1.3, ease - 0.2)
        elif value == "easy":
            ease = min(3.0, ease + 0.1)
        conn.execute(
            """
            UPDATE cards SET state=?, due_at=?, reps=?, lapses=?, ease=?,
                last_rating=?, last_reviewed_at=?, fsrs_state=?, updated_at=?
            WHERE deck_id=? AND word=?
            """,
            (
                "review",
                _iso(next_due),
                reps,
                lapses,
                ease,
                value,
                _iso(now),
                json.dumps(fsrs_card.to_dict(), ensure_ascii=False),
                _iso(now),
                deck,
                word,
            ),
        )
        conn.execute(
            """
            INSERT INTO reviews(deck_id, word, rating, reviewed_at, prev_due, next_due, was_new)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (deck, word, value, _iso(now), row["due_at"], _iso(next_due), was_new),
        )
        conn.commit()
        counts = _counts(conn, deck)
        return {"ok": True, "deck_id": deck, "word": word, "rating": value, "next_due": _iso(next_due), **counts}
    finally:
        conn.close()


def create_deck(api, title: str) -> dict[str, Any]:
    name = str(title or "").strip()[:40]
    if not name:
        raise AppError("词表名称不能为空", status_code=400, code="BAD_DECK_TITLE")
    conn = _connect(api)
    try:
        _ensure_seeded(api, conn)
        import hashlib

        deck_id = "custom-" + hashlib.sha1(name.encode("utf-8")).hexdigest()[:10]
        now = _iso(_now())
        conn.execute(
            "INSERT OR IGNORE INTO decks(id,title,short,builtin,created_at) VALUES(?,?,?,?,?)",
            (deck_id, name, name[:12], 0, now),
        )
        conn.commit()
        return {"ok": True, "deck_id": deck_id, "title": name}
    finally:
        conn.close()


def add_card(
    api,
    *,
    deck_id: str,
    word: str,
    meaning: str = "",
    phonetic: str = "",
    example: str = "",
) -> dict[str, Any]:
    value = str(word or "").strip()
    if not value:
        raise AppError("单词不能为空", status_code=400, code="BAD_WORD")
    conn = _connect(api)
    try:
        _ensure_seeded(api, conn)
        deck = _validate_deck(conn, deck_id)
        row = conn.execute(
            "SELECT id, title, short, builtin FROM decks WHERE id=?", (deck,)
        ).fetchone()
        if row is not None and row["builtin"]:
            raise AppError("内置词表不能直接添加单词", status_code=400, code="BUILTIN_DECK")
        now = _iso(_now())
        conn.execute(
            """
            INSERT INTO cards(deck_id,word,phonetic,meaning,example,state,reps,lapses,ease,created_at,updated_at)
            VALUES(?,?,?,?,?,'new',0,0,2.5,?,?)
            ON CONFLICT(deck_id,word) DO UPDATE SET
              meaning=CASE WHEN excluded.meaning!='' THEN excluded.meaning ELSE cards.meaning END,
              phonetic=CASE WHEN excluded.phonetic!='' THEN excluded.phonetic ELSE cards.phonetic END,
              example=CASE WHEN excluded.example!='' THEN excluded.example ELSE cards.example END,
              updated_at=excluded.updated_at
            """,
            (deck, value, phonetic[:80], meaning[:800], example[:1200], now, now),
        )
        conn.commit()
        return {"ok": True, "deck_id": deck, "word": value}
    finally:
        conn.close()
