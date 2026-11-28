import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useNavigate, useParams, useLocation } from "react-router-dom"
import {
  ChevronLeft,
  ChevronRight,
  HelpCircle,
  LifeBuoy,
  Loader2,
  MessageCircle,
  PartyPopper,
  RotateCcw,
  XCircle,
} from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SplitPane } from "@/components/layout/SplitPane"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { EmptyState } from "@/components/ui/empty-state"
import { cn } from "@/lib/utils"
import { studyPlanApi } from "@/lib/api"
import { TinaPanel, type TinaPanelHandle } from "@/features/chat/TinaPanel"
import type {
  ChapterStudyPlan,
  QuizAnswerResult,
  QuizSessionQuestion,
  StudyPlanLevel,
} from "@/types"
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
 * 宽屏才把 Tina 挂到右侧；窄屏改用覆盖层 + 悬浮按钮，
 * 免得「知识点卡片」和聊天挤成上下两半（SplitPane 的堆叠模式）。
 */
function useIsWide(query = "(min-width: 1024px)"): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const mql = window.matchMedia(query)
      mql.addEventListener("change", onChange)
      return () => mql.removeEventListener("change", onChange)
    },
    [query],
  )
  const getSnapshot = useCallback(() => window.matchMedia(query).matches, [query])
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}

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

  const wide = useIsWide()
  const panelRef = useRef<TinaPanelHandle>(null)
  /** 这份计划专属的 Tina 会话（后端生成成功时就建好了） */
  const [chatSessionId, setChatSessionId] = useState<string | null>(null)
  /** 窄屏：Tina 以覆盖层出现 */
  const [tinaOpen, setTinaOpen] = useState(false)
  /** 待发给 Tina 的消息（面板可能还没挂上，挂上后再发） */
  const [outbox, setOutbox] = useState<string | null>(null)
  /** 正在等 Tina 回答的那一问：答完回写进计划进度，知识点下面才看得到 */
  const pendingDoubtRef = useRef<{ doubtId?: string; question: string } | null>(null)
  /** Tina 首屏历史恢复完的次数：每次挂载 +1，用它触发「换题收起历史」 */
  const [tinaEpoch, setTinaEpoch] = useState(0)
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

  // 计划就绪后带出它专属的 Tina 会话（右栏直接打开这一份）
  useEffect(() => {
    const sid = plan?.chat_session_id
    if (sid) setChatSessionId((prev) => prev ?? sid)
  }, [plan?.chat_session_id])

  // 面板挂上之后，把排队的那条消息发出去（窄屏要先掀开覆盖层，挂载晚一拍）
  useEffect(() => {
    if (!outbox) return
    const panel = panelRef.current
    if (!panel) return
    panel.sendMessage(outbox)
    setOutbox(null)
  }, [outbox, tinaOpen, wide])

  /**
   * 换一道题就把 Tina 里「这道题之前的消息」收起来（new.md：每一题都会隐藏）。
   * 等首屏历史恢复完（tinaEpoch 变了）再收，否则收的是空列表。
   */
  const currentQuestionId = question?.question_id ?? null
  useEffect(() => {
    if (tinaEpoch === 0) return
    panelRef.current?.hideHistoryFromNow()
  }, [currentQuestionId, tinaEpoch])

  /** 发一句话给 Tina：窄屏先掀开覆盖层，面板没挂上就排队等它 */
  const sendToTina = useCallback(
    (text: string) => {
      if (!wide) setTinaOpen(true)
      setOutbox(text)
    },
    [wide],
  )

  /** 拼一条带关卡上下文的提问——Tina 不知道我们在第几关、在问哪个概念 */
  const askMessage = useCallback(
    (question: string, doubtId?: string) => {
      const kp = plan?.level?.knowledge_point
      const label = doubtId
        ? (kp?.doubts || []).find((d) => d.id === doubtId)?.label
        : undefined
      return [
        `【学习关卡】第 ${(plan?.progress?.current_level ?? 0) + 1} / ${plan?.levels?.length ?? 0} 关`,
        kp?.title ? `知识点：${kp.title}` : "",
        label ? `我不太懂这个概念：${label}` : "",
        `我的问题：${question}`,
        "两三句话说清楚就行，别直接给后面题目的答案。",
      ]
        .filter(Boolean)
        .join("\n")
    },
    [plan],
  )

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
      // 和「我不会」一样，接着让 Tina 讲（右侧面板直接收到这条）
      const reasonLabel = stuckReason
        ? STUCK_REASON_OPTIONS.find((opt) => opt.value === stuckReason)?.label
        : undefined
      sendToTina(
        [
          "【学习关卡】这道题我不会，请给点提示，别直接给答案。",
          `题目：${question.stem}`,
          reasonLabel ? `我卡在这一步：${reasonLabel}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      )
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

  /**
   * 「我有疑惑」：点概念或自由提问 → 直接问右侧的 Tina。
   * 答完由 handleTinaDone 回写进计划进度，所以「答疑」区块和以前一样能续看。
   */
  const handleAsk = (payload: { doubtId?: string; question?: string }) => {
    if (!plan || asking) return
    const doubts = plan.level?.knowledge_point?.doubts || []
    const question =
      payload.question ||
      doubts.find((d) => d.id === payload.doubtId)?.label ||
      "这一关我有点没跟上"
    setAsking(payload.doubtId ?? "free")
    setError(null)
    pendingDoubtRef.current = { doubtId: payload.doubtId, question }
    sendToTina(askMessage(question, payload.doubtId))
  }

  /** 点开某一关的「问 Tina 这个知识点」：带关卡上下文发给右侧面板 */
  const handleAskLevel = useCallback(
    (index: number, level: StudyPlanLevel) => {
      const kp = level.knowledge_point
      const levelTotal = plan?.levels?.length ?? 0
      sendToTina(
        [
          `【学习关卡】第 ${index + 1} / ${levelTotal} 关`,
          kp?.title ? `知识点：${kp.title}` : "",
          kp?.points?.length ? `要点：${kp.points.slice(0, 5).join("；")}` : "",
          "我的问题：这个知识点能再讲一遍吗？最好给一个做题时怎么用的例子。",
        ]
          .filter(Boolean)
          .join("\n"),
      )
    },
    [plan, sendToTina],
  )

  /** Tina 说完这一轮：把这一问的答疑回写进计划进度（与「我有疑惑」同一份 doubts_json） */
  const handleTinaDone = useCallback(
    async (text: string) => {
      const pending = pendingDoubtRef.current
      if (!pending || !plan) return
      pendingDoubtRef.current = null
      setAsking(null)
      try {
        await studyPlanApi.recordDoubt(plan.id, {
          level_index: plan.progress?.current_level,
          doubt_id: pending.doubtId,
          question: pending.question,
          answer: text,
        })
        const res = await studyPlanApi.get(plan.id)
        setPlan(res)
      } catch {
        // 回写失败不影响聊天里已经给出的回答
      }
    },
    [plan],
  )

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
      {chatSessionId && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => navigate(`/chat?session=${encodeURIComponent(chatSessionId)}`)}
        >
          <MessageCircle className="w-4 h-4" strokeWidth={2} />
          去聊天里看
        </Button>
      )}
      {!completed && progress && !awaitingKnowledge && (
        <Button variant="ghost" size="sm" onClick={() => void handleReset()} disabled={resetting}>
          {resetting ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
          重来本关
        </Button>
      )}
    </PageHeader>
  )

  // 关卡内容：宽屏放左栏，窄屏就是整页
  const content = (
    <>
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
          <StudyPlanProgress
            levels={levels}
            progress={progress}
            onAskLevel={handleAskLevel}
          />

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
    </>
  )

  /** 右侧的 Tina：会话就是这份学习路径专属的那个，答疑都落在里面 */
  const tina = (
    <TinaPanel
      ref={panelRef}
      sessionId={chatSessionId}
      onSessionChange={setChatSessionId}
      sceneContext={{ kind: "study", note: plan ? `study-plan:${plan.id}` : undefined }}
      onAssistantDone={(text) => void handleTinaDone(text)}
      onReady={() => setTinaEpoch((n) => n + 1)}
      showHistory={false}
      maxContentWidth={620}
      className="h-full"
    />
  )

  return (
    <AppShell maxWidth={null} noPadding>
      {wide ? (
        <SplitPane
          className="h-full"
          storageKey="zhishi.study.split"
          defaultRatio={0.56}
          leftMinWidth={420}
          rightMinWidth={360}
          separatorLabel="调整题目和 Tina 的宽度"
          left={
            <div className="h-full overflow-y-auto scroll-thin px-4 py-4 md:px-6 md:py-5">
              <div className="mx-auto w-full" style={{ maxWidth: 760 }}>
                {content}
              </div>
            </div>
          }
          right={<div className="h-full border-l border-line-light">{tina}</div>}
        />
      ) : (
        <>
          <div className="h-full overflow-y-auto scroll-thin p-4">
            <div className="mx-auto w-full" style={{ maxWidth: 760 }}>
              {content}
            </div>
          </div>

          {/* 窄屏：Tina 走覆盖层，平时只露一个悬浮按钮 */}
          {!tinaOpen && (
            <button
              type="button"
              onClick={() => setTinaOpen(true)}
              className="fixed bottom-24 right-4 z-40 inline-flex items-center gap-1.5 rounded-full bg-ink px-4 py-2.5 text-small text-paper"
            >
              <MessageCircle className="h-4 w-4" strokeWidth={2} />
              问 Tina
            </button>
          )}
          {tinaOpen && (
            <div className="fixed inset-0 z-50 flex flex-col bg-paper">
              <div className="flex items-center justify-between border-b border-line-light px-4 py-2.5">
                <span className="text-small font-medium text-ink-primary">Tina</span>
                <button
                  type="button"
                  onClick={() => setTinaOpen(false)}
                  className="text-small text-ink-soft hover:text-primary"
                >
                  收起
                </button>
              </div>
              <div className="min-h-0 flex-1">{tina}</div>
            </div>
          )}
        </>
      )}
    </AppShell>
  )
}
