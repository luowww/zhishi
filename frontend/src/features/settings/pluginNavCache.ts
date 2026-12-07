/**
 * 插件页面导航的模块级缓存（stale-while-revalidate）。
 *
 * Sidebar 是「每个页面各自渲染 AppShell」的子树，正常切页就会卸载再挂载。
 * 若每次挂载都从空状态重新请求，就会出现「插件页面分组先消失再出现」的闪烁，
 * 且每切一页多打一次 `GET /api/v1/system/plugins`。这里缓存最后一次成功结果：
 *
 * - 新 Sidebar 实例首帧直接读缓存（有插件页面的用户切页不再闪）；
 * - 挂载后仍后台刷新一次拿最新状态（订阅 `zhishi:plugins-changed` 或 window focus）；
 * - 同一时刻只允许一个在途请求，并发挂载共享同一个 Promise；
 * - 刷新失败保留旧缓存（文档里「失败保留上一次成功条目」的承诺跨挂载成立）。
 *
 * 没有引入全局状态库：两个模块变量 + 一个在途 Promise。放在单独文件是为了让
 * Sidebar.tsx 只导出组件（react-refresh 规则），也方便单测直接重置缓存。
 */

import { isServerConfigured, systemApi } from "@/lib/api"

import { buildPluginNavEntries, type PluginNavResult } from "./pluginNav"

let cached: PluginNavResult | null = null
let inFlight: Promise<PluginNavResult | null> | null = null

/** 读缓存（首次挂载为 null；调用方自行决定空态）。 */
export function getCachedPluginNav(): PluginNavResult | null {
  return cached
}

/**
 * 拉一次插件状态并刷新缓存；失败返回 null（调用方保留现有条目）。
 * 并发调用返回同一个在途 Promise，不会重复打接口。
 */
export function refreshPluginNav(): Promise<PluginNavResult | null> {
  if (!isServerConfigured()) return Promise.resolve(null)
  if (inFlight) return inFlight
  inFlight = (async () => {
    try {
      const result = buildPluginNavEntries(await systemApi.getPlugins())
      cached = result
      return result
    } catch {
      // 插件状态暂时拿不到：保留上一次成功的缓存，不打扰用户
      return null
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}

/** 仅测试用：清空模块缓存/在途请求，避免用例之间互相污染。 */
export function resetPluginNavCacheForTests(): void {
  cached = null
  inFlight = null
}
