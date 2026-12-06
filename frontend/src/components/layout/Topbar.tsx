import { useState, useRef, useEffect } from "react"
import { LogOut, Menu, Moon, PanelRight, Settings, Sun } from "lucide-react"
import { useLocation, useNavigate } from "react-router-dom"
import { useTheme } from "next-themes"
import { useUI } from "@/context/UIContext"
import { useAuth } from "@/context/AuthContext"
import { useSyncStatus } from "@/context/SyncStatusContext"
import { useTinaCrisis } from "@/context/TinaCrisisContext"
import { BRAND_CONFIG } from "@/lib/brand"
import { cn } from "@/lib/utils"

const titleMap: Record<string, string> = {
  "/": "首页",
  "/chat": "Tina",
  "/notes": "笔记",
  "/knowledge/upload": "上传资料",
  "/quiz": "资料",
  "/quiz/practice": "刷题",
  "/quiz/ongoing": "刷题",
  "/study": "学习",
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
  if (pathname.startsWith("/study/workspace/")) return true
  if (pathname.startsWith("/training/targeted")) return true
  return false
}

export function Topbar() {
  const location = useLocation()
  const navigate = useNavigate()
  const { rightPanelOpen, toggleRightPanel, toggleMobileMenu } = useUI()
  const { user, logout } = useAuth()
  const { zhixu, state: syncState } = useSyncStatus()
  const { resolvedTheme, setTheme } = useTheme()
  const { active: crisisLocked } = useTinaCrisis()
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const title = resolveTitle(location.pathname)
  const isHome = location.pathname === "/"
  const hideTitle = shouldHideTopbarTitle(location.pathname)
  const isDark = resolvedTheme === "dark"

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    if (menuOpen) {
      document.addEventListener("mousedown", handleClickOutside)
      return () => document.removeEventListener("mousedown", handleClickOutside)
    }
  }, [menuOpen])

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

        {/* 个人精简菜单 */}
        <div ref={menuRef} className="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            className="flex items-center justify-center size-9 rounded-full border-2 border-surface bg-primary-soft text-primary text-small font-bold cursor-pointer shadow-xs transition-fine can-hover:hover:border-primary/30 focus-ring active:scale-95"
            aria-label="个人菜单"
            title={user?.nickname || "个人菜单"}
          >
            {user?.nickname?.charAt(0) || "?"}
          </button>

          {menuOpen && (
            <div className="absolute right-0 top-11 w-52 bg-popover border border-line-light rounded-xl shadow-md py-1.5 z-50 animate-in fade-in-0 zoom-in-95 duration-150">
              <div className="px-3.5 py-2 border-b border-line-light">
                <div className="text-sm font-semibold text-ink truncate">
                  {user?.nickname || "学习者"}
                </div>
                <div className="text-micro text-ink-disabled mt-0.5 truncate">
                  {zhixu?.logged_in
                    ? zhixu.email || `${BRAND_CONFIG.name} · 云端已连接`
                    : syncState === "error"
                      ? `${BRAND_CONFIG.name} · 同步异常`
                      : `${BRAND_CONFIG.name} · 离线模式`}
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  setTheme(isDark ? "light" : "dark")
                  setMenuOpen(false)
                }}
                className="w-full flex items-center gap-2.5 px-3.5 py-2 text-caption text-ink-soft can-hover:hover:text-ink can-hover:hover:bg-surface-soft transition-colors"
              >
                {isDark ? <Sun className="w-4 h-4 text-ink-disabled" strokeWidth={2} /> : <Moon className="w-4 h-4 text-ink-disabled" strokeWidth={2} />}
                {isDark ? "切到浅色模式" : "切到深色模式"}
              </button>

              <button
                type="button"
                onClick={() => {
                  if (crisisLocked) return
                  setMenuOpen(false)
                  navigate("/settings")
                }}
                className="w-full flex items-center gap-2.5 px-3.5 py-2 text-caption text-ink-soft can-hover:hover:text-ink can-hover:hover:bg-surface-soft transition-colors"
              >
                <Settings className="w-4 h-4 text-ink-disabled" strokeWidth={2} />
                偏好设置
              </button>

              <button
                type="button"
                onClick={() => {
                  if (crisisLocked) return
                  setMenuOpen(false)
                  void logout().finally(() => navigate("/login"))
                }}
                className="w-full flex items-center gap-2.5 px-3.5 py-2 text-caption text-ink-soft can-hover:hover:text-danger can-hover:hover:bg-danger-soft transition-colors border-t border-line-light"
              >
                <LogOut className="w-4 h-4" strokeWidth={2} />
                退出登录
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  )
}
