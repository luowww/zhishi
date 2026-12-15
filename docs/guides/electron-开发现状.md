> **历史快照说明（2026-12 核对）**：本文是早期 Electron 审计记录，其中「electron-builder
> 没有 extraFiles / NSIS 安装包装上跑不起来」等结论已过时：当前 `desktop/app/electron-builder.yml`
> 已用 `extraFiles` 把 `backend-clean` 打进安装包。当前打包步骤以
> [plugin-development.md §9](../plugins/plugin-development.md) 和 `desktop/app/README.md` 为准。
>
# Electron 桌面端开发现状

> 调研对象：worktree `feature/electron-dev`（HEAD `c8bd8c4`），目录 `desktop/app/`（仓库里只有 8 个文件）。
> 调研方式：读代码 + 在本机实测（node v24.18.0 / npm 11.16.0 / Windows）。**没有改任何源码**。
> 实测产生的 `desktop/app/node_modules`、`desktop/app/release` 都在 gitignore 里，`git status` 干净。

---

## 0. 结论速览

| # | 问题 | 一句话结论 |
|---|---|---|
| 1 | 应用结构 | 纯外壳：`main.js` 做「单实例 + splash + 拉起后端 + 打开后端页面」，`preload.js` 暴露 `window.zhishi`（日志/版本信息），**没有 renderer 目录**，界面完全由后端托管。 |
| 2 | 开发模式 | `npm run start:dev` = `electron . --dev`，加载 **Vite 5173**（`VITE_DEV_SERVER_URL` 可覆盖），HMR 可用；但必须先有后端在 **7777** 上探活通过，而且跨源导致**写请求 403 / 登录态拿不到**，实际不可用。 |
| 3 | 和生产的关系 | 打包**不含前端 dist 也不含后端**：前端 dist 被 PyInstaller 塞进后端 exe 的 `_internal/frontend_dist`，后端 exe 靠手工/junction 放到 `Zhishi.exe` 旁边；`electron-builder.yml` 只打 `electron/**` + `package.json`；`npm run dist`（NSIS）没接后端，装上跑不起来。 |
| 4 | 内置后端 | 先探活 `127.0.0.1:7777/health`，没起就 spawn `zhishi-backend.exe`（或 `.venv` 的 python `-m src.main`），注入 `ZHISHI_DESKTOP=1` + `ZHISHI_PORT=7777`；退出时 `taskkill /T /F` 清理自己拉起的那个；**崩溃只记日志，不重启不提示**；和 `start.bat`（17777）**不会端口冲突**，但会两个进程共用同一个数据目录。 |
| 5 | 完成度 | 外壳骨架 + 打包链路是通的（`npm run pack` 实测成功）；缺 dev 跨源方案、端口占用/后端崩溃处理、`loadURL` 失败处理、日志 UI（preload 的 API 无人调用）、NSIS 带后端、mac 配置、桌面端 CI；`main.js/preload.js` 是 tsc 产物但 **.ts 源码不在仓库**。 |
| 6 | 能不能真跑 | `npm ci` 在**直连 GitHub 时会卡死在 Electron 下载**（实测 >2 分钟 0 字节），设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 后 6 秒装完；`npm run pack` 成功出 `Zhishi.exe`；但 `npm run start:dev` 在本 worktree（无 `.venv`、无 `desktop/zhishi-backend`）会卡在「无法启动本机后端」弹窗，且即使有后端也因跨源写请求 403 而不能真正用。 |

---

## 1. 应用结构

### 1.1 main.js 干了什么

文件：`desktop/app/electron/main.js`（404 行）。**注意它是 TypeScript 编译产物**（开头 `__createBinding` / `__importStar` 那套 tsc 辅助函数，第 1–35 行；`preload.js` 同理），但仓库里**没有对应的 `.ts` 源文件**（`git ls-files desktop` 只有 8 个文件，`desktop/app/electron/` 只有 `main.js`、`preload.js`）。→ 后续只能直接改编译产物。

| 职责 | 位置 | 说明 |
|---|---|---|
| 常量 | `main.js:41-45` | `DEV = argv.includes("--dev")`；`DEV_SERVER_URL = env.VITE_DEV_SERVER_URL \|\| http://localhost:5173`；`BACKEND_URL = env.ZHISHI_BACKEND_URL \|\| http://127.0.0.1:7777`；日志最多留 4000 行 |
| 窗口 | `main.js:259-287`（splash）、`337-376`（主窗口） | splash 420×220、无边框、`data:` URL 内联 HTML；主窗口 1440×960（最小 900×600）、`autoHideMenuBar: true`、`show: false` 等 `loadURL` 完成后再 `show()` |
| 菜单 | — | **没有** `Menu.setApplicationMenu`（grep `Menu` 只有两处 `autoHideMenuBar`：`main.js:265,351`）。按 Alt 会出现 Electron 默认菜单 |
| 生命周期 | `main.js:377-404` | 单实例锁 `requestSingleInstanceLock()`（377-380）+ `second-instance` 恢复/聚焦已有窗口（382-388）；`whenReady` → `registerIpc()` + `createWindow()`（389-396）；`activate`（mac）重建窗口；`window-all-closed` 非 mac 退出（398-401）；`before-quit` → `stopBackendIfStarted()`（402-404） |
| 单实例 | `main.js:377-388` | 已实现，符合预期 |
| 协议处理 | — | **没有**。无 `setAsDefaultProtocolClient`、无自定义协议、无 `will-navigate`、无 `did-fail-load`；只有一个 `setWindowOpenHandler`（`main.js:362-367`）把 http(s) 外链丢给系统浏览器，其余 `deny` |
| 安全设置 | `main.js:355-360` | `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`（splash 同样，`269-273`） |
| 图标 | `main.js:56-62` | 打包后找 `resourcesPath/logo.png`（由 `electron-builder.yml:34-36` 的 extraResources 提供）；开发时找 `desktop/app/public/logo.png` —— **该文件不存在**（`desktop/app/` 下只有 `build/`、`electron/`），所以开发时是 Electron 默认图标 |
| 日志 | `main.js:63-106` | `pushLog` 写内存环形缓冲 + `fs.appendFileSync` 到 `cwd/zhishi-backend.log` + `webContents.send("zhishi:backend-log")`；`attachStreamCapture` 按行切分 stdout/stderr |
| IPC | `main.js:317-336` | 3 个 handler：`zhishi:get-backend-logs` / `zhishi:clear-backend-logs` / `zhishi:open-backend-log-file` |

### 1.2 preload 暴露了什么

`desktop/app/electron/preload.js:4-22`，`contextBridge.exposeInMainWorld("zhishi", {...})`：

- `isElectron: true`（第 5 行）
- `platform`（6）、`backendUrl`（7，`env.ZHISHI_BACKEND_URL || http://127.0.0.1:7777`）
- `versions.electron/chrome`（8-11）
- `getBackendLogs()`（12）、`clearBackendLogs()`（13）、`openBackendLogFile()`（14）
- `onBackendLog(handler)`（15-21，返回取消订阅函数）

**但是：前端完全没用它。** 全仓库 grep `window.zhishi` / `isElectron` / `getBackendLogs`，命中只在 `preload.js`、`main.js` 和 `README.md` 里（`frontend/src` 零命中，唯一的 `window.zhishiSetAnswer` 是 `QuizQuestionInput.tsx:259` 里注入的判题回调，与此无关）。→ 这套「设置页看后端日志」的通道目前是**死代码**，界面上没有任何入口。

### 1.3 有没有 renderer 目录

没有。`desktop/app/` 下只有 `electron/`（main + preload）、`build/`（`installer.nsh`、`make_icon.py`）、3 个配置文件。界面来源：

- 打包/生产：`main.js:368` → `loadURL(`${BACKEND_URL}/`)`，即后端 `17777`→桌面 `7777` 的静态托管（`backend/src/main.py:222-249`，dist 由 `backend/src/core/paths.py:38-41` 定位）
- 开发：`main.js:368` → `loadURL(DEV_SERVER_URL)`，即 Vite 5173

`desktop/app/README.md:3-4` 也明说了：「Electron 只负责开窗口 + 拉起 Python 后端，**界面本身由后端托管**」。

---

## 2. 开发模式怎么跑（重点）

### 2.1 package.json 里的脚本

`desktop/app/package.json:7-13`：

```json
"start":      "electron .",              // 生产姿势：连 7777 的后端页面
"start:dev":  "electron . --dev",        // 开发姿势：连 Vite 5173
"icon":       "\"../../.venv/Scripts/python.exe\" build/make_icon.py",
"pack":       "electron-builder --win dir --x64",
"dist":       "electron-builder --win nsis --x64"
```

**没有** `dev` / `electron:dev` / 并行起 vite 的脚本（`concurrently`、`wait-on` 之类都没装，`dependencies: {}`、devDeps 只有 `electron` + `electron-builder`，见 `package.json:15-19`）。

### 2.2 dev 模式加载谁：**Vite 5173**

- `main.js:41` `DEV = process.argv.includes("--dev")`
- `main.js:42` `DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || "http://localhost:5173"`
- `main.js:368` `const target = DEV ? DEV_SERVER_URL : `${BACKEND_URL}/``

热更新：加载的是 Vite 的真实页面，所以 **React HMR / 热更新是有的**（Vite 客户端会连 5173 的 WebSocket）。主进程改动需要重启 `electron`（没有 electron-reloader / nodemon）。

### 2.3 但 dev 模式仍然强制要求「后端已在 7777 上活着」

`createWindow()` 第一件事就是 `ensureBackendReady()`（`main.js:337-345`）：

1. `checkHealth()` 打 `http://127.0.0.1:7777/health`（`main.js:149-161`）
2. 通了 → 跳过拉起，继续开窗（`main.js:288-292`）
3. 没通 → `tryStartBackend()`（`main.js:171-237`）：找 `zhishi-backend.exe` 或仓库根 `.venv\Scripts\python.exe`（`main.js:113-148`）；找不到就弹「无法启动本机后端」**模态框**（`main.js:294-303`）→ 关掉后才 `app.quit()`（`main.js:340-344`）
4. 拉起来了但 180 秒内没探活成功 → 弹「后端启动超时」（`main.js:305-314`）

所以 **`--dev` 并没有「前端独立跑」的能力**：它比生产模式只多了一个「页面来自 5173 而不是 7777」，后端照样要活着。

### 2.4 致命问题：dev 模式下前端连不上/写不了后端（跨源）

dev 时页面 origin 是 `http://localhost:5173`，而后端在 `http://127.0.0.1:7777`，中间**没有代理**（`frontend/vite.config.ts:9-12` 只配了 `host`/`port`，**没有 `server.proxy`**）。于是：

1. **前端不知道后端地址**：`frontend/src/lib/api.ts:17` `DEFAULT_API_BASE = import.meta.env.VITE_API_BASE ?? ""`；`api.ts:89-94` `isSameOriginHosted()` 在 `import.meta.env.DEV` 时**直接返回 false**。→ dev 页面打开后是「请输入服务器地址」界面，用户要手填 `127.0.0.1:7777`（存 localStorage，`api.ts:52-64`）。
2. **登录态拿不到**：会话 Cookie 是 `samesite="lax"`（`backend/src/api/auth.py:27-36`），前端 `fetch` 带 `credentials: "include"`（`api.ts:183-186`）。`localhost:5173 → 127.0.0.1:7777` 属于**跨站**（localhost ≠ 127.0.0.1），Lax Cookie 不会发送 → `/api/v1/*` 一律 401（`backend/src/main.py:104-105`）。填 `localhost:7777` 才算同站，但仍是跨源。
3. **写请求 403**：后端有 CSRF 同源校验，`backend/src/main.py:107-115`：`POST/PUT/PATCH/DELETE` 时 `urlparse(origin).netloc != host` 就 403「跨站请求被拒绝」。dev 下 `origin = localhost:5173`、`host = localhost:7777` → 必然不等 → **所有写操作 403**。

旧 Capacitor 壳曾为此改用 `server.url`（已废弃）；当前 Android APK 用 Chaquopy 内嵌后端，WebView 加载本机同源页面。Electron dev 模式**没有对应方案**。

→ 结论：**Electron dev 模式目前只能当「纯 UI 预览」用**（看布局、跑 HMR），任何要登录/写数据的操作都会失败。日常开发实际上还是「浏览器开 17777」（`start.bat` + `frontend npm run build`）或「浏览器开 5173 + 手填地址看界面」。

### 2.5 另外两个 dev 侧的坑

- **Vite 没起时**：`main.js:369` 的 `await mainWindow.loadURL(target)` 没有 try/catch，也没有 `did-fail-load` 处理。实测（见 §6.4）会抛 `UnhandledPromiseRejectionWarning: ERR_CONNECTION_REFUSED`，主窗口 `show()` 永远不执行，**splash 卡在「正在启动本地服务…」，进程不退出**。
- **`frontend/run.bat` 过期**：它提示「另开终端运行 `npm run electron:dev`」，但 `frontend/package.json:6-16` 里没有这个脚本（只有 `dev/build/lint/test/preview/cap:*`）。照着跑会报 Missing script。

### 2.6 能照抄的命令序列（当前代码下的「事实可用」姿势）

```powershell
# 0) 一次性：仓库根准备 python venv + 前端依赖
cd D:\path\to\zhishi
install.bat                                  # 建 .venv + pip install（见 install.bat:1-40）
cd frontend; npm ci; cd ..                   # 前端依赖（约 1-3 分钟）

# 1) 起后端（17777，浏览器开发用）
start.bat                                    # 等价：cd backend && ..\.venv\Scripts\python.exe -m src.main

# 2A) 纯 UI 开发（推荐）：浏览器打开 5173，不经过 Electron
cd frontend; npm run dev                     # http://127.0.0.1:5173

# 2B) 想在 Electron 壳里看 UI（只能看，不能写）：
#     a. 先让 7777 上有个后端（注意是 7777，不是 17777）
cd backend
$env:ZHISHI_DESKTOP="1"; $env:ZHISHI_PORT="7777"; ..\.venv\Scripts\python.exe -m src.main
#     b. 另开终端
cd frontend; npm run dev
#     c. 再开一个终端
cd desktop\app
npm ci                                       # 首次：见 §6.1 的 ELECTRON_MIRROR
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
npm run start:dev                            # = electron . --dev → 加载 localhost:5173
```

> 想省掉「7777 后端」这一步的话，必须先改代码（见 §7 建议），当前代码做不到。

---

## 3. 和生产的关系（打包链路）

### 3.1 三段式，Electron 只负责最后一段

`backend/packaging/assemble_desktop.ps1`（仓库里唯一的「一键组装」脚本）：

1. `assemble_desktop.ps1:25-30` → 调 `build_backend.ps1` 跑 PyInstaller，产出 `desktop/zhishi-backend/{zhishi-backend.exe,_internal}`
2. `assemble_desktop.ps1:36-41` → `cd frontend && npm run build`（dist 是给**后端**吃的）
3. `assemble_desktop.ps1:43-56` → `cd desktop/app && npm run icon && npm run pack`
4. `assemble_desktop.ps1:62-78` → 把 `desktop/zhishi-backend` 用 **junction**（或 `-CopyBackend` 时复制）放到 `release/win-unpacked/zhishi-backend`

### 3.2 前端 dist 怎么进去的：**进后端 exe，不进 Electron**

- `backend/packaging/zhishi-backend.spec:31-32`：`frontend/dist` 存在就作为 `("frontend_dist")` 打进 PyInstaller 包
- 运行时定位：`backend/src/core/paths.py:38-41` —— 冻结时 `sys._MEIPASS/frontend_dist`，开发时 `<repo>/frontend/dist`
- 托管：`backend/src/main.py:53` + `222-249`（挂 `/assets`，其余回退 `index.html`）
- 结果：`electron-builder.yml:3-6` 明说「不打包 dist/，也不打包 node_modules」

### 3.3 后端 exe 怎么进去的：**不进包，放旁边**

`electron-builder.yml` **没有 `extraFiles` / `extraResources` 后端**，靠 `assemble_desktop.ps1:62-78` 事后放；`main.js:113-130` 的查找顺序也印证了这个约定：

```
env ZHISHI_BACKEND_EXE
→ <exeDir>/zhishi-backend/zhishi-backend.exe     // 打包后（junction 或拷贝）
→ <exeDir>/zhishi-backend.exe
→ <repo>/desktop/zhishi-backend/zhishi-backend.exe  // 开发
→ resourcesPath/zhishi-backend/zhishi-backend.exe   // 老方案
```

（`appDir()` 见 `main.js:107-112`：打包=exe 所在目录；开发=`desktop/`。**注意 108 行注释写的「开发：仓库 frontend/」是错的**，实际解析到 `desktop/`。）

### 3.4 electron-builder.yml 逐项

| 配置 | 位置 | 内容 |
|---|---|---|
| 元信息 | `13-15` | `appId: com.zhishi.app`、`productName: Zhishi`、copyright |
| 输出 | `17-19` | `output: release`、`buildResources: build` |
| electronDist | `23` | `node_modules/electron/dist`（避免 electron-builder 再从 GitHub 下 115 MB） |
| files | `27-31` | 只打 `electron/**/*` + `package.json`，排除 `*.map` / `*.ts` → 实测 `app.asar` 只有 **16.8 KB** |
| extraResources | `34-36` | `../../frontend/public/logo.png` → `resources/logo.png`（给窗口图标用） |
| win | `38-43` | `icon: build/icon.ico`；target 只有 `dir` + `x64` |
| 语言包 | `46-48` | 只留 `zh-CN`、`en-US`（省 ~40 MB） |
| nsis | `51-57` | `oneClick: false`、`perMachine: false`、`allowToChangeInstallationDirectory: true`、`deleteAppDataOnUninstall: false`、`include: build/installer.nsh` |
| **没有** | — | 没有 `mac` / `linux` 段、没有 `extraFiles`（后端）、没有 `asarUnpack`、没有 `publish`/自动更新 |

### 3.5 installer.nsh 干什么

`desktop/app/build/installer.nsh:5-12`：定义 `customUnInstall` 宏 —— 卸载时弹一次 MessageBox，「是否同时删除知拾的学习数据（资料、题库、笔记、对话记录）？」，选「是」才 `RMDir /r "$INSTDIR\zhishi-backend\storage"` 和 `...\data`，默认保留。配合 `deleteAppDataOnUninstall: false`。

⚠️ 前提是后端目录在 `$INSTDIR\zhishi-backend` —— 但 `npm run dist` 目前**根本不会把后端打进去**（没有 `extraFiles`），所以这个安装包即使装上也起不来（`desktop/app/README.md:97-98` 把它列为待办）。`pack`（dir 模式）+ 手工 junction 才是现在唯一能跑的路径。

---

## 4. 内置后端

### 4.1 端口：**7777**（后端默认是 17777）

- `main.js:43` `BACKEND_URL = env.ZHISHI_BACKEND_URL || "http://127.0.0.1:7777"`
- `main.js:189-197` 注入环境变量：`ZHISHI_DESKTOP=1`、`ZHISHI_PORT = env.ZHISHI_PORT || "7777"`、`PYTHONUNBUFFERED=1`、`PYTHONIOENCODING=utf-8`
- 后端侧：`backend/src/main.py:265-269` 读 `ZHISHI_PORT`，默认 `17777`；`256-264` 由 `is_frozen()` 或 `ZHISHI_DESKTOP` 判定 desktop 模式 → 绑 `127.0.0.1` 而不是 `0.0.0.0`、关掉 reload（`300-303`）
- 打包入口另有一层兜底：`backend/packaging/desktop_entry.py:20` `os.environ.setdefault("ZHISHI_DESKTOP", "1")`

→ 两边**对得上**（README 踩坑 #3 `README.md:78-79` 记录过这个 7777/17777 的坑，代码里已经修好）。桌面端刻意用 7777，与开发用的 17777 分开。

### 4.2 进程管理

- 拉起：`main.js:201-217`，exe 用 `spawn(exe, [], {cwd: exeDir, windowsHide: true, stdio: ["ignore","pipe","pipe"]})`；开发时用 `spawn(python, ["-m","src.main"], {cwd: <repo>/backend})`（`main.js:133-146`、`211-216`）
- 探活：每 800 ms 打一次 `/health`，最长 180 s（`main.js:162-170`）
- 已存在就不抢：`main.js:288-292`（探活通过就「检测到本机后端已在运行，跳过拉起」）
- 日志：stdout/stderr 逐行进内存（4000 行）+ 追加到 `<后端 cwd>/zhishi-backend.log`（`main.js:63-106`）
- 清理：`main.js:238-258` `stopBackendIfStarted()`，Windows 下 `taskkill /pid <pid> /T /F`；只在 `weStartedBackend === true` 时执行，由 `before-quit` 触发（`main.js:402-404`）
- 崩溃：`main.js:220-227` 只 `pushLog("后端已退出 code=...")` 然后 `backendProcess = null`。**没有重启、没有弹窗、没有通知渲染进程**（日志是通过 IPC 推的，但没人订阅，见 §1.2）→ 表现就是页面还在、所有请求失败。
- 兜底：进程被强杀（任务管理器 / SIGKILL / 蓝屏前的强制关闭）时 `before-quit` 不触发 → 后端变孤儿进程继续占 7777（下次启动会被「探活通过」逻辑接管，所以不致命）。

### 4.3 和手动 `start.bat` 起的后端冲突吗？

**端口不冲突**：`start.bat:11-15` 起的是 17777（默认），Electron 用 7777，互不干扰。

**数据目录会撞**：`backend/src/core/paths.py:25-30` 里 `runtime_dir()` 在非冻结时是**仓库根目录**。所以：
- `start.bat` 起的 17777 实例 → 数据在 `<repo>/data/`、`<repo>/storage/`
- 开发模式下 Electron 拉起的 `python -m src.main`（`main.js:211-216`，cwd=`<repo>/backend`）→ 同样 `runtime_dir()` = 仓库根 → **同一套 SQLite + chroma + storage**

两个 uvicorn 同时读写同一个 SQLite/Chroma 是有风险的（SQLite 有写锁，Chroma 有本地索引目录）。打包后反而没这问题：冻结时 `runtime_dir()` = exe 所在目录（`paths.py:27-28`），即 `zhishi-backend/` 旁路目录。

另外：dev 的 Electron 实例（app name `zhishi-desktop`）和打包的 `Zhishi.exe`（productName `Zhishi`）userData 目录不同 → 单实例锁不互斥，**可以同时开两个**，两个都想抢 7777，后起的那个会 spawn 后端失败/超时。

### 4.4 端口被占 / 后端起不来时会发生什么

- 7777 被别的程序占着且 `/health` 返回 2xx → `main.js:289-292` 认为「后端已在运行」，直接 `loadURL("http://127.0.0.1:7777/")` → **加载到别人的服务**，界面全错（无任何来源校验）
- 7777 被占但 `/health` 不是 2xx → 照样 spawn 后端 → uvicorn 绑端口失败退出（`exit code≠0`，只记日志）→ `waitForBackend` 空转 180 s → 弹「后端启动超时」（`main.js:305-314`）。**没有换端口的逻辑**（没有 `portfinder` 之类）
- 找不到后端 exe/python → 弹「无法启动本机后端」（`main.js:294-303`），关掉弹窗后 `app.quit()`
- 实测打包版（`release/win-unpacked/Zhishi.exe`，旁边没有 `zhishi-backend/`）：进程起 4 个、10 秒后仍存活等用户点弹窗，**不会自动退出**（弹窗是模态的，`dialog.showMessageBox` 在 await）

---

## 5. 完成度评估

### 5.1 已经通了

| 项 | 依据 |
|---|---|
| 单实例 + 二次启动聚焦 | `main.js:377-388` |
| splash → 探活 → 开窗 → 关 splash 的完整时序 | `main.js:337-376` |
| 拉起内置后端（exe / python 两种） | `main.js:171-237`，候选路径 `113-148` |
| 端口/env 与后端对齐（7777） | `main.js:189-197` ↔ `backend/src/main.py:256-269` |
| 后端 stdout/stderr 捕获 + 落盘 + IPC 推送 | `main.js:63-106`、`317-336` |
| 退出时清理自己拉起的后端（含子进程树） | `main.js:238-258`、`402-404` |
| 外链走系统浏览器 | `main.js:362-367` |
| 打包（dir 模式）**实测成功** | §6.3：228.8 MB、`app.asar` 16.8 KB、`Zhishi.exe` 188,784,128 B |
| 体积优化落地（去 node_modules / 砍 locales） | `electron-builder.yml:23,27-31,46-48` + `README.md:58-65`，实测 228.8 MB 与 README 一致 |
| 图标资源随包 | `electron-builder.yml:34-36` → `resources/logo.png` 实测存在（141,076 B） |

### 5.2 TODO / 缺失（按严重度）

| 严重度 | 问题 | 依据 |
|---|---|---|
| 🔴 高 | **dev 模式跨源不可用**：无 vite proxy，登录态/写请求必失败 | `frontend/vite.config.ts:9-12`（无 proxy）、`backend/src/main.py:107-115`（403）、`backend/src/api/auth.py:33`（lax） |
| 🔴 高 | **`loadURL` 失败无处理**：Vite 没起就永久卡 splash、不退出 | `main.js:369`（无 try/catch）、实测 §6.4 |
| 🔴 高 | **`main.js`/`preload.js` 的 .ts 源码不在仓库**，只有 tsc 产物；package.json 也没有 build/typecheck 脚本 | `git ls-files desktop`（8 个文件）、`main.js:1-35` |
| 🟠 中 | preload 的 `window.zhishi` 全无人用：没有日志查看 UI、没有「后端状态」UI | grep 结果（只在 preload/main/README 命中） |
| 🟠 中 | 后端崩溃无重启/无提示；窗口会一直白屏 | `main.js:220-227` |
| 🟠 中 | 端口被占无处理、无换端口、探活成功即信任（可能连到别人服务） | `main.js:149-170`、`288-292` |
| 🟠 中 | `npm run dist`（NSIS）没接后端（无 `extraFiles`），装上跑不起来 | `electron-builder.yml:51-57`、`README.md:97-98` |
| 🟡 低 | 开发时图标路径 `desktop/app/public/logo.png` 不存在 → 默认 Electron 图标 | `main.js:56-62` |
| 🟡 低 | `npm run icon` 依赖仓库根 `.venv` + PIL，本 worktree 直接失败（实测） | `package.json:10`、§6.2 |
| 🟡 低 | 无菜单（只有 `autoHideMenuBar`，Alt 出默认 Electron 菜单）、无托盘、无自动更新（无 electron-updater）、无 crashReporter | grep `Menu|Tray|updater|crash` 零命中 |
| 🟡 低 | 只有 win 配置，无 mac/linux；无桌面端 CI；Android 当前构建是 `.github/workflows/android-chaquopy-probe.yml`（旧 `android-apk.yml` 已删除） | `electron-builder.yml`、`.github/workflows/` |
| 🟡 低 | 文档缺失：`docs/` 全库 grep `electron` **零命中**；`frontend/run.bat` 提示了不存在的 `npm run electron:dev` | `docs/*.md`、`frontend/run.bat`、`frontend/package.json:6-16` |
| 🟡 低 | 打包后日志文件双写：Electron 与后端都写 `zhishi-backend.log`（打包时 cwd == runtime_dir） | `main.js:63-65` ↔ `backend/src/main.py:278` |
| 🟡 低 | 无 `will-navigate` 拦截、无权限请求处理 | `main.js:362-367` 只处理 window.open |

### 5.3 TODO/FIXME 搜索结果

- `git grep -n -i -E "TODO|FIXME|HACK|XXX" -- desktop/app backend/packaging` → **零命中**（只有 package-lock 里的哈希串误匹配）。即桌面端代码里没有留 TODO 标记。
- 真正的「待办」写在 `desktop/app/README.md:93-98`：① 向量模型首次下载会卡住，计划改成启动预热 + 设置页进度；② `npm run dist` 需要先把干净的后端目录准备成 `extraFiles`。

---

## 6. 实测：能不能真的跑起来

环境：Windows 10.0.26200，node **v24.18.0**，npm **11.16.0**，registry `https://registry.npmjs.org/`（无 proxy/npmrc），仓库根**没有 `.venv`**、`frontend/node_modules` **不存在**、`desktop/zhishi-backend` **不存在**。

### 6.1 `npm ci`（第一次：卡在 Electron 下载）

```powershell
cd desktop/app; npm ci --no-audit --no-fund
```

- 405 个包（electron-builder 那一坨）**很快装完**，然后卡在 `electron` 的 postinstall `node install.js`
- 2 分钟以上无进展，`%TEMP%\electron-download-*\electron-v33.4.11-win32-x64.zip` **一直是 0 字节不增长**，进程 CPU 0.6 s（纯等待网络）
- 直接验证下载源：

```
HEAD https://registry.npmjs.org/electron            → 200 OK
HEAD https://github.com/electron/electron/releases  → 200 OK（页面可达）
HEAD https://github.com/.../electron-v33.4.11-win32-x64.zip → 请求超时（Release 资产被墙/极慢）
HEAD https://npmmirror.com/mirrors/electron/33.4.11/electron-v33.4.11-win32-x64.zip → 200 OK, 115,028,145 B
```

**卡点结论：不是依赖问题，是 Electron 二进制（GitHub Release 资产）下载不通。**

### 6.2 用国内镜像后：装得很快

```powershell
cd desktop/app
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
npm ci --no-audit --no-fund
```

输出（关键行）：

```
added 405 packages in 6s
npm warn allow-scripts 1 package has install scripts not yet covered by allowScripts:
npm warn allow-scripts   electron@33.4.11 (postinstall: node install.js)
```

（本机 `%LOCALAPPDATA%\electron\Cache` 里已有 `electron-v33.4.11-win32-x64.zip`，走镜像校验通过后直接解压，所以只花了 6 秒。）

验证：

```
.\node_modules\.bin\electron.cmd --version   → v33.4.11
node_modules\electron\dist\electron.exe      → 存在
```

顺带一提：`npm run icon` 在这个 worktree **直接失败**（`package.json:10` 指向仓库根 `.venv\Scripts\python.exe`，本机没有）：

```
> "../../.venv/Scripts/python.exe" build/make_icon.py
'..' 不是内部或外部命令…
EXIT=1
```

### 6.3 `npm run pack`：**成功**

```
> electron-builder --win dir --x64
• electron-builder  version=25.1.8 os=10.0.26200
• loaded configuration  file=...\desktop\app\electron-builder.yml
• author is missed in the package.json          ← 小警告
• packaging  platform=win32 arch=x64 electron=33.4.11 appOutDir=release\win-unpacked
• copying Electron  source=node_modules\electron\dist destination=release\win-unpacked
• updating asar integrity executable resource
• default Electron icon is used  reason=application icon is not set   ← 因为 build/icon.ico 没生成
• signing with signtool.exe / no signing info identified, signing is skipped
```

产物：`release/win-unpacked/` **228.8 MB**，`Zhishi.exe` 188,784,128 B，`resources/app.asar` **16.8 KB**、`resources/logo.png` 141,076 B —— 与 `README.md:54-56` 记录的 228.8 MB 一致，说明「dependencies 为空 + 只打 electron/**」的优化确实生效。

**没遇到 README 踩坑 #4 的 winCodeSign 解压失败**（大概率因为没设图标，资源改写没触发那一步）。

### 6.4 `npm run start:dev`（`electron . --dev`）：跑得起来但**是残的**

前提：我起了一个假后端占住 7777（`/health` 返 200），让 `ensureBackendReady` 走「已存在」分支，从而绕过「没有后端 exe」的死路。

```powershell
# 假后端（仅用于测试探活分支）
node $env:TEMP\fake-backend.js     # listen 7777, /health → 200
# 启动 Electron
desktop\app\node_modules\electron\dist\electron.exe . --dev
```

stderr（完整）：

```
(node:25568) electron: Failed to load URL: http://localhost:5173/ with error: ERR_CONNECTION_REFUSED
(node:25568) UnhandledPromiseRejectionWarning: Error: ERR_CONNECTION_REFUSED (-102) loading 'http://localhost:5173/'
    at rejectAndCleanup (node:electron/js2c/browser_init:2:80969)
    at WebContents.finishListener (node:electron/js2c/browser_init:2:81131)
    at WebContents.emit (node:events:518:28)
(node:25568) UnhandledPromiseRejectionWarning: Unhandled promise rejection. ...
```

表现：**5 个 electron 进程一直活着、splash 卡在「正在启动本地服务…」、主窗口不出现、不报错也不退出**（对应 `main.js:369` 无异常处理）。→ 这就是「Vite 没起就跑 dev」的真实体验。

### 6.5 `electron .`（生产姿势）：能开窗

同样用 7777 上的假后端：

```
electron.exe .     → stderr 无任何输出，无异常
```

说明它成功加载了 `http://127.0.0.1:7777/`（假后端对 `/` 返 404，页面显示 `nf`）。即 **`main.js:368` 的 `DEV ? 5173 : 7777` 分支行为与代码一致**。

### 6.6 打包产物在没有后端时的表现

```
release\win-unpacked\Zhishi.exe   （旁边没有 zhishi-backend\）
→ 10 秒后仍有 4 个 Zhishi 进程存活，MainWindowTitle 为空
```

即卡在 `main.js:294-303` 的「无法启动本机后端」模态弹窗上，**不会自己退出**（`createWindow` 里的 `app.quit()` 要等用户点掉弹窗才执行）。清场后 `git status` 干净。

### 6.7 没测的部分（说明原因）

- **真后端**：本 worktree 没有 `.venv`，`backend/requirements.txt` 里有 chromadb/onnx 这类重依赖，装起来远超调研时间预算；因此「后端能起来 + Electron 连上」只用假后端验证了探活/加载链路，后端侧行为靠读代码（§4）。
- **Vite 起前端 + Electron 联调**：`frontend/node_modules` 为空，`npm ci` 要装 ~60 个前端包（含 PWA/tiptap）。这一步的价值已经被代码分析覆盖（§2.4：无 proxy → 403/401），所以没花时间。
- **`npm run dist`**：会去下 NSIS 工具链（GitHub），且 `extraFiles` 缺失导致产物无意义，跳过。

---

## 7. 两条落地结论

**① 现在能不能开发？**
**能开发「界面」，不能开发「桌面端功能」。** Electron 壳本身能装、能打包、能开窗、能拉起后端（`npm run pack` 实测通过），但 `--dev` 模式因为「Vite 5173 ↔ 后端 7777」跨源（无 proxy + Lax Cookie + 同源 CSRF 校验），登录和所有写操作都会 401/403；再加上 `loadURL` 失败无处理（Vite 没起就卡死 splash）、preload 暴露的日志 API 前端一处都没用，所以现阶段真实开发仍然等于「浏览器开 17777」或「浏览器开 5173 看样式」，Electron 只在发布前用来验证「打包 + 拉起 exe」这一条链路。

**② 缺什么才能顺畅开发？**（按优先级，都是小改动，但需要动代码，本次未改）
1. **`frontend/vite.config.ts` 加 `server.proxy`**：把 `/api`、`/health`、`/ws` 代理到 `http://127.0.0.1:17777`（`changeOrigin: false`，保持 Origin/Host 同源，CSRF 校验和 Cookie 就都通了）；或在 dev 下用 `VITE_API_BASE` + 让后端放宽 CSRF。**这是打通 dev 的唯一关键一步。**
2. **`desktop/app` 加一个真正的 `dev` 脚本**：`concurrently` 起 `vite` + 等 5173 ready 后 `electron . --dev`；并把 `loadURL` 包 try/catch，失败时弹窗提示「Vite 未启动」而不是永久卡 splash。
3. **dev 不要强制要后端**：`--dev` 时探活失败就跳过拉起（或允许 `ZHISHI_SKIP_BACKEND=1`），否则没有 `desktop/zhishi-backend` / `.venv` 的环境连 UI 都看不到。
4. **把 `main.js`/`preload.js` 的 TypeScript 源码提交回仓库**（或明确标注它们是手写 JS），并加 `typecheck`/`lint` 脚本；否则每次改都要在编译产物里改。
5. **补文档与 CI**：`docs/` 加一节「Electron 怎么开发」（现在全库 0 命中）；补一个 windows 的 `npm run pack` workflow，把「装得上、打得出来」固化。
6. **发布链路补齐**：`electron-builder.yml` 加 `extraFiles`（干净后端目录）让 `npm run dist` 真正可用；`main.js` 加端口占用检测（换端口或明确报错）、后端崩溃自动重启/提示、`did-fail-load` 错误页；把 preload 的日志 API 接到设置页（或先删掉）。
