import type { CSSProperties } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { BookOpen, Camera, Compass, FolderOpen, PenLine } from "lucide-react"
import { isNavSectionActive } from "@/data/nav"
import { useUI } from "@/context/UIContext"
import { usePreviousRoutePathname } from "@/lib/routeMotion"
import { cn } from "@/lib/utils"

interface MobileTabItem {
  key: "today" | "library" | "practice" | "study"
  label: string
  icon: typeof Compass
  to?: string
}

const MOBILE_TABS: MobileTabItem[] = [
  { key: "today", label: "今日", icon: Compass, to: "/" },
  { key: "library", label: "资料", icon: FolderOpen, to: "/library" },
  { key: "practice", label: "刷题", icon: PenLine, to: "/practice" },
  { key: "study", label: "伴读", icon: BookOpen },
]

function tabIndexForPath(pathname: string): number {
  if (isNavSectionActive("/library", pathname)) return 1
  if (isNavSectionActive("/practice", pathname)) return 2
  return 0
}

export function LiquidTabPill({ activeIndex, previousIndex = activeIndex }: {
  activeIndex: number
  previousIndex?: number
}) {
  return (
    <div
      aria-hidden="true"
      className="liquid-tab-pill pointer-events-none absolute inset-y-1.5 left-1.5 rounded-full transition-transform [transition-duration:var(--dur-push)] ease-fluid will-change-transform"
      style={{
        width: "calc((100% - 12px) / 4)",
        backgroundColor: "var(--glass-pill-active)",
        "--liquid-pill-from": `translateX(${previousIndex * 100}%)`,
        "--liquid-pill-to": `translateX(${activeIndex * 100}%)`,
      } as CSSProperties}
    />
  )
}

/**
 * 原生 Apple iOS 26 底部悬浮双岛导航（02.05.03 冻结规范）：
 * - 左侧：58pt 高 Liquid Glass 悬浮胶囊 TabBar（今日 / 资料 / 刷题 / 伴读）+ 同心内选中胶囊
 * - 右侧：58pt 独立圆形 Liquid Glass 拍题岛（接入真实 Tina 拍图提问）
 * - 底层：滚动边缘柔和渐隐 + Home Indicator
 */
export function MobileTabBar({ paperSurface = false }: { paperSurface?: boolean }) {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const { tinaOpen, toggleTina, openTinaCamera } = useUI()
  const previousPathname = usePreviousRoutePathname()
  const pageIndex = tabIndexForPath(pathname)
  const activeIndex = tinaOpen ? 3 : pageIndex
  const previousIndex = tinaOpen || !previousPathname ? activeIndex : tabIndexForPath(previousPathname)

  return (
    <>
      {/* 底部滚动边缘柔和渐隐 */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 bottom-0 z-40 h-[104px] md:hidden"
        style={{
          background: paperSurface
            ? "var(--scroll-fade-bottom-paper)"
            : "var(--scroll-fade-bottom-grouped)",
        }}
      />

      <nav
        data-testid="mobile-tab-bar"
        data-no-tip
        aria-label="移动端主导航"
        className="pointer-events-none fixed inset-x-0 bottom-[max(14px,env(safe-area-inset-bottom))] z-[45] flex items-center justify-center gap-2.5 px-4 md:hidden"
      >
        <div className="liquid-glass pointer-events-auto relative flex h-[58px] max-w-[300px] flex-1 items-center rounded-full px-1.5">
          <LiquidTabPill activeIndex={activeIndex} previousIndex={previousIndex} />
          {MOBILE_TABS.map((tab, index) => {
            const Icon = tab.icon
            const active = activeIndex === index
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => {
                  if (tab.key === "study") {
                    toggleTina()
                  } else if (tab.to) {
                    navigate(tab.to)
                  }
                }}
                aria-haspopup={tab.key === "study" ? "dialog" : undefined}
                aria-expanded={tab.key === "study" ? tinaOpen : undefined}
                aria-current={tab.key !== "study" && pageIndex === index ? "page" : undefined}
                className={cn(
                  "relative flex h-[46px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full transition-[color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy active:scale-[0.96] active:[transition-duration:var(--dur-press)] motion-reduce:active:scale-100",
                  active ? "text-sea" : "text-ink-soft",
                )}
              >
                <Icon className="h-[18px] w-[18px]" strokeWidth={active ? 2.1 : 1.65} />
                <span className="text-[10.5px] font-medium leading-none">{tab.label}</span>
              </button>
            )
          })}
        </div>

        {/* 独立圆形 Liquid Glass 相机岛（接入真实拍图发给 Tina，样式全走 CSS Token） */}
        <button
          type="button"
          onClick={openTinaCamera}
          aria-label="拍照提问或上传错题"
          className="liquid-glass-camera pointer-events-auto flex h-[58px] w-[58px] shrink-0 items-center justify-center rounded-full text-action-foreground transition-transform [transition-duration:var(--dur-press-release)] ease-out-snappy active:scale-[0.93] active:[transition-duration:var(--dur-press)] motion-reduce:active:scale-100"
        >
          <Camera className="h-[21px] w-[21px]" strokeWidth={1.9} />
        </button>
      </nav>
    </>
  )
}
