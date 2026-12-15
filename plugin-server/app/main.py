"""插件市场服务器（最小可用版）。

设计取舍见 docs/plugins/zhixu-plugin-management.md：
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

from .admin import LoginRateLimiter, check_admin_origin, create_admin_router, make_admin_auth
from .config import Settings, load_settings, validate_security_settings
from .db import Database
from .security import (
    CurrentUser,
    hash_token,
    make_auth,
    sign_download,
    verify_download,
)
from .signing import load_private_key, public_key_b64, sign_version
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
    # 注意：review_note 是内部审核备注，只允许管理员/上传者（/me/plugins）看到，
    # 不能出现在匿名可访问的公开详情里。
    return {
        "version": row["version"],
        "sha256": row["sha256"],
        "size": row["size"],
        "changelog": row["changelog"],
        "status": row["status"],
        # 版本级官方标记 + Ed25519 签名（对 "plugin_id|version|sha256" 签名）。
        # 只有签名能在客户端还原并验签时，official 才成立；旧版本不继承。
        "official": bool(row.get("official")),
        "official_signature": row.get("official_signature"),
        "created_at": row["created_at"],
        "reviewed_at": row["reviewed_at"],
    }


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()
    # 生产环境默认凭据/短密钥直接拒绝启动（开发环境仅 warning）
    validate_security_settings(settings)
    db = Database(settings.database_url)
    store = BlobStore(settings.blob_dir)
    # official 签名私钥：加载失败直接拒绝启动（不能静默退化为「无签名」）
    signing_key = load_private_key(settings.signing_key)

    # 每次启动都按环境变量 upsert 种子账号：轮换 token 后旧 token 立即失效
    db.upsert_seed_user("admin", hash_token(settings.admin_token), is_admin=True, now=_now())
    db.upsert_seed_user("developer", hash_token(settings.dev_token), is_admin=False, now=_now())

    current_user = make_auth(db)
    # 管理员依赖同时接受 Bearer token（用于 curl/自动化）和审核后台的会话 cookie。
    admin_user = make_admin_auth(db, settings)
    login_limiter = LoginRateLimiter()

    app = FastAPI(title="知拾插件市场", version="0.1.0")

    app.state.db = db
    app.state.store = store
    app.state.settings = settings
    app.state.login_limiter = login_limiter
    app.state.signing_key = signing_key
    app.state.signing_public_key = public_key_b64(signing_key)

    app.include_router(create_admin_router(db, settings, login_limiter))

    @app.middleware("http")
    async def _admin_no_store(request: Request, call_next):
        """管理后台所有响应都禁止缓存（队列含上传者/sha256 等内部数据）。"""
        response = await call_next(request)
        path = request.url.path
        if path == "/admin" or path.startswith("/api/v1/admin/"):
            response.headers["Cache-Control"] = "no-store, private"
            response.headers["Pragma"] = "no-cache"
        return response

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
                    # 官方标记（插件级，由管理员在审核后台设置；客户端据此决定是否写
                    # 服务端 official 台账，仍要求 sha256 校验通过）
                    "official": bool(row.get("official")),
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
            "official": bool(plugin.get("official")),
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
            "SELECT v.*, p.name AS plugin_name, p.status AS plugin_status,"
            " p.official AS plugin_official, u.name AS uploader FROM plugin_versions v "
            "JOIN plugins p ON p.id = v.plugin_id LEFT JOIN users u ON u.id = v.uploaded_by "
            "WHERE v.status = ? ORDER BY v.created_at ASC",
            (status,),
        )
        items = [
            {
                "version_id": row["id"],
                "plugin_id": row["plugin_id"],
                "plugin_name": row["plugin_name"],
                "plugin_status": row["plugin_status"],
                "plugin_official": bool(row.get("plugin_official")),
                "version": row["version"],
                "sha256": row["sha256"],
                "size": row["size"],
                "changelog": row["changelog"],
                "uploader": row["uploader"],
                "uploader_id": row["uploaded_by"],
                "status": row["status"],
                "created_at": row["created_at"],
                "reviewed_at": row["reviewed_at"],
                "review_note": row["review_note"],
            }
            for row in rows
        ]
        return {"queue": items, "total": len(items)}

    @app.post("/api/v1/admin/reviews/{version_id}")
    def review(
        version_id: str,
        body: dict,
        request: Request,
        admin: CurrentUser = Depends(admin_user),
    ) -> dict:
        check_admin_origin(request)
        action = str(body.get("action") or "").strip()
        note = str(body.get("note") or "").strip()[:2000]
        if action not in ("approve", "reject"):
            raise HTTPException(status_code=400, detail="action 只能是 approve / reject")
        if action == "reject" and not note:
            raise HTTPException(status_code=400, detail="驳回必须填写备注（note 不能为空）")

        row = db.one("SELECT * FROM plugin_versions WHERE id = ?", (version_id,))
        if row is None:
            raise HTTPException(status_code=404, detail="版本不存在")
        if row["status"] != "pending":
            raise HTTPException(status_code=409, detail=f"当前状态 {row['status']} 不能审核")
        # 四眼原则：上传者不能审自己的包
        if row["uploaded_by"] == admin.id:
            raise HTTPException(status_code=403, detail="不能审核自己上传的版本")
        # 已下架插件不能靠「新版本过审」静默复活，必须先显式 restore
        plugin = db.one("SELECT * FROM plugins WHERE id = ?", (row["plugin_id"],))
        if plugin is not None and plugin["status"] == "revoked":
            raise HTTPException(
                status_code=409,
                detail="插件已下架（revoked），需先在后台『已下架』恢复（restore）后才能审核",
            )

        if action == "approve":
            db.execute(
                "UPDATE plugin_versions SET status = 'approved', reviewed_by = ?, reviewed_at = ?,"
                " review_note = ? WHERE id = ?",
                (admin.id, _now(), note, version_id),
            )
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
                # 新版本成为 latest 后，**插件级官方标记自动失效**：新版本还没有
                # 管理员签名，旧版本的签名不能继承给新版本（P2-2）。管理员需要
                # 审核后显式重新标记 official，才会对 latest 签名。
                db.execute(
                    "UPDATE plugins SET official = 0 WHERE id = ?", (row["plugin_id"],)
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
        request: Request,
        admin: CurrentUser = Depends(admin_user),
    ) -> dict:
        check_admin_origin(request)
        note = str(body.get("note") or "").strip()[:2000]
        if not note:
            raise HTTPException(status_code=400, detail="下架必须填写备注（note 不能为空）")
        plugin = db.one("SELECT * FROM plugins WHERE id = ?", (plugin_id,))
        if plugin is None:
            raise HTTPException(status_code=404, detail="插件不存在")
        if plugin["status"] == "revoked":
            return {"ok": True, "status": "revoked", "revoked_versions": 0, "already": True}

        # 下架是插件级安全处置：所有 approved / pending 版本一起 revoke，
        # 避免「只撤 latest，其它 approved 版本仍可被下载 / 被复活」。
        # P2-3：下架同时**清掉 official 与签名**——安全处置与官方信任必须联动；
        # restore 不会自动恢复 official，需要管理员重新审核/标记。
        rows = db.query(
            "SELECT id FROM plugin_versions WHERE plugin_id = ?"
            " AND status IN ('approved', 'pending')",
            (plugin_id,),
        )
        db.execute(
            "UPDATE plugins SET status = 'revoked', official = 0, updated_at = ? WHERE id = ?",
            (_now(), plugin_id),
        )
        db.execute(
            "UPDATE plugin_versions SET official = 0, official_signature = NULL WHERE plugin_id = ?",
            (plugin_id,),
        )
        for row in rows:
            db.execute(
                "UPDATE plugin_versions SET status = 'revoked', reviewed_by = ?, reviewed_at = ?"
                " WHERE id = ?",
                (admin.id, _now(), row["id"]),
            )
            _audit(db, row["id"], admin.id, "revoke", note)
        return {"ok": True, "status": "revoked", "revoked_versions": len(rows)}

    @app.post("/api/v1/admin/plugins/{plugin_id}/restore")
    def restore_plugin(
        plugin_id: str,
        body: dict,
        request: Request,
        admin: CurrentUser = Depends(admin_user),
    ) -> dict:
        """恢复被下架的插件（只解封插件，不复活历史版本、不恢复 official）。

        恢复后插件状态回到 active，但此前被 revoke 的版本仍是 revoked；需要新版本
        重新审核通过才会成为 latest，避免「一次 restore 把有问题版本全放出来」。
        official 已在下架时清空，恢复后必须由管理员显式重新标记（P2-3）。
        """
        check_admin_origin(request)
        note = str(body.get("note") or "").strip()[:2000]
        plugin = db.one("SELECT * FROM plugins WHERE id = ?", (plugin_id,))
        if plugin is None:
            raise HTTPException(status_code=404, detail="插件不存在")
        if plugin["status"] != "revoked":
            return {"ok": True, "status": plugin["status"], "restored": False}
        db.execute(
            "UPDATE plugins SET status = 'active', updated_at = ? WHERE id = ?",
            (_now(), plugin_id),
        )
        _audit(db, plugin["latest_version_id"] or "", admin.id, "restore", note)
        return {"ok": True, "status": "active", "restored": True}

    @app.post("/api/v1/admin/plugins/{plugin_id}/official")
    def set_plugin_official(
        plugin_id: str,
        body: dict,
        request: Request,
        admin: CurrentUser = Depends(admin_user),
    ) -> dict:
        """设置/取消插件的官方标记（审核后台按钮用）。

        official 是**版本级 + 密码学签名**：标记时对 **当前 latest approved 版本** 的
        ``plugin_id|version|sha256`` 用 Ed25519 私钥签名，签名随公开详情返回；客户端
        必须验签通过才写 official 台账。旧版本不继承（新版本过审后插件级标记自动
        失效，需要重新标记）。revoked 插件拒绝标记（P2-3）。
        """
        check_admin_origin(request)
        if not isinstance(body, dict) or "official" not in body:
            raise HTTPException(status_code=400, detail="请求体必须是 {\"official\": true/false}")
        value = body.get("official")
        if not isinstance(value, bool):
            raise HTTPException(status_code=400, detail="official 必须是布尔值")
        note = str(body.get("note") or "").strip()[:2000]
        plugin = db.one("SELECT * FROM plugins WHERE id = ?", (plugin_id,))
        if plugin is None:
            raise HTTPException(status_code=404, detail="插件不存在")
        if plugin["status"] == "revoked":
            raise HTTPException(status_code=409, detail="插件已下架（revoked），不能标记 official")
        if not value:
            db.execute(
                "UPDATE plugins SET official = 0, updated_at = ? WHERE id = ?",
                (_now(), plugin_id),
            )
            db.execute(
                "UPDATE plugin_versions SET official = 0, official_signature = NULL WHERE plugin_id = ?",
                (plugin_id,),
            )
            _audit(
                db,
                plugin["latest_version_id"] or "",
                admin.id,
                "unofficial",
                note,
            )
            return {"ok": True, "plugin_id": plugin_id, "official": False}

        latest_id = plugin["latest_version_id"]
        version_row = (
            db.one("SELECT * FROM plugin_versions WHERE id = ? AND status = 'approved'", (latest_id,))
            if latest_id
            else None
        )
        if version_row is None:
            raise HTTPException(
                status_code=400,
                detail="插件还没有已通过审核的版本，不能标记 official（先审核通过最新版本）",
            )
        signature = sign_version(
            signing_key,
            plugin_id,
            version_row["version"],
            version_row["sha256"],
        )
        # 只有 latest approved 版本拿到 official；其它版本一律清掉（旧版本不能继承）。
        db.execute(
            "UPDATE plugin_versions SET official = 0, official_signature = NULL WHERE plugin_id = ?",
            (plugin_id,),
        )
        db.execute(
            "UPDATE plugin_versions SET official = 1, official_signature = ? WHERE id = ?",
            (signature, version_row["id"]),
        )
        db.execute(
            "UPDATE plugins SET official = ?, updated_at = ? WHERE id = ?",
            (1, _now(), plugin_id),
        )
        _audit(
            db,
            version_row["id"],
            admin.id,
            "official",
            f"plugin_id={plugin_id} version={version_row['version']} "
            f"sha256={version_row['sha256']} {note}".strip(),
        )
        return {
            "ok": True,
            "plugin_id": plugin_id,
            "official": True,
            "version": version_row["version"],
            "sha256": version_row["sha256"],
            "official_signature": signature,
            "public_key": app.state.signing_public_key,
        }

    @app.get("/api/v1/admin/stats")
    def stats(_: CurrentUser = Depends(admin_user)) -> dict:
        return {
            "plugins": db.one("SELECT COUNT(*) AS n FROM plugins")["n"],
            "versions": db.one("SELECT COUNT(*) AS n FROM plugin_versions")["n"],
            "pending": db.one("SELECT COUNT(*) AS n FROM plugin_versions WHERE status='pending'")["n"],
            "approved": db.one("SELECT COUNT(*) AS n FROM plugin_versions WHERE status='approved'")["n"],
            "rejected": db.one("SELECT COUNT(*) AS n FROM plugin_versions WHERE status='rejected'")["n"],
            "revoked": db.one("SELECT COUNT(*) AS n FROM plugin_versions WHERE status='revoked'")["n"],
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
            # 版本级 official + 签名（客户端下载后按实际字节 sha256 重建签名串验签）
            "official": bool(row.get("official")),
            "official_signature": row.get("official_signature"),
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


def __getattr__(name: str):
    """惰性 ASGI 入口。

    ``uvicorn app.main:app`` 仍然可用，但 ``import app.main`` 不会立刻连库/建表/seed。
    这样测试/工具只 import ``create_app`` 时不会误连 ``PLUGIN_SERVER_DATABASE_URL``
    指向的库（此前模块级 ``app = create_app()`` 会在 import 时建表并写种子账号）。
    """
    if name == "app":
        return create_app()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

