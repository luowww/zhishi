import { useState, useEffect } from "react"
import { Link, useNavigate } from "react-router-dom"
import {
  BarChart3,
  FileText,
  CheckCircle2,
  XCircle,
  HelpCircle,
  Library,
  Brain,
  Activity,
  ArrowRight,
  Upload,
  PenLine,
  Loader2,
  Trophy,
  Network,
} from "lucide-react"
import { AppShell } from "@/components/layout/AppShell"
import { PageHeader } from "@/components/blocks/PageHeader"
import { SectionHeader } from "@/components/blocks/SectionHeader"
import { StatCard } from "@/components/ui/stat-card"
import { EmptyState } from "@/components/ui/empty-state"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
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

  if (loading) {
    return (
      <AppShell maxWidth={1180}>
        <PageHeader title="进度" subtitle="刷题表现和薄弱点都在这里">
          <Badge variant="primary" size="md">
            加载中
          </Badge>
        </PageHeader>
        <div className="flex items-center justify-center rounded-2xl border border-line-soft bg-surface p-12 shadow-md">
          <div className="flex items-center gap-2 text-ink-tertiary">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary/30 border-t-primary" />
            <span className="text-body">正在读取进度...</span>
          </div>
        </div>
      </AppShell>
    )
  }

  if (error) {
    return (
      <AppShell maxWidth={1180}>
        <PageHeader title="进度" subtitle="薄弱点都在这里" />
        <Card className="rounded-2xl p-8 text-center shadow-md">
          <p className="mb-4 text-body text-danger">{error}</p>
          <Button
            variant="secondary"
            className="self-center"
            onClick={() => window.location.reload()}
          >
            重试
          </Button>
        </Card>
      </AppShell>
    )
  }

  return (
    <AppShell maxWidth={1040} mobileSurface="grouped">
      <PageHeader title="学情与图谱" subtitle="薄弱点、复测表现与个人知识图谱">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="md" onClick={() => navigate("/study/graph")}>
            <Network className="h-4 w-4 text-sea" />
            全屏知识图谱
          </Button>
          <Button variant="secondary" size="md" onClick={() => navigate("/library")}>
            去资料
          </Button>
        </div>
      </PageHeader>

      <section className="mb-6">
        <SectionHeader title="学习报告" subtitle="AI 分析薄弱点，完整报告单独一页阅读">
          <Button
            variant="primary"
            size="sm"
            onClick={() => void generateReport()}
            disabled={reportBusy}
          >
            {reportBusy ? <Loader2 className="size-4 animate-spin" /> : null}
            {reportBusy ? "生成中…" : "生成学习报告"}
          </Button>
        </SectionHeader>

        {reportError ? (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>{reportError}</AlertDescription>
          </Alert>
        ) : null}

        {reportLoading ? (
          <Card className="rounded-xl px-6 py-5">
            <p className="text-body text-ink-tertiary">正在读取报告…</p>
          </Card>
        ) : !latestReport ? (
          <Card className="rounded-xl px-6 py-5">
            <p className="text-body text-ink-tertiary">
              暂无报告，点击「生成学习报告」获取薄弱点分析与训练建议。
            </p>
          </Card>
        ) : (
          <Card className="overflow-hidden rounded-xl">
            <Link
              to={LEARNING_REPORT_ROUTE}
              className="group flex flex-col items-start justify-between gap-3 px-6 py-5 transition-fine can-hover:hover:bg-surface-hover focus-ring sm:flex-row sm:items-center sm:gap-6"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-card-title font-semibold text-ink-primary">学习分析报告</p>
                  {reports.length > 1 ? (
                    <Badge variant="neutral" size="sm">
                      {reports.length} 个版本
                    </Badge>
                  ) : null}
                </div>
                <p className="mt-1 text-small text-ink-tertiary">
                  生成于 {formatReportTime(latestReport.created_at)} · 数值为生成时快照
                </p>
                <p className="mt-2 line-clamp-2 text-body text-ink-secondary">
                  {reportExcerpt(latestReport)}
                </p>
              </div>
              <span className="flex shrink-0 items-center gap-1 text-small font-medium text-primary transition-fine group-hover:gap-2">
                查看完整报告
                <ArrowRight className="size-4" strokeWidth={2} />
              </span>
            </Link>
          </Card>
        )}
      </section>

      {!hasDocuments && !hasQuestions ? (
        <Card className="rounded-2xl shadow-md">
          <EmptyState
            icon={BarChart3}
            title="还没有学习数据"
            description="上传学习区文档并完成出题后，这里会展示文档处理进度、题库规模与刷题表现。"
            primaryAction={{ label: "上传资料", onClick: () => navigate("/knowledge/upload") }}
            secondaryAction={{ label: "去资料", onClick: () => navigate("/quiz") }}
          />
        </Card>
      ) : (
        <>
          <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
            <StatCard
              icon={Library}
              label="知识库文档"
              value={docs?.total ?? 0}
              hint={`学习区 ${docs?.study_zone ?? 0} 份 · 已索引 ${docs?.indexed ?? 0}`}
              tone="primary"
              className="rounded-2xl shadow-md"
            />
            <StatCard
              icon={FileText}
              label="已出题文档"
              value={docs?.with_questions ?? 0}
              hint={(docs?.processing ?? 0) > 0 ? `${docs?.processing} 份处理中` : undefined}
              tone="info"
              className="rounded-2xl shadow-md"
            />
            <StatCard
              icon={Brain}
              label="题库题目"
              value={questions?.total ?? 0}
              hint={hasPractice ? `已作答 ${questions?.answered ?? 0} 题` : "还没有作答"}
              tone="neutral"
              className="rounded-2xl shadow-md"
            />
            <StatCard
              icon={CheckCircle2}
              label="正确率"
              value={accuracyDisplay}
              hint={
                hasPractice
                  ? `正确 ${questions?.correct ?? 0} · 错误 ${questions?.wrong ?? 0}`
                  : "完成刷题后显示"
              }
              tone="success"
              className="rounded-2xl shadow-md"
            />
          </div>

          {byTag.length > 0 && (
            <section className="mb-6">
              <SectionHeader title="知识点 Tag 统计" subtitle="按 tag 聚合对错次数" />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {byTag.slice(0, 9).map((t) => (
                  <Card key={t.tag} className="rounded-2xl p-4 shadow-md">
                    <div className="mb-1 flex flex-wrap gap-1">
                      {splitTagLabels(t.tag).map((label) => (
                        <span key={label} className="text-body font-medium text-ink-primary">
                          {label}
                        </span>
                      ))}
                    </div>
                    <div className="text-small text-ink-tertiary">
                      对 {t.correct_count} · 错 {t.wrong_count} · 不会 {t.unknown_count}
                      {t.accuracy_rate != null && ` · 正确率 ${formatAccuracy(t.accuracy_rate)}`}
                    </div>
                  </Card>
                ))}
              </div>
            </section>
          )}

          {hasPractice && (
            <div className="mb-6 grid grid-cols-3 gap-4">
              <StatCard
                icon={CheckCircle2}
                label="答对"
                value={questions?.correct ?? 0}
                tone="success"
                className="rounded-2xl shadow-md"
              />
              <StatCard
                icon={XCircle}
                label="答错"
                value={questions?.wrong ?? 0}
                tone="warning"
                className="rounded-2xl shadow-md"
              />
              <StatCard
                icon={HelpCircle}
                label="标记不会"
                value={questions?.unknown ?? 0}
                tone="neutral"
                className="rounded-2xl shadow-md"
              />
            </div>
          )}

          <section className="mb-6">
            <SectionHeader
              title="按文档刷题进度"
              subtitle={hasQuestions ? "每份文档的题库规模与作答情况" : "暂无题目，请先在出题页生成题目"}
            >
              {hasQuestions && (
                <Button variant="ghost" size="sm" onClick={() => navigate("/quiz")}>
                  去资料
                  <ArrowRight className="h-4 w-4" strokeWidth={2} />
                </Button>
              )}
            </SectionHeader>

            {!hasQuestions ? (
              <Card className="rounded-2xl shadow-md">
                <EmptyState
                  icon={PenLine}
                  title="还没有题目"
                  description="在出题页选择文档与页码，AI 生成题目后即可开始练习。"
                  primaryAction={{ label: "去资料", onClick: () => navigate("/quiz") }}
                  size="sm"
                />
              </Card>
            ) : documentProgress.length === 0 ? (
              <Card className="rounded-2xl p-6 text-center text-body text-ink-tertiary shadow-md">
                题目已生成，但尚未关联到具体文档
              </Card>
            ) : (
              <div className="space-y-3">
                {documentProgress.map((doc) => {
                  const progressPct =
                    doc.question_total > 0
                      ? Math.round((doc.answered_count / doc.question_total) * 100)
                      : 0
                  return (
                    <Card key={doc.document_id} className="rounded-2xl p-5 shadow-md">
                      <div className="mb-4 flex items-start justify-between gap-4">
                        <div className="min-w-0">
                          <h3 className="truncate text-body font-medium text-ink-primary">
                            {doc.document_name}
                          </h3>
                          <p className="mt-0.5 text-small text-ink-tertiary">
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
                    </Card>
                  )
                })}
              </div>
            )}
          </section>

          <section className="mb-4">
            <SectionHeader title="最近练习" subtitle="最近的刷题会话与作答记录">
              {!hasPractice && hasDocuments && (
                <Button variant="ghost" size="sm" onClick={() => navigate("/quiz")}>
                  开始刷题
                  <ArrowRight className="h-4 w-4" strokeWidth={2} />
                </Button>
              )}
            </SectionHeader>

            {!hasPractice ? (
              <Card className="rounded-2xl shadow-md">
                <EmptyState
                  icon={Activity}
                  title="还没有练习记录"
                  description={
                    hasQuestions
                      ? "前往题库页选择文档，开始你的第一次练习。"
                      : "先上传文档并出题，再开始刷题。"
                  }
                  primaryAction={
                    hasQuestions
                      ? { label: "去刷题", onClick: () => navigate("/quiz") }
                      : { label: "上传资料", onClick: () => navigate("/knowledge/upload") }
                  }
                  secondaryAction={
                    !hasQuestions
                      ? { label: "去资料", onClick: () => navigate("/quiz") }
                      : undefined
                  }
                  size="sm"
                />
              </Card>
            ) : (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <Card className="rounded-2xl p-5 shadow-md">
                  <h3 className="mb-4 text-card-title font-semibold text-ink-primary">刷题会话</h3>
                  {recentSessions.length === 0 ? (
                    <p className="py-4 text-center text-body text-ink-tertiary">暂无会话记录</p>
                  ) : (
                    <div className="space-y-1">
                      {recentSessions.map((session) => (
                        <div
                          key={session.id}
                          className="flex items-center justify-between gap-3 border-b border-line-soft py-2.5 last:border-0"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-body text-ink-primary">
                              {session.document_name || "未关联文档"}
                            </p>
                            <p className="text-small text-ink-tertiary">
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
                </Card>

                <Card className="rounded-2xl p-5 shadow-md">
                  <h3 className="mb-4 text-card-title font-semibold text-ink-primary">最近作答</h3>
                  {recentAnswers.length === 0 ? (
                    <p className="py-4 text-center text-body text-ink-tertiary">暂无作答记录</p>
                  ) : (
                    <div className="space-y-1">
                      {recentAnswers.map((answer) => {
                        const badge = answerStatusBadge(answer.status)
                        return (
                          <div
                            key={`${answer.question_id}-${answer.answered_at}`}
                            className="flex items-start justify-between gap-3 border-b border-line-soft py-2.5 last:border-0"
                          >
                            <div className="min-w-0">
                              <p className="line-clamp-2 text-body text-ink-primary">
                                {answer.stem}
                              </p>
                              <p className="mt-0.5 text-small text-ink-tertiary">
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
                </Card>
              </div>
            )}
          </section>

          {hasDocuments && !hasQuestions && (
            <Card className="mt-6 rounded-2xl shadow-md">
              <EmptyState
                icon={Upload}
                title="文档已就绪，下一步：出题"
                description="学习区文档分段完成后，可在出题页按页 AI 生成题目。"
                primaryAction={{ label: "去资料", onClick: () => navigate("/quiz") }}
                size="sm"
              />
            </Card>
          )}
        </>
      )}

      {achievements.length > 0 && (
        <section className="mb-4 mt-8">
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
    </AppShell>
  )
}
