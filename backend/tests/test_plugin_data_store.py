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


# ---------- P2-15 配额：size_bytes 增量维护 + 覆盖索引 ----------


def test_size_bytes_column_matches_payload(db):
    from src.models.plugin import PluginData

    data_store.set_record(db, "demo", "words", "a", {"text": "你好"})
    data_store.set_record(db, "demo", "words", "b", {"n": 1})
    rows = db.query(PluginData).filter_by(plugin_id="demo").all()
    for row in rows:
        assert row.size_bytes == len(row.payload.encode("utf-8"))
    expected = sum(len(r.payload.encode("utf-8")) for r in rows)
    assert data_store._plugin_size(db, "demo") == expected


def test_legacy_rows_backfilled_before_quota_check(db):
    """升级前的行（size_bytes=0）第一次写该插件时按 SQL 回填，配额统计才准。"""
    from src.models.plugin import PluginData

    db.add(
        PluginData(
            plugin_id="legacy",
            namespace="words",
            record_id="old",
            payload='{"x":1}',
            size_bytes=0,
            schema_version="",
            rev=1,
            updated_at=_now_iso(),
            deleted=0,
        )
    )
    db.commit()

    data_store.set_record(db, "legacy", "words", "new", {"y": 2})
    rows = db.query(PluginData).filter_by(plugin_id="legacy").all()
    assert len(rows) == 2
    assert all(int(row.size_bytes) > 0 for row in rows)
    expected = sum(len(row.payload.encode("utf-8")) for row in rows)
    assert data_store._plugin_size(db, "legacy") == expected


def test_overwrite_does_not_double_count_quota(db):
    data_store.set_record(db, "demo", "words", "a", {"text": "x" * 100})
    before = data_store._plugin_size(db, "demo")
    data_store.set_record(db, "demo", "words", "a", {"text": "y" * 50})
    after = data_store._plugin_size(db, "demo")
    assert after < before
    assert after == len(b'{"text":"' + b"y" * 50 + b'"}')


def test_delete_tombstone_reclaims_quota(db):
    """墓碑 payload 归零：删掉的数据立刻腾出配额（P2-16）。"""
    data_store.set_record(db, "demo", "words", "a", {"text": "x" * 1000})
    assert data_store._plugin_size(db, "demo") > 0
    data_store.delete_record(db, "demo", "words", "a")
    assert data_store._plugin_size(db, "demo") == 0
    # 删完还能继续写满配额，不会被"看不见的墓碑"卡死
    data_store.set_record(db, "demo", "words", "b", {"ok": True})


def test_plugin_size_query_does_not_load_payload(db):
    """P2-15 的结构性修复：配额统计走 size_bytes 聚合，不再把 payload 拉回内存。"""
    from sqlalchemy import event

    data_store.set_record(db, "demo", "words", "a", {"v": 1})
    data_store.set_record(db, "demo", "words", "b", {"v": 2})

    statements = []
    engine = db.get_bind()

    def before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", before_cursor_execute)
    try:
        data_store.set_record(db, "demo", "words", "a", {"v": 3})  # 覆盖写：要算配额
    finally:
        event.remove(engine, "before_cursor_execute", before_cursor_execute)

    joined = "\n".join(statements).lower()
    assert "sum(plugin_data.size_bytes)" in joined
    assert "sum(plugin_data.payload" not in joined
    # 不再逐行把所有 payload 选回 Python
    assert "select plugin_data.namespace, plugin_data.record_id, plugin_data.payload" not in joined


def test_plugin_size_write_cost_does_not_grow_with_rows(db):
    """P2-15：5000 行时写入因配额统计多出来的成本 <10ms。

    旧实现每次写都 `SELECT plugin_id, namespace, payload ... 全部行` 再在 Python 里
    求和（5000 行 × ~10B payload 实测 20~30ms）；新实现只 SUM 覆盖索引里的
    size_bytes。这里用「空插件 vs 5000 行插件」交替测单次写，取中位数差值：
    - 与机器瞬时负载无关（两个测量交替进行、负载同时影响）
    - 与 WAL checkpoint / 连接池等固定成本无关（差值把它们抵消掉）
    """
    import sqlite3
    import time

    from src.models.plugin import PluginData

    base = _now_iso()
    rows = [
        PluginData(
            plugin_id="big",
            namespace="words",
            record_id=f"w{i}",
            payload='{"i":%d}' % i,
            size_bytes=len(('{"i":%d}' % i).encode("utf-8")),
            schema_version="",
            rev=1,
            updated_at=base,
            deleted=0,
        )
        for i in range(5000)
    ]
    db.add_all(rows)
    db.commit()
    # 预热（触发旧库 size_bytes 回填探测 / 惰性清理节流）
    data_store.set_record(db, "big", "words", "warm", {"w": 1})
    data_store.set_record(db, "small", "words", "warm", {"w": 1})

    db_path = db.get_bind().url.database
    keeper = sqlite3.connect(str(db_path), check_same_thread=False)
    keeper.execute("PRAGMA journal_mode=WAL")
    big_samples = []
    small_samples = []
    try:
        for i in range(9):
            start = time.perf_counter()
            data_store.set_record(db, "small", "words", f"s{i}", {"i": i})
            small_samples.append(time.perf_counter() - start)

            start = time.perf_counter()
            data_store.set_record(db, "big", "words", f"p{i}", {"i": i})
            big_samples.append(time.perf_counter() - start)
    finally:
        keeper.close()

    big_samples.sort()
    small_samples.sort()
    big_median = big_samples[len(big_samples) // 2]
    small_median = small_samples[len(small_samples) // 2]
    extra = big_median - small_median
    assert extra < 0.010, (
        f"5000 行时单次写比空插件多 {extra * 1000:.2f}ms（>10ms），"
        f"big={big_median * 1000:.2f}ms small={small_median * 1000:.2f}ms"
    )
    # 写路径本身也不能退化成一个数量级（本机含连接开销约 5~20ms，给足余量）
    assert big_median < 0.200, (
        f"5000 行时单次写中位数 {big_median * 1000:.2f}ms，明显异常"
    )


def _now_iso():
    from datetime import datetime, timezone

    return datetime.now(timezone.utc)


# ---------- 墓碑 30 天物理清理（契约 §2） ----------


def test_purge_tombstones_removes_only_old_tombstones(db):
    from datetime import timedelta

    from src.models.plugin import PluginData

    data_store.set_record(db, "demo", "words", "old", {"v": 1})
    data_store.delete_record(db, "demo", "words", "old")
    data_store.set_record(db, "demo", "words", "fresh", {"v": 2})
    data_store.delete_record(db, "demo", "words", "fresh")
    data_store.set_record(db, "demo", "words", "alive", {"v": 3})

    # 把 old 的墓碑时间调到 31 天前
    row = db.query(PluginData).filter_by(record_id="old").one()
    row.updated_at = _now_iso() - timedelta(days=31)
    db.commit()

    removed = data_store.purge_tombstones(db)
    assert removed == 1
    assert db.query(PluginData).filter_by(record_id="old").count() == 0
    # 未到期的墓碑、活数据都保留
    assert db.query(PluginData).filter_by(record_id="fresh").count() == 1
    assert db.query(PluginData).filter_by(record_id="alive").count() == 1


def test_lazy_tombstone_purge_is_throttled(db):
    from datetime import timedelta

    from src.models.plugin import PluginData

    data_store.set_record(db, "demo", "words", "old", {"v": 1})
    data_store.delete_record(db, "demo", "words", "old")
    row = db.query(PluginData).filter_by(record_id="old").one()
    row.updated_at = _now_iso() - timedelta(days=31)
    db.commit()

    data_store.reset_lazy_purge_clock()
    assert data_store._maybe_purge_tombstones(db) == 1
    # 再次调用被节流（不会每小时反复扫全表）
    data_store.set_record(db, "demo", "words", "old2", {"v": 1})
    data_store.delete_record(db, "demo", "words", "old2")
    row = db.query(PluginData).filter_by(record_id="old2").one()
    row.updated_at = _now_iso() - timedelta(days=31)
    db.commit()
    assert data_store._maybe_purge_tombstones(db) == 0
    assert db.query(PluginData).filter_by(record_id="old2").count() == 1


# ---------- P2-21 data_dir 设备级 → 用户级迁移 ----------


def test_migrate_device_plugin_data_dirs_is_idempotent(tmp_path, monkeypatch):
    from src.core.config import config

    monkeypatch.setattr("src.core.database.current_user_key", lambda: "user-a")
    monkeypatch.setattr(
        type(config), "user_storage_dir", lambda self, key: tmp_path / "users" / key
    )
    monkeypatch.setattr(
        type(config), "device_storage_dir", property(lambda self: tmp_path / "device")
    )

    source = tmp_path / "device" / "plugins" / "demo" / "data"
    source.mkdir(parents=True)
    (source / "a.txt").write_text("device-a", encoding="utf-8")
    (source / "b.json").write_text("{}", encoding="utf-8")
    target = tmp_path / "users" / "user-a" / "plugins" / "demo" / "data"
    target.mkdir(parents=True)
    (target / "a.txt").write_text("user-a", encoding="utf-8")  # 用户级已存在：不覆盖

    first = data_store.migrate_device_plugin_data_dirs("demo")
    assert first["moved"] == 1
    assert first["skipped"] == ["a.txt"]
    assert (target / "a.txt").read_text(encoding="utf-8") == "user-a"
    assert (target / "b.json").is_file()
    # 设备级目录里只剩被跳过的那份
    assert [p.name for p in source.iterdir()] == ["a.txt"]

    second = data_store.migrate_device_plugin_data_dirs("demo")
    assert second["moved"] == 0
    assert second["skipped"] == ["a.txt"]


def test_migrate_device_plugin_data_dirs_skips_when_logged_out(tmp_path, monkeypatch):
    from src.core.config import config

    monkeypatch.setattr("src.core.database.current_user_key", lambda: None)
    monkeypatch.setattr(
        type(config), "device_storage_dir", property(lambda self: tmp_path / "device")
    )
    result = data_store.migrate_device_plugin_data_dirs("demo")
    assert result["moved"] == 0
    assert result["target"] is None


def test_migrate_device_plugin_data_dirs_move_error_does_not_bubble(
    tmp_path, monkeypatch
):
    """P1-4：文件被占用时 shutil.move 抛错不能从 api.data_dir 冒泡成 500。"""
    from src.core.config import config

    monkeypatch.setattr("src.core.database.current_user_key", lambda: "user-a")
    monkeypatch.setattr(
        type(config), "user_storage_dir", lambda self, key: tmp_path / "users" / key
    )
    monkeypatch.setattr(
        type(config), "device_storage_dir", property(lambda self: tmp_path / "device")
    )
    source = tmp_path / "device" / "plugins" / "demo" / "data"
    source.mkdir(parents=True)
    (source / "locked.db").write_bytes(b"x")
    (source / "ok.txt").write_text("ok", encoding="utf-8")

    real_move = data_store.shutil.move

    def flaky_move(src, dst):
        if str(src).endswith("locked.db"):
            raise PermissionError("file is in use")
        return real_move(src, dst)

    monkeypatch.setattr(data_store.shutil, "move", flaky_move)
    result = data_store.migrate_device_plugin_data_dirs("demo")  # 不能抛异常
    assert result["moved"] == 1
    assert result["errors"] == ["locked.db"]
    assert (source / "locked.db").is_file()  # 失败的文件留在原地等下次
    target = tmp_path / "users" / "user-a" / "plugins" / "demo" / "data"
    assert (target / "ok.txt").is_file()


def test_migrate_device_plugin_data_dirs_concurrent_is_idempotent(tmp_path, monkeypatch):
    """P1-4：并发访问同时触发的迁移不能互相踩（TOCTOU）。"""
    import threading

    from src.core.config import config

    monkeypatch.setattr("src.core.database.current_user_key", lambda: "user-a")
    monkeypatch.setattr(
        type(config), "user_storage_dir", lambda self, key: tmp_path / "users" / key
    )
    monkeypatch.setattr(
        type(config), "device_storage_dir", property(lambda self: tmp_path / "device")
    )
    source = tmp_path / "device" / "plugins" / "demo" / "data"
    source.mkdir(parents=True)
    for i in range(20):
        (source / f"f{i}.txt").write_text(str(i), encoding="utf-8")

    results = []
    errors = []

    def run():
        try:
            results.append(data_store.migrate_device_plugin_data_dirs("demo"))
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=run) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert errors == []
    target = tmp_path / "users" / "user-a" / "plugins" / "demo" / "data"
    assert len(list(target.iterdir())) == 20
    assert sum(r.get("moved", 0) for r in results) == 20


def test_backfill_ignores_legacy_tombstones(db):
    """P2-7：升级前的老墓碑（payload 未清）不回填 size_bytes。"""
    from src.models.plugin import PluginData

    db.add(
        PluginData(
            plugin_id="demo",
            namespace="words",
            record_id="old_deleted",
            payload='{"keep":"not-backfilled"}',
            size_bytes=0,
            schema_version="",
            rev=1,
            updated_at=_now_iso(),
            deleted=1,
        )
    )
    db.commit()
    data_store.set_record(db, "demo", "words", "alive", {"v": 1})
    row = db.query(PluginData).filter_by(record_id="old_deleted").one()
    assert row.size_bytes == 0  # 墓碑不被回填（配额也不统计它）
    assert data_store._plugin_size(db, "demo") > 0


def test_plugin_id_matches_install_whitelist(db):
    """P2-11：安装白名单允许 `_x`/`-x`，数据层不能拒绝这类合法插件。"""
    data_store.set_record(db, "_demo", "words", "a", {"v": 1})
    assert data_store.get_record(db, "_demo", "words", "a")["payload"] == {"v": 1}
    data_store.set_record(db, "-demo", "words", "b", {"v": 2})
    assert data_store.delete_record(db, "-demo", "words", "b") is True

