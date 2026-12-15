# 知拾插件开发指南

> 状态：当前实现（2026-12）。本文是插件开发的**唯一入口**；
> 旧的开发手册、playbook、设计稿、实施计划、调研/验收/能力清单已删除，历史版本在 Git 里。
> 涉及具体 API 细节时，以 `backend/src/plugins/**` 代码和本文末尾列出的**现存参考文档**为准。

---

## 0. 先选路：30 秒判断

| 你要做的插件 | 应该走哪条路 | 为什么 |
|---|---|---|
| 随知拾一起发布、需要进 Windows 安装包/Android APK、或要用 Tina 提示词、技能、C6 自定义 UI、资料流水线 | **内置插件** | 主进程内运行，随包编译；Windows 安装版与 Android APK 均可用 |
| 官方/市场分发的插件 | **official / verified 外部插件** | 受信任外部插件走进程内；机制在，但当前仓库没有随包 official 包，需分发/签名链路（见 §5） |
| 自己或测试人员本地试装的社区 zip | **external explicit 插件** | 子进程沙箱；**目前只在带真实 Python 的开发后端可用，Windows 安装版和 Android APK 会拒载** |

> **最重要的当前限制：普通外部 zip 插件（explicit）在 0.4.1 安装包里 `fail-closed`，装进去也不会加载。**
> 这不是 bug，是沙箱缺少 Python 解释器的既有约束。见 [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)。
> 安装版确定可跑的是内置插件（当前 `doc_demo` 示例）；official/verified 机制存在，但当前仓库不提供开箱 official 包，需要分发/签名链路。

---

## 1. 运行环境与信任矩阵

> **Android 先说明**：当前正式 Android APK 是 **Chaquopy 独立包**：FastAPI 后端、前端和 ONNX
> 都内嵌在 APK 里，WebView 加载手机上的本机后端；插件运行在这个内嵌后端中，不是连远程页面壳。
> 构建入口是 `.github/workflows/android-chaquopy-probe.yml`（名字里的 probe 是历史命名）。
> 旧的 Capacitor 远程壳方案已废弃，归档在 `docs/archive/android-capacitor/`。
> `platforms` 仍按**后端运行环境**判断（`backend/src/core/zhixu_client.py`），APK 内是 android。

| 形态 | 运行宿主/信任 | 开发 Python 后端 | Windows PyInstaller 后端 | Android APK（Chaquopy） | 能用什么 |
|---|---|---|---|---|---|
| `builtin` 内置插件 | 主进程，全权限，official | ✅ | ✅ | ✅（构建时随 backend/src 打入） | 全部 API，含 host UI、prompt、skill、C6、material |
| 外部 `official` / `verified` | 主进程，受信任 | 机制可用；当前仓库 `official_plugins/` 为空，需要市场/签名链路 | 同左，取决于安装台账/分发构建 | 需随构建带 official_plugins/台账；当前未随包 official | 受信能力；`official` 由服务端/预装台账决定，**不是 manifest 自声明** |
| 外部 `explicit`（手装 zip） | 子进程沙箱，不可信 | ✅ | ❌ `fail-closed`：无独立沙箱解释器，拒载 | ❌ `fail-closed`：无子进程 runner | routes、tools、hooks、data/state、C2 页面等；不能用 host UI、prompt、skill、C6、material 等受信能力 |
| `allow_unsigned`（手拷目录） | 子进程沙箱，不可信 | ✅（仅开发） | ❌ | ❌ | 同 `explicit` |

当前仓库实际状态：

- 内置插件：`english`、`doc_demo`；
- `backend/official_plugins/`：当前只有 `__init__.py`，没有随包 official 插件；
- 外部示例：`backend/tests_plugins/*`（多数是受信能力示例，需要 verified 安装或内置）。

几个容易误解的点：

- manifest 里写 `"official": true` **不会**让插件变成 official；official 只来自内置插件或服务端写入的台账/签发标记。
- **本地 zip + 传入匹配的 sha256 会被记为 `verified`**，与 official 一样在进程内运行、可使用受信能力。
  自算 sha256 只是完整性校验，不是发布者认证；不受信的包不要传 `sha256`（不传才是 `explicit` 沙箱）。
  市场 official 验签失败也可能降级为 `verified`，见 §5 与 [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)。
- 外部插件安装成功 ≠ 加载成功。安装后看插件 `state` 和日志；打包版 explicit 会出现：

  ```text
  state: failed
  enabled: false
  routes: []
  error: 沙箱隔离加载失败：当前是打包运行（没有可用的 Python 解释器）……
  ```

- 开发版能跑 external explicit，不代表安装版/Android APK 也能跑：Android 是内嵌后端，但 explicit 仍缺独立沙箱子进程。

---

## 2. 当前能力与限制（务必先读）

### 2.1 外部 explicit 插件的边界

- 运行在子进程，不能 `import src.*`，拿不到数据库/Session；`api.data`、`api.state`、`api.data_dir` 通过宿主 RPC 代理。
- 不能使用 host UI、prompt、skill、C6、material 这些**信任门**能力；注册时会被丢弃并记 warning，不会让整个插件失败。
- C2 声明式页面可用（需要 `ui_page`），但页面数据源/按钮只能调用本插件自己注册的接口。
- 每次调用有 5 秒超时；CPU/内存/文件句柄没有配额；不是 OS 级沙箱，和宿主同一 OS 用户，理论上能读写用户有权访问的文件。
- `network` 权限目前只是声明，不是网络隔离；不要依赖它做安全承诺。
- 包大小上限 **20 MB**、解包后总字节上限 **20 MB**、文件数上限 **5000**；安装包内不能带原生扩展/系统命令等依赖。
- `api_version` 当前是 **1**；`id` 只能是小写字母、数字、下划线、连字符，长度 1–64；`platforms` 只能写 `android` / `desktop`，没有 `web`。
- 不要在 `plugin.json` 文件头写 UTF-8 BOM；会触发 JSON 解析失败。
- 不要依赖“插件页面出现在侧栏”而不检查插件是否真的加载；加载失败时页面不会注册。

### 2.2 内置插件的边界

- 运行在宿主主进程，**没有沙箱**；只应放第一方代码。
- 默认获得全部权限；不可卸载，只能禁用（配置 `plugins.builtin.<id>: false`）。
- 新内置插件必须修改代码并重新打包，不能通过“安装 zip”上线。
- 需要同时改 `backend/src/plugins/builtin/__init__.py`、PyInstaller spec（hiddenimports + 数据文件）、以及（如果要进 Android）Android 打包配置。

### 2.3 页面/UI 能力

- C2 声明式页面：插件不写前端代码，由主程序渲染；`nav` 决定左侧分组（`plugins` 默认 / `main` / `learning`）。详细组件/数据源/表单/动作见 [plugin-c2-page-api.md](./plugin-c2-page-api.md)。
- C6 sandbox iframe：需要 `ui_c6` 权限和 verified/official/内置信任；external explicit 不可用。见 [plugin-c6-sdk.md](./plugin-c6-sdk.md)。
- `api.extensions`（宿主 slot）与旧的 `.set` API 不是一回事；**使用当前 C2 文档里的 `api.extensions(slot, items)` 形式**。需要 `ui_slot` 权限。
- 插件不能直接改主程序前端；如果要新 UI，选 C2，确有必要再选 C6。

---

## 3. 开发方式 A：内置插件（推荐给第一方/安装版/Android）

### 3.1 目录

```text
backend/src/plugins/builtin/hello/
├─ __init__.py      # PLUGIN 元数据 + register(api)
├─ plugin.json      # 可选但推荐：version / api_version / description / permissions
└─ content.json     # 插件自己的静态数据（可选）
```

`__init__.py`：

```python
import json
from pathlib import Path

PLUGIN = {
    "id": "hello",
    "name": "Hello",
    "description": "内置插件示例",
    "default_enabled": True,
}

_DATA = json.loads((Path(__file__).parent / "content.json").read_text(encoding="utf-8"))


def register(api):
    api.route("/ping", lambda: {"ok": True, "hello": _DATA["text"]}, methods=("GET",))
    api.page(
        "home",
        {
            "type": "grid",
            "columns": 1,
            "children": [
                {"type": "heading", "text": "Hello", "level": 2},
                {"type": "text", "text": _DATA["text"]},
            ],
        },
        title="Hello",
        icon="note",
    )
```

`plugin.json`：

```json
{
  "id": "hello",
  "name": "Hello",
  "version": "0.1.0",
  "api_version": "1",
  "entry": "__init__.py",
  "official": true,
  "permissions": ["ui_page"]
}
```

### 3.2 注册

1. 在 `backend/src/plugins/builtin/__init__.py`：

   ```python
   BUILTIN_PLUGINS: tuple[str, ...] = ("english", "hello")
   ```

   这里写的是**模块名**；建议 `PLUGIN["id"]`、`plugin.json` 的 `id`、目录名保持一致。若模块名不能带连字符，就用下划线命名并统一使用。

2. 在 `backend/packaging/zhishi-backend.spec` 的 `hiddenimports` 加上：

   ```python
   "src.plugins.builtin.hello",
   ```

   目录下的 `plugin.json` / `content.json` 会随 spec 中的 `builtin` 数据目录一起打进包；确认你的数据文件确实在 `_internal/src/plugins/builtin/<id>/`。

3. 如需要 Android：当前 Chaquopy workflow 会把整个 `backend/src` 复制进 APK 的 Python 资源；新增内置模块随 `src` 一起打包，确认构建日志/APK 内文件存在。

### 3.3 测试

```powershell
# 开发后端
cd backend
..\.venv\Scripts\python.exe -m uvicorn src.main:app --host 127.0.0.1 --port 17793
```

```powershell
# 先登录拿 Cookie；页面摘要和插件接口都需要本地会话
curl.exe -c cookies.txt -X POST "http://127.0.0.1:17793/api/v1/auth/zhixu/login" `
  -H "Content-Type: application/json" `
  -d '{"username":"你@example.com","password":"你的密码"}'

# 页面摘要（应返回 source: builtin）
curl.exe -b cookies.txt "http://127.0.0.1:17793/api/v1/plugins-ui/pages?plugin_id=hello"
# 插件接口
curl.exe -b cookies.txt "http://127.0.0.1:17793/api/v1/plugins/hello/ping"
```

页面地址：`/plugins/hello/page/home`（浏览器里需要已登录）。

### 3.4 常见错误

- `plugin.json` 有 BOM → `JSONDecodeError: Unexpected UTF-8 BOM`，插件导入失败。用无 BOM UTF-8 保存。
- 忘了 hiddenimports → 开发版能导入，安装版 `ModuleNotFoundError`。
- 目录名/hiddenimports/PLUGIN id 不一致 → 页面或路由前缀对不上。
- 改了 `content.json` 没重新打 PyInstaller → 安装版还是旧文案。
- 打包时旧进程占用 `win-unpacked` → `EBUSY`；先退出正在运行的测试应用/后端。

---

## 4. 开发方式 B：外部 explicit 插件（社区/本地试用）

> 仅用于**开发版**验证界面/接口；安装版与 Android 目前不加载。给测试人员发 zip 前先确认目标环境有 Python 沙箱运行时。

### 4.1 最小目录

```text
hello/
├─ plugin.json
├─ main.py
└─ content.json       # 可选
```

`plugin.json`：

```json
{
  "id": "hello",
  "name": "Hello",
  "version": "0.1.0",
  "api_version": "1",
  "entry": "main.py",
  "description": "外部插件示例",
  "author": "you",
  "official": false,
  "permissions": ["ui_page"]
}
```

`main.py`：

```python
PLUGIN = {"id": "hello", "name": "Hello", "description": "外部插件示例"}


def ping():
    return {"ok": True}


def register(api):
    api.route("/ping", ping, methods=("GET",))
    api.page(
        "home",
        {
            "type": "grid",
            "columns": 1,
            "children": [
                {"type": "heading", "text": "Hello", "level": 2},
                {
                    "type": "text",
                    "text": "这个页面来自插件自己的声明；数据来自 GET /ping。",
                },
                {
                    "type": "button",
                    "label": "自检",
                    "action": {
                        "type": "route",
                        "path": f"/api/v1/plugins/{PLUGIN['id']}/ping",
                        "method": "GET",
                    },
                },
            ],
        },
        title="Hello",
        icon="note",
    )
```

要点：

- 只使用文档里当前存在的 API；外部 explicit 不要 `import src.*`。
- C2 页面必须声明 `ui_page`；否则页面被拒绝。
- 只声明你真正用到的权限；不要在 explicit 里声明 host UI / prompt / skill / C6 / material 并期待生效。
- 插件路由自动挂在 `/api/v1/plugins/<plugin_id>/...`；页面入口是 `/plugins/<plugin_id>/page/<name>`。
- 打包时把插件目录压缩为 zip，`plugin.json` 放 zip 根目录。

### 4.2 安装到开发版

```powershell
# 先登录拿 Cookie（示例：本地开发后端 17793）
curl.exe -c cookies.txt -X POST "http://127.0.0.1:17793/api/v1/auth/zhixu/login" `
  -H "Content-Type: application/json" `
  -d '{"username":"你@example.com","password":"你的密码"}'

curl.exe -b cookies.txt -F "file=@hello-0.1.0.zip" `
  "http://127.0.0.1:17793/api/v1/system/plugins/install"
```

也可以在设置页「插件」里选择本地 zip 安装（具体按钮位置以当前前端为准）。

安装后检查：

```powershell
curl.exe -b cookies.txt "http://127.0.0.1:17793/api/v1/system/plugins"
```

重点看：

```text
state: ready
enabled: true
trust: explicit
routes: [/ping]
pages: [{name: home, ...}]
```

若 `state: failed`，看 `state_error` 和插件日志；打包版出现「没有可用的 Python 解释器」是当前已知限制。

### 4.3 外部插件文件限制

- zip ≤ 20 MB（实际解包字节也 ≤ 20 MB），最多 5000 个条目。
- 路径不能逃逸；不支持安装时执行 pip/npm；运行环境是宿主提供的 Python/标准库。
- 安装是**显式**信任级别；它不会自动变成 verified/official。
- 插件目录里的数据路径使用 `api.data_dir`（需要 `storage:write`）；跨端同步数据用 `api.data`（需要 `plugin_data`），不要把静态资源放数据目录。

---

## 5. 开发方式 C：official / verified 分发

- 受信任外部插件仍是**进程内**运行，可用受信能力；但信任来自安装台账/服务端签发，而不是 manifest。
- 官方插件预装、停用/启用、市场升级、卸载和签名链见 [official-plugin-distribution.md](./official-plugin-distribution.md) 与 [zhixu-plugin-management.md](./zhixu-plugin-management.md)。
- 不要通过“把 zip 的 `official` 改成 true”来绕过信任门；当前代码不会认。
- 社区插件要进入官方分发，需要走服务端签名/审核/台账流程；本地 explicit 安装只是开发验证。

---

## 6. plugin.json 字段

必填：

| 字段 | 说明 |
|---|---|
| `id` | 小写字母、数字、`_`、`-`，1–64 位；路由/页面/数据目录的前缀 |
| `name` | 展示名 |
| `version` | 如 `0.1.0` |
| `api_version` | 当前必须兼容 `1`（写 `"1"` 或 `"1.0"`） |
| `entry` | 入口文件，相对插件根目录，不能逃逸 |

常用可选：

| 字段 | 说明 |
|---|---|
| `description` | 展示用 |
| `author` / `homepage` | 展示用 |
| `official` | **仅展示，不参与信任判定** |
| `permissions` | 权限数组；缺权限的能力会被拒绝/丢弃，见第 7 节 |
| `features` | 展示用能力清单 |
| `settings` | 设置页表单声明 |
| `platforms` | `["android"]` / `["desktop"]`；缺省全平台 |
| `depends` | 依赖插件及版本区间 |
| `pages` / `ui` / `data_usage` / `security` | 扩展元数据；当前页面以 `api.page()` 注册为准，详见 C2 文档 |

> 不要从旧文档复制 `api.extensions.set(...)`、旧的 `api.page(id=..., data=...)` 或“外部插件可 import 宿主”。这些都属于已删除/过时的写法。

---

## 7. 权限与信任门

权限在 manifest 的 `permissions` 中声明；**会实际检查**，不再只是展示。

### 7.1 当前已接线的权限

| 权限 | 用途 | 额外信任门 |
|---|---|---|
| `plugin_data` | `api.data` / `api.state`；也满足 `api.data_dir` 要求 | 无 |
| `storage:write` | `api.data_dir`，写插件数据目录 | 无 |
| `ui_page` | C2 `api.page` 声明式页面 | 无 |
| `ui_slot` | `api.extensions` 宿主 slot 扩展 | 无 |
| `events` | 业务事件订阅 `api.on_event` | 无 |
| `host_ui` | C2 host 组件（Tina 对话） | 内置 / verified / official |
| `prompt` | `api.prompt` 提示词槽位 | 内置 / verified / official |
| `skill` | `api.skill` 技能 | 内置 / verified / official |
| `material` | `api.material_kind` / `material_handler` | 内置 / verified / official |
| `ui_c6` | C6 sandbox iframe 自定义 UI | 内置 / verified / official |

### 7.2 仅保留枚举 / 当前没有公开可用 API 的权限

以下名字仍在 `ALL_PERMISSIONS` 常量里，但目前没有消费点或公开 API；**不要在插件里依赖**：

- `kb:read` / `kb:write` — 没有 `api.kb` 入口；
- `microphone` — 没有 `api.media.record` 入口；
- `parser` / `upload_source` — 没有对应公开 API；
- `network` — 只是声明，不是网络隔离；
- `ui_bundle` — 历史占位，已被 `ui_c6` 取代。

注意：

- `api.data_dir` 允许 `storage:write` **或** `plugin_data`（`api.py` 里 `require_any`）；本文旧版本只写了 `storage:write`，不完整。
- 外部 explicit 声明了受信能力，注册时会被**丢弃并记 warning**，不是整个插件失败；请检查插件日志/状态。
- 插件是本地 Python 代码，安装插件等于信任其代码；沙箱只是降低风险，不是 OS 级隔离。

---

## 8. 当前可用 API 一览

| API | 作用 | 关键限制 |
|---|---|---|
| `api.route(path, handler, methods=...)` | 注册插件 HTTP 接口，自动前缀 `/api/v1/plugins/<id>` | 路由必须在 `register()` 里同步注册；页面数据源/按钮目标必须是本插件已注册路由 |
| `api.page(name, layout, *, title=..., icon=..., nav=...)` | C2 声明式页面 | 需要 `ui_page`；`nav` 可为 `plugins`（默认）/`main`/`learning`；组件/数据绑定见 C2 文档 |
| `api.tool` | 注册 Tina 工具 | 工具调用跨沙箱；注意 5s 限制 |
| `api.on` / `api.on_event` | 同步钩子/事件订阅 | 钩子不得阻塞；事件能力需 `events` |
| `api.extensions(slot, items)` | 向宿主 slot 注入数据 | 用当前形式，不要用旧 `.set` |
| `api.data` / `api.state` / `api.data_dir` | 同步数据/本地状态/文件目录 | 后者需 `plugin_data` / `storage:write` |
| `api.prompt` / `api.skill` | 提示词槽位/技能 | 受信门；explicit 会被丢弃 |
| `api.material_kind` / `material_handler` | 资料流水线扩展 | 受信门 |
| C6 page | 自定义前端 bundle（sandbox iframe） | 需要 `ui_c6` + verified/official/内置；explicit 不可用 |

更细的字段、组件白名单、数据绑定、表单、C6 postMessage 协议：

- [plugin-c2-page-api.md](./plugin-c2-page-api.md)
- [plugin-c6-sdk.md](./plugin-c6-sdk.md)
- [plugin-nav.md](./plugin-nav.md)
- [plugin-material-pipeline.md](./plugin-material-pipeline.md)
- [plugin-prompt-skill-api.md](./plugin-prompt-skill-api.md)
- [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md)

---

## 9. 开发/测试流程清单

### 外部插件（开发版）

1. 写 `plugin.json`、入口和静态数据（无 BOM）。
2. zip 打包；大小/条目符合限制。
3. 启动带真实 Python 的开发后端并登录。
4. 安装 zip；确认 `state: ready`、`enabled: true`、`routes/pages` 正确。
5. 打开 `/plugins/<id>/page/<name>`，测数据源、按钮、空态、错误态。
6. 用 `pytest tests -k plugin` 跑后端插件回归（如改动宿主）。
7. 需要进安装版/Android → 转内置或 official/verified 流程；不要期待 explicit zip 在安装版生效。

### 内置插件

1. 放 `backend/src/plugins/builtin/<module>/`，注册 `BUILTIN_PLUGINS`。
2. 加 PyInstaller hiddenimports；确认数据文件。
3. 开发版测试接口/页面。
4. PyInstaller + Electron 重建安装包；用打包后的 `zhishi-backend.exe` 再测一次。
5. Android 包单独验证，不要把桌面测试当移动端测试。

### Windows 安装包（当前实际流程）

1. `frontend` 执行 `npm run build`（产物被后端托管）。
2. 在仓库根执行 PyInstaller，输出 `desktop/_newbackend/zhishi-backend/{zhishi-backend.exe,_internal}`：
   `python -m PyInstaller backend/packaging/zhishi-backend.spec --noconfirm --distpath desktop/_newbackend --workpath desktop/build`。
3. 准备 `desktop/app/backend-clean/`：放 `zhishi-backend.exe`、`_internal/`，并放运行 `config.yml`（测试环境 `zhixu.base_url: http://111.231.255.88:8769`）。不要放 `data/`、`storage/`、`tina.env`。
4. `cd desktop/app && npm run dist`，生成 `release/Zhishi-Setup-<version>.exe`。
5. 先停掉占用 `win-unpacked` 的应用/后端，否则 electron-builder 会 `EBUSY`。
6. 用打包后的 `zhishi-backend.exe` 再验证插件（内置插件直接测；explicit 会 fail-closed）。
7. 安装版本号与测试人员确认；不要在不必要时反复 bump 小版本。

### Android APK（当前正式路径）

- 当前正式 APK 是 Chaquopy 独立包：`backend/src`、`prompts`、`skills`、`frontend/dist`、ONNX 模型都打进 APK；
  WebView 加载本机 `127.0.0.1` 后端；AI/登录走构建时注入的 `zhixu_base_url`。
- GitHub Actions：`.github/workflows/android-chaquopy-probe.yml` → Run workflow → 输入 `zhixu_base_url`
  （测试环境 `http://111.231.255.88:8769`）→ artifact `chaquopy-probe-apk` → `app-debug.apk`。
- 当前 applicationId 仍是历史命名 `com.zhishi.probe`，应用名「竹渐」，versionName `0.1`；这是当前构建的实际值。
- 旧 Capacitor 远程壳方案（原 `.github/workflows/android-apk.yml`、旧 `apk生成技术方案/`）已废弃并归档到 `docs/archive/android-capacitor/`，不再作为正式构建。

`electron-builder.yml` 已用 `extraFiles` 把 `backend-clean` 放进安装目录；`assemble_desktop.ps1` 仍主要用于开发目录（`win-unpacked`），不是 NSIS 安装包的完整替代。

---

## 10. 文档地图

当前保留的插件参考文档（按需读，不要求全读）：

| 文档 | 内容 |
|---|---|
| [plugin-c2-page-api.md](./plugin-c2-page-api.md) | C2 声明式页面/host 组件/数据绑定/表单/动作 |
| [plugin-c6-sdk.md](./plugin-c6-sdk.md) | C6 sandbox iframe + postMessage SDK |
| [plugin-sandbox-isolation.md](./plugin-sandbox-isolation.md) | explicit 子进程隔离与安全边界 |
| [plugin-nav.md](./plugin-nav.md) | 插件页面侧栏入口 |
| [plugin-material-pipeline.md](./plugin-material-pipeline.md) | 资料类型与处理流水线 |
| [plugin-prompt-skill-api.md](./plugin-prompt-skill-api.md) | 提示词槽位/技能 API |
| [official-plugin-distribution.md](./official-plugin-distribution.md) | 官方插件预装/市场/签名分发 |
| [zhixu-plugin-management.md](./zhixu-plugin-management.md) | 云端插件管理与市场服务端 |
| [english-plugin.md](./english-plugin.md) | 当前 English 内置插件结构（生词本已合并） |
| 旧 English 文档（已归档） | [archive/english/](../archive/english/)，不再作为当前参考 |

> `docs/archive/reviews/review-*.md` 和 `docs/archive/qa/QA_*.md` 是历史审查/验收记录，可能引用已删除文档；不作为当前开发依据。

已删除的旧文档：`plugin-developer-guide.md`、`插件开发手册.md`、`plugin-dev-playbook.md`、`plugin-extension-design.md`、`plugin-implementation-plan.md`、`plugin-m1-player.md`、`plugin-server-research.md`、`plugin-system-acceptance.md`、`plugin-a1-contract.md`、`plugin-skills/`、`skills开发指南.md`、`english-plugin-assessment.md`、`插件系统调研-最新.md`、`插件系统现状评估.md`、`插件能力清单.md`、`插件能力扩展方案.md`。
如果旧文章/PR 里引用了这些名字，按本文档和上面的现存参考文档更新；不要把旧内容重新拷回仓库。
