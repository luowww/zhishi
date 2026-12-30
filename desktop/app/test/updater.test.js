"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { test } = require("node:test");

const updater = require("../electron/updater");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    let c = (crc ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 生成最小可用的 deflate zip（不依赖外部工具/第三方包）。 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const compressed = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(localBuf.length, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([localBuf, centralBuf, end]);
}

function fakeFetch(body, options = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return async () => ({
    ok: options.status ? options.status >= 200 && options.status < 300 : true,
    status: options.status || 200,
    headers: { get: (name) => (name.toLowerCase() === "content-length" ? String(buf.length) : null) },
    body: null,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length),
  });
}

async function withTempDir(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zhishi-updater-test-"));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test("compareVersions 按数字段比较", () => {
  assert.equal(updater.compareVersions("0.5.0", "0.4.9"), 1);
  assert.equal(updater.compareVersions("0.5.0", "0.5.0"), 0);
  assert.equal(updater.compareVersions("1.0", "1.0.0"), 0);
  assert.equal(updater.compareVersions("v0.10.0", "0.9.9"), 1);
  assert.equal(updater.normalizeVersion(" v1.2.3-beta.1 "), "1.2.3");
});

test("decideUpdate 区分前端/运行时/完整安装包", () => {
  const frontendManifest = {
    version: "0.5.1",
    update_type: "frontend",
    min_shell_version: "0.5.0",
    notes: "fix",
    artifact: { url: "https://example.com/f.zip", sha256: "abc", size: 10 },
  };
  const ctx = { shellVersion: "0.5.0", runtimeVersion: "0.5.0" };
  assert.equal(updater.decideUpdate(frontendManifest, ctx).action, "frontend");
  assert.equal(updater.decideUpdate(frontendManifest, { ...ctx, runtimeVersion: "0.5.1" }).reason, "up-to-date");
  assert.equal(
    updater.decideUpdate({ ...frontendManifest, update_type: "runtime" }, ctx).action,
    "runtime",
  );

  const installerManifest = {
    version: "0.6.0",
    update_type: "installer",
    min_shell_version: "0.5.0",
    installer: { url: "https://example.com/setup.exe", sha256: "def", size: 100 },
  };
  assert.equal(updater.decideUpdate(installerManifest, ctx).action, "installer");
  assert.equal(
    updater.decideUpdate(installerManifest, { shellVersion: "0.4.1", runtimeVersion: "0.4.1" }).action,
    "installer",
  );

  // 壳版本低于最低要求时强制走安装包；清单里没有安装包则提示手动处理
  const oldShell = updater.decideUpdate(
    { ...frontendManifest, installer: installerManifest.installer, version: "0.5.2" },
    { shellVersion: "0.4.1", runtimeVersion: "0.4.1" },
  );
  assert.equal(oldShell.action, "installer");
  const manual = updater.decideUpdate(
    { ...frontendManifest, version: "0.5.2" },
    { shellVersion: "0.4.1", runtimeVersion: "0.4.1" },
  );
  assert.equal(manual.action, "manual");
  assert.equal(updater.decideUpdate({ version: "" }, ctx).reason, "invalid-manifest");
});

test("decideUpdate 透传结构化更新说明与历史，并对非法字段降级", () => {
  const manifest = {
    version: "0.6.0",
    update_type: "installer",
    min_shell_version: "0.5.0",
    notes: "新增：A\n优化：B",
    highlights: [
      { type: "new", text: " A " },
      { type: "unknown", text: "B" },
      { type: "fix", text: "   " },
      "bad",
    ],
    releases: [
      { version: "v0.6.0", date: "2026-12-30", highlights: [{ type: "new", text: "A" }] },
      { version: "", highlights: [] },
    ],
    installer: { url: "https://example.com/setup.exe", sha256: "def", size: 100 },
  };
  const decision = updater.decideUpdate(manifest, { shellVersion: "0.5.0", runtimeVersion: "0.5.0" });
  assert.equal(decision.action, "installer");
  assert.equal(decision.notes, "新增：A\n优化：B");
  assert.deepEqual(decision.highlights, [
    { type: "new", text: "A" },
    { type: "note", text: "B" },
  ]);
  assert.deepEqual(decision.releases, [
    { version: "0.6.0", date: "2026-12-30", highlights: [{ type: "new", text: "A" }] },
  ]);
  // 老清单没有新字段时返回空数组，不报错
  const legacy = updater.decideUpdate(
    {
      version: "0.5.1",
      update_type: "frontend",
      notes: "旧说明",
      artifact: { url: "https://example.com/a.zip" },
    },
    { shellVersion: "0.5.0", runtimeVersion: "0.5.0" },
  );
  assert.deepEqual(legacy.highlights, []);
  assert.deepEqual(legacy.releases, []);
  assert.equal(legacy.notes, "旧说明");
});

test("downloadFile 校验 sha256 与大小，并上报进度", async () => {
  await withTempDir(async (dir) => {
    const content = Buffer.from("hello-update".repeat(100), "utf8");
    const dest = path.join(dir, "pkg.zip");
    const progress = [];
    const result = await updater.downloadFile(fakeFetch(content), "https://example.com/pkg.zip", dest, {
      expectedSha256: sha256(content),
      expectedSize: content.length,
      onProgress: (p) => progress.push(p.percent),
    });
    assert.equal(result.bytes, content.length);
    assert.equal(sha256(await fsp.readFile(dest)), sha256(content));
    assert.ok(progress.length >= 1);

    await assert.rejects(
      () =>
        updater.downloadFile(fakeFetch(content), "https://example.com/pkg.zip", dest, {
          expectedSha256: "0".repeat(64),
        }),
      /sha256/,
    );
    await assert.rejects(
      () =>
        updater.downloadFile(fakeFetch(content), "https://example.com/pkg.zip", dest, {
          expectedSize: content.length + 1,
        }),
      /大小不一致/,
    );
    await assert.rejects(
      () => updater.downloadFile(fakeFetch("no", { status: 404 }), "https://example.com/pkg.zip", dest),
      /HTTP 404/,
    );

    // 真实 ReadableStream 分支（与 Electron net.fetch 返回的 Response 形态一致）
    const streamed = Buffer.from("streamed-body", "utf8");
    const streamedDest = path.join(dir, "streamed.bin");
    const streamFetch = async () => new Response(streamed, {
      status: 200,
      headers: { "content-length": String(streamed.length) },
    });
    const streamedResult = await updater.downloadFile(
      streamFetch,
      "https://example.com/streamed.bin",
      streamedDest,
      { expectedSha256: sha256(streamed), expectedSize: streamed.length },
    );
    assert.equal(streamedResult.bytes, streamed.length);
    assert.equal(await fsp.readFile(streamedDest, "utf8"), "streamed-body");
  });
});

test("extractZip 解压目录结构", async () => {
  await withTempDir(async (dir) => {
    const zipBuf = makeZip([
      { name: "frontend_dist/index.html", data: "<html>new</html>" },
      { name: "frontend_dist/assets/app.js", data: "console.log(1)" },
    ]);
    const zipPath = path.join(dir, "test.zip");
    await fsp.writeFile(zipPath, zipBuf);
    const outDir = path.join(dir, "out");
    await updater.extractZip(zipPath, outDir);
    assert.equal(await fsp.readFile(path.join(outDir, "frontend_dist", "index.html"), "utf8"), "<html>new</html>");
    assert.equal(await fsp.readFile(path.join(outDir, "frontend_dist", "assets", "app.js"), "utf8"), "console.log(1)");
  });
});

test("前端资源更新：只替换 frontend_dist 并更新 VERSION，保留用户数据", async () => {
  await withTempDir(async (dir) => {
    const backendDir = path.join(dir, "zhishi-backend");
    await fsp.mkdir(path.join(backendDir, "_internal", "frontend_dist"), { recursive: true });
    await fsp.mkdir(path.join(backendDir, "storage"), { recursive: true });
    await fsp.writeFile(path.join(backendDir, "_internal", "frontend_dist", "index.html"), "old");
    await fsp.writeFile(path.join(backendDir, "storage", "notes.db"), "user-data");
    await fsp.writeFile(path.join(backendDir, "VERSION"), "0.5.0\n");

    const zipBuf = makeZip([
      { name: "frontend_dist/index.html", data: "new-index" },
      { name: "frontend_dist/assets/app.js", data: "new-js" },
    ]);
    const prepared = await updater.prepareResourceUpdate({
      backendDir,
      version: "0.5.1",
      updateType: "frontend",
      artifact: { url: "https://example.com/f.zip", sha256: sha256(zipBuf), size: zipBuf.length },
      notes: "本次更新",
      fetchImpl: fakeFetch(zipBuf),
    });
    assert.equal(prepared.version, "0.5.1");
    assert.equal((await updater.readPending(backendDir)).type, "frontend");

    const result = await updater.applyPendingUpdate(backendDir);
    assert.equal(result.applied, true);
    assert.equal(result.version, "0.5.1");
    assert.equal(
      await fsp.readFile(path.join(backendDir, "_internal", "frontend_dist", "index.html"), "utf8"),
      "new-index",
    );
    assert.equal(
      await fsp.readFile(path.join(backendDir, "_internal", "frontend_dist", "assets", "app.js"), "utf8"),
      "new-js",
    );
    assert.equal(await fsp.readFile(path.join(backendDir, "storage", "notes.db"), "utf8"), "user-data");
    assert.equal((await fsp.readFile(path.join(backendDir, "VERSION"), "utf8")).trim(), "0.5.1");
    assert.equal(await updater.readPending(backendDir), null);
    assert.equal(fs.existsSync(updater.stagingRootFor(backendDir)), false);
  });
});

test("运行时更新：替换 exe 与 _internal，保留用户数据；损坏包不破坏旧版本", async () => {
  await withTempDir(async (dir) => {
    const backendDir = path.join(dir, "zhishi-backend");
    await fsp.mkdir(path.join(backendDir, "_internal"), { recursive: true });
    await fsp.mkdir(path.join(backendDir, "data"), { recursive: true });
    await fsp.writeFile(path.join(backendDir, "zhishi-backend.exe"), "old-exe");
    await fsp.writeFile(path.join(backendDir, "_internal", "old.bin"), "old");
    await fsp.writeFile(path.join(backendDir, "data", "questions.db"), "q");
    await fsp.writeFile(path.join(backendDir, "tina.env"), "TOKEN=x");
    await fsp.writeFile(path.join(backendDir, "VERSION"), "0.5.0\n");

    const zipBuf = makeZip([
      { name: "zhishi-backend/zhishi-backend.exe", data: "new-exe" },
      { name: "zhishi-backend/_internal/new.bin", data: "new" },
      { name: "zhishi-backend/VERSION", data: "0.5.2\n" },
    ]);
    await updater.prepareResourceUpdate({
      backendDir,
      version: "0.5.2",
      updateType: "runtime",
      artifact: { url: "https://example.com/r.zip", sha256: sha256(zipBuf), size: zipBuf.length },
      fetchImpl: fakeFetch(zipBuf),
    });
    const result = await updater.applyPendingUpdate(backendDir);
    assert.equal(result.applied, true);
    assert.equal(result.type, "runtime");
    assert.equal(await fsp.readFile(path.join(backendDir, "zhishi-backend.exe"), "utf8"), "new-exe");
    assert.equal(await fsp.readFile(path.join(backendDir, "_internal", "new.bin"), "utf8"), "new");
    assert.equal(fs.existsSync(path.join(backendDir, "_internal", "old.bin")), false);
    assert.equal(await fsp.readFile(path.join(backendDir, "data", "questions.db"), "utf8"), "q");
    assert.equal(await fsp.readFile(path.join(backendDir, "tina.env"), "utf8"), "TOKEN=x");
    assert.equal((await fsp.readFile(path.join(backendDir, "VERSION"), "utf8")).trim(), "0.5.2");

    // 结构不完整的更新包：准备阶段直接拒绝，旧文件保持原样
    const badZip = makeZip([{ name: "zhishi-backend/zhishi-backend.exe", data: "bad-exe" }]);
    await assert.rejects(
      () =>
        updater.prepareResourceUpdate({
          backendDir,
          version: "0.5.3",
          updateType: "runtime",
          artifact: { url: "https://example.com/bad.zip", sha256: sha256(badZip), size: badZip.length },
          fetchImpl: fakeFetch(badZip),
        }),
      /结构不正确/,
    );
    assert.equal(await fsp.readFile(path.join(backendDir, "zhishi-backend.exe"), "utf8"), "new-exe");
  });
});

test("installer 更新：下载安装包、生成待安装记录与静默安装脚本（安装包落在安装目录之外）", async () => {
  await withTempDir(async (dir) => {
    const backendDir = path.join(dir, "app", "zhishi-backend");
    const installerDir = path.join(dir, "userdata", "updates", "installers");
    await fsp.mkdir(backendDir, { recursive: true });
    await fsp.writeFile(path.join(backendDir, "VERSION"), "0.5.0\n");
    const exeBuf = Buffer.from("fake-installer");
    const prepared = await updater.prepareInstallerDownload({
      backendDir,
      installerDir,
      version: "0.6.0",
      artifact: {
        url: "https://example.com/Zhishi-Setup-0.6.0.exe",
        sha256: sha256(exeBuf),
        size: exeBuf.length,
      },
      notes: "重大更新",
      highlights: [{ type: "new", text: "支持手写公式识别" }, { type: "improve", text: "  " }],
      fetchImpl: fakeFetch(exeBuf),
    });
    assert.equal(prepared.file, "Zhishi-Setup-0.6.0.exe");
    assert.deepEqual(prepared.highlights, [{ type: "new", text: "支持手写公式识别" }]);
    assert.deepEqual((await updater.readPending(backendDir)).highlights, [
      { type: "new", text: "支持手写公式识别" },
    ]);
    assert.equal(await fsp.readFile(prepared.installerPath, "utf8"), "fake-installer");
    // 不能在安装目录内，否则升级时旧卸载器改名 $INSTDIR 会因安装包自身被锁而失败
    assert.equal(prepared.installerPath, path.join(installerDir, "Zhishi-Setup-0.6.0.exe"));
    assert.equal(fs.existsSync(path.join(backendDir, ".zhishi-updates", "downloads")), false);
    const result = await updater.applyPendingUpdate(backendDir, { installerDir });
    assert.equal(result.applied, false);
    assert.equal(result.reason, "installer-pending");
    assert.equal(result.installerPath, prepared.installerPath);

    const scriptPath = path.join(dir, "run.cmd");
    updater.writeInstallerScript({
      installerPath: prepared.installerPath,
      appExePath: "C:\\Program Files\\Zhishi\\Zhishi.exe",
      scriptPath,
    });
    const script = await fsp.readFile(scriptPath, "utf8");
    assert.match(script, /timeout \/t 2/);
    assert.match(script, /\/wait ".*Zhishi-Setup-0\.6\.0\.exe" \/S/);
    assert.match(script, /start "" "C:\\Program Files\\Zhishi\\Zhishi\.exe"/);
  });
});

test("cleanupInstallerDownloads：有待安装且版本仍低时保留，升级完成后清除", async () => {
  await withTempDir(async (dir) => {
    const backendDir = path.join(dir, "app", "zhishi-backend");
    const installerDir = path.join(dir, "userdata", "updates", "installers");
    await fsp.mkdir(backendDir, { recursive: true });
    await fsp.writeFile(path.join(backendDir, "VERSION"), "0.5.0\n");
    const exeBuf = Buffer.from("fake-installer");
    const prepared = await updater.prepareInstallerDownload({
      backendDir,
      installerDir,
      version: "0.6.0",
      artifact: {
        url: "https://example.com/Zhishi-Setup-0.6.0.exe",
        sha256: sha256(exeBuf),
        size: exeBuf.length,
      },
      fetchImpl: fakeFetch(exeBuf),
    });
    const kept = await updater.cleanupInstallerDownloads(backendDir, installerDir);
    assert.equal(kept.cleaned, false);
    assert.equal(fs.existsSync(prepared.installerPath), true);
    assert.ok(await updater.readPending(backendDir));

    // 升级到 0.6.0 之后：旧安装包与 pending 都应清掉
    await fsp.writeFile(path.join(backendDir, "VERSION"), "0.6.0\n");
    const cleaned = await updater.cleanupInstallerDownloads(backendDir, installerDir);
    assert.equal(cleaned.cleaned, true);
    assert.equal(fs.existsSync(installerDir), false);
    assert.equal(await updater.readPending(backendDir), null);
    assert.equal(fs.existsSync(path.join(backendDir, ".zhishi-updates")), false);
  });
});

test("cleanupOldBackups 清理 .zhishi-old-* 残留", async () => {
  await withTempDir(async (dir) => {
    await fsp.mkdir(path.join(dir, "_internal", "frontend_dist.zhishi-old-123"), { recursive: true });
    await fsp.mkdir(path.join(dir, "_internal", "frontend_dist"), { recursive: true });
    await fsp.writeFile(path.join(dir, "_internal", "keep.txt"), "keep");
    await updater.cleanupOldBackups(dir);
    assert.equal(fs.existsSync(path.join(dir, "_internal", "frontend_dist.zhishi-old-123")), false);
    assert.equal(fs.existsSync(path.join(dir, "_internal", "frontend_dist")), true);
    assert.equal(fs.existsSync(path.join(dir, "_internal", "keep.txt")), true);
  });
});

/** 构造一个旧版本运行时目录 */
async function makeOldRuntime(dir) {
  const backendDir = path.join(dir, "zhishi-backend");
  await fsp.mkdir(path.join(backendDir, "_internal"), { recursive: true });
  await fsp.mkdir(path.join(backendDir, "data"), { recursive: true });
  await fsp.mkdir(path.join(backendDir, "storage"), { recursive: true });
  await fsp.writeFile(path.join(backendDir, "zhishi-backend.exe"), "old-exe");
  await fsp.writeFile(path.join(backendDir, "_internal", "old.bin"), "old-internal");
  await fsp.writeFile(path.join(backendDir, "VERSION"), "0.5.0\n");
  await fsp.writeFile(path.join(backendDir, "data", "questions.db"), "q");
  await fsp.writeFile(path.join(backendDir, "storage", "note.md"), "note");
  return backendDir;
}

async function stageRuntimeUpdate(backendDir, version) {
  const zipBuf = makeZip([
    { name: "zhishi-backend/zhishi-backend.exe", data: `new-exe-${version}` },
    { name: "zhishi-backend/_internal/new.bin", data: `new-internal-${version}` },
    { name: "zhishi-backend/VERSION", data: `${version}\n` },
  ]);
  await updater.prepareResourceUpdate({
    backendDir,
    version,
    updateType: "runtime",
    artifact: { url: `https://example.com/r-${version}.zip`, sha256: sha256(zipBuf), size: zipBuf.length },
    fetchImpl: fakeFetch(zipBuf),
  });
}

test("启动时先保留旧版本备份与 journal，确认成功后才清理", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    await stageRuntimeUpdate(backendDir, "0.5.2");

    const applied = await updater.applyPendingUpdate(backendDir);
    assert.equal(applied.applied, true);
    assert.equal(applied.needsConfirm, true);
    assert.equal(applied.version, "0.5.2");
    assert.equal(await fsp.readFile(path.join(backendDir, "zhishi-backend.exe"), "utf8"), "new-exe-0.5.2");
    assert.equal((await fsp.readFile(path.join(backendDir, "VERSION"), "utf8")).trim(), "0.5.2");

    // 替换成功后、确认前：旧版本备份与 journal 仍在（可回滚）
    const journal = await updater.readJournal(backendDir);
    assert.equal(journal.state, "applied");
    assert.ok(journal.ops.every((op) => !op.backup || fs.existsSync(path.join(backendDir, op.backup))));
    const backupExes = journal.ops.find((op) => op.target === "zhishi-backend.exe").backup;
    assert.equal(await fsp.readFile(path.join(backendDir, backupExes), "utf8"), "old-exe");

    // 未确认前 cleanupOldBackups 不得删备份
    const skipped = await updater.cleanupOldBackups(backendDir);
    assert.equal(skipped.skipped, true);
    assert.equal(await fsp.readFile(path.join(backendDir, backupExes), "utf8"), "old-exe");

    // 下次启动检测到 applied：不重复替换，等待确认
    const recovery = await updater.recoverInterruptedUpdate(backendDir);
    assert.equal(recovery.pendingConfirm, true);
    const again = await updater.applyPendingUpdate(backendDir);
    assert.equal(again.applied, false);
    assert.equal(again.reason, "awaiting-confirm");

    // 启动成功 → 确认：删除备份与 journal，释放暂存目录
    const confirmed = await updater.confirmAppliedUpdate(backendDir);
    assert.equal(confirmed.confirmed, true);
    assert.equal(confirmed.version, "0.5.2");
    assert.equal(fs.existsSync(path.join(backendDir, backupExes)), false);
    assert.equal(await updater.readJournal(backendDir), null);
    assert.equal(fs.existsSync(updater.stagingRootFor(backendDir)), false);
    // 用户数据原样保留
    assert.equal(await fsp.readFile(path.join(backendDir, "data", "questions.db"), "utf8"), "q");
    assert.equal(await fsp.readFile(path.join(backendDir, "storage", "note.md"), "utf8"), "note");
  });
});

test("替换中途崩溃（journal=applying）：下次启动自动回滚旧版本并清掉暂存", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    await stageRuntimeUpdate(backendDir, "0.5.2");

    // 模拟 applyStagedTransaction 写到一半崩溃：
    // exe 已换成新版；_internal 刚被挪到备份、新 _internal 尚未就位；VERSION 仍为旧值
    await fsp.rename(path.join(backendDir, "zhishi-backend.exe"), path.join(backendDir, "zhishi-backend.exe.zhishi-old-1"));
    await fsp.writeFile(path.join(backendDir, "zhishi-backend.exe"), "new-exe-0.5.2");
    await fsp.rename(path.join(backendDir, "_internal"), path.join(backendDir, "_internal.zhishi-old-1"));
    await fsp.writeFile(
      path.join(backendDir, updater.JOURNAL_FILE),
      JSON.stringify({
        state: "applying",
        version: "0.5.2",
        type: "runtime",
        oldVersion: "0.5.0",
        ops: [
          {
            target: "zhishi-backend.exe",
            backup: "zhishi-backend.exe.zhishi-old-1",
            hadTarget: true,
          },
          { target: "_internal", backup: "_internal.zhishi-old-1", hadTarget: true },
        ],
      }),
      "utf8",
    );

    const result = await updater.applyPendingUpdate(backendDir);
    assert.equal(result.applied, false);
    assert.equal(result.reason, "rolled-back-interrupted");
    assert.equal(result.version, "0.5.2");

    // 旧版 exe 与 _internal 已恢复，VERSION 回滚，journal 与暂存已清理
    assert.equal(await fsp.readFile(path.join(backendDir, "zhishi-backend.exe"), "utf8"), "old-exe");
    assert.equal(await fsp.readFile(path.join(backendDir, "_internal", "old.bin"), "utf8"), "old-internal");
    assert.equal((await fsp.readFile(path.join(backendDir, "VERSION"), "utf8")).trim(), "0.5.0");
    assert.equal(await updater.readJournal(backendDir), null);
    assert.equal(await updater.readPending(backendDir), null);
    assert.equal(fs.existsSync(path.join(backendDir, "zhishi-backend.exe.zhishi-old-1")), false);
    assert.equal(fs.existsSync(updater.stagingRootFor(backendDir)), false);
  });
});

test("替换事务中途抛错：已替换的 exe 也回滚到旧版本，不留下半新半旧", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    await stageRuntimeUpdate(backendDir, "0.5.2");

    // 让第二个替换动作（_internal）失败：此时 exe 已被换成新版
    const fsPromises = require("fs/promises");
    const originalRename = fsPromises.rename;
    let injected = false;
    fsPromises.rename = async (src, dest) => {
      if (!injected && String(dest).replace(/\\/g, "/").endsWith("/zhishi-backend/_internal")) {
        injected = true;
        throw new Error("injected rename failure");
      }
      return originalRename(src, dest);
    };
    try {
      await assert.rejects(() => updater.applyPendingUpdate(backendDir), /injected rename failure/);
    } finally {
      fsPromises.rename = originalRename;
    }
    assert.equal(injected, true);
    assert.equal(await fsp.readFile(path.join(backendDir, "zhishi-backend.exe"), "utf8"), "old-exe");
    assert.equal(await fsp.readFile(path.join(backendDir, "_internal", "old.bin"), "utf8"), "old-internal");
    assert.equal((await fsp.readFile(path.join(backendDir, "VERSION"), "utf8")).trim(), "0.5.0");
    assert.equal(await updater.readJournal(backendDir), null);
  });
});

test("新版本启动失败：rollbackAppliedUpdate 恢复旧版本文件", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    await stageRuntimeUpdate(backendDir, "0.5.2");
    const applied = await updater.applyPendingUpdate(backendDir);
    assert.equal(applied.applied, true);

    const rolled = await updater.rollbackAppliedUpdate(backendDir);
    assert.equal(rolled.rolledBack, true);
    assert.equal(rolled.version, "0.5.0");
    assert.equal(await fsp.readFile(path.join(backendDir, "zhishi-backend.exe"), "utf8"), "old-exe");
    assert.equal(await fsp.readFile(path.join(backendDir, "_internal", "old.bin"), "utf8"), "old-internal");
    assert.equal((await fsp.readFile(path.join(backendDir, "VERSION"), "utf8")).trim(), "0.5.0");
    assert.equal(await updater.readJournal(backendDir), null);
    assert.equal(fs.existsSync(updater.stagingRootFor(backendDir)), false);
    assert.equal(await fsp.readFile(path.join(backendDir, "data", "questions.db"), "utf8"), "q");
  });
});

test("升级前备份用户数据到安装目录之外，安装后恢复并核对", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    await fsp.writeFile(path.join(backendDir, "config.yml"), "zhixu:\n  base_url: https://example.test\n");
    await fsp.writeFile(path.join(backendDir, "tina.env"), "TINA_API_KEY=abc\n");
    await fsp.mkdir(path.join(backendDir, "storage", "plugins", "demo"), { recursive: true });
    await fsp.writeFile(path.join(backendDir, "storage", "plugins", "demo", "plugin.json"), "{}");
    const backupDir = path.join(dir, "outside-install", "backup");

    const backed = await updater.backupUserData(backendDir, backupDir, { version: "0.5.0" });
    assert.equal(backed.backedUp, true);
    assert.deepEqual(backed.entries.sort(), ["config.yml", "data", "storage", "tina.env"]);
    assert.equal(fs.existsSync(path.join(backupDir, "manifest.json")), true);

    // 模拟 NSIS 整包升级：安装目录被清空并写入干净的 backend-clean
    await fsp.rm(backendDir, { recursive: true, force: true });
    await fsp.mkdir(path.join(backendDir, "_internal"), { recursive: true });
    await fsp.writeFile(path.join(backendDir, "zhishi-backend.exe"), "clean-0.6.0");
    await fsp.writeFile(path.join(backendDir, "VERSION"), "0.6.0\n");
    await fsp.writeFile(path.join(backendDir, "config.yml"), "default\n");

    const restored = await updater.restoreUserDataBackup(backendDir, backupDir);
    assert.equal(restored.restored, true);
    assert.deepEqual(restored.entries.sort(), ["config.yml", "data", "storage", "tina.env"]);
    assert.equal(await fsp.readFile(path.join(backendDir, "data", "questions.db"), "utf8"), "q");
    assert.equal(await fsp.readFile(path.join(backendDir, "storage", "note.md"), "utf8"), "note");
    assert.equal(
      await fsp.readFile(path.join(backendDir, "storage", "plugins", "demo", "plugin.json"), "utf8"),
      "{}",
    );
    assert.match(await fsp.readFile(path.join(backendDir, "config.yml"), "utf8"), /example\.test/);
    assert.equal(await fsp.readFile(path.join(backendDir, "tina.env"), "utf8"), "TINA_API_KEY=abc\n");
    // 程序文件保持新版本
    assert.equal(await fsp.readFile(path.join(backendDir, "zhishi-backend.exe"), "utf8"), "clean-0.6.0");
    assert.equal((await fsp.readFile(path.join(backendDir, "VERSION"), "utf8")).trim(), "0.6.0");

    // 新版本确认可用后才允许删除备份
    assert.equal(fs.existsSync(backupDir), true);
    const manifest = JSON.parse(await fsp.readFile(path.join(backupDir, "manifest.json"), "utf8"));
    assert.equal(manifest.schema, 2);
    assert.equal(typeof manifest.stats.data.sha256, "string");
    assert.equal(fs.readdirSync(backendDir).some((name) => name.startsWith(".zhishi-restore-")), false);
    assert.equal(await updater.removeUserDataBackup(backupDir), true);
    assert.equal(fs.existsSync(backupDir), false);
    // 备份已删时恢复是安全的空操作
    const missing = await updater.restoreUserDataBackup(backendDir, backupDir);
    assert.equal(missing.restored, false);
    assert.equal(missing.reason, "no-backup");
  });
});

test("恢复前校验：清单声明的条目缺失时拒绝恢复，已有数据不被覆盖、备份保留", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    await fsp.writeFile(path.join(backendDir, "config.yml"), "old-config\n");
    const backupDir = path.join(dir, "backup");
    await updater.backupUserData(backendDir, backupDir, { version: "0.5.0" });

    // 模拟整包升级后的干净安装目录：已有新版本默认数据
    await fsp.rm(backendDir, { recursive: true, force: true });
    await fsp.mkdir(path.join(backendDir, "_internal"), { recursive: true });
    await fsp.writeFile(path.join(backendDir, "zhishi-backend.exe"), "clean-0.6.0");
    await fsp.writeFile(path.join(backendDir, "VERSION"), "0.6.0\n");
    await fsp.writeFile(path.join(backendDir, "config.yml"), "default-new\n");
    await fsp.mkdir(path.join(backendDir, "data"), { recursive: true });
    await fsp.writeFile(path.join(backendDir, "data", "questions.db"), "new-data");

    // 备份里缺了清单声明的 storage
    await fsp.rm(path.join(backupDir, "data", "storage"), { recursive: true, force: true });

    const first = await updater.restoreUserDataBackup(backendDir, backupDir);
    assert.equal(first.restored, false);
    assert.equal(first.reason, "missing-backup-entry");
    assert.deepEqual(first.missing, ["storage"]);
    assert.deepEqual(first.entries, []);
    // 目标目录已有数据未被覆盖
    assert.equal(await fsp.readFile(path.join(backendDir, "config.yml"), "utf8"), "default-new\n");
    assert.equal(await fsp.readFile(path.join(backendDir, "data", "questions.db"), "utf8"), "new-data");
    assert.equal(fs.existsSync(path.join(backendDir, "storage")), false);
    // 失败后备份保留；重启再次尝试仍报缺失，不会半恢复
    assert.equal(fs.existsSync(backupDir), true);
    const second = await updater.restoreUserDataBackup(backendDir, backupDir);
    assert.equal(second.restored, false);
    assert.equal(second.reason, "missing-backup-entry");
    assert.equal(await fsp.readFile(path.join(backendDir, "config.yml"), "utf8"), "default-new\n");
    assert.equal(fs.existsSync(path.join(backendDir, "storage")), false);
    assert.equal(
      fs.readdirSync(backendDir).some((name) => name.startsWith(".zhishi-restore-")),
      false,
    );
  });
});

test("恢复前校验：备份文件损坏（同样大小内容被改）时拒绝恢复且不动目标数据", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    await fsp.writeFile(path.join(backendDir, "config.yml"), "old-config\n");
    const backupDir = path.join(dir, "backup");
    await updater.backupUserData(backendDir, backupDir, { version: "0.5.0" });

    await fsp.rm(backendDir, { recursive: true, force: true });
    await fsp.mkdir(path.join(backendDir, "data"), { recursive: true });
    await fsp.writeFile(path.join(backendDir, "config.yml"), "default-new\n");

    // 篡改备份内容：note -> evil（同样 4 字节，只看大小发现不了）
    await fsp.writeFile(path.join(backupDir, "data", "storage", "note.md"), "evil");

    const result = await updater.restoreUserDataBackup(backendDir, backupDir);
    assert.equal(result.restored, false);
    assert.equal(result.reason, "corrupted-backup-entry");
    assert.deepEqual(result.corrupted, ["storage"]);
    assert.equal(await fsp.readFile(path.join(backendDir, "config.yml"), "utf8"), "default-new\n");
    assert.equal(fs.existsSync(path.join(backendDir, "storage")), false);
    assert.equal(fs.existsSync(backupDir), true);
    assert.equal(
      fs.readdirSync(backendDir).some((name) => name.startsWith(".zhishi-restore-")),
      false,
    );
  });
});

test("恢复切换中途异常：回滚到恢复前的目标数据、保留备份，重试可完整恢复", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    await fsp.writeFile(path.join(backendDir, "config.yml"), "old-config\n");
    const backupDir = path.join(dir, "backup");
    await updater.backupUserData(backendDir, backupDir, { version: "0.5.0" });

    // 升级后的干净安装目录：已有新版本默认数据
    await fsp.rm(backendDir, { recursive: true, force: true });
    await fsp.mkdir(path.join(backendDir, "_internal"), { recursive: true });
    await fsp.writeFile(path.join(backendDir, "config.yml"), "clean-config\n");
    await fsp.mkdir(path.join(backendDir, "data"), { recursive: true });
    await fsp.writeFile(path.join(backendDir, "data", "questions.db"), "new-data");
    await fsp.writeFile(path.join(backendDir, "tina.env"), "TINA=clean\n");

    const fsPromises = require("fs/promises");
    const originalRename = fsPromises.rename;
    let injected = false;
    fsPromises.rename = async (src, dest) => {
      const s = String(src).replace(/\\/g, "/");
      const d = String(dest).replace(/\\/g, "/");
      if (!injected && s.includes("/.zhishi-restore-") && s.includes("/staged/") && d.endsWith("/data")) {
        injected = true;
        throw new Error("injected switch failure");
      }
      return originalRename(src, dest);
    };
    let failed;
    try {
      failed = await updater.restoreUserDataBackup(backendDir, backupDir);
    } finally {
      fsPromises.rename = originalRename;
    }
    assert.equal(injected, true);
    assert.equal(failed.restored, false);
    assert.equal(failed.reason, "switch-failed");
    // 回滚后目标目录回到恢复前的数据，没有半恢复
    assert.equal(await fsp.readFile(path.join(backendDir, "config.yml"), "utf8"), "clean-config\n");
    assert.equal(await fsp.readFile(path.join(backendDir, "data", "questions.db"), "utf8"), "new-data");
    assert.equal(await fsp.readFile(path.join(backendDir, "tina.env"), "utf8"), "TINA=clean\n");
    assert.equal(fs.existsSync(path.join(backendDir, "storage")), false);
    // 备份保留；再次启动（重试）可以完整恢复
    assert.equal(fs.existsSync(backupDir), true);
    assert.equal(
      fs.readdirSync(backendDir).some((name) => name.startsWith(".zhishi-restore-")),
      false,
    );
    const retried = await updater.restoreUserDataBackup(backendDir, backupDir);
    assert.equal(retried.restored, true);
    assert.deepEqual(retried.entries.sort(), ["config.yml", "data", "storage"]);
    assert.equal(await fsp.readFile(path.join(backendDir, "storage", "note.md"), "utf8"), "note");
    assert.equal(await fsp.readFile(path.join(backendDir, "config.yml"), "utf8"), "old-config\n");
    // 备份文件本身不被恢复过程修改
    assert.equal(await fsp.readFile(path.join(backupDir, "data", "storage", "note.md"), "utf8"), "note");
  });
});

test("兼容旧版（schema 1）备份清单：缺少摘要时按文件数与字节数校验恢复", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    const backupDir = path.join(dir, "backup");
    await updater.backupUserData(backendDir, backupDir, { version: "0.5.0" });
    const manifestPath = path.join(backupDir, "manifest.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    manifest.schema = 1;
    for (const name of Object.keys(manifest.stats || {})) delete manifest.stats[name].sha256;
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    await fsp.rm(backendDir, { recursive: true, force: true });
    await fsp.mkdir(path.join(backendDir, "data"), { recursive: true });
    const restored = await updater.restoreUserDataBackup(backendDir, backupDir);
    assert.equal(restored.restored, true);
    assert.equal(await fsp.readFile(path.join(backendDir, "data", "questions.db"), "utf8"), "q");
    assert.equal(await fsp.readFile(path.join(backendDir, "storage", "note.md"), "utf8"), "note");
  });
});

test("备份清单声明了白名单之外的条目时拒绝恢复", async () => {
  await withTempDir(async (dir) => {
    const backendDir = await makeOldRuntime(dir);
    const backupDir = path.join(dir, "backup");
    await updater.backupUserData(backendDir, backupDir, { version: "0.5.0" });
    const manifestPath = path.join(backupDir, "manifest.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    manifest.entries.push("../outside");
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    const result = await updater.restoreUserDataBackup(backendDir, backupDir);
    assert.equal(result.restored, false);
    assert.equal(result.reason, "invalid-manifest");
    assert.equal(fs.existsSync(backupDir), true);
  });
});

test("安装脚本指定安装目录时 /D= 放在最后且不加引号", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zhishi-installer-script-"));
  try {
    const scriptPath = path.join(dir, "run.cmd");
    updater.writeInstallerScript({
      installerPath: "C:\\Users\\a b\\downloads\\Zhishi-Setup-0.6.0.exe",
      appExePath: "C:\\Program Files\\Zhishi\\Zhishi.exe",
      scriptPath,
      installDir: "C:\\Program Files\\Zhishi",
    });
    const script = fs.readFileSync(scriptPath, "utf8");
    assert.match(
      script,
      /\/wait "C:\\Users\\a b\\downloads\\Zhishi-Setup-0\.6\.0\.exe" \/S \/D=C:\\Program Files\\Zhishi\r?\n/,
    );
    assert.doesNotMatch(script, /\/D="|"\/D=/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("安装脚本重启参数：仅在显式提供时附加，拒绝 cmd 元字符", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zhishi-installer-relaunch-"));
  try {
    const scriptPath = path.join(dir, "run.cmd");
    const base = {
      installerPath: "C:\\temp\\Zhishi-Setup-0.6.0.exe",
      appExePath: "C:\\Program Files\\Zhishi\\Zhishi.exe",
      scriptPath,
    };
    updater.writeInstallerScript({ ...base, relaunchArgs: "--disable-gpu --no-sandbox" });
    const withArgs = fs.readFileSync(scriptPath, "utf8");
    assert.match(withArgs, /start "" "C:\\Program Files\\Zhishi\\Zhishi\.exe" --disable-gpu --no-sandbox\r?\n/);

    // 正常用户环境：不附加任何参数
    updater.writeInstallerScript({ ...base, relaunchArgs: "" });
    const plain = fs.readFileSync(scriptPath, "utf8");
    assert.match(plain, /start "" "C:\\Program Files\\Zhishi\\Zhishi\.exe"\r?\n/);

    for (const bad of ["--x & calc", "--x | more", "--x > out", "--x\r\nwhoami", "--x ^ y", "--x %PATH%"]) {
      assert.throws(
        () => updater.writeInstallerScript({ ...base, relaunchArgs: bad }),
        /非法的重启参数/,
        `应拒绝 ${JSON.stringify(bad)}`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
