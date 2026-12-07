"""卸载插件的连带数据清理（设计 §12.6 / P1-9）。

覆盖：本地 plugin_data + outbox 清理、data_dir + api.state 目录删除、云端删除
（复用 /sync/push 的 delete 事件）；云端删除失败时保留删除事件等下次 drain。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from src.core.config import config
from src.models.plugin import PluginData, PluginDataOutbox
from src.plugins import data_store, data_sync


@pytest.fixture()
def user_dirs(tmp_path, monkeypatch):
    """把用户级 / 设备级 storage 指到 tmp_path，并假装已登录 user-a。"""
    monkeypatch.setattr("src.core.database.current_user_key", lambda: "user-a")
    monkeypatch.setattr(
        type(config), "user_storage_dir", lambda self, key: tmp_path / "users" / key
    )
    monkeypatch.setattr(
        type(config), "device_storage_dir", property(lambda self: tmp_path / "device")
    )
    user_root = tmp_path / "users" / "user-a" / "plugins" / "demo"
    data_dir = user_root / "data"
    data_dir.mkdir(parents=True)
    (data_dir / "cache.bin").write_bytes(b"x")
    (user_root / "state.json").write_text('{"auth": {"token": "t"}}', encoding="utf-8")
    device_dir = tmp_path / "device" / "plugins" / "demo" / "data"
    device_dir.mkdir(parents=True)
    (device_dir / "legacy.txt").write_text("old", encoding="utf-8")
    return tmp_path


def test_uninstall_purges_local_data_and_dirs(db, user_dirs, monkeypatch):
    from src.api.system import _purge_plugin_local_data

    data_store.set_record(db, "demo", "words", "a", {"v": 1})
    data_store.set_record(db, "demo", "ext:question", "q1", {"v": 2})
    data_store.set_record(db, "other", "words", "keep", {"v": 3})

    pushed = {}

    def fake_push(_db):
        pushed["called"] = True
        return {"ok": True, "pushed": 2, "pending": 0}

    monkeypatch.setattr(data_sync, "push", fake_push)

    stats = _purge_plugin_local_data("demo")
    assert pushed.get("called") is True
    assert stats["cloud"] == "deleted"
    assert stats["records_tombstoned"] == 2
    assert stats["records_purged"] == 2

    # 当前插件的本地数据/outbox 清空，其他插件不受影响
    assert db.query(PluginData).filter_by(plugin_id="demo").count() == 0
    assert db.query(PluginDataOutbox).filter_by(plugin_id="demo").count() == 0
    assert db.query(PluginData).filter_by(plugin_id="other").count() == 1
    assert db.query(PluginDataOutbox).filter_by(plugin_id="other").count() == 1

    # data_dir（含 state.json）与设备级旧目录都被删掉
    assert not (user_dirs / "users" / "user-a" / "plugins" / "demo").exists()
    assert not (user_dirs / "device" / "plugins" / "demo" / "data").exists()


def test_uninstall_keeps_delete_events_when_cloud_push_fails(db, user_dirs, monkeypatch):
    from src.api.system import _purge_plugin_local_data

    data_store.set_record(db, "demo", "words", "a", {"v": 1})
    monkeypatch.setattr(
        data_sync, "push", lambda _db: {"ok": False, "reason": "network down"}
    )

    stats = _purge_plugin_local_data("demo")
    assert stats["cloud"].startswith("queued")
    # 本地数据删掉，但删除事件保留 → 下次 drain 继续把云端删除推上去
    assert db.query(PluginData).filter_by(plugin_id="demo").count() == 0
    outbox = db.query(PluginDataOutbox).filter_by(plugin_id="demo").all()
    assert [row.op for row in outbox] == ["delete"]


def test_uninstall_keeps_delete_events_when_cloud_push_has_pending(db, user_dirs, monkeypatch):
    """一次 push 只推 max_batches 批；还有待推删除事件时不能把 outbox 清掉。"""
    from src.api.system import _purge_plugin_local_data

    data_store.set_record(db, "demo", "words", "a", {"v": 1})
    monkeypatch.setattr(
        data_sync, "push", lambda _db: {"ok": True, "pushed": 200, "pending": 150}
    )

    stats = _purge_plugin_local_data("demo")
    assert stats["cloud"].startswith("queued")
    assert db.query(PluginData).filter_by(plugin_id="demo").count() == 0
    assert db.query(PluginDataOutbox).filter_by(plugin_id="demo").count() == 1


def test_uninstall_pushes_pending_deletes_even_without_live_rows(db, user_dirs, monkeypatch):
    """没有活数据、但 outbox 里还有之前没推成功的删除事件：卸载也要推掉。"""
    from src.api.system import _purge_plugin_local_data

    data_store.set_record(db, "demo", "words", "a", {"v": 1})
    data_store.delete_record(db, "demo", "words", "a")  # 墓碑 + delete 事件
    assert db.query(PluginDataOutbox).filter_by(plugin_id="demo").count() == 1

    pushed = {}
    monkeypatch.setattr(
        data_sync,
        "push",
        lambda _db: pushed.update({"called": True})
        or {"ok": True, "pushed": 1, "pending": 0},
    )
    stats = _purge_plugin_local_data("demo")
    assert pushed.get("called") is True
    assert stats["records_tombstoned"] == 0
    assert stats["cloud"] == "deleted"
    assert db.query(PluginDataOutbox).filter_by(plugin_id="demo").count() == 0


def test_uninstall_without_data_is_noop(db, user_dirs, monkeypatch):
    from src.api.system import _purge_plugin_local_data

    monkeypatch.setattr(
        data_sync,
        "push",
        lambda _db: pytest.fail("没有数据时不应该调用云端删除"),
    )
    stats = _purge_plugin_local_data("demo")
    assert stats["cloud"] == "no_data"
    assert stats["records_purged"] == 0
    # 目录仍然会被清掉
    assert not (user_dirs / "users" / "user-a" / "plugins" / "demo").exists()
