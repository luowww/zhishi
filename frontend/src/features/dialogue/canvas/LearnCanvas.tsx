/**
 * 学习画布（Tina 工作台 · learn 模式）。
 *
 * 三级视图：
 *   docs     资料网格（大标题「学习」，按最近学习/updatedAt 降序）
 *   chapters 某本资料的目录页（kbApi.getLearningPath，key_points → keyPoints）
 *   outline  某一章的大纲/关卡（studyPlanApi.create + 轮询 get；未就绪时降级 keyPoints）
 *
 * 点某关 → onAskTina 让 Tina 讲这一关，大纲保持并高亮；
 * 每关「我记住了，测我」→ 内嵌 quizApi 过关测试（全部答对才标通过）。
 * 通过进度按 docId+chapterId 写 localStorage。
 *
 * 契约见 `../types.ts`：`LearnCanvasProps = CanvasCommonProps & { activeDocId?: string }`。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react"
import { useNavigate } from "react-router-dom"
import {
  BookOpen,
  CheckCircle2,
  ChevronRight,
  FileText,
  Loader2,
  Network,
  Play,
  Sparkles,
  TriangleAlert,
} from "lucide-react"

import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { Button } from "@/components/ui/button"
import { EmptyState } from "@/components/ui/empty-state"
import {
  formatUpdatedAt,
  planSourceNotice,
  type PlanSourceNotice,
} from "@/features/study/studyPlanDisplay"
import { getThumbnailUrl, kbApi, studyPlanApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { ChapterStudyPlan } from "@/types"

import { LearnQuizPanel } from "./learn/LearnQuizPanel"
import {
  errorText,
  isPlanPending,
  isPlanReady,
  levelsFromKeyPoints,
  levelsFromPlan,
  mapChapters,
  hasDocProgress,
  readChapterProgress,
  readSubpointProgress,
  sortDocsByRecent,
  writeChapterProgress,
  type LearnChapter,
  type LearnLevel,
} from "./learn/logic"
import type { CanvasCommonProps, DocLite } from "./types"
import { examPaperApi } from "@/features/exam-papers/examPaperApi"
import type { StudyPlanListItem } from "@/features/study/types"

export type LearnCanvasProps = CanvasCommonProps & { activeDocId?: string }

type View = "docs" | "chapters" | "outline"
type PlanPhase = "idle" | "loading" | "ready" | "fallback"

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 编排轮询的三个时间点。
 *
 * 后端 `create` 只负责排后台任务就返回 generating，真正出关卡要「补题 + 编排」两次打模型，
 * 实测 130s 上下且波动很大。原来写死 90s 硬截止，于是编排明明还在跑，页面已经降级成
 * 「生成超时」，而且降级后不再轮询 —— 后端稍后就绪也不会回填（BUG-08）。
 *
 * 这里改成：终止态（ready/failed）自己会结束循环，硬上限只用来防后端挂死；
 * 超过软上限不降级，只把提示换成「耗时较长」。
 */
const PLAN_POLL_FIRST_MS = 1_600
const PLAN_POLL_MAX_MS = 5_000
const PLAN_POLL_SOFT_WARN_MS = 60_000
const PLAN_POLL_HARD_LIMIT_MS = 480_000

const LEARN_STATE_KEY = "zhishi.canvas.learn.state"

function readLearnState(): { docId?: string; view?: string } | null {
  try {
    const raw = sessionStorage.getItem(LEARN_STATE_KEY)
    return raw ? (JSON.parse(raw) as { docId?: string; view?: string }) : null
  } catch {
    return null
  }
}

export function LearnCanvas({
  docs,
  docsAreDemo,
  onAskTina,
  full,
  onToast,
  onOpenMode,
  activeDocId,
}: LearnCanvasProps): JSX.Element {
  const navigate = useNavigate()
  const [view, setView] = useState<View>("docs")
  const [activeDoc, setActiveDoc] = useState<DocLite | null>(null)
  const [examDocIds, setExamDocIds] = useState<Set<string>>(new Set())

  const [chapters, setChapters] = useState<LearnChapter[]>([])
  const [chaptersStatus, setChaptersStatus] = useState("")
  const [chaptersLoading, setChaptersLoading] = useState(false)
  const [chaptersError, setChaptersError] = useState("")
  const [openChapterId, setOpenChapterId] = useState("")

  const [activeChapter, setActiveChapter] = useState<LearnChapter | null>(null)
  const [orchestratingChapterId, setOrchestratingChapterId] = useState("")
  const [activeChapterIndex, setActiveChapterIndex] = useState<number | null>(null)
  const [levels, setLevels] = useState<LearnLevel[]>([])
  const [planPhase, setPlanPhase] = useState<PlanPhase>("idle")
  const [planWarning, setPlanWarning] = useState("")
  /** 编排超过软上限：提示从「正在安排」换成「耗时较长」，但不降级 */
  const [planSlow, setPlanSlow] = useState(false)
  /** 降级是否只因「等太久」而非真失败：此时同章计划可复用，按钮是「获取最新进度」 */
  const [planFallbackReusable, setPlanFallbackReusable] = useState(false)
  /** 编排已等待秒数：只让用户看到「还在动」，否则两分钟没反应会被当成卡死 */
  const [planElapsed, setPlanElapsed] = useState(0)
  const [planNotice, setPlanNotice] = useState<PlanSourceNotice | null>(null)
  const [passedLevels, setPassedLevels] = useState<number[]>([])

  const [activeLevelIndex, setActiveLevelIndex] = useState<number | null>(null)
  const [quizLevelIndex, setQuizLevelIndex] = useState<number | null>(null)
  const [passedSubpoints, setPassedSubpoints] = useState<string[]>([])
  /** 其它章节正在后台编排的计划：资料卡下面展示，用户可以先去做别的 */
  const [runningPlans, setRunningPlans] = useState<StudyPlanListItem[]>([])
  /** 点某个小点测它自己的题；null 表示测整关 */
  const [quizSubpointIndex, setQuizSubpointIndex] = useState<number | null>(null)

  const savedLearnStateRef = useRef(readLearnState())
  const restoredLearnStateRef = useRef(false)
  const chaptersRequestRef = useRef(0)
  const planRunRef = useRef(0)
  const appliedActiveDocRef = useRef<string | null>(null)

  // 演示资料只用于展示画布能力，不进入「我的学习资料」列表，避免把演示数据当成用户的书。
  // 某些设备/旧数据里 documents 没带 material_kind；用试卷列表兜底，
  // 否则试卷会混进「学习资料」并被当成普通 PDF。
  useEffect(() => {
    if (docsAreDemo) return
    let cancelled = false
    examPaperApi
      .list()
      .then((res) => {
        if (cancelled) return
        setExamDocIds(new Set((res.papers ?? []).map((paper) => paper.document_id || paper.id)))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [docsAreDemo, docs.length])

  const sortedDocs = useMemo(
    () =>
      docsAreDemo
        ? []
        : sortDocsByRecent(
            docs.filter(
              (doc) =>
                doc.materialKind !== "exam_paper" && !examDocIds.has(doc.id),
            ),
          ),
    [docs, docsAreDemo, examDocIds],
  )

  // 画布卸载/切章时让在途的目录请求与计划轮询失效
  useEffect(
    () => () => {
      chaptersRequestRef.current += 1
      planRunRef.current += 1
    },
    [],
  )

  const loadChapters = useCallback(async (doc: DocLite) => {
    const request = ++chaptersRequestRef.current
    setChaptersLoading(true)
    setChaptersError("")
    setChaptersStatus("")
    setChapters([])
    setOpenChapterId("")
    try {
      const result = await kbApi.getLearningPath(doc.id)
      if (request !== chaptersRequestRef.current) return
      setChapters(mapChapters(result?.chapters))
      setChaptersStatus(typeof result?.status === "string" ? result.status : "")
    } catch (error) {
      if (request !== chaptersRequestRef.current) return
      setChaptersError(errorText(error))
    } finally {
      if (request === chaptersRequestRef.current) setChaptersLoading(false)
    }
  }, [])

  const openDoc = useCallback(
    (doc: DocLite) => {
      // 试卷是已结构化的卷面，不走目录/章节学习，直接打开试卷视图
      if (doc.materialKind === "exam_paper") {
        navigate(`/exam-papers/${encodeURIComponent(doc.id)}`)
        return
      }
      if (docsAreDemo) {
        onToast("当前是演示资料，接上后端并上传资料后才能学习", "info")
        return
      }
      if (doc.status === "processing" || doc.ocrStatus === "processing") {
        onToast("这本资料还在解析中，完成后才能看目录；先等它解析完", "info")
        return
      }
      planRunRef.current += 1
      // 记住当前资料：画布顶部「章节导图」tab 打开时也会直接选这本书
      try {
        localStorage.setItem("zhishi.tina.graphDocId", doc.id)
      } catch {
        /* localStorage 不可用时只影响图谱默认选中 */
      }
      setActiveDoc(doc)
      setView("chapters")
      setActiveChapter(null)
      setActiveChapterIndex(null)
      setLevels([])
      setPassedLevels([])
      setPassedSubpoints([])
      setQuizSubpointIndex(null)
      setQuizLevelIndex(null)
      setActiveLevelIndex(null)
      setPlanPhase("idle")
      setPlanWarning("")
      setPlanNotice(null)
      void loadChapters(doc)
    },
    [docsAreDemo, loadChapters, navigate, onToast],
  )

  // 壳层可选传 activeDocId：传了就直接进这本资料的目录页（只应用一次）
  useEffect(() => {
    if (!activeDocId) return
    if (appliedActiveDocRef.current === activeDocId) return
    const target = sortedDocs.find((doc) => doc.id === activeDocId)
    if (!target) return
    appliedActiveDocRef.current = activeDocId
    if (activeDoc?.id === activeDocId) return
    openDoc(target)
  }, [activeDoc?.id, activeDocId, openDoc, sortedDocs])

  useEffect(() => {
    if (restoredLearnStateRef.current) return
    const saved = savedLearnStateRef.current
    if (!saved?.docId || saved.view !== "chapters") {
      restoredLearnStateRef.current = true
      return
    }
    const doc = sortedDocs.find((item) => item.id === saved.docId)
    if (!doc) return
    restoredLearnStateRef.current = true
    if (doc.status === "processing" || doc.ocrStatus === "processing") return
    openDoc(doc)
  }, [openDoc, sortedDocs])

  useEffect(() => {
    try {
      if (view === "chapters" && activeDoc) {
        sessionStorage.setItem(LEARN_STATE_KEY, JSON.stringify({ docId: activeDoc.id, view: "chapters" }))
      } else if (view === "docs") {
        sessionStorage.removeItem(LEARN_STATE_KEY)
      }
    } catch {
      /* ignore */
    }
  }, [activeDoc, view])

  // 资料页轻量轮询后台编排；离开资料页就停，回来时重新拉。
  useEffect(() => {
    if (view !== "docs") return
    let cancelled = false
    const refresh = async () => {
      try {
        const res = await studyPlanApi.list()
        if (cancelled) return
        const next = (res?.plans || []).filter(
          (plan) => plan.status === "pending" || plan.status === "generating",
        )
        setRunningPlans(next)
      } catch {
        /* 网络抖动不打断资料页 */
      }
    }
    void refresh()
    const timer = window.setInterval(refresh, 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [view])

  /**
   * 生成/复用一个章节的学习计划。
   *
   * 接口是后台编排：create 返回时通常还在 generating，需要每 1.5s 轮询 get，
   * 直到 status=ready 且 levels 有内容（字段处理对齐 StudyPlanPage）。
   * 等待期间先用章节 keyPoints 把关卡列出来，用户不用盯着空白。
   */
  const loadPlan = useCallback(async (doc: DocLite, chapter: LearnChapter, forceNew = false) => {
    const run = ++planRunRef.current
    setPlanPhase("loading")
    setPlanWarning("")
    setPlanSlow(false)
    setPlanFallbackReusable(false)
    setPlanNotice(null)
    setLevels([])
    setActiveLevelIndex(null)
    setQuizLevelIndex(null)

    if (!chapter.hasRealId) {
      setLevels(levelsFromKeyPoints(chapter))
      setPlanPhase("fallback")
      setPlanWarning("目录里这一章没有章节 ID，无法生成学习计划；请先刷新目录。")
      return
    }

    const fallback = (reason: string, reusable = false) => {
      if (run !== planRunRef.current) return
      setLevels(levelsFromKeyPoints(chapter))
      setPlanFallbackReusable(reusable)
      setPlanPhase("fallback")
      setPlanWarning(reason)
    }

    /** 计划就绪就接管关卡；返回 true 表示「这次加载已结束」（含已被新章节取代） */
    const applyPlan = (plan: ChapterStudyPlan | null | undefined): boolean => {
      if (run !== planRunRef.current) return true
      if (!plan) return false
      if (isPlanReady(plan)) {
        setLevels(levelsFromPlan(plan))
        setPlanPhase("ready")
        setPlanWarning("")
        setPlanSlow(false)
        setPlanNotice(planSourceNotice(plan.model))
        return true
      }
      return false
    }

    let plan: ChapterStudyPlan
    try {
      plan = await studyPlanApi.create(doc.id, chapter.id, forceNew)
    } catch (error) {
      fallback(`学习计划生成失败（${errorText(error)}），请点「重新排一次」重试。`)
      return
    }
    if (run !== planRunRef.current) return
    if (applyPlan(plan)) return
    if (plan.status === "failed") {
      fallback(`学习计划生成失败${plan.error ? `：${plan.error}` : ""}，请点「重新排一次」重试。`)
      return
    }
    // ready 却没有 levels，或返回了没见过的状态：再轮询也不会变，直接降级
    if (!isPlanPending(plan)) {
      fallback("学习计划没有返回可用关卡，请点「重新排一次」重试。")
      return
    }

    const planId = plan.id
    const startedAt = Date.now()
    let delay = PLAN_POLL_FIRST_MS
    let slowNotified = false
    while (Date.now() - startedAt < PLAN_POLL_HARD_LIMIT_MS) {
      await sleep(delay)
      // 先密后疏：前几秒反应快，后期一分钟两次就够，别把后端打满
      delay = Math.min(Math.round(delay * 1.4), PLAN_POLL_MAX_MS)
      if (run !== planRunRef.current) return
      if (!slowNotified && Date.now() - startedAt > PLAN_POLL_SOFT_WARN_MS) {
        slowNotified = true
        setPlanSlow(true)
      }
      try {
        const latest = await studyPlanApi.get(planId)
        if (run !== planRunRef.current) return
        if (applyPlan(latest)) return
        if (latest.status === "failed") {
          fallback(
            `学习计划生成失败${latest.error ? `：${latest.error}` : ""}，请点「重新排一次」重试。`,
          )
          return
        }
        if (!isPlanPending(latest)) {
          fallback("学习计划没有返回可用关卡，请点「重新排一次」重试。")
          return
        }
      } catch {
        /* 单次轮询失败继续等，硬上限再降级 */
      }
    }
    // 走到这里 = 后端 8 分钟还没给出终止态。计划仍在后台排队，同章复用还在，
    // 点一下「获取最新进度」就能接上，不需要重排。
    const waited = Math.round((Date.now() - startedAt) / 1000)
    fallback(
      `学习计划还在后台编排（已等 ${waited} 秒），先按章节知识点列关卡；` +
        "点「获取最新进度」可以接上，不用重排。",
      true,
    )
  }, [])

  const beginChapter = useCallback(
    (chapter: LearnChapter, chapterIndex: number) => {
      if (!activeDoc) {
        onToast("还没选资料，先点一本资料再开始学习", "info")
        return
      }
      planRunRef.current += 1
      onToast(`开始学习：${chapter.title}`, "success")
      setActiveChapter(chapter)
      setActiveChapterIndex(chapterIndex)
      setOrchestratingChapterId(chapter.id)
      setPassedLevels(readChapterProgress(activeDoc.id, chapter.id))
      setPassedSubpoints(readSubpointProgress(activeDoc.id, chapter.id))
      setActiveLevelIndex(null)
      setQuizLevelIndex(null)
      // 用户常常已经滚到底部点「开始学习」；新视图的标题在顶部，不滚上去会像没反应
      requestAnimationFrame(() => {
        const body = document.querySelector("[data-canvas-body]")
        if (body instanceof HTMLElement) body.scrollTo({ top: 0, behavior: "smooth" })
      })
      void loadPlan(activeDoc, chapter)
    },
    [activeDoc, loadPlan, onToast],
  )

  // 编排完成/降级后才切到关卡页；期间目录卡片显示“正在编排”动画
  useEffect(() => {
    if (planPhase !== "loading") {
      setPlanElapsed(0)
      return
    }
    const started = Date.now()
    setPlanElapsed(0)
    const timer = window.setInterval(() => {
      setPlanElapsed(Math.round((Date.now() - started) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [planPhase])

  useEffect(() => {
    if (!orchestratingChapterId) return
    if (planPhase === "ready" || planPhase === "fallback") {
      setOrchestratingChapterId("")
      setView("outline")
    }
  }, [orchestratingChapterId, planPhase])

  /** 把当前资料带到章节导图画布（GraphCanvas 会从 localStorage 读取初始资料） */
  const openKnowledgeGraph = useCallback(() => {
    if (!activeDoc) return
    try {
      localStorage.setItem("zhishi.tina.graphDocId", activeDoc.id)
    } catch {
      /* localStorage 不可用就只切画布 */
    }
    onOpenMode?.("graph")
  }, [activeDoc, onOpenMode])

  const backToChapters = useCallback(() => {
    planRunRef.current += 1
    setView("chapters")
    setActiveChapter(null)
    setActiveChapterIndex(null)
    setLevels([])
    setPassedLevels([])
    setQuizLevelIndex(null)
    setActiveLevelIndex(null)
    setPlanPhase("idle")
    setPlanWarning("")
    setPlanNotice(null)
  }, [])

  const backToDocs = useCallback(() => {
    chaptersRequestRef.current += 1
    planRunRef.current += 1
    setView("docs")
    setActiveDoc(null)
    setChapters([])
    setChaptersStatus("")
    setChaptersLoading(false)
    setChaptersError("")
    setOpenChapterId("")
    setActiveChapter(null)
    setActiveChapterIndex(null)
    setLevels([])
    setPassedLevels([])
    setQuizLevelIndex(null)
    setActiveLevelIndex(null)
    setPlanPhase("idle")
    setPlanWarning("")
    setPlanNotice(null)
  }, [])

  const retryPlan = useCallback(() => {
    if (!activeDoc || !activeChapter) return
    // 「重新排一次」必须 force_new：否则后端会按幂等直接复用刚生成的规则兜底计划，
    // 界面看起来像没重新编排。
    void loadPlan(activeDoc, activeChapter, true)
  }, [activeChapter, activeDoc, loadPlan])

  const teachLevel = useCallback(
    (level: LearnLevel, levelIndex: number) => {
      if (!activeDoc || !activeChapter) return
      setActiveLevelIndex(levelIndex)
      const chapterNo = (activeChapterIndex ?? 0) + 1
      onAskTina(`教我这一关：${level.title}（资料《${activeDoc.name}》第${chapterNo}章）`)
    },
    [activeChapter, activeChapterIndex, activeDoc, onAskTina],
  )

  const startLevelQuiz = useCallback((levelIndex: number) => {
    setActiveLevelIndex(levelIndex)
    setQuizSubpointIndex(null)
    setQuizLevelIndex(levelIndex)
  }, [])

  const startSubpointQuiz = useCallback((levelIndex: number, subpointIndex: number) => {
    setActiveLevelIndex(levelIndex)
    setQuizSubpointIndex(subpointIndex)
    setQuizLevelIndex(levelIndex)
  }, [])

  const handleSubpointPassed = useCallback(
    (levelIndex: number, subpointIndex: number) => {
      if (!activeDoc || !activeChapter) return
      const level = levels[levelIndex]
      if (!level) return
      const key = `${levelIndex}:${subpointIndex}`
      const nextSubpoints = passedSubpoints.includes(key) ? passedSubpoints : [...passedSubpoints, key]
      setPassedSubpoints(nextSubpoints)
      const testable = level.subpoints
        .map((sp, index) => ({ sp, index }))
        .filter(({ sp }) => sp.questionIds.length > 0)
      const allDone =
        testable.length > 0 && testable.every(({ index }) => nextSubpoints.includes(`${levelIndex}:${index}`))
      const nextLevels =
        allDone && !passedLevels.includes(levelIndex)
          ? [...passedLevels, levelIndex].sort((a, b) => a - b)
          : passedLevels
      if (nextLevels !== passedLevels) setPassedLevels(nextLevels)
      writeChapterProgress(activeDoc.id, activeChapter.id, nextLevels, nextSubpoints)
      setQuizSubpointIndex(null)
      setQuizLevelIndex(null)
      if (allDone) onToast(`第 ${levelIndex + 1} 关全部小点完成，通过！`, "success")
      else onToast("这个小点通过", "success")
    },
    [activeChapter, activeDoc, levels, onToast, passedLevels, passedSubpoints],
  )

  const handleLevelPassed = useCallback(
    (levelIndex: number) => {
      if (!activeDoc || !activeChapter) return
      if (passedLevels.includes(levelIndex)) return
      const next = [...passedLevels, levelIndex].sort((a, b) => a - b)
      setPassedLevels(next)
      const level = levels[levelIndex]
      const nextSubpoints = level
        ? [...new Set([
            ...passedSubpoints,
            ...level.subpoints.map((_, index) => `${levelIndex}:${index}`),
          ])]
        : passedSubpoints
      setPassedSubpoints(nextSubpoints)
      writeChapterProgress(activeDoc.id, activeChapter.id, next, nextSubpoints)
      onToast(`第 ${levelIndex + 1} 关全部答对，通过！`, "success")
    },
    [activeChapter, activeDoc, levels, onToast, passedLevels, passedSubpoints],
  )

  // 计划就绪把关卡换掉时，可能把正在测的关卡下标挤出范围
  useEffect(() => {
    if (quizLevelIndex !== null && quizLevelIndex >= levels.length) {
      setQuizLevelIndex(null)
    }
  }, [levels.length, quizLevelIndex])

  const quizQuestionIds = useMemo(() => {
    if (quizLevelIndex === null) return []
    const level = levels[quizLevelIndex]
    if (!level) return []
    if (quizSubpointIndex === null) return level.subpoints.flatMap((sp) => sp.questionIds)
    return level.subpoints[quizSubpointIndex]?.questionIds ?? []
  }, [levels, quizLevelIndex, quizSubpointIndex])

  const chapterNo = (activeChapterIndex ?? 0) + 1
  const passedInChapter = passedLevels.filter((index) => index < levels.length).length
  const progressPercent = levels.length
    ? Math.round((passedInChapter / levels.length) * 100)
    : 0

  return (
    <div className={cn("w-full", full && "pb-6")}>
      {view === "docs" && (
        <div>
          <div className="mb-4 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="font-display text-display-l leading-tight text-ink">学习</h1>
              <p className="mt-1 text-caption text-ink-tertiary">
                按最近更新排序 · 点一本资料，从目录一章一章学
              </p>
            </div>
            </div>

          {sortedDocs.length === 0 ? (
            <div className="rounded-xl border border-line-soft bg-paper">
              <EmptyState
                icon={BookOpen}
                title="还没有学习资料"
                description="先上传一份 PDF / Markdown 资料，Tina 会帮你拆目录、按章排关卡。"
                primaryAction={
                  onOpenMode
                    ? { label: "去资料页上传", onClick: () => onOpenMode("docs") }
                    : { label: "问 Tina 怎么开始", onClick: () => onAskTina("我想上传一份资料来学习，怎么开始？") }
                }
              />
            </div>
          ) : (
            <>
              <div
                className={cn(
                  "grid gap-3",
                  full ? "grid-cols-2 sm:grid-cols-3 xl:grid-cols-4" : "grid-cols-2",
                )}
              >
                {sortedDocs.map((doc) => (
                  <LearnDocCard
                    key={doc.id}
                    doc={doc}
                    onOpen={openDoc}
                    runningPlans={runningPlans.filter((plan) => plan.document_id === doc.id)}
                  />
                ))}
              </div>
              <p className="mt-4 flex items-center gap-1.5 text-caption text-ink-disabled">
                <BookOpen className="h-3.5 w-3.5" />
                共 {sortedDocs.length} 本资料 · 学习进度只保存在本机
              </p>
            </>
          )}
        </div>
      )}

      {view === "chapters" && activeDoc && (
        <div>
          <div className="mb-3 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={backToDocs}
              className="inline-flex items-center gap-1 text-caption text-ink-soft transition-colors hover:text-sea"
            >
              ← 学习
            </button>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={openKnowledgeGraph}
                title="查看这本书的章节导图"
                className="inline-flex items-center gap-1 rounded-full border border-sea/30 bg-sea-subtle px-2.5 py-1 text-caption text-sea transition-colors hover:border-sea/50"
              >
                <Network className="h-3.5 w-3.5" />
                章节导图
              </button>
              
            </div>
          </div>

          <div className="mb-4 flex items-start gap-3">
            <DocCover
              doc={activeDoc}
              className="h-[86px] w-[64px] shrink-0 rounded-lg border border-line-soft"
            />
            <div className="min-w-0 flex-1">
              <h2 className="line-clamp-2 font-display text-title-s text-ink">{activeDoc.name}</h2>
              <p className="mt-1 text-caption text-ink-tertiary">
                {activeDoc.type?.toUpperCase() || "DOC"}
                {activeDoc.wordCount ? ` · ${activeDoc.wordCount} 字` : ""}
                {activeDoc.questionCount ? ` · ${activeDoc.questionCount} 题` : ""}
                {activeDoc.updatedAt ? ` · 最近更新 ${formatUpdatedAt(activeDoc.updatedAt)}` : ""}
              </p>
              <p className="mt-1 text-caption text-ink-disabled">
                目录来自资料解析结果 · 点一章展开知识点
              </p>
            </div>
          </div>

          {chaptersLoading ? (
            <div className="space-y-2" aria-busy="true">
              {[0, 1, 2, 3].map((index) => (
                <div
                  key={index}
                  className="h-14 animate-pulse rounded-xl border border-line-light bg-paper-2/60"
                />
              ))}
              <p className="flex items-center gap-1.5 pt-1 text-caption text-ink-tertiary">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在读目录…
              </p>
            </div>
          ) : chaptersError ? (
            <div className="rounded-xl border border-danger/25 bg-danger-soft px-3 py-3">
              <p className="break-words text-small text-danger">目录读取失败：{chaptersError}</p>
              <Button
                variant="secondary"
                size="sm"
                className="mt-2"
                onClick={() => void loadChapters(activeDoc)}
              >
                重试
              </Button>
            </div>
          ) : chapters.length === 0 ? (
            <div className="rounded-xl border border-line-soft bg-paper">
              <EmptyState
                size="sm"
                icon={BookOpen}
                title="这本资料还没有目录"
                description={
                  chaptersStatus === "pending"
                    ? "目录还在解析/生成中，稍后再试；也可以先让 Tina 帮你整理。"
                    : "可以让 Tina 先帮你把资料整理成章节，再一章一章学。"
                }
                primaryAction={{
                  label: "让 Tina 整理目录",
                  onClick: () => onAskTina(`帮我把《${activeDoc.name}》整理成学习目录`),
                }}
                secondaryAction={{
                  label: "重新读取",
                  onClick: () => void loadChapters(activeDoc),
                }}
              />
            </div>
          ) : (
            <div className="space-y-2">
              {chapters.map((chapter, chapterIndex) => {
                const open = openChapterId === chapter.id
                const orchestrating = orchestratingChapterId === chapter.id
                return (
                  <div
                    key={`${chapter.id}-${chapterIndex}`}
                    aria-busy={orchestrating || undefined}
                    className={cn(
                      "rounded-xl border bg-paper transition-colors",
                      open ? "border-sea/40" : "border-line-soft",
                      orchestrating && "orchestrating-card",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setOpenChapterId(open ? "" : chapter.id)}
                      aria-expanded={open}
                      className="flex w-full items-center gap-3 px-3 py-2.5 text-left"
                    >
                      <span
                        className={cn(
                          "flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[11px] font-semibold",
                          open ? "bg-sea text-paper" : "bg-paper-2 text-sea",
                        )}
                      >
                        {chapterIndex + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body text-ink">{chapter.title}</span>
                        <span className="text-caption text-ink-soft">
                          {chapter.keyPoints.length
                            ? `${chapter.keyPoints.length} 个知识点`
                            : ""}
                        </span>
                        {orchestratingChapterId === chapter.id ? (
                          <span className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-sea">
                            <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />
                            正在编排学习内容…{planElapsed > 0 ? `（已 ${planElapsed} 秒）` : ""}
                          </span>
                        ) : null}
                      </span>
                      <ChevronRight
                        className={cn(
                          "h-4 w-4 shrink-0 text-ink-disabled transition-transform",
                          open && "rotate-90 text-sea",
                        )}
                      />
                    </button>

                    {open && (
                      <div className="border-t border-line-soft px-3 pb-3 pt-2 pl-12">
                        {chapter.keyPoints.length > 0 ? (
                          <ul className="space-y-1">
                            {chapter.keyPoints.map((point, pointIndex) => (
                              <li
                                key={`${pointIndex}-${point}`}
                                className="flex gap-2 text-caption text-ink-secondary"
                              >
                                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-sea/50" />
                                <span className="min-w-0 break-words">
                                  <MarkdownWithMath inline className="md-emphasis">
                                    {point}
                                  </MarkdownWithMath>
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-caption text-ink-tertiary">
                            这一章还没拆出知识点；开始学习后 Tina 会边讲边帮你排关卡。
                          </p>
                        )}
                        <Button
                          size="sm"
                          className="mt-2"
                          onClick={() => beginChapter(chapter, chapterIndex)}
                          disabled={orchestratingChapterId === chapter.id}
                        >
                          <Play className="h-3.5 w-3.5" />
                          开始学习
                        </Button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {view === "outline" && activeDoc && activeChapter && (
        <div>
          <div className="mb-3 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={backToChapters}
              className="inline-flex min-w-0 items-center gap-1 text-caption text-ink-soft transition-colors hover:text-sea"
            >
              ← <span className="truncate">{activeDoc.name}</span>
            </button>
            
          </div>

          <div className="mb-3">
            {!/^第[一二三四五六七八九十百千万0-9]+章/.test(activeChapter.title) ? (
              <p className="text-caption text-ink-tertiary">第 {chapterNo} 章</p>
            ) : null}
            <h2 className="font-display text-display-m text-ink">{activeChapter.title}</h2>
            <p className="mt-1 text-caption text-ink-tertiary">
              {levels.length} 关 · 已通过 {passedInChapter} 关 · 点一关让 Tina 讲，讲完做过关测试
            </p>
          </div>

          {levels.length > 0 && (
            <div className="mb-4 h-1.5 overflow-hidden rounded-full bg-paper-2">
              <div
                className="h-full rounded-full bg-success transition-[width] duration-300"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          )}

          {planPhase === "loading" && (
            <div className="mb-3 flex items-center gap-2 rounded-lg border border-line-soft bg-paper-2/60 px-3 py-2 text-caption text-ink-tertiary">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              {planSlow
                ? "本章知识点较多，Tina 还在编排；可以先去别的章节，回来会接着取进度…"
                : "Tina 正在安排本章关卡，先按目录知识点列出来…"}
            </div>
          )}

          {planPhase === "fallback" && planWarning && (
            <div className="mb-3 rounded-lg border border-warning/25 bg-warning-soft px-3 py-2">
              <div className="flex items-start gap-1.5">
                <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
                <p className="min-w-0 break-words text-caption leading-5 text-warning">
                  {planWarning}
                </p>
              </div>
              <Button variant="secondary" size="sm" className="mt-2" onClick={retryPlan}>
                {planFallbackReusable ? "获取最新进度" : "重新排一次"}
              </Button>
            </div>
          )}

          {planPhase === "ready" && planNotice && (
            <div className="mb-3 rounded-lg border border-line-light bg-paper-2/60 px-3 py-2">
              <p className="text-caption font-medium text-ink-soft">{planNotice.title}</p>
              <p className="mt-0.5 break-words text-caption leading-5 text-ink-tertiary">
                {planNotice.detail}
              </p>
            </div>
          )}

          {levels.length === 0 ? (
            <div className="rounded-xl border border-line-soft bg-paper">
              <EmptyState
                size="sm"
                icon={BookOpen}
                title="这一章还没排出关卡"
                description="可以让 Tina 先讲这一章，或者先回目录换一章。"
                primaryAction={{
                  label: "让 Tina 讲这一章",
                  onClick: () =>
                    onAskTina(`帮我讲讲《${activeDoc.name}》第${chapterNo}章「${activeChapter.title}」`),
                }}
                secondaryAction={{ label: "回目录", onClick: backToChapters }}
              />
            </div>
          ) : (
            <div className="space-y-2.5">
              {levels.map((level, levelIndex) => {
                const testableSubpoints = level.subpoints.filter((sp) => sp.questionIds.length > 0)
                const doneSubpoints = level.subpoints.filter((sp) =>
                  passedSubpoints.includes(`${levelIndex}:${level.subpoints.indexOf(sp)}`),
                ).length
                const allSubpointsDone =
                  testableSubpoints.length > 0 &&
                  testableSubpoints.every((sp) =>
                    passedSubpoints.includes(`${levelIndex}:${level.subpoints.indexOf(sp)}`),
                  )
                const passed = passedLevels.includes(levelIndex) || allSubpointsDone
                const active = activeLevelIndex === levelIndex
                const quizOpen = quizLevelIndex === levelIndex
                return (
                  <div
                    key={`${level.id}-${levelIndex}`}
                    className={cn(
                      "rounded-xl border bg-paper transition-colors",
                      passed ? "border-success/30" : active ? "border-sea/50" : "border-line-soft",
                    )}
                  >
                    <div className="flex items-start gap-3 p-3">
                      <span
                        className={cn(
                          "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-caption font-semibold",
                          passed
                            ? "bg-success text-white"
                            : active
                              ? "bg-sea text-paper"
                              : "bg-paper-2 text-ink-soft",
                        )}
                      >
                        {passed ? <CheckCircle2 className="h-4 w-4" /> : levelIndex + 1}
                      </span>
                      <button
                        type="button"
                        onClick={() => teachLevel(level, levelIndex)}
                        title="让 Tina 讲这一关"
                        className="min-w-0 flex-1 rounded-md text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                      >
                        <span
                          className={cn(
                            "block break-words text-body font-medium",
                            active ? "text-sea" : "text-ink",
                          )}
                        >
                          {level.title}
                        </span>
                        <span className="mt-0.5 block text-caption text-ink-tertiary">
                          {passed
                            ? "已通过 · 点一下可以再让 Tina 讲讲"
                            : level.subpoints.length > 0
                              ? `${doneSubpoints}/${level.subpoints.length} 个小点完成 · 点小点问 Tina`
                              : level.questionCount > 0
                                ? `计划里 ${level.questionCount} 道题 · 点一下让 Tina 讲`
                                : "点一下让 Tina 讲这一关"}
                        </span>
                      </button>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="shrink-0"
                        disabled={quizOpen}
                        onClick={() => startLevelQuiz(levelIndex)}
                      >
                        {testableSubpoints.length > 1
                          ? passed ? "重测整关" : "整关测"
                          : passed ? "再测一次" : "我记住了，测我"}
                      </Button>
                    </div>

                    {level.subpoints.length > 0 && (
                      <div className="border-t border-line-light px-3 pb-2.5 pt-2 pl-12">
                        <ol className="space-y-1.5">
                          {level.subpoints.map((sp, spIndex) => {
                            const done = passedSubpoints.includes(`${levelIndex}:${spIndex}`)
                            const hasQuestions = sp.questionIds.length > 0
                            return (
                              <li key={`${spIndex}-${sp.title}`} className="flex items-start gap-2">
                                <span
                                  className={cn(
                                    "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px]",
                                    done ? "bg-success text-white" : "bg-paper-2 text-ink-tertiary",
                                  )}
                                >
                                  {done ? <CheckCircle2 className="h-3 w-3" /> : spIndex + 1}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onAskTina(
                                        `教我这个小点：${sp.title}（${level.title}）${sp.detail ? `。${sp.detail}` : ""}`,
                                      )
                                    }
                                    className="w-full rounded text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                                    title="让 Tina 讲这个小点"
                                  >
                                    <span
                                      className={cn(
                                        "break-words text-caption",
                                        done ? "text-ink-secondary" : "text-ink",
                                      )}
                                    >
                                      {sp.title}
                                    </span>
                                    {sp.detail ? (
                                      <span className="mt-0.5 block break-words text-[11px] leading-4 text-ink-tertiary">
                                        {sp.detail}
                                      </span>
                                    ) : null}
                                  </button>
                                </div>
                                {hasQuestions ? (
                                  done ? (
                                    <span className="shrink-0 text-[11px] text-success">已通过</span>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => startSubpointQuiz(levelIndex, spIndex)}
                                      className="shrink-0 rounded-full border border-sea/30 px-2.5 py-1 text-[11px] font-medium text-sea transition-colors can-hover:hover:bg-sea/5"
                                    >
                                      测 {sp.questionIds.length} 题
                                    </button>
                                  )
                                ) : null}
                              </li>
                            )
                          })}
                        </ol>
                        {level.tip && (
                          <p className="mt-2 break-words text-caption text-ink-tertiary">
                            提示：{level.tip}
                          </p>
                        )}
                      </div>
                    )}

                    {quizOpen && (
                      <div className="px-3 pb-3">
                        <LearnQuizPanel
                          documentId={activeDoc.id}
                          chapter={activeChapter}
                          level={level}
                          questionIds={quizQuestionIds}
                          onPassed={() =>
                            quizSubpointIndex === null
                              ? handleLevelPassed(levelIndex)
                              : handleSubpointPassed(levelIndex, quizSubpointIndex)
                          }
                          onClose={() => {
                            setQuizLevelIndex(null)
                            setQuizSubpointIndex(null)
                          }}
                          onToast={onToast}
                          onAskTina={onAskTina}
                        />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          <p className="mt-4 flex items-center gap-1.5 text-caption text-ink-disabled">
            <Sparkles className="h-3.5 w-3.5" />
            关卡来自学习计划；生成失败请重试 · 进度只保存在本机
          </p>
        </div>
      )}
    </div>
  )
}

/** 资料封面：缩略图加载失败时退回文件图标，不留破图 */
function DocCover({ doc, className }: { doc: DocLite; className?: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) {
    return (
      <div
        className={cn(
          "flex items-center justify-center bg-gradient-to-br from-primary/10 to-surface-soft text-ink-tertiary",
          className,
        )}
      >
        <FileText className="h-7 w-7" strokeWidth={1.5} />
      </div>
    )
  }
  return (
    <img
      src={getThumbnailUrl(doc.id)}
      alt={doc.name}
      loading="lazy"
      className={cn("bg-gradient-to-br from-primary/10 to-surface-soft object-cover", className)}
      onError={() => setFailed(true)}
    />
  )
}

/** 默认视图的资料卡片：书名 / 类型 / 最近学习，不展示推算出来的题数和封面 */
function LearnDocCard({
  doc,
  onOpen,
  runningPlans = [],
}: {
  doc: DocLite
  onOpen: (doc: DocLite) => void
  runningPlans?: StudyPlanListItem[]
}) {
  const processing = doc.status === "processing" || doc.ocrStatus === "processing"
  const processingLabel = "解析中…"
  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={() => onOpen(doc)}
        className={cn(
          "group flex w-full items-start gap-3 rounded-xl border border-line-soft bg-surface p-3.5 text-left shadow-xs transition-[background-color,border-color,color,box-shadow] duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
          processing
            ? "cursor-progress opacity-75 saturate-50"
            : "hover:-translate-y-0.5 hover:border-primary/30 hover:shadow-md",
        )}
      >
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <FileText className="h-5 w-5" strokeWidth={2} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 text-small font-medium leading-tight text-ink-primary">
            {doc.name}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-caption text-ink-tertiary">
            <span className="rounded-[3px] border border-line-light px-1.5 py-0.5 text-[10px] uppercase tracking-wide">
              {doc.type?.toUpperCase() || "DOC"}
            </span>
            <span>{processing ? processingLabel : hasDocProgress(doc.id) ? "有学习进度" : "还没开始学习"}</span>
          </div>
        </div>
        {processing ? (
          <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-sea" strokeWidth={2} />
        ) : (
          <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-ink-disabled transition-colors group-hover:text-primary" strokeWidth={2} />
        )}
      </button>

      {runningPlans.length > 0 ? (
        <div className="mt-1.5 space-y-1.5">
          {runningPlans.map((plan) => (
            <button
              key={plan.id}
              type="button"
              onClick={() => onOpen(doc)}
              title="后台正在编排，可以先去做别的；完成后回到学习页即可"
              className="orchestrating-card flex w-full items-center gap-2 rounded-xl border border-line-soft bg-paper px-3 py-2 text-left"
            >
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sea" strokeWidth={2} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-caption text-ink">
                  {plan.chapter_title || "学习内容"}编排中
                </span>
                <span className="mt-0.5 block text-[11px] text-ink-tertiary">
                  可以先去忙别的，完成后回来看
                </span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
