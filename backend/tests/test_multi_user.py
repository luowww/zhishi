"""客户端多用户隔离（B 方案：每个 zhixu 账号一个本地库）的回归测试。

覆盖：
- ``switch_user`` 切库后数据隔离（A 的笔记 B 看不到）
- ``SessionLocal()`` 跟着切（全项目 70+ 处调用一行都不用改，靠的就是它）
- ``storage`` / ``config.storage_dir`` 跟着切（插件目录例外，是设备级）
- 切回匿名库
- 并发安全（切库时正在跑的 Session 不会崩；多线程切换不炸）
- 登录/退出把库切对（``services/zhixu_auth``）
- ``active_user.json`` 持久化 + 重启恢复
- 匿名库 → 账号库的迁移（copy + 清空源 + .bak 备份）
"""

from __future__ import annotations

import threading
import uuid
from contextlib import contextmanager

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

from src.core import database
from src.core import user_context
from src.core.config import config
from src.core.database import (
    SessionLocal,
    adopt_anonymous_data,
    current_engine,
    current_user_key,
    default_engine,
    migrate_legacy_data,
    read_active_marker,
    restore_active_user,
    switch_user,
)
from src.core.storage import storage
from src.core.user_context import account_key_for_email
from src.models import Document, UserNote, ZhixuAccount
from src.services.zhixu_auth import clear_account, get_account, save_account


# ---- 工具 ----


@pytest.fixture()
def users() -> dict[str, str]:
    """每个用例用全新的账号 key：账号库是磁盘文件，会跨用例留着。"""
    tag = uuid.uuid4().hex[:8]
    return {
        "a": account_key_for_email(f"a-{tag}@example.com"),
        "b": account_key_for_email(f"b-{tag}@example.com"),
        "email_a": f"a-{tag}@example.com",
        "email_b": f"b-{tag}@example.com",
    }


@pytest.fixture(autouse=True)
def _clean_active_marker():
    """每个用例开始前清掉 active_user.json（用例之间别互相影响）。"""
    config.active_user_path.unlink(missing_ok=True)
    yield


def _note_count() -> int:
    with SessionLocal() as db:
        return db.query(UserNote).count()


def _add_note(note_id: str, title: str) -> None:
    with SessionLocal() as db:
        db.add(UserNote(id=note_id, title=title, content_md=f"{title} 的正文"))
        db.commit()


@contextmanager
def _request_db():
    """模拟 FastAPI 的 ``Depends(get_db)``：延迟绑定到「用到时的当前库」的会话。"""
    gen = database.get_db()
    db = next(gen)
    try:
        yield db
    finally:
        try:
            next(gen)
        except StopIteration:
            pass


def _user_db_file(key: str):
    return config.user_dir(key) / "zhishi.db"


# ---- 1. 切库后的数据隔离 ----


def test_switch_user_isolates_notes(users):
    switch_user(users["a"])
    _add_note("note-a", "A 的笔记")
    assert _note_count() == 1
    assert _user_db_file(users["a"]).is_file()

    switch_user(users["b"])
    assert _note_count() == 0, "B 看到了 A 的笔记 —— 隔离失败"
    _add_note("note-b", "B 的笔记")
    assert _note_count() == 1
    assert _user_db_file(users["b"]).is_file()
    assert _user_db_file(users["a"]) != _user_db_file(users["b"])

    switch_user(users["a"])
    with SessionLocal() as db:
        assert {n.id for n in db.query(UserNote).all()} == {"note-a"}


def test_user_db_lives_under_users_dir(users):
    switch_user(users["a"])
    assert _user_db_file(users["a"]).parent.parent.parent == config.users_root.parent
    assert config.user_dir(users["a"]).parent == config.users_root


# ---- 2. SessionLocal() 跟着切 ----


def test_session_local_follows_current_user(users):
    switch_user(users["a"])
    a_engine = current_engine()
    assert a_engine is not default_engine()

    session_a = SessionLocal()
    try:
        assert session_a.get_bind() is a_engine
    finally:
        session_a.close()

    switch_user(users["b"])
    # 切完之后新建的会话跟着走
    session_b = SessionLocal()
    try:
        assert session_b.get_bind() is current_engine()
        assert session_b.get_bind() is not a_engine
    finally:
        session_b.close()


def test_session_local_writes_go_to_current_db(users):
    switch_user(users["a"])
    _add_note("note-a", "A")
    switch_user(users["b"])
    _add_note("note-b", "B")

    # 两个库各有一条，互不干扰
    switch_user(users["a"])
    assert _note_count() == 1
    switch_user(users["b"])
    assert _note_count() == 1


# ---- 3. storage 跟着切 ----


def test_storage_follows_current_user(users):
    switch_user(users["a"])
    assert storage.base == config.user_storage_dir(users["a"])
    storage.save_upload("a.png", b"AAA")
    assert (config.user_storage_dir(users["a"]) / "uploads" / "a.png").is_file()

    switch_user(users["b"])
    assert storage.base == config.user_storage_dir(users["b"])
    assert storage.read_upload("a.png") is None, "B 读到了 A 的上传文件"

    switch_user(None)
    assert storage.base == config.device_storage_dir
    assert storage.read_upload("a.png") is None


def test_plugins_and_skills_stay_device_level(users):
    """插件/skill 是「装在这台机器上的东西」，换账号不该消失。"""
    device_plugins = config.plugins_dir
    switch_user(users["a"])
    assert config.plugins_dir == device_plugins
    assert config.plugins_dir == config.device_storage_dir / "plugins"


# ---- 4. 切回匿名库 ----


def test_switch_back_to_anonymous(users):
    switch_user(users["a"])
    _add_note("note-a", "A")
    assert current_user_key() == users["a"]

    switch_user(None)
    assert current_user_key() is None
    assert current_engine() is default_engine()
    assert _note_count() == 0
    assert read_active_marker() is None
    assert storage.base == config.device_storage_dir


# ---- 5. 并发安全 ----


def test_inflight_session_survives_switch(users):
    """切库时正在跑的 Session 不会崩：它继续读写「切走之前」那个库。"""
    switch_user(users["a"])
    session = SessionLocal()
    try:
        session.add(UserNote(id="note-a", title="A", content_md="A"))
        session.commit()

        switch_user(users["b"])  # 这一步会 dispose A 的 engine

        # 老会话还在 A 的库上：不报错，读到的仍是 A 的数据
        assert session.query(UserNote).count() == 1
        # 新会话已经在新库上
        with SessionLocal() as fresh:
            assert fresh.query(UserNote).count() == 0
    finally:
        session.close()


def test_switch_user_is_thread_safe(users):
    errors: list[BaseException] = []

    def worker(key: str | None) -> None:
        try:
            for _ in range(6):
                switch_user(key)
                with SessionLocal() as db:
                    db.execute(text("SELECT 1"))
        except BaseException as exc:  # noqa: BLE001 - 收集起来给主线程断言
            errors.append(exc)

    keys = [users["a"], users["b"], None]
    threads = [threading.Thread(target=worker, args=(k,)) for k in keys]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)

    assert not errors, errors
    assert all(not t.is_alive() for t in threads)


# ---- 6. 登录 / 退出切库（services/zhixu_auth）----


def test_save_account_switches_to_account_db(users):
    # 走生产路径：api/auth.py 拿到的是 get_db 的「延迟绑定」会话
    with _request_db() as db:
        save_account(
            db,
            email=users["email_a"],
            access_token="tok-a",
            base_url="http://zhixu.test",
        )

    assert current_user_key() == users["a"]
    assert current_engine() is not default_engine()
    # 凭据必须落在账号库（同步只认当前库）
    with SessionLocal() as db:
        account = get_account(db)
        assert account is not None
        assert account.access_token == "tok-a"
    # 匿名库不留凭据（否则退出登录后同步会把匿名数据推到那个账号）
    with Session(bind=default_engine()) as db_default:
        assert db_default.query(ZhixuAccount).count() == 0


def test_login_session_is_valid_in_middleware(users):
    """登录（切库）之后，中间件用 `SessionLocal()` + `resolve_session` 能认出会话。

    这条链路真实存在：`main._auth_guard` 每个请求都新建 `SessionLocal()` 校验 Cookie。
    """
    from src.services import auth as auth_service

    with _request_db() as db:  # = 登录接口里那个 db
        save_account(
            db,
            email=users["email_a"],
            access_token="tok-a",
            base_url="http://zhixu.test",
        )
        user = auth_service.create_user(db, f"owner-{uuid.uuid4().hex[:6]}", "pw123456")
        token = auth_service.create_session(db, user)

    with SessionLocal() as mw:  # = 中间件
        assert auth_service.resolve_session(mw, token) is not None


def test_save_account_writes_credential_even_for_stale_session(users):
    """调用方传了「已经绑在旧库上」的会话时，凭据也会补进当前库。

    同步只认当前库，凭据缺了就等于没登录（而且旧库的 token 会被拿去推数据）。
    """
    with SessionLocal() as db:  # 这个会话在切库前就绑在匿名库上了
        save_account(
            db,
            email=users["email_a"],
            access_token="tok-a",
            base_url="http://zhixu.test",
        )
    assert current_user_key() == users["a"]
    with SessionLocal() as db:
        assert get_account(db).access_token == "tok-a"


def test_logout_clears_leftover_credential_in_anonymous_db(users):
    """匿名库里的残留凭据在切回匿名时被清掉（防止同步推到上一个账号）。"""
    with SessionLocal() as db:  # 匿名库
        db.add(
            ZhixuAccount(
                user_id=1,
                email=users["email_a"],
                access_token="tok-old",
                base_url="http://x",
            )
        )
        db.commit()
    switch_user(users["a"])
    switch_user(None)
    with SessionLocal() as db:
        assert db.query(ZhixuAccount).count() == 0


def test_clear_account_returns_to_anonymous(users):
    with _request_db() as db:
        save_account(
            db,
            email=users["email_a"],
            access_token="tok-a",
            base_url="http://zhixu.test",
        )
    assert current_user_key() == users["a"]

    with SessionLocal() as db:
        removed = clear_account(db)
    assert removed == 1
    assert current_user_key() is None
    with SessionLocal() as db:
        assert get_account(db) is None


def test_save_account_for_another_email_switches_again(users):
    """换账号：token 换人 + 本地库也换人（这就是原 bug 的修复点）。"""
    with _request_db() as db:
        save_account(db, email=users["email_a"], access_token="tok-a", base_url="http://x")
    _add_note("note-a", "A")

    with _request_db() as db:
        save_account(db, email=users["email_b"], access_token="tok-b", base_url="http://x")

    assert current_user_key() == users["b"]
    with SessionLocal() as db:
        assert get_account(db).access_token == "tok-b"
    assert _note_count() == 0, "换账号后还看得到上一个账号的笔记"

    switch_user(users["a"])
    with SessionLocal() as db:
        assert get_account(db).access_token == "tok-a"
    assert _note_count() == 1


def test_same_email_new_remote_account_resets_local_data(users):
    """同一邮箱注销后重新注册（远程 id 变化）→ 新账号不能继承旧本地数据。"""
    with _request_db() as db:
        save_account(
            db,
            email=users["email_a"],
            access_token="tok-old",
            base_url="http://zhixu.test",
            remote_user_id="remote-1001",
        )
    _add_note("old-note", "旧账号数据")
    assert _note_count() == 1

    with _request_db() as db:
        save_account(
            db,
            email=users["email_a"],
            access_token="tok-new",
            base_url="http://zhixu.test",
            remote_user_id="remote-2002",
        )

    assert current_user_key() == users["a"]
    assert _note_count() == 0, "新远程账号不应看到旧本地账号的数据"
    backups = list(config.users_root.glob(f"{users['a']}.bak-remote-*"))
    assert backups, "旧本地数据应被备份而不是直接删掉"
    with SessionLocal() as db:
        assert get_account(db).access_token == "tok-new"


# ---- 7. active_user.json：重启后回到同一个库 ----


def test_local_session_works_after_switch(users):
    """切库后中间件（SessionLocal）还能认出登录会话 —— 设备级登录态跟着切。"""
    from src.services import auth as auth_service

    with Session(bind=default_engine()) as s:  # 设备库（匿名库）里的本地账号
        user = auth_service.create_user(s, "owner", "pw123456")
        token = auth_service.create_session(s, user)

    switch_user(users["a"])
    with SessionLocal() as db:  # 中间件就是这么校验会话的
        resolved = auth_service.resolve_session(db, token)
    assert resolved is not None
    assert resolved.username == "owner"


def test_active_marker_persisted_and_restored(users):
    switch_user(users["a"])
    assert read_active_marker() == users["a"]
    assert config.active_user_path.is_file()

    # 模拟「进程重启」：内存里的当前用户没了，但标记文件还在
    user_context.set_user_key(None)
    assert current_user_key() is None

    assert restore_active_user() == users["a"]
    assert current_user_key() == users["a"]


def test_switch_back_clears_marker(users):
    switch_user(users["a"])
    assert read_active_marker() == users["a"]
    switch_user(None)
    assert read_active_marker() is None


def test_restore_ignores_missing_db(users):
    config.active_user_path.write_text('{"account_key": "deadbeefdeadbeef"}', encoding="utf-8")
    assert restore_active_user() is None
    assert current_user_key() is None


# ---- 8. 迁移：匿名库 → 账号库 ----


def test_adopt_anonymous_data_copies_and_clears(users, db):  # noqa: ARG001 - db 造匿名数据
    assert database.has_content(default_engine()) is True

    switch_user(users["a"])
    result = adopt_anonymous_data()

    assert result["adopted"] is True
    assert result["account_key"] == users["a"]
    # 数据搬过去了
    with SessionLocal() as s:
        assert s.query(Document).count() == 1
    # 匿名库被清空（留着的话退出登录还能看到上一个账号的数据）
    assert database.has_content(default_engine()) is False
    # 留了备份
    assert result["backup"].endswith(".pre-multiuser.bak")


def test_adopt_anonymous_data_skips_non_empty_account(users):
    switch_user(users["a"])
    _add_note("note-a", "A")
    result = adopt_anonymous_data()
    assert result["adopted"] is False
    assert "已有数据" in result["reason"]


def test_migrate_legacy_data_from_anonymous_db(users, db):  # noqa: ARG001 - db 造匿名数据
    """升级路径：匿名库里挂着 zhixu 账号 + 有数据 → 自动搬进账号库。"""
    email = users["email_a"]
    with SessionLocal() as s:
        s.add(
            ZhixuAccount(
                user_id=1, email=email, access_token="tok-legacy", base_url="http://x"
            )
        )
        s.commit()
    config.active_user_path.unlink(missing_ok=True)

    key = migrate_legacy_data()

    assert key == account_key_for_email(email)
    assert current_user_key() == key
    with SessionLocal() as s:
        assert s.query(ZhixuAccount).count() == 1
        assert get_account(s).access_token == "tok-legacy"
        assert s.query(Document).count() == 1
    assert database.has_content(default_engine()) is False
    assert read_active_marker() == key
    # 再跑一次不该重复搬（标记已经在）
    assert migrate_legacy_data() is None


def test_migrate_legacy_data_noop_without_account(db):  # noqa: ARG001 - 只要匿名数据
    assert migrate_legacy_data() is None
    assert current_user_key() is None
    assert database.has_content(default_engine()) is True
