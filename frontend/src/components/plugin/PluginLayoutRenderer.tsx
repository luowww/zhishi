import { Fragment, useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { Loader2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { request } from "@/lib/api"
import { cn } from "@/lib/utils"

import { safeLinkKind } from "./safeHref"

/**
 * C2 声明式页面的通用渲染器。
 *
 * 插件用 ``api.page(name, layout)`` 给一棵**组件树**（后端严格校验过），这里按
 * 白名单逐个画出来：heading / text / card / list / button / link / grid / divider
 * + host（嵌宿主组件，如 Tina 对话）+ split（左右两栏）。
 * 插件没有机会注入 JS 或样式，所以视觉与原生一致、也没有 XSS 面。
 *
 * 数据是外部输入：前端仍然按「可能是脏数据」处理——不认识的组件类型、
 * 缺字段、层级过深一律跳过（整页不白屏）。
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

export type PluginPageNode =
  | { type: "heading"; text: string; level?: 2 | 3 }
  | { type: "text"; text: string }
  | { type: "card"; title?: string; text?: string; children?: PluginPageNode[] }
  | { type: "list"; items: string[]; ordered?: boolean }
  | { type: "button"; label: string; action: PluginAction }
  | { type: "link"; label: string; href: string }
  | { type: "grid"; columns?: number; children: PluginPageNode[] }
  | { type: "divider" }
  | { type: "host"; component: string; props?: Record<string, unknown> }
  | { type: "split"; left: PluginPageNode; right: PluginPageNode; ratio?: number }

/** 页面组件树：单个根节点，或一组根节点。 */
export type PluginLayout = PluginPageNode | PluginPageNode[]

/** 渲染宿主组件：返回 null 表示「不认识/不渲染」（整块跳过，不白屏）。 */
export type PluginHostRenderer = (
  component: string,
  props: Record<string, unknown>,
) => ReactNode

export interface PluginLayoutRendererProps {
  layout: unknown
  /** 宿主组件渲染函数；没有的话 host 节点整块跳过 */
  renderHost?: PluginHostRenderer
  /** 页面按钮的 host 动作（交给宿主组件实现，如 Tina 发送） */
  onHostAction?: (action: PluginHostAction) => void
}

/** 前端自己的防御上限（后端 MAX_DEPTH=6；脏数据也不能把递归打爆）。 */
const MAX_RENDER_DEPTH = 8

type RenderCtx = {
  renderHost?: PluginHostRenderer
  onHostAction?: (action: PluginHostAction) => void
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

    default:
      // 不认识的组件：跳过，不抛错、不白屏
      return null
  }
}

export function PluginLayoutRenderer({
  layout,
  renderHost,
  onHostAction,
}: PluginLayoutRendererProps) {
  const ctx: RenderCtx = { renderHost, onHostAction }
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
