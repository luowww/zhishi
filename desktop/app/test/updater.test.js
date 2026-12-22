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

test("installer 更新：下载安装包、生成待安装记录与静默安装脚本", async () => {
  await withTempDir(async (dir) => {
    const backendDir = path.join(dir, "zhishi-backend");
    await fsp.mkdir(backendDir, { recursive: true });
    const exeBuf = Buffer.from("fake-installer");
    const prepared = await updater.prepareInstallerDownload({
      backendDir,
      version: "0.6.0",
      artifact: {
        url: "https://example.com/Zhishi-Setup-0.6.0.exe",
        sha256: sha256(exeBuf),
        size: exeBuf.length,
      },
      notes: "重大更新",
      fetchImpl: fakeFetch(exeBuf),
    });
    assert.equal(prepared.file, "Zhishi-Setup-0.6.0.exe");
    assert.equal(await fsp.readFile(prepared.installerPath, "utf8"), "fake-installer");
    const result = await updater.applyPendingUpdate(backendDir);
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
