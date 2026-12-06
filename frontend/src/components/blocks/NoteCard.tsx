import { NotebookPen, Sparkles, Clock } from "lucide-react"
import type { Note } from "@/types"
import { Chip } from "@/components/ui/chip"
import { cn } from "@/lib/utils"

interface NoteCardProps {
  note: Note
  onClick?: () => void
  className?: string
}

export function NoteCard({ note, onClick, className }: NoteCardProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "group text-left bg-surface border border-line-light rounded-xl p-5 shadow-card focus-ring",
        "can-hover:hover:shadow-md can-hover:hover:border-line-strong transition-all duration-160 ease-ease-out-expo active:scale-[0.992]",
        className
      )}
    >
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="flex items-center gap-2 min-w-0">
          <NotebookPen className="w-4 h-4 text-ink-tertiary shrink-0" strokeWidth={2} />
          <h3 className="text-card-title font-semibold text-ink-primary truncate-1 can-hover:group-hover:text-sea transition-colors">
            {note.title}
          </h3>
        </div>
        {note.isDraft ? (
          <span className="inline-flex items-center h-5 px-2.5 rounded-full bg-warning-soft text-warning text-[11px] font-medium shrink-0">
            草稿
          </span>
        ) : note.hasAISummary ? (
          <span className="inline-flex items-center gap-0.5 h-5 px-2.5 rounded-full bg-sea-subtle text-sea text-[11px] font-medium shrink-0">
            <Sparkles className="w-3 h-3" strokeWidth={2} />
            AI 摘要
          </span>
        ) : null}
      </div>

      <p className="text-caption text-ink-secondary leading-relaxed mb-3 truncate-2">{note.excerpt}</p>

      {note.tags.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap mb-3">
          {note.tags.slice(0, 4).map((tag) => (
            <Chip key={tag} variant="default" size="sm" className="cursor-default">
              {tag}
            </Chip>
          ))}
        </div>
      )}

      <div className="flex items-center gap-3 text-small text-ink-tertiary">
        <span className="inline-flex items-center gap-1">
          <Clock className="w-3 h-3" strokeWidth={2} />
          {note.updatedAt}
        </span>
        <span>·</span>
        <span>{note.wordCount} 字</span>
        {note.source === "doc" && (
          <>
            <span>·</span>
            <span>来自文档</span>
          </>
        )}
        {note.source === "ai" && (
          <>
            <span>·</span>
            <span>AI 生成</span>
          </>
        )}
      </div>
    </button>
  )
}
