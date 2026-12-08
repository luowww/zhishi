import { useEffect, useMemo, useState, type MouseEvent } from "react"
import { NavLink, useLocation, useNavigate } from "react-router-dom"
import { ChevronLeft, MoreHorizontal, Trash2 } from "lucide-react"
import { navGroups, remainingCrisisPages } from "@/data/nav"
import { useUI } from "@/context/UIContext"
import { useAuth } from "@/context/AuthContext"
import { useTinaCrisis } from "@/context/TinaCrisisContext"
import type { PluginNavResult } from "@/features/settings/pluginNav"
import { getCachedPluginNav, refreshPluginNav } from "@/features/settings/pluginNavCache"
import { PLUGINS_CHANGED_EVENT } from "@/features/settings/pluginEvents"
import { cn } from "@/lib/utils"
import { TinaFireworks } from "./TinaFireworks"
import { AppLogo } from "./AppLogo"
import type { NavItem } from "@/types"

/** 侧栏分组：在 navGroups 基础上插入动态「插件页面」分组 */
type SidebarGroup = {
  key: string
  title: string
  items: NavItem[]
  /** 是否参与 Tina 危机彩蛋的隐藏/删除（插件页面入口不参与） */
  deletable: boolean
}

/** 在「个人」分组之前插入插件页面分组；没有页面时不插入。 */
function mergePluginGroup(base: SidebarGroup[], pluginItems: NavItem[]): SidebarGroup[] {
  if (pluginItems.length === 0) return base
  const personalIndex = base.findIndex((group) => group.title === "个人")
  const pluginGroup: SidebarGroup = {
    key: "plugin-pages",
    title: "插件页面",
    items: pluginItems,
    deletable: false,
  }
  if (personalIndex < 0) return [...base, pluginGroup]
  return [...base.slice(0, personalIndex), pluginGroup, ...base.slice(personalIndex)]
}

const EMPTY_PLUGIN_NAV: PluginNavResult = { items: [], total: 0 }

function SidebarNavItem({
  item,
  collapsed,
  onNavigate,
  showTrash,
  onDelete,
}: {
  item: NavItem
  collapsed: boolean
  onNavigate: () => void
  showTrash: boolean
  onDelete: () => void
}) {
  const { escaping, active } = useTinaCrisis()
  const isTina = item.to === "/chat"
  // 新版「对话优先」页 /tina 也归到侧栏的 Tina 一项，避免新页面没有选中态
  const { pathname } = useLocation()
  const alsoActive = item.to === "/chat" && pathname.startsWith("/tina")
  const locked = (active || escaping) && !isTina
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null)
  const [hovering, setHovering] = useState(false)
  const [poke, setPoke] = useState(0)

  const trackPointer = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!isTina) return
    setPointer({ x: e.clientX, y: e.clientY })
  }

  return (
    <div className={cn("flex items-center gap-0.5", collapsed && "flex-col")}>
      <NavLink
        to={item.to}
        end={item.end ?? item.to === "/"}
        onClick={(e) => {
          if (locked || escaping) {
            e.preventDefault()
            return
          }
          onNavigate()
        }}
        onMouseEnter={(e) => {
          if (!isTina) return
          trackPointer(e)
          setHovering(true)
          setPoke((n) => n + 1)
        }}
        onMouseMove={trackPointer}
        onMouseLeave={() => {
          if (!isTina) return
          setHovering(false)
        }}
        className={({ isActive }) => {
          const on = isActive || alsoActive
          return cn(
            "group relative flex items-center gap-3 rounded-[4px] px-3 h-10 text-body transition-all duration-150 min-w-0",
            collapsed ? "justify-center px-0 w-full" : "flex-1",
            locked && "cursor-not-allowed",
            isTina && on
              ? "bg-danger-soft text-danger font-medium"
              : on
                ? "bg-sea-subtle text-ink font-medium"
                : "text-ink-soft hover:bg-sea-subtle hover:text-ink",
          )
        }}
        title={collapsed ? item.label : undefined}
      >
        {({ isActive }) => {
          const on = isActive || alsoActive
          return (
          <>
            {on && !collapsed && (
              <span
                className={cn(
                  "absolute left-0 top-1/2 -translate-y-1/2 w-[2px] h-5",
                  isTina ? "bg-danger" : "bg-sea",
                )}
              />
            )}
            <item.icon
              className={cn(
                "w-[18px] h-[18px] shrink-0",
                isTina && on
                  ? "text-danger"
                  : on
                    ? "text-sea"
                    : "text-ink-disabled group-hover:text-sea",
              )}
              strokeWidth={2}
            />
            {!collapsed && (
              <span className={cn("truncate-1", isTina && on && "text-danger")}>
                {item.label}
              </span>
            )}
          </>
          )
        }}
      </NavLink>
      {showTrash && (
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            onDelete()
          }}
          className={cn(
            "shrink-0 rounded-[4px] flex items-center justify-center text-danger hover:bg-danger-soft transition-colors",
            collapsed ? "w-8 h-6" : "w-8 h-10",
          )}
          title={`删除${item.label}`}
          aria-label={`删除${item.label}`}
        >
          <Trash2 className="w-3.5 h-3.5" strokeWidth={2} />
        </button>
      )}
      {isTina && <TinaFireworks pointer={pointer} playing={hovering} poke={poke} />}
    </div>
  )
}

export function Sidebar() {
  const { sidebarCollapsed, toggleSidebar, setMobileMenuOpen } = useUI()
  const { user } = useAuth()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { active: crisis, deleted, hideControl, startEscape } = useTinaCrisis()
  const handleNavClick = () => setMobileMenuOpen(false)

  /**
   * 插件页面入口：初值取模块缓存（切页重挂载不闪），挂载后后台刷新；
   * 插件设置页/市场页完成启停、安装、卸载、重载后会派发 PLUGINS_CHANGED_EVENT，
   * 这里监听后立即刷新；window focus 作为兜底（别的标签页/设备改了插件）。
   * 失败静默——侧栏入口只是增强，不能因此让导航报错/白屏。
   */
  const [pluginNav, setPluginNav] = useState<PluginNavResult>(
    () => getCachedPluginNav() ?? EMPTY_PLUGIN_NAV,
  )

  useEffect(() => {
    let alive = true
    const apply = (next: PluginNavResult | null) => {
      // 卸载后不再 setState；失败（null）时保留当前/缓存条目
      if (alive && next) setPluginNav(next)
    }
    const refresh = () => {
      void refreshPluginNav().then(apply)
    }
    // 放到微任务里再拉：首帧先渲染缓存/固定导航，也让 effect 内不出现同步 setState
    queueMicrotask(refresh)

    const onFocus = () => refresh()
    const onPluginsChanged = () => refresh()
    window.addEventListener("focus", onFocus)
    window.addEventListener(PLUGINS_CHANGED_EVENT, onPluginsChanged)
    return () => {
      alive = false
      window.removeEventListener("focus", onFocus)
      window.removeEventListener(PLUGINS_CHANGED_EVENT, onPluginsChanged)
    }
  }, [])

  const groups = useMemo(() => {
    const base: SidebarGroup[] = navGroups.map((group, index) => ({
      key: `nav-${index}`,
      title: group.title,
      items: group.items,
      deletable: true,
    }))
    const pluginItems: NavItem[] = pluginNav.items.map((entry) => ({
      label: entry.label,
      to: entry.to,
      icon: entry.icon,
    }))
    // 超过上限才给「更多」；它只是去插件页，不算插件页面条目
    if (pluginNav.total > pluginItems.length) {
      pluginItems.push({ label: "更多", to: "/plugins", icon: MoreHorizontal, end: true })
    }
    return mergePluginGroup(base, pluginItems)
  }, [pluginNav])

  // 当前就在某个「已出现在侧栏」的插件页面上：别让「插件」一级入口再重复高亮
  const onVisiblePluginPage = pluginNav.items.some(
    (entry) => pathname === entry.to || pathname.startsWith(`${entry.to}/`),
  )

  const hideItem = (item: NavItem) => {
    const next = new Set(deleted)
    next.add(item.to)
    hideControl(item.to)
    handleNavClick()
    if (remainingCrisisPages(next).length === 0) {
      startEscape()
      navigate("/chat", { replace: true })
      return
    }
    navigate(`/chat?gone=${encodeURIComponent(item.label)}`)
  }

  return (
    <aside
      data-no-tip
      className={cn(
        "bg-paper border-r border-line-light flex flex-col shrink-0 h-dvh max-h-dvh transition-all duration-200",
        "pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]",
        sidebarCollapsed ? "w-[72px]" : "w-[248px]",
      )}
    >
      {/* 品牌名 */}
      <div className="h-16 flex items-center px-5 shrink-0">
        <div className={cn("flex items-center gap-2.5 min-w-0", sidebarCollapsed && "justify-center w-full")}>
          <AppLogo size="sm" />
          {!sidebarCollapsed ? (
            <div className="min-w-0">
              <div className="font-display text-display-m text-ink leading-tight">知拾</div>
              <div className="text-caption text-ink-disabled leading-tight">self-learning companion</div>
            </div>
          ) : null}
        </div>
      </div>

      {/* 导航 */}
      <nav className="flex-1 overflow-y-auto scroll-thin px-3 py-2 space-y-4 min-h-0">
        {groups.map((group) => {
          const items = group.items.filter((item) => !deleted.has(item.to))
          if (items.length === 0) return null
          return (
          <div key={group.key} className="space-y-0.5">
            {group.title && !sidebarCollapsed && (
              <div className="px-3 pt-2 pb-1.5 text-caption font-medium text-ink-disabled uppercase tracking-[0.12em]">
                {group.title}
              </div>
            )}
            {group.title && sidebarCollapsed && (
              <div className="mx-3 my-2 border-t border-line-light" />
            )}
            {items.map((rawItem) => {
              // 在插件页面上时，「插件」一级入口让位给具体的页面条目（避免两行同时高亮）
              const item: NavItem =
                rawItem.to === "/plugins" && onVisiblePluginPage
                  ? { ...rawItem, end: true }
                  : rawItem
              return (
                <SidebarNavItem
                  key={rawItem.to}
                  item={item}
                  collapsed={sidebarCollapsed}
                  onNavigate={handleNavClick}
                  showTrash={group.deletable && crisis && rawItem.to !== "/chat"}
                  onDelete={() => hideItem(rawItem)}
                />
              )
            })}
          </div>
          )
        })}
      </nav>

      {/* 底部用户区 */}
      <div className="border-t border-line-light p-3 shrink-0">
        <div
          className={cn("flex items-center gap-2.5 rounded-[4px] p-2", !sidebarCollapsed && "hover:bg-paper-2 cursor-pointer transition-colors")}
          onClick={() => navigate("/settings")}
          role="button"
        >
          <div className="w-8 h-8 rounded-full bg-sea-subtle text-sea flex items-center justify-center text-small font-semibold shrink-0">
            {user?.nickname?.charAt(0) || "?"}
          </div>
          {!sidebarCollapsed && (
            <div className="min-w-0 flex-1">
              <div className="text-body text-ink leading-tight truncate-1">{user?.nickname || "未登录"}</div>
              <div className="text-small text-ink-disabled leading-tight">设置</div>
            </div>
          )}
        </div>
      </div>

      {/* 折叠按钮 — 桌面端可见 */}
      <button
        onClick={toggleSidebar}
        className="hidden lg:flex absolute top-7 -right-3 w-6 h-6 rounded-[8px] bg-paper border border-line shadow-xs items-center justify-center text-ink-disabled hover:text-sea hover:border-sea/40 transition-colors"
        style={{ zIndex: 30 }}
        aria-label="折叠侧边栏"
      >
        <ChevronLeft className={cn("w-3.5 h-3.5 transition-transform duration-200", sidebarCollapsed && "rotate-180")} />
      </button>
    </aside>
  )
}
