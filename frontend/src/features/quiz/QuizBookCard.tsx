import { useState, type ReactNode } from "react"
import { Cloud, CloudOff, FileText, RotateCw, Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { getThumbnailUrl } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { KnowledgeDoc } from "@/types"

export interface BookCardStats {
  total: number
  answered: number
  correct: number
  wrong: number
  unknown: number
}

type QuizBookCardProps = {
  doc: KnowledgeDoc
  stats?: BookCardStats | null
  onClick?: () => void
  onDelete?: (e: React.MouseEvent) => void
  onReparse?: (e: React.MouseEvent) => void
  cloudState?: "local" | "cloud_only" | "synced" | "paused"
}

function genStatusBadge(doc: KnowledgeDoc, hasQuestions?: boolean, processing?: boolean) {
  if (processing) {
    return (
      <Badge variant="warning" size="sm" className="gap-1">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
        {doc.ocr_total_pages && doc.ocr_total_pages > 0
          ? `入库中 ${doc.ocr_current_page ?? 0}/${doc.ocr_total_pages}`
          : "入库中"}
      </Badge>
    )
  }
  if (doc.status === "failed") {
    return <Badge variant="danger" size="sm">解析失败</Badge>
  }
  if (doc.material_kind) {
    return <Badge variant="info" size="sm">{doc.material_kind_title || doc.material_kind}</Badge>
  }
  if (doc.material_kind_status === "pending") {
    return <Badge variant="warning" size="sm">识别待补</Badge>
  }
  if (doc.question_gen_status === "processing") {
    return <Badge variant="warning" size="sm">出题中</Badge>
  }
  // 有题目：附近已有统计（资料页/分组页会传 stats），或出题任务已成功完成。
  // 学习画布不传 stats，只看 question_gen_status 的话会落到「未出题」——
  // 实际题库里有题、资料页也写「可刷题」，两处自相矛盾（BUG-13）。
  if (hasQuestions || doc.question_gen_status === "completed") {
    return <Badge variant="success" size="sm">可刷题</Badge>
  }
  if (doc.question_gen_status === "failed") {
    return <Badge variant="danger" size="sm">出题失败</Badge>
  }
  return <Badge variant="neutral" size="sm">未出题</Badge>
}

/** 卡片上的小操作（重新解析 / 删除）：桌面靠 hover 出现在封面，手机上挪到卡片底部信息行。 */
function CardAction({
  label,
  ariaLabel,
  onClick,
  tone = "primary",
  className,
  children,
}: {
  label: string
  ariaLabel: string
  onClick: (e: React.MouseEvent) => void
  tone?: "primary" | "danger"
  className?: string
  children: ReactNode
}) {
  const run = (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    onClick(e)
  }
  return (
    <span
      role="button"
      tabIndex={0}
      onClick={run}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") run(e as unknown as React.MouseEvent)
      }}
      title={label}
      aria-label={ariaLabel}
      className={cn(
        "inline-flex h-8 w-8 items-center justify-center rounded-lg bg-surface/90 text-ink-tertiary",
        "backdrop-blur-sm transition-[background-color,color] duration-[140ms] ease-out-snappy",
        tone === "danger"
          ? "hover:bg-danger-soft hover:text-danger"
          : "hover:bg-primary-soft hover:text-primary",
        className,
      )}
    >
      {children}
    </span>
  )
}

export function QuizBookCard({ doc, stats, onClick, onDelete, onReparse, cloudState }: QuizBookCardProps) {
  const [imgError, setImgError] = useState(false)

  const coverUrl = getThumbnailUrl(doc.id)
  const processing = doc.status === "processing" || doc.ocr_status === "processing"
  const progress = stats && stats.total > 0 ? Math.round((stats.answered / stats.total) * 100) : 0

  return (
    <button
      type="button"
      onClick={processing ? undefined : onClick}
      disabled={processing}
      className={cn(
        "group relative flex flex-col rounded-xl border border-line-soft bg-surface shadow-xs overflow-hidden text-left w-full",
        "transition-[border-color,background-color,box-shadow,transform] duration-[140ms] ease-out-snappy focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
        processing
          ? "cursor-wait opacity-70 saturate-50"
          : "hover:shadow-md hover:border-primary/30 hover:-translate-y-0.5",
      )}
    >
      {/* 封面图 */}
      <div className="relative aspect-[3/4] bg-gradient-to-br from-primary/10 to-surface-soft overflow-hidden">
        {!imgError ? (
          <img
            src={coverUrl}
            alt={doc.name}
            className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-300"
            onError={() => setImgError(true)}
          />
        ) : (
          <div className="flex flex-col items-center justify-center h-full gap-2 text-ink-tertiary">
            <FileText className="w-10 h-10" strokeWidth={1.5} />
            <span className="text-caption text-center px-2 line-clamp-2">{doc.name}</span>
          </div>
        )}

        {/* 封面上的操作钮：只在桌面（有 hover）出现；手机上在卡片底部信息行 */}
        {(onReparse || onDelete) && (
          <div className="absolute top-2 left-2 z-20 hidden gap-2 sm:flex sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100">
            {onReparse && (
              <CardAction
                label="重新解析"
                ariaLabel={`重新解析 ${doc.name}`}
                onClick={onReparse}
              >
                <RotateCw className="w-4 h-4" strokeWidth={2} />
              </CardAction>
            )}
            {onDelete && (
              <CardAction
                label="删除资料"
                ariaLabel={`删除 ${doc.name}`}
                onClick={onDelete}
                tone="danger"
              >
                <Trash2 className="w-4 h-4" strokeWidth={2} />
              </CardAction>
            )}
          </div>
        )}

        {/* 浮动统计覆盖层：hover 时从底部浮出。
            原来是「深黑渐变 + 白字」，和纸本风格不搭；改成与进度角标同款：
            浅色面 + backdrop-blur + 墨色字，细轨道，只占底部一条。 */}
        {stats && stats.total > 0 && (
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 z-[1] p-3
                       bg-surface/90 backdrop-blur-sm border-t border-line-soft
                       translate-y-1.5 opacity-0 group-hover:translate-y-0 group-hover:opacity-100
                       transition-[opacity,transform] duration-[140ms] ease-out-snappy"
          >
            <div className="text-small space-y-1">
              <div className="flex items-center justify-between text-ink-secondary">
                <span>进度</span>
                <span className="font-medium text-ink-primary tabular-nums">{progress}%</span>
              </div>
              <div className="h-1 rounded-full bg-surface-soft overflow-hidden">
                <div
                  className="h-full bg-primary rounded-full transition-[width] duration-300 ease-fluid"
                  style={{ width: `${progress}%` }}
                />
              </div>
              <div className="flex justify-between text-caption text-ink-tertiary">
                <span>已做 {stats.answered}</span>
                <span>共 {stats.total} 题</span>
              </div>
            </div>
          </div>
        )}

        {/* 进度角标（一直显示） */}
        {stats && stats.total > 0 && (
          <div className="absolute top-2 right-2 bg-surface/90 backdrop-blur-sm rounded-full px-2 py-0.5 text-caption font-medium text-ink-primary shadow-xs">
            {stats.answered}/{stats.total}
          </div>
        )}
      </div>

      {/* 底部信息 */}
      <div className="p-3 space-y-1.5">
        <div className="flex items-center gap-1.5 text-small font-medium text-ink-primary leading-tight">
          <span className="line-clamp-1 min-w-0">{doc.name}</span>
          {cloudState === "synced" ? <Cloud className="h-3.5 w-3.5 shrink-0 text-sea" aria-label="已上云且本机有" /> : null}
          {cloudState === "cloud_only" ? <Cloud className="h-3.5 w-3.5 shrink-0 text-ink-disabled" aria-label="仅云端，点击资料下载" /> : null}
          {cloudState === "paused" ? <CloudOff className="h-3.5 w-3.5 shrink-0 text-ink-tertiary" aria-label="云端副本保留，已暂停同步" /> : null}
        </div>
        {!doc.material_kind && doc.material_kind_status === "pending" ? (
          <p className="text-caption leading-4 text-warning">
            {doc.material_kind_error || "网络不好，已进入待补队列，稍后自动重试"}
          </p>
        ) : null}
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
            {genStatusBadge(doc, (stats?.total ?? 0) > 0, processing)}
            {stats && stats.wrong > 0 && (
              <span className="text-caption text-danger">{stats.wrong} 错</span>
            )}
            {stats && stats.unknown > 0 && (
              <span className="text-caption text-warning">{stats.unknown} 不会</span>
            )}
          </div>
          {/* 手机上封面不放按钮（会糊住封面），操作挪到这里 */}
          {(onReparse || onDelete) && (
            <div className="flex items-center gap-0.5 shrink-0 sm:hidden">
              {onReparse && (
                <CardAction
                  label="重新解析"
                  ariaLabel={`重新解析 ${doc.name}`}
                  onClick={onReparse}
                  className="h-7 w-7 bg-transparent shadow-none"
                >
                  <RotateCw className="w-4 h-4" strokeWidth={2} />
                </CardAction>
              )}
              {onDelete && (
                <CardAction
                  label="删除资料"
                  ariaLabel={`删除 ${doc.name}`}
                  onClick={onDelete}
                  tone="danger"
                  className="h-7 w-7 bg-transparent shadow-none"
                >
                  <Trash2 className="w-4 h-4" strokeWidth={2} />
                </CardAction>
              )}
            </div>
          )}
        </div>
      </div>
    </button>
  )
}
