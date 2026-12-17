/**
 * 刷题 Run 视图：即时判题 / 统一结算两种模式共用。
 *
 * 判题、会话推进、限时这些「有状态」逻辑都收在这里；QuizCanvas 只负责
 * 创建会话、恢复会话、展示结果页。退出时会话保留（进度由后端记录）。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  Flag,
  HelpCircle,
  Loader2,
  Send,
  Sparkles,
  Timer,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { getApiBase, quizApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import { QuizQuestionInput } from "@/features/quiz/QuizQuestionInput"
import { QuizAnswerFeedback } from "@/features/quiz/QuizAnswerFeedback"
import {
  buildUserAnswerPayload,
  canSubmitAnswer,
  getBlankCount,
} from "@/features/quiz/quizQuestionUtils"
import type { QuizAnswerResult, QuizResults, QuizSession, QuizSessionQuestion } from "@/types"
import { formatSeconds } from "./quizCanvasModel"

type ToastKind = "info" | "success" | "error"

type RunViewProps = {
  session: QuizSession
  initialIndex: number
  timeLimitSec: number
  noAgent: boolean
  onExit: () => void
  onFinished: (results: QuizResults, session: QuizSession) => void
  onToast: (message: string, kind?: ToastKind) => void
  onAskTina: (text: string) => void
  headerActions?: ReactNode
}

const KNOWN_INPUT_TYPES = new Set([
  "single_choice",
  "fill_blank",
  "short_answer",
  "application",
  "custom",
])

export function RunView({
  session: initialSession,
  initialIndex,
  timeLimitSec,
  noAgent,
  onExit,
  onFinished,
  onToast,
  onAskTina,
  headerActions,
}: RunViewProps) {
  const [session, setSession] = useState<QuizSession>(initialSession)
  const questions = session.questions || []
  const total = questions.length || session.total_questions || 0
  const [index, setIndex] = useState(() =>
    Math.max(0, Math.min(initialIndex, Math.max(0, total - 1))),
  )
  const currentQuestion = questions[index]
  const qtype = currentQuestion?.question_type || "single_choice"
  const mode = session.mode === "deferred" ? "deferred" : "instant"
  const isLast = total > 0 && index >= total - 1

  const [selectedOption, setSelectedOption] = useState<string | null>(null)
  const [multiSelected, setMultiSelected] = useState<string[]>([])
  const [textAnswer, setTextAnswer] = useState("")
  const [blankAnswers, setBlankAnswers] = useState<string[]>([])
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [finishing, setFinishing] = useState(false)
  const [lastResult, setLastResult] = useState<QuizAnswerResult | null>(null)
  const [deferredSaved, setDeferredSaved] = useState<QuizAnswerResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [questionStartedAt, setQuestionStartedAt] = useState(() => Date.now())
  const [secondsLeft, setSecondsLeft] = useState(timeLimitSec)
  const [timedOut, setTimedOut] = useState(false)
  const [confirmEnd, setConfirmEnd] = useState(false)
  const finishedRef = useRef(false)

  const answeredCount = session.answered_count || 0
  const remainingCount = Math.max(0, total - answeredCount)
  const answeredThisQuestion = Boolean(lastResult || deferredSaved)
  const inputLock = lastResult ?? deferredSaved

  const canSubmit = useMemo(() => {
    if (!currentQuestion) return false
    if (qtype === "multiple_choice") return multiSelected.length > 0
    return canSubmitAnswer(qtype, selectedOption, textAnswer, blankAnswers, customAnswers)
  }, [currentQuestion, qtype, multiSelected, selectedOption, textAnswer, blankAnswers, customAnswers])

  // 每换一题：清空作答状态 + 重置限时
  useEffect(() => {
    setSelectedOption(null)
    setMultiSelected([])
    setTextAnswer("")
    setBlankAnswers(
      currentQuestion && currentQuestion.question_type === "fill_blank"
        ? Array.from({ length: getBlankCount(currentQuestion) }, () => "")
        : [],
    )
    setCustomAnswers({})
    setLastResult(null)
    setDeferredSaved(null)
    setError(null)
    setTimedOut(false)
    setConfirmEnd(false)
    setQuestionStartedAt(Date.now())
    setSecondsLeft(timeLimitSec)
  }, [currentQuestion, timeLimitSec])

  const buildAnswer = useCallback((): string => {
    if (qtype === "multiple_choice") {
      return multiSelected.slice().sort((a, b) => a.localeCompare(b)).join("")
    }
    return buildUserAnswerPayload(
      qtype,
      selectedOption,
      textAnswer,
      blankAnswers,
      customAnswers,
    )
  }, [qtype, multiSelected, selectedOption, textAnswer, blankAnswers, customAnswers])

  const submitCurrent = useCallback(
    async (opts?: { auto?: boolean; unknown?: boolean }) => {
      if (!currentQuestion || submitting || finishing) return
      if (!opts?.unknown && !canSubmit) return
      setSubmitting(true)
      setError(null)
      const deferred = mode === "deferred" && !opts?.unknown
      try {
        const result = (await quizApi.submitAnswer(session.id, {
          question_id: currentQuestion.question_id,
          user_answer: opts?.unknown ? undefined : buildAnswer(),
          status: opts?.unknown ? "unknown" : undefined,
          time_spent_seconds: Math.max(
            0,
            Math.round((Date.now() - questionStartedAt) / 1000),
          ),
          defer_grade: deferred || undefined,
        })) as QuizAnswerResult
        setSession((prev) => ({
          ...prev,
          answered_count: result.answered_count,
          status: result.session_status,
        }))
        if (deferred) {
          setDeferredSaved(result)
          if (opts?.auto) onToast("时间到，答案已记录", "success")
          return
        }
        setLastResult(result)
        if (opts?.auto) {
          onToast(
            result.status === "correct" ? "时间到，已自动提交：答对" : "时间到，已自动提交",
            result.status === "correct" ? "success" : "info",
          )
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "提交失败，请重试"
        setError(message)
        onToast(message, "error")
      } finally {
        setSubmitting(false)
      }
    },
    [
      currentQuestion,
      submitting,
      finishing,
      canSubmit,
      mode,
      session.id,
      questionStartedAt,
      buildAnswer,
      onToast,
    ],
  )

  // 每题限时：到点尝试自动交卷；没作答时只提示，不偷偷跳过
  useEffect(() => {
    if (
      !currentQuestion ||
      !timeLimitSec ||
      lastResult ||
      deferredSaved ||
      submitting ||
      finishing ||
      timedOut
    ) {
      return
    }
    const tick = () => {
      const left = timeLimitSec - Math.floor((Date.now() - questionStartedAt) / 1000)
      setSecondsLeft(Math.max(0, left))
      if (left <= 0) {
        setTimedOut(true)
        if (canSubmit) {
          onToast("时间到，正在自动提交…", "info")
          void submitCurrent({ auto: true })
        } else {
          onToast("时间到，这道题还没作答；可以继续写完再交", "info")
        }
      }
    }
    // 不立刻 tick：换题那一帧 questionStartedAt 还是上一题的，立即算会误判超时。
    // 等 reset effect 写入新的开始时间后，本 effect 会重建 interval。
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
  }, [
    currentQuestion,
    timeLimitSec,
    lastResult,
    deferredSaved,
    submitting,
    finishing,
    timedOut,
    questionStartedAt,
    canSubmit,
    submitCurrent,
    onToast,
  ])

  const finishRun = useCallback(
    async (opts?: { complete?: boolean }) => {
      if (finishing || finishedRef.current) return
      setFinishing(true)
      setError(null)
      try {
        if (opts?.complete) {
          try {
            await quizApi.completeSession(session.id)
          } catch {
            /* 交卷失败也让结果接口试一次 */
          }
        }
        if (mode === "deferred") {
          try {
            await quizApi.gradeAll(session.id)
          } catch {
            onToast("统一结算没成功，结果里可能有没判的题", "error")
          }
        }
        const results = (await quizApi.getResults(session.id)) as QuizResults
        finishedRef.current = true
        onFinished(results, session)
      } catch (err) {
        const message = err instanceof Error ? err.message : "结果加载失败，请重试"
        setError(message)
        onToast(message, "error")
      } finally {
        setFinishing(false)
      }
    },
    [finishing, session, mode, onFinished, onToast],
  )

  const goNext = useCallback(() => {
    if (!currentQuestion || finishing) return
    if (isLast) {
      void finishRun()
      return
    }
    const next = index + 1
    setIndex(next)
    void quizApi.setProgress(session.id, next).catch(() => {
      /* 游标同步失败不影响答题 */
    })
  }, [currentQuestion, finishing, isLast, finishRun, index, session.id])

  const toggleMulti = (key: string) => {
    setMultiSelected((prev) =>
      prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key],
    )
  }

  if (!currentQuestion) {
    return (
      <div className="animate-page-in py-8 text-center">
        <div className="text-card-title text-ink-primary">这场会话没有可作答的题目</div>
        <p className="mt-1 text-caption text-ink-tertiary">可能题目被删除了，回刷题页换一组。</p>
        <Button variant="secondary" size="sm" className="mt-4" onClick={onExit}>
          <ArrowLeft className="h-4 w-4" />
          返回刷题
        </Button>
      </div>
    )
  }

  const remaining = currentQuestion.material
    ? `材料题 · 第 ${currentQuestion.sub_index ?? 1} 小问`
    : null

  return (
    <div className="animate-page-in pb-2">
      {/* 顶部：退出 / 会话信息 / 进度 / 结束 */}
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={onExit}
          disabled={submitting || finishing}
          title="退出（进度会保留）"
          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary disabled:opacity-40"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-body font-medium text-ink-primary">
            {session.title || "刷题"}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Badge variant="primary" size="sm">
              第 {index + 1} / {total} 题
            </Badge>
            <Badge variant="neutral" size="sm">
              {mode === "deferred" ? "统一结算" : "即时判题"}
            </Badge>
            <span className="text-small text-ink-tertiary">已答 {answeredCount}</span>
            {timeLimitSec > 0 ? (
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-small",
                  timedOut || secondsLeft <= 10
                    ? "border-danger/30 bg-danger-soft text-danger"
                    : "border-line-light bg-paper-2 text-ink-secondary",
                )}
              >
                <Clock className="h-3 w-3" strokeWidth={2} />
                {timedOut ? "时间到" : formatSeconds(secondsLeft)}
              </span>
            ) : null}
            {remaining ? <span className="text-small text-ink-tertiary">{remaining}</span> : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {headerActions}
          <button
            type="button"
            onClick={() => setConfirmEnd(true)}
            disabled={submitting || finishing}
            title="提前结束这一组"
            className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary disabled:opacity-40"
          >
            <Flag className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-line-light">
        <div
          className="h-full rounded-full bg-sea transition-[width] duration-300"
          style={{ width: `${total > 0 ? ((index + 1) / total) * 100 : 0}%` }}
        />
      </div>

      {confirmEnd ? (
        <div className="mt-3 rounded-xl border border-warning/30 bg-warning-soft px-3.5 py-2.5">
          <p className="text-caption text-ink-secondary">
            还有 {remainingCount} 题没答，现在结束会直接交卷看结果。
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => setConfirmEnd(false)}>
              继续答题
            </Button>
            <Button size="sm" onClick={() => void finishRun({ complete: true })} disabled={finishing}>
              {finishing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Flag className="h-4 w-4" />}
              交卷看结果
            </Button>
          </div>
        </div>
      ) : null}

      {/* 材料题：材料正文放在题目上方（可折叠） */}
      {currentQuestion.material?.content ? (
        <details
          open
          className="mt-3 rounded-xl border border-line-soft bg-surface-soft/70 px-3.5 py-2.5"
        >
          <summary className="cursor-pointer text-caption font-medium text-ink-secondary">
            材料 · {currentQuestion.material.title || "阅读材料"}
          </summary>
          <div className="mt-2 max-h-64 overflow-y-auto scroll-thin border-t border-line-soft pt-2 text-caption leading-relaxed text-ink-secondary">
            <MarkdownWithMath>{currentQuestion.material.content}</MarkdownWithMath>
          </div>
        </details>
      ) : null}

      {/* 题目 + 作答区 */}
      <div className="mt-3 rounded-2xl border border-line-soft bg-paper p-4">
        {qtype === "multiple_choice" ? (
          <MultipleChoiceInput
            question={currentQuestion}
            selected={multiSelected}
            disabled={Boolean(inputLock) || submitting}
            documentId={session.document_id}
            onToggle={toggleMulti}
          />
        ) : KNOWN_INPUT_TYPES.has(qtype) ? (
          <QuizQuestionInput
            question={currentQuestion}
            selectedOption={selectedOption}
            textAnswer={textAnswer}
            blankAnswers={blankAnswers}
            customAnswers={customAnswers}
            lastResult={inputLock}
            submitting={submitting}
            onSelectOption={setSelectedOption}
            onTextAnswerChange={setTextAnswer}
            onBlankAnswersChange={setBlankAnswers}
            onCustomAnswersChange={setCustomAnswers}
            documentId={session.document_id}
          />
        ) : (
          <FallbackTextInput
            question={currentQuestion}
            textAnswer={textAnswer}
            disabled={Boolean(inputLock) || submitting}
            documentId={session.document_id}
            onChange={setTextAnswer}
          />
        )}

        {timedOut && !answeredThisQuestion ? (
          <div className="mb-3 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2 text-caption text-ink-secondary">
            时间到。写好答案后仍然可以提交，或点「标记不会」跳到下一题。
          </div>
        ) : null}

        {error ? (
          <div className="mb-3 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-caption text-danger">
            {error}
          </div>
        ) : null}

        {lastResult ? (
          <div className="mt-3 rounded-xl border border-line-soft bg-surface-soft/60 p-3">
            <QuizAnswerFeedback
              question={currentQuestion}
              lastResult={lastResult}
              documentId={session.document_id}
            />
            {!noAgent && lastResult.status !== "correct" ? (
              <Button
                variant="secondary"
                size="sm"
                className="mt-2"
                onClick={() =>
                  onAskTina(
                    `这道题我${lastResult.status === "unknown" ? "不会" : "答错了"}，帮我讲讲思路：${currentQuestion.stem.slice(0, 120)}`,
                  )
                }
              >
                <Sparkles className="h-3.5 w-3.5" />
                让 Tina 讲讲
              </Button>
            ) : null}
          </div>
        ) : null}

        {deferredSaved ? (
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-sea/25 bg-sea-subtle/60 px-3 py-2.5 text-caption text-sea">
            <CheckCircle2 className="h-4 w-4 shrink-0" strokeWidth={2} />
            答案已记录，最后统一结算时判分。不会提前泄题。
          </div>
        ) : null}
      </div>

      {/* 底部操作栏 */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {answeredThisQuestion ? (
          <Button size="md" onClick={goNext} disabled={finishing}>
            {finishing ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : isLast ? (
              <CheckCircle2 className="h-4 w-4" strokeWidth={2} />
            ) : (
              <Send className="h-4 w-4" strokeWidth={2} />
            )}
            {isLast ? (mode === "deferred" ? "统一结算看结果" : "查看结果") : "下一题"}
          </Button>
        ) : (
          <>
            <Button size="md" onClick={() => void submitCurrent()} disabled={!canSubmit || submitting}>
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" strokeWidth={2} />
              )}
              {submitting ? "提交中…" : "提交答案"}
            </Button>
            <Button
              variant="secondary"
              size="md"
              onClick={() => void submitCurrent({ unknown: true })}
              disabled={submitting}
            >
              <HelpCircle className="h-4 w-4" strokeWidth={2} />
              标记不会
            </Button>
          </>
        )}
        <span className="ml-auto inline-flex items-center gap-1 text-small text-ink-tertiary">
          <Timer className="h-3 w-3" strokeWidth={2} />
          {timeLimitSec > 0 ? `本题限时 ${formatSeconds(timeLimitSec)}` : "不限时"}
        </span>
      </div>

      <p className="mt-2 text-small leading-relaxed text-ink-tertiary">
        {mode === "deferred"
          ? `统一结算：先把答案记下来，全部答完后一次性判分（已答 ${answeredCount} / ${total}）。`
          : "即时作答：提交后立刻判对错，答错会显示正确答案和解析。"}
      </p>
    </div>
  )
}

function MultipleChoiceInput({
  question,
  selected,
  disabled,
  documentId,
  onToggle,
}: {
  question: QuizSessionQuestion
  selected: string[]
  disabled: boolean
  documentId?: string | null
  onToggle: (key: string) => void
}) {
  const imageBase = documentId
    ? `${getApiBase().replace(/\/$/, "")}/api/v1/kb/documents/${encodeURIComponent(documentId)}/images`
    : undefined
  return (
    <div>
      <MarkdownWithMath
        className="mb-4 text-card-title font-semibold leading-relaxed"
        imageBaseUrl={imageBase}
      >
        {question.stem}
      </MarkdownWithMath>
      <div className="mb-3 space-y-2.5">
        {(question.options || []).map((option) => {
          const active = selected.includes(option.key)
          return (
            <button
              key={option.key}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => onToggle(option.key)}
              className={cn(
                "flex w-full items-start gap-2 rounded-lg border px-4 py-3 text-left text-body transition-colors",
                active
                  ? "border-primary bg-primary-soft text-ink-primary"
                  : "border-line-soft hover:border-primary/30 hover:bg-surface-soft",
              )}
            >
              <span
                className={cn(
                  "mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] border text-small",
                  active ? "border-sea bg-sea text-paper" : "border-line",
                )}
              >
                {active ? <CheckCircle2 className="h-3 w-3" strokeWidth={3} /> : null}
              </span>
              <span className="min-w-0 flex-1">
                <span className="mr-1.5 font-medium">{option.key}.</span>
                <MarkdownWithMath
                  proseClass="prose prose-sm max-w-none inline prose-p:inline prose-p:my-0 prose-p:text-inherit"
                  className="inline"
                  imageBaseUrl={imageBase}
                >
                  {option.text}
                </MarkdownWithMath>
              </span>
            </button>
          )
        })}
      </div>
      <p className="text-small text-ink-tertiary">多选题：选出所有正确项后提交。</p>
    </div>
  )
}

function FallbackTextInput({
  question,
  textAnswer,
  disabled,
  documentId,
  onChange,
}: {
  question: QuizSessionQuestion
  textAnswer: string
  disabled: boolean
  documentId?: string | null
  onChange: (value: string) => void
}) {
  const imageBase = documentId
    ? `${getApiBase().replace(/\/$/, "")}/api/v1/kb/documents/${encodeURIComponent(documentId)}/images`
    : undefined
  return (
    <div>
      <MarkdownWithMath
        className="mb-4 text-card-title font-semibold leading-relaxed"
        imageBaseUrl={imageBase}
      >
        {question.stem}
      </MarkdownWithMath>
      <textarea
        value={textAnswer}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        rows={5}
        placeholder="请输入你的答案…"
        className="w-full rounded-lg border border-line-soft bg-surface px-4 py-3 text-body focus:outline-none focus:ring-2 focus:ring-primary/30"
      />
    </div>
  )
}
