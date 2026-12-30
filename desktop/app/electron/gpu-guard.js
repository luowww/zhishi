"use strict";

/**
 * 图形加速保护（GPU guard）。
 *
 * 背景：Electron 默认启用硬件加速；在部分机器上（显卡驱动异常、虚拟机、远程桌面等）
 * GPU 子进程可能反复崩溃，Chromium 最终以 "GPU process isn't usable. Goodbye." 退出。
 * 没有独立显卡的机器一般能由 Chromium 自动回退到软件渲染；但驱动异常导致 GPU 进程
 * 持续崩溃时应用会直接起不来。本模块记录启动状态并在检测到异常后自动改用软件渲染：
 *
 * - 每次启动在 userData/gpu-mode.json 记一条记录：{ mode, attemptAt, readyAt, ... }
 * - 窗口真正就绪后写入 readyAt；
 * - 下次启动发现上次是 auto 模式且 attemptAt 非空、readyAt 为空（窗口就绪前就退出了），
 *   或上次记录了 GPU 子进程崩溃（mode=software）→ 本次调用 app.disableHardwareAcceleration()，
 *   并保持软件模式（不反复尝试崩溃）；
 * - 需要重新尝试硬件加速时可设 ZHISHI_FORCE_GPU=1（一次性或永久，由用户/客服决定）；
 *   需要强制软件渲染可设 ZHISHI_FORCE_SOFTWARE_GPU=1。
 *
 * 正常机器不会触发：GPU 正常时状态一直是 mode=auto 且每次启动都会成功写入 readyAt。
 */

const fs = require("fs");
const path = require("path");

const GPU_STATE_FILE = "gpu-mode.json";

function statePath(userDataDir) {
  return path.join(String(userDataDir || ""), GPU_STATE_FILE);
}

function readGpuState(userDataDir) {
  if (!userDataDir) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(userDataDir), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeGpuState(userDataDir, state) {
  if (!userDataDir) return;
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(statePath(userDataDir), JSON.stringify(state), "utf8");
  } catch {
    /* 状态文件写失败不影响启动 */
  }
}

/**
 * 决定本次启动是否使用软件渲染。
 * @returns {{ software: boolean, reason: string }}
 */
function decideGpuMode(prevState, env) {
  const e = env || {};
  if (e.ZHISHI_FORCE_SOFTWARE_GPU === "1") return { software: true, reason: "env-software" };
  if (e.ZHISHI_FORCE_GPU === "1") return { software: false, reason: "env-gpu" };
  const prev = prevState || {};
  if (prev.mode === "software") return { software: true, reason: prev.reason || "persisted" };
  if (prev.mode === "auto" && prev.attemptAt && !prev.readyAt) {
    return { software: true, reason: "previous-startup-crashed" };
  }
  return { software: false, reason: "auto" };
}

/** 启动时落盘本次尝试（在 app ready 之前调用）。 */
function beginStartup(userDataDir, prevState, modeInfo) {
  const now = Date.now();
  const prev = prevState || {};
  const info = modeInfo || { software: false, reason: "auto" };
  const next = info.software
    ? {
        mode: "software",
        since: prev.mode === "software" && prev.since ? prev.since : now,
        reason: info.reason,
        attemptAt: now,
        readyAt: 0,
      }
    : { mode: "auto", attemptAt: now, readyAt: 0 };
  writeGpuState(userDataDir, next);
  return next;
}

/** 窗口成功加载页面后调用：本次启动视为正常。 */
function markWindowReady(userDataDir) {
  const prev = readGpuState(userDataDir);
  writeGpuState(userDataDir, { ...prev, readyAt: Date.now() });
}

/** 运行期间检测到 GPU 子进程异常退出：记录软件模式，下次启动直接生效。 */
function markGpuCrashed(userDataDir, detail) {
  writeGpuState(userDataDir, {
    mode: "software",
    since: Date.now(),
    reason: "gpu-process-crashed",
    detail: String(detail || ""),
    attemptAt: Date.now(),
    readyAt: 0,
  });
}

module.exports = {
  GPU_STATE_FILE,
  statePath,
  readGpuState,
  writeGpuState,
  decideGpuMode,
  beginStartup,
  markWindowReady,
  markGpuCrashed,
};
