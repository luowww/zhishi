import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import {
  ArrowRight,
  ChevronLeft,
  FileText,
  List,
  Loader2,
  Network,
  PlayCircle,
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
import { cn } from "@/lib/utils"
import { getThumbnailUrl, kbApi, quizApi, studyPlanApi } from "@/lib/api"
import type {
  DocumentContentMeta,
  LearningPathChapter,
  LearningPathResult,
  QuizSession,
} from "@/types"
import type { StudyPlanListItem } from "./types"
import { OrchestrateCard, type OrchestrateState } from "./OrchestrateCard"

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
  const [orchRetryChapter, setOrchRetryChapter] = useState<LearningPathChapter | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pathPollRef = useRef<number | null>(null)
  const autoOpenedRef = useRef(false)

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
    const map = new Map<string, StudyPlanListItem>()
    for (const plan of plans) {
      const key = plan.chapter_title || ""
      const prev = map.get(key)
      if (!prev || (plan.updated_at || "") > (prev.updated_at || "")) map.set(key, plan)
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

  /** 学这一章：有关卡就继续，没有就生成一份再进 */
  const handleStudyChapter = async (chapter: LearningPathChapter) => {
    if (!chapter.id || busy) return
    const existing = planByChapter.get(chapter.title)
    if (existing && !existing.completed) {
      navigate(`/study/chapter/${encodeURIComponent(existing.id)}`, { state: { from: "study" } })
      return
    }
    setBusy({ chapterId: chapter.id, kind: "study" })
    setError(null)
    setOrchRetryChapter(chapter)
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
            })
            void loadPlans()
          } else if (plan.status === "failed") {
            setOrch({
              phase: "failed",
              planId,
              chapterTitle: orch.chapterTitle,
              error: plan.error || "这一章没能排成关卡",
            })
          }
        })
        .catch(() => {})
    }, 1500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [orch, loadPlans])

  /** 刷这一章的题目：直接拿这一章已有题目开一场练习 */
  const handleQuizChapter = async (chapter: LearningPathChapter) => {
    if (!chapter.id || busy) return
    setBusy({ chapterId: chapter.id, kind: "quiz" })
    setError(null)
    try {
      const res = await quizApi.createSession({
        document_id: docId,
        chapter_id: chapter.id,
        sort: "type",
        title: chapter.title || "章节练习",
      })
      const session = res as QuizSession
      navigate(`/quiz/session?session_id=${encodeURIComponent(session.id)}`)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "这一章还没有题目，先给它出题再来")
      setBusy(null)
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
          "hidden overflow-hidden transition-all duration-500 ease-out md:block",
          // 点「学这一章」后封面栏整体收掉，目录顺势铺开，最右侧再出编排卡片
          orch && "!basis-0 !min-w-0 !max-w-0 opacity-0",
        )}
        rightClassName="overflow-hidden"
        left={
          <div className="flex h-full flex-col">
            <div className="shrink-0 border-b border-line-light px-4 py-3">
              <PageHeader title="学习">
                <Button variant="ghost" size="sm" onClick={() => navigate("/study")}>
                  <ChevronLeft className="w-4 h-4" />
                  返回学习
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
                  "group relative w-full max-w-[150px] max-h-[26vh] sm:max-w-[240px] sm:max-h-[46vh] transition-transform duration-300",
                  "focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                  orch && "animate-cover-out pointer-events-none",
                  !orch && (opened ? "animate-cover-open" : "hover:-translate-y-0.5"),
                )}
              >
                <div className="aspect-[3/4] max-h-[26vh] overflow-hidden rounded-lg border border-line-soft bg-surface shadow-[0_10px_30px_-12px_rgba(20,40,40,0.35)] sm:max-h-[46vh]">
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
                  onClick={() => navigate("/study")}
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
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleRegenerate()}
                  disabled={generatingPath || loadingPath}
                  className="hidden md:inline-flex"
                >
                  {generatingPath ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <RefreshCw className="w-4 h-4" />
                  )}
                  {generatingPath ? "提取中" : "重新提取"}
                </Button>
              </SectionHeader>

              {error && (
                <div className="mb-3 rounded-md border border-danger/25 bg-danger-soft px-3 py-2 text-small text-danger">
                  {error}
                </div>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-4 pb-6 md:px-5">
              {loadingPath && !path ? (
                <Card className="flex items-center justify-center gap-2 p-6 text-ink-tertiary">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span className="text-small">加载目录…</span>
                </Card>
              ) : generatingPath ? (
                <Card className="p-6 text-center text-small text-ink-tertiary">
                  <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin" />
                  正在提取目录，通常十几秒
                </Card>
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
                <div className="animate-unfold-right">
                  <Card className="overflow-hidden">
                    <ChapterMindMap chapters={chapters} title={path?.title} />
                  </Card>
                </div>
              ) : (
                // 目录：只列章节条目，点一条就地展开两个动作
                <ul key={unfoldKey} className="animate-unfold-right space-y-1.5">
                  {chapters.map((ch, index) => {
                    const plan = planByChapter.get(ch.title)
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
                            "flex w-full items-center gap-3 rounded-[4px] border px-3.5 py-2.5 text-left transition-colors",
                            isOpen
                              ? "border-primary/45 bg-primary-soft/40"
                              : "border-line-light bg-paper hover:border-primary/30",
                          )}
                        >
                          <span className="w-7 shrink-0 text-caption tabular-nums text-ink-tertiary">
                            {index + 1}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-small font-medium text-ink-primary">
                            {ch.title}
                          </span>
                          {plan && !plan.completed && (
                            <span className="shrink-0 rounded-full bg-primary-soft px-2 py-0.5 text-caption text-primary">
                              在学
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

                        {/* 展开：只有两个动作，不铺知识点 */}
                        {isOpen && (
                          <div className="animate-row-in mt-1.5 flex flex-wrap gap-2 rounded-[4px] border border-line-light bg-paper-2/40 px-3.5 py-2.5">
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
                              {plan && !plan.completed ? "继续学这一章" : "学这一章"}
                            </Button>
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
                onEnter={(planId) =>
                  navigate(`/study/chapter/${encodeURIComponent(planId)}`, {
                    state: { from: "study" },
                  })
                }
                onRetry={() => {
                  if (orchRetryChapter) void handleStudyChapter(orchRetryChapter)
                }}
                onClose={() => setOrch(null)}
              />
            )}
          </div>
        }
      />
    </AppShell>
  )
}
