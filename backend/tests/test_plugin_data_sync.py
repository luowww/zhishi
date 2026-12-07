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

# ---------- P0 回归：namespace 冒号 / drain / 在途改写 / 合并时间戳 ----------


def test_pull_handles_namespace_with_colon(db, monkeypatch):
    """namespace 允许冒号（ext:question），pull 不能按 3 段硬切丢掉。"""
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    now = _now().isoformat().replace("+00:00", "Z")
    monkeypatch.setattr(
        data_sync,
        "_get",
        lambda *a, **k: {
            "server_time": now,
            "has_more": False,
            "tables": {
                "plugin:demo:ext:question": [
                    {"id": "q1", "updated_at": now, "payload": {"a": 1}, "deleted": False}
                ]
            },
        },
    )

    result = data_sync.pull(db)
    assert result["applied"] == 1
    row = db.query(PluginData).filter_by(plugin_id="demo", namespace="ext:question").one()
    assert row.record_id == "q1"


def test_push_drains_more_than_one_batch(db, monkeypatch):
    for i in range(250):
        data_store.set_record(db, "demo", "words", f"w{i}", {"i": i})

    def fake_post(path, token, body):
        written = {name: [row["id"] for row in rows] for name, rows in body["tables"].items()}
        return {"accepted": sum(len(v) for v in written.values()), "written": written, "skipped_ids": {}}

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(data_sync, "_post", fake_post)

    result = data_sync.push(db)
    assert result["ok"] is True
    assert result["pushed"] == 250
    assert db.query(PluginDataOutbox).count() == 0


def test_inflight_rewrite_not_deleted(db, monkeypatch):
    """push 在途时同一个 key 又被写：新版本必须留在 outbox，不能被旧回执删掉。"""
    data_store.set_record(db, "demo", "words", "k", {"v": 1})

    def fake_post(path, token, body):
        # 模拟「请求在途时插件又写了一次」
        row = db.query(PluginDataOutbox).filter_by(record_id="k").one()
        row.payload = '{"v":2}'
        row.created_at = row.created_at
        db.commit()
        return {"accepted": 1, "written": {"plugin:demo:words": ["k"]}, "skipped_ids": {}}

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(data_sync, "_post", fake_post)

    data_sync.push(db)
    row = db.query(PluginDataOutbox).filter_by(record_id="k").one()
    assert row.payload == '{"v":2}'


def test_outbox_merge_refreshes_timestamp(db):
    """合并写入必须刷新 created_at，否则 LWW 时间戳停在第一次写入。"""
    import time

    data_store.set_record(db, "demo", "words", "k", {"v": 1})
    first = db.query(PluginDataOutbox).filter_by(record_id="k").one().created_at
    time.sleep(0.01)
    data_store.set_record(db, "demo", "words", "k", {"v": 2})
    second = db.query(PluginDataOutbox).filter_by(record_id="k").one().created_at
    assert second > first
    assert '"v":2' in db.query(PluginDataOutbox).filter_by(record_id="k").one().payload


# ---------- P1-7：pull 游标必须是单调 seq（旧服务端回退时间游标） ----------


def _seq_payload(ids, *, next_seq, has_more=False, schema_version="", updated_at=None):
    ts = updated_at or _now().isoformat().replace("+00:00", "Z")
    return {
        "has_more": has_more,
        "next_seq": next_seq,
        "server_time": ts,
        "tables": {
            "plugin:demo:words": [
                {
                    "id": rid,
                    "updated_at": ts,
                    "payload": {"id": rid},
                    "deleted": False,
                    "schema_version": schema_version,
                }
                for rid in ids
            ]
        },
    }


def test_pull_uses_seq_cursor_and_persists_it(db, monkeypatch):
    calls = []

    def fake_get(path, token, params):
        calls.append(dict(params))
        if len(calls) == 1:
            return _seq_payload(["a"], next_seq=11)
        return _seq_payload(["b"], next_seq=12)

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(data_sync, "_get", fake_get)

    first = data_sync.pull(db)
    assert first["mode"] == "seq"
    assert first["applied"] == 1
    assert first["last_seq"] == 11
    assert calls[0]["since_seq"] == 0

    second = data_sync.pull(db)
    assert second["last_seq"] == 12
    assert calls[1]["since_seq"] == 11
    assert db.query(PluginData).filter_by(record_id="b").count() == 1


def test_pull_falls_back_to_time_cursor_on_old_server(db, monkeypatch):
    """客户端先升级、服务端还没 seq 时：忽略 since_seq，继续用 server_time。"""
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    now = _now().isoformat().replace("+00:00", "Z")
    monkeypatch.setattr(
        data_sync,
        "_get",
        lambda *a, **k: {
            "server_time": now,
            "has_more": False,
            "tables": {
                "plugin:demo:words": [
                    {"id": "old", "updated_at": now, "payload": {"v": 1}}
                ]
            },
        },
    )

    result = data_sync.pull(db)
    assert result["mode"] == "time"
    assert result["applied"] == 1
    assert result["last_seq"] is None
    from src.models.sync import SyncState

    state = db.get(SyncState, data_sync.STATE_TABLE)
    assert state is not None and state.last_pull_at is not None
    # 下一次请求同时带 since（时间）和 since_seq（被旧服务端忽略）
    result2 = data_sync.pull(db)
    assert result2["mode"] == "time"


def test_pull_seq_has_more_continues(db, monkeypatch):
    calls = []

    def fake_get(path, token, params):
        calls.append(dict(params))
        if len(calls) == 1:
            return _seq_payload(["a"], next_seq=500, has_more=True)
        return _seq_payload(["b"], next_seq=501, has_more=False)

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(data_sync, "_get", fake_get)

    result = data_sync.pull(db)
    assert result["rounds"] == 2
    assert result["applied"] == 2
    assert result["has_more"] is False
    assert calls[1]["since_seq"] == 500


def test_pull_batches_local_lookup_instead_of_n_plus_one(db, monkeypatch):
    """P2-15：250 行 pull 不应发 250 次 SELECT，按块批量查已有记录。"""
    from sqlalchemy import event

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    remote = _seq_payload(
        [f"r{i}" for i in range(250)], next_seq=250, has_more=False
    )
    monkeypatch.setattr(data_sync, "_get", lambda *a, **k: remote)

    engine = db.get_bind()
    statements = []

    def before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        # 只数对 plugin_data 的查询（plugin_data_sync_state 也要排除）
        if "FROM plugin_data " in statement and "COUNT" not in statement.upper():
            statements.append(statement)

    event.listen(engine, "before_cursor_execute", before_cursor_execute)
    try:
        result = data_sync.pull(db)
    finally:
        event.remove(engine, "before_cursor_execute", before_cursor_execute)
    assert result["applied"] == 250
    # 250 行 / 每块 100 行 = 3 次批量查询（远小于 N+1 的 250 次）
    assert len(statements) <= 4, f"pull 对 plugin_data 发了 {len(statements)} 次查询"


def test_pull_restores_schema_version(db, monkeypatch):
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    remote = _seq_payload(["sv"], next_seq=3, schema_version="1.4.0")
    monkeypatch.setattr(data_sync, "_get", lambda *a, **k: remote)

    data_sync.pull(db)
    row = db.query(PluginData).filter_by(record_id="sv").one()
    assert row.schema_version == "1.4.0"


def test_push_sends_schema_version_and_base_rev(db, monkeypatch):
    from src.models.plugin import PluginData

    data_store.set_record(db, "demo", "words", "sv", {"v": 1}, schema_version="1.4.0")
    # 再写一次提高 rev，让 outbox.base_rev 反映本地修订号
    data_store.set_record(db, "demo", "words", "sv", {"v": 2}, schema_version="1.4.0")
    captured = {}

    def fake_post(path, token, body):
        captured["body"] = body
        row = next(iter(body["tables"].values()))[0]
        return {
            "accepted": 1,
            "written": {"plugin:demo:words": [row["id"]]},
            "skipped_ids": {},
        }

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(data_sync, "_post", fake_post)
    result = data_sync.push(db)
    assert result["pushed"] == 1

    row = next(iter(captured["body"]["tables"].values()))[0]
    assert row["schema_version"] == "1.4.0"
    local = db.query(PluginData).filter_by(record_id="sv").one()
    # outbox.base_rev 记录的是本地第几次修订（写入时 +1 后的 rev）
    assert int(row["base_rev"]) == int(local.rev)


def test_pull_delete_zeroes_tombstone_payload(db, monkeypatch):
    data_store.set_record(db, "demo", "words", "gone", {"v": 1})
    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    now = (_now() + timedelta(minutes=1)).isoformat().replace("+00:00", "Z")
    monkeypatch.setattr(
        data_sync,
        "_get",
        lambda *a, **k: {
            "next_seq": 7,
            "has_more": False,
            "tables": {
                "plugin:demo:words": [
                    {"id": "gone", "updated_at": now, "payload": {}, "deleted": True}
                ]
            },
        },
    )

    data_sync.pull(db)
    row = db.query(PluginData).filter_by(record_id="gone").one()
    assert row.deleted == 1
    assert row.payload == ""
    assert row.size_bytes == 0


def test_sync_now_continues_until_has_more_false(db, monkeypatch):
    pages = [
        _seq_payload(["p1"], next_seq=1, has_more=True),
        _seq_payload(["p2"], next_seq=2, has_more=False),
    ]

    def fake_get(path, token, params):
        return pages.pop(0) if pages else _seq_payload([], next_seq=2)

    monkeypatch.setattr(data_sync, "_access_token", lambda _db: "token")
    monkeypatch.setattr(data_sync, "_get", fake_get)
    monkeypatch.setattr(
        data_sync, "_post", lambda *a, **k: {"written": {}, "skipped_ids": {}}
    )

    result = data_sync.sync_now(db)
    assert result["pull"]["applied"] == 2
    assert result["pull"]["has_more"] is False
    assert db.query(PluginData).count() == 2

