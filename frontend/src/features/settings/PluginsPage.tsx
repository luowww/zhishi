import { useCallback, useEffect, useMemo, useState } from "react"
import {
  BookOpen,
  Loader2,
  PackagePlus,
  Plug,
  Puzzle,
  RefreshCw,
  Server,
  Trash2,
  TriangleAlert,
} from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { SearchInput } from "@/components/ui/search-input"
import { Switch } from "@/components/ui/switch"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Link, useNavigate, useSearchParams } from "react-router-dom"

import {
  systemApi,
  type PluginItem,
  type PluginLogLine,
  type PluginsStatus,
} from "@/lib/api"
import { lifecycleHint, uninstallToast } from "@/lib/pluginLifecycle"
import { notifyPluginsChanged } from "@/features/settings/pluginEvents"
import { CorePluginCheckPanel, PauseDialog } from "@/features/learning/cognitive/CorePluginCheckPanel"
import { buildPluginNavEntries, isCorePlugin } from "@/features/settings/pluginNav"
import { cn } from "@/lib/utils"

/** MCP 服务在左栏的伪插件 id（它不是插件，但要在同一个界面里看） */
const MCP_KEY = "__mcp__"

function displayName(plugin: PluginItem) {
  return plugin.plugin_id === "tcn" ? "可信认知网络" : (plugin.name || plugin.plugin_id)
}

/**
 * 是否「官方」：内置插件，或后端台账判定的 official 外部插件（预装/市场官方）。
 * 注意不能只看 source === "external"：官方插件现在也走外部加载链路。
 */
function isOfficialPlugin(plugin: PluginItem): boolean {
  return plugin.source !== "external" || plugin.official === true
}

/** 预装官方插件：可停用、不可卸载（后端 DELETE 会 400） */
function isPreinstalledPlugin(plugin: PluginItem): boolean {
  return isCorePlugin(plugin) || !!plugin.preinstalled
}

/**
 * 插件页：**左列表 / 右详情**（VS Code 扩展页那种）。
 *
 * - 顶上一行占位搜索框 + 「安装插件」「重新加载」
 * - 左栏按来源分组（官方 / 第三方 / 服务），点一条右边看详情
 * - 右栏：开发者、描述、能干什么、接口/工具/权限、开关与卸载
 *
 * 「官方」= 随主程序一起发布、我们自己的插件（配置在服务器 `config.yml` 的
 * `plugins` 段）；「第三方」= 用户自己装进来的（`storage/plugins/<id>/`）。
 */
export function PluginsPage() {
  const navigate = useNavigate()
  const [status, setStatus] = useState<PluginsStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [params] = useSearchParams()
  const [selected, setSelected] = useState(params.get("select"))
  const [pause, setPause] = useState(false)
  /** 待确认卸载的插件（用 AlertDialog，不用浏览器原生 confirm） */
  const [uninstallTarget, setUninstallTarget] = useState<PluginItem | null>(null)
  /** 当前插件的设置值（key → value），打开详情时拉一次 */
  const [configValues, setConfigValues] = useState<Record<string, unknown>>({})
  const [configSaving, setConfigSaving] = useState(false)
  /** 插件运行日志（P1）：切插件时拉一次，可手动刷新 */
  const [logLines, setLogLines] = useState<PluginLogLine[]>([])
  const [logsLoading, setLogsLoading] = useState(false)
  /** 已安装列表的本地筛选（与市场搜索是两回事） */
  const [query, setQuery] = useState("")

  const load = useCallback(async () => {
    try {
      setStatus(await systemApi.getPlugins())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载插件状态失败")
      setStatus(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const builtin = status?.builtin ?? []
  const external = status?.external ?? []
  const mcp = status?.mcp
  const errors = (status?.errors ?? []).filter(e => e.plugin_id !== "tcn")
  const all = useMemo(() => [...builtin, ...external], [builtin, external])
  const mobilePages = useMemo(() => buildPluginNavEntries(status, Number.MAX_SAFE_INTEGER).items, [status])

  const matches = (plugin: PluginItem, keyword: string) => {
    const q = keyword.trim().toLowerCase()
    if (!q) return true
    const haystack = [displayName(plugin), plugin.plugin_id, plugin.description, plugin.author]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
    return haystack.includes(q)
  }
  const core = useMemo(() => all.filter(p => isCorePlugin(p) && matches(p, query)), [all, query])
  const shownBuiltin = useMemo(
    () => builtin.filter((p) => !isCorePlugin(p) && matches(p, query)),
    [builtin, query],
  )
  /** 外部插件里官方（预装 / 市场 official）与第三方分开显示 */
  const shownOfficialExternal = useMemo(
    () => external.filter((p) => !isCorePlugin(p) && isOfficialPlugin(p) && matches(p, query)),
    [external, query],
  )
  const shownThirdParty = useMemo(
    () => external.filter((p) => !isCorePlugin(p) && !isOfficialPlugin(p) && matches(p, query)),
    [external, query],
  )

  // 默认选中第一个；选中的插件被卸载了就回落到第一个
  const current = useMemo(() => {
    if (selected === MCP_KEY) return null
    const pool = [...core, ...shownBuiltin, ...shownOfficialExternal, ...shownThirdParty]
    return all.find((p) => p.plugin_id === selected) ?? pool[0] ?? all[0] ?? null
  }, [all, core, shownBuiltin, shownOfficialExternal, shownThirdParty, selected])
  const activeKey = selected === MCP_KEY ? MCP_KEY : current?.plugin_id ?? null

  // 切到某个插件时拉它的设置（内置插件没有 plugin.json，后端返回空声明）
  // 切到某个插件时拉一次运行日志（排障用）
  useEffect(() => {
    const pluginId = current?.plugin_id
    if (!pluginId || pluginId === "tcn") {
      setLogLines([])
      return
    }
    let cancelled = false
    setLogsLoading(true)
    systemApi
      .getPluginLogs(pluginId, 200)
      .then((res) => {
        if (!cancelled) setLogLines(res.lines || [])
      })
      .catch(() => {
        if (!cancelled) setLogLines([])
      })
      .finally(() => {
        if (!cancelled) setLogsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [current?.plugin_id])

  useEffect(() => {
    const pluginId = current?.plugin_id
    if (!pluginId || pluginId === "tcn" || !current?.settings?.length) {
      setConfigValues({})
      return
    }
    let cancelled = false
    systemApi
      .getPluginConfig(pluginId)
      .then((res) => {
        if (!cancelled) setConfigValues(res.values || {})
      })
      .catch(() => {
        if (!cancelled) setConfigValues({})
      })
    return () => {
      cancelled = true
    }
  }, [current?.plugin_id, current?.settings?.length])

  /** 保存设置：后端按声明校验类型 + 写盘 + reload */
  const saveConfig = async (pluginId: string) => {
    setConfigSaving(true)
    try {
      const res = await systemApi.putPluginConfig(pluginId, configValues)
      setConfigValues(res.values || {})
      toast.success("设置已保存并生效")
      await load()
      // 保存设置会触发后端 reload，插件可能重新注册页面 → 通知侧栏刷新
      notifyPluginsChanged()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存设置失败")
    } finally {
      setConfigSaving(false)
    }
  }

  const toggle = async (pluginId: string, enabled: boolean) => {
    setBusy(pluginId)
    try {
      const next = await systemApi.setPluginEnabled(pluginId, enabled)
      setStatus(next)
      // 侧栏「插件页面」入口依赖插件状态：启停成功后立即通知刷新
      notifyPluginsChanged()
      const text = (enabled ? "插件已启用" : "插件已停用") + lifecycleHint(next.lifecycle)
      if (lifecycleHint(next.lifecycle)) toast.warning(text)
      else toast.success(text)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换失败")
    } finally {
      setBusy(null)
    }
  }

  const reload = async () => {
    setBusy("*")
    try {
      setStatus(await systemApi.reloadPlugins())
      toast.success("已重新加载")
      // 重载会重新注册插件页面 → 通知侧栏刷新入口
      notifyPluginsChanged()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重载失败")
    } finally {
      setBusy(null)
    }
  }

  const uninstall = async (plugin: PluginItem) => {
    setUninstallTarget(null)
    setBusy(plugin.plugin_id)
    try {
      const res = await systemApi.uninstallPlugin(plugin.plugin_id)
      const outcome = uninstallToast(res)
      if (outcome.kind === "warning") toast.warning(outcome.message)
      else toast.success(outcome.message)
      setSelected(null)
      await load()
      // 卸载成功：侧栏里该插件的页面入口应立即消失
      notifyPluginsChanged()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "卸载失败")
    } finally {
      setBusy(null)
    }
  }

  /** 加载失败/被阻断时不要显示成「停用」，否则用户以为自己关过它 */
  const rowStateLabel = (plugin: PluginItem): string => {
    if (plugin.enabled) return ""
    if (plugin.state === "failed") return "失败"
    if (plugin.state === "blocked") {
      const reason = plugin.state_reason || ""
      if (reason.includes("已禁用")) return "停用"
      if (reason.includes("平台")) return "不支持"
      if (reason.includes("未签名")) return "未授信"
      if (reason.includes("依赖")) return "依赖缺失"
      return "未加载"
    }
    return "停用"
  }

  /** blocked 的原因不止「依赖」，按后端给的原因展示，避免误导 */
  const blockedLabel = (reason?: string) => {
    const text = reason || ""
    if (text.includes("已禁用")) return "已禁用"
    if (text.includes("平台")) return "不支持当前端"
    if (text.includes("未签名")) return "未授信"
    if (text.includes("依赖")) return "依赖不满足"
    return "未加载"
  }

  /** 左栏的一条 */
  const row = (key: string, plugin: PluginItem, isExternal: boolean) => {
    const active = activeKey === key
    const official = isOfficialPlugin(plugin)
    return (
      <button
        key={key}
        type="button"
        onClick={() => setSelected(key)}
        className={cn(
          "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors",
          active ? "bg-sea-subtle text-sea" : "hover:bg-paper-2",
        )}
      >
        <div
          className={cn(
            "flex h-7 w-7 shrink-0 items-center justify-center rounded",
            active ? "bg-sea/15 text-sea" : "bg-paper-2 text-ink-soft",
          )}
        >
          {isExternal && !official ? (
            <PackagePlus className="h-3.5 w-3.5" strokeWidth={2} />
          ) : (
            <Puzzle className="h-3.5 w-3.5" strokeWidth={2} />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-small font-medium">
              {displayName(plugin)}
            </span>
            {official && isExternal ? (
              <span className="shrink-0 rounded border border-sea/30 bg-sea-subtle px-1 text-caption text-sea">
                官方
              </span>
            ) : null}
            {plugin.enabled ? null : (
              <span
                className={
                  plugin.state === "failed"
                    ? "shrink-0 text-caption text-danger"
                    : "shrink-0 text-caption text-ink-disabled"
                }
              >
                {rowStateLabel(plugin)}
              </span>
            )}
          </div>
          <div className="truncate text-caption text-ink-tertiary">
            {plugin.version ? `v${plugin.version}` : ""}
            {plugin.version && plugin.routes.length ? " · " : ""}
            {plugin.routes.length ? `${plugin.routes.length} 个接口` : ""}
          </div>
        </div>
      </button>
    )
  }

  const groupTitle = (text: string, count: number) => (
    <div className="flex items-center justify-between px-2.5 pb-1 pt-3 first:pt-1">
      <span className="text-caption font-medium uppercase tracking-wider text-ink-disabled">
        {text}
      </span>
      <span className="text-caption tabular-nums text-ink-disabled">{count}</span>
    </div>
  )

  /** 右栏详情：一个插件 */
  const detail = (plugin: PluginItem, isExternal: boolean) => {
    const pluginErrors = errors.filter((e) => e.plugin_id === plugin.plugin_id)
    // C2 页面入口（P3）：有声明页面才有「打开页面」，默认开第一个
    const firstPage = plugin.plugin_id !== "tcn" && plugin.pages?.[0]
    const pageHref = firstPage
      ? `/plugins/${encodeURIComponent(plugin.plugin_id)}/page/${encodeURIComponent(firstPage.name)}`
      : null
    return (
      <div className="p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-sea-subtle text-sea">
            {isExternal && !isOfficialPlugin(plugin) ? (
              <PackagePlus className="h-5 w-5" strokeWidth={2} />
            ) : (
              <Puzzle className="h-5 w-5" strokeWidth={2} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-[19px] font-semibold text-ink-primary">
                {displayName(plugin)}
              </h2>
              {plugin.version ? (
                <span className="text-caption text-ink-tertiary">v{plugin.version}</span>
              ) : null}
              <Badge
                variant={plugin.enabled ? "primary" : plugin.state === "failed" ? "danger" : "neutral"}
                size="sm"
              >
                {plugin.enabled ? "已启用" : rowStateLabel(plugin)}
              </Badge>
              {plugin.state === "failed" ? (
                <Badge variant="danger" size="sm">加载失败</Badge>
              ) : null}
              {plugin.state === "blocked" ? (
                <Badge variant="neutral" size="sm">
                  {blockedLabel(plugin.state_reason)}
                </Badge>
              ) : null}
              {/* 来源按「谁开发的」说：官方 = 内置/预装/市场 official，第三方 = 自己装的 */}
              <Badge
                variant={isOfficialPlugin(plugin) ? "primary" : "neutral"}
                size="sm"
              >
                {isPreinstalledPlugin(plugin)
                  ? "官方 · 预装"
                  : isOfficialPlugin(plugin)
                    ? "官方"
                    : "第三方"}
              </Badge>
            </div>
            <p className="mt-1 text-caption text-ink-tertiary break-all">
              开发者：{plugin.author || "未注明"}
              {plugin.homepage ? (
                <>
                  {" · "}
                  <a
                    href={plugin.homepage}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sea hover:underline"
                  >
                    {plugin.homepage}
                  </a>
                </>
              ) : null}
            </p>
            {isPreinstalledPlugin(plugin) ? (
              <p className="mt-0.5 text-caption text-ink-disabled">
                预装官方插件：随主程序发布，默认启用；<strong>只能停用，不能卸载</strong>
              </p>
            ) : isExternal ? (
              isOfficialPlugin(plugin) ? (
                <p className="mt-0.5 text-caption text-ink-disabled">
                  官方插件（市场 official + 服务端签名校验通过），可以停用或卸载
                </p>
              ) : null
            ) : (
              <p className="mt-0.5 text-caption text-ink-disabled">
                随主程序发布，不用安装；可以停用，或到服务器上改 config.yml
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {pageHref ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy !== null || !plugin.enabled}
                onClick={() => navigate(pageHref)}
              >
                <BookOpen className="h-3.5 w-3.5" strokeWidth={2} />
                打开页面
              </Button>
            ) : null}
            <Switch
              checked={plugin.enabled ?? false}
              disabled={busy !== null}
              className="relative max-md:after:absolute max-md:after:-inset-3"
              onCheckedChange={(next) => plugin.plugin_id === "tcn" && !next ? setPause(true) : void toggle(plugin.plugin_id, next)}
              aria-label={`${displayName(plugin)} 开关`}
            />
            {isExternal && !isPreinstalledPlugin(plugin) ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy !== null}
                onClick={() => setUninstallTarget(plugin)}
                className="text-ink-tertiary hover:text-danger"
              >
                <Trash2 className="w-3.5 h-3.5 mr-1" strokeWidth={2} />
                卸载
              </Button>
            ) : isPreinstalledPlugin(plugin) ? (
              <span
                className="text-caption text-ink-disabled"
                title="预装官方插件只能停用（用左侧开关），不能卸载"
              >
                只能停用
              </span>
            ) : null}
          </div>
        </div>

        {plugin.plugin_id === "tcn" ? <CorePluginCheckPanel key={String(plugin.enabled)} plugin={plugin} /> : <>
        {plugin.description ? (
          <p className="mt-4 text-small leading-7 text-ink-soft">{plugin.description}</p>
        ) : null}

        {plugin.features && plugin.features.length > 0 ? (
          <section className="mt-5">
            <h3 className="text-caption font-medium uppercase tracking-wider text-ink-disabled">
              能干什么
            </h3>
            <ul className="mt-2 space-y-1">
              {plugin.features.map((feature, i) => (
                <li
                  key={`${i}-${feature}`}
                  className="flex gap-2 text-small leading-6 text-ink-soft"
                >
                  <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-sea/60" />
                  <span className="min-w-0 break-words">{feature}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {plugin.material_kinds && plugin.material_kinds.length > 0 ? (
          <section className="mt-5">
            <h3 className="text-caption font-medium uppercase tracking-wider text-ink-disabled">
              资料类型
            </h3>
            <p className="mt-1 text-caption text-ink-tertiary">
              资料解析完成后由宿主 agent 判断类型；命中后交给插件处理（题库默认不写）。
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {plugin.material_kinds.map((kind) => (
                <span
                  key={kind.kind_id}
                  className="inline-flex items-center gap-1 rounded-full border border-line-soft bg-paper px-2 py-0.5 text-caption text-ink-soft"
                  title={kind.has_handler ? "可用" : "暂不可用"}
                >
                  {kind.title || kind.kind_id}
                  <span className="text-ink-soft">{kind.has_handler ? "可用" : "暂不可用"}</span>
                </span>
              ))}
            </div>
          </section>
        ) : null}

        <section className="mt-5 border-t border-line-light pt-4">
          <h3 className="text-caption font-medium uppercase tracking-wider text-ink-disabled">
            运行时
          </h3>
          <dl className="mt-2 space-y-1 text-small">
            <div className="flex gap-2">
              <dt className="w-20 shrink-0 text-ink-tertiary">接口</dt>
              <dd className="min-w-0 text-ink-soft">
                {plugin.routes.length ? `${plugin.routes.length} 个` : "无"}
                {plugin.routes.length ? (
                  <span className="ml-1 text-caption text-ink-disabled break-all">
                    {plugin.routes.join("、")}
                  </span>
                ) : null}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="w-20 shrink-0 text-ink-tertiary">工具</dt>
              <dd className="min-w-0 text-ink-soft">
                {plugin.tools.length ? plugin.tools.join("、") : "无"}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="w-20 shrink-0 text-ink-tertiary">提示词</dt>
              <dd className="text-ink-soft">{plugin.prompt ? "已注入 Tina" : "无"}</dd>
            </div>
            {plugin.pages && plugin.pages.length > 0 ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-ink-tertiary">页面</dt>
                <dd className="min-w-0 text-ink-soft">
                  {plugin.pages.map((page) => page.title || page.name).join("、")}
                  <span className="ml-1 text-caption text-ink-disabled">
                    （{plugin.pages.length} 个）
                  </span>
                </dd>
              </div>
            ) : null}
            {plugin.extensions && plugin.extensions.length > 0 ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-ink-tertiary">扩展槽</dt>
                <dd className="min-w-0 break-all text-ink-soft">
                  {plugin.extensions.join("、")}
                </dd>
              </div>
            ) : null}
            {plugin.host_ui ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-ink-tertiary">宿主组件</dt>
                <dd className="text-ink-soft">
                  可用
                  <span className="ml-1 text-caption text-ink-disabled">
                    （插件页面可嵌入 Tina 对话）
                  </span>
                </dd>
              </div>
            ) : null}
            {plugin.permissions && plugin.permissions.length > 0 ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-ink-tertiary">权限</dt>
                <dd className="min-w-0 text-ink-soft">
                  {plugin.permissions.join("、")}
                  <span className="text-caption text-ink-disabled">（只做展示）</span>
                </dd>
              </div>
            ) : null}
            {isExternal && plugin.path ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-ink-tertiary">安装位置</dt>
                <dd className="min-w-0 break-all text-caption text-ink-soft">{plugin.path}</dd>
              </div>
            ) : null}
            {plugin.trust ? (
              <div className="flex gap-2">
                <dt className="w-20 shrink-0 text-ink-tertiary">信任依据</dt>
                <dd className="text-ink-soft">{plugin.trust}</dd>
              </div>
            ) : null}
          </dl>
        </section>

        {pluginErrors.length > 0 ? (
          <div className="mt-4 rounded-md border border-danger/25 bg-danger-soft px-3 py-2">
            {pluginErrors.map((e, i) => (
              <p key={i} className="text-small text-danger break-all">
                {e.error}
              </p>
            ))}
          </div>
        ) : null}

        {/* 运行日志（P1）：加载失败、钩子异常都记在这里，用户排障先看它 */}
        <section className="mt-5 border-t border-line-light pt-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-caption font-medium uppercase tracking-wider text-ink-disabled">
              运行日志
            </h3>
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={logsLoading}
                onClick={() => {
                  const pluginId = plugin.plugin_id
                  setLogsLoading(true)
                  systemApi
                    .getPluginLogs(pluginId, 200)
                    .then((res) => setLogLines(res.lines || []))
                    .catch(() => setLogLines([]))
                    .finally(() => setLogsLoading(false))
                }}
              >
                {logsLoading ? (
                  <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                ) : null}
                刷新
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!logLines.length}
                onClick={() => {
                  void systemApi.clearPluginLogs(plugin.plugin_id)
                  setLogLines([])
                }}
              >
                清空
              </Button>
            </div>
          </div>
          {plugin.state_reason ? (
            <p className="mt-2 text-caption text-ink-tertiary">状态原因：{plugin.state_reason}</p>
          ) : null}
          {logLines.length ? (
            <ul className="mt-2 max-h-56 overflow-y-auto rounded-md border border-line-light bg-paper p-2 font-mono text-caption leading-5">
              {logLines.map((line) => (
                <li
                  key={line.seq}
                  className={
                    line.level === "error"
                      ? "text-danger"
                      : line.level === "warning"
                        ? "text-warn"
                        : "text-ink-soft"
                  }
                >
                  <span className="mr-2 text-ink-disabled">
                    {new Date(line.ts * 1000).toLocaleTimeString()}
                  </span>
                  {line.message}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-caption text-ink-disabled">暂无日志</p>
          )}
        </section>

        {/* 设置区：plugin.json 里声明了 settings 才有（值存 storage/plugins/<id>/config.json） */}
        {plugin.settings && plugin.settings.length > 0 ? (
          <section className="mt-5 border-t border-line-light pt-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-caption font-medium uppercase tracking-wider text-ink-disabled">
                设置
              </h3>
              <Button
                variant="secondary"
                size="sm"
                disabled={configSaving}
                onClick={() => void saveConfig(plugin.plugin_id)}
              >
                {configSaving ? (
                  <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" strokeWidth={2} />
                ) : null}
                {configSaving ? "保存中…" : "保存设置"}
              </Button>
            </div>
            <div className="mt-3 space-y-3">
              {plugin.settings.map((field) => {
                const value = configValues[field.key]
                const label = field.label || field.key
                return (
                  <div key={field.key}>
                    <label className="flex items-center justify-between gap-2 text-small text-ink-soft">
                      <span className="min-w-0">
                        {label}
                        {field.secret ? (
                          <span className="ml-1 text-caption text-ink-disabled">（密钥）</span>
                        ) : null}
                      </span>
                      {field.type === "boolean" ? (
                        <Switch
                          checked={Boolean(value)}
                          disabled={configSaving}
                          onCheckedChange={(next) =>
                            setConfigValues((prev) => ({ ...prev, [field.key]: next }))
                          }
                          aria-label={label}
                        />
                      ) : null}
                    </label>
                    {field.type === "boolean" ? null : field.type === "select" ? (
                      <select
                        className="mt-1 w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-small text-ink-primary focus:outline-none focus:border-primary/50"
                        value={String(value ?? "")}
                        disabled={configSaving}
                        onChange={(e) =>
                          setConfigValues((prev) => ({
                            ...prev,
                            [field.key]: e.target.value,
                          }))
                        }
                      >
                        {(field.options || []).map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type={field.type === "number" ? "number" : field.secret ? "password" : "text"}
                        className="mt-1 w-full rounded-md border border-line bg-paper px-2.5 py-1.5 text-small text-ink-primary focus:outline-none focus:border-primary/50"
                        value={value === null || value === undefined ? "" : String(value)}
                        disabled={configSaving}
                        placeholder={String(field.default ?? "")}
                        onChange={(e) =>
                          setConfigValues((prev) => ({
                            ...prev,
                            [field.key]:
                              field.type === "number"
                                ? e.target.value === ""
                                  ? null
                                  : Number(e.target.value)
                                : e.target.value,
                          }))
                        }
                      />
                    )}
                    {field.description ? (
                      <p className="mt-0.5 text-caption text-ink-disabled">{field.description}</p>
                    ) : null}
                  </div>
                )
              })}
            </div>
            <p className="mt-2 text-caption text-ink-disabled">
              存在插件自己的 config.json 里（安装/升级不动），保存后自动 reload。
            </p>
          </section>
        ) : null}
        </>}
      </div>
    )
  }

  /** 右栏详情：MCP 服务 */
  const mcpDetail = () => (
    <div className="p-5">
      <div className="flex items-start gap-3">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-ink-tertiary/10 text-ink-soft">
          <Server className="h-5 w-5" strokeWidth={2} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="font-display text-[19px] font-semibold text-ink-primary">
              MCP 服务
            </h2>
            <Badge variant={mcp?.connected ? "primary" : "neutral"} size="sm">
              {mcp?.connected ? "已连接" : mcp?.configured ? "未连上" : "未配置"}
            </Badge>
          </div>
          <p className="mt-1 text-caption text-ink-tertiary">
            外部工具服务，在服务器 config.yml 的 plugins.mcp_servers 里配置
          </p>
        </div>
      </div>

      {mcp?.servers?.length ? (
        <ul className="mt-5 space-y-2">
          {mcp.servers.map((server) => (
            <li key={server.server_id} className="rounded-md border border-line-light px-3 py-2">
              <div className="text-small font-medium text-ink">
                {server.server_id}
                <span className="ml-1 text-caption text-ink-tertiary">
                  {server.tools.length} 个工具
                </span>
              </div>
              <div className="mt-0.5 text-caption text-ink-disabled break-all">
                {server.tools.join("、")}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-5 text-small text-ink-tertiary">
          还没有接 MCP 服务。想接 Notion / Obsidian / 学校教务这类外部服务时，在服务器上编辑
          config.yml 的{" "}
          <code className="px-1 rounded bg-surface-soft">plugins.mcp_servers</code>，
          然后点右上角「重新加载」。
        </p>
      )}
    </div>
  )

  return (
    <AppShell maxWidth={1120}>
      <PageHeader
        title="插件"
        subtitle="给竹渐添置词典、发音和顺手的练习工具"
      />

      {/* 顶上一行：占位搜索框 + 安装 / 重新加载 */}
      <div className="flex flex-wrap items-center gap-2 pb-3">
        <div className="w-full md:mr-auto md:w-auto">
          <SearchInput
            placeholder="搜索插件"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <Button variant="secondary" size="sm" onClick={() => navigate("/plugins/market")}>
          <PackagePlus className="w-3.5 h-3.5 mr-1" strokeWidth={2} />
          插件市场
        </Button>
        <Button variant="ghost" size="sm" onClick={() => void reload()} disabled={busy === "*"}>
          <RefreshCw
            className={cn("w-3.5 h-3.5 mr-1", busy === "*" && "animate-spin")}
            strokeWidth={2}
          />
          重新加载
        </Button>
      </div>

      {mobilePages.length > 0 && (
        <nav aria-label="插件页面" className="mb-3 overflow-hidden rounded-2xl border border-line-light bg-surface md:hidden">
          {mobilePages.map(({ key, icon: Icon, label, to }) => (
            <Link key={key} to={to}
              className="flex min-h-14 items-center gap-3 border-b border-line-light px-4 text-body text-ink last:border-b-0 focus-ring active:bg-hover-soft">
              <Icon aria-hidden className="size-4 shrink-0 text-ink-soft" />
              {label}
            </Link>
          ))}
        </nav>
      )}

      <div className="flex h-[calc(100vh-230px)] min-h-[460px] gap-3">
        {/* 左：插件列表 */}
        <aside className="w-[260px] shrink-0 overflow-y-auto scroll-thin rounded-lg border border-line-light bg-paper p-1.5">
          {loading ? (
            <p className="px-2.5 py-4 text-small text-ink-tertiary">加载中…</p>
          ) : core.length + shownBuiltin.length + shownOfficialExternal.length + shownThirdParty.length === 0 &&
            !mcp ? (
            <p className="px-2.5 py-4 text-small text-ink-tertiary">还没有插件</p>
          ) : (
            <>
              {core.length > 0 && <>
                {groupTitle("核心能力", core.length)}
                {core.map(p => row(p.plugin_id, p, p.source === "external"))}
              </>}
              {shownBuiltin.length + shownOfficialExternal.length > 0 ? (
                <>
                  {groupTitle(
                    "官方",
                    shownBuiltin.length + shownOfficialExternal.length,
                  )}
                  {shownBuiltin.map((p) => row(p.plugin_id, p, false))}
                  {shownOfficialExternal.map((p) => row(p.plugin_id, p, true))}
                </>
              ) : null}
              {groupTitle("第三方", shownThirdParty.length)}
              {shownThirdParty.length > 0 ? (
                shownThirdParty.map((p) => row(p.plugin_id, p, true))
              ) : (
                <p className="px-2.5 pb-2 text-caption text-ink-disabled">
                  {query.trim() ? "没有匹配的已安装插件" : "点右上角「安装插件」上传 zip"}
                </p>
              )}
              {groupTitle("服务", 1)}
              <button
                type="button"
                onClick={() => setSelected(MCP_KEY)}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors",
                  activeKey === MCP_KEY ? "bg-sea-subtle text-sea" : "hover:bg-paper-2",
                )}
              >
                <div
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded",
                    activeKey === MCP_KEY
                      ? "bg-sea/15 text-sea"
                      : "bg-paper-2 text-ink-soft",
                  )}
                >
                  <Server className="h-3.5 w-3.5" strokeWidth={2} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-small font-medium">MCP 服务</div>
                  <div className="truncate text-caption text-ink-tertiary">
                    {mcp?.connected
                      ? `${mcp.servers.length} 个已连接`
                      : mcp?.configured
                        ? "未连上"
                        : "未配置"}
                  </div>
                </div>
              </button>
            </>
          )}
        </aside>

        {/* 右：详情 */}
        <section className="min-w-0 flex-1 overflow-y-auto scroll-thin rounded-lg border border-line-light bg-paper">
          {activeKey === MCP_KEY ? (
            mcpDetail()
          ) : current ? (
            detail(current, current.source === "external")
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-center">
              <div>
                <Plug className="mx-auto h-6 w-6 text-ink-disabled" strokeWidth={2} />
                <p className="mt-2 text-small text-ink-tertiary">
                  左边选一个插件看详情
                </p>
              </div>
            </div>
          )}
        </section>
      </div>

      {errors.length > 0 ? (
        <div className="mt-3 rounded-md border border-danger/25 bg-danger-soft px-3 py-2">
          <p className="flex items-center gap-1.5 text-caption font-medium text-danger">
            <TriangleAlert className="h-3.5 w-3.5" strokeWidth={2} />
            加载问题（{errors.length}）
          </p>
          <ul className="mt-1 space-y-0.5">
            {errors.map((item, i) => (
              <li key={i} className="text-caption text-danger break-all">
                {item.plugin_id || item.server_id || "*"}：{item.error}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <PauseDialog open={pause} close={() => setPause(false)} confirm={() => void toggle("tcn", false)} />
      {/* 卸载确认：用项目里的 AlertDialog，不用浏览器原生 confirm */}
      <AlertDialog
        open={uninstallTarget !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setUninstallTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              卸载「{uninstallTarget?.name || uninstallTarget?.plugin_id}」？
            </AlertDialogTitle>
            <AlertDialogDescription>
              代码目录会被删掉，它自己的 data/ 目录保留（卷子、配置这些不会丢）。
              以后想再装，重新上传 zip 就行。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy !== null}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                if (uninstallTarget) void uninstall(uninstallTarget)
              }}
              disabled={busy !== null}
              className="bg-danger text-white hover:bg-danger/90"
            >
              {busy !== null ? "卸载中…" : "卸载"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  )
}
