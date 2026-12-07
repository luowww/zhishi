import type { PluginLifecycleResult, PluginUninstallResult } from "@/lib/api"

/**
 * F10：把生命周期钩子报告翻译成用户能看懂的一句提示。
 *
 * 后端的 `lifecycle` 是"如实回执"——`skipped`（插件未加载、钩子没执行）和
 * `failed/timed_out/budget_exhausted` 都不能被前端当成成功吞掉（F10-13）。
 */
export function lifecycleHint(lifecycle?: PluginLifecycleResult): string {
  if (!lifecycle) return ""
  if (lifecycle.skipped) return "；生命周期钩子未执行（插件未加载）"
  if (lifecycle.failed || lifecycle.timed_out || lifecycle.budget_exhausted) {
    return "；生命周期钩子执行失败（详见插件日志）"
  }
  return ""
}

/** 卸载回执 → toast：云端数据待重试删除 / 钩子失败都要用 warning 而不是 success。 */
export function uninstallToast(res: PluginUninstallResult): {
  kind: "success" | "warning"
  message: string
} {
  const cloud = res.data_cleanup?.cloud
  const base = cloud === "deleted" ? "已卸载" : "已卸载；云端数据待重试删除"
  const hint = lifecycleHint(res.lifecycle)
  return {
    kind: cloud !== "deleted" || hint ? "warning" : "success",
    message: base + hint,
  }
}
