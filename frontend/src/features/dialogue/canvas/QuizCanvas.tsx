import type { CanvasCommonProps } from "./types"

/**
 * 刷题画布：默认进入旧的「继续/历史刷题」页（/study/practice）。
 * 「新刷题」按钮放在该页内嵌工具栏里；整个画布不再额外渲染标题或悬浮按钮。
 */
export function QuizCanvas(_props: CanvasCommonProps) {
  return (
    <div className="h-[calc(100dvh-150px)] min-h-[520px] w-full">
      <iframe
        title="刷题"
        src="/study/practice"
        className="h-full w-full rounded-xl border border-line-soft bg-paper"
      />
    </div>
  )
}

