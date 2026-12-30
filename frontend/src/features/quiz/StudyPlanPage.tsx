import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useNavigate, useParams } from "react-router-dom"
import {
  ChevronDown,
  ChevronRight,
  HelpCircle,
  LifeBuoy,
  Lightbulb,
  Loader2,
  MessageCircle,
  PartyPopper,
  RefreshCw,
  XCircle,
} from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { SplitPane } from "@/components/layout/SplitPane"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { EmptyState } from "@/components/ui/empty-state"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { cn } from "@/lib/utils"
import { quizApi, studyPlanApi, chatApi } from "@/lib/api"
import { TinaPanel, type TinaPanelHandle } from "@/features/chat/TinaPanel"
import { planSourceNotice } from "@/features/study/studyPlanDisplay"
import { useUI } from "@/context/UIContext"
import type {
  ChapterStudyPlan,
  QuizAnswerResult,
  QuizSession,
  QuizSessionQuestion,
} from "@/types"
import { QuizQuestionInput } from "./QuizQuestionInput"
import { QuizAnswerFeedback, getSubmitButtonLabel } from "./QuizAnswerFeedback"
import { StudyPlanLevelCard } from "./StudyPlanLevelCard"
import { buildUserAnswerPayload, canSubmitAnswer, isAiGradedQuestion } from "./quizQuestionUtils"
import {
  AttachImageButton,
  AttachmentThumbnails,
  CaptureImageButton,
} from "@/components/blocks/ImageAttachments"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import { EntityExtensionsView } from "@/components/blocks/EntityExtensions"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"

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

/** 「进阶挑战」抽中等 + 困难题（difficulty：1 简单 / 2 中等 / 3 困难）。
 *  题库里中等题本来就占多数，所以实际是「中等为主、困难点缀」。 */
const CHALLENGE_DIFFICULTIES = [2, 3]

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

/** 生成作答幂等键：同一次提交（弱网重试/连点）复用同一个 id，后端按它去重 */
function makeAttemptId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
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
  /** 正在重新编排（兜底计划点「重新排一次」） */
  const [replanning, setReplanning] = useState(false)
  /** 「重新学习这一章」的确认框 */
  const [relearnOpen, setRelearnOpen] = useState(false)
  /** 做题时展开「本关要点」（关卡开头那份信息） */
  const [pointsOpen, setPointsOpen] = useState(false)
  /** 拍照/选图作答（主观题、填空题）：图片 id 随答案一起提交 */
  const attachments = useImageAttachments()
  /** 正在问的疑惑点（疑惑点 id 或 "free"），null 表示没在问 */
  const [asking, setAsking] = useState<string | null>(null)
  /** 「我卡住了」的原因面板是否展开 */
  const [stuckOpen, setStuckOpen] = useState(false)

  const wide = useIsWide()
  // 进入关卡页就收起左侧导航（这一页要专注），离开时还原
  const { sidebarCollapsed, setSidebarCollapsed } = useUI()
  useEffect(() => {
    const restore = sidebarCollapsed
    setSidebarCollapsed(true)
    return () => setSidebarCollapsed(restore)
    // 只在挂载/卸载时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const panelRef = useRef<TinaPanelHandle>(null)
  /** 这份计划专属的 Tina 会话（后端生成成功时就建好了） */
  const [chatSessionId, setChatSessionId] = useState<string | null>(null)
  /** 窄屏：Tina 以覆盖层出现 */
  const [tinaOpen, setTinaOpen] = useState(false)
  /** 待发给 Tina 的消息（面板可能还没挂上，挂上后再发） */
  const [outbox, setOutbox] = useState<string | null>(null)
  const outboxRef = useRef<string | null>(null)
  outboxRef.current = outbox
  /** 正在等 Tina 回答的那一问：答完回写进计划进度，知识点下面才看得到 */
  const pendingDoubtRef = useRef<{ doubtId?: string; question: string } | null>(null)
  /** Tina 首屏历史恢复完的次数：每次挂载 +1，用它触发「换题收起历史」 */
  const [tinaEpoch, setTinaEpoch] = useState(0)
  const questionStartRef = useRef<number>(Date.now())
  /** 上一次未成功的作答提交：相同题+相同内容的重试复用同一个 attempt_id */
  const attemptRef = useRef<{ sig: string; id: string } | null>(null)
  const nextAttemptId = (sig: string) => {
    if (attemptRef.current?.sig === sig) return attemptRef.current.id
    const id = makeAttemptId()
    attemptRef.current = { sig, id }
    return id
  }
  /** 换题时一起清掉附件（拍的照片不该跟着跑到下一题） */
  const clearAttachments = attachments.clear

  const resetInputs = useCallback(() => {
    setSelectedOption(null)
    setTextAnswer("")
    setBlankAnswers([])
    setCustomAnswers({})
    clearAttachments()
    questionStartRef.current = Date.now()
  }, [clearAttachments])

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

  /**
   * 把「在学哪份计划 / 第几关 / 哪道题」告诉后端。
   *
   * TinaPanel 里也有一份同样的同步，但面板在窄屏是懒挂载的（点「问 Tina」才挂），
   * 靠它写容易漏——漏了的话用户手打「这个题是什么意思」，Tina 就只看到一句话、
   * 不知道在问哪道题。这里按页面自己的状态再写一遍，换题/换关都会跟上。
   */
  const questionId = question?.question_id ?? null
  const currentLevel = plan?.progress?.current_level ?? null
  useEffect(() => {
    if (!chatSessionId || !plan?.id) return
    void chatApi
      .setStudyContext(chatSessionId, {
        planId: plan.id,
        levelIndex: currentLevel,
        questionId,
      })
      .catch(() => {
        /* 同步失败不打扰用户 */
      })
  }, [chatSessionId, plan?.id, currentLevel, questionId])

  const currentQuestionId = question?.question_id ?? null
  /** 已经为哪道题收起过 Tina 历史：避免「我不会」刚发出消息又被收起 */
  const hiddenQuestionRef = useRef<string | null>(null)

  // 面板挂上之后，把排队的那条消息发出去（窄屏要先掀开覆盖层，挂载晚一拍）
  useEffect(() => {
    if (!outbox) return
    const panel = panelRef.current
    if (!panel) return
    // 先把「这一题之前的消息」收起，再发这条 —— 否则刚发的提问会被一起收掉
    panel.hideHistoryFromNow()
    hiddenQuestionRef.current = currentQuestionId ?? "__none__"
    panel.sendMessage(outbox)
    setOutbox(null)
    // tinaEpoch：窄屏覆盖层刚挂载时 panelRef 还是空，等它 onReady 后再发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outbox, tinaOpen, wide, tinaEpoch])

  /**
   * 换一道题就把 Tina 里「这道题之前的消息」收起来（new.md：每一题都会隐藏）。
   * 等首屏历史恢复完（tinaEpoch 变了）再收，否则收的是空列表。
   *
   * 同一道题只收一次：窄屏点「我不会」时面板会新挂载 → onReady 让 tinaEpoch +1，
   * 之前这里会再收一次，把刚发出的提问和回答整段藏掉（表现为「对话出现后直接消失」）。
   */
  useEffect(() => {
    if (tinaEpoch === 0) return
    // 有排队待发的消息时先不收起：那条 effect 会「先收起再发送」
    if (outboxRef.current) return
    const qid = currentQuestionId ?? "__none__"
    if (hiddenQuestionRef.current === qid) return
    hiddenQuestionRef.current = qid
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
        "解释一下这个概念就行了",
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
    const attachIds = attachments.ids
    // 只拍图不打字也算提交（主观题常见：手写解答拍照）
    if (
      !canSubmitAnswer(qtype, selectedOption, textAnswer, blankAnswers, customAnswers) &&
      attachIds.length === 0
    ) {
      return
    }
    const payload = buildUserAnswerPayload(
      qtype,
      selectedOption,
      textAnswer,
      blankAnswers,
      customAnswers,
    )
    setSubmitting(true)
    setError(null)
    const attemptId = nextAttemptId(
      `answer|${question.question_id}|${qtype}|${payload ?? ""}|${attachIds.join(",")}`,
    )
    try {
      const res = await studyPlanApi.answer(plan.id, {
        question_id: question.question_id,
        user_answer: payload,
        attachments: attachIds,
        attempt_id: attemptId,
        time_spent_seconds: Math.max(
          0,
          Math.round((Date.now() - questionStartRef.current) / 1000),
        ),
      })
      attemptRef.current = null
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
    const attemptId = nextAttemptId(
      `unknown|${question.question_id}|${stuckReason || ""}`,
    )
    try {
      const res = await studyPlanApi.answer(plan.id, {
        question_id: question.question_id,
        status: "unknown",
        stuck_reason: stuckReason,
        attempt_id: attemptId,
        time_spent_seconds: Math.max(
          0,
          Math.round((Date.now() - questionStartRef.current) / 1000),
        ),
      })
      attemptRef.current = null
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

  /**
   * 发消息时把「第几关 + 当前题目」拼进去（气泡里仍显示原话）。
   *
   * 为什么不靠后端的 study-context：那是异步写会话状态的，换题时机稍不对就漏，
   * 漏了用户问「这个题具体怎么做」，Tina 只能回「我看不到你屏幕上是哪一道」。
   * 这里每题第一次问带全题干 + 选项，同一题追问只带一行标题，别把历史撑长。
   */
  const decoratedQuestionRef = useRef<string | null>(null)
  const decorateUserMessage = useCallback(
    (text: string) => {
      if (text.startsWith("【学习关卡】")) return text
      if (!plan || !question) return text
      const kp = plan.level?.knowledge_point
      const level = (plan.progress?.current_level ?? 0) + 1
      const total = plan.levels?.length ?? 0
      const head = [
        `【学习关卡】第 ${level}${total ? ` / ${total}` : ""} 关`,
        kp?.title ? `知识点：${kp.title}` : "",
      ]
        .filter(Boolean)
        .join(" · ")

      if (decoratedQuestionRef.current === question.question_id) {
        return `${head}\n\n${text}`
      }
      decoratedQuestionRef.current = question.question_id
      const stem = (question.stem || "").slice(0, 600)
      const options = (question.options || [])
        .map((o) => `${o.key}. ${o.text}`)
        .join("；")
      return (
        [
          head,
          `当前题目（${question.question_type}）：${stem}`,
          options ? `选项：${options}` : "",
        ]
          .filter(Boolean)
          .join("\n") + `\n\n${text}`
      )
    },
    [plan, question],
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

  /**
   * 「重新学习这一章」：确认框在 render 里的 AlertDialog（不用原生 confirm），
   * 用户点了确认才走这里 —— force_new 编排一份新的。
   *
   * 和降级提示条里的「重新排一次」走同一个 API，区别只是这里一定会问一句 ——
   * 用户是主动想重来，得知道当前进度会没了。
   */
  const handleRelearn = async () => {
    if (!plan || replanning) return
    setRelearnOpen(false)
    await handleReplan()
  }

  /** 正在开「进阶挑战」（本章困难题）那一轮 */
  const [challenging, setChallenging] = useState(false)
  /** 进阶挑战的提示：困难题不够 / 开不起来时说的话（null = 显示默认说明） */
  const [challengeNotice, setChallengeNotice] = useState<string | null>(null)

  /**
   * 「进阶挑战」：用**本章的困难题**再开一轮刷题（不是下一章）。
   *
   * 难度筛选走后端（`QuizSessionCreate.difficulties`，未标注难度的老题不入选），
   * 所以这里不用前端过滤题集；困难题不够时后端会直接拒（不会留下空会话），
   * 把那句话翻成用户能懂的一句提示。
   */
  const startChallenge = async () => {
    if (!plan || challenging) return
    setChallenging(true)
    setChallengeNotice(null)
    try {
      const session = (await quizApi.createSession({
        document_id: plan.document_id,
        chapter_id: plan.chapter_id,
        difficulties: CHALLENGE_DIFFICULTIES,
        title: `进阶挑战 · ${plan.chapter_title || "本章"}`,
        // 带上计划 id：全答对后后端回写 advanced_completed，胶囊尾巴才会亮橙黄
        advanced_plan_id: plan.id,
      })) as QuizSession
      if (!session?.id) throw new Error("这一轮没开起来")
      navigate(`/quiz/session?session_id=${encodeURIComponent(session.id)}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : ""
      setChallengeNotice(
        message.includes("没有可刷的题目")
          ? "本章困难题还不够，先多出几道难题再来挑战"
          : message || "这一轮没开起来，稍后再试",
      )
    } finally {
      setChallenging(false)
    }
  }

  /**
   * 兜底编排（规则版 / 只写了关键点）时「重新排一次」：`force_new` 跳过同章复用，
   * 一定新建一份，再跳到那份计划的关卡页。
   *
   * 同一条路由换 planId 不会重挂载组件，所以这里要把「属于上一份计划」的状态清干净
   * （题目、会话），否则新计划排好之后会拿旧题继续渲染。
   */
  const handleReplan = async () => {
    if (!plan || replanning) return
    setReplanning(true)
    setError(null)
    try {
      const next = await studyPlanApi.create(plan.document_id, plan.chapter_id, true)
      setPlan(next)
      setQuestion(null)
      setLastResult(null)
      setLevelCleared(false)
      setChatSessionId(next.chat_session_id ?? null)
      resetInputs()
      navigate(`/study/chapter/${encodeURIComponent(next.id)}`, {
        replace: true,
        state: { from: "study" },
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : "重新编排失败")
    } finally {
      setReplanning(false)
    }
  }

  const progress = plan?.progress ?? null
  const levels = plan?.levels ?? []
  const level = plan?.level ?? null
  const completed = !!plan?.completed
  /** 兜底编排（规则版 / 只写了关键点）要说出来，不然用户以为这就是模型排的 */
  const sourceNotice = planSourceNotice(plan?.model)
  const awaitingKnowledge = !completed && !!progress?.awaiting_knowledge
  const qtype = question?.question_type || "single_choice"
  /** 这道题已经答错（含标「我不会」）几次；错满 3 次才给「我卡住了」 */
  const wrongTimes = question ? (progress?.attempts?.[question.question_id] ?? 0) : 0
  const canAskStuck = wrongTimes >= STUCK_AFTER_WRONG

  // 关卡内容：宽屏放左栏，窄屏就是整页
  const content = (
    <>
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
            primaryAction={{ label: "返回资料", onClick: () => navigate("/library?tab=studying") }}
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
        // 编排中的视觉和「学习工作台」的 OrchestrateCard 保持一致：
        // 顶沿一道细光 + 关卡骨架屏，而不是干巴巴一个转圈。
        <Card className="relative overflow-hidden p-6">
          <span
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[2px] overflow-hidden bg-line-light"
          >
            <span className="animate-bar-runner block h-full w-2/5 bg-gradient-to-r from-transparent via-sea to-transparent" />
          </span>

          <div className="flex items-center gap-1.5 text-caption tracking-[0.12em] text-ink-tertiary">
            <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
            正在为你编排内容
          </div>

          <p className="mt-3 text-body font-medium leading-6 text-ink-primary">
            {plan?.chapter_title || "这一章"}
          </p>
          <p className="mt-1.5 text-caption leading-6 text-ink-tertiary">
            {plan?.phase === "questions"
              ? "出题 Agent 正按原文页码出题，出完会自动接着排关卡；可以先去别的页面，回来还在"
              : "把知识点和题目排成关卡，通常十几秒；可以先去别的页面，回来还在"}
          </p>

          {/* 关卡骨架：一道光慢慢扫过，像在纸上逐行写下来 */}
          <div className="mt-4 space-y-2">
            {[92, 78, 86, 70, 60].map((w, i) => (
              <div key={i} className="flex items-center gap-2.5">
                <span
                  className="skeleton-glow h-6 w-6 shrink-0 rounded-sm"
                  style={{ animationDelay: `${i * 140}ms` }}
                />
                <span
                  className="skeleton-glow h-2.5 rounded-full"
                  style={{ width: `${w}%`, animationDelay: `${i * 140}ms` }}
                />
              </div>
            ))}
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
              label: challenging ? "正在组卷…" : "进阶挑战 · 本章困难题",
              onClick: () => void startChallenge(),
            }}
            secondaryAction={{ label: "回目录挑下一章", onClick: () => navigate(`/quiz/doc/${encodeURIComponent(plan.document_id)}`) }}
          />
          {/* 进阶挑战：只抽本章困难题；困难题不够时后端会拒，这里把原因说清楚 */}
          <div className="mx-auto mt-1 flex max-w-md flex-col items-center gap-1 text-center">
            <p className="text-caption leading-6 text-ink-tertiary">
              {challengeNotice || "进阶挑战抽这一章的中等和困难题（以中等为主），把学过的再过一遍。"}
            </p>
            <Button
              variant="ghost"
              size="sm"
              disabled={resetting || challenging}
              onClick={() => void handleReset()}
              className="text-ink-tertiary hover:text-primary"
            >
              {resetting ? (
                <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" strokeWidth={2} />
              ) : (
                <RefreshCw className="w-3.5 h-3.5 mr-1" strokeWidth={2} />
              )}
              再练一遍这一章
            </Button>
          </div>
        </Card>
      ) : (
        <>
          {/* 顶部关卡进度条 + 重排入口 */}
          <div className="mb-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-ink-soft tabular-nums">
                第 {(progress?.current_level ?? 0) + 1} 关
                {levels.length ? ` / 共 ${levels.length} 关` : ""}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={replanning}
                onClick={() => setRelearnOpen(true)}
                className="text-ink-tertiary can-hover:hover:text-ink"
              >
                {replanning ? (
                  <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" strokeWidth={2} />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5 mr-1" strokeWidth={2} />
                )}
                {replanning ? "重新编排中…" : "重新学习这一章"}
              </Button>
            </div>
            {levels.length > 0 && (
              <div className="flex gap-1.5" aria-label="关卡进度">
                {levels.map((lv, idx) => {
                  const cur = progress?.current_level ?? 0
                  const cleared = idx < cur
                  const active = idx === cur
                  return (
                    <div
                      key={lv.index ?? idx}
                      className={cn(
                        "h-1.5 flex-1 rounded-full transition-colors duration-300",
                        cleared
                          ? "bg-sea-bright"
                          : active
                            ? "bg-sea/60"
                            : "bg-paper-deep",
                      )}
                    />
                  )
                })}
              </div>
            )}
          </div>

          {sourceNotice && (
            <div
              data-testid="plan-source-notice"
              className="mb-4 rounded-md border border-line-light bg-paper-2 px-3.5 py-3"
            >
              <p className="text-small font-medium text-ink-primary">{sourceNotice.title}</p>
              <p className="mt-1 text-caption leading-6 text-ink-tertiary">
                {sourceNotice.detail}
              </p>
              <Button
                variant="secondary"
                size="sm"
                className="mt-2.5"
                disabled={replanning}
                onClick={() => void handleReplan()}
              >
                {replanning ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={2} />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" strokeWidth={2} />
                )}
                重新排一次
              </Button>
            </div>
          )}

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

              {/* 做题时也能翻回这一关开头的要点：默认收起，点一下展开 */}
              {level?.knowledge_point ? (
                <div className="mb-4 rounded-sm border border-line-light bg-paper-2/40">
                  <button
                    type="button"
                    aria-expanded={pointsOpen}
                    onClick={() => setPointsOpen((open) => !open)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-paper-2"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-caption text-ink-soft">
                      <Lightbulb className="h-3.5 w-3.5 shrink-0 text-primary" strokeWidth={2} />
                      <span className="truncate">
                        第 {(progress?.current_level ?? 0) + 1} 关 · 你需要掌握的点
                      </span>
                    </span>
                    <ChevronDown
                      className={cn(
                        "h-3.5 w-3.5 shrink-0 text-ink-tertiary transition-transform duration-200",
                        pointsOpen && "rotate-180",
                      )}
                      strokeWidth={2}
                    />
                  </button>
                  {pointsOpen ? (
                    <div className="animate-row-in px-3 pb-3">
                      {(level.knowledge_point.points || []).length > 0 ? (
                        <ol className="space-y-1">
                          {(level.knowledge_point.points || []).map((point, i) => (
                            <li
                              key={`${i}-${point}`}
                              className="flex gap-2 text-small leading-6 text-ink-soft"
                            >
                              <span className="w-4 shrink-0 text-right tabular-nums text-ink-tertiary">
                                {i + 1}.
                              </span>
                              <span className="min-w-0 break-words">
                                <MarkdownWithMath inline className="md-emphasis">
                                  {point}
                                </MarkdownWithMath>
                              </span>
                            </li>
                          ))}
                        </ol>
                      ) : (
                        <p className="text-caption text-ink-tertiary">这一关没有额外要点。</p>
                      )}
                      {level.knowledge_point.tip ? (
                        <p className="mt-2 flex gap-1.5 text-caption leading-6 text-ink-tertiary">
                          <Lightbulb
                            className="mt-1 h-3.5 w-3.5 shrink-0 text-primary"
                            strokeWidth={2}
                          />
                          <span className="min-w-0 break-words">
                            <MarkdownWithMath inline className="md-emphasis">
                              {level.knowledge_point.tip}
                            </MarkdownWithMath>
                          </span>
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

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

              {/* 插件扩展（英语插件的发音按钮 / 生词 chip）：没有扩展时自己返回 null */}
              <EntityExtensionsView extensions={question.extensions} className="mt-3" />

              {lastResult ? (
                <div className="space-y-4">
                  <QuizAnswerFeedback
                    question={question}
                    lastResult={lastResult}
                    documentId={plan.document_id}
                  />
                  <div className="flex flex-wrap gap-3">
                    <Button variant="primary" size="md" onClick={handleNext}>
                      {levelCleared ? "看下一个知识点" : "下一题"}
                      <ChevronRight className="w-4 h-4" strokeWidth={2} />
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  {/* 拍/选图只在「图片真能被读懂」的题型出现：选择题走字符串匹配，传了图也判不了 */}
                  {isAiGradedQuestion(qtype) && attachments.items.length > 0 ? (
                    <AttachmentThumbnails
                      items={attachments.items}
                      onRemove={attachments.remove}
                    />
                  ) : null}
                  {isAiGradedQuestion(qtype) &&
                  attachments.items.length === 0 &&
                  !textAnswer.trim() ? (
                    <p className="text-caption text-ink-tertiary">
                      主观题 / 填空题可以直接拍下解答过程，不用打字 —— 拍完点「提交答案」即自动判分。
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-3">
                    {isAiGradedQuestion(qtype) && (
                      <>
                        <CaptureImageButton
                          onFiles={attachments.addFiles}
                          disabled={submitting || attachments.uploading}
                          className="border border-line"
                        />
                        <AttachImageButton
                          onFiles={attachments.addFiles}
                          disabled={submitting || attachments.uploading}
                        />
                      </>
                    )}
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
                  </div>

                  {/* 错满 3 次才出现：选一个原因，下一轮就按这个方向讲 */}
                  {stuckOpen && canAskStuck && (
                    <div className="rounded-sm border border-line-light bg-paper px-4 py-3">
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
      sceneContext={{
        kind: "study",
        // 后端据此在 prompt 里补一段「他在第几关、看哪道题、卡在哪」，
        // 用户在右侧自己手打的问题也能带上上下文
        studyPlanId: plan?.id ?? null,
        studyLevelIndex: progress?.current_level ?? null,
        studyQuestionId: question?.question_id ?? null,
        note: plan ? `study-plan:${plan.id}` : undefined,
      }}
      onAssistantDone={(text) => void handleTinaDone(text)}
      decorateUserMessage={decorateUserMessage}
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
              className="fixed bottom-[calc(1.25rem+env(safe-area-inset-bottom))] right-4 z-40 inline-flex items-center gap-1.5 rounded-full bg-action px-4 py-2.5 text-small font-medium text-action-foreground shadow-md active:scale-95 transition-transform"
            >
              <MessageCircle className="h-4 w-4" strokeWidth={2} />
              问 Tina
            </button>
          )}
          {tinaOpen && (
            <div className="fixed inset-0 z-50 flex flex-col bg-paper pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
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

      {/* 「重新学习这一章」确认：用项目里的 AlertDialog，不用浏览器原生 confirm */}
      <AlertDialog
        open={relearnOpen}
        onOpenChange={(open) => {
          if (!replanning) setRelearnOpen(open)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>重新学习这一章？</AlertDialogTitle>
            <AlertDialogDescription>
              会丢弃「{plan?.chapter_title || "这一章"}」现在的进度，重新编排一份新计划。
              旧的那份还留在学习首页列表里，可以随时回去。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={replanning}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                void handleRelearn()
              }}
              disabled={replanning}
            >
              {replanning ? "重新编排中…" : "重新编排"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  )
}
