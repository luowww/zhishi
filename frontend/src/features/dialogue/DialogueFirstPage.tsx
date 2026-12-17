import { useEffect, useRef, useState } from "react"
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom"
import { ArrowLeft, History, Plus } from "lucide-react"
import { toast } from "sonner"
import { AiComposer } from "@/components/blocks/AiComposer"
import { ChatMessage } from "@/components/blocks/ChatMessage"
import { MessageImages } from "@/components/blocks/ImageAttachments"
import { AppShell } from "@/components/layout/AppShell"
import { BottomSheet } from "@/components/ui/bottom-sheet"
import { Button } from "@/components/ui/button"
import { TinaHistoryList, type TinaSessionItem } from "@/features/chat/TinaHistorySidebar"
import { skillKey } from "@/features/chat/TinaSkillPicker"
import { useImageAttachments } from "@/hooks/useImageAttachments"
import { chatApi, type ChatSkillSelection } from "@/lib/api"
import { cn } from "@/lib/utils"
import { parseReplyCommands } from "./commands"
import { useTinaChat } from "./useTinaChat"

export interface TinaRouteState {
  autoSend?: {
    text: string
    attachmentIds?: string[]
    skill?: ChatSkillSelection | null
  }
  openCamera?: boolean
}

export function DialogueFirstPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const requestedSession = params.get("session")
  const draft = params.get("draft")
  const [input, setInput] = useState(draft ?? "")
  const [historyOpen, setHistoryOpen] = useState(false)
  const [mobileHistoryOpen, setMobileHistoryOpen] = useState(false)
  const [history, setHistory] = useState<TinaSessionItem[]>([])
  const [historyError, setHistoryError] = useState(false)
  const [opening, setOpening] = useState(false)
  const [cameraTrigger, setCameraTrigger] = useState(0)
  const scrollRef = useRef<HTMLDivElement>(null)
  const consumedNavKeyRef = useRef<string | null>(null)
  const { messages, busy, sessionId, send, updateMessage, startNew, loadSession, skills } = useTinaChat()
  const sessionIdRef = useRef(sessionId)
  const deletingSessionIdRef = useRef<string | null>(null)
  const attachments = useImageAttachments()

  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])

  useEffect(() => {
    if (draft !== null) setInput(draft)
  }, [draft])

  useEffect(() => {
    const state = location.state as TinaRouteState | null
    if (!state?.autoSend && !state?.openCamera) return
    if (consumedNavKeyRef.current === location.key) return
    consumedNavKeyRef.current = location.key
    navigate(location.pathname + location.search, { replace: true, state: null })

    if (state.autoSend) {
      const { text, attachmentIds = [], skill } = state.autoSend
      startNew()
      if (skill) {
        const key = skillKey(skill)
        if (skills.selectedKey !== key) skills.onSelect(key)
      }
      void send(text, attachmentIds, {
        transformReply: (reply) => parseReplyCommands(reply).text,
        skill: skill ?? undefined,
      })
    } else if (state.openCamera) {
      setCameraTrigger((n) => n + 1)
    }
  }, [location.key, location.pathname, location.search, location.state, navigate, send, skills, startNew])

  useEffect(() => {
    if (!requestedSession) return
    let active = true
    setOpening(true)
    void loadSession(requestedSession).catch(() => {
      if (active) {
        startNew()
        setParams((current) => {
          current.delete("session")
          return current
        }, { replace: true })
        toast.error("这段对话暂时打不开，再试一次")
      }
    }).finally(() => {
      if (active) setOpening(false)
    })
    return () => { active = false }
  }, [requestedSession, loadSession])

  useEffect(() => {
    if (!historyOpen && !mobileHistoryOpen) return
    let active = true
    setHistoryError(false)
    void chatApi.getSessions().then((result) => {
      if (active) setHistory(result.sessions ?? result.data ?? [])
    }, () => { if (active) setHistoryError(true) })
    return () => { active = false }
  }, [historyOpen, mobileHistoryOpen, sessionId, busy])

  useEffect(() => {
    const scroll = scrollRef.current
    if (scroll) scroll.scrollTop = scroll.scrollHeight
  }, [messages])

  const newConversation = () => {
    startNew()
    setOpening(false)
    setInput("")
    attachments.clear()
    setParams({}, { replace: true })
    setMobileHistoryOpen(false)
  }

  const sendMessage = (text: string, ids: string[] = []) =>
    send(text, ids, { transformReply: (reply) => parseReplyCommands(reply).text })

  const historyList = historyError ? <p role="alert" className="p-3 text-caption text-danger">历史暂时没加载出来，重新打开试试</p> : (
    <TinaHistoryList sessions={history} sessionId={sessionId} onSelect={(item) => {
      if (busy || opening) return
      setMobileHistoryOpen(false)
      setInput("")
      attachments.clear()
      setParams({ session: item.id }, { replace: true })
    }} onDelete={(item, event) => {
      event.stopPropagation()
      if (busy || opening) return
      deletingSessionIdRef.current = item.id
      void chatApi.deleteSession(item.id).then(() => {
        setHistory((list) => list.filter(({ id }) => id !== item.id))
        if (deletingSessionIdRef.current === item.id && sessionIdRef.current === item.id) newConversation()
      }, () => toast.error("这段对话暂时没能删除，再试一次"))
        .finally(() => {
          if (deletingSessionIdRef.current === item.id) deletingSessionIdRef.current = null
        })
    }} />
  )

  return (
    <AppShell noPadding maxWidth={null} mobileSurface="paper" hideMobileBar>
      <div className="flex h-full min-h-0 bg-surface">
        <aside aria-label="历史对话" inert={!historyOpen} className={cn(
          "hidden shrink-0 overflow-hidden transition-[width,border-color] ease-fluid md:block",
          historyOpen ? "w-[240px] border-r border-line-light [transition-duration:var(--dur-panel-open)]"
            : "w-0 [transition-duration:var(--dur-panel-close)]",
        )}>
          <div className="flex h-full w-[240px] flex-col">
            <h2 className="flex h-11 shrink-0 items-center border-b border-line-light px-4 text-[14px] font-semibold">历史对话</h2>
            {historyOpen && historyList}
          </div>
        </aside>
        <section aria-label="Tina 对话" className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line-light px-3 md:px-5">
            <Button asChild variant="ghost" size="sm" className="md:hidden"><Link to="/"><ArrowLeft /> 回到今日</Link></Button>
            <h1 className="mr-auto text-[15px] font-semibold">Tina</h1>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="历史对话" aria-expanded={historyOpen} className="hidden md:inline-flex"
              onClick={() => setHistoryOpen(!historyOpen)}><History /></Button>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="历史对话" className="md:hidden"
              onClick={() => setMobileHistoryOpen(true)}><History /></Button>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="新建对话" disabled={busy || opening}
              onClick={newConversation}><Plus /></Button>
          </header>
          <div ref={scrollRef} className="ios-scroll min-h-0 flex-1 overflow-y-auto" aria-busy={opening}>
            <div className="mx-auto max-w-[760px] space-y-6 px-4 py-8 md:px-6">
              {opening && <p role="status" className="text-caption text-ink-soft">正在打开这段对话…</p>}
              {!opening && messages.length === 0 && <p className="text-[15px] text-ink-soft">今天想弄懂什么？我们一起看看。</p>}
              {messages.map((message) => message.role === "user" ? (
                <div key={message.id} className="space-y-2 border-l border-line-light pl-4 text-[15px] leading-[1.75]">
                  <p className="whitespace-pre-wrap break-words">{message.text}</p>
                  {!!message.attachments?.length && <MessageImages ids={message.attachments} />}
                </div>
              ) : (
                <ChatMessage key={message.id} message={{
                  id: message.id, role: "assistant", content: message.text, time: "",
                  reasoning_content: message.reasoning, payload: message.payload,
                }} streaming={Boolean(message.streaming)}
                  thinkingActive={Boolean(message.streaming && !message.text.trim())}
                  onWidgetResolved={(questionId, next, followUp) => {
                    updateMessage(message.id, (current) => ({ ...current, payload: {
                      ...current.payload, widgets: current.payload?.widgets?.map((widget) => widget.question.question_id === questionId ? next : widget),
                    } }))
                    if (followUp && !busy) void sendMessage(followUp)
                  }} />
              ))}
            </div>
          </div>
          <AiComposer skills={skills} variant="workspace" value={input} onChange={setInput} attachments={attachments}
            cameraTrigger={cameraTrigger}
            disabled={busy || opening} placeholder="问问 Tina…" className="mx-auto w-full max-w-[760px] px-4 pb-4 pt-2 md:px-6"
            onSend={() => {
              const ids = [...attachments.ids]
              void sendMessage(input.trim() || "帮我看看这张图", ids)
              setInput("")
              attachments.clear()
              if (draft !== null) {
                const next = new URLSearchParams(params)
                next.delete("draft")
                setParams(next, { replace: true })
              }
            }} />
        </section>
      </div>
      <BottomSheet open={mobileHistoryOpen} onClose={() => setMobileHistoryOpen(false)} title="历史对话" className="h-[65dvh]">
        {mobileHistoryOpen && historyList}
      </BottomSheet>
    </AppShell>
  )
}
