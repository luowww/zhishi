"""同步可靠性回归：写回失败冻结表游标；设备 ID 不随账号切换。"""

from __future__ import annotations

import asyncio
from datetime import datetime
from types import SimpleNamespace

import pytest

from src.models import Document, SyncState, UserNote
from src.services import sync as sync_mod
from src.services.sync import SyncService

OLD_CURSOR = datetime(2026, 12, 1, 0, 0)


@pytest.fixture(autouse=True)
def _reset_pull_state(monkeypatch):
    monkeypatch.setattr(sync_mod, "_PULL_DEPTH", [0])
    sync_mod._LOCAL_WINS.clear()
    yield
    sync_mod._LOCAL_WINS.clear()


@pytest.fixture()
def svc():
    service = SyncService()
    service.debounce_enabled = False
    return service


@pytest.fixture()
def logged_in(monkeypatch):
    monkeypatch.setattr(sync_mod, "_access_token", lambda db: "test-token")


def _note(record_id: str, title: str) -> dict:
    return {
        "id": record_id,
        "updated_at": "2026-12-03T09:59:00Z",
        "payload": {"title": title, "content_md": title, "folder": "我的笔记"},
    }


def _document(record_id: str) -> dict:
    return {
        "id": record_id,
        "updated_at": "2026-12-03T09:59:00Z",
        "payload": {
            "display_name": f"{record_id}.pdf",
            "content_hash": f"hash-{record_id}",
            "zone": "study",
        },
    }


def _flush_then_fail_bad_note(monkeypatch):
    """让 bad 真正 INSERT 后再异常，验证 SAVEPOINT 回滚而不只是跳过调用。"""
    real = sync_mod._WRITE_BACK["user_notes"]

    def flaky(db, record):
        if record.get("id") == "bad":
            real(db, record)
            db.flush()
            raise ValueError("bad note")
        return real(db, record)

    monkeypatch.setitem(sync_mod._WRITE_BACK, "user_notes", flaky)


def test_write_failure_freezes_only_failed_table_cursor(db, svc, logged_in, monkeypatch):
    db.add_all(
        [
            SyncState(table_name="user_notes", last_pull_at=OLD_CURSOR),
            SyncState(table_name="documents", last_pull_at=OLD_CURSOR),
        ]
    )
    db.commit()
    _flush_then_fail_bad_note(monkeypatch)

    async def fake_request(method, path, *, token=None, **kw):
        return {
            "server_time": "2026-12-03T10:00:00Z",
            "tables": {
                "user_notes": [_note("bad", "坏"), _note("good", "好")],
                "documents": [_document("doc-good")],
            },
        }

    monkeypatch.setattr(sync_mod, "_zhixu_request", fake_request)

    result = asyncio.run(svc.pull(db, tables=["user_notes", "documents"]))

    assert result["failed_tables"] == ["user_notes"]
    assert result["write_failures"] == [
        {"table": "user_notes", "record_id": "bad", "error": "bad note"}
    ]
    assert result["tables"] == {"user_notes": 1, "documents": 1}
    assert db.get(UserNote, "bad") is None, "SAVEPOINT 回滚后不能留下坏记录"
    assert db.get(UserNote, "good") is not None, "同表其它记录仍应写回"
    assert db.get(Document, "doc-good") is not None

    # 失败表保留旧游标；成功表独立推进到 server_time - slack。
    assert db.get(SyncState, "user_notes").last_pull_at == OLD_CURSOR
    assert db.get(SyncState, "documents").last_pull_at == datetime(2026, 12, 3, 9, 59)


@pytest.mark.parametrize("failure_batch", [0, 1])
def test_continuation_cannot_advance_table_failed_in_any_batch(
    db, svc, logged_in, monkeypatch, failure_batch
):
    db.add(SyncState(table_name="user_notes", last_pull_at=OLD_CURSOR))
    db.commit()
    _flush_then_fail_bad_note(monkeypatch)
    batches = [
        {
            "server_time": "2026-12-03T10:00:00Z",
            "has_more": True,
            "tables": {"user_notes": [_note("bad", "第一批坏记录")]},
        },
        {
            "server_time": "2026-12-03T10:05:00Z",
            "has_more": False,
            "tables": {"user_notes": [_note("good", "第二批好记录")]},
        },
    ]
    if failure_batch == 1:
        batches[0]["tables"] = {"user_notes": [_note("good", "第一批好记录")]}
        batches[1]["tables"] = {"user_notes": [_note("bad", "第二批坏记录")]}
    calls: list[dict] = []

    async def fake_request(method, path, *, token=None, **kw):
        params = kw.get("params") or {}
        calls.append(params)
        return batches[len(calls) - 1]

    monkeypatch.setattr(sync_mod, "_zhixu_request", fake_request)

    result = asyncio.run(svc.pull(db, tables=["user_notes"]))

    assert len(calls) == 2
    assert calls[1]["since"] == "2026-12-03T10:00:00Z"
    assert result["failed_tables"] == ["user_notes"]
    assert len(result["write_failures"]) == 1
    assert db.get(UserNote, "good") is not None
    assert db.get(SyncState, "user_notes").last_pull_at == OLD_CURSOR, (
        "任一批次失败都不能让该表的本轮游标前移"
    )


def _use_storage_dirs(monkeypatch, device_dir, current_dir):
    fake_config = SimpleNamespace(
        zhixu_device_id="",
        device_storage_dir=device_dir,
        storage_dir=current_dir,
    )
    monkeypatch.setattr(sync_mod, "config", fake_config)
    monkeypatch.setattr(sync_mod, "_DEVICE_ID", None)
    return fake_config


def test_device_id_is_stable_and_never_imports_another_accounts_file(
    monkeypatch, tmp_path
):
    device_dir = tmp_path / "device-storage"
    anonymous_dir = device_dir
    account_a = tmp_path / "users" / "a" / "storage"
    account_b = tmp_path / "users" / "b" / "storage"
    account_b.mkdir(parents=True)
    (account_b / "zhixu_device_id").write_text("other-account-id", encoding="utf-8")
    fake_config = _use_storage_dirs(monkeypatch, device_dir, account_a)

    generated = sync_mod.device_id()

    assert generated != "other-account-id", "不能扫描并导入其它账号的旧设备文件"
    assert (device_dir / "zhixu_device_id").read_text(encoding="utf-8") == generated

    # 清缓存模拟重启；匿名库、账号 A、账号 B 都必须读同一个设备级值。
    for current_dir in (anonymous_dir, account_a, account_b):
        fake_config.storage_dir = current_dir
        monkeypatch.setattr(sync_mod, "_DEVICE_ID", None)
        assert sync_mod.device_id() == generated
    assert not (account_a / "zhixu_device_id").exists()
    assert (account_b / "zhixu_device_id").read_text(encoding="utf-8") == "other-account-id"


def test_device_id_migrates_only_current_legacy_location(monkeypatch, tmp_path):
    device_dir = tmp_path / "device-storage"
    account_a = tmp_path / "users" / "a" / "storage"
    account_b = tmp_path / "users" / "b" / "storage"
    account_a.mkdir(parents=True)
    (account_a / "zhixu_device_id").write_text("legacy-current-id", encoding="utf-8")
    fake_config = _use_storage_dirs(monkeypatch, device_dir, account_a)

    assert sync_mod.device_id() == "legacy-current-id"
    assert (device_dir / "zhixu_device_id").read_text(encoding="utf-8") == "legacy-current-id"

    # 迁移后设备级文件优先；切换账号或重启不会重新生成/覆盖。
    fake_config.storage_dir = account_b
    monkeypatch.setattr(sync_mod, "_DEVICE_ID", None)
    assert sync_mod.device_id() == "legacy-current-id"
