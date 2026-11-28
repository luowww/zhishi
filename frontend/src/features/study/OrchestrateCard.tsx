import { ArrowRight, CheckCircle2, Loader2, RotateCcw, Sparkles, X } from "lucide-react"
import { Button } from "@/components/ui/button"

export type OrchestrateState =
  | { phase: "generating"; planId: string; chapterTitle: string }
  | {
      phase: "ready"
      planId: string
      chapterTitle: string
      levelCount: number
      minQuestions: number
      maxQuestions: number
      totalQuestions: number
    }
  | { phase: "failed"; planId: string | null; chapterTitle: string; error: string }

/**
 * 编排卡片：点「学这一章」后出现在最右侧。
 *
 * - generating：卡片上有一道绿光从左扫到右（渐变 → 无色），提示「正在为你编排内容」
 * - ready：本次几关、每关多少题，下面给「点击进入学习」
 * - failed：原因 + 重试
 */
export function OrchestrateCard({
  state,
  onEnter,
  onRetry,
  onClose,
}: {
  state: OrchestrateState
  onEnter: (planId: string) => void
  onRetry: () => void
  onClose: () => void
}) {
  const generating = state.phase === "generating"

  return (
    <div className="animate-slide-in-right relative flex h-full w-[340px] shrink-0 flex-col overflow-hidden border-l border-line-light bg-paper">
      {/* 编排中：绿光扫过（渐变到无色） */}
      {generating && (
        <span
          aria-hidden
          className="animate-card-sweep pointer-events-none absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-success/25 to-transparent"
        />
      )}

      <div className="flex items-start justify-between gap-2 px-4 pt-4">
        <div className="flex items-center gap-1.5 text-caption tracking-[0.12em] text-ink-tertiary">
          {generating ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
          ) : state.phase === "ready" ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-success" strokeWidth={2} />
          ) : (
            <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
          )}
          {generating ? "正在为你编排内容" : state.phase === "ready" ? "编排完成" : "编排没成功"}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭"
          className="text-ink-tertiary transition-colors hover:text-ink-primary"
        >
          <X className="h-4 w-4" strokeWidth={2} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-4 pb-4 pt-3">
        <p className="text-small font-medium leading-6 text-ink-primary">{state.chapterTitle}</p>

        {state.phase === "generating" && (
          <div className="mt-3 space-y-2">
            <p className="text-caption leading-6 text-ink-tertiary">
              把知识点和题目排成关卡，通常十几秒
            </p>
            <div className="space-y-1.5">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="h-2.5 animate-pulse rounded-full bg-paper-deep/70"
                  style={{ width: `${88 - i * 18}%` }}
                />
              ))}
            </div>
          </div>
        )}

        {state.phase === "ready" && (
          <>
            <p className="mt-3 text-caption leading-6 text-ink-tertiary">
              本次 {state.levelCount} 关
              {state.minQuestions === state.maxQuestions
                ? ` · 每关 ${state.minQuestions} 题`
                : ` · 每关 ${state.minQuestions}~${state.maxQuestions} 题`}
              {state.totalQuestions > 0 ? ` · 共 ${state.totalQuestions} 题` : ""}
            </p>
            <Button
              variant="primary"
              size="md"
              className="mt-4 w-full"
              onClick={() => onEnter(state.planId)}
            >
              点击进入学习
              <ArrowRight className="w-4 h-4" strokeWidth={2} />
            </Button>
          </>
        )}

        {state.phase === "failed" && (
          <>
            <p className="mt-3 text-caption leading-6 text-danger">{state.error}</p>
            <Button variant="secondary" size="md" className="mt-4 w-full" onClick={onRetry}>
              <RotateCcw className="w-4 h-4" strokeWidth={2} />
              重新编排
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
