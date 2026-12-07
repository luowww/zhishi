"""插件数据（A1 F5）：读写、校验、墓碑、配额、登录要求、api.state、data_dir 用户级。"""

from __future__ import annotations

import pytest

from src.core.config import config
from src.core.errors import AppError
from src.plugins import data_store
from src.plugins.api import PluginAPI


@pytest.fixture()
def store(db):
    return db


def test_set_get_roundtrip(db):
    data_store.set_record(db, "demo", "words", "hello", {"meaning": "你好"})
    row = data_store.get_record(db, "demo", "words", "hello")
    assert row is not None
    assert row["payload"] == {"meaning": "你好"}
    assert row["rev"] == 1


def test_second_write_bumps_rev(db):
    data_store.set_record(db, "demo", "words", "hello", {"n": 1})
    data_store.set_record(db, "demo", "words", "hello", {"n": 2})
    row = data_store.get_record(db, "demo", "words", "hello")
    assert row["payload"] == {"n": 2}
    assert row["rev"] == 2


def test_invalid_namespace_rejected(db):
    with pytest.raises(AppError) as exc:
        data_store.set_record(db, "demo", "bad namespace!", "x", {})
    assert exc.value.code == "PLUGIN_DATA_INVALID"


def test_payload_over_64kb_rejected(db):
    big = "x" * (data_store.MAX_PAYLOAD_BYTES + 10)
    with pytest.raises(AppError) as exc:
        data_store.set_record(db, "demo", "words", "big", {"text": big})
    assert exc.value.code == "PLUGIN_DATA_TOO_LARGE"


def test_delete_writes_tombstone(db):
    data_store.set_record(db, "demo", "words", "hello", {"a": 1})
    assert data_store.delete_record(db, "demo", "words", "hello") is True

    assert data_store.get_record(db, "demo", "words", "hello") is None
    assert data_store.list_records(db, "demo", "words") == []
    # 墓碑之后还能再写
    data_store.set_record(db, "demo", "words", "hello", {"a": 2})
    assert data_store.get_record(db, "demo", "words", "hello")["payload"] == {"a": 2}


def test_outbox_merges_same_record(db):
    from src.models.plugin import PluginDataOutbox

    data_store.set_record(db, "demo", "words", "hello", {"n": 1})
    data_store.set_record(db, "demo", "words", "hello", {"n": 2})
    rows = db.query(PluginDataOutbox).filter_by(plugin_id="demo", record_id="hello").all()
    assert len(rows) == 1
    assert '"n":2' in (rows[0].payload or "")


def test_list_pagination_cursor(db):
    for i in range(5):
        data_store.set_record(db, "demo", "words", f"w{i}", {"i": i})
    first = data_store.list_records(db, "demo", "words", limit=2)
    assert [r["record_id"] for r in first] == ["w0", "w1"]
    second = data_store.list_records(db, "demo", "words", limit=2, cursor=first[-1]["record_id"])
    assert [r["record_id"] for r in second] == ["w2", "w3"]


def test_plugin_isolation(db):
    data_store.set_record(db, "a", "words", "x", {"v": 1})
    data_store.set_record(db, "b", "words", "x", {"v": 2})
    assert data_store.get_record(db, "a", "words", "x")["payload"] == {"v": 1}
    assert data_store.get_record(db, "b", "words", "x")["payload"] == {"v": 2}


# ---------- api.data / api.state ----------


def _login(monkeypatch, key: str = "user-a"):
    monkeypatch.setattr("src.core.database.current_user_key", lambda: key)


def test_api_data_requires_login(db, monkeypatch):
    monkeypatch.setattr("src.core.database.current_user_key", lambda: None)
    api = PluginAPI("demo", permissions=["plugin_data"])
    with pytest.raises(AppError) as exc:
        api.data.get("words", "hello")
    assert exc.value.code == "PLUGIN_DATA_NOT_LOGGED_IN"


def test_api_data_roundtrip(db, monkeypatch):
    _login(monkeypatch)
    api = PluginAPI("demo", permissions=["plugin_data"])
    api.data.set("words", "hello", {"meaning": "你好"})
    assert api.data.get("words", "hello") == {"meaning": "你好"}
    assert api.data.delete("words", "hello") is True
    assert api.data.get("words", "hello") is None


def test_api_data_requires_permission(db, monkeypatch):
    _login(monkeypatch)
    api = PluginAPI("demo", permissions=[])
    with pytest.raises(AppError) as exc:
        api.data.set("words", "x", {})
    assert exc.value.code == "PLUGIN_PERMISSION_DENIED"


def test_api_state_roundtrip(tmp_path, monkeypatch):
    _login(monkeypatch, "user-a")
    monkeypatch.setattr(
        type(config), "user_storage_dir", lambda self, key: tmp_path / "users" / key
    )
    api = PluginAPI("demo", permissions=["plugin_data"])
    api.state.set("auth", {"token": "t"})
    assert api.state.get("auth") == {"token": "t"}
    api.state.delete("auth")
    assert api.state.get("auth") is None


def test_data_dir_user_scoped(tmp_path, monkeypatch):
    _login(monkeypatch, "user-a")
    monkeypatch.setattr(
        type(config), "user_storage_dir", lambda self, key: tmp_path / "users" / key
    )
    api = PluginAPI("demo", permissions=["storage:write"])
    assert "users" in str(api.data_dir)
    assert api.data_dir.is_dir()

def test_non_dict_payload_rejected(db):
    """zhixu 的 SyncRow.payload 是对象；数组/字符串会让整批 422，必须本地就拦。"""
    with pytest.raises(AppError) as exc:
        data_store.set_record(db, "demo", "words", "bad", [1, 2, 3])
    assert exc.value.code == "PLUGIN_DATA_INVALID"
    assert data_store.get_record(db, "demo", "words", "bad") is None
