import { useEffect, useRef, useState } from "react"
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

const SIDEBAR_WIDTH = 380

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
      aria-hidden={!open}
      className={cn(
        "shrink-0 bg-paper flex flex-col overflow-hidden transition-[width] duration-300",
        open ? "border-l border-line" : "border-l-0",
        // 手机：做成覆盖层（与 ChatCitationSidebar 同一范式）。作为 flex 兄弟它会挤压正文，
        // 并让整页横向滚动；inline style 里的宽度用 !important 覆盖掉。
        open &&
          "max-lg:fixed max-lg:inset-y-0 max-lg:right-0 max-lg:z-[70] max-lg:!w-[88%] max-lg:max-w-[380px] max-lg:shadow-xl max-lg:pt-[env(safe-area-inset-top)] max-lg:pb-[env(safe-area-inset-bottom)]",
      )}
      style={{ width: open ? `min(${SIDEBAR_WIDTH}px, 65vw)` : 0 }}
      role="dialog"
      aria-label="阅读助手"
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
          <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto scroll-thin p-3 space-y-2.5 bg-paper">
            {loading ? (
              <div className="flex items-center justify-center py-8 text-caption text-ink-disabled gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> 加载对话记录…
              </div>
            ) : messages.length === 0 ? (
              <div className="text-caption text-ink-disabled text-center py-8 leading-relaxed">
                本页有不懂的地方？直接问我。
                <br />
                对话记录会按这本书自动保存。
              </div>
            ) : (
              messages.map((m, i) => {
                if (m.role !== "assistant") {
                  return (
                    <div key={i} className="flex justify-end">
                      <div className="max-w-[85%] rounded-lg px-3 py-2 text-small leading-relaxed whitespace-pre-wrap bg-ink text-paper rounded-br-sm">
                        {m.content}
                      </div>
                    </div>
                  )
                }
                const isStreaming = streamingId != null && i === messages.length - 1
                return (
                  <div key={i} className="space-y-1">
                    <div className="flex justify-start">
                      <div
                        className={cn(
                          "max-w-[85%] rounded-lg px-3 py-2 text-small leading-relaxed bg-paper-2 border border-line-light rounded-bl-sm",
                          m.content === "" && isStreaming && "min-h-[2rem]"
                        )}
                      >
                        {m.content ? (
                          !isStreaming && humanizeStreamErrorText(m.content) ? (
                            (() => {
                              const err = humanizeStreamErrorText(m.content)!
                              return <InlineErrorCard message={err.message} action={err.action} compact />
                            })()
                          ) : (
                            <div className="text-body text-ink leading-relaxed">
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
                    </div>
                    {m.content && !isStreaming && onSaveTip && (
                      <div className="flex justify-start pl-1">
                        <button
                          type="button"
                          onClick={() =>
                            onSaveTip(m.content, `《${docName}》AI · 第 ${pageNumber ?? "—"} 页`)
                          }
                          className="inline-flex items-center gap-1 text-caption text-sea hover:underline"
                        >
                          <StickyNote className="w-3 h-3" strokeWidth={2} />
                          tip 到笔记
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
          <div className="border-t border-line bg-paper px-3 py-2.5 shrink-0">
            <div className="rounded-[28px] border border-line bg-surface shadow-xs focus-within:border-line-strong focus-within:shadow-card transition-fine">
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
              return (
                <button
                  key={tip.id}
                  type="button"
                  onClick={() => {
                    // 题目感想：直接跳到那道题；普通 tip：跳到对应页
                    if (tip.question_id) {
                      onOpenChange(false)
                      navigate(`/quiz/question/${tip.question_id}`)
                      return
                    }
                    if (page != null) onJumpToPage?.(page)
                  }}
                  className={cn(
                    "w-full text-left rounded-lg border border-line-light bg-paper-2 px-3 py-2.5 space-y-1.5 transition-colors",
                    page != null || tip.question_id
                      ? "hover:border-sea/40 hover:bg-paper"
                      : "cursor-default"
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
                </button>
              )
            })
          )}
        </div>
      )}
    </aside>
  )
}
