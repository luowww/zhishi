import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { addMonths, endOfMonth, format, parseISO, startOfMonth } from "date-fns"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { Link, useSearchParams } from "react-router-dom"
import { z } from "zod"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Progress } from "@/components/ui/progress"
import { useUI } from "@/context/UIContext"
import { DailyTaskRow, GroupedTaskHistory, resolveTaskRoute } from "@/features/tasks/TasksPage"
import { useTaskHistory } from "@/features/tasks/useTaskHistory"
import { PlanningError, type PlanningDay, type PlanningTask, type PlanningTrace, type StudySchedule } from "@/lib/planningApi"
import { taskDayISO } from "@/lib/taskDay"
import { cn } from "@/lib/utils"
import { CalendarSwitch, DayMarkers } from "./CalendarControls"
import { asDailyTask, dayMarkers, dayRole, dayTasks, iso, markerDescription, monday, reconcilePlanDays, shift, shortDate, unplannedTasks, usePlanningIdentity, weekdays } from "./calendarModel"
import { PlanningPreferencesDialog } from "./PlanningPreferencesDialog"
import { RationaleTags, RescheduleFlow } from "./RescheduleFlow"
import { refreshSchedule, useSchedule } from "./useSchedule"
import { useDayMotion } from "./useDayMotion"

function Rationale({ original, reason, tags, label }: { original?: string | null; reason?: string | null; tags: string[]; label: string }) {
  return <Popover>
    <PopoverTrigger asChild><Button type="button" variant="soft" size="sm" shape="rect">{label}</Button></PopoverTrigger>
    <PopoverContent align="start" aria-label="为什么安排在这天" className="max-w-[calc(100vw-2rem)] space-y-2 text-[13px] leading-relaxed">
      <h3 className="font-semibold">为什么安排在这天</h3>
      {original && <p className="text-ink-soft">原定 {shortDate(original)}</p>}
      <RationaleTags tags={tags} />
      <p className="text-ink-soft">{reason || "这次调整暂时没有附上说明。"}</p>
    </PopoverContent>
  </Popover>
}

function PlannedTaskRow({ task, busy, restoringId, onLock, onRestore }: {
  task: PlanningTask; busy: boolean; restoringId: string | null; onLock: () => void; onRestore: () => void;
}) {
  const done = task.status === "completed"
  const overdue = task.status === "overdue" || task.status === "expired" || task.visual_state === "overdue"
  const adjusted = task.adjustment_source?.startsWith("ai") || (!task.adjustment_source && task.defer_reason && task.original_date !== task.task_date)
  return <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5">
    <div className="min-w-0 flex-1">
      <Link to={resolveTaskRoute(asDailyTask(task))} className="flex min-h-[44px] items-center rounded-sm text-[15px] font-medium hover:text-sea hover:underline focus-ring lg:min-h-8 md:text-[14px]">{task.title}</Link>
      <p className="text-[12px] tabular-nums text-ink-soft"><span className={done ? "text-success" : undefined}>{done ? "已核销" : overdue ? "未完成" : "待完成"}</span>
        {task.estimated_minutes != null && ` · 约 ${task.estimated_minutes} 分钟`}</p>
    </div>
    <div className="flex flex-wrap items-center gap-1">
      {adjusted && <Rationale label="Tina 顺延" original={task.original_date} reason={task.defer_reason} tags={task.defer_reason_tags} />}
      {task.status === "expired" && <Button size="sm" variant="soft" disabled={restoringId !== null || busy} onClick={onRestore}>{restoringId === task.id ? "恢复中…" : "恢复"}</Button>}
      {!done && <Button size="sm" variant="ghost" aria-pressed={Boolean(task.locked)} disabled={busy || restoringId !== null} onClick={onLock}>{task.locked ? "已固定" : "固定这天"}</Button>}
    </div>
  </li>
}

function DeferredOut({ traces, jump, today }: { traces: PlanningTrace[]; jump: (date: string) => void; today: string }) {
  return traces.length > 0 && <section className="mt-5 border-t border-line-light pt-3">
    <h3 className="text-[13px] font-medium text-ink-soft">已顺延的任务</h3>
    <ul className="divide-y divide-line-light">
      {traces.map((trace) => <li key={trace.task_id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-ink-soft">
        <div className="min-w-0 flex-1 text-[13px]">
          <p className="font-medium">{trace.title}</p>
          <p className="tabular-nums">{trace.original_date === today ? "原定今日" : "原定这天"} · 已顺延至 {shortDate(trace.moved_to_date)}</p>
        </div>
        <div className="flex flex-wrap gap-1">
          <Rationale label="查看顺延理由" original={trace.original_date} reason={trace.defer_reason} tags={trace.defer_reason_tags} />
          <Button size="sm" variant="ghost" onClick={() => jump(trace.moved_to_date)}>跳到 {shortDate(trace.moved_to_date)}</Button>
        </div>
      </li>)}
    </ul>
  </section>
}

function PaceDiagnosis({ plan }: { plan: StudySchedule }) {
  const { pace, preferences } = plan
  if (!pace) return null
  return <section aria-label="学习节奏" className="space-y-1 border-t border-line-light py-3 text-[13px] leading-relaxed text-ink-soft">
    {pace.days_remaining != null && <p className="font-medium text-ink">距目标还有 {pace.days_remaining} 天</p>}
    {pace.required_daily_minutes != null && <p className="tabular-nums">每天约需 {pace.required_daily_minutes} 分钟{preferences && ` · 当前设为 ${preferences.daily_minutes} 分钟`}</p>}
    {pace.summary && <p>{pace.summary}</p>}
    {pace.has_warning && <p>这段时间稍紧，可以先抓高频薄弱点、每天多留 15 分钟，或把阶段日期往后挪一点。</p>}
  </section>
}

function DateGrid({ from, to, month, today, selected, days, fallback, onSelect }: {
  from: string; to: string; month?: string; today: string; selected: string; days: PlanningDay[];
  fallback: ReturnType<typeof useTaskHistory>["tasks"]; onSelect: (date: string) => void;
}) {
  const dates: string[] = []
  for (let date = from; date <= to; date = shift(date, 1)) dates.push(date)
  return <div className="study-date-grid border-y border-line-light py-2" aria-label="按日期查看学习安排">
    {weekdays.map((name) => <div key={name} className="study-date-weekday py-2 text-center text-[12px] text-ink-soft">{name}</div>)}
    {dates.map((date) => {
      const day = days.find((item) => item.date === date)
      const markers = dayMarkers(day, date <= today ? dayTasks(fallback, date) : [])
      return <button type="button" key={date} aria-label={date} aria-current={date === today ? "date" : undefined} aria-pressed={date === selected}
        aria-description={markerDescription(markers)} onClick={() => onSelect(date)}
        className={cn("flex min-h-[44px] flex-col items-center justify-center gap-0.5 rounded-sm py-0.5 text-[13px] tabular-nums transition-[background-color,color,transform] [transition-duration:var(--dur-press)] ease-out-snappy hover:bg-hover-soft active:scale-[0.97] motion-reduce:active:scale-100 focus-ring",
          month && date.slice(0, 7) !== month.slice(0, 7) && "text-ink-disabled", date === selected && "bg-sea-subtle font-medium text-sea")}>
        <span className="study-date-compact-weekday text-[11px]">周{weekdays[(parseISO(date).getDay() + 6) % 7]}</span>
        <span className={cn("inline-flex min-w-6 justify-center rounded-full", date === today && "ring-1 ring-inset ring-sea")}>{Number(date.slice(-2))}</span>
        <DayMarkers markers={markers} />
        <span className="h-3.5 text-[11px] leading-[14px] text-ink-soft">{markers.role === "休息" ? "休" : markers.role}</span>
      </button>
    })}
  </div>
}

export function CalendarPage() {
  const { account, api } = usePlanningIdentity()
  return <CalendarWorkspace key={JSON.stringify([account, api?.generation])} api={api} account={account} />
}

const viewModes = { day: "日", week: "周", month: "月" } as const
type CalendarMode = keyof typeof viewModes
const dateParam = z.iso.date()

type CalendarDialog = { kind: "preferences" } | { kind: "reschedule"; scope: { from: string; to: string; expected_version: number } }

// Design template C: a continuous work surface divided by one hairline.
function CalendarWorkspace({ account, api }: ReturnType<typeof usePlanningIdentity>) {
  const [search, setSearch] = useSearchParams()
  const selection = dateParam.safeParse(search.get("date")).data
  const [mode, setMode] = useState<CalendarMode>("month")
  const [showHistory, setShowHistory] = useState(false)
  const [knownToday, setKnownToday] = useState(taskDayISO)
  const [dialog, setDialog] = useState<{ content: CalendarDialog; open: boolean; run: number; opener: HTMLElement }>()
  const [optimisticLock, setOptimisticLock] = useState<{ id: string; locked: boolean }>()
  const lockPending = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const restoredOpener = useRef<HTMLElement | null>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const current = () => mounted.current && (!api || api.isCurrent())
  const { setTinaContextLabel, openTinaWithPrompt } = useUI()
  useEffect(() => () => setTinaContextLabel(null), [setTinaContextLabel])
  const anchor = selection ?? knownToday
  const month = iso(startOfMonth(parseISO(anchor)))
  const gridFrom = mode === "month" ? monday(month) : mode === "week" ? monday(anchor) : anchor
  const gridTo = mode === "month" ? shift(monday(iso(endOfMonth(parseISO(month)))), 6) : mode === "week" ? shift(gridFrom, 6) : anchor
  const schedule = useSchedule(api, gridFrom, gridTo)
  if (schedule.today !== knownToday) setKnownToday(schedule.today)
  const { plan, today } = schedule
  const selected = selection ?? today
  const { animateSelection, dayMotionClass } = useDayMotion(selected)
  const setSelection = (date: string) => {
    if (date === selection) return
    animateSelection(date)
    const next = new URLSearchParams(search)
    next.set("date", date)
    setSearch(next)
  }
  const history = useTaskHistory(Boolean(account), 60, account ?? "", today, () => refreshSchedule(api, current))
  const planDays = reconcilePlanDays(plan?.days ?? [], history.todayTasks)
  const day = planDays.find((item) => item.date === selected)
  const legacyTasks = unplannedTasks(planDays, history.tasks)
  const fallbackTasks = selected <= today ? dayTasks(legacyTasks, selected) : []
  const role = dayRole(day?.day_role)
  const load = day?.planned_minutes != null && day.budget_minutes != null ? `${day.planned_minutes} / ${day.budget_minutes} 分钟` : undefined

  const showDialog = (content: CalendarDialog, opener: HTMLElement) => setDialog((previous) => ({ content, opener, open: true, run: (previous?.run ?? 0) + 1 }))
  // A background plan refresh can remove the opener after Radix has restored it.
  useLayoutEffect(() => {
    const opener = restoredOpener.current
    if (!opener || opener.isConnected) return
    restoredOpener.current = null
    if (document.activeElement === document.body) heading.current?.focus()
  })
  const closeDialog = () => setDialog((previous) => previous && { ...previous, open: false })
  const restoreFocus = () => {
    const target = dialog?.opener.isConnected ? dialog.opener : heading.current
    target?.focus()
    restoredOpener.current = target === dialog?.opener ? target ?? null : null
  }
  const previewScope = dialog?.content.kind === "reschedule" ? dialog.content.scope : undefined

  async function lock(task: PlanningTask) {
    if (!plan || !api || lockPending.current) return
    const locked = !task.locked
    lockPending.current = true
    setOptimisticLock({ id: task.id, locked })
    try {
      const result = await api.patchPlanTask(task.id, { locked, expected_version: plan.version })
      if (!current()) return
      schedule.applyLock(task, locked, typeof result?.version === "number" ? result.version : undefined)
      schedule.reload()
    } catch (error) {
      if (!current()) return
      if (error instanceof PlanningError && (error.kind === "conflict" || error.kind === "unavailable")) schedule.reload()
      if (error instanceof PlanningError && error.kind === "conflict") {
        toast.info("学习安排刚有变化，正在重新读取。可以再试一次。")
      } else toast.error("暂时没能更新固定日期，可以再试一次。")
    } finally {
      lockPending.current = false
      if (current()) setOptimisticLock(undefined)
    }
  }

  function move(direction: number) {
    setSelection(mode === "month" ? iso(addMonths(parseISO(month), direction)) : shift(selected, direction * (mode === "week" ? 7 : 1)))
  }
  const rangeLabel = mode === "month" ? format(parseISO(month), "yyyy年M月")
    : mode === "week" ? shortDate(gridFrom) + " – " + shortDate(gridTo) : format(parseISO(selected), "yyyy年M月d日")
  const unit = mode === "month" ? "个月" : mode === "week" ? "一周" : "一天"

  function askTina() {
    const tasks = [...(day?.tasks ?? []), ...fallbackTasks]
    const nextDays = plan?.days.filter((item) => item.date >= today).slice(0, 7) ?? []
    setTinaContextLabel("学习排期")
    openTinaWithPrompt([
      "Tina，帮我看看怎样调整学习排期，让复习和休息更均衡。",
      plan?.goal?.text && `学习目标：${plan.goal.text}`,
      `所选日期：${selected}${role ? `（${role}）` : ""}${load ? `，已排 ${load}` : ""}`,
      ...tasks.map((task) => `- ${task.title}（${task.status === "completed" ? "已核销" : "未完成"}${"estimated_minutes" in task && task.estimated_minutes != null ? `，约 ${task.estimated_minutes} 分钟` : ""}${"locked" in task && task.locked ? "，已固定" : ""}）`),
      nextDays.length > 0 && `近期负荷：${nextDays.map((item) => `${item.date} ${item.planned_minutes ?? "—"}/${item.budget_minutes ?? "—"} 分钟${dayRole(item.day_role) ? ` ${dayRole(item.day_role)}` : ""}`).join("，")}`,
      plan?.pace?.days_remaining != null && `距目标还有 ${plan.pace.days_remaining} 天。`,
      plan?.pace?.required_daily_minutes != null && `每天约需 ${plan.pace.required_daily_minutes} 分钟。`,
      plan?.pace?.summary,
    ].filter(Boolean).join("\n"))
  }

  return <AppShell noPadding maxWidth={null} mobileSurface="paper">
    <div className="study-calendar h-full max-lg:[&_button]:min-h-11 max-lg:[&_button]:min-w-11">
      <div className="study-calendar-layout ios-scroll overscroll-contain">
        <aside className="study-date-selector min-w-0 border-line-light px-3 py-4 sm:px-5" aria-label="学习日历">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <CalendarSwitch calendar />
            {plan && <Button variant="ghost" size="sm" onClick={(event) => showDialog({ kind: "preferences" }, event.currentTarget)}>排期偏好设置</Button>}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-1">
            <div role="group" aria-label="日历显示范围" className="flex gap-1">
              {(Object.keys(viewModes) as CalendarMode[]).map((value) => <Button key={value} size="sm"
                variant={mode === value ? "soft" : "ghost"} aria-pressed={mode === value} onClick={() => setMode(value)}>{viewModes[value]}</Button>)}
            </div>
            <Button variant="ghost" size="sm" onClick={() => setSelection(today)}>今天</Button>
          </div>
          <div className="flex items-center justify-between gap-1 py-1.5">
            <Button variant="ghost" size="icon-sm" className="max-lg:size-11" aria-label={"上" + unit} onClick={() => move(-1)}><ChevronLeft /></Button>
            <h1 ref={heading} tabIndex={-1} className="text-center text-[16px] font-semibold tabular-nums">{rangeLabel}</h1>
            <Button variant="ghost" size="icon-sm" className="max-lg:size-11" aria-label={"下" + unit} onClick={() => move(1)}><ChevronRight /></Button>
          </div>
          {mode !== "day" && <DateGrid from={gridFrom} to={gridTo} month={mode === "month" ? month : undefined}
            today={today} selected={selected} days={planDays} fallback={legacyTasks} onSelect={setSelection} />}
          {plan && <PaceDiagnosis plan={plan} />}
        </aside>
        <section aria-label="当天学习任务" className="min-w-0 px-4 pt-4 pb-[calc(112px+env(safe-area-inset-bottom))] sm:px-6 md:pb-8 lg:px-8">
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-line-light pb-4">
            <div>
              <h2 className="text-[20px] font-semibold tabular-nums">{format(parseISO(selected), "M月d日")}{selected === today && " · 今天"}</h2>
              {(role || load) && <div className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-ink-soft">
                {role && <span className="rounded-full bg-sea-subtle px-2 py-0.5 text-sea">{role}</span>}
                {load && <span className="tabular-nums">{load}</span>}
              </div>}
              {day?.budget_minutes && day.planned_minutes != null ? <Progress value={Math.min(100, day.planned_minutes / day.budget_minutes * 100)} aria-label="当日学习负荷" className="mt-2 h-1 w-28" /> : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="sm" onClick={askTina}>让 Tina 帮我调排期</Button>
            </div>
          </div>
          {plan && plan.overdue_task_count > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-light py-2.5 text-[13px]">
              <span className="inline-flex items-center gap-2 text-ink-soft">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ember" aria-hidden="true" />
                <span>
                  有 <strong className="font-medium tabular-nums text-ink">{plan.overdue_task_count}</strong> 项逾期任务可整理
                </span>
              </span>
              <Button
                variant="soft"
                size="sm"
                onClick={(event) => showDialog({
                  kind: "reschedule",
                  scope: { from: shift(today, -60), to: shift(today, 14), expected_version: plan.version },
                }, event.currentTarget)}
              >
                智能顺延
              </Button>
            </div>
          )}
          {Boolean(schedule.error) && <div className="py-2 text-[13.5px] text-ink-soft"><p role="status">暂时没连上学习日历，可以再试一次。</p><Button variant="ghost" onClick={schedule.reload}>重新读取日历</Button></div>}
          <div key={selected} className={dayMotionClass}>
            {day?.tasks.length || fallbackTasks.length > 0 ? <ul className="divide-y divide-line-light">
                {day?.tasks.map((task) => <PlannedTaskRow key={task.id} task={optimisticLock?.id === task.id ? { ...task, locked: optimisticLock.locked } : task} busy={!!optimisticLock || schedule.loading || !!schedule.error} restoringId={history.restoringId}
                  onLock={() => void lock(task)} onRestore={() => void history.restore(asDailyTask(task))} />)}
                {fallbackTasks.map((task) => <li key={task.id}><DailyTaskRow task={task} restoringId={history.restoringId} onRestore={(item) => void history.restore(item)} /></li>)}
              </ul> : !day?.deferred_out_traces.length && <div className="py-8 text-[13.5px] leading-relaxed text-ink-soft">
                {schedule.loading ? <p role="status">正在读取学习安排…</p> : selected <= today ? <p>{history.loading ? "正在读取任务记录…" : history.historyFailed ? "任务记录暂时没取到，可以稍后再来看看。" : "这一天没有学习任务。"}</p> : <>
                  <p className="font-medium text-ink">还没有排好学习计划</p>
                  {schedule.unavailable && <p className="mt-1">动态排期服务上线后，我会按你的目标和每天可用时间，帮你把复习与缓冲节奏稳稳排好</p>}
                </>}
              </div>}
            {day && <DeferredOut traces={day.deferred_out_traces} jump={setSelection} today={today} />}
          </div>
          <div className="mt-4 border-t border-line-light pt-2">
            <Button variant="ghost" aria-expanded={showHistory} onClick={() => setShowHistory((visible) => !visible)}>历史任务</Button>
            {showHistory && <GroupedTaskHistory history={history} today={today} />}
          </div>
        </section>
      </div>
    </div>
    {api && dialog?.content.kind === "preferences" && <PlanningPreferencesDialog key={dialog.run} open={dialog.open} api={api} onClose={closeDialog} onSaved={() => refreshSchedule(api, current)} restoreFocus={restoreFocus} />}
    {api && dialog && previewScope && <RescheduleFlow key={dialog.run} open={dialog.open} autoPreview title="智能顺延" description="先看看哪些任务可以挪到更宽裕的日子。" api={api} scope={previewScope}
      onClose={closeDialog} restoreFocus={restoreFocus} refreshScope={async () => {
        const latest = await api.getPlan(previewScope.from, previewScope.to)
        return { ...previewScope, expected_version: latest.version, ...(latest.overdue_task_count === 0 && { task_ids: [] }) }
      }} />}
  </AppShell>
}
