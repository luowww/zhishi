import { useEffect, useLayoutEffect, useId, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowUp, Camera, History, Maximize2, Plus, Sparkles, Trash2, X } from "lucide-react"
import { toast } from "sonner"
import { ChatMessage as ChatMessageBlock } from "@/components/blocks/ChatMessage"
import { AttachmentThumbnails, MessageImages } from "@/components/blocks/ImageAttachments"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { useUI } from "@/context/UIContext"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import type { TinaSessionItem } from "@/features/chat/TinaHistorySidebar"
import { useTinaChat } from "@/features/dialogue/useTinaChat"
import { chatApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { ChatMessage as ChatMessageType } from "@/types"

const QUICK_PROMPTS = [
  "帮我拆解这道题的思路断点",
  "结合当前资料出 3 道变式题",
  "整理今天最值得先攻克的薄弱点",
]

const HEADER_ACTION_CLASS =
  "flex size-11 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors focus-ring hover:bg-hover-soft hover:text-ink disabled:opacity-45 lg:size-7"

function TinaRailBody({
  onClose,
  compactHeader = false,
}: {
  onClose: () => void
  compactHeader?: boolean
}) {
  const navigate = useNavigate()
  const {
    tinaContextLabel,
    tinaPendingPrompt,
    consumeTinaPrompt,
    tinaCameraPending,
    consumeTinaCamera,
  } = useUI()
  const { messages, busy, sessionId, send, updateMessage, startNew, loadSession } = useTinaChat()
  const attachments = useImageAttachments()
  const [input, setInput] = useState("")
  const [historyOpen, setHistoryOpen] = useState(false)
  const [history, setHistory] = useState<TinaSessionItem[] | "loading" | "error">("loading")
  const [sessionActionPending, setSessionActionPending] = useState(false)
  const historyId = useId()
  const scrollRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const conversationLocked = busy || sessionActionPending || attachments.uploading

  useEffect(() => {
    if (!historyOpen) return
    let cancelled = false
    void chatApi.getSessions().then(
      (response) => {
        if (!cancelled) setHistory(response.sessions ?? response.data ?? [])
      },
      () => {
        if (!cancelled) setHistory("error")
      },
    )
    return () => {
      cancelled = true
    }
  }, [historyOpen])

  // 接收外部页面带入的问题（例如今日页居中输入框）并立即发送
  useEffect(() => {
    if (!tinaPendingPrompt || conversationLocked) return
    const prompt = consumeTinaPrompt()
    if (prompt) {
      void send(prompt, [])
    }
  }, [tinaPendingPrompt, conversationLocked, consumeTinaPrompt, send])

  // 移动端右下角圆形相机岛 / 桌面「拍题问 Tina」首次点击也能立即弹出选图器
  useEffect(() => {
    if (!tinaCameraPending) return
    if (consumeTinaCamera()) {
      fileInputRef.current?.click()
    }
  }, [tinaCameraPending, consumeTinaCamera])

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages])

  const readyIds = attachments.ids
  const canSend = !conversationLocked && (input.trim().length > 0 || readyIds.length > 0)

  const resetDraft = () => {
    setInput("")
    attachments.clear()
  }

  const handleNewSession = () => {
    startNew()
    resetDraft()
    setHistoryOpen(false)
  }

  const handleSelectSession = async (id: string) => {
    setSessionActionPending(true)
    try {
      await loadSession(id)
      resetDraft()
      setHistoryOpen(false)
    } catch {
      toast.error("会话加载失败，请重试")
    } finally {
      setSessionActionPending(false)
    }
  }

  const handleDeleteSession = async (id: string) => {
    setSessionActionPending(true)
    try {
      await chatApi.deleteSession(id)
      setHistory((current) => Array.isArray(current) ? current.filter((item) => item.id !== id) : current)
      if (id === sessionId) {
        startNew()
        resetDraft()
      }
    } catch {
      toast.error("会话删除失败，请重试")
    } finally {
      setSessionActionPending(false)
    }
  }

  const handleSubmit = () => {
    if (!canSend) return
    const text = input.trim()
    const ids = [...readyIds]
    resetDraft()
    void send(text || "请帮我看看这张图里的解题步骤与卡点", ids)
  }

  return (
    <div className={cn("flex h-full min-h-0 flex-col", compactHeader ? "bg-transparent" : "bg-surface")}>
      <div className={cn(
        "flex shrink-0 items-center border-b border-line-light px-5",
        compactHeader ? "justify-end" : "h-[44px] justify-between",
      )}>
        {!compactHeader && (
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-[14.5px] font-semibold tracking-[-0.01em] text-ink">Tina</span>
            {tinaContextLabel && (
              <span className="truncate rounded-full bg-sea-subtle px-2.5 py-0.5 text-[11.5px] font-medium text-sea">
                {tinaContextLabel}
              </span>
            )}
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={handleNewSession}
            disabled={conversationLocked}
            title="新对话"
            aria-label="新对话"
            className={HEADER_ACTION_CLASS}
          >
            <Plus className="size-4" strokeWidth={1.8} />
          </button>
          <button
            type="button"
            title="历史会话"
            aria-label="历史会话"
            aria-expanded={historyOpen}
            aria-controls={historyOpen ? historyId : undefined}
            disabled={sessionActionPending}
            onClick={() => {
              if (!historyOpen) setHistory("loading")
              setHistoryOpen(!historyOpen)
            }}
            className={cn(HEADER_ACTION_CLASS, historyOpen && "bg-hover-soft text-ink")}
          >
            <History className="size-4" strokeWidth={1.8} />
          </button>
          <button
            type="button"
            title="全屏工作台"
            aria-label="全屏工作台"
            onClick={() => {
              onClose()
              navigate("/tina")
            }}
            className={HEADER_ACTION_CLASS}
          >
            <Maximize2 className="size-4" strokeWidth={1.8} />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={compactHeader ? "收起 Tina" : "收起 Tina（Ctrl+J）"}
            aria-label="收起 Tina"
            className={HEADER_ACTION_CLASS}
          >
            <X className="size-4" strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {historyOpen && (
        <section
          id={historyId}
          aria-label="历史会话"
          aria-busy={history === "loading" || sessionActionPending}
          className="ios-scroll max-h-[35%] shrink-0 overflow-y-auto border-b border-line-light px-5"
        >
          {Array.isArray(history) && history.length > 0 ? (
            <ul className="divide-y divide-line-light">
              {history.map((item) => {
                const title = item.title || "新对话"
                return (
                  <li key={item.id} className="flex items-center gap-1 py-0.5">
                    <button
                      type="button"
                      aria-current={sessionId === item.id ? "true" : undefined}
                      disabled={conversationLocked}
                      onClick={() => void handleSelectSession(item.id)}
                      className={cn(
                        "min-h-11 min-w-0 flex-1 truncate rounded-sm px-2 text-left text-small text-ink-soft transition-colors focus-ring hover:bg-hover-soft disabled:opacity-45 lg:min-h-8",
                        sessionId === item.id && "bg-hover-soft font-medium text-ink",
                      )}
                    >
                      {title}
                    </button>
                    <button
                      type="button"
                      title="删除会话"
                      aria-label={`删除会话：${title}`}
                      disabled={conversationLocked}
                      onClick={() => void handleDeleteSession(item.id)}
                      className="flex size-11 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors focus-ring hover:bg-danger-soft hover:text-danger disabled:opacity-45 lg:size-7"
                    >
                      <Trash2 className="size-4" strokeWidth={1.8} />
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="py-3 text-small text-ink-soft" role={history === "error" ? "alert" : "status"}>
              {history === "loading" ? "正在加载历史会话…" : history === "error" ? "历史会话加载失败，请重新打开。" : "暂无历史会话"}
            </p>
          )}
        </section>
      )}

      {/* 无气泡纯白正文流（Claude Desktop 风格） */}
      <div
        ref={scrollRef}
        className="ios-scroll flex-1 space-y-5 overflow-y-auto px-5 pb-4 pt-4 text-[14px] leading-[1.78] select-text"
      >
        {messages.length === 0 ? (
          <div className="space-y-4 pt-2">
            <div className="flex items-center gap-2 text-[13px] font-medium text-ink-soft">
              <Sparkles className="h-4 w-4 text-sea" strokeWidth={1.8} />
              <span>随时针对当前资料或错题追问 Tina</span>
            </div>
            <div className="space-y-2">
              {QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  disabled={conversationLocked}
                  onClick={() => void send(q, [])}
                  className="block min-h-11 w-full rounded-xl border border-line-light bg-surface-subtle px-3.5 py-2.5 text-left text-[13px] text-ink transition-colors hover:bg-hover-soft disabled:opacity-45 lg:min-h-0"
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((m) => {
            if (m.role === "user") {
              return (
                <div key={m.id} className="flex justify-end">
                  <div className="flex max-w-[85%] flex-col items-end gap-2">
                    {m.attachments && m.attachments.length > 0 && (
                      <MessageImages ids={m.attachments} className="justify-end" />
                    )}
                    {m.text && (
                      <div className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-ink">
                        {m.text}
                      </div>
                    )}
                  </div>
                </div>
              )
            }
            if (m.failed) {
              return (
                <div
                  key={m.id}
                  className="rounded-xl border border-danger/20 bg-danger-soft px-3.5 py-2.5 text-[13px] text-danger"
                >
                  {m.text}
                </div>
              )
            }
            if (m.streaming && !m.text.trim() && !m.payload && !m.reasoning) return null
            const chatMsg = {
              id: m.id,
              role: "assistant",
              content: m.text,
              reasoning_content: m.reasoning,
              payload: m.payload,
            } as ChatMessageType
            return (
              <ChatMessageBlock
                key={m.id}
                message={chatMsg}
                streaming={Boolean(m.streaming)}
                thinkingActive={Boolean(m.streaming && m.reasoning && !m.text.trim())}
                onWidgetResolved={(questionId, next, followUp) => {
                  updateMessage(m.id, (prev) => ({
                    ...prev,
                    payload: {
                      ...prev.payload,
                      widgets: (prev.payload?.widgets || []).map((w) =>
                        w.question.question_id === questionId ? next : w,
                      ),
                    },
                  }))
                  if (followUp && !conversationLocked) void send(followUp, [])
                }}
              />
            )
          })
        )}
      </div>

      {/* 隐藏原生拍照/图片选择器（供移动端相机岛与桌面拍题钮调用） */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          const files = e.target.files
          if (files && files.length > 0) {
            void attachments.addFiles(files)
          }
          e.target.value = ""
        }}
      />

      {/* 底部 46px 胶囊输入框（与桌面主画布底部 46px 悬浮操作条严格底边齐平） */}
      <div className="shrink-0 px-5 pb-5 pt-2">
        {attachments.items.length > 0 && (
          <div className="mb-2">
            <AttachmentThumbnails items={attachments.items} onRemove={attachments.remove} />
          </div>
        )}
        <div className={cn(
          "flex h-[46px] items-center gap-1 rounded-capsule border border-line-strong px-0 lg:gap-2 lg:pl-2.5 lg:pr-2",
          compactHeader ? "bg-surface-elevated" : "bg-surface",
        )}>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title="拍照或上传题目图片"
            aria-label="拍照或上传图片"
            className="flex size-11 shrink-0 items-center justify-center rounded-full text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink lg:size-8"
          >
            <Camera className="h-[16px] w-[16px]" strokeWidth={1.75} />
          </button>
          <input
            value={input}
            aria-label="给 Tina 发消息"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                handleSubmit()
              }
            }}
            placeholder="继续追问当前步骤…"
            className="h-full min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-disabled"
          />
          <button
            type="button"
            disabled={!canSend}
            onClick={handleSubmit}
            aria-label="发送给 Tina"
            className="flex size-11 shrink-0 items-center justify-center rounded-full bg-action text-action-foreground transition-transform active:scale-95 disabled:opacity-40 lg:size-8"
          >
            <ArrowUp className="h-4 w-4" strokeWidth={2.2} />
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 全局上下文 Tina 伴读栏：
 * - 桌面端（lg+）：右侧 368px 发丝线分隔常驻栏
 * - 移动/平板端（<lg）：原生 Apple iOS 26 圆角底部 BottomSheet
 */
export function TinaCompanionRail() {
  const { tinaOpen, setTinaOpen, tinaContextLabel } = useUI()
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : true,
  )
  const [hasOpenedDesktop, setHasOpenedDesktop] = useState(false)

  const railRef = useRef<HTMLElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useLayoutEffect(() => {
    const rail = railRef.current
    if (!rail) return
    const activeElement = document.activeElement
    if (tinaOpen) {
      if (activeElement instanceof HTMLElement && !rail.contains(activeElement)) {
        previousFocusRef.current = activeElement
      }
    } else if (activeElement instanceof HTMLElement && rail.contains(activeElement)) {
      const previousFocus = previousFocusRef.current
      if (previousFocus?.isConnected) previousFocus.focus()
      if (rail.contains(document.activeElement)) activeElement.blur()
    }
    rail.toggleAttribute("inert", !tinaOpen)
    rail.setAttribute("aria-hidden", String(!tinaOpen))
  }, [tinaOpen, isDesktop])

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)")
    const onChange = () => setIsDesktop(mq.matches)
    onChange()
    mq.addEventListener("change", onChange)
    return () => mq.removeEventListener("change", onChange)
  }, [])

  if (!isDesktop) {
    return (
      <BottomSheet
        open={tinaOpen}
        onClose={() => setTinaOpen(false)}
        title="Tina 伴读"
        subtitle={tinaContextLabel || "随时追问当前资料或拍题解析"}
        className="h-[78dvh] [&_button[aria-label=关闭]]:hidden"
      >
        <div data-testid="tina-companion-rail" className="-mx-5 h-full">
          <TinaRailBody onClose={() => setTinaOpen(false)} compactHeader />
        </div>
      </BottomSheet>
    )
  }

  if (tinaOpen && !hasOpenedDesktop) setHasOpenedDesktop(true)

  return (
    <aside
      ref={railRef}
      data-testid="tina-companion-rail"
      className={cn(
        "hidden h-full shrink-0 overflow-hidden bg-surface transition-[width,border-color] ease-fluid lg:flex",
        tinaOpen
          ? "w-[368px] border-l border-line-light [transition-duration:var(--dur-panel-open)]"
          : "pointer-events-none w-0 border-l-0 border-transparent [transition-duration:var(--dur-panel-close)]",
      )}
    >
      <div
        className={cn(
          "motion-rail-content flex h-full w-[368px] shrink-0 flex-col transition-[transform,opacity] ease-fluid",
          tinaOpen ? "translate-x-0 opacity-100 [transition-duration:220ms]" : "translate-x-[14px] opacity-0 [transition-duration:130ms]",
        )}
      >
        {hasOpenedDesktop && <TinaRailBody onClose={() => setTinaOpen(false)} />}
      </div>
    </aside>
  )
}
