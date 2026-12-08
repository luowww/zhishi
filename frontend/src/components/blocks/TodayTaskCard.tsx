import type { ReactNode } from "react"
import { Check } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { DailyTaskItem } from "@/types"
import { taskDayISO } from "@/lib/taskDay"

const KIND_LABEL: Record<string, string> = {
  upload: "上传",
  generate: "出题",
  quiz: "刷题",
  learn: "学习",
}

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] || "学习"
}

export function TodayTaskCard({
  task,
  index,
  onGo,
  onRestore,
  restoring,
  compact,
}: {
  task: DailyTaskItem
  index: number
  onGo: () => void
  onRestore?: () => void
  restoring?: boolean
  compact?: boolean
}) {
  const done = task.status === "completed"
  const expired = task.status === "expired"
  const restored =
    task.status === "pending" &&
    Boolean(task.for_date) &&
    task.for_date.slice(0, 10) < taskDayISO()
  const label = kindLabel(task.kind)

  if (compact) {
    return (
      <button
        type="button"
        onClick={onGo}
        className={cn(
          "group w-full text-left rounded-2xl border bg-surface p-3 shadow-sm transition-fine active:scale-[0.99] focus-ring",
          expired
            ? "border-danger/40 bg-danger-soft/60 can-hover:hover:border-danger/65"
            : "border-line-soft can-hover:hover:border-primary/35 can-hover:hover:shadow-md",
          done && "opacity-75",
        )}
      >
        <div className="flex items-start gap-3">
          <span
            className={cn(
              "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold tabular-nums",
              done
                ? "border-primary/30 bg-primary-soft text-primary animate-check-pop"
                : expired
                  ? "border-danger/40 bg-danger-soft text-danger"
                  : "border-line-soft bg-paper text-primary",
            )}
          >
            {done ? <Check className="w-3.5 h-3.5" strokeWidth={2.5} /> : String(index + 1)}
          </span>
          <div className="min-w-0 flex-1">
            <p
              className={cn(
                "text-caption font-semibold leading-snug",
                done && "line-through text-ink-disabled",
                expired ? "text-danger" : "text-ink",
              )}
            >
              {task.title}
            </p>
            {expired ? <p className="text-micro text-danger mt-0.5">已超时</p> : null}
            {restored ? <p className="text-micro text-primary mt-0.5">已恢复</p> : null}
          </div>
        </div>
      </button>
    )
  }

  return (
    <article
      className={cn(
        "task-slip group relative rounded-2xl border bg-surface shadow-sm transition-fine",
        "flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:gap-3.5",
        expired
          ? "border-danger/40 bg-danger-soft/45 can-hover:hover:border-danger/65"
          : "border-line-soft can-hover:hover:border-primary/30 can-hover:hover:shadow-md",
        done && "opacity-75",
      )}
      style={{ animationDelay: `${Math.min(index, 6) * 45}ms` }}
    >
      {/* 1:1 外部端：左侧圆序号 + 中间类型角标/标题/说明 */}
      <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center sm:gap-3.5">
        <span
          className={cn(
            "mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-xs font-semibold tabular-nums sm:mt-0",
            done
              ? "border-primary/30 bg-primary-soft text-primary animate-check-pop"
              : expired
                ? "border-danger/40 bg-danger-soft text-danger"
                : "border-line-soft bg-paper text-primary",
          )}
        >
          {done ? "✓" : String(index + 1)}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <span
              className={cn(
                "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium",
                expired
                  ? "bg-danger-soft text-danger"
                  : "bg-paper-2 text-ink-soft",
              )}
            >
              {label}
            </span>
            <h3
              className={cn(
                "min-w-0 flex-1 break-words text-sm font-semibold leading-snug sm:truncate",
                done && "text-ink-disabled line-through",
                expired ? "text-danger" : "text-ink",
              )}
              title={task.title}
            >
              {task.title}
            </h3>
            {restored ? (
              <span className="inline-flex shrink-0 items-center rounded-full bg-primary-soft px-2 py-0.5 text-micro font-medium text-primary">
                已恢复
              </span>
            ) : null}
          </div>

          {task.description ? (
            <p
              className={cn(
                "mt-1 text-micro leading-relaxed",
                expired ? "text-danger/80" : "text-ink-soft",
              )}
              title={task.description}
            >
              {task.description}
            </p>
          ) : null}
          {expired ? (
            <p className="mt-1 text-micro text-danger">已超时，恢复后今天内仍可完成。</p>
          ) : null}
        </div>
      </div>

      {/* 移动端：底部通栏全胶囊行动钮（消除左侧大片空白）；桌面端：保持右侧紧凑胶囊 */}
      <div
        className={cn(
          "flex shrink-0 items-center gap-2",
          done ? "pl-11 sm:pl-0 sm:justify-end" : "w-full sm:w-auto sm:justify-end",
        )}
      >
        {done ? (
          <span className="shrink-0 rounded-full bg-surface-soft px-3.5 py-1.5 text-xs font-medium text-ink-disabled sm:py-2">
            已完成
          </span>
        ) : expired && onRestore ? (
          <Button
            size="sm"
            variant="outline"
            className="w-full sm:w-auto border-danger/40 text-danger can-hover:hover:border-danger can-hover:hover:text-danger"
            disabled={restoring}
            onClick={onRestore}
          >
            {restoring ? "恢复中…" : "恢复"}
          </Button>
        ) : (
          <button
            type="button"
            onClick={onGo}
            className="min-h-10 w-full shrink-0 rounded-full bg-action px-4 py-2 text-xs font-medium text-action-foreground transition-fine can-hover:hover:bg-action-hover active:scale-[0.97] motion-reduce:active:scale-100 focus-ring sm:min-h-11 sm:w-auto sm:min-w-11"
          >
            {expired ? "去看看" : task.action || "去完成"}
          </button>
        )}
      </div>
    </article>
  )
}

export function TaskSpine({ children }: { children: ReactNode }) {
  return <div className="space-y-3">{children}</div>
}
