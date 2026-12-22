"use strict";

/**
 * 桌面端自动更新：更新清单、下载校验、解压暂存与替换。
 *
 * 两类更新：
 * - 资源更新（日常迭代，不需要重新发安装包）：
 *     frontend -> 只替换 zhishi-backend/_internal/frontend_dist
 *     runtime  -> 替换 zhishi-backend.exe + _internal（保留 storage/data/tina.env 等用户数据）
 * - 完整安装包更新（重大更新 / 壳或客户端能力变化）：
 *     下载 NSIS 安装包，由主进程退出后静默安装并重新启动。
 *
 * 更新包先下载并解压到 zhishi-backend/.zhishi-updates 暂存，真正替换只在
 * 后端未运行时（下次启动前或退出重启时）进行，失败会回滚到旧目录。
 */

const crypto = require("crypto");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { Transform } = require("stream");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

const DEFAULT_MANIFEST_URL = "https://bamborder.com/zhishi-updates/windows/latest.json";
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const INITIAL_CHECK_DELAY_MS = 5000;
const MANIFEST_TIMEOUT_MS = 15000;
const STAGING_DIR_NAME = ".zhishi-updates";
const PENDING_FILE = "pending.json";
const PENDING_TYPES = ["frontend", "runtime", "installer"];

function normalizeVersion(raw) {
  return String(raw == null ? "" : raw)
    .trim()
    .replace(/^v/i, "")
    .split(/[+-]/)[0];
}

function compareVersions(a, b) {
  const pa = normalizeVersion(a).split(".");
  const pb = normalizeVersion(b).split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i] === undefined ? 0 : parseInt(pa[i], 10);
    const y = pb[i] === undefined ? 0 : parseInt(pb[i], 10);
    const nx = Number.isFinite(x) ? x : 0;
    const ny = Number.isFinite(y) ? y : 0;
    if (nx !== ny) return nx > ny ? 1 : -1;
  }
  return 0;
}

function safeVersionTag(version) {
  const tag = normalizeVersion(version).replace(/[^0-9A-Za-z._-]/g, "_");
  return tag || "0.0.0";
}

function readRuntimeVersion(backendDir) {
  try {
    const raw = fs.readFileSync(path.join(backendDir, "VERSION"), "utf8");
    return normalizeVersion(raw) || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function stagingRootFor(backendDir) {
  return path.join(backendDir, STAGING_DIR_NAME);
}

async function writeJsonAtomic(filePath, data) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await fsp.rename(tmp, filePath);
}

/**
 * 根据清单和本地版本决定更新动作。
 * 返回 action: "none" | "frontend" | "runtime" | "installer" | "manual"
 */
function decideUpdate(manifest, ctx) {
  const state = ctx || {};
  const shellVersion = normalizeVersion(state.shellVersion) || "0.0.0";
  const runtimeVersion = normalizeVersion(state.runtimeVersion) || "0.0.0";

  if (!manifest || typeof manifest !== "object") {
    return { action: "none", reason: "invalid-manifest" };
  }
  const target = normalizeVersion(manifest.version);
  const updateType = String(manifest.update_type || "").trim();
  if (!target || !PENDING_TYPES.includes(updateType)) {
    return { action: "none", reason: "invalid-manifest" };
  }
  if (compareVersions(runtimeVersion, target) >= 0) {
    return { action: "none", reason: "up-to-date", version: target };
  }

  const minShell = normalizeVersion(manifest.min_shell_version) || "0.0.0";
  const shellTooOld = compareVersions(shellVersion, minShell) < 0;
  const notes = typeof manifest.notes === "string" ? manifest.notes : "";

  if (updateType === "installer" || shellTooOld) {
    const installer = manifest.installer;
    if (installer && typeof installer === "object" && installer.url) {
      return { action: "installer", version: target, artifact: installer, notes };
    }
    return { action: "manual", version: target, notes, reason: "installer-required" };
  }

  const artifact = manifest.artifact;
  if (!artifact || typeof artifact !== "object" || !artifact.url) {
    return { action: "none", reason: "invalid-manifest" };
  }
  return {
    action: updateType === "runtime" ? "runtime" : "frontend",
    version: target,
    artifact,
    notes,
  };
}

async function fetchManifest(fetchImpl, url, options) {
  const opts = options || {};
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : MANIFEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      cache: "no-store",
      headers: { "Cache-Control": "no-cache", Pragma: "no-cache" },
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      throw new Error(`检查更新失败：HTTP ${res ? res.status : "无响应"}`);
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error("更新清单不是有效的 JSON");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("更新清单格式无效");
    }
    return data;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error("检查更新超时，请检查网络连接");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function readBodyAsNodeStream(body) {
  if (!body) return null;
  try {
    if (typeof body.getReader === "function" && typeof Readable.fromWeb === "function") {
      return Readable.fromWeb(body);
    }
  } catch {
    /* 回退到 arrayBuffer 读取 */
  }
  if (typeof body[Symbol.asyncIterator] === "function") return body;
  return null;
}

async function downloadFile(fetchImpl, url, destPath, options) {
  const opts = options || {};
  const expectedSha256 = String(opts.expectedSha256 || "").trim().toLowerCase();
  const expectedSize = Number(opts.expectedSize) > 0 ? Number(opts.expectedSize) : 0;
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;

  const res = await fetchImpl(url, { cache: "no-store" });
  if (!res || !res.ok) {
    throw new Error(`下载更新失败：HTTP ${res ? res.status : "无响应"}`);
  }
  const headerLen =
    res.headers && typeof res.headers.get === "function"
      ? Number(res.headers.get("content-length") || 0)
      : 0;
  const total = headerLen > 0 ? headerLen : expectedSize;

  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  await fsp.rm(partPath, { force: true });

  const hash = crypto.createHash("sha256");
  let received = 0;
  let lastEmit = 0;
  const report = (force) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < 250) return;
    lastEmit = now;
    const percent = total > 0 ? Math.min(100, (received / total) * 100) : 0;
    try {
      onProgress({ received, total, percent });
    } catch {
      /* 进度回调异常不能中断下载 */
    }
  };

  const meter = new Transform({
    transform(chunk, _enc, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      received += buf.length;
      report(false);
      callback(null, buf);
    },
  });

  try {
    const source = readBodyAsNodeStream(res.body);
    if (source) {
      await pipeline(source, meter, fs.createWriteStream(partPath));
    } else if (typeof res.arrayBuffer === "function") {
      const buf = Buffer.from(await res.arrayBuffer());
      hash.update(buf);
      received += buf.length;
      await fsp.writeFile(partPath, buf);
    } else {
      throw new Error("更新下载响应不支持读取文件内容");
    }
    report(true);
  } catch (err) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    throw err;
  }

  const digest = hash.digest("hex");
  if (expectedSize && received !== expectedSize) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    throw new Error(`更新包大小不一致（期望 ${expectedSize}，实际 ${received}）`);
  }
  if (expectedSha256 && digest !== expectedSha256) {
    await fsp.rm(partPath, { force: true }).catch(() => {});
    throw new Error("更新包校验失败（sha256 不一致）");
  }
  await fsp.rm(destPath, { force: true }).catch(() => {});
  await fsp.rename(partPath, destPath);
  return { bytes: received, sha256: digest };
}

async function extractZip(zipPath, destDir) {
  await fsp.rm(destDir, { recursive: true, force: true });
  await fsp.mkdir(destDir, { recursive: true });
  if (process.platform === "win32") {
    try {
      await execFileAsync("tar.exe", ["-xf", zipPath, "-C", destDir], {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      });
      return;
    } catch {
      /* 某些精简系统没有 tar.exe 或版本太老，回退 PowerShell */
    }
    const esc = (value) => String(value).replace(/'/g, "''");
    await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '${esc(zipPath)}' -DestinationPath '${esc(destDir)}' -Force`,
      ],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    );
    return;
  }
  await execFileAsync("unzip", ["-q", "-o", zipPath, "-d", destDir], {
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function readPending(backendDir) {
  try {
    const raw = await fsp.readFile(path.join(stagingRootFor(backendDir), PENDING_FILE), "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return null;
    if (!PENDING_TYPES.includes(data.type)) return null;
    if (!normalizeVersion(data.version)) return null;
    if (data.type === "installer") {
      if (!data.file) return null;
    } else if (!data.dir) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

async function writePending(backendDir, pending) {
  await writeJsonAtomic(path.join(stagingRootFor(backendDir), PENDING_FILE), pending);
}

async function prepareResourceUpdate(options) {
  const { backendDir, version, updateType, artifact, notes, fetchImpl, onProgress } = options || {};
  if (!backendDir) throw new Error("缺少后端目录");
  if (!["frontend", "runtime"].includes(updateType)) throw new Error(`不支持的资源更新类型：${updateType}`);
  if (!artifact || !artifact.url) throw new Error("更新清单缺少资源包地址");
  const targetVersion = normalizeVersion(version);
  if (!targetVersion) throw new Error("更新清单缺少版本号");

  const root = stagingRootFor(backendDir);
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(path.join(root, "downloads"), { recursive: true });
  const zipPath = path.join(root, "downloads", `zhishi-${updateType}-${safeVersionTag(targetVersion)}.zip`);

  await downloadFile(fetchImpl, artifact.url, zipPath, {
    expectedSha256: artifact.sha256,
    expectedSize: artifact.size,
    onProgress,
  });

  const dirName = `staged-${updateType}-${Date.now()}`;
  const extractDir = path.join(root, dirName);
  try {
    await extractZip(zipPath, extractDir);
  } catch (err) {
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
    throw new Error(`更新包解压失败：${(err && err.message) || err}`);
  } finally {
    await fsp.rm(zipPath, { force: true }).catch(() => {});
  }

  if (updateType === "frontend") {
    if (!fs.existsSync(path.join(extractDir, "frontend_dist", "index.html"))) {
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
      throw new Error("更新包结构不正确：缺少 frontend_dist/index.html");
    }
  } else {
    const stagedBackend = path.join(extractDir, "zhishi-backend");
    if (
      !fs.existsSync(path.join(stagedBackend, "zhishi-backend.exe")) ||
      !fs.existsSync(path.join(stagedBackend, "_internal"))
    ) {
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
      throw new Error("更新包结构不正确：缺少 zhishi-backend.exe 或 _internal");
    }
  }

  const pending = {
    version: targetVersion,
    type: updateType,
    dir: dirName,
    created_at: new Date().toISOString(),
    notes: typeof notes === "string" ? notes : "",
  };
  await writePending(backendDir, pending);
  await fsp.rm(path.join(root, "downloads"), { recursive: true, force: true }).catch(() => {});
  return { ...pending, stagingDir: extractDir };
}

async function prepareInstallerDownload(options) {
  const { backendDir, version, artifact, notes, fetchImpl, onProgress } = options || {};
  if (!backendDir) throw new Error("缺少后端目录");
  if (!artifact || !artifact.url) throw new Error("更新清单缺少安装包地址");
  const targetVersion = normalizeVersion(version);
  if (!targetVersion) throw new Error("更新清单缺少版本号");

  const root = stagingRootFor(backendDir);
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(path.join(root, "downloads"), { recursive: true });
  const urlPath = (() => {
    try {
      return new URL(artifact.url).pathname;
    } catch {
      return "";
    }
  })();
  const baseName = path.basename(urlPath) || `Zhishi-Setup-${safeVersionTag(targetVersion)}.exe`;
  const fileName = baseName.replace(/[^0-9A-Za-z._-]/g, "_");
  const installerPath = path.join(root, "downloads", fileName);
  await downloadFile(fetchImpl, artifact.url, installerPath, {
    expectedSha256: artifact.sha256,
    expectedSize: artifact.size,
    onProgress,
  });
  const pending = {
    version: targetVersion,
    type: "installer",
    file: fileName,
    created_at: new Date().toISOString(),
    notes: typeof notes === "string" ? notes : "",
  };
  await writePending(backendDir, pending);
  return { ...pending, installerPath };
}

async function swapIntoTarget(stagedSrc, target, oldSuffix) {
  let backup = "";
  if (fs.existsSync(target)) {
    backup = `${target}${oldSuffix}`;
    await fsp.rm(backup, { recursive: true, force: true }).catch(() => {});
    await fsp.rename(target, backup);
  }
  try {
    await fsp.rename(stagedSrc, target);
  } catch (err) {
    if (backup) await fsp.rename(backup, target).catch(() => {});
    throw err;
  }
  return {
    target,
    backup,
    rollback: async () => {
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
      if (backup) await fsp.rename(backup, target).catch(() => {});
    },
    cleanup: async () => {
      if (backup) await fsp.rm(backup, { recursive: true, force: true }).catch(() => {});
    },
  };
}

async function applyFrontendStaged(stagingDir, backendDir, version) {
  const stagedSrc = path.join(stagingDir, "frontend_dist");
  const internalDir = path.join(backendDir, "_internal");
  if (!fs.existsSync(path.join(stagedSrc, "index.html"))) {
    throw new Error("前端更新包不完整：缺少 index.html");
  }
  if (!fs.existsSync(internalDir)) {
    throw new Error("当前安装缺少 _internal 目录，无法应用资源更新");
  }
  const suffix = `.zhishi-old-${Date.now()}`;
  const op = await swapIntoTarget(stagedSrc, path.join(internalDir, "frontend_dist"), suffix);
  try {
    await fsp.writeFile(path.join(backendDir, "VERSION"), `${normalizeVersion(version)}\n`, "utf8");
  } catch (err) {
    await op.rollback();
    throw err;
  }
  void op.cleanup();
}

async function applyRuntimeStaged(stagingDir, backendDir, version) {
  const stagedBackend = path.join(stagingDir, "zhishi-backend");
  if (
    !fs.existsSync(path.join(stagedBackend, "zhishi-backend.exe")) ||
    !fs.existsSync(path.join(stagedBackend, "_internal"))
  ) {
    throw new Error("运行时更新包不完整：缺少 zhishi-backend.exe 或 _internal");
  }
  const suffix = `.zhishi-old-${Date.now()}`;
  const ops = [];
  try {
    for (const name of ["zhishi-backend.exe", "_internal"]) {
      const src = path.join(stagedBackend, name);
      const dst = path.join(backendDir, name);
      const op = await swapIntoTarget(src, dst, suffix);
      ops.push(op);
    }
    await fsp.writeFile(path.join(backendDir, "VERSION"), `${normalizeVersion(version)}\n`, "utf8");
  } catch (err) {
    for (const op of ops.reverse()) {
      await op.rollback();
    }
    throw err;
  }
  for (const op of ops) {
    void op.cleanup();
  }
}

/**
 * 应用待生效更新（仅 frontend/runtime；安装包返回 installer-pending 由主进程提示）。
 */
async function applyPendingUpdate(backendDir) {
  const pending = await readPending(backendDir);
  if (!pending) return { applied: false, reason: "no-pending" };
  if (pending.type === "installer") {
    const installerPath = path.join(stagingRootFor(backendDir), "downloads", pending.file);
    if (!fs.existsSync(installerPath)) {
      await fsp.rm(path.join(stagingRootFor(backendDir), PENDING_FILE), { force: true }).catch(() => {});
      return { applied: false, reason: "installer-missing" };
    }
    return { applied: false, reason: "installer-pending", pending, installerPath };
  }

  const root = stagingRootFor(backendDir);
  const stagingDir = path.join(root, pending.dir);
  if (!fs.existsSync(stagingDir)) {
    await fsp.rm(path.join(root, PENDING_FILE), { force: true }).catch(() => {});
    return { applied: false, reason: "staged-missing" };
  }

  if (pending.type === "frontend") {
    await applyFrontendStaged(stagingDir, backendDir, pending.version);
  } else {
    await applyRuntimeStaged(stagingDir, backendDir, pending.version);
  }
  await fsp.rm(path.join(root, PENDING_FILE), { force: true }).catch(() => {});
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  return { applied: true, version: pending.version, type: pending.type };
}

/** 清理历史残留备份 / 未完成下载（启动时调用，失败忽略）。 */
async function cleanupOldBackups(backendDir) {
  try {
    const entries = await fsp.readdir(backendDir);
    for (const name of entries) {
      if (name.includes(".zhishi-old-")) {
        await fsp.rm(path.join(backendDir, name), { recursive: true, force: true }).catch(() => {});
      }
    }
    const internalDir = path.join(backendDir, "_internal");
    try {
      const internalEntries = await fsp.readdir(internalDir);
      for (const name of internalEntries) {
        if (name.includes(".zhishi-old-")) {
          await fsp.rm(path.join(internalDir, name), { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {
      /* ignore */
    }
    // 没有 pending 时清掉上次残留的暂存目录
    const pending = await readPending(backendDir);
    if (!pending) {
      await fsp.rm(stagingRootFor(backendDir), { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

function writeInstallerScript(options) {
  const { installerPath, appExePath, scriptPath } = options || {};
  if (!installerPath || !appExePath || !scriptPath) throw new Error("缺少安装脚本参数");
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const lines = [
    "@echo off",
    "timeout /t 2 /nobreak >nul",
    `start "" /wait ${quote(installerPath)} /S`,
    `if exist ${quote(appExePath)} start "" ${quote(appExePath)}`,
  ];
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, `${lines.join("\r\n")}\r\n`, "utf8");
  return scriptPath;
}

module.exports = {
  DEFAULT_MANIFEST_URL,
  CHECK_INTERVAL_MS,
  INITIAL_CHECK_DELAY_MS,
  MANIFEST_TIMEOUT_MS,
  STAGING_DIR_NAME,
  PENDING_FILE,
  normalizeVersion,
  compareVersions,
  safeVersionTag,
  readRuntimeVersion,
  stagingRootFor,
  decideUpdate,
  fetchManifest,
  downloadFile,
  extractZip,
  readPending,
  prepareResourceUpdate,
  prepareInstallerDownload,
  applyPendingUpdate,
  cleanupOldBackups,
  writeInstallerScript,
};
