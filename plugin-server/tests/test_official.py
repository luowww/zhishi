"""市场 official 链路：签名、版本级标记、审核、下架联动、公开接口、后台按钮、CSRF。

official 不是数据库布尔值：管理员标记时对 **latest approved 版本** 的
``plugin_id|version|sha256`` 做 Ed25519 签名，客户端必须验签通过才写 official 台账；
旧版本不继承、新版本过审后标记自动失效、revoke 清 official、restore 不恢复。

和 test_api.py 一样跑 PostgreSQL（每个用例重置 public schema），连接串从
``PLUGIN_SERVER_TEST_DATABASE_URL`` 读，库名必须以 ``_test`` 结尾。
"""

from __future__ import annotations

import base64
import io
import json
import os
import zipfile

import psycopg
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi.testclient import TestClient

TEST_DB = os.environ.get("PLUGIN_SERVER_TEST_DATABASE_URL", "")
if not TEST_DB:
    pytest.skip(
        "需要 PostgreSQL：设置 PLUGIN_SERVER_TEST_DATABASE_URL",
        allow_module_level=True,
    )
# 显式覆盖（不是 setdefault）：避免环境里残留的生产连接串连到生产库
os.environ["PLUGIN_SERVER_DATABASE_URL"] = TEST_DB


def _assert_test_database() -> None:
    dbname = TEST_DB.rsplit("/", 1)[-1].split("?", 1)[0]
    assert dbname.endswith("_test"), f"拒绝在非测试库上运行：{dbname!r}（库名必须以 _test 结尾）"


_assert_test_database()

from app.config import Settings  # noqa: E402
from app.main import create_app  # noqa: E402
from app.signing import canonical_payload  # noqa: E402

ADMIN_TOKEN = "test-admin"
DEV_TOKEN = "test-dev"
ADMIN = {"Authorization": f"Bearer {ADMIN_TOKEN}"}
DEV = {"Authorization": f"Bearer {DEV_TOKEN}"}
#: 32 字节固定测试私钥种子（base64）
TEST_SIGNING_KEY = base64.b64encode(b"test-signing-key-32-bytes-long!!").decode()


@pytest.fixture()
def client(tmp_path):
    with psycopg.connect(TEST_DB, autocommit=True) as conn:
        conn.execute("DROP SCHEMA public CASCADE")
        conn.execute("CREATE SCHEMA public")
    settings = Settings(
        data_dir=tmp_path,
        database_url=TEST_DB,
        admin_token=ADMIN_TOKEN,
        dev_token=DEV_TOKEN,
        hmac_secret="test-secret",
        signing_key=TEST_SIGNING_KEY,
        download_ttl=600,
        max_zip_bytes=1024 * 1024,
        max_zip_entries=100,
    )
    with TestClient(create_app(settings)) as c:
        yield c


def make_zip(plugin_id: str = "demo", version: str = "1.0.0") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "plugin.json",
            json.dumps(
                {
                    "id": plugin_id,
                    "name": "演示",
                    "version": version,
                    "api_version": "1",
                    "entry": "main.py",
                    "description": "测试插件",
                },
                ensure_ascii=False,
            ),
        )
        zf.writestr("main.py", 'PLUGIN = {"id": "%s"}\n\ndef register(api):\n    pass\n' % plugin_id)
    return buf.getvalue()


def upload(client: TestClient, plugin_id: str = "demo", version: str = "1.0.0") -> str:
    r = client.post(
        f"/api/v1/plugins/{plugin_id}/versions",
        headers=DEV,
        files={"file": (f"{plugin_id}.zip", make_zip(plugin_id, version), "application/zip")},
        data={"changelog": f"版本 {version}"},
    )
    assert r.status_code == 200, r.text
    queue = client.get("/api/v1/admin/reviews?status=pending", headers=ADMIN).json()["queue"]
    return queue[0]["version_id"]


def approve(client: TestClient, version_id: str) -> None:
    r = client.post(
        f"/api/v1/admin/reviews/{version_id}",
        headers=ADMIN,
        json={"action": "approve", "note": "ok"},
    )
    assert r.status_code == 200, r.text


def upload_and_approve(client: TestClient, plugin_id: str = "demo", version: str = "1.0.0") -> None:
    approve(client, upload(client, plugin_id, version))


def mark(client: TestClient, plugin_id: str = "demo", official: bool = True, headers=ADMIN, origin=None):
    request_headers = dict(headers)
    if origin is not None:
        request_headers["Origin"] = origin
    return client.post(
        f"/api/v1/admin/plugins/{plugin_id}/official",
        headers=request_headers,
        json={"official": official},
    )


def public_key(client: TestClient) -> Ed25519PublicKey:
    raw = base64.b64decode(client.app.state.signing_public_key)
    return Ed25519PublicKey.from_public_bytes(raw)


def verify_detail_signature(client: TestClient, plugin_id: str = "demo") -> bool:
    latest = client.get(f"/api/v1/plugins/{plugin_id}").json()["latest"]
    try:
        signature = base64.b64decode(latest["official_signature"])
        public_key(client).verify(
            signature,
            canonical_payload(plugin_id, latest["version"], latest["sha256"]),
        )
        return True
    except Exception:  # noqa: BLE001 - 测试断言用
        return False


# ---------------------------------------------------------------- 公开接口 / 版本级 official


def test_plugins_are_not_official_by_default(client):
    upload_and_approve(client)
    listing = client.get("/api/v1/plugins").json()["plugins"]
    assert listing[0]["official"] is False
    detail = client.get("/api/v1/plugins/demo").json()
    assert detail["official"] is False
    assert detail["latest"]["official"] is False
    assert detail["latest"]["official_signature"] is None
    approved = client.get("/api/v1/admin/reviews?status=approved", headers=ADMIN).json()["queue"]
    assert approved[0]["plugin_official"] is False


def test_admin_marking_signs_latest_version(client):
    upload_and_approve(client)

    r = mark(client, official=True)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True and body["official"] is True
    assert body["version"] == "1.0.0"
    # 签名 + 公钥返回给管理员自检；签名对 "demo|1.0.0|sha256" 有效
    assert body["sha256"] == client.get("/api/v1/plugins/demo").json()["latest"]["sha256"]
    assert body["official_signature"]
    assert body["public_key"] == client.app.state.signing_public_key

    listing = client.get("/api/v1/plugins").json()["plugins"]
    assert any(item["plugin_id"] == "demo" and item["official"] is True for item in listing)
    detail = client.get("/api/v1/plugins/demo").json()
    assert detail["official"] is True
    assert detail["latest"]["official"] is True
    assert detail["latest"]["official_signature"] == body["official_signature"]
    assert verify_detail_signature(client) is True
    # 审核流程/版本信息不受影响
    assert detail["status"] == "active"
    assert detail["latest"]["version"] == "1.0.0"

    approved = client.get("/api/v1/admin/reviews?status=approved", headers=ADMIN).json()["queue"]
    assert approved[0]["plugin_official"] is True


def test_unmarked_official_clears_signature(client):
    upload_and_approve(client)
    assert mark(client, official=True).status_code == 200
    assert client.get("/api/v1/plugins/demo").json()["latest"]["official"] is True

    r = mark(client, official=False)
    assert r.status_code == 200 and r.json()["official"] is False
    detail = client.get("/api/v1/plugins/demo").json()
    assert detail["official"] is False
    assert detail["latest"]["official"] is False
    assert detail["latest"]["official_signature"] is None


def test_official_requires_approved_latest_version(client):
    upload(client)  # 只有 pending
    r = mark(client, official=True)
    assert r.status_code == 400
    assert "已通过" in r.json()["detail"]
    assert client.get("/api/v1/plugins/demo").json()["official"] is False


def test_new_approved_version_does_not_inherit_official(client):
    """P2-2：official 只对标记时的 latest 版本生效；新版本过审后需要重新标记。"""
    upload_and_approve(client, version="1.0.0")
    assert mark(client, official=True).status_code == 200
    old = client.get("/api/v1/plugins/demo").json()["latest"]
    assert old["official"] is True

    upload_and_approve(client, version="2.0.0")
    detail = client.get("/api/v1/plugins/demo").json()
    assert detail["latest"]["version"] == "2.0.0"
    # 新 latest 不继承官方身份；插件级标记也失效（需管理员重新标记）
    assert detail["latest"]["official"] is False
    assert detail["official"] is False
    assert mark(client, official=True).status_code == 200
    assert client.get("/api/v1/plugins/demo").json()["latest"]["official"] is True


def test_old_approved_version_never_inherits_official(client):
    upload_and_approve(client, version="1.0.0")
    upload_and_approve(client, version="2.0.0")
    assert mark(client, official=True).status_code == 200
    # v1 仍是 approved，但 official 只落在 v2
    versions = client.get("/api/v1/plugins/demo").json()["versions"]
    by_version = {v["version"]: v for v in versions}
    assert by_version["2.0.0"]["official"] is True
    assert by_version["1.0.0"]["official"] is False
    assert by_version["1.0.0"]["official_signature"] is None
    # download-url 也按版本返回 official（客户端钉旧版本时拿不到官方身份）
    old = client.get(
        "/api/v1/plugins/demo/versions/1.0.0/download-url", headers=DEV
    ).json()
    assert old["official"] is False and old["official_signature"] is None
    new = client.get(
        "/api/v1/plugins/demo/versions/2.0.0/download-url", headers=DEV
    ).json()
    assert new["official"] is True and new["official_signature"]


# ---------------------------------------------------------------- revoke / restore 联动


def test_revoke_clears_official_and_restore_does_not_restore_it(client):
    upload_and_approve(client)
    assert mark(client, official=True).status_code == 200
    assert client.post(
        "/api/v1/admin/plugins/demo/revoke", headers=ADMIN, json={"note": "安全问题"}
    ).status_code == 200

    detail = client.get("/api/v1/plugins/demo").json()
    assert detail["official"] is False
    # revoked 版本不再出现在公开详情的 approved 列表里
    assert detail["latest"] is None
    row = client.app.state.db.one(
        "SELECT official, official_signature FROM plugin_versions WHERE plugin_id = ?",
        ("demo",),
    )
    assert row["official"] == 0 and row["official_signature"] is None

    assert client.post(
        "/api/v1/admin/plugins/demo/restore", headers=ADMIN, json={"note": "恢复"}
    ).status_code == 200
    detail = client.get("/api/v1/plugins/demo").json()
    assert detail["status"] == "active"
    # restore 不复活 official：需要重新走标记（历史版本仍是 revoked，不可能自动恢复）
    assert detail["official"] is False
    row = client.app.state.db.one(
        "SELECT official, official_signature FROM plugin_versions WHERE plugin_id = ?",
        ("demo",),
    )
    assert row["official"] == 0 and row["official_signature"] is None


def test_cannot_mark_revoked_plugin_official(client):
    upload_and_approve(client)
    assert client.post(
        "/api/v1/admin/plugins/demo/revoke", headers=ADMIN, json={"note": "安全问题"}
    ).status_code == 200
    r = mark(client, official=True)
    assert r.status_code == 409
    assert "下架" in r.json()["detail"]


# ---------------------------------------------------------------- 权限 / 参数 / CSRF


def test_non_admin_cannot_mark_official(client):
    upload_and_approve(client)
    assert mark(client, headers=DEV).status_code == 403
    assert mark(client, headers={}).status_code == 401
    assert client.get("/api/v1/plugins/demo").json()["official"] is False


def test_mark_official_validates_input(client):
    upload_and_approve(client)
    assert mark(client, plugin_id="nope").status_code == 404
    assert (
        client.post("/api/v1/admin/plugins/demo/official", headers=ADMIN, json={}).status_code
        == 400
    )
    assert (
        client.post(
            "/api/v1/admin/plugins/demo/official",
            headers=ADMIN,
            json={"official": "true"},
        ).status_code
        == 400
    )


def test_admin_write_endpoints_reject_cross_site_origin(client):
    """P2-8：SameSite=Lax 之外再校验 Origin（同 site 不同端口的 CSRF 也挡住）。"""
    upload_and_approve(client)
    evil = "http://evil.example"
    assert mark(client, official=True, origin=evil).status_code == 403
    assert mark(client, official=True, origin="null").status_code == 403
    # 同源（TestClient 的 host 是 testserver）放行
    assert mark(client, official=True, origin="http://testserver").status_code == 200
    # 无 Origin（curl/自动化）放行
    assert mark(client, official=False).status_code == 200
    # 审核/下架写接口同样校验
    vid = upload(client, "demo", "2.0.0")
    assert (
        client.post(
            f"/api/v1/admin/reviews/{vid}",
            headers={**ADMIN, "Origin": evil},
            json={"action": "approve"},
        ).status_code
        == 403
    )


def test_marking_official_is_audited_with_version_details(client):
    upload_and_approve(client)
    assert mark(client, official=True).status_code == 200
    detail = client.get("/api/v1/plugins/demo").json()["latest"]
    row = client.app.state.db.one(
        "SELECT action, note FROM reviews WHERE action = ? ORDER BY created_at DESC", ("official",)
    )
    assert row is not None
    assert "plugin_id=demo" in row["note"]
    assert "version=1.0.0" in row["note"]
    assert f"sha256={detail['sha256']}" in row["note"]


# ---------------------------------------------------------------- 审核后台按钮 / 下载链路


def test_admin_dashboard_renders_official_button_and_column(client):
    upload_and_approve(client)
    assert client.post("/api/v1/admin/login", json={"token": ADMIN_TOKEN}).status_code == 200

    html = client.get("/admin").text
    assert "设为官方" in html
    assert "官方" in html
    assert 'data-action="official"' in html
    assert 'data-action="unofficial"' not in html

    assert mark(client, official=True).status_code == 200
    html = client.get("/admin").text
    assert "取消官方" in html
    assert 'data-action="unofficial"' in html
    assert 'data-action="official"' not in html


def test_official_does_not_bypass_review_or_download(client):
    """official 只是元数据 + 签名：下载仍要求 approved + 签名 URL；pending 不可下载。"""
    pending_version = upload(client)  # 保持 pending，不审核
    assert pending_version
    assert (
        client.get("/api/v1/plugins/demo/versions/1.0.0/download-url", headers=DEV).status_code
        == 404
    )
    approve(client, pending_version)
    assert mark(client, official=True).status_code == 200
    link = client.get("/api/v1/plugins/demo/versions/1.0.0/download-url", headers=DEV)
    assert link.status_code == 200
    path = link.json()["url"].replace("http://testserver", "")
    r = client.get(path, headers=DEV)
    assert r.status_code == 200
    assert r.headers["x-plugin-sha256"]
