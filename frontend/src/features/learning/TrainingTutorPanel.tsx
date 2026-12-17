import { AiComposer } from "@/components/blocks/AiComposer"
import { AiRailHeader, AiRailSwapButton } from "@/components/blocks/AiRailShell"
import { useCallback, useEffect, useRef, useState } from "react"
import { Sparkles } from "lucide-react"
import { trainingApi } from "@/lib/api"
import type { TutorMessage } from "@/types"
import {
  MarkdownWithMath,
  markdownProseClass,
} from "@/components/blocks/MarkdownWithMath"
import { cn } from "@/lib/utils"

interface TrainingTutorPanelProps {
  agentSessionId: string
  rationale?: string | null
  className?: string
}

function MessageBody({
  content,
  isStreamingPlaceholder,
}: {
  content: string
  isStreamingPlaceholder?: boolean
}) {
  if (!content) {
    return <span>{isStreamingPlaceholder ? "..." : ""}</span>
  }
  return (
    <MarkdownWithMath
      proseClass={markdownProseClass}
    >
      {content}
    </MarkdownWithMath>
  )
}

export function TrainingTutorPanel({
  agentSessionId,
  rationale,
  className,
}: TrainingTutorPanelProps) {
  const [messages, setMessages] = useState<TutorMessage[]>([])
  const [input, setInput] = useState("")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const sendingRef = useRef(false)

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" })
  }, [messages, sending])

  const sendText = useCallback(
    async (text: string) => {
      const trimmed = text.trim()
      if (!trimmed || !agentSessionId || sendingRef.current) return

      sendingRef.current = true
      setSending(true)
      setError(null)

      const userMsg: TutorMessage = { role: "user", content: trimmed }
      setMessages((prev) => [...prev, userMsg])
      setInput("")

      const assistantPlaceholder: TutorMessage = { role: "assistant", content: "" }
      setMessages((prev) => [...prev, assistantPlaceholder])

      try {
        await trainingApi.tutorStream(agentSessionId, trimmed, (chunk) => {
          const content = String(chunk.content ?? "")
          if (!content) return
          setMessages((prev) => {
            const next = [...prev]
            const last = next[next.length - 1]
            if (last?.role === "assistant") {
              next[next.length - 1] = { ...last, content: last.content + content }
            }
            return next
          })
        })
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : "发送失败")
        setMessages((prev) => prev.slice(0, -1))
      } finally {
        sendingRef.current = false
        setSending(false)
      }
    },
    [agentSessionId]
  )

  return (
    <div className={cn("flex flex-col h-full min-h-0", className)}>
      <AiRailHeader>
        <Sparkles className="size-4 text-sea" />
        <h2 className="mr-auto text-[14.5px] font-semibold text-ink">Tina 辅导</h2>
        <AiRailSwapButton />
      </AiRailHeader>
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto scroll-thin px-4 py-3 space-y-4 min-h-0">
        {rationale && (
          <div className="mt-2 rounded-lg bg-primary-soft/50 border border-primary/20 px-3 py-2">
            <p className="text-caption font-medium text-primary mb-1">本次训练说明</p>
            <MarkdownWithMath proseClass="prose prose-sm max-w-none text-ink-secondary">
              {rationale}
            </MarkdownWithMath>
          </div>
        )}
        {messages.length === 0 && !rationale && (
          <p className="text-small text-ink-tertiary">
            想知道为什么选这些题，或接下来怎么复习？可以问 Tina。
          </p>
        )}
        {messages.map((msg, i) => (
          <div
            key={i}
            className={cn("text-[14px] leading-relaxed text-ink", msg.role === "user" && "border-l border-line-light pl-3")}
          >
            <MessageBody
              content={msg.content}
              isStreamingPlaceholder={sending && i === messages.length - 1 && msg.role === "assistant"}
            />
          </div>
        ))}
        <div ref={messagesEndRef} />
      </div>

      {error && (
        <div className="mx-4 mb-2 text-caption text-danger">{error}</div>
      )}

      <AiComposer value={input} onChange={setInput} onSend={() => void sendText(input)}
        disabled={sending} placeholder="问问 Tina…" className="border-t border-line-light p-3" />
    </div>
  )
}
