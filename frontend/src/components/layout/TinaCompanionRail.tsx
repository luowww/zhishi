import { AiComposer } from "@/components/blocks/AiComposer"
import { AiRailHeader, AiRailShell, AiRailSwapButton } from "@/components/blocks/AiRailShell"
import { RailResizeHandle, useResizableRailWidth } from "@/components/blocks/RailResizeHandle"
import { useCallback, useEffect, useLayoutEffect, useId, useRef, useState } from "react"
import { useLocation, useNavigate } from "react-router-dom"
import {
  ArrowUpRight, BookOpen, CalendarDays, ChartNoAxesColumnIncreasing, Compass, GitBranch,
  History, Maximize2, Plus, RotateCcw, SlidersHorizontal, Sparkles, StickyNote, Trash2, X,
} from "lucide-react"
import { toast } from "sonner"
import { ChatMessage as ChatMessageBlock } from "@/components/blocks/ChatMessage"
import { MessageImages } from "@/components/blocks/ImageAttachments"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { useUI } from "@/context/UIContext"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import type { TinaSessionItem } from "@/features/chat/TinaHistorySidebar"
import { useTinaChat } from "@/features/dialogue/useTinaChat"
import { getTinaSuggestions } from "@/features/dialogue/tinaSuggestions"
import { chatApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { ChatMessage as ChatMessageType } from "@/types"

const SUGGESTION_ICONS = {
  compass: Compass,
  book: BookOpen,
  sparkles: Sparkles,
  branch: GitBranch,
  redo: RotateCcw,
  note: StickyNote,
  chart: ChartNoAxesColumnIncreasing,
  calendar: CalendarDays,
  sliders: SlidersHorizontal,
}

const HEADER_ACTION_CLASS =
  "flex size-11 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors focus-ring hover:bg-hover-soft hover:text-ink disabled:opacity-45 md:size-7"

function useRouteTinaLabel() {
  const { pathname } = useLocation()
  const { tinaContextPath, tinaContextLabel } = useUI()
  return tinaContextPath === pathname ? tinaContextLabel : null
}

function TinaRailBody({
  onClose,
  compactHeader = false,
}: {
  onClose: () => void
  compactHeader?: boolean
}) {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const tinaContextLabel = useRouteTinaLabel()
  const {
    tinaContextKind,
    tinaPendingPrompt,
    consumeTinaPrompt,
    tinaCameraPending,
    consumeTinaCamera,
  } = useUI()
  const { messages, busy, sessionId, send, updateMessage, startNew, loadSession, skills } = useTinaChat()
  const attachments = useImageAttachments()
  const [input, setInput] = useState("")
  const [historyOpen, setHistoryOpen] = useState(false)
  const [history, setHistory] = useState<TinaSessionItem[] | "loading" | "error">("loading")
  const [sessionActionPending, setSessionActionPending] = useState(false)
  const historyId = useId()
  const scrollRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const conversationLocked = busy || sessionActionPending || attachments.uploading
  const suggestions = getTinaSuggestions(pathname, tinaContextLabel, tinaContextKind)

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

  const emptyScene = messages.length === 0 ? suggestions.key : null
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = messages.length === 0 ? 0 : el.scrollHeight
  }, [messages, emptyScene])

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
    <section aria-label="Tina 对话" className={cn("flex h-full min-h-0 flex-col", compactHeader ? "bg-transparent" : "bg-surface")}>
      <AiRailHeader className={compactHeader ? "justify-end" : "justify-between"}>
        {!compactHeader && (
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-[14.5px] font-semibold tracking-[-0.01em] text-ink">Tina</span>
            {messages.length > 0 && tinaContextLabel && (
              <span className="truncate rounded-full bg-sea-subtle px-2.5 py-0.5 text-[11.5px] font-medium text-sea">
                {tinaContextLabel}
              </span>
            )}
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1">
          {!compactHeader && <AiRailSwapButton />}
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
      </AiRailHeader>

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
          <div key={suggestions.key} className="animate-context-fade flex min-h-full flex-col justify-center py-6 pb-12">
            <div>
              <span className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-sea-subtle px-2.5 py-0.5 text-[11.5px] font-medium text-sea">
                <Sparkles aria-hidden className="size-3 shrink-0" />
                <span className="truncate" title={suggestions.badge}>{suggestions.badge}</span>
              </span>
              <h2 className="mt-3 text-[16px] font-semibold tracking-[-0.015em] text-ink">{suggestions.headline}</h2>
              <p className="mt-1 text-[12.5px] leading-relaxed text-ink-soft">{suggestions.subtitle}</p>
            </div>
            <div className="mt-5 divide-y divide-line-light border-y border-line-light">
              {suggestions.items.map((item) => {
                const Icon = SUGGESTION_ICONS[item.icon]
                return (
                  <div key={item.id}>
                    <button
                      type="button"
                      disabled={conversationLocked}
                      onClick={() => void send(item.prompt, [])}
                      className="group -mx-2 flex w-full items-start gap-3 rounded-[10px] px-2 py-3 text-left transition-[background-color,transform] [transition-duration:var(--dur-micro)] ease-out-snappy can-hover:hover:bg-hover-soft active:scale-[0.985] motion-reduce:active:scale-100 disabled:opacity-45 focus-ring"
                    >
                      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-[8px] bg-sea-subtle text-sea">
                        <Icon aria-hidden className="size-3.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[15.5px] font-medium leading-snug text-ink md:text-[13.5px]">{item.title}</span>
                        <span className="mt-0.5 block text-[13px] leading-relaxed text-ink-soft md:text-[11.5px]">{item.detail}</span>
                      </span>
                      <ArrowUpRight aria-hidden className="mt-1 size-3.5 shrink-0 -translate-x-1 text-sea opacity-0 transition-[opacity,transform] [transition-duration:var(--dur-micro)] ease-out-snappy group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100" />
                    </button>
                  </div>
                )
              })}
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

      <AiComposer skills={skills} value={input} onChange={setInput} onSend={handleSubmit}
        disabled={conversationLocked} attachments={attachments} placeholder="追问这一步…"
        className="px-5 pb-5 pt-2" />
    </section>
  )
}

/**
 * 全局上下文 Tina 伴读栏：
 * - 桌面和平板（md+）：左右可切换、宽度可调的发丝线分隔常驻栏
 * - 移动端（<md）：原生 Apple iOS 26 圆角底部 BottomSheet
 */
export function TinaCompanionRail() {
  const { tinaOpen, setTinaOpen, aiRailSide } = useUI()
  const tinaContextLabel = useRouteTinaLabel()
  const rail = useResizableRailWidth({ storageKey: "zhishi.tina.railWidth", maxWidth: 600, minMainWidth: 400 })
  const { containerRef } = rail
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 768px)").matches : true,
  )
  const [hasOpenedDesktop, setHasOpenedDesktop] = useState(false)

  const railRef = useRef<HTMLElement>(null)
  const setRailRef = useCallback((node: HTMLElement | null) => {
    railRef.current = node
    containerRef(node?.parentElement ?? null)
  }, [containerRef])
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
    const mq = window.matchMedia("(min-width: 768px)")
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
    <AiRailShell
      railRef={setRailRef}
      open={tinaOpen}
      testId="tina-companion-rail"
      width={rail.width}
      dragging={rail.dragging}
      resizeHandle={<RailResizeHandle rail={rail} side={aiRailSide} />}
    >
      {hasOpenedDesktop && <TinaRailBody onClose={() => setTinaOpen(false)} />}
    </AiRailShell>
  )
}
