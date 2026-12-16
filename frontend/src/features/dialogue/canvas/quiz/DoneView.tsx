/**
 * 刷题结果页：正确率 / 统计 / 错题回顾 / 再来一组。
 */

import type { ReactNode } from "react"
import {
  CheckCircle2,
  Loader2,
  RotateCcw,
  Sparkles,
  XCircle,
  type LucideIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { QuizReviewPanel } from "@/features/quiz/QuizReviewPanel"
import type { QuizResults, QuizSession } from "@/types"
import { accuracyPercent } from "./quizCanvasModel"

type ResultsWithTime = QuizResults & { total_time_spent_seconds?: number }

type DoneViewProps = {
  session: QuizSession | null
  results: ResultsWithTime | null
  loading: boolean
  error: string | null
  /** noAgent 会话不显示 Tina 入口 */
  allowTina?: boolean
  headerActions?: ReactNode
  onRetry: () => void
  onRestart: () => void
  onLanding: () => void
  onAskTina: (text: string) => void
}

export function DoneView({
  session,
  results,
  loading,
  error,
  allowTina = true,
  headerActions,
  onRetry,
  onRestart,
  onLanding,
  onAskTina,
}: DoneViewProps) {
  const answered = results
    ? results.correct_count + results.wrong_count + results.unknown_count
    : 0
  const accuracy = results ? accuracyPercent(results.correct_count, answered) : 0
  const unanswered = results ? Math.max(0, results.total_questions - answered) : 0
  const items = results?.items || []
  const canAsk =
    Boolean(results) &&
    allowTina &&
    (results?.wrong_count || 0) + (results?.unknown_count || 0) > 0

  return (
    <div className="animate-page-in pb-2">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-display text-display-m text-ink-primary">刷题结果</div>
          <div className="truncate text-caption text-ink-tertiary">
            {session?.title || "这一组的表现"}
          </div>
        </div>
        {headerActions ? <div className="flex shrink-0 items-center gap-1">{headerActions}</div> : null}
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-line-soft bg-paper py-14 text-caption text-ink-tertiary">
          <Loader2 className="h-4 w-4 animate-spin" />
          正在读这一组的结果…
        </div>
      ) : !results ? (
        <div className="rounded-2xl border border-danger/25 bg-danger-soft px-4 py-5">
          <p className="text-body font-medium text-danger">结果没能加载出来</p>
          <p className="mt-1 text-caption text-ink-secondary">{error || "请稍后重试"}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" onClick={onRetry}>
              重试
            </Button>
            <Button variant="secondary" size="sm" onClick={onLanding}>
              返回刷题
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="rounded-2xl border border-line-soft bg-paper px-4 py-5 text-center">
            <div className="flex items-baseline justify-center gap-1">
              <span className="font-display text-display-xl text-ink-primary">{accuracy}</span>
              <span className="font-display text-title-s text-ink-tertiary">%</span>
            </div>
            <p className="mt-1 text-caption text-ink-secondary">
              正确 {results.correct_count} 题 · 已答 {answered} / {results.total_questions} 题
            </p>
            {unanswered > 0 ? (
              <p className="mt-1 text-small text-ink-tertiary">
                还有 {unanswered} 题没作答，未计入正确率。
              </p>
            ) : null}
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-line-light">
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-500",
                  accuracy >= 80 ? "bg-success" : accuracy >= 60 ? "bg-sea" : "bg-warning",
                )}
                style={{ width: `${accuracy}%` }}
              />
            </div>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2">
            <StatCard
              icon={CheckCircle2}
              label="答对"
              value={results.correct_count}
              tone="success"
            />
            <StatCard icon={XCircle} label="答错" value={results.wrong_count} tone="danger" />
            <StatCard icon={Sparkles} label="不会" value={results.unknown_count} tone="warning" />
            <StatCard
              icon={RotateCcw}
              label="总题数"
              value={results.total_questions}
              tone="neutral"
            />
          </div>

          {canAsk ? (
            <Button
              variant="secondary"
              size="sm"
              className="mt-3 w-full"
              onClick={() =>
                onAskTina(
                  `这组刷题我做对了 ${results.correct_count} / ${answered} 题，帮我分析一下错题原因和接下来练什么。`,
                )
              }
            >
              <Sparkles className="h-3.5 w-3.5" />
              让 Tina 帮我复盘这组错题
            </Button>
          ) : null}

          <section className="mt-4">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-ink-secondary">错题回顾</span>
              <span className="text-small text-ink-tertiary">{items.length} 题</span>
            </div>
            <div className="rounded-2xl border border-line-soft bg-paper p-3.5">
              {items.length === 0 ? (
                <div className="py-6 text-center">
                  <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-success-soft text-success">
                    <CheckCircle2 className="h-5 w-5" strokeWidth={2} />
                  </div>
                  <p className="mt-2 text-body font-medium text-ink-primary">没有错题</p>
                  <p className="mt-0.5 text-small text-ink-tertiary">这组全对，保持手感。</p>
                </div>
              ) : (
                <QuizReviewPanel
                  items={items}
                  onAskTutor={
                    allowTina
                      ? (item) =>
                          onAskTina(
                            `这道错题帮我讲讲：${item.stem.slice(0, 120)}（我的答案：${item.user_answer || "未答"}；正确答案：${item.correct_answer || "—"}）`,
                          )
                      : undefined
                  }
                />
              )}
            </div>
          </section>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button size="md" onClick={onRestart}>
              <RotateCcw className="h-4 w-4" strokeWidth={2} />
              再来一组
            </Button>
            <Button variant="secondary" size="md" onClick={onLanding}>
              返回刷题
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

function StatCard({
  icon: Icon,
  label,
  value,
  tone,
}: {
  icon: LucideIcon
  label: string
  value: number
  tone: "success" | "danger" | "warning" | "neutral"
}) {
  const toneClass = {
    success: "bg-success-soft text-success",
    danger: "bg-danger-soft text-danger",
    warning: "bg-warning-soft text-warning",
    neutral: "bg-paper-2 text-ink-soft",
  }[tone]
  return (
    <div className="flex items-center gap-2.5 rounded-xl border border-line-soft bg-paper px-3 py-2.5">
      <span className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-full", toneClass)}>
        <Icon className="h-4 w-4" strokeWidth={2} />
      </span>
      <span className="min-w-0">
        <span className="block text-small text-ink-tertiary">{label}</span>
        <span className="block text-body font-medium text-ink-primary">{value}</span>
      </span>
    </div>
  )
}
