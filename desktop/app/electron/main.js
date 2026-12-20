"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const child_process_1 = require("child_process");
const fs = __importStar(require("fs"));
const http = __importStar(require("http"));
const path = __importStar(require("path"));
const DEV = process.argv.includes("--dev");
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || "http://localhost:5173";
const BACKEND_URL = (process.env.ZHISHI_BACKEND_URL || "http://127.0.0.1:7777").replace(/\/+$/, "");
const HEALTH_URL = `${BACKEND_URL}/health`;
const MAX_LOG_LINES = 4000;
let mainWindow = null;
let backendProcess = null;
let weStartedBackend = false;
let logFilePath = "";
const logLines = [];
let stdoutBuf = "";
let stderrBuf = "";
function repoRoot() {
    return path.resolve(__dirname, "..", "..", "..");
}
function iconPath() {
    const candidates = [
        // 打包后：electron-builder 把 logo.png 放进 resources/
        path.join(process.resourcesPath || "", "logo.png"),
        // 开发态：构建好的 ico / 前端 public 的 logo / 仓库资源目录
        path.join(__dirname, "..", "build", "icon.ico"),
        path.join(__dirname, "..", "..", "..", "frontend", "public", "logo.png"),
        path.join(__dirname, "..", "..", "..", "resources", "logo.png"),
        path.join(__dirname, "..", "..", "public", "logo.png"),
    ];
    return candidates.find((p) => p && fs.existsSync(p)) || candidates[0];
}
function resolveLogFile(cwd) {
    return path.join(cwd, "zhishi-backend.log");
}
function pushLog(line, stream = "sys") {
    const text = line.replace(/\r$/, "");
    if (!text.trim())
        return;
    const stamped = `[${new Date().toISOString().slice(11, 19)}][${stream}] ${text}`;
    logLines.push(stamped);
    if (logLines.length > MAX_LOG_LINES) {
        logLines.splice(0, logLines.length - MAX_LOG_LINES);
    }
    try {
        if (logFilePath)
            fs.appendFileSync(logFilePath, stamped + "\n", "utf8");
    }
    catch {
        /* ignore disk errors */
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("zhishi:backend-log", stamped);
    }
}
function attachStreamCapture(proc) {
    const onChunk = (chunk, stream) => {
        const raw = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (stream === "out") {
            stdoutBuf += raw;
            const parts = stdoutBuf.split(/\r?\n/);
            stdoutBuf = parts.pop() || "";
            for (const line of parts)
                pushLog(line, "out");
        }
        else {
            stderrBuf += raw;
            const parts = stderrBuf.split(/\r?\n/);
            stderrBuf = parts.pop() || "";
            for (const line of parts)
                pushLog(line, "err");
        }
    };
    proc.stdout?.on("data", (c) => onChunk(c, "out"));
    proc.stderr?.on("data", (c) => onChunk(c, "err"));
}
function appDir() {
    // 打包后：Zhishi.exe 所在目录；开发：仓库 frontend/
    if (electron_1.app.isPackaged)
        return path.dirname(electron_1.app.getPath("exe"));
    return path.resolve(__dirname, "..", "..");
}
function resolveBackendLaunch() {
    const packaged = electron_1.app.isPackaged;
    const dir = appDir();
    // 约定：后端 exe 与前端 exe 放在一起（旁路目录），不打进 Electron 包
    const exeCandidates = [
        process.env.ZHISHI_BACKEND_EXE,
        path.join(dir, "zhishi-backend", "zhishi-backend.exe"),
        path.join(dir, "zhishi-backend.exe"),
        // 开发：仓库 desktop/zhishi-backend
        path.join(repoRoot(), "desktop", "zhishi-backend", "zhishi-backend.exe"),
        // 万一有人仍放在 resources 里
        path.join(process.resourcesPath || "", "zhishi-backend", "zhishi-backend.exe"),
    ].filter(Boolean);
    for (const exe of exeCandidates) {
        if (fs.existsSync(exe)) {
            return { kind: "exe", exe, cwd: path.dirname(exe) };
        }
    }
    if (packaged)
        return null;
    const pyCandidates = [
        process.env.ZHISHI_PYTHON,
        path.join(repoRoot(), ".venv", "Scripts", "python.exe"),
        path.join(repoRoot(), "venv", "Scripts", "python.exe"),
    ].filter(Boolean);
    for (const python of pyCandidates) {
        if (fs.existsSync(python)) {
            return {
                kind: "python",
                python,
                cwd: path.join(repoRoot(), "backend"),
            };
        }
    }
    return null;
}
function checkHealth(timeoutMs = 2500) {
    return new Promise((resolve) => {
        const req = http.get(HEALTH_URL, { timeout: timeoutMs }, (res) => {
            res.resume();
            resolve(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300);
        });
        req.on("error", () => resolve(false));
        req.on("timeout", () => {
            req.destroy();
            resolve(false);
        });
    });
}
async function waitForBackend(maxMs = 180_000) {
    const started = Date.now();
    while (Date.now() - started < maxMs) {
        if (await checkHealth())
            return true;
        await new Promise((r) => setTimeout(r, 800));
    }
    return false;
}
function tryStartBackend() {
    if (backendProcess)
        return { ok: true, detail: "already running" };
    const launch = resolveBackendLaunch();
    if (!launch) {
        return {
            ok: false,
            detail: "未找到 zhishi-backend.exe。\n请把它放在 Zhishi.exe 同目录下的 zhishi-backend\\ 里。",
        };
    }
    try {
        logFilePath = resolveLogFile(launch.cwd);
        try {
            fs.writeFileSync(logFilePath, `--- zhishi backend ${new Date().toISOString()} ---\n`, "utf8");
        }
        catch {
            /* ignore */
        }
        const env = {
            ...process.env,
            ZHISHI_DESKTOP: "1",
            // 必须和后端默认端口一致：main.py 现在读 ZHISHI_PORT（默认 17777），
            // 而下面 BACKEND_URL 写的是 7777。桌面端用独立端口，别和开发用的 17777 撞。
            ZHISHI_PORT: process.env.ZHISHI_PORT || "7777",
            PYTHONUNBUFFERED: "1",
            PYTHONIOENCODING: "utf-8",
        };
        pushLog(`启动后端: ${launch.kind === "exe" ? launch.exe : launch.python}`, "sys");
        pushLog(`工作目录: ${launch.cwd}`, "sys");
        pushLog(`日志文件: ${logFilePath}`, "sys");
        if (launch.kind === "exe") {
            // console=True 的 exe + windowsHide：无黑窗，但仍可捕获 stdout
            backendProcess = (0, child_process_1.spawn)(launch.exe, [], {
                cwd: launch.cwd,
                env,
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
            });
        }
        else {
            backendProcess = (0, child_process_1.spawn)(launch.python, ["-m", "src.main"], {
                cwd: launch.cwd,
                env,
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
            });
        }
        weStartedBackend = true;
        attachStreamCapture(backendProcess);
        backendProcess.on("error", (err) => {
            pushLog(`进程错误: ${err.message}`, "err");
        });
        backendProcess.on("exit", (code, signal) => {
            pushLog(`后端已退出 code=${code} signal=${signal ?? ""}`, "sys");
            backendProcess = null;
            weStartedBackend = false;
        });
        return {
            ok: true,
            detail: launch.kind === "exe" ? launch.exe : launch.python,
        };
    }
    catch (e) {
        pushLog(`启动失败: ${e}`, "err");
        return { ok: false, detail: String(e) };
    }
}
function stopBackendIfStarted() {
    if (!weStartedBackend || !backendProcess)
        return;
    pushLog("正在停止后端…", "sys");
    try {
        if (process.platform === "win32" && backendProcess.pid) {
            (0, child_process_1.spawn)("taskkill", ["/pid", String(backendProcess.pid), "/T", "/F"], {
                windowsHide: true,
                stdio: "ignore",
            });
        }
        else {
            backendProcess.kill("SIGTERM");
        }
    }
    catch {
        /* ignore */
    }
    backendProcess = null;
    weStartedBackend = false;
}
function brandLogoDataUrl() {
    const candidates = [
        path.join(process.resourcesPath || "", "logo.png"),
        path.join(__dirname, "..", "build", "logo.png"),
        path.join(repoRoot(), "frontend", "public", "logo.png"),
        path.join(repoRoot(), "resources", "logo.png"),
    ];
    for (const file of candidates) {
        try {
            if (!file || !fs.existsSync(file))
                continue;
            return `data:image/png;base64,${fs.readFileSync(file).toString("base64")}`;
        }
        catch {
            /* ignore */
        }
    }
    return "";
}
function createSplash() {
    const win = new electron_1.BrowserWindow({
        width: 420,
        height: 240,
        resizable: false,
        frame: false,
        autoHideMenuBar: true,
        backgroundColor: "#FAF7F0",
        icon: iconPath(),
        show: true,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    const logo = brandLogoDataUrl();
    const html = `<!doctype html><html><head><meta charset="utf-8">
<style>
  *{box-sizing:border-box}
  body{margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;
  font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;background:#FAF7F0;color:#22302D;letter-spacing:.01em}
  .brand{display:flex;align-items:center;gap:10px;margin-bottom:14px}
  .logo{width:42px;height:42px;border-radius:10px;object-fit:cover;box-shadow:0 6px 18px rgba(34,48,45,.08)}
  .fallback{width:42px;height:42px;border-radius:10px;background:#2F6F68;color:#F7F2E8;display:flex;
  align-items:center;justify-content:center;font-weight:700;font-size:17px}
  h1{font-size:22px;margin:0;font-weight:650;letter-spacing:.04em}
  .en{font-size:9px;color:#8B9892;letter-spacing:.26em;margin-top:2px}
  p{margin:0;color:#8B9892;font-size:12.5px}
  .bar{width:168px;height:2px;border-radius:99px;background:#E8E1D4;margin-top:20px;overflow:hidden;position:relative}
  .bar::after{content:"";position:absolute;left:-45%;top:0;bottom:0;width:45%;border-radius:99px;
  background:linear-gradient(90deg,transparent,#2F6F68,transparent);animation:load 1.25s ease-in-out infinite}
  @keyframes load{to{left:105%}}
</style></head><body>
  <div class="brand">
    ${logo ? `<img class="logo" src="${logo}" alt="" />` : `<div class="fallback">竹</div>`}
    <div>
      <h1>竹渐</h1>
      <div class="en">ZHUJIAN</div>
    </div>
  </div>
  <p>正在准备你的工作台…</p>
  <div class="bar"></div>
</body></html>`;
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return win;
}
async function ensureBackendReady(splash) {
    if (await checkHealth()) {
        pushLog("检测到本机后端已在运行，跳过拉起", "sys");
        return true;
    }
    const started = tryStartBackend();
    if (!started.ok) {
        if (!splash.isDestroyed()) {
            await electron_1.dialog.showMessageBox(splash, {
                type: "error",
                title: "竹渐",
                message: "无法启动本机后端",
                detail: started.detail + (logLines.length ? `\n\n最近日志：\n${logLines.slice(-20).join("\n")}` : ""),
            });
        }
        return false;
    }
    const ok = await waitForBackend(180_000);
    if (!ok && !splash.isDestroyed()) {
        await electron_1.dialog.showMessageBox(splash, {
            type: "error",
            title: "竹渐",
            message: "后端启动超时",
            detail: `已尝试启动：\n${started.detail}\n日志：${logFilePath || "(无)"}\n\n` +
                `最近输出：\n${logLines.slice(-40).join("\n") || "(暂无)"}`,
        });
    }
    return ok;
}
function registerIpc() {
    electron_1.ipcMain.handle("zhishi:window-minimize", () => {
        mainWindow?.minimize();
    });
    electron_1.ipcMain.handle("zhishi:window-toggle-maximize", () => {
        if (!mainWindow)
            return false;
        if (mainWindow.isMaximized())
            mainWindow.unmaximize();
        else
            mainWindow.maximize();
        return mainWindow.isMaximized();
    });
    electron_1.ipcMain.handle("zhishi:window-close", () => {
        mainWindow?.close();
    });
    electron_1.ipcMain.handle("zhishi:window-is-maximized", () => Boolean(mainWindow?.isMaximized()));
    electron_1.ipcMain.handle("zhishi:get-backend-logs", () => ({
        lines: [...logLines],
        logFile: logFilePath,
        managed: weStartedBackend,
        running: Boolean(backendProcess),
    }));
    electron_1.ipcMain.handle("zhishi:clear-backend-logs", () => {
        logLines.length = 0;
        pushLog("（日志已清空）", "sys");
        return { ok: true };
    });
    electron_1.ipcMain.handle("zhishi:open-backend-log-file", async () => {
        if (!logFilePath || !fs.existsSync(logFilePath)) {
            return { ok: false, message: "日志文件尚不存在" };
        }
        const err = await electron_1.shell.openPath(logFilePath);
        return { ok: !err, message: err || "" };
    });
    electron_1.ipcMain.handle("zhishi:open-external", async (_event, rawUrl) => {
        if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 4096)
            return false;
        let parsed;
        try {
            parsed = new URL(rawUrl);
        }
        catch {
            return false;
        }
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
            return false;
        await electron_1.shell.openExternal(parsed.toString());
        return true;
    });
}
async function createWindow() {
    const splash = createSplash();
    const ready = await ensureBackendReady(splash);
    if (!ready) {
        if (!splash.isDestroyed())
            splash.close();
        electron_1.app.quit();
        return;
    }
    mainWindow = new electron_1.BrowserWindow({
        width: 1440,
        height: 960,
        minWidth: 900,
        minHeight: 600,
        frame: false,
        autoHideMenuBar: true,
        backgroundColor: "#F3EFE6",
        icon: iconPath(),
        show: false,
        webPreferences: {
            partition: "persist:zhishi",
            preload: path.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith("http://") || url.startsWith("https://")) {
            electron_1.shell.openExternal(url);
        }
        return { action: "deny" };
    });
    const target = DEV ? DEV_SERVER_URL : `${BACKEND_URL}/`;
    const sendMaximized = () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("zhishi:window-maximized-change", mainWindow.isMaximized());
        }
    };
    mainWindow.on("maximize", sendMaximized);
    mainWindow.on("unmaximize", sendMaximized);
    await mainWindow.loadURL(target);
    mainWindow.show();
    if (DEV) {
        // 开发模式：F5 / Ctrl+R 重载渲染进程；Ctrl+Shift+I 开关 DevTools
        mainWindow.webContents.on("before-input-event", (event, input) => {
            if (input.type !== "keyDown")
                return;
            const key = String(input.key || "").toLowerCase();
            if (key === "f5" || (input.control && key === "r")) {
                event.preventDefault();
                mainWindow?.reload();
            }
            else if (input.control && input.shift && key === "i") {
                event.preventDefault();
                mainWindow?.webContents.toggleDevTools();
            }
        });

    }
    if (!splash.isDestroyed())
        splash.close();
    mainWindow.on("closed", () => {
        mainWindow = null;
    });
}
// Windows 任务栏身份：不设置的话任务栏/通知都显示 Electron，自定义图标也不生效
if (process.platform === "win32") {
    electron_1.app.setAppUserModelId("com.zhishi.app");
}
const gotLock = electron_1.app.requestSingleInstanceLock();
if (!gotLock) {
    electron_1.app.quit();
}
else {
    electron_1.app.on("second-instance", () => {
        if (mainWindow) {
            if (mainWindow.isMinimized())
                mainWindow.restore();
            mainWindow.focus();
        }
    });
    electron_1.app.whenReady().then(() => {
        registerIpc();
        void createWindow();
        electron_1.app.on("activate", () => {
            if (electron_1.BrowserWindow.getAllWindows().length === 0)
                void createWindow();
        });
    });
}
electron_1.app.on("window-all-closed", () => {
    if (process.platform !== "darwin")
        electron_1.app.quit();
});
electron_1.app.on("before-quit", () => {
    stopBackendIfStarted();
});


