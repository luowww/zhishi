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
import { ArrowLeft, ChevronRight, FileText, ListChecks, Zap } from "lucide-react"
import { Button } from "@/components/ui/button"
import { questionsApi, quizApi } from "@/lib/api"
import type { QuizResults, QuizSession, QuizSessionSummary } from "@/types"
import type { CanvasCommonProps } from "./types"
import { LandingView } from "./quiz/LandingView"
import { WizardView } from "./quiz/WizardView"
import { RunView } from "./quiz/RunView"
import { DoneView } from "./quiz/DoneView"
import { PaperRunView } from "./quiz/PaperRunView"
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

type Phase = "landing" | "mode" | "wizard" | "paper" | "paperSetup" | "paperRun" | "run" | "done"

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

type SavedQuizCanvasState = {
  phase: "paperRun"
  paperDocId: string
  paperTimeLimit: number
  paperWithTina: boolean
}

function readQuizCanvasState(): SavedQuizCanvasState | null {
  try {
    const raw = sessionStorage.getItem("zhishi.canvas.quiz.state")
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<SavedQuizCanvasState>
    if (parsed.phase !== "paperRun" || !parsed.paperDocId) return null
    return {
      phase: "paperRun",
      paperDocId: String(parsed.paperDocId),
      paperTimeLimit: Number(parsed.paperTimeLimit) || 0,
      paperWithTina: parsed.paperWithTina !== false,
    }
  } catch {
    return null
  }
}

export function QuizCanvas({
  docs,
  docsAreDemo,
  onAskTina,
  onMaximize,
  onToast,
  onOpenMode,
  onReadingContext,
}: CanvasCommonProps) {
  const [storage] = useState(() => getBrowserStorage())
  const [initialWizard] = useState(() => readWizardState(storage))
  const [initialLastRun] = useState(() => readLastRun(storage))
  const lastRunRef = useRef<StoredLastRun | null>(initialLastRun)

  const [savedQuizCanvas] = useState(() => readQuizCanvasState())
  const [phase, setPhase] = useState<Phase>(savedQuizCanvas ? "paperRun" : "landing")
  const [paperDocId, setPaperDocId] = useState<string | null>(savedQuizCanvas?.paperDocId ?? null)
  const [paperTimeLimit, setPaperTimeLimit] = useState(savedQuizCanvas?.paperTimeLimit ?? 0)
  const [paperWithTina, setPaperWithTina] = useState(savedQuizCanvas?.paperWithTina ?? true)
  const [wizardStep, setWizardStep] = useState(initialWizard.step)
  const [options, setOptions] = useState<WizardOptions>(initialWizard.options)
  const [starting, setStarting] = useState(false)
  const [wizardError, setWizardError] = useState<string | null>(null)

  const [session, setSession] = useState<QuizSession | null>(null)
  const [resumeAt, setResumeAt] = useState(0)
  const [runNoAgent, setRunNoAgent] = useState(false)

  useEffect(() => {
    try {
      if (phase === "paperRun" && paperDocId) {
        sessionStorage.setItem(
          "zhishi.canvas.quiz.state",
          JSON.stringify({ phase, paperDocId, paperTimeLimit, paperWithTina }),
        )
      } else if (phase === "landing") {
        sessionStorage.removeItem("zhishi.canvas.quiz.state")
      }
    } catch {
      /* ignore */
    }
  }, [paperDocId, paperTimeLimit, paperWithTina, phase])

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
    setPhase("mode")
  }, [])

  const chooseAnswerMode = useCallback((mode: "instant" | "deferred") => {
    setWizardError(null)
    setOptions((prev) => ({ ...prev, mode }))
    setWizardStep(1)
    setPhase("wizard")
  }, [])

  const choosePaper = useCallback(() => {
    setWizardError(null)
    setPhase("paper")
  }, [])

  const startSession = useCallback(async () => {
    if (starting) return
    setWizardError(null)
    const practiceDocs = docs.filter((doc) => doc.materialKind !== "exam_paper")
    const selectedDocIds = options.docIds.filter((id) => practiceDocs.some((doc) => doc.id === id))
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
      for (const doc of practiceDocs) docNames[doc.id] = doc.name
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

  const openDocs = onOpenMode ? () => onOpenMode("docs") : undefined
  const effectivePhase: Phase = phase === "run" && !session ? "landing" : phase

  return (
    <div key={effectivePhase} className="h-full min-h-[220px] animate-page-in">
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
          onStart={openWizard}
          onOpenSession={(id) => void openSession(id)}
          onRetry={() => setLandingReloadKey((key) => key + 1)}
          onOpenDocs={openDocs}
        />
      ) : null}

      {effectivePhase === "mode" ? (
        <div className="animate-page-in pb-2">
          <div className="mb-3 flex items-start gap-2">
            <button
              type="button"
              onClick={() => setPhase("landing")}
              className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
              title="返回刷题页"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div className="min-w-0 flex-1">
              <div className="font-display text-display-m text-ink-primary">选择作答模式</div>
              <div className="text-caption text-ink-tertiary">先决定这一组怎么作答，再选资料</div>
            </div>
          </div>
          <div className="space-y-2.5">
            <button
              type="button"
              onClick={() => chooseAnswerMode("instant")}
              className="flex w-full items-center gap-3 rounded-xl border border-line-soft bg-surface px-3.5 py-3 text-left transition-[background-color,border-color,color] hover:border-sea/40 hover:bg-surface-soft"
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-sea-subtle text-sea">
                <Zap className="h-5 w-5" strokeWidth={1.8} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-ink-primary">即时作答</span>
                <span className="mt-0.5 block text-caption leading-snug text-ink-tertiary">每题提交后立刻判对错、看解析。</span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-ink-tertiary" />
            </button>
            <button
              type="button"
              onClick={() => chooseAnswerMode("deferred")}
              className="flex w-full items-center gap-3 rounded-xl border border-line-soft bg-surface px-3.5 py-3 text-left transition-[background-color,border-color,color] hover:border-sea/40 hover:bg-surface-soft"
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-sea-subtle text-sea">
                <ListChecks className="h-5 w-5" strokeWidth={1.8} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-ink-primary">统一作答结算</span>
                <span className="mt-0.5 block text-caption leading-snug text-ink-tertiary">先把答案都记下来，最后一次性判分。</span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-ink-tertiary" />
            </button>
            <button
              type="button"
              onClick={choosePaper}
              className="flex w-full items-center gap-3 rounded-xl border border-line-soft bg-surface px-3.5 py-3 text-left transition-[background-color,border-color,color] hover:border-sea/40 hover:bg-surface-soft"
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-sea-subtle text-sea">
                <FileText className="h-5 w-5" strokeWidth={1.8} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-ink-primary">试卷模式</span>
                <span className="mt-0.5 block text-caption leading-snug text-ink-tertiary">按整张试卷作答；后续只能选试卷，不能和学习资料混搭。</span>
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-ink-tertiary" />
            </button>
          </div>
        </div>
      ) : null}

      {effectivePhase === "paper" ? (
        <div className="animate-page-in pb-2">
          <div className="mb-3 flex items-start gap-2">
            <button
              type="button"
              onClick={() => setPhase("landing")}
              className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
              title="返回刷题页"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div className="min-w-0 flex-1">
              <div className="font-display text-display-m text-ink-primary">试卷模式</div>
              <div className="text-caption text-ink-tertiary">只选试卷，不和学习资料混搭</div>
            </div>
          </div>
          {docs.filter((doc) => doc.materialKind === "exam_paper").length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line bg-surface/60 px-4 py-8 text-center">
              <FileText className="mx-auto h-6 w-6 text-ink-tertiary" strokeWidth={2} />
              <p className="mt-2 text-small text-ink-secondary">还没有解析完成的试卷</p>
              <p className="mt-0.5 text-caption text-ink-tertiary">上传一份试卷，解析完成后就能按整卷作答。</p>
              {openDocs ? (
                <Button variant="secondary" size="sm" className="mt-3" onClick={openDocs}>
                  去资料
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="space-y-2">
              {docs.filter((doc) => doc.materialKind === "exam_paper").map((doc) => (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => {
                    setPaperDocId(doc.id)
                    setPhase("paperSetup")
                  }}
                  className="flex w-full items-center gap-3 rounded-xl border border-line-soft bg-paper px-3.5 py-3 text-left transition-[background-color,border-color,color] duration-150 hover:border-sea/35 hover:bg-surface-soft"
                >
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-sea-subtle text-sea">
                    <FileText className="h-4 w-4" strokeWidth={2} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body font-medium text-ink-primary">{doc.name}</span>
                    <span className="mt-0.5 block text-caption text-ink-tertiary">试卷 · 按整卷作答</span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-sea" />
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {effectivePhase === "paperSetup" && paperDocId ? (
        <div className="animate-page-in pb-2">
          <div className="mb-3 flex items-start gap-2">
            <button
              type="button"
              onClick={() => setPhase("paper")}
              className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-tertiary transition-colors hover:bg-surface-soft hover:text-ink-primary"
              title="返回选择试卷"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div className="min-w-0 flex-1">
              <div className="font-display text-display-m text-ink-primary">试卷设置</div>
              <div className="text-caption text-ink-tertiary">
                选好时间和辅导方式后开始整卷作答
              </div>
            </div>
          </div>
          <div className="rounded-2xl border border-line-soft bg-paper p-4">
            <div className="mb-4 flex items-center gap-2 text-caption text-ink-secondary">
              <FileText className="h-4 w-4 shrink-0 text-sea" />
              <span className="truncate">
                {docs.find((doc) => doc.id === paperDocId)?.name || "已选试卷"}
              </span>
            </div>
            <div className="space-y-4">
              <div>
                <div className="mb-2 text-small font-medium text-ink-primary">设定时间</div>
                <div className="flex flex-wrap gap-1.5">
                  {[0, 30, 60, 90, 120].map((minutes) => (
                    <button
                      key={minutes}
                      type="button"
                      onClick={() => setPaperTimeLimit(minutes)}
                      className={
                        paperTimeLimit === minutes
                          ? "rounded-full border border-sea/45 bg-sea-subtle px-3 py-1.5 text-caption text-sea"
                          : "rounded-full border border-line-soft bg-surface px-3 py-1.5 text-caption text-ink-secondary hover:border-sea/35"
                      }
                    >
                      {minutes === 0 ? "不限时" : `${minutes} 分钟`}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <div className="mb-2 text-small font-medium text-ink-primary">是否需要 Tina 辅导</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setPaperWithTina(true)}
                    className={
                      paperWithTina
                        ? "rounded-xl border border-sea/45 bg-sea-subtle px-3.5 py-2.5 text-left"
                        : "rounded-xl border border-line-soft bg-surface px-3.5 py-2.5 text-left hover:border-sea/35"
                    }
                  >
                    <span className="block text-small font-medium text-ink-primary">需要 Tina 辅导</span>
                    <span className="mt-0.5 block text-caption text-ink-tertiary">作答时保留左侧 Tina，可随时问。</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPaperWithTina(false)}
                    className={
                      !paperWithTina
                        ? "rounded-xl border border-sea/45 bg-sea-subtle px-3.5 py-2.5 text-left"
                        : "rounded-xl border border-line-soft bg-surface px-3.5 py-2.5 text-left hover:border-sea/35"
                    }
                  >
                    <span className="block text-small font-medium text-ink-primary">不需要，专注作答</span>
                    <span className="mt-0.5 block text-caption text-ink-tertiary">画布铺满整页，交卷后再看结果。</span>
                  </button>
                </div>
              </div>
            </div>
            <div className="mt-4 flex justify-end">
              <Button
                size="md"
                onClick={() => {
                  if (paperWithTina) restoreMaximize()
                  else ensureMaximize()
                  setPhase("paperRun")
                }}
              >
                进入试卷作答
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {effectivePhase === "paperRun" && paperDocId ? (
        <PaperRunView
          documentId={paperDocId}
          timeLimitMin={paperTimeLimit}
          withTina={paperWithTina}
          onContextChange={onReadingContext}
          onExit={() => {
            restoreMaximize()
            setPhase("paper")
          }}
        />
      ) : null}

      {effectivePhase === "wizard" ? (
        <WizardView
          docs={docs.filter((doc) => doc.materialKind !== "exam_paper")}
          docsAreDemo={docsAreDemo}
          step={wizardStep}
          options={options}
          starting={starting}
          error={wizardError}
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

