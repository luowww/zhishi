import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import type { UpdateHighlight } from "@/types/electron"
import { HIGHLIGHT_LABELS } from "./updateNotes"

function tagVariant(type: UpdateHighlight["type"]): "primary" | "neutral" | "success" {
  if (type === "new") return "primary"
  if (type === "fix") return "success"
  return "neutral"
}

/** 更新说明列表：结构化要点（带标签）> notes 纯文本逐行 > 内置通用文案 */
export function UpdateNotesList({
  highlights,
  lines,
  fallback,
  className,
}: {
  highlights?: UpdateHighlight[]
  lines?: string[]
  fallback?: string
  className?: string
}) {
  if (highlights && highlights.length > 0) {
    return (
      <ul className={cn("flex flex-col gap-2", className)}>
        {highlights.map((item, idx) => (
          <li key={`${item.type}-${idx}`} className="flex items-start gap-2">
            {item.type !== "note" && (
              <Badge variant={tagVariant(item.type)} size="sm" className="mt-0.5 shrink-0">
                {HIGHLIGHT_LABELS[item.type] || "更新"}
              </Badge>
            )}
            <span className="text-small leading-relaxed text-ink-soft">{item.text}</span>
          </li>
        ))}
      </ul>
    )
  }
  if (lines && lines.length > 0) {
    return (
      <ul className={cn("flex flex-col gap-1.5", className)}>
        {lines.map((line, idx) => (
          <li key={idx} className="text-small leading-relaxed text-ink-soft">
            {line}
          </li>
        ))}
      </ul>
    )
  }
  return <p className={cn("text-small leading-relaxed text-ink-soft", className)}>{fallback}</p>
}
