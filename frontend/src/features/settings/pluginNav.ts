/**
 * 插件页面 → 侧栏导航条目（纯函数，无 React / 无请求，便于单测）。
 *
 * 数据来源只有一处：``systemApi.getPlugins()``（``GET /api/v1/system/plugins``）
 * 里每个插件的 ``pages`` 摘要（``{name, title, icon}``）。侧栏不需要、
 * 也不应该为了一个入口去拉完整页面树（组件树走 ``/api/v1/plugins-ui/pages/...``）。
 *
 * 规则概要（详见 docs/plugins/plugin-nav.md）：
 * 1. 只保留「启用且没有加载失败」的插件；一个页面 = 一个条目；
 * 2. 官方（builtin）在前、外部插件在后；同来源按插件名（再按 id）排，
 *    同一插件内保持页面声明顺序；
 * 3. 同名页面（同插件内重复声明）按 pluginId + pageName 去重；
 * 4. 默认最多返回 5 个条目，超出部分由 Sidebar 的「更多」入口兜底；
 * 5. 图标名走白名单映射，未知/非法 icon 一律回退到默认 Puzzle。
 */

import {
  BarChart3,
  BookOpen,
  Calendar,
  Check,
  FileText,
  Gamepad2,
  Globe,
  Headphones,
  Home,
  LayoutGrid,
  List,
  MessageSquare,
  NotebookPen,
  Play,
  Puzzle,
  Repeat,
  Search,
  Settings,
  Star,
  Table2,
  Zap,
  type LucideIcon,
} from "lucide-react"

import { isSafePluginId, type PluginItem, type PluginPageSummary, type PluginsStatus } from "@/lib/api"

/** 侧栏「插件页面」分组最多显示几个页面（多余的进「更多」→ /plugins） */
export const PLUGIN_NAV_MAX_ITEMS = 5

/** 未知 icon 的默认图标（与「插件」入口同一套视觉语言） */
export const DEFAULT_PLUGIN_PAGE_ICON: LucideIcon = Puzzle

/** 插件 page.icon 白名单 → lucide 图标。只收已知名字，未知一律回退。 */
const PLUGIN_PAGE_ICONS: Readonly<Record<string, LucideIcon>> = {
  book: BookOpen,
  layout: LayoutGrid,
  check: Check,
  repeat: Repeat,
  list: List,
  table: Table2,
  chart: BarChart3,
  stats: BarChart3,
  file: FileText,
  note: NotebookPen,
  notes: NotebookPen,
  calendar: Calendar,
  play: Play,
  search: Search,
  globe: Globe,
  star: Star,
  home: Home,
  settings: Settings,
  chat: MessageSquare,
  puzzle: Puzzle,
  zap: Zap,
  headphones: Headphones,
  audio: Headphones,
  listening: Headphones,
  gamepad: Gamepad2,
  game: Gamepad2,
  wordbook: BookOpen,
  english: BookOpen,
}

/** 页面名与后端 ``PAGE_NAME_RE`` 对齐：小写字母开头，1–64 位。 */
const PAGE_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/

export type PluginNavSource = "builtin" | "external"
export type PluginNavGroup = "plugins" | "main" | "learning"

/** 一个可点击的插件页面导航条目 */
export type PluginNavEntry = {
  /** 稳定 React key / 去重键：``pluginId::pageName`` */
  key: string
  pluginId: string
  /** 插件展示名（缺省回退 plugin_id） */
  pluginName: string
  pageName: string
  /** 页面标题（缺省回退 pageName） */
  pageTitle: string
  /** 侧栏显示名：插件名 + 页面 title（两者重复时只显示一次） */
  label: string
  icon: LucideIcon
  /** 点击跳转路由：``/plugins/{pluginId}/page/{pageName}`` */
  to: string
  source: PluginNavSource
  /** 页面声明的侧栏分组，默认 plugins */
  group: PluginNavGroup
}

export type PluginNavResult = {
  /** 截断后的条目（最多 ``limit`` 个） */
  items: PluginNavEntry[]
  /** 截断前条目总数；``total > items.length`` 时侧栏显示「更多」 */
  total: number
}

/** `book`/`layout`/... → lucide 图标；未知/空/非法值回退默认图标。 */
export function pluginPageIcon(name: unknown): LucideIcon {
  if (typeof name !== "string") return DEFAULT_PLUGIN_PAGE_ICON
  const key = name.trim().toLowerCase()
  if (!key) return DEFAULT_PLUGIN_PAGE_ICON
  return PLUGIN_PAGE_ICONS[key] ?? DEFAULT_PLUGIN_PAGE_ICON
}

/**
 * 插件页面路由。`encodeURIComponent` 只负责 URL 编码（空格/中文/`/` 等），
 * **不负责**拦 `..` 之类的路径穿越——那由上游 `isSafePluginId` + `PAGE_NAME_RE`
 * 白名单完成；单独复用本函数时调用方必须先自行过滤合法 id/页面名。
 */
export function pluginPagePath(pluginId: string, pageName: string): string {
  return `/plugins/${encodeURIComponent(pluginId)}/page/${encodeURIComponent(pageName)}`
}

/**
 * 侧栏显示名：优先「插件名 · 页面标题」。
 * - 插件名缺失 → 只显示页面标题；
 * - 页面标题缺失 → 只显示插件名；
 * - 页面标题已经包含插件名（或与其相同）→ 不再重复拼接。
 */
export function pluginPageLabel(pluginName: string, pageTitle: string): string {
  const plugin = pluginName.trim()
  const title = pageTitle.trim()
  if (!plugin) return title
  if (!title) return plugin
  if (title === plugin || title.includes(plugin)) return title
  return `${plugin} · ${title}`
}

export function isCorePlugin(plugin: Pick<PluginItem, "plugin_id" | "tier">) {
  return plugin.plugin_id === "tcn" || plugin.tier === "core"
}

/** 插件是否可用（启用 + 没加载失败/被依赖阻塞）。 */
function isPluginUsable(plugin: PluginItem | null | undefined): plugin is PluginItem {
  if (!plugin) return false
  if (isCorePlugin(plugin) || plugin.nav_hidden || !isSafePluginId(plugin.plugin_id)) return false
  // enabled=false 明确停用；老版本后端可能不带 enabled 字段 → 视为可用
  if (plugin.enabled === false) return false
  // failed=加载失败；blocked=依赖缺失被跳过 —— 这两种都没有可打开的页面
  if (plugin.state === "failed" || plugin.state === "blocked") return false
  return true
}

function pluginDisplayName(plugin: PluginItem): string {
  const name = typeof plugin.name === "string" ? plugin.name.trim() : ""
  return name || plugin.plugin_id
}

/** 页面摘要按后端声明顺序，最多 20 个（后端已限制，这里只做防御性遍历）。 */
function pluginPages(plugin: PluginItem): PluginPageSummary[] {
  return Array.isArray(plugin.pages) ? plugin.pages : []
}

function sourceRank(source: PluginNavSource): number {
  return source === "builtin" ? 0 : 1
}

function comparePlugins(
  a: { source: PluginNavSource; plugin: PluginItem; order: number },
  b: { source: PluginNavSource; plugin: PluginItem; order: number },
): number {
  const bySource = sourceRank(a.source) - sourceRank(b.source)
  if (bySource !== 0) return bySource
  const byName = pluginDisplayName(a.plugin).localeCompare(pluginDisplayName(b.plugin), "zh-CN")
  if (byName !== 0) return byName
  const byId = a.plugin.plugin_id.localeCompare(b.plugin.plugin_id)
  if (byId !== 0) return byId
  // 同名同 id 理论上不存在；保留 API 顺序让结果稳定
  return a.order - b.order
}

/**
 * 从插件状态生成侧栏导航条目。
 *
 * 纯函数：同样的输入一定得到同样的输出（不读时间/随机数/DOM）。
 * 排序：builtin 优先 → 插件名 → 插件 id → 页面声明顺序。
 * 上限：默认 ``PLUGIN_NAV_MAX_ITEMS``（5）；``total`` 始终是截断前数量。
 */
function pageGroup(page: PluginPageSummary | null | undefined): PluginNavGroup {
  const raw = typeof page?.nav === "string" ? page.nav.trim() : ""
  return raw === "main" || raw === "learning" ? raw : "plugins"
}

export function buildPluginNavEntries(
  status: PluginsStatus | null | undefined,
  limit: number = PLUGIN_NAV_MAX_ITEMS,
): PluginNavResult {
  const pool: Array<{ source: PluginNavSource; plugin: PluginItem; order: number }> = []
  const add = (source: PluginNavSource, plugins: PluginItem[] | null | undefined) => {
    if (!Array.isArray(plugins)) return
    for (const plugin of plugins) {
      if (!isPluginUsable(plugin)) continue
      pool.push({ source, plugin, order: pool.length })
    }
  }
  add("builtin", status?.builtin)
  add("external", status?.external)
  pool.sort(comparePlugins)

  const all: PluginNavEntry[] = []
  const seen = new Set<string>()
  for (const { source, plugin } of pool) {
    const pluginName = pluginDisplayName(plugin)
    const validPages = pluginPages(plugin).filter((page) =>
      PAGE_NAME_RE.test(typeof page?.name === "string" ? page.name.trim() : ""),
    )
    if (validPages.length === 0) continue
    // 英语插件对外只保留一个侧栏入口，内部 听力/生词本/背单词 由 PluginPage 顶部 tab 切换。
    // 其它插件仍按页面逐个展示，避免把不同插件的能力强行塞进同一个入口。
    const pagesToShow = plugin.plugin_id === "english" ? validPages.slice(0, 1) : validPages
    for (const page of pagesToShow) {
      const pageName = String(page.name).trim()
      const key = `${plugin.plugin_id}::${pageName}`
      if (seen.has(key)) continue
      seen.add(key)
      const pageTitle =
        typeof page?.title === "string" && page.title.trim() ? page.title.trim() : pageName
      all.push({
        key,
        pluginId: plugin.plugin_id,
        pluginName,
        pageName,
        pageTitle,
        label: plugin.plugin_id === "english" ? pluginName : pluginPageLabel(pluginName, pageTitle),
        icon: pluginPageIcon(page?.icon),
        to: pluginPagePath(plugin.plugin_id, pageName),
        source,
        group: pageGroup(page),
      })
    }
  }

  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : PLUGIN_NAV_MAX_ITEMS
  return { items: all.slice(0, max), total: all.length }
}
