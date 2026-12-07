"""插件市场服务器的 API 测试。

**测试也跑 PostgreSQL**：每个用例先把 ``public`` schema 删掉重建，
保证互不干扰。连接串从 ``PLUGIN_SERVER_TEST_DATABASE_URL`` 读，例如：

    PLUGIN_SERVER_TEST_DATABASE_URL=postgresql://plugin_market:pw@127.0.0.1:5432/plugin_market_test
"""

from __future__ import annotations

import io
import json
import os
import zipfile

import psycopg
import pytest
from fastapi.testclient import TestClient

TEST_DB = os.environ.get("PLUGIN_SERVER_TEST_DATABASE_URL", "")
if not TEST_DB:
    pytest.skip(
        "需要 PostgreSQL：设置 PLUGIN_SERVER_TEST_DATABASE_URL",
        allow_module_level=True,
    )
# 显式覆盖（不是 setdefault）：避免环境里残留的生产连接串导致 import/建库连到生产库
os.environ["PLUGIN_SERVER_DATABASE_URL"] = TEST_DB


def _assert_test_database() -> None:
    """测试会 DROP SCHEMA，必须确认连的不是生产库。"""
    dbname = TEST_DB.rsplit("/", 1)[-1].split("?", 1)[0]
    assert dbname.endswith("_test"), f"拒绝在非测试库上运行：{dbname!r}（库名必须以 _test 结尾）"


_assert_test_database()

from app.config import Settings  # noqa: E402
from app.main import create_app  # noqa: E402


ADMIN = {"Authorization": "Bearer test-admin"}
DEV = {"Authorization": "Bearer test-dev"}


@pytest.fixture()
def client(tmp_path):
    _assert_test_database()
    # 每个用例重置 schema：表结构由 app 启动时重建
    with psycopg.connect(TEST_DB, autocommit=True) as conn:
        conn.execute("DROP SCHEMA public CASCADE")
        conn.execute("CREATE SCHEMA public")

    settings = Settings(
        data_dir=tmp_path,
        database_url=TEST_DB,
        admin_token="test-admin",
        dev_token="test-dev",
        hmac_secret="test-secret",
        download_ttl=600,
        max_zip_bytes=1024 * 1024,
        max_zip_entries=100,
    )
    app = create_app(settings)
    with TestClient(app) as c:
        yield c


def make_zip(plugin_id: str = "demo", version: str = "1.0.0", *, evil_path: str | None = None) -> bytes:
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
        zf.writestr("main.py", 'PLUGIN = {"id": "demo"}\n\n\ndef register(api):\n    pass\n')
        if evil_path:
            zf.writestr(evil_path, "evil")
    return buf.getvalue()


def upload(client: TestClient, *, plugin_id="demo", version="1.0.0", headers=DEV, data=None):
    payload = data if data is not None else make_zip(plugin_id, version)
    return client.post(
        f"/api/v1/plugins/{plugin_id}/versions",
        headers=headers,
        files={"file": (f"{plugin_id}.zip", payload, "application/zip")},
        data={"changelog": "首个版本"},
    )


def test_upload_goes_to_pending(client):
    r = upload(client)
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "pending"

    queue = client.get("/api/v1/admin/reviews", headers=ADMIN).json()
    assert queue["total"] == 1
    assert queue["queue"][0]["plugin_id"] == "demo"


def test_download_blocked_before_approval(client):
    upload(client)
    r = client.get("/api/v1/plugins/demo/versions/1.0.0/download-url", headers=DEV)
    assert r.status_code == 404


def test_four_eyes_blocks_self_approval(client):
    upload(client, headers={"Authorization": "Bearer test-admin"})
    version_id = client.get("/api/v1/admin/reviews", headers=ADMIN).json()["queue"][0]["version_id"]
    r = client.post(
        f"/api/v1/admin/reviews/{version_id}",
        headers=ADMIN,
        json={"action": "approve"},
    )
    assert r.status_code == 403


def test_approve_then_download(client):
    upload(client)
    version_id = client.get("/api/v1/admin/reviews", headers=ADMIN).json()["queue"][0]["version_id"]

    r = client.post(
        f"/api/v1/admin/reviews/{version_id}",
        headers=ADMIN,
        json={"action": "approve", "note": "ok"},
    )
    assert r.status_code == 200, r.text

    detail = client.get("/api/v1/plugins/demo").json()
    assert detail["latest"]["version"] == "1.0.0"

    url = client.get("/api/v1/plugins/demo/versions/1.0.0/download-url", headers=DEV).json()["url"]
    path = url.replace("http://testserver", "")
    r = client.get(path, headers=DEV)
    assert r.status_code == 200
    assert r.headers["x-plugin-sha256"]
    assert zipfile.ZipFile(io.BytesIO(r.content)).read("plugin.json")


def test_reject_then_reupload_same_version(client):
    upload(client)
    version_id = client.get("/api/v1/admin/reviews", headers=ADMIN).json()["queue"][0]["version_id"]
    client.post(
        f"/api/v1/admin/reviews/{version_id}",
        headers=ADMIN,
        json={"action": "reject", "note": "说明太短"},
    )

    r = upload(client)
    assert r.status_code == 200, r.text
    assert len(client.get("/api/v1/admin/reviews", headers=ADMIN).json()["queue"]) == 1


def test_duplicate_version_conflicts(client):
    assert upload(client).status_code == 200
    r = upload(client)
    assert r.status_code == 409


def test_withdraw(client):
    upload(client)
    r = client.post("/api/v1/plugins/demo/versions/1.0.0/withdraw", headers=DEV)
    assert r.status_code == 200
    assert client.get("/api/v1/admin/reviews", headers=ADMIN).json()["total"] == 0


def test_revoke_blocks_download(client):
    upload(client)
    version_id = client.get("/api/v1/admin/reviews", headers=ADMIN).json()["queue"][0]["version_id"]
    client.post(f"/api/v1/admin/reviews/{version_id}", headers=ADMIN, json={"action": "approve"})

    r = client.post("/api/v1/admin/plugins/demo/revoke", headers=ADMIN, json={"note": "安全问题"})
    assert r.status_code == 200

    r = client.get("/api/v1/plugins/demo/versions/1.0.0/download-url", headers=DEV)
    assert r.status_code == 404


def test_manifest_id_must_match_path(client):
    r = upload(client, plugin_id="demo", data=make_zip("other", "1.0.0"))
    assert r.status_code == 400
    assert "不一致" in r.json()["detail"]


def test_zip_traversal_rejected(client):
    r = upload(client, data=make_zip("demo", "1.0.0", evil_path="../evil.py"))
    assert r.status_code == 400


def test_bad_zip_rejected(client):
    r = upload(client, data=b"not a zip")
    assert r.status_code == 400


def test_expired_signature(client):
    upload(client)
    version_id = client.get("/api/v1/admin/reviews", headers=ADMIN).json()["queue"][0]["version_id"]
    client.post(f"/api/v1/admin/reviews/{version_id}", headers=ADMIN, json={"action": "approve"})

    r = client.get(
        "/api/v1/download/demo/1.0.0",
        headers=DEV,
        params={"exp": 1, "sig": "deadbeef"},
    )
    assert r.status_code == 403


def test_missing_auth(client):
    assert client.get("/api/v1/admin/reviews").status_code == 401
    assert upload(client, headers={}).status_code == 401
