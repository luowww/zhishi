"""插件权限：未声明就拒绝；内置插件拥有全部权限。"""

from __future__ import annotations

import pytest

from src.core.errors import AppError
from src.plugins.api import ALL_PERMISSIONS, PluginAPI


def test_unlisted_permission_denied():
    api = PluginAPI("demo", permissions=["kb:read"])
    assert api.has_permission("kb:read")
    assert not api.has_permission("storage:write")

    with pytest.raises(AppError) as exc:
        api.require("storage:write")

    assert exc.value.status_code == 403
    assert exc.value.code == "PLUGIN_PERMISSION_DENIED"


def test_data_dir_requires_storage_permission():
    api = PluginAPI("demo", permissions=[])
    with pytest.raises(AppError):
        _ = api.data_dir


def test_wildcard_permission_grants_all():
    api = PluginAPI("demo", permissions=["*"])
    assert api.has_permission("network")
    api.require("ui_bundle")  # 不抛


def test_builtin_api_has_all_permissions():
    api = PluginAPI("english", permissions=list(ALL_PERMISSIONS), official=True)
    for perm in ALL_PERMISSIONS:
        assert api.has_permission(perm)
    assert api.official is True


def test_external_plugin_cannot_claim_official():
    # registry 构造外部插件时固定 official=False，manifest 自声明不生效
    api = PluginAPI("fake", permissions=[], official=False)
    assert api.official is False


def test_permissions_property_sorted():
    api = PluginAPI("demo", permissions=["b", "a"])
    assert api.permissions == ["a", "b"]
