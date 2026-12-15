import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { ArrowUp, Bot, FileText, Loader2, StickyNote, X } from "lucide-react"
import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { companionApi, documentImageBase, notesApi, type CompanionMessage, type NoteItem } from "@/lib/api"
import { cn } from "@/lib/utils"
import { isPlainEnterSubmit, syncTextareaHeight } from "@/lib/sanitizeHtml"
import { humanizeError, humanizeStreamErrorText } from "@/lib/errors"
import { InlineErrorCard } from "@/components/blocks/InlineErrorCard"

export type AssistTab = "ai" | "tip"

interface ReadingAssistSidebarProps {
  docId: string
  docName: string
  pageNumber: number | null
  pageContent: string
  open: boolean
  tab: AssistTab
  onOpenChange: (open: boolean) => void
  onTabChange: (tab: AssistTab) => void
  onSaveTip?: (content: string, title?: string) => void
  onJumpToPage?: (page: number) => void
  tipRefreshKey?: number
}

export function ReadingAssistSidebar({
  docId,
  docName,
  pageNumber,
  pageContent,
  open,
  tab,
  onOpenChange,
  onTabChange,
  onSaveTip,
  onJumpToPage,
  tipRefreshKey = 0,
}: ReadingAssistSidebarProps) {
  const navigate = useNavigate()
  const [messages, setMessages] = useState<CompanionMessage[]>([])
  const [input, setInput] = useState("")
  const [loading, setLoading] = useState(false)
  const [streamingId, setStreamingId] = useState<string | null>(null)
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [tips, setTips] = useState<NoteItem[]>([])
  const [tipsLoading, setTipsLoading] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const loadIdRef = useRef<string>("")

  const railRef = useRef<HTMLElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useLayoutEffect(() => {
    const rail = railRef.current
    if (!rail) return
    const activeElement = document.activeElement
    if (open) {
      if (activeElement instanceof HTMLElement && !rail.contains(activeElement)) {
        previousFocusRef.current = activeElement
      }
    } else if (activeElement instanceof HTMLElement && rail.contains(activeElement)) {
      const previousFocus = previousFocusRef.current
      if (previousFocus?.isConnected) previousFocus.focus()
      if (rail.contains(document.activeElement)) activeElement.blur()
    }
    rail.toggleAttribute("inert", !open)
    rail.setAttribute("aria-hidden", String(!open))
  }, [open])

  useEffect(() => {
    syncTextareaHeight(inputRef.current, 120)
  }, [input])

  useEffect(() => {
    if (!open || tab !== "ai" || historyLoaded) return
    let cancelled = false
    const loadId = docId
    loadIdRef.current = loadId
    setLoading(true)
    companionApi
      .getHistory(docId)
      .then((res) => {
        if (cancelled || loadIdRef.current !== loadId) return
        setMessages(res.messages || [])
        setHistoryLoaded(true)
      })
      .catch(() => {
        if (!cancelled) {
          setMessages([])
          setHistoryLoaded(true)
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, tab, docId, historyLoaded])

  useEffect(() => {
    setMessages([])
    setHistoryLoaded(false)
    setStreamingId(null)
  }, [docId])

  useEffect(() => {
    if (!open || tab !== "tip") return
    let cancelled = false
    void (async () => {
      setTipsLoading(true)
      try {
        const res = await notesApi.listTips(docId)
        if (!cancelled) setTips(res.notes || [])
      } catch {
        if (!cancelled) setTips([])
      } finally {
        if (!cancelled) setTipsLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [docId, open, tab, tipRefreshKey])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" })
  }, [messages, streamingId])

  const send = async () => {
    const text = input.trim()
    if (!text || streamingId || !open) return

    const userMsg: CompanionMessage = { role: "user", content: text, created_at: new Date().toISOString() }
    setMessages((prev) => [...prev, userMsg, { role: "assistant", content: "", created_at: new Date().toISOString() }])
    setInput("")
    setStreamingId(`a-${Date.now()}`)

    try {
      await companionApi.sendStream({
        document_id: docId,
        content: text,
        page_number: pageNumber,
        page_content: pageContent,
        onChunk: (chunk) => {
          if (typeof chunk.content === "string") {
            setMessages((prev) =>
              prev.map((m) =>
                m.role === "assistant" && prev.indexOf(m) === prev.length - 1
                  ? { ...m, content: m.content + chunk.content }
                  : m
              )
            )
          }
          if (Array.isArray(chunk.citations) && chunk.citations.length > 0) {
            setMessages((prev) =>
              prev.map((m) =>
                m.role === "assistant" && prev.indexOf(m) === prev.length - 1
                  ? { ...m, citations: chunk.citations as CompanionMessage["citations"] }
                  : m
              )
            )
          }
        },
      })
    } catch (err) {
      const h = humanizeError(err, { context: "chat" })
      setMessages((prev) =>
        prev.map((m) =>
          m.role === "assistant" && prev.indexOf(m) === prev.length - 1
            ? { ...m, content: `发送失败：${h.message}` }
            : m
        )
      )
    } finally {
      setStreamingId(null)
    }
  }

  const parsePage = (note: NoteItem): number | null => {
    if (typeof note.page_number === "number") return note.page_number
    const m = /第\s*(\d+)\s*页/.exec(note.title || "")
    return m ? Number(m[1]) : null
  }

  return (
    <aside
      ref={railRef}
      className={cn(
        "flex shrink-0 overflow-hidden bg-paper transition-[width,border-color] ease-fluid",
        "max-lg:fixed max-lg:inset-y-0 max-lg:right-0 max-lg:z-[70] max-lg:pt-[env(safe-area-inset-top)] max-lg:pb-[env(safe-area-inset-bottom)]",
        open
          ? "w-[380px] border-l border-line-light [transition-duration:var(--dur-panel-open)] max-lg:w-[min(88vw,380px)] max-lg:shadow-xl"
          : "pointer-events-none w-0 border-l-0 border-transparent [transition-duration:var(--dur-panel-close)]",
      )}
      role="dialog"
      aria-label="阅读助手"
    >
      <div
        className={cn(
          "motion-rail-content flex h-full w-[380px] shrink-0 flex-col transition-[transform,opacity] ease-fluid max-lg:w-[min(88vw,380px)]",
          open ? "translate-x-0 opacity-100 [transition-duration:220ms]" : "translate-x-[14px] opacity-0 [transition-duration:130ms]",
        )}
      >
        <div className="flex items-center gap-1 px-2 h-12 border-b border-line shrink-0">
          <div className="flex flex-1 min-w-0 rounded-lg bg-paper-2 p-0.5">
            <button
              type="button"
              onClick={() => onTabChange("ai")}
              className={cn(
                "flex-1 h-8 rounded-md text-caption font-medium inline-flex items-center justify-center gap-1 transition-colors",
                tab === "ai" ? "bg-paper text-ink shadow-xs" : "text-ink-soft hover:text-ink"
              )}
            >
              <Bot className="w-3.5 h-3.5" strokeWidth={2} />
              AI
            </button>
            <button
              type="button"
              onClick={() => onTabChange("tip")}
              className={cn(
                "flex-1 h-8 rounded-md text-caption font-medium inline-flex items-center justify-center gap-1 transition-colors",
                tab === "tip" ? "bg-paper text-ink shadow-xs" : "text-ink-soft hover:text-ink"
              )}
            >
              <FileText className="w-3.5 h-3.5" strokeWidth={2} />
              Tip
            </button>
          </div>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="w-8 h-8 rounded-md flex items-center justify-center text-ink-disabled hover:text-ink hover:bg-paper-2 transition-colors shrink-0"
            aria-label="关闭侧栏"
          >
            <X className="w-4 h-4" strokeWidth={2} />
          </button>
        </div>

        {tab === "ai" ? (
          <>
            <div className="px-3 py-1.5 border-b border-line-light shrink-0">
              <div className="text-caption text-ink-disabled truncate">
                《{docName}》{pageNumber != null ? `· 第 ${pageNumber} 页` : ""} · 对话按书保存
              </div>
            </div>
            <div ref={scrollRef} className="ios-scroll flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-5 bg-surface text-[14px] leading-[1.78]">
              {loading ? (
                <div className="flex items-center justify-center py-8 text-caption text-ink-disabled gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> 加载对话记录…
                </div>
              ) : messages.length === 0 ? (
                <div className="text-[13px] text-ink-disabled py-6 leading-relaxed">
                  本页有不懂的地方？直接问 Tina，对话记录会按这本书自动保存。
                </div>
              ) : (
                messages.map((m, i) => {
                  if (m.role !== "assistant") {
                    return (
                      <div key={i} className="flex justify-end">
                        <div className="max-w-[88%] rounded-2xl bg-surface-subtle px-3.5 py-2 text-[13.5px] leading-relaxed whitespace-pre-wrap text-ink">
                          {m.content}
                        </div>
                      </div>
                    )
                  }
                  const isStreaming = streamingId != null && i === messages.length - 1
                  return (
                    <div key={i} className="space-y-1.5">
                      <div className={cn("min-w-0 text-ink", m.content === "" && isStreaming && "min-h-[1.5rem]")}>
                        {m.content ? (
                          !isStreaming && humanizeStreamErrorText(m.content) ? (
                            (() => {
                              const err = humanizeStreamErrorText(m.content)!
                              return <InlineErrorCard message={err.message} action={err.action} compact />
                            })()
                          ) : (
                            <div className="text-[14px] text-ink leading-[1.78]">
                              <MarkdownWithMath className="prose prose-sm max-w-none prose-p:my-1 prose-p:text-inherit prose-headings:text-inherit prose-strong:text-inherit">
                                {m.content}
                              </MarkdownWithMath>
                            </div>
                          )
                        ) : isStreaming ? (
                          ""
                        ) : (
                          "（暂无回复）"
                        )}
                        {isStreaming && (
                          <span className="inline-block w-1.5 h-3.5 bg-sea align-text-bottom ml-0.5 animate-pulse" />
                        )}
                      </div>
                      {m.content && !isStreaming && onSaveTip && (
                        <div className="flex justify-start">
                          <button
                            type="button"
                            onClick={() =>
                              onSaveTip(m.content, `《${docName}》AI · 第 ${pageNumber ?? "—"} 页`)
                            }
                            className="inline-flex items-center gap-1 text-caption text-sea hover:underline"
                          >
                            <StickyNote className="w-3 h-3" strokeWidth={2} />
                            存为笔记 Tip
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })
              )}
              {streamingId && (
                <div className="flex justify-end">
                  <span className="inline-flex items-center gap-1 text-caption text-ink-disabled">
                    <Loader2 className="w-3 h-3 animate-spin" /> 正在回答…
                  </span>
                </div>
              )}
            </div>
            <div className="border-t border-line-light bg-surface px-4 py-3 shrink-0">
              <div className="rounded-[23px] border border-line bg-surface focus-within:border-line-strong transition-colors">
                <div className="flex items-end gap-2 pl-4 pr-2 py-1.5">
                  <textarea
                    ref={inputRef}
                    value={input}
                    onChange={(e) => {
                      setInput(e.target.value)
                      syncTextareaHeight(e.currentTarget, 120)
                    }}
                    onKeyDown={(e) => {
                      if (isPlainEnterSubmit(e)) {
                        e.preventDefault()
                        void send()
                      }
                    }}
                    rows={1}
                    style={{ overflowY: "hidden" }}
                    placeholder="围绕本页提问…"
                    className="flex-1 min-h-[36px] max-h-[120px] resize-none bg-transparent py-1.5 text-small text-ink placeholder:text-ink-disabled focus:outline-none leading-6"
                  />
                  <button
                    type="button"
                    onClick={() => void send()}
                    disabled={!input.trim() || !!streamingId}
                    className={cn(
                      "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-fine focus-ring active:scale-[0.96]",
                      input.trim() && !streamingId
                        ? "bg-action text-action-foreground can-hover:hover:bg-action-hover"
                        : "bg-paper-2/90 text-ink-disabled cursor-not-allowed",
                    )}
                    aria-label="发送"
                  >
                    <ArrowUp className="h-[18px] w-[18px]" strokeWidth={2} />
                  </button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex-1 min-h-0 overflow-y-auto scroll-thin p-3 space-y-2.5">
            {tipsLoading ? (
              <div className="flex items-center justify-center py-8 text-caption text-ink-disabled gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> 加载 tip…
              </div>
            ) : tips.length === 0 ? (
              <div className="text-caption text-ink-disabled text-center py-10 leading-relaxed">
                还没有 tip。
                <br />
                在正文划选文字、点选插图，或把 AI 回答 tip 进来。
              </div>
            ) : (
              tips.map((tip) => {
                const page = parsePage(tip)
                const tipDocId = tip.document_id || docId
                const brief = tip.question
                const canNavigate = Boolean(tip.question_id || (page != null && onJumpToPage))
                const TipCard = canNavigate ? "button" : "article"
                return (
                  <TipCard
                    key={tip.id}
                    type={canNavigate ? "button" : undefined}
                    onClick={canNavigate ? () => {
                      // 题目感想：直接跳到那道题；普通 tip：跳到对应页
                      if (tip.question_id) {
                        onOpenChange(false)
                        navigate(`/quiz/question/${tip.question_id}`)
                        return
                      }
                      if (page != null) onJumpToPage?.(page)
                    } : undefined}
                    className={cn(
                      "w-full text-left rounded-lg border border-line-light bg-paper-2 px-3 py-2.5 space-y-1.5 transition-colors",
                      canNavigate && "hover:border-sea/40 hover:bg-paper"
                    )}
                  >
                    {/* 题目感想类 tip：上面是题目 */}
                    {brief?.stem ? (
                      <div
                        className="rounded-md border border-line-light bg-paper px-2 py-1.5 text-caption text-ink-soft max-h-24 overflow-hidden [&_img]:max-h-16 [&_img]:rounded-md [&_p]:my-0.5"
                        data-no-tip
                      >
                        <MarkdownWithMath
                          proseClass="prose prose-sm max-w-none text-ink-soft"
                          imageBaseUrl={tipDocId ? documentImageBase(tipDocId) : undefined}
                        >
                          {brief.stem}
                        </MarkdownWithMath>
                      </div>
                    ) : null}

                    <div className="flex items-center gap-2">
                      <span className="text-caption font-medium text-sea shrink-0">
                        第 {page ?? "—"} 页
                      </span>
                      <span className="text-small font-medium text-ink truncate flex-1">{tip.title}</span>
                    </div>

                    {/* 下面是感想 */}
                    <div
                      className="text-caption text-ink-soft leading-relaxed max-h-28 overflow-hidden [&_img]:max-h-16 [&_img]:rounded-md [&_img]:my-1 [&_p]:my-0.5"
                      data-no-tip
                    >
                      <MarkdownWithMath
                        proseClass="prose prose-sm max-w-none text-ink-soft"
                        imageBaseUrl={tipDocId ? documentImageBase(tipDocId) : undefined}
                      >
                        {tip.content_md || ""}
                      </MarkdownWithMath>
                    </div>

                    {tip.tags && tip.tags.length > 0 ? (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {tip.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full bg-surface px-1.5 py-0.5 text-[11px] text-ink-tertiary border border-line-light"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </TipCard>
                )
              })
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
