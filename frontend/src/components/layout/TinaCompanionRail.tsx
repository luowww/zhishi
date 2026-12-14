import { useEffect, useRef, useState } from "react"
import { ArrowUp, Camera, Plus, Sparkles, X } from "lucide-react"
import { ChatMessage as ChatMessageBlock } from "@/components/blocks/ChatMessage"
import { AttachmentThumbnails, MessageImages } from "@/components/blocks/ImageAttachments"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { useUI } from "@/context/UIContext"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import { useTinaChat } from "@/features/dialogue/useTinaChat"
import type { ChatMessage as ChatMessageType } from "@/types"

const QUICK_PROMPTS = [
  "帮我拆解这道题的思路断点",
  "结合当前资料出 3 道变式题",
  "整理今天最值得先攻克的薄弱点",
]

function TinaRailBody({
  onClose,
  compactHeader = false,
}: {
  onClose: () => void
  compactHeader?: boolean
}) {
  const {
    tinaContextLabel,
    tinaPendingPrompt,
    consumeTinaPrompt,
    tinaCameraPending,
    consumeTinaCamera,
  } = useUI()
  const { messages, busy, send, updateMessage, startNew } = useTinaChat()
  const attachments = useImageAttachments()
  const [input, setInput] = useState("")
  const scrollRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // 接收外部页面带入的问题（例如今日页居中输入框）并立即发送
  useEffect(() => {
    if (!tinaPendingPrompt) return
    const prompt = consumeTinaPrompt()
    if (prompt) {
      void send(prompt, [])
    }
  }, [tinaPendingPrompt, consumeTinaPrompt, send])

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
  const canSend = !busy && !attachments.uploading && (input.trim().length > 0 || readyIds.length > 0)

  const handleSubmit = () => {
    if (!canSend) return
    const text = input.trim()
    const ids = [...readyIds]
    setInput("")
    attachments.clear()
    void send(text || "请帮我看看这张图里的解题步骤与卡点", ids)
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {!compactHeader && (
        <div className="flex h-[54px] shrink-0 items-center justify-between border-b border-line-light px-5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-[14.5px] font-semibold tracking-[-0.01em] text-ink">Tina</span>
            {tinaContextLabel && (
              <span className="truncate rounded-full bg-sea-subtle px-2.5 py-0.5 text-[11.5px] font-medium text-sea">
                {tinaContextLabel}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={startNew}
              title="新对话"
              aria-label="新对话"
              className="flex h-7 w-7 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
            >
              <Plus className="h-4 w-4" strokeWidth={1.8} />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="收起 Tina（Ctrl+J）"
              aria-label="收起 Tina"
              className="flex h-7 w-7 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
            >
              <X className="h-4 w-4" strokeWidth={1.8} />
            </button>
          </div>
        </div>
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
                  onClick={() => void send(q, [])}
                  className="block w-full rounded-xl border border-line-light bg-surface-subtle px-3.5 py-2.5 text-left text-[13px] text-ink transition-colors hover:bg-hover-soft"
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
                      <div className="whitespace-pre-wrap rounded-2xl bg-surface-subtle px-3.5 py-2 text-[13.5px] leading-relaxed text-ink">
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
                  if (followUp) void send(followUp, [])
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
        <div className="flex h-[46px] items-center gap-2 rounded-capsule border border-line-strong bg-surface-subtle pl-2.5 pr-2">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title="拍照或上传题目图片"
            aria-label="拍照或上传图片"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
          >
            <Camera className="h-[16px] w-[16px]" strokeWidth={1.75} />
          </button>
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                handleSubmit()
              }
            }}
            placeholder="继续追问当前步骤…"
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-disabled"
          />
          <button
            type="button"
            disabled={!canSend}
            onClick={handleSubmit}
            aria-label="发送给 Tina"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-action text-action-foreground transition-transform active:scale-95 disabled:opacity-40"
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

  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)")
    const onChange = () => setIsDesktop(mq.matches)
    onChange()
    mq.addEventListener("change", onChange)
    return () => mq.removeEventListener("change", onChange)
  }, [])

  if (!tinaOpen) return null

  if (!isDesktop) {
    return (
      <BottomSheet
        open={tinaOpen}
        onClose={() => setTinaOpen(false)}
        title="Tina 伴读"
        subtitle={tinaContextLabel || "随时追问当前资料或拍题解析"}
        className="h-[78dvh]"
      >
        <div className="-mx-5 h-full">
          <TinaRailBody onClose={() => setTinaOpen(false)} compactHeader />
        </div>
      </BottomSheet>
    )
  }

  return (
    <aside
      data-testid="tina-companion-rail"
      className="hidden h-full w-[368px] shrink-0 flex-col overflow-hidden rounded-workspace border border-line-light bg-surface lg:flex"
    >
      <TinaRailBody onClose={() => setTinaOpen(false)} />
    </aside>
  )
}
