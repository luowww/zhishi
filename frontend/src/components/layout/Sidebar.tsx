import { useState, type MouseEvent } from "react"
import { NavLink, useNavigate } from "react-router-dom"
import { Moon, PanelLeftClose, PanelLeftOpen, Sun, Trash2 } from "lucide-react"
import { useTheme } from "next-themes"
import { navGroups, remainingCrisisPages } from "@/data/nav"
import { useUI } from "@/context/UIContext"
import { useTinaCrisis } from "@/context/TinaCrisisContext"
import { BRAND_CONFIG } from "@/lib/brand"
import { cn } from "@/lib/utils"
import { TinaFireworks } from "./TinaFireworks"
import { AppLogo } from "./AppLogo"
import { CloudSyncPill } from "./CloudSyncPill"
import type { NavItem } from "@/types"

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
  const locked = (active || escaping) && !isTina
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null)
  const [hovering, setHovering] = useState(false)
  const [poke, setPoke] = useState(0)

  const trackPointer = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!isTina) return
    setPointer({ x: e.clientX, y: e.clientY })
  }

  return (
    <div className={cn("flex items-center gap-1", collapsed && "md:flex-col")}>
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
        className={({ isActive }) =>
          cn(
            "group relative flex min-h-11 min-w-11 items-center rounded-[10px] text-sm font-medium transition-fine focus-ring select-none active:scale-[0.97] motion-reduce:active:scale-100",
            collapsed ? "md:w-11 md:justify-center md:px-0 px-3 py-2 flex-1 gap-3 md:flex-none" : "flex-1 gap-3 px-3 py-2",
            locked && "cursor-not-allowed opacity-45",
            isTina && isActive
              ? "bg-danger-soft text-danger"
              : isActive
                ? "bg-black/[0.06] dark:bg-white/[0.08] text-ink"
                : "text-ink-soft can-hover:hover:bg-black/[0.04] dark:can-hover:hover:bg-white/[0.05] can-hover:hover:text-ink",
          )
        }
        title={collapsed ? item.label : undefined}
      >
        {({ isActive }) => (
          <>
            <item.icon
              className={cn(
                "h-5 w-5 shrink-0 transition-colors duration-150",
                isTina && isActive
                  ? "text-danger"
                  : isActive
                    ? "text-ink"
                    : "text-ink-soft group-hover:text-ink",
              )}
              strokeWidth={2}
            />
            <span className={cn("truncate-1", collapsed && "md:hidden", isTina && isActive && "text-danger")}>
              {item.label}
            </span>
          </>
        )}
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
            "shrink-0 rounded-[10px] flex items-center justify-center text-danger can-hover:hover:bg-danger-soft transition-colors",
            collapsed ? "w-8 h-6" : "w-8 h-9",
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
  const { resolvedTheme, setTheme } = useTheme()
  const navigate = useNavigate()
  const { active: crisis, deleted, hideControl, startEscape } = useTinaCrisis()
  const handleNavClick = () => setMobileMenuOpen(false)

  // 手机抽屉始终展示完整文字（不因平板窄轨态被折叠成图标）
  const isDark = resolvedTheme === "dark"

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

  const toggleTheme = () => setTheme(isDark ? "light" : "dark")

  return (
    <aside
      data-no-tip
      className={cn(
        "relative z-30 flex flex-col shrink-0 h-dvh max-h-dvh rounded-r-workspace bg-sidebar transition-[width,background-color] duration-200 ease-ease-out-expo select-none",
        "pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]",
        "w-64",
        sidebarCollapsed ? "md:w-[72px]" : "md:w-64",
      )}
    >
      {/* 1:1 外部端品牌头 + 侧栏内置 10px 圆角折叠钮（零底边框） */}
      <div
        className={cn(
          "flex shrink-0",
          sidebarCollapsed
            ? "items-center gap-3 p-5 md:flex-col md:items-center md:gap-3 md:px-3 md:py-5"
            : "items-center gap-3 p-5",
        )}
      >
        <button
          type="button"
          onClick={() => {
            handleNavClick()
            navigate("/")
          }}
          className={cn(
            "flex items-center gap-3 min-w-0 text-left outline-none focus-ring rounded-[10px]",
            sidebarCollapsed && "md:justify-center",
          )}
        >
          <AppLogo size="md" className="h-8 w-8 rounded-lg ring-0" />
          <div className={cn("min-w-0", sidebarCollapsed && "md:hidden")}>
            <div className="text-lg font-bold leading-tight text-ink">
              {BRAND_CONFIG.name}
            </div>
            <div className="text-overline leading-tight text-ink-disabled">
              AI知识工作台
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={toggleSidebar}
          className={cn(
            "hidden md:flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] border border-line-light bg-paper-2 text-ink-soft transition-fine can-hover:hover:border-primary/30 can-hover:hover:bg-surface can-hover:hover:text-ink focus-ring",
            !sidebarCollapsed && "ml-auto",
          )}
          aria-label={sidebarCollapsed ? "展开侧边栏" : "折叠侧边栏"}
          title={sidebarCollapsed ? "展开侧边栏" : "折叠侧边栏"}
        >
          {sidebarCollapsed ? (
            <PanelLeftOpen className="h-4 w-4" strokeWidth={2} />
          ) : (
            <PanelLeftClose className="h-4 w-4" strokeWidth={2} />
          )}
        </button>
      </div>

      {/* 导航分组（10px 圆角与无投影灰底激活态） */}
      <nav
        aria-label="主导航"
        className={cn(
          "flex-1 overflow-y-auto scroll-thin py-2 min-h-0",
          sidebarCollapsed ? "px-4 md:px-2" : "px-4",
        )}
      >
        <div className="space-y-4">
          {navGroups.map((group, gi) => {
            const items = group.items.filter((item) => !deleted.has(item.to))
            if (items.length === 0) return null
            return (
              <div key={gi} className={cn(sidebarCollapsed && gi > 0 && "md:pt-1")}>
                {group.title && (
                  <div
                    className={cn(
                      "mb-2 px-2 text-overline text-ink-disabled",
                      sidebarCollapsed && "md:hidden",
                    )}
                  >
                    {group.title}
                  </div>
                )}
                <div className="space-y-1">
                  {items.map((item) => (
                    <SidebarNavItem
                      key={item.to}
                      item={item}
                      collapsed={sidebarCollapsed}
                      onNavigate={handleNavClick}
                      showTrash={crisis && item.to !== "/chat"}
                      onDelete={() => hideItem(item)}
                    />
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </nav>

      {/* 1:1 外部端底部平铺账户与云同步区（零顶边框） */}
      <div
        className={cn(
          "shrink-0 flex items-center gap-2",
          sidebarCollapsed ? "p-4 md:flex-col md:p-2" : "p-4",
        )}
      >
        <CloudSyncPill collapsed={sidebarCollapsed} onNavigate={handleNavClick} />

        <button
          type="button"
          onClick={toggleTheme}
          className="h-9 w-9 rounded-[10px] flex items-center justify-center text-ink-disabled can-hover:hover:bg-black/[0.04] dark:can-hover:hover:bg-white/[0.05] can-hover:hover:text-ink transition-fine focus-ring shrink-0"
          aria-label={isDark ? "切换到浅色模式" : "切换到深色模式"}
          title={isDark ? "切换到浅色模式" : "切换到深色模式"}
        >
          {isDark ? <Sun className="w-4 h-4" strokeWidth={2} /> : <Moon className="w-4 h-4" strokeWidth={2} />}
        </button>
      </div>
    </aside>
  )
}
