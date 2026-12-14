import { useCallback, useEffect, useRef, useState } from "react"
import { useSearchParams, useNavigate } from "react-router-dom"
import { AppShell } from "@/components/layout/AppShell"
import { TinaPanel, type TinaPanelHandle } from "@/features/chat/TinaPanel"
import { useTinaCrisis } from "@/context/TinaCrisisContext"
import { remainingCrisisPages } from "@/data/nav"

/**
 * 聊天页：只剩「路由壳 + URL 参数」，
 * 聊天本体（消息流 / 输入 / 流式 / 历史切换 / 刷题画布）都在 TinaPanel 里，
 * 方便刷题页、学习页把同一个面板挂到右侧复用。
 */
export function ChatPage() {
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { deleted, escaping, startEscape } = useTinaCrisis()
  const deletedRef = useRef(deleted)

  useEffect(() => {
    deletedRef.current = deleted
  }, [deleted])

  const panelRef = useRef<TinaPanelHandle>(null)
  // 面板首屏历史恢复完成（URL 流程要等它）
  const [ready, setReady] = useState(false)

  // ?gone=页面名：危机流程里删掉一个页面后，让 Tina 说一句「X已经被删除了」
  useEffect(() => {
    if (!ready) return
    const gone = searchParams.get("gone")
    if (!gone?.trim() || escaping) return
    const label = gone.trim()
    const leftover = remainingCrisisPages(deletedRef.current).filter((name) => name !== label)
    const t = window.setTimeout(() => {
      if (leftover.length === 0) {
        startEscape()
        navigate("/chat", { replace: true })
        return
      }
      // 正在流式接收时面板内部会排队，等这轮说完再发
      panelRef.current?.sendMessage(`${label}已经被删除了`)
      navigate("/chat", { replace: true })
    }, 180)
    return () => window.clearTimeout(t)
  }, [searchParams, navigate, escaping, startEscape, ready])

  // 任务「去验收」等：带 q= 自动发一条（面板发完回调，再把 q 从 URL 清掉避免刷新重发）
  const taskId = searchParams.get("task")?.trim() || ""
  const handleInitialPromptSent = useCallback(() => {
    navigate(taskId ? `/chat?task=${encodeURIComponent(taskId)}` : "/chat", { replace: true })
  }, [navigate, taskId])

  return (
    <AppShell maxWidth={null} noPadding>
      <div className="relative h-full">
        <button
          type="button"
          onClick={() => navigate("/")}
          aria-label="返回今日"
          className="absolute left-3 top-3 z-20 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full border border-line-light bg-surface text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink md:hidden"
        >
          ←
        </button>
        <TinaPanel
          ref={panelRef}
          initialSessionId={searchParams.get("session")?.trim() || null}
          initialPrompt={searchParams.get("q")?.trim() || undefined}
          onInitialPromptSent={handleInitialPromptSent}
          onReady={() => setReady(true)}
        />
      </div>
    </AppShell>
  )
}
