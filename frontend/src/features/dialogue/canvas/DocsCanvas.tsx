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

import { kbApi, quizApi, studyPlanApi } from "@/lib/api"

import type { CanvasCommonProps, DocsCanvasHandle, DocLite } from "./types"
import { DocDetailPane } from "./docs/DocDetailPane"
import { DocListPane } from "./docs/DocListPane"
import { DocPageReader, type DocPageReaderHandle } from "./docs/DocPageReader"
import { LocalPreviewPane, type LocalPreviewHandle } from "./docs/LocalPreviewPane"
import {
  computeQuizSummary,
  computeStudyProgress,
  latestSessionForDoc,
  type DocDetailData,
  type QuizResultsLike,
  type QuizSessionLike,
  type StudyPlanLike,
} from "./docs/helpers"

/** 与 CanvasCommonProps 等价，给壳层/联调方一个具名类型 */
export type DocsCanvasProps = CanvasCommonProps

type View = "list" | "detail" | "reader" | "preview"
const DOCS_STATE_KEY = "zhishi.canvas.docs.state"

function readDocsState(): { docId?: string; view?: View } | null {
  try {
    const raw = sessionStorage.getItem(DOCS_STATE_KEY)
    return raw ? (JSON.parse(raw) as { docId?: string; view?: View }) : null
  } catch {
    return null
  }
}

function errText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length > 120 ? `${message.slice(0, 120)}…` : message
}

function isDemoDoc(doc: DocLite | null, docsAreDemo: boolean): boolean {
  if (!doc) return false
  return docsAreDemo || doc.id.startsWith("demo-")
}

/**
 * 资料 / 伴读画布。
 *
 * - 列表 → 详情（学习进度/刷题情况/错题本/题库）
 * - 阅读：一页一页翻（已入库资料走 DocPageReader，原版 PDF 用 PdfReader）
 * - 上传：先在 LocalPreviewPane 里本地预览，提示「是否加入资料库」，确认后才上传入库
 * - 左侧就是 Tina，所以阅读页不再放「问问 Tina」和 Tip 面板
 * - 壳层通过 ref 下发跳页/高亮（Tina 回复里的 [[jump:N]] / [[highlight:词]]）
 */
export const DocsCanvas = forwardRef<DocsCanvasHandle, CanvasCommonProps>(function DocsCanvas(
  props,
  ref,
) {
  const {
    docs,
    docsAreDemo,
    onToast,
    full,
    onMaximize,
    previewFile,
    onPreviewConsumed,
    onReadingContext,
    onDocsChanged,
    onSubviewChange,
  } = props
  const navigate = useNavigate()

  const [view, setView] = useState<View>("list")
  const [activeDoc, setActiveDoc] = useState<DocLite | null>(null)
  const savedDocsStateRef = useRef(readDocsState())
  const restoredDocsStateRef = useRef(false)
  const [importedDocs, setImportedDocs] = useState<DocLite[]>([])
  const [importing, setImporting] = useState(false)
  const [preview, setPreview] = useState<File | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const readerRef = useRef<DocPageReaderHandle | null>(null)
  const previewRef = useRef<LocalPreviewHandle | null>(null)

  useEffect(() => {
    onSubviewChange?.(view)
  }, [onSubviewChange, view])

  const [detail, setDetail] = useState<DocDetailData | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const mergedDocs = useMemo(() => {
    // 试卷也保留在画布资料列表里：它同样可以让 Tina 边读边解释，
    // 只是点击后留在画布内打开，不再整页跳去试卷路由。
    const seen = new Set(docs.map((doc) => doc.id))
    return [...docs, ...importedDocs.filter((doc) => !seen.has(doc.id))]
  }, [docs, importedDocs])



  // 壳层传进来的待预览文件（输入框上传）→ 直接进预览，不先入库
  useEffect(() => {
    if (!previewFile) return
    setPreview(previewFile)
    setView("preview")
  }, [previewFile])

  const closePreview = useCallback(() => {
    setPreview(null)
    onPreviewConsumed?.()
    onReadingContext?.(null)
    setView("list")
  }, [onPreviewConsumed, onReadingContext])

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
        const plans = plansResult.status === "fulfilled" ? ((plansResult.value?.plans ?? []) as StudyPlanLike[]) : []
        const sessions =
          historyResult.status === "fulfilled"
            ? ((historyResult.value?.sessions ?? []) as QuizSessionLike[])
            : []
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

  const openReader = useCallback((doc: DocLite) => {
    setActiveDoc(doc)
    setView("reader")
  }, [])

  // 恢复上次打开的资料/阅读页（切走画布再回来不丢状态）
  useEffect(() => {
    if (restoredDocsStateRef.current) return
    const saved = savedDocsStateRef.current
    if (!saved?.docId || (saved.view !== "detail" && saved.view !== "reader")) {
      restoredDocsStateRef.current = true
      return
    }
    const doc = mergedDocs.find((item) => item.id === saved.docId)
    if (!doc) return
    restoredDocsStateRef.current = true
    setActiveDoc(doc)
    setView(saved.view)
    if (saved.view === "detail") void loadDetail(doc)
  }, [loadDetail, mergedDocs])

  useEffect(() => {
    try {
      if (activeDoc && (view === "detail" || view === "reader")) {
        sessionStorage.setItem(DOCS_STATE_KEY, JSON.stringify({ docId: activeDoc.id, view }))
      } else if (view === "list") {
        sessionStorage.removeItem(DOCS_STATE_KEY)
      }
    } catch {
      /* ignore */
    }
  }, [activeDoc, view])

  const triggerImport = useCallback(() => {
    if (importing) return
    fileInputRef.current?.click()
  }, [importing])

  const handlePickFile = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    setPreview(file)
    setView("preview")
  }, [])

  /** 用户确认「加入资料库」后才真正上传；上传在后台解析，列表先乐观补一条 */
  const handleImportPreview = useCallback(
    async (file: File) => {
      if (importing) return
      setImporting(true)
      try {
        const res: unknown = await kbApi.upload(file)
        const payload = (res ?? {}) as {
          document_id?: unknown
          file_name?: unknown
          status?: unknown
          warning?: unknown
          ocr_processed?: unknown
          ocr_status?: unknown
        }
        const id = payload.document_id == null ? "" : String(payload.document_id)
        const name = String(payload.file_name ?? file.name)
        const duplicate = payload.status === "duplicate"
        onToast(
          duplicate ? `资料库里已有《${name}》` : `已加入资料库《${name}》，后台解析中`,
          duplicate ? "info" : "success",
        )
        if (payload.warning) onToast(String(payload.warning), "info")
        if (id) {
          const doc: DocLite = {
            id,
            name,
            type: file.name.split(".").pop()?.toLowerCase(),
            status: String(payload.status ?? "processing"),
            isScannedPdf: payload.ocr_processed === true || Boolean(payload.ocr_status),
            ocrStatus: typeof payload.ocr_status === "string" ? payload.ocr_status : undefined,
          }
          setImportedDocs((prev) => (prev.some((item) => item.id === id) ? prev : [doc, ...prev]))
          onDocsChanged?.()
          setPreview(null)
          onPreviewConsumed?.()
          setActiveDoc(doc)
          setView("detail")
          void loadDetail(doc)
        }
      } catch (error) {
        onToast(`加入资料库失败：${errText(error)}`, "error")
      } finally {
        setImporting(false)
      }
    },
    [importing, loadDetail, onDocsChanged, onPreviewConsumed, onToast],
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

  const jumpTo = useCallback(
    (page: number) => {
      if (view === "preview") {
        previewRef.current?.jumpTo(page)
        return
      }
      if (view === "reader") {
        readerRef.current?.jumpTo(page)
        return
      }
      onToast("先打开一本资料，再让我跳页", "info")
    },
    [onToast, view],
  )

  const highlight = useCallback(
    (word: string) => {
      if (view === "preview") {
        previewRef.current?.highlight(word)
        return
      }
      if (view === "reader") {
        readerRef.current?.highlight(word)
        return
      }
      onToast("先打开一本资料，再高亮关键词", "info")
    },
    [onToast, view],
  )

  useImperativeHandle(ref, () => ({ jumpTo, highlight }), [jumpTo, highlight])

  return (
    <div className="min-w-0">
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.doc,.docx,.md,.markdown,.txt,.png,.jpg,.jpeg,.webp,.bmp"
        className="hidden"
        onChange={handlePickFile}
        aria-hidden="true"
        tabIndex={-1}
      />

      {view === "preview" && preview ? (
        <LocalPreviewPane
          ref={previewRef}
          file={preview}
          importing={importing}
          onImport={(file) => void handleImportPreview(file)}
          onClose={closePreview}
          onReadingContext={onReadingContext}
        />
      ) : view === "reader" && activeDoc ? (
        isDemoDoc(activeDoc, docsAreDemo) ? (
          <div className="rounded-xl border border-line-soft bg-paper px-4 py-12 text-center text-caption text-ink-tertiary">
            演示资料没有正文，先上传自己的资料。
          </div>
        ) : (
          <DocPageReader
            ref={readerRef}
            doc={activeDoc}
            onBack={() => setView("detail")}
            onToast={onToast}
            onReadingContext={onReadingContext}
            full={full}
            onMaximize={onMaximize}
          />
        )
      ) : view === "detail" && activeDoc ? (
        <DocDetailPane
          doc={activeDoc}
          demo={isDemoDoc(activeDoc, docsAreDemo)}
          data={detail}
          loading={detailLoading}
          error={detailError}
          importing={importing}
          onBack={() => setView("list")}
          onOpenReader={() => openReader(activeDoc)}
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
