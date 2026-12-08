/**
 * 工作台对话状态：追加消息 + 调 chatApi + 会话续接。
 *
 * 关键约束（产品要求）：
 * - /tina 每次进入都是新对话：hook 不读 localStorage、不拉历史，session 只存在内存 ref 里
 * - 消息只追加不清空（失败提示也是追加一条，不覆盖/回滚）
 * - 第一轮不带 session_id，拿到响应里的 session_id 后同一对话继续
 * - **流式回复**：走 chatApi.sendStream（XHR/SSE，Android WebView 也能逐字），
 *   先插一条空 assistant 消息，再按 chunk 逐字更新；结束后用完整回复兜底一次
 * - busy 期间禁止并发发送，避免后端一次建出两个会话
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { chatApi, normalizeChatHistory } from "@/lib/api"
import { createSmoothStream } from "@/features/chat/smoothStream"
import type { ChatMessage } from "@/types"
import type { ChatQuestionWidget } from "@/features/chat/ChatQuestionCard"
import type { ChatTipPayload } from "@/features/chat/ChatTipCard"
import type { ChatPlotPayload } from "@/features/chat/ChatFunctionPlot"
import type { ChatHtmlCanvas } from "@/features/chat/ChatCanvasSidebar"
import { newMessageId, stripMoodMarkup, toReadableError } from "./utils"

export type TinaChatMessage = {
  id: string
  role: "user" | "ai"
  text: string
  /** 用户随消息发出的图片 id（uploadsApi 返回） */
  attachments?: string[]
  /** 失败提示：渲染成告警样式，而不是普通 Tina 回复 */
  failed?: boolean
  /** 这条正在流式输出（渲染光标） */
  streaming?: boolean
  /** 模型思考过程（流式） */
  reasoning?: string
  /** Tina 的结构化载荷：题目卡片 / tip / 函数图 / 画布（与旧聊天一致） */
  payload?: NonNullable<ChatMessage["payload"]>
}

const CHAT_TIMEOUT_MS = 90_000
const FALLBACK_REPLY = "我在。可以让我带你学一章、开一组题，或者点右上角画布直接翻资料。"

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        window.clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        window.clearTimeout(timer)
        reject(err)
      },
    )
  })
}

export type SendOptions = {
  /** 展示前改写回复（壳层用它对 [[jump]] 指令做剥离） */
  transformReply?: (raw: string) => string
  /** 气泡里显示的文字（不传=发送内容）；用于「带上下文但只给用户看问题」 */
  displayText?: string
}

/** 流式过程中把未闭合的情绪标记半截隐藏掉，避免闪 `[NOR` */
function streamingDisplay(raw: string): string {
  return stripMoodMarkup(raw).replace(/\[[A-Z]{0,12}$/, "")
}

const WORKSPACE_CHAT_KEY = "zhishi.tina.workspace.chat.v1"
const WORKSPACE_ACTIVE_KEY = "zhishi.tina.workspace.active"

type SavedConversation = {
  sessionId: string | null
  messages: TinaChatMessage[]
  updatedAt: number
  title: string
}

function readSavedConversation(): SavedConversation | null {
  try {
    const raw = localStorage.getItem(WORKSPACE_CHAT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as SavedConversation
    if (!Array.isArray(parsed.messages) || parsed.messages.length === 0) return null
    return parsed
  } catch {
    return null
  }
}

function conversationTitle(messages: TinaChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.text.trim())
  return (firstUser?.text || "上次对话").trim().slice(0, 40)
}

export type TinaLastConversation = SavedConversation | null

export function useTinaChat() {
  const savedRef = useRef<SavedConversation | null>(typeof window === "undefined" ? null : readSavedConversation())
  const autoRestore =
    typeof window !== "undefined" && sessionStorage.getItem(WORKSPACE_ACTIVE_KEY) === "1"
  const [messages, setMessages] = useState<TinaChatMessage[]>(
    autoRestore && savedRef.current ? savedRef.current.messages : [],
  )
  const [lastConversation, setLastConversation] = useState<SavedConversation | null>(
    autoRestore ? null : savedRef.current,
  )
  const [sessionId, setSessionId] = useState<string | null>(
    autoRestore && savedRef.current ? savedRef.current.sessionId : null,
  )
  const [busy, setBusy] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const sessionIdRef = useRef<string | null>(autoRestore && savedRef.current ? savedRef.current.sessionId : null)
  const busyRef = useRef(false)

  useEffect(() => {
    if (messages.length === 0) return
    const saved: SavedConversation = {
      sessionId: sessionIdRef.current,
      messages,
      updatedAt: Date.now(),
      title: conversationTitle(messages),
    }
    try {
      localStorage.setItem(WORKSPACE_CHAT_KEY, JSON.stringify(saved))
      sessionStorage.setItem(WORKSPACE_ACTIVE_KEY, "1")
    } catch {
      /* 本地存储满/隐私模式：只影响刷新恢复，不影响聊天 */
    }
    setLastConversation(saved)
  }, [messages, sessionId])

  const startNew = useCallback(() => {
    const current = readSavedConversation()
    if (current) setLastConversation(current)
    setMessages([])
    sessionIdRef.current = null
    setSessionId(null)
    try {
      sessionStorage.removeItem(WORKSPACE_ACTIVE_KEY)
    } catch {
      /* ignore */
    }
  }, [])

  const restoreLast = useCallback(() => {
    const saved = readSavedConversation()
    if (!saved) return
    setMessages(saved.messages)
    sessionIdRef.current = saved.sessionId
    setSessionId(saved.sessionId)
    setLastConversation(saved)
    try {
      sessionStorage.setItem(WORKSPACE_ACTIVE_KEY, "1")
    } catch {
      /* ignore */
    }
  }, [])

  const loadSession = useCallback(async (sid: string) => {
    const res = await chatApi.getHistory(sid)
    const rows = normalizeChatHistory(res) as Array<Record<string, unknown>>
    const loaded: TinaChatMessage[] = rows.map((m, index) => ({
      id: String(m.id || `h-${index}`),
      role: m.role === "assistant" ? "ai" : "user",
      text: String(m.content || ""),
      payload: (m.payload as TinaChatMessage["payload"]) || undefined,
      attachments: Array.isArray(m.attachments) ? (m.attachments as string[]) : undefined,
    }))
    sessionIdRef.current = sid
    setSessionId(sid)
    setMessages(loaded)
    try {
      sessionStorage.setItem(WORKSPACE_ACTIVE_KEY, "1")
    } catch {
      /* ignore */
    }
  }, [])

  const append = useCallback((message: Omit<TinaChatMessage, "id">) => {
    setMessages((prev) => [...prev, { ...message, id: newMessageId() }])
  }, [])

  const pushUser = useCallback(
    (text: string, attachments?: string[]) => {
      append({ role: "user", text, attachments: attachments && attachments.length ? attachments : undefined })
    },
    [append],
  )

  const pushAi = useCallback(
    (text: string, failed = false) => {
      append({ role: "ai", text, failed })
    },
    [append],
  )

  const send = useCallback(
    async (text: string, attachmentIds: string[] = [], opts: SendOptions = {}): Promise<string | null> => {
      const content = text.trim()
      if (!content && attachmentIds.length === 0) return null
      if (busyRef.current) return null

      const assistantId = newMessageId()
      pushUser(opts.displayText?.trim() || content, attachmentIds)
      setMessages((prev) => [...prev, { id: assistantId, role: "ai", text: "", streaming: true }])
      busyRef.current = true
      setBusy(true)
      setStreaming(true)

      const patchPayload = (mutate: (payload: NonNullable<ChatMessage["payload"]>) => NonNullable<ChatMessage["payload"]>) => {
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, payload: mutate(m.payload ?? {}) } : m)),
        )
      }

      let displayedChars = 0
      const smooth = createSmoothStream((piece) => {
        displayedChars += piece.length
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, text: streamingDisplay(m.text + piece) } : m)),
        )
      })

      try {
        const raw = await withTimeout(
          chatApi.sendStream({
            content,
            session_id: sessionIdRef.current ?? undefined,
            attachments: attachmentIds.length ? attachmentIds : undefined,
            onChunk: (chunk) => {
              if (chunk.session_id && !sessionIdRef.current) {
                const sid = String(chunk.session_id)
                if (sid) { sessionIdRef.current = sid; setSessionId(sid) }
              }
              // 只把正文塞进打字机；reasoning 不展示
              if (typeof chunk.content === "string") {
                if (chunk.reasoning_content === true) {
                  setMessages((prev) =>
                    prev.map((m) =>
                      m.id === assistantId
                        ? { ...m, reasoning: (m.reasoning || "") + chunk.content }
                        : m,
                    ),
                  )
                } else {
                  smooth.push(chunk.content, "text")
                }
              }
              // 结构化卡片：旧聊天页能渲染，Tina 工作台之前没接，导致「卡片已弹出」但页面空白
              if (chunk.event === "show_question" && chunk.question && typeof chunk.question === "object") {
                const widget = { question: chunk.question } as ChatQuestionWidget
                const qid = widget.question.question_id
                patchPayload((payload) => ({
                  ...payload,
                  widgets: [
                    ...(payload.widgets ?? []).filter((w) => w.question.question_id !== qid),
                    widget,
                  ],
                }))
              }
              if (chunk.event === "show_tip" && chunk.tip && typeof chunk.tip === "object") {
                const tip = chunk.tip as ChatTipPayload
                patchPayload((payload) => ({
                  ...payload,
                  tips: [...(payload.tips ?? []).filter((t) => t.id !== tip.id), tip],
                }))
              }
              if (chunk.event === "show_plot" && chunk.plot && typeof chunk.plot === "object") {
                const plot = chunk.plot as ChatPlotPayload
                patchPayload((payload) => ({
                  ...payload,
                  plots: [...(payload.plots ?? []).filter((p) => p.id !== plot.id), plot],
                }))
              }
              if (chunk.event === "show_canvas" && chunk.canvas && typeof chunk.canvas === "object") {
                const canvas = chunk.canvas as ChatHtmlCanvas
                patchPayload((payload) => ({
                  ...payload,
                  canvases: [...(payload.canvases ?? []).filter((c) => c.id !== canvas.id), canvas],
                }))
              }
            },
          }),
          CHAT_TIMEOUT_MS,
          "Tina 这边等太久了",
        )

        const reply = String(raw ?? "").trim() || FALLBACK_REPLY
        const shown = opts.transformReply ? opts.transformReply(reply) || FALLBACK_REPLY : reply
        const finalText = stripMoodMarkup(shown) || FALLBACK_REPLY

        // 关键：SSE 可能在几百毫秒内把所有 chunk 都推完，而打字机还在排队。
        // 若立刻用完整文本覆盖，用户看到的就是「整段一次性出现」——等队列排空再收尾。
        const target = finalText.length
        const deadline = Date.now() + 8000
        while (displayedChars < target && Date.now() < deadline) {
          await new Promise((resolve) => window.setTimeout(resolve, 60))
        }

        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId ? { ...m, text: finalText, streaming: false } : m,
          ),
        )
        return reply
      } catch (err) {
        const reason = toReadableError(err, "消息没发出去")
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  text: `${reason}\n\n可以再发一次，或者先点一张卡片开始。`,
                  failed: true,
                  streaming: false,
                }
              : m,
          ),
        )
        return null
      } finally {
        smooth.stop?.()
        busyRef.current = false
        setBusy(false)
        setStreaming(false)
      }
    },
    [pushUser],
  )

  const updateMessage = useCallback(
    (id: string, mutate: (message: TinaChatMessage) => TinaChatMessage) => {
      setMessages((prev) => prev.map((m) => (m.id === id ? mutate(m) : m)))
    },
    [],
  )

  return {
    messages,
    busy,
    streaming,
    sessionId,
    lastConversation,
    send,
    pushUser,
    pushAi,
    updateMessage,
    startNew,
    restoreLast,
    loadSession,
  }
}

