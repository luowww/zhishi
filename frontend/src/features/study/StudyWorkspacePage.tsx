import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import {
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  FileText,
  History,
  List,
  Loader2,
  Network,
  PlayCircle,
  TrendingUp,
  RefreshCw,
  Sparkles,
} from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { SplitPane } from "@/components/layout/SplitPane"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { ChapterMindMap } from "@/components/blocks/ChapterMindMap"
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
import { ApiError, getThumbnailUrl, kbApi, questionsApi, quizApi, studyPlanApi } from "@/lib/api"
import { planStage } from "./studyPlanDisplay"
import type {
  DocumentContentMeta,
  LearningPathChapter,
  LearningPathResult,
  Question,
  QuizSession,
} from "@/types"
import type { StudyPlanListItem } from "./types"
import { OrchestrateCard, type OrchestrateState } from "./OrchestrateCard"
import { QuizStartDialog } from "@/features/quiz/QuizStartDialog"

/**
 * 目录加载骨架：先把条目「写」出来几行，比一个转圈更能说明在等什么。
 * 微光扫过的动画见 index.css 的 .skeleton-glow
 */
function TocSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div aria-hidden className="space-y-2">
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={i}
          className="flex items-center gap-3 rounded-sm border border-line-light bg-surface px-3.5 py-3"
        >
          <span
            className="skeleton-glow h-2.5 w-4 shrink-0 rounded-full"
            style={{ animationDelay: `${i * 120}ms` }}
          />
          <span
            className="skeleton-glow h-2.5 rounded-full"
            style={{ width: `${74 - (i % 3) * 12}%`, animationDelay: `${i * 120}ms` }}
          />
        </div>
      ))}
    </div>
  )
}

/**
 * 学习工作台：**封面在左，点开后目录从封面右侧延伸出来**。
 *
 * - 左边只有封面（不展示正文）；点封面 = 打开/收起，带「掀开书封 + 目录横向展开」的动画
 * - 右边是这本书的目录，**只列章节条目**（不铺开知识点）
 * - 点某一条目 → 就地展开两个动作：「学这一章」「刷这一章的题目」
 *
 * 导图视图是可选切换，默认不用（目录要的是条目，不是细节）。
 */
export function StudyWorkspacePage() {
  const { docId = "" } = useParams<{ docId: string }>()
  const navigate = useNavigate()

  const [meta, setMeta] = useState<DocumentContentMeta | null>(null)
  const [coverError, setCoverError] = useState(false)

  const [path, setPath] = useState<LearningPathResult | null>(null)
  const [loadingPath, setLoadingPath] = useState(true)
  const [generatingPath, setGeneratingPath] = useState(false)

  const [plans, setPlans] = useState<StudyPlanListItem[]>([])
  /** 目录是否「打开」（封面点击切换；首次有目录后自动打开一次） */
  const [opened, setOpened] = useState(false)
  /** 每次打开 +1：给目录容器换 key，动画能重放 */
  const [unfoldKey, setUnfoldKey] = useState(0)
  /** 展开的那一章（0 基下标） */
  const [activeChapter, setActiveChapter] = useState<number | null>(null)
  /** 导图视图（默认关，目录要条目不要细节） */
  const [mapView, setMapView] = useState(false)
  const [busy, setBusy] = useState<{ chapterId: string; kind: "study" | "quiz" } | null>(null)
  /** 点「学这一章」后最右侧那张编排卡片 */
  const [orch, setOrch] = useState<OrchestrateState | null>(null)
  /** 卡片正在收起（先缩回 0 宽，再卸载） */
  const [orchClosing, setOrchClosing] = useState(false)
  const [orchRetryChapter, setOrchRetryChapter] = useState<LearningPathChapter | null>(null)
  /** 待确认「重新学习」的章节（AlertDialog） */
  const [relearnTarget, setRelearnTarget] = useState<LearningPathChapter | null>(null)
  /** 「刷这一章的题目」的筛选浮窗：先选条件再开会话（和资料页同一套筛选） */
  const [quizDialog, setQuizDialog] = useState<{
    chapter: LearningPathChapter
    questions: Question[]
  } | null>(null)
  const [quizStarting, setQuizStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pathPollRef = useRef<number | null>(null)
  const autoOpenedRef = useRef(false)
  /** 左侧封面栏元素：量它的宽度给编排卡片用 */
  const coverPaneRef = useRef<HTMLDivElement | null>(null)
  /** 封面栏宽度 px：卡片撑开到同样宽，目录就不会被拉伸 */
  const [coverPaneWidth, setCoverPaneWidth] = useState(0)
  /** 卡片开着时冻结这个宽度（收起/展开过程中量到的是中间值，会把卡片带塌） */
  const coverFrozenRef = useRef(false)
  const orchCloseTimerRef = useRef<number | null>(null)

  // ─── 书名等元信息（只取 meta，不拉正文） ─────────────
  useEffect(() => {
    if (!docId) return
    let cancelled = false
    kbApi
      .getDocumentContent(docId, { metaOnly: true })
      .then((res) => {
        if (!cancelled) setMeta(res)
      })
      .catch(() => {
        if (!cancelled) setMeta(null)
      })
    return () => {
      cancelled = true
    }
  }, [docId])

  // ─── 目录（没有就顺手提取一次） ────────────────────
  const stopPathPoll = useCallback(() => {
    if (pathPollRef.current) {
      window.clearInterval(pathPollRef.current)
      pathPollRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!docId) return
    let cancelled = false
    setLoadingPath(true)
    setPath(null)
    const run = async () => {
      try {
        const res = await kbApi.getLearningPath(docId)
        if (cancelled) return
        setPath(res)
        if (!res.chapters?.length) {
          setGeneratingPath(true)
          try {
            const started = await kbApi.generateLearningPath(docId)
            if (!cancelled) setPath(started)
          } catch {
            if (!cancelled) setGeneratingPath(false)
          }
        }
      } catch {
        if (!cancelled) setPath(null)
      } finally {
        if (!cancelled) setLoadingPath(false)
      }
    }
    void run()
    return () => {
      cancelled = true
      stopPathPoll()
    }
  }, [docId, stopPathPoll])

  useEffect(() => {
    const hasChapters = (path?.chapters?.length ?? 0) > 0
    const pending = generatingPath || path?.status === "pending"
    if (!docId || !pending || hasChapters) {
      if (hasChapters) setGeneratingPath(false)
      return
    }
    stopPathPoll()
    pathPollRef.current = window.setInterval(() => {
      kbApi
        .getLearningPath(docId)
        .then((res) => {
          setPath(res)
          if (res.chapters?.length || res.status === "generated" || res.status === "failed") {
            stopPathPoll()
            setGeneratingPath(false)
          }
        })
        .catch(() => {})
    }, 3000)
    return () => stopPathPoll()
  }, [docId, generatingPath, path?.status, path?.chapters?.length, stopPathPoll])

  // ─── 这本书已有的关卡（「学这一章」变「继续」用） ──────
  const loadPlans = useCallback(async () => {
    if (!docId) return
    try {
      const res = await studyPlanApi.list(docId)
      setPlans(res.plans || [])
    } catch {
      setPlans([])
    }
  }, [docId])

  useEffect(() => {
    void loadPlans()
  }, [loadPlans])

  const planByChapter = useMemo(() => {
    // 同一章可能有多份计划（「再学一遍」会新建一份，旧的 completed 还在）。
    // 只按 updated_at 取最新会踩坑：新建的那份卡在 generating 时，
    // 明明已经学完的章节反而显示「编排中」。所以先按状态优先级，同档再看时间。
    const stageRank: Record<string, number> = {
      completed: 5, // 学完的优先展示：用户最关心「这章过了没」
      active: 4, // 正在做
      ready: 3, // 排好了还没开始
      generating: 2, // 编排中
      failed: 1, // 失败
    }
    const map = new Map<string, StudyPlanListItem>()
    for (const plan of plans) {
      const key = plan.chapter_title || ""
      const prev = map.get(key)
      if (!prev) {
        map.set(key, plan)
        continue
      }
      const rank = stageRank[planStage(plan)] ?? 0
      const prevRank = stageRank[planStage(prev)] ?? 0
      if (
        rank > prevRank ||
        (rank === prevRank && (plan.updated_at || "") > (prev.updated_at || ""))
      ) {
        map.set(key, plan)
      }
    }
    return map
  }, [plans])

  const chapters = path?.chapters || []

  /** 打开/收起目录：每次打开都重放动画 */
  const toggleOpen = useCallback(() => {
    setOpened((prev) => {
      const next = !prev
      if (next) setUnfoldKey((k) => k + 1)
      else setActiveChapter(null)
      return next
    })
  }, [])

  // 目录一到就自动「打开」一次（点书卡进来本身就是打开这个动作）
  useEffect(() => {
    if (autoOpenedRef.current) return
    if (chapters.length === 0) return
    autoOpenedRef.current = true
    setOpened(true)
    setUnfoldKey((k) => k + 1)
  }, [chapters.length])

  // ─── 封面栏宽度（编排卡片要按它撑开） ────────────────
  useEffect(() => {
    const el = coverPaneRef.current
    if (!el) return
    const measure = () => {
      if (coverFrozenRef.current) return
      const w = Math.round(el.getBoundingClientRect().width || 0)
      // 卡片收起/展开途中会量到中间值，只有稳定宽度才写回
      if (w > 0) setCoverPaneWidth((prev) => (Math.abs(prev - w) > 1 ? w : prev))
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 卸载时别留下定时器
  useEffect(() => {
    return () => {
      if (orchCloseTimerRef.current) window.clearTimeout(orchCloseTimerRef.current)
    }
  }, [])

  /** 收起编排卡片：先让它缩回 0 宽（封面栏同时展开），再卸载 */
  const closeOrch = useCallback(() => {
    if (orchCloseTimerRef.current) window.clearTimeout(orchCloseTimerRef.current)
    setOrchClosing(true)
    orchCloseTimerRef.current = window.setTimeout(() => {
      orchCloseTimerRef.current = null
      setOrch(null)
      setOrchClosing(false)
      coverFrozenRef.current = false
    }, 500)
  }, [])

  /** 把编排卡片按封面栏宽度撑开（收起时量到的是中间值，所以先冻结） */
  const openOrchPane = () => {
    if (orchCloseTimerRef.current) {
      window.clearTimeout(orchCloseTimerRef.current)
      orchCloseTimerRef.current = null
    }
    const paneWidth = Math.round(coverPaneRef.current?.getBoundingClientRect().width || 0)
    if (paneWidth > 0) setCoverPaneWidth(paneWidth)
    coverFrozenRef.current = true
    setOrchClosing(false)
  }

  /** 已有计划 → 直接组装成「编排完成」卡片（和刚排完时长得一样，含每关预览） */
  const showReadyPreview = async (chapter: LearningPathChapter, planId: string) => {
    const plan = await studyPlanApi.get(planId)
    const counts = (plan.levels || []).map(
      (lv) => lv.question_count ?? lv.question_ids?.length ?? 0,
    )
    setOrch({
      phase: "ready",
      planId,
      chapterTitle: chapter.title,
      levelCount: counts.length,
      minQuestions: counts.length ? Math.min(...counts) : 0,
      maxQuestions: counts.length ? Math.max(...counts) : 0,
      totalQuestions: counts.reduce((sum, n) => sum + n, 0),
      levels: (plan.levels || []).map((lv, i) => ({
        title: lv.knowledge_point?.title || `第 ${i + 1} 关`,
        questions: counts[i] ?? 0,
      })),
    })
  }

  /** 学这一章：先给预览卡片（几关 / 每关几题），用户点「进入学习」再进关卡页 */
  const handleStudyChapter = async (chapter: LearningPathChapter) => {
    if (!chapter.id || busy) return
    const existing = planByChapter.get(chapter.title)
    const stage = existing ? planStage(existing) : null

    // 已有可继续的计划：**不再直接跳**，先出和「编排完成」一样的预览卡，
    // 让用户进去之前就知道这一章被切成了几关、每关几题。
    // failed 走下面的 create（后端会复用同一份重跑）；
    // completed 也走 create（那是「再学一遍」，要新建一份）。
    if (existing && stage !== "failed" && stage !== "completed") {
      setBusy({ chapterId: chapter.id, kind: "study" })
      setError(null)
      setOrchRetryChapter(chapter)
      openOrchPane()
      try {
        await showReadyPreview(chapter, existing.id)
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : "读取这一章的关卡失败，稍后再试")
        setOrch({
          phase: "failed",
          planId: existing.id,
          chapterTitle: chapter.title,
          error: err instanceof Error ? err.message : "读取这一章的关卡失败",
        })
      } finally {
        setBusy(null)
      }
      return
    }

    setBusy({ chapterId: chapter.id, kind: "study" })
    setError(null)
    setOrchRetryChapter(chapter)
    openOrchPane()
    try {
      const plan = await studyPlanApi.create(docId, chapter.id)
      // 不立刻跳走：右侧先出编排卡片，排完再让用户点「点击进入学习」
      setOrch({ phase: "generating", planId: plan.id, chapterTitle: chapter.title })
      void loadPlans()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "这一章的关卡没生成成功，稍后再试")
      setOrch({
        phase: "failed",
        planId: null,
        chapterTitle: chapter.title,
        error: err instanceof Error ? err.message : "这一章的关卡没生成成功",
      })
    } finally {
      setBusy(null)
    }
  }

  /** 编排中：轮询这份计划，排完就换成「几关 / 每关几题」 */
  useEffect(() => {
    if (orch?.phase !== "generating") return
    const planId = orch.planId
    let cancelled = false
    const timer = window.setInterval(() => {
      studyPlanApi
        .get(planId)
        .then((plan) => {
          if (cancelled) return
          if (plan.status === "ready") {
            const counts = (plan.levels || []).map((lv) => lv.question_count ?? lv.question_ids?.length ?? 0)
            setOrch({
              phase: "ready",
              planId,
              chapterTitle: orch.chapterTitle,
              levelCount: counts.length,
              minQuestions: counts.length ? Math.min(...counts) : 0,
              maxQuestions: counts.length ? Math.max(...counts) : 0,
              totalQuestions: counts.reduce((sum, n) => sum + n, 0),
              // 卡片上列出每关：进去之前就知道这一章被切成了什么
              levels: (plan.levels || []).map((lv, i) => ({
                title: lv.knowledge_point?.title || `第 ${i + 1} 关`,
                questions: counts[i] ?? 0,
              })),
            })
            void loadPlans()
          } else if (plan.status === "failed") {
            setOrch({
              phase: "failed",
              planId,
              chapterTitle: orch.chapterTitle,
              error: plan.error || "这一章没能排成关卡",
            })
          } else {
            // 生成中的子阶段：题目不够时出题 Agent 会先出题，卡片上要说清楚
            const hint =
              plan.phase === "questions"
                ? "这一章题目不够，正在生成题目…"
                : plan.phase === "orchestrating"
                  ? "正在把知识点和题目排成关卡…"
                  : undefined
            setOrch((prev) =>
              prev && prev.phase === "generating" && prev.hint !== hint ? { ...prev, hint } : prev,
            )
          }
        })
        .catch((err: unknown) => {
          if (cancelled) return
          // 401/403/404 不是「偶发超时」：登录失效或计划已不存在，继续轮询只会
          // 无限转圈，直接显示失败让用户处理；其它网络/5xx 才保持「编排中」重试。
          if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
            setOrch({
              phase: "failed",
              planId,
              chapterTitle: orch.chapterTitle,
              error:
                err.status === 404
                  ? "这份编排已不存在，请返回重新编排"
                  : "登录状态已失效，请重新登录后再试",
            })
            return
          }
          // 偶发超时 / 断网不代表后台编排失败：保持「编排中」继续轮询原任务，
          // 只提示查询暂时失败；后台明确返回 status=failed 才显示编排失败。
          const hint = "查询编排状态暂时失败，正在重试…"
          setOrch((prev) =>
            prev && prev.phase === "generating" && prev.hint !== hint ? { ...prev, hint } : prev,
          )
        })
    }, 1500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [orch, loadPlans])

  /**
   * 重新学习这一章：force_new 编排一份新的（旧计划留在列表里不删），排完直接进关卡页。
   *
   * 和工作台里「学这一章」的区别：那个遇到已有计划会复用/继续，这个一定重排。
   */
  const handleRelearnChapter = async (chapter: LearningPathChapter) => {
    if (!chapter.id || busy || !docId) return
    setRelearnTarget(null)
    setBusy({ chapterId: chapter.id, kind: "study" })
    setError(null)
    try {
      const plan = await studyPlanApi.create(docId, chapter.id, true)
      navigate(`/study/chapter/${encodeURIComponent(plan.id)}`, { state: { from: "study" } })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "重新编排失败")
    } finally {
      setBusy(null)
    }
  }

  /**
   * 进阶挑战：**走编排**，不是开刷题会话。
   *
   * 本质还是「学这一章」，只是候选池只取中等/困难题、prompt 要求切得更狠。
   * 所以这里和 handleStudyChapter 一样：建一份 kind=advanced 的计划 →
   * 出编排卡片 → 排完点「点击进入学习」。
   */
  const handleChallenge = async (chapter: LearningPathChapter) => {
    if (!chapter.id || busy) return
    setBusy({ chapterId: chapter.id, kind: "quiz" })
    setError(null)
    setOrchRetryChapter(chapter)
    openOrchPane()
    try {
      const plan = await studyPlanApi.create(docId, chapter.id, false, "advanced")
      setOrch({
        phase: "generating",
        planId: plan.id,
        chapterTitle: `${chapter.title} · 进阶`,
      })
      void loadPlans()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "进阶挑战没排起来，稍后再试")
      setOrch({
        phase: "failed",
        planId: null,
        chapterTitle: `${chapter.title} · 进阶`,
        error: err instanceof Error ? err.message : "进阶挑战没排起来",
      })
    } finally {
      setBusy(null)
    }
  }

  /**
   * 刷这一章的题目：先弹和资料页一样的筛选浮窗（题型 / 难度 / 状态 / 数量），
   * 而不是直接开会话 —— 用户想「只刷这章的错题」时，直接开会话满足不了。
   */
  const handleQuizChapter = async (chapter: LearningPathChapter) => {
    if (!chapter.id || busy) return
    setBusy({ chapterId: chapter.id, kind: "quiz" })
    setError(null)
    try {
      // 拉这一章的题给浮窗做实时计数
      const res = await questionsApi.list({
        document_id: docId,
        chapter_id: chapter.id,
      })
      setQuizDialog({ chapter, questions: res.questions || [] })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "这一章还没有题目，先给它出题再来")
    } finally {
      setBusy(null)
    }
  }

  /** 浮窗里点「开始」：按选好的筛选条件开会话 */
  const handleQuizStart = async (body: Record<string, unknown>) => {
    if (!quizDialog) return
    setQuizStarting(true)
    setError(null)
    try {
      const res = await quizApi.createSession({
        document_id: docId,
        chapter_id: quizDialog.chapter.id,
        ...body,
      })
      const session = res as QuizSession
      setQuizDialog(null)
      navigate(`/quiz/session?session_id=${encodeURIComponent(session.id)}`)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "这一轮没开起来，稍后再试")
    } finally {
      setQuizStarting(false)
    }
  }

  const handleRegenerate = async () => {
    if (!docId || generatingPath) return
    setGeneratingPath(true)
    try {
      const res = await kbApi.generateLearningPath(docId)
      setPath(res)
    } catch (err: unknown) {
      setGeneratingPath(false)
      setError(err instanceof Error ? err.message : "提取目录失败")
    }
  }

  const ongoingCount = plans.filter((p) => !p.completed).length

  return (
    <AppShell maxWidth={null} noPadding>
      <SplitPane
        className="h-full"
        storageKey="zhishi.study.workspace.split"
        defaultRatio={0.36}
        leftMinWidth={280}
        rightMinWidth={420}
        separatorLabel="调整封面和目录的宽度"
        leftClassName={cn(
          "hidden overflow-hidden transition-[flex-basis,min-width,opacity] duration-500 ease-fluid md:block",
          // 点「学这一章」后封面栏收掉：目录宽度不变，整块往左平移过去，
          // 右边空出来的地方由编排卡片按同样宽度撑开（曲线/时长一致，一收一放正好抵消）
          orch && !orchClosing && "!basis-0 !min-w-0 opacity-0",
        )}
        rightClassName="overflow-hidden"
        left={
          <div ref={coverPaneRef} className="flex h-full flex-col">
            <div className="shrink-0 border-b border-line-light px-4 py-3">
              <PageHeader title="学习">
                <Button variant="ghost" size="sm" onClick={() => navigate("/library")}>
                  <ChevronLeft className="w-4 h-4" />
                  返回资料
                </Button>
              </PageHeader>
            </div>

            <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto scroll-thin px-5 py-4">
              {/* 用 my-auto 而不是 justify-center：内容超高时才不会被裁掉顶部 */}
              <div className="my-auto flex w-full flex-col items-center gap-4">
              {/* 封面：点它就是「打开」（窄屏限高，别把目录挤没了） */}
              <button
                type="button"
                onClick={toggleOpen}
                aria-expanded={opened}
                title={opened ? "收起目录" : "打开目录"}
                className={cn(
                  // 宽度写死（不用 w-full）：封面栏收起时封面不会被横向压扁
                  "group relative w-[150px] shrink-0 max-h-[26vh] sm:w-[240px] sm:max-h-[46vh] transition-transform duration-300",
                  "focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                  orch && "animate-cover-out pointer-events-none",
                  !orch && (opened ? "animate-cover-open" : "hover:-translate-y-0.5"),
                )}
              >
                <div className="aspect-[3/4] max-h-[26vh] overflow-hidden rounded-lg border border-line-light bg-surface shadow-float sm:max-h-[46vh]">
                  {!coverError ? (
                    <img
                      src={getThumbnailUrl(docId)}
                      alt={meta?.file_name || "封面"}
                      className="h-full w-full object-cover"
                      onError={() => setCoverError(true)}
                    />
                  ) : (
                    <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-ink-tertiary">
                      <FileText className="h-9 w-9" strokeWidth={1.5} />
                      <span className="line-clamp-3 text-center text-caption">
                        {meta?.file_name || "这本书还没有封面"}
                      </span>
                    </div>
                  )}
                </div>
                {/* 书脊阴影：打开后压一条竖线，像书被掀开 */}
                <span
                  className={cn(
                    "pointer-events-none absolute inset-y-0 left-0 w-[6px] rounded-l-lg bg-gradient-to-r from-ink/25 to-transparent transition-opacity duration-500",
                    opened ? "opacity-100" : "opacity-0",
                  )}
                />
              </button>

              <div className="w-full max-w-[280px] pb-2 text-center">
                <h2 className="font-display text-[17px] font-semibold leading-snug text-ink-primary">
                  {meta?.file_name || "这本书"}
                </h2>
                <p className="mt-1 text-caption text-ink-tertiary">
                  {chapters.length > 0 ? `${chapters.length} 章` : "目录待提取"}
                  {ongoingCount > 0 ? ` · ${ongoingCount} 章在学` : ""}
                </p>
              </div>
              </div>
            </div>
          </div>
        }
        right={
          <div className="flex h-full min-h-0">
            <div className="flex h-full min-w-0 flex-1 flex-col border-l border-line-light">
            <div className="shrink-0 px-4 pt-4 md:px-5">
              <SectionHeader
                title={path?.title || "书本目录"}
                subtitle={chapters.length ? `${chapters.length} 章` : "待提取"}
              >
                {/* 窄屏把封面栏藏起来了，返回入口挪到这里 */}
                <Button
                  variant="ghost"
                  size="sm"
                  className="md:hidden"
                  onClick={() => navigate("/library")}
                >
                  <ChevronLeft className="w-4 h-4" />
                  返回
                </Button>
                {chapters.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setMapView((v) => !v)}
                    className={cn(mapView && "text-primary")}
                  >
                    <Network className="w-4 h-4" strokeWidth={2} />
                    {mapView ? "看目录" : "看导图"}
                  </Button>
                )}
                {/* 这里原来有「重新提取」：它会重跑目录 Agent、把章节 id 全换掉，
                    老题目/老计划/老作答就全对不上了。目录只在没有的时候自动提取一次。 */}
              </SectionHeader>

              {error && (
                <div className="mb-3 rounded-md border border-danger/25 bg-danger-soft px-3 py-2 text-small text-danger">
                  {error}
                </div>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-4 pb-6 md:px-5">
              {loadingPath && !path ? (
                <div className="pt-1">
                  <p className="mb-3 flex items-center gap-1.5 text-caption text-ink-tertiary">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    正在读取目录…
                  </p>
                  <TocSkeleton rows={4} />
                </div>
              ) : generatingPath ? (
                <div className="pt-1">
                  <p className="mb-3 flex items-center gap-1.5 text-caption text-ink-tertiary">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    正在提取目录，通常十几秒
                  </p>
                  <TocSkeleton rows={5} />
                </div>
              ) : chapters.length === 0 ? (
                <Card className="p-6">
                  <EmptyState
                    icon={List}
                    title="还没有目录"
                    description="先提取一次目录，才能按章节学。"
                    size="sm"
                    primaryAction={{ label: "提取目录", onClick: () => void handleRegenerate() }}
                  />
                </Card>
              ) : !opened ? (
                <div className="flex h-full items-center justify-center px-6 text-center">
                  <p className="text-small text-ink-tertiary">
                    目录收起来了 —— 点左边的封面展开
                  </p>
                </div>
              ) : mapView ? (
                <div className="animate-toc-pan-in">
                  <Card className="overflow-hidden">
                    <ChapterMindMap chapters={chapters} title={path?.title} />
                  </Card>
                </div>
              ) : (
                // 目录：只列章节条目，点一条就地展开两个动作
                <ul key={unfoldKey} className="animate-toc-pan-in space-y-1.5">
                  {chapters.map((ch, index) => {
                    const plan = planByChapter.get(ch.title)
                    // failed 的计划不算「在学」：它连关卡都没排出来，标着会让人以为能做
                    const planPhase = plan ? planStage(plan) : null
                    const isOpen = activeChapter === index
                    const busyStudy =
                      busy?.chapterId === ch.id && busy?.kind === "study"
                    const busyQuiz = busy?.chapterId === ch.id && busy?.kind === "quiz"
                    return (
                      <li
                        key={ch.id || ch.title}
                        className="animate-row-in"
                        style={{ animationDelay: `${Math.min(index, 12) * 45}ms` }}
                      >
                        <button
                          type="button"
                          onClick={() => setActiveChapter((prev) => (prev === index ? null : index))}
                          aria-expanded={isOpen}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-sm border px-3.5 py-2.5 text-left transition-[background-color,border-color,color] duration-[140ms] ease-out-snappy",
                            isOpen
                              ? "border-sea/45 bg-sea-subtle/60 shadow-xs"
                              : planPhase === "completed"
                                ? "border-success/30 bg-success-soft/60 can-hover:hover:border-success/50"
                                : "border-line-light bg-surface shadow-xs can-hover:hover:border-line-strong",
                          )}
                        >
                          <span className="w-7 shrink-0 text-caption tabular-nums text-ink-tertiary">
                            {index + 1}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-ink-primary">
                            {ch.title}
                          </span>
                          {planPhase === "active" && (
                            <span className="shrink-0 rounded-xs bg-sea-subtle px-2 py-0.5 text-[11px] font-medium text-sea">
                              在学
                            </span>
                          )}
                          {planPhase === "generating" && (
                            <span className="shrink-0 rounded-xs bg-paper-2 px-2 py-0.5 text-[11px] font-medium text-ink-tertiary">
                              编排中
                            </span>
                          )}
                          {planPhase === "completed" && (
                            <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px]">
                              <span className="flex items-center gap-1 px-1.5 py-0.5 rounded-xs bg-success-soft font-medium text-success">
                                <CheckCircle2 className="h-3 w-3" strokeWidth={2.5} />
                                已学完
                              </span>
                              {plan?.advanced_completed ? (
                                <span
                                  className="flex items-center gap-0.5 rounded-xs bg-warning-soft px-1.5 py-0.5 font-medium text-warning"
                                  title="进阶挑战也过了"
                                >
                                  <Sparkles className="h-2.5 w-2.5" strokeWidth={2.5} />
                                  进阶
                                </span>
                              ) : null}
                            </span>
                          )}
                          <ArrowRight
                            className={cn(
                              "h-3.5 w-3.5 shrink-0 text-ink-tertiary transition-transform duration-200",
                              isOpen && "rotate-90",
                            )}
                            strokeWidth={2}
                          />
                        </button>

                        {/* 展开：动作条。学完的章节第一个动作是「查看学习」，不是「学这一章」 */}
                        {isOpen && (
                          <div className="animate-row-in mt-1.5 flex flex-wrap gap-2 rounded-sm border border-line-light bg-paper-2/60 px-3.5 py-2.5">
                            {plan?.completed ? (
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={!ch.id}
                                onClick={() =>
                                  navigate(
                                    `/study/history/${encodeURIComponent(plan.id)}`,
                                  )
                                }
                              >
                                <History className="w-4 h-4" strokeWidth={2} />
                                查看学习
                              </Button>
                            ) : (
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={Boolean(busy) || !ch.id}
                                onClick={() => void handleStudyChapter(ch)}
                              >
                                {busyStudy ? (
                                  <Loader2 className="w-4 h-4 animate-spin" />
                                ) : (
                                  <Sparkles className="w-4 h-4" strokeWidth={2} />
                                )}
                                {/* 按阶段说人话：failed 的计划没在学，别写「继续」 */}
                                {planPhase === "active"
                                  ? "继续学这一章"
                                  : planPhase === "failed"
                                    ? "重新编排这一章"
                                    : planPhase === "generating"
                                      ? "查看编排进度"
                                      : "学这一章"}
                              </Button>
                            )}
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={Boolean(busy) || !ch.id}
                              onClick={() => void handleQuizChapter(ch)}
                            >
                              {busyQuiz ? (
                                <Loader2 className="w-4 h-4 animate-spin" />
                              ) : (
                                <PlayCircle className="w-4 h-4" strokeWidth={2} />
                              )}
                              刷这一章的题目
                            </Button>
                            {/* 学完这一章 → 直接在这里进阶，不用进关卡页最后一屏 */}
                            {plan && plan.completed ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={Boolean(busy) || !ch.id}
                                onClick={() => void handleChallenge(ch)}
                              >
                                {busy?.chapterId === ch.id && busy?.kind === "quiz" ? (
                                  <Loader2 className="w-4 h-4 animate-spin" />
                                ) : (
                                  <TrendingUp className="w-4 h-4" strokeWidth={2} />
                                )}
                                进阶挑战
                              </Button>
                            ) : null}
                            {/* 重新学习放最右：这是「推倒重来」，和前面的日常动作分开；
                                点了会先弹确认框问一次（别让误点把进度清了） */}
                            {plan ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={Boolean(busy) || !ch.id}
                                onClick={() => setRelearnTarget(ch)}
                                className="ml-auto text-ink-tertiary hover:text-primary"
                              >
                                <RefreshCw className="w-4 h-4" strokeWidth={2} />
                                重新学习
                              </Button>
                            ) : null}
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </div>
            {orch && (
              <OrchestrateCard
                state={orch}
                width={coverPaneWidth}
                closing={orchClosing}
                onEnter={(planId) =>
                  navigate(`/study/chapter/${encodeURIComponent(planId)}`, {
                    state: { from: "study" },
                  })
                }
                onRetry={() => {
                  if (orchRetryChapter) void handleStudyChapter(orchRetryChapter)
                }}
                onClose={closeOrch}
              />
            )}
          </div>
        }
      />

      {/* 「刷这一章的题目」的筛选浮窗：和资料页同一套（题型/难度/状态/数量），
          只是预选了当前章节 */}
      <QuizStartDialog
        open={quizDialog !== null}
        onOpenChange={(next) => {
          if (!next) setQuizDialog(null)
        }}
        questions={quizDialog?.questions || []}
        chapters={quizDialog ? [quizDialog.chapter] : []}
        initialChapterId={quizDialog?.chapter.id}
        availableTags={[]}
        subject={quizDialog?.chapter.title}
        starting={quizStarting}
        scope={{ documentId: docId, title: quizDialog?.chapter.title }}
        onStart={(body) => void handleQuizStart(body)}
      />

      {/* 重新学习确认：用项目里的 AlertDialog，不用浏览器原生 confirm */}
      <AlertDialog
        open={relearnTarget !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setRelearnTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>重新学习「{relearnTarget?.title || "这一章"}」？</AlertDialogTitle>
            <AlertDialogDescription>
              会丢弃这一章现在的进度，重新编排一份新计划。旧的那份还留在学习首页列表里，可以随时回去。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={Boolean(busy)}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault()
                if (relearnTarget && !busy) void handleRelearnChapter(relearnTarget)
              }}
            >
              重新编排
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  )
}
