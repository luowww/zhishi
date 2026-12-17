import { useMemo } from "react"
import { Link } from "react-router-dom"
import { InsetGroup } from "@/components/blocks/InsetGroup"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { addDays, format, parseISO } from "date-fns"
import type { useTaskHistory } from "./useTaskHistory"
import type { DailyTaskItem } from "@/types"

function dayLabel(iso: string, today: string) {
  const parts = iso.split("-").map(Number)
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return iso
  const d = new Date(parts[0], parts[1] - 1, parts[2])
  const md = `${d.getMonth() + 1}月${d.getDate()}日`
  if (iso === today) return `今天 · ${md}`
  if (iso === format(addDays(parseISO(today), -1), "yyyy-MM-dd")) return `昨天 · ${md}`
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
      <div className="flex flex-wrap items-center gap-2 text-[15.5px] font-medium text-ink md:text-[14px]">
        <span>{task.title}</span>
        {task.payload?.source === "tcn_gap" && <Badge variant="ember" size="sm">前置断点</Badge>}
        {task.payload?.source === "tcn_vulnerability" && <Badge variant="warning" size="sm">复测验证</Badge>}
      </div>
      {task.description && (
        <p className="mt-0.5 text-[13px] leading-relaxed text-ink-disabled md:text-[12.5px]">
          {task.description}
        </p>
      )}
    </div>
  )
  const rowClass = "flex min-h-[54px] items-center justify-between gap-3 px-4 py-2 lg:min-h-0 md:rounded-sm md:px-3 md:py-3"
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

export function GroupedTaskHistory({ history, today }: { history: ReturnType<typeof useTaskHistory>; today: string }) {
  const { tasks, todaySnapshot, loading, historyFailed: loadError, restoringId, restore } = history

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

  return (
    <section aria-label="近 60 天任务记录" className="mt-4">
      {loadError && (
        <p role="status" className="border-t border-line-light py-3 text-[13.5px] text-ink-soft">
          {todaySnapshot ? "历史任务暂时没拉取到，今天的学习安排不受影响" : "任务记录暂时没拉取到，请稍后再试"}
        </p>
      )}
      {tasks.length === 0 ? (
        (!loadError || loading) && <p role="status" className="border-t border-line-light py-8 text-[13.5px] text-ink-soft">
          {loading ? "正在加载任务记录…" : "近 60 天还没有任务记录"}
        </p>
      ) : (
        <>
          {!loading && !loadError && <p className="mb-4 text-[13px] tabular-nums text-ink-soft">
            近 60 天 {tasks.length} 项 · 已核销 {doneCount} · 已超时 {expiredCount}
          </p>}
          <div className="md:divide-y md:divide-line-light">
            {groups.map(([day, items]) => {
              const title = dayLabel(day, today)
              const isToday = day === today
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
    </section>
  )
}
