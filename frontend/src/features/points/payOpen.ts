/**
 * 打开支付宝收银台：按运行容器选择最安全的方式。
 *
 * - Electron 桌面端：只交给系统默认浏览器（优先 preload 暴露的 openExternal；旧版桌面端
 *   由主进程 setWindowOpenHandler 接管 window.open）。这里不能因为 window.open 返回 null
 *   就跳转当前页：主进程 deny 新窗口时 window.open 必然为 null，但系统浏览器已经打开了
 *   支付宝，再跳当前页会导致客户端和浏览器同时跳到支付宝（双开）。
 * - Capacitor 原生端（Android）：用 _system 交给系统浏览器，不在 WebView 内覆盖客户端页面。
 * - 普通网页端：window.open 新标签页；被拦截时返回 blocked，由页面展示手动链接，
 *   不自动把当前页跳走。
 */
export type PayOpenChannel = "system-browser" | "new-tab" | "blocked"

type ZhishiDesktopBridge = {
  isElectron?: boolean
  openExternal?: (url: string) => Promise<unknown> | unknown
}

type CapacitorGlobal = {
  isNativePlatform?: () => boolean
  isNative?: boolean
}

function desktopBridge(): ZhishiDesktopBridge | undefined {
  if (typeof window === "undefined") return undefined
  return (window as unknown as { zhishi?: ZhishiDesktopBridge }).zhishi
}

function nativeContainer(): boolean {
  if (typeof window === "undefined") return false
  const capacitor = (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor
  if (!capacitor) return false
  if (typeof capacitor.isNativePlatform === "function") return capacitor.isNativePlatform()
  return Boolean(capacitor.isNative)
}

export async function openPayUrl(url: string): Promise<PayOpenChannel> {
  if (typeof window === "undefined") return "blocked"

  const bridge = desktopBridge()
  if (bridge?.isElectron) {
    if (typeof bridge.openExternal === "function") {
      try {
        const result = await bridge.openExternal(url)
        if (result !== false) return "system-browser"
      } catch {
        // 预加载桥接失败时退回主进程对新窗口的接管，仍然只打开系统浏览器
      }
    }
    try {
      window.open(url, "_blank")
      return "system-browser"
    } catch {
      return "blocked"
    }
  }

  if (nativeContainer()) {
    // Capacitor 用 _system 打开系统浏览器；返回值在原生 WebView 中不可靠，忽略
    try {
      window.open(url, "_system")
      return "system-browser"
    } catch {
      return "blocked"
    }
  }

  let opened: Window | null = null
  try {
    opened = window.open(url, "_blank")
  } catch {
    opened = null
  }
  if (!opened) return "blocked"
  try {
    opened.opener = null
  } catch {
    // 跨域窗口可能禁止改写 opener；不能因此误判为被拦截
  }
  return "new-tab"
}
