import { useState, useRef, useEffect } from "react"
import { LogOut, Menu, Moon, PanelLeft, PanelRight, Settings, Sun } from "lucide-react"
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

export function Topbar() {
  const location = useLocation()
  const navigate = useNavigate()
  const { rightPanelOpen, toggleRightPanel, toggleMobileMenu, toggleSidebar } = useUI()
  const { user, logout } = useAuth()
  const { zhixu, state: syncState } = useSyncStatus()
  const { resolvedTheme, setTheme } = useTheme()
  const { active: crisisLocked } = useTinaCrisis()
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const title = resolveTitle(location.pathname)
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
      className="relative z-[45] shrink-0 border-b border-line-light bg-header-glass flex items-center gap-2.5 px-3.5 md:px-5 h-[calc(3.25rem+env(safe-area-inset-top))] pt-[env(safe-area-inset-top)] select-none"
    >
      {/* 手机端：打开完整侧栏抽屉（承接任务/英语卷子/进度/插件/设置） */}
      <button
        type="button"
        onClick={toggleMobileMenu}
        className="md:hidden inline-flex items-center justify-center w-11 h-11 rounded-sm text-ink-soft can-hover:hover:bg-paper-2 can-hover:hover:text-ink transition-colors -ml-1.5 active:scale-95"
        aria-label="打开导航菜单"
      >
        <Menu className="w-5 h-5" strokeWidth={1.9} />
      </button>

      {/* 桌面 & 平板：折叠/展开左侧栏 */}
      <button
        type="button"
        onClick={toggleSidebar}
        className="hidden md:inline-flex items-center justify-center w-9 h-9 rounded-sm text-ink-soft can-hover:hover:bg-paper-2 can-hover:hover:text-ink transition-colors -ml-1 active:scale-95"
        aria-label="切换侧边栏"
        title="切换侧边栏"
      >
        <PanelLeft className="w-[18px] h-[18px]" strokeWidth={1.85} />
      </button>

      {/* 当前页标题 */}
      <div className="flex items-center min-w-0">
        <span className="text-[15px] font-semibold tracking-tight text-ink truncate">{title}</span>
      </div>

      <div className="flex-1" />

      {/* 右侧精简客户端操作（去 Web 化：无 WiFi / 服务器设置 / 浏览器全屏） */}
      <div className="flex items-center gap-1.5 shrink-0">
        {/* 手机端快捷明暗切换（桌面/平板已在侧栏底部常驻） */}
        <button
          type="button"
          onClick={() => setTheme(isDark ? "light" : "dark")}
          className="md:hidden inline-flex items-center justify-center w-11 h-11 rounded-sm text-ink-soft can-hover:hover:bg-paper-2 can-hover:hover:text-ink transition-colors active:scale-95"
          aria-label={isDark ? "切换到浅色模式" : "切换到深色模式"}
        >
          {isDark ? <Sun className="w-[18px] h-[18px]" strokeWidth={1.9} /> : <Moon className="w-[18px] h-[18px]" strokeWidth={1.9} />}
        </button>

        {/* 桌面 & 平板：今日状态抽屉开关 */}
        <button
          type="button"
          onClick={toggleRightPanel}
          className={cn(
            "hidden md:inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-sm border text-caption font-medium transition-all duration-150 active:scale-[0.98]",
            rightPanelOpen
              ? "bg-action text-action-foreground border-transparent shadow-xs"
              : "bg-surface text-ink-soft border-line shadow-xs can-hover:hover:border-line-strong can-hover:hover:text-ink",
          )}
          aria-label="今日状态"
          aria-expanded={rightPanelOpen}
          title={rightPanelOpen ? "关闭今日状态" : "打开今日状态"}
        >
          <PanelRight className="w-3.5 h-3.5" strokeWidth={2} />
          <span>今日状态</span>
        </button>

        {/* 个人精简菜单 */}
        <div ref={menuRef} className="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            className="flex items-center justify-center w-10 h-10 md:w-8 md:h-8 rounded-full bg-sea-subtle text-sea text-small font-semibold cursor-pointer ring-1 ring-sea/15 transition-all can-hover:hover:ring-sea/40 active:scale-95"
            aria-label="个人菜单"
            title={user?.nickname || "个人菜单"}
          >
            {user?.nickname?.charAt(0) || "?"}
          </button>

          {menuOpen && (
            <div className="absolute right-0 top-10 w-48 bg-popover border border-line rounded-lg shadow-float py-1 z-50 animate-in fade-in-0 zoom-in-95 duration-150">
              <div className="px-3 py-2 border-b border-line-light">
                <div className="text-[13.5px] font-semibold text-ink truncate">
                  {user?.nickname || "学习者"}
                </div>
                <div className="text-[11px] text-ink-soft mt-0.5 truncate">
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
                className="w-full flex items-center gap-2.5 px-3 py-2 text-[13px] text-ink-soft can-hover:hover:text-ink can-hover:hover:bg-paper-2 transition-colors"
              >
                {isDark ? <Sun className="w-4 h-4 text-ink-disabled" strokeWidth={1.9} /> : <Moon className="w-4 h-4 text-ink-disabled" strokeWidth={1.9} />}
                {isDark ? "切到浅色模式" : "切到深色模式"}
              </button>

              <button
                type="button"
                onClick={() => {
                  if (crisisLocked) return
                  setMenuOpen(false)
                  navigate("/settings")
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 text-[13px] text-ink-soft can-hover:hover:text-ink can-hover:hover:bg-paper-2 transition-colors"
              >
                <Settings className="w-4 h-4 text-ink-disabled" strokeWidth={1.9} />
                偏好设置
              </button>

              <button
                type="button"
                onClick={() => {
                  if (crisisLocked) return
                  setMenuOpen(false)
                  void logout().finally(() => navigate("/login"))
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 text-[13px] text-ink-soft can-hover:hover:text-danger can-hover:hover:bg-danger-soft transition-colors border-t border-line-light"
              >
                <LogOut className="w-4 h-4" strokeWidth={1.9} />
                退出登录
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  )
}
