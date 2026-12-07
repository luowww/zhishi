import { useCallback, useEffect, useRef, useState } from "react"
import { Loader2 } from "lucide-react"

import { getApiBase, pluginUiApi, type PluginC6IndexEntry } from "@/lib/api"
import { Button } from "@/components/ui/button"

/**
 * C6 自定义界面宿主：``<iframe sandbox="allow-scripts" src=...>`` + postMessage 握手。
 *
 * 安全边界（与后端 ``plugins/c6.py`` / ``docs/plugin-c6-sdk.md`` 对齐）：
 *
 * - iframe 只开 ``allow-scripts``，**不加** ``allow-same-origin``：插件文档是
 *   opaque origin，拿不到宿主的 cookie/localStorage/DOM，也不能用 fetch 带会话；
 * - iframe 的 src 由宿主调 ``POST /api/v1/plugins-ui/c6/{plugin_id}/index`` 换来的
 *   短期静态 token（在 URL 路径段里，只读、绑定插件、≤300s）。**不是用户 token**：
 *   宿主不会把用户身份/cookie 传给 iframe，v1 也不提供任何宿主 API；
 * - 子资源能继承路径段里的 token（相对地址），所以 bundle 写 ``./app.js`` 即可；
 * - postMessage 严格校验：只认 ``event.source === iframe.contentWindow``，只认
 *   ``c6.ready`` / ``c6.resize`` / ``c6.toast`` 三种消息，高度夹到
 *   ``[120, 2000]``，toast 文案剥离控制符并截断；未知消息/其它窗口消息直接忽略；
 * - 宿主 → iframe 只发 ``c6.init``（apiVersion / theme / context），不带用户 token /
 *   cookie；targetOrigin 只能是 ``"*"``（opaque origin 的 origin 是 "null"，
 *   只能靠 source 校验 —— 与设计文档一致）；
 * - 卸载时移除 message 监听并清掉 ready 超时定时器；5s 收不到 ``c6.ready`` 显示
 *   「加载失败 + 重试」，不白屏。
 */

/** iframe 初始高度 / 下限 / 上限（后端 ``c6.MAX_HEIGHT`` 一致）。 */
export const C6_DEFAULT_HEIGHT = 480
export const C6_MIN_HEIGHT = 120
export const C6_MAX_HEIGHT = 2000
/** 握手超时：超过这个时间没收到 c6.ready 就显示失败 + 重试。 */
export const C6_READY_TIMEOUT_MS = 5000

const C6_URL_PREFIX = "/api/v1/plugins-ui/c6/"
const PLUGIN_ID_RE = /^[a-z0-9_-]{1,64}$/
const PAGE_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/
const MAX_TOAST_CHARS = 200
const MAX_ERROR_CHARS = 200
const MAX_FRAME_HEIGHT_VALUE = C6_MAX_HEIGHT

type FrameStatus = "loading" | "ready" | "error"

export type C6FrameProps = {
  pluginId: string
  pageName: string
  /** 页面声明的标题（iframe 的可访问名称 & 加载态文案） */
  title?: string
  /** 页面声明的初始高度（仍会夹到 [120, 2000]） */
  height?: number
  /** 宿主当前主题；不传时按 <html class="dark"> / prefers-color-scheme 推断 */
  themeMode?: "light" | "dark"
  /** 自定义 toast 展示；不传时组件自己渲染一行内联提示 */
  onToast?: (message: string) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 剥离控制符/双向字符/零宽字符（iframe 发来的是外部输入，渲染前净化）。 */
function sanitizeText(text: string): string {
  return text
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/[\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/g, "")
    .replace(/[\uD800-\uDFFF]/g, "")
    .trim()
}

function safeMessage(value: unknown): string {
  if (typeof value !== "string") return ""
  const clean = sanitizeText(value)
  return clean.length > MAX_TOAST_CHARS ? clean.slice(0, MAX_TOAST_CHARS) : clean
}

function safeErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  const clean = sanitizeText(raw)
  return clean.length > MAX_ERROR_CHARS ? clean.slice(0, MAX_ERROR_CHARS) : clean
}

/** 高度：只接受有限正数，四舍五入并夹到 [MIN, MAX]；脏数据返回 null（忽略）。 */
export function clampFrameHeight(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null
  return Math.min(
    MAX_FRAME_HEIGHT_VALUE,
    Math.max(C6_MIN_HEIGHT, Math.round(value)),
  )
}

function initialHeight(declared: unknown): number {
  return clampFrameHeight(declared) ?? C6_DEFAULT_HEIGHT
}

function detectThemeMode(): "light" | "dark" {
  try {
    if (document.documentElement.classList.contains("dark")) return "dark"
    if (typeof window.matchMedia === "function") {
      if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark"
    }
  } catch {
    /* 取不到就按浅色 */
  }
  return "light"
}

/** 校验 c6.index 的返回：地址必须落在 C6 端点下、插件/页面对得上，否则拒绝渲染。 */
function validateEntry(raw: unknown, pluginId: string, pageName: string): PluginC6IndexEntry {
  if (!isRecord(raw)) throw new Error("插件界面入口不合法")
  const url = raw.url
  const token = raw.token
  if (raw.plugin_id !== pluginId || raw.page !== pageName) {
    throw new Error("插件界面入口与页面不匹配")
  }
  if (typeof url !== "string" || !url.startsWith(C6_URL_PREFIX)) {
    throw new Error("插件界面地址不合法")
  }
  if (typeof token !== "string" || !token || token.length > 1024) {
    throw new Error("插件界面 token 不合法")
  }
  const height = raw.height
  if (typeof height !== "number" || !Number.isFinite(height)) {
    throw new Error("插件界面高度不合法")
  }
  return {
    plugin_id: pluginId,
    page: pageName,
    bundle: typeof raw.bundle === "string" ? raw.bundle : "",
    title: typeof raw.title === "string" ? raw.title : "",
    height,
    url,
    token,
    expires_at: typeof raw.expires_at === "number" ? raw.expires_at : 0,
  }
}

export function C6Frame({
  pluginId,
  pageName,
  title,
  height,
  themeMode,
  onToast,
}: C6FrameProps) {
  const [status, setStatus] = useState<FrameStatus>("loading")
  const [error, setError] = useState("")
  const [toast, setToast] = useState("")
  const [src, setSrc] = useState("")
  const [frameHeight, setFrameHeight] = useState(() => initialHeight(height))
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const readyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadSeq = useRef(0)

  const validTarget = PLUGIN_ID_RE.test(pluginId) && PAGE_NAME_RE.test(pageName)

  const clearReadyTimer = useCallback(() => {
    if (readyTimerRef.current !== null) {
      clearTimeout(readyTimerRef.current)
      readyTimerRef.current = null
    }
  }, [])

  const armReadyTimer = useCallback(() => {
    clearReadyTimer()
    readyTimerRef.current = setTimeout(() => {
      readyTimerRef.current = null
      setStatus((prev) => (prev === "loading" ? "error" : prev))
      setError((prev) => prev || "插件界面加载超时，请重试")
    }, C6_READY_TIMEOUT_MS)
  }, [clearReadyTimer])

  const load = useCallback(async () => {
    if (!validTarget) return
    const seq = ++loadSeq.current
    clearReadyTimer()
    setStatus("loading")
    setError("")
    setToast("")
    setSrc("")
    try {
      const entry = validateEntry(
        await pluginUiApi.c6Index(pluginId, pageName),
        pluginId,
        pageName,
      )
      if (loadSeq.current !== seq) return
      setFrameHeight(initialHeight(entry.height ?? height))
      const base = getApiBase().replace(/\/+$/, "")
      setSrc(`${base}${entry.url}`)
      armReadyTimer()
    } catch (err) {
      if (loadSeq.current !== seq) return
      clearReadyTimer()
      setStatus("error")
      setError(safeErrorText(err) || "插件界面加载失败，请重试")
    }
  }, [armReadyTimer, clearReadyTimer, height, pageName, pluginId, validTarget])

  useEffect(() => {
    if (!validTarget) {
      setStatus("error")
      setError("插件界面参数不合法")
      return
    }
    void load()
  }, [load, validTarget])

  // 卸载/切页：清定时器 + 让在途请求的迟到结果作废
  useEffect(
    () => () => {
      loadSeq.current += 1
      clearReadyTimer()
    },
    [clearReadyTimer],
  )

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current
      // sandbox iframe 的 event.origin 是 "null"，只能靠 source 判断是不是自己的
      // iframe；来自其它窗口/其它 frame 的消息一律忽略。
      if (!frame || !event.source || event.source !== frame.contentWindow) return
      const data = event.data
      if (!isRecord(data) || typeof data.type !== "string") return
      switch (data.type) {
        case "c6.ready": {
          clearReadyTimer()
          setStatus("ready")
          setError("")
          const next = clampFrameHeight(data.height)
          if (next !== null) setFrameHeight(next)
          break
        }
        case "c6.resize": {
          const next = clampFrameHeight(data.height)
          if (next !== null) setFrameHeight(next)
          break
        }
        case "c6.toast": {
          const message = safeMessage(data.message)
          if (!message) return
          if (onToast) onToast(message)
          else setToast(message)
          break
        }
        default:
          // 未知消息类型：忽略（协议外的扩展不能影响宿主）
          break
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [clearReadyTimer, onToast])

  const handleFrameLoad = () => {
    const frame = iframeRef.current
    const target = frame?.contentWindow
    if (!frame || !target) return
    armReadyTimer()
    // targetOrigin 只能是 "*"：sandbox 文档的 origin 是 "null"，这里靠上面的
    // event.source 校验来源。init 不含用户 token/cookie；v1 也没有宿主 API。
    target.postMessage(
      {
        type: "c6.init",
        apiVersion: "1",
        theme: { mode: themeMode ?? detectThemeMode() },
        context: { pluginId, page: pageName },
      },
      "*",
    )
  }

  const label = title || "插件界面"
  return (
    <section className="space-y-2" data-testid="c6-frame">
      <div
        className="relative overflow-hidden rounded-xl border border-line-soft bg-paper"
        style={{ height: frameHeight }}
      >
        {src ? (
          <iframe
            ref={iframeRef}
            title={label}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            src={src}
            onLoad={handleFrameLoad}
            className="h-full w-full border-0 bg-transparent"
          />
        ) : null}
        {status === "loading" ? (
          <div
            className="absolute inset-0 flex items-center justify-center gap-2 bg-paper text-body text-ink-soft"
            role="status"
          >
            <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
            插件界面加载中…
          </div>
        ) : null}
        {status === "error" ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-paper px-4 text-center">
            <p className="text-body text-ink-soft">{error || "插件界面加载失败"}</p>
            <Button variant="secondary" size="sm" onClick={() => void load()}>
              重试
            </Button>
          </div>
        ) : null}
      </div>
      {toast ? (
        <p
          role="status"
          className="rounded-lg border border-line-soft bg-surface-soft px-3 py-2 text-caption text-ink-soft"
        >
          {toast}
        </p>
      ) : null}
    </section>
  )
}
