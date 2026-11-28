import { useState } from "react"
import { CheckCircle2, ChevronDown, Lightbulb, Lock, MessageCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { StudyPlanLevel, StudyPlanProgress as StudyPlanProgressState } from "@/types"

type StudyPlanProgressProps = {
  levels: StudyPlanLevel[]
  progress: StudyPlanProgressState | null
  /** 点开某一关后可以「问 Tina 这个知识点」 */
  onAskLevel?: (index: number, level: StudyPlanLevel) => void
}

/**
 * 关卡进度条：一眼看出已经通关几关、当前在第几关。
 *
 * 每个知识点是一个**可点开的胶囊**：点开能看到这一关的要点，
 * 并且可以直接「问 Tina 这个知识点」（不用等做到那一关）。
 * 关卡顺序仍然是固定的：必须答对才进下一关，这里只负责「看 / 问」，不负责跳关。
 */
export function StudyPlanProgress({ levels, progress, onAskLevel }: StudyPlanProgressProps) {
  const [openIndex, setOpenIndex] = useState<number | null>(null)
  const total = levels.length
  if (!total) return null

  const current = progress?.current_level ?? 0
  const completed = progress?.status === "completed"
  const opened = openIndex != null ? levels[openIndex] ?? null : null

  return (
    <div className="mb-5">
      <div className="mb-2 flex items-center justify-between">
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
          const isOpen = openIndex === i
          return (
            <button
              key={level.index ?? i}
              type="button"
              title={level.knowledge_point?.title || `第 ${i + 1} 关`}
              aria-expanded={isOpen}
              onClick={() => setOpenIndex((prev) => (prev === i ? null : i))}
              className={cn(
                "flex items-center gap-1 rounded-full border px-2.5 py-1 text-caption transition-colors",
                cleared && "border-success/30 bg-success-soft text-success",
                active && "border-primary bg-primary-soft font-medium text-ink-primary",
                !cleared && !active && "border-line bg-paper text-ink-tertiary",
                isOpen && "ring-1 ring-primary/35",
                "hover:border-primary/45",
              )}
            >
              {cleared ? (
                <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={2} />
              ) : active ? (
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
              ) : (
                <Lock className="h-3 w-3.5" strokeWidth={2} />
              )}
              <span className="max-w-[9rem] truncate">
                {i + 1}. {level.knowledge_point?.title || "知识点"}
              </span>
              <ChevronDown
                className={cn(
                  "h-3 w-3 shrink-0 transition-transform duration-200",
                  isOpen && "rotate-180",
                )}
                strokeWidth={2}
              />
            </button>
          )
        })}
      </div>

      {/* 点开的这一关：要点 + 直接问 Tina（还没做到这一关也能问） */}
      {opened && openIndex != null && (
        <div className="animate-row-in mt-3 rounded-[4px] border border-line-light bg-paper px-4 py-3">
          <p className="text-small font-medium text-ink-primary">
            第 {openIndex + 1} 关 · {opened.knowledge_point?.title || "知识点"}
          </p>

          {(opened.knowledge_point?.points?.length ?? 0) > 0 && (
            <ul className="mt-2 space-y-1">
              {opened.knowledge_point.points.filter(Boolean).map((point, i) => (
                <li key={`${i}-${point}`} className="flex gap-2 text-caption leading-6 text-ink-soft">
                  <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-primary/60" />
                  <span className="min-w-0 break-words">{point}</span>
                </li>
              ))}
            </ul>
          )}

          {opened.knowledge_point?.tip && (
            <p className="mt-2 flex gap-2 text-caption leading-6 text-ink-tertiary">
              <Lightbulb className="mt-1 h-3.5 w-3.5 shrink-0 text-primary" strokeWidth={2} />
              <span className="min-w-0 break-words">{opened.knowledge_point.tip}</span>
            </p>
          )}

          {onAskLevel && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onAskLevel(openIndex, opened)}
              >
                <MessageCircle className="w-4 h-4" strokeWidth={2} />
                问 Tina 这个知识点
              </Button>
              {openIndex !== current && !completed && (
                <span className="text-caption text-ink-disabled">
                  做到第 {openIndex + 1} 关时会正式上这一关的题
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
