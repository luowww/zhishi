import { CheckCircle2, Lightbulb, Loader2, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import type { StudyPlanLevel } from "@/types"

type StudyPlanLevelCardProps = {
  level: StudyPlanLevel
  levelIndex: number
  levelTotal: number
  /** 上一关刚通关时的过渡提示 */
  justCleared?: boolean
  remembering?: boolean
  onRemembered: () => void
}

/**
 * 一关的开场：先展示「你需要知道的知识点」，用户点「我记住了！」才开始做题。
 * 每关都走这一步，保证「知识点 → 题目 → 知识点 → 题目」的交错节奏。
 */
export function StudyPlanLevelCard({
  level,
  levelIndex,
  levelTotal,
  justCleared = false,
  remembering = false,
  onRemembered,
}: StudyPlanLevelCardProps) {
  const kp = level.knowledge_point || { title: "本关知识点", points: [] }
  const points = (kp.points || []).filter(Boolean)

  return (
    <Card className="p-5 sm:p-6">
      {justCleared && (
        <div className="mb-4 flex items-center gap-2 rounded-md border border-success/25 bg-success-soft px-3 py-2 text-small text-success">
          <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={2} />
          上一关全部答对，通过！
        </div>
      )}

      <div className="flex items-center gap-2 mb-1.5">
        <span className="rounded-full bg-primary-soft text-primary px-2 py-0.5 text-caption font-medium">
          第 {levelIndex + 1} / {levelTotal} 关
        </span>
        <span className="text-caption text-ink-tertiary">你需要知道的知识点</span>
      </div>

      <h2 className="text-card-title font-semibold text-ink-primary mb-3">
        {kp.title}
      </h2>

      <ul className="space-y-2 mb-4">
        {points.map((point, i) => (
          <li key={`${i}-${point}`} className="flex items-start gap-2 text-body text-ink-primary">
            <CheckCircle2 className="w-4 h-4 mt-1 shrink-0 text-sea" strokeWidth={2} />
            <span className="min-w-0 break-words">{point}</span>
          </li>
        ))}
        {points.length === 0 && (
          <li className="text-small text-ink-tertiary">这一关没有额外要点，直接做题就好。</li>
        )}
      </ul>

      {kp.tip && (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-primary/20 bg-primary-soft/40 px-3 py-2 text-small text-ink-secondary">
          <Lightbulb className="w-4 h-4 mt-0.5 shrink-0 text-primary" strokeWidth={2} />
          <span className="min-w-0 break-words">{kp.tip}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" size="lg" onClick={onRemembered} disabled={remembering}>
          {remembering ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              准备题目…
            </>
          ) : (
            <>
              <Sparkles className="w-4 h-4" strokeWidth={2} />
              我记住了！
            </>
          )}
        </Button>
        <span className="text-caption text-ink-tertiary">
          本关 {level.question_count ?? level.question_ids.length} 道题 · 答错会再排回本轮，直到答对
        </span>
      </div>
    </Card>
  )
}
