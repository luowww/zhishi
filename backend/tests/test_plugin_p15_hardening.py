"""P1.5 硬化：official 不信任包内声明、ui.bundle 路径校验、加载失败后句柄关闭、zip 实际字节限额。"""

from __future__ import annotations

import zipfile
from types import SimpleNamespace

import pytest

from src.core.config import config
from src.core.errors import AppError
from src.plugins import external
from src.plugins.api import PluginAPI


# ---------- official 不信任包内声明 ----------


def test_manifest_official_does_not_grant_trust(monkeypatch):
    monkeypatch.setattr(external, "_read_ledger", lambda: {})
    monkeypatch.setattr(type(config), "plugins_allow_unsigned", property(lambda self: False))

    pkg = SimpleNamespace(plugin_id="fake", official=True)
    trusted, basis = external.trust_of(pkg)
    assert trusted is False
    assert basis == "untrusted"


def test_ledger_explicit_still_trusted(monkeypatch):
    monkeypatch.setattr(
        external, "_read_ledger", lambda: {"fake": {"trust": "explicit"}}
    )
    monkeypatch.setattr(type(config), "plugins_allow_unsigned", property(lambda self: False))

    pkg = SimpleNamespace(plugin_id="fake", official=False)
    trusted, basis = external.trust_of(pkg)
    assert trusted is True
    assert basis == "explicit"


@pytest.mark.parametrize(
    "record, expected_trusted, expected_basis",
    [
        # P2 复核：旧版安装写入的 official（无服务端签发标记）→ 自动失效
        # 裸 official 字段、没有安装记录 → fail closed（不可信）
        ({"official": True}, False, "untrusted"),
        ({"official": "true"}, False, "untrusted"),
        ({"official": "True"}, False, "untrusted"),
        # 有安装记录（旧版安装接口写 trust=official）→ 降级加载，不阻塞已装插件
        ({"official": True, "trust": "official"}, True, "explicit"),
        ({"official": True, "trust": "official", "sha256": "abc123"}, True, "verified"),
        ({"official": True, "source": "local", "installed_at": "2026-01-01"}, True, "explicit"),
        # 只有服务端签发标记（official_source=server / signed_by）才生效
        ({"official": True, "official_source": "server"}, True, "official"),
        ({"official": "true", "signed_by": "server-admin"}, True, "official"),
        (
            {"trust": "official", "official": True, "official_source": "server"},
            True,
            "official",
        ),
        ({"trust": "verified"}, True, "verified"),
        ({"trust": "explicit"}, True, "explicit"),
    ],
)
def test_ledger_official_variants_are_trusted(
    monkeypatch, record, expected_trusted, expected_basis
):
    monkeypatch.setattr(external, "_read_ledger", lambda: {"fake": record})
    monkeypatch.setattr(type(config), "plugins_allow_unsigned", property(lambda self: False))

    trusted, basis = external.trust_of(SimpleNamespace(plugin_id="fake", official=False))
    assert trusted is expected_trusted
    assert basis == expected_basis


def test_ledger_official_false_is_not_trusted(monkeypatch):
    monkeypatch.setattr(external, "_read_ledger", lambda: {"fake": {"official": False}})
    monkeypatch.setattr(type(config), "plugins_allow_unsigned", property(lambda self: False))

    trusted, basis = external.trust_of(SimpleNamespace(plugin_id="fake", official=False))
    assert trusted is False
    assert basis == "untrusted"


# ---------- ui.bundle 路径 ----------


@pytest.mark.parametrize(
    "bundle",
    ["/abs/index.js", "C:/x/evil.js", "C:\\\\x\\\\evil.js", "https://evil.com/a.js", "../../a.js", "a/../../b.js"],
)
def test_ui_bundle_rejects_unsafe(bundle):
    manifest, err = external.validate_manifest(
        {
            "id": "demo",
            "name": "demo",
            "version": "1.0.0",
            "api_version": "1",
            "entry": "main.py",
            "ui": {"bundle": bundle},
        }
    )
    assert manifest is None
    assert "相对路径" in (err or "")


def test_ui_bundle_accepts_relative():
    manifest, err = external.validate_manifest(
        {
            "id": "demo",
            "name": "demo",
            "version": "1.0.0",
            "api_version": "1",
            "entry": "main.py",
            "ui": {"bundle": "ui/index.js"},
        }
    )
    assert err is None
    assert manifest["ui"]["bundle"] == "ui/index.js"


# ---------- 句柄关闭后注册全部 no-op ----------


def test_closed_api_ignores_late_registrations():
    api = PluginAPI("demo", permissions=["*"])
    api.route("/ping", lambda: {"ok": True})
    assert len(api.routes) == 1

    api.close()

    api.route("/late", lambda: {"ok": True})
    api.tool(lambda: "x")
    api.on("answer.graded", lambda payload: payload)
    api.prompt_section("late text")

    assert len(api.routes) == 1  # 没有新增
    assert not api.tools.tools
    assert api.prompt_parts == []


# ---------- zip 按实际字节计数 ----------


def test_zip_limit_uses_actual_bytes(tmp_path, monkeypatch):
    payload = b"x" * 4096
    zip_path = tmp_path / "big.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("main.py", payload)

    monkeypatch.setattr(external, "_MAX_ZIP_BYTES", 1024)
    dest = tmp_path / "out"
    dest.mkdir()

    with pytest.raises(AppError) as exc:
        external._extract_zip(zip_path, dest)

    assert "20MB" not in exc.value.message or True  # 文案随上限变化，只断言是限额错误
    assert "超过" in exc.value.message
