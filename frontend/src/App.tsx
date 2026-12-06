import { BrowserRouter } from "react-router-dom"
import { lazy, Suspense, useEffect } from "react"
import { ThemeProvider, useTheme } from "next-themes"
import { toast } from "sonner"
import { UIProvider } from "@/context/UIContext"
import { AuthProvider, useAuth } from "@/context/AuthContext"
import { SyncStatusProvider } from "@/context/SyncStatusContext"
import { TinaCrisisProvider } from "@/context/TinaCrisisContext"
import { AppRoutes } from "@/routes"
import { Toaster } from "@/components/ui/sonner"
import { TinaEscapeOverlay } from "@/components/layout/TinaEscapeOverlay"
import { TinaCrisisLock } from "@/components/layout/TinaCrisisLock"
import { GlobalTipCapture } from "@/components/layout/GlobalTipCapture"
import { useActiveTime } from "@/hooks/useActiveTime"
import { achievementsApi, tasksApi } from "@/lib/api"
import { BRAND_CONFIG } from "@/lib/brand"
import { noticeTodayTasks } from "@/lib/taskNotify"

const DevStylePreviewOverlay = import.meta.env.DEV
  ? lazy(() =>
      import("@/features/style-lab/DevStylePreviewOverlay").then((m) => ({
        default: m.DevStylePreviewOverlay,
      })),
    )
  : null

function ThemeMetaSync() {
  const { resolvedTheme } = useTheme()

  useEffect(() => {
    document.title = BRAND_CONFIG.name
  }, [])

  useEffect(() => {
    const color = resolvedTheme === "dark" ? "#111317" : "#FAF9F8"
    const metas = document.querySelectorAll('meta[name="theme-color"]')
    metas.forEach((m) => m.setAttribute("content", color))
  }, [resolvedTheme])

  return null
}

function TaskWatcher() {
  useEffect(() => {
    let cancelled = false
    let timer = 0
    const tick = () => {
      tasksApi
        .getToday()
        .then((res) => {
          if (cancelled) return
          noticeTodayTasks(res)
          const wait = res.refill_pending ? 2500 : 180_000
          timer = window.setTimeout(tick, wait)
        })
        .catch(() => {
          if (!cancelled) timer = window.setTimeout(tick, 180_000)
        })
    }
    tick()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [])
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
      <ThemeMetaSync />
      <UIProvider>
        <AuthProvider>
          <BrowserRouter
            future={{
              v7_startTransition: true,
              v7_relativeSplatPath: true,
            }}
          >
            <SyncStatusProvider>
              <TinaCrisisProvider>
                <TinaCrisisLock />
                <AppRoutes />
                <GlobalTipCapture />
                <AuthenticatedWatchers />
                <Toaster closeButton />
                <TinaEscapeOverlay />
                {DevStylePreviewOverlay ? (
                  <Suspense fallback={null}>
                    <DevStylePreviewOverlay />
                  </Suspense>
                ) : null}
              </TinaCrisisProvider>
            </SyncStatusProvider>
          </BrowserRouter>
        </AuthProvider>
      </UIProvider>
    </ThemeProvider>
  )
}

export default App
