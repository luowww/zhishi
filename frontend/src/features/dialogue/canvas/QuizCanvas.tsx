/**
 * 刷题画布（Tina 对话工作台 · 右侧画布）。
 *
 * 契约：`CanvasCommonProps`，纯 props、无 ref；壳层只传
 * docs / docsAreDemo / onAskTina / full / onMaximize / onToast / onOpenMode。
 *
 * 画布内部四个阶段：
 *   landing（刷题页）→ wizard（6 步向导）→ run（做题）→ done（结果）
 *
 * 持久化（localStorage）：
 *   - 向导选项 + 当前步骤（下次打开沿用上次选择）
 *   - 当前会话 id + 是否 noAgent（下次 landing 能「继续上次」）
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { Maximize2, Minimize2 } from "lucide-react"
import { questionsApi, quizApi } from "@/lib/api"
import type { QuizResults, QuizSession, QuizSessionSummary } from "@/types"
import type { CanvasCommonProps } from "./types"
import { LandingView } from "./quiz/LandingView"
import { WizardView } from "./quiz/WizardView"
import { RunView } from "./quiz/RunView"
import { DoneView } from "./quiz/DoneView"
import {
  buildCreateSessionBody,
  extractQuestions,
  getBrowserStorage,
  hasWizardProgress,
  mergeSessionSummaries,
  readLastRun,
  readWizardState,
  resumeIndex,
  selectQuestionsForSession,
  writeLastRun,
  writeWizardState,
  WIZARD_STEP_COUNT,
  type DocQuestionPool,
  type StoredLastRun,
  type WizardOptions,
} from "./quiz/quizCanvasModel"

type Phase = "landing" | "wizard" | "run" | "done"

type LandingData = {
  sessions: QuizSessionSummary[]
  lastSession: QuizSessionSummary | null
  loading: boolean
  error: string | null
}

type DoneState = {
  session: QuizSession
  results: QuizResults | null
  loading: boolean
  error: string | null
}

export function QuizCanvas({
  docs,
  docsAreDemo,
  onAskTina,
  full,
  onMaximize,
  onToast,
  onOpenMode,
}: CanvasCommonProps) {
  const [storage] = useState(() => getBrowserStorage())
  const [initialWizard] = useState(() => readWizardState(storage))
  const [initialLastRun] = useState(() => readLastRun(storage))
  const lastRunRef = useRef<StoredLastRun | null>(initialLastRun)

  const [phase, setPhase] = useState<Phase>("landing")
  const [wizardStep, setWizardStep] = useState(initialWizard.step)
  const [options, setOptions] = useState<WizardOptions>(initialWizard.options)
  const [starting, setStarting] = useState(false)
  const [wizardError, setWizardError] = useState<string | null>(null)

  const [session, setSession] = useState<QuizSession | null>(null)
  const [resumeAt, setResumeAt] = useState(0)
  const [runNoAgent, setRunNoAgent] = useState(false)

  const [doneState, setDoneState] = useState<DoneState | null>(null)
  const [landingData, setLandingData] = useState<LandingData>({
    sessions: [],
    lastSession: null,
    loading: true,
    error: null,
  })
  const [landingReloadKey, setLandingReloadKey] = useState(0)
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null)

  // 向导选项 / 步骤持久化
  useEffect(() => {
    writeWizardState(storage, { step: wizardStep, options })
  }, [storage, wizardStep, options])

  // 放大 / 还原：只有「本次画布主动放大」才在退出时还回去
  const maximizedRef = useRef(false)
  // 壳层的 onMaximize 可能是内联函数；卸载清理只读 ref，避免父组件重渲染把画布还原掉
  const onMaximizeRef = useRef(onMaximize)
  useEffect(() => {
    onMaximizeRef.current = onMaximize
  }, [onMaximize])
  const restoreMaximize = useCallback(() => {
    if (!maximizedRef.current) return
    maximizedRef.current = false
    onMaximize(false)
  }, [onMaximize])
  const ensureMaximize = useCallback(() => {
    if (maximizedRef.current) return
    maximizedRef.current = true
    onMaximize(true)
  }, [onMaximize])
  const toggleMaximize = useCallback(() => {
    if (full) {
      maximizedRef.current = false
      onMaximize(false)
    } else {
      maximizedRef.current = true
      onMaximize(true)
    }
  }, [full, onMaximize])
  useEffect(() => {
    return () => {
      if (!maximizedRef.current) return
      maximizedRef.current = false
      onMaximizeRef.current(false)
    }
  }, [])

  // landing：拉活跃会话 + 历史，合并出「上次刷题」
  useEffect(() => {
    if (phase !== "landing") return
    let cancelled = false
    setLandingData((prev) => ({ ...prev, loading: true, error: null }))

    const load = async () => {
      const storedRun = lastRunRef.current
      const [activeSettled, historySettled] = await Promise.allSettled([
        quizApi.listActiveSessions(),
        quizApi.listSessionHistory(12),
      ])
      if (cancelled) return

      const active =
        activeSettled.status === "fulfilled"
          ? ((activeSettled.value.sessions || []) as QuizSession[])
          : []
      const history =
        historySettled.status === "fulfilled" ? historySettled.value.sessions || [] : []
      let sessions = mergeSessionSummaries(active, history)

      // 本地存了会话 id、但最近 12 条里没有：单独补一条，保证「继续上次」不丢
      if (storedRun && !sessions.some((item) => item.id === storedRun.sessionId)) {
        try {
          const res = await quizApi.getSession(storedRun.sessionId)
          if (cancelled) return
          sessions = mergeSessionSummaries([res as QuizSession], sessions)
        } catch {
          /* 旧会话被删了：忽略，不影响列表 */
        }
      }
      if (cancelled) return

      const bothFailed =
        activeSettled.status === "rejected" && historySettled.status === "rejected"
      const error = bothFailed
        ? `刷题记录加载失败：${settleReason(activeSettled) || settleReason(historySettled) || "请稍后重试"}`
        : null
      const storedLast = storedRun
        ? sessions.find((item) => item.id === storedRun.sessionId)
        : undefined
      setLandingData({
        sessions,
        lastSession: storedLast ?? sessions[0] ?? null,
        loading: false,
        error,
      })
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [phase, landingReloadKey])

  const goLanding = useCallback(() => {
    restoreMaximize()
    setSession(null)
    setDoneState(null)
    setPhase("landing")
    setLandingReloadKey((key) => key + 1)
  }, [restoreMaximize])

  const loadResults = useCallback(
    async (target: QuizSession) => {
      setDoneState({ session: target, results: null, loading: true, error: null })
      setPhase("done")
      try {
        if ((target.mode || "instant") === "deferred") {
          try {
            await quizApi.gradeAll(target.id)
          } catch {
            /* 统一结算失败也要把已有结果展示出来 */
          }
        }
        const results = (await quizApi.getResults(target.id)) as QuizResults
        setDoneState({ session: target, results, loading: false, error: null })
      } catch (err) {
        const message = err instanceof Error ? err.message : "结果加载失败，请重试"
        setDoneState({ session: target, results: null, loading: false, error: message })
        onToast(message, "error")
      }
    },
    [onToast],
  )

  const openSession = useCallback(
    async (sessionId: string) => {
      if (loadingSessionId) return
      setLoadingSessionId(sessionId)
      try {
        const res = await quizApi.getSession(sessionId)
        const target = res as QuizSession
        const questions = target.questions || []
        const position = resumeIndex(questions)
        const completed = target.status === "completed" || position.allAnswered
        if (completed) {
          await loadResults(target)
          return
        }
        const storedRun = lastRunRef.current
        const noAgent = storedRun?.sessionId === sessionId ? storedRun.noAgent : false
        setSession(target)
        setResumeAt(position.index)
        setRunNoAgent(noAgent)
        lastRunRef.current = { sessionId, noAgent }
        writeLastRun(storage, { sessionId, noAgent })
        if (noAgent) ensureMaximize()
        setPhase("run")
      } catch (err) {
        const message = err instanceof Error ? err.message : "会话加载失败"
        onToast(message, "error")
        setLandingReloadKey((key) => key + 1)
      } finally {
        setLoadingSessionId(null)
      }
    },
    [ensureMaximize, loadResults, loadingSessionId, onToast, storage],
  )

  const handleStep = useCallback((step: number) => {
    setWizardStep(Math.max(1, Math.min(WIZARD_STEP_COUNT, Math.round(step))))
    setWizardError(null)
  }, [])

  const handleOptionsChange = useCallback((patch: Partial<WizardOptions>) => {
    setOptions((prev) => ({ ...prev, ...patch }))
    setWizardError(null)
  }, [])

  const openWizard = useCallback(() => {
    setWizardError(null)
    if (!hasWizardProgress(options)) setWizardStep(1)
    setPhase("wizard")
  }, [options])

  const startSession = useCallback(async () => {
    if (starting) return
    setWizardError(null)
    const selectedDocIds = options.docIds.filter((id) => docs.some((doc) => doc.id === id))
    if (!selectedDocIds.length) {
      setWizardError("请先选择至少一本资料")
      return
    }
    setStarting(true)
    try {
      const settled = await Promise.allSettled(
        selectedDocIds.map(async (documentId) => ({
          documentId,
          questions: extractQuestions(await questionsApi.list({ document_id: documentId })),
        })),
      )
      const pools = settled
        .filter(
          (item): item is PromiseFulfilledResult<DocQuestionPool> =>
            item.status === "fulfilled",
        )
        .map((item) => item.value)
      const failedCount = selectedDocIds.length - pools.length
      if (!pools.length) {
        throw new Error("读取资料题目失败，请稍后重试")
      }
      if (failedCount > 0) {
        onToast(`有 ${failedCount} 本资料读取失败，已跳过`, "info")
      }

      const cleanedOptions: WizardOptions = { ...options, docIds: selectedDocIds }
      const selection = selectQuestionsForSession(pools, cleanedOptions)
      if (!selection.ids.length) {
        const message =
          selection.available === 0
            ? "所选资料里没有符合条件的题目（可能还没出题，或题型筛选太窄）"
            : "没有抽到题目，请减少筛选条件后再试"
        setWizardError(message)
        onToast(message, "error")
        return
      }

      const docNames: Record<string, string> = {}
      for (const doc of docs) docNames[doc.id] = doc.name
      const body = buildCreateSessionBody(cleanedOptions, selection.ids, docNames)
      const created = (await quizApi.createSession(body)) as QuizSession
      if (!created?.id) throw new Error("创建会话失败")

      const createdQuestions = created.questions || []
      const position = resumeIndex(createdQuestions)
      if (created.status === "completed" || position.allAnswered) {
        setOptions(cleanedOptions)
        setWizardStep(1)
        await loadResults(created)
        return
      }

      setOptions(cleanedOptions)
      setWizardStep(1)
      setSession(created)
      setResumeAt(position.index)
      setRunNoAgent(cleanedOptions.noAgent)
      lastRunRef.current = { sessionId: created.id, noAgent: cleanedOptions.noAgent }
      writeLastRun(storage, {
        sessionId: created.id,
        noAgent: cleanedOptions.noAgent,
      })
      if (cleanedOptions.noAgent) ensureMaximize()
      setPhase("run")
      onToast(`已开始：共 ${created.total_questions || selection.ids.length} 题`, "success")
    } catch (err) {
      const message = err instanceof Error ? err.message : "创建刷题会话失败"
      setWizardError(message)
      onToast(message, "error")
    } finally {
      setStarting(false)
    }
  }, [starting, options, docs, onToast, ensureMaximize, loadResults, storage])

  const handleFinished = useCallback((results: QuizResults, finished: QuizSession) => {
    setDoneState({ session: finished, results, loading: false, error: null })
    setPhase("done")
  }, [])

  const exitRun = useCallback(() => {
    restoreMaximize()
    onToast("进度已保存，可在「上次刷题」继续", "success")
    setSession(null)
    setPhase("landing")
    setLandingReloadKey((key) => key + 1)
  }, [restoreMaximize, onToast])

  const restart = useCallback(() => {
    restoreMaximize()
    setDoneState(null)
    setWizardError(null)
    setWizardStep(1)
    setPhase("wizard")
  }, [restoreMaximize])

  const retryDone = useCallback(() => {
    if (doneState?.session) void loadResults(doneState.session)
  }, [doneState, loadResults])

  const maximizeControl = (
    <button
      type="button"
      onClick={toggleMaximize}
      title={full ? "还原画布" : "放大到整页"}
      aria-label={full ? "还原画布" : "放大到整页"}
      className="flex h-7 w-7 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
    >
      {full ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
    </button>
  )

  const openDocs = onOpenMode ? () => onOpenMode("docs") : undefined
  const effectivePhase: Phase = phase === "run" && !session ? "landing" : phase

  return (
    <div key={effectivePhase} className="min-h-[220px] animate-page-in">
      {effectivePhase === "landing" ? (
        <LandingView
          docs={docs}
          docsAreDemo={docsAreDemo}
          sessions={landingData.sessions}
          lastSession={landingData.lastSession}
          loading={landingData.loading}
          error={landingData.error}
          loadingSessionId={loadingSessionId}
          hasDraft={hasWizardProgress(options)}
          headerActions={maximizeControl}
          onStart={openWizard}
          onOpenSession={(id) => void openSession(id)}
          onRetry={() => setLandingReloadKey((key) => key + 1)}
          onOpenDocs={openDocs}
        />
      ) : null}

      {effectivePhase === "wizard" ? (
        <WizardView
          docs={docs}
          docsAreDemo={docsAreDemo}
          step={wizardStep}
          options={options}
          starting={starting}
          error={wizardError}
          headerActions={maximizeControl}
          onChange={handleOptionsChange}
          onStep={handleStep}
          onStart={() => void startSession()}
          onCancel={() => {
            setWizardError(null)
            setPhase("landing")
          }}
          onOpenDocs={openDocs}
        />
      ) : null}

      {effectivePhase === "run" && session ? (
        <RunView
          key={`${session.id}:${resumeAt}`}
          session={session}
          initialIndex={resumeAt}
          timeLimitSec={options.timeLimitSec}
          noAgent={runNoAgent}
          headerActions={maximizeControl}
          onExit={exitRun}
          onFinished={handleFinished}
          onToast={onToast}
          onAskTina={onAskTina}
        />
      ) : null}

      {effectivePhase === "done" ? (
        <DoneView
          session={doneState?.session ?? null}
          results={doneState?.results ?? null}
          loading={doneState?.loading ?? false}
          error={doneState?.error ?? null}
          allowTina={!runNoAgent}
          headerActions={maximizeControl}
          onRetry={retryDone}
          onRestart={restart}
          onLanding={goLanding}
          onAskTina={onAskTina}
        />
      ) : null}
    </div>
  )
}

function settleReason(result: PromiseSettledResult<unknown>): string {
  if (result.status !== "rejected") return ""
  const reason: unknown = result.reason
  if (reason instanceof Error) return reason.message
  return typeof reason === "string" ? reason : ""
}

