import { useState, type MouseEvent } from "react"
import { NavLink, useNavigate } from "react-router-dom"
import { Moon, Sun, Trash2 } from "lucide-react"
import { useTheme } from "next-themes"
import { navGroups, remainingCrisisPages } from "@/data/nav"
import { useUI } from "@/context/UIContext"
import { useAuth } from "@/context/AuthContext"
import { useTinaCrisis } from "@/context/TinaCrisisContext"
import { BRAND_CONFIG } from "@/lib/brand"
import { cn } from "@/lib/utils"
import { TinaFireworks } from "./TinaFireworks"
import { AppLogo } from "./AppLogo"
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
    <div className={cn("flex items-center gap-0.5", collapsed && "md:flex-col")}>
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
            "group relative flex items-center gap-2.5 rounded-sm text-[13.5px] transition-all duration-150 ease-ease-out-expo min-w-0 select-none active:scale-[0.98]",
            "flex-1 h-10 px-2.5 md:h-9",
            collapsed && "md:flex-none md:justify-center md:w-11 md:h-11 md:px-0",
            locked && "cursor-not-allowed opacity-45",
            isTina && isActive
              ? "bg-danger-soft text-danger font-medium"
              : isActive
                ? "bg-sidebar-accent text-ink font-semibold"
                : "text-ink-soft can-hover:hover:bg-paper-2 can-hover:hover:text-ink",
          )
        }
        title={collapsed ? item.label : undefined}
      >
        {({ isActive }) => (
          <>
            <item.icon
              className={cn(
                "w-[17px] h-[17px] shrink-0 transition-colors duration-150",
                isTina && isActive
                  ? "text-danger"
                  : isActive
                    ? "text-sea-bright"
                    : "text-ink-disabled group-hover:text-ink",
              )}
              strokeWidth={isActive ? 2.1 : 1.85}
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
            "shrink-0 rounded-sm flex items-center justify-center text-danger can-hover:hover:bg-danger-soft transition-colors",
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
  const { sidebarCollapsed, setMobileMenuOpen } = useUI()
  const { user } = useAuth()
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
        "bg-sidebar flex flex-col shrink-0 h-dvh max-h-dvh transition-[width] duration-200 ease-ease-out-expo select-none",
        "pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]",
        "w-[232px]",
        sidebarCollapsed ? "md:w-[68px]" : "md:w-[232px]",
      )}
    >
      {/* 品牌头 */}
      <div
        className={cn(
          "h-[3.25rem] flex items-center shrink-0 px-4 border-b border-line-light/70",
          sidebarCollapsed && "md:px-0 md:justify-center",
        )}
      >
        <button
          type="button"
          onClick={() => {
            handleNavClick()
            navigate("/")
          }}
          className={cn(
            "flex items-center gap-2.5 min-w-0 text-left outline-none",
            sidebarCollapsed && "md:justify-center",
          )}
        >
          <AppLogo size="sm" />
          <div className={cn("min-w-0", sidebarCollapsed && "md:hidden")}>
            <div className="text-[15px] font-semibold tracking-tight text-ink leading-tight">
              {BRAND_CONFIG.name}
            </div>
            <div className="text-[10px] font-medium tracking-[0.08em] text-ink-disabled uppercase leading-tight mt-0.5">
              {BRAND_CONFIG.englishName}
            </div>
          </div>
        </button>
      </div>

      {/* 导航分组 */}
      <nav
        className={cn(
          "flex-1 overflow-y-auto scroll-thin px-2.5 py-3 space-y-4 min-h-0",
          sidebarCollapsed && "md:px-0 md:flex md:flex-col md:items-center",
        )}
      >
        {navGroups.map((group, gi) => {
          const items = group.items.filter((item) => !deleted.has(item.to))
          if (items.length === 0) return null
          return (
            <div key={gi} className={cn("space-y-0.5", sidebarCollapsed && "md:flex md:flex-col md:items-center")}>
              {group.title && (
                <div
                  className={cn(
                    "px-2.5 pt-1 pb-1 text-[11px] font-medium text-ink-disabled tracking-wide",
                    sidebarCollapsed && "md:hidden",
                  )}
                >
                  {group.title}
                </div>
              )}
              {group.title && sidebarCollapsed && (
                <div className="hidden md:block w-7 my-1.5 border-t border-line-light" />
              )}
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
          )
        })}
      </nav>

      {/* 底部用户区 + 快捷明暗切换 */}
      <div
        className={cn(
          "border-t border-line-light p-2.5 shrink-0 flex items-center gap-1.5",
          sidebarCollapsed && "md:flex-col md:px-0 md:py-2.5",
        )}
      >
        <button
          type="button"
          className={cn(
            "flex items-center gap-2.5 rounded-sm p-1.5 text-left transition-colors min-w-0",
            "can-hover:hover:bg-paper-2",
            sidebarCollapsed ? "md:justify-center md:p-1" : "flex-1",
          )}
          onClick={() => {
            handleNavClick()
            navigate("/settings")
          }}
          title={user?.nickname || "设置"}
        >
          <div className="w-8 h-8 rounded-full bg-sea-subtle text-sea flex items-center justify-center text-small font-semibold shrink-0">
            {user?.nickname?.charAt(0) || "?"}
          </div>
          <div className={cn("min-w-0 flex-1", sidebarCollapsed && "md:hidden")}>
            <div className="text-[13px] font-medium text-ink leading-tight truncate-1">
              {user?.nickname || "学习者"}
            </div>
            <div className="inline-flex items-center gap-1.5 text-[11px] text-ink-disabled leading-tight mt-0.5">
              <span className="w-1.5 h-1.5 rounded-full bg-sea-bright shrink-0" />
              <span>本地模式</span>
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          className="w-8 h-8 rounded-sm flex items-center justify-center text-ink-disabled can-hover:hover:bg-paper-2 can-hover:hover:text-ink transition-colors shrink-0"
          aria-label={isDark ? "切换到浅色模式" : "切换到深色模式"}
          title={isDark ? "切换到浅色模式" : "切换到深色模式"}
        >
          {isDark ? <Sun className="w-4 h-4" strokeWidth={1.9} /> : <Moon className="w-4 h-4" strokeWidth={1.9} />}
        </button>
      </div>
    </aside>
  )
}
