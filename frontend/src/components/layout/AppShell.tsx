import type { ReactNode } from "react"
import { useEffect } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { toast } from "sonner"

import { authApi } from "@/lib/api"
import { useAuth } from "@/context/AuthContext"
import { Sidebar } from "./Sidebar"
import { Topbar } from "./Topbar"
import { StatusRail } from "./StatusRail"
import { MobileTabBar } from "./MobileTabBar"
import { useUI } from "@/context/UIContext"
import { useKeyboardInset } from "@/hooks/useKeyboardInset"
import { useOverflowDebug } from "@/lib/overflowDebug"
import { cn } from "@/lib/utils"

/** 「已被踢下线」提示只弹一次（轮询/双挂载都不重复打扰） */
let revokedNotified = false

interface AppShellProps {  children: ReactNode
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
export function AppShell({ children, maxWidth = 1140, noPadding = false }: AppShellProps) {
  const { mobileMenuOpen, setMobileMenuOpen } = useUI()
  const { pathname, search } = useLocation()
  const keyboardInset = useKeyboardInset()
  const hideBottomTab = isImmersiveMobileRoute(pathname) || keyboardInset > 80

  useOverflowDebug(new URLSearchParams(search).has("overflow"), pathname)

  // 账号在别处登录被踢：云端 token 失效时后端会置 revoked，
  // 这里提示「你已经在其他地方登录了」并回登录页（否则用户只看到旧缓存，莫名其妙）
  const navigate = useNavigate()
  const { logout } = useAuth()
  useEffect(() => {
    let cancelled = false
    const check = async () => {
      try {
        const status = await authApi.zhixuStatus()
        if (cancelled) return
        const revoked = Boolean((status as { revoked?: boolean })?.revoked)
        if (!revoked) {
          // 重新登录成功后重置，下一次被踢还能提示
          revokedNotified = false
          return
        }
        if (!revokedNotified) {
          revokedNotified = true
          const message =
            (status as { revoked_message?: string })?.revoked_message ||
            "你已经在其他地方登录了，请重新登录"
          toast.error(message)
          // 只跳转不登出的话，本地会话仍然有效，登录页又会被送回首页 → 反复提示
          await logout()
          navigate("/login")
        }
      } catch {
        // 服务端不可达：不打扰用户
      }
    }
    void check()
    const timer = window.setInterval(check, 60_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [logout, navigate])

  return (
    <div className="relative flex h-dvh overflow-hidden bg-paper text-ink">
      {/* 手机端：侧边栏抽屉遮罩（高于 Topbar z-[45]，低于抽屉 z-[48] 与 Dialog z-50） */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 bg-black/45 backdrop-blur-[2px] z-[46] md:hidden animate-in fade-in-0 duration-150"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* 桌面 & 平板：static 侧栏/窄轨；手机：fixed 抽屉（z-[48] 高于 Topbar z-[45]，低于 Dialog z-50） */}
      <div
        className={cn(
          "shrink-0 flex flex-col border-r border-line-light bg-sidebar transition-all duration-200 z-[48] h-dvh",
          "fixed left-0 top-0 bottom-0 md:static md:z-auto",
          mobileMenuOpen ? "translate-x-0" : "-translate-x-full md:translate-x-0",
        )}
      >
        <Sidebar />
      </div>

      <div className="relative flex-1 flex flex-col min-w-0 bg-paper">
        <Topbar />
        <main
          className={cn(
            "flex-1 min-h-0",
            noPadding
              ? "overflow-hidden"
              : "overflow-y-auto scroll-thin p-4 md:p-5 lg:p-6 short:md:p-4 short:lg:p-5",
            hideBottomTab &&
              (noPadding
                ? "pb-[env(safe-area-inset-bottom)]"
                : "pb-[max(1rem,env(safe-area-inset-bottom))]"),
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
