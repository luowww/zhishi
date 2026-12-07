import { useImperativeHandle, useRef } from "react"
import type React from "react"

import { TinaPanel, type TinaPanelHandle } from "@/features/chat/TinaPanel"
import type { PluginChatContext, PluginContextValue } from "@/lib/api"
import { cn } from "@/lib/utils"

/**
 * C2 ``host`` 组件（``tina.chat``）的宿主面板：把现有 ``TinaPanel`` 包成
 * 「可嵌进插件页面」的紧凑形态，并暴露命令式 ``send`` 给页面按钮的 host 动作。
 *
 * 与 ``/chat`` 页共用同一个 ``TinaPanel``（消息流/流式/历史/画布都不重复实现），
 * 这里只做三件事：
 * 1. ``compact``：隐藏历史会话栏，适合放在插件页左栏
 * 2. ``pluginContext``：面板级上下文（host props.context），用户手打消息也会带上
 * 3. ``send(text, context)``：页面按钮 host 动作调用，把本次 context 合并进去，
 *    后端只在**本轮**对话生效（不写库、不伪造用户消息）
 */

export interface TinaChatPanelHandle {
  /**
   * 发一条消息并带上本次上下文（页面 host 动作 ``method: "send"``）。
   * 正在流式接收时由 TinaPanel 排队，本轮结束后自动发。
   */
  send: (
    text: string,
    context?: Record<string, PluginContextValue>,
  ) => void
}

export interface TinaChatPanelProps {
  /** 紧凑模式：隐藏历史会话栏（嵌在插件页/右栏时用） */
  compact?: boolean
  /** 面板级插件上下文：每次发送都带（含用户手打的消息） */
  pluginContext?: PluginChatContext | null
  /** 预填到输入框的文本（**只填不发**；host props.initialMessage 映射到这里，P1-3） */
  initialMessage?: string
  /** 面板标题（host props.title，可选；只是嵌入时的小标题条） */
  title?: string
  /** 输入框占位文案（host props.placeholder，可选） */
  placeholder?: string
  className?: string
  ref?: React.Ref<TinaChatPanelHandle>
}

export function TinaChatPanel({
  compact = false,
  pluginContext,
  initialMessage,
  title,
  placeholder,
  className,
  ref,
}: TinaChatPanelProps) {
  const panelRef = useRef<TinaPanelHandle>(null)

  useImperativeHandle(
    ref,
    () => ({
      send: (text: string, context?: Record<string, PluginContextValue>) => {
        const trimmed = (text || "").trim()
        if (!trimmed) return
        // 本次动作的 context 覆盖面板级同名键；plugin_id/page 必须来自面板级
        const merged = pluginContext
          ? {
              ...pluginContext,
              context: { ...(pluginContext.context ?? {}), ...(context ?? {}) },
            }
          : undefined
        panelRef.current?.sendMessage(trimmed, merged ? { pluginContext: merged } : undefined)
      },
    }),
    [pluginContext],
  )

  return (
    <div className={cn("flex h-full min-h-0 flex-col overflow-hidden", className)}>
      {title ? (
        <div className="flex shrink-0 items-center border-b border-line-soft bg-paper-2/40 px-3 py-2">
          <span className="text-caption font-medium text-ink-soft">{title}</span>
        </div>
      ) : null}
      <TinaPanel
        ref={panelRef}
        showHistory={!compact}
        maxContentWidth={compact ? 640 : 860}
        pluginContext={pluginContext}
        draftPrompt={initialMessage}
        composerPlaceholder={placeholder}
        className="min-h-0"
      />
    </div>
  )
}
