"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const gpuGuard = require("../electron/gpu-guard");

function withTempUserData(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zhishi-gpu-guard-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("首次启动：auto 模式，不强制软件渲染；窗口就绪后记录 readyAt", () => {
  withTempUserData((dir) => {
    const prev = gpuGuard.readGpuState(dir);
    const mode = gpuGuard.decideGpuMode(prev, {});
    assert.deepEqual(mode, { software: false, reason: "auto" });
    gpuGuard.beginStartup(dir, prev, mode);
    let state = gpuGuard.readGpuState(dir);
    assert.equal(state.mode, "auto");
    assert.ok(state.attemptAt > 0);
    assert.equal(state.readyAt, 0);

    gpuGuard.markWindowReady(dir);
    state = gpuGuard.readGpuState(dir);
    assert.ok(state.readyAt >= state.attemptAt);

    // 正常退出后再次启动：仍是 auto，不会误切换
    const nextMode = gpuGuard.decideGpuMode(gpuGuard.readGpuState(dir), {});
    assert.equal(nextMode.software, false);
  });
});

test("上次启动在窗口就绪前退出（疑似 GPU 崩溃）→ 本次自动软件渲染并持久化", () => {
  withTempUserData((dir) => {
    gpuGuard.beginStartup(dir, {}, { software: false, reason: "auto" });
    // 模拟进程在 markWindowReady 之前崩溃：状态停在 attemptAt 且 readyAt=0
    const crashed = gpuGuard.readGpuState(dir);
    assert.equal(crashed.readyAt, 0);

    const mode = gpuGuard.decideGpuMode(crashed, {});
    assert.equal(mode.software, true);
    assert.equal(mode.reason, "previous-startup-crashed");

    gpuGuard.beginStartup(dir, crashed, mode);
    const state = gpuGuard.readGpuState(dir);
    assert.equal(state.mode, "software");

    // 软件模式会一直保持（不反复尝试崩溃），即使窗口已就绪
    gpuGuard.markWindowReady(dir);
    assert.equal(gpuGuard.decideGpuMode(gpuGuard.readGpuState(dir), {}).software, true);
  });
});

test("运行期 GPU 子进程崩溃：记录软件模式，下次启动生效", () => {
  withTempUserData((dir) => {
    gpuGuard.beginStartup(dir, {}, { software: false, reason: "auto" });
    gpuGuard.markWindowReady(dir);
    gpuGuard.markGpuCrashed(dir, "crashed:5");
    const state = gpuGuard.readGpuState(dir);
    assert.equal(state.mode, "software");
    assert.equal(state.reason, "gpu-process-crashed");
    assert.match(state.detail, /crashed:5/);
    assert.equal(gpuGuard.decideGpuMode(state, {}).software, true);
  });
});

test("环境变量覆盖：强制软件渲染 / 强制 GPU（重置软件模式）", () => {
  const softwareState = { mode: "software", reason: "persisted" };
  assert.equal(gpuGuard.decideGpuMode({}, { ZHISHI_FORCE_SOFTWARE_GPU: "1" }).software, true);
  assert.equal(gpuGuard.decideGpuMode(softwareState, { ZHISHI_FORCE_GPU: "1" }).software, false);
  // 优先级：FORCE_SOFTWARE > FORCE_GPU
  assert.equal(
    gpuGuard.decideGpuMode(softwareState, { ZHISHI_FORCE_SOFTWARE_GPU: "1", ZHISHI_FORCE_GPU: "1" }).software,
    true,
  );
});

test("状态文件损坏 / 不存在时按首次启动处理，不抛错", () => {
  withTempUserData((dir) => {
    fs.writeFileSync(path.join(dir, gpuGuard.GPU_STATE_FILE), "{not-json", "utf8");
    assert.deepEqual(gpuGuard.readGpuState(dir), {});
    assert.equal(gpuGuard.decideGpuMode(gpuGuard.readGpuState(dir), {}).software, false);
    assert.deepEqual(gpuGuard.readGpuState(path.join(dir, "not-exist-dir")), {});
  });
});
