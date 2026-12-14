import { useEffect, type ReactNode } from "react"
import { useLocation } from "react-router-dom"

import { Sidebar } from "./Sidebar"
import { Topbar } from "./Topbar"
import { StatusRail } from "./StatusRail"
import { MobileTabBar } from "./MobileTabBar"
import { TinaCompanionRail } from "./TinaCompanionRail"
import { hasDedicatedAiStream } from "@/data/nav"
import { useUI } from "@/context/UIContext"
import { useKeyboardInset } from "@/hooks/useKeyboardInset"
import { useOverflowDebug } from "@/lib/overflowDebug"
import { cn } from "@/lib/utils"

interface AppShellProps {
  children: ReactNode
  /** 主内容区最大宽度 px，null 表示全宽 */
  maxWidth?: number | null
  /** 是否禁用横向内边距（如全宽伴读/图谱页） */
  noPadding?: boolean
  /** 移动端表面语法：grouped（暖灰分组列表）| paper（纯白精读纸面） */
  mobileSurface?: "grouped" | "paper"
  /** 是否隐藏移动端底部悬浮双岛（如沉浸式考试/刷题态） */
  hideMobileBar?: boolean
}

const IMMERSIVE_ROUTES = ["/quiz/session", "/onboarding", "/login", "/register", "/setup"]

/**
 * 竹渐双端自适应骨架（02.05.03 冻结标准）：
 * - 桌面端（≥1200px）：bg-shell 暖灰外框 + 254px 无框左侧栏 + rounded-tl-[14px] 纯白主画布 + 右侧 368px 全局 Tina 伴读栏
 * - 平板端（768~1199px）：60px 图标轨 + 自适应主画布
 * - 移动端（<768px）：Apple iOS 26 双语法（Grouped Inset / Pure Paper）+ 底部悬浮双岛（4 Tab + 圆形相机岛）+ 框内原生 Sheet
 */
export function AppShell({
  children,
  maxWidth = 1040,
  noPadding = false,
  mobileSurface = "grouped",
  hideMobileBar = false,
}: AppShellProps) {
  const { mobileMenuOpen, setMobileMenuOpen, sidebarCollapsed, setSidebarCollapsed, setTinaOpen } = useUI()
  const { pathname, search } = useLocation()
  const keyboardInset = useKeyboardInset()
  const dedicatedAi = hasDedicatedAiStream(pathname)

  useOverflowDebug(new URLSearchParams(search).has("overflow"), pathname)

  useEffect(() => {
    setMobileMenuOpen(false)
    if (dedicatedAi) {
      setTinaOpen(false)
    }
  }, [pathname, dedicatedAi, setMobileMenuOpen, setTinaOpen])

  useEffect(() => {
    if (!mobileMenuOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileMenuOpen(false)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [mobileMenuOpen, setMobileMenuOpen])

  const embedded = typeof window !== "undefined" && window.self !== window.top
  if (embedded) {
    return (
      <div className="h-full w-full overflow-y-auto scroll-thin bg-surface p-3">
        <div
          className={cn("mx-auto w-full animate-page-in", noPadding && "h-full")}
          style={maxWidth ? { maxWidth } : undefined}
        >
          {children}
        </div>
      </div>
    )
  }

  const isImmersive =
    hideMobileBar || IMMERSIVE_ROUTES.some((prefix) => pathname.startsWith(prefix))
  const showMobileBar = !isImmersive && keyboardInset <= 80

  return (
    <div className="relative flex h-full overflow-hidden bg-shell text-ink md:gap-2 md:p-2">
      {/* 仅平板窄轨展开时的轻遮罩 */}
      {!sidebarCollapsed && (
        <div
          className="fixed inset-0 z-[40] hidden bg-black/[0.08] md:max-lg:block"
          onClick={() => setSidebarCollapsed(true)}
          aria-hidden="true"
        />
      )}

      {/* 桌面/平板左侧 Apple macOS 26 悬浮同心圆角侧栏（rounded-workspace 14px） */}
      <div className="hidden h-full shrink-0 flex-col md:flex">
        <Sidebar />
      </div>

      {/* 桌面暖石底盘 8px 细槽 + L1 同级 14px 圆角双白板（主画布 + 右侧全局 Tina 伴读栏） */}
      <div className="relative flex min-w-0 flex-1 overflow-hidden md:gap-2">
        <div
          className={cn(
            "relative flex min-w-0 flex-1 flex-col overflow-hidden",
            "md:rounded-workspace md:border md:border-line-light md:bg-surface",
            mobileSurface === "paper" ? "bg-surface" : "bg-ios-grouped",
          )}
        >
          <Topbar />
          <main
            className={cn(
              "ios-scroll flex-1 min-h-0",
              noPadding
                ? "overflow-hidden pb-[env(safe-area-inset-bottom)]"
                : cn(
                    "overflow-y-auto overscroll-contain px-4 pt-3 sm:px-6 lg:px-10 lg:pt-4 lg:pb-10",
                    showMobileBar
                      ? "pb-[calc(112px+env(safe-area-inset-bottom))] md:pb-8"
                      : "pb-[max(1.5rem,env(safe-area-inset-bottom))]",
                  ),
            )}
            style={keyboardInset > 80 ? { paddingBottom: `${keyboardInset}px` } : undefined}
          >
            <div
              className={cn("mx-auto w-full animate-page-in", noPadding && "h-full")}
              style={!noPadding && maxWidth ? { maxWidth } : undefined}
            >
              {children}
            </div>
          </main>
          <StatusRail />
        </div>

        {/* 单对话流铁律：在已有专属 AI 对话/辅导流的页面不叠加全局 Tina 侧栏 */}
        {!dedicatedAi && <TinaCompanionRail />}
      </div>

      {/* 移动端 Apple iOS 26 底部悬浮双岛导航 */}
      {showMobileBar && <MobileTabBar paperSurface={mobileSurface === "paper"} />}
    </div>
  )
}
