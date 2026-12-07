"""插件数据同步（A1 F6）：push 分组/回执、pull 应用/本地更新胜出。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from src.models.plugin import PluginData, PluginDataOutbox
from src.plugins import data_store, data_sync


def _now():
    return datetime.now(timezone.utc)


def test_table_name():
    assert data_sync.table_name("demo", "words") == "plugin:demo:words"


def test_push_groups_and_clears_written(db, monkeypatch):
    data_store.set_record(db, "demo", "words", "a", {"v": 1})
    data_store.set_record(db, "demo", "words", "b", {"v": 2})

    captured = {}

    def fake_post(path, token, body):
        captured["body"] = body
        return {
            "accepted": 2,
            "written": {"plugin:demo:words": ["a", "b"]},
            "skipped_ids": {},
        }

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(data_sync, "_post", fake_post)

    result = data_sync.push(db)
    assert result["ok"] is True
    assert result["pushed"] == 2
    assert set(captured["body"]["tables"]) == {"plugin:demo:words"}
    assert len(captured["body"]["tables"]["plugin:demo:words"]) == 2
    assert db.query(PluginDataOutbox).count() == 0


def test_push_without_login_is_noop(db, monkeypatch):
    data_store.set_record(db, "demo", "words", "a", {"v": 1})
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: None)
    result = data_sync.push(db)
    assert result == {"ok": False, "reason": "not_logged_in"}
    assert db.query(PluginDataOutbox).count() == 1


def test_push_failure_backs_off(db, monkeypatch):
    data_store.set_record(db, "demo", "words", "a", {"v": 1})

    def boom(*_a, **_kw):
        raise RuntimeError("network down")

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(data_sync, "_post", boom)

    result = data_sync.push(db)
    assert result["ok"] is False
    row = db.query(PluginDataOutbox).one()
    assert row.attempts == 1
    assert row.next_retry_at is not None


def test_pull_applies_remote_rows(db, monkeypatch):
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    now = _now().isoformat().replace("+00:00", "Z")

    def fake_get(path, token, params):
        return {
            "server_time": now,
            "has_more": False,
            "tables": {
                "plugin:demo:words": [
                    {"id": "hello", "updated_at": now, "payload": {"m": "你好"}, "deleted": False}
                ]
            },
        }

    monkeypatch.setattr(data_sync, "_get", fake_get)

    result = data_sync.pull(db)
    assert result["ok"] is True
    assert result["applied"] == 1
    row = db.query(PluginData).filter_by(plugin_id="demo", record_id="hello").one()
    assert '"m": "你好"' in row.payload or '"m":"你好"' in row.payload


def test_pull_delete_marks_tombstone(db, monkeypatch):
    data_store.set_record(db, "demo", "words", "hello", {"m": 1})
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    now = (_now() + timedelta(minutes=1)).isoformat().replace("+00:00", "Z")

    monkeypatch.setattr(
        data_sync,
        "_get",
        lambda *a, **k: {
            "server_time": now,
            "has_more": False,
            "tables": {
                "plugin:demo:words": [{"id": "hello", "updated_at": now, "payload": {}, "deleted": True}]
            },
        },
    )

    result = data_sync.pull(db)
    assert result["deleted"] == 1
    row = db.query(PluginData).filter_by(plugin_id="demo", record_id="hello").one()
    assert row.deleted == 1


def test_pull_keeps_local_newer(db, monkeypatch):
    data_store.set_record(db, "demo", "words", "hello", {"local": True})
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    older = (_now() - timedelta(hours=1)).isoformat().replace("+00:00", "Z")

    monkeypatch.setattr(
        data_sync,
        "_get",
        lambda *a, **k: {
            "server_time": older,
            "has_more": False,
            "tables": {
                "plugin:demo:words": [{"id": "hello", "updated_at": older, "payload": {"remote": True}, "deleted": False}]
            },
        },
    )

    result = data_sync.pull(db)
    assert result["applied"] == 0
    row = db.query(PluginData).filter_by(plugin_id="demo", record_id="hello").one()
    assert "local" in row.payload
