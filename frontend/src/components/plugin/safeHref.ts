/**
 * 插件数据里的链接分类：插件是外部输入，页面渲染器 / 扩展槽共用同一套白名单。
 *
 * - ``internal``：站内绝对路径（``/quiz``），交给 react-router
 * - ``external``：``http://`` / ``https://``，新窗口打开
 * - ``unsafe``：其它一律不渲染成可点击链接（调用方降级为纯文本或跳过）
 *
 * 反斜杠必须提前拦：WHATWG URL 会把 ``/\\evil.com`` 解析成 ``https://evil.com/``，
 * 看起来是站内路径、实际跨域（P2-3）。
 */
export type SafeLinkKind = "internal" | "external" | "unsafe"

function baseOrigin(): string {
  try {
    return window.location.origin
  } catch {
    return ""
  }
}

export function safeLinkKind(href: unknown): SafeLinkKind {
  if (typeof href !== "string") return "unsafe"
  const value = href.trim()
  if (!value) return "unsafe"
  if (value.includes("\\")) return "unsafe"
  if (value.startsWith("//")) return "unsafe"

  if (value.startsWith("/")) {
    const origin = baseOrigin()
    if (!origin) return "internal"
    try {
      const url = new URL(value, origin)
      return url.origin === origin ? "internal" : "unsafe"
    } catch {
      return "unsafe"
    }
  }

  try {
    const url = new URL(value)
    if (url.protocol === "http:" || url.protocol === "https:") return "external"
  } catch {
    /* 不是合法绝对 URL */
  }
  return "unsafe"
}
