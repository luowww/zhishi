import { useNavigate } from "react-router-dom"
import { ArrowRight, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"

/** 后端写进 Tina 会话的「本章关卡已排好」结构化消息 */
export interface StudyPlanMessagePayload {
  type: "study_plan"
  plan_id: string
  document_id?: string
  chapter_id?: string
  chapter_title?: string
  level_count?: number
  levels?: Array<{ title?: string; question_count?: number }>
}

/**
 * 编排结果卡片：比一行灰字更像「一件事办完了」。
 * 点「开始学这一章」直接进关卡页（右侧就是这份计划专属的 Tina）。
 */
export function StudyPlanMessageCard({
  payload,
  text,
}: {
  payload: StudyPlanMessagePayload
  text?: string
}) {
  const navigate = useNavigate()
  const total = (payload.levels || []).reduce((sum, lv) => sum + (lv.question_count || 0), 0)
  const title = payload.chapter_title || "这一章"

  return (
    <div className="rounded-md border border-line bg-surface px-4 py-3 shadow-xs">
      <div className="flex items-center gap-1.5 text-caption tracking-[0.12em] text-ink-tertiary">
        <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
        学习关卡已排好
      </div>
      <p className="mt-1.5 text-small font-medium text-ink-primary">{title}</p>
      <p className="mt-1 text-caption text-ink-tertiary">
        {payload.level_count ? `${payload.level_count} 关` : ""}
        {total > 0 ? ` · 共 ${total} 道题` : ""}
        {/* 没有结构化字段时才退回那句话摘要，避免同一件事说两遍 */}
        {!payload.level_count && !total && text ? ` · ${text}` : ""}
      </p>
      {payload.plan_id && (
        <Button
          variant="secondary"
          size="sm"
          className="mt-2.5"
          onClick={() =>
            navigate(`/study/chapter/${encodeURIComponent(payload.plan_id)}`, {
              state: { from: "study" },
            })
          }
        >
          开始学这一章
          <ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
        </Button>
      )}
    </div>
  )
}
