"""外部插件全链路验收：安装 → 加载 → 路由挂载 → status → 停用 → 升级 → 卸载。

全程用临时目录 + 临时 config.yml，**不碰真实的 data/zhishi.db 和 storage/**。

跑法（在 backend/ 下）：``python tests_plugins/verify_external.py``
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

# Windows 控制台默认 GBK，✓/✗ 会直接抛 UnicodeEncodeError
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")  # type: ignore[union-attr]
    except (AttributeError, OSError):
        pass

DEMO_DIR = Path(__file__).resolve().parent / "hello"

# ---- 先把 config 指到临时目录，再 import src.core.config ----
_TMP = Path(tempfile.mkdtemp(prefix="zhishi-plugin-verify-"))
CONFIG_PATH = _TMP / "config.yml"
STORAGE_DIR = _TMP / "storage"
CONFIG_PATH.write_text(
    "\n".join(
        [
            f"storage_dir: {STORAGE_DIR.as_posix()}",
            f"image_base_dir: {(STORAGE_DIR / 'images').as_posix()}",
            f"database_url: sqlite:///{(_TMP / 'zhishi.db').as_posix()}",
            "plugins:",
            "  builtin: {}",
            "  external: {}",
            "  allow_unsigned: false",
            "  mcp_servers: []",
            "",
        ]
    ),
    encoding="utf-8",
)

os.environ["ZHISHI_CONFIG"] = str(CONFIG_PATH)

import httpx  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402

from src.api.system import router as system_router  # noqa: E402
from src.core.config import config  # noqa: E402
from src.core.errors import AppError  # noqa: E402
from src.plugins import external, hooks  # noqa: E402
from src.plugins.registry import plugin_registry  # noqa: E402

PASS = 0


class Client:
    """极简同步客户端：httpx 0.28 的 ASGITransport 只有异步实现，所以每次请求跑一个 loop。"""

    def __init__(self, app) -> None:
        self._app = app

    def request(self, method: str, url: str, **kwargs):
        async def _go():
            transport = httpx.ASGITransport(app=self._app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
                return await c.request(method, url, **kwargs)

        return asyncio.run(_go())

    def get(self, url: str, **kwargs):
        return self.request("GET", url, **kwargs)

    def post(self, url: str, **kwargs):
        return self.request("POST", url, **kwargs)

    def patch(self, url: str, **kwargs):
        return self.request("PATCH", url, **kwargs)

    def delete(self, url: str, **kwargs):
        return self.request("DELETE", url, **kwargs)


def check(name: str, cond: bool, detail: object = "") -> None:
    global PASS
    if not cond:
        print(f"✗ {name}  ←  {detail}")
        raise SystemExit(1)
    PASS += 1
    print(f"✓ {name}" + (f"   [{detail}]" if detail != "" else ""))


def make_zip(reply: str, *, folder: str = "hello", manifest_override: dict | None = None) -> bytes:
    """把 demo 插件打成 zip（顶层带一个目录，验证「单个子目录」的识别）。"""
    manifest = json.loads((DEMO_DIR / "plugin.json").read_text(encoding="utf-8"))
    if manifest_override:
        manifest.update(manifest_override)
    code = (DEMO_DIR / "main.py").read_text(encoding="utf-8").replace(
        'REPLY = "pong-v1"', f'REPLY = "{reply}"'
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"{folder}/plugin.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        zf.writestr(f"{folder}/main.py", code)
    return buf.getvalue()


def install_zip(client: Client, payload: bytes, name: str = "hello.zip"):
    return client.post(
        "/api/v1/system/plugins/install",
        files={"file": (name, payload, "application/zip")},
    )


def find_ext(status: dict, plugin_id: str):
    return next((p for p in status.get("external", []) if p["plugin_id"] == plugin_id), None)


def main() -> None:
    app = FastAPI()

    @app.exception_handler(AppError)
    async def _app_error_handler(_request, exc: AppError):
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.message})

    app.include_router(system_router)
    plugin_registry.mount_routes(app)
    client = Client(app)

    print(f"\n临时目录：{_TMP}\n")

    # ---------------- 1. 安装前 ----------------
    status = client.get("/api/v1/system/plugins").json()
    check("1. 安装前 external 为空", status["external"] == [], status["external"])
    check(
        "1b. status 带 plugins_dir / api_version / allow_unsigned",
        status["plugins_dir"].replace("\\", "/").endswith("storage/plugins")
        and status["api_version"] == "1"
        and status["allow_unsigned"] is False,
        f"{status['plugins_dir']} api={status['api_version']}",
    )
    check(
        "1c. 内置 english 仍带 source=builtin / official=true",
        all(p["source"] == "builtin" and p["official"] is True for p in status["builtin"]),
        [p["plugin_id"] for p in status["builtin"]],
    )
    check("1d. 装之前访问插件路由 404", client.get("/api/v1/plugins/hello/ping").status_code == 404)

    # ---------------- 2. 安装（multipart zip） ----------------
    resp = install_zip(client, make_zip("pong-v1"))
    check("2. 上传 zip 安装成功", resp.status_code == 200, resp.text[:300])
    body = resp.json()
    check(
        "2b. 安装结果字段齐全",
        body["install"]["plugin_id"] == "hello"
        and body["install"]["version"] == "0.1.0"
        and body["install"]["trust"] == "explicit"
        and body["install"]["upgraded"] is False,
        body["install"],
    )
    check("2c. 安装目录落地", (STORAGE_DIR / "plugins" / "hello" / "plugin.json").is_file())
    check(
        "2d. 装完立刻可用（reload 已挂路由）",
        body["plugin"] is not None and body["plugin"]["enabled"] is True,
        body["plugin"],
    )

    # ---------------- 3. status / 路由 / 工具 / 钩子 ----------------
    status = client.get("/api/v1/system/plugins").json()
    hello = find_ext(status, "hello")
    check("3. status 里出现 source=external", hello is not None and hello["source"] == "external", hello)
    check(
        "3b. official / version / api_version 都在",
        hello["official"] is False and hello["version"] == "0.1.0" and hello["api_version"] == "1",
        hello,
    )
    check(
        "3c. 路由 / 工具已登记",
        hello["routes"] == ["/ping"] and hello["tools"] == ["hello_hello_who"],
        hello,
    )
    check("3d. 信任依据 = explicit（通过安装接口装的）", hello["trust"] == "explicit", hello["trust"])

    resp = client.get("/api/v1/plugins/hello/ping")
    check("3e. 插件路由可访问", resp.status_code == 200 and resp.json()["reply"] == "pong-v1", resp.text)

    payload = hooks.emit("question.presented", {"id": "q1", "stem": "1+1=?"})
    check(
        "3f. question.presented 钩子生效",
        (payload.get("extensions") or {}).get("hello") == {"greeting": "你好"},
        payload,
    )

    tool_names = [t for pack in (plugin_registry.tools() or []) for t in pack.tools_names]
    check("3g. 插件工具进了 Agent 工具表", "hello_hello_who" in tool_names, tool_names)

    # ---------------- 4. 热重载拿到新代码 ----------------
    installed_main = STORAGE_DIR / "plugins" / "hello" / "main.py"
    installed_main.write_text(
        installed_main.read_text(encoding="utf-8").replace("pong-v1", "pong-v3"), encoding="utf-8"
    )
    client.post("/api/v1/system/plugins/reload")
    resp = client.get("/api/v1/plugins/hello/ping")
    check("4. reload 后拿到的是新代码（旧模块已清）", resp.json()["reply"] == "pong-v3", resp.text)
    hello_hooks = [h for h in hooks.handlers_for("question.presented") if h[1] == "hello"]
    check("4b. reload 后钩子没有叠加（只有 1 个）", len(hello_hooks) == 1, hooks.describe())

    # ---------------- 5. 升级（保留 data/） ----------------
    data_dir = STORAGE_DIR / "plugins" / "hello" / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / "note.txt").write_text("用户数据不能丢", encoding="utf-8")

    resp = install_zip(client, make_zip("pong-v2"))
    check(
        "5. 升级安装成功",
        resp.status_code == 200 and resp.json()["install"]["upgraded"] is True,
        resp.text[:300],
    )
    check("5b. 旧版本备份成 hello.bak", (STORAGE_DIR / "plugins" / "hello.bak").is_dir())
    check("5c. data/ 保留", (data_dir / "note.txt").read_text(encoding="utf-8") == "用户数据不能丢")
    resp = client.get("/api/v1/plugins/hello/ping")
    check("5d. 升级后跑的是新版本", resp.json()["reply"] == "pong-v2", resp.text)

    # ---------------- 6. 安装失败必须回滚 ----------------
    bad = install_zip(client, make_zip("pong-bad", manifest_override={"api_version": "99"}))
    check(
        "6. api_version 不匹配被拒",
        bad.status_code == 400 and "需要 api_version=99" in bad.json()["detail"],
        bad.json(),
    )
    resp = client.get("/api/v1/plugins/hello/ping")
    check("6b. 失败后已装版本没被搞坏", resp.json()["reply"] == "pong-v2", resp.text)
    check(
        "6c. 失败后插件仍在 status 里且启用",
        find_ext(client.get("/api/v1/system/plugins").json(), "hello")["enabled"] is True,
    )

    bad2 = install_zip(client, make_zip("x", manifest_override={"id": "Bad ID!"}))
    check("6d. 非法 id 被拒", bad2.status_code == 400 and "id 不合法" in bad2.json()["detail"], bad2.json())
    bad3 = install_zip(client, b"not a zip", name="broken.zip")
    check(
        "6e. 非 zip 被拒",
        bad3.status_code == 400 and "不是有效的 zip" in bad3.json()["detail"],
        bad3.json(),
    )

    # ---------------- 7. 停用 / 启用 ----------------
    resp = client.patch("/api/v1/system/plugins/hello", json={"enabled": False})
    check("7. 停用成功", resp.status_code == 200, resp.text[:300])
    hello = find_ext(resp.json(), "hello")
    check("7b. 停用后 enabled=false、路由清空", hello["enabled"] is False and hello["routes"] == [], hello)
    check("7c. 停用后路由消失（404）", client.get("/api/v1/plugins/hello/ping").status_code == 404)
    check(
        "7d. 停用后钩子也摘掉了",
        all(pid != "hello" for _p, pid, _h in hooks.handlers_for("question.presented")),
        hooks.describe(),
    )
    check(
        "7e. 停用后目录和 data/ 都还在",
        (STORAGE_DIR / "plugins" / "hello" / "plugin.json").is_file()
        and (data_dir / "note.txt").is_file(),
    )

    resp = client.patch("/api/v1/system/plugins/hello", json={"enabled": True})
    hello = find_ext(resp.json(), "hello")
    check(
        "7f. 启用后回来（路由重新挂上）",
        hello["enabled"] is True and client.get("/api/v1/plugins/hello/ping").status_code == 200,
        hello,
    )

    # ---------------- 8. 手动丢目录：信任边界 / 坏清单 ----------------
    bad_ver = STORAGE_DIR / "plugins" / "badver"
    bad_ver.mkdir(parents=True)
    (bad_ver / "plugin.json").write_text(
        json.dumps(
            {"id": "badver", "name": "坏版本", "version": "1.0.0", "api_version": "99", "entry": "main.py"},
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    (bad_ver / "main.py").write_text("PLUGIN={'id':'badver'}\ndef register(api): pass\n", encoding="utf-8")

    manual = STORAGE_DIR / "plugins" / "manual"
    manual.mkdir(parents=True)
    (manual / "plugin.json").write_text(
        json.dumps(
            {"id": "manual", "name": "手丢的", "version": "1.0.0", "api_version": "1", "entry": "main.py"},
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    (manual / "main.py").write_text("PLUGIN={'id':'manual'}\ndef register(api): pass\n", encoding="utf-8")

    status = client.post("/api/v1/system/plugins/reload").json()
    errors = {e["plugin_id"]: e["error"] for e in status["errors"]}
    check(
        "8. api_version 不匹配的目录被跳过并给出中文原因",
        "需要 api_version=99，当前 1" in errors.get("badver", ""),
        errors,
    )
    check(
        "8b. 未签名/未校验的手丢目录默认不加载",
        "allow_unsigned" in errors.get("manual", ""),
        errors,
    )
    check(
        "8c. 两者都不影响主流程（hello 仍可用）",
        find_ext(status, "hello")["enabled"] is True
        and client.get("/api/v1/plugins/hello/ping").status_code == 200,
    )

    cfg = CONFIG_PATH.read_text(encoding="utf-8").replace("allow_unsigned: false", "allow_unsigned: true")
    CONFIG_PATH.write_text(cfg, encoding="utf-8")
    config.reload()
    status = client.post("/api/v1/system/plugins/reload").json()
    loaded = find_ext(status, "manual")
    check(
        "8d. plugins.allow_unsigned: true 后手丢的目录能加载",
        loaded is not None and loaded["enabled"] is True and loaded["trust"] == "allow_unsigned",
        loaded,
    )
    config.reload()

    # ---------------- 9. JSON 指定目录安装 ----------------
    shutil.rmtree(manual)
    shutil.rmtree(bad_ver)
    resp = client.post("/api/v1/system/plugins/install", json={"path": str(DEMO_DIR)})
    check(
        "9. JSON 指定本地目录也能装",
        resp.status_code == 200 and resp.json()["install"]["source"] == "local",
        resp.text[:300],
    )
    check(
        "9b. 重装后 ping 回到包里的版本",
        client.get("/api/v1/plugins/hello/ping").json()["reply"] == "pong-v1",
    )
    resp = client.post("/api/v1/system/plugins/install", json={"path": str(_TMP / "nope")})
    check(
        "9c. 目录不存在给中文提示",
        resp.status_code == 400 and "目录不存在" in resp.json()["detail"],
        resp.json(),
    )

    # ---------------- 10. 卸载 ----------------
    resp = client.delete("/api/v1/system/plugins/hello")
    check("10. 卸载成功", resp.status_code == 200, resp.text[:300])
    un = resp.json()["uninstall"]
    check("10b. 返回 removed_code / data_kept", un["removed_code"] is True and un["data_kept"] is True, un)
    check(
        "10c. 代码目录没了（plugin.json / main.py 都没了）",
        not (STORAGE_DIR / "plugins" / "hello" / "plugin.json").exists()
        and not (STORAGE_DIR / "plugins" / "hello" / "main.py").exists(),
    )
    check("10d. data/ 还在", (data_dir / "note.txt").read_text(encoding="utf-8") == "用户数据不能丢")
    check("10e. 卸载后路由消失", client.get("/api/v1/plugins/hello/ping").status_code == 404)
    check(
        "10f. status 里没有 hello 了",
        find_ext(client.get("/api/v1/system/plugins").json(), "hello") is None,
    )

    resp = client.delete("/api/v1/system/plugins/english")
    check(
        "10g. 内置插件不能卸载（中文提示）",
        resp.status_code == 400 and "内置插件，不能卸载" in resp.json()["detail"],
        resp.json(),
    )
    resp = client.delete("/api/v1/system/plugins/ghost")
    check("10h. 卸载没装过的插件给 404", resp.status_code == 404, resp.json())
    resp = client.patch("/api/v1/system/plugins/ghost", json={"enabled": True})
    check("10i. 开关不存在的插件给 404", resp.status_code == 404, resp.json())

    # ---------------- 11. 远端骨架 ----------------
    try:
        external.install_from_remote("https://example.com", "hello")
    except NotImplementedError as exc:
        check("11. 远端安装桩抛 NotImplementedError（中文说明）", "远端安装尚未实现" in str(exc), str(exc))
    else:  # pragma: no cover
        check("11. 远端安装桩抛 NotImplementedError", False)

    # ---------------- 12. 嵌套入口 + 包内相对导入 ----------------
    nested = _TMP / "src_nested"
    (nested / "pkg").mkdir(parents=True)
    (nested / "plugin.json").write_text(
        json.dumps(
            {"id": "nested", "name": "嵌套入口", "version": "0.1.0",
             "api_version": "1", "entry": "pkg/plugin.py"},
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    (nested / "pkg" / "plugin.py").write_text(
        "from . import helper\n"
        "PLUGIN = {'id': 'nested', 'name': '嵌套入口'}\n"
        "def register(api):\n"
        "    api.route('/hi', helper.hi)\n",
        encoding="utf-8",
    )
    (nested / "pkg" / "helper.py").write_text(
        "def hi():\n"
        "    return {'ok': True, 'module': __name__}\n",
        encoding="utf-8",
    )
    resp = client.post("/api/v1/system/plugins/install", json={"path": str(nested)})
    check("12. entry 支持 pkg/plugin.py 这种嵌套路径", resp.status_code == 200, resp.text[:300])
    resp = client.get("/api/v1/plugins/nested/hi")
    check(
        "12b. 插件包内相对导入（from . import helper）可用",
        resp.status_code == 200 and resp.json()["module"] == "zhishi_plugin_nested.pkg.helper",
        resp.text,
    )
    check(
        "12c. 模块名统一带 zhishi_plugin_ 前缀（卸载能一把清）",
        any(m.startswith("zhishi_plugin_nested") for m in sys.modules),
        [m for m in sys.modules if m.startswith("zhishi_plugin")],
    )
    resp = client.delete("/api/v1/system/plugins/nested")
    check("12d. 卸载后模块也被清掉",
          resp.status_code == 200
          and not any(m.startswith("zhishi_plugin_nested") for m in sys.modules),
          [m for m in sys.modules if m.startswith("zhishi_plugin")])

    # ---------------- 13. 旧接口向后兼容 ----------------
    resp = client.request("PUT", "/api/v1/system/plugins/english", json={"enabled": True})
    check("13. PUT /plugins/{id} 仍能开关内置插件（向后兼容）",
          resp.status_code == 200
          and any(p["plugin_id"] == "english" and p["enabled"] for p in resp.json()["builtin"]),
          resp.text[:200])

    # ---------------- 14. 迁移期安全护栏 ----------------
    resp = install_zip(client, make_zip("x", manifest_override={"id": "english"}))
    check(
        "14. 外部插件与内置插件同 id 时，装得上但不加载（给中文原因）",
        resp.status_code == 200
        and resp.json()["plugin"]["enabled"] is False
        and "与内置插件同 id" in resp.json()["install"]["message"],
        resp.json()["install"]["message"],
    )
    shutil.rmtree(STORAGE_DIR / "plugins" / "english", ignore_errors=True)
    client.post("/api/v1/system/plugins/reload")

    legacy = STORAGE_DIR / "plugins" / "legacy" / "papers"
    legacy.mkdir(parents=True)
    (legacy / "p1.json").write_text('{"paper_id": "p1"}', encoding="utf-8")
    resp = install_zip(client, make_zip("x", manifest_override={"id": "legacy"}))
    check(
        "14b. 目标目录里已有非插件数据（如英语历史 papers/）时拒绝覆盖",
        resp.status_code == 400 and "不是插件" in resp.json()["detail"],
        resp.json(),
    )
    check(
        "14c. 拒绝安装后旧数据原样还在",
        (legacy / "p1.json").read_text(encoding="utf-8") == '{"paper_id": "p1"}',
    )

    print(f"\n全部通过（{PASS} 项）")


if __name__ == "__main__":
    try:
        main()
    finally:
        shutil.rmtree(_TMP, ignore_errors=True)
