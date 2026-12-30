import { BrowserRouter } from "react-router-dom"
import { useEffect, useSyncExternalStore } from "react"
import { ThemeProvider, useTheme } from "next-themes"
import { toast } from "sonner"
import { UIProvider } from "@/context/UIContext"
import { AuthProvider, useAuth } from "@/context/AuthContext"
import { SyncStatusProvider } from "@/context/SyncStatusContext"
import { TinaCrisisProvider } from "@/context/TinaCrisisContext"
import { AppRoutes } from "@/routes"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DesktopTitlebar } from "@/components/layout/DesktopTitlebar"
import { GlobalTipCapture } from "@/components/layout/GlobalTipCapture"
import { UpdatePrompt } from "@/features/updates/UpdatePrompt"
import { useActiveTime } from "@/hooks/useActiveTime"
import { useCloudActivityHeartbeat } from "@/hooks/useCloudActivityHeartbeat"
import { achievementsApi, tasksApi } from "@/lib/api"
import { BRAND_CONFIG } from "@/lib/brand"
import { planningGeneration, subscribePlanningGeneration } from "@/lib/planningCapability"
import { noticeTodayTasks, TASKS_EVENT } from "@/lib/taskNotify"
import { RouteMotionProvider } from "@/lib/routeMotion"

function ThemeMetaSync() {
  const { resolvedTheme } = useTheme()

  useEffect(() => {
    document.title = BRAND_CONFIG.name
  }, [])

  useEffect(() => {
    const color = getComputedStyle(document.documentElement).getPropertyValue("--shell").trim()
    const metas = document.querySelectorAll('meta[name="theme-color"]')
    metas.forEach((m) => m.setAttribute("content", color))
  }, [resolvedTheme])

  return null
}

function TaskWatcher() {
  const generation = useSyncExternalStore(subscribePlanningGeneration, planningGeneration)
  useEffect(() => {
    let cancelled = false
    let timer = 0
    let revision = 0
    const onTasks = () => { revision += 1 }
    const current = () => !cancelled && planningGeneration() === generation
    const tick = () => {
      const requested = revision
      tasksApi
        .getToday()
        .then((res) => {
          if (!current()) return
          if (requested === revision) noticeTodayTasks(res)
          const wait = res.refill_pending ? 2500 : 180_000
          timer = window.setTimeout(tick, wait)
        })
        .catch(() => {
          if (current()) timer = window.setTimeout(tick, 180_000)
        })
    }
    window.addEventListener(TASKS_EVENT, onTasks)
    tick()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      window.removeEventListener(TASKS_EVENT, onTasks)
    }
  }, [generation])
  return null
}

/** 登录后检查一次新解锁成就，弹出提示（惰性判定由后端完成）。 */
function AchievementWatcher() {
  useEffect(() => {
    let cancelled = false
    achievementsApi
      .list()
      .then((res) => {
        if (cancelled) return
        const fresh = (res.achievements || []).filter((a) =>
          res.newly_unlocked.includes(a.id)
        )
        fresh.forEach((a) => toast.success(`解锁成就：${a.name}`, { icon: "🏆" }))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  return null
}

/** 仅在已登录态激活后台轮询与活跃时长埋点，避免未登录页刷 401 */
export function AuthenticatedWatchers() {
  const { authPhase } = useAuth()
  const authed = authPhase === "authed"
  useActiveTime(authed)
  useCloudActivityHeartbeat(authed)
  if (!authed) return null
  return (
    <>
      <AchievementWatcher />
      <TaskWatcher />
    </>
  )
}

function App() {
  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      storageKey="zhujian.theme"
      disableTransitionOnChange
    >
      <UIProvider>
        <BrowserRouter
          future={{
            v7_startTransition: true,
            v7_relativeSplatPath: true,
          }}
        >
          <div className="flex h-dvh flex-col overflow-hidden">
            <DesktopTitlebar />
            <div className="min-h-0 flex-1">
              <ThemeMetaSync />
              <AuthProvider>
                <SyncStatusProvider>
                  <TinaCrisisProvider>
                    <TooltipProvider>
                      <RouteMotionProvider>
                        <AppRoutes />
                      </RouteMotionProvider>
                    </TooltipProvider>
                    <GlobalTipCapture />
                    <AuthenticatedWatchers />
                    <UpdatePrompt />
                    <Toaster closeButton />
                  </TinaCrisisProvider>
                </SyncStatusProvider>
              </AuthProvider>
            </div>
          </div>
        </BrowserRouter>
      </UIProvider>
    </ThemeProvider>
  )
}

export default App
