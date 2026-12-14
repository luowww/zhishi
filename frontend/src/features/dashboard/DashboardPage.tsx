import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import {
  ArrowUp,
  BookOpen,
  Camera,
  ChevronRight,
  RotateCcw,
  Settings,
  Upload,
} from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { InsetGroup, InsetRow } from "@/components/blocks/InsetGroup"
import { Skeleton } from "@/components/ui/skeleton"
import { useAuth } from "@/context/AuthContext"
import { useUI } from "@/context/UIContext"
import { analyticsApi, authApi, profileApi, tasksApi } from "@/lib/api"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { isTodayTasksSnapshot, noticeTodayTasks, TASKS_EVENT } from "@/lib/taskNotify"
import { formatAccuracy } from "@/lib/utils"
import type { ActivityStats, LearningStats, StreakStats, TodayTasksResult } from "@/types"

function daysUntil(validUntil?: string | null): number | null {
  if (!validUntil) return null
  const datePart = validUntil.slice(0, 10)
  const target = new Date(`${datePart}T00:00:00`)
  if (Number.isNaN(target.getTime())) return null
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((target.getTime() - today.getTime()) / (24 * 60 * 60 * 1000))
}

function resolveTaskRoute(task: { action_url?: string | null; kind?: string | null }): string {
  if (task.action_url && task.action_url.startsWith("/")) return task.action_url
  if (task.kind === "quiz") return "/errors"
  if (task.kind === "note") return "/notes"
  return "/library"
}

/**
 * 新版「今日」主页（02.05.02 & 02.05.03 冻结标准）：
 * - 桌面端：Claude 式极简聚焦（考情目标倒计时 + 居中输入框直发 Tina + 发丝线今日自动核销任务）
 * - 移动端：Apple iOS 26 Grouped Inset（30px Large Title + 当前优先焦点卡 + 双列指标卡 + 待核销分组列表）
 * - 100% 接入真实 profileApi / tasksApi / analyticsApi，无手动勾选 Checkbox
 */
export function DashboardPage() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const { openTinaWithPrompt, openTinaCamera } = useUI()

  const [today, setToday] = useState<TodayTasksResult | null>(null)
  const [activity, setActivity] = useState<ActivityStats | null>(null)
  const [streak, setStreak] = useState<StreakStats | null>(null)
  const [stats, setStats] = useState<LearningStats | null>(null)
  const [goalText, setGoalText] = useState("")
  const [loading, setLoading] = useState(true)
  const [promptInput, setPromptInput] = useState("")

  usePageSync(["user_profiles", "goals"])
  useEffect(
    () =>
      onPageSynced(() => {
        profileApi
          .get()
          .then((profile) => {
            if (profile.goal?.text) setGoalText(profile.goal.text)
          })
          .catch(() => {})
      }),
    [],
  )

  useEffect(() => {
    const onTasks = (ev: Event) => {
      const detail = (ev as CustomEvent).detail
      if (isTodayTasksSnapshot(detail) && "tasks" in detail) {
        setToday(detail as TodayTasksResult)
      }
    }
    window.addEventListener(TASKS_EVENT, onTasks)
    return () => window.removeEventListener(TASKS_EVENT, onTasks)
  }, [])

  useEffect(() => {
    let cancelled = false
    authApi
      .zhixuPull(["user_profiles", "goals"])
      .catch(() => null)
      .then(() => profileApi.get())
      .then((profile) => {
        if (cancelled) return
        if (!profile.has_goal && profile.onboarding_status !== "completed") {
          navigate("/onboarding", { replace: true })
          return
        }
        if (profile.goal?.text) setGoalText(profile.goal.text)

        analyticsApi.getActivity().then((r) => !cancelled && setActivity(r)).catch(() => {})
        analyticsApi.getStreak().then((r) => !cancelled && setStreak(r)).catch(() => {})
        analyticsApi.getStats().then((r) => !cancelled && setStats(r)).catch(() => {})

        return tasksApi.ensureToday()
      })
      .then((res) => {
        if (cancelled || !res) return
        setToday(res)
        if (res.goal?.text) setGoalText(res.goal.text)
        noticeTodayTasks(res)
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [navigate])

  const tasks = today?.tasks ?? []
  const pendingTasks = tasks.filter((t) => t.status !== "completed")
  const primaryTask = pendingTasks[0] ?? tasks[0] ?? null
  const remainingDays = daysUntil(today?.goal?.valid_until)
  const accuracyText =
    stats && typeof stats.questions?.accuracy_rate === "number"
      ? formatAccuracy(stats.questions.accuracy_rate)
      : "—"
  const streakDays = streak?.current_streak ?? 0
  const todayMinutes = Math.round((activity?.today_active_seconds ?? 0) / 60)

  const handleAskTina = () => {
    const q = promptInput.trim()
    if (!q) {
      toast.info("输入你想攻克的题目或问题，按回车发给 Tina")
      return
    }
    setPromptInput("")
    openTinaWithPrompt(q)
  }

  return (
    <AppShell maxWidth={960} mobileSurface="grouped">
      {/* ================= 移动端原生 Apple iOS 26 视图 (<md) ================= */}
      <div className="space-y-4 md:hidden">
        {/* Large Title + 右上角圆形 Liquid Glass 设置钮 */}
        <div className="flex items-end justify-between px-1 pt-1">
          <div>
            <div className="text-[12.5px] font-medium tabular-nums text-ink-disabled">
              {goalText || "个人认知工作台"}
              {remainingDays !== null && remainingDays >= 0 ? ` · 距目标 ${remainingDays} 天` : ""}
            </div>
            <h1 className="mt-0.5 text-[30px] font-bold leading-[1.15] tracking-[-0.028em] text-ink">
              今日
            </h1>
          </div>
          <button
            type="button"
            onClick={() => navigate("/settings")}
            aria-label="设置"
            className="liquid-glass-subtle flex h-[38px] w-[38px] items-center justify-center rounded-full text-sea transition-transform active:scale-95"
          >
            <Settings className="h-[17px] w-[17px]" strokeWidth={1.9} />
          </button>
        </div>

        {/* Hero 当前优先焦点卡 */}
        <div className="rounded-[22px] border border-line-light bg-ios-card p-4">
          {loading ? (
            <div className="space-y-2.5">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-6 w-3/4" />
              <Skeleton className="h-11 w-full rounded-[14px]" />
            </div>
          ) : primaryTask ? (
            <>
              <div className="flex items-center justify-between text-[12px]">
                <span className="font-medium text-sea">当前优先任务</span>
                <span className="font-mono tabular-nums text-success">
                  {tasks.filter((t) => t.status === "completed").length} / {tasks.length} 已核销
                </span>
              </div>
              <h2 className="mt-2 text-[17px] font-semibold leading-[1.4] tracking-[-0.01em] text-ink">
                {primaryTask.title}
              </h2>
              {primaryTask.description && (
                <p className="mt-1 text-[13px] leading-[1.55] text-ink-soft">
                  {primaryTask.description}
                </p>
              )}
              <button
                type="button"
                onClick={() => navigate(resolveTaskRoute(primaryTask))}
                className="mt-4 flex h-[44px] w-full items-center justify-center gap-1.5 rounded-[14px] bg-action text-[15px] font-medium text-action-foreground transition-transform active:scale-[0.98]"
              >
                开始完成
                <ChevronRight className="h-4 w-4" strokeWidth={2.2} />
              </button>
            </>
          ) : (
            <>
              <div className="text-[12px] font-medium text-sea">快速开始</div>
              <h2 className="mt-1.5 text-[17px] font-semibold text-ink">
                拍一道卡壳的题，或打开讲义开始伴读
              </h2>
              <div className="mt-3.5 grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={openTinaCamera}
                  className="flex h-[42px] items-center justify-center gap-1.5 rounded-[14px] bg-action text-[13.5px] font-medium text-action-foreground active:scale-[0.98]"
                >
                  <Camera className="h-4 w-4" />
                  拍题问 Tina
                </button>
                <button
                  type="button"
                  onClick={() => navigate("/library")}
                  className="flex h-[42px] items-center justify-center gap-1.5 rounded-[14px] bg-sea-subtle text-[13.5px] font-medium text-sea active:scale-[0.98]"
                >
                  <BookOpen className="h-4 w-4" />
                  进入资料
                </button>
              </div>
            </>
          )}
        </div>

        {/* 双列 Apple Health 风格核心指标卡 */}
        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => navigate("/analytics")}
            className="rounded-[20px] border border-line-light bg-ios-card p-3.5 text-left transition-transform active:scale-[0.98]"
          >
            <div className="text-[12px] font-medium text-ink-disabled">综合正确率</div>
            <div className="mt-1.5 text-[24px] font-bold tracking-[-0.02em] tabular-nums text-ink">
              {accuracyText}
            </div>
          </button>
          <button
            type="button"
            onClick={() => navigate("/analytics")}
            className="rounded-[20px] border border-line-light bg-ios-card p-3.5 text-left transition-transform active:scale-[0.98]"
          >
            <div className="text-[12px] font-medium text-ink-disabled">连续学习 / 今日</div>
            <div className="mt-1.5 flex items-baseline gap-1.5">
              <span className="text-[24px] font-bold tracking-[-0.02em] tabular-nums text-sea">
                {streakDays}
              </span>
              <span className="text-[12px] text-ink-soft tabular-nums">天 · {todayMinutes}m</span>
            </div>
          </button>
        </div>

        {/* 今日待核销分组列表 */}
        {tasks.length > 0 && (
          <InsetGroup title="今日任务" rightHint="作答自动核销">
            {tasks.map((task) => {
              const done = task.status === "completed"
              return (
                <InsetRow
                  key={task.id}
                  title={task.title}
                  subtitle={task.description || (done ? "已完成核销" : "点击前往完成")}
                  leading={
                    <span
                      className="block h-2 w-2 rounded-full"
                      style={{
                        backgroundColor: done ? "var(--success)" : "var(--action-bg)",
                      }}
                    />
                  }
                  onClick={() => navigate(resolveTaskRoute(task))}
                />
              )
            })}
          </InsetGroup>
        )}
      </div>

      {/* ================= 桌面端 Claude 风格极简聚焦视图 (md+) ================= */}
      <div className="hidden min-h-[calc(100dvh-110px)] flex-col items-center justify-center py-8 md:flex">
        <div className="w-full max-w-[660px]">
          <div className="text-center">
            <div className="text-[12.5px] tabular-nums text-ink-disabled">
              {goalText || `${user?.nickname || "学习者"} · 个人认知学习工作台`}
              {remainingDays !== null && remainingDays >= 0 ? ` · 距目标 ${remainingDays} 天` : ""}
            </div>
            <h1 className="mt-2.5 font-serif text-[30px] font-semibold tracking-[-0.02em] text-ink">
              今天想攻克哪一道题？
            </h1>
          </div>

          {/* 居中输入框（直发全局右侧 Tina 伴读栏，单层阴影海拔、零边框叠加鬼影） */}
          <div className="mt-7 rounded-2xl bg-surface px-4 pb-3 pt-3.5 shadow-md ring-1 ring-black/[0.05] dark:ring-white/[0.09]">
            <textarea
              rows={2}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  handleAskTina()
                }
              }}
              placeholder="贴入一道卡壳的题、输入当前困惑，按回车直接展开 Tina 伴读…"
              className="w-full resize-none bg-transparent text-[14.5px] leading-relaxed text-ink outline-none placeholder:text-ink-disabled"
            />
            <div className="mt-2 flex items-center justify-between">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={openTinaCamera}
                  className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[12px] text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
                >
                  <Camera className="h-3.5 w-3.5" />
                  拍题问 Tina
                </button>
                <button
                  type="button"
                  onClick={() => navigate("/practice?tab=errors")}
                  className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[12px] text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  错题空白二刷
                </button>
                <button
                  type="button"
                  onClick={() => navigate("/knowledge/upload")}
                  className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[12px] text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
                >
                  <Upload className="h-3.5 w-3.5" />
                  导入讲义/真题
                </button>
              </div>
              <button
                type="button"
                onClick={handleAskTina}
                aria-label="发送给 Tina"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-action text-action-foreground transition-transform active:scale-95"
              >
                <ArrowUp className="h-4 w-4" strokeWidth={2.2} />
              </button>
            </div>
          </div>

          {/* 极简发丝线今日任务列表（纯服务端作答核销，无手动勾选框） */}
          <div className="mt-10">
            <div className="mb-2 flex items-center justify-between text-[12px] text-ink-disabled">
              <span>今日任务</span>
              <span className="tabular-nums">
                连续 {streakDays} 天 · 正确率 {accuracyText} · 由真实作答自动核销
              </span>
            </div>

            {loading ? (
              <div className="space-y-3 border-t border-line-light pt-3">
                <Skeleton className="h-12 w-full rounded-xl" />
                <Skeleton className="h-12 w-full rounded-xl" />
              </div>
            ) : tasks.length === 0 ? (
              <div className="flex items-center justify-between border-t border-line-light py-5 text-[13.5px] text-ink-soft">
                <span>暂无待办任务，直接打开一份讲义或刷一组错题即可自动生成记录。</span>
                <button
                  type="button"
                  onClick={() => navigate("/library")}
                  className="shrink-0 font-medium text-sea hover:underline"
                >
                  前往资料与试卷 →
                </button>
              </div>
            ) : (
              <div>
                {tasks.map((task) => {
                  const done = task.status === "completed"
                  return (
                    <button
                      key={task.id}
                      type="button"
                      onClick={() => navigate(resolveTaskRoute(task))}
                      className="flex w-full items-center justify-between border-t border-line-light py-3.5 text-left transition-opacity hover:opacity-80"
                    >
                      <div className="min-w-0 pr-4">
                        <div className="truncate text-[14px] font-medium text-ink">{task.title}</div>
                        {task.description && (
                          <div className="mt-0.5 truncate text-[12.5px] text-ink-disabled">
                            {task.description}
                          </div>
                        )}
                      </div>
                      <span
                        className="shrink-0 text-[12.5px] font-medium"
                        style={{ color: done ? "var(--success)" : "var(--sea)" }}
                      >
                        {done ? "已核销" : "去完成"}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </AppShell>
  )
}
