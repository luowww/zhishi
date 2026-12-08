import { useEffect, useRef, useState } from "react"

import type { CanvasCommonProps } from "./types"

const QUIZ_FRAME_KEY = "zhishi.tina.quizFrame"

/** 刷新时恢复到上次 iframe 的路由（练习首页 / 正在作答的 session）。 */
function readInitialQuizFrame(): string {
  try {
    const saved = sessionStorage.getItem(QUIZ_FRAME_KEY)
    if (saved && (saved.startsWith("/quiz") || saved.startsWith("/study/practice"))) {
      return saved
    }
  } catch {
    /* ignore */
  }
  return "/study/practice"
}

/**
 * 刷题画布：默认进入旧的「继续/历史刷题」页（/study/practice）。
 * 「新刷题」按钮放在该页内嵌工具栏里；整个画布不再额外渲染标题或悬浮按钮。
 * iframe 内部路由会写入 sessionStorage：刷新后仍停在当前试卷/题号。
 */
export function QuizCanvas(_props: CanvasCommonProps) {
  const [src] = useState(readInitialQuizFrame)
  const frameRef = useRef<HTMLIFrameElement | null>(null)

  useEffect(() => {
    const timer = window.setInterval(() => {
      const frame = frameRef.current
      if (!frame) return
      try {
        const win = frame.contentWindow
        if (!win) return
        const path = `${win.location.pathname}${win.location.search}`
        if (path.startsWith("/quiz") || path.startsWith("/study/practice")) {
          sessionStorage.setItem(QUIZ_FRAME_KEY, path)
        }
      } catch {
        /* iframe 尚未就绪 */
      }
    }, 700)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <div className="h-[calc(100dvh-150px)] min-h-[520px] w-full">
      <iframe
        ref={frameRef}
        title="刷题"
        src={src}
        className="h-full w-full rounded-xl border border-line-soft bg-paper"
      />
    </div>
  )
}
