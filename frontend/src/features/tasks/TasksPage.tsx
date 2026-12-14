import { useEffect, useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { InsetGroup } from "@/components/blocks/InsetGroup"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Button } from "@/components/ui/button"
import { tasksApi } from "@/lib/api"
import { previousTaskDayISO, taskDayISO } from "@/lib/taskDay"
import { isTodayTasksSnapshot, noticeTodayTasks, seedCompletedTasks, TASKS_EVENT } from "@/lib/taskNotify"
import type { DailyTaskItem, TodayTasksResult } from "@/types"

function dayLabel(iso: string) {
  const parts = iso.split("-").map(Number)
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return iso
  const d = new Date(parts[0], parts[1] - 1, parts[2])
  const md = `${d.getMonth() + 1}月${d.getDate()}日`
  if (iso === taskDayISO()) return `今天 · ${md}`
  if (iso === previousTaskDayISO()) return `昨天 · ${md}`
  return `${md} ${d.toLocaleDateString("zh-CN", { weekday: "short" })}`
}

export function resolveTaskRoute(task: DailyTaskItem): string {
  if (task.href) return task.href
  if (task.kind === "quiz") return "/practice?tab=errors"
  if (task.kind === "upload") return "/knowledge/upload"
  if (task.kind === "note") return "/notes"
  return "/library"
}

export function DailyTaskRow({
  task,
  restoringId,
  restoreDisabled,
  onRestore,
}: {
  task: DailyTaskItem
  restoringId: string | null
  restoreDisabled?: boolean
  onRestore: (task: DailyTaskItem) => void
}) {
  const done = task.status === "completed"
  const content = (
    <div className="min-w-0">
      <div className="text-[15.5px] font-medium text-ink md:text-[14px]">{task.title}</div>
      {task.description && (
        <p className="mt-0.5 text-[13px] leading-relaxed text-ink-disabled md:text-[12.5px]">
          {task.description}
        </p>
      )}
    </div>
  )
  const rowClass = "flex min-h-[54px] items-center justify-between gap-3 px-4 py-2 md:min-h-0 md:rounded-sm md:px-3 md:py-3"
  if (task.status === "expired") {
    return (
      <div className={rowClass}>
        {content}
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-[12.5px] text-danger">已超时</span>
          <Button
            type="button"
            variant="soft"
            size="sm"
            disabled={restoreDisabled || restoringId !== null}
            onClick={() => onRestore(task)}
            className="min-h-[44px] min-w-[44px] md:min-h-0"
          >
            {restoringId === task.id ? "恢复中…" : "恢复"}
          </Button>
        </div>
      </div>
    )
  }
  return (
    <Link to={resolveTaskRoute(task)} className={`${rowClass} transition-colors hover:bg-hover-soft`}>
      {content}
      <span className={`shrink-0 text-[12.5px] font-medium ${done ? "text-success" : "text-sea"}`}>
        {done ? "已核销" : task.action || "去完成"}
      </span>
    </Link>
  )
}

export function TasksPage() {
  const [tasks, setTasks] = useState<DailyTaskItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const [todaySnapshot, setTodaySnapshot] = useState<TodayTasksResult | null>(null)

  useEffect(() => {
    let cancelled = false
    const onTasks = (ev: Event) => {
      const res = (ev as CustomEvent<TodayTasksResult>).detail
      if (!isTodayTasksSnapshot(res) || !res.tasks) return
      setTodaySnapshot(res)
      const today = taskDayISO()
      const taskIds = new Set(res.tasks.map((task) => task.id))
      setTasks((prev) => [
        ...prev.filter((task) => task.for_date?.slice(0, 10) !== today && !taskIds.has(task.id)),
        ...res.tasks,
      ])
    }
    window.addEventListener(TASKS_EVENT, onTasks)

    tasksApi.getHistory(60)
      .then((hist) => {
        if (cancelled) return
        setTasks(hist.tasks ?? [])
        seedCompletedTasks(hist.tasks)
        return tasksApi.getToday().then((today) => {
          if (!cancelled) noticeTodayTasks(today)
        }).catch(() => null)
      })
      .catch(() => {
        if (!cancelled) setLoadError(true)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      window.removeEventListener(TASKS_EVENT, onTasks)
    }
  }, [])

  const groups = useMemo(() => {
    const map = new Map<string, DailyTaskItem[]>()
    for (const task of tasks) {
      const key = task.for_date?.slice(0, 10) || "未知日期"
      const list = map.get(key)
      if (list) list.push(task)
      else map.set(key, [task])
    }
    return [...map.entries()].sort(([a], [b]) => b.localeCompare(a))
  }, [tasks])

  const expiredCount = tasks.filter((t) => t.status === "expired").length
  const doneCount = tasks.filter((t) => t.status === "completed").length

  const restore = async (task: DailyTaskItem) => {
    if (restoringId) return
    setRestoringId(task.id)
    try {
      const res = await tasksApi.restore(task.id)
      setTasks((prev) => prev.map((row) => (row.id === res.task.id ? res.task : row)))
      noticeTodayTasks({ tasks: [res.task], completed_tasks: res.completed_tasks })
      setTodaySnapshot((prev) => prev ? {
        ...prev,
        tasks: prev.tasks.map((item) => item.id === res.task.id ? res.task : item),
        day_complete: res.task.status === "pending" ? false : prev.day_complete,
      } : null)
      if (res.task.status === "pending") toast.success("已恢复，今天内可继续完成")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "恢复失败")
    } finally {
      setRestoringId(null)
    }
  }

  return (
    <AppShell maxWidth={880} mobileSurface="grouped">
      <PageHeader title="历史任务">
        <Button asChild variant="ghost" className="min-h-[44px] md:min-h-0">
          <Link to="/">返回今日</Link>
        </Button>
      </PageHeader>
      {loading || loadError || tasks.length === 0 ? (
        <p role={loadError ? "alert" : "status"} className="border-t border-line-light py-8 text-[13.5px] text-ink-soft">
          {loading ? "正在加载任务记录…" : loadError ? "任务记录加载失败" : "近 60 天还没有任务记录"}
        </p>
      ) : (
        <>
          <p className="mb-4 text-[13px] tabular-nums text-ink-soft">
            近 60 天 {tasks.length} 项 · 已核销 {doneCount} · 已超时 {expiredCount}
          </p>
          <div className="md:divide-y md:divide-line-light">
            {groups.map(([day, items]) => {
              const title = dayLabel(day)
              const isToday = day === taskDayISO()
              const dayComplete = isToday && todaySnapshot?.day_complete && items.every((task) => task.status === "completed")
              const refillPending = isToday && todaySnapshot?.refill_pending
              const rows = items.map((task) => (
                <DailyTaskRow key={task.id} task={task} restoringId={restoringId} onRestore={(item) => void restore(item)} />
              ))
              return (
                <section key={day} className="pb-5 tabular-nums md:py-4">
                  <InsetGroup title={title} rightHint={`${items.length} 项`} className="md:hidden">
                    {rows}
                  </InsetGroup>
                  <div className="hidden md:block">
                    <h2 className="mb-2 text-[15px] font-semibold text-ink">{title}</h2>
                    <div className="divide-y divide-line-light border-t border-line-light">{rows}</div>
                  </div>
                  {(dayComplete || refillPending) && (
                    <div className="px-1 py-2 text-[13px] text-ink-soft">
                      {dayComplete && <p className="text-success">今日任务已完成</p>}
                      {refillPending && <p>Tina 正在评估是否补充新任务</p>}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        </>
      )}
    </AppShell>
  )
}
