import type { CSSProperties } from "react"
import { useEffect, useState } from "react"
import { ArrowRight, CheckCircle2, Loader2, RotateCcw, Sparkles, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export type OrchestrateState =
  | { phase: "generating"; planId: string; chapterTitle: string; hint?: string }
  | {
      phase: "ready"
      planId: string
      chapterTitle: string
      levelCount: number
      minQuestions: number
      maxQuestions: number
      totalQuestions: number
      /** 每关预览：标题 + 题数（让用户进去之前就知道切成什么样） */
      levels: Array<{ title: string; questions: number }>
    }
  | { phase: "failed"; planId: string | null; chapterTitle: string; error: string }

/** 卡片最窄宽度：比这更窄内容就挤了 */
const MIN_CARD_WIDTH = 260
/** 量不到封面栏宽度（窄屏封面栏是隐藏的）时的兜底 */
const FALLBACK_CARD_WIDTH = 320

/**
 * 编排卡片：点「学这一章」后出现在最右侧。
 *
 * - 宽度 = 左边封面栏的宽度：卡片从右缘撑开多少，封面栏就收起多少，
 *   目录的宽度全程不变 —— 看上去是整块往左平移，而不是被拉伸
 * - generating：顶沿一道细光 + 骨架屏微光，提示「正在为你编排内容」
 * - ready：本次几关、每关多少题，下面给「点击进入学习」
 * - failed：原因 + 重试
 */
export function OrchestrateCard({
  state,
  width,
  closing = false,
  onEnter,
  onRetry,
  onClose,
}: {
  state: OrchestrateState
  /** 封面栏宽度 px（卡片按它撑开） */
  width: number
  /** 收起中：卡片缩回 0 宽，封面栏同时展开 */
  closing?: boolean
  onEnter: (planId: string) => void
  onRetry: () => void
  onClose: () => void
}) {
  const generating = state.phase === "generating"
  // 编排秒表：一次 LLM 调用输出全部关卡，内容多时要几分钟。
  // 不给反馈的话用户会以为卡死（之前就有人以为挂了）。
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!generating) {
      setElapsed(0)
      return
    }
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [generating])
  const cardWidth = Math.max(MIN_CARD_WIDTH, Math.round(width || 0) || FALLBACK_CARD_WIDTH)

  const outerStyle = {
    // 内联宽度是「动画被关掉（prefers-reduced-motion）」时的兜底值
    width: closing ? 0 : cardWidth,
    "--orch-card-w": `${cardWidth}px`,
  } as CSSProperties

  return (
    <div
      aria-label="章节编排"
      className={cn(
        "relative h-full shrink-0 overflow-hidden border-l border-line-light bg-paper",
        closing ? "orch-card-out" : "orch-card-in",
      )}
      style={outerStyle}
    >
      {/* 编排中：顶沿一道细光，从左滑到右（不确定进度，不假装百分比） */}
      {generating && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[2px] overflow-hidden bg-line-light"
        >
          <span className="animate-bar-runner block h-full w-2/5 bg-gradient-to-r from-transparent via-sea to-transparent" />
        </span>
      )}

      {/* 内层按最终宽度排版：撑开过程中内容不重排，只是被裁切出来 */}
      <div className="orch-body-in flex h-full flex-col" style={{ width: cardWidth }}>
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
            {/* 编排是一次 LLM 调用输出全部关卡（内容多时要几分钟），
                给个秒表让用户知道在动，而不是卡死 */}
            {generating ? (
              <span className="ml-1 tabular-nums text-ink-disabled">
                {elapsed}s
              </span>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="-mr-1 -mt-1 rounded-[4px] p-1 text-ink-tertiary transition-colors hover:bg-paper-2/60 hover:text-ink-primary"
          >
            <X className="h-4 w-4" strokeWidth={2} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-4 pb-4 pt-3">
          <p className="text-body font-medium leading-6 text-ink-primary">{state.chapterTitle}</p>

          {generating && (
            <div className="mt-3">
              <p className="text-caption leading-6 text-ink-tertiary">
                {state.hint || "把知识点和题目排成关卡，通常十几秒"}
              </p>
              {/* 关卡骨架：一道光慢慢扫过，像在纸上逐行写下来 */}
              <div className="mt-3 space-y-2">
                {[92, 78, 86, 70, 60].map((w, i) => (
                  <div key={i} className="flex items-center gap-2.5">
                    <span
                      className="skeleton-glow h-6 w-6 shrink-0 rounded-[4px]"
                      style={{ animationDelay: `${i * 140}ms` }}
                    />
                    <span
                      className="skeleton-glow h-2.5 rounded-full"
                      style={{ width: `${w}%`, animationDelay: `${i * 140}ms` }}
                    />
                  </div>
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

              {/* 每关一条：进去之前就能看到这一章被切成了什么 */}
              {state.levels.length > 0 && (
                <ul className="mt-3 space-y-1">
                  {state.levels.map((lv, i) => (
                    <li
                      key={`${i}-${lv.title}`}
                      className="flex items-baseline gap-2 text-caption leading-6"
                    >
                      <span className="w-4 shrink-0 text-right tabular-nums text-ink-tertiary">
                        {i + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-ink-soft">{lv.title}</span>
                      <span className="shrink-0 tabular-nums text-ink-tertiary">
                        {lv.questions} 题
                      </span>
                    </li>
                  ))}
                </ul>
              )}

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
    </div>
  )
}
