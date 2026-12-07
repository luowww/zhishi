import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { getApiBase, request } from "@/lib/api"
import { cn } from "@/lib/utils"
import { EnglishText } from "@/components/blocks/EnglishText"
import { Player } from "@/components/player/Player"
import { normalizeCues } from "@/components/player/types"

import { PluginForm, type PluginFormDefinition, type PluginFormSubmitter } from "./PluginForm"
import { safeLinkKind } from "./safeHref"

/** 页面宿主注入的表单提交函数类型（转发自 PluginForm，方便宿主只依赖渲染器模块）。 */
export type { PluginFormSubmitter }

/**
 * C2 声明式页面的通用渲染器。
 *
 * 插件用 ``api.page(name, layout)`` 给一棵**组件树**（后端严格校验过），这里按
 * 白名单逐个画出来：heading / text / card / list / button / link / grid / divider
 * + stat（动态统计卡）+ host（嵌宿主组件，如 Tina 对话）+ split（左右两栏）
 * + form（表单，字段 + POST 提交）。
 * 插件没有机会注入 JS 或样式，所以视觉与原生一致、也没有 XSS 面。
 *
 * 数据是外部输入：前端仍然按「可能是脏数据」处理——不认识的组件类型、
 * 缺字段、层级过深一律跳过（整页不白屏）。
 *
 * 动态数据（list 带 source / stat）由页面宿主通过 ``loadSource`` 注入真实取数；
 * 渲染器自己拼不了 URL，也只有在拿到成功数据后才按字段路径渲染（字段截断、
 * 最多 100 条、非对象/数组不崩）。没注入时显示「当前环境不支持动态数据」。
 *
 * 表单（form）同理：页面宿主注入 ``submitForm`` 负责同源 JSON POST / 超时 /
 * 体积上限 / 卸载 abort；渲染器只把表单值 + 页面声明的相对 route 交给它。
 * 没注入时表单只读并提示「当前环境不支持提交」。
 *
 * 宿主组件（host）由页面宿主（``PluginPage``）通过 ``renderHost`` / ``onHostAction``
 * 注入真实实现；渲染器本身不 import 聊天栈，保持可测试、可复用。
 */

/** 按钮动作 A：调插件自己注册的接口（后端只允许本插件前缀的 path）。 */
export type PluginRouteAction = {
  type: "route"
  path: string
  method?: "GET" | "POST"
}

/** 按钮动作 B：调用宿主组件（如让插件页面里的 Tina 发一条带上下文的消息）。 */
export type PluginHostAction = {
  type: "host"
  component: string
  method: string
  args: {
    text: string
    context?: Record<string, string | number | boolean>
  }
}

export type PluginAction = PluginRouteAction | PluginHostAction

/** C2 动态数据源：list / stat 从插件自己的只读接口拉数据（后端严格校验过）。 */
export type PluginDataSource = {
  route: string
  method?: string
  /** list：记录数组在响应 JSON 里的字段路径（a.b.c） */
  items_path?: string
  /** list：总条数字段路径（用于「共 N 条，已显示前 M 条」提示） */
  total_path?: string
  /** GET query 参数（≤5 个，key/value 只允许字母数字 _-.） */
  params?: Record<string, string>
}

/** 动态列表记录 → 展示位的字段映射（值是记录里的字段名，如 word / meaning）。 */
export type PluginListItemMapping = {
  title?: string
  subtitle?: string
  badge?: string
  /** true：title 是英文单词，悬停查词、点击发音（生词本词表用） */
  dict?: boolean
}

/** 动态数据加载选项：参数 + 取消信号（组件卸载/切页时 abort 在途请求）。 */
export type PluginSourceLoadOptions = {
  params?: Record<string, string>
  signal?: AbortSignal
}

/**
 * 页面动态数据加载函数，由页面宿主（``PluginPage``）注入。
 *
 * 渲染器不知道 URL 怎么拼：宿主负责同源请求 ``/api/v1/plugins/<id><route>``、
 * credentials、超时与体积上限；不传时动态组件显示「不支持」（纯静态环境/测试）。
 */
export type PluginLoadSource = (
  route: string,
  method: "GET",
  options?: PluginSourceLoadOptions,
) => Promise<unknown>

export type PluginPageNode =
  | { type: "heading"; text: string; level?: 2 | 3 }
  | { type: "text"; text: string }
  | { type: "card"; title?: string; text?: string; children?: PluginPageNode[] }
  | {
      type: "list"
      items?: string[]
      ordered?: boolean
      source?: PluginDataSource
      empty?: string
      item?: PluginListItemMapping
    }
  | { type: "button"; label: string; action: PluginAction }
  | { type: "link"; label: string; href: string }
  | { type: "grid"; columns?: number; children: PluginPageNode[] }
  | { type: "divider" }
  | { type: "stat"; source: PluginDataSource; value_path: string; label: string }
  | { type: "host"; component: string; props?: Record<string, unknown> }
  | { type: "split"; left: PluginPageNode; right: PluginPageNode; ratio?: number }
  | {
      /** C6：插件自带前端包（sandbox iframe）；由页面宿主注入 renderC6 渲染 */
      type: "c6"
      bundle: string
      title?: string
      height?: number
    }
  | {
      /**
       * M1 听力播放器：`src` 是站内绝对路径或 https 地址；`cues` 是可选字幕
       * （秒，半开区间）。播放/倍速/逐句跳/AB 循环由 `components/player` 提供。
       */
      type: "player"
      src: string
      title?: string
      cues?: { start: number; end: number; text?: string }[]
    }
  | PluginFormDefinition

/** 页面组件树：单个根节点，或一组根节点。 */
export type PluginLayout = PluginPageNode | PluginPageNode[]

/** 渲染宿主组件：返回 null 表示「不认识/不渲染」（整块跳过，不白屏）。 */
export type PluginHostRenderer = (
  component: string,
  props: Record<string, unknown>,
) => ReactNode

/** 渲染 C6 自定义界面（sandbox iframe）；返回 null 表示跳过。 */
export type PluginC6Renderer = (node: {
  bundle: string
  title?: string
  height?: number
}) => ReactNode

export interface PluginLayoutRendererProps {
  layout: unknown
  /** 宿主组件渲染函数；没有的话 host 节点整块跳过 */
  renderHost?: PluginHostRenderer
  /** 页面按钮的 host 动作（交给宿主组件实现，如 Tina 发送） */
  onHostAction?: (action: PluginHostAction) => void
  /** 动态数据加载（list / stat）；没有的话动态组件显示「不支持」 */
  loadSource?: PluginLoadSource
  /** C6 自定义界面渲染；没有的话 c6 节点整块跳过（不自己拼 iframe URL） */
  renderC6?: PluginC6Renderer
  /** 表单提交（form 组件）；没有的话表单只读并提示「当前环境不支持提交」 */
  submitForm?: PluginFormSubmitter
}

/** 前端自己的防御上限（后端 MAX_DEPTH=6；脏数据也不能把递归打爆）。 */
const MAX_RENDER_DEPTH = 8
/** C6 bundle 前端兜底白名单（后端已严格校验；不可信数据不能拼出路径）。 */
const C6_BUNDLE_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/
/** 动态数据字段的展示上限（字符）；后端已按 API 语义截断，这里防脏数据。 */
const MAX_SOURCE_FIELD_CHARS = 200
/** 动态列表最多渲染多少条（再多前端也看不过来，且会拖慢渲染）。 */
const MAX_SOURCE_ITEMS = 100
/** 动态列表接口没给 empty 文案时的默认空态。 */
const DEFAULT_EMPTY_TEXT = "暂无数据"

type RenderCtx = {
  renderHost?: PluginHostRenderer
  onHostAction?: (action: PluginHostAction) => void
  loadSource?: PluginLoadSource
  renderC6?: PluginC6Renderer
  submitForm?: PluginFormSubmitter
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function childrenOf(node: Record<string, unknown>): unknown[] {
  return Array.isArray(node.children) ? node.children : []
}

/**
 * C6 bundle 路径兜底白名单：只允许「小写 ASCII 相对路径」。
 *
 * 后端注册期已严格校验（``plugins/c6.py``），这里再挡一次是为了把渲染器当
 * 「外部输入」处理：脏页面不能把绝对路径/协议/``..`` 送进 iframe src。
 */
function safeC6Bundle(value: unknown): string | null {
  if (typeof value !== "string") return null
  if (!value || value.length > 256 || value.includes("..")) return null
  const segments = value.split("/")
  if (value.length > 256) return null
  if (segments.some((segment) => !C6_BUNDLE_SEGMENT.test(segment))) return null
  return value
}

/**
 * 插件给的媒体地址是站内相对路径时拼上 API base（后端可能独立部署在另一台机器）；
 * 已经是 http(s) 外链的保持原样。
 */
function absoluteMediaUrl(src: string): string {
  if (/^https?:\/\//i.test(src)) return src
  return `${getApiBase()}${src}`
}

/** 站内路径用 react-router 的 Link，http(s) 外链用 <a>；其它协议不渲染。 */
function SafeLink({
  href,
  children,
  className,
}: {
  href: string
  children: ReactNode
  className?: string
}) {
  const kind = safeLinkKind(href)
  if (kind === "internal") {
    return (
      <Link to={href} className={className}>
        {children}
      </Link>
    )
  }
  if (kind === "external") {
    return (
      <a href={href} target="_blank" rel="noreferrer" className={className}>
        {children}
      </a>
    )
  }
  return null
}

/** 按钮点击 → 调插件接口（GET/POST），结果显示在按钮下方。 */
function RouteActionButton({ label, action }: { label: string; action: PluginRouteAction }) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const [error, setError] = useState("")

  const run = async () => {
    setBusy(true)
    setError("")
    setResult(null)
    try {
      const data = await request<unknown>(action.method ?? "GET", action.path)
      setResult(JSON.stringify(data, null, 2))
    } catch (err) {
      setError(err instanceof Error ? err.message : "调用插件接口失败")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2">
      <Button variant="secondary" size="sm" onClick={() => void run()} disabled={busy}>
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} /> : null}
        {label}
      </Button>
      {error ? <p className="text-caption text-danger">{error}</p> : null}
      {result ? (
        <pre className="max-h-64 overflow-auto scroll-thin rounded-lg border border-line-soft bg-surface-soft p-3 text-caption text-ink-soft">
          {result}
        </pre>
      ) : null}
    </div>
  )
}

/** 按钮点击 → 交给宿主组件（如让插件页里的 Tina 带上 context 发一条）。 */
function HostActionButton({
  label,
  action,
  ctx,
}: {
  label: string
  action: PluginHostAction
  ctx: RenderCtx
}) {
  const disabled = !ctx.onHostAction
  return (
    <Button
      variant="secondary"
      size="sm"
      disabled={disabled}
      title={disabled ? "当前环境不支持宿主组件" : undefined}
      onClick={() => ctx.onHostAction?.(action)}
    >
      {label}
    </Button>
  )
}

/** 字段路径白名单：点分简单 key；与后端一致拒绝原型链保留名。 */
const SOURCE_FIELD_SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORBIDDEN_SOURCE_FIELD_SEGMENTS = new Set(["__proto__", "constructor", "prototype"])
const MAX_SOURCE_FIELD_PATH_CHARS = 200
const MAX_SOURCE_PARAMS = 5
const SOURCE_PARAM_RE = /^[A-Za-z0-9_.-]{1,64}$/

/**
 * 动态数据文本净化：与静态页面文本同一套安全标准。
 *
 * 插件接口返回的字段是外部输入，可能带 RLO/零宽/控制字符做视觉伪装；
 * 这里在**渲染前剥离**（不是转义）C0/C1 控制符、U+2028/2029、双向控制符、
 * 零宽字符、软连字符/ALM/word joiner（U+00AD / U+061C / U+180E / U+2060-U+2064）、
 * BOM、interlinear annotation（U+FFF9-U+FFFB）与孤立代理项。静态页面文本在注册期
 * 被后端严拒，动态数据无法在注册期检查，只能在前端兜住（P3-1）。
 */
function sanitizeDynamicText(text: string): string {
  return text
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/[\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\uFFF9-\uFFFB]/g, "")
    .replace(/[\uD800-\uDFFF]/g, "")
}

/** 校验一个字段路径（含原型链保留名/长度/字符集）；非法返回 undefined。 */
function safeFieldPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const path = value.trim()
  if (!path || path.length > MAX_SOURCE_FIELD_PATH_CHARS) return undefined
  if (/\s/.test(value)) return undefined
  for (const segment of path.split(".")) {
    if (!SOURCE_FIELD_SEGMENT_RE.test(segment)) return undefined
    if (FORBIDDEN_SOURCE_FIELD_SEGMENTS.has(segment)) return undefined
  }
  return path
}

/** 按点分路径读字段：只走普通对象，不穿数组/不认数组下标，脏数据返回 undefined。 */
function readField(source: unknown, path: string | undefined): unknown {
  const safe = safeFieldPath(path)
  if (!safe) return undefined
  let current: unknown = source
  for (const key of safe.split(".")) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

/** 动态数据字段 → 展示文本：净化控制符后只接受字符串/有限数字，截断到 200 字。 */
function displayText(value: unknown): string {
  if (typeof value === "string") {
    const clean = sanitizeDynamicText(value)
    return clean.length > MAX_SOURCE_FIELD_CHARS
      ? clean.slice(0, MAX_SOURCE_FIELD_CHARS)
      : clean
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

/** 页面声明的 GET query 参数 → 前端可用的扁平字符串表（脏数据忽略）。 */
function sourceParamsOf(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const params: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (Object.keys(params).length >= MAX_SOURCE_PARAMS) break
    if (typeof raw !== "string") continue
    if (!SOURCE_PARAM_RE.test(key) || !SOURCE_PARAM_RE.test(raw)) continue
    params[key] = raw
  }
  return params
}

/** 取节点上的 item 映射；脏数据/未知 key/非法字段路径直接忽略。 */
function itemMappingOf(value: unknown): PluginListItemMapping {
  if (!isRecord(value)) return {}
  const mapping: PluginListItemMapping = {}
  for (const key of ["title", "subtitle", "badge"] as const) {
    const raw = safeFieldPath(value[key])
    if (raw) mapping[key] = raw
  }
  if (value.dict === true) mapping.dict = true
  return mapping
}

type LoadState =
  | { status: "loading" }
  | { status: "unsupported" }
  | { status: "error"; error: string }
  | { status: "ready"; data: unknown }

/**
 * 动态数据源加载状态机：页面加载时拉一次，失败可重试；切页/卸载时
 * **abort 在途请求**并丢弃迟到响应（P1-1 / P3-7）。
 * 只能被动态组件（React 组件）调用，不能在 renderNode 的 switch 里直接调 hook。
 */
function useDynamicSource(
  source: PluginDataSource,
  loadSource: PluginLoadSource | undefined,
) {
  const route = source.route
  const method = (source.method ?? "GET").toUpperCase()
  const params = sourceParamsOf(source.params)
  // 对象每次渲染都是新引用：用序列化后的 key 做依赖，避免无限重发
  const paramsKey = JSON.stringify(params)
  const [state, setState] = useState<LoadState>(() =>
    loadSource ? { status: "loading" } : { status: "unsupported" },
  )
  const seq = useRef(0)
  const inflight = useRef<AbortController | null>(null)

  const load = useCallback(async () => {
    const current = ++seq.current
    if (!loadSource) {
      setState({ status: "unsupported" })
      return
    }
    if (method !== "GET") {
      setState({ status: "error", error: "动态数据只支持 GET" })
      return
    }
    inflight.current?.abort()
    const controller = new AbortController()
    inflight.current = controller
    setState({ status: "loading" })
    try {
      const options: PluginSourceLoadOptions = { signal: controller.signal }
      const query = JSON.parse(paramsKey) as Record<string, string>
      if (Object.keys(query).length > 0) options.params = query
      const data = await loadSource(route, "GET", options)
      if (seq.current === current) setState({ status: "ready", data })
    } catch (err) {
      if (seq.current === current) {
        setState({
          status: "error",
          error: err instanceof Error ? err.message : "加载插件数据失败",
        })
      }
    } finally {
      if (inflight.current === controller) inflight.current = null
    }
  }, [loadSource, route, method, paramsKey])

  useEffect(() => {
    void load()
    return () => {
      // 下一次加载/卸载时让在途响应作废，并真正取消请求（不再占着连接）
      seq.current += 1
      inflight.current?.abort()
      inflight.current = null
    }
  }, [load])

  return { state, retry: () => void load() }
}

/** 动态组件的加载中 / 不支持 / 错误（带重试）三态。 */
function SourceStatus({
  state,
  retry,
}: {
  state: LoadState
  retry: () => void
}) {
  if (state.status === "loading") {
    return (
      <div className="flex items-center gap-2 py-2 text-caption text-ink-soft">
        <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
        加载中…
      </div>
    )
  }
  if (state.status === "unsupported") {
    return <p className="py-2 text-caption text-ink-tertiary">当前环境不支持动态数据</p>
  }
  if (state.status === "error") {
    const message = displayText(state.error) || "加载插件数据失败"
    return (
      <div className="space-y-2 py-2">
        <p className="text-caption text-danger">{message}</p>
        <Button variant="secondary" size="sm" onClick={retry}>
          重试
        </Button>
      </div>
    )
  }
  return null
}

type DynamicRow = { title: string; subtitle: string; badge: string }

function mapRecord(record: unknown, mapping: PluginListItemMapping): DynamicRow | null {
  // 记录本身是标量（如字符串数组）时直接当标题
  if (typeof record === "string" || (typeof record === "number" && Number.isFinite(record))) {
    const title = displayText(record)
    return title ? { title, subtitle: "", badge: "" } : null
  }
  if (!isRecord(record)) return null
  const paths = Object.keys(mapping).length > 0 ? mapping : { title: "title" }
  const row: DynamicRow = {
    title: displayText(readField(record, paths.title)),
    subtitle: displayText(readField(record, paths.subtitle)),
    badge: displayText(readField(record, paths.badge)),
  }
  if (!row.title && !row.subtitle && !row.badge) return null
  return row
}

/** C2 ``list`` 动态分支：从接口记录数组渲染列表（成功/空/错误/截断）。 */
function DynamicList({
  source,
  empty,
  item,
  ctx,
}: {
  source: PluginDataSource
  empty?: string
  item?: PluginListItemMapping
  ctx: RenderCtx
}) {
  const { state, retry } = useDynamicSource(source, ctx.loadSource)
  if (state.status !== "ready") return <SourceStatus state={state} retry={retry} />

  const mapping = item ?? {}
  const raw = readField(state.data, source.items_path)
  const allRecords = Array.isArray(raw) ? raw : []
  const records = allRecords.slice(0, MAX_SOURCE_ITEMS)
  const rows = records
    .map((record) => mapRecord(record, mapping))
    .filter((row): row is DynamicRow => row !== null)

  if (rows.length === 0) {
    return (
      <p className="py-2 text-small text-ink-tertiary">
        {displayText(empty) || DEFAULT_EMPTY_TEXT}
      </p>
    )
  }

  // P2-2：不再静默丢数据——有 total_path 就如实说「共 N 条，已显示前 M 条」；
  // 只超了前端渲染上限也要提示已截断（后端可能返回了 >100 条）。
  const totalText = displayText(readField(state.data, source.total_path))
  const parsedTotal = Number(totalText)
  let hint = ""
  if (totalText && Number.isFinite(parsedTotal) && parsedTotal > rows.length) {
    hint = `共 ${totalText} 条，已显示前 ${rows.length} 条`
  } else if (allRecords.length > MAX_SOURCE_ITEMS) {
    hint = `已截断，仅显示前 ${MAX_SOURCE_ITEMS} 条`
  }

  return (
    <div className="space-y-1">
      <ul className="divide-y divide-line-soft rounded-xl border border-line-soft bg-paper">
        {rows.map((row, index) => (
          <li key={index} className="flex items-start justify-between gap-3 px-3 py-2">
            <div className="min-w-0">
              {row.title ? (
                mapping.dict ? (
                  <EnglishText
                    text={row.title}
                    className="break-words text-small font-medium text-ink-primary"
                  />
                ) : (
                  <p className="break-words text-small font-medium text-ink-primary">{row.title}</p>
                )
              ) : null}
              {row.subtitle ? (
                <p className="mt-0.5 break-words text-caption text-ink-soft">{row.subtitle}</p>
              ) : null}
            </div>
            {row.badge ? (
              <span className="shrink-0 rounded-full bg-sea-subtle px-2 py-0.5 text-caption text-sea">
                {row.badge}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {hint ? <p className="text-caption text-ink-tertiary">{hint}</p> : null}
    </div>
  )
}

/** C2 ``stat`` 分支：从接口取一个数字/字符串字段渲染统计卡。 */
function DynamicStat({
  source,
  valuePath,
  label,
  ctx,
}: {
  source: PluginDataSource
  valuePath: string
  label: string
  ctx: RenderCtx
}) {
  const { state, retry } = useDynamicSource(source, ctx.loadSource)
  if (state.status !== "ready") return <SourceStatus state={state} retry={retry} />

  const value = readField(state.data, valuePath)
  const text =
    typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : typeof value === "string"
        ? displayText(value)
        : ""
  return (
    <section className="rounded-xl border border-line-soft bg-paper p-4">
      <p className="text-caption text-ink-tertiary">{label}</p>
      <p className="mt-1 break-words font-display text-[26px] font-semibold leading-tight text-ink-primary">
        {text || "—"}
      </p>
    </section>
  )
}

function renderNode(value: unknown, depth: number, ctx: RenderCtx): ReactNode {
  if (depth > MAX_RENDER_DEPTH || !isRecord(value)) return null
  const node = value
  const type = str(node.type)

  switch (type) {
    case "heading": {
      const text = str(node.text)
      if (!text) return null
      return node.level === 3 ? (
        <h3 className="text-card-title font-semibold text-ink">{text}</h3>
      ) : (
        <h2 className="font-display text-[19px] font-semibold text-ink-primary">{text}</h2>
      )
    }

    case "text": {
      const text = str(node.text)
      if (!text) return null
      return <p className="whitespace-pre-wrap break-words text-body leading-7 text-ink-soft">{text}</p>
    }

    case "card": {
      const title = str(node.title)
      const text = str(node.text)
      const children = childrenOf(node)
      if (!title && !text && children.length === 0) return null
      return (
        <section className="space-y-2 rounded-xl border border-line-soft bg-paper p-4">
          {title ? <h3 className="text-card-title font-semibold text-ink">{title}</h3> : null}
          {text ? (
            <p className="whitespace-pre-wrap break-words text-small leading-6 text-ink-soft">{text}</p>
          ) : null}
          {children.length > 0 ? (
            <div className="space-y-2">
              {children.map((child, i) => (
                <Fragment key={i}>{renderNode(child, depth + 1, ctx)}</Fragment>
              ))}
            </div>
          ) : null}
        </section>
      )
    }

    case "list": {
      // 动态列表：source 是对象时走数据源；否则按静态 items 渲染（两种语义互斥）
      const source = node.source
      if (isRecord(source) && typeof source.route === "string") {
        const itemsPath = safeFieldPath(source.items_path)
        if (!itemsPath) return null
        return (
          <DynamicList
            source={{
              route: source.route,
              method: typeof source.method === "string" ? source.method : "GET",
              items_path: itemsPath,
              total_path: safeFieldPath(source.total_path),
              params: sourceParamsOf(source.params),
            }}
            empty={str(node.empty) || undefined}
            item={itemMappingOf(node.item)}
            ctx={ctx}
          />
        )
      }
      const items = Array.isArray(node.items)
        ? node.items.map((item) => str(item)).filter(Boolean)
        : []
      if (items.length === 0) return null
      const ListTag = node.ordered === true ? "ol" : "ul"
      return (
        <ListTag
          className={cn(
            "space-y-1 pl-5 text-small leading-6 text-ink-soft",
            node.ordered === true ? "list-decimal" : "list-disc",
          )}
        >
          {items.map((item, i) => (
            <li key={i} className="break-words">
              {item}
            </li>
          ))}
        </ListTag>
      )
    }

    case "stat": {
      const source = node.source
      const valuePath = safeFieldPath(node.value_path)
      const label = displayText(node.label)
      if (!isRecord(source) || typeof source.route !== "string" || !valuePath || !label) {
        return null
      }
      return (
        <DynamicStat
          source={{
            route: source.route,
            method: typeof source.method === "string" ? source.method : "GET",
            params: sourceParamsOf(source.params),
          }}
          valuePath={valuePath}
          label={label}
          ctx={ctx}
        />
      )
    }

    case "button": {
      const label = str(node.label)
      const action = node.action
      if (!label || !isRecord(action)) return null
      const actionType = str(action.type)
      if (actionType === "route") {
        const path = str(action.path)
        if (!path) return null
        const method = str(action.method).toUpperCase() === "POST" ? "POST" : "GET"
        return <RouteActionButton label={label} action={{ type: "route", path, method }} />
      }
      if (actionType === "host") {
        const component = str(action.component)
        const method = str(action.method)
        const args = action.args
        if (!component || !method || !isRecord(args)) return null
        const text = str(args.text)
        if (!text) return null
        const rawContext = isRecord(args.context) ? args.context : {}
        const context: Record<string, string | number | boolean> = {}
        for (const [key, raw] of Object.entries(rawContext)) {
          if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
            context[key] = raw
          }
        }
        return (
          <HostActionButton
            label={label}
            action={{
              type: "host",
              component,
              method,
              args: { text, ...(Object.keys(context).length ? { context } : {}) },
            }}
            ctx={ctx}
          />
        )
      }
      return null
    }

    case "link": {
      const label = str(node.label)
      const href = str(node.href)
      if (!label || !href) return null
      return (
        <SafeLink
          href={href}
          className="inline-flex items-center gap-1 text-small font-medium text-sea hover:underline"
        >
          {label}
        </SafeLink>
      )
    }

    case "grid": {
      const children = childrenOf(node)
      if (children.length === 0) return null
      const rawColumns = typeof node.columns === "number" ? node.columns : 2
      const columns = Math.min(4, Math.max(1, Math.round(rawColumns)))
      return (
        <div
          className="grid gap-3"
          style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
        >
          {children.map((child, i) => (
            <Fragment key={i}>{renderNode(child, depth + 1, ctx)}</Fragment>
          ))}
        </div>
      )
    }

    case "divider":
      return <hr className="border-line-soft" />

    case "host": {
      const component = str(node.component)
      if (!component || !ctx.renderHost) return null
      const props = isRecord(node.props) ? node.props : {}
      const rendered = ctx.renderHost(component, props)
      if (rendered === null || rendered === undefined) return null
      return (
        <div className="h-[60vh] min-h-[360px] overflow-hidden rounded-xl border border-line-soft bg-paper lg:h-[min(72vh,720px)]">
          {rendered}
        </div>
      )
    }

    case "split": {
      const left = node.left
      const right = node.right
      if (!isRecord(left) && !Array.isArray(left)) return null
      if (!isRecord(right) && !Array.isArray(right)) return null
      const rawRatio = typeof node.ratio === "number" ? node.ratio : 0.5
      const ratio = Math.min(0.8, Math.max(0.2, rawRatio))
      return (
        <div className="flex flex-col gap-4 lg:flex-row lg:items-stretch">
          <div
            className="min-w-0 lg:shrink-0"
            style={{ flexBasis: `${Math.round(ratio * 100)}%` }}
          >
            {renderNode(left, depth + 1, ctx)}
          </div>
          <div className="min-w-0 flex-1">{renderNode(right, depth + 1, ctx)}</div>
        </div>
      )
    }

    case "form": {
      // 表单组件自管字段校验/提交/成功失败态；渲染器只负责注入宿主的提交函数。
      return <PluginForm node={node} submitForm={ctx.submitForm} />
    }

    case "c6": {
      // C6 由页面宿主渲染（它负责换 token / 拼 URL / 管 iframe 生命周期）；
      // 渲染器不直接 import 网络层，也不自己拼 iframe 地址。
      const bundle = safeC6Bundle(node.bundle)
      if (!bundle || !ctx.renderC6) return null
      const title = str(node.title)
      const height = typeof node.height === "number" ? node.height : undefined
      const rendered = ctx.renderC6({
        bundle,
        ...(title ? { title } : {}),
        ...(height !== undefined ? { height } : {}),
      })
      if (rendered === null || rendered === undefined) return null
      return rendered
    }

    case "player": {
      // 外部输入：地址再过一遍链接白名单（javascript:/data:/反斜杠不渲染），
      // cue 列表按播放器的归一化规则清洗（非法项丢弃，不抛错）。
      const src = str(node.src)
      if (!src || safeLinkKind(src) === "unsafe") return null
      const title = str(node.title)
      return (
        <Player
          src={absoluteMediaUrl(src)}
          label={title || undefined}
          cues={normalizeCues(node.cues)}
        />
      )
    }

    default:
      // 不认识的组件：跳过，不抛错、不白屏
      return null
  }
}

export function PluginLayoutRenderer({
  layout,
  renderHost,
  onHostAction,
  loadSource,
  renderC6,
  submitForm,
}: PluginLayoutRendererProps) {
  const ctx: RenderCtx = { renderHost, onHostAction, loadSource, renderC6, submitForm }
  if (Array.isArray(layout)) {
    return (
      <div className="space-y-3">
        {layout.map((node, i) => (
          <Fragment key={i}>{renderNode(node, 1, ctx)}</Fragment>
        ))}
      </div>
    )
  }
  return <>{renderNode(layout, 1, ctx)}</>
}
