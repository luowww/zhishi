import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type React from "react"
import { flushSync } from "react-dom"
import { History, Plus, X } from "lucide-react"
import { useNavigate } from "react-router-dom"
import { useKeyboardInset } from "@/hooks/useKeyboardInset"
import { ChatCitationSidebar } from "@/components/blocks/ChatCitationSidebar"
import { authApi, chatApi, kbApi, normalizeChatHistory, pluginUiApi } from "@/lib/api"
import type { ChatSkillSelection, PluginChatContext, PluginSkillOption } from "@/lib/api"
import { onPageSynced, usePageSync } from "@/hooks/usePageSync"
import type { ChatQuestionWidget } from "@/features/chat/ChatQuestionCard"
import type { ChatTipPayload } from "@/features/chat/ChatTipCard"
import {
  appendOnboardingBlock,
  appendCanvasBlock,
  appendPlotBlock,
  appendTextBlock,
  appendTipBlock,
  appendWidgetBlock,
  collectCanvasHistory,
  updateWidgetInPayload,
} from "@/features/chat/chatBlocks"
import type { ChatMessage, Citation, QuizSessionSummary } from "@/types"
import {
  ChatCanvasSidebar,
  ChatHtmlFrame,
  type ChatCanvasItem,
  type ChatHtmlCanvas,
  type ChatQuizCanvas,
  type QuizPanelHandlers,
} from "@/features/chat/ChatCanvasSidebar"
import { ChatFunctionPlot, type ChatPlotPayload } from "@/features/chat/ChatFunctionPlot"
import { QuizRunnerPanel } from "@/features/chat/QuizRunnerPanel"
import { createSmoothStream } from "@/features/chat/smoothStream"
import { cn } from "@/lib/utils"
import { GLITCH_THINK, isGlitchCmd, playTinaGlitch } from "@/features/chat/tinaGlitch"
import { parseTinaBursts, TINA_MOODS, type TinaMood } from "@/features/chat/tinaBursts"
import { TinaFacePanel } from "@/features/chat/TinaFacePanel"
import { useTinaCrisis } from "@/context/TinaCrisisContext"
import { remainingCrisisPages } from "@/data/nav"
import { TinaComposer, skillChipKey } from "./TinaComposer"
import { TinaHistoryList, TinaHistorySidebar, type TinaSessionItem } from "./TinaHistorySidebar"
import { TinaMessageList } from "./TinaMessageList"

// ─── 内部小工具（原来都在 ChatPage 里） ─────────────────

/**
 * 合并「面板级插件上下文」+「本次发送的插件上下文」。
 *
 * 面板级来自 C2 host 组件的 props.context（用户在面板里手打消息也能带上）；
 * 本次发送的来自页面按钮的 ``host send`` 动作（覆盖同名键）。
 * 两者都没有就返回 undefined —— 普通聊天页不会带 plugin_context 字段。
 */
function mergePluginContext(
  base: PluginChatContext | null | undefined,
  extra: PluginChatContext | null | undefined,
): PluginChatContext | undefined {
  if (!base && !extra) return undefined
  const pluginId = base?.plugin_id || extra?.plugin_id
  if (!pluginId) return undefined
  const merged: PluginChatContext = { plugin_id: pluginId }
  const page = extra?.page ?? base?.page
  if (page) merged.page = page
  const context = { ...(base?.context ?? {}), ...(extra?.context ?? {}) }
  if (Object.keys(context).length > 0) merged.context = context
  return merged
}

// ─── 插件技能选择（F11）─────────────────────────────────

/** 技能选择按会话存：{会话 id | "__new__": "plugin_id::name"}。 */
const SKILL_SELECTION_STORE_KEY = "zhishi_chat_skill_selection"

/** 解析 chip key；格式非法（插件 id 含 "::"）时返回 null。 */
function parseSkillKey(key: string | null | undefined): ChatSkillSelection | null {
  if (!key) return null
  const index = key.indexOf("::")
  if (index <= 0 || index >= key.length - 2) return null
  return { plugin_id: key.slice(0, index), name: key.slice(index + 2) }
}

function readSkillSelectionStore(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SKILL_SELECTION_STORE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [sessionKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value) out[sessionKey] = value
    }
    return out
  } catch {
    return {}
  }
}

function persistSkillSelection(sessionKey: string, skillKey: string | null): void {
  try {
    const map = readSkillSelectionStore()
    if (skillKey) map[sessionKey] = skillKey
    else delete map[sessionKey]
    localStorage.setItem(SKILL_SELECTION_STORE_KEY, JSON.stringify(map))
  } catch {
    // 隐私模式 / 存储被禁用：选择只在本次渲染内生效，不影响发送
  }
}

/** 技能失效类错误（后端 PLUGIN_SKILL_DENIED/INVALID）：前端要清选择、重拉列表自愈。 */
function isSkillSelectionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === "string") {
    return code === "PLUGIN_SKILL_DENIED" || code === "PLUGIN_SKILL_INVALID"
  }
  const message = err instanceof Error ? err.message : ""
  return message.includes("PLUGIN_SKILL_DENIED") || message.includes("PLUGIN_SKILL_INVALID")
}

const STALE_SKILL_MESSAGE = "所选技能已失效（插件可能已停用），已取消选择，请重新发送。"

function latestTinaMood(msgs: ChatMessage[]): TinaMood {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m.role !== "assistant" || !m.content) continue
    const bursts = parseTinaBursts(m.content)
    for (let j = bursts.length - 1; j >= 0; j--) {
      if (bursts[j].mood) return bursts[j].mood as TinaMood
    }
  }
  return "NORMAL"
}

/** 本会话内每发一次 /tina 切换一次脸；与其它会话互不影响 */
function sessionTinaFaceOn(msgs: ChatMessage[]): boolean {
  let on = false
  for (const m of msgs) {
    if (m.role === "user" && m.content.trim() === "/tina") on = !on
  }
  return on
}

function paintCrisis(msgs: ChatMessage[], crisis: boolean): ChatMessage[] {
  if (!crisis) return msgs
  return msgs.map((m) => (m.role === "assistant" ? { ...m, crimson: true } : m))
}

function mapHistoryItems(items: Array<Record<string, unknown>>): ChatMessage[] {
  const msgs: ChatMessage[] = []
  for (let i = 0; i < items.length; i++) {
    const m = items[i]
    const role = (m.role as ChatMessage["role"]) || "user"
    const content = String(m.content || "")
    if (role === "user" && content === "开始引导") continue
    msgs.push({
      id: String(m.id || `h-${i}`),
      role,
      content,
      time: String(m.time || m.created_at || "—"),
      citations: (m.citations as Citation[]) || undefined,
      reasoning_content: m.reasoning_content ? String(m.reasoning_content) : undefined,
      payload: (m.payload as ChatMessage["payload"]) || undefined,
      attachments: Array.isArray(m.attachments) ? (m.attachments as string[]) : undefined,
    })
  }
  return msgs
}

const welcomeMessage: ChatMessage = {
  id: "welcome",
  role: "assistant",
  content: "你好！我是 Tina，你的知识管理助手。\n你可以问我课程知识、让我从题库出一道题，或整理笔记、生成学习路径。",
  time: "刚刚",
}

const HISTORY_SIDEBAR_KEY = "zhishi_chat_history_sidebar"
const LAST_SESSION_KEY = "zhishi_chat_last_session"
const CANVAS_SIDE_KEY = "zhishi.chat.canvasSide"

/**
 * 关卡页专用会话（标题形如「关卡学习 · 第1讲 函数极限与连续」）。
 *
 * 这种会话是进关卡时后端自动建的，里面通常只有一条「关卡已排好」卡片；
 * Tina 首页首屏要是默认恢复它，整页就只剩一张卡，像坏了。所以挑会话时跳过它，
 * 但历史列表里照常保留（想回去还能点）。
 */
function isLevelSession(s: { title?: string }) {
  return (s.title || "").startsWith("关卡学习")
}

/**
 * 这条消息是不是「这份计划自己的」编排卡片（payload.type === "study_plan"）。
 *
 * 关卡页右栏挂的就是这份计划的会话，历史里必然有这张卡；但它的按钮是
 * `navigate('/study/chapter/' + plan_id)`，在当前页点等于跳到自己，没有任何信息量。
 */
function isOwnPlanCard(message: ChatMessage, planId: string): boolean {
  const payload = message.payload as { type?: string; plan_id?: string } | undefined
  return payload?.type === "study_plan" && String(payload.plan_id || "") === planId
}

function readHistorySidebarOpen(): boolean {
  try {
    return localStorage.getItem(HISTORY_SIDEBAR_KEY) === "open"
  } catch {
    return false
  }
}

function persistHistorySidebarOpen(open: boolean) {
  try {
    localStorage.setItem(HISTORY_SIDEBAR_KEY, open ? "open" : "closed")
  } catch {
    /* ignore */
  }
}

function readLastSessionId(): string | null {
  try {
    return localStorage.getItem(LAST_SESSION_KEY)
  } catch {
    return null
  }
}

function persistLastSessionId(id: string | null) {
  try {
    if (id) localStorage.setItem(LAST_SESSION_KEY, id)
    else localStorage.removeItem(LAST_SESSION_KEY)
  } catch {
    /* ignore */
  }
}

// ─── 对外类型 ──────────────────────────────────────────

/**
 * 当前场景上下文：把「用户正在干什么」塞给对话。
 * 内部用它调 /quiz-context、/study-context，让用户自己手打的问题也带上下文。
 */
export interface TinaSceneContext {
  /** 场景标识：quiz / study / note … */
  kind: string
  /** 刷题场景：正在刷哪场会话 */
  quizSessionId?: string | null
  /** 刷题场景：当前第几题 */
  questionId?: string | null
  /** 学习关卡场景：在学哪份关卡计划 */
  studyPlanId?: string | null
  /** 学习关卡场景：第几关（0 基） */
  studyLevelIndex?: number | null
  /** 学习关卡场景：当前在看哪道题 */
  studyQuestionId?: string | null
  /** 其它场景的补充说明（后端暂未支持，先透传保留） */
  note?: string
}

/** 刷题画布状态（onQuizMode 抛给外部） */
export interface TinaQuizModeState {
  /** 是否开着刷题画布 */
  active: boolean
  /** 当前刷题会话（null = 还在选会话） */
  quizSessionId: string | null
  title: string | null
}

/** 命令式句柄：给路由层补发系统消息用（如危机流程的「X已经被删除了」） */
export interface TinaPanelHandle {
  /**
   * 发一条消息；正在流式接收时会排队，等这轮结束后自动发。
   * ``options.pluginContext``：本次发送附带的插件页面上下文（只在本次请求生效）。
   */
  sendMessage: (text: string, options?: { pluginContext?: PluginChatContext }) => void
  /** 当前是否正在流式接收 */
  isStreaming: () => boolean
  /**
   * 把此刻已有的消息整段收起，只显示之后的新对话。
   * 学习页每换一道题调一次（new.md：每一题都会隐藏过去的消息）。
   */
  hideHistoryFromNow: () => void
}

export interface TinaPanelProps {
  /**
   * 受控会话 id：传了就完全由外部决定当前会话（null = 新对话）。
   * 不传则自己恢复（initialSessionId > 上次会话 > 最近一条）。
   */
  sessionId?: string | null
  /** 会话变化通知（新建 / 切换 / 后端首次返回 id 都会回调） */
  onSessionChange?: (id: string | null) => void
  /** 首屏恢复时优先打开的会话（非受控模式用，如 URL 里的 ?session=） */
  initialSessionId?: string | null
  /** 打开即自动发一条消息（只发一次） */
  initialPrompt?: string
  /** initialPrompt 已发出（外部可借机清掉 URL） */
  onInitialPromptSent?: () => void
  /**
   * 预填到输入框的文本（**只填不发**）。
   * 插件页 host 的 initialMessage 走这里：不能当用户消息自动发送/落库（P1-3）。
   */
  draftPrompt?: string
  /** 当前场景上下文：内部调 quiz-context 告知后端 */
  sceneContext?: TinaSceneContext | null
  /**
   * 插件页面上下文（C2 host 组件）：面板里每次发送都会带上，
   * 用户手打的消息也会带。只在本次请求生效（后端注入本轮 system prompt，不写库）。
   */
  pluginContext?: PluginChatContext | null
  /**
   * 发送前加工用户消息（只影响发给后端的内容，气泡里仍显示原文）。
   *
   * 学习页用它把「第几关 / 当前题目」直接拼进消息 —— 后端那套
   * `study-context` 是异步写会话状态的，换题时机稍不对就漏，
   * 漏了用户问「这个题怎么做」Tina 根本不知道在问哪道题。
   */
  decorateUserMessage?: (text: string) => string
  /** 隐藏某条消息之前的记录（传消息 id，刷题模式只看最近几轮用） */
  hideHistoryBefore?: string | null
  /** 把刷题画布状态抛给外部 */
  onQuizMode?: (state: TinaQuizModeState) => void
  /** 首屏历史恢复完成 */
  onReady?: () => void
  /**
   * 一轮回答说完（流式结束）时把整段正文抛给外部。
   * 学习页用它把「这一关的答疑」回写进计划进度（后端存 doubts_json）。
   */
  onAssistantDone?: (text: string) => void
  /** 是否显示历史会话栏（桌面内联栏 + 手机抽屉），默认 true */
  showHistory?: boolean
  /** 消息流/输入框最大宽度 px，默认 860 */
  maxContentWidth?: number
  /** 输入框占位文案（插件页 host 组件可自定义），默认「有什么想问 Tina 的…」 */
  composerPlaceholder?: string
  /** 刷题面板里「去资料页」的行为，默认跳 /quiz */
  onOpenLibrary?: () => void
  className?: string
  ref?: React.Ref<TinaPanelHandle>
}

/**
 * Tina 聊天面板（可复用）：消息流（思考折叠/引用/画布卡片）+ 输入框 + 流式接收
 * + 会话历史切换 + 刷题画布（内部复用 QuizRunnerPanel）。
 *
 * 两种用法：
 * 1. 非受控（`/chat` 现状）：不传 sessionId，自己恢复上次会话；
 * 2. 受控：传 `sessionId` + `onSessionChange`，由外部决定看哪个会话
 *    （刷题页/学习页右侧挂 Tina 时用这个）。
 */
export function TinaPanel({
  sessionId: sessionIdProp,
  onSessionChange,
  initialSessionId,
  initialPrompt,
  onInitialPromptSent,
  draftPrompt,
  sceneContext,
  pluginContext,
  decorateUserMessage,
  hideHistoryBefore,
  onQuizMode,
  onReady,
  onAssistantDone,
  showHistory = true,
  maxContentWidth = 860,
  composerPlaceholder,
  onOpenLibrary,
  className,
  ref,
}: TinaPanelProps) {
  const navigate = useNavigate()
  const { enableCrisis, deleted, escaping, active } = useTinaCrisis()
  const deletedRef = useRef(deleted)
  deletedRef.current = deleted

  const controlled = sessionIdProp !== undefined
  const controlledRef = useRef(controlled)
  controlledRef.current = controlled
  const onSessionChangeRef = useRef(onSessionChange)
  onSessionChangeRef.current = onSessionChange
  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady
  const onInitialPromptSentRef = useRef(onInitialPromptSent)
  onInitialPromptSentRef.current = onInitialPromptSent
  const onQuizModeRef = useRef(onQuizMode)
  onQuizModeRef.current = onQuizMode
  const onOpenLibraryRef = useRef(onOpenLibrary)
  onOpenLibraryRef.current = onOpenLibrary
  const onAssistantDoneRef = useRef(onAssistantDone)
  onAssistantDoneRef.current = onAssistantDone
  const decorateRef = useRef(decorateUserMessage)
  decorateRef.current = decorateUserMessage
  const pluginContextRef = useRef(pluginContext)
  pluginContextRef.current = pluginContext

  const [internalSessionId, setInternalSessionId] = useState<string | null>(null)
  const activeSessionId = controlled ? sessionIdProp ?? null : internalSessionId

  // ─── 插件技能（F11）：输入框下方 chips，单选、按会话持续、可关闭 ───
  const [availableSkills, setAvailableSkills] = useState<PluginSkillOption[]>([])
  const [skillsLoaded, setSkillsLoaded] = useState(false)
  const [selectedSkillKey, setSelectedSkillKey] = useState<string | null>(null)
  const selectedSkillRef = useRef<string | null>(null)
  selectedSkillRef.current = selectedSkillKey
  // 技能列表是否可用（成功拉过一次）与当前列表：发送前用它判断「选择是否真的生效」，
  // 避免首拉失败时用户看不见的 skill 被悄悄带进请求（P2 复核项）
  const skillsLoadedRef = useRef(false)
  skillsLoadedRef.current = skillsLoaded
  const availableSkillsRef = useRef<PluginSkillOption[]>([])
  availableSkillsRef.current = availableSkills
  const prevSessionSkillKeyRef = useRef<string>("__new__")
  const skillsRequestSeqRef = useRef(0)

  const loadPluginSkills = useCallback(async () => {
    const seq = ++skillsRequestSeqRef.current
    try {
      const res = await pluginUiApi.listSkills()
      // 并发 focus/切换会话时只认最后一次请求，旧响应不能覆盖新列表
      if (seq !== skillsRequestSeqRef.current) return
      setAvailableSkills(Array.isArray(res?.skills) ? res.skills : [])
      setSkillsLoaded(true)
    } catch {
      // 瞬断（网络抖动 / 后端 reload 窗口）：**保留**已有列表与用户选择，
      // 下次 focus 再拉；只有成功返回空列表才清理（P4-7）
    }
  }, [])

  useEffect(() => {
    void loadPluginSkills()
  }, [loadPluginSkills])

  // 插件停用/卸载没有推送事件：窗口重新获得焦点时刷新一次，
  // 已停用插件的 chips（以及选中态）立即消失。
  useEffect(() => {
    const onFocus = () => {
      void loadPluginSkills()
    }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [loadPluginSkills])

  // 切换会话：先清掉当前选中（避免上一个会话的选择串到新会话）；
  // 新会话创建时把当前选择迁移到真实会话 id（并清 "__new__" 占位，P4-12）。
  // 具体「是否恢复」交给下面的 reconciliation：列表没加载成功时绝不隐形生效。
  useEffect(() => {
    const nextKey = activeSessionId ?? "__new__"
    const prevKey = prevSessionSkillKeyRef.current
    if (
      activeSessionId &&
      prevKey === "__new__" &&
      skillsLoadedRef.current &&
      selectedSkillRef.current
    ) {
      persistSkillSelection(activeSessionId, selectedSkillRef.current)
      persistSkillSelection("__new__", null)
    }
    prevSessionSkillKeyRef.current = nextKey
    setSelectedSkillKey(null)
  }, [activeSessionId])

  // 列表就绪后：从持久化恢复该会话的选择；列表不可用/技能已失效则清空（不隐形注入）
  useEffect(() => {
    if (!skillsLoaded) {
      if (selectedSkillKey) setSelectedSkillKey(null)
      return
    }
    const sessionKey = activeSessionId ?? "__new__"
    const stored = readSkillSelectionStore()[sessionKey] ?? null
    const currentUsable =
      !!selectedSkillKey &&
      availableSkills.some((skill) => skillChipKey(skill) === selectedSkillKey)
    if (currentUsable) return
    if (stored && availableSkills.some((skill) => skillChipKey(skill) === stored)) {
      setSelectedSkillKey(stored)
      return
    }
    if (selectedSkillKey) setSelectedSkillKey(null)
    if (stored && !availableSkills.some((skill) => skillChipKey(skill) === stored)) {
      persistSkillSelection(sessionKey, null)
    }
  }, [skillsLoaded, availableSkills, selectedSkillKey, activeSessionId])

  /**
   * 发送被 403/400（技能已失效）时的自愈（P4-7）：
   * 清掉失效选择 + 重新拉列表，让用户能继续发消息，而不是被一条陈旧选择锁死。
   */
  const recoverFromStaleSkill = useCallback(
    (sessionKey: string | null) => {
      setSelectedSkillKey(null)
      selectedSkillRef.current = null
      persistSkillSelection(sessionKey ?? "__new__", null)
      persistSkillSelection("__new__", null)
      void loadPluginSkills()
    },
    [loadPluginSkills],
  )

  const handleSelectSkill = useCallback(
    (key: string | null) => {
      setSelectedSkillKey(key)
      persistSkillSelection(activeSessionId ?? "__new__", key)
    },
    [activeSessionId],
  )

  const [messages, setMessages] = useState<ChatMessage[]>([welcomeMessage])
  /** 学习页换题时定的「历史收起到这里」：这条消息之前的都不显示（null = 不收起） */
  const [hideThroughId, setHideThroughId] = useState<string | null>(null)
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const [isStreaming, setIsStreaming] = useState(false)
  const [sessions, setSessions] = useState<TinaSessionItem[]>([])
  const [sidebarOpen, setSidebarOpen] = useState(readHistorySidebarOpen)
  const [citationSidebarOpen, setCitationSidebarOpen] = useState(false)
  const [activeCitation, setActiveCitation] = useState<Citation | null>(null)
  const [canvasSidebarOpen, setCanvasSidebarOpen] = useState(false)
  const [activeCanvas, setActiveCanvas] = useState<ChatCanvasItem | null>(null)
  // 刷题模式：/shuati 打开的右侧刷题面板 + 最近一次画布（用于「刷题 / 画布」来回切）
  const [quizCanvas, setQuizCanvas] = useState<ChatQuizCanvas | null>(null)
  const [lastCanvasItem, setLastCanvasItem] = useState<ChatCanvasItem | null>(null)
  // 画布/刷题面板停在哪一侧：right（默认）或 left（对话换到右边）
  const [canvasSide, setCanvasSide] = useState<"left" | "right">(() => {
    try {
      return localStorage.getItem(CANVAS_SIDE_KEY) === "left" ? "left" : "right"
    } catch {
      return "right"
    }
  })
  // 手机：历史走覆盖抽屉、画布走全屏层（桌面仍是左右内联侧栏）
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false)
  const [canvasFullscreen, setCanvasFullscreen] = useState(false)

  const canvasHistory = useMemo(() => collectCanvasHistory(messages), [messages])
  const [loadingHistory, setLoadingHistory] = useState(true)
  const [sessionReady, setSessionReady] = useState(false)
  const [collectionId, setCollectionId] = useState<string>("")
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  // 软键盘挡住的高度：键盘只压小 visual viewport、不改 dvh，聊天面板要自己让出这段
  const keyboardInset = useKeyboardInset()
  const sessionIdRef = useRef<string | null>(null)
  const appliedSessionRef = useRef<string | null>(null)
  const streamingRef = useRef(false)
  const pendingFollowUpRef = useRef<{ text: string; pluginContext?: PluginChatContext } | null>(null)
  const [crisisMode, setCrisisMode] = useState(false)
  const crisisRef = useRef(false)
  const glitchRun = useRef(0)
  const [tinaPresence, setTinaPresence] = useState(false)
  const [faceEnterKey, setFaceEnterKey] = useState(0)
  const [faceMood, setFaceMood] = useState<TinaMood>("NORMAL")
  const [faceUsingTool, setFaceUsingTool] = useState(false)
  const tinaPresenceRef = useRef(false)

  /** 统一的会话 id 提交：受控模式只通知外部，非受控模式自己存 + 记住上次 */
  const commitSessionId = useCallback((id: string | null) => {
    if (!controlledRef.current) {
      setInternalSessionId(id)
      persistLastSessionId(id)
    }
    onSessionChangeRef.current?.(id)
  }, [])

  useEffect(() => {
    tinaPresenceRef.current = tinaPresence
  }, [tinaPresence])

  useEffect(() => {
    crisisRef.current = crisisMode
  }, [crisisMode])

  useEffect(() => {
    sessionIdRef.current = activeSessionId
  }, [activeSessionId])

  // 颜文字只跟「当前会话」里的 /tina 次数走，新开对话默认没有
  useEffect(() => {
    const on = sessionTinaFaceOn(messages)
    if (on && !tinaPresenceRef.current) {
      setFaceMood("NORMAL")
      setFaceEnterKey((k) => k + 1)
    }
    setTinaPresence(on)
  }, [messages])

  useEffect(() => {
    if (!tinaPresence) return
    setFaceMood(latestTinaMood(messages))
  }, [messages, tinaPresence])

  // ─── 会话列表 ──────────────────────────────────────

  const loadSessions = async () => {
    try {
      const res = await chatApi.getSessions()
      const items = (res.sessions || res.data || []) as TinaSessionItem[]
      setSessions(items)
      return items
    } catch {
      return [] as TinaSessionItem[]
    }
  }

  // 切到 Tina 页时拉一次云端会话/消息，拉完刷新会话列表
  usePageSync(["chat_sessions", "chat_messages"])

  useEffect(() => {
    kbApi
      .listCollections()
      .then((res) => {
        const cols = res.collections || []
        const defaultCol = cols.find((c: { is_default?: boolean }) => c.is_default) || cols[0]
        if (defaultCol) setCollectionId(defaultCol.id)
      })
      .catch(() => {})
  }, [])

  // ─── 滚动到底（用户上翻看历史时不要拽回去） ──────────

  const pinToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [])

  const onChatScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottomRef.current = gap < 48
  }, [])

  useLayoutEffect(() => {
    pinToBottom()
  }, [messages, isStreaming, pinToBottom])

  // 键盘弹起/收起后可视高度变了，把最新消息重新贴回输入框上方（用户在上翻时不拽回去）
  useLayoutEffect(() => {
    pinToBottom()
  }, [keyboardInset, pinToBottom])

  // ─── 打开会话 ──────────────────────────────────────

  const applySession = useCallback(
    async (id: string) => {
      if (escaping) return
      glitchRun.current += 1
      appliedSessionRef.current = id
      commitSessionId(id)
      setLoadingHistory(true)
      stickToBottomRef.current = true
      setActiveCanvas(null)
      try {
        const res = await chatApi.getHistory(id)
        const msgs = mapHistoryItems(normalizeChatHistory(res))
        let painted: ChatMessage[]
        if (msgs.length === 0) {
          setCrisisMode(active || Boolean(res.crisis))
          painted = [welcomeMessage]
        } else {
          const crisis = active || Boolean(res.crisis)
          setCrisisMode(crisis)
          painted = paintCrisis(msgs, crisis)
        }
        setMessages(painted)
        // 「收起此刻之前的消息」这个意图要跨会话保持：学习页的 chat_session_id 是异步回来的，
        // 收起常常先打在空会话上（标记指向欢迎语），等历史加载进来那条已经不在了，
        // 过滤会整段放弃（visibleMessages 里 idx<0 的兜底）——编排卡片就又露出来。
        // 所以会话换了就把标记换成这个会话的最后一条。
        setHideThroughId((prev) =>
          prev ? painted[painted.length - 1]?.id ?? null : prev,
        )
      } catch {
        setMessages([welcomeMessage])
      } finally {
        setLoadingHistory(false)
      }
    },
    [active, commitSessionId, escaping],
  )

  // 云端拉完必须**重新加载当前对话**，只刷会话列表是不够的：
  // 页面先渲染本地旧记录，pull 写回新消息后对话区不重绘，刷新几次都还是旧的。
  useEffect(
    () =>
      onPageSynced((detail) => {
        const tables: string[] = detail?.tables || []
        if (!tables.some((t) => t.startsWith("chat"))) return
        void loadSessions()
        if (activeSessionId && !streamingRef.current) {
          void applySession(activeSessionId)
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeSessionId],
  )

  const handleSelectSession = (s: TinaSessionItem) => {
    if (s.id === activeSessionId) return
    void applySession(s.id)
  }

  // 对话页开着时自动拉云端增量：
  // usePageSync 只在挂载时拉一次（30 秒节流），另一端说了话这边看不到，
  // 必须切页面才刷新。这里补上「窗口获得焦点 + 每 20 秒」两种触发。
  useEffect(() => {
    const refresh = async () => {
      if (!activeSessionId || streamingRef.current) return
      try {
        await authApi.zhixuPull(["chat_sessions", "chat_messages"])
      } catch {
        return
      }
      // 拉取期间用户可能刚开始发消息，别把正在生成的对话刷掉
      if (streamingRef.current) return
      if (activeSessionId) await applySession(activeSessionId)
      void loadSessions()
    }
    const onFocus = () => void refresh()
    window.addEventListener("focus", onFocus)
    const timer = window.setInterval(() => void refresh(), 20_000)
    return () => {
      window.removeEventListener("focus", onFocus)
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId])

  // 进入 Tina：受控就按外部给的会话，非受控按 initialSessionId > 上次 > 最近一条
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const items = await loadSessions()
      if (cancelled) return
      if (controlled) {
        const want = sessionIdProp ?? null
        if (want) await applySession(want)
        else if (!cancelled) setLoadingHistory(false)
      } else {
        const urlSession = initialSessionId?.trim()
        const last = readLastSessionId()
        // 首屏恢复顺序：URL 指定 > 上次那一个 > 最近一条；
        // 「关卡学习」会话跳过 —— 里面只有一张编排卡片，恢复它整页像空的
        const pick =
          (urlSession && items.find((s) => s.id === urlSession)) ||
          (urlSession ? ({ id: urlSession, title: "" } as TinaSessionItem) : null) ||
          (last && items.find((s) => s.id === last && !isLevelSession(s))) ||
          items.find((s) => !isLevelSession(s)) ||
          items[0] ||
          null
        if (pick) {
          await applySession(pick.id)
        } else if (!cancelled) {
          setLoadingHistory(false)
        }
      }
      if (!cancelled) {
        setSessionReady(true)
        onReadyRef.current?.()
      }
    })()
    return () => {
      cancelled = true
    }
    // 仅首屏恢复；之后靠侧栏切换 / 受控 prop 变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ─── 新建会话 ──────────────────────────────────────

  const handleNewSession = useCallback(() => {
    if (escaping) return
    glitchRun.current += 1
    if (!active) setCrisisMode(false)
    appliedSessionRef.current = null
    commitSessionId(null)
    stickToBottomRef.current = true
    setActiveCanvas(null)
    setMessages([welcomeMessage])
  }, [active, commitSessionId, escaping])

  // 受控模式：外部换会话时跟着切（首屏那次由上面的恢复逻辑处理）
  const controlledInitRef = useRef(false)
  useEffect(() => {
    if (!controlled) return
    if (!controlledInitRef.current) {
      controlledInitRef.current = true
      return
    }
    const next = sessionIdProp ?? null
    if (next === appliedSessionRef.current) return
    if (next) void applySession(next)
    else handleNewSession()
  }, [controlled, sessionIdProp, applySession, handleNewSession])

  // ─── 删除会话 ──────────────────────────────────────

  const handleDeleteSession = async (s: TinaSessionItem, e: React.MouseEvent) => {
    e.stopPropagation()
    try {
      await chatApi.deleteSession(s.id)
      const remaining = sessions.filter((x) => x.id !== s.id)
      setSessions(remaining)
      if (readLastSessionId() === s.id) persistLastSessionId(remaining[0]?.id ?? null)
      if (s.id === activeSessionId) {
        if (remaining[0]) void applySession(remaining[0].id)
        else handleNewSession()
      }
    } catch {
      // ignore
    }
  }

  // ─── 发送消息 ──────────────────────────────────────

  /** 真正跑一轮流式对话（守卫在 sendText 里，这里只管干活）
   *
   * `outgoing` 是真正发给后端的正文（可以比气泡里显示的多一段上下文）；
   * 不传就用 `trimmed` 本身。
   */
  const runSend = useCallback(
    async (
      trimmed: string,
      attachIds: string[],
      outgoing?: string,
      perSendContext?: PluginChatContext,
    ) => {
      stickToBottomRef.current = true
      const payloadText = outgoing ?? trimmed
      // 面板级上下文（host props.context）+ 本次动作上下文，只在本次请求生效
      const pluginContextPayload = mergePluginContext(pluginContextRef.current, perSendContext)
      // 本轮选中的插件技能（F11）：单选，未选中就不带 skills 字段（普通聊天协议不变）。
      // 只有「列表已成功加载 + 当前选择确实在列表里」才带：首拉失败/未加载时
      // 用户看不见 chips，绝不能把持久化的旧选择悄悄带进请求（P2 复核项）。
      const selectedKey = selectedSkillRef.current
      const skillUsable =
        !!selectedKey &&
        skillsLoadedRef.current &&
        availableSkillsRef.current.some((skill) => skillChipKey(skill) === selectedKey)
      const selectedSkill = skillUsable ? parseSkillKey(selectedKey) : null
      const skillsPayload: ChatSkillSelection[] | undefined = selectedSkill ? [selectedSkill] : undefined

      const now = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
      const userMsg: ChatMessage = {
        id: `u-${Date.now()}`,
        role: "user",
        content: trimmed,
        time: now,
        attachments: attachIds.length ? attachIds : undefined,
      }

      const assistantId = `a-${Date.now()}`
      const liveAssistantIdRef = { current: assistantId }
      const assistantMsg: ChatMessage = {
        id: assistantId,
        role: "assistant",
        content: "",
        time: now,
        crimson: crisisRef.current || isGlitchCmd(trimmed),
        glitch: isGlitchCmd(trimmed),
        reasoning_content: crisisRef.current && !isGlitchCmd(trimmed) ? GLITCH_THINK : undefined,
      }

      streamingRef.current = true
      setMessages((prev) => [...prev, userMsg, assistantMsg])
      setIsStreaming(true)
      setFaceUsingTool(false)

      if (isGlitchCmd(trimmed)) {
        setCrisisMode(true)
        crisisRef.current = true
        enableCrisis()
        const runId = ++glitchRun.current
        const alive = () => glitchRun.current === runId
        try {
          const persist = chatApi.sendStream({
            content: payloadText,
            session_id: sessionIdRef.current ?? undefined,
            collection_id: collectionId || undefined,
            crisis: true,
            attachments: attachIds.length ? attachIds : undefined,
            plugin_context: pluginContextPayload,
            skills: skillsPayload,
            onChunk: (chunk) => {
              if (chunk.session_id && !sessionIdRef.current) {
                const sid = String(chunk.session_id)
                sessionIdRef.current = sid
                // 这一轮自己建出来的会话：先记成「已应用」，
                // 否则受控模式下外部把 id 传回来会再 applySession 一次，
                // 把正在流式的这条回复和欢迎语一起冲掉
                appliedSessionRef.current = sid
                commitSessionId(sid)
                loadSessions()
              }
            },
          })
          await playTinaGlitch((patch) => {
            if (!alive()) return
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, ...patch, crimson: true, glitch: true } : m,
              ),
            )
          }, alive)
          await persist
        } catch (err: unknown) {
          let msg = err instanceof Error ? err.message : "请稍后重试"
          if (isSkillSelectionError(err)) {
            // P4-7：技能已失效（插件停用/改名）→ 清选择 + 重拉列表，不锁死后续发送
            recoverFromStaleSkill(sessionIdRef.current)
            msg = STALE_SKILL_MESSAGE
          }
          if (alive()) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: m.content || `❌ 发送失败：${msg}` } : m,
              ),
            )
          }
        } finally {
          streamingRef.current = false
          setIsStreaming(false)
        }
        return
      }

      const patchAssistant = (fn: (m: ChatMessage) => ChatMessage) => {
        const id = liveAssistantIdRef.current
        setMessages((prev) => prev.map((m) => (m.id === id ? fn(m) : m)))
      }

      try {
        let messageCitations: Citation[] = []
        let pendingRealId: string | null = null
        /** 这一轮的正文（不含思考），说完抛给 onAssistantDone */
        let collected = ""
        const applyStreamPiece = (piece: string, reasoning: boolean) => {
          patchAssistant((m) => {
            if (reasoning) {
              if (crisisRef.current) {
                return { ...m, reasoning_content: GLITCH_THINK, crimson: true }
              }
              return { ...m, reasoning_content: (m.reasoning_content || "") + piece }
            }
            collected += piece
            const content = m.content + piece
            const blocks = appendTextBlock(m.payload?.blocks as never, piece)
            return {
              ...m,
              content,
              payload: { ...m.payload, blocks },
              crimson: crisisRef.current || m.crimson,
            }
          })
        }
        const stream = createSmoothStream((piece, kind) => {
          applyStreamPiece(piece, kind === "reasoning")
        })
        try {
          await chatApi.sendStream({
            content: payloadText,
            session_id: sessionIdRef.current ?? undefined,
            collection_id: collectionId || undefined,
            crisis: crisisRef.current,
            attachments: attachIds.length ? attachIds : undefined,
            plugin_context: pluginContextPayload,
            skills: skillsPayload,
            remaining_pages: crisisRef.current
              ? remainingCrisisPages(deletedRef.current).filter((name) => {
                  const m = trimmed.match(/^(.+)已经被删除了$/)
                  return !m || name !== m[1]
                })
              : undefined,
            onChunk: (chunk) => {
              if (
                chunk.event === "show_question" ||
                chunk.event === "show_tip" ||
                chunk.event === "show_plot" ||
                chunk.event === "show_canvas" ||
                chunk.event === "onboarding_ui"
              ) {
                stream.flush()
              }
              if (chunk.event === "tool_status") {
                setFaceUsingTool(Boolean(chunk.using))
                // 用到了工具 → 记在当前这条回复上（「思考过程」那行右侧显示小图标；也会随 payload 入库）
                if (chunk.using) {
                  patchAssistant((m) => ({ ...m, payload: { ...m.payload, tools_used: true } }))
                }
              }
              if (chunk.event === "tina_mood" && typeof chunk.mood === "string") {
                const mood = String(chunk.mood).toUpperCase()
                if ((TINA_MOODS as readonly string[]).includes(mood)) {
                  setFaceMood(mood as TinaMood)
                }
              }
              if (chunk.event === "show_question" && chunk.question && typeof chunk.question === "object") {
                const q = chunk.question as ChatQuestionWidget["question"]
                const widget = { question: q }
                patchAssistant((m) => {
                  const widgets = m.payload?.widgets || []
                  if (widgets.some((w) => w.question.question_id === q.question_id)) return m
                  const blocks = appendWidgetBlock(m.payload?.blocks as never, widget)
                  return {
                    ...m,
                    payload: { ...m.payload, widgets: [...widgets, widget], blocks },
                  }
                })
              }
              if (chunk.event === "show_tip" && chunk.tip && typeof chunk.tip === "object") {
                const tip = chunk.tip as ChatTipPayload
                patchAssistant((m) => {
                  const tips = m.payload?.tips || []
                  if (tips.some((t) => t.id === tip.id)) return m
                  const blocks = appendTipBlock(m.payload?.blocks as never, tip)
                  return { ...m, payload: { ...m.payload, tips: [...tips, tip], blocks } }
                })
              }
              if (chunk.event === "show_plot" && chunk.plot && typeof chunk.plot === "object") {
                const plot = chunk.plot as ChatPlotPayload
                if (!Array.isArray(plot.expressions)) return
                setActiveCanvas({ type: "plot", plot })
                setCitationSidebarOpen(false)
                // 手机不弹侧栏：卡片已经内联出现在聊天流里，点它才放大
                if (window.innerWidth >= 1024) setCanvasSidebarOpen(true)
                patchAssistant((m) => {
                  const plots = m.payload?.plots || []
                  if (plots.some((p) => p.id === plot.id)) return m
                  const blocks = appendPlotBlock(m.payload?.blocks as never, plot)
                  return { ...m, payload: { ...m.payload, plots: [...plots, plot], blocks } }
                })
              }
              if (chunk.event === "show_canvas" && chunk.canvas && typeof chunk.canvas === "object") {
                const canvas = chunk.canvas as ChatHtmlCanvas
                if (typeof canvas.html !== "string" || !canvas.html.trim()) return
                setActiveCanvas({ type: "html", canvas })
                setCitationSidebarOpen(false)
                if (window.innerWidth >= 1024) setCanvasSidebarOpen(true)
                patchAssistant((m) => {
                  const canvases = m.payload?.canvases || []
                  if (canvases.some((c) => c.id === canvas.id)) return m
                  const blocks = appendCanvasBlock(m.payload?.blocks as never, canvas)
                  return { ...m, payload: { ...m.payload, canvases: [...canvases, canvas], blocks } }
                })
              }
              if (chunk.event === "quiz_mode") {
                const quiz: ChatQuizCanvas = {
                  id: `quiz-${Date.now()}`,
                  quizSessionId: null,
                  title: "刷题",
                }
                setQuizCanvas(quiz)
                setActiveCanvas({ type: "quiz", quiz })
                setCitationSidebarOpen(false)
                if (window.innerWidth >= 1024) setCanvasSidebarOpen(true)
                else setCanvasFullscreen(true)
                // 会话列表由面板自己拉（与刷题页同一份数据源）
              }
              if (chunk.event === "onboarding_ui" && chunk.item && typeof chunk.item === "object") {
                const item = chunk.item as { type: string; goal?: string }
                setMessages((prev) => {
                  const already = prev.some((msg) =>
                    (msg.payload?.onboarding || []).some((x) => {
                      if (item.type === "goal_card") return x.type === "goal_card" && x.goal === item.goal
                      if (item.type === "docs_card") return x.type === "docs_card"
                      if (item.type === "done") return x.type === "done"
                      return false
                    })
                  )
                  if (already) return prev
                  const id = liveAssistantIdRef.current
                  return prev.map((m) => {
                    if (m.id !== id) return m
                    const onboarding = m.payload?.onboarding || []
                    const blocks = appendOnboardingBlock(m.payload?.blocks as never, item)
                    return { ...m, payload: { ...m.payload, onboarding: [...onboarding, item], blocks } }
                  })
                })
              }
              if (chunk.event === "assistant_saved" && chunk.message_id) {
                // 等打字机队列排空后再换真实 id，避免滚动积压时后半段字写丢
                pendingRealId = String(chunk.message_id)
              }
              if (typeof chunk.content === "string") {
                const piece: string = chunk.content
                if (chunk.reasoning_content === true) {
                  if (crisisRef.current) applyStreamPiece(piece, true)
                  else stream.push(piece, "reasoning")
                } else {
                  stream.push(piece, "text")
                }
              }
              if (chunk.session_id && !sessionIdRef.current) {
                const sid = String(chunk.session_id)
                sessionIdRef.current = sid
                // 同上：自己建出来的会话不要再被受控 prop 触发一次 applySession
                appliedSessionRef.current = sid
                commitSessionId(sid)
                loadSessions()
              }
              if (Array.isArray(chunk.citations) && chunk.citations.length > 0) {
                messageCitations = chunk.citations as Citation[]
                patchAssistant((m) => ({ ...m, citations: messageCitations }))
              }
            },
          })
        } finally {
          stream.flush()
          stream.stop()
          if (pendingRealId) {
            const prevId = liveAssistantIdRef.current
            liveAssistantIdRef.current = pendingRealId
            setMessages((prev) => prev.map((m) => (m.id === prevId ? { ...m, id: pendingRealId! } : m)))
          }
          // flush 之后 collected 才是完整正文
          if (collected.trim()) onAssistantDoneRef.current?.(collected)
        }
      } catch (err: unknown) {
        let msg = err instanceof Error ? err.message : "请稍后重试"
        if (isSkillSelectionError(err)) {
          // P4-7：失效技能不再让整个会话发不出消息
          recoverFromStaleSkill(sessionIdRef.current)
          msg = STALE_SKILL_MESSAGE
        }
        patchAssistant((m) => ({ ...m, content: `❌ 发送失败：${msg}` }))
      } finally {
        streamingRef.current = false
        setIsStreaming(false)
        setFaceUsingTool(false)
        const queued = pendingFollowUpRef.current
        pendingFollowUpRef.current = null
        if (queued) sendTextRef.current(queued.text, [], queued.pluginContext)
      }
    },
    [collectionId, commitSessionId, enableCrisis, recoverFromStaleSkill],
  )

  /**
   * 发一条消息；返回是否真的发出去了。
   * 空内容 / 正在流式 / 危机逃逸中会被拒（输入框内容会保留）。
   */
  const sendText = useCallback(
    (text: string, attachmentIds: string[] = [], perSendContext?: PluginChatContext): boolean => {
      if (escaping) return false
      const trimmed = text.trim()
      if ((!trimmed && attachmentIds.length === 0) || streamingRef.current) return false
      // 只改「发给后端」的内容：气泡里还是用户原话，不然每条都顶着一大段上下文
      const outgoing = decorateRef.current ? decorateRef.current(trimmed) : trimmed
      void runSend(trimmed, attachmentIds, outgoing, perSendContext)
      return true
    },
    [escaping, runSend],
  )

  const sendTextRef = useRef(sendText)
  sendTextRef.current = sendText

  // 命令式句柄：路由层补发系统消息（危机流程）用
  useImperativeHandle(
    ref,
    () => ({
      sendMessage: (text: string, options?: { pluginContext?: PluginChatContext }) => {
        if (streamingRef.current) {
          pendingFollowUpRef.current = { text, pluginContext: options?.pluginContext }
          return
        }
        sendTextRef.current(text, [], options?.pluginContext)
      },
      isStreaming: () => streamingRef.current,
      /** 学习页换题：把此刻已有的消息整段收起，只留之后的新对话 */
      hideHistoryFromNow: () => {
        const list = messagesRef.current
        setHideThroughId(list.length ? list[list.length - 1].id : null)
      },
    }),
    [],
  )

  // 打开即发一条（带 q= 进来自动提问）：等历史恢复完、防重复
  const initialPromptSentRef = useRef<string | null>(null)
  useEffect(() => {
    if (!sessionReady) return
    const text = initialPrompt?.trim()
    if (!text) return
    if (initialPromptSentRef.current === text) return
    let cancelled = false
    const t = window.setTimeout(() => {
      if (cancelled) return
      // 真正发出去再记，避免 Strict Mode 清掉 timeout 后永远不发
      initialPromptSentRef.current = text
      sendTextRef.current(text)
      onInitialPromptSentRef.current?.()
    }, 280)
    return () => {
      cancelled = true
      window.clearTimeout(t)
    }
  }, [initialPrompt, sessionReady])

  // 场景上下文：把「正在刷哪场/哪题」告诉后端（目前只有 quiz 场景用得上）
  useEffect(() => {
    if (!sceneContext || !activeSessionId) return
    if (sceneContext.quizSessionId === undefined && sceneContext.questionId === undefined) return
    void chatApi
      .setQuizContext(activeSessionId, sceneContext.quizSessionId ?? null, sceneContext.questionId ?? null)
      .catch(() => {
        /* 同步失败不打扰用户 */
      })
  }, [sceneContext, activeSessionId])

  // 学习关卡：把「在学哪份计划 / 第几关 / 哪道题」告诉后端，
  // 这样用户自己在输入框手打的问题也带着上下文（不再只靠「问一句」拼的那段文字）
  const studyPlanId = sceneContext?.studyPlanId ?? null
  const studyLevelIndex = sceneContext?.studyLevelIndex ?? null
  const studyQuestionId = sceneContext?.studyQuestionId ?? null
  useEffect(() => {
    if (!activeSessionId) return
    if (!studyPlanId && studyQuestionId === null && studyLevelIndex === null) return
    void chatApi
      .setStudyContext(activeSessionId, {
        planId: studyPlanId,
        levelIndex: studyLevelIndex,
        questionId: studyQuestionId,
      })
      .catch(() => {
        /* 同步失败不打扰用户 */
      })
  }, [activeSessionId, studyPlanId, studyLevelIndex, studyQuestionId])

  // 离开关卡页时把上下文清掉（否则下次从历史里打开这条会话还会说「正在第 2 关」）
  useEffect(() => {
    if (!activeSessionId || !studyPlanId) return
    const sid = activeSessionId
    return () => {
      void chatApi.setStudyContext(sid, { planId: null }).catch(() => {})
    }
  }, [activeSessionId, studyPlanId])

  // 刷题画布状态抛给外部
  const quizModeState = useMemo<TinaQuizModeState>(
    () => ({
      active: Boolean(quizCanvas),
      quizSessionId: quizCanvas?.quizSessionId ?? null,
      title: quizCanvas?.title ?? null,
    }),
    [quizCanvas],
  )
  useEffect(() => {
    onQuizModeRef.current?.(quizModeState)
  }, [quizModeState])

  const handleWidgetResolved = useCallback(
    (questionId: string, next: ChatQuestionWidget, followUp: string) => {
      setMessages((prev) =>
        prev.map((m) => {
          if (!m.payload?.widgets?.some((w) => w.question.question_id === questionId)) return m
          return {
            ...m,
            payload: updateWidgetInPayload(m.payload, questionId, next),
          }
        })
      )
      if (streamingRef.current) {
        pendingFollowUpRef.current = { text: followUp }
      } else {
        sendText(followUp)
      }
    },
    [sendText],
  )

  const handleCitationClick = useCallback((citation: Citation) => {
    setActiveCitation(citation)
    setCitationSidebarOpen(true)
  }, [])

  const setHistorySidebarOpen = (next: boolean) => {
    setSidebarOpen(next)
    persistHistorySidebarOpen(next)
  }

  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null
  const streamingAssistant = isStreaming && lastMessage?.role === "assistant" ? lastMessage : null
  const faceThinking = Boolean(
    streamingAssistant &&
      Boolean(streamingAssistant.reasoning_content) &&
      !streamingAssistant.content &&
      !faceUsingTool,
  )
  const faceSpeaking = Boolean(streamingAssistant && Boolean(streamingAssistant.content) && !faceUsingTool)

  /** 画布/刷题面板与对话区互换左右位置（记住偏好，带过渡动画） */
  const toggleCanvasSide = useCallback(() => {
    const next = canvasSide === "right" ? "left" : "right"
    const apply = () => {
      setCanvasSide(next)
      try {
        localStorage.setItem(CANVAS_SIDE_KEY, next)
      } catch {
        /* ignore */
      }
    }
    // 现代浏览器：用 View Transitions 让两栏平滑换位（order 变化本身没有过渡）
    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => unknown
    }
    if (typeof doc.startViewTransition === "function") {
      doc.startViewTransition(() => {
        flushSync(apply)
      })
    } else {
      apply()
    }
  }, [canvasSide])

  /** 画布 / 函数图：窄屏开全屏层，宽屏开右侧栏。 */
  const openCanvasItem = useCallback((item: ChatCanvasItem) => {
    setActiveCanvas(item)
    if (item.type !== "quiz") setLastCanvasItem(item)
    setCitationSidebarOpen(false)
    if (typeof window !== "undefined" && window.innerWidth < 1024) setCanvasFullscreen(true)
    else setCanvasSidebarOpen(true)
  }, [])

  // 传给消息列表的回调必须稳定，否则 ChatMessage 的 memo 失效，打字时整列消息会重渲染（看着像闪）
  const handleOnboardingAction = useCallback((text: string) => {
    sendTextRef.current(text)
  }, [])

  const handlePlotOpen = useCallback(
    (plot: ChatPlotPayload) => openCanvasItem({ type: "plot", plot }),
    [openCanvasItem],
  )

  const handleCanvasOpen = useCallback(
    (canvas: ChatHtmlCanvas) => openCanvasItem({ type: "html", canvas }),
    [openCanvasItem],
  )

  /** 刷题面板：切换会话时同步 item 与后端上下文 */
  const quizPanelHandlers: QuizPanelHandlers = useMemo(
    () => ({
      onPickSession: (session: QuizSessionSummary) => {
        const next: ChatQuizCanvas = {
          id: quizCanvas?.id || `quiz-${Date.now()}`,
          quizSessionId: session.id,
          title: session.title || session.document_name || "刷题",
        }
        setQuizCanvas(next)
        setActiveCanvas({ type: "quiz", quiz: next })
        setCitationSidebarOpen(false)
        if (typeof window !== "undefined" && window.innerWidth >= 1024) setCanvasSidebarOpen(true)
      },
      onBackToPicker: () => {
        const next: ChatQuizCanvas = {
          id: quizCanvas?.id || `quiz-${Date.now()}`,
          quizSessionId: null,
          title: "刷题",
        }
        setQuizCanvas(next)
        setActiveCanvas({ type: "quiz", quiz: next })
      },
      onAskTina: (text: string) => {
        sendTextRef.current(text)
      },
      onContextChange: (quizSessionId, questionId) => {
        const sid = sessionIdRef.current
        if (!sid) return
        void chatApi.setQuizContext(sid, quizSessionId, questionId).catch(() => {
          /* 同步失败不打扰用户 */
        })
      },
      onOpenLibrary: () => {
        if (onOpenLibraryRef.current) onOpenLibraryRef.current()
        else navigate("/quiz")
      },
    }),
    [quizCanvas?.id, navigate],
  )

  // 刷题模式：只看最近这几轮（hideHistoryBefore 指定从哪条开始显示）
  const visibleMessages = useMemo(() => {
    // 欢迎语不算「历史」：任何情况下都留着，否则收起之后整屏空白
    const head = messages.length && messages[0].id === "welcome" ? messages.slice(0, 1) : []
    const rest = messages.slice(head.length)

    let cut = -1
    if (hideThroughId) {
      // 学习页换题时调 hideHistoryFromNow()：把「那一刻之前的消息」整段收起
      const idx = rest.findIndex((m) => m.id === hideThroughId)
      // 那条消息不在了（切了会话 / 被删）就不过滤，免得整屏空白
      if (idx >= 0) cut = idx
    } else if (hideHistoryBefore) {
      const idx = rest.findIndex((m) => m.id === hideHistoryBefore)
      if (idx > 0) cut = idx - 1
    }
    // 收起之后可能一条不剩（这个会话里只有一条编排卡片）：保持空列表，
    // 由下面渲染一句提示，而不是把历史又全放出来
    const shown = cut >= 0 ? [...head, ...rest.slice(cut + 1)] : messages
    // 关卡页里「本章关卡已排好」这张卡片没有信息量：按钮只会跳到当前页。
    // 收起历史的时序不保证一定生效（会话是异步加载的），所以这里再兜一层。
    return studyPlanId ? shown.filter((m) => !isOwnPlanCard(m, studyPlanId)) : shown
  }, [messages, hideHistoryBefore, hideThroughId, studyPlanId])

  return (
    <div className={cn("flex h-full", className)}>
      {/* ────── 左侧历史：桌面内联可折叠；手机用「小按钮 + 覆盖抽屉」 ────── */}
      {showHistory && (
        <TinaHistorySidebar
          open={sidebarOpen}
          onOpenChange={setHistorySidebarOpen}
          onNewSession={handleNewSession}
          sessions={sessions}
          sessionId={activeSessionId}
          onSelect={(s) => {
            handleSelectSession(s)
            setMobileHistoryOpen(false)
          }}
          onDelete={handleDeleteSession}
        />
      )}

      {/* ────── 对话主区域 ────── */}
      <div
        className={cn(
          "flex-1 flex flex-col min-w-0",
          // 画布挪到左边时，对话排到最后（右侧）
          canvasSide === "left" ? "lg:order-3" : "lg:order-2",
        )}
        style={{
          ...(keyboardInset > 0 ? { paddingBottom: keyboardInset } : null),
          // 换位动画用：View Transitions 按这个名字做独立过渡
          viewTransitionName: "chat-pane",
        }}
      >
        {/* 手机：历史是覆盖抽屉，用不占聊天位的小按钮唤出 */}
        <div className="lg:hidden shrink-0 flex items-center gap-2 px-3 pt-2">
          {showHistory && (
            <>
              <button
                type="button"
                onClick={() => setMobileHistoryOpen(true)}
                className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-full border border-line bg-paper text-caption text-ink-soft active:bg-paper-2"
              >
                <History className="w-3.5 h-3.5" strokeWidth={2} />
                历史
              </button>
              <div className="flex-1" />
            </>
          )}
          <button
            type="button"
            onClick={handleNewSession}
            className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-full border border-line bg-paper text-caption text-ink-soft active:bg-paper-2"
          >
            <Plus className="w-3.5 h-3.5" strokeWidth={2} />
            新对话
          </button>
        </div>
        {tinaPresence && (
          <div className="shrink-0 px-4 sm:px-8 pt-1">
            <div className="mx-auto" style={{ maxWidth: maxContentWidth }}>
              <TinaFacePanel
                key={faceEnterKey}
                mood={faceMood}
                speaking={faceSpeaking}
                thinking={faceThinking}
                usingTool={faceUsingTool}
              />
            </div>
          </div>
        )}
        <div
          ref={scrollRef}
          onScroll={onChatScroll}
          className="flex-1 overflow-y-auto overflow-x-hidden scroll-thin px-4 sm:px-8 py-5 sm:py-6 [overflow-anchor:none]"
        >
          {visibleMessages.length === 0 && !loadingHistory ? (
            // 收起历史后一条不剩时给一句提示，别让右栏看起来像坏了
            <div className="flex h-full items-center justify-center px-6 text-center">
              <p className="text-small leading-6 text-ink-tertiary">
                这一题的对话从这里开始
                <br />
                <span className="text-caption text-ink-disabled">
                  卡住就问：把题目或知识点丢进来，我按这一步讲
                </span>
              </p>
            </div>
          ) : (
            <TinaMessageList
              messages={visibleMessages}
              loading={loadingHistory}
              isStreaming={isStreaming}
              usingTool={faceUsingTool}
              maxWidth={maxContentWidth}
              onCitationClick={handleCitationClick}
              onWidgetResolved={handleWidgetResolved}
              onOnboardingAction={handleOnboardingAction}
              onPlotOpen={handlePlotOpen}
              onCanvasOpen={handleCanvasOpen}
            />
          )}
        </div>

        <TinaComposer
          onSend={sendText}
          disabled={isStreaming || loadingHistory}
          placeholder={
            composerPlaceholder || (tinaPresence ? "和 Tina 本体说点什么…" : "有什么想问 Tina 的…")
          }
          draftText={draftPrompt}
          maxWidth={maxContentWidth}
          skills={availableSkills}
          selectedSkillKey={selectedSkillKey}
          onSelectSkill={handleSelectSkill}
        />
      </div>

      {/* ────── 右侧画布 / 引用来源（桌面内联侧栏） ────── */}
      <div
        className={cn("hidden lg:flex min-h-0 h-full", canvasSide === "left" ? "lg:order-2" : "lg:order-3")}
        style={{ viewTransitionName: "canvas-pane" }}
      >
        {citationSidebarOpen ? (
          <ChatCitationSidebar
            open={citationSidebarOpen}
            onOpenChange={setCitationSidebarOpen}
            citation={activeCitation}
          />
        ) : (
          <ChatCanvasSidebar
            open={canvasSidebarOpen}
            onOpenChange={setCanvasSidebarOpen}
            item={activeCanvas}
            history={canvasHistory}
            onSelectItem={(it) => {
              setActiveCanvas(it)
              if (it.type !== "quiz") setLastCanvasItem(it)
              setCanvasSidebarOpen(true)
              setCitationSidebarOpen(false)
            }}
            onBack={() => setActiveCanvas(null)}
            quizPanel={quizPanelHandlers}
            side={canvasSide}
            onSwapSide={toggleCanvasSide}
            tabs={
              quizCanvas
                ? [
                    {
                      key: "quiz",
                      label: "刷题",
                      active: activeCanvas?.type === "quiz",
                      onClick: () => setActiveCanvas({ type: "quiz", quiz: quizCanvas }),
                    },
                    {
                      key: "canvas",
                      label: "画布",
                      active: activeCanvas?.type !== "quiz",
                      onClick: () => setActiveCanvas(lastCanvasItem),
                    },
                  ]
                : undefined
            }
          />
        )}
      </div>

      {/* ────── 手机：画布全屏层（聊天流里的小预览点开后进来） ────── */}
      {canvasFullscreen && activeCanvas && (
        <div className="lg:hidden fixed inset-0 z-[80] bg-paper flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
          <div className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-line">
            <span className="flex-1 truncate text-card-title font-semibold text-ink-primary">
              {activeCanvas.type === "plot"
                ? activeCanvas.plot.title?.trim() || "函数图"
                : activeCanvas.type === "quiz"
                  ? activeCanvas.quiz.title?.trim() || "刷题"
                  : activeCanvas.canvas.title?.trim() || "交互画布"}
            </span>
            <button
              type="button"
              onClick={() => setCanvasFullscreen(false)}
              className="w-8 h-8 rounded-md flex items-center justify-center text-ink-soft active:bg-paper-2"
              aria-label="关闭"
            >
              <X className="w-4 h-4" strokeWidth={2} />
            </button>
          </div>
          <div className={cn("flex-1 min-h-0", activeCanvas.type === "quiz" ? "overflow-hidden" : "p-2 overflow-hidden")}>
            {activeCanvas.type === "plot" ? (
              <div className="h-full overflow-y-auto scroll-thin">
                <ChatFunctionPlot plot={activeCanvas.plot} />
              </div>
            ) : activeCanvas.type === "quiz" ? (
              <QuizRunnerPanel
                quizSessionId={activeCanvas.quiz.quizSessionId ?? null}
                onPickSession={quizPanelHandlers.onPickSession}
                onBackToPicker={quizPanelHandlers.onBackToPicker}
                onAskTina={quizPanelHandlers.onAskTina}
                onContextChange={quizPanelHandlers.onContextChange}
                onOpenLibrary={quizPanelHandlers.onOpenLibrary}
              />
            ) : (
              <ChatHtmlFrame canvas={activeCanvas.canvas} zoom={1} />
            )}
          </div>
        </div>
      )}

      {/* ────── 手机：历史覆盖抽屉 ────── */}
      {showHistory && mobileHistoryOpen && (
        <div className="lg:hidden fixed inset-0 z-[75]">
          <div
            className="absolute inset-0 bg-ink/40 backdrop-blur-[2px]"
            onClick={() => setMobileHistoryOpen(false)}
          />
          <div className="absolute inset-y-0 left-0 w-[82%] max-w-[320px] bg-paper border-r border-line shadow-xl flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
            <div className="shrink-0 flex items-center gap-1 px-3 py-3 border-b border-line-light">
              <span className="flex-1 text-card-title font-semibold text-ink-primary">历史会话</span>
              <button
                type="button"
                onClick={() => {
                  handleNewSession()
                  setMobileHistoryOpen(false)
                }}
                className="w-8 h-8 rounded-md flex items-center justify-center text-ink-tertiary active:bg-paper-2"
                title="新建会话"
              >
                <Plus className="w-4 h-4" strokeWidth={2} />
              </button>
              <button
                type="button"
                onClick={() => setMobileHistoryOpen(false)}
                className="w-8 h-8 rounded-md flex items-center justify-center text-ink-tertiary active:bg-paper-2"
                aria-label="关闭"
              >
                <X className="w-4 h-4" strokeWidth={2} />
              </button>
            </div>
            <TinaHistoryList
              sessions={sessions}
              sessionId={activeSessionId}
              onSelect={(s) => {
                handleSelectSession(s)
                setMobileHistoryOpen(false)
              }}
              onDelete={handleDeleteSession}
            />
          </div>
        </div>
      )}
    </div>
  )
}
