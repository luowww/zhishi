import { useState } from "react"
import {
  CheckCircle2,
  HelpCircle,
  Lightbulb,
  Loader2,
  MessageCircleQuestion,
  MessagesSquare,
  Send,
  Sparkles,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { cn } from "@/lib/utils"
import type { StudyPlanDoubtEntry, StudyPlanLevel } from "@/types"

type StudyPlanLevelCardProps = {
  level: StudyPlanLevel
  levelIndex: number
  levelTotal: number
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

/**
 * 一关的开场：先展示「你需要知道的知识点」，用户点「我记住了！」才开始做题。
 * 每关都走这一步，保证「知识点 → 题目 → 知识点 → 题目」的交错节奏。
 *
 * 「我有疑惑」：Agent 在编排时就挑好了这一关的**疑惑插入点**（`knowledge_point.doubts`），
 * 点某个概念就直接向它提问；回答显示在这些知识点下面（后端存进度，刷新还在）。
 * 也可以自己打字问（记在 "free" 下）。
 *
 * 视觉按 docs/VISUAL_DESIGN.md：卡片 4px 圆角 + 细线不加阴影、按钮/chip 走胶囊、
 * 标题用衬线、要点靠留白和细线分区（不用灰底块）。
 */
export function StudyPlanLevelCard({
  level,
  levelIndex,
  levelTotal,
  justCleared = false,
  remembering = false,
  doubtAnswers = {},
  asking = null,
  onRemembered,
  onAsk,
}: StudyPlanLevelCardProps) {
  const kp = level.knowledge_point || { title: "本关知识点", points: [] }
  const points = (kp.points || []).filter(Boolean)
  const doubts = kp.doubts || []

  const [doubtOpen, setDoubtOpen] = useState(false)
  const [draft, setDraft] = useState("")

  // 答疑按「疑惑插入点顺序」展示，自由提问（free）排在最后
  const answered = [
    ...doubts
      .map((d) => ({ key: d.id, label: d.label, entries: doubtAnswers[d.id] || [] }))
      .filter((row) => row.entries.length > 0),
    ...(doubtAnswers.free?.length
      ? [{ key: "free", label: "其他疑问", entries: doubtAnswers.free }]
      : []),
  ]

  const submitDraft = () => {
    const text = draft.trim()
    if (!text || asking) return
    onAsk({ question: text })
    setDraft("")
  }

  return (
    <Card className="overflow-hidden p-0">
      {justCleared && (
        <div className="flex items-center gap-2 border-b border-success/20 bg-success-soft px-6 py-2.5 text-small text-success">
          <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={2} />
          上一关全部答对，通过
        </div>
      )}

      {/* 抬头：关号 + 知识点名（衬线） */}
      <header className="border-b border-line-light bg-paper-2/50 px-6 pb-5 pt-5">
        <div className="flex items-center gap-2.5">
          <span className="rounded-full bg-primary-soft px-2.5 py-1 text-caption font-medium text-primary">
            第 {levelIndex + 1} / {levelTotal} 关
          </span>
          <span className="text-caption tracking-[0.12em] text-ink-tertiary">
            你需要知道的知识点
          </span>
        </div>
        <h2 className="mt-2.5 font-display text-[24px] font-semibold leading-tight tracking-[-0.01em] text-ink-primary">
          {kp.title}
        </h2>
      </header>

      <div className="space-y-5 px-6 py-5">
        {/* 要点：细点 + 留白，不用灰底块 */}
        <ul className="space-y-2.5">
          {points.map((point, i) => (
            <li key={`${i}-${point}`} className="flex gap-3 text-[15px] leading-7 text-ink-primary">
              <span className="mt-[11px] h-1.5 w-1.5 shrink-0 rounded-full bg-primary/60" />
              <span className="min-w-0 break-words">{point}</span>
            </li>
          ))}
          {points.length === 0 && (
            <li className="text-small text-ink-tertiary">这一关没有额外要点，直接做题就好。</li>
          )}
        </ul>

        {/* 关卡提示：引用式，只留一条细竖线 */}
        {kp.tip && (
          <p className="flex gap-2.5 border-l-2 border-primary/35 pl-3 text-small leading-6 text-ink-soft">
            <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" strokeWidth={2} />
            <span className="min-w-0 break-words">{kp.tip}</span>
          </p>
        )}

        {/* 答疑：回答就挂在这些知识点下面 */}
        {answered.length > 0 && (
          <section className="space-y-4 border-t border-line-light pt-5">
            <div className="flex items-center gap-1.5 text-caption tracking-[0.12em] text-ink-tertiary">
              <MessagesSquare className="h-3.5 w-3.5" strokeWidth={2} />
              答疑
            </div>
            {answered.map((row) => (
              <div key={row.key} className="space-y-2.5">
                <div className="flex items-center gap-1.5 text-[13px] font-medium text-primary">
                  <span className="h-1 w-1 rounded-full bg-primary" />
                  {row.label}
                </div>
                {row.entries.map((entry, i) => (
                  <div key={`${row.key}-${i}`} className="space-y-1.5">
                    <p className="text-small leading-6 text-ink-tertiary">
                      <span className="text-ink-soft">你问</span>
                      <span className="px-1 text-ink-disabled">·</span>
                      {entry.question}
                    </p>
                    <div className="rounded-[4px] border border-line-light bg-paper px-4 py-3">
                      <p className="whitespace-pre-wrap break-words text-[15px] leading-7 text-ink-primary">
                        {entry.answer}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </section>
        )}

        {/* 疑惑面板：点概念直接问，或自己打字 */}
        {doubtOpen && (
          <section className="space-y-3.5 rounded-[4px] border border-line-light bg-paper px-4 py-4">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <p className="text-small font-medium text-ink-primary">哪里没看懂？</p>
              <p className="text-caption text-ink-tertiary">
                {doubts.length ? "点一个概念，让它当面讲" : "直接问一句就行"}
              </p>
            </div>

            {doubts.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {doubts.map((doubt) => {
                  const busy = asking === doubt.id
                  return (
                    <button
                      key={doubt.id}
                      type="button"
                      disabled={Boolean(asking)}
                      onClick={() => onAsk({ doubtId: doubt.id })}
                      title={doubt.why || undefined}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-small transition-colors",
                        busy
                          ? "border-primary/45 bg-primary-soft text-primary"
                          : "border-line text-ink-soft hover:border-primary/45 hover:text-primary",
                        asking && !busy && "opacity-50",
                      )}
                    >
                      {busy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                      ) : (
                        <MessageCircleQuestion className="h-3.5 w-3.5" strokeWidth={2} />
                      )}
                      {doubt.label}
                    </button>
                  )
                })}
              </div>
            )}

            <div className="flex items-center gap-2 rounded-full border border-line bg-paper-2 py-1.5 pl-4 pr-1.5 transition-colors focus-within:border-primary/45">
              <input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="还是不懂？用一句话问（头结点和头指针有什么区别）"
                className="min-w-0 flex-1 bg-transparent text-small text-ink-primary outline-none placeholder:text-ink-tertiary"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    submitDraft()
                  }
                }}
              />
              <button
                type="button"
                onClick={submitDraft}
                disabled={!draft.trim() || Boolean(asking)}
                className={cn(
                  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-caption transition-colors",
                  !draft.trim() || asking
                    ? "cursor-not-allowed bg-paper-deep/60 text-ink-disabled"
                    : "bg-ink text-paper hover:bg-sea",
                )}
              >
                {asking === "free" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                ) : (
                  <Send className="h-3.5 w-3.5" strokeWidth={2} />
                )}
                提问
              </button>
            </div>

            <p className="text-caption text-ink-disabled">
              回答会挂在这个知识点下面，并跟着这份学习路径存下来。
            </p>
          </section>
        )}
      </div>

      {/* 底部动作条 */}
      <div className="flex flex-wrap items-center gap-3 border-t border-line-light px-6 py-4">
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
        <Button
          variant="secondary"
          size="lg"
          onClick={() => setDoubtOpen((open) => !open)}
          aria-expanded={doubtOpen}
          className={cn(doubtOpen && "border-primary/45 text-primary")}
        >
          <HelpCircle className="w-4 h-4" strokeWidth={2} />
          我有疑惑
        </Button>
        <span className="text-caption text-ink-tertiary">
          本关 {level.question_count ?? level.question_ids.length} 道题 · 答错会再排回本轮，直到答对
        </span>
      </div>
    </Card>
  )
}
