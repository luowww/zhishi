"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
electron_1.contextBridge.exposeInMainWorld("zhishi", {
    isElectron: true,
    platform: process.platform,
    backendUrl: process.env.ZHISHI_BACKEND_URL || "http://127.0.0.1:7777",
    versions: {
        electron: process.versions.electron,
        chrome: process.versions.chrome,
    },
    minimizeWindow: () => electron_1.ipcRenderer.invoke("zhishi:window-minimize"),
    toggleMaximizeWindow: () => electron_1.ipcRenderer.invoke("zhishi:window-toggle-maximize"),
    closeWindow: () => electron_1.ipcRenderer.invoke("zhishi:window-close"),
    isWindowMaximized: () => electron_1.ipcRenderer.invoke("zhishi:window-is-maximized"),
    onWindowMaximizedChange: (handler) => {
        const listener = (_event, value) => handler(Boolean(value));
        electron_1.ipcRenderer.on("zhishi:window-maximized-change", listener);
        return () => electron_1.ipcRenderer.removeListener("zhishi:window-maximized-change", listener);
    },
    getBackendLogs: () => electron_1.ipcRenderer.invoke("zhishi:get-backend-logs"),
    clearBackendLogs: () => electron_1.ipcRenderer.invoke("zhishi:clear-backend-logs"),
    openBackendLogFile: () => electron_1.ipcRenderer.invoke("zhishi:open-backend-log-file"),
    openExternal: (url) => electron_1.ipcRenderer.invoke("zhishi:open-external", url),
    getUpdateState: () => electron_1.ipcRenderer.invoke("zhishi:update-get-state"),
    checkForUpdates: () => electron_1.ipcRenderer.invoke("zhishi:update-check"),
    restartToUpdate: () => electron_1.ipcRenderer.invoke("zhishi:update-restart"),
    startUpdate: () => electron_1.ipcRenderer.invoke("zhishi:update-start"),
    backgroundUpdate: () => electron_1.ipcRenderer.invoke("zhishi:update-background"),
    onUpdateStatus: (handler) => {
        const listener = (_event, state) => handler(state);
        electron_1.ipcRenderer.on("zhishi:update-status", listener);
        return () => {
            electron_1.ipcRenderer.removeListener("zhishi:update-status", listener);
        };
    },
    onBackendLog: (handler) => {
        const listener = (_event, line) => handler(line);
        electron_1.ipcRenderer.on("zhishi:backend-log", listener);
        return () => {
            electron_1.ipcRenderer.removeListener("zhishi:backend-log", listener);
        };
    },
});
