"""卸载插件的连带数据清理（设计 §12.6 / P0-1 / P1-3）。

覆盖：
- 已登录：调云端 ``DELETE /me/plugins/{id}/data``（本机没有的数据也能删）；
- 云端删除失败/未登录：``cloud="pending"``、保留 outbox delete、登记重试，**不谎报**；
- 本地所有账号库 + 匿名库 + 用户 data_dir/state + 设备级目录；
- 清理异常不回「均已删除」；
- 插件代码目录已不存在（uninstall 404）时仍然清数据并幂等返回；
- 设备级待删标记 & 账号级待删队列的生命周期。
"""

from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session as OrmSession

from src.core.config import config
from src.models.plugin import PluginData, PluginDataOutbox, PluginPendingPurge
from src.plugins import data_store, data_sync


@pytest.fixture()
def user_dirs(tmp_path, monkeypatch):
    """隔离所有本地库目录，并默认「未登录」。"""
    monkeypatch.setattr(type(config), "users_root", property(lambda self: tmp_path / "users"))
    monkeypatch.setattr(
        type(config),
        "user_storage_dir",
        lambda self, key: tmp_path / "users" / key / "storage",
    )
    monkeypatch.setattr(
        type(config), "device_storage_dir", property(lambda self: tmp_path / "device")
    )
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: None)
    monkeypatch.setattr(
        data_sync,
        "delete_plugin_data_remote",
        lambda _db, _pid: {"ok": False, "reason": "not_logged_in"},
    )
    return tmp_path


def _make_account_db(tmp_path: Path, key: str, records: int = 1) -> Path:
    db_path = tmp_path / "users" / key / "zhishi.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    engine = create_engine(f"sqlite:///{db_path.as_posix()}")
    from src.core.database import Base

    Base.metadata.create_all(bind=engine)
    with OrmSession(engine) as session:
        for i in range(records):
            session.add(
                PluginData(
                    plugin_id="demo",
                    namespace="words",
                    record_id=f"{key}-{i}",
                    payload='{"v":1}',
                    size_bytes=7,
                    schema_version="",
                    rev=1,
                    deleted=0,
                )
            )
        session.commit()
    engine.dispose()
    return db_path


def _make_plugin_dirs(tmp_path: Path, keys=("user-a",)):
    for key in keys:
        root = tmp_path / "users" / key / "storage" / "plugins" / "demo"
        (root / "data").mkdir(parents=True, exist_ok=True)
        (root / "data" / "cache.bin").write_bytes(b"x")
        (root / "state.json").write_text('{"auth": {"token": "t"}}', encoding="utf-8")
    device = tmp_path / "device" / "plugins" / "demo" / "data"
    device.mkdir(parents=True, exist_ok=True)
    (device / "legacy.txt").write_text("old", encoding="utf-8")


# ---------------------------------------------------------------- 已登录


def test_logged_in_cloud_delete_purges_all_local(db, user_dirs, monkeypatch):
    from src.api.system import _purge_plugin_local_data

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    calls: list[str] = []
    monkeypatch.setattr(
        data_sync,
        "delete_plugin_data_remote",
        lambda _db, pid: (calls.append(pid) or {"ok": True, "deleted": 5}),
    )
    data_store.set_record(db, "demo", "words", "a", {"v": 1})
    data_store.set_record(db, "demo", "ext:question", "q1", {"v": 2})
    data_store.set_record(db, "other", "words", "keep", {"v": 3})
    _make_plugin_dirs(user_dirs)

    stats = _purge_plugin_local_data("demo")
    assert calls == ["demo"]
    assert stats["cloud"] == "deleted"
    assert stats["cloud_deleted"] == 5
    assert stats["records_purged"] == 2
    assert "均已删除" in stats["message"]

    assert db.query(PluginData).filter_by(plugin_id="demo").count() == 0
    assert db.query(PluginDataOutbox).filter_by(plugin_id="demo").count() == 0
    assert db.query(PluginData).filter_by(plugin_id="other").count() == 1
    assert not (user_dirs / "users" / "user-a" / "storage" / "plugins" / "demo").exists()
    assert not (user_dirs / "device" / "plugins" / "demo").exists()
    assert stats["errors"] == []


def test_logged_in_cloud_has_data_unknown_locally_still_deleted(db, user_dirs, monkeypatch):
    """P0-1A：本机没有任何 plugin_data，云端也可能有数据 —— 必须照样调云端删除。"""
    from src.api.system import _purge_plugin_local_data

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    calls: list[str] = []
    monkeypatch.setattr(
        data_sync,
        "delete_plugin_data_remote",
        lambda _db, pid: (calls.append(pid) or {"ok": True, "deleted": 7}),
    )

    stats = _purge_plugin_local_data("demo")
    assert calls == ["demo"]  # 不再断言「本地没数据就不该调云端」
    assert stats["cloud"] == "deleted"
    assert stats["records_purged"] == 0


def test_logged_in_cloud_delete_fails_marks_pending_and_keeps_outbox(
    db, user_dirs, monkeypatch
):
    from src.api.system import _purge_plugin_local_data

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(
        data_sync,
        "delete_plugin_data_remote",
        lambda _db, _pid: {"ok": False, "reason": "network down"},
    )
    data_store.set_record(db, "demo", "words", "a", {"v": 1})

    stats = _purge_plugin_local_data("demo")
    assert stats["cloud"] == "pending"
    assert "待重试" in stats["message"]
    assert "均已删除" not in stats["message"]
    # 本地行删掉，但 outbox 的 delete 事件保留（lead 要求）+ 待重试队列登记
    assert db.query(PluginData).filter_by(plugin_id="demo").count() == 0
    assert [row.op for row in db.query(PluginDataOutbox).filter_by(plugin_id="demo")] == [
        "delete"
    ]
    assert db.query(PluginPendingPurge).filter_by(plugin_id="demo").count() == 1


# ---------------------------------------------------------------- 未登录


def test_logged_out_cleans_all_account_dbs_and_marks_pending(db, user_dirs, monkeypatch):
    from src.api.system import _purge_plugin_local_data

    data_store.set_record(db, "demo", "words", "a", {"v": 1})
    other_db = _make_account_db(user_dirs, "user-b", records=2)
    _make_plugin_dirs(user_dirs, keys=("user-a", "user-b"))

    stats = _purge_plugin_local_data("demo")
    assert stats["cloud"] == "pending"
    assert "登录后重试删除" in stats["message"]
    assert stats["records_purged"] == 3  # 匿名库 1 + user-b 2
    assert stats["pending_queued"] >= 1
    # 匿名库当前会话外已清理，其它账号库也清空
    assert db.query(PluginData).filter_by(plugin_id="demo").count() == 0
    assert other_db.is_file()
    engine = create_engine(f"sqlite:///{other_db.as_posix()}")
    with OrmSession(engine) as session:
        assert session.query(PluginData).filter_by(plugin_id="demo").count() == 0
        assert session.query(PluginPendingPurge).filter_by(plugin_id="demo").count() == 1
    engine.dispose()
    # 设备级标记：等账号登录后补删
    entries = data_store.list_device_plugin_uninstalled()
    assert [e["plugin_id"] for e in entries] == ["demo"]


def test_other_account_db_pending_makes_overall_cloud_pending(db, user_dirs, monkeypatch):
    from src.api.system import _purge_plugin_local_data

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(
        data_sync,
        "delete_plugin_data_remote",
        lambda _db, _pid: {"ok": True, "deleted": 1},
    )
    _make_account_db(user_dirs, "user-b", records=1)

    stats = _purge_plugin_local_data("demo")
    # 当前账号云端删了，但 user-b 的云端数据还没删（要等它登录）→ 整体 pending
    assert stats["cloud"] == "pending"
    assert stats["pending_queued"] >= 1


# ---------------------------------------------------------------- 不谎报 / 404


def test_cleanup_exception_is_not_reported_as_deleted(db, user_dirs, monkeypatch):
    from src.api.system import _purge_plugin_local_data

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(
        data_sync,
        "delete_plugin_data_remote",
        lambda _db, _pid: {"ok": True, "deleted": 1},
    )
    monkeypatch.setattr(
        data_store, "purge_plugin", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("disk"))
    )

    stats = _purge_plugin_local_data("demo")
    assert stats["errors"], "清理异常必须进 errors"
    assert stats["cloud"] == "pending"
    assert "均已删除" not in stats["message"]


def test_uninstall_endpoint_code_dir_missing_still_cleans_data(db, user_dirs, monkeypatch):
    from src.api import system as system_module
    from src.core.errors import AppError
    from src.plugins import external as ext_mod
    from src.plugins.registry import plugin_registry

    monkeypatch.setattr(type(config), "plugins", property(lambda self: {}))
    monkeypatch.setattr(ext_mod, "unload_plugin_modules", lambda _pid: None)

    def raise_404(_pid):
        raise AppError("没有安装这个外部插件", status_code=404)

    monkeypatch.setattr(ext_mod, "uninstall", raise_404)
    monkeypatch.setattr(plugin_registry, "reload", lambda: None)
    monkeypatch.setattr(
        plugin_registry, "status", lambda: {"errors": [], "plugins_dir": ""}
    )
    data_store.set_record(db, "demo", "words", "a", {"v": 1})

    result = system_module.delete_plugin("demo")
    assert result["ok"] is True
    assert result["uninstall"]["removed_code"] is False
    assert result["data_cleanup"]["cloud"] == "pending"  # 未登录
    assert db.query(PluginData).filter_by(plugin_id="demo").count() == 0


# ------------------------------------------------ 待删队列 / 设备标记生命周期


def test_pending_purge_queue_is_retried_and_cleared(db, monkeypatch):
    data_store.enqueue_plugin_purge(db, "demo")
    assert data_store.list_pending_plugin_purges(db) == ["demo"]

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(
        data_sync,
        "delete_plugin_data_remote",
        lambda _db, _pid: {"ok": True, "deleted": 3},
    )
    result = data_sync.process_pending_plugin_purges(db)
    assert result["processed"] == 1
    assert result["processed_ids"] == ["demo"]
    assert data_store.list_pending_plugin_purges(db) == []
    assert db.query(PluginPendingPurge).count() == 0


def test_sync_now_enqueues_device_pending_and_marks_done(db, user_dirs, monkeypatch):
    monkeypatch.setattr(data_sync, "current_user_key", lambda: "user-a")
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    calls: list[str] = []
    monkeypatch.setattr(
        data_sync,
        "delete_plugin_data_remote",
        lambda _db, pid: (calls.append(pid) or {"ok": True, "deleted": 2}),
    )
    monkeypatch.setattr(data_sync, "push", lambda _db: {"ok": True, "pushed": 0, "pending": 0})
    monkeypatch.setattr(
        data_sync, "pull", lambda _db, **k: {"ok": True, "applied": 0, "has_more": False}
    )
    data_store.mark_device_plugin_uninstalled("demo")

    result = data_sync.sync_now(db)
    assert calls == ["demo"]
    assert result["purges"]["processed"] == 1
    entry = data_store.list_device_plugin_uninstalled()[0]
    assert entry["done"] == ["user-a"]
    # 再跑一次不重复调云端
    data_sync.sync_now(db)
    assert calls == ["demo"]


def test_reinstall_clears_pending_purge_and_device_marker(
    db, user_dirs, monkeypatch
):
    data_store.enqueue_plugin_purge(db, "demo")
    data_store.mark_device_plugin_uninstalled("demo")
    data_store.clear_plugin_purge(db, "demo")
    data_store.clear_device_plugin_uninstalled("demo")
    assert data_store.list_pending_plugin_purges(db) == []
    assert data_store.list_device_plugin_uninstalled() == []
