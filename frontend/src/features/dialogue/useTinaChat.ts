/**
 * 壳层对话状态：只负责「追加消息 + 调 chatApi + 会话续接」。
 *
 * 关键约束（产品要求）：
 * - /tina 每次进入都是新对话：hook 不读 localStorage、不拉历史，session 只存在内存 ref 里
 * - 消息只追加不清空（连失败提示也是追加一条，不覆盖/回滚）
 * - 第一轮不带 session_id，拿到响应里的 session_id 后同一对话继续
 * - busy 期间禁止并发发送，避免后端一次建出两个会话
 */

import { useCallback, useRef, useState } from "react"
import { chatApi } from "@/lib/api"
import { newMessageId, stripMoodMarkup, toReadableError } from "./utils"

export type TinaChatMessage = {
  id: string
  role: "user" | "ai"
  text: string
  /** 用户随消息发出的图片 id（uploadsApi 返回） */
  attachments?: string[]
  /** 失败提示：渲染成告警样式，而不是普通 Tina 回复 */
  failed?: boolean
}

/** 非流式接口要等整段生成，给足时间；超时也不能让 UI 永远 busy */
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
  /**
   * 展示前改写回复（壳层用它剔除 [[jump:3]] 这类伴读指令）。
   * 返回值只影响消息气泡，send() 仍返回原文本给壳层解析指令。
   */
  transformReply?: (raw: string) => string
  /** 气泡里显示的文字（不传=发送内容）；用于「带上下文但只给用户看问题」 */
  displayText?: string
}

export function useTinaChat() {
  const [messages, setMessages] = useState<TinaChatMessage[]>([])
  const [busy, setBusy] = useState(false)
  const sessionIdRef = useRef<string | null>(null)
  const busyRef = useRef(false)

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

  /** 发一条消息；返回 Tina 的原始回复（成功）或 null（失败/空消息） */
  const send = useCallback(
    async (text: string, attachmentIds: string[] = [], opts: SendOptions = {}): Promise<string | null> => {
      const content = text.trim()
      if (!content && attachmentIds.length === 0) return null
      if (busyRef.current) return null

      pushUser(opts.displayText?.trim() || content, attachmentIds)
      busyRef.current = true
      setBusy(true)
      try {
        const res = (await withTimeout(
          chatApi.send({
            content,
            session_id: sessionIdRef.current ?? undefined,
            stream: false,
            attachments: attachmentIds.length ? attachmentIds : undefined,
          }),
          CHAT_TIMEOUT_MS,
          "Tina 这边等太久了",
        )) as { session_id?: unknown; content?: unknown; message?: unknown } | null

        if (typeof res?.session_id === "string" && res.session_id) {
          sessionIdRef.current = res.session_id
        }
        const reply = String(res?.content ?? res?.message ?? "").trim() || FALLBACK_REPLY
        const shownRaw = opts.transformReply ? opts.transformReply(reply) || FALLBACK_REPLY : reply
        // 展示层去掉 [NORMAL] 等情绪标记；raw reply 仍返回给壳层解析 [[jump]] 指令
        pushAi(stripMoodMarkup(shownRaw) || FALLBACK_REPLY)
        return reply
      } catch (err) {
        const reason = toReadableError(err, "消息没发出去")
        pushAi(`${reason}\n\n可以再发一次，或者先点一张卡片开始。`, true)
        return null
      } finally {
        busyRef.current = false
        setBusy(false)
      }
    },
    [pushAi, pushUser],
  )

  return { messages, busy, send, pushUser, pushAi }
}
