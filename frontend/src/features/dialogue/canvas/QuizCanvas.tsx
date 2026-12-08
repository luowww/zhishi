import { RefreshCw } from "lucide-react"
import { useState } from "react"

import type { CanvasCommonProps } from "./types"

/**
 * 刷题画布：默认进入旧的「继续/历史刷题」页（/study/practice）。
 * 「新刷题」按钮放在该页内嵌工具栏里；整个画布不再额外渲染第二套标题。
 */
export function QuizCanvas(_props: CanvasCommonProps) {
  const [epoch, setEpoch] = useState(0)
  return (
    <div className="relative h-full min-h-[520px]">
      <iframe
        key={epoch}
        title="刷题"
        src="/study/practice"
        className="h-full w-full rounded-xl border border-line-soft bg-paper"
      />
      <div className="pointer-events-none absolute right-2 top-2 flex items-center gap-1">
        <button
          type="button"
          onClick={() => setEpoch((n) => n + 1)}
          className="pointer-events-auto inline-flex h-8 w-8 items-center justify-center rounded-md border border-line-soft bg-paper/90 text-ink-tertiary shadow-xs backdrop-blur transition-colors hover:text-ink"
          title="重新加载刷题页"
          aria-label="重新加载刷题页"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  )
}
