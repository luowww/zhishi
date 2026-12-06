import { useState, useEffect } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowRight, CheckCircle2, Clock, Flame, Pencil, Target, TrendingUp } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { SectionHeader } from "@/components/blocks/SectionHeader"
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

const quickPills = [
  { id: "study", label: "进入学习关卡", to: "/study" },
  { id: "quiz", label: "打开资料库", to: "/quiz" },
  { id: "progress", label: "学情进度", to: "/analytics" },
]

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

        // 并行拉取首页 KPI 数据，各自容错不阻塞主任务渲染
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
    } finally {
      setSavingGoal(false)
    }
  }

  useEffect(() => {
    if (user?.nickname) setGreetingName(user.nickname)
  }, [user])

  if (checkingGoal) {
    return (
      <AppShell maxWidth={1040}>
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <Skeleton className="h-32 rounded-lg" />
            <Skeleton className="h-32 rounded-lg" />
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <Skeleton className="h-24 rounded-lg" />
            <Skeleton className="h-24 rounded-lg" />
            <Skeleton className="h-24 rounded-lg" />
            <Skeleton className="h-24 rounded-lg" />
          </div>
          <Skeleton className="h-44 rounded-lg" />
        </div>
      </AppShell>
    )
  }

  const goalText = today?.goal?.text || goalDraft.trim()
  const allTasks = today?.tasks || []
  const pendingCount = allTasks.filter((t) => t.status === "pending").length
  const doneCount = allTasks.filter((t) => t.status === "completed").length
  const taskProgressPct = allTasks.length ? Math.round((doneCount / allTasks.length) * 100) : 0
  const studyDur = formatStudyDuration(activity?.today_active_seconds ?? 0)
  const quizMins = Math.round((activity?.today_quiz_seconds ?? 0) / 60)
  const accStr = formatAccuracy(stats?.questions?.accuracy_rate)
  const answeredTotal = stats?.questions?.answered ?? 0

  return (
    <AppShell maxWidth={1040}>
      <div className="space-y-5">
        {/* 顶部一行两列：问候卡 + 当前目标卡（对齐方案 E 构图） */}
        <section className="grid grid-cols-1 md:grid-cols-[1fr_1.15fr] gap-3.5 items-stretch">
          <div className="rounded-lg border border-line-light bg-surface shadow-card p-5 flex flex-col justify-between gap-4">
            <div>
              <h1 className="text-[22px] md:text-[24px] font-semibold tracking-tight text-ink leading-snug">
                {getTimeGreeting()}，{greetingName || "朋友"}
              </h1>
              <p className="text-caption text-ink-soft mt-1.5">
                不知道下一步学什么？随时{" "}
                <button
                  type="button"
                  className="font-medium text-sea underline decoration-sea/30 underline-offset-4 can-hover:hover:decoration-sea transition-colors"
                  onClick={() =>
                    navigate(
                      today?.onboarding_session_id
                        ? `/chat?session=${encodeURIComponent(today.onboarding_session_id)}`
                        : "/chat",
                    )
                  }
                >
                  和 Tina 聊聊
                </button>
              </p>
            </div>

            <div className="flex flex-wrap gap-2">
              {quickPills.map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => navigate(pill.to)}
                  className="inline-flex items-center gap-1 h-7 px-2.5 rounded-sm bg-paper-2 border border-line-light text-small font-medium text-ink-soft can-hover:hover:text-ink can-hover:hover:border-line-strong transition-colors active:scale-[0.98]"
                >
                  {pill.label}
                </button>
              ))}
            </div>
          </div>

          {goalText && !editingGoal ? (
            <div className="relative overflow-hidden rounded-lg border border-line-light bg-surface shadow-card p-5 flex flex-col justify-between gap-3">
              <div className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-sea via-sea-bright to-transparent opacity-80" />
              <div className="flex items-center justify-between gap-3">
                <span className="inline-flex items-center gap-2 text-[11px] font-semibold tracking-[0.08em] uppercase text-sea">
                  <span className="h-1.5 w-1.5 rounded-full bg-sea-bright" />
                  当前目标
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setGoalDraft(goalText)
                    setEditingGoal(true)
                  }}
                  className="h-7 px-2.5 rounded-xs border border-line bg-surface text-small font-medium text-ink-soft can-hover:hover:text-ink can-hover:hover:border-line-strong inline-flex items-center gap-1 transition-colors"
                >
                  <Pencil className="w-3 h-3" strokeWidth={2} />
                  编辑
                </button>
              </div>
              <p className="text-[17px] md:text-[18px] font-semibold leading-snug text-ink tracking-tight">
                {goalText}
              </p>
              <div className="flex items-center justify-between text-small text-ink-disabled">
                <span>今日任务均围绕该目标自动派发</span>
                {today?.goal?.valid_until ? (
                  <span className="tabular-nums">截止 {today.goal.valid_until.slice(0, 10)}</span>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-sea/35 bg-sea-subtle/40 p-5 flex flex-col justify-between gap-3">
              <div>
                <p className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.08em] uppercase text-sea">
                  <Target className="w-3.5 h-3.5" strokeWidth={2} />
                  写下这段时间要学什么
                </p>
                <p className="mt-1 text-caption text-ink-soft">
                  一句话即可，Tina 会围绕它排布每日行动
                </p>
              </div>
              <div className="flex flex-col sm:flex-row gap-2">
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
                  {goalText ? (
                    <Button variant="ghost" onClick={() => setEditingGoal(false)}>
                      取消
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* 4 列等宽数字 KPI 指标条（全端一眼可见学习节奏） */}
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-lg border border-line-light bg-surface shadow-card p-4 flex flex-col gap-2">
            <div className="flex items-center justify-between text-small text-ink-soft">
              <span>今日学习</span>
              <Clock className="w-3.5 h-3.5 text-ink-disabled" strokeWidth={2} />
            </div>
            <div className="text-[24px] font-semibold tracking-tight leading-none text-ink tabular-nums">
              {studyDur.value}
              <span className="text-caption font-medium text-ink-soft ml-1">{studyDur.unit}</span>
            </div>
            <div className="text-small text-ink-disabled tabular-nums">
              {quizMins > 0 ? `含刷题 ${quizMins} 分钟` : "今日累计专注时长"}
            </div>
          </div>

          <div className="rounded-lg border border-line-light bg-surface shadow-card p-4 flex flex-col gap-2">
            <div className="flex items-center justify-between text-small text-ink-soft">
              <span>连续学习</span>
              <Flame className="w-3.5 h-3.5 text-sea-bright" strokeWidth={2} />
            </div>
            <div className="text-[24px] font-semibold tracking-tight leading-none text-ink tabular-nums">
              {streak ? streak.current_streak : "—"}
              {streak ? <span className="text-caption font-medium text-ink-soft ml-1">天</span> : null}
            </div>
            <div className="text-small text-ink-disabled tabular-nums">
              {streak ? `历史最佳 ${streak.best_streak} 天` : "持续积累节奏"}
            </div>
          </div>

          <div className="rounded-lg border border-line-light bg-surface shadow-card p-4 flex flex-col gap-2">
            <div className="flex items-center justify-between text-small text-ink-soft">
              <span>今日任务</span>
              <span className="text-[11px] font-semibold text-sea-bright tabular-nums">
                {allTasks.length ? `${taskProgressPct}%` : "—"}
              </span>
            </div>
            <div className="text-[24px] font-semibold tracking-tight leading-none text-ink tabular-nums">
              {doneCount}
              <span className="text-caption font-medium text-ink-disabled ml-1">/ {allTasks.length}</span>
            </div>
            <div className="h-1.5 rounded-full bg-paper-2 overflow-hidden mt-1">
              <div
                className="h-full rounded-full bg-sea-bright transition-all duration-300 ease-ease-out-expo"
                style={{ width: `${taskProgressPct}%` }}
              />
            </div>
          </div>

          <div className="rounded-lg border border-line-light bg-surface shadow-card p-4 flex flex-col gap-2">
            <div className="flex items-center justify-between text-small text-ink-soft">
              <span>累计正确率</span>
              <TrendingUp className="w-3.5 h-3.5 text-ink-disabled" strokeWidth={2} />
            </div>
            <div className="text-[24px] font-semibold tracking-tight leading-none text-ink tabular-nums">
              {accStr}
            </div>
            <div className="text-small text-ink-disabled tabular-nums">
              {answeredTotal > 0 ? `已作答 ${answeredTotal} 题` : "开始刷题后自动统计"}
            </div>
          </div>
        </section>

        {/* 今日任务流 */}
        <section>
          <SectionHeader title="今日任务" subtitle="由 Tina 按当前目标派发，完成状态由程序自动验收">
            <span className="text-small text-ink-disabled tabular-nums hidden sm:inline">
              {tasksLoading ? "正在安排…" : `今天 ${allTasks.length} 项`}
              {pendingCount > 0 ? ` · 待完成 ${pendingCount}` : ""}
            </span>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-small font-medium text-sea can-hover:hover:underline"
              onClick={() => navigate("/tasks")}
            >
              全部任务
              <ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
            </button>
          </SectionHeader>

          {!allTasks.length && !today?.refill_pending && !today?.day_complete ? (
            tasksLoading ? (
              <TaskAgentWriting />
            ) : (
              <div className="rounded-lg border border-dashed border-line bg-surface/70 px-5 py-10 text-center">
                <CheckCircle2 className="mx-auto mb-2.5 w-7 h-7 text-ink-disabled" strokeWidth={1.6} />
                <p className="text-body text-ink-soft">
                  {goalText
                    ? "今天暂未生成待办任务，可刷新拉取或直接进入学习关卡。"
                    : "今天的任务列表为空，设置目标后 Tina 会自动为你派发。"}
                </p>
                <div className="mt-4 flex items-center justify-center gap-2">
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
