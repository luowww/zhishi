import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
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
import {
  systemApi,
  type MarketPlugin,
  type PluginItem,
  type PluginLogLine,
  type PluginsStatus,
} from "@/lib/api"
import { cn } from "@/lib/utils"

/** MCP 服务在左栏的伪插件 id（它不是插件，但要在同一个界面里看） */
const MCP_KEY = "__mcp__"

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
  const [status, setStatus] = useState<PluginsStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  /** 待确认卸载的插件（用 AlertDialog，不用浏览器原生 confirm） */
  const [uninstallTarget, setUninstallTarget] = useState<PluginItem | null>(null)
  /** 当前插件的设置值（key → value），打开详情时拉一次 */
  const [configValues, setConfigValues] = useState<Record<string, unknown>>({})
  const [configSaving, setConfigSaving] = useState(false)
  /** 插件运行日志（P1）：切插件时拉一次，可手动刷新 */
  const [logLines, setLogLines] = useState<PluginLogLine[]>([])
  const [logsLoading, setLogsLoading] = useState(false)
  /** 插件市场：检索 + 一键安装 */
  const [marketOpen, setMarketOpen] = useState(true)
  const [marketQuery, setMarketQuery] = useState("")
  const [marketItems, setMarketItems] = useState<MarketPlugin[]>([])
  const [marketLoading, setMarketLoading] = useState(false)
  const [marketError, setMarketError] = useState<string | null>(null)
  const [marketInstalling, setMarketInstalling] = useState<string | null>(null)
  /** 已安装列表的本地筛选（与市场搜索是两回事） */
  const [query, setQuery] = useState("")
  const fileRef = useRef<HTMLInputElement | null>(null)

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

  const loadMarket = useCallback(async (query?: string) => {
    setMarketLoading(true)
    setMarketError(null)
    try {
      const res = await systemApi.getMarketPlugins(query)
      setMarketItems(res.plugins || [])
      if (!res.configured) setMarketError(res.error || "插件市场未配置")
    } catch (err) {
      setMarketItems([])
      setMarketError(err instanceof Error ? err.message : "插件市场加载失败")
    } finally {
      setMarketLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadMarket()
  }, [loadMarket])

  const installFromMarket = async (pluginId: string, version?: string) => {
    setMarketInstalling(pluginId)
    try {
      const res = await systemApi.installFromMarket(pluginId, version)
      if (res.state && res.state !== "ready") {
        toast.error(`已安装但未加载：${res.state_reason || res.state}`)
      } else {
        toast.success(`已安装 ${pluginId} ${res.version ? `v${res.version}` : ""}`)
      }
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "安装失败")
    } finally {
      setMarketInstalling(null)
    }
  }

  const builtin = status?.builtin ?? []
  const external = status?.external ?? []
  const mcp = status?.mcp
  const errors = status?.errors ?? []
  const all = useMemo(() => [...builtin, ...external], [builtin, external])

  const matches = (plugin: PluginItem, keyword: string) => {
    const q = keyword.trim().toLowerCase()
    if (!q) return true
    const haystack = [plugin.name, plugin.plugin_id, plugin.description, plugin.author]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
    return haystack.includes(q)
  }
  const shownBuiltin = useMemo(
    () => builtin.filter((p) => matches(p, query)),
    [builtin, query],
  )
  const shownExternal = useMemo(
    () => external.filter((p) => matches(p, query)),
    [external, query],
  )

  // 默认选中第一个；选中的插件被卸载了就回落到第一个
  const current = useMemo(() => {
    if (selected === MCP_KEY) return null
    const pool = [...shownBuiltin, ...shownExternal]
    return all.find((p) => p.plugin_id === selected) ?? pool[0] ?? all[0] ?? null
  }, [all, shownBuiltin, shownExternal, selected])
  const activeKey = selected === MCP_KEY ? MCP_KEY : current?.plugin_id ?? null

  // 切到某个插件时拉它的设置（内置插件没有 plugin.json，后端返回空声明）
  // 切到某个插件时拉一次运行日志（排障用）
  useEffect(() => {
    const pluginId = current?.plugin_id
    if (!pluginId) {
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
    if (!pluginId || !current?.settings?.length) {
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
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存设置失败")
    } finally {
      setConfigSaving(false)
    }
  }

  const toggle = async (pluginId: string, enabled: boolean) => {
    setBusy(pluginId)
    try {
      setStatus(await systemApi.setPluginEnabled(pluginId, enabled))
      toast.success(enabled ? "插件已启用" : "插件已停用")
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
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重载失败")
    } finally {
      setBusy(null)
    }
  }

  const install = async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".zip")) {
      toast.error("只接受 .zip 插件包")
      return
    }
    setInstalling(true)
    try {
      const res = await systemApi.installPlugin(file)
      toast.success(res.install?.message || "安装成功")
      const failed = (res.errors || []).find(
        (e) => e.plugin_id === res.install?.plugin_id,
      )
      if (failed) toast.error(`但加载失败：${failed.error}`)
      if (res.install?.plugin_id) setSelected(res.install.plugin_id)
      await load()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "安装失败")
    } finally {
      setInstalling(false)
    }
  }

  const uninstall = async (plugin: PluginItem) => {
    setUninstallTarget(null)
    setBusy(plugin.plugin_id)
    try {
      await systemApi.uninstallPlugin(plugin.plugin_id)
      toast.success("已卸载")
      setSelected(null)
      await load()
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
          {isExternal ? (
            <PackagePlus className="h-3.5 w-3.5" strokeWidth={2} />
          ) : (
            <Puzzle className="h-3.5 w-3.5" strokeWidth={2} />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-small font-medium">
              {plugin.name || plugin.plugin_id}
            </span>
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
    return (
      <div className="p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-sea-subtle text-sea">
            {isExternal ? (
              <PackagePlus className="h-5 w-5" strokeWidth={2} />
            ) : (
              <Puzzle className="h-5 w-5" strokeWidth={2} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-[19px] font-semibold text-ink-primary">
                {plugin.name || plugin.plugin_id}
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
              {/* 来源按「谁开发的」说：官方 = 随主程序一起发布，第三方 = 自己装进来的 */}
              <Badge variant="neutral" size="sm">
                {isExternal ? "第三方" : "官方"}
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
            {isExternal ? null : (
              <p className="mt-0.5 text-caption text-ink-disabled">
                随主程序发布，不用安装；可以停用，或到服务器上改 config.yml
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Switch
              checked={plugin.enabled ?? false}
              disabled={busy !== null || installing}
              onCheckedChange={(next) => void toggle(plugin.plugin_id, next)}
              aria-label={`${plugin.name || plugin.plugin_id} 开关`}
            />
            {isExternal ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy !== null || installing}
                onClick={() => setUninstallTarget(plugin)}
                className="text-ink-tertiary hover:text-danger"
              >
                <Trash2 className="w-3.5 h-3.5 mr-1" strokeWidth={2} />
                卸载
              </Button>
            ) : null}
          </div>
        </div>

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
        subtitle="按领域扩展 Tina 的能力：发音、词典、判题器、复习算法……"
      />

      {/* 顶上一行：占位搜索框 + 安装 / 重新加载 */}
      <div className="flex items-center gap-2 pb-3">
        <div className="flex-1">
          <SearchInput
            placeholder="搜索已安装插件"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => fileRef.current?.click()}
          disabled={installing}
        >
          {installing ? (
            <RefreshCw className="w-3.5 h-3.5 mr-1 animate-spin" strokeWidth={2} />
          ) : (
            <PackagePlus className="w-3.5 h-3.5 mr-1" strokeWidth={2} />
          )}
          {installing ? "安装中…" : "安装插件"}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => void reload()} disabled={busy === "*"}>
          <RefreshCw
            className={cn("w-3.5 h-3.5 mr-1", busy === "*" && "animate-spin")}
            strokeWidth={2}
          />
          重新加载
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ""
            if (file) void install(file)
          }}
        />
      </div>

      {/* 插件市场：检索 + 一键安装（市场服务器是独立部署的） */}
      <section className="mb-3 rounded-lg border border-line-light bg-paper p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-caption font-medium uppercase tracking-wider text-ink-disabled">
            插件市场
          </h3>
          <div className="flex items-center gap-2">
            <input
              className="h-7 w-48 rounded-md border border-line bg-paper px-2 text-caption text-ink-primary focus:outline-none focus:border-primary/50"
              placeholder="搜索市场插件（回车）"
              value={marketQuery}
              onChange={(e) => setMarketQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void loadMarket(marketQuery.trim())
              }}
            />
            <Button variant="ghost" size="sm" onClick={() => setMarketOpen((v) => !v)}>
              {marketOpen ? "收起" : "展开"}
            </Button>
          </div>
        </div>

        {marketOpen ? (
          <div className="mt-2">
            {marketLoading ? (
              <p className="text-caption text-ink-tertiary">正在连市场…</p>
            ) : marketError ? (
              <p className="text-caption text-danger">{marketError}</p>
            ) : marketItems.length === 0 ? (
              <p className="text-caption text-ink-disabled">市场里还没有上架插件</p>
            ) : (
              <ul className="max-h-40 space-y-1 overflow-y-auto">
                {marketItems.map((item) => (
                  <li
                    key={item.plugin_id}
                    className="flex items-center justify-between gap-3 rounded-md border border-line-light px-2 py-1.5"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-small text-ink-primary">
                        {item.name || item.plugin_id}
                        {item.latest_version ? (
                          <span className="ml-1 text-caption text-ink-tertiary">
                            v{item.latest_version}
                          </span>
                        ) : null}
                      </p>
                      <p className="truncate text-caption text-ink-tertiary">
                        {item.summary || item.plugin_id}
                      </p>
                    </div>
                    {(() => {
                      const installed = all.find((p) => p.plugin_id === item.plugin_id)
                      const sameVersion =
                        installed && item.latest_version && installed.version === item.latest_version
                      return (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={marketInstalling === item.plugin_id || Boolean(sameVersion)}
                          onClick={() =>
                            void installFromMarket(item.plugin_id, item.latest_version || undefined)
                          }
                        >
                          {marketInstalling === item.plugin_id
                            ? "安装中…"
                            : sameVersion
                              ? "已安装"
                              : installed
                                ? "更新"
                                : "安装"}
                        </Button>
                      )
                    })()}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </section>

      <div className="flex h-[calc(100vh-230px)] min-h-[460px] gap-3">
        {/* 左：插件列表 */}
        <aside className="w-[260px] shrink-0 overflow-y-auto scroll-thin rounded-lg border border-line-light bg-paper p-1.5">
          {loading ? (
            <p className="px-2.5 py-4 text-small text-ink-tertiary">加载中…</p>
          ) : shownBuiltin.length + shownExternal.length === 0 && !mcp ? (
            <p className="px-2.5 py-4 text-small text-ink-tertiary">还没有插件</p>
          ) : (
            <>
              {shownBuiltin.length > 0 ? (
                <>
                  {groupTitle("官方", shownBuiltin.length)}
                  {shownBuiltin.map((p) => row(p.plugin_id, p, false))}
                </>
              ) : null}
              {groupTitle("第三方", shownExternal.length)}
              {shownExternal.length > 0 ? (
                shownExternal.map((p) => row(p.plugin_id, p, true))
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
