import { CheckCircle2 } from "lucide-react"
import { toast } from "sonner"

export type CompletedTaskItem = { id: string; title: string }

export const TASKS_EVENT = "zhishi-tasks"

const notified = new Set<string>()
let seeded = false
let dayCompleteNotified = false

function paperTaskToast(title: string, description?: string) {
  toast.custom(
    (id) => (
      <div
        className="relative w-[min(360px,calc(100vw-2rem))] overflow-hidden rounded-lg border border-primary/25 bg-surface px-4 py-3.5 shadow-float cursor-pointer"
        onClick={() => toast.dismiss(id)}
        role="status"
      >
        <div className="relative flex items-start gap-3">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary-soft text-primary">
            <CheckCircle2 className="h-4 w-4" strokeWidth={2.2} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-display text-body font-semibold text-ink">{title}</p>
            {description ? (
              <p className="mt-0.5 text-caption text-ink-soft line-clamp-2">{description}</p>
            ) : null}
          </div>
        </div>
      </div>
    ),
    { duration: 4200, position: "top-right" },
  )
}

export function notifyDayComplete(dayComplete?: boolean) {
  if (!dayComplete || dayCompleteNotified) return
  dayCompleteNotified = true
  paperTaskToast("任务完成！", "你离目标又近了一步")
}

export function notifyCompletedTasks(payload?: { completed_tasks?: CompletedTaskItem[] } | null) {
  const items = payload?.completed_tasks
  if (!items?.length) return
  for (const t of items) {
    if (!t?.id || notified.has(t.id)) continue
    notified.add(t.id)
    paperTaskToast("该任务已经完成", t.title)
  }
}

export function seedCompletedTasks(tasks?: Array<{ id: string; status?: string; title?: string }> | null) {
  for (const t of tasks || []) {
    if (t.status === "completed" && t.id) notified.add(t.id)
  }
  seeded = true
}

/** 今日任务接口才有 pending_count；历史/单条恢复不要当整表快照广播。 */
export function isTodayTasksSnapshot(res?: {
  pending_count?: number
} | null): res is { pending_count: number } {
  return typeof res?.pending_count === "number"
}

export function noticeTodayTasks(res?: {
  tasks?: Array<{ id: string; status?: string; title?: string }>
  completed_tasks?: CompletedTaskItem[] | null
  day_complete?: boolean
  refill_pending?: boolean
  pending_count?: number
} | null, source: "read" | "update" = "update") {
  if (!res) return
  if (!res.day_complete) dayCompleteNotified = false
  notifyDayComplete(res.day_complete)
  const fromEvent = res.completed_tasks || []
  const fromList = (res.tasks || []).filter((t) => t.status === "completed")
  if (!seeded) {
    const fresh = new Set(fromEvent.map((t) => t.id))
    for (const t of fromList) {
      if (t.id && !fresh.has(t.id)) notified.add(t.id)
    }
    seeded = true
    notifyCompletedTasks({ completed_tasks: fromEvent })
  } else {
    notifyCompletedTasks({
      completed_tasks: [
        ...fromEvent,
        ...fromList.map((t) => ({ id: t.id, title: t.title || "" })),
      ],
    })
  }
  if (typeof window !== "undefined" && isTodayTasksSnapshot(res)) {
    window.dispatchEvent(Object.assign(new CustomEvent(TASKS_EVENT, { detail: res }), { source }))
  }
}
