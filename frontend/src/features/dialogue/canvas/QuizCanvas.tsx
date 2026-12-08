import { ExternalLink, Plus, RefreshCw } from "lucide-react"
import { useState } from "react"

import type { CanvasCommonProps } from "./types"

/**
 * 刷题画布：默认进入旧的「继续/历史刷题」页（/study/practice），
 * 点「新刷题」才打开现有创建流程（/quiz 书库 → 选范围 → 开始作答）。
 * 不再把整个书库当刷题首页。
 */
export function QuizCanvas({ full, onMaximize }: CanvasCommonProps) {
  const [epoch, setEpoch] = useState(0)
  const [creating, setCreating] = useState(false)

  return (
    <div className="flex h-full min-h-[520px] flex-col">
      <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-card-title font-semibold text-ink">刷题</div>
          <div className="truncate text-caption text-ink-tertiary">
            {creating ? "选资料、选范围，创建一组新刷题" : "继续上次进度，或回看历史刷题"}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {creating ? (
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="rounded-md px-2 py-1 text-caption text-ink-soft hover:bg-paper-2"
            >
              返回继续刷题
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setCreating(true)}
              className="inline-flex items-center gap-1 rounded-md bg-sea px-2.5 py-1.5 text-caption font-medium text-paper transition-opacity hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              新刷题
            </button>
          )}
          <button
            type="button"
            onClick={() => setEpoch((n) => n + 1)}
            title="重新加载"
            aria-label="重新加载"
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
        key={`${epoch}-${creating ? "create" : "practice"}`}
        title="刷题"
        src={creating ? "/quiz" : "/study/practice"}
        className="min-h-0 w-full flex-1 rounded-xl border border-line-soft bg-paper"
      />
    </div>
  )
}
