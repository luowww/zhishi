import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { tasksApi } from "@/lib/api"
import { planningGeneration } from "@/lib/planningCapability"
import { isTodayTasksSnapshot, noticeTodayTasks, seedCompletedTasks, TASKS_EVENT } from "@/lib/taskNotify"
import type { DailyTaskItem, TodayTasksResult } from "@/types"

export function useTaskHistory(enabled: boolean, days: number, scope: string, studyDay: string, onRestored?: () => void) {
  const key = JSON.stringify([scope, studyDay])
  const [history, setHistory] = useState<{ scope: string; key: string; tasks: DailyTaskItem[]; failed?: boolean }>()
  const [snapshot, setSnapshot] = useState<{ key: string; data: TodayTasksResult }>()
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const restoreRequest = useRef<symbol | null>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (!enabled) return
    let active = true
    let eventReceived = false
    const generation = planningGeneration()
    const current = () => active && generation === planningGeneration()
    const onTasks = (event: Event) => {
      const data = (event as CustomEvent<TodayTasksResult>).detail
      if (current() && isTodayTasksSnapshot(data) && Array.isArray(data.tasks)) {
        eventReceived = true
        setSnapshot({ key, data })
      }
    }
    window.addEventListener(TASKS_EVENT, onTasks)
    void tasksApi.getHistory(days).then((data) => {
      if (!current()) return
      seedCompletedTasks(data.tasks)
      setHistory({ scope, key, tasks: data.tasks ?? [] })
    }, () => {
      if (current()) setHistory((previous) => ({ scope, key, failed: true, tasks: previous?.scope === scope ? previous.tasks : [] }))
    })
    void tasksApi.getToday().then((data) => {
      if (current() && !eventReceived) noticeTodayTasks(data, "read")
    }).catch(() => {})
    return () => {
      active = false
      window.removeEventListener(TASKS_EVENT, onTasks)
    }
  }, [enabled, days, key, scope])

  const today = snapshot?.key === key ? snapshot.data : undefined
  const records = history?.scope === scope ? history.tasks : []
  const todayTasks = (today?.tasks ?? []).map((task) => ({ ...task, for_date: task.for_date || studyDay }))
  const todayIds = new Set(todayTasks.map((task) => task.id))
  const tasks = [...records.filter((task) => !todayIds.has(task.id)), ...todayTasks]

  async function restore(task: DailyTaskItem) {
    if (restoreRequest.current) return
    const generation = planningGeneration()
    const current = () => mounted.current && generation === planningGeneration()
    restoreRequest.current = Symbol()
    setRestoringId(task.id)
    try {
      const res = await tasksApi.restore(task.id)
      if (!current()) return
      const replace = (items: DailyTaskItem[]) => items.map((item) => item.id === res.task.id ? res.task : item)
      setHistory((previous) => previous?.tasks ? { ...previous, tasks: replace(previous.tasks) } : previous)
      setSnapshot((previous) => previous ? {
        ...previous, data: { ...previous.data, tasks: replace(previous.data.tasks),
          day_complete: res.task.status === "pending" ? false : previous.data.day_complete },
      } : previous)
      noticeTodayTasks({ tasks: [res.task], completed_tasks: res.completed_tasks })
      onRestored?.()
      if (res.task.status === "pending") toast.success("已恢复，今天内可继续完成")
    } catch {
      if (current()) toast.error("这项任务暂时没能恢复，再试一次就好。")
    } finally {
      restoreRequest.current = null
      if (current()) setRestoringId(null)
    }
  }
  return { tasks, todayTasks, todaySnapshot: today, restoringId, restore,
    historyFailed: enabled && history?.key === key && !!history.failed, loading: enabled && history?.key !== key }
}
