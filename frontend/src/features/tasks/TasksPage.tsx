import { useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ListTodo } from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { TaskSpine, TodayTaskCard } from "@/components/blocks/TodayTaskCard"
import { tasksApi } from "@/lib/api"
import { isTodayTasksSnapshot, noticeTodayTasks, seedCompletedTasks, TASKS_EVENT } from "@/lib/taskNotify"
import { DayCompleteCard, TaskRefillHint } from "@/components/blocks/DayCompleteCard"
import type { DailyTaskItem, TodayTasksResult } from "@/types"
import { previousTaskDayISO, taskDayISO } from "@/lib/taskDay"

function dayLabel(iso: string) {
  const parts = iso.split("-").map(Number)
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return iso
  const d = new Date(parts[0], parts[1] - 1, parts[2])
  const today = taskDayISO()
  const yesterday = previousTaskDayISO()
  const md = `${d.getMonth() + 1}月${d.getDate()}日`
  const week = d.toLocaleDateString("zh-CN", { weekday: "short" })
  if (iso === today) return `今天 · ${md}`
  if (iso === yesterday) return `昨天 · ${md}`
  return `${md} ${week}`
}

export function TasksPage() {
  const navigate = useNavigate()
  const [tasks, setTasks] = useState<DailyTaskItem[]>([])
  const [loading, setLoading] = useState(true)
  const [restoringId, setRestoringId] = useState<string | null>(null)

  const [dayComplete, setDayComplete] = useState(false)
  const [refillPending, setRefillPending] = useState(false)

  useEffect(() => {
    let cancelled = false
    Promise.all([tasksApi.getHistory(60), tasksApi.getToday()])
      .then(([hist, today]) => {
        if (cancelled) return
        setTasks(hist.tasks || [])
        seedCompletedTasks(hist.tasks)
        noticeTodayTasks(today)
        setDayComplete(Boolean(today.day_complete))
        setRefillPending(Boolean(today.refill_pending))
      })
      .catch(() => {
        if (!cancelled) toast.error("任务记录打不开")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const onTasks = (ev: Event) => {
      const res = (ev as CustomEvent<TodayTasksResult>).detail
      if (!res || !isTodayTasksSnapshot(res)) return
      setDayComplete(Boolean(res.day_complete))
      setRefillPending(Boolean(res.refill_pending))
      if (!res.tasks) return
      const today = taskDayISO()
      setTasks((prev) => {
        const byId = new Map<string, DailyTaskItem>()
        for (const t of prev) {
          if ((t.for_date || "").slice(0, 10) === today) continue
          byId.set(t.id, t)
        }
        for (const t of res.tasks) byId.set(t.id, t)
        return [...byId.values()]
      })
    }
    window.addEventListener(TASKS_EVENT, onTasks)
    return () => window.removeEventListener(TASKS_EVENT, onTasks)
  }, [])

  const groups = useMemo(() => {
    const map = new Map<string, DailyTaskItem[]>()
    for (const task of tasks) {
      const key = (task.for_date || "").slice(0, 10) || "未知日期"
      const list = map.get(key)
      if (list) list.push(task)
      else map.set(key, [task])
    }
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0]))
  }, [tasks])

  const expiredCount = tasks.filter((t) => t.status === "expired").length
  const doneCount = tasks.filter((t) => t.status === "completed").length

  const restore = async (task: DailyTaskItem) => {
    if (restoringId) return
    setRestoringId(task.id)
    try {
      const res = await tasksApi.restore(task.id)
      setTasks((prev) => prev.map((row) => (row.id === res.task.id ? res.task : row)))
      noticeTodayTasks({
        tasks: [res.task],
        completed_tasks: res.completed_tasks,
      })
      if (res.task.status === "pending") {
        toast.success("已恢复，今天内再给一次机会", { description: res.task.title })
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "恢复失败")
    } finally {
      setRestoringId(null)
    }
  }

  return (
    <AppShell maxWidth={880}>
      <section className="relative overflow-hidden rounded-2xl border border-line-light bg-surface mb-8 short:mb-5 px-6 py-6 shadow-card">
        <div className="relative">
          <p className="text-[11px] font-semibold tracking-wide text-primary mb-2">任务记录</p>
          <h1 className="font-display text-[1.75rem] md:text-[2rem] font-semibold leading-tight text-ink mb-2">任务</h1>
          <p className="text-body text-ink-soft max-w-xl">
            每天的任务都会保留记录。超时的任务会以红色标出，点击恢复即可重新加入今日待办；恢复前会自动检查是否已经完成。
          </p>
          <p className="text-caption text-ink-disabled mt-3 tabular-nums">
            {loading
              ? "正在加载任务记录…"
              : `近 60 天 ${tasks.length} 件 · 完成 ${doneCount}${expiredCount ? ` · 超时 ${expiredCount}` : ""}`}
          </p>
        </div>
      </section>

      {loading ? (
        <div className="py-16 text-center text-caption text-ink-disabled">加载任务记录中…</div>
      ) : !tasks.length ? (
        <div className="relative overflow-hidden rounded-2xl border border-dashed border-line bg-surface/70 px-5 py-12 text-center">
          <div className="w-11 h-11 rounded-full bg-surface-soft border border-line-light text-ink-tertiary flex items-center justify-center mx-auto mb-3">
            <ListTodo className="w-5 h-5" strokeWidth={1.75} />
          </div>
          <p className="text-body font-medium text-ink-soft">还没有任务记录</p>
          <p className="text-caption text-ink-disabled mt-1">在首页设定学习目标后，Tina 会为你生成今日任务。</p>
        </div>
      ) : (
        <div className="space-y-8">
          {groups.map(([day, items]) => (
            <section key={day}>
              <SectionHeader title={dayLabel(day)} subtitle={`${items.length} 件`}>
                {items.some((t) => t.status === "expired") ? (
                  <span className="text-[11px] text-danger">有超时未完成</span>
                ) : null}
              </SectionHeader>
              <div className="space-y-3">
                {day === taskDayISO() && dayComplete ? <DayCompleteCard /> : null}
                {day === taskDayISO() && refillPending ? <TaskRefillHint /> : null}
                <TaskSpine>
                  {items.map((task, i) => (
                    <TodayTaskCard
                      key={task.id}
                      task={task}
                      index={i}
                      onGo={() => navigate(task.href || "/quiz")}
                      onRestore={task.status === "expired" ? () => void restore(task) : undefined}
                      restoring={restoringId === task.id}
                    />
                  ))}
                </TaskSpine>
              </div>
            </section>
          ))}
        </div>
      )}
    </AppShell>
  )
}
