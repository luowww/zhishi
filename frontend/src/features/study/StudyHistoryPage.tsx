import { useEffect, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import { CheckCircle2, ChevronLeft, Clock, Loader2, XCircle } from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Card } from "@/components/ui/card"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { studyPlanApi, type StudyPlanHistory } from "@/lib/api"
import { cn } from "@/lib/utils"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"

/** 秒 → 「2 分 30 秒」 */
function formatSpent(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s === 0) return "—"
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  const rest = s % 60
  return rest ? `${m} 分 ${rest} 秒` : `${m} 分`
}

const STATUS_LABEL: Record<string, string> = {
  correct: "答对",
  wrong: "答错",
  partial: "部分对",
  unknown: "不会",
}

/**
 * 章节学习记录（学完的章节点「查看学习」进来）。
 *
 * 按关卡分组，每题给出：作答次数、累计耗时、最后一次结果、时间。
 * 目的不是再刷一遍，是回头看清「哪道题花了多久、错了几次」。
 */
export function StudyHistoryPage() {
  const navigate = useNavigate()
  const { planId } = useParams<{ planId: string }>()
  const [data, setData] = useState<StudyPlanHistory | null>(null)
  const [loadedKey, setLoadedKey] = useState("")
  const [error, setError] = useState<string | null>(null)

  usePageSync(["quiz_answers", "chapter_study_plan_progress"])
  const [syncTick, setSyncTick] = useState(0)
  useEffect(() => onPageSynced(() => setSyncTick((n) => n + 1)), [])
  const currentKey = planId ? `${planId}:${syncTick}` : ""
  const loading = Boolean(planId) && loadedKey !== currentKey

  useEffect(() => {
    if (!planId) return
    let cancelled = false
    studyPlanApi
      .history(planId)
      .then((res) => {
        if (!cancelled) {
          setData(res)
          setError(null)
          setLoadedKey(currentKey)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "加载学习记录失败")
          setLoadedKey(currentKey)
        }
      })
    return () => {
      cancelled = true
    }
  }, [planId, currentKey])

  return (
    <AppShell>
      <PageHeader
        title={data?.chapter_title || "学习记录"}
        subtitle={
          data
            ? `${data.summary.level_count} 关 · ${data.summary.question_count} 题 · 作答 ${data.summary.answer_count} 次 · 累计 ${formatSpent(data.summary.total_seconds)}`
            : ""
        }
      >
        <BackButton
          onClick={() =>
            data
              ? navigate(`/study/workspace/${encodeURIComponent(data.document_id)}`)
              : navigate("/study")
          }
        />
      </PageHeader>

      {error ? (
        <Card className="p-5 text-small text-danger">{error}</Card>
      ) : loading ? (
        <div className="flex items-center gap-2 py-12 text-small text-ink-tertiary">
          <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
          加载中…
        </div>
      ) : !data ? null : (
        <div className="space-y-4">
          {data.levels.map((lv) => {
            const done = lv.questions.filter((q) => q.status === "correct").length
            return (
              <Card key={lv.index} className="overflow-hidden">
                <div className="flex items-center justify-between gap-3 border-b border-line-light bg-paper-2/40 px-4 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 text-caption tabular-nums text-ink-tertiary">
                      第 {lv.index + 1} 关
                    </span>
                    <span className="min-w-0 truncate text-small font-medium text-ink-primary">
                      {lv.title}
                    </span>
                  </div>
                  <span className="shrink-0 text-caption text-ink-tertiary">
                    {done} / {lv.questions.length} 题答对
                  </span>
                </div>

                {lv.points.length > 0 && (
                  <div className="border-b border-line-light/60 px-4 py-2">
                    <p className="text-caption leading-6 text-ink-tertiary">
                      {lv.points.join(" · ")}
                    </p>
                  </div>
                )}

                <ul className="divide-y divide-line-light/60">
                  {lv.questions.map((q, i) => {
                    const ok = q.status === "correct"
                    const wrong = q.status === "wrong" || q.status === "unknown"
                    return (
                      <li key={q.question_id} className="flex items-start gap-3 px-4 py-2.5">
                        <span className="mt-0.5 w-5 shrink-0 text-right text-caption tabular-nums text-ink-disabled">
                          {i + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <MarkdownWithMath inline className="text-small leading-6 text-ink-primary">
                            {q.stem || "（题干为空）"}
                          </MarkdownWithMath>
                          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-tertiary">
                            {q.attempts > 0 ? (
                              <>
                                <span>答 {q.attempts} 次</span>
                                <span className="inline-flex items-center gap-0.5">
                                  <Clock className="h-3 w-3" strokeWidth={2} />
                                  {formatSpent(q.spent_seconds)}
                                </span>
                                {q.last_answered_at ? (
                                  <span>{q.last_answered_at.slice(0, 16).replace("T", " ")}</span>
                                ) : null}
                              </>
                            ) : (
                              <span>还没做过</span>
                            )}
                            {q.difficulty ? <span>难度 {q.difficulty}</span> : null}
                          </div>
                        </div>
                        {q.attempts > 0 ? (
                          <span
                            className={cn(
                              "mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-caption",
                              ok && "bg-emerald-50 text-emerald-700",
                              wrong && "bg-danger-soft text-danger",
                              !ok && !wrong && "bg-paper-2 text-ink-tertiary",
                            )}
                          >
                            {ok ? (
                              <CheckCircle2 className="h-3 w-3" strokeWidth={2.5} />
                            ) : wrong ? (
                              <XCircle className="h-3 w-3" strokeWidth={2.5} />
                            ) : null}
                            {STATUS_LABEL[q.status] || "已作答"}
                          </span>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              </Card>
            )
          })}
        </div>
      )}
    </AppShell>
  )
}

/** 返回按钮（窄屏也够点） */
function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex items-center gap-1 rounded-full border border-line px-3 py-1 text-small text-ink-soft transition-colors hover:border-primary/40 hover:text-primary"
    >
      <ChevronLeft className="h-3.5 w-3.5" strokeWidth={2} />
      返回目录
    </button>
  )
}
