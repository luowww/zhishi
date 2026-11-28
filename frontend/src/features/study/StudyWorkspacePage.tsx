import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import {
  ArrowRight,
  ChevronLeft,
  FileText,
  List,
  Loader2,
  Map as MapIcon,
  PlayCircle,
  RefreshCw,
  Sparkles,
  XCircle,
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
import type { DocumentContentMeta, LearningPathChapter, LearningPathResult, QuizSession } from "@/types"
import type { StudyPlanListItem } from "./types"

/**
 * 学习工作台：**封面留在左边，目录从封面右侧延伸出来**。
 *
 * 这里不展示正文——点开一本书看到的是放大的封面 + 这本书的目录思维导图；
 * 点目录里的某一章才「展开」出两个动作：
 * - 学习这一章：生成/继续 Agent 编排的关卡（知识点 → 题目），进 `/study/chapter/:planId`
 * - 刷这一章的题目：直接拿这一章已有题目开一场练习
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
  /** 默认思维导图：目录从封面右侧「延伸」出来 */
  const [chapterView, setChapterView] = useState<"map" | "list">("map")
  /** 展开的章节（0 基下标） */
  const [activeChapter, setActiveChapter] = useState<number | null>(null)
  /** 正在开：study=生成/进关卡，quiz=开这一章的练习 */
  const [busy, setBusy] = useState<{ chapterId: string; kind: "study" | "quiz" } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pathPollRef = useRef<number | null>(null)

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

  // ─── 这本书已有的关卡（「学习这一章」变成「继续」用） ──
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

  /** 学习这一章：有关卡就继续，没有就生成一份再进 */
  const handleStudyChapter = async (chapter: LearningPathChapter) => {
    if (!chapter.id || busy) return
    const existing = planByChapter.get(chapter.title)
    if (existing && !existing.completed) {
      navigate(`/study/chapter/${encodeURIComponent(existing.id)}`, { state: { from: "study" } })
      return
    }
    setBusy({ chapterId: chapter.id, kind: "study" })
    setError(null)
    try {
      const plan = await studyPlanApi.create(docId, chapter.id)
      navigate(`/study/chapter/${encodeURIComponent(plan.id)}`, { state: { from: "study" } })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "这一章的关卡没生成成功，稍后再试")
      setBusy(null)
    }
  }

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

  const chapters = path?.chapters || []
  const picked = activeChapter != null ? chapters[activeChapter] ?? null : null
  const pickedPlan = picked ? planByChapter.get(picked.title) : undefined
  const ongoingCount = plans.filter((p) => !p.completed).length

  return (
    <AppShell maxWidth={null} noPadding>
      <SplitPane
        className="h-full"
        storageKey="zhishi.study.workspace.split"
        defaultRatio={0.42}
        leftMinWidth={320}
        rightMinWidth={420}
        separatorLabel="调整封面和目录的宽度"
        left={
          <div className="flex h-full flex-col">
            <div className="shrink-0 border-b border-line-light px-4 py-3 md:px-6">
              <PageHeader title="学习" subtitle="封面在左，目录往右延伸">
                <Button variant="ghost" size="sm" onClick={() => navigate("/study")}>
                  <ChevronLeft className="w-4 h-4" />
                  返回学习
                </Button>
              </PageHeader>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-5 py-5 md:px-6">
              <div className="mx-auto w-full max-w-[360px]">
                {/* 放大的封面 */}
                <div className="overflow-hidden rounded-xl border border-line-soft bg-surface shadow-sm">
                  <div className="relative aspect-[3/4] bg-gradient-to-br from-primary/10 to-surface-soft">
                    {!coverError ? (
                      <img
                        src={getThumbnailUrl(docId)}
                        alt={meta?.file_name || "封面"}
                        className="h-full w-full object-cover"
                        onError={() => setCoverError(true)}
                      />
                    ) : (
                      <div className="flex h-full flex-col items-center justify-center gap-2 text-ink-tertiary">
                        <FileText className="h-10 w-10" strokeWidth={1.5} />
                        <span className="line-clamp-2 px-3 text-center text-caption">
                          {meta?.file_name || "这本书还没有封面"}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                <h2 className="mt-4 font-display text-[20px] font-semibold leading-snug text-ink-primary">
                  {meta?.file_name || "这本书"}
                </h2>
                <p className="mt-1.5 text-caption text-ink-tertiary">
                  {chapters.length > 0 ? `${chapters.length} 章` : "目录待提取"}
                  {ongoingCount > 0 ? ` · ${ongoingCount} 章在学` : ""}
                </p>

                <p className="mt-4 flex items-start gap-2 text-caption leading-6 text-ink-tertiary">
                  <MapIcon className="mt-1 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  点右边目录里的某一章，会展开「学习这一章」和「刷这一章的题目」。
                </p>
              </div>
            </div>
          </div>
        }
        right={
          <div className="flex h-full flex-col border-l border-line-light">
            <div className="shrink-0 px-4 pt-4 md:px-5">
              <SectionHeader
                title={path?.title || "书本目录"}
                subtitle={`${chapters.length} 章 · 点一章展开`}
                onTitleClick={
                  chapters.length
                    ? () => setChapterView((v) => (v === "map" ? "list" : "map"))
                    : undefined
                }
                titleHint={
                  chapters.length
                    ? chapterView === "map"
                      ? "换成列表 →"
                      : "← 看思维导图"
                    : undefined
                }
              >
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleRegenerate()}
                  disabled={generatingPath || loadingPath}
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
              ) : (
                <div className="space-y-3">
                  {/* 展开的那一章：两个动作 */}
                  {picked && (
                    <div className="rounded-[4px] border border-primary/30 bg-paper px-4 py-3.5">
                      <p className="text-small font-medium text-ink-primary">{picked.title}</p>
                      {(picked.key_points?.length ?? 0) > 0 && (
                        <ul className="mt-2 space-y-1">
                          {picked.key_points.slice(0, 5).map((point, i) => (
                            <li
                              key={`${i}-${point}`}
                              className="flex gap-2 text-caption leading-6 text-ink-soft"
                            >
                              <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-primary/60" />
                              <span className="min-w-0 break-words">{point}</span>
                            </li>
                          ))}
                        </ul>
                      )}

                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={Boolean(busy) || !picked.id}
                          onClick={() => void handleStudyChapter(picked)}
                        >
                          {busy?.chapterId === picked.id && busy?.kind === "study" ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <Sparkles className="w-4 h-4" strokeWidth={2} />
                          )}
                          {pickedPlan && !pickedPlan.completed ? "继续学习这一章" : "学习这一章"}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={Boolean(busy) || !picked.id}
                          onClick={() => void handleQuizChapter(picked)}
                        >
                          {busy?.chapterId === picked.id && busy?.kind === "quiz" ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <PlayCircle className="w-4 h-4" strokeWidth={2} />
                          )}
                          刷这一章的题目
                          <ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
                        </Button>
                      </div>
                      <p className="mt-2 text-caption text-ink-disabled">
                        「学习这一章」= 知识点→题目交错编排（Agent 出编排，右侧带 Tina）；
                        「刷这一章」= 直接拿这一章已有题目开练。
                      </p>
                    </div>
                  )}

                  {chapterView === "map" ? (
                    <Card className="overflow-hidden">
                      <ChapterMindMap
                        chapters={chapters}
                        title={path?.title}
                        activeChapter={activeChapter}
                        onPickChapter={(index) =>
                          setActiveChapter((prev) => (prev === index ? null : index))
                        }
                      />
                    </Card>
                  ) : (
                    <ul className="space-y-2">
                      {chapters.map((ch, index) => {
                        const plan = planByChapter.get(ch.title)
                        const isPicked = activeChapter === index
                        return (
                          <li key={ch.id || ch.title}>
                            <button
                              type="button"
                              onClick={() =>
                                setActiveChapter((prev) => (prev === index ? null : index))
                              }
                              className={cn(
                                "flex w-full items-start justify-between gap-3 rounded-[4px] border px-3.5 py-3 text-left transition-colors",
                                isPicked
                                  ? "border-primary/45 bg-primary-soft/40"
                                  : "border-line-light bg-paper hover:border-primary/30",
                              )}
                            >
                              <span className="min-w-0">
                                <span className="flex items-center gap-1.5 text-small font-medium text-ink-primary">
                                  <MapIcon
                                    className="h-3.5 w-3.5 shrink-0 text-ink-tertiary"
                                    strokeWidth={2}
                                  />
                                  <span className="min-w-0 break-words">{ch.title}</span>
                                </span>
                                {(ch.key_points?.length ?? 0) > 0 && (
                                  <span className="mt-1 line-clamp-2 block text-caption text-ink-tertiary">
                                    {ch.key_points.slice(0, 3).join(" · ")}
                                  </span>
                                )}
                              </span>
                              <span className="shrink-0 text-caption text-ink-tertiary">
                                {plan && !plan.completed ? "在学" : isPicked ? "收起" : "展开"}
                              </span>
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  )}

                  {!picked && chapters.length > 0 && (
                    <p className="flex items-center gap-1.5 px-1 text-caption text-ink-disabled">
                      <XCircle className="h-3.5 w-3.5" strokeWidth={2} />
                      点上面目录里的任意一章，展开学习入口
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        }
      />
    </AppShell>
  )
}
