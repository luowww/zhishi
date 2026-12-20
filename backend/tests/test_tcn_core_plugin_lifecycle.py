"""L2：核心插件元数据信任门与卸载保护基础测试。"""

from __future__ import annotations

from pathlib import Path

from src.plugins import external
from src.plugins.registry import PluginRegistry


def test_manifest_normalizes_tier_fields():
    raw = {
        "id": "fake-core", "name": "伪装核心", "version": "1.0.0", "api_version": "1", "entry": "main.py",
        "tier": "core", "hide_from_market": True, "nav_hidden": True,
    }
    manifest, err = external.validate_manifest(raw)
    assert err is None and manifest["tier"] == "core" and manifest["hide_from_market"] is True


def test_third_party_core_claim_is_forced_community(monkeypatch):
    reg = PluginRegistry.__new__(PluginRegistry)
    reg._external_trust = {"fake-core": "explicit", "tcn": "official"}
    monkeypatch.setattr(external, "is_preinstalled_official", lambda pid: pid == "tcn")
    fake = reg._external_policy_fields("fake-core", {"tier": "core", "hide_from_market": True, "nav_hidden": True})
    assert fake == {"tier": "community", "hide_from_market": False, "nav_hidden": False}
    core = reg._external_policy_fields("tcn", {"tier": "core", "hide_from_market": True, "nav_hidden": True})
    assert core == {"tier": "core", "hide_from_market": True, "nav_hidden": True}


def test_tcn_manifest_is_core_official_package():
    manifest, err = external.read_manifest(Path(__file__).resolve().parent.parent / "official_plugins" / "tcn")
    assert err is None and manifest["tier"] == "core" and manifest["hide_from_market"] is True and manifest["nav_hidden"] is True
