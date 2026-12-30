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
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const updater = require("./updater");
const DEV = process.argv.includes("--dev");
const UPDATES_ENABLED = electron_1.app.isPackaged || process.env.ZHISHI_UPDATES_FORCE === "1";
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || "http://localhost:5173";
const BACKEND_URL = (process.env.ZHISHI_BACKEND_URL || "http://127.0.0.1:7777").replace(/\/+$/, "");
const HEALTH_URL = `${BACKEND_URL}/health`;
const MAX_LOG_LINES = 4000;
const gpuGuard = require("./gpu-guard");
// 图形加速保护：必须在 app ready 之前决定（disableHardwareAcceleration 仅 ready 前生效）。
// 上次启动在窗口就绪前退出/GPU 子进程崩溃 → 本次及以后使用软件渲染，避免机器起不来。
const userDataDir = electron_1.app.getPath("userData");
const prevGpuState = gpuGuard.readGpuState(userDataDir);
const gpuMode = gpuGuard.decideGpuMode(prevGpuState, process.env);
if (gpuMode.software) {
    electron_1.app.disableHardwareAcceleration();
}
gpuGuard.beginStartup(userDataDir, prevGpuState, gpuMode);
electron_1.app.on("child-process-gone", (_event, details) => {
    if (details && details.type === "GPU" && details.reason !== "clean-exit") {
        gpuGuard.markGpuCrashed(userDataDir, `${details.reason}:${details.exitCode}`);
    }
});
let mainWindow = null;
let backendProcess = null;
let weStartedBackend = false;
let logFilePath = "";
const logLines = [];
let stdoutBuf = "";
let stderrBuf = "";
const updateState = {
    supported: false,
    status: "idle",
    shellVersion: "",
    currentVersion: "",
    latestVersion: "",
    updateType: "",
    notes: "",
    highlights: [],
    releases: [],
    size: 0,
    progress: null,
    error: "",
    checkedAt: "",
};
let updateServiceStarted = false;
let updateChecking = false;
/** 已发现、等待用户在应用内弹窗确认下载的整包更新决策 */
let pendingInstallerDecision = null;
/** 用户在下载进度弹窗里点了「后台下载」：下载完停在 ready，不自动安装重启 */
let installerBackgroundRequested = false;
/** 本次启动前已替换文件、等待后端健康检查确认的更新版本（启动失败会回滚） */
let pendingAppliedUpdateVersion = "";
/** 已从整包升级备份恢复用户数据，等新版本启动成功后删除备份 */
let pendingDataRestoreCleanup = false;
/** 启动时数据恢复失败：等窗口就绪后弹一次明确提示，备份保留供重试 */
let pendingDataRestoreNotice = null;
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
            ZHISHI_APP_VERSION: process.env.ZHISHI_APP_VERSION || electron_1.app.getVersion(),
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
async function ensureBackendReady(splash, options) {
    const silent = Boolean(options && options.silent);
    if (await checkHealth()) {
        pushLog("检测到本机后端已在运行，跳过拉起", "sys");
        return true;
    }
    const started = tryStartBackend();
    if (!started.ok) {
        if (!silent && !splash.isDestroyed()) {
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
    if (!ok && !silent && !splash.isDestroyed()) {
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
    electron_1.ipcMain.handle("zhishi:update-get-state", () => snapshotUpdateState());
    electron_1.ipcMain.handle("zhishi:update-check", async () => {
        return await checkForUpdates({ manual: true });
    });
    electron_1.ipcMain.handle("zhishi:update-start", async () => {
        // 应用内弹窗点了「立即更新」：确认后开始下载整包安装包
        if (updateState.status === "available" && pendingInstallerDecision) {
            const decision = pendingInstallerDecision;
            pendingInstallerDecision = null;
            installerBackgroundRequested = false;
            await runInstallerUpdateFlow(decision);
        }
        return snapshotUpdateState();
    });
    electron_1.ipcMain.handle("zhishi:update-background", () => {
        // 下载进度弹窗里点「后台下载」：安装包下载完先停在 ready，不自动重启安装
        if (updateState.status === "downloading" && updateState.updateType === "installer") {
            installerBackgroundRequested = true;
            return { ok: true };
        }
        return { ok: false };
    });
    electron_1.ipcMain.handle("zhishi:update-restart", async () => {
        const backendDir = currentBackendDir();
        const pending = await updater.readPending(backendDir);
        if (!pending)
            return { ok: false, message: "没有已下载的更新" };
        if (pending.type === "installer") {
            const installerPath = path.join(installerDownloadDir(), pending.file);
            return await launchDownloadedInstaller(installerPath);
        }
        return await restartAndApplyUpdate();
    });
}
// ---- 自动更新 ----
function currentBackendDir() {
    const launch = resolveBackendLaunch();
    if (launch && launch.cwd)
        return launch.cwd;
    return path.join(appDir(), "zhishi-backend");
}
function snapshotUpdateState() {
    return { ...updateState };
}
function emitUpdateState(patch) {
    if (patch && typeof patch === "object")
        Object.assign(updateState, patch);
    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            mainWindow.webContents.send("zhishi:update-status", snapshotUpdateState());
        }
        catch {
            /* ignore */
        }
    }
    return snapshotUpdateState();
}
function updateManifestUrl() {
    return (process.env.ZHISHI_UPDATE_MANIFEST_URL || updater.DEFAULT_MANIFEST_URL).trim();
}
function updatesFetch(url, init) {
    return electron_1.net.fetch(url, init);
}
async function showUpdateDialog(options) {
    const opts = { type: "info", title: "竹渐更新", ...options };
    if (mainWindow && !mainWindow.isDestroyed())
        return electron_1.dialog.showMessageBox(mainWindow, opts);
    return electron_1.dialog.showMessageBox(opts);
}
async function waitForBackendStopped(maxMs) {
    const limit = Number(maxMs) > 0 ? Number(maxMs) : 8000;
    const started = Date.now();
    while (Date.now() - started < limit) {
        if (!(await checkHealth(600)))
            return true;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
}
/** 整包安装器的下载目录：放在 userData 下、安装目录之外。
 *  若放在安装目录内，升级时旧卸载器改名 $INSTDIR 会因安装包自身被锁而失败
 *  （"Failed to uninstall old application files"）。 */
function installerDownloadDir() {
    return updater.installerDirFor(electron_1.app.getPath("userData"));
}
/** 整包升级前的数据备份放在安装目录之外（userData），卸载/覆盖安装都碰不到 */
function dataBackupDir() {
    return path.join(electron_1.app.getPath("userData"), "update-data-backup");
}
/**
 * 把数据恢复失败的返回结果翻成用户能看懂的一句话（缺失/损坏/回滚分别说明）。
 * 依据 Issue #26：缺失、损坏或部分恢复都必须明确提示异常，不能当成恢复成功。
 */
function describeDataRestoreFailure(result) {
    const r = result || {};
    const names = (value) => (Array.isArray(value) && value.length ? value.join("、") : "");
    switch (r.reason) {
        case "missing-backup-entry":
            return `备份中缺少清单声明的数据：${names(r.missing) || "部分条目"}`;
        case "corrupted-backup-entry":
            return `备份文件损坏或与备份时的校验值不符：${names(r.corrupted) || "部分条目"}`;
        case "verify-failed":
            return `恢复后校验失败${r.error ? `（${r.error}）` : ""}`;
        case "switch-failed":
            return `写入安装目录失败${r.error ? `（${r.error}）` : ""}，原有数据已回滚保留`;
        case "empty-backup":
            return "备份清单里没有可恢复的用户数据";
        case "invalid-manifest":
            return "备份清单格式无效";
        case "no-backup":
            return "备份目录里缺少可读的清单文件";
        default:
            return r.error || r.reason || "未知原因";
    }
}
/**
 * 整包升级后首次启动、拉起后端之前：把升级前的用户数据（storage/data/config.yml/tina.env）
 * 从安装目录之外的备份恢复回 zhishi-backend/。恢复成功也要等新版本启动成功后才会删除备份；
 * 校验失败或恢复失败时不改动现有数据、保留备份并明确提示异常（Issue #26）。
 */
async function restoreDataBackupBeforeStart() {
    const backupDir = dataBackupDir();
    if (!fs.existsSync(backupDir))
        return;
    const backendDir = currentBackendDir();
    try {
        const result = await updater.restoreUserDataBackup(backendDir, backupDir);
        if (result.restored) {
            pendingDataRestoreCleanup = true;
            pushLog(`已恢复升级前的用户数据：${result.entries.join("、")}（待新版本启动成功后清理备份）`, "sys");
        }
        else {
            const detail = describeDataRestoreFailure(result);
            pendingDataRestoreNotice = {
                message: "升级后的用户数据未能完整恢复，已保留备份",
                detail: `${detail}\n\n当前安装目录里的数据没有被改动；备份保留在：\n${backupDir}\n\n请关闭软件后重新启动重试恢复，或把备份目录交给技术支持排查。`,
            };
            pushLog(`存在数据备份但未能完整恢复（${detail}），当前数据未改动，备份保留在 ${backupDir}`, "err");
            emitUpdateState({ status: "error", error: `升级后用户数据未完整恢复，备份已保留：${backupDir}` });
        }
    }
    catch (err) {
        const message = err && err.message ? err.message : String(err);
        pendingDataRestoreNotice = {
            message: "升级后的用户数据恢复失败，已保留备份",
            detail: `${message}\n\n备份保留在：\n${backupDir}\n\n请关闭软件后重新启动重试恢复，或把备份目录交给技术支持排查。`,
        };
        pushLog(`恢复升级前的用户数据失败：${message}；备份保留在 ${backupDir}`, "err");
        emitUpdateState({ status: "error", error: "升级后恢复用户数据失败，备份目录已保留" });
    }
}
async function applyPendingResourceUpdateOnStartup() {
    if (!UPDATES_ENABLED)
        return;
    const backendDir = currentBackendDir();
    try {
        // 1. 上次替换中途崩溃（journal=applying）→ 回滚旧版本；已替换待确认（applied）→ 等启动成功后确认
        const recovery = await updater.recoverInterruptedUpdate(backendDir);
        if (recovery.rolledBack) {
            pushLog(`上次更新 v${recovery.version} 未完成，已回滚到 v${recovery.oldVersion || "旧版本"}`, "sys");
            emitUpdateState({
                status: "error",
                error: `上次更新 v${recovery.version} 中断，已回滚到旧版本`,
            });
        }
        else if (recovery.pendingConfirm) {
            pendingAppliedUpdateVersion = recovery.version;
            pushLog(`检测到已替换待确认的更新 v${recovery.version}（${recovery.type}）`, "sys");
        }
        // 2. 清理历史残留备份；有未确认 journal 时 cleanupOldBackups 会自动跳过
        await updater.cleanupOldBackups(backendDir);
        // 3. 有待应用更新：在启动后端之前分步替换，旧版本备份保留到启动成功后
        if (!pendingAppliedUpdateVersion) {
            const result = await updater.applyPendingUpdate(backendDir, { installerDir: installerDownloadDir() });
            if (result.applied) {
                pendingAppliedUpdateVersion = result.version;
                pushLog(`已应用更新 v${result.version}（${result.type}），等待后端启动确认`, "sys");
                updateState.currentVersion = updater.readRuntimeVersion(backendDir);
                updateState.latestVersion = result.version;
                updateState.updateType = result.type;
            }
        }
    }
    catch (err) {
        pushLog(`应用待更新失败：${err && err.message ? err.message : err}`, "err");
    }
}
/** 新版本后端启动成功：删除旧版本备份与 journal，确认更新生效 */
async function confirmStartupUpdate() {
    if (!pendingAppliedUpdateVersion)
        return;
    const backendDir = currentBackendDir();
    const version = pendingAppliedUpdateVersion;
    pendingAppliedUpdateVersion = "";
    try {
        const confirmed = await updater.confirmAppliedUpdate(backendDir);
        pushLog(`更新 v${version} 启动成功${confirmed.confirmed ? "，已清理旧版本备份" : ""}`, "sys");
        emitUpdateState({
            status: "up-to-date",
            currentVersion: updater.readRuntimeVersion(backendDir),
            latestVersion: version,
            error: "",
            checkedAt: new Date().toISOString(),
        });
    }
    catch (err) {
        pushLog(`清理旧版本备份失败：${err && err.message ? err.message : err}`, "err");
    }
}
/** 新版本后端启动失败：按 journal 回滚到旧版本文件，返回是否已回滚 */
async function rollbackStartupUpdate() {
    if (!pendingAppliedUpdateVersion)
        return false;
    const backendDir = currentBackendDir();
    const failedVersion = pendingAppliedUpdateVersion;
    pendingAppliedUpdateVersion = "";
    stopBackendIfStarted();
    try {
        const result = await updater.rollbackAppliedUpdate(backendDir);
        pushLog(`新版本 v${failedVersion} 启动失败，已回滚到 v${result.version || "旧版本"}`, "err");
        emitUpdateState({
            status: "error",
            currentVersion: updater.readRuntimeVersion(backendDir),
            error: `更新 v${failedVersion} 启动失败，已回滚到旧版本`,
        });
        return Boolean(result.rolledBack);
    }
    catch (err) {
        pushLog(`回滚更新失败：${err && err.message ? err.message : err}`, "err");
        return false;
    }
}
async function cleanupDataBackupAfterReady() {
    if (!pendingDataRestoreCleanup)
        return;
    pendingDataRestoreCleanup = false;
    const backupDir = dataBackupDir();
    const removed = await updater.removeUserDataBackup(backupDir);
    pushLog(`新版本已正常启动，${removed ? "已清理升级前的数据备份" : `数据备份清理失败，请手动删除：${backupDir}`}`, "sys");
}
async function checkForUpdates(options) {
    const opts = options || {};
    if (!UPDATES_ENABLED)
        return snapshotUpdateState();
    if (updateChecking || ["downloading", "installing"].includes(updateState.status))
        return snapshotUpdateState();
    if (updateState.status === "ready")
        return snapshotUpdateState();
    if (updateState.status === "available" && !opts.manual)
        return snapshotUpdateState();
    updateChecking = true;
    const backendDir = currentBackendDir();
    const shellVersion = electron_1.app.getVersion();
    const runtimeVersion = updater.readRuntimeVersion(backendDir);
    emitUpdateState({
        status: "checking",
        error: "",
        shellVersion,
        currentVersion: runtimeVersion,
    });
    try {
        const manifest = await updater.fetchManifest((url, init) => updatesFetch(url, init), updateManifestUrl());
        const decision = updater.decideUpdate(manifest, { shellVersion, runtimeVersion });
        emitUpdateState({ checkedAt: new Date().toISOString() });
        if (decision.action === "none") {
            emitUpdateState({
                status: "up-to-date",
                latestVersion: decision.version || runtimeVersion,
                updateType: "",
                notes: "",
                highlights: [],
                releases: [],
                size: 0,
                progress: null,
            });
            if (opts.manual) {
                await showUpdateDialog({
                    message: "当前已是最新版本",
                    detail: `当前版本 v${runtimeVersion || "0.0.0"}`,
                });
            }
            return snapshotUpdateState();
        }
        if (decision.action === "manual") {
            const errorText = "该版本需要下载完整安装包，请联系管理员获取新版安装包";
            emitUpdateState({
                status: "error",
                latestVersion: decision.version,
                updateType: "installer",
                notes: decision.notes || "",
                highlights: decision.highlights || [],
                releases: decision.releases || [],
                error: errorText,
                progress: null,
            });
            if (opts.manual) {
                await showUpdateDialog({
                    type: "warning",
                    message: `发现新版本 v${decision.version}`,
                    detail: `${decision.notes ? decision.notes + "\n\n" : ""}${errorText}`,
                });
            }
            return snapshotUpdateState();
        }
        if (decision.action === "installer")
            return showInstallerAvailable(decision);
        return await runResourceUpdateFlow(decision, backendDir);
    }
    catch (err) {
        const message = err && err.message ? err.message : String(err);
        emitUpdateState({ status: "error", error: message, progress: null });
        if (opts.manual)
            await showUpdateDialog({ type: "warning", message: "检查更新失败", detail: message });
        return snapshotUpdateState();
    }
    finally {
        updateChecking = false;
    }
}
/** 发现整包更新：只广播状态，由应用内弹窗展示更新说明并等待用户点「立即更新」 */
function showInstallerAvailable(decision) {
    pendingInstallerDecision = decision;
    emitUpdateState({
        status: "available",
        latestVersion: decision.version,
        updateType: "installer",
        notes: decision.notes || "",
        highlights: decision.highlights || [],
        releases: decision.releases || [],
        size: Number((decision.artifact && decision.artifact.size) || 0),
        progress: null,
        error: "",
    });
    pushLog(`发现整包更新 v${decision.version}，等待用户确认下载`, "sys");
    return snapshotUpdateState();
}
async function runResourceUpdateFlow(decision, backendDir) {
    const artifact = decision.artifact || {};
    emitUpdateState({
        status: "downloading",
        latestVersion: decision.version,
        updateType: decision.action,
        notes: decision.notes || "",
        highlights: decision.highlights || [],
        releases: decision.releases || [],
        size: Number(artifact.size) || 0,
        progress: { received: 0, total: Number(artifact.size) || 0, percent: 0 },
    });
    let lastEmit = 0;
    await updater.prepareResourceUpdate({
        backendDir,
        version: decision.version,
        updateType: decision.action,
        artifact,
        notes: decision.notes || "",
        highlights: decision.highlights || [],
        fetchImpl: (url, init) => updatesFetch(url, init),
        onProgress: (p) => {
            const now = Date.now();
            if (now - lastEmit < 300 && p.percent < 100)
                return;
            lastEmit = now;
            emitUpdateState({ progress: p });
            if (mainWindow && !mainWindow.isDestroyed()) {
                try {
                    mainWindow.setProgressBar(p.percent > 0 ? Math.min(1, p.percent / 100) : 2);
                }
                catch {
                    /* ignore */
                }
            }
        },
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            mainWindow.setProgressBar(-1);
        }
        catch {
            /* ignore */
        }
    }
    emitUpdateState({ status: "ready", progress: null });
    pushLog(`更新 v${decision.version} 已下载并暂存（${decision.action}），等待用户在弹窗中确认重启`, "sys");
    return snapshotUpdateState();
}
async function restartAndApplyUpdate() {
    emitUpdateState({ status: "installing" });
    stopBackendIfStarted();
    const stopped = await waitForBackendStopped(8000);
    if (!stopped) {
        const message = "后端进程未能停止，暂时无法替换程序文件，请退出后重新启动竹渐";
        emitUpdateState({ status: "error", error: message });
        await showUpdateDialog({ type: "warning", message: "更新未完成", detail: message });
        return { ok: false, message };
    }
    try {
        const result = await updater.applyPendingUpdate(currentBackendDir(), { installerDir: installerDownloadDir() });
        if (!result.applied) {
            const message = "没有找到可应用的更新包";
            emitUpdateState({ status: "error", error: message });
            return { ok: false, message };
        }
        pushLog(`正在应用更新 v${result.version}，重启应用…`, "sys");
        electron_1.app.relaunch();
        setImmediate(() => electron_1.app.exit(0));
        return { ok: true, version: result.version };
    }
    catch (err) {
        const message = err && err.message ? err.message : String(err);
        emitUpdateState({ status: "error", error: `应用更新失败：${message}` });
        await showUpdateDialog({ type: "error", message: "应用更新失败", detail: message });
        return { ok: false, message };
    }
}
async function runInstallerUpdateFlow(decision) {
    const artifact = decision.artifact || {};
    emitUpdateState({
        status: "downloading",
        latestVersion: decision.version,
        updateType: "installer",
        notes: decision.notes || "",
        highlights: decision.highlights || [],
        releases: decision.releases || [],
        size: Number(artifact.size) || 0,
        progress: { received: 0, total: Number(artifact.size) || 0, percent: 0 },
    });
    let lastEmit = 0;
    let prepared;
    try {
        prepared = await updater.prepareInstallerDownload({
            backendDir: currentBackendDir(),
            version: decision.version,
            artifact,
            notes: decision.notes || "",
            highlights: decision.highlights || [],
            installerDir: installerDownloadDir(),
            fetchImpl: (url, init) => updatesFetch(url, init),
            onProgress: (p) => {
                const now = Date.now();
                if (now - lastEmit < 300 && p.percent < 100)
                    return;
                lastEmit = now;
                emitUpdateState({ progress: p });
                if (mainWindow && !mainWindow.isDestroyed()) {
                    try {
                        mainWindow.setProgressBar(p.percent > 0 ? Math.min(1, p.percent / 100) : 2);
                    }
                    catch {
                        /* ignore */
                    }
                }
            },
        });
    }
    catch (err) {
        const message = err && err.message ? err.message : String(err);
        emitUpdateState({ status: "error", error: `下载更新失败：${message}`, progress: null });
        if (mainWindow && !mainWindow.isDestroyed()) {
            try {
                mainWindow.setProgressBar(-1);
            }
            catch {
                /* ignore */
            }
        }
        return snapshotUpdateState();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            mainWindow.setProgressBar(-1);
        }
        catch {
            /* ignore */
        }
    }
    emitUpdateState({ status: "ready", progress: null });
    pushLog(`安装包 v${decision.version} 已下载，准备安装`, "sys");
    if (installerBackgroundRequested) {
        // 用户在进度弹窗里选择了后台下载：停在 ready，由弹窗/设置页让用户决定何时安装重启
        installerBackgroundRequested = false;
        pushLog("已转入后台下载，安装包已就绪，等待用户确认安装", "sys");
        return snapshotUpdateState();
    }
    installerBackgroundRequested = false;
    return await launchDownloadedInstaller(prepared.installerPath);
}
async function launchDownloadedInstaller(installerPath) {
    if (!installerPath || !fs.existsSync(installerPath)) {
        const message = "未找到已下载的安装包";
        emitUpdateState({ status: "error", error: message, progress: null });
        return { ok: false, message };
    }
    emitUpdateState({ status: "installing", progress: null });
    stopBackendIfStarted();
    await waitForBackendStopped(8000);
    const backendDir = currentBackendDir();
    // 整包静默安装会清空安装目录（含 storage/data/config.yml/tina.env）：
    // 安装前先把用户数据备份到安装目录之外，备份失败就中止安装
    try {
        const backup = await updater.backupUserData(backendDir, dataBackupDir(), {
            version: updater.readRuntimeVersion(backendDir),
        });
        pushLog(`整包升级前已备份用户数据（${backup.entries.join("、") || "无"}）：${backup.dir}`, "sys");
    }
    catch (err) {
        const message = `备份用户数据失败，已取消安装以免丢失学习数据：${err && err.message ? err.message : err}`;
        emitUpdateState({ status: "error", error: message });
        await showUpdateDialog({ type: "error", message: "未安装更新", detail: message });
        // 尽量把后端拉起来，避免界面停摆
        if (tryStartBackend().ok)
            await waitForBackend(60_000);
        return { ok: false, message };
    }
    const scriptPath = path.join(os.tmpdir(), `zhishi-update-${Date.now()}.cmd`);
    // 已处于软件渲染时，重启新版本也带上 --disable-gpu，避免新版本首次启动再崩一次；
    // 测试环境用 ZHISHI_UPDATE_RELAUNCH_ARGS 追加（见 docs/guides/桌面端自动更新.md §5）
    const relaunchArgs = [gpuMode.software ? "--disable-gpu" : "", process.env.ZHISHI_UPDATE_RELAUNCH_ARGS || ""]
        .map((s) => String(s).trim())
        .filter(Boolean)
        .join(" ");
    try {
        updater.writeInstallerScript({
            installerPath,
            appExePath: process.execPath,
            scriptPath,
            installDir: appDir(),
            relaunchArgs,
        });
    }
    catch (err) {
        const message = err && err.message ? err.message : String(err);
        emitUpdateState({ status: "error", error: `准备安装脚本失败：${message}` });
        return { ok: false, message };
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            mainWindow.setProgressBar(-1);
        }
        catch {
            /* ignore */
        }
    }
    const child = (0, child_process_1.spawn)("cmd.exe", ["/c", scriptPath], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
    });
    child.unref();
    setImmediate(() => electron_1.app.exit(0));
    return { ok: true };
}
function scheduleUpdateChecks() {
    setTimeout(() => {
        void checkForUpdates({});
    }, updater.INITIAL_CHECK_DELAY_MS);
    setInterval(() => {
        void checkForUpdates({});
    }, updater.CHECK_INTERVAL_MS);
}
async function handleStartupUpdateFlow() {
    if (!UPDATES_ENABLED)
        return;
    const backendDir = currentBackendDir();
    emitUpdateState({
        supported: true,
        shellVersion: electron_1.app.getVersion(),
        currentVersion: updater.readRuntimeVersion(backendDir),
    });
    try {
        const pending = await updater.readPending(backendDir);
        if (pending && pending.type === "installer") {
            const installerPath = path.join(installerDownloadDir(), pending.file);
            if (fs.existsSync(installerPath)) {
                // 半透明的已下载整包：只广播 ready，由应用内弹窗展示说明并让用户选「立即安装 / 稍后」
                emitUpdateState({
                    status: "ready",
                    latestVersion: pending.version,
                    updateType: "installer",
                    notes: pending.notes || "",
                    highlights: pending.highlights || [],
                    progress: null,
                });
            }
        }
    }
    catch {
        /* ignore */
    }
    scheduleUpdateChecks();
}
async function createWindow() {
    await applyPendingResourceUpdateOnStartup();
    if (UPDATES_ENABLED)
        await restoreDataBackupBeforeStart();
    const splash = createSplash();
    let ready = await ensureBackendReady(splash, { silent: Boolean(pendingAppliedUpdateVersion) });
    if (!ready && pendingAppliedUpdateVersion) {
        // 刚替换的新版本起不来：回滚到旧版本后再启动一次，旧版本可恢复
        const rolledBack = await rollbackStartupUpdate();
        if (rolledBack) {
            pushLog("正在用回滚后的旧版本重新启动后端…", "sys");
            ready = await ensureBackendReady(splash);
        }
    }
    if (!ready) {
        if (!splash.isDestroyed())
            splash.close();
        electron_1.app.quit();
        return;
    }
    await confirmStartupUpdate();
    await cleanupDataBackupAfterReady();
    try {
        const cleaned = await updater.cleanupInstallerDownloads(currentBackendDir(), installerDownloadDir());
        if (cleaned.cleaned)
            pushLog("已清理不再需要的安装包下载", "sys");
    }
    catch {
        /* 清理失败不影响启动 */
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
    if (gpuMode.software) {
        pushLog(`图形加速不可用，已启用软件渲染模式（原因：${gpuMode.reason}）`, "sys");
    }
    gpuGuard.markWindowReady(userDataDir);
    mainWindow.show();
    if (pendingDataRestoreNotice) {
        const notice = pendingDataRestoreNotice;
        pendingDataRestoreNotice = null;
        void showUpdateDialog({ type: "warning", message: notice.message, detail: notice.detail });
    }
    if (!updateServiceStarted) {
        updateServiceStarted = true;
        void handleStartupUpdateFlow();
    }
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


