import { useEffect } from "react"
import { authApi } from "@/lib/api"
import { sendActivityHeartbeat } from "@/lib/pointsCenter"

const INTERVAL_MS = 60_000
const INTERACTION_WINDOW_MS = 5 * 60_000

function newSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * 云端活跃心跳（「做任务领积分」的 active_15m / 30m / 60m 依赖它）。
 *
 * 口径与 Web 端一致（zhishi-web `AuthContext`）：
 * - 仅云端账号已登录时上报；本地账号 / 未连云端不上报；
 * - 页面可见时每 60s 一次；可见性切换 / 断网恢复时补报，只建基线不把隐藏间隔算在线；
 * - `interacted` = 最近 5 分钟内有真实交互；失败静默（基线标脏，下一轮重报）。
 *
 * 这里只负责上报，**不展示**任何时长 / 积分；数值以云端为准。
 */
export function useCloudActivityHeartbeat(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let stop: (() => void) | null = null

    authApi
      .zhixuStatus()
      .then((status) => {
        if (disposed || !status?.logged_in) return
        stop = startHeartbeat()
      })
      .catch(() => {
        // 拿不到云端状态就不发：避免每 60s 撞 401
      })

    return () => {
      disposed = true
      stop?.()
    }
  }, [enabled])
}

function startHeartbeat(): () => void {
  const sessionId = newSessionId()
  let lastInteraction = 0
  let inFlight = false
  let pendingVisibility = false
  let needsBaseline = false
  let disposed = false

  const send = (discardInterval = false) => {
    if (disposed || inFlight || navigator.onLine === false) return
    inFlight = true
    void sendActivityHeartbeat({
      session_id: sessionId,
      visible: document.visibilityState === "visible",
      interacted:
        !discardInterval &&
        !needsBaseline &&
        lastInteraction > 0 &&
        Date.now() - lastInteraction < INTERACTION_WINDOW_MS,
    })
      .then(() => {
        needsBaseline = false
      })
      .catch(() => {
        needsBaseline = true
      })
      .finally(() => {
        inFlight = false
        if (pendingVisibility && !disposed) {
          pendingVisibility = false
          send(true)
        }
      })
  }

  const markInteraction = (event: Event) => {
    if (event.isTrusted && document.visibilityState === "visible") lastInteraction = Date.now()
  }
  const onVisibilityChange = () => {
    if (inFlight) pendingVisibility = true
    else send()
  }
  const onOffline = () => {
    needsBaseline = true
    lastInteraction = 0
  }
  const onOnline = () => {
    if (inFlight) pendingVisibility = true
    else send(true)
  }

  const interactionEvents = ["pointerdown", "pointermove", "keydown", "scroll", "wheel"] as const
  interactionEvents.forEach((event) => window.addEventListener(event, markInteraction, { passive: true }))
  document.addEventListener("visibilitychange", onVisibilityChange)
  window.addEventListener("offline", onOffline)
  window.addEventListener("online", onOnline)
  send()
  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible") send()
  }, INTERVAL_MS)

  return () => {
    disposed = true
    window.clearInterval(timer)
    interactionEvents.forEach((event) => window.removeEventListener(event, markInteraction))
    document.removeEventListener("visibilitychange", onVisibilityChange)
    window.removeEventListener("offline", onOffline)
    window.removeEventListener("online", onOnline)
  }
}
