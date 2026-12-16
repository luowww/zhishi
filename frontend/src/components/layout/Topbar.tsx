import { PanelRight, Sparkles } from "lucide-react"
import { useLocation } from "react-router-dom"
import { hasDedicatedAiStream } from "@/data/nav"
import { useUI } from "@/context/UIContext"
import { BRAND_CONFIG } from "@/lib/brand"
import { cn } from "@/lib/utils"

const titleMap: Record<string, string> = {
  "/": "今日",
  "/home": "今日",
  "/calendar": "学习日历",
  "/tina": "Tina",
  "/chat": "Tina",
  "/library": "资料",
  "/practice": "刷题",
  "/errors": "刷题",
  "/notes": "笔记",
  "/knowledge/upload": "导入资料",
  "/quiz": "资料",
  "/study": "资料",
  "/study/graph": "知识图谱",
  "/study/practice": "刷题",
  "/analytics": "学情",
  "/profile": "设置",
  "/settings": "设置",
  "/plugins": "插件",
}

function resolveTitle(pathname: string): string {
  if (titleMap[pathname]) return titleMap[pathname]
  if (pathname.startsWith("/notes/")) return "笔记"
  if (pathname.startsWith("/companion/doc/") || pathname.startsWith("/study/workspace/")) return "资料伴读"
  if (pathname.startsWith("/library/") || pathname.startsWith("/quiz/doc/")) return "资料详情"
  if (pathname.startsWith("/exam-papers")) return "真题试卷"
  if (pathname.startsWith("/analytics/report")) return "学情报告"
  return BRAND_CONFIG.name
}

const HIDE_TOPBAR_TITLE_ROUTES = new Set([
  "/",
  "/home",
  "/library",
  "/practice",
  "/errors",
  "/notes",
  "/study",
  "/quiz",
  "/analytics",
  "/plugins",
  "/settings",
])

export function Topbar() {
  const location = useLocation()
  const { tinaOpen, toggleTina } = useUI()
  const title = resolveTitle(location.pathname)
  const isDesktopShell =
    typeof window !== "undefined" && Boolean(window.zhishi?.isElectron)
  const isTinaPage = location.pathname === "/tina"
  const dedicatedAi = hasDedicatedAiStream(location.pathname)
  const hideTitle =
    HIDE_TOPBAR_TITLE_ROUTES.has(location.pathname) ||
    location.pathname.startsWith("/analytics/report") ||
    location.pathname.startsWith("/exam-papers") ||
    location.pathname.startsWith("/plugins/")

  // 桌面 Electron 自带 40px 极简窗栏；非 Tina 独立页面若自带 H1，桌面不再额外占用顶栏高度
  if (isDesktopShell && hideTitle && !isTinaPage) {
    return null
  }

  return (
    <header
      data-no-tip
      className="relative z-[40] hidden h-[48px] shrink-0 items-center gap-3 bg-transparent px-6 select-none md:flex"
    >
      <div className="min-w-0 shrink-0">
        {!hideTitle && (
          <div className="truncate text-[13.5px] font-medium text-ink-soft">{title}</div>
        )}
      </div>

      <div id="topbar-tina-actions" className="hidden shrink-0 items-center gap-1.5 md:flex" />
      <div className="flex-1" />
      <div id="topbar-canvas-actions" className="hidden shrink-0 items-center gap-1.5 lg:flex" />

      {!isDesktopShell && !dedicatedAi && (
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={toggleTina}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors active:scale-95",
              tinaOpen
                ? "bg-sea-subtle text-sea"
                : "text-ink-soft hover:bg-hover-soft hover:text-ink",
            )}
            aria-label="Tina 伴读"
            aria-pressed={tinaOpen}
            title="展开/收起 Tina 伴读栏（Ctrl+J）"
          >
            <Sparkles className="h-3.5 w-3.5" strokeWidth={1.8} />
            <span>Tina 伴读</span>
            <PanelRight className="h-3.5 w-3.5 opacity-70" strokeWidth={1.7} />
          </button>
        </div>
      )}
    </header>
  )
}
