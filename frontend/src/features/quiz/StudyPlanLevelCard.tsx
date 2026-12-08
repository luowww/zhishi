import { useState } from "react"
import { ChevronDown, Lightbulb, Loader2, MessageCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { cn } from "@/lib/utils"
import type { StudyPlanDoubtEntry, StudyPlanLevel } from "@/types"

type StudyPlanLevelCardProps = {
  level: StudyPlanLevel
  levelIndex: number
  /** 本关总关数（暂不展示，保留给后续用） */
  levelTotal?: number
  /** 上一关刚通关时的过渡提示 */
  justCleared?: boolean
  remembering?: boolean
  /** 本关已问过的答疑：{疑惑点 id / "free": [{question, answer, at}]} */
  doubtAnswers?: Record<string, StudyPlanDoubtEntry[]>
  /** 正在问哪个（疑惑点 id 或 "free"），null 表示空闲 */
  asking?: string | null
  onRemembered: () => void
  onAsk: (payload: { doubtId?: string; question?: string }) => void
}

/** 知识点可能带一段更长的说明（编排时生成；老计划没有就退回这一关的提示） */
type KnowledgePointWithDetails = StudyPlanLevel["knowledge_point"] & {
  details?: string[]
}

/**
 * 一关的开场：居中的「第 N 关 → 你需要掌握的点 → 开始吧！」。
 *
 * 点某一条知识点是**就地展开详细说明**（不打扰 Tina）；
 * 想让它讲，再点展开内容里的「让 Tina 讲这个点」。
 * 「开始吧！」固定在底部，不随上面内容宽度变化。
 */
export function StudyPlanLevelCard({
  level,
  levelIndex,
  justCleared = false,
  remembering = false,
  doubtAnswers = {},
  asking = null,
  onRemembered,
  onAsk,
}: StudyPlanLevelCardProps) {
  const kp = (level.knowledge_point || { title: "本关知识点", points: [] }) as KnowledgePointWithDetails
  const points = (kp.points || []).filter(Boolean)
  const details = kp.details || []
  const [openIndex, setOpenIndex] = useState<number | null>(null)

  const asked = Object.values(doubtAnswers).flat()

  return (
    <div className="mx-auto w-full max-w-[620px] px-4 pb-2 pt-8 sm:pt-12">
      {justCleared && (
        <p className="mb-6 text-center text-caption text-success">上一关全部答对，通过</p>
      )}

      <header>
        <h1 className="font-display text-[34px] font-semibold leading-tight tracking-[-0.01em] text-ink-primary">
          第 {levelIndex + 1} 关
        </h1>
        <p className="mt-2 text-small text-ink-tertiary">点击知识点可以展开详细说明</p>
      </header>

      <section className="mt-9">
        <p className="text-small font-medium text-ink-primary">你需要掌握的点：</p>
        {points.length === 0 ? (
          <p className="mt-3 text-small text-ink-tertiary">这一关没有额外要点，直接开始就好。</p>
        ) : (
          <ol className="mt-3 space-y-1">
            {points.map((point, i) => {
              const isOpen = openIndex === i
              const detail = (details[i] || "").trim()
              const busy = asking === point
              return (
                <li key={`${i}-${point}`}>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setOpenIndex((prev) => (prev === i ? null : i))}
                    className={cn(
                      "group flex w-full items-start gap-3 rounded-sm px-3 py-2.5 text-left transition-colors",
                      "hover:bg-paper-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30",
                      isOpen && "bg-paper-2",
                    )}
                  >
                    <span className="w-5 shrink-0 pt-0.5 text-right text-small tabular-nums text-ink-tertiary">
                      {i + 1}.
                    </span>
                    {/* 要点里常有 $x_0$ 这类行内公式 / **关键词**：走 markdown 行内渲染，
                        否则会原样显示 LaTeX 源码 */}
                    <span className="min-w-0 flex-1 text-body leading-7 text-ink-primary">
                      <MarkdownWithMath inline className="md-emphasis">
                        {point}
                      </MarkdownWithMath>
                    </span>
                    <ChevronDown
                      className={cn(
                        "mt-1.5 h-3.5 w-3.5 shrink-0 text-ink-disabled transition-transform duration-200",
                        isOpen && "rotate-180 text-ink-tertiary",
                      )}
                      strokeWidth={2}
                    />
                  </button>

                  {/* 就地展开：这一条自己的详细说明（富文本 + 公式，关键词标橙） */}
                  {isOpen && (
                    <div
                      data-testid="point-detail"
                      className="animate-row-in mb-1 ml-8 mr-1 rounded-md border border-line-light bg-surface px-4 py-3 shadow-xs"
                    >
                      {detail ? (
                        <MarkdownWithMath className="md-emphasis text-small leading-7 text-ink-soft">
                          {detail}
                        </MarkdownWithMath>
                      ) : (
                        <p className="text-small leading-7 text-ink-tertiary">
                          这一条还没有详细说明 —— 可以让 Tina 讲给你听。
                        </p>
                      )}
                      <button
                        type="button"
                        disabled={Boolean(asking)}
                        onClick={() => onAsk({ question: point })}
                        className={cn(
                          "mt-2 inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1 text-caption transition-colors",
                          asking
                            ? "opacity-50"
                            : "text-ink-soft hover:border-primary/45 hover:text-primary",
                        )}
                      >
                        {busy ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <MessageCircle className="h-3 w-3" strokeWidth={2} />
                        )}
                        让 Tina 讲这个点
                      </button>
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
        )}
      </section>

      {kp.tip && (
        <p className="mt-6 flex gap-2 text-caption leading-6 text-ink-tertiary">
          <Lightbulb className="mt-1 h-3.5 w-3.5 shrink-0 text-primary" strokeWidth={2} />
          <span className="min-w-0 break-words">
            <MarkdownWithMath inline className="md-emphasis">
              {kp.tip}
            </MarkdownWithMath>
          </span>
        </p>
      )}

      {asked.length > 0 && (
        <section className="mt-8 space-y-3 border-t border-line-light pt-6">
          {asked.map((entry, i) => (
            <div key={`${i}-${entry.question}`} className="space-y-1.5">
              <p className="text-caption text-ink-tertiary">你问：{entry.question}</p>
              <MarkdownWithMath className="md-emphasis text-small leading-7 text-ink-primary">
                {entry.answer}
              </MarkdownWithMath>
            </div>
          ))}
        </section>
      )}

      {/* 「开始吧！」固定在底部：不随上面内容宽度变化 */}
      <div className="sticky bottom-0 z-10 mt-10 flex justify-center bg-gradient-to-t from-paper via-paper/95 to-transparent pb-5 pt-6">
        <Button
          variant="primary"
          size="lg"
          onClick={onRemembered}
          disabled={remembering}
          className="w-[180px]"
        >
          {remembering ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              准备题目…
            </>
          ) : (
            "开始吧！"
          )}
        </Button>
      </div>
    </div>
  )
}
