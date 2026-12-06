import type { ReactNode } from "react"
import { useLocation } from "react-router-dom"

import { Sidebar } from "./Sidebar"
import { Topbar } from "./Topbar"
import { StatusRail } from "./StatusRail"
import { MobileTabBar } from "./MobileTabBar"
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

/** 手机端进入沉浸学习 / 编辑 / 刷题页时自动隐藏底部 TabBar */
function isImmersiveMobileRoute(pathname: string): boolean {
  if (pathname.startsWith("/quiz/session")) return true
  if (pathname.startsWith("/study/chapter/")) return true
  if (pathname.startsWith("/study/workspace/")) return true
  if (pathname.startsWith("/companion/")) return true
  if (pathname === "/notes/new") return true
  if (/^\/notes\/[^/]+\/edit/.test(pathname)) return true
  if (pathname.startsWith("/training/targeted/")) return true
  return false
}

/**
 * 真三态自适应客户端骨架：
 * - Windows 桌面（≥1200px）：可折叠完整侧栏（232px ↔ 68px）+ 精简顶栏
 * - 平板（768~1199px）：默认常驻 68px 窄图标轨，可按需展开
 * - 手机（<768px）：底部 5 项 TabBar（沉浸页与键盘弹起时自动隐藏）+ 侧滑抽屉
 */
export function AppShell({ children, maxWidth = 1180, noPadding = false }: AppShellProps) {
  const { mobileMenuOpen, setMobileMenuOpen } = useUI()
  const { pathname, search } = useLocation()
  const keyboardInset = useKeyboardInset()
  const hideBottomTab = isImmersiveMobileRoute(pathname) || keyboardInset > 80

  useOverflowDebug(new URLSearchParams(search).has("overflow"), pathname)

  return (
    <div className="relative flex h-dvh overflow-hidden bg-paper text-ink">
      {/* 手机端：侧边栏抽屉遮罩（高于 Topbar z-[45]，低于抽屉 z-[48] 与 Dialog z-50） */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 bg-black/45 z-[46] md:hidden animate-in fade-in-0 duration-150"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* 桌面 & 平板：1:1 外部端无边框右侧圆角侧栏；手机：fixed 抽屉（z-[48] 高于 Topbar z-[45]，低于 Dialog z-50） */}
      <div
        className={cn(
          "shrink-0 flex flex-col rounded-r-workspace bg-sidebar transition-all duration-200 z-[48] h-dvh",
          "fixed left-0 top-0 bottom-0 md:static md:z-auto",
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
              ? "overflow-hidden"
              : "overflow-y-auto overscroll-contain scroll-thin [scrollbar-gutter:stable] px-4 pt-5 pb-6 sm:px-6 lg:px-8 lg:pt-6 lg:pb-8",
            hideBottomTab &&
              (noPadding
                ? "pb-[env(safe-area-inset-bottom)]"
                : "pb-[max(1.5rem,env(safe-area-inset-bottom))]"),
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
        {!hideBottomTab && <MobileTabBar />}
      </div>
    </div>
  )
}
