import { addDays, format, parseISO, startOfWeek } from "date-fns"
import { useMemo, useSyncExternalStore } from "react"
import { useAuth } from "@/context/AuthContext"
import { createPlanningApi, type PlanningDay, type PlanningTask } from "@/lib/planningApi"
import { planningGeneration, subscribePlanningGeneration } from "@/lib/planningCapability"
import type { DailyTaskItem } from "@/types"

export const weekdays = ["一", "二", "三", "四", "五", "六", "日"]
export const loadLabels = { light: "轻量", balanced: "适中", full: "偏满", overloaded: "偏赶" }
export const iso = (day: Date) => format(day, "yyyy-MM-dd")
export const shift = (day: string, count: number) => iso(addDays(parseISO(day), count))
export const monday = (day: string) => iso(startOfWeek(parseISO(day), { weekStartsOn: 1 }))
export const shortDate = (day: string) => format(parseISO(day), "M/d")

export function usePlanningIdentity() {
  const { user, username, authPhase } = useAuth()
  const account = authPhase === "authed" ? username ?? user.username ?? String(user.id) : null
  const generation = useSyncExternalStore(subscribePlanningGeneration, planningGeneration)
  const api = useMemo(() => account ? createPlanningApi(account) : null, [account, generation])
  return { api, account }
}

export function asDailyTask(task: PlanningTask): DailyTaskItem {
  return { ...task, for_date: task.task_date, checker: task.kind }
}

export function dayRole(role?: string) {
  if (role === "catchup" || role === "catch_up") return "缓冲"
  if (role === "rest") return "休息"
  if (role === "blocked") return "不可排"
  return null
}

export function dayTasks(tasks: DailyTaskItem[], date: string) {
  return tasks.filter((task) => task.for_date?.slice(0, 10) === date)
}

// The legacy endpoint owns live task status; the plan owns placement and rationale.
export function reconcilePlanDays(days: PlanningDay[], snapshot: DailyTaskItem[]) {
  const byId = new Map(snapshot.map((task) => [task.id, task]))
  return days.map((day) => ({ ...day, tasks: day.tasks.map((task) => {
    const live = byId.get(task.id)
    return live ? { ...task, status: live.status, completed_at: live.completed_at,
      visual_state: live.status === "completed" ? undefined : task.visual_state } : task
  }) }))
}

export function unplannedTasks(days: PlanningDay[], tasks: DailyTaskItem[]) {
  const ids = new Set(days.flatMap((day) => [
    ...day.tasks.map((task) => task.id), ...day.deferred_out_traces.map((trace) => trace.task_id),
  ]))
  return tasks.filter((task) => !ids.has(task.id))
}

export function dayMarkers(day?: PlanningDay, fallback: DailyTaskItem[] = []) {
  const tasks = [...(day?.tasks ?? []), ...fallback]
  return {
    complete: tasks.length > 0 && tasks.every((task) => task.status === "completed"),
    overdue: tasks.some((task) => task.status === "overdue" || task.status === "expired" || ("visual_state" in task && task.visual_state === "overdue")),
    load: day?.load_state,
    role: dayRole(day?.day_role),
  }
}

export function markerDescription(markers: ReturnType<typeof dayMarkers>) {
  return [markers.role, markers.load && loadLabels[markers.load], markers.complete && "已完成", markers.overdue && "有未完成任务"].filter(Boolean).join("，") || undefined
}
