import { ChatMessage as ChatMessageBlock } from "@/components/blocks/ChatMessage"
import type { ChatMessage, Citation } from "@/types"
import type { ChatQuestionWidget } from "@/features/chat/ChatQuestionCard"
import type { ChatPlotPayload } from "@/features/chat/ChatFunctionPlot"
import type { ChatHtmlCanvas } from "@/features/chat/ChatCanvasSidebar"

export interface TinaMessageListProps {
  /** 要渲染的消息（调用方已按 hideHistoryBefore 过滤） */
  messages: ChatMessage[]
  /** 正在加载历史消息 */
  loading?: boolean
  /** 正在流式接收 */
  isStreaming?: boolean
  /** 本轮回复正在用工具（思考动画要让位给「用工具」） */
  usingTool?: boolean
  /** 内容最大宽度 px（默认 860） */
  maxWidth?: number
  onCitationClick: (citation: Citation) => void
  onWidgetResolved: (questionId: string, next: ChatQuestionWidget, followUp: string) => void
  onOnboardingAction: (text: string) => void
  onPlotOpen: (plot: ChatPlotPayload) => void
  onCanvasOpen: (canvas: ChatHtmlCanvas) => void
}

/**
 * 消息流本体：思考折叠、引用卡片、题目/提示/函数图/画布卡片都在 ChatMessage 里，
 * 这里只负责列表、加载态和「正在输入」的小圆点。
 * 滚动容器（吸底、上翻不拽回）留在 TinaPanel，方便它自己控制 scrollRef。
 */
export function TinaMessageList({
  messages,
  loading = false,
  isStreaming = false,
  usingTool = false,
  maxWidth = 860,
  onCitationClick,
  onWidgetResolved,
  onOnboardingAction,
  onPlotOpen,
  onCanvasOpen,
}: TinaMessageListProps) {
  const last = messages.length > 0 ? messages[messages.length - 1] : null
  const streamingAssistant = isStreaming && last?.role === "assistant" ? last : null

  return (
    <div className="mx-auto space-y-4" style={{ maxWidth }}>
      {loading ? (
        <div className="flex items-center justify-center py-12">
          <div className="flex items-center gap-2 text-ink-disabled">
            <div className="w-5 h-5 border-2 border-sea/30 border-t-sea rounded-full animate-spin" />
            <span className="text-body">加载历史消息...</span>
          </div>
        </div>
      ) : (
        <>
          {messages.map((m, i) => (
            <ChatMessageBlock
              key={m.id}
              message={m}
              onCitationClick={onCitationClick}
              onWidgetResolved={onWidgetResolved}
              onOnboardingAction={onOnboardingAction}
              onPlotOpen={onPlotOpen}
              onCanvasOpen={onCanvasOpen}
              widgetsDisabled={isStreaming}
              thinkingActive={
                isStreaming &&
                i === messages.length - 1 &&
                m.role === "assistant" &&
                Boolean(m.reasoning_content) &&
                !m.content &&
                !usingTool
              }
              streaming={isStreaming && i === messages.length - 1 && m.role === "assistant" && !m.glitch}
            />
          ))}
          {streamingAssistant &&
            !streamingAssistant.content &&
            !streamingAssistant.reasoning_content &&
            !(streamingAssistant.payload?.widgets || []).length && (
              <div className="flex items-center gap-1.5 pt-1 animate-msg-in">
                <span className="w-1.5 h-1.5 rounded-full bg-sea animate-pulse" />
                <span className="w-1.5 h-1.5 rounded-full bg-sea animate-pulse [animation-delay:150ms]" />
                <span className="w-1.5 h-1.5 rounded-full bg-sea animate-pulse [animation-delay:300ms]" />
              </div>
            )}
        </>
      )}
    </div>
  )
}
