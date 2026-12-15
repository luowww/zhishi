import type { ReactNode } from "react"
import { MessagesSquare, Network, Route, type LucideIcon } from "lucide-react"
import { AppLogo } from "@/components/layout/AppLogo"
import { BRAND_CONFIG } from "@/lib/brand"
import { useRouteTransitionKind } from "@/lib/routeMotion"
import { cn } from "@/lib/utils"

function BrandCapability({
  icon: Icon,
  title,
  desc,
}: {
  icon: LucideIcon
  title: string
  desc: string
}) {
  return (
    <li className="flex items-start gap-4">
      <span className="w-11 h-11 rounded-xl border border-line-soft bg-surface/85 text-primary shadow-xs flex items-center justify-center shrink-0 backdrop-blur-[2px]">
        <Icon className="w-5 h-5" strokeWidth={2} />
      </span>
      <div className="min-w-0 pt-0.5">
        <div className="text-small lg:text-base font-semibold text-ink-primary leading-snug">
          {title}
        </div>
        <div className="text-caption lg:text-small text-ink-secondary leading-relaxed mt-1">
          {desc}
        </div>
      </div>
    </li>
  )
}

/** 左侧品牌语境区：桌面端 (md+) 显示，移动端隐藏；无 Web 官网返回入口与备案行 */
function AuthBrandPanel() {
  return (
    <aside className="hidden md:flex md:w-[40%] lg:w-[42%] relative flex-col gap-10 px-10 py-10 lg:px-16 lg:py-14 shrink-0">
      <div className="relative flex items-center gap-3">
        <AppLogo size="sm" className="shadow-xs" />
        <div>
          <div className="text-section-title font-bold text-ink-primary leading-tight">
            {BRAND_CONFIG.name}
          </div>
          <div className="text-small text-ink-tertiary leading-tight tracking-wider uppercase">
            {BRAND_CONFIG.englishName} · AI 知识工作台
          </div>
        </div>
      </div>

      <div className="relative flex flex-1 flex-col justify-center">
        <h1 className="mb-4 text-2xl font-bold leading-[1.35] text-ink-primary sm:text-3xl lg:text-[2rem]">
          基于你自己的资料，
          <br />
          回答为什么、依据与下一步。
        </h1>
        <p className="text-small lg:text-base text-ink-secondary leading-relaxed">
          {BRAND_CONFIG.name}不只给答案，持续追问，并把每个判断落到依据上。
        </p>
        <ul className="mt-10 space-y-6 max-w-md">
          <BrandCapability
            icon={MessagesSquare}
            title="苏格拉底式引导问答，不直接给结论"
            desc="通过持续追问，帮助你更清晰地思考与判断。"
          />
          <BrandCapability
            icon={Network}
            title="知识可信度画像，薄弱点一目了然"
            desc="可视化呈现前置断点与掌握度，聚焦真正需要提升的地方。"
          />
          <BrandCapability
            icon={Route}
            title="下一步路径建议，可追溯到依据"
            desc="为你提供可执行的下一步，并追溯到原始来源与资料。"
          />
        </ul>
      </div>
    </aside>
  )
}

/** 移动端紧凑品牌头（桌面端隐藏，左侧已有完整品牌区） */
export function AuthMobileHeader() {
  return (
    <div className="mb-5 flex items-center gap-2.5 md:hidden">
      <AppLogo size="sm" className="shadow-xs" />
      <div className="min-w-0">
        <div className="text-card-title font-bold text-ink-primary leading-tight">
          {BRAND_CONFIG.name}
        </div>
        <div className="text-small text-ink-tertiary leading-tight">
          {BRAND_CONFIG.englishName} · AI 知识工作台
        </div>
      </div>
    </div>
  )
}

/**
 * 未登录几屏（登录 / 注册 / 服务配置 / 检测中）共用的容器。
 * - `layout="split"`（默认）：全页明/暗山径插画 + 暗色底部遮罩 + 桌面左 40%~42% 品牌区 + 右悬浮卡
 * - `layout="centered"`：服务检测 / 连不上提示居中卡片
 * 严格保留 min-h-full / overflow-y-auto 与 env(safe-area-inset-*) 移动端防裁切规范。
 */
export function AuthScaffold({
  children,
  layout = "split",
}: {
  children: ReactNode
  layout?: "split" | "centered"
}) {
  const transition = useRouteTransitionKind()
  const motionClass = transition === "modal" ? "animate-page-modal" : undefined
  return (
    <main
      className="relative flex min-h-full w-full flex-col overflow-y-auto scroll-thin bg-paper text-ink"
      style={{
        paddingTop: "max(0px, env(safe-area-inset-top))",
        paddingBottom: "max(0px, env(safe-area-inset-bottom))",
      }}
    >
      {/* 全页背景插画：亮色 / 暗色两套同构图，由 html.dark 切换 */}
      <div
        aria-hidden="true"
        data-testid="login-brand-bg"
        className="pointer-events-none absolute inset-0 bg-[url('/login-brand-bg.jpg')] bg-cover bg-center bg-no-repeat dark:bg-[url('/login-brand-bg-dark.jpg')]"
      />
      {/* 暗色插画底部渐隐遮罩，提升暗色前景可读性 */}
      <div
        aria-hidden="true"
        data-testid="login-brand-bg-scrim"
        className="pointer-events-none absolute inset-x-0 bottom-0 hidden h-28 bg-gradient-to-t from-bg to-transparent dark:block"
      />

      {layout === "centered" ? (
        <div className="relative flex min-h-0 flex-1 items-center justify-center px-5 py-8">
          <div className={cn("w-full max-w-[420px] rounded-xl border border-line-soft bg-surface/95 backdrop-blur-sm shadow-float p-6 sm:p-8", motionClass)}>
            {children}
          </div>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col md:flex-row">
          <AuthBrandPanel />
          <section className="relative flex min-w-0 flex-1 items-center justify-center px-5 py-6 sm:p-10">
            <div className={cn("w-full max-w-[440px]", motionClass)}>{children}</div>
          </section>
        </div>
      )}
    </main>
  )
}

/**
 * 未登录页的输入框：手机 48px 高 + 16px 字号（防止 iOS 自动放大页面）。
 */
export const AUTH_INPUT_CLASS = cn(
  "w-full h-12 sm:h-10 px-3.5 rounded-sm border bg-surface text-[16px] lg:text-body text-ink shadow-xs",
  "placeholder:text-ink-disabled focus:border-sea-bright/60 focus:ring-2 focus:ring-sea-bright/15 outline-none transition-[border-color,box-shadow] border-line",
)

/** 未登录页的主按钮：8px 现代圆角，手机 48px 高 */
export const AUTH_BUTTON_CLASS =
  "h-12 sm:h-10 rounded-sm text-body font-medium transition-[transform,color,background-color,border-color,opacity] duration-150 inline-flex items-center justify-center gap-2 active:scale-[0.98] motion-reduce:active:scale-100"
