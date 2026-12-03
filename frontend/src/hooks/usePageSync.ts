/**
 * 页面级同步：切到某个页面时，拉一次该页面相关的表。
 *
 * 为什么需要：push 是事件驱动的（数据变更 → 3 秒防抖 → 推），
 * 但 pull 之前只有「登录」和「手动点立即同步」会触发。
 * 结果就是：A 设备改了数据推上去了，B 设备切到对应页面却看不到
 * （B 从没主动拉过）。
 *
 * 这个 hook 把「切页面」也变成一次同步事件：
 *   - 挂载时拉一次
 *   - 30 秒内重复挂载不重复拉（避免来回切页面打爆接口）
 *   - 未登录 zhixu 时静默跳过（离线优先）
 *   - 拉完触发一次 window 事件，让页面自己刷新数据
 */
import { useEffect, useRef } from "react"

import { authApi } from "@/lib/api"

/** 同一组表 30 秒内只拉一次 */
const THROTTLE_MS = 30_000

const lastPullAt = new Map<string, number>()

/** 页面拉完数据后广播，页面监听 `zhishi:synced` 事件刷新列表 */
export const PAGE_SYNC_EVENT = "zhishi:synced"

export function usePageSync(tables: string[]) {
  const key = tables.slice().sort().join(",")
  const inFlight = useRef(false)

  useEffect(() => {
    if (inFlight.current) return
    const last = lastPullAt.get(key) ?? 0
    if (Date.now() - last < THROTTLE_MS) return

    let cancelled = false
    inFlight.current = true

    authApi
      .zhixuPull(tables)
      .then((res) => {
        if (cancelled) return
        lastPullAt.set(key, Date.now())
        const pulled = res?.pulled ?? 0
        // 只有真的拉到新数据才通知页面刷新，避免无谓重渲染
        if (pulled > 0) {
          window.dispatchEvent(
            new CustomEvent(PAGE_SYNC_EVENT, { detail: { tables, pulled, result: res } }),
          )
        }
      })
      .catch(() => {
        // 未登录 zhixu / 服务器不可达：静默跳过，不影响本地功能
      })
      .finally(() => {
        inFlight.current = false
      })

    return () => {
      cancelled = true
    }
    // tables 用排序后的 key 做依赖，避免调用方每次传新数组导致重复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
}

/** 页面监听同步完成事件 */
export function onPageSynced(handler: (detail: { tables: string[]; pulled: number }) => void) {
  const listener = (e: Event) => {
    const detail = (e as CustomEvent).detail as { tables: string[]; pulled: number }
    handler(detail)
  }
  window.addEventListener(PAGE_SYNC_EVENT, listener)
  return () => window.removeEventListener(PAGE_SYNC_EVENT, listener)
}
