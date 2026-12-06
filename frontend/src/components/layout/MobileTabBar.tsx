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
      aria-label="移动端主导航"
      className="md:hidden shrink-0 mx-3 mb-[max(0.5rem,env(safe-area-inset-bottom))] rounded-xl border border-line-light bg-surface px-1.5 py-1.5 shadow-md select-none"
    >
      <div className="grid grid-cols-5 gap-1">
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
                  "min-h-[48px] flex flex-col items-center justify-center gap-1 rounded-xl px-1 py-1 text-micro font-medium transition-fine focus-ring active:scale-95",
                  blocked && "opacity-40",
                  isActive
                    ? "bg-surface text-primary shadow-sm ring-1 ring-line-light"
                    : "text-ink-disabled",
                )
              }
            >
              {({ isActive }) => (
                <>
                  <tab.icon className="w-5 h-5" strokeWidth={isActive ? 2.1 : 1.9} />
                  <span className="truncate-1 max-w-full leading-none">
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
