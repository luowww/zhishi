"""manifest 扩展字段：白名单不丢字段 + 依赖/平台/数据声明校验。

背景：``external.validate_manifest`` 是**白名单字典**——新字段不加进去会被静默丢弃，
表现为「插件声明了 pages/depends 但系统完全没反应」。这组测试就是锁住这一点。
"""

from __future__ import annotations

import pytest

from src.plugins import external


def _manifest(**over) -> dict:
    base = {
        "id": "demo",
        "name": "演示",
        "version": "1.0.0",
        "api_version": "1",
        "entry": "main.py",
    }
    base.update(over)
    return base


def test_pages_survive_whitelist():
    manifest, err = external.validate_manifest(
        _manifest(pages=[{"id": "wordbook", "title": "单词本", "layout": "list"}])
    )
    assert err is None
    assert manifest["pages"][0]["id"] == "wordbook"


def test_depends_survive_whitelist():
    manifest, err = external.validate_manifest(
        _manifest(depends=[{"id": "dict-core", "version": ">=1.0.0 <2.0.0"}])
    )
    assert err is None
    assert manifest["depends"] == [{"id": "dict-core", "version": ">=1.0.0 <2.0.0", "optional": False}]


def test_platforms_and_data_usage_survive_whitelist():
    manifest, err = external.validate_manifest(
        _manifest(
            platforms=["android", "desktop"],
            data_usage={"collects": ["answer.status"], "purpose": "统计", "third_party": None},
            security={"offline_grace_hours": 48},
        )
    )
    assert err is None
    assert manifest["platforms"] == ["android", "desktop"]
    assert manifest["data_usage"]["collects"] == ["answer.status"]
    assert manifest["security"]["offline_grace_hours"] == 48


def test_unknown_field_still_ignored():
    manifest, err = external.validate_manifest(_manifest(what_is_this="x"))
    assert err is None
    assert "what_is_this" not in manifest


@pytest.mark.parametrize(
    "depends,expect",
    [
        ([{"id": "Bad Id"}], "id 不合法"),
        ([{"id": "a", "version": "not-a-version"}], "版本区间不合法"),
        ([{"id": "a"}, {"id": "a"}], "id 重复"),
    ],
)
def test_depends_validation(depends, expect):
    manifest, err = external.validate_manifest(_manifest(depends=depends))
    assert manifest is None
    assert expect in (err or "")


def test_platforms_validation():
    manifest, err = external.validate_manifest(_manifest(platforms=["ios"]))
    assert manifest is None
    assert "不支持的平台" in (err or "")


def test_offline_grace_range():
    manifest, err = external.validate_manifest(_manifest(security={"offline_grace_hours": 0}))
    assert manifest is None
    assert "1~720" in (err or "")


def test_ui_bundle_path_traversal_rejected():
    manifest, err = external.validate_manifest(_manifest(ui={"bundle": "../../evil.js"}))
    assert manifest is None
    assert "相对路径" in (err or "")


def test_zip_limit_is_20mb():
    assert external._MAX_ZIP_BYTES == 20 * 1024 * 1024

def test_manifest_with_utf8_bom_is_accepted(tmp_path):
    """Windows 上 PowerShell 写出的 JSON 带 BOM，不能因此拒绝插件。"""
    import json as _json

    payload = {
        "id": "bom-demo",
        "name": "BOM",
        "version": "1.0.0",
        "api_version": "1",
        "entry": "main.py",
    }
    # 用 chr(0xFEFF) 拼出 BOM，避免源码里出现不可见字符
    (tmp_path / "plugin.json").write_text(
        chr(0xFEFF) + _json.dumps(payload), encoding="utf-8"
    )

    manifest, err = external.read_manifest(tmp_path)
    assert err is None
    assert manifest["id"] == "bom-demo"
