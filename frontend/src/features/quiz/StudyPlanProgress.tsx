import { CheckCircle2, Lock } from "lucide-react"
import { cn } from "@/lib/utils"
import type { StudyPlanLevel, StudyPlanProgress } from "@/types"

type StudyPlanProgressProps = {
  levels: StudyPlanLevel[]
  progress: StudyPlanProgress | null
}

/**
 * 关卡进度条：一眼看出已经通关几关、当前在第几关。
 * 只展示状态，不负责跳转（关卡顺序是固定的：必须答对才进下一关）。
 */
export function StudyPlanProgress({ levels, progress }: StudyPlanProgressProps) {
  const total = levels.length
  if (!total) return null
  const current = progress?.current_level ?? 0
  const completed = progress?.status === "completed"

  return (
    <div className="mb-6">
      <div className="flex items-center justify-between mb-2">
        <span className="text-small font-medium text-ink-primary">
          {completed
            ? `全部 ${total} 关已通关`
            : `第 ${Math.min(current + 1, total)} / ${total} 关`}
        </span>
        <span className="text-caption text-ink-tertiary">
          {progress
            ? completed
              ? "这一章学完啦"
              : `本关还剩 ${progress.remaining} 题${progress.remaining === 0 ? "（还没开始）" : ""}`
            : ""}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {levels.map((level, i) => {
          const cleared = completed || i < current
          const active = !completed && i === current
          return (
            <div
              key={level.index ?? i}
              title={level.knowledge_point?.title || `第 ${i + 1} 关`}
              className={cn(
                "flex items-center gap-1 rounded-full border px-2.5 py-1 text-caption",
                cleared && "border-success/30 bg-success-soft text-success",
                active && "border-primary bg-primary-soft text-ink-primary font-medium",
                !cleared && !active && "border-line bg-paper text-ink-tertiary",
              )}
            >
              {cleared ? (
                <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={2} />
              ) : active ? (
                <span className="w-1.5 h-1.5 rounded-full bg-primary" />
              ) : (
                <Lock className="w-3 h-3.5" strokeWidth={2} />
              )}
              <span className="max-w-[9rem] truncate">
                {i + 1}. {level.knowledge_point?.title || "知识点"}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
