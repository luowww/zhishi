import { useEffect, useMemo, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { BookOpen, ChevronRight, FileText, Loader2, Play, RotateCcw, Sparkles } from "lucide-react"
import { toast } from "sonner"
import { AppShell } from "@/components/layout/AppShell"
import { InsetGroup, InsetRow } from "@/components/blocks/InsetGroup"
import { Switch } from "@/components/ui/switch"
import { Skeleton } from "@/components/ui/skeleton"
import { useKbDocuments } from "@/hooks/useKbDocuments"
import { analyticsApi, quizApi, studyPlanApi, trainingApi } from "@/lib/api"
import { getBlankRedoPref, setBlankRedoPref } from "@/lib/blankRedo"
import { formatAccuracy } from "@/lib/utils"
import { planStage, planTitle } from "@/features/study/studyPlanDisplay"
import type { StudyPlanListItem } from "@/features/study/types"
import type { KnowledgeDoc, QuizSessionSummary, TagStatsResult } from "@/types"

type PracticeTab = "start" | "errors" | "weak"

const PRACTICE_TABS: Array<{ id: PracticeTab; label: string }> = [
  { id: "start", label: "开始刷题" },
  { id: "errors", label: "错题本" },
  { id: "weak", label: "薄弱专项" },
]

function parseTab(raw: string | null): PracticeTab {
  if (raw === "errors" || raw === "weak") return raw
  return "start"
}

/**
 * 新版「刷题」统一做题大厅（02.05.02 · 方案 1 纯 2 字闭环）：
 * - 开始刷题：按讲义/真题卷一键刷新题、续刷进行中场次与章节关卡
 * - 错题本：历史错题会话 + 空白二刷开关 + 一键错题复测
 * - 薄弱专项：按低正确率标签一键发起针对性训练
 *
 * 桌面端严格遵循 L2 无框发丝线铁律（divide-y divide-line-light，零大卡片盒）；
 * 移动端采用 Apple iOS 26 Grouped Inset 列表语法。
 */
export function PracticeHubPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = parseTab(searchParams.get("tab"))

  const { documents, loadingCollections, refreshDocuments } = useKbDocuments({
    preferZone: "study",
  })

  const [blankRedo, setBlankRedo] = useState(() => getBlankRedoPref())
  const [sessions, setSessions] = useState<QuizSessionSummary[]>([])
  const [plans, setPlans] = useState<StudyPlanListItem[]>([])
  const [tagStats, setTagStats] = useState<TagStatsResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [startingDocId, setStartingDocId] = useState<string | null>(null)
  const [startingWrong, setStartingWrong] = useState(false)
  const [startingTargeted, setStartingTargeted] = useState(false)

  const setTab = (next: PracticeTab) => {
    const params = new URLSearchParams(searchParams)
    if (next === "start") params.delete("tab")
    else params.set("tab", next)
    setSearchParams(params, { replace: true })
  }

  const sessionUrl = (sessionId: string, useBlank = blankRedo) =>
    `/quiz/session?session_id=${encodeURIComponent(sessionId)}${useBlank ? "&blank=1" : ""}`

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    void refreshDocuments().catch(() => null)
    Promise.all([
      quizApi.listSessionHistory(40),
      studyPlanApi.list().catch(() => ({ plans: [] as StudyPlanListItem[] })),
      analyticsApi.getTagStats().catch(() => null),
    ])
      .then(([hist, planRes, tags]) => {
        if (cancelled) return
        setSessions(hist.sessions || [])
        setPlans(planRes.plans || [])
        setTagStats(tags)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setLoadError(err instanceof Error ? err.message : "刷题记录加载失败")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [reloadTick, refreshDocuments])

  const toggleBlankRedo = (next: boolean) => {
    setBlankRedo(next)
    setBlankRedoPref(next)
    toast.success(
      next
        ? "已开启空白二刷：复测时默认隐藏历史耗时与辅导提示"
        : "已关闭空白二刷：复测时正常展示历史辅导",
    )
  }

  const startDocPractice = async (doc: KnowledgeDoc) => {
    if (doc.material_kind === "exam_paper") {
      navigate(`/exam-papers/${encodeURIComponent(doc.id)}`)
      return
    }
    if (startingDocId) return
    setStartingDocId(doc.id)
    try {
      const res = await quizApi.createSession({
        document_id: doc.id,
        title: doc.name,
        count: 10,
      })
      const sid = res?.session_id || res?.id || res?.session?.id
      if (sid) {
        navigate(sessionUrl(String(sid), false))
      } else {
        navigate(`/quiz/doc/${encodeURIComponent(doc.id)}`)
      }
    } catch {
      navigate(`/quiz/doc/${encodeURIComponent(doc.id)}`)
    } finally {
      setStartingDocId(null)
    }
  }

  const startWrongRedo = async () => {
    if (startingWrong) return
    setStartingWrong(true)
    try {
      const res = await quizApi.createSession({
        filter: "wrong",
        title: blankRedo ? "错题空白二刷" : "错题复测",
        count: 10,
      })
      const sid = res?.session_id || res?.id || res?.session?.id
      if (sid) {
        navigate(sessionUrl(String(sid), blankRedo))
      } else {
        toast.info("目前没有待重做的历史错题，先选一份资料刷一组新题吧")
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "暂时没有可重做的错题记录")
    } finally {
      setStartingWrong(false)
    }
  }

  const startTargetedTraining = async () => {
    if (startingTargeted) return
    setStartingTargeted(true)
    try {
      const res = await trainingApi.startTargeted()
      const sid = (res as { session_id?: string })?.session_id
      navigate(sid ? `/training/targeted/${encodeURIComponent(sid)}` : "/training/targeted")
    } catch {
      navigate("/training/targeted")
    } finally {
      setStartingTargeted(false)
    }
  }

  const activePlans = useMemo(
    () =>
      plans.filter((p) => {
        const st = planStage(p)
        return st !== "completed" && st !== "failed"
      }),
    [plans],
  )

  const ongoingSessions = useMemo(
    () => sessions.filter((s) => s.status !== "completed"),
    [sessions],
  )

  const weakTags = useMemo(() => {
    const items = tagStats?.by_tag || []
    return items
      .map((t) => {
        const total = t.correct_count + t.wrong_count + t.unknown_count
        const acc = total > 0 ? t.correct_count / total : 1
        return { tag: t.tag, total, wrong: t.wrong_count, accuracy: acc }
      })
      .filter((t) => t.total > 0)
      .sort((a, b) => a.accuracy - b.accuracy)
      .slice(0, 10)
  }, [tagStats])

  return (
    <AppShell maxWidth={920} mobileSurface="grouped">
      {/* ================= 移动端原生 iOS 26 视图 (<md) ================= */}
      <div className="space-y-4 md:hidden">
        <div className="flex items-end justify-between px-1 pt-1">
          <div>
            <div className="text-[12.5px] font-medium text-ink-disabled">新题、真题与错题复测</div>
            <h1 className="mt-0.5 text-[30px] font-bold leading-[1.15] tracking-[-0.028em] text-ink">
              刷题
            </h1>
          </div>
          {tab === "errors" && (
            <button
              type="button"
              onClick={() => toggleBlankRedo(!blankRedo)}
              className={
                blankRedo
                  ? "flex h-[34px] items-center gap-1.5 rounded-full border border-sea/25 bg-sea-subtle px-3 text-[12px] font-medium text-sea"
                  : "flex h-[34px] items-center gap-1.5 rounded-full border border-line-light bg-ios-card px-3 text-[12px] font-medium text-ink-soft"
              }
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: blankRedo ? "var(--action-bg)" : "var(--ink-disabled)" }}
              />
              空白二刷
            </button>
          )}
        </div>

        {/* 移动端分段 Tab */}
        <div className="ios-scroll flex items-center gap-1.5 overflow-x-auto pb-1">
          {PRACTICE_TABS.map((item) => {
            const on = tab === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={
                  on
                    ? "shrink-0 rounded-full bg-action px-3.5 py-1.5 text-[13px] font-medium text-action-foreground"
                    : "shrink-0 rounded-full border border-line-light bg-ios-card px-3.5 py-1.5 text-[13px] font-medium text-ink-soft"
                }
              >
                {item.label}
              </button>
            )
          })}
        </div>

        {tab === "start" && (
          <div className="space-y-4">
            {activePlans.length > 0 && (
              <InsetGroup title="继续章节关卡" rightHint={`${activePlans.length} 个`}>
                {activePlans.slice(0, 3).map((plan) => (
                  <InsetRow
                    key={plan.id}
                    title={planTitle(plan)}
                    subtitle="继续上次进度"
                    leading={
                      <span className="flex h-9 w-9 items-center justify-center rounded-[11px] bg-sea-subtle text-sea">
                        <BookOpen className="h-[17px] w-[17px]" strokeWidth={1.75} />
                      </span>
                    }
                    onClick={() => navigate(`/study/chapter/${encodeURIComponent(plan.id)}`)}
                  />
                ))}
              </InsetGroup>
            )}

            {loadingCollections ? (
              <div className="space-y-2.5">
                <Skeleton className="h-16 w-full rounded-[20px]" />
                <Skeleton className="h-16 w-full rounded-[20px]" />
              </div>
            ) : documents.length === 0 ? (
              <div className="rounded-[20px] border border-line-light bg-ios-card p-6 text-center">
                <div className="text-[14.5px] font-medium text-ink">还没有可刷的资料</div>
                <p className="mt-1 text-[12.5px] text-ink-disabled">
                  先去「资料」导入讲义或真题卷，即可直接按书刷题。
                </p>
              </div>
            ) : (
              <InsetGroup title="按资料开始刷题" rightHint={`${documents.length} 份`}>
                {documents.map((doc) => (
                  <InsetRow
                    key={doc.id}
                    title={doc.name}
                    subtitle={
                      doc.material_kind === "exam_paper"
                        ? "真题试卷 · 整卷或逐题练习"
                        : doc.questionCount
                          ? `已有 ${doc.questionCount} 道题 · 点击立即开刷`
                          : "点击查看本书题集与出题"
                    }
                    leading={
                      <span className="flex h-9 w-9 items-center justify-center rounded-[11px] bg-surface-subtle text-sea">
                        <FileText className="h-[17px] w-[17px]" strokeWidth={1.7} />
                      </span>
                    }
                    onClick={() => void startDocPractice(doc)}
                  />
                ))}
              </InsetGroup>
            )}
          </div>
        )}

        {tab === "errors" && (
          <div className="space-y-3">
            <button
              type="button"
              disabled={startingWrong}
              onClick={() => void startWrongRedo()}
              className="flex h-[44px] w-full items-center justify-center gap-1.5 rounded-[14px] bg-action text-[14px] font-medium text-action-foreground active:scale-[0.98] disabled:opacity-50"
            >
              {startingWrong ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
              {blankRedo ? "一键空白二刷错题" : "一键错题复测"}
            </button>

            {loading ? (
              <Skeleton className="h-24 w-full rounded-[20px]" />
            ) : sessions.length === 0 ? (
              <div className="rounded-[20px] border border-line-light bg-ios-card p-6 text-center text-[13px] text-ink-disabled">
                还没有历史刷题或错题记录。
              </div>
            ) : (
              <InsetGroup title="历史错题与复测记录" rightHint={`${sessions.length} 场`}>
                {sessions.map((s) => (
                  <InsetRow
                    key={s.id}
                    title={s.title || "练习会话"}
                    subtitle={`${s.document_name || "综合题库"} · ${s.answered_count ?? 0}/${s.total_questions ?? 0} 题`}
                    onClick={() => navigate(sessionUrl(s.id, blankRedo))}
                  />
                ))}
              </InsetGroup>
            )}
          </div>
        )}

        {tab === "weak" && (
          <div className="space-y-3">
            <button
              type="button"
              disabled={startingTargeted}
              onClick={() => void startTargetedTraining()}
              className="flex h-[44px] w-full items-center justify-center gap-1.5 rounded-[14px] bg-action text-[14px] font-medium text-action-foreground active:scale-[0.98] disabled:opacity-50"
            >
              {startingTargeted ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              开始薄弱专项训练
            </button>

            {weakTags.length === 0 ? (
              <div className="rounded-[20px] border border-line-light bg-ios-card p-6 text-center text-[13px] text-ink-disabled">
                完成几道题后，这里会自动标出正确率偏低的薄弱考点。
              </div>
            ) : (
              <InsetGroup title="待巩固薄弱考点" rightHint={`${weakTags.length} 项`}>
                {weakTags.map((t) => (
                  <InsetRow
                    key={t.tag}
                    title={t.tag}
                    subtitle={`已作答 ${t.total} 题 · 正确率 ${formatAccuracy(t.accuracy)}`}
                    onClick={() => void startTargetedTraining()}
                  />
                ))}
              </InsetGroup>
            )}
          </div>
        )}
      </div>

      {/* ================= 桌面端 L2 纯白发丝线视图 (md+) ================= */}
      <div className="hidden py-4 md:block">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-[26px] font-semibold tracking-[-0.02em] text-ink">刷题</h1>
            <p className="mt-1 text-[13px] text-ink-disabled">
              按资料与真题刷新题，或在错题本与薄弱专项中复测验证真实掌握度。
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            {tab === "errors" && (
              <label className="flex h-[34px] cursor-pointer items-center gap-2 rounded-full border border-line-light bg-surface-subtle px-3.5 text-[12.5px] text-ink-soft">
                <span>空白二刷</span>
                <Switch checked={blankRedo} onCheckedChange={toggleBlankRedo} aria-label="空白二刷" />
              </label>
            )}
            <button
              type="button"
              disabled={startingWrong}
              onClick={() => void startWrongRedo()}
              className="flex h-[34px] items-center gap-1.5 rounded-full bg-action px-4 text-[12.5px] font-medium text-action-foreground transition-transform active:scale-[0.97] disabled:opacity-50"
            >
              {startingWrong ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
              {blankRedo ? "错题空白二刷" : "开始错题复测"}
            </button>
          </div>
        </div>

        {/* 顶部轻分段 Tab（Codex 风格） */}
        <div className="mt-5 flex items-center gap-1 border-b border-line-light pb-3 text-[13px]">
          {PRACTICE_TABS.map((item) => {
            const on = tab === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={
                  on
                    ? "rounded-full bg-hover-soft px-3.5 py-1 font-medium text-ink"
                    : "rounded-full px-3.5 py-1 text-ink-soft transition-colors hover:text-ink"
                }
              >
                {item.label}
              </button>
            )
          })}
        </div>

        {loadError && (
          <div className="mt-4 flex items-center justify-between border-b border-danger/25 py-2.5 text-[13px] text-danger">
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => setReloadTick((n) => n + 1)}
              className="rounded-full border border-line-light px-3 py-1 text-[12px] font-medium text-ink hover:bg-hover-soft"
            >
              重试
            </button>
          </div>
        )}

        {/* Tab 1: 开始刷题（刷新题 / 续刷 / 章节关卡） */}
        {tab === "start" && (
          <div className="mt-5 space-y-8">
            {(ongoingSessions.length > 0 || activePlans.length > 0) && (
              <section>
                <div className="mb-2 flex items-center justify-between text-[12px] text-ink-disabled">
                  <span>继续上次练习</span>
                  <span className="tabular-nums">
                    {ongoingSessions.length + activePlans.length} 项进行中
                  </span>
                </div>
                <div className="divide-y divide-line-light border-t border-line-light">
                  {ongoingSessions.slice(0, 3).map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => navigate(sessionUrl(s.id, false))}
                      className="group flex w-full items-center justify-between px-3 py-3 text-left transition-colors hover:bg-hover-soft/70"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[14px] font-medium text-ink">
                          {s.title || "进行中测验"}
                        </div>
                        <div className="mt-0.5 truncate text-[12px] text-ink-disabled">
                          {s.document_name || "综合题库"} · 已答 {s.answered_count ?? 0}/{s.total_questions ?? 0} 题
                        </div>
                      </div>
                      <span className="ml-4 flex shrink-0 items-center gap-1 text-[12.5px] font-medium text-sea">
                        <Play className="h-3.5 w-3.5" />
                        继续作答
                      </span>
                    </button>
                  ))}
                  {activePlans.slice(0, 3).map((plan) => (
                    <button
                      key={plan.id}
                      type="button"
                      onClick={() => navigate(`/study/chapter/${encodeURIComponent(plan.id)}`)}
                      className="group flex w-full items-center justify-between px-3 py-3 text-left transition-colors hover:bg-hover-soft/70"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[14px] font-medium text-ink">{planTitle(plan)}</div>
                        <div className="mt-0.5 truncate text-[12px] text-ink-disabled">
                          章节闯关学习计划
                        </div>
                      </div>
                      <span className="ml-4 flex shrink-0 items-center gap-1 text-[12.5px] font-medium text-sea">
                        继续关卡
                        <ChevronRight className="h-3.5 w-3.5" />
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            <section>
              <div className="mb-2 flex items-center justify-between text-[12px] text-ink-disabled">
                <span>选择资料或真题卷刷新题</span>
                <span className="tabular-nums">{documents.length} 份</span>
              </div>
              {loadingCollections ? (
                <div className="space-y-2.5 border-t border-line-light pt-3">
                  <Skeleton className="h-14 w-full rounded-lg" />
                  <Skeleton className="h-14 w-full rounded-lg" />
                </div>
              ) : documents.length === 0 ? (
                <div className="border-t border-line-light py-12 text-center">
                  <div className="text-[14.5px] font-medium text-ink">还没有导入讲义或真题卷</div>
                  <p className="mt-1 text-[13px] text-ink-disabled">
                    导入资料后即可直接在这里按讲义、章节或真题卷发起练习。
                  </p>
                  <button
                    type="button"
                    onClick={() => navigate("/knowledge/upload")}
                    className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-full bg-action px-4 text-[13px] font-medium text-action-foreground"
                  >
                    去导入资料
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-line-light border-t border-line-light">
                  {documents.map((doc) => {
                    const busy = startingDocId === doc.id
                    return (
                      <div
                        key={doc.id}
                        className="group flex items-center justify-between px-3 py-3 transition-colors hover:bg-hover-soft/70"
                      >
                        <button
                          type="button"
                          onClick={() => void startDocPractice(doc)}
                          className="flex min-w-0 flex-1 items-center gap-3.5 text-left"
                        >
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line-light bg-surface-subtle text-sea">
                            <FileText className="h-[16px] w-[16px]" strokeWidth={1.65} />
                          </span>
                          <div className="min-w-0">
                            <div className="truncate text-[14px] font-medium text-ink">{doc.name}</div>
                            <div className="mt-0.5 truncate text-[12px] text-ink-disabled">
                              {doc.material_kind === "exam_paper"
                                ? "真题试卷"
                                : doc.questionCount
                                  ? `题库 ${doc.questionCount} 题`
                                  : "查看本书题目与出题"}
                            </div>
                          </div>
                        </button>
                        <div className="ml-4 flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            onClick={() => navigate(`/quiz/doc/${encodeURIComponent(doc.id)}`)}
                            className="rounded-lg border border-line-light bg-surface px-2.5 py-1 text-[12px] text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
                          >
                            选题
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void startDocPractice(doc)}
                            className="inline-flex items-center gap-1 rounded-lg bg-sea-subtle px-3 py-1 text-[12px] font-medium text-sea transition-colors hover:bg-sea/15 disabled:opacity-50"
                          >
                            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3 w-3" />}
                            开始刷题
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* Tab 2: 错题本（含空白二刷） */}
        {tab === "errors" && (
          <div className="mt-5">
            <div className="mb-2 flex items-center justify-between text-[12px] text-ink-disabled">
              <span>历史练习与错题场次</span>
              <span>{blankRedo ? "空白二刷已开启：答题前隐藏历史提示" : "普通模式"}</span>
            </div>
            {loading ? (
              <div className="space-y-2.5 border-t border-line-light pt-3">
                <Skeleton className="h-14 w-full rounded-lg" />
                <Skeleton className="h-14 w-full rounded-lg" />
              </div>
            ) : sessions.length === 0 ? (
              <div className="border-t border-line-light py-12 text-center">
                <div className="text-[14.5px] font-medium text-ink">还没有错题与复测记录</div>
                <p className="mt-1 text-[13px] text-ink-disabled">
                  切到「开始刷题」完成一组练习后，错题会自动汇集到这里。
                </p>
              </div>
            ) : (
              <div className="divide-y divide-line-light border-t border-line-light">
                {sessions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => navigate(sessionUrl(s.id, blankRedo))}
                    className="group flex w-full items-center justify-between px-3 py-3 text-left transition-colors hover:bg-hover-soft/70"
                  >
                    <div className="min-w-0 flex-1 pr-4">
                      <div className="truncate text-[14px] font-medium text-ink">
                        {s.title || "练习会话"}
                      </div>
                      <div className="mt-0.5 truncate text-[12px] text-ink-disabled">
                        {s.document_name || "综合题库"} · {s.status === "completed" ? "已完成" : "进行中"}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-4 text-[12.5px]">
                      <span className="font-mono tabular-nums text-ink-soft">
                        {s.answered_count ?? 0}/{s.total_questions ?? 0} 题
                      </span>
                      <span className="flex items-center gap-1 font-medium text-sea">
                        <Play className="h-3.5 w-3.5" />
                        {blankRedo ? "空白二刷" : "进入复测"}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Tab 3: 薄弱专项 */}
        {tab === "weak" && (
          <div className="mt-5">
            <div className="mb-2 flex items-center justify-between text-[12px] text-ink-disabled">
              <span>按知识点正确率排序的薄弱项</span>
              <button
                type="button"
                disabled={startingTargeted}
                onClick={() => void startTargetedTraining()}
                className="inline-flex items-center gap-1 font-medium text-sea hover:underline disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                开启跨书定向专项训练
              </button>
            </div>
            {loading ? (
              <div className="space-y-2.5 border-t border-line-light pt-3">
                <Skeleton className="h-12 w-full rounded-lg" />
                <Skeleton className="h-12 w-full rounded-lg" />
              </div>
            ) : weakTags.length === 0 ? (
              <div className="border-t border-line-light py-12 text-center">
                <div className="text-[14.5px] font-medium text-ink">暂无薄弱知识点统计</div>
                <p className="mt-1 text-[13px] text-ink-disabled">
                  作答累积后会自动按正确率从低到高排序，支持一键发起专项训练。
                </p>
              </div>
            ) : (
              <div className="divide-y divide-line-light border-t border-line-light">
                {weakTags.map((t) => (
                  <button
                    key={t.tag}
                    type="button"
                    onClick={() => void startTargetedTraining()}
                    className="group flex w-full items-center justify-between px-3 py-3 text-left transition-colors hover:bg-hover-soft/70"
                  >
                    <div className="min-w-0 pr-4">
                      <div className="truncate text-[14px] font-medium text-ink">{t.tag}</div>
                      <div className="mt-0.5 text-[12px] text-ink-disabled tabular-nums">
                        累计作答 {t.total} 题 · 错误 {t.wrong} 题
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-4">
                      <span className="font-mono text-[13px] font-medium tabular-nums text-ember">
                        {formatAccuracy(t.accuracy)}
                      </span>
                      <span className="flex items-center gap-1 text-[12.5px] font-medium text-sea">
                        专项练
                        <ChevronRight className="h-3.5 w-3.5" />
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </AppShell>
  )
}
