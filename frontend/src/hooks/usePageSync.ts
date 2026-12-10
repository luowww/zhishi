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
 *   - **没登录 zhixu 时根本不发请求**（见 `zhixuLoggedIn`）
 *   - 拉完触发一次 window 事件，让页面自己刷新数据
 */
import { useEffect, useRef } from "react"

import { authApi } from "@/lib/api"
import { isSyncSuspended, reportSyncFailure, reportSyncSuccess } from "@/lib/syncFailure"

/** 同一组表 30 秒内只拉一次 */
const THROTTLE_MS = 30_000

const lastPullAt = new Map<string, number>()

/**
 * 云端登录态缓存（30 秒）。
 *
 * 数据共享必须登录云端，所以没登录时 pull 一定拿不到东西 —— 与其发一次
 * 请求再静默 catch（控制台/平板 logcat 里留一条 400/401），不如先问一次状态。
 * 缓存 30 秒，和 pull 的节流窗口对齐，避免每次切页多打一个请求。
 */
let loggedInCache: { at: number; value: boolean } | null = null

async function zhixuLoggedIn(): Promise<boolean> {
  const now = Date.now()
  if (loggedInCache && now - loggedInCache.at < THROTTLE_MS) return loggedInCache.value
  try {
    const st = await authApi.zhixuStatus()
    const value = Boolean((st as { logged_in?: boolean })?.logged_in)
    loggedInCache = { at: now, value }
    return value
  } catch {
    // 状态都读不到（服务器不可达）：别发 pull，等下次
    return false
  }
}

/** 登录/登出后清掉缓存，让下一次切页立刻反映新状态 */
export function invalidateZhixuLoginCache() {
  loggedInCache = null
}

/** 页面拉完数据后广播，页面监听 `zhishi:synced` 事件刷新列表 */
export const PAGE_SYNC_EVENT = "zhishi:synced"

export function usePageSync(tables: string[]) {
  const key = tables.slice().sort().join(",")
  const inFlight = useRef(false)

  useEffect(() => {
    if (inFlight.current) return
    // 云端端点已被判定不存在（404）：别再发，整场会话都别发
    // —— 否则每次切页面都留一条 502，用户还什么提示都看不到
    if (isSyncSuspended()) return
    const last = lastPullAt.get(key) ?? 0
    if (Date.now() - last < THROTTLE_MS) return

    let cancelled = false
    inFlight.current = true

    zhixuLoggedIn()
      .then((loggedIn) => {
        if (cancelled || !loggedIn) return null
        return authApi.zhixuPull(tables).then((res) => {
          if (cancelled) return
          lastPullAt.set(key, Date.now())
          const pulled = res?.pulled ?? 0
          // 拉到东西 = 链路通了；顺手清掉之前的「同步异常」红点
          reportSyncSuccess()
          // 只有真的拉到新数据才通知页面刷新，避免无谓重渲染
          if (pulled > 0) {
            window.dispatchEvent(
              new CustomEvent(PAGE_SYNC_EVENT, { detail: { tables, pulled, result: res } }),
            )
          }
        })
      })
      .catch((err) => {
        // 未登录 zhixu 是正常状态（后端返回 200 + reason），不会走到这里；
        // 走到这里的是真失败，必须让用户看见，不能静默吞掉。
        lastPullAt.set(key, Date.now())
        reportSyncFailure(err)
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
