import { useState } from "react"
import { Link, useParams } from "react-router-dom"
import { ArrowLeft, FileText, History, Loader2, Play, RotateCcw, Target } from "lucide-react"

import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { PageHeader } from "@/components/blocks/PageHeader"
import { AppShell } from "@/components/layout/AppShell"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { EmptyState } from "@/components/ui/empty-state"
import { ReportHistoryPanel } from "@/features/learning/ReportHistoryPanel"
import {
  formatReportTime,
  reportContent,
  useLearningReport,
} from "@/features/learning/useLearningReport"

/**
 * 学习报告二级页。
 *
 * 进度页只留入口与摘要，完整正文在这一页读：不占进度页版面，
 * 也让阅读、切换版本、开始训练三件事各有稳定的位置。
 */
export function LearningReportPage() {
  const { reportId } = useParams<{ reportId?: string }>()
  const {
    latest,
    reports,
    activeSession,
    loading,
    busy,
    error,
    isHistoryView,
    newest,
    currentId,
    generate,
    select,
    startTraining,
    continueTraining,
  } = useLearningReport({ initialReportId: reportId, trackActiveSession: true })
  const [historyOpen, setHistoryOpen] = useState(false)

  const hasActiveTraining = Boolean(activeSession && activeSession.status === "active")

  return (
    <AppShell maxWidth={1180}>
      <Link
        to="/analytics"
        className="mb-3 inline-flex min-h-11 items-center gap-1 rounded-md text-small text-ink-tertiary transition-fine can-hover:hover:text-primary focus-ring"
      >
        <ArrowLeft className="size-3.5" strokeWidth={2} />
        进度
      </Link>

      <PageHeader
        title="学习报告"
        subtitle={
          latest
            ? `生成于 ${formatReportTime(latest.created_at)} · 数值为生成时快照，实时数据见进度页`
            : "AI 分析薄弱点，读完后可直接开始针对训练"
        }
      >
        {hasActiveTraining ? (
          <>
            <Button variant="primary" size="sm" disabled={busy} onClick={continueTraining}>
              <Play className="size-4" strokeWidth={2} />
              继续训练
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!latest || busy}
              onClick={() => void startTraining(latest, true)}
            >
              {busy ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <RotateCcw className="size-4" strokeWidth={2} />
              )}
              重新开始
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            disabled={!latest || busy}
            onClick={() => void startTraining(latest)}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Target className="size-4" strokeWidth={2} />
            )}
            针对训练
          </Button>
        )}
        {reports.length > 1 ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            <History className="size-4" strokeWidth={2} />
            历史报告 {reports.length}
          </Button>
        ) : null}
      </PageHeader>

      {error ? (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Card className="overflow-hidden rounded-2xl shadow-md">
        {loading ? (
          <p className="px-6 py-20 text-center text-body text-ink-tertiary">正在读取报告…</p>
        ) : !latest ? (
          <EmptyState
            icon={FileText}
            title="还没有学习报告"
            description="生成一份报告，查看薄弱点排序与下一步训练建议。"
            primaryAction={{
              label: busy ? "生成中…" : "生成学习报告",
              onClick: () => void generate(),
            }}
          />
        ) : (
          <>
            {isHistoryView ? (
              <div className="flex flex-wrap items-center gap-2 border-b border-line-soft px-6 py-3 text-small">
                <Badge variant="warning" size="sm">
                  历史版本
                </Badge>
                <span className="text-ink-secondary">
                  正在查看 {formatReportTime(latest.created_at)} 的版本
                </span>
                <button
                  type="button"
                  onClick={() => newest && void select(newest)}
                  className="rounded-md font-medium text-primary underline underline-offset-4 transition-fine can-hover:hover:text-primary-active focus-ring"
                >
                  回到最新
                </button>
              </div>
            ) : null}
            <div className="flex flex-col lg:flex-row">
              <div className="order-2 min-w-0 flex-1 px-6 py-8 sm:px-10 lg:order-1">
                <div className="mx-auto w-full max-w-[42rem]">
                  <MarkdownWithMath proseClass="md-report-reading">
                    {reportContent(latest)}
                  </MarkdownWithMath>
                </div>
              </div>
              <ReportHistoryPanel
                open={historyOpen}
                onClose={() => setHistoryOpen(false)}
                reports={reports}
                currentId={currentId}
                busy={busy}
                onSelect={(report) => void select(report)}
                formatTime={formatReportTime}
              />
            </div>
          </>
        )}
      </Card>
    </AppShell>
  )
}
