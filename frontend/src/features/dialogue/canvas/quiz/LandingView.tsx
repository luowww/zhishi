/**
 * 刷题 Landing：大标题 + 开始刷题 + 上次刷题 + 最近刷题。
 *
 * 数据（active sessions / 历史）由 QuizCanvas 拉取并合并成 sessions 传入；
 * 这里只负责卡片化展示和空/加载/错误态。
 */

import type { ReactNode } from "react"
import {
  ArrowRight,
  CheckSquare,
  ChevronRight,
  Clock,
  Loader2,
  Play,
  RotateCcw,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { sessionMeta, sessionTitle } from "@/features/quiz/quizSessionFormat"
import type { DocLite } from "../types"
import type { QuizSessionSummary } from "@/types"

type LandingViewProps = {
  docs: DocLite[]
  docsAreDemo: boolean
  sessions: QuizSessionSummary[]
  lastSession: QuizSessionSummary | null
  loading: boolean
  error: string | null
  loadingSessionId: string | null
  hasDraft: boolean
  headerActions?: ReactNode
  onStart: () => void
  onOpenSession: (sessionId: string) => void
  onRetry: () => void
  onOpenDocs?: () => void
}

export function LandingView({
  docs,
  docsAreDemo,
  sessions,
  lastSession,
  loading,
  error,
  loadingSessionId,
  hasDraft,
  headerActions,
  onStart,
  onOpenSession,
  onRetry,
  onOpenDocs,
}: LandingViewProps) {
  const others = sessions.filter((session) => session.id !== lastSession?.id).slice(0, 6)
  const busy = Boolean(loadingSessionId)

  return (
    <div className="animate-page-in pb-2">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-display text-display-m text-ink-primary">刷题</div>
          <div className="text-caption text-ink-tertiary">接着上次继续，或新开一组</div>
        </div>
        {headerActions ? <div className="flex shrink-0 items-center gap-1">{headerActions}</div> : null}
      </div>

      {/* 开始刷题：这一页最显眼的操作 */}
      <div className="rounded-2xl border border-line-soft bg-paper p-4">
        <Button className="w-full" size="lg" onClick={onStart} disabled={loadingSessionId !== null}>
          <Play className="h-4 w-4" strokeWidth={2} />
          开始刷题
        </Button>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-1 text-small text-ink-tertiary">
          <span className="inline-flex items-center gap-1">
            <CheckSquare className="h-3 w-3" strokeWidth={2} />
            {docs.length} 本资料可选 · {hasDraft ? "沿用上次选择" : "从选资料开始"}
          </span>
          {onOpenDocs ? (
            <button
              type="button"
              onClick={onOpenDocs}
              className="inline-flex items-center gap-0.5 text-sea transition-colors hover:underline"
            >
              去资料
              <ArrowRight className="h-3 w-3" />
            </button>
          ) : null}
        </div>
        {docsAreDemo ? (
          <p className="mt-2 text-small leading-snug text-warning">
            当前是演示资料，只能预览流程；登录后从知识库开始真实刷题。
          </p>
        ) : null}
      </div>

      {error ? (
        <div className="mt-3 rounded-xl border border-danger/25 bg-danger-soft px-3.5 py-2.5">
          <p className="text-caption text-danger">{error}</p>
          <Button variant="secondary" size="sm" className="mt-2" onClick={onRetry}>
            重试
          </Button>
        </div>
      ) : null}

      <section className="mt-4">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-caption font-medium text-ink-secondary">上次刷题</span>
          {lastSession ? (
            <Badge variant={lastSession.status === "completed" ? "success" : "primary"}>
              {lastSession.status === "completed" ? "已完成" : "进行中"}
            </Badge>
          ) : null}
        </div>

        {loading && !lastSession ? (
          <div className="space-y-2">
            <SkeletonCard />
            <SkeletonCard />
          </div>
        ) : lastSession ? (
          <LastSessionCard
            session={lastSession}
            loading={loadingSessionId === lastSession.id}
            disabled={busy}
            onOpen={() => onOpenSession(lastSession.id)}
          />
        ) : (
          <div className="rounded-2xl border border-dashed border-line bg-surface/60 px-4 py-6 text-center">
            <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full bg-paper-2 text-ink-tertiary">
              <RotateCcw className="h-4 w-4" strokeWidth={2} />
            </div>
            <p className="mt-2 text-caption text-ink-secondary">还没有刷题记录</p>
            <p className="mt-0.5 text-small text-ink-tertiary">选好资料开第一组吧。</p>
          </div>
        )}
      </section>

      {others.length > 0 ? (
        <section className="mt-4">
          <div className="mb-1.5 text-caption font-medium text-ink-secondary">最近刷题</div>
          <div className="space-y-2">
            {others.map((session) => {
              const active = session.status !== "completed"
              return (
                <button
                  key={session.id}
                  type="button"
                  disabled={busy}
                  onClick={() => onOpenSession(session.id)}
                  className="flex w-full items-center gap-3 rounded-xl border border-line-soft bg-paper px-3.5 py-2.5 text-left transition-[background-color,border-color,color,opacity] duration-150 hover:border-sea/35 hover:bg-surface-soft disabled:opacity-60"
                >
                  <span
                    className={cn(
                      "flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
                      active ? "bg-sea-subtle text-sea" : "bg-paper-2 text-ink-tertiary",
                    )}
                  >
                    <Clock className="h-3.5 w-3.5" strokeWidth={2} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body text-ink-primary">
                      {sessionTitle(session)}
                    </span>
                    <span className="mt-0.5 block truncate text-small text-ink-tertiary">
                      {sessionMeta(session)}
                    </span>
                  </span>
                  {loadingSessionId === session.id ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sea" />
                  ) : (
                    <span className="flex shrink-0 items-center gap-0.5 text-small text-sea">
                      {active ? "继续" : "查看"}
                      <ChevronRight className="h-3.5 w-3.5" />
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        </section>
      ) : null}
    </div>
  )
}

function LastSessionCard({
  session,
  loading,
  disabled,
  onOpen,
}: {
  session: QuizSessionSummary
  loading: boolean
  disabled: boolean
  onOpen: () => void
}) {
  const completed = session.status === "completed"
  const total = session.total_questions || 0
  const answered = session.answered_count || 0
  const percent = total > 0 ? Math.min(100, Math.round((answered / total) * 100)) : 0

  return (
    <div
      className={cn(
        "rounded-2xl border px-4 py-3.5 transition-colors",
        completed ? "border-line-soft bg-paper" : "border-sea/30 bg-sea-subtle/50",
      )}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-body font-medium text-ink-primary">{sessionTitle(session)}</div>
          <div className="mt-0.5 text-small text-ink-tertiary">{sessionMeta(session)}</div>
        </div>
        <Button
          size="sm"
          variant={completed ? "secondary" : "primary"}
          onClick={onOpen}
          disabled={disabled}
        >
          {loading ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : completed ? (
            <RotateCcw className="h-3.5 w-3.5" />
          ) : (
            <Play className="h-3.5 w-3.5" />
          )}
          {completed ? "查看结果" : "继续"}
        </Button>
      </div>
      <div className="mt-2.5 flex items-center gap-2">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-line-light">
          <div
            className={cn("h-full rounded-full transition-[width] duration-300", completed ? "bg-success/70" : "bg-sea")}
            style={{ width: `${completed ? 100 : percent}%` }}
          />
        </div>
        <span className="shrink-0 text-small text-ink-tertiary">
          {answered} / {total} 题
        </span>
      </div>
    </div>
  )
}

function SkeletonCard() {
  return (
    <div className="animate-pulse rounded-2xl border border-line-soft bg-paper p-4">
      <div className="h-4 w-2/3 rounded bg-paper-deep" />
      <div className="mt-2 h-3 w-1/2 rounded bg-paper-2" />
      <div className="mt-3 h-1.5 w-full rounded-full bg-paper-2" />
    </div>
  )
}
