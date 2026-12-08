import { useEffect, useState } from "react"
import { Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"

const LINES = [
  "正在核对当前学习目标…",
  "检查各资料的掌握缺口…",
  "挑选最合适的专项练习…",
  "正在生成今日任务清单…",
]

/** Tina 派发今日任务时的现代柔和扫光状态卡 */
export function TaskAgentWriting({
  className,
  compact,
  title = "Tina 正在安排今日任务",
}: {
  className?: string
  compact?: boolean
  title?: string
}) {
  const [line, setLine] = useState(0)

  useEffect(() => {
    const id = window.setInterval(() => {
      setLine((i) => (i + 1) % LINES.length)
    }, 1800)
    return () => window.clearInterval(id)
  }, [])

  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-lg border border-line-light bg-surface shadow-card",
        compact ? "p-4" : "p-6",
        className,
      )}
      role="status"
      aria-live="polite"
    >
      <div className="absolute inset-x-0 top-0 h-[2px] overflow-hidden bg-paper-2">
        <div className="animate-bar-runner h-full w-1/3 rounded-full bg-sea-bright" />
      </div>

      <div className="flex items-center gap-3">
        <div className="w-8 h-8 rounded-sm bg-sea-subtle text-sea flex items-center justify-center shrink-0">
          <Loader2 className="w-4 h-4 animate-spin" strokeWidth={2} />
        </div>
        <div className="min-w-0">
          <p className={cn("font-semibold text-ink", compact ? "text-caption" : "text-[15px]")}>
            {title}
          </p>
          <p key={line} className="task-agent-line mt-0.5 text-caption text-ink-soft">
            {LINES[line]}
          </p>
        </div>
      </div>

      {!compact && (
        <div className="mt-4 space-y-2">
          <div className="skeleton-glow h-3 w-3/4 rounded-xs" />
          <div className="skeleton-glow h-3 w-1/2 rounded-xs" />
        </div>
      )}
    </div>
  )
}
