import { useCallback, useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import {
  ArrowUp,
  BookOpen,
  CheckSquare,
  ChevronRight,
  FileText,
  FileUp,
  Image as ImageIcon,
  Library,
  Loader2,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelRightOpen,
  Play,
  Sparkles,
  X,
} from "lucide-react"

import { AppShell } from "@/components/layout/AppShell"
import { QuickActionCard } from "@/components/blocks/QuickActionCard"
import { TimeMotif } from "@/components/decor/PaperMotifs"
import { QuizBookCard } from "@/features/quiz/QuizBookCard"
import { Button } from "@/components/ui/button"
import { useAuth } from "@/context/AuthContext"
import { useUI } from "@/context/UIContext"
import { authApi, chatApi, checkServerHealth, getThumbnailUrl, kbApi, quizApi } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { MouseEvent as ReactMouseEvent } from "react"
import type { LucideIcon } from "lucide-react"
import type { KnowledgeDoc, QuizAnswerResult, QuizSession } from "@/types"

/**
 * 对话优先 · 第一版（真实前端 + 真后端 API）
 *
 * 布局：AppShell（既有 Sidebar / Topbar / StatusRail）+ 自定义主区
 *   主区 = 对话（上）+ 多功能画布（下，可放大全屏）+ 输入框（底）
 *
 * 已接真接口：
 *   GET  /kb/documents · /kb/documents/{id}/learning-path · /segments · /content
 *   POST /quiz/sessions · POST /quiz/sessions/{id}/answers
 *   POST /chat（模型未配置时回退本地话术）
 */

type DocLite = {
  id: string
  name: string
  type?: string
  status?: string
  zone?: string
  questionCount?: number
  wordCount?: number
}

type Chapter = { id: string; title: string; order: number; keyPoints: string[] }
type Msg = { id: string; role: "user" | "ai"; text: string }
type CanvasMode = "learn" | "quiz" | "docs" | "more"

const MAX_CHAT = 60

function newId() {
  return Math.random().toString(36).slice(2, 10)
}

function greetingText() {
  const h = new Date().getHours()
  if (h < 6) return "深夜好"
  if (h < 9) return "早上好"
  if (h < 12) return "上午好"
  if (h < 14) return "中午好"
  if (h < 18) return "下午好"
  return "晚上好"
}

function errText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  return msg.length > 120 ? `${msg.slice(0, 120)}…` : msg
}

function mapDoc(d: any): DocLite {
  return {
    id: String(d.id),
    name: String(d.name ?? "未命名资料"),
    type: d.type,
    status: d.status,
    zone: d.zone,
    questionCount: typeof d.questionCount === "number" ? d.questionCount : undefined,
    wordCount: typeof d.wordCount === "number" ? d.wordCount : undefined,
  }
}

/** 画布里复用资料页/学习页的 QuizBookCard，需要 KnowledgeDoc 形状 */
function toKnowledgeDoc(d: DocLite): KnowledgeDoc {
  return {
    id: d.id,
    name: d.name,
    type: (d.type as KnowledgeDoc["type"]) || "pdf",
    tags: [],
    status: (d.status as KnowledgeDoc["status"]) || "indexed",
    zone: d.zone,
    wordCount: d.wordCount ?? 0,
    updatedAt: "",
  }
}

const DEMO_DOCS: DocLite[] = [
  { id: "demo-flutter", name: "Flutter 核心组件", type: "pdf", status: "completed", zone: "study", questionCount: 48 },
  { id: "demo-lsc", name: "学习科学导论", type: "md", status: "completed", zone: "study", questionCount: 32 },
  { id: "demo-ds", name: "数据结构与算法", type: "pdf", status: "completed", zone: "study", questionCount: 64 },
]

const QUICK_CARDS: Array<{
  mode: CanvasMode
  title: string
  desc: string
  icon: LucideIcon
}> = [
  { mode: "learn", title: "学习", desc: "按目录一章一章学", icon: BookOpen },
  { mode: "quiz", title: "刷题", desc: "选范围，开一组", icon: CheckSquare },
  { mode: "docs", title: "资料", desc: "书架 · 伴读 · 目录", icon: Library },
  { mode: "more", title: "更多", desc: "插件 · 成就 · 设置", icon: MoreHorizontal },
]

export function DialogueFirstPage() {
  const { user } = useAuth()
  const { setSidebarCollapsed } = useUI()

  // 这个页面默认把左侧栏收成图标栏（仍可点开）
  useEffect(() => {
    setSidebarCollapsed(true)
  }, [setSidebarCollapsed])

  const [apiState, setApiState] = useState<"checking" | "ok" | "unauth" | "offline">("checking")
  const [docs, setDocs] = useState<DocLite[]>([])
  const [docsAreDemo, setDocsAreDemo] = useState(false)
  const [messages, setMessages] = useState<Msg[]>([])
  const [input, setInput] = useState("")
  const [composerBusy, setComposerBusy] = useState(false)

  const [mode, setMode] = useState<CanvasMode | null>(null)
  const [full, setFull] = useState(false)
  const [canvasWidth, setCanvasWidth] = useState(() => {
    try {
      const n = Number(localStorage.getItem("zhishi.tina.canvasWidth"))
      return n >= 280 ? n : 420
    } catch {
      return 420
    }
  })

  // 右侧画布拖宽：沿用 ChatCanvasSidebar 的手感（往左拖变宽，宽度持久化）
  const startDrag = (e: ReactMouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = canvasWidth
    const move = (ev: MouseEvent) => {
      const w = Math.max(300, Math.min(window.innerWidth * 0.72, startW + (startX - ev.clientX)))
      setCanvasWidth(w)
      try {
        localStorage.setItem("zhishi.tina.canvasWidth", String(Math.round(w)))
      } catch {
        /* ignore */
      }
    }
    const up = () => {
      window.removeEventListener("mousemove", move)
      window.removeEventListener("mouseup", up)
      document.body.style.cursor = ""
      document.body.style.userSelect = ""
    }
    document.body.style.cursor = "col-resize"
    document.body.style.userSelect = "none"
    window.addEventListener("mousemove", move)
    window.addEventListener("mouseup", up)
  }

  const [canvasError, setCanvasError] = useState("")

  const [learnView, setLearnView] = useState<"docs" | "detail" | "outline">("docs")
  const [activeDoc, setActiveDoc] = useState<DocLite | null>(null)
  const [chapters, setChapters] = useState<Chapter[]>([])
  const [openChapter, setOpenChapter] = useState("")
  const [activeChapter, setActiveChapter] = useState<Chapter | null>(null)
  const [learnBusy, setLearnBusy] = useState(false)

  const [docsView, setDocsView] = useState<"list" | "reader">("list")
  const [readerDoc, setReaderDoc] = useState<DocLite | null>(null)
  const [readerContent, setReaderContent] = useState("")
  const [readerSegments, setReaderSegments] = useState<Array<{ id: string; title?: string | null; content: string }>>([])
  const [readerIndex, setReaderIndex] = useState(0)
  const [tips, setTips] = useState<Array<{ id: string; page: number; text: string }>>([])
  const [readerBusy, setReaderBusy] = useState(false)

  const [quizView, setQuizView] = useState<"landing" | "wizard" | "run" | "done">("landing")
  const [quizBooks, setQuizBooks] = useState<string[]>([])
  const [quizCount, setQuizCount] = useState(5)
  const [quizModeSel, setQuizModeSel] = useState<"instant" | "deferred">("instant")
  const [quizNoAgent, setQuizNoAgent] = useState(false)
  const [session, setSession] = useState<QuizSession | null>(null)
  const [qIndex, setQIndex] = useState(0)
  const [selected, setSelected] = useState("")
  const [answerResult, setAnswerResult] = useState<QuizAnswerResult | null>(null)
  const [quizBusy, setQuizBusy] = useState(false)
  const [correctCount, setCorrectCount] = useState(0)

  const scrollRef = useRef<HTMLDivElement | null>(null)

  const pushAi = useCallback((text: string) => {
    setMessages((prev) => [...prev.slice(-MAX_CHAT), { id: newId(), role: "ai", text }])
  }, [])

  const pushUser = useCallback((text: string) => {
    setMessages((prev) => [...prev.slice(-MAX_CHAT), { id: newId(), role: "user", text }])
  }, [])

  const loadDocs = useCallback(async () => {
    try {
      const res: any = await kbApi.listDocuments(1, 50, undefined, { zone: "study" })
      const list = (res?.documents ?? []).map(mapDoc)
      if (list.length) {
        setDocs(list)
        setDocsAreDemo(false)
      } else {
        setDocs(DEMO_DOCS)
        setDocsAreDemo(true)
      }
    } catch {
      setDocs(DEMO_DOCS)
      setDocsAreDemo(true)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const health = await checkServerHealth()
        if (cancelled) return
        if (!health.ok) {
          setApiState("offline")
          setDocs(DEMO_DOCS)
          setDocsAreDemo(true)
          return
        }
        const status: any = await authApi.status()
        if (cancelled) return
        if (status?.authenticated) {
          setApiState("ok")
          await loadDocs()
        } else {
          setApiState("unauth")
          setDocs(DEMO_DOCS)
          setDocsAreDemo(true)
        }
      } catch {
        if (!cancelled) {
          setApiState("offline")
          setDocs(DEMO_DOCS)
          setDocsAreDemo(true)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [loadDocs])

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages])

  const openCanvas = useCallback((next: CanvasMode) => {
    setMode(next)
    setCanvasError("")
    setFull(false)
    if (next === "learn") setLearnView("docs")
    if (next === "quiz") setQuizView("landing")
    if (next === "docs") setDocsView("list")
  }, [])

  // 演示模式：/tina?demo=learn|quiz|docs|more 直接展开对应画布（免登录也能看）
  useEffect(() => {
    const demo = new URLSearchParams(window.location.search).get("demo")
    if (demo === "learn" || demo === "quiz" || demo === "docs" || demo === "more") {
      openCanvas(demo)
    }
  }, [openCanvas])
  const openChapterList = useCallback(async (doc: DocLite) => {
    setActiveDoc(doc)
    setLearnView("detail")
    setOpenChapter("")
    setCanvasError("")
    setLearnBusy(true)
    try {
      const lp: any = await kbApi.getLearningPath(doc.id)
      const list: Chapter[] = (lp?.chapters ?? []).map((c: any, i: number) => ({
        id: String(c.id || `ch-${i}`),
        title: String(c.title || `第 ${i + 1} 章`),
        order: Number(c.order) || i + 1,
        keyPoints: (c.key_points ?? [])
          .map((k: any) => (typeof k === "string" ? k : k?.text ?? k?.title ?? ""))
          .filter(Boolean),
      }))
      if (list.length) {
        setChapters(list)
      } else {
        const segRes: any = await kbApi.getDocumentSegments(doc.id)
        const segs = (segRes?.segments ?? []) as any[]
        const fromSeg = segs
          .filter((s) => s?.title)
          .map((s, i) => ({ id: String(s.id), title: String(s.title), order: i + 1, keyPoints: [] as string[] }))
        setChapters(fromSeg.length ? fromSeg : [{ id: "full", title: "全文", order: 1, keyPoints: ["从第一段开始通读"] }])
      }
    } catch (e) {
      setCanvasError(`目录读取失败：${errText(e)}`)
      setChapters([{ id: "full", title: "全文", order: 1, keyPoints: ["从第一段开始通读"] }])
    } finally {
      setLearnBusy(false)
    }
  }, [])

  const startChapter = useCallback(
    (ch: Chapter) => {
      setActiveChapter(ch)
      setLearnView("outline")
      pushAi(`进入「${ch.title}」。这一章按知识点一关一关来，讲完用这道资料里的真题测你。`)
    },
    [pushAi],
  )

  const levelList = (ch: Chapter | null) => {
    if (!ch) return []
    const points = ch.keyPoints.length ? ch.keyPoints : ["核心概念", "典型例题", "易错点"]
    return points.map((p, i) => ({ id: `${ch.id}-lv-${i}`, title: p || `第 ${i + 1} 关` }))
  }

  const startQuizForDoc = useCallback(
    async (doc: DocLite) => {
      setMode("quiz")
      setCanvasError("")
      setQuizView("run")
      setSession(null)
      setQIndex(0)
      setSelected("")
      setAnswerResult(null)
      setCorrectCount(0)
      setQuizBusy(true)
      try {
        const res: any = await quizApi.createSession({ document_id: doc.id, count: 1, title: `${doc.name} · 随堂测` })
        setSession(res as QuizSession)
        pushAi(`出了一道「${doc.name}」的题，在下面答。`)
      } catch (e) {
        setQuizView("wizard")
        setCanvasError(`创建刷题失败：${errText(e)}`)
      } finally {
        setQuizBusy(false)
      }
    },
    [pushAi],
  )

  const startLevel = useCallback(
    async (doc: DocLite, levelTitle: string) => {
      pushUser(`教我这一关：${levelTitle}`)
      pushAi(`这一关只讲一个点：${levelTitle}。答对真题才算过。`)
      await startQuizForDoc(doc)
    },
    [pushAi, pushUser, startQuizForDoc],
  )

  const startQuiz = useCallback(async () => {
    setCanvasError("")
    if (!quizBooks.length) {
      setCanvasError("先选一本资料")
      return
    }
    setQuizBusy(true)
    try {
      const res: any = await quizApi.createSession({
        document_id: quizBooks[0],
        count: quizCount,
        sort: quizModeSel === "deferred" ? "type" : undefined,
        title: "对话优先 · 新刷题",
      })
      setSession(res as QuizSession)
      setQIndex(0)
      setSelected("")
      setAnswerResult(null)
      setCorrectCount(0)
      setQuizView("run")
      pushAi(`开刷：${res.total_questions} 道题。${quizNoAgent ? "这组不叫 Tina，专心做。" : "卡住可以随时问我。"}`)
    } catch (e) {
      setCanvasError(`创建刷题失败：${errText(e)}`)
    } finally {
      setQuizBusy(false)
    }
  }, [pushAi, quizBooks, quizCount, quizModeSel, quizNoAgent])

  const currentQuestion = session?.questions?.[qIndex] ?? null

  const submitAnswer = useCallback(async () => {
    if (!session || !currentQuestion || quizBusy) return
    setQuizBusy(true)
    try {
      const res: any = await quizApi.submitAnswer(session.id, {
        question_id: currentQuestion.question_id,
        user_answer: selected,
      })
      setAnswerResult(res as QuizAnswerResult)
      if (res?.status === "correct") setCorrectCount((n) => n + 1)
    } catch (e) {
      setCanvasError(`提交失败：${errText(e)}`)
    } finally {
      setQuizBusy(false)
    }
  }, [currentQuestion, quizBusy, selected, session])

  const nextQuestion = useCallback(() => {
    if (!session) return
    setSelected("")
    setAnswerResult(null)
    if (qIndex + 1 >= session.questions.length) setQuizView("done")
    else setQIndex((i) => i + 1)
  }, [qIndex, session])

  const openReader = useCallback(async (doc: DocLite) => {
    setReaderDoc(doc)
    setDocsView("reader")
    setReaderIndex(0)
    setReaderBusy(true)
    setCanvasError("")
    try {
      const [contentRes, segRes]: any[] = await Promise.all([
        kbApi.getDocumentContent(doc.id),
        kbApi.getDocumentSegments(doc.id),
      ])
      setReaderContent(String(contentRes?.content ?? ""))
      setReaderSegments(
        (segRes?.segments ?? []).map((s: any) => ({ id: String(s.id), title: s.title ?? null, content: String(s.content ?? "") })),
      )
    } catch (e) {
      setCanvasError(`正文读取失败：${errText(e)}`)
      setReaderContent("")
      setReaderSegments([])
    } finally {
      setReaderBusy(false)
    }
  }, [])

  const addTip = useCallback(() => {
    if (!readerDoc) return
    const seg = readerSegments[readerIndex]
    const text = (seg?.content ?? readerContent).split("\n").filter(Boolean)[0] ?? ""
    if (!text) return
    setTips((prev) => [...prev, { id: newId(), page: readerIndex + 1, text: text.slice(0, 80) }])
    pushAi(`tip 收到了（第 ${readerIndex + 1} 段）。之后翻到这里我会带出来。`)
  }, [pushAi, readerContent, readerDoc, readerIndex, readerSegments])

  const send = useCallback(async () => {
    const text = input.trim()
    if (!text || composerBusy) return
    setInput("")
    pushUser(text)
    setComposerBusy(true)
    try {
      if (/学习|章节|课程|刷这一章/.test(text)) {
        openCanvas("learn")
        pushAi("我把你的资料整理到下面了。挑一本，从目录开始。")
        return
      }
      if (/刷题|做题|出题|练/.test(text)) {
        openCanvas("quiz")
        pushAi("刷题在下面。点「开始刷题」，先选资料和数量。")
        return
      }
      if (/资料|伴读|原文|读/.test(text)) {
        openCanvas("docs")
        pushAi("资料架在下面。点一本就能伴读，也可以存 tip。")
        return
      }
      if (apiState === "ok") {
        const res: any = await Promise.race([
          chatApi.send({ content: text, stream: false }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 12000)),
        ])
        const reply = String(res?.content ?? res?.message ?? "").trim()
        pushAi(reply || "我在。可以让我带你学一章，或者直接开一组题。")
        return
      }
      pushAi("现在连的是真实后端，但还没登录，所以只能看演示数据。登录后我能读你的资料、按目录带你学、用你的题库测你。")
    } catch {
      pushAi("模型这会儿没接上。你可以在下面选「学习 / 刷题 / 资料」，画布里的数据是真的。")
    } finally {
      setComposerBusy(false)
    }
  }, [apiState, composerBusy, input, openCanvas, pushAi, pushUser])

  return (
    <AppShell noPadding maxWidth={null}>
      <div className="relative grid h-full min-h-0 grid-cols-[minmax(0,1fr)_auto] grid-rows-[minmax(0,1fr)_auto]">
        <div ref={scrollRef} className="scroll-thin col-start-1 row-start-1 min-h-0 overflow-y-auto">
          <div className="mx-auto w-full max-w-[860px] px-4 py-6 md:px-8">
            <header className="mb-4 flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h1 className="font-display text-display-m text-ink">
                  {greetingText()}，{user.nickname || "同学"}
                </h1>
                <p className="mt-1 text-caption text-ink-tertiary">
                  今天想从哪儿开始？点一张卡片，或者直接在下面跟我说。
                </p>
              </div>
              <TimeMotif hour={new Date().getHours()} className="mt-1 hidden h-12 w-16 shrink-0 text-sea/60 sm:block" />
            </header>

            {apiState !== "ok" && (
              <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-line-soft bg-surface px-4 py-2.5 text-caption text-ink-secondary">
                <span
                  className={cn(
                    "h-2 w-2 shrink-0 rounded-full",
                    apiState === "checking" ? "bg-ink-disabled" : apiState === "unauth" ? "bg-[#c45c26]" : "bg-danger",
                  )}
                />
                {apiState === "checking" && "正在检测后端连接…"}
                {apiState === "unauth" && (
                  <>
                    后端已连接，但当前未登录，画布里是演示资料。
                    <Link to="/login" className="text-sea hover:underline">去登录</Link>
                  </>
                )}
                {apiState === "offline" && "没有连上后端，先用演示资料；可在设置里检查服务器地址。"}
              </div>
            )}

            <div className="mt-5 grid grid-cols-2 gap-3">
              {QUICK_CARDS.map((card) => (
                <QuickActionCard
                  key={card.mode}
                  icon={card.icon}
                  title={card.title}
                  description={card.desc}
                  onClick={() => openCanvas(card.mode)}
                />
              ))}
            </div>

            <div className="mt-6 space-y-4">
              <div className="max-w-[78%] text-body leading-relaxed text-ink">
                我是 Tina。可以从上面的卡片开始，也可以直接问我“今天学什么 / 帮我出几道题”。
              </div>
              {messages.map((m) =>
                m.role === "user" ? (
                  <div key={m.id} className="flex justify-end">
                    <div className="max-w-[78%] rounded-[4px] bg-sea px-4 py-2.5 text-body leading-relaxed text-paper">{m.text}</div>
                  </div>
                ) : (
                  <div key={m.id} className="max-w-[85%] text-body leading-relaxed text-ink">{m.text}</div>
                ),
              )}
            </div>
          </div>
        </div>

        <section
          className={cn(
            "relative col-start-2 row-span-2 row-start-1 flex h-full min-h-0 flex-col border-l border-line-soft bg-surface/60 transition-[width] duration-200",
            full && "absolute inset-0 z-40 w-auto",
          )}
          style={{ width: full ? undefined : mode ? canvasWidth : 44 }}
        >
          {mode ? (
            <>
              {!full && (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="拖动调整画布宽度"
                  title="拖动调整宽度"
                  onMouseDown={startDrag}
                  className="absolute left-0 top-0 bottom-0 z-20 flex w-1.5 -translate-x-1/2 cursor-col-resize items-center justify-center group"
                >
                  <span className="h-10 w-1 rounded-full bg-line-soft transition-colors group-hover:bg-sea/50" />
                </div>
              )}
              <div className="flex shrink-0 items-center gap-2 border-b border-line-soft bg-paper/70 px-3 py-3">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] bg-sea-subtle text-sea">
                  {mode === "learn" ? <BookOpen className="h-3.5 w-3.5" /> : mode === "quiz" ? <CheckSquare className="h-3.5 w-3.5" /> : mode === "docs" ? <Library className="h-3.5 w-3.5" /> : <MoreHorizontal className="h-3.5 w-3.5" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-card-title font-semibold text-ink-primary">
                    {mode === "learn" ? "学习" : mode === "quiz" ? "刷题" : mode === "docs" ? "资料" : "更多"}
                  </div>
                  <div className="truncate text-caption text-ink-tertiary">
                    {mode === "learn" ? "按目录一章一章学" : mode === "quiz" ? "选范围 → 开练" : mode === "docs" ? "书架 · 伴读" : "还没想好"}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setFull((v) => !v)}
                    title={full ? "还原" : "放大到整页"}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
                  >
                    {full ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode(null)}
                    title="收起画布"
                    className="flex h-7 w-7 items-center justify-center rounded-md text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>

              <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-3">
                <div className="mx-auto w-full max-w-[1000px]">
                  {canvasError && (
                    <div className="mb-3 rounded-[4px] border border-danger/20 bg-danger-soft px-3 py-2 text-caption text-danger">
                      {canvasError}
                    </div>
                  )}
                  {mode === "learn" && (
                    <LearnCanvas
                      docs={docs}
                      demo={docsAreDemo}
                      view={learnView}
                      busy={learnBusy}
                      doc={activeDoc}
                      chapters={chapters}
                      openChapter={openChapter}
                      activeChapter={activeChapter}
                      levels={levelList(activeChapter)}
                      onPickDoc={openChapterList}
                      onToggleChapter={(id) => setOpenChapter((v) => (v === id ? "" : id))}
                      onStartChapter={startChapter}
                      onBack={() => setLearnView("docs")}
                      onBackToDetail={() => setLearnView("detail")}
                      onStartLevel={(title) => activeDoc && startLevel(activeDoc, title)}
                    />
                  )}
                  {mode === "quiz" && (
                    <QuizCanvas
                      docs={docs}
                      demo={docsAreDemo}
                      view={quizView}
                      busy={quizBusy}
                      books={quizBooks}
                      count={quizCount}
                      modeSel={quizModeSel}
                      noAgent={quizNoAgent}
                      session={session}
                      qIndex={qIndex}
                      selected={selected}
                      result={answerResult}
                      correctCount={correctCount}
                      onBooks={setQuizBooks}
                      onCount={setQuizCount}
                      onMode={setQuizModeSel}
                      onNoAgent={setQuizNoAgent}
                      onStart={startQuiz}
                      onSelect={setSelected}
                      onSubmit={submitAnswer}
                      onNext={nextQuestion}
                      onRestart={() => { setQuizView("landing"); setSession(null); setQuizBooks([]) }}
                      onGoWizard={() => setQuizView("wizard")}
                    />
                  )}
                  {mode === "docs" && (
                    <DocsCanvas
                      docs={docs}
                      demo={docsAreDemo}
                      view={docsView}
                      busy={readerBusy}
                      doc={readerDoc}
                      content={readerContent}
                      segments={readerSegments}
                      index={readerIndex}
                      tips={tips}
                      onPickDoc={openReader}
                      onBack={() => setDocsView("list")}
                      onIndex={setReaderIndex}
                      onTip={addTip}
                    />
                  )}
                  {mode === "more" && (
                    <div className="grid grid-cols-1 gap-2">
                      {["英语卷子", "插件", "成就", "学习计划", "笔记", "设置"].map((t) => (
                        <div key={t} className="rounded-xl border border-line-soft bg-paper p-4">
                          <div className="text-body font-medium text-ink">{t}</div>
                          <div className="mt-1 text-caption text-ink-soft">这一版先留入口，下一页再补。</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : (
            <button
              type="button"
              onClick={() => openCanvas("learn")}
              className="flex h-full w-full flex-col items-center justify-center gap-2 text-ink-tertiary transition-colors hover:text-primary"
              title="展开画布"
            >
              <PanelRightOpen className="h-4 w-4" />
              <span className="text-caption font-medium [writing-mode:vertical-rl] tracking-wider">画布</span>
            </button>
          )}
        </section>

        <div className="col-start-1 row-start-2 px-4 pb-3 pt-3 sm:px-8">
          <div className="mx-auto w-full max-w-[860px] rounded-[24px] border border-line bg-surface shadow-xs transition-all focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/10">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void send()
                }
              }}
              rows={1}
              placeholder="和 Tina 说点什么…（Enter 发送）"
              className="max-h-40 w-full resize-none bg-transparent px-4 pt-3 text-body leading-relaxed text-ink placeholder:text-ink-tertiary focus:outline-none"
            />
            <div className="flex items-center justify-between px-2 pb-2">
              <div className="flex items-center gap-1">
                <Button variant="ghost" size="icon-sm" title="上传图片（下一步接 uploadsApi）" disabled>
                  <ImageIcon className="h-4 w-4" />
                </Button>
                <Button variant="ghost" size="icon-sm" title="上传资料（下一步接 kbApi.upload）" disabled>
                  <FileUp className="h-4 w-4" />
                </Button>
                <span className="ml-1 hidden text-[10px] text-ink-disabled sm:inline">图片 / 资料上传：下一步接解析接口</span>
              </div>
              <Button size="sm" onClick={() => void send()} disabled={!input.trim() || composerBusy}>
                {composerBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
                发送
              </Button>
            </div>
          </div>
        </div>
      </div>
    </AppShell>
  )
}

function LearnCanvas(props: {
  docs: DocLite[]
  demo: boolean
  view: "docs" | "detail" | "outline"
  busy: boolean
  doc: DocLite | null
  chapters: Chapter[]
  openChapter: string
  activeChapter: Chapter | null
  levels: Array<{ id: string; title: string }>
  onPickDoc: (doc: DocLite) => void
  onToggleChapter: (id: string) => void
  onStartChapter: (ch: Chapter) => void
  onBack: () => void
  onBackToDetail: () => void
  onStartLevel: (title: string) => void
}) {
  const [coverError, setCoverError] = useState(false)
  if (props.view === "docs") {
    return (
      <div>
        <div className="mb-3">
          <div className="font-display text-display-m text-ink">选一本书开始</div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {props.docs.map((d) => (
            <QuizBookCard key={d.id} doc={toKnowledgeDoc(d)} onClick={() => void props.onPickDoc(d)} />
          ))}
        </div>
        {props.busy && <div className="mt-3 text-caption text-ink-tertiary">读取目录中…</div>}
      </div>
    )
  }

  if (props.view === "detail" && props.doc) {
    return (
      <div>
        <button type="button" onClick={props.onBack} className="mb-2 text-caption text-ink-soft hover:text-sea">← 学习</button>
        <div className="mb-4 flex items-start gap-3">
          <div className="relative aspect-[3/4] w-20 shrink-0 overflow-hidden rounded-xl border border-line-soft bg-gradient-to-br from-primary/10 to-surface-soft">
            {coverError ? (
              <div className="flex h-full items-center justify-center text-ink-tertiary">
                <FileText className="h-7 w-7" strokeWidth={1.5} />
              </div>
            ) : (
              <img
                src={getThumbnailUrl(props.doc.id)}
                alt={props.doc.name}
                className="h-full w-full object-cover"
                onError={() => setCoverError(true)}
              />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="font-display text-title-s text-ink">{props.doc.name}</div>
            <div className="mt-1 text-caption text-ink-tertiary">
              {props.chapters.length ? `${props.chapters.length} 章` : "目录解析中"} · {props.doc.type?.toUpperCase() || "DOC"}
            </div>
            <div className="mt-2 text-caption text-ink-tertiary">目录来自 /kb/documents/{"{id}"}/learning-path</div>
          </div>
        </div>
        <div className="space-y-2">
          {props.chapters.map((ch, i) => {
            const open = props.openChapter === ch.id
            return (
              <div key={ch.id} className={cn("rounded-xl border border-line-soft bg-paper", open && "border-sea/40")}>
                <button type="button" onClick={() => props.onToggleChapter(ch.id)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left">
                  <span className={cn("flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[11px] font-semibold", open ? "bg-sea text-paper" : "bg-paper-2 text-sea")}>
                    {i + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body text-ink">{ch.title}</span>
                    <span className="text-caption text-ink-soft">{ch.keyPoints.length ? `${ch.keyPoints.length} 个知识点` : "点开看要点"}</span>
                  </span>
                  <ChevronRight className={cn("h-4 w-4 text-ink-disabled transition-transform", open && "rotate-90 text-sea")} />
                </button>
                {open && (
                  <div className="border-t border-line-soft px-3 pb-3 pt-2 pl-12">
                    <ul className="space-y-1">
                      {(ch.keyPoints.length ? ch.keyPoints : ["从头开始学这一章"]).map((p) => (
                        <li key={p} className="flex gap-2 text-caption text-ink-secondary">
                          <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-sea/50" />
                          {p}
                        </li>
                      ))}
                    </ul>
                    <Button size="sm" className="mt-2" onClick={() => props.onStartChapter(ch)}>
                      <Play className="h-3.5 w-3.5" />
                      开始吧
                    </Button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  return (
    <div>
      <button type="button" onClick={props.onBackToDetail} className="mb-2 text-caption text-ink-soft hover:text-sea">
        ← {props.doc?.name || "资料"}
      </button>
      <div className="mb-3 font-display text-display-m text-ink">{props.activeChapter?.title}</div>
      <div className="space-y-2">
        {props.levels.map((lv, i) => (
          <button
            key={lv.id}
            type="button"
            onClick={() => props.onStartLevel(lv.title)}
            className="flex w-full items-center gap-3 rounded-xl border border-line-soft bg-paper transition-colors hover:border-sea/40 px-3 py-2.5 text-left"
          >
            <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-caption font-semibold", i === 0 ? "bg-sea text-paper" : "bg-paper-2 text-ink-soft")}>
              {i + 1}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body text-ink">{lv.title}</span>
              <span className="text-caption text-ink-soft">讲完用这道资料里的真题测你，答对才算过</span>
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-ink-disabled" />
          </button>
        ))}
      </div>
      <p className="mt-3 text-caption text-ink-soft">关卡内容来自目录知识点；测试题来自真实题库（POST /quiz/sessions 按资料抽题）。</p>
    </div>
  )
}

function QuizCanvas(props: {
  docs: DocLite[]
  demo: boolean
  view: "landing" | "wizard" | "run" | "done"
  busy: boolean
  books: string[]
  count: number
  modeSel: "instant" | "deferred"
  noAgent: boolean
  session: QuizSession | null
  qIndex: number
  selected: string
  result: QuizAnswerResult | null
  correctCount: number
  onBooks: (v: string[]) => void
  onCount: (v: number) => void
  onMode: (v: "instant" | "deferred") => void
  onNoAgent: (v: boolean) => void
  onStart: () => void
  onSelect: (v: string) => void
  onSubmit: () => void
  onNext: () => void
  onRestart: () => void
  onGoWizard: () => void
}) {
  if (props.view === "landing") {
    return (
      <div className="grid grid-cols-1 gap-2">
        <div className="rounded-xl border border-line-soft bg-paper p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-sea-subtle text-sea">
              <CheckSquare className="h-5 w-5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="font-display text-display-m text-ink">刷题</div>
              <div className="text-caption text-ink-soft">先选资料和数量，开一组真的会话（后端返回真实题目）。</div>
            </div>
            <Button onClick={props.onGoWizard}>
              <Sparkles className="h-4 w-4" />
              开始刷题
            </Button>
          </div>
        </div>
        <div className="rounded-xl border border-line-soft bg-paper p-4">
          <div className="text-body font-medium text-ink">上次刷题</div>
          <div className="mt-1 text-caption text-ink-soft">
            {props.session ? `会话 ${props.session.id.slice(0, 8)} · ${props.session.total_questions} 题` : "还没有进行中的会话"}
          </div>
          <Button variant="secondary" size="sm" className="mt-2" onClick={props.onGoWizard}>新开一组</Button>
        </div>
        <div className="rounded-xl border border-line-soft bg-paper p-4">
          <div className="text-body font-medium text-ink">接了什么</div>
          <div className="mt-1 text-caption text-ink-soft">POST /quiz/sessions 建会话；POST /quiz/sessions/{"{id}"}/answers 提交判题。</div>
        </div>
      </div>
    )
  }

  if (props.view === "wizard") {
    return (
      <div>
        <div className="mb-1 font-display text-display-m text-ink">选一本书开始</div>
        <div className="mb-3 text-caption text-ink-soft">第一版先支持单本（多本混合后续接 question_ids 组题）。</div>
        <div className="grid grid-cols-1 gap-2">
          {props.docs.map((d) => {
            const on = props.books.includes(d.id)
            return (
              <button
                key={d.id}
                type="button"
                onClick={() => props.onBooks(on ? [] : [d.id])}
                className={cn(
                  "flex items-center gap-3 rounded-[4px] border px-3 py-2.5 text-left",
                  on ? "border-sea bg-sea-subtle/50" : "border-line-light bg-surface hover:border-sea/40",
                )}
              >
                <span className="flex h-9 w-7 items-center justify-center rounded-[4px] bg-paper-2 text-[9px] text-ink-soft">
                  {d.type?.toUpperCase() || "DOC"}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-body text-ink">{d.name}</span>
                  <span className="text-caption text-ink-soft">{d.questionCount ?? 0} 题</span>
                </span>
                {on && <CheckSquare className="ml-auto h-4 w-4 text-sea" />}
              </button>
            )
          })}
        </div>

        <div className="mt-4 grid grid-cols-1 gap-2">
          <div>
            <div className="mb-1 text-caption text-ink-soft">数量</div>
            <div className="flex gap-2">
              {[3, 5, 10].map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => props.onCount(n)}
                  className={cn("h-8 rounded-full border px-3 text-caption", props.count === n ? "border-sea bg-sea text-paper" : "border-line-light bg-surface text-ink-soft")}
                >
                  {n} 题
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1 text-caption text-ink-soft">作答方式</div>
            <div className="flex gap-2">
              {([["instant", "即时判题"], ["deferred", "做完统一看"]] as const).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => props.onMode(v)}
                  className={cn("h-8 rounded-full border px-3 text-caption", props.modeSel === v ? "border-sea bg-sea text-paper" : "border-line-light bg-surface text-ink-soft")}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <label className="mt-4 flex items-center gap-2 text-caption text-ink-soft">
          <input type="checkbox" checked={props.noAgent} onChange={(e) => props.onNoAgent(e.target.checked)} className="h-4 w-4 accent-[rgb(var(--sea-rgb))]" />
          不需要 Tina 辅导（答题时画布放大）
        </label>

        <div className="mt-4 flex items-center gap-2">
          <Button onClick={props.onStart} disabled={props.busy || !props.books.length}>
            {props.busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            开始刷题
          </Button>
          <span className="text-caption text-ink-soft">{props.demo ? "演示资料不能建真会话；登录后可用。" : "题目由真实后端返回。"}</span>
        </div>
      </div>
    )
  }

  if (props.view === "done") {
    const total = props.session?.total_questions ?? 0
    const pct = total ? Math.round((props.correctCount / total) * 100) : 0
    return (
      <div className="py-6 text-center">
        <div className="font-display text-page-title text-ink">{pct}%</div>
        <div className="mt-1 text-caption text-ink-soft">{total} 题 · 答对 {props.correctCount} 题</div>
        <div className="mt-4 flex justify-center gap-2">
          <Button variant="secondary" onClick={props.onRestart}>返回刷题</Button>
          <Button onClick={props.onGoWizard}>再来一组</Button>
        </div>
      </div>
    )
  }

  const q = props.session?.questions?.[props.qIndex]
  if (!q) {
    return <div className="py-8 text-center text-caption text-ink-soft">{props.busy ? "正在创建会话…" : "没有题目（这本文档还没生成题）。"}</div>
  }
  const total = props.session?.total_questions ?? 0
  const options = (q.options ?? []) as Array<{ key: string; text: string }>
  const result = props.result

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-paper-2 px-2 py-0.5 text-[11px] text-ink-soft">第 {props.qIndex + 1} / {total} 题</span>
        <span className="rounded-full bg-sea-subtle px-2 py-0.5 text-[11px] text-sea">{q.question_type || "single_choice"}</span>
        <span className="ml-auto text-[11px] text-ink-soft">会话 {props.session?.id.slice(0, 8)}</span>
      </div>
      <div className="rounded-xl border border-line-soft bg-paper p-4">
        <div className="text-body font-medium leading-relaxed text-ink">{q.stem}</div>
        <div className="mt-3 space-y-2">
          {options.map((opt) => {
            const chosen = props.selected === opt.key
            const right = result ? (result.correct_answer ? result.correct_answer === opt.key : result.status === "correct" && chosen) : false
            const wrongPick = Boolean(result) && chosen && result?.status !== "correct"
            return (
              <button
                key={opt.key}
                type="button"
                disabled={!!result}
                onClick={() => props.onSelect(opt.key)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-[4px] border px-3 py-2 text-left text-body",
                  right ? "border-sea bg-sea-subtle/60" : wrongPick ? "border-danger/40 bg-danger-soft/60" : chosen ? "border-sea bg-sea-subtle/40" : "border-line-light bg-surface hover:border-sea/40",
                )}
              >
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-paper-2 text-[11px] text-ink-soft">{opt.key}</span>
                {opt.text}
              </button>
            )
          })}
        </div>
        {result && (
          <div className={cn("mt-3 rounded-[4px] px-3 py-2 text-caption", result.status === "correct" ? "bg-sea-subtle text-sea" : "bg-danger-soft text-danger")}>
            {result.status === "correct" ? "答对了。" : result.status === "unknown" ? "已标记不会。" : "答错了。"}
            {result.explanation ? ` ${result.explanation}` : ""}
          </div>
        )}
      </div>
      <div className="mt-3 flex items-center gap-2">
        {result ? (
          <Button onClick={props.onNext}>
            {props.qIndex + 1 >= total ? "看结果" : "下一题"}
            <ChevronRight className="h-4 w-4" />
          </Button>
        ) : (
          <Button onClick={props.onSubmit} disabled={!props.selected || props.busy}>
            {props.busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            提交
          </Button>
        )}
        <span className="text-caption text-ink-soft">答案会 POST 到真实会话，判题结果后端返回。</span>
      </div>
    </div>
  )
}

function DocsCanvas(props: {
  docs: DocLite[]
  demo: boolean
  view: "list" | "reader"
  busy: boolean
  doc: DocLite | null
  content: string
  segments: Array<{ id: string; title?: string | null; content: string }>
  index: number
  tips: Array<{ id: string; page: number; text: string }>
  onPickDoc: (doc: DocLite) => void
  onBack: () => void
  onIndex: (i: number) => void
  onTip: () => void
}) {
  if (props.view === "list") {
    return (
      <div>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-card-title font-semibold text-ink-primary">我的资料</div>
            <div className="truncate text-caption text-ink-tertiary">
              {props.demo ? "演示资料（登录后读 /kb/documents）" : "来自真实后端 /kb/documents"}
            </div>
          </div>
          <span className="shrink-0 text-caption text-ink-tertiary">{props.docs.length} 本</span>
        </div>
        <div className="grid grid-cols-1 gap-2">
          {props.docs.map((d) => (
            <button
              key={d.id}
              type="button"
              onClick={() => void props.onPickDoc(d)}
              className="flex items-center gap-3 rounded-xl border border-line-soft bg-paper transition-colors hover:border-sea/40 p-3 text-left"
            >
              <span className="flex h-14 w-10 shrink-0 items-end justify-center rounded-[4px] bg-gradient-to-br from-[#dce7e4] to-[#b9ccc7] pb-1.5 text-[9px] text-[#5e7a76]">
                {d.type?.toUpperCase() || "DOC"}
              </span>
              <span className="min-w-0">
                <span className="block truncate text-body text-ink">{d.name}</span>
                <span className="text-caption text-ink-soft">{d.wordCount ?? 0} 字 · {d.status || "unknown"}</span>
              </span>
              <ChevronRight className="ml-auto h-4 w-4 text-ink-disabled" />
            </button>
          ))}
        </div>
      </div>
    )
  }

  const seg = props.segments[props.index]
  return (
    <div>
      <button type="button" onClick={props.onBack} className="mb-2 text-caption text-ink-soft hover:text-sea">← 资料</button>
      <div className="mb-2 flex items-center gap-2">
        <span className="truncate text-body font-medium text-ink">{props.doc?.name}</span>
        <span className="rounded-full bg-paper-2 px-2 py-0.5 text-[11px] text-ink-soft">
          {props.segments.length ? `第 ${props.index + 1} / ${props.segments.length} 段` : "正文"}
        </span>
        <span className="ml-auto rounded-full bg-sea-subtle px-2 py-0.5 text-[11px] text-sea">✎ {props.tips.length} 条 tip</span>
      </div>
      <div className="rounded-xl border border-line-soft bg-paper p-4">
        {props.busy ? (
          <div className="py-6 text-center text-caption text-ink-soft">读取正文…</div>
        ) : seg ? (
          <>
            {seg.title && <div className="mb-2 font-display text-display-m text-ink">{seg.title}</div>}
            <div className="whitespace-pre-wrap text-body leading-8 text-ink-secondary">{seg.content}</div>
          </>
        ) : props.content ? (
          <div className="whitespace-pre-wrap text-body leading-8 text-ink-secondary">{props.content}</div>
        ) : (
          <div className="py-6 text-center text-caption text-ink-soft">没有读到正文（可能是解析未完成）。</div>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" disabled={props.index <= 0} onClick={() => props.onIndex(Math.max(0, props.index - 1))}>上一段</Button>
        <Button variant="secondary" size="sm" disabled={props.segments.length === 0 || props.index + 1 >= props.segments.length} onClick={() => props.onIndex(Math.min(props.segments.length - 1, props.index + 1))}>下一段</Button>
        <Button size="sm" onClick={props.onTip} disabled={props.busy}>划重点存 tip</Button>
        <span className="text-caption text-ink-soft">tip 目前存本地状态；接 /notes 在下一步。</span>
      </div>
      {props.tips.length > 0 && (
        <div className="mt-3 space-y-1.5">
          {props.tips.slice(-3).map((t) => (
            <div key={t.id} className="rounded-[4px] border-l-2 border-sea bg-paper-2 px-3 py-1.5 text-caption text-ink-secondary">
              第 {t.page} 段 · {t.text}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
