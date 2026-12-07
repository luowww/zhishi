import { useState, useEffect } from "react"
import { Link, useNavigate } from "react-router-dom"
import { ArrowRight, CheckCircle2, Clock, Flame, Pencil, Target } from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { DayCompleteCard, TaskRefillHint, TodayTaskSection } from "@/components/blocks/DayCompleteCard"
import { TaskAgentWriting } from "@/components/blocks/TaskAgentWriting"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { useAuth } from "@/context/AuthContext"
import { analyticsApi, tasksApi, profileApi } from "@/lib/api"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { formatAccuracy } from "@/lib/utils"
import { isTodayTasksSnapshot, noticeTodayTasks, TASKS_EVENT } from "@/lib/taskNotify"
import type { ActivityStats, LearningStats, StreakStats, TodayTasksResult } from "@/types"

const GOAL_FOOTER_PILL_CLASS =
  "inline-flex items-center gap-1.5 rounded-full bg-paper-2 px-3 py-1.5 text-xs font-medium text-ink-soft transition-fine can-hover:hover:bg-primary-soft can-hover:hover:text-primary focus-ring"

function getTimeGreeting(): string {
  const hour = new Date().getHours()
  if (hour < 6) return "深夜好"
  if (hour < 9) return "早上好"
  if (hour < 12) return "上午好"
  if (hour < 14) return "中午好"
  if (hour < 18) return "下午好"
  return "晚上好"
}

function formatStudyDuration(seconds: number): { value: string; unit: string } {
  if (seconds < 60) return { value: seconds > 0 ? "<1" : "0", unit: "分钟" }
  const mins = Math.round(seconds / 60)
  if (mins < 60) return { value: String(mins), unit: "分钟" }
  const hours = (mins / 60).toFixed(1).replace(/\.0$/, "")
  return { value: hours, unit: "小时" }
}

function daysUntil(validUntil?: string | null): number | null {
  if (!validUntil) return null
  const datePart = validUntil.slice(0, 10)
  const target = new Date(`${datePart}T00:00:00`)
  if (Number.isNaN(target.getTime())) return null
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((target.getTime() - today.getTime()) / (24 * 60 * 60 * 1000))
}

export function DashboardPage() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [greetingName, setGreetingName] = useState(user?.nickname || "")
  const [today, setToday] = useState<TodayTasksResult | null>(null)
  const [activity, setActivity] = useState<ActivityStats | null>(null)
  const [streak, setStreak] = useState<StreakStats | null>(null)
  const [stats, setStats] = useState<LearningStats | null>(null)
  const [goalDraft, setGoalDraft] = useState("")
  const [savingGoal, setSavingGoal] = useState(false)
  const [checkingGoal, setCheckingGoal] = useState(true)
  const [tasksLoading, setTasksLoading] = useState(false)
  const [editingGoal, setEditingGoal] = useState(false)

  // 切到首页时拉一次档案 + 目标，拉完重新读 profile
  usePageSync(["user_profiles", "goals"])
  useEffect(
    () =>
      onPageSynced(() => {
        profileApi
          .get()
          .then((profile) => {
            if (profile.goal?.text) setGoalDraft(profile.goal.text)
          })
          .catch(() => {})
      }),
    [],
  )

  useEffect(() => {
    let cancelled = false
    profileApi
      .get()
      .then((profile) => {
        if (cancelled) return
        if (!profile.has_goal && profile.onboarding_status !== "completed") {
          navigate("/onboarding", { replace: true })
          return
        }
        if (profile.nickname) setGreetingName(profile.nickname)
        if (profile.goal?.text) setGoalDraft(profile.goal.text)
        setCheckingGoal(false)
        setTasksLoading(true)

        // 并行拉取首页轻量学情数据，各自容错不阻塞主任务渲染
        analyticsApi.getActivity().then((r) => !cancelled && setActivity(r)).catch(() => {})
        analyticsApi.getStreak().then((r) => !cancelled && setStreak(r)).catch(() => {})
        analyticsApi.getStats().then((r) => !cancelled && setStats(r)).catch(() => {})

        return tasksApi.ensureToday()
      })
      .then((res) => {
        if (cancelled || !res) return
        setToday(res)
        if (res.goal?.text) setGoalDraft(res.goal.text)
        noticeTodayTasks(res)
      })
      .catch(() => {
        if (!cancelled) setCheckingGoal(false)
      })
      .finally(() => {
        if (!cancelled) setTasksLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [navigate])

  useEffect(() => {
    const onTasks = (ev: Event) => {
      const res = (ev as CustomEvent<TodayTasksResult>).detail
      if (!isTodayTasksSnapshot(res) || !res.tasks) return
      setToday((prev) => ({ ...(prev || res), ...res }))
      if (res.goal?.text) setGoalDraft(res.goal.text)
    }
    window.addEventListener(TASKS_EVENT, onTasks)
    return () => window.removeEventListener(TASKS_EVENT, onTasks)
  }, [])

  const saveGoal = async () => {
    const text = goalDraft.trim()
    if (!text || savingGoal) return
    setSavingGoal(true)
    try {
      await tasksApi.putGoal({ text })
      const res = await tasksApi.ensureToday()
      setToday(res)
      setEditingGoal(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存学习目标失败，请稍后重试")
    } finally {
      setSavingGoal(false)
    }
  }

  useEffect(() => {
    if (user?.nickname) setGreetingName(user.nickname)
  }, [user])

  if (checkingGoal) {
    return (
      <AppShell maxWidth={1180}>
        <div className="space-y-5 sm:space-y-6">
          <Skeleton className="h-9 w-48 rounded-lg" />
          <Skeleton className="h-36 rounded-2xl" />
          <div className="space-y-3">
            <Skeleton className="h-6 w-36 rounded-md" />
            <Skeleton className="h-24 rounded-2xl" />
            <Skeleton className="h-24 rounded-2xl" />
          </div>
        </div>
      </AppShell>
    )
  }

  const goalText = today?.goal?.text || goalDraft.trim()
  const hasGoal = Boolean(goalText)
  const daysLeft = hasGoal ? daysUntil(today?.goal?.valid_until) : null
  const allTasks = today?.tasks || []
  const doneCount = allTasks.filter((t) => t.status === "completed").length
  const totalCount = allTasks.length
  const studyDur = formatStudyDuration(activity?.today_active_seconds ?? 0)
  const accStr = formatAccuracy(stats?.questions?.accuracy_rate)
  const answeredTotal = stats?.questions?.answered ?? 0
  const chatHref = today?.onboarding_session_id
    ? `/chat?session=${encodeURIComponent(today.onboarding_session_id)}`
    : "/chat"

  return (
    <AppShell maxWidth={1180}>
      <div className="space-y-5 sm:space-y-6">
        {/* 1:1 外部端裸露 28px 问候标题（无卡片外框） */}
        <header>
          <h1 className="text-page-title text-ink">
            {getTimeGreeting()}，{greetingName || "同学"}
          </h1>
        </header>

        {/* 1:1 外部端通栏 24px 大圆角「我的目标」主卡片 */}
        <section
          aria-label="我的目标"
          className="rounded-2xl border border-line-soft bg-surface p-4 shadow-sm sm:p-6"
        >
          {hasGoal && !editingGoal ? (
            <>
              <div className="flex flex-col gap-3.5 sm:flex-row sm:items-start sm:justify-between sm:gap-5">
                <div className="min-w-0 flex-1">
                  <p className="text-overline font-semibold text-primary">当前学习目标</p>
                  <p className="mt-1 break-words text-base font-semibold leading-snug text-ink sm:text-lg">
                    {goalText}
                  </p>
                  <p className="mt-1.5 text-micro text-ink-disabled">
                    {daysLeft == null
                      ? "按当前目标持续推进"
                      : daysLeft > 0
                        ? `距目标还有 ${daysLeft} 天`
                        : daysLeft === 0
                          ? "目标日期就是今天"
                          : `目标日期已过 ${Math.abs(daysLeft)} 天`}
                  </p>
                </div>

                <div className="flex flex-col gap-2.5 border-t border-line-soft/60 pt-3 sm:shrink-0 sm:flex-row sm:items-center sm:justify-end sm:border-0 sm:pt-0">
                  {answeredTotal > 0 && accStr !== "—" ? (
                    <Link
                      to="/analytics"
                      aria-label={`累计正确率 ${accStr}，前往进度`}
                      className="inline-flex self-start items-baseline gap-2 rounded-xl px-1 py-0.5 transition-fine can-hover:hover:bg-paper focus-ring sm:self-auto sm:flex-col sm:items-end sm:gap-0 sm:px-2.5 sm:py-1 sm:text-right"
                    >
                      <span className="text-overline text-ink-disabled">正确率</span>
                      <span className="text-lg font-bold leading-tight tabular-nums text-primary sm:text-xl">
                        {accStr}
                      </span>
                    </Link>
                  ) : (
                    <Link
                      to="/analytics"
                      aria-label="学情进度待诊断，前往进度"
                      className="inline-flex self-start items-center gap-1.5 rounded-full bg-paper-2 px-3 py-1.5 text-micro text-ink-soft transition-fine can-hover:hover:bg-primary-soft can-hover:hover:text-primary focus-ring sm:self-auto"
                    >
                      <span>学情</span>
                      <span className="font-semibold text-ink">待诊断</span>
                    </Link>
                  )}

                  <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center sm:gap-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        setGoalDraft(goalText)
                        setEditingGoal(true)
                      }}
                      className="inline-flex h-9 items-center justify-center gap-1 rounded-full border border-line-soft bg-paper px-3.5 text-xs font-medium text-ink-soft transition-fine can-hover:hover:border-primary/40 can-hover:hover:text-primary focus-ring"
                    >
                      <Pencil className="size-3 shrink-0" strokeWidth={2} aria-hidden="true" />
                      编辑目标
                    </button>

                    <Link
                      to={chatHref}
                      className="inline-flex h-9 items-center justify-center rounded-full border border-line-soft bg-paper px-3.5 text-xs font-medium text-ink-soft transition-fine can-hover:hover:border-primary/40 can-hover:hover:text-primary focus-ring"
                    >
                      和 Tina 调整目标
                    </Link>
                  </div>
                </div>
              </div>

              {/* 目标卡底部轻量节奏胶囊条（收口本地端学习时长与连续天数，保持首页安静） */}
              <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-line-soft/80 pt-3.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Link to="/analytics" className={`${GOAL_FOOTER_PILL_CLASS} tabular-nums`}>
                    <Clock className="size-3.5 shrink-0 text-primary" strokeWidth={2} aria-hidden="true" />
                    <span>今日学习 {studyDur.value} {studyDur.unit}</span>
                  </Link>
                  {streak && (
                    <Link to="/analytics" className={`${GOAL_FOOTER_PILL_CLASS} tabular-nums`}>
                      <Flame className="size-3.5 shrink-0 text-ember" strokeWidth={2} aria-hidden="true" />
                      <span>连续学习 {streak.current_streak} 天</span>
                    </Link>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Link to="/study" className={GOAL_FOOTER_PILL_CLASS}>
                    <span>进入学习关卡</span>
                    <ArrowRight className="size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" />
                  </Link>
                  <Link to="/quiz" className={GOAL_FOOTER_PILL_CLASS}>
                    <span>打开资料库</span>
                  </Link>
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-col justify-between gap-3">
              <div>
                <p className="inline-flex items-center gap-1.5 text-overline font-semibold text-primary">
                  <Target className="size-3.5" strokeWidth={2} aria-hidden="true" />
                  {hasGoal ? "编辑当前学习目标" : "写下这段时间要学什么"}
                </p>
                <p className="mt-1 text-caption text-ink-soft">
                  一句话即可，Tina 会围绕它排布每日行动
                </p>
              </div>
              <div className="flex flex-col sm:flex-row gap-2.5">
                <Input
                  type="text"
                  value={goalDraft}
                  onChange={(e) => setGoalDraft(e.target.value)}
                  placeholder="例如：备考 408，先把四门课过一轮"
                  className="flex-1"
                />
                <div className="flex gap-2 shrink-0">
                  <Button onClick={() => void saveGoal()} disabled={savingGoal || !goalDraft.trim()}>
                    {today?.goal ? "更新" : "保存"}
                  </Button>
                  {hasGoal ? (
                    <Button variant="ghost" onClick={() => setEditingGoal(false)}>
                      取消
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* 1:1 外部端「今日任务」区块 */}
        <section aria-label="今日任务">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex flex-wrap items-baseline gap-2.5">
              <h2 className="text-lg font-bold text-ink">今日任务</h2>
              <span className="text-micro text-ink-disabled tabular-nums">
                {tasksLoading
                  ? "正在排期…"
                  : totalCount > 0
                    ? `已完成 ${doneCount}/${totalCount}`
                    : "按学习节奏自动安排"}
              </span>
            </div>
            <button
              type="button"
              onClick={() => navigate("/tasks")}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary transition-fine can-hover:hover:underline focus-ring"
            >
              <span>全部任务</span>
              <ArrowRight className="size-3.5" strokeWidth={2} aria-hidden="true" />
            </button>
          </div>

          {!allTasks.length && !today?.refill_pending && !today?.day_complete ? (
            tasksLoading ? (
              <TaskAgentWriting />
            ) : (
              <div className="rounded-2xl border border-line-soft bg-surface p-6 shadow-sm text-center">
                <CheckCircle2 className="mx-auto mb-2.5 w-7 h-7 text-ink-disabled" strokeWidth={1.6} />
                <p className="text-body text-ink-soft">
                  {goalText
                    ? "今天暂未生成待办任务，可刷新拉取或直接进入学习关卡。"
                    : "今天的任务列表为空，设置目标后 Tina 会自动为你派发。"}
                </p>
                <div className="mt-4 flex items-center justify-center gap-2.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setTasksLoading(true)
                      void tasksApi
                        .ensureToday()
                        .then((res) => {
                          setToday(res)
                          noticeTodayTasks(res)
                        })
                        .catch((err: unknown) => {
                          toast.error(err instanceof Error ? err.message : "刷新任务失败，请稍后重试")
                        })
                        .finally(() => setTasksLoading(false))
                    }}
                  >
                    刷新任务
                  </Button>
                  <Button variant="primary" size="sm" onClick={() => navigate("/study")}>
                    进入学习关卡
                  </Button>
                </div>
              </div>
            )
          ) : (
            <TodayTaskSection
              tasks={allTasks}
              dayComplete={today?.day_complete}
              onGo={(task) => navigate(task.href || "/quiz")}
            >
              {today?.day_complete ? <DayCompleteCard /> : null}
              {today?.refill_pending ? <TaskRefillHint /> : null}
            </TodayTaskSection>
          )}
        </section>
      </div>
    </AppShell>
  )
}
