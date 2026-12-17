import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react"
import { Link, useNavigate } from "react-router-dom"
import {
  ArrowUp,
  BookOpen,
  Camera,
  ChevronRight,
  CheckCircle2,
  Ellipsis,
  Pencil,
  RefreshCw,
  RotateCcw,
  Settings,
  Upload,
} from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { AttachMenuButton, AttachmentThumbnails } from "@/components/blocks/ImageAttachments"
import { InsetGroup } from "@/components/blocks/InsetGroup"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import {
  clearSelectedSkill,
  findSelectedSkill,
  SelectedSkillBadge,
} from "@/features/chat/TinaSkillPicker"
import { useTinaSkills } from "@/features/chat/useTinaSkills"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import { usePluginNav } from "@/features/settings/usePluginNav"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { DailyTaskRow, resolveTaskRoute } from "@/features/tasks/TasksPage"
import { useTaskHistory } from "@/features/tasks/useTaskHistory"
import { CalendarSwitch } from "@/features/calendar/CalendarControls"
import { asDailyTask, dayTasks, monday, reconcilePlanDays, shift, shortDate, unplannedTasks, usePlanningIdentity } from "@/features/calendar/calendarModel"
import { refreshSchedule, useSchedule } from "@/features/calendar/useSchedule"
import { WeekRhythmStrip } from "@/features/calendar/WeekRhythmStrip"
import { useDayMotion } from "@/features/calendar/useDayMotion"
import { useAuth } from "@/context/AuthContext"
import { analyticsApi, authApi, profileApi, tasksApi } from "@/lib/api"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { isTodayTasksSnapshot, noticeTodayTasks, TASKS_EVENT } from "@/lib/taskNotify"
import { taskDayISO } from "@/lib/taskDay"
import { formatAccuracy } from "@/lib/utils"
import type { ActivityStats, DailyTaskItem, LearningStats, StreakStats, TodayTasksResult } from "@/types"

function daysUntil(validUntil?: string | null): number | null {
  if (!validUntil) return null
  const datePart = validUntil.slice(0, 10)
  const target = new Date(`${datePart}T00:00:00`)
  if (Number.isNaN(target.getTime())) return null
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((target.getTime() - today.getTime()) / (24 * 60 * 60 * 1000))
}

const MORE_LINKS = [
  { label: "笔记", href: "/notes" },
  { label: "学情", href: "/analytics" },
  { label: "章节导图", href: "/study/graph" },
  { label: "插件", href: "/plugins" },
  { label: "学习日历", href: "/calendar" },
  { label: "全屏 Tina", href: "/tina" },
  { label: "设置", href: "/settings" },
]

/**
 * 新版「今日」主页（02.05.02 & 02.05.03 冻结标准）：
 * - 桌面端：Claude 式极简聚焦（考情目标倒计时 + 居中输入框直发 Tina + 发丝线今日自动核销任务）
 * - 移动端：Apple iOS 26 Grouped Inset（30px Large Title + 当前优先焦点卡 + 双列指标卡 + 待核销分组列表）
 * - 100% 接入真实 profileApi / tasksApi / analyticsApi，无手动勾选 Checkbox
 */
export function DashboardPage() {
  const identity = usePlanningIdentity()
  return <DashboardWorkspace key={JSON.stringify([identity.account, identity.api?.generation])} {...identity} />
}

function DashboardWorkspace({ api, account }: ReturnType<typeof usePlanningIdentity>) {
  const navigate = useNavigate()
  const { user } = useAuth()
  const attachments = useImageAttachments()
  const { picker: skillPicker, selection: selectedSkill, clearDraft: clearSkillDraft } = useTinaSkills(null)
  const activeSkillOption = findSelectedSkill(skillPicker)
  const [selectedDay, setSelectedDay] = useState<string>()
  const [weekAnchor, setWeekAnchor] = useState(taskDayISO)
  const weekStart = monday(weekAnchor)
  const schedule = useSchedule(api, weekStart, shift(weekStart, 6))
  if (monday(schedule.today) !== weekStart) setWeekAnchor(schedule.today)
  const selected = selectedDay ?? schedule.today
  const { animateSelection, dayMotionClass } = useDayMotion(selected)
  function selectDay(date: string) {
    animateSelection(date)
    setSelectedDay(date === schedule.today ? undefined : date)
  }
  const viewingToday = selected === schedule.today
  const useHistory = Boolean(account && (schedule.unavailable || schedule.error) && selected <= schedule.today)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const current = () => mounted.current && (!api || api.isCurrent())
  const history = useTaskHistory(useHistory, 7, account ?? "", schedule.today, () => refreshSchedule(api, current))

  const [snapshot, setSnapshot] = useState<{ data: TodayTasksResult; day: string }>()
  const snapshotRevision = useRef(0)
  const effectiveDay = useRef(schedule.today)
  useLayoutEffect(() => { effectiveDay.current = schedule.today }, [schedule.today])
  const today = snapshot?.day === schedule.today ? snapshot.data : undefined
  const setToday = (data: TodayTasksResult) => setSnapshot({ data, day: effectiveDay.current })
  const [activity, setActivity] = useState<ActivityStats | null>(null)
  const [streak, setStreak] = useState<StreakStats | null>(null)
  const [stats, setStats] = useState<LearningStats | null>(null)
  const [goalText, setGoalText] = useState("")
  const [loading, setLoading] = useState(true)
  const [promptInput, setPromptInput] = useState("")
  const [moreOpen, setMoreOpen] = useState(false)
  const pluginPages = usePluginNav(moreOpen)?.items ?? []
  const [goalEditorOpen, setGoalEditorOpen] = useState(false)
  const [goalDraft, setGoalDraft] = useState("")
  const [savingGoal, setSavingGoal] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const goalTrigger = useRef<HTMLButtonElement>(null)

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
      const detail = (ev as CustomEvent<TodayTasksResult>).detail
      if (current() && isTodayTasksSnapshot(detail) && Array.isArray(detail.tasks)) {
        snapshotRevision.current += 1
        setToday(detail)
      }
    }
    window.addEventListener(TASKS_EVENT, onTasks)
    return () => window.removeEventListener(TASKS_EVENT, onTasks)
  }, [api])

  useEffect(() => {
    let cancelled = false
    authApi
      .zhixuPull(["user_profiles", "goals"])
      .catch(() => null)
      .then(() => profileApi.get())
      .then((profile) => {
        if (cancelled || !current()) return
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
        if (cancelled || !current() || !res) return
        setToday(res)
        if (res.goal?.text) setGoalText(res.goal.text)
        noticeTodayTasks(res)
        schedule.reload()
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [navigate, api, schedule.reload])

  useEffect(() => {
    if (!account) return
    let active = true
    const revision = snapshotRevision.current
    void tasksApi.getToday().then((data) => {
      if (active && current() && data && revision === snapshotRevision.current) noticeTodayTasks(data, "read")
    }).catch(() => {})
    return () => { active = false }
  }, [account, api, schedule.today])

  const planDays = reconcilePlanDays(schedule.plan?.days ?? [], today?.tasks ?? [])
  const planToday = planDays.find((day) => day.date === schedule.today)
  const selectedPlanDay = planDays.find((day) => day.date === selected)
  const legacy = unplannedTasks(planDays, history.tasks)
  const tasks = [...(planToday?.tasks.map(asDailyTask) ?? []),
    ...unplannedTasks(planDays, today?.tasks ?? dayTasks(legacy, schedule.today))]
  const visibleTasks = viewingToday ? tasks : [...(selectedPlanDay?.tasks.map(asDailyTask) ?? []),
    ...(selected < schedule.today ? dayTasks(legacy, selected) : [])]
  const doneCount = tasks.filter((task) => task.status === "completed").length
  const dayComplete = tasks.length > 0 ? doneCount === tasks.length : Boolean(today?.day_complete)
  const primaryTask = tasks.find((task) => task.status === "pending")
  const tasksBusy = loading || refreshing || restoringId !== null || savingGoal
  const remainingDays = daysUntil(today?.goal?.valid_until)
  const accuracyText =
    stats && typeof stats.questions?.accuracy_rate === "number"
      ? formatAccuracy(stats.questions.accuracy_rate)
      : "—"
  const streakDays = streak?.current_streak ?? 0
  const todayMinutes = Math.round((activity?.today_active_seconds ?? 0) / 60)

  const openGoalEditor = (event: MouseEvent<HTMLButtonElement>) => {
    goalTrigger.current = event.currentTarget
    setGoalDraft(goalText)
    setGoalEditorOpen(true)
  }

  const saveGoal = async () => {
    const text = goalDraft.trim()
    if (!text || savingGoal) return
    setSavingGoal(true)
    try {
      const goal = today?.goal
      await tasksApi.putGoal({
        text,
        ...(goal?.attributes ? { attributes: goal.attributes } : {}),
        ...(goal?.valid_until ? { valid_until: goal.valid_until } : {}),
      })
      if (!current()) return
      setGoalText(text)
      setGoalEditorOpen(false)
      toast.success("学习目标已更新")
      void tasksApi.ensureToday().then((res) => {
        if (!current()) return
        const updated = { ...res, goal: res.goal ? { ...res.goal, text } : today?.goal ?? null }
        setToday(updated)
        noticeTodayTasks(updated)
        schedule.reload()
      }).catch(() => null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存学习目标失败")
    } finally {
      setSavingGoal(false)
    }
  }

  const refreshTasks = async () => {
    if (tasksBusy) return
    setRefreshing(true)
    try {
      const res = await tasksApi.ensureToday()
      if (!current()) return
      setToday(res)
      if (res.goal?.text) setGoalText(res.goal.text)
      noticeTodayTasks(res)
      schedule.reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "刷新今日任务失败")
    } finally {
      setRefreshing(false)
    }
  }

  const restoreTask = async (task: DailyTaskItem) => {
    if (tasksBusy) return
    setRestoringId(task.id)
    try {
      const res = await tasksApi.restore(task.id)
      if (!current()) return
      setSnapshot((prev) => {
        if (!prev) return prev
        const nextTasks = prev.data.tasks.map((item) => item.id === res.task.id ? res.task : item)
        return {
          ...prev, data: { ...prev.data,
          tasks: nextTasks,
          pending_count: nextTasks.filter((item) => item.status === "pending").length,
          expired_count: nextTasks.filter((item) => item.status === "expired").length,
          day_complete: nextTasks.every((item) => item.status === "completed"),
        } }
      })
      noticeTodayTasks({ tasks: [res.task], completed_tasks: res.completed_tasks })
      schedule.reload()
      if (res.task.status === "pending") toast.success("已恢复，今天内可继续完成")
    } catch (err) {
      if (current()) toast.error("这项任务暂时没能恢复，再试一次就好。")
    } finally {
      setRestoringId(null)
    }
  }

  const handleAskTina = () => {
    if (attachments.uploading) return
    const q = promptInput.trim()
    const ids = [...attachments.ids]
    if (!q && ids.length === 0) {
      toast.info("输入你想攻克的题目或问题，按回车发给 Tina")
      return
    }
    const skill = selectedSkill ?? null
    setPromptInput("")
    attachments.clear()
    clearSkillDraft()
    navigate("/tina", {
      state: {
        autoSend: {
          text: q || "帮我看看这张图",
          attachmentIds: ids,
          skill,
        },
      },
    })
  }

  const handleOpenFullscreenCamera = () => {
    navigate("/tina", { state: { openCamera: true } })
  }

  const taskActions = viewingToday ? (
    <div className="flex shrink-0 items-center gap-1">
      <Button type="button" variant="ghost" size="sm" disabled={tasksBusy}
        onClick={() => void refreshTasks()} className="max-lg:min-h-11 max-lg:min-w-11">
        <RefreshCw className="size-3.5" />
        {refreshing ? "刷新中…" : "刷新任务"}
      </Button>
    </div>
  ) : (
    <Button variant="ghost" size="sm" className="max-lg:min-h-11 max-lg:min-w-11" onClick={() => selectDay(schedule.today)}>回到今天</Button>
  )
  const taskRows = visibleTasks.map((task) => (
    <DailyTaskRow key={task.id} task={task} restoringId={restoringId ?? history.restoringId} restoreDisabled={tasksBusy}
      onRestore={(item) => viewingToday ? void restoreTask(item) : void history.restore(item)} />
  ))
  const completionBanner = viewingToday && dayComplete && (
    <p role="status" className="flex items-center gap-2 border-t border-line-light px-1 py-3 text-[13.5px] font-medium text-success">
      <CheckCircle2 className="size-4 shrink-0" />
      今日任务已完成
    </p>
  )
  const refillBanner = viewingToday && today?.refill_pending && (
    <p role="status" className="border-t border-line-light px-1 py-2.5 text-[12.5px] text-ink-soft">
      Tina 正在评估是否补充新任务…
    </p>
  )
  const taskSectionTitle = viewingToday ? "今日任务" : `${shortDate(selected)} 的学习任务`
  const weekStrip = <WeekRhythmStrip today={schedule.today} selected={selected} days={planDays}
    fallbackTasks={[...legacy, ...unplannedTasks(planDays, today?.tasks ?? []).map((task) => ({ ...task, for_date: schedule.today }))]} onSelect={selectDay} />
  const selectedDayStatus = <>
    {schedule.error && <div className="py-2 text-[13.5px] text-ink-soft">
      暂时没取到学习排期。<Button variant="ghost" size="sm" onClick={schedule.reload}>再试一次</Button>
    </div>}
    {!viewingToday && visibleTasks.length === 0 && <p role="status" className="py-4 text-[13.5px] text-ink-soft">
      {selected > schedule.today && (schedule.unavailable || schedule.error) ? "这一天还没有排好学习计划。"
        : history.loading || schedule.loading ? "正在读取这一天的安排…"
        : history.historyFailed ? "任务记录暂时没取到，可以稍后再来看看。"
        : "这一天没有学习任务。"}
    </p>}
  </>

  return (
    <AppShell maxWidth={960} mobileSurface="grouped">
      {/* ================= 移动端原生 Apple iOS 26 视图 (<md) ================= */}
      <div className="space-y-4 md:hidden">
        <div className="flex items-end justify-between gap-2 px-1 pt-1">
          <div className="min-w-0">
            <button type="button" onClick={openGoalEditor} aria-label="编辑学习目标"
              className="flex min-h-[44px] min-w-[44px] items-center gap-1.5 rounded-lg text-left text-[12.5px] font-medium tabular-nums text-sea hover:underline">
              <span>
                {goalText || "设置学习目标"}
                {remainingDays !== null && remainingDays >= 0 ? ` · 距目标 ${remainingDays} 天` : ""}
              </span>
              <Pencil aria-hidden="true" className="size-3 shrink-0" />
            </button>
            <h1 className="text-[30px] font-bold leading-[1.15] tracking-[-0.028em] text-ink">今日</h1>
          </div>
          <div className="flex shrink-0 gap-1">
            <Button type="button" variant="ghost" size="icon" onClick={() => setMoreOpen(true)}
              aria-label="更多" aria-haspopup="dialog" aria-expanded={moreOpen} className="min-h-[44px] min-w-[44px] text-sea">
              <Ellipsis aria-hidden="true" />
            </Button>
            <Button asChild variant="ghost" size="icon" className="min-h-[44px] min-w-[44px] text-sea">
              <Link to="/settings" aria-label="设置"><Settings aria-hidden="true" /></Link>
            </Button>
          </div>
        </div>
        <div className="flex justify-end"><CalendarSwitch /></div>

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
                  {doneCount} / {tasks.length} 已核销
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
                className="mt-4 flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-[14px] bg-action text-[15px] font-medium text-action-foreground transition-transform active:scale-[0.98]"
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
                  onClick={handleOpenFullscreenCamera}
                  className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-[14px] bg-action text-[13.5px] font-medium text-action-foreground active:scale-[0.98]"
                >
                  <Camera className="h-4 w-4" />
                  拍题问 Tina
                </button>
                <button
                  type="button"
                  onClick={() => navigate("/library")}
                  className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-[14px] bg-sea-subtle text-[13.5px] font-medium text-sea active:scale-[0.98]"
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
            className="min-h-[44px] rounded-[20px] border border-line-light bg-ios-card p-3.5 text-left transition-transform active:scale-[0.98]"
          >
            <div className="text-[12px] font-medium text-ink-disabled">综合正确率</div>
            <div className="mt-1.5 text-[24px] font-bold tracking-[-0.02em] tabular-nums text-ink">
              {accuracyText}
            </div>
          </button>
          <button
            type="button"
            onClick={() => navigate("/analytics")}
            className="min-h-[44px] rounded-[20px] border border-line-light bg-ios-card p-3.5 text-left transition-transform active:scale-[0.98]"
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

        <section>
          {weekStrip}
          <div key={selected} className={dayMotionClass}>
            <div className="flex items-center justify-between gap-2 px-1">
              <h2 className="text-[13px] font-semibold text-ink-soft">{taskSectionTitle}</h2>
              {taskActions}
            </div>
            {completionBanner}
            {refillBanner}
            {selectedDayStatus}
            {visibleTasks.length > 0 && <InsetGroup>{taskRows}</InsetGroup>}
          </div>
        </section>
      </div>

      {/* ================= 桌面端 Claude 风格极简聚焦视图 (md+) ================= */}
      <div className="hidden flex-col items-center justify-start pb-10 pt-2 md:flex">
        <div className="flex w-full justify-end"><CalendarSwitch /></div>
        <div className="mt-[clamp(18px,4.5vh,48px)] w-full max-w-[660px]">
          <div className="text-center">
            <div className="flex items-center justify-center gap-2 text-[12.5px] tabular-nums text-ink-disabled">
              <span>
                {goalText || `${user?.nickname || "学习者"} · 个人认知学习工作台`}
                {remainingDays !== null && remainingDays >= 0 ? ` · 距目标 ${remainingDays} 天` : ""}
              </span>
              <Button type="button" variant="ghost" size="sm" onClick={openGoalEditor} className="text-sea">
                {goalText ? "编辑学习目标" : "设置学习目标"}
              </Button>
            </div>
            <h1 className="mt-2.5 font-serif text-[30px] font-semibold tracking-[-0.02em] text-ink">
              今天想攻克哪一道题？
            </h1>
          </div>

          <div className="mt-7 rounded-2xl border border-line-light bg-surface px-4 pb-3 pt-3.5">
            {attachments.error && (
              <p role="alert" className="mb-2 text-caption text-danger">{attachments.error}</p>
            )}
            {attachments.items.length > 0 && (
              <AttachmentThumbnails items={attachments.items} onRemove={attachments.remove} className="mb-2.5" />
            )}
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
              onPaste={(e) => {
                const files = e.clipboardData?.files
                if (files?.length && Array.from(files).some((file) => file.type.startsWith("image/"))) {
                  e.preventDefault()
                  void attachments.addFiles(files)
                }
              }}
              placeholder="哪道题卡住了？发给我一起看"
              className="w-full resize-none bg-transparent text-[14.5px] leading-relaxed text-ink outline-none placeholder:text-ink-disabled"
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <AttachMenuButton
                  onFiles={attachments.addFiles}
                  skills={skillPicker}
                  uploadDisabled={attachments.uploading}
                />
                {activeSkillOption && (
                  <SelectedSkillBadge
                    skill={activeSkillOption}
                    onClear={() => clearSelectedSkill(skillPicker)}
                  />
                )}
                <button
                  type="button"
                  onClick={handleOpenFullscreenCamera}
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
                  错题重做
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
                disabled={attachments.uploading}
                aria-label="发送给 Tina"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-action text-action-foreground transition-transform active:scale-95 disabled:opacity-45"
              >
                <ArrowUp className="h-4 w-4" strokeWidth={2.2} />
              </button>
            </div>
          </div>

          <section className="mt-9">
            {weekStrip}
            <div key={selected} className={dayMotionClass}>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-[15px] font-semibold text-ink">{taskSectionTitle}</h2>
                {taskActions}
              </div>
              {viewingToday && <p className="mb-3 text-[12px] tabular-nums text-ink-disabled">
                今日已学 {todayMinutes} 分钟 · 连续 {streakDays} 天 · 正确率 {accuracyText}
              </p>}

              {completionBanner}
              {refillBanner}
              {selectedDayStatus}
              {viewingToday && loading ? (
                <div className="space-y-3 border-t border-line-light pt-3">
                  <Skeleton className="h-12 w-full rounded-xl" />
                  <Skeleton className="h-12 w-full rounded-xl" />
                </div>
              ) : viewingToday && visibleTasks.length === 0 ? (
                <div className="flex items-center justify-between gap-4 border-t border-line-light py-4 text-[13.5px] text-ink-soft">
                  <span>暂无待办任务，打开讲义或完成练习即可积累学习记录。</span>
                  <Link to="/library" className="shrink-0 font-medium text-sea hover:underline">
                    前往资料 →
                  </Link>
                </div>
              ) : visibleTasks.length > 0 && (
                <div className="divide-y divide-line-light border-t border-line-light">{taskRows}</div>
              )}
            </div>
          </section>
        </div>
      </div>

      <BottomSheet open={moreOpen} onClose={() => setMoreOpen(false)} title="更多"
        className="[&_button]:min-h-[44px] [&_button]:min-w-[44px]">
        <div className="divide-y divide-line-light">
          {MORE_LINKS.map(({ label, href }) => (
            <Link
              key={href}
              to={href}
              onClick={() => setMoreOpen(false)}
              className="flex min-h-[52px] items-center justify-between px-1 text-[15px] font-medium text-ink transition-colors hover:bg-hover-soft"
            >
              <span>{label}</span>
              <ChevronRight aria-hidden="true" className="size-4 text-ink-disabled" />
            </Link>
          ))}
        </div>
        {pluginPages.length > 0 && (
          <nav aria-label="插件页面" className="mt-3 divide-y divide-line-light border-t border-line-light">
            <h2 className="px-1 pt-3 text-caption text-ink-soft">插件页面</h2>
            {pluginPages.map(({ key, to, label }) => (
              <Link key={key} to={to} onClick={() => setMoreOpen(false)}
                className="flex min-h-[52px] items-center justify-between gap-2 px-1 text-[15px] font-medium text-ink transition-colors hover:bg-hover-soft">
                {label}
                <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-disabled" />
              </Link>
            ))}
          </nav>
        )}
      </BottomSheet>

      <Dialog open={goalEditorOpen} onOpenChange={(open) => !savingGoal && setGoalEditorOpen(open)}>
        <DialogContent showCloseButton={false}
          className="rounded-xl border-0 bg-surface-elevated shadow-float"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            goalTrigger.current?.focus()
          }}>
          <DialogTitle>编辑学习目标</DialogTitle>
          <DialogDescription>今日任务会参考你的学习目标。</DialogDescription>
          <form className="space-y-4" onSubmit={(event) => {
            event.preventDefault()
            void saveGoal()
          }}>
            <label className="block text-[13px] text-ink-soft">
              学习目标
              <Input value={goalDraft} onChange={(event) => setGoalDraft(event.target.value)}
                className="mt-1 min-h-[44px] md:min-h-0" />
            </label>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" disabled={savingGoal} onClick={() => setGoalEditorOpen(false)}
                className="min-h-[44px] md:min-h-0">取消</Button>
              <Button type="submit" disabled={savingGoal || !goalDraft.trim()}
                className="min-h-[44px] md:min-h-0">{savingGoal ? "保存中…" : "保存目标"}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </AppShell>
  )
}
