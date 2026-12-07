import { describe, expect, it } from "vitest"

import type { PluginLifecycleResult, PluginUninstallResult } from "@/lib/api"
import { lifecycleHint, uninstallToast } from "@/lib/pluginLifecycle"

function lifecycle(patch: Partial<PluginLifecycleResult>): PluginLifecycleResult {
  return { event: "install", ok: true, ran: 1, ...patch }
}

function uninstallResult(patch: Partial<PluginUninstallResult> = {}): PluginUninstallResult {
  const base: PluginUninstallResult = {
    ok: true,
    uninstall: {
      plugin_id: "demo",
      removed_code: true,
      data_kept: false,
      message: "已卸载 demo",
    },
    data_cleanup: { cloud: "deleted", message: "数据均已删除" },
    errors: [],
  }
  return Object.assign(base, patch)
}

describe("pluginLifecycle（F10-13 回执展示）", () => {
  it("成功的钩子报告不额外提示", () => {
    expect(lifecycleHint(lifecycle({ ok: true }))).toBe("")
    expect(lifecycleHint(undefined)).toBe("")
  })

  it("插件未加载（钩子未执行）不能被当成成功", () => {
    const hint = lifecycleHint(lifecycle({ ok: false, skipped: true }))
    expect(hint).toContain("钩子未执行")
  })

  it("钩子失败/超时/预算耗尽都要提示", () => {
    expect(lifecycleHint(lifecycle({ ok: false, failed: 1 }))).toContain("执行失败")
    expect(lifecycleHint(lifecycle({ ok: false, timed_out: 1 }))).toContain("执行失败")
    expect(lifecycleHint(lifecycle({ ok: false, budget_exhausted: true }))).toContain(
      "执行失败",
    )
  })

  it("云端数据待重试删除时用 warning 文案，不谎报成功", () => {
    const result = uninstallToast(
      uninstallResult({ data_cleanup: { cloud: "pending", message: "云端删除待重试" } }),
    )
    expect(result.kind).toBe("warning")
    expect(result.message).toContain("待重试")
  })

  it("卸载钩子失败时用 warning 并把原因说出来", () => {
    const result = uninstallToast(
      uninstallResult({ lifecycle: lifecycle({ event: "uninstall", ok: false, failed: 1 }) }),
    )
    expect(result.kind).toBe("warning")
    expect(result.message).toContain("钩子执行失败")
  })

  it("清理完成且钩子成功才用 success", () => {
    const result = uninstallToast(uninstallResult())
    expect(result.kind).toBe("success")
    expect(result.message).toBe("已卸载")
  })
})
