import { useUI } from "@/context/UIContext"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { RailResizeHandle, useResizableRailWidth } from "@/components/blocks/RailResizeHandle"
import { Link, useNavigate, useSearchParams } from "react-router-dom"
import {
  AlertCircle,
  BookOpen,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  HelpCircle,
  Loader2,
  Play,
  Search,
  SkipForward,
  Sparkles,
  Trash2,
  X,
} from "lucide-react"
import { QuizSyncLine } from "@/features/learning/cognitive/QuizSyncLine"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { KbDocBrowser } from "@/components/blocks/KbDocBrowser"
import { DocumentPipelineBadge } from "@/components/blocks/DocumentPipelineBadge"
import { Button } from "@/components/ui/button"
import {
  AttachImageButton,
  AttachmentThumbnails,
  CaptureImageButton,
} from "@/components/blocks/ImageAttachments"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import { EmptyState } from "@/components/ui/empty-state"
import { Badge } from "@/components/ui/badge"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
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
import { StatCard } from "@/components/ui/stat-card"
import { questionsApi, quizApi } from "@/lib/api"
import { getBlankRedoPref, setBlankRedoPref } from "@/lib/blankRedo"
import { notifyCompletedTasks } from "@/lib/taskNotify"
import { cn } from "@/lib/utils"
import { useKbDocuments } from "@/hooks/useKbDocuments"
import type {
  KnowledgeDoc,
  Question,
  QuestionListResult,
  QuizAnswerResult,
  QuizReviewItem,
  QuizSession,
} from "@/types"
import { QuizReviewPanel } from "./QuizReviewPanel"
import { QuizQuestionInput } from "./QuizQuestionInput"
import { QuizAnswerFeedback, QuizAnswerFeedbackActions, getSubmitButtonLabel } from "./QuizAnswerFeedback"
import { StreakCelebrationDialog } from "./StreakCelebrationDialog"
import {
  QUESTION_TYPE_LABEL,
  buildUserAnswerPayload,
  canSubmitAnswer,
  getBlankCount,
  isAiGradedQuestion,
} from "./quizQuestionUtils"
import { TutorPanel, type TutorPanelHandle } from "@/features/tutor/TutorPanel"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { EntityExtensionsView } from "@/components/blocks/EntityExtensions"

type Phase = "setup" | "quiz" | "done"

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${r.toString().padStart(2, "0")}`
}

function QuestionStatusBadge({
  status,
  attemptCount = 0,
}: {
  status?: Question["user_answer_status"]
  attemptCount?: number
}) {
  if (!attemptCount) {
    return <Badge variant="neutral" size="sm">未做</Badge>
  }
  const statusMap = {
    correct: { label: "正确", variant: "success" as const },
    wrong: { label: "错误", variant: "danger" as const },
    unknown: { label: "不会", variant: "warning" as const },
  }
  const info = status
    ? statusMap[status]
    : { label: "已做", variant: "neutral" as const }
  return (
    <Badge variant={info.variant} size="sm" title={`练习 ${attemptCount} 次`}>
      {info.label}
      {attemptCount > 1 ? ` ×${attemptCount}` : ""}
    </Badge>
  )
}

export function QuizPage() {
  // 嵌在 Tina 画布 iframe 里时，左侧已有 Tina，不再渲染旧辅导面板/手机辅导 tab
  const embedded = typeof window !== "undefined" && window.self !== window.top
  const navigate = useNavigate()
  const { aiRailSide } = useUI()
  const tutorRail = useResizableRailWidth({ storageKey: "zhishi.quiz.tutorWidth", minMainWidth: 380 })
  const [searchParams, setSearchParams] = useSearchParams()
  const {
    collections,
    selectedCollectionId,
    setSelectedCollectionId,
    selectedCollection,
    documents,
    setDocuments,
    loadingCollections,
    loadingDocuments,
    refreshDocuments,
    updateDocument,
  } = useKbDocuments({ preferZone: "study" })

  const [selectedDocumentId, setSelectedDocumentId] = useState("")
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [setupAlert, setSetupAlert] = useState<string | null>(null)
  const [genAlertDocName, setGenAlertDocName] = useState<string | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const tutorPanelRef = useRef<TutorPanelHandle>(null)

  const [phase, setPhase] = useState<Phase>("setup")
  const [session, setSession] = useState<QuizSession | null>(null)
  const sessionRequestRef = useRef(0)
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null)
  const [sessionLoadAttempt, setSessionLoadAttempt] = useState(0)
  const [currentIndex, setCurrentIndex] = useState(0)
  const [selectedOption, setSelectedOption] = useState<string | null>(null)
  const [textAnswer, setTextAnswer] = useState("")
  const [blankAnswers, setBlankAnswers] = useState<string[]>([])
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [lastResult, setLastResult] = useState<QuizAnswerResult | null>(null)
  // 统一结算模式：本题答案已记录，等用户点「下一题」
  const [deferredSaved, setDeferredSaved] = useState<QuizAnswerResult | null>(null)
  const attachments = useImageAttachments()
  const clearAttachments = attachments.clear
  // 手机：题目 / 辅导 二选一（桌面两栏并排）
  const [mobilePane, setMobilePane] = useState<"question" | "tutor">("question")
  const [reviewItems, setReviewItems] = useState<QuizReviewItem[]>([])
  // 本题回顾：默认展开，不再塞进 200px 的小滚动框
  const [reviewOpen, setReviewOpen] = useState(true)
  const [resultsSummary, setResultsSummary] = useState<{
    correct: number
    wrong: number
    unknown: number
    partial: number
    unanswered: number
    totalTime?: number
  } | null>(null)
  const [questionListData, setQuestionListData] = useState<QuestionListResult | null>(null)
  const [loadingQuestions, setLoadingQuestions] = useState(false)
  const [searchKeyword, setSearchKeyword] = useState("")
  const [questionStartTime, setQuestionStartTime] = useState(Date.now())
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [deletingQuestions, setDeletingQuestions] = useState(false)
  const [streakDialog, setStreakDialog] = useState<{ open: boolean; streak: number }>({ open: false, streak: 0 })
  const blankFromUrl = searchParams.get("blank")
  const sessionIdFromUrl = searchParams.get("session_id")
  const [blankRedo, setBlankRedo] = useState(() => blankFromUrl === "1" || (blankFromUrl !== "0" && getBlankRedoPref()))
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({})

  useEffect(() => {
    setBlankRedo(blankFromUrl === "1" || (blankFromUrl !== "0" && getBlankRedoPref()))
    setRevealedIds({})
  }, [blankFromUrl, sessionIdFromUrl, sessionLoadAttempt])

  const toggleBlankRedo = () => {
    setBlankRedo((prev) => {
      const next = !prev
      setBlankRedoPref(next)
      return next
    })
  }

  // 在新地址显示前清理旧会话，并使上一场仍在途的请求失效。
  useLayoutEffect(() => {
    setSession(null)
    setPhase("setup")
    setSessionLoadError(null)
    setError(null)
    setSetupAlert(null)
    setStarting(false)
    setSubmitting(false)
    setLastResult(null)
    setDeferredSaved(null)
    setReviewItems([])
    setResultsSummary(null)
    setStreakDialog({ open: false, streak: 0 })
    setMobilePane("question")
    clearAttachments()
    return () => { sessionRequestRef.current += 1 }
  }, [clearAttachments, sessionIdFromUrl, sessionLoadAttempt])

  useEffect(() => {
    if (!sessionIdFromUrl) return
    const request = sessionRequestRef.current
    quizApi
      .getSession(sessionIdFromUrl)
      .then((res) => {
        if (request !== sessionRequestRef.current) return
        const s = res as unknown as QuizSession
        setSession(s)
        setQuestionStartTime(Date.now())
        // 定位到「最后答过的那题之后」：progress_index 记的是最后一次作答的位置，
        // 回看旧题会让它倒退，看起来像进度丢了。这里改用「已答题的最大下标 + 1」，
        // 无论中间回看过哪几题，都停在「接着往下做」的位置。
        const qs = (s.questions || []) as Array<{ answered?: boolean }>
        let lastAnswered = -1
        qs.forEach((q, i) => {
          if (q.answered) lastAnswered = i
        })
        const resumeAt = lastAnswered >= 0 ? Math.min(lastAnswered + 1, qs.length - 1) : 0
        setCurrentIndex(resumeAt)
        setPhase("quiz")
      })
      .catch(() => {
        if (request === sessionRequestRef.current) setSessionLoadError("练习会话加载失败")
      })
  }, [sessionIdFromUrl, sessionLoadAttempt])

  const questionIdsFromUrl = searchParams.get("question_ids")
  useEffect(() => {
    if (sessionIdFromUrl || !questionIdsFromUrl) return
    const ids = questionIdsFromUrl.split(",").map((s) => s.trim()).filter(Boolean)
    if (!ids.length) return
    const documentId = searchParams.get("document_id") || undefined
    const taskId = searchParams.get("task_id") || undefined
    const request = sessionRequestRef.current
    let cancelled = false
    quizApi
      .createSession({
        document_id: documentId,
        question_ids: ids,
        title: "今日任务",
        resume: true,
        task_id: taskId,
      })
      .then((res) => {
        if (cancelled || request !== sessionRequestRef.current) return
        const s = res as unknown as QuizSession
        setSession(s)
        setCurrentIndex(s.answered_count)
        setPhase("quiz")
        // 换成 session_id，刷新/再进都续刷，不再新建
        const blankQuery = searchParams.get("blank") ? `&blank=${encodeURIComponent(searchParams.get("blank")!)}` : ""
        navigate(`/quiz/session?session_id=${encodeURIComponent(s.id)}${blankQuery}`, { replace: true })
      })
      .catch(() => {
        if (!cancelled && request === sessionRequestRef.current) setSetupAlert("任务题目加载失败，请从首页再进一次")
      })
    return () => {
      cancelled = true
    }
  }, [questionIdsFromUrl, sessionIdFromUrl, searchParams, navigate])

  const selectedDocument = documents.find((d) => d.id === selectedDocumentId)
  const isLifeZone = selectedCollection?.zone === "life"

  const fetchQuestionCount = useCallback(async (documentId: string) => {
    try {
      const res = await questionsApi.list({ document_id: documentId })
      const items = res.questions || res.data || []
      return Array.isArray(items) ? items.length : 0
    } catch {
      return 0
    }
  }, [])

  const loadQuestionList = useCallback(async (documentId: string, keyword?: string) => {
    setLoadingQuestions(true)
    try {
      const res = (await questionsApi.list({ document_id: documentId, keyword })) as QuestionListResult
      const items = res.questions || []
      const data: QuestionListResult = {
        ...res,
        questions: Array.isArray(items) ? items : [],
        total: res.total ?? (Array.isArray(items) ? items.length : 0),
      }
      setQuestionListData(data)
      return data
    } catch {
      setQuestionListData(null)
      return null
    } finally {
      setLoadingQuestions(false)
    }
  }, [])

  // 搜索防抖
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!selectedDocumentId || isLifeZone) {
      setQuestionListData(null)
      return
    }
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    const timer = setTimeout(() => {
      void loadQuestionList(selectedDocumentId, searchKeyword.trim() || undefined)
    }, 300)
    searchTimerRef.current = timer
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    }
  }, [selectedDocumentId, searchKeyword, isLifeZone, loadQuestionList])

  useEffect(() => {
    if (loadingDocuments || documents.length === 0 || selectedCollection?.zone === "life") return
    if (!documents.some((d) => d.questionCount === undefined)) return

    let cancelled = false
    ;(async () => {
      const enriched = await Promise.all(
        documents.map(async (d) => ({
          ...d,
          questionCount: d.zone === "life" ? 0 : await fetchQuestionCount(d.id),
        }))
      )
      if (!cancelled) setDocuments(enriched)
    })()

    return () => {
      cancelled = true
    }
  }, [loadingDocuments, documents, selectedCollection?.zone, fetchQuestionCount, setDocuments])

  useEffect(() => {
    if (documents.length === 0) {
      setSelectedDocumentId("")
      return
    }
    const urlDocId = searchParams.get("document_id")
    if (urlDocId && documents.some((d) => d.id === urlDocId)) {
      setSelectedDocumentId(urlDocId)
    }
  }, [documents, searchParams])

  // ── 轮询文档出题状态，显示顶部横幅 ──
  const generatingDoc = useMemo(() => {
    if (!documents) return null
    return documents.find(
      (d) => d.question_gen_status === "processing" && d.zone !== "life"
    ) ?? null
  }, [documents])

  useEffect(() => {
    if (generatingDoc) {
      setGenAlertDocName(generatingDoc.name)
    } else {
      setGenAlertDocName(null)
    }
  }, [generatingDoc])

  useEffect(() => {
    const timer = window.setInterval(async () => {
      try {
        const docs = await refreshDocuments(true)
        const gen = docs.find(
          (d: any) => d.question_gen_status === "processing" && d.zone !== "life"
        )
        setGenAlertDocName(gen?.name ?? null)
      } catch {
        /* ignore */
      }
    }, 5000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current)
    }
  }, [])

  const handleDocumentSelect = (doc: KnowledgeDoc) => {
    setSelectedDocumentId(doc.id)
    setSetupAlert(null)
    setError(null)
  }

  const handleCollectionChange = (id: string) => {
    setSelectedCollectionId(id)
    setSelectedDocumentId("")
    setSetupAlert(null)
  }

  const currentQuestion = session?.questions[currentIndex]

  // 嵌入 Tina 工作台时：把当前题目交给左侧 Tina，旧「辅导」面板已隐藏
  useEffect(() => {
    if (!embedded) return
    const context =
      session && currentQuestion
        ? {
            sessionId: session.id,
            index: currentIndex + 1,
            total: session.total_questions,
            questionType: currentQuestion.question_type,
            stem: currentQuestion.stem,
            options: (currentQuestion.options || [])
              .map((option) => `${option.key}. ${option.text}`)
              .join("\n"),
          }
        : null
    window.parent.postMessage({ type: "zhishi:quiz-context", context }, window.location.origin)
  }, [currentIndex, currentQuestion, embedded, session])

  useEffect(() => {
    if (phase !== "quiz" || !currentQuestion || lastResult) {
      return
    }
    setElapsedSeconds(0)
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.round((Date.now() - questionStartTime) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [phase, currentQuestion?.question_id, questionStartTime, lastResult])

  const isSessionExpiredError = (msg: string) =>
    msg.includes("刷题会话不存在") || msg.includes("会话已结束")

  const handleSessionExpired = () => {
    setSession(null)
    setPhase("setup")
    const message = "练习会话已失效，请重新选择练习。"
    if (sessionIdFromUrl) setSessionLoadError(message)
    else setSetupAlert(message)
  }

  const addReviewItem = useCallback(
    (result: QuizAnswerResult, stem: string, userAnswer?: string) => {
      if (result.status === "correct") {
        // AI 复审把「答错」纠正成「答对」时，把这条从本题回顾里摘掉，
        // 否则回顾里还挂着一条旧的「答错」，看着像没改过来。
        setReviewItems((prev) => prev.filter((x) => x.question_id !== result.question_id))
        return
      }
      if (result.status !== "wrong" && result.status !== "unknown" && result.status !== "partial") return
      const item: QuizReviewItem = {
        question_id: result.question_id,
        stem,
        user_answer: userAnswer ?? (result.status === "unknown" ? "我不会" : selectedOption),
        status: result.status,
        correct_answer: result.correct_answer || "—",
        explanation: result.explanation,
        citation: result.citation,
        attachments: result.attachments,
      }
      setReviewItems((prev) => {
        if (prev.some((x) => x.question_id === item.question_id)) {
          return prev.map((x) => (x.question_id === item.question_id ? item : x))
        }
        return [...prev, item]
      })
    },
    [selectedOption]
  )

  useEffect(() => {
    if (!currentQuestion) return
    if (currentQuestion.question_type === "fill_blank") {
      setBlankAnswers(Array.from({ length: getBlankCount(currentQuestion) }, () => ""))
    } else {
      setBlankAnswers([])
    }
    setTextAnswer("")
    setSelectedOption(null)
    setCustomAnswers({})
  }, [session?.id, currentQuestion?.question_id])

  const docReadyForQuiz =
    selectedDocument &&
    (selectedDocument.questionCount ?? 0) > 0

  const canStartQuiz =
    !starting &&
    !isLifeZone &&
    !!selectedDocumentId &&
    !!docReadyForQuiz

  const handleStart = async () => {
    if (!selectedDocumentId) {
      setError("请先选择一份学习资料")
      return
    }
    if (isLifeZone || selectedDocument?.zone === "life") {
      setSetupAlert("生活区文档仅支持检索与对话，请切换到学习区。")
      return
    }
    if (!docReadyForQuiz) {
      setSetupAlert("所选文档尚无可用题目，请先完成出题。")
      return
    }
    setStarting(true)
    setError(null)
    setSetupAlert(null)
    const request = sessionRequestRef.current
    try {
      const res = await quizApi.createSession({ document_id: selectedDocumentId })
      if (request !== sessionRequestRef.current) return
      const s = res as unknown as QuizSession
      setSession(s)
      setCurrentIndex(0)
      setSelectedOption(null)
      setTextAnswer("")
      setBlankAnswers([])
      setLastResult(null)
      setDeferredSaved(null)
      setReviewItems([])
      setResultsSummary(null)
      setQuestionStartTime(Date.now())
      setPhase("quiz")
    } catch (err: unknown) {
      if (request !== sessionRequestRef.current) return
      const msg = err instanceof Error ? err.message : "创建练习会话失败"
      if (msg.includes("尚未出题") || msg.includes("没有可用题目") || msg.includes("409")) {
        setSetupAlert(msg)
      } else {
        setError(msg)
      }
    } finally {
      if (request === sessionRequestRef.current) setStarting(false)
    }
  }

  const handleDeleteQuestions = async () => {
    if (!selectedDocumentId) return
    setDeletingQuestions(true)
    setError(null)
    try {
      const res = await questionsApi.deleteByDocument(selectedDocumentId)
      setQuestionListData(null)
      updateDocument(selectedDocumentId, { questionCount: 0 })
      setSetupAlert(
        res.deleted_count > 0
          ? `已删除 ${res.deleted_count} 道题目的题库引用，答题历史记录已保留。`
          : "该文档暂无题库引用。"
      )
      setDeleteDialogOpen(false)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "删除题库失败")
    } finally {
      setDeletingQuestions(false)
    }
  }

  const canDeleteQuestions =
    !deletingQuestions &&
    !isLifeZone &&
    !!selectedDocumentId &&
    (questionListData?.total ?? selectedDocument?.questionCount ?? 0) > 0

  const finishSession = async (sessionId: string) => {
    const request = sessionRequestRef.current
    try {
      await quizApi.completeSession(sessionId)
    } catch {
      /* ignore */
    }
    if (request !== sessionRequestRef.current) return
    try {
      const res = await quizApi.getResults(sessionId)
      if (request !== sessionRequestRef.current) return
      setResultsSummary({
        correct: Number(res.correct_count) || 0,
        wrong: Number(res.wrong_count) || 0,
        unknown: Number(res.unknown_count) || 0,
        partial: Number(res.partial_count) || 0,
        unanswered: Number(res.unanswered_count) || 0,
        totalTime: Number(res.total_time_spent_seconds) || 0,
      })
      const items = (res.items || []) as QuizReviewItem[]
      if (items.length > 0) setReviewItems(items)
    } catch {
      /* ignore */
    }
    if (request !== sessionRequestRef.current) return
    setPhase("done")
    if (selectedDocumentId) loadQuestionList(selectedDocumentId)
  }

  /** 上报做题游标：多端/多入口据此对齐位置 */
  const reportProgress = useCallback(
    (index: number) => {
      const sid = session?.id
      if (!sid) return
      void quizApi.setProgress(sid, index).catch(() => {
        /* 游标同步失败不影响答题 */
      })
    },
    [session?.id],
  )

  const advanceOrFinish = async (result: QuizAnswerResult) => {
    if (!session) return
    const request = sessionRequestRef.current
    const nextIndex = currentIndex + 1
    if (result.session_status === "completed" || nextIndex >= session.total_questions) {
      // 统一结算模式：先把 pending 的答案判出来，再出结果
      if ((session.mode || "instant") === "deferred") {
        try {
          await quizApi.gradeAll(session.id)
        } catch {
          /* 结算失败也要让用户看到页面，finishSession 会再拉结果 */
        }
      }
      if (request !== sessionRequestRef.current) return
      await finishSession(session.id)
      return
    }
    setCurrentIndex(nextIndex)
    reportProgress(nextIndex)
    setSelectedOption(null)
    setTextAnswer("")
    setBlankAnswers([])
    setLastResult(null)
    setDeferredSaved(null)
    setReviewItems([])
    setQuestionStartTime(Date.now())
    attachments.clear()
    setMobilePane("question")
  }

  const submitAnswerCore = async (opts?: { requestAiGrade?: boolean }) => {
    if (!session || !currentQuestion || submitting) return
    const qtype = currentQuestion.question_type || "single_choice"
    const payload = buildUserAnswerPayload(qtype, selectedOption, textAnswer, blankAnswers, customAnswers)
    const attachIds = attachments.ids
    const hasAnswer = canSubmitAnswer(qtype, selectedOption, textAnswer, blankAnswers, customAnswers)
    if (!opts?.requestAiGrade && !hasAnswer && attachIds.length === 0) {
      return
    }
    if (opts?.requestAiGrade && !hasAnswer && attachIds.length === 0) {
      return
    }

    setSubmitting(true)
    setError(null)
    const timeSpent = Math.round((Date.now() - questionStartTime) / 1000)
    const isDeferred = (session.mode || "instant") === "deferred"
    const request = sessionRequestRef.current
    try {
      const res = await quizApi.submitAnswer(session.id, {
        question_id: currentQuestion.question_id,
        user_answer: payload,
        time_spent_seconds: timeSpent,
        request_ai_grade: opts?.requestAiGrade,
        attachments: attachIds.length ? attachIds : undefined,
        // 统一结算：只记答案，判题留到最后
        defer_grade: isDeferred || undefined,
      })
      if (request !== sessionRequestRef.current) return
      const result = res as unknown as QuizAnswerResult
      notifyCompletedTasks(result)
      setSession((prev) =>
        prev
          ? {
              ...prev,
              answered_count: result.answered_count,
              status: result.session_status,
            }
          : prev
      )
      if (isDeferred) {
        // 统一结算：不判题、不跳题，停在这里等用户点「下一题」
        setDeferredSaved(result)
        return
      }
      setLastResult(result)
      if (result.status === "correct" && (result.current_streak ?? 0) >= 3) {
        setStreakDialog({ open: true, streak: result.current_streak ?? 0 })
      }
      addReviewItem(result, currentQuestion.stem, payload)
    } catch (err: unknown) {
      if (request !== sessionRequestRef.current) return
      const msg = err instanceof Error ? err.message : "提交失败"
      if (isSessionExpiredError(msg)) handleSessionExpired()
      else setError(msg)
    } finally {
      if (request === sessionRequestRef.current) setSubmitting(false)
    }
  }

  const handleSubmitAnswer = async () => {
    await submitAnswerCore()
  }

  const handleAiReview = async () => {
    await submitAnswerCore({ requestAiGrade: true })
  }

  const handleUnknown = async () => {
    if (!session || !currentQuestion || submitting) return
    setSubmitting(true)
    setError(null)
    const timeSpent = Math.round((Date.now() - questionStartTime) / 1000)
    const request = sessionRequestRef.current
    try {
      const res = await quizApi.submitAnswer(session.id, {
        question_id: currentQuestion.question_id,
        status: "unknown",
        time_spent_seconds: timeSpent,
      })
      if (request !== sessionRequestRef.current) return
      const result = res as unknown as QuizAnswerResult
      notifyCompletedTasks(result)
      setSession((prev) =>
        prev
          ? {
              ...prev,
              answered_count: result.answered_count,
              status: result.session_status,
            }
          : prev
      )
      addReviewItem(result, currentQuestion.stem, "我不会")
      // "我不会" 不展示答案，由 Tutor 窗口进行辅导，
      // 设置 lastResult 让反馈面板显示「已标记「我不会」」
      setLastResult(result)
      // 统一结算模式没有辅导面板，就不用切 tab / 发消息了
      if ((session.mode || "instant") !== "deferred") {
        setRevealedIds((prev) => ({ ...prev, [currentQuestion.question_id]: true }))
        // 发送辅导消息到当前题的 TutorPanel（手机上同时切到「辅导」）
        setMobilePane("tutor")
        tutorPanelRef.current?.sendMessage("我不会做这道题，请给我一些提示")
      }
    } catch (err: unknown) {
      if (request !== sessionRequestRef.current) return
      const msg = err instanceof Error ? err.message : "标记失败"
      if (isSessionExpiredError(msg)) handleSessionExpired()
      else setError(msg)
    } finally {
      if (request === sessionRequestRef.current) setSubmitting(false)
    }
  }

  const handleMarkAsUnknown = async () => {
    if (!session || !currentQuestion || submitting) return
    setSubmitting(true)
    setError(null)
    const request = sessionRequestRef.current
    try {
      const res = await quizApi.submitAnswer(session.id, {
        question_id: currentQuestion.question_id,
        status: "unknown",
      })
      if (request !== sessionRequestRef.current) return
      const result = res as unknown as QuizAnswerResult
      notifyCompletedTasks(result)
      setLastResult(result)
      addReviewItem(result, currentQuestion.stem, "我不会")
      // 统一结算模式没有辅导面板，就不用切 tab / 发消息了
      if ((session.mode || "instant") !== "deferred") {
        // 手机上同时切到「辅导」，否则讲解发出去了但用户看不到
        setMobilePane("tutor")
        tutorPanelRef.current?.sendMessage("这道题我做错了，请帮我讲解一下")
      }
    } catch (err: unknown) {
      if (request !== sessionRequestRef.current) return
      const msg = err instanceof Error ? err.message : "标记失败"
      if (isSessionExpiredError(msg)) handleSessionExpired()
      else setError(msg)
    } finally {
      if (request === sessionRequestRef.current) setSubmitting(false)
    }
  }

  const handleNextAfterReview = () => {
    if (lastResult) advanceOrFinish(lastResult)
  }

  // 移动端左右滑动：左滑到「辅导」，右滑回「题目」（桌面有并排两栏，不需要）
  const swipeRef = useRef<{ x: number; y: number } | null>(null)
  const handleTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0]
    if (!t) return
    swipeRef.current = { x: t.clientX, y: t.clientY }
  }
  const handleTouchEnd = (e: React.TouchEvent) => {
    const start = swipeRef.current
    swipeRef.current = null
    if (!start) return
    if (typeof window === "undefined" || window.innerWidth >= 1024) return
    if ((session?.mode || "instant") === "deferred") return
    const t = e.changedTouches[0]
    if (!t) return
    const dx = t.clientX - start.x
    const dy = t.clientY - start.y
    // 必须明显是横向滑动，避免和题目里的公式/表格横向滚动打架
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.5) return
    setMobilePane(dx < 0 ? "tutor" : "question")
  }

  /** 回看上一题（不提交、不判题；该题之前答过的话可以重新作答） */
  const handlePrev = () => {
    if (!session || currentIndex <= 0) return
    const prev = currentIndex - 1
    setCurrentIndex(prev)
    reportProgress(prev)
    setSelectedOption(null)
    setTextAnswer("")
    setBlankAnswers([])
    setCustomAnswers({})
    setLastResult(null)
    setDeferredSaved(null)
    setReviewItems([])
    setQuestionStartTime(Date.now())
    attachments.clear()
    setMobilePane("question")
  }

  /** 跳过当前题：不提交、不写作答记录、不计入本题回顾，直接翻下一题。 */
  const handleSkip = () => {
    if (!session || !currentQuestion || submitting) return
    const nextIndex = currentIndex + 1
    if (nextIndex >= session.total_questions) {
      // 最后一题跳过：直接结束本轮（没答的题不计分）
      void finishSession(session.id)
      return
    }
    setCurrentIndex(nextIndex)
    reportProgress(nextIndex)
    setSelectedOption(null)
    setTextAnswer("")
    setBlankAnswers([])
    setCustomAnswers({})
    setLastResult(null)
    setDeferredSaved(null)
    setReviewItems([])
    setQuestionStartTime(Date.now())
    attachments.clear()
    setMobilePane("question")
  }

  const quizStats = {
    total: questionListData?.total ?? selectedDocument?.questionCount ?? 0,
    answered: questionListData?.answered_count ?? 0,
    correct: questionListData?.correct_count ?? 0,
    wrong: questionListData?.wrong_count ?? 0,
    unknown: questionListData?.unknown_count ?? 0,
  }

  if (sessionIdFromUrl && session?.id !== sessionIdFromUrl) {
    return (
      <AppShell maxWidth={1180}>
        {sessionLoadError ? (
          <Alert variant="destructive">
            <AlertCircle className="size-4" />
            <AlertTitle>{sessionLoadError}</AlertTitle>
            <AlertDescription className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" onClick={() => setSessionLoadAttempt((attempt) => attempt + 1)}>重试</Button>
              <Button asChild size="sm" variant="secondary"><Link to="/practice">返回刷题</Link></Button>
            </AlertDescription>
          </Alert>
        ) : (
          <p role="status" className="py-4 text-small text-ink-soft">正在加载练习会话…</p>
        )}
      </AppShell>
    )
  }

  return (
    <AppShell maxWidth={1180}>
      {phase !== "quiz" ? (
        <PageHeader
          title="题库页"
          subtitle="按知识库文档浏览题目，选中后开始练习，答题时可随时使用 AI 辅导"
        >
          <Button variant="secondary" size="md" onClick={() => navigate("/library")}>
            返回资料
          </Button>
        </PageHeader>
      ) : (
        <div className="flex justify-end mb-1">
          <button
            type="button"
            onClick={() => navigate("/practice")}
            className="inline-flex items-center gap-1 text-small text-ink-soft hover:text-sea"
          >
            <ChevronLeft className="w-4 h-4" strokeWidth={2} />
            返回刷题
          </button>
        </div>
      )}

      {error && (
        <div className="mb-4 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-body text-danger">
          {error}
        </div>
      )}

      {genAlertDocName && (
        <div className="mb-4 rounded-lg border border-primary/30 bg-primary-soft px-4 py-3 flex items-center gap-3">
          <Loader2 className="w-5 h-5 animate-spin text-primary shrink-0" />
          <span className="text-body text-ink-primary">
            正在为「{genAlertDocName}」出题，请稍候…
          </span>
        </div>
      )}

      {phase === "setup" && (
        <>
          {loadingCollections ? (
            <div className="flex items-center justify-center py-16 text-ink-tertiary gap-2">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span>加载分区...</span>
            </div>
          ) : collections.length === 0 ? (
            <EmptyState
              icon={Brain}
              title="暂无知识库分区"
              description="请先在知识库上传学习区文档并等待分段完成"
              primaryAction={{ label: "去资料", onClick: () => navigate("/library") }}
            />
          ) : (
            <>
              {setupAlert && (
                <Alert className="mb-4 border-warning/30 bg-warning-soft text-ink-primary">
                  <AlertCircle className="text-warning" />
                  <AlertTitle>暂时无法开始练习</AlertTitle>
                  <AlertDescription className="text-ink-secondary">
                    {setupAlert}{" "}
                    <Link to="/library" className="text-primary hover:underline">
                      前往资料查看文档状态
                    </Link>
                  </AlertDescription>
                </Alert>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(300px,380px)] gap-6 min-h-[480px]">
                <KbDocBrowser
                  collections={collections}
                  selectedCollectionId={selectedCollectionId}
                  onCollectionChange={handleCollectionChange}
                  documents={documents}
                  loading={loadingDocuments}
                  selectedDocumentId={selectedDocumentId}
                  onDocumentSelect={handleDocumentSelect}
                  emptyTitle="该分区还没有文档"
                  emptyDescription="上传资料并完成分段后，可在此刷题练习"
                  emptyAction={{ label: "去资料", onClick: () => navigate("/library") }}
                />

                <div className="flex flex-col min-h-0">
                  {!selectedDocument ? (
                    <div className="bg-surface border-t border-line-light flex-1 flex items-center justify-center p-8">
                      <EmptyState
                        icon={FileText}
                        title="选择一份文档"
                        description="从左侧列表点击文档，查看题目进度与统计"
                        size="md"
                      />
                    </div>
                  ) : (
                    <div className="bg-surface border-t border-line-light flex flex-col flex-1 min-h-0 overflow-hidden">
                      <div className="px-5 py-4 border-b border-line-soft shrink-0">
                        <div className="text-body font-medium text-ink-primary truncate mb-2">
                          {selectedDocument.name}
                        </div>
                        <DocumentPipelineBadge
                          segment_status={selectedDocument.segment_status}
                          question_gen_status={selectedDocument.question_gen_status}
                          questionCount={selectedDocument.questionCount}
                          zone={selectedDocument.zone || selectedCollection?.zone}
                        />
                      </div>

                      {isLifeZone || selectedDocument.zone === "life" ? (
                        <div className="p-5 text-body text-ink-secondary">
                          生活区文档不支持刷题，请切换到学习区文档。
                        </div>
                      ) : (
                        <>
                          <div className="grid grid-cols-2 gap-3 p-4 border-b border-line-soft shrink-0">
                            <StatCard icon={FileText} label="题目" value={quizStats.total} tone="primary" />
                            <StatCard icon={CheckCircle2} label="已做" value={quizStats.answered} tone="info" />
                            <StatCard icon={CheckCircle2} label="正确" value={quizStats.correct} tone="success" />
                            <StatCard icon={HelpCircle} label="错误/不会" value={quizStats.wrong + quizStats.unknown} tone="warning" />
                          </div>

                          <div className="flex flex-wrap gap-2 px-4 py-3 border-b border-line-soft shrink-0">
                            <Button
                              variant="primary"
                              size="md"
                              onClick={handleStart}
                              disabled={!canStartQuiz}
                              title={
                                !docReadyForQuiz
                                  ? "请等待出题完成或先生成题目"
                                  : isLifeZone
                                    ? "生活区不支持练习"
                                    : undefined
                              }
                            >
                              {starting ? (
                                <Loader2 className="w-4 h-4 animate-spin" />
                              ) : (
                                <Play className="w-4 h-4" strokeWidth={2} />
                              )}
                              开始练习
                            </Button>
                            <Button
                              variant="secondary"
                              size="md"
                              onClick={() => setDeleteDialogOpen(true)}
                              disabled={!canDeleteQuestions}
                              title={!canDeleteQuestions ? "暂无题目可删除" : undefined}
                              className="text-danger hover:text-danger"
                            >
                              <Trash2 className="w-4 h-4" strokeWidth={2} />
                              删除题库
                            </Button>
                          </div>

                          {!docReadyForQuiz && (
                            <p className="px-4 py-2 text-caption text-ink-tertiary shrink-0">
                              {selectedDocument.segment_status === "processing"
                                ? "文档分段中，完成后可前往出题页生成题目。"
                                : "该文档尚无题目，请前往出题页按页生成。"}
                            </p>
                          )}

                          <div className="flex-1 min-h-0 flex flex-col p-4">
                            <div className="flex items-center justify-between mb-2 shrink-0">
                              <div className="text-small font-medium text-ink-primary">题目列表</div>
                              {loadingQuestions && (
                                <Loader2 className="w-4 h-4 animate-spin text-ink-tertiary" />
                              )}
                            </div>
                            <div className="relative mb-3 shrink-0">
                              <Search className="w-4 h-4 text-ink-tertiary absolute left-3 top-1/2 -translate-y-1/2" />
                              <input
                                type="text"
                                value={searchKeyword}
                                onChange={(e) => setSearchKeyword(e.target.value)}
                                placeholder="搜索题目（按题干关键词）"
                                className="w-full h-9 pl-9 pr-8 rounded-lg border border-line-soft bg-surface-soft text-small text-ink-primary placeholder:text-ink-tertiary focus:outline-none focus:ring-2 focus:ring-primary/30"
                              />
                              {searchKeyword && (
                                <button
                                  type="button"
                                  onClick={() => setSearchKeyword("")}
                                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-tertiary hover:text-ink-primary"
                                  aria-label="清除搜索"
                                >
                                  <X className="w-4 h-4" />
                                </button>
                              )}
                            </div>
                            {!loadingQuestions && questionListData && questionListData.questions.length > 0 ? (
                              <ul className="space-y-2 overflow-y-auto scroll-thin flex-1">
                                {questionListData.questions.map((q, i) => (
                                  <li key={q.id} className="flex items-start gap-2 text-small">
                                    <span className="text-ink-tertiary shrink-0 w-6">{i + 1}.</span>
                                    <MarkdownWithMath className="flex-1 line-clamp-2 text-small">
                                      {q.stem}
                                    </MarkdownWithMath>
                                    <QuestionStatusBadge
                                      status={q.user_answer_status}
                                      attemptCount={q.attempt_count}
                                    />
                                  </li>
                                ))}
                              </ul>
                            ) : !loadingQuestions && questionListData && searchKeyword.trim() ? (
                              <p className="text-caption text-ink-tertiary">没有匹配的题目</p>
                            ) : !loadingQuestions && docReadyForQuiz ? (
                              <p className="text-caption text-ink-tertiary">暂无题目详情</p>
                            ) : !loadingQuestions ? (
                              <p className="text-caption text-ink-tertiary">出题完成后可查看题目列表</p>
                            ) : null}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </>
      )}

      {phase === "quiz" && session && currentQuestion && (
        <div
          ref={tutorRail.containerRef}
          style={{ "--rail-w": `${tutorRail.width}px` } as CSSProperties}
          className={cn(
            "flex flex-col gap-3 md:grid md:gap-0 md:h-[calc(100dvh-9rem)] min-h-0",
            embedded && "h-[calc(100dvh-24px)] md:h-[calc(100dvh-24px)]",
            // 统一结算模式不需要辅导（没有即时反馈，问了也没意义），题目占满宽度
            embedded || (session.mode || "instant") === "deferred"
              ? "md:grid-cols-1"
              : aiRailSide === "left" ? "md:grid-cols-[var(--rail-w)_minmax(0,1fr)]" : "md:grid-cols-[minmax(0,1fr)_var(--rail-w)]",
          )}
          data-tip-doc={selectedDocumentId || undefined}
          data-tip-doc-name={selectedDocument?.name || undefined}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
        >
          {/* 手机：题目 / 辅导 二选一，避免「题目 + 420px 辅导」上下堆叠 */}
          {!embedded && (session.mode || "instant") !== "deferred" && (
            <div role="tablist" className="md:hidden flex items-center gap-1 rounded-full border border-line-light bg-paper-2 p-1 shrink-0">
              {([["question", "题目"], ["tutor", "辅导"]] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={mobilePane === key}
                  onClick={() => setMobilePane(key)}
                  className={cn(
                    "flex-1 h-8 min-h-[44px] lg:min-h-0 rounded-full text-caption font-medium transition-fine focus-ring",
                    mobilePane === key ? "bg-black/[0.06] dark:bg-white/[0.08] text-ink shadow-none" : "text-ink-soft",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <div
            className={cn(
              "bg-surface flex-col min-h-0 overflow-hidden",
              embedded && "flex-1",
              mobilePane === "question" ? "flex" : "hidden md:flex",
            )}
          >
            {/* 顶部答题细进度条 */}
            <div className="h-[3px] w-full bg-paper-2 shrink-0 overflow-hidden">
              <div
                className="h-full bg-sea-bright transition-[width] duration-300 ease-ease-out-expo"
                style={{
                  width: `${
                    session.total_questions > 0
                      ? Math.min(100, Math.round(((currentIndex + 1) / session.total_questions) * 100))
                      : 0
                  }%`,
                }}
              />
            </div>
            {/* 题目状态头（手机端上下两行防徽章竖向堆叠） */}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between px-4 sm:px-5 py-3 border-b border-line-light shrink-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <Badge variant="neutral" className="tabular-nums">
                  第 {currentIndex + 1} / {session.total_questions} 题
                </Badge>
                <Badge variant="primary" size="sm">
                  {QUESTION_TYPE_LABEL[currentQuestion.question_type] ||
                    currentQuestion.question_type}
                </Badge>
                {currentQuestion.material_id ? (
                  <Badge variant="neutral" size="sm">
                    材料题
                  </Badge>
                ) : null}
                {currentQuestion.source_type === "textbook" ? (
                  <Badge variant="success" size="sm" className="gap-1">
                    <BookOpen className="w-3 h-3" strokeWidth={2} />
                    课本原题
                  </Badge>
                ) : (
                  <Badge variant="warning" size="sm" className="gap-1">
                    <Sparkles className="w-3 h-3" strokeWidth={2} />
                    AI 出题
                  </Badge>
                )}
                <Badge variant="neutral" size="sm" title="本题用时" className="gap-1 tabular-nums">
                  <Clock className="w-3 h-3" strokeWidth={2} />
                  {formatDuration(elapsedSeconds)}
                </Badge>
                {(session.mode || "instant") === "deferred" ? (
                  <Badge variant="neutral" size="sm" title="答完最后一题才统一判题">
                    统一结算
                  </Badge>
                ) : null}
                <button
                  type="button"
                  onClick={toggleBlankRedo}
                  aria-pressed={blankRedo}
                  title="隐藏本题历史耗时与辅导提示，独立提交后再展开解析"
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-medium transition-colors border",
                    blankRedo
                      ? "bg-primary text-white border-primary"
                      : "bg-surface text-ink-secondary border-line-soft hover:bg-hover-soft",
                  )}
                >
                  <span className={cn("h-1.5 w-1.5 rounded-full", blankRedo ? "bg-white" : "bg-ink-disabled")} />
                  重做时隐藏历史作答
                </button>
              </div>
              <div className="flex items-center justify-between sm:justify-end gap-2 shrink-0 min-w-0">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handlePrev}
                  disabled={currentIndex <= 0}
                  title="回到上一题"
                  className="-ml-2 sm:ml-0"
                >
                  <ChevronLeft className="w-3.5 h-3.5" strokeWidth={2} />
                  上一题
                </Button>
                <span className="text-small text-ink-tertiary truncate max-w-[14rem] sm:max-w-[16rem]">
                  {selectedDocument?.name || session.title}
                </span>
              </div>
            </div>

            {/* 材料题也逐题作答：材料作为上下文挂在题目上方（可折叠），不再整组一次提交 */}
            <>
            {/* 题干滚动区：只滚动题目/反馈内容 */}
            <div className="flex-1 min-h-0 overflow-y-auto p-6 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {currentQuestion.material?.content ? (
                <details
                  key={currentQuestion.material_id || currentQuestion.question_id}
                  open
                  className="mb-5 rounded-lg border border-line-soft bg-paper-2/50"
                >
                  <summary className="flex cursor-pointer select-none items-center gap-2 px-4 py-2.5">
                    <Badge variant="neutral" size="sm">
                      {currentQuestion.material.kind === "cloze" ? "完形填空" : "阅读材料"}
                    </Badge>
                    <span className="text-small font-medium text-ink-primary truncate flex-1">
                      {currentQuestion.material.title || "材料"}
                    </span>
                    {currentQuestion.sub_index != null ? (
                      <span className="text-caption text-ink-tertiary shrink-0">
                        第 {currentQuestion.sub_index} 小题
                      </span>
                    ) : null}
                  </summary>
                  <div className="max-h-[45vh] overflow-y-auto scroll-thin px-4 pb-4 text-body text-ink leading-relaxed whitespace-pre-wrap break-words">
                    {currentQuestion.material.content}
                  </div>
                </details>
              ) : null}

              <QuizQuestionInput
                question={currentQuestion}
                selectedOption={selectedOption}
                textAnswer={textAnswer}
                blankAnswers={blankAnswers}
                customAnswers={customAnswers}
                lastResult={lastResult}
                submitting={submitting || Boolean(deferredSaved)}
                documentId={session?.document_id ?? null}
                onSelectOption={setSelectedOption}
                onTextAnswerChange={setTextAnswer}
                onBlankAnswersChange={setBlankAnswers}
                onCustomAnswersChange={setCustomAnswers}
              />

              {/* 插件扩展槽：英文题的发音按钮 / 生词 chip（无扩展时组件自己返回 null） */}
              <EntityExtensionsView extensions={currentQuestion.extensions} className="mt-3" />

              {lastResult && (
                <div className="mt-6">
                  <QuizAnswerFeedback
                    question={currentQuestion}
                    lastResult={lastResult}
                    documentId={session?.document_id ?? null}
                  />
                </div>
              )}
            </div>

            {/* 操作栏常驻：提交/下一题 不随内容滚出视口 */}
            <div className="shrink-0 border-t border-line-soft px-6 py-4 space-y-3">
              {attachments.items.length > 0 && (
                <AttachmentThumbnails items={attachments.items} onRemove={attachments.remove} />
              )}
              {attachments.error && <div className="text-small text-danger">{attachments.error}</div>}
              {!blankRedo &&
                currentQuestion.last_time_spent_seconds != null &&
                currentQuestion.last_time_spent_seconds > 0 && (
                  <p className="text-caption text-ink-tertiary">
                    上次本题用时 {formatDuration(currentQuestion.last_time_spent_seconds)}
                  </p>
                )}
              {deferredSaved ? (
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-small text-ink-secondary">
                    已记录，最后统一判题
                  </span>
                  <Button
                    variant="primary"
                    size="md"
                    onClick={() => {
                      const r = deferredSaved
                      setDeferredSaved(null)
                      void advanceOrFinish(r)
                    }}
                  >
                    下一题
                    <ChevronRight className="w-4 h-4" strokeWidth={2} />
                  </Button>
                </div>
              ) : !lastResult ? (
                <>
                  {isAiGradedQuestion(currentQuestion.question_type) &&
                    attachments.ids.length === 0 &&
                    !textAnswer.trim() && (
                      <p className="text-caption text-ink-tertiary">
                        主观题可以直接拍下解答过程，不用打字 —— 拍完点「提交答案」即自动判分。
                      </p>
                    )}
                <div className="flex flex-wrap items-center gap-3">
                  {/* 拍照/附件只在「图片真能被读懂」的题型出现：
                      选择题走字符串匹配，传了图也判不了（只会判错），所以不给入口 */}
                  {isAiGradedQuestion(currentQuestion.question_type) && (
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
                    onClick={handleSubmitAnswer}
                    disabled={
                      submitting ||
                      (!canSubmitAnswer(
                        currentQuestion.question_type,
                        selectedOption,
                        textAnswer,
                        blankAnswers,
                        customAnswers
                      ) &&
                        attachments.ids.length === 0)
                    }
                  >
                    {getSubmitButtonLabel(submitting, currentQuestion.question_type)}
                  </Button>
                  <Button variant="secondary" size="md" onClick={handleUnknown} disabled={submitting}>
                    <HelpCircle className="w-4 h-4" strokeWidth={2} />
                    我不会
                  </Button>
                  <Button variant="ghost" size="md" onClick={handleSkip} disabled={submitting}>
                    <SkipForward className="w-4 h-4" strokeWidth={2} />
                    跳过
                  </Button>
                </div>
                </>
              ) : (
                <QuizAnswerFeedbackActions
                  question={currentQuestion}
                  lastResult={lastResult}
                  submitting={submitting}
                  onNext={handleNextAfterReview}
                  onAiReview={handleAiReview}
                  onMarkUnknown={handleMarkAsUnknown}
                />
              )}
            </div>
            </>
          </div>

          {!embedded && (session.mode || "instant") !== "deferred" && (
            <div
              className={cn(
                "relative flex-col min-h-0 overflow-hidden md:overflow-visible md:border-line-light",
                !tutorRail.dragging && "transition-[opacity,transform] [transition-duration:220ms] ease-fluid",
                aiRailSide === "left" ? "md:order-first md:border-r" : "md:border-l",
                mobilePane === "tutor" ? "flex h-[65dvh] md:h-full" : "hidden md:flex md:h-full",
              )}
            >
              <RailResizeHandle rail={tutorRail} side={aiRailSide} />
              {blankRedo && !lastResult && !revealedIds[currentQuestion.question_id] ? (
                <div className="flex flex-1 flex-col items-center justify-center bg-surface px-6 py-8 text-center">
                  <p className="text-[14px] font-medium text-ink-primary">已隐藏历史作答</p>
                  <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-secondary">
                    已隐藏本题历史辅导与提示，方便独立作答。提交答案后将自动展开解析。
                  </p>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="mt-4"
                    onClick={() =>
                      setRevealedIds((prev) => ({ ...prev, [currentQuestion.question_id]: true }))
                    }
                  >
                    展开历史辅导
                  </Button>
                </div>
              ) : null}
              <TutorPanel
                ref={tutorPanelRef}
                key={`${session.id}:${currentQuestion.question_id}`}
                questionId={currentQuestion.question_id}
                quizSessionId={session.id}
                className={cn(
                  "flex-1 min-h-0",
                  blankRedo && !lastResult && !revealedIds[currentQuestion.question_id] && "hidden",
                )}
              />
            </div>
          )}
        </div>
      )}
      {phase === "quiz" && reviewItems.length > 0 && (!blankRedo || !!lastResult) && (
        <div className="mt-4 border-t border-line-light pt-3">
          <button
            type="button"
            onClick={() => setReviewOpen((v) => !v)}
            aria-expanded={reviewOpen}
            className="w-full flex items-center gap-2 px-4 py-3 text-left"
          >
            <span className="text-card-title font-semibold text-ink-primary">本题回顾</span>
            <span className="text-caption text-ink-soft">{reviewItems.length} 道</span>
            <span className="ml-auto text-caption text-ink-soft">
              {reviewOpen ? "收起" : "展开"}
            </span>
            <ChevronDown
              className={cn(
                "w-4 h-4 text-ink-soft shrink-0 transition-transform",
                reviewOpen && "rotate-180",
              )}
              strokeWidth={2}
            />
          </button>
          {reviewOpen && (
            <div className="px-4 pb-4">
              <QuizReviewPanel items={reviewItems} />
            </div>
          )}
        </div>
      )}

      {phase === "done" && session && (
        <div className="space-y-6">
          <div className="bg-surface border-t border-line-light p-6 text-center">
            <CheckCircle2 className="w-12 h-12 text-success mx-auto mb-3" strokeWidth={1.5} />
            <div className="text-card-title font-semibold text-ink-primary mb-2">本轮练习完成</div>
            {resultsSummary && (
              <div className="flex items-center justify-center gap-6 text-body text-ink-secondary flex-wrap">
                <span>正确 {resultsSummary.correct}</span>
                {resultsSummary.partial > 0 && <span>部分正确 {resultsSummary.partial}</span>}
                <span>错误 {resultsSummary.wrong}</span>
                <span>我不会 {resultsSummary.unknown}</span>
                {resultsSummary.unanswered > 0 && <span>未作答 {resultsSummary.unanswered}</span>}
                {resultsSummary.totalTime != null && resultsSummary.totalTime > 0 && (
                  <span>本次用时 {formatDuration(resultsSummary.totalTime)}</span>
                )}
              </div>
            )}
            {resultsSummary && resultsSummary.correct + resultsSummary.wrong > 0 && (
              <QuizSyncLine key={session.id} sessionId={session.id} />
            )}
            <div className="mt-4 flex justify-center gap-3">
              <Button variant="secondary" size="md" onClick={() => {
                if (sessionIdFromUrl) {
                  const params = new URLSearchParams(searchParams)
                  params.delete("session_id")
                  setSearchParams(params, { replace: true })
                } else {
                  setPhase("setup")
                }
              }}>
                <ChevronLeft className="w-4 h-4" />
                返回文档列表
              </Button>
            </div>
          </div>

          {reviewItems.length > 0 && (
            <div className="bg-surface border-t border-line-light p-5">
              <div className="text-card-title font-semibold text-ink-primary mb-4">错题汇总</div>
              <QuizReviewPanel items={reviewItems} />
            </div>
          )}
        </div>
      )}

      <AlertDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          if (!open && !deletingQuestions) setDeleteDialogOpen(false)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除题库？</AlertDialogTitle>
            <AlertDialogDescription>
              将删除「{selectedDocument?.name}」下的全部题目引用（共{" "}
              {questionListData?.total ?? selectedDocument?.questionCount ?? 0}{" "}
              题）。答题历史记录会保留，全局题目不会被删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingQuestions}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                void handleDeleteQuestions()
              }}
              disabled={deletingQuestions}
              className="bg-danger text-white hover:bg-danger/90"
            >
              {deletingQuestions ? "删除中..." : "删除题库"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <StreakCelebrationDialog
        open={streakDialog.open}
        streak={streakDialog.streak}
        onClose={() => setStreakDialog((s) => ({ ...s, open: false }))}
      />
    </AppShell>
  )
}
