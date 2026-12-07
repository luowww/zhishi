"""插件市场服务器（最小可用版）。

设计取舍见 docs/plugin-server-research.md：
- **自研小而专**：一个 FastAPI + 一个 SQLite + 内容寻址的 zip 存储
- 审核状态机抄 Modrinth：version = pending / approved / rejected / withdrawn / revoked
- 四眼原则抄 Verdaccio：上传者不能审自己的包
- 下载先短签名 URL（600s），每次下载重新查库，revoke 立即失效

启动：
    PLUGIN_SERVER_DATA=./data uvicorn app.main:app --port 8790
默认 token（仅开发）：admin = dev-admin-token，user = dev-user-token
"""

from __future__ import annotations

import hashlib
import json
import re
import tempfile
import time
import uuid
from pathlib import Path

from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from .config import Settings, load_settings
from .db import Database
from .security import (
    CurrentUser,
    hash_token,
    make_admin,
    make_auth,
    sign_download,
    verify_download,
)
from .storage import BlobStore
from .validation import ValidationError, inspect_zip

_VERSION_RE = re.compile(r"^\d+(?:\.\d+){0,3}")


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _version_tuple(value: str) -> tuple:
    parts = [int(x) for x in re.findall(r"\d+", value)[:3]]
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts)


def _public_version(row: dict) -> dict:
    return {
        "version": row["version"],
        "sha256": row["sha256"],
        "size": row["size"],
        "changelog": row["changelog"],
        "status": row["status"],
        "created_at": row["created_at"],
        "reviewed_at": row["reviewed_at"],
        "review_note": row["review_note"],
    }


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()
    db = Database(settings.database_url)
    store = BlobStore(settings.blob_dir)

    # 首次启动种两个账号（开发用；生产请通过环境变量换 token）
    db.upsert_seed_user("admin", hash_token(settings.admin_token), is_admin=True, now=_now())
    db.upsert_seed_user("developer", hash_token(settings.dev_token), is_admin=False, now=_now())

    current_user = make_auth(db)
    admin_user = make_admin(db, current_user)

    app = FastAPI(title="知拾插件市场", version="0.1.0")

    app.state.db = db
    app.state.store = store
    app.state.settings = settings

    @app.get("/health")
    def health() -> dict:
        return {"ok": True, "plugins": db.one("SELECT COUNT(*) AS n FROM plugins")["n"]}

    # ---------------- 公开目录 ----------------

    @app.get("/api/v1/plugins")
    def list_plugins(q: str | None = None) -> dict:
        rows = db.query(
            "SELECT p.*, v.version AS latest_version FROM plugins p "
            "LEFT JOIN plugin_versions v ON v.id = p.latest_version_id "
            "WHERE p.status = 'active' ORDER BY p.updated_at DESC"
        )
        items = []
        for row in rows:
            if q and q.lower() not in f"{row['id']} {row['name']} {row['summary']}".lower():
                continue
            items.append(
                {
                    "plugin_id": row["id"],
                    "name": row["name"],
                    "summary": row["summary"],
                    "status": row["status"],
                    "latest_version": row["latest_version"],
                    "updated_at": row["updated_at"],
                }
            )
        return {"plugins": items, "total": len(items)}

    @app.get("/api/v1/plugins/{plugin_id}")
    def plugin_detail(plugin_id: str) -> dict:
        plugin = db.one("SELECT * FROM plugins WHERE id = ?", (plugin_id,))
        if plugin is None or plugin["status"] == "hidden":
            raise HTTPException(status_code=404, detail="插件不存在")
        versions = db.query(
            "SELECT * FROM plugin_versions WHERE plugin_id = ? AND status = 'approved' "
            "ORDER BY created_at DESC",
            (plugin_id,),
        )
        latest = next((v for v in versions if v["id"] == plugin["latest_version_id"]), None)
        return {
            "plugin_id": plugin["id"],
            "name": plugin["name"],
            "summary": plugin["summary"],
            "status": plugin["status"],
            "latest": _public_version(latest) if latest else None,
            "versions": [_public_version(v) for v in versions],
        }

    # ---------------- 上传与开发者 ----------------

    @app.post("/api/v1/plugins/{plugin_id}/versions")
    async def upload_version(
        plugin_id: str,
        file: UploadFile = File(...),
        changelog: str = Form(default=""),
        user: CurrentUser = Depends(current_user),
    ) -> dict:
        if not re.match(r"^[a-z0-9_-]{1,64}$", plugin_id):
            raise HTTPException(status_code=400, detail="插件 id 不合法")

        # 落临时文件，边写边限流（不把整包读进内存）
        with tempfile.NamedTemporaryFile(delete=False, suffix=".zip") as tmp:
            tmp_path = Path(tmp.name)
            total = 0
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > settings.max_zip_bytes:
                    tmp_path.unlink(missing_ok=True)
                    raise HTTPException(status_code=413, detail="插件包超过 20MB")
                tmp.write(chunk)

        try:
            manifest = inspect_zip(
                tmp_path,
                max_bytes=settings.max_zip_bytes,
                max_entries=settings.max_zip_entries,
            )
            if manifest["id"] != plugin_id:
                raise ValidationError(
                    f"plugin.json 的 id（{manifest['id']}）与上传路径（{plugin_id}）不一致"
                )

            plugin = db.one("SELECT * FROM plugins WHERE id = ?", (plugin_id,))
            if plugin is None:
                db.execute(
                    "INSERT INTO plugins(id, name, summary, owner_id, status, latest_version_id, created_at, updated_at)"
                    " VALUES (?,?,?,?, 'active', NULL, ?, ?)",
                    (plugin_id, manifest["name"], manifest["description"], user.id, _now(), _now()),
                )
            elif plugin["owner_id"] != user.id and not user.is_admin:
                raise HTTPException(status_code=403, detail="这个插件不属于你")

            duplicate = db.one(
                "SELECT * FROM plugin_versions WHERE plugin_id = ? AND version = ? "
                "AND status NOT IN ('rejected', 'withdrawn')",
                (plugin_id, manifest["version"]),
            )
            if duplicate is not None:
                raise HTTPException(status_code=409, detail=f"版本 {manifest['version']} 已存在")

            sha256, size = store.put_file(tmp_path)
            version_id = uuid.uuid4().hex
            db.execute(
                "INSERT INTO plugin_versions(id, plugin_id, version, sha256, size, manifest, status,"
                " uploaded_by, changelog, created_at) VALUES (?,?,?,?,?,?, 'pending', ?,?,?)",
                (
                    version_id,
                    plugin_id,
                    manifest["version"],
                    sha256,
                    size,
                    json.dumps(manifest, ensure_ascii=False),
                    user.id,
                    changelog[:2000],
                    _now(),
                ),
            )
            db.execute(
                "UPDATE plugins SET updated_at = ? WHERE id = ?", (_now(), plugin_id)
            )
            return {
                "ok": True,
                "plugin_id": plugin_id,
                "version": manifest["version"],
                "status": "pending",
                "sha256": sha256,
                "message": "已进入审核队列",
            }
        finally:
            tmp_path.unlink(missing_ok=True)

    @app.get("/api/v1/me/plugins")
    def my_plugins(user: CurrentUser = Depends(current_user)) -> dict:
        plugins = db.query("SELECT * FROM plugins WHERE owner_id = ? ORDER BY updated_at DESC", (user.id,))
        out = []
        for plugin in plugins:
            versions = db.query(
                "SELECT version, status, created_at, review_note FROM plugin_versions "
                "WHERE plugin_id = ? ORDER BY created_at DESC",
                (plugin["id"],),
            )
            out.append(
                {
                    "plugin_id": plugin["id"],
                    "name": plugin["name"],
                    "status": plugin["status"],
                    "latest_version_id": plugin["latest_version_id"],
                    "versions": versions,
                }
            )
        return {"plugins": out}

    @app.post("/api/v1/plugins/{plugin_id}/versions/{version}/withdraw")
    def withdraw(
        plugin_id: str,
        version: str,
        user: CurrentUser = Depends(current_user),
    ) -> dict:
        row = db.one(
            "SELECT v.*, p.owner_id FROM plugin_versions v JOIN plugins p ON p.id = v.plugin_id "
            "WHERE v.plugin_id = ? AND v.version = ?",
            (plugin_id, version),
        )
        if row is None:
            raise HTTPException(status_code=404, detail="版本不存在")
        if row["owner_id"] != user.id and not user.is_admin:
            raise HTTPException(status_code=403, detail="无权撤回")
        if row["status"] != "pending":
            raise HTTPException(status_code=409, detail="只有待审核的版本可以撤回")
        db.execute(
            "UPDATE plugin_versions SET status = 'withdrawn', reviewed_at = ? WHERE id = ?",
            (_now(), row["id"]),
        )
        _audit(db, row["id"], user.id, "withdraw", "")
        return {"ok": True, "status": "withdrawn"}

    # ---------------- 审核 ----------------

    @app.get("/api/v1/admin/reviews")
    def review_queue(
        status: str = Query(default="pending"),
        _: CurrentUser = Depends(admin_user),
    ) -> dict:
        rows = db.query(
            "SELECT v.*, p.name AS plugin_name, u.name AS uploader FROM plugin_versions v "
            "JOIN plugins p ON p.id = v.plugin_id JOIN users u ON u.id = v.uploaded_by "
            "WHERE v.status = ? ORDER BY v.created_at ASC",
            (status,),
        )
        items = [
            {
                "version_id": row["id"],
                "plugin_id": row["plugin_id"],
                "plugin_name": row["plugin_name"],
                "version": row["version"],
                "sha256": row["sha256"],
                "size": row["size"],
                "changelog": row["changelog"],
                "uploader": row["uploader"],
                "uploader_id": row["uploaded_by"],
                "status": row["status"],
                "created_at": row["created_at"],
            }
            for row in rows
        ]
        return {"queue": items, "total": len(items)}

    @app.post("/api/v1/admin/reviews/{version_id}")
    def review(
        version_id: str,
        body: dict,
        admin: CurrentUser = Depends(admin_user),
    ) -> dict:
        action = str(body.get("action") or "").strip()
        note = str(body.get("note") or "")[:2000]
        if action not in ("approve", "reject"):
            raise HTTPException(status_code=400, detail="action 只能是 approve / reject")

        row = db.one("SELECT * FROM plugin_versions WHERE id = ?", (version_id,))
        if row is None:
            raise HTTPException(status_code=404, detail="版本不存在")
        if row["status"] != "pending":
            raise HTTPException(status_code=409, detail=f"当前状态 {row['status']} 不能审核")
        # 四眼原则：上传者不能审自己的包
        if row["uploaded_by"] == admin.id:
            raise HTTPException(status_code=403, detail="不能审核自己上传的版本")

        if action == "approve":
            db.execute(
                "UPDATE plugin_versions SET status = 'approved', reviewed_by = ?, reviewed_at = ?,"
                " review_note = ? WHERE id = ?",
                (admin.id, _now(), note, version_id),
            )
            plugin = db.one("SELECT * FROM plugins WHERE id = ?", (row["plugin_id"],))
            latest = (
                db.one("SELECT * FROM plugin_versions WHERE id = ?", (plugin["latest_version_id"],))
                if plugin and plugin["latest_version_id"]
                else None
            )
            if latest is None or _version_tuple(row["version"]) >= _version_tuple(latest["version"]):
                db.execute(
                    "UPDATE plugins SET latest_version_id = ?, status = 'active', updated_at = ? WHERE id = ?",
                    (version_id, _now(), row["plugin_id"]),
                )
        else:
            db.execute(
                "UPDATE plugin_versions SET status = 'rejected', reviewed_by = ?, reviewed_at = ?,"
                " review_note = ? WHERE id = ?",
                (admin.id, _now(), note, version_id),
            )

        _audit(db, version_id, admin.id, action, note)
        return {"ok": True, "action": action, "version_id": version_id}

    @app.post("/api/v1/admin/plugins/{plugin_id}/revoke")
    def revoke_plugin(
        plugin_id: str,
        body: dict,
        admin: CurrentUser = Depends(admin_user),
    ) -> dict:
        note = str(body.get("note") or "")[:2000]
        plugin = db.one("SELECT * FROM plugins WHERE id = ?", (plugin_id,))
        if plugin is None:
            raise HTTPException(status_code=404, detail="插件不存在")
        db.execute(
            "UPDATE plugins SET status = 'revoked', updated_at = ? WHERE id = ?",
            (_now(), plugin_id),
        )
        if plugin["latest_version_id"]:
            db.execute(
                "UPDATE plugin_versions SET status = 'revoked' WHERE id = ?",
                (plugin["latest_version_id"],),
            )
            _audit(db, plugin["latest_version_id"], admin.id, "revoke", note)
        return {"ok": True, "status": "revoked"}

    @app.get("/api/v1/admin/stats")
    def stats(_: CurrentUser = Depends(admin_user)) -> dict:
        return {
            "plugins": db.one("SELECT COUNT(*) AS n FROM plugins")["n"],
            "versions": db.one("SELECT COUNT(*) AS n FROM plugin_versions")["n"],
            "pending": db.one("SELECT COUNT(*) AS n FROM plugin_versions WHERE status='pending'")["n"],
            "downloads": db.one("SELECT COUNT(*) AS n FROM downloads")["n"],
        }

    # ---------------- 下载 ----------------

    def _approved_version(plugin_id: str, version: str) -> tuple[dict, dict]:
        plugin = db.one("SELECT * FROM plugins WHERE id = ?", (plugin_id,))
        if plugin is None or plugin["status"] != "active":
            raise HTTPException(status_code=404, detail="插件不存在或已下架")
        row = db.one(
            "SELECT * FROM plugin_versions WHERE plugin_id = ? AND version = ? AND status = 'approved'",
            (plugin_id, version),
        )
        if row is None:
            raise HTTPException(status_code=404, detail="版本不存在或未通过审核")
        return plugin, row

    @app.get("/api/v1/plugins/{plugin_id}/versions/{version}/download-url")
    def download_url(
        plugin_id: str,
        version: str,
        request: Request,
        user: CurrentUser = Depends(current_user),
    ) -> dict:
        _, row = _approved_version(plugin_id, version)
        expires_at = int(time.time()) + settings.download_ttl
        sig = sign_download(settings.hmac_secret, plugin_id, version, expires_at)
        base = str(request.base_url).rstrip("/")
        return {
            "url": f"{base}/api/v1/download/{plugin_id}/{version}?exp={expires_at}&sig={sig}",
            "expires_at": expires_at,
            "sha256": row["sha256"],
        }

    @app.get("/api/v1/download/{plugin_id}/{version}")
    def download(
        plugin_id: str,
        version: str,
        exp: int = Query(...),
        sig: str = Query(...),
        user: CurrentUser = Depends(current_user),
    ):
        if not verify_download(settings.hmac_secret, plugin_id, version, exp, sig):
            raise HTTPException(status_code=403, detail="下载链接无效或已过期")
        _, row = _approved_version(plugin_id, version)
        if not store.exists(row["sha256"]):
            raise HTTPException(status_code=410, detail="包内容已丢失")
        db.execute(
            "INSERT INTO downloads(id, plugin_id, version_id, user_id, created_at) VALUES (?,?,?,?,?)",
            (uuid.uuid4().hex, plugin_id, row["id"], user.id, _now()),
        )
        return FileResponse(
            store.path_for(row["sha256"]),
            media_type="application/zip",
            filename=f"{plugin_id}-{version}.zip",
            headers={
                "X-Plugin-Sha256": row["sha256"],
                "Cache-Control": "private, no-store",
            },
        )

    @app.exception_handler(ValidationError)
    async def _validation_handler(request: Request, exc: ValidationError):
        return JSONResponse(status_code=400, content={"detail": str(exc)})

    return app


def _audit(db: Database, version_id: str, reviewer_id: str, action: str, note: str) -> None:
    db.execute(
        "INSERT INTO reviews(id, version_id, reviewer_id, action, note, created_at) VALUES (?,?,?,?,?,?)",
        (uuid.uuid4().hex, version_id, reviewer_id, action, note, _now()),
    )


app = create_app()
