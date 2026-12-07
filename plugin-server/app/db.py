"""数据库层：PostgreSQL（psycopg 3）。

只支持 PG：生产就是 PG，测试也跑 PG（每个用例重置 public schema）。
SQL 用 ``?`` 占位符书写，发送前统一替换成 ``%s``。
"""

from __future__ import annotations

import threading
import uuid
from pathlib import Path
from typing import Any, Iterable

SCHEMA_STATEMENTS = [
    """
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL UNIQUE,
      is_admin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS plugins (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      owner_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      official INTEGER NOT NULL DEFAULT 0,
      latest_version_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
    """,
    # 兼容已有库：老库没有 official 列，启动时补上（PG 支持 ADD COLUMN IF NOT EXISTS）。
    # official 是**插件级**标记（不是包内自声明）：客户端只在市场声明 official 且
    # sha256 校验通过时才写服务端官方台账，见 backend plugins/external.py。
    "ALTER TABLE plugins ADD COLUMN IF NOT EXISTS official INTEGER NOT NULL DEFAULT 0",
    """
    CREATE TABLE IF NOT EXISTS plugin_versions (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL,
      version TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      manifest TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      official INTEGER NOT NULL DEFAULT 0,
      official_signature TEXT,
      uploaded_by TEXT NOT NULL,
      changelog TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      reviewed_by TEXT,
      reviewed_at TEXT,
      review_note TEXT NOT NULL DEFAULT ''
    )
    """,
    # 兼容已有库：official 是**版本级**标记（签名只对该版本的 sha256 有效），
    # 老版本升级后所有历史版本默认都不是 official（fail closed）。
    "ALTER TABLE plugin_versions ADD COLUMN IF NOT EXISTS official INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE plugin_versions ADD COLUMN IF NOT EXISTS official_signature TEXT",
    """
    CREATE UNIQUE INDEX IF NOT EXISTS ux_plugin_version_live
      ON plugin_versions(plugin_id, version)
      WHERE status NOT IN ('rejected', 'withdrawn')
    """,
    "CREATE INDEX IF NOT EXISTS ix_versions_plugin ON plugin_versions(plugin_id, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS ix_versions_status ON plugin_versions(status, created_at)",
    """
    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      version_id TEXT NOT NULL,
      reviewer_id TEXT NOT NULL,
      action TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS downloads (
      id TEXT PRIMARY KEY,
      plugin_id TEXT NOT NULL,
      version_id TEXT NOT NULL,
      user_id TEXT,
      created_at TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS ix_downloads_plugin ON downloads(plugin_id, created_at)",
    """
    CREATE TABLE IF NOT EXISTS admin_sessions (
      sid_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS ix_admin_sessions_expires ON admin_sessions(expires_at)",
]


class Database:
    """一个连接 + 一把锁；插件市场并发很低。"""

    def __init__(self, url: str | Path) -> None:
        self.url = str(url)
        if not (self.url.startswith("postgresql://") or self.url.startswith("postgres://")):
            raise ValueError(
                "只支持 PostgreSQL（PLUGIN_SERVER_DATABASE_URL=postgresql://...）；"
                "测试请设 PLUGIN_SERVER_TEST_DATABASE_URL"
            )
        self._lock = threading.RLock()

        import psycopg
        from psycopg.rows import dict_row

        self._conn = psycopg.connect(self.url, row_factory=dict_row, autocommit=True)
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock, self._conn.cursor() as cur:
            for statement in SCHEMA_STATEMENTS:
                cur.execute(statement)

    def _q(self, sql: str) -> str:
        return sql.replace("?", "%s")

    def execute(self, sql: str, params: Iterable[Any] = ()) -> None:
        with self._lock, self._conn.cursor() as cur:
            cur.execute(self._q(sql), tuple(params))

    def query(self, sql: str, params: Iterable[Any] = ()) -> list[dict[str, Any]]:
        with self._lock, self._conn.cursor() as cur:
            cur.execute(self._q(sql), tuple(params))
            return [dict(row) for row in cur.fetchall()]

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
        """按用户名 upsert 种子账号。

        注意必须是**真 upsert**：轮换 ``PLUGIN_SERVER_ADMIN_TOKEN`` 后重启要能立即生效，
        不能因为「用户已存在」就保留旧 ``token_hash``（旧 token 会永久有效）。
        """
        existing = self.one("SELECT * FROM users WHERE name = ?", (name,))
        if existing:
            self.execute(
                "UPDATE users SET token_hash = ?, is_admin = ? WHERE id = ?",
                (token_hash, 1 if is_admin else 0, existing["id"]),
            )
            return self.one("SELECT * FROM users WHERE id = ?", (existing["id"],))  # type: ignore[return-value]
        uid = uuid.uuid4().hex
        self.execute(
            "INSERT INTO users(id, name, token_hash, is_admin, created_at) VALUES (?,?,?,?,?)",
            (uid, name, token_hash, 1 if is_admin else 0, now),
        )
        return self.one("SELECT * FROM users WHERE id = ?", (uid,))  # type: ignore[return-value]

    # ---- 管理后台会话（服务端可吊销） ----

    def insert_admin_session(
        self, sid_hash: str, user_id: str, expires_at: int, now: str
    ) -> None:
        self.execute(
            "INSERT INTO admin_sessions(sid_hash, user_id, expires_at, revoked, created_at)"
            " VALUES (?,?,?,0,?)",
            (sid_hash, user_id, int(expires_at), now),
        )

    def admin_session_by_hash(self, sid_hash: str) -> dict[str, Any] | None:
        return self.one("SELECT * FROM admin_sessions WHERE sid_hash = ?", (sid_hash,))

    def revoke_admin_session(self, sid_hash: str) -> None:
        self.execute(
            "UPDATE admin_sessions SET revoked = 1 WHERE sid_hash = ?", (sid_hash,)
        )

    def delete_expired_admin_sessions(self, now_epoch: int) -> None:
        self.execute(
            "DELETE FROM admin_sessions WHERE expires_at <= ?", (int(now_epoch),)
        )
