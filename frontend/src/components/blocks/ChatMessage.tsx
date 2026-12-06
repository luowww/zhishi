import { memo, useState } from "react"
import { Link, useInRouterContext } from "react-router-dom"
import { AlertCircle, ArrowRight, ChevronDown, ChevronRight, Wrench } from "lucide-react"
import type { ChatMessage as ChatMessageType, Citation } from "@/types"
import { humanizeStreamErrorText, type ErrorAction } from "@/lib/errors"
import { CitationCard } from "@/components/blocks/CitationCard"
import { ChatQuestionCard, type ChatQuestionWidget } from "@/features/chat/ChatQuestionCard"
import { ChatTipCard } from "@/features/chat/ChatTipCard"
import {
  StudyPlanMessageCard,
  type StudyPlanMessagePayload,
} from "@/features/chat/StudyPlanMessageCard"
import { ChatPlotCard } from "@/features/chat/ChatPlotCard"
import { ChatHtmlCard } from "@/features/chat/ChatHtmlCard"
import type { ChatPlotPayload } from "@/features/chat/ChatFunctionPlot"
import type { ChatHtmlCanvas } from "@/features/chat/ChatCanvasSidebar"
import { resolveChatBlocks, type ChatPayloadBlock } from "@/features/chat/chatBlocks"
import {
  OnboardingDocsCard,
  OnboardingDoneCard,
  OnboardingGoalCard,
} from "@/features/onboarding/OnboardingCards"
import { MarkdownWithMath, markdownProseDangerClass } from "@/components/blocks/MarkdownWithMath"
import { ThinkingLabel, ThinkingPeek } from "@/components/blocks/ThinkingLabel"
import { StreamingInk } from "@/components/blocks/StreamingInk"
import { MessageImages } from "@/components/blocks/ImageAttachments"
import { hasTinaMoodMarkup, parseTinaBursts } from "@/features/chat/tinaBursts"
import { cn } from "@/lib/utils"

interface ChatMessageProps {
  message: ChatMessageType
  className?: string
  onCitationClick?: (citation: Citation) => void
  onWidgetResolved?: (questionId: string, next: ChatQuestionWidget, followUp: string) => void
  onOnboardingAction?: (text: string) => void
  onPlotOpen?: (plot: ChatPlotPayload) => void
  onCanvasOpen?: (canvas: ChatHtmlCanvas) => void
  widgetsDisabled?: boolean
  /** 正在流式输出思考内容时才跳动 Thinking 动画 */
  thinkingActive?: boolean
  /** 当前这条正在流式输出，显示打字光标 */
  streaming?: boolean
}

function ReasoningBlock({
  content,
  defaultOpen = false,
  crimson = false,
  active = false,
  toolsUsed = false,
}: {
  content: string
  defaultOpen?: boolean
  crimson?: boolean
  active?: boolean
  /** 这轮回复用到了工具：在标签右侧显示一个小扳手 */
  toolsUsed?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className={cn(
          "flex items-center gap-1 text-caption transition-colors",
          crimson ? "text-danger/70 hover:text-danger" : "text-ink-tertiary hover:text-ink-secondary",
        )}
      >
        {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        <ThinkingLabel active={active} />
        {toolsUsed && (
          <span
            className="inline-flex shrink-0"
            title="这条回复用到了工具"
            aria-label="这条回复用到了工具"
          >
            <Wrench className="w-3 h-3 opacity-70" strokeWidth={2} />
          </span>
        )}
      </button>
      {/* 折叠着也在"想"的时候，下一行跟一条最新思考内容 */}
      {active && !open && <ThinkingPeek content={content} className="mt-0.5" />}
      {open && (
        <div
          className={cn(
            "mt-1 p-2 rounded border text-small leading-relaxed whitespace-pre-wrap",
            "break-words",
            crimson
              ? "bg-danger-soft border-danger/20 text-danger"
              : "bg-ink-tertiary/5 border-line-soft text-ink-soft",
          )}
        >
          {content}
        </div>
      )}
    </div>
  )
}

function TinaBurstStack({
  content,
  crimson,
  streaming = false,
}: {
  content: string
  crimson?: boolean
  streaming?: boolean
}) {
  const bursts = parseTinaBursts(content)
  return (
    <div className="space-y-2.5">
      {bursts.map((b, i) => {
        const last = streaming && i === bursts.length - 1
        return (
          <div
            key={i}
            className={cn(
              "rounded-[12px] border px-3.5 py-2.5",
              crimson ? "border-danger/25 bg-danger-soft/40" : "border-line-light bg-paper-2/80",
            )}
          >
            {b.text ? (
              last ? (
                <StreamingInk text={b.text} crimson={Boolean(crimson)} />
              ) : (
                <MarkdownWithMath proseClass={crimson ? markdownProseDangerClass : undefined}>
                  {b.text}
                </MarkdownWithMath>
              )
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function renderTextBlock(content: string, crimson: boolean, key: string | number, streaming = false) {
  if (!content.trim()) return null
  if (streaming && !hasTinaMoodMarkup(content)) {
    return <StreamingInk key={key} text={content} crimson={crimson} />
  }
  if (hasTinaMoodMarkup(content)) {
    return <TinaBurstStack key={key} content={content} crimson={crimson} streaming={streaming} />
  }
  return (
    <MarkdownWithMath key={key} proseClass={crimson ? markdownProseDangerClass : undefined}>
      {content}
    </MarkdownWithMath>
  )
}

function renderChatBlock(
  block: ChatPayloadBlock,
  key: string | number,
  message: ChatMessageType,
  crimson: boolean,
  widgetsDisabled: boolean | undefined,
  onWidgetResolved: ChatMessageProps["onWidgetResolved"],
  onOnboardingAction: ChatMessageProps["onOnboardingAction"],
  onPlotOpen: ChatMessageProps["onPlotOpen"],
  onCanvasOpen: ChatMessageProps["onCanvasOpen"],
  streamingText = false,
) {
  if (block.type === "text") {
    return renderTextBlock(block.content, crimson, key, streamingText)
  }
  if (block.type === "tip") {
    return <ChatTipCard key={key} tip={block.tip} />
  }
  if (block.type === "plot") {
    return <ChatPlotCard key={key} plot={block.plot} onOpen={onPlotOpen} />
  }
  if (block.type === "canvas") {
    return <ChatHtmlCard key={key} canvas={block.canvas} onOpen={onCanvasOpen} />
  }
  if (block.type === "widget") {
    return (
      <ChatQuestionCard
        key={key}
        widget={block.widget}
        chatMessageId={message.id}
        disabled={widgetsDisabled}
        onResolved={(next, followUp) =>
          onWidgetResolved?.(next.question.question_id, next, followUp)
        }
      />
    )
  }
  if (block.type === "onboarding") {
    const item = block.item
    if (item.type === "goal_card" && item.goal) {
      return (
        <OnboardingGoalCard
          key={key}
          goal={item.goal}
          locked={widgetsDisabled}
          busy={widgetsDisabled}
          onConfirm={() => onOnboardingAction?.("我确认这个目标，就是这个。")}
          onChange={() => onOnboardingAction?.("还想改一下")}
        />
      )
    }
    if (item.type === "docs_card") {
      return (
        <OnboardingDocsCard
          key={key}
          locked={widgetsDisabled}
          busy={widgetsDisabled}
          onSkip={() => onOnboardingAction?.("先跳过资料。")}
        />
      )
    }
    if (item.type === "done") {
      return <OnboardingDoneCard key={key} />
    }
  }
  return null
}

export const ChatMessage = memo(function ChatMessage({
  message,
  className,
  onCitationClick,
  onWidgetResolved,
  onOnboardingAction,
  widgetsDisabled,
  thinkingActive,
  streaming,
  onPlotOpen,
  onCanvasOpen,
}: ChatMessageProps) {
  const isUser = message.role === "user"
  const inRouter = useInRouterContext()
  const crimson = Boolean(message.crimson)
  const glitch = Boolean(message.glitch)
  const blocks = !isUser && !glitch ? resolveChatBlocks(message) : null
  // 「本章关卡已排好」这类结构化消息单独渲染成卡片（后端 payload.type 标记）
  const rawPayload = message.payload as { type?: string; error_action?: ErrorAction } | undefined
  const studyPlanPayload =
    !isUser && rawPayload?.type === "study_plan"
      ? (rawPayload as StudyPlanMessagePayload)
      : null
  const streamError =
    !isUser && !glitch && !streaming && !studyPlanPayload
      ? humanizeStreamErrorText(message.content || "")
      : null
  const errorAction = rawPayload?.error_action ?? streamError?.action

  if (isUser) {
    const images = message.attachments || []
    return (
      <div className={cn("animate-msg-in flex justify-end", className)}>
        {/* break-words：用户贴长链接/长串时别把气泡撑出屏幕 */}
        <div className="max-w-[88%] sm:max-w-[78%] rounded-lg rounded-br-xs bg-action text-action-foreground dark:bg-paper-2 dark:text-ink dark:border dark:border-line px-4 py-2.5 text-body leading-relaxed space-y-2 break-words shadow-xs">
          {images.length > 0 && <MessageImages ids={images} />}
          {message.content}
        </div>
      </div>
    )
  }

  return (
    <div className={cn("animate-msg-in", className)}>
      <div className={cn("text-body leading-relaxed space-y-2", crimson ? "text-danger" : "text-ink")}>
        {message.reasoning_content && (
          <ReasoningBlock
            content={message.reasoning_content}
            defaultOpen={glitch}
            crimson={crimson}
            active={Boolean(thinkingActive)}
            toolsUsed={Boolean(message.payload?.tools_used)}
          />
        )}
        {glitch ? (
          <div className="text-danger whitespace-pre-wrap break-all leading-relaxed">
            {message.content}
          </div>
        ) : streamError ? (
          <div
            role="alert"
            className="rounded-md border border-danger/30 bg-danger-soft/75 px-4 py-3 text-body text-danger flex flex-col gap-2.5"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 shrink-0 mt-1" strokeWidth={2} />
              <span className="leading-relaxed break-words">{streamError.message}</span>
            </div>
            {errorAction?.to && (
              <div className="pl-6">
                {inRouter ? (
                  <Link
                    to={errorAction.to}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-sm bg-action text-action-foreground text-small font-medium shadow-xs can-hover:hover:bg-action-hover transition-colors"
                  >
                    {errorAction.label}
                    <ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
                  </Link>
                ) : (
                  <a
                    href={errorAction.to}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-sm bg-action text-action-foreground text-small font-medium shadow-xs can-hover:hover:bg-action-hover transition-colors"
                  >
                    {errorAction.label}
                    <ArrowRight className="w-3.5 h-3.5" strokeWidth={2} />
                  </a>
                )}
              </div>
            )}
          </div>
        ) : studyPlanPayload ? (
          <StudyPlanMessageCard payload={studyPlanPayload} text={message.content} />
        ) : blocks ? (
          blocks.map((block, i) =>
            renderChatBlock(
              block,
              i,
              message,
              crimson,
              widgetsDisabled,
              onWidgetResolved,
              onOnboardingAction,
              onPlotOpen,
              onCanvasOpen,
              Boolean(
                streaming &&
                  block.type === "text" &&
                  i === blocks.reduce((acc, b, idx) => (b.type === "text" ? idx : acc), -1),
              ),
            ),
          )
        ) : null}
        {streaming && !glitch ? (
          <span className="stream-caret" aria-hidden />
        ) : null}
        {message.citations && message.citations.length > 0 && (
          <div className="mt-4 pt-3 border-t border-line-soft space-y-2">
            <div className="text-small text-ink-tertiary">引用来源：</div>
            {message.citations.map((c, i) => (
              <CitationCard
                key={i}
                citation={c}
                variant="inline"
                onSelect={onCitationClick}
              />
            ))}
          </div>
        )}
        {message.refs && message.refs.length > 0 && (
          <div className="mt-4 pt-3 border-t border-line-soft space-y-1">
            <div className="text-small text-ink-tertiary">引用文档：</div>
            {message.refs.map((ref, i) => (
              <div key={i} className="text-small text-ink-secondary">📄 {ref}</div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
})
