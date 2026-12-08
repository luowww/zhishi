/**
 * 刷题画布：不再自研一套向导/答题 UI，直接内嵌旧刷题页（/quiz）。
 *
 * AppShell 检测到自己在 iframe 里时会隐藏 Sidebar/Topbar，页面本身用旧组件：
 * - /quiz 书库 → /quiz/doc/:docId 的 QuizStartDialog 开始 → /quiz/session 答题
 * Tina 工作台只负责给一个容器，刷题交互完全复用既有实现。
 */

import { ExternalLink, RefreshCw } from "lucide-react"
import { useState } from "react"

import type { CanvasCommonProps } from "./types"

export function QuizCanvas({ full, onMaximize }: CanvasCommonProps) {
  const [epoch, setEpoch] = useState(0)

  return (
    <div className="flex h-full min-h-[520px] flex-col">
      <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-card-title font-semibold text-ink">刷题</div>
          <div className="truncate text-caption text-ink-tertiary">
            从书库挑资料，选范围开始作答；左侧 Tina 随时讲题
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setEpoch((n) => n + 1)}
            title="重新加载刷题页"
            aria-label="重新加载刷题页"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-tertiary transition-colors hover:bg-paper-2 hover:text-ink"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => onMaximize(!full)}
            title={full ? "还原画布" : "放大到整页"}
            aria-label={full ? "还原画布" : "放大到整页"}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-tertiary transition-colors hover:bg-paper-2 hover:text-ink"
          >
            <ExternalLink className="h-4 w-4" />
          </button>
        </div>
      </div>
      <iframe
        key={epoch}
        title="刷题"
        src="/quiz"
        className="min-h-0 w-full flex-1 rounded-xl border border-line-soft bg-paper"
      />
    </div>
  )
}
