import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import {
  ArrowRight,
  ChevronLeft,
  List,
  Loader2,
  Map as MapIcon,
  PlayCircle,
  RefreshCw,
  XCircle,
} from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { SplitPane } from "@/components/layout/SplitPane"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { DocumentContentViewer } from "@/components/blocks/DocumentContentViewer"
import { ChapterMindMap } from "@/components/blocks/ChapterMindMap"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { EmptyState } from "@/components/ui/empty-state"
import { cn } from "@/lib/utils"
import { kbApi, studyPlanApi } from "@/lib/api"
import type { DocumentContentMeta, LearningPathResult } from "@/types"
import type { StudyPlanListItem } from "./types"

/**
 * 学习工作台：左边放大看资料，右边是这本书的目录（列表 / 思维导图两种看法）。
 *
 * 点某一章的「刷这一章」就为那一章生成关卡（知识点 → 题目），生成后直接进
 * `/study/chapter/:planId` —— 那里右侧挂着这份计划专属的 Tina，答疑都在聊天里。
 *
 * 已经建过关卡的章，按钮变成「继续」，和 /study 首页是同一份数据。
 */
export function StudyWorkspacePage() {
  const { docId = "" } = useParams<{ docId: string }>()
  const navigate = useNavigate()

  const [meta, setMeta] = useState<DocumentContentMeta | null>(null)
  const [loadingDoc, setLoadingDoc] = useState(true)

  const [path, setPath] = useState<LearningPathResult | null>(null)
  const [loadingPath, setLoadingPath] = useState(true)
  const [generatingPath, setGeneratingPath] = useState(false)

  const [plans, setPlans] = useState<StudyPlanListItem[]>([])
  // 默认就是思维导图（new.md：点开资料，右侧延伸出书本目录的思维导图）
  const [chapterView, setChapterView] = useState<"list" | "map">("map")
  /** 思维导图里点中的那一章（0 基下标） */
  const [activeChapter, setActiveChapter] = useState<number | null>(null)
  const [starting, setStarting] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pathPollRef = useRef<number | null>(null)

  // ─── 资料正文 ──────────────────────────────────────
  useEffect(() => {
    if (!docId) return
    let cancelled = false
    setLoadingDoc(true)
    kbApi
      .getDocumentContent(docId)
      .then((res) => {
        if (!cancelled) setMeta(res)
      })
      .catch(() => {
        if (!cancelled) setMeta(null)
      })
      .finally(() => {
        if (!cancelled) setLoadingDoc(false)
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

  // 提取目录是后台任务，轮询等它出章节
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

  // ─── 这本书已有的关卡（续做入口） ──────────────────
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

  /** 章节标题 → 已有的关卡（同一章可能有多份，取最近更新的那份） */
  const planByChapter = useMemo(() => {
    const map = new Map<string, StudyPlanListItem>()
    for (const plan of plans) {
      const key = plan.chapter_title || ""
      const prev = map.get(key)
      if (!prev || (plan.updated_at || "") > (prev.updated_at || "")) map.set(key, plan)
    }
    return map
  }, [plans])

  const openChapter = async (chapterId: string, chapterTitle: string) => {
    if (starting) return
    const existing = planByChapter.get(chapterTitle)
    if (existing && !existing.completed) {
      navigate(`/study/chapter/${encodeURIComponent(existing.id)}`, { state: { from: "study" } })
      return
    }
    setStarting(chapterId)
    setError(null)
    try {
      const plan = await studyPlanApi.create(docId, chapterId)
      navigate(`/study/chapter/${encodeURIComponent(plan.id)}`, { state: { from: "study" } })
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "这一章的关卡没生成成功，稍后再试")
      setStarting(null)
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
  const pickedChapter =
    activeChapter != null ? chapters[activeChapter] ?? null : null
  const previewMode = meta?.preview_mode === "text" ? "text" : "markdown"

  return (
    <AppShell maxWidth={null} noPadding>
      <SplitPane
        className="h-full"
        storageKey="zhishi.study.workspace.split"
        defaultRatio={0.5}
        leftMinWidth={380}
        rightMinWidth={360}
        separatorLabel="调整资料和目录的宽度"
        left={
          <div className="flex h-full flex-col">
            <div className="shrink-0 border-b border-line-light px-4 py-3 md:px-6">
              <PageHeader
                title={meta?.file_name || "学习"}
                subtitle="左边看资料，右边挑一章开始学"
              >
                <Button variant="ghost" size="sm" onClick={() => navigate("/study")}>
                  <ChevronLeft className="w-4 h-4" />
                  返回学习
                </Button>
              </PageHeader>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto scroll-thin px-4 py-4 md:px-6">
              {loadingDoc ? (
                <div className="flex items-center justify-center gap-2 py-20 text-ink-tertiary">
                  <Loader2 className="h-5 w-5 animate-spin" />
                  加载资料…
                </div>
              ) : meta?.content ? (
                <DocumentContentViewer
                  docId={docId}
                  previewMode={previewMode}
                  content={meta.content}
                  className="text-body"
                />
              ) : (
                <EmptyState
                  icon={XCircle}
                  title="这份资料还没有正文"
                  description="可能是扫描件还在解析，回资料页看看解析状态。"
                  size="sm"
                  primaryAction={{
                    label: "回资料页",
                    onClick: () => navigate(`/quiz/doc/${encodeURIComponent(docId)}`),
                  }}
                />
              )}
            </div>
          </div>
        }
        right={
          <div className="flex h-full flex-col border-l border-line-light">
            <div className="shrink-0 px-4 pt-4 md:px-5">
              <SectionHeader
                title={path?.title || "书本目录"}
                subtitle={`${chapters.length} 章 · 点一章开始学`}
                onTitleClick={
                  chapters.length
                    ? () => setChapterView((v) => (v === "list" ? "map" : "list"))
                    : undefined
                }
                titleHint={
                  chapters.length
                    ? chapterView === "list"
                      ? "看思维导图 →"
                      : "← 返回目录"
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
              ) : chapterView === "map" ? (
                <div className="space-y-3">
                  {/* 点中某一章 → 卡片放在导图**上方**，不用滚下去找「刷这一章」 */}
                  {pickedChapter && (
                    <div className="rounded-[4px] border border-primary/30 bg-paper px-4 py-3">
                      <p className="text-small font-medium text-ink-primary">
                        {pickedChapter.title}
                      </p>
                      {(pickedChapter.key_points?.length ?? 0) > 0 && (
                        <p className="mt-1 text-caption text-ink-tertiary">
                          {pickedChapter.key_points.slice(0, 3).join(" · ")}
                        </p>
                      )}
                      <button
                        type="button"
                        disabled={Boolean(starting) || !pickedChapter.id}
                        onClick={() =>
                          void openChapter(pickedChapter.id as string, pickedChapter.title)
                        }
                        className={cn(
                          "mt-3 inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-caption transition-colors",
                          starting === pickedChapter.id
                            ? "border-primary/45 bg-primary-soft text-primary"
                            : "border-line text-ink-soft hover:border-primary/45 hover:text-primary",
                        )}
                      >
                        {starting === pickedChapter.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <PlayCircle className="h-3.5 w-3.5" strokeWidth={2} />
                        )}
                        {planByChapter.get(pickedChapter.title) &&
                        !planByChapter.get(pickedChapter.title)?.completed
                          ? "继续这一章"
                          : "刷这一章"}
                        <ArrowRight className="h-3 w-3" strokeWidth={2} />
                      </button>
                    </div>
                  )}
                  <Card className="overflow-hidden">
                    <ChapterMindMap
                      chapters={chapters}
                      title={path?.title}
                      activeChapter={activeChapter}
                      onPickChapter={(index) => setActiveChapter(index)}
                    />
                  </Card>
                </div>
              ) : (
                <ul className="space-y-2">
                  {chapters.map((ch) => {
                    const plan = planByChapter.get(ch.title)
                    const busy = starting === ch.id
                    return (
                      <li key={ch.id || ch.title}>
                        <div className="flex items-start justify-between gap-3 rounded-[4px] border border-line-light bg-paper px-3.5 py-3">
                          <div className="min-w-0">
                            <p className="flex items-center gap-1.5 text-small font-medium text-ink-primary">
                              <MapIcon className="h-3.5 w-3.5 shrink-0 text-ink-tertiary" strokeWidth={2} />
                              <span className="min-w-0 break-words">{ch.title}</span>
                            </p>
                            {(ch.key_points?.length ?? 0) > 0 && (
                              <p className="mt-1 line-clamp-2 text-caption text-ink-tertiary">
                                {ch.key_points.slice(0, 3).join(" · ")}
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            disabled={Boolean(starting) || !ch.id}
                            onClick={() => void openChapter(ch.id as string, ch.title)}
                            className={cn(
                              "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-caption transition-colors",
                              busy
                                ? "border-primary/45 bg-primary-soft text-primary"
                                : "border-line text-ink-soft hover:border-primary/45 hover:text-primary",
                              (starting && !busy) || !ch.id ? "opacity-50" : "",
                            )}
                          >
                            {busy ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <PlayCircle className="h-3.5 w-3.5" strokeWidth={2} />
                            )}
                            {plan && !plan.completed ? "继续" : "刷这一章"}
                            <ArrowRight className="h-3 w-3" strokeWidth={2} />
                          </button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </div>
        }
      />
    </AppShell>
  )
}
