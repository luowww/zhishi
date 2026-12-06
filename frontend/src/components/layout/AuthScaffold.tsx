import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

/**
 * 未登录几屏（连接服务器 / 登录 / 检测中 / 连不上）共用的容器。
 * 升级为跟随亮/暗模式的纯净画布 + 柔和顶部微光（彻底消除旧深墨底在暗色模式反转穿帮）。
 * 严格保留 min-h-dvh / overflow-y-auto 与 env(safe-area-inset-*) 移动端防裁切规范。
 */
export function AuthScaffold({ children }: { children: ReactNode }) {
  return (
    <div
      className="min-h-dvh w-full overflow-y-auto bg-paper text-ink flex flex-col px-5"
      style={{
        backgroundImage:
          "radial-gradient(ellipse 75% 40% at 50% 0%, var(--sea-subtle) 0%, transparent 72%)",
        paddingTop: "max(1.5rem, env(safe-area-inset-top))",
        paddingBottom: "max(1.5rem, env(safe-area-inset-bottom))",
      }}
    >
      <div className="w-full max-w-[420px] mx-auto my-auto animate-page-in">{children}</div>
    </div>
  )
}

/**
 * 未登录页的输入框：手机 48px 高 + 16px 字号（防止 iOS 自动放大页面）。
 */
export const AUTH_INPUT_CLASS = cn(
  "w-full h-12 sm:h-10 px-3.5 rounded-sm border bg-surface text-[16px] sm:text-body text-ink shadow-xs",
  "placeholder:text-ink-disabled focus:border-sea-bright/60 focus:ring-2 focus:ring-sea-bright/15 outline-none transition-all border-line",
)

/** 未登录页的主按钮：8px 现代圆角，手机 48px 高 */
export const AUTH_BUTTON_CLASS =
  "h-12 sm:h-10 rounded-sm text-body font-medium transition-all duration-150 inline-flex items-center justify-center gap-2 active:scale-[0.98]"
