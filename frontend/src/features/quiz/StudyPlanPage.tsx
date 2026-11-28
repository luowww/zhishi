import { useCallback, useEffect, useRef, useState } from "react"
import { useNavigate, useParams, useLocation } from "react-router-dom"
import {
  ChevronLeft,
  ChevronRight,
  HelpCircle,
  LifeBuoy,
  Loader2,
  PartyPopper,
  RotateCcw,
  XCircle,
} from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { EmptyState } from "@/components/ui/empty-state"
import { cn } from "@/lib/utils"
import { studyPlanApi } from "@/lib/api"
import type { ChapterStudyPlan, QuizAnswerResult, QuizSessionQuestion } from "@/types"
import { QuizQuestionInput } from "./QuizQuestionInput"
import { QuizAnswerFeedback, getSubmitButtonLabel } from "./QuizAnswerFeedback"
import { StudyPlanLevelCard } from "./StudyPlanLevelCard"
import { StudyPlanProgress } from "./StudyPlanProgress"
import { buildUserAnswerPayload, canSubmitAnswer, isAiGradedQuestion } from "./quizQuestionUtils"

/**
 * 「我卡住了」的原因选项：取值和 backend `STUCK_REASONS` 对齐
 * （unknown 是点「我不会」时后端自动记的，free 留给自由输入，这里不列）。
 */
const STUCK_REASON_OPTIONS = [
  { value: "concept", label: "概念没懂" },
  { value: "apply", label: "懂概念但不会做" },
  { value: "careless", label: "看错 / 算错" },
  { value: "no_idea", label: "完全没思路" },
] as const

/** 同一道题错到第 3 次，才把「我卡住了」露出来 */
const STUCK_AFTER_WRONG = 3

/**
 * 关卡式学习刷题页：知识点（一关）→ 做题 → 下一个知识点 → 做题 …
 *
 * - 每关先看「你需要知道的知识点」，点「我记住了！」才做题；
 * - 答对即通过；答错由后端把这题排回本轮队列后面（至少隔开 1 题），直到答对才进下一关；
 * - 进度存在后端（StudyPlanProgress），刷新/重开都能接着做。
 */
export function StudyPlanPage() {
  const { planId } = useParams<{ planId: string }>()
  const navigate = useNavigate()
  const location = useLocation()

  /**
   * 从学习首页进来时（学习首页 navigate 时带了 state.from = "study"），
   * 「返回」应该回 /study；从资料页的「学习这一章」进来则回资料页目录。
   *
   * 这里读 location.state 而不是 navigate(-1)：state 会随 history entry 一起
   * 存进浏览器历史，刷新/从旧路径 redirect 过来都还在；而 -1 在直接打开链接
   * （没有上一条历史）时会跑出 App，且 redirect 之后语义也不确定。
   */
  const cameFromStudy = (location.state as { from?: string } | null)?.from === "study"

  const [plan, setPlan] = useState<ChapterStudyPlan | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // 当前展示的题（答完仍停在原题上看解析，点「下一题」才换）
  const [question, setQuestion] = useState<QuizSessionQuestion | null>(null)
  const [selectedOption, setSelectedOption] = useState<string | null>(null)
  const [textAnswer, setTextAnswer] = useState("")
  const [blankAnswers, setBlankAnswers] = useState<string[]>([])
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({})
  const [lastResult, setLastResult] = useState<QuizAnswerResult | null>(null)
  const [levelCleared, setLevelCleared] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [remembering, setRemembering] = useState(false)
  const [resetting, setResetting] = useState(false)
  /** 正在问的疑惑点（疑惑点 id 或 "free"），null 表示没在问 */
  const [asking, setAsking] = useState<string | null>(null)
  /** 「我卡住了」的原因面板是否展开 */
  const [stuckOpen, setStuckOpen] = useState(false)
  const questionStartRef = useRef<number>(Date.now())

  const resetInputs = useCallback(() => {
    setSelectedOption(null)
    setTextAnswer("")
    setBlankAnswers([])
    setCustomAnswers({})
    questionStartRef.current = Date.now()
  }, [])

  const load = useCallback(async () => {
    if (!planId) return
    try {
      const res = await studyPlanApi.get(planId)
      setPlan(res)
      setError(null)
      // 只在本页还没开始做题时同步题目，避免把用户正在看的题冲掉
      if (res.status === "ready" && res.next_question) {
        setQuestion((prev) => prev ?? res.next_question ?? null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "学习路径加载失败")
    } finally {
      setLoading(false)
    }
  }, [planId])

  useEffect(() => {
    void load()
  }, [load])

  // 生成中是后台任务，轮询拿结果
  const generating = plan?.status === "pending" || plan?.status === "generating"
  useEffect(() => {
    if (!planId || !generating) return
    const timer = setInterval(() => {
      studyPlanApi
        .get(planId)
        .then((res) => setPlan(res))
        .catch(() => {})
    }, 1500)
    return () => clearInterval(timer)
  }, [planId, generating])

  const handleRemembered = async () => {
    if (!plan || remembering) return
    setRemembering(true)
    setError(null)
    try {
      const res = await studyPlanApi.remembered(plan.id)
      setPlan(res)
      setLevelCleared(false)
      setLastResult(null)
      resetInputs()
      setQuestion(res.next_question ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : "开始本关失败")
    } finally {
      setRemembering(false)
    }
  }

  const handleSubmit = async () => {
    if (!plan || !question || submitting) return
    const qtype = question.question_type || "single_choice"
    if (!canSubmitAnswer(qtype, selectedOption, textAnswer, blankAnswers, customAnswers)) return
    const payload = buildUserAnswerPayload(
      qtype,
      selectedOption,
      textAnswer,
      blankAnswers,
      customAnswers,
    )
    setSubmitting(true)
    setError(null)
    try {
      const res = await studyPlanApi.answer(plan.id, {
        question_id: question.question_id,
        user_answer: payload,
        time_spent_seconds: Math.max(
          0,
          Math.round((Date.now() - questionStartRef.current) / 1000),
        ),
      })
      setPlan(res)
      setLastResult(res.answer)
      setLevelCleared(!!res.level_cleared)
    } catch (err) {
      setError(err instanceof Error ? err.message : "提交失败")
    } finally {
      setSubmitting(false)
    }
  }

  /**
   * 「我不会」/「我卡住了」：都标成 unknown 交给后端——
   * 按答错处理（这题排回本轮队列）+ 记一条卡住记录。
   * 区别只有原因：点「我卡住了」会带上用户选的那一条（concept/apply/…），
   * 点「我不会」不带，后端按 unknown 落库。
   */
  const handleUnknown = async (stuckReason?: string) => {
    if (!plan || !question || submitting) return
    setSubmitting(true)
    setError(null)
    setStuckOpen(false)
    try {
      const res = await studyPlanApi.answer(plan.id, {
        question_id: question.question_id,
        status: "unknown",
        stuck_reason: stuckReason,
        time_spent_seconds: Math.max(
          0,
          Math.round((Date.now() - questionStartRef.current) / 1000),
        ),
      })
      setPlan(res)
      setLastResult(res.answer)
      setLevelCleared(!!res.level_cleared)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "标记失败，稍后再试")
    } finally {
      setSubmitting(false)
    }
  }

  const handleNext = () => {
    setLastResult(null)
    setLevelCleared(false)
    resetInputs()
    // 本关通过时后端不再给下一题 → question 为 null，回到「知识点展示」
    setQuestion(plan?.next_question ?? null)
  }

  /** 「我有疑惑」：点概念或自由提问，回答由后端落进进度，回来还能看到 */
  const handleAsk = async (payload: { doubtId?: string; question?: string }) => {
    if (!plan || asking) return
    const key = payload.doubtId ?? "free"
    setAsking(key)
    setError(null)
    try {
      const res = await studyPlanApi.ask(plan.id, {
        doubt_id: payload.doubtId,
        question: payload.question,
        level_index: plan.progress?.current_level,
      })
      setPlan(res)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "提问失败，稍后再试")
    } finally {
      setAsking(null)
    }
  }

  const handleReset = async () => {
    if (!plan || resetting) return
    setResetting(true)
    setError(null)
    try {
      const res = await studyPlanApi.reset(plan.id)
      setPlan(res)
      setLastResult(null)
      setLevelCleared(false)
      resetInputs()
      setQuestion(res.next_question ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : "重来本关失败")
    } finally {
      setResetting(false)
    }
  }

  const progress = plan?.progress ?? null
  const levels = plan?.levels ?? []
  const level = plan?.level ?? null
  const completed = !!plan?.completed
  const awaitingKnowledge = !completed && !!progress?.awaiting_knowledge
  const qtype = question?.question_type || "single_choice"
  /** 这道题已经答错（含标「我不会」）几次；错满 3 次才给「我卡住了」 */
  const wrongTimes = question ? (progress?.attempts?.[question.question_id] ?? 0) : 0
  const canAskStuck = wrongTimes >= STUCK_AFTER_WRONG

  /** 「返回」去哪：从学习首页来的回 /study，否则回这本书的资料目录 */
  const backTo = cameFromStudy
    ? "/study"
    : plan
      ? `/quiz/doc/${encodeURIComponent(plan.document_id)}`
      : "/quiz"

  const header = (
    <PageHeader
      title={plan?.chapter_title || "章节学习"}
      subtitle={
        levels.length
          ? `${levels.length} 个知识点 · 一个一个来，答对才进下一关`
          : "知识点 → 题目 交错编排"
      }
    >
      <Button variant="ghost" size="sm" onClick={() => navigate(backTo)}>
        <ChevronLeft className="w-4 h-4" />
        {cameFromStudy ? "返回学习" : "返回目录"}
      </Button>
      {!completed && progress && !awaitingKnowledge && (
        <Button variant="ghost" size="sm" onClick={() => void handleReset()} disabled={resetting}>
          {resetting ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
          重来本关
        </Button>
      )}
    </PageHeader>
  )

  return (
    <AppShell maxWidth={760}>
      {header}

      {loading ? (
        <div className="flex items-center justify-center py-20 gap-2 text-ink-tertiary">
          <Loader2 className="w-5 h-5 animate-spin" />
          加载学习路径…
        </div>
      ) : !plan ? (
        <Card className="p-6">
          <EmptyState
            icon={XCircle}
            title="找不到这份学习路径"
            description={error || "它可能已被删除，回目录重新点「学习这一章」试试。"}
            size="sm"
            primaryAction={{ label: "回刷题首页", onClick: () => navigate("/quiz") }}
          />
        </Card>
      ) : plan.status === "failed" ? (
        <Card className="p-6">
          <EmptyState
            icon={XCircle}
            title="这一章的学习路径没生成成功"
            description={plan.error || "可以回目录重新点一次「学习这一章」。"}
            size="sm"
            primaryAction={{
              label: "回目录",
              onClick: () => navigate(`/quiz/doc/${encodeURIComponent(plan.document_id)}`),
            }}
          />
        </Card>
      ) : generating ? (
        <Card className="p-6">
          <div className="flex flex-col items-center gap-3 py-10 text-ink-tertiary">
            <Loader2 className="w-6 h-6 animate-spin" />
            <p className="text-small">正在把这一章切成关卡（知识点 → 题目）…</p>
            <p className="text-caption text-ink-tertiary">
              题目不够时会顺手补几道，通常十几秒；可以先去别的页面，回来还在
            </p>
          </div>
        </Card>
      ) : completed ? (
        <Card className="p-6">
          <EmptyState
            icon={PartyPopper}
            title="这一章全部通关！"
            description={`${levels.length} 关的知识点和题目都答对了，错过的题也都补齐了。`}
            size="sm"
            primaryAction={{
              label: "回目录挑下一章",
              onClick: () => navigate(`/quiz/doc/${encodeURIComponent(plan.document_id)}`),
            }}
            secondaryAction={{ label: "再练一遍", onClick: () => void handleReset() }}
          />
        </Card>
      ) : (
        <>
          <StudyPlanProgress levels={levels} progress={progress} />

          {error && (
            <div className="mb-4 rounded-md border border-danger/25 bg-danger-soft px-3 py-2 text-small text-danger">
              {error}
            </div>
          )}

          {awaitingKnowledge && level ? (
            <StudyPlanLevelCard
              level={level}
              levelIndex={progress?.current_level ?? 0}
              levelTotal={levels.length}
              justCleared={levelCleared}
              remembering={remembering}
              doubtAnswers={
                progress?.doubts?.[String(progress?.current_level ?? 0)] ?? {}
              }
              asking={asking}
              onRemembered={() => void handleRemembered()}
              onAsk={(payload) => void handleAsk(payload)}
            />
          ) : question ? (
            <Card className="p-5 sm:p-6">
              <div className="flex items-center justify-between mb-4 gap-2">
                <span className="rounded-full bg-primary-soft text-primary px-2 py-0.5 text-caption font-medium">
                  第 {(progress?.current_level ?? 0) + 1} 关
                  {level?.knowledge_point?.title ? ` · ${level.knowledge_point.title}` : ""}
                </span>
                <span className="text-caption text-ink-tertiary">
                  本轮还剩 {progress?.remaining ?? 1} 题
                  {(progress?.attempts?.[question.question_id] ?? 0) > 0
                    ? ` · 这题已错 ${progress?.attempts?.[question.question_id]} 次`
                    : ""}
                </span>
              </div>

              <QuizQuestionInput
                question={question}
                selectedOption={selectedOption}
                textAnswer={textAnswer}
                blankAnswers={blankAnswers}
                customAnswers={customAnswers}
                lastResult={lastResult}
                submitting={submitting}
                onSelectOption={setSelectedOption}
                onTextAnswerChange={setTextAnswer}
                onBlankAnswersChange={setBlankAnswers}
                onCustomAnswersChange={setCustomAnswers}
                documentId={plan.document_id}
              />

              {lastResult ? (
                <div className="space-y-4">
                  <QuizAnswerFeedback
                    question={question}
                    lastResult={lastResult}
                    documentId={plan.document_id}
                  />
                  {lastResult.status !== "correct" && (
                    <p className="text-caption text-ink-tertiary">
                      这道题会排回本轮队列（至少隔开 1 题），稍后再做一次，答对才算过。
                    </p>
                  )}
                  <div className="flex flex-wrap gap-3">
                    <Button variant="primary" size="md" onClick={handleNext}>
                      {levelCleared ? "看下一个知识点" : "下一题"}
                      <ChevronRight className="w-4 h-4" strokeWidth={2} />
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      variant="primary"
                      size="md"
                      onClick={() => void handleSubmit()}
                      disabled={submitting}
                    >
                      {getSubmitButtonLabel(submitting, qtype, false)}
                    </Button>
                    <Button
                      variant="secondary"
                      size="md"
                      onClick={() => void handleUnknown()}
                      disabled={submitting}
                    >
                      <HelpCircle className="w-4 h-4" strokeWidth={2} />
                      我不会
                    </Button>
                    {canAskStuck && (
                      <Button
                        variant="ghost"
                        size="md"
                        onClick={() => setStuckOpen((open) => !open)}
                        aria-expanded={stuckOpen}
                        className={cn(stuckOpen && "text-primary")}
                      >
                        <LifeBuoy className="w-4 h-4" strokeWidth={2} />
                        我卡住了
                      </Button>
                    )}
                    {isAiGradedQuestion(qtype) && (
                      <span className="text-caption text-ink-tertiary">
                        这道题由 AI 判分，写完再提交
                      </span>
                    )}
                  </div>

                  {/* 错满 3 次才出现：选一个原因，下一轮就按这个方向讲 */}
                  {stuckOpen && canAskStuck && (
                    <div className="rounded-[4px] border border-line-light bg-paper px-4 py-3">
                      <p className="text-small text-ink-soft">
                        卡在哪一步？选一个，就按这个方向讲。
                      </p>
                      <div className="mt-2.5 flex flex-wrap gap-2">
                        {STUCK_REASON_OPTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            disabled={submitting}
                            onClick={() => void handleUnknown(opt.value)}
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1.5 text-small text-ink-soft transition-colors",
                              submitting
                                ? "opacity-50"
                                : "hover:border-primary/45 hover:text-primary",
                            )}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      <p className="mt-2 text-caption text-ink-disabled">
                        和「我不会」一样：这题排回本轮，答对才算过。
                      </p>
                    </div>
                  )}
                </div>
              )}
            </Card>
          ) : (
            <Card className="p-6">
              <EmptyState
                icon={Loader2}
                title="这一关还没有题目"
                description="回目录看看这一章是否已经出题，或者重新生成一次学习路径。"
                size="sm"
                primaryAction={{
                  label: "回目录",
                  onClick: () => navigate(`/quiz/doc/${encodeURIComponent(plan.document_id)}`),
                }}
              />
            </Card>
          )}
        </>
      )}
    </AppShell>
  )
}
