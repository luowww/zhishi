import { useEffect, useState } from "react"
import { NavLink, useLocation, useNavigate } from "react-router-dom"
import {
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Puzzle,
  Search,
  Settings,
  Sun,
} from "lucide-react"
import { useTheme } from "next-themes"
import { isNavSectionActive, navGroups } from "@/data/nav"
import { getCachedPluginNav, refreshPluginNav } from "@/features/settings/pluginNavCache"
import { PLUGINS_CHANGED_EVENT } from "@/features/settings/pluginEvents"
import type { PluginNavResult } from "@/features/settings/pluginNav"
import { useUI } from "@/context/UIContext"
import { BRAND_CONFIG } from "@/lib/brand"
import { cn } from "@/lib/utils"
import { CloudSyncPill } from "./CloudSyncPill"
import type { NavItem } from "@/types"

function SidebarNavItem({
  item,
  collapsed,
  onNavigate,
}: {
  item: NavItem
  collapsed: boolean
  onNavigate: () => void
}) {
  const { pathname } = useLocation()
  const active = isNavSectionActive(item.to, pathname)

  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      aria-label={collapsed ? item.label : undefined}
      title={collapsed ? item.label : undefined}
      className={cn(
        "group relative flex h-9 w-full items-center gap-2.5 overflow-hidden rounded-[10px] px-3 text-[14px] transition-[color,background-color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy select-none outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sea/35 active:scale-[0.985] motion-reduce:active:scale-100",
        active
          ? "bg-active-nav font-medium text-ink"
          : "font-normal text-ink-soft can-hover:hover:bg-hover-soft can-hover:hover:text-ink",
      )}
    >
      <item.icon
        className={cn(
          "h-[16px] w-[16px] shrink-0 transition-colors",
          active ? "text-sea" : "text-ink-soft group-hover:text-ink",
        )}
        strokeWidth={active ? 1.9 : 1.7}
      />
      <span
        className={cn(
          "motion-slide-label w-[184px] shrink-0 truncate transition-[opacity,transform] ease-out-snappy",
          collapsed
            ? "pointer-events-none -translate-x-1 opacity-0 [transition-duration:var(--dur-tab-switch)]"
            : "translate-x-0 opacity-100 [transition-delay:45ms] [transition-duration:var(--dur-press-release)]",
        )}
      >
        {item.label}
      </span>
    </NavLink>
  )
}

/**
 * 桌面端 254px 无框暖石侧栏（02.05.03 冻结规范）：
 * - 6 个纯 2 字主入口：今日 / 资料 / 刷题 / 笔记 / 学情 / 插件
 * - 若已启用带独立页面的插件，下方动态渲染「插件页面」分组（最多 5 项 + 更多）
 * - Tina 伴读仅由右上角（及 Ctrl+J）呼出，左侧栏不重复放置
 */
export function Sidebar({ forceCollapsed = false }: { forceCollapsed?: boolean }) {
  const { sidebarCollapsed: preferredCollapsed, toggleSidebar, setSidebarCollapsed, setMobileMenuOpen } = useUI()
  const sidebarCollapsed = forceCollapsed || preferredCollapsed
  const { resolvedTheme, setTheme } = useTheme()
  const navigate = useNavigate()
  const isDark = resolvedTheme === "dark"
  const isElectron =
    typeof window !== "undefined" &&
    Boolean((window as unknown as { zhishi?: { isElectron?: boolean } }).zhishi?.isElectron)
  const [pluginNav, setPluginNav] = useState<PluginNavResult | null>(() => getCachedPluginNav())

  const handleNavClick = () => {
    setMobileMenuOpen(false)
    if (typeof window !== "undefined" && window.innerWidth >= 768 && window.innerWidth < 1200) {
      setSidebarCollapsed(true)
    }
  }

  // 全局 Ctrl/Cmd + K 快捷键直达资料搜索并聚焦输入框（0ms 即时响应）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        navigate("/library?focus=search")
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [navigate])

  // 动态同步已启用插件的自定义页面（沿用 0.4.0 缓存 + 变更事件 + focus 刷新）
  useEffect(() => {
    let cancelled = false
    const refresh = () => {
      void refreshPluginNav().then((next) => {
        if (!cancelled && next) setPluginNav(next)
      })
    }
    refresh()
    window.addEventListener("focus", refresh)
    window.addEventListener(PLUGINS_CHANGED_EVENT, refresh)
    return () => {
      cancelled = true
      window.removeEventListener("focus", refresh)
      window.removeEventListener(PLUGINS_CHANGED_EVENT, refresh)
    }
  }, [])

  const navItems = navGroups.flatMap((g) => g.items)
  const pluginItems = pluginNav?.items ?? []
  const pluginTotal = pluginNav?.total ?? 0

  return (
    <aside
      data-no-tip
      className={cn(
        "relative z-30 flex h-full max-h-full shrink-0 flex-col overflow-hidden bg-transparent px-2.5 pb-3.5 pt-3 select-none transition-[width] ease-fluid",
        sidebarCollapsed
          ? "w-[60px] [transition-duration:var(--dur-panel-close)]"
          : "w-[254px] [transition-duration:var(--dur-panel-open)]",
      )}
    >
      {/* 顶部品牌标题 + 快速导入(+) + 折叠钮 */}
      <div className="mb-3 flex h-7 shrink-0 items-center px-1.5">
        <div
          inert={sidebarCollapsed}
          className={cn(
            "min-w-0 flex-1 overflow-hidden transition-opacity ease-out-snappy [transition-duration:var(--dur-tab-switch)]",
            sidebarCollapsed ? "opacity-0" : "opacity-100",
          )}
        >
          <button
            type="button"
            onClick={() => {
              handleNavClick()
              navigate("/")
            }}
            className="whitespace-nowrap rounded-lg py-0.5 text-[15.5px] font-semibold tracking-[-0.015em] text-ink transition-opacity hover:opacity-80"
          >
            {BRAND_CONFIG.name}
          </button>
        </div>

        <div className="flex shrink-0 items-center">
          <div
            inert={sidebarCollapsed}
            className={cn(
              "overflow-hidden transition-[max-width,opacity] ease-fluid",
              sidebarCollapsed
                ? "max-w-0 opacity-0 [transition-duration:var(--dur-panel-close)]"
                : "max-w-8 opacity-100 [transition-duration:var(--dur-panel-open)]",
            )}
          >
            <button
              type="button"
              onClick={() => {
                handleNavClick()
                navigate("/knowledge/upload")
              }}
              title="导入资料或试卷"
              aria-label="导入资料"
              className="mr-1 flex h-7 w-7 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink active:scale-95"
            >
              <Plus className="h-[16px] w-[16px]" strokeWidth={1.85} />
            </button>
          </div>
          {!isElectron && (
            <button
              type="button"
              onClick={toggleSidebar} disabled={forceCollapsed}
              aria-label={sidebarCollapsed ? "展开侧边栏" : "折叠侧边栏"}
              title={sidebarCollapsed ? "展开侧边栏" : "折叠侧边栏"}
              className="hidden h-7 w-7 items-center justify-center rounded-[10px] text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink focus-visible:ring-2 focus-visible:ring-sea/35 md:flex"
            >
              {sidebarCollapsed ? (
                <PanelLeftOpen className="h-[15.5px] w-[15.5px]" strokeWidth={1.75} />
              ) : (
                <PanelLeftClose className="h-[15.5px] w-[15.5px]" strokeWidth={1.75} />
              )}
            </button>
          )}
        </div>
      </div>

      {/* Notion 式 34px 轻搜索胶囊（折叠态保留等高搜索图标位，消除下方导航行垂直跳动） */}
      <button
        type="button"
        onClick={() => {
          handleNavClick()
          navigate("/library?focus=search")
        }}
        title={sidebarCollapsed ? "搜索资料（Ctrl+K）" : undefined}
        aria-label="搜索资料"
        className={cn(
          "mb-3.5 flex h-[34px] shrink-0 items-center overflow-hidden rounded-[10px] border border-line-light bg-surface/75 text-[13px] text-ink-disabled transition-[width,background-color,border-color,color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy hover:bg-surface hover:text-ink-soft active:scale-[0.985] motion-reduce:active:scale-100",
          sidebarCollapsed ? "w-[40px] px-[12px]" : "w-full px-2.5",
        )}
      >
        <Search className="h-[14px] w-[14px] shrink-0" strokeWidth={1.75} />
        <span
          aria-hidden={sidebarCollapsed}
          className={cn(
            "ml-2 flex w-[184px] shrink-0 items-center justify-between whitespace-nowrap transition-[opacity,transform] ease-out-snappy motion-reduce:translate-x-0",
            sidebarCollapsed
              ? "pointer-events-none -translate-x-1 opacity-0 [transition-duration:90ms] [transition-delay:0ms]"
              : "translate-x-0 opacity-100 [transition-duration:160ms] [transition-delay:45ms]",
          )}
        >
          <span>搜索资料</span>
          <span className="rounded bg-hover-soft px-1.5 py-[1px] font-mono text-[10.5px] text-ink-disabled">
            Ctrl+K
          </span>
        </span>
      </button>

      {/* 6 大纯 2 字主导航 + 动态已启用插件页面 */}
      <nav aria-label="主导航" className="ios-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="space-y-0.5">
          {navItems.map((item) => (
            <SidebarNavItem
              key={item.to}
              item={item}
              collapsed={sidebarCollapsed}
              onNavigate={handleNavClick}
            />
          ))}
        </div>

        {pluginItems.length > 0 && (
          <div className="mt-4 border-t border-line-light pt-3">
            <div
              aria-hidden={sidebarCollapsed}
              className={cn(
                "overflow-hidden whitespace-nowrap px-2.5 text-[11px] font-medium text-ink-disabled transition-[max-height,opacity] ease-fluid",
                sidebarCollapsed
                  ? "max-h-0 opacity-0 [transition-duration:var(--dur-panel-close)]"
                  : "max-h-6 opacity-100 [transition-duration:var(--dur-panel-open)]",
              )}
            >
              <div className="pb-1.5">插件页面</div>
            </div>
            <div className="space-y-0.5">
              {pluginItems.map((entry) => (
                <SidebarNavItem
                  key={entry.key}
                  item={{ label: entry.label, to: entry.to, icon: entry.icon }}
                  collapsed={sidebarCollapsed}
                  onNavigate={handleNavClick}
                />
              ))}
              {pluginTotal > pluginItems.length && (
                <SidebarNavItem
                  item={{ label: "更多", to: "/plugins", icon: Puzzle }}
                  collapsed={sidebarCollapsed}
                  onNavigate={handleNavClick}
                />
              )}
            </div>
          </div>
        )}
      </nav>

      {/* 底部账号同步状态 + 明暗切换 + 设置 */}
      <div
        className={cn(
          "mt-auto shrink-0 border-t border-line-light pt-2.5",
          sidebarCollapsed ? "flex flex-col items-center gap-1.5" : "flex items-center gap-1",
        )}
      >
        <CloudSyncPill collapsed={sidebarCollapsed} onNavigate={handleNavClick} />
        <button
          type="button"
          onClick={() => setTheme(isDark ? "light" : "dark")}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink focus-visible:ring-2 focus-visible:ring-sea/35"
          aria-label={isDark ? "切换到浅色模式" : "切换到深色模式"}
          title={isDark ? "切换到浅色模式" : "切换到深色模式"}
        >
          {isDark ? <Sun className="h-[15.5px] w-[15.5px]" strokeWidth={1.75} /> : <Moon className="h-[15.5px] w-[15.5px]" strokeWidth={1.75} />}
        </button>
        <NavLink
          to="/settings"
          onClick={handleNavClick}
          title="设置"
          aria-label="设置"
          className={({ isActive }) =>
            cn(
              "flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] transition-colors focus-visible:ring-2 focus-visible:ring-sea/35",
              isActive
                ? "bg-active-nav text-ink"
                : "text-ink-soft hover:bg-hover-soft hover:text-ink",
            )
          }
        >
          <Settings className="h-[15.5px] w-[15.5px]" strokeWidth={1.75} />
        </NavLink>
      </div>
    </aside>
  )
}
