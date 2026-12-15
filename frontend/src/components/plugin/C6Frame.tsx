import { useCallback, useEffect, useRef, useState } from "react"
import { Loader2 } from "lucide-react"

import { getApiBase, pluginUiApi, type PluginC6IndexEntry } from "@/lib/api"
import { Button } from "@/components/ui/button"

/**
 * C6 自定义界面宿主：``<iframe sandbox="allow-scripts" src=...>`` + postMessage 握手。
 *
 * 安全边界（与后端 ``plugins/c6.py`` / ``docs/plugins/plugin-c6-sdk.md`` 对齐）：
 *
 * - iframe 只开 ``allow-scripts``，**不加** ``allow-same-origin``：插件文档是
 *   opaque origin，拿不到宿主的 cookie/localStorage/DOM；
 * - iframe 的 src 里的 token 是**只读静态资源 token**（路径段，相对子资源继承）；
 * - 另一个**短期 RPC token**（绑定 plugin+page+sid+bundle+本地会话+账号，TTL 300s）
 *   只通过 **预期的首次 load** 的 ``c6.init`` 注入一次（带一次性 nonce），不写 URL、
 *   不写日志；init 之后 iframe 再发生 load（文档被导航走）视为劫持：不再注入 token、
 *   不再响应刷新、显示错误并销毁 iframe；
 * - ``c6.token``：SDK 在 401/403 时带**当前 nonce** 请求新 token，宿主校验 nonce →
 *   重新 index（复用服务端登记的 sid）→ 回 ``c6.token {token, nonce}`` 并轮换 nonce；
 *   错误 nonce/无 nonce 一律忽略，被导航进来的第三方页面拿不到 nonce，无法续期；
 * - postMessage 严格校验：只认 ``event.source === iframe.contentWindow``，只处理
 *   ``c6.ready`` / ``c6.resize`` / ``c6.toast`` / ``c6.openRoute`` / ``c6.token``；
 *   ``c6.openRoute`` 只允许 URL 归一化后落在同源 ``/plugins/`` 前缀的路径
 *   （拒绝 ``%2e%2e``/``%2f``/query/fragment 绕过）；
 * - 宿主 → iframe 只发 ``c6.init`` / ``c6.token``；targetOrigin 只能是 ``"*"``
 *   （opaque origin 的 origin 是 "null"，只能靠 source 校验；**postMessage 不是保密
 *   通道**，token 按"插件文档内脚本可能拿到"建模）；
 * - 卸载时移除 message 监听并清掉定时器/在途刷新；5s 收不到 ``c6.ready``
 *   显示「加载失败 + 重试」，不白屏。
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
/** RPC token 上限（与后端 ``MAX_TOKEN_LENGTH`` 一致）。 */
const MAX_RPC_TOKEN_CHARS = 1024
/** 一次性握手 nonce 上限（宿主生成、只在 c6.init/c6.token 里出现）。 */
const MAX_NONCE_CHARS = 128
/** RPC 会话 id（后端 ``_SID_RE`` 一致）。 */
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/
/** 应用内插件页路径上限（``/plugins/`` 前缀由 safePluginRoute 再校验）。 */
const MAX_OPEN_ROUTE_CHARS = 300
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
  /** ``c6.openRoute`` 的宿主实现（通常用 react-router 的 navigate）；不传则整页跳转 */
  onOpenRoute?: (path: string) => void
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

/** 一次性握手 nonce：宿主生成，只发给预期的首次 load；刷新 token 时校验并轮换。 */
function newNonce(): string {
  try {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
  } catch {
    return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
  }
}

function safeNonce(value: unknown): string {
  if (typeof value !== "string") return ""
  const clean = sanitizeText(value)
  if (!clean || clean.length > MAX_NONCE_CHARS) return ""
  return clean
}

/** ``c6.openRoute`` 的路径：URL 归一化后只允许应用内 ``/plugins/`` 前缀。
 *
 * 直接用字面 ``..`` / ``%2e`` 校验会被 WHATWG URL 解析器绕过（``%2e%2e`` 会被
 * 归一化成 ``..`` 并消掉路径段）；这里先用 URL 解析、要求同源且无 query/hash，
 * 再对**归一化后的 pathname** 校验前缀并拒绝残留编码点段/斜杠。
 */
export function safePluginRoute(value: unknown, baseOrigin?: string): string {
  if (typeof value !== "string") return ""
  const clean = sanitizeText(value)
  if (!clean || clean.length > MAX_OPEN_ROUTE_CHARS) return ""
  if (clean.includes("\\")) return ""
  const base =
    baseOrigin ??
    (typeof window !== "undefined" && window.location
      ? `${window.location.protocol}//${window.location.host}`
      : "http://localhost")
  let url: URL
  try {
    url = new URL(clean, base)
  } catch {
    return ""
  }
  if (url.origin !== base) return ""
  if (url.search || url.hash) return ""
  const pathname = url.pathname
  if (!pathname.startsWith("/plugins/")) return ""
  if (pathname.includes("..")) return ""
  if (/%2e|%2f|%5c/i.test(pathname)) return ""
  return pathname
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

/**
 * 校验 c6.index 的返回：地址必须落在 C6 端点下、插件/页面对得上，否则拒绝渲染。
 *
 * 同时校验两个 token：``token``（静态资源，进 iframe URL）与 ``rpc_token``
 * （只经 postMessage 注入 SDK）。``rpc_token`` 缺失说明后端不是 C6 SDK v2，
 * 直接报错而不是把空 token 注入（避免 SDK 静默失效）。
 */
function validateEntry(raw: unknown, pluginId: string, pageName: string): PluginC6IndexEntry {
  if (!isRecord(raw)) throw new Error("插件界面入口不合法")
  const url = raw.url
  const token = raw.token
  const rpcToken = raw.rpc_token
  if (raw.plugin_id !== pluginId || raw.page !== pageName) {
    throw new Error("插件界面入口与页面不匹配")
  }
  if (typeof url !== "string" || !url.startsWith(C6_URL_PREFIX)) {
    throw new Error("插件界面地址不合法")
  }
  if (typeof token !== "string" || !token || token.length > 1024) {
    throw new Error("插件界面 token 不合法")
  }
  if (typeof rpcToken !== "string" || !rpcToken || rpcToken.length > MAX_RPC_TOKEN_CHARS) {
    throw new Error("插件界面调用令牌不合法")
  }
  const sid = typeof raw.sid === "string" ? raw.sid : ""
  if (!SID_RE.test(sid)) {
    throw new Error("插件界面会话 id 不合法")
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
    rpc_token: rpcToken,
    rpc_expires_at: typeof raw.rpc_expires_at === "number" ? raw.rpc_expires_at : 0,
    sid,
  }
}

export function C6Frame({
  pluginId,
  pageName,
  title,
  height,
  themeMode,
  onToast,
  onOpenRoute,
}: C6FrameProps) {
  const [status, setStatus] = useState<FrameStatus>("loading")
  const [error, setError] = useState("")
  const [toast, setToast] = useState("")
  const [src, setSrc] = useState("")
  const [frameHeight, setFrameHeight] = useState(() => initialHeight(height))
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const readyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadSeq = useRef(0)
  /** 当前入口（静态 token 在 URL 里；rpc_token 只经 postMessage 注入） */
  const entryRef = useRef<PluginC6IndexEntry | null>(null)
  /** 页面视图会话 id：刷新 RPC token 时复用，保持「插件+sid」限流桶一致 */
  const sidRef = useRef("")
  /** 合并并发的 c6.token 刷新请求 */
  const refreshPromiseRef = useRef<Promise<void> | null>(null)
  /** 当前这次 load 的一次性握手 nonce（只发给预期的首次文档） */
  const nonceRef = useRef("")
  /** 是否已把 c6.init（含 RPC token）发给当前 iframe 的预期文档 */
  const initSentRef = useRef(false)
  /** 是否检测到非预期导航（被劫持的 iframe：不再注入 token、不再响应刷新） */
  const hijackedRef = useRef(false)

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
    entryRef.current = null
    // 每次（重新）加载都是一次新的握手：新 nonce、等首次 load 再注入 token
    nonceRef.current = newNonce()
    initSentRef.current = false
    hijackedRef.current = false
    try {
      const raw = sidRef.current
        ? await pluginUiApi.c6Index(pluginId, pageName, sidRef.current)
        : await pluginUiApi.c6Index(pluginId, pageName)
      const entry = validateEntry(raw, pluginId, pageName)
      if (loadSeq.current !== seq) return
      entryRef.current = entry
      sidRef.current = entry.sid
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
      entryRef.current = null
      refreshPromiseRef.current = null
      initSentRef.current = false
      hijackedRef.current = false
      nonceRef.current = ""
    },
    [clearReadyTimer],
  )

  /**
   * SDK 请求刷新 RPC token：重新 index（复用 sid）→ 回 ``c6.token {token, nonce}``。
   *
   * 只有在确认是**预期文档**（已注入 init）且请求带回**当前一次性 nonce** 时才调用；
   * 每次刷新宿主先生成并轮换 nonce，被导航进来的第三方页面没有 nonce，无法续期。
   * 这是宿主会话鉴权接口，必须由宿主发起；iframe 只能请求、拿不到会话 Cookie。
   * 并发请求合并为一个；失败回 ``c6.token {error, nonce}``，SDK 会给出可读错误。
   */
  const handleTokenRequest = useCallback((nextNonce: string) => {
    const frame = iframeRef.current
    const target = frame?.contentWindow
    if (!target || refreshPromiseRef.current) return
    const seq = loadSeq.current
    const refresh = async () => {
      const raw = sidRef.current
        ? await pluginUiApi.c6Index(pluginId, pageName, sidRef.current)
        : await pluginUiApi.c6Index(pluginId, pageName)
      const entry = validateEntry(raw, pluginId, pageName)
      if (loadSeq.current !== seq) return
      entryRef.current = entry
      sidRef.current = entry.sid
      target.postMessage(
        { type: "c6.token", token: entry.rpc_token, nonce: nextNonce },
        "*",
      )
    }
    const promise = refresh().catch((err) => {
      if (loadSeq.current !== seq) return
      try {
        target.postMessage(
          {
            type: "c6.token",
            error: safeErrorText(err) || "刷新 C6 调用令牌失败",
            nonce: nextNonce,
          },
          "*",
        )
      } catch {
        /* iframe 已不可用 */
      }
    })
    refreshPromiseRef.current = promise
    void promise.finally(() => {
      if (refreshPromiseRef.current === promise) refreshPromiseRef.current = null
    })
  }, [pageName, pluginId])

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
        case "c6.openRoute": {
          const path = safePluginRoute(data.path)
          if (!path) return
          if (onOpenRoute) {
            onOpenRoute(path)
          } else {
            try {
              window.location.assign(path)
            } catch {
              /* jsdom/受限环境：忽略 */
            }
          }
          break
        }
        case "c6.token": {
          // 只有预期的首次文档（已注入 init）且带回**当前一次性 nonce** 才续期；
          // 被导航进来的文档没有 nonce，直接忽略（P1-1）。
          if (!initSentRef.current || hijackedRef.current) return
          const nonce = safeNonce(data.nonce)
          if (!nonce || nonce !== nonceRef.current) return
          const rotated = newNonce()
          nonceRef.current = rotated
          handleTokenRequest(rotated)
          break
        }
        default:
          // 未知消息类型：忽略（协议外的扩展不能影响宿主）
          break
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [clearReadyTimer, handleTokenRequest, onOpenRoute, onToast])

  const handleFrameLoad = () => {
    const frame = iframeRef.current
    const target = frame?.contentWindow
    if (!frame || !target) return
    // P1-1：RPC token 只注入给**宿主预期的那一次 load**。init 之后 iframe 又发生
    // load，说明文档被导航走了（插件外链/被篡改的 bundle）：视为劫持——不再注入
    // token、不再响应刷新，显示错误并销毁 iframe（重试会重新 index 换新 token）。
    if (initSentRef.current || hijackedRef.current) {
      hijackedRef.current = true
      loadSeq.current += 1
      clearReadyTimer()
      entryRef.current = null
      setStatus("error")
      setError("插件界面发生了非预期跳转，已阻止重新注入调用令牌，请重试")
      setSrc("")
      return
    }
    const entry = entryRef.current
    if (!entry || !nonceRef.current) return
    initSentRef.current = true
    armReadyTimer()
    // targetOrigin 只能是 "*"：sandbox 文档的 origin 是 "null"，这里靠上面的
    // event.source 校验来源。RPC token 只在这条 postMessage 里出现（不写 URL）。
    target.postMessage(
      {
        type: "c6.init",
        apiVersion: "1",
        token: entry.rpc_token,
        nonce: nonceRef.current,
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
