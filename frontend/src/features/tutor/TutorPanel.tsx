import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react"
import { ChevronDown, ChevronRight, Loader2, Send, X } from "lucide-react"
import { tutorApi } from "@/lib/api"
import type { TutorMessage, TutorSession } from "@/types"
import { Button } from "@/components/ui/button"
import {
  AttachImageButton,
  AttachmentThumbnails,
  CaptureImageButton,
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
  const userScrolledUpRef = useRef(false)
  const pendingMessageRef = useRef<string | null>(null)
  const sessionRef = useRef<TutorSession | null>(null)
  const sendingRef = useRef(false)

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
    if (sendingRef.current) return
    const ids = attachments.ids
    if (!input.trim() && ids.length === 0) return
    attachments.clear()
    void sendText(input, ids)
  }

  return (
    <div
      className={cn(
        "flex flex-col h-full min-h-0 overflow-hidden bg-surface border border-line-soft rounded-lg",
        className,
      )}
    >
      <div className="flex items-center gap-2 px-4 py-3 border-b border-line-soft shrink-0">
        <div className="flex-1 min-w-0 text-card-title font-semibold text-ink-primary">
          AI辅导
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-md flex items-center justify-center text-ink-tertiary hover:text-ink-primary hover:bg-surface-soft"
          >
            <X className="w-4 h-4" strokeWidth={2} />
          </button>
        )}
      </div>

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto scroll-thin p-4 space-y-3"
      >
        {loading ? (
          <div className="flex items-center justify-center py-8 text-ink-tertiary gap-2">
            <Loader2 className="w-5 h-5 animate-spin" />
            <span className="text-body">准备辅导中...</span>
          </div>
        ) : error ? (
          <div className="text-body text-danger">{error}</div>
        ) : messages.length === 0 ? (
          <div className="text-small text-ink-tertiary text-center py-6">
            说说哪里不懂，AI 辅导会结合原文引导你思考
          </div>
        ) : (
          messages.map((m, i) => (
            <div
              key={i}
              className={cn(
                "text-body leading-relaxed",
                m.role === "user"
                  ? "flex justify-end"
                  : "flex mr-2"
              )}
            >
              <div
                className={cn(
                  "rounded-lg px-3 py-2 max-w-[85%]",
                  m.role === "user"
                    ? "bg-action text-white dark:bg-paper-2 dark:text-ink dark:border dark:border-line rounded-tr-xs shadow-xs"
                    : "bg-surface border border-line-soft text-ink-primary rounded-tl-xs"
                )}
              >
                {m.role === "user" && m.attachments && m.attachments.length > 0 && (
                  <MessageImages ids={m.attachments} className="mb-2" />
                )}
                <TutorMessageBody
                  content={m.content}
                  reasoningContent={m.reasoning_content}
                  role={m.role}
                  isStreamingPlaceholder={sending && i === messages.length - 1 && m.role === "assistant"}
                />
              </div>
            </div>
          ))
        )}
        <div ref={messagesEndRef} aria-hidden />
      </div>

      <div className="p-3 border-t border-line-soft shrink-0 space-y-2">
        {attachments.items.length > 0 && (
          <AttachmentThumbnails items={attachments.items} onRemove={attachments.remove} />
        )}
        {attachments.error && <div className="text-small text-danger">{attachments.error}</div>}
        <div className="flex items-end gap-2">
          <CaptureImageButton
            onFiles={attachments.addFiles}
            disabled={loading || !!error || sending || attachments.uploading}
            className="lg:hidden mb-0.5"
          />
          <AttachImageButton
            onFiles={attachments.addFiles}
            disabled={loading || !!error || sending || attachments.uploading}
            className="mb-0.5"
          />
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={(e) => {
              const files = e.clipboardData?.files
              if (files?.length && Array.from(files).some((f) => f.type.startsWith("image/"))) {
                e.preventDefault()
                void attachments.addFiles(files)
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                handleSend()
              }
            }}
            placeholder="输入你的疑问...（可粘贴/上传图片）"
            rows={2}
            disabled={loading || !!error || sending}
            className="flex-1 resize-none rounded-md border border-line bg-surface px-3 py-2 text-body text-ink-primary placeholder:text-ink-tertiary focus:outline-none focus:border-primary/50"
          />
          <Button
            variant="primary"
            size="icon"
            onClick={handleSend}
            disabled={
              (!input.trim() && attachments.ids.length === 0) ||
              loading ||
              !!error ||
              sending ||
              attachments.uploading
            }
            aria-label="发送"
          >
            <Send className="w-4 h-4" strokeWidth={2} />
          </Button>
        </div>
      </div>
    </div>
  )
})
