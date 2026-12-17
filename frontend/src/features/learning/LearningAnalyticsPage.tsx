import { useState, useEffect } from "react"
import { Link, useNavigate } from "react-router-dom"
import {
  BarChart3,
  Activity,
  ArrowRight,
  Upload,
  PenLine,
  Loader2,
  Trophy,
} from "lucide-react"
import { SegmentedTabs } from "@/components/ui/segmented-tabs"
import { useCognitiveDiagnosis } from "./cognitive/useCognitiveDiagnosis"
import { CognitiveOverviewSection, DiagnosisNotice, DomainPicker, SyncButton } from "./cognitive/CognitiveOverviewSection"
import { KnowledgeMapView, useWidth } from "./cognitive/KnowledgeMapView"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { EmptyState } from "@/components/ui/empty-state"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ProgressMeter } from "@/components/blocks/ProgressMeter"
import { analyticsApi, achievementsApi } from "@/lib/api"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import { formatAccuracy, splitTagLabels } from "@/lib/utils"
import type { Achievement, LearningStats, TagStatsResult } from "@/types"
import { AchievementCard } from "@/features/achievements/AchievementsPage"
import {
  LEARNING_REPORT_ROUTE,
  formatReportTime,
  reportExcerpt,
  useLearningReport,
} from "@/features/learning/useLearningReport"

function answerStatusBadge(status: string) {
  if (status === "correct") return { label: "正确", variant: "success" as const }
  if (status === "wrong") return { label: "错误", variant: "danger" as const }
  if (status === "unknown") return { label: "不会", variant: "warning" as const }
  return { label: status, variant: "neutral" as const }
}

function sessionStatusLabel(status: string) {
  if (status === "completed") return "已完成"
  if (status === "active") return "进行中"
  return status
}

export function LearningAnalyticsPage() {
  const navigate = useNavigate()
  const d = useCognitiveDiagnosis()
  const mobile = useWidth() < 768
  // 云端拉一次做题记录/计划进度（否则只显示本机视角）
  const [syncTick, setSyncTick] = useState(0)
  usePageSync(["quiz_answers", "chapter_study_plans", "chapter_study_plan_progress"])
  useEffect(() => onPageSynced(() => setSyncTick((n) => n + 1)), [])

  const {
    latest: latestReport,
    reports,
    loading: reportLoading,
    busy: reportBusy,
    error: reportError,
    generate: generateReport,
  } = useLearningReport({ syncTick })

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [stats, setStats] = useState<LearningStats | null>(null)
  const [tagStats, setTagStats] = useState<TagStatsResult | null>(null)
  const [achievements, setAchievements] = useState<Achievement[]>([])

  useEffect(() => {
    let ignore = false
    Promise.all([analyticsApi.getStats(), analyticsApi.getTagStats()])
      .then(([s, tags]) => {
        if (ignore) return
        setStats(s)
        setTagStats(tags)
      })
      .catch((err: unknown) => {
        if (!ignore) setError(err instanceof Error ? err.message : "加载失败")
      })
      .finally(() => {
        if (!ignore) setLoading(false)
      })
    achievementsApi
      .list()
      .then((res) => {
        if (!ignore) {
          setAchievements(Array.isArray(res?.achievements) ? res.achievements : [])
        }
      })
      .catch(() => {
        if (!ignore) setAchievements([])
      })
    return () => {
      ignore = true
    }
  }, [syncTick])

  const docs = stats?.documents
  const questions = stats?.questions
  const byTag = Array.isArray(tagStats?.by_tag) ? tagStats.by_tag : []
  const documentProgress = Array.isArray(stats?.document_progress) ? stats.document_progress : []
  const recentSessions = Array.isArray(stats?.recent_sessions) ? stats.recent_sessions : []
  const recentAnswers = Array.isArray(stats?.recent_answers) ? stats.recent_answers : []
  const hasDocuments = (docs?.total ?? 0) > 0
  const hasQuestions = (questions?.total ?? 0) > 0
  const hasPractice = (questions?.answered ?? 0) > 0

  const accuracyDisplay = formatAccuracy(questions?.accuracy_rate)

  const map = !!(d.map && d.summary && d.domain)
  const controls = d.summary && d.domain && (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2 max-md:flex-1 max-md:flex-nowrap">
      <SegmentedTabs
        className="shrink-0 max-md:[&_button]:min-h-11 max-md:[&_button]:px-2.5"
        tabs={[{ label: "概览", value: "overview" }, { label: "知识地图", value: "map" }]}
        value={map ? "map" : "overview"}
        onChange={tab => d.change({ tab, node: undefined })}
      />
      <DomainPicker d={d} />
    </div>
  )
  if (map) {
    return (
      <AppShell noPadding maxWidth={null} mobileSurface="paper">
        <div className="flex h-full flex-col max-md:pb-24 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-[90ms]">
          <div className="flex flex-wrap items-center justify-between gap-x-4 border-b border-line-light px-4 max-md:gap-x-1 max-md:px-2">
            <h1 className="text-[20px] font-semibold max-md:sr-only">学情</h1>
            {controls}
            <SyncButton d={d} />
          </div>
          {d.mode === "offline" && <DiagnosisNotice d={d} hasPractice={hasPractice} />}
          <KnowledgeMapView key={d.domain} d={d} tags={byTag} />
        </div>
      </AppShell>
    )
  }

  if (loading) {
    return (
      <AppShell maxWidth={960}>
        <PageHeader title="学情" subtitle="看看这段时间的进步，顺手找出最值得补的知识点">
          <Badge variant="neutral" size="md">
            加载中
          </Badge>
        </PageHeader>
        <div className="flex items-center justify-center border-t border-line-light py-16">
          <div className="flex items-center gap-2 text-ink-soft">
            <div className="h-4 w-4 animate-spin rounded-full border-2 border-sea/30 border-t-sea" />
            <span className="text-[13.5px]">正在读取学情数据…</span>
          </div>
        </div>
      </AppShell>
    )
  }

  if (error) {
    return (
      <AppShell maxWidth={960}>
        <PageHeader title="学情" subtitle="看看这段时间的进步，顺手找出最值得补的知识点" />
        <div className="border-t border-line-light py-12 text-center">
          <p className="mb-4 text-body text-danger">{error}</p>
          <Button variant="secondary" onClick={() => window.location.reload()}>
            重试
          </Button>
        </div>
      </AppShell>
    )
  }

  return (
    <AppShell maxWidth={960} mobileSurface="grouped">
      <PageHeader title="学情" subtitle={d.diagnosed ? "看清当前掌握状态与前置断点，随时加练复盘" : "看看这段时间的进步，顺手找出最值得补的知识点"}>
        <div className="flex flex-wrap items-center gap-2">
          {d.summary && <SyncButton d={d} />}
          <Button variant="primary" size="sm" onClick={() => navigate("/practice")}>
            去刷题
          </Button>
          <Button variant="secondary" size="sm" onClick={() => navigate("/library")}>
            去资料
          </Button>
        </div>
      </PageHeader>

      {controls}
      <DiagnosisNotice d={d} hasPractice={hasPractice} />
      <div className="divide-y divide-line-light motion-safe:animate-in motion-safe:fade-in motion-safe:duration-[90ms]">
        {d.diagnosed && (
          <CognitiveOverviewSection d={d} tags={byTag} mobile={mobile} documents={documentProgress} />
        )}
        {/* ─── 学习报告（纯发丝线区，零外层大卡片盒） ─── */}
        <section className="py-6 first:pt-2">
          <SectionHeader title="学习报告" subtitle="AI 综合复盘薄弱点，完整报告单独一页阅读">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void generateReport()}
              disabled={reportBusy}
            >
              {reportBusy ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {reportBusy ? "生成中…" : "生成学习报告"}
            </Button>
          </SectionHeader>

          {reportError ? (
            <Alert variant="destructive" className="mb-3">
              <AlertDescription>{reportError}</AlertDescription>
            </Alert>
          ) : null}

          {reportLoading ? (
            <p className="py-3 text-[13.5px] text-ink-disabled">正在读取报告…</p>
          ) : !latestReport ? (
            <p className="py-2 text-[13.5px] text-ink-disabled">
              暂无报告，点击右上角「生成学习报告」获取薄弱点分析与训练建议。
            </p>
          ) : (
            <Link
              to={LEARNING_REPORT_ROUTE}
              className="group flex flex-col items-start justify-between gap-3 rounded-[10px] py-3 px-3 -mx-3 transition-colors can-hover:hover:bg-hover-soft/70 focus-ring sm:flex-row sm:items-center sm:gap-6"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-[15px] font-semibold text-ink">学习分析报告</p>
                  {reports.length > 1 ? (
                    <Badge variant="neutral" size="sm">
                      {reports.length} 个版本
                    </Badge>
                  ) : null}
                </div>
                <p className="mt-0.5 text-[12px] text-ink-disabled">
                  生成于 {formatReportTime(latestReport.created_at)} · 数值为生成时快照
                </p>
                <p className="mt-1.5 line-clamp-2 text-[13.5px] text-ink-soft">
                  {reportExcerpt(latestReport)}
                </p>
              </div>
              <span className="flex shrink-0 items-center gap-1 text-[13px] font-medium text-sea transition-[gap] duration-[140ms] ease-out-snappy group-hover:gap-1.5">
                查看完整报告
                <ArrowRight className="size-3.5" strokeWidth={2} />
              </span>
            </Link>
          )}
        </section>

        {!hasDocuments && !hasQuestions ? (
          <section className="py-10">
            <EmptyState
              icon={BarChart3}
              title="还没有学习数据"
              description="上传讲义或真题卷并完成作答后，这里会展示题库进度、正确率与薄弱点诊断。"
              primaryAction={{ label: "上传资料", onClick: () => navigate("/knowledge/upload") }}
              secondaryAction={{ label: "去资料", onClick: () => navigate("/library") }}
            />
          </section>
        ) : (
          <>
            {/* ─── 核心指标带（纯发丝线分隔，零阴影卡片） ─── */}
            <section className="py-6">
              <div className="grid grid-cols-2 gap-y-5 sm:grid-cols-4 sm:divide-x sm:divide-line-light">
                <div className="sm:pr-5">
                  <div className="text-[12px] text-ink-disabled">知识库文档</div>
                  <div className="mt-1 font-mono text-[26px] font-semibold tabular-nums text-ink">
                    {docs?.total ?? 0}
                  </div>
                  <div className="mt-0.5 text-[12px] text-ink-soft">
                    学习区 {docs?.study_zone ?? 0} 份 · 已索引 {docs?.indexed ?? 0}
                  </div>
                </div>
                <div className="sm:px-5">
                  <div className="text-[12px] text-ink-disabled">已出题文档</div>
                  <div className="mt-1 font-mono text-[26px] font-semibold tabular-nums text-ink">
                    {docs?.with_questions ?? 0}
                  </div>
                  <div className="mt-0.5 text-[12px] text-ink-soft">
                    {(docs?.processing ?? 0) > 0 ? `${docs?.processing} 份处理中` : "均可直接开刷"}
                  </div>
                </div>
                <div className="sm:px-5">
                  <div className="text-[12px] text-ink-disabled">题库题目</div>
                  <div className="mt-1 font-mono text-[26px] font-semibold tabular-nums text-ink">
                    {questions?.total ?? 0}
                  </div>
                  <div className="mt-0.5 text-[12px] text-ink-soft">
                    {hasPractice ? `已作答 ${questions?.answered ?? 0} 题` : "还没有作答"}
                  </div>
                </div>
                <div className="sm:pl-5">
                  <div className="text-[12px] text-ink-disabled">综合正确率</div>
                  <div className="mt-1 font-mono text-[26px] font-semibold tabular-nums text-sea">
                    {accuracyDisplay}
                  </div>
                  <div className="mt-0.5 text-[12px] text-ink-soft tabular-nums">
                    {hasPractice
                      ? `对 ${questions?.correct ?? 0} · 错 ${questions?.wrong ?? 0} · 不会 ${questions?.unknown ?? 0}`
                      : "完成刷题后显示"}
                  </div>
                </div>
              </div>
            </section>

            {/* ─── 知识点 Tag 诊断（发丝线行，点击直达薄弱专项刷题） ─── */}
            {!d.diagnosed && byTag.length > 0 && (
              <section className="py-6">
                <SectionHeader title="各知识点掌握情况" subtitle="按知识点统计对错次数，点击直接进入薄弱专项练题">
                  <Button variant="ghost" size="sm" onClick={() => navigate("/practice?tab=weak")}>
                    全部薄弱专项
                    <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
                  </Button>
                </SectionHeader>
                <div className="divide-y divide-line-light border-t border-line-light">
                  {byTag.slice(0, 9).map((t) => (
                    <button
                      key={t.tag}
                      type="button"
                      onClick={() => navigate(`/practice?tab=weak&tag=${encodeURIComponent(t.tag)}`)}
                      className="flex w-full items-center justify-between px-3 py-3 text-left transition-colors hover:bg-hover-soft/70"
                    >
                      <div className="min-w-0 pr-4">
                        <div className="flex flex-wrap gap-1.5">
                          {splitTagLabels(t.tag).map((label) => (
                            <span key={label} className="text-[14px] font-medium text-ink">
                              {label}
                            </span>
                          ))}
                        </div>
                        <div className="mt-0.5 text-[12px] text-ink-disabled tabular-nums">
                          对 {t.correct_count} · 错 {t.wrong_count} · 不会 {t.unknown_count}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        {t.accuracy_rate != null && (
                          <span className="font-mono text-[13px] font-medium tabular-nums text-ember">
                            {formatAccuracy(t.accuracy_rate)}
                          </span>
                        )}
                        <span className="text-[12.5px] font-medium text-sea">专项练</span>
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* ─── 按文档刷题进度（纯发丝线列表） ─── */}
            <section id="local-progress" className="py-6">
              <SectionHeader
                title="按文档刷题进度"
                subtitle={hasQuestions ? "每份文档的题库规模与作答完成度" : "暂无题目，请先在资料页出题"}
              >
                {hasQuestions && (
                  <Button variant="ghost" size="sm" onClick={() => navigate("/practice")}>
                    去刷题
                    <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
                  </Button>
                )}
              </SectionHeader>

              {!hasQuestions ? (
                <div className="py-6">
                  <EmptyState
                    icon={PenLine}
                    title="还没有题目"
                    description="在资料页选择文档并出题后，即可开始练习。"
                    primaryAction={{ label: "去资料", onClick: () => navigate("/library") }}
                    size="sm"
                  />
                </div>
              ) : documentProgress.length === 0 ? (
                <p className="py-4 text-[13.5px] text-ink-disabled">题目已生成，尚未关联到具体文档。</p>
              ) : (
                <div className="divide-y divide-line-light border-t border-line-light">
                  {documentProgress.map((doc) => {
                    const progressPct =
                      doc.question_total > 0
                        ? Math.round((doc.answered_count / doc.question_total) * 100)
                        : 0
                    return (
                      <div key={doc.document_id} className="py-4">
                        <div className="mb-2.5 flex items-start justify-between gap-4">
                          <div className="min-w-0">
                            <h3 className="truncate text-[14px] font-medium text-ink">
                              {doc.document_name}
                            </h3>
                            <p className="mt-0.5 text-[12px] text-ink-disabled tabular-nums">
                              {doc.question_total} 题 · 已做 {doc.answered_count} 题
                              {doc.accuracy_rate != null &&
                                ` · 正确率 ${formatAccuracy(doc.accuracy_rate)}`}
                            </p>
                          </div>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => navigate(`/quiz/doc/${doc.document_id}`)}
                          >
                            去练习
                          </Button>
                        </div>
                        <ProgressMeter label="完成进度" value={progressPct} />
                      </div>
                    )
                  })}
                </div>
              )}
            </section>

            {/* ─── 最近练习（双栏发丝线，零阴影卡片） ─── */}
            <section className="py-6">
              <SectionHeader title="最近练习" subtitle="最近的刷题会话与作答记录">
                {!hasPractice && hasDocuments && (
                  <Button variant="ghost" size="sm" onClick={() => navigate("/practice")}>
                    开始刷题
                    <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} />
                  </Button>
                )}
              </SectionHeader>

              {!hasPractice ? (
                <div className="py-6">
                  <EmptyState
                    icon={Activity}
                    title="还没有练习记录"
                    description={
                      hasQuestions
                        ? "前往刷题页选择资料或真题卷，开始你的第一次练习。"
                        : "先上传文档并出题，再开始刷题。"
                    }
                    primaryAction={
                      hasQuestions
                        ? { label: "去刷题", onClick: () => navigate("/practice") }
                        : { label: "上传资料", onClick: () => navigate("/knowledge/upload") }
                    }
                    size="sm"
                  />
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
                  <div>
                    <h3 className="mb-2 text-[13px] font-medium text-ink-disabled">刷题会话</h3>
                    {recentSessions.length === 0 ? (
                      <p className="border-t border-line-light py-4 text-[13.5px] text-ink-disabled">暂无会话记录</p>
                    ) : (
                      <div className="divide-y divide-line-light border-t border-line-light">
                        {recentSessions.map((session) => (
                          <div
                            key={session.id}
                            className="flex items-center justify-between gap-3 py-3"
                          >
                            <div className="min-w-0">
                              <p className="truncate text-[14px] text-ink">
                                {session.document_name || "未关联文档"}
                              </p>
                              <p className="text-[12px] text-ink-disabled tabular-nums">
                                {formatReportTime(session.started_at)} · {session.answered_count}/
                                {session.total_questions} 题
                              </p>
                            </div>
                            <Badge
                              variant={session.status === "completed" ? "success" : "primary"}
                              size="sm"
                            >
                              {sessionStatusLabel(session.status)}
                            </Badge>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <h3 className="mb-2 text-[13px] font-medium text-ink-disabled">最近作答</h3>
                    {recentAnswers.length === 0 ? (
                      <p className="border-t border-line-light py-4 text-[13.5px] text-ink-disabled">暂无作答记录</p>
                    ) : (
                      <div className="divide-y divide-line-light border-t border-line-light">
                        {recentAnswers.map((answer) => {
                          const badge = answerStatusBadge(answer.status)
                          return (
                            <div
                              key={`${answer.question_id}-${answer.answered_at}`}
                              className="flex items-start justify-between gap-3 py-3"
                            >
                              <div className="min-w-0">
                                <p className="line-clamp-2 text-[14px] text-ink">
                                  {answer.stem}
                                </p>
                                <p className="mt-0.5 text-[12px] text-ink-disabled">
                                  {answer.document_name || "未知文档"} ·{" "}
                                  {formatReportTime(answer.answered_at)}
                                </p>
                              </div>
                              <Badge variant={badge.variant} size="sm" className="shrink-0">
                                {badge.label}
                              </Badge>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>

            {hasDocuments && !hasQuestions && (
              <section className="py-6">
                <EmptyState
                  icon={Upload}
                  title="文档已就绪，下一步：出题"
                  description="资料分段完成后，可在资料页按页或整本生成题目。"
                  primaryAction={{ label: "去资料", onClick: () => navigate("/library") }}
                  size="sm"
                />
              </section>
            )}
          </>
        )}

        {achievements.length > 0 && (
          <section className="py-6">
            <SectionHeader
              title="成就"
              subtitle={`已解锁 ${achievements.filter((a) => a.unlocked).length} / ${achievements.length}`}
            >
              <Trophy className="h-4 w-4 text-warning" strokeWidth={2} />
            </SectionHeader>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {achievements.map((a) => (
                <AchievementCard key={a.id} achievement={a} />
              ))}
            </div>
          </section>
        )}
      </div>
    </AppShell>
  )
}
