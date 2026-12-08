import type { ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  FileUp,
  GraduationCap,
  ListChecks,
  Loader2,
  NotebookPen,
  RefreshCw,
  Target,
  TriangleAlert,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

import type { DocLite } from "../types"
import {
  docStatusMeta,
  formatRelativeTime,
  formatWordCount,
  type DocDetailData,
} from "./helpers"

type Props = {
  doc: DocLite
  demo: boolean
  data: DocDetailData | null
  loading: boolean
  error: string | null
  importing: boolean
  onBack: () => void
  onOpenReader: () => void
  onOpenWrongBook: () => void
  onOpenQuestionBank: () => void
  onRetry: () => void
  onImport: () => void
}

function Cover({ doc }: { doc: DocLite }) {
  return (
    <span
      className="flex h-[92px] w-[66px] shrink-0 flex-col justify-between rounded-[4px] bg-gradient-to-br from-[#dce7e4] to-[#b9ccc7] p-2 text-[10px] font-semibold tracking-wider text-[#4f6b67] shadow-xs"
      aria-hidden="true"
    >
      <span className="line-clamp-3 break-all leading-tight opacity-80">{doc.name}</span>
      <span>{(doc.type || "doc").slice(0, 4).toUpperCase()}</span>
    </span>
  )
}

function StatCard({
  icon: Icon,
  title,
  accent,
  children,
}: {
  icon: LucideIcon
  title: string
  accent?: string
  children: ReactNode
}) {
  return (
    <div className="rounded-xl border border-line-soft bg-paper p-4">
      <div className="flex items-center gap-2 text-caption text-ink-tertiary">
        <Icon className={cn("h-4 w-4", accent ?? "text-sea")} strokeWidth={2} />
        <span className="font-medium">{title}</span>
      </div>
      <div className="mt-2">{children}</div>
    </div>
  )
}

function StatSkeleton() {
  return (
    <div className="rounded-xl border border-line-soft bg-paper p-4">
      <Skeleton className="h-3.5 w-24" />
      <Skeleton className="mt-3 h-8 w-20" />
      <Skeleton className="mt-3 h-3 w-full" />
      <Skeleton className="mt-2 h-3 w-2/3" />
    </div>
  )
}

export function DocDetailPane({
  doc,
  demo,
  data,
  loading,
  error,
  importing,
  onBack,
  onOpenReader,
  onOpenWrongBook,
  onOpenQuestionBank,
  onRetry,
  onImport,
}: Props) {
  const status = docStatusMeta(doc.status)
  const study = data?.study
  const quiz = data?.quiz

  return (
    <div className="animate-page-in">
      <div className="mb-3 flex items-center gap-1.5">
        <Button type="button" variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="h-4 w-4" />
          资料
        </Button>
        {demo && <Badge variant="info">演示资料</Badge>}
        <Badge variant={status.tone}>{status.label}</Badge>
      </div>

      <div className="mb-3 flex items-start gap-3 rounded-xl border border-line-soft bg-paper p-3">
        <Cover doc={doc} />
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 text-title-s font-semibold leading-snug text-ink">
            {doc.name}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-small text-ink-tertiary">
            <span>{formatWordCount(doc.wordCount)}</span>
            <span aria-hidden="true">·</span>
            <span>
              {doc.questionCount != null && doc.questionCount > 0
                ? `${doc.questionCount} 题`
                : "题数待统计"}
            </span>
            {doc.type && (
              <>
                <span aria-hidden="true">·</span>
                <span className="uppercase">{doc.type}</span>
              </>
            )}
          </div>
          <div className="mt-2 text-small leading-relaxed text-ink-secondary">
            点「伴读资料」按页阅读，左侧 Tina 会带着当前页讲解；要做题、收错题再往右走。
          </div>
        </div>
      </div>

      <div className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Button type="button" size="sm" onClick={onOpenReader}>
          <BookOpen className="h-4 w-4" />
          伴读资料
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={onOpenWrongBook}
          disabled={demo}
          title={demo ? "演示资料没有作答记录" : "按「答错」开一场刷题，没有错题会回落到题库"}
        >
          <NotebookPen className="h-4 w-4" />
          错题本
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={onOpenQuestionBank}>
          <ListChecks className="h-4 w-4" />
          题库
        </Button>
      </div>

      {demo && (
        <div className="mb-3 rounded-xl border border-warning/20 bg-warning-soft p-3">
          <div className="text-caption font-medium text-ink">这本资料还不在你的资料库</div>
          <p className="mt-1 text-small leading-relaxed text-ink-secondary">
            演示数据没有正文和学习记录。导入自己的 PDF / Word / Markdown，就能真的伴读。
          </p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="mt-2"
            onClick={onImport}
            disabled={importing}
          >
            {importing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FileUp className="h-3.5 w-3.5" />
            )}
            {importing ? "上传中…" : "导入资料库"}
          </Button>
        </div>
      )}

      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-xl border border-warning/25 bg-warning-soft px-3 py-2.5 text-caption text-ink-secondary">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <div className="font-medium text-ink">学习 / 刷题数据没取到</div>
            <div className="mt-0.5 break-words">{error}</div>
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={onRetry}>
            <RefreshCw className="h-3.5 w-3.5" />
            重试
          </Button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {loading ? (
          <>
            <StatSkeleton />
            <StatSkeleton />
          </>
        ) : (
          <>
            <StatCard icon={GraduationCap} title="学习进度">
              {study && study.total > 0 ? (
                <>
                  <div className="flex items-baseline gap-2">
                    <span className="font-display text-display-m text-ink">{study.ratio}%</span>
                    <span className="text-caption text-ink-soft">
                      {study.completed}/{study.total} 关完成
                    </span>
                  </div>
                  <Progress value={study.ratio} className="mt-2 h-1.5" />
                  <div className="mt-2 text-small text-ink-tertiary">
                    {study.lastUpdated
                      ? `最近学习 ${formatRelativeTime(study.lastUpdated)}`
                      : "还没有开始学"}
                  </div>
                </>
              ) : (
                <div className="text-caption leading-relaxed text-ink-soft">
                  还没有学习记录。
                  <br />
                  点「伴读资料」开始按页阅读，或去学习工作台建关卡。
                </div>
              )}
            </StatCard>

            <StatCard icon={Target} title="刷题情况" accent="text-ember">
              {quiz && quiz.sessionCount > 0 ? (
                <>
                  <div className="flex items-baseline gap-2">
                    <span className="font-display text-display-m text-ink">
                      {quiz.accuracy != null ? `${quiz.accuracy}%` : "—"}
                    </span>
                    <span className="text-caption text-ink-soft">正确率</span>
                  </div>
                  <div className="mt-2 text-small text-ink-tertiary">
                    最近 {quiz.sessionCount} 场 · 最近一场 {quiz.latestAnswered}/
                    {quiz.latestTotal} 题
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-small">
                    {quiz.correct != null && (
                      <span className="text-success">✓ 对 {quiz.correct}</span>
                    )}
                    {quiz.wrong != null && (
                      <span className="text-danger">✗ 错 {quiz.wrong}</span>
                    )}
                    {quiz.latestAt && (
                      <span className="text-ink-tertiary">
                        {formatRelativeTime(quiz.latestAt)}
                      </span>
                    )}
                  </div>
                </>
              ) : (
                <div className="text-caption leading-relaxed text-ink-soft">
                  还没有刷题记录。
                  <br />
                  点「题库」挑题，或从「错题本」收以前的错题。
                </div>
              )}
            </StatCard>
          </>
        )}
      </div>

      <div className="mt-3 flex items-center gap-2 rounded-xl border border-line-soft bg-surface px-3 py-2 text-caption text-ink-tertiary">
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-sea" />
        <span className="min-w-0 flex-1">
          题库会打开资料题目页；错题本会按「答错」开一场刷题，没有错题时回落到题库。
        </span>
      </div>
    </div>
  )
}
