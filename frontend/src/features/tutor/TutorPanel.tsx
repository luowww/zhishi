import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react"
import { ArrowUp, ChevronDown, ChevronRight, Loader2, X } from "lucide-react"
import { tutorApi } from "@/lib/api"
import type { TutorMessage, TutorSession } from "@/types"
import {
  AttachMenuButton,
  AttachmentThumbnails,
  MessageImages,
} from "@/components/blocks/ImageAttachments"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import {
  MarkdownWithMath,
  markdownProseClass,
  markdownProseInvertClass,
} from "@/components/blocks/MarkdownWithMath"
import { ThinkingLabel, ThinkingPeek } from "@/components/blocks/ThinkingLabel"
import { StreamingInk } from "@/components/blocks/StreamingInk"
import { cn } from "@/lib/utils"
import { isPlainEnterSubmit, syncTextareaHeight } from "@/lib/sanitizeHtml"
import { humanizeError, humanizeStreamErrorText } from "@/lib/errors"
import { InlineErrorCard } from "@/components/blocks/InlineErrorCard"

const SCROLL_BOTTOM_THRESHOLD = 48

function ReasoningBlock({ content, active = false }: { content: string; active?: boolean }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 text-caption text-ink-tertiary hover:text-ink-secondary transition-colors"
      >
        {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        <ThinkingLabel active={active} />
      </button>
      {/* 折叠着也在"想"的时候，下一行跟一条最新思考内容 */}
      {active && !open && <ThinkingPeek content={content} className="mt-0.5" />}
      {open && (
        <div className="mt-1 p-2 rounded bg-ink-tertiary/5 border border-line-soft text-small text-ink-soft leading-relaxed">
          {content}
        </div>
      )}
    </div>
  )
}

function TutorMessageBody({
  content,
  reasoningContent,
  role,
  isStreamingPlaceholder,
}: {
  content: string
  reasoningContent?: string
  role: TutorMessage["role"]
  isStreamingPlaceholder?: boolean
}) {
  if (!content && !reasoningContent) {
    return <span>{isStreamingPlaceholder ? "..." : ""}</span>
  }

  return (
    <>
      {reasoningContent && (
        <ReasoningBlock content={reasoningContent} active={Boolean(isStreamingPlaceholder && !content)} />
      )}
      {content ? (
        isStreamingPlaceholder ? (
          // 与聊天页保持一致：流式期间用纯文本 + 末尾墨迹渐显 + 闪烁光标，流完再换回 markdown
          <>
            <StreamingInk text={content} />
            <span className="stream-caret" aria-hidden />
          </>
        ) : role === "assistant" && humanizeStreamErrorText(content) ? (
          (() => {
            const err = humanizeStreamErrorText(content)!
            return <InlineErrorCard message={err.message} action={err.action} compact />
          })()
        ) : (
          <MarkdownWithMath
            proseClass={role === "user" ? markdownProseInvertClass : markdownProseClass}
          >
            {content}
          </MarkdownWithMath>
        )
      ) : isStreamingPlaceholder ? (
        <span>...</span>
      ) : null}
    </>
  )
}

export interface TutorPanelHandle {
  sendMessage: (text: string) => void
}

interface TutorPanelProps {
  questionId: string
  quizSessionId?: string
  onClose?: () => void
  className?: string
}

export const TutorPanel = forwardRef<TutorPanelHandle, TutorPanelProps>(function TutorPanel(
  { questionId, quizSessionId, onClose, className },
  ref,
) {
  const [session, setSession] = useState<TutorSession | null>(null)
  const [messages, setMessages] = useState<TutorMessage[]>([])
  const [input, setInput] = useState("")
  const attachments = useImageAttachments()
  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const userScrolledUpRef = useRef(false)
  const pendingMessageRef = useRef<string | null>(null)
  const sessionRef = useRef<TutorSession | null>(null)
  const sendingRef = useRef(false)

  useEffect(() => {
    syncTextareaHeight(inputRef.current, 140)
  }, [input])

  const isAtBottom = () => {
    const el = scrollContainerRef.current
    if (!el) return true
    return el.scrollHeight - el.scrollTop - el.clientHeight <= SCROLL_BOTTOM_THRESHOLD
  }

  const scrollToBottom = (behavior: ScrollBehavior = "auto") => {
    messagesEndRef.current?.scrollIntoView({ behavior, block: "end" })
  }

  const handleScroll = () => {
    userScrolledUpRef.current = !isAtBottom()
  }

  useEffect(() => {
    if (!userScrolledUpRef.current) {
      scrollToBottom(sending ? "auto" : "smooth")
    }
  }, [messages, sending])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    const createTutorSession = async () => {
      try {
        return await tutorApi.createSession({
          question_id: questionId,
          quiz_session_id: quizSessionId,
        })
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : ""
        if (quizSessionId && msg.includes("刷题会话不存在")) {
          return tutorApi.createSession({ question_id: questionId })
        }
        throw err
      }
    }

    createTutorSession()
      .then((res) => {
        if (cancelled) return
        const s = res as unknown as TutorSession
        setSession(s)
        setMessages(s.messages || [])
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message || "无法创建辅导会话")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [questionId, quizSessionId])

  const sendText = useCallback(async (text: string, attachIds: string[] = []) => {
    const trimmed = text.trim()
    const activeSession = sessionRef.current
    if ((!trimmed && attachIds.length === 0) || !activeSession || sendingRef.current) return

    sendingRef.current = true
    setSending(true)

    const userMsg: TutorMessage = {
      role: "user",
      content: trimmed,
      attachments: attachIds.length ? attachIds : undefined,
      created_at: new Date().toISOString(),
    }
    setMessages((prev) => [...prev, userMsg])
    setInput("")

    const assistantMsg: TutorMessage = { role: "assistant", content: "", created_at: new Date().toISOString() }
    setMessages((prev) => [...prev, assistantMsg])

    try {
      let reasoningBuffer = ""
      await tutorApi.sendMessageStream(activeSession.id, trimmed, (chunk) => {
        if (typeof chunk.content === "string") {
          setMessages((prev) => {
            const next = [...prev]
            const last = next[next.length - 1]
            if (last?.role === "assistant") {
              next[next.length - 1] = { ...last, content: last.content + chunk.content }
            }
            return next
          })
        }
        if (chunk.reasoning_content) {
          reasoningBuffer += chunk.reasoning_content
          setMessages((prev) => {
            const next = [...prev]
            const last = next[next.length - 1]
            if (last?.role === "assistant") {
              next[next.length - 1] = { ...last, reasoning_content: reasoningBuffer }
            }
            return next
          })
        }
      }, attachIds)
    } catch (err: unknown) {
      const h = humanizeError(err, { context: "chat" })
      setMessages((prev) => {
        const next = [...prev]
        const last = next[next.length - 1]
        if (last?.role === "assistant" && !last.content) {
          next[next.length - 1] = { ...last, content: `发送失败：${h.message}` }
        }
        return next
      })
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [])

  useEffect(() => {
    sessionRef.current = session
  }, [session])

  useEffect(() => {
    sendingRef.current = sending
  }, [sending])

  useEffect(() => {
    if (!session || loading || !pendingMessageRef.current) return
    const text = pendingMessageRef.current
    pendingMessageRef.current = null
    void sendText(text)
  }, [session, loading, sendText])

  useImperativeHandle(ref, () => ({
    sendMessage: (text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return
      setInput(trimmed)
      if (!sessionRef.current || loading || sendingRef.current) {
        pendingMessageRef.current = trimmed
        return
      }
      void sendText(trimmed)
    },
  }), [loading, sendText])

  const handleSend = () => {
    if (sendingRef.current || loading || !!error || attachments.uploading || !sessionRef.current) return
    const ids = attachments.ids
    if (!input.trim() && ids.length === 0) return
    attachments.clear()
    void sendText(input, ids)
  }

  return (
    <div
      className={cn(
        "flex flex-col h-full min-h-0 overflow-hidden bg-surface border border-line-light rounded-workspace",
        className,
      )}
    >
      <div className="flex h-[54px] items-center gap-2 px-5 border-b border-line-light shrink-0">
        <div className="flex-1 min-w-0 text-[14.5px] font-semibold tracking-[-0.01em] text-ink">
          Tina 辅导
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-md flex items-center justify-center text-ink-soft hover:text-ink hover:bg-hover-soft transition-colors"
            aria-label="收起辅导"
          >
            <X className="w-4 h-4" strokeWidth={1.8} />
          </button>
        )}
      </div>

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="ios-scroll flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-5 text-[14px] leading-[1.78] select-text"
      >
        {loading ? (
          <div className="flex items-center justify-center py-8 text-ink-soft gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span className="text-[13.5px]">准备辅导中…</span>
          </div>
        ) : error ? (
          <div className="text-[13.5px] text-danger">{error}</div>
        ) : messages.length === 0 ? (
          <div className="text-[13px] text-ink-disabled py-4 leading-relaxed">
            说说哪一步卡住了，Tina 会结合本题思路带你定位前置断点。
          </div>
        ) : (
          messages.map((m, i) => (
            <div
              key={i}
              className={cn(
                m.role === "user" ? "flex justify-end" : "text-ink",
              )}
            >
              {m.role === "user" ? (
                <div className="max-w-[88%] rounded-2xl bg-surface-subtle px-3.5 py-2 text-[13.5px] text-ink">
                  {m.attachments && m.attachments.length > 0 && (
                    <MessageImages ids={m.attachments} className="mb-2" />
                  )}
                  <TutorMessageBody
                    content={m.content}
                    reasoningContent={m.reasoning_content}
                    role={m.role}
                    isStreamingPlaceholder={false}
                  />
                </div>
              ) : (
                <div className="min-w-0 text-ink">
                  <TutorMessageBody
                    content={m.content}
                    reasoningContent={m.reasoning_content}
                    role={m.role}
                    isStreamingPlaceholder={sending && i === messages.length - 1 && m.role === "assistant"}
                  />
                </div>
              )}
            </div>
          ))
        )}
        <div ref={messagesEndRef} aria-hidden />
      </div>

      <div className="px-4 py-3 border-t border-line-light shrink-0 space-y-2">
        {attachments.error && <div className="text-small text-danger">{attachments.error}</div>}
        <div className="rounded-[23px] border border-line bg-surface focus-within:border-line-strong transition-colors">
          {attachments.items.length > 0 && (
            <AttachmentThumbnails items={attachments.items} onRemove={attachments.remove} className="px-4 pt-3" />
          )}
          <div className="flex items-end gap-2.5 p-2">
            <AttachMenuButton
              onFiles={attachments.addFiles}
              disabled={loading || !!error || sending || attachments.uploading}
            />
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => {
                setInput(e.target.value)
                syncTextareaHeight(e.currentTarget, 140)
              }}
              onPaste={(e) => {
                const files = e.clipboardData?.files
                if (files?.length && Array.from(files).some((f) => f.type.startsWith("image/"))) {
                  e.preventDefault()
                  void attachments.addFiles(files)
                }
              }}
              onKeyDown={(e) => {
                if (isPlainEnterSubmit(e)) {
                  e.preventDefault()
                  handleSend()
                }
              }}
              placeholder="输入你的疑问…（可粘贴或添加图片）"
              rows={1}
              disabled={loading || !!error || sending}
              style={{ overflowY: "hidden" }}
              className="flex-1 min-h-[36px] max-h-[140px] resize-none bg-transparent py-1.5 text-[15px] text-ink placeholder:text-ink-disabled focus:outline-none leading-6"
            />
            <button
              type="button"
              onClick={handleSend}
              disabled={
                (!input.trim() && attachments.ids.length === 0) ||
                loading ||
                !!error ||
                sending ||
                attachments.uploading
              }
              aria-label="发送"
              className={cn(
                "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-fine focus-ring active:scale-[0.96]",
                (input.trim() || attachments.ids.length > 0) &&
                  !loading &&
                  !error &&
                  !sending &&
                  !attachments.uploading
                  ? "bg-action text-action-foreground can-hover:hover:bg-action-hover"
                  : "bg-paper-2/90 text-ink-disabled cursor-not-allowed",
              )}
            >
              <ArrowUp className="h-[18px] w-[18px]" strokeWidth={2} />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
})
