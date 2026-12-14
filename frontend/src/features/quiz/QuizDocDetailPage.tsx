import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  Flame,
  HelpCircle,
  Loader2,
  MoreHorizontal,
  Play,
  XCircle,
  RefreshCw,
  BarChart3,
  ListTree,
  ListChecks,
  PenLine,
  Trash2,
} from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { StatCard } from "@/components/ui/stat-card"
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Checkbox } from "@/components/ui/checkbox"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { ChapterMindMap } from "@/components/blocks/ChapterMindMap"
import { QuestionGenJobsBanner } from "./QuestionGenJobsBanner"
import { QuizStartDialog } from "./QuizStartDialog"
import { questionsApi, quizApi, analyticsApi, kbApi, getThumbnailUrl, studyPlanApi, authApi } from "@/lib/api"
import { isSyncSuspended, reportSyncFailure } from "@/lib/syncFailure"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { accuracyPercent, formatAccuracy, splitTagLabels } from "@/lib/utils"
import { useKbDocuments } from "@/hooks/useKbDocuments"
import type { KnowledgeDoc, LearningPathChapter, LearningPathResult, Question, QuestionGenJob, QuestionListResult, QuizSession, TagStatsResult } from "@/types"
import { toast } from "sonner"

const TYPE_LABEL: Record<string, string> = {
  single_choice: "单选题",
  multiple_choice: "多选题",
  fill_blank: "填空题",
  short_answer: "简答题",
  application: "应用题",
  custom: "自定义题",
}

function splitKeyPoints(points: string[] | undefined): string[] {
  const out: string[] = []
  for (const raw of points || []) {
    const s = String(raw).trim()
    if (!s) continue
    const parts: string[] = []
    let buf = ""
    let depth = 0
    for (const ch of s) {
      if (ch === "（" || ch === "(") {
        depth += 1
        buf += ch
      } else if (ch === "）" || ch === ")") {
        depth = Math.max(0, depth - 1)
        buf += ch
      } else if (depth === 0 && /[、，,;；]/.test(ch)) {
        const t = buf.trim()
        if (t) parts.push(t)
        buf = ""
      } else {
        buf += ch
      }
    }
    const last = buf.trim()
    if (last) parts.push(last)
    out.push(...parts)
  }
  return out
}

export function QuizDocDetailPage() {
  const { docId } = useParams<{ docId: string }>()
  const navigate = useNavigate()
  const { documents, loadingDocuments, updateDocument } = useKbDocuments({ preferZone: "study" })

  const [questionData, setQuestionData] = useState<QuestionListResult | null>(null)
  const [loadingQuestions, setLoadingQuestions] = useState(false)
  const [tagStats, setTagStats] = useState<TagStatsResult | null>(null)
  const [loadingTagStats, setLoadingTagStats] = useState(false)
  const [activeSession, setActiveSession] = useState<QuizSession | null>(null)
  const [startOpen, setStartOpen] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [learningPath, setLearningPath] = useState<LearningPathResult | null>(null)
  const [loadingPath, setLoadingPath] = useState(false)
  const [generatingPath, setGeneratingPath] = useState(false)
  const pathPollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const [genJobs, setGenJobs] = useState<QuestionGenJob[]>([])
  const [expandedChapter, setExpandedChapter] = useState<number | null>(null)
  const [chapterView, setChapterView] = useState<"list" | "map">("list")
  const [startingChapter, setStartingChapter] = useState<string | null>(null)
  const [startingStudyPlan, setStartingStudyPlan] = useState<string | null>(null)
  const [chapterLearnFilter, setChapterLearnFilter] = useState<"all" | "unread" | "read">("all")
  const wasGeneratingRef = useRef(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [reparseOpen, setReparseOpen] = useState(false)
  const [reparseForce, setReparseForce] = useState(false)
  const [reparsing, setReparsing] = useState(false)
  const [reparseError, setReparseError] = useState<string | null>(null)
  /** 重新提取目录（重跑目录 Agent，和「重新解析 PDF」是两件事） */
  const [reparseTocOpen, setReparseTocOpen] = useState(false)
  const [failedCoverId, setFailedCoverId] = useState<string | null>(null)

  const docFromList = useMemo(() => documents.find((d) => d.id === docId), [documents, docId])
  const [fallbackDoc, setFallbackDoc] = useState<KnowledgeDoc | null>(null)
  const doc = docFromList || fallbackDoc

  useEffect(() => {
    if (docId && doc?.material_kind === "exam_paper") {
      navigate(`/exam-papers/${encodeURIComponent(docId)}`, { replace: true })
    }
  }, [doc?.material_kind, docId, navigate])

  useEffect(() => {
    if (!docId || docFromList) {
      setFallbackDoc(null)
      return
    }
    let cancelled = false
    kbApi
      .getDocumentContent(docId, { metaOnly: true })
      .then((meta) => {
        if (cancelled) return
        setFallbackDoc({
          id: docId,
          name: meta.file_name || docId,
          type: (meta.file_type as KnowledgeDoc["type"]) || "txt",
          tags: [],
          status: "indexed",
          wordCount: 0,
          updatedAt: "—",
        })
      })
      .catch(() => {
        if (!cancelled) setFallbackDoc(null)
      })
    return () => {
      cancelled = true
    }
  }, [docId, docFromList])

  // 加载题目统计
  const loadQuestionData = useCallback(async () => {
    if (!docId) return
    setLoadingQuestions(true)
    try {
      const res = await questionsApi.list({ document_id: docId })
      setQuestionData(res as QuestionListResult)
    } catch {
      setQuestionData(null)
    } finally {
      setLoadingQuestions(false)
    }
  }, [docId])

  useEffect(() => { loadQuestionData() }, [loadQuestionData])

  // 打开资料时按需拉这本书的向量（本地已有会自动跳过）。
  // 向量体积大，不放进登录全量 pull；换设备后第一次打开这本书才补一次。
  useEffect(() => {
    if (!docId) return
    // 云端没有同步接口时直接跳过（否则每打开一本书都留一条失败请求）
    if (isSyncSuspended()) return
    void authApi.zhixuPullVectors(docId).catch((err) => {
      // 未登录 zhixu 是正常状态，不会走到这里；走到这里要让用户知道同步没通
      reportSyncFailure(err)
    })
  }, [docId])

  useEffect(() => {
    if (!docId) return
    let cancelled = false
    const tick = async () => {
      try {
        const res = await questionsApi.listJobs()
        if (cancelled) return
        const jobs = (res.jobs || []).filter((j) => j.document_id === docId)
        setGenJobs(jobs)
        const running = jobs.length > 0
        if (running) {
          wasGeneratingRef.current = true
          updateDocument(docId, { question_gen_status: "processing" })
        } else if (wasGeneratingRef.current) {
          wasGeneratingRef.current = false
          updateDocument(docId, { question_gen_status: "completed" })
          void loadQuestionData()
        }
      } catch {
        if (!cancelled) setGenJobs([])
      }
    }
    void tick()
    const timer = window.setInterval(tick, 2500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [docId, loadQuestionData, updateDocument])

  // 加载 tag 分析（限定到当前文档）
  useEffect(() => {
    if (!docId) return
    setLoadingTagStats(true)
    analyticsApi.getTagStats(docId)
      .then(setTagStats)
      .catch(() => setTagStats(null))
      .finally(() => setLoadingTagStats(false))
  }, [docId])

  // 检查是否有未完成的会话
  useEffect(() => {
    if (!docId) return
    quizApi.getRecentActiveSession(docId)
      .then((s) => setActiveSession(s as QuizSession | null))
      .catch(() => setActiveSession(null))
  }, [docId])

  const stopPathPoll = () => {
    if (pathPollRef.current) {
      clearInterval(pathPollRef.current)
      pathPollRef.current = null
    }
  }

  /** 重新提取目录：先确认，再重跑目录 Agent（章节 id 会换，题目/计划会尽量迁移） */
  const handleReparseToc = async () => {
    if (!docId) return
    setReparseTocOpen(false)
    setGeneratingPath(true)
    try {
      const started = await kbApi.generateLearningPath(docId)
      setLearningPath(started)
    } catch (err: unknown) {
      setGeneratingPath(false)
      toast.error(err instanceof Error ? err.message : "重新提取目录失败")
    }
  }

  useEffect(() => {
    if (!docId) return
    let cancelled = false
    setLearningPath(null)
    setGeneratingPath(false)
    setLoadingPath(true)

    const run = async () => {
      try {
        const res = await kbApi.getLearningPath(docId)
        if (cancelled) return
        setLearningPath(res)
        if (!res.chapters?.length) {
          setGeneratingPath(true)
          try {
            const started = await kbApi.generateLearningPath(docId)
            if (!cancelled) setLearningPath(started)
          } catch {
            if (!cancelled) setGeneratingPath(false)
          }
        }
      } catch {
        if (!cancelled) setLearningPath(null)
      } finally {
        if (!cancelled) setLoadingPath(false)
      }
    }
    void run()
    return () => {
      cancelled = true
      stopPathPoll()
    }
  }, [docId])

  // 打开书本目录页先和云端对一次账：拉 documents / 目录 / 分段。
  // 云端更新 → 写回本地并刷新；本地更新 → 后端把本地版本反向入队推上去。
  // 节流 30 秒（同一组表来回切页面不会打爆接口）。
  usePageSync(["documents", "document_learning_paths", "document_segments"])
  useEffect(
    () =>
      onPageSynced(({ tables }) => {
        if (!docId) return
        if (
          tables.includes("document_learning_paths") ||
          tables.includes("documents")
        ) {
          kbApi
            .getLearningPath(docId)
            .then((res) => setLearningPath(res))
            .catch(() => {})
        }
      }),
    [docId],
  )

  useEffect(() => {
    const pending = generatingPath || learningPath?.status === "pending"
    const hasChapters = (learningPath?.chapters?.length ?? 0) > 0
    if (!docId || !pending || hasChapters) {
      if (hasChapters) setGeneratingPath(false)
      return
    }
    stopPathPoll()
    pathPollRef.current = setInterval(() => {
      kbApi.getLearningPath(docId)
        .then((res) => {
          setLearningPath(res)
          if (res.chapters?.length || res.status === "generated" || res.status === "failed") {
            stopPathPoll()
            setGeneratingPath(false)
          }
        })
        .catch(() => {})
    }, 3000)
    return () => stopPathPoll()
  }, [docId, generatingPath, learningPath?.status, learningPath?.chapters?.length])

  const questionsByChapter = useMemo(() => {
    const map = new Map<string, Question[]>()
    for (const q of questionData?.questions || []) {
      const cid = (q.chapter_id || "").trim()
      if (!cid) continue
      const list = map.get(cid) || []
      if (!list.some((item) => item.id === q.id)) list.push(q)
      map.set(cid, list)
    }
    return map
  }, [questionData])

  const handleStartDialog = async (body: Record<string, unknown>) => {
    if (!docId) return
    setStarting(true)
    setError(null)
    try {
      const res = await quizApi.createSession(
        body as Parameters<typeof quizApi.createSession>[0],
      )
      const session = res as QuizSession
      setStartOpen(false)
      navigate(`/quiz/session?session_id=${session.id}`)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "开始刷题失败")
    } finally {
      setStarting(false)
    }
  }

  const handleStartChapter = async (ch: LearningPathChapter) => {
    if (!docId || !ch.id) return
    if (!(questionsByChapter.get(ch.id) || []).length) {
      toast.error("这一章还没有题目")
      return
    }
    setStartingChapter(ch.id)
    setError(null)
    try {
      const res = await quizApi.createSession({
        document_id: docId,
        chapter_id: ch.id,
        sort: "type",
        title: ch.title || "本章练习",
      })
      const session = res as QuizSession
      navigate(`/quiz/session?session_id=${session.id}`)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "开始练习失败")
    } finally {
      setStartingChapter(null)
    }
  }

  /** 学习这一章：让 Agent 把本章知识点和题目编排成关卡，进学习关卡页 */
  const handleStartStudyPlan = async (ch: LearningPathChapter) => {
    if (!docId || !ch.id) return
    setStartingStudyPlan(ch.id)
    setError(null)
    try {
      const plan = await studyPlanApi.create(docId, ch.id)
      navigate(`/study/chapter/${encodeURIComponent(plan.id)}`)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "开始学习失败")
    } finally {
      setStartingStudyPlan(null)
    }
  }

  const handleResume = async () => {
    if (!activeSession) return
    navigate(`/quiz/session?session_id=${activeSession.id}`)
  }

  const [exporting, setExporting] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [includeOriginal, setIncludeOriginal] = useState(false)

  const handleExport = async () => {
    if (!docId || exporting) return
    setExporting(true)
    try {
      await kbApi.exportPackage(docId, doc?.name, { includeOriginal })
      setExportOpen(false)
      toast.success(
        includeOriginal
          ? "书本包已下载（含分页、题库与原文件），对方导入后可恢复"
          : "书本包已下载（含分页与题库），对方导入后可恢复；未包含原 PDF/文件"
      )
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "导出失败")
    } finally {
      setExporting(false)
    }
  }

  const handleConfirmDelete = async () => {
    if (!docId || deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await kbApi.deleteDocument(docId)
      toast.success("资料已删除")
      navigate("/library", { replace: true })
    } catch (err: unknown) {
      setDeleteError(err instanceof Error ? err.message : "删除失败，请稍后重试")
    } finally {
      setDeleting(false)
    }
  }

  const handleConfirmReparse = async () => {
    if (!docId || reparsing) return
    setReparsing(true)
    setReparseError(null)
    try {
      await kbApi.reparseDocument(docId, reparseForce)
      setReparseOpen(false)
      toast.success("已触发重新解析，稍后刷新查看")
    } catch (err: unknown) {
      setReparseError(err instanceof Error ? err.message : "触发重新解析失败")
    } finally {
      setReparsing(false)
    }
  }

  const stats = useMemo(() => {
    if (!questionData) return null
    return {
      total: questionData.total ?? 0,
      answered: questionData.answered_count ?? 0,
      correct: questionData.correct_count ?? 0,
      wrong: questionData.wrong_count ?? 0,
      unknown: questionData.unknown_count ?? 0,
      bestStreak: questionData.best_streak ?? 0,
    }
  }, [questionData])

  const tocKeyPoints = useMemo(() => {
    const seen = new Set<string>()
    const points: string[] = []
    for (const ch of learningPath?.chapters || []) {
      for (const p of splitKeyPoints(ch.key_points)) {
        if (seen.has(p)) continue
        seen.add(p)
        points.push(p)
      }
    }
    return points
  }, [learningPath])

  const chapterLearnStats = useMemo(() => {
    const chapters = learningPath?.chapters || []
    const read = chapters.filter((c) => c.learned).length
    return { total: chapters.length, read, unread: Math.max(0, chapters.length - read) }
  }, [learningPath])

  const visibleChapters = useMemo(() => {
    const chapters = learningPath?.chapters || []
    if (chapterLearnFilter === "read") return chapters.filter((c) => c.learned)
    if (chapterLearnFilter === "unread") return chapters.filter((c) => !c.learned)
    return chapters
  }, [learningPath, chapterLearnFilter])

  const accuracy = stats && stats.answered > 0 ? Math.round((stats.correct / stats.answered) * 100) : null
  const progress = stats && stats.total > 0 ? Math.round((stats.answered / stats.total) * 100) : 0

  if (loadingDocuments) {
    return (
      <AppShell>
        <div className="flex items-center justify-center py-20 text-ink-tertiary gap-2">
          <Loader2 className="w-5 h-5 animate-spin" /><span>加载文档...</span>
        </div>
      </AppShell>
    )
  }

  if (!doc) {
    return (
      <AppShell>
        <div className="max-w-4xl mx-auto py-10">
          <Button variant="ghost" size="md" onClick={() => navigate("/library")}><ArrowLeft className="w-4 h-4" />返回资料</Button>
          <EmptyState icon={FileText} title="文档不存在" description="未找到该文档，可能已被删除"
            primaryAction={{ label: "返回资料", onClick: () => navigate("/library") }} />
        </div>
      </AppShell>
    )
  }

  const hasQuestions = (questionData?.total ?? doc.questionCount ?? 0) > 0
  const allTags = tagStats?.by_tag ?? []
  const answeredTags = allTags.filter(t => t.total_attempts > 0)
  const questionTagLabels = [...new Set(allTags.flatMap((t) => splitTagLabels(t.tag)))]
  const typeStats = tagStats?.by_question_type ?? []
  const startTags =
    questionTagLabels.length > 0
      ? questionTagLabels
      : [...new Set((questionData?.questions || []).flatMap((q) => q.tags || []))]

  return (
    <AppShell maxWidth={1100}>
      {/* 顶部导航 */}
      <div className="flex flex-wrap items-center gap-2 md:gap-3 mb-4 md:mb-6 short:mb-4">
        <Button variant="ghost" size="md" onClick={() => navigate("/library")}>
          <ArrowLeft className="w-4 h-4" />返回
        </Button>
        {/* 手机：只留「阅读 / 查看题目」，「重新解析 / 导出 / 删除」收进 ⋯ */}
        <div className="hidden md:block md:flex-1" />
        <Button variant="secondary" size="md" onClick={() => navigate(`/companion/doc/${doc.id}`)}>
          <BookOpen className="w-4 h-4 mr-2" />
          阅读
        </Button>
        <Button
          variant="secondary"
          size="md"
          onClick={() => navigate(`/quiz/doc/${doc.id}/questions`)}
          disabled={!hasQuestions && !loadingQuestions}
        >
          <ListChecks className="w-4 h-4 mr-2" />
          查看题目
        </Button>

        {/* 桌面端：三个次要操作直接铺开 */}
        <div className="hidden md:flex items-center gap-2 md:gap-3">
          <Button
            variant="secondary"
            size="md"
            onClick={() => {
              setReparseError(null)
              setReparseForce(false)
              setReparseOpen(true)
            }}
          >
            <RefreshCw className="w-4 h-4 mr-2" />
            重新解析
          </Button>
          <Button
            variant="secondary"
            size="md"
            onClick={() => {
              setIncludeOriginal(false)
              setExportOpen(true)
            }}
            disabled={exporting}
          >
            {exporting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Download className="w-4 h-4 mr-2" />}
            导出书本包
          </Button>
          <Button
            variant="secondary"
            size="md"
            onClick={() => {
              setDeleteError(null)
              setDeleteOpen(true)
            }}
            className="text-danger hover:text-danger"
          >
            <Trash2 className="w-4 h-4 mr-2" />
            删除
          </Button>
        </div>

        {/* 手机端：折叠菜单 */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="secondary" size="md" className="md:hidden" aria-label="更多操作">
              <MoreHorizontal className="w-4 h-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem
              onSelect={() => {
                setReparseError(null)
                setReparseForce(false)
                setReparseOpen(true)
              }}
            >
              <RefreshCw className="w-4 h-4 mr-2" />
              重新解析
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setIncludeOriginal(false)
                setExportOpen(true)
              }}
              disabled={exporting}
            >
              <Download className="w-4 h-4 mr-2" />
              导出书本包
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setDeleteError(null)
                setDeleteOpen(true)
              }}
              className="text-danger focus:text-danger"
            >
              <Trash2 className="w-4 h-4 mr-2" />
              删除
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {error && (
        <div className="mb-4 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-body text-danger">{error}</div>
      )}
      {genJobs.length > 0 && (
        <div className="mb-4">
          <QuestionGenJobsBanner jobs={genJobs} />
        </div>
      )}

      {/* ── 上部分：封面 + 统计 + 刷题入口（一屏适配，选择器与按钮同屏可见） ── */}
      <div className="grid grid-cols-1 md:grid-cols-[minmax(0,240px)_minmax(0,1fr)] gap-6 md:gap-8 mb-8 short:mb-6">
        {/* 左侧：封面 */}
        <div className="space-y-3">
          <div className="aspect-[3/4] max-h-[340px] short:max-h-[300px] rounded-xl overflow-hidden border border-line-soft bg-gradient-to-br from-primary/10 to-surface-soft shadow-xs flex items-center justify-center">
            {failedCoverId === doc.id ? (
              <div className="flex flex-col items-center gap-2 px-4 text-center text-ink-tertiary">
                <FileText className="w-12 h-12" strokeWidth={1.5} />
                <span className="text-caption line-clamp-3">{doc.name}</span>
              </div>
            ) : (
              <img
                src={getThumbnailUrl(doc.id)}
                alt={doc.name}
                className="w-full h-full object-cover"
                onError={() => setFailedCoverId(doc.id)}
              />
            )}
          </div>
          <div>
            <h1 className="text-card-title font-semibold text-ink-primary mb-1">{doc.name}</h1>
            <div className="flex flex-wrap gap-2">
              <Badge
                variant={
                  (doc.question_gen_status === "processing" || genJobs.length > 0)
                    ? "warning"
                    : hasQuestions
                      ? "success"
                      : "neutral"
                }
                size="sm"
              >
                {(doc.question_gen_status === "processing" || genJobs.length > 0)
                  ? "出题中"
                  : hasQuestions
                    ? "可刷题"
                    : "未出题"}
              </Badge>
              {doc.type && <Badge variant="primary" size="sm">{doc.type.toUpperCase()}</Badge>}
            </div>
          </div>
          {stats && stats.total > 0 && (
            <div className="bg-surface border border-line-light rounded-2xl shadow-card p-4 text-center">
              <div className="relative w-24 h-24 mx-auto mb-2">
                <svg className="w-24 h-24 -rotate-90" viewBox="0 0 120 120">
                  <circle cx="60" cy="60" r="52" fill="none" stroke="var(--color-line-soft)" strokeWidth="8" />
                  <circle cx="60" cy="60" r="52" fill="none" stroke="var(--color-primary)" strokeWidth="8"
                    strokeDasharray={`${(progress / 100) * 326.7} 326.7`} strokeLinecap="round" className="transition-all duration-500" />
                </svg>
                <div className="absolute inset-0 flex items-center justify-center">
                  <span className="text-card-title font-bold text-primary">{progress}%</span>
                </div>
              </div>
              <div className="text-small text-ink-secondary">已完成 {stats.answered}/{stats.total} 题</div>
            </div>
          )}
        </div>

        {/* 右侧：统计 + 操作 */}
        <div className="space-y-4">
          {loadingQuestions ? (
            <div className="flex items-center gap-2 text-ink-tertiary py-4">
              <Loader2 className="w-4 h-4 animate-spin" /><span className="text-small">加载统计数据...</span>
            </div>
          ) : stats ? (
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => navigate(`/quiz/doc/${doc.id}/questions`)}
                className="text-left rounded-2xl focus-ring"
              >
                <StatCard icon={FileText} label="总题数" value={stats.total} hint="点击查看题目" tone="primary" />
              </button>
              <StatCard icon={CheckCircle2} label="正确" value={stats.correct} tone="success" />
              <StatCard icon={XCircle} label="错误" value={stats.wrong} tone="warning" />
              <StatCard icon={HelpCircle} label="不会" value={stats.unknown} tone="warning" />
              <StatCard icon={Flame} label="最高连对" value={stats.bestStreak} tone="warning" />
            </div>
          ) : <p className="text-body text-ink-tertiary">暂无题目数据</p>}

          {accuracy !== null && (
            <div className="bg-surface-soft rounded-lg px-4 py-3 border border-line-soft">
              <div className="flex items-center gap-2 text-body text-ink-primary">
                <BarChart3 className="w-4 h-4 text-primary" /><span>正确率</span>
                <span className="font-semibold text-primary">{accuracy}%</span>
                <Badge variant={accuracy >= 80 ? "success" : accuracy >= 60 ? "warning" : "neutral"} size="sm">
                  {accuracy >= 80 ? "良好" : accuracy >= 60 ? "待加强" : "需努力"}
                </Badge>
              </div>
            </div>
          )}

          {/* 刷题 + 出题：同一列垂直并排（出题固定在刷题下方） */}
          <div className="space-y-3">
            {hasQuestions ? (
              <>
                <Button
                  variant="primary"
                  size="lg"
                  className="w-full"
                  disabled={starting || loadingQuestions || startingChapter !== null}
                  onClick={() => setStartOpen(true)}
                >
                  {starting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Play className="w-4 h-4" strokeWidth={2} />
                  )}
                  刷题
                </Button>
                <p className="text-caption text-ink-tertiary text-center">
                  按章节 / 题型 / 难度 / 数量自选
                  {activeSession ? " · 有未完成的练习可在浮窗里继续" : ""}
                </p>
              </>
            ) : (
              <div className="bg-surface border border-line-light rounded-2xl shadow-card p-5 text-center">
                {doc.question_gen_status === "processing" || genJobs.length > 0 ? (
                  <div className="flex items-center justify-center gap-2 text-ink-tertiary">
                    <Loader2 className="w-4 h-4 animate-spin" /><span>文档正在出题中，请稍后再来</span>
                  </div>
                ) : <p className="text-body text-ink-tertiary">该文档暂无题目</p>}
              </div>
            )}

            <Button
              variant="secondary"
              size="lg"
              className="w-full"
              onClick={() => navigate(`/question-gen/doc/${doc.id}`)}
            >
              <PenLine className="w-4 h-4 mr-2" />
              出题
            </Button>

            <QuizStartDialog
              open={startOpen}
              onOpenChange={setStartOpen}
              questions={questionData?.questions || []}
              chapters={learningPath?.chapters}
              availableTags={startTags}
              subject={doc?.name}
              activeSession={activeSession}
              onResume={() => {
                setStartOpen(false)
                void handleResume()
              }}
              starting={starting}
              scope={{ documentId: docId, title: doc?.name ? `${doc.name} · 刷题` : undefined }}
              onStart={(body) => void handleStartDialog(body)}
            />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-8 short:mb-6">
        <div className="min-w-0 flex flex-col">
          <SectionHeader
            title="书本目录"
            subtitle={
              learningPath?.title
                ? `「${learningPath.title}」· 学习过 ${chapterLearnStats.read} / 未学 ${chapterLearnStats.unread}（打完这一章的关卡就算学习过）`
                : `学习过 ${chapterLearnStats.read} / 未学 ${chapterLearnStats.unread}（打完这一章的关卡就算学习过）`
            }
            onTitleClick={
              (learningPath?.chapters?.length ?? 0) > 0
                ? () => setChapterView((v) => (v === "list" ? "map" : "list"))
                : undefined
            }
            titleHint={
              (learningPath?.chapters?.length ?? 0) > 0
                ? chapterView === "list"
                  ? "展开思维导图 →"
                  : "← 返回目录"
                : undefined
            }
          >
            <Button
              variant="secondary"
              size="sm"
              onClick={() => navigate(`/study/workspace/${encodeURIComponent(docId || "")}`)}
            >
              <BookOpen className="w-4 h-4" />
              学习工作台
            </Button>
            {/* 重新提取：会重跑目录 Agent、换掉章节 id。题目和学习计划会按
                「标题归一化」迁过去（migrate_question_chapters / migrate_study_plans），
                但迁不动的会留在旧 id 上 —— 所以先弹确认，别让人误点。 */}
            {(learningPath?.chapters?.length ?? 0) > 0 && (
              <Button
                variant="ghost"
                size="sm"
                disabled={generatingPath || learningPath?.status === "pending"}
                onClick={() => setReparseTocOpen(true)}
                title="重新梳理章节（题目和进度会尽量保留）"
              >
                {generatingPath || learningPath?.status === "pending" ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <RefreshCw className="w-4 h-4" />
                )}
                重新提取
              </Button>
            )}
          </SectionHeader>

          {loadingPath && !learningPath ? (
            <Card className="p-6 flex items-center justify-center gap-2 text-ink-tertiary">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span className="text-small">加载目录...</span>
            </Card>
          ) : (learningPath?.chapters?.length ?? 0) > 0 ? (
            chapterView === "map" ? (
              <Card className="overflow-hidden">
                <ChapterMindMap
                  chapters={learningPath!.chapters}
                  title={learningPath!.title}
                  className="max-h-[420px]"
                />
              </Card>
            ) : (
            <Card className="p-4">
              <div className="mb-3">
                <div role="tablist" className="inline-flex w-fit max-w-full overflow-x-auto items-center gap-0.5 rounded-full border border-line-light bg-paper-2 p-1">
                  {(
                    [
                      { key: "all", label: `全部 ${chapterLearnStats.total}` },
                      { key: "unread", label: `未学 ${chapterLearnStats.unread}` },
                      { key: "read", label: `学习过 ${chapterLearnStats.read}` },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      role="tab"
                      aria-selected={chapterLearnFilter === opt.key}
                      onClick={() => {
                        setChapterLearnFilter(opt.key)
                        setExpandedChapter(null)
                      }}
                      className={
                        chapterLearnFilter === opt.key
                          ? "rounded-full h-7 px-3 whitespace-nowrap shrink-0 text-caption font-medium transition-fine focus-ring bg-surface text-primary shadow-sm"
                          : "rounded-full h-7 px-3 whitespace-nowrap shrink-0 text-caption font-medium transition-fine focus-ring text-ink-soft can-hover:hover:text-ink"
                      }
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="max-h-[420px] overflow-y-auto divide-y divide-line-soft">
                {visibleChapters.length === 0 ? (
                  <p className="px-4 py-8 text-center text-small text-ink-soft">
                    {chapterLearnFilter === "unread" ? "没有未学章节" : "没有学习过的章节"}
                  </p>
                ) : null}
                {visibleChapters.map((ch) => {
                  const i = learningPath!.chapters.findIndex(
                    (c) => (c.id && c.id === ch.id) || c === ch,
                  )
                  const points = splitKeyPoints(ch.key_points)
                  const open = expandedChapter === i
                  const chapterQs = ch.id ? questionsByChapter.get(ch.id) || [] : []
                  const filteredCount = chapterQs.length
                  const quizBusy = starting || startingChapter !== null || startingStudyPlan !== null
                  return (
                    <div key={`${ch.id || ch.order}-${ch.title}-${i}`} className="hover:bg-surface-soft/80 transition-colors">
                      <div className="flex items-center gap-1 pr-2">
                        <button
                          type="button"
                          onClick={() => setExpandedChapter(open ? null : i)}
                          className="flex-1 min-w-0 px-3 py-2 text-left"
                        >
                          <div className="flex items-center gap-2.5">
                            <div className="w-6 h-6 rounded-sm bg-sea-subtle text-sea flex items-center justify-center shrink-0 text-caption font-semibold">
                              {ch.order || i + 1}
                            </div>
                            <div className="min-w-0 flex-1 text-small font-medium text-ink-primary truncate">
                              {ch.title || `第 ${ch.order || i + 1} 章`}
                            </div>
                            {ch.learned ? (
                              <span
                                className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-success-soft text-success border border-success/20"
                                title="这一章的关卡已经打完"
                              >
                                学习过
                              </span>
                            ) : (
                              <span
                                className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-paper-2 text-ink-soft border border-line"
                                title="还没打过这一章的关卡"
                              >
                                未学
                              </span>
                            )}
                            <span className="text-caption text-ink-tertiary shrink-0">
                              {chapterQs.length} 题
                              {points.length > 0 ? ` · ${points.length} 点` : ""}
                            </span>
                            {open ? (
                              <ChevronDown className="w-4 h-4 text-ink-tertiary shrink-0" />
                            ) : (
                              <ChevronRight className="w-4 h-4 text-ink-tertiary shrink-0" />
                            )}
                          </div>
                        </button>
                        <Button
                          variant="secondary"
                          size="sm"
                          className="shrink-0"
                          disabled={!ch.id || quizBusy || filteredCount === 0}
                          title={!ch.id ? "目录缺少章节 id" : filteredCount === 0 ? "这一章还没有可刷的题目" : "刷这一章"}
                          onClick={() => void handleStartChapter(ch)}
                        >
                          {startingChapter === ch.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Play className="w-3.5 h-3.5" strokeWidth={2} />
                          )}
                          刷这一章
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="shrink-0"
                          disabled={!ch.id || quizBusy}
                          title={
                            !ch.id
                              ? "目录缺少章节 id"
                              : "知识点与题目交替编排：看懂知识点再做题，答错会重新出现，直到答对"
                          }
                          onClick={() => void handleStartStudyPlan(ch)}
                        >
                          {startingStudyPlan === ch.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <ListChecks className="w-3.5 h-3.5" strokeWidth={2} />
                          )}
                          学习这一章
                        </Button>
                      </div>
                      {points.length > 0 && (
                        open ? (
                          <div className="px-3 pb-2 pl-11 flex flex-wrap gap-1.5">
                            {points.map((p, pi) => (
                              <Badge
                                key={`${pi}-${p}`}
                                variant="neutral"
                                size="sm"
                                className="whitespace-normal break-words h-auto py-0.5 max-w-full"
                              >
                                {p}
                              </Badge>
                            ))}
                          </div>
                        ) : (
                          <div className="px-3 pb-2 pl-11 min-w-0">
                            <div className="rounded-full bg-paper-2 text-ink-soft border border-line-light px-2.5 py-0.5 text-caption truncate">
                              {points.join("、")}
                            </div>
                          </div>
                        )
                      )}
                    </div>
                  )
                })}
              </div>
            </Card>
            )
          ) : (
            <Card className="p-6">
              <EmptyState
                icon={ListTree}
                title={generatingPath || learningPath?.status === "pending" ? "正在提取目录" : "还没有书本目录"}
                description={
                  generatingPath || learningPath?.status === "pending"
                    ? "Agent 正在梳理章节，完成后会显示在这里。"
                    : "打开这一页会自动提取一次；一直出不来就先确认文档已解析完成。"
                }
                size="sm"
              />
            </Card>
          )}
        </div>

        <div className="min-w-0 flex flex-col">
          <SectionHeader
            title="知识点"
            subtitle={
              questionTagLabels.length > 0
                ? "目录要点与题目标签"
                : "来自书本目录的要点"
            }
          />
          <Card className="p-4 max-h-[420px] overflow-y-auto">
            {tocKeyPoints.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-3">
                {tocKeyPoints.map((p, i) => (
                  <Badge key={`${i}-${p}`} variant="neutral" size="sm" className="whitespace-normal break-words h-auto py-0.5 max-w-full">{p}</Badge>
                ))}
              </div>
            )}
            {questionTagLabels.length > 0 && (
              <div className={tocKeyPoints.length > 0 ? "pt-3 border-t border-line-soft" : ""}>
                {tocKeyPoints.length > 0 && (
                  <div className="text-caption font-medium text-ink-secondary mb-2">题目标签</div>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {questionTagLabels.map((label) => (
                    <Badge key={label} variant="primary" size="sm">{label}</Badge>
                  ))}
                </div>
              </div>
            )}
            {tocKeyPoints.length === 0 && questionTagLabels.length === 0 && (
              <p className="text-small text-ink-tertiary">
                {hasQuestions ? "题目还没有可用的知识点标签。" : "提取目录后会在这里列出知识点。"}
              </p>
            )}
          </Card>
        </div>
      </div>

      {hasQuestions && (
        <div className="space-y-6 border-t border-line-soft pt-8 mb-8">
          <SectionHeader
            title="知识点 Tag 统计"
            subtitle={
              answeredTags.length > 0
                ? "按 Tag 和题型聚合的答题统计"
                : "出题后即可看到标签；刷题后会显示对错与正确率"
            }
          />
          {loadingTagStats ? (
            <div className="flex items-center gap-2 text-ink-tertiary">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span className="text-small">加载 Tag 分析...</span>
            </div>
          ) : allTags.length > 0 ? (
            <>
              <div>
                <h3 className="text-card-title font-semibold text-ink-primary mb-4">按知识点</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {allTags.map((t) => {
                    const acc = accuracyPercent(t.accuracy_rate)
                    const attempted = t.total_attempts > 0
                    return (
                      <Card key={t.tag} className="p-4">
                        <div className="flex items-start justify-between gap-2 mb-2">
                          <span className="flex flex-wrap gap-1 min-w-0">
                            {splitTagLabels(t.tag).map((label) => (
                              <span key={label} className="text-body font-medium text-ink-primary">
                                {label}
                              </span>
                            ))}
                          </span>
                          <Badge
                            variant={
                              !attempted
                                ? "neutral"
                                : acc != null && acc >= 80
                                  ? "success"
                                  : acc != null && acc >= 60
                                    ? "warning"
                                    : "neutral"
                            }
                            size="sm"
                          >
                            {attempted ? formatAccuracy(t.accuracy_rate) : "未作答"}
                          </Badge>
                        </div>
                        <div className="flex gap-3 text-small text-ink-secondary">
                          <span className="text-success">✓ {t.correct_count}</span>
                          <span className="text-danger">✗ {t.wrong_count}</span>
                          <span className="text-warning">? {t.unknown_count}</span>
                          <span className="text-ink-tertiary">共 {t.total_attempts} 次</span>
                        </div>
                      </Card>
                    )
                  })}
                </div>
              </div>
              {typeStats.length > 0 && (
                <div>
                  <h3 className="text-card-title font-semibold text-ink-primary mb-4">按题型</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {typeStats.map((t) => {
                      const acc = accuracyPercent(t.accuracy_rate)
                      const attempted = t.total_attempts > 0
                      return (
                        <Card key={t.question_type} className="p-4">
                          <div className="flex items-start justify-between mb-2">
                            <span className="text-body font-medium text-ink-primary">
                              {TYPE_LABEL[t.question_type] || t.question_type}
                            </span>
                            <Badge
                              variant={
                                !attempted
                                  ? "neutral"
                                  : acc != null && acc >= 80
                                    ? "success"
                                    : acc != null && acc >= 60
                                      ? "warning"
                                      : "neutral"
                              }
                              size="sm"
                            >
                              {attempted ? formatAccuracy(t.accuracy_rate) : "未作答"}
                            </Badge>
                          </div>
                          <div className="flex gap-3 text-small text-ink-secondary">
                            <span className="text-success">✓ {t.correct_count}</span>
                            <span className="text-danger">✗ {t.wrong_count}</span>
                            <span className="text-warning">? {t.unknown_count}</span>
                            <span className="text-ink-tertiary">共 {t.total_attempts} 次</span>
                          </div>
                        </Card>
                      )
                    })}
                  </div>
                </div>
              )}
            </>
          ) : (
            <p className="text-small text-ink-tertiary">题目还没有知识点标签，重新出题后会出现在这里。</p>
          )}
        </div>
      )}

      <Dialog
        open={exportOpen}
        onOpenChange={(open) => {
          if (!exporting) setExportOpen(open)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>导出书本包</DialogTitle>
            <DialogDescription>
              包内默认包含分页解析稿、图片、封面、题库与学习路径。对方导入后会恢复分页、封面与题目，可直接刷题/再出题。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <p className="text-small text-ink-secondary">
              当前约 {(questionData?.total ?? doc.questionCount ?? 0)} 道题会写入包内，导入时可恢复；有封面时也会一并带上。
            </p>
            <label className="flex items-start gap-3 rounded-lg border border-line-soft bg-surface-soft px-3 py-3 cursor-pointer">
              <Checkbox
                checked={includeOriginal}
                onCheckedChange={(v) => setIncludeOriginal(v === true)}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span className="block text-small font-medium text-ink-primary">带上原文件</span>
                <span className="block text-caption text-ink-soft mt-0.5">
                  勾选后把原始 PDF/文档一并打进 zip（体积更大）。不勾选时对方仍能阅读解析稿与刷题。
                </span>
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button variant="secondary" size="md" onClick={() => setExportOpen(false)} disabled={exporting}>
              取消
            </Button>
            <Button variant="primary" size="md" onClick={() => void handleExport()} disabled={exporting}>
              {exporting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin mr-2" />
                  导出中...
                </>
              ) : (
                "开始导出"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDeleteOpen(false)
            setDeleteError(null)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除资料？</AlertDialogTitle>
            <AlertDialogDescription>
              将永久删除「{doc.name}」，包括原文、分段、图片、向量索引、题库、刷题记录、伴学对话与 Tip。此操作不可撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <p className="text-small text-danger px-1">{deleteError}</p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                void handleConfirmDelete()
              }}
              disabled={deleting}
              className="bg-danger text-white hover:bg-danger/90"
            >
              {deleting ? "删除中..." : "删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={reparseTocOpen}
        onOpenChange={(open) => {
          if (!open) setReparseTocOpen(false)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>重新提取目录？</AlertDialogTitle>
            <AlertDialogDescription>
              会重跑目录 Agent，重新梳理「{doc?.name}」的章节结构（通常十几秒到一分钟）。
              <br />
              <br />
              章节 id 会重新生成，但**题目和学习计划会按章节标题自动迁过去**；
              标题改动太大的章节可能迁不动，那一章会显示成「没有计划」，可以重新学。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-ink text-paper hover:bg-sea"
              onClick={(e) => {
                e.preventDefault()
                void handleReparseToc()
              }}
            >
              重新提取
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={reparseOpen}
        onOpenChange={(open) => {
          if (!open && !reparsing) {
            setReparseOpen(false)
            setReparseError(null)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>重新解析资料？</AlertDialogTitle>
            <AlertDialogDescription>
              将用当前「PDF 解析策略」重新解析「{doc?.name}」，覆盖原解析稿、分段与向量索引（题库、刷题记录等不受影响）。扫描件或公式卷可能耗时数分钟。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex items-center gap-2 text-small text-ink-soft px-1 select-none">
            <input
              type="checkbox"
              checked={reparseForce}
              onChange={(e) => setReparseForce(e.target.checked)}
              className="h-4 w-4"
            />
            强制 OCR（把 PDF 当扫描件整篇走 MinerU）
          </label>
          {reparseError && <p className="text-small text-danger px-1">{reparseError}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={reparsing}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                void handleConfirmReparse()
              }}
              disabled={reparsing}
            >
              {reparsing ? "触发中..." : "重新解析"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  )
}
