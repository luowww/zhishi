import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import { Button } from "@/components/ui/button"
import { hasDedicatedAiStream } from "@/data/nav"
import { PlanningError, type PlanningApi, type StudySchedule } from "@/lib/planningApi"
import { studyDayClock } from "@/lib/studyDayClock"
import { shift, shortDate, usePlanningIdentity } from "./calendarModel"
import { RescheduleFlow } from "./RescheduleFlow"

const shownDays = new Set<string>()
const excluded = /^\/(login|register|onboarding|setup|terms|privacy)(\/|$)/
const retryDelays = [15_000, 30_000, 60_000]

function seen(key: string) {
  if (shownDays.has(key)) return true
  try { return Boolean(localStorage.getItem(key)) }
  catch { return false }
}

function markSeen(key: string) {
  shownDays.add(key)
  try { localStorage.setItem(key, "1") }
  catch { /* The in-memory check still applies. */ }
}

function eligibleTasks(plan: StudySchedule, ids: string[]) {
  return plan.days.flatMap((day) => day.tasks).filter((task) => ids.includes(task.id) && !task.locked
    && (task.status === "overdue" || task.status === "expired" || (task.status !== "completed" && task.visual_state === "overdue")))
}

export function MorningRolloverModal() {
  const { pathname } = useLocation()
  const identity = usePlanningIdentity()
  if (hasDedicatedAiStream(pathname) || excluded.test(pathname) || !identity.api || !identity.account) return null
  return <RolloverSession key={JSON.stringify([identity.account, identity.api.generation])} api={identity.api} account={identity.account} />
}

function RolloverSession({ api, account }: { api: PlanningApi; account: string }) {
  const navigate = useNavigate()
  const [expanded, setExpanded] = useState(false)
  const [reminder, setReminder] = useState<{
    id: string; key: string; plan: StudySchedule; taskIds: string[];
  }>()
  const [open, setOpen] = useState(false)
  const pendingShown = useRef<Promise<unknown>>(undefined)
  const mounted = useRef(false)
  const dismissed = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useLayoutEffect(() => {
    if (!open || !reminder || !api.isCurrent() || seen(reminder.key)) return
    markSeen(reminder.key)
    pendingShown.current = api.ackReminder(reminder.id, { action: "shown" }).catch(() => {})
  }, [api, open, reminder])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const current = () => !signal.aborted && mounted.current && api.isCurrent()
    let clock = studyDayClock()
    let offset = 0
    let timer = 0
    let failures = 0
    let checking = false
    let disabled = false
    let shownToday: string | undefined
    const now = () => Date.now() + offset

    function schedule(next = clock.nextBoundary(now())) {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void check(), Math.max(1, next - now()))
    }

    async function check() {
      if (!current() || checking || disabled) return
      checking = true
      window.clearTimeout(timer)
      try {
        const anchor = clock.today(now())
        if (shownToday && shownToday !== anchor) setOpen(false)
        if (shownToday === anchor) { schedule(); return }

        const queue = await api.getReminders({ signal })
        const serverTime = Date.parse(queue.server_now ?? "")
        offset = Number.isFinite(serverTime) ? serverTime - Date.now() : offset
        const plan = await api.getPlan(shift(anchor, -60), shift(anchor, 14), { signal })
        if (!current()) return
        clock = studyDayClock(plan, now())
        failures = 0
        const key = `zhujian.rolloverDismissed.${JSON.stringify([api.base, account, plan.today])}`
        if (seen(key)) { shownToday = plan.today; schedule(); return }

        const time = now()
        const items = queue.items.filter((item) => item.kind === "overdue_rollover" && item.task_ids.length
          && (!item.expires_at || Date.parse(item.expires_at) > time))
        const dueTime = (dueAt?: string) => Date.parse(dueAt ?? "") || 0
        const item = items.find((row) => dueTime(row.due_at) <= time && eligibleTasks(plan, row.task_ids).length)
        if (!item) {
          const future = items.map((row) => dueTime(row.due_at)).filter((due) => due > time)
          schedule(Math.min(clock.nextBoundary(time), ...future))
          return
        }

        shownToday = plan.today
        dismissed.current = false
        setExpanded(false)
        setReminder({ key, id: item.id, taskIds: item.task_ids, plan })
        setOpen(true)
        schedule()
      } catch (error) {
        if (!current()) return
        if (error instanceof PlanningError && error.kind === "unavailable") { disabled = true; return }
        const delay = retryDelays[failures++]
        schedule(delay ? Math.min(now() + delay, clock.nextBoundary(now())) : undefined)
      } finally {
        checking = false
      }
    }

    const onVisible = () => {
      if (document.visibilityState !== "visible") return
      failures = 0
      void check()
    }
    document.addEventListener("visibilitychange", onVisible)
    void check()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [api, account])

  if (!reminder) return null
  const tasks = eligibleTasks(reminder.plan, reminder.taskIds)
  const minutes = tasks.reduce((sum, task) => sum + (task.estimated_minutes ?? 0), 0)
  const today = reminder.plan.today
  const todayPlan = reminder.plan.days.find((day) => day.date === today)
  const { planned_minutes: planned, budget_minutes: budget } = todayPlan ?? {}
  const from = tasks.reduce((oldest, task) => task.task_date < oldest ? task.task_date : oldest, today)
  const to = shift(today, 14)
  const scopeFor = (plan: StudySchedule) => ({
    from, to, expected_version: plan.version, task_ids: eligibleTasks(plan, reminder.taskIds).map((task) => task.id),
  })
  const dismiss = () => {
    if (dismissed.current || !mounted.current || !api.isCurrent()) return
    dismissed.current = true
    setOpen(false)
    void pendingShown.current?.then(() => {
      if (mounted.current && api.isCurrent()) return api.ackReminder(reminder.id, { action: "dismissed" })
    }).catch(() => {})
  }
  const overload = planned != null && budget != null && planned + minutes > budget
  const description = `共约 ${minutes} 分钟。${overload ? `今天原本已有 ${planned} 分钟安排，一起做会超过 ${budget} 分钟的预算。` : ""} 可以先看看新的安排，再决定怎么做。`

  return <RescheduleFlow key={reminder.key} open={open} api={api} scope={scopeFor(reminder.plan)}
    refreshScope={async () => scopeFor(await api.getPlan(from, to))} onClose={dismiss} onCalendar={() => navigate(`/calendar?date=${today}`)}
    title={`还有 ${tasks.length} 项可以重新安排`} description={description}
  >
    <ul className="divide-y divide-line-light border-t border-line-light">
      {(expanded ? tasks : tasks.slice(0, 4)).map((task) => <li key={task.id} className="flex flex-wrap justify-between gap-2 py-2.5 text-[13.5px]">
        <span>{task.title}</span>
        <span className="text-ink-soft tabular-nums">{shortDate(task.task_date)}{task.estimated_minutes != null && ` · 约 ${task.estimated_minutes} 分钟`}</span>
      </li>)}
    </ul>
    {tasks.length > 4 && <Button variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : `展开其余 ${tasks.length - 4} 项`}</Button>}
  </RescheduleFlow>
}
