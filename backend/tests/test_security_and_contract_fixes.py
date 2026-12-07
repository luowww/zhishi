"""安全与前后端契约回归测试（路径穿越、插件密钥掩码、注册同意项透传）。"""

from __future__ import annotations

import pytest

from src.api import system as system_api
from src.core.storage import StorageService


def test_storage_blocks_path_traversal(tmp_path):
    store = StorageService(base_dir=tmp_path)
    secret = tmp_path / "secret.txt"
    secret.write_bytes(b"top-secret")

    assert store.read_image("doc1", "../../../secret.txt") is None
    assert store.read_image("../outside", "a.png") is None
    assert store.read_thumbnail("../../secret") is None

    with pytest.raises(ValueError):
        store.save_image("doc1", "../escape.png", b"x")
    with pytest.raises(ValueError):
        store.save_thumbnail("../escape", b"x")
    with pytest.raises(ValueError):
        store.document_dir("../escape")

    saved = store.save_image("doc1", "ok.png", b"png-bytes")
    assert saved.is_file()
    assert store.read_image("doc1", "ok.png") == b"png-bytes"


def test_put_plugin_config_preserves_masked_secret_and_masks_response(monkeypatch):
    from src.plugins import external
    from src.plugins.registry import plugin_registry

    manifest = {
        "id": "demo",
        "settings": [
            {"key": "api_key", "type": "string", "secret": True},
            {"key": "mode", "type": "string", "default": "fast"},
        ],
    }
    stored = {"api_key": "sk-real-secret-999", "mode": "fast"}

    monkeypatch.setattr(external, "plugin_dir", lambda pid: pid)
    monkeypatch.setattr(external, "read_manifest", lambda pkg: (manifest, None))
    monkeypatch.setattr(external, "read_config", lambda pid: dict(stored))

    def fake_write(pid, data):
        stored.clear()
        stored.update(data)

    monkeypatch.setattr(external, "write_config", fake_write)
    monkeypatch.setattr(plugin_registry, "reload", lambda: None)

    res = system_api.put_plugin_config(
        "demo",
        {"values": {"api_key": "••••••", "mode": "accurate"}},
    )
    assert stored["api_key"] == "sk-real-secret-999"
    assert stored["mode"] == "accurate"
    assert res["values"]["api_key"] == "••••••"
    assert res["values"]["mode"] == "accurate"

    # 更新新密钥时写入真实值，但响应仍脱敏
    res2 = system_api.put_plugin_config(
        "demo",
        {"values": {"api_key": "sk-new-secret-123", "mode": "fast"}},
    )
    assert stored["api_key"] == "sk-new-secret-123"
    assert res2["values"]["api_key"] == "••••••"
