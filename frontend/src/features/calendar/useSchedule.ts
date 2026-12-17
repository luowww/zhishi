import { useCallback, useEffect, useState } from "react"
import { tasksApi } from "@/lib/api"
import { PlanningError, type PlanningApi, type PlanningTask, type StudySchedule } from "@/lib/planningApi"
import { studyDayClock } from "@/lib/studyDayClock"
import { isTodayTasksSnapshot, noticeTodayTasks, TASKS_EVENT } from "@/lib/taskNotify"
import type { TodayTasksResult } from "@/types"

export const SCHEDULE_CHANGED = "zhujian-schedule-changed"

export function refreshSchedule(api: PlanningApi | null, isMounted: () => boolean) {
  if (!isMounted() || (api && !api.isCurrent())) return
  window.dispatchEvent(new Event(SCHEDULE_CHANGED))
  let superseded = false
  const onTasks = () => { superseded = true }
  window.addEventListener(TASKS_EVENT, onTasks, { once: true })
  void tasksApi.getToday().then((data) => {
    if (!superseded && isMounted() && (!api || api.isCurrent())) noticeTodayTasks(data, "read")
  }).catch(() => {}).finally(() => window.removeEventListener(TASKS_EVENT, onTasks))
}

export function useSchedule(api: PlanningApi | null, from: string, to: string) {
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision((value) => value + 1), [])
  const [clock, setClock] = useState(() => studyDayClock())
  const [serverClock, setServerClock] = useState<{ api: PlanningApi; clock: ReturnType<typeof studyDayClock> }>()
  const [result, setResult] = useState<{
    api: PlanningApi; from: string; to: string; revision: number; plan?: StudySchedule; error?: unknown;
  }>()
  const sameRange = result?.api === api && result.from === from && result.to === to ? result : undefined
  const current = sameRange?.revision === revision ? sameRange : undefined
  const unavailable = result?.api === api && result.error instanceof PlanningError && result.error.kind === "unavailable"
  const activeClock = !unavailable && serverClock?.api === api ? serverClock.clock : clock

  useEffect(() => {
    const revalidate = () => { setClock(studyDayClock()); reload() }
    const timer = window.setTimeout(revalidate, Math.max(1, activeClock.nextBoundary() - Date.now()))
    const onVisible = () => { if (document.visibilityState === "visible") revalidate() }
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener(SCHEDULE_CHANGED, reload)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener(SCHEDULE_CHANGED, reload)
    }
  }, [activeClock, reload, revision])

  useEffect(() => {
    if (!api) return
    let lastSnapshot: string | undefined
    function onTasks(event: Event) {
      const { detail, source } = event as CustomEvent<TodayTasksResult> & { source?: string }
      if (!isTodayTasksSnapshot(detail) || !Array.isArray(detail.tasks) || !api?.isCurrent()) return
      const snapshot = JSON.stringify(detail.tasks.map((task) => [task.id, task.status, task.for_date, task.completed_at]).sort())
      if (snapshot !== lastSnapshot && source !== "read") reload()
      lastSnapshot = snapshot
    }
    window.addEventListener(TASKS_EVENT, onTasks)
    return () => window.removeEventListener(TASKS_EVENT, onTasks)
  }, [api, reload])

  useEffect(() => {
    if (!api) return
    const controller = new AbortController()
    const key = { api, from, to, revision }
    void api.getPlan(from, to, { signal: controller.signal }).then(
      (plan) => {
        if (controller.signal.aborted || !api.isCurrent()) return
        setServerClock({ api, clock: studyDayClock(plan) })
        setResult({ ...key, plan })
      },
      (error: unknown) => {
        if (controller.signal.aborted || !api.isCurrent()) return
        setResult((previous) => ({ ...key, error,
          plan: previous?.api === api && previous.from === from && previous.to === to ? previous.plan : undefined }))
      },
    )
    return () => controller.abort()
  }, [api, from, to, revision])

  function applyLock(task: PlanningTask, locked: boolean, version?: number) {
    setResult((previous) => {
      if (!previous?.plan || previous.api !== api) return previous
      return { ...previous, plan: { ...previous.plan, version: version ?? previous.plan.version,
        days: previous.plan.days.map((day) => ({ ...day, tasks: day.tasks.map((item) => item.id === task.id ? { ...item, locked } : item) })) } }
    })
  }

  return {
    plan: unavailable ? undefined : sameRange?.plan,
    today: activeClock.today(),
    unavailable,
    error: unavailable ? undefined : current?.error,
    loading: Boolean(api && !current && !unavailable),
    reload,
    applyLock,
  }
}
