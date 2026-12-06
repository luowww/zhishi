import { NavLink } from "react-router-dom"
import { GraduationCap, Home, Library, MessageSquare, NotebookPen } from "lucide-react"
import { useTinaCrisis } from "@/context/TinaCrisisContext"
import { cn } from "@/lib/utils"

/**
 * 手机端（<768px）底部 5 项主导航：首页 / Tina / 资料 / 学习 / 笔记。
 * 平板端（≥768px）起已切换到左侧 68px 窄图标轨，因此本栏使用 md:hidden。
 * 满足 Apple HIG 44px 触控热区与 iOS 底部安全区。
 */
const TABS = [
  { to: "/", label: "首页", icon: Home, end: true },
  { to: "/chat", label: "Tina", icon: MessageSquare, end: false },
  { to: "/study", label: "学习", icon: GraduationCap, end: false },
  { to: "/quiz", label: "资料", icon: Library, end: true },
  { to: "/notes", label: "笔记", icon: NotebookPen, end: false },
]

export function MobileTabBar() {
  const { active, escaping } = useTinaCrisis()
  const locked = active || escaping

  return (
    <nav
      data-no-tip
      className="md:hidden shrink-0 border-t border-line-light bg-surface/95 backdrop-blur-md pb-[env(safe-area-inset-bottom)] select-none"
    >
      <div className="flex">
        {TABS.map((tab) => {
          const blocked = locked && tab.to !== "/chat"
          return (
            <NavLink
              key={tab.to}
              to={tab.to}
              end={tab.end}
              onClick={(e) => {
                if (blocked) e.preventDefault()
              }}
              className={({ isActive }) =>
                cn(
                  "flex-1 min-h-[52px] flex flex-col items-center justify-center gap-1 py-1.5 transition-colors active:scale-95",
                  blocked && "opacity-40",
                  isActive ? "text-sea" : "text-ink-disabled",
                )
              }
            >
              {({ isActive }) => (
                <>
                  <tab.icon className="w-[21px] h-[21px]" strokeWidth={isActive ? 2.2 : 1.85} />
                  <span className={cn("text-[11px] leading-none", isActive && "font-semibold")}>
                    {tab.label}
                  </span>
                </>
              )}
            </NavLink>
          )
        })}
      </div>
    </nav>
  )
}
