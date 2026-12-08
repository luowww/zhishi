import { useEffect, type ReactNode } from "react"
import { useLocation } from "react-router-dom"

import { Sidebar } from "./Sidebar"
import { Topbar } from "./Topbar"
import { StatusRail } from "./StatusRail"
import { useUI } from "@/context/UIContext"
import { useKeyboardInset } from "@/hooks/useKeyboardInset"
import { useOverflowDebug } from "@/lib/overflowDebug"
import { cn } from "@/lib/utils"

interface AppShellProps {
  children: ReactNode
  /** 主内容区最大宽度 px，null 表示全宽 */
  maxWidth?: number | null
  /** 是否禁用横向内边距（如全宽对话页） */
  noPadding?: boolean
}

/**
 * 真三态自适应客户端骨架：
 * - Windows 桌面（≥1200px）：可折叠完整侧栏（232px ↔ 68px）+ 精简顶栏
 * - 平板（768~1199px）：默认常驻 68px 窄图标轨，可按需浮层展开
 * - 手机（<768px）：侧滑抽屉，不再重复提供底部 TabBar
 */
export function AppShell({ children, maxWidth = 1180, noPadding = false }: AppShellProps) {
  const { mobileMenuOpen, setMobileMenuOpen, sidebarCollapsed, setSidebarCollapsed } = useUI()
  const { pathname, search } = useLocation()
  const keyboardInset = useKeyboardInset()

  useOverflowDebug(new URLSearchParams(search).has("overflow"), pathname)

  useEffect(() => {
    setMobileMenuOpen(false)
  }, [pathname, setMobileMenuOpen])

  useEffect(() => {
    if (!mobileMenuOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileMenuOpen(false)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [mobileMenuOpen, setMobileMenuOpen])

  // 被 Tina 画布/其它页面用 iframe 内嵌时，旧页面不要再套一层 Sidebar/Topbar
  const embedded = typeof window !== "undefined" && window.self !== window.top
  if (embedded) {
    return (
      <div className="h-dvh w-full overflow-y-auto scroll-thin bg-paper p-3">
        <div
          className={cn("mx-auto w-full animate-page-in", noPadding && "h-full")}
          style={maxWidth ? { maxWidth } : undefined}
        >
          {children}
        </div>
      </div>
    )
  }

  return (
    <div className="relative flex h-dvh overflow-hidden bg-paper text-ink">
      {/* 手机端抽屉和展开中的平板窄轨都使用同一层级遮罩。 */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 bg-black/45 z-[46] md:hidden animate-in fade-in-0 duration-150"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}
      {!sidebarCollapsed && (
        <div
          className="hidden md:max-lg:block fixed inset-0 z-[40] bg-black/[0.08]"
          onClick={() => setSidebarCollapsed(true)}
          aria-hidden="true"
        />
      )}

      {/* 手机是抽屉，平板是覆盖式窄轨，桌面侧栏才参与正文排版。 */}
      <div
        className={cn(
          "shrink-0 flex flex-col h-dvh transition-all duration-200 z-[48]",
          "fixed left-0 top-0 bottom-0 md:static md:z-auto",
          "md:max-lg:relative md:max-lg:z-[48] md:max-lg:w-[72px]",
          "lg:rounded-r-workspace lg:bg-sidebar",
          mobileMenuOpen ? "translate-x-0 shadow-lg md:shadow-none" : "-translate-x-full md:translate-x-0",
        )}
      >
        <Sidebar />
      </div>

      <div className="relative flex-1 flex flex-col min-w-0 bg-paper">
        <Topbar />
        <main
          className={cn(
            "flex-1 min-h-0 bg-paper",
            noPadding
              ? "overflow-hidden pb-[env(safe-area-inset-bottom)]"
              : "overflow-y-auto overscroll-contain scroll-thin [scrollbar-gutter:stable] px-4 pt-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6 lg:px-8 lg:pt-6 lg:pb-8",
          )}
          style={keyboardInset > 80 ? { paddingBottom: `${keyboardInset}px` } : undefined}
        >
          <div
            className={cn("mx-auto w-full animate-page-in", noPadding && "h-full")}
            style={maxWidth ? { maxWidth } : undefined}
          >
            {children}
          </div>
        </main>
        <StatusRail />
      </div>
    </div>
  )
}
