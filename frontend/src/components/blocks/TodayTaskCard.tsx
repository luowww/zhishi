import type { ReactNode } from "react"
import { BookOpen, Check, FileUp, GraduationCap, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import type { DailyTaskItem } from "@/types"
import { taskDayISO } from "@/lib/taskDay"

const KIND = {
  upload: { label: "上传", Icon: FileUp, badge: "info" as const },
  generate: { label: "出题", Icon: Sparkles, badge: "primary" as const },
  quiz: { label: "刷题", Icon: BookOpen, badge: "info" as const },
  learn: { label: "学习", Icon: GraduationCap, badge: "primary" as const },
} as const

function kindMeta(kind: string) {
  return KIND[kind as keyof typeof KIND] || { label: "任务", Icon: BookOpen, badge: "neutral" as const }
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
    task.status === "pending" && (task.for_date || "").slice(0, 10) < taskDayISO()
  const meta = kindMeta(task.kind)
  const Icon = meta.Icon
  const n = String(index + 1).padStart(2, "0")

  if (compact) {
    return (
      <button
        type="button"
        onClick={onGo}
        className={cn(
          "group w-full text-left rounded-lg border bg-surface p-3 shadow-xs transition-all duration-160 ease-ease-out-expo active:scale-[0.99]",
          expired
            ? "border-danger/40 bg-danger-soft/60 can-hover:hover:border-danger/65"
            : "border-line-light can-hover:hover:border-line-strong can-hover:hover:shadow-card",
          done && "opacity-75",
        )}
      >
        <div className="flex items-start gap-2.5">
          <span
            className={cn(
              "mt-0.5 w-6 h-6 rounded-full border flex items-center justify-center shrink-0 text-[11px] font-semibold tabular-nums",
              done
                ? "border-success/40 text-success bg-success-soft animate-check-pop"
                : expired
                  ? "border-danger/40 text-danger bg-danger-soft"
                  : "border-line text-ink-soft bg-paper-2",
            )}
          >
            {done ? <Check className="w-3.5 h-3.5" strokeWidth={2.5} /> : n}
          </span>
          <div className="min-w-0 flex-1">
            <p
              className={cn(
                "text-caption font-medium leading-snug",
                done && "line-through text-ink-disabled",
                expired ? "text-danger" : "text-ink",
              )}
            >
              {task.title}
            </p>
            {expired ? <p className="text-[11px] text-danger mt-0.5">已超时</p> : null}
            {restored ? <p className="text-[11px] text-sea mt-0.5">已恢复</p> : null}
          </div>
        </div>
      </button>
    )
  }

  return (
    <article
      className={cn(
        "task-slip group relative rounded-lg border bg-surface shadow-card transition-all duration-160 ease-ease-out-expo",
        expired
          ? "border-danger/40 bg-danger-soft/45 can-hover:hover:border-danger/65"
          : "border-line-light can-hover:hover:border-line-strong can-hover:hover:shadow-md",
        done && "bg-surface/80",
      )}
      style={{ animationDelay: `${Math.min(index, 6) * 45}ms` }}
    >
      <div className="flex items-center gap-3.5 p-4">
        {/* 左侧状态圆标 */}
        <div className="flex items-center shrink-0">
          <span
            className={cn(
              "w-7 h-7 rounded-full flex items-center justify-center border transition-colors",
              done
                ? "bg-success-soft border-success/40 text-success animate-check-pop"
                : expired
                  ? "bg-danger-soft border-danger/40 text-danger"
                  : "bg-paper-2 border-line text-ink-soft",
            )}
          >
            {done ? (
              <Check className="w-4 h-4" strokeWidth={2.4} />
            ) : (
              <Icon className="w-3.5 h-3.5" strokeWidth={2} />
            )}
          </span>
        </div>

        {/* 中间标题与元信息 */}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3
              className={cn(
                "text-[14.5px] font-medium leading-snug",
                done && "text-ink-disabled line-through",
                expired ? "text-danger" : "text-ink",
              )}
            >
              {task.title}
            </h3>
            {done ? (
              <Badge variant="success">已自动验收</Badge>
            ) : (
              <Badge variant={expired ? "danger" : meta.badge}>{meta.label}</Badge>
            )}
            {restored ? <Badge variant="primary">已恢复</Badge> : null}
          </div>

          {task.description ? (
            <p className={cn("text-caption mt-1 leading-relaxed", expired ? "text-danger/80" : "text-ink-soft")}>
              {task.description}
            </p>
          ) : null}
          {expired ? (
            <p className="text-small text-danger mt-1">已超时，恢复后今天内仍可完成。</p>
          ) : null}
        </div>

        {/* 右侧操作 */}
        <div className="shrink-0 flex items-center gap-2">
          {done ? null : expired && onRestore ? (
            <Button
              size="sm"
              variant="outline"
              className="border-danger/40 text-danger can-hover:hover:border-danger can-hover:hover:text-danger"
              disabled={restoring}
              onClick={onRestore}
            >
              {restoring ? "恢复中…" : "恢复"}
            </Button>
          ) : (
            <Button size="sm" variant={index === 0 ? "primary" : "outline"} onClick={onGo}>
              {expired ? "去看看" : task.action || "去完成"}
            </Button>
          )}
        </div>
      </div>
    </article>
  )
}

export function TaskSpine({ children }: { children: ReactNode }) {
  return <div className="space-y-2.5">{children}</div>
}
