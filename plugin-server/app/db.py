"""SQLite 存储层：用户、插件、版本、审核记录、下载记录。

表结构沿用调研文档（docs/plugin-server-research.md）：

- ``plugin_versions`` **不可变**：同一个 (plugin_id, version) 只允许一条未被驳回的记录，
  驳回后可以重新上传同版本（部分唯一索引）。
- ``plugins.latest_version_id`` 是"当前上架版本"的指针 → 回滚 = 改指针。
- ``reviews`` 只增不删，保留完整审计。
"""

from __future__ import annotations

import sqlite3
import threading
from pathlib import Path
from typing import Any, Iterable

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  owner_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',   -- active | hidden | revoked
  latest_version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_versions (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  manifest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected | withdrawn | revoked
  uploaded_by TEXT NOT NULL,
  changelog TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  reviewed_by TEXT,
  reviewed_at TEXT,
  review_note TEXT NOT NULL DEFAULT ''
);

-- 同一插件同一版本只允许一条"未驳回"记录；驳回/撤回后可以重传
CREATE UNIQUE INDEX IF NOT EXISTS ux_plugin_version_live
  ON plugin_versions(plugin_id, version)
  WHERE status NOT IN ('rejected', 'withdrawn');

CREATE INDEX IF NOT EXISTS ix_versions_plugin ON plugin_versions(plugin_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_versions_status ON plugin_versions(status, created_at);

CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  action TEXT NOT NULL,                    -- approve | reject | revoke | withdraw
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS downloads (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  user_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_downloads_plugin ON downloads(plugin_id, created_at);
"""


class Database:
    """一个连接 + 一把锁。插件市场并发很低，这样最简单也最不容易出错。"""

    def __init__(self, path: str | Path) -> None:
        self.path = str(path)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(self.path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA foreign_keys=ON")
        with self._lock:
            self._conn.executescript(SCHEMA)
            self._conn.commit()

    # ---- 基础 ----

    def execute(self, sql: str, params: Iterable[Any] = ()) -> sqlite3.Cursor:
        with self._lock:
            cur = self._conn.execute(sql, tuple(params))
            self._conn.commit()
            return cur

    def query(self, sql: str, params: Iterable[Any] = ()) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(sql, tuple(params)).fetchall()
        return [dict(row) for row in rows]

    def one(self, sql: str, params: Iterable[Any] = ()) -> dict[str, Any] | None:
        rows = self.query(sql, params)
        return rows[0] if rows else None

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # ---- 用户 ----

    def user_by_token_hash(self, token_hash: str) -> dict[str, Any] | None:
        return self.one("SELECT * FROM users WHERE token_hash = ?", (token_hash,))

    def upsert_seed_user(self, name: str, token_hash: str, *, is_admin: bool, now: str) -> dict[str, Any]:
        existing = self.one("SELECT * FROM users WHERE name = ?", (name,))
        if existing:
            return existing
        import uuid

        uid = uuid.uuid4().hex
        self.execute(
            "INSERT INTO users(id, name, token_hash, is_admin, created_at) VALUES (?,?,?,?,?)",
            (uid, name, token_hash, 1 if is_admin else 0, now),
        )
        return self.one("SELECT * FROM users WHERE id = ?", (uid,))  # type: ignore[return-value]
