import { Loader2, X } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { reportIdOf } from "@/features/learning/useLearningReport"
import { cn } from "@/lib/utils"
import type { LearningReport } from "@/types"

interface ReportHistoryPanelProps {
  open: boolean
  onClose: () => void
  reports: LearningReport[]
  /** 当前正文对应的报告 id，用于标记「当前」并阻止重复载入 */
  currentId?: string
  busy: boolean
  onSelect: (report: LearningReport) => void
  formatTime: (value?: string | null) => string
}

/**
 * 学习报告的版次面板，展开在报告卡片内部右侧。
 *
 * 不用全屏抽屉：历史报告是同一份文档的版次，切换时用户要能同时看到正文，
 * 所以面板和正文同处一张卡片，打开后正文列收窄左移，关闭后复原。
 * 窄屏放不下两栏，改为卡片内上方堆叠。
 */
export function ReportHistoryPanel({
  open,
  onClose,
  reports,
  currentId,
  busy,
  onSelect,
  formatTime,
}: ReportHistoryPanelProps) {
  return (
    <aside
      aria-hidden={open ? undefined : true}
      aria-label="历史报告"
      inert={open ? undefined : true}
      className={cn(
        "order-1 shrink-0 overflow-hidden border-line-soft bg-paper-2/40 transition-[width,border-color] duration-200 ease-out lg:order-2",
        open ? "w-full border-b lg:w-[300px] lg:border-b-0 lg:border-l" : "w-full border-0 lg:w-0",
      )}
    >
      {open ? (
        <div className="flex h-full w-full flex-col lg:w-[300px]">
          <div className="flex items-start justify-between gap-2 px-4 pb-2 pt-3 lg:px-4 lg:py-3.5">
            <div className="min-w-0">
              <p className="text-body font-medium text-ink-primary">历史报告</p>
              <p className="mt-0.5 text-micro text-ink-tertiary">共 {reports.length} 份，从新到旧</p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="收起历史报告"
              className="-mr-1 flex size-8 min-h-0 min-w-0 shrink-0 items-center justify-center rounded-lg text-ink-tertiary transition-fine can-hover:hover:bg-surface can-hover:hover:text-ink-primary focus-ring"
            >
              <X className="size-4" strokeWidth={2} />
            </button>
          </div>
          {reports.length === 0 ? (
            <p className="px-4 py-6 text-center text-small text-ink-tertiary">暂无历史报告</p>
          ) : (
            <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto scroll-thin px-2 pb-3">
              {reports.map((report) => {
                const reportId = reportIdOf(report) || `${report.created_at}-${report.title}`
                const isCurrent = Boolean(currentId && reportIdOf(report) === currentId)
                return (
                  <li key={reportId}>
                    <button
                      type="button"
                      onClick={() => onSelect(report)}
                      disabled={busy || isCurrent}
                      aria-current={isCurrent ? "true" : undefined}
                      className={cn(
                        "flex w-full flex-col gap-1 rounded-xl px-3 py-2.5 text-left transition-fine focus-ring",
                        isCurrent
                          ? "bg-paper-deep/80"
                          : "can-hover:hover:bg-surface disabled:hover:bg-transparent",
                        busy && !isCurrent && "opacity-60",
                      )}
                    >
                      <span className="flex items-center gap-2">
                        <span className="truncate text-small font-medium text-ink-primary">
                          {report.title || "学习报告"}
                        </span>
                        {isCurrent ? (
                          <Badge variant="neutral" size="sm" className="shrink-0">
                            当前
                          </Badge>
                        ) : null}
                        {busy && !isCurrent ? (
                          <Loader2 className="ml-auto size-3.5 shrink-0 animate-spin text-ink-tertiary" />
                        ) : null}
                      </span>
                      <span className="text-micro text-ink-tertiary">
                        {formatTime(report.created_at)}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : null}
    </aside>
  )
}
