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
import {
  BookOpen,
  CheckCircle2,
  ChevronRight,
  FileText,
  Loader2,
  Maximize2,
  Minimize2,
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
  readChapterProgress,
  sortDocsByRecent,
  writeChapterProgress,
  type LearnChapter,
  type LearnLevel,
} from "./learn/logic"
import type { CanvasCommonProps, DocLite } from "./types"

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

export function LearnCanvas({
  docs,
  docsAreDemo,
  onAskTina,
  full,
  onMaximize,
  onToast,
  onOpenMode,
  activeDocId,
}: LearnCanvasProps): JSX.Element {
  const [view, setView] = useState<View>("docs")
  const [activeDoc, setActiveDoc] = useState<DocLite | null>(null)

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

  const chaptersRequestRef = useRef(0)
  const planRunRef = useRef(0)
  const appliedActiveDocRef = useRef<string | null>(null)

  const sortedDocs = useMemo(() => sortDocsByRecent(docs), [docs])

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
      if (docsAreDemo) {
        onToast("当前是演示资料，接上后端并上传资料后才能学习", "info")
        return
      }
      planRunRef.current += 1
      // 记住当前资料：画布顶部「知识图谱」tab 打开时也会直接选这本书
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
      setQuizLevelIndex(null)
      setActiveLevelIndex(null)
      setPlanPhase("idle")
      setPlanWarning("")
      setPlanNotice(null)
      void loadChapters(doc)
    },
    [docsAreDemo, loadChapters, onToast],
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

  /**
   * 生成/复用一个章节的学习计划。
   *
   * 接口是后台编排：create 返回时通常还在 generating，需要每 1.5s 轮询 get，
   * 直到 status=ready 且 levels 有内容（字段处理对齐 StudyPlanPage）。
   * 等待期间先用章节 keyPoints 把关卡列出来，用户不用盯着空白。
   */
  const loadPlan = useCallback(async (doc: DocLite, chapter: LearnChapter) => {
    const run = ++planRunRef.current
    setPlanPhase("loading")
    setPlanWarning("")
    setPlanSlow(false)
    setPlanFallbackReusable(false)
    setPlanNotice(null)
    setLevels(levelsFromKeyPoints(chapter))
    setActiveLevelIndex(null)
    setQuizLevelIndex(null)

    if (!chapter.hasRealId) {
      setPlanPhase("fallback")
      setPlanWarning("目录里这一章没有章节 ID，先按章节知识点列关卡；生成学习计划需要后端章节数据。")
      return
    }

    const fallback = (reason: string, reusable = false) => {
      if (run !== planRunRef.current) return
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
      plan = await studyPlanApi.create(doc.id, chapter.id)
    } catch (error) {
      fallback(`学习计划生成失败（${errorText(error)}），先按章节知识点列关卡。`)
      return
    }
    if (run !== planRunRef.current) return
    if (applyPlan(plan)) return
    if (plan.status === "failed") {
      fallback(`学习计划生成失败${plan.error ? `：${plan.error}` : ""}，先按章节知识点列关卡。`)
      return
    }
    // ready 却没有 levels，或返回了没见过的状态：再轮询也不会变，直接降级
    if (!isPlanPending(plan)) {
      fallback("学习计划没有返回可用关卡，先按章节知识点列关卡；可以稍后重试。")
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
            `学习计划生成失败${latest.error ? `：${latest.error}` : ""}，先按章节知识点列关卡。`,
          )
          return
        }
        if (!isPlanPending(latest)) {
          fallback("学习计划没有返回可用关卡，先按章节知识点列关卡；可以稍后重试。")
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

  /** 把当前资料带到知识图谱画布（GraphCanvas 会从 localStorage 读取初始资料） */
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
    void loadPlan(activeDoc, activeChapter)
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
    setQuizLevelIndex(levelIndex)
  }, [])

  const handleLevelPassed = useCallback(
    (levelIndex: number) => {
      if (!activeDoc || !activeChapter) return
      if (passedLevels.includes(levelIndex)) return
      const next = [...passedLevels, levelIndex].sort((a, b) => a - b)
      setPassedLevels(next)
      writeChapterProgress(activeDoc.id, activeChapter.id, next)
      onToast(`第 ${levelIndex + 1} 关全部答对，通过！`, "success")
    },
    [activeChapter, activeDoc, onToast, passedLevels],
  )

  // 计划就绪把关卡换掉时，可能把正在测的关卡下标挤出范围
  useEffect(() => {
    if (quizLevelIndex !== null && quizLevelIndex >= levels.length) {
      setQuizLevelIndex(null)
    }
  }, [levels.length, quizLevelIndex])

  const chapterNo = (activeChapterIndex ?? 0) + 1
  const passedInChapter = passedLevels.filter((index) => index < levels.length).length
  const progressPercent = levels.length
    ? Math.round((passedInChapter / levels.length) * 100)
    : 0

  const maximizeButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      onClick={() => onMaximize(!full)}
      title={full ? "还原画布" : "放大画布"}
      aria-label={full ? "还原画布" : "放大画布"}
    >
      {full ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
    </Button>
  )

  return (
    <div className={cn("w-full", full && "pb-6")}>
      {view === "docs" && (
        <div>
          <div className="mb-4 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="font-display text-display-l leading-tight text-ink">学习</h1>
              <p className="mt-1 text-caption text-ink-tertiary">
                按最近学习排序 · 点一本资料，从目录一章一章学
              </p>
            </div>
            {maximizeButton}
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
                  <LearnDocCard key={doc.id} doc={doc} onOpen={openDoc} />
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
                title="查看这本书的知识图谱"
                className="inline-flex items-center gap-1 rounded-full border border-sea/30 bg-sea-subtle px-2.5 py-1 text-caption text-sea transition-colors hover:border-sea/50"
              >
                <Network className="h-3.5 w-3.5" />
                知识图谱
              </button>
              {maximizeButton}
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
                return (
                  <div
                    key={`${chapter.id}-${chapterIndex}`}
                    className={cn(
                      "rounded-xl border bg-paper",
                      open ? "border-sea/40" : "border-line-soft",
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
            {maximizeButton}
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
                className="h-full rounded-full bg-success transition-all duration-300"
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
                const passed = passedLevels.includes(levelIndex)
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
                        {passed ? "再测一次" : "我记住了，测我"}
                      </Button>
                    </div>

                    {level.points.length > 0 && (
                      <div className="border-t border-line-light px-3 pb-2.5 pt-2 pl-12">
                        <ul className="space-y-1">
                          {level.points.slice(0, 4).map((point, pointIndex) => (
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
                        {level.points.length > 4 && (
                          <p className="mt-1 text-caption text-ink-disabled">
                            还有 {level.points.length - 4} 个要点…
                          </p>
                        )}
                        {level.tip && (
                          <p className="mt-1.5 break-words text-caption text-ink-tertiary">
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
                          onPassed={() => handleLevelPassed(levelIndex)}
                          onClose={() => setQuizLevelIndex(null)}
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
            关卡来自学习计划；计划未就绪时先按章节知识点列 · 进度只保存在本机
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

/** 默认视图的资料卡片：封面 / 书名 / 题数 / 最近学习 */
function LearnDocCard({ doc, onOpen }: { doc: DocLite; onOpen: (doc: DocLite) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(doc)}
      className="group flex w-full flex-col overflow-hidden rounded-xl border border-line-soft bg-surface text-left shadow-xs transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/30 hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
    >
      <div className="relative aspect-[3/4] overflow-hidden bg-gradient-to-br from-primary/10 to-surface-soft">
        <DocCover
          doc={doc}
          className="h-full w-full transition-transform duration-300 group-hover:scale-[1.02]"
        />
        {doc.questionCount ? (
          <span className="absolute right-2 top-2 rounded-full bg-surface/90 px-2 py-0.5 text-caption font-medium text-ink-primary shadow-xs backdrop-blur-sm">
            {doc.questionCount} 题
          </span>
        ) : null}
      </div>
      <div className="space-y-1.5 p-3">
        <div className="line-clamp-2 text-small font-medium leading-tight text-ink-primary">
          {doc.name}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-caption text-ink-tertiary">
          <span className="rounded-[3px] border border-line-light px-1.5 py-0.5 text-[10px] uppercase tracking-wide">
            {doc.type?.toUpperCase() || "DOC"}
          </span>
          <span>{doc.questionCount ? `${doc.questionCount} 题` : "题目待生成"}</span>
        </div>
        <div className="text-caption text-ink-disabled">
          {doc.updatedAt ? `最近学习 ${formatUpdatedAt(doc.updatedAt)}` : "还没开始学习"}
        </div>
      </div>
    </button>
  )
}



