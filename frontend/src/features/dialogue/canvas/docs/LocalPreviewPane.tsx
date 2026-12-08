import { createPortal } from "react-dom"
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useState,
} from "react"
import {
  BookOpenCheck,
  ChevronLeft,
  ChevronRight,
  FileText,
  Loader2,
  Search,
  X,
} from "lucide-react"

import { MarkdownWithMath } from "@/components/blocks/MarkdownWithMath"
import { PdfReader } from "@/components/blocks/PdfReader"
import { Button } from "@/components/ui/button"
import type { ReadingContext } from "../types"

export type LocalPreviewHandle = {
  jumpTo: (page: number) => void
  highlight: (word: string) => void
}

type Props = {
  file: File
  importing: boolean
  onImport: (file: File) => void
  onClose: () => void
  onReadingContext?: (context: ReadingContext | null) => void
}

function extOf(name: string): string {
  return name.split(".").pop()?.toLowerCase() ?? ""
}

function splitIntoPages(text: string): string[] {
  const source = (text || "").replace(/\r\n/g, "\n").trim()
  if (!source) return [""]
  // Markdown/标题稿按标题分页，读起来才像一页一页的章节
  const headingSplit = source.split(/\n(?=#{1,3}\s)/).map((part) => part.trim()).filter(Boolean)
  if (headingSplit.length > 1) return headingSplit
  const paragraphs = source.split(/\n{2,}/)
  const pages: string[] = []
  let current = ""
  for (const paragraph of paragraphs) {
    if (current && current.length + paragraph.length > 2200) {
      pages.push(current.trim())
      current = ""
    }
    current += (current ? "\n\n" : "") + paragraph
  }
  if (current.trim()) pages.push(current.trim())
  return pages.length > 0 ? pages : [source]
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** 上传前预览：只在浏览器里读文件，用户确认后才入库 */
export const LocalPreviewPane = forwardRef<LocalPreviewHandle, Props>(function LocalPreviewPane(
  { file, importing, onImport, onClose, onReadingContext },
  ref,
) {
  const ext = extOf(file.name)
  const isPdf = ext === "pdf"
  const isImage = ["png", "jpg", "jpeg", "webp", "bmp", "gif"].includes(ext)
  const [fileUrl, setFileUrl] = useState<string>("")
  const [pages, setPages] = useState<string[]>([])
  const [pdfPageText, setPdfPageText] = useState("")
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(!isPdf && !isImage)
  const [error, setError] = useState<string | null>(null)
  const [highlightWord, setHighlightWord] = useState("")
  const [askOpen, setAskOpen] = useState(true)
  const total = isPdf ? 1 : pages.length
  const pageNo = Math.min(Math.max(1, page), Math.max(1, total))

  useEffect(() => {
    let cancelled = false
    setError(null)
    setPage(1)
    setPages([])
    setLoading(!isPdf && !isImage)
    setHighlightWord("")
    let objectUrl = ""
    if (isImage) {
      objectUrl = URL.createObjectURL(file)
      setFileUrl(objectUrl)
    }
    if (isPdf) return () => { if (objectUrl) URL.revokeObjectURL(objectUrl) }

    const load = async () => {
      try {
        if (ext === "docx" || ext === "doc") {
          const mammoth = (await import("mammoth")).default
          const buffer = await file.arrayBuffer()
          const result = await mammoth.convertToHtml({ arrayBuffer: buffer })
          const text = new DOMParser().parseFromString(result.value || "", "text/html").body.textContent || ""
          if (!cancelled) setPages(splitIntoPages(text))
        } else if (["md", "markdown", "txt", "text"].includes(ext) || file.type.startsWith("text/")) {
          const text = await file.text()
          if (!cancelled) setPages(splitIntoPages(text))
        } else {
          if (!cancelled) setPages([`（暂不支持直接在预览里渲染 .${ext}，可以先加入资料库后阅读）`])
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "读取文件失败")
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, ext, isImage, isPdf])

  // PDF 预览：对象 URL 只在本地生成，不传到后端
  useEffect(() => {
    if (!isPdf) return
    const url = URL.createObjectURL(file)
    setFileUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file, isPdf])

  const contextText = isPdf ? pdfPageText : pages[pageNo - 1] || ""
  useEffect(() => {
    onReadingContext?.({
      docName: file.name,
      page: pageNo,
      total: Math.max(1, total),
      text: contextText,
    })
  }, [contextText, file.name, pageNo, total, onReadingContext])

  useEffect(() => () => onReadingContext?.(null), [onReadingContext])

  const jumpTo = useCallback(
    (next: number) => setPage(Math.min(Math.max(1, Math.trunc(next)), Math.max(1, total))),
    [total],
  )

  useImperativeHandle(
    ref,
    () => ({
      jumpTo,
      highlight: (word: string) => {
        const needle = String(word ?? "").trim()
        if (!needle) return
        setHighlightWord(needle)
        const found = pages.findIndex((text) => text.includes(needle))
        if (found >= 0) setPage(found + 1)
      },
    }),
    [jumpTo, pages],
  )

  const highlighted = useMemo(() => {
    const text = pages[pageNo - 1] || ""
    if (!highlightWord || !text) return null
    return text.split(new RegExp(`(${escapeRegExp(highlightWord)})`, "gi"))
  }, [highlightWord, pageNo, pages])

  const jump = (delta: number) =>
    setPage((prev) => Math.min(Math.max(1, prev + delta), Math.max(1, total)))

  return (
    <div className="min-w-0">
      {askOpen &&
        createPortal(
          <div className="fixed inset-0 z-[80] flex items-center justify-center bg-ink/25 p-4 backdrop-blur-[2px]">
            <div
              role="dialog"
              aria-modal="true"
              aria-label="是否加入资料库"
              className="w-full max-w-sm animate-panel-in rounded-2xl border border-line bg-paper p-5 shadow-lg"
            >
              <div className="flex items-center gap-2 text-card-title font-semibold text-ink">
                <BookOpenCheck className="h-4 w-4 text-sea" />
                要把这本书加入资料库吗？
              </div>
              <p className="mt-2 text-caption leading-relaxed text-ink-secondary">
                《{file.name}》现在只在本地预览。加入资料库后，Tina 才能检索全文、出题、保存阅读进度。
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <Button variant="secondary" size="sm" onClick={() => setAskOpen(false)}>
                  先读一读
                </Button>
                <Button size="sm" onClick={() => { setAskOpen(false); onImport(file) }} disabled={importing}>
                  {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  加入资料库
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
      <div className="mb-3 rounded-xl border border-ember/25 bg-ember-subtle/50 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-full bg-paper px-2 py-0.5 text-[11px] font-medium text-ember">
            <BookOpenCheck className="h-3.5 w-3.5" />
            预览中 · 未加入资料库
          </span>
          <span className="min-w-0 flex-1 truncate text-caption text-ink-secondary">
            {file.name} · 先读一读；确认要 Tina 能检索、出题，再加入资料库
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="sm" onClick={() => onImport(file)} disabled={importing}>
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {importing ? "加入中…" : "加入资料库"}
            </Button>
            <Button variant="ghost" size="sm" onClick={onClose} disabled={importing}>
              <X className="h-3.5 w-3.5" />
              关闭预览
            </Button>
          </div>
        </div>
      </div>

      {!isPdf && total > 0 && (
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1 text-caption text-ink-tertiary">
            <FileText className="h-3.5 w-3.5" />
            {pageNo} / {total} 页
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => jump(-1)}
              disabled={pageNo <= 1}
              aria-label="上一页"
              className="inline-flex h-8 items-center gap-0.5 rounded-md border border-line-soft px-2 text-caption text-ink-soft disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              上一页
            </button>
            <button
              type="button"
              onClick={() => jump(1)}
              disabled={pageNo >= total}
              aria-label="下一页"
              className="inline-flex h-8 items-center gap-0.5 rounded-md border border-line-soft px-2 text-caption text-ink-soft disabled:opacity-40"
            >
              下一页
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-caption text-ink-tertiary">
          <Loader2 className="h-4 w-4 animate-spin" />
          正在读取本地文件…
        </div>
      ) : error ? (
        <div className="rounded-xl border border-danger/25 bg-danger-soft px-3 py-3 text-caption text-danger">
          预览失败：{error}
        </div>
      ) : isPdf && fileUrl ? (
        <PdfReader
          fileUrl={fileUrl}
          page={pageNo}
          onPageChange={setPage}
          onPageText={(_page, text) => setPdfPageText(text)}
        />
      ) : isImage && fileUrl ? (
        <div className="rounded-xl border border-line-soft bg-paper p-3">
          <img src={fileUrl} alt={file.name} className="mx-auto max-h-[70vh] w-auto max-w-full rounded" />
        </div>
      ) : (
        <div className="rounded-xl border border-line-soft bg-paper p-4 sm:p-5">
          {highlightWord && (
            <div className="mb-2 inline-flex items-center gap-1 rounded-full bg-ember-subtle px-2 py-0.5 text-[11px] text-ember">
              <Search className="h-3 w-3" />
              {highlightWord}
            </div>
          )}
          {highlighted ? (
            <div className="select-text whitespace-pre-wrap text-body leading-8 text-ink-secondary">
              {highlighted.map((part, index) =>
                index % 2 === 1 ? (
                  <mark key={index} className="rounded-[2px] bg-ember-subtle px-0.5 text-ink">
                    {part}
                  </mark>
                ) : (
                  <span key={index}>{part}</span>
                ),
              )}
            </div>
          ) : (
            <MarkdownWithMath proseClass="prose prose-lg max-w-none prose-p:my-2">
              {pages[pageNo - 1] || ""}
            </MarkdownWithMath>
          )}
        </div>
      )}
    </div>
  )
})

export default LocalPreviewPane
