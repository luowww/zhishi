import { SearchInput } from "@/components/ui/search-input"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { Link, useNavigate, useSearchParams } from "react-router-dom"
import { BookOpen, ChevronRight, FileText, Loader2, Play, RotateCcw, Sparkles } from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { InsetGroup } from "@/components/blocks/InsetGroup"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { examPaperApi } from "@/features/exam-papers/examPaperApi"
import { planStage, planTitle } from "@/features/study/studyPlanDisplay"
import type { StudyPlanListItem } from "@/features/study/types"
import { useKbDocuments } from "@/hooks/useKbDocuments"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { analyticsApi, quizApi, studyPlanApi, trainingApi } from "@/lib/api"
import { getBlankRedoPref, setBlankRedoPref } from "@/lib/blankRedo"
import { cn, formatAccuracy } from "@/lib/utils"
import type { DocumentProgress, KnowledgeDoc, QuizResults, QuizSession, QuizSessionSummary, TagStatsResult } from "@/types"

const PRACTICE_TABS = [
  { id: "start", label: "开始刷题" },
  { id: "errors", label: "错题本" },
  { id: "weak", label: "薄弱专项" },
] as const

const MATERIAL_FILTERS = [
  { id: "all", label: "全部" },
  { id: "book", label: "讲义教材" },
  { id: "paper", label: "真题试卷" },
] as const

const CONTINUE_PREVIEW_COUNT = 3
// 会话摘要接口最多返回 100 场，未提供游标。
const SESSION_HISTORY_LIMIT = 100
const RETEST_SESSION_LIMIT = 8
const RETEST_QUESTION_LIMIT = 10
const NO_WRONG_QUESTIONS = "太棒了，目前没有待复测的错题，先去做一组新题吧"
const PRACTICE_SYNC_TABLES = ["quiz_answers", "chapter_study_plans", "chapter_study_plan_progress"]
const ROW_CLASS = "flex min-h-[54px] w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-hover-soft md:min-h-0 md:rounded-sm md:px-3"
const LINK_ACTION = "hidden shrink-0 items-center gap-1 text-[12.5px] font-medium text-sea md:inline-flex"

type PracticeTab = typeof PRACTICE_TABS[number]["id"]
type MaterialFilter = typeof MATERIAL_FILTERS[number]["id"]

function parseTab(raw: string | null): PracticeTab {
  return raw === "errors" || raw === "weak" ? raw : "start"
}

function sessionUrl(sessionId: string, blank = false) {
  return `/quiz/session?session_id=${encodeURIComponent(sessionId)}${blank ? "&blank=1" : ""}`
}

function isWrongReview(session: QuizSessionSummary) {
  // 旧会话没有保存筛选类型，已有的错题复测入口会写入标题。
  return /错题.*(?:复测|二刷|重做|重练|重刷)| · (?:空白二刷|错题重做)$/.test(session.title ?? "")
}

type ResultItem = { question_id: string; status?: string; is_correct?: boolean | null }
type PracticeResults = Omit<QuizResults, "items"> & { items?: ResultItem[]; question_ids?: string[] }

function wrongQuestionIds(result: PracticeResults): string[] {
  return (result.items ?? [])
    .filter((item) => item.is_correct === false || item.status === "wrong" || item.status === "partial" || item.status === "unknown")
    .map((item) => item.question_id)
    .filter(Boolean)
}

function FilterPills<T extends string>({
  label, items, value, onChange,
}: {
  label: string
  items: ReadonlyArray<{ id: T; label: string }>
  value: T
  onChange: (value: T) => void
}) {
  return (
    <div role="group" aria-label={label} className="ios-scroll flex gap-1.5 overflow-x-auto pb-1">
      {items.map((item) => (
        <Button key={item.id} type="button" size="sm" aria-pressed={item.id === value}
          variant={item.id === value ? "soft" : "ghost"}
          className="min-h-[44px] min-w-[44px] md:min-h-0"
          onClick={() => onChange(item.id)}>
          {item.label}
        </Button>
      ))}
    </div>
  )
}

function PracticeRows({ children }: { children: ReactNode }) {
  return (
    <>
      <InsetGroup className="md:hidden">{children}</InsetGroup>
      <div className="hidden divide-y divide-line-light border-t border-line-light md:block">{children}</div>
    </>
  )
}

function RowLabel({ title, detail, icon, fromAnalytics }: {
  title: string
  detail: string
  icon?: ReactNode
  fromAnalytics?: boolean
}) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      {icon && (
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-sea-subtle text-sea">
          {icon}
        </span>
      )}
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className={cn("truncate text-[15.5px] text-ink md:text-[14px]", fromAnalytics ? "font-semibold" : "font-medium")}>
            {title}
          </span>
          {fromAnalytics && <Badge variant="primary" className="shrink-0">来自学情</Badge>}
        </div>
        <div className="mt-0.5 truncate text-[12px] tabular-nums text-ink-disabled">{detail}</div>
      </div>
    </div>
  )
}

/** 模板 B：刷题大厅，桌面使用发丝线列表，手机使用 InsetGroup。 */
export function PracticeHubPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = parseTab(searchParams.get("tab"))
  const selectedTag = tab === "weak" ? searchParams.get("tag") : null

  const {
    collections, selectedCollectionId, setSelectedCollectionId,
    documents, loadingCollections, loadingDocuments, refreshDocuments,
  } = useKbDocuments({ preferZone: "study" })

  const [blankRedo, setBlankRedo] = useState(() => getBlankRedoPref())
  const [sessions, setSessions] = useState<QuizSessionSummary[]>([])
  const [activeSessions, setActiveSessions] = useState<QuizSessionSummary[] | null>(null)
  const [plans, setPlans] = useState<StudyPlanListItem[]>([])
  const [tagStats, setTagStats] = useState<TagStatsResult | null>(null)
  const [examDocIds, setExamDocIds] = useState<Set<string>>(new Set())
  const [documentProgress, setDocumentProgress] = useState<Map<string, DocumentProgress>>(new Map())
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [startingDocId, setStartingDocId] = useState<string | null>(null)
  const [startingWrong, setStartingWrong] = useState(false)
  const [startingTargeted, setStartingTargeted] = useState(false)
  const [query, setQuery] = useState("")
  const keyword = query.trim().toLocaleLowerCase()
  const [materialFilter, setMaterialFilter] = useState<MaterialFilter>("all")
  const [showAllOngoing, setShowAllOngoing] = useState(false)
  const [showAllHistory, setShowAllHistory] = useState(false)
  const [wrongHistory, setWrongHistory] = useState<{
    source: QuizSessionSummary[]
    questionIdsBySession: Map<string, string[]>
    incomplete: boolean
  } | null>(null)

  usePageSync(PRACTICE_SYNC_TABLES)
  useEffect(() => onPageSynced(({ tables }) => {
    if (tables.some((table) => PRACTICE_SYNC_TABLES.includes(table) || table === "quiz_sessions" || table === "study_plans")) {
      setReloadTick((n) => n + 1)
    }
  }), [])

  const setTab = (next: PracticeTab) => {
    const params = new URLSearchParams(searchParams)
    if (next === "start") params.delete("tab")
    else params.set("tab", next)
    setSearchParams(params, { replace: true })
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    quizApi.listSessionHistory(SESSION_HISTORY_LIMIT)
      .then((res) => {
        if (!cancelled) setSessions(res.sessions ?? [])
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : "刷题记录加载失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    void quizApi.listActiveSessions().catch(() => null)
      .then((res) => {
        if (!cancelled) setActiveSessions(res?.sessions ?? null)
      })

    void Promise.all([
      studyPlanApi.list().catch(() => null),
      analyticsApi.getTagStats().catch(() => null),
      examPaperApi.list().catch(() => []),
      analyticsApi.getStats().catch(() => null),
    ]).then(([planRes, tags, exams, stats]) => {
      if (cancelled) return
      setPlans(planRes?.plans ?? [])
      setTagStats(tags)
      const papers = Array.isArray(exams) ? exams : exams.papers ?? []
      setExamDocIds(new Set(papers.map((paper) => paper.document_id || paper.id)))
      setDocumentProgress(new Map((stats?.document_progress ?? []).map((entry) => [entry.document_id, entry])))
    })
    return () => {
      cancelled = true
    }
  }, [reloadTick])

  useEffect(() => {
    if (tab !== "errors" || loading || wrongHistory?.source === sessions) return
    let cancelled = false
    const classify = async () => {
      // 历史接口按开场时间倒序返回，最多读取最近八个已作答场次。
      const recent = sessions.filter((session) => session.answered_count > 0).slice(0, RETEST_SESSION_LIMIT)
      const results = await Promise.allSettled(recent.map((session) => quizApi.getResults(session.id)))
      const questionIdsBySession = new Map<string, string[]>()
      for (const [index, entry] of results.entries()) {
        if (entry.status !== "fulfilled") continue
        const result: PracticeResults = entry.value
        const ids = wrongQuestionIds(result)
        if (ids.length > 0 || (result.wrong_count ?? 0) > 0 || (result.partial_count ?? 0) > 0 ||
          (result.unknown_count ?? 0) > 0) {
          questionIdsBySession.set(recent[index].id, ids)
        }
      }
      if (!cancelled) {
        setWrongHistory({
          source: sessions,
          questionIdsBySession,
          incomplete: results.some((entry) => entry.status === "rejected"),
        })
      }
    }
    void classify()
    return () => {
      cancelled = true
    }
  }, [tab, loading, sessions, wrongHistory])

  const toggleBlankRedo = (next: boolean) => {
    setBlankRedo(next)
    setBlankRedoPref(next)
    toast.success(next ? "已开启重做时隐藏历史作答" : "已关闭重做时隐藏历史作答")
  }

  const isExamPaper = (doc: KnowledgeDoc) => doc.material_kind === "exam_paper" || examDocIds.has(doc.id)

  const startDocPractice = async (doc: KnowledgeDoc) => {
    if (startingDocId) return
    setStartingDocId(doc.id)
    try {
      const res = await quizApi.createSession({ document_id: doc.id, title: doc.name, count: 10 })
      const sid = res?.session_id ?? res?.id ?? res?.session?.id
      navigate(sid ? sessionUrl(String(sid)) : `/quiz/doc/${encodeURIComponent(doc.id)}`)
    } catch {
      navigate(`/quiz/doc/${encodeURIComponent(doc.id)}`)
    } finally {
      setStartingDocId(null)
    }
  }

  const startWrongRedo = async (original?: QuizSessionSummary) => {
    if (startingWrong) return
    setStartingWrong(true)
    try {
      let questionIds: string[]
      if (original) {
        const result: PracticeResults = await quizApi.getResults(original.id)
        questionIds = wrongQuestionIds(result)
        const hasFlags = result.items?.some((item) => Boolean(item.status) || typeof item.is_correct === "boolean")
        if (!questionIds.length && !hasFlags && result.items?.length !== 0) {
          if (result.question_ids?.length) {
            questionIds = result.question_ids
          } else {
            const session: QuizSession = await quizApi.getSession(original.id)
            questionIds = (session.questions ?? []).map((question) => question.question_id)
          }
        }
      } else {
        questionIds = [...(wrongHistory?.questionIdsBySession.values() ?? [])].flat()
        if (!questionIds.length && (loadError || wrongHistory?.incomplete)) {
          throw new Error("暂时没能读取错题记录，请稍后再试")
        }
      }
      questionIds = [...new Set(questionIds.filter(Boolean))]
      if (!original) questionIds = questionIds.slice(0, RETEST_QUESTION_LIMIT)
      if (questionIds.length === 0) {
        toast.info(NO_WRONG_QUESTIONS)
        return
      }

      const useBlank = Boolean(original) || blankRedo
      const originalTitle = original?.title || "错题练习"
      const res = await quizApi.createSession(original
        ? {
            question_ids: questionIds,
            resume: false,
            title: originalTitle.endsWith(" · 错题重做") ? originalTitle : `${originalTitle} · 错题重做`,
          }
        : { question_ids: questionIds, resume: false, count: questionIds.length, title: "错题重做" })
      const sid = res?.session_id ?? res?.id ?? res?.session?.id
      if (!sid) throw new Error("暂时无法创建错题复测，请稍后再试")
      navigate(sessionUrl(String(sid), useBlank))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "暂时没有可重做的错题记录")
    } finally {
      setStartingWrong(false)
    }
  }

  const startTargetedTraining = async (tag?: string) => {
    if (startingTargeted) return
    setStartingTargeted(true)
    try {
      if (tag !== undefined) {
        const res = await quizApi.createSession({ tags: [tag], count: 10, title: `${tag}专项练习` })
        const sid = res?.session_id ?? res?.id ?? res?.session?.id
        if (!sid) throw new Error("未能创建该知识点的练习会话")
        navigate(sessionUrl(String(sid)))
      } else {
        const res = await trainingApi.startTargeted()
        const sid = res?.session?.id ?? (res as { session_id?: string })?.session_id
        if (!sid) throw new Error("未能创建薄弱专项训练会话")
        navigate(`/training/targeted/session/${encodeURIComponent(sid)}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启动薄弱专项训练失败")
      navigate("/analytics")
    } finally {
      setStartingTargeted(false)
    }
  }

  const ongoingById = new Map((activeSessions ?? []).map((session) => [session.id, session]))
  for (const session of sessions) {
    if (session.status === "active" && !ongoingById.has(session.id)) ongoingById.set(session.id, session)
  }
  const ongoingSessions = [...ongoingById.values()]
    .sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""))
  const activePlans = plans.filter((plan) => {
    const stage = planStage(plan)
    return stage !== "completed" && stage !== "failed"
  })
  const ongoing = [
    ...ongoingSessions.map((session) => ({
      key: `session-${session.id}`,
      title: session.title || "进行中测验",
      detail: `${session.document_name || "综合题库"} · 已答 ${session.answered_count}/${session.total_questions} 题`,
      href: sessionUrl(session.id),
      action: "继续作答",
    })),
    ...activePlans.map((plan) => ({
      key: `plan-${plan.id}`,
      title: planTitle(plan),
      detail: "章节闯关学习计划",
      href: `/study/chapter/${encodeURIComponent(plan.id)}`,
      action: "继续关卡",
    })),
  ]

  const weakTags = useMemo(() => {
    const ranked = (tagStats?.by_tag ?? [])
      .map((item) => {
        const total = item.correct_count + item.wrong_count + item.unknown_count
        return { tag: item.tag, total, accuracy: total ? item.correct_count / total : 1 }
      })
      .filter((item) => item.accuracy < 1)
      .sort((a, b) => a.accuracy - b.accuracy)
    if (keyword) return ranked.filter((item) => item.tag.toLocaleLowerCase().includes(keyword))
    if (!selectedTag) return ranked.slice(0, 10)
    const selected = ranked.find((item) => item.tag === selectedTag) ?? { tag: selectedTag, total: 0, accuracy: 1 }
    return [selected, ...ranked.filter((item) => item.tag !== selectedTag).slice(0, 9)]
  }, [keyword, selectedTag, tagStats])

  const visibleCollections = collections.filter((collection) => collection.zone !== "life")
  const visibleDocuments = documents.filter((doc) =>
    (materialFilter === "all" || isExamPaper(doc) === (materialFilter === "paper")) &&
    doc.name.toLocaleLowerCase().includes(keyword),
  )
  const reviewSessions = tab === "errors"
    ? sessions.filter((session) => isWrongReview(session) || wrongHistory?.questionIdsBySession.has(session.id))
    : []

  const historyLabel = (session: QuizSessionSummary) => (
    <RowLabel title={session.title || "练习会话"}
      detail={`${session.document_name || "综合题库"} · 已答 ${session.answered_count}/${session.total_questions} 题`} />
  )

  const renderHistoryRow = (session: QuizSessionSummary) => (
    <Link key={session.id} to={sessionUrl(session.id)} className={ROW_CLASS}>
      {historyLabel(session)}
      <span className={LINK_ACTION}>查看练习</span>
      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-disabled md:hidden" />
    </Link>
  )

  return (
    <AppShell maxWidth={920} mobileSurface="grouped">
      <div className="space-y-4 py-1 md:space-y-5 md:py-4">
        <h1 className="px-1 text-[30px] font-bold tracking-[-0.025em] text-ink md:px-0 md:text-[26px] md:font-semibold">刷题</h1>
        <div className="flex flex-wrap items-center justify-between gap-2 border-line-light md:border-b md:pb-2">
          <FilterPills label="刷题模式" items={PRACTICE_TABS} value={tab} onChange={setTab} />
          {tab !== "errors" && <SearchInput aria-label="搜索练习" placeholder={tab === "start" ? "搜索书名、试卷…" : "搜索知识点标签…"} value={query} onChange={(event) => setQuery(event.target.value)} />}
        </div>

        {loadError && (
          <div role="alert" className="flex items-center justify-between gap-2 border-b border-line-light text-[13px] text-danger">
            <span>{loadError}</span>
            <Button type="button" variant="ghost" size="sm" className="min-h-[44px] min-w-[44px] md:min-h-0"
              onClick={() => {
                setReloadTick((n) => n + 1)
                void refreshDocuments()
              }}>重试</Button>
          </div>
        )}

        {tab === "start" && (
          <div className="space-y-6 md:space-y-8">
            {ongoing.length > 0 && (
              <section className="space-y-2">
                <div className="flex items-center justify-between px-1 md:px-0">
                  <h2 className="text-[15px] font-semibold text-ink">继续上次练习</h2>
                  <span className="text-[12px] tabular-nums text-ink-disabled">{ongoing.length} 项进行中</span>
                </div>
                <PracticeRows>
                  {(showAllOngoing ? ongoing : ongoing.slice(0, CONTINUE_PREVIEW_COUNT)).map((item) => (
                    <Link key={item.key} to={item.href} className={ROW_CLASS}>
                      <RowLabel title={item.title} detail={item.detail} icon={<BookOpen className="size-4" />} />
                      <span className={LINK_ACTION}>{item.action}</span>
                      <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-disabled md:hidden" />
                    </Link>
                  ))}
                </PracticeRows>
                {ongoing.length > CONTINUE_PREVIEW_COUNT && (
                  <Button type="button" variant="ghost" size="sm" aria-expanded={showAllOngoing}
                    className="min-h-[44px] font-medium text-sea md:min-h-0"
                    onClick={() => setShowAllOngoing(!showAllOngoing)}>
                    {showAllOngoing ? "收起进行中的练习" : "展开全部进行中的练习"}
                  </Button>
                )}
              </section>
            )}

            <section className="space-y-2">
              <div className="flex items-center justify-between px-1 md:px-0">
                <h2 className="text-[15px] font-semibold text-ink">按资料开始刷题</h2>
                {!loadingCollections && !loadingDocuments && (
                  <span className="text-[12px] tabular-nums text-ink-disabled">{visibleDocuments.length} 份</span>
                )}
              </div>
              {visibleCollections.length > 1 && (
                <FilterPills label="资料分区" items={visibleCollections.map((collection) => ({
                  id: collection.id, label: collection.name,
                }))} value={selectedCollectionId} onChange={setSelectedCollectionId} />
              )}
              <FilterPills label="资料类型" items={MATERIAL_FILTERS} value={materialFilter} onChange={setMaterialFilter} />

              {loadingCollections || loadingDocuments ? (
                <Skeleton className="h-14 w-full rounded-lg" />
              ) : visibleDocuments.length === 0 ? (
                <div className="border-t border-line-light px-1 py-5 text-[13.5px] text-ink-soft">
                  {keyword ? "没找到这份资料，换个关键词试试" : documents.length > 0 ? "当前分区没有此类资料" : "当前分区还没有导入讲义或真题试卷"}
                  {documents.length === 0 && (
                    <Button asChild variant="ghost" className="ml-2 min-h-[44px] text-sea md:min-h-0">
                      <Link to="/knowledge/upload">去导入资料</Link>
                    </Button>
                  )}
                </div>
              ) : (
                <PracticeRows>
                  {visibleDocuments.map((doc) => {
                    const paper = isExamPaper(doc)
                    const progress = documentProgress.get(doc.id)
                    const total = doc.questionCount ?? progress?.question_total
                    const questionDetail = total === undefined
                      ? null
                      : progress
                        ? [
                            `已答 ${progress.answered_count}/${total} 题`,
                            progress.wrong_count > 0 ? `错 ${progress.wrong_count}` : null,
                            progress.unknown_count > 0 ? `不会 ${progress.unknown_count}` : null,
                          ].filter(Boolean).join(" · ")
                        : `题库 ${total} 题`
                    const detail = paper
                      ? ["真题试卷", questionDetail].filter(Boolean).join(" · ")
                      : questionDetail ?? "查看本书题集或出题"
                    const label = <RowLabel title={doc.name} detail={detail} icon={<FileText className="size-4" />} />
                    if (paper) {
                      return (
                        <Link key={doc.id} to={`/exam-papers/${encodeURIComponent(doc.id)}`} className={ROW_CLASS}>
                          {label}
                          <span className={LINK_ACTION}>查看试卷</span>
                          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-disabled md:hidden" />
                        </Link>
                      )
                    }
                    return (
                      <div key={doc.id} className="flex items-center md:pr-2">
                        <button type="button" disabled={startingDocId !== null} className={cn(ROW_CLASS, "disabled:opacity-60")}
                          onClick={() => void startDocPractice(doc)}>
                          {label}
                          <span className={LINK_ACTION}>
                            {startingDocId === doc.id ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                            开始刷题
                          </span>
                          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-disabled md:hidden" />
                        </button>
                        <Button asChild variant="ghost" size="sm" className="hidden md:inline-flex">
                          <Link to={`/quiz/doc/${encodeURIComponent(doc.id)}`}>选题<span className="sr-only"> · {doc.name}</span></Link>
                        </Button>
                      </div>
                    )
                  })}
                </PracticeRows>
              )}
            </section>
          </div>
        )}

        {tab === "errors" && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" disabled={startingWrong || loading || wrongHistory?.source !== sessions} onClick={() => void startWrongRedo()}
                className="min-h-[44px] md:min-h-0">
                {startingWrong ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                {blankRedo ? "一键错题重做" : "一键错题复测"}
              </Button>
              <Button type="button" variant={blankRedo ? "soft" : "ghost"} aria-pressed={blankRedo}
                className="min-h-[44px] md:min-h-0" onClick={() => toggleBlankRedo(!blankRedo)}>
                重做时隐藏历史作答
              </Button>
            </div>

            <section className="space-y-2">
              <h2 className="px-1 text-[15px] font-semibold text-ink md:px-0">错题场次与复测记录</h2>
              {loading || wrongHistory?.source !== sessions ? (
                <p role="status" className="px-1 py-3 text-[13px] text-ink-disabled">正在汇总错题记录…</p>
              ) : (
                <>
                  {reviewSessions.length > 0 && (
                    <PracticeRows>
                      {reviewSessions.map((session) => (
                        <div key={session.id} className={cn(ROW_CLASS, "flex-wrap hover:bg-transparent")}>
                          {historyLabel(session)}
                          <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">
                            <Button asChild variant="ghost" size="sm" className="min-h-[44px] md:min-h-0">
                              <Link to={sessionUrl(session.id)}>回看原卷</Link>
                            </Button>
                            <Button type="button" size="sm" disabled={startingWrong}
                              className="min-h-[44px] md:min-h-0" onClick={() => void startWrongRedo(session)}>
                              错题重做
                            </Button>
                          </div>
                        </div>
                      ))}
                    </PracticeRows>
                  )}
                  {wrongHistory.incomplete ? (
                    <p className="px-1 py-3 text-[13px] text-ink-soft">部分场次的结果无法读取，可在全部历史练习中查看。</p>
                  ) : reviewSessions.length === 0 && !loadError && (
                    <p className="px-1 py-3 text-[13px] text-ink-soft">暂无错题场次或复测记录。</p>
                  )}
                </>
              )}
            </section>
            {sessions.length > 0 && (
              <details open={showAllHistory} onToggle={(event) => setShowAllHistory(event.currentTarget.open)}
                className="border-t border-line-light pt-1">
                <summary className="min-h-[44px] cursor-pointer px-1 py-3 text-[13px] font-medium tabular-nums text-sea md:min-h-0">
                  全部历史练习（{sessions.length} 场）
                </summary>
                {showAllHistory && (
                  <PracticeRows>{sessions.map(renderHistoryRow)}</PracticeRows>
                )}
              </details>
            )}
          </div>
        )}

        {tab === "weak" && (
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 px-1 md:px-0">
              <h2 className="text-[15px] font-semibold text-ink">待巩固薄弱考点</h2>
              <Button type="button" variant="soft" disabled={startingTargeted} className="min-h-[44px] md:min-h-0"
                onClick={() => void startTargetedTraining()}>
                {startingTargeted ? <Loader2 className="animate-spin" /> : <Sparkles />}
                开始薄弱专项训练
              </Button>
            </div>
            {weakTags.length > 0 ? (
              <PracticeRows>
                {weakTags.map((item) => (
                  <button key={item.tag} type="button" disabled={startingTargeted}
                    className={cn(ROW_CLASS, "disabled:opacity-60")}
                    onClick={() => void startTargetedTraining(item.tag)}>
                    <RowLabel title={item.tag} fromAnalytics={item.tag === selectedTag} detail={item.total > 0
                      ? `已作答 ${item.total} 题 · 正确率 ${formatAccuracy(item.accuracy)}`
                      : "已选考点"} />
                    <span className={LINK_ACTION}>专项练</span>
                    <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-disabled md:hidden" />
                  </button>
                ))}
              </PracticeRows>
            ) : (
              !loading && <p className="border-t border-line-light px-1 py-5 text-[13px] text-ink-soft">{keyword ? "没有找到这个知识点，换个关键词试试" : "暂无薄弱知识点统计。"}</p>
            )}
          </section>
        )}
      </div>
    </AppShell>
  )
}
