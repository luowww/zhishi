import { Menu, Moon, PanelRight, Sun } from "lucide-react"
import { useLocation } from "react-router-dom"
import { useTheme } from "next-themes"
import { useUI } from "@/context/UIContext"
import { BRAND_CONFIG } from "@/lib/brand"
import { cn } from "@/lib/utils"

const titleMap: Record<string, string> = {
  "/": "首页",
  // / 现在默认重定向到 /tina（对话优先工作台）；Dashboard 保留在 /home
  "/home": "首页",
  "/tina": "Tina",
  "/chat": "Tina",
  "/notes": "笔记",
  "/knowledge/upload": "上传资料",
  "/quiz": "资料",
  "/quiz/practice": "刷题",
  "/quiz/ongoing": "刷题",
  "/study": "学习",
  "/study/graph": "知识图谱",
  "/study/practice": "刷题记录",
  "/graph": "知识图谱",
  "/tasks": "任务",
  "/analytics": "进度",
  "/path": "学习路径",
  "/profile": "设置",
  "/settings": "设置",
  "/plugins": "插件",
  "/english/papers": "英语卷子",
  "/doc-parse": "解析工坊",
}

function resolveTitle(pathname: string): string {
  if (titleMap[pathname]) return titleMap[pathname]
  if (pathname.startsWith("/notes/")) return "笔记"
  if (pathname.startsWith("/companion/doc/")) return "阅读"
  if (pathname.startsWith("/quiz/doc/") || pathname.startsWith("/quiz/group/")) return "资料"
  if (pathname.startsWith("/quiz/session")) return "刷题"
  if (pathname.startsWith("/quiz/question/")) return "题目详情"
  if (pathname.startsWith("/study/")) return "学习"
  if (pathname.startsWith("/english/")) return "英语卷子"
  if (pathname.startsWith("/analytics/report")) return "学习报告"
  if (pathname.startsWith("/training/")) return "针对训练"
  return BRAND_CONFIG.name
}

const HIDE_TOPBAR_TITLE_ROUTES = new Set([
  "/notes",
  "/study",
  "/study/practice",
  "/quiz",
  "/tasks",
  "/english/papers",
  "/analytics",
  "/plugins",
  "/settings",
  "/doc-parse",
  "/knowledge/upload",
])

function shouldHideTopbarTitle(pathname: string): boolean {
  if (HIDE_TOPBAR_TITLE_ROUTES.has(pathname)) return true
  if (pathname.startsWith("/analytics/report")) return true
  if (pathname.startsWith("/study/workspace/")) return true
  if (pathname.startsWith("/training/targeted")) return true
  return false
}

export function Topbar() {
  const location = useLocation()
  const { rightPanelOpen, toggleRightPanel, toggleMobileMenu } = useUI()
  const { resolvedTheme, setTheme } = useTheme()
  const title = resolveTitle(location.pathname)
  const isHome = location.pathname === "/"
  const hideTitle = shouldHideTopbarTitle(location.pathname)
  const isDark = resolvedTheme === "dark"

  return (
    <header
      data-no-tip
      className="relative z-[45] shrink-0 bg-paper flex items-center gap-2 px-3 sm:gap-4 sm:px-6 lg:px-8 h-[calc(4rem+env(safe-area-inset-top))] pt-[env(safe-area-inset-top)] select-none"
    >
      {/* 手机端：打开完整侧栏抽屉 */}
      <button
        type="button"
        onClick={toggleMobileMenu}
        className="md:hidden inline-flex items-center justify-center h-11 w-11 rounded-xl text-ink-soft transition-fine can-hover:hover:bg-surface-hover can-hover:hover:text-ink focus-ring -ml-1 active:scale-95"
        aria-label="打开导航菜单"
      >
        <Menu className="w-5 h-5" strokeWidth={2} />
      </button>

      {/* 左侧：自带正文大标题的页面隐藏顶栏重复页名，首页退为轻面包屑，其余页显示页面名 */}
      <div className="min-w-0 flex-1 shrink-0 md:w-[160px] md:flex-none lg:w-[200px]">
        {hideTitle ? null : isHome ? (
          <span className="truncate-1 text-small font-medium text-ink-soft">{title}</span>
        ) : (
          <div className="truncate-1 text-lg font-semibold text-ink">{title}</div>
        )}
      </div>

      <div className="flex-1" />

      {/* 右侧：1:1 外部端极简图标操作区 */}
      <div className="flex items-center gap-2 shrink-0">
        {/* 手机端快捷明暗切换 */}
        <button
          type="button"
          onClick={() => setTheme(isDark ? "light" : "dark")}
          className="md:hidden inline-flex items-center justify-center h-11 w-11 rounded-xl text-ink-soft transition-fine can-hover:hover:bg-surface-hover can-hover:hover:text-ink focus-ring active:scale-95"
          aria-label={isDark ? "切换到浅色模式" : "切换到深色模式"}
        >
          {isDark ? <Sun className="w-[18px] h-[18px]" strokeWidth={2} /> : <Moon className="w-[18px] h-[18px]" strokeWidth={2} />}
        </button>

        {/* 桌面 & 平板：今日状态抽屉图标按钮（1:1 外部端 PanelRight 图标按钮） */}
        <button
          type="button"
          onClick={toggleRightPanel}
          className={cn(
            "hidden md:inline-flex items-center justify-center h-10 w-10 rounded-xl transition-fine focus-ring active:scale-95",
            rightPanelOpen
              ? "text-primary bg-primary-soft"
              : "text-ink-soft can-hover:hover:bg-primary-soft can-hover:hover:text-primary",
          )}
          aria-label="今日状态"
          aria-expanded={rightPanelOpen}
          title={rightPanelOpen ? "关闭今日状态" : "打开今日状态"}
        >
          <PanelRight className="w-[18px] h-[18px]" strokeWidth={2} />
        </button>

      </div>
    </header>
  )
}
