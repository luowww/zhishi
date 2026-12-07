import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react"
import { useNavigate } from "react-router-dom"

import { kbApi, notesApi, quizApi, studyPlanApi } from "@/lib/api"
import type { DocumentContentMeta } from "@/types"

import type { CanvasCommonProps, DocsCanvasHandle, DocLite } from "./types"
import { DocDetailPane } from "./docs/DocDetailPane"
import { DocListPane } from "./docs/DocListPane"
import { ReaderPane } from "./docs/ReaderPane"
import {
  appendLocalTip,
  buildReaderPrompt,
  chunkTextToSegments,
  clampSegmentIndex,
  computeQuizSummary,
  computeStudyProgress,
  findSegmentIndexWithWord,
  latestSessionForDoc,
  mergeTips,
  readLocalTips,
  readStoredReaderIndex,
  writeStoredReaderIndex,
  type DocDetailData,
  type QuizResultsLike,
  type QuizSessionLike,
  type ReaderSegment,
  type ReaderTip,
  type StudyPlanLike,
} from "./docs/helpers"

/** 与 CanvasCommonProps 等价，给壳层/联调方一个具名类型 */
export type DocsCanvasProps = CanvasCommonProps

type View = "list" | "detail" | "reader"

type PendingCommand = {
  /** 1-based 段序号（Tina 上下文里就是「第 N 段」） */
  jump?: number
  highlight?: string
}

type SegmentPayload = {
  segments?: Array<{ id?: unknown; title?: unknown; content?: unknown }>
}

type TipPayload = {
  id: string
  page_number?: number | null
  title?: string | null
  content_md?: string | null
  created_at?: string
}

function errText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length > 120 ? `${message.slice(0, 120)}…` : message
}

function nowIso(): string {
  return new Date().toISOString()
}

function newTipId(): string {
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/** 演示资料：壳层整体标记为 demo，或 id 是壳层内置的 demo-* */
function isDemoDoc(doc: DocLite | null, docsAreDemo: boolean): boolean {
  if (!doc) return false
  return docsAreDemo || doc.id.startsWith("demo-")
}

/**
 * 资料 / 伴读画布。
 *
 * 视图自管：列表 → 详情 → 伴读阅读器。
 * 壳层通过 ref 下发 Tina 指令：
 *   - jumpTo(n)：n 是 **1-based 段序号**（与发给 Tina 的「第 N 段」一致），内部转 0-based 并夹紧。
 *   - highlight(word)：打开当前资料并按词定位段落后用 CSS <mark> 高亮。
 *
 * 向 Tina 提问统一走 onAskTina，文本由 buildReaderPrompt 拼成固定格式（资料名 + 第几段 + 正文摘要）。
 */
export const DocsCanvas = forwardRef<DocsCanvasHandle, CanvasCommonProps>(function DocsCanvas(
  props,
  ref,
) {
  const { docs, docsAreDemo, onAskTina, onToast } = props
  const navigate = useNavigate()

  const [view, setView] = useState<View>("list")
  const [activeDoc, setActiveDoc] = useState<DocLite | null>(null)
  const [importedDocs, setImportedDocs] = useState<DocLite[]>([])
  const [importing, setImporting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const [detail, setDetail] = useState<DocDetailData | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const [segments, setSegments] = useState<ReaderSegment[]>([])
  const [index, setIndex] = useState(0)
  const [readerLoading, setReaderLoading] = useState(false)
  const [readerError, setReaderError] = useState<string | null>(null)
  const [contentWarning, setContentWarning] = useState<string | null>(null)
  const [highlightWord, setHighlightWord] = useState("")

  const [tips, setTips] = useState<ReaderTip[]>([])
  const [tipsLoading, setTipsLoading] = useState(false)
  const [tipsRemoteFailed, setTipsRemoteFailed] = useState(false)

  const pendingRef = useRef<PendingCommand>({})

  // 导入后 docs prop 不会自动刷新：本地补一条乐观卡片，等壳层重新拉取后按 id 去重。
  const mergedDocs = useMemo(() => {
    const seen = new Set(docs.map((doc) => doc.id))
    return [...docs, ...importedDocs.filter((doc) => !seen.has(doc.id))]
  }, [docs, importedDocs])

  const loadTips = useCallback(async (doc: DocLite, demo: boolean) => {
    setTipsLoading(true)
    const local = readLocalTips(doc.id)
    try {
      if (demo) {
        setTips(local)
        setTipsRemoteFailed(false)
        return
      }
      const res = await notesApi.listTips(doc.id)
      const remote: ReaderTip[] = ((res.notes ?? []) as TipPayload[]).map((note) => ({
        id: note.id,
        page: typeof note.page_number === "number" ? note.page_number : null,
        title: note.title ?? undefined,
        content: note.content_md ?? "",
        createdAt: note.created_at,
        synced: true,
      }))
      setTips(mergeTips(local, remote))
      setTipsRemoteFailed(false)
    } catch {
      setTips(local)
      setTipsRemoteFailed(true)
    } finally {
      setTipsLoading(false)
    }
  }, [])

  const loadReader = useCallback(
    async (doc: DocLite) => {
      setReaderLoading(true)
      setReaderError(null)
      setContentWarning(null)
      setHighlightWord("")
      setSegments([])
      setIndex(0)
      setTips([])

      const demo = isDemoDoc(doc, docsAreDemo)
      void loadTips(doc, demo)

      try {
        if (demo) {
          // 演示资料没有正文：丢掉 pending 指令，避免下次打开别的资料时误触发
          pendingRef.current = {}
          setReaderError("这是一本演示资料，还没有可读正文。导入你自己的资料后就能伴读。")
          return
        }

        const [segmentResult, contentResult] = await Promise.allSettled([
          kbApi.getDocumentSegments(doc.id),
          kbApi.getDocumentContent(doc.id),
        ])

        let next: ReaderSegment[] = []
        if (segmentResult.status === "fulfilled") {
          const payload = segmentResult.value as SegmentPayload
          next = (payload.segments ?? [])
            .map((raw, i) => ({
              id: String(raw.id ?? `seg-${i}`),
              title: raw.title == null ? null : String(raw.title),
              content: String(raw.content ?? ""),
            }))
            .filter((segment) => segment.content.trim().length > 0)
        }

        let parsedContent = ""
        if (contentResult.status === "fulfilled") {
          const meta = contentResult.value as DocumentContentMeta
          parsedContent = String(meta.content ?? "")
          // 画布里只读分段/解析稿，不渲染原 PDF；只保留「扫描件已转解析稿」这类对当前视图有意义的提示
          setContentWarning(meta.is_scanned_pdf && meta.warning ? meta.warning : null)
        }
        if (next.length === 0 && parsedContent.trim()) {
          next = chunkTextToSegments(parsedContent)
        }

        if (next.length === 0) {
          pendingRef.current = {}
          setReaderError("没有读到正文（可能还在解析中）。稍后重试，或导入资料库。")
          return
        }

        // 应用壳层 pending 的 Tina 指令（可能在正文加载期间就调了 ref）
        const pending = pendingRef.current
        const pendingJump = pending.jump
        const pendingHighlight = pending.highlight
        pendingRef.current = {}

        const stored = readStoredReaderIndex(doc.id)
        let target = stored != null ? clampSegmentIndex(stored, next.length) : 0
        let pendingWord = ""

        if (pendingJump != null) {
          target = clampSegmentIndex(Math.trunc(pendingJump) - 1, next.length)
        }
        if (pendingHighlight) {
          const found = findSegmentIndexWithWord(next, pendingHighlight)
          if (found >= 0) {
            target = found
            pendingWord = pendingHighlight
          } else {
            onToast(`本资料没有找到「${pendingHighlight}」`, "info")
          }
        }

        setSegments(next)
        setIndex(target)
        if (pendingWord) setHighlightWord(pendingWord)
      } catch (error) {
        pendingRef.current = {}
        setReaderError(`读取正文失败：${errText(error)}`)
      } finally {
        setReaderLoading(false)
      }
    },
    [docsAreDemo, loadTips, onToast],
  )

  const loadDetail = useCallback(
    async (doc: DocLite) => {
      setDetailLoading(true)
      setDetailError(null)
      setDetail(null)

      if (isDemoDoc(doc, docsAreDemo)) {
        setDetail({ study: computeStudyProgress([]), quiz: computeQuizSummary([], doc.id) })
        setDetailLoading(false)
        return
      }

      try {
        const [plansResult, historyResult] = await Promise.allSettled([
          studyPlanApi.list(doc.id),
          quizApi.listSessionHistory(30),
        ])

        let plans: StudyPlanLike[] = []
        if (plansResult.status === "fulfilled") {
          plans = (plansResult.value?.plans ?? []) as StudyPlanLike[]
        }
        let sessions: QuizSessionLike[] = []
        if (historyResult.status === "fulfilled") {
          sessions = (historyResult.value?.sessions ?? []) as QuizSessionLike[]
        }

        const latest = latestSessionForDoc(sessions, doc.id)
        let results: QuizResultsLike = null
        if (latest) {
          try {
            results = (await quizApi.getResults(latest.id)) as QuizResultsLike
          } catch {
            results = null
          }
        }

        setDetail({
          study: computeStudyProgress(plans),
          quiz: computeQuizSummary(sessions, doc.id, results),
        })

        if (plansResult.status === "rejected" && historyResult.status === "rejected") {
          setDetailError("学习计划和刷题历史都取不到，稍后再试。")
        }
      } catch (error) {
        setDetailError(errText(error))
      } finally {
        setDetailLoading(false)
      }
    },
    [docsAreDemo],
  )

  const openDoc = useCallback(
    (doc: DocLite) => {
      setActiveDoc(doc)
      setView("detail")
      void loadDetail(doc)
    },
    [loadDetail],
  )

  const openReader = useCallback(
    (doc: DocLite) => {
      setActiveDoc(doc)
      setView("reader")
      void loadReader(doc)
    },
    [loadReader],
  )

  const handleIndexChange = useCallback(
    (next: number) => {
      setIndex(clampSegmentIndex(next, segments.length))
    },
    [segments.length],
  )

  // 记住阅读位置，下次打开回到同一段
  useEffect(() => {
    if (view !== "reader" || !activeDoc || segments.length === 0) return
    writeStoredReaderIndex(activeDoc.id, index)
  }, [view, activeDoc, segments.length, index])

  const handleSaveTip = useCallback(
    async ({
      excerpt,
      note,
    }: {
      excerpt: string
      note: string
    }): Promise<void> => {
      const doc = activeDoc
      if (!doc) return
      const segmentNo = clampSegmentIndex(index, segments.length) + 1
      const title = `第 ${segmentNo} 段 · ${doc.name}`
      const content = (note || excerpt).trim()
      if (!content) {
        onToast("没有可保存的内容", "info")
        return
      }

      const fallback = (): void => {
        const tip: ReaderTip = {
          id: newTipId(),
          page: segmentNo,
          title,
          content,
          createdAt: nowIso(),
          synced: false,
        }
        appendLocalTip(doc.id, tip)
        setTips((prev) => mergeTips([tip], prev))
        onToast(
          isDemoDoc(doc, docsAreDemo)
            ? "演示资料：tip 只存在本机（未同步）"
            : "笔记接口没连上，tip 暂存本机（未同步）",
          "info",
        )
      }

      if (isDemoDoc(doc, docsAreDemo)) {
        fallback()
        return
      }

      try {
        const saved = await notesApi.saveTip({
          document_id: doc.id,
          page_number: segmentNo,
          title,
          content,
          tags: ["伴读"],
        })
        const tip: ReaderTip = {
          id: saved.id,
          page: typeof saved.page_number === "number" ? saved.page_number : segmentNo,
          title: saved.title ?? title,
          content: saved.content_md ?? content,
          createdAt: saved.created_at ?? nowIso(),
          synced: true,
        }
        setTips((prev) => mergeTips([tip], prev))
        setTipsRemoteFailed(false)
        onToast("已存为 tip，并同步到笔记", "success")
      } catch {
        fallback()
      }
    },
    [activeDoc, docsAreDemo, index, onToast, segments.length],
  )

  const askTina = useCallback(
    (question: string, selection?: string) => {
      const doc = activeDoc
      if (!doc) {
        onToast("先打开一本资料，再提问", "info")
        return
      }
      const safeIndex = clampSegmentIndex(index, segments.length)
      const segment = segments[safeIndex]
      onAskTina(
        buildReaderPrompt({
          docName: doc.name,
          // 发给 Tina 的是 1-based 段号，和壳层 [[jump:N]] 约定保持一致
          index: safeIndex,
          total: segments.length,
          segmentTitle: segment?.title ?? null,
          content: segment?.content ?? "",
          question,
          selection,
        }),
      )
    },
    [activeDoc, index, onToast, onAskTina, segments],
  )

  const openWrongBook = useCallback(
    async (doc: DocLite) => {
      if (isDemoDoc(doc, docsAreDemo)) {
        onToast("演示资料没有作答记录，先导入自己的资料", "info")
        return
      }
      try {
        const session = await quizApi.createSession({
          document_id: doc.id,
          filter: "wrong",
          count: 20,
          resume: true,
        })
        const sessionId = String(session?.id ?? "")
        if (!sessionId) throw new Error("没有返回会话 id")
        navigate(`/quiz/session?session_id=${encodeURIComponent(sessionId)}`)
      } catch {
        onToast("没有可直接开练的错题，已打开题库，可按「答错」筛选", "info")
        navigate(`/quiz/doc/${encodeURIComponent(doc.id)}/questions`)
      }
    },
    [docsAreDemo, navigate, onToast],
  )

  const openQuestionBank = useCallback(
    (doc: DocLite) => {
      if (isDemoDoc(doc, docsAreDemo)) {
        onToast("演示资料还没有题目，先导入自己的资料", "info")
        return
      }
      navigate(`/quiz/doc/${encodeURIComponent(doc.id)}/questions`)
    },
    [docsAreDemo, navigate, onToast],
  )

  const handleImportFile = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0]
      event.target.value = ""
      if (!file) return
      setImporting(true)
      try {
        const res: unknown = await kbApi.upload(file)
        const payload = (res ?? {}) as {
          document_id?: unknown
          file_name?: unknown
          status?: unknown
          warning?: unknown
        }
        const id = payload.document_id == null ? "" : String(payload.document_id)
        const name = String(payload.file_name ?? file.name)
        const duplicate = payload.status === "duplicate"
        onToast(
          duplicate ? `资料库里已有《${name}》` : `已提交导入《${name}》，后台解析中`,
          duplicate ? "info" : "success",
        )
        if (payload.warning) onToast(String(payload.warning), "info")
        if (id) {
          setImportedDocs((prev) =>
            prev.some((doc) => doc.id === id)
              ? prev
              : [
                  {
                    id,
                    name,
                    type: file.name.split(".").pop()?.toLowerCase(),
                    status: String(payload.status ?? "processing"),
                  },
                  ...prev,
                ],
          )
        }
      } catch (error) {
        onToast(`导入失败：${errText(error)}`, "error")
      } finally {
        setImporting(false)
      }
    },
    [onToast],
  )

  const triggerImport = useCallback(() => {
    if (importing) return
    fileInputRef.current?.click()
  }, [importing])

  // ── 壳层 imperative handle（Tina 指令）────────────────────
  const jumpTo = useCallback(
    (oneBasedIndex: number) => {
      if (view === "reader" && segments.length > 0) {
        // 入参是 1-based 段序号（与「第 N 段」一致），转成 0-based 下标
        setIndex(clampSegmentIndex(Math.trunc(oneBasedIndex) - 1, segments.length))
        return
      }
      pendingRef.current.jump = oneBasedIndex
      if (view === "reader" && readerLoading) return
      if (activeDoc) {
        setView("reader")
        void loadReader(activeDoc)
        return
      }
      onToast("先打开一本资料，再让我跳段", "info")
    },
    [activeDoc, loadReader, onToast, readerLoading, segments.length, view],
  )

  const highlight = useCallback(
    (word: string) => {
      const needle = String(word ?? "").trim()
      if (!needle) return
      if (view === "reader" && segments.length > 0) {
        const found = findSegmentIndexWithWord(segments, needle)
        if (found < 0) {
          onToast(`本资料没有找到「${needle}」`, "info")
          return
        }
        setIndex(found)
        setHighlightWord(needle)
        // 成功 toast 由壳层统一发，避免重复
        return
      }
      pendingRef.current.highlight = needle
      if (view === "reader" && readerLoading) return
      if (activeDoc) {
        setView("reader")
        void loadReader(activeDoc)
        return
      }
      onToast("先打开一本资料，再高亮关键词", "info")
    },
    [activeDoc, loadReader, onToast, readerLoading, segments, view],
  )

  useImperativeHandle(ref, () => ({ jumpTo, highlight }), [jumpTo, highlight])

  return (
    <div className="min-w-0">
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.doc,.docx,.md,.markdown,.txt,.ppt,.pptx,.epub"
        className="hidden"
        onChange={(event) => void handleImportFile(event)}
        aria-hidden="true"
        tabIndex={-1}
      />

      {view === "reader" && activeDoc ? (
        <ReaderPane
          doc={activeDoc}
          segments={segments}
          index={index}
          loading={readerLoading}
          error={readerError}
          contentWarning={contentWarning}
          highlightWord={highlightWord}
          tips={tips}
          tipsLoading={tipsLoading}
          tipsRemoteFailed={tipsRemoteFailed}
          isDemo={isDemoDoc(activeDoc, docsAreDemo)}
          importing={importing}
          onBack={() => setView("detail")}
          onIndexChange={handleIndexChange}
          onRetry={() => void loadReader(activeDoc)}
          onImport={triggerImport}
          onClearHighlight={() => setHighlightWord("")}
          onSaveTip={handleSaveTip}
          onAskTina={askTina}
        />
      ) : view === "detail" && activeDoc ? (
        <DocDetailPane
          doc={activeDoc}
          demo={isDemoDoc(activeDoc, docsAreDemo)}
          data={detail}
          loading={detailLoading}
          error={detailError}
          importing={importing}
          onBack={() => setView("list")}
          onOpenReader={() => void openReader(activeDoc)}
          onOpenWrongBook={() => void openWrongBook(activeDoc)}
          onOpenQuestionBank={() => openQuestionBank(activeDoc)}
          onRetry={() => void loadDetail(activeDoc)}
          onImport={triggerImport}
        />
      ) : (
        <DocListPane
          docs={mergedDocs}
          demo={docsAreDemo}
          importing={importing}
          onOpen={openDoc}
          onImport={triggerImport}
        />
      )}
    </div>
  )
})
