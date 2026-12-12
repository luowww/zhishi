"""SQLAlchemy 引擎与会话（**多用户**：每个 zhixu 账号一个本地库）。

## 布局

```
data/
  zhishi.db                     # 匿名库（未登录 zhixu 时用，保留老单用户布局）
  active_user.json              # 当前账号的标记（重启后据此切库）
  users/
    <account_key>/              # zhixu 邮箱的 sha256 前 16 位
      zhishi.db
      storage/                  # documents / uploads / thumbnails / fts.db / vectors.db
```

## 怎么做到「72 处 SessionLocal() 一行都不用改」

``SessionLocal`` 不是 ``sessionmaker`` 了，而是 :class:`_DynamicSessionLocal`：
每次 **调用** 时现取 ``current_engine()``（= 当前账号的 engine）再建 Session。
所以 ``with SessionLocal() as db:`` / ``db = SessionLocal()`` 这些写法完全不用动，
它们自动跟着 ``switch_user()`` 走。

``engine`` 这个模块级变量仍然指向**匿名库**的 engine（老代码/conftest 有直接引用它）。

## 沿用已修复的 SQLite 并发配置

- journal_mode=WAL
- busy_timeout=10000
- synchronous=1
- foreign_keys=ON
- NullPool：避免后台长任务占满 QueuePool（默认 5+10）导致全站 500

## 切库的注意事项

- ``switch_user()`` 会 dispose 上一个 engine（NullPool 下没空闲连接，但 dispose 能确保
  切走后旧库不再被这个 engine 引用，WAL 也能正常合并）
- 已经开出去的 Session **不会崩**：它们自己持有连接，继续读写「切走之前」那个库
  （这正是我们要的语义：跑到一半的任务不要因为用户切库就写到别人库里）
- 后台线程（``threading.Timer`` / asyncio 轮询）都在循环里现取 ``SessionLocal()``，
  所以自动用切换后的库
"""

from __future__ import annotations

import json
import logging
import re
import shutil
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker
from sqlalchemy.pool import NullPool, StaticPool
from sqlalchemy.schema import CreateIndex

from . import user_context
from .config import config

logger = logging.getLogger(__name__)


class Base(DeclarativeBase):
    pass


_database_url = config.database_url
_is_sqlite = _database_url.startswith("sqlite")

#: 远程账号分支：未登录时用一个进程内空库占位，绝不打开发/迁移 data/zhishi.db。
#: 登录后 current_engine() 会切到 data/users/<account_key>/zhishi.db。
_REMOTE_ONLY = bool(config.remote_only)
_default_url = "sqlite://" if (_REMOTE_ONLY and _is_sqlite) else _database_url

_engine_kwargs: dict = {"echo": False}
if _is_sqlite:
    # SQLite + 多线程后台任务：不要用 QueuePool。
    # MinerU/出题等会长时间占着 Session，默认池（5+10）一满，
    # 后续 profile/tasks 等请求就会 QueuePool TimeoutError。
    _engine_kwargs["connect_args"] = {"check_same_thread": False}
    _engine_kwargs["poolclass"] = NullPool
else:
    _engine_kwargs["pool_recycle"] = 3600
    _engine_kwargs["pool_pre_ping"] = True
    _engine_kwargs["pool_size"] = 10
    _engine_kwargs["max_overflow"] = 20


def _set_sqlite_pragma(dbapi_connection, connection_record):  # noqa: ARG001
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA busy_timeout=10000")
    cursor.execute("PRAGMA synchronous=1")
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()


def _create_engine(url: str) -> Engine:
    """建 engine，并给 SQLite 挂上 PRAGMA（每个库都要挂，不能只挂默认库）。"""
    # 账号库在 data/users/<key>/ 下：切库前目录可能还不存在
    # （首次登录 / 手动清过 users 但 active_user.json 还留着），
    # 不建目录的话 SQLite 直接 "unable to open database file"。
    if _is_sqlite:
        try:
            db_path = url.split("sqlite:///", 1)[-1]
            if db_path and db_path != ":memory:":
                Path(db_path).expanduser().parent.mkdir(parents=True, exist_ok=True)
        except Exception:  # noqa: BLE001 - 建目录失败让后面的连接报原错
            pass
    kwargs = dict(_engine_kwargs)
    if _is_sqlite and url in {"sqlite://", "sqlite:///:memory:"}:
        # 内存库要跨 Session 保留表结构；默认 NullPool 每次连接都是新空库
        kwargs["poolclass"] = StaticPool
        kwargs["connect_args"] = {"check_same_thread": False}
    eng = create_engine(url, **kwargs)
    if _is_sqlite:
        event.listen(eng, "connect", _set_sqlite_pragma)
    return eng


# ---- 多用户状态 ----

_lock = threading.RLock()

#: 匿名库的 engine（模块级 ``engine`` 永远指向它，兼容老代码）
_default_engine = _create_engine(_default_url)
engine = _default_engine

#: account_key → engine（None = 匿名库）
_engines: dict[str | None, Engine] = {None: _default_engine}

#: engine → sessionmaker（每个 engine 一个，保持 sessionmaker 的语义）
_sessionmakers: dict[Engine, sessionmaker] = {}


def default_engine() -> Engine:
    """匿名库（设备库）的 engine。"""
    return _default_engine


def current_engine() -> Engine:
    """当前账号的 engine（没切过就是匿名库）。"""
    key = user_context.current_user_key()
    if key is None:
        return _default_engine
    eng = _engines.get(key)
    if eng is None:
        with _lock:
            eng = _engines.get(key)
            if eng is None:
                eng = _create_engine(_url_for_key(key))
                _engines[key] = eng
    return eng


def _url_for_key(key: str | None) -> str:
    if key is None:
        return _default_url
    return f"sqlite:///{(config.user_dir(key) / 'zhishi.db').as_posix()}"


def _sessionmaker_for(eng: Engine) -> sessionmaker:
    maker = _sessionmakers.get(eng)
    if maker is None:
        with _lock:
            maker = _sessionmakers.get(eng)
            if maker is None:
                maker = sessionmaker(bind=eng, autocommit=False, autoflush=False)
                _sessionmakers[eng] = maker
    return maker


class _DynamicSessionLocal:
    """按当前用户选 engine 的 sessionmaker 代理。

    全项目 70+ 处 ``SessionLocal()`` 都不用改：调用时才决定绑哪个库。
    """

    def __call__(self, **kwargs) -> Session:
        return _sessionmaker_for(current_engine())(**kwargs)

    # 少数地方可能把 SessionLocal 当 sessionmaker 用（读 kw / configure）
    @property
    def kw(self) -> dict:
        return {"autocommit": False, "autoflush": False}

    def configure(self, **kwargs) -> None:  # pragma: no cover - 兼容用
        for maker in list(_sessionmakers.values()):
            maker.configure(**kwargs)

    def __repr__(self) -> str:  # pragma: no cover - 调试用
        return f"<SessionLocal current={user_context.current_user_key() or '匿名'}>"


SessionLocal = _DynamicSessionLocal()


class _LazySession:
    """**延迟绑定**到当前库的 Session 代理（``get_db`` 用）。

    请求进来时就建好对象，但真正连库推迟到第一次使用。这样「先 ``switch_user``
    再写库」的流程（zhixu 登录写凭据）才能写进**切换后**的库。
    对外表现得跟 ``Session`` 一样（属性全部转发）。
    """

    __slots__ = ("_session", "_engine")

    def __init__(self) -> None:
        self._session: Session | None = None
        self._engine = None

    def _get(self) -> Session:
        # 每次访问都看「当前账号的 engine」有没有变（switch_user 会变）。
        # 只绑一次的话，登录流程里 save_account 先摸了一下会话 → 绑在匿名库，
        # 之后切库也不生效 → 用户/会话全写进匿名库，账号库空着。
        engine = current_engine()
        if self._session is None or self._engine is not engine:
            if self._session is not None:
                # 旧库的会话直接关掉：切库前业务已经 commit 过了
                try:
                    self._session.close()
                except Exception:  # noqa: BLE001
                    pass
            self._session = SessionLocal()
            self._engine = engine
            logger.warning(
                "LazySession 绑定 engine=%s（user=%s）",
                getattr(getattr(engine, "url", None), "database", "?"),
                user_context.current_user_key(),
            )
        return self._session

    def __getattr__(self, name: str):
        return getattr(self._get(), name)

    def close(self) -> None:
        if self._session is not None:
            self._session.close()

    def rollback(self) -> None:
        if self._session is not None:
            self._session.rollback()

    def __repr__(self) -> str:  # pragma: no cover - 调试用
        bound = "未绑定" if self._session is None else "已绑定"
        return f"<LazySession {bound}>"


def get_db():
    """FastAPI 依赖：每个请求一个独立会话（绑到「用到时的当前库」）。"""
    db = _LazySession()
    try:
        yield db
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


# ---- 切库 ----


def switch_user(account_key: str | None, *, persist: bool = True) -> str | None:
    """切到某个账号的本地库；``account_key=None`` 切回匿名库。

    做了 4 件事：建/复用 engine → 建表 → 补设备级登录态 → 写 active 标记，
    最后 dispose 上一个 engine。返回切换后的 account_key。
    """
    key = user_context.normalize_key(account_key)
    if not _is_sqlite:
        logger.warning("非 SQLite 数据库不支持按账号切库，忽略 switch_user(%r)", key)
        return user_context.current_user_key()

    with _lock:
        previous = user_context.current_user_key()
        if key == previous:
            return key

        target = _engines.get(key)
        if target is None:
            target = _create_engine(_url_for_key(key))
            _engines[key] = target

        user_context.set_user_key(key)
        try:
            _init_engine(target)
            if key is not None:
                _seed_device_auth(target)
            else:
                _clear_anonymous_credentials()
            if persist:
                _write_active_marker(key)
        except Exception:
            # 切库失败：退回上一个库，别把进程留在半开状态
            user_context.set_user_key(previous)
            logger.exception("切到本地库 %s 失败，已回退", key or "匿名")
            raise

        stale = _engines.get(previous)

    # 出锁再 dispose：dispose 会关空闲连接，不该在锁里做（NullPool 下很轻）
    if stale is not None and stale is not target:
        try:
            stale.dispose()
        except Exception:  # pragma: no cover - dispose 失败不影响正确性
            logger.debug("dispose 旧 engine 失败", exc_info=True)

    _reset_user_scoped_caches()
    logger.info("已切换本地库：%s", _describe_key(key))
    return key


def current_user_key() -> str | None:
    """当前账号目录名（None = 匿名库）。"""
    return user_context.current_user_key()


def _describe_key(key: str | None) -> str:
    return "匿名库" if key is None else f"账号库 {key}"


def _reset_user_scoped_caches() -> None:
    """清掉「按 storage 路径缓存」的进程内单例。

    RAG 的 chroma client / FTS 就绪标记都缓存了「上一次打开的库」，不清掉的话
    换账号后会去搜上一个账号的索引（那是数据泄露，不是性能问题）。
    """
    try:
        from ..services.rag import chroma_store

        for name in ("_reset_client", "_reset"):
            reset = getattr(chroma_store, name, None)
            if callable(reset):
                reset()
        if hasattr(chroma_store, "_ready"):
            chroma_store._ready = False
    except Exception:  # pragma: no cover - 没装 chromadb / 还没导入 rag 都算正常
        logger.debug("重置 RAG 缓存失败", exc_info=True)

    # Files API 的缓存文件也挂在 storage 下（<storage>/files_cache.json），一起重置
    try:
        from . import llm

        if getattr(llm, "_files_api", None) is not None:
            llm._files_api = None
    except Exception:  # pragma: no cover
        logger.debug("重置 Files API 缓存失败", exc_info=True)


# ---- active_user.json ----


def _write_active_marker(key: str | None) -> None:
    path = config.active_user_path
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps({"account_key": key}, ensure_ascii=False), encoding="utf-8"
        )
    except OSError:  # pragma: no cover - 只读盘上不该崩
        logger.warning("写 %s 失败（重启后无法自动恢复账号）", path, exc_info=True)


def read_active_marker() -> str | None:
    """读「上次登录的账号」（没有/读坏了都返回 None）。"""
    path = config.active_user_path
    if not path.is_file():
        return None
    try:
        raw = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not raw:
        return None
    key: object = raw
    if raw.startswith("{"):
        try:
            key = json.loads(raw).get("account_key")
        except (ValueError, AttributeError):
            return None
    if not key:
        return None
    try:
        return user_context.normalize_key(str(key))
    except ValueError:
        logger.warning("active_user.json 里的账号名非法：%r", key)
        return None


def restore_active_user() -> str | None:
    """启动时按 active_user.json 恢复当前库。返回恢复到的 account_key。"""
    key = read_active_marker()
    if key is None:
        return None
    db_file = config.user_dir(key) / "zhishi.db"
    if not db_file.is_file():
        logger.warning("上次的账号库不存在（%s），先回匿名库", db_file)
        return None
    switch_user(key, persist=False)
    return key


# ---- 设备级登录态（本地密码）----


def _clear_anonymous_credentials() -> None:
    """匿名库不该留着 zhixu 凭据。

    留着的后果：退出登录（切回匿名库）之后，``services/sync.py`` 还能从匿名库读到
    上一个账号的 token，定时同步的 ``enqueue_all()`` 就会把匿名数据推到那个账号上
    —— 正是这次要修的泄露。凭据只属于账号库。
    """
    try:
        with _default_engine.begin() as conn:
            tables = {
                r[0]
                for r in conn.execute(
                    text("SELECT name FROM sqlite_master WHERE type='table'")
                ).fetchall()
            }
            if "zhixu_accounts" not in tables:
                return
            removed = conn.execute(text("DELETE FROM zhixu_accounts")).rowcount
        if removed:
            logger.warning(
                "匿名库里有 %s 条残留的 zhixu 凭据，已清掉（凭据只属于账号库）", removed
            )
    except Exception:  # pragma: no cover - 清理失败不该挡住切库
        logger.warning("清理匿名库残留凭据失败", exc_info=True)


def _seed_device_auth(target: Engine) -> None:
    """把设备级登录账号/会话补进账号库。

    本地密码登录是「这台设备」的凭据，不该因为换了云端账号就得重新设密码。
    每次切到账号库都补一次（幂等，只补缺的），这样：
    - 账号库里也有本地账号 → 换账号后仍然能用同一个本地密码登录
    - 切库前建立的会话在账号库里也存在 → 不会莫名其妙被踢下线
    """
    if target is _default_engine:
        return
    try:
        from ..models import AuthSession, AuthUser

        with Session(bind=_default_engine) as src:
            users = [
                (u.id, u.username, u.password_hash, u.is_active, u.created_at, u.updated_at)
                for u in src.query(AuthUser).all()
            ]
            now = datetime.now(timezone.utc).replace(tzinfo=None)
            sessions = [
                (s.token_hash, s.user_id, s.expires_at, s.created_at)
                for s in src.query(AuthSession).all()
                if not (s.expires_at and s.expires_at < now)
            ]
    except Exception:
        logger.debug("读取设备级登录态失败（老库没有 auth 表？）", exc_info=True)
        return
    if not users and not sessions:
        return

    try:
        with Session(bind=target) as dst:
            names = {row[0] for row in dst.query(AuthUser.username).all()}
            for uid, username, pw_hash, active, created, updated in users:
                if username in names:
                    continue
                dst.add(
                    AuthUser(
                        id=uid,
                        username=username,
                        password_hash=pw_hash,
                        is_active=active,
                        created_at=created,
                        updated_at=updated,
                    )
                )
            token_hashes = {row[0] for row in dst.query(AuthSession.token_hash).all()}
            for token_hash, user_id, expires_at, created_at in sessions:
                if token_hash in token_hashes:
                    continue
                dst.add(
                    AuthSession(
                        token_hash=token_hash,
                        user_id=user_id,
                        expires_at=expires_at,
                        created_at=created_at,
                    )
                )
            dst.commit()
    except Exception:
        logger.warning("同步设备级登录态到账号库失败", exc_info=True)


# ---- 建表 / 结构同步 ----


def _engine_db_path(eng: Engine) -> Path | None:
    """engine 对应的 SQLite 文件路径（内存库返回 None）。"""
    try:
        raw = eng.url.database
    except Exception:  # pragma: no cover - 非 sqlite
        return None
    if not raw or raw == ":memory:" or str(raw).startswith("file:"):
        return None
    path = Path(raw)
    return path if path.is_absolute() else (Path.cwd() / path).resolve()


def init_db() -> None:
    """创建当前库的全部 ORM 表，并同步已有 SQLite 表结构。"""
    _init_engine(current_engine())


def _init_engine(eng: Engine) -> None:
    if _is_sqlite:
        db_path = _engine_db_path(eng)
        if db_path is not None:
            db_path.parent.mkdir(parents=True, exist_ok=True)

    import src.models  # noqa: F401  注册所有 model 到 Base.metadata

    Base.metadata.create_all(bind=eng)
    if _is_sqlite:
        _sync_sqlite_schema(eng)
        _relax_legacy_not_null(eng)
        _ensure_quiz_answer_unique(eng)


def _sync_sqlite_schema(eng: Engine) -> None:
    """给已有 SQLite 表补上 ORM 新增列。

    create_all 不会 ALTER 已存在的表；旧库缺列时查询/写入会直接 500。
    """
    insp = inspect(eng)
    existing_tables = set(insp.get_table_names())
    with eng.begin() as conn:
        for table in Base.metadata.sorted_tables:
            if table.name not in existing_tables:
                continue
            db_cols = {c["name"]: c for c in insp.get_columns(table.name)}
            orm_cols = {c.name: c for c in table.columns}
            for name, col in orm_cols.items():
                if name in db_cols:
                    continue
                col_type = col.type.compile(dialect=eng.dialect)
                ddl = f'ALTER TABLE "{table.name}" ADD COLUMN "{name}" {col_type}'
                if col.server_default is not None:
                    ddl += f" DEFAULT {col.server_default.arg}"
                elif not col.nullable:
                    python_default = col.default.arg if (col.default is not None and getattr(col.default, "is_scalar", False)) else None
                    if python_default is False:
                        ddl += " DEFAULT 0"
                    elif python_default is True:
                        ddl += " DEFAULT 1"
                    elif isinstance(python_default, (int, float)):
                        ddl += f" DEFAULT {python_default}"
                    elif isinstance(python_default, str):
                        ddl += f" DEFAULT '{python_default}'"
                conn.execute(text(ddl))

            # 补 ORM 声明了、但旧表没有的索引（ADD COLUMN 不会带索引）
            db_indexes = {ix.get("name") for ix in insp.get_indexes(table.name)}
            for index in table.indexes:
                if index.name and index.name not in db_indexes:
                    conn.execute(CreateIndex(index))


_CONSTRAINT_KEYWORDS = ("primary", "foreign", "unique", "check", "constraint")


def _split_sql_list(body: str) -> list[str]:
    """按顶层逗号切分 DDL 括号内的列/约束定义（忽略括号与引号内的逗号）。"""
    parts: list[str] = []
    buf: list[str] = []
    depth = 0
    quote: str | None = None
    for ch in body:
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            buf.append(ch)
        elif ch == "(":
            depth += 1
            buf.append(ch)
        elif ch == ")":
            depth -= 1
            buf.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf))
    return parts


def _strip_not_null(create_sql: str, columns: set[str]) -> str:
    """在既有 CREATE TABLE 语句中，去掉指定列的 NOT NULL（保留其余原样）。"""
    lparen = create_sql.find("(")
    rparen = create_sql.rfind(")")
    if lparen < 0 or rparen < 0:
        raise ValueError("无法解析建表语句")
    head, body = create_sql[:lparen], create_sql[lparen + 1:rparen]
    rebuilt: list[str] = []
    for part in _split_sql_list(body):
        stripped = part.strip()
        first = stripped.split(None, 1)[0].strip('"[]`').lower() if stripped else ""
        if first in _CONSTRAINT_KEYWORDS:
            rebuilt.append(part)
            continue
        match = re.match(r'\s*["`\[]?(\w+)', part)
        name = match.group(1) if match else ""
        if name in columns:
            part = re.sub(r"\s+NOT\s+NULL\b", "", part, count=1, flags=re.I)
        rebuilt.append(part)
    return head + "(" + ",".join(rebuilt) + ")"


def _rebuild_without_not_null(cur, table: str, columns: set[str]) -> None:
    row = cur.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).fetchone()
    if not row or not row[0]:
        return
    new_sql = _strip_not_null(row[0], columns)
    indexes = [
        r[0]
        for r in cur.execute(
            "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL",
            (table,),
        ).fetchall()
    ]
    col_names = [c[1] for c in cur.execute(f'PRAGMA table_info("{table}")').fetchall()]
    col_list = ", ".join(f'"{c}"' for c in col_names)
    backup = f"__{table}_migrate_old"
    cur.execute(f'DROP TABLE IF EXISTS "{backup}"')
    # legacy_alter_table=ON：重命名时不改写其它表对本表的引用
    cur.execute(f'ALTER TABLE "{table}" RENAME TO "{backup}"')
    cur.execute(new_sql)
    cur.execute(f'INSERT INTO "{table}" ({col_list}) SELECT {col_list} FROM "{backup}"')
    # 先删旧表（连同旧索引名释放），再重建索引，避免索引重名
    cur.execute(f'DROP TABLE "{backup}"')
    for index_sql in indexes:
        cur.execute(index_sql)
    logger.warning("已迁移表 %s：放宽 NOT NULL 列 %s", table, ", ".join(sorted(columns)))


def _relax_legacy_not_null(eng: Engine) -> None:
    """让已有 SQLite 表结构与 ORM 对齐：ORM 可空、但旧库仍 NOT NULL 的列，改为可空。

    create_all 只建新表、_sync_sqlite_schema 只补新列，都无法修改列的 NOT NULL，
    所以模型把列改成可选后，旧库写入 NULL 会直接 500。
    """
    insp = inspect(eng)
    existing = set(insp.get_table_names())
    plan: list[tuple[str, set[str]]] = []
    for table in Base.metadata.sorted_tables:
        if table.name not in existing:
            continue
        db_cols = {c["name"]: c for c in insp.get_columns(table.name)}
        # 旧库可能还有 ORM 未定义的遗留列；重建时按原 DDL 照搬，不受影响
        drift = {
            c.name
            for c in table.columns
            if c.name in db_cols
            and c.nullable
            and db_cols[c.name].get("nullable") is False
            and not c.primary_key
        }
        if drift:
            plan.append((table.name, drift))

    if not plan:
        return

    raw = eng.raw_connection()
    driver = raw.driver_connection
    previous_isolation = driver.isolation_level
    driver.isolation_level = None  # 手动控制事务，便于切换 PRAGMA
    cur = driver.cursor()
    try:
        cur.execute("PRAGMA foreign_keys=OFF")
        cur.execute("PRAGMA legacy_alter_table=ON")
        cur.execute("BEGIN")
        for table_name, columns in plan:
            _rebuild_without_not_null(cur, table_name, columns)
        cur.execute("COMMIT")
    except Exception:
        try:
            cur.execute("ROLLBACK")
        except Exception:
            pass
        logger.exception("SQLite 结构迁移失败，已回滚")
        raise
    finally:
        try:
            cur.execute("PRAGMA legacy_alter_table=OFF")
            cur.execute("PRAGMA foreign_keys=ON")
        finally:
            cur.close()
            driver.isolation_level = previous_isolation
            raw.close()


def _ensure_quiz_answer_unique(eng: Engine) -> None:
    """同一会话同一题只保留一条答题记录，并加唯一索引。

    多端同时提交同一题时，旧实现「先查后插」会插入两行：answered_count 虚高，
    出现「手机刷到 100 题、平板显示 80 题」。这里先清理历史重复（保留最新一条），
    再建唯一索引，从根上避免再插重复。
    """
    try:
        with eng.begin() as conn:
            tables = {
                r[0]
                for r in conn.execute(
                    text("SELECT name FROM sqlite_master WHERE type='table'")
                ).fetchall()
            }
            if "quiz_answers" not in tables:
                return
            removed = conn.execute(
                text(
                    "DELETE FROM quiz_answers WHERE rowid NOT IN ("
                    "  SELECT MAX(rowid) FROM quiz_answers GROUP BY session_id, question_id"
                    ")"
                )
            ).rowcount
            conn.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS uq_quiz_answers_session_question "
                    "ON quiz_answers(session_id, question_id)"
                )
            )
            if removed:
                logger.warning("已清理 %s 条重复答题记录（同会话同题）", removed)
    except Exception:
        logger.exception("答题记录去重/建唯一索引失败")


# ---- 单用户 → 多用户的迁移 ----


#: 设备级表：跟着「这台机器」走，不随账号搬迁（本地密码登录）
_DEVICE_TABLES = {"auth_users", "auth_sessions"}

#: storage 里**不搬**的子项：插件/skill 是设备级安装物，chroma 是可重建的大索引
_STORAGE_SKIP = {"plugins", "skills", "chroma"}


def _content_table_names() -> list[str]:
    """所有「用户数据表」名（依赖顺序：父表在前）。"""
    import src.models  # noqa: F401

    return [t.name for t in Base.metadata.sorted_tables if t.name not in _DEVICE_TABLES]


def has_content(eng: Engine) -> bool:
    """这个库里有没有用户数据（设备级的登录表不算）。"""
    return bool(_content_state(eng))


def _content_state(eng: Engine) -> bool | None:
    """``True`` 有数据 / ``False`` 空 / ``None`` 读不出来（别拿它当「空」用）。"""
    try:
        with eng.connect() as conn:
            for name in reversed(_content_table_names()):
                if conn.execute(text(f'SELECT 1 FROM "{name}" LIMIT 1')).first():
                    return True
    except Exception:
        logger.debug("检查库内容失败", exc_info=True)
        return None
    return False


def _clear_content(eng: Engine) -> int:
    """清空用户数据表（保留设备级登录表），返回删除行数。"""
    removed = 0
    with eng.begin() as conn:
        for name in reversed(_content_table_names()):
            result = conn.execute(text(f'DELETE FROM "{name}"'))
            removed += int(result.rowcount or 0)
    return removed


def _sqlite_copy(src_path: Path, dst_path: Path) -> None:
    """用 SQLite 在线备份 API 复制库文件。

    直接 copy 文件会漏掉 WAL 里还没合并的事务；``Connection.backup`` 读的是
    一致的快照，WAL 里有数据也搬得过去。
    """
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    if dst_path.exists():
        dst_path.unlink()
    src = sqlite3.connect(str(src_path), timeout=15.0)
    try:
        dst = sqlite3.connect(str(dst_path), timeout=15.0)
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()


def _copy_storage_into_user(account_key: str) -> list[str]:
    """把匿名 storage 里的「用户数据」复制到账号 storage，返回复制了哪些子项。"""
    src = config.device_storage_dir
    dst = config.user_storage_dir(account_key)
    copied: list[str] = []
    if not src.is_dir():
        return copied
    dst.mkdir(parents=True, exist_ok=True)
    for item in src.iterdir():
        if item.name in _STORAGE_SKIP:
            continue
        try:
            if item.is_dir():
                shutil.copytree(item, dst / item.name, dirs_exist_ok=True)
            else:
                shutil.copy2(item, dst / item.name)
            copied.append(item.name)
        except OSError:
            logger.warning("复制 storage 子项失败：%s", item, exc_info=True)
    return copied


def adopt_anonymous_data(*, force: bool = False) -> dict:
    """把**匿名库**的数据搬进**当前账号库**（只搬一次，保守：复制 + 清空源）。

    - 只在「账号库没数据」且「匿名库有数据」时搬（``force=True`` 可强制）
    - 搬之前先给匿名库留一份 ``*.pre-multiuser.bak``（SQLite 在线备份）
    - 复制完把匿名库的用户数据清空（保留 auth 表），否则退出登录后还能看到
      上一个账号的数据 —— 那等于没隔离
    - storage 只**复制**不删除源文件（保守，见文档「已知限制」）
    """
    key = user_context.current_user_key()
    if key is None:
        return {"adopted": False, "reason": "当前是匿名库，没有目标账号"}
    if not _is_sqlite:
        return {"adopted": False, "reason": "非 SQLite 数据库不支持按账号隔离"}

    target = current_engine()
    if target is _default_engine:  # pragma: no cover - 理论上不会发生
        return {"adopted": False, "reason": "目标是匿名库"}

    src_path = _engine_db_path(_default_engine)
    dst_path = _engine_db_path(target)
    if src_path is None or dst_path is None:
        return {"adopted": False, "reason": "内存库无法迁移"}
    if not src_path.is_file():
        return {"adopted": False, "reason": "匿名库文件不存在"}
    if not force:
        target_state = _content_state(target)
        if target_state is None:
            # 读不出来 ≠ 空库：宁可不动，也不覆盖可能是好数据的账号库
            return {"adopted": False, "reason": "读不出账号库状态，为安全起见不迁移"}
        if target_state:
            return {"adopted": False, "reason": "账号库已有数据，不覆盖"}
    if not has_content(_default_engine):
        return {"adopted": False, "reason": "匿名库没有数据"}

    backup_path = src_path.with_name(f"{src_path.name}.pre-multiuser.bak")
    if not backup_path.exists():
        _sqlite_copy(src_path, backup_path)
    _sqlite_copy(src_path, dst_path)
    copied = _copy_storage_into_user(key)
    # 存储复制不完整时绝不清理匿名源：宁可留一份重复数据，也不能让源文件凭空消失。
    try:
        source_items = {
            item.name
            for item in config.device_storage_dir.iterdir()
            if item.name not in _STORAGE_SKIP
        } if config.device_storage_dir.is_dir() else set()
    except OSError:
        source_items = set()
    if source_items - set(copied):
        logger.warning(
            "匿名 storage 复制不完整（已复制 %s，源 %s），跳过清理匿名库",
            copied,
            sorted(source_items),
        )
        cleared = 0
    else:
        cleared = _clear_content(_default_engine)
    # 复制过来的是老结构：再跑一遍建表/补列，保证跟当前 ORM 一致
    _init_engine(target)
    logger.warning(
        "已把匿名库数据迁移到账号库 %s（清理源库 %s 行，备份 %s）",
        key,
        cleared,
        backup_path.name,
    )
    return {
        "adopted": True,
        "account_key": key,
        "cleared_rows": cleared,
        "storage_copied": copied,
        "backup": str(backup_path),
    }


def _legacy_account_email() -> str | None:
    """匿名库里「升级前登录过的 zhixu 账号」邮箱。"""
    try:
        with _default_engine.connect() as conn:
            row = conn.execute(
                text("SELECT email FROM zhixu_accounts ORDER BY updated_at DESC LIMIT 1")
            ).first()
    except Exception:
        return None
    if not row:
        return None
    return (row[0] or "").strip() or None


def migrate_legacy_data() -> str | None:
    """启动时跑一次：单用户时代的数据自动搬进「当前 zhixu 账号」的库。

    触发条件（缺一不可）：
    1. 还没有 ``active_user.json``（说明还没多用户化过）
    2. 匿名库里有 zhixu 账号凭据（说明升级前确实登录过 zhixu，数据归属明确）

    返回迁移到的 account_key；没迁移返回 None。
    """
    if not _is_sqlite:
        return None
    if read_active_marker() is not None:
        return None
    email = _legacy_account_email()
    if not email:
        return None

    key = user_context.account_key_for_email(email)
    previous = user_context.current_user_key()
    switch_user(key, persist=False)
    try:
        result = adopt_anonymous_data()
    except Exception:
        logger.exception("单用户数据迁移失败，回退到匿名库")
        switch_user(previous, persist=False)
        return None
    _write_active_marker(key)
    logger.warning("单用户数据已迁移到账号库 %s：%s", key, result)
    return key
