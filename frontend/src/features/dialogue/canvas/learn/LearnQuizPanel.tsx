/**
 * 关卡过关测试（内嵌在学习画布的大纲卡片里）。
 *
 * 交互约定：从本章题库抽 3 题 → 逐题选择/作答 → 立即判题 → 全部答对才回调 onPassed；
 * 答错不锁死，可以「再测一次」换一组题重来。判题走真实接口：
 *   POST /quiz/sessions（document_id + chapter_ids + count）
 *   POST /quiz/sessions/{id}/answers
 *
 * 题目渲染复用 `QuizQuestionInput`（题干/选项/填空/简答都覆盖），
 * 文本一律走 MarkdownWithMath，公式才显示得出来。
 */

import { useCallback, useEffect, useRef, useState, type ReactElement } from "react"
import {
  CheckCircle2,
  ChevronRight,
  HelpCircle,
  Loader2,
  MessageCircle,
  RotateCcw,
  X,
  XCircle,
} from "lucide-react"

import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { Button } from "@/components/ui/button"
import { QuizQuestionInput } from "@/features/quiz/QuizQuestionInput"
import {
  buildUserAnswerPayload,
  canSubmitAnswer,
  formatCorrectAnswerDisplay,
  getBlankCount,
} from "@/features/quiz/quizQuestionUtils"
import { quizApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { QuizAnswerResult, QuizSessionQuestion } from "@/types"

import {
  allAnswersCorrect,
  errorText,
  pickAnswerableQuestions,
  type LearnChapter,
  type LearnLevel,
} from "./logic"

type RunningState = {
  phase: "running"
  sessionId: string
  questions: QuizSessionQuestion[]
  qIndex: number
  selectedOption: string | null
  textAnswer: string
  blankAnswers: string[]
  customAnswers: Record<string, string>
  result: QuizAnswerResult | null
  /** 每题提交后的判题状态（"correct" / "wrong" / ...） */
  statuses: string[]
  submitting: boolean
  error: string
}

type QuizState =
  | { phase: "loading" }
  | { phase: "error"; error: string }
  | RunningState
  | { phase: "done"; passed: boolean; total: number; correct: number }

export type LearnQuizPanelProps = {
  documentId: string
  chapter: LearnChapter
  level: LearnLevel
  /** 全部答对时回调（父组件负责标完成 + 写 localStorage） */
  onPassed: () => void
  onClose: () => void
  onToast: (message: string, kind?: "info" | "success" | "error") => void
  onAskTina?: (text: string) => void
}

function emptyAnswerFor(question: QuizSessionQuestion): Pick<
  RunningState,
  "selectedOption" | "textAnswer" | "blankAnswers" | "customAnswers" | "result"
> {
  return {
    selectedOption: null,
    textAnswer: "",
    blankAnswers: Array.from({ length: getBlankCount(question) }, () => ""),
    customAnswers: {},
    result: null,
  }
}

function statusIcon(status: string) {
  if (status === "correct") return <CheckCircle2 className="h-4 w-4" />
  if (status === "partial") return <HelpCircle className="h-4 w-4" />
  return <XCircle className="h-4 w-4" />
}

export function LearnQuizPanel({
  documentId,
  chapter,
  level,
  onPassed,
  onClose,
  onToast,
  onAskTina,
}: LearnQuizPanelProps): ReactElement {
  const [state, setState] = useState<QuizState>({ phase: "loading" })
  const runRef = useRef(0)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  /**
   * 会话标题只取决于「开测那一刻」的章节/关卡名。
   * 用 ref 锁住，避免计划生成完成把大纲关卡换成正式版时（title 变了）
   * 触发 create 重建、把用户做到一半的测试重置掉。
   */
  const metaRef = useRef({ chapterTitle: chapter.title, levelTitle: level.title })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      runRef.current += 1
    }
  }, [])

  const create = useCallback(async () => {
    const run = ++runRef.current
    setState({ phase: "loading" })
    try {
      const res = (await quizApi.createSession({
        document_id: documentId,
        chapter_ids: chapter.hasRealId ? [chapter.id] : undefined,
        count: 3,
        title: `${metaRef.current.chapterTitle} · ${metaRef.current.levelTitle} · 过关测试`,
      })) as { id?: string; questions?: QuizSessionQuestion[] } | null
      if (run !== runRef.current || !mountedRef.current) return
      const questions = pickAnswerableQuestions(res?.questions)
      if (!res?.id || questions.length === 0) {
        throw new Error("这一章暂时没有可以内嵌作答的题目")
      }
      setState({
        phase: "running",
        sessionId: String(res.id),
        questions,
        qIndex: 0,
        ...emptyAnswerFor(questions[0]),
        statuses: [],
        submitting: false,
        error: "",
      })
    } catch (error) {
      if (run !== runRef.current || !mountedRef.current) return
      setState({ phase: "error", error: errorText(error) })
    }
    // chapter.id / hasRealId / documentId 变了才需要重新抽题；标题变化不重建
  }, [chapter.hasRealId, chapter.id, documentId])

  useEffect(() => {
    void create()
    return () => {
      runRef.current += 1
    }
  }, [create])

  const question = state.phase === "running" ? state.questions[state.qIndex] ?? null : null

  const submit = useCallback(async () => {
    if (state.phase !== "running" || !question || state.result || busyRef.current) return
    const qtype = question.question_type || "single_choice"
    const payload = buildUserAnswerPayload(
      qtype,
      state.selectedOption,
      state.textAnswer,
      state.blankAnswers,
      state.customAnswers,
    )
    if (!canSubmitAnswer(qtype, state.selectedOption, state.textAnswer, state.blankAnswers, state.customAnswers)) {
      onToast("先作答再提交", "info")
      return
    }
    busyRef.current = true
    setState({ ...state, submitting: true, error: "" })
    try {
      const res = (await quizApi.submitAnswer(state.sessionId, {
        question_id: question.question_id,
        user_answer: payload,
      })) as QuizAnswerResult
      if (!mountedRef.current) return
      setState((prev) =>
        prev.phase === "running"
          ? {
              ...prev,
              submitting: false,
              result: res,
              statuses: [...prev.statuses, String(res.status)],
            }
          : prev,
      )
      if (res.status !== "correct") onToast("这题没答对，看看参考再继续", "info")
    } catch (error) {
      if (!mountedRef.current) return
      setState((prev) =>
        prev.phase === "running"
          ? { ...prev, submitting: false, error: errorText(error) }
          : prev,
      )
    } finally {
      busyRef.current = false
    }
  }, [onToast, question, state])

  const next = useCallback(() => {
    if (state.phase !== "running" || !state.result) return
    const isLast = state.qIndex + 1 >= state.questions.length
    if (!isLast) {
      const nextQuestion = state.questions[state.qIndex + 1]
      setState({
        ...state,
        ...emptyAnswerFor(nextQuestion),
        qIndex: state.qIndex + 1,
        error: "",
      })
      return
    }
    const correct = state.statuses.filter((status) => status === "correct").length
    const passed = allAnswersCorrect(state.statuses, state.questions.length)
    setState({ phase: "done", passed, total: state.questions.length, correct })
    if (passed) onPassed()
  }, [onPassed, state])

  const startOver = useCallback(() => {
    busyRef.current = false
    void create()
  }, [create])

  const header = (
    <div className="mb-3 flex items-start justify-between gap-2">
      <div className="min-w-0">
        <div className="text-small font-medium text-ink">过关测试 · 第 {level.index + 1} 关</div>
        <div className="text-caption text-ink-tertiary">
          从本章题库抽 3 题，全部答对才算通过；答错可以重测
        </div>
      </div>
      <Button variant="ghost" size="icon-sm" onClick={onClose} title="收起测试" aria-label="收起测试">
        <X className="h-4 w-4" />
      </Button>
    </div>
  )

  if (state.phase === "loading") {
    return (
      <div className="rounded-lg border border-sea/30 bg-surface p-3">
        {header}
        <div className="flex items-center gap-2 py-3 text-caption text-ink-tertiary">
          <Loader2 className="h-4 w-4 animate-spin" />
          正在从本章题库抽题…
        </div>
      </div>
    )
  }

  if (state.phase === "error") {
    return (
      <div className="rounded-lg border border-sea/30 bg-surface p-3">
        {header}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-danger/25 bg-danger-soft px-3 py-2">
          <p className="min-w-0 break-words text-caption text-danger">{state.error}</p>
          <Button variant="secondary" size="sm" onClick={startOver}>
            <RotateCcw className="h-3.5 w-3.5" />
            重试
          </Button>
        </div>
        {onAskTina && (
          <p className="mt-2 text-caption text-ink-tertiary">
            题库里还没有这一章的题？可以先让 Tina 讲，再回资料页出题。
          </p>
        )}
      </div>
    )
  }

  if (state.phase === "done") {
    return (
      <div className="rounded-lg border border-sea/30 bg-surface p-3">
        {header}
        {state.passed ? (
          <div className="rounded-md border border-success/25 bg-success-soft px-3 py-3">
            <div className="flex items-center gap-2 text-small font-medium text-success">
              <CheckCircle2 className="h-4 w-4" />
              全部答对，本关通过
            </div>
            <p className="mt-1 text-caption text-ink-soft">进度已记到本机，下次进来还在。</p>
            <Button variant="secondary" size="sm" className="mt-2" onClick={onClose}>
              收下，回大纲
            </Button>
          </div>
        ) : (
          <div className="rounded-md border border-warning/25 bg-warning-soft px-3 py-3">
            <div className="flex items-center gap-2 text-small font-medium text-warning">
              <XCircle className="h-4 w-4" />
              答对 {state.correct}/{state.total}，还没通过
            </div>
            <p className="mt-1 text-caption text-ink-soft">
              全部答对才算过关；可以换一组题再测一次。
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant="primary" size="sm" onClick={startOver}>
                <RotateCcw className="h-3.5 w-3.5" />
                再测一次
              </Button>
              <Button variant="secondary" size="sm" onClick={onClose}>
                先回大纲
              </Button>
            </div>
          </div>
        )}
      </div>
    )
  }

  if (!question) {
    return (
      <div className="rounded-lg border border-sea/30 bg-surface p-3">
        {header}
        <p className="text-caption text-ink-tertiary">这组题已经做完了。</p>
      </div>
    )
  }

  const qtype = question.question_type || "single_choice"
  const answered = Boolean(state.result)
  const correct = state.result?.status === "correct"
  const correctDisplay = state.result
    ? formatCorrectAnswerDisplay(state.result.correct_answer, qtype)
    : ""
  const canSubmit =
    !answered &&
    canSubmitAnswer(
      qtype,
      state.selectedOption,
      state.textAnswer,
      state.blankAnswers,
      state.customAnswers,
    )
  const isLast = state.qIndex + 1 >= state.questions.length

  return (
    <div className="rounded-lg border border-sea/30 bg-surface p-3">
      {header}

      <div className="mb-3 flex items-center gap-2 text-caption text-ink-tertiary">
        <span>
          第 {state.qIndex + 1}/{state.questions.length} 题
        </span>
        <span className="text-ink-disabled">·</span>
        <span>已答对 {state.statuses.filter((status) => status === "correct").length} 题</span>
      </div>

      <QuizQuestionInput
        question={question}
        selectedOption={state.selectedOption}
        textAnswer={state.textAnswer}
        blankAnswers={state.blankAnswers}
        customAnswers={state.customAnswers}
        lastResult={state.result}
        submitting={state.submitting}
        documentId={documentId}
        onSelectOption={(key) => setState((prev) => (prev.phase === "running" ? { ...prev, selectedOption: key } : prev))}
        onTextAnswerChange={(value) => setState((prev) => (prev.phase === "running" ? { ...prev, textAnswer: value } : prev))}
        onBlankAnswersChange={(values) => setState((prev) => (prev.phase === "running" ? { ...prev, blankAnswers: values } : prev))}
        onCustomAnswersChange={(values) => setState((prev) => (prev.phase === "running" ? { ...prev, customAnswers: values } : prev))}
      />

      {answered && state.result && (
        <div className="space-y-2">
          <div
            className={cn(
              "flex items-center gap-1.5 text-small font-medium",
              correct ? "text-success" : "text-warning",
            )}
          >
            {statusIcon(state.result.status)}
            {correct
              ? "答对了"
              : state.result.status === "partial"
                ? "部分正确，本关要求全部答对"
                : "答错了"}
          </div>

          {!correct && correctDisplay && (
            <div className="rounded-md border border-line-soft bg-paper px-3 py-2">
              <div className="mb-1 text-caption font-medium text-ink-tertiary">参考答案</div>
              <MarkdownWithMath className="text-small leading-6 text-ink-primary">
                {correctDisplay}
              </MarkdownWithMath>
            </div>
          )}

          {state.result.explanation && (
            <div className="rounded-md border border-line-soft bg-paper px-3 py-2">
              <div className="mb-1 text-caption font-medium text-ink-tertiary">解析</div>
              <MarkdownWithMath className="text-small leading-6 text-ink-primary">
                {state.result.explanation}
              </MarkdownWithMath>
            </div>
          )}

          {!correct && onAskTina && (
            <button
              type="button"
              onClick={() => onAskTina(`这道题我不太懂，给我讲讲：${question.stem.slice(0, 80)}`)}
              className="inline-flex items-center gap-1 text-caption text-ink-tertiary transition-colors hover:text-sea"
            >
              <MessageCircle className="h-3.5 w-3.5" />
              问 Tina 这道题
            </button>
          )}

          <div className="flex flex-wrap gap-2 pt-1">
            <Button variant="primary" size="sm" onClick={next}>
              {isLast ? "看结果" : "下一题"}
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      )}

      {!answered && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" onClick={() => void submit()} disabled={!canSubmit || state.submitting}>
            {state.submitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                判题中…
              </>
            ) : (
              "提交答案"
            )}
          </Button>
          <span className="text-caption text-ink-disabled">全部答对才通过这一关</span>
        </div>
      )}

      {state.error && <p className="mt-2 text-caption text-danger">{state.error}</p>}
    </div>
  )
}
