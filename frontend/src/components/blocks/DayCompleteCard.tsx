import { useState, type ReactNode } from "react"
import { CheckCircle2, ChevronDown } from "lucide-react"
import { TaskAgentWriting } from "@/components/blocks/TaskAgentWriting"
import { TodayTaskCard, TaskSpine } from "@/components/blocks/TodayTaskCard"
import { cn } from "@/lib/utils"
import type { DailyTaskItem } from "@/types"

export function DayCompleteCard({ compact }: { compact?: boolean }) {
  if (compact) {
    return (
      <div className="rounded-lg border border-success/30 bg-success-soft px-3.5 py-3 text-center">
        <div className="inline-flex items-center gap-1.5 text-caption font-semibold text-success">
          <CheckCircle2 className="w-4 h-4 animate-check-pop" strokeWidth={2.2} />
          今日任务已完成
        </div>
        <p className="text-[11px] text-ink-soft mt-0.5">离学习目标又近了一步</p>
      </div>
    )
  }
  return (
    <div className="rounded-lg border border-success/25 bg-surface px-5 py-7 text-center shadow-card">
      <div className="mx-auto mb-3 w-11 h-11 rounded-full bg-success-soft text-success flex items-center justify-center animate-check-pop">
        <CheckCircle2 className="w-6 h-6" strokeWidth={2} />
      </div>
      <p className="text-[17px] font-semibold text-ink">今日任务已全部验收</p>
      <p className="text-caption text-ink-soft mt-1">保持节奏，离目标又近了一步</p>
    </div>
  )
}

export function TaskRefillHint({ compact }: { compact?: boolean }) {
  return (
    <TaskAgentWriting
      compact={compact}
      title="Tina 正在评估是否补充新任务"
    />
  )
}

export function TodayTasksDoneSummary({
  tasks,
  onGo,
  compact,
}: {
  tasks: DailyTaskItem[]
  onGo: (task: DailyTaskItem) => void
  compact?: boolean
}) {
  const [open, setOpen] = useState(false)
  const done = tasks.filter((t) => t.status === "completed")
  if (!done.length) return null

  return (
    <div className="rounded-lg border border-line-light bg-surface overflow-hidden shadow-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "w-full flex items-center justify-between gap-2 text-left transition-colors can-hover:hover:bg-paper-2/60",
          compact ? "px-3.5 py-2.5" : "px-4 py-3",
        )}
      >
        <span className={cn("inline-flex items-center gap-2 font-medium text-ink-soft tabular-nums", compact ? "text-caption" : "text-[14px]")}>
          <CheckCircle2 className="w-4 h-4 text-success shrink-0" strokeWidth={2} />
          今天已完成 {done.length} 项
        </span>
        <ChevronDown
          className={cn("w-4 h-4 text-ink-disabled shrink-0 transition-transform duration-160", open && "rotate-180")}
        />
      </button>
      {open ? (
        <div className={cn("border-t border-line-light bg-paper/50", compact ? "p-2 space-y-2" : "p-3")}>
          {compact ? (
            <div className="space-y-2">
              {done.map((task, i) => (
                <TodayTaskCard key={task.id} task={task} index={i} compact onGo={() => onGo(task)} />
              ))}
            </div>
          ) : (
            <TaskSpine>
              {done.map((task, i) => (
                <TodayTaskCard key={task.id} task={task} index={i} onGo={() => onGo(task)} />
              ))}
            </TaskSpine>
          )}
        </div>
      ) : null}
    </div>
  )
}

export function TodayTaskSection({
  tasks,
  dayComplete,
  onGo,
  compact,
  children,
}: {
  tasks: DailyTaskItem[]
  dayComplete?: boolean
  onGo: (task: DailyTaskItem) => void
  compact?: boolean
  children?: ReactNode
}) {
  const pending = tasks.filter((t) => t.status === "pending")
  const expired = tasks.filter((t) => t.status === "expired")
  const active = [...pending, ...expired]

  if (dayComplete) {
    return (
      <div className={compact ? "space-y-2" : "space-y-3"}>
        {children}
        <TodayTasksDoneSummary tasks={tasks} onGo={onGo} compact={compact} />
      </div>
    )
  }

  if (!active.length && !tasks.length) return null

  return (
    <div className={compact ? "space-y-2" : "space-y-3"}>
      {children}
      {active.length ? (
        compact ? (
          <div className="space-y-2">
            {active.map((task, i) => (
              <TodayTaskCard key={task.id} task={task} index={i} compact onGo={() => onGo(task)} />
            ))}
          </div>
        ) : (
          <TaskSpine>
            {active.map((task, i) => (
              <TodayTaskCard key={task.id} task={task} index={i} onGo={() => onGo(task)} />
            ))}
          </TaskSpine>
        )
      ) : null}
      {tasks.some((t) => t.status === "completed") ? (
        <TodayTasksDoneSummary tasks={tasks} onGo={onGo} compact={compact} />
      ) : null}
    </div>
  )
}
