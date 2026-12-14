/**
 * Tina 工作台 · 对话优先壳层（/tina）
 *
 * 布局：左/中 = 问候 + 2x2 快捷卡片 + 消息流 + 输入框；右侧 = 多功能画布。
 *
 * 这一版与旧原型的区别：
 * - 画布拆成 canvas/ 下 4 个独立组件（Learn/Quiz/Docs/Graph）+ more 入口，按契约对接
 * - 输入框接真上传：图片走 uploadsApi（随消息 attachments），资料走 kbApi.upload
 * - /tina 每次进入都是新对话：不恢复历史、不读本地 session
 * - 解析 Tina 回复里的伴读指令：[[jump:3]] / [[highlight:词]] / [[import:书名]]
 *
 * 画布向外发消息统一走 onAskTina：追加用户消息 → chatApi → 追加回复 → 执行指令。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Link } from "react-router-dom"
import { ArrowLeft, BookMarked, MessageSquareText, PanelLeftClose, PanelLeftOpen, Plus, Quote, Sparkles, X } from "lucide-react"
import { toast } from "sonner"

import { AppShell } from "@/components/layout/AppShell"
import { ChatMessage as ChatMessageBlock } from "@/components/blocks/ChatMessage"
import type { ChatQuestionWidget } from "@/features/chat/ChatQuestionCard"
import type { ChatMessage as ChatMessageType } from "@/types"
import { MessageImages } from "@/components/blocks/ImageAttachments"
import { Button } from "@/components/ui/button"
import { TimeMotif } from "@/components/decor/PaperMotifs"
import { cn } from "@/lib/utils"
import { chatApi } from "@/lib/api"
import { TinaHistorySidebar, type TinaSessionItem } from "@/features/chat/TinaHistorySidebar"
import { useAuth } from "@/context/AuthContext"
import { useUI } from "@/context/UIContext"

import { Composer } from "./Composer"
import { QuickCards } from "./QuickCards"
import { isCanvasMode } from "./canvasModes"
import { TinaCanvasPanel } from "./TinaCanvasPanel"
import { TinaFacePanel } from "@/features/chat/TinaFacePanel"
import { parseReplyCommands } from "./commands"
import { useTinaChat } from "./useTinaChat"
import type { TinaChatMessage } from "./useTinaChat"
import { useTinaDocs } from "./useTinaDocs"
import { greetingFor , stripMoodMarkup } from "./utils"
import type { AskTina, CanvasMode, DocsCanvasHandle, ReaderCommand, ReadingContext } from "./canvas/types"

const CANVAS_WIDTH_KEY = "zhishi.tina.canvasWidth"
const CANVAS_SIDE_KEY = "zhishi.tina.canvasSide"
const DEFAULT_CANVAS_WIDTH = 440
const MIN_CANVAS_WIDTH = 300
const MAX_CANVAS_RATIO = 0.72
const MAX_CANVAS_WIDTH = 760

const SUGGESTIONS = ["帮我看看今天学什么", "带我读一章资料", "出 5 道题练练"]

function readCanvasWidth(): number {
  try {
    const stored = Number(localStorage.getItem(CANVAS_WIDTH_KEY))
    if (Number.isFinite(stored) && stored >= MIN_CANVAS_WIDTH) return stored
  } catch {
    /* localStorage 不可用就回默认值 */
  }
  return DEFAULT_CANVAS_WIDTH
}

function readCanvasSide(): "left" | "right" {
  try {
    return localStorage.getItem(CANVAS_SIDE_KEY) === "left" ? "left" : "right"
  } catch {
    return "right"
  }
}

function TypingDots() {
  return (
    <div className="flex items-center gap-2 pl-9 animate-msg-in" aria-live="polite">
      <span className="flex items-center gap-1">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sea" />
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sea [animation-delay:150ms]" />
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sea [animation-delay:300ms]" />
      </span>
      <span className="text-caption text-ink-tertiary">Tina 正在想…</span>
    </div>
  )
}

function MessageRow({
  message,
  onWidgetResolved,
}: {
  message: TinaChatMessage
  onWidgetResolved: (messageId: string, questionId: string, next: ChatQuestionWidget, followUp: string) => void
}) {
  if (message.role === "user") {
    return (
      <div className="flex justify-end animate-msg-in">
        <div className="flex max-w-[82%] flex-col items-end gap-2">
          {message.attachments && message.attachments.length > 0 && (
            <MessageImages ids={message.attachments} className="justify-end" />
          )}
          {message.text && (
            <div className="whitespace-pre-wrap rounded-2xl rounded-br-md bg-sea px-4 py-2.5 text-body leading-relaxed text-paper shadow-xs">
              {message.text}
            </div>
          )}
        </div>
      </div>
    )
  }

  if (message.failed) {
    return (
      <div className="animate-msg-in rounded-lg border border-danger/20 bg-danger-soft/60 px-3.5 py-2.5 text-body leading-relaxed text-danger">
        {message.text}
      </div>
    )
  }

  // 正文还没开始且没有卡片：不渲染空行和孤立光标，思考态由下面的 TypingDots 表达
  if (message.streaming && !message.text.trim() && !message.payload && !message.reasoning) return null

  // 复用旧聊天页的 ChatMessage：平铺、无头像/气泡，同时恢复 Tina 的题目卡片、tip、函数图、画布
  const chatMessage = {
    id: message.id,
    role: "assistant",
    content: message.text,
    reasoning_content: message.reasoning,
    payload: message.payload,
  } as ChatMessageType

  return (
    <ChatMessageBlock
      message={chatMessage}
      streaming={Boolean(message.streaming)}
      thinkingActive={Boolean(message.streaming && message.reasoning && !message.text.trim())}
      onWidgetResolved={(questionId, next, followUp) =>
        onWidgetResolved(message.id, questionId, next, followUp)
      }
    />
  )
}

function WelcomeBlock({ onPick, disabled }: { onPick: (text: string) => void; disabled: boolean }) {
  return (
    <div className="animate-msg-in">
      <div className="pl-9">
        <div className="flex items-center gap-1.5 text-caption text-ink-tertiary">
          <Sparkles className="h-3.5 w-3.5 text-sea" strokeWidth={2} />
          试试这样说
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {SUGGESTIONS.map((text) => (
            <button
              key={text}
              type="button"
              disabled={disabled}
              onClick={() => onPick(text)}
              className="rounded-full border border-line-soft bg-surface px-3 py-1.5 text-caption text-ink-soft transition-colors hover:border-sea/40 hover:text-sea disabled:pointer-events-none disabled:opacity-50"
            >
              {text}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

/** [[import:书名]] 的确认弹层：原生 confirm 太糙，这里做成页面内小弹窗 */
function ImportConfirmDialog({
  name,
  onCancel,
  onConfirm,
}: {
  name?: string
  onCancel: () => void
  onConfirm: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onCancel])

  return createPortal(
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-ink/30 p-4 backdrop-blur-[2px]"
      role="presentation"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="确认导入资料"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm animate-panel-in rounded-2xl border border-line bg-paper p-5 shadow-lg"
      >
        <div className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-sea-subtle text-sea">
            <BookMarked className="h-[18px] w-[18px]" strokeWidth={2} />
          </span>
          <div className="min-w-0">
            <div className="font-display text-title-s text-ink">要导入这份资料吗？</div>
            <div className="text-caption text-ink-tertiary">Tina 想把它放进你的资料库</div>
          </div>
        </div>
        <p className="mt-3 text-caption leading-relaxed text-ink-secondary">
          {name
            ? `《${name}》导入后会在后台解析，完成就能在「资料」画布里读。`
            : "导入后会在后台解析，完成就能在「资料」画布里读。"}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={onCancel}>
            先不要
          </Button>
          <Button size="sm" onClick={onConfirm}>
            导入
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function DialogueFirstPage() {
  const { user } = useAuth()
  const { setSidebarCollapsed } = useUI()

  // Tina 工作台默认把左侧栏收成图标栏（仍可点开）
  useEffect(() => {
    setSidebarCollapsed(true)
  }, [setSidebarCollapsed])

  const {
    messages,
    busy,
    streaming,
    sessionId,
    lastConversation,
    send,
    updateMessage,
    startNew,
    restoreLast,
    loadSession,
  } = useTinaChat()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [topbarActionsSlot, setTopbarActionsSlot] = useState<HTMLElement | null>(null)
  const tinaFaceOn = useMemo(
    () =>
      messages.reduce((on, message) => {
        if (message.role === "user" && message.text.trim() === "/tina") return !on
        return on
      }, false),
    [messages],
  )
  const [historySessions, setHistorySessions] = useState<TinaSessionItem[]>([])

  useEffect(() => {
    setTopbarActionsSlot(document.getElementById("topbar-tina-actions"))
  }, [])

  const refreshHistory = useCallback(async () => {
    try {
      const res = await chatApi.getSessions()
      setHistorySessions((res.sessions || res.data || []) as TinaSessionItem[])
    } catch {
      setHistorySessions([])
    }
  }, [])

  useEffect(() => {
    void refreshHistory()
  }, [refreshHistory, sessionId])

  useEffect(() => {
    if (!sessionId) return
    void refreshHistory()
  }, [sessionId, refreshHistory])
  const { docs, docsAreDemo, loading: docsLoading, refresh: refreshDocs } = useTinaDocs()

  // 画布：?canvas=learn 可直接展开（截图/深链用），?demo= 兼容旧原型参数
  const [mode, setMode] = useState<CanvasMode | null>(() => {
    const params = new URLSearchParams(window.location.search)
    const raw = params.get("canvas") ?? params.get("demo")
    if (isCanvasMode(raw)) return raw
    try {
      const saved = sessionStorage.getItem("zhishi.tina.canvasMode")
      if (saved && saved !== "null" && isCanvasMode(saved)) return saved
    } catch {
      /* ignore */
    }
    return null
  })
  const [full, setFull] = useState(false)
  const [canvasSide, setCanvasSide] = useState<"left" | "right">(readCanvasSide)
  const [canvasWidth, setCanvasWidth] = useState(readCanvasWidth)
  const [pendingCommands, setPendingCommands] = useState<ReaderCommand[]>([])
  const [importAsk, setImportAsk] = useState<{ name?: string } | null>(null)
  const [previewFile, setPreviewFile] = useState<File | null>(null)
  const readingContextRef = useRef<ReadingContext | null>(null)
  const lastSentReadingKeyRef = useRef("")
  const [reading, setReading] = useState<ReadingContext | null>(null)
  const [quizContext, setQuizContext] = useState<{
    index: number
    total: number
    questionType: string
    stem: string
    options: string
  } | null>(null)

  // 从知识图谱等页面「问 Tina」带过来的问题：只预填，不自动发
  const [initialDraft] = useState(() => new URLSearchParams(window.location.search).get("draft") ?? "")
  const [selectionQuote, setSelectionQuote] = useState("")
  const [selectionPopup, setSelectionPopup] = useState<{ text: string; x: number; y: number } | null>(null)

  const modeRef = useRef<CanvasMode | null>(mode)
  const docsRef = useRef<DocsCanvasHandle | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const changeMode = useCallback((next: CanvasMode | null) => {
    modeRef.current = next
    setMode(next)
    if (!next) setFull(false)
    try {
      sessionStorage.setItem("zhishi.tina.canvasMode", next ?? "null")
    } catch {
      /* ignore */
    }
  }, [])

  const updateCanvasWidth = useCallback((next: number) => {
    const viewportMax = typeof window === "undefined" ? MAX_CANVAS_WIDTH : window.innerWidth * MAX_CANVAS_RATIO
    const upper = Math.max(MIN_CANVAS_WIDTH, Math.min(MAX_CANVAS_WIDTH, viewportMax))
    const clamped = Math.max(MIN_CANVAS_WIDTH, Math.min(upper, Math.round(next)))
    setCanvasWidth(clamped)
    try {
      localStorage.setItem(CANVAS_WIDTH_KEY, String(clamped))
    } catch {
      /* ignore */
    }
  }, [])

  const swapCanvasSide = useCallback(() => {
    const next = canvasSide === "left" ? "right" : "left"
    const apply = () => {
      setCanvasSide(next)
      try {
        localStorage.setItem(CANVAS_SIDE_KEY, next)
      } catch {
        /* ignore */
      }
    }
    const doc = document as Document & {
      startViewTransition?: (callback: () => void) => { finished: Promise<void> }
    }
    if (typeof doc.startViewTransition === "function") {
      doc.startViewTransition(apply)
    } else {
      apply()
    }
  }, [canvasSide])

  const handleToast = useCallback((message: string, kind: "info" | "success" | "error" = "info") => {
    if (!message) return
    if (kind === "success") toast.success(message)
    else if (kind === "error") toast.error(message)
    else toast(message)
  }, [])

  // 新消息/流式增量：只有用户本来就在底部时才自动吸底；用 auto 而不是 smooth，
  // 避免「整页跳动」和流式时反复平滑滚动造成的抖动。
  const autoFollowRef = useRef(true)
  const mountScrollRef = useRef(false)
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (!mountScrollRef.current) {
      mountScrollRef.current = true
      if (messages.length === 0) return
    }
    if (autoFollowRef.current) el.scrollTop = el.scrollHeight
  }, [messages, busy])

  /** 画布带来的上下文文本（伴读/图谱）只把用户真正问的问题显示在气泡里 */
  const displayTextFor = useCallback((content: string): string => {
    if (content.startsWith("【知识图谱】")) {
      const idx = content.indexOf("\n")
      return (idx >= 0 ? content.slice(idx + 1) : content).trim()
    }
    if (content.startsWith("【伴读上下文】")) {
      const match = content.match(/我的问题：([\s\S]*)$/)
      return (match?.[1] ?? content).trim()
    }
    return content
  }, [])

  /** 同步执行一条伴读指令；ref 还没就绪时返回 false，由调用方排队 */
  const executeReaderCommand = useCallback(
    (command: ReaderCommand): boolean => {
      const handle = docsRef.current
      if (!handle) return false
      if (command.type === "jump") {
        handle.jumpTo(command.index)
        // 契约约定 jump 是 1-based 段序号（DocsCanvas 内部夹紧越界）
        handleToast(`已跳到第 ${command.index} 段`, "success")
      } else if (command.type === "highlight") {
        handle.highlight(command.word)
        handleToast(`已高亮「${command.word}」`, "success")
      }
      return true
    },
    [handleToast],
  )

  /**
   * 指令先到但资料画布还没挂载（资料首刷时壳层会先显示骨架屏）：
   * 轮询等 docsRef 就绪再按顺序执行，最多等 ~2s；DocsCanvas 内部也会暂存未就绪的指令。
   * 用队列而不是单个 pending：一条回复里同时有 [[jump]] + [[highlight]] 时不能互相覆盖。
   */
  useEffect(() => {
    if (pendingCommands.length === 0 || mode !== "docs") return
    let cancelled = false
    let timer = 0
    let attempts = 0

    const run = () => {
      if (cancelled) return
      const handle = docsRef.current
      if (!handle) {
        attempts += 1
        if (attempts >= 20) {
          setPendingCommands([])
          handleToast("资料画布还没准备好，先帮你把位置记下了", "info")
          return
        }
        timer = window.setTimeout(run, 100)
        return
      }
      const queued = pendingCommands
      setPendingCommands([])
      for (const command of queued) {
        if (command.type === "jump") {
          handle.jumpTo(command.index)
          handleToast(`已跳到第 ${command.index} 段`, "success")
        } else if (command.type === "highlight") {
          handle.highlight(command.word)
          handleToast(`已高亮「${command.word}」`, "success")
        }
      }
    }

    timer = window.setTimeout(run, 120)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [pendingCommands, mode, handleToast])

  /** 回复文本里的 [[jump]] / [[highlight]] / [[import]] 统一在这里落地 */
  const runReplyCommands = useCallback(
    (rawReply: string) => {
      const { commands } = parseReplyCommands(rawReply)
      if (commands.length === 0) return
      const deferred: ReaderCommand[] = []
      for (const command of commands) {
        if (command.type === "import") {
          setImportAsk({ name: command.name })
          continue
        }
        // 资料画布已挂载就直接执行；否则先攒着，等画布打开/挂载后再一起跑
        if (modeRef.current === "docs" && executeReaderCommand(command)) continue
        deferred.push(command)
      }
      if (deferred.length > 0) {
        if (modeRef.current !== "docs") changeMode("docs")
        setPendingCommands((prev) => [...prev, ...deferred])
      }
    },
    [changeMode, executeReaderCommand],
  )

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return
      const data = event.data as { type?: unknown; context?: unknown } | null
      if (data?.type !== "zhishi:quiz-context") return
      setQuizContext(
        data.context && typeof data.context === "object"
          ? (data.context as {
              index: number
              total: number
              questionType: string
              stem: string
              options: string
            })
          : null,
      )
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [])

  const sendAndHandle = useCallback(
    (text: string, attachmentIds: string[] = [], silent = false, displayText?: string) => {
      if (busy) {
        handleToast("Tina 正在回上一条，稍等一下再问", "info")
        return
      }
      void (async () => {
        const raw = await send(text, attachmentIds, {
          // 气泡里不显示指令原文，指令单独处理
          transformReply: (reply) => parseReplyCommands(reply).text,
          displayText,
        })
        if (!raw || silent) return
        runReplyCommands(raw)
      })()
    },
    [busy, handleToast, runReplyCommands, send],
  )

  useEffect(() => {
    const onMouseUp = () => {
      window.setTimeout(() => {
        const sel = window.getSelection()
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          setSelectionPopup(null)
          return
        }
        const text = sel.toString().replace(/\s+/g, " ").trim()
        if (!text) {
          setSelectionPopup(null)
          return
        }
        const anchorNode = sel.anchorNode
        const element =
          anchorNode instanceof Element ? anchorNode : anchorNode?.parentElement ?? null
        const inChat = element?.closest('[data-quote-scope="chat"]')
        const inPdf = element?.closest("[data-pdf-text-layer]")
        if (!inChat && !inPdf) {
          setSelectionPopup(null)
          return
        }
        const rect = sel.getRangeAt(0).getBoundingClientRect()
        setSelectionPopup({
          text: text.slice(0, 1000),
          x: Math.min(window.innerWidth - 90, Math.max(90, rect.left + rect.width / 2)),
          y: Math.max(10, rect.top - 6),
        })
      }, 0)
    }
    document.addEventListener("mouseup", onMouseUp)
    return () => document.removeEventListener("mouseup", onMouseUp)
  }, [])

  const applySelectionQuote = () => {
    if (!selectionPopup) return
    setSelectionQuote(selectionPopup.text)
    setSelectionPopup(null)
    window.getSelection()?.removeAllRanges()
  }

  const handleComposerSend = useCallback(
    (text: string, attachmentIds: string[]) => {
      autoFollowRef.current = true
      const quotePrefix = selectionQuote ? `【引用】${selectionQuote}\n\n` : ""
      const ctx = readingContextRef.current
      if (!ctx) {
        if (quizContext) {
          const content = `${quotePrefix}【刷题上下文】第 ${quizContext.index} / ${quizContext.total} 题（${quizContext.questionType}）\n题干：${quizContext.stem}${
            quizContext.options ? `\n选项：\n${quizContext.options}` : ""
          }\n我的问题：${text}`
          sendAndHandle(content, attachmentIds, false, text)
          setSelectionQuote("")
          return
        }
        sendAndHandle(quotePrefix + text, attachmentIds)
        setSelectionQuote("")
        return
      }
      // 左侧 Tina 也要知道「用户正在读哪本书/哪一页」，但气泡里只显示用户的问题
      const pageText = (ctx.text || "").slice(0, 12000)
      const contextKey = `${ctx.docId || ""}|${ctx.page}|${ctx.total}|${pageText}`
      const includeContext = contextKey !== lastSentReadingKeyRef.current || messages.length === 0
      const content = includeContext
        ? `${quotePrefix}【阅读上下文】资料《${ctx.docName}》第 ${ctx.page} / ${ctx.total} 页。${
            pageText ? `\n当前页正文：\n${pageText}\n` : ""
          }\n我的问题：${text}`
        : `${quotePrefix}${text}`
      if (includeContext) lastSentReadingKeyRef.current = contextKey
      sendAndHandle(content, attachmentIds, false, text)
      setSelectionQuote("")
    },
    [messages.length, quizContext, selectionQuote, sendAndHandle],
  )

  const handlePreviewFile = useCallback(
    (file: File) => {
      setPreviewFile(file)
      changeMode("docs")
    },
    [changeMode],
  )

  const handlePreviewConsumed = useCallback(() => setPreviewFile(null), [])

  const handleReadingContext = useCallback((ctx: ReadingContext | null) => {
    readingContextRef.current = ctx
    setReading(ctx)
  }, [])

  /**
   * 画布 → 壳层：追加用户消息 + 调 chatApi + 追加回复。
   *
   * 契约里 AskTina 返回 void，但 GraphCanvas 会顺手检查「是否返回了 Promise<string>」，
   * 拿到就直接复用同一份回复做节点气泡（否则它内部会再发一次请求，白白多花一次 token）。
   * 这里运行时返回 Promise<string>，类型仍按契约标成 AskTina。
   */
  const handleAskFromCanvas = useCallback<AskTina>(
    (text, opts) => {
      const content = text.trim()
      if (!content) return
      if (busy) {
        handleToast("Tina 正在回上一条，稍等一下再问", "info")
        return Promise.resolve("Tina 正在回上一条，等它说完再问一次吧。") as unknown as void
      }
      // silent：画布只想静默拿回复（例如内部整理），不执行跳转/导入等副作用
      return (async () => {
        const raw = await send(content, [], {
          transformReply: (reply) => parseReplyCommands(reply).text,
          displayText: displayTextFor(content),
        })
        if (!raw) return "（这条没发出去，可以再问一次）"
        if (!opts?.silent) runReplyCommands(raw)
        return stripMoodMarkup(parseReplyCommands(raw).text)
      })() as unknown as void
    },
    [busy, handleToast, runReplyCommands, send],
  )

  const handleWidgetResolved = useCallback(
    (messageId: string, questionId: string, next: ChatQuestionWidget, followUp: string) => {
      updateMessage(messageId, (message) => ({
        ...message,
        payload: {
          ...message.payload,
          widgets: (message.payload?.widgets ?? []).map((widget) =>
            widget.question.question_id === questionId ? next : widget,
          ),
        },
      }))
      // 交卷后把「我的答案 / 我不会」发回 Tina，让她继续讲下一题（和旧聊天一致）
      if (followUp.trim()) void send(followUp)
    },
    [send, updateMessage],
  )

  const confirmImport = useCallback(() => {
    const name = importAsk?.name
    setImportAsk(null)
    handleToast(name ? `收到：《${name}》会在导入后出现在「资料」里` : "收到，导入后会出现在「资料」里", "success")
    // 导入的真实接口还在排期：先把用户带到资料画布，方便手动上传/查看
    changeMode("docs")
  }, [changeMode, handleToast, importAsk])

  const greeting = useMemo(() => greetingFor(user?.nickname), [user?.nickname])
  const hasMessages = messages.length > 0
  const heroCollapsed = hasMessages || Boolean(reading)

  const tinaActions = (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={() => setHistoryOpen((value) => !value)}
        title={historyOpen ? "收起历史会话" : "展开历史会话"}
        className={
          historyOpen
            ? "inline-flex items-center gap-1 rounded-[6px] border border-sea/40 bg-sea-subtle px-2.5 py-1 text-caption text-sea"
            : "inline-flex items-center gap-1 rounded-[6px] border border-line-soft bg-paper px-2.5 py-1 text-caption text-ink-soft transition-colors hover:border-sea/40 hover:text-sea"
        }
      >
        {historyOpen ? (
          <PanelLeftClose className="h-3.5 w-3.5" strokeWidth={2} />
        ) : (
          <PanelLeftOpen className="h-3.5 w-3.5" strokeWidth={2} />
        )}
        历史
      </button>
      <button
        type="button"
        onClick={() => {
          startNew()
          changeMode(null)
        }}
        title="新对话"
        className="inline-flex items-center gap-1 rounded-[6px] border border-line-soft bg-paper px-2.5 py-1 text-caption text-ink-soft transition-colors hover:border-sea/40 hover:text-sea"
      >
        <Plus className="h-3.5 w-3.5" strokeWidth={2} />
        新对话
      </button>
    </div>
  )

  return (
    <AppShell noPadding maxWidth={null}>
      <div className={cn("relative flex h-full min-h-0", canvasSide === "left" && "flex-row-reverse")}>
        <TinaHistorySidebar
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          onNewSession={startNew}
          hideCollapsedRail
          hideHeaderActions
          sessions={historySessions}
          sessionId={sessionId}
          onSelect={(session) => void loadSession(session.id)}
          onDelete={async (session, event) => {
            event.stopPropagation()
            await chatApi.deleteSession(session.id)
            await refreshHistory()
          }}
        />

        {/* ── 左/中：对话区 ── */}
        <section className="relative flex min-w-0 flex-1 flex-col">
          {topbarActionsSlot ? createPortal(tinaActions, topbarActionsSlot) : null}
          <div className="absolute left-3 top-3 z-20 flex items-center gap-1.5 md:hidden">
            <Link
              to="/"
              aria-label="返回今日"
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full border border-line-light bg-surface text-ink-soft transition-colors hover:bg-hover-soft hover:text-ink"
            >
              <ArrowLeft className="h-4 w-4" strokeWidth={2} />
            </Link>
            {tinaActions}
          </div>
          <div
            ref={scrollRef}
            className="scroll-thin min-h-0 flex-1 overflow-y-auto"
            onScroll={(event) => {
              const el = event.currentTarget
              autoFollowRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
            }}
          >
            <div className="mx-auto flex min-h-full w-full max-w-[860px] flex-col px-4 pb-6 pt-14 md:px-8">
              {/* 空状态整块：首条消息发出时向上卷起并推出屏幕，而不是只把聊天区往上挤 */}
              <div
                className={cn(
                  "grid transition-[grid-template-rows,opacity,transform] duration-500 ease-out",
                  heroCollapsed
                    ? "pointer-events-none grid-rows-[0fr] -translate-y-10 opacity-0"
                    : "grid-rows-[1fr] translate-y-0 opacity-100",
                )}
                aria-hidden={heroCollapsed}
              >
                <div className="min-h-0 overflow-hidden">
                  <header className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <h1 className="font-display text-display-l leading-tight text-ink">{greeting}</h1>
                      <p className="mt-1.5 text-caption text-ink-tertiary">
                        今天想从哪儿开始？点一张卡片，或者直接在下面跟我说。
                      </p>
                    </div>
                    <TimeMotif
                      hour={new Date().getHours()}
                      className="mt-1 hidden h-12 w-16 shrink-0 text-sea/60 sm:block"
                    />
                  </header>

                  {tinaFaceOn ? (
                    <div className="mt-3 rounded-2xl border border-line-light bg-paper-2/45 px-4 py-2">
                      <TinaFacePanel mood="NORMAL" speaking={false} />
                    </div>
                  ) : null}

                  <QuickCards onOpen={changeMode} className="mt-5" />

                  {lastConversation && messages.length === 0 ? (
                    <button
                      type="button"
                      onClick={restoreLast}
                      className="mt-4 flex w-full items-center gap-3 rounded-xl border border-line-soft bg-paper px-4 py-3 text-left transition-colors hover:border-sea/40 hover:bg-paper-2"
                    >
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sea-subtle text-sea">
                        <MessageSquareText className="h-4 w-4" strokeWidth={2} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body text-ink">
                          继续上次对话：{lastConversation.title}
                        </span>
                        <span className="text-caption text-ink-tertiary">
                          {new Date(lastConversation.updatedAt).toLocaleString("zh-CN")} · 点击恢复
                        </span>
                      </span>
                    </button>
                  ) : null}

                  {docsAreDemo && (
                    <p className="mt-2.5 text-[11px] leading-relaxed text-ink-disabled animate-msg-in">
                      画布里先用演示资料；点输入框的「上传资料」传自己的书，解析完会自动换过来。
                    </p>
                  )}

                  <div className="mt-6 pb-1">
                    <WelcomeBlock onPick={(text) => sendAndHandle(text)} disabled={busy} />
                  </div>
                </div>
              </div>

              {!hasMessages && reading && (
                <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-sea/20 bg-sea-subtle/40 px-3 py-2 text-caption text-ink-secondary animate-msg-in">
                  <BookMarked className="h-4 w-4 shrink-0 text-sea" />
                  <span className="min-w-0 flex-1 truncate">
                    正在读《{reading.docName}》第 {reading.page} / {reading.total} 页 · 直接在下面问 Tina：搜关键词、高亮、跳页
                  </span>
                </div>
              )}

              {hasMessages ? (
                // 对话态：消息贴底（mt-auto），新消息从下方顶上来
                <div className="space-y-4" data-quote-scope="chat">
                  {messages.map((message) => (
                    <MessageRow key={message.id} message={message} onWidgetResolved={handleWidgetResolved} />
                  ))}
                  {busy &&
                  (!streaming ||
                    !messages.some(
                      (m) => m.streaming && (m.text.trim() || Boolean(m.reasoning?.trim())),
                    )) && (
                    <TypingDots />
                  )}
                </div>
              ) : null}
            </div>
          </div>

          {selectionQuote ? (
            <div className="px-4 sm:px-8">
              <div className="mx-auto mb-1 flex w-full max-w-[860px] items-center gap-2 text-caption text-ink-secondary">
                <div className="group relative inline-flex max-w-[min(100%,560px)] items-center gap-2 rounded-lg border border-sea/25 bg-sea-subtle/60 px-2.5 py-1.5">
                  <div className="pointer-events-none invisible absolute bottom-full left-0 z-40 mb-1.5 max-h-56 w-max max-w-[min(560px,80vw)] overflow-y-auto whitespace-pre-wrap rounded-lg border border-sea/20 bg-paper px-3 py-2 text-caption leading-5 text-ink-secondary opacity-0 shadow-lg transition-opacity group-hover:visible group-hover:opacity-100">
                    {selectionQuote}
                  </div>
                  <Quote className="h-3.5 w-3.5 shrink-0 text-sea" />
                  <span className="min-w-0 max-w-[440px] truncate">{selectionQuote}</span>
                  <button
                    type="button"
                    onClick={() => setSelectionQuote("")}
                    className="shrink-0 rounded-full p-0.5 text-ink-tertiary hover:bg-paper hover:text-ink"
                    aria-label="取消引用"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ) : null}
          <Composer
            onSend={handleComposerSend}
            onDocsChanged={() => void refreshDocs()}
            onOpenDocs={() => changeMode("docs")}
            onUploaded={() => {
              // 上传成功/已存在 → 打开资料画布，用户能立刻在书架里看到这本书
              autoFollowRef.current = true
              changeMode("docs")
            }}
            onPreviewFile={handlePreviewFile}
            busy={busy}
            initialText={initialDraft}
          />
        </section>

        {/* ── 右侧：多功能画布 ── */}
        <TinaCanvasPanel
          mode={mode}
          full={full}
          width={canvasWidth}
          docs={docs}
          docsAreDemo={docsAreDemo}
          docsLoading={docsLoading}
          docsRef={docsRef}
          busy={busy}
          onModeChange={changeMode}
          onFullChange={setFull}
          onSwapSide={swapCanvasSide}
          onWidthChange={updateCanvasWidth}
          onAskTina={handleAskFromCanvas}
          onToast={handleToast}
          previewFile={previewFile}
          onPreviewConsumed={handlePreviewConsumed}
          onReadingContext={handleReadingContext}
          onDocsChanged={() => void refreshDocs()}
        />
      </div>

      {importAsk && (
        <ImportConfirmDialog
          name={importAsk.name}
          onCancel={() => setImportAsk(null)}
          onConfirm={confirmImport}
        />
      )}
      {selectionPopup
        ? createPortal(
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={applySelectionQuote}
              style={{ left: selectionPopup.x, top: selectionPopup.y }}
              className="fixed z-[80] flex -translate-x-1/2 -translate-y-full items-center gap-1 rounded-full border border-sea/30 bg-paper px-2.5 py-1.5 text-caption text-sea shadow-lg hover:bg-sea-subtle"
            >
              <Quote className="h-3.5 w-3.5" />
              引用
            </button>,
            document.body,
          )
        : null}
    </AppShell>
  )
}




