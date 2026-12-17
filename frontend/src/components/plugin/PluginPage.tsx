import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Link, Navigate, useNavigate, useParams } from "react-router-dom"
import { ArrowLeft, Loader2, Puzzle } from "lucide-react"
import { toast } from "sonner"

import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { TinaChatPanel, type TinaChatPanelHandle } from "@/features/chat/TinaChatPanel"
import {
  pluginUiApi,
  systemApi,
  type PluginChatContext,
  type PluginItem,
  type PluginPageEntry,
} from "@/lib/api"
import { cn } from "@/lib/utils"

import {
  PluginLayoutRenderer,
  type PluginC6Renderer,
  type PluginFormSubmitter,
  type PluginHostAction,
  type PluginLoadSource,
} from "./PluginLayoutRenderer"
import { C6Frame } from "./C6Frame"
import { EnglishListeningPage } from "@/features/english/EnglishListeningPage"
import { EnglishReviewPage } from "@/features/english/EnglishReviewPage"

/** host props.context 是外部输入：只挑扁平标量，脏数据直接丢。 */
function scalarContext(value: unknown): Record<string, string | number | boolean> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const out: Record<string, string | number | boolean> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
      out[key] = raw
    }
  }
  return out
}

/**
 * C2 插件页面宿主：``/plugins/:pluginId/page/:pageName``。
 *
 * 页面内容全部来自后端校验过的组件树（``GET /api/v1/plugins-ui/pages/{id}/{name}``），
 * 这里只负责取数、加载/空态/错误态、以及多个页面之间的切换。
 * 插件停用 / 卸载 / 页面被删 → 后端返回 404 → 这里显示友好空态，不白屏。
 *
 * 宿主组件（``host: tina.chat``）在这里接真实实现：左侧嵌 ``TinaChatPanel``，
 * 页面按钮的 host 动作通过命令式 ``send(text, context)`` 发给它。
 */
export function PluginPage() {
  const { pluginId, pageName } = useParams()
  if (pluginId !== "tcn") return <PluginHost />
  const destinations = new Map([
    ["domains", "#domains"], ["gaps", "&kind=risk#checklist"],
    ["vulnerabilities", "&kind=familiar#checklist"], ["lvr", "&kind=prereq#checklist"],
  ])
  return <Navigate replace to={"/analytics?tab=overview" + (destinations.get(pageName ?? "") ?? "")} />
}

function PluginHost() {
  const { pluginId = "", pageName } = useParams<{ pluginId: string; pageName?: string }>()
  const [plugin, setPlugin] = useState<PluginItem | null>(null)
  const [page, setPage] = useState<PluginPageEntry | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const chatRef = useRef<TinaChatPanelHandle>(null)
  // 快速切换插件/页面时只接受「最后一次」请求的响应（P3-5）
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    if (!pluginId) return
    const seq = ++loadSeq.current
    const current = () => loadSeq.current === seq
    setLoading(true)
    setError("")
    setPage(null)
    try {
      const status = await systemApi.getPlugins()
      if (!current()) return
      const found =
        [...(status.builtin || []), ...(status.external || [])].find(
          (item) => item.plugin_id === pluginId,
        ) ?? null
      setPlugin(found)

      const pages = found?.pages ?? []
      if (!found) {
        setError("插件不存在或未加载")
        return
      }
      if (pages.length === 0) {
        setError("这个插件没有声明页面")
        return
      }
      const target = pageName || pages[0].name
      const entry = await pluginUiApi.getPage(pluginId, target)
      if (!current()) return
      setPage(entry)
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : "加载插件页面失败")
    } finally {
      if (current()) setLoading(false)
    }
  }, [pluginId, pageName])

  useEffect(() => {
    void load()
  }, [load])

  const pages = useMemo(() => plugin?.pages ?? [], [plugin])
  const activeName = page?.name ?? pageName ?? pages[0]?.name ?? ""

  // 面板级插件上下文：用户在 Tina 里手打消息也会带上 plugin_id/page
  const chatPluginContext = useMemo<PluginChatContext | null>(
    () => (page ? { plugin_id: pluginId, page: page.name } : null),
    [page, pluginId],
  )

  // 页面动态数据（C2 list/stat）：同源 GET /api/v1/plugins/<pluginId><route>。
  // 渲染器不直接拼 URL——插件只能声明自己的相对 path，宿主负责前缀/credentials/
  // 超时/体积上限；options.signal 让组件卸载时真正 abort 在途请求。
  const loadSource = useCallback<PluginLoadSource>(
    (route, method, options) => pluginUiApi.loadSource(pluginId, route, method, options),
    [pluginId],
  )

  // 页面表单（C2 form）的提交函数：同源 JSON POST 本插件的写接口。
  // 路由来自页面声明的相对 submit.route，宿主负责前缀/credentials/超时/体积上限；
  // options.signal 让表单卸载时真正 abort 在途请求。
  const submitForm = useCallback<PluginFormSubmitter>(
    (route, values, options) => pluginUiApi.submitForm(pluginId, route, values, options),
    [pluginId],
  )

  const renderHost = useCallback(
    (component: string, props: Record<string, unknown>) => {
      if (component !== "tina.chat" || !chatPluginContext) return null
      const context = scalarContext(props.context)
      return (
        <TinaChatPanel
          // 换插件/换页面必须换一个面板实例：否则 Tina 会话会跨插件串台（P3-4）
          key={`${pluginId}:${page?.name ?? ""}`}
          ref={chatRef}
          compact={props.compact !== false}
          title={typeof props.title === "string" ? props.title : undefined}
          placeholder={typeof props.placeholder === "string" ? props.placeholder : undefined}
          initialMessage={
            typeof props.initialMessage === "string" ? props.initialMessage : undefined
          }
          pluginContext={
            Object.keys(context).length > 0
              ? { ...chatPluginContext, context }
              : chatPluginContext
          }
        />
      )
    },
    [chatPluginContext, pluginId, page?.name],
  )

  // 页面按钮的 host 动作：目前只有 tina.chat 的 send
  const handleHostAction = useCallback((action: PluginHostAction) => {
    if (action.component !== "tina.chat" || action.method !== "send") return
    chatRef.current?.send(action.args.text, action.args.context)
  }, [])

  // C6 自定义界面（sandbox iframe）：由宿主在这里接真实实现——换短期 token、
  // 拼 iframe src、握手、高度同步；渲染器本身不碰网络/URL。
  // key 保证换插件/换页面时重挂载：旧 iframe 的 message 监听和 token 都不复用。
  // c6.toast / c6.openRoute 直接接宿主能力：toast 用全局 sonner，路由走 SPA 导航
  // （C6Frame 只做协议校验，不自己决定 toast/导航怎么实现）。
  const navigate = useNavigate()
  const renderC6 = useCallback<PluginC6Renderer>(
    (node) => (
      <C6Frame
        key={`${pluginId}:${page?.name ?? ""}:${node.bundle}`}
        pluginId={pluginId}
        pageName={page?.name ?? ""}
        title={node.title}
        height={node.height}
        onToast={(message) => toast(message)}
        onOpenRoute={(path) => navigate(path)}
      />
    ),
    [navigate, pluginId, page?.name],
  )

  return (
    <AppShell maxWidth={1180}>
      <PageHeader
        title={page?.title || plugin?.name || "插件页面"}
        subtitle={page?.title ? plugin?.name : undefined}
      >
        <Button variant="secondary" size="sm" asChild>
          <Link to="/plugins">
            <ArrowLeft className="h-4 w-4" strokeWidth={2} />
            插件
          </Link>
        </Button>
        {plugin?.source === "external" ? (
          <Badge variant="neutral" size="sm">
            第三方
          </Badge>
        ) : null}
      </PageHeader>

      {pages.length > 1 ? (
        <nav className="mb-4 flex flex-wrap gap-1.5" aria-label="插件页面">
          {pages.map((item) => (
            <Link
              key={item.name}
              to={`/plugins/${encodeURIComponent(pluginId)}/page/${encodeURIComponent(item.name)}`}
              className={cn(
                "rounded-full px-3 py-1 text-caption font-medium transition-colors",
                item.name === activeName
                  ? "bg-sea text-paper"
                  : "border border-line bg-paper text-ink-soft hover:border-sea/35",
              )}
            >
              {item.title || item.name}
            </Link>
          ))}
        </nav>
      ) : null}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-body text-ink-soft">
          <Loader2 className="h-4 w-4 animate-spin" />
          加载中…
        </div>
      ) : error ? (
        <div className="rounded-lg border border-danger/30 bg-danger/10 px-4 py-3 text-body text-ink">
          {error}
        </div>
      ) : page ? (
        pluginId === "english" && page.name === "listening" ? (
          <EnglishListeningPage />
        ) : pluginId === "english" && page.name === "review" ? (
          <EnglishReviewPage />
        ) : (
          <article className="space-y-3">
            <PluginLayoutRenderer
              layout={page.layout}
              renderHost={renderHost}
              onHostAction={handleHostAction}
              loadSource={loadSource}
              renderC6={renderC6}
              submitForm={submitForm}
            />
          </article>
        )
      ) : (
        <div className="flex flex-col items-center gap-2 py-16 text-center text-body text-ink-soft">
          <Puzzle className="h-6 w-6 text-ink-tertiary" strokeWidth={2} />
          <p>插件页面是空的</p>
        </div>
      )}
    </AppShell>
  )
}
