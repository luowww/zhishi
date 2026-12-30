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
const os = require("os");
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
const JOURNAL_FILE = ".zhishi-update-journal.json";
const PENDING_TYPES = ["frontend", "runtime", "installer"];
/**
 * 卸载/升级时必须保护的用户数据（位于 zhishi-backend/ 下）：
 * storage = 资料、插件、向量缓存；data = 题库、笔记、登录态、多用户数据；
 * config.yml = 本机设置；tina.env = 模型凭据。
 */
const PROTECTED_DATA_ENTRIES = ["storage", "data", "config.yml", "tina.env"];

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

/**
 * 整包安装器的默认下载目录（必须在安装目录之外）。
 * 升级时 NSIS 会先跑旧卸载器，它会把整个 $INSTDIR 改名到临时目录；
 * 如果安装包自身放在 $INSTDIR 内，正在运行的安装包被锁会导致旧卸载器失败：
 * "Failed to uninstall old application files"，静默升级直接中断。
 */
function defaultInstallerDir() {
  return path.join(os.tmpdir(), "zhishi-updates", "installers");
}

async function writeJsonAtomic(filePath, data) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await fsp.rename(tmp, filePath);
}

const HIGHLIGHT_TYPES = ["new", "improve", "fix", "note"];
const MAX_HIGHLIGHTS = 12;
const MAX_HIGHLIGHT_TEXT = 120;
const MAX_RELEASES = 30;

/** 规整清单里的 highlights 为 [{type, text}]；非法项丢弃，老清单没有该字段时返回 [] */
function normalizeHighlights(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) continue;
    const type = HIGHLIGHT_TYPES.includes(item.type) ? item.type : "note";
    out.push({ type, text: text.slice(0, MAX_HIGHLIGHT_TEXT) });
    if (out.length >= MAX_HIGHLIGHTS) break;
  }
  return out;
}

/** 规整更新历史（「查看完整更新日志」用）；缺失或非法时返回 [] */
function normalizeReleases(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const version = normalizeVersion(item.version);
    if (!version) continue;
    const date = typeof item.date === "string" ? item.date.trim().slice(0, 32) : "";
    out.push({ version, date, highlights: normalizeHighlights(item.highlights) });
    if (out.length >= MAX_RELEASES) break;
  }
  return out;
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
  const highlights = normalizeHighlights(manifest.highlights);
  const releases = normalizeReleases(manifest.releases);

  if (updateType === "installer" || shellTooOld) {
    const installer = manifest.installer;
    if (installer && typeof installer === "object" && installer.url) {
      return { action: "installer", version: target, artifact: installer, notes, highlights, releases };
    }
    return { action: "manual", version: target, notes, highlights, releases, reason: "installer-required" };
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
    highlights,
    releases,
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
  const { backendDir, version, updateType, artifact, notes, highlights, fetchImpl, onProgress } = options || {};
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
    highlights: normalizeHighlights(highlights),
  };
  await writePending(backendDir, pending);
  await fsp.rm(path.join(root, "downloads"), { recursive: true, force: true }).catch(() => {});
  return { ...pending, stagingDir: extractDir };
}

async function prepareInstallerDownload(options) {
  const { backendDir, version, artifact, notes, highlights, fetchImpl, onProgress } = options || {};
  if (!backendDir) throw new Error("缺少后端目录");
  if (!artifact || !artifact.url) throw new Error("更新清单缺少安装包地址");
  const targetVersion = normalizeVersion(version);
  if (!targetVersion) throw new Error("更新清单缺少版本号");
  // 安装包放到安装目录之外：升级时旧卸载器要改名 $INSTDIR 里的全部文件，不能锁住自己
  const installerDir = options && options.installerDir
    ? path.resolve(options.installerDir)
    : defaultInstallerDir();

  const root = stagingRootFor(backendDir);
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(root, { recursive: true });
  await fsp.rm(installerDir, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(installerDir, { recursive: true });
  const urlPath = (() => {
    try {
      return new URL(artifact.url).pathname;
    } catch {
      return "";
    }
  })();
  const baseName = path.basename(urlPath) || `Zhishi-Setup-${safeVersionTag(targetVersion)}.exe`;
  const fileName = baseName.replace(/[^0-9A-Za-z._-]/g, "_");
  const installerPath = path.join(installerDir, fileName);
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
    highlights: normalizeHighlights(highlights),
  };
  await writePending(backendDir, pending);
  return { ...pending, installerPath };
}

async function readJournal(backendDir) {
  try {
    const raw = await fsp.readFile(path.join(backendDir, JOURNAL_FILE), "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || !["applying", "applied"].includes(data.state)) return null;
    if (!Array.isArray(data.ops)) return null;
    return data;
  } catch {
    return null;
  }
}

async function writeJournal(backendDir, journal) {
  await writeJsonAtomic(path.join(backendDir, JOURNAL_FILE), journal);
}

async function removeJournal(backendDir) {
  await fsp.rm(path.join(backendDir, JOURNAL_FILE), { force: true }).catch(() => {});
}

async function rollbackJournal(backendDir, journal) {
  const ops = Array.isArray(journal.ops) ? journal.ops : [];
  for (const op of [...ops].reverse()) {
    const target = path.resolve(backendDir, op.target);
    const backup = op.backup ? path.resolve(backendDir, op.backup) : "";
    if (backup && fs.existsSync(backup)) {
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
      await fsp.rename(backup, target).catch(() => {});
    } else if (op.hadTarget === false) {
      // 该文件原本不存在：回滚时删除本次新增的目标
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
    }
    // hadTarget=true 且没有备份：替换尚未开始或已完成回滚，保留现有文件
  }
  if (journal.oldVersion) {
    await fsp.writeFile(path.join(backendDir, "VERSION"), `${journal.oldVersion}\n`, "utf8").catch(() => {});
  }
  await removeJournal(backendDir);
}

/**
 * 先写 journal 再逐个 rename 的分步替换；备份保留到主进程确认新版本启动成功为止。
 * journal.state="applying" 期间崩溃：下次启动按 journal 回滚到旧版本。
 */
async function applyStagedTransaction(backendDir, options) {
  const { version, type, stagingDir } = options || {};
  const suffix = `.zhishi-old-${Date.now()}`;
  const staged = [];
  if (type === "frontend") {
    const src = path.join(stagingDir, "frontend_dist");
    const target = path.join(backendDir, "_internal", "frontend_dist");
    if (!fs.existsSync(path.join(src, "index.html"))) {
      throw new Error("前端更新包不完整：缺少 index.html");
    }
    if (!fs.existsSync(path.join(backendDir, "_internal"))) {
      throw new Error("当前安装缺少 _internal 目录，无法应用资源更新");
    }
    staged.push({ src, target });
  } else {
    for (const name of ["zhishi-backend.exe", "_internal"]) {
      const src = path.join(stagingDir, "zhishi-backend", name);
      const target = path.join(backendDir, name);
      if (!fs.existsSync(src)) {
        throw new Error(`运行时更新包不完整：缺少 ${name}`);
      }
      staged.push({ src, target });
    }
  }

  const absOps = staged.map(({ src, target }) => {
    const hadTarget = fs.existsSync(target);
    const backup = hadTarget ? `${target}${suffix}` : "";
    return { src, target, backup, hadTarget };
  });
  const journal = {
    state: "applying",
    version: normalizeVersion(version),
    type,
    oldVersion: readRuntimeVersion(backendDir),
    startedAt: new Date().toISOString(),
    ops: absOps.map((op) => ({
      target: path.relative(backendDir, op.target),
      backup: op.backup ? path.relative(backendDir, op.backup) : "",
      hadTarget: op.hadTarget,
    })),
  };
  await writeJournal(backendDir, journal);

  try {
    for (const op of absOps) {
      if (op.hadTarget) {
        await fsp.rm(op.backup, { recursive: true, force: true }).catch(() => {});
        await fsp.rename(op.target, op.backup);
      }
      await fsp.rename(op.src, op.target);
    }
    await fsp.writeFile(path.join(backendDir, "VERSION"), `${journal.version}\n`, "utf8");
  } catch (err) {
    await rollbackJournal(backendDir, journal).catch(() => {});
    throw err;
  }

  journal.state = "applied";
  journal.appliedAt = new Date().toISOString();
  await writeJournal(backendDir, journal);
  return journal;
}

function journalHasActiveState(journal) {
  return Boolean(journal && ["applying", "applied"].includes(journal.state));
}

/**
 * 启动时恢复：上次替换中途崩溃（applying）→ 回滚旧版本；已替换待确认（applied）→ 等主进程启动成功后确认。
 */
async function recoverInterruptedUpdate(backendDir) {
  const journal = await readJournal(backendDir);
  if (!journal) return { recovered: false, rolledBack: false };
  if (journal.state === "applying") {
    await rollbackJournal(backendDir, journal);
    await fsp.rm(path.join(stagingRootFor(backendDir), PENDING_FILE), { force: true }).catch(() => {});
    await fsp.rm(stagingRootFor(backendDir), { recursive: true, force: true }).catch(() => {});
    return {
      recovered: true,
      rolledBack: true,
      version: journal.version,
      oldVersion: journal.oldVersion || "",
      type: journal.type,
    };
  }
  return {
    recovered: false,
    rolledBack: false,
    pendingConfirm: true,
    version: journal.version,
    type: journal.type,
  };
}

/** 新版本启动成功后调用：删除旧版本备份与残留暂存；之前不删，保证失败可回滚。 */
async function confirmAppliedUpdate(backendDir) {
  const journal = await readJournal(backendDir);
  let confirmed = false;
  let version = "";
  if (journal && journal.state === "applied") {
    for (const op of journal.ops || []) {
      if (!op.backup) continue;
      await fsp.rm(path.resolve(backendDir, op.backup), { recursive: true, force: true }).catch(() => {});
    }
    await removeJournal(backendDir);
    confirmed = true;
    version = journal.version;
  }
  if (confirmed || !(await readPending(backendDir))) {
    // 有待安装的整包（pending.type=installer）时不能清暂存目录，否则会把安装包一起删掉
    await fsp.rm(stagingRootFor(backendDir), { recursive: true, force: true }).catch(() => {});
  }
  return { confirmed, version };
}

/** 新版本启动失败时调用：按 journal 恢复旧文件与旧 VERSION。 */
async function rollbackAppliedUpdate(backendDir) {
  const journal = await readJournal(backendDir);
  if (!journal) return { rolledBack: false, reason: "no-journal" };
  await rollbackJournal(backendDir, journal);
  await fsp.rm(stagingRootFor(backendDir), { recursive: true, force: true }).catch(() => {});
  return {
    rolledBack: true,
    version: journal.oldVersion || "",
    failedVersion: journal.version,
    type: journal.type,
  };
}

/**
 * 应用待生效更新（仅 frontend/runtime；安装包返回 installer-pending 由主进程提示）。
 * 替换成功后保留旧版本备份与 journal，等主进程确认启动成功后再清理。
 */
async function applyPendingUpdate(backendDir, options) {
  const opts = options || {};
  const recovery = await recoverInterruptedUpdate(backendDir);
  if (recovery.rolledBack) {
    return { applied: false, reason: "rolled-back-interrupted", version: recovery.version, type: recovery.type };
  }
  if (recovery.pendingConfirm) {
    return { applied: false, reason: "awaiting-confirm", version: recovery.version, type: recovery.type };
  }

  const pending = await readPending(backendDir);
  if (!pending) return { applied: false, reason: "no-pending" };
  if (pending.type === "installer") {
    const installerDir = opts.installerDir ? path.resolve(opts.installerDir) : defaultInstallerDir();
    const installerPath = path.join(installerDir, pending.file);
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

  const journal = await applyStagedTransaction(backendDir, {
    version: pending.version,
    type: pending.type,
    stagingDir,
  });
  await fsp.rm(path.join(root, PENDING_FILE), { force: true }).catch(() => {});
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  return {
    applied: true,
    version: journal.version,
    type: journal.type,
    needsConfirm: true,
  };
}

/**
 * 清理历史残留备份 / 未完成下载（失败忽略）。
 * 存在未确认的 journal（applying/applied）时不清理，避免删掉可恢复的旧版本。
 */
async function cleanupOldBackups(backendDir) {
  const journal = await readJournal(backendDir);
  if (journalHasActiveState(journal)) {
    return { skipped: true, reason: "journal-active" };
  }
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
  return { skipped: false };
}

/** 主进程传入 userData：安装包落在 userData/updates/installers，位于安装目录之外且跨重启保留。 */
function installerDirFor(userDataDir) {
  return path.join(userDataDir, "updates", "installers");
}

/**
 * 清理不再需要的整包下载（启动时调用）：
 * 只有「存在待安装的 installer pending 且当前版本仍低于它」时保留安装包与 pending；
 * 已升级完成 / 安装包丢失 / 版本已达标时清掉安装包目录和 pending.json，避免残留 240MB。
 */
async function cleanupInstallerDownloads(backendDir, installerDir) {
  const dir = installerDir ? path.resolve(installerDir) : defaultInstallerDir();
  try {
    const pending = await readPending(backendDir);
    const current = readRuntimeVersion(backendDir);
    const keep = Boolean(
      pending &&
        pending.type === "installer" &&
        pending.file &&
        fs.existsSync(path.join(dir, pending.file)) &&
        compareVersions(current, pending.version) < 0,
    );
    if (keep) return { cleaned: false, kept: pending.file };
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    if (pending && pending.type === "installer") {
      const root = stagingRootFor(backendDir);
      await fsp.rm(path.join(root, PENDING_FILE), { force: true }).catch(() => {});
      const left = await fsp.readdir(root).catch(() => []);
      if (left.length === 0) await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
    }
    return { cleaned: true, kept: "" };
  } catch {
    return { cleaned: false, kept: "" };
  }
}

/**
 * 文件树指纹：相对路径 + 文件内容 → sha256，连同文件数/字节数一起用于备份与恢复校验。
 * 只看文件数/字节数发现不了「同样大小但内容被改写」的损坏，所以打内容摘要。
 */
async function treeDigest(target, rel = "") {
  const stat = await fsp.lstat(target);
  if (stat.isDirectory()) {
    const hash = crypto.createHash("sha256");
    const entries = (await fsp.readdir(target, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    let files = 0;
    let bytes = 0;
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const child = await treeDigest(path.join(target, entry.name), childRel);
      hash.update(`D:${childRel}\n${child.sha256}\n`);
      files += child.files;
      bytes += child.bytes;
    }
    return { files, bytes, sha256: hash.digest("hex") };
  }
  const data = await fsp.readFile(target);
  return {
    files: 1,
    bytes: data.length,
    sha256: crypto.createHash("sha256").update(`F:${rel}\n`).update(data).digest("hex"),
  };
}

/** 备份时记录的统计与当前实际是否一致（sha256 可选：兼容旧版 schema 1 清单）。 */
function digestMatches(expected, actual) {
  if (!expected || typeof expected !== "object") return false;
  if (expected.files !== actual.files || expected.bytes !== actual.bytes) return false;
  if (typeof expected.sha256 === "string" && expected.sha256 && expected.sha256 !== actual.sha256) {
    return false;
  }
  return true;
}

const RESTORE_WORK_PREFIX = ".zhishi-restore-";

/**
 * 整包升级前把用户数据复制到安装目录之外，并逐项核对文件数、字节数与内容摘要。
 * 备份目录独立于安装目录，旧版卸载器清空 $INSTDIR 也不会影响它。
 */
async function backupUserData(backendDir, backupDir, meta) {
  if (!backendDir || !backupDir) throw new Error("缺少备份路径参数");
  const info = meta && typeof meta === "object" ? meta : {};
  await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  const dataRoot = path.join(backupDir, "data");
  await fsp.mkdir(dataRoot, { recursive: true });
  const entries = [];
  const stats = {};
  for (const name of PROTECTED_DATA_ENTRIES) {
    const src = path.join(backendDir, name);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dataRoot, name);
    const before = await treeDigest(src);
    await fsp.cp(src, dst, { recursive: true, force: true });
    const after = await treeDigest(dst);
    if (!digestMatches(before, after)) {
      throw new Error(`用户数据备份校验失败：${name}`);
    }
    entries.push(name);
    stats[name] = after;
  }
  const manifest = {
    schema: 2,
    version: normalizeVersion(info.version || ""),
    backendDir,
    entries,
    stats,
    createdAt: new Date().toISOString(),
  };
  await writeJsonAtomic(path.join(backupDir, "manifest.json"), manifest);
  return { backedUp: entries.length > 0, dir: backupDir, entries };
}

/**
 * 恢复安装前的用户数据备份（Issue #26）：
 *
 * 1. 写入前先校验 manifest 声明的**全部**条目：缺失、统计不符或内容摘要不符都直接拒绝，
 *    一个字节都不改目标目录；未在清单里的项（备份时本来就不存在）不算缺失。
 * 2. 先在目标目录旁的临时目录里恢复并逐项复核，全部通过后再切换；
 * 3. 切换时先把目标里已有的同名项挪进回滚区而不是删除，任何一步失败都回滚，
 *    原有数据不被覆盖；失败时不清理备份，供下次启动重试；
 * 4. 只有全部条目恢复并校验通过才返回 restored:true（调用方据此才允许清理备份）。
 */
async function restoreUserDataBackup(backendDir, backupDir) {
  if (!backendDir || !backupDir) return { restored: false, reason: "no-backup", entries: [] };
  let manifest;
  try {
    manifest = JSON.parse(await fsp.readFile(path.join(backupDir, "manifest.json"), "utf8"));
  } catch {
    return { restored: false, reason: "no-backup", dir: backupDir, entries: [] };
  }
  const declared = Array.isArray(manifest && manifest.entries) ? manifest.entries : [];
  const entries = [];
  for (const name of declared) {
    if (!PROTECTED_DATA_ENTRIES.includes(name) || entries.includes(name)) {
      return { restored: false, reason: "invalid-manifest", dir: backupDir, entries: [] };
    }
    entries.push(name);
  }
  if (entries.length === 0) {
    return {
      restored: false,
      reason: declared.length > 0 ? "invalid-manifest" : "empty-backup",
      dir: backupDir,
      entries: [],
    };
  }
  const stats = manifest.stats && typeof manifest.stats === "object" ? manifest.stats : {};

  // ---- 1) 写入前校验全部声明的备份项 ----
  const missing = [];
  const corrupted = [];
  for (const name of entries) {
    const src = path.join(backupDir, "data", name);
    let sourceStat = null;
    try {
      sourceStat = await fsp.lstat(src);
    } catch {
      sourceStat = null;
    }
    if (!sourceStat) {
      missing.push(name);
      continue;
    }
    try {
      const actual = await treeDigest(src);
      if (!digestMatches(stats[name], actual)) corrupted.push(name);
    } catch {
      corrupted.push(name);
    }
  }
  if (missing.length > 0 || corrupted.length > 0) {
    return {
      restored: false,
      reason: missing.length > 0 ? "missing-backup-entry" : "corrupted-backup-entry",
      missing,
      corrupted,
      dir: backupDir,
      entries: [],
    };
  }

  // 备份完整：顺手清掉上次恢复中断留下的临时目录（备份还在，不影响重试）
  try {
    const rootEntries = await fsp.readdir(backendDir, { withFileTypes: true });
    for (const entry of rootEntries) {
      if (entry.isDirectory() && entry.name.startsWith(RESTORE_WORK_PREFIX)) {
        await fsp
          .rm(path.join(backendDir, entry.name), { recursive: true, force: true })
          .catch(() => {});
      }
    }
  } catch {
    /* 清理临时目录失败不影响恢复 */
  }

  // ---- 2) 先在临时目录恢复并校验 ----
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const workRoot = path.join(backendDir, `${RESTORE_WORK_PREFIX}${token}`);
  const stagingDir = path.join(workRoot, "staged");
  const rollbackDir = path.join(workRoot, "rollback");
  try {
    await fsp.mkdir(stagingDir, { recursive: true });
    await fsp.mkdir(rollbackDir, { recursive: true });
    for (const name of entries) {
      const dst = path.join(stagingDir, name);
      await fsp.cp(path.join(backupDir, "data", name), dst, { recursive: true, force: true });
      const actual = await treeDigest(dst);
      if (!digestMatches(stats[name], actual)) {
        throw Object.assign(new Error(`恢复校验失败：${name}`), {
          reason: "verify-failed",
          entry: name,
        });
      }
    }
  } catch (err) {
    await fsp.rm(workRoot, { recursive: true, force: true }).catch(() => {});
    return {
      restored: false,
      reason: err && err.reason ? err.reason : "restore-failed",
      error: err && err.message ? err.message : String(err),
      dir: backupDir,
      entries: [],
    };
  }

  // ---- 3) 切换：旧数据先挪进回滚区，新数据就位；任何失败都回滚 ----
  const moved = [];
  const installed = [];
  try {
    for (const name of entries) {
      const target = path.join(backendDir, name);
      if (fs.existsSync(target)) {
        await fsp.rename(target, path.join(rollbackDir, name));
        moved.push(name);
      }
    }
    for (const name of entries) {
      await fsp.rename(path.join(stagingDir, name), path.join(backendDir, name));
      installed.push(name);
    }
  } catch (err) {
    let rollbackOk = true;
    for (const name of installed.slice().reverse()) {
      try {
        await fsp.rm(path.join(backendDir, name), { recursive: true, force: true });
      } catch {
        rollbackOk = false;
      }
    }
    for (const name of moved.slice().reverse()) {
      const from = path.join(rollbackDir, name);
      if (!fs.existsSync(from)) continue;
      try {
        await fsp.rm(path.join(backendDir, name), { recursive: true, force: true });
        await fsp.rename(from, path.join(backendDir, name));
      } catch {
        rollbackOk = false;
      }
    }
    if (rollbackOk) await fsp.rm(workRoot, { recursive: true, force: true }).catch(() => {});
    return {
      restored: false,
      reason: "switch-failed",
      error: err && err.message ? err.message : String(err),
      dir: backupDir,
      entries: [],
      recoveryDir: rollbackOk ? "" : workRoot,
    };
  }

  // ---- 4) 全部切换完成：清理临时区（含旧数据副本） ----
  await fsp.rm(workRoot, { recursive: true, force: true }).catch(() => {});
  return {
    restored: true,
    dir: backupDir,
    entries: entries.slice(),
    version: manifest.version || "",
  };
}

async function removeUserDataBackup(backupDir) {
  if (!backupDir) return false;
  await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  return !fs.existsSync(backupDir);
}

/** 重启新版本时附加的命令行参数（仅测试环境用，如无 GPU 机器需 --disable-gpu）。 */
function normalizeRelaunchArgs(value) {
  const text = String(value == null ? "" : value).trim();
  if (!text) return "";
  // 会写进 .cmd 脚本，拒绝 cmd 元字符换行等危险字符
  if (!/^[A-Za-z0-9 _\-=./:]+$/.test(text)) throw new Error("非法的重启参数");
  return text;
}

function writeInstallerScript(options) {
  const { installerPath, appExePath, scriptPath, installDir } = options || {};
  if (!installerPath || !appExePath || !scriptPath) throw new Error("缺少安装脚本参数");
  const relaunchArgs = normalizeRelaunchArgs(
    options && options.relaunchArgs !== undefined ? options.relaunchArgs : process.env.ZHISHI_UPDATE_RELAUNCH_ARGS,
  );
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  // NSIS 的 /D= 必须放在最后且不能加引号（路径含空格时由 NSIS 读取整行剩余部分）
  const installerArgs = installDir ? `/S /D=${installDir}` : "/S";
  const relaunch = `start "" ${quote(appExePath)}${relaunchArgs ? ` ${relaunchArgs}` : ""}`;
  const lines = [
    "@echo off",
    "timeout /t 2 /nobreak >nul",
    `start "" /wait ${quote(installerPath)} ${installerArgs}`,
    `if exist ${quote(appExePath)} ${relaunch}`,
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
  JOURNAL_FILE,
  PROTECTED_DATA_ENTRIES,
  normalizeVersion,
  compareVersions,
  safeVersionTag,
  readRuntimeVersion,
  stagingRootFor,
  defaultInstallerDir,
  installerDirFor,
  normalizeHighlights,
  normalizeReleases,
  decideUpdate,
  fetchManifest,
  downloadFile,
  extractZip,
  readPending,
  readJournal,
  prepareResourceUpdate,
  prepareInstallerDownload,
  applyPendingUpdate,
  recoverInterruptedUpdate,
  confirmAppliedUpdate,
  rollbackAppliedUpdate,
  cleanupOldBackups,
  cleanupInstallerDownloads,
  backupUserData,
  restoreUserDataBackup,
  removeUserDataBackup,
  writeInstallerScript,
};
